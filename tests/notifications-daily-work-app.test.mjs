// BABA-NOTIFICATION B app side: the write routes decide their one keeping or year after a successful write only, an
// older DB is left alone, and the card says what the stored date means today (Vietnam calendar). No network, no DB.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { loadTs } from './helpers/sales-auth-harness.mjs';

const types = loadTs('lib/notifications/types.ts');
const keeping = loadTs('lib/bar/keeping.ts');
const { notificationCardText } = loadTs('lib/notifications/card.ts', { '../bar/keeping.ts': keeping, './types.ts': types });
const { buildPushPayload } = loadTs('lib/notifications/push/messages.ts');
const { KEEPING_NOTIFICATION_TYPE: KEEPING, HOLIDAY_NOTIFICATION_TYPE: HOLIDAY } = types;

function work(answer) {
  const calls = [], after = [], pushed = [];
  const app = loadTs('lib/notifications/work.ts', { 'server-only': {}, 'next/server': { after: run => after.push(run) }, './types.ts': types,
    '@/lib/supabase/server': { supabaseServer: { rpc(name, args) { calls.push([name, args]); return { abortSignal: async () => answer(args) }; } } },
    './push/server.ts': { PUSH_LIMITS: { roundWorstMs: 22_000 }, dispatchPushDeliveries: async o => { pushed.push(o.notificationId); } } });
  return { app, calls, after, pushed };
}

test('one RPC after the response, push for a new event only, an older DB is asked once', async t => {
  t.mock.method(console, 'warn');
  const created = work(({ p_subject }) => ({ data: { status: 'ok', results: [{ type: KEEPING, status: p_subject === 7 ? 'created' : 'observed', id: 90 }] } }));
  created.app.scheduleWorkSubject(KEEPING, 7); created.app.scheduleWorkSubject(KEEPING, 8); created.app.scheduleWorkSubject(KEEPING, NaN);
  assert.deepEqual([created.calls.length, created.after.length], [0, 2], 'nothing before the response; a wrong id is ignored');
  for (const run of created.after) await run();
  assert.deepEqual(created.calls, [7, 8].map(p_subject => ['notification_work_sync_v1', { p_type: KEEPING, p_subject }])); assert.deepEqual(created.pushed, [90]);
  const old = work(() => ({ data: { status: 'invalid_input' } }));
  old.app.scheduleWorkSubject(HOLIDAY, 2029); await old.after[0](); old.app.scheduleWorkSubject(KEEPING, 7);
  assert.deepEqual([old.calls.length, old.after.length], [1, 1]);
  const failed = work(() => { throw new Error('down'); });
  failed.app.scheduleWorkSubject(KEEPING, 7); await failed.after[0]();
});

test('an older DB without the types still serves every other type, and an older app ignores the new ones', async () => {
  const seen = [];
  const { app } = work(args => { if (args.p_limit) return { data: { status: 'ok', items: seen.length ? [] : [{ type: KEEPING, subject: 3 }, { type: 'inventory.low_stock', subject: 4 }, { type: 'unknown.type', subject: 5 }] } };
    seen.push(args.p_type); return { data: { status: 'ok', results: [{ type: args.p_type, status: 'observed' }] } }; });
  const run = await app.sweepWorkNotifications({ deadlineMs: 6_000, force: true });
  assert.equal(run.status, 'ok'); assert.deepEqual(seen, [KEEPING, 'inventory.low_stock']);
  assert.ok(Object.values(app.WORK_GROUPS).flat().every(type => type !== KEEPING && type !== HOLIDAY), 'never named in a group request');
});

