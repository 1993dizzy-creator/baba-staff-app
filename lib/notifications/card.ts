// BABA-NOTIFICATION-09-UI-FINAL: two-line card text for the notification center.
// Line 1 is "<area> - <type>", line 2 the event's key fact, both taken ONLY from the title/body the
// existing writers store (SQL notification_upsert_v2 callers and lib/notifications/pos-deduction-shortage.ts).
// A type is summarized only when its stored title AND body match the writer's exact format; any other
// text (older wording, unknown or test types, a clipped body) falls back to the original title and body,
// so nothing is guessed, fetched or dropped. The leave date is re-ordered for display only (no time zone math).

export type CardLang = "ko" | "vi";
export type NotificationCardText = { label: string; detail: string | null; summarized: boolean };
type CardSource = { typeCode: string; titleKo: string; titleVi: string; bodyKo: string | null; bodyVi: string | null; status?: string };

const LABELS = {
  leave: { ko: "근태 - 휴무신청", vi: "Chấm công - Đơn xin nghỉ" },
  leaveReopened: { ko: "근태 - 휴무 재확인", vi: "Chấm công - Duyệt lại đơn nghỉ" },
  supplier: { ko: "거래처 - 등록대기", vi: "Nhà cung cấp - Chờ đăng ký" },
  payment: { ko: "매출 - POS 결제 불일치", vi: "Doanh thu - Thanh toán POS không khớp" },
  close: { ko: "매출 - 영업 마감", vi: "Doanh thu - Chốt ngày" },
  pos: { ko: "POS 재고 미차감", vi: "POS chưa trừ kho" },
  projection: { ko: "장부 - 입고 반영 실패", vi: "Sổ sách - Ghi sổ phiếu nhập thất bại" },
  reserve: { ko: "장부 - 준비금 확정대기", vi: "Sổ sách - Dự phòng chờ xác nhận" },
  earlyLeave: { ko: "근태 - 조퇴 판정 검토", vi: "Chấm công - Xét duyệt về sớm" },
  missingCheckout: { ko: "근태 - 미퇴근 확인", vi: "Chấm công - Xác nhận thiếu giờ ra" },
  purchasePending: { ko: "장부 - 입고 확정대기", vi: "Sổ sách - Phiếu nhập chờ xác nhận" },
  ledgerReview: { ko: "장부 검토 필요", vi: "Cần kiểm tra sổ sách" },
  lowStock: { ko: "재고 - 재고 부족", vi: "Tồn kho - Tồn kho thấp" },
  posUnpaid: { ko: "매출 - POS 장기 미결제", vi: "Doanh thu - POS chưa thanh toán lâu" },
  supplierPaymentGroup: { ko: "거래처 - 결제 확인 필요", vi: "NCC - Cần xác nhận trả tiền" },
  extraWork: { ko: "급여 - 추가근무 검토", vi: "Lương - Duyệt làm thêm giờ" },
  supplierPayment: { ko: "거래처 - 결제 미확인", vi: "Nhà cung cấp - Chưa xác nhận thanh toán" },
} as const;

// Writer wording (KO / VI), kept byte-for-byte with the producers.
const LEAVE = {
  title: { ko: "새로운 휴무 신청", vi: "Có đơn xin nghỉ mới" },
  titleReopened: { ko: "휴무 승인 취소 · 재확인 필요", vi: "Đơn nghỉ cần duyệt lại" },
  line2: { ko: "휴무 신청이 승인 대기 중입니다.", vi: "Đơn nghỉ đang chờ duyệt." },
};
const SUPPLIER = { title: { ko: "거래처 등록대기", vi: "Nhà cung cấp chờ đăng ký" },
  suffix: { ko: " · 거래처 등록을 확인해 주세요.", vi: " · Vui lòng kiểm tra đăng ký." } };
