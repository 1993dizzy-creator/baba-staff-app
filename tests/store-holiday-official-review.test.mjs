import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { PGlite } from "@electric-sql/pglite";
import ts from "typescript";
import * as holidayData from "../lib/store-settings/holidays-data.ts";
import * as policy from "../lib/store-settings/holidays-policy.ts";
import { isStoreDateKey } from "../lib/store-settings/business-time-core.ts";

const { buildHolidayManifest } = holidayData;
const migrations = [
  "202608080003_add_store_holiday_calendar.sql",
  "202608080004_add_store_holiday_operation_policy.sql",
  "202608090001_add_store_prepare_holiday_calendar_rpc.sql",
  "20261218135441_store_holiday_official_review.sql",
];
const apply = (db, name) => db.exec(readFileSync(`supabase/migrations/${name}`, "utf8"));

test("2027 preview contains 13 statutory dates across every approved Tết and National Day choice", () => {
  for (const [tet, first] of [["before3", 3], ["before2", 4], ["before1", 5]]) {
    for (const [national, pair] of [["before", ["09-01", "09-02"]], ["after", ["09-02", "09-03"]]]) {
      const dates = buildHolidayManifest(2027, tet, national).map(row => row.date.slice(5));
      const tetDates = Array.from({ length: 5 }, (_, i) => `02-0${i + first}`);
      assert.deepEqual(dates, ["01-01", ...tetDates, "04-16", "04-30", "05-01", "07-27", ...pair, "11-24"]);
    }
  }
});

test("one eligibility rule preserves 2026 and keeps all future drafts or unselected dates at zero", () => {
  for (const year of [2026, 2027]) for (const groupSize of [1, 5]) {
    for (const calendarConfirmed of [false, true]) for (const internalPayMultiplier of [null, 2]) {
      const holiday = { holidayDate: `${year}-01-01`, holidayGroup: "TEST", calendarConfirmed, internalPayMultiplier };
      const applies = year === 2026 ? groupSize === 1 || internalPayMultiplier === 2
        : calendarConfirmed && internalPayMultiplier === 2;
      assert.equal(policy.isBabaPremiumHoliday(holiday, groupSize), applies);
      assert.equal(policy.getEffectiveHolidayMultiplier(holiday, groupSize), applies ? 2 : null);
    }
  }
});

