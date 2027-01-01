// BABA-NOTIFICATION-UI-REFINE-01-A (20270101162014): days, evidence and balances of the ledger reviews with the real
// publisher, list, confirmation and badge functions in production order. Isolated PGlite, synthetic rows.
import assert from 'node:assert/strict';
import test from 'node:test';
import { dayState, ledgerDayKey, ledgerItemRows, ledgerSections, loadedDayCounts, ofLedgerDay } from '../lib/notifications/ledger-day.ts';
import { ledgerDayFixture } from './helpers/ledger-day-fixture.mjs';
import { LEDGER, MANAGER, MASTER, OWNER } from './helpers/manual-check-fixture.mjs';

/** The day as the screen asks for it: every page. */
const whole = async (f, actor = OWNER, day = f.d) => { const out = []; let before = null, page; do { page = await f.page(actor, `ledger_day:${day}`, before, 50); assert.equal(page.status, 'ok'); out.push(...page.items); before = page.nextBeforeId; } while (before); return { items: out, day: page.ledgerDays[0] }; };
const scenario = (name, options, body) => test(name, async () => { const f = await ledgerDayFixture(options); try { await body(f); } finally { await f.db.close(); } });
const ledger = items => items.filter(i => i.typeCode === LEDGER);
const ok = result => { assert.equal(result.status, 'ok', JSON.stringify(result)); return result.results.map(r => r.status); };
const reasons = result => { assert.equal(result.status, 'invalid_items', JSON.stringify(result)); return result.errors.map(e => e.reason); };
/** Everything of the events and their cases, without the two new columns. */
const state = f => f.one(`select (select jsonb_agg(to_jsonb(n) order by n.id) from notification_private.notifications n) n,(select jsonb_agg(to_jsonb(c)-'info'-'balances' order by c.id) from notification_private.ledger_sheet_review_cases c) c,
  (select jsonb_agg(to_jsonb(r) order by r.notification_id,r.user_id) from notification_private.recipients r) r,(select count(*)::int from notification_private.push_deliveries) p,
  (select md5(string_agg(t::text,'|' order by t.id)) from public.ledger_transactions t) t`);

scenario('installing changes no event, and a run without the new parts is decided exactly as before', { migrate: false }, async f => {
  const items = [f.missing('a', 'store_cash', 350000), f.missing('b', 'cho_personal_custody', 90000)];
  const first = f.run(300, items);
  assert.deepEqual(ok(await f.publish(first)), ['created', 'created']);
  const old = await f.page(OWNER); assert.equal('ledgerDays' in old, false);
  assert.equal((await f.check(OWNER, ledger(old.items)[0])).status, 'ok');
  const before = await state(f), badge = await f.badge(OWNER);
  // The current contract refuses the new key: the publisher may send it only after this migration.
  assert.deepEqual(reasons(await f.publish(f.run(290, [{ ...items[0], info: { description: 'QA' } }]))).length, 1);
  await f.apply();
  assert.deepEqual(await state(f), before);
  await assert.rejects(f.apply(), /already exists/); await f.db.exec('rollback');
  assert.equal((await f.publish(first)).status, 'duplicate');
  assert.deepEqual(ok(await f.publish(f.run(200, items))), ['observed', 'observed']);
  const mine = (await whole(f)).items;
  assert.equal(mine.length, 2); assert.equal(mine.filter(i => i.check).length, 1, 'the confirmation by hand still counts');
  assert.equal(await f.badge(OWNER), badge);
  assert.deepEqual(mine.map(i => ['info', 'balances', 'attempt', 'entries'].filter(k => k in i.detail)), [[], []], 'what was not stated is not there');
  assert.equal(before.p, (await state(f)).p);
});

