/**
 * dsh-soul-mind · 灵魂系统 Host 插件
 *
 * 一个包 = 人格 + 记忆 + 情绪 + 认知层 + 控制台：
 *   ① 首次启动把包内 runtime/soul 复制到数据目录（默认 <DSH_HOME>/plugins-data/soul-mind/soul），
 *      之后所有记忆/人格/情绪都写在那里，升级插件不丢；包里带着编译好的人格与记忆库（可用 fresh:true 从空白开始）。
 *   ② 把 dataDir/shared-fish/persona.md（内核 + 生长倾向 + 此刻的心智活页）注册成 system prompt 段，每轮现渲染。
 *   ③ 每 tickMs 毫秒跑一轮：ingest → tick → maintenance → work ingest → evolve → live（全部本地 node 子进程，不需要计划任务）。
 *   ④ 起本地控制台（默认 127.0.0.1:4318），崩了下一轮自动拉起。
 *   ⑤ 小模型（OpenAI 兼容 /chat/completions）在控制台「小模型」页签里可视化配置（写 dataDir/soul/mind/llm.config.json，保存即生效）。
 *      插件配置里的 llmUrl / llmModel / llmKey / llmTimeoutMs 仍可用：只在控制台还没保存过时作为初始值写入文件，之后不再覆盖控制台里的修改。
 *      没配也能跑：抽取退回本地规则，向量/重排走包内自带的 bge 模型。
 */
