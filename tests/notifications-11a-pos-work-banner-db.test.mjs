// BABA-NOTIFICATION-11-A: the POS inventory work banner against the whole notification chain, with the three receipts of
// 2026-12-17, 21 and 24 rebuilt from synthetic rows. Isolated PGlite only, never a production DB.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { after, before } from 'node:test';
import ts from 'typescript';
import { MASTER, OWNER, POS, call, manualCheckFixture, one, rows } from './helpers/manual-check-fixture.mjs';

const read = file => readFileSync(file, 'utf8').replaceAll('\r', '');
const MIGRATION = read('supabase/migrations/20261224150641_pos_inventory_work_confirmed_shortages.sql');
const SNAPSHOT = read('supabase/migrations/20261221104744_optimize_pos_inventory_work_canceled_candidates.sql');
const native = createRequire(import.meta.url), modules = new Map();
// The deduction run's own reads and RPCs, on this database. `calls` counts them.
let calls = [], beforeRpc = async () => {};
const reply = run => ({ abortSignal: () => run().then(data => ({ data, error: null })) });
const client = {
  rpc: (fn, args) => reply(async () => { await beforeRpc(fn); calls.push(fn); return callNamed(fn, args); }),
  from: table => ({ select: columns => ({ in: (key, ids) => {
    const run = where => reply(async () => { calls.push(table);
      return (await rows(db, `select to_jsonb(r) r from (select ${columns} from ${table} where ${key} = any($1) ${where}) r`, [ids])).map(row => row.r); });
    return { ...run(''), eq: (column, value) => run(`and ${column} = '${value}'`) };
  } }) }),
};
async function callNamed(fn, args) {
  await db.exec('set role service_role');
  try {
    const types = { p_payload: 'jsonb', p_items: 'jsonb', p_evidence: 'jsonb', p_exclude_keys: 'text[]' }, keys = Object.keys(args);
    return (await db.query(`select public.${fn}(${keys.map((k, i) => `${k} => $${i + 1}${types[k] ? '::' + types[k] : ''}`).join(',')}) r`,
      keys.map(k => types[k] === 'jsonb' && args[k] ? JSON.stringify(args[k]) : args[k]))).rows[0].r;
  } finally { await db.exec('reset role'); }
}
function load(file) {
  file = path.resolve(file);
  if (modules.has(file)) return modules.get(file).exports;
  const m = { exports: {} };
  modules.set(file, m);
  const source = ts.transpileModule(read(file), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText;
  new Function('require', 'module', 'exports', source)(name => {
    if (name === 'server-only') return {};
    if (name === '@/lib/supabase/server') return { supabaseServer: client };
    if (!/^(@\/|\.)/.test(name)) return native(name);
    const target = name.startsWith('@/') ? name.slice(2) : path.resolve(path.dirname(file), name);
    return load(target.endsWith('.ts') ? target : target + '.ts');
  }, m, m.exports);
  return m.exports;
}
const { evaluateInventoryWork, nextDeductionRun } = load('lib/sales/inventory-work-status-server.ts');
const { buildShortageNotification, isSameShortage, shortageTargets, syncPosDeductionShortageNotifications } = load('lib/notifications/pos-deduction-shortage.ts');

const GIN = 9612, OTHER = 9613, BOUNDARY = 9532, SERO = 9675;
const admin = { scope: 'admin' }, bar = { scope: 'part', part: 'bar' }, hall = { scope: 'part', part: 'hall' };
const NOW = Date.parse('2026-12-24T14:27:00Z'); // Sero queued 14:25:20, deducted by the 14:30 run
const ginItem = { inventoryItemId: 144, inventoryPart: 'bar', inventoryItemName: 'Sông Cái Floral Gin', inventoryUnit: 'Chai',
  posItemNames: ['[Y3(Cốc)] Rượu sông cái floral gin'], requiredQuantity: 0.0714, currentQuantity: 0, shortageQuantity: 0.0714 };
let f, db;

const snapshot = () => call(db, 'pos_inventory_work_snapshot_v1');
const work = async (scope = admin, now = NOW) => evaluateInventoryWork(await snapshot(), scope, false, now);
const shown = async (id, now) => (await work(admin, now)).entries.find(entry => entry.receiptId === id);
const receipt = (id, set) => db.exec(`update pos_sales_receipts set ${set} where id = ${id}`);
const stock = (id, quantity) => db.exec(`update inventory set quantity = ${quantity} where id = ${id}`);
const notify = (id, refNo, { itemised = true, items = [ginItem] } = {}) => {
  const { typeCode, dedupeKey, severity, ...text } = buildShortageNotification({ receiptId: id, businessDate: '2026-12-21', refNo, items });
  return call(db, 'notification_upsert_v2', typeCode, dedupeKey, { ...text, severity, ...(itemised ? { inventoryTargets: shortageTargets(items, 'BAR9') } : {}) }, new Date().toISOString()); // with its fact time, as the writer: without it no push
};
const confirm = async (id, actor = OWNER) => {
  const target = (await f.list(actor)).find(item => item.typeCode === POS && item.subjectId === String(id));
  assert.equal((await f.check(actor, target)).status, 'ok');
  return target.id;
};
const stored = () => rows(db, `select to_jsonb(n) n,(select jsonb_agg(m order by revision) from notification_private.manual_checks m where m.notification_id=n.id) c
  from notification_private.notifications n order by id`);

before(async () => {
  f = await manualCheckFixture();
  db = f.db;
  // The columns the snapshot reads.
  await db.exec(`alter table pos_sales_receipts add column if not exists ref_id text,add column if not exists is_modified boolean default false,
      add column inventory_deduction_processing_paused boolean default false,add column inventory_deduction_processing_error text,
      add column inventory_deduction_reprocess_required boolean default false,add column inventory_deduction_pending_status text,
      add column inventory_deduction_pending_fingerprint text,add column inventory_deduction_last_checked_at timestamptz,
      add column inventory_deduction_auto_eligible_at timestamptz,add column inventory_deduction_shortage_detected_at timestamptz;
    create table pos_sales_receipt_lines(id bigint primary key,receipt_id bigint,ref_detail_id text,parent_ref_detail_id text,sort_order int,item_id text,item_code text,
      item_name text,unit_name text,quantity numeric,ref_detail_type int,inventory_item_type int,is_option boolean default false,is_excluded boolean default false,
      is_canceled boolean default false,mapping_status text,ref_date timestamptz,synced_at timestamptz,updated_at timestamptz,raw_json jsonb);
    create table pos_inventory_deductions(id bigint primary key,receipt_id bigint,invoice_ref_id text,receipt_line_id bigint,inventory_item_id bigint,mapping_id bigint,
      recipe_id bigint,status text,operation_type text,applied_at timestamptz,updated_at timestamptz,inventory_log_id bigint,reversal_of_deduction_id bigint,
      batch_receipt_id bigint,deduct_quantity_total numeric,deduct_quantity numeric);
    create table pos_inventory_deduction_receipts(id bigint primary key,receipt_id bigint,status text,workflow_type text,receipt_content_fingerprint text,
      error_message text,applied_at timestamptz,updated_at timestamptz,created_at timestamptz);
    create table pos_products(id bigint primary key,source text default 'cukcuk',branch_id text,pos_item_id text,item_id text,item_code text,item_name text,item_name_vi text,
      category_name text,unit_name text,is_active boolean default true,is_sold boolean default true,raw_json jsonb);
    create table pos_item_mappings(id bigint primary key,pos_item_code text,pos_item_name text,pos_unit_name text,mapping_type text,inventory_item_id bigint,
      quantity_multiplier numeric,is_active boolean default true,pos_product_id bigint,target_type text default 'product',pos_option_id text,pos_product_code_snapshot text,
      pos_product_name_snapshot text,pos_option_name_snapshot text,mapping_version int default 1,last_reconciled_at timestamptz,updated_at timestamptz,updated_by text,
      archived_at timestamptz,archived_by text,archive_reason text);
    create table pos_item_mapping_recipes(id bigint,mapping_id bigint,inventory_item_id bigint,quantity_per_pos_unit numeric,is_active boolean,is_required boolean,version int);
    create table inventory_keg_tracking_mappings(id bigint,inventory_item_id bigint,target_type text,pos_product_id bigint,quantity_per_pos_unit numeric,unit text,is_active boolean);
    create table inventory_keg_sessions(id bigint,inventory_item_id bigint,started_at timestamptz,status text);
    insert into inventory(id,quantity,item_name,item_name_vi,unit,part) values (144,0,'송까이 플로럴 진','Sông Cái Floral Gin','Chai','bar'),
      (430,2,'조니워커 블루 750ml','Blue Label 750ml','Chai','bar'),(439,1,'야마자키 12','Yamayaki 12','Chai','bar'),(20,51,'새로','Sero','Chai','hall');
    insert into pos_products(id,pos_item_id,item_id,item_code,item_name) select id,'p'||id,'p'||id,code,name from (values
      (194,'Y3-1','gin'),(341,'P3','blue'),(233,'P18','yama'),(112,'N2','saero')) v(id,code,name);
    insert into pos_item_mappings(id,mapping_type,inventory_item_id,quantity_multiplier,pos_product_id) values
      (203,'direct',144,0.0714,194),(100,'direct',430,1,341),(116,'direct',439,1,233),(8,'direct',20,1,112);
    insert into pos_sales_receipts(id,ref_no,business_date) values (${BOUNDARY},'2601008182','2026-12-17'),(${SERO},'2601008320','2026-12-24');
    update pos_sales_receipts set source='cukcuk',ref_id='ref-'||id,payment_status=3,is_canceled=false,updated_at=now() where id in (${GIN},${OTHER},${BOUNDARY},${SERO});
    insert into pos_sales_receipt_lines(id,receipt_id,ref_detail_id,sort_order,item_id,item_code,item_name,quantity,ref_detail_type,inventory_item_type,is_option) values
      (41289,${GIN},'l1',1,null,null,'Bombay Sapphire Gin',1,2,6,true),
      (41290,${GIN},'l2',2,'p194','Y3-1','[Y3(Cốc)] Rượu sông cái floral gin',1,1,5,false),
      (41291,${OTHER},'l3',1,'p194','Y3-1','[Y3(Cốc)] Rượu sông cái floral gin',1,1,5,false),
      (40985,${BOUNDARY},'l4',1,'p341','P3','[P3] rượu whisky j&w blue label',1,1,5,false),
      (40988,${BOUNDARY},'l5',2,'p233','P18','[P18] rượu whisky Yamayaki 12',1,1,5,false),
      (41552,${SERO},'l6',1,'p112','N2','[N2] Rượu Soju Saero / 새로',1,1,5,false);
    grant usage on schema public to service_role; grant select on all tables in schema public to service_role;`);
  await db.exec(SNAPSHOT);
  await db.exec(`revoke all on function pos_inventory_work_snapshot_v1() from public,anon,authenticated; grant execute on function pos_inventory_work_snapshot_v1() to service_role;`);
  for (const id of [GIN, OTHER]) await receipt(id, `inventory_deduction_auto_eligible_at=now()-interval '3 days',inventory_deduction_last_checked_at=now(),inventory_deduction_reprocess_required=true,
    inventory_deduction_pending_status='needs_check:insufficient_stock:x',inventory_deduction_shortage_detected_at=now()-interval '3 days'`);
  await receipt(BOUNDARY, `inventory_deduction_reprocess_required=true,inventory_deduction_pending_status='needs_check',inventory_deduction_last_checked_at='2026-12-18T12:30:27Z',
    inventory_deduction_processing_error='stock_check_boundary_requires_review',inventory_deduction_shortage_detected_at='2026-12-17T15:00:50Z'`);
  await receipt(SERO, `inventory_deduction_reprocess_required=true,inventory_deduction_auto_eligible_at='2026-12-24T14:25:20Z'`);
});
after(() => db?.close());

test('the migration extends the production snapshot only, stays closed, and both versions of DB and app agree', async t => {
  const meta = () => one(db, `select proowner,proacl::text,provolatile,prosecdef,proconfig,md5(pg_get_functiondef(oid)) h from pg_proc where oid='pos_inventory_work_snapshot_v1()'::regprocedure`);
  const old = await meta(), oldSnapshot = await snapshot();
  assert.equal(old.h, 'bf06b7b8b68c0c954e4421c2dfa6949b', 'the function read from production on 2026-12-24');
  for (const [fn, hash] of [['notification_occurrence_state_v2(text,jsonb,text[],integer)', '7f48ee505bed6b486e9c90c27b4831c1'],
    ['notification_private.event_detail(text,text,jsonb)', '23242080da185aa68649b88d8343bac5']]) {
    assert.equal((await one(db, `select md5(pg_get_functiondef('${fn}'::regprocedure)) h`)).h, hash, `${fn} as in production on 2026-12-24`);
  }
  await notify(GIN, '2601008260', { itemised: false });
  await confirm(GIN);
  // The new deduction run on the DB before the migration: nothing is known to have changed, no call is added.
  await run(GIN, [gin(0.02)], { status: 'unknown' });
  assert.deepEqual(calls, UNCHANGED);
  // New app, DB before the migration: nothing is assumed, so the confirmed and the queued receipts are still shown.
  assert.deepEqual((await work()).entries.map(entry => entry.receiptId).sort(), [GIN, OTHER, SERO]);
  await db.exec(MIGRATION);
  const { h, ...now } = await meta(), { h: _, ...then } = old;
  assert.notEqual(h, old.h);
  assert.deepEqual(now, then);
  const { confirmedShortages, ...rest } = await snapshot();
  assert.deepEqual({ ...rest, receipts: rest.receipts.map(({ inventory_deduction_auto_eligible_at, ...r }) => r) }, oldSnapshot, 'all an older app reads is unchanged');
  assert.deepEqual(confirmedShortages.map(row => Object.keys(row).sort()), [['body_ko', 'facts', 'receipt_id']]);
  t.diagnostic(JSON.stringify({ bytesBefore: JSON.stringify(oldSnapshot).length, bytesAfter: JSON.stringify(await snapshot()).length }));
  await assert.rejects(db.exec(MIGRATION), /already exists/);
  await db.exec('rollback');
  for (const role of ['anon', 'authenticated']) for (const fn of ['pos_inventory_work_snapshot_v1()', 'pos_inventory_confirmed_shortages_v1(array[1::bigint])']) {
    await db.exec(`set role ${role}`);
    await assert.rejects(db.query(`select ${fn}`), /permission denied/);
    await db.exec('reset role');
  }
  await db.exec('set role service_role');
  await assert.rejects(db.query('select * from notification_private.manual_checks'), /permission denied/);
  await db.exec('reset role');
});

test('12/21: the shortage confirmed as text leaves the banner; the notification, its record and other receipts do not change', async () => {
  const history = await stored();
  assert.equal(history.find(row => row.n.subject_id === String(GIN)).c[0].body_ko, '영업일 2026-12-21 · 영수증 2601008260\nSông Cái Floral Gin: 필요 0.071 Chai / 현재 0 Chai (부족 0.071 Chai) · 상품 [Y3(Cốc)] Rượu sông cái flora…\n재고를 확인하고 입고 또는 재고차감 확인 화면에서 처리해 주세요.', 'the very text confirmed in production');
  assert.deepEqual(Object.keys(history.find(row => row.n.subject_id === String(GIN)).n.detail.facts), ['text'], 'as notification 6 in production');
  const status = await work();
  assert.deepEqual([status.count, status.entries.map(entry => entry.receiptId)], [1, [OTHER]], 'same item, day and amount, not confirmed');
  const leader = await work(bar);
  assert.equal(leader.count, 1);
  assert.doesNotMatch(JSON.stringify(leader), /260100|receiptId|refNo|confirmed|body_ko/);
  assert.equal((await work(hall)).count, 0);
  assert.deepEqual(await stored(), history);
});

test('a confirmation covers exactly the confirmed shortage', async () => {
  const cases = async label => {
    const visible = async (why, change, undo, reason) => {
      await change();
      const entry = await shown(GIN);
      assert.ok(entry, `${label}: ${why}`);
      if (reason) assert.ok(entry.reasons.includes(reason), `${label}: ${why} ${entry.reasons}`);
      await undo();
      assert.equal(await shown(GIN), undefined, `${label}: back after ${why}`);
    };
    const set = (on, off) => [() => receipt(GIN, on), () => receipt(GIN, off)];
    await visible('another amount', () => stock(144, 0.02), () => stock(144, 0), 'shortage');
    await visible('unknown stock', () => stock(144, 'null'), () => stock(144, 0), 'quantityUnknown');
    await visible('more sold', () => db.exec('update pos_sales_receipt_lines set quantity=2 where id=41290'), () => db.exec('update pos_sales_receipt_lines set quantity=1 where id=41290'), 'shortage');
    await visible('another short item', async () => { await stock(430, 0); await db.exec(`insert into pos_sales_receipt_lines(id,receipt_id,ref_detail_id,sort_order,item_id,item_code,item_name,quantity,ref_detail_type,inventory_item_type) values (1,${GIN},'x',3,'p341','P3','blue',1,1,5)`); },
      async () => { await stock(430, 2); await db.exec('delete from pos_sales_receipt_lines where id=1'); }, 'shortage');
    await visible('edit in progress', ...set('inventory_deduction_processing_paused=true', 'inventory_deduction_processing_paused=false'), 'blocked');
    await visible('failed edit', ...set("inventory_deduction_processing_error='admin_edit_failed'", 'inventory_deduction_processing_error=null'), 'blocked');
    await visible('stock arrived but not deducted', () => stock(144, 5), () => stock(144, 0));
  };
  await cases('text');

  // The occurrence ends: its confirmation ends with it. The next one needs its own.
  const open = () => one(db, `select id,dedupe_key from notification_private.notifications where subject_id='${GIN}' and status='open'`);
  const first = await open();
  assert.equal((await call(db, 'notification_resolve_v1', first.id, POS, first.dedupe_key, 'deduction_applied', { receiptId: GIN })).status, 'resolved');
  assert.ok(await shown(GIN), 'still short after the resolution');
  await notify(GIN, '2601008260');
  assert.ok(await shown(GIN), 'a new occurrence is not confirmed');
  await confirm(GIN, MASTER);
  assert.equal(await shown(GIN), undefined);
  assert.deepEqual((await snapshot()).confirmedShortages[0].facts, { items: [[144, 0.071]], itemCount: 1 });
  await cases('items');

  // The notification itself changes: the center shows it unresolved again, so does the banner.
  await notify(GIN, '2601008260', { items: [{ ...ginItem, shortageQuantity: 0.5 }] });
  assert.ok((await f.list(OWNER)).some(item => item.subjectId === String(GIN)));
  assert.ok(await shown(GIN));
  await notify(GIN, '2601008260');
  assert.equal(await shown(GIN), undefined);
});

// What the deduction run reports for a receipt: the hold it just recorded and the short items of its own preview.
async function run(id, items, { status = 'observed' } = {}) {
  const row = (await one(db, `select to_jsonb(r) r from pos_sales_receipts r where id=${id}`)).r;
  calls = [];
  const summary = await syncPosDeductionShortageNotifications({ clearedReceiptIds: [], handledReceiptIds: [id], sweep: false, shortages: [{
    receiptId: id, detectedAt: row.inventory_deduction_shortage_detected_at, businessDate: row.business_date, observedUpdatedAt: row.updated_at,
    refNo: row.ref_no, items, observedAppliedWorkflowIds: [] }] });
  assert.equal(summary.state, 'ok');
  assert.equal(summary.factsUpdated, status === 'observed' ? 1 : 0);
  return summary;
}
const UNCHANGED = ['notification_occurrence_state_v2'];
const CHANGED = [...UNCHANGED, 'pos_sales_receipts', 'pos_inventory_deduction_receipts', 'notification_observe_open_v1'];
const gin = quantity => ({ ...ginItem, currentQuantity: quantity, shortageQuantity: Number((0.0714 - quantity).toFixed(6)) });
const centerShows = async id => (await f.list(OWNER)).some(item => item.typeCode === POS && item.subjectId === String(id));
const sent = () => one(db, `select (select count(*)::int from notification_private.notifications) events,(select count(*)::int from notification_private.recipients) recipients,
  (select count(*)::int from notification_private.push_deliveries) pushes,(select count(*)::int from notification_private.manual_checks) checks`);

for (const itemised of [false, true]) test(`FIX 1: after a confirmation (${itemised ? 'item' : 'text'} facts) a changed shortage is unresolved in both places, in the same event, without a push`, async () => {
  const id = GIN;
  await db.exec(`update notification_private.policies set push_enabled=true where type_code='${POS}';
    insert into notification_private.push_subscriptions(user_id,session_iat,device_hash,device_generation,endpoint,p256dh,auth,expires_at)
      values (${OWNER},1790000000,repeat('D',43),1,'https://fcm.googleapis.com/fcm/send/qa','B'||repeat('A',86),repeat('C',22),now()+interval '20 days') on conflict do nothing`);
  const open = await one(db, `select id,dedupe_key from notification_private.notifications where subject_id='${id}' and status='open'`);
  await call(db, 'notification_resolve_v1', open.id, POS, open.dedupe_key, 'deduction_applied', {});
  const pushes = (await sent()).pushes;
  const event = (await notify(id, '2601008260', { itemised })).id;
  const base = await sent();
  assert.ok(base.pushes > pushes, 'a new event does push');
  await confirm(id);
  const both = async () => { const center = await centerShows(id); assert.equal(Boolean(await shown(id)), center); return center; };

  await run(id, [gin(0)], { status: 'same' });
  assert.deepEqual(calls, UNCHANGED, 'no further call while nothing changed');
  assert.equal(await both(), false);

  await stock(144, 0.02);
  assert.equal((await f.badge(OWNER)) > 0, (await f.list(OWNER)).length > 0);
  await run(id, [gin(0.02)]);
  assert.deepEqual(calls.toSorted(), CHANGED.toSorted());
  assert.equal(await both(), true);
  const card = (await f.list(OWNER)).find(item => item.id === event);
  assert.match(card.bodyKo, /현재 0\.02 Chai \(부족 0\.051 Chai\)/);
  assert.deepEqual(card.detail.items, [{ name: 'Sông Cái Floral Gin', unit: 'Chai', shortage: 0.051 }]);
  await run(id, [gin(0.02)], { status: 'same' });
  assert.deepEqual(calls, UNCHANGED);
  assert.deepEqual(await sent(), { ...base, checks: base.checks + 1 }, 'no event, recipient, push or confirmation was added');
  await confirm(id);
  assert.equal(await both(), false);
  await run(id, [gin(0.02)], { status: 'same' });
  assert.equal(await both(), false);

  // The hold is not the recorded one any more, or the run knows no items: nothing is rewritten.
  await db.exec(`insert into pos_inventory_deduction_receipts(id,receipt_id,status) values (900,${id},'applied')`);
  assert.equal((await run(id, [gin(0)], { status: 'stale' })).staleDetection, 1);
  await db.exec('delete from pos_inventory_deduction_receipts where id=900');
  await run(id, [], { status: 'none' });
  assert.deepEqual(calls, UNCHANGED);
  await stock(144, 0);
});

test('FIX-02: a run that was overtaken does not overwrite the newer observation', async () => {
  const stored = () => one(db, `select id,dedupe_key,observation_count,body_ko,detail from notification_private.notifications where subject_id='${GIN}' and status='open'`);
  const start = await stored();
  // The older run has read the state; the newer one reads it, writes and finishes first.
  let newer;
  beforeRpc = async fn => {
    if (fn !== 'notification_observe_open_v1' || newer) return;
    newer = buildShortageNotification({ receiptId: GIN, businessDate: '2026-12-21', refNo: '2601008260', items: [gin(0.03)] });
    assert.equal((await call(db, 'notification_observe_open_v1', start.id, POS, start.dedupe_key, start.observation_count,
      { bodyKo: newer.bodyKo, bodyVi: newer.bodyVi, inventoryTargets: shortageTargets([gin(0.03)], 'BAR9') })).status, 'observed');
  };
  const summary = await run(GIN, [gin(0.04)], { status: 'superseded' });
  beforeRpc = async () => {};
  assert.deepEqual([summary.updateSuperseded, summary.updateFailed], [1, 0]);
  const now = await stored();
  assert.deepEqual([now.body_ko, now.detail.facts.items, now.observation_count], [newer.bodyKo, [[144, 0.041]], start.observation_count + 1]);
  // What an overtaken run wanted to say is said by the next one.
  await run(GIN, [gin(0.04)]);
  assert.deepEqual((await stored()).detail.facts.items, [[144, 0.031]]);
});

test('FIX-02: a confirmation covers re-observations of its hold, never a recurrence before a late resolution', async () => {
  const held = "inventory_deduction_shortage_detected_at=now()-interval '3 days',inventory_deduction_auto_eligible_at=now()-interval '3 days'";
  const both = async () => { const center = await centerShows(GIN); assert.equal(Boolean(await shown(GIN)), center); return center; };
  const applied = (at, status = 'applied') => db.exec(`insert into pos_inventory_deduction_receipts(id,receipt_id,status,applied_at) values (901,${GIN},'${status}',${at})`);
  const same = () => run(GIN, [gin(0)], { status: 'same' });
  const again = async () => { // this run's own preview saw every applied row
    const row = (await one(db, `select to_jsonb(r) r from pos_sales_receipts r where id=${GIN}`)).r; calls = [];
    return syncPosDeductionShortageNotifications({ clearedReceiptIds: [], handledReceiptIds: [GIN], sweep: false, shortages: [{ receiptId: GIN, detectedAt: row.inventory_deduction_shortage_detected_at,
      businessDate: row.business_date, observedUpdatedAt: row.updated_at, refNo: row.ref_no, items: [gin(0)], observedAppliedWorkflowIds: [901] }] });
  };
  await receipt(GIN, held);
  await run(GIN, [gin(0)]);
  await confirm(GIN);
  const base = await sent(), event = (await one(db, `select id from notification_private.notifications where subject_id='${GIN}' and status='open'`)).id;

  // The same event: seen again, after a passing error (new detection time, same queue entry), edited before the
  // confirmation, or deducted before it (the hold is a later change of that receipt).
  await same(); assert.equal(await both(), false);
  await receipt(GIN, "inventory_deduction_shortage_detected_at=now()+interval '1 minute'");
  await same(); assert.equal(await both(), false, 'a renewed detection time alone');
  await receipt(GIN, held);
  await applied("now()-interval '1 day'");
  await same(); assert.equal(await both(), false, 'deducted before the confirmation');
  await db.exec('delete from pos_inventory_deduction_receipts where id=901');
  await applied('null', 'ready');
  await same(); assert.equal(await both(), false, 'a prepared deduction is not one');
  await db.exec('delete from pos_inventory_deduction_receipts where id=901');

  // Recurrences with the very same amount while the event is still open.
  for (const [why, on, off] of [
    ['deducted, then short again', () => applied('clock_timestamp()'), () => db.exec('delete from pos_inventory_deduction_receipts where id=901')],
    ['queued and detected again', () => receipt(GIN, "inventory_deduction_shortage_detected_at=clock_timestamp()+interval '1 second',inventory_deduction_auto_eligible_at=clock_timestamp()"), () => receipt(GIN, held)],
  ]) {
    await on();
    assert.ok(await shown(GIN), `${why}: the banner shows it at once`);
    const before = await sent();
    assert.equal((await again()).factsUpdated, 1, why);
    assert.equal(await both(), true, why);
    assert.equal((await again()).factsUpdated, 0, 'once');
    // Other figures and back again do not bring the old confirmation back.
    await stock(144, 0.02); await run(GIN, [gin(0.02)], { status: why.startsWith('deducted') ? 'stale' : 'observed' }); await stock(144, 0);
    if (!why.startsWith('deducted')) await run(GIN, [gin(0)]);
    assert.equal(await both(), true, `${why}: still`);
    assert.deepEqual(await sent(), before, 'no event, recipient, push or confirmation was added');
    await off();
    assert.equal(await confirm(GIN), event);
    assert.equal(await both(), false);
    await same(); assert.equal(await both(), false, 'the recurrence itself can be confirmed');
  }
  assert.deepEqual(await sent(), { ...base, checks: base.checks + 2 });
});

test('FIX-02: only the POS shortage type gets the new fields', async () => {
  const LEDGER = 'ledger.inventory_purchase_review';
  await f.publish(f.run(300, [f.item('cash', 'store_cash', 6140000, 6182900)]));
  const ledger = await one(db, `select dedupe_key,detail from notification_private.notifications where type_code='${LEDGER}' and status='open'`);
  assert.ok(ledger.detail.facts, 'it has facts of its own');
  const keys = async (type, key) => { const r = await call(db, 'notification_occurrence_state_v2', type, [{ key, since: null }], '{}', 5); return [Object.keys(r).sort(), Object.keys(r.items[0]).sort()]; };
  const old = ['enabledSinceDetection', 'key', 'openFirstObservedAt', 'openId'];
  assert.deepEqual(await keys(LEDGER, ledger.dedupe_key), [['items', 'status', 'sweep'], old]);
  assert.deepEqual((await keys(POS, 'receipt:1:stock'))[1], old, 'nothing open');
  assert.deepEqual((await keys(POS, `receipt:${GIN}:stock`))[1], [...old, 'openBodyKo', 'openFacts', 'openObservationCount', 'openRecurred'].sort());
});

test('FIX 1: an occurrence resolved during the run stays resolved, and only the service can write', async () => {
  const open = await one(db, `select id,dedupe_key from notification_private.notifications where subject_id='${GIN}' and status='open'`);
  const base = await sent();
  beforeRpc = async fn => { if (fn === 'notification_observe_open_v1') await call(db, 'notification_resolve_v1', open.id, POS, open.dedupe_key, 'deduction_applied', {}); };
  const summary = await run(GIN, [gin(0.01)], { status: 'resolved' });
  beforeRpc = async () => {};
  assert.deepEqual([summary.updateFailed, await sent()], [0, base]);
  const good = { bodyKo: 'a', bodyVi: 'b', inventoryTargets: [] };
  const observe = (id, type, key, payload, count = 1) => call(db, 'notification_observe_open_v1', id, type, key, count, payload);
  assert.equal((await observe(open.id, POS, open.dedupe_key, good)).status, 'not_open');
  assert.equal((await observe(open.id, 'ledger.inventory_purchase_review', open.dedupe_key, good)).status, 'invalid_input');
  assert.equal((await observe(open.id, POS, open.dedupe_key, { ...good, bodyVi: null })).status, 'invalid_input');
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`set role ${role}`);
    await assert.rejects(db.query(`select notification_observe_open_v1(1,'x','y',1,'{}')`), /permission denied/);
    await db.exec('reset role');
  }
  await notify(GIN, '2601008260', { itemised: false });
  await confirm(GIN);
});

