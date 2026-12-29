import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { definition, item, rows, save, writerFixture } from './helpers/inventory-writer-integration-fixture.mjs';
import { rpc, startPushCluster } from './helpers/push-native-pg.mjs';

const read = name => readFileSync(`supabase/migrations/${name}.sql`, 'utf8');
const updateSignature = 'public.business_partner_update_v4(bigint,text,text,text,text,text,integer,bigint,bigint,text,text,text,boolean,bigint,bigint,integer[])';

async function installPartners(db) {
  await db.exec(`
    alter table ledger_parties add column if not exists default_payment_term_days integer,
      add column if not exists updated_at timestamptz;
    create table if not exists ledger_fund_accounts(id bigint primary key, is_active boolean, is_business_fund boolean, type text);
    alter table ledger_fund_accounts add column if not exists is_business_fund boolean;
    create table business_partner_subtypes(id bigint primary key, partner_type text, is_active boolean);
  `);
  const master = read('202608220001_create_business_partner_master');
  await db.exec(master.slice(0, master.indexOf('revoke all on table')));
  await db.exec(`
    alter table business_partners drop constraint business_partners_payment_term_policy,
      add constraint business_partners_settlement_policy check (true),
      add column settlement_mode text, add column settlement_rule text,
      add column default_fund_account_id bigint references ledger_fund_accounts(id),
      add column partner_subtype_id bigint references business_partner_subtypes(id);
    alter table inventory add foreign key(supplier_partner_id) references business_partners(id);
    alter table inventory_logs add column purchase_supplier_partner_id bigint references business_partners(id);
  `);
  const schedule = read('20261103095812_support_partner_settlement_schedule');
  await db.exec(schedule.slice(schedule.indexOf('alter table'), schedule.indexOf('drop function')));
  const bridge = read('20260824152518_auto_link_business_partners_to_ledger');
  await db.exec(definition(bridge, 'public.business_partner_ensure_ledger_party_v1'));
  await db.exec(definition(bridge, 'public.business_partner_sync_ledger_party_trigger_v1'));
  await db.exec(bridge.slice(bridge.indexOf('create trigger business_partner_sync_ledger_party_trg'), bridge.indexOf('-- Existing Business Partners')));
  await db.exec(definition(read('20261105160000_business_partner_name_key_unique'), 'public.business_partner_name_key'));
  await db.exec(`create unique index business_partners_name_key_unique
    on business_partners(public.business_partner_name_key(name))`);
  await db.exec(definition(read('202608230004_fix_business_partner_fund_account_eligibility'), 'public.business_partner_fund_account_is_eligible_v1'));
  await db.exec(definition(read('202608240002_add_business_partner_subtypes'), 'public.business_partner_subtype_is_eligible_v1'));
  await db.exec(definition(schedule, 'public.business_partner_update_v4'));
  await db.exec(schedule.slice(schedule.indexOf('alter function public.business_partner_update_v4'), schedule.indexOf('grant execute on function public.business_partner_update_v4')));
  await db.exec(`grant execute on function ${updateSignature} to service_role;
    insert into business_partners(id,name,payment_mode) values (7001,'Supplier A','immediate'),(7002,'Supplier B','immediate');
    update business_partners set payment_mode='postpaid',settlement_mode='scheduled',
      settlement_rule='weekly',settlement_days=array[3] where id=7001;
    update inventory set supplier_partner_id=7001 where id=1;`);
}

const edit = (db, { name = 'Supplier A', memo = 'fixture', days = [3], actor = 1, fund = null } = {}) =>
  rpc(db, 'business_partner_update_v4',
    [7001, name, 'other', 'postpaid', 'scheduled', 'weekly', null, fund, null, null, null, memo, true, null, actor, days]);

async function lockWait(db, client, blocker) {
  for (let i = 0; i < 35; i++) {
    const [row] = await rows(db, 'select wait_event, pg_blocking_pids(pid) blockers from pg_stat_activity where pid=$1', [client.processID]);
    if (row?.blockers.includes(blocker.processID)) return row.wait_event;
    await delay(5);
  }
  assert.fail('Expected database lock wait');
}

function percentiles(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = p => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(2));
  return { n: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95) };
}

