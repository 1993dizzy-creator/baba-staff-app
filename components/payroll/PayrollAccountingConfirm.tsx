"use client";

import { useRef, useState } from "react";
import PayrollModal from "./PayrollModal";
import { formatVnd } from "@/lib/payroll/payroll-page-money";
import {
  comparePayrollAccounting, confirmedPayrollAccounting, parsePayrollAccountingRequest, payrollAccountingStatusLabel, samePayrollAppExpected,
  supersededByAccountingDocument,
  PAYROLL_ACCOUNTING_AMOUNT_KEYS, PAYROLL_ACCOUNTING_ENDPOINT,
  type PayrollAccountingAmounts, type PayrollAccountingBasis, type PayrollAppExpectedAmounts,
} from "@/lib/payroll/accounting";
import type { PayrollOverviewEmployee } from "@/lib/payroll/overview";
import type { PayrollOverviewWrite } from "@/lib/payroll/review-work";
import styles from "./bulk-payroll-payment.module.css";

type AmountKey = keyof PayrollAccountingAmounts;
type Compared = { sourceHash: string; app: PayrollAppExpectedAmounts };
type Draft = { basis: PayrollAccountingBasis; ref: string; approval: string; reason: string; amounts: Record<AmountKey, string>;
  /** The APP values this draft was compared with. A later APP value blocks saving until it is looked at again. */
  compared: Compared; cleared: boolean };