// n short items on one receipt, through the real snapshot and evaluator.
async function many(n) {
  await db.exec(`delete from pos_sales_receipt_lines where receipt_id=${OTHER};
    insert into inventory(id,quantity,item_name,item_name_vi,unit,part) select 10000+i,0,'QA '||i,'QA '||i,'Chai','bar' from generate_series(1,${n}) i on conflict (id) do update set quantity=0;
    insert into pos_products(id,pos_item_id,item_id,item_code,item_name) select 10000+i,'q'||i,'q'||i,'Q'||i,'QA '||i from generate_series(1,${n}) i on conflict do nothing;
    insert into pos_item_mappings(id,mapping_type,inventory_item_id,quantity_multiplier,pos_product_id) select 10000+i,'direct',10000+i,1,10000+i from generate_series(1,${n}) i on conflict do nothing;
    insert into pos_sales_receipt_lines(id,receipt_id,ref_detail_id,sort_order,item_id,item_code,item_name,quantity,ref_detail_type,inventory_item_type)
      select 10000+i,${OTHER},'m'||i,i,'q'||i,'Q'||i,'QA '||i,1,1,5 from generate_series(1,${n}) i;`);
  await db.exec(`update notification_private.notifications set status='resolved',resolved_at=now(),resolution_reason='qa' where subject_id='${OTHER}' and status='open'`);
  return items(n);
}
const items = (n, changed) => Array.from({ length: n }, (_, k) => ({ inventoryItemId: 10001 + k, inventoryPart: 'bar', inventoryItemName: `QA ${k + 1}`, inventoryUnit: 'Chai',
  posItemNames: [`QA ${k + 1}`], requiredQuantity: 1, currentQuantity: k + 1 === changed ? 0.5 : 0, shortageQuantity: k + 1 === changed ? 0.5 : 1 }));
