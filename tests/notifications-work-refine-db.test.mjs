// BABA-NOTIFICATION-09-EXPANSION-REFINE (20261222083500) on the production migration order with the real
// supplier alias, inventory and ledger tables (isolated PGlite, synthetic rows only):
// A. sales.pos_unpaid_long retired, B. push for the two supplier types, C. supplier payment groups.
import assert from 'node:assert/strict';
import test from 'node:test';
import { refineFixture } from './helpers/work-refine-fixture.mjs';
import { REFINE_MIGRATION, agePolicySql } from './helpers/work-notification-fixture.mjs';

const PAY = 'partner.supplier_payment_unconfirmed', ALIAS = 'partner.supplier_registration_pending', POS = 'sales.pos_unpaid_long';
const OWNER = 2, MASTER = 8;
const DAY = 24 * 60; // minutes
const rows = async (db, sql, args = []) => (await db.query(sql, args)).rows;
const one = async (db, sql, args) => (await rows(db, sql, args))[0];
async function call(db, fn, ...args) {
  await db.exec('set role service_role');
  try {
    const params = args.map((v, i) => `$${i + 1}${Array.isArray(v) ? (typeof v[0] === 'number' ? '::bigint[]' : '::text[]') : v && typeof v === 'object' ? '::jsonb' : ''}`).join(',');
    return (await db.query(`select public.${fn}(${params}) r`, args.map(v => v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v))).rows[0].r;
  } finally { await db.exec('reset role'); }
}
const policy = async (db, type, { enabled = true, inApp = true, push = false, rules } = {}) => {
  const p = await one(db, 'select revision,rules from notification_private.policies where type_code=$1', [type]);
  return call(db, 'notification_policy_update_v1', OWNER, type, p.revision, { enabled, inAppEnabled: inApp, pushEnabled: push, rules: rules ?? p.rules });
};
/** Test clock: install, policy change and upper switches lie before the business facts written by a test. */
const age = (db, type, interval = '20 days', { refine = true } = {}) => db.exec(`${agePolicySql(type, interval)}
  ${refine ? "update notification_private.work_runtime set supplier_payment_from = now() - interval '20 days';" : ''}
  update notification_private.push_scopes set updated_at = now() - interval '20 days';`);
const on = async (db, type, options) => { assert.equal((await policy(db, type, options)).status, 'ok'); await age(db, type); };
/** One received purchase and its confirmed booking, times in minutes before now. */
async function purchase(db, id, { party = 11, partner = party, ago = DAY + 10, booked = ago, amount = 100000, verification = 'pending',
  source = 'inventory_purchase_candidate', snapshotPartner = partner, corrects = null, log = id, txParty = party } = {}) {
  await db.exec('set session_replication_role = replica');
  try {
    if (log === id) await db.query(`insert into inventory_logs(id,item_id,item_name,unit,change_quantity,new_purchase_price,purchase_supplier_partner_id,business_date,source,reason,created_at)
      values ($1,1,'QA','can',1,$2,$3,'2026-12-19','quick_save','purchase',now() - make_interval(mins => $4))`, [id, amount, partner, ago]);
    await db.query(`insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,recognition_month,amount,party_id,status,source_type,source_key,source_snapshot,correction_of_id,created_by,confirmed_by,category_id)
      overriding system value values ($1::bigint,gen_random_uuid(),'expense',now(),'2026-12-19','2026-12-01',$2,$3,'confirmed',$4,'qa:'||($1::bigint)::text,$5,$6,1,1,1)`,
    [id, amount, txParty, source, JSON.stringify({ inventory_log_id: log, ...(snapshotPartner ? { purchase_supplier_partner_id: snapshotPartner } : {}),
      ...(verification ? { paymentVerification: verification } : {}) }), corrects]);
    await db.query(`insert into ledger_payables(id,expense_transaction_id,party_id,original_amount,status,created_at,updated_at)
      overriding system value values ($1,$1,$2,$3,'unpaid',now() - make_interval(mins => $4),now())`, [id, party, amount, booked]);
  } finally { await db.exec('set session_replication_role = origin'); }
}
let payment = 500000;
async function pay(db, payable, amount, { type = 'payable_payment', status = 'confirmed', ago = 0 } = {}) {
  payment += 1;
  await db.exec('set session_replication_role = replica');
  try {
    await db.query(`insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,amount,status,created_by,confirmed_by)
      overriding system value values ($1,gen_random_uuid(),$3,now(),'2026-12-20',$2,$4,1,1)`, [payment, amount, type, status]);
    await db.query('insert into ledger_payable_allocations(payable_id,payment_transaction_id,allocated_amount,created_at) values ($1,$2,$3,now() - make_interval(mins => $4))', [payable, payment, amount, ago]);
    await db.query(`update ledger_payables p set status = case when a.paid >= p.original_amount then 'paid' else 'partially_paid' end, updated_at = now()
      from (select sum(allocated_amount) paid from ledger_payable_allocations where payable_id = $1) a where p.id = $1`, [payable]);
  } finally { await db.exec('set session_replication_role = origin'); }
}
const cancel = async (db, id) => {
  await db.exec('set session_replication_role = replica');
  await db.query("update ledger_transactions set status='cancelled' where id=$1", [id]);
  await db.query("update ledger_payables set status='cancelled', updated_at=now() where id=$1", [id]);
  await db.exec('set session_replication_role = origin');
};
const sync = async (db, party, type = PAY) => {
  const result = await call(db, 'notification_work_sync_v1', type, party);
  assert.equal(result.status, 'ok', JSON.stringify(result));
  return result.results[0];
};
const found = async (db, type = PAY) => (await call(db, 'notification_work_candidates_v1', 50, true, null)).items
  .filter(i => i.type === type).map(i => Number(i.subject)).sort((a, b) => a - b);
