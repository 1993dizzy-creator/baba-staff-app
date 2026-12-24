import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fixture, create, rpc, queryRows } from './helpers/reservation-hardening-fixture.mjs';
import { PREREQUISITES, BASE, RECEIPT_EVIDENCE, MERGED } from './helpers/pos-open-orders-native-fixture.mjs';
import { reservationTables } from '../lib/reservations/policy.ts';
import { getBusinessDate } from '../lib/common/business-time.ts';

const sql = name => readFileSync(new URL(`../supabase/migrations/${name}.sql`, import.meta.url), 'utf8');
const [table, moved] = reservationTables;
const branch = 'branch-fixture', scope = `${'a'.repeat(64)}:${branch}`;
const at = (day, time) => `${day}T${time}:00+07:00`;
const day = '2026-12-20';
const lag = minutes => new Date(Date.now() - minutes * 60_000).toISOString();

async function database() {
  const db = await fixture();
  try {
    await db.exec(PREREQUISITES);
    await db.exec(`
      alter table public.pos_sales_receipts add column ref_date timestamptz, add column final_amount numeric;
      create table public.pos_sales_sync_runs(id bigint primary key, source text, branch_id text, business_date date,
        status text, source_complete boolean, error_message text, finished_at timestamptz);
      create function public.store_business_date_for_timestamp_v1(p_at timestamptz) returns date
      language sql stable as $$ select reservation_private.business_date(p_at) $$;
    `);
    for (const migration of [BASE, RECEIPT_EVIDENCE, MERGED, sql('20261119080000_pos_open_orders_vanished_quarantine'),
      sql('20261119144531_pos_open_orders_last_verified_table'), sql('20261125123044_pos_open_orders_merge_links'),
      sql('20261223171323_pos_open_orders_merge_retry'), sql('20261224133143_reservation_duration_and_overlap_review')]) {
      await db.exec(migration);
    }
    await db.exec(`
      create schema table_operations_private;
      create table table_operations_private.catalog(table_id uuid primary key, table_name text, branch_id text);
    `);
    const proof = sql('20261125134901_tables_merge_link_evidence').match(/create function table_operations_private\.merge_link_receipt_v1[\s\S]+?\$\$;/)[0];
    await db.exec(proof);
    for (const item of [table, moved]) {
      await db.query('insert into table_operations_private.catalog values ($1,$2,$3)', [item.id,item.name,branch]);
    }
    await db.exec(sql('20261224133508_reservation_pos_reconciliation'));
    return db;
  } catch (error) { await db.close(); throw error; }
}

async function booking(db, reservedAt, { target = table, assignedAt = at(day,'17:00'), status = 'confirmed', durationMinutes } = {}) {
  const r = await create(db, { reservedAt, durationMinutes });
  const linked = (await rpc(db, 'reservation_link_table_v1', [4,r.id,r.version,target.id])).reservation;
  const confirmed = (await rpc(db, 'reservation_transition_v1', [4,r.id,linked.version,'confirmed',null])).reservation;
  await db.query('update reservation_private.reservations set confirmed_at=$2,status=$3 where id=$1',[r.id,assignedAt,status]);
  await db.query('update reservation_private.reservation_table_links set linked_at=$2 where reservation_id=$1',[r.id,assignedAt]);
  return confirmed;
}

async function run(db, date, start, finish, proof = [], { status='committed', quarantined=0 } = {}) {
  const id = randomUUID();
  const manifest = {mode:'full',quarantinedCount:quarantined,reservationNewOrders:proof};
  await db.query(`insert into pos_open_orders_private.runs (id,scope,branch_id,business_date,owner_token,status,
    started_at,lease_until,finished_at,manifest) values($1,$2,$3,$4,$5,$6,$7,$8,$8,$9)`,
  [id,scope,branch,date,randomUUID(),status,start,finish,manifest]);
  return id;
}
const proof = (orderId, orderDate, tableName=table.name) => ({ orderId,orderDate,tableName });