const both = async () => [Boolean(await shown(OTHER)), await centerShows(OTHER)];

test('FIX 2: an old text confirmation covers up to three listed items, never the ones behind "외 n개"', async () => {
  await notify(OTHER, '2601008261', { itemised: false, items: await many(3) });
  await confirm(OTHER);
  assert.deepEqual(await both(), [false, false]);

  await notify(OTHER, '2601008261', { itemised: false, items: await many(5) });
  await confirm(OTHER);
  assert.equal(Boolean(await shown(OTHER)), true, 'two items were only counted');
  await stock(10004, 0.5); // the fourth: the text stays word for word the same
  assert.equal(buildShortageNotification({ receiptId: OTHER, businessDate: '2026-12-21', refNo: 'x', items: items(5) }).bodyKo,
    buildShortageNotification({ receiptId: OTHER, businessDate: '2026-12-21', refNo: 'x', items: items(5, 4) }).bodyKo);
  assert.equal(Boolean(await shown(OTHER)), true);
  // The next run stores all five; the center follows, and a confirmation of those counts in both.
  await run(OTHER, items(5, 4));
  assert.deepEqual(await both(), [true, true]);
  await confirm(OTHER);
  assert.deepEqual(await both(), [false, false]);
  await run(OTHER, items(5, 4), { status: 'same' });
  await stock(10004, 0);
  await run(OTHER, items(5));
  assert.deepEqual(await both(), [true, true]);
});

