// BABA-NOTIFICATION-10A on the production migration order with the real inventory, ledger and projection
// functions (isolated PGlite, synthetic rows only). 20261223110500: purchase_pending retired, purchase_review
// decided on its own, older callers keep working. The ledger comparison is tested in notifications-10b-*.
import assert from 'node:assert/strict';
import test from 'node:test';
import { refineFixture } from './helpers/work-refine-fixture.mjs';
import { RETIRE_PENDING_MIGRATION, agePolicySql } from './helpers/work-notification-fixture.mjs';

const PENDING = 'ledger.inventory_purchase_pending', REVIEW = 'ledger.inventory_purchase_review';
const FAILED = 'ledger.inventory_projection_failed', LOW = 'inventory.low_stock', PAY = 'partner.supplier_payment_unconfirmed';
const OWNER = 2, MASTER = 8, MANAGER = 9;
const rows = async (db, sql, args = []) => (await db.query(sql, args)).rows;
const one = async (db, sql, args) => (await rows(db, sql, args))[0];
async function call(db, fn, ...args) {
  await db.exec('set role service_role');
  try {
    const params = args.map((v, i) => `$${i + 1}${Array.isArray(v) ? (typeof v[0] === 'number' ? '::bigint[]' : '::text[]') : v && typeof v === 'object' ? '::jsonb' : ''}`).join(',');
    return (await db.query(`select public.${fn}(${params}) r`, args.map(v => v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v))).rows[0].r;
  } finally { await db.exec('reset role'); }
}
const policy = async (db, type, { enabled = true, push = false } = {}) => {
  const p = await one(db, 'select revision,rules from notification_private.policies where type_code=$1', [type]);
  return call(db, 'notification_policy_update_v1', OWNER, type, p.revision, { enabled, inAppEnabled: true, pushEnabled: push, rules: p.rules });
};
const on = async (db, type, options) => {
  assert.equal((await policy(db, type, options)).status, 'ok');
  await db.exec(`${agePolicySql(type, '20 days')}
    update notification_private.push_scopes set updated_at = now() - interval '20 days';`);
};
const events = (db, type = REVIEW) => rows(db, `select n.id::int id,n.subject_type,n.subject_id,n.status,n.title_ko,n.title_vi,n.body_ko,n.body_vi,n.href,n.dedupe_key,
  n.resolution_reason,n.occurred_at,n.observation_count seen,
  (select array_agg(r.user_id::int order by r.user_id) from notification_private.recipients r where r.notification_id=n.id) users
  from notification_private.notifications n where n.type_code=$1 order by n.id`, [type]);
const sync = (db, type, id) => call(db, 'notification_work_sync_v1', type, id);
const found = async (db, types = null, force = true) => call(db, 'notification_work_candidates_v1', 50, force, types);
const project = (db, id) => call(db, 'ledger_project_inventory_purchase_log_v1', id, OWNER);
/** A received purchase; partner null = not linked, so its ledger candidate normally waits for confirmation. */
const receipt = (db, id, { date = '2026-12-22', partner = null, quantity = 10 } = {}) => db.query(`insert into inventory_logs(id,item_id,item_name,item_name_vi,category,unit,
    change_quantity,new_purchase_price,new_supplier,business_date,source,reason,purchase_supplier_partner_id,source_actor_user_id)
  values ($1,1,'QA 맥주','QA Bia','Drinks','can',$2,20000,$3,$4,'quick_save','purchase',$5,1)`,
[id, quantity, partner === null ? 'Unmapped Vendor' : 'Won Mart', date, partner]);
const review = (db, id) => db.query(`insert into ledger_inventory_projection_status(inventory_log_id,status,code,updated_at) values ($1,'review_required','QUANTITY_MISMATCH',now())
  on conflict (inventory_log_id) do update set status='review_required',code='QUANTITY_MISMATCH',updated_at=now()`, [id]);