const events = (db, type = PAY) => rows(db, `select n.id::int id,n.subject_id,n.status,n.body_ko,n.body_vi,n.title_ko,n.title_vi,n.href,n.occurred_at,n.dedupe_key,
  (select array_agg(r.user_id::int order by r.user_id) from notification_private.recipients r where r.notification_id=n.id) users
  from notification_private.notifications n where n.type_code=$1 order by n.id`, [type]);
const deliveries = db => rows(db, 'select id::int id,notification_id::int notification_id,status,last_error from notification_private.push_deliveries order by id');
const items = db => rows(db, 'select inventory_log_id::int log,party_id::int party,generation from notification_private.supplier_payment_items order by 1,2');
const openCount = async (db, user = OWNER) => (await call(db, 'notification_unread_count_v1', user)).openCount;
const later = (db, party, type = PAY) => db.query("update notification_private.work_checks set checked_at = now() - interval '1 hour' where type_code=$1 and subject_id=$2", [type, party]);
const KEY = 'B' + 'A'.repeat(86), AUTH = 'C'.repeat(22);
const subscribe = (db, user, mark) => db.exec(`insert into notification_private.push_devices(device_hash,user_id,generation,nonce,issued_ms,session_iat) values (repeat('${mark}',43),${user},1,repeat('n',22),1000,1790000000);
  insert into notification_private.push_subscriptions(user_id,session_iat,device_hash,device_generation,endpoint,p256dh,auth,expires_at)
  values (${user},1790000000,repeat('${mark}',43),1,'https://fcm.googleapis.com/fcm/send/refine-${mark}','${KEY}','${AUTH}',now()+interval '2 days')`);

test('install: retirement, channels and floor; no scan, nothing created, other policies and settings kept', async t => {
  const db = await refineFixture({ refine: false });
  try {
    await db.exec(`update notification_private.policies set enabled = true where type_code in ('${ALIAS}','${PAY}')`);
    await age(db, PAY, '20 days', { refine: false }); await purchase(db, 700, { ago: 30 * DAY / 24 });
    await purchase(db, 701);
    // An occurrence recorded under the old per-payable rule and an unpaid receipt that was notified.
    const old = (await call(db, 'notification_work_sync_v1', PAY, 701)).results[0];
    assert.equal(old.status, 'created', JSON.stringify(old));
    await db.exec(`update notification_private.policies set enabled = true, push_enabled = true where type_code = '${POS}';
      insert into notification_private.notifications(type_code,domain,severity,dedupe_key,title_ko,title_vi,subject_type,subject_id,policy_revision)
      select '${POS}','sales','warning','work:9:1','POS 장기 미결제','POS chưa thanh toán lâu','pos_receipt','9',1;`);
    const before = await rows(db, `select type_code,enabled,in_app_enabled,push_enabled,rules,revision,updated_at from notification_private.policies where type_code <> '${POS}' order by 1`);
    const audits = await one(db, 'select count(*)::int n from notification_private.policy_audit');
    const ledger = await rows(db, 'select * from ledger_payables order by id');
    const start = performance.now();
    await db.exec(REFINE_MIGRATION);
    t.diagnostic(`install ${(performance.now() - start).toFixed(0)} ms (PGlite)`);
    assert.deepEqual(await rows(db, `select type_code,enabled,in_app_enabled,push_enabled,rules,revision,updated_at from notification_private.policies where type_code <> '${POS}' order by 1`), before);
    assert.deepEqual(await one(db, 'select count(*)::int n from notification_private.policy_audit'), audits);
    assert.deepEqual(await rows(db, 'select * from ledger_payables order by id'), ledger);
    assert.deepEqual((await events(db)).map(e => [e.subject_id, e.status]), [['701', 'resolved']], 'old rule occurrence ended, history kept');
    assert.deepEqual((await events(db, POS)).map(e => e.status), ['resolved']);
    assert.deepEqual(await items(db), []);
    assert.deepEqual(await rows(db, "select type_code,area_code,requires_occurred_at from notification_private.type_push_areas where type_code like 'partner.%' or type_code like 'sales.pos%' order by 1"),
      [PAY, ALIAS].sort().map(type_code => ({ type_code, area_code: 'PARTNER', requires_occurred_at: true })));
    // Existing leftover: due before the install -> decided once, never sent, not even after OFF -> ON.
    assert.equal((await sync(db, 11)).status, 'obsolete');
    assert.deepEqual(await items(db), [{ log: 700, party: 11, generation: null }, { log: 701, party: 11, generation: null }]);
    await policy(db, PAY, { enabled: false }); await policy(db, PAY);
    assert.deepEqual(await found(db), []);
    assert.equal((await events(db)).length, 1);
    await assert.rejects(db.exec(REFINE_MIGRATION), /already exists|Unexpected/, 'a second run is refused');
  } finally { await db.close(); }
});

