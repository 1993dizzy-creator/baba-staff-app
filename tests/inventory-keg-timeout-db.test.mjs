import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { setupKegSafety, seedKegSafety, previewKeg, applyKeg, kegState } from './helpers/keg-safety-fixture.mjs';
import { writerFixture, apply, item } from './helpers/inventory-writer-integration-fixture.mjs';
import { seedReceipt } from './helpers/pos-shadow-fixture.mjs';

const read = name => readFileSync(`supabase/migrations/${name}.sql`, 'utf8');
const migration = read('20261229161047_inventory_keg_sales_timeout');
const calculator = 'public.calculate_inventory_keg_sales(bigint,timestamptz,timestamptz)';
const visit = '2026-07-10T11:00Z';
const review = { action: 'replace', at: visit };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const installCustomRule = async db => {
  const custom = read('20261202100205_custom_receipt_inventory_neutral');
  await db.exec(`alter table pos_sales_receipt_lines add column if not exists raw_json jsonb,
    add column if not exists ref_detail_type integer, add column if not exists inventory_item_type integer,
    add column if not exists parent_ref_detail_id text;`);
  await db.exec(custom.slice(custom.indexOf('create function public.is_custom_receipt_inventory_line'),
    custom.indexOf('-- Compare only inventory contracts')));
  await db.exec(custom.slice(custom.indexOf('do $keg$'), custom.indexOf('-- API preflight for CUSTOM writes only')));
};

async function putEdgeSales(db) {
  await db.exec(`
    insert into pos_products values
      (11,'glass','legacy-glass','G','duplicate mapping','glass'),
      (12,'','alias-empty','', 'blank key','glass');
    insert into inventory_keg_tracking_mappings(inventory_item_id,target_type,pos_product_id,quantity_per_pos_unit)
      values (3,'product',11,999),(3,'product',12,77);
    insert into pos_sales_receipts(id,ref_date,synced_at,updated_at,payment_status,is_canceled) values
      (11,'2026-07-10T10:03Z',null,null,3,false),
      (12,null,null,null,3,false),
      (13,null,'2026-07-10T10:04Z',null,3,false),
      (14,null,null,'2026-07-10T10:06Z',3,false),
      (15,'2026-07-10T10:05Z',null,null,3,true),
      (16,'2026-07-10T10:05Z',null,null,1,false),
      (17,'2026-07-09T19:59Z',null,null,3,false),
      (18,'2026-07-09T20:00Z',null,null,3,false);
    insert into pos_sales_receipt_lines(id,receipt_id,item_id,item_code,quantity,payment_status,ref_date,synced_at,updated_at,
      is_option,is_excluded,is_canceled,ref_detail_type,inventory_item_type,parent_ref_detail_id,raw_json) values
      (101,11,'glass','G',100,3,'2026-07-10T11:00Z',null,null,null,null,null,1,1,null,null),
      (102,11,'glass','G',100,3,'2026-07-10T09:59Z',null,null,null,null,null,1,1,null,null),
      (103,11,'glass','G',1,3,null,'2026-07-10T11:01Z',null,null,null,null,1,1,null,null),
      (104,12,'glass',null,2,3,null,'2026-07-10T10:05Z',null,null,null,null,1,1,null,null),
      (105,13,'glass',null,3,3,null,null,'2026-07-10T11:05Z',null,null,null,1,1,null,null),
      (106,12,'legacy-glass',null,4,3,null,null,'2026-07-10T10:05Z',null,null,null,1,1,null,null),
      (107,14,null,'G',5,3,null,null,null,null,null,null,1,1,null,null),
      (108,12,'glass',null,100,3,null,null,null,null,null,null,1,1,null,null),
      (109,15,'glass',null,100,3,null,null,null,null,null,null,1,1,null,null),
      (110,16,'glass',null,100,3,null,null,null,null,null,null,1,1,null,null),
      (111,11,'glass',null,100,1,null,null,null,null,null,null,1,1,null,null),
      (112,11,'glass',null,100,3,null,null,null,true,null,null,1,1,null,null),
      (113,11,'glass',null,100,3,null,null,null,null,true,null,1,1,null,null),
      (114,11,'glass',null,100,3,null,null,null,null,null,true,1,1,null,null),
      (115,11,'','',100,3,null,null,null,null,null,null,3,9,null,'{}'),
      (116,11,'','',1,3,null,null,null,null,null,null,3,9,'parent','{}'),
      (117,11,'','',1,3,null,null,null,null,null,null,3,9,null,'{"OptionID":"existing-option"}'),
      (118,11,'glass','G',1,3,null,null,null,null,null,null,3,9,null,'{}'),
      (119,17,'glass','G',1,3,null,null,null,null,null,null,1,1,null,null),
      (120,18,'tower','T',1,3,null,null,null,null,null,null,1,1,null,null);`);
}