test('BAR action route: one RPC only when the saved change can matter to the expiry work', async t => {
  t.mock.method(console, 'error');
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2028-06-10T05:00:00Z') });
  const DUE = { expires_at: '2028-06-24', stored_at: '2028-03-24' }, LATER = { expires_at: '2028-06-25', stored_at: '2028-03-25' };
  let current; const scheduled = []; let answer = { status: 'ok', version: 2 };
  const query = { select: () => query, eq: () => query, maybeSingle: async () => ({ data: { status: 'active', zone_code: 'A1', liquor_name: 'QA', ...current }, error: null }) };
  const { POST } = loadTs('app/api/bar/keepings/[id]/actions/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/lib/bar/permissions': { canManageBarKeeping: () => true, canReactivateBarKeeping: () => true, canEditClosedBarKeeping: () => true },
    '@/lib/bar/server-auth': { getBarServerActor: async () => ({ actor: { id: 1 } }) }, '@/lib/bar/keeping': keeping,
    '@/lib/bar/keeping-server': { cleanId: Number, cleanVersion: Number, cleanText: v => v ?? null, cleanDate: v => v, cleanDateTime: v => v, cleanPercent: v => v,
      validKeepingZone: async () => true, resolveKeepingLiquor: async () => ({ liquorName: 'QA', liquorSource: 'external', inventoryItemId: null }), removeKeepingFiles: async () => ({}) },
    '@/lib/bar/keeping-reactivate-request': { KEEPING_REACTIVATE_RPC: 'r', parseReactivateActionForm: async () => ({ ok: true, version: 1, payload: { stored_at: current.next }, detail: null, thumbnail: null, rpc: 'r' }) },
    '@/lib/supabase/server': { supabaseServer: { from: () => query, rpc: async () => ({ data: answer, error: null }) } },
    '@/lib/notifications/types': types, '@/lib/notifications/work': { scheduleWorkSubject: (...args) => scheduled.push(args) },
  });
  const send = async (action, payload = {}) => { const body = new FormData(); body.set('action', action); body.set('version', '1'); body.set('payload', JSON.stringify(payload));
    return (await POST(new Request('http://localhost/', { method: 'POST', body }), { params: Promise.resolve({ id: '5' }) })).status; };
  const update = { customerName: 'x' }, used = { usedAt: '2028-01-01T00:00:00Z' };
  const close = { closeReason: 'finished', closedAt: 'x' }, finish = { ...used, remainingPercent: 0, finish: true }, move = { ...update, zoneCode: 'B1' };
  for (const [state, action, payload, expected] of [
    // Customer, contact or note only: never, also while it is due.
    [DUE, 'update', { ...update, storedAt: DUE.stored_at }, 0], [LATER, 'update', { ...update, storedAt: LATER.stored_at }, 0], [DUE, 'update_with_move', { ...move, storedAt: DUE.stored_at }, 0],
    // Another product: only while it is due.
    [{ ...DUE, liquor_name: 'Old' }, 'update', { ...update, storedAt: DUE.stored_at }, 1], [{ ...LATER, liquor_name: 'Old' }, 'update', { ...update, storedAt: LATER.stored_at }, 0],
    // Another date: out of the range, into it, or far from it.
    [DUE, 'update', { ...update, storedAt: '2028-06-01' }, 1], [DUE, 'update_with_move', { ...move, storedAt: '2028-06-01' }, 1], [LATER, 'update', { ...update, storedAt: '2028-03-20' }, 1], [LATER, 'update', { ...update, storedAt: '2028-06-01' }, 0],
    [DUE, 'close', close, 1], [LATER, 'close', close, 0], [{ expires_at: null, stored_at: '2028-06-01' }, 'close', close, 1], [{ expires_at: 'infinity', stored_at: '2028-06-01' }, 'close', close, 1],
    [DUE, 'use', finish, 1], [LATER, 'use', finish, 0], [DUE, 'use', { ...used, remainingPercent: 0 }, 0], [DUE, 'correct_remaining', { remainingPercent: 0 }, 0], [DUE, 'move', { zoneCode: 'B1' }, 0],
    [{ ...DUE, status: 'closed', next: '2028-03-01' }, 'reactivate', {}, 1], [{ ...DUE, status: 'closed', next: '2028-06-10' }, 'reactivate', {}, 0]]) {
    current = state; scheduled.length = 0; assert.equal(await send(action, payload), 200, action);
    assert.deepEqual(scheduled, expected ? [[KEEPING, 5]] : [], `${action} ${JSON.stringify([state, payload])}`);
  }
  scheduled.length = 0; answer = { status: 'conflict', version: 3 };
  current = DUE; assert.equal(await send('close', close), 409); assert.deepEqual(scheduled, []);
  for (const [file, count] of [['app/api/bar/keepings/route.ts', 1], ['app/api/bar/keepings/[id]/route.ts', 1], ['app/api/admin/store-settings/holidays/prepare-year/route.ts', 3]])
    assert.equal(readFileSync(file, 'utf8').split('scheduleWorkSubject(').length - 1, count, file);
});

