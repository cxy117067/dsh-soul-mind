// soul v3.6 · 小模型抽取+情绪适配器（OpenAI 兼容 /chat/completions）
// v3.6 省 token 三招：① 批量调用（一次请求多轮）② 预筛（闲聊不调模型）③ max_tokens 限流 + 紧凑 JSON 指令
import { KINDS, normalize } from './store.mjs'
import { passesGate, analyze, moodFromText, inferDueAt } from './extract.mjs'
export { inferDueAt }
import { pathToFileURL, fileURLToPath } from 'node:url'
import { resolve, dirname, join } from 'node:path'
import { existsSync, readFileSync, appendFileSync } from 'node:fs'
const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_CFG = join(HERE, 'llm.config.json')
const usageFile = () => process.env.SOUL_USAGE_FILE || join(HERE, 'llm-usage.jsonl')
// 小模型配置文件路径（控制台读写同一份；SOUL_LLM_CONFIG 可重定向）
export function llmConfigPath() { return process.env.SOUL_LLM_CONFIG || DEFAULT_CFG }

// 优先级：配置文件（控制台「小模型」页签保存的那份）＞ 环境变量 SOUL_LLM_* ＞ 默认值。
// 以「字段是否写在配置文件里」为准：文件里写了的字段（包括控制台里刻意清成空串的 url/model/key）就是最终值；
// 文件里没有该字段时环境变量才兜底（例如没有配置文件的独立 CLI 运行，或旧配置缺字段）。
export function llmConfig() {
  let f = {}
  try { const p = llmConfigPath(); if (existsSync(p)) f = JSON.parse(readFileSync(p, 'utf8')) } catch {}
  if (!f || typeof f !== 'object') f = {}
  const own = (k) => Object.prototype.hasOwnProperty.call(f, k) && f[k] !== undefined && f[k] !== null
  const pick = (k, ev, d) => { if (own(k)) return f[k]; return ev !== undefined && ev !== '' ? ev : d }
  const num = (k, ev, d, min, max) => { const n = Number(pick(k, ev, d)); return Number.isFinite(n) && n > 0 ? Math.max(min, Math.min(max, Math.round(n))) : d }
  const url = String(pick('url', process.env.SOUL_LLM_URL, '')).trim()
  const model = String(pick('model', process.env.SOUL_LLM_MODEL, '')).trim()
  const key = String(pick('key', process.env.SOUL_LLM_KEY, '')).trim()
  const timeout = num('timeoutMs', process.env.SOUL_LLM_TIMEOUT_MS, 20000, 1000, 600000)
  const maxTokens = num('maxTokens', process.env.SOUL_LLM_MAX_TOKENS, 320, 32, 8192)
  const batchMaxTokens = num('batchMaxTokens', process.env.SOUL_LLM_BATCH_MAX_TOKENS, 1400, 64, 32768)
  const batchSize = num('batchSize', process.env.SOUL_LLM_BATCH, 6, 1, 12)
  return { url, model, key, timeout, maxTokens, batchMaxTokens, batchSize, on: !!(url && model) }
}

const KIND_LIST = Object.keys(KINDS).filter(k => k !== 'episode')
const FENCE = String.fromCharCode(96).repeat(3)
const NL = String.fromCharCode(10)
export const MOOD_LABELS = ['开心', '兴奋', '生气', '难过', '焦虑', '烦躁', '低落']
const RULES_TEXT = [
  '抽取规则（必须严格遵守）：',
  '- 只记可长期复用、以后还会用得上的：主人的身份自述、偏好/厌恶、长期规矩/禁令、明确的决定、个人事实、关系、经验结论、技能方法、带明确时间的意向（text 保留时间说法）。',
  '- 不记：闲聊寒暄、疑问、歌词、小说/角色扮演台词、脏话、乱码。',
  '- 不记：请助手去做的一次性请求/任务（「帮我…」「你能不能…」「写一个…」「做个工具…」是任务，不是长期记忆）。',
  '- 不记：主人引用、复述、粘贴助手的旧报告/旧日志/旧审查内容（那是在讨论，不是主人的新事实）。',
  '- 不记：对系统或代码当前状态的推断与描述；只有主人明确陈述自身情况或长期决定时才记。',
  '- text 是一句独立可读的短句（≤60字），用「主人…」作主语或祈使句，不加引号/Markdown。',
  '- 同一件事只抽一条；没有值得记的就输出空数组。',
]
const EMOTION_TEXT = 'emotion：只判断主人这句话里的情绪。没有明确情绪就输出 null；有则 {"label":"' + MOOD_LABELS.join('|') + '","valence":-1..1,"arousal":0..1,"reason":"不超过30字的触发原因"}。反讽、含蓄、抱怨也算情绪，不要给中性陈述硬安情绪。'

