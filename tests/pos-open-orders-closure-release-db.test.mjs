// BABA-TABLE-HOME-01-PARTIAL-FIX-03: an ending whose receipt evidence ended releases its own order only.
// Real collector (scripted transport), real server module and observer, full migration chain, synthetic data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { scope } from './helpers/tables-cleaning-fixture.mjs';
import { DISPLAY, PROOF, RELEASE, ORDINARY, OCCUPIED, board2242, branchId, having, idOf, putReceipt, receiptRows, run } from './helpers/tables-display-evidence-fixture.mjs';

const FULL = { after: [DISPLAY, PROOF, RELEASE] };
const request = (n, token) => ({ requestId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, ...token });
const facts = async (f, id) => (await f.db.query(`select status,status_class,order_date,total_amount,table_name,has_lines,observed_at,closure_receipt_id c,closure_merged_into_order_id m,
  closure_evidence_hash h,quarantined_at is not null q,merge_target_order_id l,(select json_agg(x order by detail_id) from pos_open_orders_private.order_lines x where x.order_id=o.order_id)::text lines
  from pos_open_orders_private.orders o where order_id=$1`, [id])).rows[0];
const lastRun = async f => (await f.db.query("select manifest from pos_open_orders_private.runs where status='committed' order by finished_at desc limit 1")).rows[0].manifest;
const keysOf = async (f, names = ['8', 'BAR6']) => { const c = await f.auto(); return names.map(n => c.keys[idOf(n)]?.receiptId ?? null); };
const clean = async (f, n, name) => f.service.confirmTableCleaning(idOf(name), 1, request(n, (await f.getDetail(idOf(name))).cleaning.token));
const age = (f, receipt, seconds) => f.db.query('update table_operations_private.payment_observations set first_verified_at=clock_timestamp()-make_interval(secs=>$1) where receipt_id=$2', [seconds, receipt]);

/** The POS knows nothing about this order any more: the only answer its own paid bill may explain (existing rule). */
const gone = (b, id) => { const send = b.transport.send; b.transport.send = async r => r.kind === 'detail' && r.orderId === id ? { status: 200, json: { Success: true } } : send(r); };

test('RED without this migration: one ended proof fails every later collection of the store', async () => {
  await run({ after: [DISPLAY, PROOF] }, async f => { const b = await board2242(f.db, f.day); await b.cancel(b.mergedReceipt);
    for (let i = 0; i < 3; i++) assert.deepEqual(await b.tryCollect(), { status: 'failed', code: 'open_orders_vanished' }); });
});

test('merged bill canceled: four collections stay healthy, only 8 and BAR6 are unknown, other tables and timers go on', async () => {
  for (const observed of [true, false]) await run(FULL, async f => {
    const b = await board2242(f.db, f.day);
    if (observed) await f.worker.observeVerifiedPayments();
    const before = await f.states(), timers = (await f.auto()).observations, six = await facts(f, 'm-six'), eight = await facts(f, 'm-eight');
    const sales = async () => (await f.db.query("select md5(string_agg(to_jsonb(r)::text,'' order by id)) h from pos_sales_receipts r")).rows[0].h;
    assert.deepEqual([before['8'], before.BAR6], ['paid', 'paid']);
    await b.cancel(b.mergedReceipt); const ledger = await sales();
    for (let i = 1; i <= 4; i++) {
      await b.collect(); const s = await f.states();
      assert.deepEqual(s, { ...before, 8: 'unknown', BAR6: 'unknown' }, 'collection ' + i);
      assert.deepEqual([await keysOf(f), await keysOf(f, ['7'])], [[null, null], [before && (await f.auto()).keys[idOf('7')].receiptId]]);
      const o = (await f.auto()).observations; for (const n of ORDINARY) assert.deepEqual(o[idOf(n)], timers[idOf(n)], n);
      if (observed) await f.worker.observeVerifiedPayments();
      const manifest = await lastRun(f), audit = manifest.quarantinedOrders.find(q => q.orderId === 'm-eight');
      if (i === 1) { assert.equal(audit.releasedClosure.reason, 'receipt_not_single_paid'); assert.equal(audit.releasedClosure.evidenceHash, eight.h);
        assert.deepEqual([audit.releasedClosure.receiptId, audit.releasedClosure.mergedIntoOrderId, audit.previousOrder.closureReceiptId], [b.mergedReceipt, 'm-six', b.mergedReceipt]); }
      else assert.equal(audit.releasedClosure, undefined); // released once, then an ordinary quarantine
      assert.equal(audit.carried, i > 1); assert.equal(manifest.quarantinedCount, 2);
    }
    // Preserved facts: no paid or canceled status is invented for either order.
    assert.deepEqual(await facts(f, 'm-eight'), { ...eight, c: null, m: null, h: null, q: true }); assert.deepEqual({ ...(await facts(f, 'm-six')), observed_at: 0 }, { ...six, observed_at: 0 });
    assert.equal(await sales(), ledger);
    await clean(f, 1, '7'); assert.equal((await f.states())['7'], 'idle');
    if (observed) { await f.db.exec("update table_operations_private.payment_observations set first_verified_at=clock_timestamp()-interval '15 minutes'"); const s = await f.states();
      for (const n of ORDINARY) assert.equal(s[n], 'idle', n); assert.deepEqual([s['8'], s.BAR6], ['unknown', 'unknown']); }
    assert.deepEqual(having(await f.states(), 'occupied'), [...OCCUPIED].sort());
  });
});

