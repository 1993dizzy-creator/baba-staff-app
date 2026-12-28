// BABA-NOTIFICATION B: bar.keeping_expiry and system.holiday_unprepared from occurrence to resolution through the
// real triggers, daily scan, candidate and sync functions (isolated PGlite, movable clock, synthetic rows only).
import assert from 'node:assert/strict';
import test from 'node:test';
import { dailyWorkFixture, setClock, turnOn, DAILY_WORK_MIGRATION, KEEPING, HOLIDAY, OWNER, MASTER, MANAGER } from './helpers/daily-work-fixture.mjs';

const NIGHT = '2028-06-10T03:17:00+07:00'; // the existing cron
const at = (date, time = '03:17') => `${date}T${time}:00+07:00`;

async function setup({ on = [KEEPING, HOLIDAY], push = false, now = NIGHT, since = '2028-05-01T12:00:00+07:00' } = {}) {
  const db = await dailyWorkFixture();
  await db.exec("update notification_private.work_runtime set installed_at = '2020-01-01'; insert into public.store_holiday_calendars values (2027,'VN','draft','{\"rows\":[],\"premiumDates\":[]}'),(2028,'VN','draft','{\"rows\":[],\"premiumDates\":[]}'); delete from notification_private.work_marks;");
  await setClock(db, now);
  for (const type of on) await turnOn(db, type, since, push);
  const rows = async (sql, args = []) => (await db.query(sql, args)).rows;
  const rpc = async (fn, ...args) => (await rows(`select public.${fn}(${args.map((_, i) => `$${i + 1}`).join(',')}) r`, args))[0].r;
  const candidates = (limit = 20) => rpc('notification_work_candidates_v1', limit, true, null, null);
  const sync = async (type, id) => (await rpc('notification_work_sync_v1', type, id)).results[0];
  // One cron: rounds of candidates, each decided, as lib/notifications/work.ts does.
  const cron = async () => {
    const out = [], seen = new Set();
    for (let round = 0; round < 3; round += 1) {
      const items = (await candidates()).items.filter(i => !seen.has(i.type + i.subject));
      if (!items.length) break;
      for (const { type, subject } of items) { seen.add(type + subject); if (type === KEEPING || type === HOLIDAY) out.push([subject, (await sync(type, subject)).status]); else await sync(type, subject); }
    }
    return out;
  };
  const events = type => rows(`select id::int, subject_id::int subject, status, body_ko ko, href, dedupe_key key, domain from notification_private.notifications where type_code = $1 order by id`, [type]);
  const add = async (id, expires, extra = {}) => { await db.query(`insert into public.bar_keepings(id,expires_at,status,liquor_name,remaining_percent,created_at) values ($1,$2,$3,$4,$5,'2028-01-01')`,
    [id, expires, extra.status ?? 'active', extra.name ?? 'QA Gin', extra.percent ?? 50]); };
  /** Rows that were there before: no mark, as before the installation or a date that only came nearer. */
  const quiet = async fn => { await db.exec('set session_replication_role = replica'); await fn(); await db.exec('set session_replication_role = origin'); };
  const list = async (user, filter = 'open') => { const r = await rpc('notification_list_v1', user, filter, null, 50); return (r.items ?? []).filter(i => i.typeCode === KEEPING || i.typeCode === HOLIDAY).map(i => i.typeCode); };
  return { db, rows, rpc, candidates, sync, cron, events, add, quiet, list };
}

