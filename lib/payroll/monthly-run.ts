import "server-only";
import { loadEarlyLeaveReviewContexts, type EarlyLeaveReviewContext, type EarlyLeaveReviewContextsRead } from "@/lib/attendance/early-leave-review-server";

import { supabaseServer } from "@/lib/supabase/server";
import { normalizeAttendanceDayFacts } from "./attendance-facts";
import { mapContract, mapSchedule } from "./db-mappers";
import { getEmployeeLevelInfo } from "@/lib/employee-level/server";
import type { EmployeeLevelProgramVersion } from "@/lib/employee-level/types";
import { calculateCompensatedPayrollRates } from "./compensation";
import { EMPLOYEE_LEVEL_VERSION_SELECT, levelUserFieldsFromVersion, selectEmployeeLevelProgramVersionsForDates } from "@/lib/employee-level/version-selection";
import { applyUnifiedPayrollWorkPolicy as applyPayrollWorkPolicy, calculatePayrollRates, selectUnifiedRecognizedMinutes } from "./work-policy";
import { isPayrollUserCandidate } from "./eligibility";
import type { PayrollContract, WorkScheduleVersion } from "./types";
import { buildEmployeeInsuranceSnapshot, calculateDirectorEmployeeInsurance, calculateDirectorInsurance, selectInsuranceSetting, type PayrollInsuranceGlobalSettings, type PayrollInsuranceSettingVersion } from "./insurance";
import { calculateLatePenalty, calculateTimePenalty, calculateUnauthorizedAbsencePenalty, TIME_PENALTY_BLOCK_MINUTES, type PayrollPenaltySettings } from "./penalties";
import { getPayrollOverviewPeriod } from "./overview-period";
import { addStoreDays, calculateStoreBusinessDate } from "@/lib/store-settings/business-time-core";
import { isMissingAttendanceCandidateDate } from "./missing-attendance";
import { calculateFixedMonthlyPayroll } from "./fixed-monthly";
import { firstMonthEvidence, firstMonthPolicyApplies, firstMonthPolicyProblem, type FirstMonthPolicy } from "./first-month-proration";
import { loadFirstMonthPolicies } from "./first-month-proration-server";
import { resolvePayrollAttendancePolicyByDate, type PayrollStoreSettingTimelineRow } from "./store-setting-timeline";
import type { PayrollStoreSettingTimelineRead } from "./store-setting-timeline";
import { payrollTaxReviewCodeForItem, payrollTaxTreatmentForItem, type PayrollTaxTreatment } from "./tax";
import { calculatePartTimeExtraWork, isExtraWorkEligible, partTimeExtraWorkDecisionEffect, type PartTimeExtraWorkCandidate, type PartTimeExtraWorkDecision } from "./part-time-extra-work";
import { classifyPayrollAttendanceSource } from "./source-facts/attendance";
import { calculateHolidayWorkPremiumAmount } from "./holiday-premium";
import { loadPayrollHolidayPremiumPoliciesForMonth, type PayrollHolidayPremiumPolicy } from "@/lib/store-settings/holidays-server";

// v11 (2026-09): 실제 인정근무의 일자별 base_work는 유지하고, BABA premium holiday의
// effective multiplier 중 기본 100%를 초과하는 부분만 별도 holiday_work_premium addition으로 지급한다.
// v9 (2026-09): v8 기본급·지각·조퇴 정책을 유지하면서, 추가근무 승인을 근태 기반 계약 전체로
// 확장하고 하루 합산 30분 이상만 전 시간을 별도 addition으로 처리한다.
// v8: 기본급을 정상근무일 1일 전액으로 고정하고, 지각·조퇴를 기본급과 분리된
// 30분 단위 deduction(late_deduction / early_leave_deduction)으로 처리. 수동 지각 정상화는
// 지각 패널티 면제가 아니라 "정상근무일 인정"으로 의미 변경(패널티는 effective 지각분 기준 유지).
// v12: one compensated day-rate path and date-effective level-program evidence.
export const PAYROLL_RUN_ENGINE_VERSION = "monthly-payroll-v12";
export const PAYROLL_RUN_START_MONTH = "2026-07";

export const CRITICAL_WARNING_CODES = [
  "FIRST_MONTH_POLICY_REVIEW_REQUIRED",
  "NO_PAYROLL_CONTRACT", "MISSING_CHECK_IN", "MISSING_CHECK_OUT", "INVALID_TIME_RANGE",
  "SCHEDULE_HISTORY_UNAVAILABLE", "PENDING_LEAVE_APPROVAL", "LEAVE_PAYROLL_TREATMENT_UNSPECIFIED",
  "CONTRACT_OVERLAP", "CALCULATION_FAILED",
  "STORED_STATUS_POLICY_MISMATCH", "STORED_LATE_MINUTES_MISMATCH",
  "STORED_EARLY_LEAVE_MINUTES_MISMATCH", "STORED_WORK_MINUTES_MISMATCH",
  "LATE_POLICY_REVIEW", "EARLY_LEAVE_POLICY_REVIEW", "EARLY_LEAVE_REVIEW_REQUIRED",
  "EMPLOYEE_LEVEL_BASE_DATE_REQUIRED", "INVALID_HOURLY_STANDARD_HOURS",
  "PART_TIME_EXTRA_WORK_REVIEW_REQUIRED", "PART_TIME_EXTRA_WORK_DECISION_STALE",
] as const;
const BLOCKING_WARNING_CODES=new Set<string>(["FIRST_MONTH_POLICY_REVIEW_REQUIRED","EARLY_LEAVE_REVIEW_REQUIRED","NO_PAYROLL_CONTRACT","MISSING_CHECK_IN","MISSING_CHECK_OUT","INVALID_TIME_RANGE","SCHEDULE_HISTORY_UNAVAILABLE","CONTRACT_OVERLAP","CALCULATION_FAILED","EMPLOYEE_LEVEL_BASE_DATE_REQUIRED","INVALID_HOURLY_STANDARD_HOURS","PART_TIME_EXTRA_WORK_REVIEW_REQUIRED","PART_TIME_EXTRA_WORK_DECISION_STALE"]);
const ACTIONABLE_WARNING_CODES=new Set<string>(["PENDING_LEAVE_APPROVAL","LEAVE_PAYROLL_TREATMENT_UNSPECIFIED"]);

type CriticalWarning = typeof CRITICAL_WARNING_CODES[number];
export type PayrollSnapshotUserRow={id:number;name:string|null;full_name:string|null;username:string;is_active:boolean;role:string;part:string|null;position:string|null;birth_date:string|null;hire_date:string|null;termination_date:string|null;is_system_account:boolean;payroll_eligible_override:boolean|null;level_program_enabled:boolean|null;level_base_date_override:string|null;level_base_mode?:string|null;level_salary_raise_enabled?:boolean|null;levelProgramVersion?:EmployeeLevelProgramVersion};
export type AttendanceRow={id:number;user_id:number;status:string;work_date:string;check_in_at:string|null;check_out_at:string|null;late_minutes:number|null;early_leave_minutes:number|null;work_minutes:number|null;note?:string|null;approval_status:string|null;updated_at:string|null};
type AutoCategory="base_work"|"paid_leave"|"overtime"|"part_time_extra_work"|"holiday_work_premium"|"late_deduction"|"early_leave_deduction"|"unauthorized_absence_deduction"|"insurance_employee_deduction";
export type PayrollRunItemInput={itemType:"automatic"|"manual"|"review_adjustment";category:AutoCategory|string;direction:"addition"|"deduction";amount:number;originalAmount:number|null;businessDate:string|null;description:string;taxTreatment:PayrollTaxTreatment;taxReviewCode:string|null;sourceSnapshot:Record<string,unknown>};
export type PayrollRunReviewInput={warningCode:CriticalWarning;reviewLevel:"blocking"|"actionable"|"advisory";businessDate:string|null;sourceSnapshot:Record<string,unknown>};
export type PayrollRunEmployeeInput={userId:number;employeeName:string;contractSnapshot:PayrollContract[];attendanceSnapshot:Record<string,unknown>;insuranceSnapshot:ReturnType<typeof buildEmployeeInsuranceSnapshot>;recognizedWorkdays:number;recognizedMinutes:number;lateMinutes:number;earlyLeaveMinutes:number;overtimeCandidateMinutes:number;partTimeExtraWork:PartTimeExtraWorkCandidate[];items:PayrollRunItemInput[];reviews:PayrollRunReviewInput[]};
type ExtraWorkStoreSetting={id:number;revision:number;openTime:string;closeTime:string};
type BatchInput={firstMonthPolicies?:Map<number,FirstMonthPolicy>;levelProgramsByDate?:Map<string,Map<number,EmployeeLevelProgramVersion>>;month:string;dates:string[];users:PayrollSnapshotUserRow[];attendance:AttendanceRow[];lateNormalizedRecordIds:Set<number>;earlyLeaveContexts?:Map<number,EarlyLeaveReviewContext>;contracts:PayrollContract[];schedules:WorkScheduleVersion[];settingsByDate:Map<string,{revision:number|null;lateGraceMinutes:number;earlyLeaveGraceMinutes:number}>;extraWorkSettingsByDate:Map<string,ExtraWorkStoreSetting>;holidayPremiumByDate:Map<string,PayrollHolidayPremiumPolicy>;decisionsByAttendanceId:Map<number,PartTimeExtraWorkDecision>;insuranceVersionsByUser:Map<number,PayrollInsuranceSettingVersion[]>;insuranceGlobal:PayrollInsuranceGlobalSettings;penaltySettings:PayrollPenaltySettings};

