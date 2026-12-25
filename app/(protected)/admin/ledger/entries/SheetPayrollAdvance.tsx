"use client";

import { useEffect, useState } from "react";
import { BarField, keepingInputStyle, primaryButtonStyle, secondaryButtonStyle } from "@/components/bar/keeping/KeepingUi";
import { getBusinessDate, payablePaymentOccurredAt } from "@/lib/common/business-time";
import { normalizePayableRequestId } from "@/lib/ledger/payable-payment-client";
import { payablePaymentErrorMessage } from "@/lib/ledger/payable-payment-messages";
import { sheetAdvanceDateError, type SheetAdvanceCandidate, type SheetAdvanceRecord, type SheetPayrollAdvanceBody } from "@/lib/ledger/sheet-payroll-advance";
import {
  checkSheetAdvance, pendingSheetAdvance, resendSheetAdvance, SheetAdvanceError, sendSheetAdvance,
} from "@/lib/ledger/sheet-payroll-advance-client";
import styles from "./entries.module.css";

const money = (amount: number) => `${new Intl.NumberFormat("vi-VN").format(amount)} ₫`;
const messages: Record<string, [string, string]> = {
  CONFIRMATION_REQUIRED: ["지급 완료 확인이 필요합니다.", "Cần xác nhận đã chi."],
  SHEET_SOURCE_UNCLEAR: ["시트 원천을 확정할 수 없어 보류합니다. 행 번호가 아닌 고정 원천 ID와 월이 드러나는 셀 위치(예: 12월!G394)를 입력하세요.", "Chưa xác định được nguồn. Nhập mã nguồn cố định (không dùng số dòng) và vị trí ô (ví dụ 12월!G394)."],
  SHEET_SOURCE_MISMATCH: ["시트 원천의 날짜 또는 월 탭이 지급 영업일과 다릅니다.", "Ngày hoặc tab tháng của nguồn khác với ngày chi."],
  SHEET_SOURCE_USED: ["이미 다른 기록에 사용된 시트 원천입니다. 별도 확인이 필요합니다.", "Nguồn trong bảng tính này đã được dùng. Cần kiểm tra riêng."],
  PAYROLL_MONTH_MISMATCH: ["귀속월이 지급 영업일의 월과 다릅니다.", "Tháng lương khác với tháng của ngày chi."],
  BUSINESS_DATE_MISMATCH: ["아직 오지 않은 영업일입니다.", "Ngày kinh doanh này chưa đến."],
  MONTH_CLOSED: ["마감된 월이라 등록할 수 없습니다.", "Tháng này đã chốt sổ."],
  PAYROLL_LOCKED: ["이미 급여가 지급된 직원·월입니다.", "Nhân viên này đã được trả lương tháng này."],
  PAYROLL_CONFIRMED: ["급여 회계확정이 끝난 직원·월이라 보류합니다. 관리자 확인이 필요합니다.", "Lương tháng này đã được kế toán xác nhận. Cần quản trị viên kiểm tra."],
  EMPLOYEE_NOT_FOUND: ["재직 중인 직원이 아닙니다.", "Không tìm thấy nhân viên đang làm việc."],
  EMPLOYEE_NOT_PAYROLL_ELIGIBLE: ["급여 대상 직원이 아닙니다.", "Nhân viên này không thuộc diện tính lương."],
  EMPLOYEE_MISMATCH: ["시트의 이름이 선택한 직원과 다릅니다.", "Tên trong bảng tính khác với nhân viên đã chọn."],
  EMPLOYEE_AMBIGUOUS: ["같은 이름의 재직 직원이 있습니다. 시트에서 전체 이름을 확인해 입력하세요.", "Có nhân viên trùng tên. Hãy nhập họ tên đầy đủ."],
  INVALID_ACCOUNTS: ["사용할 수 없는 출금 계정입니다.", "Tài khoản chi không hợp lệ."],
  POSSIBLE_DUPLICATE: ["같은 직원·월·금액의 가불이 이미 있습니다. 같은 지급이면 등록하지 마세요.", "Đã có khoản ứng cùng nhân viên, tháng và số tiền. Nếu là một lần chi, đừng ghi thêm."],
  PARTIAL_RECORD_FOUND: ["장부와 급여조정 중 한쪽만 있거나 서로 다른 가불이 있어 보류합니다. 관리자 확인이 필요합니다.", "Có khoản ứng chỉ ghi một phía hoặc không khớp. Cần quản trị viên kiểm tra."],
  CANCELLED_ADVANCE_FOUND: ["같은 금액의 취소된 가불이 있어 보류합니다. 관리자 확인이 필요합니다.", "Có khoản ứng cùng số tiền đã hủy. Cần quản trị viên kiểm tra."],
  ADVANCE_CANCELLED: ["이 요청의 가불은 등록 후 취소되었습니다. 다시 등록하지 않습니다.", "Khoản ứng của yêu cầu này đã bị hủy. Không ghi lại."],
  EVIDENCE_MISMATCH: ["이 요청의 기록이 실제 장부와 일치하지 않습니다. 다시 보내지 말고 관리자에게 확인하세요.", "Bản ghi của yêu cầu không khớp với sổ. Không gửi lại, hãy liên hệ quản trị viên."],
  REQUEST_CONFLICT: ["이 요청 ID는 다른 내용에 사용되었습니다.", "Mã yêu cầu này đã dùng cho nội dung khác."],
  SHEET_ADVANCE_INCOMPLETE: ["등록 번호를 확인하지 못했습니다. 다시 등록하지 말고 상태를 조회하세요.", "Chưa nhận được số bút toán. Không ghi lại, hãy tra cứu trạng thái."],
  SHEET_ADVANCE_PENDING: ["결과를 확인하지 못한 시트 원천 가불이 있습니다. 먼저 상태를 조회하세요.", "Có khoản ứng theo nguồn chưa rõ kết quả. Hãy tra cứu trước."],
  SHEET_ADVANCE_NOT_AVAILABLE: ["시트 원천 가불 등록이 아직 적용되지 않았습니다. 기록된 내용은 없습니다.", "Chức năng này chưa được áp dụng. Chưa có gì được ghi."],
};
export const sheetAdvanceKnows = (code: string) => code in messages;
export const sheetAdvanceMessage = (code: string, vi: boolean) => messages[code]?.[vi ? 1 : 0] ?? payablePaymentErrorMessage(code, vi);

