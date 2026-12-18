import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { U, payload } from './helpers/notification-fixture.mjs';
import { startPushCluster, rpc } from './helpers/push-native-pg.mjs';

const sql = readFileSync(new URL('../supabase/migrations/20261218101720_notification_push_device_preferences.sql', import.meta.url), 'utf8');
const type = 'system.test_all';
const session = 1790000000;
const expires = () => new Date(Date.now() + 86400000).toISOString();
const device = (id, generation) => [id.padEnd(43, '_'), generation, (id + generation).padEnd(22, '_'), 1000];
const endpoint = id => 'https://fcm.googleapis.com/fcm/send/' + id;
const key = 'B' + 'A'.repeat(86);
const auth = 'C'.repeat(22);

test('device preference isolation, queue gates, and compatibility with the original claim RPC', { timeout: 120000 }, async t => {
  const cluster = await startPushCluster('pg-device-preferences', { with04A: true });
  try {
    const { admin } = cluster;
    const api = await cluster.connect();
    const actor = U.owner;
    const register = (user, id, generation, url, old = null) => rpc(api, 'notification_push_subscribe_v1',
      [user, session, expires(), endpoint(url), key, auth, 'ko', old && endpoint(old), ...device(id, generation), generation]);
    const preferences = (user, id, generation, enabled = null, code = type) => rpc(api, 'notification_push_device_preferences_v1',
      [user, session, expires(), ...device(id, generation), generation, enabled === null ? null : code, enabled]);
    const upsert = (name, occurred = null) => rpc(api, 'notification_upsert_v2',
      [type, 'device:' + name, JSON.stringify(payload()), occurred]);
    const claim = id => rpc(api, 'notification_push_claim_v1', [id, 20, 90]);
    const ready = item => rpc(api, 'notification_push_device_preference_ready_v1', [item.deliveryId, item.claimToken]);

    await admin.query(`update notification_private.policies set rules = '{"groups":[],"userIds":[]}'::jsonb`);
    await admin.query(`update notification_private.policies set enabled = true, push_enabled = true,
      rules = '{"groups":[],"userIds":[1]}'::jsonb where type_code = $1`, [type]);
    assert.equal((await register(actor, 'one', 1, 'one')).status, 'ok');
    assert.equal((await register(actor, 'two', 1, 'two')).status, 'ok');
    const legacy = await upsert('before-migration');
    await admin.query(sql);
    const initial = await claim(legacy.id);
    assert.equal(initial.items.length, 2);
    const first = initial.items.find(item => item.endpoint === endpoint('one'));
    assert.equal((await ready(first)).send, true);
    const retried = await upsert('retry');
    const retryClaim = (await claim(retried.id)).items.find(item => item.endpoint === endpoint('one'));
    assert.equal((await rpc(api, 'notification_push_report_v1',
      [retryClaim.deliveryId, retryClaim.claimToken, 'retry', 503, null, 'push_service_error'])).status, 'ok');
    assert.deepEqual((await preferences(actor, 'one', 1)).items, [{ code: type, enabled: true, allowed: true }]);
    const queued = await upsert('before-off');
    assert.equal((await preferences(actor, 'one', 1, false)).items[0].enabled, false);
    assert.equal((await ready(first)).send, false);
    await admin.query("update notification_private.push_deliveries set next_attempt_at=now() where id=$1", [retryClaim.deliveryId]);
    const recovered = await claim(retried.id);
    assert.deepEqual([recovered.items.length, recovered.skipped], [0, 1]);
    assert.equal((await preferences(actor, 'two', 1)).items[0].enabled, true);
    assert.deepEqual((await preferences(U.master, 'other', 1)).items, []);
    assert.equal((await preferences(U.master, 'other', 1, true)).status, 'forbidden');
    assert.equal((await preferences(actor, 'one', 1, false, 'partner.supplier_registration_pending')).status, 'forbidden');
    const whileOff = await upsert('while-off');
    assert.deepEqual((await claim(whileOff.id)).items.map(item => item.endpoint), [endpoint('two')]);
    assert.equal((await preferences(actor, 'one', 1, true)).items[0].enabled, true);
    assert.equal((await ready(first)).send, false);
    const old = await claim(queued.id);
    assert.deepEqual(old.items.map(item => item.endpoint), [endpoint('two')]);
    assert.equal(old.skipped, 1);
    const oldFact = await upsert('delayed', new Date(Date.now() - 60000).toISOString());
    assert.deepEqual((await claim(oldFact.id)).items.map(item => item.endpoint), [endpoint('two')]);
    const fresh = await upsert('after-on');
    assert.equal((await claim(fresh.id)).items.length, 2);
    const history = await rpc(api, 'notification_list_v1', [actor, 'all', null, 50]);
    assert.ok(history.items.some(item => item.id === whileOff.id));

    await preferences(actor, 'one', 1, false);
    assert.equal((await register(actor, 'one', 1, 'renewed', 'one')).status, 'ok');
    assert.equal((await preferences(actor, 'one', 1)).items[0].enabled, false);
    await admin.query("update notification_private.push_scopes set push_enabled=false where code='ALL'");
    assert.equal((await preferences(actor, 'one', 1)).items[0].allowed, false);
    assert.equal((await preferences(actor, 'one', 1, true)).status, 'forbidden');
    await rpc(api, 'notification_push_device_login_v1', [device('one', 2)[0], 2, device('one', 2)[2], U.master, session]);
    assert.equal((await preferences(actor, 'one', 1)).status, 'superseded');
    assert.deepEqual((await preferences(U.master, 'one', 2)).items, []);
    await rpc(api, 'notification_push_device_login_v1', [device('one', 3)[0], 3, device('one', 3)[2], actor, session]);
    assert.equal((await preferences(actor, 'one', 3)).items[0].enabled, false);
    assert.equal((await rpc(api, 'notification_push_session_revoke_v1',
      [actor, session, ...device('one', 4), Date.now()])).status, 'ok');
    assert.equal((await preferences(actor, 'one', 3, true)).status, 'superseded');

    const anon = await cluster.connect('anon');
    await assert.rejects(rpc(anon, 'notification_push_device_preferences_v1',
      [actor, session, expires(), ...device('two', 1), 1, null, null]), { code: '42501' });

    const plan = (await admin.query(`explain (analyze, buffers, format json)
      select enabled, blocked_through from notification_private.push_device_preferences
      where user_id=$1 and device_hash=$2 and type_code=$3`, [actor, device('one', 1)[0], type])).rows[0]['QUERY PLAN'][0];
    assert.equal(plan.Plan['Actual Rows'], 1);
    t.diagnostic(`Preference lookup: ${plan.Plan['Node Type']} (${plan.Plan['Index Name'] ?? 'no index'}), ${plan['Execution Time']} ms on fixture`);
  } finally {
    await cluster.stop();
  }
});
