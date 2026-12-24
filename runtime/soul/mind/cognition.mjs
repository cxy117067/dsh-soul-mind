// soul v3.7 · 认知层（抄 Hy-Memory 的 L3 摘要 / L6 心智模型 / System 2 归纳 / 意向过期降级）
// 全部本地启发式，不耗模型 token；可选 --llm 时由小模型生成更顺的措辞。
import { open, rowOut, now, DAY, similarity, KINDS, normalize } from './store.mjs'

const STOP = new Set(['主人', '本喵', '用户', '助手', '我们', '你们', '他们', '这个', '那个', '一下', '一个', '什么', '怎么', '可以', '就是', '不是', '没有', '已经', '还是', '但是', '因为', '所以', '如果', '然后', '或者', '以及', '自己', '时候', '现在', '知道', '觉得', '应该', '需要', '不要', '不能', '帮我', '请你', '给你', '给我', '让你', '记得', '记住', '以后', '每次', '一定', '务必', '必须', '直接', '不过', '其实', '另外', '而且', '的话', '这样', '那样', '这么', '那么', '有没有', '是不是', '之类的', '之后', '之前', '里面', '上面', '下面', '出来', '起来', '过来', '下来', '好的', '对的', '是的', '谢谢', '要求', '希望', '喜欢', '觉得', '认为'])

function contentGrams(text) {
  const s = normalize(text); const out = new Set()
  for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); if (STOP.has(g)) continue; if (/^[的了着吗呢吧啊喵呀哦嗯]+$/.test(g)) continue; if (/^[\x00-\x7f]+$/.test(g)) continue; out.add(g) }
  return out
}

// L3 会话摘要：把同一会话里的情景压成一段结构化摘要（主题 / 关键事实 / 结论），写进 summaries 表
// 去掉桥/语音通道拼进来的提示词尾巴（「（这是语音通话，口播给主人听：…）」之类），只留主人真正说的话
function cleanUserText(t) {
  let s = String(t || '')
  s = s.replace(/[（(][^（）()]{0,40}(?:语音通话|口播给主人听|桌宠|实时对话|系统提示|预设)[^（）()]{0,400}[）)]/g, ' ')
  s = s.replace(/^\s*\[\s*桌宠实时对话[^\]]*\]\s*/, '')
  return s.replace(/\s+/g, ' ').trim()
}
const TOPIC_NOISE = /^(?:你好|您好|在吗|在不在|嗯+|哦+|啊+|好的?|好吧|行|可以|收到|明白|知道了?|ok|谢谢|感谢|早安|晚安|早上好|晚上好|嗨|哈+|哈哈+|嘿+|是|对|是的|对的|没事|随便|都行|继续|。|…)[!！。.~～…\s]*$/i

// 短主题名：把一条代表句压成 ≤14 字的短语（优先在标点处断开，避免截出半句）
function shortTopic(text) {
  let s = String(text || '').replace(/\s+/g, ' ').trim()
  s = s.replace(/^(主人|本喵|用户|我)\s*(说|问|想|要)?[：:，,\s]*/g, '')
  s = s.replace(/^[\d.、\s]+/, '').replace(/^[，。、；：！？,.!?~～…]+/, '')
  s = s.replace(/[，。；：！？,.;:!?~～…\s]+$/g, '')
  if (s.length > 14) { const cut = s.slice(0, 16).search(/[，。；：！？,.;:!?~～…]/); s = cut >= 4 ? s.slice(0, cut) : s.slice(0, 14) }
  return s || String(text || '').slice(0, 12)
}

