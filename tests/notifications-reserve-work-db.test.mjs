// BABA-NOTIFICATION-08-C reserve allocation work notifications on a throwaway local PostgreSQL:
// notification foundation + Web Push + 04A scopes + device preferences, the real reserve v2
// generate/confirm RPCs (ledger rent/reserve fixture), then the 08-C migration. No production DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { U } from './helpers/notification-fixture.mjs';
import { startPushCluster, rpc } from './helpers/push-native-pg.mjs';
import { fixtureSql as ledgerFixtureSql, migrationFiles, readMigration } from './helpers/ledger-rent-a-native-fixture.mjs';

const TYPE = 'ledger.reserve_allocation_pending';
const MIGRATION = readMigration('20261219094044_ledger_reserve_work_notifications.sql');
const DEVICE_PREFS = readMigration('20261218101720_notification_push_device_preferences.sql');
// Ledger tables, rows, guards from the rent/reserve fixture; roles and users come from the notification fixture.
const ledgerTables = ledgerFixtureSql.slice(ledgerFixtureSql.indexOf('create table ledger_categories'));
const session = 1790000000;
const expires = () => new Date(Date.now() + 86400000).toISOString();
const key = 'B' + 'A'.repeat(86);
const auth = 'C'.repeat(22);
const endpoint = id => 'https://fcm.googleapis.com/fcm/send/' + id;
const device = (id, generation) => [id.padEnd(43, '_'), generation, (id + generation).padEnd(22, '_'), 1000];

