// BABA-NOTIFICATION-UI-REFINE-01-A-FIX-01: GET /api/notifications with the numbers of the days and with one day.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as types from '../lib/notifications/types.ts';
import { loadTs } from './helpers/sales-auth-harness.mjs';

test('the numbers as the DB gave them, left out with an older DB; one day by its date; the detail only where it is shown', async () => {
  let data; const calls = [];
  const json = (body, status = 200) => Response.json(body, { status });
  const { GET } = loadTs('app/api/notifications/route.ts', {
    '@/lib/bar/permissions': { canReactivateBarKeeping: () => false }, '@/lib/notifications/types': types,
    '@/lib/notifications/current-values': { readCurrentValues: async () => new Map(), readPaidTimes: async () => new Map() },
    '@/lib/notifications/server': { notificationJson: json, requireNotificationActor: async () => ({ actor: { id: 2, role: 'owner' } }),
      notificationRpc: { list: async (...args) => { calls.push(args); return { kind: 'ok', data: { status: 'ok', items: [{ id: 9 }], hasMore: false, nextBeforeId: null, ...data } }; } },
      rpcResponse: (outcome, map) => json({ ok: true, available: true, ...map(outcome.data) }), withKeepingCustomers: async items => items } });
  const get = async query => { const r = await GET(new Request(`http://qa/api/notifications${query}`)); return [r.status, await r.json()]; };
  const days = [{ date: '2026-12-31', open: 3, total: 5, severity: 'warning', latestAt: null, changedAt: null }];
  const review = { id: 8, typeCode: 'ledger.inventory_purchase_review', subjectType: 'ledger_sheet_review', bodyKo: '2026-12-31 · QA', detail: { source: 'sheet' } };
  const others = [{ ...review, id: 7, bodyKo: 'QA' }, { ...review, id: 6, subjectType: 'inventory_log' }, { ...review, id: 5, typeCode: 'inventory.pos_deduction_pending' }];
  data = { items: [review, ...others], ledgerDays: days };
  assert.deepEqual(await get('?filter=open'), [200, { ok: true, available: true, items: [review, ...others], hasMore: false, nextBeforeId: null, ledgerDays: days }], 'an open older page keeps what it had');
  const { detail, ...bare } = review; assert.ok(detail);
  assert.deepEqual((await get('?filter=open&days=1'))[1].items, [bare, ...others]);
  assert.deepEqual((await get('?filter=ledger_day:2026-12-31&before=90&days=1'))[1].items, [review, ...others], 'the day itself has everything');
  assert.deepEqual(calls.at(-1), [2, 'ledger_day:2026-12-31', 90]);
  data = { items: [review] };
  assert.deepEqual((await get('?filter=open&days=1'))[1].items, [review], 'an older DB: the loaded ones are all there is'); assert.equal('ledgerDays' in (await get('?filter=open'))[1], false);
  const asked = calls.length;
  for (const filter of ['ledger_day:2026-02-30', 'ledger_day:2026-12-31,2026-12-30', 'ledger_day:', 'ledger_days:2026-12-31', 'keeping_open']) assert.equal((await get(`?filter=${filter}`))[0], 400, filter);
  assert.equal(calls.length, asked);
});
