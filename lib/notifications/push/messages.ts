// Lock-screen text for Web Push (01-B). Only fixed, generic KO/VI wording plus the type's generic
// name: never the event title/body, staff names, amounts, customers or receipt details. The
// payload is built from the type code and notification id alone, so sensitive event text cannot
// reach a lock screen even when a business writer puts it in the in-app body.

export const PUSH_PAYLOAD_VERSION = 1 as const;

// 09-A-3 / 09-UI-FINAL: the title is only the short business type, so it is not cut off on a banner;
// the app itself is identified by the OS (app name and icon), so no "BABA ·" prefix. The body is one
// fixed, generic action sentence per type (still no names, amounts or receipt data).
const TYPE_TEXT: Record<string, { ko: { name: string; body: string }; vi: { name: string; body: string } }> = {
  "reservations.zalo_registered": {
    ko: { name: "신규 예약 등록", body: "새로 등록된 예약을 확인해 주세요." },
    vi: { name: "Đã đăng ký đặt bàn mới", body: "Vui lòng xem đặt bàn vừa được đăng ký." },
  },
  "reservations.inbox_review": {
    ko: { name: "예약 확인 필요", body: "Zalo 수신함에서 예약 요청을 확인해 주세요." },
    vi: { name: "Cần kiểm tra đặt bàn", body: "Vui lòng kiểm tra yêu cầu trong hộp thư Zalo." },
  },
  "attendance.leave_request_pending": {
    ko: { name: "휴무 신청", body: "새로운 휴무 신청을 확인해 주세요." },
    vi: { name: "Đơn xin nghỉ", body: "Vui lòng kiểm tra đơn xin nghỉ mới." },
  },
  "ledger.inventory_projection_failed": {
    ko: { name: "입고 반영 실패", body: "장부에 반영되지 않은 입고 내역을 확인해 주세요." },
    vi: { name: "Lỗi ghi sổ phiếu nhập", body: "Vui lòng kiểm tra phiếu nhập chưa được ghi sổ." },
  },
  "ledger.reserve_allocation_pending": {
    ko: { name: "준비금 확정대기", body: "확정이 필요한 준비금 배정을 확인해 주세요." },
    vi: { name: "Dự phòng chờ xác nhận", body: "Vui lòng kiểm tra khoản dự phòng cần xác nhận." },
  },
  "inventory.pos_deduction_pending": {
    ko: { name: "POS 재고 미차감", body: "재고 차감이 보류된 POS 판매를 확인해 주세요." },
    vi: { name: "POS chưa trừ kho", body: "Vui lòng kiểm tra đơn bán POS đang tạm dừng trừ kho." },
  },
  "sales.payment_mismatch": {
    ko: { name: "POS 결제 불일치", body: "결제 금액이 맞지 않는 POS 영수증을 확인해 주세요." },
    vi: { name: "Thanh toán POS lệch", body: "Vui lòng kiểm tra hóa đơn POS có số tiền thanh toán chưa khớp." },
  },
  "sales.business_day_close_blocked": {
    ko: { name: "영업 마감 확인", body: "영업 마감 상태를 확인해 주세요." },
    vi: { name: "Kiểm tra chốt ngày", body: "Vui lòng kiểm tra tình trạng chốt ngày." },
  },
  // 09-EXPANSION.
  "attendance.early_leave_review": {
    ko: { name: "조퇴 판정 검토", body: "검토가 필요한 조퇴 기록을 확인해 주세요." },
    vi: { name: "Xét duyệt về sớm", body: "Vui lòng kiểm tra lượt về sớm cần xem xét." },
  },
  "attendance.missing_checkout": {
    ko: { name: "미퇴근 확인", body: "퇴근 기록이 없는 근무를 확인해 주세요." },
    vi: { name: "Xác nhận thiếu giờ ra", body: "Vui lòng kiểm tra ca làm chưa có giờ ra." },
  },
  "ledger.inventory_purchase_review": {
    ko: { name: "장부 검토 필요", body: "확인이 필요한 장부 항목이 있습니다." },
    vi: { name: "Cần kiểm tra sổ sách", body: "Có mục sổ sách cần kiểm tra." },
  },
  "inventory.low_stock": {
    ko: { name: "재고 부족", body: "기준 수량 이하로 떨어진 재고를 확인해 주세요." },
    vi: { name: "Tồn kho thấp", body: "Vui lòng kiểm tra mặt hàng dưới mức tối thiểu." },
  },
  // 09-EXPANSION-REFINE: never the supplier, the items or an amount.
  "partner.supplier_registration_pending": {
    ko: { name: "거래처 등록대기", body: "확인이 필요한 거래처 등록 요청이 있습니다." },
    vi: { name: "NCC chờ đăng ký", body: "Có yêu cầu đăng ký nhà cung cấp cần kiểm tra." },
  },
  "partner.supplier_payment_unconfirmed": {
    ko: { name: "거래처 결제 확인 필요", body: "결제 확인이 필요한 거래처가 있습니다." },
    vi: { name: "Xác nhận trả tiền NCC", body: "Có nhà cung cấp cần xác nhận thanh toán." },
  },
  // 10E: never the employee, the minutes or the amount.
  "payroll.extra_work_review": {
    ko: { name: "추가근무 검토", body: "승인 또는 거절이 필요한 추가근무가 있습니다." },
    vi: { name: "Duyệt làm thêm giờ", body: "Có giờ làm thêm cần duyệt hoặc từ chối." },
  },
  // Never the customer, the product or the date.
  "bar.keeping_expiry": {
    ko: { name: "BAR 키핑 만료", body: "만료일 확인이 필요한 키핑이 있습니다." },
    vi: { name: "Hạn lưu giữ tại BAR", body: "Có hồ sơ lưu giữ cần kiểm tra hạn." },
  },
  "system.holiday_unprepared": {
    ko: { name: "공휴일 미준비", body: "저장되지 않은 BABA 공휴일을 준비해 주세요." },
    vi: { name: "Chưa chuẩn bị ngày lễ", body: "Vui lòng chuẩn bị ngày lễ BABA chưa được lưu." },
  },
};

