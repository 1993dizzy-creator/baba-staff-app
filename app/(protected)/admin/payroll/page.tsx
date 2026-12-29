"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import Container from "@/components/Container";
import { parsePayrollMonthParam } from "@/lib/payroll/payroll-month-param";
import LoadingState from "@/components/LoadingState";
import { CompensationCard, CombinedPartTotal, payrollReviewAnchorId } from "@/components/payroll/CompensationCard";
import ExtraWorkReviewDialog from "@/components/payroll/ExtraWorkReviewDialog";
import { WorkBannerGroup } from "@/components/work-banner/WorkBannerGroup";
import { readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { getUser, isAdmin } from "@/lib/supabase/auth";
import { EmployeeLevelDisabledBadgeScope } from "@/components/employee/EmployeeNameWithLevel";
import { useLanguage } from "@/lib/language-context";
import { getPartKey, getPartMeta } from "@/lib/common/parts";
import { comparePayrollEmployees } from "@/lib/payroll/employee-sort";
import { partLabel, reviewLabel, type PayrollUiLang } from "@/lib/payroll/ui-labels";
import { formatVnd } from "@/lib/payroll/payroll-page-money";
import { sortPayrollEmployeesByHeaderAmount } from "@/lib/payroll/payroll-page-display";
import type { PayrollOverviewEmployee } from "@/lib/payroll/overview";
import type { PayrollOverviewProjectedSummary } from "@/lib/payroll/overview-projection";
import { payrollCostTableText, payrollOverviewText } from "@/lib/text/payroll-overview";
import { attendanceText } from "@/lib/text";
import { PayrollDashboardFilters, PayrollDashboardSummary } from "@/components/payroll/PayrollDashboardSummary";
import BulkPayrollPayment from "@/components/payroll/BulkPayrollPayment";
import PayrollAccountingConfirm from "@/components/payroll/PayrollAccountingConfirm";
import { PayrollStatusTotals } from "@/components/payroll/PayrollStatusTotals";
import { buildPayrollDashboardSummary, countPayrollDashboardFilters, DEFAULT_EXPANDED_PAYROLL_PARTS, expandedPartsForPayrollFilter, matchesPayrollDashboardFilter, uniquePayrollEmployees, type PayrollDashboardFilter } from "@/lib/payroll/payroll-dashboard";
import { collectPayrollReviewWork, isCommonPayrollTaxReview, pendingExtraWork, PAYROLL_WRITE_INPUT_ERRORS, type PayrollOverviewWrite } from "@/lib/payroll/review-work";
import { payrollReviewLines } from "@/lib/payroll/review-lines";
import EmployeeName from "@/components/employee/EmployeeName";
import { PayrollReviewList } from "@/components/payroll/PayrollReviewList";
import { directExtraWork, ExtraWorkApprovalResult, ExtraWorkApproveButton, useExtraWorkApproval } from "@/components/payroll/ExtraWorkApproval";
import { shownExtraWork, singleExtraWorkText } from "@/lib/payroll/extra-work-single";

type InsuranceSummary = { totalPreInsurancePayoutAmount:number; totalEmployeeInsuranceDeductionAmount:number; totalEmployeePitDeductionAmount:number; totalCompanyPitAmount:number; totalAdvanceAmount:number; totalNetAmount:number; totalEmployerInsuranceAmount:number; directorInsuranceAmount:number; totalInsuranceRemittanceAmount:number; totalCompanyCostAmount:number; mealAllowanceAmount:number };
type ProjectedSummaryWithMeal = PayrollOverviewProjectedSummary & { mealAllowanceAmount:number };
type Run = { id?:number; status:"paying"|"completed"; target_employee_count:number; paid_employee_count:number; calculated_net_total:number; actual_paid_total:number; difference_total:number; completed_at:string|null; employee_insurance_total?:number; employer_insurance_total?:number; employee_pit_total?:number; company_pit_total?:number; actual_company_cost_total?:number };
type OverviewResponse = { /** Same-named employees only, by ID. */ displayNames?:Record<string,string>; ok:true; month:string; asOfDate:string; future:boolean; monthClosed:boolean; employees:PayrollOverviewEmployee[]; summary:InsuranceSummary; projectedSummary:ProjectedSummaryWithMeal|null; mealAllowancePolicyMissing:boolean; mealAllowanceEligibleUserIds:number[]; attendanceBonusEligibleUserIds:number[]; accountingState?:"available"|"unavailable"|"unknown"|null; paymentBatch:Run|null };
type ReviewWorkResult = NonNullable<ReturnType<typeof collectPayrollReviewWork>>;
type MonthWrites = { revision: number; pending: number; needsRead: boolean; listeners: Set<() => void> };
type WorkFreshness = "ready" | "writing" | "refresh";

// This client page keeps only freshness metadata for each account and month in the current tab.
const payrollWrites = new Map<string, MonthWrites>();
function getMonthWrites(key: string): MonthWrites {
  const writes = payrollWrites.get(key) ?? { revision: 0, pending: 0, needsRead: false, listeners: new Set<() => void>() };
  payrollWrites.set(key, writes);
  return writes;
}
function workFreshnessFor(key: string): WorkFreshness {
  const writes = payrollWrites.get(key);
  return writes?.pending ? "writing" : writes?.needsRead ? "refresh" : "ready";
}
function notifyMonthWrites(writes: MonthWrites) {
  writes.listeners.forEach(listener => listener());
}

function currentMonth() { return new Intl.DateTimeFormat("en-CA", { timeZone:"Asia/Ho_Chi_Minh", year:"numeric", month:"2-digit" }).format(new Date()).slice(0, 7); }
const reviewStyles = {
  item: { display: "grid", minWidth: 0, gap: 2 },
  names: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "0 10px" },
  nameButton: { minHeight: 28, padding: 0, border: 0, background: "none", color: "inherit", font: "inherit", fontWeight: 700, textDecoration: "underline", textUnderlineOffset: 2, cursor: "pointer", overflowWrap: "anywhere" },
} satisfies Record<string, CSSProperties>;
function monthText(month:string, format:string) { return format.replace("{year}",month.slice(2,4)).replace("{month}",String(Number(month.slice(5)))); }

