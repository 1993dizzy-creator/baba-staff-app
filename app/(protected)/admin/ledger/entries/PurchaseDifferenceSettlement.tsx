"use client";

import { useEffect, useState } from "react";
import { BarField, keepingInputStyle, primaryButtonStyle, secondaryButtonStyle } from "@/components/bar/keeping/KeepingUi";
import { payablePaymentOccurredAt } from "@/lib/common/business-time";
import { normalizePayableRequestId } from "@/lib/ledger/payable-payment-client";
import { payablePaymentErrorMessage } from "@/lib/ledger/payable-payment-messages";
import {
  checkDifferenceSettlement, pendingDifferenceSettlement, resendDifferenceSettlement, sendDifferenceSettlement, type DifferenceSettlementRequest,
} from "@/lib/ledger/purchase-difference-client";
import { planDifferenceSettlement, sheetSourceError, type DifferenceSettlementTarget, type SettlementBasis } from "@/lib/ledger/purchase-difference-settlement";
import styles from "./entries.module.css";

const money = (amount: number) => `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 3 }).format(amount)} ₫`;
const messages: Record<string, [string, string]> = {
  INVALID_AMOUNT: ["시트에 기록된 실제 지급금액을 입력하세요.", "Nhập số tiền thực trả ghi trong bảng tính."],
  OVERPAID: ["실제 지급금액이 원입고금액보다 많아 처리할 수 없습니다. 별도 확인이 필요합니다.", "Số thực trả lớn hơn tiền nhập gốc. Cần kiểm tra riêng."],
  NO_DIFFERENCE: ["차액이 없습니다. 기존 결제로 기록하세요.", "Không có chênh lệch. Hãy ghi bằng thanh toán thông thường."],
  DIFFERENCE_LIMIT_EXCEEDED: ["차액이 10.000 ₫ 이상이라 정산할 수 없습니다. 미납으로 남겨 두고 확인하세요.", "Chênh lệch từ 10.000 ₫ trở lên nên không thể quyết toán. Giữ công nợ và kiểm tra."],
  MONTH_CLOSED: ["마감된 월이라 처리할 수 없습니다.", "Tháng này đã chốt sổ."],
  BUSINESS_DATE_MISMATCH: ["지급 영업일이 입고 영업일과 다릅니다.", "Ngày thanh toán khác ngày nhập hàng."],
  INVALID_ACCOUNT: ["사용할 수 없는 지급 계정입니다.", "Tài khoản chi không hợp lệ."],
  ALREADY_SETTLED: ["이 날짜는 이미 소액 차액을 정산했습니다. 추가 차액은 별도 확인이 필요합니다.", "Ngày này đã quyết toán chênh lệch. Phần thêm cần kiểm tra riêng."],
  PAYABLES_CHANGED: ["입고 또는 남은 금액이 바뀌었습니다. 새로고침 후 다시 확인하세요.", "Phiếu nhập hoặc số còn lại đã thay đổi. Hãy tải lại."],
  EXISTING_PAYMENT_FOUND: ["이미 기록된 지급이 있습니다. 새로고침 후 다시 확인하세요.", "Đã có khoản thanh toán được ghi. Hãy tải lại."],
  PAYMENT_MISMATCH: ["입력한 금액·계정이 이미 기록된 지급과 다릅니다.", "Số tiền hoặc tài khoản khác với khoản thanh toán đã ghi."],
  PURCHASE_NOT_ELIGIBLE: ["선불 과일 매입으로 확인되지 않아 처리할 수 없습니다.", "Không xác nhận được là mua trái cây trả trước."],
  PARTY_NOT_ELIGIBLE: ["이 거래처에는 적용할 수 없습니다.", "Không áp dụng cho đối tác này."],
  ORIGINAL_AMOUNT_MISMATCH: ["원입고금액이 일치하지 않습니다. 새로고침 후 다시 확인하세요.", "Tiền nhập gốc không khớp. Hãy tải lại."],
  DIFFERENCE_EXCEEDS_RECEIPT: ["차액이 입고 건 금액보다 커서 처리할 수 없습니다.", "Chênh lệch lớn hơn giá trị phiếu nhập."],
  CONFIRMATION_REQUIRED: ["지급 완료 확인이 필요합니다.", "Cần xác nhận đã trả đủ."],
  SHEET_SOURCE_UNCLEAR: ["시트 원천을 확정할 수 없어 보류합니다. 행 번호가 아닌 고정 원천 ID와 셀 위치(예: 12월!G385)를 입력하세요.", "Chưa xác định được nguồn trong bảng tính. Nhập mã nguồn cố định (không dùng số dòng) và vị trí ô (ví dụ 12월!G385)."],
  SHEET_SOURCE_MISMATCH: ["시트 원천의 날짜 또는 월 탭이 정산할 영업일과 다릅니다.", "Ngày hoặc tab tháng của nguồn khác với ngày quyết toán."],
  SHEET_SOURCE_USED: ["이미 다른 기록에 사용된 시트 원천입니다. 별도 확인이 필요합니다.", "Nguồn trong bảng tính này đã được dùng. Cần kiểm tra riêng."],
  SETTLEMENT_EVIDENCE_MISMATCH: ["이 요청의 기록이 실제 장부와 일치하지 않습니다. 다시 보내지 말고 관리자에게 확인하세요.", "Bản ghi của yêu cầu không khớp với sổ. Không gửi lại, hãy liên hệ quản trị viên."],
  SETTLEMENT_NOT_AVAILABLE: ["소액 차액 정산이 아직 적용되지 않았습니다. 기록된 내용은 없습니다.", "Chức năng quyết toán chênh lệch chưa được áp dụng. Chưa ghi gì."],
};
const message = (code: string, vi: boolean) => messages[code]?.[vi ? 1 : 0] ?? payablePaymentErrorMessage(code, vi);

