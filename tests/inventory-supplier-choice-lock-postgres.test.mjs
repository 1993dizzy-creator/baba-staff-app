// BABA-NOTIFICATION-FINAL-QA-FIX-04: a waiting supplier chosen in the receipt edit is judged again inside the save transaction.
// Real route, real RPCs, independent PostgreSQL sessions; the order of the sessions is fixed by locks, never by waiting a while.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { startSupplierChoice, q, route, LOCK_MIGRATION, NAME, OLD } from './helpers/supplier-choice-fixture.mjs';
import { loadTs } from './helpers/sales-auth-harness.mjs';

const EVIDENCE = '.local/final-qa-fix-04/evidence', RPC = 'inventory_apply_purchase_receipt_edit_v1';
let f; before(async () => { mkdirSync(EVIDENCE, { recursive: true }); f = await startSupplierChoice(); }); after(() => f?.stop());
const TABLES = ['inventory', 'inventory_logs', 'ledger_transactions', 'ledger_payables', 'ledger_payable_allocations', 'ledger_movements', 'ledger_candidates', 'ledger_inventory_projection_status', 'ledger_audit_logs',
  'business_partners', 'business_partner_ledger_parties', 'business_partner_supplier_aliases', 'business_partner_supplier_alias_audit_logs', 'business_partner_audit_logs', 'inventory_writer_private.changes'];
const snapshot = async c => { const out = {}; for (const name of TABLES) out[name] = (await q(c, `select to_jsonb(x) r from ${name} x order by to_jsonb(x)::text`)).map(x => x.r); return out; };
const changes = (from, to) => Object.fromEntries(TABLES.map(name => { const old = new Set(from[name].map(x => JSON.stringify(x))); return [name, to[name].filter(x => !old.has(JSON.stringify(x)))]; }).filter(([, list]) => list.length));
const alias = async c => (await q(c, 'select id::int, status, business_partner_id::int partner from business_partner_supplier_aliases where supplier_name=$1', [NAME]))[0];
const call = async (c, sql, args) => (await q(c, `select ${sql} r`, args))[0].r;
const review = async (c, action, { partner = null, mode = null, account = null, days = null, name = NAME } = {}) => call(c, `business_partner_review_supplier_alias_v4(p_alias_id=>$1,p_action=>$2,p_existing_partner_id=>$3,p_name=>$4,p_partner_type=>$5,p_payment_mode=>$6,
    p_settlement_mode=>$7,p_settlement_rule=>$8,p_default_payment_term_days=>$9,p_default_fund_account_id=>$10,p_partner_subtype_id=>null,p_phone=>null,p_contact_name=>null,p_memo=>null,p_actor_user_id=>2)`,
  [(await alias(c)).id, action, partner, mode && name, mode && 'food', mode, days && 'scheduled', days && 'net_days', days, account]);
const create = (c, name = NAME) => call(c, `business_partner_create_v4($1,'food','postpaid','scheduled','net_days',7,null,null,null,null,null,true,null,2)`, [name]);
const update = (c, id, name, active = true) => call(c, `business_partner_update_v4($1,$2,'food','postpaid','scheduled','net_days',7,null,null,null,null,null,$3,null,2)`, [id, name, active]);
const INACTIVE = `insert into business_partners(id,name,is_active,payment_mode,partner_type) values (90,'${NAME}',false,'postpaid','food')`;
/** What another admin does; `expected` is the answer when it goes through, `prepare` the state it starts from. */
const EVENTS = {
  'registered, payment unspecified': { run: c => review(c, 'create_partner', { mode: 'unspecified' }), expected: 'reviewed' },
  'registered, postpaid': { run: c => review(c, 'create_partner', { mode: 'postpaid', days: 7 }), expected: 'reviewed' },
  'registered, immediate': { run: c => review(c, 'create_partner', { mode: 'immediate', account: 1 }), expected: 'reviewed' },
  'linked to an existing partner': { run: c => review(c, 'link_existing', { partner: 12 }), expected: 'reviewed' },
  ignored: { run: c => review(c, 'ignore'), expected: 'reviewed' },
  // The archive RPC refuses a name an item still defaults to (its contract): receipt 300 is not part of this event.
  archived: { run: async c => call(c, 'business_partner_archive_supplier_alias_v1($1,2)', [(await alias(c)).id]), expected: 'archived', prepare: `update inventory set supplier='${OLD}' where id=3` },
  'created directly': { run: c => create(c), expected: 'created' },
  'created directly without accents': { run: c => create(c, 'TRAI CAY  hoang phuong'), expected: 'created' },
  'another partner renamed': { run: c => update(c, 12, NAME), expected: 'updated' },
  'inactive partner reactivated': { run: c => update(c, 90, NAME, true), expected: 'updated', prepare: INACTIVE },
};
const RECEIPTS = { unbooked: { itemId: 2, logId: 200, payload: { quantity: 3, purchase_price: 30000 } }, 'item default is the chosen name': { itemId: 3, logId: 300, payload: { quantity: 3, purchase_price: 30000 } },
  booked: { itemId: 1, logId: 100, payload: {} }, 'booked earlier day': { itemId: 1, logId: 100, payload: {}, businessDate: '2026-10-12' } };
