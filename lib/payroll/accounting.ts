// 급여의 세 상태(APP 산정 · 회계 확정 · 지급) 중 회계 확정의 공통 타입과 규칙. 화면과 서버가 함께 쓴다.
// 확정 기록이 없으면 "미확정"이며, 확정된 0원과 절대 같지 않다.
import type { PayrollEmployeeTaxCalculation } from "./tax";

export type PayrollAccountingStatus =
  /** DB에 회계확정 기능이 아직 없음: 기존 지급 규칙을 그대로 쓴다. */
  | "unavailable"
  /** 확정 여부를 읽지 못함: 지급하지 않는다. */
  | "unknown"
  | "unconfirmed" | "confirmed"
  /** 확정 뒤 급여 원천이 바뀌었거나 지급이 취소됨. */
  | "recheck";

export type PayrollAccountingAmounts = {
  employeeInsuranceAmount: number;
  employerInsuranceAmount: number;
  employeePitAmount: number;
  companyPitAmount: number;
  netAmount: number;
};
export const PAYROLL_ACCOUNTING_AMOUNT_KEYS = [
  "employeeInsuranceAmount", "employerInsuranceAmount", "employeePitAmount", "companyPitAmount", "netAmount",
] as const satisfies readonly (keyof PayrollAccountingAmounts)[];

/** APP 예상값. 보험 미등록이나 TNCN 미확정으로 정할 수 없는 금액과 실수령은 0이 아니라 null이다. */
export type PayrollAppExpectedAmounts = {
  preInsurancePayoutAmount: number;
  advanceAmount: number;
  employeeInsuranceAmount: number | null;
  employerInsuranceAmount: number | null;
  employeePitAmount: number | null;
  companyPitAmount: number | null;
  netAmount: number | null;
};

export type PayrollAccountingBasis = "statement" | "exception";
export type PayrollAccountingConfirmation = PayrollAccountingAmounts & {
  id: number;
  basis: PayrollAccountingBasis;
  sourceRef: string | null;
  approvalReference: string | null;
  sourceId: string | null;
  sourceVersion: string | null;
  sourceFingerprint: string | null;
  directorInsuranceAmount: number;
  sourceHash: string;
  differenceReason: string | null;
  confirmedBy: number;
  confirmedAt: string;
  app: PayrollAppExpectedAmounts;
};
/** recheck 이유: APP 급여 원천 변경 · 지급 취소 · 같은 회계 원본의 새 버전. */
export type PayrollAccountingRecheck = "app" | "cancelled" | "document";
export type PayrollAccountingView = {
  status: PayrollAccountingStatus;
  /** 현재 APP 급여 원천 해시. 확정 요청은 이 값과 같아야 한다. */
  sourceHash: string | null;
  app: PayrollAppExpectedAmounts | null;
  /** status가 confirmed일 때만 지급에 쓴다. recheck이면 이전 확정값(참고용)이다. */
  confirmation: PayrollAccountingConfirmation | null;
  /** 해제까지 포함한 최신 확정 이력 "ID:상태". 이력이 없으면 none. 확정 뒤 해제된 상태와 처음부터 미확정인 상태를 구분한다. */
  version?: string;
  recheckReason?: PayrollAccountingRecheck;
};

type AccountingEmployee = {
  accounting?: PayrollAccountingView | null;
  amounts: { netPayoutAmount: number };
  tax?: Pick<PayrollEmployeeTaxCalculation, "status"> | null;
};

export const confirmedPayrollAccounting = (view: PayrollAccountingView | null | undefined) =>
  view?.status === "confirmed" ? view.confirmation : null;

/** 지급 기준 실수령액: 회계 확정액이 있으면 그 금액, 없으면 기존 APP 계산액. */
export const getPayrollPayableNet = (employee: AccountingEmployee) =>
  confirmedPayrollAccounting(employee.accounting)?.netAmount ?? employee.amounts.netPayoutAmount;