import { existsSync, mkdirSync, cpSync, copyFileSync, readFileSync, writeFileSync, appendFileSync, readdirSync, statSync, rmSync, renameSync, openSync, closeSync } from 'node:fs'
import { dirname, join, resolve, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const BUNDLED = join(HERE, 'runtime', 'soul')
export const name = 'soul-mind'
export const PLUGIN_VERSION = '1.1.0'

// ---------- 路径解析（全部可覆盖，绝不写死某台机器） ----------
export function homeDirOf(env = process.env) { return env.USERPROFILE || env.HOME || env.HOMEPATH || homedir() }

export function resolveHome(cfg = {}, env = process.env) {
  if (cfg.dshHome) return resolve(cfg.dshHome)
  if (env.DSH_HOME) return resolve(env.DSH_HOME)
  try { if (env.DSH_PROFILE_DIR) { const prof = resolve(env.DSH_PROFILE_DIR); const ps = dirname(prof); if (basename(ps) === 'profiles') return dirname(ps) } } catch {}
  const base = join(homeDirOf(env), '.dsh')
  try { if (existsSync(join(base, 'dsh-go', 'profiles'))) return join(base, 'dsh-go') } catch {}
  return base
}

export function resolveDataDir(cfg = {}, home, env = process.env) {
  return resolve(cfg.dataDir || env.SOUL_DATA_DIR || join(home, 'plugins-data', 'soul-mind'))
}

export function resolveNode(cfg = {}, env = process.env, home = resolveHome(cfg, env)) {
  const cands = []
  if (cfg.nodePath) cands.push(cfg.nodePath)
  if (env.SOUL_NODE) cands.push(env.SOUL_NODE)
  try { const rt = join(home, 'dsh-runtimes'); for (const d of readdirSync(rt)) { cands.push(join(rt, d, 'dependencies', 'node', 'bin', 'node.exe')); cands.push(join(rt, d, 'dependencies', 'node', 'bin', 'node')) } } catch {}
  cands.push(process.execPath)
  for (const c of cands) { try { if (c && existsSync(c) && /(^|[\\/])node(\.exe)?$/i.test(c)) return c } catch {} }
  return 'node'
}

export function resolveConfig(cfg = {}, env = process.env) {
  const home = resolveHome(cfg, env)
  const dataDir = resolveDataDir(cfg, home, env)
  const soulDir = join(dataDir, 'soul')
  // 人格段由本插件自己注入：不填 / null / 空串 / true 都注册，只有显式 false 才不注册。
  const mode = cfg.registerPrompt
  const registerPrompt = mode === undefined || mode === null || mode === '' ? true : !!mode
  return {
    home, dataDir, soulDir,
    node: resolveNode(cfg, env, home),
    sessionsDir: cfg.sessionsDir ? resolve(cfg.sessionsDir) : join(home, 'sessions'),
    tickMs: Math.max(15000, Number(cfg.tickMs) || 600000),
    bootDelayMs: Math.max(0, Number(cfg.bootDelayMs ?? 4000)),
    stepTimeoutMs: Math.max(10000, Number(cfg.stepTimeoutMs) || 180000),
    registerPrompt, sectionOrder: Number(cfg.sectionOrder) || 101,
    studio: cfg.studio !== false, studioPort: Number(cfg.studioPort) || 4318,
    fresh: cfg.fresh === true, allWorkspaces: cfg.allWorkspaces === true,
    llmUrl: String(cfg.llmUrl || ''), llmModel: String(cfg.llmModel || ''), llmKey: String(cfg.llmKey || ''), llmTimeoutMs: Number(cfg.llmTimeoutMs) || 45000,
    logFile: join(dataDir, 'soul-mind.log'),
  }
}

export function childEnv(rc, cfg = {}, base = process.env) {
  const e = { ...base }
  e.SOUL_DB = join(rc.soulDir, 'mind', 'soul.db')
  e.SOUL_SESSIONS_DIR = rc.sessionsDir
  // 小模型配置统一走 dataDir/soul/mind/llm.config.json（控制台「小模型」页签读写同一份），
  // 不再把插件配置里的 llm* 注入成 SOUL_LLM_* 环境变量——环境变量优先级最高，会盖掉控制台里保存的值。
  // 不把宿主里别的 SOUL_DB / SOUL_SESSIONS_DIR 漏进来（上面已显式设置）
  return e
}

// 插件配置里小模型四元组的指纹：用来判断 llm.config.json 是插件写的还是控制台保存的
export function pluginLlmSig(rc, cfg = {}) {
  return createHash('sha256').update(JSON.stringify([rc.llmUrl, rc.llmModel, cfg.llmKey || '', rc.llmTimeoutMs])).digest('hex').slice(0, 16)
}

function log(rc, msg) { try { mkdirSync(dirname(rc.logFile), { recursive: true }); appendFileSync(rc.logFile, new Date().toISOString() + ' ' + msg + '\n') } catch {} }

// ---------- 更新/重装：把包内新版运行代码与未被改过的人格源文件同步进已有数据目录 ----------
// 只动「代码」和「用户没改过的人格源文件」；记忆库、状态、配置、用户改过的内核/traits 一律不碰。
// 人格源文件：traits.json + kernel.md（旧数据目录的 kernel/*.md 会合并成 kernel.md，原目录保留）。
function listBundled(dir, filter) {
  try { return readdirSync(join(BUNDLED, dir)).filter(filter).sort() } catch { return [] }
}
function sha256(buf) { return createHash('sha256').update(buf).digest('hex').slice(0, 16) }
function bundledCodeFiles() {
  return ['compile.mjs', 'studio/server.mjs', 'studio/public/index.html', ...listBundled('mind', (f) => f.endsWith('.mjs')).map((f) => 'mind/' + f)]
}
function bundledAssetFiles() {
  // 新版人格内核是一整篇 kernel.md；若包内还是过渡期的 kernel/*.md 分篇，继续当资产同步（兼容旧包）。
  if (existsSync(join(BUNDLED, 'kernel.md'))) return ['traits.json', 'kernel.md']
  return ['traits.json', ...listBundled('kernel', (f) => f.endsWith('.md')).map((f) => 'kernel/' + f)]
}
function codeStamp() {
  const h = createHash('sha256')
  for (const rel of bundledCodeFiles()) { try { h.update(rel + '\0'); h.update(readFileSync(join(BUNDLED, rel))) } catch {} }
  return h.digest('hex').slice(0, 16)
}
function readStamp(file) { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null } }
// 历次公开发布的人格源文件默认哈希（包内 runtime/soul/asset-history.json）
// 用途只有一个：老用户的数据目录没有版本戳（或版本戳是过渡版写错的）时，判断磁盘上的 traits/kernel 是不是「原厂默认、没被改过」。
let assetHistoryCache = null
function assetHistoryHashes(rel) {
  if (assetHistoryCache === null) {
    assetHistoryCache = new Map()
    try {
      const j = JSON.parse(readFileSync(join(BUNDLED, 'asset-history.json'), 'utf8'))
      for (const r of (j && Array.isArray(j.releases) ? j.releases : [])) {
        for (const [k, v] of Object.entries((r && r.assets) || {})) {
          if (typeof v !== 'string' || !/^[0-9a-f]{16}$/.test(v)) continue
          if (!assetHistoryCache.has(k)) assetHistoryCache.set(k, new Set())
          assetHistoryCache.get(k).add(v)
        }
      }
    } catch {}
  }
  return assetHistoryCache.get(rel) || new Set()
}
function syncRuntimeCode(rc) {
  const stampFile = join(rc.soulDir, '.bundle-code')
  const prev = readStamp(stampFile) || {}
  const wantCode = codeStamp()
  let code = 0, assets = 0, kept = 0
  const errors = []
  for (const rel of bundledCodeFiles()) {
    const src = join(BUNDLED, rel), dst = join(rc.soulDir, rel)
    try {
      if (!existsSync(src)) continue
      mkdirSync(dirname(dst), { recursive: true })
      const a = readFileSync(src), b = existsSync(dst) ? readFileSync(dst) : null
      if (!b || !a.equals(b)) { writeFileSync(dst, a); code++ }
    } catch (e) { errors.push(rel + ': ' + ((e && e.message) || e)) }
  }
  const nextAssets = {}
  for (const rel of bundledAssetFiles()) {
    const src = join(BUNDLED, rel), dst = join(rc.soulDir, rel)
    try {
      if (!existsSync(src)) continue
      const a = readFileSync(src), ha = sha256(a)
      nextAssets[rel] = ha
      const hb = existsSync(dst) ? sha256(readFileSync(dst)) : null
      // 老格式数据目录（只有 soul/kernel/*.md 分篇、还没有 kernel.md）：合并成一篇 kernel.md，原目录留档不删。
      // 必须在这里做：否则下一步「缺文件 → 补」会把包内的模板 kernel.md 写进去，把用户的老内核顶掉。
      if (rel === 'kernel.md' && hb === null) {
        const kdir = join(rc.soulDir, 'kernel')
        const names = existsSync(kdir) ? readdirSync(kdir).filter((n) => /^\d+.*\.md$/.test(n)).sort() : []
        if (names.length) {
          const merged = names.map((n) => readFileSync(join(kdir, n), 'utf8').trim()).join('\n\n') + '\n'
          mkdirSync(dirname(dst), { recursive: true }); writeFileSync(dst, merged, 'utf8'); assets++
          log(rc, 'migrated legacy kernel/ (' + names.join(', ') + ') -> kernel.md')
          continue
        }
      }
      if (hb === ha) continue                       // 已一致
      if (hb === null) { mkdirSync(dirname(dst), { recursive: true }); writeFileSync(dst, a); assets++; continue } // 缺文件 → 补
      // 只有确认「用户没动过」才让新版覆盖，两路证据取或：
      //   ① 版本戳：磁盘哈希 === 上次部署时包内的默认哈希（新版插件部署/升级过的用户）
      //   ② 历史默认表：磁盘哈希 === 历次公开发布过的默认哈希（直接从旧公开版升级上来、没有版本戳的老用户；
      //      以及被过渡版写错戳的用户——戳里记了新哈希、磁盘上还是旧默认）
      const prevBase = prev.assets && prev.assets[rel]
      const knownDefault = assetHistoryHashes(rel).has(hb)
      if ((prevBase && hb === prevBase) || knownDefault) { writeFileSync(dst, a); assets++ } // 原厂默认 → 跟随新版
      else kept++ // 用户改过 → 保留用户的
    } catch (e) { errors.push(rel + ': ' + ((e && e.message) || e)) }
  }
  try { writeFileSync(stampFile, JSON.stringify({ code: wantCode, assets: nextAssets }) + '\n', 'utf8') } catch (e) { errors.push('.bundle-code: ' + ((e && e.message) || e)) }
  return { updated: code + assets, code, assets, kept, errors }
}

