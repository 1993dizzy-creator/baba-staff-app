"use client";

import { useCallback, useEffect, useState, type RefObject } from "react";
import { BarSheet, primaryButtonStyle, secondaryButtonStyle } from "@/components/bar/keeping/KeepingUi";
import styles from "./entries.module.css";

type Issue = { code: string; count?: number; amount?: number };
type Preflight = { canClose: boolean; blockers: Issue[]; warnings: Issue[]; preflightHash: string };
type CloseReport = {
  operatingResult: { revenue: number; expense: number; operatingProfit: number; otherIncome?: number; incomeInclusiveProfit?: number };
  revenue?: { cash: number; transfer: number; card: number; other: number; adjustment: number };
  expense?: { cardAttributionAdjustment: number };
  revenueReclassification?: { salesAmount: number; paymentSwitchAmount: number; balanceAdjustmentRemainder?: number; netReceipts: number };
};
type Check = { month?: string; state: "open" | "closed" | "reopened"; preflight?: Preflight; summary?: CloseReport; currentSummary?: CloseReport };

const issueNames: Record<string, [string, string]> = {
  PAYMENT_VERIFICATION_UNRESOLVED: ["결제 미확인 입고", "Hàng nhập chưa xác minh thanh toán"],
  PAYMENT_VERIFICATION_LATER_PAID: ["월말 미지급 · 이후 지급완료", "Chưa thanh toán cuối tháng · Đã thanh toán sau đó"],
  PAYABLE_OUTSTANDING: ["당월 거래처 미납금", "Công nợ nhà cung cấp trong tháng"],
  BALANCE_ADJUSTMENT: ["잔액 조정 기록", "Điều chỉnh số dư"],
  RESERVE_SHORTFALL: ["임대료 준비금 미충족", "Chưa đủ quỹ dự phòng tiền thuê"],
  EARLIER_MONTH_REOPENED: ["이전 월의 재검토가 진행 중", "Tháng trước đang được kiểm tra lại"],
  LEDGER_CLOSE_PREFLIGHT_STALE: ["매출 분류 변경 · 다시 점검 필요", "Phân loại doanh thu đã thay đổi · Cần kiểm tra lại"],
  REVENUE_RECLASS_POSSIBLE_POS_DUPLICATE: ["수동 매출과 일치하는 POS 거래 확인", "Kiểm tra giao dịch POS có thể trùng với doanh thu ghi tay"],
  CURRENT_MONTH: ["이번 달은 아직 마감할 수 없음", "Chưa thể chốt tháng hiện tại"],
  FUTURE_MONTH: ["미래 월은 마감할 수 없음", "Chưa thể chốt tháng tương lai"],
  ALREADY_CLOSED: ["이미 마감된 장부", "Sổ đã được chốt"],
  PENDING_CANDIDATES: ["처리 대기 중인 장부 항목", "Khoản mục đang chờ xử lý"],
  RECURRING_NOT_SYNCED: ["반복 지출 미반영", "Chi phí định kỳ chưa được ghi nhận"],
  CANDIDATE_LINK_BROKEN: ["확정 항목의 장부 연결 오류", "Khoản đã xác nhận chưa liên kết với sổ"],
  TRANSFER_UNBALANCED: ["계좌 이체 금액 불일치", "Chuyển khoản chưa cân đối"],
  REQUIRED_MOVEMENT_MISSING: ["거래의 자금 이동 기록 누락", "Thiếu dòng tiền của giao dịch"],
  PAYABLE_OVERALLOCATED: ["미납금 지급액 초과", "Phân bổ thanh toán vượt công nợ"],
  CARD_OVERALLOCATED: ["카드 정산액 초과", "Phân bổ đối soát thẻ vượt mức"],
  CARD_UNMATCHED: ["미확인 카드 정산", "Đối soát thẻ chưa khớp"],
  CARD_FEE_PENDING: ["당월 미정산 카드금액", "Doanh thu thẻ chưa được đối soát trong tháng"],
  CARD_CLEARING_NEGATIVE: ["카드 정산대기 음수 잔액", "Số dư thẻ chờ quyết toán âm"],
  CARD_ALLOCATION_MISMATCH: ["카드입금 배분액 불일치", "Phân bổ tiền thẻ không khớp"],
  CARD_FEE_ALLOCATION_MISMATCH: ["카드수수료 배분액 불일치", "Phân bổ phí thẻ không khớp"],
  CARD_LEGACY_UNALLOCATED: ["카드입금 미배분", "Tiền thẻ chưa phân bổ"],
  DUPLICATE_ACTIVE_SOURCE: ["중복된 장부 원본", "Nguồn ghi sổ bị trùng"],
  CONFIRMED_SOURCE_DRIFT: ["확정 원본 변경 미처리", "Thay đổi nguồn đã xác nhận chưa xử lý"],
};

