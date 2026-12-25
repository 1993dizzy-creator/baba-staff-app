// BABA-NOTIFICATION-11-B2-PERF-FIX-02: decisions whose answer was lost. The real browser module (reads, decisions, lock)
// against the real route and SQL functions on isolated PGlite; synthetic staff only. No time, order of answers or equal
// status may turn into "saved" or "not saved", and a second decision is always settled by the checked writer.
import assert from 'node:assert/strict';
import test from 'node:test';
import { extraWorkFixture, load, payrollApi } from './helpers/extra-work-notification-fixture.mjs';

const CHECKED = 'payroll_admin_set_extra_work_decision_checked_v1';
const URL_BASE = 'http://localhost';

async function setup(t, records = 1) {
  const db = await extraWorkFixture(); const api = payrollApi(db); const { hooks } = api;
  await db.exec(`insert into public.users(id,role,is_active,name,username,hire_date) values(301,'staff',true,'QA','qa301','2026-09-20'),(401,'owner',true,'QA admin','qa401','2026-09-20');
    insert into public.payroll_contract_versions(id,user_id,pay_type,base_salary,effective_from) values(301,301,'hourly',35000,'2026-01-01');
    insert into public.employee_work_schedule_versions(id,user_id,start_time,end_time,effective_from) values(301,301,'18:00','23:00','2026-01-01');
    insert into public.attendance_records(id,user_id,work_date,status,check_in_at,check_out_at)
      select g,301,date '2026-11-01'+g,'done',(date '2026-11-01'+g+time '18:00') at time zone 'Asia/Ho_Chi_Minh',(date '2026-11-01'+g+time '23:45') at time zone 'Asia/Ho_Chi_Minh' from generate_series(1,${records}) g;`);
  // The browser side: its clock, its account and what the network does with a request.
  const real = performance.now.bind(performance); let ahead = 0; performance.now = () => real() + ahead; t.after(() => { performance.now = real; });
  const web = { user: '2', network: null };
  const server = (url, init) => { const request = new Request(URL_BASE + url, { ...init, signal: undefined }); return init.method === 'POST' ? api.route.POST(request) : api.route.GET(request); };
  const client = load('lib/notifications/extra-work-review.ts', new Map([
    ['@/lib/auth/client-session', { attendanceFetch: (url, init) => (web.network ?? server)(url, init) }],
    ['./client', { readCachedUserKey: () => web.user }],
  ]));
  const read = async () => { const r = await client.readExtraWorkReviews(Array.from({ length: records }, (_, i) => i + 1)); return r && r.reviews; };
  /** Sends the decision; the answer never arrives. `now`: the server handles it at once; otherwise the returned function does. */
  const lose = async (review, decision, now) => {
    let run; web.network = async (url, init) => { run = async () => (await server(url, init)).json(); if (now) await run(); throw new DOMException('timeout', 'TimeoutError'); };
    assert.equal((await client.decideExtraWork(review, decision, 'ko')).kind, 'unknown'); web.network = null; return run;
  };
  /** A read answered by the server now, delivered when the returned function is called. */
  const held = async () => { let go; const gate = new Promise(r => { go = r; }); let answered; const done = new Promise(r => { answered = r; });
    web.network = async (url, init) => { const r = await server(url, init); answered(); await gate; return r; };
    const result = read(); await done; web.network = null; return () => { go(); return result; }; };
  /** A decision on its way: `end` gives its answer, or loses it. The server is not asked. */
  const send = (review, decision = 'approved') => { let end; web.network = () => new Promise((resolve, reject) => { end = answer => (answer ? resolve(Response.json(answer, { status: answer.ok ? 200 : 503 })) : reject(new TypeError('network'))); });
    const result = client.decideExtraWork(review, decision, 'ko'); web.network = null; return async answer => { end(answer); return (await result).kind; }; };
  const verdict = review => client.lostVerdict(client.lostDecision(review.attendanceRecordId), review);
  const other = (review, decision, actor = 401) => { hooks.actorId = actor; return api.post({ month: review.month, attendanceRecordId: review.attendanceRecordId, decision, sourceHash: review.sourceHash, expected: { decisionId: review.decisionId } }).finally(() => { hooks.actorId = 2; }); };
  const rows = async () => (await db.query('select decision,decided_by::int by,cancelled_at is null active from public.payroll_part_time_extra_work_decisions order by id')).rows;
  const state = review => client.unconfirmedState(review);
  return { db, api, hooks, web, server, client, read, held, send, lose, verdict, other, rows, state, later: ms => { ahead += ms; } };
}

