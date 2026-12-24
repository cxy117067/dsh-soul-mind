// 升级/重装保护自检：模拟「已有个人数据 → 插件换成新版 → 再次 ensureSoul」，确认数据/配置/手改内核不丢，新版代码生效
import { mkdirSync, rmSync, existsSync, writeFileSync, readFileSync, cpSync, appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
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

// 3) 模拟个人数据与用户手改
writeFileSync(join(D, 'mind', 'soul.db'), 'personal-db-v1')
writeFileSync(join(D, 'mind', 'soul.db-wal'), 'wal-v1')
writeFileSync(join(D, 'mind', 'llm.config.json'), '{"url":"https://example.invalid/v1/chat/completions","model":"m","key":"k"}')
writeFileSync(join(D, 'mind', 'live.md'), '# 此刻的心智 个人活页')
writeFileSync(join(D, 'mind', 'ingest-state.json'), '{"done":["s1"]}')
writeFileSync(join(D, 'mind', 'work-state.json'), '{"cursor":7}')
writeFileSync(join(D, 'mind', 'due.json'), '[]')
appendFileSync(join(D, 'kernel', '06-growth.md'), '\n- 用户手写的一条成长\n')
const traits = JSON.parse(readFileSync(join(D, 'traits.json'), 'utf8'))
const laneKey = Object.keys(traits.lanes || traits).find((k) => k !== 'version')
const userTraits = readFileSync(join(D, 'traits.json'), 'utf8').replace('嘴硬心软', '用户改过的嘴硬心软')
writeFileSync(join(D, 'traits.json'), userTraits)

// 4) 模拟新版插件：改了运行代码、改了内核 01、改了 traits 默认值
appendFileSync(join(PKG, 'runtime', 'soul', 'mind', 'cli.mjs'), '\n// v-next code marker\n')
appendFileSync(join(PKG, 'runtime', 'soul', 'kernel', '01-identity.md'), '\n- 新版内核新增的一条\n')
writeFileSync(join(PKG, 'runtime', 'soul', 'traits.json'), readFileSync(join(PKG, 'runtime', 'soul', 'traits.json'), 'utf8').replace('嘴硬心软', '新版默认嘴硬心软'))

// 5) 再次 ensureSoul（= 更新/重装后启动）
const second = mod.ensureSoul(rc, {})
assert.equal(second.copied, false, '已有数据目录不应重新释放')
assert.ok(second.upgraded >= 2, '新版代码与未改内核应被同步: ' + JSON.stringify(second))
assert.ok(second.keptAssets >= 2, '用户改过的 traits 与内核 06 应保留: ' + JSON.stringify(second))
assert.equal(readFileSync(join(D, 'mind', 'soul.db'), 'utf8'), 'personal-db-v1', '记忆库原样')
assert.equal(readFileSync(join(D, 'mind', 'soul.db-wal'), 'utf8'), 'wal-v1', 'WAL 原样')
assert.equal(readFileSync(join(D, 'mind', 'live.md'), 'utf8'), '# 此刻的心智 个人活页', '活页原样')
assert.equal(readFileSync(join(D, 'mind', 'ingest-state.json'), 'utf8'), '{"done":["s1"]}', '摄取游标原样')
assert.equal(readFileSync(join(D, 'mind', 'work-state.json'), 'utf8'), '{"cursor":7}', '工作记忆游标原样')
assert.equal(readFileSync(join(D, 'mind', 'llm.config.json'), 'utf8'), '{"url":"https://example.invalid/v1/chat/completions","model":"m","key":"k"}', '小模型配置原样')
assert.ok(readFileSync(join(D, 'mind', 'cli.mjs'), 'utf8').includes('v-next code marker'), '新版运行代码已生效')
assert.ok(readFileSync(join(D, 'kernel', '01-identity.md'), 'utf8').includes('新版内核新增的一条'), '用户没改过的内核跟随新版')
assert.ok(readFileSync(join(D, 'kernel', '06-growth.md'), 'utf8').includes('用户手写的一条成长'), '用户改过的内核保留')
assert.ok(readFileSync(join(D, 'traits.json'), 'utf8').includes('用户改过的嘴硬心软'), '用户改过的 traits 保留')
assert.ok(!readFileSync(join(D, 'traits.json'), 'utf8').includes('新版默认嘴硬心软'), '新版默认值不覆盖用户 traits')

// 6) 幂等：再启动一次不再重复改动
const third = mod.ensureSoul(rc, {})
assert.equal(third.upgraded, 0, '没有新版变化时不应再动文件: ' + JSON.stringify(third))
assert.equal(third.keptAssets, 2, '用户改过的两个文件继续被保留')

// 7) fresh: true 只在首次部署时清空；已有数据时不会清
const fourth = mod.ensureSoul(rc, { fresh: true })
assert.equal(fourth.copied, false)
assert.equal(readFileSync(join(D, 'mind', 'soul.db'), 'utf8'), 'personal-db-v1', '已有数据时 fresh 不生效')

// 8) 老用户直升高版：数据目录由旧公开版释放、没有 .bundle-code 版本戳
//    旧公开包的默认哈希必须都记在 asset-history.json 里，否则判定不出「没改过」
const hist = JSON.parse(readFileSync(join(ROOT, 'runtime', 'soul', 'asset-history.json'), 'utf8'))
assert.ok(Array.isArray(hist.releases) && hist.releases.length >= 1, 'asset-history.json 应有 releases')
const oldDefaults = Object.assign({}, ...hist.releases.map((r) => r.assets || {}))
for (const rel of ['traits.json', 'kernel/01-identity.md', 'kernel/02-voice.md', 'kernel/03-dynamics.md', 'kernel/04-work.md', 'kernel/05-memory.md', 'kernel/06-growth.md']) {
  assert.ok(typeof oldDefaults[rel] === 'string', 'asset-history 缺旧公开版默认哈希: ' + rel)
}
// 当前包内默认值 == 旧公开版默认值（本版没改人格源文件），历史表与旧包一致
for (const rel of Object.keys(oldDefaults)) assert.equal(h16(readFileSync(join(ROOT, 'runtime', 'soul', rel))), oldDefaults[rel], 'asset-history 记录的旧默认哈希应与旧公开包一致: ' + rel)

const T2 = join(tmpdir(), 'soul-upgrade-olduser-test')
rmSync(T2, { recursive: true, force: true })
const HOME2 = join(T2, 'home'), PKG2 = join(T2, 'pkg')
mkdirSync(HOME2, { recursive: true }); mkdirSync(PKG2, { recursive: true })
cpSync(join(ROOT, 'index.js'), join(PKG2, 'index.js'))
cpSync(join(ROOT, 'runtime', 'soul'), join(PKG2, 'runtime', 'soul'), { recursive: true })
const mod2 = await import(pathToFileURL(join(PKG2, 'index.js')).href)
const rc2 = mod2.resolveConfig({ dshHome: HOME2, registerPrompt: true }, env)
// 旧插件释放的灵魂：直接拷进去，没有版本戳
cpSync(join(PKG2, 'runtime', 'soul'), rc2.soulDir, { recursive: true })
rmSync(join(rc2.soulDir, '.bundle-code'), { force: true })
assert.ok(!existsSync(join(rc2.soulDir, '.bundle-code')), '老用户数据目录没有版本戳')
const D2 = rc2.soulDir
writeFileSync(join(D2, 'mind', 'soul.db'), 'personal-olduser')
writeFileSync(join(D2, 'mind', 'live.md'), '# 此刻的心智 老用户活页')
appendFileSync(join(D2, 'kernel', '06-growth.md'), '\n- 老用户手写的一条成长\n')

// v2：新版改了内核 01、内核 02 与 traits 默认值
const p2 = join(PKG2, 'runtime', 'soul')
appendFileSync(join(p2, 'kernel', '01-identity.md'), '\n- v2 新版身份补充\n')
appendFileSync(join(p2, 'kernel', '02-voice.md'), '\n- v2 新版语气补充\n')
writeFileSync(join(p2, 'traits.json'), readFileSync(join(p2, 'traits.json'), 'utf8').replace('嘴硬心软', 'v2 默认嘴硬心软'))
const u1 = mod2.ensureSoul(rc2, {})
assert.equal(u1.copied, false, '老用户不应重新释放')
assert.ok(readFileSync(join(D2, 'kernel', '01-identity.md'), 'utf8').includes('v2 新版身份补充'), '老用户第一轮升级：内核 01 应跟随新版: ' + JSON.stringify(u1))
assert.ok(readFileSync(join(D2, 'kernel', '02-voice.md'), 'utf8').includes('v2 新版语气补充'), '老用户第一轮升级：内核 02 应跟随新版: ' + JSON.stringify(u1))
assert.ok(readFileSync(join(D2, 'traits.json'), 'utf8').includes('v2 默认嘴硬心软'), '老用户第一轮升级：没改过的 traits 应跟随新版: ' + JSON.stringify(u1))
assert.ok(readFileSync(join(D2, 'kernel', '06-growth.md'), 'utf8').includes('老用户手写的一条成长'), '老用户手改过的内核保留')
assert.ok(!readFileSync(join(D2, 'kernel', '06-growth.md'), 'utf8').includes('v2 新版'), '手改过的内核不被新版覆盖')
assert.equal(readFileSync(join(D2, 'mind', 'soul.db'), 'utf8'), 'personal-olduser', '老用户记忆库原样')
assert.equal(readFileSync(join(D2, 'mind', 'live.md'), 'utf8'), '# 此刻的心智 老用户活页', '老用户活页原样')
assert.equal(u1.keptAssets, 1, '老用户第一轮只保留手改的那 1 个: ' + JSON.stringify(u1))

// v3：再改内核 01 与 traits —— 第一轮写下的版本戳必须让第二轮继续跟随
appendFileSync(join(p2, 'kernel', '01-identity.md'), '\n- v3 新版身份补充\n')
writeFileSync(join(p2, 'traits.json'), readFileSync(join(p2, 'traits.json'), 'utf8').replace('v2 默认嘴硬心软', 'v3 默认嘴硬心软'))
const u2 = mod2.ensureSoul(rc2, {})
assert.ok(readFileSync(join(D2, 'kernel', '01-identity.md'), 'utf8').includes('v3 新版身份补充'), '老用户第二轮升级：内核 01 仍应跟随最新版（版本戳不能记错）: ' + JSON.stringify(u2))
assert.ok(readFileSync(join(D2, 'traits.json'), 'utf8').includes('v3 默认嘴硬心软'), '老用户第二轮升级：traits 仍应跟随最新版: ' + JSON.stringify(u2))
assert.ok(readFileSync(join(D2, 'kernel', '06-growth.md'), 'utf8').includes('老用户手写的一条成长'), '老用户手改过的内核第二轮仍保留')
assert.ok(!readFileSync(join(D2, 'kernel', '06-growth.md'), 'utf8').includes('新版'), '手改内核第二轮仍不被覆盖')
assert.equal(readFileSync(join(D2, 'mind', 'soul.db'), 'utf8'), 'personal-olduser', '老用户记忆库第二轮原样')
const u3 = mod2.ensureSoul(rc2, {})
assert.equal(u3.upgraded, 0, '老用户幂等：没有新版变化时不再动文件: ' + JSON.stringify(u3))
assert.equal(u3.keptAssets, 1, '老用户幂等：手改的那一个继续保留')
assert.ok(!u3.syncError, '老用户同步不应报错: ' + u3.syncError)

// 8b) 过渡版写错版本戳的老用户：戳里记的是新哈希、磁盘上还是旧默认 → 也应被纠正
const HOME3 = join(T2, 'home3'); mkdirSync(HOME3, { recursive: true })
const rc3 = mod2.resolveConfig({ dshHome: HOME3, registerPrompt: true }, env)
cpSync(p2, rc3.soulDir, { recursive: true })
writeFileSync(join(rc3.soulDir, 'kernel', '01-identity.md'), readFileSync(join(ROOT, 'runtime', 'soul', 'kernel', '01-identity.md')))
writeFileSync(join(rc3.soulDir, 'traits.json'), readFileSync(join(ROOT, 'runtime', 'soul', 'traits.json')))
writeFileSync(join(rc3.soulDir, '.bundle-code'), JSON.stringify({ code: 'interim', assets: { 'kernel/01-identity.md': h16(readFileSync(join(p2, 'kernel', '01-identity.md'))), 'traits.json': h16(readFileSync(join(p2, 'traits.json'))) } }) + '\n')
const u4 = mod2.ensureSoul(rc3, {})
assert.ok(readFileSync(join(rc3.soulDir, 'kernel', '01-identity.md'), 'utf8').includes('v3 新版身份补充'), '过渡版错误版本戳应被纠正：内核 01 跟到最新: ' + JSON.stringify(u4))
assert.ok(readFileSync(join(rc3.soulDir, 'traits.json'), 'utf8').includes('v3 默认嘴硬心软'), '过渡版错误版本戳应被纠正：traits 跟到最新: ' + JSON.stringify(u4))

rmSync(T2, { recursive: true, force: true })

rmSync(T, { recursive: true, force: true })
console.log('OK: upgrade/reinstall preservation test passed (incl. old-user without stamp, two consecutive upgrades, wrong interim stamp)')
process.exit(0)