// L3 会话摘要（v4.1 语义主题）：主题 = 对主人发言做向量聚类后的代表句/小模型命名，不再用词频二元组
export async function summarizeSession(db, sessionId, { maxPoints = 8, t = now(), threshold = Number(process.env.SOUL_TOPIC_THRESHOLD || 0.62), llm = false } = {}) {
  const eps = db.prepare('select id,ts,user_text,assistant_text from episodes where session_id=? order by id').all(sessionId)
  if (!eps.length) return null
  const mems = db.prepare("select id,kind,text,importance from memories where status='active' and source_ref like ? order by importance desc, id desc limit 40").all(sessionId + ':%')
  const points = []
  const seen = new Set()
  for (const m of mems) { if (seen.has(m.text)) continue; seen.add(m.text); points.push('[' + (KINDS[m.kind]?.zh || m.kind) + '] ' + m.text.slice(0, 80)); if (points.length >= maxPoints) break }
  // 主题（v4.1 语义）：主人发言 → bge 向量 → 平均连接层次聚类 → 每簇取代表句（或小模型命名）
  let topics = []
  try {
    const { embedTexts } = await import('./embed.mjs')
    // 剥掉语音/桌宠桥的提示词尾巴、过滤纯寒暄，只拿主人真正的发言做主题聚类
    const texts = eps.map(e => cleanUserText(e.user_text)).filter(x => x.length >= 8 && !TOPIC_NOISE.test(x)).slice(0, 60)
    if (texts.length >= 2) {
      const vecs = await embedTexts(texts.map(x => x.slice(0, 200)))
      const docs = texts.map((x, i) => ({ id: i, text: x, v: vecs[i] }))
      const clusters = averageLinkCluster(docs, threshold).filter(c => c.length >= 2).sort((a, b) => b.length - a.length).slice(0, 4)
      let namer = null
      if (llm) { try { const m = await import('./llm-extract.mjs'); if (m.llmConfig().on) namer = m } catch {} }
      for (const c of clusters) {
        let name = null
        if (namer) {
          // 缓存键：簇成员文本的哈希（同一簇不再重复调小模型）
          const key = 'topic-name:' + c.map(x => x.id).sort((a, b) => a - b).join(',') + ':' + sessionId
          try { const row = db.prepare('select v from meta where k=?').get(key); if (row) name = String(row.v) } catch {}
          if (!name) { try { const named = await namer.nameSchemaCluster(c.map(x => x.text), { mode: 'topic' }); if (named && named.name) { name = named.name; try { db.prepare('insert or replace into meta(k,v) values(?,?)').run(key, name) } catch {} } } catch {} }
        }
        if (!name) { const rep = medoid(c); name = shortTopic(rep ? rep.text : '') }
        if (name && !topics.includes(name)) topics.push(name)
      }
    }
  } catch (e) { topics = [] }
  const first = eps[0], last = eps[eps.length - 1]
  const d = new Date(first.ts || t)
  const day = d.toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' })
  const head = '【' + day + ' · ' + eps.length + ' 轮' + (topics.length ? ' · 主题：' + topics.join(' / ') : '') + '】'
  const firstUser = (cleanUserText(first.user_text) || String(first.user_text || '').replace(/\s+/g, ' ')).slice(0, 60)
  const lastUser = (cleanUserText(last.user_text) || String(last.user_text || '').replace(/\s+/g, ' ')).slice(0, 60)
  const text = [head, '开场：' + firstUser, lastUser !== firstUser ? '收尾：' + lastUser : '', points.length ? '要点：' + points.join('；') : ''].filter(Boolean).join('\n').slice(0, 1200)
  const ex = db.prepare('select id from summaries where session_id=? and kind=?').get(sessionId, 'session')
  if (ex) { db.prepare('update summaries set text=?, from_episode=?, to_episode=?, episodes=?, updated_at=? where id=?').run(text, first.id, last.id, eps.length, t, ex.id); return { id: ex.id, updated: true, text } }
  const r = db.prepare('insert into summaries(session_id, kind, from_episode, to_episode, episodes, text, created_at, updated_at) values(?,?,?,?,?,?,?,?)').run(sessionId, 'session', first.id, last.id, eps.length, text, t, t)
  return { id: Number(r.lastInsertRowid), updated: false, text }
}

// L6 心智模型（schema）：把同一主题下 ≥3 条高重要度的偏好/规矩/领悟/事实归纳成一条「模式」
// 返回本次新归纳出的 schema 列表
// 泛词：光共享这些不算同一主题
const GENERIC = new Set(['内容', '使用', '系统', '问题', '东西', '情况', '时候', '可以', '需要', '一个', '这个', '那个', '什么', '怎么', '现在', '已经', '还是', '但是', '因为', '所以', '如果', '然后', '或者', '以及', '自己', '知道', '觉得', '应该', '不要', '不能', '没有', '不是', '就是', '一下', '我们', '你们', '他们', '要求', '希望', '喜欢', '认为', '主人', '本喵', '用户', '助手', '时候', '之后', '之前', '里面', '上面', '下面', '出来', '起来', '过来', '下来', '好的', '对的', '是的', '谢谢', '一定', '务必', '必须', '直接', '不过', '其实', '另外', '而且', '的话', '这样', '那样', '这么', '那么', '有没有', '是不是', '之类', '记得', '记住', '以后', '每次', '帮你', '给我', '请你', '让你'])

