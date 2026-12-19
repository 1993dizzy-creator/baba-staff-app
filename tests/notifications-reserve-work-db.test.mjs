// BABA-NOTIFICATION-08-C reserve allocation work notifications on a throwaway local PostgreSQL:
// notification foundation + Web Push + 04A scopes + device preferences, the real reserve v2
// generate/confirm RPCs (ledger rent/reserve fixture), the 02E legacy reserve RPC retirement
// (both apply orders), then the 08-C migration. No production DB.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { U, payload } from './helpers/notification-fixture.mjs';
import { startPushCluster, rpc } from './helpers/push-native-pg.mjs';
import { fixtureSql as ledgerFixtureSql, migrationFiles, readMigration } from './helpers/ledger-rent-a-native-fixture.mjs';

const TYPE = 'ledger.reserve_allocation_pending';
const MIGRATION = readMigration('20261219094044_ledger_reserve_work_notifications.sql');
const RETIRE = readMigration('20261219093858_legacy_retire_reserve_write_rpcs_v1.sql');
const RETIRE_RESTORE = readFileSync('docs/sql/legacy-cleanup-02e-reserve-rpc-restore.sql', 'utf8');
const DEVICE_PREFS = readMigration('20261218101720_notification_push_device_preferences.sql');
// Ledger tables, rows, guards from the rent/reserve fixture; roles and users come from the notification fixture.
const ledgerTables = ledgerFixtureSql.slice(ledgerFixtureSql.indexOf('create table ledger_categories'));
// Current reserve writers the 02E retirement requires to stay (real definitions, bodies unchecked).
const KEEP = {
  '202608270001_link_reserve_plans_to_fund_accounts.sql': ['ledger_create_reserve_plan_v2', 'ledger_update_reserve_plan_v2', 'ledger_validate_reserve_fund_account_v1'],
  '202608280001_add_reserve_recurring_allocation.sql': ['ledger_set_reserve_recurring_v1', 'ledger_skip_reserve_schedule_v1'],
};
const session = 1790000000;
const expires = () => new Date(Date.now() + 86400000).toISOString();
const key = 'B' + 'A'.repeat(86);
const auth = 'C'.repeat(22);
const endpoint = id => 'https://fcm.googleapis.com/fcm/send/' + id;
const device = (id, generation) => [id.padEnd(43, '_'), generation, (id + generation).padEnd(22, '_'), 1000];
const GATES = ['notification_private.enqueue_push_deliveries()', 'public.notification_push_claim_v1(bigint,integer,integer)',
  'public.notification_push_device_preference_ready_v1(bigint,uuid)'];
const gateDefinitions = async admin => Promise.all(GATES.map(async gate =>
  (await admin.query("select replace(pg_get_functiondef(to_regprocedure($1)),chr(13),'') d", [gate])).rows[0].d));
const LEGACY = ['ledger_confirm_reserve_schedule_v1', 'ledger_create_reserve_entry_v1', 'ledger_create_reserve_plan_v1', 'ledger_update_reserve_plan_v1'];

async function baseline(admin) {
  await admin.query(DEVICE_PREFS);
  await admin.query(ledgerTables);
  for (const file of migrationFiles) await admin.query(readMigration(file));
  await admin.query("do $$ begin if not exists (select 1 from pg_roles where rolname='postgres') then create role postgres; end if; end $$");
  await admin.query('set check_function_bodies = off');
  for (const [file, names] of Object.entries(KEEP)) {
    const sql = readMigration(file);
    for (const name of names) {
      const definition = sql.match(new RegExp('create (?:or replace )?function public\\.' + name + '\\([\\s\\S]*?\\$\\$;', 'i'));
      assert.ok(definition, name);
      await admin.query(definition[0]);
    }
  }
  // The four legacy v1 writers exactly as captured from Production (owner, grants, bodies).
  await admin.query(RETIRE_RESTORE);
  await admin.query('reset check_function_bodies');
}
const legacyCount = async admin => (await admin.query(`select count(*)::int n from pg_proc where pronamespace='public'::regnamespace
  and proname = any($1)`, [LEGACY])).rows[0].n;