const attempt = (f, minutes, result = 'failed', extra = {}) => ({ at: f.at(minutes), result, ref: 'evidence:attempt-1', ...extra });
scenario('evidence: kept beside the facts, replaced part by part, emptied by a new round; malformed or contradicting parts refuse the run', {}, async f => {
  const partner = await f.one('select id::int id,name from business_partners order by id limit 1');
  const info = { description: 'QA 얼음 구매', party: { kind: 'partner', id: partner.id }, source: 'sheet2026:tab:row-12', evidence: ['evidence:photo-1'],
    processing: { status: 'failed', reason: 'timeout', attempts: [attempt(f, 320, 'unknown'), attempt(f, 310)] } };
  const line = extra => [f.missing('a', 'store_cash', 350000, extra)];
  const bad = (change, base = info) => ({ info: { ...base, ...change } }), p = change => bad({ processing: { ...info.processing, ...change } });
  const before = await state(f);
  for (const [extra, reason] of [[{ info: {} }, 'info'], [{ info: [] }, 'info'], [bad({ other: 1 }), 'info'], [bad({ description: 'x'.repeat(201) }), 'info_description'], [bad({ description: 'a\nb' }), 'info_description'],
    [bad({ description: ' a' }), 'info_description'], [bad({ party: { kind: 'partner', id: 999999 } }), 'info_party'], [bad({ party: { kind: 'x', id: 1 } }), 'info_party'], [bad({ party: { kind: 'partner', id: partner.id, name: 'X' } }), 'info_party'],
    [bad({ source: 'x y' }), 'info_source'], [bad({ source: undefined }), 'info_source'], [bad({ description: 'QA 0900000000' }), 'info_description'], [bad({ evidence: [] }), 'info_evidence'], [bad({ evidence: 'evidence:photo-1' }), 'info_evidence'], [bad({ evidence: Array(6).fill('evidence:photo-1') }), 'info_evidence'],
    [p({ reason: 'sleepy' }), 'info_processing'], [p({ status: 'held' }), 'info_processing'], [p({ reason: 'other' }), 'info_processing'], [bad({ processing: null }), 'info_processing'],
    [p({ attempts: undefined }), 'info_attempts'], [p({ attempts: [] }), 'info_attempts'], [p({ attempts: [attempt(f, 310), attempt(f, 320)] }), 'info_attempts'], [p({ attempts: [attempt(f, 1)] }), 'info_attempts'],
    [p({ attempts: [attempt(f, 310, 'unknown')] }), 'info_attempts'], [p({ attempts: [{ at: f.at(310), result: 'failed' }] }), 'info_attempts'],
    [bad({ processing: { status: 'not_attempted', reason: 'evidence_missing', attempts: [attempt(f, 310)] } }), 'info_attempts']]) {
    assert.deepEqual(reasons(await f.publish(f.run(300, line(extra)))), [reason], JSON.stringify(extra));
  }
  assert.deepEqual(await state(f), before, 'nothing is written by a refused run');
  // The ledger has the entry of this request: it cannot be told as a failure.
  await f.db.exec(`set session_replication_role = replica; insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,amount,economic_effect_sign,status,source_type,source_key,created_by,confirmed_by,recognition_month,category_id) overriding system value
    values (9801,gen_random_uuid(),'expense',now(),'${f.d}',1000,1,'confirmed','manual','sheet-recon:qa:request-9801',1,1,date_trunc('month','${f.d}'::date),4); set session_replication_role = origin;`);
  assert.deepEqual(reasons(await f.publish(f.run(300, line(p({ attempts: [attempt(f, 310, 'failed', { requestId: 'sheet-recon:qa:request-9801' })] }))))), ['info_attempt_succeeded']);

  assert.deepEqual(ok(await f.publish(f.run(300, line({ info })))), ['created']);
  const read = async () => (await whole(f)).items[0];
  let item = await read();
  assert.deepEqual(item.detail.info, { ...info, party: { ...info.party, name: partner.name, basis: 'reported' }, processing: { ...info.processing, at: item.detail.info.processing.at } });
  assert.ok(ledger((await f.page(OWNER)).items).every(i => i.detail.facts && !['info', 'balances', 'entries', 'attempt'].some(k => k in i.detail)), 'a list does not carry it');
  assert.doesNotMatch(JSON.stringify([item.bodyKo, item.detail.facts]), /얼음|timeout/);
  const rows = Object.fromEntries(ledgerItemRows(item, 'ko').rows.map(r => [r.key, r.value]));
  assert.match(rows.processing, /^자동 처리 실패 \(/); assert.equal(rows.reason, '응답 시간 초과');
  assert.equal(rows.partyReported, partner.name); assert.equal('party' in rows, false, 'not called the party of the ledger');
  assert.match(rows.issue, /미반영/); assert.equal(rows.attempts.split('\n').length, 2); assert.equal(rows.records, '시트 기록 있음 / APP 기록 미확인');
  // Confirmed by hand; later evidence on the same difference does not undo it, and pushes nothing.
  assert.equal((await f.check(MASTER, item)).status, 'ok');
  const pushes = (await state(f)).p;
  assert.deepEqual(ok(await f.publish(f.run(200, line({ info: { processing: { status: 'held', reason: 'approval_required' } } })))), ['observed']);
  assert.equal((await f.page(OWNER)).items.filter(i => i.typeCode === LEDGER).length, 0);
  item = await read();
  assert.ok(item.check); assert.equal(item.detail.info.description, 'QA 얼음 구매'); assert.deepEqual([item.detail.info.processing.status, 'attempts' in item.detail.info.processing, item.detail.info.previous.status], ['held', false, 'failed']);
  assert.match(Object.fromEntries(ledgerItemRows(item, 'ko').rows.map(r => [r.key, r.value])).previous, /^자동 처리 실패/);
  assert.equal((await state(f)).p, pushes);
  // Resolved, then a new round of the same line: nothing of the earlier round remains.
  await f.db.exec(`update notification_private.ledger_sheet_review_cases set active=false,cleared_at=now()-interval '3 hours';
    update notification_private.notifications set status='resolved',resolved_at=now(),resolution_reason='qa' where type_code='${LEDGER}'`);
  const again = ok(await f.publish(f.run(100, line({ attempt: { at: f.at(110), ref: 'evidence:again-1' }, compared: { amount: { sheet: 350000, app: null }, posting: { app: 'failed' } } }))));
  assert.deepEqual(again, ['created']);
  item = await read(); assert.equal('info' in item.detail, false); assert.equal(item.detail.attempt.ref, 'evidence:again-1');
  // The stated processing must agree with the compared posting.
  assert.deepEqual(reasons(await f.publish(f.run(90, line({ attempt: { at: f.at(95), ref: 'evidence:again-1' }, compared: { amount: { sheet: 350000, app: null }, posting: { app: 'failed' } }, info: { processing: { status: 'held', reason: 'policy_hold' } } })))), ['info_processing']);
});

scenario('balances: the whole difference, its explained and unexplained part as of the check; no split that was not proven', {}, async f => {
  const app = await f.balance('store_cash');
  const items = [f.missing('a', 'store_cash', 350000), f.missing('b', 'store_cash', 50000), f.missing('c', 'cho_personal_custody', 90000)];
  ok(await f.publish(f.run(300, items, { accounts: [{ code: 'store_cash', sheet: app - 400000 - 7000, app, explained: -400000, balancedThrough: f.prev }] })));
  const day = async () => (await whole(f)).items;
  let view = ledgerSections(await day(), 'ko'), cash = view.find(s => s.key === 'account:store_cash|store_cash');
  assert.equal(cash.items.length, 3); assert.equal(view.flatMap(s => s.items).length, 4, 'each in one account');
  assert.deepEqual([cash.balance.total, cash.balance.explained, cash.balance.residual], [-407000, -400000, -7000]);
  assert.equal(cash.balance.total, cash.balance.explained + cash.balance.residual);
  assert.equal(view.find(s => s !== cash).balance, null, 'an account that was not compared has no amounts');
  // The same numbers from an event older than the stored balances: its text and facts.
  const own = (await day()).find(i => i.detail.kind === 'account'), { balances, ...older } = own.detail; assert.ok(balances);
  const alone = ledgerSections([{ ...own, detail: older }], 'ko')[0].balance;
  assert.deepEqual([alone.sheet, alone.app, alone.total, alone.explained, alone.residual], [cash.balance.sheet, app, -407000, -400000, -7000]);
  // The stated APP balance is not the ledger's: no split is claimed.
  ok(await f.publish(f.run(200, items, { accounts: [{ code: 'store_cash', sheet: app - 400000, app: app + 1, explained: -400000 }] })));
  cash = ledgerSections(await day(), 'ko').find(s => s.key === 'account:store_cash|store_cash');
  assert.deepEqual([cash.balance.app, cash.balance.explained, cash.balance.residual, cash.balance.reason], [app, null, null, 'app_balance']);
});

scenario('the exact numbers of a day on every page, tab and viewer; the day itself page by page, 300 and more; confirmations stay with the single one', {}, async f => {
  const items = Array.from({ length: 12 }, (_, n) => f.missing(`line-${n}x`, n % 2 ? 'store_cash' : 'cho_personal_custody', 10000 * (n + 1)));
  ok(await f.publish(f.run(300, items)));
  const all = ledger((await f.page(OWNER, 'all')).items).map(i => i.id).sort((a, b) => a - b); assert.equal(all.length, 12);
  const numbers = page => page.ledgerDays.map(d => [d.date, d.open, d.total]);
  let page = await f.page(OWNER, 'open', null, 5);
  assert.deepEqual([page.items.length, page.hasMore, numbers(page)], [5, true, [[f.d, 12, 12]]]);
  assert.equal(await f.badge(OWNER), (await f.page(OWNER)).items.length, 'the badge counts notifications, not days');
  const { items: full } = await whole(f); assert.deepEqual(full.map(i => i.id), all.toReversed());
  // A confirmation with the version of the day; the numbers say so at once, in every tab.
  const done = await f.check(OWNER, full[7]); assert.equal(done.status, 'ok');
  for (const filter of ['all', 'open', 'resolved']) { page = await f.page(OWNER, filter, null, 5); assert.deepEqual(numbers(page), [[f.d, 11, 12]], filter); }
  assert.equal(Date.parse(page.ledgerDays[0].changedAt), Date.parse(done.check.at)); assert.equal(ledger(page.items).length, 1);
  await f.db.exec(`update notification_private.notifications set status='resolved',resolved_at=now(),resolution_reason='qa' where id=${all[1]}`);
  await f.db.exec(`update notification_private.notifications set severity='urgent' where id=${all[2]}`);
  page = await f.page(MASTER, 'resolved'); assert.deepEqual([numbers(page), page.ledgerDays[0].severity], [[[f.d, 10, 12]], 'urgent']);
  assert.equal((await whole(f)).items.filter(i => i.status === 'open').length, 10, 'the day shows the same');
  // Who cannot see them gets neither notifications nor numbers, asked either way.
  const other = await f.page(MANAGER, 'all'); assert.deepEqual([ledger(other.items).length, other.ledgerDays], [0, []]);
  const none = await f.page(MANAGER, `ledger_day:${f.d}`); assert.deepEqual([none.status, none.items, none.ledgerDays], ['ok', [], []]);
  // Another day stays apart; one without a day is in no number.
  await f.db.exec(`update notification_private.notifications set body_ko='2026-01-02 · '||substr(body_ko,14) where id=${all[0]}`);
  page = await f.page(OWNER, 'all', null, 50); assert.deepEqual(numbers(page), [[f.d, 9, 11], ['2026-01-02', 1, 1]].sort((a, b) => b[0].localeCompare(a[0])));
  assert.deepEqual((await whole(f, OWNER, '2026-01-02')).items.map(i => i.id), [all[0]]);
  assert.equal(ledgerDayKey({ ...page.items[0], bodyKo: 'x' }), `id:${page.items[0].id}`, 'without a day it stands alone');
  for (const filter of ['ledger_day:x', 'ledger_day:2026-12-31,2026-12-30', `ledger_day:${f.d}\n`, 'ledger_days:2026-12-31']) assert.equal((await f.page(OWNER, filter)).status, 'invalid_input', filter);
  // More than 300 of one day, on pages between other days: exact numbers and nothing out of reach.
  await f.db.exec(`with n as (insert into notification_private.notifications(type_code,domain,dedupe_key,severity,title_ko,title_vi,body_ko,body_vi,subject_type,subject_id,href,policy_revision)
      select type_code,domain,'qa:'||g,severity,title_ko,title_vi,case when g%4=0 then '2026-01-02'||substr(body_ko,11) else body_ko end,body_vi,subject_type,(900000+g)::text,href,policy_revision from notification_private.notifications,generate_series(1,480) g where id=${all[5]} order by g returning id)
    insert into notification_private.recipients(notification_id,user_id) select id,${OWNER} from n`);
  page = await f.page(OWNER, 'open'); assert.deepEqual([page.items.length, numbers(page).find(d => d[0] === f.d), numbers(page).find(d => d[0] === '2026-01-02')], [30, [f.d, 369, 371], ['2026-01-02', 121, 121]]);
  const big = await whole(f); assert.deepEqual([big.items.length, new Set(big.items.map(i => i.id)).size, big.day.total], [371, 371, 371]);
  // The old DB: only what is loaded is claimed.
  assert.deepEqual(loadedDayCounts(f.d, ofLedgerDay(big.items, f.d), { filter: 'open', more: true }), { open: 369, total: null, atLeast: true });
  const resolvedOnly = loadedDayCounts(f.d, big.items.filter(i => i.status !== 'open'), { filter: 'resolved', more: false });
  assert.deepEqual([resolvedOnly, dayState(resolvedOnly)], [{ open: 0, total: null, atLeast: true }, 'unknown'], 'never resolved as a whole');
});

scenario('whose party: by id against the relation or the sourceKey, never by name; without one it stays a report', {}, async f => {
  await f.db.exec(`set session_replication_role = replica; insert into business_partners(id,name) values (77,'Won Mart'); insert into business_partners(id,name) values (78,'QA Chưa liên kết');
    insert into inventory_logs(id,item_id,item_name,category,unit,change_quantity,business_date,source,reason,purchase_supplier_partner_id) values (7701,1,'QA','Drinks','can',1,'${f.d}','quick_save','purchase',78);
    update ledger_transactions set party_id=10 where id=9201; set session_replication_role = origin;`);
  const basis = async (party, relation, key = 'sheet2026:tab20261201:x') => (await f.one('select notification_private.ledger_sheet_review_party_basis($1::jsonb,$2::jsonb,$3) b', [JSON.stringify(party), relation && JSON.stringify(relation), key])).b;
  const P = id => ({ kind: 'partner', id }), L = id => ({ kind: 'ledger_party', id }), tx = { kind: 'ledger_transaction', id: 1 };
  assert.deepEqual([await basis(P(10), tx), await basis(L(10), tx), await basis(P(77), tx), await basis(L(11), tx)], ['app', 'app', 'conflict', 'conflict'], 'the same name is not the same party');
  assert.deepEqual([await basis(P(10), { kind: 'payable', id: 1 }), await basis(P(77), { kind: 'payable', id: 1 }), await basis(P(10), { kind: 'partner', id: 10 }), await basis(P(78), { kind: 'inventory_log', id: 7701 }), await basis(P(10), { kind: 'inventory_log', id: 7701 })], ['app', 'conflict', 'app', 'app', 'conflict']);
  assert.deepEqual([await basis(P(10), null, 'payable:1'), await basis(P(77), null, 'ledger-transaction:1'), await basis(P(10), null, 'inventory-log:7701')], ['app', 'conflict', 'conflict'], 'a sourceKey that names an object');
  assert.deepEqual([await basis(P(77), null), await basis(P(77), { kind: 'ledger_transaction', id: 9202 }), await basis(P(77), null, 'ledger-candidate:1')], ['reported', 'reported', 'reported']);
  // Through the publisher.
  const sale = info => ({ sourceKey: 'sheet2026:tab20261201:sale-cash', fingerprint: 'a'.repeat(32), area: 'sales', businessDate: f.d, status: 'mismatch', relation: { kind: 'ledger_transaction', id: 9201 },
    compared: { amount: { sheet: 6140000, app: 6182900 }, account: { sheet: 'store_cash', app: 'store_cash' }, businessDate: { sheet: f.d, app: f.d } }, info: { source: 'sheet2026:tab:line-9', ...info } });
  assert.deepEqual(reasons(await f.publish(f.run(300, [sale({ party: P(77) })]))), ['info_party']);
  ok(await f.publish(f.run(290, [sale({ party: P(10) })])));
  const [item] = (await whole(f)).items, rows = Object.fromEntries(ledgerItemRows(item, 'ko').rows.map(r => [r.key, r.value]));
  assert.deepEqual([item.detail.info.party.basis, rows.party, 'partyReported' in rows], ['app', 'Won Mart', false]);
});

scenario('what is kept belongs to one version of one line; a contradiction is left out and never stops the run', {}, async f => {
  const source = 'sheet2026:tab:line-1', text = { description: 'QA 얼음', party: { kind: 'partner', id: 10 }, source }, late = { steps: { postCheck: undefined } };
  const posting = (app, minutes, extra = {}) => ({ compared: { amount: { sheet: 350000, app: null }, posting: { app } }, attempt: { at: f.at(minutes), ref: 'workflow:run-1' }, ...extra });
  const only = (app, minutes, extra = {}) => ({ ...posting(app, minutes, extra), compared: { posting: { app } } });
  const send = async (minutes, extra, options) => { const r = await f.publish(f.run(minutes, [f.missing('a', 'store_cash', 350000, extra)], options)); assert.equal(r.status, 'ok', JSON.stringify(r)); return [r.results[0].status, r.results[0].infoIgnored ?? null]; };
  const info = async () => (await f.one("select info from notification_private.ledger_sheet_review_cases where source_key like '%:a'")).info, core = () => f.one("select to_jsonb(c)-'info'-'balances' c from notification_private.ledger_sheet_review_cases c where source_key like '%:a'");
  const proc = (status, reason, minutes, extra = {}) => ({ processing: { status, reason, ...(minutes ? { attempts: [{ at: f.at(minutes), result: status, ref: 'workflow:run-1', ...extra }] } : {}) } });
  assert.deepEqual(await send(300, { info: text }), ['created', null]);
  // Incomplete: another transaction's text, party or source never replaces what a complete run established.
  const other = { description: 'QA 다른 거래', party: { kind: 'partner', id: 11 }, source: 'sheet2026:tab:line-2', evidence: ['evidence:other-1'] };
  let [status, ignored] = await send(290, only('failed', 295, { info: { ...other, ...proc('failed', 'timeout', 295) } }), late);
  assert.deepEqual([status, ignored.sort()], ['observed', ['description', 'evidence', 'party', 'source']]);
  let now = await info(); assert.deepEqual([now.description, now.party.id, now.source, now.evidence, now.processing.status], ['QA 얼음', 10, source, undefined, 'failed']);
  [status, ignored] = await send(285, only('failed', 288, { fingerprint: 'b'.repeat(32), info: proc('failed', 'auth', 288) }), late);
  assert.deepEqual([status, ignored], ['observed', ['processing']], 'another version of the line'); now = await info();
  assert.deepEqual([now.processing, now.previous.reason], [undefined, 'timeout'], 'the posting moved on: the old reason is not its reason');
  // A new case from an incomplete run has no text either.
  const fresh = await f.publish(f.run(280, [f.missing('b', 'store_cash', 1000, only('failed', 283, { info: { ...other, ...proc('failed', 'timeout', 283) } }))], late));
  assert.deepEqual(fresh.results[0].infoIgnored.sort(), ['description', 'evidence', 'party', 'source']);
  // Against the posting and the attempt the case already has, although the item does not repeat them.
  for (const [wrong, why] of [[proc('not_attempted', 'evidence_missing'), 'it was tried'], [proc('unknown', 'no_response', 270), 'the posting is failed'], [proc('failed', 'auth', 292), 'an attempt before the known one'], [proc('failed', 'auth', 288, { ref: 'workflow:run-9' }), 'another attempt at the same time']]) {
    const was = await core(); const at = 260 - (send.n = (send.n ?? 0) + 5);
    assert.deepEqual(await send(at, { info: wrong }), ['observed', ['processing']], why); assert.equal((await info()).processing, undefined, why);
    for (const key of ['compared', 'attempt', 'active', 'generation', 'relation', 'entries']) assert.deepEqual((await core()).c[key], was.c[key], key);
  }
  // Later states: each with the earlier one apart.
  assert.deepEqual(await send(230, { info: proc('failed', 'auth', 288) }), ['observed', null]);
  assert.deepEqual(await send(220, { info: proc('held', 'approval_required') }), ['observed', null]); now = await info();
  assert.deepEqual([now.processing.status, now.previous.status, now.previous.reason, 'previous' in now.previous], ['held', 'failed', 'auth', false]);
  assert.deepEqual(await send(210, posting('unknown', 215, { info: proc('unknown', 'no_response', 215) })), ['observed', null]); now = await info();
  assert.deepEqual([now.processing.status, now.previous.status], ['unknown', 'held']);
  // Within one item the contradiction is the publisher's own: refused as malformed.
  assert.deepEqual(reasons(await f.publish(f.run(205, [f.missing('a', 'store_cash', 350000, posting('unknown', 207, { info: proc('unknown', 'no_response', 208) }))]))), ['info_attempts']);
  // The sheet line was corrected: nothing of the former version remains, the decision goes on as before.
  assert.deepEqual(await send(200, { fingerprint: 'c'.repeat(32), compared: { amount: { sheet: 360000, app: null } }, change: { kind: 'sheet', ref: 'evidence:change-1', changedAt: f.at(202) } }), ['observed', null]);
  assert.equal(await info(), null);
  // Held by identity (a sheet change nobody proved): nothing is taken over.
  assert.deepEqual(await send(190, { fingerprint: 'd'.repeat(32), compared: { amount: { sheet: 370000, app: null } }, info: text }), ['held', null]); assert.equal(await info(), null);
});