test('a stored date is skipped only when three months later cannot be in the range (every day of four years)', () => {
  const day = n => new Date(Date.UTC(2027, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);
  let skipped = 0;
  for (let n = 0; n < 1461; n += 1) {
    const stored = day(n), [y, m, d] = stored.split('-').map(Number);
    const expires = new Date(Date.UTC(y, m + 2, Math.min(d, new Date(Date.UTC(y, m + 3, 0)).getUTCDate()))).toISOString().slice(0, 10);
    for (const after of [0, 70, 73, 74, 75, 76, 77, 78, 79, 80, 100]) {
      const may = keeping.keepingStoredDateMayBeDue(stored, day(n + after));
      if (keeping.keepingExpiryDue(expires, day(n + after))) assert.ok(may, stored + ' + ' + after); else if (!may) skipped += 1;
    }
  }
  assert.ok(skipped > 1461 * 3);
  for (const bad of [null, undefined, '', 'infinity']) assert.equal(keeping.keepingStoredDateMayBeDue(bad), true);
});

test('card: expired, today, days left, no usable date; the state is of today, not of the event', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2028-06-10T17:30:00Z') }); // 11 June 00:30 in Vietnam
  const item = (date, extra = {}) => ({ typeCode: KEEPING, status: 'open', titleKo: 'BAR 키핑 만료 확인', titleVi: 'Kiểm tra hạn lưu giữ tại BAR',
    bodyKo: `Rượu · A · ${date}\n키핑 만료일을 확인해 주세요.`, bodyVi: `Rượu · A · ${date}\nVui lòng kiểm tra hạn lưu giữ.`, ...extra });
  const text = (date, lang, extra) => notificationCardText(item(date, extra), lang).detail;
  assert.deepEqual(['2028-06-10', '2028-06-11', '2028-06-25', '-'].map(d => text(d, 'ko')),
    ['Rượu · A · 28-06-10 · 만료', 'Rượu · A · 28-06-11 · 오늘 만료', 'Rượu · A · 28-06-25 · 14일 남음', 'Rượu · A · 만료일 확인 필요']);
  assert.deepEqual(['2028-06-10', '2028-06-11', '2028-06-12', '-'].map(d => text(d, 'vi')),
    ['Rượu · A · 10/06/2028 · Đã hết hạn', 'Rượu · A · 11/06/2028 · Hết hạn hôm nay', 'Rượu · A · 12/06/2028 · còn 1 ngày', 'Rượu · A · Cần kiểm tra hạn']);
  assert.equal(text('2028-06-10', 'ko', { status: 'resolved' }), 'Rượu · A · 28-06-10');
  // KEEPING-01: the customer when the server gave it, otherwise the name of the type.
  assert.deepEqual([{ customerName: 'QA Khách' }, {}, { customerName: '' }].map(x => notificationCardText(item('2028-06-10', x), 'ko').label), ['BAR - QA Khách', 'BAR - 키핑 만료', 'BAR - 키핑 만료']);
  assert.equal(notificationCardText(item('x'), 'ko').summarized, false);
  const holiday = { typeCode: HOLIDAY, status: 'open', titleKo: '공휴일 미준비', titleVi: 'Chưa chuẩn bị ngày lễ',
    bodyKo: '2029년 BABA 공휴일이 저장되지 않았습니다.\n점포설정에서 공휴일을 준비해 주세요.', bodyVi: 'Chưa lưu ngày lễ BABA năm 2029.\nVui lòng chuẩn bị ngày lễ trong cài đặt cửa hàng.' };
  assert.deepEqual(['ko', 'vi'].map(l => notificationCardText(holiday, l).detail), ['2029년 BABA 공휴일이 저장되지 않았습니다.', 'Chưa lưu ngày lễ BABA năm 2029.']);
  const sql = readFileSync('supabase/migrations/20261228134928_notification_bar_keeping_and_holiday_work.sql', 'utf8');
  for (const words of [holiday.titleKo, holiday.titleVi, '키핑 만료일을 확인해 주세요.', 'Vui lòng kiểm tra hạn lưu giữ.', '년 BABA 공휴일이 저장되지 않았습니다.', 'Chưa lưu ngày lễ BABA năm ']) assert.ok(sql.includes(words), words);
});

test('push text is fixed: no product, date or customer', () => {
  for (const typeCode of [KEEPING, HOLIDAY]) for (const lang of ['ko', 'vi']) {
    const push = buildPushPayload({ notificationId: 4, typeCode, lang, openCount: 1 });
    assert.equal(push.url, '/notifications/open?id=4'); assert.ok(!/^BABA 알림$|^Thông báo BABA$/.test(push.title)); assert.ok(!/\d/.test(push.title + push.body));
  }
});