export type PayrollAccountingBlock = "tax" | "unknown" | "unconfirmed" | "recheck";
/** 산정과 별개로 지급을 막는 회계 사유. 서버 preflight와 같은 기준이며 화면 안내에만 쓴다. */
export function getPayrollAccountingBlock(employee: AccountingEmployee): PayrollAccountingBlock | null {
  const status = employee.accounting?.status ?? "unavailable";
  if (status === "confirmed") return null;
  if (status !== "unavailable") return status;
  return employee.tax?.status === "requires_review" ? "tax" : null;
}

export function payrollAccountingStatusLabel(status: PayrollAccountingStatus | "tax", lang: "ko" | "vi") {
  const label = {
    unavailable: ["", ""],
    tax: ["TNCN 정보 확인 필요", "Cần kiểm tra thông tin TNCN"],
    unknown: ["회계 확정 여부 확인 불가", "Chưa đọc được trạng thái xác nhận kế toán"],
    unconfirmed: ["회계 미확정", "Kế toán chưa xác nhận"],
    confirmed: ["회계 확정", "Kế toán đã xác nhận"],
    recheck: ["회계 재확인 필요", "Cần kế toán xác nhận lại"],
  } satisfies Record<PayrollAccountingStatus | "tax", [string, string]>;
  return label[status][lang === "vi" ? 1 : 0];
}

/** 같은 회계 원본의 다른 버전으로 확정돼 있어, 이 원본으로 저장하면 재확인으로 바뀔 미지급 직원. DB와 같은 기준이며 안내에만 쓴다. */
export function supersededByAccountingDocument<T extends AccountingEmployee & { userId: number }>(
  employees: readonly T[], source: { id: string; version: string; fingerprint: string }, chosen: ReadonlySet<number>,
) {
  return employees.filter(employee => !chosen.has(employee.userId) && fromOtherVersion(confirmedPayrollAccounting(employee.accounting), source));
}
type DocumentSource = { id: string; version: string; fingerprint: string };
/** 같은 회계 원본의 다른 버전을 근거로 한 명세서 확정인지. */
export function fromOtherVersion(confirmation: Pick<PayrollAccountingConfirmation, "basis" | "sourceId" | "sourceVersion" | "sourceFingerprint"> | null, source: DocumentSource) {
  const key = (value: string | null) => (value ?? "").trim().toLowerCase();
  return confirmation?.basis === "statement" && Boolean(key(source.id)) && Boolean(key(source.version) || key(source.fingerprint))
    && key(confirmation.sourceId) === key(source.id)
    && (key(confirmation.sourceVersion) !== key(source.version) || key(confirmation.sourceFingerprint) !== key(source.fingerprint));
}

/** 비교할 때 본 직원의 회계확정 이력 상태. DB가 월 잠금 안에서 같은 값인지 다시 확인한다. */
export const payrollAccountingBase = (userId: number, view: PayrollAccountingView | null | undefined) => `${userId}:${view?.version ?? "none"}`;
/** 이 저장이 대체하거나 재확인으로 돌려보낼 확정의 목록. 화면이 본 것과 저장 시점의 상태가 같아야 저장한다. */
export function payrollAccountingBases<T extends AccountingEmployee & { userId: number }>(
  employees: readonly T[], source: DocumentSource, chosen: ReadonlyMap<number, string>,
) {
  // DB는 APP 원천이 바뀌어 이미 재확인 상태인 확정도 함께 종료하므로 status가 아니라 이력 상태로 고른다.
  return [...chosen.values(), ...employees.filter(({ userId, accounting: view }) => !chosen.has(userId)
    && view?.version?.endsWith(":active") && fromOtherVersion(view.confirmation, source))
    .map(employee => payrollAccountingBase(employee.userId, employee.accounting))].sort();
}

export type PayrollAccountingRowInput = PayrollAccountingAmounts & {
  userId: number;
  sourceHash: string;
  basis: PayrollAccountingBasis;
  sourceRef: string;
  approvalReference: string;
  differenceReason: string;
  /** 화면이 비교에 쓴 APP 예상값. 서버의 최신 계산과 다르면 저장하지 않으며, 기록에는 서버 값만 남긴다. */
  comparedApp: PayrollAppExpectedAmounts;
};
export type PayrollAccountingRequest = {
  requestId: string;
  month: string;
  sourceId: string;
  sourceVersion: string;
  sourceFingerprint: string;
  directorInsuranceAmount: number;
  /** payrollAccountingBases. 늦게 도착한 요청이 더 새로운 확정을 대체하지 못하게 한다. */
  confirmationBases: string[];
  employees: PayrollAccountingRowInput[];
};
export const validPayrollAccountingRequestId = (value: unknown): value is string => typeof value === "string"
  && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