test('A. retired type: not listed, not configurable, not created, not pushed; history stays', async () => {
  const db = await refineFixture();
  try {
    const list = await call(db, 'notification_policy_list_v1', OWNER);
    assert.ok(!list.types.some(x => x.code === POS));
    assert.ok(list.types.some(x => x.code === PAY) && list.types.some(x => x.code === ALIAS));
    assert.equal((await one(db, 'select count(*)::int n from notification_private.types')).n - list.types.length, 1, 'DB keeps the type row');
    const scopes = await call(db, 'notification_push_scope_list_v1', OWNER);
    assert.ok(!scopes.typeAreas.some(x => x.typeCode === POS));
    for (const code of [PAY, ALIAS]) assert.equal(scopes.typeAreas.find(x => x.typeCode === code).areaCode, 'PARTNER');
    assert.equal((await policy(db, POS)).status, 'not_found');
    await assert.rejects(db.exec(`update notification_private.policies set enabled = true where type_code = '${POS}'`), /pos_unpaid_long_retired/);
    await assert.rejects(db.exec(`update notification_private.policies set push_enabled = true where type_code = '${POS}'`), /pos_unpaid_long_retired/);
    await db.exec('set session_replication_role = replica');
    await db.exec("insert into pos_sales_receipts(id,source,payment_status,is_canceled,status_changed_at,business_date,ref_no,final_amount) values (900,'cukcuk',1,false,now()-interval '45 minutes',((now() at time zone 'Asia/Ho_Chi_Minh')-interval '3 hours')::date,'R900',1000)");
    await db.exec('set session_replication_role = origin');
    assert.deepEqual(await found(db, POS), []);
    assert.equal((await call(db, 'notification_work_sync_v1', POS, 900)).status, 'invalid_input');
    assert.equal((await call(db, 'notification_work_sync_targets_v1', 'pos_receipt', [900])).status, 'invalid_input');
    assert.equal((await call(db, 'notification_upsert_v2', POS, 'work:900:1', { titleKo: 'x', titleVi: 'x' }, new Date().toISOString())).status, 'disabled');
    assert.deepEqual(await events(db, POS), []);
    // A delivery that was already waiting is blocked at claim; one already claimed at the pre-send check.
    await db.exec(`alter table notification_private.policies drop constraint pos_unpaid_long_retired;
      update notification_private.policies set enabled = true, push_enabled = true where type_code='${POS}';
      insert into notification_private.notifications(type_code,domain,severity,dedupe_key,title_ko,title_vi,occurred_at,policy_revision) values ('${POS}','sales','warning','work:901:1','x','x',now(),1);`);
    await subscribe(db, OWNER, '1');
    const { id } = await one(db, `insert into notification_private.push_deliveries(notification_id,subscription_id,user_id,expires_at,scope_all_generation,scope_area_code,scope_area_generation)
      select n.id,s.id,${OWNER},now()+interval '10 minutes',0,'SALES',0 from notification_private.notifications n, notification_private.push_subscriptions s where n.type_code='${POS}' returning id::int id`);
    const claim = await call(db, 'notification_push_claim_v1', null, 10, 90);
    assert.deepEqual(claim.items, []);
    assert.equal((await deliveries(db))[0].last_error, 'not_allowed');
    const token = '11111111-1111-4111-8111-111111111111';
    await db.query("update notification_private.push_deliveries set status='sending',claim_token=$2,claimed_at=now(),last_error=null where id=$1", [id, token]);
    assert.equal((await call(db, 'notification_push_device_preference_ready_v1', id, token)).send, false);
  } finally { await db.close(); }
});

test('C. 24 hours after receipt, prepaid pending only', async () => {
  const db = await refineFixture();
  try {
    await on(db, PAY);
    await purchase(db, 700, { ago: DAY - 1 });
    assert.deepEqual(await found(db), [], '23h59m');
    assert.equal((await sync(db, 11)).status, 'obsolete');
    assert.deepEqual(await items(db), [], 'not decided yet');
    // The exact boundary, on one transaction clock.
    await db.exec('begin');
    const due = async interval => {
      await db.query(`update inventory_logs set created_at = now() - $1::interval where id = 700`, [interval]);
      return (await one(db, 'select count(*)::int n from notification_private.supplier_payment_due(11)')).n;
    };
    assert.deepEqual([await due('23:59:59.999'), await due('24:00:00')], [0, 1]);
    await db.exec('rollback');
    // Paid or covered by a prepayment within 24 hours; postpaid / unspecified nature; unclear links.
    await purchase(db, 701); await pay(db, 701, 100000);
    await purchase(db, 702); await pay(db, 702, 100000, { type: 'supplier_prepayment' });
    await purchase(db, 703, { party: 12, verification: null });
    await purchase(db, 704, { verification: 'confirmed' });
    await purchase(db, 705, { snapshotPartner: 12 });
    await purchase(db, 706, { txParty: 12 });
    await purchase(db, 707, { log: 999999 });
    await purchase(db, 708); await cancel(db, 708);
    await purchase(db, 709); await pay(db, 709, 100000, { status: 'cancelled' });
    await db.exec("set session_replication_role = replica; update ledger_payables set status='unpaid' where id=709; set session_replication_role = origin");
    await later(db, 11);
    assert.deepEqual(await found(db), [11], 'only 709: its payment was cancelled');
    assert.equal((await sync(db, 11)).status, 'created');
    assert.deepEqual((await items(db)).map(i => i.log), [709]);
    // Current payment terms are not consulted: a recorded pending booking of a now postpaid supplier counts.
    await purchase(db, 710, { party: 12 });
    assert.deepEqual(await found(db), [12]);
    assert.equal((await sync(db, 12)).status, 'created');
    assert.deepEqual((await events(db)).map(e => [e.subject_id, e.users]), [['11', [OWNER, MASTER]], ['12', [OWNER, MASTER]]]);
  } finally { await db.close(); }
});