test('canceled, new guests, own payments: cleaned by hand or returned after 15 minutes; the old records never come back', async () => {
  await run(FULL, async f => {
    const b = await board2242(f.db, f.day); await f.worker.observeVerifiedPayments(); await clean(f, 1, '8');
    await b.cancel(b.mergedReceipt); await b.collect(); await b.collect();
    const g8 = b.guest('g-eight', '8'), g6 = b.guest('g-six', 'BAR6'); await b.collect();
    let s = await f.states(); assert.equal(s.BAR6, 'occupied'); assert.notEqual(s['8'], 'paid'); assert.notEqual(s['8'], 'idle'); assert.deepEqual(await keysOf(f), [null, null]);
    await b.pay(g8, 600); await b.pay(g6, 601); await b.collect(); await f.worker.observeVerifiedPayments();
    s = await f.states(); assert.deepEqual([s['8'], s.BAR6, await keysOf(f)], ['paid', 'paid', [600, 601]]);
    await clean(f, 2, '8'); await age(f, 601, 890); s = await f.states(); assert.deepEqual([s['8'], s.BAR6], ['idle', 'paid']);
    await age(f, 601, 900); await b.collect(); s = await f.states(); assert.deepEqual([s['8'], s.BAR6], ['idle', 'idle']);
    assert.deepEqual([await f.count('cleaning_events'), await f.count('invalidations')], [2, 1]);
  });
});

test('merge linked before payment: canceled back to its link, reissued and proven again by the collector with a new timer', async () => {
  await run(FULL, async f => {
    const b = await board2242(f.db, f.day), names = ['3', 'BAR2'];
    const a = b.guest('l-three', '3', 9), c = b.guest('l-nine', 'BAR2', 8); await b.collect();
    b.merge(a, c); await b.collect(); assert.equal((await facts(f, 'l-nine')).l, 'l-three');
    await b.pay(a, 700); await b.collect(); await f.worker.observeVerifiedPayments();
    assert.deepEqual([await keysOf(f, names), (await f.states()).BAR2], [[700, 700], 'paid']);
    const old = (await f.auto()).observations[idOf('BAR2')]; await clean(f, 1, '3');
    await b.cancel(700);
    for (let i = 0; i < 3; i++) { await b.collect(); const s = await f.states(); assert.deepEqual([await keysOf(f, names), s['7']], [[null, null], 'paid']);
      for (const n of names) assert.equal(s[n], 'unknown', n); }
    let row = await facts(f, 'l-nine'); assert.deepEqual([row.c, row.l, row.q], [null, 'l-three', false]); // never quarantined
    await b.bill(701, a); assert.deepEqual(await keysOf(f, names), [null, null], 'reissued, not collected yet');
    await b.collect(); row = await facts(f, 'l-nine'); assert.deepEqual([row.c, row.m], [701, 'l-three']);
    assert.deepEqual(await keysOf(f, names), [701, 701]); const c1 = await f.auto(); assert.deepEqual([c1.observations[idOf('3')], c1.cleanedTableIds], [undefined, []]);
    await f.worker.observeVerifiedPayments(); const now = (await f.auto()).observations[idOf('BAR2')];
    assert.ok(now.receiptId === 701 && Date.parse(now.firstVerifiedAt) > Date.parse(old.firstVerifiedAt) && !now.expired);
    await clean(f, 2, '3'); await age(f, 701, 900); const s = await f.states(); assert.deepEqual([s['3'], s.BAR2], ['idle', 'idle']);
  });
});

