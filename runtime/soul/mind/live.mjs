#!/usr/bin/env node
// soul v3 · 活页生成：把「此刻情绪 / 不能忘的规矩与身份 / 最近长出来的记忆 / 今日该复习的」写进 mind/live.md，
// 再调 compile.mjs --apply 拼进 shared-fish/persona.md（插件每轮注入 system prompt 时现读它 → 模型每轮都看得到）。
import { open, KINDS, rowOut, currentMood, now, DAY, similarity } from './store.mjs'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const SOUL = join(HERE, '..')
const LIVE = process.env.SOUL_LIVE_FILE || join(HERE, 'live.md')
const DUE = process.env.SOUL_DUE_FILE || join(HERE, 'due.json')
const db = open()
const t = now()
const L = []
// 不写时间戳：内容只由记忆状态决定 → 状态没变时 persona.md 字节不变，不惊动提示词缓存。
L.push('## 此刻的心智（soul v3 自动生成）')

const mood = currentMood(db)
if (mood && !mood.expired && (Math.abs(mood.valence) > 0.08 || mood.label)) {
  L.push('### 情绪')
  L.push('- ' + (mood.label || '说不上来') + '（' + (mood.valence > 0 ? '+' : '') + mood.valence.toFixed(2) + (mood.reason ? '，因为' + mood.reason : '') + '）。情绪会随时间自然回落，别演过头。')
} else if (mood) {
  L.push('### 情绪')
  L.push('- 平静。')
}

// 不能忘的：置顶 + 身份 + 高重要度规矩/偏好（预算内最多 10 条）
// 「不能忘的」只放：置顶的、人工写入的（remember/控制台）、或非学习来源的高重要度条目。
// 自动学来的规则先留在库里可搜，不直接占领每轮提示词（规则抽取有噪声，不污染人格）。
const core = db.prepare("select * from memories where status='active' and (pinned = 1 or source in ('user','user-edit','import') or (importance >= 5 and source != 'learning')) and kind in ('identity','rule','fact','preference') order by pinned desc, importance desc, updated_at desc limit 10").all().map(rowOut)
const coreIds = new Set(core.map(m => m.id))
const pref = db.prepare("select * from memories where status='active' and kind='preference' and source != 'learning' and importance>=4 order by pinned desc, updated_at desc limit 5").all().map(rowOut).filter(m => !coreIds.has(m.id))
if (core.length || pref.length) {
  L.push('### 不能忘的（长期记忆 · 置顶与人工写入）')
  for (const m of core) L.push('- [' + (KINDS[m.kind]?.zh || m.kind) + '] ' + m.text.slice(0, 100))
  for (const m of pref) L.push('- [偏好] ' + m.text.slice(0, 100))
}

// 最近 48 小时长出来的新记忆（非 event），让「刚学到的」立刻可用
// 只收重要度≥3、长度≤80 的新学条目：短寒暄/噪声不占活页版面
// 只收「自动学来的、高重要度的」——人工写入的已经在上面「不能忘的」里了，不重复占版面；decision/intention 抽取噪声大，不进活页
const recentRaw = db.prepare("select * from memories where status='active' and source='learning' and kind in ('rule','preference','fact','insight') and importance >= 4 and length(text) <= 60 and updated_at >= ? order by importance desc, updated_at desc limit 40").all(t - 48 * 3600e3).map(rowOut)
// 近义去重：模型抽取常把同一条意思换着说好几遍（同一段话在多个会话重复出现）→ 相似度≥0.55 的只留第一条
const recent = []
const kindCount = new Map()
for (const m of recentRaw) {
  if (recent.some(p => similarity(p.text, m.text) >= 0.55)) continue
  // 每种类型最多 1 条：模型抽出的同主题要求换着说法说几遍（bigram 相似度很低），靠字数去重拦不住，靠类型上限保证版面多样
  if ((kindCount.get(m.kind) || 0) >= 1) continue
  kindCount.set(m.kind, 1); recent.push(m); if (recent.length >= 4) break
}
if (recent.length) {
  L.push('### 最近新记住的')
  for (const m of recent) L.push('- [' + (KINDS[m.kind]?.zh || m.kind) + '] ' + m.text.slice(0, 110))
}

// 长期模式（schema，System 2 归纳出来的「主人是什么样的人」）：最多 3 条，给活页一点高度
let schemas = []
try { schemas = db.prepare("select name,text,confidence from schemas where status='active' order by confidence desc limit 3").all() } catch {}
if (schemas.length) {
  L.push('### 长期模式（自动归纳）')
  for (const s of schemas) { const clean = String(s.text).replace(/^关于「([^」]+)」的[^（]*（\d+ 条证据）：/, '「$1」：'); L.push('- ' + clean.slice(0, 120)) }
}

// 今日该复习的（间隔重复），最多 4 条
// 今日复习清单：tick 已把到期的排好并落盘 due.json（同时记了一次提取练习）；这里直接读，保证 tick 之后仍看得到今天该复习什么
let due = []
try { const dj = JSON.parse(readFileSync(DUE, 'utf8')); if (dj && Array.isArray(dj.items)) due = dj.items.slice(0, 4) } catch {}
if (!due.length) due = db.prepare("select * from memories where status='active' and next_review_at is not null and next_review_at <= ? and source!='mnemon-legacy' order by importance desc limit 4").all(t).map(rowOut)
if (due.length) {
  L.push('### 今日该复习的')
  for (const m of due) L.push('- [' + (KINDS[m.kind]?.zh || m.kind) + '] ' + String(m.text).slice(0, 100))
}

// 未来 48 小时到期的意向
const soon = db.prepare("select * from memories where status='active' and kind='intention' and due_at is not null and due_at >= ? and due_at <= ? order by due_at limit 4").all(t - 3600e3, t + 48 * 3600e3).map(rowOut)
if (soon.length) {
  L.push('### 快到的约定')
  for (const m of soon) L.push('- ' + new Date(m.due_at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }).slice(0, 16) + ' · ' + m.text.slice(0, 90))
}

const active = db.prepare("select count(*) n from memories where status='active'").get().n
const eps = db.prepare('select count(*) n from episodes').get().n
L.push('<!-- 记忆库：' + active + ' 条活跃记忆 · ' + eps + ' 轮情景。要查细节用 node soul/mind/cli.mjs recall "关键词"，翻整库去 soul/studio。 -->')
const text = L.join('\n') + '\n'
const prevText = existsSync(LIVE) ? readFileSync(LIVE, 'utf8') : ''
const liveChanged = prevText !== text
if (liveChanged) writeFileSync(LIVE, text, 'utf8')

let compiled = null
if (!process.argv.includes('--no-compile')) {
  try { compiled = JSON.parse(execFileSync(process.execPath, [join(SOUL, 'compile.mjs'), '--apply'], { encoding: 'utf8', timeout: 30000 }).trim().split('\n').pop()) } catch (e) { compiled = { error: String(e.message || e).slice(0, 200) } }
}
console.log(JSON.stringify({ ok: true, live: LIVE, chars: text.length, liveChanged, compiled }))
