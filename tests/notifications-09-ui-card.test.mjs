// BABA-NOTIFICATION-09-UI-FINAL: two-line card text ("area - type" / key fact) for the 7 approved types,
// built only from the stored title/body. Inputs mirror the writers' exact KO/VI wording; anything else
// must fall back to the original title and body unchanged.
import assert from 'node:assert/strict';
import test from 'node:test';
import { notificationCardText } from '../lib/notifications/card.ts';
import { loadTs } from './helpers/sales-auth-harness.mjs';

// The real POS shortage writer (its DB/server imports are inert stubs; only the pure builder is used).
const { buildShortageNotification } = loadTs('lib/notifications/pos-deduction-shortage.ts');

const item = (typeCode, titleKo, titleVi, bodyKo, bodyVi) => ({ typeCode, titleKo, titleVi, bodyKo, bodyVi });
const both = (source) => ['ko', 'vi'].map(lang => { const c = notificationCardText(source, lang); return [c.label, c.detail, c.summarized]; });

test('leave request: name · date (KO YY-MM-DD, VI DD/MM/YYYY); reopened is a separate label', () => {
  const body = (name, date) => [`${name} · ${date}\n휴무 신청이 승인 대기 중입니다.`, `${name} · ${date}\nĐơn nghỉ đang chờ duyệt.`];
  assert.deepEqual(both(item('attendance.leave_request_pending', '새로운 휴무 신청', 'Có đơn xin nghỉ mới', ...body('tú', '2026-12-22'))), [
    ['근태 - 휴무신청', 'tú · 26-12-22', true], ['Chấm công - Đơn xin nghỉ', 'tú · 22/12/2026', true]]);
  assert.deepEqual(both(item('attendance.leave_request_pending', '휴무 승인 취소 · 재확인 필요', 'Đơn nghỉ cần duyệt lại', ...body('Nguyễn Thị Thanh', '2027-01-05'))), [
    ['근태 - 휴무 재확인', 'Nguyễn Thị Thanh · 27-01-05', true], ['Chấm công - Duyệt lại đơn nghỉ', 'Nguyễn Thị Thanh · 05/01/2027', true]]);
  // A name containing the separator keeps every character (only the trailing date is re-ordered).
  const long = 'Trần · Văn Một Hai Ba Bốn Năm Sáu Bảy Tám Chín Mười Mười Một';
  assert.equal(notificationCardText(item('attendance.leave_request_pending', '새로운 휴무 신청', 'Có đơn xin nghỉ mới', ...body(long, '2026-12-31')), 'ko').detail, `${long} · 26-12-31`);
});