// ---------- v4.0 语义 schema 归纳（用本地 bge 向量聚类，不再靠字面重叠） ----------
function cosOf(a, b) { let s = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) s += a[i] * b[i]; return s }

function loadVectors(db) {
  const m = new Map()
  try { for (const r of db.prepare('select id, vec from embeddings').all()) { const buf = Buffer.isBuffer(r.vec) ? r.vec : Buffer.from(r.vec); m.set(Number(r.id), new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength))) } } catch {}
  return m
}

// 平均连接层次聚类：docs=[{id,v,...}]；每次合并「跨簇平均余弦」最高的一对，直到最高平均余弦 < threshold
export function averageLinkCluster(docs, threshold = 0.65) {
  let clusters = docs.map(d => [d])
  if (clusters.length < 2) return clusters
  const sim = new Map()
  for (let i = 0; i < docs.length; i++) for (let j = i + 1; j < docs.length; j++) sim.set(docs[i].id + '|' + docs[j].id, cosOf(docs[i].v, docs[j].v))
  const S = (a, b) => (a.id < b.id ? sim.get(a.id + '|' + b.id) : sim.get(b.id + '|' + a.id))
  while (clusters.length > 1) {
    let best = -1, bi = -1, bj = -1
    for (let i = 0; i < clusters.length; i++) for (let j = i + 1; j < clusters.length; j++) {
      let s = 0; for (const x of clusters[i]) for (const y of clusters[j]) s += S(x, y)
      s /= (clusters[i].length * clusters[j].length)
      if (s > best) { best = s; bi = i; bj = j }
    }
    if (best < threshold) break
    clusters[bi] = clusters[bi].concat(clusters[bj]); clusters.splice(bj, 1)
  }
  return clusters
}

// 簇中心代表句：与其他成员平均余弦最高的那条（没有 LLM 命名时当主题名）
function medoid(members) {
  let best = null, bestS = -1
  for (const m of members) { let s = 0; for (const n of members) { if (n === m) continue; s += cosOf(m.v, n.v) } s /= Math.max(1, members.length - 1); if (s > bestS) { bestS = s; best = m } }
  return best
}