test('partner metadata edits do not block inventory FK checks under the real global writer fence', async () => {
  const cluster = await startPushCluster('inventory-partner-fk', { bare: true });
  const db = cluster.admin;
  db.exec = sql => db.query(sql);
  try {
    await db.exec('create role postgres superuser nologin; set role postgres');
    await writerFixture(db);
    await installPartners(db);
    const partner = await cluster.connect('service_role');
    const writer = await cluster.connect(null);
    const other = await cluster.connect(null);
    const catalog = () => rows(db, `select oid,proowner,proacl::text,proconfig,proargtypes::text,proargdefaults::text,prosecdef
      from pg_proc where oid='${updateSignature}'::regprocedure`);

    const compare = async compatible => {
      const mainTimes = [], otherTimes = [];
      for (let trial = 0; trial < 15; trial++) {
        const first = await item(db, 1);
        const second = await item(db, 2);
        await partner.query('begin');
        assert.equal((await edit(partner, { memo: trial % 2 ? 'First memo' : 'Second memo' })).status, 'updated');
        const start = performance.now();
        const release = delay(120).then(() => partner.query('commit'));
        const main = save(writer, Number(first.quantity) + 1, { id: 1, expected: first })
          .then(r => { mainTimes.push(performance.now() - start); return r; });
        if (!compatible) await lockWait(db, writer, partner);
        const otherStart = performance.now();
        const independent = save(other, Number(second.quantity) + 1, { id: 2, expected: second })
          .then(r => { otherTimes.push(performance.now() - otherStart); return r; });
        if (!compatible) assert.equal(await lockWait(db, other, writer), 'advisory');
        const [saved, savedOther] = await Promise.all([main, independent]);
        assert.equal(saved.status, 'ok');
        assert.equal(savedOther.status, 'ok');
        if (compatible) assert.equal((await rows(db, 'select state from pg_stat_activity where pid=$1', [partner.processID]))[0].state, 'idle in transaction');
        await release;
      }
      return { sameSupplier: percentiles(mainTimes), differentItem: percentiles(otherTimes), timeouts: 0 };
    };

    const timeoutProbe = async expectedTimeout => {
      const first = await item(db);
      const request = crypto.randomUUID();
      await partner.query('begin');
      assert.equal((await edit(partner)).status, 'updated');
      await writer.query("set statement_timeout='100ms'");
      if (expectedTimeout) {
        await assert.rejects(save(writer, 900, { expected: first, request }),
          error => error.code === '57014' && /business_partners.*FOR KEY SHARE/i.test(error.where));
        assert.deepEqual(await item(db), first);
      } else {
        const result = await save(writer, 900, { expected: first, request });
        assert.equal(result.status, 'ok');
        assert.deepEqual(await save(writer, 900, { expected: first, request }), result);
      }
      await writer.query('reset statement_timeout');
      await partner.query('rollback');
      return Number(expectedTimeout);
    };

    const metadata = await catalog();
    const baseline = await compare(false);
    baseline.timeoutsAt100ms = await timeoutProbe(true);
    await db.exec(read('20261229173519_inventory_partner_fk_lock_compatibility'));
    assert.deepEqual(await catalog(), metadata);
    const patched = await compare(true);
    patched.timeoutsAt100ms = await timeoutProbe(false);

    // Rows in the same partner editor still serialize, so each audit sees the true before image.
    await partner.query('begin');
    assert.equal((await edit(partner, { name: 'First committed edit' })).status, 'updated');
    const secondEdit = edit(other, { name: 'Second committed edit' });
    await lockWait(db, other, partner);
    await partner.query('commit');
    assert.equal((await secondEdit).status, 'updated');
    const [audit] = await rows(db, 'select before_snapshot,after_snapshot from business_partner_audit_logs order by id desc limit 1');
    assert.equal(audit.before_snapshot.name, 'First committed edit');
    assert.equal(audit.after_snapshot.name, 'Second committed edit');
    assert.deepEqual(audit.after_snapshot.settlement_days, [3]);
    assert.deepEqual(await rows(db, `select l.name from ledger_parties l join business_partner_ledger_parties b
      on b.ledger_party_id=l.id where b.business_partner_id=7001`), [{ name: 'Second committed edit' }]);
    assert.equal((await edit(partner, { name: 'Supplier B' })).status, 'duplicate_name');
    assert.equal((await edit(partner, { days: [9] })).status, 'invalid_input');
    assert.equal((await edit(partner, { fund: 99 })).status, 'invalid_fund_account');
    assert.equal((await edit(partner, { actor: 999999 })).status, 'forbidden');
    assert.deepEqual(await rows(db, 'select after_snapshot from business_partner_audit_logs order by id desc limit 1'), [{ after_snapshot: audit.after_snapshot }]);

    // Actual referenced-key changes still take an incompatible lock and cannot orphan audit rows.
    await db.query('begin; delete from business_partner_ledger_parties where business_partner_id=7002; update business_partners set id=7012 where id=7002');
    await writer.query("set statement_timeout='100ms'");
    await assert.rejects(writer.query('select id from business_partners where id=7002 for key share'), { code: '57014' });
    await writer.query('reset statement_timeout');
    await db.query('rollback');
    await assert.rejects(db.query('update business_partners set id=7011 where id=7001'), { code: '23503' });

    for (const otherId of [1, 2]) {
      const first = await item(db, 1);
      const second = await item(db, otherId);
      await writer.query('begin');
      assert.equal((await save(writer, Number(first.quantity) + 1, { expected: first })).status, 'ok');
      const next = save(other, Number(second.quantity) + 2, { id: otherId, expected: second });
      assert.equal(await lockWait(db, other, writer), 'advisory');
      await writer.query('commit');
      assert.equal((await next).status, otherId === 1 ? 'inventory_conflict' : 'ok');
    }

    // A writer already holds the supplier FK lock. Queue two partner editors
    // while the first editor upgrades, then vary whether that upgrade commits.
    await partner.query("set statement_timeout='5s'");
    await other.query("set statement_timeout='5s'");
    const upgradeResults = [];
    for (const resolution of ['commit', 'rollback']) {
      const name = 'Second committed edit';
      const before = await item(db, 1);
      const [auditStart] = await rows(db, 'select max(id) id from business_partner_audit_logs');
      await writer.query('begin');
      assert.equal((await save(writer, Number(before.quantity) + 1, { expected: before })).status, 'ok');
      await partner.query('begin');
      const policyEdit = edit(partner, { name, days: [4], memo: 'First concurrent editor' });
      policyEdit.catch(() => {});
      assert.equal(await lockWait(db, partner, writer), 'transactionid');
      await other.query('begin');
      const secondDays = resolution === 'commit' ? [4] : [3];
      const queuedEdit = edit(other, { name, days: secondDays, memo: 'Queued concurrent editor' });
      queuedEdit.catch(() => {});
      await lockWait(db, other, partner);

      await writer.query('commit');
      assert.equal((await policyEdit).status, 'updated');
      await lockWait(db, other, partner);
      await partner.query(resolution);
      assert.equal((await queuedEdit).status, 'updated');
      const visible = await item(db, 1);
      try {
        await writer.query("set statement_timeout='500ms'");
        assert.equal((await save(writer, Number(visible.quantity) + 1, { expected: visible })).status, 'ok');
      } finally {
        await other.query('commit');
        await writer.query('reset statement_timeout');
      }

      const history = await rows(db, `select before_snapshot->'settlement_days' as before_days,
        after_snapshot->'settlement_days' as after_days, after_snapshot->>'memo' as memo
        from business_partner_audit_logs where id>$1 order by id`, [auditStart.id]);
      assert.deepEqual(history, resolution === 'commit'
        ? [{ before_days: [3], after_days: [4], memo: 'First concurrent editor' },
          { before_days: [4], after_days: [4], memo: 'Queued concurrent editor' }]
        : [{ before_days: [3], after_days: [3], memo: 'Queued concurrent editor' }]);
      upgradeResults.push({ resolution, history });
      await edit(partner, { name, days: [3] });
    }
    console.log(JSON.stringify({ partnerHoldMs: 120, baseline, patched, rollbackAndReplay: true, upgradeResults }));
  } finally {
    await cluster.stop();
  }
});
