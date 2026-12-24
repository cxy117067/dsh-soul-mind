// soul v3 · 记忆库引擎（SQLite + FTS5，纯 node:sqlite，无外部依赖）
// 五类记忆库：情景(episodes) / 语义+偏好+决定+规矩+领悟(memories) / 程序性(skill) / 前瞻(intention) / 情绪(mood_log)
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const SOUL = resolve(HERE, '..')
export const DEFAULT_DB = join(HERE, 'soul.db')
export const now = () => Date.now()
export const DAY = 86400000

export const KINDS = {
  identity:   { zh: '身份',   bank: '自我', icon: '🪪' },
  preference: { zh: '偏好',   bank: '自我', icon: '💗' },
  rule:       { zh: '规矩',   bank: '自我', icon: '📏' },
  insight:    { zh: '领悟',   bank: '自我', icon: '💡' },
  fact:       { zh: '事实',   bank: '知识', icon: '📚' },
  relation:   { zh: '关系',   bank: '知识', icon: '🕸️' },
  skill:      { zh: '技能',   bank: '知识', icon: '🛠️' },
  decision:   { zh: '决定',   bank: '行动', icon: '🧭' },
  intention:  { zh: '意向',   bank: '行动', icon: '🎯' },
  event:      { zh: '事件',   bank: '经历', icon: '📅' },
  general:    { zh: '杂记',   bank: '经历', icon: '📝' },
  episode:    { zh: '情景',   bank: '经历', icon: '🎞️' },
}

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);",
  "CREATE TABLE IF NOT EXISTS episodes(",
  "  id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL UNIQUE, ts INTEGER NOT NULL,",
  "  session_id TEXT, user_text TEXT, assistant_text TEXT, summary TEXT,",
  "  salience REAL DEFAULT 0.5, valence REAL DEFAULT 0, processed INTEGER DEFAULT 0, created_at INTEGER);",
  "CREATE TABLE IF NOT EXISTS memories(",
  "  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, text TEXT NOT NULL, norm TEXT NOT NULL,",
  "  importance INTEGER DEFAULT 3, confidence REAL DEFAULT 0.7, strength REAL DEFAULT 1.0,",
  "  valence REAL DEFAULT 0, source TEXT DEFAULT 'agent', source_ref TEXT, tags TEXT DEFAULT '[]',",
  "  status TEXT DEFAULT 'active', superseded_by INTEGER, created_at INTEGER, updated_at INTEGER,",
  "  last_recalled_at INTEGER, recall_count INTEGER DEFAULT 0, review_count INTEGER DEFAULT 0,",
  "  next_review_at INTEGER, due_at INTEGER, done_at INTEGER, archived_at INTEGER, decayed_at INTEGER, pinned INTEGER DEFAULT 0);",
  "CREATE INDEX IF NOT EXISTS idx_mem_kind ON memories(kind, status);",
  "CREATE INDEX IF NOT EXISTS idx_mem_norm ON memories(norm, kind);",
  "CREATE INDEX IF NOT EXISTS idx_mem_status ON memories(status, strength);",
  "CREATE TABLE IF NOT EXISTS mood_log(id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, valence REAL, arousal REAL, label TEXT, reason TEXT, ttl_ms INTEGER DEFAULT 0);",
  "CREATE TABLE IF NOT EXISTS links(id INTEGER PRIMARY KEY AUTOINCREMENT, a INTEGER, b INTEGER, type TEXT DEFAULT 'related', weight REAL DEFAULT 1, UNIQUE(a,b,type));",
  "CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(text, tags, tokenize='trigram');",
  "CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(user_text, assistant_text, tokenize='trigram');",
  // v3.7 认知层：会话摘要 / 反思洞察 / 心智模型(schema) —— 抄 Hy-Memory 的 L3 摘要、L6 schema、System 2 归纳
  "CREATE TABLE IF NOT EXISTS summaries(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, kind TEXT DEFAULT 'session', from_episode INTEGER, to_episode INTEGER, episodes INTEGER DEFAULT 0, text TEXT NOT NULL, created_at INTEGER, updated_at INTEGER, UNIQUE(session_id, kind));",
  "CREATE TABLE IF NOT EXISTS reflections(id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT DEFAULT 'global', text TEXT NOT NULL, evidence TEXT DEFAULT '[]', confidence REAL DEFAULT 0.6, status TEXT DEFAULT 'active', created_at INTEGER, updated_at INTEGER);",
  "CREATE TABLE IF NOT EXISTS schemas(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, text TEXT NOT NULL, evidence TEXT DEFAULT '[]', confidence REAL DEFAULT 0.6, status TEXT DEFAULT 'active', created_at INTEGER, updated_at INTEGER, UNIQUE(name));",
  "CREATE TABLE IF NOT EXISTS schema_seen(name TEXT PRIMARY KEY, last_at INTEGER);",
  "CREATE TABLE IF NOT EXISTS traits(id INTEGER PRIMARY KEY AUTOINCREMENT, lane TEXT NOT NULL, text TEXT NOT NULL, evidence TEXT DEFAULT '[]', confidence REAL DEFAULT 0.6, status TEXT DEFAULT 'active', created_at INTEGER, updated_at INTEGER);",
].join('\n')