test('FIX 2: a text cut at its length limit proves nothing', () => {
  const long = Array.from({ length: 3 }, (_, k) => ({ ...ginItem, inventoryItemId: k + 1, inventoryItemName: 'N'.repeat(60), inventoryUnit: 'U'.repeat(20),
    posItemNames: ['P'.repeat(60), 'Q'.repeat(60)], requiredQuantity: 123456.789, currentQuantity: 1234.567, shortageQuantity: 122222.222 }));
  const detection = { receiptId: 1, businessDate: '2026-12-21', refNo: 'R'.repeat(40), items: long };
  const bodyKo = buildShortageNotification(detection).bodyKo;
  assert.ok(bodyKo.length === 500 && bodyKo.endsWith('…'));
  assert.equal(isSameShortage({ facts: { text: 'x' }, bodyKo }, detection), false);
  assert.equal(isSameShortage({ facts: { text: 'x' }, bodyKo: buildShortageNotification({ ...detection, items: [ginItem] }).bodyKo }, { ...detection, items: [ginItem] }), true);
  assert.equal(isSameShortage({ facts: null, bodyKo }, detection), false);
});

test('FIX 2: item facts list all of 100, 101 and 998 short items; an incomplete list proves nothing', async () => {
  for (const n of [100, 101, 998]) {
    await notify(OTHER, '2601008261', { items: await many(n) });
    const { detail } = await one(db, `select detail,pg_column_size(detail) size from notification_private.notifications where subject_id='${OTHER}' and status='open'`);
    assert.deepEqual([detail.items.length, detail.itemCount, detail.facts.items.length, detail.facts.itemCount], [100, n, n, n]);
    await confirm(OTHER);
    assert.deepEqual(await both(), [false, false], String(n));
    await run(OTHER, items(n), { status: 'same' });
    await stock(10000 + n, 0.5); // the last one
    assert.equal(Boolean(await shown(OTHER)), true, `${n}: the last item changed`);
    await run(OTHER, items(n, n));
    assert.deepEqual(await both(), [true, true]);
  }
  const incomplete = { facts: { itemCount: 101, items: items(100).map(item => [item.inventoryItemId, 1]) } };
  assert.equal(isSameShortage(incomplete, { receiptId: 1, businessDate: null, refNo: null, items: items(101) }), false);
  assert.equal(isSameShortage(incomplete, { receiptId: 1, businessDate: null, refNo: null, items: items(100) }), false);
  await db.exec(`update notification_private.notifications set status='resolved',resolved_at=now(),resolution_reason='qa' where subject_id='${OTHER}' and status='open'`);
});

