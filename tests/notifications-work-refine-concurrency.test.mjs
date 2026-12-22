// BABA-NOTIFICATION-09-EXPANSION-REFINE on real PostgreSQL with independent connections (throwaway local
// cluster): one round per supplier under parallel sweeps, a payment during a sweep, and the cost of the
// due-supplier query on a synthetic volume (EXPLAIN evidence).
import assert from 'node:assert/strict';
import test from 'node:test';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { refineFixture } from './helpers/work-refine-fixture.mjs';
import { agePolicySql } from './helpers/work-notification-fixture.mjs';

const PAY = 'partner.supplier_payment_unconfirmed';
const r = async (c, sql, args) => (await c.query(sql, args)).rows;
const sync = async (c, party) => (await r(c, 'select public.notification_work_sync_v1($1,$2) r', [PAY, party]))[0].r;

test('supplier payment groups on real PostgreSQL', { timeout: 180000 }, async t => {
  const cluster = await startPushCluster('work-refine', { bare: true });
  const { admin } = cluster;
  try {
    await admin.query('create role postgres superuser');
    class Database { exec(sql) { return admin.query(sql); } query(sql, args) { return admin.query(sql, args); } }
    await refineFixture({ Database });
    await admin.query(`update notification_private.policies set enabled = true, push_enabled = true where type_code='${PAY}';
      ${agePolicySql(PAY, '20 days')}
      update notification_private.work_runtime set supplier_payment_from = now() - interval '20 days';
      update notification_private.push_scopes set updated_at = now() - interval '20 days';`);
    // 20,000 receipts, 6,000 bookings: 300 open ones, 5 of them awaiting confirmation for a day or more.
    await admin.query(`set session_replication_role = replica;
      insert into ledger_parties(id,name,type) overriding system value select g,'NCC '||g,'supplier' from generate_series(1000,1049) g;
      insert into business_partner_ledger_parties select g,g from generate_series(1000,1049) g;
      insert into inventory_logs(id,item_id,item_name,unit,change_quantity,business_date,source,reason,created_at)
        select 100000+g,1,'QA','can',1,current_date - (20000-g)/100,'quick_save','purchase',now() - (20000-g) * interval '14 minutes' from generate_series(1,20000) g;
      insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,recognition_month,amount,party_id,status,source_type,source_key,source_snapshot,created_by,confirmed_by,category_id)
        overriding system value select 100000+g,gen_random_uuid(),'expense',now(),current_date,date_trunc('month',now())::date,1000,1000+g%50,'confirmed','inventory_purchase_log','v:'||g,
          jsonb_build_object('inventory_log_id',114000+g,'note',repeat('x',400)) || case when g in (5881,5882,5883,5884,5885) then '{"paymentVerification":"pending"}'::jsonb else '{}'::jsonb end,1,1,1
        from generate_series(1,6000) g;
      insert into ledger_payables(id,expense_transaction_id,party_id,original_amount,status,created_at)
        overriding system value select 100000+g,100000+g,1000+g%50,1000,case when g > 5700 then 'unpaid' else 'paid' end,now() - (6000-g) * interval '14 minutes' from generate_series(1,6000) g;
      set session_replication_role = origin; analyze;`);
    const a = await cluster.connect(), b = await cluster.connect(), c = await cluster.connect(), d = await cluster.connect();

    await t.test('EXPLAIN: the due-supplier query stays small beside 20,000 receipts (receipts by key only)', async () => {
      const plan = (await r(admin, `explain (analyze, buffers, format json) select w.party_id,min(w.received_at) from notification_private.supplier_payment_pending w
        where w.received_at <= now() - interval '24 hours' and not exists (select 1 from notification_private.supplier_payment_items i
          where i.inventory_log_id = w.inventory_log_id and i.party_id = w.party_id and i.decided_at >= w.booked_at) group by 1`))[0]['QUERY PLAN'][0];
      const nodes = []; const walk = n => { nodes.push([n['Node Type'], n['Relation Name'], n['Actual Rows'], n['Actual Loops']]); (n.Plans ?? []).forEach(walk); };
      walk(plan.Plan);
      t.diagnostic(`due suppliers ${plan['Execution Time']} ms, buffers ${plan.Plan['Shared Hit Blocks']}: ${JSON.stringify(nodes.filter(n => n[1]))}`);
      assert.ok(!nodes.some(([type, relation]) => type === 'Seq Scan' && relation === 'inventory_logs'), JSON.stringify(nodes));
      assert.ok(plan['Execution Time'] < 100);
      const started = performance.now();
      const found = (await r(a, 'select public.notification_work_candidates_v1(20,true) r'))[0].r.items.filter(i => i.type === PAY).map(i => Number(i.subject)).sort();
      t.diagnostic(`candidates call ${(performance.now() - started).toFixed(1)} ms`);
      assert.deepEqual(found, [1031, 1032, 1033, 1034, 1035]);
    });

    await t.test('parallel sweeps of one supplier: one round, one event', async () => {
      const results = (await Promise.all([a, b, c, d].map(async s => { const out = []; for (let i = 0; i < 5; i++) out.push(await sync(s, 1031)); return out; }))).flat();
      const statuses = results.map(x => x.results?.[0]?.status ?? x.status);
      t.diagnostic(statuses.join(','));
      assert.equal(statuses.filter(s => s === 'created').length, 1);
      assert.ok(statuses.every(s => ['created', 'observed', 'busy', 'retry'].includes(s)));
      assert.equal((await r(admin, "select count(*)::int n from notification_private.notifications where type_code=$1 and subject_id='1031'", [PAY]))[0].n, 1);
      assert.deepEqual(await r(admin, 'select generation,active from notification_private.work_subjects where type_code=$1 and subject_id=1031', [PAY]), [{ generation: 1, active: true }]);
    });

    await t.test('a payment committed while a sweep decides: never blocked, resolved by its own targets call', async () => {
      await a.query('begin');
      const first = (await sync(a, 1032)).results[0];
      assert.equal(first.status, 'created');
      const started = performance.now();
      await admin.query(`set session_replication_role = replica;
        insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,amount,status,created_by,confirmed_by) overriding system value values (900001,gen_random_uuid(),'payable_payment',now(),current_date,1000,'confirmed',1,1);
        insert into ledger_payable_allocations(payable_id,payment_transaction_id,allocated_amount) values (105882,900001,1000);
        update ledger_payables set status='paid', updated_at=now() where id=105882;
        set session_replication_role = origin;`);
      const waited = performance.now() - started;
      t.diagnostic(`payment beside an open sweep transaction ${waited.toFixed(1)} ms`);
      assert.ok(waited < 300);
      const targets = r(b, "select public.notification_work_sync_targets_v1('payable_party', array[1032]::bigint[]) r");
      await new Promise(resolve => setTimeout(resolve, 200));
      await a.query('commit');
      await targets;
      // The occurrence was not visible to the targets call yet: the next sweep's check of current work ends it.
      const state = async () => (await r(admin, 'select status from notification_private.notifications where id=$1', [first.id]))[0].status;
      if (await state() === 'open') await sync(b, 1032);
      assert.equal(await state(), 'resolved');
      // Once visible, the targets call alone is enough.
      assert.equal((await sync(a, 1033)).results[0].status, 'created');
      await admin.query(`set session_replication_role = replica; update ledger_payables set status='cancelled' where id=105883; set session_replication_role = origin;`);
      const done = (await r(b, "select public.notification_work_sync_targets_v1('payable_party', array[1033]::bigint[]) r"))[0].r;
      assert.equal(done.results[0].sync.results[0].status, 'resolved');
    });

    await t.test('a policy change during the decision waits or makes it retry; never a mixed round', async () => {
      await admin.query('begin');
      await admin.query(`update notification_private.policies set enabled=false, revision=revision+1, updated_at=now() where type_code='${PAY}'`);
      const blocked = (await sync(a, 1034)).results[0];
      assert.equal(blocked.status, 'retry', JSON.stringify(blocked));
      await admin.query('commit');
      assert.deepEqual(await r(admin, 'select 1 from notification_private.supplier_payment_items where party_id=1034'), []);
      assert.equal((await sync(a, 1034)).results[0].status, 'obsolete');
      assert.deepEqual(await r(admin, 'select generation from notification_private.supplier_payment_items where party_id=1034'), [{ generation: null }]);
    });
  } finally { await cluster.stop(); }
});