test('installed OFF; it refuses a second run; the first activation takes over what is already work, once, without push', async () => {
  const s = await setup({ on: [] });
  assert.deepEqual((await s.rows(`select type_code t,enabled,in_app_enabled app,push_enabled push,revision from notification_private.policies where type_code = any($1) order by 1`, [[KEEPING, HOLIDAY]])),
    [KEEPING, HOLIDAY].map(t => ({ t, enabled: false, app: true, push: false, revision: 1 })));
  assert.equal((await s.rows(`select count(*)::int n from notification_private.policies where enabled and type_code = any($1)`, [[KEEPING, HOLIDAY]]))[0].n, 0);
  await s.quiet(() => s.add(1, '2028-06-01'));
  assert.deepEqual((await s.candidates()).items, [], 'OFF: nothing is scanned');
  assert.equal((await s.rows('select count(*)::int n from notification_private.daily_work_scans'))[0].n, 0);
  // While OFF a write path had recorded one as 'disabled'; one was closed again; one has an unhandled mark; one is not due.
  await s.quiet(async () => { await s.add(2, '2028-06-20'); await s.add(3, '2028-06-20'); await s.add(5, '2028-08-20'); });
  assert.equal((await s.sync(KEEPING, 2)).status, 'disabled'); assert.equal((await s.sync(KEEPING, 3)).status, 'disabled');
  await s.db.exec("update public.bar_keepings set status = 'closed' where id = 3"); await s.add(4, '2028-06-21');
  assert.deepEqual((await s.rows('select subject_id::int id from notification_private.work_subjects where type_code = $1 and active and state = $2 order by 1', [KEEPING, 'disabled'])).map(r => r.id), [2, 3]);
  await setClock(s.db, at('2028-06-10', '17:05'));
  await turnOn(s.db, KEEPING, at('2028-06-10', '17:00'), true);
  await s.db.exec(`update notification_private.push_scopes set push_enabled = true`);
  // A write decided between the activation and the first scan is not left out either.
  assert.equal((await s.sync(KEEPING, 1)).status, 'disabled');
  assert.deepEqual((await s.cron()).sort(), [[1, 'created'], [2, 'created'], [3, 'cleared'], [4, 'created']]);
  const taken = await s.rows('select subject_id::int id, status, occurred_at < $2::timestamptz as before from notification_private.notifications where type_code = $1 order by 1', [KEEPING, at('2028-06-10', '16:05')]);
  assert.deepEqual(taken.slice(0, 2), [{ id: 1, status: 'open', before: true }, { id: 2, status: 'open', before: true }], 'the real fact time');
  for (const e of await s.rows('select dedupe_key key, subject_id subject, occurred_at at from notification_private.notifications where type_code = $1 and subject_id <> $2', [KEEPING, '4']))
    assert.equal((await s.rows('select notification_private.work_push_current($1,$2,$3,$4) ok', [KEEPING, e.key, e.subject, e.at]))[0].ok, false, 'never pushed');
  // Nothing twice: the same day, the next day, or after OFF and ON.
  assert.deepEqual(await s.cron(), []); await setClock(s.db, at('2028-06-11')); assert.deepEqual(await s.cron(), []);
  await s.db.query('update notification_private.policies set enabled = false where type_code = $1', [KEEPING]);
  await s.quiet(() => s.add(6, '2028-06-12'));
  await setClock(s.db, at('2028-06-12')); await turnOn(s.db, KEEPING, at('2028-06-12', '03:10')); assert.deepEqual(await s.cron(), [[6, 'disabled']], 'only the first activation');
  assert.equal((await s.events(KEEPING)).length, 3);
  await assert.rejects(s.db.exec(DAILY_WORK_MIGRATION)); await s.db.exec('rollback');
});

test('the 14-day boundary, the daily scan, one event per keeping, expiry without a new event', async () => {
  const s = await setup();
  await s.quiet(async () => { await s.add(1, '2028-06-24'); await s.add(2, '2028-06-25'); await s.add(3, '2028-06-24', { status: 'closed' }); });
  assert.deepEqual(await s.cron(), [[1, 'created']], '14 days left is in, 15 is not, closed is not');
  const [event] = await s.events(KEEPING);
  assert.deepEqual([event.ko, event.href, event.domain], ['QA Gin · 2028-06-24\n키핑 만료일을 확인해 주세요.', '/bar/keeping/1', 'bar']);
  // The same day again: nothing is scanned or handed out, by any number of sweeps.
  await setClock(s.db, at('2028-06-10', '18:00')); await s.add(4, '2028-09-01');
  assert.deepEqual((await s.candidates()).items, []);
  await setClock(s.db, at('2028-06-11', '01:30')); assert.deepEqual((await s.candidates()).items, [], 'the business day has not ended');
  // Next day the second one enters; the day the first one expires nothing new happens to it.
  await setClock(s.db, at('2028-06-11')); assert.deepEqual(await s.cron(), [[2, 'created']]);
  for (const day of ['2028-06-24', '2028-06-25', '2028-07-05']) { await setClock(s.db, at(day)); assert.deepEqual(await s.cron(), [], day); }
  assert.deepEqual((await s.events(KEEPING)).map(e => [e.subject, e.status]), [[1, 'open'], [2, 'open']]);
});

