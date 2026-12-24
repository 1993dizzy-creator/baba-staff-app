// BABA-NOTIFICATION-10E-UI (20261224084452): administrator confirmations and the facts of the cards, on the production
// migration order with the real ledger publisher, writer, list, badge and resolution functions (isolated PGlite).
import assert from 'node:assert/strict';
import test from 'node:test';
import { notificationCardText, notificationDetailView } from '../lib/notifications/card.ts';
import { loadTs } from './helpers/sales-auth-harness.mjs';
import { LEDGER, MANAGER, MASTER, MANUAL_CHECK_MIGRATION, OWNER, POS, call, manualCheckFixture, one, rows } from './helpers/manual-check-fixture.mjs';

const scenario = (name, options, body) => test(name, async t => { const f = await manualCheckFixture(options); try { await body(f, t); } finally { await f.db.close(); } });
const both = (f, cash = [6140000, 6182900], cho = [1374000, 1374400]) => [f.item('cash', 'store_cash', ...cash), f.item('cho', 'cho_personal_custody', ...cho)];
/** The sheet side of the second entry was edited `minutes` ago (the publisher asks for that evidence). */
const moved = (f, cho, minutes) => both(f, undefined, cho).map((i, n) => n ? { ...i, change: { kind: 'sheet', ref: 'evidence:change', changedAt: f.at(minutes) } } : i);
/** Everything of the event and its source that a confirmation must not touch. */
const source = async (db, id) => one(db, `select to_jsonb(n) n,(select jsonb_agg(to_jsonb(c) order by c.id) from notification_private.ledger_sheet_review_cases c) cases,
  (select jsonb_agg(to_jsonb(r) order by r.user_id) from notification_private.recipients r) recipients,(select jsonb_agg(to_jsonb(p) order by p.id) from notification_private.push_deliveries p) pushes,
  (select jsonb_agg(to_jsonb(x) order by x.id) from public.pos_sales_receipts x) receipts,(select md5(string_agg(t::text,'|' order by t.id)) from public.ledger_transactions t) ledger
  from notification_private.notifications n where n.id=$1`, [id]);
const writer = () => loadTs('lib/notifications/pos-deduction-shortage.ts');
const checks = db => rows(db, 'select notification_id::int id,revision,type_code,dedupe_key,subject_id,facts,actor_user_id::int actor,actor_name from notification_private.manual_checks order by notification_id,revision');

scenario('existing notifications: account, difference and table are shown after the migration; text, status, times and pushes stay', { migrate: false }, async f => {
  const { db } = f;
  assert.deepEqual((await f.publish(f.run(300, both(f)))).results.map(r => r.status), ['created', 'created']);
  assert.equal((await f.shortage(9612, [{ id: 1, part: 'bar' }])).status, 'created');
  // The deduction runs keep writing the receipt: only updated_at moves, as on production receipt 9612.
  await db.exec('update public.pos_sales_receipts set updated_at=now()');
  const old = await f.list(OWNER);
  assert.ok(old.every(i => !('detail' in i) && !('checkVersion' in i)), 'the old DB offers nothing');
  assert.equal(notificationCardText(old.find(i => i.typeCode === POS), 'ko').detail, '영업일 26-12-21\nSông Cái Floral Gin · 0.071 Chai 부족', 'before the migration no table is claimed');
  const before = await source(db, old[0].id);
  await db.exec(MANUAL_CHECK_MIGRATION);
  const after = await source(db, old[0].id);
  delete after.n.detail; assert.deepEqual(after, before);
  const md = `${f.d.slice(5, 7)}/${f.d.slice(8)}`;
  assert.deepEqual((await f.list(OWNER)).map(i => { const c = notificationCardText(i, 'ko'); return [c.label, c.detail, c.detail.slice(...c.emphasis)]; }), [
    ['POS 재고 미차감', '영업일 26-12-21 · BAR9\nSông Cái Floral Gin · 0.071 Chai 부족', '0.071 Chai'],
    ['장부 검토 필요', `${md} · 개인(Cho) · -400₫\n시트 1,374,000₫ / APP 1,374,400₫`, '-400₫'],
    ['장부 검토 필요', `${md} · 매장 현금 · -42,900₫\n시트 6,140,000₫ / APP 6,182,900₫`, '-42,900₫']]);
  await assert.rejects(db.exec(MANUAL_CHECK_MIGRATION), /already exists/, 'not applied twice');
});

