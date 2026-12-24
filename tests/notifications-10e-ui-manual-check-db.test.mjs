// BABA-NOTIFICATION-10E-UI (20261224084452): administrator confirmations and the facts of the cards, on the production
// migration order with the real ledger publisher, writer, list, badge and resolution functions (isolated PGlite).
import assert from 'node:assert/strict';
import test from 'node:test';
import { notificationCardText, notificationDetailView } from '../lib/notifications/card.ts';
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
const checks = db => rows(db, 'select notification_id::int id,revision,type_code,dedupe_key,subject_id,facts,actor_user_id::int actor,actor_name from notification_private.manual_checks order by notification_id,revision');

scenario('existing notifications: account, difference and table are shown after the migration; text, status, times and pushes stay', { migrate: false }, async f => {
  const { db } = f;
  assert.deepEqual((await f.publish(f.run(300, both(f)))).results.map(r => r.status), ['created', 'created']);
  assert.equal((await f.shortage(9612, [{ id: 1, part: 'bar' }])).status, 'created');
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
    ['장부 검토 필요', `${md} · 개인(Cho) · POS 매출 불일치\n시트 1,374,000₫ / APP 1,374,400₫ · 차액 -400₫`, '-400₫'],
    ['장부 검토 필요', `${md} · 매장 현금 · POS 매출 불일치\n시트 6,140,000₫ / APP 6,182,900₫ · 차액 -42,900₫`, '-42,900₫']]);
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
  const facts = { amount: { app: 1374400, sheet: 1374000 } };
  assert.deepEqual((await checks(db)).map(({ actor_name, ...c }) => { assert.ok(actor_name); return c; }), [
    { id: cho.id, revision: 1, type_code: LEDGER, dedupe_key: 'sheet:2:1', subject_id: '2', facts, actor: OWNER },
    { id: pos.id, revision: 1, type_code: POS, dedupe_key: 'receipt:9612:stock', subject_id: '9612', facts: null, actor: MASTER }]);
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
    const { v } = await one(db, 'select notification_private.manual_check_version(id,dedupe_key,body_ko,detail) v from notification_private.notifications where id=$1', [id]);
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
  assert.ok(changed && notificationCardText(changed, 'ko').detail.endsWith('차액 -74,400₫'));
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
  assert.match(notificationCardText(both2, 'ko').detail, /^\d\d\/\d\d · 시트 .+ \/ APP 매장 현금 · POS 매출 금액·계좌 불일치\n시트 6,000,000₫ \/ APP 6,182,900₫ · 차액 -182,900₫$/);
  assert.deepEqual(notificationDetailView(both2, 'ko').rows.slice(1, 3).map(r => r.key), ['accountSheet', 'accountApp']);
});

scenario('POS: every short item, unknown table, the table of the moment, leader without figures, bad detail never loses the event', {}, async f => {
  const { db } = f;
  const many = Array.from({ length: 5 }, (_, n) => ({ id: n + 1, part: n ? null : 'bar', name: `QA ${n + 1}`, unit: 'Chai', shortage: n + 0.5 }));
  await f.shortage(9612, many); await f.shortage(9613); await f.shortage(9614, null);
  const [blank, none, all] = await f.list(OWNER);
  assert.deepEqual([blank.detail, none.detail.table], [{ source: 'pos', table: null, items: null }, null]);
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
  assert.equal((await f.shortage(9612, many)).id, all.id);
  const state = await call(db, 'notification_occurrence_state_v2', POS, [{ key: 'receipt:9612:stock', since: null }], '{}', 30);
  assert.equal(Number(state.items[0].openId), all.id, 'the writer still sees the open occurrence');
  assert.equal((await call(db, 'notification_resolve_v1', all.id, POS, 'receipt:9612:stock', 'deduction_applied', { receiptId: 9612 })).status, 'resolved');
  const next = await f.shortage(9612, many);
  assert.equal(next.status, 'created'); assert.ok((await f.list(OWNER)).some(i => i.id === next.id && i.checkVersion));
});