// ---------- 首次部署：把包内 runtime/soul 复制到数据目录 ----------
export function ensureSoul(rc, cfg = {}) {
  let copied = false, upgraded = 0, keptAssets = 0, syncError = ''
  if (!existsSync(rc.soulDir)) {
    mkdirSync(rc.dataDir, { recursive: true })
    cpSync(BUNDLED, rc.soulDir, { recursive: true })
    copied = true
  }
  const mind = join(rc.soulDir, 'mind')
  try { mkdirSync(join(rc.dataDir, 'shared-fish'), { recursive: true }) } catch {}
  // 包内必须自带的运行文件检查（缺了就是打包错了）
  // node_modules 不再随仓库分发，改由 postinstall（scripts/install-deps.mjs）补齐；
  // 缺了只降级不抛错：store.mjs 走 node:sqlite/FTS5，不依赖 transformers。
  for (const need of ['store.mjs', 'extract.mjs', 'cli.mjs', 'ingest.mjs', 'live.mjs']) {
    if (!existsSync(join(mind, need))) throw new Error('灵魂包不完整，缺少 mind/' + need)
  }
  if (!existsSync(join(mind, 'node_modules', '@huggingface', 'transformers'))) {
    rc.vectorDepsMissing = true
    log(rc, '未找到 mind/node_modules/@huggingface/transformers：向量检索降级为关键词 + 记忆图。补齐请在该目录跑 node scripts/install-deps.mjs')
  }
  // 已有数据目录（更新/重装/重启）：把新版运行代码同步进去，记忆库/状态/配置/改过的内核与 traits 原样保留
  try {
    const r = syncRuntimeCode(rc); upgraded = r.updated; keptAssets = r.kept
    if (r.errors && r.errors.length) syncError = r.errors.join('; ')
  } catch (e) { syncError = (e && e.message) || String(e) }
  if (syncError) log(rc, 'syncRuntimeCode error: ' + syncError)
  // 小模型配置：dataDir/soul/mind/llm.config.json 是唯一落点，控制台「小模型」页签保存的配置是权威来源。
  //   · 文件由控制台保存过（有 updatedAt、无 pluginSig）→ 插件配置不覆盖，重启/升级都不动它
  //   · 文件不存在 / 旧版插件写的（无签名无 updatedAt）/ 文件里的 pluginSig 与当前插件配置不符 → 用插件配置写入并记下 pluginSig
  //   · 签名一致 → 已同步，不重写（mtime 不变）
  let llmKept = false
  if (rc.llmUrl && rc.llmModel) {
    const f = join(mind, 'llm.config.json')
    let cur = null
    try { cur = JSON.parse(readFileSync(f, 'utf8')) } catch {}
    if (!cur || typeof cur !== 'object') cur = null
    const sig = pluginLlmSig(rc, cfg)
    const consoleOwned = !!(cur && cur.updatedAt && !cur.pluginSig)
    if (consoleOwned) { llmKept = true }
    else if (!cur || cur.pluginSig !== sig) {
      const next = { url: rc.llmUrl, model: rc.llmModel, key: cfg.llmKey || '', timeoutMs: rc.llmTimeoutMs }
      if (cur) for (const k of ['maxTokens', 'batchMaxTokens', 'batchSize']) if (cur[k] !== undefined) next[k] = cur[k]
      next.pluginSig = sig
      writeFileSync(f, JSON.stringify(next, null, 2) + '\n', 'utf8')
    }
  }
  // fresh：首次部署时从空白灵魂开始（不带主人的记忆库与历史）
  if (copied && rc.fresh) {
    for (const f of ['soul.db', 'soul.db-wal', 'soul.db-shm', 'ingest-state.json', 'work-state.json', 'backfill-state.json', 'due.json', 'llm-usage.jsonl']) { try { rmSync(join(mind, f), { force: true }) } catch {} }
    try { writeFileSync(join(mind, 'live.md'), '', 'utf8') } catch {}
  }
  if (llmKept) log(rc, '小模型配置已由控制台保存过，插件配置 llmUrl/llmModel/llmKey 不再覆盖它')
  return { copied, upgraded, keptAssets, syncError, soulDir: rc.soulDir, llmKept }
}

