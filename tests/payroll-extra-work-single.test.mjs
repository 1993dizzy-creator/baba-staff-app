import assert from "node:assert/strict";
import test from "node:test";
import { singleExtraWork, singleExtraWorkText } from "../lib/payroll/extra-work-single.ts";

const row = (extra = {}) => ({ attendanceRecordId: 1, userId: 7, businessDate: "2026-12-26", checkInAt: "2026-12-26T08:56:00Z", checkOutAt: "2026-12-26T18:36:00Z",
  candidateMinutes: 36, sourceHash: "a".repeat(64), status: "review_required", decision: null, ...extra });
const text = (extra, lang = "ko") => singleExtraWorkText(singleExtraWork([row(extra)], "2026-12"), lang);

test("the business day, the real times past midnight and up to 03:00, and the minutes", () => {
  assert.deepEqual(text(), { when: "12/26 · 15:56~01:36", amount: "추가근무 +36분" });
  assert.deepEqual(text({}, "vi"), { when: "26/12 · 15:56~01:36", amount: "Làm thêm +36 phút" });
  assert.deepEqual(text({ checkOutAt: "2026-12-26T17:00:00Z" }).when, "12/26 · 15:56~00:00");
  // The last day of a month, out at 03:00 of the next one: still that day and that payroll month.
  assert.deepEqual(text({ businessDate: "2026-12-31", checkInAt: "2026-12-31T11:00:00Z", checkOutAt: "2026-12-31T20:00:00Z", candidateMinutes: 120 }), { when: "12/31 · 18:00~03:00", amount: "추가근무 +2시간" });
  assert.equal(text({ candidateMinutes: 90 }).amount, "추가근무 +1시간 30분");
});

test("sent with the values shown and no earlier decision", () => {
  assert.deepEqual(singleExtraWork([row()], "2026-12"), { attendanceRecordId: 1, userId: 7, businessDate: "2026-12-26", checkInAt: "2026-12-26T08:56:00Z",
    checkOutAt: "2026-12-26T18:36:00Z", candidateMinutes: 36, sourceHash: "a".repeat(64), status: "review_required", month: "2026-12", decisionId: null });
});

test("anything else is decided in the window", () => {
  for (const rows of [[], [row(), row({ attendanceRecordId: 2 })]]) assert.equal(singleExtraWork(rows, "2026-12"), null);
  for (const extra of [{ status: "stale" }, { status: "approved" }, { decision: { id: 3 } }, { decisionId: 3 }, { paid: true }, { sourceHash: "x" }, { sourceHash: undefined },
    { checkInAt: "" }, { checkOutAt: null }, { checkOutAt: "2026-12-26T08:00:00Z" }, { candidateMinutes: 0 }, { candidateMinutes: 1.5 }, { businessDate: "2026-11-30" }]) {
    assert.equal(singleExtraWork([row(extra)], "2026-12"), null, JSON.stringify(extra));
  }
});