test('supplier, sales, projection, POS leader view and reserve: label + key fact from the writer text', () => {
  assert.deepEqual(both(item('partner.supplier_registration_pending', '거래처 등록대기', 'Nhà cung cấp chờ đăng ký',
    'Chợ Bến Thành · A · 거래처 등록을 확인해 주세요.', 'Chợ Bến Thành · A · Vui lòng kiểm tra đăng ký.')), [
    ['거래처 - 등록대기', 'Chợ Bến Thành · A', true], ['Nhà cung cấp - Chờ đăng ký', 'Chợ Bến Thành · A', true]]);
  assert.deepEqual(both(item('sales.payment_mismatch', 'POS 결제 불일치', 'Thanh toán POS không khớp',
    '영수증의 결제 내역을 확인해 주세요.', 'Vui lòng kiểm tra thanh toán trên hóa đơn.')), [
    ['매출 - POS 결제 불일치', '영수증의 결제 내역을 확인해 주세요.', true], ['Doanh thu - Thanh toán POS không khớp', 'Vui lòng kiểm tra thanh toán trên hóa đơn.', true]]);
  assert.deepEqual(both(item('sales.business_day_close_blocked', '영업 마감 확인 필요', 'Cần kiểm tra chốt ngày',
    '해당 영업일의 마감 상태를 확인해 주세요.', 'Vui lòng kiểm tra trạng thái chốt ngày.')), [
    ['매출 - 영업 마감', '해당 영업일의 마감 상태를 확인해 주세요.', true], ['Doanh thu - Chốt ngày', 'Vui lòng kiểm tra trạng thái chốt ngày.', true]]);
  assert.deepEqual(both(item('ledger.inventory_projection_failed', '입고 장부 반영 실패', 'Không thể ghi sổ phiếu nhập',
    '장부내역에서 해당 입고를 확인해 주세요.', 'Vui lòng kiểm tra phiếu nhập trong sổ.')), [
    ['장부 - 입고 반영 실패', '장부내역에서 해당 입고를 확인해 주세요.', true], ['Sổ sách - Ghi sổ phiếu nhập thất bại', 'Vui lòng kiểm tra phiếu nhập trong sổ.', true]]);
  assert.deepEqual(both(item('inventory.pos_deduction_pending', '담당 파트 POS 재고 미차감', 'POS chưa trừ kho của bộ phận',
    '월간매출에서 담당 파트의 재고차감 현황을 확인하세요.', 'Xem tình trạng trừ kho của bộ phận trong doanh thu tháng.')), [
    ['POS 재고 미차감', '월간매출에서 담당 파트의 재고차감 현황을 확인하세요.', true], ['POS chưa trừ kho', 'Xem tình trạng trừ kho của bộ phận trong doanh thu tháng.', true]]);
  assert.deepEqual(both(item('ledger.reserve_allocation_pending', '준비금 확정대기', 'Khoản dự phòng chờ xác nhận',
    '임대료 준비금 · 2027-01 · 60,000,000\n예정 배정을 확정하거나 건너뛰어 주세요.',
    '임대료 준비금 · 2027-01 · 60,000,000\nVui lòng xác nhận hoặc bỏ qua khoản phân bổ dự kiến.')), [
    ['장부 - 준비금 확정대기', '임대료 준비금 · 2027-01 · 60,000,000', true], ['Sổ sách - Dự phòng chờ xác nhận', '임대료 준비금 · 01/2027 · 60,000,000', true]]);
});