test('C. one notification per supplier: grouping, partial payment, resolve and the next round', async () => {
  const db = await refineFixture();
  try {
    await on(db, PAY, { push: true });
    await subscribe(db, OWNER, '1');
    for (const [id, amount, ago] of [[700, 1000000, DAY + 20], [701, 2000000, DAY + 15], [702, 270000, DAY + 10]]) await purchase(db, id, { amount, ago });
    const created = await sync(db, 11);
    assert.equal(created.status, 'created');
    const [event] = await events(db);
    assert.equal(event.title_ko, '거래처 결제 확인 필요');
    assert.equal(event.body_ko, 'OK FOOD · 알림 시 3건 · 잔액 3,270,000₫\n미납금 현황의 기타에서 결제를 확인해 주세요.');
    assert.equal(event.body_vi, 'OK FOOD · Lúc báo 3 phiếu · nợ 3,270,000₫\nVui lòng kiểm tra thanh toán ở mục Khác của công nợ.');
    assert.equal(event.href, '/admin/ledger/payables', 'opens on the current month');
    const { received } = await one(db, "select created_at + interval '24 hours' received from inventory_logs where id = 700");
    assert.equal(+event.occurred_at, +received, 'fact time = the first item reaching 24 hours');
    assert.equal((await deliveries(db)).length, 1);
    assert.equal(await openCount(db), 1);
    // Repeated sweeps change nothing.
    for (let i = 0; i < 3; i++) assert.deepEqual([(await sync(db, 11)).status, await found(db)], ['observed', []]);
    // A later item joins silently, on its own 24 hours.
    await purchase(db, 703, { ago: DAY - 5, amount: 50000 });
    assert.deepEqual(await found(db), []);
    await db.exec("update inventory_logs set created_at = created_at - interval '6 minutes' where id = 703"); await later(db, 11);
    assert.deepEqual(await found(db), [11]);
    assert.equal((await sync(db, 11)).status, 'observed');
    assert.deepEqual([(await events(db)).length, (await deliveries(db)).length], [1, 1], 'no second event or push');
    assert.deepEqual((await events(db))[0].body_ko, event.body_ko, 'as when notified');
    // Partial payments keep it open; it resolves only with the last item.
    await pay(db, 700, 400000); await pay(db, 701, 2000000); await pay(db, 702, 270000);
    const target = () => call(db, 'notification_work_sync_targets_v1', 'payable_party', [11]);
    assert.equal((await target()).results[0].sync.results[0].status, 'observed');
    await pay(db, 700, 600000);
    assert.equal((await target()).results[0].sync.results[0].status, 'observed', 'the joined item is still unpaid');
    await pay(db, 703, 50000);
    assert.equal((await target()).results[0].sync.results[0].status, 'resolved');
    assert.equal(await openCount(db), 0);
    assert.deepEqual((await target()).results, [], 'nothing current');
    // A new purchase after the resolution: a new round with its own event and push.
    await purchase(db, 704, { ago: DAY + 1 });
    assert.equal((await sync(db, 11)).status, 'created');
    assert.deepEqual((await events(db)).map(e => [e.status, e.dedupe_key]), [['resolved', 'work:11:1'], ['open', 'work:11:2']]);
    assert.equal((await deliveries(db)).length, 2);
    // Paid and the next one due between two sweeps: the round ends and a new one starts.
    await db.exec("update inventory_logs set created_at = created_at - interval '20 minutes' where id = 704");
    await pay(db, 704, 100000, { ago: 10 }); await purchase(db, 705, { ago: DAY + 1 });
    const next = await sync(db, 11);
    assert.deepEqual([next.previous.status, next.status], ['resolved', 'created']);
    // Cancelled or corrected through the purchase itself.
    await cancel(db, 705);
    const log = await call(db, 'notification_work_sync_targets_v1', 'purchase_log', [705]);
    assert.equal(log.results.find(r => r.type === PAY).sync.results[0].status, 'resolved');
  } finally { await db.close(); }
});

/** The production cancellation: the booking stays confirmed, a reversal is recorded, its payable is cancelled. */
const reverse = async (db, id, ago) => {
  await db.exec('set session_replication_role = replica');
  await db.query(`insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,recognition_month,category_id,amount,status,source_type,source_key,correction_of_id,created_at,created_by,confirmed_by,economic_effect_sign)
    overriding system value values ($1::bigint+300000,gen_random_uuid(),'expense',now(),'2026-12-19','2026-12-01',1,1,'confirmed','inventory_purchase_reversal','rev:'||($1::bigint)::text,$1,now() - make_interval(mins => $2),1,1,-1)`, [id, ago]);
  await db.query("update ledger_payables set status='cancelled', updated_at=now() - make_interval(mins => $2) where id=$1", [id, ago]);
  await db.exec('set session_replication_role = origin');
};

