"use client";

import { useEffect, useRef, useState } from "react";
import { BarField, keepingInputStyle } from "@/components/bar/keeping/KeepingUi";
import { planCardDepositWithFees, type AutoCardFeeMonth } from "@/lib/ledger/card-fee-policy";
import { formatLedgerAmountInput, parseLedgerAmount, sanitizeLedgerAmountInput } from "@/lib/ledger/manual-entry-amount";
import { getBusinessDate, payablePaymentOccurredAt } from "@/lib/common/business-time";
import { cardDepositMatches, type CardDepositEvidence, type CardDepositRequest } from "@/lib/ledger/card-deposit-verification";
import { checkLedgerDraft, finishLedgerDraft, keepLedgerDraft, ledgerDraftSession, parkLedgerDraft, resumeLedgerDraft,
  updateLedgerDraft, type LedgerPostflight } from "@/lib/ledger/verification-draft";
import styles from "./card-settlements.module.css";

// 카드 실제 입금 등록(장부 내역 추가 › 수입 › 카드입금). 일반 수입이 아니라 기존 카드정산 API
// (POST /api/admin/ledger/card-settlements → ledger_create_card_deposit_auto_allocate_v1)로만 저장한다.
// 미리보기는 RPC와 같은 FIFO·수수료 계약이며, RPC가 저장 시 잠금 상태에서 다시 계산·검증한다.

type Lang = "ko" | "vi";
export type CardDepositSale = { id: number; business_date: string; outstandingGrossAmount: number; source_type?: string };
export type CardDepositSources = { month: string; sales: CardDepositSale[]; autoFeeMonths: AutoCardFeeMonth[]; latestActiveDepositDate?: string | null };
type ReplayAllocation = { transactionId: number; allocatedAmount: number; sourceType: string };
type ReplayChange = { reconciliationId: number | null; depositDate: string; depositAmount: number; before: ReplayAllocation[]; after: ReplayAllocation[] };
type ReplayPreview = { previewToken: string; changes: ReplayChange[] };

export const manualCardLabel = { ko: "검증된 수기 카드매출", vi: "Doanh thu thẻ nhập tay đã xác minh" };

