// soul v3.7 · 本地交叉编码器重排（Xenova/bge-reranker-base，ONNX q8，纯本机推理，不耗外部 token）
// 抄 Hy-Memory 的 rerank：对「查询-候选」逐对打分，按相关度重新排序（失败静默退回原顺序）
// 模型在 mind/models（已下载 279MB）；SOUL_RERANK_MODEL 可换模型，SOUL_RERANK_OFF=1 关闭。
import { env, AutoTokenizer, AutoModelForSequenceClassification } from '@huggingface/transformers'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const RERANK_MODEL = process.env.SOUL_RERANK_MODEL || 'Xenova/bge-reranker-base'
const MODEL_DIR = process.env.SOUL_MODEL_DIR || join(HERE, 'models')
env.cacheDir = MODEL_DIR
env.allowLocalModels = true
env.remoteHost = (process.env.SOUL_HF_ENDPOINT || 'https://hf-mirror.com').replace(/\/?$/, '/')
env.remotePathTemplate = '{model}/resolve/{revision}/'
env.useBrowserCache = false
try { env.backends.onnx.logSeverityLevel = 3 } catch {}

let _tok = null, _model = null
export function rerankAvailable() {
  if (process.env.SOUL_RERANK_OFF === '1') return false
  try { return existsSync(join(MODEL_DIR, RERANK_MODEL)) } catch { return false }
}
async function getReranker() {
  if (_model) return { tok: _tok, model: _model }
  _tok = await AutoTokenizer.from_pretrained(RERANK_MODEL, { dtype: 'q8' })
  _model = await AutoModelForSequenceClassification.from_pretrained(RERANK_MODEL, { dtype: 'q8' })
  return { tok: _tok, model: _model }
}

// 对「查询-候选文本」逐对打分，返回 0..1 的 sigmoid 分数（bge-reranker 输出单个 logit）
export async function rerankScores(query, texts, { batch = 16 } = {}) {
  const { tok, model } = await getReranker()
  const q = String(query || '').slice(0, 300)
  const out = []
  for (let i = 0; i < texts.length; i += batch) {
    const chunk = texts.slice(i, i + batch).map(t => String(t || '').slice(0, 480))
    const inputs = tok(chunk.map(() => q), { text_pair: chunk, padding: true, truncation: true, max_length: 512 })
    const res = await model(inputs)
    const data = res.logits.data
    for (let j = 0; j < chunk.length; j++) { const logit = Number(data[j]); out.push(Number.isFinite(logit) ? 1 / (1 + Math.exp(-logit)) : 0) }
  }
  return out
}

// 对 retrieve 的结果重排：原分数按最大值归一化后与 rerank 分数按 0.35/0.65 融合
export async function rerankResults(query, items, { weight = 0.65 } = {}) {
  if (!rerankAvailable() || !items || items.length < 2) return items
  try {
    const texts = items.map(x => String(x.mem?.text || '').slice(0, 480))
    const rr = await rerankScores(query, texts)
    const maxOrig = Math.max(...items.map(x => x.score || 0), 1e-6)
    items.forEach((x, i) => { const norm = Math.min(1, (x.score || 0) / maxOrig); x.rerank = Math.round(rr[i] * 1000) / 1000; x.score = Math.round((norm * (1 - weight) + rr[i] * weight) * 1000) / 1000; if (x.why) x.why.rerank = x.rerank })
    items.sort((a, b) => b.score - a.score)
    return items
  } catch (e) { return items }
}