test('FIX-B. the round continues or ends by the recorded settlement time, not by the sweep time', async t => {
  // 700 became due 50 minutes ago and was notified; no sweep ran until 700 was settled and 701 was due.
  const settled = [
    ['paid after 701 became due', 20, db => pay(db, 700, 100000, { ago: 10 }), 'continues'],
    ['paid before 701 became due', 20, db => pay(db, 700, 100000, { ago: 30 }), 'new'],
    ['last partial payment decides', 20, async db => { await pay(db, 700, 40000, { ago: 40 }); await pay(db, 700, 60000, { ago: 5 }); }, 'continues'],
    ['reversed before 701 became due', 20, db => reverse(db, 700, 30), 'new'],
    ['reversed after 701 became due', 20, db => reverse(db, 700, 10), 'continues'],
    ['cancelled without a recorded time', 20, db => cancel(db, 700), 'continues'],
    ['paid status whose payments do not prove it', 20, async db => { await pay(db, 700, 100000, { ago: 30 });
      await db.exec("set session_replication_role = replica; update ledger_payable_allocations set allocated_amount = 1; set session_replication_role = origin"); }, 'continues'],
    // 702 was due from 40 and paid 10 minutes ago, never seen by a sweep: it bridges 700 and 701.
    ['bridged by a settled purchase no sweep saw', 20, async db => { await pay(db, 700, 100000, { ago: 30 });
      await purchase(db, 702, { ago: DAY + 40 }); await pay(db, 702, 100000, { ago: 10 }); }, 'continues'],
    ['an unseen purchase settled before 701 bridges nothing', 20, async db => { await pay(db, 700, 100000, { ago: 30 });
      await purchase(db, 702, { ago: DAY + 40 }); await pay(db, 702, 100000, { ago: 25 }); }, 'new'],
    // FINAL. Clock of the review at sweep 11:10: A due 10:00, paid 10:20; B due 10:30, paid 11:00; C due 10:50.
    ['FINAL: gap 10:20-10:30 before an unseen B that overlaps C', 20, async db => { await pay(db, 700, 100000, { ago: 50 });
      await purchase(db, 702, { ago: DAY + 40 }); await pay(db, 702, 100000, { ago: 10 }); }, 'new', 70],
    ['FINAL: no gap, B due 10:15', 20, async db => { await pay(db, 700, 100000, { ago: 50 });
      await purchase(db, 702, { ago: DAY + 55 }); await pay(db, 702, 100000, { ago: 10 }); }, 'continues', 70],
    ['FINAL: a chain of unseen purchases without a gap', 20, async db => { await pay(db, 700, 100000, { ago: 50 });
      await purchase(db, 702, { ago: DAY + 55 }); await pay(db, 702, 100000, { ago: 35 });
      await purchase(db, 703, { ago: DAY + 40 }); await pay(db, 703, 100000, { ago: 10 }); }, 'continues', 70],
    ['FINAL: a gap later in the chain', 20, async db => { await pay(db, 700, 100000, { ago: 50 });
      await purchase(db, 702, { ago: DAY + 55 }); await pay(db, 702, 100000, { ago: 45 });
      await purchase(db, 703, { ago: DAY + 40 }); await pay(db, 703, 100000, { ago: 10 }); }, 'new', 70],
    ['FINAL: unseen purchase paid within its 24 hours bridges nothing', 20, async db => { await pay(db, 700, 100000, { ago: 50 });
      await purchase(db, 702, { ago: DAY + 30 }); await pay(db, 702, 100000, { ago: 45 }); }, 'new', 70],
    ['FINAL: B without a gap and without a provable end', 20, async db => { await pay(db, 700, 100000, { ago: 50 });
      await purchase(db, 702, { ago: DAY + 55 }); await cancel(db, 702); }, 'continues', 70],
    ['FINAL: gap before a B without a provable end', 20, async db => { await pay(db, 700, 100000, { ago: 50 });
      await purchase(db, 702, { ago: DAY + 40 }); await cancel(db, 702); }, 'new', 70],
    ['FINAL: B re-booked after the gap started keeps its real start', 20, async db => { await pay(db, 700, 100000, { ago: 50 });
      await purchase(db, 702, { ago: DAY + 55, booked: DAY }); await reverse(db, 702, 45);
      await purchase(db, 802, { log: 702, source: 'inventory_purchase_rebook', corrects: 702, booked: 45 }); await pay(db, 802, 100000, { ago: 10 }); }, 'continues', 70],
  ];
  for (const [name, due, settle, expected, first700 = 50] of settled) await t.test(name, async () => {
    const db = await refineFixture();
    try {
      await on(db, PAY, { push: true }); await subscribe(db, OWNER, '1');
      await purchase(db, 700, { ago: DAY + first700 });
      assert.equal((await sync(db, 11)).status, 'created');
      const [first] = await events(db);
      const pushed = (await deliveries(db)).length;
      assert.equal(pushed, first700 < 60 ? 1 : 0, 'one hour limit');
      await settle(db);
      await purchase(db, 701, { ago: DAY + due, amount: 70000 });
      const result = await sync(db, 11);
      const now = await events(db);
      if (expected === 'continues') {
        assert.deepEqual([result.status, result.previous], ['observed', undefined]);
        assert.deepEqual(now, [first], 'same notification, count and amount as when notified');
        assert.equal((await deliveries(db)).length, pushed, 'no second push');
        assert.equal((await items(db)).find(i => i.log === 701).generation, 1);
        await pay(db, 701, 70000);
        assert.equal((await sync(db, 11)).status, 'resolved');
      } else {
        assert.deepEqual([result.previous.status, result.status], ['resolved', 'created']);
        assert.deepEqual(now.map(e => [e.status, e.dedupe_key]), [['resolved', 'work:11:1'], ['open', 'work:11:2']]);
        assert.match(now[1].body_ko, /알림 시 1건 · 잔액 70,000₫/);
        assert.equal((await deliveries(db)).length, pushed + 1);
      }
      assert.equal((await sync(db, 11)).status, expected === 'continues' ? 'obsolete' : 'observed');
    } finally { await db.close(); }
  });
  await t.test('an excluded leftover neither continues the round nor starts one', async () => {
    const db = await refineFixture();
    try {
      await on(db, PAY, { push: true }); await age(db, PAY, '60 minutes');
      await purchase(db, 700, { ago: DAY + 50 });
      assert.equal((await sync(db, 11)).status, 'created');
      await pay(db, 700, 100000, { ago: 10 });
      await purchase(db, 701, { ago: 3 * DAY });
      assert.equal((await sync(db, 11)).status, 'resolved');
      assert.equal((await items(db)).find(i => i.log === 701)?.generation, null);
      assert.equal((await events(db)).length, 1);
    } finally { await db.close(); }
  });
  await t.test('a new round later than one hour is in-app only', async () => {
    const db = await refineFixture();
    try {
      await on(db, PAY, { push: true }); await subscribe(db, OWNER, '1');
      await purchase(db, 700, { ago: DAY + 300 });
      assert.equal((await sync(db, 11)).status, 'created');
      await pay(db, 700, 100000, { ago: 200 });
      await purchase(db, 701, { ago: DAY + 90 });
      assert.equal((await sync(db, 11)).status, 'created');
      assert.deepEqual(await deliveries(db), []);
    } finally { await db.close(); }
  });
});