scenario('confirming: resolved tab, badge and audit for every administrator; the source, occurrence and pushes unchanged', {}, async f => {
  const { db } = f;
  await f.publish(f.run(300, both(f))); await f.shortage(9612);
  const [pos, cho, cash] = await f.list(OWNER);
  assert.deepEqual([await f.badge(OWNER), await f.badge(MASTER), await f.badge(MANAGER)], [3, 3, 1]);
  const before = await source(db, cho.id);
  const done = await f.check(OWNER, cho);
  assert.deepEqual([done.status, done.already], ['ok', false]);
  assert.deepEqual(await source(db, cho.id), before);
  for (const actor of [OWNER, MASTER]) {
    assert.deepEqual((await f.list(actor)).map(i => i.id), [pos.id, cash.id]);
    const [item] = await f.list(actor, 'resolved');
    assert.deepEqual([item.id, item.status, item.resolvedAt, item.check.by, item.checkVersion], [cho.id, 'resolved', null, done.check.by, null]);
    assert.equal((await f.list(actor, 'all')).length, 3); assert.equal(await f.badge(actor), 2);
  }
  // A second click and another administrator: the same record.
  for (const actor of [OWNER, MASTER]) assert.deepEqual(await f.check(actor, cho), { ...done, already: true });
  assert.equal((await f.check(MASTER, pos)).status, 'ok');
  assert.equal(await f.badge(MANAGER), 0, 'shared with everyone who sees it');
  const pair = { app: 'cho_personal_custody', sheet: 'cho_personal_custody' }, amount = { app: 1374400, sheet: 1374000 };
  const facts = { kind: 'transaction', area: 'sales', date: f.d, party: null, account: pair, sheetAccount: 'cho_personal_custody', amount, differences: { amount } };
  assert.deepEqual((await checks(db)).map(({ actor_name, ...c }) => { assert.ok(actor_name); return c; }), [
    { id: cho.id, revision: 1, type_code: LEDGER, dedupe_key: 'sheet:2:1', subject_id: '2', facts, actor: OWNER },
    { id: pos.id, revision: 1, type_code: POS, dedupe_key: 'receipt:9612:stock', subject_id: '9612', facts: { itemCount: 1, items: [[1, 0.071]] }, actor: MASTER }]);
  for (const sql of ['update notification_private.manual_checks set actor_name=$$x$$', 'delete from notification_private.manual_checks', 'truncate notification_private.manual_checks']) {
    await assert.rejects(db.exec(sql), /append-only/);
  }
});

scenario('refused: other types, other roles, non-recipients, forged ids and versions, a changed or ended event', {}, async f => {
  const { db } = f;
  await f.publish(f.run(300, both(f))); await f.shortage(9612);
  const [pos, cho, cash] = await f.list(OWNER);
  for (const actor of [MANAGER, 1, 3, 999, null]) assert.equal((await f.check(actor, pos)).status, 'forbidden', String(actor));
  assert.equal((await f.list(MANAGER))[0].checkVersion, null, 'a manager reads only');
  for (const [target, version, type, expected] of [[cho, pos.checkVersion, LEDGER, 'version_conflict'], [cho, 'x', LEDGER, 'invalid_input'], [cho, null, LEDGER, 'invalid_input'],
    [cho, cho.checkVersion, POS, 'unsupported_type'], [{ id: 99999 }, cho.checkVersion, LEDGER, 'not_found'], [{ id: null }, cho.checkVersion, LEDGER, 'invalid_input']]) {
    assert.equal((await f.check(OWNER, target, version, type)).status, expected);
  }
  // Every other type, whatever the caller claims.
  for (const { code } of await rows(db, "select code from notification_private.types where code not in ($1,$2) order by code", [LEDGER, POS])) {
    const id = (await one(db, `insert into notification_private.notifications(type_code,domain,dedupe_key,severity,title_ko,title_vi,policy_revision)
      select code,domain,'qa:1','warning','x','x',1 from notification_private.types where code=$1 returning id::int`, [code])).id;
    await db.query('insert into notification_private.recipients(notification_id,user_id) values($1,$2)', [id, OWNER]);
    await db.exec(`update notification_private.policies set enabled=true,in_app_enabled=true from notification_private.types t where t.code=type_code and t.retired_at is null and type_code='${code}'`);
    const item = (await f.list(OWNER, 'all')).find(i => i.id === id);
    if (item) assert.deepEqual([item.checkVersion, item.check, item.detail], [null, null, null], code);
    const { v } = await one(db, 'select notification_private.manual_check_version(id,dedupe_key,body_ko,body_vi,detail) v from notification_private.notifications where id=$1', [id]);
    for (const type of [code, LEDGER, POS]) assert.equal((await f.check(OWNER, { id }, v, type)).status, item ? 'unsupported_type' : 'not_found', code);
  }
  // Not a recipient, or the type switched off meanwhile.
  await db.query('delete from notification_private.recipients where notification_id=$1 and user_id=$2', [cash.id, MASTER]);
  assert.equal((await f.check(MASTER, cash)).status, 'not_found');
  await db.exec(`update notification_private.policies set in_app_enabled=false where type_code='${LEDGER}'`);
  assert.equal((await f.check(OWNER, cash)).status, 'not_found');
  await db.exec(`update notification_private.policies set in_app_enabled=true where type_code='${LEDGER}'`);
  assert.equal((await call(db, 'notification_resolve_v1', pos.id, POS, 'receipt:9612:stock', 'deduction_applied', null)).status, 'resolved');
  assert.equal((await f.check(OWNER, pos)).status, 'already_resolved');
  assert.deepEqual(await checks(db), []);
  // The browser roles reach neither the function nor the table.
  for (const role of ['anon', 'authenticated']) for (const sql of [`select public.notification_manual_check_v1(2,${cho.id},'${LEDGER}','${cho.checkVersion}')`, 'select * from notification_private.manual_checks']) {
    await db.exec(`set role ${role}`); await assert.rejects(db.exec(sql), /permission denied/); await db.exec('reset role');
  }
  await db.exec('set role service_role'); await assert.rejects(db.exec('select * from notification_private.manual_checks'), /permission denied/); await db.exec('reset role');
});