async function order(db, batch, date, raw, options = {}) {
  await db.query(`insert into pos_open_orders_private.orders (scope,business_date,order_id,status,status_class,order_date,table_name,
      last_table_name,last_table_observed_at,total_amount,has_lines,run_id,observed_at,closure_receipt_id,closure_confirmed_at)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,200000,$4<>4,$10,$11,$12,$13)
    on conflict(scope,business_date,order_id) do update set status=excluded.status,status_class=excluded.status_class,
      table_name=excluded.table_name,last_table_name=excluded.last_table_name,last_table_observed_at=excluded.last_table_observed_at,
      has_lines=excluded.has_lines,run_id=excluded.run_id,observed_at=excluded.observed_at,
      closure_receipt_id=excluded.closure_receipt_id,closure_confirmed_at=excluded.closure_confirmed_at`, [
    scope,date,raw.orderId,options.status??1,options.statusClass??'open',raw.orderDate,
    raw.tableName,options.lastTable??null,options.lastTable?(options.observedAt??raw.orderDate):null,
    batch,options.observedAt??raw.orderDate,
    options.receiptId??null,options.receiptId?(options.observedAt??raw.orderDate):null,
  ]);
}

async function receipt(db, id, date, orderId, time, { status=3,canceled=false,tableName=table.name }={}) {
  await db.query(`insert into public.pos_sales_receipts(id,source,branch_id,business_date,payment_status,is_canceled,
    total_amount,final_amount,raw_json,ref_date) values($1,'cukcuk',$2,$3,$4,$5,200000,200000,$6,$7)`,
    [id,branch,date,status,canceled,{OrderId:orderId,TableName:tableName},time]);
}

async function sales(db, id, date, time, complete=true) {
  await db.query(`insert into public.pos_sales_sync_runs values ($1,'cukcuk',$2,$3,'success',$4,null,$5)`,
    [id,branch,date,complete,time]);
  return id;
}
const arrival = async (db,id) => (await queryRows(db,
  'select reservation_private.pos_arrive(r) n from pos_open_orders_private.runs r where id=$1', [id]))[0].n;
const completion = async (db,id,sale) => (await queryRows(db,
  'select reservation_private.pos_complete(r,s) n from pos_open_orders_private.runs r, public.pos_sales_sync_runs s where r.id=$1 and s.id=$2',
  [id,sale]))[0].n;
const reservation = async (db,id) => (await queryRows(db,
  'select status,version,updated_by,duration_minutes from reservation_private.reservations where id=$1',[id]))[0];

test('new 18:50 and 19:10 orders qualify, while early, existing, out-of-window and ambiguous do not', async t=>{
  const cases = [
    ['18:50',true],['19:10',true],['16:30',false],['20:01',false],['18:50',false,'existing'],
    ['18:50',false,'second order'],['18:50',false,'second booking'],['18:50',false,'no baseline'],
  ];
  const db = await database();
  try {
    for(const [time,expected,mode] of cases) {
      await db.exec('begin');
      try {
        const r=await booking(db,at(day,'19:00'));
        const newOrder=proof('order-a',at(day,time));
        const now=new Date(Date.parse(newOrder.orderDate));
        const stamp=n=>new Date(+now+n*60_000).toISOString();
        if(mode!=='no baseline') await run(db,day,stamp(-6),stamp(-4));
        const id=await run(db,day,stamp(-1),stamp(1),mode==='existing'?[]:[newOrder]);
        await order(db,id,day,newOrder);
        if(mode==='second order') await order(db,id,day,proof('order-b',stamp(-2)));
        if(mode==='second booking') {
          const duplicate=await create(db,{reservedAt:at(day,'19:20')});
          const conflict=await rpc(db,'reservation_link_table_v1',[4,duplicate.id,duplicate.version,table.id]);
          await rpc(db,'reservation_link_table_review_v1',[4,duplicate.id,duplicate.version,table.id,conflict.reviewToken]);
        }
        const start=performance.now();
        assert.equal(await arrival(db,id),Number(expected),`${time} ${mode ?? ''}`);
        t.diagnostic(`${time} ${mode ?? 'new'}: ${(performance.now()-start).toFixed(2)}ms, changed=${Number(expected)}`);
        assert.equal((await reservation(db,r.id)).status,expected?'arrived':'confirmed');
        if(expected) {
          assert.equal(await arrival(db,id),0,'idempotent');
          assert.equal((await reservation(db,r.id)).updated_by,null);
        }
      } finally { await db.exec('rollback'); }
    }
  } finally { await db.close(); }
});