test('POS shortage (real TS writer): paid at, table, item; the shortage and the stock of that moment; how many more', () => {
  const written = buildShortageNotification({ receiptId: 77, businessDate: '2026-12-20', refNo: 'R-0077', items: [
    { inventoryItemId: 1, inventoryItemName: 'Bia Tiger', inventoryUnit: 'lon', requiredQuantity: 3, currentQuantity: 1, shortageQuantity: 2, posItemNames: ['Tiger'] },
  ] });
  const ko = notificationCardText(written, 'ko'); const vi = notificationCardText(written, 'vi');
  assert.deepEqual([ko.label, ko.detail], ['POS 재고 미차감', '결제시각 확인 불가 · 테이블 미확인 · Bia Tiger\n최초 부족 기록 없음 · 최신 부족 2 lon / 재고 1 lon']);
  assert.deepEqual([vi.label, vi.detail], ['POS chưa trừ kho', 'Chưa rõ giờ thanh toán · Chưa rõ bàn · Bia Tiger\nKhông có số thiếu ban đầu · Thiếu mới nhất 2 lon / tồn 1 lon']);
  // 10E-UI: the table of the receipt, unknown when the DB does not know it; the shortage itself is the emphasis.
  const table = t => ({ ...written, detail: { source: 'pos', table: t, items: null } });
  assert.deepEqual(['ko', 'vi'].map(l => notificationCardText(table('BAR9'), l).detail.split('\n')[0]), ['결제시각 확인 불가 · BAR9 · Bia Tiger', 'Chưa rõ giờ thanh toán · BAR9 · Bia Tiger']);
  assert.deepEqual(['ko', 'vi'].map(l => notificationCardText({ ...written, detail: null }, l).detail.split('\n')[0]), ['결제시각 확인 불가 · 테이블 미확인 · Bia Tiger', 'Chưa rõ giờ thanh toán · Chưa rõ bàn · Bia Tiger']);
  assert.deepEqual([ko, vi].map(c => c.detail.slice(...c.emphasis)), ['최신 부족 2 lon', 'Thiếu mới nhất 2 lon']);
  // 10E: more items = the first one and a count; the stock of that moment is never shown as if it were current.
  const shortage = n => ({ inventoryItemId: n, inventoryItemName: `Rượu (chai): ${n}`, inventoryUnit: 'chai', requiredQuantity: 5, currentQuantity: 1, shortageQuantity: 4, posItemNames: ['Set / A'] });
  for (const count of [2, 3, 5]) {
    const many = buildShortageNotification({ receiptId: 77, businessDate: '2026-12-20', refNo: 'R-0077', items: Array.from({ length: count }, (_, i) => shortage(i + 1)) });
    assert.deepEqual([notificationCardText(many, 'ko').detail, notificationCardText(many, 'vi').detail], [`결제시각 확인 불가 · 테이블 미확인 · Rượu (chai): 1 외 ${count - 1}개\n최초 부족 기록 없음 · 최신 부족 4병 / 재고 1병`,
      `Chưa rõ giờ thanh toán · Chưa rõ bàn · Rượu (chai): 1 và ${count - 1} mặt hàng khác\nKhông có số thiếu ban đầu · Thiếu mới nhất 4 chai / tồn 1 chai`]);
    assert.ok(!/현재|hiện có|영업일|영수증|R-0077/.test(notificationCardText(many, 'ko').detail + notificationCardText(many, 'vi').detail));
  }
  const none = buildShortageNotification({ receiptId: 77, businessDate: null, refNo: 'R-0077', items: [] });
  assert.deepEqual([notificationCardText(none, 'ko').label, notificationCardText(none, 'ko').detail.split('\n').length], ['POS 재고 미차감', 2]);
  // UI-QA-FIX-03, notification 71 as stored in production: paid 21:30, observed 21:45 (its own time is elsewhere on the card).
  const real = { ...buildShortageNotification({ receiptId: 9782, businessDate: '2026-12-30', refNo: '2601008426', items: [{ inventoryItemId: 48, inventoryItemName: 'Glenallachie 15', inventoryUnit: 'Chai',
    requiredQuantity: 1, currentQuantity: 0.71, shortageQuantity: 0.29, posItemNames: ['[P16] rượu whisky glenallchie 15'] }] }), firstObservedAt: '2026-12-30T14:45:31.803Z', paidAt: '2026-12-30T14:30:04.377+00:00' };
  const named = (name, shortage, extra = {}) => ({ ...real, detail: { source: 'pos', table: '4', itemCount: 1, items: [{ name, unit: 'Chai', shortage }] }, ...extra });
  const shown = source => ['ko', 'vi'].map(l => notificationCardText(source, l).detail);
  assert.deepEqual(shown(named('Glenallachie 15', 0.29)), ['21:30 · 4번 테이블 · Glenallachie 15\n최초 부족 기록 없음 · 최신 부족 0.29병 / 재고 0.71병', '21:30 · Bàn 4 · Glenallachie 15\nKhông có số thiếu ban đầu · Thiếu mới nhất 0.29 Chai / tồn 0.71 Chai']);
  assert.deepEqual(shown(named('Glenallachie 15', 0.29, { status: 'resolved' })), shown(named('Glenallachie 15', 0.29)), 'its history says the same');
  // Paid on another day than the notification: with its day. The local day, not the UTC one.
  assert.deepEqual(shown(named('Glenallachie 15', 0.29, { paidAt: '2026-12-29T17:05:00Z' })).map(d => d.split(' · ')[0]), ['00:05', '00:05']);
  assert.deepEqual(shown(named('Glenallachie 15', 0.29, { paidAt: '2026-12-29T16:58:00Z' })).map(d => d.split(' · ')[0]), ['12/29 23:58', '29/12 23:58']);
  for (const paidAt of [null, undefined, 'x']) assert.ok(shown(named('Glenallachie 15', 0.29, { paidAt }))[0].startsWith('결제시각 확인 불가 · 4번 테이블'));
  // The stored stock is of another item, another shortage, or does not add up: said so, never a guess.
  const unknown = ['최초 부족 기록 없음 · 최신 부족 0.29병', 'Không có số thiếu ban đầu · Thiếu mới nhất 0.29 Chai'];
  assert.deepEqual(shown(named('Macallan 12', 0.29)).map(d => d.split('\n')[1]), unknown);
  assert.equal(shown(named('Glenallachie 15', 0.3))[0].split('\n')[1], '최초 부족 기록 없음 · 최신 부족 0.3병');
  assert.deepEqual(shown(named('Glenallachie 15', 0.29, { bodyKo: real.bodyKo.replace('현재 0.71', '현재 0.9'), bodyVi: real.bodyVi.replace('tồn 0.71', 'tồn 0.9') })).map(d => d.split('\n')[1]), unknown);
  const longName = 'Rượu vang đỏ Château Lafite Rothschild Pauillac Premier Cru Classé 750ml';
  const longItem = { ...buildShortageNotification({ receiptId: 1, businessDate: '2026-12-30', refNo: 'R', items: [{ inventoryItemId: 1, inventoryItemName: longName, inventoryUnit: 'Chai', requiredQuantity: 1200, currentQuantity: 100.5, shortageQuantity: 1099.5, posItemNames: [] }] }),
    detail: { source: 'pos', table: 'BAR9', itemCount: 1, items: [{ name: longName, unit: 'Chai', shortage: 1099.5 }] } };
  assert.ok(shown(longItem)[0].endsWith(`· BAR9 · ${longName}\n최초 부족 기록 없음 · 최신 부족 1,099.5병 / 재고 100.5병`), 'the stored text has the name cut at 40 characters');
  // A body clipped at 500 chars loses the closing line: shown unchanged, nothing dropped.
  const clipped = { ...written, bodyKo: written.bodyKo.split('\n').slice(0, 2).join('\n') + '…' };
  assert.deepEqual(notificationCardText(clipped, 'ko'), { label: written.titleKo, detail: clipped.bodyKo, summarized: false });
});

