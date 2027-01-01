// BABA-NOTIFICATION-09-UI-FINAL: two-line card text for the notification center.
// Line 1 is "<area> - <type>", line 2 the event's key fact, both taken ONLY from the title/body the
// existing writers store (SQL notification_upsert_v2 callers and lib/notifications/pos-deduction-shortage.ts).
// A type is summarized only when its stored title AND body match the writer's exact format; any other
// text (older wording, unknown or test types, a clipped body) falls back to the original title and body,
// so nothing is guessed, fetched or dropped. The leave date is re-ordered for display only (no time zone math).

// 10E-UI: a ledger review and a POS shortage also use item.detail (account, area, table, all short items), taken by
// the DB when the event was written: null = not known (shown as such), absent = an older DB (nothing is claimed).

import { keepingExpiryLabel } from "../bar/keeping.ts";
import { isReservationNotification } from "./types.ts";
import type { NotificationCurrent, NotificationDetail, PosShortageItem } from "./types";

export type CardLang = "ko" | "vi";
/** emphasis: [start, end) of the difference or shortage inside `detail`, shown in red. basis: what the present values count. */
export type NotificationCardText = { label: string; detail: string | null; summarized: boolean; emphasis?: [number, number]; basis?: string };
type CardSource = { typeCode: string; titleKo: string; titleVi: string; bodyKo: string | null; bodyVi: string | null; status?: string;
  detail?: NotificationDetail | null; customerName?: string; current?: NotificationCurrent | null; paidAt?: string | null; firstObservedAt?: string };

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
  supplierPaymentGroup: { ko: "거래처 - 결제 미확인", vi: "NCC - Chưa xác nhận thanh toán" },
  extraWork: { ko: "급여 - 검토 필요", vi: "Lương - Cần kiểm tra" },
  keeping: { ko: "BAR - 키핑 만료", vi: "BAR - Hạn lưu giữ" },
  holidays: { ko: "점포 - 공휴일 미준비", vi: "Cửa hàng - Chưa chuẩn bị ngày lễ" },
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
  item: { ko: /^(\S.*): 필요 (.+) \/ 현재 (.+) \(부족 ([^()]+)\)(?: · 상품 .+)?$/, vi: /^(\S.*): cần (.+) \/ tồn (.+) \(thiếu ([^()]+)\)(?: · Món .+)?$/ },
  more: { ko: /^외 (\d+)개 품목$/, vi: /^và (\d+) mặt hàng khác$/ },
  noItem: { ko: "재고 부족으로 차감하지 못했습니다.", vi: "Không thể trừ kho do thiếu hàng." },
  last: { ko: "재고를 확인하고 입고 또는 재고차감 확인 화면에서 처리해 주세요.",
    vi: "Vui lòng kiểm tra tồn kho và xử lý bằng cách nhập hàng hoặc tại màn hình kiểm tra trừ kho." },
};
const RESERVE = { title: { ko: "준비금 확정대기", vi: "Khoản dự phòng chờ xác nhận" },
  line2: { ko: "예정 배정을 확정하거나 건너뛰어 주세요.", vi: "Vui lòng xác nhận hoặc bỏ qua khoản phân bổ dự kiến." } };

// 20261228134928. The stored text has only the expiry date: expired or not, and the days left, are those of today.
const KEEPING = { title: { ko: "BAR 키핑 만료 확인", vi: "Kiểm tra hạn lưu giữ tại BAR" },
  last: { ko: "키핑 만료일을 확인해 주세요.", vi: "Vui lòng kiểm tra hạn lưu giữ." } };
const HOLIDAYS = { title: { ko: "공휴일 미준비", vi: "Chưa chuẩn bị ngày lễ" },
  first: { ko: /^\d{4}년 BABA 공휴일이 저장되지 않았습니다\.$/, vi: /^Chưa lưu ngày lễ BABA năm \d{4}\.$/ },
  last: { ko: "점포설정에서 공휴일을 준비해 주세요.", vi: "Vui lòng chuẩn bị ngày lễ trong cài đặt cửa hàng." } };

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
// 10E-UI: the parts of those lines (difference = sheet - APP, always signed).
const LEDGER_TEXT = {
  ko: { sheet: "시트", unknown: "미확인", accountUnknown: "계좌 미확인", check: "장부 검산 미완료", balance: " · 차액 원인 미확인", purchase: "입고",
    issue: (text: string) => text.replace(/^POS 매출·수금 /, "POS 매출 ").replace(/^POS 매출 금액 불일치$/, "POS 매출 불일치") },
  vi: { sheet: "Sheet", unknown: "chưa xác định", accountUnknown: "Chưa rõ tài khoản", check: "Chưa đối chiếu xong sổ", balance: " · Chưa rõ nguyên nhân lệch", purchase: "Nhập hàng",
    issue: (text: string) => text.replace(/^Doanh thu POS · Lệch số tiền$/, "Lệch doanh thu POS") },
} as const;
// An account balance may be below zero.
const LEDGER_AMOUNTS = {
  ko: /^시트 (-?[\d,.]+₫|미확인) \/ APP (-?[\d,.]+₫|미확인)(?: · (?:미확인 )?차액 ([+-][\d,.]+₫))?$/,
  vi: /^Sheet (-?[\d,.]+₫|chưa xác định) \/ APP (-?[\d,.]+₫|chưa xác định)(?: · Lệch (?:chưa rõ )?([+-][\d,.]+₫))?$/,
};
/** Vietnamese names as in the stored text (ledger_sheet_review_body); other accounts keep their own name. */
export const ACCOUNT_VI: Record<string, string> = { store_cash: "Tiền mặt", baba_corporate_bank: "TK công ty", card_clearing: "Thẻ chờ về",
  cho_personal_custody: "Cho", vuong_personal_custody: "Vương" };
