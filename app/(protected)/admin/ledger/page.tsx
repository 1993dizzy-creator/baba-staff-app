"use client";

import { Suspense, useEffect, useMemo, useRef, useState, type MouseEvent, type MouseEventHandler, type ReactNode, type RefObject } from "react";
import Link from "next/link";
import LoadingState from "@/components/LoadingState";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import DashboardDetailRow from "@/components/ledger/DashboardDetailRow";
import { buildDashboardDetailEmoji } from "@/lib/ledger/dashboard-detail-emoji";
import SalesReceiptDetails from "@/components/ledger/SalesReceiptDetails";
import { BarSheet } from "@/components/bar/keeping/KeepingUi";
import { getBusinessDate } from "@/lib/common/business-time";
import {
  buildDashboardReport,
  previousLedgerMonth,
  shiftLedgerMonth,
  type BreakdownChange,
  type DashboardLedgerData,
  MISSING_MEMO_PREFIX,
} from "@/lib/ledger/dashboard-report";
import { ledgerMonthHref, selectedLedgerMonth } from "@/lib/ledger/month-query";
import {
  buildProvisionalOperatingProfit,
  type CardSettlementSource,
  type ProvisionalOperatingProfit,
} from "@/lib/ledger/provisional-operating-profit";
import type { LedgerPayrollCost } from "@/lib/ledger/payroll-cost";
import { useLanguage } from "@/lib/language-context";
import { calculateOperatingResidual } from "@/lib/ledger/operating-residual";
import { rentText } from "@/lib/ledger/rent-text";
import { compactLedgerMoney, formatLedgerShare } from "@/lib/ledger/dashboard-money";
import { buildMonthlyBepProgress, ESTIMATED_BEP_POLICY, isBepReferenceMonth } from "@/lib/ledger/bep-estimate";
import { CashComparison, Distribution, expenseCategoryColor, MonthlyBalances, Waterfall } from "./DashboardCharts";
import styles from "./ledger-dashboard.module.css";

const text = {
  ko: {
    monthInput: "조회 월",
    monthYear: "연도",
    monthPart: "월",
    monthApply: "조회",
    previousMonth: "이전 달",
    nextMonth: "다음 달",
    loading: "월간 경영 리포트를 불러오는 중입니다.",
    error: "월간 경영 리포트를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.",
    income: "당월 수입",
    expense: "당월 지출",
    cashDifference: "수입·지출 차액",
    balance: "현재 보유금",
    monthEndBalance: "월말 보유금",
    incomeComposition: "수입 구성",
    expenseComposition: "지출 구성",
    cashFlow: "이번 달 자금 흐름",
    profitAndLossNote: "실제 입출금일이 아닌 해당 월에 발생한 수익·비용 기준",
    operatingIncome: "당월 영업수익",
    operatingExpense: "당월 영업비용",
    operatingProfit: "영업이익",
    salesOperatingProfit: "매출 기준 영업이익",
    provisionalOperatingProfit: "잠정 영업이익",
    provisionalNote: "현재까지 발생 기준 · 미확정 급여와 카드수수료 예상분 포함",
    cardFeePendingNote: "지난달 미확정 수수료는 추가 비용에서 제외합니다. 마지막 입금 확인 및 관리자 정산 확정 후 해당 매출월에 반영됩니다.",
    managementProfit: "관리용 손익 · 기타수입 포함",
    currentLedgerProfit: "현재 장부상 손익 · 기타수입 포함",
    currentSalesProfit: "현재 장부상 영업이익 · 판매매출 기준",
    accrualSales: "발생주의 판매매출",
    otherIncome: "기타수입",
    payrollRecognized: "이미 반영된 인건비",
    payrollCompanyTotal: "회사부담 인건비 총액",
    payrollAdjustment: "추가 인건비",
    payrollReview: "인건비 검토 필요",
    payrollUntracked: "급여 추적 시작 전",
    payrollMismatch: "완료 배치와 원장 인식액이 일치하지 않습니다.",
    payrollBatchCostUnavailable: "완료 배치의 회사부담 금액을 확인할 수 없습니다.",
    payrollCalculationFailed: "급여 계산 결과를 확인할 수 없습니다.",
    cardFifoPending: "FIFO 원금 배분 · 수수료 미확정·미반영",
    cardSettled: "추가 비용 없음",
    cardEstimateExcluded: "추정 근거 미확인 · 미반영",
    cardAttributionUnavailable: "카드 정산 차액의 매출월 귀속을 조회하지 못했습니다.",
    managementNote: "현재 장부상 손익에 추가 인건비와 추정 근거가 확인된 카드수수료를 반영합니다.",
    snapshotNote: "마감본은 마감 당시 판매매출 기준입니다. 마감 후 확정된 비용은 현재 원장에 반영됩니다.",
    cardPastExcluded: "지난달 미확정 · 추가 미반영",
    ledgerExpense: "반영된 운영비용",
    unrecognizedPayroll: "추가 급여비용",
    payrollCost: "급여/인건비",
    payrollPredicted: "예상",
    payrollFinalized: "확정",
    checking: "확인 중",
    cardFeeEstimate: "미정산 카드수수료 예상",
    provisionalExpense: "잠정 영업비용",
    provisional: "잠정",
    needsCheck: "계산 확인 필요",
    detail: "상세보기",
    provisionalDetailTitle: "잠정 영업이익 상세",
    operatingProfitDetailTitle: "영업이익 상세",
    close: "닫기",
    estimateUnavailable: "예상 불가",
    openingBalance: "월초 보유금",
    receivedIncome: "실제 수입",
    reclassifiedIncoming: "매출 재분류 거래의 실제 입금",
    reclassifiedOutgoing: "매출 재분류 거래의 실제 출금",
    reclassifiedSalesNote: (amount: string) => `재분류 거래 중 매출 ${amount}`,
    paymentSwitchNote: (amount: string) => `결제수단 변경 배분 ${amount}`,
    balanceAdjustmentNote: (amount: string) => `잔액 조정으로 남은 금액 ${amount}`,
    investment: "투자금 입·출금",
    otherAdjustment: "기타 자금조정",
    deficitToSurplus: "적자 → 흑자",
    surplusToDeficit: "흑자 → 적자",
    reconciliationWarning: "확인 필요 차이",
    cashFlowMatched: "잔액 대조 차이",
    cashExpense: "실제 지출",
    empty: "표시할 내역이 없습니다.",
    newItem: "신규",
    accrualCheck: "발생 기준 점검",
    accrualCheckNote: "영업이익의 비용을 귀속 월 기준으로 나누고, 기술적 보정·상쇄와 마감 이후 변경을 따로 보여줍니다.",
    closeComparison: "마감 스냅샷 대조",
    closedProfit: (revision: number | null) => revision ? `${revision}차 마감 영업이익 · 판매매출 기준` : "마감 영업이익 · 판매매출 기준",
    ledgerChangeAfterClose: "마감 후 원장 변경",
    revenueDelta: "매출 변경",
    expenseDelta: "비용 변경",
    cardAttribution: "마감 손익비용과의 카드 귀속 차이",
    otherIncomeOutsideClose: "기타 수입 (마감 영업이익 제외)",
    currentOperatingProfit: "현재 원장 기준 영업이익",
    driftNote: "마감 이후 원장이 변경되었습니다. 재마감 전까지 마감 금액과 현재 금액이 다릅니다.",
    noDriftNote: "마감 이후 원장 변경이 없습니다.",
    accrualExpense: "영업비용 구성 (발생 기준)",
    accrualExpenseNote: "실제 지급일이 아닌 귀속 월 기준입니다. 기술적 보정·상쇄는 일반 비용 분류와 분리해 표시합니다.",
    preCorrectionExpense: "보정 전 원장 비용",
    postCorrectionExpense: "보정 후 원장 비용",
    closeBasisExpense: "마감 기준 손익비용 (현재 원장)",
    technicalCorrections: "기술적 보정·상쇄",
    technicalNote: "2026년 8월 시트 합계보정(#1055)과 그 금액을 상세 거래로 옮기며 만든 상쇄입니다. 실제 운영비가 아니며, 상세 거래와 합쳐 시트 총액에 맞춥니다. 음수는 상세 거래로 이미 옮겨진 금액입니다.",
    revenueAdjustments: "매출 정정 내역",
    revenueAdjustmentsNote: "정정이 기록된 날짜와 실제 귀속 날짜를 함께 표시합니다.",
    recordedOn: "기록일",
    otherDate: "날짜 미지정",
    nonExpense: "비용이 아닌 자금 이동",
    nonExpenseNote: "임대료 선납은 지급 시 비용이 아니며, 월 임대료는 매월 발생 비용으로만 반영됩니다. 준비금 적립·해제는 보유금 안의 구분이며 영업비용이 아닙니다.",
    prepaidPayments: "선급비용 지급 (임대료 선납 등)",
    reserveAllocated: "준비금 적립",
    reserveReleased: "준비금 해제·사용",
  },
  vi: {
    monthInput: "Tháng báo cáo",
    monthYear: "Năm",
    monthPart: "Tháng",
    monthApply: "Xem báo cáo",
    previousMonth: "Tháng trước",
    nextMonth: "Tháng sau",
    loading: "Đang tải báo cáo quản trị tháng.",
    error: "Không thể tải báo cáo quản trị tháng. Vui lòng thử lại sau.",
    income: "Thu nhập tháng",
    expense: "Chi phí tháng",
    cashDifference: "Chênh lệch thu·chi",
    balance: "Tiền hiện có",
    monthEndBalance: "Tiền cuối tháng",
    incomeComposition: "Cơ cấu thu nhập",
    expenseComposition: "Cơ cấu chi phí",
    cashFlow: "Dòng tiền tháng này",
    profitAndLossNote: "Theo doanh thu·chi phí phát sinh trong tháng, không theo ngày thu chi thực tế",
    operatingIncome: "Doanh thu kinh doanh tháng",
    operatingExpense: "Chi phí kinh doanh tháng",
    operatingProfit: "Lợi nhuận hoạt động",
    salesOperatingProfit: "Lợi nhuận tính theo doanh thu",
    provisionalOperatingProfit: "Lợi nhuận tạm tính",
    provisionalNote: "Tính đến hiện tại · gồm lương chưa chốt và phí thẻ ước tính",
    cardFeePendingNote: "Phí thẻ chưa xác nhận của các tháng trước chưa được tính thêm. Phí được ghi nhận vào tháng bán hàng sau khi kiểm tra khoản tiền về cuối cùng và quản trị viên xác nhận quyết toán.",
    managementProfit: "Lợi nhuận quản trị · gồm thu nhập khác",
    currentLedgerProfit: "Lợi nhuận theo sổ hiện tại · gồm thu nhập khác",
    currentSalesProfit: "Lợi nhuận hoạt động theo sổ hiện tại · theo doanh thu bán hàng",
    accrualSales: "Doanh thu bán hàng theo phát sinh",
    otherIncome: "Thu nhập khác",
    payrollRecognized: "Chi phí nhân công đã ghi nhận",
    payrollCompanyTotal: "Tổng chi phí nhân công công ty chịu",
    payrollAdjustment: "Chi phí nhân công bổ sung",
    payrollReview: "Cần kiểm tra chi phí nhân công",
    payrollUntracked: "Trước thời kỳ theo dõi lương",
    payrollMismatch: "Chi phí của đợt lương đã hoàn tất lệch với số ghi sổ.",
    payrollBatchCostUnavailable: "Chưa xác minh được chi phí công ty chịu của đợt lương đã hoàn tất.",
    payrollCalculationFailed: "Chưa xác minh được kết quả tính lương.",
    cardFifoPending: "Đã phân bổ tiền gốc theo FIFO · phí chưa xác nhận và chưa ghi nhận",
    cardSettled: "Không có chi phí bổ sung",
    cardEstimateExcluded: "Chưa xác minh được cơ sở ước tính · chưa tính vào chi phí",
    cardAttributionUnavailable: "Không tải được chênh lệch thẻ theo tháng bán hàng.",
    managementNote: "Lợi nhuận quản trị tính thêm chi phí nhân công bổ sung và phí thẻ có căn cứ ước tính.",
    snapshotNote: "Bản chốt tính theo doanh thu bán hàng tại thời điểm chốt. Chi phí xác nhận sau đó được ghi vào sổ cái hiện tại.",
    cardPastExcluded: "Phí tháng trước chưa xác nhận · chưa tính thêm",
    ledgerExpense: "Chi phí hoạt động đã ghi nhận",
    unrecognizedPayroll: "Chi phí lương bổ sung",
    payrollCost: "Chi phí lương",
    payrollPredicted: "Dự kiến",
    payrollFinalized: "Đã chốt",
    checking: "Đang kiểm tra",
    cardFeeEstimate: "Phí thẻ chưa quyết toán (ước tính)",
    provisionalExpense: "Chi phí tạm tính",
    provisional: "Tạm tính",
    needsCheck: "Cần kiểm tra",
    detail: "Chi tiết",
    provisionalDetailTitle: "Chi tiết lợi nhuận tạm tính",
    operatingProfitDetailTitle: "Chi tiết lợi nhuận hoạt động",
    close: "Đóng",
    estimateUnavailable: "Chưa ước tính được",
    openingBalance: "Tiền đầu tháng",
    receivedIncome: "Tiền thực thu",
    reclassifiedIncoming: "Tiền vào thực tế của các giao dịch phân loại lại",
    reclassifiedOutgoing: "Tiền ra thực tế của các giao dịch phân loại lại",
    reclassifiedSalesNote: (amount: string) => `Doanh thu từ giao dịch phân loại lại ${amount}`,
    paymentSwitchNote: (amount: string) => `Phân bổ đổi phương thức thanh toán ${amount}`,
    balanceAdjustmentNote: (amount: string) => `Phần còn lại trong điều chỉnh số dư ${amount}`,
    investment: "Tiền đầu tư vào·ra",
    otherAdjustment: "Điều chỉnh vốn khác",
    deficitToSurplus: "Lỗ → lãi",
    surplusToDeficit: "Lãi → lỗ",
    reconciliationWarning: "Chênh lệch cần kiểm tra",
    cashFlowMatched: "Chênh lệch đối chiếu số dư",
    cashExpense: "Tiền thực chi",
    empty: "Không có dữ liệu để hiển thị.",
    newItem: "Mới",
    accrualCheck: "Kiểm tra theo phát sinh",
    accrualCheckNote: "Chia chi phí của lợi nhuận theo tháng ghi nhận, tách riêng điều chỉnh kỹ thuật·bù trừ và thay đổi sau khi chốt sổ.",
    closeComparison: "Đối chiếu bản chốt sổ",
    closedProfit: (revision: number | null) => revision ? `Lợi nhuận bản chốt lần ${revision} · theo doanh thu bán hàng` : "Lợi nhuận bản chốt · theo doanh thu bán hàng",
    ledgerChangeAfterClose: "Thay đổi sổ sau khi chốt",
    revenueDelta: "Thay đổi doanh thu",
    expenseDelta: "Thay đổi chi phí",
    cardAttribution: "Chênh lệch phân bổ thẻ so với chi phí chốt sổ",
    otherIncomeOutsideClose: "Thu nhập khác (ngoài lợi nhuận chốt sổ)",
    currentOperatingProfit: "Lợi nhuận theo sổ hiện tại",
    driftNote: "Sổ đã thay đổi sau khi chốt. Số chốt và số hiện tại khác nhau cho đến khi chốt lại.",
    noDriftNote: "Không có thay đổi sổ sau khi chốt.",
    accrualExpense: "Cơ cấu chi phí kinh doanh (theo phát sinh)",
    accrualExpenseNote: "Theo tháng ghi nhận, không theo ngày chi thực tế. Điều chỉnh kỹ thuật·bù trừ được tách khỏi các phân loại chi phí thông thường.",
    preCorrectionExpense: "Chi phí sổ trước điều chỉnh",
    postCorrectionExpense: "Chi phí sổ sau điều chỉnh",
    closeBasisExpense: "Chi phí theo chuẩn chốt sổ (sổ hiện tại)",
    technicalCorrections: "Điều chỉnh kỹ thuật·bù trừ",
    technicalNote: "Điều chỉnh tổng theo bảng tính tháng 8/2026 (#1055) và các bút toán bù trừ khi chuyển số tiền đó sang giao dịch chi tiết. Không phải chi phí vận hành thực tế; cộng với giao dịch chi tiết để khớp tổng bảng tính. Số âm là phần đã chuyển sang giao dịch chi tiết.",
    revenueAdjustments: "Điều chỉnh doanh thu",
    revenueAdjustmentsNote: "Hiển thị cả ngày ghi điều chỉnh và ngày phát sinh thực tế.",
    recordedOn: "Ngày ghi",
    otherDate: "Không rõ ngày",
    nonExpense: "Dòng tiền không phải chi phí",
    nonExpenseNote: "Tiền thuê trả trước không phải chi phí khi trả; tiền thuê hằng tháng chỉ ghi nhận là chi phí phát sinh mỗi tháng. Trích lập·giải phóng quỹ dự phòng chỉ phân loại trong tiền hiện có, không phải chi phí kinh doanh.",
    prepaidPayments: "Chi trả trước (tiền thuê trả trước, v.v.)",
    reserveAllocated: "Trích lập quỹ dự phòng",
    reserveReleased: "Giải phóng·sử dụng quỹ dự phòng",
  },
} as const;