test('unknown wording, old formats, test/unknown types and missing bodies fall back to title/body unchanged', () => {
  const cases = [
    item('attendance.leave_request_pending', '휴무 신청', 'Đơn nghỉ', 'tú · 2026-12-22\n휴무 신청이 승인 대기 중입니다.', 'x'), // other title
    item('attendance.leave_request_pending', '새로운 휴무 신청', 'Có đơn xin nghỉ mới', 'tú · 22/12/2026\n휴무 신청이 승인 대기 중입니다.', 'tú'), // other date form
    item('attendance.leave_request_pending', '새로운 휴무 신청', 'Có đơn xin nghỉ mới', 'tú · 2026-12-22', 'tú'), // no 2nd line
    item('partner.supplier_registration_pending', '거래처 등록대기', 'Nhà cung cấp chờ đăng ký', ' · 거래처 등록을 확인해 주세요.', ''), // empty name
    item('sales.payment_mismatch', 'POS 결제 불일치', 'Thanh toán POS không khớp', '결제 확인 필요', null), // other body
    item('ledger.reserve_allocation_pending', '준비금 확정대기', 'Khoản dự phòng chờ xác nhận', '준비금 · 2027-01\n예정 배정을 확정하거나 건너뛰어 주세요.', null), // no amount
    item('system.qa_alert', 'QA 알림', 'QA thông báo', '본문', 'Nội dung'),
    item('inventory.pos_deduction_pending', '재고 부족', 'Thiếu', null, null),
  ];
  for (const source of cases) for (const lang of ['ko', 'vi']) {
    const title = lang === 'vi' ? source.titleVi : source.titleKo; const body = lang === 'vi' ? source.bodyVi : source.bodyKo;
    assert.deepEqual(notificationCardText(source, lang), { label: title, detail: body || null, summarized: false }, `${source.typeCode} ${lang}`);
  }
});

