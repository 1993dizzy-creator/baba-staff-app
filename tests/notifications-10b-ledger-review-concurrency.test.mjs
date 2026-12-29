// BABA-NOTIFICATION-10B on real PostgreSQL with independent connections (throwaway local cluster): both
// migrations install, parallel publications of a sheet run create one notification, and a policy change
// during a publication is ordered with it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { refineFixture } from './helpers/work-refine-fixture.mjs';
import { LEDGER_SOURCE_TABLES, RETIRE_PENDING_MIGRATION, SHEET_REVIEW_MIGRATION, SHEET_REVIEW_NET_MIGRATION, agePolicySql } from './helpers/work-notification-fixture.mjs';

const REVIEW = 'ledger.inventory_purchase_review';
const r = async (c, sql, args) => (await c.query(sql, args)).rows;
const publish = async (c, run) => (await r(c, 'select notification_private.ledger_sheet_review_publish($1::jsonb) r', [JSON.stringify(run)]))[0].r;

test('sheet runs on real PostgreSQL', { timeout: 120000 }, async t => {
  const cluster = await startPushCluster('sheet-review', { bare: true });
  const { admin } = cluster;
  try {
    await admin.query('create role postgres superuser');
    class Database { exec(sql) { return admin.query(sql); } query(sql, args) { return admin.query(sql, args); } }
    await refineFixture({ Database });
    await admin.query(RETIRE_PENDING_MIGRATION);
    await admin.query(LEDGER_SOURCE_TABLES);
    await admin.query(SHEET_REVIEW_MIGRATION);
    await admin.query(SHEET_REVIEW_NET_MIGRATION);
    await admin.query(`update notification_private.policies set enabled = true where type_code='${REVIEW}';
      ${agePolicySql(REVIEW, '20 days')}
      update notification_private.work_runtime set sheet_review_from = now() - interval '20 days';`);
    const [{ d }] = await r(admin, "select ((now() at time zone 'Asia/Ho_Chi_Minh') - interval '29 hours')::date::text d");
    const started = Date.now(), at = minutes => new Date(started - minutes * 60_000).toISOString();
    const run = (runId, minutes, keys) => ({ runId, businessDateFrom: d, businessDateTo: d, finishedAt: at(minutes),
      areas: ['purchase'], steps: Object.fromEntries(['sheet', 'app', 'postCheck'].map(s => [s, { status: 'ok', checkedAt: at(minutes), ref: `evidence-${s}`, count: 5 }])),
      items: keys.map(k => ({ sourceKey: `sheet2026:12:parallel-${k}`, fingerprint: 'a'.repeat(32), businessDate: d, status: 'mismatch', area: 'purchase', confirmedAt: at(minutes),
        sheetAccount: 'store_cash', compared: { amount: { sheet: 200, app: null } } })) });
    const open = async () => (await r(admin, "select count(*)::int n from notification_private.notifications where type_code=$1 and status='open'", [REVIEW]))[0].n;
    const connections = [];
    for (let i = 0; i < 4; i++) connections.push(await cluster.connect());
    // The application role is refused; the database owner publishes.
    await assert.rejects(publish(connections[0], run('parallel-role', 40, [])), /permission denied/);
    for (const c of connections) await c.query('reset role');

    await t.test('the same run from four connections at once: one decision', async () => {
      const same = run('parallel-same', 30, ['aa', 'bb']);
      const results = await Promise.all(connections.map(c => publish(c, same)));
      assert.equal(results.filter(x => x.status === 'ok').length, 1, JSON.stringify(results));
      assert.ok(results.every(x => ['ok', 'duplicate', 'busy'].includes(x.status)), JSON.stringify(results));
      assert.equal((await publish(admin, same)).status, 'duplicate');
      assert.equal(await open(), 2);
    });

    await t.test('an uncommitted publication: another run waits its turn (busy), then observes', async () => {
      const [a, b] = connections;
      await a.query('begin');
      assert.equal((await publish(a, run('parallel-a', 20, ['cc']))).status, 'ok');
      assert.equal((await publish(b, run('parallel-b', 10, ['cc']))).status, 'busy');
      await a.query('commit');
      assert.deepEqual((await publish(b, run('parallel-b', 10, ['cc']))).results.map(x => x.status), ['observed']);
      assert.equal(await open(), 3);
    });

    await t.test('a policy change in progress: busy, nothing half recorded; then the committed policy decides', async () => {
      const [a, b] = connections;
      await a.query('begin');
      await a.query('update notification_private.policies set enabled=false, revision=revision+1, updated_at=now() where type_code=$1', [REVIEW]);
      const next = run('parallel-policy', 5, ['dd']);
      assert.equal((await publish(b, next)).status, 'busy');
      assert.equal((await r(admin, "select count(*)::int n from notification_private.ledger_sheet_review_cases where source_key like '%dd'"))[0].n, 0);
      await a.query('commit');
      assert.deepEqual((await publish(b, next)).results.map(x => x.status), ['disabled']);
      assert.equal(await open(), 3);
    });
  } finally { await cluster.stop(); }
});
