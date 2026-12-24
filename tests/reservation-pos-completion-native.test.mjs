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
const [table, moved] = reservationTables;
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
  for (const t of [table, moved]) await db.query('insert into table_operations_private.catalog values ($1,$2,$3)', [t.id,t.name,branch]);
}

async function run(db, day, finished, { freshOrder, status = 'committed' } = {}) {
  const id = randomUUID();
  const manifest = { mode:'full', quarantinedCount:0, reservationNewOrders:freshOrder ? [freshOrder] : [] };
  await db.query(`insert into pos_open_orders_private.runs(id,scope,branch_id,business_date,owner_token,status,
    started_at,lease_until,finished_at,manifest) values($1,$2,$3,$4,$5,$6,$7,$8,$8,$9)`,
  [id,scope,branch,day,randomUUID(),status,minutes(finished,-2),finished,manifest]);
  return id;
}

async function scenario(db, now) {
  const { business_date:day } = (await db.query('select reservation_private.business_date($1)::text as business_date', [now])).rows[0];
  const reservedAt = minutes(now, -15);
  const orderAt = minutes(now, -14);
  const snapshotAt = minutes(now, -11);
  const paidAt = minutes(now, -8);
  const res = (await rpc(db,'reservation_create_v1',[4,JSON.stringify(input({ reservedAt }))])).reservation;
  const assigned = (await rpc(db,'reservation_link_table_v1',[4,res.id,res.version,table.id])).reservation;
  await rpc(db,'reservation_transition_v1',[4,res.id,assigned.version,'confirmed',null]);
  await db.query('update reservation_private.reservations set confirmed_at=$2 where id=$1',[res.id,minutes(now,-30)]);
  await db.query('update reservation_private.reservation_table_links set linked_at=$2 where reservation_id=$1',[res.id,minutes(now,-30)]);
  await run(db,day,minutes(now,-16));
  const order = { orderId:'order-a',orderDate:orderAt,tableName:table.name };
  const orderRun = await run(db,day,snapshotAt,{freshOrder:order});
  await db.query(`insert into pos_open_orders_private.orders(scope,business_date,order_id,status,status_class,order_date,
    table_name,total_amount,has_lines,run_id,observed_at) values($1,$2,'order-a',1,'open',$3,$4,100,true,$5,$6)`,
  [scope,day,orderAt,table.name,orderRun,snapshotAt]);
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
      await observeOrder(db,s,minutes(cutoff,-7),{paid:true});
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
  } finally {
    await cluster.stop();
  }
});