test('one healthy retry can use the original proof, and a failed intervening run or moved unlinked order is held', async()=>{
  const db=await database();
  try {
    for(const mode of ['retry','failed','moved']){
      await db.exec('begin');
      try {
        const r=await booking(db,at(day,'19:00'));
        await run(db,day,at(day,'18:42'),at(day,'18:44'));
        const first=proof('order-a',at(day,'18:50'));
        const seen=await run(db,day,at(day,'18:49'),at(day,'18:51'),[first]);
        await order(db,seen,day,first);
        if(mode==='failed')await run(db,day,at(day,'18:52'),at(day,'18:53'),[],{status:'failed'});
        const retry=await run(db,day,at(day,'18:54'),at(day,'18:55'));
        await order(db,retry,day,mode==='moved'?{...first,tableName:moved.name}:first);
        assert.equal(await arrival(db,retry),mode==='retry'?1:0);
        assert.equal((await reservation(db,r.id)).status,mode==='retry'?'arrived':'confirmed');
      } finally {await db.exec('rollback');}
    }
  } finally {await db.close();}
});

test('moves and midnight retain identity; paid evidence closes and releases without using elapsed duration', async()=>{
  const db=await database();
  try {
    for(const [reservedAt,orderAt,receiptAt] of [['19:00','18:50','19:10'],['23:40','23:30','00:20']]){
      await db.exec('begin');
      try {
        const tomorrow='2026-12-21';
        const nextDay=receiptAt<'03:00'?tomorrow:day;
        const r=await booking(db,at(day,reservedAt));
        const stamp=mins=>new Date(Date.parse(at(day,orderAt))+mins*60_000).toISOString();
        await run(db,day,stamp(-6),stamp(-4));
        const opened=proof('order-a',at(day,orderAt));
        const first=await run(db,day,stamp(-1),stamp(1),[opened]);
        await order(db,first,day,opened);
        assert.equal(await arrival(db,first),1);
        const late=await run(db,day,stamp(170),stamp(171));
        await order(db,late,day,{...opened,tableName:moved.name},{observedAt:stamp(170)});
        assert.equal(await completion(db,late,await sales(db,1,day,stamp(172))),0,'elapsed duration is not closure');
        assert.equal((await reservation(db,r.id)).status,'arrived');
        const paidAt=at(nextDay,receiptAt);
        const counted=await run(db,day,new Date(Date.parse(paidAt)+60_000).toISOString(),new Date(Date.parse(paidAt)+120_000).toISOString());
        await order(db,counted,day,{...opened,tableName:null},
          {status:4,statusClass:'paid_candidate',receiptId:20,observedAt:paidAt,lastTable:moved.name});
        await receipt(db,20,nextDay,'order-a',paidAt,{tableName:moved.name});
        assert.equal(await completion(db,counted,await sales(db,2,day,new Date(Date.parse(paidAt)+180_000).toISOString())),1);
        assert.deepEqual((await queryRows(db,`select released_by,system_released from reservation_private.reservation_table_links where reservation_id=$1`,[r.id]))[0],
          {released_by:null,system_released:true});
        assert.equal((await reservation(db,r.id)).status,'completed');
        await db.exec('update public.pos_sales_receipts set is_canceled=true');
        assert.equal(await completion(db,counted,2),0,'cancellation cannot reopen');
        assert.equal((await reservation(db,r.id)).status,'completed');
      } finally {await db.exec('rollback');}
    }
  } finally {await db.close();}
});

