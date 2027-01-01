// BABA-NOTIFICATION-UI-REFINE-01-A (20270101162014): days, evidence and balances of the ledger reviews with the real
// publisher, list, confirmation and badge functions in production order. Isolated PGlite, synthetic rows.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ledgerDayCounts, ledgerDayKey, ledgerDays, ledgerItemRows, ledgerSections } from '../lib/notifications/ledger-day.ts';
import { ledgerDayFixture } from './helpers/ledger-day-fixture.mjs';
import { LEDGER, MANAGER, MASTER, OWNER } from './helpers/manual-check-fixture.mjs';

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
  const old = await f.page(OWNER); assert.equal('related' in old, false);
  assert.equal((await f.check(OWNER, ledger(old.items)[0])).status, 'ok');
  const before = await state(f), badge = await f.badge(OWNER);
  // The current contract refuses the new key: the publisher may send it only after this migration.
  assert.deepEqual(reasons(await f.publish(f.run(290, [{ ...items[0], info: { description: 'QA' } }]))).length, 1);
  await f.apply();
  assert.deepEqual(await state(f), before);
  await assert.rejects(f.apply(), /already exists/); await f.db.exec('rollback');
  assert.equal((await f.publish(first)).status, 'duplicate');
  assert.deepEqual(ok(await f.publish(f.run(200, items))), ['observed', 'observed']);
  const after = await f.page(OWNER, 'all'), mine = ledger(after.items);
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
    [bad({ source: 'x y' }), 'info_source'], [bad({ evidence: [] }), 'info_evidence'], [bad({ evidence: 'evidence:photo-1' }), 'info_evidence'], [bad({ evidence: Array(6).fill('evidence:photo-1') }), 'info_evidence'],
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
  const read = async () => ledger((await f.page(OWNER)).items)[0];
  let item = await read();
  assert.deepEqual(item.detail.info, { ...info, party: { ...info.party, name: item.detail.info.party.name }, processing: { ...info.processing, at: item.detail.info.processing.at } });
  assert.ok(item.detail.info.party.name);
  assert.doesNotMatch(JSON.stringify([item.bodyKo, item.detail.facts]), /얼음|timeout/);
  const rows = Object.fromEntries(ledgerItemRows(item, 'ko').rows.map(r => [r.key, r.value]));
  assert.match(rows.processing, /^자동 처리 실패 \(/); assert.equal(rows.reason, '응답 시간 초과');
  assert.match(rows.issue, /미반영/); assert.equal(rows.attempts.split('\n').length, 2); assert.equal(rows.records, '시트 기록 있음 / APP 기록 미확인');
  // Confirmed by hand; later evidence on the same difference does not undo it, and pushes nothing.
  assert.equal((await f.check(MASTER, item)).status, 'ok');
  const pushes = (await state(f)).p;
  assert.deepEqual(ok(await f.publish(f.run(200, line({ info: { processing: { status: 'held', reason: 'approval_required' } } })))), ['observed']);
  assert.equal((await f.page(OWNER)).items.filter(i => i.typeCode === LEDGER).length, 0);
  [item] = ledger((await f.page(OWNER, 'all')).items);
  assert.ok(item.check); assert.equal(item.detail.info.description, 'QA 얼음 구매'); assert.deepEqual([item.detail.info.processing.status, 'attempts' in item.detail.info.processing], ['held', false]);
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
  const day = async () => [...ledgerDays(ledger((await f.page(OWNER)).items), []).values()][0];
  let view = ledgerSections(await day(), 'ko'), cash = view.find(s => s.key === 'account:store_cash|store_cash');
  assert.equal(cash.items.length, 3); assert.equal(view.flatMap(s => s.items).length, 4, 'each in one account');
  assert.deepEqual([cash.balance.total, cash.balance.explained, cash.balance.residual], [-407000, -400000, -7000]);
  assert.equal(cash.balance.total, cash.balance.explained + cash.balance.residual);
  assert.equal(view.find(s => s !== cash).balance, null, 'an account that was not compared has no amounts');
  // The same numbers from an event older than the stored balances: its text and facts.
  const own = (await day()).items.find(i => i.detail.kind === 'account'), { balances, ...older } = own.detail; assert.ok(balances);
  const alone = ledgerSections({ key: f.d, date: f.d, items: [{ ...own, detail: older }] }, 'ko')[0].balance;
  assert.deepEqual([alone.sheet, alone.app, alone.total, alone.explained, alone.residual], [cash.balance.sheet, app, -407000, -400000, -7000]);
  // The stated APP balance is not the ledger's: no split is claimed.
  ok(await f.publish(f.run(200, items, { accounts: [{ code: 'store_cash', sheet: app - 400000, app: app + 1, explained: -400000 }] })));
  cash = ledgerSections(await day(), 'ko').find(s => s.key === 'account:store_cash|store_cash');
  assert.deepEqual([cash.balance.app, cash.balance.explained, cash.balance.residual, cash.balance.reason], [app, null, null, 'app_balance']);
});

