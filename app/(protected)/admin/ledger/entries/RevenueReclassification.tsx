"use client";

import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { primaryButtonStyle, secondaryButtonStyle } from "@/components/bar/keeping/KeepingUi";
import styles from "./entries.module.css";

type HistoryRow = {
  reclassificationId: number;
  status: "active" | "reversed";
  canReverse?: boolean;
  businessDate: string;
  recognitionMonth: string;
  salesAmount: number;
  paymentSwitchAmount: number;
  anchorSalesAmount?: number;
  remainingAmount: number;
  reconciliationDifference: number;
  transactionId: number;
  evidence: string;
  reason: string;
  createdAt?: string;
  reversedAt?: string | null;
  reversalReason?: string | null;
  linked?: { transactionId: number; salesAmount?: number; salesEvidence?: string; paymentSwitchAmount?: number }[];
};

type Detail = {
  transactionId: number;
  eligible: boolean;
  version: string;
  grossReceived: number;
  activeAllocated: number;
  originalType: string;
  businessDate: string;
  recognitionMonth: string;
  availableAmount: number;
  role: "anchor" | "linked" | null;
  linkedEligible: boolean;
  debitAmount: number;
  history: HistoryRow[];
  possiblePosDuplicates?: { receiptId?: number; transactionId?: number; businessDate: string; reference: string | null; amount: number }[];
};

type LinkDraft = { detail: Detail; sales: string; evidence: string };
type LinkedPayload = { transactionId: number; expectedVersion: string; salesAmount?: number; salesEvidence?: string };
type Mutation =
  | { action: "apply"; requestId: string; transactionId: number; expectedVersion: string; businessDate: string;
      salesAmount: number; paymentSwitchAmount: number; evidence: string; reason: string; linked: LinkedPayload[] }
  | { action: "reverse"; requestId: string; reclassificationId: number; reason: string };