function Summary({ original, paid, difference, vi, done }: { original: number; paid: number; difference: number; vi: boolean; done: boolean }) {
  return <div className={styles.allocationPreview} data-testid="difference-settlement-summary">
    <span><em>{vi ? "Tiền nhập gốc" : "원입고금액"}</em><b>{money(original)}</b></span>
    <span><em>{vi ? "Thực trả" : "실제 지급금액"}</em><b>{money(paid)}</b></span>
    <span><em>{vi ? "Chênh lệch không dùng tiền" : "비현금 소액 차액 정산금"}</em><b>{money(difference)}</b></span>
    <span className={styles.verificationBulkTotal}><em>{vi ? "Còn nợ cuối" : "최종 미납잔액"}</em><b>{money(0)} · {done ? (vi ? "Đã trả đủ" : "완납") : (vi ? "Sẽ trả đủ" : "완납 예정")}</b></span>
  </div>;
}

// F-9-B: final settlement of one An Liên purchase day from the amount in the ledger sheet.
export default function PurchaseDifferenceSettlement({ target, supplierName, accounts, vi, onPaid }: {
  target: DifferenceSettlementTarget | null; supplierName: string; accounts: { id: number; display_name: string }[]; vi: boolean;
  onPaid: (requirePayables?: boolean) => Promise<void>;
}) {
  const [paid, setPaid] = useState("");
  const [accountId, setAccountId] = useState("");
  const [basis, setBasis] = useState<SettlementBasis | "">("");
  const [sheetReference, setSheetReference] = useState("");
  const [sheetSourceKey, setSheetSourceKey] = useState("");
  const [requestIdInput, setRequestIdInput] = useState(() => crypto.randomUUID() as string);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<DifferenceSettlementRequest | null>(null);
  const [resendable, setResendable] = useState<boolean | null>(null);
  const [done, setDone] = useState<DifferenceSettlementRequest | null>(null);
  const readPending = () => { try { setPending(pendingDifferenceSettlement()); } catch { setError("PAYMENT_SESSION_REQUIRED"); } };
  useEffect(readPending, []);

  const plan = target && paid ? planDifferenceSettlement(target, Number(paid)) : null;
  const ready = plan?.error === null ? plan : null;
  const requestId = normalizePayableRequestId(requestIdInput);
  const sourceError = target && sheetReference.trim() && sheetSourceKey.trim() ? sheetSourceError(sheetSourceKey, sheetReference, target.businessDate) : null;
  const request: Omit<DifferenceSettlementRequest, "paymentConfirmed"> | null = target && ready && accountId && basis && sheetReference.trim() && sheetSourceKey.trim() && !sourceError && requestId ? {
    requestId, partyId: target.partyId, businessDate: target.businessDate, payableIds: target.payableIds,
    originalAmount: ready.originalAmount, paidAmount: ready.paidAmount, fundAccountId: Number(accountId),
    occurredAt: target.paymentTransactionId === null ? payablePaymentOccurredAt(target.businessDate, "") : null,
    paymentTransactionId: target.paymentTransactionId, basis, sheetReference: sheetReference.trim(), sheetSourceKey: sheetSourceKey.trim(),
  } : null;
  // Any change to what will be sent needs a new confirmation.
  const edit = <T,>(set: (value: T) => void) => (value: T) => { set(value); setConfirmed(false); setError(""); };

  async function run(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError("");
    try { await work(); } catch (cause) { setError((cause as Error).message || "SETTLEMENT_FAILED"); }
    finally { setBusy(false); readPending(); }
  }
  const send = (body: DifferenceSettlementRequest) => run(async () => {
    await sendDifferenceSettlement(body, () => onPaid(true)); setDone(body);
  });
  const check = (body: DifferenceSettlementRequest, resend = false) => run(async () => {
    const result = await (resend ? resendDifferenceSettlement : checkDifferenceSettlement)(body, () => onPaid(true));
    if (result.status === "completed") setDone(body);
    else if (result.status === "rejected") throw new Error(result.reason || "SETTLEMENT_FAILED");
    else setResendable(result.resendable === true);
  });

  const alert = error ? <p className={styles.error} role="alert">{message(error, vi)}</p> : null;
  if (done) return <div className={styles.verificationForm} role="status">
    <strong>{vi ? "Đã quyết toán" : "정산을 완료했습니다"} · {done.businessDate}</strong>
    <Summary original={done.originalAmount} paid={done.paidAmount} difference={done.originalAmount - done.paidAmount} vi={vi} done />
  </div>;
  if (pending) return <div className={styles.verificationForm}>
    {alert}
    <p className={styles.verificationNotice} role="status">{vi ? "Chưa rõ kết quả của yêu cầu quyết toán này. Hãy tra cứu trước." : "결과를 확인하지 못한 정산 요청입니다. 먼저 상태를 조회하세요."}</p>
    <p style={{ overflowWrap: "anywhere" }}>{pending.businessDate} · {pending.sheetReference} · UUID {pending.requestId}</p>
    <Summary original={pending.originalAmount} paid={pending.paidAmount} difference={pending.originalAmount - pending.paidAmount} vi={vi} done={false} />
    <button type="button" disabled={busy} style={primaryButtonStyle} onClick={() => void check(pending)}>{vi ? "Tra cứu trạng thái" : "정산 상태 조회"}</button>
    {resendable === false ? <p className={styles.error} role="alert">{message("SETTLEMENT_EVIDENCE_MISMATCH", vi)}</p> : null}
    {/* Offered only when the server has no trace of this key; asked again before sending. */}
    {resendable ? <button type="button" disabled={busy} style={secondaryButtonStyle} onClick={() => { setResendable(null); void check(pending, true); }}>{vi ? "Gửi lại cùng yêu cầu" : "같은 요청 다시 보내기"}</button> : null}
  </div>;
  if (!target) return alert;
  return <div className={styles.verificationForm}>
    {alert}
    <div className={styles.detailSummary}>
      <div className={styles.detailTop}><strong>{target.businessDate.slice(5).replace("-", "/")} · {supplierName}</strong><span className={styles.detailStatus}>{vi ? "Quyết toán cuối" : "최종 정산"}</span></div>
      <span className={styles.detailMeta}>{target.paymentTransactionId === null
        ? `${vi ? "Còn lại" : "남은 금액"} ${money(target.remainingAmount)}`
        : `${vi ? "Đã ghi thanh toán" : "기록된 지급"} #${target.paymentTransactionId} · ${vi ? "Còn lại" : "남은 금액"} ${money(target.remainingAmount)}`}</span>
    </div>
    <p className={styles.verificationNotice} role="note">{target.paymentTransactionId === null
      ? (vi ? "Ghi khoản thực trả và quyết toán phần thiếu dưới 10.000 ₫ không dùng tiền." : "실제 지급을 기록하고 10.000 ₫ 미만 차액은 현금 이동 없이 정산합니다.")
      : (vi ? "Không tạo thêm khoản chi. Chỉ quyết toán phần thiếu dưới 10.000 ₫." : "지급은 다시 기록하지 않고 10.000 ₫ 미만 차액만 현금 이동 없이 정산합니다.")}</p>
    <BarField label={`💰 ${vi ? "Thực trả theo bảng tính" : "시트의 실제 지급금액"}`} required compact>{({ id }) => <input id={id} inputMode="decimal" value={paid} disabled={busy} onChange={event => edit(setPaid)(event.target.value)} style={keepingInputStyle} />}</BarField>
    <BarField label={`🏦 ${vi ? "Tài khoản chi" : "지급 계정"}`} required compact>{({ id }) => <select id={id} value={accountId} disabled={busy} onChange={event => edit(setAccountId)(event.target.value)} style={keepingInputStyle}>
      <option value="">{vi ? "Chọn" : "선택"}</option>
      {accounts.map(account => <option key={account.id} value={account.id}>{account.display_name}</option>)}
    </select>}</BarField>
    <BarField label={vi ? "Căn cứ đã trả đủ" : "지급 완료 근거"} required compact>{({ id }) => <select id={id} value={basis} disabled={busy} onChange={event => edit(setBasis)(event.target.value as SettlementBasis | "")} style={keepingInputStyle}>
      <option value="">{vi ? "Chọn" : "선택"}</option>
      <option value="prepaid">{vi ? "Trả trước" : "선불결제"}</option>
      <option value="same_day_final">{vi ? "Trả hết trong ngày" : "당일 최종 결제"}</option>
    </select>}</BarField>
    <BarField label={vi ? "Vị trí trong bảng tính" : "시트 위치"} required compact>{({ id }) => <input id={id} value={sheetReference} maxLength={200} placeholder="12월!G385" disabled={busy} onChange={event => edit(setSheetReference)(event.target.value)} style={keepingInputStyle} />}</BarField>
    <BarField label={vi ? "Mã nguồn cố định" : "시트 원천 ID"} required compact error={sourceError ? message(sourceError, vi) : undefined}>{({ id, describedBy }) => <input id={id} value={sheetSourceKey} maxLength={240} aria-describedby={describedBy} aria-invalid={!!sourceError} autoComplete="off" spellCheck={false} placeholder={`sheet-entry:<file>:<tab>:${target.businessDate}:<stable-id>`} disabled={busy} onChange={event => edit(setSheetSourceKey)(event.target.value)} style={keepingInputStyle} />}</BarField>
    <details>
      <summary>{vi ? "Mã yêu cầu đối soát" : "검산용 요청 ID"}</summary>
      <BarField label="UUID" required compact help={!requestId ? message("INVALID_REQUEST_ID", vi) : undefined}>{({ id, describedBy }) => <input id={id} value={requestIdInput} aria-describedby={describedBy} aria-invalid={!requestId} autoComplete="off" spellCheck={false} disabled={busy} onChange={event => edit(setRequestIdInput)(event.target.value)} style={keepingInputStyle} />}</BarField>
    </details>
    {ready ? <Summary original={ready.originalAmount} paid={ready.paidAmount} difference={ready.difference} vi={vi} done={false} />
      : plan?.error ? <p className={styles.error} role="alert">{message(plan.error, vi)}</p> : null}
    <label style={{ fontSize: 13, lineHeight: 1.5 }}><input type="checkbox" checked={confirmed} disabled={busy || !request} onChange={event => setConfirmed(event.target.checked)} /> {vi ? "Đã xác nhận trong bảng tính: giao dịch này đã trả đủ, không còn nợ." : "시트에서 이 거래의 지급이 끝났고 남은 채무가 없음을 확인했습니다."}</label>
    <button type="button" disabled={busy || !request || !confirmed} style={{ ...primaryButtonStyle, width: "100%" }} onClick={() => { if (request && confirmed) void send({ ...request, paymentConfirmed: confirmed }); }}>{busy ? (vi ? "Đang ghi…" : "기록 중…") : (vi ? "Xác nhận quyết toán" : "최종 정산 확정")}</button>
  </div>;
}
