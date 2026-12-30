// BABA-NOTIFICATION-10B on real PostgreSQL with independent connections (throwaway local cluster): both
// migrations install, parallel publications of a sheet run create one notification, and a policy change
// during a publication is ordered with it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { startPushCluster } from './helpers/push-native-pg.mjs';
import { refineFixture } from './helpers/work-refine-fixture.mjs';
import { LEDGER_SOURCE_TABLES, RETIRE_PENDING_MIGRATION, SHEET_REVIEW_MIGRATION, SHEET_REVIEW_NET_MIGRATION, SHEET_REVIEW_SHARE_MIGRATION, agePolicySql } from './helpers/work-notification-fixture.mjs';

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
    await admin.query(SHEET_REVIEW_SHARE_MIGRATION);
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

    await t.test('one change of receiving account, three POS lines at once: each of its two movements is used once', async () => {
      await admin.query(`alter table ledger_transactions drop constraint ledger_transaction_recognition_policy;
        alter table ledger_transactions add constraint ledger_transaction_recognition_policy check (
          (type in ('income','expense','sales','expense_recognition')) = (recognition_month is not null and category_id is not null));`);
      const entry = (id, type, source, key, amount, accounts) => admin.query(`set session_replication_role = replica;
        insert into ledger_transactions(id,operation_id,type,occurred_at,business_date,amount,economic_effect_sign,status,source_type,source_key,created_by,confirmed_by,recognition_month,category_id) overriding system value
          values (${id},gen_random_uuid(),'${type}',now(),'${d}',${amount},1,'confirmed','${source}','${key}',1,1,${type === 'sales' ? `date_trunc('month','${d}'::date),1` : 'null,null'});
        ${Object.entries(accounts).map(([code, value]) => `insert into ledger_movements(transaction_id,fund_account_id,amount) select ${id},id,${value} from ledger_fund_accounts where code='${code}';`).join('')}
        set session_replication_role = origin;`);
      const lines = [['cash', 9901, 'store_cash', 900000, 409800], ['other', 9902, 'cho_personal_custody', 100000, 590200], ['other-two', 9903, 'cho_personal_custody', 200000, 690200]];
      const both = v => ({ sheet: v, app: v });
      const sales = (runId, minutes, items) => ({ ...run(runId, minutes, []), areas: ['sales'],
        steps: Object.fromEntries(['sheet', 'app', 'pos', 'postCheck'].map(s => [s, { status: 'ok', checkedAt: at(minutes), ref: `evidence-${s}`, count: 5 }])),
        items: items.map(([name, id, account, app, sheet, also]) => ({ sourceKey: `pos:${d}:${name}`, fingerprint: 'a'.repeat(32), businessDate: d, area: 'sales', confirmedAt: at(minutes), status: also ? 'matched' : 'mismatch',
          relation: { kind: 'ledger_transaction', id, ...(also ? { also } : {}) }, compared: { amount: { sheet, app: also ? sheet : app }, account: both(account), businessDate: both(d) } })) });
      for (const [name, id, account, app] of lines) await entry(id, 'sales', 'pos_sales_daily_payment', `pos:${d}:${name}`, app, { [account]: app });
      assert.deepEqual((await publish(admin, sales('parallel-lines', 19, lines))).results.map(x => x.status), ['created', 'created', 'created']);
      await entry(9904, 'transfer', 'manual', `sheet-entry:file:20261201:${d}:custody-cash-to-cho`, 490200, { store_cash: -490200, cho_personal_custody: 490200 });
      // Each connection reports its own line, and sends the same run again while another one is being decided.
      const results = await Promise.all(lines.map(async (line, i) => {
        for (let n = 0; n < 200; n++) {
          const result = await publish(connections[i], sales(`parallel-line-${i}`, 15, [[...line, [9904]]]));
          if (result.status !== 'busy') return result.results.map(x => [x.status, x.reason ?? null])[0];
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        return ['busy', null];
      }));
      assert.deepEqual(results[0], ['resolved', null]);
      assert.deepEqual(results.slice(1).sort(), [['resolved', null], ['unproven', 'entry_in_use']]);
      assert.deepEqual(await r(admin, "select sheet_account a,count(*)::int n from notification_private.ledger_sheet_review_cases where 9904 = any(entries) group by 1 order by 1"),
        [{ a: 'cho_personal_custody', n: 1 }, { a: 'store_cash', n: 1 }]);
      assert.equal(await open(), 4); // three from before, and the refused line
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
      assert.equal(await open(), 4);
    });
  } finally { await cluster.stop(); }
});