const financial = async db => JSON.stringify([
  await rows(db, 'select * from ledger_transactions order by id'), await rows(db, 'select * from ledger_movements order by id'),
  await rows(db, 'select * from ledger_payables order by id'), await rows(db, 'select * from ledger_payable_allocations order by payable_id'),
  await rows(db, 'select * from ledger_candidates order by id'), await rows(db, 'select * from inventory_logs order by id'),
  await rows(db, 'select * from inventory order by id'), await rows(db, 'select * from ledger_inventory_projection_status order by 1')]);
const fixture = async ({ retire = true } = {}) => {
  const db = await refineFixture();
  if (retire) await db.exec(RETIRE_PENDING_MIGRATION);
  return db;
};
const KEY = 'B' + 'A'.repeat(86), AUTH = 'C'.repeat(22);
const subscribe = (db, user, mark) => db.exec(`insert into notification_private.push_devices(device_hash,user_id,generation,nonce,issued_ms,session_iat) values (repeat('${mark}',43),${user},1,repeat('n',22),1000,1790000000);
  insert into notification_private.push_subscriptions(user_id,session_iat,device_hash,device_generation,endpoint,p256dh,auth,expires_at)
  values (${user},1790000000,repeat('${mark}',43),1,'https://fcm.googleapis.com/fcm/send/10a-${mark}','${KEY}','${AUTH}',now()+interval '2 days')`);

test('retire: 13 -> 12 listed types, policies, audit, other types and business rows unchanged; second run refused', async t => {
  const db = await fixture({ retire: false });
  try {
    await receipt(db, 700); await project(db, 700);
    await db.exec(`update notification_private.policies set enabled = true, push_enabled = true where type_code = '${PENDING}';
      insert into notification_private.notifications(type_code,domain,severity,dedupe_key,title_ko,title_vi,subject_type,subject_id,policy_revision)
        values ('${PENDING}','ledger','normal','work:9:1','입고 확정대기','Phiếu nhập chờ xác nhận','inventory_purchase','9',1);
      insert into notification_private.work_checks values ('${PENDING}',700,now(),2);
      insert into notification_private.work_marks(type_code,subject_id,edge) values ('${PENDING}',700,'change');`);
    const others = `select type_code,enabled,in_app_enabled,push_enabled,rules,revision,updated_at from notification_private.policies where type_code <> '${PENDING}' order by 1`;
    const before = await rows(db, others), money = await financial(db);
    const audits = await one(db, 'select count(*)::int n from notification_private.policy_audit');
    const listed = (await call(db, 'notification_policy_list_v1', OWNER)).types.map(x => x.code);
    const total = (await one(db, 'select count(*)::int n from notification_private.types')).n;
    const start = performance.now();
    await db.exec(RETIRE_PENDING_MIGRATION);
    t.diagnostic(`install ${(performance.now() - start).toFixed(0)} ms (PGlite)`);
    const after = (await call(db, 'notification_policy_list_v1', OWNER)).types.map(x => x.code);
    assert.deepEqual(listed.filter(code => !after.includes(code)), [PENDING]);
    assert.equal(after.length, listed.length - 1);
    assert.deepEqual([(await one(db, 'select count(*)::int n from notification_private.types')).n,
      (await one(db, 'select count(*)::int n from notification_private.types where retired_at is not null')).n], [total, 2], 'type rows stay');
    assert.deepEqual(await rows(db, others), before, 'the review type and every other policy keep their state');
    assert.equal(before.find(x => x.type_code === REVIEW).enabled, false);
    assert.deepEqual(await one(db, 'select count(*)::int n from notification_private.policy_audit'), audits);
    assert.equal(await financial(db), money);
    assert.deepEqual((await events(db, PENDING)).map(e => [e.status, e.resolution_reason]), [['resolved', 'type_retired']]);
    assert.deepEqual(await rows(db, 'select type_code,subject_id::int id,failures from notification_private.work_checks'), [{ type_code: REVIEW, id: 700, failures: 2 }]);
    assert.deepEqual(await rows(db, 'select type_code,subject_id::int id from notification_private.work_marks'), [{ type_code: REVIEW, id: 700 }]);
    // The waiting candidate and its banner state are untouched.
    assert.equal((await one(db, 'select state from notification_private.inventory_projection_work(700)')).state, 'pending');
    assert.deepEqual((await call(db, 'ledger_inventory_work_summary_v1', '2026-12-01')).groups.pending.targets.map(x => x.rootId), [700]);
    await assert.rejects(db.exec(RETIRE_PENDING_MIGRATION), /already exists|Unexpected/);
  } finally { await db.close(); }
});

