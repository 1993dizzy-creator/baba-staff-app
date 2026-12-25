"use client";
// TNCN 표준 자격 확인 입력(직원 생성 화면·직원 상세 TNCN 모달 공용). 저장은 하지 않는다.
import { type CSSProperties } from "react";
import type { StandardTaxDraft } from "@/lib/payroll/standard-tax";

export default function StandardTaxFields({ draft, onChange, vi, allowEnrolled }: {
  draft: StandardTaxDraft; onChange: (draft: StandardTaxDraft) => void; vi: boolean;
  /** 직원 상세에서만: 보험이 이미 등록된 직원(신규 등록 시점에는 보험 설정이 있을 수 없다). */
  allowEnrolled: boolean;
}) {
  const check = (key: "resident" | "contractTerm" | "employeeBears", label: string) => <label style={s.check}>
    <input type="checkbox" style={s.box} checked={draft[key]} onChange={(event) => onChange({ ...draft, [key]: event.target.checked })} />
    <span style={s.text}>{label}</span>
  </label>;
  return <div role="group" aria-label={vi ? "Xác nhận TNCN tiêu chuẩn" : "TNCN 표준 자격 확인"} style={s.group}>
    {check("resident", vi ? "Đã xác nhận là cá nhân cư trú thuế tại Việt Nam" : "베트남 세무상 거주자임을 확인했습니다")}
    {check("contractTerm", vi ? "Đã xác nhận hợp đồng lao động từ 3 tháng trở lên" : "근로계약 기간이 3개월 이상임을 확인했습니다")}
    {check("employeeBears", vi ? "Đã xác nhận nhân viên tự chịu thuế TNCN" : "TNCN은 직원 부담임을 확인했습니다")}
    <label style={s.field}><span>{vi ? "Tình trạng bảo hiểm (tại tháng bắt đầu hợp đồng lương đầu tiên)" : "보험 상태 (첫 급여계약 적용월 기준)"}</span>
      <select style={s.input} value={draft.insurance} onChange={(event) => onChange({ ...draft, insurance: event.target.value as StandardTaxDraft["insurance"] })}>
        <option value="">{vi ? "Hãy chọn" : "선택하세요"}</option>
        <option value="not_enrolled">{vi ? "Đã xác nhận chưa tham gia" : "미가입 확인"}</option>
        {allowEnrolled ? <option value="enrolled">{vi ? "Đã tham gia (đã lưu cài đặt bảo hiểm)" : "가입 (보험 설정 등록됨)"}</option> : null}
      </select>
    </label>
    {allowEnrolled ? null : <span style={s.help}>{vi
      ? "Nếu nhân viên đã tham gia bảo hiểm, hãy chọn 'Xác nhận sau', lưu bảo hiểm trong thông tin nhân viên rồi xác nhận TNCN tại đó."
      : "보험 가입 직원은 '나중에 확인'으로 등록한 뒤, 직원 상세에서 보험을 먼저 저장하고 TNCN을 확인하세요."}</span>}
    <label style={s.field}><span>{vi ? "Số người phụ thuộc đã đăng ký (nhập 0 nếu không có)" : "등록된 부양가족 수 (없으면 0 입력)"}</span>
      <input style={s.input} inputMode="numeric" maxLength={4} value={draft.dependents} onChange={(event) => onChange({ ...draft, dependents: event.target.value.replace(/\D/g, "") })} />
    </label>
    <label style={s.field}><span>{vi ? "Tên kế toán/TNCN (họ tên đầy đủ trên bảng kế toán)" : "회계/TNCN 명의 (회계 명세서의 전체 이름)"}</span>
      <input style={s.input} maxLength={200} autoComplete="off" value={draft.accountingName} onChange={(event) => onChange({ ...draft, accountingName: event.target.value })} />
    </label>
  </div>;
}

const s = {
  group: { display: "grid", gap: 8, minWidth: 0 },
  check: { display: "flex", alignItems: "center", gap: 10, minHeight: 44, padding: "6px 10px", boxSizing: "border-box", border: "1px solid #e5e7eb", borderRadius: 10, background: "#fff", fontSize: 13, fontWeight: 700, color: "#111827", cursor: "pointer" },
  box: { flexShrink: 0, width: 20, height: 20, margin: 0 },
  text: { minWidth: 0, overflowWrap: "anywhere", lineHeight: 1.4 },
  field: { display: "grid", gap: 5, minWidth: 0, fontSize: 12, fontWeight: 700, color: "#374151", overflowWrap: "anywhere" },
  input: { width: "100%", minWidth: 0, minHeight: 44, boxSizing: "border-box", padding: "8px 10px", border: "1px solid #d1d5db", borderRadius: 10, background: "#fff", color: "#111827", fontSize: 14 },
  help: { fontSize: 11, lineHeight: 1.5, color: "#6b7280", overflowWrap: "anywhere" },
} satisfies Record<string, CSSProperties>;
