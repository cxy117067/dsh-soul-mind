#!/usr/bin/env node
// soul v3 · 一次性迁移：把旧 mnemon.db 的 insights 全部搬进 soul.db 的类型化记忆库（只读旧库，不改旧库）
// 映射：preference→preference, fact→fact, insight→insight, decision→decision, context→event, 其他→general
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { open, addMemory, normalize, now, KINDS } from './store.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const HOME = resolve(HERE, '..', '..')
const LEGACY = process.env.MNEMON_DB || join(HOME, 'mnemon_memory', 'data', 'default', 'mnemon.db')
if (!existsSync(LEGACY)) { console.error('旧库不存在: ' + LEGACY); process.exit(1) }
const src = new DatabaseSync(LEGACY, { readOnly: true })
const rows = src.prepare('select * from insights where deleted_at is null').all()
src.close()
const db = open()
const map = { preference: 'preference', fact: 'fact', insight: 'insight', decision: 'decision', context: 'event', general: 'general', rule: 'rule', identity: 'identity', intention: 'intention', skill: 'skill', relation: 'relation' }
let added = 0, reinforced = 0, skipped = 0
const report = {}
for (const r of rows) {
  const text = String(r.content || '').trim()
  if (text.length < 4) { skipped++; continue }
  let kind = map[r.category] || 'general'
  // 旧库把 mem0 的「用户问过/要求过」误标成 preference；这类是事件不是喜好，降级归经历
  if (kind === 'preference' && /^(User (asked|requested|wants|has|can|was|decided|informed|wants)|At \d|User's )/i.test(text)) kind = 'event'
  // 旧 context 多为桌面/QQ 流水长文，限长 400 字保留要点；类型化短记忆原样保留
  const body = kind === 'event' ? text.slice(0, 400) : text.slice(0, 600)
  let tags = []
  try { tags = JSON.parse(r.tags || '[]') } catch {}
  tags = [...new Set([...tags.map(String), 'legacy', 'mnemon:' + (r.category || 'general')])]
  const res = addMemory(db, { kind, text: body, importance: r.importance || 3, confidence: 0.65, source: 'mnemon-legacy', source_ref: r.id, tags, valence: 0 })
  if (res.action === 'added') {
    added++
    // 保留原始时间戳，方便按年代回溯
    const created = Date.parse(r.created_at || '') || Date.parse(r.stored_at || '') || now()
    const updated = Date.parse(r.updated_at || '') || created
    db.prepare('update memories set created_at=?, updated_at=?, decayed_at=?, strength=? where id=?').run(created, updated, now(), 1.0, res.id)
  } else reinforced++
  report[kind] = (report[kind] || 0) + 1
}
console.log(JSON.stringify({ ok: true, legacyRows: rows.length, added, reinforced, skipped, byKind: report }))
