// 小模型控制台配置自检：起一个临时 studio（临时配置文件/临时库）+ 本地假模型服务，验证读取/保存/校验/测试连接/环境变量覆盖，以及 Host 插件不再覆盖控制台保存的配置
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'

const HERE = dirname(fileURLToPath(import.meta.url))
const SERVER = join(HERE, '..', 'studio', 'server.mjs')
const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PLUGIN = fileURLToPath(new URL('../../../', import.meta.url))
const TMP = mkdtempSync(join(tmpdir(), 'soul-llm-test-'))
const CFG = join(TMP, 'llm.config.json')
const DB = join(TMP, 'soul.db')
const USAGE = join(TMP, 'llm-usage.jsonl')
const sleep = ms => new Promise(r => setTimeout(r, ms))

// 假上游：记录最后一次请求，按路径返回不同结果
let lastReq = null, mode = 'ok'
const upstream = createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c }); req.on('end', () => {
    lastReq = { url: req.url, auth: req.headers.authorization || '', body: (() => { try { return JSON.parse(body) } catch { return null } })() }
    if (mode === 'slow') { setTimeout(() => { try { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ model: 'slow', choices: [{ message: { content: '迟到' } }] })) } catch {} }, 1800); return }
    if (mode === 'http500') { res.writeHead(500, { 'Content-Type': 'text/plain' }); return res.end('boom upstream down') }
    if (mode === 'badjson') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('not json') }
    if (mode === 'errbody') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: { message: 'invalid api key' } })) }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ model: lastReq.body?.model || 'mock', choices: [{ message: { content: '正常' } }], usage: { prompt_tokens: 9, completion_tokens: 2 } }))
  })
})
await new Promise(r => upstream.listen(0, '127.0.0.1', r))
const UP = 'http://127.0.0.1:' + upstream.address().port