test('FIX-C. month boundary: the November notification still leads to the December purchase that is left', async () => {
  const db = await refineFixture();
  try {
    await on(db, PAY);
    await purchase(db, 700, { ago: DAY + 50 });
    await db.exec("set session_replication_role = replica; update ledger_transactions set business_date='2026-11-30' where id=700; set session_replication_role = origin");
    assert.equal((await sync(db, 11)).status, 'created');
    const [before] = await events(db);
    await purchase(db, 701, { ago: DAY + 20 });
    assert.equal((await sync(db, 11)).status, 'observed');
    await pay(db, 700, 100000);
    assert.equal((await sync(db, 11)).status, 'observed', 'only the December purchase is left');
    assert.deepEqual(await events(db), [before], 'no new event; history unchanged');
    assert.equal(before.href, '/admin/ledger/payables');
  } finally { await db.close(); }
});

test('C. re-booking and supplier correction never restart the 24 hours or repeat an event', async () => {
  const db = await refineFixture();
  try {
    await on(db, PAY);
    await purchase(db, 700, { ago: 3 * DAY, booked: 3 * DAY });
    assert.equal((await sync(db, 11)).status, 'created');
    // Same supplier, new booking today (amount corrected).
    await cancel(db, 700);
    await purchase(db, 800, { log: 700, source: 'inventory_purchase_rebook', corrects: 700, booked: 5, amount: 90000 });
    await later(db, 11);
    assert.equal((await sync(db, 11)).status, 'observed');
    assert.equal((await events(db)).length, 1);
    // An excluded leftover stays excluded after its re-booking.
    await db.exec("update notification_private.supplier_payment_items set generation = null, decided_at = now() - interval '10 minutes'");
    await sync(db, 11);
    assert.deepEqual((await items(db)).map(i => i.generation), [null]);
    assert.equal((await events(db)).at(-1).status, 'resolved');
    // The supplier was corrected: the work moves to the right supplier, once.
    await purchase(db, 701, { ago: DAY + 30, booked: DAY + 30 });
    assert.equal((await sync(db, 11)).status, 'created');
    await cancel(db, 701);
    await purchase(db, 801, { log: 701, party: 12, source: 'inventory_purchase_rebook', corrects: 701, booked: 2 });
    assert.equal((await sync(db, 11)).status, 'resolved');
    assert.equal((await sync(db, 12)).status, 'created');
    assert.equal((await sync(db, 12)).status, 'observed');
    assert.equal((await events(db)).filter(e => e.status === 'open').length, 1);
  } finally { await db.close(); }
});

test('C. leftovers: OFF while due, later policy change and OFF -> ON never send; new work still does', async () => {
  const db = await refineFixture();
  try {
    await purchase(db, 700, { ago: 2 * DAY });
    assert.deepEqual(await found(db), [], 'type OFF');
    assert.equal((await policy(db, PAY)).status, 'ok');
    await db.exec("update notification_private.work_runtime set installed_at = now() - interval '20 days', supplier_payment_from = now() - interval '20 days'");
    assert.deepEqual(await found(db), [11]);
    assert.equal((await sync(db, 11)).status, 'obsolete');
    assert.deepEqual(await found(db), [], 'decided once');
    await age(db, PAY, '30 minutes');
    await purchase(db, 701, { ago: DAY + 10, amount: 70000 });
    assert.equal((await sync(db, 11)).status, 'created');
    assert.match((await events(db))[0].body_ko, /알림 시 1건 · 잔액 70,000₫/, 'the leftover is not counted');
    await pay(db, 701, 70000);
    assert.equal((await sync(db, 11)).status, 'resolved', 'the leftover does not hold it open');
    assert.equal((await sync(db, 11)).status, 'obsolete');
    // A failed creation leaves nothing decided; the retry sends it.
    await purchase(db, 702, { ago: DAY + 5 });
    await db.exec(`alter function public.notification_upsert_v2(text,text,jsonb,timestamptz) rename to upsert_real;
      create function public.notification_upsert_v2(text,text,jsonb,timestamptz) returns jsonb language sql as $$ select '{"status":"invalid_input"}'::jsonb $$;`);
    assert.equal((await sync(db, 11)).status, 'retry');
    assert.equal((await items(db)).some(i => i.log === 702), false);
    await db.exec(`drop function public.notification_upsert_v2(text,text,jsonb,timestamptz); alter function public.upsert_real(text,text,jsonb,timestamptz) rename to notification_upsert_v2;`);
    assert.equal((await sync(db, 11)).status, 'created');
  } finally { await db.close(); }
});