// F-9-C: the 👥 advance form plus the evidence that it is one exact entry of the ledger sheet.
export default function SheetPayrollAdvance({ draft, vi, disabled, onActive, onBusy, onRecorded }: {
  draft: { userId: number | null; employee: string; amount: number | null; accountId: number | null; date: string; time: string; memo: string } | null;
  vi: boolean; disabled: boolean;
  onActive: (active: boolean) => void; onBusy: (busy: boolean) => void; onRecorded: (record: SheetAdvanceRecord) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [sheetReference, setSheetReference] = useState("");
  const [sheetSourceKey, setSheetSourceKey] = useState("");
  const [requestIdInput, setRequestIdInput] = useState(() => crypto.randomUUID() as string);
  const [candidates, setCandidates] = useState<{ of: string; rows: SheetAdvanceCandidate[]; separate: boolean } | null>(null);
  const [confirmedFor, setConfirmedFor] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pending, setPending] = useState<SheetPayrollAdvanceBody | null>(null);
  const [resendable, setResendable] = useState<boolean | null>(null);
  const readPending = () => { try { setPending(pendingSheetAdvance()); } catch { setError("PAYMENT_SESSION_REQUIRED"); } };
  useEffect(readPending, []);
  const active = open || pending !== null;
  useEffect(() => { onActive(active); }, [active, onActive]);

  const occurredAt = draft ? payablePaymentOccurredAt(draft.date, draft.time) : null;
  const businessDate = occurredAt ? getBusinessDate(new Date(occurredAt)) : "";
  const requestId = normalizePayableRequestId(requestIdInput);
  const facts = draft?.userId && draft.amount && draft.accountId && occurredAt && name.trim() && sheetReference.trim() && sheetSourceKey.trim() && requestId ? {
    requestId, userId: draft.userId, employeeName: name.trim(), amount: draft.amount, occurredAt, fromAccountId: draft.accountId,
    payrollMonth: `${businessDate.slice(0, 7)}-01`, sheetReference: sheetReference.trim(), sheetSourceKey: sheetSourceKey.trim(), memo: draft.memo.trim() || null,
  } : null;
  // What was found and confirmed holds only for exactly these facts.
  const factsKey = JSON.stringify(facts);
  const found = candidates?.of === factsKey ? candidates : null;
  const separateIds = found?.separate ? found.rows.flatMap(row => row.transactionId ?? []) : [];
  const sourceError = facts ? sheetAdvanceDateError(facts) : null;
  const ready = facts && !sourceError && (!found || found.separate) ? facts : null;
  const confirmation = JSON.stringify([factsKey, separateIds]);
  const confirmed = confirmedFor === confirmation;

  async function run(work: () => Promise<void>) {
    if (busy || disabled) return;
    setBusy(true); onBusy(true); setError("");
    try { await work(); } catch (cause) {
      const code = (cause as Error).message || "SHEET_ADVANCE_FAILED";
      setError(code); setConfirmedFor("");
      if (code === "POSSIBLE_DUPLICATE" && cause instanceof SheetAdvanceError) setCandidates({ of: factsKey, rows: cause.candidates, separate: false });
    } finally { setBusy(false); onBusy(false); readPending(); }
  }
  const check = (body: SheetPayrollAdvanceBody, resend = false) => run(async () => {
    const result = await (resend ? resendSheetAdvance : checkSheetAdvance)(body, onRecorded);
    if (result.status === "cancelled") throw new Error("ADVANCE_CANCELLED");
    if (result.status === "unconfirmed") setResendable(result.resendable === true);
  });

  const alert = error ? <p className={styles.error} role="alert">{sheetAdvanceMessage(error, vi)}</p> : null;
  if (pending) return <section className={styles.manualFull} data-testid="sheet-advance-pending">
    {alert}
    <p className={styles.manualNotice} role="status">{vi ? "Chưa rõ kết quả của khoản ứng này. Hãy tra cứu trước." : "결과를 확인하지 못한 가불 요청입니다. 먼저 상태를 조회하세요."}
      <br /><span style={{ overflowWrap: "anywhere" }}>#{pending.userId} {pending.employeeName} · {money(pending.amount)} · {pending.sheetReference} · UUID {pending.requestId}</span></p>
    <button type="button" disabled={busy} style={{ ...primaryButtonStyle, width: "100%" }} onClick={() => void check(pending)}>{vi ? "Tra cứu trạng thái" : "가불 상태 조회"}</button>
    {resendable === false ? <p className={styles.error} role="alert">{sheetAdvanceMessage("EVIDENCE_MISMATCH", vi)}</p> : null}
    {/* Offered only when the server has no trace of this key; asked again before sending. */}
    {resendable ? <button type="button" disabled={busy} style={{ ...secondaryButtonStyle, width: "100%", marginTop: 8 }} onClick={() => { setResendable(null); void check(pending, true); }}>{vi ? "Gửi lại cùng yêu cầu" : "같은 요청 다시 보내기"}</button> : null}
  </section>;
  if (!draft) return alert;
  const field = (label: string, value: string, set: (value: string) => void, placeholder: string, maxLength: number, fieldError?: string) =>
    <BarField label={label} required compact error={fieldError}>{({ id, describedBy }) => <input id={id} value={value} maxLength={maxLength} placeholder={placeholder} disabled={busy}
      aria-describedby={describedBy} aria-invalid={!!fieldError} autoComplete="off" spellCheck={false} onChange={event => { set(event.target.value); setError(""); }} style={keepingInputStyle} />}</BarField>;
  return <section className={styles.manualFull} data-testid="sheet-advance">
    <button type="button" aria-expanded={open} disabled={busy || disabled} style={{ ...secondaryButtonStyle, width: "100%" }} onClick={() => { setOpen(!open); setError(""); }}>
      {open ? (vi ? "Quay lại nhập thông thường" : "일반 가불 입력으로 돌아가기") : (vi ? "🔗 Ghi theo nguồn bảng tính" : "🔗 장부 시트 원천으로 등록")}</button>
    {open ? <div style={{ display: "grid", gap: 10, marginTop: 10 }}>
      <p className={styles.manualNotice}>{vi ? "Chỉ dùng cho khoản đã chi có trong bảng tính sổ nhưng thiếu trong APP. Để trống giờ nếu không rõ (ghi 12:00:00)."
        : "장부 시트에는 지급이 있지만 APP에 없는 가불만 등록하세요. 시각을 모르면 비워 두면 12:00:00으로 기록됩니다."}</p>
      {field(vi ? "Tên ghi trong bảng tính" : "시트에 적힌 직원 이름", name, setName, "NGUYEN VAN A", 200)}
      {field(vi ? "Vị trí trong bảng tính" : "시트 위치", sheetReference, setSheetReference, "12월!G394", 200)}
      {field(vi ? "Mã nguồn cố định" : "시트 원천 ID", sheetSourceKey, setSheetSourceKey, `sheet-entry:<file>:<tab>:${businessDate || "YYYY-MM-DD"}:<stable-id>`, 240, sourceError ? sheetAdvanceMessage(sourceError, vi) : undefined)}
      <details>
        <summary>{vi ? "Mã yêu cầu đối soát" : "검산용 요청 ID"}</summary>
        <BarField label="UUID" required compact help={!requestId ? sheetAdvanceMessage("INVALID_REQUEST_ID", vi) : undefined}>{({ id, describedBy }) => <input id={id} value={requestIdInput} aria-describedby={describedBy} aria-invalid={!requestId} autoComplete="off" spellCheck={false} disabled={busy} onChange={event => setRequestIdInput(event.target.value)} style={keepingInputStyle} />}</BarField>
      </details>
      {facts ? <p className={styles.manualNotice} data-testid="sheet-advance-review">#{facts.userId} {draft.employee} · <b>{money(facts.amount)}</b>
        <br />{vi ? "Ngày kinh doanh" : "영업일"} {businessDate} · {vi ? "Trừ lương tháng" : "공제 월"} {facts.payrollMonth.slice(0, 7)}</p> : null}
      {alert}
      {found ? <label style={{ fontSize: 13, lineHeight: 1.5 }}><input type="checkbox" checked={found.separate} disabled={busy} onChange={event => { setCandidates({ ...found, separate: event.target.checked }); setError(""); }} />{" "}
        {vi ? "Đã đối chiếu: khoản này khác với" : "대조 결과 기존 가불과 다른 지급입니다:"} {found.rows.map(row => `#${row.transactionId}`).join(", ")}</label> : null}
      <label style={{ fontSize: 13, lineHeight: 1.5 }}><input type="checkbox" checked={confirmed} disabled={busy || !ready} onChange={event => setConfirmedFor(event.target.checked ? confirmation : "")} />{" "}
        {vi ? "Đã xác nhận trong bảng tính: khoản ứng này đã chi cho nhân viên này." : "시트에서 이 직원에게 이 가불이 실제 지급된 것을 확인했습니다."}</label>
      <button type="button" disabled={busy || disabled || !ready || !confirmed} style={{ ...primaryButtonStyle, width: "100%" }}
        onClick={() => { if (ready && confirmed) void run(() => sendSheetAdvance({ ...ready, separateTransactionIds: separateIds, paymentConfirmed: confirmed }, onRecorded)); }}>
        {busy ? (vi ? "Đang ghi…" : "기록 중…") : (vi ? "Ghi khoản ứng theo nguồn" : "시트 원천 가불 등록")}</button>
    </div> : alert}
  </section>;
}

// The ordinary form: names the sheet advances that may be this payment.
export function SeparateAdvanceCheck({ ids, checked, disabled, vi, onChange }: { ids: number[]; checked: boolean; disabled: boolean; vi: boolean; onChange: (checked: boolean) => void }) {
  return <label className={styles.manualFull} data-testid="advance-separate" style={{ fontSize: 13, lineHeight: 1.5 }}><input type="checkbox" checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />{" "}
    {vi ? "Đã đối chiếu: khoản này khác với" : "대조 결과 기존 가불과 다른 지급입니다:"} {ids.map(id => `#${id}`).join(", ")}</label>;
}
