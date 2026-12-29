import "server-only";

import { supabaseServer } from "@/lib/supabase/server";
import { loadPayrollMonthSnapshot, payrollMonthDates, resolvePayrollOverviewPeriod } from "@/lib/payroll/monthly-run";
import { buildPayrollOverviewEmployee, buildPayrollOverviewSummary, type PayrollMonthlyAdjustment } from "@/lib/payroll/overview";
import { buildPayrollOverviewProjectedSummary } from "@/lib/payroll/overview-projection";
import { loadMonthlyAttendanceStandings } from "@/lib/attendance/monthly-standing-server";
import { loadEarlyLeaveReviewContexts, type EarlyLeaveReviewContextsRead } from "@/lib/attendance/early-leave-review-server";
import { loadAttendanceBonusVersions } from "@/lib/payroll/attendance-bonus-server";
import { isAttendanceBonusIconTarget, qualifiesForAttendanceBonus, selectAttendanceBonusEligibilityAt, selectAttendanceBonusPolicyAt } from "@/lib/payroll/attendance-bonus";
import { isClosedPayrollMonth } from "@/lib/payroll/payment-period";
import type { PayrollStoreSettingTimelineRead } from "@/lib/payroll/store-setting-timeline";
import { PAYROLL_RUN_ENGINE_VERSION } from "@/lib/payroll/monthly-run";
import type { PayrollOverviewPeriod } from "@/lib/payroll/overview-period";
import { loadPayrollTaxVersions } from "@/lib/payroll/tax-server";

export type PayrollMonthSnapshot = Awaited<ReturnType<typeof loadPayrollMonthSnapshot>>;