const PATHS = [['direct', false], ['journal', true]];
/** Until `client` waits for a lock that `blocker` holds. The loop only observes: the order of the sessions is already fixed. */
async function blocked(look, client, blocker) {
  for (let i = 0; i < 400; i++) { const [row] = await q(look, 'select pg_blocking_pids($1) p', [client.processID]); if (row.p.includes(blocker.processID)) return; await delay(10); }
  assert.fail('expected a lock wait');
}
const save = (name, data) => writeFileSync(`${EVIDENCE}/${name.replace(/[^\w]+/g, '-')}.json`, JSON.stringify(data, null, 1));

async function run(name, receipt, event, { journal = false, when = 'race', prepare, migrated = true, quantity } = {}) {
  const s = await f.scenario({ migrated }), it = EVENTS[event];
  try {
    for (const sql of [it?.prepare, prepare]) if (sql) await s.look.query(sql);
    const first = await snapshot(s.look), id = (await alias(s.look)).id; let ran = 0, seen, other;
    const act = async () => { const r = await it.run(s.b); assert.equal(r.status, it.expected, JSON.stringify(r)); ran++; };
    if (when === 'open' || when === 'held') { await s.b.query('begin'); await act(); }
    if (when === 'before') await act();
    const at = async point => { if (point !== `before:rpc:${journal ? 'inventory_writer_apply_v1' : RPC}`) return; seen = (await alias(s.a)).status; if (it && when === 'race') await act(); if (when === 'open') await s.b.query('commit'); other = await snapshot(s.look); };
    const session = route(s.a, { at, role: 'staff', id: 1, journal, ...receipt }), edit = () => session.edit({ kind: 'alias', id }, {}, { ...receipt.payload, ...(quantity ? { quantity } : {}) });
    const answer = await edit(), end = await snapshot(s.look);
    const evidence = { name, journal, statusSeenByTheRoute: seen ?? null, eventRan: ran, answer, byOtherSession: changes(first, other ?? end), byTheStaleSave: other ? changes(other, end) : {}, before: first, after: end };
    if (when === 'held') { await s.b.query('commit'); evidence.retry = await edit(); }
    save(`${journal ? 'journal' : 'direct'} ${name}`, evidence);
    return evidence;
  } finally { await s.end(); }
}
const reselect = e => { assert.equal(e.answer.status, 409, JSON.stringify(e.answer.body)); assert.match(e.answer.body.error, /^supplier_(choice_changed|registered)$/); assert.deepEqual(e.byTheStaleSave, {}, 'nothing written'); };