test('12/17: a physical-count boundary with nothing short is not a banner item, anything unproven is', async () => {
  const before = await one(db, `select to_jsonb(r) r from pos_sales_receipts r where id=${BOUNDARY}`);
  assert.equal((await snapshot()).receipts.some(r => r.id === BOUNDARY), true, 'the source still reports it');
  assert.equal(await shown(BOUNDARY), undefined);
  for (const [change, undo, reason] of [
    [() => stock(439, 0), () => stock(439, 1), 'shortage'],
    [() => stock(439, 'null'), () => stock(439, 1), 'quantityUnknown'],
    [() => receipt(BOUNDARY, 'inventory_deduction_processing_paused=true'), () => receipt(BOUNDARY, 'inventory_deduction_processing_paused=false'), 'blocked'],
    [() => receipt(BOUNDARY, "inventory_deduction_processing_error='stale_admin_edit'"), () => receipt(BOUNDARY, "inventory_deduction_processing_error='stock_check_boundary_requires_review'"), 'blocked'],
    [() => db.exec("update pos_item_mappings set mapping_type='unknown' where id=116"), () => db.exec("update pos_item_mappings set mapping_type='direct' where id=116"), 'blocked'],
  ]) {
    await change();
    assert.ok((await shown(BOUNDARY))?.reasons.includes(reason), reason);
    await undo();
    assert.equal(await shown(BOUNDARY), undefined);
  }
  assert.deepEqual(await one(db, `select to_jsonb(r) r from pos_sales_receipts r where id=${BOUNDARY}`), before);
  assert.equal((await rows(db, `select 1 from notification_private.notifications where subject_id='${BOUNDARY}'`)).length, 0);
});