test('public RPC requires ready source and staff correction suppresses automatic relinking', async t=>{
  const db=await database();
  try {
    const date=getBusinessDate(new Date(lag(1)));
    const started=lag(3), orderAt=lag(2);
    await run(db,date,lag(8),lag(6));
    const row=proof('order-a',orderAt);
    const id=await run(db,date,started,lag(1),[row]);
    await order(db,id,date,row);
    const idleStart=performance.now();
    assert.equal((await rpc(db,'reservation_pos_reconcile_v1',[scope,id,null])).status,'idle');
    t.diagnostic(`public empty candidate ${(performance.now()-idleStart).toFixed(2)}ms`);
    const r=await booking(db,lag(1),{assignedAt:lag(15)});
    const start=performance.now();
    assert.equal((await rpc(db,'reservation_pos_reconcile_v1',[scope,id,null])).changed,1);
    t.diagnostic(`public one candidate ${(performance.now()-start).toFixed(2)}ms`);
    const current=await reservation(db,r.id);
    const args=[r.id,current.version,scope,'unlink',null];
    assert.equal((await rpc(db,'reservation_pos_link_v1',[5,...args])).status,'forbidden');
    assert.equal((await rpc(db,'reservation_pos_link_v1',[4,...args])).reservation.status,'confirmed');
    assert.equal((await rpc(db,'reservation_pos_reconcile_v1',[scope,id,null])).changed,0);
    const fresh=await reservation(db,r.id);
    const manual=await rpc(db,'reservation_pos_link_v1',[4,r.id,fresh.version,scope,'link','order-a']);
    assert.equal(manual.status,'ok');
    const sale=await sales(db,3,date,lag(0.5),false);
    assert.equal((await rpc(db,'reservation_pos_reconcile_v1',[scope,null,sale])).status,'idle');
  } finally {await db.close();}
});

test('completion reuses verified merge evidence and holds ambiguous or uncollected payments', async () => {
  const db = await database();
  try {
    for (const mode of ['verified merge', 'unverified merge', 'canceled merge target', 'second booking', 'unpaid', 'void', 'reissue', 'unknown order', 'other open order', 'mismatched identity']) {
      await db.exec('begin');
      try {
        const r = await booking(db, at(day, '19:00'));
        await run(db, day, at(day, '18:42'), at(day, '18:44'));
        const original = proof('order-a', at(day, '18:50'));
        const first = await run(db, day, at(day, '18:49'), at(day, '18:51'), [original]);
        await order(db, first, day, original);
        assert.equal(await arrival(db, first), 1);
        const paidAt = at(day, '19:05');
        const paidRun = await run(db, day, at(day, '19:06'), at(day, '19:07'));
        const merge = ['verified merge', 'unverified merge', 'canceled merge target', 'second booking'].includes(mode);
        if (merge) {
          const targetTable = `${table.name}, ${moved.name}`;
          await order(db, paidRun, day, { ...original, tableName: null }, { status: 4, statusClass: 'paid_candidate' });
          await order(db, paidRun, day, proof('order-b', at(day, '18:49'), targetTable), mode === 'canceled merge target'
            ? { status: 5, statusClass: 'canceled' } : { status: 4, statusClass: 'paid_candidate' });
          await receipt(db, 20, day, 'order-b', paidAt, { tableName: targetTable });
          await db.query(`update pos_open_orders_private.orders set merge_target_order_id='order-b',
            merge_linked_at=$1,merge_target_table=$2 where order_id='order-a'`, [paidAt, targetTable]);
          if (mode !== 'unverified merge') {
            await db.query(`update pos_open_orders_private.orders set closure_receipt_id=20,
              closure_confirmed_at=$1,closure_merged_into_order_id='order-b' where order_id='order-a'`, [paidAt]);
          }
          if (mode === 'second booking') await booking(db, at(day, '19:10'), { target: moved });
        } else {
          await order(db, paidRun, day, original, mode === 'unknown order'
            ? {status: 9, statusClass: 'unknown'} : { status: 4, statusClass: 'paid_candidate' });
          await receipt(db, 20, day, mode === 'mismatched identity' ? 'different-id' : 'order-a', paidAt,
            { status: mode === 'unpaid' ? 2 : 3, canceled: ['void', 'reissue'].includes(mode) });
          if (mode === 'reissue') await receipt(db, 21, day, 'order-a', paidAt);
          if (mode === 'other open order') await order(db, paidRun, day, proof('order-b', at(day, '19:01')));
        }
        const changed = mode === 'verified merge';
        assert.equal(await completion(db, paidRun, await sales(db, 1, day, at(day, '19:08'))), Number(changed), mode);
        assert.equal((await reservation(db, r.id)).status, changed ? 'completed' : 'arrived', mode);
      } finally { await db.exec('rollback'); }
    }
  } finally { await db.close(); }
});