const copy = {
  ko: {
    title: "회계 확정", description: "회계 명세서의 확정 금액을 직원별로 기록합니다. 급여 지급은 실행되지 않습니다.",
    source: "회계 원본 식별자", version: "원본 버전", fingerprint: "원본 지문(버전이 없을 때)", director: "법인장 보험비(확정)",
    selected: "선택 직원", empty: "회계 확정할 수 있는 미지급 직원이 없습니다.", close: "닫기", save: "선택 직원 회계 확정", loading: "처리 중…",
    basis: "확정 근거", statement: "회계 명세서", exception: "별도 지급 예외", ref: "명세서 행(이름·사번)", approval: "예외 승인 근거",
    employeeInsuranceAmount: "직원 보험", employerInsuranceAmount: "회사 보험", employeePitAmount: "직원 TNCN", companyPitAmount: "회사 TNCN", netAmount: "최종 실수령",
    reason: "차액 사유", app: "APP 예상", undetermined: "미확정", unregistered: "미등록", fill: "APP 예상값 넣기",
    residual: "공제 전 급여에서 확정 공제·가불을 뺀 금액과 실수령의 차이", entered: "회계 입력", result: "차이", match: "일치", missing: "미입력", malformed: "숫자만 입력", incomparable: "APP 미확정 · 비교 불가",
    pre: "공제 전 급여", advance: "가불", separate: "비교 항목과 별도", directorNote: "법인장 보험비는 월 단위 금액이며 직원별 비교에 포함되지 않습니다.",
    cleared: "명세서 기준으로 바꾸어 예외에서 입력한 금액과 승인 근거를 비웠습니다. 회계 명세서의 행과 금액을 직접 입력하세요.",
    stale: "비교한 뒤 APP 급여 값이 바뀌었습니다. 새 APP 예상과 회계 금액을 다시 확인하세요.", recompare: "새 값으로 다시 확인했습니다",
    blank: "회계 명세서의 금액을 직접 입력해 APP 예상과 비교합니다. 비워 두면 미입력이며, 0원으로 확정하려면 0을 입력하세요. 차액이 있으면 사유가 필요합니다.",
    outdated: "이 회계 원본은 이미 더 새로운 버전으로 확정되었습니다. 최신 버전으로 다시 확인해주세요.",
    supersede: (names: string) => `같은 원본의 다른 버전으로 확정된 직원은 저장하면 재확인이 필요한 상태로 바뀝니다: ${names}`,
    superseded: (count: number) => `이전 버전으로 확정된 ${count}명은 다시 확정해야 지급할 수 있습니다.`, documentChanged: "회계 원본이 새 버전으로 바뀜",
    invalid: "빈 금액, 원본 식별자·버전, 명세서 행 또는 승인 근거, 차액 사유를 확인해주세요.",
    revoke: "확정 해제", revokeReason: "해제 사유", done: "회계 확정을 저장했습니다.", revoked: "회계 확정을 해제했습니다.",
    changed: "급여 원천이나 지급 상태가 바뀌었습니다. 새로 불러온 금액을 다시 확인해주세요.",
    directorConflict: "이미 확정되었거나 지급이 시작된 이번 달 법인장 보험비와 다릅니다.",
    duplicate: "같은 명세서 행이 다른 직원에게 이미 연결되어 있습니다.",
    unknown: "처리 결과를 확인하지 못했습니다.", failed: "저장하지 못했습니다.",
    pending: "보낸 회계 확정의 저장 결과를 아직 모릅니다. 새로 입력하기 전에 먼저 결과를 확인하세요.", pendingShort: "저장 결과 확인 필요", check: "보낸 요청 결과 확인",
    checkNote: "처음 보낸 내용 그대로 확인하며 중복 저장되지 않습니다. 아직 저장되지 않았고 급여 값도 그대로면 그 내용으로 저장됩니다.", notSaved: "보낸 요청은 저장되지 않았습니다.",
    refReference: "참고 · APP 회계 명의", refNote: "명세서를 보고 실제 행을 직접 입력하세요.",
  },
  vi: {
    title: "Xác nhận kế toán", description: "Ghi nhận số tiền kế toán đã chốt cho từng nhân viên. Thao tác này không chi trả lương.",
    source: "Mã tài liệu kế toán", version: "Phiên bản tài liệu", fingerprint: "Dấu vân tay tài liệu (khi không có phiên bản)", director: "BH giám đốc (đã chốt)",
    selected: "Nhân viên đã chọn", empty: "Không có nhân viên chưa chi trả nào có thể xác nhận.", close: "Đóng", save: "Xác nhận nhân viên đã chọn", loading: "Đang xử lý…",
    basis: "Căn cứ", statement: "Bảng lương kế toán", exception: "Ngoại lệ chi riêng", ref: "Dòng trong bảng (tên·mã)", approval: "Căn cứ duyệt ngoại lệ",
    employeeInsuranceAmount: "BH nhân viên", employerInsuranceAmount: "BH công ty", employeePitAmount: "TNCN nhân viên", companyPitAmount: "TNCN công ty", netAmount: "Thực nhận cuối cùng",
    reason: "Lý do chênh lệch", app: "APP dự kiến", undetermined: "Chưa xác định", unregistered: "Chưa đăng ký", fill: "Điền số APP dự kiến",
    residual: "Chênh lệch giữa thực nhận và lương trước khấu trừ sau khi trừ các khoản đã chốt, tạm ứng", entered: "Kế toán nhập", result: "Chênh lệch", match: "Khớp", missing: "Chưa nhập", malformed: "Chỉ nhập chữ số", incomparable: "APP chưa xác định · không so sánh được",
    pre: "Lương trước khấu trừ", advance: "Tạm ứng", separate: "Không thuộc mục so sánh", directorNote: "BH giám đốc là số tiền theo tháng, không nằm trong so sánh từng nhân viên.",
    cleared: "Đã chuyển sang bảng lương kế toán nên số tiền và căn cứ duyệt nhập ở ngoại lệ đã được xóa. Hãy tự nhập dòng và số tiền trong bảng lương kế toán.",
    stale: "Số lương APP đã thay đổi sau khi so sánh. Hãy kiểm tra lại số APP dự kiến mới và số kế toán.", recompare: "Đã kiểm tra lại với số mới",
    blank: "Tự nhập số tiền trong bảng lương kế toán để so sánh với APP dự kiến. Ô trống là chưa nhập; muốn xác nhận 0₫, hãy nhập số 0. Có chênh lệch thì phải ghi lý do.",
    outdated: "Tài liệu này đã được xác nhận theo phiên bản mới hơn. Hãy kiểm tra lại theo phiên bản mới nhất.",
    supersede: (names: string) => `Khi lưu, nhân viên đã xác nhận theo phiên bản khác của cùng tài liệu sẽ cần xác nhận lại: ${names}`,
    superseded: (count: number) => `${count} người theo phiên bản cũ phải được xác nhận lại trước khi chi trả.`, documentChanged: "Tài liệu kế toán đã có phiên bản mới",
    invalid: "Kiểm tra ô trống, mã·phiên bản tài liệu, dòng trong bảng hoặc căn cứ duyệt và lý do chênh lệch.",
    revoke: "Bỏ xác nhận", revokeReason: "Lý do bỏ xác nhận", done: "Đã lưu xác nhận kế toán.", revoked: "Đã bỏ xác nhận kế toán.",
    changed: "Dữ liệu lương hoặc trạng thái chi trả đã thay đổi. Hãy kiểm tra lại số tiền vừa tải.",
    directorConflict: "Khác với BH giám đốc của tháng đã được xác nhận hoặc đã bắt đầu chi trả.",
    duplicate: "Dòng này trong bảng đã được gắn với nhân viên khác.",
    unknown: "Chưa xác nhận được kết quả xử lý.", failed: "Không thể lưu.",
    pending: "Chưa biết kết quả lưu của lần xác nhận kế toán đã gửi. Hãy kiểm tra kết quả trước khi nhập mới.", pendingShort: "Cần kiểm tra kết quả lưu", check: "Kiểm tra kết quả đã gửi",
    checkNote: "Kiểm tra bằng đúng nội dung đã gửi ban đầu nên không lưu trùng. Nếu chưa lưu và số lương vẫn như cũ, nội dung đó sẽ được lưu.", notSaved: "Yêu cầu đã gửi chưa được lưu.",
    refReference: "Tham khảo · Tên kế toán trong APP", refNote: "Hãy xem bảng lương kế toán và tự nhập đúng dòng.",
  },
};
const CHANGED = new Set(["PAYROLL_ACCOUNTING_SOURCE_CHANGED", "PAYROLL_ACCOUNTING_COMPARISON_CHANGED", "PAYROLL_ACCOUNTING_CALCULATION_REQUIRED", "PAYROLL_ACCOUNTING_NOT_CONFIRMED",
  "PAYROLL_EMPLOYEE_ALREADY_PAID", "PAYROLL_BATCH_COMPLETED", "PAYROLL_EMPLOYEE_NOT_IN_BATCH"]);