scenario('ledger: found again = still confirmed; other difference = unresolved again; matched = automatic resolution; recurrence = new notification', {}, async f => {
  const { db } = f;
  await f.publish(f.run(300, both(f)));
  const [cho, cash] = await f.list(OWNER);
  await f.check(OWNER, cho);
  assert.deepEqual((await f.publish(f.run(280, both(f)))).results.map(r => r.status), ['observed', 'observed']);
  assert.deepEqual((await f.list(OWNER)).map(i => i.id), [cash.id], 'the same event does not come back');
  // Another difference in the same open event: the confirmation was for the former one.
  assert.deepEqual((await f.publish(f.run(260, moved(f, [1300000, 1374400], 270)))).results.map(r => r.status), ['observed', 'observed']);
  const changed = (await f.list(OWNER)).find(i => i.id === cho.id);
  assert.ok(changed && notificationCardText(changed, 'ko').detail.split('\n')[0].endsWith(' · -74,400₫'));
  assert.equal((await f.check(OWNER, cho)).status, 'version_conflict', 'a window opened before the change');
  assert.equal((await f.check(OWNER, changed)).status, 'ok');
  assert.deepEqual((await checks(db)).map(c => [c.id, c.revision, c.facts.amount.sheet]), [[cho.id, 1, 1374000], [cho.id, 2, 1300000]]);
  assert.equal((await one(db, 'select count(*)::int n from notification_private.notifications')).n, 2, 'no new notification or push for it');
  // The real correction is still detected and resolves the event as before.
  assert.deepEqual((await f.publish(f.run(240, moved(f, [1374400, 1374400], 250)))).results.map(r => r.status), ['observed', 'resolved']);
  const { status, resolution_reason, active } = await one(db, `select n.status,n.resolution_reason,c.active from notification_private.notifications n join notification_private.ledger_sheet_review_cases c on c.notification_id=n.id where n.id=$1`, [cho.id]);
  assert.deepEqual([status, resolution_reason, active], ['resolved', 'sheet_match_confirmed', false]);
  const resolved = (await f.list(OWNER, 'resolved'))[0];
  assert.ok(resolved.resolvedAt && resolved.check, 'both facts, told apart');
  assert.match(notificationCardText(resolved, 'ko').detail, /개인\(Cho\)/);
  assert.deepEqual((await f.publish(f.run(200, moved(f, [1374000, 1374400], 220)))).results.map(r => r.status), ['observed', 'created']);
  const again = (await f.list(OWNER)).find(i => i.subjectId === '2');
  assert.ok(again.id !== cho.id && again.checkVersion && !again.check, 'a recurrence is a new, unconfirmed notification');
});

scenario('a failed check lasting several days stays confirmed until its cause changes; both accounts when they differ', {}, async f => {
  const { db } = f;
  const failed = reason => ({ steps: { sheet: { status: 'failed', checkedAt: f.at(200), reason, attempts: 2 } }, areas: ['sales'] });
  const at = (minutes, reason) => { const r = f.run(minutes, [], failed(reason)); r.steps.sheet.checkedAt = f.at(minutes); return r; };
  assert.deepEqual((await f.publish(at(300, 'timeout'))).results.map(r => r.status), ['created']);
  const [item] = await f.list(OWNER);
  assert.deepEqual([notificationCardText(item, 'ko').detail.split('\n')[0].endsWith('· 장부 검산 미완료'), notificationDetailView(item, 'ko').rows.map(r => r.key)], [true, ['date', 'issue', 'content']]);
  assert.equal((await f.check(OWNER, item)).status, 'ok');
  await db.exec("update notification_private.ledger_sheet_review_cases set date_to = date_to - 1, date_from = date_from - 1");
  assert.equal((await f.publish(at(280, 'timeout'))).results[0].status, 'observed');
  assert.deepEqual(await f.list(OWNER), []);
  assert.equal((await f.publish(at(260, 'auth'))).results[0].status, 'observed');
  assert.equal((await f.list(OWNER)).length, 1);
  const other = f.item('cash', 'store_cash', 6000000, 6182900); other.compared.account.sheet = 'baba_corporate_bank';
  assert.equal((await f.publish(f.run(240, [other]))).results.find(r => r.key === other.sourceKey).status, 'created');
  const both2 = (await f.list(OWNER)).find(i => i.detail.kind === 'transaction');
  assert.match(notificationCardText(both2, 'ko').detail, /^\d\d\/\d\d · 시트 .+ \/ APP 매장 현금 · -182,900₫\n시트 6,000,000₫ \/ APP 6,182,900₫$/);
  assert.deepEqual(notificationDetailView(both2, 'ko').rows.map(r => [r.key, r.value]).slice(1), [['accountSheet', both2.detail.accountNames.baba_corporate_bank], ['accountApp', '매장 현금'],
    ['area', 'POS 매출·수금'], ['issue', '금액 불일치 · 계좌 불일치'], ['sheet', '6,000,000₫'], ['app', '6,182,900₫'], ['gap', '-182,900₫']]);
});