test("formal migration preserves 2026, holds 2027, and seals review audit and generation transactions", async () => {
  const db = new PGlite();
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  const snapshot2026 = () => rows(`select to_jsonb(c) as calendar,
    (select jsonb_agg(to_jsonb(h) order by h.id) from public.store_holidays h where h.calendar_year = c.year) as days
    from public.store_holiday_calendars c where c.year = 2026`);
  const prepare = async (year, manifest, user = 1) => (await rows(
    "select public.store_prepare_holiday_calendar_v2($1,$2::jsonb,$3)->>'status' as status",
    [year, JSON.stringify(manifest), user]
  ))[0].status;
  const review = async (dates, revision, user = 1, year = 2028) => (await rows(
    "select public.store_review_holiday_calendar_v1($1,'https://example.test/notice','2026-12-01',$2::date[],$3,$4)->>'status' as status",
    [year, dates, revision, user]
  ))[0].status;
  const revision = async () => (await rows(
    "select updated_at::text from public.store_holiday_calendars where year = 2028"
  ))[0].updated_at;
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create table public.users (id bigint primary key, role text, is_active boolean);
      insert into public.users values (1,'owner',true),(2,'manager',true),(3,'master',true),(4,'owner',false);
      grant select on public.users to service_role;`);
    for (const file of migrations.slice(0, -1)) await apply(db, file);
    const before = await snapshot2026();
    await db.exec(`alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
      create sequence public.fixture_unrelated_seq;`);
    await apply(db, migrations.at(-1));
    const acl = name => rows(`
      select role, has_sequence_privilege(role, $1, 'USAGE') as usage,
        has_sequence_privilege(role, $1, 'SELECT') as read,
        has_sequence_privilege(role, $1, 'UPDATE') as write
      from unnest(array['anon','authenticated','service_role']) as roles(role) order by role
    `, [name]);
    const sequence = "public.store_holiday_official_reviews_id_seq";
    const inherited = await acl(sequence);
    assert.ok(inherited.every(role => role.usage && role.read && role.write));
    await apply(db, "20261218142949_restrict_store_holiday_review_sequence_acl.sql");
    assert.deepEqual(await acl(sequence), [
      { role: "anon", usage: false, read: false, write: false },
      { role: "authenticated", usage: false, read: false, write: false },
      { role: "service_role", usage: true, read: false, write: false },
    ]);
    assert.deepEqual(await acl("public.fixture_unrelated_seq"), inherited);
    await db.exec("create sequence public.fixture_future_seq");
    assert.deepEqual(await acl("public.fixture_future_seq"), inherited);
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`set role ${role}`);
      await assert.rejects(rows("select nextval($1::regclass)", [sequence]), /permission denied for sequence/);
      await db.exec("reset role");
    }
    assert.deepEqual(await snapshot2026(), before);

    const manifest = buildHolidayManifest(2028, "before2", "after");
    const dates = manifest.map(row => row.date);
    await db.exec("set role service_role");
    assert.equal(await prepare(2027, buildHolidayManifest(2027, "before2", "after")), "generation_held");
    assert.equal((await rows(`select public.store_prepare_holiday_calendar_v1(
      2027, '2027-04-16', array['2027-02-04','2027-02-05','2027-02-06','2027-02-07','2027-02-08']::date[],
      '2027-09-03', null, null, 1)->>'status' as status`))[0].status, "invalid_dates");
    assert.deepEqual(await rows("select year from public.store_holiday_calendars where year = 2027"), []);
    assert.equal(await prepare(2028, manifest, 2), "forbidden");
    assert.equal(await prepare(2028, manifest, 4), "forbidden");
    assert.equal(await prepare(2028, manifest.map((row, i) => i === 0 ? { ...row, date: "2028-02-31" } : row)), "invalid_dates");
    assert.equal(await prepare(2028, [manifest[1], ...manifest.slice(1)]), "invalid_dates");
    assert.deepEqual(await rows("select year from public.store_holiday_calendars where year = 2028"), []);
    assert.deepEqual((await Promise.all([prepare(2028, manifest), prepare(2028, manifest, 3)])).sort(), ["ok", "year_already_exists"]);
    assert.deepEqual(await rows(`select holiday_date::text as date, holiday_code as code, name_ko as "nameKo", name_vi as "nameVi",
      is_employer_selected as "employerSelected" from public.store_holidays where calendar_year = 2028 order by holiday_date`), manifest);
    assert.deepEqual(await rows("select * from public.store_holiday_operation_policies"), []);
    const expanded = [...buildHolidayManifest(2029, "before2", "after"), {
      date: "2029-12-01", code: "FIXTURE", nameKo: "Fixture", nameVi: "Fixture", employerSelected: false,
    }];
    assert.equal(await prepare(2029, expanded), "ok");
    assert.equal((await rows("select count(*)::int as count from public.store_holidays where calendar_year = 2029"))[0].count, expanded.length);

    const [single, multi] = await rows(`select id from public.store_holidays
      where calendar_year = 2028 order by holiday_date limit 2`);
    for (const { id } of [single, multi]) {
      assert.equal((await rows("select public.store_toggle_holiday_operation_policy_v1($1,true,3)->>'status' as status", [id]))[0].status, "ok");
    }
    const current = await revision();
    assert.equal((await rows("select created_at = updated_at as unchanged from public.store_holiday_calendars where year = 2028"))[0].unchanged, true);
    assert.equal(await review(dates, current, 2), "forbidden");
    assert.equal(await review(dates, current, 1, 2026), "invalid_review");
    assert.equal(await review([...dates, dates[0]], current), "invalid_review");
    assert.equal(await review(dates.slice(1), current), "difference");
    assert.equal(await review(dates, current), "stale");
    assert.equal((await rows("select status from public.store_holiday_calendars where year = 2028"))[0].status, "draft");
    assert.equal((await rows("select created_at < updated_at as changed from public.store_holiday_calendars where year = 2028"))[0].changed, true);

    const afterDifference = await revision();
    assert.deepEqual((await Promise.all([review([...dates].reverse(), afterDifference, 3), review(dates, afterDifference)])).sort(),
      ["confirmed", "stale"]);
    const confirmed = (await rows("select source_url,confirmed_at,confirmed_by from public.store_holiday_calendars where year = 2028"))[0];
    assert.ok(confirmed.confirmed_at);
    await assert.rejects(db.exec("delete from public.store_holidays where calendar_year = 2028"), /confirmed statutory holiday dates are immutable/);
    assert.equal(await review(dates.slice(1), await revision()), "difference");
    assert.deepEqual((await rows("select source_url,confirmed_at,confirmed_by from public.store_holiday_calendars where year = 2028"))[0], confirmed);
    assert.deepEqual(await rows("select id, outcome from public.store_holiday_official_reviews order by id"), [
      { id: 1, outcome: "difference" }, { id: 2, outcome: "confirmed" }, { id: 3, outcome: "difference" },
    ]);
    await assert.rejects(db.exec("delete from public.store_holiday_official_reviews"), /permission denied/);
    await db.exec("reset role; set role authenticated");
    await assert.rejects(db.exec("select * from public.store_holiday_official_reviews"), /permission denied/);
    await db.exec("reset role");
    assert.deepEqual(await snapshot2026(), before);
  } finally {
    await db.close();
  }
});

function load(path, dependencies) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(code, { exports, URL, console, require(name) {
    assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
    return dependencies[name];
  } });
  return exports;
}

test("existing schema without the migration keeps reads and legacy policy available, and future writes fail closed", async () => {
  const queries = [];
  const server = load("lib/store-settings/holidays-server.ts", {
    "server-only": {},
    "@/lib/store-settings/holidays-policy": policy,
    "@/lib/store-settings/holidays-data": holidayData,
    "@/lib/supabase/server": { supabaseServer: {
      rpc: async name => ({ error: { code: "PGRST202", message: name } }),
      from: name => ({
        select(columns) {
          queries.push([name, columns]);
          return this;
        },
        eq(_column, value) { this.year = value; return this; },
        order() {
          if (name === "store_holiday_official_reviews") return this;
          return { data: [{ id: 1, holiday_date: `${this.year}-01-01`, holiday_group: "NEW_YEAR",
            store_holiday_operation_policies: { internal_pay_multiplier: 2 },
            store_holiday_calendars: { status: "draft" } }], error: null };
        },
        limit() { return { error: { code: "PGRST205" } }; },
      }),
    } },
  });
  assert.equal((await server.loadPayrollHolidayPremiumPoliciesForMonth("2026-01")).length, 1);
  assert.equal((await server.loadPayrollHolidayPremiumPoliciesForMonth("2027-01")).length, 0);
  assert.equal((await server.loadHolidaysForMonth("2027-01")).length, 0);
  assert.equal(queries.length, 3);
  assert.doesNotMatch(queries[0][1], /store_holiday_calendars/);
  assert.match(queries[1][1], /store_holiday_calendars\(status/);
  assert.equal((await server.loadHolidayReviews(2027)).available, false);
  assert.equal(await server.prepareHolidayManifest(2028, [], 1), "schema_unavailable");
  assert.equal(await server.reviewHolidayCalendar(2028, "", "", [], null, 1), "schema_unavailable");
});

test("prepare route enforces 2027 HOLD without touching either database RPC", async () => {
  let called = 0;
  const actor = { id: 1, role: "owner" };
  const route = load("app/api/admin/store-settings/holidays/prepare-year/route.ts", {
    "next/server": { NextResponse: { json: Response.json } },
    "@/lib/store-settings/server": { getStoreSettingsActor: async () => ({ actor }),
      canMutateStoreSettings: value => value.role === "owner" },
    "@/lib/store-settings/holidays-data": holidayData,
    "@/lib/store-settings/vietnam-holiday-calendar": {},
    "@/lib/store-settings/holidays-server": { prepareHolidayCalendar: async () => { called++; },
      prepareHolidayManifest: async (_year, _manifest, _id) => { called++; return "schema_unavailable"; } },
  });
  const request = year => new Request("https://example.test", { method: "POST",
    body: JSON.stringify({ year, tetOption: "before1", nationalDayOption: "after" }) });
  const held = await route.POST(request(2027));
  assert.equal(held.status, 409);
  assert.equal((await held.json()).code, "GENERATION_HELD");
  assert.equal(called, 0);
  actor.role = "manager";
  assert.equal((await route.POST(request(2027))).status, 403);
  assert.equal(called, 0);
  actor.role = "owner";
  assert.equal((await route.POST(request(2028))).status, 503);
  assert.equal(called, 1);
});

test("official review route validates source, dates and role before calling the transactional RPC", async () => {
  const calls = [];
  const actor = { id: 1, role: "manager" };
  let outcome = "stale";
  const route = load("app/api/admin/store-settings/holidays/review/route.ts", {
    "next/server": { NextResponse: { json: Response.json } },
    "@/lib/store-settings/business-time-core": { isStoreDateKey },
    "@/lib/store-settings/holidays-data": holidayData,
    "@/lib/store-settings/server": { getStoreSettingsActor: async () => ({ actor }),
      canMutateStoreSettings: value => value.role === "owner" },
    "@/lib/store-settings/holidays-server": { reviewHolidayCalendar: async (...args) => { calls.push(args); return outcome; } },
  });
  const defaults = { year: 2028, sourceUrl: "https://example.test/official", publishedAt: "2026-12-01",
    dates: ["2028-01-01"], revision: null };
  const post = overrides => route.POST(new Request("https://example.test", {
    method: "POST", body: JSON.stringify({ ...defaults, ...overrides }),
  }));
  assert.equal((await post({})).status, 403);
  actor.role = "owner";
  for (const invalid of [
    { sourceUrl: "javascript:alert(1)" }, { sourceUrl: "https://operator:password@example.test" },
    { dates: ["2028-02-30"] }, { dates: ["2027-01-01"] }, { dates: ["2028-01-01", "2028-01-01"] },
    { publishedAt: "2026-12-99" }, { revision: "bad" }, { year: 2026 }, { actorId: 2 },
  ]) assert.equal((await post(invalid)).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await post({})).status, 409);
  assert.deepEqual(calls[0], [2028, defaults.sourceUrl, defaults.publishedAt, defaults.dates, null, 1]);
  outcome = "difference";
  assert.deepEqual(await (await post({})).json(), { ok: true, outcome: "difference" });
  outcome = "schema_unavailable";
  assert.equal((await post({})).status, 503);
});