const AREAS: Record<string, Record<CardLang, string>> = {
  purchase: { ko: "입고·거래처 지급", vi: "Nhập hàng, trả NCC" }, expense: { ko: "일반 운영경비", vi: "Chi phí vận hành" },
  income: { ko: "기타 수입", vi: "Thu khác" }, sales: { ko: "POS 매출·수금", vi: "Doanh thu POS" }, card: { ko: "카드 입금·정산", vi: "Tiền thẻ" },
  payroll: { ko: "급여 지급", vi: "Trả lương" }, transfer: { ko: "자금 이동", vi: "Chuyển quỹ" }, recurring: { ko: "정기비용", vi: "Chi phí định kỳ" },
};

// 10E-UI-SLIM: every compared value that differs (ledger_sheet_review_diffs), from the facts stored with the text.
const DIFFERENCES = ["posting", "postings", "amount", "paymentStatus", "account", "businessDate", "allocation"] as const;
const DIFFERENCE_TEXT = {
  ko: { failed: "자동 기표 실패", unknown: "자동 기표 결과 미확정", missingApp: "미반영", missingSheet: "시트 내역 미확인", duplicate: "중복 기표 의심", partial: "일부 미반영",
    amount: "금액 불일치", paymentStatus: "지급 상태 불일치", account: "계좌 불일치", businessDate: "귀속일 불일치", allocation: "배분 불일치",
    balance: "계좌 차액 원인 미확인", residual: "미확인 차액", count: (n: number) => `${n}건`, status: { paid: "지급", partial: "부분 지급", unpaid: "미지급" } as Record<string, string> },
  vi: { failed: "Tự ghi sổ lỗi", unknown: "Chưa rõ kết quả tự ghi sổ", missingApp: "Chưa ghi sổ", missingSheet: "Không thấy trong sheet", duplicate: "Nghi ghi sổ trùng", partial: "Ghi sổ thiếu một phần",
    amount: "Lệch số tiền", paymentStatus: "Lệch trạng thái trả tiền", account: "Lệch tài khoản", businessDate: "Lệch ngày ghi sổ", allocation: "Lệch phân bổ",
    balance: "Chưa rõ nguyên nhân lệch", residual: "Lệch chưa rõ", count: (n: number) => `${n} bút toán`, status: { paid: "đã trả", partial: "trả một phần", unpaid: "chưa trả" } as Record<string, string> },
} as const;
export type SheetDetail = Extract<NotificationDetail, { source: "sheet" }>;
type Row = NotificationDetailView["rows"][number];
export const won = (value: number) => `${value.toLocaleString("en-US", { maximumFractionDigits: 3 })}₫`;
export const signedWon = (value: number) => `${value > 0 ? "+" : ""}${won(value)}`;

/** The problems of one event and their two sides; null when these facts are absent or hold anything unknown (the text is shown then). */
function ledgerDifferences(detail: SheetDetail, text: LedgerFacts["amounts"], lang: CardLang): { issue: string; rows: Row[] } | null {
  const found = detail.facts?.differences;
  const keys = found ? DIFFERENCES.filter((key) => key in found) : [];
  if (!found || !keys.length || keys.length !== Object.keys(found).length) return null;
  const words = DIFFERENCE_TEXT[lang];
  const issues: string[] = [], rows: Row[] = [];
  const sides = (key: Row["key"], text: (value: unknown) => string | null) => {
    const sheet = text(found[key]?.sheet), app = text(found[key]?.app);
    if (sheet === null || app === null) return false;
    rows.push({ key, value: `${LEDGER_TEXT[lang].sheet} ${sheet} / APP ${app}` });
    return true;
  };
  const amount = detail.facts?.amount;
  const missing = "amount" in found && (amount?.app == null || amount?.sheet == null);
  for (const key of keys) {
    const { sheet, app } = found[key] ?? {};
    if (key === "posting") {
      if (app !== "failed" && app !== "unknown") return null;
      issues.push(words[app]);
    } else if (key === "postings") {
      if (!sides(key, (value) => (typeof value === "number" ? words.count(value) : null))) return null;
      // As in the text: with one side missing altogether, that is the problem.
      if (!missing) issues.push(Number(app) > Number(sheet) ? words.duplicate : words.partial);
    } else if (key === "amount") issues.push(!missing ? words.amount : amount?.app == null ? words.missingApp : words.missingSheet);
    else {
      issues.push(words[key]);
      // The two accounts have their own rows.
      if (key !== "account" && !sides(key, (value) => (key === "paymentStatus" ? words.status[String(value)] ?? null
        : key === "allocation" ? (typeof value === "number" ? won(value) : null)
        : /^\d{4}-\d{2}-\d{2}$/.test(String(value)) ? longDate(String(value), lang) : null))) return null;
    }
  }
  const money = (value: number | null | undefined) => (typeof value === "number" ? won(value) : LEDGER_TEXT[lang].unknown);
  const figures: Row[] = [];
  if ("amount" in found) {
    // The amounts and their difference as the DB calculated and wrote them, as on the card: never calculated here.
    if (!text) return null;
    figures.push({ key: "sheet", value: text.sheet }, { key: "app", value: text.app }, { key: "gap", value: text.gap ?? LEDGER_TEXT[lang].unknown, red: true });
  } else if (amount) figures.push({ key: "sheet", value: money(amount.sheet) }, { key: "app", value: money(amount.app) });
  return { issue: issues.join(" · "), rows: [...figures, ...rows] };
}