test('reissued without a new proof stays locked; edited bill and own bills of the merged order release it as well', async () => {
  const cases = {
    'reissued bill': [async (f, b) => { await b.cancel(b.mergedReceipt); await putReceipt(f.db, f.day, 700, 'm-six', 'BAR6, 8', { paidAgo: 1, amount: 200000, details: b.mergedDetails }); }, 'receipt_not_single_paid'],
    'second active bill': [async f => { await putReceipt(f.db, f.day, 700, 'm-six', 'BAR6', { paidAgo: 1, status: 1 }); }, 'receipt_not_single_paid'],
    'amount edited': [async (f, b) => { await f.db.query('update pos_sales_receipts set total_amount=190000 where id=$1', [b.mergedReceipt]); }, 'receipt_content_changed'],
    'discount edited': [async (f, b) => { await f.db.query('update pos_sales_receipts set discount_amount=10000 where id=$1', [b.mergedReceipt]); }, 'receipt_content_changed'],
    'own unpaid bill': [async f => { await putReceipt(f.db, f.day, 700, 'm-eight', '7', { status: 1 }); }, 'merged_order_has_receipt'],
    'deleted bill': [async (f, b) => { await f.db.query('delete from pos_sales_receipts where id=$1', [b.mergedReceipt]); }, 'receipt_not_single_paid'],
  };
  for (const [name, [change, reason]] of Object.entries(cases)) await run(FULL, async f => {
    const b = await board2242(f.db, f.day); await f.worker.observeVerifiedPayments(); await change(f, b);
    for (let i = 0; i < 3; i++) { await b.collect(); if (!i) assert.equal((await lastRun(f)).quarantinedOrders.find(q => q.orderId === 'm-eight').releasedClosure.reason, reason, name); }
    const s = await f.states(), row = await facts(f, 'm-eight');
    assert.deepEqual([row.q, row.c, row.status_class, await keysOf(f), s['8'], s.BAR6, s['4']], [true, null, 'open', [null, null], 'unknown', 'unknown', 'paid'], name);
  });
  // Closed by its own paid bill, which is canceled later: the same refusal existed for this ending.
  await run(FULL, async f => {
    const b = await board2242(f.db, f.day); gone(b, 'm-eight'); await putReceipt(f.db, f.day, 700, 'm-eight', '8', { paidAgo: 1 }); await b.collect();
    assert.deepEqual([(await facts(f, 'm-eight')).c, (await facts(f, 'm-eight')).m], [700, null]);
    await b.cancel(700); for (let i = 0; i < 3; i++) await b.collect();
    const row = await facts(f, 'm-eight'); assert.deepEqual([row.q, row.c, row.status_class], [true, null, 'open']); assert.notEqual((await f.states())['8'], 'idle');
  });
});

test('three merged tables: a bill of one member releases the whole unproven group, nothing else', async () => {
  await run(FULL, async f => {
    const b = await board2242(f.db, f.day); const [x, y, z] = [b.guest('t-three', '3', 9), b.guest('t-nine', 'BAR2', 8), b.guest('t-ten', 'BAR3', 7)]; await b.collect();
    b.merge(x, y); b.merge(x, z); await b.pay(x, 800); await b.collect();
    const names = ['3', 'BAR2', 'BAR3']; assert.deepEqual(await keysOf(f, names), [800, 800, 800]);
    gone(b, 't-nine'); await putReceipt(f.db, f.day, 801, 't-nine', 'BAR2', { paidAgo: 0 });
    for (let i = 0; i < 3; i++) await b.collect();
    const nine = await facts(f, 't-nine'), ten = await facts(f, 't-ten'); assert.deepEqual([nine.c, nine.m, nine.q, ten.c, ten.q], [801, null, false, null, true]);
    assert.deepEqual([(await keysOf(f, names))[0], (await keysOf(f, names))[2], await keysOf(f)], [null, null, [b.mergedReceipt, b.mergedReceipt]]); // the other merge is untouched
  });
});

