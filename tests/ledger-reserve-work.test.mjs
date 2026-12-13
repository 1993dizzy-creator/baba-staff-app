import assert from "node:assert/strict";
import test from "node:test";
import { getBusinessDate } from "../lib/common/business-time.ts";
import { classifyReserveWork, RESERVE_SCHEDULE_READ_LIMIT } from "../lib/ledger/reserve-work.ts";
import { settingsApi } from "./helpers/ledger-settings-api-fixture.mjs";

const row = (id, month, status = "pending", plan = 91) => ({
  id, reserve_plan_id: plan, scheduled_month: `${month}-01`, scheduled_date: `${month}-15`,
  planned_amount: 60_000_000, status,
});

test("reserve GET adds compact pending rows, including pending beyond recent history, with an independent pending read", async () => {
  const api = settingsApi();
  const [plan] = api.tables.ledger_reserve_plans;
  plan.target_amount = 10_000;
  api.tables.ledger_reserve_plans.push({ ...plan, id: 92, entries: [] }, { ...plan, id: 93, is_active: false });
  api.tables.ledger_reserve_scheduled_allocations = [
    row(1, "2026-11"), row(2, "2026-12"), row(3, "2027-01"), row(4, "2026-10", "superseded"),
    row(5, "2026-10", "confirmed"), row(6, "2026-10", "skipped"), row(7, "2026-12", "pending", 92),
    row(8, "2026-09", "pending", 93),
    ...Array.from({ length: 6 }, (_, i) => row(10 + i, `2027-0${i + 2}`, "confirmed")),
  ];
  const response = await api.request("/api/admin/ledger/reserves");
  assert.equal(response.status, 200);
  const raw = await response.text();
  const body = JSON.parse(raw);
  assert.equal(api.calls.length, 5);
  assert.equal(api.calls.find(call => call.table === "ledger_reserve_scheduled_allocations" && !call.cols.includes("!inner")).rows, 14);
  assert.deepEqual(api.rpcs, []);
  assert.equal(body.pendingSchedulesComplete, true);
  assert.deepEqual(body.plans.map(plan => plan.id), [91, 92]);
  assert.equal(body.plans[0].targetReached, true);
  assert.equal(body.plans[0].pendingSchedule.id, 1);
  assert.equal(body.plans[0].recentSchedules.length, 6);
  assert.ok(!body.plans[0].recentSchedules.some(schedule => schedule.id === 1));
  assert.deepEqual(body.plans[0].pendingSchedules.map(schedule => schedule.id), [1, 2, 3]);
  assert.deepEqual(Object.keys(body.plans[0].pendingSchedules[0]).sort(), ["id", "plannedAmount", "scheduledMonth", "status"]);
  const work = classifyReserveWork(body.plans, body.pendingSchedulesComplete, "2026-12-31");
  assert.deepEqual(work.previous.map(item => [item.id, item.panelId]), [[1, "reserve-schedule-1"]]);
  assert.deepEqual(work.current.map(item => [item.id, item.panelId]), [[2, null], [7, "reserve-schedule-7"]]);
  delete body.pendingSchedulesComplete;
  for (const plan of body.plans) delete plan.pendingSchedules;
  const before = Buffer.byteLength(JSON.stringify(body));
  console.log(`GET fixture wire JSON: ${before} -> ${Buffer.byteLength(raw)} bytes; 5 DB reads`);
});

for (const size of [119, 120, 121]) {
  test(`old pending work remains complete with ${size} total rows`, async () => {
    const api = settingsApi();
    api.tables.ledger_reserve_scheduled_allocations = Array.from({ length: size },
      (_, i) => i === 0 ? row(1, "2026-01") : row(i + 1, "2026-12", "confirmed"));
    const response = await api.request("/api/admin/ledger/reserves");
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(api.calls.find(call => call.table === "ledger_reserve_scheduled_allocations" && !call.cols.includes("!inner")).rows, Math.min(size, 120));
    assert.equal(body.pendingSchedulesComplete, true);
    assert.equal(body.plans[0].pendingSchedule.id, 1);
    assert.equal(classifyReserveWork(body.plans, body.pendingSchedulesComplete, "2026-12-31").previous.length, 1);
  });
}

test("work deduplicates schedule IDs, filters by status and active plan, and handles unknown separately from zero", () => {
  const pending = { id: 5, scheduledMonth: "2026-12-01", plannedAmount: 500, status: "pending" };
  const active = { id: 1, name: "plan", is_active: true, pendingSchedule: pending, pendingSchedules: [pending, pending] };
  const inactive = { ...active, id: 2, is_active: false, pendingSchedules: [{ ...pending, id: 6 }] };
  const resolved = { ...active, pendingSchedules: ["confirmed", "skipped", "superseded"].map(status => ({ ...pending, status })) };
  const date = "2026-12-10";
  assert.equal(classifyReserveWork([active, inactive, resolved], true, date).current.length, 1);
  assert.deepEqual(classifyReserveWork([resolved], true, date), { previous: [], current: [] });
  assert.equal(classifyReserveWork([active], undefined, date), null);
  assert.equal(classifyReserveWork([{ ...active, pendingSchedules: undefined }], true, date), null);
  assert.equal(classifyReserveWork([{ ...active, pendingSchedules: [{ ...pending, scheduledMonth: null }] }], true, date), null);
});

test("Vietnam 03:00 changes the work month while the next month stays excluded before the boundary", () => {
  const december = { id: 1, scheduledMonth: "2026-12-01", plannedAmount: 100, status: "pending" };
  const january = { ...december, id: 2, scheduledMonth: "2027-01-01" };
  const plan = { id: 1, name: "plan", is_active: true, pendingSchedule: december, pendingSchedules: [january, december] };
  const before = classifyReserveWork([plan], true, getBusinessDate(new Date("2027-01-01T02:59:59+07:00")));
  const after = classifyReserveWork([plan], true, getBusinessDate(new Date("2027-01-01T03:00:00+07:00")));
  assert.deepEqual([before.previous.map(item => item.id), before.current.map(item => item.id)], [[], [1]]);
  assert.deepEqual([after.previous.map(item => item.id), after.current.map(item => item.id)], [[1], [2]]);
});
