#!/usr/bin/env node
/**
 * dsh-soul-mind · 安装期依赖补齐
 *
 * 插件包不再随仓库携带 runtime/soul/mind/node_modules（48MB+34MB+20MB）与
 * models/（23MB），改为安装时补齐。这样 GitHub 地址安装只需 clone 几 MB。
 *
 * 做两件事，每一步都「失败不致命」——装不上也能让插件启动，只是向量检索降级为
 * 关键词检索（store.mjs 的 FTS5 路径不依赖 transformers）：
 *   1) mind/node_modules ← npm install @huggingface/transformers（含 onnxruntime-node 各平台 native）
 *   2) mind/models      ← 从 HF 镜像拉 bge-small-zh-v1.5 量化模型
 *
 * 环境变量：
 *   SOUL_SKIP_DEPS=1        完全跳过本脚本
 *   SOUL_SKIP_MODEL=1       只装依赖，不预下载模型（首次用向量检索时由 embed.mjs 自己下）
 *   SOUL_HF_ENDPOINT=...    模型下载镜像（默认 https://hf-mirror.com）
 *   SOUL_NPM_REGISTRY=...   npm 源（默认 https://registry.npmmirror.com）
 *
 * 用法：
 *   node scripts/install-deps.mjs          # 完整补齐
 *   node scripts/install-deps.mjs --check  # 只检查现状，不安装，返回码 0=齐 1=缺
 */
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const MIND = join(ROOT, 'runtime', 'soul', 'mind')
const NM = join(MIND, 'node_modules')
const MODEL_DIR = join(MIND, 'models')
const MODEL_ID = process.env.SOUL_EMBED_MODEL_ID || 'Xenova/bge-small-zh-v1.5'
const MODEL_REL = MODEL_ID.replace(/^Xenova\//, 'Xenova/')
const ONNX = join(MODEL_DIR, MODEL_REL, 'onnx', 'model_quantized.onnx')
const npmRegistry = process.env.SOUL_NPM_REGISTRY || 'https://registry.npmmirror.com'
const hfBase = (process.env.SOUL_HF_ENDPOINT || 'https://hf-mirror.com').replace(/\/+$/, '')

const CHECK = process.argv.includes('--check')
const skip = process.env.SOUL_SKIP_DEPS === '1'
const skipModel = process.env.SOUL_SKIP_MODEL === '1'

function say(msg) { process.stdout.write('[soul-mind] ' + msg + '\n') }
function warn(msg) { process.stderr.write('[soul-mind] ' + msg + '\n') }

function hasDeps() {
  return existsSync(join(NM, '@huggingface', 'transformers', 'package.json'))
}
function hasModel() {
  return existsSync(ONNX)
}

// ── 1) node_modules ───────────────────────────────────────────────────
function installDeps() {
  if (hasDeps()) { say('依赖已存在，跳过 npm install'); return true }
  mkdirSync(MIND, { recursive: true })
  // mind/package.json 已声明 @huggingface/transformers；用 --no-save 以免改锁文件
  const args = ['install', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error']
  const env = { ...process.env, npm_config_registry: npmRegistry }
  say('安装 mind 依赖（@huggingface/transformers + onnxruntime → ' + npmRegistry + '）…')
  let r = spawnSync('npm', args, { cwd: MIND, stdio: 'inherit', env, shell: process.platform === 'win32' })
  if (r.status !== 0) {
    warn('npm install 失败（退出码 ' + r.status + '），尝试用 pnpm 再试一次')
    r = spawnSync('pnpm', args, { cwd: MIND, stdio: 'inherit', env, shell: process.platform === 'win32' })
  }
  if (r.status !== 0) { warn('依赖安装失败：向量检索将降级为关键词+图检索，插件仍可用'); return false }
  if (!hasDeps()) { warn('依赖安装命令返回成功但未找到 transformers，降级运行'); return false }
  say('依赖就绪')
  return true
}

// ── 2) 模型权重 ───────────────────────────────────────────────────────
// 模型文件清单（Xenova/bge-small-zh-v1.5 运行 embed.mjs 必需的最小集）
const MODEL_FILES = [
  'config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'special_tokens_map.json',
  'vocab.txt',
  'onnx/model_quantized.onnx',
]
const isSafetensorsOptional = ['tokenizer.json'] // 有 json 就不用参数量化版

async function fetchTo(url, dst) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(res.status + ' ' + res.statusText + ' @ ' + url)
  const buf = Buffer.from(await res.arrayBuffer())
  if (buf.length < 64 && !dst.endsWith('.txt')) throw new Error('响应过小，疑似镜像返回错误页: ' + url)
  mkdirSync(dirname(dst), { recursive: true })
  writeFileSync(dst, buf)
  return buf.length
}

async function fetchModel() {
  if (hasModel()) { say('模型已存在，跳过下载'); return true }
  say('下载向量模型 ' + MODEL_ID + '（约 23MB，源 ' + hfBase + '）…')
  let ok = 0, fail = 0
  for (const rel of MODEL_FILES) {
    const dst = join(MODEL_DIR, MODEL_REL, rel)
    if (existsSync(dst)) { ok++; continue }
    // HF resolve 路径：{repo}/resolve/{revision}/{file}
    const url = hfBase + '/' + MODEL_REL + '/resolve/main/' + rel
    try {
      const n = await fetchTo(url, dst)
      say('  ✓ ' + rel + ' (' + Math.round(n / 1024) + ' KB)')
      ok++
    } catch (e) {
      warn('  ✗ ' + rel + ' — ' + ((e && e.message) || e))
      fail++
    }
  }
  if (!hasModel()) {
    warn('模型未完整下载（' + ok + ' 成功 / ' + fail + ' 失败）。首次使用向量检索时 embed.mjs 会自行从 ' + hfBase + ' 重试下载。')
    return false
  }
  say('模型就绪（' + ok + ' 个文件）')
  return true
}

// ── 入口 ──────────────────────────────────────────────────────────────
// postinstall 阶段任何异常都不能让整包装不上：插件降级仍可用，比装不上强。
process.on('uncaughtException', (e) => { warn('未捕获异常，已忽略以保安装成功: ' + ((e && e.message) || e)); process.exit(0) })
process.on('unhandledRejection', (e) => { warn('未处理拒绝，已忽略以保安装成功: ' + ((e && e.message) || e)); process.exit(0) })

;(async () => {
  if (CHECK) {
    say('依赖: ' + (hasDeps() ? 'OK' : '缺失') + ' · 模型: ' + (hasModel() ? 'OK' : '缺失'))
    process.exit(hasDeps() && hasModel() ? 0 : 1)
  }
  if (skip) { say('SOUL_SKIP_DEPS=1，跳过依赖与模型补齐'); process.exit(0) }
  if (!existsSync(MIND)) { warn('未找到 runtime/soul/mind，跳过'); process.exit(0) }

  const depsOk = installDeps()
  // 模型只有在依赖就绪时才有意义——没有 transformers 也加载不了 onnx
  if (depsOk && !skipModel) await fetchModel()

  if (!depsOk && !hasModel()) {
    warn('插件将以「关键词检索」模式运行；想恢复向量检索，重跑：node scripts/install-deps.mjs')
  }
  process.exit(0)
})()