type LedgerFacts = {
  /** The stored facts of the event; null = none (older DB, or they could not be read): the text alone is shown. */
  stored: SheetDetail | null;
  /** The account of a balance, which its text already names. */
  balance: string | null;
  date: string; issue: string; second: string; area: string | null;
  /** One name, or both sides when they differ; null = this problem is not about an account. undefined = older DB. */
  account: { sheet: string; app: string } | null | undefined;
  amounts: { sheet: string; app: string; gap: string | null } | null;
};
function ledgerFacts(item: CardSource, lang: CardLang, lines: string[]): LedgerFacts | null {
  const match = lines.length === 2 && LEDGER_REVIEW.second[lang].test(lines[1]) ? LEDGER_REVIEW.first.exec(lines[0]) : null;
  if (!match) return null;
  const words = LEDGER_TEXT[lang];
  const facts = item.detail?.source === "sheet" ? item.detail : null;
  const name = (codes: string) => codes.split(">").map((code) => (lang === "vi" ? ACCOUNT_VI[code] : undefined) ?? facts?.accountNames?.[code] ?? code).join("→");
  const pair = facts?.account;
  const one = pair?.sheet ?? pair?.app;
  // A failed check has no account; a balance names its account in the text itself.
  const without = match[4] === words.check || match[4].endsWith(words.balance);
  const amounts = LEDGER_AMOUNTS[lang].exec(lines[1]);
  const issue = words.issue(match[4]);
  return {
    stored: facts,
    balance: facts?.kind === "account" && one ? name(one) : null,
    date: `${match[1]}-${match[2]}-${match[3]}`,
    issue: facts?.area === "purchase" && facts.party ? `${words.purchase} · ${issue}` : issue,
    second: lines[1],
    area: facts?.area ? AREAS[facts.area]?.[lang] ?? null : null,
    account: item.detail === undefined ? undefined : without ? null
      : one ? { sheet: name(pair?.sheet ?? one), app: name(pair?.app ?? one) } : { sheet: words.accountUnknown, app: words.accountUnknown },
    amounts: amounts ? { sheet: amounts[1], app: amounts[2], gap: amounts[3] ?? null } : null,
  };
}
export const dayMonth = (date: string, lang: CardLang) => (lang === "vi" ? `${date.slice(8)}/${date.slice(5, 7)}` : `${date.slice(5, 7)}/${date.slice(8)}`);

// UI-QA: an open event shows the present values that the server read with the list. Without them the stored ones are
// shown as those of the notification, and the present ones as not known; a resolved event keeps its stored facts.
const CURRENT_TEXT = {
  ko: {
    duration: (minutes: number) => (minutes >= 60 ? `${Math.floor(minutes / 60)}시간${minutes % 60 ? ` ${minutes % 60}분` : ""}` : `${minutes}분`),
    early: (duration: string) => `조퇴 ${duration}`, earlyThen: (duration: string) => `알림 당시 조퇴 ${duration}`,
    unpaid: (what: string, amount: string) => `${what} · ${amount}`, purchases: (count: number) => `${count}건`, unpaidThen: (count: string) => `당시 ${count}건`,
    unpaidNone: "현재 확인 대상 없음", unpaidUnknown: (then: string) => `현재 확인 불가 (알림 ${then})`, unpaidBasis: "입고 후 24시간 경과 기준",
    stock: (threshold: string, quantity: string) => `부족 기준 ${threshold} / 현재 ${quantity}`, stockUnknown: "현재 재고 확인 불가",
  },
  vi: {
    duration: (minutes: number) => (minutes >= 60 ? `${Math.floor(minutes / 60)} giờ${minutes % 60 ? ` ${minutes % 60} phút` : ""}` : `${minutes} phút`),
    early: (duration: string) => `Về sớm ${duration}`, earlyThen: (duration: string) => `Lúc báo: về sớm ${duration}`,
    unpaid: (what: string, amount: string) => `${what} · ${amount}`, purchases: (count: number) => `${count} phiếu`, unpaidThen: (count: string) => `Lúc báo ${count} phiếu`,
    unpaidNone: "Hiện không có khoản cần xác nhận", unpaidUnknown: (then: string) => `Chưa kiểm tra được hiện tại (${then})`, unpaidBasis: "Tính sau 24 giờ kể từ khi nhập hàng",
    stock: (threshold: string, quantity: string) => `Mức tối thiểu ${threshold} / hiện có ${quantity}`, stockUnknown: "Chưa kiểm tra được tồn hiện tại",
  },
} as const;
/** "40병", "3.5 Keg": bottles in Korean, every other unit as the item has it. */
const stockText = (quantity: number, unit: string, lang: CardLang) => {
  const number = quantity.toLocaleString("en-US", { maximumFractionDigits: 3 });
  return lang === "ko" && /^chai$/i.test(unit) ? `${number}병` : `${number}${unit ? ` ${unit}` : ""}`;
};

// Low stock: line 1 the item, line 2 the stock when the notification was first decided, against the
// threshold (both kept: no fixed instruction). A snapshot, labelled so: never shown as the current stock.
const LOW_STOCK = { title: { ko: "재고 부족", vi: "Tồn kho thấp" }, second: { ko: /^알림 시 .+ · 기준 .+$/, vi: /^Lúc thông báo .+ · Mức tối thiểu .+$/ } };
const WORK_DATE = /(^|.* · )(\d{4})-(\d{2})-(\d{2})( · .*|$)/;

// 09-EXPANSION-REFINE: one notification per supplier. UI-QA-FIX-02/03: an open card names the one received item or the number
// of purchases, with what is unpaid of them now; a resolved one keeps the stored count and amount.
const SUPPLIER_PAYMENT = { title: { ko: "거래처 결제 확인 필요", vi: "Cần xác nhận thanh toán NCC" },
  last: { ko: "미납금 현황의 기타에서 결제를 확인해 주세요.", vi: "Vui lòng kiểm tra thanh toán ở mục Khác của công nợ." },
  first: { ko: /^(\S.*) · 알림 시 (\d+)건 · 잔액 ([\d,.]+₫)$/, vi: /^(\S.*) · Lúc báo (\d+) phiếu · nợ ([\d,.]+₫)$/ } };

