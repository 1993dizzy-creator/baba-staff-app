import assert from "node:assert/strict";
import test from "node:test";
import { settingsApi } from "./helpers/ledger-settings-api-fixture.mjs";
import { loadTs } from "./helpers/sales-auth-harness.mjs";

const path = "/api/admin/work-summary";
const at = "2026-12-01T03:00:00+07:00";
const work = (status, count) => ({ status, count });

test("owner gets three exact header-only counts and one bounded holiday snapshot", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
  const authCalls = [];
  const api = settingsApi({ authCalls });
  api.tables.business_partner_supplier_aliases.push({ id: 2, status: "linked" }, { id: 3, status: "ignored" });
  api.tables.ledger_reserve_plans.push({ id: 92, is_active: false });
  api.tables.ledger_reserve_scheduled_allocations = [
    [91, "2026-11-01", "pending"], [91, "2026-12-01", "pending"], [91, "2027-01-01", "pending"],
    [92, "2026-12-01", "pending"], [91, "2026-12-01", "confirmed"], [91, "2026-12-01", "skipped"],
    [91, "2026-12-01", "superseded"],
  ].map(([reserve_plan_id, scheduled_month, status], i) => ({
    id: i + 1, reserve_plan_id, scheduled_month, status, planned_amount: 100, scheduled_date: "2026-12-25",
  }));
  api.tables.bar_keepings = ["2026-11-30", "2026-12-01", "2026-12-15", "2026-12-16", null, "0000-01-01", "infinity"]
    .map((expires_at, i) => ({ id: i + 1, status: "active", expires_at }));
  api.tables.bar_keepings.push({ id: 8, status: "closed", expires_at: null });
  const response = await api.request(path);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /private, no-store/);
  const body = await response.json();
  assert.equal(body.holidayAccess, "manage");
  assert.deepEqual(Object.values(body.work).map(({ status, count }) => work(status, count)),
    [work("ready", 1), work("ready", 2), work("ready", 6), work("ready", 1)]);
  assert.equal(authCalls.length, 1);
  assert.equal(api.calls.length, 4);
  assert.ok(api.calls.every(call => call.signal === authCalls[0]));
  assert.ok(api.calls.every(call => call.rows === 0));
  assert.deepEqual(api.rpcs, []);
  const detail = await (await api.request("/api/admin/ledger/reserves")).json();
  const ids = detail.plans[0].pendingSchedules.filter(s => s.scheduledMonth <= body.dates.reserveMonth).map(s => s.id);
  assert.deepEqual(ids, [1, 2]);
  t.mock.timers.setTime(Date.parse(at) - 1000);
  assert.equal((await (await api.request(path)).json()).work.reserves.count, 1);
});

test("role/part boundaries, failure isolation, seasonal transitions, and holiday completeness", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-31T23:59:59+07:00") });
  for (const [role, part, bar, allowed] of [
    ["manager", "bar", false, true], ["leader", "bar", true, true],
    ["leader", "kitchen", false, true], ["staff", "bar", false, false],
  ]) {
    const api = settingsApi({ actor: { id: 5, role, part }, failTable: "bar_keepings" });
    const response = await api.request(path);
    assert.equal(response.status, allowed ? 200 : 403);
    assert.deepEqual(api.calls.map(call => call.table),
      allowed ? [...(bar ? ["bar_keepings"] : []), "store_holiday_calendars"] : []);
    if (!allowed) continue;
    const body = await response.json();
    assert.equal(body.holidayAccess, "read");
    assert.equal(body.work.holidays.status, "out-of-season");
    assert.equal(body.currentHoliday.count, 1);
    assert.equal(body.work.supplier.status, "forbidden");
    assert.equal(body.work.reserves.status, "forbidden");
    assert.equal(body.work.bar.status, bar ? "failed" : "forbidden");
  }
  const api = settingsApi({ failTable: "bar_keepings" });
  const get = async () => (await (await api.request(path)).json()).work;
  t.mock.timers.tick(1000);
  assert.equal((await get()).holidays.count, 1);
  api.tables.store_holiday_calendars = [{ year: 2027, country_code: "VN" }];
  assert.equal((await get()).holidays.status, "incomplete");
  api.tables.store_holidays = [{ id: 1, calendar_year: 2027 }];
  const draft = await get();
  assert.equal(draft.holidays.count, 0);
  Object.assign(api.tables.store_holiday_calendars[0], {
    status: "confirmed", source_url: "https://example.test/notice", source_published_at: "2026-12-01",
    confirmed_by: 1, confirmed_at: at, updated_at: at,
  });
  const ready = await get();
  assert.equal(ready.holidays.count, 0);
  assert.equal(ready.bar.status, "failed");
  assert.equal(ready.supplier.count, 1);
  api.tables.store_holiday_calendars[0].updated_at = "2026-12-02T03:00:00+07:00";
  assert.equal((await get()).holidays.count, 0);
  api.tables.store_holiday_calendars[0].updated_at = at;
  t.mock.timers.setTime(Date.parse("2026-12-31T23:59:59+07:00"));
  assert.equal((await get()).holidays.count, 0);
  t.mock.timers.tick(1000);
  assert.equal((await get()).holidays.status, "out-of-season");
  assert.deepEqual(api.rpcs, []);
});