// 单轮：紧凑 JSON，每条记忆只保留 kind/text/importance/confidence/tags(≤2)
export const SYSTEM = [
  '你是长期记忆与情绪抽取器。输入只有主人的一句话（或一段话）。',
  '输出严格紧凑 JSON 对象（不要空格、换行、解释或 markdown 代码块）：{"memories":[...],"emotion":{...}或null}',
  'memories 每项：{"kind":"...","text":"...","importance":1-5,"confidence":0-1,"tags":["...最多2个"]}',
  'kind 只能取：' + KIND_LIST.join(', ') + '。',
  ...RULES_TEXT,
  EMOTION_TEXT,
].join(NL)

// 批量：一次请求处理多轮，items 必须覆盖每个输入序号
export const SYSTEM_BATCH = [
  '你是长期记忆与情绪抽取器。输入是 JSON 数组，每项 {"i":序号,"text":"主人说的一句话"}。',
  '逐项独立抽取，输出严格紧凑 JSON 对象（不要空格、换行、解释或 markdown 代码块）：{"items":[{"i":序号,"memories":[...],"emotion":{...}或null}, ...]}',
  'items 必须覆盖所有输入序号、顺序一致、数量相同。没有可记的项写 "memories":[]；没情绪写 "emotion":null。',
  'memories 每项：{"kind":"...","text":"...","importance":1-5,"confidence":0-1}',
  'kind 只能取：' + KIND_LIST.join(', ') + '。',
  ...RULES_TEXT,
  EMOTION_TEXT,
].join(NL)

function stripFences(s) {
  let t = String(s || '').trim()
  if (t.startsWith(FENCE)) t = t.slice(3).replace(/^json/i, '').trim()
  if (t.endsWith(FENCE)) t = t.slice(0, -3).trim()
  return t
}

function validCandidates(arr) {
  if (!Array.isArray(arr)) return []
  const out = []
  for (const c of arr) {
    if (!c || typeof c !== 'object') continue
    const kind = String(c.kind || '').trim()
    const text = String(c.text || '').replace(/\s+/g, ' ').trim()
    if (!KINDS[kind] || kind === 'episode' || !text) continue
    if (text.length < 3 || text.length > 80) continue
    const ok = passesGate(text) || /^(?:以后|请|记住|别|不要|每次)/.test(text)
    if (!ok) continue
    out.push({ kind, text, importance: Math.max(1, Math.min(5, Number(c.importance) || 3)), confidence: Math.max(0.3, Math.min(1, Number(c.confidence) || 0.75)), valence: Number(c.valence) || 0, tags: Array.isArray(c.tags) ? c.tags.map(String).slice(0, 4) : [], why: 'llm', trigger: 'llm' })
  }
  const seen = new Set(); return out.filter(c => { const k = c.kind + '|' + normalize(c.text); if (seen.has(k)) return false; seen.add(k); return true })
}

function validEmotion(e) {
  if (e == null) return null
  if (typeof e !== 'object') return null
  let label = String(e.label || '').trim()
  if (!MOOD_LABELS.includes(label)) {
    if (/烦|怒|气/.test(label)) label = '生气'; else if (/伤|悲|哭|失望/.test(label)) label = '难过'; else if (/焦|怕|担心/.test(label)) label = '焦虑'; else if (/兴|激|开心|高/.test(label)) label = '开心'; else if (/低|郁|丧/.test(label)) label = '低落'; else label = '低落'
  }
  let valence = Number(e.valence); if (!Number.isFinite(valence)) valence = label === '开心' || label === '兴奋' ? 0.5 : -0.5
  valence = Math.max(-1, Math.min(1, valence))
  let arousal = Number(e.arousal); if (!Number.isFinite(arousal)) arousal = 0.45
  arousal = Math.max(0, Math.min(1, arousal))
  const reason = String(e.reason || '').replace(/\s+/g, ' ').trim().slice(0, 40)
  const pos = valence > 0
  const ttl_ms = pos ? (arousal >= 0.62 ? 45 * 60e3 : 90 * 60e3) : (arousal >= 0.62 ? 40 * 60e3 : 80 * 60e3)
  return { label, valence, arousal, reason, ttl_ms }
}

