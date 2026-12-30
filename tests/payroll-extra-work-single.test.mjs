import assert from "node:assert/strict";
import test from "node:test";
import { shownExtraWork, singleExtraWork, singleExtraWorkText } from "../lib/payroll/extra-work-single.ts";

const row = (extra = {}) => ({ attendanceRecordId: 1, userId: 7, businessDate: "2026-12-26", checkInAt: "2026-12-26T08:56:00Z", checkOutAt: "2026-12-26T18:36:00Z",
  candidateMinutes: 36, sourceHash: "a".repeat(64), status: "review_required", decision: null, ...extra });
const december = new Date("2026-12-29T05:00:00Z");
const single = (rows, month = "2026-12", now = december) => singleExtraWork(rows, month, now);
const text = (extra, lang = "ko") => singleExtraWorkText(single([row(extra)]), lang);

test("the business day, the real times past midnight and up to 03:00, and the minutes", () => {
  assert.deepEqual(text(), { when: "12/26 · 15:56~01:36", date: "12/26", time: "15:56~01:36", amount: "추가근무 +36분" });
  assert.deepEqual(text({}, "vi"), { when: "26/12 · 15:56~01:36", date: "26/12", time: "15:56~01:36", amount: "Làm thêm +36 phút" });
  assert.deepEqual(text({ checkOutAt: "2026-12-26T17:00:00Z" }).when, "12/26 · 15:56~00:00");
  // The last day of a month, out at 03:00 of the next one: still that day and that payroll month.
  assert.deepEqual(text({ businessDate: "2026-12-31", checkInAt: "2026-12-31T11:00:00Z", checkOutAt: "2026-12-31T20:00:00Z", candidateMinutes: 120 }), { when: "12/31 · 18:00~03:00", date: "12/31", time: "18:00~03:00", amount: "추가근무 +2시간" });
  assert.equal(text({ candidateMinutes: 90 }).amount, "추가근무 +1시간 30분");
});

test("sent with the values shown and no earlier decision", () => {
  assert.deepEqual(single([row()]), { attendanceRecordId: 1, userId: 7, businessDate: "2026-12-26", checkInAt: "2026-12-26T08:56:00Z",
    checkOutAt: "2026-12-26T18:36:00Z", candidateMinutes: 36, sourceHash: "a".repeat(64), status: "review_required", month: "2026-12", decisionId: null });
});

test("anything else is decided in the window", () => {
  for (const rows of [[], [row(), row({ attendanceRecordId: 2 })]]) assert.equal(single(rows), null);
  for (const extra of [{ status: "stale" }, { status: "approved" }, { decision: { id: 3 } }, { decisionId: 3 }, { paid: true }, { sourceHash: "x" }, { sourceHash: undefined },
    { checkInAt: "" }, { checkOutAt: null }, { checkOutAt: "2026-12-26T08:00:00Z" }, { candidateMinutes: 0 }, { candidateMinutes: 1.5 }, { businessDate: "2026-11-30" }]) {
    assert.equal(single([row(extra)]), null, JSON.stringify(extra));
  }
});

test("only the current Vietnamese month, which is not closed yet, may be approved directly", () => {
  assert.ok(single([row()], "2026-12", new Date("2026-12-31T16:59:59Z")));
  assert.equal(single([row()], "2026-12", new Date("2026-12-31T17:00:00Z")), null, "January in Vietnam");
  assert.equal(single([row()], "2026-12", new Date("2026-11-30T16:59:59Z")), null, "a month that has not begun");
  assert.equal(single([row()], "", december), null);
});

test("the values are shown whether or not it may be approved directly, but never half of them", () => {
  for (const extra of [{}, { status: "stale" }, { decisionId: 3 }, { paid: true }, { sourceHash: "x" }]) assert.ok(shownExtraWork([row(extra)], "2026-12"), JSON.stringify(extra));
  assert.equal(singleExtraWorkText(row({ status: "stale" }), "ko").amount, "추가근무 +36분 (재검토)");
  assert.equal(singleExtraWorkText(row({ status: "stale" }), "vi").amount, "Làm thêm +36 phút (Cần duyệt lại)");
  for (const extra of [{ checkInAt: "" }, { checkOutAt: null }, { candidateMinutes: 0 }, { businessDate: undefined }, { businessDate: "2026-11-30" }]) assert.equal(shownExtraWork([row(extra)], "2026-12"), null);
  assert.equal(shownExtraWork([row(), row({ attendanceRecordId: 2 })], "2026-12"), null);
});