export const cardDepositText = {
  ko: {
    depositDate: "입금일시", depositAmount: "실제 입금액", memo: "메모", submitDeposit: "입금 등록", actualDeposit: "실제 입금", saleDate: "매출일",
    autoPreview: "자동 정산 미리보기", autoPreviewHint: "실제 입금액을 입력하면 오래된 미정산 카드매출부터 자동 정산합니다.",
    availableOutstanding: "정산 가능 미정산", thisSettlement: "이번 정산", totalSettlement: "총 정산",
    insufficientOutstanding: "미정산 카드매출 잔액이 실제 입금액보다 부족합니다.", invalidAmount: "실제 입금액을 확인해주세요.",
    noEligibleSales: "입금일 이전의 미정산 카드매출이 없습니다.", reviewRequired: "카드 정산 데이터를 확인해주세요.",
    legacyBlocked: "카드매출 배분이 복원되지 않은 과거 카드입금이 있어 자동 정산을 할 수 없습니다. 과거 입금을 취소·재등록하지 말고 장부 관리자에게 배분 복원을 요청하세요.",
    legacyBlockedSave: "카드매출 배분이 복원되지 않은 과거 카드입금이 있어 저장하지 않았습니다. 과거 입금을 취소·재등록하지 말고 장부 관리자에게 배분 복원을 요청하세요.",
    dataInvalid: "카드 정산 데이터를 확인해주세요. 입금은 저장되지 않았습니다.", createFailed: "등록 실패", readFailed: "카드 정산 정보를 불러오지 못했습니다.",
    loading: "카드 정산 정보를 불러오는 중…",
    replayHint: "이 입금일 이후에 등록된 입금이 있습니다. 바뀌는 배분을 검토한 후 과거 입금을 등록하세요.",
    replayReason: "소급 등록 사유", previewReplay: "소급 배분 미리보기", applyReplay: "확인한 배분으로 입금 등록",
    previousAllocations: "기존 배분", newAllocations: "적용할 배분", newDeposit: "추가 입금",
    staleReplay: "배분이 바뀌었습니다. 미리보기를 다시 확인해주세요.",
    lowHistoricalBalance: "소급 기간 중 카드 정산대기 잔액이 입금액보다 적은 날이 있습니다.",
    created: (count: number) => count > 0 ? `카드 입금을 등록하고 카드매출 ${count}건을 자동 정산했습니다.` : "카드 입금을 등록했습니다.",
    dateOnly: "입금 시각 미상 · 현지 12:00:00 기록", corporateBank: "법인 계좌",
    checkResult: "입금 결과 조회", park: "이 요청을 보류하고 다른 입금 입력", hold: "입금 결과가 미확정입니다. 원래 일시와 금액을 보존하고 다시 등록하지 마세요.",
    checkpoint: "다른 탭·회차에서는 기존 비공개 체크포인트를 확인하세요. 미확정 입금은 결과만 조회하세요.",
    // 결과 조회 안내: 아직 제출하지 않은 조회(lookup*)와 제출 후 미확정 요청(pending*)을 구분한다.
    lookupAbsent: "이 일시·금액으로 등록된 입금이 없습니다. 실제 입금이 맞으면 내용을 확인한 뒤 등록하세요.",
    // 소급 입금은 제출 기록을 보관하지 않아, 새로고침 후에는 처음 조회인지 응답 유실 후 조회인지 알 수 없다.
    lookupUnverified: "이 일시·금액의 등록 기록이 확인되지 않습니다. 이전에 등록을 시도했다면 처리 중일 수 있으니 다시 등록하지 말고 잠시 후 다시 조회하세요.",
    lookupFound: "이미 등록된 입금입니다. 아래 기록을 확인하고 다시 등록하지 마세요.",
    foundCancelled: "같은 일시·금액의 취소된 입금 기록이 있습니다. 다시 등록하지 말고 아래 기록을 먼저 확인하세요.",
    foundMultiple: "같은 일시·금액의 입금 기록이 2건 이상 있습니다. 다시 등록하지 말고 카드정산 내역을 확인하세요.",
    lookupFailed: "입금 결과를 조회하지 못해 등록 여부를 알 수 없습니다. 잠시 후 다시 조회하세요.",
    pendingAbsent: "제출한 입금이 아직 장부에서 확인되지 않습니다. 처리 중일 수 있으니 다시 등록하지 말고 잠시 후 다시 조회하세요.",
    pendingMismatch: "같은 일시·금액의 입금 기록이 있지만 제출한 내용과 다릅니다. 다시 등록하지 말고 아래 기록을 확인하세요.",
    pendingUnfinished: "제출한 입금과 일치하는 기록을 찾았지만 확인을 마치지 못했습니다. 다시 등록하지 말고 결과를 다시 조회하세요.",
    pendingLookupFailed: "이 요청의 입금 결과를 조회하지 못했습니다. 아직 미확정이니 다시 등록하지 말고 잠시 후 다시 조회하세요.",
    collision: "같은 일시·금액·법인 계좌의 입금 기록이 있습니다. 기존 기록을 확인하세요.",
    businessDate: (date: string) => `03:00 이전이라 ${date} 영업일 입금으로 정산합니다.`,
  },
  vi: {
    depositDate: "Thời điểm tiền về", depositAmount: "Số tiền thực nhận", memo: "Ghi chú", submitDeposit: "Ghi nhận", actualDeposit: "Tiền thực nhận", saleDate: "Ngày bán",
    autoPreview: "Xem trước quyết toán tự động", autoPreviewHint: "Nhập số tiền thực nhận để tự động quyết toán doanh thu thẻ cũ nhất trước.",
    availableOutstanding: "Có thể quyết toán", thisSettlement: "Lần này", totalSettlement: "Tổng quyết toán",
    insufficientOutstanding: "Số dư doanh thu thẻ chưa quyết toán nhỏ hơn số tiền thực nhận.", invalidAmount: "Hãy kiểm tra số tiền thực nhận.",
    noEligibleSales: "Không có doanh thu thẻ chưa quyết toán trước ngày tiền về.", reviewRequired: "Cần kiểm tra dữ liệu quyết toán thẻ.",
    legacyBlocked: "Có khoản tiền thẻ về cũ chưa được phân bổ vào doanh thu thẻ nên không thể tự động quyết toán. Đừng hủy hay ghi nhận lại khoản cũ; hãy báo quản lý sổ sách để khôi phục phân bổ.",
    legacyBlockedSave: "Có khoản tiền thẻ về cũ chưa được phân bổ vào doanh thu thẻ nên khoản này chưa được lưu. Đừng hủy hay ghi nhận lại khoản cũ; hãy báo quản lý sổ sách để khôi phục phân bổ.",
    dataInvalid: "Dữ liệu quyết toán thẻ cần được kiểm tra. Khoản tiền về chưa được lưu.", createFailed: "Ghi nhận thất bại", readFailed: "Không thể tải thông tin quyết toán thẻ.",
    loading: "Đang tải thông tin quyết toán thẻ…",
    replayHint: "Đã có khoản tiền về sau ngày này. Kiểm tra các thay đổi phân bổ trước khi ghi nhận khoản tiền về cũ.",
    replayReason: "Lý do ghi nhận hồi tố", previewReplay: "Xem trước phân bổ hồi tố", applyReplay: "Ghi nhận theo phân bổ đã kiểm tra",
    previousAllocations: "Phân bổ hiện tại", newAllocations: "Phân bổ mới", newDeposit: "Khoản tiền về bổ sung",
    staleReplay: "Phân bổ đã thay đổi. Hãy kiểm tra lại bản xem trước.",
    lowHistoricalBalance: "Trong thời gian hồi tố có ngày số dư chờ quyết toán thẻ thấp hơn khoản tiền về.",
    created: (count: number) => count > 0 ? `Đã ghi nhận tiền thẻ và tự động quyết toán ${count} doanh thu thẻ.` : "Đã ghi nhận tiền thẻ.",
    dateOnly: "Không rõ giờ · ghi sổ lúc 12:00:00", corporateBank: "Tài khoản công ty",
    checkResult: "Tra cứu kết quả", park: "Giữ yêu cầu và nhập khoản khác", hold: "Chưa xác nhận được kết quả. Giữ nguyên thời điểm và số tiền, không ghi lại.",
    checkpoint: "Khi đổi tab hoặc phiên đối soát, hãy kiểm tra ghi chú đối soát riêng. Khoản chưa rõ kết quả chỉ được tra cứu.",
    lookupAbsent: "Chưa có khoản tiền về nào được ghi với thời điểm và số tiền này. Nếu tiền đã thực sự về, hãy kiểm tra nội dung rồi ghi nhận.",
    lookupUnverified: "Chưa xác nhận được bản ghi nào với thời điểm và số tiền này. Nếu trước đó đã thử ghi nhận, khoản này có thể vẫn đang xử lý; không ghi lại, hãy tra cứu lại sau ít phút.",
    lookupFound: "Khoản tiền về này đã được ghi nhận. Hãy kiểm tra bản ghi bên dưới, không ghi lại.",
    foundCancelled: "Có bản ghi đã hủy với cùng thời điểm và số tiền. Không ghi lại; hãy kiểm tra bản ghi bên dưới trước.",
    foundMultiple: "Có từ 2 bản ghi trở lên với cùng thời điểm và số tiền. Không ghi lại; hãy kiểm tra lịch sử quyết toán thẻ.",
    lookupFailed: "Không tra cứu được nên chưa biết khoản này đã được ghi nhận hay chưa. Hãy tra cứu lại sau ít phút.",
    pendingAbsent: "Khoản đã gửi chưa thấy trong sổ. Có thể vẫn đang xử lý; không ghi lại, hãy tra cứu lại sau ít phút.",
    pendingMismatch: "Có bản ghi cùng thời điểm và số tiền nhưng khác nội dung đã gửi. Không ghi lại; hãy kiểm tra bản ghi bên dưới.",
    pendingUnfinished: "Đã tìm thấy bản ghi khớp với khoản đã gửi nhưng chưa hoàn tất xác nhận. Không ghi lại; hãy tra cứu lại kết quả.",
    pendingLookupFailed: "Không tra cứu được kết quả của yêu cầu này. Kết quả vẫn chưa xác nhận; không ghi lại, hãy tra cứu lại sau ít phút.",
    collision: "Đã có bản ghi cùng thời điểm, số tiền và tài khoản công ty. Hãy kiểm tra bản ghi.",
    businessDate: (date: string) => `Trước 03:00 nên quyết toán theo ngày kinh doanh ${date}.`,
  },
} as const;