// 兼容：返回候选数组；若模型给了对象则取 memories。
export function parseModelOutput(raw) { return parseTurnOutput(raw).candidates }

// 解析一轮输出：{candidates, emotion}。emotion 为 undefined 表示模型没给该字段（旧格式/数组），null 表示明确无情绪。
export function parseTurnOutput(raw) {
  const s = stripFences(raw)
  let obj = null
  try { obj = JSON.parse(s) } catch {
    const i = s.indexOf('{'), j = s.lastIndexOf('}')
    const ai = s.indexOf('['), aj = s.lastIndexOf(']')
    if (i >= 0 && j > i) { try { obj = JSON.parse(s.slice(i, j + 1)) } catch { obj = null } }
    if (obj === null && ai >= 0 && aj > ai) { try { obj = JSON.parse(s.slice(ai, aj + 1)) } catch { obj = null } }
  }
  if (Array.isArray(obj)) return { candidates: validCandidates(obj), emotion: undefined }
  if (obj && typeof obj === 'object') return { candidates: validCandidates(obj.memories || obj.candidates || []), emotion: ('emotion' in obj) ? validEmotion(obj.emotion) : undefined }
  return { candidates: [], emotion: undefined }
}

// 解析批量输出：返回长度 n 的数组（缺的项为 null）
export function parseBatchOutput(raw, n) {
  const s = stripFences(raw)
  let obj = null
  try { obj = JSON.parse(s) } catch {
    const i = s.indexOf('{'), j = s.lastIndexOf('}')
    if (i >= 0 && j > i) { try { obj = JSON.parse(s.slice(i, j + 1)) } catch { obj = null } }
  }
  const out = new Array(n).fill(null)
  const items = Array.isArray(obj) ? obj : (obj && Array.isArray(obj.items) ? obj.items : null)
  if (!items) return out
  for (const it of items) {
    if (!it || typeof it !== 'object') continue
    const i = Number(it.i != null ? it.i : (it.index != null ? it.index : it.id))
    if (!Number.isInteger(i) || i < 0 || i >= n) continue
    out[i] = { candidates: validCandidates(it.memories || it.candidates || []), emotion: ('emotion' in it) ? validEmotion(it.emotion) : undefined }
  }
  return out
}

// ---------- 预筛：这句话值不值得调模型 ----------
// 纯招呼/应答/客套（整句只有这些）→ 不调模型
const GREETING_ONLY = /^(?:你好|您好|在吗|在不在|在嘛|嗯+|哦+|啊+|好的?|好吧|行|可以|收到|明白|知道了?|ok|okay|谢谢|感谢|多谢|谢啦|早安|晚安|早上好|晚上好|下午好|嗨|hi|hello|哈+|哈哈+|呵呵|嘿+|在|是|对|是的|对的|没事|随便|都行|嗯嗯|哦哦)[!！。.~～…\s]*$/i
// 情绪线索词（比规则词表宽的词面线索，命中就交给模型判读）
const EMOTION_CUES = /(开心|高兴|喜欢|爱了|爱死|谢谢|感谢|太棒|好耶|笑死|哈哈|舒服|爽|成功|搞定|完美|妙啊|赞|真好|可爱|满意|期待|激动|惊喜|生气|气死|火大|气炸|烦死|烦透|受够|可恶|垃圾|废物|难过|伤心|想哭|哭了|失望|委屈|抑郁|绝望|心碎|沮丧|焦虑|紧张|害怕|担心|不安|慌|烦|累|困|饿|疼|痛|难受|崩|无语|麻了|服了|醉了|心累|唉|算了|不想|孤独|寂寞|感动|暖心|气人|郁闷|糟糕|失眠|睡不着|头疼|头大)/
const SELF_DISC = /^(?:我|本喵)(?:叫|是|有|在|住|养|喜欢|讨厌|爱|习惯|最近|今年|生日|的(?:电脑|手机|名字|工作|职业))|^我的/

