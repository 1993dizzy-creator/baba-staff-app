// BABA-NOTIFICATION-04A on real PostgreSQL with independent connections (throwaway local cluster,
// synthetic rows only). Covers the races PGlite cannot show: an event transaction that enqueued under
// the old generation and commits AFTER an OFF, a claim transaction holding its row locks while a
// switch is saved (no blocking, no long lock), parallel saves of one switch (one wins, the rest
// conflict, one audit row each), and claims racing OFF / ON toggles (nothing queued before an OFF is
// ever sent afterwards); 04A-FINAL: delayed creates (fact before a change) racing switch changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { U, payload, UPSERT_CLEANUP_MIGRATION_FILE } from './helpers/notification-fixture.mjs';
import { startPushCluster, rpc } from './helpers/push-native-pg.mjs';

const KEY = 'B' + 'A'.repeat(86), AUTH = 'C'.repeat(22);
const exp = () => new Date(Date.now() + 20 * 86400000).toISOString();
const browser = tag => ({ hash: (String(tag) + '_'.repeat(43)).slice(0, 43), issued: 1000 });
const dev = (b, g) => [b.hash, g, (b.hash.slice(0, 12) + 'n' + g + '_'.repeat(22)).slice(0, 22), b.issued];

test('real PostgreSQL 04A push-scope races', { timeout: 120000 }, async t => {
  const cluster = await startPushCluster('pg-scope', { with04A: true });
  const { admin } = cluster;
  try {
    t.diagnostic((await admin.query('select version() v')).rows[0].v);
    await admin.query(`update notification_private.policies set push_enabled = true, enabled = true,
      rules = '{"groups":[],"userIds":[1,2]}'::jsonb where type_code = 'system.test_all'`);
    const pool = []; for (let i = 0; i < 6; i++) pool.push(await cluster.connect());
    for (const [user, n] of [[U.owner, 1], [U.master, 2]]) {
      const b = browser(`scope-${n}`);
      assert.equal((await rpc(pool[0], 'notification_push_subscribe_v1', [user, 1790000000, exp(),
        `https://fcm.googleapis.com/fcm/send/scope-${n}`, KEY, AUTH, 'ko', null, ...dev(b, 1), 1])).status, 'ok');
    }
    const ungate = () => admin.query("update notification_private.push_runtime set recovery_started_at = '-infinity'");
    const scope = async code => (await admin.query('select push_enabled, off_generation::int g, revision from notification_private.push_scopes where code=$1', [code])).rows[0];
    const setScope = async (client, code, on) => rpc(client, 'notification_push_scope_update_v1', [U.owner, code, (await scope(code)).revision, on]);
    const upsert = (client, key) => rpc(client, 'notification_upsert_v2', ['system.test_all', key, JSON.stringify(payload()), null]);
    const rowsOf = async id => (await admin.query('select status, last_error e, scope_all_generation::int ga from notification_private.push_deliveries where notification_id=$1 order by id', [id])).rows;

    await t.test('cleanup preserves v2, notification policies and existing occurrences', async () => {
      const catalog = () => admin.query(`select oid, pg_get_functiondef(oid) as definition, proacl::text as grants
        from pg_proc where oid = 'public.notification_upsert_v2(text,text,jsonb,timestamptz)'::regprocedure`)
        .then(r => r.rows);
      const privateTables = () => admin.query(`select relname, relacl::text, relrowsecurity, relforcerowsecurity
        from pg_class where relnamespace = 'notification_private'::regnamespace and relkind = 'r' order by relname`)
        .then(r => r.rows);
      const signature = 'public.notification_upsert_v1(text,text,jsonb)';
      const legacyOid = () => admin.query('select to_regprocedure($1)::oid as oid', [signature]).then(r => r.rows[0].oid);
      const oid = await legacyOid();
      assert.ok(oid);
      assert.deepEqual((await admin.query("select objid from pg_depend where refclassid = 'pg_proc'::regclass and refobjid = $1", [oid])).rows, []);
      assert.deepEqual((await admin.query(`select oid::regprocedure from pg_proc
        where oid <> $1 and prokind in ('f', 'p') and prosrc ilike '%notification_upsert_v1%'`, [oid])).rows, []);
      const before = await catalog();
      const tablesBefore = await privateTables();
      const first = await upsert(pool[0], 'cleanup:lifecycle');
      assert.deepEqual([first.status, first.recipientCount], ['created', 2]);
      assert.equal((await rpc(pool[0], 'notification_mark_read_v1', [U.owner, first.id])).status, 'ok');

      await admin.query(readFileSync(UPSERT_CLEANUP_MIGRATION_FILE, 'utf8'));
      assert.equal(await legacyOid(), null);
      assert.deepEqual(await catalog(), before);
      assert.deepEqual(await privateTables(), tablesBefore);
      for (const role of ['anon', 'authenticated']) {
        const client = await cluster.connect(role);
        await assert.rejects(upsert(client, 'cleanup:forbidden'), { code: '42501' });
      }
      const again = await upsert(pool[0], 'cleanup:lifecycle');
      assert.deepEqual([again.status, again.id], ['observed', first.id]);
      const list = await rpc(pool[0], 'notification_list_v1', [U.owner, 'all', null, 50]);
      assert.ok(list.items.find(item => item.id === first.id)?.readAt);
      assert.equal((await rowsOf(first.id)).length, 2);
      assert.equal((await rpc(pool[0], 'notification_resolve_v1', [first.id, 'system.test_all', 'cleanup:lifecycle', 'done', null])).status, 'resolved');
      const recurrence = await upsert(pool[0], 'cleanup:lifecycle');
      assert.equal(recurrence.status, 'created');
      assert.notEqual(recurrence.id, first.id);
      assert.equal((await rowsOf(recurrence.id)).length, 2);
    });

    await t.test('an event transaction that enqueued before the OFF and commits after it is never sent', async () => {
      const [ev, sw] = [pool[1], pool[2]];
      await ev.query('begin');
      const event = await upsert(ev, 'race:late-commit');
      assert.equal(event.status, 'created');
      // The switch is saved (committed) while the event transaction is still open: different rows, no wait.
      const started = Date.now();
      assert.equal((await setScope(sw, 'ALL', false)).status, 'ok');
      assert.ok(Date.now() - started < 2000, 'the save does not wait for the event transaction');
      await ev.query('commit');
      assert.deepEqual((await rowsOf(event.id)).map(r => r.ga), [0, 0], 'queued under the pre-OFF generation');
      assert.equal((await setScope(sw, 'ALL', true)).status, 'ok');
      const claimed = await rpc(pool[3], 'notification_push_claim_v1', [event.id, 20, 90]);
      assert.deepEqual([claimed.items.length, claimed.skipped], [0, 2]);
      assert.deepEqual((await rowsOf(event.id)).map(r => r.e), ['push_scope_off', 'push_scope_off']);
    });

    await t.test('a claim transaction holding its row locks never blocks a switch save, and the save never blocks claims', async () => {
      const event = await upsert(admin, 'race:held-claim');
      const holder = pool[1];
      await holder.query('begin');
      const held = await rpc(holder, 'notification_push_claim_v1', [event.id, 20, 90]);
      assert.equal(held.items.length, 2);
      const started = Date.now();
      assert.equal((await setScope(pool[2], 'STORE', false)).status, 'ok');
      assert.equal((await setScope(pool[2], 'STORE', true)).status, 'ok');
      assert.ok(Date.now() - started < 2000, 'switch saves are not blocked by a claim in progress');
      await holder.query('commit');
      // Those two were handed to a sender before the OFF (documented limit); a re-claim after a died
      // sender (lease over) is stopped by the OFF that followed.
      await admin.query("update notification_private.push_deliveries set claimed_at = now() - interval '10 minutes' where notification_id=$1", [event.id]);
      const again = await rpc(pool[3], 'notification_push_claim_v1', [event.id, 20, 90]);
      assert.deepEqual([again.items.length, again.skipped], [0, 2]);
    });

    await t.test('parallel saves of one switch from one revision: exactly one wins, the rest conflict, one audit row', async () => {
      const before = await scope('PARTNER');
      const auditBefore = (await admin.query("select count(*)::int n from notification_private.push_scope_audit where scope_code='PARTNER'")).rows[0].n;
      const results = await Promise.all(pool.map(c => rpc(c, 'notification_push_scope_update_v1', [U.master, 'PARTNER', before.revision, false])));
      assert.equal(results.filter(r => r.status === 'ok').length, 1, JSON.stringify(results));
      assert.equal(results.filter(r => r.status === 'version_conflict').length, pool.length - 1);
      assert.deepEqual(await scope('PARTNER'), { push_enabled: false, g: before.g + 1, revision: before.revision + 1 });
      assert.equal((await admin.query("select count(*)::int n from notification_private.push_scope_audit where scope_code='PARTNER'")).rows[0].n, auditBefore + 1);
    });

    await t.test('claims racing OFF/ON toggles: no row queued before an OFF is ever sent after it', async () => {
      const genBefore = (await scope('ALL')).g;
      const ids = [];
      for (let i = 0; i < 12; i++) ids.push((await upsert(admin, `race:toggle-${i}`)).id);
      const offAt = [];
      const toggler = (async () => {
        for (let i = 0; i < 6; i++) {
          assert.equal((await setScope(pool[0], 'ALL', false)).status, 'ok');
          offAt.push((await scope('ALL')).g);
          assert.equal((await setScope(pool[0], 'ALL', true)).status, 'ok');
        }
      })();
      const claimers = pool.slice(1, 5).map(async c => {
        const sent = [];
        for (const id of ids) {
          const r = await rpc(c, 'notification_push_claim_v1', [id, 20, 90]);
          for (const item of r.items) {
            // Generation the row was queued under vs the scope generation when its claim returned.
            const [{ ga }] = (await admin.query('select scope_all_generation::int ga from notification_private.push_deliveries where id=$1', [item.deliveryId])).rows;
            sent.push({ ga });
          }
        }
        return sent;
      });
      const sent = (await Promise.all(claimers)).flat();
      await toggler;
      const final = await rowsOf(ids[0]);
      assert.ok(final.length === 2);
      // Every row was queued under the generation before the toggles; a claim could only hand one to a
      // sender while that generation was still current. Everything else is closed as push_scope_off.
      assert.ok(sent.every(s => s.ga === genBefore), JSON.stringify(sent));
      await ungate();
      const all = (await admin.query(`select status, last_error e from notification_private.push_deliveries
        where notification_id = any($1::bigint[])`, [ids])).rows;
      assert.equal(all.filter(r => r.status === 'sending').length, sent.length, 'claimed rows = rows handed to senders');
      assert.ok(all.filter(r => r.status === 'skipped').every(r => r.e === 'push_scope_off'));
      assert.equal(all.filter(r => r.status === 'pending').length + all.filter(r => r.status === 'sending').length + all.filter(r => r.status === 'skipped').length, all.length);
      // Whatever is still pending can never be sent now (generation moved on).
      const recovered = await rpc(pool[5], 'notification_push_claim_v1', [null, 20, 90]);
      assert.equal(recovered.items.length, 0, JSON.stringify(recovered));
      assert.equal(offAt.length, 6);
    });
  } finally {
    await cluster.stop();
  }
});

