"use client";

import type { PaymentMode } from "@/lib/partners/policy";

import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import Container from "@/components/Container";
import InventoryLoadingCard from "@/components/inventory/InventoryLoadingCard";
import InventoryProjectionResolution, { type InventoryProjectionIssue } from "@/components/ledger/InventoryProjectionResolution";
import Link from "next/link";
import { sumPayableAmounts, type PayablePeriodSummary } from "@/lib/ledger/payables";
import { formatCardSettlementRate } from "@/lib/ledger/card-settlements";
import { useLanguage } from "@/lib/language-context";
import { isAdmin } from "@/lib/supabase/auth";
import { ui } from "@/lib/styles/ui";
import {
  BarField,
  BarSegmentedControl,
  BarSheet,
  dangerButtonStyle,
  keepingInputStyle,
  primaryButtonStyle,
  secondaryButtonStyle,
} from "@/components/bar/keeping/KeepingUi";
import {
  entryDisplaySubtotal,
  isPayrollPaymentOutflow,
  compareLedgerEntriesByDisplayTime,
  withPaymentDifferenceAdjustments,
  type LedgerEntry,
  type LedgerEntryItem,
  isHiddenRentAllocation,
} from "@/lib/ledger/entries";
import { entryFilterHeaderAmount, entryMatchesListFilter, LEDGER_ENTRY_FILTERS, ledgerEntryFilterLabel, reviewCountsByDate, type LedgerEntryFilter } from "@/lib/ledger/entry-list-filter";
import { readEditedLedger } from "@/lib/ledger/entry-save-refresh";
import { ledgerMonthHref, selectedLedgerMonth } from "@/lib/ledger/month-query";
import { reserveEntryTypeLabel } from "@/lib/ledger/reserve-text";
import { ledgerSettingsText } from "@/lib/ledger/settings-text";
import ReserveEntryHistoryList, { type ReserveHistoryEntry } from "@/components/ledger/ReserveEntryHistoryList";
import { categoryNameEmoji, chooseLedgerEntryEmoji, EMPLOYEE_COST_EMOJI, entryCategoryEmoji, ledgerPartyEmoji } from "@/lib/ledger/entry-display-emoji";
import { entryDisplayBadgeEmoji, entryDisplayBadgeKind, entryDisplayBadgeLabel } from "@/lib/ledger/entry-display-badge";
import { entryDisplayAmount, entryDisplayAmountSign, entryDisplayAmountTone } from "@/lib/ledger/entry-display-amount";
import { accountTransferBadgeLabel, shortLedgerAccountName } from "@/lib/ledger/entry-display-account";
import { balanceAdjustmentListTitle } from "@/lib/ledger/entry-list-title";
import { reserveHistoryAsOf } from "@/lib/ledger/reserve-history-as-of";
import { buildFundAccountLog, fundAccountLogFallbackTitle, fundAccountLogRoute, fundAccountLogTypeLabel, type FundAccountLogRow } from "@/lib/ledger/fund-account-log";
import { groupPayableRows, groupPayableRowsByMonth, latestPayableMonth } from "@/lib/ledger/payable-date-groups";
import {
  formatLedgerAmountInput,
  parseLedgerAmount,
  sanitizeLedgerAmountInput,
} from "@/lib/ledger/manual-entry-amount";
import {
  inventoryManualCategoryOptions,
  isPayrollAdvanceManualAction,
  MANUAL_EXPENSE_SPECIAL_ACTIONS,
  manualExpenseCategoryLabel,
  manualExpenseSpecialActionLabel,
  payrollAdvanceDefaultMemo,
  isSupplierPrepaymentManualAction,
  SUPPLIER_PREPAYMENT_MANUAL_ACTION,
  fixedSheetEntryProblem,
  type FixedSheetEntryProblem,
} from "@/lib/ledger/manual-entry-policy";
import styles from "./entries.module.css";
import InventoryPurchaseCaseSummary from "@/components/ledger/InventoryPurchaseCaseSummary";
import { normalizePayableRequestId, sendPayablePayment, type PayablePaymentBody } from "@/lib/ledger/payable-payment-client";
import { payablePaymentOccurredAt } from "@/lib/common/business-time";
import { fixedManualKeyMatches, manualEntryMatches, type FixedManualEntry, type ManualEntryStatus } from "@/lib/ledger/manual-entry-verification";
import { checkLedgerDraft, finishLedgerDraft, keepLedgerDraft, ledgerDraftSession, parkLedgerDraft,
  resumeLedgerDraft, type LedgerPostflight } from "@/lib/ledger/verification-draft";
import { payablePaymentErrorMessage } from "@/lib/ledger/payable-payment-messages";
import { findInventoryLedgerFocus, ledgerHrefWithoutInventoryFocus, parseInventoryLedgerFocus, parsePayablePartyFocus, parseTransactionLedgerFocus } from "@/lib/ledger/inventory-entry-focus";
import PayablePaymentRecovery, { PayablePaymentRefreshButton } from "@/components/ledger/PayablePaymentRecovery";
import PurchaseSettlementDetails from "@/components/ledger/PurchaseSettlementDetails";
import SettlementPeriodSummary from "@/components/ledger/SettlementPeriodSummary";
import { SettlementWorkBanner } from "@/components/ledger/SettlementWorkBanner";
import { readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { groupDatesBySettlementPeriod, periodSelectionState, setDatesSelected, type SettlementPeriod, type SettlementPolicyValue } from "@/lib/ledger/settlement-periods";
import { InventoryWorkBanner } from "@/components/ledger/InventoryWorkBanner";
import { entryStatusReason } from "@/lib/ledger/entry-status-reason";
import MonthCloseSheet from "./MonthCloseSheet";
import PartnerSelect from "./PartnerSelect";
import ManualDisplayEditor, { LedgerEditShell } from "./ManualDisplayEditor";
import { AccountField, ManualTransactionDelete, ManualTransactionEditor, manualCategoryOptions } from "./ManualTransactionForm";
import { CardDepositFields, cardDepositText, useCardDepositDraft, useCardDepositSources } from "../card-settlements/CardDepositForm";
import CancelledManualTransactions from "./CancelledManualTransactions";
import ManualDisplayHistory from "./ManualDisplayHistory";
import RevenueReclassification from "./RevenueReclassification";
import PaymentVerificationSection, { type Verification } from "./PaymentVerificationSection";
import { InventoryPurchaseStatus, PrepaidExpenseStatus, inventoryEntryIssues } from "./EntryStatusSections";
import InventoryPurchaseCaseDetails from "@/components/ledger/InventoryPurchaseCaseDetails";
import { planPartialPayablePayment } from "@/lib/ledger/partial-payable-payment";
import { groupPayablesForDisplay, groupPaymentsByDate } from "@/lib/ledger/payable-display-groups";
import { getBusinessDate } from "@/lib/common/business-time";
import { groupPayrollAdvanceEmployees, type PayrollAdvanceEmployee } from "@/lib/ledger/payroll-advance";
import { pendingSheetAdvance } from "@/lib/ledger/sheet-payroll-advance-client";
import SheetPayrollAdvance, { SeparateAdvanceCheck, sheetAdvanceKnows, sheetAdvanceMessage } from "./SheetPayrollAdvance";
import { adminUsersText } from "@/lib/text/admin-users";

type Account = {
  id: number;
  code: string;
  type: string;
  display_name: string;
  is_active: boolean;
  is_business_fund: boolean;
  balance: number;
  openingBalance: number;
  reserveTotal: number;
  availableBalance: number;
  reserves: Array<{
    id: number;
    name: string;
    currentAmount: number;
    linkedRecurringSourceKeyPrefix: string | null;
  }>;
};
type Category = {
  id: number;
  name: string;
  kind: "income" | "expense";
  parent_id: number | null;
  parent?: { name?: string } | null;
};
type Partner = {
  id: number;
  name: string;
  ledgerPartyId: number;
  partnerType: string;
  partnerSubtypeId: number | null;
  partnerSubtypeCode: string | null;
  emoji: string;
  manualExpenseCategoryId: number | null;
  manualExpenseCategoryName: string | null;
  paymentMode: PaymentMode;
  defaultFundAccountId: number | null;
  isActive: boolean;
};
type LedgerSummary = {
  income: number;
  salesIncome: number;
  otherIncome: number;
  receivedIncome: number;
  salesReceipts?: number;
  otherCashIncome?: number;
  expense: number;
  operatingProfit: number;
  paidExpense: number;
  displayedExpense: number;
  actualCashOutflow: number;
  cardSettlementDifference: number;
  cardGrossSales: number;
  monthlySettledGross: number;
  actualCardDeposits: number;
  unsettledCardGross: number;
};
type LedgerData = {
  inventoryProjectionIssues?: InventoryProjectionIssue[];
  payrollPaymentGroupIssues?: import("@/lib/ledger/payroll-payment-groups").PayrollPaymentGroupIssue[];
  month: string;
  fundsView: {
    month: string;
    mode: "live" | "provisional" | "closed_snapshot";
    asOf: string;
    businessDateExclusive: string | null;
  };
  summary: LedgerSummary;
  accounts: Account[];
  categories: Category[];
  partners: Partner[];
  entries: LedgerEntry[];
};
type EntryFilter = LedgerEntryFilter;
type EntryType = "expense" | "income" | "transfer" | "balance_adjustment";
type CandidateDraft = {
  item: LedgerEntryItem;
  resolution: "" | "immediate" | "payable" | "verification_pending";
  categoryId: string;
  fundAccountId: string;
  partyId: string;
  memo: string;
};
type ConfirmedEditDraft = {
  item: LedgerEntryItem;
  paymentMode: "immediate" | "payable";
  categoryId: string;
  fundAccountId: string;
  dueDate: string;
  amount: string;
  memo: string;
  reason: string;
};
type MealAdjustDraft = {
  finalAmount: string;
  reason: string;
};
type DateGroup = {
  date: string;
  rows: LedgerEntry[];
  income: number;
  expense: number;
  // Single-amount filters (결제/카드/이체/조정/투자금/준비금): sum of visible display amounts.
  filterAmount: number | null;
  // Prepaid allocations listed that day: monthly P&L only, never in 지출.
  allocation: number;
};
type PayableParty = PayablePeriodSummary & { partyId:number; partyName:string; partnerType:string|null; outstandingAmount:number; partialPaidAmount:number; totalOpenAmount:number; openCount:number; oldestDate?:string; nearestDueDate?:string|null; recentPaymentDate?:string|null; settlementPolicy?:SettlementPolicyValue|null; settlementPeriods?:SettlementPeriod[]|null; settlementAsOf?:string; settlementMonth?:string; balanceAnchors?:readonly unknown[] };
type PayablesSummary = { month:string; summary:PayablePeriodSummary; totalOutstanding:number; parties:PayableParty[]; payables:PayableRow[]; verification?:Verification };
type PayableRow = { id:number; party_id:number; original_amount:number; paidAmount?:number; outstandingAmount:number; settlementStatus?:"paid"|"partial"|"unpaid"; expense:{business_date:string;source_snapshot?:Record<string,unknown>|null;display_snapshot?:Record<string,unknown>|null;memo?:string|null}|null };
type PayableHistoryRow = PayableRow & { paidAmount:number; settlementStatus:"paid"|"partial"|"unpaid" };
type PayablePaymentHistory = { id:number; business_date:string; amount:number|string; memo:string|null; movements?:Array<{fund_account:{display_name:string}|null}>; allocations?:Array<{payable_id:number;allocated_amount:number|string}> };
type PayableDetail = { party:{id:number;name:string}; payables:PayableRow[]; payments?:PayablePaymentHistory[]; totalOutstanding:number };
type CardSettlementSummary = { monthlyCardGross:number; monthlySettledGross:number; monthlyUnreconciledGross:number; monthlySettlementDifference:number; totalUnreconciledGross:number; cardPendingBalance:number };
type InvestmentEntryType = "opening" | "contribution" | "adjustment";
type InvestmentEvent = { investmentId:number; participantId:number; participantName:string; entryType:InvestmentEntryType; amount:number; businessDate:string; occurredAt:string; fundAccountId:number|null; fundAccountName:string|null; reason:string|null };
type InvestmentSummary = { openingCumulative:number; periodOpening:number; periodContribution:number; periodAdjustment:number; periodNetChange:number; closingCumulative:number };
type InvestmentParticipant = InvestmentSummary & { participantId:number; participantName:string };
type InvestmentHeaderSummary = { month: string; configured: boolean; periodNetChange: number };
type InvestmentsData = { month:string; configured:boolean; summary:InvestmentSummary; participants:InvestmentParticipant[]; events:InvestmentEvent[] };
type MonthCloseState = { month: string; state: "open" | "closed" | "reopened"; revision: number | null };
const accountEmoji = (code:string,type:string) => code === "card_clearing" || type === "card_clearing" ? "💳" : code === "store_cash" ? "💵" : type === "personal_custody" || code.endsWith("_personal_custody") ? "👤" : "🏦";

const currentMonth = () => getBusinessDate().slice(0, 7);
const localTime = () =>
  new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 16);
const money = (amount: number) =>
  `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 }).format(Math.round(amount))} ₫`;
const payableReviewAmount = new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 3 });
const amountClassByTone = { income: styles.amountIncome, expense: styles.amountExpense, transfer: styles.amountTransfer };
const investmentChartChange = (amount: number) => {
  const sign = amount < 0 ? "-" : amount > 0 ? "+" : "";
  return `${sign}${Math.round(Math.abs(amount) / 100_000) / 10}tr`;
};
const payableNumber = (amount: number) =>
  new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Math.round(amount));
const sanitizeLedgerDecimalAmount = (input: string) => {
  const normalized = input.replace(/,/g, "").replace(/[^\d.]/g, "");
  const dot = normalized.indexOf(".");
  const integerSource = dot < 0 ? normalized : normalized.slice(0, dot);
  const integer = integerSource.replace(/^0+(?=\d)/, "");
  if (dot < 0) return integer;
  return `${integer || "0"}.${normalized.slice(dot + 1).replace(/\./g, "").slice(0, 3)}`;
};
const formatLedgerDecimalAmount = (input: string) => {
  const [integer = "", fraction] = input.split(".");
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
};
const accountShortName: Record<string, string> = {
  store_cash: "현금",
  vuong_personal_custody: "개인(Vương)",
  cho_personal_custody: "개인(Cho)",
  baba_corporate_bank: "법인",
};
const accountOrder: Record<string, number> = {
  store_cash: 0,
  baba_corporate_bank: 1,
  vuong_personal_custody: 2,
  cho_personal_custody: 3,
};

const monthNoticeCardStyle: CSSProperties = {
  padding: "10px 12px",
  borderRadius: 10,
  background: "#f9fafb",
  border: "1px solid #e5e7eb",
};
const monthControlStyle: CSSProperties = {
  marginTop: 8,
  display: "grid",
  gridTemplateColumns: "auto 1fr auto",
  gap: 8,
};
const monthButtonStyle: CSSProperties = {
  ...ui.button,
  padding: "9px 10px",
  borderRadius: 10,
  fontSize: 12,
  fontWeight: 800,
};
const monthInputStyle: CSSProperties = {
  ...ui.input,
  width: "100%",
  minWidth: 0,
  padding: "9px 10px",
  fontSize: 13,
  borderRadius: 10,
};