const vietnameseCategoryNames: Record<string, string> = {
  "실제 매출입금": "Doanh thu thực nhận",
  "영업수입": "Thu nhập kinh doanh",
  "POS 매출": "Doanh thu POS",
  "기타 수입": "Thu nhập khác",
  "예금이자": "Lãi tiền gửi",
  "매입비": "Chi phí mua hàng",
  "식자재 매입": "Nguyên liệu thực phẩm",
  "주류 매입": "Đồ uống có cồn",
  "음료·BAR 재료": "Nguyên liệu đồ uống & BAR",
  "소모품·잡화": "Vật tư tiêu hao",
  "인건비": "Chi phí nhân sự",
  "공과금": "Điện nước",
  "임차·시설비": "Thuê & cơ sở vật chất",
  "일반관리비": "Chi phí quản lý chung",
  "선급·기타지출": "Chi trả trước & khác",
  "이월·기타조정": "Điều chỉnh chuyển kỳ & khác",
  "기타 실제지출": "Chi thực tế khác",
  "급여 지급": "Chi trả lương",
  "미배분 미지급금 지급": "Thanh toán công nợ chưa phân bổ",
  "선급비용 지급": "Chi phí trả trước",
  "잔액 조정": "Điều chỉnh số dư",
  "장부 정정": "Điều chỉnh sổ",
  "세부분류 없음": "Chưa phân loại chi tiết",
  "분류 미지정": "Chưa phân loại",
  "급여/인건비": "Lương/nhân sự",
  "보험·복리후생": "Bảo hiểm·phúc lợi",
  "보험": "Bảo hiểm",
  "식자재": "Nguyên liệu",
  "전월 급여 지급": "Chi lương tháng trước",
  "당월 가불 지급": "Tạm ứng lương trong tháng",
  "보험 실제 납부": "Bảo hiểm đã đóng",
  "거래처 지급 · 연결 확인 필요": "Chi nhà cung cấp · Chờ xác nhận liên kết",
  "거래처 지급 차액": "Chênh lệch chi nhà cung cấp",
  "정산 할인": "Chiết khấu thanh toán",
  "복리후생": "Phúc lợi",
  "직원 식대": "Tiền ăn nhân viên",
  "직원 주거비": "Nhà ở nhân viên",
  "임대료": "Tiền thuê mặt bằng",
  "기타 비용": "Chi phí khác",
};

type ProvisionalSources = {
  // Month payroll cost (any month); null while the request is in flight.
  payroll: LedgerPayrollCost | null;
  payrollLoading: boolean;

};
type DashboardState = {
  month: string;
  current: DashboardLedgerData;
  previousCard: CardSettlementSource | null;
  provisional: ProvisionalSources;
};

// A failed source becomes null so the base dashboard still renders and the
// provisional profit shows "needs check" instead of treating the cost as 0.
async function loadOptionalMonthBody<T>(url: string, month: string, signal: AbortSignal, pick: (body: Record<string, unknown>) => T) {
  try {
    const response = await fetch(url, { cache: "no-store", signal });
    const body = await response.json();
    return response.ok && body?.ok !== false && body?.month === month ? pick(body) : null;
  } catch {
    return null;
  }
}

// Month payroll cost (finalized / predicted). A failed request is "unavailable",
// never a silent 0.
async function loadPayrollCost(month: string, signal: AbortSignal): Promise<LedgerPayrollCost> {
  const payroll = await loadOptionalMonthBody(`/api/admin/ledger/payroll-cost?month=${month}`, month, signal, (body) => body as unknown as LedgerPayrollCost);
  return payroll ?? { month, status: "unavailable", amount: null, recognizedAmount: null, adjustment: null, batchStatus: null, reason: "PAYROLL_COST_LOAD_FAILED" };
}
type DashboardReportData = ReturnType<typeof buildDashboardReport>;
type DashboardText = (typeof text)["ko"] | (typeof text)["vi"];

const money = (amount: number) =>
  `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 3 }).format(amount)} ₫`;

const categoryLabel = (name: string, lang: "ko" | "vi") => lang === "vi" ? vietnameseCategoryNames[name] ?? name : name;
const share = (amount: number, total: number) => total === 0 ? 0 : (amount / Math.abs(total)) * 100;
function LedgerDashboardContent() {
  const { lang } = useLanguage();
  const copy = text[lang];
  const [activeTab, setActiveTab] = useState<"profit" | "cash">("profit");
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const month = selectedLedgerMonth(searchParams.get("month"), getBusinessDate().slice(0, 7));
  const [year, monthPart] = month.split("-");
  const monthLabel = lang === "ko" ? `${year}년 ${Number(monthPart)}월` : `Tháng ${Number(monthPart)}/${year}`;
  const monthPickerRef = useRef<HTMLDetailsElement>(null);
  const monthSummaryRef = useRef<HTMLElement>(null);
  const previousMonth = previousLedgerMonth(month);
  const isCurrentMonth = month === getBusinessDate().slice(0, 7);
  const [dashboardState, setDashboardState] = useState<DashboardState | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [expandedExpenses, setExpandedExpenses] = useState<Set<number>>(() => new Set());
  const requestSequenceRef = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    const requestSequence = ++requestSequenceRef.current;
    void (async () => {
      await Promise.resolve();
      if (controller.signal.aborted) return;
      setLoading(true);
      setError(false);
      try {
        // The payroll engine loads independently of the ledger and cash report.
        const payrollPromise = loadPayrollCost(month, controller.signal);
        const response = await fetch(`/api/admin/ledger?month=${month}&scope=dashboard`, { cache: "no-store", signal: controller.signal });
        const currentBody: DashboardLedgerData & { ok?: boolean } = await response.json();
        if (!response.ok || currentBody.ok !== true || currentBody.month !== month) throw new Error("DASHBOARD_LOAD_FAILED");
        if (controller.signal.aborted || requestSequence !== requestSequenceRef.current) return;
        setDashboardState({
          month,
          current: currentBody,
          previousCard: null,
          provisional: { payroll: null, payrollLoading: true },
        });
        void payrollPromise.then(payroll => {
          if (controller.signal.aborted || requestSequence !== requestSequenceRef.current || payroll.month !== month) return;
          setDashboardState(state => state && state.month === month
            ? { ...state, provisional: { ...state.provisional, payroll, payrollLoading: false } }
            : state);
        });
        if (isCurrentMonth && buildProvisionalOperatingProfit({
          isCurrentMonth, summary: currentBody.summary, payroll: null, currentCard: currentBody.cardEstimateInputs ?? null, previousCard: null,
        }).cardStatus === "rate_unavailable") {
          void loadOptionalMonthBody(`/api/admin/ledger?month=${previousMonth}&scope=card-rate`, previousMonth, controller.signal,
            body => body.cardEstimateInputs as CardSettlementSource).then(previousCard => {
            if (controller.signal.aborted || requestSequence !== requestSequenceRef.current) return;
            setDashboardState(state => state?.month === month ? { ...state, previousCard } : state);
          });
        }
      } catch (cause) {
        if ((cause as Error).name !== "AbortError" && requestSequence === requestSequenceRef.current) setError(true);
      } finally {
        if (!controller.signal.aborted && requestSequence === requestSequenceRef.current) setLoading(false);
      }
    })();
    return () => {
      controller.abort();
      requestSequenceRef.current += 1;
    };
  }, [month, previousMonth, isCurrentMonth]);

  const report = useMemo(
    () => dashboardState?.month === month
      ? buildDashboardReport(dashboardState.current)
      : null,
    [dashboardState, month],
  );
  const operatingResult = useMemo(
    () => dashboardState?.month === month
      ? buildProvisionalOperatingProfit({
        isCurrentMonth,
        summary: dashboardState.current.summary,
        payroll: dashboardState.provisional.payroll,
        payrollLoading: dashboardState.provisional.payrollLoading,
        currentCard: dashboardState.current.cardEstimateInputs ?? null,
        previousCard: dashboardState.previousCard,
      })
      : null,
    [dashboardState, month, isCurrentMonth],
  );

  function selectMonth(nextMonth: string) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(nextMonth)) return;
    if (monthPickerRef.current) monthPickerRef.current.open = false;
    if (nextMonth === month) return;
    setLoading(true);
    setExpandedExpenses(new Set());
    router.push(ledgerMonthHref(pathname, searchParams.toString(), nextMonth), { scroll: false });
  }

  const selectedPeriod = dashboardState?.month === month && !error ? dashboardState.current : null;
  const monthStatus = selectedPeriod === null ? null : selectedPeriod.periodAvailable === false
    ? (lang === "ko" ? "조회 가능한 월 자료가 없습니다." : "Chưa có dữ liệu cho tháng đã chọn.")
    : selectedPeriod.fundsView.mode === "closed_snapshot"
      ? (lang === "ko" ? "월마감 완료" : "Đã chốt tháng")
      : (lang === "ko" ? "미마감 · 잠정" : "Chưa chốt · Tạm tính");

  return <main className={styles.page}>
    <section className={styles.monthCard} aria-label={copy.monthInput}>
      <div className={styles.monthNavigation}>
        <button type="button" className={styles.monthButton} onClick={() => selectMonth(shiftLedgerMonth(month, -1))} aria-label={copy.previousMonth}>{lang === "vi" ? "Trước" : "이전"}</button>
        <details ref={monthPickerRef} className={styles.monthField} onKeyDown={(event) => {
          if (event.key !== "Escape" || !event.currentTarget.open) return;
          event.preventDefault();
          event.currentTarget.open = false;
          monthSummaryRef.current?.focus();
        }}>
          <summary ref={monthSummaryRef} className={styles.monthInput} aria-label={`${copy.monthInput}, ${monthLabel}`} onClick={() => {
            const picker = monthPickerRef.current;
            if (picker && !picker.open) picker.querySelector("form")?.reset();
          }}>{monthLabel}</summary>
          <form key={month} className={styles.monthEditor} onSubmit={(event) => {
            event.preventDefault();
            const fields = new FormData(event.currentTarget);
            selectMonth(`${fields.get("year")}-${fields.get("month")}`);
            monthSummaryRef.current?.focus();
          }}>
            <label>{copy.monthYear}<input name="year" type="text" inputMode="numeric" pattern="[0-9]{4}" maxLength={4} required defaultValue={year} /></label>
            <label>{copy.monthPart}<select name="month" defaultValue={monthPart}>
              {Array.from({ length: 12 }, (_, index) => <option key={index} value={String(index + 1).padStart(2, "0")}>{index + 1}</option>)}
            </select></label>
            <button type="submit" className={styles.monthButton}>{copy.monthApply}</button>
          </form>
        </details>
        <button type="button" className={styles.monthButton} onClick={() => selectMonth(shiftLedgerMonth(month, 1))} aria-label={copy.nextMonth}>{lang === "vi" ? "Sau" : "다음"}</button>
      </div>
      {monthStatus ? <p className={styles.monthStatus}>{monthStatus}</p> : null}
    </section>

    {error ? <section role="alert" className={`${styles.statusCard} ${styles.error}`}>{copy.error}</section> : null}
    {loading && !report ? <LoadingState label={copy.loading} variant="page" /> : null}
    {report && operatingResult && dashboardState?.month === month ? <DashboardReport
      key={month}
      copy={copy}
      lang={lang}
      fundsMode={dashboardState.current.fundsView.mode}
      data={dashboardState.current}
      activeTab={activeTab}
      setActiveTab={setActiveTab}
      report={report}
      month={month}
      detailEmoji={buildDashboardDetailEmoji(dashboardState.current)}
      salesReceiptExplanation={dashboardState.current.salesReceiptExplanation}
      operatingResult={operatingResult}
      accrual={dashboardState.current.accrual}
      expandedExpenses={expandedExpenses}
      onToggleExpense={(id) => setExpandedExpenses((current) => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id); else next.add(id);
        return next;
      })}
    /> : null}
  </main>;
}

function displayMonth(month: string, lang: "ko" | "vi", short = false) {
  return new Intl.DateTimeFormat(lang === "ko" ? "ko-KR" : "vi-VN", {
    month: short ? "numeric" : "long", year: "numeric", timeZone: "UTC",
  }).format(new Date(month + "-01T00:00:00Z"));
}

