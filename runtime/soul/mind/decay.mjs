// soul v3 · 记忆代谢：衰减（艾宾浩斯式）、间隔复习调度、巩固、归档（永不物理删除）
import { now, DAY, similarity, rowOut, reviewInterval } from './store.mjs'
import { writeFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const HERE = dirname(fileURLToPath(import.meta.url))

// 记忆强度半衰期：重要度越高、复习越多衰减越慢（天）
export function tauDays(m) {
  return 10 + 6 * (m.importance || 3) + 8 * Math.min(10, m.review_count || 0) + (m.pinned ? 1000 : 0)
}
export function effectiveStrength(m, t = now()) {
  if (m.pinned) return Math.max(m.strength || 1, 2.2)   // 置顶 = 永不衰减（永远 2.2 满格）
  const from = m.decayed_at || m.updated_at || m.created_at || t
  const days = Math.max(0, (t - from) / DAY)
  return Math.max(0.05, Math.min(2.2, (m.strength || 1) * Math.exp(-days / tauDays(m))))
}

// 一次「睡眠整理」：衰减 → 归档弱记忆 → 近重复合并 → 生成今日复习清单
export function tick(db, { t = now(), dry = false, archiveBelow = 0.22 } = {}) {
  const rep = { t, decayed: 0, archived: [], merged: [], due: [], promoted: [] }
  const rows = db.prepare("select * from memories where status='active'").all().map(rowOut)
  for (const m of rows) {
    const eff = effectiveStrength(m, t)
    if (Math.abs(eff - (m.strength || 1)) > 0.005) { rep.decayed++; if (!dry) db.prepare('update memories set strength=?, decayed_at=? where id=?').run(eff, t, m.id) }
    // 归档：只针对低重要度、从未被想起、已经弱到快消失的；高重要度与置顶永不归档，更不删除
    if (eff < archiveBelow && (m.importance || 3) <= 2 && !m.recall_count && !m.review_count && !m.pinned) {
      rep.archived.push({ id: m.id, kind: m.kind, strength: +eff.toFixed(3), text: m.text.slice(0, 60) })
      if (!dry) db.prepare("update memories set status='archived', archived_at=?, updated_at=?, strength=?, decayed_at=? where id=?").run(t, t, eff, t, m.id)
    }
  }
  // 近重复合并：同 kind 下相似度 ≥0.82 的两条，保留更强的那条，弱的标 superseded_by（可追溯）
  const act = dry ? rows : db.prepare("select * from memories where status='active'").all().map(rowOut)
  const MERGEABLE = new Set(['identity', 'rule', 'preference', 'fact', 'decision', 'insight', 'relation', 'skill', 'intention'])
  const byKind = new Map()
  // 只合并「抽象记忆」里的近重复；事件日志(experience)哪怕模板相似也是不同的事，绝不合并
  for (const m of act) { if (!MERGEABLE.has(m.kind)) continue; if (!byKind.has(m.kind)) byKind.set(m.kind, []); byKind.get(m.kind).push(m) }
  for (const [, list] of byKind) {
    const dead = new Set()
    for (let i = 0; i < list.length; i++) {
      if (dead.has(list[i].id)) continue
      for (let j = i + 1; j < list.length; j++) {
        if (dead.has(list[j].id)) continue
        const a = list[i], b = list[j]
        if (similarity(a.text, b.text) >= 0.82) {
          const keep = (a.strength || 0) >= (b.strength || 0) ? a : b
          const drop = keep === a ? b : a
          dead.add(drop.id)
          rep.merged.push({ keep: keep.id, drop: drop.id, sim: +similarity(a.text, b.text).toFixed(3) })
          if (!dry) db.prepare("update memories set status='superseded', superseded_by=?, updated_at=? where id=?").run(keep.id, t, drop.id)
        }
      }
    }
  }
  // 今日复习清单：到了间隔复习时间的活跃记忆，按 重要度×遗忘风险 排序，最多 12 条
  // 旧库迁入的流水（mnemon-legacy）是档案不是要背的功课，不进复习清单
  const dueRows = db.prepare("select * from memories where status='active' and source != 'mnemon-legacy' and next_review_at is not null and next_review_at <= ?").all(t).map(rowOut)
  dueRows.sort((x, y) => (y.importance * (1.3 - effectiveStrength(y, t))) - (x.importance * (1.3 - effectiveStrength(x, t))))
  rep.due = dueRows.slice(0, 12).map(m => ({ id: m.id, kind: m.kind, text: m.text, importance: m.importance, review_count: m.review_count || 0 }))
  // 间隔复习真正跑起来：到期条目被排进今天的复习清单 → 视为一次「提取练习」：强度 +0.15，下次间隔按 1/3/7/15… 天扩张。
  // 同时把这次到期清单落盘到 due.json，live.mjs 读它写进「今日该复习的」（tick 之后再查库已是新时间，查不到）。
  if (!dry) {
    const reviewed = []
    for (const d of rep.due) { const r = markReviewed(db, d.id, t); if (r) reviewed.push({ id: d.id, review_count: r.review_count, strength: +r.strength.toFixed(3), next_review_at: r.next_review_at }) }
    rep.reviewed = reviewed
    try {
      const dueFile = process.env.SOUL_DUE_FILE || join(HERE, 'due.json')
      // 今日清单留一整天：上一次 tick 已复习过的条目继续留在 items 里（同一自然日），live 才看得到「今日该复习的」；
      // 否则复习完 10 分钟后的下一轮 tick 就把清单清空，活页上只闪一下。
      let prev = null; try { prev = JSON.parse(readFileSync(dueFile, 'utf8')) } catch {}
      const today = new Date(t).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })
      const items = []; const seen = new Set()
      if (prev && prev.date === today) for (const it of prev.items || []) { if (!seen.has(it.id)) { seen.add(it.id); items.push(it) } }
      for (const d of rep.due) { if (!seen.has(d.id)) { seen.add(d.id); items.push(d) } }
      const alive = items.filter(it => { const m = db.prepare('select status from memories where id=?').get(it.id); return m && m.status === 'active' })
      writeFileSync(dueFile, JSON.stringify({ at: t, date: today, items: alive, reviewed }, null, 2))
    } catch {}
  }
  return rep
}

