#!/usr/bin/env node
// soul v3 · 记忆命令行（人机共用）
import { open, KINDS, addMemory, addEpisode, getMemory, updateMemory, setStatus, listMemories, currentMood, setMood, normalize, now, DAY, rowOut } from './store.mjs'
import { learn, analyze, tidy, valenceOf, arousalOf, salienceOf } from './extract.mjs'
import { retrieve, retrieveSemantic, buildContext, queryTerms } from './retrieve.mjs'
import { relatedMemories, getLinks, linkMemories } from './store.mjs'
import { tick, reinforceOnRecall, markReviewed, effectiveStrength } from './decay.mjs'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const cmd = args[0]
const rest = args.slice(1)
const opt = (n, d) => { const a = rest.find(x => x === n || x.startsWith(n + '=')); if (!a) return d; if (a === n) { const i = rest.indexOf(a); return rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[i + 1] : true } return a.slice(n.length + 1) }
const flag = (n) => rest.includes(n)
const pos = () => rest.filter((x, i) => !x.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--') && !rest[i - 1].includes('=') && ['--kind', '--imp', '--limit', '--tags', '--valence', '--arousal', '--label', '--reason', '--ttl', '--kinds', '--text', '--query', '--source', '--confidence', '--status', '--pinned'].includes(rest[i - 1])))
const out = (o) => process.stdout.write(typeof o === 'string' ? o + '\n' : JSON.stringify(o, null, 2) + '\n')
const db = open()
// 嵌入模型是可选加速项：没装/没下载/离线时静默跳过，不影响任何命令
async function embedBestEffort() { try { const { embedMissing } = await import('./embed.mjs'); return await embedMissing(db) } catch (e) { return null } }

function fmtMem(m) {
  const k = KINDS[m.kind] || { zh: m.kind, icon: '•' }
  const s = '★'.repeat(m.importance) + '☆'.repeat(5 - m.importance)
  const flags = m.status !== 'active' ? ' [' + m.status + ']' : ''
  return k.icon + ' #' + m.id + ' [' + k.zh + '] ' + s + ' 强度' + (m.strength || 1).toFixed(2) + flags + ' ' + m.text
}

if (!cmd || cmd === 'help' || flag('--help')) {
  out([
    'soul mind · 记忆命令',
    '  remember <文本> [--kind=preference] [--imp=4] [--tags=a,b] [--pinned]',
    '  recall <关键词> [--limit=8] [--kinds=fact,preference] [--json] [--no-reinforce] [--keyword-only]   语义+关键词+图 混合检索',
    '  embed [--status] | links | related <id> | link <a> <b> [--type=explicit] | unlink <a> <b> | usage   补向量 / 图关系 / 模型用量账',
    '  learn --user=<主人说> [--assistant=<本喵说>] [--uid=x]   从一轮对话主动提炼记忆',
    '  list [--kind=] [--status=active|archived|superseded|all] [--q=] [--limit=50]',
    '  show <id> | edit <id> [--text=] [--kind=] [--imp=] [--tags=] | forget <id> [--hard] | restore <id> | pin <id> | unpin <id>',
    '  review <id> | due | tick [--dry]',
    '  mood [now] | mood set --valence=0.5 --arousal=0.6 --label=开心 --reason=... [--ttl=ms]',
    '  context [--query=...] [--limit=6]    生成给模型的紧凑上下文',
    '  evolve [--dry] | schemas [--limit] | summaries [--limit] | summary <sessionId>   System 2 归纳/反思/摘要',
    '  work [ingest|search <词>|stats] | chain <文件>   工作/编码两层记忆与版本演化链',
    '  stats | export [文件] | import <文件>',
  ].join('\n'))
  process.exit(0)
}

if (cmd === 'remember') {
  const text = tidy(pos().join(' '))
  if (!text) { out({ error: '缺文本' }); process.exit(2) }
  const r = addMemory(db, { text, kind: opt('--kind', 'general'), importance: Number(opt('--imp', 3)), tags: String(opt('--tags', '')).split(',').filter(Boolean), confidence: Number(opt('--confidence', 0.95)), source: opt('--source', 'user'), pinned: flag('--pinned') ? 1 : 0 })
  if (flag('--pinned') && r.id) db.prepare('update memories set pinned=1 where id=?').run(r.id)
  await embedBestEffort()
  out({ ok: true, ...r, memory: getMemory(db, r.id) })
} else if (cmd === 'recall') {
  const q = pos().join(' ')
  if (!q) { out({ error: '缺查询词' }); process.exit(2) }
  const kinds = opt('--kinds', '') ? String(opt('--kinds')).split(',') : null
  const res = flag('--keyword-only') ? retrieve(db, q, { limit: Number(opt('--limit', 8)), kinds }) : await retrieveSemantic(db, q, { limit: Number(opt('--limit', 8)), kinds })
  // 用进废退：真正被检索出来的类型化记忆默认记一次「想起」（--no-reinforce 可关；情景原文不算）
  if (!flag('--no-reinforce')) for (const x of res) { if (typeof x.mem.id === 'number' && x.mem.status === 'active') reinforceOnRecall(db, x.mem.id) }
  if (flag('--json')) out({ query: q, total: res.length, results: res })
  else if (!res.length) out('（没有查到相关记忆）')
  else for (const x of res) out(fmtMem(x.mem) + '  ⟨' + x.score + '⟩')
} else if (cmd === 'learn') {
  const user = opt('--user', ''); const assistant = opt('--assistant', '')
  if (!user && !assistant) { out({ error: '缺 --user 或 --assistant' }); process.exit(2) }
  const rep = learn(db, { uid: opt('--uid', 'cli-' + now()), ts: now(), session_id: opt('--session', ''), user_text: String(user), assistant_text: String(assistant) })
  await embedBestEffort()
  out(rep)
} else if (cmd === 'list') {
  const rows = listMemories(db, { kind: opt('--kind', null), status: opt('--status', 'active'), q: opt('--q', null), limit: Number(opt('--limit', 50)) })
  if (flag('--json')) out(rows); else { for (const m of rows) out(fmtMem(m)); out('共 ' + rows.length + ' 条') }
} else if (cmd === 'show') {
  const m = getMemory(db, Number(pos()[0]))
  out(m || { error: 'not found' })
} else if (cmd === 'edit') {
  const id = Number(pos()[0]); const p = {}
  if (opt('--text') != null) p.text = String(opt('--text'))
  if (opt('--kind') != null) p.kind = String(opt('--kind'))
  if (opt('--imp') != null) p.importance = Number(opt('--imp'))
  if (opt('--tags') != null) p.tags = String(opt('--tags')).split(',').filter(Boolean)
  if (opt('--status') != null) p.status = String(opt('--status'))
  out(updateMemory(db, id, p) || { error: 'not found' })
} else if (cmd === 'forget') {
  const id = Number(pos()[0])
  if (flag('--hard')) { db.prepare('delete from memories_fts where rowid=?').run(id); db.prepare('delete from memories where id=?').run(id); out({ ok: true, id, deleted: true }) }
  else out(setStatus(db, id, 'archived'))
} else if (cmd === 'restore') {
  out(setStatus(db, Number(pos()[0]), 'active'))
} else if (cmd === 'pin') {
  db.prepare('update memories set pinned=1, strength=2.2, decayed_at=? where id=?').run(now(), Number(pos()[0])); out(getMemory(db, Number(pos()[0])))
} else if (cmd === 'unpin') {
  db.prepare('update memories set pinned=0 where id=?').run(Number(pos()[0])); out(getMemory(db, Number(pos()[0])))
} else if (cmd === 'review') {
  out(markReviewed(db, Number(pos()[0])))
} else if (cmd === 'due') {
  const rows = db.prepare("select * from memories where status='active' and next_review_at is not null and next_review_at <= ? order by importance desc").all(now()).map(rowOut)
  if (flag('--json')) out(rows); else { for (const m of rows) out(fmtMem(m)); out('到期 ' + rows.length + ' 条') }
} else if (cmd === 'tick') {
  out(tick(db, { dry: flag('--dry') }))
} else if (cmd === 'mood') {
  if (rest[0] === 'set') {
    const r = setMood(db, { valence: Number(opt('--valence', 0)), arousal: Number(opt('--arousal', 0.5)), label: String(opt('--label', '')), reason: String(opt('--reason', '')), ttl_ms: Number(opt('--ttl', 2 * 3600e3)) })
    out({ ok: true, ...r, current: currentMood(db) })
  } else out(currentMood(db) || { mood: null })
} else if (cmd === 'context') {
  out(buildContext(db, { query: String(opt('--query', '')), limit: Number(opt('--limit', 6)) }))
} else if (cmd === 'stats') {
  const byKind = db.prepare("select kind, count(*) n from memories where status='active' group by kind").all()
  const byStatus = db.prepare("select status, count(*) n from memories group by status").all()
  const ep = db.prepare('select count(*) n, sum(processed) p from episodes').get()
  const banks = {}
  for (const k of byKind) { const b = KINDS[k.kind]?.bank || '其他'; banks[b] = (banks[b] || 0) + k.n }
  out({ memories: byStatus, byKind, banks, episodes: ep, mood: currentMood(db), db: process.env.SOUL_DB || join(HERE, '..', 'soul.db') })
} else if (cmd === 'export') {
  const data = { exportedAt: new Date().toISOString(), kinds: KINDS, memories: db.prepare('select * from memories').all().map(rowOut), episodes: db.prepare('select * from episodes').all(), mood: db.prepare('select * from mood_log').all(), links: db.prepare('select * from links').all() }
  const dst = opt('--out', pos()[0] || join(HERE, '..', 'export-' + new Date().toISOString().slice(0, 10) + '.json'))
  writeFileSync(dst, JSON.stringify(data, null, 2), 'utf8'); out({ ok: true, path: dst, memories: data.memories.length, episodes: data.episodes.length })
} else if (cmd === 'import') {
  const src = pos()[0]; const data = JSON.parse(readFileSync(src, 'utf8'))
  let added = 0, reinforced = 0, skipped = 0
  for (const m of data.memories || []) {
    if (m.status === 'deleted') { skipped++; continue }
    const r = addMemory(db, { kind: m.kind, text: m.text, importance: m.importance, confidence: m.confidence, tags: m.tags, source: m.source || 'import', valence: m.valence })
    if (r.action === 'added') added++; else reinforced++
    if (m.pinned) db.prepare('update memories set pinned=1 where id=?').run(r.id)
  }
  for (const e of data.episodes || []) addEpisode(db, e)
  out({ ok: true, added, reinforced, skipped })
} else if (cmd === 'embed') {
  try {
    const { embedMissing, linkSemanticNeighbors } = await import('./embed.mjs')
    const r = await embedMissing(db)
    const links = flag('--no-links') ? null : linkSemanticNeighbors(db)
    if (!flag('--no-links')) { try { const { buildGraphEdges } = await import('./graph.mjs'); const g = buildGraphEdges(db); console.error('graph edges:', JSON.stringify(g)) } catch (e) { console.error('graph skipped: ' + String(e.message || e).slice(0, 120)) } }
    if (flag('--status')) out({ ok: true, embeddings: r.total, semanticLinks: db.prepare("select count(*) n from links where type='semantic'").get().n }); else out({ ok: true, ...r, semanticLinks: links })
  } catch (e) { out({ ok: false, error: 'embedding 不可用：' + String(e.message || e).slice(0, 200) }); process.exitCode = 1 }
} else if (cmd === 'related') {
  const id = Number(pos()[0]); if (!id) { out({ error: '用法: related <id>' }); process.exit(2) }
  const rows = relatedMemories(db, id, { limit: Number(opt('--limit', 12)) })
  if (flag('--json')) out(rows); else if (!rows.length) out('（这条记忆还没有关联）'); else for (const x of rows) out('⟨' + x.type + ' ' + x.weight + '⟩ ' + fmtMem(x.mem))
} else if (cmd === 'link') {
  const [a, b] = pos().map(Number); if (!a || !b) { out({ error: '用法: link <a> <b> [--type=explicit]' }); process.exit(2) }
  const type = String(opt('--type', 'explicit'))
  const ok = linkMemories(db, a, b, type, Number(opt('--weight', 1)))
  out({ ok, a, b, type })
} else if (cmd === 'unlink') {
  const [a, b] = pos().map(Number); if (!a || !b) { out({ error: '用法: unlink <a> <b>' }); process.exit(2) }
  const [x, y] = a < b ? [a, b] : [b, a]
  const r = db.prepare('delete from links where a=? and b=?').run(x, y)
  out({ ok: true, removed: r.changes })
} else if (cmd === 'summarize-all') {
  // 给所有有情景的会话生成/更新摘要（L3）
  const { summarizeSession } = await import('./cognition.mjs')
  const sids = db.prepare('select session_id, count(*) n from episodes where session_id is not null and session_id != \'\' group by session_id order by n desc').all()
  let ok = 0, fail = 0
  // 默认不调小模型（主题取语义簇代表句）；--llm 全部命名，--llm-top=N 只给最大的 N 个会话命名（省额度，带缓存不重复调）
  const topN = Number(opt('--llm-top', '0'))
  for (const [i, s] of sids.slice(0, Number(opt('--limit', 9999))).entries()) { try { const useLlm = flag('--llm') || (topN > 0 && i < topN); const r = await summarizeSession(db, s.session_id, { llm: useLlm }); if (r) ok++ } catch (e) { fail++ } }
  out({ ok: true, sessions: sids.length, summarized: ok, failed: fail, table: db.prepare('select count(*) n from summaries').get().n })
} else if (cmd === 'work') {
  // 工作/编码记忆：ingest [--dry] | search <关键词> | stats
  const work = await import('./work.mjs')
  if (rest[0] === 'ingest') { out({ ok: true, ...work.ingestWork(db, { dry: flag('--dry') }) }) }
  else if (rest[0] === 'search') { const q = rest.slice(1).filter(x => !x.startsWith('--')).join(' '); out(work.searchWork(db, q, { limit: Number(opt('--limit', 8)) })) }
  else { work.ensureWorkTables(db); out({ facts: db.prepare('select count(*) n from work_facts').get().n, experiences: db.prepare('select count(*) n from work_experiences').get().n, chainDiffs: db.prepare('select count(*) n from code_chain').get().n }) }
} else if (cmd === 'chain') {
  const work = await import('./work.mjs')
  const p = rest.filter(x => !x.startsWith('--')).join(' ')
  const rows = work.fileChain(db, p, { limit: Number(opt('--limit', 20)) })
  if (flag('--json')) out(rows); else if (!rows.length) out('（没有找到这个文件的改动链）'); else for (const r of rows) out(new Date(r.ts).toLocaleString('zh-CN') + ' [' + r.action + '] ' + r.path + '\n   - ' + String(r.old_text || '').replace(/\n/g, ' ').slice(0, 80) + '\n   + ' + String(r.new_text || '').replace(/\n/g, ' ').slice(0, 80))
} else if (cmd === 'evolve') {
  // System 2：归纳心智模型 + 反思 + 意向过期降级 + 人格候选（本地启发式，不耗 token）
  const cog = await import('./cognition.mjs')
  const t = now()
  // v4.0：语义聚类（本地 bge 向量）+ 小模型命名（证据没变就复用缓存不重复花 token；--no-llm 可关）
  const schemas = await cog.induceSchemas(db, { t, dry: flag('--dry'), llm: !flag('--no-llm') && !flag('--dry') })
  const reflections = await cog.reflect(db, { t, dry: flag('--dry'), llm: !flag('--no-llm') && !flag('--dry') })
  const expired = cog.expireIntentions(db, { t, dry: flag('--dry') })
  const traits = cog.traitCandidates(db, { t, dry: flag('--dry') })
  out({ ok: true, method: 'semantic-cluster', schemas: schemas.length, reflections: reflections.length, expiredIntentions: expired.length, traitCandidates: traits.length, topSchemas: schemas.slice(0, 6).map(s => s.text.slice(0, 90)), reflectionsList: reflections.map(x => x.text.slice(0, 60)) })
} else if (cmd === 'schemas') {
  const rows = db.prepare("select id,name,text,evidence,confidence,status,updated_at from schemas where status='active' order by confidence desc limit " + Number(opt('--limit', 30))).all()
  if (flag('--json')) out(rows); else for (const s of rows) out('⟨' + s.confidence.toFixed(2) + '⟩ ' + s.text.slice(0, 110))
} else if (cmd === 'summaries') {
  const rows = db.prepare('select id,session_id,episodes,text,updated_at from summaries order by updated_at desc limit ' + Number(opt('--limit', 20))).all()
  if (flag('--json')) out(rows); else for (const s of rows) out('— ' + s.session_id.slice(0, 18) + ' (' + s.episodes + '轮)\n' + s.text)
} else if (cmd === 'summary') {
  const sid = pos()[0] || opt('--session', ''); if (!sid) { out({ error: '用法: summary <sessionId>' }); process.exit(2) }
  const { summarizeSession } = await import('./cognition.mjs')
  const r = await summarizeSession(db, sid, { llm: flag('--llm') }); out(r || { error: 'no episodes for ' + sid })
} else if (cmd === 'usage') {
  // 汇总 mind/llm-usage.jsonl：每次模型调用的 token 账
  const UF = join(HERE, 'llm-usage.jsonl')
  const rows = existsSync(UF) ? readFileSync(UF, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) : []
  const sum = { calls: rows.length, prompt: 0, cached: 0, completion: 0, total: 0 }
  const byDay = {}, byModel = {}
  for (const x of rows) { sum.prompt += x.prompt || 0; sum.cached += x.cached || 0; sum.completion += x.completion || 0; sum.total += x.total || 0; const d = new Date(x.at).toLocaleDateString('zh-CN'); byDay[d] = (byDay[d] || 0) + 1; byModel[x.model] = (byModel[x.model] || 0) + 1 }
  const avg = n => rows.length ? Math.round(n / rows.length) : 0
  out({ ledger: UF, ...sum, avgPrompt: avg(sum.prompt), avgCached: avg(sum.cached), avgCompletion: avg(sum.completion), byDay, byModel })
} else if (cmd === 'links') {
  const rows = db.prepare('select type, count(*) n, round(avg(weight),3) w from links group by type').all()
  out({ total: db.prepare('select count(*) n from links').get().n, byType: rows })
} else { out({ error: '未知命令: ' + cmd }); process.exit(2) }
