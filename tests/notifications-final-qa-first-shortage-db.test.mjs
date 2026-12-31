// FINAL-QA-FIX-01 A: the shortage a POS notification began with, through the real builders and the real migration chain.
// Isolated PGlite and synthetic rows only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { loadTs } from './helpers/sales-auth-harness.mjs';
import { MASTER, OWNER, POS, call, manualCheckFixture, one, rows } from './helpers/manual-check-fixture.mjs';
import { notificationCardText, notificationDetailView } from '../lib/notifications/card.ts';

const read = file => readFileSync('supabase/migrations/' + file, 'utf8').replaceAll('\r', '');
const MIGRATION = read('20261231143531_notification_pos_first_shortage.sql');
const { buildShortageNotification, shortageTargets } = loadTs('lib/notifications/pos-deduction-shortage.ts', { 'server-only': {}, '@/lib/supabase/server': {}, '@/lib/sales/inventory-deduction-unified-preview': {}, './server.ts': {} });
const short = (required, stock, extra = {}) => ({ inventoryItemId: 1, inventoryPart: 'bar', inventoryItemName: 'Glenallachie 15', inventoryUnit: 'Chai', posItemNames: ['[P16]'], requiredQuantity: required, currentQuantity: stock,
  shortageQuantity: Number((required - stock).toFixed(6)), ...extra });

async function fixture() {
  const f = await manualCheckFixture(), { db } = f;
  await db.exec(`alter table pos_sales_receipts add column if not exists inventory_deduction_auto_eligible_at timestamptz,add column if not exists inventory_deduction_shortage_detected_at timestamptz;
    create table if not exists pos_inventory_deduction_receipts(id bigint primary key,receipt_id bigint,status text,applied_at timestamptz); set check_function_bodies = off;`);
  await db.exec(read('20261221104744_optimize_pos_inventory_work_canceled_candidates.sql'));
  await db.exec(read('20261224150641_pos_inventory_work_confirmed_shortages.sql'));
  const payload = (id, items, first) => { const { typeCode, dedupeKey, ...text } = buildShortageNotification({ receiptId: id, businessDate: '2026-12-21', refNo: `R${id}`, items }); return { ...text, inventoryTargets: shortageTargets(items, '4', first) }; };
  const create = (id, items, first = true, at = new Date().toISOString()) => call(db, 'notification_upsert_v2', POS, `receipt:${id}:stock`, payload(id, items, first), at);
  const stored = id => one(db, `select id,status,detail,observation_count n,body_ko from notification_private.notifications where subject_id='${id}' order by id desc limit 1`);
  const observe = async (id, items) => { const now = await stored(id); const { bodyKo, bodyVi, inventoryTargets } = payload(id, items);
    return call(db, 'notification_observe_open_v1', now.id, POS, `receipt:${id}:stock`, now.n, { bodyKo, bodyVi, inventoryTargets }); };
  const card = async (id, lang = 'ko', filter = 'all') => { const item = (await f.list(OWNER, filter)).find(i => i.subjectId === String(id)); return { item, text: notificationCardText({ ...item, paidAt: item.firstObservedAt }, lang).detail.split('\n').slice(1).join('\n'), view: notificationDetailView(item, lang) }; };
  return { ...f, create, observe, stored, card, migrate: () => db.exec(MIGRATION) };
}

test('new app on the DB before the migration: everything is accepted and nothing is claimed about the first figures', async t => {
  const f = await fixture(); t.after(() => f.db.close());
  assert.equal((await f.create(9612, [short(1, 0.71)])).status, 'created');
  assert.deepEqual((await f.stored(9612)).detail.items, [{ name: 'Glenallachie 15', unit: 'Chai', shortage: 0.29 }]);
  assert.equal((await f.card(9612)).text, '최초 부족 기록 없음 · 최신 부족 0.29병 / 재고 0.71병');
  assert.equal((await f.observe(9612, [short(1, 0)])).status, 'observed');
  const lost = await f.card(9612);
  assert.equal('first' in lost.item.detail, false);
  assert.equal(lost.text, '최초 부족 기록 없음 · 최신 부족 1병 / 재고 0병');
  assert.deepEqual([lost.view.first, lost.view.items.map(i => i.quantity)], ['unknown', ['1병']]);

  // Before the migration: one rewritten, one still as it was written, one that a later run created.
  // FIX-02: 9613 was created in the minute of its detection and never rewritten. That is no evidence.
  await f.create(9613, [short(1, 0.4)]);
  await f.create(9614, [short(1, 0.6)], true, new Date(Date.now() - 3 * 3600_000).toISOString());
  const before = await rows(f.db, 'select to_jsonb(n) n from notification_private.notifications n order by id');
  await f.migrate();
  assert.deepEqual(await rows(f.db, 'select to_jsonb(n) n from notification_private.notifications n order by id'), before, 'nothing is backfilled');
  await assert.rejects(f.migrate(), /already exists/); await f.db.exec('rollback');

  await f.observe(9612, [short(1, 0.2)]);
  assert.equal((await f.stored(9612)).detail.first, null, 'lost figures are never restored');
  assert.match((await f.card(9612)).text, /^최초 부족 기록 없음 · 최신 부족 0\.8병/);
  await f.observe(9613, [short(1, 0.1)]);
  const near = await f.card(9613);
  assert.deepEqual([(await f.stored(9613)).detail.first, near.text, near.view.first], [null, '최초 부족 기록 없음 · 최신 부족 0.9병 / 재고 0.1병', 'unknown'], 'close in time is no evidence');
  assert.equal((await f.card(9613, 'vi')).text, 'Không có số thiếu ban đầu · Thiếu mới nhất 0.9 Chai / tồn 0.1 Chai');
  // The same receipt detected again by a run that says so: still the event of before, still unknown.
  assert.equal((await f.create(9613, [short(1, 0.1)])).status, 'observed');
  assert.equal((await f.stored(9613)).detail.first, null, 'a statement about a later write is not about the beginning');
  await f.observe(9614, [short(1, 0.1)]);
  assert.equal((await f.stored(9614)).detail.first, null, 'created hours after the detection: not the first figures');
});

