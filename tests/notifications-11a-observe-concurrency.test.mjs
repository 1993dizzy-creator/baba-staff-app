// BABA-NOTIFICATION-11-A-FIX-02 on real PostgreSQL with independent connections (throwaway local cluster, synthetic rows):
// the in-place rewrite of an open POS shortage against a newer or older run, a confirmation, a resolution and a recurrence.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { OWNER, POS, manualCheckFixture } from './helpers/manual-check-fixture.mjs';

const read = file => readFileSync('supabase/migrations/' + file, 'utf8').replaceAll('\r', '');
const RECEIPT = 9612, KEY = `receipt:${RECEIPT}:stock`;

test('observations of an open shortage on real PostgreSQL', { timeout: 100_000 }, async t => {
  const cluster = await startPushCluster('observe-open', { bare: true });
  const { admin } = cluster;
  try {
    await admin.query('create role postgres superuser');
    class Database { exec(sql) { return admin.query(sql); } query(sql, args) { return admin.query(sql, args); } }
    await manualCheckFixture({ Database });
    await admin.query(`alter table pos_sales_receipts add column if not exists inventory_deduction_auto_eligible_at timestamptz,add column if not exists inventory_deduction_shortage_detected_at timestamptz;
      create table if not exists pos_inventory_deduction_receipts(id bigint primary key,receipt_id bigint,status text,applied_at timestamptz);
      update pos_sales_receipts set inventory_deduction_auto_eligible_at=now()-interval '3 days',inventory_deduction_shortage_detected_at=now()-interval '3 days' where id=${RECEIPT};`);
    // The banner snapshot is only extended here, never called: its tables are in notifications-11a-pos-work-banner-db.
    await admin.query('set check_function_bodies = off');
    await admin.query(read('20261221104744_optimize_pos_inventory_work_canceled_candidates.sql'));
    await admin.query(read('20261224150641_pos_inventory_work_confirmed_shortages.sql'));
    t.diagnostic((await admin.query('select version() v')).rows[0].v);

    const [a, b] = [await cluster.connect(), await cluster.connect()];
    const one = async (sql, args) => (await admin.query(sql, args)).rows[0];
    const rpc = async (conn, name, ...args) => (await conn.query(`select public.${name}(${args.map((v, i) => `$${i + 1}${v && typeof v === 'object' && !Array.isArray(v) ? '::jsonb' : ''}`).join(',')}) r`, args)).rows[0].r;
    const pid = async conn => (await conn.query('select pg_backend_pid() p')).rows[0].p;
    const pids = new Map([[a, await pid(a)], [b, await pid(b)]]);
    const waits = async conn => { for (let i = 0; i < 150; i++) { if ((await one('select wait_event_type w from pg_stat_activity where pid=$1', [pids.get(conn)])).w === 'Lock') return; await new Promise(r => setTimeout(r, 10)); } throw new Error('did not wait for the row'); };
    const targets = amount => [{ table: 'BAR9', itemCount: 1 }, { id: 1, part: 'bar', name: 'Gin', unit: 'Chai', shortage: amount }];
    const create = async () => {
      await admin.query("update notification_private.notifications set status='resolved',resolved_at=now(),resolution_reason='qa' where status='open' and type_code=$1", [POS]);
      const r = await rpc(admin, 'notification_upsert_v2', POS, KEY, { titleKo: 'k', titleVi: 'v', bodyKo: '1', bodyVi: '1', subjectType: 'pos_receipt', subjectId: String(RECEIPT), href: '/admin/sales/receipts', inventoryTargets: targets(1) }, new Date().toISOString());
      assert.equal(r.status, 'created'); return r.id;
    };
    const state = async conn => (await conn.query('select public.notification_occurrence_state_v2($1,$2::jsonb,$3,0) r', [POS, JSON.stringify([{ key: KEY, since: null }]), []])).rows[0].r.items[0];
    const observe = (conn, seen, amount) => rpc(conn, 'notification_observe_open_v1', seen.openId, POS, KEY, seen.openObservationCount, { bodyKo: String(amount), bodyVi: String(amount), inventoryTargets: targets(amount) });
    const card = async conn => (await rpc(conn, 'notification_list_v1', OWNER, 'open', null, 30)).items.find(item => item.typeCode === POS);
    const check = (conn, item) => rpc(conn, 'notification_manual_check_v1', OWNER, item.id, POS, item.checkVersion);
    const resolve = (conn, id) => rpc(conn, 'notification_resolve_v1', id, POS, KEY, 'deduction_applied', { receiptId: RECEIPT });
    const row = id => one('select status,body_ko,observation_count,detail->\'facts\' facts,(select count(*)::int from notification_private.manual_checks where notification_id=n.id) checks from notification_private.notifications n where id=$1', [id]);
    const totals = () => one('select (select count(*)::int from notification_private.notifications) events,(select count(*)::int from notification_private.recipients) recipients,(select count(*)::int from notification_private.push_deliveries) pushes');
    /** `first` holds the row in an open transaction, `second` is seen waiting for it, then the first commits. */
    const race = async (first, second) => {
      await a.query('begin'); const one = await first(a); const later = second(b); await waits(b); await a.query('commit');
      return [one.status, (await later).status];
    };

    await t.test('a late older run: after the newer one finished, and waiting behind it', async () => {
      const id = await create(), base = await totals(), older = await state(a), newer = await state(b);
      assert.equal((await observe(b, newer, 3)).status, 'observed');
      assert.equal((await observe(a, older, 2)).status, 'superseded');
      const seen = await state(a);
      assert.deepEqual(await race(conn => observe(conn, seen, 5), conn => observe(conn, seen, 4)), ['observed', 'superseded']);
      assert.deepEqual([(await row(id)).body_ko, (await row(id)).facts.items, (await row(id)).observation_count], ['5', [[1, 5]], 3]);
      assert.deepEqual(await totals(), base);
    });
    await t.test('20 runs that read the same state: exactly one writes', async () => {
      const id = await create(), pool = [a, b, ...await Promise.all(Array.from({ length: 4 }, () => cluster.connect()))], seen = await state(a);
      const results = await Promise.all(Array.from({ length: 20 }, (_, i) => observe(pool[i % 6], seen, 10 + i)));
      assert.equal(results.filter(r => r.status === 'observed').length, 1);
      assert.equal(results.filter(r => r.status === 'superseded').length, 19);
      const winner = results.findIndex(r => r.status === 'observed');
      assert.deepEqual([(await row(id)).body_ko, (await row(id)).facts.items[0][1], (await row(id)).observation_count], [String(10 + winner), 10 + winner, 2]);
    });
    await t.test('against a confirmation: the confirmed text is never the new one unseen', async () => {
      let id = await create(), seen = await state(a), item = await card(b);
      assert.deepEqual(await race(conn => observe(conn, seen, 2), conn => check(conn, item)), ['observed', 'version_conflict']);
      assert.deepEqual([(await row(id)).checks, (await card(b)).bodyKo], [0, '2']);
      id = await create(); seen = await state(a); item = await card(b);
      assert.deepEqual(await race(conn => check(conn, item), conn => observe(conn, seen, 2)), ['ok', 'observed']);
      assert.deepEqual([(await row(id)).checks, (await card(b)).bodyKo], [1, '2'], 'recorded, but the center shows the changed shortage unresolved');
      assert.equal((await check(b, await card(b))).status, 'ok');
      assert.equal(await card(b), undefined);
    });
    await t.test('against the automatic resolution: never reopened, never a second event', async () => {
      let id = await create(), seen = await state(a), base = await totals();
      assert.deepEqual(await race(conn => resolve(conn, id), conn => observe(conn, seen, 2)), ['resolved', 'not_open']);
      assert.deepEqual([(await row(id)).status, (await row(id)).body_ko, await totals()], ['resolved', '1', base]);
      id = await create(); seen = await state(a); base = await totals();
      assert.deepEqual(await race(conn => observe(conn, seen, 2), conn => resolve(conn, id)), ['observed', 'resolved']);
      assert.deepEqual([(await row(id)).status, await totals()], ['resolved', base]);
    });
    await t.test('the same hold seen again stays confirmed; the same amount after a deduction does not', async () => {
      const id = await create();
      assert.equal((await check(a, await card(a))).status, 'ok');
      const banner = async () => (await one(`select pos_inventory_confirmed_shortages_v1(array[${RECEIPT}::bigint]) r`)).r.length;
      await admin.query(`update pos_sales_receipts set inventory_deduction_shortage_detected_at=clock_timestamp() where id=${RECEIPT}`);
      assert.deepEqual([(await state(a)).openRecurred, await banner(), await card(a)], [false, 1, undefined]);
      const stale = await state(a);
      await admin.query(`insert into pos_inventory_deduction_receipts values (1,${RECEIPT},'applied',clock_timestamp())`);
      const base = await totals(), seen = await state(a);
      assert.deepEqual([seen.openRecurred, await banner()], [true, 0]);
      assert.deepEqual(await race(conn => observe(conn, seen, 1), conn => observe(conn, stale, 1)), ['observed', 'superseded']);
      assert.ok((await row(id)).facts.recurredAt);
      const again = await card(a);
      assert.deepEqual([again.id, again.bodyKo, (await state(a)).openRecurred, await totals()], [id, '1', false, base]);
      // Confirmed while a run that saw the recurrence is on its way: that run changes nothing the Owner did not see.
      const late = await state(a);
      assert.equal((await check(b, again)).status, 'ok');
      assert.equal((await observe(a, late, 1)).status, 'observed');
      assert.deepEqual([await card(a), await banner()], [undefined, 1]);
      // Resolved in time, the next hold is an event of its own, as before.
      assert.equal((await resolve(a, id)).status, 'resolved');
      assert.notEqual(await create(), id);
      assert.deepEqual([Boolean(await card(a)), await banner()], [true, 0]);
    });
  } finally { await cluster.stop(); }
});