const money = (n: number) => `${new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 3 }).format(n)} ₫`;
const shortDate = (date: string) => `${date.slice(5, 7)}/${date.slice(8, 10)}`;
const localNow = () => new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 16);

// 입금일시(베트남 현지) → RPC와 같은 영업일(03:00 이전은 전날).
function exactCardDepositAt(value: string) {
  const parts = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?::\d{2})?))?$/.exec(value);
  return parts ? payablePaymentOccurredAt(parts[1], parts[2] ?? "") : null;
}

export function cardDepositBusinessDate(value: string) {
  const occurredAt = exactCardDepositAt(value);
  return occurredAt ? getBusinessDate(new Date(occurredAt)) : "";
}

type CardAttempt = CardDepositRequest & { collision?: true };
type CardDepositKey = Pick<CardDepositRequest, "depositAt" | "amount">;
const cardDepositIdentity = (request: CardDepositKey) => `${request.depositAt}:${request.amount}`;

async function readCardDepositStatus(request: CardDepositKey) {
  const query = new URLSearchParams({ depositAt: request.depositAt, amount: String(request.amount) });
  const response = await fetch(`/api/admin/ledger/card-settlements/status?${query}`, { cache: "no-store" });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.code ?? "CARD_DEPOSIT_STATUS_UNAVAILABLE");
  return result as { status: "absent" | "ambiguous" | "found"; reconciliation?: CardDepositEvidence };
}