test('after the migration: first figures stay for the event; confirmation, duplicate, resolution and recurrence are unchanged', async t => {
  const f = await fixture(); t.after(() => f.db.close()); await f.migrate();
  await f.create(9612, [short(1, 0.71)]);
  const first = (await f.stored(9612)).detail.first;
  assert.deepEqual([first.itemCount, first.items], [1, [{ name: 'Glenallachie 15', unit: 'Chai', shortage: 0.29, required: 1, stock: 0.71 }]]);
  assert.equal((await f.card(9612)).text, '최초 부족 0.29병 · 당시 재고 0.71병');
  assert.deepEqual((await f.stored(9612)).detail.facts, { itemCount: 1, items: [[1, 0.29]] });

  // A lost answer sent again, and a confirmation of the same facts.
  assert.equal((await f.create(9612, [short(1, 0.71)])).status, 'observed');
  assert.deepEqual((await f.stored(9612)).detail.first, first);
  const confirm = async (actor = OWNER) => { const item = (await f.list(actor)).find(i => i.subjectId === '9612'); return (await f.check(actor, item)).status; };
  const open = async () => (await f.list(OWNER)).some(i => i.subjectId === '9612');
  assert.equal(await confirm(), 'ok');
  assert.equal(await open(), false);
  await f.observe(9612, [short(1, 0.71)]);
  assert.equal(await open(), false, 'the same facts stay confirmed');
  await f.observe(9612, [short(1, 0)]);
  assert.equal(await open(), true, 'another shortage is not what was confirmed');
  assert.deepEqual((await f.stored(9612)).detail.first, first);
  const card = await f.card(9612);
  assert.equal(card.text, '최초 부족 0.29병 · 당시 재고 0.71병\n최신 부족 1병');
  assert.deepEqual([card.view.first.same, card.view.items], [false, [{ name: 'Glenallachie 15', quantity: '1병', need: '1병', stock: '0병' }]]);
  assert.equal(await confirm(MASTER), 'ok');
  await f.observe(9612, [short(1, 0.71)]);
  assert.equal((await f.card(9612)).text, '최초 부족 0.29병 · 당시 재고 0.71병', 'back at the first figures');

  // Another item is short as well.
  await f.observe(9612, [short(1, 0.71), short(2, 0, { inventoryItemId: 2, inventoryItemName: 'Gin' })]);
  assert.equal((await f.card(9612)).text, '최초 부족 0.29병 · 당시 재고 0.71병\nGin 외 1개 · 최신 부족 2병');

  // Resolved, then short again: a new event with its own first figures; a later-run create knows none.
  const now = await f.stored(9612);
  assert.equal((await call(f.db, 'notification_resolve_v1', now.id, POS, 'receipt:9612:stock', 'deduction_applied', {})).status, 'resolved');
  assert.equal((await f.create(9612, [short(3, 1)])).status, 'created');
  assert.equal((await f.stored(9612)).detail.first.items[0].shortage, 2);
  await f.create(9613, [short(1, 0.5)], false);
  assert.equal((await f.stored(9613)).detail.first, null);
  assert.equal((await f.card(9613)).text, '최초 부족 기록 없음 · 최신 부족 0.5병 / 재고 0.5병');
  const events = await one(f.db, `select count(*)::int c from notification_private.notifications where type_code='${POS}'`);
  assert.equal(events.c, 3);
});

test('limits and permissions: a very long list keeps the event, its facts and its first figures; the helper is private', async t => {
  const f = await fixture(); t.after(() => f.db.close()); await f.migrate();
  const many = (shift, length = 300, name = 30) => Array.from({ length }, (_, n) => short(5 + shift, 1, { inventoryItemId: n + 1, inventoryItemName: `${n} ${'ệ'.repeat(name)}` }));
  assert.equal((await f.create(9612, many(0))).status, 'created');
  assert.equal((await f.observe(9612, many(1))).status, 'observed');
  const { detail } = await f.stored(9612);
  assert.deepEqual([detail.first.items.length, detail.first.itemCount, detail.first.items[0].shortage, detail.facts.items.length], [20, 300, 4, 300]);
  assert.equal((await f.card(9612)).view.first.more, 280);
  // Too much for the column: the event and the text it began with are still kept.
  assert.equal((await f.create(9614, many(0, 900, 76))).status, 'created');
  assert.equal((await f.observe(9614, many(1, 900, 76))).status, 'observed');
  const huge = await f.stored(9614);
  assert.deepEqual([huge.detail.source, huge.detail.itemCount, huge.detail.first.itemCount, huge.detail.first.items.length, huge.detail.first.items[0].shortage], ['pos', 900, 900, 20, 4]);
  assert.match(huge.body_ko, /부족 5 Chai/); assert.ok(huge.detail.facts); assert.equal('bodyKo' in huge.detail.first, false);
  assert.equal((await f.create(9613, [])).status, 'created');
  assert.equal((await f.stored(9613)).detail.first, null, 'no list, no figures');
  for (const role of ['anon', 'authenticated', 'service_role']) {
    assert.equal((await one(f.db, `select has_function_privilege('${role}','notification_private.pos_keep_first_shortage(notification_private.notifications,jsonb)','execute') p`)).p, false);
  }
  assert.equal((await one(f.db, "select has_function_privilege('anon','public.notification_upsert_v2(text,text,jsonb,timestamptz)','execute') p")).p, false);
});