test('08-C reserve allocation work notifications', { timeout: 240000 }, async t => {
  const cluster = await startPushCluster('pg-reserve-work', { with04A: true });
  const { admin } = cluster;
  try {
    await baseline(admin);
    const before = (await admin.query('select * from notification_private.policies order by type_code')).rows;
    const scopesBefore = (await admin.query('select * from notification_private.push_scopes order by code')).rows;
    const month = (await admin.query("select date_trunc('month',((now() at time zone 'Asia/Ho_Chi_Minh') - interval '3 hours'))::date::text m")).rows[0].m;
    await admin.query(`insert into ledger_reserve_plans(id,name,target_amount,is_active,fund_account_id,recurring_monthly_amount,recurring_day,recurring_start_month)
      values (2,'시설 보수 준비금',100000000,true,2,5000000,1,'2026-01-01'),(3,'장비 교체 준비금',100000000,true,2,7000000,1,'2026-01-01'),
             (4,'세금 준비금',100000000,true,2,3000000,1,'2026-01-01'),(9,'미래 준비금',100000000,true,2,null,null,null)`);
    // Before install: a due allocation (existing work) and a next-month allocation (future work).
    const { rows: [{ id: preexistingRaw }] } = await admin.query(`insert into ledger_reserve_scheduled_allocations(reserve_plan_id,scheduled_month,scheduled_date,planned_amount,rule_snapshot)
      values (2,$1,$1,5000000,'{}') returning id`, [month]);
    const { rows: [{ id: futureRaw }] } = await admin.query(`insert into ledger_reserve_scheduled_allocations(reserve_plan_id,scheduled_month,scheduled_date,planned_amount,rule_snapshot)
      values (9,($1::date+interval '1 month')::date,($1::date+interval '1 month')::date,1000,'{}') returning id`, [month]);
    const [preexisting, future] = [Number(preexistingRaw), Number(futureRaw)];

    // Filename order: 02E retirement (093858) first, then 08-C (094044).
    assert.equal(await legacyCount(admin), 4);
    await admin.query(RETIRE);
    assert.equal(await legacyCount(admin), 0);
    const gatesBefore = await gateDefinitions(admin);
    await admin.query(MIGRATION);
    const gatesAfter = await gateDefinitions(admin);
    const api = await cluster.connect();
    const sync = id => rpc(api, 'ledger_reserve_work_sync_v1', [id]);
    const candidates = async (limit = 20) => (await rpc(api, 'ledger_reserve_work_candidates_v1', [limit])).items.map(Number);
    const events = async () => (await admin.query(`select n.id::int,n.subject_id,n.status,n.dedupe_key,n.title_ko,n.href,n.occurred_at,
      n.resolution_reason,(select array_agg(r.user_id::int order by r.user_id) from notification_private.recipients r where r.notification_id=n.id) users
      from notification_private.notifications n where n.type_code=$1 order by n.id`, [TYPE])).rows;
    const occurrence = async id => (await admin.query('select state,policy_revision from notification_private.reserve_work_occurrences where allocation_id=$1', [id])).rows[0];
    const policy = async (enabled, pushEnabled, rules = { groups: [{ roles: ['owner', 'master'], parts: [] }], userIds: [] }) => {
      const { revision } = (await admin.query('select revision from notification_private.policies where type_code=$1', [TYPE])).rows[0];
      const result = await rpc(api, 'notification_policy_update_v1', [U.owner, TYPE, revision, JSON.stringify({ enabled, inAppEnabled: true, pushEnabled, rules })]);
      assert.equal(result.status, 'ok', JSON.stringify(result));
    };
    // Test clock only: move the latest policy change of this type back in time.
    const agePolicyBefore = at => admin.query('update notification_private.policies set updated_at=$2 where type_code=$1', [TYPE, at]);
    const generate = () => rpc(api, 'ledger_generate_reserve_schedule_v2', [month, false, U.owner]);
    const allocation = async plan => Number((await admin.query(`select id from ledger_reserve_scheduled_allocations
      where reserve_plan_id=$1 and scheduled_month=$2 and status<>'superseded'`, [plan, month])).rows[0].id);
    let nextPlan = 1000;
    const addDue = async (planned = 1000) => {
      const plan = nextPlan++;
      await admin.query(`insert into ledger_reserve_plans(id,name,target_amount,is_active,fund_account_id) values($1::bigint,'준비금 '||$1::text,100000000,true,2)`, [plan]);
      return Number((await admin.query(`insert into ledger_reserve_scheduled_allocations(reserve_plan_id,scheduled_month,scheduled_date,planned_amount,rule_snapshot)
        values ($1,$2,$2,$3,'{}') returning id`, [plan, month, planned])).rows[0].id);
    };

    await t.test('install: type OFF, LEDGER area, other policies and scopes untouched; only due work stamped', async () => {
      const row = (await admin.query(`select t.domain,t.access_roles,p.enabled,p.in_app_enabled,p.push_enabled,a.area_code,a.requires_occurred_at
        from notification_private.types t join notification_private.policies p on p.type_code=t.code
        join notification_private.type_push_areas a on a.type_code=t.code where t.code=$1`, [TYPE])).rows[0];
      assert.deepEqual(row, { domain: 'ledger', access_roles: ['owner', 'master'], enabled: false, in_app_enabled: true,
        push_enabled: false, area_code: 'LEDGER', requires_occurred_at: true });
      assert.deepEqual((await admin.query('select * from notification_private.policies where type_code<>$1 order by type_code', [TYPE])).rows, before);
      assert.deepEqual((await admin.query('select * from notification_private.push_scopes order by code')).rows, scopesBefore);
      assert.deepEqual((await admin.query('select allocation_id::int id,state from notification_private.reserve_work_occurrences')).rows,
        [{ id: preexisting, state: 'disabled' }], 'existing due work stamped; the next-month allocation is not');
      assert.deepEqual(await candidates(), [], 'OFF: nothing is discovered');
      assert.equal((await sync(future)).status, 'obsolete', 'future month is not work yet');
      assert.deepEqual(await events(), []);
    });

    await t.test('OFF-period work is never sent after the type is turned ON', async () => {
      // Became due while OFF and never swept while OFF.
      const offWork = Number((await admin.query(`insert into ledger_reserve_scheduled_allocations(reserve_plan_id,scheduled_month,scheduled_date,planned_amount,rule_snapshot)
        values (3,($1::date-interval '1 month')::date,($1::date-interval '1 month')::date,7000000,'{}') returning id`, [month])).rows[0].id);
      await policy(true, false);
      assert.deepEqual(await candidates(), [offWork], 'install-time work is not rediscovered');
      assert.equal((await sync(offWork)).status, 'disabled', 'became work before the type was ON');
      assert.equal((await sync(preexisting)).status, 'disabled');
      assert.deepEqual(await candidates(), [], 'decided once, never retried');
      assert.deepEqual(await events(), []);
      await admin.query(`update ledger_reserve_scheduled_allocations set status='skipped',resolved_at=now() where id=$1`, [offWork]);
    });

    let first;
    await t.test('work right after turning ON is created (no margin loss); owner/master only; idempotent; read != resolved', async () => {
      // No clock adjustment: the type was turned ON a moment ago.
      await policy(true, false, { groups: [{ roles: ['owner', 'master'], parts: [] }], userIds: [U.managerHall, U.leaderBar] });
      const generated = await generate();
      assert.equal(generated.status, 'ok');
      first = await allocation(3);
      assert.ok((await candidates()).includes(first));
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
      await admin.query(`update public.ledger_reserve_scheduled_allocations set status='superseded',resolved_at=now() where id=$1`, [second]);
      await generate();
      const next = await allocation(4);
      assert.notEqual(next, second);
      assert.equal((await sync(next)).status, 'created');
      await admin.query(`update public.ledger_reserve_scheduled_allocations set status='superseded',resolved_at=now() where id=$1`, [next]);
      assert.equal((await events()).find(e => e.subject_id === String(next)).status, 'resolved');
    });

    await t.test('future allocation present at install notifies when its business month begins', async () => {
      // Type ON since before this month began; the next-month allocation reaches its month.
      await agePolicyBefore((await admin.query(`select notification_private.reserve_month_due_at($1::date)-interval '2 days' t`, [month])).rows[0].t);
      await admin.query(`update ledger_reserve_scheduled_allocations set scheduled_month=$2,scheduled_date=$2,
        created_at=notification_private.reserve_month_due_at($2::date)-interval '20 days' where id=$1`, [future, month]);
      assert.ok((await candidates()).includes(future));
      assert.equal((await sync(future)).status, 'created');
      const event = (await events()).find(e => e.subject_id === String(future));
      const due = (await admin.query('select notification_private.reserve_month_due_at($1::date) t', [month])).rows[0].t;
      assert.equal(event.occurred_at.toISOString(), due.toISOString(), 'occurred when the business month began');
      await admin.query('update ledger_reserve_plans set is_active=false where id=9');
    });

    await t.test('transient failures leave no decision and are retried by the next sweep', async () => {
      const id = await addDue();
      // A failure inside the creation rolls back: no occurrence row.
      await admin.query(`create function pg_temp_fail() returns trigger language plpgsql as $$ begin raise exception 'synthetic'; end $$`);
      await admin.query('create trigger reserve_test_fail before insert on notification_private.notifications for each row execute function pg_temp_fail()');
      await assert.rejects(sync(id), /synthetic/);
      await admin.query('drop trigger reserve_test_fail on notification_private.notifications');
      assert.equal(await occurrence(id), undefined);
      // A non-decision answer from the common upsert: row removed, retry flagged.
      await admin.query('alter function public.notification_upsert_v2(text,text,jsonb,timestamptz) rename to notification_upsert_v2_real');
      await admin.query(`create function public.notification_upsert_v2(text,text,jsonb,timestamptz) returns jsonb language sql as $$ select '{"status":"invalid_input"}'::jsonb $$`);
      const answer = await sync(id);
      await admin.query('drop function public.notification_upsert_v2(text,text,jsonb,timestamptz)');
      await admin.query('alter function public.notification_upsert_v2_real(text,text,jsonb,timestamptz) rename to notification_upsert_v2');
      assert.deepEqual(answer, { status: 'invalid_input', retry: true });
      assert.equal(await occurrence(id), undefined);
      assert.ok((await candidates()).includes(id), 'rediscovered by the next sweep');
      assert.equal((await sync(id)).status, 'created');
      assert.equal((await occurrence(id)).state, 'created');
      await admin.query('drop function pg_temp_fail()');
      await admin.query(`update ledger_reserve_scheduled_allocations set status='skipped',resolved_at=now() where id=$1`, [id]);
    });

    await t.test('more than one batch: every due allocation is reached by later sweeps', async () => {
      const ids = [];
      for (let i = 0; i < 45; i++) ids.push(await addDue());
      const passes = [];
      for (let pass = 0; pass < 5; pass++) {
        const found = (await candidates()).filter(id => ids.includes(id));
        passes.push(found.length);
        if (!found.length) break;
        for (const id of found) assert.equal((await sync(id)).status, 'created');
      }
      assert.deepEqual(passes, [20, 20, 5, 0]);
      const created = (await admin.query(`select count(*)::int n from notification_private.notifications where type_code=$1
        and subject_id = any($2::text[])`, [TYPE, ids.map(String)])).rows[0].n;
      assert.equal(created, 45);
      await admin.query(`update ledger_reserve_scheduled_allocations set status='skipped',resolved_at=now() where id = any($1::bigint[])`, [ids]);
    });

    await t.test('push: gates at enqueue, claim and pre-send (ALL / LEDGER / generations / policy revision / work)', async () => {
      const register = (user, id, url) => rpc(api, 'notification_push_subscribe_v1',
        [user, session, expires(), endpoint(url), key, auth, 'ko', null, ...device(id, 1), 1]);
      assert.equal((await register(U.owner, 'owner', 'owner')).status, 'ok');
      assert.equal((await register(U.managerHall, 'manager', 'manager')).status, 'ok');
      const deliveries = async id => (await admin.query('select user_id::int,status from notification_private.push_deliveries where notification_id=$1 order by user_id', [id])).rows;
      await policy(true, true, { groups: [{ roles: ['owner', 'master'], parts: [] }], userIds: [U.managerHall] });
      // Upper switches changed directly (no audit): only the generation rules apply below.
      const scope = (code, on) => admin.query(`update notification_private.push_scopes set push_enabled=$2,
        off_generation=off_generation+case when $2 then 0 else 1 end where code=$1`, [code, on]);
      const claimed = async () => {
        const event = await sync(await addDue());
        assert.equal(event.status, 'created', JSON.stringify(event));
        assert.deepEqual(await deliveries(event.id), [{ user_id: U.owner, status: 'pending' }], 'owner only; manager outside the ceiling');
        const claim = await rpc(api, 'notification_push_claim_v1', [event.id, 20, 90]);
        assert.equal(claim.items.length, 1);
        assert.equal(claim.items[0].checkDevicePreference, true);
        return { event, item: claim.items[0] };
      };
      const ready = async item => [(await rpc(api, 'notification_push_device_preference_ready_v1', [item.deliveryId, item.claimToken])).send,
        (await rpc(api, 'notification_reserve_push_ready_v1', [item.deliveryId, item.claimToken])).send];

      const ok = await claimed();
      assert.deepEqual(await ready(ok.item), [true, true]);

      const all = await claimed();
      await scope('ALL', false);
      assert.deepEqual(await ready(all.item), [false, false], 'ALL OFF after claim');
      await scope('ALL', true);
      assert.deepEqual(await ready(all.item), [false, false], 'ALL OFF -> ON after claim (generation)');

      const area = await claimed();
      await scope('LEDGER', false);
      assert.deepEqual(await ready(area.item), [false, false], 'LEDGER OFF after claim');
      await scope('LEDGER', true);
      assert.deepEqual(await ready(area.item), [false, false], 'LEDGER OFF -> ON after claim (generation)');

      const typeSwitch = await claimed();
      await policy(true, false, { groups: [{ roles: ['owner', 'master'], parts: [] }], userIds: [U.managerHall] });
      assert.deepEqual(await ready(typeSwitch.item), [false, false], 'type push OFF after claim');
      await policy(true, true, { groups: [{ roles: ['owner', 'master'], parts: [] }], userIds: [U.managerHall] });
      assert.deepEqual(await ready(typeSwitch.item), [false, false], 'type push OFF -> ON after claim (revision)');

      const confirmed = await claimed();
      const allocationId = Number(confirmed.event.id && (await events()).find(e => e.id === confirmed.event.id).subject_id);
      assert.equal((await rpc(api, 'ledger_confirm_reserve_schedule_v2', [allocationId, U.owner])).status, 'confirmed');
      assert.deepEqual(await ready(confirmed.item), [false, false], 'work confirmed after claim');

      // LEDGER OFF at creation: in-app only, no delivery.
      await scope('LEDGER', false);
      const paused = await sync(await addDue());
      assert.equal(paused.status, 'created');
      assert.deepEqual(await deliveries(paused.id), []);
      await scope('LEDGER', true);
      // Late discovery (month start long ago) never pushes.
      const late = (await events()).find(e => e.subject_id === String(future));
      assert.deepEqual(await deliveries(late.id), []);
    });

    await t.test('existing types: patched common gates differ only by reserve blocks; a non-reserve push still flows', async () => {
      for (const [i, gate] of GATES.entries()) {
        const before = gatesBefore[i].split('\n'), after = gatesAfter[i].split('\n');
        // Every original line kept in order; every inserted block names the reserve type or guard.
        const blocks = []; let j = 0, block = null;
        for (const line of after) {
          if (j < before.length && line === before[j]) { j += 1; block = null; continue; }
          if (!block) blocks.push(block = []);
          block.push(line);
        }
        assert.equal(j, before.length, `${gate}: original lines kept`);
        assert.ok(blocks.length >= 1 && blocks.every(b => /reserve/.test(b.join('\n'))), `${gate}: ${JSON.stringify(blocks)}`);
      }
      const other = 'system.test_all';
      await admin.query(`update notification_private.policies set enabled=true,push_enabled=true,
        rules='{"groups":[],"userIds":[${U.owner}]}'::jsonb where type_code=$1`, [other]);
      const event = await rpc(api, 'notification_upsert_v2', [other, 'regression:1', JSON.stringify(payload()), null]);
      assert.equal(event.status, 'created');
      const claim = await rpc(api, 'notification_push_claim_v1', [event.id, 20, 90]);
      assert.equal(claim.items.length, 1);
      const [item] = claim.items;
      assert.equal((await rpc(api, 'notification_push_device_preference_ready_v1', [item.deliveryId, item.claimToken])).send, true);
      assert.equal((await rpc(api, 'notification_reserve_push_ready_v1', [item.deliveryId, item.claimToken])).send, false, 'reserve check is reserve-only');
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
      assert.equal(await occurrence(id), undefined, 'busy is not a decision');
      await holder.query('rollback');
      const created = await sync(id);
      assert.equal(created.status, 'created');
      await holder.query('begin');
      await holder.query('select 1 from notification_private.notifications where id=$1 for update', [created.id]);
      const result = await rpc(api, 'ledger_confirm_reserve_schedule_v2', [id, U.owner]);
      assert.equal(result.status, 'confirmed');
      await holder.query('rollback');
      assert.equal((await events()).find(e => e.id === created.id).status, 'open');
      assert.ok((await candidates()).includes(id));
      assert.equal((await sync(id)).status, 'resolved');
    });

    await t.test('cost: candidates and sync stay index-bounded with 2,000 allocations', async () => {
      await admin.query(`insert into ledger_reserve_plans(id,name,target_amount,is_active,fund_account_id)
        select g,'bulk '||g,1,true,2 from generate_series(3000,4999) g`);
      await admin.query(`insert into ledger_reserve_scheduled_allocations(reserve_plan_id,scheduled_month,scheduled_date,planned_amount,status,resolved_at,resolved_by,skip_reason,rule_snapshot)
        select g,'2026-01-01','2026-01-01',1,'skipped',now(),1,'bulk','{}' from generate_series(3000,4999) g`);
      await admin.query('analyze');
      const time = async sql => (await admin.query(`explain (analyze, format json) ${sql}`)).rows[0]['QUERY PLAN'][0]['Execution Time'];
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

test('08-C before 02E: the legacy reserve retirement still passes its own preflight and postflight', { timeout: 180000 }, async () => {
  const cluster = await startPushCluster('pg-reserve-work-order', { with04A: true });
  const { admin } = cluster;
  try {
    await baseline(admin);
    await admin.query(MIGRATION);
    assert.equal(await legacyCount(admin), 4);
    await admin.query(RETIRE);
    assert.equal(await legacyCount(admin), 0);
    const kept = (await admin.query(`select count(*)::int n from pg_proc where pronamespace='public'::regnamespace and proname in
      ('ledger_reserve_work_sync_v1','ledger_reserve_work_candidates_v1','notification_reserve_push_ready_v1',
       'ledger_confirm_reserve_schedule_v2','ledger_skip_reserve_schedule_v1','ledger_generate_reserve_schedule_v2')`)).rows[0].n;
    assert.equal(kept, 6);
    assert.equal((await admin.query(`select count(*)::int n from pg_trigger where tgname in
      ('ledger_reserve_allocation_work_resolve','ledger_reserve_plan_work_resolve')`)).rows[0].n, 2);
  } finally {
    await cluster.stop();
  }
});
