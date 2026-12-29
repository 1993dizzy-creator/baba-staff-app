"use client";

import { Suspense, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { fenceAdminWorkWrite } from "@/lib/auth/admin-work-history";
import { useRouter, useSearchParams } from "next/navigation";
import Container from "@/components/Container";
import PartnerSettingsPanel from "@/components/partners/PartnerSettingsPanel";
import { WorkBanner } from "@/components/work-banner/WorkBanner";
import { readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { getBusinessDate } from "@/lib/common/business-time";
import EmployeeName from "@/components/employee/EmployeeName";
import { sameNameLabels } from "@/lib/common/employee-display-name";
import { isAdmin } from "@/lib/supabase/auth";
import { useLanguage } from "@/lib/language-context";
import { LEDGER_SETTINGS_TABS, ledgerSettingsHref, ledgerSettingsTabText, parseLedgerSettingsTab, parsePartnerSettingsView, type LedgerSettingsTab } from "@/lib/partners/settings-view";
import { ownerCompositionStartMonth } from "@/lib/ledger/owner-settings-view";
import { shortLedgerAccountName } from "@/lib/ledger/entry-display-account";
import { reserveKindLabel } from "@/lib/ledger/reserve-text";
import { RESERVE_MANUAL_KINDS, restorableReleases, type ReserveManualKind } from "@/lib/ledger/reserve-entry-request";
import ReserveEntryHistoryList from "@/components/ledger/ReserveEntryHistoryList";
import { classifyReserveWork, reserveSchedulePanelId, type ReservePendingSchedule } from "@/lib/ledger/reserve-work";
import { ledgerSettingsText, reserveWorkText, type LedgerSettingsCopy } from "@/lib/ledger/settings-text";
import styles from "../ledger-settings.module.css";
import RentManagementPanel from "./RentManagementPanel";

type Account = { id: number; code: string; type: string; display_name: string; is_active: boolean; is_business_fund?: boolean };
type ReserveEntry = { id: number; entry_type: string; amount: number | string; occurred_at: string; memo: string | null; allocation_kind?: string | null; restores_entry_id?: number | null };
type ReserveFundAccount = { id: number; code: string; displayName: string };
type ReserveRecurring = { monthlyAmount: number; recurringDay: number; startMonth: string; endMonth: string | null; autoGenerate: boolean };
type ReserveSchedule = { id: number; scheduledMonth: string; scheduledDate: string; plannedAmount: number; status: string; skipReason: string | null; reserveEntryId: number | null; resolvedAt: string | null };
type Reserve = { id: number; name: string; target_amount: number; target_date: string | null; is_active: boolean; memo: string | null; fund_account_id: number | null; fundAccount: ReserveFundAccount | null; currentAmount: number; remainingAmount: number; entries: ReserveEntry[] | null; recurring: ReserveRecurring | null; pendingSchedule: ReserveSchedule | null; recentSchedules: ReserveSchedule[] | null; targetReached: boolean };
type EligibleAccount = { id: number; code: string; displayName: string; type: string };
type ReserveSnapshot = { plans: Array<Reserve & { pendingSchedules?: ReservePendingSchedule[] }>; eligibleAccounts: EligibleAccount[]; pendingSchedulesComplete?: boolean };
type ReserveRead = { status: "loading" | "ready" | "stale" | "uncertain" } | { status: "error"; code: string };
type User = { id: number; name?: string; full_name?: string; username?: string };
type Participant = { id: number; user_id: number; sort_order: number; effective_from: string };
type OwnerData = { users: User[]; participants: Participant[]; settings: { tracking_start_month?: string; opening_undistributed_profit?: number } | null; policy: { effective_month: string; revision: number; lines: Array<{ participant_id: number; settlement_rate: string }> } | null };
type LedgerData = { accounts: Account[] };
const currentMonth = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit" }).format(new Date()).slice(0, 7);
const money = (value: number) => `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 0 }).format(Math.round(value))} ₫`;
const monthLabel = (value: string) => value.slice(0, 7);
const formatNumericInput = (value: string) => {
  if (!value) return "";
  const [integer = "", fraction] = value.split(".");
  const grouped = integer ? new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(Number(integer)) : "";
  return fraction === undefined ? grouped : `${grouped}.${fraction}`;
};
const normalizeNumericInput = (value: string) => {
  const cleaned = value.replaceAll(",", "").replace(/[^\d.]/g, "");
  const [integer = "", ...fractions] = cleaned.split(".");
  return fractions.length ? `${integer}.${fractions.join("")}` : integer;
};
// Display labels only (ledger_fund_accounts rows are unchanged). Korean keeps the
// stored display_name unless an override exists; short names reuse the ledger's
// shortLedgerAccountName, keyed by the canonical ledger account name.
const ACCOUNT_UI: Record<string, { order: number; emoji: string; ledgerName: string; name: { ko?: string; vi: string } }> = {
  store_cash: { order: 0, emoji: "💵", ledgerName: "매장 현금", name: { vi: "Tiền mặt cửa hàng" } },
  baba_corporate_bank: { order: 1, emoji: "🏦", ledgerName: "BABA 법인계좌", name: { vi: "Tài khoản công ty BABA" } },
  vuong_personal_custody: { order: 2, emoji: "👤", ledgerName: "개인(Vương)", name: { ko: "개인(Vương)", vi: "Cá nhân (Vương)" } },
  cho_personal_custody: { order: 3, emoji: "👤", ledgerName: "개인(Cho)", name: { ko: "개인(Cho)", vi: "Cá nhân (Cho)" } },
};
// card_clearing stays a backend clearing account (is_business_fund=false); the
// settings list shows only the user-facing business fund accounts.
const isUserFundAccount = (account: Account) => account.is_business_fund === true && account.type !== "card_clearing";
const rateMicros = (percent: string) => Number(toRate(percent).replace(".", ""));
const toRate = (percent: string) => {
  const [whole = "0", fraction = ""] = percent.trim().split(".");
  const million = BigInt(1_000_000);
  const scaled = (BigInt(whole || "0") * million + BigInt((fraction + "000000").slice(0, 6))) / BigInt(100);
  return `${scaled / million}.${String(scaled % million).padStart(6, "0")}`;
};

export default function LedgerSettingsPage() {
  return <Suspense fallback={null}><LedgerSettingsContent /></Suspense>;
}

function LedgerSettingsContent() {
  const month = useMemo(currentMonth, []);
  const { lang } = useLanguage();
  const tabText = ledgerSettingsTabText[lang];
  const copy = ledgerSettingsText[lang];
  const router = useRouter();
  const searchParams = useSearchParams();
  // ?tab=basic|partners|reserves (&view=pending|active|inactive for 거래처) keeps deep links working.
  const activeTab = parseLedgerSettingsTab(searchParams.get("tab"));
  const partnerView = parsePartnerSettingsView(searchParams.get("view"));
  const [ledger, setLedger] = useState<LedgerData | null>(null);
  const [owners, setOwners] = useState<OwnerData | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const [fundAccountsOpen, setFundAccountsOpen] = useState(true);
  const [ownerSettlementOpen, setOwnerSettlementOpen] = useState(true);
  const [participantEditorOpen, setParticipantEditorOpen] = useState(false);
  const [policyEditorOpen, setPolicyEditorOpen] = useState(false);
  const [participantEffectiveMonth, setParticipantEffectiveMonth] = useState("");
  const [policyEffectiveMonth, setPolicyEffectiveMonth] = useState(month);
  const [selectedUsers, setSelectedUsers] = useState<string[]>([]);
  const [rates, setRates] = useState<Record<number, string>>({});

  // Each tab reads only its own data: 기본설정 = fund accounts + owner settlement,
  // 준비금 = reserves, 거래처 = PartnerSettingsPanel's single /api/admin/partners read.
  const loadBasic = useCallback(async () => {
    const responses = await Promise.all([
      // Lightweight reads: fund-account balances only, and owner settings only.
      fetch(`/api/admin/ledger?month=${month}&scope=accounts`, { cache: "no-store" }),
      fetch(`/api/admin/ledger/owners?throughMonth=${month}&mode=settings`, { cache: "no-store" }),
    ]);
    const bodies = await Promise.all(responses.map(response => response.json()));
    const failed = responses.findIndex(response => !response.ok);
    if (failed >= 0) throw new Error(bodies[failed]?.code ?? "LOAD_FAILED");
    setLedger({ accounts: bodies[0].accounts }); setOwners(bodies[1]);
    setSelectedUsers((bodies[1].participants as Participant[]).map(row => String(row.user_id)));
    setRates(Object.fromEntries((bodies[1].policy?.lines ?? []).map((line: { participant_id: number; settlement_rate: string }) => [line.participant_id, String(Number(line.settlement_rate) * 100)])));
  }, [month]);
  // Localized errors use the current language without refetching data on locale changes.
  const onLoadError = useEffectEvent((cause: unknown) => setError(copy.loadFailed((cause as Error).message)));
  useEffect(() => {
    if (activeTab !== "basic") return;
    void loadBasic().catch(cause => onLoadError(cause));
  }, [activeTab, loadBasic]);

  function selectTab(tab: LedgerSettingsTab) {
    setMessage(""); setError("");
    router.replace(ledgerSettingsHref(tab, tab === "partners" ? partnerView : undefined), { scroll: false });
  }

  async function mutate(url: string, body: Record<string, unknown>, method = "POST") {
    setWorking(true); setError(""); setMessage("");
    try { const response = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }); const result = await response.json(); if (!response.ok) throw new Error(result.code); setMessage(copy.saved); await loadBasic(); return true; }
    catch (cause) { setError(copy.saveFailed((cause as Error).message)); return false; }
    finally { setWorking(false); }
  }

  const userFundAccounts = (ledger?.accounts ?? []).filter(isUserFundAccount);
  const activeAccountCount = userFundAccounts.filter(row => row.is_active).length;
  const inactiveAccountCount = userFundAccounts.length - activeAccountCount;
  const displayedAccounts = [...userFundAccounts].sort((left, right) => (ACCOUNT_UI[left.code]?.order ?? 999) - (ACCOUNT_UI[right.code]?.order ?? 999));
  const ownerLabels = sameNameLabels((owners?.users ?? []).map(user => ({ ...user, name: user.name ?? null })));
  const ownerUserName = (userId: number) => {
    const user = owners?.users.find(item => item.id === userId);
    return ownerLabels.get(userId) ?? user?.name ?? user?.full_name ?? user?.username ?? copy.userFallback(userId);
  };
  const ownerRateTotal = owners?.participants.reduce((total, participant) => total + (Number(rates[participant.id]) || 0), 0) ?? 0;
  // Same conversion the save sends; the server requires the rates to sum to exactly 1.000000.
  const ownerRateTotalValid = (owners?.participants.length ?? 0) > 0 && owners!.participants.reduce((total, participant) => total + rateMicros(rates[participant.id] ?? "0"), 0) === 1_000_000;
  const percentFormat = new Intl.NumberFormat(copy.dateLocale, { maximumFractionDigits: 4 });
  const policySummary = owners?.policy?.lines.length
    ? owners.policy.lines.map(line => { const participant = owners.participants.find(row => row.id === line.participant_id); return `${participant ? ownerUserName(participant.user_id) : copy.userFallback(line.participant_id)} ${percentFormat.format(Number(line.settlement_rate) * 100)}%`; }).join(" · ")
    : null;
  const participantEditorVisible = participantEditorOpen || owners?.participants.length === 0;
  const compositionStartMonth = ownerCompositionStartMonth(owners?.participants ?? []);
  const participantForm = <div className={styles.settingEditor}>
    <label className={styles.editorField}><span>{owners?.participants.length ? copy.participantChangeMonth : copy.participantStartMonth}</span><input className={styles.input} type="month" value={participantEffectiveMonth} onChange={event => setParticipantEffectiveMonth(event.target.value)} /></label>
    {!owners?.participants.length ? <p className={styles.mutedHelp}>{copy.participantStartHelp}</p> : null}
    <div className={styles.editorLabelRow}><span>{copy.selectInvestors}</span><small>{copy.selectedOfThree(selectedUsers.length)}</small></div>
    <div className={styles.ownerChoiceGrid}>{owners?.users.map(user => { const selected = selectedUsers.includes(String(user.id)); return <label className={`${styles.ownerChip} ${selected ? styles.ownerChipActive : ""}`} key={user.id}><input className={styles.visuallyHidden} type="checkbox" checked={selected} onChange={event => setSelectedUsers(event.target.checked ? [...selectedUsers, String(user.id)] : selectedUsers.filter(id => id !== String(user.id)))} /><span aria-hidden>{selected ? "✓" : ""}</span><span><EmployeeName name={ownerUserName(user.id)} marked={ownerLabels.has(user.id)} /></span></label>; })}</div>
    <button className={`${styles.primary} ${styles.ownerAction}`} disabled={working || selectedUsers.length !== 3 || !participantEffectiveMonth} onClick={() => void mutate("/api/admin/ledger/owners", { action: "participants", effectiveMonth: `${participantEffectiveMonth}-01`, rows: selectedUsers.map((userId, index) => ({ userId: Number(userId), isEligible: true, sortOrder: index + 1 })) })}>{copy.saveParticipants}</button>
  </div>;
  return <Container noPaddingTop><main className={styles.page}>
    <div className={styles.tabs} role="tablist" aria-label={tabText.tabsLabel}>
      {LEDGER_SETTINGS_TABS.map(value => <button key={value} type="button" role="tab" aria-selected={activeTab === value} className={activeTab === value ? styles.activeTab : styles.tab} onClick={() => selectTab(value)}>{tabText[value]}</button>)}
    </div>
    {message ? <p role="status" className={styles.notice}>{message}</p> : null}{error ? <p role="alert" className={styles.error}>{error}</p> : null}

    {activeTab === "basic" ? <section className={styles.sectionStack} role="tabpanel">
      <section className={`${styles.card} ${styles.accordionCard}`}>
        <button type="button" className={styles.accordionHeader} aria-expanded={fundAccountsOpen} aria-controls="settings-fund-accounts" onClick={() => setFundAccountsOpen(value => !value)}><h2>🏦 {tabText.fundAccounts}</h2><span className={styles.countBadge}>{ledger ? tabText.accountCount(activeAccountCount) : "…"}</span><span className={styles.accordionChevron} aria-hidden>{fundAccountsOpen ? "⌃" : "›"}</span></button>
        {fundAccountsOpen ? <div id="settings-fund-accounts" className={styles.accordionBody}>{inactiveAccountCount > 0 ? <p className={styles.sectionDescription}>{copy.activeInactive(activeAccountCount, inactiveAccountCount)}</p> : null}<div className={`${styles.accountGrid} ${styles.accountGridTwo}`}>{displayedAccounts.map(row => { const accountUi = ACCOUNT_UI[row.code]; return <div className={styles.accountCard} key={row.id}><div><strong><span aria-hidden>{accountUi?.emoji ?? "💰"}</span>{accountUi?.name[lang] ?? row.display_name}</strong><span>{shortLedgerAccountName(accountUi?.ledgerName ?? row.display_name, lang)}</span></div>{!row.is_active ? <span className={styles.statusInactive}>{copy.accountInactive}</span> : null}</div>; })}</div></div> : null}
      </section>
      <section className={`${styles.card} ${styles.accordionCard} ${styles.ownerCard}`}>
        <button type="button" className={styles.accordionHeader} aria-expanded={ownerSettlementOpen} aria-controls="settings-owner-settlement" onClick={() => setOwnerSettlementOpen(value => !value)}><h2>🤝 {tabText.ownerSettlement}</h2><span className={styles.countBadge}>{owners ? tabText.participantCount(owners.participants.length) : "…"}</span><span className={styles.accordionChevron} aria-hidden>{ownerSettlementOpen ? "⌃" : "›"}</span></button>
        {ownerSettlementOpen && owners ? <div id="settings-owner-settlement" className={styles.accordionBody}>
          <div className={styles.ownerSummary}>
            <div><span>🗓️ {copy.compositionStart}</span><strong>{compositionStartMonth ?? copy.notSet}</strong></div>
            <div><span>👥 {copy.investors}</span><strong>{copy.peopleCount(owners.participants.length)}</strong></div>
            <div><span>↩️ {copy.recoveryBasis}</span><strong>{copy.recoveryBasisValue}</strong></div>
            <div><span>⚖️ {copy.profitShareRate}</span><strong>{owners.policy ? copy.configured : copy.notSet}</strong></div>
          </div>
          <div className={styles.settingRows}>
            <div className={styles.settingRow}>
              <div className={styles.settingRowMain}><span className={styles.settingRowTitle}>{copy.investorComposition}</span><strong>{owners.participants.length ? owners.participants.map(row => ownerUserName(row.user_id)).join(" · ") : copy.notSet}</strong>{compositionStartMonth ? <small>{copy.appliedFrom(compositionStartMonth)}</small> : null}</div>
              {owners.participants.length ? <button type="button" className={styles.settingRowAction} aria-expanded={participantEditorOpen} aria-controls="owner-participant-editor" onClick={() => setParticipantEditorOpen(value => !value)}>{participantEditorOpen ? copy.close : copy.change}</button> : null}
            </div>
            {participantEditorVisible ? <div id="owner-participant-editor">{participantForm}</div> : null}
            <div className={styles.settingRow}>
              <div className={styles.settingRowMain}><span className={styles.settingRowTitle}>{copy.profitShareRate}</span><strong>{policySummary ?? copy.notSet}</strong></div>
              {owners.participants.length ? <button type="button" className={styles.settingRowAction} aria-expanded={policyEditorOpen} aria-controls="owner-policy-editor" onClick={() => setPolicyEditorOpen(value => !value)}>{policyEditorOpen ? copy.close : owners.policy ? copy.change : copy.setup}</button> : <small className={styles.mutedHelp}>{copy.investorsFirst}</small>}
            </div>
            {policyEditorOpen && owners.participants.length ? <div id="owner-policy-editor" className={styles.settingEditor}>
            <label className={styles.editorField}><span>{copy.applyMonth}</span><input className={styles.input} type="month" value={policyEffectiveMonth} onChange={event => setPolicyEffectiveMonth(event.target.value)} /></label>
            <div className={styles.ownerRateList}>{owners.participants.map(row => <label className={styles.ownerRateRow} key={row.id}><span><EmployeeName name={ownerUserName(row.user_id)} marked={ownerLabels.has(row.user_id)} /></span><span className={styles.rateInput}><input className={styles.input} inputMode="decimal" value={rates[row.id] ?? ""} onChange={event => setRates({ ...rates, [row.id]: event.target.value })} /><span>%</span></span></label>)}</div>
            <div className={styles.rateTotal}><span>{copy.profitShareTotal}</span><strong className={ownerRateTotalValid ? undefined : styles.rateTotalInvalid}>{copy.rateTotalOf(percentFormat.format(ownerRateTotal))}</strong></div>
            {!ownerRateTotalValid ? <p className={styles.rateTotalHint} role="status">{copy.rateMustBe100}</p> : null}
            <p className={styles.mutedHelp}>{copy.profitShareHelp}</p>
            <button className={`${styles.primary} ${styles.ownerAction}`} disabled={working || !policyEffectiveMonth || !ownerRateTotalValid} onClick={() => void mutate("/api/admin/ledger/owners", { action: "policy", effectiveMonth: `${policyEffectiveMonth}-01`, lines: owners.participants.map(row => ({ participantId: row.id, rate: toRate(rates[row.id] ?? "0") })), note: "Owner settlement policy" })}>{copy.saveProfitShare}</button>
            </div> : null}
          </div>
        </div> : null}
      </section>
    </section> : null}

    {activeTab === "partners" ? <section className={styles.sectionStack} role="tabpanel">
      <PartnerSettingsPanel lang={lang} view={partnerView} onViewChange={view => router.replace(ledgerSettingsHref("partners", view), { scroll: false })} />
    </section> : null}

    <ScopedReserveSettings active={activeTab === "reserves"} month={month} lang={lang} />
  </main></Container>;
}