test('changes: inside the range the same event, out of it resolved, again in it a new one; remaining 0 changes nothing', async () => {
  const s = await setup(); await s.add(1, '2028-06-20');
  assert.deepEqual(await s.cron(), [[1, 'created']]);
  await setClock(s.db, at('2028-06-10', '18:00'));
  await s.db.exec(`update public.bar_keepings set expires_at = '2028-06-22', liquor_name = 'QA Rum' where id = 1`);
  assert.equal((await s.sync(KEEPING, 1)).status, 'observed');
  let events = await s.events(KEEPING);
  assert.deepEqual([events.length, events[0].ko.split('\n')[0]], [1, 'QA Rum · 2028-06-22']);
  assert.equal((await s.rows('select count(*)::int n from notification_private.push_deliveries'))[0].n, 0);
  await s.db.exec(`update public.bar_keepings set remaining_percent = 0 where id = 1`);
  assert.deepEqual((await s.candidates()).items, []); assert.equal((await s.sync(KEEPING, 1)).status, 'observed');
  // No usable date: the same open event says so.
  await s.db.exec(`update public.bar_keepings set expires_at = null where id = 1`);
  assert.deepEqual(await s.cron(), [[1, 'observed']]); assert.equal((await s.events(KEEPING))[0].ko.split('\n')[0], 'QA Rum · -');
  await s.db.exec(`update public.bar_keepings set expires_at = 'infinity' where id = 1`);
  assert.deepEqual(await s.cron(), [[1, 'observed']]);
  // Extended, closed, reactivated, deleted.
  await setClock(s.db, at('2028-06-10', '18:05')); await s.db.exec(`update public.bar_keepings set expires_at = '2028-09-10' where id = 1`);
  assert.deepEqual(await s.cron(), [[1, 'resolved']]);
  await setClock(s.db, at('2028-06-10', '18:10')); await s.db.exec(`update public.bar_keepings set expires_at = '2028-06-11' where id = 1`);
  assert.deepEqual(await s.cron(), [[1, 'created']]);
  await setClock(s.db, at('2028-06-10', '18:15')); await s.db.exec(`update public.bar_keepings set status = 'closed' where id = 1`);
  assert.deepEqual(await s.cron(), [[1, 'resolved']]);
  await setClock(s.db, at('2028-06-10', '18:20')); await s.db.exec(`update public.bar_keepings set status = 'active' where id = 1`);
  assert.deepEqual(await s.cron(), [[1, 'created']]);
  await setClock(s.db, at('2028-06-10', '18:25')); await s.db.exec('delete from public.bar_keepings where id = 1');
  assert.deepEqual(await s.cron(), [[1, 'resolved']]);
  events = await s.events(KEEPING);
  assert.deepEqual(events.map(e => e.status), ['resolved', 'resolved', 'resolved']); assert.equal(new Set(events.map(e => e.key)).size, 3);
  // Closed and reactivated between two sweeps: one ended, one new.
  await setClock(s.db, at('2028-06-10', '19:00')); await s.add(2, '2028-06-12'); await s.cron();
  await setClock(s.db, at('2028-06-10', '19:02')); await s.db.exec(`update public.bar_keepings set status = 'closed' where id = 2`);
  await setClock(s.db, at('2028-06-10', '19:03')); await s.db.exec(`update public.bar_keepings set status = 'active' where id = 2`);
  await s.cron(); assert.deepEqual((await s.events(KEEPING)).filter(e => e.subject === 2).map(e => e.status), ['resolved', 'open']);
});

test('a lost mark is repaired by the next daily scan, in both directions', async () => {
  const s = await setup(); await s.add(1, '2028-06-12'); await s.cron();
  await s.quiet(() => s.db.exec(`update public.bar_keepings set status = 'closed' where id = 1`));
  await setClock(s.db, at('2028-06-10', '18:00')); assert.deepEqual(await s.cron(), []);
  await setClock(s.db, at('2028-06-11')); assert.deepEqual(await s.cron(), [[1, 'resolved']]);
  await setClock(s.db, at('2028-06-11', '18:00')); await s.quiet(() => s.db.exec(`update public.bar_keepings set status = 'active' where id = 1`));
  await setClock(s.db, at('2028-06-12')); assert.deepEqual(await s.cron(), [[1, 'created']]);
  // Re-entered while the type was OFF: never notified afterwards.
  await setClock(s.db, at('2028-06-12', '18:00')); await s.db.exec(`update public.bar_keepings set status = 'closed' where id = 1`); await s.cron();
  await s.db.query('update notification_private.policies set enabled = false where type_code = $1', [KEEPING]);
  await s.quiet(() => s.db.exec(`update public.bar_keepings set status = 'active' where id = 1`));
  await turnOn(s.db, KEEPING, at('2028-06-13', '20:00')); await setClock(s.db, at('2028-06-14'));
  assert.deepEqual(await s.cron(), [[1, 'disabled']]);
});