const labels = {
  ko: {
    title: "매출 재분류", active: "현재 적용된 분류", gross: "원 입금액", allocated: "이미 배분된 금액",
    available: "배분 가능 금액", sales: "실제 매출 합계", anchorSales: "이 입금의 실제 매출", linkedSales: "연결 출금에 포함된 현금 매출",
    switch: "결제수단 전환 입금", anchorAllocated: "이 입금에 배분할 금액", remainder: "기존 분류 유지 잔액",
    date: "매출 영업일", recognition: "매출 인식월", evidence: "매출 증빙", reason: "재분류 사유",
    linked: "연결된 출금 거래", linkedId: "출금 거래 ID", link: "조회 및 연결", linkedEvidence: "연결 현금 매출 증빙",
    linkedHint: "출금 거래 ID를 조회하세요. 해당 거래에 별도 현금 매출이 포함된 경우 금액과 증빙을 입력하세요.",
    salesHint: "실제 매출 합계에는 이 입금의 매출과 연결 출금에 포함된 현금 매출을 모두 입력하세요.",
    remove: "제거", open: "재분류 입력", apply: "재분류 적용", history: "재분류 이력", reversed: "취소됨",
    reverse: "재분류 취소", reverseReason: "취소 사유", confirmReverse: "재분류 취소 확인", cancel: "닫기",
    working: "처리 중…", retry: "다시 조회", retryWrite: "같은 요청 다시 보내기",
    lookupFailed: "재분류 정보를 불러오지 못했습니다.", badLink: "연결할 수 있는 출금 거래가 아닙니다.",
    badAmounts: "실제 매출 합계, 연결 매출 및 배분 가능 금액을 확인하세요.",
    stale: "거래 상태가 바뀌었습니다. 갱신된 금액과 연결 거래를 확인하고 다시 제출하세요.",
    failed: "재분류 요청을 처리하지 못했습니다.", uncertain: "처리 결과를 확인하지 못했습니다. 같은 요청을 다시 보내 결과를 확인하세요.",
    applied: "매출 재분류를 적용했습니다.", undone: "매출 재분류를 취소했습니다.",
    refreshFailed: "저장했습니다. 화면을 새로고침하여 결과를 확인하세요.",
    posReview: "같은 영업일 POS 매출 확인", posCandidates: "금액이 일치하는 POS 후보입니다. 영수증과 매출 증빙을 대조하세요.",
    posEmpty: "같은 영업일에 금액이 일치하는 POS 후보가 없습니다.",
    debit: "실제 출금액", switchOut: "결제수단 전환 출금", linkedSwitch: "연결된 전환 출금 합계",
    linkedMismatch: "연결 출금과 해당 현금 매출의 합계는 전환 입금액 이하여야 합니다.",
    dateMismatch: "원거래와 같은 월의 영업일을 입력하세요.",
    anchor: "기준 입금 거래", recordedAt: "적용 시각", reversedAt: "취소 시각",
    reconciliation: "연결 거래 순잔액 (손익 제외)",
  },
  vi: {
    title: "Phân loại lại doanh thu", active: "Phân loại đang áp dụng", gross: "Tiền nhận ban đầu", allocated: "Số tiền đã phân bổ",
    available: "Số tiền có thể phân bổ", sales: "Tổng doanh thu thực tế", anchorSales: "Doanh thu từ khoản tiền nhận này", linkedSales: "Doanh thu tiền mặt trong giao dịch chi liên kết",
    switch: "Tiền nhận do đổi phương thức thanh toán", anchorAllocated: "Phân bổ từ khoản tiền nhận này", remainder: "Số dư giữ phân loại cũ",
    date: "Ngày kinh doanh của doanh thu", recognition: "Tháng ghi nhận doanh thu", evidence: "Bằng chứng doanh thu", reason: "Lý do phân loại lại",
    linked: "Giao dịch chi liên kết", linkedId: "Mã giao dịch chi", link: "Tra cứu và liên kết", linkedEvidence: "Bằng chứng doanh thu tiền mặt liên kết",
    linkedHint: "Tra cứu mã giao dịch chi. Nếu giao dịch có kèm doanh thu tiền mặt riêng, hãy nhập số tiền và bằng chứng.",
    salesHint: "Tổng doanh thu thực tế bao gồm doanh thu từ khoản tiền nhận này và doanh thu tiền mặt trong các giao dịch chi liên kết.",
    remove: "Gỡ", open: "Nhập phân loại lại", apply: "Áp dụng phân loại lại", history: "Lịch sử phân loại lại", reversed: "Đã hủy",
    reverse: "Hủy phân loại lại", reverseReason: "Lý do hủy", confirmReverse: "Xác nhận hủy phân loại lại", cancel: "Đóng",
    working: "Đang xử lý…", retry: "Tra cứu lại", retryWrite: "Gửi lại cùng yêu cầu",
    lookupFailed: "Không thể tải thông tin phân loại lại.", badLink: "Giao dịch chi này không đủ điều kiện liên kết.",
    badAmounts: "Hãy kiểm tra tổng doanh thu thực tế, doanh thu liên kết và số tiền có thể phân bổ.",
    stale: "Trạng thái giao dịch đã thay đổi. Hãy kiểm tra số tiền và các giao dịch liên kết đã cập nhật rồi gửi lại.",
    failed: "Không thể xử lý yêu cầu phân loại lại.", uncertain: "Chưa xác nhận được kết quả. Hãy gửi lại cùng yêu cầu để kiểm tra.",
    applied: "Đã áp dụng phân loại lại doanh thu.", undone: "Đã hủy phân loại lại doanh thu.",
    refreshFailed: "Đã lưu. Hãy tải lại trang để xem kết quả.",
    posReview: "Đối chiếu doanh thu POS cùng ngày kinh doanh",
    posCandidates: "Các mục POS có số tiền trùng khớp. Hãy đối chiếu hóa đơn và bằng chứng doanh thu.",
    posEmpty: "Không tìm thấy mục POS có số tiền trùng khớp trong cùng ngày kinh doanh.",
    debit: "Tiền thực chi", switchOut: "Tiền chi do đổi phương thức thanh toán", linkedSwitch: "Tổng tiền chi chuyển đổi đã liên kết",
    linkedMismatch: "Tổng tiền chi liên kết và doanh thu tiền mặt đi kèm phải nằm trong số tiền nhận do đổi phương thức.",
    dateMismatch: "Hãy nhập ngày kinh doanh trong cùng tháng với giao dịch gốc.",
    anchor: "Giao dịch nhận tiền gốc", recordedAt: "Thời gian áp dụng", reversedAt: "Thời gian hủy",
    reconciliation: "Số dư ròng của nhóm giao dịch (ngoài lãi lỗ)",
  },
};

