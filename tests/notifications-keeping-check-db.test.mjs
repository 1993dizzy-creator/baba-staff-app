// BABA-NOTIFICATION-UI-QA-KEEPING-01: the manual confirmation of a BAR keeping notification, through the real triggers,
// sync, list, badge and check functions (isolated PGlite, movable clock, synthetic rows only).
import assert from 'node:assert/strict';
import test from 'node:test';
import { KEEPING, MANAGER, MASTER, OWNER, setClock } from './helpers/daily-work-fixture.mjs';
import { LEDGER, POS } from './helpers/manual-check-fixture.mjs';
import { BAR_LEADER, BAR_STAFF, HALL_LEADER, KEEPING_CHECK_MIGRATION, keepingCheckFixture } from './helpers/keeping-check-fixture.mjs';

const SOON = '2028-06-20';
const statuses = async (s, id) => s.rows('select id::int id,status from notification_private.notifications where type_code = $1 and subject_id = $2 order by id', [KEEPING, String(id)]);
const keepings = s => s.rows('select * from public.bar_keepings order by id');

test('migration: open keeping notifications get their facts and nothing else changes; not applied twice', async () => {
  const s = await keepingCheckFixture({ migrate: false });
  await s.add(1, SOON, 'Rượu · A · 2028-01-01'); await s.add(2, null); await s.add(3, '2028-06-12');
  for (const id of [1, 2, 3]) assert.equal(await s.sync(id), 'created');
  await s.db.exec("update public.bar_keepings set status = 'closed' where id = 3"); await s.sync(3);
  assert.equal((await s.card(OWNER, 1)).checkVersion ?? null, null, 'no confirmation before it');
  assert.equal((await s.rpc('notification_list_v1', OWNER, 'keeping_open', null, 50)).status, 'invalid_input');
  const all = () => s.rows('select to_jsonb(n) - \'detail\' n,detail from notification_private.notifications n order by id');
  const functions = () => s.rows(`select p.oid::regprocedure::text f,md5(p.prosrc) h,p.proacl::text acl,p.prosecdef sd,p.proowner::text o,p.proconfig::text c from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public','notification_private') and p.prokind = 'f' order by 1`);
  const policies = () => s.rows('select * from notification_private.policies order by type_code');
  const [before, fBefore, pBefore] = [await all(), await functions(), await policies()];
  await s.db.exec(KEEPING_CHECK_MIGRATION);
  const after = await all(), fAfter = await functions();
  assert.deepEqual(after.map(r => r.n), before.map(r => r.n)); assert.deepEqual(await policies(), pBefore);
  assert.deepEqual(after.map(r => r.detail), [
    { source: 'keeping', keepingId: 1, expiresAt: SOON, facts: { keepingId: 1, expiresAt: SOON } },
    { source: 'keeping', keepingId: 2, expiresAt: null, facts: after[1].detail.facts }, null], 'a finished one is not touched');
  assert.ok(!('expiresAt' in after[1].detail.facts));
  assert.deepEqual(fAfter.map(({ h, ...r }) => r), fBefore.map(({ h, ...r }) => r), 'no new function, grant, owner or setting');
  assert.deepEqual(fAfter.filter((r, i) => r.h !== fBefore[i].h).map(r => r.f.replace(/\(.*/, '').split('.').at(-1)).sort(),
    ['event_detail', 'is_manual_check_type', 'manual_check_of', 'notification_list_v1', 'notification_manual_check_v1', 'work_sync_one']);
  await assert.rejects(s.db.exec(KEEPING_CHECK_MIGRATION), /baseline mismatch/); await s.db.exec('rollback');
  assert.deepEqual(await functions(), fAfter);
});

test('owner, master and the leader of BAR only; ledger and POS rights stay; nothing about the customer is stored', async () => {
  const s = await keepingCheckFixture();
  for (const id of [1, 2, 3, 4]) { await s.add(id, SOON); await s.sync(id); }
  const target = await s.card(OWNER, 1);
  assert.match(target.checkVersion, /^[0-9a-f]{32}$/);
  assert.equal(target.checkVersion, (await s.card(BAR_LEADER, 1)).checkVersion);
  for (const actor of [BAR_STAFF, HALL_LEADER, MANAGER, 999]) {
    assert.deepEqual(await s.list(actor), [], `${actor} sees none`);
    assert.deepEqual((await s.rpc('notification_list_v1', actor, 'keeping_open', null, 50)).items ?? [], []);
    assert.equal((await s.check(actor, target)).status, 'forbidden', String(actor));
  }
  for (const type of [LEDGER, POS]) assert.equal((await s.check(BAR_LEADER, target, target.checkVersion, type)).status, 'forbidden', type);
  assert.equal((await s.check(OWNER, target, target.checkVersion, LEDGER)).status, 'unsupported_type');
  // A leader who moved away, or was switched off, after receiving it.
  for (const [change, back] of [["part = 'hall'", "part = 'bar'"], ['is_active = false', 'is_active = true'], ['app_login_enabled = false', 'app_login_enabled = true'], ["role = 'staff'", "role = 'leader'"]]) {
    await s.db.exec(`update public.users set ${change} where id = ${BAR_LEADER}`);
    assert.equal((await s.check(BAR_LEADER, target)).status, 'forbidden', change);
    await s.db.exec(`update public.users set ${back} where id = ${BAR_LEADER}`);
  }
  // The policy no longer includes the leader: the right to confirm is gone too.
  const rules = (await s.rows('select rules from notification_private.policies where type_code = $1', [KEEPING]))[0].rules;
  await s.db.query(`update notification_private.policies set rules = '{"groups":[{"roles":["owner","master"],"parts":[]}],"userIds":[]}' where type_code = $1`, [KEEPING]);
  assert.equal((await s.check(BAR_LEADER, target)).status, 'not_found');
  await s.db.query('update notification_private.policies set rules = $2 where type_code = $1', [KEEPING, JSON.stringify(rules)]);
  assert.deepEqual(await s.audit(), [], 'all of that recorded nothing');

  const kept = await keepings(s), marks = await s.rows('select count(*)::int n from notification_private.work_marks');
  for (const [i, actor] of [OWNER, MASTER, BAR_LEADER].entries()) {
    const item = await s.card(actor, i + 1), r = await s.check(actor, item);
    assert.deepEqual([r.status, r.already], ['ok', false]);
  }
  assert.deepEqual((await s.audit()).map(r => [r.subject_id, r.actor, r.facts]), [['1', OWNER], ['2', MASTER], ['3', BAR_LEADER]].map(([id, a]) => [id, a, { keepingId: Number(id), expiresAt: SOON }]));
  assert.deepEqual([await keepings(s), await s.rows('select count(*)::int n from notification_private.work_marks')], [kept, marks], 'the keeping is not changed');
  const stored = JSON.stringify([await s.rows('select * from notification_private.notifications where type_code = $1', [KEEPING]), await s.rows('select * from notification_private.manual_checks')]);
  assert.doesNotMatch(stored, /QA customer|0900000000/);
  await assert.rejects(s.db.exec('update notification_private.manual_checks set actor_name = $$x$$')); await assert.rejects(s.db.exec('delete from notification_private.manual_checks'));
});

test('after a confirmation: list, badge, history and the BAR filter agree; a second click or administrator changes nothing', async () => {
  const s = await keepingCheckFixture();
  for (const id of [1, 2]) { await s.add(id, SOON); await s.sync(id); }
  const before = await s.badge(OWNER), item = await s.card(OWNER, 1);
  const first = await s.check(BAR_LEADER, item);
  assert.equal(first.check.by, 'QA Bar Leader'); assert.ok(first.check.at);
  assert.deepEqual(await s.check(BAR_LEADER, item), { ...first, already: true }); assert.deepEqual(await s.check(OWNER, item), { ...first, already: true });
  assert.equal((await s.audit()).length, 1);
  for (const actor of [OWNER, MASTER, BAR_LEADER]) {
    assert.deepEqual((await s.list(actor)).map(i => i.subjectId), ['2']);
    for (const filter of ['all', 'resolved']) assert.deepEqual((await s.card(actor, 1, filter)).check, first.check, filter);
    assert.deepEqual((await s.list(actor, 'keeping_open')).map(i => [i.subjectId, Boolean(i.check)]), [['2', false], ['1', true]], 'both go on; one is confirmed');
  }
  assert.equal(await s.badge(OWNER), before - 1);
  assert.deepEqual(await statuses(s, 1), [{ id: item.id, status: 'open' }], 'confirmed, not resolved');
});

test('found again, time passing and another product name stay confirmed; another date asks again; extended and due again is new', async () => {
  const s = await keepingCheckFixture();
  await s.add(1, '2028-06-11'); await s.sync(1);
  const item = await s.card(OWNER, 1); await s.check(OWNER, item);
  const confirmed = async () => Boolean((await s.card(OWNER, 1, 'all')).check) && !(await s.card(OWNER, 1));
  for (const day of ['2028-06-10', '2028-06-11', '2028-06-12', '2028-07-30']) {
    await setClock(s.db, `${day}T03:17:00+07:00`);
    await s.rpc('notification_work_candidates_v1', 20, true, null, null);
    assert.ok(!['created', 'recovered'].includes(await s.sync(1)), day); assert.ok(await confirmed(), `${day}: soon to expired by time alone`);
  }
  assert.equal((await statuses(s, 1)).length, 1);
  await setClock(s.db, '2028-06-12T10:00:00+07:00');
  await s.db.exec("update public.bar_keepings set liquor_name = 'QA Rum' where id = 1"); await s.sync(1);
  assert.ok(await confirmed()); assert.match((await s.card(OWNER, 1, 'all')).bodyKo, /^QA Rum · /);

  // Another date, still due: unresolved at once (before the sync), and afterwards with new facts. The same event.
  await s.db.exec("update public.bar_keepings set expires_at = '2028-06-22' where id = 1");
  assert.ok(await s.card(OWNER, 1), 'not taken for confirmed before the sync either');
  const stale = await s.card(OWNER, 1);
  assert.equal((await s.check(OWNER, stale)).status, 'version_conflict', 'the shown date is not the date of the keeping');
  await s.sync(1);
  const again = await s.card(OWNER, 1);
  assert.deepEqual([again.id, again.check ?? null, again.detail.expiresAt], [item.id, null, '2028-06-22']); assert.notEqual(again.checkVersion, item.checkVersion);
  assert.equal((await s.check(OWNER, again, item.checkVersion)).status, 'version_conflict', 'an old screen');
  assert.equal((await s.check(MASTER, again)).already, false);
  assert.deepEqual((await s.audit()).map(r => [r.revision, r.facts.expiresAt]), [[1, '2028-06-11'], [2, '2028-06-22']]);

  // Extended out of the range: resolved. Due again: a new event without the old confirmation.
  await s.db.exec("update public.bar_keepings set expires_at = '2028-09-20' where id = 1"); await s.sync(1);
  assert.deepEqual(await statuses(s, 1), [{ id: item.id, status: 'resolved' }]);
  assert.equal((await s.card(OWNER, 1, 'resolved')).check.by, (await s.audit())[1].name, 'history keeps who and when');
  assert.equal((await s.check(OWNER, again)).status, 'already_resolved');
  await setClock(s.db, '2028-09-10T03:17:00+07:00');
  await s.rpc('notification_work_candidates_v1', 20, true, null, null); assert.equal(await s.sync(1), 'created');
  const next = await s.card(OWNER, 1);
  assert.ok(next.id > item.id && !next.check && next.checkVersion);
  // Another keeping of the same day never inherits.
  await s.check(OWNER, next); await s.add(2, '2028-09-20'); await s.sync(2); assert.ok((await s.card(OWNER, 2)).checkVersion);
});

test('closed and reactivated with the same date is a new event; closed before the click is refused', async () => {
  const s = await keepingCheckFixture();
  await s.add(1, SOON); await s.sync(1);
  const item = await s.card(OWNER, 1);
  await s.db.exec("update public.bar_keepings set status = 'closed' where id = 1");
  assert.equal((await s.check(OWNER, item)).status, 'version_conflict', 'closed, not decided yet');
  await s.sync(1); assert.equal((await s.check(OWNER, item)).status, 'already_resolved');
  await s.db.exec("update public.bar_keepings set status = 'active' where id = 1"); assert.equal(await s.sync(1), 'created');
  const next = await s.card(OWNER, 1);
  assert.equal((await s.check(OWNER, next, item.checkVersion)).status, 'version_conflict');
  assert.equal((await s.check(OWNER, next)).status, 'ok');
  await s.db.exec('delete from public.bar_keepings where id = 1');
  await s.add(2, SOON); await s.sync(2); const gone = await s.card(OWNER, 2); await s.db.exec('delete from public.bar_keepings where id = 2');
  assert.equal((await s.check(OWNER, gone)).status, 'version_conflict', 'the keeping is gone');
});

test('no usable date: listed, never confirmable; a date entered later can be confirmed', async () => {
  const s = await keepingCheckFixture();
  await s.add(1, null); await s.sync(1);
  await s.add(2, 'infinity', 'QA · 2028-06-20'); await s.sync(2);
  for (const id of [1, 2]) {
    const item = await s.card(OWNER, id);
    assert.equal(item.checkVersion ?? null, null);
    const [{ v }] = await s.rows('select notification_private.manual_check_version(id,dedupe_key,body_ko,body_vi,detail) v from notification_private.notifications where id = $1', [item.id]);
    assert.equal((await s.check(OWNER, item, v)).status, 'unsupported_type', 'also with the right version');
  }
  await s.db.exec(`update public.bar_keepings set expires_at = '${SOON}' where id = 1`); await s.sync(1);
  assert.equal((await s.check(OWNER, await s.card(OWNER, 1))).status, 'ok');
  assert.equal((await s.audit()).length, 1);
});