test('turned off before everything was taken over: the next activation is still the first', async () => {
  const s = await setup({ on: [] }); await s.quiet(async () => { for (let i = 1; i <= 7; i += 1) await s.add(i, '2028-06-15'); });
  await turnOn(s.db, KEEPING, NIGHT);
  const first = (await s.candidates()).items; assert.equal(first.length, 5); for (const i of first) assert.equal((await s.sync(KEEPING, i.subject)).status, 'created');
  await s.db.query('update notification_private.policies set enabled = false where type_code = $1', [KEEPING]);
  assert.equal((await s.sync(KEEPING, 6)).status, 'disabled');
  await setClock(s.db, at('2028-06-10', '18:00')); await turnOn(s.db, KEEPING, at('2028-06-10', '17:59'));
  assert.deepEqual((await s.cron()).sort(), [[6, 'created'], [7, 'created']]);
  assert.deepEqual((await s.events(KEEPING)).map(e => e.subject).sort(), [1, 2, 3, 4, 5, 6, 7]);
});

test('a lost change mark: the next daily scan repairs the text of the same event', async () => {
  const s = await setup(); await s.add(1, '2028-06-12'); await s.add(2, '2028-06-13'); await s.cron();
  const before = await s.events(KEEPING);
  await s.quiet(() => s.db.exec("update public.bar_keepings set liquor_name = 'QA Rum', expires_at = '2028-06-20' where id = 1"));
  await setClock(s.db, at('2028-06-11', '01:30')); assert.deepEqual(await s.cron(), [], 'scanned for this business day already');
  await setClock(s.db, at('2028-06-11')); assert.deepEqual(await s.cron(), [[1, 'observed']], 'only the one that differs');
  const after = await s.events(KEEPING);
  assert.equal(after[0].ko.split('\n')[0], 'QA Rum · 2028-06-20'); assert.deepEqual(after.map(e => [e.id, e.key, e.status]), before.map(e => [e.id, e.key, e.status])); assert.equal(after[1].ko, before[1].ko);
  await setClock(s.db, at('2028-06-12')); assert.deepEqual(await s.cron(), []);
});

test('midnight to 03:00: a scan that failed all day and is repeated then takes the missed day, not the next one', async () => {
  const s = await setup(); await s.cron();
  await s.quiet(async () => { await s.add(1, '2028-06-25'); await s.add(2, '2028-06-26'); });
  await s.db.exec('alter table public.bar_keepings rename to bar_keepings_away');
  for (const time of ['03:17', '17:00', '23:59']) { await setClock(s.db, at('2028-06-11', time)); assert.deepEqual(await s.cron(), [], time); }
  await s.db.exec('alter table public.bar_keepings_away rename to bar_keepings');
  // 26 June is 14 days away since midnight, but its business day starts at 03:00.
  await setClock(s.db, at('2028-06-12', '01:30')); assert.deepEqual(await s.cron(), [[1, 'created']]);
  await setClock(s.db, at('2028-06-12', '02:59')); assert.deepEqual(await s.cron(), []);
  await setClock(s.db, at('2028-06-12')); assert.deepEqual(await s.cron(), [[2, 'created']]);
  // Entered by a write at 01:00: decided then, and not again at 03:17.
  await setClock(s.db, at('2028-06-13', '01:00')); await s.add(3, '2028-06-27'); assert.deepEqual(await s.cron(), [[3, 'created']]);
  await setClock(s.db, at('2028-06-13')); assert.deepEqual(await s.cron(), []);
  assert.equal((await s.events(KEEPING)).length, 3);
  // The same for 1 November.
  await setClock(s.db, at('2028-10-31')); await s.cron();
  await s.db.exec('update notification_private.daily_work_scans set scanned_for = scanned_for - 1'); await setClock(s.db, at('2028-11-01', '01:30'));
  assert.deepEqual((await s.cron()).filter(x => x[0] > 2000), []); await setClock(s.db, at('2028-11-01')); assert.deepEqual((await s.cron()).filter(x => x[0] > 2000), [[2029, 'created']]);
});

