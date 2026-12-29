// BABA-NOTIFICATION-09-A-1/A-3/UI-FINAL: banner wording for the 6 push types (KO/VI) and service worker
// display options (vibration request, tag dedupe, unsupported-option fallback, click target).
// Real sound/vibration on a device is NOT proven here.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { loadTs } from './helpers/sales-auth-harness.mjs';
import { DAILY_RESERVATION_NOTIFICATION_TYPE, MANUAL_CHECK_TYPES, NOTIFICATION_TYPE_AREAS, RETIRED_NOTIFICATION_TYPES } from '../lib/notifications/types.ts';

const messages = loadTs('lib/notifications/push/messages.ts', {});
const EXPECTED = {
  'reservations.zalo_registered': {
    ko: ['신규 예약 등록','새로 등록된 예약을 확인해 주세요.'],
    vi: ['Đã đăng ký đặt bàn mới','Vui lòng xem đặt bàn vừa được đăng ký.'] },
  'reservations.inbox_review': {
    ko: ['예약 확인 필요','Zalo 수신함에서 예약 요청을 확인해 주세요.'],
    vi: ['Cần kiểm tra đặt bàn','Vui lòng kiểm tra yêu cầu trong hộp thư Zalo.'] },
  'bar.keeping_expiry': { ko: ['BAR 키핑 만료', '만료일 확인이 필요한 키핑이 있습니다.'], vi: ['Hạn lưu giữ tại BAR', 'Có hồ sơ lưu giữ cần kiểm tra hạn.'] },
  'system.holiday_unprepared': { ko: ['공휴일 미준비', '저장되지 않은 BABA 공휴일을 준비해 주세요.'], vi: ['Chưa chuẩn bị ngày lễ', 'Vui lòng chuẩn bị ngày lễ BABA chưa được lưu.'] },
  'attendance.leave_request_pending': {
    ko: ['휴무 신청', '새로운 휴무 신청을 확인해 주세요.'],
    vi: ['Đơn xin nghỉ', 'Vui lòng kiểm tra đơn xin nghỉ mới.'] },
  'ledger.inventory_projection_failed': {
    ko: ['입고 반영 실패', '장부에 반영되지 않은 입고 내역을 확인해 주세요.'],
    vi: ['Lỗi ghi sổ phiếu nhập', 'Vui lòng kiểm tra phiếu nhập chưa được ghi sổ.'] },
  'ledger.reserve_allocation_pending': {
    ko: ['준비금 확정대기', '확정이 필요한 준비금 배정을 확인해 주세요.'],
    vi: ['Dự phòng chờ xác nhận', 'Vui lòng kiểm tra khoản dự phòng cần xác nhận.'] },
  'inventory.pos_deduction_pending': {
    ko: ['POS 재고 미차감', '재고 차감이 보류된 POS 판매를 확인해 주세요.'],
    vi: ['POS chưa trừ kho', 'Vui lòng kiểm tra đơn bán POS đang tạm dừng trừ kho.'] },
  'sales.payment_mismatch': {
    ko: ['POS 결제 불일치', '결제 금액이 맞지 않는 POS 영수증을 확인해 주세요.'],
    vi: ['Thanh toán POS lệch', 'Vui lòng kiểm tra hóa đơn POS có số tiền thanh toán chưa khớp.'] },
  'sales.business_day_close_blocked': {
    ko: ['영업 마감 확인', '영업 마감 상태를 확인해 주세요.'],
    vi: ['Kiểm tra chốt ngày', 'Vui lòng kiểm tra tình trạng chốt ngày.'] },
  // 09-EXPANSION / -REFINE: the POS unpaid type is retired, both supplier types are push-capable.
  'attendance.early_leave_review': {
    ko: ['조퇴 판정 검토', '검토가 필요한 조퇴 기록을 확인해 주세요.'],
    vi: ['Xét duyệt về sớm', 'Vui lòng kiểm tra lượt về sớm cần xem xét.'] },
  'attendance.missing_checkout': {
    ko: ['미퇴근 확인', '퇴근 기록이 없는 근무를 확인해 주세요.'],
    vi: ['Xác nhận thiếu giờ ra', 'Vui lòng kiểm tra ca làm chưa có giờ ra.'] },
  'ledger.inventory_purchase_review': {
    ko: ['장부 검토 필요', '확인이 필요한 장부 항목이 있습니다.'],
    vi: ['Cần kiểm tra sổ sách', 'Có mục sổ sách cần kiểm tra.'] },
  'inventory.low_stock': {
    ko: ['재고 부족', '기준 수량 이하로 떨어진 재고를 확인해 주세요.'],
    vi: ['Tồn kho thấp', 'Vui lòng kiểm tra mặt hàng dưới mức tối thiểu.'] },
  'partner.supplier_registration_pending': {
    ko: ['거래처 등록대기', '확인이 필요한 거래처 등록 요청이 있습니다.'],
    vi: ['NCC chờ đăng ký', 'Có yêu cầu đăng ký nhà cung cấp cần kiểm tra.'] },
  'partner.supplier_payment_unconfirmed': {
    ko: ['거래처 결제 확인 필요', '결제 확인이 필요한 거래처가 있습니다.'],
    vi: ['Xác nhận trả tiền NCC', 'Có nhà cung cấp cần xác nhận thanh toán.'] },
  'payroll.extra_work_review': {
    ko: ['추가근무 검토', '승인 또는 거절이 필요한 추가근무가 있습니다.'],
    vi: ['Duyệt làm thêm giờ', 'Có giờ làm thêm cần duyệt hoặc từ chối.'] },
};