const FIXED: Record<string, { label: keyof typeof LABELS; title: Record<CardLang, string>; body: Record<CardLang, string> }[]> = {
  "sales.payment_mismatch": [{ label: "payment", title: { ko: "POS 결제 불일치", vi: "Thanh toán POS không khớp" },
    body: { ko: "영수증의 결제 내역을 확인해 주세요.", vi: "Vui lòng kiểm tra thanh toán trên hóa đơn." } }],
  "sales.business_day_close_blocked": [{ label: "close", title: { ko: "영업 마감 확인 필요", vi: "Cần kiểm tra chốt ngày" },
    body: { ko: "해당 영업일의 마감 상태를 확인해 주세요.", vi: "Vui lòng kiểm tra trạng thái chốt ngày." } }],
  "ledger.inventory_projection_failed": [{ label: "projection", title: { ko: "입고 장부 반영 실패", vi: "Không thể ghi sổ phiếu nhập" },
    body: { ko: "장부내역에서 해당 입고를 확인해 주세요.", vi: "Vui lòng kiểm tra phiếu nhập trong sổ." } }],
  // Leader read-time projection of a POS deduction event (20261204153851).
  "inventory.pos_deduction_pending": [{ label: "pos", title: { ko: "담당 파트 POS 재고 미차감", vi: "POS chưa trừ kho của bộ phận" },
    body: { ko: "월간매출에서 담당 파트의 재고차감 현황을 확인하세요.", vi: "Xem tình trạng trừ kho của bộ phận trong doanh thu tháng." } }],
};
const POS_SHORTAGE = {
  title: { ko: "재고 부족으로 POS 영수증 미차감", vi: "Hóa đơn POS chưa trừ kho do thiếu hàng" },
  first: { ko: /^영업일 (?:(\d{4})-(\d{2})-(\d{2})|-) · (영수증 \S.*)$/, vi: /^Ngày kinh doanh (?:(\d{4})-(\d{2})-(\d{2})|-) · (Hóa đơn \S.*)$/ },
  item: { ko: /^(\S.*): 필요 .+ \/ 현재 .+ \(부족 ([^()]+)\)(?: · 상품 .+)?$/, vi: /^(\S.*): cần .+ \/ tồn .+ \(thiếu ([^()]+)\)(?: · Món .+)?$/ },
  more: { ko: /^외 (\d+)개 품목$/, vi: /^và (\d+) mặt hàng khác$/ },
  noItem: { ko: "재고 부족으로 차감하지 못했습니다.", vi: "Không thể trừ kho do thiếu hàng." },
  last: { ko: "재고를 확인하고 입고 또는 재고차감 확인 화면에서 처리해 주세요.",
    vi: "Vui lòng kiểm tra tồn kho và xử lý bằng cách nhập hàng hoặc tại màn hình kiểm tra trừ kho." },
};
const RESERVE = { title: { ko: "준비금 확정대기", vi: "Khoản dự phòng chờ xác nhận" },
  line2: { ko: "예정 배정을 확정하거나 건너뛰어 주세요.", vi: "Vui lòng xác nhận hoặc bỏ qua khoản phân bổ dự kiến." } };

// 09-EXPANSION work types (20261221150929 notification_private.work_eval): fixed title + fixed last line.
type WorkCard = { label: keyof typeof LABELS; title: Record<CardLang, string>; last: Record<CardLang, string>; dated?: boolean };
const WORK: Record<string, WorkCard> = {
  "attendance.early_leave_review": { label: "earlyLeave", title: { ko: "조퇴 검토", vi: "Xem xét về sớm" },
    last: { ko: "조퇴 기록을 검토해 주세요.", vi: "Vui lòng xem xét lượt về sớm." }, dated: true },
  "attendance.missing_checkout": { label: "missingCheckout", title: { ko: "미퇴근", vi: "Chưa chấm công ra" },
    last: { ko: "퇴근 기록을 확인해 주세요.", vi: "Vui lòng kiểm tra giờ ra." }, dated: true },
  "ledger.inventory_purchase_pending": { label: "purchasePending", title: { ko: "입고 확정대기", vi: "Phiếu nhập chờ xác nhận" },
    last: { ko: "장부내역에서 입고를 확정해 주세요.", vi: "Vui lòng xác nhận phiếu nhập trong sổ." }, dated: true },
  "ledger.inventory_purchase_review": { label: "ledgerReview", title: { ko: "입고 장부 검토 필요", vi: "Cần kiểm tra sổ nhập kho" },
    last: { ko: "장부내역에서 입고 내용을 검토해 주세요.", vi: "Vui lòng kiểm tra nội dung phiếu nhập trong sổ." }, dated: true },
  "sales.pos_unpaid_long": { label: "posUnpaid", title: { ko: "POS 장기 미결제", vi: "POS chưa thanh toán lâu" },
    last: { ko: "30분 이상 결제되지 않은 영수증을 확인해 주세요.", vi: "Vui lòng kiểm tra hóa đơn chưa thanh toán quá 30 phút." } },
  "payroll.extra_work_review": { label: "extraWork", title: { ko: "추가근무 검토", vi: "Duyệt làm thêm giờ" },
    last: { ko: "추가근무를 승인하거나 거절해 주세요.", vi: "Vui lòng duyệt hoặc từ chối giờ làm thêm." }, dated: true },
  "partner.supplier_payment_unconfirmed": { label: "supplierPayment", title: { ko: "결제 미확인", vi: "Chưa xác nhận thanh toán" },
    last: { ko: "미납금 현황의 기타에서 결제를 확인해 주세요.", vi: "Vui lòng kiểm tra thanh toán ở mục Khác của công nợ." }, dated: true },
};
// 10B: the review type covers the whole ledger. The purchase source check above keeps its stored title; the
// accounting-sheet comparison (20261223111500) writes its own, and its lines carry the facts themselves: date,
// work and cause; then sheet / APP (difference = sheet - APP), or the step of the check that failed.
const LEDGER_REVIEW = { title: { ko: "장부 검토 필요", vi: "Cần kiểm tra sổ sách" },
  first: /^(\d{4})-(\d{2})-(\d{2}) · (\S.*)$/,
  second: { ko: /^(?:시트 \S.* \/ APP|실패 단계:|미완료 단계:|자동 기표:) \S/, vi: /^(?:Sheet \S.* \/ APP|Bước lỗi:|Bước chưa xong:|Tự ghi sổ:) \S/ } };