test('the scan: one failure leaves the other type and the request alone and is repeated; the others keep their places', async t => {
  const s = await setup(); await s.quiet(() => s.add(1, '2028-06-12'));
  await s.db.exec(`alter table public.bar_keepings rename to bar_keepings_away; delete from public.store_holiday_calendars where year = 2028`);
  await s.db.exec('delete from notification_private.work_marks');
  assert.deepEqual((await s.candidates()).items, [{ type: HOLIDAY, subject: 2028 }]);
  assert.deepEqual((await s.rows('select type_code t from notification_private.daily_work_scans')).map(r => r.t), [HOLIDAY]);
  await s.db.exec('alter table public.bar_keepings_away rename to bar_keepings');
  assert.deepEqual((await s.candidates()).items.map(i => i.type).sort(), [KEEPING, HOLIDAY], 'the next sweep of the same day');
  await t.test('at most 5 of 20 places', async () => {
    await s.quiet(async () => { for (let i = 10; i < 50; i += 1) await s.add(i, '2028-06-12'); });
    await setClock(s.db, at('2028-06-11'));
    await s.db.exec(`insert into public.inventory(id,item_name,quantity) select g,'QA '||g,1 from generate_series(5001,5030) g on conflict do nothing;
      insert into notification_private.work_marks(type_code,subject_id,edge) select 'inventory.low_stock',g,'change' from generate_series(5001,5030) g`);
    const items = (await s.candidates()).items;
    assert.equal(items.length, 20); assert.equal(items.filter(i => i.type === KEEPING || i.type === HOLIDAY).length, 5);
    assert.equal(items.filter(i => i.type === 'inventory.low_stock').length, 15);
    // A write path never gets them and never starts a scan.
    const typed = await s.rpc('notification_work_candidates_v1', 20, false, ['inventory.low_stock'], null);
    assert.ok(typed.items.every(i => i.type === 'inventory.low_stock'));
  });
});

test('holidays: this year, 1 November, New Year, saved empty selection, incomplete, deleted', async () => {
  const s = await setup({ now: at('2028-10-31'), since: '2028-06-01T12:00:00+07:00' });
  assert.deepEqual(await s.cron(), []);
  await setClock(s.db, at('2028-11-01', '01:30')); assert.deepEqual(await s.cron(), [], 'before the business day');
  await setClock(s.db, at('2028-11-01')); assert.deepEqual(await s.cron(), [[2029, 'created']]);
  const [event] = await s.events(HOLIDAY);
  assert.deepEqual([event.ko, event.href], ['2029년 BABA 공휴일이 저장되지 않았습니다.\n점포설정에서 공휴일을 준비해 주세요.', '/admin/settings/store?tab=holidays&year=2029']);
  for (const day of ['2028-11-02', '2028-12-31', '2029-01-01', '2029-03-01']) { await setClock(s.db, at(day)); assert.deepEqual(await s.cron(), [], day); }
  // Incomplete: neither created nor resolved, on any day.
  await s.db.exec(`insert into public.store_holiday_calendars values (2029,'VN','draft',null)`);
  assert.deepEqual(await s.cron(), [[2029, 'unknown']]);
  await setClock(s.db, at('2029-03-04')); await s.cron(); assert.equal((await s.events(HOLIDAY))[0].status, 'open');
  // Saved with every day unselected: prepared.
  await setClock(s.db, at('2029-03-04', '18:00')); await s.db.exec(`update public.store_holiday_calendars set baba_selection = '{"rows":[],"premiumDates":[]}' where year = 2029`);
  assert.deepEqual(await s.cron(), [[2029, 'resolved']]);
  await setClock(s.db, at('2029-03-04', '18:30')); await s.db.exec('delete from public.store_holiday_calendars where year = 2029');
  assert.deepEqual(await s.cron(), [[2029, 'created']], 'missing again');
  // The year ended without them: no longer work. The new year is.
  await setClock(s.db, at('2030-01-01')); assert.deepEqual((await s.cron()).sort(), [[2029, 'resolved'], [2030, 'disabled']].sort().map(x => x[0] === 2030 ? [2030, 'created'] : x));
  // Official days without a BABA selection (the 2026 form) are prepared; another country is unknown.
  await s.db.exec(`insert into public.store_holiday_calendars values (2030,'VN','confirmed','null'); insert into public.store_holidays(calendar_year,holiday_date) values (2030,'2030-01-01')`);
  assert.deepEqual(await s.cron(), [[2030, 'resolved']]);
  await s.db.exec(`update public.store_holiday_calendars set country_code = 'KR' where year = 2030`);
  assert.deepEqual(await s.cron(), [[2030, 'unknown']]); assert.equal((await s.events(HOLIDAY)).filter(e => e.status === 'open').length, 0);
});