test('the database decides: a valid ending is never given up, whatever the caller sends', async () => {
  await run(FULL, async f => {
    const { db, day } = f, b = await board2242(db, day);
    const attempt = async (change, lost = false) => {
      const read = (await db.query('select public.pos_open_orders_read($1,$2) r', [scope, day])).rows[0].r, id = randomUUID(), owner = randomUUID();
      await db.query('select public.pos_open_orders_claim($1,$2,$3,$4,$5,0)', [id, owner, scope, branchId, day]);
      const orders = read.orders.map(stored => { const o = { ...stored, raw: {} };
        for (const field of ['closureConfirmedAt', 'quarantinedAt', 'quarantineReason', 'mergeTargetOrderId', 'mergeLinkedAt', 'mergeTargetTable']) delete o[field];
        return stored.quarantinedAt ? { ...o, quarantineReason: 'vanished_unconfirmed', closureReceiptId: null } : o; });
      const manifest = change(orders) ?? { quarantinedCount: orders.filter(o => o.quarantineReason).length };
      if (lost) await db.query('update pos_open_orders_private.runs set lease_until=clock_timestamp() where id=$1', [id]);
      const result = await db.query('select public.pos_open_orders_commit($1,$2,$3,$4) r', [id, owner, manifest, JSON.stringify(orders)]).then(r => r.rows[0].r, e => e.detail ?? e.message);
      const replay = async () => (await db.query('select public.pos_open_orders_commit($1,$2,$3,$4) r', [id, owner, manifest, JSON.stringify(orders)])).rows[0].r;
      if (typeof result === 'string') await db.query("update pos_open_orders_private.runs set status='failed',finished_at=clock_timestamp(),lease_until=clock_timestamp() where id=$1", [id]);
      return { result, replay, id, owner, manifest, orders };
    };
    const give = (id = 'm-eight', extra = {}) => orders => { Object.assign(orders.find(o => o.orderId === id), { closureReceiptId: null, closureMergedIntoOrderId: null, quarantineReason: 'vanished_unconfirmed', ...extra }); };
    const closed = await facts(f, 'm-eight');
    assert.equal((await attempt(give())).result, 'quarantine_member_invalid');
    assert.equal((await attempt(give('m-eight', { releasedClosure: { reason: 'receipt_not_single_paid' } }))).result, 'quarantine_member_invalid');
    assert.deepEqual(await facts(f, 'm-eight'), closed); assert.deepEqual(await keysOf(f), [b.mergedReceipt, b.mergedReceipt]);
    // Ended evidence: counts still have to match, a paid order can still not be quarantined, the limit holds.
    await b.cancel(b.mergedReceipt);
    assert.equal((await attempt(orders => { give()(orders); return { quarantinedCount: 1 }; })).result, 'open_orders_payload_invalid');
    assert.equal((await attempt(orders => { give()(orders); give('m-six')(orders); })).result, 'quarantine_member_invalid');
    assert.equal((await attempt(give(), true)).result, 'open_orders_lease_lost'); assert.deepEqual(await facts(f, 'm-eight'), closed);
    // The app still believed the proof (canceled between its read and this commit): released here, once; a replay changes nothing.
    const raced = await attempt(() => {}); assert.deepEqual([raced.result.status, raced.result.quarantined], ['committed', 2]);
    const after = await facts(f, 'm-eight'); assert.deepEqual([after.q, after.c], [true, null]);
    assert.equal((await raced.replay()).replay, true); assert.deepEqual(await facts(f, 'm-eight'), after);
    assert.equal((await lastRun(f)).quarantinedOrders.find(q => q.orderId === 'm-eight').releasedClosure.reason, 'receipt_not_single_paid');
    await b.collect();
  });
  const helper = `select has_function_privilege(r,'pos_open_orders_private.closure_void_v1(text,date,text)','execute') a,has_function_privilege(r,'pos_open_orders_private.commit_quarantine_v1(uuid,uuid,jsonb,jsonb)','execute') b from unnest(array['anon','authenticated','service_role']) r`;
  await run(FULL, async f => { assert.ok((await f.db.query(helper)).rows.every(r => !r.a && !r.b)); await assert.rejects(f.db.exec(RELEASE), /source_mismatch/); await f.db.exec('rollback'); });
  await run({ after: [DISPLAY] }, async f => { await assert.rejects(f.db.exec(RELEASE), /source_mismatch/); await f.db.exec('rollback'); }); // only after both earlier migrations
});