// Low stock: line 1 the item, line 2 the stock when the notification was first decided, against the
// threshold (both kept: no fixed instruction). A snapshot, labelled so: never shown as the current stock.
const LOW_STOCK = { title: { ko: "재고 부족", vi: "Tồn kho thấp" }, second: { ko: /^알림 시 .+ · 기준 .+$/, vi: /^Lúc thông báo .+ · Mức tối thiểu .+$/ } };
const WORK_DATE = /(^|.* · )(\d{4})-(\d{2})-(\d{2})( · .*|$)/;

// 09-EXPANSION-REFINE: one notification per supplier; count and amount as when it was notified.
const SUPPLIER_PAYMENT = { title: { ko: "거래처 결제 확인 필요", vi: "Cần xác nhận thanh toán NCC" },
  last: { ko: "미납금 현황의 기타에서 결제를 확인해 주세요.", vi: "Vui lòng kiểm tra thanh toán ở mục Khác của công nợ." },
  first: { ko: /^\S.* · 알림 시 \d+건 · 잔액 [\d,.]+₫$/, vi: /^\S.* · Lúc báo \d+ phiếu · nợ [\d,.]+₫$/ } };

const LEAVE_LINE = /^(.+) · (\d{4})-(\d{2})-(\d{2})$/;
const RESERVE_LINE = /^(.+) · (\d{4})-(\d{2}) · (-?[\d,]+)$/;