// reason: the RPC result reason (e.g. legacy_unallocated_deposits) that explains a review stop.
export function cardDepositErrorMessage(code: string, lang: Lang, reason?: unknown) {
  const t = cardDepositText[lang];
  if (code === "CARD_FEE_REVIEW_REQUIRED" && reason === "legacy_unallocated_deposits") return t.legacyBlockedSave;
  if (["INSUFFICIENT_UNSETTLED_CARD_SALES", "INSUFFICIENT_CARD_PENDING"].includes(code)) return t.insufficientOutstanding;
  if (["CARD_FEE_REVIEW_REQUIRED", "CARD_DATA_INVALID"].includes(code)) return t.dataInvalid;
  if (code === "STALE_CARD_FIFO_PREVIEW") return t.staleReplay;
  if (code === "INSUFFICIENT_HISTORICAL_CARD_PENDING") return t.lowHistoricalBalance;
  if (code === "CARD_FIFO_PREVIEW_REQUIRED") return t.replayHint;
  return code;
}

// 미정산 카드매출과 자동 수수료 대상월(마감월)은 선택월과 무관한 전체 상태다. 열릴 때 1회 조회한다.
export function useCardDepositSources(month: string, enabled: boolean) {
  const [sources, setSources] = useState<CardDepositSources | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const [settlementResponse, feeResponse] = await Promise.all([
          fetch(`/api/admin/ledger/card-settlements?month=${month}`, { cache: "no-store", signal: controller.signal }),
          fetch(`/api/admin/ledger/card-fees?month=${month}`, { cache: "no-store", signal: controller.signal }),
        ]);
        const [settlement, fee] = await Promise.all([settlementResponse.json(), feeResponse.json()]);
        if (!settlementResponse.ok || !feeResponse.ok) throw new Error(settlement.code ?? fee.code ?? "CARD_SETTLEMENTS_LOAD_FAILED");
        if (controller.signal.aborted) return;
        setSources({ month, sales: settlement.sales ?? [], autoFeeMonths: fee.autoFeeMonths ?? [],
          ...(settlement.latestActiveDepositDate ? { latestActiveDepositDate: settlement.latestActiveDepositDate } : {}) });
        setError(null);
      } catch (cause) {
        if (!controller.signal.aborted) setError((cause as Error).message);
      }
    })();
    return () => controller.abort();
  }, [month, enabled]);
  return { sources: sources?.month === month ? sources : null, error };
}