for (const [path, journal] of PATHS) describe(`${path} save`, { concurrency: 4 }, () => {
  test('A. a waiting name on an unbooked receipt is saved, nothing is registered or linked', async () => {
    const e = await run('A unbooked', RECEIPTS.unbooked, null, { journal });
    assert.deepEqual([e.answer.status, e.answer.body.completion, e.statusSeenByTheRoute], [200, 'ledger_pending', 'pending']);
    const [log] = e.byTheStaleSave.inventory_logs; assert.deepEqual([log.new_supplier, log.purchase_supplier_partner_id, log.change_quantity, log.new_purchase_price], [NAME, null, 0, 30000]);
    for (const name of ['business_partners', 'business_partner_supplier_aliases', 'business_partner_ledger_parties', 'ledger_transactions', 'ledger_payables', 'ledger_movements']) assert.equal(name in e.byTheStaleSave, false, name);
    assert.equal(e.after.inventory.find(x => x.id === 2).supplier, OLD, 'the default of the item stays');
  });
  test('A. with a changed quantity the registered writer body is accepted and the stock follows', async () => {
    const e = await run('A quantity', RECEIPTS.unbooked, null, { journal, quantity: 5 });
    assert.equal(e.answer.status, 200, JSON.stringify(e.answer.body)); assert.equal(e.after.inventory.find(x => x.id === 2).quantity, 5); assert.equal(e.byTheStaleSave['inventory_writer_private.changes'].length, 1);
  });
  test('A. a booked receipt cannot move to a waiting name', async () => {
    const e = await run('A booked', RECEIPTS.booked, null, { journal }); assert.equal(e.answer.status, 409); assert.equal(e.answer.body.blockReason, 'supplier_mapping_required'); assert.deepEqual(e.byTheStaleSave, {});
  });
  test('A. a receipt booked on an earlier day still goes to the ledger review, without a new booking', async () => {
    const e = await run('A earlier day', RECEIPTS['booked earlier day'], null, { journal }); assert.deepEqual([e.answer.status, e.answer.body.completion], [200, 'ledger_review']);
    for (const name of ['ledger_transactions', 'ledger_payables', 'ledger_movements']) assert.equal(name in e.byTheStaleSave, false, name);
  });
  for (const event of Object.keys(EVENTS)) {
    test(`before the check: ${event}`, async () => { const e = await run(`before ${event}`, RECEIPTS.unbooked, event, { journal, when: 'before' }); assert.equal(e.answer.status, 409); assert.match(e.answer.body.error, /^supplier_(choice_changed|registered)$/); });
    test(`B/C. unbooked, between check and save: ${event}`, async () => reselect(await run(`race unbooked ${event}`, RECEIPTS.unbooked, event, { journal })));
    test(`D. booked, between check and save: ${event}`, async () => reselect(await run(`race booked ${event}`, RECEIPTS.booked, event, { journal })));
    test(`still open during the save: ${event}`, async () => {
      const e = await run(`held ${event}`, RECEIPTS.unbooked, event, { journal, when: 'held' });
      assert.deepEqual([e.answer.status, e.answer.body.blockReason, e.answer.body.reviewCode], [409, 'inventory_busy_retry', 'SUPPLIER_CHOICE_BUSY']); assert.deepEqual(e.byTheStaleSave, {}, 'nothing written');
      assert.equal(e.retry.status, 409); assert.match(e.retry.body.error, /^supplier_(choice_changed|registered)$/, 'the retry asks for a new choice');
    });
  }
  test('B. opened before the check, committed before the save', async () => reselect(await run('race open', RECEIPTS.unbooked, 'registered, postpaid', { journal, when: 'open' })));
  for (const event of ['registered, postpaid', 'ignored']) {
    test(`the item defaults to the chosen name: ${event}`, async () => reselect(await run(`race default ${event}`, RECEIPTS['item default is the chosen name'], event, { journal })));
    test(`D. booked on an earlier day: ${event}`, async () => reselect(await run(`race earlier day ${event}`, RECEIPTS['booked earlier day'], event, { journal })));
  }
  for (const [what, prepare] of [['paid', "update ledger_payables set status='paid' where status='unpaid'"], ['month closed', "insert into ledger_month_closures(month,status) values ('2026-10-01','closed')"]]) {
    test(`D. ${what}: registered between check and save`, async () => reselect(await run(`race ${what}`, RECEIPTS.booked, 'registered, postpaid', { journal, prepare })));
    test(`D. ${what}: the existing protection without a race`, async () => { const e = await run(`A ${what}`, RECEIPTS.booked, null, { journal, prepare }); assert.equal(e.answer.body.reviewCode, 'CONFIRMED_RECEIPT_PROTECTED'); assert.deepEqual(e.byTheStaleSave, {}); });
  }
  // The save is stopped inside the RPC, after it has judged the choice and before it writes its log: a third session holds that gate.
  for (const event of Object.keys(EVENTS)) test(`the save is first and running: ${event} waits for it`, async () => {
    const s = await f.scenario(), it = EVENTS[event];
    try {
      if (it.prepare) await s.look.query(it.prepare);
      const id = (await alias(s.look)).id;
      await s.look.query(`create function qa_gate() returns trigger language plpgsql as $$ begin perform pg_advisory_xact_lock(4242); return new; end $$;
        create trigger qa_gate before insert on inventory_logs for each row execute function qa_gate()`);
      await s.c.query('select pg_advisory_lock(4242)');
      const saving = route(s.a, { role: 'staff', id: 1, journal, ...RECEIPTS.unbooked }).edit({ kind: 'alias', id }, {}, RECEIPTS.unbooked.payload);
      await blocked(s.look, s.a, s.c);
      const acting = it.run(s.b); await blocked(s.look, s.b, s.a);
      assert.equal((await alias(s.look)).status, 'pending', 'not registered yet');
      await s.c.query('select pg_advisory_unlock(4242)');
      const [answer, other] = await Promise.all([saving, acting]);
      assert.deepEqual([answer.status, answer.body.completion], [200, 'ledger_pending'], JSON.stringify(answer.body)); assert.equal(other.status, it.expected);
      const end = await snapshot(s.look); save(`${path} save first ${event}`, { answer, other, after: end });
      assert.equal(end.inventory_logs.filter(x => x.correction_of_inventory_log_id === 200).length, 1);
      assert.equal(end.ledger_payables.length, 1, 'no payable by the save itself'); assert.equal(end.ledger_transactions.length, 1);
    } finally { await s.end(); }
  });
  test('no deadlock: the save holds the item, a registration holds the name and waits for that item', async () => {
    const s = await f.scenario();
    try {
      const id = (await alias(s.look)).id;
      await s.c.query('begin'); await s.c.query('select 1 from inventory where id=3 for update');
      const registering = EVENTS['registered, postpaid'].run(s.b); await blocked(s.look, s.b, s.c);
      const saving = route(s.a, { role: 'staff', id: 1, journal, ...RECEIPTS['item default is the chosen name'] }).edit({ kind: 'alias', id }, {}, RECEIPTS.unbooked.payload);
      await blocked(s.look, s.a, s.b).catch(() => blocked(s.look, s.a, s.c));
      await s.c.query('commit');
      const [answer, other] = await Promise.all([saving, registering]);
      assert.equal(other.status, 'reviewed'); assert.equal(answer.status, 409, JSON.stringify(answer.body)); assert.equal((await snapshot(s.look)).inventory_logs.filter(x => x.correction_of_inventory_log_id).length, 0);
    } finally { await s.end(); }
  });
});

