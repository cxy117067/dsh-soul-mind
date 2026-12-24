// registerPrompt 开关自检：人格段由本插件自己注入——默认恒注册，只有显式 false 才关闭；不读取任何 profile 或其它插件状态
import { mkdirSync, rmSync, writeFileSync, cpSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const T = join(tmpdir(), 'soul-register-prompt-test')
rmSync(T, { recursive: true, force: true })
const HOME = join(T, 'home')
const PKG = join(T, 'pkg')
mkdirSync(HOME, { recursive: true })
mkdirSync(PKG, { recursive: true })
cpSync(join(ROOT, 'index.js'), join(PKG, 'index.js'))
writeFileSync(join(PKG, 'package.json'), '{"name":"dsh-soul-mind","version":"1.0.0","type":"module"}')
const mod = await import(pathToFileURL(join(PKG, 'index.js')).href)

const envBase = { ...process.env, DSH_HOME: HOME, DSH_PROFILE_DIR: '' }
const cfg = { dshHome: HOME }
const reg = (cfgExtra, envExtra) => mod.resolveConfig({ ...cfg, ...cfgExtra }, { ...envBase, ...envExtra }).registerPrompt

// 1) 开关语义：不填 / null / 空串 / true → 注册；只有显式 false 才不注册
assert.equal(reg({}), true, '不填 registerPrompt：默认注册人格段')
assert.equal(reg({ registerPrompt: undefined }), true, 'undefined 视为默认')
assert.equal(reg({ registerPrompt: null }), true, 'null 视为默认')
assert.equal(reg({ registerPrompt: '' }), true, '空串视为默认')
assert.equal(reg({ registerPrompt: true }), true, '显式 true 注册')
assert.equal(reg({ registerPrompt: false }), false, '显式 false 不注册')
assert.equal(reg({ registerPrompt: 1 }), true, '其它真值一律注册')

// 2) 不受任何 profile 内容影响：磁盘上摆着各种 profile 与 bundle 列表，判定结果也只由本插件配置决定
const mkProfile = (name, bundles) => {
  const dir = join(HOME, 'profiles', name)
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-profile-' + name, private: true, dependencies: {}, dsh: { profile: { bundles } } }))
  return dir
}
const desktop = mkProfile('desktop', ['@deepseek-ai/dsh-base', 'dsh-soul-mind'])
mkProfile('acpfull', ['@deepseek-ai/dsh-base', 'some-other-bundle'])
const envDesktop = { DSH_PROFILE_DIR: desktop }
assert.equal(reg({}, envDesktop), true, '默认注册：不受当前 profile 内容影响')
assert.equal(reg({ registerPrompt: true }, envDesktop), true, '显式 true 注册：不受当前 profile 内容影响')
assert.equal(reg({ registerPrompt: false }, envDesktop), false, '显式 false 不注册：不受当前 profile 内容影响')
assert.equal(reg({}, { DSH_PROFILE_DIR: '' }), true, '不设 DSH_PROFILE_DIR 时同样默认注册')
assert.equal(reg({}, { DSH_PROFILE_DIR: join(HOME, 'profiles', 'acpfull') }), true, '换成别的 profile 仍默认注册')

rmSync(T, { recursive: true, force: true })
console.log('registerPrompt OK: 默认恒注册 / null 空串兜底 / 仅显式 false 关闭 / 不读取 profile 或其它插件状态')
