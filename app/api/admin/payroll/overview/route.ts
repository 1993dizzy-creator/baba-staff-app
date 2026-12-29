import { supabaseServer } from "@/lib/supabase/server";
import { validPayrollMonth } from "@/lib/payroll/monthly-run";
import { payrollJson, requirePayrollActor } from "@/lib/payroll/server";
import { loadPayrollOverview } from "@/lib/payroll/overview-server";
import { buildEmployeePaymentSnapshot, payrollPaymentSnapshotHash } from "@/lib/payroll/payment-snapshot";
import { loadPayrollAccounting, resolvePayrollAccounting } from "@/lib/payroll/accounting-server";
import { confirmedPayrollAccounting } from "@/lib/payroll/accounting";
import { isClosedPayrollMonth } from "@/lib/payroll/payment-period";
import { lockPaidExtraWorkReview } from "@/lib/payroll/paid-extra-work";
import { loadMealAllowanceCostSummary } from "@/lib/payroll/meal-allowance-server";
import { paidFirstMonthEmployee } from "@/lib/payroll/first-month-paid";
import { payrollReviewDates } from "@/lib/payroll/review-lines";
import { buildPayrollOverviewSummary } from "@/lib/payroll/overview";
import { sameNameLabels } from "@/lib/common/employee-display-name";
import { assessPaymentTarget } from "@/lib/payroll/payment-preflight";
// NOTE: Source Export(buildPayrollSourceExport)는 향후 APP↔T8 교차검증에서 다시 쓰므로
// 코드는 보존하되, 급여관리 메인 화면 진입 경로에서는 계산하지 않는다.
// 원천 자료가 필요하면 /api/admin/payroll/source-export 를 별도로 호출한다.

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await requirePayrollActor();
  if (auth.response) return auth.response;
  const month = validPayrollMonth(new URL(request.url).searchParams.get("month"));
  if (!month) return payrollJson({ ok: false, code: "INVALID_MONTH" }, 400);

  try {
    // mealAllowancePromise starts as soon as the payroll snapshot resolves
    // (via onSnapshotReady), not after the full overview (standing/bonus/
    // adjustments) or paymentBatch — meal allowance never reads any of
    // those, only snapshot.context.{users,contracts,attendance} and
    // snapshot.employees' userIds (see lib/payroll/overview-server.ts for
    // why that userId set is provably identical to overview.employees').
    // Assigned exactly once, before loadPayrollOverview's own internal
    // Promise.all resolves, so it is always set by the time it is awaited
    // below — the non-null assertion there reflects that guarantee, not a
    // gap: if snapshot itself fails, onSnapshotReady never runs, but then
    // overviewPromise also rejects (same snapshotPromise, awaited inside
    // loadPayrollOverview) and this catch block returns before reaching the
    // mealAllowancePromise await at all.
    // 동명이인 표시 이름(직원 ID별): 이미 읽은 직원 자료로만 만든다. 표시 전용이라 지급 hash가 걸린 employees[]에는 섞지 않는다.
    let labels = new Map<number, string>();
    let mealAllowancePromise: ReturnType<typeof loadMealAllowanceCostSummary> | undefined;
    const overviewPromise=loadPayrollOverview(month,{
      onSnapshotReady:({snapshot,period})=>{
        mealAllowancePromise=loadMealAllowanceCostSummary(month,{
          calculationEndDate:period.calculationEndDate,
          users:snapshot.context.users,
          contracts:snapshot.context.contracts,
          attendance:snapshot.context.attendance,
          payrollUserIds:snapshot.employees.map(employee=>employee.userId),
        });
        // No-op catch on a separate derived chain only, purely to prevent a
        // Node unhandled-rejection warning for the stretch of time before
        // this is awaited below — mealAllowancePromise itself is untouched
        // and still rejects (and is still awaited) normally.
        void mealAllowancePromise.catch(()=>undefined);
        labels=sameNameLabels(snapshot.context.users.filter(user=>!user.is_system_account));
      },
    });
    const paymentBatchPromise=Promise.resolve(
      supabaseServer.from("payroll_payment_batches").select("*").eq("payroll_month",`${month}-01`).maybeSingle(),
    );
    // 회계확정은 산정과 별개다. 종료된 월만 한 번 읽고, 읽지 못해도 급여 산정 화면은 그대로 보여준다.
    const accountingPromise=isClosedPayrollMonth(month)?loadPayrollAccounting(month):null;
    const [overview,{data:run,error:runError},accounting]=await Promise.all([overviewPromise,paymentBatchPromise,accountingPromise]);if(runError)throw runError;
    const paymentsPromise=run
      ? Promise.resolve(supabaseServer.from("payroll_employee_payments").select("user_id,payment_status,calculation_snapshot,calculated_net_amount,actual_paid_amount,difference_amount,difference_reason,payment_date,fund_account_id,fund_account:ledger_fund_accounts(display_name),paid_at,paid_by,paid_actor:users!payroll_employee_payments_paid_by_fkey(name,full_name,username)").eq("payroll_batch_id",run.id))
      : Promise.resolve({data:[],error:null});
    const [{data:payments,error:paymentError},mealAllowance]=await Promise.all([paymentsPromise,mealAllowancePromise!]);if(paymentError)throw paymentError;
    const paymentByUser=new Map((payments??[]).map(row=>[Number(row.user_id),row]));
    let restoredFirstMonthPayment=false;
    const employees=overview.employees.map(employee=>{
      const payment=paymentByUser.get(employee.userId);
      const raw=overview.rawByUser.get(employee.userId);
      const frozen=paidFirstMonthEmployee(payment?.payment_status,payment?.calculation_snapshot);
      if(frozen)restoredFirstMonthPayment=true;
      const accountingView=accounting?resolvePayrollAccounting(employee,raw,accounting):undefined;
      const calculationHash=frozen?payrollPaymentSnapshotHash(payment!.calculation_snapshot):raw?payrollPaymentSnapshotHash(buildEmployeePaymentSnapshot(employee,raw,overview.snapshot.sourceSnapshot as Record<string,unknown>,confirmedPayrollAccounting(accountingView))):null;
      const visibleEmployee=frozen??(payment?.payment_status==="paid"
        ? lockPaidExtraWorkReview(employee,payment.calculation_snapshot as Record<string,unknown>|null)
        : employee);
      const publicPayment=payment?{...payment}:null;
      if(publicPayment)delete publicPayment.calculation_snapshot;
      const bulkPaymentEligible = Boolean(calculationHash) && payment?.payment_status !== "paid" && (!run || Boolean(payment))
        && assessPaymentTarget(employee,overview,accountingView).isPayable;
      return{...visibleEmployee,payment:publicPayment,batchStatus:run?.status??null,batchId:run?.id??null,calculationHash,bulkPaymentEligible,accounting:accountingView,reviewDates:raw?payrollReviewDates(raw.reviews):undefined};
    });
    // Rehire/profile edits may remove an old employment interval from the live
    // candidate set. Keep the new policy's paid employee visible from its evidence.
    for(const payment of payments??[]){
      if(employees.some(employee=>employee.userId===Number(payment.user_id)))continue;
      const frozen=paidFirstMonthEmployee(payment.payment_status,payment.calculation_snapshot);
      if(!frozen)continue;
      const publicPayment={...payment};delete publicPayment.calculation_snapshot;
      employees.push({...frozen,payment:publicPayment,batchStatus:run?.status??null,batchId:run?.id??null,
        calculationHash:payrollPaymentSnapshotHash(payment.calculation_snapshot),bulkPaymentEligible:false,accounting:undefined,reviewDates:undefined});
      restoredFirstMonthPayment=true;
    }
    // 식대비용은 지급 snapshot/hash(위 employees[].calculationHash, payrollPaymentSnapshotHash)와
    // 완전히 분리된 표시 전용 집계다 — loadPayrollOverview()가 아니라 이 GET 핸들러에서만
    // 계산해 summary/projectedSummary에 얹으므로, 출근 기록이 바뀌어 식대비용이 달라져도
    // 지급 계산 hash(PAYROLL_CALCULATION_STALE 판정)에는 전혀 영향을 주지 않는다.
    //
    // users/contracts/attendance는 loadPayrollOverview()가 이미 같은 달에 대해 읽어 둔
    // snapshot.context를 그대로 재사용한다(추가 조회 없음). 🍚 배지(eligibleUserIds)도 "오늘"이
    // 아니라 "조회 중인 급여월" 기준으로, employees[](calculationHash가 걸린 배열)에는 절대
    // 섞지 않고 이 한 번의 호출 안에서 함께 계산해 응답 최상위에 별도 필드로만 내려준다 — 이
    // 화면은 과거·미래 월을 자유롭게 넘나들며 조회할 수 있으므로, 오늘 날짜를 쓰면 이후에
    // 등록된 eligibility 변경 때문에 과거 급여장부의 배지가 바뀌어 버린다.
    if(restoredFirstMonthPayment)overview.summary=buildPayrollOverviewSummary(employees.map(employee=>({...employee,payment:undefined})),overview.directorInsuranceAmount);
    const summary={...overview.summary,mealAllowanceAmount:mealAllowance.currentAmount,totalCompanyCostAmount:overview.summary.totalCompanyCostAmount+mealAllowance.currentAmount};
    const projectedSummary=overview.projectedSummary?{...overview.projectedSummary,mealAllowanceAmount:mealAllowance.projectedAmount,totalCompanyCostAmount:overview.projectedSummary.totalCompanyCostAmount+mealAllowance.projectedAmount}:null;
    const mealAllowanceEligibleUserIds=mealAllowance.eligibleUserIds;
    const displayNames=Object.fromEntries(employees.flatMap(({userId,payment})=>[userId,Number(payment?.paid_by)].flatMap(id=>{const label=labels.get(id);return label?[[id,label]]:[];})));
    return payrollJson({ok:true,month,asOfDate:overview.period.asOfDate,future:overview.period.future,monthClosed:isClosedPayrollMonth(month),employees,summary,projectedSummary,mealAllowancePolicyMissing:mealAllowance.policyMissing,mealAllowanceEligibleUserIds,attendanceBonusEligibleUserIds:overview.attendanceBonusEligibleUserIds,paymentBatch:run??null,accountingState:accounting?.state??null,displayNames});
  } catch {
    return payrollJson({ ok: false, code: "PAYROLL_OVERVIEW_READ_FAILED" }, 500);
  }
}