test('retired type: not configurable, created, found or pushed, also from an older app', async () => {
  const db = await fixture();
  try {
    assert.equal((await policy(db, PENDING)).status, 'not_found');
    for (const column of ['enabled', 'push_enabled']) {
      await assert.rejects(db.exec(`update notification_private.policies set ${column} = true where type_code = '${PENDING}'`), /inventory_purchase_pending_retired/);
    }
    assert.ok(!(await call(db, 'notification_push_scope_list_v1', OWNER)).typeAreas.some(x => x.typeCode === PENDING));
    assert.equal((await call(db, 'notification_upsert_v2', PENDING, 'work:700:1', { titleKo: 'x', titleVi: 'x' }, new Date().toISOString())).status, 'disabled');
    assert.equal((await sync(db, PENDING, 700)).status, 'invalid_input');
    // A normal waiting purchase with the review type ON: nothing.
    await on(db, REVIEW);
    await receipt(db, 700); assert.equal((await project(db, 700)).status, 'pending');
    assert.deepEqual((await sync(db, REVIEW, 700)).results.map(r => [r.type, r.status]), [[REVIEW, 'obsolete']]);
    assert.deepEqual([...await events(db, PENDING), ...await events(db)], []);
    // A delivery already queued or already claimed for it is never sent.
    await db.exec(`alter table notification_private.policies drop constraint inventory_purchase_pending_retired;
      update notification_private.policies set enabled = true, push_enabled = true where type_code='${PENDING}';
      insert into notification_private.notifications(type_code,domain,severity,dedupe_key,title_ko,title_vi,subject_id,occurred_at,policy_revision) values ('${PENDING}','ledger','normal','work:700:1','x','x','700',now(),1);`);
    await subscribe(db, OWNER, '1');
    const { id } = await one(db, `insert into notification_private.push_deliveries(notification_id,subscription_id,user_id,expires_at,scope_all_generation,scope_area_code,scope_area_generation)
      select n.id,s.id,${OWNER},now()+interval '10 minutes',0,'LEDGER',0 from notification_private.notifications n, notification_private.push_subscriptions s where n.type_code='${PENDING}' returning id::int id`);
    assert.deepEqual((await call(db, 'notification_push_claim_v1', null, 10, 90)).items, []);
    assert.equal((await one(db, 'select last_error from notification_private.push_deliveries where id=$1', [id])).last_error, 'not_allowed');
    const token = '11111111-1111-4111-8111-111111111111';
    await db.query("update notification_private.push_deliveries set status='sending',claim_token=$2,claimed_at=now(),last_error=null where id=$1", [id, token]);
    assert.equal((await call(db, 'notification_push_device_preference_ready_v1', id, token)).send, false);
  } finally { await db.close(); }
});

