// 升级/重装保护自检：模拟「已有个人数据 → 插件换成新版 → 再次 ensureSoul」，确认数据/配置/手改内核不丢，新版代码生效
import { mkdirSync, rmSync, existsSync, writeFileSync, readFileSync, cpSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const FIX = join(ROOT, 'test', 'fixtures', 'legacy-kernel')
const LEGACY_FILES = ['01-identity.md', '02-voice.md', '03-dynamics.md', '04-work.md', '05-memory.md', '06-growth.md']
const T = join(tmpdir(), 'soul-upgrade-test')
rmSync(T, { recursive: true, force: true })
const HOME = join(T, 'home')
const PKG = join(T, 'pkg')
mkdirSync(HOME, { recursive: true })
mkdirSync(PKG, { recursive: true })
cpSync(join(ROOT, 'index.js'), join(PKG, 'index.js'))
cpSync(join(ROOT, 'runtime', 'soul'), join(PKG, 'runtime', 'soul'), { recursive: true })
const mod = await import(pathToFileURL(join(PKG, 'index.js')).href)
const env = { ...process.env, DSH_HOME: HOME }
const h16 = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 16)
// 把某个数据目录铺成旧版格式：soul/kernel/ 六篇分篇、没有 kernel.md
function layLegacyKernel(soulDir) {
  mkdirSync(join(soulDir, 'kernel'), { recursive: true })
  for (const n of LEGACY_FILES) cpSync(join(FIX, n), join(soulDir, 'kernel', n))
  rmSync(join(soulDir, 'kernel.md'), { force: true })
}

// 1) registerPrompt 开关：默认恒注册，只有显式 false 才关闭（完整矩阵见 test/register-prompt.test.mjs）
const cfgBase = { dshHome: HOME }
const envBase = { ...env, DSH_PROFILE_DIR: '' }
assert.equal(mod.resolveConfig({ ...cfgBase }, envBase).registerPrompt, true, '不填 registerPrompt：默认应注册人格段')
assert.equal(mod.resolveConfig({ ...cfgBase, registerPrompt: true }, envBase).registerPrompt, true, '显式 true 强制注册')
assert.equal(mod.resolveConfig({ ...cfgBase, registerPrompt: false }, envBase).registerPrompt, false, '显式 false 不注册')
assert.equal(mod.resolveConfig({ ...cfgBase, registerPrompt: null }, envBase).registerPrompt, true, 'null 视为默认注册')
assert.equal(mod.resolveConfig({ ...cfgBase, registerPrompt: '' }, envBase).registerPrompt, true, '空串视为默认注册')

// 2) 首次部署：释放灵魂到数据目录
const rc = mod.resolveConfig({ ...cfgBase, registerPrompt: true }, env)
const first = mod.ensureSoul(rc, {})
assert.equal(first.copied, true, '首次应释放')
assert.equal(first.upgraded, 0, '首次没有升级')
const D = rc.soulDir
assert.ok(existsSync(join(D, 'mind', 'store.mjs')), '包内运行代码已释放')
assert.ok(existsSync(join(D, 'mind', 'node_modules')), '包内依赖已释放')
assert.ok(existsSync(join(D, 'mind', 'models')), '包内向量模型已释放')
assert.ok(existsSync(join(D, '.bundle-code')), '已写版本戳')
assert.ok(existsSync(join(D, 'kernel.md')), '新版释放的是整篇 kernel.md')
assert.ok(!existsSync(join(D, 'kernel', '01-identity.md')), '新版不再释放 kernel/ 分篇')

// 3) 模拟个人数据与用户手改（只改 traits；kernel.md 保持默认，用来验证跟随新版）
writeFileSync(join(D, 'mind', 'soul.db'), 'personal-db-v1')
writeFileSync(join(D, 'mind', 'soul.db-wal'), 'wal-v1')
writeFileSync(join(D, 'mind', 'llm.config.json'), '{"url":"https://example.invalid/v1/chat/completions","model":"m","key":"k"}')
writeFileSync(join(D, 'mind', 'live.md'), '# 此刻的心智 个人活页')
writeFileSync(join(D, 'mind', 'ingest-state.json'), '{"done":["s1"]}')
writeFileSync(join(D, 'mind', 'work-state.json'), '{"cursor":7}')
writeFileSync(join(D, 'mind', 'due.json'), '[]')
const userTraits = readFileSync(join(D, 'traits.json'), 'utf8').replace('嘴硬心软', '用户改过的嘴硬心软')
writeFileSync(join(D, 'traits.json'), userTraits)