test('the summarized wording is the wording the SQL writers actually store (KO and VI)', async () => {
  const { readFileSync } = await import('node:fs');
  const sql = f => readFileSync(`supabase/migrations/${f}`, 'utf8');
  const expect = {
    '20261204180000_attendance_leave_work_notifications.sql': ["'새로운 휴무 신청'", "'Có đơn xin nghỉ mới'", "'휴무 승인 취소 · 재확인 필요'",
      "'Đơn nghỉ cần duyệt lại'", "v_name || ' · ' || r.work_date || E'\\n휴무 신청이 승인 대기 중입니다.'", "E'\\nĐơn nghỉ đang chờ duyệt.'"],
    '20261206120638_supplier_alias_work_notifications.sql': ["'titleKo','거래처 등록대기','titleVi','Nhà cung cấp chờ đăng ký'",
      "||' · 거래처 등록을 확인해 주세요.'", "||' · Vui lòng kiểm tra đăng ký.'"],
    '20261210074916_sales_work_notifications.sql': ["'titleKo','POS 결제 불일치','titleVi','Thanh toán POS không khớp'",
      "'bodyKo','영수증의 결제 내역을 확인해 주세요.','bodyVi','Vui lòng kiểm tra thanh toán trên hóa đơn.'",
      "'titleKo','영업 마감 확인 필요','titleVi','Cần kiểm tra chốt ngày'",
      "'bodyKo','해당 영업일의 마감 상태를 확인해 주세요.','bodyVi','Vui lòng kiểm tra trạng thái chốt ngày.'"],
    '20261206102535_ledger_inventory_projection_work_notifications.sql': ["'titleKo','입고 장부 반영 실패','titleVi','Không thể ghi sổ phiếu nhập'",
      "'bodyKo','장부내역에서 해당 입고를 확인해 주세요.','bodyVi','Vui lòng kiểm tra phiếu nhập trong sổ.'"],
    '20261204153851_pos_inventory_work_status.sql': ["'담당 파트 POS 재고 미차감'", "'POS chưa trừ kho của bộ phận'",
      "'월간매출에서 담당 파트의 재고차감 현황을 확인하세요.'", "'Xem tình trạng trừ kho của bộ phận trong doanh thu tháng.'"],
    '20261219094044_ledger_reserve_work_notifications.sql': ["'titleKo','준비금 확정대기','titleVi','Khoản dự phòng chờ xác nhận'",
      "v_name || ' · ' || to_char(a.scheduled_month,'YYYY-MM') || ' · ' || v_amount", "E'\\n예정 배정을 확정하거나 건너뛰어 주세요.'",
      "E'\\nVui lòng xác nhận hoặc bỏ qua khoản phân bổ dự kiến.'", "to_char(round(a.planned_amount),'FM999,999,999,999,990')"],
  };
  for (const [file, needles] of Object.entries(expect)) for (const needle of needles) assert.ok(sql(file).includes(needle), `${file}: ${needle}`);
});