test('B. supplier payment push: channel combinations, ALL / area / type / device, claim and pre-send', async () => {
  const db = await refineFixture();
  try {
    await subscribe(db, OWNER, '1'); await subscribe(db, 9, '2');
    let id = 700; const party = 11;
    const round = async ({ prepare, ago = DAY + 5, ...channels } = {}) => {
      await db.exec('delete from notification_private.push_deliveries');
      await on(db, PAY, channels);
      await prepare?.();
      id += 1; await purchase(db, id, { ago });
      assert.equal((await sync(db, party)).status, 'created');
      const event = (await events(db)).at(-1);
      return { event, queued: await deliveries(db), finish: async () => { await pay(db, id, 100000); assert.equal((await sync(db, party)).status, 'resolved'); } };
    };
    const visible = async () => (await call(db, 'notification_list_v1', OWNER, 'all', null, 30)).items.filter(i => i.status === 'open').length;
    const claim = async event => call(db, 'notification_push_claim_v1', event.id, 10, 90);
    let r = await round({ push: false });
    assert.deepEqual([r.queued.length, await visible()], [0, 1], 'in-app only');
    // Turning push ON later never sends the existing occurrence.
    await policy(db, PAY, { push: true });
    assert.deepEqual((await claim(r.event)).items, []);
    assert.equal((await deliveries(db)).length, 0);
    await r.finish();
    r = await round({ push: true, inApp: false });
    assert.deepEqual([r.queued.length, await visible()], [1, 0], 'push only: common channel contract');
    let sent = (await claim(r.event)).items;
    assert.deepEqual(sent.map(i => [i.typeCode, i.endpoint.at(-1)]), [[PAY, '1']]);
    const ready = item => Promise.all(['notification_push_device_preference_ready_v1', 'notification_work_push_ready_v1'].map(fn => call(db, fn, item.deliveryId, item.claimToken))).then(x => x.map(y => y.send));
    assert.deepEqual(await ready(sent[0]), [true, true]);
    // Resolved in between: blocked right before sending, also before the sweep noticed the payment.
    await pay(db, id, 100000);
    assert.deepEqual(await ready(sent[0]), [false, false]);
    assert.equal((await sync(db, party)).status, 'resolved');
    // Waiting delivery of a resolved round.
    r = await round({ push: true });
    await r.finish();
    assert.deepEqual((await claim(r.event)).items, []);
    // Type switched OFF and ON again while waiting.
    r = await round({ push: true });
    await policy(db, PAY, { enabled: false, push: true }); await policy(db, PAY, { push: true });
    assert.deepEqual((await claim(r.event)).items, []);
    assert.deepEqual((await deliveries(db)).map(d => [d.status, d.last_error]), [['skipped', 'resolved']]);
    await r.finish();
    // Upper switches.
    for (const code of ['ALL', 'PARTNER']) {
      const set = value => db.exec(`update notification_private.push_scopes set push_enabled = ${value} where code='${code}'`);
      r = await round({ push: true, prepare: () => set(false) });
      assert.equal(r.queued.length, 0, code);
      await set(true); await r.finish();
    }
    // Device preference.
    await db.exec(`update notification_private.push_scopes set updated_at = now() - interval '20 days'`);
    const prefs = (user, mark, ...change) => call(db, 'notification_push_device_preferences_v1', user, 1790000000, new Date(Date.now() + 86400000).toISOString(),
      mark.repeat(43), 1, 'n'.repeat(22), 1000, 1000, ...(change.length ? change : [null, null]));
    const mine = await prefs(OWNER, '1');
    assert.equal(mine.status, 'ok', JSON.stringify(mine));
    assert.ok(mine.items.some(i => i.code === PAY && i.enabled && i.allowed));
    assert.ok(!mine.items.some(i => i.code === POS));
    assert.equal((await prefs(OWNER, '1', PAY, false)).items.find(i => i.code === PAY).enabled, false);
    r = await round({ push: true });
    assert.deepEqual((await claim(r.event)).items, [], 'this device is OFF');
    await r.finish();
    // Older than one hour: in-app only.
    r = await round({ push: true, ago: DAY + 61 });
    assert.equal(r.queued.length, 0);
    await r.finish();
  } finally { await db.close(); }
});

