// soul v3.2 · 本地语义向量（bge-small-zh-v1.5，ONNX 量化，纯本机推理；首次从 hf-mirror 下载到 mind/models，之后完全离线）
// 表 embeddings(id INTEGER PRIMARY KEY, dim INTEGER, vec BLOB, model TEXT, updated_at INTEGER)，id = memories.id
import { env, pipeline } from '@huggingface/transformers'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync } from 'node:fs'
import { now, linkMemories } from './store.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
// 换更强的中文向量模型只需设环境变量，例如 SOUL_EMBED_MODEL_ID=Xenova/bge-base-zh-v1.5（首次会自动下载到 mind/models）
export const MODEL_ID = process.env.SOUL_EMBED_MODEL_ID || 'Xenova/bge-small-zh-v1.5'
export const MODEL_DIR = process.env.SOUL_MODEL_DIR || join(HERE, 'models')
env.cacheDir = MODEL_DIR
env.allowLocalModels = true
env.remoteHost = (process.env.SOUL_HF_ENDPOINT || 'https://hf-mirror.com').replace(/\/?$/, '/')
env.remotePathTemplate = '{model}/resolve/{revision}/'
env.useBrowserCache = false
try { env.backends.onnx.logSeverityLevel = 3 } catch {}

let _extractor = null
export async function getExtractor() {
  if (_extractor) return _extractor
  mkdirSync(MODEL_DIR, { recursive: true })
  _extractor = await pipeline('feature-extraction', MODEL_ID, { dtype: 'q8', local_files_only: process.env.SOUL_OFFLINE === '1' })
  return _extractor
}

// 实测（_embed_cal.mjs）：对 bge-small-zh 短查询加官方检索前缀反而把相关度压到 0.51–0.62、无关项抬到 0.35–0.46；
// 查询与文档同分布（不加前缀）时相关 0.54–0.85、无关 0.26–0.39，区分度最好。所以默认不加前缀。
export const QUERY_PREFIX = ''

// 文本 → 归一化 Float32Array（mean pooling + L2 normalize）
export async function embedTexts(texts, { query = false, batch = 8 } = {}) {
  const ex = await getExtractor()
  const out = []
  for (let i = 0; i < texts.length; i += batch) {
    // 文档侧只取前 600 字：长流水日志整段塞进 512 token 会把语义摊薄成「什么都像」，截短后主题更聚焦
    const chunk = texts.slice(i, i + batch).map(t => (query ? QUERY_PREFIX : '') + String(t || '').slice(0, query ? 300 : 600))
    const r = await ex(chunk, { pooling: 'mean', normalize: true })
    const dim = r.dims[r.dims.length - 1]
    const data = r.data
    for (let j = 0; j < chunk.length; j++) out.push(new Float32Array(data.buffer.slice(data.byteOffset + j * dim * 4, data.byteOffset + (j + 1) * dim * 4)))
  }
  return out
}

const SCHEMA = "CREATE TABLE IF NOT EXISTS embeddings(id INTEGER PRIMARY KEY, dim INTEGER NOT NULL, vec BLOB NOT NULL, model TEXT NOT NULL, updated_at INTEGER NOT NULL)"
export function ensureTable(db) { db.exec(SCHEMA) }

export function vecToBuf(v) { return Buffer.from(v.buffer, v.byteOffset, v.byteLength) }
export function bufToVec(b) { const buf = Buffer.isBuffer(b) ? b : Buffer.from(b); return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)) }

// 增量：给还没有向量（或文本变了）的记忆补向量；返回 {embedded, total}
export async function embedMissing(db, { batch = 16, limit = 5000 } = {}) {
  ensureTable(db)
  // 模型换了：旧向量维度/语义空间不同，全部作废重算
  const stale = db.prepare('select count(*) n from embeddings where model != ?').get(MODEL_ID).n
  if (stale > 0) db.prepare('delete from embeddings where model != ?').run(MODEL_ID)
  const rows = db.prepare("select m.id, m.text from memories m left join embeddings e on e.id = m.id where m.status in ('active','superseded') and (e.id is null or e.updated_at < m.updated_at) order by m.updated_at desc limit ?").all(limit)
  if (!rows.length) return { embedded: 0, total: db.prepare('select count(*) n from embeddings').get().n }
  const put = db.prepare('insert or replace into embeddings(id, dim, vec, model, updated_at) values(?,?,?,?,?)')
  let embedded = 0
  for (let i = 0; i < rows.length; i += batch) {
    const chunk = rows.slice(i, i + batch)
    const vecs = await embedTexts(chunk.map(r => r.text))
    for (let j = 0; j < chunk.length; j++) { put.run(chunk[j].id, vecs[j].length, vecToBuf(vecs[j]), MODEL_ID, now()); embedded++ }
  }
  return { embedded, total: db.prepare('select count(*) n from embeddings').get().n }
}

export function dot(a, b) { let s = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) s += a[i] * b[i]; return s }

// 查询向量与全部记忆向量求余弦；返回 [{id, score}] 降序
export function similarByVector(db, qvec, { limit = 30, minScore = 0.35 } = {}) {
  ensureTable(db)
  const rows = db.prepare("select e.id, e.vec from embeddings e join memories m on m.id = e.id where m.status in ('active','superseded','archived')").all()
  const hits = []
  for (const r of rows) { const s = dot(qvec, bufToVec(r.vec)); if (s >= minScore) hits.push({ id: Number(r.id), score: s }) }
  hits.sort((a, b) => b.score - a.score)
  return hits.slice(0, limit)
}

// 语义近邻建边：活跃记忆两两算余弦，≥minScore 的取前 topK 个连成 type='semantic' 的边（权重=余弦）。
// 每次重建（先清旧 semantic 边），O(n²·dim)，n≈300 时毫秒级。这就是图检索里「语义近邻」那类边。
export function linkSemanticNeighbors(db, { minScore = 0.76, topK = 3 } = {}) {
  ensureTable(db)
  const rows = db.prepare("select e.id, e.vec from embeddings e join memories m on m.id = e.id where m.status = 'active'").all()
  const vecs = rows.map(r => ({ id: Number(r.id), v: bufToVec(r.vec) }))
  db.prepare("delete from links where type = 'semantic'").run()
  let n = 0
  for (let i = 0; i < vecs.length; i++) {
    const sims = []
    for (let j = 0; j < vecs.length; j++) { if (i === j) continue; const s = dot(vecs[i].v, vecs[j].v); if (s >= minScore) sims.push([vecs[j].id, s]) }
    sims.sort((a, b) => b[1] - a[1])
    for (const [other, s] of sims.slice(0, topK)) { if (vecs[i].id < other) { linkMemories(db, vecs[i].id, other, 'semantic', s); n++ } }
  }
  return n
}

// 查一句文本的语义近邻（供 CLI/studio 用）
export async function semanticSearch(db, query, { limit = 20, minScore = 0.4 } = {}) {
  const [qv] = await embedTexts([query], { query: true })
  return similarByVector(db, qv, { limit, minScore })
}
