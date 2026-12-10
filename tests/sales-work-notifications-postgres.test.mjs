import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import test from 'node:test';
import { nativeInventoryPostgres } from './helpers/inventory-native-postgres.mjs';
import { initializePosFinalDatabase, finalCheck } from './helpers/pos-business-day-final-fixture.mjs';
import { addPendingReceipt, installPendingPaymentMigration, resolvePending } from './helpers/pos-pending-payment-fixture.mjs';
import { currentNotificationMigration } from './helpers/notification-fixture.mjs';

const readMigration = name => readFileSync(resolve('supabase/migrations', name), 'utf8');
const salesMigration = readMigration('20261210074916_sales_work_notifications.sql');
const reconciliation = readMigration('20261016180852_fix_pos_payment_snapshot_replacement.sql');
const payment = 'sales.payment_mismatch';
const close = 'sales.business_day_close_blocked';

async function setPolicy(db, type, enabled, pushEnabled = false) {
  const { rows } = await db.query(`select public.notification_policy_update_v1(1,$1,
    (select revision from notification_private.policies where type_code=$1),
    $2::jsonb) result`, [type, JSON.stringify({ enabled, inAppEnabled: true, pushEnabled,
    rules: { groups: [{ roles: ['owner', 'master'], parts: [] }], userIds: [] } })]);
  assert.equal(rows[0].result.status, 'ok');
}

async function closeAfterSync(db, date, { reclose = false, user = 1 } = {}) {
  return (await db.query(`select sales_close_business_day_after_sync_v1($1,source->>'sourceFingerprint',
    source->'sourceSnapshot',source->'rows',$2,'manual',$3,100) result
    from pos_sales_close_private.build_source($1) source`, [date,user,reclose])).rows[0].result;
}

const events = async (db, type) => (await db.query(`select n.id::int,n.subject_id,n.status,n.dedupe_key,n.href,
  (select array_agg(r.user_id::int order by r.user_id) from notification_private.recipients r where r.notification_id=n.id) users
  from notification_private.notifications n where n.type_code=$1 order by n.id`, [type])).rows;

async function sqlSource(db, date) {
  const { rows } = await db.query('select pos_sales_close_private.build_source($1) source', [date]);
  return rows[0].source;
}

async function probe(db,date,actor = 1) {
  const { rows } = await db.query('select sales_work_close_fence_v1($1,$2) fence',[actor,date]);
  return rows[0].fence;
}

async function observe(db,date,fence,snapshot,actor = 1) {
  if (fence) await db.query('select sales_work_close_observe_v1($1,$2,$3,$4,$5)',
    [actor,date,fence.closureId,fence.snapshot,snapshot]);
}

async function addManualSale(db,date,id) {
  await db.query(`insert into pos_sales_receipts(id,ref_id,business_date,source,payment_status,is_canceled,final_amount,
    revision,raw_json,synced_at,updated_at)
    values($1,'manual-'||$1::bigint::text,$2,'manual',3,false,700,0,'{"source":"manual-receipt-create"}',now(),now())`, [id,date]);
  await db.query(`insert into pos_sales_receipt_payments(receipt_id,business_date,source,payment_name,amount,raw_json,synced_at)
    select id,business_date,'manual','Tiền mặt',final_amount,'{"source":"manual-receipt-create","paymentMethod":"cash"}',synced_at
    from pos_sales_receipts where id=$1`, [id]);
  await db.query(`update pos_sales_receipts set inventory_deduction_auto_eligible_at=synced_at where id=$1`, [id]);
}

async function reconcile(db) {
  const raw = [{ SAInvoicePaymentID: 'p-cash', Amount: 40000 }, { SAInvoicePaymentID: 'p-transfer', Amount: 60000 }];
  await db.query(`update pos_sales_receipts set raw_json=jsonb_build_object('Payments',$1::jsonb) where id=1`,
    [JSON.stringify(raw)]);
  const payments = ['Tiền mặt','Chuyển khoản'].map((payment_name,i) => ({
    amount: raw[i].Amount, raw_json: raw[i], source: 'cukcuk', receipt_ref_id: 'ref-1', payment_type: 1, payment_name,
  }));
  return db.query('select reconcile_sales_receipt_payments_v1($1::jsonb)',
    [JSON.stringify([{ receiptRefId: 'ref-1', payments }])]);
}

