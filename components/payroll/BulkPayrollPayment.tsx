"use client";

import { useEffect, useRef, useState } from "react";
import PayrollModal from "./PayrollModal";
import { formatVnd } from "@/lib/payroll/payroll-page-money";
import {
  BULK_PAYMENT_ENDPOINT, parseBulkPaymentRequest, paymentGroupKey, summarizeBulkPayments, validBulkPaymentId,
  type BulkEmployeePayment, type BulkPaymentRequest,
} from "@/lib/payroll/bulk-payment";
import { confirmedPayrollAccounting, getPayrollPayableNet } from "@/lib/payroll/accounting";
import type { PayrollOverviewEmployee } from "@/lib/payroll/overview";
import type { PayrollOverviewWrite } from "@/lib/payroll/review-work";
import styles from "./bulk-payroll-payment.module.css";

type Draft = {
  basis: "app" | "statement"; actual: string | null; reason: string; date: string; account: number;
  splits: { key: number; date: string; account: number; amount: string }[];
};
type Account = { id: number; display_name: string };
type Residual = { amount: string; reason: string };
const emptyDraft: Draft = { basis: "app", actual: null, reason: "", date: "", account: 0, splits: [] };
const initialDate = () => new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit",
}).format(new Date());
const baseLabel = (employee: PayrollOverviewEmployee, t: { calculated: string; confirmed: string }) => confirmedPayrollAccounting(employee.accounting) ? t.confirmed : t.calculated;
const initialDraft = (employee: PayrollOverviewEmployee): Draft => ({ ...emptyDraft,
  basis: confirmedPayrollAccounting(employee.accounting)?.basis === "statement" ? "statement" : "app" });
const asAmount = (value: string) => value.trim() === "" ? 0 : Number(value);

const copy = {
  ko: {
    title: "급여 일괄 지급 기록", description: "이미 지급한 급여를 기록합니다. 은행 송금은 실행되지 않습니다.",
    selectAll: "지급 가능 직원 전체 선택", clear: "선택 해제", selected: "선택 직원", empty: "지급 가능한 미지급 직원이 없습니다.",
    close: "닫기", commonDate: "공통 지급일", commonAccount: "공통 지급계좌", useCommon: "공통 적용",
    chooseAccount: "계좌 선택", app: "별도 지급 · APP 기준", statement: "회계 명세서 · 실지급액 기준",
    basis: "지급액 기준", calculated: "APP 계산액", confirmed: "회계 확정액", actual: "실제 지급액", difference: "차액",
    commonReason: "공통 차액 사유", reason: "직원별 차액 사유", date: "지급일", account: "지급계좌",
    split: "여러 날짜·계좌로 전액 지급", transfer: "지급 건", add: "지급 건 추가", remove: "제거",
    totals: "이번 기록의 계좌별 출금", residual: "반올림 잔차", residualReason: "잔차 근거", withdrawal: "출금액",
    actualTotal: "직원별 실제 지급 합계", withdrawalTotal: "실제 출금 합계", review: "최종 확인", edit: "입력 수정", save: "확인한 지급 기록 저장",
    fullPayment: "저장하면 선택한 직원 모두의 급여가 지급완료로 기록됩니다. 잔여 미지급액을 남기는 부분 지급은 지원하지 않습니다.",
    noAccounts: "지급계좌를 불러올 수 없습니다.", invalid: "선택 직원의 전액 지급 내역과 차액 사유를 확인해주세요.",
    stale: "급여 계산 또는 지급 상태가 바뀌었습니다. 목록을 새로 불러와 확인해주세요.",
    closed: "마감된 장부월에 해당하는 지급일이 있습니다.", residualExists: "해당 날짜·계좌에 이미 기록된 잔차가 있습니다.",
    failed: "급여 지급 기록을 저장하지 못했습니다.", done: "일괄 지급 기록을 저장했습니다.",
    reload: "급여 목록 다시 불러오기", unknown: "저장 결과가 아직 확인되지 않았습니다.", check: "요청 결과 다시 조회",
    retry: "동일 요청 다시 보내기", reset: "미확인 요청 닫기", loading: "처리 중…",
  },
  vi: {
    title: "Ghi nhận chi lương hàng loạt", description: "Ghi nhận các khoản lương đã chi. Hệ thống không chuyển tiền ngân hàng.",
    selectAll: "Chọn tất cả nhân viên đủ điều kiện", clear: "Bỏ chọn", selected: "Nhân viên đã chọn", empty: "Không có nhân viên chưa chi đủ điều kiện.",
    close: "Đóng", commonDate: "Ngày chi chung", commonAccount: "Tài khoản chi chung", useCommon: "Dùng giá trị chung",
    chooseAccount: "Chọn tài khoản", app: "Chi riêng · theo APP", statement: "Theo bảng kế toán · số thực chi",
    basis: "Căn cứ số tiền", calculated: "APP tính", confirmed: "Kế toán đã chốt", actual: "Thực chi", difference: "Chênh lệch",
    commonReason: "Lý do chênh lệch chung", reason: "Lý do riêng của nhân viên", date: "Ngày chi", account: "Tài khoản chi",
    split: "Chi đủ qua nhiều ngày hoặc tài khoản", transfer: "Khoản chi", add: "Thêm khoản chi", remove: "Xóa",
    totals: "Tổng chi lần này theo tài khoản", residual: "Chênh lệch làm tròn", residualReason: "Căn cứ chênh lệch làm tròn", withdrawal: "Số tiền rút",
    actualTotal: "Tổng thực chi cho nhân viên", withdrawalTotal: "Tổng tiền rút thực tế", review: "Kiểm tra lần cuối", edit: "Sửa thông tin", save: "Lưu bản ghi đã kiểm tra",
    fullPayment: "Khi lưu, tất cả nhân viên đã chọn sẽ được ghi nhận là đã chi trả đủ. Không hỗ trợ chi trả một phần còn số dư chưa trả.",
    noAccounts: "Không thể tải tài khoản chi.", invalid: "Kiểm tra các khoản chi đủ và lý do chênh lệch của nhân viên đã chọn.",
    stale: "Kết quả tính hoặc trạng thái chi đã thay đổi. Hãy tải lại danh sách.",
    closed: "Có ngày chi thuộc tháng sổ cái đã khóa.", residualExists: "Ngày và tài khoản này đã có chênh lệch làm tròn.",
    failed: "Không thể lưu bản ghi chi lương.", done: "Đã lưu bản ghi chi lương hàng loạt.",
    reload: "Tải lại danh sách lương", unknown: "Chưa xác nhận được kết quả lưu.", check: "Kiểm tra lại kết quả",
    retry: "Gửi lại đúng yêu cầu", reset: "Đóng yêu cầu chưa xác nhận", loading: "Đang xử lý…",
  },
};

