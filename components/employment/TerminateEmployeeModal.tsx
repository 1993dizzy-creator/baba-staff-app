"use client";

import { useState, type CSSProperties } from "react";
import PayrollModal from "@/components/payroll/PayrollModal";
import { isDateKey } from "@/lib/employment/eligibility";
import { ui } from "@/lib/styles/ui";

const text = {
  ko: {
    title: "퇴사 처리", close: "닫기", employee: "대상 직원", lastDay: "마지막 재직일 (급여 포함)",
    notice: "선택한 날까지 급여에 포함되고, 다음날부터 근태·급여 산정 대상에서 제외됩니다.",
    login: "저장하면 바로 앱을 사용할 수 없습니다. 마지막 근무의 퇴근 처리가 끝난 뒤 저장해주세요.",
    reason: "사유 (선택)", confirm: "{name} 님을 {date} 마지막 재직으로 퇴사 처리합니다.", save: "퇴사 처리", saving: "저장 중...",
    range: "입사일부터 오늘까지의 날짜를 선택해주세요.",
  },
  vi: {
    title: "Xử lý nghỉ việc", close: "Đóng", employee: "Nhân viên", lastDay: "Ngày làm việc cuối cùng (có tính lương)",
    notice: "Lương được tính đến hết ngày đã chọn. Từ ngày hôm sau sẽ không còn tính chấm công và lương.",
    login: "Sau khi lưu, nhân viên không thể dùng ứng dụng ngay. Vui lòng lưu sau khi đã chấm giờ ra của ca cuối.",
    reason: "Lý do (không bắt buộc)", confirm: "Xác nhận {name} nghỉ việc, ngày làm việc cuối cùng là {date}.", save: "Xử lý nghỉ việc", saving: "Đang lưu...",
    range: "Vui lòng chọn ngày từ ngày vào làm đến hôm nay.",
  },
};

export default function TerminateEmployeeModal({ name, hireDate, initialDate, today, isSaving, error, lang, onClose, onConfirm }: {
  name: string; hireDate: string | null; initialDate: string; today: string; isSaving: boolean; error: string;
  lang: "ko" | "vi"; onClose: () => void; onConfirm: (date: string, reason: string) => void;
}) {
  const t = text[lang];
  const allowed = (value: string) => isDateKey(value) && value <= today && (!hireDate || value >= hireDate);
  const [date, setDate] = useState(allowed(initialDate) ? initialDate : today);
  const [reason, setReason] = useState("");
  // The confirmation belongs to one date: choosing another date, or the same one again, asks again.
  const [confirmed, setConfirmed] = useState(false);
  const valid = allowed(date);
  const ready = valid && confirmed && !isSaving;
  return (
    <PayrollModal title={t.title} closeLabel={t.close} onClose={onClose} footer={(
      <div style={styles.actions}>
        <button type="button" style={styles.secondary} disabled={isSaving} onClick={onClose}>{t.close}</button>
        <button type="button" style={{ ...styles.primary, opacity: ready ? 1 : 0.45 }} disabled={!ready} onClick={() => onConfirm(date, reason.trim())}>{isSaving ? t.saving : t.save}</button>
      </div>
    )}>
      <div style={styles.field}><span style={styles.label}>{t.employee}</span><strong style={styles.name}>{name}</strong></div>
      <label style={styles.field}>
        <span style={styles.label}>{t.lastDay}</span>
        <input type="date" value={date} min={hireDate ?? undefined} max={today} disabled={isSaving} onChange={(event) => { setDate(event.target.value); setConfirmed(false); }} style={styles.input} />
        {!valid && <span style={styles.error}>{t.range}</span>}
      </label>
      <div style={styles.notice}><span>{t.notice}</span><span>{t.login}</span></div>
      <label style={styles.field}>
        <span style={styles.label}>{t.reason}</span>
        <input value={reason} maxLength={500} disabled={isSaving} onChange={(event) => setReason(event.target.value)} style={styles.input} />
      </label>
      {valid && <label style={styles.confirm}>
        <input type="checkbox" checked={confirmed} disabled={isSaving} onChange={(event) => setConfirmed(event.target.checked)} />
        <span>{t.confirm.replace("{name}", () => name).replace("{date}", date)}</span>
      </label>}
      {error && <div role="alert" style={styles.error}>{error}</div>}
    </PayrollModal>
  );
}

const button: CSSProperties = { minHeight: 44, padding: "8px 16px", borderRadius: 999, border: "1px solid #d1d5db", background: "#ffffff", color: "#374151", fontSize: 13, fontWeight: 800, cursor: "pointer" };
const styles = {
  actions: { display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 },
  secondary: button,
  primary: { ...button, border: "1px solid #b91c1c", background: "#b91c1c", color: "#ffffff" },
  field: { display: "grid", gap: 5, minWidth: 0 },
  label: { fontSize: 12, fontWeight: 800, color: "#374151" },
  name: { fontSize: 16, overflowWrap: "anywhere" },
  input: { ...ui.input, minWidth: 0, minHeight: 44, padding: "8px 10px", borderRadius: 9, fontSize: 16 },
  notice: { display: "grid", gap: 4, padding: "10px 12px", borderRadius: 9, background: "#f3f4f6", fontSize: 12, lineHeight: 1.5, color: "#374151" },
  confirm: { display: "flex", alignItems: "flex-start", gap: 8, minHeight: 44, boxSizing: "border-box", padding: "10px 12px", border: "1px solid #fecaca", borderRadius: 9, background: "#fef2f2", fontSize: 13, fontWeight: 700, lineHeight: 1.5, color: "#991b1b", overflowWrap: "anywhere", cursor: "pointer" },
  error: { fontSize: 12, fontWeight: 700, lineHeight: 1.5, color: "#b91c1c", overflowWrap: "anywhere" },
} satisfies Record<string, CSSProperties>;