/** 10E-UI: read and confirmed in the center itself (MANUAL_CHECK_TYPES), never on a ledger or stock screen. */
const CENTER_TYPES = new Set(["ledger.inventory_purchase_review", "inventory.pos_deduction_pending"]);

export type PushPayload = {
  v: typeof PUSH_PAYLOAD_VERSION;
  tag: string;
  title: string;
  body: string;
  url: string;
  badge: number | null;
};

export function buildPushPayload(input: {
  notificationId: number; typeCode: string; lang: "ko" | "vi" | string;
  /** 09-STATUS: visible unresolved count. Missing (DB without openCount) -> badge null: the icon badge is left as is. */
  openCount?: number | null;
}): PushPayload {
  const lang = input.lang === "vi" ? "vi" : "ko";
  const text = TYPE_TEXT[input.typeCode]?.[lang];
  // Unknown type: the previous generic wording (no type name).
  const title = text ? text.name : lang === "vi" ? "Thông báo BABA" : "BABA 알림";
  const body = text ? text.body
    : lang === "vi" ? "Có thông báo công việc mới. Mở ứng dụng để xem." : "새 업무 알림이 있습니다. 앱에서 확인해주세요.";
  const badge = typeof input.openCount === "number" && Number.isSafeInteger(input.openCount) && input.openCount >= 0
    ? Math.min(input.openCount, 100) : null;
  return {
    v: PUSH_PAYLOAD_VERSION,
    tag: `baba-n-${input.notificationId}`,
    title,
    body,
    url: CENTER_TYPES.has(input.typeCode) ? "/notifications" : `/notifications/open?id=${input.notificationId}`,
    badge,
  };
}

/** Owner/master device test (01B-TEST): fixed test-only text, no event, no business data. */
export const PUSH_TEST_TAG = "baba-test";
export const PUSH_TEST_TOPIC = "baba-test";
export const PUSH_TEST_ID = /^[A-Za-z0-9_-]{22}$/;

export function buildTestPushPayload(lang: "ko" | "vi" | string, testId: string): PushPayload & { test: string } {
  const vi = lang === "vi";
  return {
    v: PUSH_PAYLOAD_VERSION,
    tag: PUSH_TEST_TAG,
    title: vi ? "Thông báo thử BABA" : "BABA 테스트 알림",
    body: vi
      ? "Đây là thông báo đẩy thử. Nếu thấy thông báo này, thiết bị nhận bình thường."
      : "푸시 알림 테스트입니다. 이 알림이 보이면 이 기기 수신이 정상입니다.",
    url: "/notifications",
    badge: null,
    test: testId,
  };
}

/** Push service Topic (<= 32 URL-safe chars): a newer message for the same event replaces a queued one. */
export const pushTopic = (notificationId: number) => `n${notificationId}`;