test('08-C reserve allocation work notifications', { timeout: 180000 }, async t => {
  const cluster = await startPushCluster('pg-reserve-work', { with04A: true });
  const { admin } = cluster;
  try {
    await admin.query(DEVICE_PREFS);
    await admin.query(ledgerTables);
    for (const file of migrationFiles) await admin.query(readMigration(file));
    const before = (await admin.query('select * from notification_private.policies order by type_code')).rows;
    const scopesBefore = (await admin.query('select * from notification_private.push_scopes order by code')).rows;
    // Work that already exists before install: plan #2 with a pending allocation of the current month.
    const month = (await admin.query("select date_trunc('month',((now() at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours'))::date::text m")).rows[0].m;
    await admin.query(`insert into ledger_reserve_plans(id,name,target_amount,is_active,fund_account_id,recurring_monthly_amount,recurring_day,recurring_start_month)
      values (2,'시설 보수 준비금',100000000,true,2,5000000,1,'2026-01-01'),(3,'장비 교체 준비금',100000000,true,2,7000000,1,'2026-01-01'),
             (4,'세금 준비금',100000000,true,2,3000000,1,'2026-01-01')`);
    await admin.query(`insert into ledger_reserve_scheduled_allocations(reserve_plan_id,scheduled_month,scheduled_date,planned_amount,rule_snapshot)
      values (2,$1,$1,5000000,'{}')`, [month]);
    const preexisting = Number((await admin.query('select id from ledger_reserve_scheduled_allocations where reserve_plan_id=2')).rows[0].id);

    await admin.query(MIGRATION);
    const api = await cluster.connect();
    const sync = id => rpc(api, 'ledger_reserve_work_sync_v1', [id]);
    const candidates = async () => (await rpc(api, 'ledger_reserve_work_candidates_v1', [20])).items.map(Number);
    const events = async () => (await admin.query(`select n.id::int,n.subject_id,n.status,n.dedupe_key,n.title_ko,n.href,n.occurred_at,
      n.resolution_reason,(select array_agg(r.user_id::int order by r.user_id) from notification_private.recipients r where r.notification_id=n.id) users
      from notification_private.notifications n where n.type_code=$1 order by n.id`, [TYPE])).rows;
    const policy = async (enabled, pushEnabled, rules = { groups: [{ roles: ['owner', 'master'], parts: [] }], userIds: [] }) => {
      const { revision } = (await admin.query('select revision from notification_private.policies where type_code=$1', [TYPE])).rows[0];
      const result = await rpc(api, 'notification_policy_update_v1', [U.owner, TYPE, revision, JSON.stringify({ enabled, inAppEnabled: true, pushEnabled, rules })]);
      assert.equal(result.status, 'ok', JSON.stringify(result));
    };
    // Test clock: pretend the latest policy change happened `minutes` ago (outside the 2-minute margin).
    // policy_audit is append-only in the product; only this test lifts the guard to move its clock.
    const ageAudit = async (sql, params) => {
      await admin.query('alter table notification_private.policy_audit disable trigger user');
      try { await admin.query(sql, params); } finally { await admin.query('alter table notification_private.policy_audit enable trigger user'); }
    };
    const agePolicy = minutes => ageAudit(`update notification_private.policy_audit set changed_at=changed_at-make_interval(mins=>$2)
      where type_code=$1`, [TYPE, minutes]);
    const generate = () => rpc(api, 'ledger_generate_reserve_schedule_v2', [month, false, U.owner]);
    const allocation = async plan => Number((await admin.query(`select id from ledger_reserve_scheduled_allocations
      where reserve_plan_id=$1 and scheduled_month=$2 and status<>'superseded'`, [plan, month])).rows[0].id);

    await t.test('install: type OFF, LEDGER area, existing six-type policies and scopes untouched', async () => {
      const row = (await admin.query(`select t.domain,t.access_roles,p.enabled,p.in_app_enabled,p.push_enabled,a.area_code,a.requires_occurred_at
        from notification_private.types t join notification_private.policies p on p.type_code=t.code
        join notification_private.type_push_areas a on a.type_code=t.code where t.code=$1`, [TYPE])).rows[0];
      assert.deepEqual(row, { domain: 'ledger', access_roles: ['owner', 'master'], enabled: false, in_app_enabled: true,
        push_enabled: false, area_code: 'LEDGER', requires_occurred_at: true });
      assert.deepEqual((await admin.query('select * from notification_private.policies where type_code<>$1 order by type_code', [TYPE])).rows, before);
      assert.deepEqual((await admin.query('select * from notification_private.push_scopes order by code')).rows, scopesBefore);
      assert.deepEqual(await candidates(), [], 'OFF: nothing is discovered');
      assert.equal((await sync(preexisting)).status, 'disabled');
      assert.deepEqual(await events(), []);
    });

    await t.test('existing and OFF-period work is never sent after the type is turned ON', async () => {
      assert.deepEqual((await admin.query('select allocation_id::int id,state from notification_private.reserve_work_occurrences')).rows,
        [{ id: preexisting, state: 'disabled' }], 'stamped at install');
      // Work that appears while OFF and is never swept while OFF.
      await admin.query(`insert into ledger_reserve_scheduled_allocations(reserve_plan_id,scheduled_month,scheduled_date,planned_amount,rule_snapshot)
        values (3,($1::date-interval '1 month')::date,($1::date-interval '1 month')::date,7000000,'{}')`, [month]);
      const offWork = Number((await admin.query(`select id from ledger_reserve_scheduled_allocations where reserve_plan_id=3`)).rows[0].id);
      await policy(true, false);
      assert.deepEqual(await candidates(), [offWork], 'install-time work is not rediscovered');
      assert.equal((await sync(offWork)).status, 'disabled', 'became work before the type was ON');
      assert.equal((await sync(preexisting)).status, 'disabled');
      await agePolicy(10);
      assert.deepEqual(await candidates(), [], 'recorded once, never retried');
      for (const id of [preexisting, offWork]) assert.equal((await sync(id)).status, 'disabled');
      assert.deepEqual(await events(), []);
      await admin.query(`update ledger_reserve_scheduled_allocations set status='skipped',resolved_at=now() where id=$1`, [offWork]);
    });

    let first;
    await t.test('new work: one notification, owner/master only, idempotent; read != resolved', async () => {
      await policy(true, false, { groups: [{ roles: ['owner', 'master'], parts: [] }], userIds: [U.managerHall, U.leaderBar] });
      await agePolicy(10);
      const generated = await generate();
      assert.equal(generated.status, 'ok');
      first = await allocation(3);
      const found = await candidates();
      assert.ok(found.includes(first) && !found.includes(preexisting), JSON.stringify(found));
      const created = await sync(first);
      assert.equal(created.status, 'created', JSON.stringify(created));
      const [event] = await events();
      assert.equal(event.dedupe_key, `reserve-allocation:${first}`);
      assert.equal(event.href, '/admin/ledger/settings?tab=reserves');
      assert.equal(event.title_ko, '준비금 확정대기');
      assert.deepEqual(event.users, [U.owner, U.master, U.masterNull], 'manager/leader picked by userIds stay outside the ledger ceiling');
      for (let i = 0; i < 3; i++) assert.equal((await sync(first)).status, 'observed');
      assert.ok(!(await candidates()).includes(first), 'not rediscovered');
      assert.equal((await events()).length, 1);
      assert.equal((await rpc(api, 'notification_mark_read_v1', [U.owner, event.id])).status, 'ok');
      assert.equal((await events())[0].status, 'open', 'reading does not resolve the work');
    });

    await t.test('confirm (real v2 RPC) resolves in the same transaction; never recreated', async () => {
      const result = await rpc(api, 'ledger_confirm_reserve_schedule_v2', [first, U.owner]);
      assert.equal(result.status, 'confirmed', JSON.stringify(result));
      const [event] = await events();
      assert.equal(event.status, 'resolved');
      assert.equal(event.resolution_reason, 'reserve_allocation_no_longer_pending');
      assert.equal((await sync(first)).status, 'obsolete');
      assert.equal((await events()).length, 1);
    });

    await t.test('skip, supersede and plan deactivation resolve; recurrence is a new allocation', async () => {
      const second = await allocation(4);
      const plan1 = await allocation(1);
      for (const id of [second, plan1]) assert.equal((await sync(id)).status, 'created');
      // Same statement as ledger_skip_reserve_schedule_v1.
      await admin.query(`update public.ledger_reserve_scheduled_allocations set status='skipped',resolved_by=$2,resolved_at=now(),
        skip_reason='테스트',updated_at=now() where id=$1`, [second, U.owner]);
      await admin.query('update public.ledger_reserve_plans set is_active=false where id=1');
      const byKey = Object.fromEntries((await events()).map(e => [e.subject_id, e.status]));
      assert.equal(byKey[String(second)], 'resolved');
      assert.equal(byKey[String(plan1)], 'resolved', 'plan deactivation closes its pending allocation');
      assert.equal((await sync(plan1)).status, 'obsolete');
      await admin.query('update public.ledger_reserve_plans set is_active=true where id=1');
      assert.equal((await sync(plan1)).status, 'observed', 'reactivation never re-sends the same allocation');
      // Recurrence: a new allocation id is a new occurrence.
      await admin.query(`update public.ledger_reserve_scheduled_allocations set status='superseded',resolved_at=now() where id=$1`, [second]);
      await generate();
      const next = await allocation(4);
      assert.notEqual(next, second);
      assert.equal((await sync(next)).status, 'created');
      await admin.query(`update public.ledger_reserve_scheduled_allocations set status='superseded',resolved_at=now() where id=$1`, [next]);
      assert.equal((await events()).find(e => e.subject_id === String(next)).status, 'resolved');
    });

    await t.test('time passing: an allocation of a month that just began is found by the sweep (in-app only when late)', async () => {
      await admin.query(`insert into ledger_reserve_plans(id,name,target_amount,is_active,fund_account_id) values(5,'월초 준비금',100000000,true,2)`);
      // Created last month for this month; the type has been ON since before this month began.
      await ageAudit(`update notification_private.policy_audit set changed_at=notification_private.reserve_month_due_at($1::date)-interval '2 days'
        where type_code=$2`, [month, TYPE]);
      const { rows: [{ id }] } = await admin.query(`insert into ledger_reserve_scheduled_allocations(reserve_plan_id,scheduled_month,scheduled_date,
        planned_amount,rule_snapshot,created_at) values (5,$1,$1,1000,'{}',notification_private.reserve_month_due_at($1::date)-interval '1 day') returning id`, [month]);
      assert.ok((await candidates()).includes(Number(id)));
      assert.equal((await sync(id)).status, 'created');
      const event = (await events()).find(e => e.subject_id === String(id));
      const due = (await admin.query('select notification_private.reserve_month_due_at($1::date) at', [month])).rows[0].at;
      assert.equal(event.occurred_at.toISOString(), due.toISOString(), 'occurred when the business month began');
      // A future-month allocation is not work yet.
      const { rows: [{ id: future }] } = await admin.query(`insert into ledger_reserve_scheduled_allocations(reserve_plan_id,scheduled_month,scheduled_date,
        planned_amount,rule_snapshot) values (5,($1::date+interval '1 month')::date,($1::date+interval '1 month')::date,1000,'{}') returning id`, [month]);
      assert.ok(!(await candidates()).includes(Number(future)));
      assert.equal((await sync(future)).status, 'obsolete');
      await admin.query('update ledger_reserve_plans set is_active=false where id=5');
    });

    await t.test('push: LEDGER/ALL/type gates, device check, stale or resolved work is never sent', async () => {
      const register = (user, id, url) => rpc(api, 'notification_push_subscribe_v1',
        [user, session, expires(), endpoint(url), key, auth, 'ko', null, ...device(id, 1), 1]);
      assert.equal((await register(U.owner, 'owner', 'owner')).status, 'ok');
      assert.equal((await register(U.managerHall, 'manager', 'manager')).status, 'ok');
      const deliveries = async id => (await admin.query('select user_id::int,status from notification_private.push_deliveries where notification_id=$1 order by user_id', [id])).rows;
      await admin.query(`insert into ledger_reserve_plans(id,name,target_amount,is_active,fund_account_id,recurring_monthly_amount,recurring_day,recurring_start_month)
        values (6,'푸시 준비금',100000000,true,2,2000000,1,'2026-01-01'),(7,'영역 중지 준비금',100000000,true,2,2000000,1,'2026-01-01')`);
      await policy(true, true, { groups: [{ roles: ['owner', 'master'], parts: [] }], userIds: [U.managerHall] });
      await agePolicy(10);
      await admin.query(`update notification_private.push_scopes set push_enabled=false,off_generation=off_generation+1 where code='LEDGER'`);
      await admin.query(`update notification_private.push_scope_audit set changed_at=changed_at-interval '10 minutes'`).catch(() => {});
      await generate();
      const paused = await allocation(7);
      const pausedEvent = await sync(paused);
      assert.equal(pausedEvent.status, 'created');
      assert.deepEqual(await deliveries(pausedEvent.id), [], 'LEDGER area OFF: in-app only');
      await admin.query(`update notification_private.push_scopes set push_enabled=true where code='LEDGER'`);
      const pushed = await sync(await allocation(6));
      assert.equal(pushed.status, 'created');
      assert.deepEqual(await deliveries(pushed.id), [{ user_id: U.owner, status: 'pending' }], 'owner only; manager outside the ceiling');
      const claim = await rpc(api, 'notification_push_claim_v1', [pushed.id, 20, 90]);
      assert.equal(claim.items.length, 1);
      const [item] = claim.items;
      assert.equal(item.checkDevicePreference, true);
      assert.equal((await rpc(api, 'notification_push_device_preference_ready_v1', [item.deliveryId, item.claimToken])).send, true);
      assert.equal((await rpc(api, 'notification_reserve_push_ready_v1', [item.deliveryId, item.claimToken])).send, true);
      // Confirmed between claim and send: the pre-send check refuses.
      assert.equal((await rpc(api, 'ledger_confirm_reserve_schedule_v2', [await allocation(6), U.owner])).status, 'confirmed');
      assert.equal((await rpc(api, 'notification_push_device_preference_ready_v1', [item.deliveryId, item.claimToken])).send, false);
      // Late discovery (month start long ago) never pushes.
      const late = (await events()).find(e => e.title_ko && e.occurred_at < new Date(Date.now() - 3600e3));
      assert.ok(late);
      assert.deepEqual(await deliveries(late.id), []);
      assert.equal((await admin.query(`select notification_private.reserve_push_current($1,$2,$3,$4) ok`,
        [TYPE, late.dedupe_key, late.subject_id, late.occurred_at])).rows[0].ok, false);
    });

    await t.test('lock safety: a held allocation answers busy; a blocked trigger never fails the business write', async () => {
      await admin.query(`insert into ledger_reserve_plans(id,name,target_amount,is_active,fund_account_id,recurring_monthly_amount,recurring_day,recurring_start_month)
        values (8,'잠금 준비금',100000000,true,2,1000000,1,'2026-01-01')`);
      await generate();
      const id = await allocation(8);
      const holder = await cluster.connect(null);
      await holder.query('begin');
      await holder.query('select 1 from ledger_reserve_scheduled_allocations where id=$1 for update', [id]);
      const started = Date.now();
      assert.equal((await sync(id)).status, 'busy');
      assert.ok(Date.now() - started < 3000);
      await holder.query('rollback');
      const created = await sync(id);
      assert.equal(created.status, 'created');
      // Another session holds the notification row: the confirm still commits, the event stays open...
      await holder.query('begin');
      await holder.query('select 1 from notification_private.notifications where id=$1 for update', [created.id]);
      const result = await rpc(api, 'ledger_confirm_reserve_schedule_v2', [id, U.owner]);
      assert.equal(result.status, 'confirmed');
      await holder.query('rollback');
      assert.equal((await events()).find(e => e.id === created.id).status, 'open');
      // ...and the next sweep closes it.
      assert.ok((await candidates()).includes(id));
      assert.equal((await sync(id)).status, 'resolved');
    });

    await t.test('cost: candidates and sync stay index-bounded with 2,000 allocations', async () => {
      await admin.query(`insert into ledger_reserve_plans(id,name,target_amount,is_active,fund_account_id)
        select g,'bulk '||g,1,true,2 from generate_series(100,2099) g`);
      await admin.query(`insert into ledger_reserve_scheduled_allocations(reserve_plan_id,scheduled_month,scheduled_date,planned_amount,status,resolved_at,resolved_by,reserve_entry_id,rule_snapshot)
        select g,'2026-01-01','2026-01-01',1,'skipped',now(),1,null,'{}' from generate_series(100,2099) g`).catch(async () => {
        await admin.query(`insert into ledger_reserve_scheduled_allocations(reserve_plan_id,scheduled_month,scheduled_date,planned_amount,status,resolved_at,resolved_by,skip_reason,rule_snapshot)
          select g,'2026-01-01','2026-01-01',1,'skipped',now(),1,'bulk','{}' from generate_series(100,2099) g`);
      });
      await admin.query('analyze');
      const time = async sql => {
        const plan = (await admin.query(`explain (analyze, format json) ${sql}`)).rows[0]['QUERY PLAN'][0];
        return plan['Execution Time'];
      };
      const candidatesMs = await time('select public.ledger_reserve_work_candidates_v1(20)');
      const syncMs = await time(`select public.ledger_reserve_work_sync_v1(${await allocation(8)})`);
      t.diagnostic(`candidates ${candidatesMs.toFixed(2)} ms, sync ${syncMs.toFixed(2)} ms`);
      assert.ok(candidatesMs < 200 && syncMs < 200);
    });

    await t.test('grants: service_role only', async () => {
      for (const fn of ['ledger_reserve_work_sync_v1(bigint)', 'ledger_reserve_work_candidates_v1(integer)', 'notification_reserve_push_ready_v1(bigint,uuid)']) {
        for (const role of ['anon', 'authenticated']) {
          assert.equal((await admin.query(`select has_function_privilege($1,'public.${fn}','execute') ok`, [role])).rows[0].ok, false, `${role} ${fn}`);
        }
        assert.equal((await admin.query(`select has_function_privilege('service_role','public.${fn}','execute') ok`)).rows[0].ok, true);
      }
      assert.equal((await admin.query(`select has_table_privilege('service_role','notification_private.reserve_work_occurrences','select') ok`)).rows[0].ok, false);
    });
  } finally {
    await cluster.stop();
  }
});