function ScopedReserveSettings({ active, month, lang }: { active: boolean; month: string; lang: "ko" | "vi" }) {
  const scope = useWorkBannerScope();
  if (scope === null || !isAdmin()) return null;
  return <ReserveSettings key={scope} scope={scope} active={active} month={month} lang={lang} />;
}

const emptyReserveForm = { name: "", targetAmount: "", targetDate: "", fundAccountId: "", memo: "" };
const staleReserveCodes = new Set(["NOT_PENDING", "NOT_FOUND", "INVALID_PLAN"]);

function ReserveSettings({ scope, active, month, lang }: { scope: string; active: boolean; month: string; lang: "ko" | "vi" }) {
  const copy = ledgerSettingsText[lang];
  const workCopy = reserveWorkText[lang];
  const [snapshot, setSnapshot] = useState<ReserveSnapshot | null>(null);
  const [read, setRead] = useState<ReserveRead>({ status: "loading" });
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [reserveFormOpen, setReserveFormOpen] = useState(false);
  const [reserve, setReserve] = useState(emptyReserveForm);
  const mounted = useRef(false);
  const activeTab = useRef(false);
  const refreshOnEntry = useRef(false);
  const readRequest = useRef<AbortController | null>(null);
  const writeInProgress = useRef(false);
  const currentScope = useCallback(() => mounted.current && readWorkBannerScope() === scope, [scope]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      readRequest.current?.abort();
    };
  }, []);

  const loadReserves = useCallback(async () => {
    if (!activeTab.current || !currentScope()) return;
    refreshOnEntry.current = false;
    readRequest.current?.abort();
    const request = new AbortController();
    readRequest.current = request;
    const current = () => !request.signal.aborted && currentScope();
    setRead({ status: "loading" });
    try {
      const response = await fetch("/api/admin/ledger/reserves", { cache: "no-store", signal: request.signal });
      if (!current()) return;
      if (response.status === 401 || response.status === 403) setSnapshot(null);
      const body = await response.json();
      if (!current()) return;
      if (!response.ok || body?.ok !== true || !Array.isArray(body.plans)) throw new Error(body?.code ?? "LOAD_FAILED");
      setSnapshot({ plans: body.plans, eligibleAccounts: body.eligibleAccounts ?? [], pendingSchedulesComplete: body.pendingSchedulesComplete });
      setRead({ status: "ready" });
    } catch (cause) {
      if (current()) setRead({ status: "error", code: cause instanceof Error ? cause.message : "LOAD_FAILED" });
    }
  }, [currentScope]);

  const openReserveTab = useEffectEvent(() => {
    if (writeInProgress.current || read.status === "uncertain") return;
    if (read.status === "stale") setSaveError("");
    void loadReserves();
  });
  useLayoutEffect(() => {
    if (!active) return;
    activeTab.current = true;
    openReserveTab();
    return () => {
      activeTab.current = false;
      refreshOnEntry.current = true;
      readRequest.current?.abort();
    };
  }, [active]);

  async function mutate(url: string, body: Record<string, unknown>, method = "POST") {
    if (!activeTab.current || read.status !== "ready" || writeInProgress.current || !currentScope()) return false;
    writeInProgress.current = true;
    setSaving(true);
    setSaved(false);
    setSaveError("");
    try {
      const response = await fenceAdminWorkWrite(() => fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
      if (!currentScope()) return false;
      const denied = response.status === 401 || response.status === 403;
      if (denied) setSnapshot(null);
      const result = await response.json();
      if (!currentScope()) return false;
      if (!response.ok || result?.ok !== true) {
        if (response.status >= 400 && response.status < 500 && result?.ok === false && typeof result.code === "string") {
          if (denied) {
            setRead({ status: "error", code: result.code });
          } else {
            setSaveError(result.code);
            if (staleReserveCodes.has(result.code)) {
              setRead({ status: "stale" });
            } else if (refreshOnEntry.current && activeTab.current) {
              // Resume the tab's existing read after the outstanding write returns.
              void loadReserves();
            }
          }
        } else {
          setRead({ status: "uncertain" });
        }
        return false;
      }
      setSaved(true);
      setRead({ status: "loading" });
      void loadReserves();
      return true;
    } catch {
      if (currentScope()) setRead({ status: "uncertain" });
      return false;
    } finally {
      writeInProgress.current = false;
      if (currentScope()) setSaving(false);
    }
  }

  async function createReserve(event: FormEvent) {
    event.preventDefault();
    const created = await mutate("/api/admin/ledger/reserves", { name: reserve.name, targetAmount: Number(reserve.targetAmount), targetDate: reserve.targetDate || null, linkedRecurringPlanId: null, fundAccountId: reserve.fundAccountId ? Number(reserve.fundAccountId) : null, memo: reserve.memo });
    if (created) setReserve(emptyReserveForm);
  }
  async function saveReservePlan(id: number, body: Record<string, unknown>) { await mutate(`/api/admin/ledger/reserves/${id}`, body, "PATCH"); }
  async function addReserveEntry(id: number, body: Record<string, unknown>) { return mutate(`/api/admin/ledger/reserves/${id}/entries`, body); }
  async function saveReserveRecurring(id: number, body: Record<string, unknown>) { await mutate(`/api/admin/ledger/reserves/${id}/recurring`, body, "PUT"); }
  async function generateReserveSchedule() { await mutate("/api/admin/ledger/reserves/schedule", { month }); }
  async function resolveReserveSchedule(scheduleId: number, body: Record<string, unknown>) { await mutate(`/api/admin/ledger/reserves/schedule/${scheduleId}`, body); }

  const reserves = snapshot?.plans ?? [];
  const eligibleAccounts = snapshot?.eligibleAccounts ?? [];
  const working = saving || read.status !== "ready";
  const work = working ? null : classifyReserveWork(reserves, snapshot?.pendingSchedulesComplete, getBusinessDate());
  const count = work ? work.previous.length + work.current.length : null;
  const details = work && (["previous", "current"] as const).map(period => <div key={period} data-work-detail="item">
    <strong>{workCopy[period]} · {copy.itemCount(work[period].length)}</strong>
    {work[period].length > 0 && <ul data-work-detail="list">{work[period].map(item => <li key={item.id} data-work-detail="item">
      <strong>{item.planName}</strong>
      <dl data-work-detail="metrics"><div>
        <dt>{lang === "vi" ? "Dự kiến trích lập" : "적립 예정"} · <time dateTime={item.scheduledMonth.slice(0, 7)}>{monthLabel(item.scheduledMonth)}</time></dt>
        <dd>{money(item.plannedAmount)}</dd>
      </div></dl>
      {item.panelId && <div data-work-detail="actions"><button type="button" className={styles.secondarySmall} onClick={() => {
        if (!item.panelId || !activeTab.current || !currentScope() || writeInProgress.current) return;
        const panel = document.getElementById(item.panelId);
        panel?.scrollIntoView({ block: "center" });
        panel?.focus({ preventScroll: true });
      }}>{workCopy.openPanel}</button></div>}
    </li>)}</ul>}
  </div>);

  // Keep the write lock and each entry form's request key across Settings tab changes.
  return <section className={active ? styles.sectionStack : undefined} role="tabpanel" hidden={!active}>
    {saved ? <p role="status" className={styles.notice}>{copy.saved}</p> : null}
    {saveError ? <p role="alert" className={styles.error}>{copy.saveFailed(saveError)} {read.status === "stale" ? workCopy.refresh : null}</p> : null}
    {read.status === "error" ? <p role="alert" className={styles.error}>{copy.loadFailed(read.code)} {workCopy.refresh}</p> : null}
    {read.status === "uncertain" ? <p role="alert" className={styles.error}>{workCopy.saveUnknown} {workCopy.refresh}</p> : null}
    {active ? <RentManagementPanel lang={lang} eligibleAccounts={eligibleAccounts} /> : null}
      <section className={styles.card}><div className={styles.cardHeader}><div><h2>{copy.reserves}</h2></div><button type="button" className={`${styles.secondarySmall} ${styles.reserveAddButton}`} aria-expanded={reserveFormOpen} onClick={() => setReserveFormOpen(value => !value)}>{reserveFormOpen ? copy.closeAdd : copy.addReserve}</button></div>
      {saving || read.status === "loading" ? <p role="status" className={styles.mutedHelp}>{saving ? workCopy.saving : workCopy.loading}</p> : null}
      {!working && (count === null ? <WorkBanner lang={lang} kind="info" title={workCopy.unavailable} />
        : <WorkBanner lang={lang} kind="pending" title={workCopy.title} count={count}
          details={details} />)}
      <div className={`${styles.infoPanel} ${styles.compactInfo}`}>{copy.reserveInfo}</div>{reserveFormOpen ? <form className={styles.formGrid} onSubmit={createReserve}><label>{copy.reserveName}<input required className={styles.input} value={reserve.name} onChange={event => setReserve({ ...reserve, name: event.target.value })} /></label><label>{copy.targetAmount}<input required type="number" min="0.001" step="0.001" className={styles.input} value={reserve.targetAmount} onChange={event => setReserve({ ...reserve, targetAmount: event.target.value })} /></label><label>{copy.targetDate}<input type="date" className={styles.input} value={reserve.targetDate} onChange={event => setReserve({ ...reserve, targetDate: event.target.value })} /></label><label>{copy.linkedAccount}<select className={styles.input} value={reserve.fundAccountId} onChange={event => setReserve({ ...reserve, fundAccountId: event.target.value })}><option value="">{copy.unlinked}</option>{eligibleAccounts.map(account => <option key={account.id} value={account.id}>{account.displayName}</option>)}</select></label><label className={styles.spanTwo}>{copy.memo}<input className={styles.input} value={reserve.memo} onChange={event => setReserve({ ...reserve, memo: event.target.value })} /></label><p className={`${styles.infoPanel} ${styles.spanTwo}`}>{copy.createPlanHelp}</p><button className={styles.primary} disabled={working}>{copy.createPlan}</button></form> : null}
      <div className={styles.reserveList}>{reserves.map(row => <ReservePlanCard key={row.id} row={row} month={month} lang={lang} copy={copy} eligibleAccounts={eligibleAccounts} working={working} showPending={read.status === "ready"} savePlan={saveReservePlan} addEntry={addReserveEntry} saveRecurring={saveReserveRecurring} generateSchedule={generateReserveSchedule} resolveSchedule={resolveReserveSchedule} />)}</div></section>
  </section>;
}

