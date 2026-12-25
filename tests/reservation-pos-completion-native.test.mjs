import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { reservationTables } from '../lib/reservations/policy.ts';
import { BASE, MERGED, PREREQUISITES, RECEIPT_EVIDENCE } from './helpers/pos-open-orders-native-fixture.mjs';
import { rpc, startPushCluster } from './helpers/push-native-pg.mjs';
import { hardening, input, original, users } from './helpers/reservation-hardening-fixture.mjs';

const sql = name => readFileSync(`supabase/migrations/${name}.sql`, 'utf8');
const fix = sql('20261224144027_reservation_pos_completion_revalidation');
const partialScope = sql('20261225081902_reservation_pos_partial_scope');
const [table, moved] = reservationTables;
const bar11 = reservationTables.find(t => t.name === 'BAR11');
const four = reservationTables.find(t => t.name === '4');
const branch = 'branch-fixture';
const scope = `${'a'.repeat(64)}:${branch}`;
const minutes = (at, delta) => new Date(+new Date(at) + delta * 60_000).toISOString();

async function install(db) {
  for (const statement of ['create role postgres superuser nologin', users, original, hardening, PREREQUISITES]) await db.query(statement);
  await db.query(`
    alter table public.pos_sales_receipts add column ref_date timestamptz, add column final_amount numeric,
      add column ref_id text, add column is_modified boolean, add column synced_at timestamptz, add column updated_at timestamptz,
      add column status_changed_at timestamptz, add column inventory_deduction_auto_eligible_at timestamptz;
    create table public.pos_sales_sync_runs(id bigint primary key, source text, branch_id text, business_date date,
      status text, source_complete boolean, error_message text, started_at timestamptz, finished_at timestamptz, request_params jsonb);
    create function public.store_business_date_for_timestamp_v1(p_at timestamptz) returns date language sql
      stable as $$ select reservation_private.business_date(p_at) $$;
    create schema table_operations_private;
    create table table_operations_private.catalog(table_id uuid primary key, table_name text, branch_id text);
  `);
  for (const statement of [
    BASE, RECEIPT_EVIDENCE, MERGED,
    sql('20261102113150_pos_reliable_cukcuk_ingestion').split('create table pos_ingest_private.snapshots')[0],
    sql('20261102113150_pos_reliable_cukcuk_ingestion').match(/create function public\.pos_ingest_claim[\s\S]+?\$\$;/)[0],
    sql('20261119080000_pos_open_orders_vanished_quarantine'),
    sql('20261119144531_pos_open_orders_last_verified_table'),
    sql('20261125123044_pos_open_orders_merge_links'),
    sql('20261223171323_pos_open_orders_merge_retry'),
    sql('20261125134901_tables_merge_link_evidence').match(/create function table_operations_private\.merge_link_receipt_v1[\s\S]+?\$\$;/)[0],
    sql('20261224133143_reservation_duration_and_overlap_review'),
    sql('20261224133508_reservation_pos_reconciliation'),
  ]) await db.query(statement);
  for (const t of [table, moved, bar11, four]) await db.query('insert into table_operations_private.catalog values ($1,$2,$3)', [t.id,t.name,branch]);
}

async function run(db, day, finished, { freshOrder, status = 'committed', baseline } = {}) {
  const id = randomUUID();
  const manifest = { mode:'full', quarantinedCount:0, reservationNewOrders:freshOrder ? [freshOrder] : [],
    reservationBaselineFinishedAt:baseline };
  await db.query(`insert into pos_open_orders_private.runs(id,scope,branch_id,business_date,owner_token,status,
    started_at,lease_until,finished_at,manifest) values($1,$2,$3,$4,$5,$6,$7,$8,$8,$9)`,
  [id,scope,branch,day,randomUUID(),status,minutes(finished,-2),finished,manifest]);
  if ((await db.query("select to_regclass('reservation_private.pos_run_quarantine') as ledger")).rows[0].ledger) {
    await db.query("insert into reservation_private.pos_run_quarantine values ($1,'[]')",[id]);
  }
  return id;
}

async function scenario(db, now, { arrive = true, assignedTable = table } = {}) {
  const { business_date:day } = (await db.query('select reservation_private.business_date($1)::text as business_date', [now])).rows[0];
  const reservedAt = minutes(now, -15);
  const orderAt = minutes(now, -14);
  const snapshotAt = minutes(now, -11);
  const paidAt = minutes(now, -8);
  const res = (await rpc(db,'reservation_create_v1',[4,JSON.stringify(input({ reservedAt }))])).reservation;
  const assigned = (await rpc(db,'reservation_link_table_v1',[4,res.id,res.version,assignedTable.id])).reservation;
  await rpc(db,'reservation_transition_v1',[4,res.id,assigned.version,'confirmed',null]);
  await db.query('update reservation_private.reservations set confirmed_at=$2 where id=$1',[res.id,minutes(now,-30)]);
  await db.query('update reservation_private.reservation_table_links set linked_at=$2 where reservation_id=$1',[res.id,minutes(now,-30)]);
  if (!arrive) return { id:res.id, day, orderAt, paidAt, now };
  const baseline = minutes(now,-16);
  await run(db,day,baseline);
  const order = { orderId:'order-a',orderDate:orderAt,tableName:assignedTable.name };
  const orderRun = await run(db,day,snapshotAt,{freshOrder:order,baseline});
  await db.query(`insert into pos_open_orders_private.orders(scope,business_date,order_id,status,status_class,order_date,
    table_name,total_amount,has_lines,run_id,observed_at) values($1,$2,'order-a',1,'open',$3,$4,100,true,$5,$6)`,
  [scope,day,orderAt,assignedTable.name,orderRun,snapshotAt]);
  assert.equal((await db.query('select reservation_private.pos_arrive(r) n from pos_open_orders_private.runs r where id=$1',[orderRun])).rows[0].n,1);
  return { id:res.id, day, orderAt, orderRun, paidAt, now };
}

async function observeOrder(db,s,finish,{ paid = false, move = false } = {}) {
  const id = await run(db,s.day,finish);
  await db.query(`update pos_open_orders_private.orders set run_id=$1,observed_at=$2,status=$3,status_class=$4,
    table_name=$5,has_lines=$6,last_table_name=$7,last_table_observed_at=$8 where scope=$9 and business_date=$10`,
  [id,finish,paid?4:1,paid?'paid_candidate':'open',paid?null:table.name,!paid,move?moved.name:null,move?finish:null,scope,s.day]);
  return id;
}

function header(s, extra = {}) {
  return { id:20,ref_id:'receipt-a',ref_date:s.paidAt,final_amount:100,order_id:'order-a',table_name:table.name, ...extra };
}

async function receipt(db,s,tableName=table.name,orderId='order-a',syncedAt=s.paidAt) {
  await db.query(`insert into public.pos_sales_receipts(id,source,branch_id,business_date,ref_id,ref_date,final_amount,
    total_amount,payment_status,is_canceled,raw_json,synced_at,updated_at)
    values(20,'cukcuk',$1,$2,'receipt-a',$3,100,100,3,false,$4,$5,$5)`,
  [branch,s.day,s.paidAt,{OrderId:orderId,TableName:tableName},syncedAt]);
}

