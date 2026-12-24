// soul v3 · 自动化测试（node --test soul/tests/soul.test.mjs）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { open, addMemory, addEpisode, getMemory, updateMemory, setStatus, listMemories, setMood, currentMood, normalize, lcsLen, similarity, now, DAY, KINDS, relatedMemories, linkMemories } from '../mind/store.mjs'
import { analyze, parseDue, tidy, valenceOf, arousalOf, salienceOf, learn } from '../mind/extract.mjs'
import { retrieve, retrieveSemantic, buildContext, queryTerms } from '../mind/retrieve.mjs'
import { tick, reinforceOnRecall, markReviewed, effectiveStrength, tauDays } from '../mind/decay.mjs'

const fresh = () => { const dir = mkdtempSync(join(tmpdir(), 'soul-test-')); const db = open(join(dir, 'soul.db')); process.env.SOUL_DUE_FILE = join(dir, 'due.json')   // tick 落盘的 due.json 写到临时目录，绝不碰正式活页的数据
  return { db, dir, done() { try { db.close() } catch {} ; try { rmSync(dir, { recursive: true, force: true }) } catch {} ; delete process.env.SOUL_DUE_FILE } } }

test('同一条记忆重复写入 → 强化而不是堆条数', () => {
  const { db, done } = fresh()
  try {
    const a = addMemory(db, { kind: 'preference', text: '主人喜欢喝不加糖的美式咖啡', importance: 4 })
    const b = addMemory(db, { kind: 'preference', text: '主人喜欢喝不加糖的美式咖啡。', importance: 4 })
    assert.equal(a.action, 'added'); assert.equal(b.action, 'reinforced'); assert.equal(a.id, b.id)
    const m = getMemory(db, a.id)
    assert.ok(m.strength > 1.1); assert.equal(m.review_count, 1)
    assert.equal(listMemories(db, { kind: 'preference' }).length, 1)
  } finally { done() }
})

test('不同类型同样文本各自成条；归一化忽略标点空白大小写', () => {
  assert.equal(normalize('主人 喜欢 Coffee！'), normalize('主人喜欢coffee'))
  const { db, done } = fresh()
  try {
    const a = addMemory(db, { kind: 'fact', text: '主人养了一只猫' }); const b = addMemory(db, { kind: 'insight', text: '主人养了一只猫' })
    assert.equal(a.action, 'added'); assert.equal(b.action, 'added'); assert.notEqual(a.id, b.id)
  } finally { done() }
})

test('更正/作废：新说法取代旧说法，旧条保留但降权、可追溯', () => {
  const { db, done } = fresh()
  try {
    const old = addMemory(db, { kind: 'rule', text: '以后别叫我阿明' })
    const fix = addMemory(db, { kind: 'rule', text: '更正：主人不是阿明，以后别再叫阿明，叫小林' })
    assert.equal(fix.action, 'added'); assert.deepEqual(fix.superseded, [old.id])
    const o = getMemory(db, old.id); assert.equal(o.status, 'superseded'); assert.equal(o.superseded_by, fix.id)
    const res = retrieve(db, '阿明', { limit: 5 })
    assert.equal(res[0].mem.id, fix.id)
    assert.ok(res.some(x => x.mem.id === old.id && x.mem.status === 'superseded'), '旧条仍可被翻出来')
    assert.ok(res[0].score > res.find(x => x.mem.id === old.id).score)
  } finally { done() }
})

test('普通陈述不会误触发取代', () => {
  const { db, done } = fresh()
  try {
    const a = addMemory(db, { kind: 'preference', text: '我喜欢香菜' }); const b = addMemory(db, { kind: 'preference', text: '我讨厌香菜' })
    assert.deepEqual(b.superseded, []); assert.equal(getMemory(db, a.id).status, 'active')
  } finally { done() }
})

test('抽取：只从主人发言学；助手写小说/吐槽不产生记忆', () => {
  const u = analyze('我叫小林，做前端的，以后别叫我阿明，叫我主人。我特别喜欢猫，最讨厌香菜。记住下周三要交周报，提醒我。')
  const kinds = u.candidates.map(c => c.kind + ':' + c.text)
  assert.ok(kinds.includes('identity:我叫小林')); assert.ok(kinds.includes('identity:做前端的'))
  assert.ok(kinds.includes('rule:以后别叫我阿明')); assert.ok(kinds.includes('rule:叫我主人'))
  assert.ok(kinds.includes('preference:我特别喜欢猫')); assert.ok(kinds.includes('preference:最讨厌香菜'))
  const it = u.candidates.find(c => c.kind === 'intention'); assert.ok(it && it.due_at, '意向带到期时间')
  const fiction = analyze('他一把掐住本喵的腰，本喵必须叫出声来。以后再也不许这么急！', { role: 'assistant' })
  assert.equal(fiction.candidates.length, 0)
  // 助理侧现在只留「根因/实测通过」这类可复用结论；闲聊式承诺（「我会去检查…」）不再收
  const ok = analyze('根因是定时器没有清理，实测通过后已修复。', { role: 'assistant' })
  assert.ok(ok.candidates.some(c => c.kind === 'insight' && c.trigger === 'assistant-verified'))
  assert.equal(analyze('本喵会去检查那份周报，实测通过后告诉你。', { role: 'assistant' }).candidates.length, 0)
})

test('疑问句不当事实；短句、空话不学', () => {
  const a = analyze('我喜欢猫吗？')
  assert.ok(!a.candidates.length || a.candidates.every(c => c.confidence < 0.55))
  assert.equal(analyze('你好').candidates.length, 0)
  assert.equal(tidy('请记住， 以后先给结论'), '以后先给结论')
})

test('时间解析：下周X / 明天 / 今晚 / X月X日 / 大后天', () => {
  const t = new Date(2026, 11, 24, 10, 0, 0).getTime() // 2026-12-24 周四
  const fmt = x => { const d = new Date(x); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate() + ' ' + d.getHours() + ':' + d.getMinutes() }
  assert.equal(fmt(parseDue('下周三要交周报', t)), '2026-12-30 23:59')
  assert.equal(fmt(parseDue('明天提醒我交电费', t)), '2026-12-25 23:59')
  assert.equal(fmt(parseDue('明早提醒我开会', t)), '2026-12-25 9:0')
  assert.equal(fmt(parseDue('今晚提醒我吃药', t)), '2026-12-24 23:59')
  assert.equal(fmt(parseDue('1月5日提醒我续费', t)), '2027-1-5 23:59')
  assert.equal(fmt(parseDue('大后天提醒我取快递', t)), '2026-12-27 23:59')
  assert.equal(parseDue('记得提醒我', t), null)
})