scenario('POS: every short item, unknown table, the table of the moment, leader without figures, bad detail never loses the event', {}, async f => {
  const { db } = f;
  const many = Array.from({ length: 5 }, (_, n) => ({ id: n + 1, part: n ? null : 'bar', name: `QA ${n + 1}`, unit: 'Chai', shortage: n + 0.5 }));
  const table = (name, items) => [{ table: name, itemCount: items.length }, ...items];
  await f.shortage(9612, table('BAR9', many)); await f.shortage(9613, table(null, many.slice(0, 1))); await f.shortage(9614, null);
  const [blank, none, all] = await f.list(OWNER);
  assert.deepEqual([blank.detail.source, blank.detail.table, blank.detail.items, none.detail.table], ['pos', null, null, null]);
  assert.match(notificationCardText(none, 'ko').detail, /^영업일 26-12-21 · 테이블 미확인\n/);
  assert.deepEqual(notificationDetailView(all, 'ko').items.map(i => [i.name, i.quantity]), many.map(i => [i.name, `${i.shortage} Chai`]));
  assert.equal(notificationCardText(all, 'ko').detail, '영업일 26-12-21 · BAR9\nQA 1 · 0.5 Chai 부족 · 외 4개');
  await db.exec("update public.pos_sales_receipts set table_name='HALL1' where id=9612");
  assert.equal((await f.list(OWNER))[2].detail.table, 'BAR9', 'a later change of the receipt is not shown');
  // The recipients still come from the parts alone.
  assert.deepEqual((await one(db, 'select pos_inventory_scope s from notification_private.notifications where id=$1', [all.id])).s,
    (await one(db, `select notification_private.pos_inventory_scope('[{"id":1,"part":"bar"}]') s`)).s);
  const masked = (await one(db, `select notification_private.pos_inventory_event_item($1::jsonb,'leader') i`, [JSON.stringify(all)])).i;
  assert.equal(masked.detail, null); assert.ok(!JSON.stringify(masked).includes('BAR9'));
  assert.equal((await f.shortage(9615, [{ id: 1, part: 'bar', name: 5, shortage: 'x' }])).status, 'created');
  await db.exec('alter table public.pos_sales_receipts rename column table_name to table_name_x');
  assert.equal((await f.shortage(9616)).status, 'created', 'display data can never block the event');
  // Confirmed, then really deducted and short again: resolved as before, then a new notification.
  await db.exec('alter table public.pos_sales_receipts rename column table_name_x to table_name');
  await f.check(OWNER, all);
  assert.equal((await f.shortage(9612, table('BAR9', many))).id, all.id);
  const state = await call(db, 'notification_occurrence_state_v2', POS, [{ key: 'receipt:9612:stock', since: null }], '{}', 30);
  assert.equal(Number(state.items[0].openId), all.id, 'the writer still sees the open occurrence');
  assert.equal((await call(db, 'notification_resolve_v1', all.id, POS, 'receipt:9612:stock', 'deduction_applied', { receiptId: 9612 })).status, 'resolved');
  const next = await f.shortage(9612, table('HALL1', many));
  assert.equal(next.status, 'created'); assert.ok((await f.list(OWNER)).some(i => i.id === next.id && i.checkVersion && i.detail.table === 'HALL1'));
  assert.equal((await f.list(OWNER, 'resolved')).find(i => i.id === all.id).detail.table, 'BAR9', 'the former notification keeps its table');
});

scenario('FIX 1: same amounts with another account, date progress, and a stale window after any shown change', {}, async f => {
  const { db } = f;
  await f.publish(f.run(300, both(f)));
  const cash = async () => (await f.list(OWNER, 'all')).find(i => i.subjectId === '1');
  const seen = await cash();
  assert.equal((await f.check(OWNER, seen)).status, 'ok');
  // Production path: the sheet line moves to another account, both sides again equal, amounts unchanged.
  const other = f.item('cash', 'baba_corporate_bank', 6140000, 6182900, { change: { kind: 'sheet', ref: 'evidence:change', changedAt: f.at(290) } });
  other.compared.account.app = 'store_cash';
  assert.equal((await f.publish(f.run(280, [other, both(f)[1]]))).results.find(r => r.key === other.sourceKey).status, 'observed');
  const moved = await cash();
  assert.deepEqual([moved.id, moved.status, moved.check], [seen.id, 'open', null], 'not hidden by the confirmation of the other account');
  assert.equal((await f.check(OWNER, seen)).status, 'version_conflict');
  assert.equal((await f.check(OWNER, moved)).status, 'ok');
  // Amounts and differences equal in every field, only the account of both sides differs: facts alone.
  const facts = async patch => (await one(db, `select notification_private.ledger_sheet_review_detail(jsonb_populate_record(c,$1::jsonb))->'facts' f
    from notification_private.ledger_sheet_review_cases c where source_key like '%:cho'`, [JSON.stringify(patch)])).f;
  const compared = account => ({ amount: { sheet: 1374000, app: 1374400 }, businessDate: { sheet: f.d, app: f.d }, account: { sheet: account, app: account } });
  const base = await facts({});
  assert.deepEqual(base.differences, { amount: { sheet: 1374000, app: 1374400 } });
  for (const patch of [{ sheet_account: 'store_cash', compared: compared('store_cash') }, { sheet_account: 'store_cash' }, { area: 'income' }, { party_name: 'QA' }, { date_to: '2026-01-01' },
    { compared: { ...compared('cho_personal_custody'), postings: { sheet: 1, app: 2 } } }]) assert.notDeepEqual(await facts(patch), base, JSON.stringify(patch));
  assert.deepEqual(await facts({ compared: { ...compared('cho_personal_custody'), allocation: { sheet: 1, app: 1 } } }), base, 'one more field that agrees is the same problem');
  // A balance difference: later dates and balances are the same problem, another unexplained amount or account is not.
  const account = (date_to, account, sheet, app, residual) => facts({ kind: 'account', date_to, compared: { account, sheet, app, residual } });
  const balance = await account('2026-12-20', 'store_cash', 100, 90, 10);
  assert.deepEqual(await account('2026-12-21', 'store_cash', 300, 290, 10), balance);
  assert.notDeepEqual(await account('2026-12-20', 'store_cash', 100, 80, 20), balance);
  assert.notDeepEqual(await account('2026-12-20', 'cho_personal_custody', 100, 90, 10), balance);
  // Anything the window shows: a renamed account, another text.
  const [cho] = await f.list(OWNER);
  for (const change of [`detail=jsonb_set(detail,'{accountNames}','{"cho_personal_custody":"X"}')`, "body_vi=body_vi||'.'", "body_ko=body_ko||'.'"]) {
    const now = (await f.list(OWNER)).find(i => i.id === cho.id);
    await db.query(`update notification_private.notifications set ${change} where id=$1`, [cho.id]);
    assert.equal((await f.check(OWNER, now)).status, 'version_conflict', change);
  }
});