// 去掉桥/语音通道拼进来的提示词尾巴（「（这是语音通话，口播给主人听：…）」之类），只留主人真正说的话
export function stripBoilerplate(text) {
  let t = String(text || '')
  t = t.replace(/[（(][^（）()]{0,40}(?:语音通话|口播给主人听|桌宠|实时对话|系统提示|预设)[^（）()]{0,400}[）)]/g, ' ')
  t = t.replace(/^\s*\[桌宠实时对话\][^\n]*\n?/g, '')
  return t.replace(/\s+/g, ' ').trim()
}

export function prescreen(text) {
  const t = stripBoilerplate(text)
  if (!t) return { hit: false, why: 'empty' }
  if (GREETING_ONLY.test(t)) return { hit: false, why: 'greeting' }
  let rules = 0
  try { rules = analyze(t, { role: 'user' }).candidates.length } catch { rules = 0 }
  if (rules > 0) return { hit: true, why: 'rules' }
  let mood = null
  try { mood = moodFromText(t, Date.now()) } catch { mood = null }
  if (mood) return { hit: true, why: 'lexicon-mood' }
  if (EMOTION_CUES.test(t)) return { hit: true, why: 'emotion-cue' }
  if (SELF_DISC.test(t)) return { hit: true, why: 'self-disclosure' }
  if (t.length >= 120) return { hit: true, why: 'long' }
  return { hit: false, why: 'no-signal' }
}

// ---------- 调用 ----------
const sleep = ms => new Promise(r => setTimeout(r, ms))

// 控制台「测试连接」：用给定（或当前生效）的配置发一次最小 chat/completions 请求；不写用量账本，不抛异常
export async function testModel(over = {}) {
  const cfg = llmConfig()
  const url = String(over.url !== undefined ? over.url : cfg.url || '').trim()
  const model = String(over.model !== undefined ? over.model : cfg.model || '').trim()
  const key = String(over.key !== undefined ? over.key : cfg.key || '')
  const timeout = Math.max(1000, Math.min(120000, Number(over.timeoutMs) || cfg.timeout || 20000))
  if (!url || !model) return { ok: false, error: '未配置接口地址或模型名' }
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), timeout)
  const t0 = Date.now()
  try {
    const res = await fetch(url, { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) }, body: JSON.stringify({ model, temperature: 0, stream: false, max_tokens: 24, messages: [{ role: 'user', content: '请只回复两个字：正常' }] }) })
    const text = await res.text().catch(() => '')
    const ms = Date.now() - t0
    if (!res.ok) return { ok: false, status: res.status, ms, error: 'HTTP ' + res.status + ' ' + String(text || '').replace(/\s+/g, ' ').slice(0, 180) }
    let j = null; try { j = JSON.parse(text) } catch { j = null }
    if (!j || typeof j !== 'object') return { ok: false, ms, error: '返回的不是 JSON：' + String(text || '').replace(/\s+/g, ' ').slice(0, 120) }
    if (j.error) return { ok: false, ms, error: '接口报错：' + String(j.error.message || JSON.stringify(j.error)).slice(0, 180) }
    const content = j?.choices?.[0]?.message?.content ?? j?.message?.content ?? j?.response ?? j?.content ?? ''
    return { ok: true, ms, model: j.model || model, reply: String(content).replace(/\s+/g, ' ').trim().slice(0, 80), usage: j.usage || null }
  } catch (e) {
    const ms = Date.now() - t0
    const aborted = e && (e.name === 'AbortError' || e.name === 'TimeoutError')
    return { ok: false, ms, error: aborted ? ('请求超时（' + timeout + 'ms）') : String(e && e.message || e).slice(0, 200) }
  } finally { clearTimeout(timer) }
}

function recordUsage(cfg, usage, meta) {
  try {
    const line = { at: Date.now(), model: cfg.model, prompt: usage.prompt_tokens || 0, completion: usage.completion_tokens || 0, total: usage.total_tokens || 0, cached: (usage.prompt_tokens_details && usage.prompt_tokens_details.cached_tokens) || 0, mem: meta.mem || 0, emo: meta.emo === undefined ? null : meta.emo, ms: meta.ms || 0, turns: meta.turns || 1, batch: !!meta.batch }
    appendFileSync(usageFile(), JSON.stringify(line) + NL)
  } catch {}
}

