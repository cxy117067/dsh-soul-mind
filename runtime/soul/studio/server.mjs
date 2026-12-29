#!/usr/bin/env node
// soul v3 · 灵魂控制台后端（127.0.0.1 本地只读回环可写；无外部依赖）
// 启动：node soul/studio/server.mjs [--port=4318]
import { createServer } from 'node:http'
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { open, KINDS, rowOut, addMemory, getMemory, updateMemory, setStatus, listMemories, currentMood, setMood, now, normalize } from '../mind/store.mjs'
import { retrieve, retrieveSemantic, buildContext } from '../mind/retrieve.mjs'
import { relatedMemories } from '../mind/store.mjs'
import { tick, markReviewed, effectiveStrength } from '../mind/decay.mjs'
import { analyze } from '../mind/extract.mjs'
import { llmConfig, llmConfigPath, testModel } from '../mind/llm-extract.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOUL = resolve(HERE, '..')
const HOME = resolve(SOUL, '..')
const PERSONA = join(HOME, 'shared-fish', 'persona.md')
const args = process.argv.slice(2)
const opt = (n, d) => { const a = args.find(x => x.startsWith(n + '=')); return a ? a.slice(n.length + 1) : d }
const PORT = Number(opt('--port', process.env.SOUL_STUDIO_PORT || '4318'))
const HOST = '127.0.0.1'
const ORIGINS = new Set(['http://127.0.0.1:' + PORT, 'http://localhost:' + PORT])
const db = open()

function send(res, code, obj, type = 'application/json; charset=utf-8') {
  const body = type.startsWith('application/json') ? JSON.stringify(obj) : obj
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(body)
}
function readBody(req) {
  return new Promise((resolveP, rejectP) => { let s = ''; req.on('data', c => { s += c; if (s.length > 2e6) req.destroy() }); req.on('end', () => { try { resolveP(s ? JSON.parse(s) : {}) } catch (e) { rejectP(e) } }); req.on('error', rejectP) })
}
function compile(mode) { try { const out = execFileSync(process.execPath, [join(SOUL, 'compile.mjs'), mode === 'check' ? '--check' : '--apply'], { encoding: 'utf8', timeout: 30000 }).trim(); return JSON.parse(out.split('\n').pop()) } catch (e) { return { ok: false, error: String(e.stdout || e.message || e).slice(0, 400) } } }