export const PAYROLL_ACCOUNTING_ENDPOINT = "/api/admin/payroll/accounting";

const isAmount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const text = (value: unknown, limit: number) => typeof value === "string" && value.trim().length <= limit ? value.trim() : null;
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** APP 지급대상액에서 확정 공제와 가불을 뺀 금액. 확정 실수령과 다르면 사유가 필요하다. */
export const expectedConfirmedNet = (
  app: Pick<PayrollAppExpectedAmounts, "preInsurancePayoutAmount" | "advanceAmount">,
  row: Pick<PayrollAccountingAmounts, "employeeInsuranceAmount" | "employeePitAmount">,
) => app.preInsurancePayoutAmount - row.employeeInsuranceAmount - row.employeePitAmount - app.advanceAmount;

export const PAYROLL_APP_EXPECTED_KEYS = [
  "preInsurancePayoutAmount", "advanceAmount", ...PAYROLL_ACCOUNTING_AMOUNT_KEYS,
] as const satisfies readonly (keyof PayrollAppExpectedAmounts)[];
/** 비교에 쓴 APP 예상값이 지금 값과 같은지. 미확정(null)과 0원은 다르다. */
export const samePayrollAppExpected = (a: PayrollAppExpectedAmounts, b: PayrollAppExpectedAmounts) =>
  PAYROLL_APP_EXPECTED_KEYS.every(key => a[key] === b[key]);

/** missing: 회계 금액 없음 · undetermined: APP 예상이 미확정이라 비교 불가 · match: 0원을 포함해 같음 · difference: 실제 차액. */
export type PayrollAccountingComparisonState = "missing" | "undetermined" | "match" | "difference";
/** APP 예상과 회계 금액의 비교. 화면 표시와 서버 저장이 모두 이 판정만 쓴다. 차액은 회계 금액 − APP 예상이다. */
export function comparePayrollAccounting(
  app: PayrollAppExpectedAmounts, entered: Readonly<Record<keyof PayrollAccountingAmounts, number | null>>,
) {
  const items = PAYROLL_ACCOUNTING_AMOUNT_KEYS.map(key => {
    const expected = app[key], amount = entered[key];
    const difference = expected === null || amount === null ? null : amount - expected;
    const state: PayrollAccountingComparisonState = amount === null ? "missing" : difference === null ? "undetermined" : difference === 0 ? "match" : "difference";
    return { key, expected, entered: amount, difference, state };
  });
  const { employeeInsuranceAmount, employeePitAmount, netAmount } = entered;
  // 실수령 산술 잔차: APP 예상이 미확정이어도 확정 공제와 실수령은 서로 맞아야 한다.
  const residual = employeeInsuranceAmount === null || employeePitAmount === null || netAmount === null ? null
    : netAmount - expectedConfirmedNet(app, { employeeInsuranceAmount, employeePitAmount });
  return { items, residual, requiresReason: Boolean(residual) || items.some(item => item.state === "difference") };
}

function parseAppExpected(value: unknown): PayrollAppExpectedAmounts | null {
  const row = record(value);
  const known = (amount: unknown) => typeof amount === "number" && Number.isFinite(amount);
  if (!row || !known(row.preInsurancePayoutAmount) || !known(row.advanceAmount)
    || PAYROLL_ACCOUNTING_AMOUNT_KEYS.some(key => row[key] !== null && !known(row[key]))) return null;
  return Object.fromEntries(PAYROLL_APP_EXPECTED_KEYS.map(key => [key, row[key]])) as PayrollAppExpectedAmounts;
}

/** 빈 금액·누락·문자열은 0으로 바꾸지 않고 요청 전체를 거절한다. 직원 순서는 정렬해 재전송을 같은 요청으로 본다. */
export const parsePayrollAccountingRequest = (input: unknown) => parseAccountingRequest(input, false) as PayrollAccountingRequest | null;