const endpoint = (id: number) => `/api/admin/ledger/transactions/${id}/revenue-reclassification`;
const formatter = new Intl.NumberFormat("vi-VN");
const money = (amount: number) => `${formatter.format(amount)} ₫`;

function wholeAmount(value: string, optional = false): number {
  if (value === "" && optional) return 0;
  const amount = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(amount) ? amount : NaN;
}

async function readDetail(id: number, signal?: AbortSignal): Promise<Detail | null> {
  const response = await fetch(endpoint(id), { cache: "no-store", signal });
  if ([401, 403, 404].includes(response.status)) return null;
  const body = await response.json();
  if (!response.ok || body.ok !== true) throw new Error("DETAIL_FAILED");
  if (body.available === false) return null;
  const detail: Detail = body.detail;
  if (body.available !== true || detail?.transactionId !== id || !Array.isArray(detail.history)) {
    throw new Error("DETAIL_INVALID");
  }
  return detail;
}

function isLinkedDebit(detail: Detail | null): detail is Detail {
  return !!detail?.version && detail.linkedEligible === true && detail.debitAmount > 0;
}

function canApply(detail: Detail | null): detail is Detail & { eligible: true } {
  return !!detail?.version && detail.eligible && detail.role !== "linked" && detail.availableAmount > 0;
}

function canReverse(row: HistoryRow) {
  return row.status === "active" && row.canReverse === true && Number.isSafeInteger(row.reclassificationId);
}