/** Beside the name: the recommended class, or why there is none. What needs a look of its own stands on its own line. */
export function candidateText(now: Pick<Extract<NotificationCurrent, { kind: "supplier_candidate" }>, "state" | "subtype"> | null, lang: CardLang): { text: string; separate?: boolean } {
  const vi = lang === "vi";
  switch (now?.state) {
    case "ready": return { text: `${vi ? "Gợi ý" : "추천"}: ${now.subtype?.[lang] || (vi ? "chưa rõ" : "미확인")}` };
    case "duplicate": return { text: vi ? "Đã có đối tác cùng tên" : "같은 이름의 거래처 있음" };
    case "mixed": return { text: vi ? "Giao nhiều loại · cần chọn phân loại" : "여러 분류 납품 · 분류 확인 필요" };
    case "no_receipt": return { text: vi ? "Không có lô nhập hợp lệ · cần kiểm tra phân loại" : "유효 입고 없음 · 분류 확인 필요" };
    case "no_items": return { text: vi ? "Không có mặt hàng đang dùng" : "사용 중인 연결 품목 없음" };
    case "unclear": return { text: vi ? "Chưa rõ phân loại" : "분류 확인 필요" };
    case "corrected": return { separate: true, text: vi ? "Đã sửa lô nhập · cần kiểm tra NCC mặc định" : "입고 정정됨 · 기본 거래처 확인 필요" };
    case "unused": return { separate: true, text: vi ? "Không còn lô nhập và mặt hàng · có thể dọn" : "사용 내역 없음 · 정리 가능" };
    default: return { text: vi ? "Chưa kiểm tra được phân loại" : "추천 분류 확인 불가" };
  }
}

const LEAVE_LINE = /^(.+) · (\d{4})-(\d{2})-(\d{2})$/;
const RESERVE_LINE = /^(.+) · (\d{4})-(\d{2}) · (-?[\d,]+)$/;

/** need / stock: what the receipt needed and what was there; absent = not known for this item. */
type PosShort = { name: string; quantity: string; need?: string; stock?: string };
type PosFacts = { date: string | null; table: string | null | undefined; items: PosShort[]; more: number };
const posShort = (entry: PosShortageItem): PosShort => {
  const text = (value: number) => `${value.toLocaleString("en-US", { maximumFractionDigits: 3 })}${entry.unit ? ` ${entry.unit}` : ""}`;
  return { name: entry.name, quantity: text(entry.shortage), ...(typeof entry.required === "number" && typeof entry.stock === "number" ? { need: text(entry.required), stock: text(entry.stock) } : null) };
};
/** The shortage of the moment of the notification: every item when the DB kept them, else those of the stored text. */
function posFacts(item: CardSource, lang: CardLang, lines: string[]): PosFacts | null {
  const first = POS_SHORTAGE.first[lang].exec(lines[0]);
  if (!first) return null;
  const facts = item.detail?.source === "pos" ? item.detail : null;
  const base = { date: first[1] ? `${first[1]}-${first[2]}-${first[3]}` : null, table: item.detail === undefined ? undefined : facts?.table ?? null };
  if (facts?.items?.length) {
    return { ...base, more: Math.max(0, (facts.itemCount ?? 0) - facts.items.length), items: facts.items.map(posShort) };
  }
  if (lines.length < 3 || lines[lines.length - 1] !== POS_SHORTAGE.last[lang]) return null;
  const rest = lines.slice(1, -1);
  if (rest.length === 1 && rest[0] === POS_SHORTAGE.noItem[lang]) return { ...base, items: [], more: 0 };
  const moreLine = POS_SHORTAGE.more[lang].exec(rest[rest.length - 1]);
  const items = (moreLine ? rest.slice(0, -1) : rest).map((line) => POS_SHORTAGE.item[lang].exec(line));
  if (!items.length || items.some((entry) => entry === null)) return null;
  return { ...base, items: items.map((entry) => ({ name: entry![1], quantity: entry![4] })), more: moreLine ? Number(moreLine[1]) : 0 };
}
/**
 * UI-QA-FIX-03: the stock of the first short item when the shortage was found, from the stored text of the event, never the
 * present one. null = not written, about another item, or not what the shortage was computed from (needed - stock).
 */
function stockBefore(short: PosFacts["items"][number], line: string | undefined, lang: CardLang): string | null {
  const match = POS_SHORTAGE.item[lang].exec(line ?? "");
  if (!match || match[4] !== short.quantity) return null;
  if (match[1] !== short.name && !(match[1].endsWith("…") && short.name.startsWith(match[1].slice(0, -1)))) return null;
  const [needed, stock, missing] = [match[2], match[3], match[4]].map((text) => /^(-?[\d,]+(?:\.\d+)?)( .+)?$/.exec(text));
  if (!needed || !stock || !missing || needed[2] !== stock[2] || stock[2] !== missing[2]) return null;
  const value = (part: RegExpExecArray) => Number(part[1].replaceAll(",", ""));
  // Each is rounded to three decimals by itself.
  return Math.abs(value(needed) - value(stock) - value(missing)) < 0.002 ? match[3] : null;
}
/** Bottles in Korean, as in stockText. */
const posQuantity = (text: string, lang: CardLang) => (lang === "ko" ? text.replace(/^(-?[\d,.]+) chai$/i, "$1병") : text);
/** The local (ICT) time; with its day when that is not the day of the notification, whose own time is on the card. */
function paidTime(paidAt: string | null | undefined, observedAt: string | undefined, lang: CardLang): string | null {
  const local = (value: string | null | undefined) => { const time = Date.parse(value ?? ""); return Number.isFinite(time) ? new Date(time + 7 * 60 * 60 * 1000).toISOString() : null; };
  const paid = local(paidAt), observed = local(observedAt);
  return paid && (observed?.slice(0, 10) === paid.slice(0, 10) ? paid.slice(11, 16) : `${dayMonth(paid.slice(0, 10), lang)} ${paid.slice(11, 16)}`);
}
const POS_TEXT = {
  ko: { paidUnknown: "결제시각 확인 불가", table: (table: string) => (/^\d+$/.test(table) ? `${table}번 테이블` : table), more: (n: number) => ` 외 ${n}개`,
    first: (quantity: string) => `최초 부족 ${quantity}`, then: (stock: string | null) => (stock ? `당시 재고 ${stock}` : "당시 재고 확인 불가"),
    latest: (quantity: string) => `최신 부족 ${quantity}`, firstUnknown: "최초 부족 기록 없음", now: (stock: string) => `재고 ${stock}` },
  vi: { paidUnknown: "Chưa rõ giờ thanh toán", table: (table: string) => (/^\d+$/.test(table) ? `Bàn ${table}` : table), more: (n: number) => ` và ${n} mặt hàng khác`,
    first: (quantity: string) => `Thiếu ban đầu ${quantity}`, then: (stock: string | null) => (stock ? `Tồn lúc đó ${stock}` : "Chưa rõ tồn lúc đó"),
    latest: (quantity: string) => `Thiếu mới nhất ${quantity}`, firstUnknown: "Không có số thiếu ban đầu", now: (stock: string) => `tồn ${stock}` },
} as const;
/**
 * FINAL-QA-FIX-01/02: the shortage the event began with, kept by the DB apart from the later ones and only when the detecting
 * run said so. Everything else is "unknown": the stored figures are then the latest ones known, and are called so.
 */