test("current holiday alerts stay active all year and both years share one bounded query", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01T00:00:00+07:00") });
  const api = settingsApi();
  const get = async () => {
    const start = api.calls.length;
    const value = await (await api.request(path)).json();
    const reads = api.calls.slice(start).filter(call => call.table === "store_holiday_calendars");
    assert.equal(reads.length, 1);
    assert.ok(reads[0].rows <= 2);
    return value;
  };
  assert.equal((await get()).currentHoliday.count, 1);
  const draft = { year: 2027, country_code: "VN", status: "draft", created_at: at, updated_at: at };
  api.tables.store_holiday_calendars = [draft, { ...draft, year: 2028 }];
  assert.deepEqual((await get()).currentHoliday, { status: "incomplete" });
  draft.baba_selection = { rows: [], premiumDates: [] };
  assert.equal((await get()).currentHoliday.count, 0);
  draft.baba_selection.rows.push({ date: "2027-01-01" });
  assert.equal((await get()).currentHoliday.count, 0);
  draft.source_url = "https://example.test/notice";
  draft.source_published_at = "2026-12-01";
  api.tables.store_holiday_official_reviews = [{ calendar_year: 2027, outcome: "difference" }];
  assert.equal((await get()).currentHoliday.count, 0);
  assert.ok(api.calls.every(call => call.table !== "store_holiday_official_reviews"));
  Object.assign(draft, { status: "confirmed", source_url: "https://example.test/notice",
    source_published_at: "2026-12-01", confirmed_by: 1, confirmed_at: draft.updated_at });
  assert.equal((await get()).currentHoliday.count, 0);
  draft.updated_at = "2027-01-02T03:00:00+07:00";
  t.mock.timers.setTime(Date.parse("2027-11-01T00:00:00+07:00"));
  const november = await get();
  assert.equal(november.currentHoliday.count, 0);
  assert.equal(november.work.holidays.status, "incomplete");
  api.tables.store_holiday_calendars.pop();
  assert.equal((await get()).work.holidays.count, 1);
  t.mock.timers.setTime(Date.parse("2028-01-01T00:00:00+07:00"));
  const january = await get();
  assert.equal(january.currentHoliday.count, 1);
  assert.equal(january.work.holidays.status, "out-of-season");
  const failed = settingsApi({ failTable: "store_holiday_calendars" });
  const failedSummary = await (await failed.request(path)).json();
  assert.deepEqual(failedSummary.currentHoliday, { status: "failed" });
});