const quoteQueries = async db => {
  const periods = [
    ['2026-07-10T10:00Z','2026-07-10T11:00Z'],
    ['2026-07-10T09:00Z','2026-07-10T10:00Z'],
    ['2026-07-09T19:59Z','2026-07-09T20:00Z'],
    ['2026-07-09T20:00Z','2026-07-09T20:01Z'],
    ['2026-07-08T01:00Z','2026-07-08T01:01Z'],
    [null,'2026-07-10T11:00Z'],
  ];
  const result = [];
  for (const period of periods) result.push((await db.query('select calculate_inventory_keg_sales(3,$1,$2) result',period)).rows[0].result);
  return result;
};

const lockWait = async (db,client) => {
  for (let i=0;i<160;i+=1) {
    const {rows:[status]} = await db.query('select wait_event_type from pg_stat_activity where pid=$1',[client.processID]);
    if (status?.wait_event_type==='Lock') return;
    await delay(10);
  }
  assert.fail('Expected a real PostgreSQL lock wait');
};

test('08-A native PostgreSQL sales equivalence, transaction safety and snapshot race', {timeout:120000}, async t => {
  const cluster = await startPushCluster('db-perf-08-r3', {bare:true});
  t.after(() => cluster.stop());
  const db = cluster.admin;
  db.exec = sql => db.query(sql);
  await db.exec('create role postgres superuser nologin');
  await setupKegSafety(db);
  await installCustomRule(db);
  const {rows:[{definition:before}]} = await db.query('select pg_get_functiondef($1::regprocedure) definition',[calculator]);
  const catalog = async () => (await db.query(`select oid::regprocedure::text signature,oid,proowner,prosecdef,proacl::text,proconfig,provolatile,
    case when oid <> $1::regprocedure then prosrc end writer_body from pg_proc where oid = $1::regprocedure or
    proname in ('inventory_apply_keg_change','inventory_preview_keg_change','replace_inventory_keg') order by oid`,[calculator])).rows;
  const contract = await catalog();
  await seedKegSafety(db);
  await putEdgeSales(db);
  const oldSales = await quoteQueries(db);
  const oldPreview = await previewKeg(db,review);
  assert.equal(oldSales[0].soldMl,11140);
  assert.equal(oldSales[2].soldMl,330);
  assert.equal(oldSales[3].soldMl,2700);
  assert.equal(oldSales[4].soldMl,0);
  await db.exec(migration);
  assert.deepEqual(await catalog(),contract);
  assert.deepEqual(await quoteQueries(db),oldSales);
  assert.deepEqual(await previewKeg(db,review),oldPreview);
  await db.exec("set track_functions='all'");
  const count = async () => Number((await db.query(`select coalesce((select calls from pg_stat_xact_user_functions
    where funcid=$1::regprocedure),0) calls`,[calculator])).rows[0].calls);

  await t.test('same preview and writes on old/new DB; 3 normal computations; replay performs none', async () => {
    await db.exec('begin; savepoint before_variant');
    try {
      await db.exec(before);
      const start = await count();
      const legacy = await applyKeg(db,await previewKeg(db,review));
      assert.equal(await count()-start,3);
      const baselineState = await kegState(db);
      await db.exec(`rollback to savepoint before_variant;
        select setval('inventory_logs_id_seq',100),setval('inventory_keg_sessions_id_seq',200);`);
      const optimizedStart = await count();
      const next = await applyKeg(db,await previewKeg(db,review));
      assert.equal(await count()-optimizedStart,3);
      assert.deepEqual(next,legacy);
      assert.deepEqual(await kegState(db),baselineState);
      const beforeReplay = await count();
      const replay = await applyKeg(db,oldPreview);
      assert.deepEqual(replay,{...next,replayed:true});
      assert.equal(await count()-beforeReplay,0);
    } finally { await db.exec('rollback'); }
  });

  await t.test('concurrent staff writers serialize; stale or failed work rolls back', async () => {
    const first = await cluster.connect(null);
    const second = await cluster.connect(null);
    const p = await previewKeg(db,review);
    const bob = await previewKeg(db,{...review,actor:'bob'});
    await first.query('begin');
    try {
      const committed = await applyKeg(first,p);
      const competing = applyKeg(second,bob,{key:'20000000-0000-4000-8000-000000000002',actor:'bob'}).catch(e=>e);
      await lockWait(db,second);
      await first.query('commit');
      assert.match((await competing).message,/KEG_(QUANTITY_CONFLICT|STALE_PREVIEW)/);
      assert.equal((await applyKeg(second,p)).logId,committed.logId);
      assert.equal((await kegState(db)).inventory[0].quantity,9);
    } finally { await first.query('rollback'); }
    await seedKegSafety(db);
    const q = await previewKeg(db,review);
    const unchanged = await kegState(db);
    await db.exec(`create function qa_keg_audit_failure() returns trigger language plpgsql as
      $$begin raise exception 'QA after audit insert'; end$$;
      create trigger qa_keg_audit_failure after insert on inventory_keg_safety_audit
      for each row execute function qa_keg_audit_failure();`);
    try {
      await assert.rejects(applyKeg(db,q),/QA after audit insert/);
      assert.deepEqual(await kegState(db),unchanged);
    } finally { await db.exec('drop trigger qa_keg_audit_failure on inventory_keg_safety_audit; drop function qa_keg_audit_failure()'); }
  });

  await t.test('a POS commit after apply preview can change the final calculation; never reuse its earlier snapshot', async () => {
    const writer = await cluster.connect(null);
    const pendingApply = await cluster.connect(null);
    const replacement = 'public.replace_inventory_keg(bigint,text,date,numeric,timestamptz)';
    const {rows:[row]} = await db.query('select pg_get_functiondef($1::regprocedure) definition',[replacement]);
    const modified = row.definition.replace('  if v_active_session.id is not null then\n    v_sales :=',
      '  if v_active_session.id is not null then\n    perform pg_advisory_xact_lock(20261229,8);\n    v_sales :=');
    assert.notEqual(modified,row.definition);
    await db.exec(modified);
    const p = await previewKeg(db,review);
    const state = await kegState(db);
    try {
      await writer.query('begin; select pg_advisory_xact_lock(20261229,8)');
      const apply = applyKeg(pendingApply,p).catch(e=>e);
      await lockWait(db,pendingApply);
      await writer.query('update pos_sales_receipt_lines set quantity=quantity+1 where id=2');
      await writer.query('commit');
      assert.match((await apply).message,/KEG_STALE_PREVIEW/);
      assert.deepEqual(await kegState(db),state);
    } finally {
      await writer.query('rollback');
      await db.exec(row.definition);
    }
  });
});

