"use client";
import { Suspense, useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import Container from "@/components/Container";
import LoadingState from "@/components/LoadingState";
import { BarSheet } from "@/components/bar/keeping/KeepingUi";
import { ledgerMonthHref, selectedLedgerMonth } from "@/lib/ledger/month-query";
import { getBusinessDate } from "@/lib/common/business-time";
import { useLanguage } from "@/lib/language-context";
import { ui } from "@/lib/styles/ui";
import styles from "./card-settlements.module.css";
import { groupCardDeposits } from "@/lib/ledger/card-deposit-display";
import { CARD_AUTO_ALLOCATED_STATUS, sumCardMoney } from "@/lib/ledger/card-settlements";
import type { AutoCardFeeMonth } from "@/lib/ledger/card-fee-policy";
import CardFeeAnalysis, { CardFeeHistory, type CardFeeEstimateView, type CardFeeHistoryView, type CardFeeView } from "./CardFeeAnalysis";
import ManualCardSaleForm from "./ManualCardSaleForm";
import { CardDepositResult, manualCardLabel } from "./CardDepositForm";
import type { CardDepositEvidence } from "@/lib/ledger/card-deposit-verification";
type Account = { id: number; code: string; display_name: string };
type Sale = { id: number; business_date: string; amount: number; allocatedGrossAmount: number; outstandingGrossAmount: number };
type Rec = { id: number; deposit_date: string; deposit_amount: number; matched_gross_amount: number; difference_amount: number; status: string; confirmed_at: string | null; confirmed_by: number | null; cancelled_at: string | null; cancelled_by: number | null; cancel_reason: string | null; memo: string | null; destination: { display_name: string } | null };
type Data = { month:string; canVerifyManualSales?: boolean; accounts: Account[]; sales: Sale[]; monthlySales: Sale[]; priorUnreconciledSales: Sale[]; totalReconciliationCount:number; totalHistoryCount:number; totalCancelledCount:number; reconciliations: Rec[]; summary: { monthlyCardGross: number; monthlyReconciledGross: number; monthlySettledGross:number; monthlyUnreconciledGross: number; totalUnreconciledGross: number; cardPendingBalance: number; monthlyUnallocatedGross: number; monthlyPending: number | null; bookedExceptionFees: number | null; unexplainedDifference: number | null; legacyDepositReviewCount: number; actualCardDeposits: number; monthlyUnmatchedDeposits: number; monthlyCompletedGross: number; monthlyCompletedDeposit: number; monthlyCompletedDifference: number; actualDifferenceRate: number | null } };
type FeeState = { autoFeeMonths:AutoCardFeeMonth[]; autoStatus:string; remainingRate:number|null; confirmedRate:number|null;  month:string; hasCardSales:boolean; historicalConfirmedFee:number; currentOutstanding:number; projectedTotalFee:number; monthEndFee:number; finalConfirmedFee:number|null; monthClosed:boolean; earlierUnconfirmedMonth:string|null; blockerReason:string|null; canConfirm:boolean; canCancel:boolean; closure:{ id:number; fee_amount:number|string; confirmed_at:string; memo?:string|null; finalization_business_date?:string|null }|null; estimate?:CardFeeEstimateView; feeHistory?:CardFeeHistoryView; settlementStatus?:CardFeeView["settlementStatus"]; estimateException?:CardFeeView["estimateException"] };
type DepositLine ={ id: number; pos_card_transaction_id: number; allocated_gross_amount: number | string; sale: { id: number; business_date: string; amount: number | string; source_type?: string; memo?: string | null; source_key?: string | null } | null };
const monthNow = () => getBusinessDate().slice(0, 7);
const money = (n: number) => `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 3 }).format(n)} ₫`;
const shortDate = (date:string) => `${date.slice(5,7)}/${date.slice(8,10)}`;
const cardText = {
  ko: {
    title:"카드 정산",previous:"이전",next:"다음",previousMonth:"이전 달",nextMonth:"다음 달",selectMonth:"월 선택",
    cardStatus:"카드 현황",cardSales:"카드매출",monthEndSettled:"월말까지 정산 반영",monthEndUnsettled:"월말 미정산",
    monthlyUnallocated:"선택월 현재 미배분액", monthlyPending:"선택월 현재 실제 정산대기", accountPending:"전체 실제 카드대기 계정", allUnallocated:"전체 미배분 총액 (참고)",
    exceptionBooked:"과거 예외마감 추정 비용 (반영 완료)", discrepancy:"미배분 총액과 계정 잔액의 기타 차이", pendingReview:"미연결·부분입금 및 기타 차이를 확인해주세요.",
    priorUnsettled:"이전월 미정산",posDetail:"POS 상세",
    depositHistory:"카드 입금 내역",deposit:"입금",noDeposits:"등록된 카드 입금이 없습니다.",
    unmatched:"미연결",partial:"부분 연결",cancelled:"취소",depositTitle:"카드 입금",close:"닫기",
    actualDeposit:"실제 입금",appliedToSales:"카드매출 반영",cancelDeposit:"입금 취소",confirmCancel:"취소 확정",back:"돌아가기",cancelRecord:"취소 기록",noReason:"사유 기록 없음",cancelReason:"취소 사유",
    depositOn:"입금",saleDate:"매출일",
    appliedSales:"반영된 카드매출",legacyHint:"카드매출 배분이 복원되지 않은 과거 입금입니다. 입금을 취소·재등록하지 말고 장부 관리자에게 배분 복원을 요청하세요.",autoAppliedHint:"실제 입금액만큼 오래된 카드매출부터 자동 반영되었습니다.",
    posCardDetail:"POS 카드매출 상세",source:"원본",ledger:"장부",loading:"불러오는 중…",loadingPage:"카드 정산을 불러오는 중…",
    readFailed:"조회 실패",posFailed:"POS 조회 실패",cancelledMessage:"카드 입금을 취소하고 역분개했습니다.",cancelFailed:"취소 실패",
    cancelHint:"카드 입금 기록을 취소합니다. 입금 이동을 역분개하고 반영된 카드매출을 다시 미정산으로 돌립니다. 기록은 취소 이력으로 보존됩니다.",historicalDifferenceCancelHint:"이 입금에 기록된 과거 정산 차액도 함께 역분개됩니다.",
    cardFee:"카드 수수료",feeCurrentMonthHint:"마지막 입금 확인 및 관리자 정산 확정 후 해당 매출월에 반영됩니다.",feeNoSales:"선택월 카드매출이 없어 수수료 확정이 필요 없습니다.",
    feeReadOnly:"월마감 완료 · 읽기 전용",cancelFee:"수수료 확정 취소",feeCancelHint:"월말 수수료 비용을 역분개하고 소진한 카드매출을 다시 미정산으로 돌립니다. 확정 기록은 취소 이력으로 보존됩니다.",
    feeCancelled:"카드 수수료 확정을 취소하고 역분개했습니다.",feeSettled:"카드대금 정산을 완료하고 실제 수수료를 확정했습니다.",settleFailed:"정산 실패",
    settlePosMismatch:"POS와 장부 카드매출이 달라 확정하지 않았습니다. 매출 동기화를 먼저 확인하세요.",settleNoDeposit:"이 달 매출에 배분된 익월 카드입금이 없어 확정할 수 없습니다.",settleAmountChanged:"확인한 금액과 현재 차액이 달라 확정하지 않았습니다. 새로고침 후 다시 확인하세요.",
    feeBlockLegacy:"카드매출 배분이 복원되지 않은 과거 입금이 있어 확정할 수 없습니다. 입금을 취소·재등록하지 말고 배분 복원 후 확정하세요.",feeBlockEarlier:"{month} 카드 정산을 먼저 처리합니다.",feeBlockPending:"카드 미정산 잔액이 수수료보다 적습니다. 카드 입금 기록을 확인하세요.",
  },
  vi: {
    title:"Quyết toán thẻ",previous:"Trước",next:"Sau",previousMonth:"Tháng trước",nextMonth:"Tháng sau",selectMonth:"Chọn tháng",
    cardStatus:"Tình hình thẻ",cardSales:"Doanh thu thẻ",monthEndSettled:"Tiền thẻ đã phân bổ đến cuối tháng",monthEndUnsettled:"Chưa quyết toán cuối tháng",
    monthlyUnallocated:"Chưa phân bổ hiện tại của tháng đã chọn", monthlyPending:"Tiền thẻ thực tế đang chờ của tháng đã chọn", accountPending:"Tổng số dư tài khoản thẻ chờ", allUnallocated:"Tổng tiền chưa phân bổ (tham khảo)",
    exceptionBooked:"Chi phí ước tính chốt ngoại lệ đã ghi sổ", discrepancy:"Chênh lệch khác giữa tiền chưa phân bổ và số dư tài khoản", pendingReview:"Kiểm tra khoản tiền về chưa kết nối, phân bổ một phần và các chênh lệch khác.",
    priorUnsettled:"Chưa quyết toán từ tháng trước",posDetail:"Chi tiết POS",
    depositHistory:"Lịch sử tiền thẻ về",deposit:"Tiền về",noDeposits:"Chưa có khoản tiền thẻ nào.",
    unmatched:"Chưa kết nối",partial:"Kết nối một phần",cancelled:"Đã hủy",depositTitle:"Tiền thẻ về",close:"Đóng",
    actualDeposit:"Tiền thực nhận",appliedToSales:"Trừ vào doanh thu thẻ",cancelDeposit:"Hủy tiền về",confirmCancel:"Xác nhận hủy",back:"Quay lại",cancelRecord:"Lịch sử hủy",noReason:"Không có lý do",cancelReason:"Lý do hủy",
    depositOn:"Tiền về",saleDate:"Ngày bán",
    appliedSales:"Doanh thu thẻ đã trừ",legacyHint:"Khoản tiền về cũ chưa được phân bổ vào doanh thu thẻ. Đừng hủy hay ghi nhận lại; hãy báo quản lý sổ sách để khôi phục phân bổ.",autoAppliedHint:"Đã tự động trừ vào doanh thu thẻ cũ nhất trước, đúng bằng số tiền thực nhận.",
    posCardDetail:"Chi tiết doanh thu thẻ POS",source:"Nguồn",ledger:"Sổ cái",loading:"Đang tải…",loadingPage:"Đang tải quyết toán thẻ…",
    readFailed:"Tải thất bại",posFailed:"Tải chi tiết POS thất bại",cancelledMessage:"Đã hủy tiền thẻ về và ghi bút toán đảo.",cancelFailed:"Hủy thất bại",
    cancelHint:"Hủy bản ghi tiền thẻ về. Bút toán tiền về sẽ được đảo và doanh thu thẻ đã trừ trở lại trạng thái chưa quyết toán. Lịch sử được giữ lại.",historicalDifferenceCancelHint:"Chênh lệch quyết toán cũ của khoản này cũng sẽ được đảo.",
    cardFee:"Phí thẻ",feeCurrentMonthHint:"Phí được ghi nhận vào tháng bán hàng sau khi kiểm tra khoản tiền về cuối cùng và quản trị viên xác nhận quyết toán.",feeNoSales:"Tháng đã chọn không có doanh thu thẻ nên không cần xác nhận phí.",
    feeReadOnly:"Đã chốt sổ · Chỉ xem",cancelFee:"Hủy xác nhận phí",feeCancelHint:"Chi phí phí thẻ cuối tháng sẽ được đảo và doanh thu thẻ đã dùng trở lại chưa quyết toán. Lịch sử xác nhận được giữ lại.",
    feeCancelled:"Đã hủy xác nhận phí thẻ và ghi bút toán đảo.",feeSettled:"Đã hoàn tất quyết toán tiền thẻ và xác nhận phí thực tế.",settleFailed:"Quyết toán thất bại",
    settlePosMismatch:"Doanh thu thẻ POS và sổ cái khác nhau nên chưa xác nhận. Hãy kiểm tra đồng bộ doanh thu trước.",settleNoDeposit:"Chưa có tiền thẻ về sau tháng này được trừ vào doanh thu tháng này nên chưa thể xác nhận.",settleAmountChanged:"Số tiền đã kiểm tra khác chênh lệch hiện tại nên chưa xác nhận. Hãy tải lại và kiểm tra lại.",
    feeBlockLegacy:"Có khoản tiền về cũ chưa phân bổ vào doanh thu thẻ nên chưa thể xác nhận. Đừng hủy hay ghi nhận lại; hãy xác nhận sau khi khôi phục phân bổ.",feeBlockEarlier:"Hãy xác nhận phí thẻ tháng {month} trước.",feeBlockPending:"Số dư thẻ chờ quyết toán nhỏ hơn phí. Hãy kiểm tra tiền thẻ về.",
  },
} as const;
type CardText = typeof cardText["ko"] | typeof cardText["vi"];
// Normal deposits (matched / auto_allocated) carry no badge; only exceptional states are labelled.
const exceptionLabel = (status:string,text:CardText) => status==="unmatched"?text.unmatched:status==="partial"?text.partial:status==="cancelled"?text.cancelled:null;
const isLegacyPending = (status:string) => status==="unmatched"||status==="partial";
function feeBlockerText(reason:string|null|undefined,earlierMonth:string|null|undefined,text:CardText) {
  if (reason==="month_closed") return null;
  if (reason==="legacy_unallocated_deposits") return text.feeBlockLegacy;
  if (reason==="earlier_month_unconfirmed") return text.feeBlockEarlier.replace("{month}",(earlierMonth??"").slice(0,7));
  if (reason==="insufficient_card_pending") return text.feeBlockPending;
  return null;
}
const monthNoticeCardStyle: CSSProperties = { padding: "10px 12px", borderRadius: 14, background: "#fff", border: "1px solid #e5e7eb" };
const monthControlStyle: CSSProperties = { marginTop: 8, display: "grid", gridTemplateColumns: "auto 1fr auto", gap: 8 };
const monthButtonStyle: CSSProperties = { ...ui.button, padding: "9px 10px", borderRadius: 10, fontSize: 12, fontWeight: 800 };
const monthInputStyle: CSSProperties = { ...ui.input, width: "100%", minWidth: 0, padding: "9px 10px", fontSize: 13, borderRadius: 10 };
function CardSettlementsContent() {
  const {lang}=useLanguage(), t=cardText[lang];
  const router=useRouter(), pathname=usePathname(), searchParams=useSearchParams();
  const month=selectedLedgerMonth(searchParams.get("month"),monthNow());
  const [loadedData, setData] = useState<Data | null>(null);
  const [message, setMessage] = useState(""), [working, setWorking] = useState(false);
  const [drilldown, setDrilldown] = useState<Record<string, unknown> | null>(null);
  const [inspectedDeposit,setInspectedDeposit]=useState<Rec|null>(null);
  const [cancelOpen,setCancelOpen]=useState(false), [cancelReason,setCancelReason]=useState("");
  const [depositDetail,setDepositDetail]=useState<(CardDepositEvidence & { lines: DepositLine[] }) | null>(null);
  const depositLines: DepositLine[] | undefined = depositDetail?.lines;
  const [loadedFee,setFee]=useState<FeeState|null>(null);
  const [readFailure, setReadFailure] = useState<{ month: string; fee?: boolean; data?: boolean } | null>(null);
  const [feeCancelOpen,setFeeCancelOpen]=useState(false), [feeCancelReason,setFeeCancelReason]=useState("");
  const data=loadedData?.month===month?loadedData:null;
  const fee=loadedFee?.month===month?loadedFee:null;
  const depositButtonRef=useRef<HTMLButtonElement|null>(null), feeButtonRef=useRef<HTMLButtonElement>(null);
  const inspectVersion = useRef(0);
  const load = useCallback(async (signal?: AbortSignal) => {
    const r = await fetch(`/api/admin/ledger/card-settlements?month=${month}`, { cache: "no-store", signal }), b = await r.json();
    if (!r.ok) throw new Error(b.code);
    if (!signal?.aborted) setData(b);
  }, [month]);
  // Month-level card fee state; deposits and fee changes both move its numbers.
  const loadFee = useCallback(async (signal?: AbortSignal) => {
    const r = await fetch(`/api/admin/ledger/card-fees?month=${month}`, { cache: "no-store", signal }), b = await r.json();
    if (!r.ok) throw new Error(b.code);
    if (!signal?.aborted) setFee(b);
  }, [month]);
  useEffect(() => {
    ++inspectVersion.current;setData(null);setFee(null);setInspectedDeposit(null);setDepositDetail(null);setCancelOpen(false);setCancelReason("");setFeeCancelOpen(false);setFeeCancelReason("");setDrilldown(null);setMessage("");setReadFailure(null);
    const controller = new AbortController();
    void load(controller.signal).catch(() => { if (!controller.signal.aborted) setReadFailure(state => ({ ...state, month, data: true })); });
    void loadFee(controller.signal).catch(() => { if (!controller.signal.aborted) setReadFailure(state => ({ ...state, month, fee: true })); });
    return () => controller.abort();
  }, [load,loadFee,month]);
  const reloadAll = async () => { await load(); await loadFee(); };
  async function cancelFee() {
    if (!fee?.closure || !feeCancelReason.trim()) return;
    setWorking(true);
    try {
      const r = await fetch(`/api/admin/ledger/card-fees/${fee.closure.id}/cancel`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: feeCancelReason.trim() }) }), b = await r.json();
      if (!r.ok) throw new Error(b.code);
      setFeeCancelOpen(false); setFeeCancelReason(""); setMessage(t.feeCancelled);
      await reloadAll();
    } catch (e) { setMessage(`${t.cancelFailed}: ${(e as Error).message}`); } finally { setWorking(false); }
  }
  // Card payment settlement: the server re-checks POS/ledger parity and books the actual remainder once.
  async function settleFee(confirmedFee: number) {
    if (!fee || fee.closure || working) return;
    setWorking(true); setMessage("");
    try {
      const r = await fetch("/api/admin/ledger/card-fees", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ month, lastDepositConfirmed: true, confirmedFee }) }), b = await r.json();
      if (!r.ok) throw new Error(b.code==="POS_LEDGER_CARD_MISMATCH"?t.settlePosMismatch:b.code==="NO_SETTLEMENT_DEPOSIT"?t.settleNoDeposit:b.code==="CONFIRMED_FEE_MISMATCH"?t.settleAmountChanged:b.code);
      setMessage(t.feeSettled);
      await reloadAll();
    } catch (e) { setMessage(`${t.settleFailed}: ${(e as Error).message}`); } finally { setWorking(false); }
  }
  function selectMonth(nextMonth:string) {
    if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(nextMonth))return;
    ++inspectVersion.current;setData(null);setFee(null);setInspectedDeposit(null);setDepositDetail(null);setCancelOpen(false);setCancelReason("");setFeeCancelOpen(false);setFeeCancelReason("");setDrilldown(null);setMessage("");
    router.push(ledgerMonthHref(pathname,searchParams.toString(),nextMonth),{scroll:false});
  }
  function shiftMonth(delta:number) {
    const date=new Date(`${month}-01T00:00:00Z`);
    date.setUTCMonth(date.getUTCMonth()+delta);
    selectMonth(date.toISOString().slice(0,7));
  }
  async function inspect(row: Rec) {
    const version = ++inspectVersion.current;
    setMessage(""); setCancelOpen(false); setCancelReason(""); setDepositDetail(null); setInspectedDeposit(row);
    try {
      const r = await fetch(`/api/admin/ledger/card-settlements/${row.id}`, { cache: "no-store" }), b = await r.json();
      if (!r.ok) throw new Error(b.code);
      if (version === inspectVersion.current) setDepositDetail(b.reconciliation);
    } catch (e) { if (version === inspectVersion.current) setMessage(`${t.readFailed}: ${(e as Error).message}`); }
  }
  const closeInspected = () => { ++inspectVersion.current; setInspectedDeposit(null); setDepositDetail(null); setCancelOpen(false); setCancelReason(""); };
  const inspectedGross=Number(inspectedDeposit?.matched_gross_amount);
  // Historical matched rows may carry a booked difference; cancelling reverses it too.
  const inspectedHasDifference=Number(inspectedDeposit?.difference_amount)>0;
  const inspectedWasAuto=inspectedDeposit?.status===CARD_AUTO_ALLOCATED_STATUS;
  async function openPos(id: number) {
    try {
      const r = await fetch(`/api/admin/ledger/transactions/${id}/pos-drilldown`, { cache: "no-store" }), b = await r.json();
      if (!r.ok) throw new Error(b.code);
      setDrilldown(b.drilldown);
    } catch (e) { setMessage(`${t.posFailed}: ${(e as Error).message}`); }
  }
  async function cancelReconciliation() {
    if (!inspectedDeposit || inspectedDeposit.status === "cancelled" || !cancelReason.trim()) return;
    setWorking(true);
    try {
      const r = await fetch(`/api/admin/ledger/card-settlements/${inspectedDeposit.id}/cancel`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason: cancelReason.trim() }),
      }), b = await r.json();
      if (!r.ok) throw new Error(b.code);
      setMessage(t.cancelledMessage);
      closeInspected();
      await reloadAll();
    } catch (e) {
      setMessage(`${t.cancelFailed}: ${(e as Error).message}`);
    } finally {
      setWorking(false);
    }
  }
  const depositGroups = groupCardDeposits(data?.reconciliations ?? [], month);
  // Deposit rows show deposit_date; sale rows show business_date. Label both so equal dates are not read as one state.
  const depositDateLabel = (date:string) => lang==="vi" ? `${t.depositOn} ${shortDate(date)}` : `${shortDate(date)} ${t.depositOn}`;
  const saleDateLabel = (date:string) => `${t.saleDate} ${shortDate(date)}`;
  function renderDeposit(row: Rec) {
    const exception = exceptionLabel(row.status,t);
    return <article key={row.id} className={`${styles.depositRow} ${styles.compactDeposit}`}>
      <button type="button" disabled={working} className={styles.depositDetail} onClick={e=>{depositButtonRef.current=e.currentTarget;void inspect(row);}}>
        <span className={styles.depositWhen}><time dateTime={row.deposit_date}>{depositDateLabel(row.deposit_date)}</time>{exception?<span className={`${styles.statusBadge} ${row.status==="cancelled"?styles.cancelledBadge:styles.warningBadge}`}>{exception}</span>:null}</span>
        <strong className={styles.depositAmount}>{money(Number(row.deposit_amount))}</strong>
      </button>
      <button type="button" disabled={working} className={styles.detailChevron} aria-label={`${row.deposit_date} ${t.depositTitle}`} onClick={e=>{depositButtonRef.current=e.currentTarget;void inspect(row);}}>›</button>
    </article>;
  }
  return <Container noPaddingTop noPaddingBottom><main className={styles.page}>
    <header className={styles.header}><h1>{t.title}</h1></header>
    <section style={monthNoticeCardStyle} aria-label={t.selectMonth}><div style={monthControlStyle}>
      <button type="button" disabled={working} onClick={()=>shiftMonth(-1)} aria-label={t.previousMonth} style={monthButtonStyle}>{t.previous}</button>
      <input type="month" disabled={working} value={month} onChange={e=>selectMonth(e.target.value)} aria-label={t.selectMonth} style={monthInputStyle}/>
      <button type="button" disabled={working} onClick={()=>shiftMonth(1)} aria-label={t.nextMonth} style={monthButtonStyle}>{t.next}</button>
    </div></section>
    {message&&!inspectedDeposit&&!feeCancelOpen?<p role="status" className={styles.notice}>{message}</p>:null}
    {data?<>
      {data.canVerifyManualSales ? <ManualCardSaleForm lang={lang} onChanged={reloadAll} /> : null}
      <section className={`${styles.card} ${styles.cardStatus}`} aria-label={lang==="vi"?"Theo tháng bán thẻ":"카드매출 발생월 기준"}>
        <h2>{t.cardStatus} ({lang==="vi"?`T${Number(month.slice(5,7))}`:`${Number(month.slice(5,7))}월`})</h2>
        <div className={styles.grid}>
          <Card title={`💳 ${t.cardSales}`} value={money(data.summary.monthlyCardGross)}/>
          <Card title={`✅ ${t.monthEndSettled}`} value={money(data.summary.monthlySettledGross)}/>
          <Card title={`⏳ ${t.monthEndUnsettled}`} value={money(data.summary.monthlyUnreconciledGross)}/>
          <Card title={t.monthlyUnallocated} value={data.summary.monthlyUnallocatedGross == null ? "—" : money(data.summary.monthlyUnallocatedGross)}/>
          <Card title={t.monthlyPending} value={data.summary.monthlyPending == null ? "—" : money(data.summary.monthlyPending)}/>
          <Card title={t.accountPending} value={money(data.summary.cardPendingBalance)}/>
          <Card title={t.exceptionBooked} value={data.summary.bookedExceptionFees == null ? "—" : money(data.summary.bookedExceptionFees)}/>
          <Card title={t.allUnallocated} value={money(data.summary.totalUnreconciledGross)}/>
        </div>
        {data.summary.unexplainedDifference ? <p className={styles.notice}>{t.discrepancy} · {money(data.summary.unexplainedDifference)}</p> : null}
        {data.summary.monthlyPending == null || data.summary.legacyDepositReviewCount > 0 ? <p className={styles.hint}>{t.pendingReview}</p> : null}
      </section>
      {/* Card fees per sale month: one unified card (KPIs, status, collapsed details) and the historical rates below. */}
      <section className={`${styles.card} ${styles.cardFee}`} aria-label={t.cardFee}>
        <h2>💳 {t.cardFee}</h2>
        {!fee?<p className={styles.empty}>{readFailure?.month === month && readFailure.fee ? t.readFailed : t.loading}</p>
        :fee.blockerReason==="current_month"||fee.blockerReason==="future_month"?<p className={styles.hint}>{t.feeCurrentMonthHint}</p>
        :!fee.hasCardSales?<p className={styles.hint}>{t.feeNoSales}</p>
        :<CardFeeAnalysis key={month} fee={fee} lang={lang} canSettle={fee.canConfirm} settling={working} onSettle={settleFee}
          notices={[fee.closure?null:fee.autoStatus==="review_required"?(lang==="vi"?"Cần kiểm tra dữ liệu quyết toán thẻ.":"카드 정산 데이터를 확인해주세요."):null,fee.closure?null:feeBlockerText(fee.blockerReason,fee.earlierUnconfirmedMonth,t)].filter((notice):notice is string=>Boolean(notice))}
          footer={fee.closure?(fee.canCancel?<button ref={feeButtonRef} type="button" disabled={working} className={styles.secondary} style={{width:"100%"}} onClick={()=>{setMessage("");setFeeCancelReason("");setFeeCancelOpen(true);}}>{t.cancelFee}</button>:<p className={styles.hint}>{t.feeReadOnly}</p>):null}/>}
        {/* Actual historical rates by sale month; shown for any selected month. */}
        {fee?.feeHistory?<CardFeeHistory history={fee.feeHistory} lang={lang}/>:null}
      </section>
      {data.priorUnreconciledSales.length?<p className={styles.hint}>↪️ {t.priorUnsettled} {money(sumCardMoney(data.priorUnreconciledSales.map(sale=>sale.outstandingGrossAmount)))}</p>:null}
      <section className={`${styles.card} ${styles.cardDeposits}`} aria-label={lang==="vi"?"Theo tháng tiền thẻ về":"카드입금월 기준"}>
        <h2>🏦 {t.depositHistory}</h2>
        <dl className={styles.depositTotals}><div><dt>{t.deposit}</dt><dd>{money(data.summary.actualCardDeposits)}</dd></div></dl>
        {data.reconciliations.length===0?<p className={styles.empty}>{t.noDeposits}</p>:<div className={styles.depositScroll}><div className={styles.list}>
          {depositGroups.deposits.map(renderDeposit)}
          {depositGroups.cancelled.map(renderDeposit)}
        </div></div>}
      </section>
      {inspectedDeposit?<BarSheet kind="full" compact title={`${inspectedDeposit.deposit_date} ${t.depositTitle}`} closeLabel={t.close} saving={working} onClose={closeInspected} returnFocusRef={depositButtonRef} footer={inspectedDeposit.status==="cancelled"?<button type="button" className={styles.secondary} onClick={closeInspected}>{t.close}</button>:cancelOpen?<div className={styles.actions}><button type="button" disabled={working} className={styles.secondary} onClick={()=>{setCancelOpen(false);setCancelReason("");}}>{t.back}</button><button type="button" disabled={working||!cancelReason.trim()} className={styles.danger} onClick={()=>void cancelReconciliation()}>{t.confirmCancel}</button></div>:<div className={styles.actions}><button type="button" disabled={working} className={styles.danger} onClick={()=>{setMessage("");setCancelOpen(true);}}>{t.cancelDeposit}</button><button type="button" className={styles.secondary} onClick={closeInspected}>{t.close}</button></div>}>
        {message?<p role="status" className={styles.notice}>{message}</p>:null}
        {/* matched and auto_allocated share one layout: the gross applied to sales is shown as stored. */}
        <div className={styles.grid}><Card title={t.actualDeposit} value={money(Number(inspectedDeposit.deposit_amount))}/><Card title={t.appliedToSales} value={money(inspectedGross)}/></div>
        <p className={styles.hint}>{inspectedDeposit.destination?.display_name??"-"}</p>{inspectedDeposit.memo?<p className={styles.hint}>{inspectedDeposit.memo}</p>:null}
        {depositDetail?.deposit ? <CardDepositResult lang={lang} record={depositDetail} /> : null}
        {inspectedWasAuto?<p className={styles.hint}>{t.autoAppliedHint}</p>:null}
        {isLegacyPending(inspectedDeposit.status)?<p className={styles.notice}>{t.legacyHint}</p>:null}
        {depositLines?.length?<section aria-label={t.appliedSales}><h3 className={styles.sectionTitle}>{t.appliedSales}</h3><div className={styles.list}>{depositLines.map(line=><article key={line.id} className={styles.saleRow}>
          <div className={styles.saleHeading}>{line.sale?<time dateTime={line.sale.business_date}>{saleDateLabel(line.sale.business_date)}</time>:<span>#{line.pos_card_transaction_id}</span>}<strong>{money(Number(line.allocated_gross_amount))}</strong>{line.sale?.source_type === "manual"
            ? <span>{manualCardLabel[lang]} · #{line.pos_card_transaction_id}</span>
            : <button type="button" className={styles.secondary} onClick={()=>void openPos(Number(line.pos_card_transaction_id))}>{t.posDetail}</button>}</div>
          {line.sale?.source_key ? <p className={styles.hint} style={{ overflowWrap: "anywhere" }}>#{line.pos_card_transaction_id} · {line.sale.source_key}</p> : null}
          {line.sale?.source_type === "manual" && line.sale.memo ? <p className={styles.hint}>{line.sale.memo}</p> : null}
        </article>)}</div></section>:null}
        {inspectedDeposit.status==="cancelled"?<div className={styles.cancelRecord}><strong>{t.cancelRecord}</strong><p>{inspectedDeposit.cancel_reason??t.noReason}</p><small>{inspectedDeposit.cancelled_at?new Date(inspectedDeposit.cancelled_at).toLocaleString(lang==="vi"?"vi-VN":"ko-KR",{timeZone:"Asia/Ho_Chi_Minh"}):"-"}</small></div>:null}
        {cancelOpen?<div className={styles.cancelPanel}>
          <p>{t.cancelHint}{inspectedHasDifference?` ${t.historicalDifferenceCancelHint}`:""}</p>
          <label>{t.cancelReason}<textarea required disabled={working} value={cancelReason} onChange={e=>setCancelReason(e.target.value)} className={styles.input} rows={3}/></label>
        </div>:null}
      </BarSheet>:null}
      {feeCancelOpen&&fee?.closure?<BarSheet kind="full" compact title={`${month} ${t.cancelFee}`} closeLabel={t.close} saving={working} onClose={()=>setFeeCancelOpen(false)} returnFocusRef={feeButtonRef} footer={<div className={styles.actions}><button type="button" disabled={working} className={styles.secondary} onClick={()=>{setFeeCancelOpen(false);setFeeCancelReason("");}}>{t.back}</button><button type="button" disabled={working||!feeCancelReason.trim()} className={styles.danger} onClick={()=>void cancelFee()}>{t.confirmCancel}</button></div>}>
        {message?<p role="status" className={styles.notice}>{message}</p>:null}
        <div className={styles.cancelPanel}>
          <p>{t.feeCancelHint}</p>
          <label>{t.cancelReason}<textarea required disabled={working} value={feeCancelReason} onChange={e=>setFeeCancelReason(e.target.value)} className={styles.input} rows={3}/></label>
        </div>
      </BarSheet>:null}
      {drilldown?<BarSheet kind="full" compact topAligned title={t.posCardDetail} closeLabel={t.close} onClose={()=>setDrilldown(null)} footer={<button type="button" className={styles.secondary} onClick={()=>setDrilldown(null)}>{t.close}</button>}>
        <p className={styles.hint}>{t.source} {money(Number(drilldown.sourceAmount??0))} · {t.ledger} {money(Number(drilldown.ledgerAmount??0))}</p>
        {((drilldown.payments as Array<Record<string,unknown>>)||[]).map((payment,i)=><p className={styles.hint} key={String(payment.paymentId??i)}>{String(payment.refNo??"-")} · {String(payment.refDate??"-")} · {String(payment.paymentMethod??"-")} · {money(Number(payment.paymentAmount??0))}</p>)}
      </BarSheet>:null}
    </>:readFailure?.month===month&&readFailure.data?<p role="alert" className={styles.empty}>{t.readFailed}</p>:<LoadingState label={t.loadingPage} variant="page"/>}
  </main></Container>;
}
export default function CardSettlementsPage() {
  const {lang}=useLanguage();
  return <Suspense fallback={<Container noPaddingTop><LoadingState label={cardText[lang].loadingPage} variant="page"/></Container>}><CardSettlementsContent/></Suspense>;
}
function Card({title,value}:{title:string;value:string}) {return <article className={styles.miniCard}><span>{title}</span><strong>{value}</strong></article>;}
