import type { CSSProperties } from "react";
import { buildPayrollStatusTotals, type PayrollStatusAmounts } from "@/lib/payroll/payroll-dashboard";
import { formatVnd } from "@/lib/payroll/payroll-page-money";

const copy = {
  ko: { title: "종료 월 금액 구분", expected: "APP 예상", confirmed: "회계 확정", paid: "실제 지급", people: "명", none: "—",
    employeeInsurance: "직원 보험", employeePit: "직원 TNCN", net: "실수령", employerInsurance: "회사 보험", companyPit: "회사 TNCN", companyCost: "총인건비(식대 제외)",
    undetermined: (insurance: number, tax: number) => `APP 예상 합계에는 ${[insurance ? `보험 미등록 ${insurance}명` : "", tax ? `TNCN 미확정 ${tax}명` : ""].filter(Boolean).join(" · ")}의 공제가 빠져 있습니다. 확정된 0원이 아닙니다.`,
    partial: "회계 확정·실제 지급은 표시된 인원만의 합계입니다. 총인건비에는 법인장 보험비가 포함됩니다." },
  vi: { title: "Phân biệt số tiền tháng đã kết thúc", expected: "APP dự kiến", confirmed: "Kế toán chốt", paid: "Thực chi", people: " người", none: "—",
    employeeInsurance: "BH nhân viên", employeePit: "TNCN nhân viên", net: "Thực nhận", employerInsurance: "BH công ty", companyPit: "TNCN công ty", companyCost: "Tổng nhân sự (không gồm ăn ca)",
    undetermined: (insurance: number, tax: number) => `Tổng APP dự kiến chưa có khoản trừ của ${[insurance ? `${insurance} người chưa đăng ký BH` : "", tax ? `${tax} người chưa rõ TNCN` : ""].filter(Boolean).join(" · ")}. Đây không phải số 0₫ đã chốt.`,
    partial: "Số kế toán chốt và thực chi chỉ cộng số người đã ghi. Tổng nhân sự gồm BH giám đốc." },
};
const ROWS = ["employeeInsurance", "employeePit", "net", "employerInsurance", "companyPit", "companyCost"] as const satisfies readonly (keyof PayrollStatusAmounts)[];

/** 이미 읽은 급여 화면 데이터만 쓴다. 급여를 다시 계산하거나 장부·배치 금액을 바꾸지 않는다. */
export function PayrollStatusTotals({ lang, ...input }: Parameters<typeof buildPayrollStatusTotals>[0] & { lang: "ko" | "vi" }) {
  const t = copy[lang];
  const totals = buildPayrollStatusTotals(input);
  const columns = [
    { label: t.expected, count: totals.target, amounts: totals.expected },
    { label: t.confirmed, count: totals.confirmedCount, amounts: totals.confirmed },
    { label: t.paid, count: totals.paidCount, amounts: totals.paid },
  ];
  return <section style={s.card} data-testid="payroll-status-totals">
    <b style={s.title}>{t.title}</b>
    <div role="table" aria-label={t.title} style={s.table}>
      <div role="row" style={s.row}>{columns.map(column => <span key={column.label} role="columnheader" style={s.head}>{column.label}<br />{column.count}{t.people}</span>)}</div>
      {ROWS.map(key => <div key={key} role="row" style={{ ...s.row, ...(key === "net" || key === "companyCost" ? s.strong : {}) }}>
        <span role="rowheader" style={s.label}>{t[key]}</span>
        {columns.map(column => <span key={column.label} role="cell" style={s.amount}>{column.amounts ? formatVnd(column.amounts[key]) : t.none}</span>)}
      </div>)}
    </div>
    {totals.insuranceUnregistered || totals.taxUndetermined ? <small role="note" style={s.warning}>{t.undetermined(totals.insuranceUnregistered, totals.taxUndetermined)}</small> : null}
    <small style={s.help}>{t.partial}</small>
  </section>;
}

const s = {
  card: { display: "grid", gap: 7, minWidth: 0, boxSizing: "border-box", padding: 12, border: "1px solid #cbd5e1", borderRadius: 12, background: "#fff" },
  title: { fontSize: 12.5, color: "#334155" },
  table: { display: "grid", minWidth: 0 },
  row: { display: "grid", gridTemplateColumns: "repeat(3,minmax(0,1fr))", gap: "2px 4px", padding: "6px 0", borderBottom: "1px solid #e5e7eb" },
  strong: { fontWeight: 900 },
  head: { fontSize: 10.5, fontWeight: 900, color: "#475569", textAlign: "right", lineHeight: 1.35 },
  label: { gridColumn: "1 / -1", fontSize: 10.5, color: "#475569" },
  amount: { fontSize: 11, textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" },
  warning: { padding: "6px 7px", borderRadius: 8, background: "#fffbeb", color: "#92400e", fontSize: 10.5, lineHeight: 1.4 },
  help: { color: "#64748b", fontSize: 10, lineHeight: 1.4 },
} satisfies Record<string, CSSProperties>;