test('a release decided by the database counts as a partial collection: the payment observer waits for the next one', async () => {
  await run(FULL, async f => {
    const b = await board2242(f.db, f.day); await f.db.exec("delete from pos_open_orders_private.orders where order_id='q-old'"); // no other quarantine
    let observed = 0; const onCommitted = () => { observed++; }, old = await receiptRows(f.db, f.day), stale = async () => old;
    const first = await b.tryCollect({ onCommitted }); assert.deepEqual([first.status, first.quarantined ?? 0, observed], ['committed', 0, 1]);
    await b.cancel(b.mergedReceipt); // after the evidence below was read
    const raced = await b.tryCollect({ onCommitted, loadReceiptEvidence: stale, loadMergeReceiptEvidence: stale });
    assert.deepEqual([raced.status, raced.quarantined, observed], ['committed', 1, 1]);
    assert.equal((await facts(f, 'm-eight')).q, true); assert.equal((await b.tryCollect({ onCommitted })).status, 'committed');
  });
});

/** Two orders linked while open (contract 6), then paid by bill 900 and proven by the collector. */
const linkedPair = async (f, b) => { const a = b.guest('l-three', '3', 9), c = b.guest('l-two', 'BAR2', 8); await b.collect(); b.merge(a, c); await b.collect(); await b.pay(a, 900); await b.collect(); await f.worker.observeVerifiedPayments(); return a; };
const PAIR = ['3', 'BAR2'], change = (f, id, sql) => f.db.query('update pos_sales_receipts set ' + sql + ' where id=$1', [id]);
const board = async f => { const s = await f.states(), c = await f.auto(); return names => names.map(n => [s[n], c.keys[idOf(n)]?.receiptId ?? null, c.display.receipts[idOf(n)]?.receiptId ?? null, !!c.observations[idOf(n)]]); };
const LOCKED = ['unknown', null, null, false];

test('linked merge whose bill no longer meets the link conditions: only the closure ends, the link stays, no collection fails', async () => {
  const bad = { 'amount below the merged orders': 'total_amount=50000', 'merged table no longer named': `raw_json=raw_json||'{"TableName":"3"}'`,
    'dated before the orders': "ref_date=ref_date-interval '3 hours'", 'own bill of the merged order': null };
  for (const [name, sql] of Object.entries(bad)) {
    if (sql) await run({ after: [DISPLAY, PROOF] }, async f => { const b = await board2242(f.db, f.day); await linkedPair(f, b); await change(f, 900, sql); // RED: before this migration
      for (let i = 0; i < 2; i++) assert.deepEqual(await b.tryCollect(), { status: 'failed', code: 'open_orders_vanished' }, name); });
    await run(FULL, async f => {
      const b = await board2242(f.db, f.day); await linkedPair(f, b); await clean(f, 1, 'BAR2'); const others = (await board(f))([...ORDINARY, '8', 'BAR6']), linkedAt = async () => (await f.db.query("select merge_linked_at::text a,merge_target_table t from pos_open_orders_private.orders where order_id='l-two'")).rows[0], link = await linkedAt(), stored = await facts(f, 'l-two');
      if (sql) await change(f, 900, sql); else await putReceipt(f.db, f.day, 901, 'l-two', 'BAR2', { status: 1 });
      const alone = name === 'merged table no longer named'; // then bill 900 is an ordinary payment of table 3
      for (let i = 0; i <= 3; i++) { if (i) await b.collect(); const now = await board(f);
        assert.deepEqual(now(['BAR2'])[0], LOCKED, name + i); const three = now(['3'])[0]; assert.deepEqual(three, alone ? ['paid', 900, 900, false] : LOCKED, name + i);
        assert.deepEqual(now([...ORDINARY, '8', 'BAR6']), others, name + i);
        if (i === 1) { const entry = (await lastRun(f)).mergeLinks.find(l => l.orderId === 'l-two'); assert.equal(entry.releasedClosure.reason, sql ? 'link_receipt_invalid' : 'merged_order_has_receipt'); assert.equal(entry.releasedClosure.evidenceHash, stored.h); }
        if (i) { assert.deepEqual(await facts(f, 'l-two'), { ...stored, c: null, m: null, h: null }); assert.deepEqual(await linkedAt(), link); } }
      if (name.startsWith('amount')) { // corrected back: proven again by the collector, with a new timer and without the old cleaning
        await change(f, 900, 'total_amount=200000'); assert.deepEqual((await board(f))(PAIR), [LOCKED, LOCKED]);
        await b.collect(); assert.deepEqual((await board(f))(PAIR), [['paid', 900, 900, false], ['paid', 900, 900, false]]); assert.deepEqual((await f.auto()).cleanedTableIds, []); }
    });
  }
  // Still a valid link payment (discount, other menu, lower but sufficient amount): proven again as before, never released.
  for (const sql of ['total_amount=150000', 'discount_amount=10000', `raw_json=jsonb_set(raw_json,'{SAInvoiceDetails,0,ItemID}','"other"')`]) await run(FULL, async f => {
    const b = await board2242(f.db, f.day); await linkedPair(f, b); await change(f, 900, sql);
    for (let i = 0; i < 2; i++) { assert.deepEqual((await board(f))(PAIR), [['paid', 900, 900, false], ['paid', 900, 900, false]], sql); await b.collect(); } assert.equal((await facts(f, 'l-two')).c, 900); });
});

