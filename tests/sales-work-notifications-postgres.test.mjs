import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import * as snapshots from '../lib/pos/cukcuk/payment-snapshot.ts';
import * as inventoryChange from '../lib/pos/cukcuk/sales-receipt-inventory-change.ts';
import * as syncCompare from '../lib/pos/cukcuk/sales-receipt-sync-compare.ts';
import * as customReceiptLine from '../lib/sales/custom-receipt-line.ts';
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

async function closeAfterSync(db, date, { reclose = false, user = 1, run = 100 } = {}) {
  return (await db.query(`select sales_close_business_day_after_sync_v1($1,source->>'sourceFingerprint',
    source->'sourceSnapshot',source->'rows',$2,'manual',$3,$4) result
    from pos_sales_close_private.build_source($1) source`, [date,user,reclose,run])).rows[0].result;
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

function receiptWriter(db, calls, { missing = false } = {}) {
  const from = table => {
    assert.equal(table,'pos_sales_receipts');
    let operation='select', refs=[], values=[];
    const builder={
      select(){return builder;},
      eq(){return builder;},
      in(key,items){assert.equal(key,'ref_id');refs=items;return builder;},
      insert(rows){operation='insert';values=rows;return builder;},
      update(){assert.fail('paging fixture must retain the receipt header');},
      then(resolve,reject){
        const result = operation==='select'
          ? db.query("select to_jsonb(r) row from pos_sales_receipts r where source='cukcuk' and ref_id=any($1)",[refs])
              .then(result=>({data:result.rows.map(r=>r.row)}))
          : db.query(`insert into pos_sales_receipts(id,revision,source,branch_id,branch_code,branch_name,ref_id,
              ref_no,business_date,ref_date,payment_status,is_canceled,total_amount,discount_amount,vat_amount,
              final_amount,receive_amount,return_amount,customer_name,table_name,raw_json,synced_at,updated_at)
              select nextval('qa_receipt_id'),0,r.source,r.branch_id,r.branch_code,r.branch_name,r.ref_id,
              r.ref_no,r.business_date,r.ref_date,r.payment_status,r.is_canceled,r.total_amount,r.discount_amount,
              r.vat_amount,r.final_amount,r.receive_amount,r.return_amount,r.customer_name,r.table_name,r.raw_json,
              r.synced_at,r.updated_at
              from jsonb_populate_recordset(null::pos_sales_receipts,$1) r returning id,ref_id`,
              [JSON.stringify(values)]).then(result=>({data:result.rows}));
        return result.then(resolve,reject);
      },
    };
    return builder;
  };
  const rpc = (name,args) => {
    calls.push(name);
    const call = async () => {
      try {
        if (name==='sales_work_record_collection_rejection_v1' && missing) return {error:{code:'PGRST202'}};
        const values=Object.values(args).map(v=>typeof v==='object'?JSON.stringify(v):v);
        const bindings=Object.keys(args).map((key,i)=>`${key}=>$${i+1}`).join(',');
        return {data:(await db.query(`select public.${name}(${bindings}) result`,values)).rows[0].result};
      } catch (error) {
        return {error:{code:error.code,details:error.detail}};
      }
    };
    return { then(resolve,reject){return call().then(resolve,reject);}, abortSignal:call };
  };
  const dependencies = {
    '@/lib/supabase/server': {supabaseServer:{rpc,from}},
    '@/lib/pos/cukcuk/product-vat-observation': {},
    '@/lib/pos/cukcuk/sales-receipt-inventory-change': inventoryChange,
    '@/lib/pos/cukcuk/sales-receipt-sync-compare': syncCompare,
    '@/lib/pos/cukcuk/payment-snapshot': snapshots,
    '@/lib/sales/custom-receipt-line': customReceiptLine,
  };
  const testModule={exports:{}};
  const compiled=ts.transpileModule(readFileSync('lib/pos/cukcuk/sales-receipt-sync.ts','utf8'),{
    compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
  }).outputText;
  new Function('require','module','exports',compiled)(name=>dependencies[name],testModule,testModule.exports);
  return testModule.exports;
}

async function startRun(db,id,date) {
  await db.query(`insert into pos_sales_sync_runs(id,business_date,source,status,started_at)
    values($1,$2,'cukcuk','running',date_trunc('milliseconds',clock_timestamp()))`, [id,date]);
}

async function finishRun(db,id,success) {
  await db.query(`update pos_sales_sync_runs set status=$2,source_complete=$3,finished_at=clock_timestamp()
    where id=$1`,[id,success?'success':'failed',success]);
}

async function pageCollection(db,writer,{run,date,ref,amount,name='Tiền mặt',alternateShape=false,beforeReconcile}) {
  await startRun(db,run,date);
  const paymentRow={Amount:amount,PaymentType:name==='Tiền mặt'?1:3,PaymentName:name,SAInvoicePaymentID:'stable-id'};
  const detail={RefID:ref,RefNo:ref,FinalAmount:100,PaymentStatus:3,BranchId:'paging-branch',SAInvoiceDetails:[],
    ...(alternateShape?{Payments:[{...paymentRow,DisplayLabel:'equivalent'}]}:{SAInvoicePayments:[paymentRow]})};
  const savedFetch=globalThis.fetch;
  let collected;
  try {
    globalThis.fetch=async url=>{
      assert.match(url,/paging-with-detail$/);
      return Response.json({Success:true,Total:1,Data:[detail]});
    };
    collected=await writer.fetchSaInvoicesPagingWithDetail({accessToken:'synthetic',companyCode:'synthetic',
      branchId:'paging-branch',fromDate:date+'T00:00:00+07:00',toDate:date+'T23:00:00+07:00',limit:100});
  } finally { globalThis.fetch=savedFetch; }
  const time=(await db.query('select clock_timestamp() now')).rows[0].now.toISOString();
  const [invoice]=collected.invoices;
  const header=writer.buildReceiptRow({invoice,detailPayload:invoice,businessDate:date,syncedAt:time});
  const saved=await writer.saveReceipts([header],{ignoreRawJsonOnlyChanges:true});
  const receiptId=saved.receiptIdMap.get(ref);
  const rows=writer.getPaymentsFromInvoicePayload(invoice).map(payment=>writer.buildPaymentRow({receiptId,receiptRefId:ref,
    businessDate:date,refDate:header.ref_date,syncedAt:time,payment}));
  await beforeReconcile?.(receiptId);
  let result,error;
  try {
    result=await writer.savePayments(rows,[ref],{syncRunId:run,collectionComplete:true,
      retainedPaymentHeaders:saved.retainedPaymentHeaders});
  } catch (caught) { error=caught; }
  if (!error) await sqlSource(db,date);
  await finishRun(db,run,!error);
  return {receiptId,saved,result,error};
}

async function saveCollectionHeader(db,writer,{id,date,amounts,ids}) {
  const ref=`collection-${id}`;
  const time=(await db.query('select clock_timestamp() now')).rows[0].now.toISOString();
  const detail={RefID:ref,RefNo:ref,FinalAmount:100,PaymentStatus:3,
    SAInvoicePayments:amounts.map((amount,i)=>({Amount:amount,PaymentType:i+1,
      PaymentName:i===0?'Tiền mặt':'Chuyển khoản',SAInvoicePaymentID:ids?.[i]??`provider-${i}`}))};
  const row=writer.buildReceiptRow({invoice:detail,detailPayload:detail,businessDate:date,syncedAt:time});
  await db.query(`insert into pos_sales_receipts(id,ref_id,business_date,payment_status,is_canceled,final_amount,revision,raw_json,synced_at)
    values($1,$2,$3,$4,$5,$6,1,$7,$8)
    on conflict(id) do update set raw_json=excluded.raw_json,synced_at=excluded.synced_at,
      final_amount=excluded.final_amount`,[id,ref,date,row.payment_status,row.is_canceled,row.final_amount,row.raw_json,time]);
  return {ref,rows:detail.SAInvoicePayments.map(payment=>writer.buildPaymentRow({receiptId:id,receiptRefId:ref,
    businessDate:date,refDate:null,syncedAt:time,payment}))};
}

async function historicalClose(db,date,id) {
  await addManualSale(db,date,id);
  await startRun(db,id,date);
  await finishRun(db,id,true);
  assert.equal((await closeAfterSync(db,date,{run:id})).status,'closed');
}

async function measureWriterBoundaries(db, firstRun) {
  const day='2026-08-26';
  const samples={movements:[],movementCommit:[],collectionFinish:[]};
  for (let i=0;i<7;i++) {
    await db.query('begin');
    const start=performance.now();
    await db.query("update ledger_movements set amount=amount+1 where transaction_id in (select id from ledger_transactions where memo='qa-final-perf')");
    const changed=performance.now();
    await db.query('commit');
    samples.movements.push(changed-start);
    samples.movementCommit.push(performance.now()-changed);
    await startRun(db,firstRun+i,day);
    const finishing=performance.now();
    await finishRun(db,firstRun+i,true);
    samples.collectionFinish.push(performance.now()-finishing);
  }
  return Object.fromEntries(Object.entries(samples).map(([key,values])=>[
    key,Math.round(values.sort((a,b)=>a-b)[3]*100)/100,
  ]));
}

async function ledgerChange(db,date,update) {
  await db.query('begin');
  try {
    await db.query('insert into pos_sales_close_private.projection_permissions values(txid_current(),$1,1)',[date]);
    await update();
    await db.query('delete from pos_sales_close_private.projection_permissions where transaction_id=txid_current()');
    await db.query('commit');
  } catch (error) {
    await db.query('rollback');
    throw error;
  }
}

test('Sales notifications on disposable native PostgreSQL', {
  skip: !process.env.QA_POSTGRES_BIN && 'Set QA_POSTGRES_BIN to local PostgreSQL binaries', timeout: 120000,
}, async t => {
  // The shared runtime writes under .qa-review. Keep this invocation's cluster and
  // logs in this task's protected local folder.
  const repo = process.cwd();
  const work = resolve('.local/notification-05-c-final-2');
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
    alter table pos_sales_sync_runs add column branch_id text default 'paging-branch';
    create sequence qa_receipt_id start 13000;
    alter table pos_sales_receipts add column raw_json jsonb default '{}', add column synced_at timestamptz,
      add column branch_id text, add column branch_code text, add column branch_name text,
      add column total_amount numeric, add column discount_amount numeric, add column vat_amount numeric,
      add column customer_name text, add column table_name text;
    update pos_sales_receipt_payments p set receipt_ref_id=r.ref_id from pos_sales_receipts r where r.id=p.receipt_id;
  `);
  // Use the existing versioned writer body. Its guard pins the live predecessor
  // definition, which the synthetic close fixture does not install.
  await db.exec(reconciliation.slice(reconciliation.indexOf('create or replace function')));
  await db.exec(currentNotificationMigration);
  // Verify an application on the prior DB sees only the optional send RPC missing.
  await assert.rejects(db.query('select public.notification_sales_push_ready_v1(1,null)'), { code:'42883' });
  const oldDbWriter=receiptWriter(db,[]);
  const oldDbFirst=await pageCollection(db,oldDbWriter,{run:11490,date:'2026-08-28',ref:'old-db-paging',amount:100});
  assert.ok(oldDbFirst.result);
  const oldDbRepeat=await pageCollection(db,oldDbWriter,{run:11491,date:'2026-08-28',ref:'old-db-paging',amount:100,
    alternateShape:true});
  assert.equal(oldDbRepeat.saved.updatedCount,0);
  assert.ok(oldDbRepeat.result);
  const oldDbFailed=await pageCollection(db,oldDbWriter,{run:11492,date:'2026-08-28',ref:'old-db-paging',amount:80});
  assert.equal(oldDbFailed.saved.updatedCount,0);
  assert.match(oldDbFailed.error.message,/payment_snapshot_amount_mismatch/);
  t.diagnostic('Prior database: unchanged paging header reconciled successfully; optional witness RPC absent on rejected repeat');
  const before=await measureReconciliation(db);
  await db.query('delete from pos_sales_receipt_payments where receipt_id between 10000 and 10099');
  await db.query('delete from pos_sales_receipts where id between 10000 and 10099');
  const historical={clean:'2026-08-20',oldDrift:'2026-08-21',ledger:'2026-08-22',off:'2026-08-24',oldLedger:'2026-08-25'};
  for (const [i,oldDate] of Object.values(historical).entries()) await historicalClose(db,oldDate,11000+i);
  await addManualSale(db,historical.oldDrift,11101);
  await ledgerChange(db,historical.oldLedger,()=>db.query(`update ledger_transactions set amount=amount+1
    where source_key=$1`,[`pos:${historical.oldLedger}:cash`]));
  await db.query(`with tx as (
    insert into ledger_transactions(operation_id,type,occurred_at,business_date,amount,memo,created_by,confirmed_by)
    select gen_random_uuid(),'opening',now(),'2026-08-26',100,'qa-final-perf',1,1 from generate_series(1,300) returning id
  ) insert into ledger_movements(transaction_id,fund_account_id,amount)
  select tx.id,f.id,100 from tx cross join ledger_fund_accounts f where f.code='store_cash'`);
  const oldWriters=await measureWriterBoundaries(db,11500);
  await db.exec(salesMigration);
  const newWriters=await measureWriterBoundaries(db,11510);
  t.diagnostic(JSON.stringify({measurements:'median ms, 7 samples',ordinaryLedgerMovements:300,
    writerBoundaries:{before:oldWriters,after:newWriters}}));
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
    await db.exec(readMigration('20261218101720_notification_push_device_preferences.sql'));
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
    const [{result: {items:[originalClaim]}}]=(await db.query(
      'select notification_push_claim_v1(null,1,120) result')).rows;
    assert.ok(originalClaim);
    assert.equal(Number(originalClaim.notificationId),first.id);
    assert.deepEqual((await db.query('select notification_push_claim_v1(null,1,120) result')).rows[0].result.items,[]);
    await db.query(`select notification_push_report_v1($1,$2,'retry',503,30,'push_service_error')`,
      [originalClaim.deliveryId,originalClaim.claimToken]);
    await db.query("update notification_private.push_runtime set recovery_started_at='-infinity'");
    assert.deepEqual((await db.query('select notification_push_claim_v1(null,1,120) result')).rows[0].result.items,[]);
    await db.query("update notification_private.push_deliveries set next_attempt_at=now() where id=$1",[originalClaim.deliveryId]);
    const [{result: {items:[claim]}}]=(await db.query('select notification_push_claim_v1(null,1,120) result')).rows;
    assert.ok(claim);
    assert.equal(claim.deliveryId,originalClaim.deliveryId);
    assert.notEqual(claim.claimToken,originalClaim.claimToken);
    const ready=async()=> (await db.query('select notification_sales_push_ready_v1($1,$2) result',
      [claim.deliveryId,claim.claimToken])).rows[0].result.send;
    const combined=async()=> (await db.query('select notification_push_device_preference_ready_v1($1,$2) result',
      [claim.deliveryId,claim.claimToken])).rows[0].result.send;
    const preference=async enabled => (await db.query(`select notification_push_device_preferences_v1(
      5,1000,now()+interval '1 day',$1,1,$2,1000,1,$3,$4) result`,
      ['s'.repeat(43),'n'.repeat(22),payment,enabled])).rows[0].result;
    assert.equal(claim.checkDevicePreference,true);
    assert.equal(await ready(),true);
    assert.equal(await combined(),true);
    assert.equal((await preference(false)).status,'ok');
    assert.equal(await combined(),false);
    assert.equal((await preference(true)).status,'ok');
    assert.equal(await combined(),false);
    for (const [minutes, allowed] of [[1,false],[3,true]]) {
      await db.query(`update notification_private.push_device_preferences p
        set blocked_through = n.occurred_at - make_interval(mins => $1)
        from notification_private.notifications n
        where n.id=$2 and p.type_code=n.type_code and p.user_id=5`, [minutes,first.id]);
      assert.equal(await combined(),allowed);
    }
    await db.query(`update users set role='staff' where id=5`);
    assert.equal(await ready(),false);
    assert.equal(await combined(),false);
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

  await t.test('real CUKCUK savePayments keeps rollback and independently proves a rejected batch', async () => {
    const calls=[];
    const writer=receiptWriter(db,calls);
    const day='2000-05-01';
    const receiptEvents=async id=>(await events(db,payment)).filter(e=>e.subject_id===String(id));
    await startRun(db,12001,day);
    let snapshot=await saveCollectionHeader(db,writer,{id:12001,date:day,amounts:[30,40]});
    assert.deepEqual(await receiptEvents(12001),[]);
    await assert.rejects(writer.savePayments(snapshot.rows,[snapshot.ref],{syncRunId:12001,collectionComplete:true}),
      /payment_snapshot_amount_mismatch/);
    assert.deepEqual(calls,['reconcile_sales_receipt_payments_v1','sales_work_record_collection_rejection_v1']);
    assert.deepEqual((await db.query('select amount from pos_sales_receipt_payments where receipt_id=12001')).rows,[]);
    assert.deepEqual(await receiptEvents(12001),[]);
    await finishRun(db,12001,false);
    assert.deepEqual((await receiptEvents(12001)).map(e=>e.status),['open']);
    await startRun(db,12002,day);
    snapshot=await saveCollectionHeader(db,writer,{id:12001,date:day,amounts:[60,40]});
    await writer.savePayments(snapshot.rows,[snapshot.ref],{syncRunId:12002,collectionComplete:true});
    assert.equal((await receiptEvents(12001))[0].status,'open');
    await finishRun(db,12002,true);
    assert.deepEqual((await receiptEvents(12001)).map(e=>e.status),['resolved']);
    await startRun(db,12003,day);
    snapshot=await saveCollectionHeader(db,writer,{id:12001,date:day,amounts:[50,40]});
    await assert.rejects(writer.savePayments(snapshot.rows,[snapshot.ref],{syncRunId:12003,collectionComplete:true}),
      /payment_snapshot_amount_mismatch/);
    assert.equal((await db.query('select sum(amount)::int n from pos_sales_receipt_payments where receipt_id=12001')).rows[0].n,100);
    await finishRun(db,12003,false);
    assert.deepEqual((await receiptEvents(12001)).map(e=>e.status),['resolved','open']);

    for (const scenario of ['ambiguous','partial','old-db','OFF','witness-failed']) {
      const id=12010+['ambiguous','partial','old-db','OFF','witness-failed'].indexOf(scenario);
      if (scenario==='OFF') await setPolicy(db,payment,false);
      if (scenario==='witness-failed') await db.exec(`create function sales_work_private.qa_fail() returns trigger language plpgsql
        as $$ begin raise exception 'synthetic unavailable witness'; end $$;
        create trigger qa_fail before insert on sales_work_private.collection_payment_evidence
        for each row execute function sales_work_private.qa_fail()`);
      await startRun(db,id,day);
      snapshot=await saveCollectionHeader(db,writer,{id,date:day,amounts:[30,40],
        ids:scenario==='ambiguous'?['duplicate','duplicate']:undefined});
      if (scenario==='OFF') await setPolicy(db,payment,true);
      const client=scenario==='old-db'?receiptWriter(db,[],{missing:true}):writer;
      await assert.rejects(client.savePayments(snapshot.rows,[snapshot.ref],{syncRunId:id,collectionComplete:scenario!=='partial'}),
        /payment_snapshot_amount_mismatch/);
      await finishRun(db,id,false);
      assert.deepEqual(await receiptEvents(id),[],scenario);
      if (scenario==='witness-failed') await db.exec('drop trigger qa_fail on sales_work_private.collection_payment_evidence');
    }
  });

  await t.test('successful collection promotes a newly verified candidate and coalesces the deferred checks',async()=>{
    const id=12020, day='2000-05-02';
    const writer=receiptWriter(db,[]);
    await startRun(db,id,day);
    const snapshot=await saveCollectionHeader(db,writer,{id,date:day,amounts:[60,40]});
    await writer.savePayments(snapshot.rows,[snapshot.ref],{syncRunId:id,collectionComplete:true});
    await db.query('begin');
    await db.query(`update pos_sales_receipt_payments set payment_name='Khác' where receipt_id=$1`,[id]);
    await db.query(`update pos_sales_receipt_payments set payment_type=7 where receipt_id=$1`,[id]);
    assert.equal((await db.query('select count(*)::int n from sales_work_private.payment_checks')).rows[0].n,1);
    await db.query('commit');
    assert.equal((await events(db,payment)).some(e=>e.subject_id===String(id)),false);
    await finishRun(db,id,true);
    assert.equal((await events(db,payment)).find(e=>e.subject_id===String(id)).status,'open');
  });

  await t.test('pre-install closures require a witnessed new financial or Ledger variance',async()=>{
    const dayEvents=async day=>(await events(db,close)).filter(e=>e.subject_id===day);
    const openDate=async day=>observe(db,day,await probe(db,day),(await sqlSource(db,day)).sourceSnapshot);
    for(const day of Object.values(historical)) {
      assert.equal(await probe(db,day),null);
      assert.deepEqual(await dayEvents(day),[]);
    }
    await db.query(`update pos_sales_receipts set updated_at=now() where id=11000`);
    assert.equal(await probe(db,historical.clean),null);
    const cashKey=day=>`pos:${day}:cash`;
    await db.query(`update pos_sales_receipt_payments set payment_name='Chuyển khoản' where receipt_id=11000`);
    await openDate(historical.clean);
    assert.deepEqual((await dayEvents(historical.clean)).map(e=>e.status),['open']);
    const staleFence=await probe(db,historical.clean);
    await db.query(`update pos_sales_receipt_payments set payment_name='Tiền mặt' where receipt_id=11000`);
    const clearedSource=(await sqlSource(db,historical.clean)).sourceSnapshot;
    await openDate(historical.clean);
    await addManualSale(db,historical.clean,12201);
    await openDate(historical.clean);
    await observe(db,historical.clean,staleFence,clearedSource);
    assert.deepEqual((await dayEvents(historical.clean)).map(e=>e.status),['resolved','open']);
    await addManualSale(db,historical.oldDrift,12202);
    await openDate(historical.oldDrift);
    assert.deepEqual(await dayEvents(historical.oldDrift),[]);
    await setPolicy(db,close,false);
    await addManualSale(db,historical.off,12203);
    await setPolicy(db,close,true);
    await openDate(historical.off);
    assert.deepEqual(await dayEvents(historical.off),[]);
    await ledgerChange(db,historical.ledger,async()=>{
      await db.query(`update ledger_transactions set source_fingerprint=repeat('b',64) where source_key=$1`,[cashKey(historical.ledger)]);
      assert.equal((await db.query('select count(*)::int n from sales_work_private.ledger_checks')).rows[0].n,0);
      await db.query(`update ledger_movements set amount=amount-1 where transaction_id=(
        select id from ledger_transactions where source_key=$1)`,[cashKey(historical.ledger)]);
      await db.query(`update ledger_transactions set amount=amount-1 where source_key=$1`,[cashKey(historical.ledger)]);
      assert.equal((await db.query('select count(*)::int n from sales_work_private.ledger_checks')).rows[0].n,1);
    });
    assert.deepEqual((await dayEvents(historical.ledger)).map(e=>e.status),['open']);
    await ledgerChange(db,historical.oldLedger,()=>db.query(`update ledger_transactions set amount=amount+1
      where source_key=$1`,[cashKey(historical.oldLedger)]));
    assert.deepEqual(await dayEvents(historical.oldLedger),[]);
  });

  await t.test('native advisory contention drops an unproven onset, then recovery keeps a proven generation',async()=>{
    const block=await connect(db.name);
    const id=12220, day='2000-05-03';
    await addManualSale(db,day,id);
    const rows=async()=>(await events(db,payment)).filter(e=>e.subject_id===String(id));
    const set=amount=>db.query('update pos_sales_receipt_payments set amount=$1 where receipt_id=$2',[amount,id]);
    try {
      await block.query('begin');
      await block.query(`select pg_advisory_xact_lock(hashtextextended('sales.payment_mismatch:'||$1::bigint,0))`,[id]);
      await set(600);
      await block.query('commit');
      await set(610);
      assert.deepEqual(await rows(),[]);
      await set(700);
      await db.exec(`create function sales_work_private.qa_drop_incident() returns trigger language plpgsql
        as $$ begin raise exception 'synthetic unavailable incident'; end $$;
        create trigger qa_drop_incident before insert on sales_work_private.incidents
        for each row execute function sales_work_private.qa_drop_incident()`);
      await set(615);
      await db.exec('drop trigger qa_drop_incident on sales_work_private.incidents');
      await set(617);
      assert.deepEqual(await rows(),[]);
      await set(700);
      await block.query('begin');
      await block.query('select pg_advisory_xact_lock(20261126,1)');
      await set(620);
      assert.deepEqual(await rows(),[]);
      const [{generation}]=(await db.query(`select generation from sales_work_private.incidents where
        type_code=$1 and subject_id=$2 and resolved_at is null`,[payment,String(id)])).rows;
      await block.query('commit');
      await set(630);
      assert.match((await rows())[0].dedupe_key,new RegExp(generation+'$'));
      await set(700);
      await set(640);
      assert.deepEqual((await rows()).map(e=>e.status),['resolved','open']);
    } finally {
      await block.query('rollback');
    }
  });

  await t.test('new Ledger reason stays in the existing day generation until both reasons clear',async()=>{
    const day=historical.clean;
    const rows=async()=>(await events(db,close)).filter(e=>e.subject_id===day);
    const key=`pos:${day}:cash`;
    const ledgerAmount=sign=>ledgerChange(db,day,()=>db.query(
      'update ledger_transactions set amount=amount+$2 where source_key=$1',[key,sign]));
    const last=(await rows()).at(-1);
    await ledgerAmount(1);
    await db.query('update pos_sales_receipts set is_canceled=true where id=12201');
    await observe(db,day,await probe(db,day),(await sqlSource(db,day)).sourceSnapshot);
    const carrying=(await rows()).at(-1);
    assert.equal(carrying.id,last.id);
    assert.equal(carrying.status,'open');
    await ledgerAmount(-1);
    assert.equal((await rows()).at(-1).status,'resolved');
  });

  await t.test('paging-with-detail retains the header across OFF, recovery, relapse and a real method drift',async()=>{
    const day='2026-08-27',ref='paging-no-header-write';
    const writer=receiptWriter(db,[]);
    const collect=(run,amount,options={})=>pageCollection(db,writer,{run,date:day,ref,amount,...options});
    await setPolicy(db,close,true);
    await setPolicy(db,payment,true);
    const first=await collect(13101,100);
    assert.equal(first.saved.createdCount,1);
    await addManualSale(db,day,13110);
    assert.equal((await closeAfterSync(db,day,{run:13101})).status,'closed');
    const readHeader=async()=>(await db.query(`select raw_json,synced_at,updated_at,xmin::text version
      from pos_sales_receipts where id=$1`,[first.receiptId])).rows[0];
    const original=await readHeader();
    const originalFingerprint=(await sqlSource(db,day)).sourceFingerprint;
    const readEvents=async()=>(await events(db,payment)).filter(e=>e.subject_id===String(first.receiptId));
    const repeat=await collect(13102,100,{alternateShape:true});
    assert.equal(repeat.saved.updatedCount,0);
    assert.deepEqual(await readHeader(),original);
    assert.equal((await sqlSource(db,day)).sourceFingerprint,originalFingerprint);
    assert.equal(await probe(db,day),null);
    await setPolicy(db,payment,false);
    for(const run of [13103,13104]) {
      const bad=await collect(run,80);
      assert.equal(bad.saved.updatedCount,0);
      assert.match(bad.error.message,/payment_snapshot_amount_mismatch/);
      assert.deepEqual(await readEvents(),[]);
      await setPolicy(db,payment,true);
    }
    const recovered=await collect(13105,100);
    assert.ok(recovered.result);
    assert.deepEqual(await readEvents(),[]);
    const relapse=await collect(13106,75);
    assert.match(relapse.error.message,/payment_snapshot_amount_mismatch/);
    assert.deepEqual((await readEvents()).map(e=>e.status),['open']);
    await db.query('update sales_work_private.payment_baselines set expected=null where receipt_id=13110');
    const changed=await collect(13107,100,{name:'Chuyển khoản'});
    assert.equal(changed.saved.updatedCount,0);
    assert.ok(changed.result);
    assert.deepEqual(await readHeader(),original);
    assert.deepEqual((await readEvents()).map(e=>e.status),['resolved']);
    const confirmed=(await db.query('select expected from sales_work_private.payment_baselines where receipt_id=$1',
      [first.receiptId])).rows[0].expected.map(Number);
    assert.deepEqual(confirmed,[100,0,100,0,0]);
    await db.query('update sales_work_private.payment_baselines set expected=null where receipt_id=$1',[first.receiptId]);
    await observe(db,day,await probe(db,day),(await sqlSource(db,day)).sourceSnapshot);
    assert.deepEqual((await events(db,close)).filter(e=>e.subject_id===day),[]);
    const restored=await collect(13109,100,{name:'Chuyển khoản',alternateShape:true});
    assert.equal(restored.saved.updatedCount,0);
    assert.ok(restored.result);
    await observe(db,day,await probe(db,day),(await sqlSource(db,day)).sourceSnapshot);
    assert.deepEqual((await events(db,close)).filter(e=>e.subject_id===day).map(e=>e.status),['open']);
    assert.equal((await closeAfterSync(db,day,{run:13107,reclose:true})).status,'reclosed');
    const stale=await collect(13108,80,{beforeReconcile:id=>db.query(
      'update pos_sales_receipts set updated_at=clock_timestamp() where id=$1',[id])});
    assert.match(stale.error.message,/payment_snapshot_amount_mismatch/);
    assert.deepEqual((await readEvents()).map(e=>e.status),['resolved']);
  });
});