export type LegacyPayrollAccountingRequest = Omit<PayrollAccountingRequest, "employees" | "confirmationBases"> & { employees: Omit<PayrollAccountingRowInput, "comparedApp">[] };
/**
 * comparedApp이 생기기 전 화면이 보낸 요청. 그때와 같은 모양으로 정규화해 저장된 요청 해시와 맞춘다.
 * 이미 저장된 결과를 돌려줄 때만 쓰며, 새 확정에는 쓰지 않는다. 한 행이라도 comparedApp이 있거나 confirmationBases가 있으면 구형이 아니다.
 */
export const parseLegacyPayrollAccountingRequest = (input: unknown): LegacyPayrollAccountingRequest | null => parseAccountingRequest(input, true);

function parseAccountingRequest(input: unknown, legacy: boolean): PayrollAccountingRequest | LegacyPayrollAccountingRequest | null {
  const body = record(input);
  if (!body || !validPayrollAccountingRequestId(body.requestId)
    || typeof body.month !== "string" || !/^[2-9]\d{3}-(0[1-9]|1[0-2])$/.test(body.month)
    || !isAmount(body.directorInsuranceAmount)
    || !Array.isArray(body.employees) || body.employees.length < 1 || body.employees.length > 250) return null;
  const sourceId = text(body.sourceId, 300), sourceVersion = text(body.sourceVersion, 300), sourceFingerprint = text(body.sourceFingerprint, 300);
  if (sourceId === null || sourceVersion === null || sourceFingerprint === null) return null;
  const bases = body.confirmationBases;
  if (legacy ? "confirmationBases" in body : !Array.isArray(bases) || bases.length > 500
    || bases.some(base => typeof base !== "string" || !/^[1-9]\d{0,14}:(none|[1-9]\d{0,17}:[a-z_]+)$/.test(base))) return null;
  const employees: LegacyPayrollAccountingRequest["employees"] = [];
  const refs = new Set<string>();
  for (const value of body.employees) {
    const row = record(value);
    if (!row || typeof row.userId !== "number" || !Number.isSafeInteger(row.userId) || row.userId < 1
      || employees.some(item => item.userId === row.userId)
      || typeof row.sourceHash !== "string" || !/^[0-9a-f]{64}$/.test(row.sourceHash)
      || (row.basis !== "statement" && row.basis !== "exception")
      || PAYROLL_ACCOUNTING_AMOUNT_KEYS.some(key => !isAmount(row[key]))) return null;
    const sourceRef = text(row.sourceRef, 200), approvalReference = text(row.approvalReference, 500), differenceReason = text(row.differenceReason, 500);
    const comparedApp = legacy ? null : parseAppExpected(row.comparedApp);
    if (sourceRef === null || approvalReference === null || differenceReason === null
      || (legacy ? "comparedApp" in row : !comparedApp)) return null;
    // 예외 승인 근거는 명세서 확정에 남기지 않는다.
    if (!legacy && row.basis === "statement" && approvalReference) return null;
    if (row.basis === "statement") {
      if (!sourceRef || !sourceId || !(sourceVersion || sourceFingerprint) || refs.has(sourceRef.toLowerCase())) return null;
      refs.add(sourceRef.toLowerCase());
    } else if (!approvalReference) return null;
    employees.push({
      userId: row.userId, sourceHash: row.sourceHash, basis: row.basis, sourceRef, approvalReference, differenceReason, ...(comparedApp ? { comparedApp } : {}),
      ...Object.fromEntries(PAYROLL_ACCOUNTING_AMOUNT_KEYS.map(key => [key, row[key]])) as PayrollAccountingAmounts,
    });
  }
  employees.sort((a, b) => a.userId - b.userId);
  return { requestId: body.requestId.toLowerCase(), month: body.month, sourceId, sourceVersion, sourceFingerprint,
    directorInsuranceAmount: body.directorInsuranceAmount, employees, ...(legacy ? {} : { confirmationBases: [...bases as string[]].sort() }) };
}