function issueName(issue: Issue, vi: boolean) {
  return issueNames[issue.code]?.[vi ? 1 : 0] ?? (vi ? "Mục cần kiểm tra thêm" : "추가 점검 항목");
}

function issueValue(issue: Issue, vi: boolean) {
  if (issue.code.startsWith("PAYMENT_VERIFICATION_") && typeof issue.count === "number" && typeof issue.amount === "number")
    return `${issue.count}${vi ? " mục" : "건"} · ${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 3 }).format(issue.amount)} ₫`;
  if (typeof issue.amount === "number") return `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 }).format(issue.amount)} ₫`;
  if (typeof issue.count === "number") return `${issue.count}${vi ? " mục" : "건"}`;
  return vi ? "Cần kiểm tra" : "확인 필요";
}

export default function MonthCloseSheet({ month, revision, vi, onClose, onClosed, returnFocusRef }: {
  month: string;
  revision: number | null;
  vi: boolean;
  onClose: () => void;
  onClosed: () => Promise<void>;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
}) {
  const [check, setCheck] = useState<Check | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const monthNumber = Number(month.slice(5, 7));
  const reclose = revision !== null;

  const refresh = useCallback(async () => {
    setLoading(true);
    setCheck(null);
    try {
      const response = await fetch(`/api/admin/ledger/month-close?month=${month}`, { cache: "no-store" });
      const body = await response.json() as Check;
      if (!response.ok || body.month !== month || (body.state !== "open" && body.state !== "reopened")) throw new Error("LOAD_FAILED");
      setCheck(body);
    } catch {
      setError(vi ? "Không thể kiểm tra sổ. Vui lòng thử lại." : "장부를 점검하지 못했습니다. 다시 시도해주세요.");
    } finally {
      setLoading(false);
    }
  }, [month, vi]);

  useEffect(() => { void refresh(); }, [refresh]);

  // RECURRING_NOT_SYNCED: book this month's recurring expenses (e.g. rent) through the
  // sync RPC, then re-run the preflight. No fund movement is created.
  async function syncRecurring() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/admin/ledger/recurring-expenses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "sync", month }),
      });
      if (!response.ok) throw new Error("SYNC_FAILED");
      await refresh();
    } catch {
      setError(vi ? "Không ghi nhận được chi phí định kỳ. Vui lòng thử lại." : "정기비용을 반영하지 못했습니다. 다시 시도해주세요.");
    } finally {
      setBusy(false);
    }
  }

  async function closeMonth() {
    const preflight = check?.preflight;
    if (busy || !preflight?.canClose || preflight.blockers?.length || !preflight.preflightHash) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/admin/ledger/month-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "close", month, expectedPreflightHash: preflight.preflightHash }),
      });
      const body = await response.json() as { code?: string };
      if (!response.ok) {
        if (body.code === "LEDGER_CLOSE_PREFLIGHT_STALE" || body.code === "PREFLIGHT_STALE" || body.code === "MONTH_CLOSE_BLOCKED") {
          setError(vi ? "Sổ đã thay đổi sau khi kiểm tra. Vui lòng xem lại." : "점검 이후 장부 내용이 변경되었습니다. 다시 확인해주세요.");
          await refresh();
          return;
        }
        throw new Error("CLOSE_FAILED");
      }
      await onClosed();
    } catch {
      setError(vi ? "Không thể chốt sổ. Vui lòng thử lại." : "장부를 마감하지 못했습니다. 다시 시도해주세요.");
    } finally {
      setBusy(false);
    }
  }

  const preflight = check?.preflight;
  const blockers = preflight?.blockers ?? [];
  const warnings = preflight?.warnings ?? [];
  const blocked = Boolean(preflight && (blockers.length > 0 || preflight.canClose !== true));
  const report = check?.currentSummary ?? check?.summary;
  const revenue = report?.revenueReclassification;
  const result = report?.operatingResult;
  const pos = report?.revenue;
  const cardAttribution = report?.expense?.cardAttributionAdjustment;
  const reportRows = result && revenue ? [
    ...(pos ? [[vi ? "Doanh thu POS" : "POS 판매매출", pos.cash + pos.transfer + pos.card + pos.other] as const] : []),
    ...(pos?.adjustment ? [[vi ? "Điều chỉnh doanh thu hiện có" : "기존 매출 조정", pos.adjustment] as const] : []),
    ...(revenue.salesAmount ? [[vi ? "Doanh thu đã phân loại lại" : "매출 재분류 반영액", revenue.salesAmount] as const] : []),
    [vi ? "Tổng doanh thu sổ cái" : "전체 장부 판매매출", result.revenue],
    [vi ? "Thu nhập khác" : "기타 수입", result.otherIncome],
    [vi ? "Chi phí" : "비용", result.expense],
    ...(cardAttribution ? [[vi ? "Điều chỉnh phí thẻ theo tháng doanh thu (trong chi phí)" : "카드수수료 매출월 귀속 조정 (비용에 포함)", cardAttribution] as const] : []),
    [vi ? "Lợi nhuận từ doanh thu" : "매출 기준 영업이익", result.operatingProfit],
    [vi ? "Lợi nhuận gồm thu nhập khác" : "기타 수입 포함 이익", result.incomeInclusiveProfit],
    [vi ? "Thực thu thuần" : "순수입금", revenue.netReceipts],
    ...(revenue.balanceAdjustmentRemainder ? [[vi ? "Phần còn lại trong điều chỉnh số dư" : "잔액 조정으로 남은 금액", revenue.balanceAdjustmentRemainder] as const] : []),
    ...(revenue.paymentSwitchAmount ? [[vi ? "Chuyển phương thức thanh toán" : "결제수단 변경", revenue.paymentSwitchAmount] as const] : []),
  ] as const : [];
  return <BarSheet kind="bottom" topAligned comfortableTop
    title={vi ? `${reclose ? "Chốt lại" : "Chốt"} sổ tháng ${monthNumber}` : `${monthNumber}월 ${reclose ? "재마감" : "월마감"}`}
    closeLabel={vi ? "Đóng" : "닫기"} saving={busy} onClose={onClose} returnFocusRef={returnFocusRef}
    footer={<div className={styles.reopenFooter}>
      <button type="button" disabled={loading || busy || blocked || !preflight?.preflightHash} onClick={() => void closeMonth()}
        style={{ ...primaryButtonStyle, width: "100%" }}>
        {busy ? <span className={styles.closeButtonBusy} role="status" aria-live="polite" data-testid="month-close-busy">
          <span className={`${styles.closeSpinner} ${styles.closeSpinnerOnDark}`} aria-hidden="true" />
          <span className={styles.srOnly}>{vi ? "Đang chốt…" : "마감 중…"}</span>
        </span> : vi ? "Hoàn tất chốt sổ" : "마감 완료"}
      </button>
      <button type="button" disabled={busy} onClick={onClose} style={{ ...secondaryButtonStyle, width: "100%" }}>
        {vi ? "Hủy" : "취소"}
      </button>
    </div>}>
    {loading ? <div className={styles.closeSheetLoading} role="status" aria-live="polite" data-testid="month-close-loading">
      <span className={styles.closeSpinner} aria-hidden="true" />
      <span className={styles.srOnly}>{vi ? "Đang kiểm tra sổ…" : "장부를 점검 중입니다…"}</span>
    </div> : null}
    {check ? <div className={styles.closeSheetBody}>
      <section className={styles.closeCheckCard} aria-label={vi ? "Kiểm tra trước khi chốt" : "마감 점검"}>
        <h3 className={styles.closeCheckHeading}>{vi ? "Kiểm tra trước khi chốt" : "마감 점검"}</h3>
        <div className={styles.closeCheckRows}>
          <div className={`${styles.closeCheckRow} ${blocked ? styles.closeCheckRowBlocked : ""}`}>
            <span>{vi ? "Vấn đề chặn chốt sổ" : "마감 차단 문제"}</span>
            <strong className={blocked ? "" : styles.closeCheckClear}>{blockers.length ? `${blockers.length}${vi ? " mục" : "건"}` : blocked ? (vi ? "Cần kiểm tra" : "확인 필요") : (vi ? "Không có" : "없음")}</strong>
          </div>
          {blockers.map((issue, index) => <div className={`${styles.closeCheckRow} ${styles.closeCheckRowBlocked}`} key={`blocker-${index}`}>
            <span>{issueName(issue, vi)}</span><strong>{issueValue(issue, vi)}</strong>
          </div>)}
          {warnings.map((issue, index) => <div className={styles.closeCheckRow} key={`warning-${index}`}>
            <span>{issueName(issue, vi)}</span><strong>{issueValue(issue, vi)}</strong>
          </div>)}
        </div>
      </section>
      {blockers.some(issue => issue.code === "LEDGER_CLOSE_PREFLIGHT_STALE") ?
        <button type="button" className={styles.monthCloseAction} onClick={() => void refresh()}>{vi ? "Kiểm tra lại" : "다시 점검"}</button> : null}
      {reportRows.length > 0 ? <section className={styles.closeCheckCard}>
        <h3 className={styles.closeCheckHeading}>{vi ? "Kết quả tháng" : "당월 결산"}</h3>
        <div className={styles.closeCheckRows}>
          {reportRows.map(([label, amount]) => amount === undefined ? null : <div key={label} className={styles.closeCheckRow}>
            <span>{label}</span><strong>{new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 3 }).format(amount)} ₫</strong>
          </div>)}
        </div>
      </section> : null}
      {blockers.some(issue => issue.code === "RECURRING_NOT_SYNCED") ? <div className={styles.closeNoticeCard}>
        <p>{vi ? "Chi phí định kỳ (ví dụ tiền thuê) của tháng này chưa được ghi nhận. Ghi nhận chỉ tạo chi phí phát sinh, không tạo dòng tiền, tiền trả trước hay quỹ dự phòng." : "이번 달 정기비용(예: 임대료)이 아직 비용으로 반영되지 않았습니다. 반영은 발생 비용만 기록하며 자금 이동·선납금·준비금은 바뀌지 않습니다."}</p>
        <button type="button" className={styles.monthCloseAction} disabled={busy} onClick={() => void syncRecurring()}>{vi ? "Ghi nhận chi phí định kỳ" : "정기비용 반영"}</button>
      </div> : null}
      {warnings.some(issue => issue.code === "CARD_FEE_PENDING") ? <p>{vi ? "Phí thẻ sẽ được xác nhận tự động khi ghi nhận tiền thẻ tháng sau." : "익월 카드입금 처리 중 자동 확정됩니다."}</p> : null}
      <div className={styles.closeNoticeCard}>
        {reclose ? <p>{vi ? `Bản chốt lần ${revision} được lưu trong lịch sử.` : `${revision}차 마감본은 이력으로 보존됩니다.`}</p> : null}
        <p>{vi ? "Sau khi chốt, việc sửa sổ sẽ bị hạn chế." : "마감 후에는 장부 수정이 제한됩니다."}</p>
      </div>
    </div> : null}
    {error ? <p role="alert" className={styles.closeBlocker}>{error}</p> : null}
    {!loading && !check ? <button type="button" className={styles.monthCloseAction} onClick={() => void refresh()}>{vi ? "Kiểm tra lại" : "다시 점검"}</button> : null}
  </BarSheet>;
}