// The page is dropped when the month changes or the list is read again, so a request whose result is unknown is kept
// in this tab, exactly as it was sent, until the server answers for it.
const pendingKey = (scope: string) => `payroll-accounting:${scope}`;
function readPending(scope: string, month: string) {
  try {
    const body = sessionStorage.getItem(pendingKey(scope));
    return body && parsePayrollAccountingRequest(JSON.parse(body))?.month === month ? body : null;
  } catch { return null; }
}
function clearPending(scope: string, body: string) {
  try {
    // A late answer never drops a newer request.
    if (sessionStorage.getItem(pendingKey(scope)) === body) sessionStorage.removeItem(pendingKey(scope));
  } catch { /* Nothing was stored. */ }
}
// These answers come before the server has looked for the stored request, so they say nothing about it.
const UNSETTLED_STATUS = new Set([401, 403, 408, 429]);
const UNSETTLED_CODE = new Set(["INVALID_ACCOUNTING_CONFIRMATION", "PAYROLL_ACCOUNTING_UNAVAILABLE"]);
// Blank or malformed input stays invalid; it is never read as 0.
const asAmount = (value: string) => /^\d+$/.test(value.trim()) && Number.isSafeInteger(Number(value.trim())) ? Number(value.trim()) : null;
const signedVnd = (value: number) => `${value > 0 ? "+" : ""}${formatVnd(value)}`;
const NO_AMOUNTS: Draft["amounts"] = { employeeInsuranceAmount: "", employerInsuranceAmount: "", employeePitAmount: "", companyPitAmount: "", netAmount: "" };
const comparedNow = (employee: PayrollOverviewEmployee): Compared => ({ sourceHash: employee.accounting!.sourceHash!, app: employee.accounting!.app! });