// 主入口（异步）：语义聚类 + 命名。向量不全/模型不可用时自动退回词面聚类 induceSchemasLexical。
// llm=true 时由小模型给每个新簇起名+一句话概括（同一簇证据不变就复用缓存，不重复花 token）
export async function induceSchemas(db, { minSupport = 3, threshold = Number(process.env.SOUL_SCHEMA_THRESHOLD || 0.65), t = now(), dry = false, llm = false } = {}) {
  const rows = db.prepare("select id,kind,text,importance from memories where status='active' and kind in ('rule','preference','insight','decision') and importance >= 3 and length(text) <= 90").all()
  if (!rows.length) return []
  let vecs = loadVectors(db)
  if (rows.some(r => !vecs.has(r.id))) {
    try { const { embedMissing } = await import('./embed.mjs'); await embedMissing(db); vecs = loadVectors(db) } catch (e) { vecs = loadVectors(db) }
  }
  const docs = rows.filter(r => vecs.has(r.id)).map(r => ({ ...r, v: vecs.get(r.id) }))
  if (docs.length < rows.length || docs.length < minSupport) return induceSchemasLexical(db, { minSupport, t, dry })   // 向量不全 → 词面兜底
  let namer = null
  if (llm && !dry) { try { const m = await import('./llm-extract.mjs'); if (m.llmConfig().on) namer = m } catch {} }
  const clusters = averageLinkCluster(docs, threshold).filter(c => c.length >= minSupport).sort((x, y) => y.length - x.length)
  const out = []
  for (const members of clusters) {
    const evidence = members.map(m => m.id).sort((x, y) => x - y)
    const evKey = JSON.stringify(evidence)
    const kinds = [...new Set(members.map(m => KINDS[m.kind]?.zh || m.kind))]
    const prev = db.prepare("select * from schemas where evidence=? and status='active'").get(evKey)
    let topic = null, summary = null
    if (prev) {
      // 同一簇、证据没变：复用上次的名字与概括（不重复调模型）
      const m = /^关于「([^」]+)」/.exec(prev.text || ''); if (m) topic = m[1]
      const idx = (prev.text || '').indexOf('模式（'); const j = idx >= 0 ? (prev.text || '').indexOf('）：', idx) : -1
      if (j >= 0) summary = prev.text.slice(j + 2)
    }
    if (!topic && namer) {
      try { const named = await namer.nameSchemaCluster(members.map(m => m.text)); if (named && named.name) { topic = String(named.name).slice(0, 16); summary = named.summary ? String(named.summary).slice(0, 120) : null } } catch (e) {}
    }
    if (!topic) {
      const rep = medoid(members)
      topic = String(rep ? rep.text : members[0].text).replace(/^主人/, '').replace(/[，。；：、,.!?？\s]+/g, ' ').trim().slice(0, 14) || ('主题' + members[0].id)
    }
    if (!summary) summary = members.slice(0, 4).map(m => m.text.slice(0, 36)).join('；')
    const name = 'schema:' + topic
    const text = '关于「' + topic + '」的' + kinds.join('/') + '模式（' + members.length + ' 条证据）：' + summary
    const conf = Math.min(0.95, Math.round((0.5 + 0.06 * members.length) * 100) / 100)
    if (!dry) {
      const ex = db.prepare('select id from schemas where name=?').get(name)
      if (ex) db.prepare("update schemas set text=?, evidence=?, confidence=?, status='active', updated_at=? where name=?").run(text, evKey, conf, t, name)
      else db.prepare('insert into schemas(name, text, evidence, confidence, status, created_at, updated_at) values(?,?,?,?,?,?,?)').run(name, text, evKey, conf, 'active', t, t)
      db.prepare('insert into schema_seen(name,last_at) values(?,?) on conflict(name) do update set last_at=excluded.last_at').run(name, t)
    }
    out.push({ name, text, evidence, support: members.length })
  }
  // 旧 schema 清理：本次没有再出现的旧名标记为 stale（不删，可追溯）
  if (!dry) { const names = new Set(out.map(o => o.name)); for (const s of db.prepare("select id,name from schemas where status='active'").all()) { if (!names.has(s.name)) db.prepare("update schemas set status='stale', updated_at=? where id=?").run(t, s.id) } }
  return out
}