function DashboardReport({ detailEmoji, copy, lang, fundsMode, data, report, month, salesReceiptExplanation, operatingResult, accrual, expandedExpenses, onToggleExpense, activeTab, setActiveTab }: {
  detailEmoji: ReturnType<typeof buildDashboardDetailEmoji>;
  copy: DashboardText;
  lang: "ko" | "vi";
  fundsMode: DashboardLedgerData["fundsView"]["mode"];
  data: DashboardLedgerData;
  report: DashboardReportData;
  month: string;
  salesReceiptExplanation: DashboardLedgerData["salesReceiptExplanation"];
  operatingResult: ProvisionalOperatingProfit;
  accrual: DashboardLedgerData["accrual"];
  expandedExpenses: Set<number>;
  onToggleExpense: (id: number) => void;
  activeTab: "profit" | "cash";
  setActiveTab: (tab: "profit" | "cash") => void;
}) {
  type Sheet = "sales" | "profit" | "funds" | "cash" | "expense" | "income" | "outflow" | "bep" | "bepMonthly" | "average";
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [expenseIndex, setExpenseIndex] = useState(0);
  const [incomeCategory, setIncomeCategory] = useState<number | undefined>();
  const returnFocusRef = useRef<HTMLButtonElement>(null);
  const open = (target: Sheet, event: MouseEvent<HTMLButtonElement>) => {
    returnFocusRef.current = event.currentTarget;
    setSheet(target);
  };
  const close = () => setSheet(null);
  const detail = (target: Sheet) => periodAvailable ? {
    label: copy.detail, onClick: (event: MouseEvent<HTMLButtonElement>) => open(target, event),
  } : undefined;
  const label = (ko: string, vi: string) => lang === "ko" ? ko : vi;
  const { cashFlow } = report;
  const periodAvailable = data.periodAvailable !== false;
  const managementProfit = periodAvailable ? operatingResult.operatingProfit : null;
  const closingLabel = fundsMode === "live" ? copy.balance : copy.monthEndBalance;
  const salesLabel = label("판매매출", "Doanh thu bán hàng");
  const changeLabel = label("자금 증감", "Biến động quỹ");
  const profitLabel = label("관리용 손익", "Lợi nhuận quản trị");
  const averageDailyLabel = label("POS 평균 일매출", "Doanh thu POS TB/ngày");
  const dailyBepLabel = label("일일 추정 BEP", "BEP ước tính/ngày");
  const cashDifferenceLabel = label("수입·지출 차액", "Chênh lệch thực thu và thực chi");
  const salesAmount = periodAvailable ? data.summary.salesIncome ?? data.summary.income - data.summary.otherIncome : null;
  const funds = data.accounts.filter(account => account.is_business_fund && account.type !== "card_clearing" && account.code !== "card_clearing");
  const hasFunds = periodAvailable && funds.length > 0 && funds.every(account => Number.isFinite(account.balance) && Number.isFinite(account.openingBalance));
  const margin = managementProfit === null || operatingResult.recognizedRevenue <= 0 ? null
    : managementProfit / operatingResult.recognizedRevenue * 100;
  const percent = margin === null ? "—" : `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 2 }).format(margin)}%`;
  const profitPending = operatingResult.mode === "provisional" || data.insuranceReview;
  const profitNote = [operatingResult.payroll.status === "loading" ? copy.checking : managementProfit === null ? copy.needsCheck : profitPending ? copy.provisional : null,
    margin === null ? null : label("손익률", "Biên lợi nhuận") + " " + percent].filter(Boolean).join(" · ");
  const payrollEstimated = operatingResult.payroll.status === "predicted" ||
    (operatingResult.payroll.status === "review_required" && operatingResult.payroll.batchStatus !== "completed");
  const assetChange = hasFunds ? cashFlow.closingBalance - cashFlow.openingBalance : null;
  const fundMismatch = Math.abs(cashFlow.reconciliationDifference) >= 0.0005;
  // Fund-movement net (balance identity) vs the KPI difference: both contracts stay; label when they differ.
  const fundNet = cashFlow.receivedIncome - cashFlow.actualCashOutflow;
  const fundNetDiffers = Math.abs(fundNet - report.kpis.cashDifference) >= 0.0005;
  // BEP-02: display-only estimate from the versioned policy; no profit/cash value changes.
  const averageDaily = periodAvailable ? data.averageDailySales ?? null : null;
  const bepProgress = periodAvailable ? buildMonthlyBepProgress(salesAmount) : null;
  const bepReference = isBepReferenceMonth(month);
  const averageDailyNote = averageDaily === null ? (periodAvailable ? copy.needsCheck : undefined)
    : averageDaily.registeredDays === 0 ? label("등록 영업일 없음", "Chưa có ngày đã chốt")
      : [label("완료 일계 " + averageDaily.registeredDays + "일 기준", "Theo " + averageDaily.registeredDays + " ngày đã chốt"),
        averageDaily.unregisteredDays > 0 ? label("미확인 " + averageDaily.unregisteredDays + "일 제외", "Loại " + averageDaily.unregisteredDays + " ngày chưa xác nhận") : null,
      ].filter(Boolean).join(" · ");
  const bepNote = [label("추정 · VAT 포함", "Ước tính · gồm VAT"), bepReference ? label("참고 비교", "Tham khảo") : null].filter(Boolean).join(" · ");
  const compositionLabels = {
    empty: copy.empty, otherLabel: label("나머지 항목", "Các mục còn lại"), moreLabel: label("나머지 항목 보기", "Xem các mục còn lại"),
    signedNote: label("음수 조정의 금액과 부호를 표시합니다.", "Biểu đồ giữ nguyên số tiền và dấu của khoản điều chỉnh âm."),
  };
  const neg = (amount: number | null) => amount === null ? null : -amount;
  const cashSteps = [
    { label: copy.openingBalance, shortLabel: label("월초", "Đầu tháng"), amount: cashFlow.openingBalance, total: true },
    { label: copy.receivedIncome, shortLabel: label("수입", "Thực thu"), amount: cashFlow.receivedIncome },
    { label: copy.cashExpense, shortLabel: label("지출", "Thực chi"), amount: -cashFlow.actualCashOutflow },
    ...(cashFlow.reclassifiedMovements ? [{ label: label("매출 재분류 자금", "Dòng tiền phân loại lại"), shortLabel: label("재분류", "Phân loại lại"), amount: cashFlow.reclassifiedMovements.incoming - cashFlow.reclassifiedMovements.outgoing }] : []),
    { label: copy.investment, shortLabel: label("투자금", "Vốn"), amount: cashFlow.investmentCashFlow },
    { label: copy.otherAdjustment, shortLabel: label("기타 조정", "Điều chỉnh"), amount: cashFlow.otherFundAdjustment },
    { label: closingLabel, shortLabel: fundsMode === "live" ? label("현재", "Hiện tại") : label("기말", "Cuối tháng"), amount: cashFlow.closingBalance, total: true },
  ];
  const expenseRows = [
    ...(accrual?.expenses ?? []).map(row => ({ label: categoryLabel(row.name, lang), amount: row.amount, color: expenseCategoryColor(row.id, row.name) })),
    ...(accrual?.technical.total ? [{ label: copy.technicalCorrections, amount: accrual.technical.total, color: "#667281" }] : []),
    ...(operatingResult.cardAttributionAdjustment ? [{ label: copy.cardAttribution, amount: operatingResult.cardAttributionAdjustment, color: "#487689" }] : []),
    ...(operatingResult.payrollAdjustment ? [{ label: copy.payrollAdjustment, amount: operatingResult.payrollAdjustment, estimate: payrollEstimated, color: "#6f50aa" }] : []),
    ...(operatingResult.estimatedCardFee ? [{ label: copy.cardFeeEstimate, amount: operatingResult.estimatedCardFee, estimate: true }] : []),
  ];
  const { cardStatus, payroll, provisionalExpense, payrollAdjustment, cardAttributionAdjustment } = operatingResult;
  const displayedCost = expenseRows.reduce((sum, row) => sum + row.amount, 0);
  const costNotes = periodAvailable ? [
    !accrual ? label("발생비용 구성 자료 없음", "Thiếu dữ liệu cơ cấu chi phí dồn tích")
      : provisionalExpense !== null && Math.abs(displayedCost - provisionalExpense) >= 0.0005
        ? label("비용 구성 합계가 잠정비용과 다름", "Tổng cơ cấu khác chi phí tạm tính") : null,
    payroll.status === "loading" ? label("급여 산출 중", "Đang tính lương")
      : payroll.status === "unavailable" || payrollAdjustment === null ? label("급여 산출 불가", "Không tính được chi phí lương")
        : payroll.status === "review_required" ? copy.payrollReview : null,
    cardAttributionAdjustment === null ? copy.cardAttributionUnavailable : null,
    cardStatus === "unavailable" ? label("카드 정산 자료 조회 불가", "Không tải được dữ liệu đối soát thẻ")
      : cardStatus === "rate_unavailable" ? copy.cardEstimateExcluded
        : cardStatus === "past_unconfirmed" || cardStatus === "fifo_unconfirmed"
          ? label("미확정 카드수수료는 기존 잠정비용에서 제외", "Chi phí tạm tính chưa gồm phí thẻ chưa xác nhận") : null,
  ].filter(Boolean) : [];
  const costTotalLabel = costNotes.length > 0 ? label("표시 비용", "Chi phí hiển thị")
    : profitPending ? copy.provisionalExpense : label("총비용", "Tổng chi phí");
  const selectedExpense = expenseRows[expenseIndex];
  const selectedGroup = accrual?.expenses[expenseIndex];
  const cashReview = data.cashClassification?.status ?? (!data.cashClassification?.installed ? "unavailable" :
    data.cashClassification.invalid > 0 ? "review_required" : data.cashClassification.applied > 0 ? "partial" : "unregistered");
  type CloseItem = { text: string; sheet?: "profit" | "cash"; href?: string };
  const cardHref = ledgerMonthHref("/admin/ledger/card-settlements", "", month);
  const payrollLoadFailed = payroll.status === "unavailable" && payroll.reason === "PAYROLL_COST_LOAD_FAILED";
  const cardDataUnavailable = cardStatus === "unavailable" || cardAttributionAdjustment === null;
  const closeGroups: { title: string; items: (CloseItem | null)[] }[] = [
    { title: label("확인 필요", "Cần kiểm tra"), items: [
      data.insuranceReview ? { text: label("보험료 귀속월 확인 필요", "Cần xác nhận tháng ghi nhận bảo hiểm") } : null,
      payroll.status === "review_required" || (payroll.status === "unavailable" && !payrollLoadFailed)
        ? { text: copy.payrollReview, sheet: "profit" } : null,
      data.cardDepositDifference
        ? { text: label("카드 입금액과 정산 기록이 다름", "Tiền thẻ nhận về lệch với hồ sơ đối soát"), sheet: "cash" } : null,
      data.cashClassification?.revenueConflicts
        ? { text: label("매출 재분류와 실제 자금 이동 불일치", "Phân loại lại doanh thu chưa khớp dòng tiền thực tế") } : null,
      cashReview === "review_required"
        ? { text: label("수입·지출 분류 증빙 또는 월 검토 필요", "Cần rà soát chứng từ phân loại thu chi hoặc trạng thái của tháng") } : null,
    ] },
    { title: label("확정 대기", "Chờ xác nhận"), items: [
      payroll.status === "predicted"
        ? { text: label("예상 급여 반영 · 급여 확정 대기", "Đã tính lương dự kiến · chờ chốt lương"), sheet: "profit" } : null,
      !cardDataUnavailable && cardStatus !== "settled"
        ? { text: cardStatus === "estimated"
          ? label("카드수수료 예상액 반영 · 정산 확정 대기", "Đã tính phí thẻ ước tính · chờ chốt đối soát")
          : label("카드수수료 미반영 · 정산 확정 대기", "Chưa tính phí thẻ · chờ chốt đối soát"), href: cardHref } : null,
    ] },
    { title: label("시스템 준비 상태", "Trạng thái hệ thống"), items: [
      payrollLoadFailed ? { text: label("급여 비용 조회 실패", "Không tải được chi phí lương"), sheet: "profit" } : null,
      cardDataUnavailable ? { text: label("카드 정산 비용 자료 조회 불가", "Không tải được dữ liệu chi phí đối soát thẻ"), href: cardHref } : null,
      !data.cashClassification ? null : cashReview === "unavailable"
        ? { text: label("수입·지출 분류 기능 미설치 또는 버전 미지원", "Chưa cài hoặc phiên bản chưa hỗ trợ phân loại thu chi") }
        : cashReview === "unregistered"
          ? { text: label("수입·지출 분류 미등록 · 월 검토 대기", "Chưa đăng ký phân loại thu chi · chờ rà soát tháng") }
          : cashReview === "partial"
            ? { text: label("수입·지출 분류 일부 반영 · 월 검토 대기", "Đã áp dụng một phần phân loại thu chi · chờ rà soát tháng") } : null,
    ] },
  ];
  const activeCloseGroups = closeGroups.map(group => ({
    title: group.title, items: group.items.filter(item => item !== null),
  })).filter(group => group.items.length > 0);
  const closeCount = activeCloseGroups.reduce((total, group) => total + group.items.length, 0);
  const footer = <button type="button" className={styles.sheetCloseButton} onClick={close}>{copy.close}</button>;
  return <>
    <nav className={styles.tabs} aria-label={label("장부 대시보드", "Bảng điều hành sổ quỹ")}>
      <button type="button" aria-pressed={activeTab === "profit"} onClick={() => setActiveTab("profit")}>{label("경영 손익", "Kết quả kinh doanh")}</button>
      <button type="button" aria-pressed={activeTab === "cash"} onClick={() => setActiveTab("cash")}>{label("자금 흐름", "Dòng tiền")}</button>
    </nav>

    {activeTab === "profit" ? <section className={styles.kpiGrid} aria-label="KPI">
      <KpiCard label={salesLabel} amount={salesAmount} tone="up" onClick={periodAvailable ? event => open("sales", event) : undefined} />
      <KpiCard label={profitLabel} amount={managementProfit} tone="up" note={profitNote}
        onClick={periodAvailable ? event => open("profit", event) : undefined} />
      <KpiCard label={averageDailyLabel} amount={averageDaily?.average ?? null} tone="up" note={averageDailyNote}
        onClick={periodAvailable ? event => open("average", event) : undefined} />
      <KpiCard label={dailyBepLabel} amount={ESTIMATED_BEP_POLICY.dailyTarget} note={bepNote} onClick={event => open("bep", event)} />
    </section> : <section className={styles.kpiGrid} aria-label="KPI">
      <KpiCard label={closingLabel} amount={hasFunds ? cashFlow.closingBalance : null} onClick={hasFunds ? event => open("funds", event) : undefined} />
      <KpiCard label={changeLabel} amount={assetChange} tone="up" signed
        note={label("월초 대비", "So với đầu tháng")} onClick={hasFunds ? event => open("cash", event) : undefined} />
      <KpiCard label={copy.receivedIncome} amount={periodAvailable ? report.kpis.income : null} tone="up"
        onClick={periodAvailable ? event => { setIncomeCategory(undefined); open("income", event); } : undefined} />
      <KpiCard label={copy.cashExpense} amount={periodAvailable ? report.kpis.expense : null}
        onClick={periodAvailable ? event => open("outflow", event) : undefined} />
    </section>}

    {periodAvailable && closeCount > 0 ? <details className={styles.reviewPanel} data-cash-review={cashReview}>
      <summary>
        <span>{label("월마감 준비 현황", "Chuẩn bị chốt tháng")}</span>
        <span>{label(closeCount + "건", closeCount + " mục")}</span>
      </summary>
      <div className={styles.reviewGroups}>
        {activeCloseGroups.map(group => <section key={group.title}>
          <h3>{group.title}</h3>
          <ul className={styles.reviewList}>
            {group.items.map(({ text, sheet, href }) => <li key={text}>
              <span>{text}</span>
              {sheet ? <button type="button" aria-haspopup="dialog" aria-label={text + " · " + copy.detail}
                onClick={event => open(sheet, event)}>{copy.detail} ›</button> : href ?
                <Link href={href} prefetch={false} aria-label={text + " · " + copy.detail}>{copy.detail} ›</Link> : null}
            </li>)}
          </ul>
        </section>)}
      </div>
    </details> : null}

    <div hidden={activeTab !== "profit"} className={styles.tabPanel}>
      <BepProgressCard lang={lang} progress={bepProgress} reference={bepReference} detailLabel={copy.detail}
        onDetail={event => open("bepMonthly", event)} />
      <div className={styles.charts}>
        <Waterfall title={label("손익 계산", "Diễn biến lợi nhuận")} detail={detail("profit")} estimateLabel={label("예상", "Ước tính")} rows={[
          { label: label("총 발생수입", "Tổng thu nhập dồn tích"), shortLabel: label("총수익", "Tổng thu"), amount: periodAvailable ? operatingResult.recognizedRevenue : null, total: true, tone: periodAvailable && operatingResult.recognizedRevenue > 0 ? "up" : undefined },
          { label: copy.ledgerExpense, shortLabel: operatingResult.cardAttributionAdjustment ? label("운영비용·카드 조정", "Chi phí hoạt động và điều chỉnh thẻ") : label("운영비용", "Chi phí hoạt động"), amount: periodAvailable ? neg(operatingResult.recognizedExpense) : null },
          ...(periodAvailable && operatingResult.payrollAdjustment !== 0 ? [{ label: copy.payrollAdjustment, shortLabel: label("추가 급여비용", "Chi phí lương bổ sung"), amount: neg(operatingResult.payrollAdjustment), estimate: payrollEstimated }] : []),
          ...(periodAvailable && operatingResult.estimatedCardFee !== null ? [{ label: copy.cardFeeEstimate, shortLabel: label("카드수수료", "Phí thẻ"), amount: -operatingResult.estimatedCardFee, estimate: true }] : []),
          { label: copy.managementProfit, shortLabel: label("관리 손익", "Lãi quản trị"), amount: managementProfit, total: true, tone: managementProfit !== null && managementProfit > 0 ? "up" : undefined },
        ]} />
        <Distribution {...compositionLabels} title={label("비용 구성", "Cơ cấu chi phí")} variant="donut"
          totalLabel={costTotalLabel} totalNote={costNotes.join(" · ")} estimateLabel={copy.payrollPredicted}
          rows={periodAvailable ? expenseRows.map((row, index) => ({
            ...row, onClick: (event: MouseEvent<HTMLButtonElement>) => { setExpenseIndex(index); open("expense", event); },
          })).sort((left, right) => right.amount - left.amount) : []} />
      </div>
      <div className={styles.charts}>
        <OperatingResidualCard month={month} lang={lang} operatingProfit={managementProfit} />
        <section className={styles.reportCard}>
          <h2 className={styles.sectionTitle}>{label("월별 매출·손익", "Doanh thu và lợi nhuận theo tháng")}</h2>
          <p className={styles.chartNote}>{label("동일 기준으로 비교할 수 있는 월별 자료가 없습니다.", "Chưa có số liệu tháng cùng cơ sở so sánh.")}</p>
        </section>
      </div>
      {periodAvailable && accrual ? <AccrualCheckCard copy={copy} lang={lang} accrual={accrual} managementProfit={managementProfit} /> : null}
    </div>

    {activeTab === "cash" ? <div className={styles.tabPanel}>
      <CashComparison title={label("실제 수입·지출", "Thực thu và thực chi")} detail={detail("cash")} rows={[
        { label: copy.receivedIncome, amount: periodAvailable ? report.kpis.income : null },
        { label: copy.cashExpense, amount: periodAvailable ? report.kpis.expense : null },
      ]} difference={periodAvailable ? report.kpis.cashDifference : null} differenceLabel={cashDifferenceLabel}
        note={label("실제 수입에서 실제 지출을 뺀 금액", "Thực thu trừ thực chi")} />
      <div className={styles.charts}>
        <div className={styles.tabPanel}>
          <Waterfall title={label("월간 보유금 변화", "Biến động số dư trong tháng")} detail={hasFunds ? detail("cash") : undefined}
            rows={hasFunds ? cashSteps : cashSteps.map(row => ({ ...row, amount: null }))} />
          {hasFunds ? <p className={styles.chartNote}>
            {Math.abs(cashFlow.reconciliationDifference) >= 0.0005
              ? copy.reconciliationWarning + " " + signedMoney(cashFlow.reconciliationDifference) : copy.cashFlowMatched + " " + exactMoney(0)}
          </p> : null}
        </div>
        <div className={styles.tabPanel}>
          <Distribution title={label("계좌별 보유금", "Số dư theo tài khoản")} variant="stack" empty={copy.empty} signedNote={compositionLabels.signedNote}
            zeroTotalNote={label("합계가 0이므로 비중을 표시할 수 없습니다.", "Tổng số dư bằng 0 nên không có tỷ trọng.")}
            rows={(hasFunds ? funds : []).map(account => ({ label: account.display_name ?? account.code ?? account.type, amount: account.balance }))} />
          {periodAvailable && data.cardPending ? <section className={styles.reportCard}>
            <h2 className={styles.sectionTitle}>{label("카드 정산대기", "Thẻ chờ đối soát")}</h2>
            <ReportValue label={label("월말 카드 정산대기", "Dư thẻ chờ đối soát cuối tháng")} amount={data.cardPending.monthEnd} />
            <ReportValue label={label("현재 당월 매출 미정산 원금", "Gốc doanh thu thẻ tháng này còn chờ đối soát")} amount={data.cardPending.outstanding} />
          </section> : null}
        </div>
      </div>
      <div className={styles.charts}>
        <Distribution {...compositionLabels} title={copy.incomeComposition} tone="up" rows={(periodAvailable ? report.income : []).map(row => ({
          label: categoryLabel(row.name, lang), amount: row.amount, onClick: (event: MouseEvent<HTMLButtonElement>) => {
            setIncomeCategory(row.id);
            open("income", event);
          },
        })).sort((left, right) => right.amount - left.amount)} />
        <Distribution {...compositionLabels} title={copy.expenseComposition} tone="down" rows={(periodAvailable ? report.expenses : []).map(row => ({
          label: categoryLabel(row.name, lang), amount: row.amount, onClick: (event: MouseEvent<HTMLButtonElement>) => {
            if (row.details.length > 0 && !expandedExpenses.has(row.id)) onToggleExpense(row.id);
            open("outflow", event);
          },
        })).sort((left, right) => right.amount - left.amount)} />
      </div>
      <MonthlyBalances title={label("월별 마감 보유금", "Số dư quỹ đã chốt theo tháng")}
        rows={(data.cashTrend ?? []).map(point => ({ label: displayMonth(point.month, lang, true), amount: point.balance }))}
        empty={label("비교 가능한 마감 보유금 없음", "Chưa có số dư đã chốt để so sánh")} />
    </div> : null}

    {sheet === "profit" ? <OperatingProfitSheet copy={copy} lang={lang} statusNote={profitNote} operatingResult={operatingResult} snapshot={accrual?.close} returnFocusRef={returnFocusRef} onClose={close}
      otherIncome={data.otherIncomeBreakdown} detailEmoji={detailEmoji} month={month} /> : null}

    {sheet === "bep" || sheet === "bepMonthly" ? <BarSheet kind="full" compact trapFocus title={sheet === "bep" ? dailyBepLabel : label("월간 추정 BEP 달성률", "Tỷ lệ đạt BEP ước tính tháng")} closeLabel={copy.close} returnFocusRef={returnFocusRef} onClose={close} footer={footer}>
      <BepDetail lang={lang} month={month} progress={bepProgress} reference={bepReference} monthlyOpen={sheet === "bepMonthly"} />
    </BarSheet> : null}
    {sheet === "average" ? <BarSheet kind="full" compact trapFocus title={averageDailyLabel} closeLabel={copy.close} returnFocusRef={returnFocusRef} onClose={close} footer={footer}>
      <AverageDailyDetail lang={lang} averageDaily={averageDaily} fallback={copy.needsCheck} />
    </BarSheet> : null}
    {sheet === "sales" ? <BarSheet kind="full" compact trapFocus title={salesLabel} closeLabel={copy.close} returnFocusRef={returnFocusRef} onClose={close} footer={footer}>
      <ReportValue label={salesLabel} amount={salesAmount} emphasis />
      <ReportValue label={label("POS 판매매출", "Doanh thu bán hàng POS")} amount={data.salesBreakdown?.pos ?? null} />
      <ReportValue label={label("추가 판매매출", "Doanh thu bán hàng bổ sung")} amount={data.salesBreakdown?.additional ?? null} />
      <ReportValue label={label("판매매출 재분류", "Doanh thu bán hàng đã phân loại lại")} amount={data.salesBreakdown?.reclassified ?? null} />
      {accrual?.revenueAdjustments.map(row => <ReportValue key={row.id} label={row.name} amount={row.amount} />)}
    </BarSheet> : null}
    {sheet === "funds" ? <BarSheet kind="full" compact trapFocus title={closingLabel} closeLabel={copy.close} returnFocusRef={returnFocusRef} onClose={close} footer={footer}>
      <ReportValue label={closingLabel} amount={cashFlow.closingBalance} emphasis />
      {funds.map((account, index) => <ReportValue key={account.code ?? index} label={account.display_name ?? account.code ?? account.type} amount={account.balance} />)}
    </BarSheet> : null}
    {sheet === "expense" && selectedExpense ? <BarSheet kind="full" compact trapFocus title={selectedExpense.label} closeLabel={copy.close} returnFocusRef={returnFocusRef} onClose={close} footer={footer}>
      <ReportValue label={selectedExpense.label} amount={selectedExpense.amount} emphasis />
      {selectedGroup ? <ExpenseCompositionDetail group={selectedGroup} lang={lang} month={month} /> :
        selectedExpense.label === copy.technicalCorrections ? accrual?.technical.items.map(item =>
          <ReportValue key={item.id} label={item.name} amount={item.amount} />) :
          <div className={styles.comparisonList}>
            <ReportValue label={copy.payrollCompanyTotal} amount={operatingResult.payroll.amount} />
            <ReportValue label={copy.payrollRecognized} amount={operatingResult.payroll.recognizedAmount} />
            <ReportValue label={copy.payrollAdjustment} amount={operatingResult.payrollAdjustment} />
            <ReportValue label={copy.cardAttribution} amount={operatingResult.cardAttributionAdjustment} />
            <ReportValue label={copy.cardFeeEstimate} amount={operatingResult.estimatedCardFee} />
          </div>}
    </BarSheet> : null}
    {sheet === "cash" ? <BarSheet kind="full" compact trapFocus title={copy.cashFlow} closeLabel={copy.close} returnFocusRef={returnFocusRef} onClose={close} footer={footer}>
      <SheetHeadline value={assetChange === null ? "—" : signedMoney(assetChange)} tone={assetChange === null || assetChange === 0 ? undefined : assetChange > 0 ? "up" : "down"}
        note={assetChange === null ? copy.needsCheck : assetChange > 0 ? label("월초 대비 보유금 증가", "Số dư tăng so với đầu tháng")
          : assetChange < 0 ? label("월초 대비 보유금 감소", "Số dư giảm so với đầu tháng") : label("월초 대비 변동 없음", "Không đổi so với đầu tháng")} />
      {hasFunds ? <>
        <div className={styles.sheetRows}>
          <SummaryRow label={copy.openingBalance} value={exactMoney(cashFlow.openingBalance)} />
          <SummaryRow label={closingLabel} value={exactMoney(cashFlow.closingBalance)} />
        </div>
        <h3 className={styles.sheetSubTitle}>{label("자금 변동 내역", "Chi tiết biến động quỹ")}</h3>
        {/* Same cashFlow terms as the reconciliation: these rows always add up to the fund change. */}
        <div className={styles.sheetRows}>
          <SummaryRow label={fundNetDiffers ? label("수입·지출 차액 (자금 변동 기준)", "Chênh lệch thu chi (theo biến động quỹ)") : label("수입·지출 차액", "Chênh lệch thu chi")}
            value={signedMoney(fundNet)} />
          {cashFlow.reclassifiedMovements ? <SummaryRow label={label("매출 재분류 자금", "Dòng tiền phân loại lại")}
            value={signedMoney(cashFlow.reclassifiedMovements.incoming - cashFlow.reclassifiedMovements.outgoing)} /> : null}
          <SummaryRow label={label("투자금 입출금", "Vốn góp vào/rút ra")} value={signedMoney(cashFlow.investmentCashFlow)} />
          <SummaryRow label={label("기타 자금조정", "Điều chỉnh quỹ khác")} value={signedMoney(cashFlow.otherFundAdjustment)} />
          <SummaryRow label={copy.cashFlowMatched} value={signedMoney(fundMismatch ? cashFlow.reconciliationDifference : 0)} tone={fundMismatch ? "warn" : undefined} />
        </div>
        {fundNetDiffers ? <p className={styles.sheetNote}>{label(`위 차액은 보유금 변동 기준이며, 실제 수입·지출 KPI 기준 차액 ${signedMoney(report.kpis.cashDifference)}과 집계 기준이 다릅니다.`,
          `Chênh lệch trên theo biến động số dư; khác cơ sở với chênh lệch theo KPI thực thu và thực chi ${signedMoney(report.kpis.cashDifference)}.`)}</p> : null}
        {fundMismatch ? <p className={styles.sheetWarning} role="status">{copy.reconciliationWarning + " " + signedMoney(cashFlow.reconciliationDifference)}</p> : null}
      </> : <p className={styles.sheetNote}>{label("보유금 자료를 확인할 수 없습니다.", "Không xác định được số dư quỹ.")}</p>}
      {data.cardDepositDifference && data.cardDepositDifference.movement !== data.cardDepositDifference.reconciliation
        ? <p className={styles.sheetWarning} role="status">{label("카드 입금 차이 확인 필요", "Cần kiểm tra chênh lệch tiền thẻ") + " " + signedMoney(data.cardDepositDifference.movement - data.cardDepositDifference.reconciliation)}</p> : null}
      <p className={styles.sheetNote}>{label("자금 증감은 보유금의 실제 변화이며 영업손익이 아닙니다.", "Biến động quỹ là thay đổi số dư thực tế, không phải lợi nhuận kinh doanh.")}</p>
      <SheetDetails summary={label("상세 자금 변동 근거", "Cơ sở biến động quỹ chi tiết")}>
        {hasFunds ? <section className={styles.reportCard}>
          <div className={styles.cashFlow}>
            <div className={styles.cashBalance}><span>{copy.openingBalance}</span><strong>{money(report.cashFlow.openingBalance)}</strong></div>
            <div className={styles.cashArrow}>↓</div>
            <CashLine sign={report.cashFlow.receivedIncome < 0 ? "−" : "+"} label={copy.receivedIncome} amount={Math.abs(report.cashFlow.receivedIncome)} positive={report.cashFlow.receivedIncome >= 0} />
            {report.cashFlow.reclassifiedMovements ? <>
              <CashLine sign="+" label={copy.reclassifiedIncoming} amount={report.cashFlow.reclassifiedMovements.incoming} positive />
              {report.cashFlow.reclassifiedMovements.outgoing > 0 ? <CashLine sign="−" label={copy.reclassifiedOutgoing} amount={report.cashFlow.reclassifiedMovements.outgoing} /> : null}
              <p className={styles.sectionNote}>{[
                copy.reclassifiedSalesNote(money(report.cashFlow.reclassifiedFundSales ?? 0)),
                report.cashFlow.paymentSwitchReceipts ? copy.paymentSwitchNote(money(report.cashFlow.paymentSwitchReceipts)) : null,
                report.cashFlow.balanceAdjustmentRemainder ? copy.balanceAdjustmentNote(money(report.cashFlow.balanceAdjustmentRemainder)) : null,
              ].filter(Boolean).join(" · ")}</p>
            </> : null}
            <CashLine sign={report.cashFlow.actualCashOutflow < 0 ? "+" : "−"} label={copy.cashExpense} amount={Math.abs(report.cashFlow.actualCashOutflow)} />
            <ReportValue label={cashDifferenceLabel} amount={report.kpis.cashDifference} />
            <CashLine sign={report.cashFlow.investmentCashFlow < 0 ? "−" : "+"} label={copy.investment} amount={Math.abs(report.cashFlow.investmentCashFlow)} positive={report.cashFlow.investmentCashFlow >= 0} />
            <CashLine sign={report.cashFlow.otherFundAdjustment < 0 ? "−" : "+"} label={copy.otherAdjustment} amount={Math.abs(report.cashFlow.otherFundAdjustment)} positive={report.cashFlow.otherFundAdjustment >= 0} />
            {Math.abs(report.cashFlow.reconciliationDifference) >= 0.0005 ? <CashLine sign={report.cashFlow.reconciliationDifference < 0 ? "−" : "+"} label={copy.reconciliationWarning} amount={Math.abs(report.cashFlow.reconciliationDifference)} positive={false} /> : <CashLine sign="" label={copy.cashFlowMatched} amount={0} positive />}
            <div className={styles.cashArrow}>↓</div>
            <div className={styles.cashBalance}><span>{fundsMode === "live" ? copy.balance : copy.monthEndBalance}</span><strong>{money(report.cashFlow.closingBalance)}</strong></div>
          </div>
        </section> : null}
        <BreakdownCard title={copy.incomeComposition} total={report.kpis.income} rows={report.income} detailEmoji={detailEmoji} lang={lang} empty={copy.empty} newLabel={copy.newItem} change={report.kpis.incomeChange} month={month} salesReceiptExplanation={salesReceiptExplanation} />
        <section className={styles.reportCard}>
          <div className={styles.sectionHeader}><h2 className={styles.sectionTitle}>{copy.expenseComposition}<CompositionChange change={report.kpis.expenseChange} /></h2><strong className={styles.sectionTotal}>{money(report.kpis.expense)}</strong></div>
          {report.expenses.length ? <div className={styles.breakdownList}>{report.expenses.map((row) => <ExpenseRow detailEmoji={detailEmoji} key={row.id} row={row} total={report.kpis.expense} lang={lang} newLabel={copy.newItem} expanded={expandedExpenses.has(row.id)} onToggle={() => onToggleExpense(row.id)} />)}</div> : <p className={styles.empty}>{copy.empty}</p>}
        </section>
        {data.cashReceiptEvidence?.length ? <section className={styles.reportCard}>
          <h2 className={styles.sectionTitle}>{label("수입·지출 제외 근거", "Chứng từ loại trừ khỏi thu chi")}</h2>
          {data.cashReceiptEvidence.map(row => <div key={row.transactionId}>
            <ReportValue label={`${row.kind === "noncash_writeoff" ? label("비현금 외상포기", "Xóa nợ phi tiền mặt") : label("정산 할인", "Chiết khấu thanh toán")} #${row.transactionId} ↔ #${row.relatedId} · ${label("감사", "Kiểm toán")} #${row.auditId}`}
              amount={-row.amount} />
            {row.paymentBeforeDiscount !== undefined
              ? <ReportValue label={label("할인 후 실제 지출", "Đã chi sau chiết khấu")} amount={row.paymentBeforeDiscount - row.amount} />
              : <ReportValue label={label("실제 수입·지출", "Thực thu và thực chi")} amount={0} />}
          </div>)}
        </section> : null}
        {data.cardPending ? <section className={styles.reportCard}>
          <ReportValue label={label("월말 카드 정산대기", "Dư thẻ chờ đối soát cuối tháng")} amount={data.cardPending.monthEnd} />
          <ReportValue label={label("현재 당월 매출 미정산 원금", "Gốc doanh thu thẻ tháng này còn chờ đối soát")} amount={data.cardPending.outstanding} />
        </section> : null}
        {data.cardDepositDifference ? <section className={styles.reportCard}>
          <h2 className={styles.sectionTitle}>{label("카드 입금 차이 확인", "Kiểm tra chênh lệch tiền thẻ")}</h2>
          <ReportValue label={label("장부 자금 이동", "Tiền thực nhận theo sổ quỹ")} amount={data.cardDepositDifference.movement} />
          <ReportValue label={label("카드 정산 기록", "Tiền theo hồ sơ đối soát")} amount={data.cardDepositDifference.reconciliation} />
        </section> : null}
        {data.cashClassification?.applied && data.cashReport.reclassifiedFundMovements ? <section className={styles.reportCard}>
          <h2 className={styles.sectionTitle}>{label("매출 재분류 산출 근거", "Cơ sở phân loại lại doanh thu")}</h2>
          <p className={styles.sectionNote}>{[
            copy.reclassifiedSalesNote(money(data.summary.reclassifiedFundSales ?? 0)),
            data.summary.paymentSwitchReceipts ? copy.paymentSwitchNote(money(data.summary.paymentSwitchReceipts)) : null,
            data.summary.balanceAdjustmentRemainder ? copy.balanceAdjustmentNote(signedMoney(data.summary.balanceAdjustmentRemainder)) : null,
          ].filter(Boolean).join(" · ")}</p>
        </section> : null}
      </SheetDetails>
    </BarSheet> : null}
    {sheet === "income" || sheet === "outflow" ? <BarSheet kind="full" compact trapFocus title={sheet === "income" ? copy.incomeComposition : copy.expenseComposition} closeLabel={copy.close} returnFocusRef={returnFocusRef} onClose={close} footer={footer}>
      {sheet === "income" ? <BreakdownCard initiallyExpanded={incomeCategory} title={copy.incomeComposition} total={report.kpis.income} rows={report.income} detailEmoji={detailEmoji} lang={lang} empty={copy.empty} newLabel={copy.newItem} change={report.kpis.incomeChange} month={month} salesReceiptExplanation={salesReceiptExplanation} /> : null}

      {sheet === "outflow" ? <section className={styles.reportCard}>
        <div className={styles.sectionHeader}><h2 className={styles.sectionTitle}>{copy.expenseComposition}<CompositionChange change={report.kpis.expenseChange} /></h2><strong className={styles.sectionTotal}>{money(report.kpis.expense)}</strong></div>
        {report.expenses.length ? <div className={styles.breakdownList}>{report.expenses.map((row) => <ExpenseRow detailEmoji={detailEmoji} key={row.id} row={row} total={report.kpis.expense} lang={lang} newLabel={copy.newItem} expanded={expandedExpenses.has(row.id)} onToggle={() => onToggleExpense(row.id)} />)}</div> : <p className={styles.empty}>{copy.empty}</p>}
      </section> : null}
    </BarSheet> : null}
  </>;
}