test('older app requests naming the pending type still synchronize the other types; the lease is shared', async () => {
  const db = await fixture();
  try {
    await on(db, LOW); await on(db, REVIEW);
    await db.exec("alter table inventory add column if not exists low_stock_threshold numeric, add column if not exists low_stock_enabled boolean, add column if not exists is_active boolean default true, add column if not exists item_name_vi text;");
    const old = [LOW, PENDING, REVIEW, PAY];
    await db.exec(`insert into notification_private.work_marks(type_code,subject_id,edge) values ('${LOW}',1,'change')`);
    const first = await found(db, old, false);
    assert.equal(first.status, 'ok');
    assert.ok(first.items.some(i => i.type === LOW) && first.lease);
    assert.equal((await found(db, [LOW, REVIEW, PAY], false)).status, 'throttled', 'same group as the current app');
    assert.deepEqual(await call(db, 'notification_work_release_v1', old, first.lease), { status: 'ok', again: true });
    assert.equal((await found(db, [PENDING], true)).status, 'invalid_input');
    // A write path names a purchase or a candidate: the root is decided for the review type.
    await receipt(db, 701); await project(db, 701); await review(db, 701);
    assert.deepEqual((await call(db, 'notification_work_sync_targets_v1', 'purchase_log', [701])).results.map(r => [r.type, Number(r.subject)]), [[REVIEW, 701]]);
    const { id } = await one(db, "select id::int id from ledger_candidates where source_key='inventory-log:701'");
    assert.deepEqual((await call(db, 'notification_work_sync_targets_v1', 'ledger_candidate', [id])).results.map(r => [r.type, Number(r.subject)]), [[REVIEW, 701]]);
  } finally { await db.close(); }
});

test('internal review: found, created, resolved without the pending type; text, link and recipients; failure type unchanged', async () => {
  const db = await fixture();
  try {
    await on(db, REVIEW);
    // A waiting purchase whose correction makes it a review (item mismatch in the family).
    await receipt(db, 710); await project(db, 710);
    assert.ok((await found(db)).items.some(i => i.type === REVIEW && Number(i.subject) === 710), 'waiting candidates stay a source of review work');
    await sync(db, REVIEW, 710);
    assert.deepEqual(await events(db), []);
    await db.exec(`set session_replication_role = replica;
      insert into inventory_logs(id,item_id,item_name,unit,change_quantity,new_purchase_price,business_date,source,reason,correction_of_inventory_log_id)
      values (711,1,'QA 맥주','box',-1,20000,'2026-12-22','quick_save','purchase',710);
      insert into ledger_inventory_projection_status(inventory_log_id,status,code,updated_at) values (711,'review_required','QUANTITY_MISMATCH',now()+interval '1 second');
      set session_replication_role = origin;`);
    assert.ok((await found(db)).items.some(i => i.type === REVIEW && Number(i.subject) === 710));
    assert.deepEqual((await sync(db, REVIEW, 710)).results.map(r => [r.type, r.status]), [[REVIEW, 'created']]);
    const [event] = await events(db);
    assert.deepEqual([event.title_ko, event.title_vi], ['입고 장부 검토 필요', 'Cần kiểm tra sổ nhập kho']);
    assert.equal(event.body_ko, 'QA 맥주 · 2026-12-22 · 입고 원본 불일치\n장부내역에서 입고 내용을 검토해 주세요.');
    assert.equal(event.body_vi, 'QA Bia · 2026-12-22 · Phiếu nhập gốc không khớp\nVui lòng kiểm tra nội dung phiếu nhập trong sổ.');
    assert.equal(event.href, '/admin/ledger/entries?month=2026-12&inventoryLogId=710&sourceKey=inventory-log%3A710&inventoryProjection=1');
    assert.deepEqual(event.users, [OWNER, MASTER]);
    assert.equal((await call(db, 'notification_unread_count_v1', MANAGER)).openCount, 0);
    assert.equal((await sync(db, REVIEW, 710)).results[0].status, 'observed', 'no second one');
    await db.exec("set session_replication_role = replica; delete from ledger_inventory_projection_status where inventory_log_id=711; delete from inventory_logs where id=711; set session_replication_role = origin");
    assert.equal((await one(db, 'select state from notification_private.inventory_projection_work(710)')).state, 'pending', 'consistent again: waiting is not a review');
    assert.equal((await sync(db, REVIEW, 710)).results[0].status, 'resolved');
    assert.equal((await one(db, 'select enabled from notification_private.policies where type_code=$1', [FAILED])).enabled, false, 'fixture default kept');
    assert.ok((await call(db, 'notification_policy_list_v1', OWNER)).types.some(x => x.code === FAILED));
  } finally { await db.close(); }
});
