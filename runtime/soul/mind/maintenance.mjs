#!/usr/bin/env node
// soul · 数据库维护：每轮 wal_checkpoint(TRUNCATE)，每 7 天 VACUUM 回收空闲页；永不删除记忆。
import { open } from './store.mjs'
const db = open()
const t = Date.now()
let cp = null
try { cp = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() } catch (e) { cp = { error: String(e.message || e).slice(0, 100) } }
// 自愈：清孤儿索引行、修悬空外键（删除记忆后残留的聚合索引/向量/取代指针）
const repaired = {}
try { repaired.orphanFts = db.prepare('delete from memories_fts where rowid not in (select id from memories)').run().changes } catch {}
try { repaired.orphanEfts = db.prepare('delete from episodes_fts where rowid not in (select id from episodes)').run().changes } catch {}
try { repaired.orphanEmb = db.prepare('delete from embeddings where id not in (select id from memories)').run().changes } catch {}
try { repaired.danglingSuperseded = db.prepare('update memories set superseded_by=NULL where superseded_by is not null and superseded_by not in (select id from memories)').run().changes } catch {}
try { repaired.danglingLinks = db.prepare('delete from links where a not in (select id from memories) or b not in (select id from memories)').run().changes } catch {}
// 被取代但「取代者」已经不存在的 → 恢复活跃（旧条不该因为删了替代品而永远失踪）
try { repaired.orphanSupersededRestored = db.prepare("update memories set status='active' where status='superseded' and superseded_by is null").run().changes } catch {}
const last = db.prepare("select v from meta where k='last_vacuum'").get()
const WEEK = 7 * 86400e3
let vacuumed = false
if (!last || t - Number(last.v) > WEEK) {
  try { db.exec('VACUUM'); db.prepare("insert or replace into meta(k,v) values('last_vacuum',?)").run(String(t)); vacuumed = true; try { db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() } catch {} } catch (e) { console.error('vacuum failed: ' + String(e.message || e).slice(0, 120)) }
}
const sizes = { db: 0, wal: 0 }
try { const s = await import('node:fs'); s.statSync(new URL('./soul.db', import.meta.url)) && (sizes.db = s.statSync(new URL('./soul.db', import.meta.url)).size); try { sizes.wal = s.statSync(new URL('./soul.db-wal', import.meta.url)).size } catch {} } catch {}
console.log(JSON.stringify({ ok: true, repaired, checkpoint: cp, vacuumed, lastVacuum: last ? new Date(Number(last.v)).toISOString() : null, bytes: sizes }))
db.close()