test('08-A real writer keeps the registered bodies, audit event, replay and direct-write fence',{timeout:120000},async t=>{
  const cluster = await startPushCluster('db-perf-08-writer',{bare:true});
  t.after(()=>cluster.stop());
  const db = cluster.admin;
  db.exec = sql => db.query(sql);
  await db.exec('create role postgres superuser nologin; set role postgres');
  await writerFixture(db);
  await installCustomRule(db);
  const contracts = () => db.query(`select c.function_oid,c.installed_body,p.prosrc,p.proowner,p.proacl::text
    from inventory_writer_private.rpc_contracts c join pg_proc p on p.oid=c.function_oid order by c.function_oid`);
  const before = (await contracts()).rows;
  await db.exec(migration);
  assert.deepEqual((await contracts()).rows,before);
  const converted = await apply(db,'inventory_update_with_audit_v1',{
    p_item_id:2,p_expected_item:await item(db,2),
    p_payload:{quantity:4,unit:'Keg',package_content_quantity:30000,package_content_unit:'ml'},
    p_business_date:'2026-10-12',p_actor_user_id:1,p_reason:'other',p_source:'edit_form',p_price_business_date:'2026-10-12',
  });
  assert.equal(converted.status,'ok');
  await db.exec(`insert into pos_products(id,pos_item_id,item_code,item_name,unit_name)
    values(999,'KEG-PERF-FIXTURE','KEG-PERF-FIXTURE','Synthetic beer','glass');
    insert into inventory_keg_tracking_mappings(inventory_item_id,target_type,pos_product_id,quantity_per_pos_unit)
    values(2,'product',999,330);`);
  const replace = async (time,quantity) => {
    const preview = (await db.query(`select inventory_preview_keg_change(
      'replace',2,null,$1,'2026-10-12','owner',$2) result`,[time,quantity])).rows[0].result;
    const key = randomUUID();
    const args = {p_action:'replace',p_item_id:2,p_session_id:null,p_at:time,p_business_date:'2026-10-12',
      p_actor_username:'owner',p_expected_quantity:quantity,p_preview_token:preview.previewToken,p_request_id:key,
      p_reason:'Offline verified replacement',p_confirm:true};
    const event = {effectiveAt:time,proof:'Synthetic fixture',physicalEventRef:key};
    const saved = await apply(db,'inventory_apply_keg_change',args,event,key);
    assert.equal(saved.ok,true);
    assert.deepEqual(await apply(db,'inventory_apply_keg_change',args,event,key),saved);
    return saved;
  };
  await replace('2026-10-12T12:00:00Z',4);
  await seedReceipt(db,11);
  await db.exec(`update pos_sales_receipts set ref_date='2026-10-12T12:12:00Z' where id=11;
    update pos_sales_receipt_lines set item_code='KEG-PERF-FIXTURE', quantity=2 where receipt_id=11;`);
  const second = await replace('2026-10-12T12:30:00Z',3);
  assert.equal(second.closedSession.soldQuantity,660);
  assert.equal((await item(db,2)).quantity,2);
  assert.equal((await db.query("select count(*)::int n from inventory_writer_private.events where kind='keg_replace'")).rows[0].n,2);
  assert.equal((await db.query('select count(*)::int n from inventory_keg_safety_audit')).rows[0].n,2);
  await assert.rejects(db.exec('update inventory set quantity=1 where id=2'),e=>e.code==='42501');
});