function OperatingProfitSheet({ copy, lang, statusNote, operatingResult, snapshot, returnFocusRef, onClose, otherIncome, detailEmoji, month }: {
  copy: DashboardText;
  lang: "ko" | "vi";
  statusNote: string;
  otherIncome?: DashboardLedgerData["otherIncomeBreakdown"];
  detailEmoji: ReturnType<typeof buildDashboardDetailEmoji>;
  month: string;
  operatingResult: ProvisionalOperatingProfit;
  snapshot?: NonNullable<DashboardLedgerData["accrual"]>["close"];
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const { payroll, cardStatus } = operatingResult;
  const payrollLabel = {
    predicted: copy.payrollPredicted, finalized: copy.payrollFinalized, review_required: copy.payrollReview,
    not_tracked: copy.payrollUntracked, unavailable: copy.estimateUnavailable, loading: copy.checking,
  }[payroll.status];
  const payrollBasis = payroll.status === "review_required" && payroll.amount !== null
    ? `${payroll.batchStatus === "completed" ? copy.payrollFinalized : copy.payrollPredicted} · ${payrollLabel}` : payrollLabel;
  const cardLabel = {
    estimated: copy.provisional, settled: copy.cardSettled, past_unconfirmed: copy.cardPastExcluded,
    fifo_unconfirmed: copy.cardFifoPending, unavailable: copy.estimateUnavailable, rate_unavailable: copy.cardEstimateExcluded,
  }[cardStatus];
  const payrollNote = payroll.reason === "PAYROLL_RECOGNITION_MISMATCH" ? copy.payrollMismatch
    : payroll.reason === "PAYROLL_BATCH_COST_UNAVAILABLE" ? copy.payrollBatchCostUnavailable
      : payroll.reason === "PAYROLL_CALCULATION_UNAVAILABLE" ? copy.payrollCalculationFailed : null;
  const label = (ko: string, vi: string) => lang === "ko" ? ko : vi;
  const profit = operatingResult.operatingProfit;
  const expense = operatingResult.provisionalExpense;
  // Display only: the costs added on top of the ledger, already inside provisionalExpense.
  const additionalCost = operatingResult.payrollAdjustment === null ? null : operatingResult.payrollAdjustment + (operatingResult.estimatedCardFee ?? 0);
  // Estimated payroll vs finalized payroll not yet booked in the ledger.
  const payrollLineLabel = payroll.status === "predicted" ? label("예상 인건비 (미확정)", "Chi phí lương dự kiến (chưa chốt)")
    : payroll.status === "finalized" ? label("확정 인건비 미반영분", "Chi phí lương đã chốt chưa ghi sổ")
      : payroll.status === "review_required" ? (payroll.batchStatus === "completed" ? label("확정 인건비 미반영분 · 검토 필요", "Chi phí lương đã chốt chưa ghi sổ · cần kiểm tra")
        : label("예상 인건비 (미확정) · 검토 필요", "Chi phí lương dự kiến (chưa chốt) · cần kiểm tra")) : copy.payrollAdjustment;
  const otherIncomeGap = otherIncome && Math.abs(otherIncome.difference) >= 0.0005 ? otherIncome.difference : 0;
  const payrollEstimated = payroll.status === "predicted" || (payroll.status === "review_required" && payroll.batchStatus !== "completed");
  // Cost status shown on the summary; the formula stays the existing provisional operating profit.
  const costStatus = [
    payroll.status === "loading" ? copy.checking : payroll.status === "unavailable" || operatingResult.payrollAdjustment === null ? label("급여 산출 불가", "Không tính được chi phí lương")
      : payroll.status === "review_required" ? copy.payrollReview : payrollEstimated ? label("인건비 예상분 반영", "Đã tính chi phí lương dự kiến") : null,
    cardStatus === "estimated" ? label("카드수수료 예상액 반영", "Đã tính phí thẻ ước tính")
      : cardStatus === "past_unconfirmed" || cardStatus === "fifo_unconfirmed" || cardStatus === "rate_unavailable" ? label("미확정 카드수수료 제외", "Chưa tính phí thẻ chưa xác nhận")
        : cardStatus === "unavailable" ? label("카드 정산 자료 조회 불가", "Không tải được dữ liệu đối soát thẻ") : null,
  ].filter(Boolean);
  return <BarSheet kind="full" compact trapFocus title={copy.managementProfit} closeLabel={copy.close} onClose={onClose} returnFocusRef={returnFocusRef}
    footer={<button type="button" className={styles.sheetCloseButton} onClick={onClose}>{copy.close}</button>}>
    <SheetHeadline value={profit === null ? (payroll.status === "loading" ? copy.checking : copy.needsCheck) : profit < 0 ? signedMoney(profit) : exactMoney(profit)}
      tone={profit === null || profit === 0 ? undefined : profit > 0 ? "up" : "down"} note={profit === null ? undefined : statusNote || undefined} />
    <div className={styles.sheetRows}>
      <SummaryRow label={label("판매매출", "Doanh thu bán hàng")} value={exactMoney(operatingResult.recognizedRevenue - operatingResult.otherIncome)} />
      <OtherIncomeDetails copy={copy} lang={lang} amount={operatingResult.otherIncome} breakdown={otherIncome} detailEmoji={detailEmoji} month={month} />
      <SummaryRow label={label("총비용", "Tổng chi phí")} value={expense === null ? copy.needsCheck : signedMoney(-expense)} tone={expense === null ? "warn" : "down"} />
    </div>
    {costStatus.length ? <p className={styles.sheetNote}>{costStatus.join(" · ")}</p> : null}
    {payrollNote ? <p className={styles.sheetWarning}>{payrollNote}</p> : null}
    {cardStatus === "past_unconfirmed" ? <p className={styles.sheetWarning}>{copy.cardFeePendingNote}</p> : null}
    {operatingResult.cardAttributionAdjustment === null ? <p className={styles.sheetWarning}>{copy.cardAttributionUnavailable}</p> : null}
    {otherIncomeGap ? <p className={styles.sheetWarning} role="status">{label("기타수입 구성 합계와 손익 반영액 차이 ", "Chênh lệch giữa cơ cấu và thu nhập khác đã ghi nhận ") + signedMoney(otherIncomeGap)}</p> : null}
    <SheetDetails summary={label("상세 산출 근거", "Cơ sở tính chi tiết")}>
      <h3 className={styles.sheetSubTitle}>{label("① 현재 장부 기준", "① Theo sổ hiện tại")}</h3>
      <div className={styles.comparisonList}>
        <ReportValue label={copy.accrualSales} amount={operatingResult.recognizedRevenue - operatingResult.otherIncome} />
        <ReportValue label={copy.otherIncome} amount={operatingResult.otherIncome} />
        <ReportValue label={copy.ledgerExpense} amount={operatingResult.bookedExpense} expense />
        {operatingResult.cardAttributionAdjustment ? <ReportValue label={copy.cardAttribution} amount={operatingResult.cardAttributionAdjustment} expense /> : null}
        <ReportValue label={copy.currentLedgerProfit} amount={operatingResult.ledgerProfit} fallback={copy.needsCheck} total />
      </div>
      <h3 className={styles.sheetSubTitle}>{label("② 추가 반영 비용", "② Chi phí tính thêm")}</h3>
      <div className={styles.comparisonList}>
        <ReportValue label={`+ ${payrollLineLabel}`} amount={operatingResult.payrollAdjustment} fallback={payrollLabel} expense />
        <ReportValue label={`+ ${copy.cardFeeEstimate}`} amount={operatingResult.estimatedCardFee} fallback={cardLabel} expense />
        <ReportValue label={label("추가 반영 비용 합계", "Tổng chi phí tính thêm")} amount={additionalCost} fallback={copy.needsCheck} total expense />
      </div>
      <h3 className={styles.sheetSubTitle}>{label("③ 최종 관리용 손익", "③ Lợi nhuận quản trị cuối cùng")}</h3>
      <div className={styles.comparisonList}>
        <ReportValue label={copy.currentLedgerProfit} amount={operatingResult.ledgerProfit} fallback={copy.needsCheck} />
        <ReportValue label={label("− 추가 반영 비용", "− Chi phí tính thêm")} amount={additionalCost} fallback={copy.needsCheck} expense />
        <ReportValue label={copy.managementProfit} amount={operatingResult.operatingProfit} fallback={copy.needsCheck} total />
      </div>
      <SheetDetails summary={label("검산 근거", "Cơ sở đối chiếu")}>
        <p className={styles.sectionNote}>{snapshot ? `${copy.snapshotNote} ` : ""}{copy.managementNote}</p>
        <div className={styles.comparisonList}>
          {snapshot ? <ReportValue label={copy.closedProfit(snapshot.revision)} amount={snapshot.snapshotOperatingProfit} /> : null}
          <ReportValue label={copy.currentSalesProfit} amount={operatingResult.salesLedgerProfit} fallback={copy.needsCheck} />
          <ReportValue label={`${copy.payrollCompanyTotal} · ${payrollBasis}${payroll.reviewCount ? ` (${payroll.reviewCount})` : ""}`} amount={payroll.amount} fallback={payrollLabel} />
          <ReportValue label={copy.payrollRecognized} amount={payroll.recognizedAmount} fallback={copy.needsCheck} />
          <ReportValue label={copy.provisionalExpense} amount={operatingResult.provisionalExpense} fallback={copy.needsCheck} total expense />
        </div>
      </SheetDetails>
    </SheetDetails>
  </BarSheet>;
}

/** Localized "memo not found" marker; it may follow a child category name ("예금이자 · 적요 미확인 #4"). */
function otherIncomeDetailName(name: string, lang: "ko" | "vi") {
  return lang === "vi" && name.includes(MISSING_MEMO_PREFIX) ? name.replace(MISSING_MEMO_PREFIX, "Chưa có diễn giải #") : name;
}

/** Other income row with its collapsed composition (recognition month, not the cash receipts). */
function OtherIncomeDetails({ copy, lang, amount, breakdown, detailEmoji, month }: {
  copy: DashboardText; lang: "ko" | "vi"; amount: number; breakdown?: DashboardLedgerData["otherIncomeBreakdown"];
  detailEmoji: ReturnType<typeof buildDashboardDetailEmoji>; month: string;
}) {
  const label = (ko: string, vi: string) => lang === "ko" ? ko : vi;
  // Before the sales reclassification the composition total differs from the P&L figure: say so.
  const title = breakdown?.reclassifiedToSales ? label("기타수입 구성 (매출 재분류 전)", "Cơ cấu thu nhập khác (trước phân loại lại thành doanh thu)") : label("기타수입 구성", "Cơ cấu thu nhập khác");
  return <details className={styles.sheetRowDetails}>
    <summary><span className={styles.comparisonName}>{copy.otherIncome}</span><strong className={styles.comparisonAmount}>{exactMoney(amount)}</strong></summary>
    <div className={styles.sheetRowDetailsBody}>
      {!breakdown ? <p className={styles.sheetWarning}>{label("기타수입 구성 자료를 불러오지 못했습니다. 합계만 확인할 수 있습니다.", "Không tải được cơ cấu thu nhập khác; chỉ xác nhận được tổng.")}</p>
        : breakdown.rows.length === 0 && breakdown.originalTotal === 0 && breakdown.reclassifiedToSales === 0
          ? <p className={styles.sheetNote}>{label("이번 달 기타수입 거래가 없습니다.", "Tháng này không có giao dịch thu nhập khác.")}</p>
          : <>
            <BreakdownCard title={title} total={breakdown.originalTotal} rows={breakdown.rows.map(row => ({ ...row, change: { kind: "none" as const },
                details: row.details.map(detail => ({ ...detail, name: otherIncomeDetailName(detail.name, lang) })) }))}
              detailEmoji={detailEmoji} lang={lang} empty={copy.empty} newLabel={copy.newItem} change={null} month={month} salesReceiptExplanation={undefined} />
            <div className={styles.comparisonList}>
              {breakdown.reclassifiedToSales ? <ReportValue label={label("− 매출로 재분류", "− Phân loại lại thành doanh thu")} amount={breakdown.reclassifiedToSales} expense /> : null}
              <ReportValue label={label("손익 반영 기타수입", "Thu nhập khác ghi nhận vào lãi lỗ")} amount={breakdown.total} total />
            </div>
            {breakdown.rowsWithoutDetail > 0 ? <p className={styles.sheetNote}>{label(`${breakdown.rowsWithoutDetail}건은 이번 달 원본 행에서 적요를 찾지 못해 거래번호로만 표시합니다.`,
              `${breakdown.rowsWithoutDetail} giao dịch không tìm thấy diễn giải trong dữ liệu tháng này; chỉ hiển thị số giao dịch.`)}</p> : null}
          </>}
    </div>
  </details>;
}

function KpiCard({ label, amount, note, signed, tone = "base", onClick }: {
  label: string; amount: number | null; note?: string; signed?: boolean; tone?: "base" | "up"; onClick?: MouseEventHandler<HTMLButtonElement>;
}) {
  const amountParts = compactLedgerMoney(amount).split(/(?<=tr)/);
  const content = <><span className={styles.kpiLabel}>{label}{onClick && <span className={styles.detailArrow} aria-hidden="true">›</span>}</span>
    <strong className={styles.kpiAmount} title={amount == null || !Number.isFinite(amount) ? undefined : exactMoney(amount)}>
      {amountParts.map((part, index) => {
        const unit = part.endsWith("tr") ? "tr" : part.endsWith("k") ? "k" : "";
        return <span className={styles.kpiAmountPart} key={index}>{signed && index === 0 && amount !== null && amount > 0 ? "+" : ""}
          {unit ? part.slice(0, -unit.length) : part}{unit && <small>{unit}</small>}
        </span>;
      })}
    </strong>{note ? <span className={styles.kpiMeta}>{note}</span> : null}</>;
  return <article className={styles.kpiCard} data-tone={amount === null ? "base" : amount < 0 ? "down" : tone}>{onClick ?
    <button type="button" className={styles.kpiCardButton} aria-haspopup="dialog" onClick={onClick}>{content}</button> :
    <div className={styles.kpiCardButton}>{content}</div>}</article>;
}

function ExpenseCompositionDetail({ group, lang, month }: {
  group: NonNullable<DashboardLedgerData["accrual"]>["expenses"][number];
  lang: "ko" | "vi";
  month: string;
}) {
  const transactions = group.transactions ?? [];
  return <>
    {group.details.map(detail => <ReportValue key={detail.id} label={categoryLabel(detail.name, lang)} amount={detail.amount} />)}
    {transactions.length > 0 ? <details className={styles.accrualDisclosure}>
      <summary>{lang === "ko" ? "관련 전표" : "Chứng từ liên quan"} ({transactions.length})</summary>
      {transactions.map(row => <div className={styles.comparisonRow} key={row.id}>
        <a className={styles.comparisonName} href={`/admin/ledger/entries?month=${row.businessDate?.slice(0, 7) ?? month}&transactionId=${row.id}`}>
          #{row.id}{row.businessDate ? ` · ${row.businessDate}` : ""}
        </a>
        <strong className={styles.comparisonAmount}>{signedMoney(row.amount)}</strong>
      </div>)}
    </details> : null}
  </>;
}

type ResidualInputs = { month: string; rentRecognized: number; newReserve: number };

// 운영상 잔여이익: a separate management figure next to (never replacing) 영업이익.
// The same management profit shown above is used for every close state.
function OperatingResidualCard({ month, lang, operatingProfit }: { month: string; lang: "ko" | "vi"; operatingProfit: number | null }) {
  const [inputs, setInputs] = useState<ResidualInputs | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      void loadOptionalMonthBody(`/api/admin/ledger/rent-contracts?month=${month}&scope=residual`, month, controller.signal, body => body.residual as ResidualInputs)
        .then(value => { if (!controller.signal.aborted) setInputs(value); });
    });
    return () => controller.abort();
  }, [month]);
  const copy = rentText[lang];
  const currentInputs = inputs?.month === month ? inputs : null;
  const result = currentInputs ? calculateOperatingResidual({ operatingProfit, rentRecognized: currentInputs.rentRecognized, newReserve: currentInputs.newReserve }) : null;
  return <section className={styles.reportCard} aria-label={copy.residualTitle} data-operating-residual>
    <div className={styles.sectionHeader}><h2 className={styles.sectionTitle}>{copy.residualTitle}</h2><strong className={styles.sectionTotal} title={result ? exactMoney(result.residual) : undefined}>{compactLedgerMoney(result?.residual)}</strong></div>
    <div className={styles.comparisonList}>
      <ReportValue label={text[lang].managementProfit} amount={operatingProfit} fallback={copy.residualUnavailable} />
      <ReportValue label={lang === "vi" ? "+ Chi phí thuê tháng (cộng lại)" : "+ 임대료 월 비용 (되더함)"} amount={currentInputs?.rentRecognized ?? null} />
      <ReportValue label={lang === "vi" ? "− Quỹ dự phòng mới trong tháng" : "− 이번 달 신규 준비금"} amount={currentInputs?.newReserve ?? null} expense />
    </div>
    <details className={styles.accrualDisclosure}><summary>{text[lang].detail}</summary>
      <p className={styles.chartNote}>{copy.residualNote}</p>
    </details>
  </section>;
}