// Own cluster: the scopes need a clean history (no change in the last 10 minutes) for the fact time.
test('real PostgreSQL 04A-FINAL delayed creates racing switch changes', { timeout: 120000 }, async t => {
  const cluster = await startPushCluster('pg-scope-late', { with04A: true });
  const { admin } = cluster;
  try {
    await admin.query(`update notification_private.policies set push_enabled = true, enabled = true,
      rules = '{"groups":[],"userIds":[1,2]}'::jsonb where type_code = 'system.test_all'`);
    const pool = []; for (let i = 0; i < 6; i++) pool.push(await cluster.connect());
    for (const [user, n] of [[U.owner, 1], [U.master, 2]]) {
      assert.equal((await rpc(pool[0], 'notification_push_subscribe_v1', [user, 1790000000, exp(),
        `https://fcm.googleapis.com/fcm/send/late-${n}`, KEY, AUTH, 'ko', null, ...dev(browser(`late-${n}`), 1), 1])).status, 'ok');
    }
    await admin.query(readFileSync(UPSERT_CLEANUP_MIGRATION_FILE, 'utf8'));
    const scope = async code => (await admin.query('select revision from notification_private.push_scopes where code=$1', [code])).rows[0];
    const setScope = async (client, code, on) => rpc(client, 'notification_push_scope_update_v1', [U.owner, code, (await scope(code)).revision, on]);
    const rowsOf = async id => (await admin.query('select status from notification_private.push_deliveries where notification_id=$1', [id])).rows;
    await t.test('04A-FINAL delayed creates racing OFF/ON toggles: no fact from before a change is ever sent', async () => {
      const upsertAt = (client, key, at) => rpc(client, 'notification_upsert_v2', ['system.test_all', key, JSON.stringify(payload()), at]);
      const fact = new Date(Date.now() - 10 * 60000).toISOString();
      // (a) the delayed create's transaction read no change and queued; a full OFF -> ON commits before
      //     it does: the generation stops the row at the claim.
      const ev = pool[1];
      await ev.query('begin');
      const held = await upsertAt(ev, 'late:held', fact);
      assert.equal(held.status, 'created');
      assert.equal((await setScope(pool[2], 'INV', false)).status, 'ok'); // unrelated area: no effect
      assert.equal((await setScope(pool[2], 'STORE', false)).status, 'ok');
      assert.equal((await setScope(pool[2], 'STORE', true)).status, 'ok');
      await ev.query('commit');
      assert.equal((await rowsOf(held.id)).length, 2, 'queued before the change was visible');
      const c1 = await rpc(pool[3], 'notification_push_claim_v1', [held.id, 20, 90]);
      assert.deepEqual([c1.items.length, c1.skipped], [0, 2]);
      // (b) the change committed first: the delayed create queues nothing at all, the event exists.
      const after = await upsertAt(pool[3], 'late:after', fact);
      assert.deepEqual([after.status, (await rowsOf(after.id)).length], ['created', 0]);
      // (c) 24 delayed creates in parallel with OFF/ON toggles of ALL: none is ever handed to a sender.
      const toggles = (async () => { for (let i = 0; i < 4; i++) { await setScope(pool[0], 'ALL', false); await setScope(pool[0], 'ALL', true); } })();
      const created = await Promise.all(Array.from({ length: 24 }, (_, i) => upsertAt(pool[1 + (i % 5)], `late:par-${i}`, fact)));
      await toggles;
      assert.ok(created.every(r => r.status === 'created'));
      let sent = 0;
      for (const r of created) sent += (await rpc(pool[(r.id % 5) + 1], 'notification_push_claim_v1', [r.id, 20, 90])).items.length;
      assert.equal(sent, 0);
      // (d) a real-time event after the last change is pushed normally.
      const fresh = await upsertAt(pool[1], 'late:realtime', null);
      assert.equal((await rpc(pool[2], 'notification_push_claim_v1', [fresh.id, 20, 90])).items.length, 2, 'real-time event (no fact time) after ON: pushed');
    });
  } finally {
    await cluster.stop();
  }
});