scenario('the whole day on every page, tab and for every viewer; confirmations stay with the single notification', {}, async f => {
  const items = Array.from({ length: 12 }, (_, n) => f.missing(`line-${n}x`, n % 2 ? 'store_cash' : 'cho_personal_custody', 10000 * (n + 1)));
  ok(await f.publish(f.run(300, items)));
  const all = ledger((await f.page(OWNER, 'all')).items).map(i => i.id).sort((a, b) => a - b); assert.equal(all.length, 12);
  let page = await f.page(OWNER, 'open', null, 5);
  assert.deepEqual([page.items.length, page.hasMore, page.relatedComplete], [5, true, true]);
  assert.deepEqual([...page.items, ...page.related].map(i => i.id).sort((a, b) => a - b), all);
  assert.equal(await f.badge(OWNER), (await f.page(OWNER)).items.length, 'the badge counts notifications, not days');
  assert.equal((await f.check(OWNER, page.related[0])).status, 'ok', 'a related one is complete: it can be confirmed');
  page = await f.page(OWNER, 'open', null, 5);
  let day = [...ledgerDays(page.items, page.related).values()][0];
  assert.deepEqual(ledgerDayCounts(day, { filter: 'open', complete: page.relatedComplete, more: page.hasMore }), { open: 11, total: 12, atLeast: false });
  const resolved = await f.page(OWNER, 'resolved'); assert.deepEqual([ledger(resolved.items).length, resolved.related.length], [1, 11]);
  const other = await f.page(MANAGER, 'all'); assert.deepEqual([ledger(other.items).length, other.related], [0, []], 'nothing for a role that cannot see them');
  // Another day stays apart.
  await f.db.exec(`update notification_private.notifications set body_ko='2026-01-02 · '||substr(body_ko,14) where id=${all[0]}`);
  page = await f.page(OWNER, 'all', null, 50); assert.equal(page.related.length, 0);
  assert.deepEqual([...ledgerDays(page.items, []).values()].map(d => d.items.length).sort((a, b) => a - b), [1, 11]);
  assert.equal(ledgerDayKey({ ...page.items[0], bodyKo: 'x' }), `id:${page.items[0].id}`, 'without a day it stands alone');
  assert.equal((await f.page(OWNER, 'ledger_days:x')).status, 'invalid_input');
  // More than can be listed is said.
  await f.db.exec(`with n as (insert into notification_private.notifications(type_code,domain,dedupe_key,severity,title_ko,title_vi,body_ko,body_vi,subject_type,subject_id,href,policy_revision)
      select type_code,domain,'qa:'||g,severity,title_ko,title_vi,body_ko,body_vi,subject_type,(900000+g)::text,href,policy_revision from notification_private.notifications,generate_series(1,340) g where id=${all[5]} returning id)
    insert into notification_private.recipients(notification_id,user_id) select id,${OWNER} from n`);
  page = await f.page(OWNER, 'open'); assert.deepEqual([page.items.length, page.related.length, page.relatedComplete], [30, 270, false], '300 of the day at most, those of the page included');
});