export default function PayrollAccountingConfirm({ month, employees, lang, locked, storageScope, refresh, requestWrite }: {
  month: string; employees: readonly PayrollOverviewEmployee[]; lang: "ko" | "vi"; locked: boolean;
  storageScope: string; refresh: () => Promise<boolean>; requestWrite: PayrollOverviewWrite;
}) {
  const t = copy[lang];
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState({ id: "", version: "", fingerprint: "" });
  const [director, setDirector] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
  const [revoking, setRevoking] = useState<{ id: number; reason: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const [pending, setPending] = useState(() => readPending(storageScope, month));
  const inFlight = useRef(false);
  const sent = useRef<{ body: string; requestId: string } | null>(null);

  const unpaid = employees.filter(employee => employee.payment?.payment_status !== "paid" && employee.accounting);
  const eligible = unpaid.filter(employee => employee.calculationStatus === "calculable" && employee.accounting!.sourceHash && employee.accounting!.app);
  const confirmedCount = unpaid.filter(employee => confirmedPayrollAccounting(employee.accounting)).length;
  const knownDirector = unpaid.map(employee => confirmedPayrollAccounting(employee.accounting)?.directorInsuranceAmount).find(amount => amount !== undefined);
  const directorText = director ?? (knownDirector === undefined ? "" : String(knownDirector));
  const chosen = eligible.filter(employee => drafts[employee.userId]);
  const superseding = chosen.length ? supersededByAccountingDocument(unpaid, source, new Set(chosen.map(employee => employee.userId))) : [];
  const rows = chosen.map(employee => {
    const draft = drafts[employee.userId];
    const amounts = Object.fromEntries(PAYROLL_ACCOUNTING_AMOUNT_KEYS.map(key => [key, asAmount(draft.amounts[key])])) as Record<AmountKey, number | null>;
    const now = comparedNow(employee);
    const comparison = comparePayrollAccounting(now.app, amounts);
    const stale = draft.compared.sourceHash !== now.sourceHash || !samePayrollAppExpected(draft.compared.app, now.app);
    return { comparison, stale, input: { userId: employee.userId, sourceHash: draft.compared.sourceHash, comparedApp: draft.compared.app, basis: draft.basis,
      sourceRef: draft.basis === "statement" ? draft.ref : "", approvalReference: draft.basis === "exception" ? draft.approval : "",
      differenceReason: comparison.requiresReason ? draft.reason : "", ...amounts } };
  });
  const request = {
    month, sourceId: source.id, sourceVersion: source.version, sourceFingerprint: source.fingerprint,
    directorInsuranceAmount: asAmount(directorText), employees: rows.map(row => row.input),
  };
  const ready = !pending && rows.every(row => !row.stale && (!row.comparison.requiresReason || row.input.differenceReason.trim()))
    && parsePayrollAccountingRequest({ ...request, requestId: "00000000-0000-4000-8000-000000000000" }) !== null;

  const edit = (id: number, patch: Partial<Draft>) => setDrafts(current => ({ ...current, [id]: { ...current[id], ...patch } }));
  function toggle(employee: PayrollOverviewEmployee, selected: boolean) {
    setDrafts(current => {
      const next = { ...current };
      if (selected) next[employee.userId] = { basis: "statement", ref: "", approval: "", reason: "",
        amounts: NO_AMOUNTS, compared: comparedNow(employee), cleared: false };
      else delete next[employee.userId];
      return next;
    });
  }
  // Amounts entered under an exception may be APP copies, so neither they nor its approval carry over to a statement.
  const changeBasis = (id: number, basis: PayrollAccountingBasis) => edit(id, basis === "statement"
    ? { basis, ref: "", approval: "", amounts: NO_AMOUNTS, reason: "", cleared: true } : { basis, cleared: false });
  function settle(body: string) {
    clearPending(storageScope, body);
    setPending(null);
  }
  async function send(method: "POST" | "DELETE", body: string, success: string, checking = false) {
    if (inFlight.current || (locked && !checking)) return;
    inFlight.current = true;
    if (method === "POST") {
      try { sessionStorage.setItem(pendingKey(storageScope), body); } catch { /* The open dialog still holds the request. */ }
      setPending(body);
    }
    setBusy(true);
    setNotice(null);
    try {
      const response = await requestWrite(PAYROLL_ACCOUNTING_ENDPOINT, { method, headers: { "Content-Type": "application/json" }, body });
      const data = await response.json().catch(() => null);
      if (response.ok && data?.ok === true) {
        const superseded = Number(data.result?.supersededCount ?? 0);
        setNotice({ error: false, text: superseded > 0 ? `${success} ${t.superseded(superseded)}` : success });
        setRevoking(null);
        if (method === "POST") { settle(body); sent.current = null; setDrafts({}); }
      } else if (response.status < 500 && data?.ok === false) {
        const code = String(data.code);
        // A refused check only settles the request once the server has looked for its stored result.
        const settled = !checking || !(UNSETTLED_STATUS.has(response.status) || UNSETTLED_CODE.has(code));
        if (method === "POST" && settled) settle(body);
        setNotice({ error: true, text: !settled ? `${t.unknown} (${code})` : (checking ? `${t.notSaved} ` : "") + (CHANGED.has(code) ? t.changed : code === "PAYROLL_ACCOUNTING_DIRECTOR_CONFLICT" ? t.directorConflict
          : code === "PAYROLL_ACCOUNTING_SOURCE_REF_DUPLICATE" ? t.duplicate : code === "PAYROLL_ACCOUNTING_SOURCE_OUTDATED" ? t.outdated
          : code === "INVALID_ACCOUNTING_CONFIRMATION" || code === "PAYROLL_ACCOUNTING_REASON_REQUIRED" ? t.invalid : `${t.failed} (${code})`) });
      } else setNotice({ error: true, text: t.unknown });
    } catch {
      setNotice({ error: true, text: t.unknown });
    } finally {
      await refresh();
      inFlight.current = false;
      setBusy(false);
    }
  }
  function save() {
    if (!ready) return;
    const body = JSON.stringify(request);
    // The same content keeps its request ID, so a retry after a lost response is a replay.
    if (sent.current?.body !== body) sent.current = { body, requestId: crypto.randomUUID() };
    void send("POST", JSON.stringify({ ...request, requestId: sent.current.requestId }), t.done);
  }

  const field = (label: string, value: string, onChange: (value: string) => void, maxLength = 300) =>
    <label>{label}<input maxLength={maxLength} value={value} onChange={event => onChange(event.target.value)} /></label>;

  return <>
    <button type="button" className={styles.primary} disabled={locked && !pending} onClick={() => { setNotice(null); setOpen(true); }}>
      {t.title} {confirmedCount}/{unpaid.length}{pending && !busy ? ` · ${t.pendingShort}` : ""}</button>
    {open ? <PayrollModal title={`${t.title} · ${month}`} closeLabel={t.close} onClose={() => { if (!busy) setOpen(false); }}
      footer={<div className={styles.actions}>
        <button type="button" className={styles.primary} disabled={!ready || busy || locked} onClick={save}>{t.save} ({chosen.length})</button>
      </div>}>
      <div className={styles.content}>
        <p>{t.description}</p>
        <p>{t.blank}</p>
        {busy ? <p role="status">{t.loading}</p> : null}
        {notice ? <p role={notice.error ? "alert" : "status"}>{notice.text}</p> : null}
        {pending && !busy ? <div className={styles.warning}><p role="alert">{t.pending}</p><p><small>{t.checkNote}</small></p>
          <button type="button" onClick={() => void send("POST", pending, t.done, true)}>{t.check}</button></div> : null}
        <fieldset disabled={busy || locked || Boolean(pending)} className={styles.fields}>
          <div className={styles.grid}>
            {field(t.source, source.id, id => setSource({ ...source, id }))}
            {field(t.version, source.version, version => setSource({ ...source, version }))}
            {field(t.fingerprint, source.fingerprint, fingerprint => setSource({ ...source, fingerprint }))}
          </div>
          <div className={styles.separate}>
            <label>{t.director}<input inputMode="numeric" value={directorText} onChange={event => setDirector(event.target.value)} /></label>
            <small>{t.directorNote}</small>
          </div>
          {superseding.length ? <p role="note">{t.supersede(superseding.map(employee => employee.name).join(", "))}</p> : null}
          {!eligible.length ? <p>{t.empty}</p> : null}
          {eligible.map(employee => {
            const { app, status, confirmation, recheckReason } = employee.accounting!;
            const draft = drafts[employee.userId];
            const row = rows.find(item => item.input.userId === employee.userId);
            const show = (amount: number | null, key?: AmountKey) => amount !== null ? formatVnd(amount)
              : key === "employeeInsuranceAmount" || key === "employerInsuranceAmount" ? t.unregistered : t.undetermined;
            return <section key={employee.userId} className={styles.row} aria-label={employee.name}>
              <label className={styles.check}><input type="checkbox" checked={Boolean(draft)} onChange={event => toggle(employee, event.target.checked)} />
                {employee.name} · {payrollAccountingStatusLabel(status, lang)}{recheckReason === "document" ? ` (${t.documentChanged})` : ""}
                {status === "confirmed" && confirmation ? ` ${formatVnd(confirmation.netAmount)}` : ` · ${t.app} ${show(app!.netAmount)}`}</label>
              {draft && row ? <>
                <div className={styles.grid}>
                  <label>{t.basis}<select value={draft.basis} onChange={event => changeBasis(employee.userId, event.target.value === "exception" ? "exception" : "statement")}>
                    <option value="statement">{t.statement}</option><option value="exception">{t.exception}</option></select></label>
                  {draft.basis === "statement" ? <div className={styles.compareCell}>{field(t.ref, draft.ref, ref => edit(employee.userId, { ref }), 200)}
                    <small>{employee.tax.accountingName ? `${t.refReference}: ${employee.tax.accountingName}. ` : ""}{t.refNote}</small></div>
                    : field(t.approval, draft.approval, approval => edit(employee.userId, { approval }), 500)}
                  {draft.basis === "exception" ? <button type="button" onClick={() => edit(employee.userId, { amounts: Object.fromEntries(PAYROLL_ACCOUNTING_AMOUNT_KEYS.map(key =>
                    [key, app![key] === null ? "" : String(app![key])])) as Draft["amounts"] })}>{t.fill}</button> : null}
                </div>
                {draft.cleared ? <p>{t.cleared}</p> : null}
                {row.stale ? <div className={styles.warning}><p role="alert">{t.stale}</p>
                  <button type="button" onClick={() => edit(employee.userId, { compared: comparedNow(employee), reason: "" })}>{t.recompare}</button></div> : null}
                <p className={styles.separate}><small>{t.separate}</small> {t.pre} <b>{formatVnd(app!.preInsurancePayoutAmount)}</b> · {t.advance} <b>{formatVnd(app!.advanceAmount)}</b></p>
                <div className={styles.compare}>{row.comparison.items.map(({ key, expected, state, difference }) => {
                  const resultId = `payroll-accounting-${employee.userId}-${key}`;
                  return <div key={key} className={styles.compareRow} data-state={state} data-amount={key}>
                    <strong className={styles.compareName}>{t[key]}</strong>
                    <div className={styles.compareCell}><small>{t.app}</small><span>{show(expected, key)}</span></div>
                    <label><small>{t.entered}</small><input inputMode="numeric" aria-label={`${t[key]} ${t.entered}`} aria-describedby={resultId} value={draft.amounts[key]}
                      onChange={event => edit(employee.userId, { amounts: { ...draft.amounts, [key]: event.target.value } })} /></label>
                    <div className={styles.compareResult} id={resultId}><small>{t.result}</small><span>{state === "difference" ? signedVnd(difference!)
                      : state === "match" ? t.match : state === "undetermined" ? t.incomparable : draft.amounts[key].trim() ? t.malformed : t.missing}</span></div>
                  </div>;
                })}</div>
                {row.comparison.residual ? <p className={styles.warning}>{t.residual} <b>{signedVnd(row.comparison.residual)}</b></p> : null}
                {row.comparison.requiresReason ? field(t.reason, draft.reason, reason => edit(employee.userId, { reason }), 500) : null}
              </> : status === "confirmed" && confirmation ? revoking?.id === confirmation.id ? <div className={styles.grid}>
                {field(t.revokeReason, revoking.reason, reason => setRevoking({ id: confirmation.id, reason }), 500)}
                <button type="button" disabled={!revoking.reason.trim()} onClick={() => void send("DELETE",
                  JSON.stringify({ month, confirmationId: confirmation.id, reason: revoking.reason }), t.revoked)}>{t.revoke}</button>
              </div> : <div className={styles.actions}><button type="button" onClick={() => setRevoking({ id: confirmation.id, reason: "" })}>{t.revoke}</button></div> : null}
            </section>;
          })}
          {!ready && !pending && chosen.length > 0 ? <p>{t.invalid}</p> : null}
        </fieldset>
      </div>
    </PayrollModal> : null}
  </>;
}
