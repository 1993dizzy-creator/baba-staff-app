import assert from "node:assert/strict";
import test from "node:test";
import { settingsApi } from "./helpers/ledger-settings-api-fixture.mjs";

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
    assert.deepEqual(api.calls.map(call => call.table), bar ? ["bar_keepings"] : []);
    if (!allowed) continue;
    const body = await response.json();
    assert.equal(body.holidayAccess, "read");
    assert.equal(body.work.holidays.status, "out-of-season");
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
  assert.equal(draft.holidays.count, 1);
  assert.equal(draft.holidays.holidayReview, true);
  Object.assign(api.tables.store_holiday_calendars[0], {
    status: "confirmed", source_url: "https://example.test/notice", source_published_at: "2026-12-01",
    confirmed_by: 1, confirmed_at: at, updated_at: at,
  });
  const ready = await get();
  assert.equal(ready.holidays.count, 0);
  assert.equal(ready.bar.status, "failed");
  assert.equal(ready.supplier.count, 1);
  api.tables.store_holiday_calendars[0].updated_at = "2026-12-02T03:00:00+07:00";
  assert.equal((await get()).holidays.holidayReview, true);
  api.tables.store_holiday_calendars[0].updated_at = at;
  t.mock.timers.setTime(Date.parse("2026-12-31T23:59:59+07:00"));
  assert.equal((await get()).holidays.count, 0);
  t.mock.timers.tick(1000);
  assert.equal((await get()).holidays.status, "out-of-season");
  assert.deepEqual(api.rpcs, []);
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
