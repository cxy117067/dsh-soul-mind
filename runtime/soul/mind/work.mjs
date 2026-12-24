// soul v3.7 · 工作/编码记忆（抄 Hy-Memory 的 Working 两层记忆 + Coding 版本演化链）
// 两层：work_facts（这次做了什么：任务/方法/结果/文件）+ work_experiences（可复用的做法：任务模式→解决方案）
// 编码链：code_chain（对同一文件每次真实改动 old→new 的 diff，零 LLM 调用，按 workspace/path 隔离）
// 数据来源：DSH 会话日志里的 tool/call 与 tool/result（zstd 解压），只读不执行。
import { readdirSync, readFileSync, writeFileSync as _wfs, existsSync, statSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { now, normalize, redact } from './store.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = resolve(HERE, '..', '..')
const SESSIONS = process.env.SOUL_SESSIONS_DIR || join(HOME, 'sessions')
const STATE = join(HERE, 'work-state.json')

const WORK_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS work_facts(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, turn INTEGER, workspace TEXT, task TEXT, approach TEXT, result TEXT, files TEXT DEFAULT '[]', tools INTEGER DEFAULT 0, ok INTEGER DEFAULT 1, ts INTEGER, uid TEXT UNIQUE, created_at INTEGER);",
  "CREATE TABLE IF NOT EXISTS work_experiences(id INTEGER PRIMARY KEY AUTOINCREMENT, task_pattern TEXT NOT NULL, search_keys TEXT, solution TEXT, boundary_envs TEXT, confidence REAL DEFAULT 0.6, uses INTEGER DEFAULT 0, evidence TEXT DEFAULT '[]', created_at INTEGER, updated_at INTEGER, UNIQUE(task_pattern));",
  "CREATE TABLE IF NOT EXISTS code_chain(id INTEGER PRIMARY KEY AUTOINCREMENT, workspace TEXT, path TEXT NOT NULL, ts INTEGER, session_id TEXT, turn INTEGER, action TEXT, old_text TEXT, new_text TEXT, uid TEXT UNIQUE, created_at INTEGER);",
  "CREATE INDEX IF NOT EXISTS idx_chain_path ON code_chain(workspace, path);",
  "CREATE INDEX IF NOT EXISTS idx_work_task ON work_facts(session_id, turn);",
].join('\n')
export function ensureWorkTables(db) {
  db.exec(WORK_SCHEMA)
  // v3.9：经验表补语义列（老库 ALTER 兼容）
  for (const col of ['example_task TEXT', 'files TEXT DEFAULT \'[]\'', 'tools TEXT DEFAULT \'\'', 'last_used INTEGER']) { try { db.exec('ALTER TABLE work_experiences ADD COLUMN ' + col) } catch {} }
}

// 只认「像文件」的路径：有扩展名、或常见无扩展名脚本；排除 '/v1/stop' 这类路由片段与短词
function baseName(p) {
  const s = String(p || '').trim(); if (!s) return ''
  const b = s.split(/[\\/]/).pop().slice(0, 60)
  if (/^[A-Za-z0-9_\-]{1,6}$/.test(b) && !/\.[a-z0-9]{1,8}$/i.test(b)) return ''
  return b
}

function readState() { try { return JSON.parse(readFileSync(STATE, 'utf8')) } catch { return { done: {} } } }
// 状态写入在 ingestWork 末尾（同步 writeFileSync）