async function startSale(db,s,id,at) {
  await db.query(`insert into public.pos_sales_sync_runs(id,source,branch_id,business_date,status,started_at,request_params)
    values($1,'cukcuk',$2,$3,'running',$4,'{}')`,[id,branch,s.day,at]);
}

async function finishSale(db,s,id,at,observations=[header(s)],complete=true,observedAt=minutes(at,-0.25)) {
  await db.query(`update public.pos_sales_sync_runs set status='success',source_complete=$2,finished_at=$3,request_params=$4 where id=$1`,
  [id,complete,at,{reservationReceiptObservations:observations,reservationReceiptObservedAt:observedAt}]);
  return (await db.query('select request_params from public.pos_sales_sync_runs where id=$1',[id])).rows[0].request_params;
}

const revalidate = async (db,s,now=s.now) => (await db.query(
  'select reservation_private.pos_revalidate_day($1,$2,$3) n',[scope,s.day,now])).rows[0].n;
const status = async (db,s) => (await db.query('select status,version from reservation_private.reservations where id=$1',[s.id])).rows[0];
const assignments = async (db,s) => (await db.query(`select id::int,table_id,released_by::int,system_released,
  released_at is null active from reservation_private.reservation_table_links where reservation_id=$1 order by id`,[s.id])).rows;

async function clear(db) {
  // Reset only the disposable fixture. The append-only trigger is active in every test.
  await db.query(`alter table reservation_private.reservation_events disable trigger reservation_events_no_truncate;
    truncate reservation_private.reservations, public.pos_sales_receipts, public.pos_sales_sync_runs,
      pos_open_orders_private.orders, pos_open_orders_private.runs, pos_ingest_private.runs cascade;
    alter table reservation_private.reservation_events enable trigger reservation_events_no_truncate`);
}

// Only the fixture clock is moved to replay the protected previous business-day boundary.
// All quarantine decisions and attestations below are made by the public commit RPC.
async function collect(db, service, day, finished, orders, extra = {}) {
  const id = randomUUID(), owner = randomUUID();
  await db.query(`insert into pos_open_orders_private.runs(id,scope,branch_id,business_date,owner_token,status,started_at,lease_until)
    values($1,$2,$3,$4,$5,'collecting',$6,clock_timestamp()+interval '3 minutes')`,
  [id,scope,branch,day,owner,minutes(finished,-2)]);
  const manifest = {mode:'full',reservationScopeVersion:1,quarantinedCount:orders.filter(o=>o.quarantineReason).length,...extra};
  const result = await rpc(service,'pos_open_orders_commit',[id,owner,JSON.stringify(manifest),JSON.stringify(orders)]);
  await db.query('update pos_open_orders_private.runs set finished_at=$2 where id=$1',[id,finished]);
  return {id,owner,result,manifest};
}

const openOrder = (s,orderId,tableName,orderDate=s.orderAt) => ({orderId,tableName,orderDate,businessDate:s.day,
  status:1,statusClass:'open',totalAmount:100,lines:[]});
const quarantine = order => ({...order,quarantineReason:'vanished_unconfirmed'});
const arriveFrom = async (db,id) => (await db.query(
  'select reservation_private.pos_arrive(r) n from pos_open_orders_private.runs r where id=$1',[id])).rows[0].n;

async function receiptForQuarantine(db,s,tableName) {
  await db.query(`insert into public.pos_sales_receipts(id,source,branch_id,business_date,ref_id,ref_date,final_amount,
    total_amount,payment_status,is_canceled,raw_json,synced_at,updated_at)
    values(21,'cukcuk',$1,$2,'unconfirmed-receipt',$3,100,100,4,true,$4,$3,$3)`,
  [branch,s.day,s.paidAt,{OrderId:'vanished',TableName:tableName}]);
}

test('reservation receipt timestamp compatibility with the production update trigger', { timeout:60_000 }, async t => {
  const cluster = await startPushCluster('reservation-pos-timestamp', { bare:true });
  const { admin:db } = cluster;
  try {
    await install(db);
    await db.query(fix);
    const writer = await cluster.connect(null);
    await db.query(`
      create function public.set_pos_sales_updated_at() returns trigger language plpgsql as $$
      begin new.updated_at=now(); return new; end $$;
      create trigger trg_pos_sales_receipts_updated_at before update on public.pos_sales_receipts
      for each row execute function public.set_pos_sales_updated_at();

      -- Resolve the same trigger's now() at deterministic fixture times for the 03:00 boundary.
      create schema timestamp_fixture;
      create function timestamp_fixture.now() returns timestamptz language sql stable as
      $$ select current_setting('timestamp_fixture.clock')::timestamptz $$;
    `);
    for (const connection of [db,writer]) {
      await connection.query("set search_path=timestamp_fixture,pg_catalog,public; set statement_timeout='4s'");
    }
    t.diagnostic((await db.query('select version()')).rows[0].version);
    const clock = (client,at) => client.query("select set_config('timestamp_fixture.clock',$1,false)",[at]);
    const markEligible = (client,observedAt) => client.query(
      'update public.pos_sales_receipts set inventory_deduction_auto_eligible_at=$1 where id=20',[observedAt]);
    const cutoff = '2026-12-21T03:00:00+07:00';
    const regular = '2026-12-20T19:20:00+07:00';

    for (const mode of ['new paid receipt', 'existing unpaid becomes paid', '03:00 final collection']) {
      await t.test(mode, async () => {
        await clear(db);
        const final = mode === '03:00 final collection';
        const s = await scenario(db,final?minutes(cutoff,-2):regular);
        const observedAt = final?minutes(cutoff,1):minutes(regular,-4);
        const markedAt = minutes(observedAt,0.5);
        const finishedAt = minutes(observedAt,1);
        await observeOrder(db,s,final?minutes(cutoff,-7):minutes(regular,-3),{paid:true});
        await startSale(db,s,1,minutes(observedAt,-1));
        if (mode==='new paid receipt') {
          await receipt(db,s,table.name,'order-a',observedAt);
        } else {
          await receipt(db,s);
          await clock(db,minutes(observedAt,-3));
          await db.query('update public.pos_sales_receipts set payment_status=1 where id=20');
          await clock(db,minutes(observedAt,0.25));
          await db.query(`update public.pos_sales_receipts set payment_status=3,
            status_changed_at=$1,synced_at=$1,updated_at=$1 where id=20`,[observedAt]);
        }
        await clock(db,markedAt);
        await markEligible(db,observedAt);
        const persisted=(await db.query('select updated_at,synced_at from public.pos_sales_receipts')).rows[0];
        assert.equal(persisted.updated_at.toISOString(),markedAt);
        assert.equal(persisted.synced_at.toISOString(),observedAt);
        const proof=await finishSale(db,s,1,finishedAt,[header(s,{written_by_run:true})],true,observedAt);
        assert.ok(proof.reservationReceiptVersions?.['20']);
        assert.equal(await revalidate(db,s,final?minutes(cutoff,3):regular),1);
        assert.equal((await status(db,s)).status,'completed');
        assert.equal((await assignments(db,s))[0].system_released,true);
      });
    }

    await t.test('a later generic stamp cannot substitute for the exact collection and payment generation', async () => {
      for (const mode of ['retained', 'older sync', 'newer sync', 'later payment mutation', 'write after finish']) {
        await clear(db);
        const s=await scenario(db,regular);
        const observedAt=minutes(regular,-4);
        const finishedAt=minutes(regular,-2);
        const storedSync=minutes(observedAt,mode==='older sync'?-1:mode==='newer sync'?0.5:0);
        await receipt(db,s,table.name,'order-a',storedSync);
        await observeOrder(db,s,minutes(regular,-3),{paid:true});
        await startSale(db,s,1,minutes(regular,-5));
        await clock(writer,minutes(finishedAt,mode==='write after finish'?0.5:-0.5));
        if (mode==='later payment mutation') {
          await writer.query('update public.pos_sales_receipts set status_changed_at=$1 where id=20',[minutes(observedAt,0.5)]);
        } else {
          await markEligible(writer,observedAt);
        }
        const proof=await finishSale(db,s,1,finishedAt,[header(s,{written_by_run:mode!=='retained'})],true,observedAt);
        assert.equal(proof.reservationReceiptVersions,undefined,mode);
        assert.equal(await revalidate(db,s),0,mode);
      }
    });

    await t.test('receipt writes after capture defer under lock and invalidate the captured row version', async () => {
      await clear(db);
      const s=await scenario(db,regular);
      const observedAt=minutes(regular,-4);
      await receipt(db,s,table.name,'order-a',observedAt);
      await observeOrder(db,s,minutes(regular,-3),{paid:true});
      await startSale(db,s,1,minutes(regular,-5));
      await clock(db,minutes(observedAt,0.5));
      await markEligible(db,observedAt);
      const proof=await finishSale(db,s,1,minutes(regular,-2),[header(s,{written_by_run:true})],true,observedAt);
      assert.ok(proof.reservationReceiptVersions?.['20']);
      await writer.query('begin');
      await clock(writer,minutes(regular,-1));
      await writer.query('update public.pos_sales_receipts set is_canceled=true where id=20');
      assert.equal(await revalidate(db,s),0);
      await writer.query('update public.pos_sales_receipts set is_canceled=false where id=20');
      await writer.query('commit');
      assert.equal(await revalidate(db,s),0);
      assert.equal((await status(db,s)).status,'arrived');
      assert.equal((await assignments(db,s))[0].active,true);
    });
  } finally {
    await cluster.stop();
  }
});

