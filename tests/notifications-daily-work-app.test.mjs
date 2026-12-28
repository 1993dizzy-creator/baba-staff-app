// BABA-NOTIFICATION B app side: the write routes decide their one keeping or year after a successful write only, an
// older DB is left alone, and the card says what the stored date means today (Vietnam calendar). No network, no DB.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { loadTs } from './helpers/sales-auth-harness.mjs';

const types = loadTs('lib/notifications/types.ts');
const keeping = loadTs('lib/bar/keeping.ts');
const { notificationCardText } = loadTs('lib/notifications/card.ts', { '../bar/keeping.ts': keeping });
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

test('BAR action route: only a saved change of the date, the product or the status', async t => {
  t.mock.method(console, 'error');
  const scheduled = []; let answer = { status: 'ok', version: 2 };
  const query = { select: () => query, eq: () => query, maybeSingle: async () => ({ data: { status: 'active', zone_code: 'A1' }, error: null }) };
  const { POST } = loadTs('app/api/bar/keepings/[id]/actions/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } },
    '@/lib/bar/permissions': { canManageBarKeeping: () => true, canReactivateBarKeeping: () => true, canEditClosedBarKeeping: () => true },
    '@/lib/bar/server-auth': { getBarServerActor: async () => ({ actor: { id: 1 } }) }, '@/lib/bar/keeping': keeping,
    '@/lib/bar/keeping-server': { cleanId: Number, cleanVersion: Number, cleanText: v => v ?? null, cleanDate: v => v, cleanDateTime: v => v, cleanPercent: v => v,
      validKeepingZone: async () => true, resolveKeepingLiquor: async () => ({ liquorName: 'QA', liquorSource: 'external', inventoryItemId: null }), removeKeepingFiles: async () => ({}) },
    '@/lib/bar/keeping-reactivate-request': { KEEPING_REACTIVATE_RPC: 'r', parseReactivateActionForm: async () => ({ ok: true, version: 1, payload: {}, detail: null, thumbnail: null, rpc: 'r' }) },
    '@/lib/supabase/server': { supabaseServer: { from: () => query, rpc: async () => ({ data: answer, error: null }) } },
    '@/lib/notifications/types': types, '@/lib/notifications/work': { scheduleWorkSubject: (...args) => scheduled.push(args) },
  });
  const send = async (action, payload = {}) => { const body = new FormData(); body.set('action', action); body.set('version', '1'); body.set('payload', JSON.stringify(payload));
    return (await POST(new Request('http://localhost/', { method: 'POST', body }), { params: Promise.resolve({ id: '5' }) })).status; };
  const update = { customerName: 'x', storedAt: '2028-01-01' }, used = { usedAt: '2028-01-01T00:00:00Z' };
  for (const [action, payload, expected] of [['update', update, 1], ['close', { closeReason: 'finished', closedAt: 'x' }, 1], ['reactivate', {}, 1],
    ['use', { ...used, remainingPercent: 0, finish: true }, 1], ['use', { ...used, remainingPercent: 0 }, 0], ['correct_remaining', { remainingPercent: 0 }, 0], ['move', { zoneCode: 'B1' }, 0]]) {
    scheduled.length = 0; assert.equal(await send(action, payload), 200, action);
    assert.deepEqual(scheduled, expected ? [[KEEPING, 5]] : [], `${action} ${JSON.stringify(payload)}`);
  }
  scheduled.length = 0; answer = { status: 'conflict', version: 3 };
  assert.equal(await send('update', update), 409); assert.deepEqual(scheduled, []);
  for (const [file, count] of [['app/api/bar/keepings/route.ts', 1], ['app/api/bar/keepings/[id]/route.ts', 1], ['app/api/admin/store-settings/holidays/prepare-year/route.ts', 3]])
    assert.equal(readFileSync(file, 'utf8').split('scheduleWorkSubject(').length - 1, count, file);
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
