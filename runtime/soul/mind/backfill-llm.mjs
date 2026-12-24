#!/usr/bin/env node
// soul v3.6 · LLM 断点续刷（预筛 + 批量）：用小模型把历史情景分批重学，可随时中断续跑。
// 进度存 mind/backfill-state.json（记录已处理的 uid），跳过已处理；遇到 429 自动停批，下次续跑。
// 用法：node mind/backfill-llm.mjs [--batch=60] [--delay=1500] [--status] [--reset]
import { open } from './store.mjs'
import { learn } from './extract.mjs'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const STATE = join(HERE, 'backfill-state.json')
const args = process.argv.slice(2)
const arg = (n, d) => { const a = args.find(x => x.startsWith(n + '=')); return a ? a.slice(n.length + 1) : d }
const BATCH = Number(arg('--batch', '60'))
const DELAY = Number(arg('--delay', '1500'))

const readState = () => { try { return JSON.parse(readFileSync(STATE, 'utf8')) } catch { return { done: [], at: 0, learned: 0, failed: 0 } } }
const writeState = s => writeFileSync(STATE, JSON.stringify(s))

const db = open()
let st = readState()
if (args.includes('--reset')) { st = { done: [], at: 0, learned: 0, failed: 0 }; writeState(st) }

if (args.includes('--status')) {
  const total = db.prepare('select count(*) n from episodes').get().n
  console.log(JSON.stringify({ total, done: st.done.length, remaining: Math.max(0, total - st.done.length), learned: st.learned, failed: st.failed, lastAt: st.at ? new Date(st.at).toLocaleString('zh-CN') : null }, null, 2))
  db.close(); process.exit(0)
}

const { llmConfig, extractBatchWithModel, prescreen } = await import('./llm-extract.mjs')
const cfg = llmConfig()
if (!cfg.on) { console.error('LLM 未配置'); db.close(); process.exit(1) }

const doneSet = new Set(st.done)
// 新的优先：最近对话里的偏好/决定比三个月前的更有用
const all = db.prepare('select * from episodes order by id desc').all()
const todo = all.filter(e => !doneSet.has(e.uid)).slice(0, BATCH)
console.log(JSON.stringify({ total: all.length, alreadyDone: st.done.length, thisBatch: todo.length, batchSize: cfg.batchSize, delayMs: DELAY }))

let learned = 0, failed = 0, llmCalls = 0, prefiltered = 0, llmFail = 0, stopped = false
const sleep = ms => new Promise(r => setTimeout(r, ms))
const BS = cfg.batchSize
for (let s = 0; s < todo.length && !stopped; s += BS) {
  const chunk = todo.slice(s, s + BS)
  // 预筛：寒暄/无信号直接走规则，不调模型
  const idx = []; chunk.forEach((e, i) => { if (prescreen(e.user_text || '').hit) idx.push(i) })
  prefiltered += chunk.length - idx.length
  const outs = new Map()
  if (idx.length) {
    if (llmCalls > 0) await sleep(DELAY)
    try {
      const r = await extractBatchWithModel(idx.map(i => chunk[i].user_text || ''))
      llmCalls++
      idx.forEach((i, k) => { if (r[k]) outs.set(i, r[k]) })
    } catch (err) {
      llmFail++
      const msg = String(err && err.message || err)
      console.error('llm batch fail (' + idx.length + ' turns): ' + msg.slice(0, 140))
      if (/429/.test(msg) || /timeout|abort/i.test(msg)) { stopped = true; console.error('限速/超时，本轮停止（下次续跑）'); break }
      // 其它错误：这一批退回规则
    }
  }
  for (let i = 0; i < chunk.length; i++) {
    const e = chunk[i]
    const out = outs.get(i) || null
    try {
      const opts = out ? { quiet: true, modelCandidates: out.candidates, modelEmotion: out.emotion } : { quiet: true }
      const r = learn(db, { uid: e.uid, ts: e.ts, session_id: e.session_id, user_text: e.user_text, assistant_text: e.assistant_text }, opts)
      learned += r.added.length
      st.done.push(e.uid); st.at = Date.now(); st.learned += r.added.length
    } catch (err) { failed++; console.error('learn fail #' + e.id + ': ' + String(err.message || err).slice(0, 100)) }
  }
  writeState(st)
}
writeState(st)
// 补向量 + 重建边
try { const { embedMissing, linkSemanticNeighbors } = await import('./embed.mjs'); const em = await embedMissing(db); const sl = linkSemanticNeighbors(db); const { buildGraphEdges } = await import('./graph.mjs'); const g = buildGraphEdges(db); console.log(JSON.stringify({ embedded: em.embedded, semanticLinks: sl, keyword: g.keyword.total, session: g.session.total })) } catch (err) { console.error('embed skipped: ' + String(err.message || err).slice(0, 120)) }
try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch {}
console.log(JSON.stringify({ ok: failed === 0, done: st.done.length, remaining: Math.max(0, all.length - st.done.length), learned, failed, llmCalls, prefiltered, llmFail, stopped }))
db.close()