async function callChat(messages, { maxTokens, retries = 3 } = {}) {
  const cfg = llmConfig(); if (!cfg.on) throw new Error('SOUL_LLM_URL / SOUL_LLM_MODEL 未配置')
  const body = { model: cfg.model, temperature: 0, stream: false, max_tokens: maxTokens, messages }
  const t0 = Date.now()
  let lastErr = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), cfg.timeout)
    try {
      const res = await fetch(cfg.url, { method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', ...(cfg.key ? { Authorization: 'Bearer ' + cfg.key } : {}) }, body: JSON.stringify(body) })
      if (!res.ok) { const errText = await res.text().catch(() => ''); const err = new Error('LLM HTTP ' + res.status + ' ' + errText.slice(0, 120)); err.status = res.status; throw err }
      const j = await res.json()
      const content = j?.choices?.[0]?.message?.content ?? j?.message?.content ?? j?.response ?? j?.content ?? ''
      const finish = (j && j.choices && j.choices[0] && j.choices[0].finish_reason) || null
      return { content, usage: j?.usage || null, finish, ms: Date.now() - t0 }
    } catch (e) {
      lastErr = e
      const status = e && e.status
      const retryable = !status || status === 429 || status >= 500 || e.name === 'AbortError' || e.name === 'TimeoutError'
      if (!retryable || attempt === retries) break
      await sleep(1000 * Math.pow(3, attempt))
    } finally { clearTimeout(timer) }
  }
  throw lastErr || new Error('LLM 调用失败')
}

// 单轮抽取（含 429/5xx/超时退避重试 + max_tokens）。返回 {candidates, emotion, usage, finish}
export async function extractTurnWithModel(userText, { retries = 3 } = {}) {
  const cfg = llmConfig(); if (!cfg.on) throw new Error('SOUL_LLM_URL / SOUL_LLM_MODEL 未配置')
  const messages = [ { role: 'system', content: SYSTEM }, { role: 'user', content: '主人说：' + stripBoilerplate(userText).slice(0, 3000) + NL + NL + '只输出紧凑 JSON 对象。' } ]
  const { content, usage, finish, ms } = await callChat(messages, { maxTokens: cfg.maxTokens, retries })
  const out = parseTurnOutput(content)
  out.usage = usage; out.finish = finish
  if (usage) recordUsage(cfg, usage, { mem: out.candidates.length, emo: out.emotion ? out.emotion.label : null, ms, turns: 1, batch: false })
  if (!out.candidates.length && out.emotion === undefined && finish === 'length') throw new Error('LLM 单轮输出被 max_tokens 截断')
  return out
}

// 批量抽取：一次请求处理多轮。texts = string[]；返回长度相同的数组，每项 {candidates, emotion} 或 null（模型漏掉该项）
export async function extractBatchWithModel(texts, { retries = 3, maxTokens = null } = {}) {
  const cfg = llmConfig(); if (!cfg.on) throw new Error('SOUL_LLM_URL / SOUL_LLM_MODEL 未配置')
  const arr = (texts || []).map((t, i) => ({ i, text: stripBoilerplate(t).slice(0, 3000) }))
  if (!arr.length) return []
  const messages = [ { role: 'system', content: SYSTEM_BATCH }, { role: 'user', content: JSON.stringify(arr) + NL + NL + '只输出紧凑 JSON 对象。' } ]
  const mt = maxTokens || Math.min(cfg.batchMaxTokens, 160 + 90 * arr.length + 260)
  const { content, usage, finish, ms } = await callChat(messages, { maxTokens: mt, retries })
  const outs = parseBatchOutput(content, arr.length)
  const got = outs.filter(Boolean).length
  if (usage) recordUsage(cfg, usage, { mem: outs.reduce((a, b) => a + (b ? b.candidates.length : 0), 0), emo: outs.filter(x => x && x.emotion).length, ms, turns: arr.length, batch: true })
  if (got === 0) throw new Error('LLM 批量输出无法解析' + (finish === 'length' ? '（被 max_tokens 截断）' : ''))
  return outs
}


// ---------- v4.0 schema 命名：给一个语义簇起主题名 + 一句话概括（小模型，一次调用；失败调用方退回代表句） ----------
const SCHEMA_SYSTEM = [
  '你是记忆归纳器。输入是一个「长期模式」簇的若干条主人相关记忆（规矩/偏好/领悟/决定）。',
  '请归纳这个簇的共同主题，输出严格紧凑 JSON 对象，不要解释或 markdown：{"name":"主题名(4-10个汉字，不带引号)","summary":"一句话概括这个模式(≤60字)"}',
  'name 要具体（如「回答风格」「工作节奏」「长期目标」「技术栈偏好」），不要用「系统」「使用」「内容」「要求」这类泛词。',
].join(NL)