function ReservePlanCard({ row, month, lang, copy, eligibleAccounts, working, showPending, savePlan, addEntry, saveRecurring, generateSchedule, resolveSchedule }: {
  row: Reserve;
  month: string;
  lang: "ko" | "vi";
  copy: LedgerSettingsCopy;
  eligibleAccounts: EligibleAccount[];
  working: boolean;
  showPending: boolean;
  savePlan: (id: number, body: Record<string, unknown>) => Promise<void>;
  addEntry: (id: number, body: Record<string, unknown>) => Promise<boolean>;
  saveRecurring: (id: number, body: Record<string, unknown>) => Promise<void>;
  generateSchedule: () => Promise<void>;
  resolveSchedule: (scheduleId: number, body: Record<string, unknown>) => Promise<void>;
}) {
  const [amount, setAmount] = useState(String(row.target_amount));
  const [date, setDate] = useState(row.target_date ?? "");
  const [memo, setMemo] = useState(row.memo ?? "");
  const [account, setAccount] = useState(row.fund_account_id ? String(row.fund_account_id) : "");
  const [entryKind, setEntryKind] = useState<ReserveManualKind>("extra");
  const [entryAmount, setEntryAmount] = useState("");
  const [entryMemo, setEntryMemo] = useState("");
  const [restoreTarget, setRestoreTarget] = useState("");
  // One key per intended entry: a retried submit returns the first result instead of booking twice.
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
  const [recMonthly, setRecMonthly] = useState(row.recurring ? String(row.recurring.monthlyAmount) : "");
  const [recDay, setRecDay] = useState(row.recurring ? String(row.recurring.recurringDay) : "1");
  const [recStart, setRecStart] = useState(row.recurring ? monthLabel(row.recurring.startMonth) : month);
  const [recEnd, setRecEnd] = useState(row.recurring?.endMonth ? monthLabel(row.recurring.endMonth) : "");
  const [recAuto, setRecAuto] = useState(row.recurring?.autoGenerate ?? false);
  const [openSection, setOpenSection] = useState<"plan" | "recurring" | "entry" | "history" | null>(null);
  const entries = row.entries ?? [];
  const recentSchedules = row.recentSchedules ?? [];
  const pending = row.pendingSchedule;
  const restorable = restorableReleases(entries);
  const inflow = entryKind === "extra" || entryKind === "restore";
  // ledger_reserve_plans_fund_account_guard blocks a fund-account change on a non-empty plan.
  const accountLocked = row.currentAmount !== 0;
  return (
    <article className={styles.reserveCard}>
      <header className={styles.reserveHeader}><div><span className={styles.overline}>{copy.planOverline}</span><h3>{row.name}</h3><div className={styles.reserveMeta}><span>🏦 {row.fundAccount?.displayName ?? copy.accountNotSet}</span><span className={row.recurring ? styles.statusActive : styles.statusInactive}>{row.recurring ? copy.recurringOn : copy.recurringOff}</span></div></div></header>
      <div className={styles.reserveSummary}><div><span>{copy.targetAmount}</span><strong>{money(Number(row.target_amount))}</strong></div><div className={styles.currentReserveRow}><span>{copy.currentAmount}</span><strong>{money(row.currentAmount)}</strong></div><div><span aria-label={copy.shortfallAria}>{copy.remainingAmount}</span><strong>{money(row.remainingAmount)}</strong></div></div>
      {showPending && pending ? <div id={reserveSchedulePanelId(pending.id)} tabIndex={-1} className={styles.pendingPanel}><div><span>{copy.pendingTitle}</span><strong>{copy.pendingPlanned(monthLabel(pending.scheduledMonth), money(pending.plannedAmount))}</strong><small>{copy.pendingHelp}</small></div><div className={styles.buttonRow}><button className={styles.confirmButton} disabled={working} onClick={() => void resolveSchedule(pending.id, { action: "confirm" })}>{copy.confirmAllocation}</button><button className={styles.secondary} disabled={working} onClick={() => { const reason = window.prompt(copy.skipReasonPrompt); if (reason && reason.trim()) void resolveSchedule(pending.id, { action: "skip", reason: reason.trim() }); }}>{copy.skip}</button></div></div> : null}
      <div className={styles.reserveNav}>{([[
        "plan", copy.sectionPlan], ["recurring", copy.sectionRecurring], ["entry", copy.sectionEntry], ["history", copy.sectionHistory]] as const).map(([value, label]) => <button type="button" key={value} className={openSection === value ? styles.reserveNavActive : undefined} onClick={() => setOpenSection(current => current === value ? null : value)} aria-expanded={openSection === value}><span>{label}</span><span aria-hidden>{openSection === value ? "⌃" : "›"}</span></button>)}</div>
      {openSection === "plan" ? <section className={styles.detailBody}>
        <h4>{copy.sectionPlan}</h4>
        <div className={styles.reserveFormGrid}><label>💰 {copy.targetAmount}<input className={styles.input} type="text" inputMode="decimal" value={formatNumericInput(amount)} onChange={event => setAmount(normalizeNumericInput(event.target.value))} /></label><label>🎯 {copy.targetDate}<input className={styles.input} type="date" value={date} onChange={event => setDate(event.target.value)} /></label><label className={styles.reserveFullField}>🏦 {copy.linkedAccount}<select className={styles.input} value={account} disabled={accountLocked} onChange={event => setAccount(event.target.value)}><option value="">{copy.unlinked}</option>{eligibleAccounts.map(item => <option key={item.id} value={item.id}>{item.displayName}</option>)}</select></label><label className={styles.reserveFullField}>🗒️ {copy.memo}<input className={styles.input} value={memo} onChange={event => setMemo(event.target.value)} /></label></div>
        {accountLocked ? <p className={`${styles.infoPanel} ${styles.compactDetailInfo}`}>{copy.accountLocked}</p> : <p className={`${styles.infoPanel} ${styles.compactDetailInfo}`}>{copy.accountLinkHelp}</p>}
        <button className={`${styles.secondary} ${styles.detailAction}`} disabled={working} onClick={() => void savePlan(row.id, { targetAmount: Number(amount), targetDate: date || null, fundAccountId: account ? Number(account) : null, memo })}>{copy.updatePlan}</button>
      </section> : null}
      {openSection === "entry" ? <section className={styles.detailBody}>
        <h4>{copy.sectionEntry}</h4>
        <div className={styles.entryTypes}>{RESERVE_MANUAL_KINDS.map(value => <button type="button" key={value} className={entryKind === value ? styles.entryTypeActive : undefined} disabled={working} onClick={() => { setEntryKind(value); setRequestKey(crypto.randomUUID()); }}>{reserveKindLabel(value, lang)}</button>)}</div>
        <p className={`${inflow ? styles.infoPanel : styles.warningPanel} ${styles.compactDetailInfo}`}>{copy.entryDescriptions[entryKind]} {copy.entryNowHelp}</p>
        <div className={styles.reserveFormGrid}>
          {entryKind === "restore" ? <label className={styles.reserveFullField}>↩️ {copy.restoreTarget}{restorable.length ? <select className={styles.input} value={restoreTarget} onChange={event => setRestoreTarget(event.target.value)}><option value="" />{restorable.map(item => <option key={item.id} value={item.id}>{copy.restoreOption(item.occurredAt.slice(0, 10), money(item.remaining))}</option>)}</select> : <span className={styles.mutedHelp}>{copy.noRestorable}</span>}</label> : null}
          <label>💰 {copy.amount}<input className={styles.input} type="text" inputMode="decimal" value={formatNumericInput(entryAmount)} onChange={event => setEntryAmount(normalizeNumericInput(event.target.value))} /></label>
          <label className={styles.reserveFullField}>🗒️ {copy.memo}<input className={styles.input} value={entryMemo} onChange={event => setEntryMemo(event.target.value)} /></label>
        </div>
        <button className={`${inflow ? styles.primary : styles.secondary} ${inflow ? "" : styles.riskAction} ${styles.detailAction}`} disabled={working || !entryAmount || (entryKind === "restore" && !restoreTarget)} onClick={() => void addEntry(row.id, { kind: entryKind, amount: Number(entryAmount), restoresEntryId: entryKind === "restore" ? Number(restoreTarget) : null, memo: entryMemo || null, requestKey }).then(ok => { if (!ok) return; setEntryAmount(""); setEntryMemo(""); setRestoreTarget(""); setRequestKey(crypto.randomUUID()); })}>{copy.recordEntry(reserveKindLabel(entryKind, lang))}</button>
      </section> : null}
      {openSection === "recurring" ? <section className={styles.detailBody}>
        <h4>{copy.sectionRecurring}</h4><p className={`${styles.infoPanel} ${styles.compactDetailInfo}`}>{copy.recurringInfoLine1}<br />{copy.recurringInfoLine2}</p>
        <div className={styles.reserveFormGrid}><label>💰 {copy.monthlyAmount}<input className={styles.input} type="number" min="0.001" step="0.001" value={recMonthly} onChange={event => setRecMonthly(event.target.value)} /></label><label>📅 {copy.recurringDay}<input className={styles.input} type="number" min="1" max="31" value={recDay} onChange={event => setRecDay(event.target.value)} /></label><label>🗓️ {copy.startMonth}<input className={styles.input} type="month" value={recStart} onChange={event => setRecStart(event.target.value)} /></label><label>🏁 {copy.endMonth}<input className={styles.input} type="month" aria-label={copy.endMonthAria} value={recEnd} onChange={event => setRecEnd(event.target.value)} /></label></div>
        <label className={styles.toggleRow}><span><strong>{copy.autoGenerate}</strong><small>{copy.autoGenerateHelp}</small></span><input type="checkbox" role="switch" checked={recAuto} onChange={event => setRecAuto(event.target.checked)} /></label>{recAuto && !row.fundAccount ? <p className={styles.error}>{copy.autoGenerateNeedsAccount}</p> : null}<p className={styles.sectionDescription}>{copy.manualGenerateHelp}</p>
        <div className={styles.buttonRow}><button className={styles.primary} disabled={working || !recMonthly || !recDay || !recStart} onClick={() => void saveRecurring(row.id, { monthlyAmount: Number(recMonthly), recurringDay: Number(recDay), startMonth: `${recStart}-01`, endMonth: recEnd ? `${recEnd}-01` : null, autoGenerate: recAuto })}>{copy.saveRecurring}</button>{row.recurring ? <button className={`${styles.secondary} ${styles.destructiveSecondary}`} disabled={working} onClick={() => void saveRecurring(row.id, { monthlyAmount: null })}>{copy.clearRecurring}</button> : null}{!pending && row.recurring && !row.targetReached ? <button className={styles.secondary} disabled={working} onClick={() => void generateSchedule()}>{copy.generateThisMonth}</button> : null}</div>
        {row.targetReached ? <p className={styles.infoPanel}>{copy.targetReached}</p> : null}
      </section> : null}
      {openSection === "history" ? <section className={styles.detailBody}><h4>{copy.sectionHistory}</h4><div className={styles.historyCounts}><span>{copy.scheduledCount} <strong>{copy.itemCount(recentSchedules.length)}</strong></span><span>{copy.entryCount} <strong>{copy.itemCount(entries.length)}</strong></span></div>{!recentSchedules.length && !entries.length ? <p className={styles.compactEmpty}>{copy.noHistory}</p> : <>{recentSchedules.length ? <div className={styles.historyGroup}><strong>{copy.scheduledHistory}</strong><div className={styles.historyList}>{recentSchedules.map(schedule => <div className={styles.historyRow} key={schedule.id}><div><strong>{monthLabel(schedule.scheduledMonth)}</strong><span>{copy.scheduleStatus[schedule.status] ?? schedule.status}</span></div><div><strong>{money(schedule.plannedAmount)}</strong><span>{schedule.skipReason ?? copy.noNote}</span></div></div>)}</div></div> : null}{entries.length ? <ReserveEntryHistoryList entries={entries} lang={lang} title={copy.entryCount} /> : null}</>}</section> : null}
    </article>
  );
}