// `expense` colors only the amount of cost rows red; labels stay neutral.
const bepRate = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 2 });
/** BEP-01 approved source (2026-08..11, 120 business days); display text only, not a calculation input. */
const BEP_SOURCE = { salesVatIncluded: 3_001_754_410 } as const;
const vatFactor = new Intl.NumberFormat("vi-VN", { minimumFractionDigits: 10, maximumFractionDigits: 10 });

function BepProgressCard({ lang, progress, reference, detailLabel, onDetail }: {
  lang: "ko" | "vi"; progress: ReturnType<typeof buildMonthlyBepProgress>; reference: boolean; detailLabel: string;
  onDetail: (event: MouseEvent<HTMLButtonElement>) => void;
}) {
  const label = (ko: string, vi: string) => lang === "ko" ? ko : vi;
  const over = progress !== null && progress.excess > 0;
  return <section className={styles.reportCard} data-bep-progress>
    <div className={styles.sectionHeader}>
      <h2 className={styles.sectionTitle}>{label("월간 추정 BEP 달성률", "Tỷ lệ đạt BEP ước tính tháng")}</h2>
      <button type="button" className={styles.kpiDetailButton} aria-haspopup="dialog" onClick={onDetail}>{detailLabel} ›</button>
    </div>
    <div className={styles.bepHeadline}>
      <strong className={styles.bepRate}>{progress === null ? "—" : formatLedgerShare(progress.rate)}</strong>
      <span className={styles.bepTarget}>{label("월 관리 기준", "Mục tiêu tháng")} {compactLedgerMoney(ESTIMATED_BEP_POLICY.monthlyTarget)}</span>
    </div>
    <div className={styles.bepBar} role="progressbar" aria-label={label("월간 추정 BEP 달성률", "Tỷ lệ đạt BEP ước tính tháng")}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress === null ? undefined : Math.round(progress.barPercent * 100) / 100}
      aria-valuetext={progress === null ? "—" : formatLedgerShare(progress.rate)}>
      <span data-over={over ? "true" : undefined} style={{ width: (progress?.barPercent ?? 0) + "%" }} />
    </div>
    <ReportValue label={label("누적 판매매출 (VAT 포함)", "Doanh thu bán hàng lũy kế (gồm VAT)")} amount={progress?.sales ?? null} />
    {over ? <ReportValue label={label("초과 매출 (이익 아님)", "Doanh thu vượt mục tiêu (không phải lợi nhuận)")} amount={progress.excess} />
      : <ReportValue label={label("잔여 매출", "Doanh thu còn thiếu")} amount={progress?.remaining ?? null} />}
    <p className={styles.chartNote}>{[
      label("판매매출 ÷ ", "Doanh thu bán hàng ÷ ") + exactMoney(ESTIMATED_BEP_POLICY.monthlyTarget) + label(" (30일 표준화)", " (chuẩn hóa 30 ngày)"),
      reference ? label("현재 채택 기준의 참고 비교", "So sánh tham khảo theo mức chuẩn hiện hành") : null,
    ].filter(Boolean).join(" · ")}</p>
  </section>;
}