// 对话主题命名（v4.1）：给同一段对话里语义相近的几句话起一个主题名
const TOPIC_SYSTEM = [
  '你是对话主题归纳器。输入是同一段对话里主人说过的几句话（彼此语义相近）。',
  '请用 4-10 个汉字概括这几句话在聊什么，输出严格紧凑 JSON 对象：{"name":"主题名"}，不要解释或 markdown。',
  '不要用「聊天」「对话」「内容」「问题」这类泛词；名字要具体（如「学习安排」「项目排期」「部署流程」「记忆系统重构」）。',
].join(NL)

export async function nameSchemaCluster(texts, { retries = 2, mode = 'schema' } = {}) {
  const cfg = llmConfig(); if (!cfg.on) throw new Error('SOUL_LLM_URL / SOUL_LLM_MODEL 未配置')
  const arr = (texts || []).slice(0, 12).map(t => String(t || '').slice(0, 100))
  const sys = mode === 'topic' ? TOPIC_SYSTEM : SCHEMA_SYSTEM
  const messages = [ { role: 'system', content: sys }, { role: 'user', content: arr.map((t, i) => (i + 1) + '. ' + t).join(NL) + NL + NL + '只输出紧凑 JSON 对象。' } ]
  const { content, usage, ms } = await callChat(messages, { maxTokens: 160, retries })
  let s = stripFences(content); let obj = null
  try { obj = JSON.parse(s) } catch { const i = s.indexOf('{'), j = s.lastIndexOf('}'); if (i >= 0 && j > i) { try { obj = JSON.parse(s.slice(i, j + 1)) } catch {} } }
  if (!obj || !obj.name) throw new Error('schema 命名输出无法解析')
  if (usage) recordUsage(cfg, usage, { mem: 0, emo: null, ms, turns: 1, batch: false, schema: true })
  return { name: String(obj.name).replace(/[「」"“”'’\s]/g, '').slice(0, 16), summary: obj.summary ? String(obj.summary).slice(0, 120) : '' }
}

// 预筛 + 批量：输入多轮文本，返回与之一一对应的结果数组；undefined = 没调模型（预筛跳过，调用方应走规则）
// 返回 { results, calls, failed, failedIdx, sent, prefiltered }
export async function extractManyWithPrescreen(texts, { retries = 3, prescreenFn = prescreen } = {}) {
  const cfg = llmConfig()
  const results = new Array(texts.length).fill(undefined)
  const idx = []
  texts.forEach((t, i) => { if (prescreenFn(t).hit) idx.push(i) })
  let calls = 0, failed = 0, sent = 0
  const failedIdx = []
  const bs = cfg.batchSize
  for (let s = 0; s < idx.length; s += bs) {
    const chunk = idx.slice(s, s + bs)
    try {
      const outs = await extractBatchWithModel(chunk.map(i => texts[i]), { retries })
      calls++; sent += chunk.length
      chunk.forEach((i, k) => { results[i] = outs[k] || undefined })
    } catch (e) {
      failed++; failedIdx.push(...chunk)
      results.__lastError = e
    }
  }
  return { results, calls, failed, failedIdx, sent, prefiltered: texts.length - idx.length }
}

// 兼容旧调用：只返回候选数组
export async function extractWithModel(userText, assistantText = '', opts = {}) { const r = await extractTurnWithModel(userText, opts); return r.candidates }

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href.toLowerCase() === pathToFileURL(fileURLToPath(import.meta.url)).href.toLowerCase()) {
  const cfg = llmConfig()
  if (!cfg.on) { console.log('未配置 SOUL_LLM_URL / SOUL_LLM_MODEL，当前使用规则抽取'); process.exit(0) }
  const text = process.argv.slice(2).join(' ').trim()
  if (!text) { console.log('用法: node mind/llm-extract.mjs "一句话"'); process.exit(2) }
  try { const out = await extractTurnWithModel(text); console.log(JSON.stringify({ ok: true, model: cfg.model, memoryCount: out.candidates.length, candidates: out.candidates, emotion: out.emotion, usage: out.usage, finish: out.finish }, null, 2)) } catch (e) { console.error('模型调用失败: ' + (e.message || e)); process.exit(1) }
}