// ---------- 子进程执行 ----------
function run(node, script, args, { env, cwd, timeout }) {
  return new Promise((resolveP) => {
    try {
      execFile(node, [script, ...args], { env, cwd, timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
        resolveP({ ok: !err, code: err ? (err.code ?? 1) : 0, stdout: String(stdout || '').slice(-4000), stderr: String(stderr || '').slice(-2000) })
      })
    } catch (e) { resolveP({ ok: false, code: -1, stdout: '', stderr: String(e && e.message || e) }) }
  })
}

export function compilePersona(rc, cfg, baseEnv) {
  return run(rc.node, join(rc.soulDir, 'compile.mjs'), ['--apply'], { env: childEnv(rc, cfg, baseEnv), cwd: rc.soulDir, timeout: 60000 })
}

export async function runSync(rc, cfg, baseEnv = process.env) {
  const env = childEnv(rc, cfg, baseEnv)
  const mind = join(rc.soulDir, 'mind')
  const steps = [
    ['ingest', join(mind, 'ingest.mjs'), ['--window=0', '--per-session=40', ...(rc.allWorkspaces ? ['--all-workspaces'] : [])]],
    ['tick', join(mind, 'cli.mjs'), ['tick']],
    ['maintenance', join(mind, 'maintenance.mjs'), []],
    ['work', join(mind, 'cli.mjs'), ['work', 'ingest']],
    ['evolve', join(mind, 'cli.mjs'), ['evolve']],
    ['live', join(mind, 'live.mjs'), []],
  ]
  const report = {}
  for (const [k, script, args] of steps) {
    let r = await run(rc.node, script, args, { env, cwd: rc.soulDir, timeout: rc.stepTimeoutMs })
    // 数据库偶发被占（宿主/控制台刚启动时）：退避重试一次，不把这一轮直接判失败
    if (!r.ok && /database is locked|SQLITE_BUSY/i.test(r.stderr || '')) { await new Promise(x => setTimeout(x, 1500)); r = await run(rc.node, script, args, { env, cwd: rc.soulDir, timeout: rc.stepTimeoutMs }) }
    report[k] = { ok: r.ok, code: r.code, tail: (r.ok ? r.stdout : r.stderr || r.stdout).trim().split('\n').pop().slice(0, 300) }
    if (k === 'evolve' && !r.ok) log(rc, 'evolve failed: ' + r.stderr.slice(-300))
    if (k === 'ingest' && !r.ok) log(rc, 'ingest failed: ' + r.stderr.slice(-300))
  }
  return report
}