test('reservation POS completion on real PostgreSQL', { timeout:60_000 }, async t => {
  const cluster = await startPushCluster('reservation-pos-completion', { bare:true });
  const { admin:db } = cluster;
  try {
    await install(db);
    const writer = await cluster.connect(null);
    const service = await cluster.connect('service_role');
    await Promise.all([db,writer,service].map(c=>c.query("set statement_timeout='4s'")));
    t.diagnostic((await db.query('select version()')).rows[0].version);
    const daytime = '2026-12-20T19:20:00+07:00';
    const legacy = await scenario(db,daytime);
    await db.query(fix);
    await db.query(partialScope);

    await t.test('pre-migration POS links are not inferred from their current assignment', async () => {
      await receipt(db,legacy);
      await observeOrder(db,legacy,minutes(daytime,-3),{paid:true});
      await startSale(db,legacy,1,minutes(daytime,-9));
      assert.ok((await finishSale(db,legacy,1,minutes(daytime,-2))).reservationReceiptVersions['20']);
      assert.equal(await revalidate(db,legacy),0);
      assert.equal((await status(db,legacy)).status,'arrived');
    });

    await t.test('release, same-table reassignment and different-table reassignment preserve the new assignment', async () => {
      for (const target of [null,table,moved]) {
        await clear(db);
        const s=await scenario(db,daytime);
        const [originalAssignment]=await assignments(db,s);
        const before=await status(db,s);
        const released=await rpc(db,'reservation_release_table_v1',[4,s.id,before.version,originalAssignment.id,'fixture']);
        assert.equal(released.status,'ok');
        if (target) assert.equal((await rpc(db,'reservation_link_table_v1',[4,s.id,released.reservation.version,target.id])).status,'ok');
        await receipt(db,s);
        await observeOrder(db,s,minutes(daytime,-3),{paid:true});
        await startSale(db,s,1,minutes(daytime,-9));
        await finishSale(db,s,1,minutes(daytime,-2));
        assert.equal(await revalidate(db,s),0);
        assert.equal((await status(db,s)).status,'arrived');
        const links=await assignments(db,s);
        assert.equal(links[0].released_by,4);
        if (target) assert.deepEqual([links[1].active,links[1].table_id],[true,target.id]);
      }
    });

    await t.test('a concurrent staff release and reassignment wins before automatic release', async () => {
      await clear(db);
      const s=await scenario(db,daytime);
      await receipt(db,s);
      await observeOrder(db,s,minutes(daytime,-3),{paid:true});
      await startSale(db,s,1,minutes(daytime,-9));
      await finishSale(db,s,1,minutes(daytime,-2));
      const [originalAssignment]=await assignments(db,s);
      const before=await status(db,s);
      await writer.query('begin');
      const released=await rpc(writer,'reservation_release_table_v1',[4,s.id,before.version,originalAssignment.id,'fixture']);
      assert.equal(released.status,'ok');
      assert.equal((await rpc(writer,'reservation_link_table_v1',[4,s.id,released.reservation.version,table.id])).status,'ok');
      assert.equal(await revalidate(db,s),0);
      await writer.query('commit');
      assert.equal(await revalidate(db,s),0);
      assert.equal((await assignments(db,s))[1].active,true);
    });

    await t.test('same POS OrderId move releases exactly the attested assignment after both collections align', async () => {
      await clear(db);
      const s=await scenario(db,new Date().toISOString());
      await receipt(db,s,moved.name);
      await startSale(db,s,1,minutes(s.now,-9));
      await finishSale(db,s,1,minutes(s.now,-4),[header(s,{table_name:moved.name})]);
      assert.equal((await rpc(service,'reservation_pos_reconcile_v1',[scope,null,1])).changed,0);
      await observeOrder(db,s,minutes(s.now,-3));
      assert.equal(await revalidate(db,s),0,'a later still-open snapshot contradicts the receipt');
      const id=await observeOrder(db,s,minutes(s.now,-1),{paid:true,move:true});
      assert.equal((await rpc(service,'reservation_pos_reconcile_v1',[scope,id,null])).changed,1);
      const [released]=await assignments(db,s);
      assert.deepEqual([released.table_id,released.active,released.released_by,released.system_released],[table.id,false,null,true]);
      const audit=(await db.query(`select changes from reservation_private.reservation_events
        where reservation_id=$1 and to_status='completed'`,[s.id])).rows[0].changes;
      assert.equal(audit.assignmentId,released.id);
      assert.equal((await rpc(service,'reservation_pos_reconcile_v1',[scope,null,1])).changed,0);
    });

    await t.test('only observed paid rows from the latest complete run can close', async () => {
      await clear(db);
      const s=await scenario(db,daytime);
      await receipt(db,s);
      await observeOrder(db,s,minutes(daytime,-2),{paid:true});
      await startSale(db,s,1,minutes(daytime,-9));
      assert.deepEqual(await finishSale(db,s,1,minutes(daytime,-4),[header(s,{order_id:'other'})]),{});
      assert.equal(await revalidate(db,s),0);
      await startSale(db,s,2,minutes(daytime,-3.5));
      assert.deepEqual(await finishSale(db,s,2,minutes(daytime,-3),[header(s)],false),{});
      assert.equal(await revalidate(db,s),0);
      await startSale(db,s,3,minutes(daytime,-2));
      assert.ok((await finishSale(db,s,3,minutes(daytime,-1))).reservationReceiptVersions['20']);
      assert.equal(await revalidate(db,s),1);
    });

    await t.test('existing verified merge requires observation of its exact surviving receipt', async () => {
      await clear(db);
      const s=await scenario(db,daytime);
      const combined=`${table.name}, ${moved.name}`;
      await receipt(db,s,combined,'order-b');
      const runId=await observeOrder(db,s,minutes(daytime,-3),{paid:true});
      await db.query(`insert into pos_open_orders_private.orders(scope,business_date,order_id,status,status_class,order_date,
        total_amount,has_lines,run_id,observed_at) values($1,$2,'order-b',4,'paid_candidate',$3,100,false,$4,$5)`,
      [scope,s.day,s.orderAt,runId,minutes(daytime,-3)]);
      await db.query(`update pos_open_orders_private.orders set closure_receipt_id=20,closure_confirmed_at=$1,
        closure_merged_into_order_id='order-b',merge_target_order_id='order-b',merge_linked_at=$1,merge_target_table=$2
        where order_id='order-a'`,[s.paidAt,combined]);
      await startSale(db,s,1,minutes(daytime,-9));
      await finishSale(db,s,1,minutes(daytime,-4),[header(s)]);
      assert.equal(await revalidate(db,s),0);
      await startSale(db,s,2,minutes(daytime,-2));
      await finishSale(db,s,2,minutes(daytime,-1),[header(s,{order_id:'order-b',table_name:combined})]);
      assert.equal(await revalidate(db,s),1);
    });

    await t.test('concurrent cancellation, reissue, and newer run claims safely defer', async () => {
      await clear(db);
      const s=await scenario(db,daytime);
      await receipt(db,s);
      await observeOrder(db,s,minutes(daytime,-2),{paid:true});
      await startSale(db,s,1,minutes(daytime,-9));
      await finishSale(db,s,1,minutes(daytime,-4));
      await writer.query('begin');
      await writer.query('update public.pos_sales_receipts set is_canceled=true where id=20');
      assert.equal(await revalidate(db,s),0,'receipt write holds a real lock');
      await writer.query('commit');
      await db.query('update public.pos_sales_receipts set is_canceled=false where id=20');
      assert.equal(await revalidate(db,s),0,'restored values cannot reuse the earlier row version');
      await startSale(db,s,2,minutes(daytime,-3.5));
      await finishSale(db,s,2,minutes(daytime,-3));
      await writer.query('begin');
      await startSale(writer,s,3,minutes(daytime,-2));
      assert.equal(await revalidate(db,s),0,'uncommitted sales claim holds a real lock');
      await writer.query('commit');
      assert.equal(await revalidate(db,s),0,'committed running claim still defers');
      await db.query(`insert into public.pos_sales_receipts(id,source,branch_id,business_date,ref_id,ref_date,final_amount,
        total_amount,payment_status,is_canceled,raw_json,synced_at,updated_at)
        select 21,source,branch_id,business_date,'receipt-reissue',ref_date,final_amount,total_amount,
          3,false,raw_json,synced_at,updated_at from public.pos_sales_receipts where id=20`);
      await finishSale(db,s,3,minutes(daytime,-1),[header(s),header(s,{id:21,ref_id:'receipt-reissue'})]);
      assert.equal(await revalidate(db,s),0,'a complete collection of two receipt identities is still ambiguous');
      assert.equal((await status(db,s)).status,'arrived');
    });

    await t.test('alternate collection cannot reuse older legacy sales evidence', async () => {
      await clear(db);
      const s=await scenario(db,daytime);
      await receipt(db,s);
      await observeOrder(db,s,minutes(daytime,-2),{paid:true});
      await startSale(db,s,1,minutes(daytime,-9));
      await finishSale(db,s,1,minutes(daytime,-4));
      const id=randomUUID();
      await writer.query('begin');
      const claim=await rpc(writer,'pos_ingest_claim',[id,randomUUID(),scope,branch,s.day,minutes(daytime,-90),daytime]);
      assert.equal(claim.status,'collecting');
      await writer.query('update pos_ingest_private.runs set started_at=$2,lease_until=$3 where id=$1',[id,minutes(daytime,-2),minutes(daytime,5)]);
      assert.equal(await revalidate(db,s),0,'writer holds the claim transaction');
      await writer.query('commit');
      assert.equal(await revalidate(db,s),0,'alternate run is collecting before publishing a sales run');
      await db.query("update pos_ingest_private.runs set status='failed' where id=$1",[id]);
      assert.equal(await revalidate(db,s),0,'a newer alternate run may have invalidated the previous evidence');
      await startSale(db,s,2,minutes(daytime,-1.5));
      await finishSale(db,s,2,minutes(daytime,-0.5));
      assert.equal(await revalidate(db,s),1,'newer complete legacy evidence can be used again');
    });

    await t.test('03:00 final evidence survives lock contention and can be reused by the next natural run', async () => {
      await clear(db);
      const cutoff='2026-12-21T03:00:00+07:00';
      const s=await scenario(db,minutes(cutoff,-2));
      await receipt(db,s);
      const order=openOrder(s,'order-a',table.name);
      const vanished=openOrder(s,'vanished',bar11.name,minutes(cutoff,-25));
      await collect(db,service,s.day,minutes(cutoff,-11),[order,vanished]);
      const finalOrders=await collect(db,service,s.day,minutes(cutoff,-7),
        [{...order,status:4,statusClass:'paid_candidate',tableName:null,lines:null},quarantine(vanished)]);
      assert.equal(finalOrders.result.reservationScopeReady,true);
      await startSale(db,s,1,minutes(cutoff,-2));
      await finishSale(db,s,1,minutes(cutoff,-0.5));
      assert.equal(await revalidate(db,s,minutes(cutoff,1)),0,'pre-cutoff finish cannot serve as final evidence');
      await startSale(db,s,2,cutoff);
      await finishSale(db,s,2,minutes(cutoff,2));
      await writer.query('begin');
      await writer.query('select id from reservation_private.reservations where id=$1 for update',[s.id]);
      assert.equal(await revalidate(db,s,minutes(cutoff,3)),0);
      await writer.query('commit');
      assert.equal(await revalidate(db,s,minutes(cutoff,24*60)),0,'only the previous business day is eligible');
      assert.equal(await revalidate(db,s,minutes(cutoff,14*60)),1,'next existing collection can recheck exact prior final proof');
      assert.equal((await status(db,s)).status,'completed');
    });

    await t.test('BAR11 holds only its own arrival; independent arrival is audited once', async () => {
      await clear(db);
      const normal=await scenario(db,daytime,{arrive:false});
      const held=await scenario(db,daytime,{arrive:false,assignedTable:bar11});
      const vanished=openOrder(normal,'vanished',bar11.name,minutes(daytime,-25));
      const baseline=minutes(daytime,-16);
      await collect(db,service,normal.day,baseline,[vanished]);
      const fresh=[openOrder(normal,'order-a',table.name),openOrder(held,'order-b',bar11.name)];
      const next=await collect(db,service,normal.day,minutes(daytime,-11),[quarantine(vanished),...fresh],
        {reservationBaselineFinishedAt:baseline,reservationNewOrders:fresh});
      assert.equal(next.result.reservationScopeReady,true);
      await writer.query('begin');
      await writer.query('select id from reservation_private.reservations where id=$1 for update',[normal.id]);
      try { assert.equal(await arriveFrom(db,next.id),0); } finally { await writer.query('rollback'); }
      const retry=await collect(db,service,normal.day,minutes(daytime,-6),[quarantine(vanished),...fresh]);
      assert.equal(await arriveFrom(db,retry.id),1);
      assert.equal(await arriveFrom(db,retry.id),0);
      assert.equal((await status(db,normal)).status,'arrived');
      assert.equal((await status(db,held)).status,'confirmed');
      assert.equal((await db.query("select count(*)::int n from reservation_private.reservation_events where event_type='pos_linked'")).rows[0].n,1);
      assert.equal((await rpc(service,'pos_open_orders_commit',
        [next.id,next.owner,JSON.stringify(next.manifest),JSON.stringify([quarantine(vanished),...fresh])])).replay,true);
    });

    await t.test('independent table 4 completes and releases once with BAR11 quarantined', async () => {
      await clear(db);
      const s=await scenario(db,daytime,{assignedTable:four});
      const order=openOrder(s,'order-a',four.name);
      const vanished=openOrder(s,'vanished',bar11.name,minutes(daytime,-25));
      await collect(db,service,s.day,minutes(daytime,-6),[order,vanished]);
      const paid={...order,status:4,statusClass:'paid_candidate',tableName:null,lines:null};
      const next=await collect(db,service,s.day,minutes(daytime,-3),[paid,quarantine(vanished)]);
      assert.equal(next.result.reservationScopeReady,true);
      await receipt(db,s,four.name);
      await startSale(db,s,1,minutes(daytime,-9));
      await finishSale(db,s,1,minutes(daytime,-2),[header(s,{table_name:four.name})]);
      // Receipt facts can change after the order commit. A linked table addition holds completion.
      await receiptForQuarantine(db,s,`${bar11.name}, ${four.name}`);
      assert.equal(await revalidate(db,s),0);
      await db.query('delete from public.pos_sales_receipts where id=21');
      assert.equal(await revalidate(db,s),1);
      assert.equal(await revalidate(db,s),0);
      assert.equal((await status(db,s)).status,'completed');
      assert.deepEqual((await assignments(db,s)).map(a=>[a.active,a.system_released]),[[false,true]]);
    });

    for (const mode of ['unknown location', 'unknown relation', 'unsupported history', 'baseline affects candidate', 'wrong baseline', 'failed baseline']) {
      await t.test(`arrival holds with ${mode}`, async () => {
        await clear(db);
        const s=await scenario(db,daytime,{arrive:false});
        const vanished=openOrder(s,'vanished',mode==='unknown location' ? null : bar11.name,minutes(daytime,-25));
        const candidate=openOrder(s,'order-a',table.name);
        const baseline=minutes(daytime,-16);
        const prior = await collect(db,service,s.day,minutes(daytime,-20),[vanished]);
        if (mode==='unknown relation') await receiptForQuarantine(db,s,'UNMAPPED');
        if (mode==='baseline affects candidate') await receiptForQuarantine(db,s,`${bar11.name}, ${table.name}`);
        const first = await collect(db,service,s.day,baseline,[quarantine(vanished)]);
        if (mode==='baseline affects candidate') await db.query('delete from public.pos_sales_receipts where id=21');
        if (mode==='unsupported history') await db.query('delete from reservation_private.pos_run_quarantine where run_id=any($1::uuid[])',[[prior.id,first.id]]);
        if (mode==='failed baseline') await run(db,s.day,minutes(daytime,-14),{status:'failed'});
        const orders = mode==='baseline affects candidate' ? [vanished,candidate] : [quarantine(vanished),candidate];
        const current=await collect(db,service,s.day,minutes(daytime,-11),orders,
          {reservationBaselineFinishedAt:mode==='wrong baseline' ? minutes(daytime,-17) : baseline,reservationNewOrders:[candidate]});
        if (['unknown location','unknown relation','unsupported history'].includes(mode)) assert.equal(current.result.reservationScopeReady,false);
        assert.equal(await arriveFrom(db,current.id),0);
        assert.equal((await status(db,s)).status,'confirmed');
      });
    }

    const tableId = name => reservationTables.find(t => t.name === name).id;
    const officeHistory = (await rpc(service,'reservation_create_v1',[4,JSON.stringify(input())])).reservation;
    const legacyOffice = (await rpc(service,'reservation_link_table_v1',[4,officeHistory.id,officeHistory.version,tableId('3')])).reservation;
    await db.query(sql('20261225164439_reservation_auto_registration'));
    await db.query(sql('20261225164607_reservation_replace_tables'));
    assert.equal((await assignments(db,legacyOffice))[0].table_id,tableId('3'));
    const activation = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const candidate = (customerName, partySize, tableNames, bar) => ({customerName, reservedAt:future, partySize, tableNames, bar});
    const delivery = id => ({status:'received', chat_id:'offline', message_id:id, event_name:'message.text.received',
      chat_type:'GROUP', message_text:'synthetic', raw_payload:{}, payload_sha256:'a'.repeat(64),
      message_at:new Date().toISOString()});
    const auto = (client, entry, c, from=activation) => rpc(client,'reservation_zalo_ingest_auto_v1',
      [JSON.stringify(entry), JSON.stringify(c), from]);
    const get = async inbox => (await db.query('select reservation_private.reservation_json(id,true) as r from reservation_private.reservations where source_inbox_id=$1',[inbox])).rows[0]?.r;
    const replace = (who,r,names) => rpc(service,'reservation_replace_tables_v1',[who,r.id,r.version,names.map(tableId)]);
    const names = row => row.tables.map(t => reservationTables.find(v=>v.id===t.tableId).name).sort();

    await t.test('automatic registration, concurrent replay, cutoff and atomic BAR / office assignment', async () => {
      await clear(db);
      const other = await cluster.connect('service_role');
      const entry = delivery('bar-group');
      const [first, second] = await Promise.all([
        auto(service,entry,candidate('Synthetic BAR group',3,['BAR1','BAR2','BAR3'],true)),
        auto(other,entry,candidate('Synthetic BAR group',3,['BAR1','BAR2','BAR3'],true)),
      ]);
      assert.deepEqual([first.status,second.status].sort(),['duplicate','stored']);
      assert.equal(first.inboxId,second.inboxId);
      const group = await get(first.inboxId);
      assert.deepEqual(names(group),['BAR1','BAR2','BAR3']);
      assert.deepEqual([group.status,group.registrationMode,group.confirmedBy],['confirmed','automatic',null]);
      assert.ok(group.confirmedAt);
      const unassigned = await auto(service,delivery('bar-blocked'),candidate('Synthetic blocked BAR',3,['BAR2','BAR4','BAR5'],true));
      assert.deepEqual([(await get(unassigned.inboxId)).status,names(await get(unassigned.inboxId))],['pending',[]]);
      const next = await auto(service,delivery('bar-contiguous'),candidate('Synthetic contiguous BAR',3,[],true));
      assert.deepEqual(names(await get(next.inboxId)),['BAR4','BAR5','BAR6']);
      const ordinary = await auto(service,delivery('ordinary'),candidate('Synthetic ordinary',2,[],false));
      assert.deepEqual(names(await get(ordinary.inboxId)),['1']);
      const office = await auto(service,delivery('office'),candidate('Synthetic office',2,['3'],false));
      assert.deepEqual(names(await get(office.inboxId)),[]);
      const similar = candidate('Synthetic concurrent visit',2,[],false);
      const [sameVisit, competing] = await Promise.all([
        auto(service,delivery('other-message'),similar),
        auto(other,delivery('competing-message'),similar),
      ]);
      assert.deepEqual([await get(sameVisit.inboxId),await get(competing.inboxId)].filter(Boolean).map(names),[['2']]);
      const off = await auto(service,delivery('off'),candidate('Synthetic off',2,[],false),null);
      const old = await auto(service,{...delivery('old'),message_at:minutes(activation,-1)},candidate('Synthetic old',2,[],false));
      assert.equal(await get(off.inboxId),undefined);
      assert.equal(await get(old.inboxId),undefined);
      await assert.rejects(()=>rpc(service,'reservation_link_table_v1',[4,group.id,group.version,tableId('3')]),{code:'23514'});
      const denied = await cluster.connect('authenticated');
      await assert.rejects(()=>auto(denied,delivery('denied'),candidate('Synthetic denied',2,[],false)),{code:'42501'});

      assert.equal((await replace(5,group,['BAR7','BAR8','BAR9'])).status,'forbidden');
      assert.equal((await replace(4,group,['BAR4','BAR8','BAR9'])).status,'table_conflict');
      assert.equal((await replace(4,group,['BAR7','BAR8','3'])).status,'invalid_input');
      assert.deepEqual(names(await get(first.inboxId)),['BAR1','BAR2','BAR3']);
      await db.query("create function reservation_private.fixture_reject_link() returns trigger language plpgsql as $$ begin raise exception 'fixture' using errcode='23514'; end $$; create trigger fixture_reject_link before insert on reservation_private.reservation_table_links for each row execute function reservation_private.fixture_reject_link()");
      try {
        await assert.rejects(()=>replace(4,group,['BAR7','BAR8','BAR9']),{code:'23514'});
        assert.deepEqual((await get(first.inboxId)).tables,group.tables);
      } finally {
        await db.query('drop trigger fixture_reject_link on reservation_private.reservation_table_links; drop function reservation_private.fixture_reject_link()');
      }
      assert.equal((await replace(4,group,['BAR1','BAR8','BAR9'])).status,'ok');
      assert.equal((await replace(4,group,['BAR7','BAR8','BAR9'])).status,'version_conflict');
      const changed = await get(first.inboxId);
      assert.deepEqual(names(changed),['BAR1','BAR8','BAR9']);
      assert.equal(changed.tables.find(t=>t.tableId===tableId('BAR1')).linkId,group.tables.find(t=>t.tableId===tableId('BAR1')).linkId);
      assert.equal((await rpc(service,'reservation_release_table_v1',[4,changed.id,changed.version,changed.tables[0].linkId,''])).status,'invalid_transition');
      const events = (await db.query("select event_type,actor_user_id::int actor,changes from reservation_private.reservation_events where reservation_id=$1 order by id",[group.id])).rows;
      assert.deepEqual(events.map(e=>[e.event_type,e.actor]),[['reservation_auto_created',null],['reservation_auto_assigned',null],['tables_replaced',4]]);
      assert.equal(events.at(-1).changes.tableIds.length,3);
    });

    await t.test('an automation error preserves the inbox and later fresh delivery recovers', async () => {
      await clear(db);
      await db.query("create function reservation_private.fixture_fail() returns trigger language plpgsql as $$ begin raise exception 'fixture'; end $$; create trigger fixture_fail before insert on reservation_private.reservations for each row execute function reservation_private.fixture_fail()");
      const failed = await auto(service,delivery('failed'),candidate('Synthetic failure',2,[],false));
      assert.equal(failed.status,'stored');
      assert.equal(await get(failed.inboxId),undefined);
      assert.equal((await db.query('select status from reservation_private.inbox where id=$1',[failed.inboxId])).rows[0].status,'received');
      await db.query('drop trigger fixture_fail on reservation_private.reservations; drop function reservation_private.fixture_fail()');
      assert.equal((await auto(service,delivery('failed'),candidate('Synthetic failure',2,[],false))).status,'duplicate');
      const next = await auto(service,delivery('recovered'),candidate('Synthetic recovery',2,[],false));
      assert.equal((await get(next.inboxId)).status,'confirmed');
    });

    await t.test('a valid receipt for one BAR seat preserves all active seats and rejects POS-linked replacement', async () => {
      await clear(db);
      const s = await scenario(db,daytime);
      for (const name of ['BAR2','BAR3']) {
        const current = await status(db,s);
        assert.equal((await rpc(service,'reservation_link_table_v1',[4,s.id,current.version,tableId(name)])).status,'ok');
      }
      assert.equal((await replace(4,{id:s.id,...await status(db,s)},['BAR5','BAR6','BAR7','BAR8'])).status,'pos_order_conflict');
      await receipt(db,s);
      await observeOrder(db,s,minutes(daytime,-3),{paid:true});
      await startSale(db,s,1,minutes(daytime,-9));
      await finishSale(db,s,1,minutes(daytime,-2));
      assert.equal(await revalidate(db,s),0);
      assert.equal((await status(db,s)).status,'arrived');
      assert.deepEqual((await assignments(db,s)).map(a=>[a.active,a.system_released]),[[true,false],[true,false],[true,false]]);
    });

    await db.query(sql('20261225171554_reservation_auto_safety_fix'));
    for (const name of ['BAR2','BAR3','1','2']) {
      await db.query('insert into table_operations_private.catalog values ($1,$2,$3) on conflict do nothing',[tableId(name),name,branch]);
    }
    const autoScoped = (client,entry,plan,posScope=scope) => rpc(client,'reservation_zalo_ingest_auto_v2',
      [JSON.stringify(entry),JSON.stringify(plan),activation,posScope]);
    const realDay = async () => (await db.query("select reservation_private.business_date(clock_timestamp())::text d")).rows[0].d;
    const observeOpen = async (day,runId,at,tableName,order='first-seat') => db.query(
      "insert into pos_open_orders_private.orders(scope,business_date,order_id,status,status_class,order_date,table_name,total_amount,has_lines,run_id,observed_at) values ($1,$2,$3,1,'open',$4,$5,100,true,$6,$4)",
      [scope,day,order,at,tableName,runId]);

    await t.test('FIX-01 near planning skips occupied tables and preserves pending on missing, stale, unknown or failed observation', async () => {
      await clear(db);
      const at = new Date().toISOString();
      const day = await realDay();
      const near = (name,tableNames=[]) => ({...candidate(name,2,tableNames,false), reservedAt:minutes(at,1)});
      const missing = await autoScoped(service,delivery('fix-near-missing'),near('Synthetic near missing'));
      assert.deepEqual(names(await get(missing.inboxId)),[]);
      const stale = await run(db,day,minutes(at,-9));
      const staleBooking = await autoScoped(service,delivery('fix-near-stale'),near('Synthetic near stale'));
      assert.deepEqual(names(await get(staleBooking.inboxId)),[]);
      const fresh = await run(db,day,minutes(at,-4));
      await observeOpen(day,fresh,minutes(at,-4),'1','occupied-table-one');
      const booked = await autoScoped(service,delivery('fix-near-skip'),near('Synthetic known observation'));
      assert.deepEqual(names(await get(booked.inboxId)),['2']);
      const explicit = await autoScoped(service,delivery('fix-near-explicit'),near('Synthetic occupied explicit',['1']));
      assert.equal((await get(explicit.inboxId)).status,'pending');
      const missingScope = await autoScoped(service,delivery('fix-near-no-scope'),near('Synthetic no scope'),null);
      assert.deepEqual(names(await get(missingScope.inboxId)),[]);
      const previousAdapter = await auto(service,delivery('fix-near-v1'),near('Synthetic v1 near'));
      assert.deepEqual(names(await get(previousAdapter.inboxId)),[]);
      await observeOpen(day,fresh,minutes(at,-4),'BAR11','known-quarantine');
      await db.query("update pos_open_orders_private.orders set quarantined_at=clock_timestamp() where order_id='known-quarantine'");
      await db.query("update reservation_private.pos_run_quarantine set impact=$2 where run_id=$1",
        [fresh,JSON.stringify([{seed:'known-quarantine',nodes:['o:known-quarantine'],tables:['bar11']}])]);
      const independent = await autoScoped(service,delivery('fix-near-independent'),near('Synthetic independent',['4']));
      assert.deepEqual(names(await get(independent.inboxId)),['4']);
      const affected = await autoScoped(service,delivery('fix-near-quarantined'),{...near('Synthetic quarantined',['BAR11']),partySize:1,bar:true});
      assert.deepEqual(names(await get(affected.inboxId)),[]);
      await observeOpen(day,fresh,minutes(at,-4),null,'unknown-table');
      const unresolved = await autoScoped(service,delivery('fix-near-unknown'),{...near('Synthetic unknown table',['BAR3']),partySize:1,bar:true});
      assert.deepEqual(names(await get(unresolved.inboxId)),[]);
      await db.query("delete from pos_open_orders_private.orders where order_id='unknown-table'");
      await run(db,day,minutes(at,-2),{status:'failed'});
      const failed = await autoScoped(service,delivery('fix-near-failed'),near('Synthetic failed latest',['4']));
      assert.deepEqual(names(await get(failed.inboxId)),[]);
      const far = await autoScoped(service,delivery('fix-far-no-scope'),candidate('Synthetic future unaffected',2,[],false),null);
      assert.equal((await get(far.inboxId)).status,'confirmed');
      assert.notEqual(stale,fresh);
    });

    await t.test('FIX-01 initially assigned BAR group arrives from one clear order and holds partial settlement', async () => {
      await clear(db);
      const live = await autoScoped(service,delivery('fix-bar-arrival'),candidate('Synthetic initial BAR group',3,['BAR1','BAR2','BAR3'],true));
      const ordinary = await autoScoped(service,delivery('fix-independent-arrival'),candidate('Synthetic independent general',2,['4'],false));
      const group = await get(live.inboxId);
      const general = await get(ordinary.inboxId);
      assert.deepEqual(names(group),['BAR1','BAR2','BAR3']);
      assert.ok(group.tables.every(a => a.automatic));
      const orderDate=minutes(future,1), openAt=minutes(future,2), now=minutes(future,12);
      const day=(await db.query('select reservation_private.business_date($1)::text d',[future])).rows[0].d;
      const base=minutes(future,-1);
      await run(db,day,base);
      const orderRun = await run(db,day,openAt,{baseline:base,freshOrder:{orderId:'order-a',tableName:'BAR1',orderDate}});
      await db.query("update pos_open_orders_private.runs set manifest=jsonb_set(manifest,'{reservationNewOrders}',(manifest->'reservationNewOrders') || jsonb_build_array(jsonb_build_object('orderId','order-b','tableName','4','orderDate',$2::text))) where id=$1",[orderRun,orderDate]);
      await observeOpen(day,orderRun,orderDate,'BAR1','order-a');
      await observeOpen(day,orderRun,orderDate,'BAR2','competing-seat');
      await observeOpen(day,orderRun,orderDate,'4','order-b');
      assert.equal(await arriveFrom(db,orderRun),1);
      assert.equal((await get(live.inboxId)).status,'confirmed');
      assert.equal((await get(ordinary.inboxId)).status,'arrived');
      await db.query("delete from pos_open_orders_private.orders where order_id='competing-seat'");
      assert.equal(await arriveFrom(db,orderRun),1);
      assert.equal(await arriveFrom(db,orderRun),0);
      const arrived=await get(live.inboxId);
      assert.deepEqual(names(arrived),['BAR1','BAR2','BAR3']);
      assert.equal(arrived.status,'arrived');
      assert.equal((await db.query('select multiple_seats_at_link from reservation_private.pos_links where reservation_id=$1',[group.id])).rows[0].multiple_seats_at_link,true);
      assert.equal((await replace(4,arrived,['BAR4','BAR5','BAR6'])).status,'invalid_transition');
      const s={id:group.id,day,paidAt:minutes(future,5),now};
      await receipt(db,s);
      await db.query("insert into public.pos_sales_receipts(id,source,branch_id,business_date,ref_id,ref_date,final_amount,total_amount,payment_status,is_canceled,raw_json,synced_at,updated_at) values (22,'cukcuk',$1,$2,'receipt-b',$3,100,100,3,false,$4,$3,$3)",
        [branch,day,s.paidAt,{OrderId:'order-b',TableName:'4'}]);
      await observeOrder(db,s,minutes(future,7),{paid:true});
      await startSale(db,s,1,minutes(future,6));
      await finishSale(db,s,1,minutes(future,8),[header(s),header(s,{id:22,ref_id:'receipt-b',order_id:'order-b',table_name:'4'})]);
      assert.equal(await revalidate(db,s),1);
      assert.equal((await status(db,s)).status,'arrived');
      assert.equal((await status(db,general)).status,'completed');
      assert.deepEqual((await assignments(db,general)).map(a=>[a.active,a.system_released]),[[false,true]]);
      assert.deepEqual((await assignments(db,s)).map(a=>[a.active,a.system_released]),[[true,false],[true,false],[true,false]]);
      assert.equal((await rpc(service,'reservation_transition_v1',[4,arrived.id,arrived.version,'completed',null])).status,'ok');
      assert.deepEqual((await assignments(db,s)).map(a=>[a.active,a.released_by]),[[false,4],[false,4],[false,4]]);
    });

    await t.test('FIX-01 party size and BAR seats change together; staff single-table overlap review stays available', async () => {
      await clear(db);
      const c=await autoScoped(service,delivery('fix-bar-edits'),candidate('Synthetic edit BAR group',2,['BAR1','BAR2'],true));
      const group=await get(c.inboxId);
      const edit = (row,party,seats) => rpc(service,'reservation_replace_tables_party_v1',[4,row.id,row.version,seats.map(tableId),party]);
      const sizeOnly = await rpc(service,'reservation_update_v1',[4,group.id,group.version,JSON.stringify({partySize:3})]);
      assert.equal(sizeOnly.status,'bar_plan_required');
      assert.equal((await rpc(service,'reservation_link_table_v1',[4,group.id,group.version,tableId('BAR3')])).status,'invalid_transition');
      assert.equal((await rpc(service,'reservation_link_table_v1',[4,group.id,group.version,tableId('4')])).status,'invalid_transition');
      assert.equal((await rpc(service,'reservation_release_table_v1',[4,group.id,group.version,group.tables[0].linkId,''])).status,'invalid_transition');
      assert.equal((await edit(group,3,['BAR1','BAR2'])).status,'invalid_input');
      const larger=await edit(group,3,['BAR1','BAR2','BAR3']);
      assert.equal(larger.status,'ok');
      assert.equal(larger.reservation.partySize,3);
      assert.deepEqual(names(larger.reservation),['BAR1','BAR2','BAR3']);
      const smaller=await edit(larger.reservation,2,['BAR2','BAR3']);
      assert.equal(smaller.reservation.partySize,2);
      assert.deepEqual(names(smaller.reservation),['BAR2','BAR3']);
      const normal=async (name) => (await rpc(service,'reservation_create_v1',[4,JSON.stringify(input({customerName:name,reservedAt:future}))])).reservation;
      const current=await normal('Synthetic staffed table');
      const challenger=await normal('Synthetic overlap review');
      assert.equal((await rpc(service,'reservation_link_table_v1',[4,current.id,current.version,tableId('4')])).status,'ok');
      const args=[4,challenger.id,challenger.version,tableId('4')];
      const conflict=await rpc(service,'reservation_link_table_v1',args);
      assert.equal(conflict.status,'table_conflict');
      assert.match(conflict.reviewToken,/^[a-f0-9]{64}$/);
      assert.equal((await rpc(service,'reservation_link_table_review_v1',[...args,conflict.reviewToken])).status,'ok');
      const assigned=(await rpc(service,'reservation_get_v1',[4,current.id,false])).reservation;
      const confirmed=(await rpc(service,'reservation_transition_v1',[4,current.id,assigned.version,'confirmed',null])).reservation;
      const arrived=(await rpc(service,'reservation_transition_v1',[4,current.id,confirmed.version,'arrived',null])).reservation;
      assert.equal((await replace(4,arrived,['5'])).status,'invalid_transition');
      assert.equal((await rpc(service,'reservation_link_table_v1',[4,arrived.id,arrived.version,tableId('5')])).status,'invalid_transition');
      assert.equal((await rpc(service,'reservation_release_table_v1',[4,arrived.id,arrived.version,arrived.tables[0].linkId,''])).status,'invalid_transition');
    });

    await db.query(sql('20261225174328_reservation_auto_table_capacity'));
    await t.test('FIX-02 automatic capacity, office exclusion, no sharing and manual overrides', async () => {
      await clear(db);
      const booking = async (id, party, tables = [], bar = false, at = future) => {
        const inbox = await autoScoped(service,delivery('fix02-'+id),{...candidate('Synthetic '+id,party,tables,bar),reservedAt:at});
        assert.equal(inbox.status,'stored');
        const booked = await get(inbox.inboxId);
        assert.ok(booked, id);
        assert.equal(booked.partySize,party);
        return booked;
      };

      const larger = await booking('large-general',5);
      assert.equal(larger.registrationMode,'automatic');
      assert.equal(larger.status,'pending');
      assert.deepEqual(names(larger),[]);
      const explicitLarger = await booking('large-explicit',5,['7']);
      assert.equal(explicitLarger.status,'pending');
      assert.deepEqual(names(explicitLarger),[]);
      assert.deepEqual(names(await booking('unassigned-single',1)),['BAR1']);
      assert.deepEqual(names(await booking('explicit-office-bar',1,['BAR3'],true)),['BAR3']);
      assert.deepEqual(names(await booking('single-explicit-general',1,['8'])),['8']);
      assert.deepEqual(names(await booking('first-general',2)),['1']);
      assert.deepEqual(names(await booking('full-general',4)),['2']);
      assert.deepEqual(names(await booking('skip-office',3)),['4']);
      assert.deepEqual(names(await booking('occupied-explicit',2,['1'])),[]);
      assert.deepEqual(names(await booking('office-explicit',2,['3'])),[]);
      assert.deepEqual(names(await booking('mismatched-bar',2,['BAR2'],true)),[]);

      const groupAt=minutes(future,180);
      const seats=['BAR1','BAR2','BAR3','BAR4','BAR5'];
      const group=await booking('five-explicit-bar',5,seats,true,groupAt);
      assert.equal(group.status,'confirmed');
      assert.deepEqual(names(group),seats);
      assert.equal(group.tables.every(t=>t.automatic),true);
      const deniedShare=await booking('same-seat',1,['BAR3'],true,groupAt);
      assert.equal(deniedShare.status,'pending');
      assert.deepEqual(names(deniedShare),[]);

      const manual=await rpc(service,'reservation_link_table_v1',[4,larger.id,larger.version,tableId('7')]);
      assert.equal(manual.status,'ok');
      assert.equal(manual.reservation.partySize,5);
      assert.deepEqual(names(manual.reservation),['7']);
      const changed=await replace(4,manual.reservation,['11']);
      assert.equal(changed.status,'ok');
      assert.equal(changed.reservation.partySize,5);
      assert.deepEqual(names(changed.reservation),['11']);
    });
  } finally {
    await cluster.stop();
  }
});
