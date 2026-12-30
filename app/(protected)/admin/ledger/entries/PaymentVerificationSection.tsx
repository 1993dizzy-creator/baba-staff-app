"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BarField, BarSheet, keepingInputStyle, primaryButtonStyle, secondaryButtonStyle } from "@/components/bar/keeping/KeepingUi";
import { getBusinessDate, payablePaymentOccurredAt } from "@/lib/common/business-time";
import { groupVerificationItemsByParty, planVerificationDatePayment } from "@/lib/ledger/payable-display-groups";
import styles from "./entries.module.css";
import {
  normalizePayableRequestId, payableReconciliationParties, pendingPayablePayment, requiresPayablePaymentReconciliation, sendPayablePayment,
  subscribePayablePayment, type PayablePaymentBody,
} from "@/lib/ledger/payable-payment-client";
import { payablePaymentErrorMessage } from "@/lib/ledger/payable-payment-messages";
import PayablePaymentRecovery, { PayablePaymentRefreshButton } from "@/components/ledger/PayablePaymentRecovery";
import PurchaseSettlementDetails from "@/components/ledger/PurchaseSettlementDetails";
import type { PurchaseSettlement } from "@/lib/ledger/payables";
import { differenceSettlementTarget, type DifferenceSettlementTarget } from "@/lib/ledger/purchase-difference-settlement";
import { pendingDifferenceSettlement } from "@/lib/ledger/purchase-difference-client";
import PurchaseDifferenceSettlement from "./PurchaseDifferenceSettlement";
import { planPrepaymentApplication, totalUnusedPrepayment, type UnusedPrepayment } from "@/lib/ledger/supplier-prepayments";

// Pseudo account: settle from the party's unused 선결제 (allocations only, no new outflow).
const PREPAYMENT_ACCOUNT = "prepayment";
const prepaymentMessage = (code: string, vi: boolean) => ({
  PREPAYMENT_INSUFFICIENT: vi ? "Số dư trả trước không đủ." : "선결제 잔액이 부족합니다.",
  AMOUNT_EXCEEDS_OUTSTANDING: vi ? "Vượt quá số còn lại." : "남은 금액을 초과합니다.",
  DUPLICATE_ALLOCATION: vi ? "Khoản trả trước này đã được liên kết." : "이미 연결된 선결제입니다.",
  INVALID_PREPAYMENT: vi ? "Không dùng được khoản trả trước này." : "사용할 수 없는 선결제입니다.",
  LEDGER_MONTH_CLOSED: vi ? "Tháng của khoản trả trước đã chốt sổ." : "선결제가 속한 월이 마감되어 연결할 수 없습니다.",
} as Record<string, string>)[code] ?? null;

// Same contract as buildPaymentVerificationItems() in lib/ledger/payment-verification.ts.
export type VerificationItem = {
  payableId: number; partyId: number; businessDate: string; itemName: string; itemNameVi: string | null;
  supplierName: string; quantity: number | null; unitPrice: number | null;
  amount: number; paidAmount: number; remainingAmount: number;
  appPaymentStatus: "unconfirmed" | "confirmed"; paymentDate: string | null;
  purchaseSettlement?: PurchaseSettlement;
};
export type Verification = { items: VerificationItem[]; totalPending: number; pendingCount: number };
export type VerificationGroup = { items: VerificationItem[]; count: number; amount: number };
type Account = { id: number; display_name: string };
const emptyGroup: VerificationGroup = { items: [], count: 0, amount: 0 };
// 개별 결제 = one item (amount editable up to its remaining); 일괄 결제 = one party's date group
// (every unresolved item paid in full, amount fixed to Σ remaining).
type PaymentTarget = { bulk: boolean; partyId: number; supplierName: string; businessDate: string; items: VerificationItem[] };

const money = (amount: number) => `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 3 }).format(amount)} ₫`;
const shortDate = (date: string) => date.slice(5).replace("-", "/");

/** null when it failed: the prepayment option then simply stays hidden. */
async function readPrepayments(): Promise<UnusedPrepayment[] | null> {
  try {
    const response = await fetch("/api/admin/ledger/prepayments", { cache: "no-store" }), body = await response.json();
    return response.ok ? body.prepayments ?? [] : null;
  } catch { return null; }
}