export async function loadPayrollOverview(month: string,options?:{userId?:number;onSnapshotReady?:(input:{snapshot:PayrollMonthSnapshot;period:PayrollOverviewPeriod})=>void}) {
  const taxVersionsPromise=loadPayrollTaxVersions(month,options?.userId);
  const adjustmentQuery=supabaseServer.from("payroll_monthly_adjustments").select("id,user_id,kind,category,amount,business_date,reason,note,source_type,source_key,created_at,cancelled_at,cancelled_by,cancellation_reason").eq("payroll_month",`${month}-01`).order("id");
  const adjustmentPromise=Promise.resolve(options?.userId===undefined?adjustmentQuery:adjustmentQuery.eq("user_id",options.userId));
  void adjustmentPromise.catch(()=>undefined);
  const period=await resolvePayrollOverviewPeriod(month);
  // Shared attendance_records read for snapshot+standing — ONLY when
  // calculationEndDate is non-null (current/completed period). In that case
  // both loaders' own query construction reduces to the exact same
  // gte(monthStart).lte(calculationEndDate) with the same columns/userId
  // filter (proved in the Phase 2 audit), so one read safely serves both.
  // Started here, right after period resolves — same moment snapshot/standing
  // would otherwise each start their own — and handed to both as an
  // unresolved promise so neither loader waits on the other; each still
  // awaits it alongside its own other queries in its own Promise.all.
  //
  // For calculationEndDate === null (future month), attendancePromise stays
  // undefined on purpose: snapshot and standing fall back to their existing,
  // independently-shaped queries exactly as before this change. Their future-
  // month query shapes are NOT identical (see monthly-run.ts / monthly-
  // standing-server.ts), so they must not be unified here.
  const attendancePromise=period.calculationEndDate?Promise.resolve((()=>{
    const query=supabaseServer.from("attendance_records").select("id,user_id,status,work_date,check_in_at,check_out_at,late_minutes,early_leave_minutes,work_minutes,note,approval_status,updated_at").gte("work_date",`${month}-01`).lte("work_date",period.calculationEndDate as string);
    return options?.userId===undefined?query:query.eq("user_id",options.userId);
  })()):undefined;
  if(attendancePromise)void attendancePromise.catch(()=>undefined);
  // Shared store_setting_versions read, same approach as attendancePromise.
  // lastDate is derived exactly as both loaders derive theirs; when there is no
  // date to calculate neither loader reads settings, so nothing is started here.
  const settingLastDate=period.calculationEndDate?payrollMonthDates(month).filter(date=>date<=(period.calculationEndDate as string)).at(-1):undefined;
  const settingTimelineRead:PayrollStoreSettingTimelineRead|undefined=settingLastDate?{lastDate:settingLastDate,promise:Promise.resolve(supabaseServer.from("store_setting_versions").select("id,revision,effective_from_business_date,store_attendance_policies(late_grace_minutes,early_leave_grace_minutes),store_business_hours(weekday,is_closed,open_time,close_time)").eq("state","active").lte("effective_from_business_date",settingLastDate).order("effective_from_business_date",{ascending:true}).order("id",{ascending:true}))}:undefined;
  if(settingTimelineRead)void settingTimelineRead.promise.catch(()=>undefined);
  // Shared attendance_early_leave_contexts_v1 read over the same date range. Whether
  // the RPC runs at all stays decided inside loadEarlyLeaveReviewContexts.
  const earlyLeaveContextsRead:EarlyLeaveReviewContextsRead|undefined=settingLastDate?{start:`${month}-01`,end:settingLastDate,userId:options?.userId,promise:loadEarlyLeaveReviewContexts(`${month}-01`,settingLastDate,options?.userId)}:undefined;
  if(earlyLeaveContextsRead)void earlyLeaveContextsRead.promise.catch(()=>undefined);
  const snapshotPromise=loadPayrollMonthSnapshot(month,{calculationEndDate:period.calculationEndDate,userId:options?.userId,attendancePromise,settingTimelineRead,earlyLeaveContextsRead});
  // Fires as soon as snapshot resolves successfully — before standing/bonus/
  // adjustments are awaited below — so a caller (the overview route) can
  // start snapshot-only work (meal allowance) without waiting for the rest
  // of this function. Never fires on a snapshot failure: the .then() has no
  // onRejected branch, so a rejected snapshotPromise skips straight past it
  // and is still surfaced normally by the Promise.all await below. The
  // derived .then() chain gets its own no-op .catch() purely to avoid an
  // unhandled-rejection warning on that (separate, unused) chain — the
  // original snapshotPromise's rejection is untouched and still propagates.
  const onSnapshotReady=options?.onSnapshotReady;
  if(onSnapshotReady){void snapshotPromise.then(snapshot=>{onSnapshotReady({snapshot,period});}).catch(()=>undefined);}
  const attendanceStandingPromise=loadMonthlyAttendanceStandings(month,{period,userId:options?.userId,attendancePromise,settingTimelineRead,earlyLeaveContextsRead});
  const bonusVersionsPromise=snapshotPromise.then(snapshot=>
    loadAttendanceBonusVersions(month,snapshot.employees.map(employee=>employee.userId)),
  );
  const [snapshot,adjustmentResult,attendanceStanding,bonusVersions,taxVersions]=await Promise.all([
    snapshotPromise,
    adjustmentPromise,
    attendanceStandingPromise,
    bonusVersionsPromise,
    taxVersionsPromise,
  ]);
  if(adjustmentResult.error)throw new Error("PAYROLL_ADJUSTMENT_READ_FAILED");
  const adjustmentLedgerByUser=new Map<number,PayrollMonthlyAdjustment[]>();
  for(const row of adjustmentResult.data??[]){const list=adjustmentLedgerByUser.get(Number(row.user_id))??[];list.push({id:Number(row.id),kind:row.kind as PayrollMonthlyAdjustment["kind"],category:String(row.category),amount:Number(row.amount),businessDate:String(row.business_date),reason:String(row.reason),note:row.note?String(row.note):null,sourceType:row.source_type==="sales_menu_incentive"?"sales_menu_incentive":"manual",sourceKey:row.source_key?String(row.source_key):null,createdAt:String(row.created_at),cancelledAt:row.cancelled_at?String(row.cancelled_at):null,cancelledBy:row.cancelled_by==null?null:Number(row.cancelled_by),cancellationReason:row.cancellation_reason?String(row.cancellation_reason):null});adjustmentLedgerByUser.set(Number(row.user_id),list);}
  const adjustmentsByUser=new Map([...adjustmentLedgerByUser].map(([userId,rows])=>[userId,rows.filter(row=>!row.cancelledAt)]));
  const userById=new Map(snapshot.context.users.map(user=>[user.id,user]));
  const contractsByUser=new Map<number,typeof snapshot.context.contracts>();
  for(const contract of snapshot.context.contracts){const list=contractsByUser.get(contract.userId)??[];list.push(contract);contractsByUser.set(contract.userId,list);}
  const rawByUser=new Map(snapshot.employees.map(employee=>[employee.userId,employee]));
  const attendanceUsersById=new Map(attendanceStanding.users.map(user=>[Number(user.id),user]));
  const bonusPolicy=selectAttendanceBonusPolicyAt(bonusVersions.policies,month);
  const attendanceBonusEligibleUserIds:number[]=[];
  for(const employee of snapshot.employees){
    const standing=attendanceStanding.standings.get(employee.userId);
    const attendanceUser=attendanceUsersById.get(employee.userId);
    const eligibility=selectAttendanceBonusEligibilityAt(bonusVersions.eligibilityByUser.get(employee.userId)??[],month);
    if(isAttendanceBonusIconTarget({eligibility,policy:bonusPolicy,attainableWorkDays:attendanceStanding.attainableWorkDays.get(employee.userId)}))attendanceBonusEligibleUserIds.push(employee.userId);
    if(standing&&bonusPolicy&&qualifiesForAttendanceBonus({monthClosed:isClosedPayrollMonth(month),attendanceTrackingEnabled:attendanceUser?.attendance_tracking_enabled===true,policy:bonusPolicy,eligibility,standing})){
      employee.items.push({itemType:"automatic",category:"attendance_bonus",direction:"addition",amount:bonusPolicy.bonusAmount,originalAmount:bonusPolicy.bonusAmount,businessDate:null,description:"개근 보너스",taxTreatment:"taxable_compensation",taxReviewCode:null,sourceSnapshot:{policyVersionId:bonusPolicy.id,policyRevision:bonusPolicy.revision,eligibilityVersionId:eligibility?.id??null,eligibilityRevision:eligibility?.revision??null,payrollMonth:month,policyEffectiveMonth:bonusPolicy.effectiveMonth,eligibilityEffectiveMonth:eligibility?.effectiveMonth??null,minimumActualWorkdays:bonusPolicy.minimumActualWorkdays,allowedLateCount:bonusPolicy.allowedLateCount,allowedEarlyLeaveCount:bonusPolicy.allowedEarlyLeaveCount,bonusAmount:bonusPolicy.bonusAmount,actualWorkDays:standing.actualWorkDays,lateCount:standing.lateCount,earlyLeaveCount:standing.earlyLeaveCount,unauthorizedAbsenceCount:standing.unauthorizedAbsenceCount,blockingCount:standing.blockingCount,engineVersion:PAYROLL_RUN_ENGINE_VERSION}});
    }
  }
  const employees=snapshot.employees.flatMap(employee=>{const user=userById.get(employee.userId);return user?[buildPayrollOverviewEmployee({employee,user,contracts:contractsByUser.get(employee.userId)??[],adjustments:adjustmentsByUser.get(employee.userId)??[],taxPolicy:taxVersions.currentPolicy,taxSetting:taxVersions.currentByUser.get(employee.userId)??null,period})]:[];});
  for(const employee of employees){employee.attendanceStanding=attendanceStanding.standings.get(employee.userId)??null;}
  const directorInsuranceAmount=Number(((snapshot.sourceSnapshot.insuranceSettings as {director?:{calculatedAmount?:number}}|undefined)?.director?.calculatedAmount)??0);
  return {period,snapshot,employees,rawByUser,adjustmentLedgerByUser,attendanceBonusEligibleUserIds,directorInsuranceAmount,summary:buildPayrollOverviewSummary(employees,directorInsuranceAmount),projectedSummary:buildPayrollOverviewProjectedSummary(employees,directorInsuranceAmount)};
}