// 读取整篇人格内核：新格式 soul/kernel.md；老格式 soul/kernel/*.md 现拼成一整篇返回（不写盘）。
function kernelState() {
  const KM = join(SOUL, 'kernel.md')
  if (existsSync(KM)) { const content = readFileSync(KM, 'utf8'); return { ok: true, name: 'kernel.md', title: (content.match(/^#\s+(.+)$/m) || [])[1] || '人格内核', content, bytes: Buffer.byteLength(content, 'utf8') } }
  try {
    const dir = join(SOUL, 'kernel'); const names = readdirSync(dir).filter(n => /^\d+.*\.md$/.test(n)).sort()
    if (names.length) {
      const legs = names.map(n => readFileSync(join(dir, n), 'utf8').trim())
      const content = legs.join('\n\n') + '\n'
      return { ok: true, name: 'kernel.md', title: (legs[0].match(/^#\s+(.+)$/m) || [])[1] || '人格内核', content, bytes: Buffer.byteLength(content, 'utf8'), legacy: names }
    }
  } catch {}
  return { ok: false, error: '找不到人格内核（soul/kernel.md 不存在）' }
}

// ---------- 小模型配置（控制台可视化配置：读写 soul/mind/llm.config.json，与抽取子进程读同一份） ----------
const LLM_ENV = [['url', 'SOUL_LLM_URL'], ['model', 'SOUL_LLM_MODEL'], ['key', 'SOUL_LLM_KEY'], ['timeout', 'SOUL_LLM_TIMEOUT_MS'], ['maxTokens', 'SOUL_LLM_MAX_TOKENS'], ['batchMaxTokens', 'SOUL_LLM_BATCH_MAX_TOKENS'], ['batchSize', 'SOUL_LLM_BATCH']]
const envHas = (name) => process.env[name] !== undefined && String(process.env[name]).trim() !== ''
const pickNum = (v, d, min, max) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.max(min, Math.min(max, Math.round(n))) : d }
function readLlmFile() { try { const p = llmConfigPath(); if (existsSync(p)) { const j = JSON.parse(readFileSync(p, 'utf8')); if (j && typeof j === 'object') return j } } catch {} return {} }
function maskKey(k) { k = String(k || ''); if (!k) return ''; return k.length <= 8 ? '••••' + k.slice(-2) : '••••••••' + k.slice(-4) }
function normLlmUrl(raw) {
  const s = String(raw || '').trim(); if (!s) return ''
  let u; try { u = new URL(s) } catch { return null }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (u.username || u.password) return null
  if (!/\/chat\/completions\/?$/i.test(u.pathname)) u.pathname = u.pathname.replace(/\/+$/, '') + '/chat/completions'
  else u.pathname = u.pathname.replace(/\/+$/, '')
  return u.toString()
}
// 与 llmConfig() 完全一致的取值优先级：配置文件里写了的字段 → 环境变量 SOUL_LLM_* 兜底 → 默认值。
// 所以控制台里保存/清空某个字段后，它的实际生效值就是文件里的值；环境变量只在文件没写该字段时起作用。
const LLM_FIELDS = [['url', 'url'], ['model', 'model'], ['key', 'key'], ['timeout', 'timeoutMs'], ['maxTokens', 'maxTokens'], ['batchMaxTokens', 'batchMaxTokens'], ['batchSize', 'batchSize']]
function llmState() {
  const f = readLlmFile(); const eff = llmConfig()
  // 与 llmConfig() 一致：按「文件里有没有写这个字段」判断（写了的空串也算写了 → 刻意清空，不再被环境变量兜底）
  const fileWrote = {}, fileHas = {}
  for (const [k, fk] of LLM_FIELDS) { const v = f[fk]; fileWrote[k] = v !== undefined && v !== null; fileHas[k] = fileWrote[k] && String(v).trim() !== '' }
  const envUsed = {}, envShadowed = []
  for (const [k, name] of LLM_ENV) { if (!envHas(name)) continue; if (fileWrote[k]) envShadowed.push(name); else envUsed[k] = name }
  const config = {
    url: String(f.url || ''), model: String(f.model || ''),
    keySet: !!String(f.key || ''), keyMask: maskKey(f.key),
    timeoutMs: pickNum(f.timeoutMs, 45000, 1000, 600000), maxTokens: pickNum(f.maxTokens, 320, 32, 8192),
    batchMaxTokens: pickNum(f.batchMaxTokens, 1400, 64, 32768), batchSize: pickNum(f.batchSize, 6, 1, 12),
    updatedAt: f.updatedAt || null, pluginManaged: !!f.pluginSig,
  }
  const fields = {}
  for (const k of ['url', 'model', 'key']) fields[k] = envUsed[k] ? 'env' : (fileHas[k] ? 'file' : '')
  const usage = (() => { try { const uf = process.env.SOUL_USAGE_FILE || join(SOUL, 'mind', 'llm-usage.jsonl'); if (!existsSync(uf)) return null; const rows = readFileSync(uf, 'utf8').split('\n').filter(Boolean); let prompt = 0, completion = 0; for (const l of rows) { try { const x = JSON.parse(l); prompt += x.prompt || 0; completion += x.completion || 0 } catch {} } return { calls: rows.length, prompt, completion } } catch { return null } })()
  return { ok: true, config, effective: { on: !!eff.on, model: eff.model, url: eff.url, timeoutMs: eff.timeout, maxTokens: eff.maxTokens, batchMaxTokens: eff.batchMaxTokens, batchSize: eff.batchSize, fields, envOverrides: Object.values(envUsed), envShadowed }, path: llmConfigPath(), usage }
}

function overview() {
  const byKind = db.prepare("select kind, count(*) n from memories where status='active' group by kind").all()
  const byStatus = Object.fromEntries(db.prepare('select status, count(*) n from memories group by status').all().map(r => [r.status, r.n]))
  const banks = {}
  for (const k of byKind) { const b = KINDS[k.kind]?.bank || '其他'; banks[b] = (banks[b] || 0) + k.n }
  const ep = db.prepare('select count(*) n, sum(processed) p, min(ts) first, max(ts) last from episodes').get()
  let state = null; try { state = JSON.parse(readFileSync(join(SOUL, 'mind', 'ingest-state.json'), 'utf8')) } catch {}
  const persona = existsSync(PERSONA) ? readFileSync(PERSONA, 'utf8') : ''
  const traits = JSON.parse(readFileSync(join(SOUL, 'traits.json'), 'utf8'))
  const kernel = kernelState()
  return {
    at: now(), db: process.env.SOUL_DB || join(SOUL, 'mind', 'soul.db'),
    memories: { byKind, byStatus, total: Object.values(byStatus).reduce((a, b) => a + b, 0), banks },
    episodes: { n: ep.n || 0, processed: ep.p || 0, first: ep.first, last: ep.last },
    mood: currentMood(db),
    persona: { bytes: Buffer.byteLength(persona, 'utf8'), lines: persona.split('\n').length, hasLive: /<!-- soul-live:start -->/.test(persona) },
    kernel: kernel.ok ? (kernel.legacy ? kernel.legacy.length : 1) : 0, traits: { owner: traits.lanes.owner.traits.length, world: traits.lanes.world.traits.length, ownerMax: traits.lanes.owner.max, worldMax: traits.lanes.world.max },
    ingest: state ? { sessions: Object.keys(state.sessions || {}).length, turns: state.total || 0, lastAt: state.lastAt } : null,
    due: db.prepare("select count(*) n from memories where status='active' and next_review_at is not null and next_review_at <= ?").get(now()).n,
    // v3.7 认知层 + 工作记忆 + 用量（表可能还没建：try 兜底）
    cognition: (() => { const g = t => { try { return db.prepare('select count(*) n from ' + t).get().n } catch { return 0 } }; return { summaries: g('summaries'), reflections: g('reflections'), schemas: g('schemas'), traitCandidates: (() => { try { return db.prepare("select count(*) n from traits where status='candidate'").get().n } catch { return 0 } })(), workFacts: g('work_facts'), workExperiences: g('work_experiences'), codeChain: g('code_chain') } })(),
    usage: (() => { try { const f = join(SOUL, 'mind', 'llm-usage.jsonl'); if (!existsSync(f)) return null; const rows = readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean); const s = { calls: rows.length, prompt: 0, cached: 0, completion: 0 }; for (const x of rows) { s.prompt += x.prompt || 0; s.cached += x.cached || 0; s.completion += x.completion || 0 } return s } catch { return null } })(),
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://' + HOST + ':' + PORT)
    const p = url.pathname
    const m = req.method
    // 同源闸：只收 JSON POST，且 Origin / Sec-Fetch-Site 必须是本机同源。
    // 挡住「任意网页用 text/plain 简单请求跨站写库/改人格」的 CSRF 路径；curl 等无 Origin 的本机客户端仍可用。
    if (m === 'POST') {
      const ct = String(req.headers['content-type'] || '').toLowerCase()
      const origin = req.headers.origin
      const site = req.headers['sec-fetch-site']
      if (!ct.startsWith('application/json')) return send(res, 415, { ok: false, error: '只接受 application/json' })
      if (origin && !ORIGINS.has(origin)) return send(res, 403, { ok: false, error: '跨站来源被拒绝' })
      if (site && site !== 'same-origin' && site !== 'none') return send(res, 403, { ok: false, error: '跨站请求被拒绝' })
    }
    if (m === 'GET' && (p === '/' || p === '/index.html')) return send(res, 200, readFileSync(join(HERE, 'public', 'index.html'), 'utf8'), 'text/html; charset=utf-8')
    if (m === 'GET' && p === '/api/overview') return send(res, 200, overview())
    if (m === 'GET' && p === '/api/persona') return send(res, 200, { text: existsSync(PERSONA) ? readFileSync(PERSONA, 'utf8') : '' })
    if (m === 'GET' && p === '/api/live') return send(res, 200, { text: existsSync(join(SOUL, 'mind', 'live.md')) ? readFileSync(join(SOUL, 'mind', 'live.md'), 'utf8') : '' })
    if (m === 'GET' && p === '/api/kernel') { const k = kernelState(); return send(res, k.ok ? 200 : 404, k) }
    if (m === 'POST' && p === '/api/kernel') {
      const b = await readBody(req)
      if (typeof b.content !== 'string' || !b.content.trim()) return send(res, 400, { ok: false, error: '内容不能为空' })
      if (!/^#\s+/m.test(b.content)) return send(res, 400, { ok: false, error: '整篇内核里至少要有一行一级标题（# 角色名）' })
      const content = b.content.replace(/\r\n/g, '\n')
      const prev = kernelState()
      // 改整篇内核前先留一份旧稿（history/kernel-<时间>.md），手滑也能找回
      if (!prev.ok || prev.content !== content) { try { mkdirSync(join(SOUL, 'history'), { recursive: true }); writeFileSync(join(SOUL, 'history', 'kernel-' + new Date().toISOString().replace(/[:.]/g, '-') + '.md'), prev.ok ? prev.content : '', 'utf8') } catch {} }
      writeFileSync(join(SOUL, 'kernel.md'), content, 'utf8')
      const c = compile('apply')
      return send(res, 200, { ok: true, compiled: c })
    }
    if (m === 'GET' && p === '/api/traits') return send(res, 200, JSON.parse(readFileSync(join(SOUL, 'traits.json'), 'utf8')))
    if (m === 'POST' && p === '/api/traits') {
      const b = await readBody(req)
      const lanes = b.lanes || {}
      for (const lane of ['owner', 'world']) {
        const L = lanes[lane]; if (!L || !Array.isArray(L.traits)) return send(res, 400, { ok: false, error: '缺少 lane: ' + lane })
        if (L.traits.length > (L.max || 0)) return send(res, 400, { ok: false, error: lane + ' 超过上限 ' + L.max })
        for (const t of L.traits) { if (!t || !t.text || !String(t.text).trim()) return send(res, 400, { ok: false, error: lane + ' 有空条目' }); t.strength = Math.max(0, Math.min(1, Number(t.strength ?? 0.6))); if (!t.id) t.id = lane + '-' + Math.random().toString(36).slice(2, 8) }
      }
      b.updatedAt = new Date().toISOString()
      writeFileSync(join(SOUL, 'traits.json'), JSON.stringify(b, null, 2) + '\n', 'utf8')
      return send(res, 200, { ok: true, compiled: compile('apply') })
    }
    if (m === 'POST' && p === '/api/compile') { const b = await readBody(req); return send(res, 200, compile(b.mode === 'check' ? 'check' : 'apply')) }
    if (m === 'GET' && p === '/api/memories') {
      const kind = url.searchParams.get('kind') || null; const status = url.searchParams.get('status') || 'active'; const q = url.searchParams.get('q') || null
      const limit = Math.min(500, Number(url.searchParams.get('limit') || 100)); const offset = Number(url.searchParams.get('offset') || 0)
      const rows = listMemories(db, { kind, status, q, limit, offset })
      const where = []; const vals = []
      if (status && status !== 'all') { where.push('status=?'); vals.push(status) }
      if (kind) { where.push('kind=?'); vals.push(kind) }
      if (q) { where.push('text like ?'); vals.push('%' + q + '%') }
      const total = db.prepare('select count(*) n from memories' + (where.length ? ' where ' + where.join(' and ') : '')).get(...vals).n
      return send(res, 200, { total, rows: rows.map(r => ({ ...r, eff: +effectiveStrength(r).toFixed(3), kindZh: KINDS[r.kind]?.zh || r.kind, bank: KINDS[r.kind]?.bank || '其他', icon: KINDS[r.kind]?.icon || '•' })) })
    }
    if (m === 'POST' && p === '/api/memory') {
      const b = await readBody(req)
      if (b.action === 'add') {
        const r = addMemory(db, { kind: b.kind || 'general', text: String(b.text || '').trim(), importance: Number(b.importance || 3), tags: Array.isArray(b.tags) ? b.tags : String(b.tags || '').split(',').map(s => s.trim()).filter(Boolean), source: 'user-edit', confidence: 0.98 })
        if (b.pinned) db.prepare('update memories set pinned=1 where id=?').run(r.id)
        return send(res, 200, { ok: true, ...r, memory: getMemory(db, r.id) })
      }
      const id = Number(b.id); if (!id) return send(res, 400, { ok: false, error: '缺 id' })
      if (b.action === 'update') return send(res, 200, { ok: true, memory: updateMemory(db, id, b.patch || {}) })
      if (b.action === 'archive') return send(res, 200, { ok: true, memory: setStatus(db, id, 'archived') })
      if (b.action === 'restore') return send(res, 200, { ok: true, memory: setStatus(db, id, 'active') })
      if (b.action === 'delete') { db.prepare('delete from memories_fts where rowid=?').run(id); db.prepare('delete from memories where id=?').run(id); return send(res, 200, { ok: true, deleted: id }) }
      if (b.action === 'pin') { db.prepare('update memories set pinned=1, strength=2.2, decayed_at=?, status=? where id=?').run(now(), 'active', id); return send(res, 200, { ok: true, memory: getMemory(db, id) }) }
      if (b.action === 'unpin') { db.prepare('update memories set pinned=0 where id=?').run(id); return send(res, 200, { ok: true, memory: getMemory(db, id) }) }
      if (b.action === 'review') return send(res, 200, { ok: true, result: markReviewed(db, id) })
      return send(res, 400, { ok: false, error: '未知 action' })
    }
    if (m === 'GET' && p === '/api/episodes') {
      const q = url.searchParams.get('q') || ''; const limit = Math.min(200, Number(url.searchParams.get('limit') || 50)); const offset = Number(url.searchParams.get('offset') || 0)
      let rows, total
      if (q) { const like = '%' + q.replace(/[%_]/g, m => '\\' + m) + '%'; total = db.prepare("select count(*) n from episodes where user_text like ? escape '\\' or assistant_text like ? escape '\\'").get(like, like).n; rows = db.prepare("select * from episodes where user_text like ? escape '\\' or assistant_text like ? escape '\\' order by ts desc limit ? offset ?").all(like, like, limit, offset) }
      else { total = db.prepare('select count(*) n from episodes').get().n; rows = db.prepare('select * from episodes order by ts desc limit ? offset ?').all(limit, offset) }
      return send(res, 200, { total, rows })
    }
    if (m === 'GET' && p === '/api/search') {
      const q = url.searchParams.get('q') || ''; const limit = Math.min(30, Number(url.searchParams.get('limit') || 10))
      if (!q.trim()) return send(res, 200, { query: q, results: [] })
      return send(res, 200, { query: q, results: await retrieveSemantic(db, q, { limit }) })
    }
    if (m === 'GET' && p === '/api/related') { const id = Number(url.searchParams.get('id') || 0); return send(res, 200, { id, related: id ? relatedMemories(db, id, { limit: 12 }) : [] }) }
    if (m === 'GET' && p === '/api/mood') return send(res, 200, { current: currentMood(db), history: db.prepare('select * from mood_log order by ts desc limit 30').all() })
    if (m === 'POST' && p === '/api/mood') { const b = await readBody(req); const r = setMood(db, { valence: Number(b.valence || 0), arousal: Number(b.arousal ?? 0.5), label: String(b.label || ''), reason: String(b.reason || ''), ttl_ms: Number(b.ttl_ms || 2 * 3600e3) }); return send(res, 200, { ok: true, ...r, current: currentMood(db) }) }
    if (m === 'POST' && p === '/api/tick') { const b = await readBody(req); const r = tick(db, { dry: !!b.dry }); if (!b.dry) { try { execFileSync(process.execPath, [join(SOUL, 'mind', 'live.mjs'), '--no-compile'], { encoding: 'utf8', timeout: 20000 }); compile('apply') } catch {} } return send(res, 200, { ok: true, report: r }) }
    if (m === 'POST' && p === '/api/live') { try { const out = execFileSync(process.execPath, [join(SOUL, 'mind', 'live.mjs')], { encoding: 'utf8', timeout: 30000 }).trim(); return send(res, 200, { ok: true, result: JSON.parse(out.split('\n').pop()) }) } catch (e) { return send(res, 500, { ok: false, error: String(e.message || e).slice(0, 300) }) } }
    if (m === 'POST' && p === '/api/analyze') { const b = await readBody(req); return send(res, 200, { ok: true, result: analyze(String(b.text || ''), { role: b.role === 'assistant' ? 'assistant' : 'user' }) }) }
    if (m === 'POST' && p === '/api/context') { const b = await readBody(req); return send(res, 200, { ok: true, text: buildContext(db, { query: String(b.query || ''), limit: Number(b.limit || 6), maxChars: Number(b.maxChars || 1400) }) }) }
    if (m === 'GET' && p === '/api/kinds') return send(res, 200, { kinds: KINDS })
    // ── 小模型配置：读取（Key 只回掩码）/ 保存 / 测试连接 ──
    if (m === 'GET' && p === '/api/llm') return send(res, 200, llmState())
    if (m === 'POST' && p === '/api/llm/config') {
      const b = await readBody(req); const prev = readLlmFile()
      const url = normLlmUrl(b.url === undefined ? prev.url : b.url)
      if (url === null) return send(res, 400, { ok: false, error: '接口地址不合法：需要 http:// 或 https:// 开头的 URL（例如 https://api.example.com/v1/chat/completions）' })
      const model = String(b.model === undefined ? (prev.model || '') : (b.model || '')).trim()
      if (model.length > 200) return send(res, 400, { ok: false, error: '模型名过长（最多 200 字符）' })
      if (url && !model) return send(res, 400, { ok: false, error: '填了接口地址就必须填模型名' })
      if (!url && model) return send(res, 400, { ok: false, error: '填了模型名就必须填接口地址' })
      // key：显式清空 → 写空串（并停用环境变量兜底）；输入了新 Key → 写新 Key；否则沿用文件里的（没写过就保持缺省，让环境变量 SOUL_LLM_KEY 继续兜底）
      let key
      if (b.clearKey === true) key = ''
      else if (typeof b.key === 'string' && b.key.trim() !== '' && !/^•/.test(b.key.trim())) key = b.key.trim()
      else if (prev.key !== undefined && prev.key !== null) key = String(prev.key)
      if (key !== undefined && key.length > 4096) return send(res, 400, { ok: false, error: 'API Key 过长' })
      const next = {
        url, model,
        timeoutMs: pickNum(b.timeoutMs, pickNum(prev.timeoutMs, 45000, 1000, 600000), 1000, 600000),
        maxTokens: pickNum(b.maxTokens, pickNum(prev.maxTokens, 320, 32, 8192), 32, 8192),
        batchMaxTokens: pickNum(b.batchMaxTokens, pickNum(prev.batchMaxTokens, 1400, 64, 32768), 64, 32768),
        batchSize: pickNum(b.batchSize, pickNum(prev.batchSize, 6, 1, 12), 1, 12),
      }
      if (key !== undefined) next.key = key
      // 控制台保存即接管：不再带 pluginSig，Host 插件下次启动看到有 updatedAt 且无 pluginSig 就不会再用插件配置覆盖这里
      next.updatedAt = new Date().toISOString()
      const target = llmConfigPath(); mkdirSync(dirname(target), { recursive: true })
      const tmp = target + '.tmp-' + process.pid
      writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8'); renameSync(tmp, target)
      return send(res, 200, { ...llmState(), saved: true })
    }
    if (m === 'POST' && p === '/api/llm/test') {
      const b = await readBody(req); const f = readLlmFile()
      // 测试「保存后会实际生效」的那套：表单草稿 → 已保存的配置文件 → 环境变量 SOUL_LLM_* 兜底（与 llmConfig() 同序，按字段是否写了判断）。
      // 不传的字段（undefined）回落到已保存值；显式传空串表示草稿把该字段清空了（不再被环境变量兜底）。
      const draftStr = (k, fk) => b[k] !== undefined ? String(b[k] ?? '').trim() : (f[fk] !== undefined && f[fk] !== null ? String(f[fk]).trim() : undefined)
      let url = draftStr('url', 'url'); if (url === undefined) url = envHas('SOUL_LLM_URL') ? String(process.env.SOUL_LLM_URL).trim() : ''
      if (url) { const n = normLlmUrl(url); if (n === null) return send(res, 400, { ok: false, error: '接口地址不合法：需要 http:// 或 https:// 开头的 URL' }); url = n }
      let model = draftStr('model', 'model'); if (model === undefined) model = envHas('SOUL_LLM_MODEL') ? String(process.env.SOUL_LLM_MODEL).trim() : ''
      let key
      if (b.clearKey === true) key = ''
      else if (typeof b.key === 'string' && b.key.trim() !== '' && !/^•/.test(b.key.trim())) key = b.key.trim()
      else if (f.key !== undefined && f.key !== null) key = String(f.key)
      else key = envHas('SOUL_LLM_KEY') ? String(process.env.SOUL_LLM_KEY) : ''
      const draftNum = (k, fk) => b[k] !== undefined ? Number(b[k]) : Number(f[fk])
      const timeoutMs = pickNum(draftNum('timeoutMs', 'timeoutMs'), pickNum(envHas('SOUL_LLM_TIMEOUT_MS') ? Number(process.env.SOUL_LLM_TIMEOUT_MS) : 45000, 45000, 1000, 600000), 1000, 60000)
      const r = await testModel({ url, model, key, timeoutMs })
      return send(res, 200, r)
    }
    return send(res, 404, { ok: false, error: 'not found' })
  } catch (e) { try { send(res, 500, { ok: false, error: String(e && e.message || e).slice(0, 500) }) } catch {} }
})
server.listen(PORT, HOST, () => console.log('soul studio → http://' + HOST + ':' + PORT))