test('started just before the 10 s limit, saved, answer lost: the read shows it in force, once', async t => {
  const s = await setup(t); const card = (await s.read()).get(1); const real = Date.now; let late = 0; let run;
  try {
    Date.now = () => real() + late; s.hooks.delay = async name => { if (name === 'payroll_contract_versions') late = 9_950; };
    // The save itself takes longer than the window waits.
    s.hooks.rpc = async name => { if (name === CHECKED) late = 25_000; return null; };
    run = await s.lose(card, 'approved', true);
  } finally { Date.now = real; s.hooks.delay = null; s.hooks.rpc = null; }
  assert.deepEqual(await s.rows(), [{ decision: 'approved', by: 2, active: true }]);
  const seen = (await s.read()).get(1); assert.deepEqual([s.verdict(seen), s.state(seen), seen.decidedByMe], ['recorded', null, true]);
  assert.equal((await run()).code, 'PAYROLL_EXTRA_WORK_STALE', 'the same request once more saves nothing'); assert.equal((await s.rows()).length, 1);
});

test('saved more than 60 s later: undecided reads prove nothing, and the second decision is settled by the server', async t => {
  for (const order of ['late first', 'new first']) {
    const s = await setup(t); const card = (await s.read()).get(1); const late = await s.lose(card, 'approved', false);
    let seen = (await s.read()).get(1); assert.deepEqual([s.state(seen), s.verdict(seen)], ['locked', 'open']);
    s.later(59_000); seen = (await s.read()).get(1); assert.equal(s.state(seen), 'locked');
    s.later(2_000); seen = (await s.read()).get(1); assert.deepEqual([s.state(seen), s.verdict(seen)], ['free', 'open'], 'selectable, still not "not saved"');
    if (order === 'late first') {
      assert.equal((await late()).ok, true, 'really saved after the window was free again');
      const again = await s.client.decideExtraWork(seen, 'rejected', 'ko'); assert.deepEqual([again.kind, again.changed], ['refused', true]);
      seen = (await s.read()).get(1); assert.deepEqual([s.verdict(seen), s.state(seen)], ['recorded', null]);
      assert.deepEqual(await s.rows(), [{ decision: 'approved', by: 2, active: true }]);
    } else {
      assert.equal((await s.client.decideExtraWork(seen, 'rejected', 'ko')).kind, 'saved'); assert.equal((await late()).changed, true);
      assert.deepEqual(await s.rows(), [{ decision: 'rejected', by: 2, active: true }]); assert.equal(s.client.lostDecision(1), null);
    }
  }
});

test('answers of reads arrive in the wrong order: an older one neither unlocks nor shows the record as undecided', async t => {
  const s = await setup(t); const card = (await s.read()).get(1);
  const { held } = s;
  const before = await held();
  const late = await s.lose(card, 'approved', false);
  s.later(61_000);
  // Began before the loss, arrives a minute after it.
  assert.equal(s.state((await before()).get(1)), 'locked');
  const old = await held(); assert.equal((await late()).ok, true);
  assert.equal(s.verdict((await s.read()).get(1)), 'recorded');
  assert.equal(await old(), null, 'older than what is known: not used'); assert.equal(s.state(card), null);
  assert.equal((await s.read()).get(1).status, 'approved');
  // Another account signed in while the read was on its way.
  const foreign = await held(); s.web.user = '1'; assert.equal(await foreign(), null); assert.equal(s.client.lostDecision(1), null);
});