test("opt-in details reuse the four reads, keep exact totals and expose only permitted work", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
  const api = settingsApi();
  api.tables.business_partner_supplier_aliases = Array.from({ length: 10 }, (_, index) => ({
    id: index + 1, supplier_name: `Alias ${index + 1}`, status: "pending",
    last_seen_at: "2026-12-01", business_partner_id: index === 0 ? null : 90,
  }));
  api.tables.ledger_reserve_scheduled_allocations = [
    { id: 26, reserve_plan_id: 91, scheduled_month: "2026-12-01", planned_amount: 500, status: "pending" },
    { id: 27, reserve_plan_id: 91, scheduled_month: "2027-01-01", planned_amount: 500, status: "pending" },
  ];
  api.tables.bar_keepings = [
    { id: 31, customer_name: "Customer", liquor_name: "Product", expires_at: null, status: "active" },
    { id: 32, customer_name: "Closed", liquor_name: "Product", expires_at: null, status: "closed" },
  ];
  api.tables.store_holiday_calendars = [{ year: 2027, country_code: "VN" }];
  api.tables.store_holidays = [{ id: 1, calendar_year: 2027 }];
  const response = await api.request(path + "?details=1");
  const payload = await response.json();
  const { work: details } = payload;
  assert.equal(response.status, 200);
  assert.equal(details.supplier.count, 10);
  assert.equal(details.supplier.items.length, 8);
  assert.deepEqual(details.supplier.items.slice(0, 2), [
    { kind: "supplier", id: 1, name: "Alias 1", unlinked: true },
    { kind: "supplier", id: 2, name: "Alias 2", unlinked: false },
  ]);
  assert.deepEqual(details.reserves.items, [
    { kind: "reserves", id: 26, name: api.tables.ledger_reserve_plans[0].name, month: "2026-12-01", amount: 500 },
  ]);
  assert.deepEqual(details.bar.items, [
    { kind: "bar", id: 31, name: "Customer", product: "Product", expiresAt: null },
  ]);
  assert.equal(details.holidays.count, 0);
  assert.equal(details.holidays.items, undefined);
  assert.equal(api.calls.length, 4);
  assert.ok(api.calls.every(call => call.rows <= 8));
  assert.deepEqual(api.rpcs, []);

  const { parseAdminWorkSummary } = loadTs("lib/auth/admin-work-summary.ts", {
    "@/lib/bar/keeping": await import("../lib/bar/keeping.ts"),
    "@/lib/bar/permissions": await import("../lib/bar/permissions.ts"),
    "@/lib/common/business-time": await import("../lib/common/business-time.ts"),
    "./work-summary-details": await import("../lib/auth/work-summary-details.ts"),
  });
  const parsed = parseAdminWorkSummary(payload);
  assert.deepEqual(parsed?.work, details);
  const countsOnly = await (await api.request(path)).json();
  assert.equal(parseAdminWorkSummary(countsOnly)?.work.holidays.count, 0);
  assert.equal(countsOnly.work.supplier.items, undefined);

  payload.work.supplier.holidayReview = true;
  payload.work.holidays.items = details.supplier.items.slice(0, 1);
  Object.assign(payload.work.holidays, { count: 1, holidayReview: true, holidayDifference: true });
  const mismatched = parseAdminWorkSummary(payload);
  assert.equal(mismatched?.work.supplier.holidayReview, undefined);
  assert.equal(mismatched?.work.holidays.items, undefined);
  assert.equal(mismatched?.work.holidays.count, 0);

  const restricted = settingsApi({ actor: { id: 5, role: "leader", part: "bar" } });
  const body = await (await restricted.request(path + "?details=1")).json();
  assert.deepEqual(body.work.supplier, { status: "forbidden" });
  assert.deepEqual(body.work.reserves, { status: "forbidden" });
  assert.ok(!restricted.calls.some(call => call.table === "business_partner_supplier_aliases" ||
    call.table === "ledger_reserve_scheduled_allocations"));
});

test("leave details keep the same count and scope and batch names for the limited rows", async () => {
  const reads = [];
  let role = "owner";
  let nameError = null;
  const rows = Array.from({ length: 10 }, (_, index) => ({
    id: index + 1, work_date: `2026-12-${index + 10}`, user_id: index % 2 === 0 ? 21 : 22,
  }));
  const supabaseServer = { from(table) {
    const read = { table };
    reads.push(read);
    const query = {
      select(columns, options) { Object.assign(read, { columns, options }); return query; },
      eq(column, value) { read.eq = [column, value]; return query; },
      or(filter) { read.filter = filter; return query; },
      order() { return query; },
      limit(limit) { read.limit = limit; return query; },
      in(column, values) { read.in = [column, values]; return query; },
      abortSignal() { return query; },
      then(resolve) {
        return resolve(table === "users"
          ? { data: [{ id: 21, name: "Tester" }], error: nameError }
          : { count: rows.length, data: rows.slice(0, read.limit), error: null });
      },
    };
    return query;
  } };
  const { GET } = loadTs("app/api/attendance/leave-pending-summary/route.ts", {
    "@/lib/attendance/api-policy": await import("../lib/attendance/api-policy.ts"),
    "@/lib/attendance/status": await import("../lib/attendance/status.ts"),
    "@/lib/auth/work-summary-details": await import("../lib/auth/work-summary-details.ts"),
    "@/lib/attendance/server-api": {
      requireAttendanceActor: async () => ({ ok: true, actor: { role } }),
      attendanceJson: (body, status = 200) => Response.json(body, { status }),
    },
    "@/lib/supabase/server": { supabaseServer },
    "@/lib/notifications/leave-pending": { scheduleLeaveNotificationRecovery() {} },
  });
  const request = (query = "") => GET(new Request("http://localhost/api/attendance/leave-pending-summary" + query));
  const summary = await (await request()).json();
  assert.equal(summary.pendingCount, 10);
  assert.equal(summary.oldestRecordId, 1);
  assert.equal(summary.items, undefined);
  assert.equal(reads.length, 1);
  assert.equal(reads[0].limit, 1);
  const detail = await (await request("?details=1")).json();
  assert.equal(detail.pendingCount, summary.pendingCount);
  assert.equal(detail.oldestRecordId, summary.oldestRecordId);
  assert.equal(detail.items.length, 8);
  assert.equal(reads[1].limit, 8);
  assert.equal(reads[0].filter, reads[1].filter);
  assert.deepEqual(reads[2].in, ["id", [21, 22]]);
  assert.equal(detail.items[0].name, "Tester");
  assert.equal(detail.items[1].name, null);
  nameError = { code: "TEST" };
  const partial = await (await request("?details=1")).json();
  assert.equal(partial.pendingCount, 10);
  assert.equal(partial.items, undefined);
  role = "staff";
  const before = reads.length;
  assert.equal((await request("?details=1")).status, 403);
  assert.equal(reads.length, before);
});