test('learn()：一轮对话写入情景库并产出候选记忆；同轮重复调用不重复写情景', () => {
  const { db, done } = fresh()
  try {
    const rep = learn(db, { uid: 's1:0', ts: now(), session_id: 's1', user_text: '以后回答先给结论再解释。我最讨厌香菜。', assistant_text: '好的，以后先给结论。' })
    assert.ok(rep.added.length >= 2); assert.ok(rep.salience > 0.25)
    assert.equal(db.prepare('select count(*) n from episodes').get().n, 1)
    assert.equal(db.prepare('select count(*) n from episodes_fts').get().n, 1)
    const again = learn(db, { uid: 's1:0', ts: now(), session_id: 's1', user_text: '以后回答先给结论再解释。我最讨厌香菜。', assistant_text: '好的，以后先给结论。' })
    assert.equal(db.prepare('select count(*) n from episodes').get().n, 1)
    assert.equal(again.added.length, 0); assert.ok(again.reinforced.length >= 2)
  } finally { done() }
})

test('检索：中文 FTS、短词 LIKE、多词、类型过滤、情景记忆一起返回', () => {
  const { db, done } = fresh()
  try {
    addMemory(db, { kind: 'rule', text: '以后回答先给结论再解释', importance: 5 })
    addMemory(db, { kind: 'preference', text: '主人喜欢喝不加糖的美式咖啡', importance: 4 })
    addMemory(db, { kind: 'fact', text: '主人的电脑是 Windows 11', importance: 3 })
    addEpisode(db, { uid: 'e1', ts: now(), user_text: '上次那个内存泄漏最后怎么修的？', assistant_text: '根因是定时器没有清理。', salience: 0.8 })
    assert.ok(queryTerms('人格 记忆').includes('记忆'))
    assert.equal(retrieve(db, '咖啡')[0].mem.kind, 'preference')
    assert.equal(retrieve(db, '结论')[0].mem.kind, 'rule', '2 字短词走 LIKE')
    assert.equal(retrieve(db, 'windows')[0].mem.kind, 'fact', '英文小写匹配')
    const both = retrieve(db, '内存泄漏')
    assert.ok(both.some(x => x.mem.kind === 'episode'), '能翻到原始对话')
    assert.equal(retrieve(db, '咖啡', { kinds: ['rule'] }).length, 0)
    assert.equal(retrieve(db, 'zzzqqq').length, 0)
    assert.ok(retrieve(db, '咖啡')[0].score > 0)
  } finally { done() }
})

test('上下文：核心规矩与身份每轮都在，预算不超', () => {
  const { db, done } = fresh()
  try {
    addMemory(db, { kind: 'identity', text: '本喵叫小鲸', importance: 5 })
    addMemory(db, { kind: 'rule', text: '以后回答先给结论再解释', importance: 5 })
    addMemory(db, { kind: 'fact', text: '主人下周要交周报', importance: 3 })
    const ctx = buildContext(db, { query: '周报', limit: 5, maxChars: 1400 })
    assert.match(ctx, /小鲸/); assert.match(ctx, /先给结论/); assert.match(ctx, /周报/); assert.ok(ctx.length <= 1400)
  } finally { done() }
})

test('情绪：写入即读回，随时间衰减，过期标记', () => {
  const { db, done } = fresh()
  try {
    assert.equal(currentMood(db), null)
    setMood(db, { valence: 0.8, arousal: 0.7, label: '开心', reason: '测试', ttl_ms: 60000 })
    const m = currentMood(db); assert.equal(m.label, '开心'); assert.ok(m.valence > 0.7 && m.valence <= 0.8); assert.equal(m.expired, false)
    db.prepare('update mood_log set ts = ts - ? where id = ?').run(120000, m.id)
    const m2 = currentMood(db); assert.equal(m2.expired, true); assert.ok(Math.abs(m2.valence) < 0.3)
  } finally { done() }
})

test('衰减：高重要度/置顶/常想起的记忆衰减慢得多', () => {
  const t = now()
  const low = { importance: 1, recall_count: 0, strength: 1, decayed_at: t, pinned: 0 }
  const high = { importance: 5, recall_count: 0, strength: 1, decayed_at: t, pinned: 0 }
  const hot = { importance: 3, recall_count: 8, strength: 1, decayed_at: t, pinned: 0 }
  const pin = { importance: 1, recall_count: 0, strength: 1, decayed_at: t, pinned: 1 }
  assert.ok(tauDays(high) > tauDays(low)); assert.ok(tauDays(hot) > tauDays(low)); assert.ok(tauDays(pin) > 1000)
  assert.equal(effectiveStrength({ ...pin }, t + 99999 * DAY), 2.2)
  const at = d => effectiveStrength(low, t + d * DAY)
  assert.ok(at(30) < effectiveStrength(high, t + 30 * DAY))
  assert.ok(effectiveStrength(low, t + 400 * DAY) < 0.22, '低价值很久不想会弱到归档线')
  assert.equal(effectiveStrength(pin, t + 4000 * DAY), 2.2, '置顶永不衰减')
})

