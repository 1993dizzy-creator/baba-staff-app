// Lock-screen text for Web Push (01-B). Only fixed, generic KO/VI wording plus the type's generic
// name: never the event title/body, staff names, amounts, customers or receipt details. The
// payload is built from the type code and notification id alone, so sensitive event text cannot
// reach a lock screen even when a business writer puts it in the in-app body.

export const PUSH_PAYLOAD_VERSION = 1 as const;

const TYPE_NAMES: Record<string, { ko: string; vi: string }> = {
  "attendance.leave_request_pending": { ko: "휴무 신청 대기", vi: "Đơn nghỉ chờ duyệt" },
  "ledger.inventory_projection_failed": { ko: "입고 장부 반영 실패", vi: "Không thể ghi sổ phiếu nhập" },
  "ledger.reserve_allocation_pending": { ko: "준비금 확정대기", vi: "Khoản dự phòng chờ xác nhận" },
  "inventory.pos_deduction_pending": { ko: "POS 재고 미차감", vi: "POS chưa trừ kho" },
  "sales.payment_mismatch": { ko: "POS 결제 확인", vi: "Kiểm tra thanh toán POS" },
  "sales.business_day_close_blocked": { ko: "영업 마감 확인", vi: "Kiểm tra chốt ngày" },
};

export type PushPayload = {
  v: typeof PUSH_PAYLOAD_VERSION;
  tag: string;
  title: string;
  body: string;
  url: string;
  badge: number | null;
};

export function buildPushPayload(input: {
  notificationId: number; typeCode: string; lang: "ko" | "vi" | string; unreadCount?: number | null;
}): PushPayload {
  const lang = input.lang === "vi" ? "vi" : "ko";
  const name = TYPE_NAMES[input.typeCode]?.[lang];
  const title = lang === "vi" ? "Thông báo BABA" : "BABA 알림";
  const body = lang === "vi"
    ? (name ? `Có thông báo công việc mới: ${name}` : "Có thông báo công việc mới. Mở ứng dụng để xem.")
    : (name ? `새 업무 알림이 있습니다: ${name}` : "새 업무 알림이 있습니다. 앱에서 확인해주세요.");
  const badge = typeof input.unreadCount === "number" && Number.isSafeInteger(input.unreadCount) && input.unreadCount >= 0
    ? Math.min(input.unreadCount, 100) : null;
  return {
    v: PUSH_PAYLOAD_VERSION,
    tag: `baba-n-${input.notificationId}`,
    title,
    body,
    url: `/notifications/open?id=${input.notificationId}`,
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