function LedgerEntriesContent() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const requestedMonth = searchParams.get("month");
  const businessMonth = currentMonth();
  const month = selectedLedgerMonth(requestedMonth, businessMonth);
  function selectMonth(nextMonth: string) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(nextMonth)) return;
    setLoading(true);
    router.push(ledgerMonthHref(pathname, searchParams.toString(), nextMonth), { scroll: false });
  }
  const { lang } = useLanguage(),
    vi = lang === "vi";
  const [data, setData] = useState<LedgerData | null>(null),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [notice, setNotice] = useState(""),
    [monthCloseState, setMonthCloseState] = useState<MonthCloseState | null>(null);
  const [filter, setFilter] = useState<EntryFilter>("all"),
    [search, setSearch] = useState(""),
    [manualOpen, setManualOpen] = useState(false),
    [selected, setSelected] = useState<LedgerEntry | null>(null),
    [candidateDraft, setCandidateDraft] = useState<CandidateDraft | null>(null),
    [openingExpanded, setOpeningExpanded] = useState(false),
    [balanceExpanded, setBalanceExpanded] = useState(false),
    [logAccountId, setLogAccountId] = useState<number | null>(null),
    [payableExpanded, setPayableExpanded] = useState(false),
    [payables, setPayables] = useState<PayablesSummary | null>(null),
    [payableParty, setPayableParty] = useState<(PayableParty & {viewMonth:string; workScope?:string; focusPeriodKey?:string}) | null>(null);
  const [saving, setSaving] = useState(false),
    [detailMessage, setDetailMessage] = useState(""),
    [posDetail, setPosDetail] = useState<Record<string, unknown> | null>(null),
    [expandedDates, setExpandedDates] = useState<Set<string>>(() => new Set()),
    [historyExpanded, setHistoryExpanded] = useState(false);
  const [cardSettlementExpanded,setCardSettlementExpanded]=useState(false),
    [cardSettlement,setCardSettlement]=useState<{month:string;summary:CardSettlementSummary}|null>(null),
    [cardSettlementError,setCardSettlementError]=useState<{month:string;message:string}|null>(null);
  const [investmentExpanded,setInvestmentExpanded]=useState(false),
    [investments,setInvestments]=useState<InvestmentsData|null>(null),
    [investmentsError,setInvestmentsError]=useState<{month:string;message:string}|null>(null);
  // Bumped by every applied load() so a later investments read can't reuse pre-mutation data.
  const [investmentsVersion,bumpInvestmentsVersion]=useReducer((version:number)=>version+1,0);
  const [inventoryWorkRevision, refreshInventoryWork] = useReducer((version: number) => version + 1, 0);
  const projectionDetailsRef = useRef<HTMLDetailsElement>(null);
  // Settles when the latest load() has its ledger and month-close answers, or gave up.
  const coreReadRef = useRef<Promise<void> | null>(null);
  const [cancelledVersion, setCancelledVersion] = useState(0);
  // Collapsed-header summary (mode=summary), loaded with the page. A reducer keeps the
  // existing useState order intact.
  const [investmentSummary,setInvestmentSummary]=useReducer((_:InvestmentHeaderSummary|null,next:InvestmentHeaderSummary|null)=>next,null);
  const [auxiliaryStatus, setAuxiliaryStatus] = useReducer(
    (state: { month: string; payables: "loading" | "ready" | "error"; investments: "loading" | "ready" | "error" }, action: Partial<typeof state>) => ({ ...state, ...action }),
    { month: "", payables: "loading", investments: "loading" },
  );
  const investmentsLoadedKeyRef = useRef("");
  const cardSettlementLoadedKeyRef = useRef("");
  const [reopenSheetOpen, setReopenSheetOpen] = useState(false),
    [reopenReason, setReopenReason] = useState(""),
    [reopening, setReopening] = useState(false),
    [reopenError, setReopenError] = useState("");
  const [closeSheetOpen, setCloseSheetOpen] = useState(false);
  const closed = monthCloseState?.month === month && monthCloseState.state === "closed";
  const payablesReady = payables?.month === month;
  const payablesFailed = auxiliaryStatus.month === month && auxiliaryStatus.payables === "error";
  const investmentSummaryFailed = auxiliaryStatus.month === month && auxiliaryStatus.investments === "error";
  const workScope = useWorkBannerScope();
  const [payablesScope, setPayablesScope] = useState<string | null>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null),
    closeButtonRef = useRef<HTMLButtonElement>(null),
    initializedMonthRef = useRef(""),
    loadRequestSequenceRef = useRef(0),
    loadLanguageRef = useRef(vi);
  useLayoutEffect(() => { loadLanguageRef.current = vi; }, [vi]);
  const editRefreshControllerRef = useRef<AbortController | null>(null);
  const editViewRef = useRef({ month, selectionId: selected?.id ?? null, version: 0 });
  useLayoutEffect(() => {
    editViewRef.current = { month, selectionId: selected?.id ?? null, version: editViewRef.current.version + 1 };
    editRefreshControllerRef.current?.abort();
  }, [month, selected?.id, workScope]);
  useEffect(() => () => { editRefreshControllerRef.current?.abort(); }, []);
  const load = useCallback(
    async (signal?: AbortSignal, { silent = false, requirePayables = false, verifiedCurrent }: {
      silent?: boolean; requirePayables?: boolean; verifiedCurrent?: () => boolean;
    } = {}) => {
      const requestedMonth = month;
      const requestedScope = readWorkBannerScope();
      if (!signal) refreshInventoryWork();
      editRefreshControllerRef.current?.abort();
      const requestSequence = ++loadRequestSequenceRef.current;
      let coreSettled = () => {};
      coreReadRef.current = new Promise<void>(resolve => { coreSettled = resolve; });
      if (!silent) setLoading(true);
      setError("");
      try {
        // The ledger and month-close status are required together. Independent
        // auxiliary reads must not block them, or apply after a newer load/month.
        const current = () => !signal?.aborted && requestSequence === loadRequestSequenceRef.current && (verifiedCurrent?.() ?? true);
        setPayables(null);
        setInvestmentSummary(null);
        setAuxiliaryStatus({ month: requestedMonth, payables: "loading", investments: "loading" });
        const payablesRefresh = (async () => {
          try {
            const response = await fetch(`/api/admin/ledger/payables?month=${requestedMonth}`, { cache: "no-store", signal });
            const body = await response.json();
            if (!response.ok || body?.month !== requestedMonth) throw new Error("PAYABLES_LOAD_FAILED");
            if (!current() || (requestedScope !== null && readWorkBannerScope() !== requestedScope)) return false;
            setPayables(body);
            setPayablesScope(requestedScope);
            setAuxiliaryStatus({ payables: "ready" });
            return true;
          } catch {
            if (current() && (requestedScope === null || readWorkBannerScope() === requestedScope)) setAuxiliaryStatus({ payables: "error" });
            return false;
          }
        })();
        void (async () => {
          try {
            const response = await fetch(`/api/admin/ledger/investments?month=${requestedMonth}&mode=summary`, { cache: "no-store", signal });
            const body = await response.json();
            if (!response.ok || body?.month !== requestedMonth || typeof body.configured !== "boolean") throw new Error("INVESTMENTS_LOAD_FAILED");
            if (!current()) return;
            setInvestmentSummary({ month: requestedMonth, configured: body.configured, periodNetChange: Number(body.periodNetChange) || 0 });
            setAuxiliaryStatus({ investments: "ready" });
          } catch {
            if (current()) setAuxiliaryStatus({ investments: "error" });
          }
        })();
        const [ledgerResponse, closeResponse] = await Promise.all([
          fetch(`/api/admin/ledger?month=${requestedMonth}&scope=entries`, { cache: "no-store", signal }),
          fetch(`/api/admin/ledger/month-close?month=${requestedMonth}&mode=status`, { cache: "no-store", signal }),
        ]);
        const [ledgerBody, closeBody] = await Promise.all([ledgerResponse.json(), closeResponse.json()]);
        coreSettled();
        if (!ledgerResponse.ok || !closeResponse.ok)
          throw new Error(ledgerBody.code ?? closeBody.code ?? "LOAD_FAILED");
        // Stale-response guard: this response is applied only if (a) its own fetch
        // wasn't aborted, (b) no newer load() call has started since (sequence ref,
        // covers both AbortController-cancelled and plain manual reloads), and
        // (c) each API body's own `month` — when present — still matches what we asked for.
        if (!current()) return null;
        if (
          (ledgerBody.month && ledgerBody.month !== requestedMonth) ||
          (closeBody.month && closeBody.month !== requestedMonth)
        )
          return null;
        setData(ledgerBody);
        setMonthCloseState({
          month: requestedMonth,
          state: closeBody.state === "closed" || closeBody.state === "reopened" ? closeBody.state : "open",
          revision: typeof closeBody.closure?.revision === "number" ? closeBody.closure.revision : null,
        });
        // Any applied reload (incl. after a save) makes cached investments stale.
        bumpInvestmentsVersion();
        if (requirePayables && (!await payablesRefresh || !current() || readWorkBannerScope() !== requestedScope)) return null;
        return ledgerBody as LedgerData;
      } catch (cause) {
        if ((cause as Error).name !== "AbortError" && requestSequence === loadRequestSequenceRef.current)
          setError(
            loadLanguageRef.current
              ? "Không thể tải sổ. Vui lòng thử lại sau."
              : "장부를 불러오지 못했습니다. 잠시 후 다시 시도해주세요.",
          );
        return null;
      } finally {
        coreSettled();
        if (!silent && !signal?.aborted && requestSequence === loadRequestSequenceRef.current) setLoading(false);
      }
    },
    [month],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => {
      controller.abort();
      // Invalidate this in-flight request (and any concurrent manual load() call,
      // e.g. from a save handler) so its response can never land after a newer one.
      loadRequestSequenceRef.current += 1;
    };
  }, [load]);
  useEffect(() => {
    if (!cardSettlementExpanded) return;
    const requestedMonth = month;
    // Reopening the section reuses this month's loaded summary until the ledger reloads.
    const key = `${requestedMonth}:${investmentsVersion}`;
    if (cardSettlementLoadedKeyRef.current === key) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`/api/admin/ledger/card-settlements?month=${requestedMonth}`, {cache:"no-store",signal:controller.signal});
        const body = await response.json();
        if (!response.ok) throw new Error(body.code);
        if (controller.signal.aborted || (body.month && body.month !== requestedMonth)) return;
        cardSettlementLoadedKeyRef.current = key;
        setCardSettlement({month:requestedMonth,summary:body.summary});
        setCardSettlementError(null);
      } catch {
        if (!controller.signal.aborted) setCardSettlementError({month:requestedMonth,message:vi?"Không thể tải tình hình thẻ. Hãy mở trang chi tiết.":"카드 정산 현황을 불러오지 못했습니다. 상세 페이지에서 다시 확인해주세요."});
      }
    })();
    return () => controller.abort();
  }, [cardSettlementExpanded,month,vi,investmentsVersion]);
  // Investments load like card settlement: only when the section is opened (or the
  // manual-entry sheet needs participants), once per month and ledger reload.
  const investmentsNeeded = investmentExpanded || manualOpen;
  useEffect(() => {
    if (!investmentsNeeded) return;
    const requestedMonth = month;
    const key = `${requestedMonth}:${investmentsVersion}`;
    if (investmentsLoadedKeyRef.current === key) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`/api/admin/ledger/investments?month=${requestedMonth}`, { cache: "no-store", signal: controller.signal });
        const body = await response.json() as InvestmentsData & { code?: string };
        if (controller.signal.aborted || (body?.month && body.month !== requestedMonth)) return;
        if (!response.ok || typeof body?.configured !== "boolean") throw new Error(body?.code ?? "INVESTMENTS_LOAD_FAILED");
        investmentsLoadedKeyRef.current = key;
        setInvestments(body);
        setInvestmentsError(null);
      } catch {
        if (controller.signal.aborted) return;
        setInvestments(null);
        setInvestmentsError({
          month: requestedMonth,
          message: vi
            ? "Không thể tải tình hình vốn góp. Vui lòng thử lại sau."
            : "투자금 현황을 불러오지 못했습니다. 잠시 후 다시 시도해주세요.",
        });
      }
    })();
    return () => controller.abort();
  }, [investmentsNeeded, month, investmentsVersion, vi]);
  const regularEntries = useMemo(() => (data?.entries ?? []).filter((entry) => !entry.isSystemAdjustment), [data?.entries]);
  // Adds display-only [조정] rows for payable-payment differences (조정 filter only).
  // Account log rows link to the month's entry detail when the transaction is listed.
  const entryByTransaction = useMemo(() => {
    const map = new Map<number, LedgerEntry>();
    for (const entry of data?.entries ?? []) {
      if (entry.transactionId == null) continue;
      const current = map.get(entry.transactionId);
      if (!current || (current.isSystemAdjustment && !entry.isSystemAdjustment)) map.set(entry.transactionId, entry);
    }
    return map;
  }, [data?.entries]);
  const logAccount = data?.month === month && logAccountId != null
    ? (data.accounts ?? []).find((account) => account.id === logAccountId) ?? null
    : null;
  const listEntries = useMemo(() => withPaymentDifferenceAdjustments(data?.entries ?? []), [data?.entries]);
  const groups = useMemo(() => {
    const keyword = search.trim().toLocaleLowerCase(),
      byDate = new Map<string, DateGroup>();
    // The filter keeps system adjustments hidden (only user-facing
    // adjustments, under 조정) and reserve rows to 전체/준비금.
    for (const entry of listEntries) {
      if (isHiddenRentAllocation(entry)) continue;
      if (!entryMatchesListFilter(entry, filter)) continue;
      if (
        keyword &&
        !`${entryDisplayTitle(entry, lang)} ${entryMeta(entry, lang)} ${entry.accountName ?? ""} ${entry.categoryName ?? ""} ${entry.memo ?? ""} ${entryDisplayBadgeLabel(entryDisplayBadgeKind(entry), lang)} ${(entry.payablePayments ?? []).map((payment) => `#${payment.transactionId}`).join(" ")}`
          .toLocaleLowerCase()
          .includes(keyword)
      )
        continue;
      const group = byDate.get(entry.businessDate) ?? {
        date: entry.businessDate,
        rows: [],
        income: 0,
        expense: 0,
        filterAmount: null,
        allocation: 0,
      };
      group.rows.push(entry);
      if (entry.prepaidAllocation) group.allocation += entry.amount * entry.economicEffectSign;
      const headerAmount = entryFilterHeaderAmount(entry, filter);
      if (headerAmount !== null) {
        group.filterAmount = (group.filterAmount ?? 0) + headerAmount;
        byDate.set(entry.businessDate, group);
        continue;
      }
      // Net corrections/reversals into the day subtotal via economicEffectSign
      // without touching the row's own displayed (always-positive) amount.
      const subtotal = entryDisplaySubtotal(entry);
      group.income += subtotal.income;
      group.expense += subtotal.expense;
      byDate.set(entry.businessDate, group);
    }
    for (const group of byDate.values()) {
      group.rows.sort(compareLedgerEntriesByDisplayTime);
    }
    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  }, [listEntries, filter, lang, search]);
  const businessAccounts = useMemo(
    () =>
      (data?.accounts ?? [])
        .filter(
          (account) =>
            account.is_active &&
            account.is_business_fund &&
            account.type !== "card_clearing",
        )
        .sort(
          (a, b) => (accountOrder[a.code] ?? 99) - (accountOrder[b.code] ?? 99),
        ),
    [data?.accounts],
  );
  const openingTotal = useMemo(
    () =>
      businessAccounts.reduce(
        (sum, account) => sum + account.openingBalance,
        0,
      ),
    [businessAccounts],
  );
  const currentBalanceTotal = useMemo(
    () => businessAccounts.reduce((sum, account) => sum + account.balance, 0),
    [businessAccounts],
  );
  const balanceDeltaByCode = useMemo(
    () =>
      new Map(
        businessAccounts.map((account) => [
          account.code,
          account.balance - account.openingBalance,
        ]),
      ),
    [businessAccounts],
  );
  // 2×2 KPI grid: cash and the corporate bank on the first row, the two
  // personal custody accounts on the second.
  const primaryBalanceAccounts = useMemo(
    () => businessAccounts.filter((account) => account.type !== "personal_custody"),
    [businessAccounts],
  );
  const personalBalanceAccounts = useMemo(
    () => businessAccounts.filter((account) => account.type === "personal_custody"),
    [businessAccounts],
  );
  // Display-only regrouping: unresolved payment-verification items become the last "기타" row.
  const payableDisplay = useMemo(() => groupPayablesForDisplay(
    payables?.parties ?? [],
    payables?.payables ?? [],
    payables?.month === month ? payables.verification?.items ?? [] : [],
  ), [payables, month]);
  const activeInvestments = investments && investments.month === month ? investments : null;
  // Header: full data when this month's section was opened, otherwise the light summary.
  const investmentHeader: InvestmentHeaderSummary | null = activeInvestments
    ? { month, configured: activeInvestments.configured, periodNetChange: activeInvestments.summary.periodNetChange }
    : investmentSummary?.month === month ? investmentSummary : null;
  const largestParticipantInvestment = Math.max(0, ...(activeInvestments?.participants ?? []).map(participant=>Math.max(participant.openingCumulative,participant.closingCumulative)));
  const todayKey = getBusinessDate();
  const pastGroups = useMemo(
    () => groups.filter((group) => group.date < todayKey),
    [groups, todayKey],
  );
  const remainingGroups = useMemo(
    () => groups.filter((group) => group.date >= todayKey),
    [groups, todayKey],
  );
  const historyOpen =
    (Boolean(search.trim()) && pastGroups.length > 0) || historyExpanded;
  // Whole-month counts, so collapsed headers and 지난 내역 don't depend on the
  // active filter, search or which dates are expanded.
  const reviewCounts = useMemo(() => reviewCountsByDate(listEntries), [listEntries]);
  const pastReviewCount = useMemo(
    () => [...reviewCounts].reduce((sum, [date, count]) => date < todayKey ? sum + count : sum, 0),
    [reviewCounts, todayKey],
  );
  useEffect(() => {
    if (!data || data.month !== month || initializedMonthRef.current === month)
      return;
    const dates = [
        ...new Set(regularEntries.map((entry) => entry.businessDate)),
      ].sort(),
      today = getBusinessDate(),
      defaultDate = dates.includes(today) ? today : dates.at(-1);
    setExpandedDates(defaultDate ? new Set([defaultDate]) : new Set());
    setHistoryExpanded(false);
    initializedMonthRef.current = month;
  }, [data, month, regularEntries]);
  function shiftMonth(delta: number) {
    const date = new Date(`${month}-01T00:00:00Z`);
    date.setUTCMonth(date.getUTCMonth() + delta);
    // Flip to the loading UI in the same render as the month switch itself (batched
    // with setMonth), so there is no in-between frame where the new month's title
    // could paint next to the previous month's still-attached numbers.
    setLoading(true);
    selectMonth(date.toISOString().slice(0, 7));
  }
  async function reopenMonth() {
    const reason = reopenReason.trim();
    if (!reason || reopening || !closed) return;
    setReopening(true);
    setReopenError("");
    try {
      const response = await fetch("/api/admin/ledger/month-close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reopen", month, reason }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.code ?? "MONTH_REOPEN_FAILED");
      setReopenSheetOpen(false);
      setReopenReason("");
      const fresh = await load();
      if (fresh) {
        setNotice(vi ? "Đã mở lại tháng để kiểm tra." : "월마감을 다시 열었습니다. 장부를 검토할 수 있습니다.");
      }
    } catch (cause) {
      setReopenError((cause as Error).message);
    } finally {
      setReopening(false);
    }
  }
  async function openEntry(entry: LedgerEntry) {
    setSelected(entry);
    setCandidateDraft(null);
    setDetailMessage("");
    setPosDetail(null);
    if (entry.drilldown === "pos" && entry.transactionId) {
      try {
        const response = await fetch(
            `/api/admin/ledger/transactions/${entry.transactionId}/pos-drilldown`,
            { cache: "no-store" },
          ),
          body = await response.json();
        if (!response.ok) throw new Error(body.code);
        setPosDetail(body.drilldown);
      } catch {
        setDetailMessage(
          vi
            ? "Không thể tải chi tiết hóa đơn POS."
            : "POS 영수증 상세를 불러오지 못했습니다.",
        );
      }
    }
  }
  // Deep link from the Inventory daily sync: ?month=&inventoryLogId=&sourceKey= opens the
  // exact receipt's entry once. The parameters are then dropped from the URL (replace,
  // no new history entry), so closing the sheet, a remount, a month switch or
  // back/forward never reopens it; only an explicit new link does.
  const focusParam = parseInventoryLedgerFocus(searchParams);
  const focusLogId = focusParam?.logId ?? null, focusSourceKey = focusParam?.sourceKey ?? null;
  const focusProjection = searchParams.get("inventoryProjection") === "1";
  const [focusItemKey, setFocusItemKey] = useState<string | null>(null);
  const focusHandledRef = useRef("");
  useEffect(() => {
    if (focusLogId === null || focusSourceKey === null) {
      focusHandledRef.current = "";
      return;
    }
    if (loading || !data || data.month !== month) return;
    const handledKey = `${month}:${focusSourceKey}:${focusProjection}`;
    if (focusHandledRef.current === handledKey) return;
    focusHandledRef.current = handledKey;
    router.replace(ledgerHrefWithoutInventoryFocus(pathname, searchParams.toString()), { scroll: false });
    const issue = data.inventoryProjectionIssues?.find(row => row.inventoryLogId === focusLogId
      || row.rootInventoryLogId === focusLogId || row.relatedLogIds?.includes(focusLogId));
    const issueRow = document.getElementById(`inventory-projection-row-${issue?.inventoryLogId ?? focusLogId}`);
    const found = findInventoryLedgerFocus(data.entries, { logId: focusLogId, sourceKey: focusSourceKey });
    if (found && !(focusProjection && issueRow)) {
      setFilter("all");
      setSearch("");
      setExpandedDates((dates) => new Set(dates).add(found.entry.businessDate));
      if (found.entry.businessDate < getBusinessDate()) setHistoryExpanded(true);
      setFocusItemKey(found.itemKey);
      setSelected(found.entry);
      setCandidateDraft(null);
      setDetailMessage("");
      setPosDetail(null);
      return;
    }
    if (issueRow) {
      if (projectionDetailsRef.current) projectionDetailsRef.current.open = true;
      issueRow.scrollIntoView({ block: "center" });
      issueRow.focus({ preventScroll: true });
      return;
    }
    setNotice(vi
      ? `Không tìm thấy bút toán của phiếu nhập gốc #${focusLogId} trong tháng ${month}.`
      : `원입고 #${focusLogId}의 장부내역을 ${month}에서 찾지 못했습니다.`);
  }, [data, focusLogId, focusSourceKey, focusProjection, loading, month, pathname, router, searchParams, vi]);
  // ?month=&transactionId= (e.g. from 임대료 관리) opens that transaction's detail once,
  // including rows the daily list hides; the parameter is then dropped like the receipt link.
  const focusTransactionId = parseTransactionLedgerFocus(searchParams);
  const transactionFocusHandledRef = useRef("");
  useEffect(() => {
    if (focusTransactionId === null || loading || !data || data.month !== month) return;
    const handledKey = `${month}:${focusTransactionId}`;
    if (transactionFocusHandledRef.current === handledKey) return;
    transactionFocusHandledRef.current = handledKey;
    router.replace(ledgerHrefWithoutInventoryFocus(pathname, searchParams.toString()), { scroll: false });
    // A billed-amount correction has no row of its own: open the purchase it corrects.
    const found = data.entries.find(entry => entry.transactionId === focusTransactionId) ??
      data.entries.find(entry => entry.items.some(item => item.billedCorrection?.corrections.some(correction => correction.transactionId === focusTransactionId)));
    if (found) {
      setSelected(found);
      setCandidateDraft(null);
      setDetailMessage("");
      setPosDetail(null);
      return;
    }
    setNotice(vi
      ? `Không tìm thấy giao dịch #${focusTransactionId} trong tháng ${month}.`
      : `장부 #${focusTransactionId}를 ${month}에서 찾지 못했습니다.`);
  }, [data, focusTransactionId, loading, month, pathname, router, searchParams, vi]);
  function editCandidate(item: LedgerEntryItem) {
    if (selected && item.candidateId) {
      const draft: CandidateDraft = {
        item,
        resolution: selected.defaultResolution ?? "",
        categoryId: String(item.categoryId ?? ""),
        fundAccountId: String(selected.defaultFundAccountId ?? ""),
        partyId: "",
        memo: "",
      };
      setCandidateDraft(draft);
    }
  }
  async function resolveCandidate() {
    if (!selected || !candidateDraft?.item.candidateId) return;
    if (!candidateDraft.resolution) {
      setDetailMessage(vi ? "Vui lòng chọn phương thức xử lý." : "처리 방식을 선택해주세요.");
      return;
    }
    const partyId = selected.partyId ?? (candidateDraft.resolution === "immediate" ? null :
      data?.partners.find((partner) => partner.isActive && String(partner.id) === candidateDraft.partyId)?.ledgerPartyId ?? null);
    if (candidateDraft.resolution !== "immediate" && partyId == null) {
      setDetailMessage(vi ? "Vui lòng chọn đối tác để ghi nhận công nợ." : "미지급 등록을 위해 거래처를 선택해주세요.");
      return;
    }
    setSaving(true);
    setDetailMessage("");
    try {
      const response = await fetch(
          `/api/admin/ledger/candidates/${candidateDraft.item.candidateId}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              resolution: candidateDraft.resolution,
              categoryId: Number(candidateDraft.categoryId),
              partyId,
              fundAccountId:
                candidateDraft.resolution === "immediate"
                  ? Number(candidateDraft.fundAccountId)
                  : null,
              dueDate: null,
              memo: candidateDraft.memo || null,
              reason: null,
            }),
          },
        ),
        body = await response.json();
      if (!response.ok) throw new Error(body.code);
      setSelected(null);
      setCandidateDraft(null);
      await load();
    } catch (cause) {
      setDetailMessage(
        (cause as Error).message === "PARTY_REQUIRED"
          ? (vi ? "Vui lòng chọn đối tác để ghi nhận công nợ." : "미지급 등록을 위해 거래처를 선택해주세요.")
          : `${vi ? "Không thể ghi sổ." : "반영하지 못했습니다."} ${(cause as Error).message}`,
      );
    } finally {
      setSaving(false);
    }
  }
  function toggleDate(date: string) {
    setExpandedDates((current) => {
      const next = new Set(current);
      if (next.has(date)) next.delete(date);
      else next.add(date);
      return next;
    });
  }
  function renderBalanceCard(account: Account) {
    const delta = balanceDeltaByCode.get(account.code) ?? 0;
    const deltaClass = delta > 0
      ? styles.balanceDeltaPositive
      : delta < 0
        ? styles.balanceDeltaNegative
        : styles.balanceDeltaZero;
    // KPI card: name, balance, month-to-date change. Reserve figures stay in the
    // data; the 🔒 mark only signals that this account holds a reserve.
    const hasReserve = account.reserveTotal !== 0;
    const reserveSummary = hasReserve
      ? [
          `${vi ? "Tổng quỹ dự phòng" : "준비금 합계"} ${money(account.reserveTotal)}`,
          ...account.reserves
            .filter((reserve) => reserve.currentAmount !== 0)
            .map((reserve) => `${reserveLabel(reserve, lang)} ${money(reserve.currentAmount)}`),
          `${vi ? "Số dư khả dụng" : "사용 가능 잔액"} ${money(account.availableBalance)}`,
        ].join(" · ")
      : "";
    // The whole card opens the account log (with a 준비금 tab for the corporate
    // account); the 🔒 only marks that a reserve exists.
    return (
      <button
        type="button"
        className={styles.balanceCard}
        key={account.id}
        aria-haspopup="dialog"
        onClick={() => setLogAccountId(account.id)}
      >
        <span className={styles.balanceCardHead}>
          <small className={styles.balanceCardName}>
            <i aria-hidden>{accountEmoji(account.code, account.type)}</i> {localizedAccountName(account, lang)}
          </small>
          {hasReserve ? (
            <span className={styles.balanceReserveMark} role="img" aria-label={reserveSummary} title={reserveSummary}>🔒</span>
          ) : null}
        </span>
        <b className={styles.balanceCardValue}>{money(account.balance)}</b>
        <em className={`${styles.balanceDelta} ${deltaClass}`}>
          {delta > 0 ? "+" : ""}{money(delta)}
        </em>
      </button>
    );
  }
  const partnerByLedgerParty = useMemo(
    () => new Map((data?.partners ?? []).map((partner) => [partner.ledgerPartyId, partner] as const)),
    [data?.partners],
  );
  // ?payableParty= (a supplier payment notification): opens 미납금 현황 > "기타 · 결제 미확인" limited to
  // that supplier, once. Nothing is paid or allocated by it. After a failed read the parameter stays, so a reload of the page tries again.
  const focusPayableParty = parsePayablePartyFocus(searchParams);
  const payablePartyHandledRef = useRef("");
  const [verificationFocus, setVerificationFocus] = useState<{ month: string; scope: string; partyId: number } | null>(null);
  useEffect(() => {
    if (focusPayableParty === null) {
      payablePartyHandledRef.current = "";
      return;
    }
    if (loading || !data || data.month !== month || !workScope || !isAdmin()) return;
    const show = () => {
      setPayableExpanded(true);
      document.getElementById("payable-summary-title")?.scrollIntoView({ block: "start" });
    };
    if (payablesFailed) { show(); return; }
    if (!payablesReady || payablesScope !== workScope) return;
    const handledKey = `${workScope}:${month}:${focusPayableParty}`;
    if (payablePartyHandledRef.current === handledKey) return;
    payablePartyHandledRef.current = handledKey;
    router.replace(ledgerHrefWithoutInventoryFocus(pathname, searchParams.toString()), { scroll: false });
    show();
    if (payableDisplay.other?.items.some((item) => item.partyId === focusPayableParty)) {
      setVerificationFocus({ month, scope: workScope, partyId: focusPayableParty });
    } else {
      // The ordinary 외상 balance of the same supplier is other work: it is not opened instead.
      const name = payableDisplay.parties.find((row) => row.partyId === focusPayableParty)?.partyName
        ?? payables?.verification?.items.find((item) => item.partyId === focusPayableParty)?.supplierName ?? (vi ? "Nhà cung cấp này" : "해당 거래처");
      setNotice(vi ? `${name}: không có khoản chưa xác nhận thanh toán cần kiểm tra (có thể đã được xử lý).`
        : `${name}: 결제 미확인 대상이 없습니다. 이미 처리되었을 수 있습니다.`);
    }
  }, [data, focusPayableParty, loading, month, pathname, payableDisplay, payables, payablesFailed, payablesReady, payablesScope, router, searchParams, vi, workScope]);
  function renderDateGroup(group: DateGroup) {
    const expanded =
        Boolean(search.trim()) || expandedDates.has(group.date),
      panelId = `ledger-date-${group.date}`;
    return (
      <section className={styles.dateGroup} key={group.date}>
        <button
          type="button"
          className={styles.dateHeader}
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={() => toggleDate(group.date)}
        >
          <span className={styles.dateTitle}>
            <strong>{formatDate(group.date, lang)}</strong>
            <ReviewAlert count={reviewCounts.get(group.date) ?? 0} lang={lang} />
          </span>
          <span className={styles.dateSummary}>
            <span>{group.rows.length} {vi ? "giao dịch" : "건"}</span>
            {group.filterAmount !== null ? <><i aria-hidden>·</i><b className={styles.dateFilterAmount}>{ledgerEntryFilterLabel(filter, lang)} {group.filterAmount < 0 ? "−" : filter === "investment" && group.filterAmount > 0 ? "+" : ""}{money(Math.abs(group.filterAmount))}</b></> : null}
            {group.filterAmount === null && group.income > 0 ? <><i aria-hidden>·</i><b className={styles.dateIncome}>{vi ? "Thu" : "수입"} {money(group.income)}</b></> : null}
            {group.filterAmount === null && group.expense > 0 ? <><i aria-hidden>·</i><b className={styles.dateExpense}>{vi ? "Chi" : "지출"} {money(group.expense)}</b></> : null}
            {group.filterAmount === null && group.allocation > 0 ? <><i aria-hidden>·</i><b className={styles.dateAllocation} title={vi ? "Chỉ tính vào lãi lỗ tháng; không phải tiền chi trong ngày" : "월 손익에만 반영, 이날 현금 지출 아님"}>{vi ? "Phân bổ" : "선납배분"} {money(group.allocation)} ({vi ? "lãi lỗ" : "손익만"})</b></> : null}
          </span>
          <i
            aria-hidden
            className={
              expanded
                ? styles.dateChevronOpen
                : styles.dateChevron
            }
          >
            ›
          </i>
        </button>
        {expanded ? (
          <div id={panelId}>
            {group.rows.map((entry) => (
              <button type="button" className={styles.entryRow} key={entry.id} onClick={() => void openEntry(entry)}>
                <span className={styles.entryLeft}>
                  <EntryDisplayBadge entry={entry} lang={lang} />
                  <span className={styles.entryCategoryEmoji} role="img" aria-label={entry.partyId == null ? entry.categoryName ?? (vi ? "Danh mục" : "카테고리") : partnerByLedgerParty.get(entry.partyId)?.name ?? (vi ? "Đối tác" : "거래처")}>
                    {entryDisplayEmoji(entry, partnerByLedgerParty)}
                  </span>
                  <span className={styles.entryMain}>
                    <strong>{compactEntryListTitle(entryDisplayTitle(entry, lang))}</strong>
                    <EntryListFlags entry={entry} lang={lang} />
                    {entryMeta(entry, lang) ? <span> · {entryMeta(entry, lang)}</span> : null}
                  </span>
                </span>
                <span className={styles.entryRight}>
                  <small className={styles.entryTime}>{entry.displayTime ?? ""}</small>
                  <span className={styles.entryBottom}>
                    <span className={[styles.accountBadge, isPayableAccount(entry.accountName) ? styles.accountBadgePayable : "", entry.systemDisplay?.kind === "cardSettlementDeposit" ? styles.accountBadgeCardSettlement : "", entry.systemDisplay?.kind === "accountTransfer" ? styles.accountBadgeAccountTransfer : ""].join(" ")}
                      title={entry.accountName ?? (vi ? "Không có tài khoản" : "계정 없음")}>
                      {accountBadgeLabel(entry.accountName, lang, entry)}
                    </span>
                    <strong className={amountClassByTone[entryDisplayAmountTone(entry)]}>
                      {entryDisplayAmountSign(entry)}{money(entryDisplayAmount(entry))}
                    </strong>
                    <span aria-hidden className={styles.chevron}>›</span>
                  </span>
                </span>
              </button>
            ))}
          </div>
        ) : null}
      </section>
    );
  }
  return (
    <Container noPaddingTop>
      <main className={`${styles.page} ${balanceExpanded ? styles.balanceExpandedPage : ""}`}>
        <button
          ref={addButtonRef}
          type="button"
          disabled={closed || data?.month !== month}
          className={styles.addButton}
          onClick={() => setManualOpen(true)}
        >
          {vi ? "Thêm giao dịch" : "장부 내역 추가"}
        </button>
        <section
          style={monthNoticeCardStyle}
          aria-label={vi ? "Chọn tháng" : "월 선택"}
        >
          <div style={monthControlStyle}>
            <button
              type="button"
              onClick={() => shiftMonth(-1)}
              aria-label={vi ? "Tháng trước" : "이전 달"}
              style={monthButtonStyle}
            >
              {vi ? "Trước" : "이전"}
            </button>
            <input
              type="month"
              value={month}
              onChange={(event) => {
                setLoading(true);
                selectMonth(event.target.value);
              }}
              aria-label={vi ? "Chọn tháng" : "월 선택"}
              style={monthInputStyle}
            />
            <button
              type="button"
              onClick={() => shiftMonth(1)}
              aria-label={vi ? "Tháng sau" : "다음 달"}
              style={monthButtonStyle}
            >
              {vi ? "Sau" : "다음"}
            </button>
          </div>
        </section>
        {error ? (
          <p className={`${styles.error} ${styles.stateBlock}`} role="alert">
            {error}
          </p>
        ) : null}
        {data && data.month === month && data.payrollPaymentGroupIssues?.length ? (
          <section className={styles.projectionWarning} role="status">
            <strong>{vi ? "Cần kiểm tra liên kết hoàn chi lương" : "급여 역분개 연결 확인 필요"}</strong>
            <p>{vi ? "Không thể xác minh một số liên kết. Giữ nguyên giao dịch gốc trong danh sách và tổng tiền; cần kiểm tra trước khi sử dụng tổng này." : "일부 연결을 검증하지 못했습니다. 원본을 목록과 합계에 유지했으므로 합계 사용 전 확인이 필요합니다."}</p>
            <p>{vi ? "Giao dịch gốc / hoàn chi: " : "원본 / 역분개 거래: "}{data.payrollPaymentGroupIssues.map(issue => `#${issue.originalTransactionId ?? "?"} / #${issue.reversalTransactionId ?? "?"}`).join(", ")}</p>
          </section>
        ) : null}
        <InventoryWorkBanner month={month} revision={inventoryWorkRevision} coreRead={coreReadRef} lang={lang} />
        {data && data.month === month && data.inventoryProjectionIssues?.length ? (
          <details ref={projectionDetailsRef}>
            <summary>{vi ? "Chi tiết điều chỉnh phiếu nhập" : "입고 정정 상세"}</summary>
            <div>
              {data.inventoryProjectionIssues.map(issue => <div className={styles.projectionWarningRow} key={issue.inventoryLogId} id={`inventory-projection-row-${issue.inventoryLogId}`} tabIndex={-1}>
                <InventoryPurchaseCaseSummary issue={issue} vi={vi} />
                <InventoryProjectionResolution issue={issue} vi={vi} compact onResolved={async () => {
                  const refreshed = await load();
                  if (!refreshed) throw new Error("LEDGER_REFRESH_FAILED");
                  setNotice(vi ? "Đã điều chỉnh sổ kế toán" : "장부 정정 완료");
                }} />
              </div>)}
            </div>
          </details>
        ) : null}
        {notice ? (
          <p className={styles.success} role="status">
            {notice}
          </p>
        ) : null}
        {data?.month === month && monthCloseState?.month === month &&
          (monthCloseState.state !== "open" || month < businessMonth) ? (
          <section className={`${styles.monthCloseCard} ${monthCloseState.state === "reopened" ? styles.monthCloseReopened : ""}`}
            aria-label={vi ? "Trạng thái chốt sổ" : "월마감 상태"}>
            <div className={styles.monthCloseText}>
              <strong>{monthCloseState.state === "closed"
                ? vi ? `Sổ tháng ${Number(month.slice(5, 7))} đã chốt` : `${Number(month.slice(5, 7))}월 장부 마감됨`
                : monthCloseState.state === "reopened"
                  ? vi ? `Đang kiểm tra lại tháng ${Number(month.slice(5, 7))}` : `${Number(month.slice(5, 7))}월 재검토 중`
                  : vi ? `Sổ tháng ${Number(month.slice(5, 7))} chưa chốt` : `${Number(month.slice(5, 7))}월 장부 마감 전`}</strong>
              <p>{monthCloseState.state === "closed"
                ? vi ? `Đã chốt lần ${monthCloseState.revision ?? 1} · Mở lại để sửa sổ.`
                  : `${monthCloseState.revision ?? 1}차 마감 · 수정하려면 마감을 다시 열어야 합니다.`
                : monthCloseState.state === "reopened"
                  ? vi ? `Giữ bản chốt lần ${monthCloseState.revision ?? 1} · Có thể sửa` : `${monthCloseState.revision ?? 1}차 마감본 보존 · 수정 가능`
                  : vi ? "Có thể kiểm tra và chốt sổ" : "점검 후 장부를 마감할 수 있습니다."}</p>
            </div>
            {monthCloseState.state === "closed"
              ? <button type="button" className={styles.monthCloseAction}
                  onClick={() => { setReopenError(""); setReopenSheetOpen(true); }}>
                  {vi ? "Mở lại sổ" : "마감 다시 열기"}
                </button>
              : <button type="button" ref={closeButtonRef} className={styles.monthCloseAction}
                  onClick={() => { setCloseSheetOpen(true); }}>
                  {monthCloseState.state === "reopened"
                    ? vi ? `Chốt lại tháng ${Number(month.slice(5, 7))}` : `${Number(month.slice(5, 7))}월 다시 마감`
                    : vi ? `Chốt tháng ${Number(month.slice(5, 7))}` : `${Number(month.slice(5, 7))}월 마감`}
                </button>}
          </section>
        ) : null}
        {data && data.month === month ? (
          <>
            <section
              className={styles.summaryGrid}
              aria-label={vi ? "Tổng hợp sổ tháng" : "월 장부 요약"}
            >
              <article className={`${styles.summaryCard} ${styles.incomeCard}`}>
                <span className={styles.summaryLabel}>
                  <i aria-hidden="true">💰</i>
                  {vi ? "Thu" : "수입"}
                </span>
                <div className={styles.summarySubRows}>
                  <span><span className={styles.summarySubLabel}>{vi ? "Thực thu bán hàng" : "실제 매출입금"}</span><b>{money(data.summary.salesReceipts ?? data.summary.receivedIncome - data.summary.otherIncome)}</b></span>
                  <span><span className={styles.summarySubLabel}>{vi ? "Thu nhập khác" : "기타수입"}</span><b>{money(data.summary.otherCashIncome ?? data.summary.otherIncome)}</b></span>
                </div>
              </article>
              <article className={`${styles.summaryCard} ${styles.expenseCard}`}>
                <span className={styles.summaryLabel}>
                  <i aria-hidden="true">💸</i>
                  {vi ? "Chi" : "지출"}
                </span>
                <div className={styles.summarySubRows}>
                  <span><span className={styles.summarySubLabel}>{vi ? "Thực chi" : "실제 지출"}</span><b>{money(data.summary.actualCashOutflow)}</b></span>
                  <span><span className={styles.summarySubLabel}>{vi ? "Phí thẻ · chênh lệch" : "카드 수수료·정산차액"}</span><b>{money(data.summary.cardSettlementDifference)}</b></span>
                </div>
              </article>
            </section>
            <section
              className={styles.openingSection}
              aria-labelledby="opening-title"
            >
              <button type="button" className={styles.openingToggle} aria-expanded={openingExpanded} onClick={() => setOpeningExpanded((value) => !value)}>
              <div className={styles.sectionTitle}>
                <h2 id="opening-title">
                  <span aria-hidden="true">🏦</span>
                  {vi ? "Số dư đầu tháng" : "당월 시재"}
                </h2>
                <span>{vi ? "Cố định đầu tháng" : "월초 고정"}</span>
              </div>
              <div className={styles.openingTotal}>
                <span>{vi ? "Tổng số dư đầu tháng" : "시재 합계"}</span>
                <strong>{money(openingTotal)} <i aria-hidden>{openingExpanded ? "⌃" : "⌄"}</i></strong>
              </div>
              </button>
              {openingExpanded ? <div className={styles.openingGrid}>
                {businessAccounts.map((account) => (
                  <article key={account.id}>
                    <span><i className={styles.accountEmoji} aria-hidden="true">{accountEmoji(account.code,account.type)}</i> {localizedAccountName(account, lang)}</span>
                    <strong>{money(account.openingBalance)}</strong>
                  </article>
                ))}
              </div> : null}
            </section>
            <section className={styles.payableSummary} aria-labelledby="payable-summary-title">
                <button type="button" className={styles.payableToggle} aria-expanded={payableExpanded} aria-controls="payable-summary-body" onClick={() => setPayableExpanded((value) => !value)}>
                  <div className={styles.payableHeading}><h2 id="payable-summary-title">🧾 {vi ? "Tình hình công nợ" : "미납금 현황"} ({vi?`T${Number(month.slice(5,7))}`:`${Number(month.slice(5,7))}월`})</h2><strong aria-label={vi?"Công nợ cuối tháng":"월말 미납"}>{payablesReady ? money(payables.totalOutstanding) : payablesFailed ? (vi ? "Không thể tải" : "조회 실패") : (vi ? "Đang kiểm tra" : "확인 중")} <i aria-hidden>{payableExpanded ? "⌃" : "⌄"}</i></strong></div>
                </button>
              {payablesFailed && !payableExpanded ? <p role="alert" className={styles.error}>{vi ? "Không thể tải công nợ. Vui lòng tải lại trang." : "미납금을 불러오지 못했습니다. 새로고침해주세요."}</p> : null}
              {workScope && workScope === payablesScope && isAdmin() && payablesReady && !payablesFailed && month === businessMonth
                ? <SettlementWorkBanner key={`${workScope}:${month}`} lang={lang} month={month} businessDate={todayKey} parties={payableDisplay.parties}
                    onOpen={({ partyId, periodKey }) => {
                      if (readWorkBannerScope() !== workScope || !isAdmin()) return;
                      const party = payableDisplay.parties.find(row => row.partyId === partyId);
                      if (party) setPayableParty({ ...party, viewMonth: month, workScope, focusPeriodKey: periodKey });
                    }} />
                : null}
              {payableExpanded ? <div className={styles.statusBody} id="payable-summary-body">
              {!payablesReady ? (payablesFailed ? <p role="alert" className={styles.error}>{vi ? "Không thể tải công nợ. Vui lòng tải lại trang." : "미납금을 불러오지 못했습니다. 새로고침해주세요."}</p> : <InventoryLoadingCard lang={lang} inline minHeight={56} label={vi ? "Đang tải công nợ…" : "미납금을 불러오는 중입니다…"} />) : <>
              <PayableMonthTotals summary={payables.summary} vi={vi} />
                <div className={styles.payableParties} id="payable-parties-list">{payableDisplay.parties.map((party) => <button type="button" key={party.partyId} onClick={() => setPayableParty({...party,viewMonth:month})}>
                  <span className={styles.payablePartyMain}><span className={styles.payablePartyEmoji} role="img" aria-label={partnerTypeLabel(party.partnerType,lang)}>{ledgerPartyEmoji(partnerByLedgerParty.get(party.partyId)?.emoji,party.partnerType)}</span><span className={styles.payablePartyName}>{party.partyName}</span>
                    <small className={styles.payablePartyPeriod}>{vi ? `Phát sinh T${Number(month.slice(5,7))}` : `${Number(month.slice(5,7))}월 외상`}: {payableNumber(party.periodPurchases)} · {vi ? `Thanh toán T${Number(month.slice(5,7))}` : `${Number(month.slice(5,7))}월 지급`}: {payableNumber(party.periodPayments)}{party.periodPrepaymentApplied ? <> · {vi ? "Bù trả trước" : "선결제 충당"}: {payableNumber(party.periodPrepaymentApplied)}</> : null}</small>
                  </span><strong aria-label={vi ? "Công nợ cuối tháng" : "월말 미납"}>{money(party.closingOutstanding)}</strong><small>{party.openCount}{vi ? " khoản" : "건"}</small><i aria-hidden>›</i>
                </button>)}
                <PaymentVerificationSection
                  group={payableDisplay.other}
                  focusPartyId={verificationFocus?.month === month && verificationFocus.scope === workScope ? verificationFocus.partyId : null}
                  onFocusEnd={() => setVerificationFocus(null)}
                  accounts={businessAccounts}
                  vi={vi}
                  canPay={month === currentMonth()}
                  onPaid={async (requirePayables) => { setVerificationFocus(null); if (!await load(undefined, { requirePayables })) throw new Error("PAYMENT_REFRESH_FAILED"); setNotice(vi ? "Đã ghi nhận thanh toán." : "결제를 기록했습니다."); }}
                /></div>
              {!payableDisplay.parties.length && !payableDisplay.other ? <p className={styles.payableEmpty}>{vi ? "Không có công nợ chưa thanh toán." : "미납금이 없습니다."}</p> : null}
              </>} </div> : null}
            </section>
            <section className={styles.statusCard} aria-labelledby="card-settlement-title">
              <button type="button" className={styles.payableToggle} aria-expanded={cardSettlementExpanded} aria-controls="card-settlement-body" onClick={()=>setCardSettlementExpanded(value=>!value)}>
                <div className={styles.payableHeading}><h2 id="card-settlement-title">💳 {vi?"Tình hình quyết toán thẻ":"카드 정산 현황"} ({vi?`T${Number(month.slice(5,7))}`:`${Number(month.slice(5,7))}월`})</h2><strong aria-label={vi?"Tỷ lệ quyết toán tháng":"선택월 정산 완료율"}>{data.month===month?formatCardSettlementRate(data.summary.cardGrossSales,data.summary.monthlySettledGross):"-"} <i aria-hidden>{cardSettlementExpanded?"⌃":"⌄"}</i></strong></div>
              </button>
              {cardSettlementExpanded ? <div className={styles.statusBody} id="card-settlement-body">
                <dl className={styles.payableMonthTotals}>
                  {([
                    ["monthlyCardGross",vi?"💳 Doanh thu thẻ":"💳 카드매출"],
                    ["monthlySettledGross",vi?"✅ Đã quyết toán cuối tháng":"✅ 월말 정산완료"],
                    ["monthlyUnreconciledGross",vi?"⏳ Chưa quyết toán cuối tháng":"⏳ 월말 미정산"],
                    ["monthlySettlementDifference",vi?"💸 Phí/chênh lệch theo tháng bán":"💸 매출 귀속 수수료/차액"],
                  ] as const).map(([key,label])=><div key={key}><dt>{label}</dt><dd>{cardSettlement?.month===month&&cardSettlementError?.month!==month?money(cardSettlement.summary[key]):"-"}</dd></div>)}
                </dl>
                <p className={styles.statusHint}>{vi?"Tiền thực nhận tính theo tháng nhập tiền; phí/chênh lệch tính theo tháng bán.":"실제 입금은 입금월 기준, 수수료/차액은 매출월 귀속 기준입니다."}</p>
                {cardSettlementError?.month===month?<p role="alert" className={styles.error}>{cardSettlementError.message}</p>:cardSettlement?.month!==month?<InventoryLoadingCard lang={lang} inline minHeight={56} label={vi?"Đang tải tình hình thẻ…":"카드 정산 현황을 불러오는 중입니다…"} />:null}
                <div className={styles.statusActions}><p className={styles.statusHint}>{vi?"Ghi nhận tiền thẻ về tại Thêm giao dịch › Thu › Tiền thẻ về.":"카드 입금 등록은 장부 내역 추가 › 수입 › 카드입금에서 진행합니다."}</p><Link href={ledgerMonthHref("/admin/ledger/card-settlements", "", month)} className={styles.statusDetailLink}>{vi?"Xem chi tiết":"상세 보기"} ›</Link></div>
              </div>:null}
            </section>
            <section className={styles.statusCard} aria-labelledby="investment-title">
              <button type="button" className={styles.payableToggle} aria-expanded={investmentExpanded} aria-controls="investment-body" onClick={()=>setInvestmentExpanded(value=>!value)}>
                <div className={styles.payableHeading}>
                  <h2 id="investment-title">💼 {vi?"Tình hình vốn góp":"투자금 현황"} ({vi?`T${Number(month.slice(5,7))}`:`${Number(month.slice(5,7))}월`})</h2>
                  <strong
                    className={investmentHeader?.configured ? (investmentHeader.periodNetChange > 0 ? styles.amountIncome : investmentHeader.periodNetChange < 0 ? styles.amountExpense : undefined) : undefined}
                    aria-label={vi?"Biến động vốn góp trong tháng":"당월 투자금 변동"}
                  >
                    {investmentHeader ? (investmentHeader.configured ? `${investmentHeader.periodNetChange > 0 ? "+" : ""}${money(investmentHeader.periodNetChange)}` : (vi?"Chưa thiết lập":"미설정")) : (investmentSummaryFailed ? (vi ? "Không thể tải" : "조회 실패") : (vi ? "Đang kiểm tra" : "확인 중"))}
                    {" "}<i aria-hidden>{investmentExpanded?"⌃":"⌄"}</i>
                  </strong>
                </div>
              </button>
              {investmentSummaryFailed && !investmentHeader ? <p role="alert" className={styles.error}>{vi ? "Không thể tải tóm tắt vốn góp. Vui lòng tải lại trang." : "투자금 요약을 불러오지 못했습니다. 새로고침해주세요."}</p> : null}
              {investmentExpanded ? <div className={styles.statusBody} id="investment-body">
                {!activeInvestments ? (
                  investmentsError?.month===month
                    ? <p role="alert" className={styles.error}>{investmentsError.message}</p>
                    : <InventoryLoadingCard lang={lang} inline minHeight={56} label={vi?"Đang tải tình hình vốn góp…":"투자금 현황을 불러오는 중입니다…"} />
                ) : !activeInvestments.configured ? (
                  <>
                    <p className={styles.payableEmpty}>{vi?"Chưa thiết lập cơ sở vốn góp.":"투자금 기준이 아직 설정되지 않았습니다."}</p>
                    <div className={styles.statusActions}>
                      <p className={styles.statusHint}>{vi?"Thiết lập người góp vốn tại trang quản lý sổ sách của chủ sở hữu.":"참여자와 투자금 기준은 사장 정산 관리 화면에서 설정합니다."}</p>
                      <Link href="/admin/ledger/owners" className={styles.statusDetailLink}>{vi?"Quản lý":"관리"} ›</Link>
                    </div>
                  </>
                ) : (
                  <>
                    <div className={styles.investmentChart} aria-label={vi?"Vốn góp lũy kế theo người":"투자자별 누적 투자금"}>
                      <div className={styles.investmentChartLegend}>
                        <span><i className={styles.investmentPriorKey}/>{vi?"Lũy kế trước tháng":"기존 누적"}</span>
                        <span><i className={styles.investmentIncreaseKey}/>{vi?"Tăng trong tháng":"이번 달 증가"}</span>
                        <span><i className={styles.investmentDecreaseKey}/>{vi?"Giảm trong tháng":"이번 달 감소"}</span>
                      </div>
                      {(activeInvestments.participants ?? []).map(participant=>{
                        const opening = Math.max(0, participant.openingCumulative);
                        const increase = Math.max(0, participant.periodNetChange);
                        const decrease = Math.max(0, -participant.periodNetChange);
                        const percentage = (amount:number) => largestParticipantInvestment > 0 ? amount / largestParticipantInvestment * 100 : 0;
                        return <div className={styles.investmentChartRow} key={participant.participantId}>
                          <strong className={styles.investmentName}>{participant.participantName}</strong>
                          <div className={styles.investmentTrack} role="img" aria-label={`${participant.participantName}: ${vi?"lũy kế cuối tháng":"월말 누적"} ${money(participant.closingCumulative)}${participant.periodNetChange!==0?`, ${vi?"thay đổi trong tháng":"당월 변동"} ${participant.periodNetChange>0?"+":""}${money(participant.periodNetChange)}`:""}`}>
                            {opening>0?<span className={styles.investmentPrior} style={{width:`${percentage(opening)}%`}}><span>{money(participant.closingCumulative)}</span></span>:null}
                            {increase>0?<span className={styles.investmentIncrease} style={{left:`${percentage(opening)}%`,width:`${percentage(increase)}%`}}/>:null}
                            {decrease>0?<span className={styles.investmentDecrease} style={{left:`${percentage(Math.max(0,opening-decrease))}%`,width:`${percentage(decrease)}%`}}/>:null}
                            {opening===0 && increase===0?<span className={styles.investmentZero}>{money(0)}</span>:null}
                          </div>
                          <div className={styles.investmentValues}>
                            {participant.periodNetChange!==0?<strong className={participant.periodNetChange<0?styles.amountExpense:styles.investmentIncreaseValue}>{investmentChartChange(participant.periodNetChange)}</strong>:null}
                          </div>
                        </div>;
                      })}
                    </div>
                    <dl className={styles.payableMonthTotals}>
                      <div><dt>🏁 {vi?"Lũy kế đầu tháng":"월초 누적"}</dt><dd>{money(activeInvestments.summary.openingCumulative)}</dd></div>
                      {activeInvestments.summary.periodOpening!==0?<div><dt>📌 {vi?"Vốn ghi nhận đầu kỳ trong tháng":"당월 기준투자금"}</dt><dd>{activeInvestments.summary.periodOpening>0?"+":""}{money(activeInvestments.summary.periodOpening)}</dd></div>:null}
                      <div><dt>➕ {vi?"Góp vốn tháng này":"당월 추가투자"}</dt><dd>{activeInvestments.summary.periodContribution>0?"+":""}{money(activeInvestments.summary.periodContribution)}</dd></div>
                      <div><dt>🛠️ {vi?"Điều chỉnh tháng này":"당월 조정"}</dt><dd>{activeInvestments.summary.periodAdjustment>0?"+":""}{money(activeInvestments.summary.periodAdjustment)}</dd></div>
                      <div><dt>💼 {vi?"Lũy kế cuối tháng":"월말 누적"}</dt><dd>{money(activeInvestments.summary.closingCumulative)}</dd></div>
                    </dl>
                    <p className={styles.statusHint}>{vi?"Vốn góp được theo dõi lũy kế theo tháng. Khoản góp thêm được tính vào tiền đang giữ, nhưng không tính vào doanh thu hoặc lợi nhuận kinh doanh.":"투자금은 월별 누적 기준으로 추적합니다. 추가투자는 보유금에 포함되며 영업수입·영업이익에는 포함되지 않습니다."}</p>
                    {activeInvestments.events.length ? (
                      <div className={styles.itemList}>
                        {activeInvestments.events.map((event) => (
                          <article key={event.investmentId}>
                            <span className={styles.itemDescription}>
                              <strong>{formatDate(event.businessDate, lang)} · {event.participantName}</strong>
                              <span> · {investmentEntryTypeLabel(event.entryType, event.amount, lang)}</span>
                            </span>
                            <span className={styles.itemAmount}>
                              <b className={event.amount < 0 ? styles.amountExpense : styles.amountIncome}>
                                {event.amount > 0 ? "+" : ""}{money(event.amount)}
                              </b>
                            </span>
                          </article>
                        ))}
                      </div>
                    ) : <p className={styles.payableEmpty}>{vi?"Không có thay đổi vốn góp trong tháng này.":"이번 달 투자금 변동이 없습니다."}</p>}
                  </>
                )}
              </div> : null}
            </section>
            <section
              className={styles.filters}
              aria-label={vi ? "Bộ lọc sổ" : "장부 필터"}
            >
              <div className={styles.filterTabs}>
                {LEDGER_ENTRY_FILTERS.map((value) => [value, ledgerEntryFilterLabel(value, lang)] as const).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={filter === value}
                    onClick={(event) => {
                      setFilter(value);
                      // Keep the chosen pill in view without moving the page vertically.
                      event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={
                  vi
                    ? "Tìm đối tác, nội dung, tài khoản"
                    : "거래처, 내용, 계정 검색"
                }
                aria-label={vi ? "Tìm kiếm sổ" : "장부 검색"}
              />
            </section>
            <section
              className={styles.book}
              aria-label={vi ? "Sổ hàng tháng" : "월간 장부"}
            >
              {loading ? (
                <InventoryLoadingCard lang={lang} inline minHeight={120} testId="ledger-entries-loading" label={vi ? "Đang tải sổ..." : "장부를 불러오는 중입니다."} />
              ) : groups.length === 0 ? (
                <p className={styles.empty}>
                  {vi
                    ? "Không có giao dịch phù hợp."
                    : "조건에 맞는 내역이 없습니다."}
                </p>
              ) : (
                <>
                  {pastGroups.length ? (
                    <section className={styles.dateGroup}>
                      <button
                        type="button"
                        className={styles.dateHeader}
                        aria-expanded={historyOpen}
                        aria-controls="ledger-history-panel"
                        onClick={() => setHistoryExpanded((value) => !value)}
                      >
                        <span className={styles.dateTitle}>
                          <strong>{vi ? "Lịch sử trước đó" : "지난 내역"}</strong>
                          <ReviewCountBadge count={pastReviewCount} lang={lang} />
                        </span>
                        <span>
                          {formatDateRange(pastGroups[0].date, pastGroups.at(-1)!.date, lang)}
                          {" · "}
                          {pastGroups.length}{vi ? " ngày" : "일"}
                        </span>
                        <i
                          aria-hidden
                          className={
                            historyOpen
                              ? styles.dateChevronOpen
                              : styles.dateChevron
                          }
                        >
                          ›
                        </i>
                      </button>
                      {historyOpen ? (
                        <div id="ledger-history-panel" className={styles.historyPanel}>
                          {pastGroups.map(renderDateGroup)}
                        </div>
                      ) : null}
                    </section>
                  ) : null}
                  {remainingGroups.map(renderDateGroup)}
                </>
              )}
              <CancelledManualTransactions lang={lang} month={month} version={cancelledVersion} />
            </section>
          </>
        ) : loading ? (
          <div className={styles.stateBlock}>
            <InventoryLoadingCard lang={lang} minHeight={160} testId="ledger-entries-loading" label={vi ? "Đang tải sổ..." : "장부를 불러오는 중입니다."} />
          </div>
        ) : null}
        {data && data.month === month ? (
          <aside className={styles.balanceBar}>
            <div className={styles.balanceInner}>
              <button
                type="button"
                className={styles.balanceToggle}
                aria-expanded={balanceExpanded}
                aria-controls="ledger-current-balance-detail"
                onClick={() => setBalanceExpanded((value) => !value)}
              >
                <span className={styles.balanceViewLabel}>
                  {vi
                    ? `Tiền hiện có (T${Number(month.slice(5, 7))})`
                    : `현재 보유금 (${Number(month.slice(5, 7))}월)`}
                  {data.fundsView.mode !== "live" ? (
                    <small className={styles.balanceViewBadge}>
                      {data.fundsView.mode === "closed_snapshot"
                        ? vi ? "Đã chốt" : "마감"
                        : vi ? "Chưa chốt" : "미마감"}
                    </small>
                  ) : null}
                </span>
                <strong>{money(currentBalanceTotal)}</strong>
                {/* Chevron follows the real open state: down while collapsed, up while the detail is open. */}
                <i aria-hidden data-chevron={balanceExpanded ? "up" : "down"}><svg className={styles.balanceChevron} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round"><path d={balanceExpanded ? "M6 15l6-6 6 6" : "M6 9l6 6 6-6"} /></svg></i>
              </button>
              {balanceExpanded ? <div className={styles.balanceDetail} id="ledger-current-balance-detail">
                <div className={styles.balanceAccounts}>
                  {primaryBalanceAccounts.map(renderBalanceCard)}
                  {personalBalanceAccounts.map(renderBalanceCard)}
                </div>
              </div> : null}
            </div>
          </aside>
        ) : null}
        {manualOpen && data ? (
          <ManualEntrySheet
            key={month}
            lang={lang}
            data={data}
            investments={activeInvestments}
            month={month}
            saving={saving}
            setSaving={setSaving}
            onClose={() => setManualOpen(false)}
            returnFocusRef={addButtonRef}
            onSaved={async (message?: string, postflight?: LedgerPostflight) => {
              if (!postflight) setManualOpen(false);
              postflight?.check();
              const fresh = await load(undefined, postflight ? { silent: true, verifiedCurrent: () => {
                try { postflight.check(); return true; } catch { return false; }
              } } : undefined);
              if (postflight) {
                postflight.check();
                if (!fresh || !postflight.accountIds.every(id => fresh.accounts.some(account => account.id === id && Number.isFinite(account.balance))))
                  throw new Error("LEDGER_REFRESH_UNCONFIRMED");
                setManualOpen(false);
              }
              if (fresh && message) setNotice(message);
            }}
          />
        ) : null}
        {reopenSheetOpen && closed ? (
          <BarSheet
            kind="bottom"
            topAligned
            comfortableTop
            title={vi ? `Mở lại sổ tháng ${Number(month.slice(5, 7))}` : `${Number(month.slice(5, 7))}월 마감 다시 열기`}
            closeLabel={vi ? "Đóng" : "닫기"}
            saving={reopening}
            onClose={() => { setReopenSheetOpen(false); setReopenReason(""); setReopenError(""); }}
            footer={<div className={styles.reopenFooter}>
              <button type="button" disabled={reopening || !reopenReason.trim()}
                onClick={() => void reopenMonth()} style={{ ...primaryButtonStyle, width: "100%" }}>
                {reopening ? vi ? "Đang mở lại…" : "처리 중…" : vi ? "Mở lại để kiểm tra" : "재검토 위해 마감 열기"}
              </button>
              <button type="button" disabled={reopening}
                onClick={() => { setReopenSheetOpen(false); setReopenReason(""); setReopenError(""); }}
                style={{ ...secondaryButtonStyle, width: "100%" }}>
                {vi ? "Hủy" : "취소"}
              </button>
            </div>}>
            <p className={styles.reopenHelp}>
              {vi ? "Mở lại tháng này sẽ cho phép sửa sổ." : "마감을 다시 열면 이 월의 장부를 수정할 수 있습니다."}
            </p>
            <p className={styles.reopenHelp}>
              {vi ? "Bản chốt trước đó được lưu an toàn trong lịch sử." : "기존 마감본은 이력으로 안전하게 보존됩니다."}
            </p>
            <label className={styles.reopenReasonLabel} htmlFor="ledger-reopen-reason">
              {vi ? "Lý do mở lại" : "재오픈 사유"}
            </label>
            <textarea id="ledger-reopen-reason" className={styles.reopenReason}
              value={reopenReason} onChange={(event) => setReopenReason(event.target.value)}
              required rows={3} />
            {reopenError ? <p className={styles.error} role="alert">{reopenError}</p> : null}
          </BarSheet>
        ) : null}
        {closeSheetOpen && monthCloseState?.month === month &&
          (monthCloseState.state === "reopened" || (monthCloseState.state === "open" && month < businessMonth)) ? (
          <MonthCloseSheet key={month} month={month} revision={monthCloseState.revision} vi={vi}
            onClose={() => setCloseSheetOpen(false)} returnFocusRef={closeButtonRef}
            onClosed={async () => {
              setCloseSheetOpen(false);
              const fresh = await load();
              if (fresh) setNotice(vi ? `Đã chốt sổ tháng ${Number(month.slice(5, 7))}.` : `${Number(month.slice(5, 7))}월 장부 마감이 완료되었습니다.`);
            }} />
        ) : null}
        {logAccount && data && !selected ? (
          <FundAccountLogSheet
            key={`${month}:${logAccount.id}`}
            lang={lang}
            month={month}
            account={logAccount}
            fundsView={data.fundsView}
            entryByTransaction={entryByTransaction}
            partnersByParty={partnerByLedgerParty}
            onOpenEntry={(entry) => void openEntry(entry)}
            onClose={() => setLogAccountId(null)}
          />
        ) : null}
        {selected?.systemDisplay?.kind === "reserve" ? (
          <ReserveEntryDetailSheet
            lang={lang}
            entry={selected}
            onClose={() => setSelected(null)}
          />
        ) : selected ? (
          <EntryDetailSheet
            lang={lang}
            key={`${month}:${selected.id}`}
            entry={selected}
            partnersByParty={partnerByLedgerParty}
            partners={data?.partners ?? []}
            accounts={data?.accounts ?? []}
            categories={data?.categories ?? []}
            candidateDraft={candidateDraft}
            setCandidateDraft={setCandidateDraft}
            editCandidate={editCandidate}
            resolveCandidate={resolveCandidate}
            saving={saving}
            message={detailMessage}
            messageIsSuccess={detailMessage !== "" && detailMessage === notice}
            posDetail={posDetail}
            closed={closed}
            focusItemKey={focusItemKey}
            projectionIssues={data?.month === month ? data.inventoryProjectionIssues ?? [] : []}
            onShowIssue={(inventoryLogId) => {
              setSelected(null);
              setCandidateDraft(null);
              setFocusItemKey(null);
              const row = document.getElementById(`inventory-projection-row-${inventoryLogId}`);
              row?.scrollIntoView({ block: "center" });
              row?.focus({ preventScroll: true });
            }}
            onShowPayables={() => {
              setSelected(null);
              setCandidateDraft(null);
              setFocusItemKey(null);
              setPayableExpanded(true);
              requestAnimationFrame(() => document.getElementById("payable-summary-title")?.scrollIntoView({ block: "start" }));
            }}
            onOpenPayableParty={(() => {
              const party = selected.partyId == null || payables?.month !== month ? undefined
                : payableDisplay.parties.find(row => row.partyId === selected.partyId);
              return party ? () => {
                setSelected(null);
                setCandidateDraft(null);
                setFocusItemKey(null);
                setPayableParty({ ...party, viewMonth: month });
              } : undefined;
            })()}
            onConfirmedEdited={async (transactionId, successMessage, financial = true) => {
              const view = editViewRef.current;
              const requestedScope = readWorkBannerScope();
              if (view.month !== month || view.selectionId !== selected.id || requestedScope !== workScope) return;
              const controller = new AbortController();
              editRefreshControllerRef.current?.abort();
              editRefreshControllerRef.current = controller;
              const sequence = ++loadRequestSequenceRef.current;
              const latestForMonth = () => sequence === loadRequestSequenceRef.current && editViewRef.current.month === month;
              const current = () => !controller.signal.aborted && latestForMonth() &&
                editViewRef.current.version === view.version && readWorkBannerScope() === requestedScope;
              const markPayablesUnavailable = () => {
                if (latestForMonth()) setAuxiliaryStatus({ month, payables: "error" });
              };
              if (financial) {
                // The edit has committed. The old balance and period work are no longer current.
                setPayables(null);
                setPayablesScope(null);
                setAuxiliaryStatus({ month, payables: "loading" });
                controller.signal.addEventListener("abort", markPayablesUnavailable, { once: true });
              }
              let fresh: LedgerData;
              let payablesRestored = false;
              try {
                const result = await readEditedLedger<LedgerData, PayablesSummary>(month, financial, controller.signal);
                if (!current()) return;
                fresh = result.ledger;
                setData(fresh);
                refreshInventoryWork();
                if (result.payables) {
                  setPayablesScope(requestedScope);
                  setAuxiliaryStatus({ month, payables: "ready" });
                  payablesRestored = true;
                }
                if (result.payables) setPayables(result.payables);
                if (financial) bumpInvestmentsVersion();
                setLoading(false);
              } catch {
                if (!current()) return;
                throw new Error("LEDGER_REFRESH_FAILED");
              } finally {
                if (financial) {
                  controller.signal.removeEventListener("abort", markPayablesUnavailable);
                  if (!payablesRestored && !controller.signal.aborted) markPayablesUnavailable();
                }
              }
              const refreshed = fresh.entries.find((entry) =>
                entry.transactionId === transactionId ||
                entry.items.some((item) => item.transactionId === transactionId),
              );
              if (refreshed) setSelected(previous => previous?.id === selected.id ? refreshed : previous);
              const notice = successMessage ?? (vi ? "Đã cập nhật giao dịch." : "거래를 수정했습니다.");
              setNotice(notice);
              setDetailMessage(notice);
            }}
            onManualDeleted={async () => {
              setSelected(null);
              setCancelledVersion(value => value + 1);
              const fresh = await load();
              if (fresh) setNotice(vi ? "Đã xóa giao dịch. Bản gốc và lịch sử vẫn được lưu." : "거래를 삭제했습니다. 원본과 이력은 보존됩니다.");
            }}
            onAdvanceCancelled={async () => {
              setSelected(null);
              await load();
              setNotice(vi ? "Đã hủy ứng lương và hoàn tiền vào tài khoản." : "가불을 취소하고 출금 계정 잔액을 복구했습니다.");
            }}
            onClose={() => {
              setSelected(null);
              setCandidateDraft(null);
              setFocusItemKey(null);
            }}
          />
        ) : null}
        {payableParty && data && payables?.month === month && payableParty.viewMonth === month &&
          (!payableParty.workScope || (payableParty.workScope === workScope && isAdmin())) ? (
          month === currentMonth()
            ? <PayablePartySheet key={`${month}:${payableParty.partyId}`} lang={lang} party={payableParty} partyEmoji={ledgerPartyEmoji(partnerByLedgerParty.get(payableParty.partyId)?.emoji,payableParty.partnerType)} accounts={businessAccounts} onClose={() => setPayableParty(null)} onPaid={async (requirePayables) => { if (!await load(undefined, { requirePayables })) throw new Error("PAYMENT_REFRESH_FAILED"); setPayableParty(null); setNotice(vi ? "Đã thanh toán các ngày đã chọn." : "선택 일자의 미납금을 결제했습니다."); }} />
            : <HistoricalPayablePartySheet key={`${month}:${payableParty.partyId}`} lang={lang} month={month} party={payableParty} onClose={() => setPayableParty(null)} />
        ) : null}
      </main>
    </Container>
  );
}

// The route fallback reads the current language like the page itself.
function LedgerEntriesFallback() {
  const { lang } = useLanguage();
  return <Container><main className={styles.page}><InventoryLoadingCard lang={lang} minHeight={160} label={lang === "vi" ? "Đang tải sổ..." : "장부를 불러오는 중입니다."} /></main></Container>;
}

export default function LedgerEntriesPage() {
  return <Suspense fallback={<LedgerEntriesFallback />}>
    <LedgerEntriesContent />
  </Suspense>;
}

function EntryDetailSheet({
  lang,
  entry,
  partnersByParty,
  partners,
  accounts,
  categories,
  candidateDraft,
  setCandidateDraft,
  editCandidate,
  resolveCandidate,
  saving,
  message,
  messageIsSuccess = false,
  posDetail,
  closed,
  focusItemKey = null,
  projectionIssues = [],
  onShowIssue = () => {},
  onShowPayables,
  onOpenPayableParty,
  onConfirmedEdited,
  onAdvanceCancelled,
  onManualDeleted,
  onClose,
}: {
  lang: "ko" | "vi";
  entry: LedgerEntry;
  partnersByParty: ReadonlyMap<number, Partner>;
  partners: Partner[];
  accounts: Account[];
  categories: Category[];
  candidateDraft: CandidateDraft | null;
  setCandidateDraft: (draft: CandidateDraft | null) => void;
  editCandidate: (item: LedgerEntryItem) => void;
  resolveCandidate: () => Promise<void>;
  saving: boolean;
  message: string;
  messageIsSuccess?: boolean;
  posDetail: Record<string, unknown> | null;
  closed: boolean;
  focusItemKey?: string | null;
  projectionIssues?: readonly InventoryProjectionIssue[];
  onShowIssue?: (inventoryLogId: number) => void;
  onShowPayables?: () => void;
  onOpenPayableParty?: () => void;
  onConfirmedEdited: (transactionId: number, successMessage?: string, financial?: boolean) => Promise<void>;
  onAdvanceCancelled: () => Promise<void>;
  onManualDeleted: () => Promise<void>;
  onClose: () => void;
}) {
  const vi = lang === "vi";
  // Only ledger-created advances can be cancelled, and only here: the payroll
  // adjustment and an append-only cash reversal are written together.
  const cancellableAdvance = entry.ledgerPayrollAdvance != null && !entry.ledgerPayrollAdvance.cancelled && entry.transactionId != null;
  const [advanceCancelReason,setAdvanceCancelReason]=useState<string|null>(null),[advanceCancelError,setAdvanceCancelError]=useState(""),[advanceCancelling,setAdvanceCancelling]=useState(false);
  const [manualDisplayOpen, setManualDisplayOpen] = useState(false);
  const [manualDisplaySaving, setManualDisplaySaving] = useState(false);
  const [revenueSaving, setRevenueSaving] = useState(false);
  // Plain manual income/expense/transfer: full edit and "삭제" (audited cancel).
  const manualEdit = entry.manualEdit && entry.transactionId != null ? entry.manualEdit : null;
  const [manualPanel, setManualPanel] = useState<"edit" | "delete" | null>(null);
  async function cancelAdvance(){
    if(!cancellableAdvance||advanceCancelReason==null||!advanceCancelReason.trim())return;
    setAdvanceCancelling(true);setAdvanceCancelError("");
    try{
      const response=await fetch(`/api/admin/ledger/payroll-advances/${entry.transactionId}/cancel`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({reason:advanceCancelReason.trim()})}),body=await response.json();
      if(!response.ok)throw new Error(body.code??"PAYROLL_ADVANCE_CANCEL_FAILED");
      setAdvanceCancelReason(null);
      await onAdvanceCancelled();
    }catch(cause){setAdvanceCancelError(`${vi?"Không thể hủy ứng lương.":"가불을 취소하지 못했습니다."} ${(cause as Error).message}`)}
    finally{setAdvanceCancelling(false)}
  }
  const confirmedInventory = entry.drilldown === "inventory" && entry.status === "confirmed";
  const confirmedMeal = entry.drilldown === "meal" && entry.status === "confirmed";
  const [editMode,setEditMode]=useState(false),[editDraft,setEditDraft]=useState<ConfirmedEditDraft|null>(null),[editError,setEditError]=useState(""),[editSaving,setEditSaving]=useState(false);
  const [mealDraft,setMealDraft]=useState<MealAdjustDraft|null>(null),[mealError,setMealError]=useState(""),[mealNotice,setMealNotice]=useState("");
  const editInFlightRef = useRef(false);
  const detailMountedRef = useRef(true);
  useEffect(() => {
    detailMountedRef.current = true;
    return () => { detailMountedRef.current = false; };
  }, []);
  async function saveConfirmedInventory() {
    if (editInFlightRef.current || editSaving || saving || closed || !detailMountedRef.current || !editDraft)
        return;
    if (!editDraft.item.transactionId)
        return;
    editInFlightRef.current = true;
    setEditSaving(true);
    setEditError("");
    try {
        const response = await fetch(`/api/admin/ledger/transactions/${editDraft.item.transactionId}/edit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ paymentMode: editDraft.paymentMode, categoryId: Number(editDraft.categoryId), fundAccountId: editDraft.paymentMode === "immediate" ? Number(editDraft.fundAccountId) : null, dueDate: editDraft.paymentMode === "payable" ? (editDraft.dueDate || null) : null, amount: editDraft.amount, memo: editDraft.memo || null, reason: editDraft.reason }) }), body = await response.json();
        if (!response.ok)
            throw new Error(body.code ?? "INVENTORY_EDIT_FAILED");
        if (!detailMountedRef.current)
            return;
        await onConfirmedEdited(Number(body.result.transactionId));
        if (detailMountedRef.current)
            setEditDraft(null);
    }
    catch (cause) {
        if (!detailMountedRef.current)
            return;
        setEditError((cause as Error).message === "LEDGER_REFRESH_FAILED" ? editRefreshFailureMessage(lang) : `${vi ? "Không thể sửa giao dịch." : "거래를 수정하지 못했습니다."} ${(cause as Error).message}`);
    }
    finally {
        editInFlightRef.current = false;
        if (detailMountedRef.current)
            setEditSaving(false);
    }
}
  async function saveMealAdjustment() {
    if (editInFlightRef.current || editSaving || saving || closed || !detailMountedRef.current || !mealDraft)
        return;
    if (!mealDraft.reason.trim()) {
        setMealError(vi ? "Vui lòng nhập lý do chỉnh sửa." : "수정 사유를 입력해주세요.");
        return;
    }
    if (!entry.transactionId)
        return;
    editInFlightRef.current = true;
    setEditSaving(true);
    setMealError("");
    let successMessage: string | undefined;
    try {
        const response = await fetch(`/api/admin/ledger/transactions/${entry.transactionId}/meal-adjust`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ finalAmount: mealDraft.finalAmount, reason: mealDraft.reason }) }), body = await response.json();
        if (!response.ok)
            throw new Error(body.code ?? "MEAL_ADJUST_FAILED");
        successMessage = body.result?.status === "unchanged"
            ? (vi ? "Số tiền giống với số tiền hiện đang ghi nhận. Không tạo thêm giao dịch điều chỉnh." : "현재 반영 금액과 동일합니다. 추가 정정은 생성하지 않았습니다.")
            : body.result?.status === "reviewed"
                ? (vi ? "Đã kiểm tra thay đổi dữ liệu nguồn và giữ nguyên số tiền hiện đang ghi nhận. Không tạo thêm giao dịch điều chỉnh." : "원천 변경을 검토하고 현재 반영 금액을 유지했습니다. 추가 정정은 생성하지 않았습니다.")
                : (vi ? "Đã điều chỉnh tiền ăn." : "식대를 정정했습니다.");
        if (!detailMountedRef.current)
            return;
        await onConfirmedEdited(entry.transactionId, successMessage);
        if (!detailMountedRef.current)
            return;
        setMealDraft(null);
        setMealNotice(successMessage);
    }
    catch (cause) {
        if (!detailMountedRef.current)
            return;
        const code = (cause as Error).message;
        setMealError(code === "LEDGER_REFRESH_FAILED" ? editRefreshFailureMessage(lang) : code === "ORIGINAL_MONTH_CLOSED" ? (vi ? "Không thể sửa giao dịch của tháng đã khóa." : "마감된 월의 거래는 일반 수정할 수 없습니다.") : `${vi ? "Không thể sửa tiền ăn." : "식대를 수정하지 못했습니다."} ${code}`);
    }
    finally {
        editInFlightRef.current = false;
        if (detailMountedRef.current)
            setEditSaving(false);
    }
}
  const payments = (posDetail?.payments ?? []) as Array<
    Record<string, unknown>
  >;
  // InventoryPurchaseStatus already tells a 장부 반영 전 purchase how to choose its payment.
  const statusReason = entryStatusReason(entry, lang, { paymentNoticeShown: entry.drilldown === "inventory" });
  return (
    <BarSheet
      kind="full"
      compact
      topAligned
      comfortableTop
      title={vi ? "Chi tiết giao dịch" : "거래 상세"}
      titleAside={formatDate(entry.businessDate, lang)}
      closeLabel={vi ? "Đóng" : "닫기"}
      saving={saving||editSaving||advanceCancelling||manualDisplaySaving||revenueSaving}
      onClose={onClose}
      footer={
        <div className={styles.detailFooter}>
          {manualEdit ? <div className={styles.manualActions}>
            <button type="button" data-manual-action="edit" aria-pressed={manualPanel === "edit"} disabled={saving || manualDisplaySaving || closed} onClick={() => setManualPanel(value => value === "edit" ? null : "edit")} className={`${styles.manualActionButton} ${styles.manualActionEdit}`}>{manualPanel === "edit" ? (vi ? "Đóng chỉnh sửa" : "수정 닫기") : (vi ? "Sửa" : "수정")}</button>
            <button type="button" data-manual-action="delete" aria-pressed={manualPanel === "delete"} disabled={saving || manualDisplaySaving || closed} onClick={() => setManualPanel(value => value === "delete" ? null : "delete")} className={`${styles.manualActionButton} ${styles.manualActionDelete}`}>{manualPanel === "delete" ? (vi ? "Đóng xóa" : "삭제 닫기") : (vi ? "Xóa" : "삭제")}</button>
          </div> : entry.editableManualDisplay ? <button type="button" disabled={saving || manualDisplaySaving || closed} onClick={() => setManualDisplayOpen(value => !value)} style={{ ...primaryButtonStyle, width: "100%" }}>{manualDisplayOpen ? (vi ? "Đóng chỉnh sửa" : "수정 닫기") : (vi ? "Sửa" : "수정")}</button> : null}
          {cancellableAdvance ? <button type="button" disabled={saving||advanceCancelling||closed} onClick={()=>{setAdvanceCancelReason(value=>value==null?"":null);setAdvanceCancelError("")}} style={{...(advanceCancelReason==null?dangerButtonStyle:secondaryButtonStyle),width:"100%"}}>{advanceCancelReason==null?(vi?"Hủy ứng lương":"가불 취소"):(vi?"Đóng hủy ứng lương":"가불 취소 닫기")}</button>:null}
          {confirmedInventory ? <button type="button" disabled={saving||editSaving||closed} onClick={()=>{setEditMode(value=>!value);setEditDraft(null);setEditError("")}} style={{...primaryButtonStyle,width:"100%"}}>{editMode?(vi?"Kết thúc chỉnh sửa":"수정 종료"):(vi?"Sửa":"수정")}</button>:null}
          {confirmedMeal ? <button type="button" disabled={saving||editSaving||closed} onClick={()=>{setMealDraft(value=>value?null:{finalAmount:String(entry.effectiveAmount??entry.amount),reason:""});setMealError("");setMealNotice("")}} style={{...primaryButtonStyle,width:"100%"}}>{mealDraft?(vi?"Đóng chỉnh sửa":"수정 닫기"):(vi?"Sửa":"수정")}</button>:null}
          <button
            type="button"
            disabled={saving||editSaving||advanceCancelling||manualDisplaySaving||revenueSaving}
            onClick={onClose}
            style={{ ...secondaryButtonStyle, width: "100%" }}
          >
            {vi ? "Đóng" : "닫기"}
          </button>
        </div>
      }
    >
      <div className={styles.detailSummary}>
        <span className={styles.detailLeft}>
          <EntryDisplayBadge entry={entry} lang={lang} />
          <span className={styles.detailEmoji} aria-hidden="true">{entryDisplayEmoji(entry, partnersByParty)}</span>
          <span className={styles.detailTitleText} title={entryDisplayTitle(entry, lang)}>
            <span className={styles.detailTitleLine}>
              <strong>{compactEntryListTitle(entryDisplayTitle(entry, lang))}</strong>
              <EntryFlags entry={entry} lang={lang} />
            </span>
            {entryMeta(entry, lang) ? <span> · {entryMeta(entry, lang)}</span> : null}
          </span>
        </span>
        <span className={styles.detailPayment}>
          <span
            className={`${styles.accountBadge} ${isPayableAccount(entry.accountName) ? styles.accountBadgePayable : ""} ${entry.systemDisplay?.kind === "cardSettlementDeposit" ? styles.accountBadgeCardSettlement : ""} ${entry.systemDisplay?.kind === "accountTransfer" ? styles.accountBadgeAccountTransfer : ""}`}
            title={entry.accountName ?? (vi ? "Không có tài khoản" : "계정 없음")}
          >
            {accountBadgeLabel(entry.accountName, lang, entry)}
          </span>
          <strong className={`${styles.detailAmount} ${isPayrollPaymentOutflow(entry) ? styles.amountExpense : ""}`}>{entryDisplayAmountSign(entry)}{money(entryDisplayAmount(entry))}</strong>
        </span>
      </div>
      {statusReason ? <p className={styles.entryStatusReason}>{statusReason}</p> : null}
      {entry.transactionId != null && entry.drilldown === "generic" && isAdmin() ? (
        <RevenueReclassification
          key={entry.transactionId}
          transactionId={entry.transactionId}
          lang={lang}
          blocked={saving || editSaving || advanceCancelling || manualDisplaySaving || manualPanel !== null || manualDisplayOpen || advanceCancelReason !== null}
          onSavingChange={setRevenueSaving}
          onSaved={message => onConfirmedEdited(entry.transactionId!, message, false)}
        />
      ) : null}
      <InventoryPurchaseStatus entry={entry} issues={projectionIssues} lang={lang} onOpenPayableParty={onOpenPayableParty} onShowPayables={onShowPayables} onShowIssue={onShowIssue} />
      <PrepaidExpenseStatus entry={entry} lang={lang} />
      {manualEdit && manualPanel === "edit" ? (
        <ManualTransactionEditor lang={lang} transactionId={entry.transactionId!} source={manualEdit} partners={partners} categories={categories} accounts={accounts}
          closed={closed} onSavingChange={setManualDisplaySaving} onSaved={id => onConfirmedEdited(id)} onClose={() => setManualPanel(null)} />
      ) : null}
      {manualEdit && manualPanel === "delete" ? (
        <ManualTransactionDelete lang={lang} transactionId={entry.transactionId!} source={manualEdit} closed={closed}
          onSavingChange={setManualDisplaySaving} onDeleted={onManualDeleted} onClose={() => setManualPanel(null)} />
      ) : null}
      {!manualEdit && manualDisplayOpen && entry.editableManualDisplay && entry.transactionId != null ? (
        <ManualDisplayEditor
          lang={lang}
          transactionId={entry.transactionId}
          originalTitle={entryDisplayTitle(entry, lang)}
          originalMemo={entry.memo ?? ""}
          originalAmount={entry.amount}
          amountEditable={!entry.paymentTransaction}
          closed={closed}
          onSavingChange={setManualDisplaySaving}
          onConfirmedEdited={onConfirmedEdited}
          onClose={() => setManualDisplayOpen(false)}
        />
      ) : null}
      {entry.systemDisplay?.kind === "cardSettlementDifference" ? (
        <div className={styles.candidateEditor}>
          <p>{vi
            ? "Giao dịch này được xác nhận theo cách đối soát thẻ cũ: chênh lệch giữa doanh số thẻ đã khớp và tiền thực nhận."
            : "과거 카드정산 방식에서 카드매출 매칭금액과 실제 입금액의 차액으로 확정된 기록입니다."}</p>
          <dl className={styles.cardLegacyFacts}>
            {entry.systemDisplay.matchedGrossAmount != null ? <div><dt>{vi ? "Doanh số thẻ đối soát" : "정산 대상 카드매출"}</dt><dd>{money(entry.systemDisplay.matchedGrossAmount)}</dd></div> : null}
            {entry.systemDisplay.depositAmount != null ? <div><dt>{vi ? "Tiền thực nhận" : "실제 입금"}</dt><dd>{money(entry.systemDisplay.depositAmount)}</dd></div> : null}
            {entry.systemDisplay.differenceAmount != null ? <div><dt>{vi ? "Chênh lệch" : "정산차액"}</dt><dd>{money(entry.systemDisplay.differenceAmount)}</dd></div> : null}
            {entry.systemDisplay.matchedGrossAmount != null && entry.systemDisplay.matchedGrossAmount > 0 && entry.systemDisplay.differenceAmount != null ? <div><dt>{vi ? "Tỷ lệ chênh lệch" : "차이율"}</dt><dd>{(entry.systemDisplay.differenceAmount / entry.systemDisplay.matchedGrossAmount * 100).toFixed(2)}%</dd></div> : null}
          </dl>
        </div>
      ) : null}
      {cancellableAdvance && advanceCancelReason != null ? (
        <div className={styles.candidateEditor}>
          <h3>{vi ? "Hủy ứng lương" : "가불 취소"}</h3>
          <p className={styles.editorHelp}>{vi
            ? `Hủy khoản ứng ${money(entry.amount)}: khoản trừ lương bị hủy và tiền được hoàn lại vào tài khoản chi. Giao dịch gốc vẫn được lưu.`
            : `${money(entry.amount)} 가불을 취소하면 급여 차감이 취소되고 출금 계정 잔액이 복구됩니다. 원본 거래는 기록으로 남습니다.`}</p>
          <BarField label={`📝 ${vi ? "Lý do hủy" : "취소 사유"}`} required compact>
            {({ id }) => <input id={id} data-advance-cancel-field="reason" required value={advanceCancelReason} onChange={(event) => setAdvanceCancelReason(event.target.value)} style={keepingInputStyle} />}
          </BarField>
          {advanceCancelError ? <p className={styles.error} role="alert">{advanceCancelError}</p> : null}
          <button type="button" disabled={advanceCancelling || closed || !advanceCancelReason.trim()} onClick={() => void cancelAdvance()} style={{ ...dangerButtonStyle, width: "100%" }}>
            {advanceCancelling ? (vi ? "Đang hủy…" : "취소 중…") : (vi ? "Xác nhận hủy ứng lương" : "가불 취소 확정")}
          </button>
        </div>
      ) : null}
      {message && !candidateDraft ? (
        <p className={messageIsSuccess ? styles.success : styles.error} role={messageIsSuccess ? "status" : "alert"}>
          {message}
        </p>
      ) : null}
      {entry.drilldown === "inventory" ? (
        <div className={styles.itemList}>
          {entry.items.map((item) => (
            <article
              key={item.candidateId ?? item.transactionId}
              {...(focusItemKey !== null && String(item.candidateId ?? item.transactionId) === focusItemKey ? {
                "data-focused": "true", "aria-current": "true" as const, className: styles.focusedItem,
                ref: (node: HTMLElement | null) => { node?.scrollIntoView({ block: "center" }); },
              } : {})}
            >
              <span className={styles.itemDescription}>
                  <strong>📦 {lang === "vi" ? item.nameVi || item.name : item.name}</strong>
                  <small>{[lang === "vi" ? item.inventoryCategoryVi || item.inventoryCategory : item.inventoryCategory, item.unit].filter(Boolean).join(" · ")}</small>
                  {item.quantity == null
                    ? ""
                    : ` · ${item.quantity.toLocaleString("ko-KR")}`}
                  {item.unitPrice == null ? "" : ` × ${money(item.unitPrice)}`}
              </span>
              <span className={styles.itemAmount}>
                {item.displayTime ? <small>{item.displayTime}</small> : null}
                <b>{money(item.billedCorrection?.finalAmount ?? item.purchaseSettlement?.effectiveAmount ?? item.amount)}</b>
              </span>
              {item.billedCorrection ? <BilledCorrectionHistory correction={item.billedCorrection} vi={vi} /> : null}
              {entry.status === "pending" || (confirmedInventory && editMode) ? (
                <button
                  className={styles.itemAction}
                  type="button"
                  onClick={() => entry.status === "pending" ? editCandidate(item) : setEditDraft({item,paymentMode:item.paymentMode??"immediate",categoryId:String(item.categoryId??""),fundAccountId:String(item.fundAccountId??""),dueDate:item.dueDate??"",amount:String(item.amount),memo:item.memo??"",reason:""})}
                >
                  {vi ? "Sửa" : "수정"}
                </button>
              ) : null}
            </article>
          ))}
        </div>
      ) : null}
      <PayablePaymentHistorySection entry={entry} lang={lang} />
      {entry.drilldown === "inventory" ? <InventoryAdvancedDetails entry={entry} issues={projectionIssues} lang={lang} /> : null}
      {payments.length ? (
        <div className={styles.itemList}>
          {payments.map((payment, index) => (
            <article key={String(payment.paymentId ?? index)}>
              <div className={styles.itemLine}>
                <span className={styles.itemDescription}>
                  <strong>🧾{" "}
                  {String(
                    payment.refNo ??
                      `${vi ? "Hóa đơn" : "영수증"} ${index + 1}`,
                  )}
                  </strong>
                  {" · 💳 "}
                  {String(
                    payment.paymentMethod ??
                      (vi ? "Phương thức thanh toán" : "결제수단"),
                  )}
                </span>
                <b>{money(Number(payment.paymentAmount ?? 0))}</b>
              </div>
            </article>
          ))}
        </div>
      ) : null}
      {confirmedMeal ? <div className={styles.itemList}>
        <article><span className={styles.itemDescription}>{vi?"Số tiền tổng hợp tự động":"자동집계 원본"}</span><b>{money(entry.originalAmount??entry.amount)}</b></article>
        <article><span className={styles.itemDescription}>{vi?"Tổng điều chỉnh thủ công":"수동 정정 합계"}</span><b>{(entry.adjustmentAmount??0)>0?"+":""}{money(entry.adjustmentAmount??0)}</b></article>
        <article><span className={styles.itemDescription}><strong>{vi?"Số tiền hiện áp dụng":"현재 반영 금액"}</strong></span><b>{money(entry.effectiveAmount??entry.amount)}</b></article>
        {(entry.mealAdjustments ?? []).map(adjustment => <article key={adjustment.transactionId}>
          <span className={styles.itemDescription} style={{ whiteSpace: "normal", overflowWrap: "anywhere" }}><strong style={{ display: "block" }}>{vi ? "Lý do chỉnh sửa" : "수정 사유"} · #{adjustment.transactionId}</strong><span>{adjustment.reason || (vi ? "Không có lý do trong lịch sử" : "기존 이력에 사유 없음")}</span></span>
          <b>{adjustment.amount > 0 ? "+" : ""}{money(adjustment.amount)}</b>
        </article>)}
        {entry.requiresCorrection ? <article><span className={styles.itemDescription}><strong>{vi?"Nguồn mới nhất · cần điều chỉnh":"최신 원천 · 정정 필요"}</strong></span><b>{money(entry.sourceAmount??0)}</b></article>:null}
      </div>:null}
      {candidateDraft ? (
        <div className={styles.candidateEditor}>
          <h3>{candidateDraft.item.name}</h3>
          <BarSegmentedControl
            scrollable
            label={vi ? "Phương thức xử lý" : "처리 방식"}
            value={candidateDraft.resolution}
            disabled={saving}
            onChange={(resolution) =>
              setCandidateDraft({ ...candidateDraft, resolution })
            }
            options={[
              {
                value: "immediate",
                label: vi ? "Thanh toán ngay" : "즉시 결제",
              },
              {
                value: "payable",
                label: vi ? "Ghi nhận công nợ" : "미지급 등록",
              },
              {
                value: "verification_pending",
                label: vi ? "Chưa xác minh thanh toán" : "결제 미확인",
              },
            ]}
          />
          {entry.partyId == null && (candidateDraft.resolution === "payable" || candidateDraft.resolution === "verification_pending") ? (
            <BarField label={vi ? "Đối tác" : "거래처"} required compact>
              {({ id }) => <PartnerSelect id={id} partners={partners} lang={lang} required disabled={saving} value={candidateDraft.partyId}
                onChange={(partyId) => setCandidateDraft({ ...candidateDraft, partyId })} />}
            </BarField>
          ) : null}
          <div
            className={`${styles.candidateFields} ${candidateDraft.resolution === "immediate" ? "" : styles.candidateSingle}`}
          >
            <BarField label={vi ? "Danh mục chi phí" : "비용 카테고리"} required compact>
              {({ id }) => (
                <select
                  id={id}
                  value={candidateDraft.categoryId}
                  onChange={(event) =>
                    setCandidateDraft({
                      ...candidateDraft,
                      categoryId: event.target.value,
                    })
                  }
                  style={keepingInputStyle}
                >
                  {inventoryManualCategoryOptions(categories, candidateDraft.categoryId)
                    .map((row) => (
                      <option key={row.id} value={row.id}>
                        {manualExpenseCategoryLabel(row.name, lang)}
                      </option>
                    ))}
                </select>
              )}
            </BarField>
            {candidateDraft.resolution === "immediate" ? (
              <BarField
                label={vi ? "Tài khoản thanh toán thực tế" : "실제 지급 계정"}
                required
                compact
              >
                {({ id }) => (
                  <select
                    id={id}
                    value={candidateDraft.fundAccountId}
                    onChange={(event) =>
                      setCandidateDraft({
                        ...candidateDraft,
                        fundAccountId: event.target.value,
                      })
                    }
                    style={keepingInputStyle}
                  >
                    <option value="">{vi ? "Chọn" : "선택"}</option>
                    {accounts
                      .filter((row) => row.is_active && row.type !== "card_clearing")
                      .map((row) => (
                        <option key={row.id} value={row.id}>
                          {row.display_name}
                        </option>
                      ))}
                  </select>
                )}
              </BarField>
            ) : null}
          </div>
          <BarField label={vi ? "Ghi chú" : "메모"} compact>
            {({ id }) => (
              <input
                id={id}
                value={candidateDraft.memo}
                onChange={(event) =>
                  setCandidateDraft({
                    ...candidateDraft,
                    memo: event.target.value,
                  })
                }
                style={keepingInputStyle}
              />
            )}
          </BarField>
          <p className={styles.editorHelp}>
            {vi
              ? "Thay đổi này chỉ áp dụng cho giao dịch sổ hiện tại và không thay đổi thiết lập thanh toán mặc định của đối tác."
              : "이 변경은 해당 장부 내역에만 적용되며 거래처 기본 결제설정은 변경하지 않습니다."}
          </p>
          {message ? <p role="alert" className={styles.error}>{message}</p> : null}
          <button
            type="button"
            disabled={
              saving ||
              !candidateDraft.categoryId ||
              (candidateDraft.resolution === "immediate" &&
                !candidateDraft.fundAccountId)
            }
            onClick={() => void resolveCandidate()}
            style={{ ...primaryButtonStyle, width: "100%" }}
          >
            {saving
              ? vi
                ? "Đang ghi sổ…"
                : "반영 중…"
              : vi
                ? "Ghi mặt hàng này vào sổ"
                : "이 품목 장부에 반영"}
          </button>
        </div>
      ) : null}
      {editDraft ? <ConfirmedInventoryEditor lang={lang} draft={editDraft} setDraft={setEditDraft} accounts={accounts} categories={categories} saving={editSaving} error={editError} onSave={saveConfirmedInventory}/>:null}
      {mealDraft ? <MealAdjustmentEditor lang={lang} draft={mealDraft} setDraft={setMealDraft} saving={editSaving} error={mealError} onSave={saveMealAdjustment}/>:null}
      {confirmedMeal&&mealNotice?<p role="status" className={styles.policyNote}>{mealNotice}</p>:null}
      {confirmedMeal&&closed?<p className={styles.policyNote}>{vi?"Không thể sửa giao dịch của tháng đã khóa.":"마감된 월의 거래는 일반 수정할 수 없습니다."}</p>:null}
      {entry.status === "confirmed" && entry.origin === "auto" && entry.drilldown !== "inventory" ? (
        <p className={styles.policyNote}>
          {vi
            ? "Ảnh chụp dữ liệu nguồn được giữ nguyên. Thay đổi trong tháng đã khóa được xử lý theo chính sách điều chỉnh sổ hiện hành."
            : "원본 snapshot은 보존됩니다. 마감된 월의 변경은 기존 장부 정정 정책으로 처리됩니다."}
        </p>
      ) : null}
      {entry.memo?.trim() ? (
        <details className={styles.detailMemo}>
          <summary className={styles.detailMemoLabel}>{vi ? "Xem toàn bộ ghi chú" : "메모 전체 보기"}</summary>
          <p className={styles.detailMemoText}>{entry.memo}</p>
        </details>
      ) : null}
      {entry.editableManualDisplay && entry.transactionId != null ? (
        <ManualDisplayHistory
          key={`${entry.transactionId}:${entryDisplayTitle(entry, lang)}:${entry.memo ?? ""}:${entry.amount}`}
          transactionId={entry.transactionId}
          lang={lang}
        />
      ) : null}
    </BarSheet>
  );
}

function editRefreshFailureMessage(lang: "ko" | "vi") {
  return lang === "vi" ? "Đã lưu nhưng không thể tải lại màn hình. Vui lòng tải lại trang." : "저장했지만 화면을 갱신하지 못했습니다. 새로고침해 주세요.";
}

function MealAdjustmentEditor({lang,draft,setDraft,saving,error,onSave}:{lang:"ko"|"vi";draft:MealAdjustDraft;setDraft:(draft:MealAdjustDraft|null)=>void;saving:boolean;error:string;onSave:()=>Promise<void>}){
  const vi=lang==="vi";
  return <LedgerEditShell lang={lang} title={vi?"Sửa tiền ăn nhân viên":"직원 식대 수정"}
    saving={saving} disabled={!draft.finalAmount} error={error}
    onSave={()=>void onSave()} onCancel={()=>setDraft(null)}>
    <BarField label={vi?"Số tiền ăn cuối cùng":"최종 식대 금액"} required compact>{({id})=><input id={id} inputMode="decimal" value={formatLedgerDecimalAmount(draft.finalAmount)} onChange={event=>setDraft({...draft,finalAmount:sanitizeLedgerDecimalAmount(event.target.value)})} style={keepingInputStyle}/>}</BarField>
    <BarField label={vi?"Lý do chỉnh sửa":"수정 사유"} required compact>{({id})=><input id={id} value={draft.reason} onChange={event=>setDraft({...draft,reason:event.target.value})} style={keepingInputStyle} placeholder={vi?"Ví dụ: thêm 1 nhân viên đến muộn":"예: 18시 이후 추가 출근 1명"}/>}</BarField>
    <p className={styles.editorHelp}>{vi?"Chênh lệch được tính tự động và ghi vào tiền mặt của ngày tiền ăn gốc.":"차액은 자동으로 계산되어 원자동식대의 영업일 현금에 반영됩니다."}</p>
  </LedgerEditShell>
}

function ConfirmedInventoryEditor({lang,draft,setDraft,accounts,categories,saving,error,onSave}:{lang:"ko"|"vi";draft:ConfirmedEditDraft;setDraft:(draft:ConfirmedEditDraft|null)=>void;accounts:Account[];categories:Category[];saving:boolean;error:string;onSave:()=>Promise<void>}){
  const vi=lang==="vi",paid=(draft.item.paidAmount??0)>0;
  return <LedgerEditShell lang={lang} title={draft.item.name} saving={saving}
    disabled={paid||!draft.categoryId||!draft.amount||!draft.reason.trim()||(draft.paymentMode==="immediate"&&!draft.fundAccountId)}
    error={error} onSave={()=>void onSave()} onCancel={()=>setDraft(null)}>
    <BarSegmentedControl label={vi?"Phân loại thanh toán":"결제 구분"} value={draft.paymentMode} disabled={saving||paid} onChange={paymentMode=>setDraft({...draft,paymentMode})} options={[{value:"immediate",label:vi?"Trả trước":"선결제"},{value:"payable",label:vi?"Trả sau":"후불"}]}/>
    {paid?<p className={styles.error}>{vi?"Khoản công nợ đã được thanh toán một phần hoặc toàn bộ nên không thể sửa.":"일부 또는 전액 결제된 미납 거래는 수정할 수 없습니다."}</p>:null}
    <div className={styles.candidateFields}><BarField label={vi?"Danh mục":"카테고리"} required compact>{({id})=><select id={id} value={draft.categoryId} onChange={event=>setDraft({...draft,categoryId:event.target.value})} style={keepingInputStyle}>{inventoryManualCategoryOptions(categories,draft.categoryId).map(row=><option key={row.id} value={row.id}>{manualExpenseCategoryLabel(row.name,lang)}</option>)}</select>}</BarField><BarField label={vi?"Số tiền":"금액"} required compact>{({id})=><input id={id} inputMode="decimal" value={formatLedgerDecimalAmount(draft.amount)} onChange={event=>setDraft({...draft,amount:sanitizeLedgerDecimalAmount(event.target.value)})} style={keepingInputStyle}/>}</BarField></div>
    {draft.paymentMode==="immediate"?<div className={styles.candidateSingle}><AccountField lang={lang} label={`🏦 ${vi?"Tài khoản chi":"출금 계정"}`} value={draft.fundAccountId} setValue={fundAccountId=>setDraft({...draft,fundAccountId})} accounts={accounts.filter(row=>row.is_active&&row.is_business_fund&&row.type!=="card_clearing")}/></div>:<div className={styles.candidateSingle}><BarField label={vi?"Ngày đến hạn":"지급 기한"} compact>{({id})=><input id={id} type="date" value={draft.dueDate} onChange={event=>setDraft({...draft,dueDate:event.target.value})} style={keepingInputStyle}/>}</BarField></div>}
    <BarField label={vi?"Ghi chú":"메모"} compact>{({id})=><input id={id} value={draft.memo} onChange={event=>setDraft({...draft,memo:event.target.value})} style={keepingInputStyle}/>}</BarField>
    <BarField label={vi?"Lý do chỉnh sửa":"수정 사유"} required compact>{({id})=><input id={id} required value={draft.reason} onChange={event=>setDraft({...draft,reason:event.target.value})} style={keepingInputStyle}/>}</BarField>
  </LedgerEditShell>
}

function PayableMonthTotals({summary,vi}:{summary?:PayablePeriodSummary;vi:boolean}) {
  const fields = [["openingOutstanding",vi?"↪️ Nợ chuyển tháng trước":"↪️ 전월 이월 미납"],["periodPurchases",vi?"📦 Phát sinh tháng":"📦 당월 외상 발생"],["periodPayments",vi?"💸 Thanh toán tháng":"💸 당월 지급"],["closingOutstanding",vi?"🧾 Công nợ cuối tháng":"🧾 월말 미납"]] as const;
  // 선결제 충당: earlier-paid prepayments applied this month — not a new outflow, so never
  // folded into 💸 당월 지급. Shown only when present; the four cards stay as before.
  const prepaymentApplied = summary?.periodPrepaymentApplied ?? 0;
  return <dl className={styles.payableMonthTotals}>{fields.map(([key,label])=><div key={key}><dt>{label}</dt><dd>{summary?money(summary[key]):"-"}</dd></div>)}{prepaymentApplied>0?<div key="periodPrepaymentApplied"><dt>{vi?"🔁 Bù từ trả trước":"🔁 선결제 충당"}</dt><dd>{money(prepaymentApplied)}</dd></div>:null}</dl>;
}

// Optional settlement grouping (정기정산 only): the same date rows sit under period headers in
// the one scroll container, so date checks, expanded rows and scroll position are unchanged.
// Header amount/count reuse the summary's buildSettlementPeriods result.
type PayableSettlementGrouping={policy:SettlementPolicyValue|null|undefined;periods:SettlementPeriod[]|null|undefined;viewMonth:string;collapsed:ReadonlySet<string>;onToggle:(key:string)=>void;onSetDates:(dates:string[],checked:boolean)=>void};
function PayableDateGroups({rows,lang,selectedDates,onSelectDate,settlement}:{rows:readonly PayableRow[];lang:"ko"|"vi";selectedDates?:ReadonlySet<string>;onSelectDate?:(date:string)=>void;settlement?:PayableSettlementGrouping}) {
  const [expanded,setExpanded]=useState<Set<string>>(()=>new Set());
  const selectable=Boolean(onSelectDate);
  const groups=useMemo(()=>groupPayableRows(rows,!selectable),[rows,selectable]);
  const periodGroups=useMemo(()=>settlement&&selectable?groupDatesBySettlementPeriod(settlement.policy,groups,settlement.periods,settlement.viewMonth):null,[settlement,selectable,groups]);
  const vi=lang==="vi";
  const renderDate=(group:(typeof groups)[number])=>{
    const open=expanded.has(group.businessDate);
    const paidReadOnly=!selectable&&group.settlementStatus==="paid";
    return <article key={group.businessDate}><div className={`${styles.payableDateRow} ${!selectable ? styles.payableDateRowReadOnly : ""}`}>
      {selectable&&onSelectDate?<input type="checkbox" checked={selectedDates?.has(group.businessDate)??false} aria-label={`${formatDate(group.businessDate,lang)} ${vi?"chọn":"선택"}`} onChange={()=>onSelectDate(group.businessDate)}/>:null}
      <button type="button" aria-expanded={open} onClick={()=>setExpanded(current=>{const next=new Set(current);if(next.has(group.businessDate))next.delete(group.businessDate);else next.add(group.businessDate);return next})}>
        <span className={styles.payableDateLabel}><span>📅 {formatDate(group.businessDate,lang)}</span>{paidReadOnly?<em className={styles.payablePaidBadge}>{vi?"Đã thanh toán":"결제완료"}</em>:null}</span><small>{group.rows.length}{vi?" khoản":"건"}</small>{paidReadOnly?null:<strong>{money(group.total)}</strong>}<i aria-hidden>⌄</i>
      </button>
    </div>{open?<div className={styles.payableItems}>{group.rows.map(row=><span key={row.id}><em>↳ {payableItemLabel(row,vi)}</em>{paidReadOnly?null:<b>{money(row.outstandingAmount)}</b>}</span>)}</div>:null}</article>;
  };
  return <div className={`${styles.payableDates} ${!selectable ? styles.payableDatesReadOnly : ""}`}>{periodGroups&&settlement?periodGroups.map(period=>{
    const dates=period.dates.map(group=>group.businessDate);
    const selection=periodSelectionState(dates,selectedDates);
    const allSelected=selection==="all";
    const collapsed=settlement.collapsed.has(period.key);
    const label=period.kind==="undated"?(vi?"Mua không rõ ngày":"날짜 없는 매입"):`${shortMonthDay(period.start!)}~${shortMonthDay(period.end!)} ${vi?"giao dịch":"거래분"}`;
    const meta=[period.referenceDate?`${vi?"Dự kiến chốt":"예상 기준일"} ${shortMonthDay(period.referenceDate)}(${weekdayShort(period.referenceDate,lang)})`:null,`${period.payableCount}${vi?" khoản":"건"}`,period.carriedFromMonth?(vi?`gồm nợ T${Number(period.carriedFromMonth.slice(5))}`:`${Number(period.carriedFromMonth.slice(5))}월 이월 포함`):null].filter(Boolean).join(" · ");
    return <section key={period.key} id={`payable-period-${period.key}`} tabIndex={-1} className={`${styles.payablePeriodGroup} ${period.carriedFromMonth?styles.payablePeriodCarried:""}`} data-period-key={period.key}>
      <div className={styles.payablePeriodHeader}>
        <input type="checkbox" checked={allSelected} aria-checked={allSelected?"true":selection==="some"?"mixed":"false"} aria-label={`${label} ${vi?"chọn tất cả":"전체 선택"}`} onChange={()=>settlement.onSetDates(dates,!allSelected)}/>
        <button type="button" aria-expanded={!collapsed} onClick={()=>settlement.onToggle(period.key)}>
          <span className={styles.payablePeriodLabel}><strong>{label}</strong><small>{meta}</small></span>
          <b>{money(period.remainingAmount)}</b><i aria-hidden>{collapsed?"›":"⌄"}</i>
        </button>
      </div>
      {collapsed?null:period.dates.map(renderDate)}
    </section>;
  }):groups.map(renderDate)}</div>;
}

// Month accordion around the existing read-only date accordion. Months run
// oldest → newest like the dates inside them; only the newest returned month
// starts open. Rows, counts and amounts are passed through as-is.
function PayableMonthGroups({rows,lang}:{rows:readonly PayableRow[];lang:"ko"|"vi"}) {
  const groups=useMemo(()=>groupPayableRowsByMonth(rows),[rows]);
  const [toggled,setToggled]=useState<Set<string>>(()=>new Set());
  const vi=lang==="vi",latest=latestPayableMonth(groups);
  return <div className={styles.payableMonthGroups}>{groups.map(group=>{
    const open=(group.month===latest)!==toggled.has(group.month);
    const [year,monthNumber]=group.month.split("-").map(Number);
    const label=!group.month?(vi?"Không rõ ngày":"날짜 미상"):vi?`Tháng ${monthNumber}/${year}`:`${year}년 ${monthNumber}월`;
    return <section key={group.month} className={styles.payableMonthGroup}>
      <button type="button" className={styles.payableMonthHeader} aria-expanded={open} onClick={()=>setToggled(current=>{const next=new Set(current);if(next.has(group.month))next.delete(group.month);else next.add(group.month);return next})}>
        <span className={styles.payableMonthLabel}><span>{label} · {group.rows.length}{vi?" khoản":"건"}</span>{group.unpaidCount>0?<span className={styles.pendingBadge}>{vi?"Chưa thanh toán":"미결제"} {group.unpaidCount}</span>:null}</span><i aria-hidden>{open?"⌄":"›"}</i>
      </button>
      {open?<PayableDateGroups rows={group.rows} lang={lang}/>:null}
    </section>;
  })}</div>;
}

// Past-month detail is read on open, for this party and month only, with the same
// month-end as-of contract the month view used (paid/partial/unpaid as of month end).
function HistoricalPayablePartySheet({lang,month,party,onClose}:{lang:"ko"|"vi";month:string;party:PayableParty;onClose:()=>void}) {
  const vi=lang==="vi";
  const [rows,setRows]=useState<PayableHistoryRow[]|null>(null),[loadError,setLoadError]=useState(false);
  useEffect(()=>{
    const controller=new AbortController();
    void (async()=>{
      try{
        const response=await fetch(`/api/admin/ledger/payables?month=${month}&historyPartyId=${party.partyId}`,{cache:"no-store",signal:controller.signal});
        const body=await response.json();
        if(controller.signal.aborted)return;
        if(!response.ok||body.month!==month||Number(body.partyId)!==party.partyId)throw new Error(body.code??"PAYABLE_HISTORY_LOAD_FAILED");
        setRows(body.historyPayables as PayableHistoryRow[]);
      }catch{if(!controller.signal.aborted)setLoadError(true)}
    })();
    return()=>controller.abort();
  },[month,party.partyId]);
  return <BarSheet kind="full" compact topAligned comfortableTop title={`${month} · ${vi?"Công nợ cuối tháng":"월말 미납 상세"}`} closeLabel={vi?"Đóng":"닫기"} saving={false} onClose={onClose} footer={<button type="button" onClick={onClose} style={{...secondaryButtonStyle,width:"100%"}}>{vi?"Đóng":"닫기"}</button>}>
    <div className={styles.payableDetailHeader}><div className={styles.payableDetailPartner}><span className={styles.partnerTypeBadge}>{partnerTypeLabel(party.partnerType,lang)}</span><strong>{party.partyName}</strong></div><span>{vi?"Tổng công nợ":"총 미납"} <b>{money(party.closingOutstanding)}</b></span></div>
    <p className={styles.payableReadOnlyHint} role="status">{vi?"Số dư cuối tháng đã chọn. Không thể thanh toán giao dịch cũ.":"선택월 말 기준 잔액입니다. 과거 내역은 결제할 수 없습니다."}</p>
    <PayableMonthTotals summary={party} vi={vi}/>
    <SettlementPeriodSummary lang={lang} policy={party.settlementPolicy}/>
    {loadError?<p className={styles.error} role="alert">{vi?"Không thể tải chi tiết công nợ.":"미납 상세를 불러오지 못했습니다."}</p>
      :rows===null?<InventoryLoadingCard lang={lang} inline minHeight={80} label={vi?"Đang tải…":"불러오는 중…"} />
      :<><PayableMonthGroups rows={rows} lang={lang}/>{!rows.length?<p className={styles.payableEmpty}>{vi?"Không có công nợ cuối tháng.":"선택월 말 미납금이 없습니다."}</p>:null}</>}
  </BarSheet>;
}

function PayablePartySheet({ lang, party, partyEmoji, accounts, onClose, onPaid }: {
  lang:"ko"|"vi"; party:PayableParty & {focusPeriodKey?:string}; partyEmoji:string; accounts:Account[]; onClose:()=>void; onPaid:(requirePayables?:boolean)=>Promise<void>;
}) {
  const vi=lang==="vi", initial=localTime();
  const [detail,setDetail]=useState<PayableDetail|null>(null),[selectedDates,setSelectedDates]=useState<Set<string>>(()=>new Set()),[accountId,setAccountId]=useState(""),[date,setDate]=useState(initial.slice(0,10)),[time,setTime]=useState(initial.slice(11,16)),[memo,setMemo]=useState(""),[saving,setSaving]=useState(false),[error,setError]=useState("");
  // Added after the existing hooks so hook order stays stable for the rendering harness in tests/ledger-deployed-qa.
  const [mode,setMode]=useState<"dates"|"partial"|"history">("dates"),[partialAmount,setPartialAmount]=useState("");
  // 결제 정보(출금 계정·결제일시·메모) starts collapsed so the date list keeps the vertical space;
  // selecting dates never opens it, so the list scroll position and checks stay put.
  const [paymentInfoOpen,setPaymentInfoOpen]=useState(false);
  // 정산기간 groups in the date list: all open by default.
  const [collapsedPeriods,setCollapsedPeriods]=useState<Set<string>>(()=>new Set());
  const [fixedRequestEnabled, setFixedRequestEnabled] = useState(false);
  const [fixedTime, setFixedTime] = useState("");
  const [requestIdInput, setRequestIdInput] = useState("");
  const [review, setReview] = useState<{ requestId: string; body: PayablePaymentBody } | null>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const viewMonth=party.settlementMonth??(party.settlementAsOf??"").slice(0,7);
  const settlementGrouping=useMemo<PayableSettlementGrouping>(()=>({policy:party.settlementPolicy,periods:party.settlementPeriods,viewMonth,collapsed:collapsedPeriods,
    onToggle:key=>setCollapsedPeriods(current=>{const next=new Set(current);if(next.has(key))next.delete(key);else next.add(key);return next}),
    onSetDates:(dates,checked)=>{setReview(null);setSelectedDates(current=>setDatesSelected(current,dates,checked))}}),[party.settlementPolicy,party.settlementPeriods,viewMonth,collapsedPeriods]);
  const loadDetail=useCallback(async()=>{setError("");try{const response=await fetch(`/api/admin/ledger/payables/${party.partyId}`,{cache:"no-store"}),body=await response.json();if(!response.ok)throw new Error(body.code);setDetail(body)}catch{setError(vi?"Không thể tải chi tiết công nợ.":"미납 상세를 불러오지 못했습니다.")}},[party.partyId,vi]);
  useEffect(()=>{void loadDetail()},[loadDetail]);
  const focusPeriodKey = party.focusPeriodKey;
  useEffect(() => {
    if (!detail || !focusPeriodKey) return;
    const target = document.getElementById(`payable-period-${focusPeriodKey}`);
    target?.scrollIntoView({ block: "nearest", inline: "nearest" });
    target?.focus({ preventScroll: true });
  }, [detail, focusPeriodKey]);
  const groups=useMemo(()=>groupPayableRows(detail?.payables??[]),[detail]);
  const selectedGroups = groups.filter(group => selectedDates.has(group.businessDate));
  const selectedPayables = selectedGroups.flatMap(group => group.rows);
  const selectedTotal = sumPayableAmounts(selectedPayables.map(row => row.outstandingAmount));
  // 부분 지급: amount is allocated oldest-first by buildOldestFirstAllocations(); the preview is exactly what is sent.
  const partialRows=useMemo(()=>(detail?.payables??[]).map(row=>({id:Number(row.id),businessDate:row.expense?.business_date??"",outstandingAmount:Number(row.outstandingAmount)})),[detail]);
  const partialPlan=useMemo(()=>planPartialPayablePayment(partialRows,parseLedgerAmount(partialAmount)??0),[partialRows,partialAmount]);
  const rowById=useMemo(()=>new Map((detail?.payables??[]).map(row=>[Number(row.id),row])),[detail]);
  // 지급 내역: date + daily total only (allocation/item/memo/account stay in the data, not shown).
  const dailyPayments=useMemo(()=>groupPaymentsByDate(detail?.payments??[]),[detail]);
  const canPay=mode==="dates"?!!selectedPayables.length:mode==="partial"&&partialPlan.error===null;
  const requestId = normalizePayableRequestId(requestIdInput);
  const fixedMode = mode === "dates" && fixedRequestEnabled;
  const occurredAt = fixedMode ? payablePaymentOccurredAt(date, fixedTime) : `${date}T${time}:00+07:00`;
  const datesPayment = {
    partyId: party.partyId,
    fundAccountId: Number(accountId),
    occurredAt,
    amount: selectedTotal,
    allocations: selectedPayables.map(row => ({ payableId: row.id, allocatedAmount: row.outstandingAmount })),
    memo: memo || null,
  };
  const reviewedPayment = fixedMode && review?.requestId === requestId
    && JSON.stringify(review.body) === JSON.stringify(datesPayment) ? review : null;
  useEffect(() => {
    if (reviewedPayment && paymentInfoOpen) reviewHeading.current?.focus();
  }, [reviewedPayment, paymentInfoOpen]);
  const canReview = fixedMode && !!accountId && canPay && !!requestId && !!occurredAt && !saving;
  const fixedInputIncomplete = fixedMode && (!paymentInfoOpen || !reviewedPayment);

  async function payPartial(){if(saving||!accountId||partialPlan.error!==null)return;setSaving(true);setError("");try{await sendPayablePayment({partyId:party.partyId,fundAccountId:Number(accountId),occurredAt:`${date}T${time}:00+07:00`,amount:partialPlan.amount,allocations:partialPlan.allocations,memo:memo||null},onPaid);setPartialAmount("")}catch(cause){setError((cause as Error).message||"PAYMENT_FAILED")}finally{setSaving(false)}}
  async function pay() {
    if (saving || !accountId || !selectedPayables.length || fixedInputIncomplete || !occurredAt) return;
    setError("");
    setSaving(true);
    try {
      await sendPayablePayment(reviewedPayment?.body ?? { ...datesPayment, occurredAt }, onPaid,
        reviewedPayment ? { requestId: reviewedPayment.requestId } : undefined);
      setSelectedDates(new Set());
      setReview(null);
    } catch (cause) {
      setError((cause as Error).message || "PAYMENT_FAILED");
    } finally {
      setSaving(false);
    }
  }
  const submitLabel = saving ? (vi ? "Đang thanh toán…" : "결제 중…")
    : fixedMode ? (vi ? "Xác nhận và thanh toán" : "확인한 내용으로 결제")
    : mode === "dates" ? (vi ? `Thanh toán ${selectedDates.size} ngày đã chọn` : `선택 일자 ${selectedDates.size}건 결제`)
    : (vi ? `Thanh toán một phần ${money(partialPlan.error === null ? partialPlan.amount : 0)}` : `부분 지급 ${money(partialPlan.error === null ? partialPlan.amount : 0)}`);
  return <BarSheet kind="full" compact topAligned comfortableTop fillAvailable containedBody title={vi?"Chi tiết công nợ":"미납금 상세"} closeLabel={vi?"Đóng":"닫기"} saving={saving} onClose={onClose} footer={<div className={styles.detailFooter}>{mode==="history"?null:<button type="button" disabled={saving||!accountId||!canPay||fixedInputIncomplete} onClick={()=>void (mode==="dates"?pay():payPartial())} style={{...primaryButtonStyle,width:"100%"}}>{submitLabel}</button>}<button type="button" disabled={saving} onClick={onClose} style={{...secondaryButtonStyle,width:"100%"}}>{vi?"Đóng":"닫기"}</button></div>}>
    <div className={styles.payableSheetBody}>
    <PayablePaymentRecovery partyId={party.partyId} vi={vi} accounts={accounts} onConfirmed={onPaid}/>
    <div className={styles.payableDetailHeader}><strong><span role="img" aria-label={partnerTypeLabel(party.partnerType,lang)}>{partyEmoji}</span> {party.partyName}</strong><span>{vi?"Tổng công nợ":"총 미납"} <b>{money(detail?.totalOutstanding??party.outstandingAmount)}</b></span></div>
    <p className={styles.payablePartyMeta}>{vi?"Đầu tiên":"최초"} {party.oldestDate||"-"} · {vi?"Hạn":"예정"} {party.nearestDueDate??(vi?"Chưa định":"미정")} · {vi?"Thanh toán gần nhất":"최근 지급"} {party.recentPaymentDate??(vi?"Không có":"없음")}</p>
    <SettlementPeriodSummary lang={lang} policy={party.settlementPolicy}/>
    {error?<p className={styles.error} role="alert">{payablePaymentErrorMessage(error,vi)}</p>:null}
    {error==="IDEMPOTENCY_KEY_REQUIRED"?<PayablePaymentRefreshButton vi={vi}/>:null}
    {detail?<div className={styles.payModeTabs} role="group" aria-label={vi?"Cách thanh toán":"지급 방식"}><button type="button" aria-pressed={mode==="dates"} disabled={saving} onClick={()=>setMode("dates")}>{vi?"Theo ngày":"선택 일자 결제"}</button><button type="button" aria-pressed={mode==="partial"} disabled={saving||!groups.length} onClick={()=>setMode("partial")}>{vi?"Thanh toán một phần":"부분 지급"}</button><button type="button" aria-pressed={mode==="history"} disabled={saving} onClick={()=>setMode("history")}>{vi?"Lịch sử":"지급 내역"} {detail.payments?.length??0}</button></div>:null}
    {mode==="history"
      ?<div className={styles.paymentHistory}>{dailyPayments.length?dailyPayments.map(day=><div key={day.businessDate} className={styles.paymentHistoryRow}><span>{formatDate(day.businessDate,lang)}</span><strong>{money(day.amount)}</strong></div>):<p className={styles.paymentHistoryEmpty}>{vi?"Chưa có lịch sử thanh toán.":"지급 내역이 없습니다."}</p>}</div>
    :mode==="dates"
      ?<PayableDateGroups rows={detail?.payables??[]} lang={lang} selectedDates={selectedDates} settlement={settlementGrouping} onSelectDate={date=>{setReview(null);setSelectedDates(current=>{const next=new Set(current);if(next.has(date))next.delete(date);else next.add(date);return next})}}/>
      :<div className={styles.partialPayment}>
        <BarField label={`💰 ${vi?"Số tiền thanh toán":"지급액"}`} required compact help={`${vi?"Tối đa":"최대"} ${money(partialPlan.totalOutstanding)}`}>{({id})=><input id={id} inputMode="numeric" value={formatLedgerAmountInput(partialAmount)} onChange={event=>setPartialAmount(sanitizeLedgerAmountInput(event.target.value))} style={keepingInputStyle}/>}</BarField>
        {partialPlan.error==="exceeds_outstanding"?<p className={styles.error} role="alert">{vi?"Vượt quá tổng công nợ.":"총 미납금을 초과할 수 없습니다."}</p>:null}
        {partialPlan.error===null?<div className={styles.allocationPreview}><strong>{vi?"Phân bổ dự kiến (cũ nhất trước)":"배분 예정 (오래된 외상부터)"}</strong>{partialPlan.allocations.map(allocation=>{const row=rowById.get(allocation.payableId);return <span key={allocation.payableId}><em>{row?.expense?.business_date?formatDate(row.expense.business_date,lang):"-"} · {row?payableItemLabel(row,vi):"-"}</em><b>{money(allocation.allocatedAmount)}</b></span>})}</div>:null}
      </div>}
    {!detail&&!error?<InventoryLoadingCard lang={lang} inline minHeight={80} label={vi?"Đang tải chi tiết công nợ…":"미납 상세를 불러오는 중…"} />:null}
    {detail&&mode!=="history"&&!groups.length&&!error?<p className={styles.payableEmpty}>{vi?"Không có công nợ chưa thanh toán.":"미납금이 없습니다."}</p>:null}
    {mode==="history"?null:<div className={styles.paymentForm}>{mode==="dates"?<div className={styles.selectedTotal}><span>{vi?"Công nợ đã chọn":"선택 미납금"}</span><strong>{money(selectedTotal)}</strong></div>:null}
      <button type="button" className={styles.paymentInfoToggle} aria-expanded={paymentInfoOpen} aria-controls="payable-payment-info" disabled={saving||(mode==="dates"&&!paymentInfoOpen&&!selectedDates.size)} onClick={()=>setPaymentInfoOpen(open=>!open)}>
        <span>💳 {vi?"Thông tin thanh toán":"결제 정보 입력"}</span>
        <small>{accountId?(accounts.find(account=>String(account.id)===accountId)?.display_name??""):mode==="dates"&&!selectedDates.size?(vi?"Chọn ngày trước":"날짜를 먼저 선택"):(vi?"Cần chọn tài khoản chi":"출금 계정 선택 필요")}</small>
        <i aria-hidden>{paymentInfoOpen?"⌄":"›"}</i>
      </button>
      {paymentInfoOpen?<div id="payable-payment-info" className={styles.paymentInfoFields}>
        <div className={styles.manualSingle}><AccountField lang={lang} label={`🏦 ${vi?"Tài khoản chi":"출금 계정"}`} value={accountId} setValue={value=>{setAccountId(value);setReview(null)}} accounts={accounts}/></div>
        <div className={styles.manualRow}>
          <BarField label={`📅 ${vi?"Ngày thanh toán":"결제일"}`} required compact>
            {({id})=><input id={id} type="date" value={date} onChange={event=>{setDate(event.target.value);setReview(null)}} style={keepingInputStyle}/>}
          </BarField>
          <BarField label={`🕒 ${vi?"Thời gian":"시간"}`} required={!fixedMode} compact help={fixedMode
            ? (vi ? "HH:mm hoặc HH:mm:ss. Bỏ trống nếu không rõ để ghi sổ lúc 12:00:00."
              : "HH:mm 또는 HH:mm:ss. 시각을 모르면 비워 두세요. 장부에는 12:00:00으로 기록됩니다.")
            : undefined}>
            {({id,describedBy})=>fixedMode
              ? <input id={id} type="text" value={fixedTime} placeholder="HH:mm:ss" aria-describedby={describedBy}
                  aria-invalid={!!fixedTime && !occurredAt} onChange={event=>{setFixedTime(event.target.value);setReview(null)}} style={keepingInputStyle}/>
              : <input id={id} type="time" value={time} onChange={event=>setTime(event.target.value)} style={keepingInputStyle}/>}
          </BarField>
        </div>
        <BarField label={`📝 ${vi?"Ghi chú":"메모"}`} compact>
          {({id})=><input id={id} value={memo} onChange={event=>{setMemo(event.target.value);setReview(null)}} style={keepingInputStyle}/>}
        </BarField>
        {mode === "dates" ? <details>
          <summary>{vi ? "Mã yêu cầu đối soát" : "검산용 요청 ID 지정"}{fixedMode ? (vi ? " · Đang dùng" : " · 사용 중") : ""}</summary>
          <label>
            <input type="checkbox" checked={fixedRequestEnabled} disabled={saving} onChange={event => {
              setFixedRequestEnabled(event.target.checked);
              setReview(null);
            }} /> {vi ? "Dùng UUID đã xác định" : "사전에 확정한 UUID 사용"}
          </label>
          {fixedMode ? <div className={styles.paymentInfoFields}>
            <BarField label="UUID" required compact help={!requestId ? payablePaymentErrorMessage("INVALID_REQUEST_ID", vi) : undefined}>
              {({ id, describedBy }) => <input id={id} value={requestIdInput} aria-describedby={describedBy} aria-invalid={!requestId} autoComplete="off" spellCheck={false} disabled={saving}
                onChange={event => { setRequestIdInput(event.target.value); setReview(null); }} style={keepingInputStyle} />}
            </BarField>
            <button type="button" disabled={!canReview} style={secondaryButtonStyle} onClick={() => {
              if (!canReview || !occurredAt) return;
              setError("");
              setReview({ requestId, body: { ...datesPayment, occurredAt } });
            }}>{vi ? "Kiểm tra nội dung thanh toán" : "지급 내용 확인"}</button>
          </div> : null}
        </details> : null}
        {reviewedPayment ? <section aria-labelledby="payable-review-heading" className={styles.allocationPreview} style={{ overflowWrap: "anywhere" }}>
          <h3 id="payable-review-heading" ref={reviewHeading} tabIndex={-1}>{vi ? "Nội dung sẽ gửi" : "전송할 지급 내용"}</h3>
          <dl style={{ display: "grid", gap: 4 }}>
            <div><dt>{vi ? "Đối tác" : "거래처"}</dt><dd>{party.partyName} (#{reviewedPayment.body.partyId})</dd></div>
            <div><dt>{vi ? "Tài khoản chi" : "출금 계정"}</dt><dd>{accounts.find(account => account.id === reviewedPayment.body.fundAccountId)?.display_name} (#{reviewedPayment.body.fundAccountId})</dd></div>
            <div><dt>{vi ? "Thời điểm thanh toán" : "결제일시"}</dt><dd>{reviewedPayment.body.occurredAt}</dd></div>
            <div><dt>{vi ? "Số tiền" : "금액"}</dt><dd>{payableReviewAmount.format(reviewedPayment.body.amount)} ₫</dd></div>
            <div><dt>{vi ? "Ghi chú" : "메모"}</dt><dd style={{ whiteSpace: "pre-wrap" }}>{reviewedPayment.body.memo ?? "—"}</dd></div>
            <div><dt>UUID</dt><dd>{reviewedPayment.requestId}</dd></div>
          </dl>
          <strong>{vi ? "Mã công nợ và số tiền phân bổ" : "미납금 ID와 건별 배분액"}</strong>
          {reviewedPayment.body.allocations.map(allocation => <span key={allocation.payableId}><em>#{allocation.payableId}</em><b>{payableReviewAmount.format(allocation.allocatedAmount)} ₫</b></span>)}
        </section> : null}
      </div>:null}</div>}
    </div>
  </BarSheet>
}

const shortMonthDay=(date:string)=>{const [,month,day]=date.split("-").map(Number);return `${month}/${day}`};
const weekdayShort=(date:string,lang:"ko"|"vi")=>(lang==="vi"?["CN","T2","T3","T4","T5","T6","T7"]:["일","월","화","수","목","금","토"])[new Date(`${date}T00:00:00Z`).getUTCDay()];
function payableItemLabel(row:PayableRow,vi:boolean){const snapshot=row.expense?.display_snapshot??row.expense?.source_snapshot;return String((vi?snapshot?.item_name_vi:null)??snapshot?.item_name??snapshot?.itemName??snapshot?.name??(vi?"Mặt hàng tồn kho":"재고 품목"))}

function renderFixedManualReview(entry: FixedManualEntry, data: LedgerData, vi: boolean) {
  const account = (id: number | null) => id === null ? "—" : `${data.accounts.find(row => row.id === id)?.display_name ?? ""} #${id}`;
  const partner = data.partners.find(row => row.ledgerPartyId === entry.partyId);
  const category = data.categories.find(row => row.id === entry.categoryId);
  const when = new Date(Date.parse(entry.occurredAt) + 7 * 3_600_000).toISOString().slice(0, 19);
  return <dl>
    <dt>sourceKey</dt><dd style={{ overflowWrap: "anywhere" }}>{entry.sourceKey}</dd>
    <dt>{vi ? "Phát sinh / ngày kinh doanh / tháng ghi nhận" : "발생일시 / 영업일 / 귀속월"}</dt>
    <dd>{when}+07:00 · {entry.businessDate} · {entry.recognitionMonth ?? "—"}</dd>
    <dt>{vi ? "Loại / số tiền" : "종류 / 금액"}</dt><dd>{entry.type} · {formatLedgerAmountInput(String(entry.amount))} ₫</dd>
    <dt>{vi ? "Tài khoản chi / thu" : "출금 / 입금 계좌"}</dt><dd>{account(entry.fromAccountId)} → {account(entry.toAccountId)}</dd>
    <dt>{vi ? "Danh mục / đối tác" : "분류 / 거래처"}</dt>
    <dd>{category?.name ?? entry.categoryId ?? "—"} · {partner?.name ?? entry.partyId ?? "—"}</dd>
    <dt>{vi ? "Ghi chú / lý do" : "메모 / 사유"}</dt><dd>{entry.memo || "—"} · {entry.reason || "—"}</dd>
  </dl>;
}

function fixedSheetEntryMessage(problem: FixedSheetEntryProblem, vi: boolean) {
  switch (problem) {
    case "INVALID_SOURCE_KEY": return vi ? "Mã nguồn không khớp ngày kinh doanh." : "고정 키 형식과 영업일을 확인하세요.";
    case "INVALID_AMOUNT": return vi ? "Số tiền phải là số nguyên dương hợp lệ." : "금액은 안전한 범위의 양의 정수여야 합니다.";
    case "INVALID_ACCOUNTS": return vi ? "Chỉ dùng tài khoản tiền thật đang hoạt động; chuyển tiền cần hai tài khoản khác nhau."
      : "사용 중인 실자금 계좌만 선택할 수 있고, 이체는 서로 다른 두 계좌여야 합니다.";
    case "INVALID_CATEGORY": return vi ? "Mã nguồn cố định chỉ dùng cho danh mục 영업수입." : "고정 키 수입은 영업수입 분류만 등록할 수 있습니다.";
    case "INVALID_RECOGNITION_MONTH": return vi ? "Tháng đang xem khác tháng của ngày kinh doanh. Hãy mở đúng tháng." : "조회 중인 월이 영업일의 달과 다릅니다. 해당 월에서 등록하세요.";
    case "INVALID_PROFIT_FIELDS": return vi ? "Không được có danh mục, đối tác hoặc tháng ghi nhận không phù hợp." : "이 유형에 쓸 수 없는 분류·거래처·귀속월이 있습니다.";
  }
}

function ManualEntrySheet({
  lang,
  data,
  investments,
  month,
  saving,
  setSaving,
  onClose,
  onSaved,
  returnFocusRef,
}: {
  lang: "ko" | "vi";
  data: LedgerData;
  investments: InvestmentsData | null;
  month: string;
  saving: boolean;
  setSaving: (value: boolean) => void;
  onClose: () => void;
  onSaved: (message?: string, postflight?: LedgerPostflight) => Promise<void>;
  returnFocusRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const initial = localTime(),
    vi = lang === "vi";
  const [type, setType] = useState<EntryType>("expense"),
    [amount, setAmount] = useState(""),
    [occurredDate, setOccurredDate] = useState(initial.slice(0, 10)),
    [occurredTime, setOccurredTime] = useState(initial.slice(11, 16)),
    [categoryId, setCategoryId] = useState(""),
    [partnerId, setPartnerId] = useState(""),
    [fromAccountId, setFromAccountId] = useState(""),
    [toAccountId, setToAccountId] = useState(""),
    [adjustmentType, setAdjustmentType] = useState<"general" | "investment">("general"),
    [balanceDirection, setBalanceDirection] = useState<"increase" | "decrease">("increase"),
    [investmentAction, setInvestmentAction] = useState<"contribution" | "recovery">("contribution"),
    [participantId, setParticipantId] = useState(""),
    [memo, setMemo] = useState(""),
    [reason, setReason] = useState(""),
    [error, setError] = useState(""),
    [employeeId, setEmployeeId] = useState(""),
    [employees, setEmployees] = useState<PayrollAdvanceEmployee[] | null>(null),
    [employeesError, setEmployeesError] = useState(""),
    // One idempotency key per advance being entered; a retry after a network
    // error reuses it, and a new key is issued only after a successful save.
    [advanceRequestId, setAdvanceRequestId] = useState(() => crypto.randomUUID());
  // The server independently checks the date, including dates outside this view.
  const manualBusinessDate = occurredDate && occurredTime && occurredTime < "03:00"
    ? new Date(Date.parse(occurredDate + "T12:00:00Z") - 86400000).toISOString().slice(0, 10)
    : occurredDate;
  const hasAutomaticMeal = data.entries.some(entry => entry.drilldown === "meal" && entry.businessDate === manualBusinessDate);
  const categories = manualCategoryOptions(type, data.categories).filter(category => !hasAutomaticMeal || category.name !== "직원 식대"),
    accounts = data.accounts.filter((row) => row.is_active),
    investmentAccounts = accounts.filter((row) => row.is_business_fund && ["cash", "bank", "personal_custody"].includes(row.type)),
    selectedPartner = data.partners.find((row) => String(row.id) === partnerId),
    employeeGroups = groupPayrollAdvanceEmployees(employees ?? []),
    advanceEmployee = employees?.find((row) => String(row.userId) === employeeId),
    partText = adminUsersText[lang];
  // 👥 가불 looks like an expense category but is saved as a payroll advance
  // (payroll_payment + payroll adjustment), never as a P&L expense.
  const payrollAdvance = type === "expense" && isPayrollAdvanceManualAction(categoryId);
  // An advance identified by its ledger sheet entry has its own form, request and recovery.
  const [sheetAdvanceActive, setSheetAdvanceActive] = useState(false);
  const [sheetAdvancePending] = useState(() => { try { return pendingSheetAdvance() !== null; } catch { return false; } });
  const sheetAdvance = payrollAdvance && sheetAdvanceActive;
  // Sheet advances the server found to be possibly this payment; valid only for exactly these facts.
  const advanceFacts = JSON.stringify([employeeId, amount, occurredDate, occurredTime, fromAccountId]);
  const [advanceLookAlike, setAdvanceLookAlike] = useState<{ of: string; ids: number[]; separate: boolean } | null>(null);
  const lookAlike = payrollAdvance && !sheetAdvance && advanceLookAlike?.of === advanceFacts ? advanceLookAlike : null;
  // 💸 선결제 is saved as an unallocated supplier payment (one outflow, no expense yet);
  // the receipt is linked later from 🧾 기타 · 결제 미확인 without a second outflow.
  const supplierPrepayment = type === "expense" && isSupplierPrepaymentManualAction(categoryId);
  // A general expense for a goods supplier may really be purchase money paid before
  // receipt. Only suggest 💸 선결제; the user decides, nothing is converted automatically.
  const prepaymentHint = type === "expense" && !payrollAdvance && !supplierPrepayment && !!selectedPartner?.ledgerPartyId
    && ["food", "alcohol", "beverage", "consumable"].includes(selectedPartner.partnerType);
  // 수입은 먼저 💳 카드입금 / 💵 일반수입을 고른다. 카드입금은 일반 수입으로 기표하지 않고
  // 기존 카드정산 등록(미정산 카드매출 자동 배분 RPC)으로만 저장한다.
  const [incomeMode, setIncomeMode] = useState<"card" | "general" | null>(null);
  const cardDeposit = type === "income" && incomeMode === "card",
    incomeChooser = type === "income" && incomeMode === null;
  const cardSources = useCardDepositSources(month, cardDeposit);
  const cardDraft = useCardDepositDraft({ lang, sources: cardSources.sources, saving, setSaving, onCreated: (count, evidence, postflight) => onSaved(cardDepositText[lang].created(count)
    + (evidence ? ` · ${vi ? "Quyết toán" : "정산"} #${evidence.id} · ${vi ? "Bút toán" : "전표"} #${evidence.deposit_transaction_id}` : ""), postflight) });
  function changeType(next: EntryType) {
    setReview(null);
    setType(next);
    setCategoryId("");
    if (next === "income") setIncomeMode(null);
  }
  async function changeExpenseCategory(next: string) {
    setCategoryId(next);
    if (!isPayrollAdvanceManualAction(next)) return;
    setPartnerId("");
    if (employees) return;
    setEmployeesError("");
    try {
      const response = await fetch("/api/admin/ledger/payroll-advances", { cache: "no-store" }),
        body = await response.json();
      if (!response.ok) throw new Error(body.code);
      setEmployees(body.employees ?? []);
    } catch (cause) {
      setEmployeesError(`${vi ? "Không thể tải danh sách nhân viên." : "직원 목록을 불러오지 못했습니다."} ${(cause as Error).message}`);
    }
  }
  function changeEmployee(next: string) {
    const previous = employees?.find((row) => String(row.userId) === employeeId),
      selected = employees?.find((row) => String(row.userId) === next);
    setEmployeeId(next);
    // Suggest "<name> 급여 가불" but keep anything the user typed.
    if (!memo.trim() || (previous && memo === payrollAdvanceDefaultMemo(previous.name)))
      setMemo(selected ? payrollAdvanceDefaultMemo(selected.name) : "");
  }
  const [sourceKey, setSourceKey] = useState("");
  const [review, setReview] = useState<FixedManualEntry | null>(null);
  const [pending, setPending] = useState<FixedManualEntry | null>(null);
  const [status, setStatus] = useState<ManualEntryStatus | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const fixedEligible = type === "expense" && !payrollAdvance && !supplierPrepayment
    || type === "income" && incomeMode === "general" || type === "transfer"
    || type === "balance_adjustment" && adjustmentType === "general";
  const fixed = fixedEligible && Boolean(sourceKey.trim());
  const submitInFlightRef = useRef(false);

  async function readManualStatus(key: string) {
    const response = await fetch(`/api/admin/ledger/manual-status?${new URLSearchParams({ sourceKey: key })}`, { cache: "no-store" });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.code ?? "MANUAL_STATUS_UNAVAILABLE");
    return result as ManualEntryStatus;
  }

  async function checkManualStatus() {
    if (submitInFlightRef.current || saving) return;
    submitInFlightRef.current = true;
    setSaving(true);
    setError("");
    setStatus(null);
    setStatusMessage("");
    try {
      const session = ledgerDraftSession("manual");
      const held = !pending ? resumeLedgerDraft(session, sourceKey.trim()) : null;
      const original = pending ?? (held ? JSON.parse(held) as FixedManualEntry : null);
      if (held) setPending(original);
      const check = original ? checkLedgerDraft(session, original.sourceKey, original) : session.check;
      const result = await readManualStatus(original?.sourceKey ?? sourceKey.trim());
      check();
      setStatus(result);
      if (original && manualEntryMatches(original, result)) {
        await completeManualEntry(session, original, result);
      } else if (original || !result.transaction) {
        setStatusMessage(vi ? "Chưa xác nhận được kết quả. Giữ nguyên mã và nội dung, không gửi lại."
          : "결과 미확정입니다. 원래 키와 내용을 보존하고 다시 제출하지 마세요.");
      }
    } catch {
      setStatusMessage(vi ? "Không thể tra cứu. Hãy giữ nguyên mã và nội dung." : "조회할 수 없습니다. 원래 키와 내용을 보존하세요.");
    } finally {
      submitInFlightRef.current = false;
      setSaving(false);
    }
  }

  async function completeManualEntry(session: ReturnType<typeof ledgerDraftSession>, original: FixedManualEntry, result: ManualEntryStatus) {
    if (String(result.audit?.actor_user_id) !== session.actorId) throw new Error("MANUAL_STATUS_UNCONFIRMED");
    const accountIds = result.transaction!.movements.map(row => row.fund_account_id);
    await finishLedgerDraft(session, original.sourceKey, original, check =>
      onSaved(`${vi ? "Giao dịch" : "전표"} #${result.transaction?.id} · ${original.sourceKey}`, { accountIds, check }));
    setPending(null);
  }

  useEffect(() => {
    try {
      const stored = sessionStorage.getItem(ledgerDraftSession("manual").key);
      if (stored) setPending(JSON.parse(stored));
    } catch { /* The fixed-key send path independently requires storage. */ }
  }, []);

  const manualSheetMountedRef = useRef(true);
  useEffect(() => {
    manualSheetMountedRef.current = true;
    return () => { manualSheetMountedRef.current = false; setSaving(false); };
  }, [setSaving]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitInFlightRef.current || saving || !manualSheetMountedRef.current || incomeChooser || pending || sheetAdvance) return;
    if (cardDeposit) { void cardDraft.submit(); return; }
    submitInFlightRef.current = true;
    setSaving(true);
    setError("");
    try {
      const amountValue = parseLedgerAmount(amount);
      if (amountValue === null)
        throw new Error(
          vi
            ? "Số tiền phải là số nguyên dương hợp lệ."
            : "금액은 안전한 범위의 양의 정수여야 합니다.",
        );
      if (type === "balance_adjustment" && adjustmentType === "investment" && !investments?.configured) {
        throw new Error(vi ? "Tình hình vốn góp của tháng này chưa được thiết lập." : "선택월 투자금 현황이 설정되지 않았습니다.");
      }
      const isInvestmentAdjustment = type === "balance_adjustment" && adjustmentType === "investment";
      // An unknown sheet advance is looked up first, never entered again here.
      if (payrollAdvance && pendingSheetAdvance()) throw new Error(sheetAdvanceMessage("SHEET_ADVANCE_PENDING", vi));
      if (payrollAdvance && !employeeId) throw new Error(vi ? "Hãy chọn nhân viên." : "직원을 선택하세요.");
      if (payrollAdvance && !fromAccountId) throw new Error(vi ? "Hãy chọn tài khoản chi." : "출금 계정을 선택하세요.");
      if (supplierPrepayment && !selectedPartner?.ledgerPartyId) throw new Error(vi ? "Hãy chọn đối tác đã liên kết sổ sách." : "장부에 연결된 거래처를 선택하세요.");
      if (supplierPrepayment && !fromAccountId) throw new Error(vi ? "Hãy chọn tài khoản chi." : "출금 계정을 선택하세요.");
      const occurredAt = fixed ? payablePaymentOccurredAt(occurredDate, occurredTime) : `${occurredDate}T${occurredTime}:00+07:00`;
      const manualBody = {
        type,
        amount: amountValue,
        occurredAt: occurredAt ?? "",
        recognitionMonth:
          type === "income" || type === "expense" ? `${month}-01` : null,
        categoryId:
          type === "income" || type === "expense"
            ? Number(selectedPartner?.manualExpenseCategoryId ?? categoryId)
            : null,
        partyId: type === "expense" ? (selectedPartner?.ledgerPartyId ?? null) : null,
        businessPartnerId: type === "expense" ? (selectedPartner?.id ?? null) : null,
        fromAccountId:
          type === "expense" ||
          type === "transfer" ||
          (type === "balance_adjustment" && balanceDirection === "decrease")
            ? Number(fromAccountId)
            : null,
        toAccountId:
          type === "income" ||
          type === "transfer" ||
          (type === "balance_adjustment" && balanceDirection === "increase")
            ? Number(toAccountId)
            : null,
        memo,
        reason,
      };
      let fixedRequest: FixedManualEntry | null = null;
      const fixedSession = fixed ? ledgerDraftSession("manual") : null;
      let checkFixedRequest: (() => void) | undefined;
      if (fixedSession) {
        if (!occurredAt) throw new Error(vi ? "Ngày giờ không hợp lệ." : "올바른 날짜와 시각을 입력하세요.");
        fixedRequest = { ...manualBody, occurredAt, sourceKey: sourceKey.trim(), businessDate: getBusinessDate(new Date(occurredAt)) };
        if (fixedRequest.sourceKey.length > 240 || !fixedManualKeyMatches(fixedRequest))
          throw new Error(vi ? "Mã nguồn không khớp ngày kinh doanh hoặc tài khoản." : "고정 키 형식과 영업일·계좌를 확인하세요.");
        if ((outgoing && !manualBody.fromAccountId) || (incoming && !manualBody.toAccountId)
          || (type === "expense" && (!manualBody.categoryId || (selectedPartner && !manualBody.partyId)))
          || (type === "balance_adjustment" && !reason.trim()))
          throw new Error(vi ? "Kiểm tra tài khoản, danh mục, đối tác và lý do." : "계좌·분류·거래처·사유를 확인하세요.");
        if (fixedRequest.type === "income" || fixedRequest.type === "transfer") {
          const problem = fixedSheetEntryProblem(fixedRequest, data.accounts, data.categories);
          if (problem) throw new Error(fixedSheetEntryMessage(problem, vi));
        }
        if (fixedRequest.type === "balance_adjustment" && (fixedRequest.amount > 1000
          || accounts.find(account => account.code === "store_cash" && account.type === "cash")?.id
            !== (fixedRequest.fromAccountId ?? fixedRequest.toAccountId))) {
          throw new Error(vi ? "Chỉ dùng tiền mặt cửa hàng, tối đa 1.000 ₫ mỗi ngày kinh doanh."
            : "매장 현금 계좌만 사용할 수 있으며 영업일별 상한은 1,000₫입니다.");
        }
        if (JSON.stringify(review) !== JSON.stringify(fixedRequest)) {
          setReview(fixedRequest);
          setStatus(null);
          setStatusMessage("");
          return;
        }
        if (sessionStorage.getItem(fixedSession.key)) throw new Error("MANUAL_STATUS_PENDING");
        const held = resumeLedgerDraft(fixedSession, fixedRequest.sourceKey);
        if (held) {
          setPending(JSON.parse(held));
          return;
        }
        const existing = await readManualStatus(fixedRequest.sourceKey);
        keepLedgerDraft(fixedSession, fixedRequest.sourceKey, fixedRequest);
        setPending(fixedRequest);
        checkFixedRequest = checkLedgerDraft(fixedSession, fixedRequest.sourceKey, fixedRequest);
        if (existing.transaction) {
          setStatus(existing);
          setStatusMessage(vi ? "Mã nguồn đã có giao dịch. Hãy đối chiếu bản ghi." : "이 키의 거래가 있습니다. 기존 기록을 대조하세요.");
          return;
        }
      }
      const response = await fetch(payrollAdvance ? "/api/admin/ledger/payroll-advances" : isInvestmentAdjustment ? "/api/admin/ledger/investments" : supplierPrepayment ? "/api/admin/ledger/prepayments" : "/api/admin/ledger", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payrollAdvance ? {
            requestId: advanceRequestId,
            userId: Number(employeeId),
            amount: amountValue,
            occurredAt: `${occurredDate}T${occurredTime}:00+07:00`,
            fromAccountId: Number(fromAccountId),
            memo: memo || null,
            ...(lookAlike?.separate && { separateTransactionIds: lookAlike.ids }),
          } : isInvestmentAdjustment ? {
            participantId: Number(participantId),
            action: investmentAction,
            amount: amountValue,
            occurredAt: `${occurredDate}T${occurredTime}:00+07:00`,
            fundAccountId: Number(investmentAction === "contribution" ? toAccountId : fromAccountId),
            reason,
            memo,
          } : supplierPrepayment ? {
            requestId: advanceRequestId,
            partyId: Number(selectedPartner?.ledgerPartyId),
            fundAccountId: Number(fromAccountId),
            occurredAt: `${occurredDate}T${occurredTime}:00+07:00`,
            amount: amountValue,
            memo: memo || null,
          } : { ...manualBody, ...(fixedRequest && { sourceKey: fixedRequest.sourceKey }) }),
        }),
        body = await response.json();
      checkFixedRequest?.();
      if (payrollAdvance && !response.ok && sheetAdvanceKnows(body.code)) {
        if (body.code === "POSSIBLE_DUPLICATE") setAdvanceLookAlike({ of: advanceFacts, separate: false,
          ids: (body.result?.candidates ?? []).flatMap((row: { transactionId: number | null }) => row.transactionId ?? []) });
        throw new Error(sheetAdvanceMessage(body.code, vi));
      }
      if (!response.ok) throw new Error(body.code === "AUTOMATIC_MEAL_REQUIRES_ADJUSTMENT"
        ? (vi ? "Hãy sửa giao dịch tiền ăn tự động của ngày này." : "해당 날짜의 자동식대 거래에서 수정하세요.") : body.code);
      if (fixedRequest && fixedSession) {
        const result = await readManualStatus(fixedRequest.sourceKey);
        checkFixedRequest?.();
        setStatus(result);
        if (!manualEntryMatches(fixedRequest, result) || result.transaction?.id !== body.result?.transactionId)
          throw new Error("MANUAL_STATUS_UNCONFIRMED");
        await completeManualEntry(fixedSession, fixedRequest, result);
        return;
      }
      if (payrollAdvance) setAdvanceRequestId(crypto.randomUUID());
      if (supplierPrepayment) setAdvanceRequestId(crypto.randomUUID());
      if (!manualSheetMountedRef.current) return;
      await onSaved();
    } catch (cause) {
      if (!manualSheetMountedRef.current) return;
      setError(
        `${vi ? "Không thể lưu." : "저장하지 못했습니다."} ${(cause as Error).message}`,
      );
    } finally {
      submitInFlightRef.current = false;
      if (manualSheetMountedRef.current) setSaving(false);
    }
  }
  const outgoing =
      type === "expense" ||
      type === "transfer" ||
      (type === "balance_adjustment" && balanceDirection === "decrease"),
    incoming =
      type === "income" ||
      type === "transfer" ||
      (type === "balance_adjustment" && balanceDirection === "increase");
  const displayedRequest = pending ?? (fixed ? review : null);
  return (
    <BarSheet
      kind="bottom"
      topAligned
      comfortableTop
      title={vi ? "Thêm giao dịch" : "장부 내역 추가"}
      closeLabel={vi ? "Đóng" : "닫기"}
      saving={saving}
      onClose={onClose}
      returnFocusRef={returnFocusRef}
      footer={sheetAdvance ? null :
        <button
          form="manual-ledger-entry"
          disabled={saving || Boolean(pending) || incomeChooser || (cardDeposit && !cardDraft.canSubmit)}
          style={{ ...primaryButtonStyle, width: "100%", ...(cardDeposit && cardDraft.pending ? { opacity: 0.45, cursor: "not-allowed" } : null) }}
        >
          {saving
            ? vi
              ? "Đang lưu..."
              : "저장 중…"
            : cardDeposit
              ? `💳 ${cardDraft.submitLabel}`
              : fixed && !review
                ? (vi ? "Kiểm tra trước khi ghi sổ" : "기표 내용 검토")
                : (vi ? "Lưu vào sổ" : "장부에 저장")}
        </button>
      }
    >
      <form
        id="manual-ledger-entry"
        className={styles.manualForm}
        onChange={() => { setReview(null); if (!pending) { setStatus(null); setStatusMessage(""); } }}
        onSubmit={submit}
      >
        <BarSegmentedControl
          scrollable
          label={vi ? "Loại giao dịch" : "거래 유형"}
          value={type}
          disabled={saving}
          onChange={changeType}
          options={[
            { value: "expense", label: `💸 ${vi ? "Chi" : "지출"}` },
            { value: "income", label: `💰 ${vi ? "Thu" : "수입"}` },
            { value: "transfer", label: `🔄 ${vi ? "Chuyển tiền" : "이체"}` },
            {
              value: "balance_adjustment",
              label: `⚖️ ${vi ? "Điều chỉnh số dư" : "잔액조정"}`,
            },
          ]}
        />
        {type === "income" ? (
          <div className={styles.incomeModeChooser} role="group" aria-label={vi ? "Loại thu" : "수입 유형"} data-manual-field="income-mode">
            {([["card", `💳 ${vi ? "Tiền thẻ về" : "카드입금"}`], ["general", `💵 ${vi ? "Thu thông thường" : "일반수입"}`]] as const).map(([mode, label]) => (
              <button key={mode} type="button" className={styles.incomeModeButton} aria-pressed={incomeMode === mode} disabled={saving}
                onClick={() => { setIncomeMode(mode); setError(""); }}>{label}</button>
            ))}
          </div>
        ) : null}
        {cardDeposit ? (
          <CardDepositFields lang={lang} draft={cardDraft} sources={cardSources.sources} sourcesError={cardSources.error} disabled={saving} />
        ) : incomeChooser ? null : (
        <div className={styles.manualGrid}>
          <div className={`${styles.manualRow} ${type === "transfer" ? styles.manualSingle : ""}`}>
            <BarField label={`💵 ${vi ? "Số tiền" : "금액"}`} required compact>
              {({ id }) => (
                <input
                  id={id}
                  data-manual-field="amount"
                  required
                  inputMode="numeric"
                  autoComplete="off"
                  value={formatLedgerAmountInput(amount)}
                  onChange={(event) =>
                    setAmount(sanitizeLedgerAmountInput(event.target.value))
                  }
                  style={keepingInputStyle}
                />
              )}
            </BarField>
            {payrollAdvance ? (
              <BarField label={`👤 ${vi ? "Nhân viên" : "직원"}`} required compact>
                {({ id }) => (
                  <select id={id} data-manual-field="employee" required value={employeeId} onChange={(event) => changeEmployee(event.target.value)} style={keepingInputStyle}>
                    <option value="">{employees ? (vi ? "Chọn" : "선택") : (vi ? "Đang tải…" : "불러오는 중…")}</option>
                    {employeeGroups.map((group) => (
                      <optgroup key={group.part} label={group.part === "owner" ? (vi ? partText.ownerGroup : "Owner") : partText[`${group.part}Group`]}>
                        {group.employees.map((employee) => (
                          <option key={employee.userId} value={employee.userId}>{employee.label ?? employee.name}</option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                )}
              </BarField>
            ) : type === "expense" ? (
              <BarField label={`🤝 ${supplierPrepayment ? (vi ? "Đối tác" : "거래처") : (vi ? "Đối tác (không bắt buộc)" : "거래처 (선택)")}`} required={supplierPrepayment} compact>
                {({ id }) => (
                  <PartnerSelect id={id} manual partners={data.partners} lang={lang} value={partnerId} onChange={value => { setReview(null); setPartnerId(value); }} />
                )}
              </BarField>
            ) : type === "income" ? (
              <BarField
                label={`🏷️ ${vi ? "Danh mục" : "카테고리"}`}
                required
                compact
              >
                {({ id }) => (
                  <select
                    id={id}
                    data-manual-field="income-category"
                    required
                    value={categoryId}
                    onChange={(event) => setCategoryId(event.target.value)}
                    style={keepingInputStyle}
                  >
                    <option value="">{vi ? "Chọn" : "선택"}</option>
                    {categories.map((row) => (
                      <option key={row.id} value={row.id}>
                        {row.name}
                      </option>
                    ))}
                  </select>
                )}
              </BarField>
            ) : type === "balance_adjustment" ? (
              <BarField label={`⚖️ ${vi ? "Loại điều chỉnh" : "조정유형"}`} required compact>
                {({ id }) => (
                  <select
                    id={id}
                    data-manual-field="adjustment-type"
                    required
                    value={adjustmentType}
                    onChange={(event) => {
                      setAdjustmentType(event.target.value as "general" | "investment");
                      setFromAccountId("");
                      setToAccountId("");
                    }}
                    style={keepingInputStyle}
                  >
                    <option value="general">{vi ? "Điều chỉnh số dư thông thường" : "일반 잔액조정"}</option>
                    <option value="investment" disabled={!investments?.configured}>{vi ? "Điều chỉnh vốn góp" : "투자금 조정"}</option>
                  </select>
                )}
              </BarField>
            ) : null}
          </div>
          {type === "expense" ? (
            <div className={styles.manualRow}>
              <BarField label={`🏷️ ${vi ? "Danh mục" : "카테고리"}`} required compact>
                {({ id }) => selectedPartner ? (
                  <input
                    id={id}
                    data-manual-field="expense-category"
                    readOnly
                    aria-readonly="true"
                    value={selectedPartner.manualExpenseCategoryName
                      ? manualExpenseCategoryLabel(selectedPartner.manualExpenseCategoryName, lang)
                      : (vi ? "Chưa liên kết danh mục" : "카테고리 연결 필요")}
                    className={styles.manualReadOnly}
                    style={keepingInputStyle}
                  />
                ) : (
                  <select id={id} data-manual-field="expense-category" required value={categoryId} onChange={(event) => void changeExpenseCategory(event.target.value)} style={keepingInputStyle}>
                    <option value="">{vi ? "Chọn" : "선택"}</option>
                    {categories.map((row) => <option key={row.id} value={row.id}>{manualExpenseCategoryLabel(row.name, lang)}</option>)}
                    {MANUAL_EXPENSE_SPECIAL_ACTIONS.map((action) => <option key={action.value} value={action.value}>{manualExpenseSpecialActionLabel(action, lang)}</option>)}
                  </select>
                )}
              </BarField>
              <AccountField
                lang={lang}
                label={`🏦 ${vi ? "Tài khoản chi" : "출금 계정"}`}
                fieldName="expense-account"
                value={fromAccountId}
                setValue={setFromAccountId}
                accounts={accounts}
              />
            </div>
          ) : type === "income" ? (
            <div className={`${styles.manualRow} ${styles.manualSingle}`}>
              <AccountField
                lang={lang}
                label={`🏦 ${vi ? "Tài khoản nhận" : "입금 계정"}`}
                fieldName="income-account"
                value={toAccountId}
                setValue={setToAccountId}
                accounts={accounts}
              />
            </div>
          ) : type === "transfer" ? (
            <div className={styles.manualRow}>
              <AccountField lang={lang} label={`🏦 ${vi ? "Tài khoản chi" : "출금 계정"}`} fieldName="transfer-from-account" value={fromAccountId} setValue={setFromAccountId} accounts={accounts}/>
              <AccountField lang={lang} label={`🏦 ${vi ? "Tài khoản nhận" : "입금 계정"}`} fieldName="transfer-to-account" value={toAccountId} setValue={setToAccountId} accounts={accounts}/>
            </div>
          ) : adjustmentType === "general" ? (
            <div className={styles.manualRow}>
              <BarField label={`↕️ ${vi ? "Tăng / giảm" : "증가/감소"}`} required compact>
                {({ id }) => (
                  <select
                    id={id}
                    data-manual-field="balance-direction"
                    required
                    value={balanceDirection}
                    onChange={(event) => {
                      setBalanceDirection(event.target.value as "increase" | "decrease");
                      setFromAccountId("");
                      setToAccountId("");
                    }}
                    style={keepingInputStyle}
                  >
                    <option value="increase">{vi ? "Tăng" : "증가"}</option>
                    <option value="decrease">{vi ? "Giảm" : "감소"}</option>
                  </select>
                )}
              </BarField>
              {outgoing ? <AccountField lang={lang} label={`🏦 ${vi ? "Tài khoản điều chỉnh" : "조정 계정"}`} fieldName="balance-account" value={fromAccountId} setValue={setFromAccountId} accounts={accounts}/> : null}
              {incoming ? <AccountField lang={lang} label={`🏦 ${vi ? "Tài khoản điều chỉnh" : "조정 계정"}`} fieldName="balance-account" value={toAccountId} setValue={setToAccountId} accounts={accounts}/> : null}
            </div>
          ) : (
            <>
              <div className={styles.manualRow}>
                <BarField label={`👤 ${vi ? "Nhà đầu tư" : "투자자"}`} required compact>
                  {({ id }) => (
                    <select id={id} data-manual-field="participant" required value={participantId} onChange={(event) => setParticipantId(event.target.value)} style={keepingInputStyle}>
                      <option value="">{vi ? "Chọn" : "선택"}</option>
                      {(investments?.participants ?? []).map((participant) => (
                        <option key={participant.participantId} value={participant.participantId}>{participant.participantName}</option>
                      ))}
                    </select>
                  )}
                </BarField>
                <BarField label={`↕️ ${vi ? "Giao dịch vốn" : "추가투자 / 투자금 회수"}`} required compact>
                  {({ id }) => (
                    <select
                      id={id}
                      data-manual-field="investment-action"
                      required
                      value={investmentAction}
                      onChange={(event) => {
                        setInvestmentAction(event.target.value as "contribution" | "recovery");
                        setFromAccountId("");
                        setToAccountId("");
                      }}
                      style={keepingInputStyle}
                    >
                      <option value="contribution">{vi ? "Góp thêm vốn" : "추가투자"}</option>
                      <option value="recovery">{vi ? "Thu hồi vốn" : "투자금 회수"}</option>
                    </select>
                  )}
                </BarField>
              </div>
              <div className={`${styles.manualRow} ${styles.manualSingle}`}>
                <AccountField
                  lang={lang}
                  label={`🏦 ${vi ? "Tài khoản vốn" : "자금 계정"}`}
                  fieldName="investment-account"
                  value={investmentAction === "contribution" ? toAccountId : fromAccountId}
                  setValue={investmentAction === "contribution" ? setToAccountId : setFromAccountId}
                  accounts={investmentAccounts}
                />
              </div>
            </>
          )}
          {prepaymentHint ? (
            <div className={styles.prepaymentBanner} data-testid="manual-prepayment-hint">
              <div className={styles.prepaymentBannerText}>
                <strong>{vi ? "Tiền hàng trả trước khi nhập kho nên ghi là trả trước" : "입고 전 매입대금은 선결제로 기록하세요"}</strong>
                <small>{vi ? "Tránh ghi trùng chi phí." : "일반 지출로 저장하면 비용이 중복될 수 있습니다"}</small>
              </div>
              <button type="button" className={styles.prepaymentBannerAction} onClick={() => setCategoryId(SUPPLIER_PREPAYMENT_MANUAL_ACTION)}>{vi ? "💸 Ghi là trả trước" : "💸 선결제로 기록"}</button>
            </div>
          ) : null}
          {supplierPrepayment ? (
            <p className={styles.manualNotice}>{vi
              ? "Tiền hàng trả trước khi nhập kho: chỉ trừ tiền một lần, chưa ghi chi phí. Khi hàng về, liên kết ở mục Khác · Chưa xác minh thanh toán mà không chi thêm."
              : "입고 전에 지급한 매입대금입니다. 출금은 1회만 기록되고 비용은 아직 인식하지 않습니다. 입고되면 🧾 기타 · 결제 미확인에서 추가 출금 없이 연결하세요."}</p>
          ) : null}
          {payrollAdvance ? (
            <p className={styles.manualNotice}>{vi
              ? "Ứng lương được trừ vào lương tháng này và không được tính thêm là chi phí nhân công."
              : "가불은 이번 달 급여에서 차감되며 인건비로 추가 인식되지 않습니다."}</p>
          ) : null}
          {type === "expense" && hasAutomaticMeal ? <p className={styles.manualNotice}>{vi
            ? "Ngày này đã có tiền ăn tự động. Hãy sửa số tiền và lý do trong giao dịch đó."
            : "자동식대가 있는 날입니다. 해당 거래에서 최종 금액과 수정 사유를 입력하세요."}</p> : null}
          {employeesError ? <p className={styles.error} role="alert">{employeesError}</p> : null}
          {type === "balance_adjustment" && adjustmentType === "investment" && !investments?.configured ? (
            <p className={styles.manualNotice}>{vi ? "Tháng đã chọn chưa được thiết lập nhà đầu tư." : "선택월 투자금 현황이 설정되지 않아 투자금 조정을 저장할 수 없습니다."}</p>
          ) : null}
          <div className={styles.manualRow}>
            <BarField label={`📅 ${vi ? "Ngày phát sinh" : "발생일"}`} required compact>
              {({ id }) => <input id={id} data-manual-field="date" required type="date" value={occurredDate} onChange={(event) => setOccurredDate(event.target.value)} style={keepingInputStyle}/>} 
            </BarField>
            <BarField label={`🕒 ${vi ? "Thời gian" : "시간"}`} required compact>
              {({ id }) => <input id={id} data-manual-field="time" required={!fixed} step={fixed ? 1 : 60} type="time" value={occurredTime} onChange={(event) => setOccurredTime(event.target.value)} style={keepingInputStyle}/>}
            </BarField>
          </div>
          {type === "balance_adjustment" ? (
            <div className={styles.manualFull}>
              <BarField
                label={`⚖️ ${vi ? "Lý do điều chỉnh" : "조정 사유"}`}
                required
                compact
              >
                {({ id }) => (
                  <input
                    id={id}
                    data-manual-field="reason"
                    required
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    style={keepingInputStyle}
                  />
                )}
              </BarField>
            </div>
          ) : null}
          <div className={styles.manualFull}>
            <BarField label={`📝 ${vi ? "Ghi chú" : "메모"}`} compact>
              {({ id }) => (
                <input
                  id={id}
                  data-manual-field="memo"
                  value={memo}
                  onChange={(event) => setMemo(event.target.value)}
                  style={keepingInputStyle}
                />
              )}
            </BarField>
          </div>
        </div>
        )}
        {lookAlike ? <SeparateAdvanceCheck ids={lookAlike.ids} checked={lookAlike.separate} disabled={saving} vi={vi} onChange={separate => setAdvanceLookAlike({ ...lookAlike, separate })} /> : null}
        {payrollAdvance || sheetAdvancePending ? <SheetPayrollAdvance vi={vi} disabled={saving} onActive={setSheetAdvanceActive} onBusy={setSaving}
          draft={payrollAdvance ? { userId: Number(employeeId) || null, employee: advanceEmployee?.label ?? advanceEmployee?.name ?? "",
            amount: parseLedgerAmount(amount), accountId: Number(fromAccountId) || null, date: occurredDate, time: occurredTime, memo } : null}
          onRecorded={record => onSaved(`👥 ${vi ? "Bút toán" : "전표"} #${record.transactionId} · ${vi ? "Điều chỉnh lương" : "급여조정"} #${record.payrollAdjustmentId}`)} /> : null}
        {(fixedEligible || pending) ? <section className={styles.manualFull}>
          {!pending ? <BarField label={vi ? "Mã nguồn đối chiếu (tùy chọn)" : "검산 고정 sourceKey (선택)"} compact>
            {({ id }) => <input id={id} data-manual-field="source-key" maxLength={240} value={sourceKey}
              disabled={saving} style={keepingInputStyle} onChange={event => {
                if (!sourceKey.trim() && event.target.value.trim()) setOccurredTime("");
                if (sourceKey.trim() && !event.target.value.trim()) setOccurredTime(localTime().slice(11, 16));
                setSourceKey(event.target.value);
              }} />}
          </BarField> : null}
          {fixed && !pending ? <p className={styles.manualNotice}>{type === "balance_adjustment"
            ? "pos-balance:YYYY-MM-DD:<store-cash-id>:daily-close"
            : "sheet-entry:<file>:<tab>:YYYY-MM-DD:<stable-id>"}
            {type === "income" ? <><br />{vi ? "Chỉ ghi khoản thu riêng chưa có trong doanh thu POS. Danh mục phải là 영업수입, tháng ghi nhận theo ngày kinh doanh."
              : "POS에 없는 별도 수납만 등록하세요. 분류는 영업수입, 귀속월은 영업일의 달이어야 합니다."}</> : null}
            {type === "transfer" ? <><br />{vi ? "Ghi việc chuyển tiền đã thực hiện giữa hai tài khoản thật. Không chuyển tiền và không ảnh hưởng lãi lỗ."
              : "이미 이루어진 실자금 계좌 간 이체를 기록합니다. 실제 송금은 하지 않으며 손익에 영향이 없습니다."}</> : null}
            <br />{vi ? "Dùng mã gốc cố định. Giữ nguyên mã khi dòng di chuyển hoặc số tiền thay đổi. Nếu không rõ giờ, để trống để ghi lúc 12:00:00."
              : "원천의 고정 식별자를 사용하세요. 행이 이동하거나 금액이 바뀌어도 같은 키를 유지하세요. 시각이 미상이면 비워 두면 12:00:00으로 기록됩니다."}
            <br />{vi ? "Khi đổi tab hoặc phiên đối soát, hãy kiểm tra ghi chú đối soát riêng. Giao dịch chưa rõ kết quả chỉ được tra cứu."
              : "다른 탭·회차에서는 기존 비공개 체크포인트를 확인하세요. 미확정 거래는 결과만 조회하세요."}</p> : null}
          {displayedRequest ? <div className={styles.manualNotice} data-manual-review>
            {renderFixedManualReview(displayedRequest, data, vi)}
          </div> : null}
          {pending && !statusMessage ? <p role="status" className={styles.manualNotice}>{vi
            ? "Yêu cầu đang được giữ để đối chiếu. Hãy tra cứu trước khi tiếp tục."
            : "원래 요청을 보존했습니다. 기표 결과를 조회하세요."}</p> : null}
          <button type="button" disabled={saving || !(pending || sourceKey.trim())} onClick={() => void checkManualStatus()} style={ui.button}>
            {vi ? "Tra cứu kết quả ghi sổ" : "기표 결과 조회"}
          </button>
          {pending ? <button type="button" disabled={saving} style={ui.button} onClick={() => {
            try {
              parkLedgerDraft(ledgerDraftSession("manual"), pending.sourceKey, pending);
              setPending(null); setReview(null); setSourceKey(""); setOccurredTime(localTime().slice(11, 16));
              setAmount(""); setMemo(""); setReason(""); setStatus(null); setStatusMessage(""); setError("");
            } catch { setError("LEDGER_STATUS_PENDING"); }
          }}>{vi ? "Giữ yêu cầu và nhập giao dịch khác" : "이 요청을 보류하고 다른 거래 입력"}</button> : null}
          {statusMessage ? <p role="status" className={styles.manualNotice}>{statusMessage}</p> : null}
          {status?.transaction ? <div className={styles.manualNotice} data-manual-status>
            <p>#{status.transaction.id} · {status.transaction.status} · {status.transaction.source_key}</p>
            {renderFixedManualReview({
              ...status.transaction, sourceKey: status.transaction.source_key, occurredAt: status.transaction.occurred_at,
              businessDate: status.transaction.business_date, recognitionMonth: status.transaction.recognition_month,
              amount: Number(status.transaction.amount), categoryId: status.transaction.category_id, partyId: status.transaction.party_id,
              businessPartnerId: null, fromAccountId: status.transaction.movements.find(row => Number(row.amount) < 0)?.fund_account_id ?? null,
              toAccountId: status.transaction.movements.find(row => Number(row.amount) > 0)?.fund_account_id ?? null,
              memo: status.transaction.memo ?? "", reason: status.audit?.reason ?? "",
            }, data, vi)}
            <p>{status.transaction.movements.map(row => `#${row.id} / ${row.fund_account_id} / ${row.amount}`).join(" · ")}</p>
            <p>{vi ? "Kiểm toán" : "감사"} {status.audit ? `#${status.audit.id} · #${status.audit.actor_user_id} · ${status.audit.created_at}` : "—"}</p>
            <p>{vi ? "Tháng đã chốt" : "마감월"} {status.closedMonths?.join(", ") || "—"}
              {status.hasCorrection ? (vi ? " · Có bút toán điều chỉnh" : " · 연결 정정 있음") : ""}</p>
          </div> : null}
        </section> : null}
        {error ? (
          <p className={styles.error} role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </BarSheet>
  );
}
function entryDisplayEmoji(entry: LedgerEntry, partnersByParty: ReadonlyMap<number, Partner>) {
  if (entry.userAdjustment) return entryCategoryEmoji(entry);
  if (entry.systemDisplay?.kind === "reserve") return entryCategoryEmoji(entry);
  if (entry.systemDisplay?.kind === "investment") return entryCategoryEmoji(entry);
  if (entry.systemDisplay?.kind === "pos") return entryCategoryEmoji(entry);
  if (entry.systemDisplay?.kind === "cardSettlementDeposit" || entry.systemDisplay?.kind === "cardSettlementDifference" || entry.systemDisplay?.kind === "cardFeeMonthClose") return entryCategoryEmoji(entry);
  if (entry.employeeCost) return EMPLOYEE_COST_EMOJI;
  if (entry.partyId != null) {
    const partner = partnersByParty.get(entry.partyId);
    if (partner) return chooseLedgerEntryEmoji(partner.emoji, entryCategoryEmoji(entry));
  }
  return entryCategoryEmoji(entry);
}

function entryMeta(entry: LedgerEntry, lang: "ko" | "vi" = "ko") {
  if (entry.reclassifiedSalesAmount) {
    return `${lang === "vi" ? "Doanh thu phân loại lại" : "재분류 판매매출"} ${money(entry.reclassifiedSalesAmount)}`;
  }
  const settlement = entry.settlementStatus === "partial"
    ? `${lang === "vi" ? "Còn nợ" : "일부 미지급"} ${money(entry.remainingAmount ?? 0)}` : "";
  if (entry.systemDisplay?.kind === "pos") {
    return lang === "vi"
      ? `${entry.systemDisplay.receiptCount.toLocaleString("vi-VN")} hóa đơn`
      : `${entry.systemDisplay.receiptCount.toLocaleString("ko-KR")}건`;
  }
  if (entry.systemDisplay?.kind === "meal") return "";
  // The [조정] badge and account already identify it; no repeated 수동 / 수동 입력.
  if (entry.userAdjustment === "balance") return "";
  if (entry.systemDisplay?.kind === "reserve") return reserveEntryTypeLabel(entry.systemDisplay.entryType, lang);
  if (entry.systemDisplay?.kind === "inventory") {
    const items = lang === "vi"
      ? `${entry.systemDisplay.itemCount.toLocaleString("vi-VN")} mặt hàng`
      : `${entry.systemDisplay.itemCount.toLocaleString("ko-KR")}품목`;
    return [items, settlement].filter(Boolean).join(" · ");
  }
  // P&L only: this month's share of an amount already paid in advance.
  if (entry.prepaidAllocation) return lang === "vi" ? "Tính vào lãi lỗ tháng · Thực trả 0₫" : "월 손익 반영 · 실제 지급 0₫";
  if (entry.systemDisplay?.kind === "rent") return lang === "vi" ? "Tiền thuê" : "임대료";
  if (entry.prepaidPayment) return lang === "vi" ? "Thanh toán trả trước · chi phí phân bổ hằng tháng" : "선납 지급 · 손익은 월별 배분";
  if (entry.systemDisplay?.kind === "payablePayment" && entry.systemDisplay.listedPayablesAmount) {
    // The row shows only the prior-month part; this month's part is on its purchase rows.
    return lang === "vi"
      ? `Tổng thanh toán ${money(entry.systemDisplay.actualPaidAmount ?? entry.amount)} · ${money(entry.systemDisplay.listedPayablesAmount)} thuộc phiếu nhập tháng này`
      : `총 지급 ${money(entry.systemDisplay.actualPaidAmount ?? entry.amount)} · 당월 매입분 ${money(entry.systemDisplay.listedPayablesAmount)} 제외`;
  }
  const vi = lang === "vi",
    subtitle = entry.subtitle.replace(/\s*·\s*확인 필요/g, "");
  return [
    subtitle === entry.categoryName || subtitle === "수동 입력" && entry.origin === "manual" ? "" : subtitle,
    settlement,
    entry.origin === "manual" ? (vi ? "Thủ công" : "수동") : null,
  ]
    .filter(Boolean)
    .join(" · ");
}
function compactEntryListTitle(title: string) {
  const firstLine = title.split(/\r?\n/, 1)[0].trim();
  return firstLine.length > 72 ? `${firstLine.slice(0, 72).trimEnd()}…` : firstLine;
}

function entryDisplayTitle(entry: LedgerEntry, lang: "ko" | "vi") {
  const display = entry.systemDisplay;
  if (display?.kind === "pos") {
    const labels = lang === "vi"
      ? { cash: "POS tiền mặt", transfer: "POS chuyển khoản", card: "POS thẻ", other: "POS khác" }
      : { cash: "POS 현금매출", transfer: "POS 계좌이체 매출", card: "POS 카드매출", other: "POS 기타매출" };
    return labels[display.paymentBucket];
  }
  if (display?.kind === "meal") {
    if (display.employeeCount <= 0) return lang === "vi" ? "Suất ăn nhân viên" : "직원 식대";
    return lang === "vi"
      ? `Suất ăn nhân viên · ${display.employeeCount.toLocaleString("vi-VN")} người`
      : `직원 식대 · ${display.employeeCount.toLocaleString("ko-KR")}명`;
  }
  if (display?.kind === "inventory" && display.partyMissing && !entry.title.trim()) {
    return lang === "vi" ? "Chưa chỉ định nhà cung cấp" : "거래처 미지정";
  }
  if (display?.kind === "rent") return lang === "vi" ? "Tiền thuê mặt bằng" : "매장 임대료";
  if (display?.kind === "payablePayment") {
    if (entry.title.trim()) return entry.title;
    const fallback = lang === "vi" ? "Công nợ" : "미지급금";
    const party = display.partyName || fallback;
    if (display.prepaid) return lang === "vi" ? `${party} trả trước` : `${party} 선지급`;
    return lang === "vi" ? `Thanh toán ${party}` : `${party} 지급`;
  }
  if (display?.kind === "cardSettlementDeposit") return lang === "vi" ? "Tiền thẻ thực nhận" : "카드 실제 입금";
  if (display?.kind === "cardSettlementDifference") return lang === "vi" ? "Chênh lệch đối soát thẻ cũ" : "기존 카드 정산차액";
  if (display?.kind === "cardFeeMonthClose") return lang === "vi" ? "Phí thẻ" : "카드 수수료";
  // The reserve's own name; never inferred from a linked recurring plan.
  if (display?.kind === "reserve") return display.reserveName;
  if (entry.paymentDifference) {
    const party = entry.paymentDifference.partyName || (lang === "vi" ? "Công nợ" : "미지급금");
    return lang === "vi" ? `Chênh lệch thanh toán ${party}` : `${party} 지급차액`;
  }
  return balanceAdjustmentListTitle(entry, lang) ?? entry.title;
}
function reserveLabel(
  reserve: Account["reserves"][number],
  lang: "ko" | "vi",
) {
  if (reserve.linkedRecurringSourceKeyPrefix === "rent") {
    return lang === "vi" ? "Quỹ dự phòng tiền thuê" : "임대료 준비금";
  }
  return reserve.name;
}
function partnerTypeLabel(partnerType: string | null, lang: "ko" | "vi") {
  const labels = lang === "vi"
    ? { alcohol: "Rượu", food: "Thực phẩm", beverage: "Đồ uống", other: "Khác" }
    : { alcohol: "주류", food: "식자재", beverage: "음료", other: "기타" };
  return labels[partnerType as keyof typeof labels] ?? labels.other;
}
function isPayableAccount(accountName: string | null) {
  return accountName === "미지급";
}
function accountBadgeLabel(accountName: string | null, lang: "ko" | "vi", entry?: LedgerEntry) {
  if (entry?.systemDisplay?.kind === "cardSettlementDeposit") return lang === "vi" ? "Đối soát thẻ" : "카드정산";
  if (entry?.systemDisplay?.kind === "accountTransfer") return accountTransferBadgeLabel(entry.systemDisplay, lang);
  // No account pays a prepaid allocation; never read it as 미지정 or 미지급.
  if (entry?.prepaidAllocation) return lang === "vi" ? "Đã trả trước" : "선납";
  if (entry?.systemDisplay?.kind === "pos" && entry.systemDisplay.paymentBucket === "card") {
    return lang === "vi" ? "Thẻ" : "카드";
  }
  if (!accountName) return lang === "vi" ? "Chưa rõ" : "미지정";
  return shortLedgerAccountName(accountName, lang);
}
function investmentEntryTypeLabel(entryType: InvestmentEntryType, amount: number, lang: "ko" | "vi") {
  if (entryType === "opening") return lang === "vi" ? "Vốn góp ban đầu" : "기초 등록";
  if (entryType === "contribution") return lang === "vi" ? "Góp vốn thêm" : "추가투자";
  if (amount < 0) return lang === "vi" ? "Thu hồi vốn góp" : "투자금 회수";
  return lang === "vi" ? "Điều chỉnh vốn góp" : "투자금 조정";
}
// Compact status indicators for the daily list only.
function EntryListFlags({ entry, lang }: { entry: LedgerEntry; lang: "ko" | "vi" }) {
  const vi = lang === "vi";
  const statusLabel = [
    entry.status === "pending" ? (vi ? "C\u1ea7n x\u00e1c nh\u1eadn" : "\ud655\uc778 \ud544\uc694") : "",
    entry.requiresCorrection ? (vi ? "C\u1ea7n \u0111i\u1ec1u ch\u1ec9nh" : "\uc815\uc815 \ud544\uc694") : "",
  ].filter(Boolean).join(" \u00b7 ");
  const advanceCancelled = entry.ledgerPayrollAdvance?.cancelled ?? false;
  if (!statusLabel && !advanceCancelled) return null;
  return (
    <span className={styles.entryFlags}>
      {statusLabel ? <span className={styles.entryAlert} role="img" title={statusLabel} aria-label={statusLabel}>{"\u2757"}</span> : null}
      {advanceCancelled ? <span className={styles.cancelledBadge}>{vi ? "\u0110\u00e3 h\u1ee7y \u1ee9ng l\u01b0\u01a1ng" : "\uac00\ubd88 \ucde8\uc18c\ub428"}</span> : null}
    </span>
  );
}

// Daily date header: a lone ❗ beside the date when any entry needs review.
function ReviewAlert({ count, lang }: { count: number; lang: "ko" | "vi" }) {
  if (count <= 0) return null;
  const label = lang === "vi" ? `Cần xác nhận ${count}` : `확인 필요 ${count}건`;
  return <span className={styles.dateReviewAlert} role="img" title={label} aria-label={label}>{"❗"}</span>;
}

// 지난 내역 header: count of entries needing review; nothing when there are none.
function ReviewCountBadge({ count, lang }: { count: number; lang: "ko" | "vi" }) {
  if (count <= 0) return null;
  return (
    <span className={`${styles.pendingBadge} ${styles.dateReviewBadge}`}>
      {lang === "vi" ? `Cần xác nhận ${count}` : `확인 필요 ${count}건`}
    </span>
  );
}

// Text status flags for the detail summary.
function EntryFlags({ entry, lang }: { entry: LedgerEntry; lang: "ko" | "vi" }) {
  const vi = lang === "vi";
  const advanceCancelled = entry.ledgerPayrollAdvance?.cancelled ?? false;
  if (entry.status !== "pending" && !entry.requiresCorrection && !advanceCancelled) return null;
  return (
    <span className={styles.entryFlags}>
      {entry.status === "pending" ? <span className={styles.pendingBadge}>{vi ? "Cần xác nhận" : "확인 필요"}</span> : null}
      {entry.requiresCorrection ? <span className={styles.correctionBadge}>{vi ? "Cần điều chỉnh" : "정정 필요"}</span> : null}
      {advanceCancelled ? <span className={styles.cancelledBadge}>{vi ? "Đã hủy ứng lương" : "가불 취소됨"}</span> : null}
    </span>
  );
}

// Purchase detail, collapsed: 원입고 정산 (incl. 비현금 소액조정), the
// receipt's processing history, audit rows and raw JSON. Kept in full, only
// moved out of the first screen.
function InventoryAdvancedDetails({ entry, issues, lang }: { entry: LedgerEntry; issues: readonly InventoryProjectionIssue[]; lang: "ko" | "vi" }) {
  const vi = lang === "vi";
  const settled = entry.items.filter(item => item.purchaseSettlement);
  const matched = inventoryEntryIssues(entry, issues);
  return (
    <details className={styles.advancedDetails} data-testid="inventory-advanced-details">
      <summary>{vi ? "Chi tiết nâng cao · quyết toán, kiểm toán" : "고급 상세 · 정산·감사 기록"}</summary>
      <div className={styles.advancedBody}>
        {settled.map(item => (
          <div key={item.transactionId ?? item.candidateId}>
            <p className={styles.advancedItemName}>📦 {vi ? item.nameVi || item.name : item.name}</p>
            <PurchaseSettlementDetails settlement={item.purchaseSettlement!} vi={vi} />
          </div>
        ))}
        {matched.map(issue => <InventoryPurchaseCaseDetails key={issue.inventoryLogId} issue={issue} vi={vi} />)}
        {entry.status === "confirmed" && entry.origin === "auto" ? (
          <p className={styles.policyNote}>
            {vi
              ? "Ảnh chụp dữ liệu nguồn được giữ nguyên. Thay đổi trong tháng đã khóa được xử lý theo chính sách điều chỉnh sổ hiện hành."
              : "원본 snapshot은 보존됩니다. 마감된 월의 변경은 기존 장부 정정 정책으로 처리됩니다."}
          </p>
        ) : null}
        {!settled.length && !matched.length && !(entry.status === "confirmed" && entry.origin === "auto")
          ? <p className={styles.policyNote}>{vi ? "Không có thêm chi tiết." : "추가 상세가 없습니다."}</p> : null}
      </div>
    </details>
  );
}

// Purchase item detail, collapsed: paid-receipt billed-amount corrections folded into the
// item's final amount (수정 전 → 수정 후, 차액, 사유, 정정 전표 #).
function BilledCorrectionHistory({ correction, vi }: { correction: NonNullable<LedgerEntryItem["billedCorrection"]>; vi: boolean }) {
  return (
    <details className={styles.advancedDetails} data-testid="billed-correction-history">
      <summary>{vi ? `Lịch sử sửa số tiền thực tính · ${correction.corrections.length} lần` : `실청구금액 수정 이력 · ${correction.corrections.length}건`}</summary>
      <div className={styles.advancedBody}>
        <p>{vi ? "Số tiền thực tính cuối cùng" : "최종 실청구금액"} <b>{money(correction.finalAmount)}</b>
          {` · ${vi ? "Ban đầu" : "최초"} ${money(correction.originalAmount)} · ${vi ? "Chênh lệch" : "차액"} ${money(correction.difference)}`}</p>
        {correction.corrections.map(row => (
          <p key={row.transactionId} className={styles.paymentHistoryMeta} data-billed-correction-transaction-id={row.transactionId}>
            {`${formatDate(row.businessDate, vi ? "vi" : "ko")} · ${vi ? "Trước" : "수정 전"} ${row.previousAmount == null ? "—" : money(row.previousAmount)} → ${vi ? "Sau" : "수정 후"} ${row.billedAmount == null ? "—" : money(row.billedAmount)} · ${vi ? "Chênh lệch" : "차액"} ${money(row.difference)} · ${vi ? "Phiếu điều chỉnh" : "정정 전표"} #${row.transactionId}`}
            {row.reason ? <><br />{`${vi ? "Lý do" : "사유"}: ${row.reason}`}</> : null}
          </p>
        ))}
      </div>
    </details>
  );
}

// Purchase detail: each actual payment applied to this row — payment date,
// account, applied amount, split history and the 청구서 it settled together.
// The payment itself has no list row (see paymentSettledInPayables).
function PayablePaymentHistorySection({ entry, lang }: { entry: LedgerEntry; lang: "ko" | "vi" }) {
  const vi = lang === "vi", payments = entry.payablePayments ?? [];
  if (!payments.length) return null;
  return (
    <section className={styles.itemList} data-testid="payable-payment-history">
      <h3 className={styles.paymentHistoryTitle}>
        {vi ? `Lịch sử thanh toán · ${payments.length} lần` : `지급 내역 · ${payments.length}회`}
      </h3>
      {payments.map((payment) => (
        <article key={payment.transactionId} data-payment-transaction-id={payment.transactionId}>
          <div className={styles.itemLine}>
            <span className={styles.itemDescription}>
              <strong>💳 {formatDate(payment.businessDate, lang)} · {payment.accountName ? shortLedgerAccountName(payment.accountName, lang) : (vi ? "Chưa rõ tài khoản" : "계정 확인 필요")}</strong>
            </span>
            <b>{money(payment.amount)}</b>
          </div>
          <small className={styles.paymentHistoryMeta}>
            {`${vi ? "Thanh toán" : "지급"} #${payment.transactionId}`}
            {payment.paymentAmount !== payment.amount ? ` · ${vi ? "Tổng thanh toán" : "총 지급액"} ${money(payment.paymentAmount)}` : ""}
            {` · ${vi ? "Hóa đơn liên kết" : "연결 청구서"} ${payment.linkedTransactionIds.map((id) => `#${id}`).join(", ")}`}
          </small>
        </article>
      ))}
    </section>
  );
}

// Shared by the daily list and the detail summary. Display only; the
// accounting direction is untouched.
function EntryDisplayBadge({ entry, lang }: { entry: LedgerEntry; lang: "ko" | "vi" }) {
  const kind = entryDisplayBadgeKind(entry);
  return (
    <span className={`${styles.direction} ${styles[kind]}`} data-icon={entryDisplayBadgeEmoji(kind)}>
      {entryDisplayBadgeLabel(kind, lang)}
    </span>
  );
}
function formatDate(date: string, lang: "ko" | "vi" = "ko") {
  const [, month, day] = date.split("-").map(Number);
  return lang === "vi" ? `${day}/${month}` : `${month}월 ${day}일`;
}
function formatDateRange(startDate: string, endDate: string, lang: "ko" | "vi" = "ko") {
  const [, startMonth, startDay] = startDate.split("-").map(Number),
    [, endMonth, endDay] = endDate.split("-").map(Number);
  if (lang === "vi")
    return startMonth === endMonth
      ? `${startDay} ~ ${endDay}/${endMonth}`
      : `${startDay}/${startMonth} ~ ${endDay}/${endMonth}`;
  return startMonth === endMonth
    ? `${startMonth}월 ${startDay}일 ~ ${endDay}일`
    : `${startMonth}월 ${startDay}일 ~ ${endMonth}월 ${endDay}일`;
}
function localizedAccountName(account: Account, lang: "ko" | "vi") {
  if (lang === "ko")
    return accountShortName[account.code] ?? account.display_name;
  return (
    (
      {
        store_cash: "Tiền mặt",
        baba_corporate_bank: "Công ty",
        vuong_personal_custody: "Cá nhân Vương",
        cho_personal_custody: "Cá nhân Cho",
      } as Record<string, string>
    )[account.code] ?? account.display_name
  );
}

// Read-only: reserve history is informational and has no ledger transaction
// to edit, cancel or correct. Shows the clicked entry inside its own plan's
// 준비금 기록 (that reserve_plan_id only), newest first.
type ReservePlanHistory = { planId: number; name: string; fundAccountName: string | null; currentAmount: number; entries: ReserveHistoryEntry[] };
const logTime = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
// Read-only account log: the account's own confirmed movements for the month
// (business date, 03:00 day), + deposit / − withdrawal from this account's side.
// Date groups start collapsed. The corporate account adds a 준비금 tab in the
// same sheet; other accounts show the log only.
function FundAccountLogSheet({ lang, month, account, fundsView, entryByTransaction, partnersByParty, onOpenEntry, onClose }: {
  lang: "ko" | "vi";
  month: string;
  account: Account;
  fundsView: LedgerData["fundsView"];
  entryByTransaction: Map<number, LedgerEntry>;
  partnersByParty: ReadonlyMap<number, Partner>;
  onOpenEntry: (entry: LedgerEntry) => void;
  onClose: () => void;
}) {
  const vi = lang === "vi";
  const [rows, setRows] = useState<FundAccountLogRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [openDates, setOpenDates] = useState<Set<string>>(() => new Set());
  const showReserveTab = account.code === "baba_corporate_bank" || account.reserves.length > 0;
  const [tab, setTab] = useState<"log" | "reserve">("log");
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`/api/admin/ledger/fund-accounts/${account.id}/movements?month=${month}`, { cache: "no-store", signal: controller.signal });
        const body = await response.json();
        if (!response.ok || body?.month !== month || Number(body?.account?.id) !== account.id || !Array.isArray(body.rows)) throw new Error(body?.code ?? "FUND_ACCOUNT_LOG_FAILED");
        if (!controller.signal.aborted) setRows(body.rows as FundAccountLogRow[]);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    })();
    return () => controller.abort();
  }, [account.id, month, attempt]);
  const log = rows ? buildFundAccountLog(rows, account.openingBalance, account.balance) : null;
  const dates = log ? [...new Set(log.rows.map((row) => row.businessDate))] : [];
  const signed = (amount: number) => `${amount > 0 ? "+" : amount < 0 ? "−" : ""}${money(Math.abs(amount))}`;
  const toggleDate = (date: string) => setOpenDates((current) => {
    const next = new Set(current);
    if (next.has(date)) next.delete(date);
    else next.add(date);
    return next;
  });
  const monthLabel = vi ? `Tháng ${Number(month.slice(5, 7))}` : `${Number(month.slice(5, 7))}월`;
  return (
    <BarSheet
      kind="full"
      compact
      topAligned
      comfortableTop
      title={`${accountEmoji(account.code, account.type)} ${localizedAccountName(account, lang)}`}
      titleAside={fundsView.mode === "closed_snapshot" ? `${monthLabel} · ${vi ? "Đã chốt" : "마감"}` : monthLabel}
      closeLabel={vi ? "Đóng" : "닫기"}
      onClose={onClose}
      footer={
        <div className={styles.detailFooter}>
          {/* Account sheet only: charcoal close button; shared button styles are untouched. */}
          <button type="button" onClick={onClose} style={{ ...secondaryButtonStyle, width: "100%", border: "1px solid #111827", background: "#111827", color: "#fff" }}>
            {vi ? "Đóng" : "닫기"}
          </button>
        </div>
      }
    >
      <div className={styles.accountLogSummary}>
        <span><small>{vi ? "Tiền vào" : "입금"}</small><b className={styles.balanceDeltaPositive}>{log ? signed(log.inflow) : "…"}</b></span>
        <span><small>{vi ? "Tiền ra" : "출금"}</small><b className={styles.balanceDeltaNegative}>{log ? signed(log.outflow) : "…"}</b></span>
        <span><small>{vi ? "Đầu tháng" : "월초 잔액"}</small><b>{money(account.openingBalance)}</b></span>
        <span><small>{vi ? "Số dư hiện tại" : "현재 잔액"}</small><b>{money(account.balance)}</b></span>
      </div>
      {showReserveTab ? (
        <div className={styles.accountLogTabs} role="tablist" aria-label={localizedAccountName(account, lang)}>
          <button type="button" role="tab" id="account-log-tab-log" aria-controls="account-log-panel" aria-selected={tab === "log"} className={tab === "log" ? styles.accountLogTabActive : undefined} onClick={() => setTab("log")}>
            {vi ? "Giao dịch" : "내역"}
          </button>
          <button type="button" role="tab" id="account-log-tab-reserve" aria-controls="account-log-panel" aria-selected={tab === "reserve"} className={tab === "reserve" ? styles.accountLogTabActive : undefined} onClick={() => setTab("reserve")}>
            🔒 {vi ? "Quỹ dự phòng" : "준비금"}
          </button>
        </div>
      ) : null}
      <div id="account-log-panel" role={showReserveTab ? "tabpanel" : undefined} aria-labelledby={showReserveTab ? (tab === "log" ? "account-log-tab-log" : "account-log-tab-reserve") : undefined}>
        {showReserveTab && tab === "reserve" ? (
          <AccountReservePanel lang={lang} account={account} fundsView={fundsView} />
        ) : log ? (
          <>
            {!log.balanceReliable ? (
              <p className={styles.policyNote}>
                {vi
                  ? "Số dư đầu tháng cộng giao dịch không khớp số dư hiện tại, nên không hiển thị số dư sau giao dịch."
                  : "월초 잔액과 거래 합계가 현재 잔액과 일치하지 않아 거래 후 잔액은 표시하지 않습니다."}
              </p>
            ) : null}
            {log.rows.length ? dates.map((date) => {
              const dayRows = log.rows.filter((row) => row.businessDate === date);
              const open = openDates.has(date);
              const panelId = `account-log-day-${date}`;
              // Day net change from this account's side: sum of its signed movements (display only).
              const dayNet = Math.round(dayRows.reduce((sum, row) => sum + row.amount, 0));
              return (
                <section className={styles.accountLogDay} key={date}>
                  <button type="button" className={styles.accountLogDayToggle} aria-expanded={open} aria-controls={panelId} onClick={() => toggleDate(date)}>
                    <span>{formatDate(date, lang)}</span>
                    <small>{vi ? `${dayRows.length} giao dịch` : `${dayRows.length}건`}</small>
                    <b className={dayNet > 0 ? styles.balanceDeltaPositive : dayNet < 0 ? styles.balanceDeltaNegative : styles.balanceDeltaZero}>{signed(dayNet)}</b>
                    <i aria-hidden>{open ? "⌃" : "⌄"}</i>
                  </button>
                  {open ? (
                    <div className={styles.accountLogDayRows} id={panelId}>
                      {dayRows.map((row) => {
                        const entry = entryByTransaction.get(row.transactionId);
                        const title = entry ? entryDisplayTitle(entry, lang) : fundAccountLogFallbackTitle(row, lang);
                        // Same emoji rule as the ledger list; unlisted rows only get a category-name match.
                        const emoji = entry ? entryDisplayEmoji(entry, partnersByParty) : categoryNameEmoji(row.categoryName);
                        const meta = [logTime.format(new Date(row.occurredAt)), fundAccountLogRoute(row, lang) ?? fundAccountLogTypeLabel(row.type, lang)].join(" · ");
                        const body = (
                          <>
                            <span className={styles.accountLogMain}>
                              <strong title={title}>{emoji ? <i className={styles.accountLogEmoji} aria-hidden>{emoji}</i> : null}{title}</strong>
                              <small>{meta}</small>
                            </span>
                            <span className={styles.accountLogRight}>
                              <b className={row.amount > 0 ? styles.balanceDeltaPositive : row.amount < 0 ? styles.balanceDeltaNegative : styles.balanceDeltaZero}>{signed(row.amount)}</b>
                              {row.balanceAfter != null ? <small>{money(row.balanceAfter)}</small> : null}
                            </span>
                          </>
                        );
                        return entry ? (
                          <button type="button" className={styles.accountLogRow} key={row.movementId} onClick={() => onOpenEntry(entry)}>{body}</button>
                        ) : (
                          <div className={styles.accountLogRow} key={row.movementId}>{body}</div>
                        );
                      })}
                    </div>
                  ) : null}
                </section>
              );
            }) : <p className={styles.policyNote}>{vi ? "Không có giao dịch trong tháng này." : "이번 달 입출금 내역이 없습니다."}</p>}
          </>
        ) : failed ? (
          <div className={styles.reserveLoadError}>
            <p className={styles.error} role="alert">
              {vi ? "Không thể tải lịch sử tài khoản. Vui lòng thử lại." : "계좌 내역을 불러오지 못했습니다. 다시 시도해주세요."}
            </p>
            <button type="button" onClick={() => { setFailed(false); setAttempt((value) => value + 1); }} style={{ ...secondaryButtonStyle, width: "100%" }}>
              {vi ? "Thử lại" : "다시 시도"}
            </button>
          </div>
        ) : (
          <InventoryLoadingCard lang={lang} inline minHeight={120} testId="fund-account-log-loading" label={vi ? "Đang tải lịch sử tài khoản…" : "계좌 내역을 불러오는 중…"} />
        )}
      </div>
    </BarSheet>
  );
}
// 준비금 tab of the account sheet, as of the selected month. Every amount comes
// from that month's account view (closed months: the close snapshot), never
// from the history API's latest figure. Amounts are actual reserved money, not
// plan targets. History is cut at the month's cutoff.
function AccountReservePanel({ lang, account, fundsView }: {
  lang: "ko" | "vi";
  account: Account;
  fundsView: LedgerData["fundsView"];
}) {
  const vi = lang === "vi";
  const copy = ledgerSettingsText[lang];
  const plans = account.reserves;
  const planKey = plans.map((reserve) => reserve.id).join(",");
  const [history, setHistory] = useState<{ key: string; byPlan: Map<number, ReserveHistoryEntry[]> } | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const ids = planKey ? planKey.split(",").map(Number) : [];
    void (async () => {
      try {
        const results = await Promise.all(ids.map(async (planId) => {
          const response = await fetch(`/api/admin/ledger/reserves/${planId}/history`, { cache: "no-store", signal: controller.signal });
          const body = await response.json();
          if (!response.ok || Number(body?.plan?.id) !== planId || !Array.isArray(body.entries)) throw new Error(body?.code ?? "RESERVE_HISTORY_FAILED");
          const entries = (body.entries as Array<ReserveHistoryEntry & { reserve_plan_id?: number }>)
            .filter((row) => row.reserve_plan_id == null || Number(row.reserve_plan_id) === planId);
          return [planId, entries] as const;
        }));
        if (!controller.signal.aborted) setHistory({ key: planKey, byPlan: new Map(results) });
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    })();
    return () => controller.abort();
  }, [planKey, attempt]);
  const loaded = history?.key === planKey ? history : null;
  return (
    <>
      <div className={styles.accountLogSummary}>
        <span><small>{vi ? "Tổng quỹ dự phòng" : "준비금 합계"}</small><b>{money(account.reserveTotal)}</b></span>
        <span className={styles.reserveAvailable}><small>{vi ? "Số dư khả dụng" : "사용 가능 잔액"}</small><b>{money(account.availableBalance)}</b></span>
      </div>
      <p className={styles.policyNote}>
        {vi ? "Số tiền là khoản đã thực trích lập, không phải mục tiêu." : "금액은 목표금액이 아니라 실제 적립된 금액입니다."}
      </p>
      {plans.map((reserve) => {
        const asOf = loaded ? reserveHistoryAsOf(loaded.byPlan.get(reserve.id) ?? [], fundsView) : null;
        return (
          <section className={styles.reservePlanSection} key={reserve.id}>
            <div className={styles.reserveCurrent}>
              <span>{reserveLabel(reserve, lang)}</span>
              <strong>{money(reserve.currentAmount)}</strong>
            </div>
            {asOf ? (
              <>
                {Math.abs(asOf.total - reserve.currentAmount) >= 0.5 ? (
                  <p className={styles.policyNote}>
                    {vi
                      ? "Tổng các ghi nhận khác số dư của tháng này (số liệu đã chốt). Số dư hiển thị theo số liệu của tháng."
                      : "기록 합계가 이 달 기준 금액(마감 스냅샷)과 다릅니다. 금액은 이 달 기준으로 표시합니다."}
                  </p>
                ) : null}
                {asOf.entries.length ? (
                  <ReserveEntryHistoryList entries={asOf.entries} lang={lang} title={copy.entryCount} />
                ) : <p className={styles.policyNote}>{copy.noHistory}</p>}
              </>
            ) : null}
          </section>
        );
      })}
      {!plans.length ? <p className={styles.policyNote}>{copy.noHistory}</p> : null}
      {plans.length && !loaded && failed ? (
        <div className={styles.reserveLoadError}>
          <p className={styles.error} role="alert">
            {vi ? "Không thể tải ghi nhận quỹ dự phòng. Vui lòng thử lại." : "준비금 기록을 불러오지 못했습니다. 다시 시도해주세요."}
          </p>
          <button type="button" onClick={() => { setFailed(false); setAttempt((value) => value + 1); }} style={{ ...secondaryButtonStyle, width: "100%" }}>
            {vi ? "Thử lại" : "다시 시도"}
          </button>
        </div>
      ) : plans.length && !loaded ? (
        <InventoryLoadingCard lang={lang} inline minHeight={120} testId="account-reserve-loading" label={vi ? "Đang tải ghi nhận quỹ dự phòng…" : "준비금 기록을 불러오는 중…"} />
      ) : null}
    </>
  );
}
function ReserveEntryDetailSheet({ lang, entry, onClose }: { lang: "ko" | "vi"; entry: LedgerEntry; onClose: () => void }) {
  const vi = lang === "vi";
  const copy = ledgerSettingsText[lang];
  const reserve = entry.systemDisplay?.kind === "reserve" ? entry.systemDisplay : null;
  const planId = reserve?.reservePlanId ?? null;
  const [history, setHistory] = useState<ReservePlanHistory | null>(null);
  // A failure is tied to one plan and attempt, so retrying shows the spinner again
  // and another plan never inherits this plan's error or data.
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const requestKey = `${planId}:${attempt}`;
  useEffect(() => {
    if (planId == null) return;
    const key = `${planId}:${attempt}`;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`/api/admin/ledger/reserves/${planId}/history`, { cache: "no-store", signal: controller.signal });
        const body = await response.json();
        if (!response.ok || Number(body?.plan?.id) !== planId || !Array.isArray(body.entries)) throw new Error(body?.code ?? "RESERVE_HISTORY_FAILED");
        if (controller.signal.aborted) return;
        setHistory({
          planId,
          name: String(body.plan.name ?? ""),
          fundAccountName: body.plan.fundAccountName ?? null,
          currentAmount: Number(body.currentAmount) || 0,
          entries: (body.entries as Array<ReserveHistoryEntry & { reserve_plan_id?: number }>)
            .filter((row) => row.reserve_plan_id == null || Number(row.reserve_plan_id) === planId),
        });
      } catch {
        if (!controller.signal.aborted) setFailedKey(key);
      }
    })();
    return () => controller.abort();
  }, [planId, attempt]);
  if (!reserve) return null;
  const loaded = history?.planId === planId ? history : null;
  const failed = !loaded && failedKey === requestKey;
  const planName = loaded?.name || reserve.reserveName;
  const accountName = loaded ? loaded.fundAccountName : entry.accountName;
  return (
    <BarSheet
      kind="full"
      compact
      topAligned
      comfortableTop
      title={vi ? "Chi tiết quỹ dự phòng" : "준비금 상세"}
      titleAside={formatDate(entry.businessDate, lang)}
      closeLabel={vi ? "Đóng" : "닫기"}
      onClose={onClose}
      footer={
        <div className={styles.detailFooter}>
          <button type="button" onClick={onClose} style={{ ...secondaryButtonStyle, width: "100%" }}>
            {vi ? "Đóng" : "닫기"}
          </button>
        </div>
      }
    >
      <div className={styles.reservePlanHeader}>
        <strong title={planName}>{planName}</strong>
        <span>🏦 {accountName ?? copy.accountNotSet}</span>
      </div>
      {loaded ? (
        <>
          <div className={styles.reserveCurrent}>
            <span>{copy.currentAmount}</span>
            <strong>{money(loaded.currentAmount)}</strong>
          </div>
          {loaded.entries.length ? (
            <ReserveEntryHistoryList entries={loaded.entries} lang={lang} title={copy.entryCount} selectedId={reserve.reserveEntryId} />
          ) : <p className={styles.policyNote}>{copy.noHistory}</p>}
        </>
      ) : failed ? (
        <div className={styles.reserveLoadError}>
          <p className={styles.error} role="alert">
            {vi ? "Không thể tải ghi nhận quỹ dự phòng. Vui lòng thử lại." : "준비금 기록을 불러오지 못했습니다. 다시 시도해주세요."}
          </p>
          <button type="button" onClick={() => setAttempt((value) => value + 1)} style={{ ...secondaryButtonStyle, width: "100%" }}>
            {vi ? "Thử lại" : "다시 시도"}
          </button>
        </div>
      ) : (
        <InventoryLoadingCard lang={lang} inline minHeight={120} testId="reserve-history-loading" label={vi ? "Đang tải ghi nhận quỹ dự phòng…" : "준비금 기록을 불러오는 중…"} />
      )}
    </BarSheet>
  );
}