test('the same status is not the success: another administrator, a replaced, cancelled or outdated decision', async t => {
  const lost = async () => { const s = await setup(t); const card = (await s.read()).get(1); return { s, card }; };
  for (const decision of ['approved', 'rejected']) {
    const { s, card } = await lost(); const late = await s.lose(card, 'approved', false);
    assert.equal((await s.other(card, decision)).ok, true);
    const seen = (await s.read()).get(1); assert.deepEqual([seen.status, seen.decidedByMe, s.verdict(seen)], [decision, false, 'other']);
    assert.equal((await late()).changed, true); assert.equal((await s.rows()).length, 1);
  }
  { // The source changed, then the new values were approved by the same account.
    const { s, card } = await lost(); const late = await s.lose(card, 'approved', false);
    await s.db.exec(`update public.attendance_records set check_out_at=check_out_at+interval '7 minutes' where id=1`);
    let seen = (await s.read()).get(1); assert.deepEqual([seen.status, s.verdict(seen), s.state(seen)], ['review_required', 'other', null]);
    assert.equal((await s.client.decideExtraWork(seen, 'approved', 'ko')).kind, 'saved'); assert.equal((await late()).changed, true);
    assert.equal((await s.rows()).length, 1);
  }
  { // The same, seen only after both.
    const { s, card } = await lost(); await s.lose(card, 'approved', false);
    await s.db.exec(`update public.attendance_records set check_out_at=check_out_at+interval '7 minutes' where id=1`);
    const next = (await s.api.get('attendanceIds=1')).reviews[0]; assert.equal((await s.other(next, 'approved', 2)).ok, true);
    const seen = (await s.read()).get(1); assert.deepEqual([seen.status, seen.decidedByMe, s.verdict(seen)], ['approved', true, 'other']);
  }
  { // Saved, then cancelled before any read: reads exactly as before it was sent, so nothing may be claimed.
    const { s, card } = await lost(); await s.lose(card, 'approved', true);
    assert.equal((await s.api.cancel({ attendanceRecordId: 1, cancellationReason: 'QA' })).ok, true);
    let seen = (await s.read()).get(1); assert.deepEqual([seen.status, seen.decisionId, s.verdict(seen), s.state(seen)], ['review_required', null, 'open', 'locked']);
    // Approved again by the other administrator: not this request's success either.
    assert.equal((await s.other(seen, 'approved')).ok, true); seen = (await s.read()).get(1); assert.equal(s.verdict(seen), 'other');
  }
  { // Saved, seen, cancelled: new work, no longer held by the old request.
    const { s, card } = await lost(); await s.lose(card, 'approved', true); await s.read();
    await s.api.cancel({ attendanceRecordId: 1, cancellationReason: 'QA' });
    const seen = (await s.read()).get(1); assert.equal(s.state(seen), null); assert.equal((await s.client.decideExtraWork(seen, 'rejected', 'ko')).kind, 'saved');
  }
});

test('a lost answer belongs to its employee, month and account', async t => {
  const s = await setup(t, 2); const card = (await s.read()).get(1); await s.lose(card, 'approved', false);
  const sent = s.client.lostDecision(1); const recorded = { ...card, status: 'approved', decisionId: 5, decidedByMe: true };
  assert.equal(s.client.lostVerdict(sent, recorded), 'recorded');
  for (const change of [{ userId: 302 }, { month: '2026-10' }, { sourceHash: 'b'.repeat(64) }, { decidedByMe: false }, { decidedByMe: undefined }, { status: 'stale' }]) {
    assert.equal(s.client.lostVerdict(sent, { ...recorded, ...change }), 'other', JSON.stringify(change));
  }
  assert.equal(s.state((await s.read()).get(2)), null, 'other records are free');
  s.web.user = '1'; assert.equal(s.client.lostDecision(1), null); s.web.user = '2'; assert.equal(s.state(card), 'locked');
});