test('edited merged bill: no paid display, key or timer before the next collection; the #8885 shape keeps its display', async () => {
  const edits = ['total_amount=190000', 'discount_amount=10000', `raw_json=jsonb_set(raw_json,'{SAInvoiceDetails,0,ItemID}','"other"')`, `raw_json=jsonb_set(raw_json,'{SAInvoiceDetails,0,Quantity}','2')`];
  for (const sql of edits) await run(FULL, async f => {
    const b = await board2242(f.db, f.day); await f.worker.observeVerifiedPayments(); const others = (await board(f))(ORDINARY); await change(f, b.mergedReceipt, sql);
    for (let i = 0; i < 2; i++) { const now = await board(f); assert.deepEqual([now(['8', 'BAR6']), now(ORDINARY)], [[LOCKED, LOCKED], others], sql + i); await b.collect(); }
  });
  // Bill of the surviving order names another table only: shown as paid, never executable; hidden once edited.
  await run(FULL, async f => {
    const b = await board2242(f.db, f.day); await change(f, b.mergedReceipt, `raw_json=raw_json||'{"TableName":"BAR6"}'`);
    for (let i = 0; i < 2; i++) { assert.deepEqual((await board(f))(['BAR6'])[0], ['paid', null, b.mergedReceipt, false]); await b.collect(); }
    await change(f, b.mergedReceipt, 'total_amount=190000'); assert.deepEqual((await board(f))(['BAR6'])[0], LOCKED);
  });
});

test('provider failures and unreadable evidence still fail the run and keep the last snapshot', async () => {
  await run(FULL, async f => {
    const b = await board2242(f.db, f.day); await b.cancel(b.mergedReceipt); const before = await facts(f, 'm-eight'), send = b.transport.send;
    b.transport.send = async r => r.kind === 'detail' && r.orderId === 'm-eight' ? { status: 500, json: null } : send(r);
    assert.equal((await b.tryCollect()).status, 'failed'); assert.deepEqual(await facts(f, 'm-eight'), before);
    b.transport.send = async r => r.kind === 'page' ? { status: 200, json: { Success: true, Total: 99, Data: [] } } : send(r);
    assert.equal((await b.tryCollect()).status, 'failed'); assert.deepEqual(await facts(f, 'm-eight'), before);
    await f.db.exec("update pos_open_orders_private.sync_state set last_success_at=clock_timestamp()-interval '11 minutes'");
    assert.deepEqual([(await f.auto()).keys, having(await f.states(), 'paid')], [{}, []]); // over 10 minutes: nothing is verified
    b.transport.send = send; await b.collect(); assert.equal((await f.states())['7'], 'paid');
  });
});

test('migration scope', () => {
  const code = RELEASE.replace(/--.*$/gm, '');
  assert.deepEqual([...code.matchAll(/create (?:or replace )?function (\S+)\(/g)].map(m => m[1].split('.')[1]), ['closure_void_v1', 'commit_quarantine_v1', 'commit_v1', 'merge_receipt_conflict_v1']);
  assert.doesNotMatch(code, /\bdelete from\b|\binsert into\b|\btruncate\b|\bgrant\b|\bdrop\b|create (?:table|index|trigger|policy)|alter table/i);
  assert.doesNotMatch(code, /update public\./);
});