function BepDetail({ lang, month, progress, reference, monthlyOpen = false }: {
  lang: "ko" | "vi"; month: string; progress: ReturnType<typeof buildMonthlyBepProgress>; reference: boolean; monthlyOpen?: boolean;
}) {
  const label = (ko: string, vi: string) => lang === "ko" ? ko : vi;
  const policy = ESTIMATED_BEP_POLICY;
  const [fromYear, fromMonth] = policy.periodFrom.split("-");
  const toMonth = Number(policy.periodTo.slice(5));
  const period = label(`${fromYear}년 ${Number(fromMonth)}~${toMonth}월`, `Tháng ${Number(fromMonth)}–${toMonth}/${fromYear}`);
  const referenceNote = reference ? label(`${displayMonth(month, lang)}은 현재 채택 기준과의 참고 비교이며 당시의 실제 BEP가 아닙니다.`, `${displayMonth(month, lang)} chỉ so sánh tham khảo với mức chuẩn hiện hành, không phải BEP thực tế khi đó.`) : null;
  const limits = [
    label("실제 소비원가가 아닌 장부 기반 관리용 추정치입니다.", "Ước tính quản trị từ sổ sách, không phải giá vốn tiêu hao thực tế."),
    label(`준비금 월 ${exactMoney(60_000_000)}은 비용이 아니며 임대료 ${exactMoney(50_000_000)}와 중복 반영하지 않습니다.`, `Quỹ dự phòng ${exactMoney(60_000_000)}/tháng không phải chi phí, không tính trùng với tiền thuê ${exactMoney(50_000_000)}.`),
    label("2027년 VAT 변경 시 다시 검토합니다.", "Sẽ xem xét lại khi VAT thay đổi năm 2027."),
  ];
  return <>
    <SheetHeadline value={exactMoney(policy.dailyTarget)}
      note={label("VAT 포함 관리용 추정치 · 실제 소비원가 기반 정밀 BEP 아님", "Ước tính quản trị gồm VAT · không phải BEP chính xác theo giá vốn thực tế")} />
    <div className={styles.sheetRows}>
      <SummaryRow label={label("월간 관리 기준 (30일 표준화)", "Mục tiêu tháng (chuẩn hóa 30 ngày)")} value={exactMoney(policy.monthlyTarget)} />
      <SummaryRow label={label("월 고정·준고정/비정기 비용 예산", "Ngân sách chi phí cố định, bán cố định và không định kỳ/tháng")} value={exactMoney(policy.fixedCostBudget)} />
      <SummaryRow label={label("추정 공헌이익률 (VAT 제외 매출 기준)", "Tỷ suất lãi góp ước tính (trên doanh thu chưa gồm VAT)")} value={bepRate.format(policy.contributionMarginRate * 100) + "%"} />
      <SummaryRow label={label("산정 기준 기간", "Kỳ dữ liệu")} value={period} />
    </div>
    {referenceNote ? <p className={styles.sheetNote}>{referenceNote}</p> : null}
    <SheetDetails summary={label("상세 계산 근거", "Cơ sở tính chi tiết")}>
      <h3 className={styles.sheetSubTitle}>{label("산정 출처 (2026년 8~11월 장부)", "Nguồn số liệu (sổ tháng 8–11/2026)")}</h3>
      <AccrualLine label={label("판매매출 (VAT 포함) · 120영업일", "Doanh thu bán hàng (gồm VAT) · 120 ngày")} value={exactMoney(BEP_SOURCE.salesVatIncluded)} />
      <AccrualLine label={label("VAT 제외 환산 매출", "Doanh thu quy đổi chưa gồm VAT")} value={"≈ " + exactMoney(Math.round(BEP_SOURCE.salesVatIncluded / policy.vatGrossUpFactor))} />
      <AccrualLine sub label={label(`VAT 환산계수 × ${vatFactor.format(policy.vatGrossUpFactor)} · 기간 실효 VAT 혼합 추정 (법정 단일세율 아님)`,
        `Hệ số VAT × ${vatFactor.format(policy.vatGrossUpFactor)} · ước tính VAT hiệu dụng hỗn hợp (không phải thuế suất luật định duy nhất)`)} value="" />
      <AccrualLine label={label("추정 변동비율 (VAT 제외 매출 대비)", "Tỷ lệ biến phí ước tính (trên doanh thu chưa gồm VAT)")} value={bepRate.format((1 - policy.contributionMarginRate) * 100) + "%"} />
      <AccrualLine sub label={label("매입 기반 재료비 등 추정치 · 실제 소비원가 아님", "Ước tính từ chi phí mua hàng · không phải giá vốn tiêu hao thực tế")} value="" />
      <AccrualLine label={label("추정 공헌이익률 (100% − 변동비율)", "Tỷ suất lãi góp ước tính (100% − biến phí)")} value={bepRate.format(policy.contributionMarginRate * 100) + "%"} />
      <AccrualLine label={label("월 고정·준고정/비정기 비용 예산", "Ngân sách chi phí cố định, bán cố định và không định kỳ/tháng")} value={exactMoney(policy.fixedCostBudget)} />
      <AccrualLine sub label={label(`11월 인건비(최신)와 8~11월 평균 비용 기준 · 임대료 월 ${exactMoney(50_000_000)} 포함`,
        `Lương tháng 11 (mới nhất) và chi phí bình quân tháng 8–11 · đã gồm tiền thuê ${exactMoney(50_000_000)}/tháng`)} value="" />
      <h3 className={styles.sheetSubTitle}>{label("계산 과정", "Các bước tính")}</h3>
      <AccrualLine label={label("① VAT 제외 월 추정 BEP (비용 예산 ÷ 공헌이익률)", "① BEP tháng ước tính chưa gồm VAT (ngân sách ÷ lãi góp)")} value={exactMoney(policy.vatExclusiveMonthlyBep)} />
      <AccrualLine sub label={label("공헌이익률 원값 59,6117535% 적용 (표시값은 반올림)", "Dùng tỷ suất gốc 59,6117535% (giá trị hiển thị đã làm tròn)")} value="" />
      <AccrualLine label={label("② VAT 포함 월 추정 BEP (① × VAT 환산계수)", "② BEP tháng ước tính gồm VAT (① × hệ số VAT)")} value={exactMoney(policy.formulaMonthlyBep)} />
      <AccrualLine label={label("③ 일 추정 BEP (② ÷ 30일)", "③ BEP ngày ước tính (② ÷ 30 ngày)")} value={exactMoney(policy.formulaDailyBep)} />
      <AccrualLine strong label={label("④ 관리 기준 (③ 반올림, 일)", "④ Mục tiêu quản trị (làm tròn ③, ngày)")} value={exactMoney(policy.dailyTarget)} />
      <AccrualLine sub label={label("월 관리 기준 (× 30일)", "Mục tiêu tháng (× 30 ngày)")} value={exactMoney(policy.monthlyTarget)} />
      <ul className={styles.bepLimits}>{limits.map(item => <li key={item}>{item}</li>)}</ul>
    </SheetDetails>
    <SheetDetails open={monthlyOpen} summary={label("월간 달성률 산출 근거", "Cơ sở tỷ lệ đạt tháng")}>
      <AccrualLine label={label("누적 판매매출 (VAT 포함)", "Doanh thu bán hàng lũy kế (gồm VAT)")} value={progress === null ? "—" : exactMoney(progress.sales)} />
      <AccrualLine label={label("월간 관리 기준", "Mục tiêu tháng")} value={exactMoney(policy.monthlyTarget)} />
      <AccrualLine label={label("달성률", "Tỷ lệ đạt")} value={progress === null ? "—" : formatLedgerShare(progress.rate)} strong />
      {progress !== null && progress.excess > 0
        ? <AccrualLine label={label("초과 매출 (이익 아님)", "Doanh thu vượt (không phải lợi nhuận)")} value={exactMoney(progress.excess)} />
        : <AccrualLine label={label("잔여 매출", "Doanh thu còn thiếu")} value={progress === null ? "—" : exactMoney(progress.remaining)} />}
      <ul className={styles.bepLimits}>
        <li>{label("판매매출 ÷ ", "Doanh thu bán hàng ÷ ") + exactMoney(policy.monthlyTarget) + label(" (30일 표준화)", " (chuẩn hóa 30 ngày)")}</li>
        <li>{label("달성률은 장부 판매매출(VAT 포함) 기준이며 실제 수입·기타수입·투자금·카드 정산대금·준비금은 제외합니다.", "Tỷ lệ đạt dựa trên doanh thu bán hàng trong sổ (gồm VAT), không gồm thực thu, thu nhập khác, vốn đầu tư, tiền đối soát thẻ và quỹ dự phòng.")}</li>
        <li>{label("100%를 넘으면 실제 달성률과 초과 매출을 표시하며, 초과 매출은 이익이 아닙니다.", "Khi vượt 100%, hiển thị tỷ lệ thực tế và doanh thu vượt; doanh thu vượt không phải lợi nhuận.")}</li>
        {referenceNote ? <li>{referenceNote}</li> : null}
      </ul>
    </SheetDetails>
  </>;
}