describe('locks and retries', { concurrency: 4 }, () => {
  test('no deadlock: the journal holds the item before the RPC, the registration holds the name; the save gives way at once', async () => {
    const s = await f.scenario();
    try {
      const id = (await alias(s.look)).id;
      await s.c.query("select pg_advisory_lock(hashtext('ledger_inventory_candidate:inventory-log:300'))");
      const saving = route(s.a, { role: 'staff', id: 1, journal: true, ...RECEIPTS['item default is the chosen name'] }).edit({ kind: 'alias', id }, {}, RECEIPTS.unbooked.payload);
      await blocked(s.look, s.a, s.c); // holds item 3, stands before the source lock
      const registering = EVENTS['registered, postpaid'].run(s.b); await blocked(s.look, s.b, s.a); // holds the name and the candidate, waits for item 3
      await s.c.query("select pg_advisory_unlock(hashtext('ledger_inventory_candidate:inventory-log:300'))");
      const [answer, other] = await Promise.all([saving, registering]);
      assert.deepEqual([answer.status, answer.body.blockReason, answer.body.reviewSqlState], [409, 'inventory_busy_retry', '55P03']); assert.equal(other.status, 'reviewed'); assert.equal(other.inventoryLinkedCount, 1);
      assert.equal(Number((await q(s.look, 'select deadlocks from pg_stat_database where datname=current_database()'))[0].deadlocks), 0);
    } finally { await s.end(); }
  });
  test('other names are not held up by a running registration', async () => {
    const s = await f.scenario();
    try {
      await s.b.query('begin'); assert.equal((await create(s.b, 'Một Nhà Khác')).status, 'created');
      const answer = await route(s.a, { role: 'staff', id: 1, ...RECEIPTS.unbooked }).edit({ kind: 'alias', id: (await alias(s.look)).id }, {}, RECEIPTS.unbooked.payload);
      assert.equal(answer.status, 200, JSON.stringify(answer.body)); await s.b.query('rollback');
    } finally { await s.end(); }
  });
  test('journal: a refused attempt is not kept, the same request goes through later and is then written once', async () => {
    const s = await f.scenario();
    try {
      const id = (await alias(s.look)).id, [{ i }] = await q(s.look, 'select to_jsonb(i) i from inventory i where id=2'), request = '11111111-1111-4111-8111-111111111111';
      const args = { p_item_id: 2, p_purchase_log_id: 200, p_expected_quantity: 3, p_expected_item: i, p_business_date: '2026-10-11', p_actor_user_id: 1, p_edit: { quantity: 4, purchase_price: 30000, supplier: NAME, supplier_partner_id: null, supplier_alias_id: id, reason: 'QA' } };
      const send = () => call(s.a, "inventory_writer_apply_v1($1,'inventory_apply_purchase_receipt_edit_v1',$2,'{}',1)", [request, JSON.stringify(args)]);
      await s.b.query('begin'); await review(s.b, 'ignore'); assert.equal((await send()).code, 'SUPPLIER_CHOICE_BUSY'); await s.b.query('rollback');
      const saved = await send(); assert.equal(saved.status, 'ok', JSON.stringify(saved)); assert.equal((await send()).inventoryLogId, saved.inventoryLogId, 'the same answer');
      await review(s.b, 'create_partner', { mode: 'postpaid', days: 7 }); assert.equal((await send()).inventoryLogId, saved.inventoryLogId, 'also after a later registration');
      assert.equal((await q(s.look, 'select 1 from inventory_logs where correction_of_inventory_log_id=200')).length, 1); assert.equal(Number((await q(s.look, 'select quantity from inventory where id=2'))[0].quantity), 4);
    } finally { await s.end(); }
  });
  test('two admins create the same name: one is created, the other is told so', async () => {
    const s = await f.scenario();
    try {
      await s.b.query('begin'); assert.equal((await create(s.b)).status, 'created'); const second = create(s.a, 'trai cay hoang phuong'); await blocked(s.look, s.a, s.b); await s.b.query('commit');
      assert.equal((await second).status, 'duplicate_name');
    } finally { await s.end(); }
  });
});