export default function AdminPayrollPage() {
  const scope = useWorkBannerScope();
  const user = getUser();
  const accountId = Number(user?.id);
  return scope && isAdmin(user) && Number.isSafeInteger(accountId) && accountId > 0
    ? <PayrollOverview key={scope} scope={scope} accountId={accountId} /> : null;
}

function PayrollOverview({ scope, accountId }: { scope: string; accountId: number }) {
  const { lang }=useLanguage(); const l=lang as PayrollUiLang; const vi=l==="vi";
  const attendance=attendanceText[lang]; const overviewText=payrollOverviewText[lang];
  // 표시 월: URL ?month=YYYY-MM(지급장부 복귀 등)이 올바르면 그 월, 없거나 잘못되면 현재 베트남 월.
  const searchParams=useSearchParams(); const router=useRouter(); const pathname=usePathname();
  const urlMonth=parsePayrollMonthParam(searchParams.get("month"));
  const [month,setMonth]=useState(()=>urlMonth??currentMonth()); const [overview,setOverview]=useState<OverviewResponse|null>(null);
  const [loading,setLoading]=useState(true); const [error,setError]=useState(""); const [expandedUserId,setExpandedUserId]=useState<number|null>(null);
  // 급여 목록 조회는 요청 순번으로 보호한다. 월 이동·재조회로 더 새 요청이 시작되면 이전 응답은
  // 화면에 반영하지 않는다(이전 월 응답이 새 월 자료를 덮어쓰지 않도록). 조회에 실패하면 이전 자료는
  // 남겨 두되 "최신 아님" 경고와 다시 조회 버튼을 보여주고, 그동안 급여 지급 조작은 막는다.
  const requestSeqRef=useRef(0);
  /** 화면에 반영된 마지막 정상 응답의 순번: 더 새 조회가 시작됐거나 실패했으면 requestSeqRef와 다르다. */
  const shownSeqRef=useRef(0);
  const view = useMemo(() => ({ month }), [month]);
  const activeView = useRef<typeof view | null>(null);
  const currentView = useCallback(() => activeView.current === view && readWorkBannerScope() === scope, [scope, view]);
  const writeKey = `${accountId}:${month}`;
  const monthWrites = useCallback(() => getMonthWrites(writeKey), [writeKey]);
  const subscribeWrites = useCallback((listener: () => void) => {
    const writes = monthWrites();
    writes.listeners.add(listener);
    return () => { writes.listeners.delete(listener); };
  }, [monthWrites]);
  const workFreshness = useSyncExternalStore(subscribeWrites, () => workFreshnessFor(writeKey), () => "ready");
  const requestWrite = useCallback<PayrollOverviewWrite>(async (url, init) => {
    if (!currentView()) throw new Error("PAYROLL_VIEW_CHANGED");
    const writes = monthWrites();
    writes.pending++;
    writes.revision++;
    notifyMonthWrites(writes);
    let inputRejected = false;
    try {
      const response = await fetch(url, init);
      if (response.status === 400) {
        const body = await response.clone().json().catch(() => null);
        inputRejected = body?.ok === false && PAYROLL_WRITE_INPUT_ERRORS.has(body.code);
      }
      return response;
    } finally {
      writes.pending--;
      if (!inputRejected) {
        writes.revision++;
        writes.needsRead = true;
      }
      notifyMonthWrites(writes);
    }
  }, [currentView, monthWrites]);
  const refresh = useCallback(async (signal?: AbortSignal) => {
    if (!currentView()) return false;
    const writes = monthWrites();
    const revision = writes.revision;
    const seq = ++requestSeqRef.current;
    const superseded = () => !currentView() || signal?.aborted || seq !== requestSeqRef.current;
    const stale = () => superseded() || writes.revision !== revision;
    setLoading(true);
    setError("");
    try {
      const response = await fetch(`/api/admin/payroll/overview?month=${month}`, { cache: "no-store", signal });
      const data = await response.json().catch(() => null) as OverviewResponse | null;
      if (stale()) return false;
      if (!response.ok || data?.ok !== true || data.month !== month || !Array.isArray(data.employees) ||
        data.employees.some(employee => !Array.isArray(employee?.partTimeExtraWork) || !employee.amounts || typeof employee.amounts !== "object")) {
        throw new Error("PAYROLL_OVERVIEW_READ_FAILED");
      }
      // Same-named employees carry their label on this screen; requests and calculations only use the ID.
      shownSeqRef.current = seq;
      const label = (id: number | null | undefined) => id ? data.displayNames?.[id] : undefined;
      setOverview({ ...data, employees: data.employees.map(employee => ({ ...employee, name: label(employee.userId) ?? employee.name,
        payment: employee.payment?.paid_actor && label(employee.payment.paid_by)
          ? { ...employee.payment, paid_actor: { ...employee.payment.paid_actor, name: label(employee.payment.paid_by)! } } : employee.payment })) });
      if (!writes.pending && writes.needsRead) {
        writes.needsRead = false;
        notifyMonthWrites(writes);
      }
      return true;
    } catch {
      if (!stale()) setError(overviewText.loadError);
      return false;
    } finally {
      if (!superseded()) setLoading(false);
    }
  }, [currentView, month, monthWrites, overviewText.loadError]);
  /** The month whose one extra work is being approved from the banner: its last list stays on screen, locked, until it is read again. */
  const [approving, setApproving] = useState<typeof view | null>(null);
  const approval = useExtraWorkApproval({ lang: l, request: requestWrite, isCurrent: currentView });
  useLayoutEffect(() => {
    activeView.current = view;
    const controller = new AbortController();
    setOverview(null);
    setExpandedUserId(null);
    setApproving(null);
    void refresh(controller.signal);
    return () => {
      activeView.current = null;
      controller.abort();
    };
  }, [view, refresh]);
  const overviewUnreliable=loading||Boolean(error)||!overview||overview.month!==month||workFreshness!=="ready";
  const [filter,setFilter]=useState<PayrollDashboardFilter>("all");
  const [expandedParts,setExpandedParts]=useState<Set<string>>(()=>new Set(DEFAULT_EXPANDED_PAYROLL_PARTS));
  const [workTarget, setWorkTarget] = useState<{ id: string; view: typeof view; request: number; revision: number } | null>(null);
  useEffect(() => {
    if (workTarget?.view !== view || overviewUnreliable) return;
    const frame = requestAnimationFrame(() => {
      if (!currentView() || workTarget.request !== requestSeqRef.current || workTarget.revision !== monthWrites().revision) return;
      const target = document.getElementById(workTarget.id);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "start" });
      setWorkTarget(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [workTarget, view, currentView, monthWrites, overviewUnreliable]);
  // 11-B2: the window keeps the records it was opened with; its own writes make the page's month data old meanwhile.
  const [extraWorkTarget, setExtraWorkTarget] = useState<{ view: typeof view; userId: number; name: string; ids: number[] } | null>(null);
  function openEmployeeReview(userId: number) {
    if (!currentView() || overviewUnreliable) return;
    const employee = overview.employees.find(row => row.userId === userId);
    if (!employee) return;
    if (!matchesPayrollDashboardFilter(employee, filter, reviewUserIds)) setFilter("all");
    setExpandedParts(parts => new Set([...parts, getPartKey(employee.part)]));
    setExpandedUserId(employee.userId);
    setWorkTarget({
      id: payrollReviewAnchorId(userId),
      view,
      request: requestSeqRef.current,
      revision: monthWrites().revision,
    });
  }
  // The banner and the "needs review" filter read one result. null: it cannot be verified, which is not the same as nobody.
  const monthReview = useMemo(() => overview && collectPayrollReviewWork(overview), [overview]);
  const reviewWork = overviewUnreliable ? null : monthReview;
  // The list keeps showing the last month read, so the filter follows that month even while the counts wait for a fresh one.
  const reviewUserIds = useMemo(() => monthReview ? new Set(monthReview.rows.map(row => row.employee.userId)) : undefined, [monthReview]);
  // Decided inside the payroll review banner (one row per employee), in the shared window.
  const extraWork = useMemo(() => overview && pendingExtraWork(overview), [overview]);
  function openExtraWork(employee: { userId: number; name: string }) {
    const row = overviewUnreliable ? undefined : extraWork?.get(employee.userId);
    if (!row || !currentView()) return;
    approval.clear();
    setExtraWorkTarget({ view, userId: row.userId, name: reviewName(employee), ids: row.rows.map(({ attendanceRecordId }) => attendanceRecordId) });
  }
  const approvable = overview?.month === month && overview.monthClosed === false && overview.future === false && (overview.accountingState ?? null) === null;
  const approvingHere = approving === view && approval.busyId !== null;
  const reviewTitle = vi ? "Cần kiểm tra lương" : "급여 검토 필요";
  const reviewUnavailable = vi ? "Chưa thể tổng hợp việc kiểm tra lương" : "급여 검토 업무 집계 확인 불가";
  const reviewPeople = (count: number) => vi ? `${count} người` : `${count}명`;
  // People who share a name are told apart by employee ID.
  const reviewName = ({ userId, name }: { userId: number; name: string }) =>
    overview?.employees.some(row => row.name === name && row.userId !== userId) ? `${name} (#${userId})` : name;
  const nameMarked = (employee: { userId: number; name: string }) => Boolean(overview?.displayNames?.[employee.userId]) || reviewName(employee) !== employee.name;
  const reviewCardLabel = vi ? "Xem hồ sơ lương" : "급여 카드 보기";
  const reviewList = ({ rows, commonTax }: ReviewWorkResult) => {
    // A policy error is stated once with everyone it affects; only employees with a reason of their own get a row.
    const ownRows = rows.map(({ employee, codes, dates }) => {
      const name = reviewName(employee);
      const own = extraWork?.get(employee.userId)?.rows ?? [];
      const shown = shownExtraWork(own, month);
      const text = shown && singleExtraWorkText(shown, l);
      // Approved here only while the month is open and nobody's payment state is in doubt; otherwise the window decides.
      const work = approvable && monthReview && (!employee.accounting || employee.accounting.status === "unavailable")
        && (overview?.paymentBatch ? employee.payment?.payment_status === "unpaid" : employee.payment === null) ? directExtraWork(own, month) : null;
      const lines = payrollReviewLines({ userId: employee.userId, month, codes: [...codes].filter(code => !isCommonPayrollTaxReview(code)), dates,
        extraWorkCount: extraWork?.get(employee.userId)?.rows.length ?? 0, extraWorkStale: extraWork?.get(employee.userId)?.stale, lang: l });
      return { userId: employee.userId, name, nameMarked: nameMarked(employee), lines: lines.map(({ key, label, href, target }) => ({ key, label, href, dialog: target === "extraWork", disabled: approvingHere,
        ...(target === "extraWork" && text ? { label: `${text.when} · ${text.amount}`, shown: [text.when, text.amount],
          aside: work && <ExtraWorkApproveButton name={name} work={work} lang={l} busy={approval.busyId === work.attendanceRecordId} disabled={overviewUnreliable || approvingHere}
            onApprove={() => { setApproving(view); void approval.approve(name, work, { userKey: String(accountId), after: () => refresh(),
              ready: () => !overviewUnreliable && currentView() && workFreshnessFor(writeKey) === "ready" && shownSeqRef.current === requestSeqRef.current }); }} /> } : null),
        onOpen: target === "extraWork" ? () => openExtraWork(employee) : target === "card" ? () => openEmployeeReview(employee.userId) : undefined })) };
    }).filter(row => row.lines.length > 0);
    const listed = new Set(ownRows.map(row => row.userId));
    return <PayrollReviewList rows={ownRows}>
      {commonTax.map(([code, affected]) => <li key={code} data-work-detail="item" style={reviewStyles.item}>
        <div data-work-detail="heading">
          <strong>{vi ? "Chính sách thuế chung" : "공통 세무 정책"}</strong><span data-work-detail="meta">{vi ? "Ảnh hưởng" : "영향"} {reviewPeople(affected)}</span>
        </div>
        <span>{reviewLabel(l, code)}</span>
        <div data-work-detail="meta" style={reviewStyles.names}>{rows.filter(row => row.codes.has(code)).map(({ employee }) =>
          <span key={employee.userId}>{listed.has(employee.userId) ? <EmployeeName name={reviewName(employee)} marked={nameMarked(employee)} /> : <button type="button" style={reviewStyles.nameButton}
            aria-label={`${reviewName(employee)} · ${reviewCardLabel}`} onClick={() => openEmployeeReview(employee.userId)}><EmployeeName name={reviewName(employee)} marked={nameMarked(employee)} /></button>}</span>)}</div>
      </li>)}
    </PayrollReviewList>;
  };
  function togglePart(part:string){setExpandedParts(previous=>{const next=new Set(previous);if(next.has(part))next.delete(part);else next.add(part);return next})}
  const dashboardSummary=useMemo(()=>buildPayrollDashboardSummary(overview?.employees??[]),[overview]);
  // A repeated employee has one card and counts once. Part totals and payment keep reading the rows as they came.
  const listedEmployees=useMemo(()=>uniquePayrollEmployees(overview?.employees??[]),[overview]);
  const filterCounts=useMemo(()=>countPayrollDashboardFilters(listedEmployees,reviewUserIds),[listedEmployees,reviewUserIds]);
  const groups=useMemo(()=>{const listed=new Set(listedEmployees);const map=new Map<string,PayrollOverviewEmployee[]>();for(const employee of overview?.employees??[]){const key=getPartKey(employee.part);map.set(key,[...(map.get(key)??[]),employee])}return [...map.entries()].map(([part,employees])=>({part,meta:getPartMeta(part),employees:sortPayrollEmployeesByHeaderAmount(employees.sort(comparePayrollEmployees),overview?.future===true)})).map(group=>({...group,listed:group.employees.filter(employee=>listed.has(employee))})).sort((a,b)=>a.meta.rank-b.meta.rank||a.part.localeCompare(b.part))},[overview,listedEmployees]);
  const visibleGroups=useMemo(()=>groups.map(group=>({...group,visibleEmployees:group.listed.filter(employee=>matchesPayrollDashboardFilter(employee,filter,reviewUserIds))})).filter(group=>group.visibleEmployees.length>0),[groups,filter,reviewUserIds]);
  const mealAllowanceEligibleUserIds=useMemo(()=>new Set(overview?.mealAllowanceEligibleUserIds??[]),[overview]);
  const attendanceBonusEligibleUserIds=useMemo(()=>new Set(overview?.attendanceBonusEligibleUserIds??[]),[overview]);
  // 필터 변경: 해당 필터 결과가 있는 파트만 펼치고("전체"는 기본 정책), 펼쳐 둔 직원 카드는 닫는다.
  function changeFilter(next:PayrollDashboardFilter){setFilter(next);setExpandedUserId(null);setExpandedParts(expandedPartsForPayrollFilter(groups,next,reviewUserIds))}
  // 필터가 걸린 채 다른 월 자료가 로드되면 그 월 기준으로 한 번만 다시 맞춘다(지급 후 같은 월 재조회 때는 사용자가 연 파트를 유지).
  const [partsSyncedMonth,setPartsSyncedMonth]=useState<string|null>(null);
  if(overview&&overview.month===month&&partsSyncedMonth!==overview.month){setPartsSyncedMonth(overview.month);if(filter!=="all")setExpandedParts(expandedPartsForPayrollFilter(groups,filter,reviewUserIds))}
  // 월 이동 시 URL도 같은 월로 바꿔(replace) 표시 월과 URL이 어긋나지 않게 한다. 다른 쿼리 값은 유지한다.
  function moveMonth(amount:number){const[y,m]=month.split("-").map(Number);const date=new Date(Date.UTC(y,m-1+amount,1));const next=`${date.getUTCFullYear()}-${String(date.getUTCMonth()+1).padStart(2,"0")}`;setExpandedParts(new Set(DEFAULT_EXPANDED_PAYROLL_PARTS));setMonth(next);const query=new URLSearchParams(searchParams.toString());query.set("month",next);router.replace(`${pathname}?${query.toString()}`,{scroll:false})}
  // 뒤로가기 등으로 URL 월만 바뀐 경우 그 월로 맞춘다(같은 URL 값은 한 번만 반영해 월 이동과 충돌하지 않음).
  const [syncedUrlMonth,setSyncedUrlMonth]=useState(urlMonth);
  if(urlMonth!==syncedUrlMonth){setSyncedUrlMonth(urlMonth);if(urlMonth&&urlMonth!==month){setExpandedParts(new Set(DEFAULT_EXPANDED_PAYROLL_PARTS));setMonth(urlMonth)}}

  return <Container noPaddingTop><section style={styles.page}>
    <div style={styles.monthHeader}><button type="button" style={styles.monthButton} onClick={()=>moveMonth(-1)} aria-label={vi?"Tháng trước":"이전 달"}>‹</button><div style={styles.monthTitle}>{monthText(month,attendance.monthFormat)}</div><button type="button" style={styles.monthButton} onClick={()=>moveMonth(1)} aria-label={vi?"Tháng sau":"다음 달"}>›</button></div>
    {overview&&<><PayrollDashboardSummary summary={dashboardSummary} paymentBatch={overview.paymentBatch} lang={lang}/>{overview.employees.length>0&&<PayrollDashboardFilters value={filter} counts={reviewWork?filterCounts:{...filterCounts,review:null}} lang={lang} onChange={changeFilter}/>}</>}
    {overview?.accountingState === "available" && overview.month === month && month !== "2026-10" && overview.paymentBatch?.status !== "completed" && <PayrollAccountingConfirm
      key={`accounting:${writeKey}`} storageScope={writeKey} month={month} employees={overview.employees} lang={lang}
      locked={overviewUnreliable} refresh={refresh} requestWrite={requestWrite} />}
    {overview?.accountingState === "unknown" && overview.month === month && <p role="alert" style={styles.error}>{vi ? "Chưa đọc được trạng thái xác nhận kế toán. Tạm khóa chi trả lương; kết quả tính lương vẫn hiển thị." : "회계 확정 상태를 읽지 못했습니다. 급여 산정은 볼 수 있지만 지급은 잠시 막습니다."}</p>}
    {overview?.monthClosed && overview.month === month && month !== "2026-10" && <BulkPayrollPayment
      key={writeKey} storageScope={writeKey} month={month} employees={overview.employees} lang={lang}
      locked={overviewUnreliable} refresh={refresh} requestWrite={requestWrite} />}
    <WorkBannerGroup key={month} lang={lang} items={[
      // While one is approved here, the last list stays in place without its count, which is not known then.
      overviewUnreliable && approvingHere && monthReview ? { id: "payroll-review", kind: "pending", title: reviewTitle, details: reviewList(monthReview) }
      : !overviewUnreliable && (reviewWork
        ? { id: "payroll-review", kind: "pending", title: reviewTitle, count: reviewWork.rows.length, countSuffix: vi ? " người" : "명",
          description: reviewWork.rows.some(row => row.taxReview) ? (vi ? "Thuế chưa xác định, không phải 0₫." : "확인 전 세액은 0₫이 아니라 미확정입니다.") : undefined,
          details: reviewList(reviewWork) }
        // Nobody can be counted, but the extra work that is known stays within reach.
        : { id: "payroll-review", kind: "info", title: reviewUnavailable, details: extraWork && extraWork.size > 0 ? reviewList({ commonTax: [], rows: listedEmployees.filter(({ userId }) => extraWork.has(userId))
          .map(employee => ({ employee, codes: new Set(["PART_TIME_EXTRA_WORK_REVIEW_REQUIRED"]), dates: new Map(), taxReview: false })) }) : undefined }),
    ]} />
    {approving === view && <ExtraWorkApprovalResult result={approval.result} />}
    {extraWorkTarget?.view === view && <ExtraWorkReviewDialog key={extraWorkTarget.userId} lang={l} name={extraWorkTarget.name} userId={extraWorkTarget.userId} month={month}
      ids={extraWorkTarget.ids} request={requestWrite} isCurrent={currentView}
      onClose={({ savedIds, unsettled }) => { setExtraWorkTarget(null); if (savedIds.length > 0 || unsettled) void refresh(); }} />}
    <section style={styles.overviewSection} aria-busy={loading}>
      {workFreshness === "refresh" && !loading && !error && <div role="status" style={styles.refreshing}>
        {vi ? "Cần tải lại dữ liệu để kiểm tra lương." : "급여 검토 업무를 확인하려면 최신 자료를 다시 조회해 주세요."}{" "}
        <button type="button" style={styles.retryButton} onClick={() => void refresh()}>{vi ? "Tải lại" : "다시 조회"}</button>
      </div>}
      {error&&overview?<div role="alert" style={styles.error}><span>{error} {vi?"Dữ liệu bên dưới là lần tải trước, có thể chưa phải mới nhất. Tạm khóa thao tác chi trả lương.":"아래 자료는 마지막으로 조회된 자료로 최신이 아닐 수 있습니다. 급여 지급 조작은 잠시 중지됩니다."}</span><button type="button" style={styles.retryButton} disabled={loading} onClick={()=>void refresh()}>{vi?"Tải lại":"다시 조회"}</button></div>:loading&&overview?<div role="status" style={styles.refreshing}>{vi?"Đang tải dữ liệu mới nhất…":"최신 자료를 조회하는 중입니다…"}</div>:null}
      {loading&&!overview?<LoadingState label={overviewText.loading} variant="page"/>:error&&!overview?<div role="alert" style={styles.error}><span>{error}</span><button type="button" style={styles.retryButton} disabled={loading} onClick={()=>void refresh()}>{vi?"Tải lại":"다시 조회"}</button></div>:groups.length===0?<div style={styles.state}>{overviewText.empty}</div>:visibleGroups.length===0?<div style={styles.state}>{filter==="review"&&!reviewWork?reviewUnavailable:vi?"Không có nhân viên phù hợp với bộ lọc.":"선택한 조건에 해당하는 직원이 없습니다."}</div>:visibleGroups.map(group=><section key={group.part} style={styles.partGroup}>
        <button type="button" aria-expanded={expandedParts.has(group.part)} aria-controls={`payroll-part-${encodeURIComponent(group.part)}`} onClick={()=>togglePart(group.part)} style={{...styles.partTitle,width:"100%",minHeight:36,textAlign:"left",cursor:"pointer",borderTopWidth:0,borderRightWidth:0,borderBottomWidth:0,borderLeftWidth:4,borderLeftStyle:"solid",color:group.meta.color,background:group.meta.bg,borderLeftColor:group.meta.border}}><span>{group.meta.emoji}</span><span>{partLabel(l,group.part)}</span><span style={styles.partCount}>{filter==="all"?group.listed.length:`${group.visibleEmployees.length} / ${group.listed.length}`}</span><span aria-hidden="true">{expandedParts.has(group.part)?"⌃":"⌄"}</span></button>
        <div id={`payroll-part-${encodeURIComponent(group.part)}`} hidden={!expandedParts.has(group.part)}><EmployeeLevelDisabledBadgeScope><div style={styles.staffList}>{group.visibleEmployees.map(employee=><CompensationCard key={employee.userId} employee={employee} nameMarked={Boolean(overview?.displayNames?.[employee.userId])} expanded={expandedUserId===employee.userId} toggle={()=>setExpandedUserId(expandedUserId===employee.userId?null:employee.userId)} lang={lang} month={month} asOfDate={overview?.asOfDate} future={overview?.future===true} monthClosed={overview?.monthClosed===true} refresh={refresh} requestWrite={requestWrite} currentView={currentView} paymentLocked={overviewUnreliable} mealAllowanceEligible={mealAllowanceEligibleUserIds.has(employee.userId)} attendanceBonusEligible={attendanceBonusEligibleUserIds.has(employee.userId)}/>)}</div></EmployeeLevelDisabledBadgeScope></div>
        {group.part!=="owner"&&<CombinedPartTotal employees={group.employees} lang={lang} partName={partLabel(l,group.part)} future={overview?.future===true}/>}
      </section>)}
    </section>
    {overview?.monthClosed&&overview.summary&&overview.employees.length>0&&(overview.accountingState==="available"||overview.paymentBatch)&&<PayrollStatusTotals employees={overview.employees} summary={overview.summary} batch={overview.paymentBatch} lang={lang}/>}
    {overview&&<InsuranceSummaryCard taxUndetermined={overview.future?0:overview.employees.filter(employee=>employee.tax?.status==="requires_review"&&employee.payment?.payment_status!=="paid").length} current={overview.future?null:overview.summary} projected={overview.projectedSummary} mealAllowancePolicyMissing={overview.mealAllowancePolicyMissing} lang={lang}/>}
  </section></Container>;
}

  function InsuranceSummaryCard({taxUndetermined,current,projected,mealAllowancePolicyMissing,lang}:{taxUndetermined:number;current:InsuranceSummary|null;projected:ProjectedSummaryWithMeal|null;mealAllowancePolicyMissing:boolean;lang:"ko"|"vi"}){const t=payrollOverviewText[lang];const table=payrollCostTableText[lang];const amount=(summary:InsuranceSummary|null,key:keyof InsuranceSummary)=>summary?formatVnd(summary[key]):"—";return <section style={styles.summaryCard}><div style={costStyles.grid} role="table" aria-label={t.companyCost}><div style={{...costStyles.cell,...costStyles.header,...costStyles.descriptionHeader}} role="columnheader">{table.description}</div><div style={{...costStyles.cell,...costStyles.header}} role="columnheader">{table.current}</div><div style={{...costStyles.cell,...costStyles.header}} role="columnheader">{table.projected}</div><CostGroup title={table.payrollGroup}/><CostRow label={table.preInsurancePayout} fullLabel={t.preInsurancePayout} current={amount(current,"totalPreInsurancePayoutAmount")} projected={amount(projected,"totalPreInsurancePayoutAmount")}/><CostRow label={table.employeeInsuranceDeduction} fullLabel={t.employeeInsuranceDeduction} current={amount(current,"totalEmployeeInsuranceDeductionAmount")} projected={amount(projected,"totalEmployeeInsuranceDeductionAmount")}/><CostRow label={table.employeePitDeduction} fullLabel={t.employeePitDeduction} current={amount(current,"totalEmployeePitDeductionAmount")} projected={amount(projected,"totalEmployeePitDeductionAmount")}/><CostRow label={table.advance} fullLabel={t.advance} current={amount(current,"totalAdvanceAmount")} projected={amount(projected,"totalAdvanceAmount")}/><CostRow label={table.netPayout} fullLabel={t.netPayout} current={amount(current,"totalNetAmount")} projected={amount(projected,"totalNetAmount")} emphasis="net"/><CostGroup title={table.companyGroup}/><CostRow label={table.mealAllowance} fullLabel={t.mealAllowance} current={amount(current,"mealAllowanceAmount")} projected={amount(projected,"mealAllowanceAmount")}/><CostRow label={table.employerInsurance} fullLabel={t.employerInsurance} current={amount(current,"totalEmployerInsuranceAmount")} projected={amount(projected,"totalEmployerInsuranceAmount")}/><CostRow label={table.directorInsurance} fullLabel={t.directorInsurance} current={amount(current,"directorInsuranceAmount")} projected={amount(projected,"directorInsuranceAmount")}/><CostRow label={table.companyPit} fullLabel={t.companyPit} current={amount(current,"totalCompanyPitAmount")} projected={amount(projected,"totalCompanyPitAmount")}/><CostRow label={table.insuranceRemittance} fullLabel={t.insuranceRemittance} current={amount(current,"totalInsuranceRemittanceAmount")} projected={amount(projected,"totalInsuranceRemittanceAmount")}/><CostRow label={table.companyCost} fullLabel={t.companyCost} current={amount(current,"totalCompanyCostAmount")} projected={amount(projected,"totalCompanyCostAmount")} emphasis="total"/></div><small style={costStyles.help}>{table.projectionHelp}{projected?.partial?` ${table.partialProjection} (${projected.includedEmployeeCount}/${projected.includedEmployeeCount+projected.unavailableEmployeeCount})`:projected?"":` ${table.unavailableProjection}`}</small>{taxUndetermined>0||(projected?.taxUndeterminedEmployeeCount??0)>0?<small role="note" style={costStyles.mealAllowanceWarning}>{table.taxUndetermined} ({Math.max(taxUndetermined,projected?.taxUndeterminedEmployeeCount??0)})</small>:null}<small style={costStyles.help}>{table.mealAllowanceProjectionHelp}</small>{mealAllowancePolicyMissing?<small role="alert" style={costStyles.mealAllowanceWarning}>{table.mealAllowancePolicyMissing}</small>:null}</section>}
function CostGroup({title}:{title:string}){return <div role="rowheader" style={costStyles.group}>{title}</div>}
function CostRow({label,fullLabel,current,projected,emphasis}:{label:string;fullLabel:string;current:string;projected:string;emphasis?:"net"|"total"}){return <><div style={{...costStyles.cell,...costStyles.label,...(emphasis?costStyles.emphasisLabel:{})}} role="cell" title={fullLabel} aria-label={fullLabel}>{label}</div><div style={{...costStyles.cell,...costStyles.number,...(emphasis==="net"?costStyles.net:{}),...(emphasis==="total"?costStyles.total:{})}} role="cell">{current}</div><div style={{...costStyles.cell,...costStyles.number,...(emphasis==="net"?costStyles.net:{}),...(emphasis==="total"?costStyles.total:{})}} role="cell">{projected}</div></>}

const costStyles={grid:{display:"grid",gridTemplateColumns:"minmax(0,32%) minmax(0,34%) minmax(0,34%)",minWidth:0,borderRadius:9,overflow:"hidden",border:"1px solid #dbeafe",background:"#fff"},cell:{minWidth:0,padding:"7px 5px",borderBottom:"1px solid #e5e7eb",fontSize:10.5,lineHeight:1.25},header:{background:"#f8fafc",fontWeight:900,textAlign:"center",color:"#475569"},descriptionHeader:{textAlign:"left"},number:{textAlign:"right",whiteSpace:"nowrap",fontVariantNumeric:"tabular-nums",fontSize:10.5},group:{gridColumn:"1 / -1",padding:"7px 5px",background:"#eff6ff",borderBottom:"1px solid #bfdbfe",fontSize:10.5,fontWeight:900,color:"#334155"},label:{color:"#475569",overflowWrap:"anywhere"},emphasisLabel:{fontWeight:900,color:"#1e3a8a"},net:{fontWeight:900,color:"#1d4ed8",background:"#f8fbff"},total:{fontWeight:950,color:"#0f172a",background:"#dbeafe"},help:{color:"#64748b",fontSize:10,lineHeight:1.4},mealAllowanceWarning:{display:"block",marginTop:2,padding:"6px 7px",borderRadius:8,background:"#fffbeb",color:"#92400e",fontSize:10.5,lineHeight:1.4}} satisfies Record<string,CSSProperties>;
const styles={page:{display:"grid",gap:14,paddingBottom:32,minWidth:0},monthHeader:{display:"grid",gridTemplateColumns:"36px minmax(0,1fr) 36px",alignItems:"center",gap:8,marginTop:8,minWidth:0},monthButton:{height:34,borderRadius:10,border:"1px solid #d1d5db",background:"#fff",fontSize:20,fontWeight:900},monthTitle:{textAlign:"center",fontSize:16,fontWeight:900},overviewSection:{display:"grid",gap:12,minWidth:0},state:{padding:20,border:"1px solid #e5e7eb",borderRadius:14,background:"#fff",textAlign:"center",color:"#6b7280",fontSize:13},error:{display:"grid",gap:8,padding:12,borderRadius:10,background:"#fef2f2",color:"#b91c1c",fontSize:13,lineHeight:1.45},retryButton:{justifySelf:"start",minHeight:34,padding:"6px 12px",border:"1px solid #fca5a5",borderRadius:9,background:"#fff",color:"#b91c1c",fontSize:12,fontWeight:800},refreshing:{padding:"6px 10px",borderRadius:9,background:"#f8fafc",color:"#64748b",fontSize:12,textAlign:"center"},partGroup:{display:"grid",gap:6,minWidth:0},partTitle:{display:"flex",alignItems:"center",gap:6,borderRadius:10,padding:"7px 9px",fontSize:13,fontWeight:900},partCount:{marginLeft:"auto",fontSize:11,opacity:.75},staffList:{display:"grid",gap:6,minWidth:0},summaryCard:{display:"grid",gap:7,width:"100%",minWidth:0,boxSizing:"border-box",overflow:"hidden",padding:12,border:"1px solid #bfdbfe",borderRadius:12,background:"#eff6ff"}} satisfies Record<string,CSSProperties>;
