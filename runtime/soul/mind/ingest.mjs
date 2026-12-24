#!/usr/bin/env node
// soul v3 · 情景记忆摄取 + 主动学习（不依赖 aurabot / QQ / mnemon）
// 扫 DSH 会话日志 → 每一轮写进 episodes（情景库）→ 自动提炼候选记忆进 memories（语义库）
// 用法：node mind/ingest.mjs [--window=40] [--per-session=40] [--dry] [--status] [--all] [--since=2d]
import { readdirSync, readFileSync, writeFileSync, existsSync, statSync, renameSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { open, now } from './store.mjs'
import { learn } from './extract.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOUL = resolve(HERE, '..')
const HOME = resolve(SOUL, '..')
const STATE = join(HERE, 'ingest-state.json')
// 会话日志目录：默认 <DSH_HOME>/sessions（HOME = soul 的上一级）；插件部署时用 SOUL_SESSIONS_DIR 指向真正的 DSH_HOME/sessions
const SESSIONS = process.env.SOUL_SESSIONS_DIR || join(HOME, 'sessions')
const args = process.argv.slice(2)
const flag = (n) => args.includes(n)
const opt = (n, d) => { const a = args.find(x => x.startsWith(n + '=')); return a ? a.slice(n.length + 1) : d }
const WINDOW = Number(opt('--window', '40'))
const PER_SESSION = Number(opt('--per-session', '40'))
const MAX_TEXT = Number(opt('--max-text', '700'))
const ALL = flag('--all'); const DRY = flag('--dry')
// 默认跳过非 agent 的会话（桌宠闲聊、QQ 桥、aurabot）；--all-workspaces 可把它们也收进来
const SKIP_WS = flag('--all-workspaces') ? [] : String(opt('--skip', 'QQ-Chat,Pet-Workspace,pet-workspace,Aurabot')).split(',').map(s => s.trim()).filter(Boolean)
const SINCE_MS = (() => { const v = opt('--since'); if (!v) return 0; const m = /^(\d+)([hdm])$/.exec(v); if (!m) return 0; const n = Number(m[1]); return n * (m[2] === 'h' ? 3600e3 : m[2] === 'd' ? 86400e3 : 60e3) })()

function readState() { try { return JSON.parse(readFileSync(STATE, 'utf8')) } catch { return { version: 3, sessions: {}, total: 0 } } }
function writeState(s) { mkdirSync(HERE, { recursive: true }); const tmp = STATE + '.tmp-' + process.pid; writeFileSync(tmp, JSON.stringify(s, null, 2)); renameSync(tmp, STATE) }

function clean(text) {
  let t = String(text || '')
  if (t.includes('<system-reminder')) return ''
  if (t.includes('[model changed:')) return ''
  if (t.startsWith('<')) return ''
  t = t.replace(/<[^>]{1,40}>[\s\S]*?<\/[^>]{1,40}>/g, ' ')
  t = t.replace(/<!--[\s\S]*?-->/g, ' ')
  t = t.replace(/\r/g, '')
  t = t.replace(/\n{3,}/g, '\n\n').trim()
  return t
}
// 只取 type==='text'：reasoning（思维链）绝不进记忆，tool-call 也不进
function texts(msg) {
  if (!msg) return ''
  const d = msg.data || msg
  const holder = d.message || d
  const c = holder.content ?? d.content
  if (!c) return ''
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.filter(p => p && p.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n')
  return ''
}
function parseSession(file) {
  let raw
  try { raw = zstdDecompressSync(readFileSync(file)).toString('utf8') } catch { return [] }
  const out = []; let cur = null
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let o; try { o = JSON.parse(line) } catch { continue }
    if (o.type === 'user/message') {
      const d = o.data || {}; const src = d.source || (d.message && d.message.source)
      if (src && src.kind && src.kind !== 'user') continue
      const t = clean(texts(o)); if (!t) continue
      if (cur && (cur.user || cur.assistant)) out.push(cur)
      cur = { at: o.time || Date.now(), user: t, assistant: '' }
    } else if (o.type === 'assistant/message') {
      const t = clean(texts(o)); if (!t) continue
      if (!cur) cur = { at: o.time || Date.now(), user: '', assistant: '' }
      cur.assistant = cur.assistant ? cur.assistant + '\n' + t : t
    }
  }
  if (cur && (cur.user || cur.assistant)) out.push(cur)
  return out.map((x, i) => ({ ...x, turn: i }))
}
function listSessions() {
  if (!existsSync(SESSIONS)) return []
  const rows = []
  for (const ws of readdirSync(SESSIONS)) {
    if (SKIP_WS.some(x => ws.includes(x))) continue
    const p = join(SESSIONS, ws); let st; try { st = statSync(p); if (!st.isDirectory()) continue } catch { continue }
    let subs; try { subs = readdirSync(p) } catch { continue }
    for (const s of subs) {
      if (!s.startsWith('session-')) continue
      const f = join(p, s, 'session.v4.jsonl.zstd'); if (!existsSync(f)) continue
      let m = 0; try { m = statSync(f).mtimeMs } catch { continue }
      if (SINCE_MS && Date.now() - m > SINCE_MS) continue
      rows.push({ id: s, file: f, mtime: m })
    }
  }
  rows.sort((a, b) => b.mtime - a.mtime)
  // --window=0 → 不限数量，全部会话（只解析 mtime 变过的，没变的直接跳过）
  return WINDOW > 0 ? rows.slice(0, WINDOW) : rows
}

const db = open()
const state = readState()
if (flag('--status')) {
  const ss = Object.entries(state.sessions || {})
  console.log(JSON.stringify({ sessions: ss.length, turnsLearned: state.total || 0, lastAt: state.lastAt || null, dbEpisodes: db.prepare('select count(*) n from episodes').get().n, dbMemories: db.prepare("select count(*) n from memories where status='active'").get().n }, null, 2)); process.exit(0)
}

const sessions = listSessions()
// 可选：主人配好 SOUL_LLM_URL/SOUL_LLM_MODEL 后，用小模型抽取；没配/失败就退回规则
let LLM = null
try { const m = await import('./llm-extract.mjs'); if (!DRY && m.llmConfig().on) LLM = m } catch {}
let turns = 0, skipped = 0, added = 0, reinforced = 0, superseded = 0, failed = 0, llmFailed = 0, prefiltered = 0, llmCalls = 0, llmTurns = 0
// 收集本轮所有待处理轮次 → 统一预筛 → 命中的按批送小模型（一次请求多轮）→ 再逐轮 write 进库。
// 选中的轮次在一次批量失败时退回规则；未选中的（寒暄/无信号）直接用规则 learn。
const pending = []
for (const s of sessions) {
  const prev = state.sessions[s.id]
  if (prev && !ALL && prev.mtime === s.mtime && (prev.done || 0) > 0 && (prev.total == null || prev.done >= prev.total)) { skipped++; continue }
  const entries = parseSession(s.file)
  const done = (!ALL && prev) ? (prev.done || 0) : 0
  // 只取「从 done 开始连续未处理」的一段：最多 PER_SESSION 条；本轮没轮到的留到下次，绝不跳过。
  const base = done > entries.length ? 0 : done
  const todo = entries.slice(base, base + PER_SESSION)
  if (!todo.length) { if (!DRY) state.sessions[s.id] = { done: base, total: entries.length, mtime: s.mtime, at: Date.now() }; skipped++; continue }
  if (DRY) { for (const e of todo) { console.log('[' + new Date(e.at).toISOString() + '] ' + (e.user || '').slice(0, 80) + ' | ' + (e.assistant || '').slice(0, 60)); turns++ } continue }
  pending.push({ s, base, entries, todo, pos: 0 })
}
// 每会话独立推进：批量结果按会话顺序逐条写回；中途某会话 write 失败就停在该条（done 不越过它）
const allTodoRefs = []
for (const p of pending) for (const e of p.todo) allTodoRefs.push({ p, e })
let models = null
if (LLM && allTodoRefs.length) {
  const texts = allTodoRefs.map(r => r.e.user.slice(0, 4000))
  try {
    models = await LLM.extractManyWithPrescreen(texts)
    prefiltered += models.prefiltered; llmCalls += models.calls; llmFailed += models.failed; llmTurns += models.sent
    for (let i = 0; i < allTodoRefs.length; i++) allTodoRefs[i].out = models.results[i] || null
  } catch (err) { llmFailed++; models = null; console.error('batch prescreen failed, fallback to rules: ' + String(err.message || err).slice(0, 160)) }
}
// 写库：按会话顺序
for (const p of pending) {
  let processed = 0
  for (let k = 0; k < p.todo.length; k++) {
    const e = p.todo[k]
    const ref = allTodoRefs.find(r => r.p === p && r.e === e)
    const out = ref ? ref.out : null
    try {
      const opts = out && (out.candidates !== null || out.emotion !== undefined) ? { modelCandidates: out.candidates, modelEmotion: out.emotion } : {}
      const rep = learn(db, { uid: p.s.id + ':' + e.turn, ts: e.at, session_id: p.s.id, user_text: e.user.slice(0, 4000), assistant_text: e.assistant.slice(0, 4000) }, opts)
      turns++; processed++; added += rep.added.length; reinforced += rep.reinforced.length; superseded += rep.superseded.length
    } catch (err) { failed++; if (failed <= 3) console.error('learn failed: ' + String(err.message || err).slice(0, 200)); break }
  }
  state.sessions[p.s.id] = { done: p.base + processed, total: p.entries.length, mtime: p.s.mtime, at: Date.now() }
}
if (!DRY) { state.total = (state.total || 0) + turns; state.lastAt = Date.now(); writeState(state) }
console.log(JSON.stringify({ ok: failed === 0, dry: DRY, extractor: LLM ? 'llm' : 'rules', prefiltered, llmCalls, llmTurns, llmFailed, sessions: sessions.length, skipped, turns, added, reinforced, superseded, failed }))
// 新学到的记忆补向量并重建语义近邻边（模型不可用时静默跳过；不阻塞摄取结果）
if (!DRY && turns > 0) {
  try {
    const { embedMissing, linkSemanticNeighbors } = await import('./embed.mjs')
    const e = await embedMissing(db)
    const links = linkSemanticNeighbors(db)
    const { buildGraphEdges } = await import('./graph.mjs'); const g = buildGraphEdges(db)
    console.log(JSON.stringify({ embedded: e.embedded, embeddings: e.total, semanticLinks: links, keyword: g.keyword.total, session: g.session.total }))
  } catch (err) { console.error('embed skipped: ' + String(err.message || err).slice(0, 160)) }
}
if (!DRY) { try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch {} }
db.close()
