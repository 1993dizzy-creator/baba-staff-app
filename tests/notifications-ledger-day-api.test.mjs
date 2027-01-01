// BABA-NOTIFICATION-UI-REFINE-01-A: GET /api/notifications hands the rest of a day through, and only that.
import assert from 'node:assert/strict';
import test from 'node:test';
import * as types from '../lib/notifications/types.ts';
import { loadTs } from './helpers/sales-auth-harness.mjs';

test('related is passed on as the DB gave it, left out with an older DB, and its filter is not accepted from outside', async () => {
  let data; const calls = [];
  const json = (body, status = 200) => Response.json(body, { status });
  const { GET } = loadTs('app/api/notifications/route.ts', {
    '@/lib/bar/permissions': { canReactivateBarKeeping: () => false }, '@/lib/notifications/types': types,
    '@/lib/notifications/current-values': { readCurrentValues: async () => new Map(), readPaidTimes: async () => new Map() },
    '@/lib/notifications/server': { notificationJson: json, requireNotificationActor: async () => ({ actor: { id: 2, role: 'owner' } }),
      notificationRpc: { list: async (...args) => { calls.push(args); return { kind: 'ok', data: { status: 'ok', items: [{ id: 9 }], hasMore: false, nextBeforeId: null, ...data } }; } },
      rpcResponse: (outcome, map) => json({ ok: true, available: true, ...map(outcome.data) }), withKeepingCustomers: async items => items } });
  const get = async query => { const r = await GET(new Request(`http://qa/api/notifications${query}`)); return [r.status, await r.json()]; };
  data = { related: [{ id: 8 }], relatedComplete: true };
  assert.deepEqual(await get('?filter=open'), [200, { ok: true, available: true, items: [{ id: 9 }], hasMore: false, nextBeforeId: null, related: [{ id: 8 }], relatedComplete: true }]);
  data = {};
  assert.deepEqual(Object.keys((await get('?filter=open'))[1]), ['ok', 'available', 'items', 'hasMore', 'nextBeforeId']);
  assert.equal((await get('?filter=ledger_days:2026-12-31'))[0], 400); assert.equal(calls.length, 2);
});