test('who sees it: owner, master and the BAR leader now; a wider rule cannot add anyone else', async () => {
  const s = await setup();
  await s.db.exec(`insert into public.users(id,role,part,is_active,app_login_enabled,name,username) values (701,'leader','bar',true,true,'QA BL','qabl'),(702,'leader','kitchen',true,true,'QA KL','qakl'),(703,'staff','bar',true,true,'QA BS','qabs')`);
  await s.db.query('update notification_private.policies set rules = $2 where type_code = $1', [KEEPING, { groups: [{ roles: ['owner', 'master', 'leader'], parts: [] }], userIds: [702, 703] }]);
  await s.db.exec('delete from public.store_holiday_calendars where year = 2028'); await s.add(1, '2028-06-12'); await s.cron();
  assert.deepEqual((await s.list(OWNER)).sort(), [KEEPING, HOLIDAY]); assert.deepEqual((await s.list(MASTER)).sort(), [KEEPING, HOLIDAY]);
  assert.deepEqual(await s.list(701), [KEEPING]);
  for (const user of [702, 703, MANAGER]) assert.deepEqual(await s.list(user), [], String(user));
  // Moved to another part, or demoted: gone at once.
  await s.db.exec("update public.users set part = 'hall' where id = 701"); assert.deepEqual(await s.list(701), []);
  // Nothing about the customer anywhere in the event.
  assert.equal((await s.rows(`select count(*)::int n from notification_private.notifications n where n::text ~ 'QA customer|0900000000'`))[0].n, 0);
});

test('a mark never fails the write it belongs to', async () => {
  const s = await setup(); await s.add(1, '2028-06-12');
  await s.db.exec('alter table notification_private.work_marks rename to away');
  await s.db.exec(`update public.bar_keepings set status = 'closed' where id = 1; insert into public.store_holiday_calendars(year) values (2031); delete from public.store_holiday_calendars where year = 2031`);
  assert.equal((await s.rows('select status from public.bar_keepings where id = 1'))[0].status, 'closed');
});

test('push: allowed for one hour from 03:00 of the day it became work, never after it ended or for an update', async () => {
  const s = await setup({ push: true }); await s.quiet(() => s.add(1, '2028-06-24')); await s.cron();
  const [event] = await s.rows('select dedupe_key key, subject_id subject, occurred_at at from notification_private.notifications where type_code = $1', [KEEPING]);
  assert.equal(new Date(event.at).toISOString(), '2028-06-09T20:00:00.000Z');
  const current = async () => (await s.rows('select notification_private.work_push_current($1,$2,$3,$4) ok', [KEEPING, event.key, event.subject, event.at]))[0].ok;
  assert.equal(await current(), true);
  await s.db.exec("update public.bar_keepings set expires_at = '2028-06-23' where id = 1"); assert.equal((await s.sync(KEEPING, 1)).status, 'observed'); assert.equal(await current(), true);
  await setClock(s.db, at('2028-06-10', '04:00')); assert.equal(await current(), false, 'an hour later');
  await setClock(s.db, at('2028-06-10', '03:20')); await s.db.exec("update public.bar_keepings set status = 'closed' where id = 1"); assert.equal(await current(), false, 'closed, before any sweep');
  const gate = (await s.rows("select pg_get_functiondef('public.notification_push_device_preference_ready_v1(bigint,uuid)'::regprocedure) d"))[0].d;
  assert.match(gate, /'bar\.keeping_expiry', 'system\.holiday_unprepared',[^;]*then\s+return public\.notification_work_push_ready_v1/);
});