// "기타 · 결제 미확인": a display-only row at the end of the 미납금 party list plus its
// detail sheet. Items keep their real supplier/party. Payments go through
// /api/admin/ledger/payables/pay with explicit allocations only (never the party-wide
// oldest-first mode, since this group mixes parties): one item, or one party's date group.
// `focusPartyId`: open with this supplier only (a notification led here); the others are one button away.
export default function PaymentVerificationSection({ group: suppliedGroup, accounts, vi, canPay, onPaid, focusPartyId = null, onFocusEnd }: {
  group: VerificationGroup | null; accounts: Account[]; vi: boolean; canPay: boolean; onPaid: (requirePayables?: boolean) => Promise<void>;
  focusPartyId?: number | null; onFocusEnd?: () => void;
}) {
  const group = suppliedGroup ?? emptyGroup;
  const [open, setOpen] = useState(focusPartyId !== null);
  const [target, setSelected] = useState<PaymentTarget | null>(null);
  const [amount, setAmount] = useState("");
  const [accountId, setAccountId] = useState("");
  const [date, setDate] = useState(getBusinessDate);
  const [memo, setMemo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Date groups start collapsed; keyed by party + date because two parties can share a date.
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(group.items.filter(item => item.partyId === focusPartyId).map(item => `${item.partyId}:${item.businessDate}`)));
  // Unused prepayments by party, read when the sheet is opened; one idempotency key per started target.
  const [prepayments, setPrepayments] = useState<UnusedPrepayment[]>([]);
  const [prepayRequestId, setPrepayRequestId] = useState(() => crypto.randomUUID());
  const [time, setTime] = useState("");
  const [fixedRequestEnabled, setFixedRequestEnabled] = useState(false);
  const [requestIdInput, setRequestIdInput] = useState("");
  const [review, setReview] = useState<{ requestId: string; body: PayablePaymentBody } | null>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const [reconciliationParties, setReconciliationParties] = useState<number[]>([]);
  // F-9-B final settlement: target null = only an earlier request with an unknown outcome.
  const [settlement, setSettlement] = useState<{ target: DifferenceSettlementTarget | null; supplierName: string } | null>(null);
  const [settlementPending, setSettlementPending] = useState(false);
  const refreshSettlementPending = () => { try { setSettlementPending(!!pendingDifferenceSettlement()); } catch { setSettlementPending(false); } };
  useEffect(() => { if (canPay) refreshSettlementPending(); }, [canPay]);
  useEffect(() => {
    if (!canPay) return;
    const refresh = () => {
      try { setReconciliationParties(payableReconciliationParties()); } catch { setReconciliationParties([]); }
    };
    refresh();
    return subscribePayablePayment(refresh);
  }, [canPay]);
  const loadPrepayments = async () => { const rows = await readPrepayments(); if (rows) setPrepayments(rows); };
  // Opened by the link instead of the button: the same read as its click. This section is mounted together with the focus.
  const [focus, setFocus] = useState(focusPartyId);
  const [openedByLink] = useState(focusPartyId !== null && canPay);
  useEffect(() => { if (openedByLink) void readPrepayments().then(rows => { if (rows) setPrepayments(rows); }); }, [openedByLink]);
  const selected = target && { ...target, items: group.items.filter(item =>
    item.partyId === target.partyId && item.businessDate === target.businessDate
    && target.items.some(selectedItem => selectedItem.payableId === item.payableId),
  ) };
  const single = selected && !selected.bulk ? selected.items[0] ?? null : null;
  const bulkPlan = selected?.bulk ? planVerificationDatePayment(selected.items) : null;
  const amountValue = Number(amount);
  const amountValid = single !== null && Number.isFinite(amountValue) && amountValue > 0 && amountValue <= single.remainingAmount && Math.round(amountValue * 1000) / 1000 === amountValue;
  const partyPrepayments = selected ? prepayments.filter(row => row.partyId === selected.partyId) : [];
  const prepaymentAvailable = totalUnusedPrepayment(partyPrepayments);
  const usePrepayment = accountId === PREPAYMENT_ACCOUNT;
  const requestedAmount = selected?.bulk ? bulkPlan?.amount ?? 0 : amountValid ? amountValue : 0;
  const prepaymentShort = usePrepayment && requestedAmount > prepaymentAvailable;
  const payment = bulkPlan ?? (single && amountValid ? {
    partyId: single.partyId, amount: amountValue, allocations: [{ payableId: single.payableId, allocatedAmount: amountValue }],
  } : null);
  const fixedMode = fixedRequestEnabled && !usePrepayment;
  const requestId = normalizePayableRequestId(requestIdInput);
  const account = accounts.find(row => String(row.id) === accountId);
  const occurredAt = payablePaymentOccurredAt(date, fixedMode ? time : "");
  const body: PayablePaymentBody | null = payment && account && occurredAt ? {
    partyId: payment.partyId, fundAccountId: account.id, occurredAt,
    amount: payment.amount, allocations: payment.allocations, memo: memo || null,
  } : null;
  const reviewed = fixedMode && review?.requestId === requestId && JSON.stringify(review.body) === JSON.stringify(body)
    ? review : null;
  useEffect(() => {
    if (reviewed) reviewHeading.current?.focus();
  }, [reviewed]);
  const canReview = canPay && !busy && !!body && !!requestId;
  const canSubmit = canPay && !busy && !!payment && (usePrepayment ? !prepaymentShort : !!body && (!fixedMode || !!reviewed));
  // Same real party together; derived from props, so a paid item/group disappears on reload.
  const partyGroups = groupVerificationItemsByParty(group.items);
  const focusedParty = focus === null ? null : partyGroups.find(row => row.partyId === focus) ?? null;
  const itemName = (item: VerificationItem) => vi ? item.itemNameVi || item.itemName : item.itemName;
  const count = (value: number) => `${value}${vi ? " khoản" : "건"}`;

  function toggleDate(key: string) {
    setExpanded((current) => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  }

  function start(target: PaymentTarget) {
    setSelected(target); setAmount(target.bulk ? "" : String(target.items[0].remainingAmount)); setAccountId(""); setDate(getBusinessDate()); setMemo(""); setError("");
    setTime(""); setFixedRequestEnabled(false); setRequestIdInput(""); setReview(null);
    setPrepayRequestId(crypto.randomUUID());
  }

  async function submit() {
    if (!canSubmit || !payment) return;
    setBusy(true); setError("");
    try {
      if (usePrepayment) {
        if (requiresPayablePaymentReconciliation(pendingPayablePayment(payment.partyId))) throw new Error("PAYMENT_REQUEST_PENDING");
        const plan = planPrepaymentApplication(partyPrepayments, payment.allocations);
        if ("error" in plan) throw new Error("PREPAYMENT_INSUFFICIENT");
        const response = await fetch("/api/admin/ledger/prepayments/apply", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requestId: prepayRequestId, partyId: payment.partyId, allocations: plan.allocations }) });
        const body = await response.json();
        if (!response.ok) throw new Error(body.code || "PREPAYMENT_APPLY_FAILED");
        await onPaid(); await loadPrepayments(); setSelected(null);
        return;
      }
      if (!body) return;
      await sendPayablePayment(reviewed?.body ?? body, onPaid,
        reviewed ? { requestId: reviewed.requestId } : undefined);
      setSelected(null);
    } catch (cause) {
      setError((cause as Error).message || "PAYMENT_FAILED");
    } finally { setBusy(false); }
  }

  const close = () => { setOpen(false); setFocus(null); onFocusEnd?.(); };
  const recoveryParties = [...new Set([...group.items.map(item => item.partyId), ...reconciliationParties])];
  const title = suppliedGroup ? (vi ? "Khác · Chưa xác minh thanh toán" : "기타 · 결제 미확인")
    : (vi ? "Yêu cầu thanh toán cần đối soát" : "결과 확인이 필요한 결제 요청");
  const footer = <div className={styles.detailFooter}>{settlement ? <button type="button" onClick={() => { setSettlement(null); refreshSettlementPending(); }} style={{ ...secondaryButtonStyle, width: "100%" }}>{vi ? "Quay lại" : "목록으로"}</button> : selected ? <>
        <button type="button" disabled={!canSubmit} onClick={() => void submit()} style={{ ...primaryButtonStyle, width: "100%" }}>{busy ? (vi ? "Đang ghi…" : "기록 중…")
          : fixedMode ? (vi ? "Xác nhận và thanh toán" : "확인한 내용으로 결제")
            : (vi ? "Xác nhận thanh toán" : "결제 확정")}</button>
        <button type="button" disabled={busy} onClick={() => setSelected(null)} style={{ ...secondaryButtonStyle, width: "100%" }}>{vi ? "Quay lại" : "목록으로"}</button>
      </> : <button type="button" onClick={close} style={{ ...secondaryButtonStyle, width: "100%" }}>{vi ? "Đóng" : "닫기"}</button>}</div>;
  const content = (<div className={styles.payableSheetBody} style={{ minWidth: 0 }}>
        <p className={styles.verificationNotice} role="note">{vi ? "Số tiền này không được tính vào công nợ cuối tháng. Hãy ghi nhận sau khi đã xác nhận thanh toán thực tế." : "이 금액은 월말 미납에 포함되지 않습니다. 실제 지급 여부를 확인한 뒤 기록하세요."}</p>
        {settlement ? null : <div className={styles.payableDetailHeader}><strong>🧾 {title}</strong><span>{vi ? "Còn lại" : "남은 금액"} <b>{money(focusedParty?.amount ?? group.amount)}</b></span></div>}
        {focusedParty && !settlement && !selected ? <div role="note" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, color: "#6b7280", fontSize: 11, lineHeight: 1.4 }}>
          <span style={{ minWidth: 0 }}>{vi ? "Tất cả khoản chưa xác minh của nhà cung cấp này, gồm cả hàng nhập chưa đủ 24 giờ nên có thể khác số trong thông báo." : "이 거래처의 결제 미확인 전체입니다. 입고 후 24시간이 지나지 않은 건도 포함되어 알림 건수와 다를 수 있습니다."}</span>
          <button type="button" className={styles.itemAction} style={{ flex: "0 0 auto" }} onClick={() => setFocus(null)}>{vi ? "Xem tất cả" : "전체 보기"}</button></div> : null}
        <p className={styles.payableReadOnlyHint} role="note">{canPay
          ? (vi ? "Chỉ ghi khi đã xác nhận thanh toán thực tế." : "실제 지급을 확인한 건만 기록하세요.")
          : (vi ? "Chỉ xem. Không thể ghi thanh toán cho tháng trước." : "조회만 가능합니다. 과거월은 결제를 기록할 수 없습니다.")}</p>
        {error ? <p className={styles.error} role="alert">{prepaymentMessage(error, vi) ?? payablePaymentErrorMessage(error,vi)}</p> : null}
        {error === "IDEMPOTENCY_KEY_REQUIRED" ? <PayablePaymentRefreshButton vi={vi}/> : null}
        {canPay ? recoveryParties.map(partyId => <PayablePaymentRecovery key={partyId} partyId={partyId} vi={vi} accounts={accounts} onConfirmed={async requirePayables => { await onPaid(requirePayables); setSelected(null); }} />) : null}
        {canPay && settlementPending && !settlement && !selected ? <button type="button" onClick={() => setSettlement({ target: null, supplierName: "" })} style={secondaryButtonStyle}>{vi ? "Kiểm tra yêu cầu quyết toán chưa rõ kết quả" : "결과 미확인 최종 정산 요청 확인"}</button> : null}
        {settlement ? <PurchaseDifferenceSettlement target={settlement.target} supplierName={settlement.supplierName} accounts={accounts} vi={vi} onPaid={onPaid} />
        : selected ? <div className={styles.verificationForm}>
          {single ? <div className={styles.detailSummary}>
            <div className={styles.detailTop}><strong>{itemName(single)}</strong><span className={styles.detailStatus}>{vi ? "Thanh toán riêng" : "개별 결제"}</span></div>
            <span className={styles.detailMeta}>{shortDate(single.businessDate)} · {single.supplierName} · {vi ? "Còn lại" : "남은 금액"} {money(single.remainingAmount)}</span>
          </div> : <div className={styles.detailSummary}>
            <div className={styles.detailTop}><strong>{shortDate(selected.businessDate)} · {selected.supplierName}</strong><span className={styles.detailStatus}>{vi ? "Thanh toán gộp" : "일괄 결제"}</span></div>
            <span className={styles.detailMeta}>{count(bulkPlan?.allocations.length ?? 0)} · {vi ? "Thanh toán toàn bộ số còn lại" : "남은 금액 전액 지급"}</span>
          </div>}
          {single ? <BarField label={`💰 ${vi ? "Số tiền" : "지급액"}`} required compact>{({ id }) => <input id={id} inputMode="decimal" value={amount} disabled={busy} onChange={(event) => { setAmount(event.target.value); setReview(null); }} style={keepingInputStyle} />}</BarField>
            : bulkPlan ? <div className={styles.allocationPreview}>
              <strong>{vi ? "Phân bổ" : "지급 배분"}</strong>
              {selected.items.filter((item) => item.remainingAmount > 0).map((item) => <span key={item.payableId}><em>{itemName(item)}</em><b>{money(item.remainingAmount)}</b></span>)}
              <span className={styles.verificationBulkTotal}><em>{vi ? "Tổng thanh toán" : "지급 합계"}</em><b>{money(bulkPlan.amount)}</b></span>
            </div> : null}
          <BarField label={`🏦 ${vi ? "Tài khoản chi" : "지급 계정"}`} required compact>{({ id }) => <select id={id} required value={accountId} disabled={busy} onChange={(event) => { setAccountId(event.target.value); setReview(null); }} style={keepingInputStyle}>
            <option value="">{vi ? "Chọn" : "선택"}</option>
            {prepaymentAvailable > 0 ? <option value={PREPAYMENT_ACCOUNT}>{`💸 ${vi ? "Dùng tiền trả trước" : "선결제 잔액 사용"} (${money(prepaymentAvailable)})`}</option> : null}
            {accounts.map((account) => <option key={account.id} value={account.id}>{account.display_name}</option>)}
          </select>}</BarField>
          {usePrepayment ? <p className={styles.verificationNotice} role="note">{prepaymentShort
            ? (vi ? `Số dư trả trước ${money(prepaymentAvailable)} không đủ. Hãy giảm số tiền rồi thanh toán phần còn lại bằng tài khoản.` : `선결제 잔액 ${money(prepaymentAvailable)}이 부족합니다. 금액을 줄이고 나머지는 계정으로 결제하세요.`)
            : (vi ? "Trừ vào khoản đã trả trước. Không phát sinh thêm khoản chi." : "이미 지급한 선결제에서 차감합니다. 추가 출금은 없습니다.")}</p> : <>
          <BarField label={`📅 ${vi ? "Ngày thanh toán" : "지급일"}`} required compact>{({ id }) => <input id={id} type="date" min={selected.businessDate} value={date} disabled={busy} onChange={(event) => { setDate(event.target.value); setReview(null); }} style={keepingInputStyle} />}</BarField>
          <BarField label={`📝 ${vi ? "Ghi chú" : "메모"}`} compact>{({ id }) => <input id={id} value={memo} disabled={busy} onChange={(event) => { setMemo(event.target.value); setReview(null); }} style={keepingInputStyle} />}</BarField>
          <details>
            <summary>{vi ? "Mã yêu cầu đối soát" : "검산용 요청 ID 지정"}</summary>
            <label>
              <input type="checkbox" checked={fixedRequestEnabled} disabled={busy} onChange={event => {
                setFixedRequestEnabled(event.target.checked); setReview(null);
              }} /> {vi ? "Dùng UUID đã xác định" : "사전에 확정한 UUID 사용"}
            </label>
            {fixedMode ? <div className={styles.paymentInfoFields}>
              <BarField label={vi ? "Thời gian thanh toán" : "지급시각"} compact
                help={vi ? "HH:mm hoặc HH:mm:ss. Bỏ trống nếu không rõ để ghi sổ lúc 12:00:00."
                  : "HH:mm 또는 HH:mm:ss. 시각을 모르면 비워 두세요. 장부에는 12:00:00으로 기록됩니다."}>
                {({ id, describedBy }) => <input id={id} type="text" value={time} disabled={busy}
                  placeholder="HH:mm:ss" aria-describedby={describedBy} aria-invalid={!!time && !occurredAt}
                  onChange={event => { setTime(event.target.value); setReview(null); }} style={keepingInputStyle} />}
              </BarField>
              <BarField label="UUID" required compact help={!requestId ? payablePaymentErrorMessage("INVALID_REQUEST_ID", vi) : undefined}>
                {({ id, describedBy }) => <input id={id} value={requestIdInput} aria-describedby={describedBy}
                  aria-invalid={!requestId} autoComplete="off" spellCheck={false} disabled={busy}
                  onChange={event => { setRequestIdInput(event.target.value); setReview(null); }} style={keepingInputStyle} />}
              </BarField>
              <button type="button" disabled={!canReview} style={secondaryButtonStyle} onClick={() => {
                if (!canReview || !body) return;
                setError(""); setReview({ requestId, body });
              }}>{vi ? "Kiểm tra nội dung thanh toán" : "지급 내용 확인"}</button>
            </div> : null}
          </details>
          {reviewed ? <section className={styles.allocationPreview} aria-labelledby="verification-payment-review" style={{ overflowWrap: "anywhere" }}>
            <h3 id="verification-payment-review" ref={reviewHeading} tabIndex={-1}>{vi ? "Nội dung sẽ gửi" : "전송할 지급 내용"}</h3>
            <dl style={{ display: "grid", gap: 4 }}>
              <div><dt>{vi ? "Đối tác" : "거래처"}</dt><dd>{selected.supplierName} (#{reviewed.body.partyId})</dd></div>
              <div><dt>{vi ? "Tài khoản chi" : "출금 계정"}</dt><dd>{account?.display_name} (#{reviewed.body.fundAccountId})</dd></div>
              <div><dt>{vi ? "Thời điểm thanh toán" : "결제일시"}</dt><dd>{reviewed.body.occurredAt}</dd></div>
              <div><dt>{vi ? "Số tiền" : "금액"}</dt><dd>{money(reviewed.body.amount)}</dd></div>
              <div><dt>{vi ? "Ghi chú" : "메모"}</dt><dd style={{ whiteSpace: "pre-wrap" }}>{reviewed.body.memo ?? "—"}</dd></div>
              <div><dt>UUID</dt><dd>{reviewed.requestId}</dd></div>
            </dl>
            <strong>{vi ? "Mã công nợ và số tiền phân bổ" : "미납금 ID와 건별 배분액"}</strong>
            {reviewed.body.allocations.map(({ payableId, allocatedAmount }) =>
              <span key={payableId}><em>#{payableId}</em><b>{money(allocatedAmount)}</b></span>
            )}
          </section> : null}
          </>}
        </div> : <div className={styles.verificationList}>
          {(focusedParty ? [focusedParty] : partyGroups).map((partyGroup) => <section key={partyGroup.partyId} className={styles.verificationGroup} aria-label={partyGroup.name}>
            <div className={styles.verificationGroupHeader}><strong>{partyGroup.name}</strong><span>{count(partyGroup.count)} · {money(partyGroup.amount)}</span></div>
            {/* Date and supplier live in the headers only; item rows are name · remaining · 개별 결제. */}
            {partyGroup.dates.map((dateGroup) => {
              const key = `${partyGroup.partyId}:${dateGroup.businessDate}`;
              const dateOpen = expanded.has(key);
              // 일괄 결제 only when 2+ unresolved items remain on this date (and never in a past month).
              const bulkable = canPay && (planVerificationDatePayment(dateGroup.items)?.allocations.length ?? 0) >= 2;
              const settlementTarget = canPay ? differenceSettlementTarget(dateGroup.items) : null;
              return <div key={key} role="group" className={styles.verificationDate} aria-label={shortDate(dateGroup.businessDate)}>
                {/* Toggle and 일괄 결제 are sibling buttons, so a bulk tap never toggles the date. */}
                <div className={styles.verificationDateHeader}>
                  <button type="button" className={styles.verificationDateToggle} aria-expanded={dateOpen} onClick={() => toggleDate(key)}>
                    <i aria-hidden className={dateOpen ? styles.dateChevronOpen : undefined}>›</i>
                    <span>{shortDate(dateGroup.businessDate)} · {count(dateGroup.count)} · <b>{money(dateGroup.amount)}</b></span>
                  </button>
                  {bulkable ? <button type="button" className={`${styles.itemAction} ${styles.verificationBulkAction}`} onClick={() => start({ bulk: true, partyId: partyGroup.partyId, supplierName: partyGroup.name, businessDate: dateGroup.businessDate, items: dateGroup.items })}>{vi ? "Thanh toán gộp" : "일괄 결제"}</button> : null}
                </div>
                {settlementTarget ? <button type="button" className={styles.itemAction} onClick={() => { setError(""); setSettlement({ target: settlementTarget, supplierName: partyGroup.name }); }}>{vi ? "Quyết toán cuối (lệch dưới 10.000 ₫)" : "최종 정산 (차액 10.000 ₫ 미만)"}</button> : null}
                {/* One row: name (ellipsis) | remaining | 개별 결제 */}
                {dateOpen ? dateGroup.items.map((item) => <article key={item.payableId} className={styles.verificationItem}>
                  <strong className={styles.verificationName}>{itemName(item)}</strong><strong className={styles.verificationItemAmount} aria-label={vi ? "Còn lại" : "남은 금액"}>{money(item.remainingAmount)}</strong>
                  {canPay ? <button type="button" className={styles.itemAction} onClick={() => start({ bulk: false, partyId: item.partyId, supplierName: item.supplierName, businessDate: item.businessDate, items: [item] })}>{vi ? "Thanh toán riêng" : "개별 결제"}</button> : null}
                  {item.purchaseSettlement ? <PurchaseSettlementDetails settlement={item.purchaseSettlement} vi={vi} /> : null}
                </article>) : null}
              </div>;
            })}
          </section>)}
        </div>}
      </div>);
  const sheet = <BarSheet kind="full" compact topAligned comfortableTop fillAvailable containedBody title={title} closeLabel={vi ? "Đóng" : "닫기"} saving={busy} onClose={() => { setSelected(null); setSettlement(null); close(); refreshSettlementPending(); }}
      footer={footer}>{content}</BarSheet>;
  if (!suppliedGroup && !(canPay && (reconciliationParties.length || settlementPending || settlement))) return null;
  return <>
    {/* Same markup/classes as a party row in .payableParties */}
    {suppliedGroup ? <button type="button" onClick={() => { setOpen(true); if (canPay) void loadPrepayments(); }}>
      <span className={styles.payablePartyMain}>
        <span className={styles.partnerTypeBadge}>{vi ? "Khác" : "기타"}</span>
        <span className={styles.payablePartyName}>{vi ? "Khác" : "기타"} <em className={styles.verificationBadge}>{vi ? "Chưa xác minh" : "결제 미확인"}</em></span>
        <small className={styles.payablePartyPeriod}>{vi ? "Không tính vào công nợ cuối tháng · Cần xác nhận thanh toán" : "월말 미납 제외 · 실제 지급 확인 필요"}</small>
      </span>
      {/* Warning tone: this is not confirmed outstanding and is excluded from 월말 미납. */}
      <strong className={styles.verificationAmount} aria-label={vi ? "Cần kiểm tra" : "확인 필요"}><span className={styles.verificationAmountLabel}>{vi ? "Cần kiểm tra" : "확인 필요"}</span> {money(group.amount)}</strong><small>{group.count}{vi ? " khoản" : "건"}</small><i aria-hidden>›</i>
    </button> : <button type="button" onClick={() => setOpen(true)}><strong>{title}</strong><i aria-hidden>›</i></button>}
    {/* Portaled so the .payableParties row styles never reach the sheet buttons. */}
    {open ? createPortal(sheet, document.body) : null}
  </>;
}