scenario('FIX 2: a detail that cannot be written never keeps the former one or hides a change; recovery and audit', {}, async f => {
  const { db } = f;
  await f.publish(f.run(300, both(f)));
  const cho = async () => (await f.list(OWNER, 'all')).find(i => i.subjectId === '2');
  const first = await cho(); await f.check(OWNER, first);
  const audit = await checks(db);
  const original = (await one(db, "select pg_get_functiondef('notification_private.ledger_sheet_review_detail(notification_private.ledger_sheet_review_cases)'::regprocedure) d")).d;
  await db.exec(`create or replace function notification_private.ledger_sheet_review_detail(p_case notification_private.ledger_sheet_review_cases) returns jsonb
    language plpgsql stable set search_path = pg_catalog, public as 'begin raise exception ''qa''; end'`);
  assert.deepEqual((await f.publish(f.run(280, moved(f, [1300000, 1374400], 290)))).results.map(r => r.status), ['observed', 'observed'], 'the event itself is never lost');
  const failed = await cho();
  assert.deepEqual([failed.status, failed.check, Object.keys(failed.detail)], ['open', null, ['facts']]);
  assert.match(notificationCardText(failed, 'ko').detail, /계좌 미확인 .*\n시트 1,300,000₫/, 'the new text, no account of the former detail');
  assert.equal((await f.check(OWNER, first)).status, 'version_conflict');
  // Confirmed as it is shown, then another change that cannot be read either.
  assert.equal((await f.check(OWNER, failed)).status, 'ok');
  assert.deepEqual((await f.publish(f.run(260, moved(f, [1200000, 1374400], 270)))).results.map(r => r.status), ['observed', 'observed']);
  assert.equal((await cho()).status, 'open');
  // Recovery with the same difference: the complete facts, to be confirmed as such; the history stays.
  await db.exec(original);
  assert.deepEqual((await f.publish(f.run(240, moved(f, [1200000, 1374400], 270)))).results.map(r => r.status), ['observed', 'observed']);
  const back = await cho();
  assert.deepEqual([back.status, back.detail.source, back.detail.accountNames.cho_personal_custody], ['open', 'sheet', '개인(Cho)']);
  assert.equal((await f.check(MASTER, back)).status, 'ok');
  const all = (await checks(db)).filter(c => c.id === first.id);
  assert.deepEqual([all.map(c => [c.revision, c.actor]), all[0]], [[[1, OWNER], [2, OWNER], [3, MASTER]], audit[0]]);
  // A new event while the detail cannot be read is created, too; a payload without text leaves text and detail as they are.
  assert.equal((await f.shortage(9620, [{ table: 'x', itemCount: 1 }, { id: 1, part: 'bar', name: 'x'.repeat(200000), shortage: 1 }])).status, 'created');
  const before = await one(db, 'select detail,body_ko from notification_private.notifications where id=$1', [first.id]);
  await call(db, 'notification_upsert_v2', LEDGER, 'sheet:2:1', { severity: 'urgent' }, null);
  assert.deepEqual(await one(db, 'select detail,body_ko from notification_private.notifications where id=$1', [first.id]), before);
});

scenario('FIX 3: a former notification shows a table only with evidence from before it', { migrate: false }, async f => {
  const { db } = f;
  const ids = [9612, 9701, 9702, 9703, 9704, 9705, 9706];
  await db.exec(`insert into public.pos_sales_receipts(id,table_name,raw_json,synced_at,created_at) select g,'BAR9','{"TableName":"BAR9"}',now()-interval '181 minutes',now()-interval '3 hours' from generate_series(9701,9706) g`);
  for (const id of ids) await f.shortage(id, [{ id: 1, part: 'bar' }]);
  await db.exec("update public.pos_sales_receipts set updated_at=now()+interval '2 days' where id=9612"); // deduction runs only
  await db.exec(`update public.pos_sales_receipts set table_name='HALL2',raw_json='{"TableName":"HALL2"}',synced_at=now() where id=9701; -- moved and imported again afterwards
    update public.pos_sales_receipts set synced_at=now() where id=9702; -- imported again, nobody knows what changed
    update public.pos_sales_receipts set table_name='HALL2' where id=9703; -- differs from the POS document
    update public.pos_sales_receipts set synced_at=null where id=9704;
    update public.pos_sales_receipts set raw_json=null where id=9705;
    delete from public.pos_sales_receipts where id=9706;`);
  await db.exec(MANUAL_CHECK_MIGRATION);
  const shown = Object.fromEntries((await f.list(OWNER)).map(i => [i.subjectId, [i.detail.table, notificationCardText(i, 'ko').detail.split('\n')[0]]]));
  assert.deepEqual(shown, Object.fromEntries(ids.map(id => [id, id === 9612 ? ['BAR9', '영업일 26-12-21 · BAR9'] : [null, '영업일 26-12-21 · 테이블 미확인']])));
  // New events never look at the receipt themselves: only the writer's own reading counts.
  await db.exec("insert into public.pos_sales_receipts(id,table_name) values (9801,'HALL9')");
  await f.shortage(9801, [{ table: 'BAR1', itemCount: 1 }, { id: 1, part: 'bar', name: 'QA', unit: null, shortage: 1 }]);
  await f.shortage(9802, [{ id: 1, part: 'bar', name: 'QA', unit: null, shortage: 1 }]);
  const [without, with_] = await f.list(OWNER);
  assert.deepEqual([with_.detail.table, without.detail.table], ['BAR1', null]);
});