// 4) 模拟新版插件：改了运行代码、改了 kernel.md 默认值、改了 traits 默认值
appendFileSync(join(PKG, 'runtime', 'soul', 'mind', 'cli.mjs'), '\n// v-next code marker\n')
appendFileSync(join(PKG, 'runtime', 'soul', 'kernel.md'), '\n- 新版内核新增的一条\n')
writeFileSync(join(PKG, 'runtime', 'soul', 'traits.json'), readFileSync(join(PKG, 'runtime', 'soul', 'traits.json'), 'utf8').replace('嘴硬心软', '新版默认嘴硬心软'))

// 5) 再次 ensureSoul（= 更新/重装后启动）
const second = mod.ensureSoul(rc, {})
assert.equal(second.copied, false, '已有数据目录不应重新释放')
assert.ok(second.upgraded >= 2, '新版代码与没改过的 kernel.md 应被同步: ' + JSON.stringify(second))
assert.equal(second.keptAssets, 1, '用户改过的 traits 应保留: ' + JSON.stringify(second))
assert.equal(readFileSync(join(D, 'mind', 'soul.db'), 'utf8'), 'personal-db-v1', '记忆库原样')
assert.equal(readFileSync(join(D, 'mind', 'soul.db-wal'), 'utf8'), 'wal-v1', 'WAL 原样')
assert.equal(readFileSync(join(D, 'mind', 'live.md'), 'utf8'), '# 此刻的心智 个人活页', '活页原样')
assert.equal(readFileSync(join(D, 'mind', 'ingest-state.json'), 'utf8'), '{"done":["s1"]}', '摄取游标原样')
assert.equal(readFileSync(join(D, 'mind', 'work-state.json'), 'utf8'), '{"cursor":7}', '工作记忆游标原样')
assert.equal(readFileSync(join(D, 'mind', 'llm.config.json'), 'utf8'), '{"url":"https://example.invalid/v1/chat/completions","model":"m","key":"k"}', '小模型配置原样')
assert.ok(readFileSync(join(D, 'mind', 'cli.mjs'), 'utf8').includes('v-next code marker'), '新版运行代码已生效')
assert.ok(readFileSync(join(D, 'kernel.md'), 'utf8').includes('新版内核新增的一条'), '用户没改过的 kernel.md 跟随新版')
assert.ok(readFileSync(join(D, 'traits.json'), 'utf8').includes('用户改过的嘴硬心软'), '用户改过的 traits 保留')
assert.ok(!readFileSync(join(D, 'traits.json'), 'utf8').includes('新版默认嘴硬心软'), '新版默认值不覆盖用户 traits')

// 6) 幂等：再启动一次不再重复改动
const third = mod.ensureSoul(rc, {})
assert.equal(third.upgraded, 0, '没有新版变化时不应再动文件: ' + JSON.stringify(third))
assert.equal(third.keptAssets, 1, '用户改过的那一个文件继续被保留')

// 7) fresh: true 只在首次部署时清空；已有数据时不会清
const fourth = mod.ensureSoul(rc, { fresh: true })
assert.equal(fourth.copied, false)
assert.equal(readFileSync(join(D, 'mind', 'soul.db'), 'utf8'), 'personal-db-v1', '已有数据时 fresh 不生效')

// 8) 历史默认哈希表：旧公开版（六篇 kernel/*.md）与新公开版（kernel.md）的默认哈希都要在
const hist = JSON.parse(readFileSync(join(ROOT, 'runtime', 'soul', 'asset-history.json'), 'utf8'))
assert.ok(Array.isArray(hist.releases) && hist.releases.length >= 2, 'asset-history.json 应保留旧版并追加新版 release')
const oldDefaults = Object.assign({}, ...hist.releases.map((r) => r.assets || {}))
for (const rel of ['traits.json', ...LEGACY_FILES.map((n) => 'kernel/' + n)]) {
  assert.ok(typeof oldDefaults[rel] === 'string', 'asset-history 缺旧公开版默认哈希: ' + rel)
}
// 旧版夹具（test/fixtures/legacy-kernel）字节必须与 asset-history 记录的旧默认哈希一致
for (const n of LEGACY_FILES) assert.equal(h16(readFileSync(join(FIX, n))), oldDefaults['kernel/' + n], '旧内核夹具哈希应与 asset-history 一致: ' + n)
// 当前包内默认值 == 最新 release 的 kernel.md / traits 哈希
assert.equal(h16(readFileSync(join(ROOT, 'runtime', 'soul', 'kernel.md'))), oldDefaults['kernel.md'], 'asset-history 应记录当前 kernel.md 默认哈希')
assert.equal(h16(readFileSync(join(ROOT, 'runtime', 'soul', 'traits.json'))), oldDefaults['traits.json'], 'asset-history 应记录当前 traits.json 默认哈希')