// 从 DSH 会话日志里解析工具调用：按 (turn, step) 分组
export function parseToolCalls(file) {
  let raw; try { raw = zstdDecompressSync(readFileSync(file)).toString('utf8') } catch { return [] }
  const calls = new Map()   // callId → {turn, step, name, args}
  const results = new Map() // callId → {text, isError}
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let o; try { o = JSON.parse(line) } catch { continue }
    if (o.type === 'tool/call') { const d = o.data || {}; if (d.callId) calls.set(d.callId, { turn: d.turn ?? 0, step: d.step ?? 0, name: d.name || '', args: String(d.arguments || ''), at: o.time || 0 }) }
    else if (o.type === 'tool/result') { const d = o.data || {}; const m = d.message || {}; const cid = d.toolCallId || m.toolCallId || (m.source && m.source.callId) || (d.source && d.source.callId); const txt = Array.isArray(m.content) ? m.content.filter(p => p && p.type === 'text').map(p => p.text).join('\n') : String(d.content || ''); if (cid) results.set(cid, { text: String(txt || '').slice(0, 400), isError: !!d.isError || !!m.isError || !!d.error }) }
  }
  const out = []
  for (const [id, c] of calls) { const r = results.get(id) || null; out.push({ id, ...c, result: r ? r.text : '', isError: r ? r.isError : false }) }
  out.sort((a, b) => (a.turn - b.turn) || (a.step - b.step))
  return out
}