function AverageDailyDetail({ lang, averageDaily, fallback }: {
  lang: "ko" | "vi"; averageDaily: DashboardLedgerData["averageDailySales"] | null; fallback: string;
}) {
  const label = (ko: string, vi: string) => lang === "ko" ? ko : vi;
  const target = ESTIMATED_BEP_POLICY.dailyTarget;
  const average = averageDaily?.average ?? null;
  // Simple comparison of the existing average with the adopted daily target; never profit.
  const difference = average === null ? null : average - target;
  const rate = difference === null ? null : difference / target * 100;
  // Display only: whole VND for the average and the gap (internal values and money format unchanged).
  const wholeDifference = difference === null ? null : Math.round(difference);
  const days = (count: number) => label(count + "일", count + " ngày");
  const basis = !averageDaily ? fallback : [averageDaily.registeredDays === 0
    ? label("완료 일계가 없어 산정할 수 없습니다", "Chưa có ngày đã chốt nên không tính được")
    : label(`완료 일계 ${averageDaily.registeredDays}일 기준`, `Theo ${averageDaily.registeredDays} ngày đã chốt`),
  averageDaily.unregisteredDays > 0 ? label(`미확인 ${averageDaily.unregisteredDays}일 제외`, `Loại ${averageDaily.unregisteredDays} ngày chưa xác nhận`) : null].filter(Boolean).join(" · ");
  return <>
    <SheetHeadline value={average === null ? "—" : exactMoney(Math.round(average))} note={basis} />
    <div className={styles.sheetRows}>
      <SummaryRow label={label("POS 누적 매출", "Doanh thu POS lũy kế")} value={averageDaily ? exactMoney(averageDaily.sales) : "—"} />
      <SummaryRow label={label("영업일수", "Số ngày kinh doanh")} value={averageDaily ? days(averageDaily.registeredDays) : "—"} />
      <SummaryRow label={label("일일 추정 BEP", "BEP ước tính/ngày")} value={exactMoney(target)} />
    </div>
    {difference !== null && rate !== null ? <div className={styles.sheetCompare} data-tone={difference > 0 ? "up" : difference < 0 ? "down" : undefined}>
      <span>{label("BEP 대비", "So với BEP")} <strong>{(rate > 0 ? "+" : rate < 0 ? "−" : "") + bepRate.format(Math.abs(rate)) + "%"}</strong></span>
      <span>{difference > 0 ? label(`일평균 ${exactMoney(wholeDifference!)} 초과 매출 (이익 아님)`, `Vượt trung bình ${exactMoney(wholeDifference!)}/ngày (không phải lợi nhuận)`)
        : difference < 0 ? label(`일평균 ${exactMoney(-wholeDifference!)} 미달`, `Thiếu trung bình ${exactMoney(-wholeDifference!)}/ngày`)
          : label("BEP와 같음", "Bằng BEP")}</span>
    </div> : null}
    <SheetDetails summary={label("집계 기준", "Cơ sở tổng hợp")}>
      <AccrualLine label={label("POS 일계 매출 합계", "Tổng doanh thu sổ POS")} value={averageDaily ? exactMoney(averageDaily.sales) : "—"} />
      <AccrualLine label={label("POS 일계 등록 영업일", "Ngày đã chốt có sổ POS")} value={averageDaily ? days(averageDaily.registeredDays) : "—"} />
      <AccrualLine label={label("경과한 완료 영업일", "Ngày kinh doanh đã qua")} value={averageDaily ? days(averageDaily.completedDays) : "—"} />
      <AccrualLine tone={averageDaily && averageDaily.unregisteredDays > 0 ? "warn" : undefined}
        label={label("미확인 영업일 (분모 제외)", "Ngày chưa xác nhận (không tính)")} value={averageDaily ? days(averageDaily.unregisteredDays) : "—"} />
      <ul className={styles.bepLimits}>
        <li>{label("POS 평균 일매출은 POS 일계가 등록된 완료 영업일(03:00 ICT 기준)만 사용합니다. 진행 중인 오늘, 등록되지 않은 날(매출 0·휴점·누락 구분 불가), 수기·재분류·정정 매출은 제외하며 일수를 추정하지 않습니다.", "Doanh thu POS TB/ngày chỉ dùng các ngày kinh doanh đã chốt có sổ POS (mốc 03:00 ICT). Không gồm hôm nay đang bán, ngày chưa có sổ (không phân biệt được 0 doanh thu, nghỉ hay thiếu dữ liệu) và doanh thu nhập tay, phân loại lại, điều chỉnh; không ước lượng số ngày.")}</li>
        <li>{label(`BEP 비교는 평균 일매출과 일일 관리 기준 ${exactMoney(target)}의 단순 비교이며, 초과 매출은 이익이 아닙니다.`, `So sánh BEP chỉ là so sánh đơn giản giữa doanh thu TB/ngày và mục tiêu ${exactMoney(target)}/ngày; doanh thu vượt không phải lợi nhuận.`)}</li>
      </ul>
    </SheetDetails>
  </>;
}

function SheetHeadline({ value, note, tone }: { value: string; note?: ReactNode; tone?: "up" | "down" }) {
  return <div className={styles.sheetHeadline} data-tone={tone}>
    <strong className={styles.sheetHeadlineAmount}>{value}</strong>
    {note ? <span className={styles.sheetHeadlineNote}>{note}</span> : null}
  </div>;
}

/** Detailed evidence stays one tap away and is closed by default; warnings are never placed here. */
function SheetDetails({ summary, open = false, children }: { summary: string; open?: boolean; children: ReactNode }) {
  return <details className={styles.sheetDetails} open={open}>
    <summary>{summary}</summary>
    <div className={styles.sheetDetailsBody}>{children}</div>
  </details>;
}

function SummaryRow({ label, value, tone }: { label: string; value: string; tone?: "down" | "warn" }) {
  return <div className={`${styles.comparisonRow} ${styles.reportValueRow}`}><span className={styles.comparisonName}>{label}</span>
    <strong className={`${styles.comparisonAmount} ${tone === "down" ? styles.expenseAmount : tone === "warn" ? styles.sheetWarnText : ""}`}>{value}</strong></div>;
}

function ReportValue({ label, amount, expense = false, fallback = "-", total = false, emphasis = false }: { label: string; amount: number | null; expense?: boolean; fallback?: string; total?: boolean; emphasis?: boolean }) {
  return <div className={`${styles.comparisonRow} ${styles.reportValueRow} ${total ? styles.reportTotalRow : ""} ${emphasis ? styles.reportEmphasisRow : ""}`}><span className={styles.comparisonName}>{label}</span><strong className={`${styles.comparisonAmount} ${amount === null ? styles.reportPending : expense ? styles.expenseAmount : ""}`}>{amount === null ? fallback : exactMoney(amount)}</strong></div>;
}

function CompositionChange({ change }: { change: number | null }) {
  if (change == null) return null;
  return <span className={`${styles.compositionChange} ${change > 0 ? styles.trendUp : change < 0 ? styles.trendDown : ""}`}>{change === 0 ? "0.0%" : `${change > 0 ? "↑" : "↓"} ${Math.abs(change).toFixed(1)}%`}</span>;
}

function BreakdownCard({ detailEmoji, initiallyExpanded, title, total, rows, lang, empty, newLabel, change, month, salesReceiptExplanation }: { initiallyExpanded?: number; title: string; total: number; detailEmoji: ReturnType<typeof buildDashboardDetailEmoji>; rows: DashboardReportData["income"]; lang: "ko" | "vi"; empty: string; newLabel: string; change: number | null; month: string; salesReceiptExplanation: DashboardLedgerData["salesReceiptExplanation"] }) {
  const [expandedRows, setExpandedRows] = useState<Set<number>>(() => new Set(initiallyExpanded === undefined ? [] : [initiallyExpanded]));
  return <section className={styles.reportCard}>
    <div className={styles.sectionHeader}><h2 className={styles.sectionTitle}>{title}<CompositionChange change={change} /></h2><strong className={styles.sectionTotal}>{money(total)}</strong></div>
    {rows.length ? <div className={styles.breakdownList}>{rows.map((row) => <IncomeRow detailEmoji={detailEmoji} key={row.id} month={month} salesReceiptExplanation={salesReceiptExplanation} row={row} total={total} lang={lang} newLabel={newLabel} expanded={expandedRows.has(row.id)} onToggle={() => setExpandedRows((current) => {
      const next = new Set(current);
      if (next.has(row.id)) next.delete(row.id); else next.add(row.id);
      return next;
    })} />)}</div> : <p className={styles.empty}>{empty}</p>}
  </section>;
}