// 09-EXPANSION: the wording of notification_private.work_eval (20261221150929), KO/VI.
test('09-EXPANSION work types: area label + key fact; fixed instruction line dropped; other wording falls back', () => {
  assert.deepEqual(both(item('attendance.early_leave_review', '조퇴 검토', 'Xem xét về sớm',
    'Khoi · 2026-12-20 · 45분\n조퇴 기록을 검토해 주세요.', 'Khoi · 2026-12-20 · 45 phút\nVui lòng xem xét lượt về sớm.')), [
    ['근태 - 조퇴 판정 검토', 'Khoi · 26-12-20 · 45분', true], ['Chấm công - Xét duyệt về sớm', 'Khoi · 20/12/2026 · 45 phút', true]]);
  // UI-QA: an open card shows the minutes judged now, or the stored ones as those of the event; a resolved one keeps them.
  const early = status => ({ ...item('attendance.early_leave_review', '조퇴 검토', 'Xem xét về sớm',
    'Khoi · 2026-12-20 · 45분\n조퇴 기록을 검토해 주세요.', 'Khoi · 2026-12-20 · 45 phút\nVui lòng xem xét lượt về sớm.'), status });
  assert.deepEqual(both(early('open')).map(c => c[1]), ['Khoi · 12/20 · 알림 당시 조퇴 45분', 'Khoi · 20/12 · Lúc báo: về sớm 45 phút']);
  assert.deepEqual(both({ ...early('open'), current: { kind: 'early_leave', minutes: 240 } }).map(c => c[1]), ['Khoi · 12/20 · 조퇴 4시간', 'Khoi · 20/12 · Về sớm 4 giờ']);
  assert.deepEqual(both(early('resolved')).map(c => c[1]), ['Khoi · 26-12-20 · 45분', 'Khoi · 20/12/2026 · 45 phút']);
  assert.deepEqual(both(item('attendance.missing_checkout', '미퇴근', 'Chưa chấm công ra',
    'Khoi · 2026-12-20\n퇴근 기록을 확인해 주세요.', 'Khoi · 2026-12-20\nVui lòng kiểm tra giờ ra.')), [
    ['근태 - 미퇴근 확인', 'Khoi · 26-12-20', true], ['Chấm công - Xác nhận thiếu giờ ra', 'Khoi · 20/12/2026', true]]);
  assert.deepEqual(both(item('ledger.inventory_purchase_pending', '입고 확정대기', 'Phiếu nhập chờ xác nhận',
    '맥주 · 2026-12-19\n장부내역에서 입고를 확정해 주세요.', 'Bia · 2026-12-19\nVui lòng xác nhận phiếu nhập trong sổ.')), [
    ['장부 - 입고 확정대기', '맥주 · 26-12-19', true], ['Sổ sách - Phiếu nhập chờ xác nhận', 'Bia · 19/12/2026', true]]);
  // 10B: one name for the whole type. The purchase source check keeps its stored title and text; the ledger
  // comparison writes the new title with the facts themselves.
  const purchaseItem = (ko, vi) => item('ledger.inventory_purchase_review', '입고 장부 검토 필요', 'Cần kiểm tra sổ nhập kho', ko, vi);
  const ledgerItem = (ko, vi) => item('ledger.inventory_purchase_review', '장부 검토 필요', 'Cần kiểm tra sổ sách', ko, vi);
  const reviewLabels = ['장부 검토 필요', 'Cần kiểm tra sổ sách'];
  assert.deepEqual(both(purchaseItem('맥주 · 2026-12-19 · 입고 원본 불일치\n장부내역에서 입고 내용을 검토해 주세요.',
    'Bia · 2026-12-19 · Phiếu nhập gốc không khớp\nVui lòng kiểm tra nội dung phiếu nhập trong sổ.')), [
    [reviewLabels[0], '맥주 · 26-12-19 · 입고 원본 불일치', true], [reviewLabels[1], 'Bia · 19/12/2026 · Phiếu nhập gốc không khớp', true]]);
  for (const [ko, vi] of [
    ['일반 운영경비 미반영\n시트 2,200,000₫ / APP 미확인', 'Chi phí vận hành · Chưa ghi sổ\nSheet 2,200,000₫ / APP chưa xác định'],
    ['OK Mart · 금액 불일치\n시트 2,500,000₫ / APP 2,300,000₫ · 차액 +200,000₫', 'OK Mart · Lệch số tiền\nSheet 2,500,000₫ / APP 2,300,000₫ · Lệch +200,000₫'],
    ['장부 검산 미완료\n실패 단계: 회계시트 조회 · 응답 시간 초과', 'Chưa đối chiếu xong sổ\nBước lỗi: Đọc sheet kế toán · quá thời gian'],
    ['장부 검산 미완료\n미완료 단계: 회계시트 정리', 'Chưa đối chiếu xong sổ\nBước chưa xong: chốt sheet kế toán'],
    ['카드 입금·정산 자동 기표 실패\n자동 기표: 실패', 'Tiền thẻ · Tự ghi sổ lỗi\nTự ghi sổ: thất bại'],
  ]) assert.deepEqual(both(ledgerItem(`2026-12-22 · ${ko}`, `2026-12-22 · ${vi}`)), [
    [reviewLabels[0], `12/22 · ${ko}`, true], [reviewLabels[1], `22/12 · ${vi}`, true]]);
  for (const [, , summarized] of both(ledgerItem('OK Mart\n시트 1₫ / APP 2₫', 'OK Mart\nSheet 1₫ / APP 2₫'))) assert.equal(summarized, false, 'other wording is shown as written');
  assert.deepEqual(both(item('inventory.low_stock', '재고 부족', 'Tồn kho thấp',
    '맥주\n알림 시 2 병 · 기준 5 병', 'Bia\nLúc thông báo 2 chai · Mức tối thiểu 5 chai')), [
    ['재고 - 재고 부족', '맥주 · 알림 시 2 병 · 기준 5 병', true], ['Tồn kho - Tồn kho thấp', 'Bia · Lúc thông báo 2 chai · Mức tối thiểu 5 chai', true]]);
  // The stock as it is now (old wording) is not this card's wording: shown unchanged.
  for (const [, , summarized] of both(item('inventory.low_stock', '재고 부족', 'Tồn kho thấp',
    '맥주\n현재 2 병 · 기준 5 병', 'Bia\nHiện có 2 chai · Mức tối thiểu 5 chai'))) assert.equal(summarized, false);
  assert.deepEqual(both(item('sales.pos_unpaid_long', 'POS 장기 미결제', 'POS chưa thanh toán lâu',
    '영업일 2026-12-20 · 영수증 R-1 · 350,000\n30분 이상 결제되지 않은 영수증을 확인해 주세요.',
    'Ngày kinh doanh 2026-12-20 · Hóa đơn R-1 · 350,000\nVui lòng kiểm tra hóa đơn chưa thanh toán quá 30 phút.')), [
    ['매출 - POS 장기 미결제', '영업일 2026-12-20 · 영수증 R-1 · 350,000', true],
    ['Doanh thu - POS chưa thanh toán lâu', 'Ngày kinh doanh 2026-12-20 · Hóa đơn R-1 · 350,000', true]]);
  assert.deepEqual(both(item('partner.supplier_payment_unconfirmed', '결제 미확인', 'Chưa xác nhận thanh toán',
    'Chợ A · 2026-12-18 · 알림 시 잔액 120,000\n미납금 현황의 기타에서 결제를 확인해 주세요.',
    'Chợ A · 2026-12-18 · Còn nợ lúc thông báo 120,000\nVui lòng kiểm tra thanh toán ở mục Khác của công nợ.')), [
    ['거래처 - 결제 미확인', 'Chợ A · 26-12-18 · 알림 시 잔액 120,000', true], ['Nhà cung cấp - Chưa xác nhận thanh toán', 'Chợ A · 18/12/2026 · Còn nợ lúc thông báo 120,000', true]]);
  // 09-EXPANSION-REFINE: one card per supplier (the wording above stays for past events).
  assert.deepEqual(both(item('partner.supplier_payment_unconfirmed', '거래처 결제 확인 필요', 'Cần xác nhận thanh toán NCC',
    'Kim Dung Hàng Buồm · 알림 시 5건 · 잔액 3,270,000₫\n미납금 현황의 기타에서 결제를 확인해 주세요.',
    'Kim Dung Hàng Buồm · Lúc báo 5 phiếu · nợ 3,270,000₫\nVui lòng kiểm tra thanh toán ở mục Khác của công nợ.')), [
    ['거래처 - 결제 미확인', 'Kim Dung Hàng Buồm · 당시 5건 · 3,270,000₫', true],
    ['NCC - Chưa xác nhận thanh toán', 'Kim Dung Hàng Buồm · Lúc báo 5 phiếu · 3,270,000₫', true]]);
  // UI-QA: an open event shows what is unpaid now; not read = said so, with the earlier values as such.
  const supplier = current => both({ ...item('partner.supplier_payment_unconfirmed', '거래처 결제 확인 필요', 'Cần xác nhận thanh toán NCC',
    'Wow Spirit · 알림 시 5건 · 잔액 3,270,000₫\n미납금 현황의 기타에서 결제를 확인해 주세요.',
    'Wow Spirit · Lúc báo 5 phiếu · nợ 3,270,000₫\nVui lòng kiểm tra thanh toán ở mục Khác của công nợ.'), status: 'open', current }).map(c => c[1]);
  assert.deepEqual(supplier({ kind: 'supplier_payment', count: 4, amount: 2953000 }), ['Wow Spirit · 4건 · 2,953,000₫', 'Wow Spirit · 4 phiếu · 2,953,000₫']);
  // UI-QA-FIX-02: one purchase is named by its item, in the other language when this one has none, else counted; with what is unpaid now (FIX-03).
  const one = item => supplier({ kind: 'supplier_payment', count: 1, amount: 800000, item });
  assert.deepEqual(one({ ko: '젓가락', vi: 'Đũa' }), ['Wow Spirit · 젓가락 · 800,000₫', 'Wow Spirit · Đũa · 800,000₫']);
  assert.deepEqual(one({ ko: '', vi: 'Đũa' }), ['Wow Spirit · Đũa · 800,000₫', 'Wow Spirit · Đũa · 800,000₫']);
  assert.deepEqual(one({ ko: '젓가락', vi: '' }), ['Wow Spirit · 젓가락 · 800,000₫', 'Wow Spirit · 젓가락 · 800,000₫']);
  for (const none of [{ ko: '', vi: '' }, undefined]) assert.deepEqual(one(none), ['Wow Spirit · 1건 · 800,000₫', 'Wow Spirit · 1 phiếu · 800,000₫']);
  assert.deepEqual(supplier({ kind: 'supplier_payment', count: 0, amount: 0 }), ['Wow Spirit · 현재 확인 대상 없음', 'Wow Spirit · Hiện không có khoản cần xác nhận']);
  for (const unread of [null, undefined]) assert.deepEqual(supplier(unread), ['Wow Spirit · 현재 확인 불가 (알림 당시 5건)',
    'Wow Spirit · Chưa kiểm tra được hiện tại (Lúc báo 5 phiếu)']);
  const stock = (current, status = 'open') => both({ ...item('inventory.low_stock', '재고 부족', 'Tồn kho thấp', '진로\n알림 시 38 Chai · 기준 40 Chai', 'Jinro\nLúc thông báo 38 Chai · Mức tối thiểu 40 Chai'), status, current }).map(c => c[1]);
  const low = (quantity, unit) => ({ kind: 'low_stock', quantity, threshold: 40, unit });
  assert.deepEqual(stock(low(40, 'Chai')), ['진로 · 부족 기준 40병 / 현재 40병', 'Jinro · Mức tối thiểu 40 Chai / hiện có 40 Chai']);
  assert.deepEqual(stock(low(1.5, 'Keg')), ['진로 · 부족 기준 40 Keg / 현재 1.5 Keg', 'Jinro · Mức tối thiểu 40 Keg / hiện có 1.5 Keg']);
  assert.deepEqual(stock(null), ['진로 · 현재 재고 확인 불가 (알림 시 38 Chai · 기준 40 Chai)', 'Jinro · Chưa kiểm tra được tồn hiện tại (Lúc thông báo 38 Chai · Mức tối thiểu 40 Chai)']);
  assert.deepEqual(stock(low(40, 'Chai'), 'resolved'), ['진로 · 알림 시 38 Chai · 기준 40 Chai', 'Jinro · Lúc thông báo 38 Chai · Mức tối thiểu 40 Chai'], 'history keeps its stored facts');
  // Unexpected wording (other title, extra line) is shown unchanged.
  for (const source of [
    item('inventory.low_stock', '다른 제목', 'Khác', '맥주\n알림 시 2 병 · 기준 5 병', 'Bia\nLúc thông báo 2 chai · Mức tối thiểu 5 chai'),
    item('attendance.missing_checkout', '미퇴근', 'Chưa chấm công ra', 'Khoi · 2026-12-20\n다른 안내', 'Khoi · 2026-12-20\nKhác'),
  ]) for (const [, , summarized] of both(source)) assert.equal(summarized, false);
});
