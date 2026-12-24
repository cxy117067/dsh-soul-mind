// soul v3 · 检索与重排：FTS5 trigram + 回退 LIKE；按 相关度 × 重要度 × 强度 × 新鲜度 × 情绪一致 打分
import { KINDS, normalize, now, DAY, currentMood, rowOut, getLinks } from './store.mjs'

const STOP = new Set(['的', '了', '是', '我', '你', '他', '她', '它', '在', '有', '和', '就', '不', '也', '都', '很', '吗', '呢', '吧', '啊', '这', '那', '个', '要', '会', '能', '把', '被', '让', '给', '跟', '与', '及', '或', '而', '但', '如果', '因为', '所以', '什么', '怎么', '为什么', '可以', '一个', '一下', '就是', '还是', '已经', '自己', '这个', '那个', '主人', '本喵', '用户', '助手', '什么', '怎样', '哪些', '哪个', '多少', '有没有', '是不是', '人的', '我的', '你的', 'the', 'a', 'an', 'is', 'are', 'to', 'of', 'and', 'or', 'in', 'on', 'for', 'with'])

export function queryTerms(q) {
  const raw = String(q || '').trim()
  if (!raw) return []
  // 中文按 2-gram 切（trigram FTS 需要 ≥3 字，所以短词直接走 LIKE），英文按词
  const segs = raw.split(/[\s,，。！？!?、；;：:]+/).filter(Boolean)
  const terms = []
  for (const s of segs) {
    if (/^[\x00-\x7f]+$/.test(s)) { if (!STOP.has(s.toLowerCase())) terms.push(s.toLowerCase()) }
    else if (s.length <= 2) terms.push(s)
    else {
      // 长中文串：整串 + 滑窗 2-gram
      terms.push(s)
      for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); if (!STOP.has(g)) terms.push(g) }
    }
  }
  return [...new Set(terms)].filter(t => !STOP.has(t))
}

function hasCjk(s) { return /[\u3400-\u9fff]/.test(s) }

