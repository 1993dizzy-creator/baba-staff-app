"use client";
import { useEffect, useState } from "react";
import { secondaryButtonStyle } from "@/components/bar/keeping/KeepingUi";
import {
  pendingPayablePayment, reconcileFixedPayablePayment, requiresPayablePaymentReconciliation, sendPayablePayment, subscribePayablePayment,
  type PendingPayablePayment,
} from "@/lib/ledger/payable-payment-client";
import { payablePaymentErrorMessage } from "@/lib/ledger/payable-payment-messages";

export function PayablePaymentRefreshButton({ vi }: { vi: boolean }) {
  return <button type="button" onClick={() => window.location.reload()} style={secondaryButtonStyle}>{vi ? "Tải lại trang" : "화면 새로고침"}</button>;
}

export default function PayablePaymentRecovery({ partyId, vi, accounts, onConfirmed }: {
  partyId: number; vi: boolean; accounts: { id: number; display_name: string }[]; onConfirmed: (requirePayables?: boolean) => Promise<void>;
}) {
  const [pending, setPending] = useState<PendingPayablePayment | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState<{ pending: PendingPayablePayment; result: "unconfirmed" | "rejected" } | null>(null);
  useEffect(() => {
    const refresh = () => {
      try { setPending(pendingPayablePayment(partyId)); } catch { setPending(null); setError("PAYMENT_STORAGE_FAILED"); }
    };
    refresh();
    return subscribePayablePayment(refresh);
  }, [partyId]);
  if (!pending) return null;
  const needsReconciliation = requiresPayablePaymentReconciliation(pending);
  const statusForPending = status?.pending === pending ? status.result : null;

  async function checkStatus() {
    if (!pending || busy || !needsReconciliation) return;
    setBusy(true); setError(""); setStatus(null);
    try {
      const result = await reconcileFixedPayablePayment(pending, () => onConfirmed(true));
      if (result !== "completed") setStatus({ pending, result });
    } catch (cause) { setError((cause as Error).message || "PAYMENT_STATUS_UNAVAILABLE"); } finally { setBusy(false); }
  }

  async function retry() {
    if (!pending || busy || needsReconciliation) return;
    setBusy(true); setError("");
    try {
      await sendPayablePayment(pending.body, onConfirmed, { requestId: pending.requestId, recover: true });
    } catch (cause) { setError((cause as Error).message || "PAYMENT_FAILED"); } finally { setBusy(false); }
  }
  return <aside role="status" style={{ padding: 12, border: secondaryButtonStyle.border, borderRadius: 12, overflowWrap: "anywhere" }}>
    <p>{vi ? "Có yêu cầu thanh toán cần xác nhận. Hãy kiểm tra yêu cầu cũ trước khi ghi khoản mới." : "결과 확인이 필요한 지급 요청이 있습니다. 새 지급 전에 기존 요청의 결과를 확인해 주세요."}</p>
    <p>{new Intl.NumberFormat("vi-VN").format(pending.body.amount)}₫ · {pending.body.occurredAt.slice(0, 10)} · {accounts.find(account => account.id === pending.body.fundAccountId)?.display_name || (vi ? "Tài khoản đã chọn" : "선택한 계좌")}</p>
    {needsReconciliation ? <>
      <p>UUID {pending.requestId} · #{pending.body.partyId} · #{pending.body.fundAccountId} · {pending.body.occurredAt}</p>
      {pending.body.memo ? <p style={{ whiteSpace: "pre-wrap" }}>{pending.body.memo}</p> : null}
      <ul>{pending.body.allocations.map(({ payableId, allocatedAmount }) =>
        <li key={payableId}>#{payableId} · {new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 3 }).format(allocatedAmount)}₫</li>
      )}</ul>
      {statusForPending ? <p>{statusForPending === "rejected"
        ? (vi ? "Yêu cầu này đã bị từ chối. Yêu cầu gốc được giữ nguyên để đối soát." : "거절 결과가 저장된 요청입니다. 대조를 위해 원래 요청을 보존했습니다.")
        : (vi ? "Chưa xác minh được kết quả. Yêu cầu gốc vẫn được giữ nguyên." : "반영 여부가 확인되지 않아 원래 요청을 보존했습니다.")}</p> : null}
      <button type="button" disabled={busy} onClick={() => void checkStatus()} style={secondaryButtonStyle}>{busy
        ? (vi ? "Đang tra cứu…" : "조회 중…")
        : (vi ? "Tra cứu trạng thái thanh toán" : "지급 상태 조회")}</button>
    </> : <button type="button" disabled={busy} onClick={() => void retry()} style={secondaryButtonStyle}>{busy
      ? (vi ? "Đang kiểm tra…" : "확인 중…")
      : (vi ? "Kiểm tra yêu cầu cũ" : "기존 요청 결과 확인")}</button>}
    {error ? <p role="alert">{payablePaymentErrorMessage(error, vi)}</p> : null}
    {error === "IDEMPOTENCY_KEY_REQUIRED" ? <PayablePaymentRefreshButton vi={vi} /> : null}
  </aside>;
}