export function validPayrollMonth(value:string|null){return value&&/^\d{4}-(0[1-9]|1[0-2])$/.test(value)?value:null;}
export function isOfficialPayrollMonth(month:string){return month>=PAYROLL_RUN_START_MONTH;}
export function payrollMonthDates(month:string){const[y,m]=month.split("-").map(Number);const count=new Date(Date.UTC(y,m,0)).getUTCDate();return Array.from({length:count},(_,index)=>`${month}-${String(index+1).padStart(2,"0")}`);}
export async function resolvePayrollOverviewPeriod(month: string) {
  const now = new Date();
  const { data, error } = await supabaseServer.rpc("store_business_date_for_timestamp_v1", { p_timestamp: now.toISOString() });
  const currentBusinessDate = !error && typeof data === "string" ? data : calculateStoreBusinessDate(now);
  return getPayrollOverviewPeriod(month, addStoreDays(currentBusinessDate, -1), currentBusinessDate);
}
function activeOn<T extends{effectiveFrom:string;effectiveTo:string|null}>(rows:T[],date:string){return rows.filter(row=>row.effectiveFrom<=date&&(!row.effectiveTo||row.effectiveTo>date));}
function intersectsMonth(row:{effectiveFrom:string;effectiveTo:string|null},start:string,endExclusive:string){return row.effectiveFrom<endExclusive&&(!row.effectiveTo||row.effectiveTo>start);}
function employeeName(user:PayrollSnapshotUserRow){return user.name||user.full_name||user.username;}
function vnd(value:number){return Math.round(value);}
function item(category:AutoCategory,direction:"addition"|"deduction",amount:number,date:string|null,description:string,sourceSnapshot:Record<string,unknown>):PayrollRunItemInput{const normalizedAmount=vnd(Math.max(0,amount));const taxTreatment=payrollTaxTreatmentForItem(category,direction,normalizedAmount,sourceSnapshot);const taxReviewCode=payrollTaxReviewCodeForItem(category,direction,normalizedAmount,sourceSnapshot);return{itemType:"automatic",category,direction,amount:normalizedAmount,originalAmount:normalizedAmount,businessDate:date,description,taxTreatment,taxReviewCode,sourceSnapshot};}
function holidayPremiumItem(input:{holiday:PayrollHolidayPremiumPolicy;contract:PayrollContract;baseWorkAmount:number;recognizedMinutes:number;attendanceRecordId:number|null;schedule:WorkScheduleVersion;compensationSnapshot:Record<string,unknown>;attendanceSource?:"recalculated"|"stored"}){
  const premiumAmount=calculateHolidayWorkPremiumAmount({payType:input.contract.payType,calculationBasis:input.contract.calculationBasis,baseWorkAmount:input.baseWorkAmount,effectiveMultiplier:input.holiday.effectivePayMultiplier});
  if(premiumAmount<=0)return null;
  return item("holiday_work_premium","addition",premiumAmount,input.holiday.holidayDate,input.holiday.id===null?"BABA 내부 추가수당 / Phụ cấp nội bộ BABA":"공휴일 추가수당 / Phụ cấp làm việc ngày lễ",{holidayId:input.holiday.id,holidayDate:input.holiday.holidayDate,holidayCode:input.holiday.holidayCode,holidayGroup:input.holiday.holidayGroup,holidayGroupSize:input.holiday.holidayGroupSize,isPaidHoliday:input.holiday.isPaidHoliday,isEmployerSelected:input.holiday.isEmployerSelected,internalPayMultiplier:input.holiday.internalPayMultiplier,effectiveMultiplier:input.holiday.effectivePayMultiplier,premiumMultiplier:input.holiday.effectivePayMultiplier-1,premiumCalculationBaseAmount:input.baseWorkAmount,premiumAmount,attendanceRecordId:input.attendanceRecordId,recognizedMinutes:input.recognizedMinutes,contractId:input.contract.id,contractRevision:input.contract.revision,payType:input.contract.payType,calculationBasis:input.contract.calculationBasis,scheduleVersionId:input.schedule.id,scheduleRevision:input.schedule.revision,attendanceSource:input.attendanceSource??"recalculated",engineVersion:PAYROLL_RUN_ENGINE_VERSION,...input.compensationSnapshot});
}
function review(warningCode:CriticalWarning,businessDate:string|null,sourceSnapshot:Record<string,unknown>,reviewLevel?:PayrollRunReviewInput["reviewLevel"]):PayrollRunReviewInput{return{warningCode,reviewLevel:reviewLevel??(BLOCKING_WARNING_CODES.has(warningCode)?"blocking":ACTIONABLE_WARNING_CODES.has(warningCode)?"actionable":"advisory"),businessDate,sourceSnapshot};}
function isCritical(code:string):code is CriticalWarning{return(CRITICAL_WARNING_CODES as readonly string[]).includes(code);}

export function selectPayrollUsers(input:{users:PayrollSnapshotUserRow[];attendance:AttendanceRow[];contracts:PayrollContract[];month:string}){
  const start=`${input.month}-01`;const next=new Date(`${start}T00:00:00Z`);next.setUTCMonth(next.getUTCMonth()+1);const endExclusive=next.toISOString().slice(0,10);
  const attendanceIds=new Set(input.attendance.map(row=>Number(row.user_id)));const contractIds=new Set(input.contracts.filter(row=>intersectsMonth(row,start,endExclusive)).map(row=>row.userId));
  const monthEnd=new Date(`${endExclusive}T00:00:00Z`);monthEnd.setUTCDate(monthEnd.getUTCDate()-1);const monthEndDate=monthEnd.toISOString().slice(0,10);
  return input.users.filter(user=>{
    const intersects=Boolean(user.hire_date)&&user.hire_date!<=monthEndDate&&(!user.termination_date||(user.termination_date>=start&&user.termination_date>=user.hire_date!));
    return isPayrollUserCandidate({
      user,
      employmentIntersects:intersects,
      hasAttendance:attendanceIds.has(user.id),
      hasContract:contractIds.has(user.id),
    });
  });
}

export function calculatePayrollBatch(input:BatchInput):PayrollRunEmployeeInput[]{
  const users=selectPayrollUsers(input);const attendanceByUser=new Map<number,AttendanceRow[]>();for(const row of input.attendance){const list=attendanceByUser.get(Number(row.user_id))??[];list.push(row);attendanceByUser.set(Number(row.user_id),list);}
  return users.map(user=>{try{return calculateEmployee(user,attendanceByUser.get(user.id)??[],input);}catch(error){const insuranceSnapshot=buildEmployeeInsuranceSnapshot(selectInsuranceSetting(input.insuranceVersionsByUser.get(user.id)??[],input.month),input.insuranceGlobal,user.id);const insuranceItems=insuranceSnapshot.isEnrolled?[item("insurance_employee_deduction","deduction",insuranceSnapshot.employeeDeductionAmount,null,"직원 보험 공제",{insuranceSettingVersionId:insuranceSnapshot.settingVersionId,insuranceSettingRevision:insuranceSnapshot.revision,effectiveMonth:insuranceSnapshot.effectiveMonth,insuranceBaseAmount:insuranceSnapshot.insuranceBaseAmount,employeeRateBp:insuranceSnapshot.employeeRateBp,employerRateBp:insuranceSnapshot.employerRateBp,employeeDeductionAmount:insuranceSnapshot.employeeDeductionAmount,employerContributionAmount:insuranceSnapshot.employerAmount,isDirectorInsuranceMapped:insuranceSnapshot.isDirectorInsuranceMapped,companyPaidInsuranceTaxableAmount:insuranceSnapshot.companyPaidInsuranceTaxableAmount})]:[];return{userId:user.id,employeeName:employeeName(user),contractSnapshot:[],attendanceSnapshot:{month:input.month,engineVersion:PAYROLL_RUN_ENGINE_VERSION,error:error instanceof Error?error.message:"CALCULATION_FAILED"},insuranceSnapshot,recognizedWorkdays:0,recognizedMinutes:0,lateMinutes:0,earlyLeaveMinutes:0,overtimeCandidateMinutes:0,partTimeExtraWork:[],items:insuranceItems,reviews:[review("CALCULATION_FAILED",null,{message:error instanceof Error?error.message:"CALCULATION_FAILED"})]};}});
}

