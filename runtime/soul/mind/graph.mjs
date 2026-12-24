// soul v3.3 · 图的另外两类边：keyword（共享实词二元组）与 session（同一会话里先后学到）
// 语义边（embed）负责「意思近」，keyword 边负责「字面同主题」，co/session 边负责「一起出现」。
import { normalize, linkMemories, now } from './store.mjs'

const STOP2 = new Set(['主人', '本喵', '用户', '助手', '我们', '你们', '他们', '这个', '那个', '一下', '一个', '什么', '怎么', '可以', '就是', '不是', '没有', '已经', '还是', '但是', '因为', '所以', '如果', '然后', '或者', '以及', '自己', '时候', '现在', '知道', '觉得', '应该', '需要', '不要', '不能', '帮我', '请你', '给你', '给我', '让你', '记得', '记住', '以后', '每次', '一定', '务必', '必须', '直接', '还是', '不过', '其实', '另外', '而且', '的话', '这样', '那样', '这么', '那么', '有没有', '是不是', '之类的', '之后', '之前', '里面', '上面', '下面', '出来', '起来', '过来', '下来', '好的', '对的', '是的', '谢谢'])

export function contentBigrams(text) {
  const s = normalize(text)
  const out = new Set()
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2)
    if (STOP2.has(g)) continue
    if (/^[的了着吗呢吧啊喵呀哦嗯]+$/.test(g)) continue
    if (/^[\x00-\x7f]+$/.test(g) && g.length < 2) continue
    out.add(g)
  }
  return out
}

// keyword 边：只在「抽象记忆」之间建（事件流水不参与）；共享实词二元组 ≥ minShared 且占较短一方 ≥ minRatio
export function buildKeywordEdges(db, { minShared = 4, minRatio = 0.22, topK = 4 } = {}) {
  const KINDS_OK = ['identity', 'rule', 'preference', 'fact', 'decision', 'insight', 'relation', 'skill', 'intention']
  const rows = db.prepare("select id,kind,text from memories where status='active' and kind in (" + KINDS_OK.map(() => '?').join(',') + ")").all(...KINDS_OK)
  const docs = rows.map(r => ({ id: r.id, kind: r.kind, grams: contentBigrams(r.text) })).filter(d => d.grams.size > 0)
  const pairs = new Map()
  for (let i = 0; i < docs.length; i++) {
    for (let j = i + 1; j < docs.length; j++) {
      const A = docs[i].grams, B = docs[j].grams
      let shared = 0
      for (const g of A) if (B.has(g)) shared++
      if (shared < minShared) continue
      const ratio = shared / Math.min(A.size, B.size)
      if (ratio < minRatio) continue
      const [x, y] = docs[i].id < docs[j].id ? [docs[i].id, docs[j].id] : [docs[j].id, docs[i].id]
      pairs.set(x + ':' + y, { a: x, b: y, shared, ratio })
    }
  }
  db.prepare("delete from links where type = 'keyword'").run()
  // 每条只保留 ratio 最高的 topK 个邻居，避免大图变成一团毛线
  const byMem = new Map()
  for (const p of pairs.values()) { for (const id of [p.a, p.b]) { if (!byMem.has(id)) byMem.set(id, []); byMem.get(id).push(p) } }
  const chosen = new Set()
  for (const [, list] of byMem) { list.sort((u, v) => v.ratio - u.ratio); for (const p of list.slice(0, topK)) chosen.add(p) }
  let n = 0
  for (const p of chosen) { linkMemories(db, p.a, p.b, 'keyword', Math.round(p.ratio * 1000) / 1000); n++ }
  return { total: n, candidates: pairs.size, docs: docs.length }
}

// session 边：同一会话里「先后学成」的不同记忆连起来（上下文共现），权重 = 时间衰减的新近度
export function buildSessionEdges(db, { maxPerSession = 12, maxSpanDays = 2 } = {}) {
  db.prepare("delete from links where type = 'session'").run()
  const rows = db.prepare("select id, source_ref, created_at from memories where status='active' and source='learning' and source_ref is not null").all()
  const groups = new Map()
  for (const r of rows) { const sid = String(r.source_ref).split(':')[0]; if (!groups.has(sid)) groups.set(sid, []); groups.get(sid).push(r) }
  let n = 0
  for (const [, list] of groups) {
    if (list.length < 2) continue
    const sorted = list.slice(0, maxPerSession)
    for (let i = 0; i < sorted.length; i++) for (let j = i + 1; j < sorted.length; j++) {
      const spanDays = Math.abs((sorted[j].created_at || 0) - (sorted[i].created_at || 0)) / 86400000
      if (spanDays > maxSpanDays) continue
      linkMemories(db, sorted[i].id, sorted[j].id, 'session', 0.5); n++
    }
  }
  return { total: n, sessions: [...groups.values()].filter(g => g.length >= 2).length }
}

export function buildGraphEdges(db) { const k = buildKeywordEdges(db); const s = buildSessionEdges(db); return { keyword: k, session: s } }