test('Push-capable types keep short, generic KO/VI text and the safe payload contract', () => {
  const pushTypes = Object.keys(NOTIFICATION_TYPE_AREAS).filter(type=>type!==DAILY_RESERVATION_NOTIFICATION_TYPE).sort();
  assert.deepEqual(pushTypes, Object.keys(EXPECTED).sort());
  for (const [typeCode, langs] of Object.entries(EXPECTED)) {
    for (const lang of ['ko', 'vi']) {
      const p = messages.buildPushPayload({ notificationId: 42, typeCode, lang, openCount: 3 });
      assert.deepEqual([p.title, p.body], langs[lang], `${typeCode} ${lang}`);
      assert.deepEqual(Object.keys(p).sort(), ['badge', 'body', 'tag', 'title', 'url', 'v']);
      assert.deepEqual([p.v, p.tag, p.url, p.badge], [1, 'baba-n-42',
        // 10E-UI: these two are read and confirmed in the center itself.
        MANUAL_CHECK_TYPES.includes(typeCode) ? '/notifications' : '/notifications/open?id=42', 3]);
      assert.ok(p.title.length <= 80 && p.body.length <= 160, 'fits the service worker limits');
      assert.doesNotMatch(p.title + p.body, /\d/, 'no numbers (amounts, receipt ids) on the lock screen');
      assert.ok(!p.title.includes('BABA') && p.title.length <= 22, 'short title: the OS shows the app name and icon');
    }
  }
  // 09-STATUS: the icon badge is the open count; without it (DB not migrated) the badge is left as is (null), never the unread count.
  assert.equal(messages.buildPushPayload({ notificationId: 1, typeCode: 'sales.payment_mismatch', lang: 'ko', unreadCount: 5 }).badge, null);
  assert.equal(messages.buildPushPayload({ notificationId: 1, typeCode: 'sales.payment_mismatch', lang: 'ko', openCount: 0 }).badge, 0, '0 clears the icon badge');
  assert.equal(messages.buildPushPayload({ notificationId: 1, typeCode: 'sales.payment_mismatch', lang: 'ko', openCount: 250 }).badge, 100);
  // Unknown language falls back to KO; unknown type keeps the previous generic wording.
  assert.equal(messages.buildPushPayload({ notificationId: 1, typeCode: 'sales.payment_mismatch', lang: 'en' }).title, 'POS 결제 불일치');
  assert.deepEqual(['ko', 'vi'].map(lang => { const p = messages.buildPushPayload({ notificationId: 1, typeCode: 'system.unknown', lang }); return [p.title, p.body]; }), [
    ['BABA 알림', '새 업무 알림이 있습니다. 앱에서 확인해주세요.'],
    ['Thông báo BABA', 'Có thông báo công việc mới. Mở ứng dụng để xem.']]);
  assert.equal(pushTypes.length, 17);
  assert.equal(NOTIFICATION_TYPE_AREAS[DAILY_RESERVATION_NOTIFICATION_TYPE], 'SALES');
  assert.deepEqual([...RETIRED_NOTIFICATION_TYPES], ['sales.pos_unpaid_long', 'ledger.inventory_purchase_pending']);
  assert.equal(NOTIFICATION_TYPE_AREAS['partner.supplier_payment_unconfirmed'], 'PARTNER');
});