scenario('FIX 4: items without a part, the display limit and the real count; recipients by part as before', {}, async f => {
  const { db } = f;
  const { shortageTargets } = writer();
  const item = (id, inventoryPart, extra = {}) => ({ inventoryItemId: id, inventoryPart, inventoryItemName: `QA ${id}`, inventoryUnit: 'Chai', requiredQuantity: 2, currentQuantity: 0, shortageQuantity: 1.5, posItemNames: [], ...extra });
  const scope = async id => (await one(db, 'select pos_inventory_scope s from notification_private.notifications where id=$1', [id])).s;
  const known = await scope((await f.shortage(9630, [{ id: 1, part: 'bar' }])).id);
  assert.deepEqual(Object.keys(known), ['1']);
  const send = async (receipt, items, table = 'BAR9') => (await f.shortage(receipt, shortageTargets(items, table))).id;
  const view = async id => { const i = (await f.list(OWNER)).find(x => x.id === id); return { ...notificationDetailView(i, 'ko'), card: notificationCardText(i, 'ko').detail.split('\n')[1] }; };
  // No part at all: shown, but no leader becomes a recipient. One part among several: only that one.
  const none = await send(9631, [item(1, null), item(2, undefined)]);
  assert.deepEqual([(await view(none)).items.map(i => i.name), (await view(none)).more, await scope(none)], [['QA 1', 'QA 2'], 0, {}]);
  const mixed = await send(9632, [item(2, null), item(1, 'bar'), item(1, 'kitchen')]);
  assert.deepEqual([(await view(mixed)).items.length, await scope(mixed)], [3, known]);
  // 100 listed, the rest counted; a part behind the limit still decides the recipients.
  const many = await send(9633, [...Array.from({ length: 120 }, (_, n) => item(1000 + n, null)), item(1, 'bar')]);
  assert.deepEqual([(await view(many)).items.length, (await view(many)).more, (await view(many)).card, await scope(many)], [100, 21, 'QA 1000 · 1.5 Chai 부족 · 외 120개', known]);
  const unread = await send(9634, [item(1, 'bar'), item(2, 'bar', { shortageQuantity: NaN }), item(3, 'bar')]);
  assert.deepEqual([(await view(unread)).items.length, (await view(unread)).more], [2, 1], 'an unreadable amount is counted, not dropped');
  // Beyond the size the DB takes: recipients first, never a refused notification.
  const huge = shortageTargets([item(1, 'bar'), ...Array.from({ length: 1100 }, (_, n) => item(2000 + n, n < 150 ? null : 'bar'))], 'BAR9');
  assert.ok(huge.length === 951 && huge.every(t => Object.keys(t).join() === 'id,part'));
  assert.ok(shortageTargets(Array.from({ length: 1100 }, (_, n) => item(n + 1, null)), 'BAR9').length === 101);
  const longest = shortageTargets(Array.from({ length: 100 }, (_, n) => item(5000 + n, null, { inventoryItemName: 'ệ'.repeat(200), inventoryUnit: 'ệ'.repeat(30) })), 'ệ'.repeat(60));
  assert.equal((await view((await f.shortage(9635, longest)).id)).items.length, 100, 'the longest allowed names fit');
  // The former DB takes the same array.
  const old = await manualCheckFixture({ migrate: false });
  try {
    const { id, status } = await old.shortage(9632, shortageTargets([item(2, null), item(1, 'bar')], 'BAR9'));
    assert.deepEqual([status, (await one(old.db, 'select pos_inventory_scope s from notification_private.notifications where id=$1', [id])).s], ['created', known]);
    assert.equal((await old.shortage(9633, shortageTargets([item(2, null)], 'BAR9'))).status, 'created');
  } finally { await old.db.close(); }
});