test("pending partner details match the exact summary beyond a server row cap", async () => {
  const notifications = [];
  const api = settingsApi({ notifications });
  const alias = api.tables.business_partner_supplier_aliases[0];
  api.tables.business_partner_supplier_aliases.push(
    ...Array.from({ length: 1001 }, (_, i) => ({ ...alias, id: i + 2 })),
    { ...alias, id: 2000, status: "ignored" },
    { ...alias, id: 2001, status: "linked" },
  );
  const summary = await (await api.request(path)).json();
  assert.equal(summary.work.supplier.count, 1002);
  assert.deepEqual(notifications, []);
  const response = await api.request("/api/admin/partners");
  assert.equal(response.status, 200);
  const detail = await response.json();
  const pending = detail.supplierAliases.filter(row => row.status === "pending");
  assert.equal(pending.length, summary.work.supplier.count);
  assert.equal(new Set(pending.map(row => row.id)).size, pending.length);
  assert.deepEqual(notifications, ["scheduled"]);
  assert.deepEqual(api.rpcs, []);
  api.tables.business_partner_supplier_aliases = [{ ...alias, status: "ignored" }];
  assert.equal((await (await api.request(path)).json()).work.supplier.count, 0);
  const failed = settingsApi({ failTable: "business_partner_supplier_aliases" });
  assert.equal((await (await failed.request(path)).json()).work.supplier.status, "failed");
});

for (const domain of ["supplier", "reserves"]) {
  test(`${domain} detail reads static pages and reproduces equal-count replacement behind the cursor`, async () => {
    const supplier = domain === "supplier";
    const table = supplier ? "business_partner_supplier_aliases" : "ledger_reserve_scheduled_allocations";
    const route = supplier ? "/api/admin/partners" : "/api/admin/ledger/reserves";
    const pending = body => supplier ? body.supplierAliases.filter(row => row.status === "pending")
      : body.plans.flatMap(plan => plan.pendingSchedules);
    const row = (id, status = "pending", plan = 91) => supplier
      ? { id, status, supplier_name: `Supplier ${id}`, last_seen_at: "2026-12-01" }
      : { id, status, reserve_plan_id: plan, scheduled_month: "2026-11-01", scheduled_date: "2026-11-20", planned_amount: 10 };

    for (const size of [2, 1001]) {
      const api = settingsApi();
      api.tables[table] = Array.from({ length: size }, (_, i) => row(i + 2));
      const response = await api.request(route);
      assert.equal(response.status, 200);
      assert.equal(pending(await response.json()).length, size);
    }

    const api = settingsApi({ afterRead(read, tables) {
      if (read.table !== table || read.head || read.count !== 1001) return;
      tables[table][1].status = supplier ? "linked" : "confirmed";
      if (supplier) tables[table][0].status = "pending";
      else tables.ledger_reserve_plans.find(plan => plan.id === 92).is_active = true;
    } });
    api.tables.ledger_reserve_plans.push({ ...api.tables.ledger_reserve_plans[0], id: 92, is_active: false });
    api.tables[table] = [
      row(1, supplier ? "ignored" : "pending", 92),
      ...Array.from({ length: 1001 }, (_, i) => row(i + 2)),
    ];
    const response = await api.request(route);
    assert.equal(response.status, 200);
    const body = await response.json();
    const actual = pending(body).map(item => item.id);
    assert.equal(actual.length, 1001);
    assert.ok(actual.includes(2), "resolved ID already read on page one");
    assert.ok(!actual.includes(1), "newly eligible ID behind the cursor was missed");
    const final = api.tables[table].filter(item => item.status === "pending").map(item => item.id);
    assert.equal(final.length, actual.length);
    assert.ok(final.includes(1) && !final.includes(2));
  });
}