function IncomeRow({ detailEmoji, row, total, lang, newLabel, expanded, onToggle, month, salesReceiptExplanation }: { detailEmoji: ReturnType<typeof buildDashboardDetailEmoji>; row: DashboardReportData["income"][number]; total: number; lang: "ko" | "vi"; newLabel: string; expanded: boolean; onToggle: () => void; month: string; salesReceiptExplanation: DashboardLedgerData["salesReceiptExplanation"] }) {
  return <CategoryRow name={categoryLabel(row.name, lang)} change={<MonthChange change={row.change} increaseIsGood newLabel={newLabel} />} amount={row.amount} total={total} barClass={styles.barFillIncome} details={row.details} detailEmoji={(detail) => detailEmoji(detail, "income", row.id)} detailName={(name) => name} expandedContent={row.id === -1 ? <SalesReceiptDetails month={month} data={salesReceiptExplanation} lang={lang} />
    : row.details.some(hasOriginalMemo) ? <OriginalMemoDetails details={row.details} detailEmoji={detail => detailEmoji(detail, "income", row.id)} lang={lang} /> : undefined} expandable={row.id === -1 || row.details.length > 0} expanded={expanded} onToggle={onToggle} />;
}

// Other income details only: the shown text is part of the memo, so the full memo stays one tap away.
const hasOriginalMemo = (detail: object): detail is { memo: string } => typeof (detail as { memo?: unknown }).memo === "string";

function OriginalMemoDetails({ details, detailEmoji, lang }: { details: DashboardReportData["income"][number]["details"];
  detailEmoji: (detail: DashboardReportData["income"][number]["details"][number]) => string; lang: "ko" | "vi" }) {
  return <>{details.map(detail => <div key={detail.id}>
    <DashboardDetailRow emoji={detailEmoji(detail)} name={detail.name} amount={money(detail.amount)} />
    {hasOriginalMemo(detail) ? <details className={styles.detailMemo}><summary>{lang === "ko" ? "원본 적요" : "Diễn giải gốc"}</summary><p>{detail.memo}</p></details> : null}
  </div>)}</>;
}

function ExpenseRow({ detailEmoji, row, total, lang, newLabel, expanded, onToggle }: { detailEmoji: ReturnType<typeof buildDashboardDetailEmoji>; row: DashboardReportData["expenses"][number]; total: number; lang: "ko" | "vi"; newLabel: string; expanded: boolean; onToggle: () => void }) {
  return <CategoryRow name={categoryLabel(row.name, lang)} change={<MonthChange change={row.change} increaseIsGood={false} newLabel={newLabel} />} amount={row.amount} total={total} barClass={styles.barFillExpense} details={row.details} detailEmoji={(detail) => detailEmoji(detail, "expense", row.id)} detailName={(name) => categoryLabel(name, lang)} expandable={row.details.length > 0} expanded={expanded} onToggle={onToggle}
    expandedContent={row.details.map(detail => <div key={detail.id}>
      <DashboardDetailRow emoji={detailEmoji(detail, "expense", row.id)} name={categoryLabel(detail.name, lang)} amount={money(detail.amount)} />
      {detail.evidence?.map(evidence => <AccrualLine key={evidence.transactionId} sub
        label={`#${evidence.transactionId}${evidence.relatedId ? ` ↔ #${evidence.relatedId}` : ""}${evidence.auditId ? ` · ${lang === "vi" ? "Kiểm toán" : "감사"} #${evidence.auditId}` : ""}`}
        value={signedMoney(evidence.amount)} />)}
    </div>)} />;
}

// Shared income/expense category row: same chevron, column, spacing and click area.
// A row without details keeps the chevron column empty so labels stay aligned.
// Compact previous-month change shown beside a main category name (not on details).
// Income: increase is green. Expense: increase is red (cost view).
function MonthChange({ change, increaseIsGood, newLabel }: { change: BreakdownChange; increaseIsGood: boolean; newLabel: string }) {
  const increased = change.kind === "new" || (change.kind === "percent" && change.percent > 0);
  const tone = change.kind === "none" ? "" : increased === increaseIsGood ? styles.trendUp : styles.trendDown;
  const text = change.kind === "new" ? newLabel : change.kind === "percent" ? `${change.percent > 0 ? "▲" : "▼"} ${Math.abs(change.percent).toFixed(1)}%` : "-";
  return <span className={`${styles.rowChange} ${tone}`}>{text}</span>;
}

function CategoryRow({ name, change, amount, total, barClass, details, detailEmoji, detailName, expandable, expanded, onToggle, expandedContent }: { name: string; change: ReactNode; amount: number; total: number; barClass: string; details: DashboardReportData["income"][number]["details"]; detailEmoji: (detail: DashboardReportData["income"][number]["details"][number]) => string; detailName: (name: string) => string; expandable: boolean; expanded: boolean; onToggle: () => void; expandedContent?: ReactNode }) {
  const percent = share(amount, total);
  const content = <>
    <span className={styles.breakdownHeader}><span className={styles.chevron} aria-hidden="true">{expandable ? expanded ? "▼" : "▶" : ""}</span><span className={styles.breakdownLabel}><span className={styles.breakdownName}>{name}</span>{change}</span><strong className={styles.breakdownAmount}>{money(amount)}</strong><span className={styles.breakdownPercent}>{formatLedgerShare(total === 0 ? null : percent)}</span></span>
    <span className={styles.barTrack}><span className={barClass} style={{ width: `${Math.min(100, Math.max(0, Math.abs(percent)))}%` }} /></span>
  </>;
  return <div className={styles.breakdownItem}>
    {expandable ? <button type="button" className={styles.expenseToggle} aria-expanded={expanded} onClick={onToggle}>{content}</button> : <div className={styles.staticToggle}>{content}</div>}
    {expanded && expandedContent ? <div className={styles.detailList}>{expandedContent}</div> : expanded && details.length ? <div className={styles.detailList}>{details.map((detail) => <DashboardDetailRow key={detail.id} emoji={detailEmoji(detail)} name={detailName(detail.name)} amount={money(detail.amount)} />)}</div> : null}
  </div>;
}

function CashLine({ sign, label, amount, positive = false }: { sign: string; label: string; amount: number; positive?: boolean }) {
  return <div className={`${styles.cashLine} ${positive ? styles.cashPositive : styles.cashNegative}`}><span>{sign} {label}</span><strong>{money(amount)}</strong></div>;
}

const shortDate = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
// Ledger amounts keep up to 3 decimals (e.g. 551.657.006,5 ₫), so the accrual view
// shows them exactly instead of rounding like the cash report.
const exactMoney = money;
const signedMoney = (amount: number) => `${amount > 0 ? "+" : amount < 0 ? "−" : ""}${exactMoney(Math.abs(amount))}`;

// Accrual check card under the cash flow: a compact summary plus its own read-only
// sheet. The KPI operating-profit sheet keeps its fixed rows.
function AccrualCheckCard({ copy, lang, accrual, managementProfit }: { managementProfit: number | null; copy: DashboardText; lang: "ko" | "vi"; accrual: NonNullable<DashboardLedgerData["accrual"]> }) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  return <section className={styles.reportCard} aria-label={copy.accrualCheck}>
    <div className={styles.sectionHeader}>
      <h2 className={styles.sectionTitle}><span className={styles.titleEmoji} aria-hidden="true">🧾</span>{copy.accrualCheck}</h2>
      <button ref={buttonRef} type="button" className={styles.kpiDetailButton} aria-haspopup="dialog" onClick={() => setOpen(true)}>{copy.detail} ›</button>
    </div>
    <p className={styles.accrualNote}>{copy.accrualCheckNote}</p>
    {accrual.technical.items.length ? <>
      <AccrualLine label={copy.preCorrectionExpense} value={exactMoney(accrual.operatingExpense)} />
      <AccrualLine label={copy.technicalCorrections} value={signedMoney(accrual.technical.total)} />
    </> : null}
    <AccrualLine label={copy.postCorrectionExpense} value={exactMoney(accrual.totalExpense)} strong />
    {accrual.close ? <AccrualLine label={copy.ledgerChangeAfterClose} value={signedMoney(accrual.close.ledgerChange)} tone={accrual.close.drift ? "warn" : undefined} /> : null}
    {open ? <BarSheet kind="full" compact trapFocus title={`🧾 ${copy.accrualCheck}`} closeLabel={copy.close} onClose={() => setOpen(false)} returnFocusRef={buttonRef}
      footer={<button type="button" className={styles.sheetCloseButton} onClick={() => setOpen(false)}>{copy.close}</button>}>
      <AccrualDetails copy={copy} lang={lang} accrual={accrual} managementProfit={managementProfit} />
    </BarSheet> : null}
  </section>;
}

// Display-only accrual view (lib/ledger/accrual-report.ts): the same recognized rows
// as the dashboard totals, regrouped. Native <details> keeps long lists collapsible.
function AccrualDetails({ copy, lang, accrual, managementProfit }: { managementProfit: number | null; copy: DashboardText; lang: "ko" | "vi"; accrual: NonNullable<DashboardLedgerData["accrual"]> }) {
  const { close, technical, nonExpense } = accrual;
  return <>
    {close ? <section className={styles.accrualSection} aria-label={copy.closeComparison}>
      <h3 className={styles.accrualHeading}>{copy.closeComparison}</h3>
      <div className={styles.comparisonList}>
        <AccrualLine label={copy.closedProfit(close.revision)} value={exactMoney(close.snapshotOperatingProfit)} />
        <AccrualLine label={copy.ledgerChangeAfterClose} value={signedMoney(close.ledgerChange)} tone={close.drift ? "warn" : undefined} />
        {close.drift ? <>
          <AccrualLine sub label={copy.revenueDelta} value={signedMoney(close.revenueChange)} />
          <AccrualLine sub label={copy.expenseDelta} value={signedMoney(close.expenseChange)} />
        </> : null}
        {Math.abs(close.cardAttribution) >= 0.5 ? <AccrualLine label={copy.cardAttribution} value={signedMoney(close.cardAttribution)} /> : null}
        {Math.abs(close.otherIncome) >= 0.5 ? <AccrualLine label={copy.otherIncomeOutsideClose} value={signedMoney(close.otherIncome)} /> : null}
        <AccrualLine label={copy.currentLedgerProfit} value={close.attributionUnavailable ? copy.needsCheck : exactMoney(close.dashboardOperatingProfit)} strong />
        <AccrualLine label={copy.managementProfit} value={managementProfit === null ? copy.needsCheck : exactMoney(managementProfit)} strong />
      </div>
      <p className={`${styles.accrualNote} ${close.drift ? styles.accrualWarn : ""}`}>{close.attributionUnavailable ? copy.cardAttributionUnavailable : close.drift ? copy.driftNote : copy.noDriftNote} {copy.managementNote}</p>
    </section> : null}

    <section className={styles.accrualSection} aria-label={copy.accrualExpense}>
      <h3 className={styles.accrualHeading}>{copy.accrualExpense}</h3>
      <p className={styles.accrualNote}>{copy.accrualExpenseNote}</p>
      <AccrualLine label={copy.preCorrectionExpense} value={exactMoney(accrual.operatingExpense)} strong />
      {accrual.expenses.map(row => <details key={row.id} className={styles.accrualGroup}>
        <summary className={styles.accrualSummary}><span>{categoryLabel(row.name, lang)}</span><strong className={styles.expenseAmount}>{exactMoney(row.amount)}</strong></summary>
        {row.details.map(detail => <AccrualLine key={detail.id} sub label={categoryLabel(detail.name, lang)} value={exactMoney(detail.amount)} />)}
      </details>)}
      {technical.items.length ? <details className={`${styles.accrualGroup} ${styles.accrualTechnical}`}>
        <summary className={styles.accrualSummary}><span>{copy.technicalCorrections}</span><strong>{signedMoney(technical.total)}</strong></summary>
        <p className={styles.accrualNote}>{copy.technicalNote}</p>
        {technical.items.map(item => <AccrualLine key={item.id} sub label={`#${item.id} · ${shortDate(item.date)} · ${item.name}`} value={signedMoney(item.amount)} />)}
      </details> : null}
      <AccrualLine label={copy.postCorrectionExpense} value={exactMoney(accrual.totalExpense)} strong />
      {/* Month-close expense = ledger expense + sale-month card attribution recorded at close. */}
      {close && !close.attributionUnavailable && Math.abs(close.cardAttribution) >= 0.0005 ? <>
        <AccrualLine label={copy.cardAttribution} value={signedMoney(close.cardAttribution)} />
        <AccrualLine label={copy.closeBasisExpense} value={exactMoney(accrual.totalExpense + close.cardAttribution)} />
      </> : null}
    </section>

    {accrual.revenueAdjustments.length ? <section className={styles.accrualSection} aria-label={copy.revenueAdjustments}>
      <h3 className={styles.accrualHeading}>{copy.revenueAdjustments}</h3>
      <p className={styles.accrualNote}>{copy.revenueAdjustmentsNote}</p>
      {accrual.revenueAdjustments.map(adjustment => <details key={adjustment.id} className={styles.accrualGroup}>
        <summary className={styles.accrualSummary}><span>{`#${adjustment.id} · ${adjustment.name} · ${copy.recordedOn} ${shortDate(adjustment.recordedDate)}`}</span><strong>{signedMoney(adjustment.amount)}</strong></summary>
        {adjustment.items.map((item, index) => <AccrualLine key={index} sub label={`${item.date ? shortDate(item.date) : copy.otherDate}${item.note ? ` · ${item.note}` : ""}`} value={signedMoney(item.amount)} />)}
      </details>)}
    </section> : null}

    {nonExpense.prepaidPayments || nonExpense.reserveAllocated || nonExpense.reserveReleased ? <section className={styles.accrualSection} aria-label={copy.nonExpense}>
      <h3 className={styles.accrualHeading}>{copy.nonExpense}</h3>
      {nonExpense.prepaidPayments ? <AccrualLine label={copy.prepaidPayments} value={exactMoney(nonExpense.prepaidPayments)} /> : null}
      {nonExpense.reserveAllocated ? <AccrualLine label={copy.reserveAllocated} value={exactMoney(nonExpense.reserveAllocated)} /> : null}
      {nonExpense.reserveReleased ? <AccrualLine label={copy.reserveReleased} value={exactMoney(nonExpense.reserveReleased)} /> : null}
      <p className={styles.accrualNote}>{copy.nonExpenseNote}</p>
    </section> : null}
  </>;
}

function AccrualLine({ label, value, sub = false, strong = false, tone }: { label: string; value: string; sub?: boolean; strong?: boolean; tone?: "warn" }) {
  return <div className={`${styles.accrualLine} ${sub ? styles.accrualSub : ""} ${strong ? styles.accrualStrong : ""} ${tone === "warn" ? styles.accrualWarn : ""}`}><span>{label}</span><strong>{value}</strong></div>;
}

export default function LedgerDashboardPage() {
  const { lang } = useLanguage();
  return <Suspense fallback={<main className={styles.page}><LoadingState label={text[lang].loading} variant="page" /></main>}><LedgerDashboardContent /></Suspense>;
}
