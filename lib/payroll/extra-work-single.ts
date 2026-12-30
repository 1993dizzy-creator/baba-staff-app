import { formatVietnamTime } from "../common/business-time.ts";
import { extraWorkDialogText } from "../text/extra-work-review.ts";
import { vietnamPayrollMonth } from "./payment-period.ts";

/** One extra work as the payroll month and the notification reviews both have it. */
export type SingleExtraWorkRow = { attendanceRecordId: number; userId: number; businessDate: string; checkInAt: string; checkOutAt: string;
  candidateMinutes: number; sourceHash: string; status: string };
type Rows = readonly (SingleExtraWorkRow & { decision?: unknown; decisionId?: number | null; paid?: boolean })[];
/** What decideExtraWork sends for it. */
export type SingleExtraWork = SingleExtraWorkRow & { month: string; decisionId: null };

/** The only extra work of an employee in this month, when its times and minutes are known: what the row shows. It says nothing about who may approve it. */
export function shownExtraWork(rows: Rows, month: string): Rows[number] | null {
  if (rows.length !== 1) return null;
  const [row] = rows;
  return /^\d{4}-\d{2}-\d{2}$/.test(row.businessDate) && row.businessDate.slice(0, 7) === month && Date.parse(row.checkOutAt) > Date.parse(row.checkInAt)
    && Number.isSafeInteger(row.candidateMinutes) && row.candidateMinutes > 0 ? row : null;
}

/**
 * BABA-NOTIFICATION-11-B3-C-PAYROLL-UX: the only extra work that may be approved without opening the review window: of the
 * current payroll month, which is not closed yet, decided for the first time, with every value that the administrator
 * sees and the server compares. Anything else (a closed month, several, to decide again, incomplete) is null and is
 * decided in the window.
 */
export function singleExtraWork(rows: Rows, month: string, now: Date = new Date()): SingleExtraWork | null {
  const row = shownExtraWork(rows, month);
  if (!row || month !== vietnamPayrollMonth(now) || row.status !== "review_required" || row.decision || (row.decisionId ?? null) !== null || row.paid === true
    || !Number.isSafeInteger(row.attendanceRecordId) || !/^[0-9a-f]{64}$/.test(row.sourceHash)) return null;
  const { attendanceRecordId, userId, businessDate, checkInAt, checkOutAt, candidateMinutes, sourceHash, status } = row;
  return { attendanceRecordId, userId, businessDate, checkInAt, checkOutAt, candidateMinutes, sourceHash, status, month, decisionId: null };
}

/** "12/26 · 15:56~01:36" (the business day, so a shift past midnight keeps its own; also its two parts) and "추가근무 +36분", with "재검토" for one to decide again. */
export function singleExtraWorkText(work: SingleExtraWorkRow, lang: "ko" | "vi"): { when: string; date: string; time: string; amount: string } {
  const [, month, day] = work.businessDate.split("-").map(Number);
  const t = extraWorkDialogText[lang];
  const date = lang === "vi" ? `${day}/${month}` : `${month}/${day}`;
  const time = `${formatVietnamTime(work.checkInAt)}~${formatVietnamTime(work.checkOutAt)}`;
  return {
    when: `${date} · ${time}`, date, time,
    amount: `${t.extra(t.duration(work.candidateMinutes))}${work.status === "stale" ? ` (${t.stale})` : ""}`,
  };
}