// ---------- 控制台子进程 ----------
async function studioAlive(port) {
  try { const r = await fetch('http://127.0.0.1:' + port + '/api/overview', { signal: AbortSignal.timeout(1500) }); return r.ok } catch { return false }
}
function startStudio(rc, cfg, baseEnv, slot) {
  if (!rc.studio) return
  if (slot.studio && slot.studio.exitCode === null) return
  try {
    const errFile = join(rc.dataDir, 'studio.err.log')
    let errFd = 'ignore'; try { errFd = openSync(errFile, 'a') } catch {}
    const child = spawn(rc.node, [join(rc.soulDir, 'studio', 'server.mjs'), '--port=' + rc.studioPort], { env: childEnv(rc, cfg, baseEnv), cwd: rc.soulDir, stdio: ['ignore', 'ignore', errFd], windowsHide: true })
    try { if (typeof errFd === 'number') closeSync(errFd) } catch {}
    child.on('exit', () => { if (slot.studio === child) slot.studio = null })
    child.unref?.()
    slot.studio = child
    slot.studioStartedAt = Date.now()
  } catch (e) { log(rc, 'studio spawn failed: ' + String(e && e.message || e)) }
}
function stopStudio(slot) { try { if (slot.studio && slot.studio.exitCode === null) slot.studio.kill() } catch {} ; slot.studio = null }

// ---------- 提示词段 ----------
export function readPersona(rc) {
  try { return readFileSync(join(rc.dataDir, 'shared-fish', 'persona.md'), 'utf8') } catch { return '' }
}