export default function BulkPayrollPayment({ month, employees, lang, locked, storageScope, refresh, requestWrite }: {
  month: string; employees: readonly PayrollOverviewEmployee[]; lang: "ko" | "vi"; locked: boolean;
  storageScope: string; refresh: () => Promise<boolean>; requestWrite: PayrollOverviewWrite;
}) {
  const t = copy[lang];
  const [available, setAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [date, setDate] = useState(initialDate);
  const [account, setAccount] = useState(0);
  const [commonReason, setCommonReason] = useState("");
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
  const [residuals, setResiduals] = useState<Record<string, Residual>>({});
  const [review, setReview] = useState<BulkPaymentRequest | null>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<"unknown" | "notFound" | "saved" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const splitKey = useRef(0);
  const memoryKey = `payroll-bulk:${storageScope}`;
  const eligible = employees.filter(employee => employee.bulkPaymentEligible && employee.calculationHash);
  const chosen = eligible.filter(employee => drafts[employee.userId]);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(BULK_PAYMENT_ENDPOINT, { cache: "no-store", signal: controller.signal }).then(async response => {
      const data = await response.json();
      if (!controller.signal.aborted) setAvailable(response.ok && data.available === true);
    }).catch(() => {});
    try {
      const stored = sessionStorage.getItem(memoryKey);
      if (validBulkPaymentId(stored)) {
        setPendingId(stored);
        setOutcome("unknown");
      }
    } catch { /* The current tab can still recover while it stays open. */ }
    return () => controller.abort();
  }, [memoryKey]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void fetch("/api/admin/payroll/fund-accounts", { cache: "no-store", signal: controller.signal }).then(async response => {
      const data = await response.json();
      if (!response.ok || !Array.isArray(data.accounts) || !data.accounts.length) throw new Error();
      if (controller.signal.aborted) return;
      setAccounts(data.accounts);
      setAccount(current => current || Number(data.defaultFundAccountId));
    }).catch(() => { if (!controller.signal.aborted) setError(t.noAccounts); });
    return () => controller.abort();
  }, [open, t.noAccounts]);

  function storePending(id: string | null) {
    setPendingId(id);
    try {
      if (id) sessionStorage.setItem(memoryKey, id);
      else sessionStorage.removeItem(memoryKey);
    } catch { /* Writes remain recoverable in the current dialog. */ }
  }
  function toggle(employee: PayrollOverviewEmployee, selected: boolean) {
    const id = employee.userId;
    setDrafts(current => {
      const next = { ...current };
      if (selected) next[id] = initialDraft(employee);
      else delete next[id];
      return next;
    });
  }
  function edit(id: number, patch: Partial<Draft>) {
    setDrafts(current => ({ ...current, [id]: { ...current[id], ...patch } }));
  }
  const payments: BulkEmployeePayment[] = chosen.map(employee => {
    const draft = drafts[employee.userId];
    const actualPaidAmount = draft.actual !== null ? asAmount(draft.actual)
      : draft.basis === "app" || confirmedPayrollAccounting(employee.accounting) ? getPayrollPayableNet(employee) : 0;
    const allocations = draft.splits.length ? draft.splits.map(line => ({
      paymentDate: line.date, fundAccountId: line.account, amount: asAmount(line.amount),
    })) : [{ paymentDate: draft.date || date, fundAccountId: draft.account || account, amount: actualPaidAmount }];
    return { userId: employee.userId, calculationHash: employee.calculationHash!, actualPaidAmount, amountBasis: draft.basis,
      differenceReason: draft.reason.trim() || commonReason.trim(), allocations };
  });
  const groups = summarizeBulkPayments(payments, []).rows.filter(group => group.fundAccountId && group.paymentDate);
  const requestedResiduals = groups.flatMap(group => {
    const draft = residuals[paymentGroupKey(group)];
    return draft?.amount.trim() && asAmount(draft.amount) !== 0
      ? [{ paymentDate: group.paymentDate, fundAccountId: group.fundAccountId, amount: asAmount(draft.amount), reason: draft.reason }]
      : [];
  });
  const totals = summarizeBulkPayments(review?.payments ?? payments, review?.residuals ?? requestedResiduals);
  const readyToReview = payments.length > 0 && payments.every((payment, index) =>
    payment.actualPaidAmount === getPayrollPayableNet(chosen[index]) || payment.differenceReason.length > 0)
    && parseBulkPaymentRequest({ requestId: "00000000-0000-4000-8000-000000000000", month, payments, residuals: requestedResiduals }) !== null;

  function startReview() {
    if (locked || !readyToReview || pendingId) return;
    setError("");
    setReview({ requestId: crypto.randomUUID(), month, payments, residuals: requestedResiduals });
  }
  async function recover(id: string) {
    try {
      const response = await fetch(`${BULK_PAYMENT_ENDPOINT}?requestId=${encodeURIComponent(id)}`, { cache: "no-store" });
      const data = await response.json();
      if (response.ok && data.ok && data.result?.requestId === id) {
        storePending(null);
        setReview(null);
        setDrafts({});
        setResiduals({});
        setOutcome("saved");
        await refresh();
        return;
      }
      setOutcome(response.status === 404 && data.code === "PAYROLL_BULK_RESULT_NOT_FOUND" ? "notFound" : "unknown");
    } catch {
      setOutcome("unknown");
    }
  }
  async function sendPreview() {
    if (!review || inFlight.current || (!pendingId && locked)) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    storePending(review.requestId);
    try {
      const response = await requestWrite(BULK_PAYMENT_ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(review) });
      const data = await response.json();
      if (response.ok && data.ok && data.result?.requestId === review.requestId) {
        storePending(null);
        setReview(null);
        setDrafts({});
        setResiduals({});
        setOutcome("saved");
        await refresh();
      } else if ((response.status === 400 || response.status === 403 || response.status === 409) && data.ok === false) {
        storePending(null);
        setReview(null);
        setOutcome(null);
        const stale = ["PAYROLL_CALCULATION_STALE", "PAYROLL_ACCOUNTING_STALE", "PAYROLL_EMPLOYEE_ALREADY_PAID", "PAYROLL_BATCH_COMPLETED", "PAYROLL_BATCH_TARGET_MISMATCH"].includes(data.code);
        setError(stale ? t.stale : data.code === "PAYROLL_LEDGER_MONTH_CLOSED" ? t.closed
          : data.code === "PAYROLL_BULK_RESIDUAL_EXISTS" ? t.residualExists : `${t.failed} (${data.code})`);
        await refresh();
      } else {
        await recover(review.requestId);
      }
    } catch {
      await recover(review.requestId);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  async function recheck() {
    if (!pendingId || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try { await recover(pendingId); } finally { inFlight.current = false; setBusy(false); }
  }

  const accountSelector = (value: number, onChange: (value: number) => void, optional = false) =>
    <select value={value} onChange={event => onChange(Number(event.target.value))}>
      <option value={0}>{optional ? t.useCommon : t.chooseAccount}</option>
      {accounts.map(item => <option key={item.id} value={item.id}>{item.display_name}</option>)}
    </select>;
  const accountName = (id: number) => accounts.find(item => item.id === id)?.display_name ?? `#${id}`;

  if (!available) return null;
  return <>
    <button type="button" className={styles.primary} disabled={locked && !pendingId} onClick={() => setOpen(true)}>{t.title}</button>
    {open ? <PayrollModal title={t.title} closeLabel={t.close} onClose={() => { if (!busy) setOpen(false); }}
      footer={<div className={styles.actions}>
        {pendingId ? <>
          <button type="button" disabled={busy} onClick={() => void recheck()}>{t.check}</button>
          {review ? <button type="button" disabled={busy} onClick={() => void sendPreview()}>{t.retry}</button> : null}
          {outcome === "notFound" ? <button type="button" disabled={busy} onClick={() => {
            storePending(null); setOutcome(null); setReview(null); void refresh();
          }}>{t.reset}</button> : null}
        </> : outcome === "saved" ? <button type="button" disabled={locked} onClick={() => { setOutcome(null); setOpen(false); }}>{t.close}</button>
          : review ? <>
            <button type="button" disabled={busy} onClick={() => setReview(null)}>{t.edit}</button>
            <button type="button" className={styles.primary} disabled={busy || locked} onClick={() => void sendPreview()}>{t.save}</button>
          </> : <button type="button" className={styles.primary} disabled={!readyToReview || locked} onClick={startReview}>{t.review}</button>}
      </div>}>
      <div className={styles.content}>
        <p>{t.description}</p>
        {busy ? <p role="status">{t.loading}</p> : null}
        {error ? <p role="alert">{error}</p> : null}
        {outcome === "saved" ? <p role="status">{t.done}{locked ? <button type="button" onClick={() => void refresh()}>{t.reload}</button> : null}</p> : null}
        {pendingId && !busy ? <p role="status">{t.unknown} <small>{pendingId}</small></p> : null}
        {!pendingId && !review && outcome !== "saved" ? <fieldset disabled={locked} className={styles.fields}>
          <div className={styles.grid}>
            <label>{t.commonDate}<input type="date" value={date} onChange={event => setDate(event.target.value)} /></label>
            <label>{t.commonAccount}{accountSelector(account, setAccount)}</label>
          </div>
          <label>{t.commonReason}<input maxLength={500} value={commonReason} onChange={event => setCommonReason(event.target.value)} /></label>
          <div className={styles.actions}>
            <button type="button" disabled={!eligible.length} onClick={() => setDrafts(current =>
              Object.fromEntries(eligible.map(employee => [employee.userId, current[employee.userId] ?? initialDraft(employee)]))) }>{t.selectAll}</button>
            <button type="button" disabled={!chosen.length} onClick={() => setDrafts({})}>{t.clear}</button>
          </div>
          {!eligible.length ? <p>{t.empty}</p> : null}
          {eligible.map(employee => {
            const draft = drafts[employee.userId];
            const payment = payments.find(row => row.userId === employee.userId);
            return <section key={employee.userId} className={styles.row}>
              <label className={styles.check}><input type="checkbox" checked={Boolean(draft)}
                onChange={event => toggle(employee, event.target.checked)} />
                {employee.name} · {baseLabel(employee, t)} {formatVnd(getPayrollPayableNet(employee))}</label>
              {draft && payment ? <>
                <div className={styles.grid}>
                  <label>{t.basis}<select value={draft.basis} onChange={event => edit(employee.userId, {
                    basis: event.target.value === "statement" ? "statement" : "app", actual: null,
                  })}><option value="app">{t.app}</option><option value="statement">{t.statement}</option></select></label>
                  <label>{t.actual}<input inputMode="numeric" value={draft.actual ?? (draft.basis === "app" || confirmedPayrollAccounting(employee.accounting) ? String(getPayrollPayableNet(employee)) : "")}
                    onChange={event => edit(employee.userId, { actual: event.target.value })} /></label>
                  <label>{t.reason}<input maxLength={500} value={draft.reason} placeholder={commonReason}
                    onChange={event => edit(employee.userId, { reason: event.target.value })} /></label>
                </div>
                <p>{t.difference} {formatVnd(payment.actualPaidAmount - getPayrollPayableNet(employee))}</p>
                {!draft.splits.length ? <div className={styles.grid}>
                  <label>{t.date} <small>{draft.date ? "" : date}</small><input type="date" value={draft.date} onChange={event => edit(employee.userId, { date: event.target.value })} /></label>
                  <label>{t.account}{accountSelector(draft.account, value => edit(employee.userId, { account: value }), true)}</label>
                </div> : draft.splits.map((line, index) => {
                  const update = (patch: Partial<typeof line>) => edit(employee.userId, { splits: draft.splits.map(item => item.key === line.key ? { ...item, ...patch } : item) });
                  return <div className={styles.grid} key={line.key}>
                    <label>{t.transfer} {index + 1} · {t.date}<input type="date" value={line.date} onChange={event => update({ date: event.target.value })} /></label>
                    <label>{t.account}{accountSelector(line.account, value => update({ account: value }))}</label>
                    <label>{t.actual}<input inputMode="numeric" value={line.amount} onChange={event => update({ amount: event.target.value })} /></label>
                    <button type="button" disabled={draft.splits.length <= 2} onClick={() => edit(employee.userId, { splits: draft.splits.filter(item => item.key !== line.key) })}>{t.remove}</button>
                  </div>;
                })}
                <label className={styles.check}><input type="checkbox" checked={draft.splits.length > 0} onChange={event => edit(employee.userId, { splits: event.target.checked ? [
                  { key: ++splitKey.current, date: draft.date || date, account: draft.account || account, amount: "" },
                  { key: ++splitKey.current, date: draft.date || date, account: 0, amount: "" },
                ] : [] })} />{t.split}</label>
                {!!draft.splits.length && <button type="button" disabled={draft.splits.length >= 20}
                  onClick={() => edit(employee.userId, { splits: [...draft.splits, { key: ++splitKey.current, date, account: 0, amount: "" }] })}>{t.add}</button>}
              </> : null}
            </section>;
          })}
          {groups.length ? <strong>{t.totals}</strong> : null}
          {groups.map(group => {
            const key = paymentGroupKey(group);
            const current = residuals[key] ?? { amount: "", reason: "" };
            return <div className={styles.grid} key={key}>
              <span>{group.paymentDate} · {accountName(group.fundAccountId)}</span>
              <label>{t.residual} (±1.000 ₫)<input inputMode="text" value={current.amount}
                onChange={event => setResiduals({ ...residuals, [key]: { ...current, amount: event.target.value } })} /></label>
              <label>{t.residualReason}<input maxLength={500} value={current.reason}
                onChange={event => setResiduals({ ...residuals, [key]: { ...current, reason: event.target.value } })} /></label>
            </div>;
          })}
          {!readyToReview && chosen.length > 0 ? <p>{t.invalid}</p> : null}
        </fieldset> : null}
        {review || (!pendingId && outcome !== "saved" && chosen.length > 0) ? <section className={styles.summary} aria-label={t.totals}>
          {review ? <p>{t.fullPayment}</p> : null}
          <p>{t.selected} {review?.payments.length ?? chosen.length} · {t.actualTotal} {formatVnd(totals.actual)}</p>
          {review ? <ul>{review.payments.map(payment => {
            const employee = employees.find(item => item.userId === payment.userId);
            return <li key={payment.userId}>{employee?.name ?? `#${payment.userId}`} · {payment.amountBasis === "app" ? t.app : t.statement}
              {employee ? ` · ${baseLabel(employee, t)} ${formatVnd(getPayrollPayableNet(employee))}` : ""} · {t.actual} {formatVnd(payment.actualPaidAmount)}
              {payment.differenceReason ? ` · ${payment.differenceReason}` : ""}
              <ul>{payment.allocations.map(part => <li key={paymentGroupKey(part)}>{part.paymentDate} · {accountName(part.fundAccountId)} · {formatVnd(part.amount)}</li>)}</ul>
            </li>;
          })}</ul> : null}
          {totals.byAccount.size > 1 ? [...totals.byAccount].filter(([id]) => id > 0).map(([id, amount]) =>
            <p key={id}>{accountName(id)} · {t.withdrawal} {formatVnd(amount)}</p>) : null}
          {totals.rows.filter(group => group.fundAccountId > 0).map(group => <p key={paymentGroupKey(group)}>
            {group.paymentDate} · {accountName(group.fundAccountId)} · {t.withdrawal} {formatVnd(group.amount + group.residual)}
            {group.residual ? ` · ${t.residual} ${formatVnd(group.residual)}` : ""}
          </p>)}
          <strong>{t.withdrawalTotal} {formatVnd(totals.withdrawalTotal)} · {t.residual} {formatVnd(totals.residualTotal)}</strong>
        </section> : null}
      </div>
    </PayrollModal> : null}
  </>;
}