async function measureReconciliation(db) {
  const batch=Array.from({length:100},(_,i)=>{
    const ref=`perf-${i}`;
    return {receiptRefId:ref,payments:[{source:'cukcuk',receipt_ref_id:ref,payment_type:1,
      payment_name:'Tiền mặt',amount:100,raw_json:{SAInvoicePaymentID:ref,Amount:100}}]};
  });
  await db.query(`insert into pos_sales_receipts(id,ref_id,business_date,payment_status,is_canceled,
    final_amount,revision,raw_json)
    select 10000+i,'perf-'||i,'2000-04-23',3,false,100,0,
      jsonb_build_object('Payments',jsonb_build_array(jsonb_build_object('SAInvoicePaymentID','perf-'||i,'Amount',100)))
    from generate_series(0,99) i on conflict do nothing`);
  const sample=async ()=>{
    const start=performance.now();
    await db.query('select reconcile_sales_receipt_payments_v1($1::jsonb)',[JSON.stringify(batch)]);
    return performance.now()-start;
  };
  const first=await sample();
  const times=[];
  for(let i=0;i<5;i++) times.push(await sample());
  times.sort((a,b)=>a-b);
  return {firstMs:Math.round(first*100)/100,repeatedMedianMs:Math.round(times[2]*100)/100};
}