function payrollUserOnDate(user:PayrollSnapshotUserRow,date:string,input:BatchInput){
  const version=input.levelProgramsByDate?.get(date)?.get(user.id);
  return version?{...user,...levelUserFieldsFromVersion(version),levelProgramVersion:version}:user;
}

function calculateEmployee(user:PayrollSnapshotUserRow,records:AttendanceRow[],input:BatchInput):PayrollRunEmployeeInput{
  const contracts=input.contracts.filter(row=>row.userId===user.id);const schedules=input.schedules.filter(row=>row.userId===user.id);const items:PayrollRunItemInput[]=[];const reviews:PayrollRunReviewInput[]=[];const days:Record<string,unknown>[]=[];const partTimeExtraWork:PartTimeExtraWorkCandidate[]=[];let recognizedMinutes=0,recognizedWorkdays=0,lateMinutes=0,earlyLeaveMinutes=0,overtimeCandidateMinutes=0;
  const recordsByDate=new Map(records.map(row=>[row.work_date,row]));
  const eligibleDates=input.dates.filter(date=>(!user.hire_date||date>=user.hire_date)&&(!user.termination_date||date<=user.termination_date));
  if(contracts.length===0)reviews.push(review("NO_PAYROLL_CONTRACT",null,{userId:user.id,month:input.month}));
  const policy=input.firstMonthPolicies?.get(user.id);
  const firstMonth=firstMonthPolicyApplies(policy,input.month,user.hire_date)?policy:undefined;
  const policyProblem=firstMonth?firstMonthPolicyProblem(firstMonth,user,contracts):null;
  if(policyProblem){
    const insuranceSnapshot=buildEmployeeInsuranceSnapshot(selectInsuranceSetting(input.insuranceVersionsByUser.get(user.id)??[],input.month),input.insuranceGlobal,user.id);
    return {userId:user.id,employeeName:employeeName(user),contractSnapshot:contracts,
      attendanceSnapshot:{month:input.month,engineVersion:PAYROLL_RUN_ENGINE_VERSION,days:[],firstMonthPolicyReview:policyProblem},
      insuranceSnapshot,recognizedWorkdays:0,recognizedMinutes:0,lateMinutes:0,earlyLeaveMinutes:0,overtimeCandidateMinutes:0,
      partTimeExtraWork:[],items:[],reviews:[review("FIRST_MONTH_POLICY_REVIEW_REQUIRED",null,{reason:policyProblem,policy:firstMonth})]};
  }
  // New-policy current-month figures are the whole month's entitlement, not elapsed-day accrual.
  const monthEnd=payrollMonthDates(input.month).at(-1)!;
  const calculationDate=firstMonth
    ? (user.termination_date&&user.termination_date<monthEnd?user.termination_date:monthEnd)
    : eligibleDates.at(-1)??input.dates.at(-1)??null;
  const fixedContractMatches=calculationDate?activeOn(contracts,calculationDate).filter(contract=>contract.calculationBasis==="fixed_monthly"):[];
  if(calculationDate&&fixedContractMatches.length===1){
    for (const record of records) {
      const context = input.earlyLeaveContexts?.get(Number(record.id));
      if (eligibleDates.includes(record.work_date) && context?.earlyLeaveReviewRequired) reviews.push(review("EARLY_LEAVE_REVIEW_REQUIRED", record.work_date, {...context}));
    }
    const contract=fixedContractMatches[0];
    const levelInfo=getEmployeeLevelInfo(payrollUserOnDate(user,calculationDate,input),calculationDate);
    const fixed=calculateFixedMonthlyPayroll(contract,levelInfo,calculationDate);
    if(!fixed)reviews.push(review("EMPLOYEE_LEVEL_BASE_DATE_REQUIRED",null,{contractRevision:contract.revision,calculationDate}));
    else {
      const evidence=firstMonth?firstMonthEvidence(firstMonth,contract,fixed.amount,user.termination_date):null;
      items.push(item("base_work","addition",evidence?.amount??fixed.amount,null,"월 고정급여 / Lương cố định hàng tháng",{...(evidence?{firstMonthProration:evidence}:{}),contractRevision:contract.revision,calculationBasis:"fixed_monthly",contractSalary:contract.baseSalary,fixedRaiseAmount:contract.fixedRaiseAmount,...fixed.levelSnapshot,levelProgramEnabled:user.level_program_enabled,levelProgramVersionId:user.levelProgramVersion?.id??null,levelProgramRevision:user.levelProgramVersion?.revision??null,levelProgramEffectiveFrom:user.levelProgramVersion?.effectiveFrom??null,levelBaseDate:user.level_base_date_override,...(user.level_base_mode?{levelBaseMode:user.level_base_mode,levelBaseMonth:levelInfo.baseMonth}:{})}));
      const rate=calculatePayrollRates(contract,fixed.amount);
      for(const record of records.filter(row=>row.status==="unauthorized_absence"&&eligibleDates.includes(row.work_date))){
        const scheduleMatches=activeOn(schedules,record.work_date);const schedule=scheduleMatches.length===1?scheduleMatches[0]:null;const settings=input.settingsByDate.get(record.work_date)??{revision:null,lateGraceMinutes:0,earlyLeaveGraceMinutes:0};
        const amount=calculateUnauthorizedAbsencePenalty({dayRate:rate.dayRate,penaltyDays:input.penaltySettings.unauthorizedAbsencePenaltyDays});
        items.push(item("unauthorized_absence_deduction","deduction",amount,record.work_date,"무단결근 패널티 / Phạt vắng không phép",{attendanceRecordId:record.id,businessDate:record.work_date,dayRate:rate.dayRate,penaltyDays:input.penaltySettings.unauthorizedAbsencePenaltyDays,calculatedAmount:amount,unearnedCompensationAmount:vnd(rate.dayRate),contractRevision:contract.revision,scheduleRevision:schedule?.revision??null,storeSettingsRevision:settings.revision,engineVersion:PAYROLL_RUN_ENGINE_VERSION}));
      }
    }
    const insuranceSetting=selectInsuranceSetting(input.insuranceVersionsByUser.get(user.id)??[],input.month);const insuranceSnapshot=buildEmployeeInsuranceSnapshot(insuranceSetting,input.insuranceGlobal,user.id);
    if(insuranceSnapshot.isEnrolled)items.push(item("insurance_employee_deduction","deduction",insuranceSnapshot.employeeDeductionAmount,null,"직원 보험 공제",{insuranceSettingVersionId:insuranceSnapshot.settingVersionId,insuranceSettingRevision:insuranceSnapshot.revision,effectiveMonth:insuranceSnapshot.effectiveMonth,insuranceBaseAmount:insuranceSnapshot.insuranceBaseAmount,employeeRateBp:insuranceSnapshot.employeeRateBp,employerRateBp:insuranceSnapshot.employerRateBp,employeeDeductionAmount:insuranceSnapshot.employeeDeductionAmount,employerContributionAmount:insuranceSnapshot.employerAmount,isDirectorInsuranceMapped:insuranceSnapshot.isDirectorInsuranceMapped,companyPaidInsuranceTaxableAmount:insuranceSnapshot.companyPaidInsuranceTaxableAmount}));
    return{userId:user.id,employeeName:employeeName(user),contractSnapshot:contracts,attendanceSnapshot:{month:input.month,engineVersion:PAYROLL_RUN_ENGINE_VERSION,calculationBasis:"fixed_monthly",calculationDate,levelSnapshot:fixed?.levelSnapshot??null,...(firstMonth&&fixed?{firstMonthProration:firstMonthEvidence(firstMonth,contract,fixed.amount,user.termination_date)}:{}),days:[]},insuranceSnapshot,recognizedWorkdays:0,recognizedMinutes:0,lateMinutes:0,earlyLeaveMinutes:0,overtimeCandidateMinutes:0,partTimeExtraWork:[],items,reviews};
  }
  for(const date of eligibleDates){const record=recordsByDate.get(date)??null;const contractMatches=activeOn(contracts,date);const scheduleMatches=activeOn(schedules,date);const contract=contractMatches.length===1?contractMatches[0]:null;const schedule=scheduleMatches.length===1?scheduleMatches[0]:null;if(!record&&!schedule)continue;const settings=input.settingsByDate.get(date)??{revision:null,lateGraceMinutes:0,earlyLeaveGraceMinutes:0};
    const facts=normalizeAttendanceDayFacts({userId:user.id,businessDate:date,attendanceRecord:record?{id:Number(record.id),status:record.status,checkInAt:record.check_in_at,checkOutAt:record.check_out_at,approvalStatus:record.approval_status,storedLateMinutes:record.late_minutes,storedEarlyLeaveMinutes:record.early_leave_minutes,storedWorkMinutes:record.work_minutes}:null,schedule,hireDate:user.hire_date,storeSettingsRevision:settings.revision,lateGraceMinutes:settings.lateGraceMinutes,earlyLeaveGraceMinutes:settings.earlyLeaveGraceMinutes,manualLateNormalized:record?input.lateNormalizedRecordIds.has(Number(record.id)):false,earlyLeaveSelection:record?input.earlyLeaveContexts?.get(Number(record.id))?.earlyLeaveSelection:null,normalCheckoutThresholdAt:record?input.earlyLeaveContexts?.get(Number(record.id))?.normalCheckoutThresholdAt:null});
    if(contractMatches.length>1&&!facts.warningCodes.includes("CONTRACT_OVERLAP"))facts.warningCodes.push("CONTRACT_OVERLAP");
    if(!contract&&!facts.warningCodes.includes("NO_PAYROLL_CONTRACT"))facts.warningCodes.push("NO_PAYROLL_CONTRACT");
    const sourceFact=classifyPayrollAttendanceSource({businessDate:date,facts,attendanceRecord:record?{id:Number(record.id),status:record.status,checkInAt:record.check_in_at,checkOutAt:record.check_out_at,approvalStatus:record.approval_status,updatedAt:record.updated_at}:null,schedule,storePolicyRevision:settings.revision});
    for(const code of facts.warningCodes){if(isCritical(code)&&!(code==="LEAVE_PAYROLL_TREATMENT_UNSPECIFIED"&&contract?.paidLeaveMode!=="manual_review")){const missingCandidate=code==="MISSING_CHECK_IN"&&isMissingAttendanceCandidateDate({date,hireDate:user.hire_date,terminationDate:user.termination_date,calculationEndDate:input.dates.at(-1)??null,hasActiveSchedule:Boolean(schedule),hasAttendanceRecord:Boolean(record)});reviews.push(review(code,date,{attendanceRecordId:record?.id??null,stored:facts.stored,recalculated:{status:facts.attendanceStatus,lateMinutes:facts.lateMinutes,earlyLeaveMinutes:facts.earlyLeaveMinutes,workMinutes:facts.actualMinutes},candidateMinutes:facts.overtimeCandidateMinutes,approvedLeave:record?.status==="leave"&&record.approval_status==="approved",missingAttendanceCandidate:missingCandidate,requiresDayOffOrMissingEntryConfirmation:missingCandidate},missingCandidate?"actionable":undefined));}}
    if(!contract||!schedule||contractMatches.length!==1||scheduleMatches.length!==1){days.push({date,facts,sourceFact,contractRevision:contract?.revision??null,scheduleRevision:schedule?.revision??null});continue;}
    const scheduleMinutes=facts.scheduledMinutes;if(scheduleMinutes===null){days.push({date,facts,sourceFact,contractRevision:contract.revision,scheduleRevision:schedule.revision});continue;}const dailyContract={...contract,standardMinutesPerDay:scheduleMinutes};
    const dailyUser=payrollUserOnDate(user,date,input);const levelInfo=getEmployeeLevelInfo(dailyUser,date);const compensation=calculateCompensatedPayrollRates(dailyContract,levelInfo,contract);if(compensation.rates===null){reviews.push(review(compensation.reviewCode??"EMPLOYEE_LEVEL_BASE_DATE_REQUIRED",date,{contractRevision:contract.revision}));continue;}const rate=compensation.rates;const levelProgramSnapshot={levelProgramEnabled:dailyUser.level_program_enabled,levelProgramVersionId:dailyUser.levelProgramVersion?.id??null,levelProgramRevision:dailyUser.levelProgramVersion?.revision??null,levelProgramEffectiveFrom:dailyUser.levelProgramVersion?.effectiveFrom??null,levelBaseDate:dailyUser.level_base_date_override,...(dailyUser.level_base_mode?{levelBaseMode:dailyUser.level_base_mode,levelBaseMonth:levelInfo.baseMonth}:{})};const compensationSnapshot={compensationBasis:"combined_salary",contractId:contract.id,contractEffectiveFrom:contract.effectiveFrom,contractEffectiveTo:contract.effectiveTo,contractSalary:compensation.contractSalary,fixedRaiseAmount:compensation.fixedRaiseAmount,levelRaiseAmount:compensation.levelRaiseAmount,combinedSalary:compensation.combinedSalary,standardWorkdays:contract.standardWorkdays,dayRate:rate.dayRate,minuteRate:rate.minuteRate,...(compensation.levelRaiseExcluded?{levelRaiseExcluded:compensation.levelRaiseExcluded}:{}),...(compensation.hourlyStandardMonthlyHours!==undefined?{hourlyRatePolicyVersion:"level-hourly-v1",hourlyStandardMonthlyHours:compensation.hourlyStandardMonthlyHours,monthlyLevelRaiseAmount:compensation.monthlyLevelRaiseAmount}:{}),...levelProgramSnapshot};
    for(const entry of reviews){if(entry.businessDate===date&&entry.warningCode==="MISSING_CHECK_IN")entry.sourceSnapshot={...entry.sourceSnapshot,dayRate:rate.dayRate,minuteRate:rate.minuteRate,penaltyDays:input.penaltySettings.unauthorizedAbsencePenaltyDays,engineVersion:PAYROLL_RUN_ENGINE_VERSION};}
    const storedWorkMinutes=Number(facts.stored.workMinutes??0);const recalculatedWorkMinutes=Number(facts.actualMinutes??0);
    if(facts.warningCodes.includes("STORED_WORK_MINUTES_MISMATCH"))reviews.push(review("STORED_WORK_MINUTES_MISMATCH",date,{attendanceRecordId:record?.id??null,stored:facts.stored,recalculated:{workMinutes:recalculatedWorkMinutes},amountDelta:vnd(rate.minuteRate*(storedWorkMinutes-recalculatedWorkMinutes))}));
    if(facts.warningCodes.includes("STORED_LATE_MINUTES_MISMATCH"))reviews.push(review("STORED_LATE_MINUTES_MISMATCH",date,{attendanceRecordId:record?.id??null,stored:facts.stored,recalculated:{lateMinutes:facts.lateMinutes},amountDelta:0}));
    if(facts.warningCodes.includes("STORED_EARLY_LEAVE_MINUTES_MISMATCH"))reviews.push(review("STORED_EARLY_LEAVE_MINUTES_MISMATCH",date,{attendanceRecordId:record?.id??null,stored:facts.stored,recalculated:{earlyLeaveMinutes:facts.earlyLeaveMinutes},amountDelta:0}));
    const blocking=facts.warningCodes.some(code=>["MISSING_CHECK_IN","MISSING_CHECK_OUT","INVALID_TIME_RANGE","PENDING_LEAVE_APPROVAL"].includes(code));
    if(record?.status==="leave"){
      if(record.approval_status!=="approved"){days.push({date,facts,sourceFact,contractRevision:contract.revision,scheduleRevision:schedule.revision});continue;}
      // No per-record paid-leave marker exists yet, so approved leave remains unpaid by default.
      days.push({date,facts,sourceFact,contractRevision:contract.revision,scheduleRevision:schedule.revision});continue;
    }
    if(record?.status==="unauthorized_absence"){
      const amount=calculateUnauthorizedAbsencePenalty({dayRate:rate.dayRate,penaltyDays:input.penaltySettings.unauthorizedAbsencePenaltyDays});
      items.push(item("unauthorized_absence_deduction","deduction",amount,date,"무단결근 패널티 / Phạt vắng không phép",{attendanceRecordId:record.id,businessDate:date,dayRate:rate.dayRate,penaltyDays:input.penaltySettings.unauthorizedAbsencePenaltyDays,calculatedAmount:amount,contractRevision:contract.revision,scheduleRevision:schedule.revision,storeSettingsRevision:settings.revision,engineVersion:PAYROLL_RUN_ENGINE_VERSION}));
      days.push({date,facts,sourceFact,contractRevision:contract.revision,scheduleRevision:schedule.revision,recognizedMinutes:0});continue;
    }
    if(blocking||facts.actualMinutes===null){days.push({date,facts,sourceFact,contractRevision:contract.revision,scheduleRevision:schedule.revision});continue;}
    if(isExtraWorkEligible(contract)&&record?.check_in_at&&record.check_out_at){
      const store=input.extraWorkSettingsByDate.get(date);
      if(store){
        const candidate=calculatePartTimeExtraWork({payType:contract.payType,attendanceRecordId:record.id,userId:user.id,businessDate:date,checkInAt:record.check_in_at,checkOutAt:record.check_out_at,contractId:contract.id,contractRevision:contract.revision,minuteRateAmount:rate.minuteRate,hourlyRateAmount:vnd(rate.minuteRate*60),scheduleId:schedule.id,scheduleRevision:schedule.revision,scheduleStartTime:schedule.startTime,scheduleEndTime:schedule.endTime,storeSettingId:store.id,storeSettingRevision:store.revision,storeOpenTime:store.openTime,storeCloseTime:store.closeTime,decision:input.decisionsByAttendanceId.get(record.id)??null});
        if(candidate){const effect=partTimeExtraWorkDecisionEffect(candidate);partTimeExtraWork.push(candidate);if(effect.amount>0)items.push(item("part_time_extra_work","addition",effect.amount,date,"추가근무 / Làm thêm giờ",{...candidate.sourceSnapshot,sourceHash:candidate.sourceHash,decisionId:candidate.decision?.id??null,decision:"approved",decidedAt:candidate.decision?.decidedAt??null}));if(effect.warningCode)reviews.push(review(effect.warningCode,date,{attendanceRecordId:record.id,sourceHash:candidate.sourceHash,decisionSourceHash:candidate.decision?.sourceHash??null,candidateMinutes:candidate.candidateMinutes,candidateAmount:candidate.candidateAmount}));}
      }
    }
    const actualRecognizedMinutes=selectUnifiedRecognizedMinutes({scheduledMinutes:facts.scheduledMinutes??facts.actualMinutes,scheduledOverlapMinutes:facts.scheduledOverlapMinutes??facts.actualMinutes,actualMinutes:facts.actualMinutes,lateMinutes:facts.lateMinutes,earlyLeaveMinutes:facts.earlyLeaveMinutes,manualLateNormalized:facts.manualLateNormalized});
    // 정상근무일: 그날 스케줄 근무시간 전액을 기본급으로 인정한다(지각/조퇴로 분단위 감소 없음).
    const workPolicy=applyPayrollWorkPolicy({contract:dailyContract,actualRecognizedMinutes,dayRate:rate.dayRate,minuteRate:rate.minuteRate,lateMinutes:facts.lateMinutes,earlyLeaveMinutes:facts.earlyLeaveMinutes});const minutes=workPolicy.recognizedMinutes;const daysRecognized=workPolicy.recognizedWorkdays;const baseWorkItem=item("base_work","addition",workPolicy.workAmount,date,"기본 근무",{recognizedMinutes:minutes,recognizedDays:daysRecognized,lateMinutes:facts.lateMinutes,effectiveLateMinutes:facts.effectiveLateMinutes,earlyLeaveMinutes:facts.earlyLeaveMinutes,manualLateNormalized:facts.manualLateNormalized,overtimeCandidateMinutes:facts.overtimeCandidateMinutes,contractRevision:contract.revision,...compensationSnapshot});items.push(baseWorkItem);const holiday=input.holidayPremiumByDate.get(date);if(holiday){const premium=holidayPremiumItem({holiday,contract,baseWorkAmount:baseWorkItem.amount,recognizedMinutes:minutes,attendanceRecordId:record?.id??null,schedule,compensationSnapshot});if(premium)items.push(premium);}recognizedMinutes+=minutes;recognizedWorkdays+=daysRecognized;lateMinutes+=facts.lateMinutes;earlyLeaveMinutes+=facts.earlyLeaveMinutes;overtimeCandidateMinutes+=facts.overtimeCandidateMinutes;
    // 지각 패널티 — 두 계산기가 역할이 다르며 서로 중복 적용되지 않는다.
    //   일반 지각(manualLateNormalized=false): /admin/payroll/settings 의 minor/major tier 정책(calculateLatePenalty).
    //   수동 정상화 지각(manualLateNormalized=true): effectiveLateMinutes 를 30분 단위 올림(calculateTimePenalty).
    // 두 경로 모두 기본급은 이미 1일 전액 인정된 상태이며, grace 적용된 effectiveLateMinutes 를 입력으로 쓴다.
    if(facts.manualLateNormalized){
      const normalizedLate=calculateTimePenalty({effectiveMinutes:facts.effectiveLateMinutes,minuteRate:rate.minuteRate});
      if(normalizedLate.amount>0)items.push(item("late_deduction","deduction",normalizedLate.amount,date,"지각 패널티(수동 정상화) / Phạt đi muộn (đã chuẩn hóa)",{type:"late",latePenaltyMode:"normalized_30min",attendanceRecordId:record?.id??null,businessDate:date,rawLateMinutes:facts.rawLateMinutes,effectiveLateMinutes:facts.effectiveLateMinutes,manualLateNormalized:true,penaltyMinutes:normalizedLate.penaltyMinutes,penaltyBlockMinutes:TIME_PENALTY_BLOCK_MINUTES,lateThresholdMinutes:facts.lateThresholdMinutes,minutes:normalizedLate.penaltyMinutes,minuteRate:rate.minuteRate,dayRate:rate.dayRate,calculatedAmount:normalizedLate.amount,contractRevision:contract.revision,scheduleVersionId:schedule.id,scheduleRevision:schedule.revision,storeSettingsRevision:settings.revision,storePolicyRevision:settings.revision,engineVersion:PAYROLL_RUN_ENGINE_VERSION}));
    } else {
      const generalLate=calculateLatePenalty({lateMinutes:facts.effectiveLateMinutes,minuteRate:rate.minuteRate,dayRate:rate.dayRate,thresholdMinutes:input.penaltySettings.lateMajorThresholdMinutes,minorPenaltyMinutes:input.penaltySettings.lateMinorPenaltyMinutes,majorPenaltyRateBp:input.penaltySettings.lateMajorPenaltyRateBp});
      if(generalLate.amount>0)items.push(item("late_deduction","deduction",generalLate.amount,date,"지각 패널티 / Phạt đi muộn",{type:"late",latePenaltyMode:"settings_tier",attendanceRecordId:record?.id??null,businessDate:date,lateMinutes:facts.lateMinutes,effectiveLateMinutes:facts.effectiveLateMinutes,manualLateNormalized:false,penaltyTier:generalLate.tier,thresholdMinutes:input.penaltySettings.lateMajorThresholdMinutes,minorPenaltyMinutes:input.penaltySettings.lateMinorPenaltyMinutes,majorPenaltyRateBp:input.penaltySettings.lateMajorPenaltyRateBp,minutes:facts.effectiveLateMinutes,minuteRate:rate.minuteRate,dayRate:rate.dayRate,calculatedAmount:generalLate.amount,contractRevision:contract.revision,scheduleVersionId:schedule.id,scheduleRevision:schedule.revision,storeSettingsRevision:settings.revision,storePolicyRevision:settings.revision,engineVersion:PAYROLL_RUN_ENGINE_VERSION}));
    }
    // 조퇴 패널티: effective 조퇴분(정책 grace 공제 후)을 30분 단위 올림 → 동일 방식으로 별도 차감.
    const earlyLeavePenalty=calculateTimePenalty({effectiveMinutes:facts.earlyLeaveMinutes,minuteRate:rate.minuteRate});
    if(earlyLeavePenalty.amount>0)items.push(item("early_leave_deduction","deduction",earlyLeavePenalty.amount,date,"조퇴 패널티 / Phạt về sớm",{type:"early_leave",attendanceRecordId:record?.id??null,businessDate:date,rawEarlyLeaveMinutes:facts.rawEarlyLeaveMinutes,effectiveEarlyLeaveMinutes:Math.max(0,facts.rawEarlyLeaveMinutes-facts.earlyLeaveThresholdMinutes),appliedEarlyLeaveMinutes:facts.earlyLeaveMinutes,earlyLeaveSelection:record?input.earlyLeaveContexts?.get(record.id)?.earlyLeaveSelection??null:null,penaltyMinutes:earlyLeavePenalty.penaltyMinutes,penaltyBlockMinutes:TIME_PENALTY_BLOCK_MINUTES,earlyLeaveThresholdMinutes:facts.earlyLeaveThresholdMinutes,minutes:earlyLeavePenalty.penaltyMinutes,minuteRate:rate.minuteRate,dayRate:rate.dayRate,calculatedAmount:earlyLeavePenalty.amount,contractRevision:contract.revision,scheduleVersionId:schedule.id,scheduleRevision:schedule.revision,storeSettingsRevision:settings.revision,storePolicyRevision:settings.revision,engineVersion:PAYROLL_RUN_ENGINE_VERSION}));
    const earlyLeaveSource={rawEarlyLeaveMinutes:facts.rawEarlyLeaveMinutes,earlyLeaveThresholdMinutes:facts.earlyLeaveThresholdMinutes,isEarlyLeave:facts.isEarlyLeave,deductionEarlyLeaveMinutes:workPolicy.deductionEarlyLeaveMinutes,calculationBasis:contract.calculationBasis,minuteRate:rate.minuteRate,calculatedAmount:vnd(workPolicy.automaticEarlyLeavePenalty),attendanceRecordId:record?.id??null,scheduleRevision:schedule.revision,storeSettingsRevision:settings.revision,engineVersion:PAYROLL_RUN_ENGINE_VERSION};
    for(const entry of reviews){if(entry.businessDate===date&&entry.warningCode==="STORED_EARLY_LEAVE_MINUTES_MISMATCH")entry.sourceSnapshot={...entry.sourceSnapshot,...earlyLeaveSource};}
    const recalculatedAutomaticItems=items.filter(entry=>entry.itemType==="automatic"&&entry.businessDate===date);
    // STORED_*_MISMATCH 리뷰의 amountDelta(진단용) — 재계산 측과 동일한 새 정책(1일 전액 기본급 +
    // 30분 단위 지각/조퇴 deduction)으로, 저장된 late/early_leave 값을 기준으로 다시 계산한다.
    const storedRaw=Math.max(0,Number(facts.stored.workMinutes??0));const storedRecognizedMinutes=dailyContract.standardMinutesPerDay;const storedDays=1;
    const storedAutomaticItems=recalculatedAutomaticItems.filter(entry=>!["base_work","holiday_work_premium","late_deduction","early_leave_deduction"].includes(entry.category));
    if(record?.status!=="leave"&&storedRaw>0){const storedPolicy=applyPayrollWorkPolicy({contract:dailyContract,actualRecognizedMinutes:storedRecognizedMinutes,dayRate:rate.dayRate,minuteRate:rate.minuteRate,lateMinutes:Number(facts.stored.lateMinutes??0),earlyLeaveMinutes:Number(facts.stored.earlyLeaveMinutes??0)});const storedBaseWorkItem=item("base_work","addition",storedPolicy.workAmount,date,"기본 근무",{recognizedMinutes:storedPolicy.recognizedMinutes,recognizedDays:storedPolicy.recognizedWorkdays,lateMinutes:Number(facts.stored.lateMinutes??0),earlyLeaveMinutes:Number(facts.stored.earlyLeaveMinutes??0),overtimeCandidateMinutes:facts.overtimeCandidateMinutes,contractRevision:contract.revision,attendanceSource:"stored",...compensationSnapshot});storedAutomaticItems.push(storedBaseWorkItem);if(holiday){const storedPremium=holidayPremiumItem({holiday,contract,baseWorkAmount:storedBaseWorkItem.amount,recognizedMinutes:storedPolicy.recognizedMinutes,attendanceRecordId:record?.id??null,schedule,compensationSnapshot,attendanceSource:"stored"});if(storedPremium)storedAutomaticItems.push(storedPremium);}}
    const storedLateMinutes=Number(facts.stored.lateMinutes??0);
    const storedLatePenalty=facts.manualLateNormalized
      ? calculateTimePenalty({effectiveMinutes:storedLateMinutes,minuteRate:rate.minuteRate})
      : calculateLatePenalty({lateMinutes:storedLateMinutes,minuteRate:rate.minuteRate,dayRate:rate.dayRate,thresholdMinutes:input.penaltySettings.lateMajorThresholdMinutes,minorPenaltyMinutes:input.penaltySettings.lateMinorPenaltyMinutes,majorPenaltyRateBp:input.penaltySettings.lateMajorPenaltyRateBp});
    if(record?.status!=="leave"&&storedRaw>0&&storedLatePenalty.amount>0)storedAutomaticItems.push(item("late_deduction","deduction",storedLatePenalty.amount,date,"지각 패널티 / Phạt đi muộn",{type:"late",latePenaltyMode:facts.manualLateNormalized?"normalized_30min":"settings_tier",attendanceRecordId:record?.id??null,effectiveLateMinutes:storedLateMinutes,minuteRate:rate.minuteRate,dayRate:rate.dayRate,calculatedAmount:storedLatePenalty.amount,contractRevision:contract.revision,scheduleRevision:schedule.revision,storeSettingsRevision:settings.revision,engineVersion:PAYROLL_RUN_ENGINE_VERSION,attendanceSource:"stored"}));
    const storedEarlyLeaveMinutes=Number(facts.stored.earlyLeaveMinutes??0);const storedEarlyLeavePenalty=calculateTimePenalty({effectiveMinutes:storedEarlyLeaveMinutes,minuteRate:rate.minuteRate});if(record?.status!=="leave"&&storedRaw>0&&storedEarlyLeavePenalty.amount>0)storedAutomaticItems.push(item("early_leave_deduction","deduction",storedEarlyLeavePenalty.amount,date,"조퇴 패널티 / Phạt về sớm",{type:"early_leave",attendanceRecordId:record?.id??null,effectiveEarlyLeaveMinutes:storedEarlyLeaveMinutes,penaltyMinutes:storedEarlyLeavePenalty.penaltyMinutes,penaltyBlockMinutes:TIME_PENALTY_BLOCK_MINUTES,minutes:storedEarlyLeavePenalty.penaltyMinutes,minuteRate:rate.minuteRate,dayRate:rate.dayRate,calculatedAmount:storedEarlyLeavePenalty.amount,contractRevision:contract.revision,scheduleRevision:schedule.revision,storeSettingsRevision:settings.revision,engineVersion:PAYROLL_RUN_ENGINE_VERSION,attendanceSource:"stored"}));
    const recalculatedNet=recalculatedAutomaticItems.reduce((sum,entry)=>sum+(entry.direction==="addition"?entry.amount:-entry.amount),0);const storedNet=storedAutomaticItems.reduce((sum,entry)=>sum+(entry.direction==="addition"?entry.amount:-entry.amount),0);
    for(const entry of reviews){if(entry.businessDate===date&&entry.warningCode.startsWith("STORED_")){entry.sourceSnapshot={...entry.sourceSnapshot,recalculatedAutomaticItems,storedAutomaticItems,recalculatedSummary:{recognizedMinutes:minutes,recognizedDays:daysRecognized,lateMinutes:facts.lateMinutes,earlyLeaveMinutes:facts.earlyLeaveMinutes,overtimeCandidateMinutes:facts.overtimeCandidateMinutes},storedSummary:{recognizedMinutes:storedRecognizedMinutes,recognizedDays:storedDays,lateMinutes:Number(facts.stored.lateMinutes??0),earlyLeaveMinutes:Number(facts.stored.earlyLeaveMinutes??0),overtimeCandidateMinutes:facts.overtimeCandidateMinutes},amountDelta:storedNet-recalculatedNet};}}
    days.push({date,facts,sourceFact,contractRevision:contract.revision,scheduleRevision:schedule.revision,recognizedMinutes:minutes});
  }
  const deduped=[...new Map(reviews.map(entry=>[`${entry.businessDate??"none"}:${entry.warningCode}`,entry])).values()];
  const insuranceSetting=selectInsuranceSetting(input.insuranceVersionsByUser.get(user.id)??[],input.month);const insuranceSnapshot=buildEmployeeInsuranceSnapshot(insuranceSetting,input.insuranceGlobal,user.id);
  if(insuranceSnapshot.isEnrolled)items.push(item("insurance_employee_deduction","deduction",insuranceSnapshot.employeeDeductionAmount,null,"직원 보험 공제",{insuranceSettingVersionId:insuranceSnapshot.settingVersionId,insuranceSettingRevision:insuranceSnapshot.revision,effectiveMonth:insuranceSnapshot.effectiveMonth,insuranceBaseAmount:insuranceSnapshot.insuranceBaseAmount,employeeRateBp:insuranceSnapshot.employeeRateBp,employerRateBp:insuranceSnapshot.employerRateBp,employeeDeductionAmount:insuranceSnapshot.employeeDeductionAmount,employerContributionAmount:insuranceSnapshot.employerAmount,isDirectorInsuranceMapped:insuranceSnapshot.isDirectorInsuranceMapped,companyPaidInsuranceTaxableAmount:insuranceSnapshot.companyPaidInsuranceTaxableAmount}));
  return{userId:user.id,employeeName:employeeName(user),contractSnapshot:contracts,attendanceSnapshot:{month:input.month,engineVersion:PAYROLL_RUN_ENGINE_VERSION,days},insuranceSnapshot,recognizedWorkdays,recognizedMinutes,lateMinutes,earlyLeaveMinutes,overtimeCandidateMinutes,partTimeExtraWork,items,reviews:deduped};
}