describe('compatibility', { concurrency: 4 }, () => {
  const edit = async (c, change) => { const [{ i }] = await q(c, 'select to_jsonb(i) i from inventory i where id=2'); return call(c, `${RPC}(2,200,3,$1,$2,'2026-10-11',1)`, [JSON.stringify(i), JSON.stringify({ quantity: 3, purchase_price: 30000, supplier: NAME, supplier_partner_id: null, reason: 'QA', ...change })]); };
  const using = async (migrated, body) => { const s = await f.scenario({ migrated }); try { await body(s); } finally { await s.end(); } };
  test('the app before this change on the new database: same answers and rows as on the old one', async () => {
    const seen = [];
    for (const migrated of [false, true]) await using(migrated, async s => { const first = await snapshot(s.look), r = await edit(s.a, {}); const rows = changes(first, await snapshot(s.look));
      const plain = v => JSON.parse(JSON.stringify(v, (k, x) => (/(_at|At|_tx|^tx)$/.test(k) || (typeof x === 'string' && /^\d{4}-\d\d-\d\dT/.test(x)) ? null : /fingerprint/i.test(k) ? null : x))); seen.push(plain({ r, rows })); });
    assert.equal(seen[0].r.status, 'ok'); assert.deepEqual(seen[1], seen[0]);
  });
  test('this app on the old database is refused, never saved without the check', () => using(false, async s => {
    const first = await snapshot(s.look), answer = await route(s.a, { role: 'staff', id: 1, ...RECEIPTS.unbooked }).edit({ kind: 'alias', id: (await alias(s.look)).id }, {}, RECEIPTS.unbooked.payload);
    assert.deepEqual([answer.status, answer.body.error], [400, 'invalid_payload']); assert.deepEqual(changes(first, await snapshot(s.look)), {});
  }));
  test('a wrong choice is refused: no id, a partner with it, another name, an unknown candidate', () => using(true, async s => {
    const id = (await alias(s.look)).id, first = await snapshot(s.look);
    for (const change of [{ supplier_alias_id: null }, { supplier_alias_id: 0 }, { supplier_alias_id: 'x' }, { supplier_alias_id: id, supplier_partner_id: 12 }, { supplier_alias_id: id, supplier: null, supplier_partner_id: 12 }]) assert.equal((await edit(s.a, change)).status, 'invalid_payload', JSON.stringify(change));
    for (const change of [{ supplier_alias_id: id, supplier: 'Nhà Khác' }, { supplier_alias_id: 9999 }]) assert.equal((await edit(s.a, change)).status, 'supplier_choice_changed', JSON.stringify(change));
    assert.deepEqual(changes(first, await snapshot(s.look)), {});
  }));
  for (const [path, journal] of PATHS) test(`${path}: a registered partner and the present supplier are saved as before`, async () => {
    for (const [choice, expected] of [[{ kind: 'partner', id: 12 }, ['Postpaid', 12]], [{ kind: 'keep' }, [OLD, null]]]) await using(true, async s => {
      const answer = await route(s.a, { role: 'staff', id: 1, journal, ...RECEIPTS.unbooked }).edit(choice, {}, { quantity: 2, purchase_price: 30000 }); assert.equal(answer.status, 200, JSON.stringify(answer.body));
      const [log] = await q(s.look, 'select new_supplier, purchase_supplier_partner_id::int p from inventory_logs where correction_of_inventory_log_id=200'); assert.deepEqual([log.new_supplier, log.p], expected);
    });
  });
  test('the three answers have a Korean and a Vietnamese text', () => {
    const reasons = loadTs('lib/inventory/reasons.ts'), text = Object.values(reasons).find(x => typeof x === 'function' && /supplier_choice_changed/.test(String(x)));
    for (const code of ['supplier_choice_changed', 'supplier_registered']) { assert.match(text(code, 'ko'), /다시 선택/); assert.match(text(code, 'vi'), /chọn lại/); }
    assert.match(text('purchase_correction_review_required', 'ko', { blockReason: 'inventory_busy_retry' }), /다시 시도/); assert.match(text('purchase_correction_review_required', 'vi', { blockReason: 'inventory_busy_retry' }), /thử lại/);
  });
});