// 老用户直升高版：数据目录是旧格式（soul/kernel/ 六篇、没有 kernel.md、没有版本戳）
const T2 = join(tmpdir(), 'soul-upgrade-olduser-test')
rmSync(T2, { recursive: true, force: true })
const HOME2 = join(T2, 'home'), PKG2 = join(T2, 'pkg')
mkdirSync(HOME2, { recursive: true }); mkdirSync(PKG2, { recursive: true })
cpSync(join(ROOT, 'index.js'), join(PKG2, 'index.js'))
cpSync(join(ROOT, 'runtime', 'soul'), join(PKG2, 'runtime', 'soul'), { recursive: true })
const mod2 = await import(pathToFileURL(join(PKG2, 'index.js')).href)
const rc2 = mod2.resolveConfig({ dshHome: HOME2, registerPrompt: true }, env)
cpSync(join(PKG2, 'runtime', 'soul'), rc2.soulDir, { recursive: true })
layLegacyKernel(rc2.soulDir)
rmSync(join(rc2.soulDir, '.bundle-code'), { force: true })
assert.ok(!existsSync(join(rc2.soulDir, '.bundle-code')), '老用户数据目录没有版本戳')
assert.ok(!existsSync(join(rc2.soulDir, 'kernel.md')), '老用户数据目录还没有 kernel.md')
const D2 = rc2.soulDir
writeFileSync(join(D2, 'mind', 'soul.db'), 'personal-olduser')
writeFileSync(join(D2, 'mind', 'live.md'), '# 此刻的心智 老用户活页')
appendFileSync(join(D2, 'kernel', '06-growth.md'), '\n- 老用户手写的一条成长\n')

// v2：新版改了 kernel.md 默认值与 traits 默认值
const p2 = join(PKG2, 'runtime', 'soul')
appendFileSync(join(p2, 'kernel.md'), '\n- v2 新版人格补充\n')
writeFileSync(join(p2, 'traits.json'), readFileSync(join(p2, 'traits.json'), 'utf8').replace('嘴硬心软', 'v2 默认嘴硬心软'))
const u1 = mod2.ensureSoul(rc2, {})
assert.equal(u1.copied, false, '老用户不应重新释放')
assert.ok(existsSync(join(D2, 'kernel.md')), '老数据目录应自动合并出 kernel.md: ' + JSON.stringify(u1))
assert.ok(existsSync(join(D2, 'kernel', '06-growth.md')), '老 kernel/ 目录保留留档不删')
const k2 = readFileSync(join(D2, 'kernel.md'), 'utf8')
assert.ok(k2.includes('老用户手写的一条成长'), '合并结果保留老用户手改的 06')
assert.ok(k2.includes('## 是谁') && k2.includes('## 成长'), '合并结果包含六篇内容')
assert.ok(!k2.includes('v2 新版人格补充'), '手改过的老内核合并后不被新版覆盖')
assert.ok(readFileSync(join(D2, 'traits.json'), 'utf8').includes('v2 默认嘴硬心软'), '没改过的 traits 跟随新版')
assert.equal(readFileSync(join(D2, 'mind', 'soul.db'), 'utf8'), 'personal-olduser', '老用户记忆库原样')
assert.equal(readFileSync(join(D2, 'mind', 'live.md'), 'utf8'), '# 此刻的心智 老用户活页', '老用户活页原样')
assert.ok(!u1.syncError, '老用户同步不应报错: ' + u1.syncError)