/** Valid settings for a calculation of extra work only: they decide insurance and penalty items, never extra work. */
const EXTRA_WORK_ONLY_SETTINGS={employee_insurance_rate_bp:0,employer_insurance_rate_bp:0,director_insurance_enabled:false,director_insurance_user_id:null,director_insurance_base_amount:0,director_insurance_rate_bp:0,director_employee_insurance_rate_bp:0,late_major_threshold_minutes:30,late_minor_penalty_minutes:30,late_major_penalty_rate_bp:5000,unauthorized_absence_penalty_days:0,updated_at:null};

/**
 * extraWorkOnly (11-B2-PERF-FIX, with userIds): the same calculation without the reads that cannot change extra work
 * (late normalizations, holidays, insurance, payroll settings). Only `partTimeExtraWork` and the measured minutes of
 * a day are payroll values then; items, reviews, insurance and totals of such a snapshot are not.
 */
export async function loadPayrollMonthSnapshot(month:string,options?:{extraWorkOnly?:boolean;calculationEndDate?:string|null;userId?:number;userIds?:readonly number[];attendancePromise?:Promise<{data:AttendanceRow[]|null;error:unknown}>;settingTimelineRead?:PayrollStoreSettingTimelineRead;earlyLeaveContextsRead?:EarlyLeaveReviewContextsRead}){
  const monthDates=payrollMonthDates(month);const start=monthDates[0];const calculationEndDate=options&&"calculationEndDate" in options?options.calculationEndDate:(await resolvePayrollOverviewPeriod(month)).calculationEndDate;const dates=calculationEndDate?monthDates.filter(date=>date<=calculationEndDate):[];const dayBeforeMonth=new Date(`${start}T00:00:00Z`);dayBeforeMonth.setUTCDate(dayBeforeMonth.getUTCDate()-1);const attendanceEnd=dates.at(-1)??dayBeforeMonth.toISOString().slice(0,10);const nextMonth=new Date(`${start}T00:00:00Z`);nextMonth.setUTCMonth(nextMonth.getUTCMonth()+1);const endExclusive=nextMonth.toISOString().slice(0,10);const lastDate=dates.at(-1)??null;
  const userQuery=supabaseServer.from("users").select("id,name,full_name,username,is_active,role,part,position,birth_date,hire_date,termination_date,is_system_account,payroll_eligible_override,level_program_enabled,level_base_date_override,level_base_mode").order("id");
  const attendanceQuery=supabaseServer.from("attendance_records").select("id,user_id,status,work_date,check_in_at,check_out_at,late_minutes,early_leave_minutes,work_minutes,note,approval_status,updated_at").gte("work_date",start).lte("work_date",attendanceEnd);
  const contractQuery=supabaseServer.from("payroll_contract_versions").select("id,user_id,pay_type,calculation_basis,base_salary,fixed_raise_amount,standard_workdays,standard_minutes_per_day,time_block_minutes,rounding_mode,late_adjustment_mode,early_leave_adjustment_mode,overtime_mode,paid_leave_mode,effective_from,effective_to,revision").lt("effective_from",endExclusive).or(`effective_to.is.null,effective_to.gt.${start}`);
  const scheduleQuery=supabaseServer.from("employee_work_schedule_versions").select("id,user_id,start_time,end_time,unpaid_break_minutes,effective_from,effective_to,revision,change_reason").lt("effective_from",endExclusive).or(`effective_to.is.null,effective_to.gt.${start}`);
  const insuranceQuery=supabaseServer.from("payroll_insurance_setting_versions").select("id,user_id,is_enrolled,insurance_base_amount,effective_month,revision,created_by,created_at,note").lte("effective_month",start).order("effective_month",{ascending:false}).order("revision",{ascending:false});
  const levelProgramQuery=supabaseServer.from("employee_level_program_versions").select(EMPLOYEE_LEVEL_VERSION_SELECT).lt("effective_from",endExclusive).or(`effective_to.is.null,effective_to.gt.${start}`).order("revision",{ascending:false});
  const targetUserId=options?.userId;const targetUserIds=targetUserId===undefined?options?.userIds:undefined;
  // userIds (10E, notification cards): the same reads for a few employees; their attendance goes in as the shared read below.
  if(targetUserIds&&!options?.attendancePromise)options={...options,attendancePromise:Promise.resolve(attendanceQuery.in("user_id",targetUserIds))};
  const decisionQuery=supabaseServer.from("payroll_part_time_extra_work_decisions").select("id,attendance_record_id,decision,source_hash,decision_reason,decided_by,decided_at").eq("payroll_month",start).is("cancelled_at",null);
  const extraWorkOnly=options?.extraWorkOnly===true&&targetUserIds!==undefined;const noRows=Promise.resolve({data:[],error:null});
  const earlyFirstMonthPolicies=extraWorkOnly?loadFirstMonthPolicies([...targetUserIds!]):null;earlyFirstMonthPolicies?.catch(()=>undefined);
  const holidayPremiumPromise=lastDate&&!extraWorkOnly?loadPayrollHolidayPremiumPoliciesForMonth(month):Promise.resolve([]);
  const[userResult,attendanceResult,overrideResult,contractResult,scheduleResult,settingTimelineResult,holidayPremiumPolicies,decisionResult,insuranceResult,payrollSettingsResult,levelProgramResult,earlyLeaveContexts]=await Promise.all([
    targetUserIds?userQuery.in("id",targetUserIds):targetUserId===undefined?userQuery:userQuery.eq("id",targetUserId),
    // When the caller (overview-server.ts) already started an identical
    // attendance_records read — only true for calculationEndDate!==null, see
    // that call site — reuse it instead of firing a second, redundant query.
    // It is already filtered by the same userId there, so it is used as-is,
    // never re-.eq()'d. Falls back to this loader's own query (unchanged,
    // still filtered here) whenever no shared promise is supplied, e.g.
    // calculationEndDate===null or any other caller.
    options?.attendancePromise??(targetUserId===undefined?attendanceQuery:attendanceQuery.eq("user_id",targetUserId)),
    extraWorkOnly?noRows:supabaseServer.from("attendance_record_manual_overrides").select("attendance_record_id").eq("override_metric","late").eq("override_action","normalize").is("revoked_at",null),
    targetUserIds?contractQuery.in("user_id",targetUserIds):targetUserId===undefined?contractQuery:contractQuery.eq("user_id",targetUserId),
    targetUserIds?scheduleQuery.in("user_id",targetUserIds):targetUserId===undefined?scheduleQuery:scheduleQuery.eq("user_id",targetUserId),
    // 계산 대상 날짜마다 store_get_settings_overview_v1을 반복 호출하던 것을, active
    // store_setting_versions timeline을 한 번만 읽는 것으로 대체한다(dates=[]이면 조회
    // 자체를 하지 않는다). payroll이 쓰는 값은 revision과 store_attendance_policies의
    // late/early grace뿐이므로 그 두 값만 뽑아 온다 — timezone/hours/scheduled/
    // missingCheckoutGraceMinutes 등 나머지 overview 필드는 애초에 요청하지 않는다.
    // FK(store_attendance_policies.setting_version_id → store_setting_versions.id)가
    // 동시에 PK라 1:1이지만, PostgREST 임베드가 배열/단일객체 중 무엇을 반환하든 아래
    // 매핑에서 Array.isArray로 방어적으로 처리한다.
    // overview-server.ts가 같은 lastDate로 이미 시작한 조회가 있으면 그것을 재사용한다.
    lastDate&&options?.settingTimelineRead?.lastDate===lastDate?options.settingTimelineRead.promise:lastDate
      ? supabaseServer.from("store_setting_versions").select("id,revision,effective_from_business_date,store_attendance_policies(late_grace_minutes,early_leave_grace_minutes),store_business_hours(weekday,is_closed,open_time,close_time)").eq("state","active").lte("effective_from_business_date",lastDate).order("effective_from_business_date",{ascending:true}).order("id",{ascending:true})
      : Promise.resolve({data:[],error:null}),
    holidayPremiumPromise,
    targetUserIds?decisionQuery.in("user_id",targetUserIds):targetUserId===undefined?decisionQuery:decisionQuery.eq("user_id",targetUserId),
    extraWorkOnly?noRows:targetUserIds?insuranceQuery.in("user_id",targetUserIds):targetUserId===undefined?insuranceQuery:insuranceQuery.eq("user_id",targetUserId),
    extraWorkOnly?Promise.resolve({data:EXTRA_WORK_ONLY_SETTINGS,error:null}):supabaseServer.from("payroll_settings").select("employee_insurance_rate_bp,employer_insurance_rate_bp,director_insurance_enabled,director_insurance_user_id,director_insurance_base_amount,director_insurance_rate_bp,director_employee_insurance_rate_bp,late_major_threshold_minutes,late_minor_penalty_minutes,late_major_penalty_rate_bp,unauthorized_absence_penalty_days,updated_at").eq("id",1).single(),
    targetUserIds?levelProgramQuery.in("user_id",targetUserIds):targetUserId===undefined?levelProgramQuery:levelProgramQuery.eq("user_id",targetUserId),
    loadEarlyLeaveReviewContexts(start,attendanceEnd,targetUserId,options?.earlyLeaveContextsRead),
  ]);
  if(userResult.error||attendanceResult.error||overrideResult.error||contractResult.error||scheduleResult.error||settingTimelineResult.error||decisionResult.error||insuranceResult.error||payrollSettingsResult.error||levelProgramResult.error)throw new Error("PAYROLL_MONTH_SNAPSHOT_READ_FAILED");
  const settingTimeline:PayrollStoreSettingTimelineRow[]=((settingTimelineResult.data??[]) as Record<string,unknown>[]).map(row=>{const rawPolicy=row.store_attendance_policies as Record<string,unknown>|Record<string,unknown>[]|null;const policy=Array.isArray(rawPolicy)?rawPolicy[0]??null:rawPolicy;return{id:Number(row.id),revision:Number(row.revision),effectiveFromBusinessDate:String(row.effective_from_business_date),lateGraceMinutes:policy?.late_grace_minutes==null?null:Number(policy.late_grace_minutes),earlyLeaveGraceMinutes:policy?.early_leave_grace_minutes==null?null:Number(policy.early_leave_grace_minutes)};});
  const settingsByDate=resolvePayrollAttendancePolicyByDate(dates,settingTimeline);
  const settingRows=((settingTimelineResult.data??[]) as Record<string,unknown>[]).map(row=>({id:Number(row.id),revision:Number(row.revision),effectiveFromBusinessDate:String(row.effective_from_business_date),hours:((Array.isArray(row.store_business_hours)?row.store_business_hours:[]) as Record<string,unknown>[]).map(hour=>({weekday:Number(hour.weekday),isClosed:Boolean(hour.is_closed),openTime:hour.open_time==null?null:String(hour.open_time).slice(0,5),closeTime:hour.close_time==null?null:String(hour.close_time).slice(0,5)}))}));
  const extraWorkSettingsByDate=new Map<string,ExtraWorkStoreSetting>();for(const date of dates){const setting=settingRows.filter(row=>row.effectiveFromBusinessDate<=date).at(-1);const weekday=new Date(`${date}T00:00:00Z`).getUTCDay();const hours=setting?.hours.find(hour=>hour.weekday===weekday);if(setting&&hours&&!hours.isClosed&&hours.openTime&&hours.closeTime)extraWorkSettingsByDate.set(date,{id:setting.id,revision:setting.revision,openTime:hours.openTime,closeTime:hours.closeTime});}
  const holidayPremiumByDate=new Map(holidayPremiumPolicies.map(holiday=>[holiday.holidayDate,holiday]));
  const decisionsByAttendanceId=new Map<number,PartTimeExtraWorkDecision>();for(const row of decisionResult.data??[]){const decision:PartTimeExtraWorkDecision={id:Number(row.id),attendanceRecordId:Number(row.attendance_record_id),decision:row.decision as PartTimeExtraWorkDecision["decision"],sourceHash:String(row.source_hash),decisionReason:row.decision_reason?String(row.decision_reason):null,decidedBy:Number(row.decided_by),decidedAt:String(row.decided_at)};decisionsByAttendanceId.set(decision.attendanceRecordId,decision);}
  const insuranceGlobal:PayrollInsuranceGlobalSettings={employeeRateBp:Number(payrollSettingsResult.data.employee_insurance_rate_bp),employerRateBp:Number(payrollSettingsResult.data.employer_insurance_rate_bp),directorEnabled:Boolean(payrollSettingsResult.data.director_insurance_enabled),directorUserId:payrollSettingsResult.data.director_insurance_user_id==null?null:Number(payrollSettingsResult.data.director_insurance_user_id),directorBaseAmount:Number(payrollSettingsResult.data.director_insurance_base_amount),directorRateBp:Number(payrollSettingsResult.data.director_insurance_rate_bp),directorEmployeeRateBp:Number(payrollSettingsResult.data.director_employee_insurance_rate_bp),settingsUpdatedAt:String(payrollSettingsResult.data.updated_at??"")||null};
  const penaltySettings:PayrollPenaltySettings={lateMajorThresholdMinutes:Number(payrollSettingsResult.data.late_major_threshold_minutes),lateMinorPenaltyMinutes:Number(payrollSettingsResult.data.late_minor_penalty_minutes),lateMajorPenaltyRateBp:Number(payrollSettingsResult.data.late_major_penalty_rate_bp),unauthorizedAbsencePenaltyDays:Number(payrollSettingsResult.data.unauthorized_absence_penalty_days)};
  const insuranceVersionsByUser=new Map<number,PayrollInsuranceSettingVersion[]>();for(const row of insuranceResult.data??[]){const version:PayrollInsuranceSettingVersion={id:Number(row.id),userId:Number(row.user_id),isEnrolled:Boolean(row.is_enrolled),insuranceBaseAmount:Number(row.insurance_base_amount),effectiveMonth:String(row.effective_month),revision:Number(row.revision),createdBy:Number(row.created_by),createdAt:String(row.created_at),note:row.note?String(row.note):null};const list=insuranceVersionsByUser.get(version.userId)??[];list.push(version);insuranceVersionsByUser.set(version.userId,list);}
  const levelProgramsByDate=selectEmployeeLevelProgramVersionsForDates(levelProgramResult.data??[],[...new Set([start,...dates])]);const levelPrograms=levelProgramsByDate.get(start)??new Map<number,EmployeeLevelProgramVersion>();const users=((userResult.data??[]) as PayrollSnapshotUserRow[]).map(user=>{const version=levelPrograms.get(Number(user.id));return version?{...user,...levelUserFieldsFromVersion(version),levelProgramVersion:version}:user;});
  const firstMonthPolicies=await (earlyFirstMonthPolicies??loadFirstMonthPolicies(users.map(user=>Number(user.id))));
  const input:BatchInput={firstMonthPolicies,levelProgramsByDate,month,dates,users,earlyLeaveContexts,attendance:(attendanceResult.data??[]) as AttendanceRow[],lateNormalizedRecordIds:new Set((overrideResult.data??[]).map(row=>Number(row.attendance_record_id))),contracts:(contractResult.data??[]).map(row=>mapContract(row as Record<string,unknown>)),schedules:(scheduleResult.data??[]).map(row=>mapSchedule(row as Record<string,unknown>)),settingsByDate,extraWorkSettingsByDate,holidayPremiumByDate,decisionsByAttendanceId,insuranceVersionsByUser,insuranceGlobal,penaltySettings};
  const directorInsuranceAmount=calculateDirectorInsurance(insuranceGlobal);const insuranceSettingsSnapshot={employeeRateBp:insuranceGlobal.employeeRateBp,employerRateBp:insuranceGlobal.employerRateBp,director:{enabled:insuranceGlobal.directorEnabled,userId:insuranceGlobal.directorUserId,baseAmount:insuranceGlobal.directorBaseAmount,rateBp:insuranceGlobal.directorRateBp,employeeRateBp:insuranceGlobal.directorEmployeeRateBp,companyPaidInsuranceTaxableAmount:calculateDirectorEmployeeInsurance(insuranceGlobal),calculatedAmount:directorInsuranceAmount,settingsUpdatedAt:insuranceGlobal.settingsUpdatedAt}};
  return{employees:calculatePayrollBatch(input),context:{users:input.users,contracts:input.contracts,attendance:input.attendance},sourceSnapshot:{engineVersion:PAYROLL_RUN_ENGINE_VERSION,calculatedAt:new Date().toISOString(),calculationEndDate,attendanceRecordIds:input.attendance.map(row=>row.id),contractRevisions:[...new Set(input.contracts.map(row=>row.revision))],scheduleRevisions:[...new Set(input.schedules.map(row=>row.revision))],levelProgramVersions:[...levelPrograms.entries()].map(([userId,version])=>({userId,...version})),storeSettingRevisions:[...new Set([...settingsByDate.values()].map(value=>value.revision).filter(value=>value!==null))],insuranceSettings:insuranceSettingsSnapshot,penaltySettings:{...penaltySettings,capturedAt:new Date().toISOString()}}};
}