test('B. supplier registration push: ON when it occurred and since; resolve, ignore and policy changes stop it', async () => {
  const db = await refineFixture();
  try {
    await subscribe(db, OWNER, '1');
    let log = 900;
    const aliasId = async name => Number((await call(db, 'business_partner_resolve_inventory_supplier_v1', name, null, OWNER)).supplierAliasId);
    const receive = async name => { log += 1; await db.query(`insert into inventory_logs(id,item_id,item_name,unit,change_quantity,new_purchase_price,new_supplier,business_date,source,reason)
      values($1,1,'QA','can',1,20000,$2,'2026-10-11','quick_save','purchase')`, [log, name]); };
    const work = id => one(db, 'select * from notification_private.supplier_alias_work where alias_id=$1', [id]);
    const aliasSync = async id => call(db, 'supplier_alias_notification_sync_v1', id, Number((await work(id)).generation), null);
    const occur = async name => { const id = await aliasId(name); await receive(name); return id; };
    const review = (id, action) => call(db, 'business_partner_review_supplier_alias_v4', id, action, null, null, null, null, null, null, null, null, null, null, null, null, OWNER, null);
    const claim = async () => call(db, 'notification_push_claim_v1', (await events(db, ALIAS)).at(-1).id, 10, 90);
    const reset = () => db.exec('delete from notification_private.push_deliveries');

    // In-app only at the occurrence; push switched ON before the event is created: never pushed.
    await on(db, ALIAS);
    let id = await occur('QA In-app First');
    assert.deepEqual([(await work(id)).context.inApp, (await work(id)).context.push], [true, false]);
    assert.equal((await policy(db, ALIAS, { push: true })).status, 'ok');
    assert.equal((await aliasSync(id)).status, 'created', 'in-app stayed ON');
    assert.deepEqual(await deliveries(db), []);

    // Both channels ON.
    id = await occur('QA Both');
    const created = await aliasSync(id);
    assert.equal(created.status, 'created');
    assert.equal((await deliveries(db)).length, 1);
    let [item] = (await claim()).items;
    assert.equal(item.typeCode, ALIAS);
    const ready = i => Promise.all(['notification_push_device_preference_ready_v1', 'notification_work_push_ready_v1'].map(fn => call(db, fn, i.deliveryId, i.claimToken))).then(x => x.map(y => y.send));
    assert.deepEqual(await ready(item), [true, true]);
    assert.equal((await review(id, 'ignore')).status, 'reviewed');
    assert.deepEqual(await ready(item), [false, false], 'handled before the send');
    assert.equal((await call(db, 'supplier_alias_notification_sync_v1', id, Number((await one(db, "select split_part(dedupe_key,':',3) g from notification_private.notifications where id=$1", [created.id])).g), Number(created.id))).status, 'resolved');
    await reset();

    // FIX-D. The receipt behind it is corrected away after the event was queued: stopped at claim, or right
    // before the send when it was already claimed. Another receipt of this occurrence keeps it.
    const correct = async (root, quantity, supplier) => { log += 1; await db.query(`insert into inventory_logs(id,item_id,item_name,unit,change_quantity,new_purchase_price,new_supplier,prev_supplier,business_date,source,reason,correction_of_inventory_log_id)
      values($1,1,'QA','can',$3,20000,$4,(select new_supplier from inventory_logs where id=$2),'2026-10-11','quick_save','purchase',$2)`, [log, root, quantity, supplier]); };
    for (const claimed of [false, true]) for (const [mark, quantity, supplier] of [['Cancelled', -1, null], ['Renamed', 0, 'QA Someone Else']]) {
      const name = `QA ${mark} ${claimed}`;
      id = await occur(name); const root = log;
      assert.equal((await aliasSync(id)).status, 'created');
      const [first] = claimed ? (await claim()).items : [];
      if (claimed) assert.deepEqual(await ready(first), [true, true]);
      if (supplier) await aliasId(supplier);
      await correct(root, quantity, supplier ?? name);
      if (claimed) assert.equal((await ready(first))[1], false, name);
      else assert.deepEqual((await claim()).items, [], name);
      await reset();
    }
    id = await occur('QA Two Receipts');
    const root = log;
    await receive('QA Two Receipts');
    assert.equal((await aliasSync(id)).status, 'created');
    await correct(root, -1, 'QA Two Receipts');
    [item] = (await claim()).items;
    assert.deepEqual(await ready(item), [true, true], 'the second receipt is still valid');
    // Unknown occurrence evidence.
    await db.query('update notification_private.supplier_alias_capture set unknown = true where alias_id=$1', [id]);
    assert.equal((await ready(item))[1], false);
    await reset();
    id = await occur('QA Both Again'); await aliasSync(id); await reset();
    assert.equal((await review(id, 'ignore')).status, 'reviewed');
    await call(db, 'supplier_alias_notification_sync_v1', id, Number((await one(db, "select split_part(dedupe_key,':',3) g from notification_private.notifications where subject_id=$1::text", [String(id)])).g), (await events(db, ALIAS)).at(-1).id);

    // Reopened: a new occurrence with its own push.
    assert.equal((await review(id, 'reopen')).status, 'reviewed');
    assert.equal((await aliasSync(id)).status, 'created');
    assert.equal((await deliveries(db)).length, 1);
    assert.equal((await work(id)).log_id, null, 'explicit reopening needs no receipt');
    assert.equal((await one(db, 'select notification_private.supplier_alias_push_current(n.dedupe_key,n.subject_id,n.occurred_at) ok from notification_private.notifications n where n.type_code=$1 order by n.id desc limit 1', [ALIAS])).ok, true);
    // Push OFF -> ON while it waits: not sent (in-app stays).
    await policy(db, ALIAS); await policy(db, ALIAS, { push: true });
    assert.deepEqual((await claim()).items, []);
    assert.equal((await deliveries(db))[0].last_error, 'resolved');
    await reset();

    // Push only.
    await policy(db, ALIAS, { inApp: false, push: true });
    id = await occur('QA Push Only');
    assert.equal((await aliasSync(id)).status, 'created');
    assert.equal((await claim()).items.length, 1);
    const listed = async () => (await call(db, 'notification_list_v1', OWNER, 'all', null, 30)).items.filter(i => i.subjectId === String(id)).length;
    assert.equal(await listed(), 0, 'in-app OFF');
    await reset();
    // Occurred push-only, then only in-app is left: no channel lasted, nothing is created.
    id = await occur('QA Swapped');
    await policy(db, ALIAS, { inApp: true, push: false });
    assert.equal((await aliasSync(id)).status, 'disabled');
    // Everything OFF at the occurrence.
    await policy(db, ALIAS, { inApp: false, push: false });
    id = await occur('QA No Channel');
    await policy(db, ALIAS, { push: true });
    assert.notEqual((await aliasSync(id)).status, 'created');
    assert.deepEqual(await deliveries(db), []);

    // Upper switches, and an occurrence stored before this migration (no channel keys): in-app only.
    for (const code of ['ALL', 'PARTNER']) {
      await db.exec(`update notification_private.push_scopes set push_enabled = false where code='${code}'`);
      id = await occur(`QA Scope ${code}`);
      assert.equal((await aliasSync(id)).status, 'created');
      assert.deepEqual(await deliveries(db), [], code);
      await db.exec(`update notification_private.push_scopes set push_enabled = true, updated_at = now() - interval '20 days' where code='${code}'`);
    }
    id = await occur('QA Before Migration');
    await db.query("update notification_private.supplier_alias_work set context = context - 'inApp' - 'push' where alias_id=$1", [id]);
    assert.equal((await aliasSync(id)).status, 'created');
    assert.deepEqual(await deliveries(db), []);
  } finally { await db.close(); }
});

test('grants: private objects closed, public functions only for the server', async () => {
  const db = await refineFixture();
  try {
    for (const role of ['anon', 'authenticated', 'service_role']) {
      for (const object of ['supplier_payment_items', 'supplier_payment_pending']) {
        assert.equal((await one(db, "select has_table_privilege($1,'notification_private.'||$2,'select') p", [role, object])).p, false, `${role} ${object}`);
      }
    }
    const open = await rows(db, `select p.oid::regprocedure::text f, r.role from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      cross join (values ('anon'),('authenticated')) r(role)
      where (n.nspname='notification_private' and (p.proname like 'supplier_payment%' or p.proname like 'supplier_alias_%' or p.proname like 'work_%' or p.proname='is_work_type')
        or n.nspname='public' and p.proname like 'notification_%') and has_function_privilege(r.role,p.oid,'execute')`);
    assert.deepEqual(open, []);
    assert.equal((await one(db, "select relrowsecurity r from pg_class where oid='notification_private.supplier_payment_items'::regclass")).r, true);
    for (const fn of ['notification_policy_list_v1(bigint)', 'notification_work_sync_v1(text,bigint)', 'notification_push_claim_v1(bigint,integer,integer)']) {
      assert.equal((await one(db, "select has_function_privilege('service_role','public.'||$1,'execute') p", [fn])).p, true, fn);
    }
  } finally { await db.close(); }
});
