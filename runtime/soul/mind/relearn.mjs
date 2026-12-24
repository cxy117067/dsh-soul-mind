#!/usr/bin/env node
// soul v3 · 用当前抽取规则把情景库重新提炼一遍（只清理由学习产生的派生记忆，episodes 原始对话不动）
import { open, rowOut } from './store.mjs'
import { learn } from './extract.mjs'
const db = open()
const args = process.argv.slice(2)
const arg = n => { const a = args.find(x => x.startsWith(n + '=')); return a ? a.slice(n.length + 1) : null }
// 可选范围：--days=N 只重学最近 N 天；--limit=N 只重学最近 N 条情景（按 id 从新到旧）。不设 = 全部。
const days = Number(arg('--days') || 0)
const limitN = Number(arg('--limit') || 0)
const cutoff = days > 0 ? Date.now() - days * 86400e3 : 0
let eps = db.prepare('select * from episodes order by id').all()
if (cutoff) eps = eps.filter(e => (e.ts || 0) >= cutoff)
if (limitN > 0) eps = eps.slice(-limitN)
const scopeUids = new Set(eps.map(e => e.uid))
// 只清「没被人动过的」自动学习条目：被回忆强化过 / 在控制台编辑过的（updated_at 变了）保留；限定范围时只清范围内的
const old = db.prepare("select id, source_ref from memories where source='learning' and review_count=0 and recall_count=0 and updated_at=created_at and pinned=0").all().filter(r => !cutoff && !limitN || scopeUids.has(r.source_ref))
for (const o of old) { db.prepare('delete from memories_fts where rowid=?').run(o.id); db.prepare('delete from memories where id=?').run(o.id); db.prepare('delete from links where a=? or b=?').run(o.id, o.id); db.prepare('delete from embeddings where id=?').run(o.id) }
// 清掉指向已不存在记忆的悬空边
db.prepare('delete from links where a not in (select id from memories) or b not in (select id from memories)').run()
// --llm：用已配置的小模型（SOUL_LLM_URL/SOUL_LLM_MODEL）对历史情景重学；模型失败的那一轮退回规则
const USE_LLM = process.argv.includes('--llm')
let LLM = null
if (USE_LLM) { try { LLM = await import('./llm-extract.mjs'); if (!LLM.llmConfig().on) { console.error('LLM 未配置（SOUL_LLM_URL/SOUL_LLM_MODEL 或 mind/llm.config.json），退回规则'); LLM = null } } catch (err) { console.error('llm module unavailable: ' + String(err.message || err).slice(0, 160)) } }
let added = 0, reinforced = 0, superseded = 0, failed = 0, llmFailed = 0, llmUsed = 0, prefiltered = 0, llmCalls = 0
const DELAY_MS = Number(process.env.SOUL_LLM_DELAY_MS || arg('--delay') || 1500)   // 限速：两次模型调用间隔（ms），防 429
const BS = LLM ? LLM.llmConfig().batchSize : 1
const sleep = ms => new Promise(r => setTimeout(r, ms))
// 有小模型时：预筛 + 批量（一次请求多轮），寒暄/无信号走规则；没有时纯规则
for (let base = 0; base < eps.length; base += BS) {
  const chunk = eps.slice(base, base + BS)
  const outs = new Array(chunk.length).fill(null)
  if (LLM) {
    if (llmCalls > 0) await sleep(DELAY_MS)
    const idx = []
    chunk.forEach((e, i) => { if (LLM.prescreen(e.user_text || '').hit) idx.push(i) })
    prefiltered += chunk.length - idx.length
    if (idx.length) {
      try { const r = await LLM.extractBatchWithModel(idx.map(i => chunk[i].user_text || '')); llmCalls++; llmUsed += idx.length; idx.forEach((i, k) => { outs[i] = r[k] || null }) }
      catch (err) { llmFailed += idx.length; if (llmFailed <= 3) console.error('llm batch fail: ' + String(err.message || err).slice(0, 140)) }
    }
  }
  for (let i = 0; i < chunk.length; i++) {
    const e = chunk[i]
    try {
      const out = outs[i]
      // quiet 必须放在 options（第二参数）里：重学是回放，不能把旧对话的情绪再写一遍
      const opts = { quiet: true }
      if (out && (out.candidates !== null || out.emotion !== undefined)) { opts.modelCandidates = out.candidates; opts.modelEmotion = out.emotion }
      const r = learn(db, { uid: e.uid, ts: e.ts, session_id: e.session_id, user_text: e.user_text, assistant_text: e.assistant_text }, opts)
      added += r.added.length; reinforced += r.reinforced.length; superseded += r.superseded.length
      if (eps.length > 50 && (added + reinforced + superseded) > 0 && (added + reinforced + superseded) % 50 === 0) console.error('... processed', e.id, 'added', added, 'llmFailed', llmFailed)
    } catch (err) { failed++; if (failed <= 3) console.error(String(err.message || err).slice(0, 160)) }
  }
}
// 重学后：给新条目补向量并重建语义边
try { const { embedMissing, linkSemanticNeighbors } = await import('./embed.mjs'); const em = await embedMissing(db); const sl = linkSemanticNeighbors(db); const { buildGraphEdges } = await import('./graph.mjs'); const g = buildGraphEdges(db); console.log(JSON.stringify({ embedded: em.embedded, semanticLinks: sl, keyword: g.keyword.total, session: g.session.total })) } catch (err) { console.error('embed skipped: ' + String(err.message || err).slice(0, 120)) }
console.log(JSON.stringify({ ok: failed === 0, extractor: LLM ? 'llm' : 'rules', llmCalls, llmUsed, prefiltered, llmFailed, cleared: old.length, episodes: eps.length, added, reinforced, superseded, failed }))