// 词面兜底（v3.9 旧实现）：向量模型不可用时才走这里
export function induceSchemasLexical(db, { minSupport = 3, t = now(), dry = false } = {}) {
  const rows = db.prepare("select id,kind,text,importance from memories where status='active' and kind in ('rule','preference','insight','decision') and importance >= 3 and length(text) <= 90").all()
  const docs = rows.map(r => ({ ...r, grams: [...contentGrams(r.text)].filter(g => !GENERIC.has(g)) })).filter(d => d.grams.length >= 3)
  // 成对聚类：两条记忆共享 ≥2 个实词二元组（且占较短方 ≥18%）才算「同一主题」的边；连通分量 ≥ minSupport 成为一条 schema
  const parent = new Map(docs.map(d => [d.id, d.id]))
  const find = x => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x) } return x }
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb) }
  for (let i = 0; i < docs.length; i++) for (let j = i + 1; j < docs.length; j++) {
    const A = new Set(docs[i].grams), B = new Set(docs[j].grams); let shared = 0
    for (const g of A) if (B.has(g)) shared++
    if (shared >= 2 && shared / Math.min(A.size, B.size) >= 0.18) union(docs[i].id, docs[j].id)
  }
  const groups = new Map()
  for (const d of docs) { const r = find(d.id); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(d) }
  const docsById = new Map(docs.map(d => [d.id, d]))
  const out = []
  for (const [, members] of groups) {
    if (members.length < minSupport) continue
    // 主题词：簇内出现次数最多的 2 个实词二元组（过滤泛词后）
    const freq = new Map()
    for (const m of members) for (const g of m.grams) freq.set(g, (freq.get(g) || 0) + 1)
    // 主题词用「簇内最长公共子串」（≥2 字、出现在一半以上成员里），比二元组碎片更像人话（如「底层模型」「专业术语」）
    const common = (a, b) => { let best = ''; const A = String(a), B = String(b); for (let i = 0; i < A.length; i++) for (let j = i + best.length + 1; j <= A.length; j++) { const sub = A.slice(i, j); if (B.includes(sub)) best = sub; else break } return best }
    const bestSubs = new Map()
    for (const m of members) for (const n of members) { if (m === n) continue; const s = common(m.text, n.text); if (s.length >= 2 && !GENERIC.has(s) && !/^[的了着吗呢吧啊喵呀哦嗯]+$/.test(s)) bestSubs.set(s, (bestSubs.get(s) || 0) + 1) }
    // 清洗：去标点、去「的」；长度 3–12，取最长的 1–2 个
    const clean = s => String(s).replace(/[，。、；：！？,.;:!?\s"“”'‘’（）()]/g, '').replace(/的/g, '')
    const topics = [...bestSubs.entries()].map(([s, n]) => [clean(s), n]).filter(([s, n]) => s.length >= 2 && s.length <= 12 && n >= Math.max(2, members.length - 1)).sort((a, b) => b[0].length - a[0].length || b[1] - a[1]).slice(0, 2).map(([s]) => s)
    if (!topics.length) { const top = [...freq.entries()].sort((a, b) => b[1] - a[1])[0]; if (top) topics.push(top[0]) }
    if (!topics.length) continue
    const topic = topics.join(' / ')
    const kinds = [...new Set(members.map(m => KINDS[m.kind]?.zh || m.kind))]
    const evidence = members.map(m => m.id)
    const name = 'schema:' + topic
    const text = '关于「' + topic + '」的' + kinds.join('/') + '模式（' + members.length + ' 条证据）：' + members.slice(0, 4).map(m => m.text.slice(0, 36)).join('；')
    const ex = db.prepare('select id,status from schemas where name=?').get(name)
    if (!dry) {
      if (ex) db.prepare("update schemas set text=?, evidence=?, confidence=?, status='active', updated_at=? where name=?").run(text, JSON.stringify(evidence), Math.min(0.95, 0.5 + 0.08 * members.length), t, name)
      else db.prepare('insert into schemas(name, text, evidence, confidence, status, created_at, updated_at) values(?,?,?,?,?,?,?)').run(name, text, JSON.stringify(evidence), Math.min(0.95, 0.5 + 0.08 * members.length), 'active', t, t)
      db.prepare('insert into schema_seen(name,last_at) values(?,?) on conflict(name) do update set last_at=excluded.last_at').run(name, t)
    }
    out.push({ name, text, evidence, support: members.length })
  }
  // 旧 schema 清理：本次没有再出现的旧名标记为 stale（不删，可追溯）
  if (!dry) { const names = new Set(out.map(o => o.name)); for (const s of db.prepare("select id,name from schemas where status='active'").all()) { if (!names.has(s.name)) db.prepare("update schemas set status='stale', updated_at=? where id=?").run(t, s.id) } }
  return out
}


// System 2 反思：从最近的记忆与情绪里提炼「洞察」写进 reflections（不直接改人格，供控制台/活页/人工采纳）
// System 2 反思（v4.1 语义主题）：最近 7 天反复出现的主题 = 学习记忆向量聚类，不再用高频二元组
export async function reflect(db, { t = now(), dry = false, threshold = Number(process.env.SOUL_TOPIC_THRESHOLD || 0.62), llm = false } = {}) {
  const out = []
  const since = t - 7 * DAY
  // 1) 最近 7 天反复出现的主题 —— 语义聚类（向量 + 平均连接层次聚类），簇 ≥3 才成一条反思
  try {
    const recent = db.prepare("select id,kind,text from memories where status='active' and source='learning' and updated_at >= ?").all(since)
    if (recent.length >= 3) {
      try { const { embedMissing } = await import('./embed.mjs'); await embedMissing(db) } catch {}
      const vecs = loadVectors(db)
      const docs = recent.filter(m => vecs.has(m.id)).map(m => ({ ...m, v: vecs.get(m.id) }))
      const clusters = averageLinkCluster(docs, threshold).filter(c => c.length >= 3).sort((a, b) => b.length - a.length).slice(0, 5)
      let namer = null
      if (llm && !dry) { try { const m = await import('./llm-extract.mjs'); if (m.llmConfig().on) namer = m } catch {} }
      for (const c of clusters) {
        const ids = c.map(m => m.id).sort((a, b) => a - b)
        const key = 'theme-name:' + ids.join(',')
        let name = null
        try { const row = db.prepare('select v from meta where k=?').get(key); if (row) name = String(row.v) } catch {}
        if (!name && namer) { try { const named = await namer.nameSchemaCluster(c.map(m => m.text), { mode: 'topic' }); if (named && named.name) { name = named.name; if (!dry) { try { db.prepare('insert or replace into meta(k,v) values(?,?)').run(key, name) } catch {} } } } catch {} }
        if (!name) { const rep = medoid(c); name = shortTopic(rep ? rep.text : '') }
        out.push({ scope: 'theme', text: '最近反复出现的主题「' + name + '」（' + c.length + ' 条相关记忆）', evidence: ids })
      }
    }
  } catch (e) {}
  // 2) 情绪天气：最近 7 天 mood_log 的分布
  try {
    const moods = db.prepare('select label, count(*) n, avg(valence) v from mood_log where ts >= ? group by label order by n desc').all(since)
    if (moods.length) out.push({ scope: 'mood', text: '最近 7 天情绪分布：' + moods.map(m => m.label + '×' + m.n).join('、'), evidence: [] })
  } catch {}
  // 3) 未完成的意向：到期或过期的
  const stale = db.prepare("select id,text,due_at from memories where status='active' and kind='intention' and due_at is not null and due_at < ?").all(t)
  if (stale.length) out.push({ scope: 'intention', text: stale.length + ' 条意向已过期（' + stale.slice(0, 3).map(m => m.text.slice(0, 24)).join('；') + '）', evidence: stale.map(m => m.id) })
  if (!dry) {
    for (const o of out) {
      const ex = db.prepare("select id from reflections where scope=? and text=?").get(o.scope, o.text)
      if (ex) db.prepare('update reflections set updated_at=?, confidence=?, status=? where id=?').run(t, 0.7, 'active', ex.id)
      else db.prepare('insert into reflections(scope, text, evidence, confidence, status, created_at, updated_at) values(?,?,?,?,?,?,?)').run(o.scope, o.text, JSON.stringify(o.evidence), 0.6, 'active', t, t)
    }
    // 旧的词面主题反思不再出现 → 标 stale（不删，可追溯）
    try { const keep = new Set(out.map(o => o.text)); for (const r of db.prepare("select id,text from reflections where scope='theme' and status='active'").all()) { if (!keep.has(r.text)) db.prepare("update reflections set status='stale', updated_at=? where id=?").run(t, r.id) } } catch {}
  }
  return out
}

// 意向过期降级：到期没被完成的 intention → 降级成 fact/event 记录（「曾经想做」），不删
export function expireIntentions(db, { t = now(), dry = false } = {}) {
  const rows = db.prepare("select id,text,due_at,importance from memories where status='active' and kind='intention' and due_at is not null and due_at < ?").all(t)
  const out = []
  for (const m of rows) {
    if (!dry) {
      db.prepare("update memories set kind='event', text=?, updated_at=?, next_review_at=? where id=?").run('【已过期意向】' + m.text, t, t + 7 * DAY, m.id)
      try { db.prepare('delete from memories_fts where rowid=?').run(m.id); const r = db.prepare('select text,tags from memories where id=?').get(m.id); db.prepare('insert into memories_fts(rowid,text,tags) values(?,?,?)').run(m.id, r.text, r.tags || '') } catch {}
    }
    out.push({ id: m.id, text: m.text })
  }
  return out
}

// 人格候选（trait candidates）：从 schema 里挑出「关于主人」的模式，写进 traits 表等人工采纳；绝不自动改人格文件
export function traitCandidates(db, { t = now(), dry = false } = {}) {
  const schemas = db.prepare("select * from schemas where status='active' order by confidence desc").all()
  const out = []
  for (const s of schemas) {
    const text = s.text.split('：')[0]
    if (!/偏好|规矩|决定|领悟/.test(text)) continue
    const ex = db.prepare('select id from traits where lane=? and text=?').get('owner', s.text)
    if (!ex && !dry) db.prepare('insert into traits(lane, text, evidence, confidence, status, created_at, updated_at) values(?,?,?,?,?,?,?)').run('owner', s.text, s.evidence, s.confidence, 'candidate', t, t)
    out.push({ name: s.name, text: s.text, evidence: s.evidence })
  }
  return out
}