test('tick：弱的低重要度归档不删；高重要度/置顶/被想起过的不归档；归档后仍能检索到', () => {
  const { db, done } = fresh()
  try {
    const t = now()
    const weak = addMemory(db, { kind: 'general', text: '很久以前随手记的无关小事', importance: 1 })
    const keep = addMemory(db, { kind: 'fact', text: '主人最重要的长期事实', importance: 5 })
    const pin = addMemory(db, { kind: 'general', text: '置顶的小事也永不归档', importance: 1 }); db.prepare('update memories set pinned=1 where id=?').run(pin.id)
    const used = addMemory(db, { kind: 'general', text: '虽然不重要但被想起过一次', importance: 1 }); db.prepare('update memories set recall_count=1 where id=?').run(used.id)
    db.prepare('update memories set created_at=?, updated_at=?, decayed_at=?, next_review_at=? where id in (?,?,?,?)').run(t - 300 * DAY, t - 300 * DAY, t - 300 * DAY, t - DAY, weak.id, keep.id, pin.id, used.id)
    const rep = tick(db)
    assert.deepEqual(rep.archived.map(x => x.id), [weak.id])
    assert.equal(getMemory(db, weak.id).status, 'archived')
    assert.equal(getMemory(db, keep.id).status, 'active'); assert.equal(getMemory(db, pin.id).status, 'active'); assert.equal(getMemory(db, used.id).status, 'active')
    const res = retrieve(db, '无关小事')
    assert.ok(res.some(x => x.mem.id === weak.id), '归档只是降权，不是消失')
    const dry = tick(db, { dry: true }); assert.ok(Array.isArray(dry.merged))
  } finally { done() }
})

test('tick：抽象记忆近重复合并，事件流水绝不互相合并', () => {
  const { db, done } = fresh()
  try {
    const a = addMemory(db, { kind: 'preference', text: '主人非常喜欢喝不加糖的美式咖啡', importance: 4 })
    const b = addMemory(db, { kind: 'preference', text: '主人非常喜欢喝不加糖的美式咖啡哦', importance: 3 })
    const e1 = addMemory(db, { kind: 'event', text: '今天修好了桌宠的气泡显示问题', importance: 2 })
    const e2 = addMemory(db, { kind: 'event', text: '今天修好了桌宠的气泡显示问题呀', importance: 2 })
    const rep = tick(db)
    const mergedPairs = rep.merged.map(x => [x.keep, x.drop].sort().join('-'))
    assert.ok(mergedPairs.includes([a.id, b.id].sort().join('-')), '偏好近重复应合并')
    assert.ok(!mergedPairs.includes([e1.id, e2.id].sort().join('-')), '事件不合并')
    assert.equal(getMemory(db, e1.id).status, 'active'); assert.equal(getMemory(db, e2.id).status, 'active')
  } finally { done() }
})

test('回忆强化：用进废退——每想起一次更强，每 5 次升一级重要度（封顶 4）', () => {
  const { db, done } = fresh()
  try {
    const m = addMemory(db, { kind: 'preference', text: '主人爱喝咖啡', importance: 3 })
    for (let i = 0; i < 4; i++) reinforceOnRecall(db, m.id)
    assert.equal(getMemory(db, m.id).importance, 3)
    const r = reinforceOnRecall(db, m.id)
    assert.equal(r.promoted, true); assert.equal(getMemory(db, m.id).importance, 4)
    for (let i = 0; i < 10; i++) reinforceOnRecall(db, m.id)
    assert.equal(getMemory(db, m.id).importance, 4, '不封顶会失控，封在 4')
    const rv = markReviewed(db, m.id); assert.ok(rv.review_count >= 1)
    const next = getMemory(db, m.id).next_review_at; assert.ok(next > now())
  } finally { done() }
})