describe('registry and migration', { concurrency: 4 }, () => {
  const sql = readFileSync('supabase/migrations/' + LOCK_MIGRATION, 'utf8');
  const using = async (migrated, body) => { const s = await f.scenario({ migrated }); try { await body(s.look); } finally { await s.end(); } };
  const registry = c => q(c, "select function_oid::int o, md5(prior_body) p, md5(installed_body) i, to_jsonb(s)->'revision' r from pos_signed_private.rpc_successors s order by 1,4");
  const OBJECTS = `select jsonb_object_agg(p.oid::text, jsonb_build_array(md5(p.prosrc), p.proowner, p.proacl::text, p.prosecdef, p.proconfig)) r from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public','inventory_writer_private','inventory_ledger_private','pos_signed_private','notification_private') and p.prokind = 'f'`;
  test('the five rows stay, only the receipt edit gets revision 2, no other function changes, all writers run their registered body', () => using(false, async c => {
    const rows = await registry(c), objects = (await q(c, OBJECTS))[0].r; assert.equal(rows.length, 5); await c.query(sql);
    const next = await registry(c), oid = (await q(c, `select '${RPC}'::regproc::oid::int o`))[0].o;
    assert.deepEqual(next.filter(x => x.r === 1).map(({ o, p, i }) => ({ o, p, i })), rows.map(({ o, p, i }) => ({ o, p, i }))); const added = next.filter(x => x.r !== 1); assert.deepEqual(added.map(x => [x.o, x.r]), [[oid, 2]]);
    assert.equal(added[0].p, rows.find(x => x.o === oid).i);
    const now = (await q(c, OBJECTS))[0].r, names = ids => Promise.all(ids.map(async id => (await q(c, 'select proname from pg_proc where oid=$1', [id]))[0].proname)).then(list => list.sort());
    assert.deepEqual(await names(Object.keys(now).filter(id => JSON.stringify(now[id]) !== JSON.stringify(objects[id]))), ['business_partner_create_v4', 'business_partner_review_supplier_alias_v4', 'business_partner_update_v4', 'current_rpc_body', RPC, 'rpc_successor_chain'].sort());
    for (const id of Object.keys(objects)) assert.deepEqual(now[id].slice(1), objects[id].slice(1), 'owner, rights and settings stay');
    assert.equal((await q(c, 'select 1 from inventory_writer_private.rpc_contracts c join pg_proc p on p.oid=c.function_oid where p.prosrc is distinct from pos_signed_private.current_rpc_body(c.function_oid)')).length, 0);
    const [plain] = await q(c, 'select c.installed_body = pos_signed_private.current_rpc_body(c.function_oid) same from inventory_writer_private.rpc_contracts c where not exists (select 1 from pos_signed_private.rpc_successors s where s.function_oid = c.function_oid) limit 1'); assert.equal(plain.same, true, 'first contract as the fallback');
    await assert.rejects(c.query(sql), /VERSION_MISMATCH/); await c.query('rollback');
  }));
  test('the registry refuses changes, doubled and skipped revisions and a wrong prior body', () => using(true, async c => {
    const [{ o, body }] = await q(c, `select '${RPC}'::regproc::oid::int o, prosrc body from pg_proc where oid='${RPC}'::regproc`), add = (revision, prior) => c.query('insert into pos_signed_private.rpc_successors(function_oid,prior_body,installed_body,revision) values($1,$2,$3,$4)', [o, prior, 'next', revision]);
    for (const text of ["update pos_signed_private.rpc_successors set installed_body='x'", 'delete from pos_signed_private.rpc_successors', 'truncate pos_signed_private.rpc_successors']) await assert.rejects(c.query(text));
    await assert.rejects(add(2, body), /REVISION_ORDER/); await assert.rejects(add(4, body), /REVISION_ORDER/); await assert.rejects(add(1, body), /REVISION_ORDER/); await assert.rejects(add(3, 'something else'), /PRIOR_BODY_MISMATCH/);
    await c.query('begin'); await add(3, body); assert.equal(await call(c, 'pos_signed_private.current_rpc_body($1)', [o]), 'next', 'the latest one'); await c.query('rollback');
    const [free] = await q(c, 'select function_oid::int o from inventory_writer_private.rpc_contracts c where not exists (select 1 from pos_signed_private.rpc_successors s where s.function_oid=c.function_oid) limit 1');
    await assert.rejects(c.query("insert into pos_signed_private.rpc_successors(function_oid,prior_body,installed_body,revision) values($1,'a','b',2)", [free.o]), /REVISION_ORDER/);
    await c.query("insert into pos_signed_private.rpc_successors values($1,'a','b')", [free.o]); assert.equal(await call(c, 'pos_signed_private.current_rpc_body($1)', [free.o]), 'b', 'the earlier way to register a first successor');
  }));
  test('another version of a function or an unregistered body stops the migration and leaves everything as it was', async () => {
    for (const name of ['business_partner_create_v4', 'business_partner_update_v4', 'business_partner_review_supplier_alias_v4', RPC, 'inventory_update_with_audit_v1']) await using(false, async c => {
      await c.query(`do $$ declare d text; begin select replace(pg_get_functiondef(oid), prosrc, prosrc || ' -- other') into d from pg_proc where proname='${name}'; execute d; end $$`);
      const rows = await registry(c), objects = (await q(c, OBJECTS))[0].r; await assert.rejects(c.query(sql), /VERSION_MISMATCH|DRIFT_UNREVIEWED/); await c.query('rollback');
      assert.deepEqual(await registry(c), rows); assert.deepEqual((await q(c, OBJECTS))[0].r, objects);
    });
  });
});