// v3：再改 kernel.md 与 traits —— 手改过的 kernel.md 继续保留，traits 继续跟随
appendFileSync(join(p2, 'kernel.md'), '\n- v3 新版人格补充\n')
writeFileSync(join(p2, 'traits.json'), readFileSync(join(p2, 'traits.json'), 'utf8').replace('v2 默认嘴硬心软', 'v3 默认嘴硬心软'))
const u2 = mod2.ensureSoul(rc2, {})
assert.ok(readFileSync(join(D2, 'kernel.md'), 'utf8').includes('老用户手写的一条成长'), '手改老内核第二轮仍保留')
assert.ok(!readFileSync(join(D2, 'kernel.md'), 'utf8').includes('v3 新版人格补充'), '手改老内核第二轮不被覆盖')
assert.ok(readFileSync(join(D2, 'traits.json'), 'utf8').includes('v3 默认嘴硬心软'), '老用户第二轮升级：traits 仍应跟随最新版: ' + JSON.stringify(u2))
assert.equal(readFileSync(join(D2, 'mind', 'soul.db'), 'utf8'), 'personal-olduser', '老用户记忆库第二轮原样')
const u3 = mod2.ensureSoul(rc2, {})
assert.equal(u3.upgraded, 0, '老用户幂等：没有新版变化时不再动文件: ' + JSON.stringify(u3))
assert.equal(u3.keptAssets, 1, '老用户幂等：手改的 kernel.md 继续保留')

// 老用户没改过内核：合并结果 == 旧默认（历史表里记录过）→ 下一次升级跟随新版
const HOME4 = join(T2, 'home4'); mkdirSync(HOME4, { recursive: true })
const rc4 = mod2.resolveConfig({ dshHome: HOME4, registerPrompt: true }, env)
cpSync(p2, rc4.soulDir, { recursive: true })
layLegacyKernel(rc4.soulDir)
rmSync(join(rc4.soulDir, '.bundle-code'), { force: true })
const w1 = mod2.ensureSoul(rc4, {})
assert.ok(existsSync(join(rc4.soulDir, 'kernel.md')), '没改过的老内核也应合并出 kernel.md')
assert.ok(readFileSync(join(rc4.soulDir, 'kernel.md'), 'utf8').includes('## 成长'), '合并结果完整')
assert.ok(!readFileSync(join(rc4.soulDir, 'kernel.md'), 'utf8').includes('v3 新版人格补充'), '迁移那一次先把老内核原样合并')
appendFileSync(join(p2, 'kernel.md'), '\n- v4 新版人格补充\n')
const w2 = mod2.ensureSoul(rc4, {})
assert.ok(readFileSync(join(rc4.soulDir, 'kernel.md'), 'utf8').includes('v4 新版人格补充'), '没改过的老内核（合并结果==历史默认）第二次升级应跟随新版: ' + JSON.stringify(w2))
assert.equal(readFileSync(join(rc4.soulDir, 'traits.json'), 'utf8').includes('v3 默认嘴硬心软'), true, '老用户没改过的 traits 持续跟随新版')
assert.ok(!w2.syncError, '同步不应报错: ' + w2.syncError)

// 8b) 过渡版写错版本戳的老用户：戳里记的是新哈希、磁盘上还是旧默认 → 也应被纠正
const HOME3 = join(T2, 'home3'); mkdirSync(HOME3, { recursive: true })
const rc3 = mod2.resolveConfig({ dshHome: HOME3, registerPrompt: true }, env)
cpSync(p2, rc3.soulDir, { recursive: true })
writeFileSync(join(rc3.soulDir, 'kernel.md'), readFileSync(join(ROOT, 'runtime', 'soul', 'kernel.md')))
writeFileSync(join(rc3.soulDir, 'traits.json'), readFileSync(join(ROOT, 'runtime', 'soul', 'traits.json')))
writeFileSync(join(rc3.soulDir, '.bundle-code'), JSON.stringify({ code: 'interim', assets: { 'kernel.md': h16(readFileSync(join(p2, 'kernel.md'))), 'traits.json': h16(readFileSync(join(p2, 'traits.json'))) } }) + '\n')
const u4 = mod2.ensureSoul(rc3, {})
assert.ok(readFileSync(join(rc3.soulDir, 'kernel.md'), 'utf8').includes('v4 新版人格补充'), '过渡版错误版本戳应被纠正：kernel.md 跟到最新: ' + JSON.stringify(u4))
assert.ok(readFileSync(join(rc3.soulDir, 'traits.json'), 'utf8').includes('v3 默认嘴硬心软'), '过渡版错误版本戳应被纠正：traits 跟到最新: ' + JSON.stringify(u4))

rmSync(T2, { recursive: true, force: true })
rmSync(T, { recursive: true, force: true })
console.log('OK: upgrade/reinstall preservation test passed (incl. legacy kernel/ merge, old-user without stamp, consecutive upgrades, wrong interim stamp)')
process.exit(0)