test('FTS 自愈：索引被清空后重新 open 自动从主表重建', () => {
  const dir = mkdtempSync(join(tmpdir(), 'soul-fts-'))
  const p = join(dir, 'soul.db')
  try {
    let db = open(p); addMemory(db, { kind: 'fact', text: '这是一条用来测试索引自愈的记忆' }); addEpisode(db, { uid: 'x', user_text: '测试情景索引自愈' }); db.close()
    db = open(p); db.exec('delete from memories_fts; delete from episodes_fts;'); db.close()
    db = open(p)
    assert.equal(db.prepare('select count(*) n from memories_fts').get().n, 1)
    assert.equal(db.prepare('select count(*) n from episodes_fts').get().n, 1)
    assert.equal(retrieve(db, '索引自愈')[0].mem.kind, 'fact')
    db.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('编辑与状态流转：改文本同步 FTS；归档→恢复', () => {
  const { db, done } = fresh()
  try {
    const m = addMemory(db, { kind: 'fact', text: '旧的测试文本甲乙丙', importance: 3 })
    updateMemory(db, m.id, { text: '新的测试文本丁戊己', kind: 'insight', importance: 4 })
    assert.equal(retrieve(db, '甲乙丙').length, 0)
    assert.equal(retrieve(db, '丁戊己')[0].mem.kind, 'insight')
    setStatus(db, m.id, 'archived'); assert.equal(getMemory(db, m.id).status, 'archived')
    setStatus(db, m.id, 'active'); assert.equal(getMemory(db, m.id).status, 'active')
  } finally { done() }
})

test('情绪词表与显著性', () => {
  assert.ok(valenceOf('好耶太棒了').valence > 0); assert.ok(valenceOf('烦死了气死').valence < 0)
  assert.ok(arousalOf('卧槽！！！！！') > arousalOf('嗯，知道了'))
  assert.ok(salienceOf('记住这件事很重要', '', [{ kind: 'rule' }]) > salienceOf('嗯', '', []))
})

test('相似度工具：lcsLen / similarity', () => {
  assert.equal(lcsLen('ab别叫我阿明cd', 'xx别叫我阿明yy'), 5)
  assert.ok(similarity('主人喜欢咖啡', '主人喜欢喝咖啡') > 0.6)
  assert.equal(similarity('', 'abc'), 0)
})


// ===== v3.3 深度审计新增回归 =====

test('质量闸：疑问/角色卡/旁白/乱码/请求句/程序字面量不进长期记忆', async () => {
  const { passesGate } = await import('../mind/extract.mjs')
  // 该拦的
  for (const bad of ['主人问你：你是谁', '小鱼，你叫什么名字', '你是鲸鱼娘，一只住在小屋里的小鲸鱼', '对方可能是未成年人，不发展恋爱或亲密关系的情节', '帮我注册一个演示账户', '我决定用两三句短句连发，带困意和傲娇', 'http 失败：HTTP 502：上游服务 HTTP 401', '爱恨情仇复残烧啊啊啊', '明天…明天也不一定写哼', '我受不了', '这剧全飘了名，本票一个字都没记住', '我决定用两三句短句连发，带困意和傲娇，不给露骨内容'])
    assert.equal(passesGate(bad), false, '应被拦: ' + bad)
  // 该放的
  for (const good of ['我叫小林', '做前端的', '以后别叫我阿明', '叫我主人', '我特别喜欢猫', '最讨厌香菜', '以后回答先给结论再解释', '记住下周三要交周报', '别用本地的ollama啊', '我叫小鲸'])
    assert.equal(passesGate(good), true, '应放行: ' + good)
})

test('抽取收紧后经典示例仍完整：7 条原子事实 + 下周三到期', () => {
  const u = analyze('我叫小林，做前端的，以后别叫我阿明，叫我主人。我特别喜欢猫，最讨厌香菜。记住下周三要交周报，提醒我。')
  const kinds = u.candidates.map(c => c.kind + ':' + c.text)
  for (const k of ['identity:我叫小林', 'identity:做前端的', 'rule:以后别叫我阿明', 'rule:叫我主人', 'preference:我特别喜欢猫', 'preference:最讨厌香菜']) assert.ok(kinds.includes(k), '缺 ' + k)
  const it = u.candidates.find(c => c.kind === 'intention'); assert.ok(it && it.due_at)
  // 噪声句不抽
  assert.equal(analyze('主人问你：你是谁').candidates.length, 0)
  assert.equal(analyze('你叫得我这会儿好有感觉').candidates.length, 0)
  assert.equal(analyze('你是一条傻傻的鱼游来游去游来游去你是一条傻傻的鱼游来游去游来游去').candidates.length, 0)
})

test('再激活与取代回报：归档的旧记忆再被说起→复活；被更正取代的旧说法再被说起→不复活、明确回报 superseded', () => {
  const { db, done } = fresh()
  try {
    const a = addMemory(db, { kind: 'preference', text: '主人喜欢喝奶茶', importance: 1 })
    db.prepare("update memories set status='archived', archived_at=?, strength=0.1, recall_count=0 where id=?").run(now(), a.id)
    const b = addMemory(db, { kind: 'preference', text: '主人喜欢喝奶茶', importance: 4 })
    assert.equal(b.action, 'reactivated'); assert.equal(getMemory(db, a.id).status, 'active'); assert.equal(getMemory(db, a.id).importance, 4)
    const old = addMemory(db, { kind: 'rule', text: '以后别叫我阿明' })
    const fix = addMemory(db, { kind: 'rule', text: '更正：主人不是阿明，以后别再叫阿明，叫小林' })
    assert.ok(fix.superseded.includes(old.id))
    const again = addMemory(db, { kind: 'rule', text: '以后别叫我阿明' })
    assert.equal(again.action, 'superseded'); assert.equal(getMemory(db, old.id).status, 'superseded')
    assert.equal(getMemory(db, old.id).superseded_by, fix.id)
  } finally { done() }
})

test('情绪否定翻转与阈值：我不开心→难过、今天不太开心→低落、中性不落', async () => {
  const { moodFromText, valenceOf } = await import('../mind/extract.mjs')
  assert.ok(valenceOf('我不开心').valence < 0, '否定不能被「开心」抵消')
  assert.equal(moodFromText('我不开心').label, '难过')
  assert.equal(moodFromText('今天不太开心').label, '难过')
  assert.equal(moodFromText('这个报错真烦人').label, '烦躁')
  assert.equal(moodFromText('太好了终于成功了').label, '开心')
  assert.equal(moodFromText('这个 bug 修好了吗？'), null)
  assert.equal(moodFromText('不要用那个报错的方案'), null)
  assert.equal(moodFromText('今天天气不错'), null)
})

test('tick 落盘的 due.json 同日保留已复习条目，live 才看得到今日该复习的', async () => {
  const { readFileSync, existsSync, mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const dir = mkdtempSync(join(tmpdir(), 'soul-due-'))
  const prev = process.env.SOUL_DUE_FILE
  process.env.SOUL_DUE_FILE = join(dir, 'due.json')
  const { db, done } = fresh()
  try {
    const t0 = now()
    const a = addMemory(db, { kind: 'fact', text: '要复习的事实甲', importance: 3 })
    db.prepare('update memories set next_review_at=? where id=?').run(t0 - 1000, a.id)
    const r1 = tick(db, { t: t0 })
    assert.equal(r1.due.length, 1); assert.equal(r1.reviewed.length, 1)
    const dj = JSON.parse(readFileSync(process.env.SOUL_DUE_FILE, 'utf8'))
    assert.equal(dj.date, new Date(t0).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' }))
    assert.equal(dj.items.length, 1)
    const r2 = tick(db, { t: t0 + 10 * 60e3 })   // 10 分钟后再 tick：已复习的不再 due，但今日清单仍保留
    assert.equal(r2.due.length, 0)
    const dj2 = JSON.parse(readFileSync(process.env.SOUL_DUE_FILE, 'utf8'))
    assert.equal(dj2.items.length, 1, '同一天清单不清空')
  } finally { done(); if (prev === undefined) delete process.env.SOUL_DUE_FILE; else process.env.SOUL_DUE_FILE = prev; try { rmSync(dir, { recursive: true, force: true }) } catch {} }
})

test('脱敏补充：Bearer / sk- / ghp_ / “token 是 xxx” 形态', async () => {
  const { redact } = await import('../mind/store.mjs')
  assert.ok(!redact('桥要 Bearer demo-local-bridge-token-2026 才行').includes('demo-local-bridge'))
  assert.ok(!redact('Authorization: Bearer abcdefgh1234567890').includes('abcdefgh1234567890'))
  assert.ok(!redact('key 是 sk-TESTEXAMPLE0000000001').includes('sk-TESTEXAMPLE0000000001'))
  assert.ok(!redact('ghp_abcdefghijklmnopqrstuvwxyz0123').includes('ghp_abcdefghijklmnopqrstuvwxyz0123'))
  assert.ok(!redact('桥要的 token 是 demo-local-bridge-token-2026，但').includes('demo-local-bridge'))
  assert.equal(redact('今天天气很好'), '今天天气很好')
})

test('KINDS 完整性：每个 kind 都有中文名、库、图标', () => {
  for (const [k, v] of Object.entries(KINDS)) { assert.ok(v.zh && v.bank && v.icon, k) }
})

test('回归：只共享套话（以后别 / 喜欢喝）的更正不误伤无关旧记忆', () => {
  const { db, done } = fresh()
  try {
    const a = addMemory(db, { kind: 'rule', text: '以后别叫我阿明' })
    const b = addMemory(db, { kind: 'rule', text: '以后别用这个表情了' })
    assert.deepEqual(b.superseded, [], '「以后别」是套话，不算同一件事')
    const c = addMemory(db, { kind: 'preference', text: '主人喜欢喝不加糖的美式咖啡' })
    const d = addMemory(db, { kind: 'preference', text: '我不再喜欢喝奶茶了' })
    assert.deepEqual(d.superseded, [], '「喜欢喝」是套话，奶茶与咖啡无关')
    assert.equal(getMemory(db, a.id).status, 'active'); assert.equal(getMemory(db, c.id).status, 'active')
  } finally { done() }
})

test('跨类型改口：偏好被更正成规矩/反之，也会取代同一件事的旧条', () => {
  const { db, done } = fresh()
  try {
    const oldPref = addMemory(db, { kind: 'preference', text: '主人喜欢吃香菜' })
    const fix = addMemory(db, { kind: 'rule', text: '更正：主人不吃香菜了，以后做菜别放香菜' })
    assert.ok(fix.superseded.includes(oldPref.id))
    assert.equal(getMemory(db, oldPref.id).status, 'superseded')
  } finally { done() }
})


// ===== v3.2 新增：情绪自动生长 / 间隔复习真正调度 / 图关系 / 语义检索 =====

test('情绪自动生长：主人说「太棒了好耶」→ mood_log 落一条开心；中性话不落', async () => {
  const { db, done } = fresh()
  try {
    const { moodFromText } = await import('../mind/extract.mjs')
    assert.equal(moodFromText('今天天气不错'), null)
    assert.equal(moodFromText('帮我把这个文件改一下'), null)
    const pos = moodFromText('修好了！太棒了，好耶！')
    assert.equal(pos.label, '开心'); assert.ok(pos.valence > 0.3); assert.ok(pos.ttl_ms > 0)
    const neg = moodFromText('烦死了，又失败了，气死')
    assert.ok(neg.valence < -0.3); assert.equal(neg.label, '生气')
    const sad = moodFromText('有点难过，想哭')
    assert.equal(sad.label, '难过')
    // learn() 会把主人这轮的情绪写进 mood_log
    learn(db, { uid: 'mood:1', ts: now(), user_text: '修好了！太棒了，好耶！', assistant_text: '嗯嗯。' })
    const m = currentMood(db)
    assert.ok(m && m.label === '开心' && m.valence > 0.3)
    // 助手说的话不触发主人情绪
    const before = db.prepare('select count(*) n from mood_log').get().n
    learn(db, { uid: 'mood:2', ts: now(), user_text: '把文件发我', assistant_text: '好耶！太棒了！开心！' })
    assert.equal(db.prepare('select count(*) n from mood_log').get().n, before)
  } finally { done() }
})

test('间隔复习真正调度：首次 6h 内到期；tick 把到期条目排进清单并记一次提取练习、间隔扩张', () => {
  const { db, done } = fresh()
  try {
    const t0 = now()
    const a = addMemory(db, { kind: 'rule', text: '以后回答先给结论再解释', importance: 4 })
    const m0 = getMemory(db, a.id)
    assert.ok(m0.next_review_at - t0 <= 7 * 3600e3, '首次到期应在 6–7 小时内（0.25 天 × 重要度系数）')
    assert.equal(tick(db, { t: t0 }).due.length, 0, '还没到期不进清单')
    const t1 = t0 + 8 * 3600e3
    const rep = tick(db, { t: t1 })
    assert.equal(rep.due.length, 1); assert.equal(rep.due[0].id, a.id)
    assert.equal(rep.reviewed.length, 1)
    const m1 = getMemory(db, a.id)
    assert.equal(m1.review_count, 1); assert.ok(m1.strength > 1.0, '复习后强度 +0.15')
    assert.ok(m1.next_review_at - t1 > 20 * 3600e3, '下次间隔扩张到 >1 天')
    assert.equal(tick(db, { t: t1 + 1000 }).due.length, 0, '刚复习完不会立刻又到期')
    // 复习 3 次后间隔显著变长（1→3→7 天）
    const rep2 = tick(db, { t: m1.next_review_at + 1000 }); assert.equal(rep2.due.length, 1)
    const m2 = getMemory(db, a.id); assert.equal(m2.review_count, 2)
    assert.ok(m2.next_review_at - (m1.next_review_at + 1000) > 3 * DAY, '第二次间隔 >3 天')
  } finally { done() }
})

test('间隔复习：旧库档案不参与；due 清单写盘供 live 使用', () => {
  const { db, done } = fresh()
  try {
    const t = now()
    const a = addMemory(db, { kind: 'fact', text: '普通事实记忆', importance: 3 })
    const b = addMemory(db, { kind: 'event', text: '旧库迁入的流水日志', importance: 3, source: 'mnemon-legacy' })
    db.prepare('update memories set next_review_at=? where id in (?,?)').run(t - 1000, a.id, b.id)
    const rep = tick(db)
    assert.deepEqual(rep.due.map(x => x.id), [a.id])
  } finally { done() }
})

test('图关系：同轮共现建 co 边；related 取邻居；检索沿边扩展并带 via/edge', async () => {
  const { db, done } = fresh()
  try {
    const rep = learn(db, { uid: 'co:1', ts: now(), user_text: '以后回答先给结论再解释。还有我最讨厌香菜。', assistant_text: '' })
    const ids = rep.added.map(x => x.id)
    assert.ok(ids.length >= 2)
    const co = db.prepare("select * from links where type='co'").all()
    assert.equal(co.length, 1, '同一轮的两条记忆连一条共现边')
    assert.deepEqual([co[0].a, co[0].b].sort((x, y) => x - y), ids.slice(0, 2).sort((x, y) => x - y))
    const rel = relatedMemories(db, ids[0])
    assert.ok(rel.some(x => x.mem.id === ids[1] && x.type === 'co'))
    // 手动显式关联：A 与无关的 C 连 explicit 边；搜 A 的独有词时 C 应作为图邻居出现（低分、via=A）
    const c = addMemory(db, { kind: 'fact', text: '完全不相关的冷门条目：蓝色潜艇' })
    linkMemories(db, ids[0], c.id, 'explicit', 1)
    const res = retrieve(db, '先给结论', { limit: 10 })
    const hitC = res.find(x => x.mem.id === c.id)
    assert.ok(hitC, '图邻居被拉进来'); assert.equal(hitC.why.via, ids[0]); assert.equal(hitC.why.edge, 'explicit')
    assert.ok(res[0].mem.id === ids[0], '原始命中仍排第一')
    const noGraph = retrieve(db, '先给结论', { limit: 10, graph: false })
    assert.ok(!noGraph.some(x => x.mem.id === c.id), 'graph:false 不扩散')
  } finally { done() }
})

test('语义检索（本地 bge-small-zh）：同义改写能召回，「咖啡」↔「美式」不再靠字面', async () => {
  const { db, done } = fresh()
  try {
    const { embedMissing, linkSemanticNeighbors } = await import('../mind/embed.mjs')
    const { retrieveSemantic } = await import('../mind/retrieve.mjs')
    addMemory(db, { kind: 'preference', text: '主人喜欢喝不加糖的美式咖啡', importance: 4 })
    addMemory(db, { kind: 'preference', text: '主人爱喝黑咖啡不放糖', importance: 4 })
    addMemory(db, { kind: 'fact', text: '今天把桌宠的显示问题修好了', importance: 3 })
    addMemory(db, { kind: 'rule', text: '以后回答先给结论再解释', importance: 5 })
    addMemory(db, { kind: 'preference', text: '主人喜欢在雨天听爵士乐', importance: 3 })
    const e = await embedMissing(db)
    assert.equal(e.embedded, 5); assert.equal(e.total, 5)
    const links = linkSemanticNeighbors(db, { minScore: 0.6, topK: 3 })
    assert.ok(links >= 1, '相近语义（美式↔黑咖啡）之间应建 semantic 边')
    const r1 = await retrieveSemantic(db, '咖啡', { limit: 3 })
    assert.ok(r1.length >= 1); assert.ok(r1.slice(0, 2).every(x => /咖啡/.test(x.mem.text)))
    const r2 = await retrieveSemantic(db, '美式', { limit: 3 })
    assert.match(r2[0].mem.text, /美式咖啡/)
    const r3 = await retrieveSemantic(db, '桌宠不说话了', { limit: 3 })
    assert.match(r3[0].mem.text, /桌宠的显示问题/, '口语化改写也能命中')
    const r4 = await retrieveSemantic(db, '先给结论', { limit: 3 })
    assert.match(r4[0].mem.text, /先给结论/)
    const r5 = await retrieveSemantic(db, '爵士', { limit: 3 })
    assert.match(r5[0].mem.text, /爵士乐/)
    // 纯无关查询不应把无关条目顶上来
    const r6 = await retrieveSemantic(db, '量子力学里的薛定谔方程', { limit: 3 })
    assert.ok(!r6.some(x => /爵士乐/.test(x.mem.text)), '无关查询不硬凑')
  } finally { done() }
})

test('脱敏：令牌/密钥写进记忆与情景前先打码', () => {
  const { db, done } = fresh()
  try {
    const a = addMemory(db, { kind: 'fact', text: '面板地址 http://127.0.0.1:6099/webui?token=217ea3acaba7 要保密' })
    assert.ok(!getMemory(db, a.id).text.includes('217ea3acaba7')); assert.match(getMemory(db, a.id).text, /token=<已脱敏>/)
    const b = addMemory(db, { kind: 'fact', text: '语音密钥 brz_TESTEXAMPLEONLY0000000000000000 别外传' })
    assert.ok(!getMemory(db, b.id).text.includes('4RJbQGMM')); assert.match(getMemory(db, b.id).text, /brz_<已脱敏>/)
    const c = addMemory(db, { kind: 'fact', text: 'api_key=sk-TESTEXAMPLE0000000002 和 密码：TESTPASS0000000002' })
    assert.ok(!getMemory(db, c.id).text.includes('sk-TESTEXAMPLE0000000002')); assert.ok(!getMemory(db, c.id).text.includes('TESTPASS0000000002'))
    learn(db, { uid: 'secret:1', ts: now(), user_text: '记住 api_key=sk-TESTEXAMPLE0000000003 别丢', assistant_text: '' })
    const ep = db.prepare('select user_text from episodes where uid=?').get('secret:1')
    assert.ok(!ep.user_text.includes('sk-TESTEXAMPLE0000000003'))
  } finally { done() }
})

test('v3.6 预筛：寒暄不调模型，带信号才命中', async () => {
  const { prescreen, stripBoilerplate } = await import('../mind/llm-extract.mjs')
  for (const t of ['你好', '在吗', '谢谢', '嗯嗯', '好的', '']) assert.equal(prescreen(t).hit, false, t + ' 不该命中')
  for (const t of ['以后回答先给结论再解释', '今天好累啊不想动了', '太好了！终于修好了，好耶！', '我叫小林，做前端的', '记住下周三要交周报']) assert.equal(prescreen(t).hit, true, t + ' 应该命中')
  // 桥拼进来的语音提示词尾巴要剥掉，不能因为尾巴长而误判
  const wrapped = '嗯。 （这是语音通话，口播给主人听：用小鲸口吻，一到两句口语、总共不超过40字、句尾带喵；全程用中文）'
  assert.equal(stripBoilerplate(wrapped), '嗯。')
  assert.equal(prescreen(wrapped).hit, false)
})

test('v3.6 批量解析：按序号对齐、缺项为 null、越界忽略', async () => {
  const { parseBatchOutput } = await import('../mind/llm-extract.mjs')
  const raw = JSON.stringify({ items: [
    { i: 0, memories: [{ kind: 'preference', text: '主人喜欢猫', importance: 4 }], emotion: null },
    { i: 2, memories: [], emotion: { label: '开心', valence: 0.7, arousal: 0.8, reason: '测试' } },
    { i: 9, memories: [{ kind: 'fact', text: '越界序号' }], emotion: null },
  ] })
  const out = parseBatchOutput(raw, 4)
  assert.equal(out.length, 4)
  assert.equal(out[0].candidates.length, 1); assert.equal(out[0].emotion, null)
  assert.equal(out[1], null)
  assert.equal(out[2].candidates.length, 0); assert.equal(out[2].emotion.label, '开心')
  assert.equal(out[3], null)
  assert.deepEqual(parseBatchOutput('not json', 3), [null, null, null])
})

test('v3.6 模型情绪：给了就用，明确 null 就不落情绪', () => {
  const { db, done } = fresh()
  try {
    // 模型判定有情绪 → 写 mood
    learn(db, { uid: 'llm-e:1', ts: now(), user_text: '行吧', assistant_text: '' }, { modelEmotion: { label: '低落', valence: -0.5, arousal: 0.3, reason: '测试', ttl_ms: 60e3 } })
    assert.equal(db.prepare('select count(*) n from mood_log').get().n, 1)
    assert.equal(currentMood(db).label, '低落')
    // 模型明确说没情绪 → 不再让词表硬凑（「行吧」词表本来也不会有，换一句带情绪词的）
    const before = db.prepare('select count(*) n from mood_log').get().n
    learn(db, { uid: 'llm-e:2', ts: now() + 1000, user_text: '这个报错真烦人', assistant_text: '' }, { modelEmotion: null })
    assert.equal(db.prepare('select count(*) n from mood_log').get().n, before, '模型说 null 就不落')
    // 旧格式（没给该字段）→ 退回词表
    learn(db, { uid: 'llm-e:3', ts: now() + 2000, user_text: '这个报错真烦人', assistant_text: '' })
    assert.equal(db.prepare('select count(*) n from mood_log').get().n, before + 1, '没给字段退回词表')
  } finally { done() }
})

test('v3.7 认知层：schema 归纳 / 反思 / 意向过期降级 / 会话摘要', async () => {
  const { db, done } = fresh()
  try {
    const cog = await import('../mind/cognition.mjs')
    // 同一主题 3 条规矩 → 归纳出 schema
    for (const t of ['主人要求记忆不依赖外部服务', '主人要求记忆系统单库可备份', '主人要求记忆系统界面可编辑']) addMemory(db, { kind: 'rule', text: t, importance: 4, source: 'learning' })
    const sc = await cog.induceSchemas(db, { llm: false })
    assert.ok(sc.length >= 1, '应归纳出至少一条 schema')
    assert.ok(db.prepare("select count(*) n from schemas where status='active'").get().n >= 1)
    // 意向过期：due_at 已过 → 降级成 event 且带「已过期意向」前缀
    const it = addMemory(db, { kind: 'intention', text: '下周三要交周报', importance: 4, due_at: now() - DAY })
    const ex = cog.expireIntentions(db, { t: now() })
    assert.equal(ex.length, 1)
    const after = getMemory(db, it.id)
    assert.equal(after.kind, 'event'); assert.match(after.text, /已过期意向/)
    // 反思产出
    const rf = await cog.reflect(db)
    assert.ok(rf.length >= 1)
    // 会话摘要：同一 session 两轮 → 生成一条 summary，重复调用是更新
    addEpisode(db, { uid: 's1:1', ts: now() - 3600e3, session_id: 'sess-A', user_text: '我喜欢吃草莓', assistant_text: '好的' })
    addEpisode(db, { uid: 's1:2', ts: now(), session_id: 'sess-A', user_text: '草莓要洗了再吃', assistant_text: '嗯' })
    const s1 = await cog.summarizeSession(db, 'sess-A')
    assert.ok(s1 && /2 轮/.test(s1.text))
    const s2 = await cog.summarizeSession(db, 'sess-A')
    assert.equal(s2.updated, true)
    assert.equal(db.prepare('select count(*) n from summaries').get().n, 1)
  } finally { done() }
})

test('v3.7 工作/编码记忆：从工具调用日志提取事实/经验/diff 链', async () => {
  const { db, done } = fresh()
  const { mkdirSync, writeFileSync } = await import('node:fs')
  const { zstdCompressSync } = await import('node:zlib')
  const work = await import('../mind/work.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'soul-work-'))
  try {
    const sdir = join(dir, 'sessions', '--ws--', 'session-test-1'); mkdirSync(sdir, { recursive: true })
    const lines = [
      { type: 'tool/call', seq: 1, time: now() - 5000, data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: 'E:\\proj\\a.js' }) } },
      { type: 'tool/result', seq: 2, time: now() - 4900, data: { turn: 1, step: 1, toolCallId: 'c1', message: { role: 'tool', content: [{ type: 'text', text: 'ok' }] } } },
      { type: 'tool/call', seq: 3, time: now() - 4000, data: { turn: 1, step: 2, callId: 'c2', name: 'edit', arguments: JSON.stringify({ file_path: 'E:\\proj\\a.js', old_string: 'const x = 1', new_string: 'const x = 2' }) } },
      { type: 'tool/result', seq: 4, time: now() - 3900, data: { turn: 1, step: 2, toolCallId: 'c2', message: { role: 'tool', content: [{ type: 'text', text: 'done' }] } } },
    ]
    writeFileSync(join(sdir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(lines.map(l => JSON.stringify(l)).join('\n'), 'utf8')))
    const rep = work.ingestWork(db, { sessionsDir: join(dir, 'sessions') })
    assert.equal(rep.facts, 1); assert.equal(rep.diffs, 1)
    const chain = work.fileChain(db, 'a.js')
    assert.equal(chain.length, 1); assert.equal(chain[0].old_text, 'const x = 1'); assert.equal(chain[0].new_text, 'const x = 2')
    const found = work.searchWork(db, 'a.js')
    assert.equal(found.facts.length, 1); assert.equal(found.diffs.length, 1)
    // 第二次运行：状态已记录 → 不重复写
    const rep2 = work.ingestWork(db, { sessionsDir: join(dir, 'sessions') })
    assert.equal(rep2.facts, 0); assert.equal(rep2.diffs, 0)
  } finally { done(); try { rmSync(dir, { recursive: true, force: true }) } catch {} }
})

test('v3.7 重排：交叉编码器能区分相关与无关（模型存在时）', async () => {
  const { rerankAvailable, rerankScores } = await import('../mind/rerank.mjs')
  if (!rerankAvailable()) return   // 模型没装则跳过（不阻塞其它测试）
  const s = await rerankScores('主人喜欢什么水果', ['主人最喜欢吃草莓。', '今天天气很好适合散步。', '主人的手机是 iPhone X。'])
  assert.ok(s[0] > 0.5 && s[0] > s[1] && s[0] > s[2], '相关项应显著高于无关项: ' + JSON.stringify(s))
})

test('v3.9 引用回声过滤：引用块/复述助手/粘贴长文不记成新事实', async () => {
  const { echoReason, looksLikeQuote, containment } = await import('../mind/extract.mjs')
  const quoteTurn = '> 没有 embedding，同义泛化弱：检索是字面 FTS + 打分。\n> 情绪不会自己从对话里长出来，只能控制台/CLI/助手主动写。\n> links 表建了但检索没用图关系'
  assert.equal(looksLikeQuote(quoteTurn), true)
  assert.equal(echoReason('当前检索依赖字面FTS，缺乏embedding导致同义泛化弱', { userText: quoteTurn }), '引用块复述')
  // 正常自述 / 规矩 不被误伤
  assert.equal(echoReason('主人住在某省某市示例区', { userText: '我住在某省某市示例区', assistantCorpus: '好的，记下了' }), null)
  assert.equal(echoReason('主人要求回答先给结论再解释', { userText: '以后回答先给结论再解释', assistantCorpus: '好的喵' }), null)
  // 复述助手原话
  assert.equal(echoReason('建议把嵌入模型换成 bge-base-zh-v1.5 并重建语义边', { userText: '你刚才说的那个', assistantCorpus: '建议把嵌入模型换成 bge-base-zh-v1.5 并重建语义边' }), '复述助手原话')
  // learn 端到端：引用块那轮不落新记忆
  const { db, done } = fresh()
  try {
    const rep = learn(db, { uid: 'echo:1', ts: now(), session_id: 's-echo', user_text: quoteTurn, assistant_text: '' }, { modelCandidates: [{ kind: 'insight', text: '当前检索依赖字面FTS，缺乏embedding导致同义泛化弱', importance: 4, confidence: 0.9 }] })
    assert.equal(rep.added.length, 0, '引用块内容不该被记成新记忆')
    assert.ok(rep.skipped.some(s => /引用回声/.test(s.reason)))
  } finally { done() }
})

test('v3.9 工作记忆经验语义化：带示例任务/文件/工具链，且不把路由片段当文件', async () => {
  const { db, done } = fresh()
  try {
    const work = await import('../mind/work.mjs')
    // 用真实会话日志里的一小段：直接检查 ensureWorkTables 新列存在 + 经验结构字段
    work.ensureWorkTables(db)
    const cols = db.prepare('PRAGMA table_info(work_experiences)').all().map(c => c.name)
    for (const c of ['example_task', 'files', 'tools', 'last_used']) assert.ok(cols.includes(c), '缺列 ' + c)
  } finally { done() }
})

test('v4.0 语义 schema 归纳：意思相近但字面不重叠的记忆也能归为一簇（平均连接层次聚类）', async () => {
  const { averageLinkCluster } = await import('../mind/cognition.mjs')
  // 合成向量：A/B 意思近（高余弦），C 与它们远
  const mk = (v) => new Float32Array(v)
  const docs = [
    { id: 1, text: 'A', v: mk([0.9, 0.4, 0.1]) }, { id: 2, text: 'B', v: mk([0.8, 0.5, 0.2]) }, { id: 3, text: 'C', v: mk([0.7, 0.6, 0.2]) },
    { id: 4, text: 'D', v: mk([0.1, 0.2, 0.95]) }, { id: 5, text: 'E', v: mk([0.2, 0.1, 0.9]) },
  ]
  // 归一化后再算余弦
  const norm = d => { const v = d.v; let s = 0; for (let i = 0; i < v.length; i++) s += v[i] * v[i]; const n = Math.sqrt(s) || 1; return { ...d, v: new Float32Array(Array.from(v).map(x => x / n)) } }
  const cl = averageLinkCluster(docs.map(norm), 0.8).map(c => c.map(d => d.id).sort((a, b) => a - b))
  assert.ok(cl.some(c => c.join(',') === '1,2,3'), 'A/B/C 应聚成一簇: ' + JSON.stringify(cl))
  assert.ok(cl.some(c => c.join(',') === '4,5'), 'D/E 应聚成一簇: ' + JSON.stringify(cl))
  assert.equal(cl.length, 2)
  // 阈值调高 → 更细的簇
  const fine = averageLinkCluster(docs.map(norm), 0.99).map(c => c.map(d => d.id).sort((a, b) => a - b))
  assert.equal(fine.length, 5, '阈值极高时每个点各自成簇')
})

test('v4.0 语义 schema 归纳：真实模型下「先给结论」与「讨厌铺垫」字面不重叠也归到一起，并带命名', async () => {
  const { db, done } = fresh()
  try {
    const cog = await import('../mind/cognition.mjs')
    let embOk = false
    try { const { embedMissing } = await import('../mind/embed.mjs'); await embedMissing(db); embOk = db.prepare('select count(*) n from embeddings').get().n > 0 } catch {}
    if (!embOk) return   // 模型不可用则跳过
    for (const t of ['主人要求回答先给结论再解释', '主人讨厌先讲一堆铺垫最后才说重点', '主人希望回复开门见山别绕弯子', '主人不想听铺垫，想先知道答案']) addMemory(db, { kind: 'preference', text: t, importance: 4, source: 'learning' })
    await embedMissing(db)
    const sc = await cog.induceSchemas(db, { llm: false, threshold: 0.6 })
    const hit = sc.find(s => s.evidence.length >= 3)
    assert.ok(hit, '应至少有一簇 ≥3 条: ' + JSON.stringify(sc.map(s => ({ n: s.name, ev: s.evidence }))))
    // 这几条字面二元组重叠很少，但语义簇应把「先给结论」与「讨厌铺垫」放同一簇
    const ev = new Set(hit.evidence)
    assert.ok(ev.size >= 3)
  } finally { done() }
})