// baseEnv 去掉宿主可能存在的 SOUL_LLM_*，保证「初始未配置」可复现；第 12 组再显式带上环境变量验证兜底
const baseEnv = { ...process.env, SOUL_LLM_CONFIG: CFG, SOUL_DB: DB, SOUL_USAGE_FILE: USAGE }
for (const k of ['SOUL_LLM_URL', 'SOUL_LLM_MODEL', 'SOUL_LLM_KEY', 'SOUL_LLM_TIMEOUT_MS', 'SOUL_LLM_MAX_TOKENS', 'SOUL_LLM_BATCH_MAX_TOKENS', 'SOUL_LLM_BATCH']) delete baseEnv[k]
const studio = spawn(process.execPath, [SERVER, '--port=4398'], { env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'] })
let studioErr = ''; studio.stderr.on('data', d => { studioErr += d })
const B = 'http://127.0.0.1:4398'
async function j(p, o) { const r = await fetch(B + p, o ? { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: B }, body: JSON.stringify(o) } : {}); return { status: r.status, body: await r.json() } }
for (let i = 0; i < 60; i++) { try { const r = await fetch(B + '/api/llm'); if (r.ok) break } catch {} await sleep(150) }
assert.ok(!studio.exitCode, 'studio 应已启动: ' + studioErr)

try {
  // 1) 初始：未配置
  let s = await j('/api/llm')
  assert.equal(s.status, 200); assert.equal(s.body.ok, true)
  assert.equal(s.body.config.url, ''); assert.equal(s.body.config.model, ''); assert.equal(s.body.config.keySet, false)
  assert.equal(s.body.effective.on, false); assert.equal(s.body.path, CFG)
  console.log('1 初始状态:', JSON.stringify({ on: s.body.effective.on, path: s.body.path }))

  // 2) 校验
  let r = await j('/api/llm/config', { url: 'ftp://x.example/v1', model: 'm' }); assert.equal(r.status, 400); assert.match(r.body.error, /接口地址不合法/)
  r = await j('/api/llm/config', { url: 'not a url', model: 'm' }); assert.equal(r.status, 400)
  r = await j('/api/llm/config', { url: 'https://api.example.com/v1', model: '' }); assert.equal(r.status, 400); assert.match(r.body.error, /模型名/)
  r = await j('/api/llm/config', { url: '', model: 'm' }); assert.equal(r.status, 400); assert.match(r.body.error, /接口地址/)
  r = await j('/api/llm/config', { url: 'https://user:pw@api.example.com/v1', model: 'm' }); assert.equal(r.status, 400)
  r = await j('/api/llm/config', { url: 'https://api.example.com/v1', model: 'x'.repeat(201) }); assert.equal(r.status, 400)
  assert.ok(!existsSync(CFG), '校验失败不应写文件')
  console.log('2 校验: 全部 400 且未写文件')

  // 3) 保存：地址补全 /chat/completions，Key 只回掩码
  const KEY = 'sk-test-1234567890abcdef'
  r = await j('/api/llm/config', { url: UP + '/v1/', model: 'mock-small', key: KEY, timeoutMs: 12345, maxTokens: 256, batchMaxTokens: 1024, batchSize: 4 })
  assert.equal(r.status, 200); assert.equal(r.body.saved, true)
  assert.equal(r.body.config.url, UP + '/v1/chat/completions')
  assert.equal(r.body.config.model, 'mock-small'); assert.equal(r.body.config.keySet, true)
  assert.equal(r.body.config.keyMask, '••••••••cdef'); assert.ok(!JSON.stringify(r.body).includes(KEY), '响应不得含明文 Key')
  assert.equal(r.body.config.timeoutMs, 12345); assert.equal(r.body.config.maxTokens, 256); assert.equal(r.body.config.batchMaxTokens, 1024); assert.equal(r.body.config.batchSize, 4)
  assert.equal(r.body.effective.on, true); assert.equal(r.body.effective.model, 'mock-small'); assert.equal(r.body.config.pluginManaged, false); assert.ok(r.body.config.updatedAt)
  const disk = JSON.parse(readFileSync(CFG, 'utf8'))
  assert.equal(disk.key, KEY); assert.equal(disk.url, UP + '/v1/chat/completions'); assert.ok(disk.updatedAt); assert.equal(disk.pluginSig, undefined)
  const raw = JSON.stringify(s)
  console.log('3 保存:', JSON.stringify({ url: disk.url, model: disk.model, keyMask: r.body.config.keyMask, on: r.body.effective.on }))

  // 4) 抽取模块读到同一份配置（立即生效）
  process.env.SOUL_LLM_CONFIG = CFG
  const { llmConfig, llmConfigPath } = await import(pathToFileURL(join(ROOT, 'mind', 'llm-extract.mjs')).href)
  assert.equal(llmConfigPath(), CFG)
  const eff = llmConfig()
  assert.equal(eff.on, true); assert.equal(eff.url, UP + '/v1/chat/completions'); assert.equal(eff.model, 'mock-small'); assert.equal(eff.key, KEY); assert.equal(eff.timeout, 12345); assert.equal(eff.maxTokens, 256); assert.equal(eff.batchMaxTokens, 1024); assert.equal(eff.batchSize, 4)
  console.log('4 抽取模块 llmConfig():', JSON.stringify({ on: eff.on, model: eff.model, timeout: eff.timeout }))

  // 5) 再保存：key 留空 = 保持原 Key；掩码占位回传也不覆盖
  r = await j('/api/llm/config', { url: UP + '/v1', model: 'mock-small-2', key: '' })
  assert.equal(r.status, 200); assert.equal(r.body.config.keySet, true); assert.equal(JSON.parse(readFileSync(CFG, 'utf8')).key, KEY); assert.equal(r.body.config.model, 'mock-small-2')
  r = await j('/api/llm/config', { url: UP + '/v1', model: 'mock-small-2', key: '••••••••cdef' })
  assert.equal(JSON.parse(readFileSync(CFG, 'utf8')).key, KEY)
  console.log('5 Key 留空/掩码回传: 原 Key 保留')

  // 6) 测试连接：走草稿（未保存的地址/模型/Key），不写文件
  const before = readFileSync(CFG, 'utf8')
  mode = 'ok'; lastReq = null
  r = await j('/api/llm/test', { url: UP + '/draft/v1', model: 'draft-model', key: 'sk-draft-key' })
  assert.equal(r.status, 200); assert.equal(r.body.ok, true); assert.equal(r.body.reply, '正常'); assert.equal(r.body.model, 'draft-model'); assert.equal(typeof r.body.ms, 'number')
  assert.equal(lastReq.url, '/draft/v1/chat/completions'); assert.equal(lastReq.auth, 'Bearer sk-draft-key'); assert.equal(lastReq.body.model, 'draft-model'); assert.equal(lastReq.body.max_tokens, 24); assert.equal(lastReq.body.stream, false)
  assert.equal(readFileSync(CFG, 'utf8'), before, '测试连接不得改配置文件')
  console.log('6 测试连接(草稿):', JSON.stringify(r.body))
  // 只传空草稿 = 用已保存配置测（含已保存 Key）
  lastReq = null; r = await j('/api/llm/test', { url: '', model: '', key: '', timeoutMs: 5000 })
  // 显式传空串 = 草稿把该字段清空了 → 不回落，直接报「未配置接口地址或模型名」
  assert.equal(r.status, 200); assert.equal(r.body.ok, false); assert.match(r.body.error, /未配置接口地址或模型名/); assert.equal(lastReq, null, '未配置时不应发出请求')
  // 不传字段（undefined）= 回落已保存的配置（含已保存 Key）
  lastReq = null
  r = await j('/api/llm/test', {}); assert.equal(r.body.ok, true); assert.equal(lastReq.auth, 'Bearer ' + KEY); assert.equal(lastReq.body.model, 'mock-small-2'); assert.equal(lastReq.url, '/v1/chat/completions')
  console.log('7 测试连接(已保存配置):', JSON.stringify({ ok: r.body.ok, model: r.body.model, ms: r.body.ms }))

  // 8) 上游各种失败
  mode = 'http500'; r = await j('/api/llm/test', {}); assert.equal(r.status, 200); assert.equal(r.body.ok, false); assert.match(r.body.error, /HTTP 500/); assert.match(r.body.error, /boom upstream down/)
  mode = 'badjson'; r = await j('/api/llm/test', {}); assert.equal(r.body.ok, false); assert.ok(r.body.error)
  mode = 'errbody'; r = await j('/api/llm/test', {}); assert.equal(r.body.ok, false); assert.match(r.body.error, /invalid api key/)
  mode = 'ok'
  r = await j('/api/llm/test', { url: 'http://127.0.0.1:1/v1', model: 'm' }); assert.equal(r.status, 200); assert.equal(r.body.ok, false); assert.ok(r.body.error)
  mode = 'slow'
  r = await j('/api/llm/test', { url: UP + '/slow/v1', model: 'm', timeoutMs: 1000 }); assert.equal(r.status, 200); assert.equal(r.body.ok, false); assert.match(r.body.error, /超时/)
  mode = 'ok'
  console.log('8 上游失败: 均返回 ok:false 且不抛 500')

  // 9) 清除 Key
  r = await j('/api/llm/config', { url: UP + '/v1', model: 'mock-small-2', clearKey: true })
  assert.equal(r.status, 200); assert.equal(r.body.config.keySet, false); assert.equal(JSON.parse(readFileSync(CFG, 'utf8')).key, '')
  lastReq = null; r = await j('/api/llm/test', {}); assert.equal(r.body.ok, true); assert.equal(lastReq.auth, '')
  console.log('9 清除 Key: 生效，测试不再带 Authorization')

  // 10) 跨站 POST 仍被同源闸挡住
  const cross = await fetch(B + '/api/llm/config', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: JSON.stringify({ url: UP + '/v1', model: 'evil' }) })
  assert.equal(cross.status, 403); assert.equal(JSON.parse(readFileSync(CFG, 'utf8')).model, 'mock-small-2')
  console.log('10 跨站 POST: 403，配置未动')

  // 11) 前端页面包含小模型页签与入口
  const html = await (await fetch(B + '/')).text()
  assert.ok(html.includes("['llm','小模型']")); assert.ok(html.includes('id="tab-llm"')); assert.ok(html.includes('llm:loadLlm')); assert.ok(html.includes("api('/api/llm/config'")); assert.ok(html.includes("api('/api/llm/test'")); assert.ok(html.includes('type="password"'))
  console.log('11 前端: 小模型页签/表单/密码框/保存/测试 入口齐全')

  // 12) 环境变量只是兜底：另起一个 studio，SOUL_LLM_* 指向别处；配置文件里已有的字段仍以文件为准，环境变量列在 envShadowed
  const studio2 = spawn(process.execPath, [SERVER, '--port=4397'], { env: { ...baseEnv, SOUL_LLM_URL: 'https://env.example/v1/chat/completions', SOUL_LLM_MODEL: 'env-model', SOUL_LLM_TIMEOUT_MS: '7777' }, stdio: ['ignore', 'pipe', 'pipe'] })
  const B2 = 'http://127.0.0.1:4397'
  for (let i = 0; i < 60; i++) { try { const x = await fetch(B2 + '/api/llm'); if (x.ok) break } catch {} await sleep(150) }
  const s2 = await (await fetch(B2 + '/api/llm')).json()
  assert.equal(s2.effective.fields.url, 'file'); assert.equal(s2.effective.fields.model, 'file'); assert.equal(s2.effective.model, 'mock-small-2'); assert.equal(s2.effective.url, UP + '/v1/chat/completions'); assert.equal(s2.effective.timeoutMs, 12345)
  assert.deepEqual(s2.effective.envOverrides, []); assert.ok(s2.effective.envShadowed.includes('SOUL_LLM_URL')); assert.ok(s2.effective.envShadowed.includes('SOUL_LLM_MODEL')); assert.ok(s2.effective.envShadowed.includes('SOUL_LLM_TIMEOUT_MS'))
  // 测试连接也以草稿/文件为准，不被环境变量带走
  lastReq = null; const t2 = await (await fetch(B2 + '/api/llm/test', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: B2 }, body: '{}' })).json()
  assert.equal(t2.ok, true); assert.equal(t2.model, 'mock-small-2'); assert.equal(lastReq.url, '/v1/chat/completions'); assert.equal(lastReq.body.model, 'mock-small-2')
  studio2.kill()
  console.log('12 环境变量兜底(文件优先):', JSON.stringify({ model: s2.effective.model, overrides: s2.effective.envOverrides, shadowed: s2.effective.envShadowed }))
  // 12b) 配置文件里没有的字段（清空 url/model）→ 环境变量兜底生效，并在 envOverrides 里报出来
  r = await j('/api/llm/config', { url: '', model: '', clearKey: true }); assert.equal(r.status, 200); assert.equal(r.body.effective.on, false)
  // 清空文件字段后，保存的应是空 url/model（控制台可以关掉小模型）
  assert.equal(JSON.parse(readFileSync(CFG, 'utf8')).url, ''); assert.equal(JSON.parse(readFileSync(CFG, 'utf8')).model, '')
  const studio3 = spawn(process.execPath, [SERVER, '--port=4396'], { env: { ...baseEnv, SOUL_LLM_URL: 'https://env.example/v1/chat/completions', SOUL_LLM_MODEL: 'env-model' }, stdio: ['ignore', 'pipe', 'pipe'] })
  const B3 = 'http://127.0.0.1:4396'
  for (let i = 0; i < 60; i++) { try { const x = await fetch(B3 + '/api/llm'); if (x.ok) break } catch {} await sleep(150) }
  const s3 = await (await fetch(B3 + '/api/llm')).json()
  // 存在性优先：文件里写了空串 = 刻意清空（关闭），环境变量不再把它顶回来，只记在 envShadowed 里
  assert.equal(s3.effective.on, false); assert.equal(s3.effective.model, ''); assert.equal(s3.effective.fields.url, ''); assert.equal(s3.effective.fields.model, ''); assert.deepEqual(s3.effective.envOverrides, []); assert.ok(s3.effective.envShadowed.includes('SOUL_LLM_URL')); assert.ok(s3.effective.envShadowed.includes('SOUL_LLM_MODEL')); assert.equal(s3.config.url, '')
  // 测试连接也不被环境变量带走（草稿为空 → 真的不发请求）
  lastReq = null; const t3 = await (await fetch(B3 + '/api/llm/test', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: B3 }, body: JSON.stringify({ url: '', model: '' }) })).json()
  assert.equal(t3.ok, false); assert.equal(lastReq, null)
  studio3.kill()
  console.log('12b 文件写空=关闭(不再被环境变量顶回来):', JSON.stringify({ model: s3.effective.model, overrides: s3.effective.envOverrides, shadowed: s3.effective.envShadowed }))
  // 12c) llmConfig() 本身：文件优先于环境变量；文件缺字段时环境变量兜底；都没有时默认值
  {
    const probe = join(TMP, 'probe.config.json')
    writeFileSync(probe, JSON.stringify({ url: 'https://file.example/v1/chat/completions', model: 'file-model', key: 'file-key', timeoutMs: 2345 }))
    const savedEnv = { URL: process.env.SOUL_LLM_URL, MODEL: process.env.SOUL_LLM_MODEL, KEY: process.env.SOUL_LLM_KEY }
    process.env.SOUL_LLM_CONFIG = probe; process.env.SOUL_LLM_URL = 'https://env.example/v1/chat/completions'; process.env.SOUL_LLM_MODEL = 'env-model'; process.env.SOUL_LLM_KEY = 'env-key'
    let c1 = llmConfig(); assert.equal(c1.url, 'https://file.example/v1/chat/completions'); assert.equal(c1.model, 'file-model'); assert.equal(c1.key, 'file-key'); assert.equal(c1.timeout, 2345)
    // 文件里写了空串 = 刻意清空：不被环境变量顶回来；没写的字段（key/timeoutMs）仍由环境变量/默认值兜底
    writeFileSync(probe, JSON.stringify({ url: '', model: '' }))
    let c2 = llmConfig(); assert.equal(c2.url, ''); assert.equal(c2.model, ''); assert.equal(c2.on, false); assert.equal(c2.key, 'env-key', '文件没写 key 时环境变量兜底'); assert.equal(c2.batchSize, 6, '没写的字段用默认值')
    writeFileSync(probe, JSON.stringify({ url: 'https://file2.example/v1/chat/completions', model: 'file2', key: '' }))
    let c3 = llmConfig(); assert.equal(c3.url, 'https://file2.example/v1/chat/completions'); assert.equal(c3.key, '', '文件里写了空 key = 明确不用 key，不被环境变量顶回来'); assert.equal(c3.on, true)
    writeFileSync(probe, JSON.stringify({ url: 'https://file2.example/v1/chat/completions', model: 'file2' }))
    let c4 = llmConfig(); assert.equal(c4.key, 'env-key', '文件没写 key 字段时环境变量兜底'); assert.equal(c4.on, true)
    for (const k of ['URL', 'MODEL', 'KEY']) { if (savedEnv[k] === undefined) delete process.env['SOUL_LLM_' + k]; else process.env['SOUL_LLM_' + k] = savedEnv[k] }
    console.log('12c llmConfig(): 文件优先 / 环境变量兜底 通过')
  }

  // 13) Host 插件：childEnv 不再注入 SOUL_LLM_*；ensureSoul 的所有权规则
  const mod = await import(pathToFileURL(join(PLUGIN, 'index.js')).href)
  const pluginCfg = { llmUrl: 'https://plugin.example/v1/chat/completions', llmModel: 'plugin-model', llmKey: 'sk-plugin', llmTimeoutMs: 9999 }
  const rc = mod.resolveConfig({ dataDir: join(TMP, 'data'), ...pluginCfg }, { ...process.env, DSH_HOME: join(TMP, 'home') }); rc.node = process.execPath
  const env = mod.childEnv(rc, { llmUrl: 'https://plugin.example/v1/chat/completions', llmModel: 'plugin-model', llmKey: 'sk-plugin', llmTimeoutMs: 9999 }, {})
  assert.equal(env.SOUL_LLM_URL, undefined); assert.equal(env.SOUL_LLM_MODEL, undefined); assert.equal(env.SOUL_LLM_KEY, undefined); assert.equal(env.SOUL_LLM_TIMEOUT_MS, undefined)
  console.log('13 childEnv: 不再注入 SOUL_LLM_*')

  // 首次部署：插件配置写入 + 记下 pluginSig
  const r1 = mod.ensureSoul(rc, pluginCfg)
  const f = join(rc.soulDir, 'mind', 'llm.config.json')
  let disk2 = JSON.parse(readFileSync(f, 'utf8'))
  assert.equal(r1.copied, true); assert.equal(disk2.url, pluginCfg.llmUrl); assert.equal(disk2.model, 'plugin-model'); assert.equal(disk2.key, 'sk-plugin'); assert.equal(disk2.timeoutMs, 9999); assert.ok(disk2.pluginSig); assert.equal(disk2.updatedAt, undefined)
  // 再次启动、签名一致：不重写（内容/ mtime 不变）
  const mt1 = (await import('node:fs')).statSync(f).mtimeMs; await sleep(30)
  const r2 = mod.ensureSoul(rc, pluginCfg)
  assert.equal(r2.llmKept, false); assert.equal((await import('node:fs')).statSync(f).mtimeMs, mt1)
  // 控制台保存（updatedAt、无 pluginSig）→ 插件重启即使带同样/不同的插件配置也不覆盖
  disk2.url = 'https://console.example/v1/chat/completions'; disk2.model = 'console-model'; disk2.key = 'sk-console'; delete disk2.pluginSig; disk2.updatedAt = '2026-01-01T00:00:00.000Z'
  writeFileSync(f, JSON.stringify(disk2, null, 2))
  const r3 = mod.ensureSoul(rc, pluginCfg)
  assert.equal(r3.llmKept, true); assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')), disk2)
  const r3b = mod.ensureSoul(rc, { ...pluginCfg, llmModel: 'another-plugin-model' })
  assert.equal(r3b.llmKept, true); assert.deepEqual(JSON.parse(readFileSync(f, 'utf8')), disk2)
  // 控制台清空了地址和模型（仍是控制台保存的）→ 插件也不复活旧值
  const cleared = { ...disk2, url: '', model: '' }; writeFileSync(f, JSON.stringify(cleared, null, 2))
  const r3c = mod.ensureSoul(rc, pluginCfg); assert.equal(r3c.llmKept, true); assert.equal(JSON.parse(readFileSync(f, 'utf8')).url, '')
  console.log('14 ensureSoul 所有权: 控制台保存后不被插件配置覆盖（含清空场景）')
  // 旧版插件写的文件（无签名无 updatedAt）→ 插件配置接管并补签名
  writeFileSync(f, JSON.stringify({ url: 'https://old.example/v1/chat/completions', model: 'old', key: 'k-old', timeoutMs: 45000, maxTokens: 111 }))
  const r4 = mod.ensureSoul(rc, pluginCfg)
  disk2 = JSON.parse(readFileSync(f, 'utf8'))
  assert.equal(r4.llmKept, false); assert.equal(disk2.url, pluginCfg.llmUrl); assert.equal(disk2.model, 'plugin-model'); assert.equal(disk2.maxTokens, 111, '旧文件里的高级参数保留'); assert.ok(disk2.pluginSig)
  // 插件配置改了 → 签名不符 → 重写
  const cfg5 = { ...pluginCfg, llmModel: 'plugin-model-v2' }
  const rc5 = mod.resolveConfig({ dataDir: join(TMP, 'data'), ...cfg5 }, { ...process.env, DSH_HOME: join(TMP, 'home') }); rc5.node = process.execPath
  const r5 = mod.ensureSoul(rc5, cfg5); disk2 = JSON.parse(readFileSync(f, 'utf8'))
  assert.equal(r5.llmKept, false); assert.equal(disk2.model, 'plugin-model-v2')
  // 插件配置全空 → 不碰文件
  const snap = readFileSync(f, 'utf8'); const rcEmpty = mod.resolveConfig({ dataDir: join(TMP, 'data') }, { ...process.env, DSH_HOME: join(TMP, 'home') }); rcEmpty.node = process.execPath; const r6 = mod.ensureSoul(rcEmpty, {}); assert.equal(readFileSync(f, 'utf8'), snap); assert.equal(r6.llmKept, false)
  console.log('15 ensureSoul 插件配置: 旧文件升级/配置变更重写/留空不动 全部通过')
} finally {
  studio.kill(); upstream.close(); await sleep(300); try { rmSync(TMP, { recursive: true, force: true }) } catch {}
}
console.log('ALL PASS studio-llm-config')
process.exit(0)