export default function RevenueReclassification({
  transactionId, lang, blocked, onSavingChange, onSaved,
}: {
  transactionId: number;
  lang: "ko" | "vi";
  blocked: boolean;
  onSavingChange: (saving: boolean) => void;
  onSaved: (message: string) => Promise<void>;
}) {
  const t = labels[lang];
  const titleId = useId();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadKey, setLoadKey] = useState(0);
  const [editing, setEditing] = useState(false);
  const [businessDate, setBusinessDate] = useState("");
  const [sales, setSales] = useState("");
  const [paymentSwitch, setPaymentSwitch] = useState("0");
  const [evidence, setEvidence] = useState("");
  const [reason, setReason] = useState("");
  const [linkId, setLinkId] = useState("");
  const [linked, setLinked] = useState<LinkDraft[]>([]);
  const [reverseId, setReverseId] = useState<number | null>(null);
  const [reverseReason, setReverseReason] = useState("");
  const [error, setError] = useState("");
  const [linkError, setLinkError] = useState("");
  const [busy, setBusy] = useState(false);
  const [lookup, setLookup] = useState(false);
  const [pending, setPending] = useState<Mutation | null>(null);
  const writeLock = useRef(false);
  const linkLookup = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    readDetail(transactionId, controller.signal).then(result => {
      if (!controller.signal.aborted) {
        setDetail(result);
        setLoadFailed(false);
      }
    }).catch(() => {
      if (!controller.signal.aborted) setLoadFailed(true);
    });
    return () => {
      controller.abort();
      linkLookup.current?.abort();
    };
  }, [transactionId, loadKey]);

  const salesAmount = wholeAmount(sales);
  const paymentSwitchAmount = wholeAmount(paymentSwitch, true);
  const splitAllowed = detail?.originalType !== "income";
  const sourceMonth = detail?.businessDate.slice(0, 7) ?? "";
  const firstDay = `${sourceMonth}-01`;
  const [year, month] = sourceMonth.split("-").map(Number);
  const lastDay = `${sourceMonth}-${new Date(Date.UTC(year, month, 0)).getUTCDate()}`;
  const parsedBusinessDate = new Date(`${businessDate}T00:00:00Z`);
  const dateValid = /^\d{4}-\d{2}-\d{2}$/.test(businessDate) && businessDate >= firstDay && businessDate <= lastDay &&
    Number.isFinite(parsedBusinessDate.getTime()) && parsedBusinessDate.toISOString().slice(0, 10) === businessDate;
  const linkedSales = linked.reduce((sum, link) => sum + wholeAmount(link.sales, true), 0);
  const linkedSwitch = linked.reduce((sum, link) => sum + link.detail.debitAmount, linkedSales);
  const linksValid = linkedSwitch <= paymentSwitchAmount;
  const anchorSales = salesAmount - linkedSales;
  const anchorAllocated = anchorSales + paymentSwitchAmount;
  const amountsSet = Number.isSafeInteger(anchorAllocated) && anchorSales >= 0;
  const amountsValid = amountsSet && salesAmount > 0 && anchorAllocated > 0 &&
    anchorAllocated <= (detail?.availableAmount ?? 0);

  async function addLink() {
    const id = wholeAmount(linkId);
    if (lookup || linkLookup.current || blocked || busy || pending) return;
    setLinkError("");
    if (!id || id === transactionId || linked.length >= 8 || linked.some(link => link.detail.transactionId === id)) {
      setLinkError(t.badLink);
      return;
    }
    const controller = new AbortController();
    linkLookup.current = controller;
    setLookup(true);
    try {
      const result = await readDetail(id, controller.signal);
      if (controller.signal.aborted) return;
      if (!isLinkedDebit(result) || result.businessDate.slice(0, 7) !== detail?.businessDate.slice(0, 7)) {
        setLinkError(t.badLink);
        return;
      }
      setLinked(previous => [...previous, { detail: result, sales: "", evidence: "" }]);
      setLinkId("");
    } catch {
      if (!controller.signal.aborted) setLinkError(t.lookupFailed);
    } finally {
      linkLookup.current = null;
      if (!controller.signal.aborted) setLookup(false);
    }
  }

  function editLink(id: number, change: Partial<Pick<LinkDraft, "sales" | "evidence">>) {
    setLinked(previous => previous.map(link => link.detail.transactionId === id ? { ...link, ...change } : link));
    setError("");
  }

  async function write(body: Mutation) {
    setPending(body);
    let response: Response;
    let result;
    try {
      response = await fetch(endpoint(transactionId), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      result = await response.json();
    } catch {
      setError(t.uncertain);
      return;
    }
    if (response.status >= 500 && result?.code !== "RECLASSIFICATION_MIGRATION_REQUIRED") {
      setError(t.uncertain);
      return;
    }
    setPending(null);
    if (!response.ok || result?.ok !== true) {
      setError(`${t.failed}${typeof result?.code === "string" ? ` (${result.code})` : ""}`);
      return;
    }

    setEditing(false);
    setReverseId(null);
    setReverseReason("");
    setLinked([]);
    setLinkId("");
    setLinkError("");
    setSales("");
    setPaymentSwitch("0");
    setEvidence("");
    setReason("");
    const message = body.action === "apply" ? t.applied : t.undone;
    const [newDetail, entries] = await Promise.allSettled([
      readDetail(transactionId),
      onSaved(message),
    ]);
    if (newDetail.status === "fulfilled" && newDetail.value) {
      setDetail(newDetail.value);
    } else {
      setDetail(null);
      setLoadFailed(true);
    }
    if (newDetail.status === "rejected" || !newDetail.value || entries.status === "rejected") {
      setError(t.refreshFailed);
    }
  }

  async function submit(action: Mutation["action"]) {
    if (writeLock.current || blocked || lookup) return;
    writeLock.current = true;
    onSavingChange(true);
    setBusy(true);
    setError("");
    try {
      if (pending) {
        await write(pending);
        return;
      }
      if (action === "reverse") {
        if (!reverseReason.trim() || reverseId === null) return;
        const latest = await readDetail(transactionId);
        setDetail(latest);
        if (!latest?.history.some(row => row.reclassificationId === reverseId && canReverse(row))) {
          setReverseId(null);
          setError(t.stale);
          return;
        }
        await write({ action, requestId: crypto.randomUUID(), reclassificationId: reverseId, reason: reverseReason.trim() });
        return;
      }
      if (!canApply(detail) || !dateValid || !amountsValid || !linksValid || !reason.trim() || !evidence.trim() ||
        linked.some(link => wholeAmount(link.sales, true) > 0 && !link.evidence.trim())) return;

      const [latest, ...latestLinks] = await Promise.all([
        readDetail(transactionId),
        ...linked.map(link => readDetail(link.detail.transactionId)),
      ]);
      const checkedLinks = linked.flatMap((link, index) => {
        const current = latestLinks[index];
        return isLinkedDebit(current) ? [{ ...link, detail: current }] : [];
      });
      setDetail(latest);
      setLinked(checkedLinks);
      if (!canApply(latest) || latest.version !== detail.version || latest.availableAmount !== detail.availableAmount ||
        latest.businessDate !== detail.businessDate ||
        checkedLinks.length !== linked.length || checkedLinks.some((link, index) =>
          link.detail.version !== linked[index].detail.version || link.detail.debitAmount !== linked[index].detail.debitAmount ||
          link.detail.businessDate !== linked[index].detail.businessDate
        )) {
        if (!canApply(latest)) setEditing(false);
        setError(t.stale);
        return;
      }
      await write({
        action, requestId: crypto.randomUUID(), transactionId, expectedVersion: latest.version,
        businessDate, salesAmount, paymentSwitchAmount, evidence: evidence.trim(), reason: reason.trim(),
        linked: checkedLinks.map(link => {
          const amount = wholeAmount(link.sales, true);
          return {
            transactionId: link.detail.transactionId, expectedVersion: link.detail.version,
            ...(amount > 0 ? { salesAmount: amount, salesEvidence: link.evidence.trim() } : {}),
          };
        }),
      });
    } catch {
      setError(t.lookupFailed);
    } finally {
      writeLock.current = false;
      setBusy(false);
      onSavingChange(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>, action: Mutation["action"]) {
    event.preventDefault();
    void submit(action);
  }

  const active = detail?.history.filter(row => row.status === "active") ?? [];
  const editable = canApply(detail);
  if (!editable && !detail?.history.length && !loadFailed && !error && !pending) return null;
  const locked = blocked || busy || !!pending;

  return (
    <section className={styles.revenueSection} aria-labelledby={titleId} aria-busy={busy || lookup}>
      <h3 id={titleId}>{t.title}</h3>
      {active.length > 0 && <div className={styles.revenueEffective}>
        <strong>{t.active}</strong>
        {active.map(row => {
          const leg = detail?.role === "linked" ? row.linked?.find(link => link.transactionId === transactionId) : undefined;
          return <div key={row.reclassificationId}>
            {leg ? <>
              <span>{t.anchor} #{row.transactionId}</span>
              <span>{t.linkedSales} {money(leg.salesAmount ?? 0)}</span>
              <span>{t.switchOut} {money(leg.paymentSwitchAmount ?? 0)}</span>
            </> : <>
              <span>{t.sales} {money(row.salesAmount)}</span>
              {row.anchorSalesAmount !== undefined && row.anchorSalesAmount !== row.salesAmount &&
                <span>{t.anchorSales} {money(row.anchorSalesAmount)}</span>}
              <span>{t.switch} {money(row.paymentSwitchAmount)}</span>
              <span>{t.remainder} {money(row.remainingAmount)}</span>
            </>}
            {!!row.linked?.length && <span>{t.reconciliation} {money(row.reconciliationDifference)}</span>}
            <span>{t.date} {row.businessDate}</span>
            <span>{t.recognition} {row.recognitionMonth.slice(0, 7)}</span>
          </div>;
        })}
      </div>}
      {active.length > 0 && detail?.possiblePosDuplicates && <div className={styles.revenuePosReview}>
        <strong>{t.posReview}</strong>
        <p>{detail.possiblePosDuplicates.length ? t.posCandidates : t.posEmpty}</p>
        {!!detail.possiblePosDuplicates.length && <ul>{detail.possiblePosDuplicates.map(candidate =>
          <li key={`${candidate.transactionId ?? ""}:${candidate.receiptId ?? candidate.reference}:${candidate.businessDate}:${candidate.amount}`}>
            {candidate.businessDate} · {candidate.reference || (candidate.receiptId ? `#${candidate.receiptId}` : "—")} · {money(candidate.amount)}
            {candidate.transactionId != null ? ` · #${candidate.transactionId}` : ""}
          </li>)}</ul>}
      </div>}
      {editable && !editing && reverseId === null && !pending &&
        <button type="button" style={secondaryButtonStyle} disabled={blocked} onClick={() => {
          setBusinessDate(detail.businessDate);
          setEditing(true);
          setError("");
        }}>{t.open}</button>}
      {editable && editing && <form className={styles.revenueForm} onSubmit={event => handleSubmit(event, "apply")}>
        <fieldset disabled={locked}>
          <div className={styles.revenueBreakdown}>
            <span>{t.gross} <b>{money(detail.grossReceived)}</b></span>
            <span>{t.allocated} <b>{money(detail.activeAllocated)}</b></span>
            <span>{t.available} <b>{money(detail.availableAmount)}</b></span>
          </div>
          <label>{t.date}<input type="date" min={firstDay} max={lastDay} required value={businessDate} onChange={event => setBusinessDate(event.target.value)} /></label>
          {!dateValid && <p role="status">{t.dateMismatch}</p>}
          <p>{t.recognition} <b>{detail.recognitionMonth.slice(0, 7)}</b></p>
          <div className={styles.revenueInputs}>
            <label>{t.sales}<input inputMode="numeric" pattern="[0-9]+" required value={sales} onChange={event => setSales(event.target.value)} /></label>
            {splitAllowed && <label>{t.switch}<input inputMode="numeric" pattern="[0-9]*" value={paymentSwitch} onChange={event => setPaymentSwitch(event.target.value)} /></label>}
          </div>
          {splitAllowed && <p>{t.salesHint}</p>}
          <label><span id={`${titleId}-evidence`}>{t.evidence}</span><textarea aria-labelledby={`${titleId}-evidence`} required rows={2} maxLength={1000} value={evidence} onChange={event => setEvidence(event.target.value)} /></label>
          <label><span id={`${titleId}-reason`}>{t.reason}</span><textarea aria-labelledby={`${titleId}-reason`} required rows={2} maxLength={500} value={reason} onChange={event => setReason(event.target.value)} /></label>
          {splitAllowed && <fieldset className={styles.revenueLinks} disabled={lookup}>
            <legend>{t.linked}</legend>
            <p>{t.linkedHint}</p>
            <div className={styles.revenueLinkLookup}>
              <label>{t.linkedId}<input inputMode="numeric" value={linkId} onChange={event => setLinkId(event.target.value)}
                onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void addLink(); } }} /></label>
              <button type="button" style={secondaryButtonStyle} disabled={!linkId.trim() || linked.length >= 8} onClick={() => void addLink()}>{lookup ? t.working : t.link}</button>
            </div>
            {linkError && <p role="alert" className={styles.error}>{linkError}</p>}
            {linked.map(link => {
              const id = link.detail.transactionId;
              return <fieldset key={id} className={styles.revenueLinks}>
                <legend>#{id} · {link.detail.businessDate}</legend>
                <p>{t.debit} <b>{money(link.detail.debitAmount)}</b></p>
                <label>{t.linkedSales}<input inputMode="numeric" pattern="[0-9]*" value={link.sales} onChange={event => editLink(id, { sales: event.target.value })} /></label>
                {wholeAmount(link.sales, true) > 0 && <label><span id={`${titleId}-evidence-${id}`}>{t.linkedEvidence}</span><textarea aria-labelledby={`${titleId}-evidence-${id}`} required rows={2} maxLength={1000} value={link.evidence} onChange={event => editLink(id, { evidence: event.target.value })} /></label>}
                <button type="button" style={secondaryButtonStyle} onClick={() => setLinked(previous => previous.filter(row => row.detail.transactionId !== id))}>{t.remove}</button>
              </fieldset>;
            })}
          </fieldset>}
          <dl className={styles.revenueBreakdown} aria-live="polite">
            <div><dt>{t.sales}</dt><dd>{Number.isSafeInteger(salesAmount) ? money(salesAmount) : "—"}</dd></div>
            {linked.length > 0 && <>
              <div><dt>{t.linkedSales}</dt><dd>{Number.isSafeInteger(linkedSales) ? money(linkedSales) : "—"}</dd></div>
              <div><dt>{t.anchorSales}</dt><dd>{amountsSet ? money(anchorSales) : "—"}</dd></div>
              <div><dt>{t.linkedSwitch}</dt><dd>{Number.isSafeInteger(linkedSwitch) ? money(linkedSwitch) : "—"}</dd></div>
            </>}
            <div><dt>{t.switch}</dt><dd>{Number.isSafeInteger(paymentSwitchAmount) ? money(paymentSwitchAmount) : "—"}</dd></div>
            <div><dt>{t.anchorAllocated}</dt><dd>{amountsSet ? money(anchorAllocated) : "—"}</dd></div>
            <div><dt>{t.remainder}</dt><dd>{amountsSet ? money(detail.availableAmount - anchorAllocated) : "—"}</dd></div>
            {linked.length > 0 && <div><dt>{t.reconciliation}</dt><dd>
              {amountsValid && linksValid ? money(detail.grossReceived - anchorAllocated + paymentSwitchAmount - linkedSwitch) : "—"}
            </dd></div>}
          </dl>
          {sales && !amountsValid && <p role="status">{t.badAmounts}</p>}
          {linked.length > 0 && !linksValid && <p role="status">{t.linkedMismatch}</p>}
          <div className={styles.revenueActions}>
            <button type="button" style={secondaryButtonStyle} disabled={lookup} onClick={() => { setEditing(false); setError(""); }}>{t.cancel}</button>
            <button type="submit" style={primaryButtonStyle} disabled={lookup || !dateValid || !amountsValid || !linksValid || !reason.trim() || !evidence.trim()}>{busy ? t.working : t.apply}</button>
          </div>
        </fieldset>
      </form>}
      {!!detail?.history.length && <details className={styles.revenueHistory}>
        <summary>{t.history} ({detail.history.length})</summary>
        {detail.history.map(row => <article key={row.reclassificationId}>
          <strong>#{row.reclassificationId} · {row.businessDate} · {row.status === "active" ? t.active : t.reversed}</strong>
          <span>{t.recognition} {row.recognitionMonth.slice(0, 7)}</span>
          {row.createdAt && <span>{t.recordedAt} <time dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString(lang === "ko" ? "ko-KR" : "vi-VN", { timeZone: "Asia/Bangkok" })}</time></span>}
          <span>{t.sales} {money(row.salesAmount)} · {t.switch} {money(row.paymentSwitchAmount)}</span>
          {!!row.linked?.length && <span>{t.remainder} {money(row.remainingAmount)} · {t.reconciliation} {money(row.reconciliationDifference)}</span>}
          <p>{t.evidence} · {row.evidence}</p>
          <p>{t.reason} · {row.reason}</p>
          {!!row.linked?.length && <ul>{row.linked.map(link => <li key={link.transactionId}>
            #{link.transactionId}{link.salesAmount ? ` · ${t.linkedSales} ${money(link.salesAmount)} · ${link.salesEvidence ?? ""}` : ""}
          </li>)}</ul>}
          {row.reversalReason && <p>{t.reverseReason} · {row.reversalReason}</p>}
          {row.reversedAt && <span>{t.reversedAt} <time dateTime={row.reversedAt}>{new Date(row.reversedAt).toLocaleString(lang === "ko" ? "ko-KR" : "vi-VN", { timeZone: "Asia/Bangkok" })}</time></span>}
          {!editing && reverseId === null && canReverse(row) &&
            <button type="button" style={secondaryButtonStyle} disabled={locked} onClick={() => {
              setReverseId(row.reclassificationId);
              setReverseReason("");
              setError("");
            }}>{t.reverse}</button>}
          {reverseId === row.reclassificationId && <form className={styles.revenueForm} onSubmit={event => handleSubmit(event, "reverse")}>
            <fieldset disabled={locked}>
              <label><span id={`${titleId}-reverse-reason`}>{t.reverseReason}</span><textarea aria-labelledby={`${titleId}-reverse-reason`} required rows={2} maxLength={500} value={reverseReason} onChange={event => setReverseReason(event.target.value)} /></label>
              <div className={styles.revenueActions}>
                <button type="button" style={secondaryButtonStyle} onClick={() => setReverseId(null)}>{t.cancel}</button>
                <button type="submit" style={primaryButtonStyle} disabled={!reverseReason.trim()}>{busy ? t.working : t.confirmReverse}</button>
              </div>
            </fieldset>
          </form>}
        </article>)}
      </details>}
      {loadFailed && <div className={styles.revenueActions}>
        <p role="alert" className={styles.error}>{t.lookupFailed}</p>
        <button type="button" style={secondaryButtonStyle} onClick={() => setLoadKey(value => value + 1)}>{t.retry}</button>
      </div>}
      {error && <p className={styles.error} role="alert">{error}</p>}
      {pending && <button type="button" style={primaryButtonStyle} disabled={blocked || busy} onClick={() => void submit(pending.action)}>{busy ? t.working : t.retryWrite}</button>}
    </section>
  );
}