function summarize(item: CardSource, lang: CardLang): { label: string; detail: string } | null {
  const title = lang === "vi" ? item.titleVi : item.titleKo;
  const body = lang === "vi" ? item.bodyVi : item.bodyKo;
  if (typeof body !== "string") return null;
  const lines = body.split("\n");
  if (item.typeCode === "partner.supplier_payment_unconfirmed" && title === SUPPLIER_PAYMENT.title[lang]) {
    return lines.length === 2 && lines[1] === SUPPLIER_PAYMENT.last[lang] && SUPPLIER_PAYMENT.first[lang].test(lines[0])
      ? { label: LABELS.supplierPaymentGroup[lang], detail: lines[0] } : null;
  }
  if (item.typeCode === "ledger.inventory_purchase_review" && title === LEDGER_REVIEW.title[lang]) {
    const match = lines.length === 2 && LEDGER_REVIEW.second[lang].test(lines[1]) ? LEDGER_REVIEW.first.exec(lines[0]) : null;
    if (!match) return null;
    return { label: LABELS.ledgerReview[lang],
      detail: `${lang === "vi" ? `${match[3]}/${match[2]}` : `${match[2]}/${match[3]}`} · ${match[4]}\n${lines[1]}` };
  }
  const work = WORK[item.typeCode];
  if (work) {
    if (title !== work.title[lang] || lines.length !== 2 || lines[1] !== work.last[lang] || !lines[0].trim()) return null;
    // Display order only, like the leave card: KO YY-MM-DD, VI DD/MM/YYYY.
    // A missing date ("-") keeps the line as written.
    const match = work.dated ? WORK_DATE.exec(lines[0]) : null;
    // 10D/10E: an open card with a direct decision shows the current minutes there, not the stored ones.
    const decided = item.typeCode === "attendance.early_leave_review" || item.typeCode === "payroll.extra_work_review";
    const suffix = decided && item.status === "open" ? "" : match?.[5] ?? "";
    const detail = match ? `${match[1]}${lang === "vi" ? `${match[4]}/${match[3]}/${match[2]}` : `${match[2].slice(2)}-${match[3]}-${match[4]}`}${suffix}` : lines[0];
    return { label: LABELS[work.label][lang], detail };
  }
  switch (item.typeCode) {
    case "inventory.low_stock": {
      if (title !== LOW_STOCK.title[lang] || lines.length !== 2 || !lines[0].trim() || !LOW_STOCK.second[lang].test(lines[1])) return null;
      return { label: LABELS.lowStock[lang], detail: `${lines[0]} · ${lines[1]}` };
    }
    case "attendance.leave_request_pending": {
      const reopened = title === LEAVE.titleReopened[lang];
      if (!reopened && title !== LEAVE.title[lang]) return null;
      const match = lines.length === 2 && lines[1] === LEAVE.line2[lang] ? LEAVE_LINE.exec(lines[0]) : null;
      if (!match) return null;
      const [, name, y, m, d] = match;
      // Display order only: KO YY-MM-DD, VI DD/MM/YYYY (the stored work_date is a plain date).
      const date = lang === "vi" ? `${d}/${m}/${y}` : `${y.slice(2)}-${m}-${d}`;
      return { label: LABELS[reopened ? "leaveReopened" : "leave"][lang], detail: `${name} · ${date}` };
    }
    case "partner.supplier_registration_pending": {
      const suffix = SUPPLIER.suffix[lang];
      if (title !== SUPPLIER.title[lang] || lines.length !== 1 || !body.endsWith(suffix)) return null;
      const name = body.slice(0, -suffix.length);
      return name.trim() ? { label: LABELS.supplier[lang], detail: name } : null;
    }
    case "ledger.reserve_allocation_pending": {
      if (title !== RESERVE.title[lang] || lines.length !== 2 || lines[1] !== RESERVE.line2[lang]) return null;
      const match = RESERVE_LINE.exec(lines[0]);
      if (!match) return null;
      const [, name, y, m, amount] = match;
      return { label: LABELS.reserve[lang], detail: `${name} · ${lang === "vi" ? `${m}/${y}` : `${y}-${m}`} · ${amount}` };
    }
    case "inventory.pos_deduction_pending": {
      if (title === POS_SHORTAGE.title[lang]) {
        const first = POS_SHORTAGE.first[lang].exec(lines[0]);
        if (lines.length < 3 || !first || lines[lines.length - 1] !== POS_SHORTAGE.last[lang]) return null;
        const [, y, m, d, receipt] = first;
        const head = `${lang === "vi" ? "Ngày KD" : "영업일"} ${y ? (lang === "vi" ? `${d}/${m}/${y}` : `${y.slice(2)}-${m}-${d}`) : "-"} · ${receipt}`;
        const rest = lines.slice(1, -1);
        if (rest.length === 1 && rest[0] === POS_SHORTAGE.noItem[lang]) return { label: LABELS.pos[lang], detail: `${head}\n${rest[0]}` };
        // 10E: one item and how many more. The quantities are those of the moment of the notification, said
        // so; the stock of that moment ("현재" in the stored text) is left out: it is not the current stock.
        const moreLine = POS_SHORTAGE.more[lang].exec(rest[rest.length - 1]);
        const items = (moreLine ? rest.slice(0, -1) : rest).map((line) => POS_SHORTAGE.item[lang].exec(line));
        const item = items[0];
        if (!item || items.some((entry) => entry === null)) return null;
        const more = items.length - 1 + (moreLine ? Number(moreLine[1]) : 0);
        return { label: LABELS.pos[lang], detail: `${head}\n${lang === "vi"
          ? `${item[1]} · lúc báo thiếu ${item[2]}${more ? ` · và ${more} mặt hàng khác` : ""}`
          : `${item[1]} · 알림 시 ${item[2]} 부족${more ? ` · 외 ${more}개` : ""}`}` };
      }
      break;
    }
  }
  const fixed = FIXED[item.typeCode]?.find((entry) => entry.title[lang] === title && entry.body[lang] === body);
  return fixed ? { label: LABELS[fixed.label][lang], detail: body } : null;
}

export function notificationCardText(item: CardSource, lang: CardLang): NotificationCardText {
  const summary = summarize(item, lang);
  if (summary) return { ...summary, summarized: true };
  const title = lang === "vi" ? item.titleVi : item.titleKo;
  const body = lang === "vi" ? item.bodyVi : item.bodyKo;
  return { label: title, detail: body || null, summarized: false };
}