scenario('SLIM: 8 areas and every difference, from the text and facts the DB itself writes; several differences of one event; unknown stays unknown', {}, async f => {
  const { db } = f;
  /** One case as stored, through the real text and detail functions. */
  const shown = async (row, drop) => {
    const c = { kind: 'transaction', area: 'sales', date_to: '2026-12-23', party_name: null, sheet_account: 'store_cash', ...row };
    const r = await one(db, `select notification_private.ledger_sheet_review_body(c.kind,c.area,c.date_to,c.party_name,c.compared,false) ko,
      notification_private.ledger_sheet_review_body(c.kind,c.area,c.date_to,c.party_name,c.compared,true) vi,notification_private.ledger_sheet_review_detail(c) detail
      from jsonb_populate_record(null::notification_private.ledger_sheet_review_cases,$1::jsonb) c`, [JSON.stringify(c)]);
    const item = { typeCode: LEDGER, status: 'open', titleKo: '장부 검토 필요', titleVi: 'Cần kiểm tra sổ sách', bodyKo: r.ko, bodyVi: r.vi, detail: r.detail };
    if (drop) drop(item);
    return Object.fromEntries(['ko', 'vi'].map(lang => {
      const card = notificationCardText(item, lang), view = notificationDetailView(item, lang);
      assert.ok(card.summarized && !/undefined|NaN|null/.test(card.detail + view.rows.map(x => x.value).join()), JSON.stringify([card, view]));
      const figure = view.rows.find(x => x.key === 'gap' || x.key === 'residual');
      if (card.emphasis) assert.deepEqual([figure?.value, figure?.red], [card.detail.slice(...card.emphasis), true], 'card and window state the same difference');
      return [lang, { card: card.detail, red: card.emphasis && card.detail.slice(...card.emphasis), rows: Object.fromEntries(view.rows.map(x => [x.key, x.value])) }];
    }));
  };
  const same = { account: { sheet: 'store_cash', app: 'store_cash' }, businessDate: { sheet: '2026-12-23', app: '2026-12-23' } };
  const areas = { purchase: '입고·거래처 지급', expense: '일반 운영경비', income: '기타 수입', sales: 'POS 매출·수금', card: '카드 입금·정산', payroll: '급여 지급', transfer: '자금 이동', recurring: '정기비용' };
  for (const [area, name] of Object.entries(areas)) {
    const { ko, vi } = await shown({ area, compared: { ...same, amount: { sheet: 2500000, app: 2300000 } }, party_name: area === 'purchase' ? 'OK Mart' : null });
    assert.deepEqual([ko.card, ko.red, vi.card], ['12/23 · 매장 현금 · +200,000₫\n시트 2,500,000₫ / APP 2,300,000₫', '+200,000₫', '23/12 · Tiền mặt · +200,000₫\nSheet 2,500,000₫ / APP 2,300,000₫'], area);
    assert.deepEqual(ko.rows, { date: '2026-12-23', account: '매장 현금', area: name, ...(area === 'purchase' ? { party: 'OK Mart' } : {}),
      issue: '금액 불일치', sheet: '2,500,000₫', app: '2,300,000₫', gap: '+200,000₫' });
    assert.equal(vi.rows.issue, 'Lệch số tiền');
  }
  const paid = { amount: { sheet: 500000, app: 500000 } };
  const transfer = { sheet: 'store_cash>baba_corporate_bank', app: 'store_cash>baba_corporate_bank' };
  // [compared, card, problem in the window, further rows]
  for (const [compared, card, issue, more, extra] of [
    [{ ...same, ...paid, paymentStatus: { sheet: 'paid', app: 'unpaid' } }, /^12\/23 · 매장 현금 · .*지급 상태 불일치\n시트 지급 500,000₫ \/ APP 미지급$/, '지급 상태 불일치', { sheet: '500,000₫', app: '500,000₫', paymentStatus: '시트 지급 / APP 미지급' }],
    [{ ...same, ...paid, account: { sheet: 'store_cash', app: 'cho_personal_custody' } }, /^12\/23 · .*계좌 불일치\n시트 매장 현금 \/ APP 개인\(Cho\) · 500,000₫$/, '계좌 불일치', { accountSheet: '매장 현금', accountApp: '개인(Cho)' }],
    [{ ...same, ...paid, businessDate: { sheet: '2026-12-22', app: '2026-12-23' } }, /귀속일 불일치\n/, '귀속일 불일치', { businessDate: '시트 2026-12-22 / APP 2026-12-23' }],
    [{ ...same, ...paid, allocation: { sheet: 500000, app: 0 } }, /배분 불일치\n시트 500,000₫ \/ APP 0₫$/, '배분 불일치', { allocation: '시트 500,000₫ / APP 0₫' }],
    [{ amount: { sheet: 2200000, app: null } }, /미반영\n시트 2,200,000₫ \/ APP 미확인$/, '미반영', { account: '매장 현금', sheet: '2,200,000₫', app: '미확인', gap: '미확인' }],
    [{ amount: { sheet: null, app: 2200000 } }, /시트 내역 미확인\n시트 미확인 \/ APP 2,200,000₫$/, '시트 내역 미확인', { account: '계좌 미확인', sheet: '미확인', gap: '미확인' }, { sheet_account: null }],
    [{ ...same, amount: { sheet: 500000, app: 1000000 }, postings: { sheet: 1, app: 2 } }, /^12\/23 · 매장 현금 · -500,000₫\n/, '중복 기표 의심 · 금액 불일치', { postings: '시트 1건 / APP 2건', gap: '-500,000₫' }],
    [{ ...same, amount: { sheet: 500000, app: 200000 }, postings: { sheet: 2, app: 1 } }, /^12\/23 · 매장 현금 · \+300,000₫\n/, '일부 미반영 · 금액 불일치', { postings: '시트 2건 / APP 1건' }],
    [{ amount: { sheet: 500000, app: null }, postings: { sheet: 1, app: 0 } }, /미반영\n/, '미반영', { postings: '시트 1건 / APP 0건' }],
    [{ posting: { sheet: 'done', app: 'failed' } }, /자동 기표 실패\n/, '자동 기표 실패', {}],
    [{ posting: { sheet: 'done', app: 'unknown' }, amount: { sheet: 500000, app: null } }, /결과 미확정 · 미반영\n/, '자동 기표 결과 미확정 · 미반영', { app: '미확인' }],
    [{ amount: { sheet: 0.5, app: 1000000000000 }, account: transfer }, /^12\/23 · 매장 현금→.+ · -[\d,.]+₫\n/, '금액 불일치', { sheet: '0.5₫' }, { area: 'transfer', sheet_account: transfer.sheet }],
    // Everything at once: one event, one card.
    [{ posting: { sheet: 'done', app: 'failed' }, postings: { sheet: 1, app: 2 }, amount: { sheet: 500000, app: 900000 }, paymentStatus: { sheet: 'partial', app: 'paid' },
      account: { sheet: 'store_cash', app: 'cho_personal_custody' }, businessDate: { sheet: '2026-12-22', app: '2026-12-23' }, allocation: { sheet: 0, app: 1000 } },
    /^12\/23 · 시트 매장 현금 \/ APP 개인\(Cho\) · -400,000₫\n시트 500,000₫ \/ APP 900,000₫$/, '자동 기표 실패 · 중복 기표 의심 · 금액 불일치 · 지급 상태 불일치 · 계좌 불일치 · 귀속일 불일치 · 배분 불일치',
    { accountSheet: '매장 현금', accountApp: '개인(Cho)', gap: '-400,000₫', postings: '시트 1건 / APP 2건', paymentStatus: '시트 부분 지급 / APP 지급', businessDate: '시트 2026-12-22 / APP 2026-12-23', allocation: '시트 0₫ / APP 1,000₫' }],
  ]) {
    const { ko, vi } = await shown({ compared, ...extra });
    assert.match(ko.card, card); assert.equal(ko.rows.issue, issue);
    for (const [key, value] of Object.entries(more)) assert.equal(ko.rows[key], value, `${issue}: ${key}`);
    assert.deepEqual([Object.keys(vi.rows), vi.card.includes('₫')], [Object.keys(ko.rows), ko.card.includes('₫')]);
    assert.doesNotMatch(Object.values(vi.rows).join() + vi.card, /[가-힣]/, issue);
  }
  // A balance: its unexplained part is not sheet - APP and is named so. A check: the step, no account, no amount.
  const balance = await shown({ kind: 'account', area: null, sheet_account: null, compared: { account: 'cho_personal_custody', sheet: 1000, app: 5000, residual: -1500 } });
  assert.deepEqual([balance.ko.card, balance.ko.red, balance.vi.card], ['12/23 · 개인(Cho) · 미확인 차액 -1,500₫\n시트 1,000₫ / APP 5,000₫', '-1,500₫', '23/12 · Cho · Lệch chưa rõ -1,500₫\nSheet 1,000₫ / APP 5,000₫']);
  assert.deepEqual(balance.ko.rows, { date: '2026-12-23', account: '개인(Cho)', issue: '계좌 차액 원인 미확인', sheet: '1,000₫', app: '5,000₫', residual: '-1,500₫' });
  // SLIM-FIX: the difference as the DB calculated and wrote it (numeric, three decimals), never calculated again here.
  for (const [sheet, app, gap, sides] of [[1.0135, 7, '-5.987₫', '1.014₫ / 7₫'], [7, 1.0615, '+5.939₫', '7₫ / 1.062₫'], [2.0005, 1, '+1.001₫', '2.001₫ / 1₫'], [1, 2.0005, '-1.001₫', '1₫ / 2.001₫'], [0.3, 0.1, '+0.2₫', '0.3₫ / 0.1₫'], [1234567.5, 234567.25, '+1000000.25₫', '1234567.5₫ / 234567.25₫'],
    [999999999999.999, 0.001, '+999999999999.998₫', '999999999999.999₫ / 0.001₫'], [1, 1000000000000, '-999,999,999,999₫', '1₫ / 1,000,000,000,000₫']]) {
    const { ko, vi } = await shown({ compared: { ...same, amount: { sheet, app } } });
    for (const x of [ko, vi]) assert.deepEqual([x.red, x.rows.gap, `${x.rows.sheet} / ${x.rows.app}`], [gap, gap, sides]);
  }
  // Negative and zero balances: the same two lines, the unexplained part in red and named so.
  for (const [sheet, app, residual, line, red] of [[-1000, 5000, -1500, '시트 -1,000₫ / APP 5,000₫', '-1,500₫'], [5000, -1000, 6000, '시트 5,000₫ / APP -1,000₫', '+6,000₫'],
    [-6140000, -6182900, 42900, '시트 -6,140,000₫ / APP -6,182,900₫', '+42,900₫'], [0, -0.5, 0.5, '시트 0₫ / APP -0.5₫', '+0.5₫'], [0, 0, -700, '시트 0₫ / APP 0₫', '-700₫']]) {
    const { ko, vi } = await shown({ kind: 'account', area: null, sheet_account: null, compared: { account: 'store_cash', sheet, app, residual } });
    assert.deepEqual([ko.card, vi.card], [`12/23 · 매장 현금 · 미확인 차액 ${red}\n${line}`, `23/12 · Tiền mặt · Lệch chưa rõ ${red}\n${line.replace('시트', 'Sheet')}`]);
    for (const x of [ko, vi]) assert.deepEqual([x.red, x.rows.residual, x.rows.gap, `${x.rows.sheet} / APP ${x.rows.app}`], [red, red, undefined, line.slice(3)]);
  }
  for (const [reason, line] of [['timeout', '실패 단계: 회계시트 조회 · 응답 시간 초과'], ['not_finished', '미완료 단계: 회계시트 정리']]) {
    const { ko } = await shown({ kind: 'check', area: null, sheet_account: null, compared: { step: 'sheet', reason } });
    assert.deepEqual([ko.card, ko.red, ko.rows], [`12/23 · 장부 검산 미완료\n${line}`, undefined, { date: '2026-12-23', issue: '장부 검산 미완료', content: line }]);
  }
  // No facts (they could not be read, or an older DB) or an unknown difference: the stored text, nothing derived.
  const plain = { ...same, amount: { sheet: 500000, app: 900000 } };
  for (const drop of [i => { i.detail = { facts: { text: 'x' } }; }, i => { delete i.detail; }]) {
    const { ko } = await shown({ compared: plain }, drop);
    assert.match(ko.card, /POS 매출 불일치\n시트 500,000₫ \/ APP 900,000₫ · 차액 -400,000₫$/);
    assert.deepEqual([ko.rows.account, ko.rows.issue, ko.rows.gap, ko.rows.area], ['계좌 미확인', 'POS 매출 불일치', '-400,000₫', undefined]);
  }
  for (const change of [d => { d.other = { sheet: 1, app: 2 }; }, d => { d.paymentStatus = { sheet: 'odd', app: 'paid' }; }]) {
    const { ko } = await shown({ compared: plain }, i => change(i.detail.facts.differences));
    assert.deepEqual([ko.rows.issue, ko.rows.gap], ['POS 매출 불일치', '-400,000₫']);
  }
});