test('a read older than the one in use is dropped as a whole, whatever changed and also without a lost decision', async t => {
  const s = await setup(t, 2); const correct = minutes => s.db.exec(`update public.attendance_records set check_out_at=check_out_at+interval '${minutes} minutes' where id=1`);
  let old = await s.held(); await correct(7);
  const fresh = (await s.read()).get(1); assert.equal(fresh.candidateMinutes, 52);
  assert.equal(await old(), null, 'no lost decision, same decision ID, another hash');
  // The same with a lost decision: its lock and its values stay as the newer read left them.
  await s.lose(fresh, 'approved', false); s.later(61_000);
  old = await s.held(); await correct(3);
  const now = (await s.read()).get(1); assert.deepEqual([now.decisionId, now.sourceHash === fresh.sourceHash, s.verdict(now), s.state(now)], [null, false, 'other', null]);
  assert.equal(await old(), null); assert.equal(s.state(fresh), 'locked', 'the old read did not free the old values'); assert.equal(s.state(now), null);
  // In the right order both are used; a newer read that failed does not make an older one useless.
  old = await s.held(); assert.equal((await old()).get(1).sourceHash, now.sourceHash);
  old = await s.held(); s.hooks.failRead = new Set(['attendance_records']); assert.equal(await s.read(), null); s.hooks.failRead = null; assert.ok(await old());
});

test('the answer of the account that signed out changes nothing for the current one', async t => {
  for (const answer of [{ ok: true }, null]) {
    const s = await setup(t); const card = (await s.read()).get(1); const first = s.send(card, 'rejected');
    s.web.user = '401'; assert.equal(await s.send(card)(null), 'unknown'); const mine = s.client.lostDecision(1); assert.equal(s.state(card), 'locked');
    assert.equal(await first(answer), answer ? 'saved' : 'unknown');
    assert.equal(s.client.lostDecision(1), mine); assert.deepEqual([mine.userKey, mine.decision, s.state(card)], ['401', 'approved', 'locked']);
    // Its own state is kept for it.
    s.web.user = '2'; assert.equal(s.client.lostDecision(1)?.decision ?? null, answer ? null : 'rejected');
    // Nothing recorded for the current account: a foreign loss does not lock it either.
    s.web.user = '3'; assert.equal(s.state(card), null);
  }
});

test('one account, two requests: a late answer of the first never replaces the state of the second', async t => {
  const s = await setup(t); const card = (await s.read()).get(1); const saved = { ok: true }, refused = { ok: false, code: 'PAYROLL_EXTRA_WORK_UNAVAILABLE' };
  const both = () => [s.send(card, 'rejected'), s.send(card, 'approved')];
  for (const answer of [saved, null, refused]) { // The second is lost: its lock stays.
    const [first, second] = both(); await second(null); const mine = s.client.lostDecision(1); await first(answer);
    assert.equal(s.client.lostDecision(1), mine); assert.deepEqual([mine.decision, s.state(card)], ['approved', 'locked']);
  }
  { const [first, second] = both(); await second(saved); await first(null); assert.equal(s.client.lostDecision(1), null, 'the second is saved: the first locks nothing'); }
  { const [first, second] = both(); await second(refused); await first(null); assert.deepEqual([s.client.lostDecision(1).decision, s.state(card)], ['rejected', 'locked'], 'a refusal records nothing: the lost first one still counts'); }
  { const [first, second] = both(); await first(null); await second(null); assert.equal(s.client.lostDecision(1).decision, 'approved'); }
  { const [first, second] = both(); await first(null); await second(saved); assert.equal(s.client.lostDecision(1), null); }
});