function posFirst(item: CardSource): { items: PosShort[]; more: number; at: string } | "unknown" {
  const first = item.detail?.source === "pos" ? item.detail.first : null;
  return first?.items?.length ? { at: first.at, items: first.items.map(posShort), more: Math.max(0, (first.itemCount ?? 0) - first.items.length) } : "unknown";
}
/** The same short items with the same amounts (the first ones are kept up to 20). */
const sameShort = (first: { items: PosShort[]; more: number }, now: PosFacts) => {
  const list = (items: PosShort[]) => JSON.stringify(items.slice(0, first.items.length).map((entry) => [entry.name, entry.quantity]));
  return first.items.length + first.more === now.items.length + now.more && list(first.items) === list(now.items);
};
const TABLE_UNKNOWN = { ko: "테이블 미확인", vi: "Chưa rõ bàn" } as const;
export const longDate = (date: string, lang: CardLang) => (lang === "vi" ? `${date.slice(8)}/${date.slice(5, 7)}/${date.slice(0, 4)}` : date);

function summarize(item: CardSource, lang: CardLang): { label: string; detail: string; emphasis?: [number, number] } | null {
  const title = lang === "vi" ? item.titleVi : item.titleKo;
  const body = lang === "vi" ? item.bodyVi : item.bodyKo;
  if (typeof body !== "string") return null;
  const lines = body.split("\n");
  if (isReservationNotification(item.typeCode)) return { label: title, detail: body };
  if (item.typeCode === "partner.supplier_payment_unconfirmed" && title === SUPPLIER_PAYMENT.title[lang]) {
    const match = lines.length === 2 && lines[1] === SUPPLIER_PAYMENT.last[lang] ? SUPPLIER_PAYMENT.first[lang].exec(lines[0]) : null;
    if (!match) return null;
    const words = CURRENT_TEXT[lang];
    const then = words.unpaidThen(match[2]);
    const now = item.current?.kind === "supplier_payment" ? item.current : null;
    const name = now?.count === 1 && now.item ? (lang === "vi" ? now.item.vi || now.item.ko : now.item.ko || now.item.vi) : "";
    return { label: LABELS.supplierPaymentGroup[lang], detail: `${match[1]} · ${item.status !== "open" ? `${then} · ${match[3]}` : !now ? words.unpaidUnknown(then)
      : now.count ? words.unpaid(name || words.purchases(now.count), won(now.amount)) : words.unpaidNone}`,
      // Every purchase that is due now, also one that became due after this event: the rule is named, not "this event".
      ...(item.status === "open" ? { basis: words.unpaidBasis } : null) };
  }
  if (item.typeCode === "ledger.inventory_purchase_review" && title === LEDGER_REVIEW.title[lang]) {
    const facts = ledgerFacts(item, lang, lines);
    if (!facts) return null;
    const account = !facts.account ? null : facts.account.sheet === facts.account.app ? facts.account.sheet
      : `${LEDGER_TEXT[lang].sheet} ${facts.account.sheet} / APP ${facts.account.app}`;
    // 10E-UI-SLIM: with a known difference: date, account, difference; then both amounts. The problem is in the window.
    // The unexplained part of a balance is not sheet - APP, so it says what it is.
    if (facts.stored && facts.amounts?.gap) {
      const gap = facts.amounts.gap;
      const line = [dayMonth(facts.date, lang), facts.balance ?? account, facts.balance ? `${DIFFERENCE_TEXT[lang].residual} ${gap}` : gap].filter(Boolean).join(" · ");
      return { label: LABELS.ledgerReview[lang], detail: `${line}\n${LEDGER_TEXT[lang].sheet} ${facts.amounts.sheet} / APP ${facts.amounts.app}`,
        emphasis: [line.length - gap.length, line.length] };
    }
    // Both accounts are already the second line when they are the only difference.
    const first = [dayMonth(facts.date, lang), account && !facts.second.startsWith(account) ? account : null, facts.issue].filter(Boolean).join(" · ");
    const detail = `${first}\n${facts.second}`;
    return { label: LABELS.ledgerReview[lang], detail,
      ...(facts.amounts?.gap ? { emphasis: [detail.length - facts.amounts.gap.length, detail.length] as [number, number] } : {}) };
  }
  const work = WORK[item.typeCode];
  if (work) {
    if (title !== work.title[lang] || lines.length !== 2 || lines[1] !== work.last[lang] || !lines[0].trim()) return null;
    // Display order only, like the leave card: KO YY-MM-DD, VI DD/MM/YYYY.
    // A missing date ("-") keeps the line as written.
    const match = work.dated ? WORK_DATE.exec(lines[0]) : null;
    if (match && item.typeCode === "attendance.early_leave_review" && item.status === "open") {
      const words = CURRENT_TEXT[lang];
      const stored = /^ · (\d+)(?:분| phút)$/.exec(match[5]);
      const time = item.current?.kind === "early_leave" ? words.early(words.duration(item.current.minutes)) : stored && words.earlyThen(words.duration(Number(stored[1])));
      return { label: LABELS.earlyLeave[lang], detail: [`${match[1]}${dayMonth(`${match[2]}-${match[3]}-${match[4]}`, lang)}`, time].filter(Boolean).join(" · ") };
    }
    // 10E: an open card with a direct decision shows the current minutes there, not the stored ones.
    const suffix = item.typeCode === "payroll.extra_work_review" && item.status === "open" ? "" : match?.[5] ?? "";
    // 10E-UI: the purchase source check compares no account.
    if (match && item.typeCode === "ledger.inventory_purchase_review" && item.detail !== undefined) {
      return { label: LABELS[work.label][lang], detail: `${dayMonth(`${match[2]}-${match[3]}-${match[4]}`, lang)} · ${LEDGER_TEXT[lang].accountUnknown} · ${match[1]}${match[5].replace(/^ · /, "")}` };
    }
    const detail = match ? `${match[1]}${lang === "vi" ? `${match[4]}/${match[3]}/${match[2]}` : `${match[2].slice(2)}-${match[3]}-${match[4]}`}${suffix}` : lines[0];
    // The label covers payroll reviews as a whole, so the line says which one it is.
    return { label: LABELS[work.label][lang], detail: work.label === "extraWork" ? `${detail} · ${work.title[lang]}` : detail };
  }
  switch (item.typeCode) {
    case "inventory.low_stock": {
      if (title !== LOW_STOCK.title[lang] || lines.length !== 2 || !lines[0].trim() || !LOW_STOCK.second[lang].test(lines[1])) return null;
      const now = item.current?.kind === "low_stock" ? item.current : null;
      const words = CURRENT_TEXT[lang];
      return { label: LABELS.lowStock[lang], detail: item.status !== "open" ? `${lines[0]} · ${lines[1]}`
        : now ? `${lines[0]} · ${words.stock(stockText(now.threshold, now.unit, lang), stockText(now.quantity, now.unit, lang))}`
        : `${lines[0]} · ${words.stockUnknown} (${lines[1]})` };
    }
    case "bar.keeping_expiry": {
      const match = title === KEEPING.title[lang] && lines.length === 2 && lines[1] === KEEPING.last[lang]
        ? /^(\S.*) · (?:(\d{4}-\d{2}-\d{2})|-)$/.exec(lines[0]) : null;
      if (!match) return null;
      // The customer when the server could read it; a resolved event says nothing about today.
      return { label: item.customerName ? `BAR - ${item.customerName}` : LABELS.keeping[lang], detail: `${match[1]} · ${keepingExpiryLabel(match[2], lang, { state: item.status !== "resolved" })}` };
    }
    case "system.holiday_unprepared": {
      if (title !== HOLIDAYS.title[lang] || lines.length !== 2 || !HOLIDAYS.first[lang].test(lines[0]) || lines[1] !== HOLIDAYS.last[lang]) return null;
      return { label: LABELS.holidays[lang], detail: lines[0] };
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
      if (!name.trim()) return null;
      // Only what the server judged with this list; an older server or a resolved event has the name alone.
      const now = item.status === "open" ? item.current : undefined;
      const said = now === undefined ? null : now?.kind === "supplier_candidate" ? candidateText(now, lang) : candidateText(null, lang);
      return { label: LABELS.supplier[lang], detail: said ? `${name}${said.separate ? "\n" : " · "}${said.text}` : name };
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
        // UI-QA-FIX-03: paid at, table, item; then the shortage and the stock it was found with. No receipt number: that stays in
        // the stored text and the audit.
        const facts = posFacts(item, lang, lines);
        if (!facts) return null;
        const words = POS_TEXT[lang];
        const head = [paidTime(item.paidAt, item.firstObservedAt, lang) ?? words.paidUnknown, facts.table ? words.table(facts.table) : TABLE_UNKNOWN[lang]].join(" · ");
        const short = facts.items[0];
        if (!short) return { label: LABELS.pos[lang], detail: `${head}\n${POS_SHORTAGE.noItem[lang]}` };
        const began = posFirst(item);
        const card = (names: string, lead: string, red: string, rest: string) => {
          const before = `${head} · ${names}\n${lead}`;
          return { label: LABELS.pos[lang], emphasis: [before.length, before.length + red.length] as [number, number], detail: `${before}${red}${rest}` };
        };
        const named = (items: PosShort[], hidden: number) => `${items[0].name}${items.length - 1 + hidden ? words.more(items.length - 1 + hidden) : ""}`;
        const stockNow = short.stock ?? stockBefore(short, lines[1], lang);
        if (began === "unknown") return card(named(facts.items, facts.more), `${words.firstUnknown} · `, words.latest(posQuantity(short.quantity, lang)), stockNow === null ? "" : ` / ${words.now(posQuantity(stockNow, lang))}`);
        const start = began.items[0], first = words.first(posQuantity(start.quantity, lang)), then = ` · ${words.then(start.stock ? posQuantity(start.stock, lang) : null)}`;
        if (sameShort(began, facts)) return card(named(began.items, began.more), "", first, then);
        // The first item that is not as it was; when only the others went, the one that is left.
        const changed = facts.items.find((entry) => !began.items.some((old) => old.name === entry.name && old.quantity === entry.quantity)) ?? short;
        const names = named(began.items, began.more), what = changed.name === start.name && facts.items.length + facts.more === began.items.length + began.more ? "" : `${named([changed, ...facts.items.filter((entry) => entry !== changed)], facts.more)} · `;
        return card(names, `${first}${then}\n${what}`, words.latest(posQuantity(changed.quantity, lang)), "");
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

export type NotificationDetailView = {
  rows: { key: "date" | "table" | "account" | "accountSheet" | "accountApp" | "area" | "party" | "issue" | "sheet" | "app" | "gap" | "residual"
    | "paymentStatus" | "businessDate" | "allocation" | "postings" | "content"
    | "partyReported" | "previous" | "description" | "records" | "entries" | "processing" | "reason" | "attempts" | "source" | "evidence"; value: string; red?: boolean }[];
  /** The figures of the latest judgement. */
  items: PosShort[];
  /** The shortage the event began with; "unknown" = not recorded, absent = no short item to tell. */
  first?: { items: PosShort[]; more: number; at: string; same: boolean } | "unknown";
  /** Short items an older notification counted without naming them. */
  more: number;
  /** Text that is not one of the known forms, shown as it was written. */
  text: string | null;
};

// UI-REFINE-01-A: what the run and the ledger said beside the difference. Codes as in ledger_sheet_review_info; one that is
// not known here is shown as it is, never as another one.
const PROCESSING_TEXT = {
  ko: { status: { failed: "자동 처리 실패", unknown: "처리 결과 미확인", held: "처리 보류", not_attempted: "처리 시도 안 함" } as Record<string, string>,
    reason: { auth: "인증 오류", timeout: "응답 시간 초과", http_error: "서버 오류", unavailable: "접속 불가", rejected: "요청 거절", month_closed: "월마감된 장부", conflict: "다른 처리와 충돌",
      no_response: "응답 없음", evidence_missing: "증빙 부족", party_unverified: "거래처 미확인", amount_unclear: "금액 불명확", ambiguous_match: "일치 거래 특정 불가",
      unsupported: "자동 처리 대상 아님", approval_required: "승인 필요", policy_hold: "운영 정책상 보류", other: "기타" } as Record<string, string>,
    result: { failed: "실패", unknown: "결과 미확인" } as Record<string, string>, records: { both: "시트 기록 있음 / APP 기록 있음", sheet: "시트 기록 있음 / APP 기록 미확인", app: "시트 기록 미확인 / APP 기록 있음" },
    more: (n: number) => `외 ${n}건`, confirmed: (at: string) => `${at} 확인` },
  vi: { status: { failed: "Xử lý tự động thất bại", unknown: "Chưa rõ kết quả xử lý", held: "Tạm giữ xử lý", not_attempted: "Chưa thử xử lý" } as Record<string, string>,
    reason: { auth: "Lỗi đăng nhập", timeout: "Quá thời gian phản hồi", http_error: "Lỗi máy chủ", unavailable: "Không truy cập được", rejected: "Yêu cầu bị từ chối", month_closed: "Sổ tháng đã khóa", conflict: "Xung đột với xử lý khác",
      no_response: "Không có phản hồi", evidence_missing: "Thiếu chứng từ", party_unverified: "Chưa xác minh đối tác", amount_unclear: "Số tiền chưa rõ", ambiguous_match: "Không xác định được giao dịch khớp",
      unsupported: "Không thuộc diện tự động", approval_required: "Cần phê duyệt", policy_hold: "Tạm giữ theo quy định", other: "Khác" } as Record<string, string>,
    result: { failed: "thất bại", unknown: "chưa rõ kết quả" } as Record<string, string>, records: { both: "Sheet có / APP có", sheet: "Sheet có / APP chưa thấy", app: "Sheet chưa thấy / APP có" },
    more: (n: number) => `và ${n} bút toán khác`, confirmed: (at: string) => `xác nhận ${at}` },
} as const;
/** The local (ICT) minute of a moment. */
export function localMinute(value: string | undefined, lang: CardLang): string {
  const time = Date.parse(value ?? "");
  if (!Number.isFinite(time)) return LEDGER_TEXT[lang].unknown;
  const local = new Date(time + 7 * 60 * 60 * 1000).toISOString();
  return `${dayMonth(local.slice(0, 10), lang)} ${local.slice(11, 16)}`;
}
function ledgerEvidence(detail: SheetDetail, lang: CardLang): Row[] {
  const words = PROCESSING_TEXT[lang], { info, entries } = detail, rows: Row[] = [];
  const attemptText = (entry: { at?: string; result: string; requestId?: string; ref?: string }) =>
    [localMinute(entry.at, lang), words.result[entry.result] ?? entry.result, entry.ref ?? entry.requestId].filter(Boolean).join(" · ");
  if (info?.description) rows.push({ key: "description", value: info.description });
  const amount = detail.facts?.amount;
  // Both sides absent is not a difference; with no amount compared nothing is known of the records.
  if ((detail.info || entries || detail.balances) && amount && (amount.sheet !== null || amount.app !== null)) {
    rows.push({ key: "records", value: words.records[amount.app === null ? "sheet" : amount.sheet === null ? "app" : "both"] });
  }
  if (entries?.length) {
    const hidden = (detail.entryCount ?? entries.length) - entries.length;
    rows.push({ key: "entries", value: [...entries.map((entry) => [entry.date ? dayMonth(entry.date, lang) : null, (lang === "vi" ? entry.vi ?? entry.ko : entry.ko ?? entry.vi) ?? `#${entry.id}`,
      entry.party && entry.party !== detail.party ? entry.party : null, typeof entry.amount === "number" ? won(entry.amount) : null].filter(Boolean).join(" · ")),
      ...(hidden > 0 ? [words.more(hidden)] : [])].join("\n") });
  }
  const processing = info?.processing;
  if (processing) {
    rows.push({ key: "processing", value: `${words.status[processing.status] ?? processing.status}${processing.at ? ` (${words.confirmed(localMinute(processing.at, lang))})` : ""}` },
      { key: "reason", value: [words.reason[processing.reason] ?? processing.reason, processing.note].filter(Boolean).join(" · ") });
  }
  const attempts = processing?.attempts ?? [];
  if (attempts.length) rows.push({ key: "attempts", value: attempts.map(attemptText).join("\n") });
  // Before the latest state: an earlier one of the run, or the attempt the difference itself is about.
  const before = info?.previous, known = detail.attempt && ![...attempts, ...(before?.attempts ?? [])].some((entry) => Date.parse(entry.at) === Date.parse(detail.attempt?.at ?? "")) ? detail.attempt : null;
  const earlier = [...(before ? [[words.status[before.status] ?? before.status, before.at ? words.confirmed(localMinute(before.at, lang)) : null, words.reason[before.reason] ?? before.reason, before.note].filter(Boolean).join(" · "),
    ...(before.attempts ?? []).map((entry) => attemptText(entry))] : []), ...(known ? [attemptText({ result: "", ...known })] : [])];
  if (earlier.length) rows.push({ key: processing || before ? "previous" : "attempts", value: earlier.join("\n") });
  if (info?.source) rows.push({ key: "source", value: info.source });
  if (info?.evidence?.length) rows.push({ key: "evidence", value: info.evidence.join("\n") });
  return rows;
}

/** 10E-UI: the read-only window of a ledger review or POS shortage, from the item already on screen (no request). */
export function notificationDetailView(item: CardSource, lang: CardLang): NotificationDetailView {
  const title = lang === "vi" ? item.titleVi : item.titleKo;
  const body = (lang === "vi" ? item.bodyVi : item.bodyKo) ?? "";
  const lines = body.split("\n");
  if (item.typeCode === "inventory.pos_deduction_pending" && title === POS_SHORTAGE.title[lang]) {
    const facts = posFacts(item, lang, lines);
    const began = facts?.items.length ? posFirst(item) : null;
    const shown = (entries: PosShort[]) => entries.map((entry) => ({ ...entry, quantity: posQuantity(entry.quantity, lang),
      ...(entry.need && entry.stock ? { need: posQuantity(entry.need, lang), stock: posQuantity(entry.stock, lang) } : null) }));
    if (facts && began) return { rows: [{ key: "date", value: facts.date ? longDate(facts.date, lang) : "-" }, { key: "table", value: facts.table ?? TABLE_UNKNOWN[lang] }],
      items: shown(facts.items), more: facts.more, text: null,
      first: began === "unknown" ? began : { at: began.at, more: began.more, same: sameShort(began, facts), items: shown(began.items) } };
    if (facts) return { rows: [{ key: "date", value: facts.date ? longDate(facts.date, lang) : "-" }, { key: "table", value: facts.table ?? TABLE_UNKNOWN[lang] }],
      items: [], more: facts.more, text: POS_SHORTAGE.noItem[lang] };
  }
  if (item.typeCode === "ledger.inventory_purchase_review") {
    const facts = title === LEDGER_REVIEW.title[lang] ? ledgerFacts(item, lang, lines) : null;
    if (facts) {
      const rows: NotificationDetailView["rows"] = [{ key: "date", value: longDate(facts.date, lang) }];
      if (facts.account && facts.account.sheet !== facts.account.app) {
        rows.push({ key: "accountSheet", value: facts.account.sheet }, { key: "accountApp", value: facts.account.app });
      } else if (facts.balance) rows.push({ key: "account", value: facts.balance });
      else if (facts.account !== null) rows.push({ key: "account", value: facts.account?.sheet ?? LEDGER_TEXT[lang].accountUnknown });
      if (facts.area) rows.push({ key: "area", value: facts.area });
      const differences = facts.stored ? ledgerDifferences(facts.stored, facts.amounts, lang) : null;
      if (differences) {
        // The party of the ledger, apart from the one that only the check reported.
        const stated = facts.stored?.info?.party;
        const party = facts.stored?.party ?? (stated?.basis === "app" ? stated.name : null);
        if (party) rows.push({ key: "party", value: party });
        if (stated && stated.basis !== "app") rows.push({ key: "partyReported", value: stated.name });
        rows.push({ key: "issue", value: differences.issue }, ...differences.rows, ...ledgerEvidence(facts.stored!, lang));
        return { rows, items: [], more: 0, text: null };
      }
      rows.push({ key: "issue", value: facts.balance ? DIFFERENCE_TEXT[lang].balance : facts.issue });
      if (facts.amounts) rows.push({ key: "sheet", value: facts.amounts.sheet }, { key: "app", value: facts.amounts.app },
        { key: facts.balance ? "residual" : "gap", value: facts.amounts.gap ?? LEDGER_TEXT[lang].unknown, red: true });
      else rows.push({ key: "content", value: facts.second });
      return { rows, items: [], more: 0, text: null };
    }
    const work = WORK[item.typeCode];
    const match = title === work.title[lang] && lines.length === 2 && lines[1] === work.last[lang] ? WORK_DATE.exec(lines[0]) : null;
    if (match) return { rows: [{ key: "date", value: longDate(`${match[2]}-${match[3]}-${match[4]}`, lang) }, { key: "account", value: LEDGER_TEXT[lang].accountUnknown },
      { key: "issue", value: `${match[1]}${match[5].replace(/^ · /, "")}` }], items: [], more: 0, text: null };
  }
  return { rows: [], items: [], more: 0, text: summarize(item, lang)?.detail ?? (body || title) };
}