// 从工具参数里抽文件路径与 diff 动作
const PATH_RE = /(?:["']?(?:file_)?path["']?\s*:\s*)(?:"((?:[^"\\]|\\.)+)"|'((?:[^'\\]|\\.)+)')/g
function pathsFromArgs(args) {
  const out = []
  let m; PATH_RE.lastIndex = 0
  const s = String(args || '')
  while ((m = PATH_RE.exec(s))) { let p = (m[1] || m[2] || ''); try { if (m[1]) p = JSON.parse('"' + m[1] + '"') } catch {} p = p.replace(/\\\\/g, '\\'); if (p && p.length < 300 && /[\/\\.]/.test(p)) out.push(p) }
  return [...new Set(out)]
}
function diffFromArgs(args) {
  // edit 工具：old_string/new_string；ops_edit_file：oldText/newText 或 edits[]；write：content
  try {
    const j = JSON.parse(args)
    const edits = j.edits || (j.oldText != null || j.old_string != null ? [{ oldText: j.oldText ?? j.old_string, newText: j.newText ?? j.new_string }] : null)
    if (Array.isArray(edits)) return edits.map(e => ({ old: String(e.oldText || e.old || e.old_string || '').slice(0, 800), new: String(e.newText || e.new || e.new_string || '').slice(0, 800) }))
    if (j.content != null || j.file_text != null) return [{ old: '', new: String(j.content ?? j.file_text).slice(0, 800) }]
  } catch {}
  const m = /oldText:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')[\s\S]{0,2000}?newText:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/.exec(args)
  if (m) { try { const old = m[1][0] === '"' ? JSON.parse(m[1]) : m[1].slice(1, -1); const nw = m[2][0] === '"' ? JSON.parse(m[2]) : m[2].slice(1, -1); return [{ old: String(old).slice(0, 600), new: String(nw).slice(0, 600) }] } catch {} }
  return []
}

const TOOL_ZH = { ops_bash: 'shell 命令', run_code: '代码执行', read: '读文件', ops_read: '读文件', write: '写文件', ops_write_file: '写文件', edit: '改文件', ops_edit_file: '改文件', ops_grep: '搜索', ops_glob: '找文件', grep: '搜索', glob: '找文件', web_fetch: '抓网页', advanced_search: '搜索网页', research: '研究', subagent: '子代理', todo_write: '列计划' }

// 主入口：扫描新会话的工具调用 → 写 work_facts / work_experiences / code_chain
export function ingestWork(db, { sessionsDir = SESSIONS, skipWs = ['QQ-Chat', 'Pet-Workspace', 'pet-workspace', 'Aurabot'], maxSessions = 200, t = now(), dry = false } = {}) {
  ensureWorkTables(db)
  const state = readState()
  const rep = { facts: 0, experiences: 0, diffs: 0, sessions: 0, skipped: 0 }
  if (!existsSync(sessionsDir)) return rep
  const rows = []
  for (const ws of readdirSync(sessionsDir)) {
    if (skipWs.some(x => ws.includes(x))) continue
    const p = join(sessionsDir, ws); let st; try { st = statSync(p); if (!st.isDirectory()) continue } catch { continue }
    let subs; try { subs = readdirSync(p) } catch { continue }
    for (const s of subs) { if (!s.startsWith('session-')) continue; const f = join(p, s, 'session.v4.jsonl.zstd'); if (!existsSync(f)) continue; let m = 0; try { m = statSync(f).mtimeMs } catch { continue }; rows.push({ ws, id: s, file: f, mtime: m }) }
  }
  rows.sort((a, b) => b.mtime - a.mtime)
  for (const r of rows.slice(0, maxSessions)) {
    if (state.done[r.id] === r.mtime) { rep.skipped++; continue }
    const calls = parseToolCalls(r.file)
    if (!calls.length) { state.done[r.id] = r.mtime; continue }
    rep.sessions++
    // 按 turn 聚合
    const byTurn = new Map()
    for (const c of calls) { if (!byTurn.has(c.turn)) byTurn.set(c.turn, []); byTurn.get(c.turn).push(c) }
    for (const [turn, list] of byTurn) {
      const names = [...new Set(list.map(c => TOOL_ZH[c.name] || c.name))]
      const files = [...new Set(list.flatMap(c => pathsFromArgs(c.args)))]
      const errors = list.filter(c => c.isError).length
      const ok = errors === 0 ? 1 : 0
      // 任务描述：优先取工具参数里的 description / command / query / file_path，取不到再退回原始参数
      let task = ''
      try { const j = JSON.parse(list[0].args || '{}'); task = String(j.description || j.query || j.file_path || j.path || j.command || j.url || '').replace(/\s+/g, ' ') } catch {}
      if (!task) task = (list[0].args || '').replace(/\s+/g, ' ')
      task = task.slice(0, 120)
      const approach = names.join(' → ').slice(0, 200)
      const result = ok ? ('完成：' + list.length + ' 次工具调用') : ('部分失败：' + errors + '/' + list.length + ' 次出错')
      const uid = r.id + ':' + turn
      if (!dry) {
        const ex = db.prepare('select id from work_facts where uid=?').get(uid)
        if (!ex) {
          db.prepare('insert into work_facts(session_id,turn,workspace,task,approach,result,files,tools,ok,ts,uid,created_at) values(?,?,?,?,?,?,?,?,?,?,?,?)').run(r.id, turn, r.ws, redact(task), redact(approach), redact(result), redact(JSON.stringify(files)), list.length, ok, list[0].at || t, uid, t)
          rep.facts++
        }
      } else rep.facts++
      // 经验层（v3.9 语义化）：成功的、≥2 步、≥2 种不同工具的做法 → 可复用经验。
      // 模式 = 工具链 + 主文件（或「命令」）；带示例任务、涉及文件、步骤，不再只是「按顺序用 X 完成」。
      if (ok && list.length >= 2 && names.length >= 2) {
        const primary = files[0] ? baseName(files[0]) : ''
        const key = names.slice(0, 3).join('→') + '|' + (primary || '命令')
        const pattern = redact('用 ' + names.slice(0, 3).join('→') + (primary ? ' 处理 ' + primary : ' 跑命令'))
        const example = redact(String(task || '').slice(0, 60))
        const fileList = [...new Set(files.map(baseName))].slice(0, 6)
        const solution = redact('步骤：' + names.join(' → ') + (fileList.length ? '；涉及：' + fileList.join('、') : '') + (example ? '；例：' + example : ''))
        const keys = redact([example, ...names, ...fileList].join(' ').slice(0, 200))
        if (!dry) {
          const ex = db.prepare('select id,uses,evidence from work_experiences where task_pattern=?').get(key)
          if (ex) {
            let ev = []; try { ev = JSON.parse(ex.evidence || '[]') } catch {}
            ev.push(uid); if (ev.length > 30) ev = ev.slice(-30)
            db.prepare('update work_experiences set uses=uses+1, confidence=min(0.95, confidence+0.03), updated_at=?, last_used=?, evidence=?, solution=?, search_keys=?, example_task=?, files=?, tools=? where id=?').run(t, t, JSON.stringify(ev), solution, keys, example, JSON.stringify(fileList), names.join('→'), ex.id)
          } else {
            db.prepare('insert into work_experiences(task_pattern,search_keys,solution,boundary_envs,confidence,uses,evidence,created_at,updated_at,example_task,files,tools,last_used) values(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(key, keys, solution, r.ws, 0.6, 1, JSON.stringify([uid]), t, t, example, JSON.stringify(fileList), names.join('→'), t)
            rep.experiences++
          }
        } else rep.experiences++
      }
      // 编码链：ops_edit_file / ops_write_file 的真实改动
      for (const c of list) {
        if (!/edit|write/i.test(c.name) || /todo/i.test(c.name)) continue
        const ps = pathsFromArgs(c.args)
        if (!ps.length) continue
        const diffs = diffFromArgs(c.args)
        for (const p of ps.slice(0, 6)) {
          const act = /edit|patch/i.test(c.name) ? 'edit' : 'write'
          const d = diffs[0] || { old: '', new: '' }
          // 幂等：同一会话+turn+文件+动作+diff 文本只记一次（重跑摄取不会重复堆）
          const duid = r.id + ':' + turn + ':' + p + ':' + act + ':' + String(d.old).slice(0, 60) + ':' + String(d.new).slice(0, 60)
          if (!dry) {
            const ex = db.prepare('select id from code_chain where uid=?').get(duid)
            if (!ex) { db.prepare('insert into code_chain(workspace,path,ts,session_id,turn,action,old_text,new_text,uid,created_at) values(?,?,?,?,?,?,?,?,?,?)').run(r.ws, redact(p), c.at || t, r.id, turn, act, redact(d.old), redact(d.new), duid, t); rep.diffs++ }
          } else rep.diffs++
        }
      }
    }
    state.done[r.id] = r.mtime
  }
  if (!dry) { try { _writeState(state) } catch {} }
  return rep
}
function _writeState(s) { _wfs(STATE, JSON.stringify(s)) }

// 检索工作记忆：按关键词匹配 task/approach/files/result
export function searchWork(db, query, { limit = 10 } = {}) {
  ensureWorkTables(db)
  const terms = String(query || '').toLowerCase().split(/[\s,，。、]+/).filter(Boolean)
  if (!terms.length) return { facts: [], experiences: [], diffs: [] }
  const facts = db.prepare('select * from work_facts order by ts desc limit 2000').all().filter(f => terms.some(t => ((f.task || '') + ' ' + (f.approach || '') + ' ' + (f.files || '') + ' ' + (f.result || '')).toLowerCase().includes(t))).slice(0, limit)
  const experiences = db.prepare('select * from work_experiences order by uses desc').all().filter(x => terms.some(t => ((x.task_pattern || '') + ' ' + (x.solution || '') + ' ' + (x.search_keys || '')).toLowerCase().includes(t))).slice(0, limit)
  const diffs = db.prepare('select * from code_chain order by ts desc limit 3000').all().filter(d => terms.some(t => ((d.path || '') + ' ' + (d.old_text || '') + ' ' + (d.new_text || '')).toLowerCase().includes(t))).slice(0, limit)
  return { facts, experiences, diffs }
}

// 某文件的版本演化链：按时间列出每次改动
export function fileChain(db, pathPart, { limit = 50 } = {}) {
  ensureWorkTables(db)
  const rows = db.prepare('select * from code_chain order by ts asc').all().filter(r => String(r.path || '').toLowerCase().includes(String(pathPart || '').toLowerCase()))
  return rows.slice(-limit)
}