// ---------- 插件入口 ----------
export function apply(ctx, config = {}) {
  const rc = resolveConfig(config)
  const cfg = config
  const slot = (globalThis[Symbol.for('dsh-soul-mind.slot')] ||= { running: false, timer: null, studio: null, lastSync: null, lastReport: null, lastErr: null })
  const info = (m) => { try { ctx.logger?.info?.('[soul-mind] ' + m) } catch {} ; log(rc, m) }

  try {
    const prov = ensureSoul(rc, cfg)
    info('data dir ' + rc.dataDir + (prov.copied ? ' (首次部署：已从包内释放灵魂)' : '') + (prov.upgraded ? ' (已同步新版运行代码 ' + prov.upgraded + ' 个文件；记忆与配置未动' + (prov.keptAssets ? '，保留你改过的内核/traits ' + prov.keptAssets + ' 个' : '') + ')' : '') + (prov.syncError ? ' · 同步新版运行代码出错（已继续启动，数据未动）: ' + prov.syncError : ''))
  } catch (e) { slot.lastErr = String(e && e.message || e); info('部署失败: ' + slot.lastErr) }

  // ① system prompt 段：每轮现读 persona.md（内核 + 生长倾向 + 此刻的心智活页）
  if (rc.registerPrompt && typeof ctx.inject === 'function') {
    ctx.inject(['systemPrompt'], (sctx) => {
      try {
        sctx.effect(() => sctx.systemPrompt.section({
          name: 'soul-mind:persona',
          order: rc.sectionOrder,
          interpolate: false,
          text: () => readPersona(rc),
        }), 'soul-mind: persona section')
        slot.sectionRegistered = true
        info('人格段已注册（order ' + rc.sectionOrder + '，每轮现渲染）')
      } catch (e) { slot.sectionRegistered = false; info('段注册失败: ' + String(e && e.message || e)) }
    })
  }

  // ② 自动同步：boot 后延迟一轮，之后每 tickMs 一轮；同一时间只跑一轮
  const tick = async (reason) => {
    if (slot.running) return { skipped: true }
    slot.running = true
    const t0 = Date.now()
    try {
      const c = await compilePersona(rc, cfg)
      if (!c.ok) log(rc, 'compile failed: ' + c.stderr.slice(-200))
      const report = await runSync(rc, cfg)
      // 同步跑完再拉控制台：避免控制台启动时的建表/自愈与首轮 ingest 抢数据库锁
      if (rc.studio) { const alive = await studioAlive(rc.studioPort); if (!alive) startStudio(rc, cfg, process.env, slot) }
      slot.lastSync = Date.now(); slot.lastReport = report; slot.lastErr = null
      log(rc, 'sync(' + reason + ') ' + (Date.now() - t0) + 'ms ' + Object.entries(report).map(([k, v]) => k + ':' + (v.ok ? 'ok' : 'FAIL')).join(' '))
      return report
    } catch (e) { slot.lastErr = String(e && e.message || e); log(rc, 'sync error: ' + slot.lastErr); return { error: slot.lastErr } }
    finally { slot.running = false }
  }
  slot.tick = tick

  // 启动：稍等宿主装配完再跑首轮（释放数据、编译人格、起控制台、首轮同步）
  const bootTimer = setTimeout(() => { Promise.resolve().then(() => tick('boot')).catch(() => {}) }, rc.bootDelayMs)
  bootTimer.unref?.()
  if (typeof ctx.effect === 'function') ctx.effect(() => () => { try { clearTimeout(bootTimer) } catch {} ; stopStudio(slot) })
  else if (typeof ctx.on === 'function') ctx.on('dispose', () => { try { clearTimeout(bootTimer) } catch {} ; stopStudio(slot) })

  if (slot.timer) { try { clearInterval(slot.timer) } catch {} }
  slot.timer = setInterval(() => { Promise.resolve().then(() => tick('timer')).catch(() => {}) }, rc.tickMs)
  slot.timer.unref?.()
  if (typeof ctx.effect === 'function') ctx.effect(() => () => { try { clearInterval(slot.timer) } catch {} })

  // ③ 状态查询（供调试 / 自检）
  return { config: rc, tick, get state() { return { running: slot.running, lastSync: slot.lastSync, lastReport: slot.lastReport, lastErr: slot.lastErr, studioPid: slot.studio?.pid || null, sectionRegistered: !!slot.sectionRegistered } } }
}