test('12/24: a receipt waiting for its automatic run is not a banner item, a missed, tried, short or unknown one is', async () => {
  assert.equal(await shown(SERO), undefined);
  assert.equal((await work(hall)).count, 0);
  assert.equal(await shown(SERO, Date.parse('2026-12-24T14:49:59Z')), undefined);
  assert.deepEqual((await shown(SERO, Date.parse('2026-12-24T14:50:00Z'))).reasons, ['deduction'], 'the 14:30 run did not take it');
  for (const [on, off] of [
    ["inventory_deduction_pending_status='failed'", 'inventory_deduction_pending_status=null'],
    ["inventory_deduction_pending_status='stale_preview:x'", 'inventory_deduction_pending_status=null'],
    ['inventory_deduction_last_checked_at=now()', 'inventory_deduction_last_checked_at=null'],
    ['inventory_deduction_auto_eligible_at=null', "inventory_deduction_auto_eligible_at='2026-12-24T14:25:20Z'"],
    ['inventory_deduction_processing_paused=true', 'inventory_deduction_processing_paused=false'],
    ["inventory_deduction_processing_error='x'", 'inventory_deduction_processing_error=null'],
  ]) {
    await receipt(SERO, on);
    assert.ok(await shown(SERO), on);
    await receipt(SERO, off);
  }
  for (const [quantity, reason] of [[0, 'shortage'], ['null', 'quantityUnknown']]) {
    await stock(20, quantity);
    assert.ok((await shown(SERO)).reasons.includes(reason));
    await stock(20, 51);
  }
  assert.equal(await shown(SERO), undefined);
});

test('the expected run follows vercel.json', () => {
  const crons = Object.fromEntries(JSON.parse(read('vercel.json')).crons.map(cron => [cron.path, cron.schedule]));
  assert.equal(crons['/api/cron/sales-deductions'], '*/15 10-18 * * *');
  assert.equal(crons['/api/cron/sales-deductions-final'], '5 20 * * *');
  for (const [from, to] of [['2026-12-24T14:25:20Z', '2026-12-24T14:30:00Z'], ['2026-12-24T14:30:00Z', '2026-12-24T14:45:00Z'],
    ['2026-12-24T18:45:00Z', '2026-12-24T20:05:00Z'], ['2026-12-24T20:05:00Z', '2026-12-25T10:00:00Z'], ['2026-12-25T02:00:00Z', '2026-12-25T10:00:00Z']]) {
    assert.equal(new Date(nextDeductionRun(Date.parse(from))).toISOString(), to.replace('Z', '.000Z'));
  }
});
