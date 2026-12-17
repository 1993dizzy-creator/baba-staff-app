"use client";

import { useState } from "react";
import styles from "./card-settlements.module.css";

const labels = {
  ko: {
    title: "수기 카드매출 검증", voucher: "원전표 번호", verify: "정산 대상 등록", withdraw: "검증 철회",
    evidence: "카드 단말기·가맹점 정산 근거 또는 확인한 시트 셀", reason: "검증 또는 철회 사유",
    sheetEvidence: "시트 차액 전표는 BABA-SHEET:YYYY-MM!셀 형식으로 입력하세요.",
    confirm: "근거를 확인했으며 기존 POS 매출과 별도입니다.",
    saved: "수기 카드매출 검증 상태를 저장했습니다.",
  },
  vi: {
    title: "Xác minh doanh thu thẻ nhập tay", voucher: "Số chứng từ gốc", verify: "Đưa vào quyết toán", withdraw: "Thu hồi xác minh",
    evidence: "Mã đối chiếu máy thẻ, đơn vị thanh toán hoặc ô bảng tính đã xác minh", reason: "Lý do xác minh hoặc thu hồi",
    sheetEvidence: "Với chứng từ chênh lệch bảng tính, nhập theo mẫu BABA-SHEET:YYYY-MM!ô.",
    confirm: "Đã đối chiếu chứng từ và xác nhận khoản thu riêng với doanh thu POS.",
    saved: "Đã lưu trạng thái xác minh doanh thu thẻ nhập tay.",
  },
};

export default function ManualCardSaleForm({ lang, onChanged }: { lang: "ko" | "vi"; onChanged: () => Promise<void> }) {
  const t = labels[lang];
  const [voucher, setVoucher] = useState("");
  const [evidence, setEvidence] = useState("");
  const [reason, setReason] = useState("");
  const [verified, setVerified] = useState(true);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  return <details className={styles.card}>
    <summary>{t.title}</summary>
    <form className={styles.formGrid} onSubmit={async event => {
      event.preventDefault();
      if (busy || (verified && !confirmed)) return;
      setBusy(true);
      setMessage("");
      try {
        const response = await fetch("/api/admin/ledger/card-settlements/manual-sales", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ transactionId: Number(voucher), verified, evidence, reason }),
        });
        const body = await response.json();
        if (!response.ok) throw new Error(body.code);
        setConfirmed(false);
        setMessage(t.saved);
        await onChanged();
      } catch (error) {
        setMessage((error as Error).message);
      } finally {
        setBusy(false);
      }
    }}>
      <label>{t.voucher} <input type="number" min={1} step={1} required value={voucher} disabled={busy} onChange={e => setVoucher(e.target.value)} className={styles.input} /></label>
      <fieldset disabled={busy}>
        <label><input type="radio" name="manual-card-action" checked={verified} onChange={() => setVerified(true)} /> {t.verify}</label>
        <label><input type="radio" name="manual-card-action" checked={!verified} onChange={() => setVerified(false)} /> {t.withdraw}</label>
      </fieldset>
      {verified ? <>
        <label>{t.evidence} <input required minLength={3} maxLength={200} value={evidence} disabled={busy} onChange={e => setEvidence(e.target.value)} className={styles.input} />
          <small>{t.sheetEvidence}</small>
        </label>
        <label><input type="checkbox" required checked={confirmed} disabled={busy} onChange={e => setConfirmed(e.target.checked)} /> {t.confirm}</label>
      </> : null}
      <label>{t.reason} <textarea required maxLength={500} value={reason} disabled={busy} onChange={e => setReason(e.target.value)} className={styles.input} /></label>
      <button className={styles.secondary} disabled={busy || (verified && !confirmed)}>{verified ? t.verify : t.withdraw}</button>
      {message ? <p role="status">{message}</p> : null}
    </form>
  </details>;
}