export function useCardDepositDraft({ lang, sources, saving, setSaving, onCreated }: {
  lang: Lang; sources: CardDepositSources | null; saving: boolean; setSaving: (value: boolean) => void;
  onCreated: (allocationCount: number, evidence?: CardDepositEvidence, postflight?: LedgerPostflight) => Promise<void> | void;
}) {
  const t = cardDepositText[lang];
  const [depositAt, setDepositAt] = useState(localNow), [amount, setAmount] = useState(""), [memo, setMemo] = useState("");
  const [error, setError] = useState("");
  const [replayReason, setReplayReason] = useState("");
  const [reviewed, setReviewed] = useState<{ key: string; preview: ReplayPreview } | null>(null);
  const [pending, setPending] = useState<CardAttempt | null>(null);
  const [evidence, setEvidence] = useState<CardDepositEvidence | null>(null);
  const [dateOnly, setDateOnly] = useState(false);
  // Result of a lookup that has no submitted request behind it; it belongs to the current date and amount only.
  const [lookupNotice, setLookupNotice] = useState<{ text: string; alert: boolean } | null>(null);
  const inFlight = useRef(false);
  // Historical deposits sent from this form whose answer never arrived. They have no stored checkpoint,
  // so this only words the lookup; the RPC itself refuses a second deposit with the same time and amount.
  const unansweredReplays = useRef(new Set<string>());
  useEffect(() => {
    try {
      const stored = sessionStorage.getItem(ledgerDraftSession("card").key);
      if (stored) setPending(JSON.parse(stored));
    } catch { /* The normal deposit send path independently requires storage. */ }
  }, []);
  const occurredAt = exactCardDepositAt(depositAt);
  const businessDate = cardDepositBusinessDate(depositAt);
  // Same FIFO contract as ledger_create_card_deposit_auto_allocate_v1; the RPC re-plans under lock on save.
  const plan = planCardDepositWithFees(sources?.sales ?? [], parseLedgerAmount(amount) ?? 0, businessDate, sources?.autoFeeMonths ?? []);
  const replay = Boolean(sources?.latestActiveDepositDate && businessDate < sources.latestActiveDepositDate);
  const reviewKey = JSON.stringify([depositAt, amount, memo, replayReason]);
  const preview = reviewed?.key === reviewKey ? reviewed.preview : null;
  const canSubmit = !!sources && !saving && !pending && !!occurredAt && (replay
    ? Boolean(depositAt && (parseLedgerAmount(amount) ?? 0) > 0 && replayReason.trim())
    : plan.error === null);
  async function readPending() {
    const depositAmount = parseLedgerAmount(amount);
    if (inFlight.current || saving || (!pending && (!occurredAt || depositAmount === null))) return;
    inFlight.current = true; setSaving(true); setError(""); setEvidence(null); setLookupNotice(null);
    // Unknown until the checkpoint is read: a held or unreadable one must never look like a new deposit.
    let request: "none" | "unknown" | "submitted" = pending ? "submitted" : "none";
    let matched = false, unanswered = false;
    try {
      const session = ledgerDraftSession("card");
      const lookup = { depositAt: occurredAt ?? "", amount: depositAmount ?? 0 };
      unanswered = !pending && unansweredReplays.current.has(cardDepositIdentity(lookup));
      if (!pending) request = "unknown";
      const held = pending ? null : resumeLedgerDraft(session, cardDepositIdentity(lookup));
      const original = pending ?? (held ? JSON.parse(held) as CardAttempt : null);
      request = original ? "submitted" : "none";
      if (held) setPending(original);
      const check = original ? checkLedgerDraft(session, cardDepositIdentity(original), original) : session.check;
      const result = await readCardDepositStatus(original ?? lookup), actual = result.reconciliation;
      check();
      setEvidence(actual ?? null);
      if (original && !original.collision && actual && cardDepositMatches(original, actual)) {
        matched = true;
        await completeDeposit(session, original, actual);
        return;
      }
      const found = result.status === "ambiguous" ? t.foundMultiple : actual?.status === "cancelled" ? t.foundCancelled : null;
      if (original) setError(found ?? (original.collision ? t.collision : actual ? t.pendingMismatch : t.pendingAbsent));
      else if (found || actual) setLookupNotice({ text: found ?? t.lookupFound, alert: Boolean(found) });
      // Without the sources it is not known whether this date is historical.
      else if (unanswered || replay || !sources) setLookupNotice({ text: unanswered ? t.pendingAbsent : t.lookupUnverified, alert: true });
      else setLookupNotice({ text: t.lookupAbsent, alert: false });
    } catch {
      if (request === "none") setLookupNotice({ text: unanswered ? t.pendingLookupFailed : t.lookupFailed, alert: true });
      else setError(request === "unknown" ? t.hold : matched ? t.pendingUnfinished : t.pendingLookupFailed);
    } finally {
      inFlight.current = false; setSaving(false);
    }
  }

  async function completeDeposit(session: ReturnType<typeof ledgerDraftSession>, original: CardAttempt, actual: CardDepositEvidence) {
    if (String(actual.audit?.actor_user_id) !== session.actorId) throw new Error(t.hold);
    const accountIds = actual.deposit.movements.map(move => move.fund_account!.id);
    await finishLedgerDraft(session, cardDepositIdentity(original), original, async check => {
      await onCreated(actual.lines.length, actual, { accountIds, check });
    });
    setPending(null);
  }

  async function submit() {
    const depositAmount = parseLedgerAmount(amount);
    if (inFlight.current || !canSubmit || !occurredAt || depositAmount === null) return;
    inFlight.current = true; setSaving(true); setError(""); setLookupNotice(null);
    try {
      const session = ledgerDraftSession("card");
      const request = { depositAt: occurredAt, amount: depositAmount, memo };
      const snapshot: CardDepositRequest = { ...request, businessDate,
        allocations: plan.rows.map(({ transactionId, allocatedAmount }) => ({ transactionId, allocatedAmount })) };
      const identity = cardDepositIdentity(snapshot);
      if (sessionStorage.getItem(session.key)) throw new Error(t.hold);
      // A held ordinary deposit still owns this natural key even after the date
      // is now historical. Neither the replay preview POST nor apply may run.
      const held = resumeLedgerDraft(session, identity);
      if (held) {
        setReviewed(null);
        setPending(JSON.parse(held));
        return;
      }
      let check = session.check;
      if (!replay) {
        const existing = await readCardDepositStatus(snapshot);
        if (existing.status !== "absent") {
          const collision = { ...snapshot, collision: true } as const;
          keepLedgerDraft(session, identity, collision);
          setPending(collision);
          setEvidence(existing.reconciliation ?? null);
          throw new Error(t.collision);
        }
        keepLedgerDraft(session, identity, snapshot);
        setPending(snapshot);
        check = checkLedgerDraft(session, identity, snapshot);
      }
      check();
      const alreadyUnanswered = unansweredReplays.current.has(identity);
      if (replay && preview) unansweredReplays.current.add(identity);
      const endpoint = replay ? "/api/admin/ledger/card-settlements/replay" : "/api/admin/ledger/card-settlements";
      const response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        ...request, ...(replay ? { reason: replayReason, previewToken: preview?.previewToken } : {}),
      }) });
      const body = await response.json();
      // A definite answer settles this attempt, but never an earlier one that is still unanswered.
      if (response.status < 500 && !alreadyUnanswered) unansweredReplays.current.delete(identity);
      if (!replay && !response.ok && body.code === "DUPLICATE_CARD_DEPOSIT") {
        const collision = { ...snapshot, collision: true } as const;
        updateLedgerDraft(session, identity, snapshot, collision);
        setPending(collision);
        throw new Error(t.collision);
      }
      check();
      if (replay && !response.ok) setReviewed(null);
      if (!response.ok) throw new Error(cardDepositErrorMessage(String(body.code), lang, body.result?.reason));
      if (replay && body.result?.status === "preview") {
        setReviewed({ key: reviewKey, preview: body.result });
        return;
      }
      if (!replay) {
        const result = await readCardDepositStatus(snapshot), actual = result.reconciliation;
        check();
        setEvidence(actual ?? null);
        if (!actual || actual.id !== body.result?.reconciliationId || actual.deposit_transaction_id !== body.result?.transactionId
          || !cardDepositMatches(snapshot, actual)) throw new Error(t.hold);
        await completeDeposit(session, snapshot, actual);
        return;
      }
      await onCreated(Array.isArray(body.result?.allocations) ? body.result.allocations.length : 0);
    } catch (cause) {
      setError(`${t.createFailed}: ${(cause as Error).message}`);
    } finally {
      inFlight.current = false; setSaving(false);
    }
  }
  function parkPending() {
    if (!pending || saving || inFlight.current) return;
    try {
      parkLedgerDraft(ledgerDraftSession("card"), cardDepositIdentity(pending), pending);
      setPending(null); setEvidence(null); setAmount(""); setMemo(""); setError("");
    } catch { setError(t.hold); }
  }
  return { depositAt, setDepositAt: (value: string) => { setDepositAt(value); setEvidence(null); setLookupNotice(null); }, occurredAt,
    amount, setAmount: (value: string) => { setAmount(value); setEvidence(null); setLookupNotice(null); }, memo, setMemo, businessDate, plan, canSubmit, error, submit,
    pending, evidence, lookupNotice, readPending, parkPending, dateOnly, setDateOnly, replay, replayReason, setReplayReason, preview,
    submitLabel: replay ? preview ? t.applyReplay : t.previewReplay : t.submitDeposit };

}