// 回忆强化：被检索命中并实际使用 → 记一次「提取练习」，间隔拉长，久用成习惯的会升格重要度
export function reinforceOnRecall(db, id, t = now()) {
  const m = db.prepare('select * from memories where id=?').get(id)
  if (!m) return null
  const cnt = (m.recall_count || 0) + 1
  let imp = m.importance
  let promoted = false
  if (cnt % 5 === 0 && imp < 4) { imp++; promoted = true }
  const strength = Math.min(2.2, effectiveStrength({ ...m, decayed_at: m.decayed_at || m.updated_at }, t) + 0.08)
  const reviewCount = (m.review_count || 0) + 1
  db.prepare('update memories set recall_count=?, last_recalled_at=?, strength=?, decayed_at=?, importance=?, next_review_at=? where id=?')
    .run(cnt, t, strength, t, imp, t + reviewInterval(reviewCount, imp), id)
  return { id, recall_count: cnt, strength, importance: imp, promoted }
}

// 手动复习确认（"我今天又想起/确认了一遍"）
export function markReviewed(db, id, t = now()) {
  const m = db.prepare('select * from memories where id=?').get(id)
  if (!m) return null
  const reviewCount = (m.review_count || 0) + 1
  const strength = Math.min(2.2, effectiveStrength({ ...m, decayed_at: m.decayed_at || m.updated_at }, t) + 0.15)
  db.prepare('update memories set review_count=?, strength=?, decayed_at=?, next_review_at=?, updated_at=? where id=?').run(reviewCount, strength, t, t + reviewInterval(reviewCount, m.importance), t, id)
  return { id, review_count: reviewCount, strength, next_review_at: t + reviewInterval(reviewCount, m.importance) }
}