// 纯检索（不做写入副作用），返回 [{mem, score, why}]
export function retrieve(db, query, { limit = 8, kinds = null, includeArchived = false, mood = undefined, t = now(), graph = true } = {}) {
  const terms = queryTerms(query)
  if (!terms.length) return []
  // 归档/被取代的记忆只是降权，不从检索里消失——「有用的东西永远找得回来」
  const statuses = "('active','superseded','archived')"
  const cand = new Map()
  // 1) FTS5：用 ≥3 字的整词（trigram 要求）
  const ftsTerms = terms.filter(x => [...x].length >= 3)
  for (const term of ftsTerms) {
    let rows = []
    try { rows = db.prepare("select rowid from memories_fts where memories_fts match ? limit 200").all('"' + term.replace(/"/g, '""') + '"') } catch { rows = [] }
    for (const r of rows) cand.set(Number(r.rowid), (cand.get(Number(r.rowid)) || 0) + 3)
  }
  // 2) LIKE：短词/无命中兜底
  for (const term of terms) {
    if ([...term].length < 2) continue
    const like = '%' + term.replace(/[%_]/g, m => '\\' + m) + '%'
    const rows = db.prepare("select id from memories where status in " + statuses + " and (text like ? escape '\\' or tags like ? escape '\\') limit 300").all(like, like)
    for (const r of rows) cand.set(Number(r.id), (cand.get(Number(r.id)) || 0) + (hasCjk(term) && term.length >= 2 ? 1.6 : 1.2))
  }
  const moodNow = mood !== undefined ? mood : currentMood(db)
  const scored = []
  if (cand.size) {
  const ids = [...cand.keys()]
  const placeholders = ids.map(() => '?').join(',')
  let rows = db.prepare("select * from memories where id in (" + placeholders + ") and status in " + statuses).all(...ids)
  if (kinds && kinds.length) rows = rows.filter(r => kinds.includes(r.kind))
  scored.push(...rows.map(r => {
    const rel = cand.get(r.id) || 0
    const imp = 0.6 + (r.importance || 3) * 0.18            // 1.0~1.5
    const str = 0.5 + Math.min(1.5, r.strength || 1) * 0.5   // 强度
    const ageDays = Math.max(0, (t - (r.updated_at || r.created_at || t)) / DAY)
    const fresh = 1 + 0.25 * Math.exp(-ageDays / 14)          // 越新略加分，不压旧
    const hits = Math.max(1, terms.filter(x => normalize(r.text).includes(normalize(x)) || normalize(r.text).includes(normalize(x).slice(0, 2))).length)
    let moodBoost = 1
    if (moodNow && !moodNow.expired && r.valence && Math.abs(moodNow.valence) > 0.08) moodBoost = 1 + 0.12 * Math.sign(r.valence) * Math.sign(moodNow.valence) * Math.min(1, Math.abs(moodNow.valence))
    const statusPen = r.status === 'active' ? 1 : r.status === 'superseded' ? 0.45 : 0.35
    const score = rel * imp * str * fresh * moodBoost * statusPen * (0.8 + 0.2 * Math.min(3, hits))
    return { mem: rowOut(r), score: Math.round(score * 1000) / 1000, why: { rel, hits, importance: r.importance, strength: r.strength } }
  }))
  }
  // 3) 情景记忆（原始对话）：语义记忆没覆盖到的往事，从这里翻出来；永不被衰减删除
  if (!kinds || kinds.includes('episode')) {
    const ep = new Map()
    for (const term of ftsTerms) {
      let rr = []
      try { rr = db.prepare("select rowid from episodes_fts where episodes_fts match ? limit 120").all('"' + term.replace(/"/g, '""') + '"') } catch { rr = [] }
      for (const x of rr) ep.set(Number(x.rowid), (ep.get(Number(x.rowid)) || 0) + 2.4)
    }
    for (const term of terms) {
      if ([...term].length < 2) continue
      const like = '%' + term.replace(/[%_]/g, m => '\\' + m) + '%'
      let rr = []
      try { rr = db.prepare("select id from episodes where user_text like ? escape '\\' or assistant_text like ? escape '\\' limit 120").all(like, like) } catch { rr = [] }
      for (const x of rr) ep.set(Number(x.id), (ep.get(Number(x.id)) || 0) + 1.1)
    }
    if (ep.size) {
      const eids = [...ep.keys()]
      const ers = db.prepare('select * from episodes where id in (' + eids.map(() => '?').join(',') + ')').all(...eids)
      for (const e of ers) {
        const rel = ep.get(e.id) || 0
        const ageDays = Math.max(0, (t - (e.ts || t)) / DAY)
        const fresh = 1 + 0.25 * Math.exp(-ageDays / 30)
        const score = rel * 0.85 * fresh * (0.8 + 0.4 * (e.salience || 0.5))
        const when = new Date(e.ts).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }).replace(/\//g, '-').slice(0, 16)
        const text = '【' + when + '】' + (e.user_text ? '主人：' + e.user_text.slice(0, 180) : '') + (e.assistant_text ? ' ／ 本喵：' + e.assistant_text.slice(0, 140) : '')
        scored.push({ mem: { id: 'ep' + e.id, kind: 'episode', text, importance: 2, strength: 1, status: 'active', source: 'episode', valence: e.valence || 0, updated_at: e.ts, tags: [] }, score: Math.round(score * 1000) / 1000, why: { rel, episode: e.id } })
      }
    }
  }
  scored.sort((a, b) => b.score - a.score)
  // 4) 图扩展：命中的记忆沿 links（共现 co / 语义近邻 semantic / 因果 causal）拉出它的邻居，按边权重打折计入。
  //    只从排名靠前的命中出发，避免噪声扩散；邻居本身仍受类型/状态约束。
  if (graph && scored.length) {
    const EDGE = { co: 0.42, semantic: 0.5, causal: 0.6, related: 0.4, explicit: 0.6, keyword: 0.45, session: 0.3 }
    const have = new Map(scored.map(x => [String(x.mem.id), x]))
    const seeds = scored.slice(0, Math.min(4, scored.length))
    for (const seed of seeds) {
      if (typeof seed.mem.id !== 'number') continue
      // 旧库迁入的长流水日志（mnemon-legacy 的 event）向量是糊的，它的边只会把噪声带进来：不从它出发扩散
      if (seed.mem.source === 'mnemon-legacy' && String(seed.mem.text || '').length > 160) continue
      let links = []
      try { links = getLinks(db, seed.mem.id).slice(0, 12) } catch { links = [] }
      for (const l of links) {
        if (have.has(String(l.other))) { const ex = have.get(String(l.other)); ex.score += seed.score * 0.12 * (EDGE[l.type] || 0.4) * (l.weight || 1); continue }
        const r = db.prepare("select * from memories where id=? and status in ('active','superseded','archived')").get(l.other)
        if (!r) continue
        if (kinds && kinds.length && !kinds.includes(r.kind)) continue
        const edgeW = EDGE[l.type] || 0.4
        const statusPen = r.status === 'active' ? 1 : r.status === 'superseded' ? 0.45 : 0.35
        const score = seed.score * edgeW * (l.weight || 1) * statusPen
        const item = { mem: rowOut(r), score: Math.round(score * 1000) / 1000, why: { rel: 0, via: seed.mem.id, edge: l.type, edgeWeight: l.weight } }
        have.set(String(r.id), item); scored.push(item)
      }
    }
    scored.sort((a, b) => b.score - a.score)
  }
  return scored.slice(0, limit)
}

// 语义混合检索（异步）：FTS/图 的 retrieve + bge-small-zh 向量余弦，两路分数融合重排。
// 模型不可用（未安装/未下载）时自动退回纯 retrieve，不报错。
export async function retrieveSemantic(db, query, { limit = 8, kinds = null, mood = undefined, t = now(), graph = true, semantic = true } = {}) {
  const base = retrieve(db, query, { limit: Math.max(limit * 3, 20), kinds, mood, t, graph })
  if (!semantic) return base.slice(0, limit)
  let hits = []
  try {
    const { semanticSearch } = await import('./embed.mjs')
    hits = await semanticSearch(db, query, { limit: 60, minScore: 0.45 })
  } catch (e) { return base.slice(0, limit) }
  const merged = new Map(base.map(x => [String(x.mem.id), x]))
  const moodNow = mood !== undefined ? mood : currentMood(db)
  for (const h of hits) {
    const r = db.prepare("select * from memories where id=?").get(h.id)
    if (!r) continue
    if (kinds && kinds.length && !kinds.includes(r.kind)) continue
    const ex = merged.get(String(r.id))
    // 只有关键词/图已命中时才接受 0.45 以上的弱语义；纯语义候选要 ≥0.5 才算数（同分布实测：相关 ≥0.54，无关 ≤0.46）
    if (!ex && h.score < 0.5) continue
    const sem = Math.max(0, Math.min(1, (h.score - 0.38) / 0.45))        // 0.38→0, 0.6→0.49, 0.83→1.0
    const imp = 0.6 + (r.importance || 3) * 0.18
    const str = 0.5 + Math.min(1.5, r.strength || 1) * 0.5
    const statusPen = r.status === 'active' ? 1 : r.status === 'superseded' ? 0.45 : 0.35
    // 长度惩罚：长流水日志的向量是「糊的」，同样余弦下信息量更低；短而准的条目优先
    const lenFactor = 1 / (1 + Math.max(0, String(r.text || '').length - 80) / 350)
    let moodBoost = 1
    if (moodNow && !moodNow.expired && r.valence && Math.abs(moodNow.valence) > 0.08) moodBoost = 1 + 0.12 * Math.sign(r.valence) * Math.sign(moodNow.valence) * Math.min(1, Math.abs(moodNow.valence))
    const semScore = sem * 14 * imp * str * statusPen * moodBoost * lenFactor
    if (ex) { ex.score = Math.round((ex.score + semScore * 0.85) * 1000) / 1000; ex.why.semantic = Math.round(h.score * 1000) / 1000; if (!ex.why.via) ex.why.via = 'semantic' }
    else { const item = { mem: rowOut(r), score: Math.round(semScore * 1000) / 1000, why: { rel: 0, semantic: Math.round(h.score * 1000) / 1000, via: 'semantic' } }; merged.set(String(r.id), item); base.push(item) }
  }
  base.sort((a, b) => b.score - a.score)
  let top = base.slice(0, Math.max(limit * 2, limit))
  // v3.7 rerank：本地交叉编码器对候选重排（模型没装/失败就保持原顺序）
  if (process.env.SOUL_RERANK !== '0' && top.length > 1) {
    try { const { rerankResults } = await import('./rerank.mjs'); top = await rerankResults(query, top) } catch {}
  }
  return top.slice(0, limit)
}

// 生成给模型的紧凑上下文块（稳定、可预算）
export function buildContext(db, { query = '', limit = 6, maxChars = 1400, t = now() } = {}) {
  const mood = currentMood(db)
  const lines = []
  let used = 0
  const push = (s) => { if (used + s.length + 1 > maxChars) return false; lines.push(s); used += s.length + 1; return true }
  // 长期不变的自我层：identity/rule/preference 高重要度，每次都在
  const core = db.prepare("select * from memories where status='active' and kind in ('identity','rule') order by importance desc, updated_at desc limit 8").all().map(rowOut)
  if (core.length) {
    push('【我是谁 / 不能忘的规矩】')
    for (const m of core) push('- [' + (KINDS[m.kind]?.zh || m.kind) + '] ' + m.text)
  }
  // 与当前话题相关的记忆
  let related = []
  if (query) related = retrieve(db, query, { limit, t })
  if (related.length) {
    push('【和眼下这题有关的记忆】')
    for (const x of related) { if (x.mem.kind === 'identity' || x.mem.kind === 'rule') continue; push('- [' + (KINDS[x.mem.kind]?.zh || x.mem.kind) + '] ' + x.mem.text) }
  }
  // 情绪
  if (mood && !mood.expired && Math.abs(mood.valence) > 0.08) push('【此刻情绪】' + mood.label + '（' + (mood.valence > 0 ? '+' : '') + mood.valence.toFixed(2) + '）' + (mood.reason ? ' 因为：' + mood.reason : ''))
  return lines.join('\n')
}