test('Sales notifications on disposable native PostgreSQL', {
  skip: !process.env.QA_POSTGRES_BIN && 'Set QA_POSTGRES_BIN to local PostgreSQL binaries', timeout: 120000,
}, async t => {
  // The shared runtime writes under .qa-review. Keep this invocation's cluster and
  // logs in this task's protected local folder.
  const repo = process.cwd();
  const work = resolve('.local/notification-05-c');
  mkdirSync(work,{recursive:true});
  process.chdir(work);
  const runtimePromise = nativeInventoryPostgres({ testContext:t });
  process.chdir(repo);
  const { Database, connect, version } = await runtimePromise;
  t.diagnostic(version);
  const db = new Database();
  const context = await initializePosFinalDatabase(db);
  const { date } = context;
  await installPendingPaymentMigration(db);
  await db.exec(`
    alter table users add column part text, add column position text, add column name text, add column full_name text;
    insert into users(id,username,role,is_active,app_login_enabled) values
      (5,'master','master',true,true),(6,'leader','leader',true,true),(7,'staff','staff',true,true);
    alter table pos_sales_receipts add column raw_json jsonb default '{}', add column synced_at timestamptz;
    update pos_sales_receipt_payments p set receipt_ref_id=r.ref_id from pos_sales_receipts r where r.id=p.receipt_id;
  `);
  // Use the existing versioned writer body. Its guard pins the live predecessor
  // definition, which the synthetic close fixture does not install.
  await db.exec(reconciliation.slice(reconciliation.indexOf('create or replace function')));
  await db.exec(currentNotificationMigration);
  // Verify an application on the prior DB sees only the optional send RPC missing.
  await assert.rejects(db.query('select public.notification_sales_push_ready_v1(1,null)'), { code:'42883' });
  const before=await measureReconciliation(db);
  await db.query('delete from pos_sales_receipt_payments where receipt_id between 10000 and 10099');
  await db.query('delete from pos_sales_receipts where id between 10000 and 10099');
  await db.exec(salesMigration);
  const after=await measureReconciliation(db);
  t.diagnostic(JSON.stringify({reconciliationRows:100,rpcCalls:[1,1],before,after}));
  assert.equal((await db.query(`select count(*)::int n from notification_private.policies
    where type_code in ($1,$2) and not enabled and in_app_enabled and not push_enabled`, [payment,close])).rows[0].n,2);
  assert.equal((await db.query(`select has_schema_privilege('authenticated','sales_work_private','USAGE') answer`)).rows[0].answer,false);
  assert.deepEqual(await events(db,payment),[]);
  assert.deepEqual(await events(db,close),[]);

  await t.test('trusted split, repeated mismatch, policy OFF, recovery and different method at equal total', async () => {
    await reconcile(db);
    assert.deepEqual(await events(db,payment),[]);
    await db.query(`update pos_sales_receipt_payments set amount=39000 where receipt_id=1 and payment_name='Tiền mặt'`);
    await setPolicy(db,payment,true);
    await db.query(`update pos_sales_receipt_payments set amount=38000 where receipt_id=1 and payment_name='Tiền mặt'`);
    assert.deepEqual(await events(db,payment),[]);
    await reconcile(db);
    await db.query(`update pos_sales_receipt_payments set amount=39000 where receipt_id=1 and payment_name='Tiền mặt'`);
    const [first] = await events(db,payment);
    assert.deepEqual(first.users,[1,5]);
    assert.equal(first.href,`/admin/sales/receipts?businessDate=${date}&receiptId=1`);
    assert.equal((await db.query(`select notification_resolve_v1($1,$2,$3,'sales_fact_cleared',null) result`,
      [first.id,payment,first.dedupe_key])).rows[0].result.status,'obsolete');
    await db.query(`update pos_sales_receipt_payments set amount=38000 where receipt_id=1 and payment_name='Tiền mặt'`);
    assert.equal((await events(db,payment)).length,1);
    await db.query(`select public.notification_mark_read_v1(1,$1)`, [first.id]);
    assert.equal((await events(db,payment))[0].status,'open');
    await reconcile(db);
    assert.equal((await events(db,payment))[0].status,'resolved');
    await db.query(`update pos_sales_receipt_payments set payment_name='Khác' where receipt_id=1 and payment_name='Tiền mặt'`);
    const [,second] = await events(db,payment);
    assert.notEqual(second.dedupe_key,first.dedupe_key);
    await reconcile(db);
    await db.query(`update pos_sales_receipt_payments set payment_name='unclassified' where receipt_id=1 and payment_name='Tiền mặt'`);
    assert.equal((await events(db,payment)).length,2);
    await reconcile(db);
  });

  await t.test('failure code controls, authorized manual pending block, resolution, and real Ledger amount', async () => {
    await setPolicy(db,close,true);
    await addPendingReceipt(db,date);
    assert.deepEqual(await events(db,close),[]);
    assert.equal((await finalCheck(db,context,{failure:'source_invalid'})).status,'source_invalid');
    assert.equal((await finalCheck(db,context,{failure:'sync_failed'})).status,'sync_failed');
    assert.deepEqual(await events(db,close),[]);
    assert.equal((await closeAfterSync(db,date,{user:3})).status,'pending_payment');
    assert.equal((await closeAfterSync(db,date)).status,'pending_payment');
    assert.deepEqual((await events(db,close)).map(x=>[x.status,x.users]),[['open',[1,5]]]);
    await resolvePending(db,{requestId:randomUUID(),resolution:'canceled',method:null});
    assert.equal((await events(db,close))[0].status,'resolved');
    await addPendingReceipt(db,date,{id:10});
    const live=await sqlSource(db,date);
    const automatic=await finalCheck(db,context,{source:live});
    assert.equal(automatic.status,'source_invalid');
    assert.equal(automatic.closeResult.status,'pending_payment');
    assert.equal((await db.query(`select close_check_id::int id from sales_work_private.incidents
      where resolved_at is null and type_code=$1`,[close])).rows[0].id,Number(automatic.checkId));
    await resolvePending(db,{id:10,requestId:randomUUID(),resolution:'canceled',method:null});
    assert.equal((await closeAfterSync(db,date)).status,'closed');
    assert.equal((await closeAfterSync(db,date)).status,'already_closed');
    const patchLedger = async sql => {
      await db.query('begin');
      try {
        // Use the same transaction-local capability as the close projector.
        await db.query('insert into pos_sales_close_private.projection_permissions values(txid_current(),$1,1)',[date]);
        await db.query(`update ledger_transactions set ${sql} where source_key=$1`, [`pos:${date}:cash`]);
        await db.query('delete from pos_sales_close_private.projection_permissions where transaction_id=txid_current()');
        await db.query('commit');
      } catch (error) {
        await db.query('rollback');
        throw error;
      }
    };
    await patchLedger("source_fingerprint=repeat('a',64)");
    assert.equal((await events(db,close)).length,2);
    await patchLedger('amount=amount-1');
    assert.equal((await events(db,close))[2].status,'open');
    await patchLedger('amount=amount+1');
    assert.equal((await events(db,close))[2].status,'resolved');
  });

  await t.test('fenced close read excludes a shared payment cause even OFF and keeps independent drift', async () => {
    const initial=(await events(db,close)).length;
    await setPolicy(db,payment,false);
    await db.query(`update pos_sales_receipt_payments set payment_name='Khác' where receipt_id=1 and payment_name='Tiền mặt'`);
    await observe(db,date,await probe(db,date),(await sqlSource(db,date)).sourceSnapshot);
    assert.equal((await events(db,close)).length,initial);
    const stale=await probe(db,date);
    const old=(await sqlSource(db,date)).sourceSnapshot;
    await addManualSale(db,date,21);
    assert.equal(await probe(db,date,3),null);
    assert.equal(await probe(db,date,6),null);
    assert.equal(await probe(db,date,7),null);
    await observe(db,date,stale,old);
    assert.equal((await events(db,close)).length,initial);
    await observe(db,date,await probe(db,date),(await sqlSource(db,date)).sourceSnapshot);
    const created=(await events(db,close)).slice(initial);
    assert.equal(created.length,1);
    assert.equal(created[0].status,'open');
    assert.equal((await closeAfterSync(db,date,{reclose:true})).status,'reclosed');
    assert.equal((await events(db,close)).at(-1).status,'resolved');
    await setPolicy(db,payment,true);
    await reconcile(db);
  });

  await t.test('claim and ready verify current policy, actor row and actual payment', async () => {
    await reconcile(db);
    await setPolicy(db,payment,true,true);
    await db.query(`select notification_push_scope_update_v1(1,'ALL',1,true)`);
    await db.query(`select notification_push_scope_update_v1(1,'SALES',1,true)`);
    const key=Buffer.alloc(65,1);
    key[0]=4;
    const subscribe=await db.query(`select notification_push_subscribe_v1(5,1000,now()+interval '1 day',$1,$2,$3,
      'vi',null,$4,1,$5,1000,1) result`, ['https://fcm.googleapis.com/fcm/send/synthetic-sales',
      key.toString('base64url'),Buffer.alloc(16,1).toString('base64url'),'s'.repeat(43),'n'.repeat(22)]);
    assert.equal(subscribe.rows[0].result.status,'ok');
    const mutate=()=>db.query(`update pos_sales_receipt_payments set amount=39000 where receipt_id=1 and payment_name='Tiền mặt'`);
    await mutate();
    const first=(await events(db,payment)).at(-1);
    const [{result: {items:[claim]}}]=(await db.query(
      'select notification_push_claim_v1($1,1,120) result',[first.id])).rows;
    assert.ok(claim);
    const ready=async()=> (await db.query('select notification_sales_push_ready_v1($1,$2) result',
      [claim.deliveryId,claim.claimToken])).rows[0].result.send;
    assert.equal(await ready(),true);
    await db.query(`update users set role='staff' where id=5`);
    assert.equal(await ready(),false);
    await db.query(`update users set role='master' where id=5`);
    assert.equal(await ready(),false);
    await reconcile(db);
    await mutate();
    const second=(await events(db,payment)).at(-1);
    await setPolicy(db,payment,false);
    const denied=(await db.query('select notification_push_claim_v1($1,1,120) result',[second.id])).rows[0].result;
    assert.deepEqual(denied.items,[]);
    await reconcile(db);
    await setPolicy(db,payment,true);
  });

  await t.test('native separate sessions cannot publish after a newer policy or lose a committed payment update', async () => {
    const a = await connect(db.name);
    const b = await connect(db.name);
    const starting = (await events(db,payment)).length;
    try {
      await a.query('begin');
      await b.query('begin');
      await setPolicy(b,payment,false);
      await b.query('commit');
      await a.query(`update pos_sales_receipt_payments set amount=38000 where receipt_id=1 and payment_name='Tiền mặt'`);
      await a.query('commit');
      await setPolicy(b,payment,true);
      await b.query(`update pos_sales_receipt_payments set amount=39000 where receipt_id=1 and payment_name='Tiền mặt'`);
      assert.equal((await events(db,payment)).length,starting);
      await reconcile(db);
      await a.query('begin');
      await a.query(`update pos_sales_receipt_payments set amount=38000 where receipt_id=1 and payment_name='Tiền mặt'`);
      await b.query('begin');
      const newer = b.query(`update pos_sales_receipt_payments set amount=40000 where receipt_id=1 and payment_name='Tiền mặt'`);
      await a.query('commit');
      await newer;
      await b.query('commit');
      assert.deepEqual((await events(db,payment)).slice(starting).map(x=>x.status),['resolved']);
    } finally {
      await a.query('rollback');
      await b.query('rollback');
    }
  });
});