export type CardDepositDraft = ReturnType<typeof useCardDepositDraft>;

// 입력 필드 + 자동 정산 미리보기. form 요소는 감싸는 쪽이 제공한다.
export function CardDepositFields({ lang, draft, sources, sourcesError, disabled }: {
  lang: Lang; draft: CardDepositDraft; sources: CardDepositSources | null; sourcesError: string | null; disabled: boolean;
}) {
  const t = cardDepositText[lang], { plan } = draft;
  if (draft.pending) return <section className={styles.preview} data-card-deposit-pending>
    <p>{draft.pending.depositAt} · {money(draft.pending.amount)} · {t.corporateBank}</p>
    {draft.pending.memo ? <p>{draft.pending.memo}</p> : null}
    <ul>{draft.pending.allocations.map(line => <li key={line.transactionId}>#{line.transactionId} · {money(line.allocatedAmount)}</li>)}</ul>
    {draft.evidence ? <CardDepositResult lang={lang} record={draft.evidence} showAllocations /> : null}
    <p role="alert">{draft.error || (draft.pending.collision ? t.collision : t.hold)}</p>
    <button type="button" disabled={disabled} className={styles.secondary} onClick={() => void draft.readPending()}>{t.checkResult}</button>
    <button type="button" disabled={disabled} className={styles.secondary} onClick={draft.parkPending}>{t.park}</button>
  </section>;
  const dateOnly = draft.dateOnly;
  const saleDateLabel = (date: string) => `${t.saleDate} ${shortDate(date)}`;
  return <div className={styles.formGrid} data-card-deposit-form>
    <BarField label={`📅 ${t.depositDate}`} required compact>{({ id }) => <input id={id} data-card-deposit-field="deposit-at" required type={dateOnly ? "date" : "datetime-local"} step={dateOnly ? undefined : 1} disabled={disabled} value={draft.depositAt} onChange={e => draft.setDepositAt(e.target.value)} style={keepingInputStyle} />}</BarField>
    <label className={styles.hint}><input type="checkbox" checked={dateOnly} disabled={disabled}
      onChange={event => {
        draft.setDateOnly(event.target.checked);
        draft.setDepositAt(event.target.checked ? draft.depositAt.slice(0, 10) : draft.depositAt ? `${draft.depositAt}T12:00:00` : "");
      }} /> {t.dateOnly}</label>
    {draft.businessDate && draft.businessDate !== draft.depositAt.slice(0, 10) ? <p className={styles.hint} data-card-deposit-field="business-date-note">{t.businessDate(draft.businessDate)}</p> : null}
    <BarField label={`💵 ${t.depositAmount}`} required compact>{({ id }) => <input id={id} data-card-deposit-field="amount" required inputMode="numeric" autoComplete="off" disabled={disabled} value={formatLedgerAmountInput(draft.amount)} onChange={e => draft.setAmount(sanitizeLedgerAmountInput(e.target.value))} style={keepingInputStyle} />}</BarField>
    {draft.replay ? <>
      <p className={styles.hint}>{t.replayHint}</p>
      <BarField label={t.replayReason} required compact>{({ id }) => <input id={id} required maxLength={500} disabled={disabled} value={draft.replayReason} onChange={e => draft.setReplayReason(e.target.value)} style={keepingInputStyle} />}</BarField>
      {draft.preview ? <section className={styles.preview} aria-live="polite" aria-label={t.previewReplay}>
        {draft.preview.changes.map(change => <article key={change.reconciliationId ?? "new"}>
          <strong>{change.reconciliationId ? `#${change.reconciliationId}` : t.newDeposit} · {change.depositDate} · {money(change.depositAmount)}</strong>
          {([["before", t.previousAllocations], ["after", t.newAllocations]] as const).map(([key, label]) => change[key].length ? <div key={key}>
            <span>{label}</span><ul>{change[key].map(line => <li key={line.transactionId}>
              #{line.transactionId}{line.sourceType === "manual" ? ` · ${manualCardLabel[lang]}` : ""} · {money(line.allocatedAmount)}
            </li>)}</ul>
          </div> : null)}
        </article>)}
      </section> : null}
    </> : <section className={styles.preview} aria-live="polite" aria-label={t.autoPreview}>
      <strong>💡 {t.autoPreview}</strong>
      {sourcesError ? <p role="alert" className={styles.validation}>{t.readFailed} {sourcesError}</p>
      : !sources ? <p>{t.loading}</p>
      : !draft.amount ? <>
        <p>{t.autoPreviewHint}</p>
        <p>{t.availableOutstanding} {money(plan.availableOutstanding)}</p>
      </> : plan.error === "exceeds_outstanding" ? <p role="alert" className={styles.validation}>{t.insufficientOutstanding} ({t.availableOutstanding} {money(plan.availableOutstanding)})</p>
      : plan.error === "nothing_outstanding" ? <p role="alert" className={styles.validation}>{t.noEligibleSales}</p>
      : plan.error === "review_required" ? <p role="alert" className={styles.validation}>{plan.reviewReason === "legacy_unallocated_deposits" ? t.legacyBlocked : t.reviewRequired}</p>
      : plan.error ? <p role="alert" className={styles.validation}>{t.invalidAmount}</p>
      : <>
        <p>{draft.occurredAt} · {t.corporateBank}</p>
        <ol className={styles.previewRows}>{plan.rows.map(row => <li key={row.transactionId}>
          <div><time dateTime={row.businessDate}>{saleDateLabel(row.businessDate)}</time><span>{t.thisSettlement} <strong>{money(row.allocatedAmount)}</strong></span></div>
          {sources.sales?.find(sale => sale.id === row.transactionId)?.source_type === "manual" ? <div>{manualCardLabel[lang]}</div> : null}
          <div className={styles.previewBalance}>{money(row.outstandingBefore)} → {money(row.outstandingAfter)} · #{row.transactionId}</div>
        </li>)}</ol>
        <p className={styles.previewTotal}>{t.totalSettlement} <strong>{money(plan.totalAllocated)}</strong> = {t.actualDeposit}</p>
      </>}
    </section>}
    <BarField label={`📝 ${t.memo}`} compact>{({ id }) => <input id={id} data-card-deposit-field="memo" disabled={disabled} value={draft.memo} onChange={e => draft.setMemo(e.target.value)} style={keepingInputStyle} />}</BarField>
    <p className={styles.hint}>{t.checkpoint}</p>
    <button type="button" disabled={disabled || !draft.occurredAt || parseLedgerAmount(draft.amount) === null}
      className={styles.secondary} onClick={() => void draft.readPending()}>{t.checkResult}</button>
    {draft.lookupNotice ? <p role={draft.lookupNotice.alert ? "alert" : "status"} data-card-deposit-lookup
      className={draft.lookupNotice.alert ? styles.validation : styles.hint}>{draft.lookupNotice.text}</p> : null}
    {draft.evidence ? <CardDepositResult lang={lang} record={draft.evidence} showAllocations /> : null}
    {draft.error ? <p role="alert" className={styles.validation}>{draft.error}</p> : null}
  </div>;
}

export function CardDepositResult({ lang, record, showAllocations }: { lang: Lang; record: CardDepositEvidence; showAllocations?: boolean }) {
  const occurredAt = new Date(Date.parse(record.deposit.occurred_at) + 7 * 3_600_000).toISOString().slice(0, 19);
  return <section className={styles.preview} data-card-deposit-result>
    <p>{lang === "vi" ? "Quyết toán" : "정산"} #{record.id} · {lang === "vi" ? "Bút toán" : "전표"} #{record.deposit_transaction_id} · {record.status}</p>
    <p><time dateTime={record.deposit.occurred_at}>{occurredAt}+07:00</time> · {money(Number(record.deposit_amount))}</p>
    {record.deposit.source_key ? <p style={{ overflowWrap: "anywhere" }}>{record.deposit.source_key}</p> : null}
    <ul>{record.deposit.movements.map(move => <li key={move.id}>{move.fund_account?.display_name} · #{move.id} · {money(Number(move.amount))}</li>)}</ul>
    {showAllocations ? <ul>{record.lines.map(line => <li key={line.id}>#{line.pos_card_transaction_id} · {money(Number(line.allocated_gross_amount))}</li>)}</ul> : null}
    {record.audit ? <p>{lang === "vi" ? "Kiểm toán" : "감사"} #{record.audit.id} · #{record.audit.actor_user_id} · {record.audit.created_at}</p> : null}
  </section>;
}