export function open(dbPath = process.env.SOUL_DB || DEFAULT_DB) {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=4000')
  db.exec(SCHEMA)
  for (const col of ['decayed_at INTEGER', 'pinned INTEGER DEFAULT 0']) { try { db.exec('ALTER TABLE memories ADD COLUMN ' + col) } catch {} }
  // 自愈：给还没有进 FTS 的旧行补索引（索引丢了也能从主表重建）
  try {
    const miss = db.prepare('select id,text,tags from memories where id not in (select rowid from memories_fts)').all()
    for (const m of miss) db.prepare('insert into memories_fts(rowid,text,tags) values(?,?,?)').run(m.id, m.text, m.tags || '')
    const mep = db.prepare('select id,user_text,assistant_text from episodes where id not in (select rowid from episodes_fts)').all()
    for (const e of mep) db.prepare('insert into episodes_fts(rowid,user_text,assistant_text) values(?,?,?)').run(e.id, e.user_text || '', e.assistant_text || '')
  } catch {}
  return db
}

// 归一化：去空白/标点/大小写，用于判重与比对
export function normalize(text) {
  return String(text || '')
    .replace(/^(主人|本喵|用户|助手|user|assistant)\s*[:：]\s*/i, '')
    .replace(/[\s\u3000]/g, '')
    .replace(/[，。、；：！？,.;:!?~～…\-—_"'“”‘’（）()【】\[\]《》<>「」『』]/g, '')
    .toLowerCase()
}
function bigrams(s) {
  const a = []
  for (let i = 0; i < s.length - 1; i++) a.push(s.slice(i, i + 2))
  return new Set(a)
}
export function lcsLen(a, b) {
  const A = String(a || ''), B = String(b || '')
  if (!A || !B) return 0
  let best = 0
  const dp = new Array(B.length + 1).fill(0)
  for (let i = 1; i <= A.length; i++) {
    let prev = 0
    for (let j = 1; j <= B.length; j++) {
      const tmp = dp[j]
      dp[j] = A[i - 1] === B[j - 1] ? prev + 1 : 0
      if (dp[j] > best) best = dp[j]
      prev = tmp
    }
  }
  return best
}
export function similarity(a, b) {
  const A = bigrams(normalize(a)), B = bigrams(normalize(b))
  if (!A.size || !B.size) return 0
  let hit = 0
  for (const x of A) if (B.has(x)) hit++
  return (2 * hit) / (A.size + B.size)
}

const CORRECTION = /更正|作废|说错|收回|不再|不是.{1,12}而是|不是.{1,12}是|改成|改为|以后别|别再|取消|撤销|不对，/

// 敏感串脱敏：令牌/密钥不落进记忆库（写入前先过一遍）
const SECRET_PATTERNS = [
  [/brz_[A-Za-z0-9_\-]{8,}/g, 'brz_<已脱敏>'],
  [/(Bearer\s+)[A-Za-z0-9._\-]{8,}/gi, '$1<已脱敏>'],
  [/(sk-)[A-Za-z0-9_\-]{12,}/g, '$1<已脱敏>'],
  [/((?:token|令牌|key|密钥|口令|密码)\s*(?:是|为|is|=|:|：)\s*`?)[A-Za-z0-9_\-\.]{10,}`?/gi, '$1<已脱敏>'],
  [/([a-z0-9]+-[a-z0-9]+-[a-z0-9]+-[a-z0-9]{4,}-\d{4})/g, '<已脱敏>'],
  [/(ghp_)[A-Za-z0-9]{16,}/g, '$1<已脱敏>'],
  [/([?&]token=)[A-Za-z0-9_\-%.]{6,}/gi, '$1<已脱敏>'],
  [/((?:api[_-]?key|password|passwd|wsToken|secret|密码|口令)\s*[=:：]\s*)[A-Za-z0-9_\-\.]{6,}/gi, '$1<已脱敏>'],
  [/((?:token|令牌)\s*(?:is|是|=|:|：)\s*)[A-Za-z0-9_\-]{10,}/gi, '$1<已脱敏>'],
]
export function redact(text) { let s = String(text || ''); for (const [re, rep] of SECRET_PATTERNS) s = s.replace(re, rep); return s }

// 「实词重叠」：去掉口头填充/转折/泛指二元组后，两条记忆共享的实词二元组数量。
// 用来判断更正是不是真在说同一件事——只共享「以后别」「喜欢喝」这种套话不算。
const FILLER_BIGRAMS = new Set(['以后', '后别', '别再', '别叫', '叫我', '主人', '本喵', '不是', '更正', '作废', '说错', '收回', '不再', '喜欢', '欢喝', '这个', '那个', '什么', '一个', '一下', '可以', '就是', '我们', '你们', '他们', '现在', '已经', '还是', '但是', '因为', '所以', '如果', '然后', '觉得', '应该', '需要', '不要', '不能', '没有', '自己', '一点', '时候', '东西', '事情', '问题', '知道', '告诉', '帮我', '给我', '让我', '请你', '谢谢', '好的', '对的', '是的', '了吗', '了吧', '了喵', '这只', '那只', '一只', '再喜', '再叫', '再别', '后不', '不许', '不准', '永远', '每次', '一定', '务必', '必须', '记住', '记一下', '提醒', '记得'])
function contentBigrams(s) {
  const out = new Set(); const str = String(s || '')
  for (let i = 0; i < str.length - 1; i++) { const g = str.slice(i, i + 2); if (!FILLER_BIGRAMS.has(g) && !/^[的了着吗呢吧啊喵呀哦嗯]+$/.test(g)) out.add(g) }
  return out
}
export function contentOverlap(a, b) {
  const A = contentBigrams(normalize(a)), B = contentBigrams(normalize(b))
  if (!A.size || !B.size) return 0
  let hit = 0; for (const x of A) if (B.has(x)) hit++
  return hit
}

export function ftsPut(db, id, text, tags) {
  db.prepare('delete from memories_fts where rowid=?').run(id)
  db.prepare('insert into memories_fts(rowid,text,tags) values(?,?,?)').run(id, text, tags || '')
}

// 写入一条记忆；同 kind 同归一化文本 → 强化（复习效应），不重复堆条数
export function addMemory(db, m) {
  const t = now()
  const kind = KINDS[m.kind] ? m.kind : 'general'
  const text = redact(String(m.text || '')).trim()
  if (!text) throw new Error('empty memory text')
  const norm = normalize(text)
  const tags = Array.isArray(m.tags) ? JSON.stringify(m.tags) : (m.tags || '[]')
  const importance = Math.max(1, Math.min(5, Number(m.importance) || 3))
  const confidence = Math.max(0.05, Math.min(1, Number(m.confidence) || 0.7))
  const strength = m.strength != null ? Number(m.strength) : 1.0
  const ex = db.prepare("select * from memories where norm=? and kind=? and status!='deleted'").get(norm, kind)
  if (ex) {
    // 被更正取代的旧说法：不能悄悄「强化」了事（它仍是 superseded，等于没记住），明确回报让上层知道
    if (ex.status === 'superseded') return { id: ex.id, action: 'superseded', superseded_by: ex.superseded_by, strength: ex.strength }
    // 归档的记忆又被说起 → 重新激活（复活），并重置衰减计时
    const st = Math.min(2.2, (ex.strength || 1) + 0.12)
    db.prepare("update memories set strength=?, importance=max(importance,?), confidence=?, review_count=review_count+1, updated_at=?, next_review_at=?, status='active', archived_at=NULL, decayed_at=? where id=?")
      .run(st, importance, Math.min(1, (ex.confidence || 0.7) + 0.05), t, t + reviewInterval(ex.review_count + 1, importance), t, ex.id)
    return { id: ex.id, action: ex.status === 'archived' ? 'reactivated' : 'reinforced', strength: st }
  }
  const r = db.prepare('insert into memories(kind,text,norm,importance,confidence,strength,valence,source,source_ref,tags,status,created_at,updated_at,next_review_at,due_at) values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(kind, text, norm, importance, confidence, strength, Number(m.valence) || 0, m.source || 'agent', m.source_ref || null, tags, 'active', t, t, t + reviewInterval(0, importance), m.due_at || null)
  const id = Number(r.lastInsertRowid)
  ftsPut(db, id, text, tags)
  // 更正/作废类新记忆：把相关的旧记忆标为 superseded（不删除，可追溯）。
  // 判定「说的是同一件事」：整体相似 ≥0.42，或去掉套话后的实词二元组重叠 ≥1 且占较短一方的 ≥25%。
  // 只共享「以后别」「喜欢喝」这种套话不算；跨 kind（如偏好被改口成规矩）也会检查。
  const superseded = []
  if (CORRECTION.test(text)) {
    const FIXABLE = ['identity', 'rule', 'preference', 'fact', 'decision', 'relation', 'intention']
    const cands = db.prepare("select id,kind,text from memories where status='active' and id!=? and kind in (" + FIXABLE.map(() => '?').join(',') + ")").all(id, ...FIXABLE)
    for (const c of cands) {
      if (c.id === id) continue
      const sim = similarity(text, c.text)
      const ov = contentOverlap(text, c.text)
      const minSize = Math.min(contentBigrams(normalize(text)).size, contentBigrams(normalize(c.text)).size) || 1
      if (sim >= 0.42 || (ov >= 1 && ov / minSize >= 0.25)) { db.prepare("update memories set status='superseded', superseded_by=?, updated_at=? where id=?").run(id, t, c.id); superseded.push(c.id) }
    }
  }
  return { id, action: 'added', superseded }
}

// 间隔复习：艾宾浩斯式扩张间隔（天），重要度越高间隔越长
export function reviewInterval(reviewCount, importance = 3) {
  // reviewCount = 已经复习过几次：0 次→首次约 5–7 小时；1 次→1 天；2 次→3 天；3 次→7 天…按艾宾浩斯扩张
  const base = [0.2, 1, 3, 7, 15, 30, 60, 120, 240]
  const d = base[Math.min(base.length - 1, Math.max(0, reviewCount))]
  return Math.round(d * (0.6 + importance * 0.2) * DAY)
}

export function addEpisode(db, e) {
  const t = now()
  e = { ...e, user_text: redact(e.user_text || ''), assistant_text: redact(e.assistant_text || ''), summary: redact(e.summary || '') }
  const r = db.prepare('insert or ignore into episodes(uid,ts,session_id,user_text,assistant_text,summary,salience,valence,processed,created_at) values(?,?,?,?,?,?,?,?,0,?)')
    .run(e.uid, e.ts || t, e.session_id || '', e.user_text || '', e.assistant_text || '', e.summary || '', e.salience ?? 0.5, e.valence ?? 0, t)
  if (r.changes > 0) { const id = Number(r.lastInsertRowid); try { db.prepare('insert into episodes_fts(rowid,user_text,assistant_text) values(?,?,?)').run(id, e.user_text || '', e.assistant_text || '') } catch {} return { added: true, id } }
  return { added: false, id: 0 }
}

export function rowOut(r) { if (!r) return null; let tags = []; try { tags = JSON.parse(r.tags || '[]') } catch {} ; return { ...r, tags } }

export function listMemories(db, { kind, status = 'active', q, limit = 100, offset = 0, bank } = {}) {
  const where = []; const vals = []
  if (status && status !== 'all') { where.push('status=?'); vals.push(status) }
  if (kind) { where.push('kind=?'); vals.push(kind) }
  if (bank) { const ks = Object.entries(KINDS).filter(([, v]) => v.bank === bank).map(([k]) => k); if (ks.length) { where.push('kind in (' + ks.map(() => '?').join(',') + ')'); vals.push(...ks) } }
  if (q) { where.push('text like ?'); vals.push('%' + q + '%') }
  const sql = 'select * from memories' + (where.length ? ' where ' + where.join(' and ') : '') + ' order by updated_at desc limit ? offset ?'
  return db.prepare(sql).all(...vals, limit, offset).map(rowOut)
}

export function getMemory(db, id) { return rowOut(db.prepare('select * from memories where id=?').get(id)) }

export function updateMemory(db, id, patch) {
  const cur = db.prepare('select * from memories where id=?').get(id)
  if (!cur) return null
  const kind = patch.kind && KINDS[patch.kind] ? patch.kind : cur.kind
  const text = patch.text != null ? redact(String(patch.text)).trim() : cur.text
  const tags = patch.tags != null ? (Array.isArray(patch.tags) ? JSON.stringify(patch.tags) : patch.tags) : cur.tags
  const importance = patch.importance != null ? Math.max(1, Math.min(5, Number(patch.importance))) : cur.importance
  const status = patch.status || cur.status
  const strength = patch.strength != null ? Number(patch.strength) : cur.strength
  db.prepare('update memories set kind=?,text=?,norm=?,importance=?,tags=?,status=?,strength=?,updated_at=? where id=?').run(kind, text, normalize(text), importance, tags, status, strength, now(), id)
  ftsPut(db, id, text, tags)
  return getMemory(db, id)
}

export function setStatus(db, id, status) {
  const cur = db.prepare('select * from memories where id=?').get(id)
  if (!cur) return null
  const t = now()
  if (status === 'archived') db.prepare("update memories set status='archived', archived_at=?, updated_at=? where id=?").run(t, t, id)
  else db.prepare('update memories set status=?, updated_at=? where id=?').run(status, t, id)
  return getMemory(db, id)
}

// ---- 记忆图（links）：共现 / 语义近邻 / 显式关联 ----
export function linkMemories(db, a, b, type = 'co', weight = 1) {
  a = Number(a); b = Number(b); if (!a || !b || a === b) return false
  const [x, y] = a < b ? [a, b] : [b, a]
  const r = db.prepare('insert into links(a,b,type,weight) values(?,?,?,?) on conflict(a,b,type) do update set weight=max(weight,excluded.weight)').run(x, y, type, Math.round(Number(weight) * 1000) / 1000)
  return r.changes > 0
}
export function getLinks(db, id, { types = null } = {}) {
  const rows = db.prepare('select * from links where a=? or b=? order by weight desc').all(id, id)
  return rows.filter(r => !types || types.includes(r.type)).map(r => ({ ...r, other: r.a === id ? r.b : r.a }))
}
// 取邻居记忆（带权重）；只返回活跃的
export function relatedMemories(db, id, { limit = 12, types = null } = {}) {
  const ls = getLinks(db, id, { types }).slice(0, 40)
  const out = []
  for (const l of ls) { const m = db.prepare("select * from memories where id=? and status='active'").get(l.other); if (m) out.push({ weight: l.weight, type: l.type, mem: rowOut(m) }) }
  return out.slice(0, limit)
}

// ---- 情绪 ----
export function setMood(db, { valence = 0, arousal = 0.5, label = '', reason = '', ttl_ms = 2 * 3600e3, ts = now() }) {
  const r = db.prepare('insert into mood_log(ts,valence,arousal,label,reason,ttl_ms) values(?,?,?,?,?,?)').run(ts, Math.max(-1, Math.min(1, valence)), Math.max(0, Math.min(1, arousal)), label, reason, ttl_ms)
  return { id: Number(r.lastInsertRowid) }
}
export function currentMood(db) {
  const r = db.prepare('select * from mood_log order by ts desc limit 1').get()
  if (!r) return null
  const expired = r.ttl_ms > 0 && now() > r.ts + r.ttl_ms
  // 情绪自然回落：距记录越久强度越弱（半衰期 ttl 或 2h）
  const half = r.ttl_ms > 0 ? r.ttl_ms : 2 * 3600e3
  const factor = Math.exp(-Math.max(0, now() - r.ts) / half * Math.LN2)
  return { ...r, expired, valence: r.valence * factor, arousal: r.arousal * (0.4 + 0.6 * factor), factor }
}