function loadWorker({ rejectVibrate = false } = {}) {
  const listeners = {}; const shown = []; const attempts = []; const opened = [];
  const self = {
    addEventListener: (type, fn) => { listeners[type] = fn; }, skipWaiting() {}, location: { origin: 'https://app.invalid' }, navigator: {},
    registration: { showNotification: async (title, options) => {
      attempts.push(options);
      if (rejectVibrate && 'vibrate' in options) throw new TypeError('vibrate not supported');
      shown.push({ title, options });
    } },
    clients: { claim: async () => {}, matchAll: async () => [], openWindow: async url => opened.push(url) },
  };
  vm.runInNewContext(readFileSync('public/sw.js', 'utf8'), { self, URL, fetch: async () => new Response('{}'), JSON, Number, Math });
  const run = async (type, event) => { let p; listeners[type]({ ...event, waitUntil: x => { p = x; } }); await p; };
  return { listeners, shown, attempts, opened, run };
}

test('09-A-1 service worker: short vibration requested, sound left to the OS, tag/renotify dedupe and click path kept', async () => {
  const source = readFileSync('public/sw.js', 'utf8');
  assert.ok(!/Audio|\.play\(|silent\s*:|requireInteraction|sound\s*:/.test(source), 'no audio playback and no override of silent/DND');
  const w = loadWorker();
  const payload = messages.buildPushPayload({ notificationId: 7, typeCode: 'attendance.leave_request_pending', lang: 'vi' });
  await w.run('push', { data: { json: () => payload } });
  await w.run('push', { data: { json: () => payload } }); // duplicate delivery of the same event
  assert.equal(w.shown.length, 2);
  for (const { title, options } of w.shown) {
    assert.equal(title, 'Đơn xin nghỉ');
    assert.deepEqual([options.tag, options.renotify, options.icon, options.badge, options.data.url],
      ['baba-n-7', false, '/icons/icon-192.png', '/icons/badge-96.png?v=4', '/notifications/open?id=7']);
    assert.ok(Array.isArray(options.vibrate) && options.vibrate.length <= 4 && options.vibrate.reduce((a, b) => a + b, 0) <= 500, 'short pattern');
  }
  await w.run('notificationclick', { notification: { close() {}, data: w.shown[0].options.data } });
  assert.deepEqual(w.opened, ['https://app.invalid/notifications/open?id=7']);
});

test('09-A-1 service worker: a browser that rejects vibrate still shows the same notification once', async () => {
  const w = loadWorker({ rejectVibrate: true });
  await w.run('push', { data: { json: () => messages.buildPushPayload({ notificationId: 9, typeCode: 'sales.payment_mismatch', lang: 'ko' }) } });
  await w.run('push', { data: { json: () => { throw new Error('bad'); } } });
  assert.equal(w.attempts.length, 4);
  assert.deepEqual(w.shown.map(s => [s.title, s.options.tag, s.options.renotify, 'vibrate' in s.options]), [
    ['POS 결제 불일치', 'baba-n-9', false, false],
    ['BABA', 'baba-notification', false, false]]);
});
