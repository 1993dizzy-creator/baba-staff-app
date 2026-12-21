export const PAYMENT_REFRESH_MESSAGES = {
  ko: "지급 화면을 새로고침해 주세요. 기존 지급 요청이 있으면 새로고침 후 먼저 결과를 확인해 주세요.",
  vi: "Vui lòng tải lại trang thanh toán. Nếu có yêu cầu cũ, hãy kiểm tra kết quả trước khi ghi khoản mới.",
};

export function payablePaymentErrorMessage(code: string, vi: boolean): string {
  if (code === "INVALID_REQUEST_ID") return vi
    ? "Nhập UUID hợp lệ cho yêu cầu thanh toán."
    : "유효한 지급 요청 UUID를 입력해 주세요.";
  if (code === "PAYMENT_REQUEST_PENDING") return vi
    ? "Có yêu cầu thanh toán đang chờ. Hãy kiểm tra yêu cầu đó trước khi gửi yêu cầu khác."
    : "확인 대기 중인 지급 요청이 있습니다. 다른 요청을 보내기 전에 기존 요청을 확인해 주세요.";
  if (code === "PAYMENT_STATUS_UNAVAILABLE") return vi
    ? "Không thể tra cứu trạng thái thanh toán. Yêu cầu gốc vẫn được giữ nguyên."
    : "지급 상태를 조회하지 못했습니다. 원래 요청을 보존했습니다.";
  if (code === "PAYMENT_REFRESH_FAILED") return vi
    ? "Không thể làm mới sổ và công nợ. Yêu cầu gốc vẫn được giữ nguyên."
    : "장부와 미납금을 갱신하지 못해 원래 요청을 보존했습니다.";
  if (code === "IDEMPOTENCY_CONFLICT") return vi
    ? "UUID đã được dùng cho nội dung thanh toán khác. Hãy kiểm tra yêu cầu đã ghi."
    : "이 UUID는 다른 지급 내용에 사용됐습니다. 등록된 요청을 확인해 주세요.";
  if (code === "IDEMPOTENCY_KEY_REQUIRED") return PAYMENT_REFRESH_MESSAGES[vi ? "vi" : "ko"];
  if (code === "IDEMPOTENCY_STATE_INVALID") return vi
    ? "Cần kiểm tra bản ghi yêu cầu thanh toán. Không tạo yêu cầu mới; vui lòng liên hệ quản trị viên."
    : "지급 요청 기록을 확인해야 합니다. 새 요청을 만들지 말고 관리자에게 확인해 주세요.";
  // Existing load failures already contain localized text.
  if (!/^[A-Z_]+$/.test(code)) return code;
  return vi ? "Chưa xác nhận thanh toán. Hãy kiểm tra yêu cầu cũ nếu có."
    : "지급 결과를 확인하지 못했습니다. 기존 요청이 있으면 결과를 확인해 주세요.";
}
