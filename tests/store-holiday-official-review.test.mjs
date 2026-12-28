import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import vm from "node:vm";
import { PGlite } from "@electric-sql/pglite";
import ts from "typescript";
import * as holidayData from "../lib/store-settings/holidays-data.ts";
import * as policy from "../lib/store-settings/holidays-policy.ts";
import { isStoreDateKey } from "../lib/store-settings/business-time-core.ts";
import { matchVietnamHolidayDates } from "../lib/store-settings/vietnam-holiday-calendar.ts";
import * as holidayCalendar from "../lib/store-settings/vietnam-holiday-calendar.ts";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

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
      assert.deepEqual(matchVietnamHolidayDates(2027, tetDates.map(date => `2027-${date}`).reverse(),
        pair.map(date => `2027-${date}`)), { tetOption: tet, nationalDayOption: national });
    }
  }
});

test("invalid day selections cannot be converted to server options", () => {
  assert.deepEqual(matchVietnamHolidayDates(2027,
    ["03", "04", "06", "07", "09"].map(day => `2027-02-${day}`), ["2027-09-01", "2027-09-03"]),
  { tetOption: undefined, nationalDayOption: undefined });
  assert.equal(matchVietnamHolidayDates(2027, Array(5).fill("2027-02-06"), ["2027-09-02"]).tetOption, undefined);
});

test("one eligibility rule preserves 2026 and uses explicit selection regardless of official status", () => {
  for (const year of [2026, 2027]) for (const groupSize of [1, 5]) {
    for (const calendarConfirmed of [false, true]) for (const internalPayMultiplier of [null, 2]) {
      const holiday = { holidayDate: `${year}-01-01`, holidayGroup: "TEST", calendarConfirmed, internalPayMultiplier };
      const applies = year === 2026 ? groupSize === 1 || internalPayMultiplier === 2
        : internalPayMultiplier === 2;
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

test("release migration allows all six 2027 manifests via v2 with confirmation and explicit daily pay", async () => {
  const db = new PGlite();
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  const sequenceAcl = () => rows(`select relacl::text from pg_class
    where oid = 'public.store_holiday_official_reviews_id_seq'::regclass`);
  const snapshot = () => rows(`select to_jsonb(c) as calendar,
    (select jsonb_agg(to_jsonb(h) order by h.id) from public.store_holidays h where h.calendar_year = c.year) as days
    from public.store_holiday_calendars c where c.year = 2026`);
  const prepare = async (manifest, actor = 1) => (await rows(
    "select public.store_prepare_holiday_calendar_v2(2027,$1::jsonb,$2)->>'status' as status",
    [JSON.stringify(manifest), actor]
  ))[0].status;
  const legacy = year => rows(`select public.store_prepare_holiday_calendar_v1(
    $1,make_date($1,4,16),array[make_date($1,2,3),make_date($1,2,4),make_date($1,2,5),make_date($1,2,6),make_date($1,2,7)],
    make_date($1,9,1),null,null,1)->>'status' as generation,
    public.store_set_holiday_tet_option_v1($1,'two_before_three_after',
    array[make_date($1,2,4),make_date($1,2,5),make_date($1,2,6),make_date($1,2,7),make_date($1,2,8)],1)->>'status' as tet`, [year]);
  const eligible = () => rows(`select h.holiday_date::text, h.holiday_group, p.internal_pay_multiplier::float,
      c.status,c.source_url,c.source_published_at,c.confirmed_at,c.confirmed_by
    from public.store_holidays h join public.store_holiday_calendars c on c.year=h.calendar_year
    left join public.store_holiday_operation_policies p on p.holiday_id=h.id where c.year=2027 order by h.holiday_date`)
    .then(data => data.filter(row => policy.isBabaPremiumHoliday({
      holidayDate: row.holiday_date, holidayGroup: row.holiday_group,
      calendarConfirmed: policy.isOfficialHolidayCalendar(row), internalPayMultiplier: row.internal_pay_multiplier,
    }, 1)).map(row => row.holiday_date));
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create table public.users (id bigint primary key, role text, is_active boolean);
      insert into public.users values (1,'owner',true),(2,'manager',true),(3,'master',true);
      grant select on public.users to service_role;`);
    for (const file of migrations) await apply(db, file);
    await apply(db, "20261218142949_restrict_store_holiday_review_sequence_acl.sql");
    const before = await snapshot();
    const acl = await sequenceAcl();
    await apply(db, "20261218145222_release_2027_holiday_generation.sql");
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await sequenceAcl(), acl);
    await db.exec("set role service_role");
    for (const year of [2027, 2028]) assert.deepEqual(await legacy(year), [{ generation: "invalid_year", tet: "invalid_year" }]);
    assert.deepEqual(await rows("select year from public.store_holiday_calendars where year >= 2027"), []);
    for (const tet of ["before1", "before2", "before3"]) for (const national of ["before", "after"]) {
      await db.exec("begin");
      const manifest = buildHolidayManifest(2027, tet, national);
      assert.equal(await prepare(manifest, 2), "forbidden");
      assert.equal(await prepare(manifest), "ok");
      assert.equal(await prepare(manifest), "year_already_exists");
      assert.deepEqual(await legacy(2027), [{ generation: "invalid_year", tet: "invalid_year" }]);
      assert.deepEqual(await rows(`select holiday_date::text as date, holiday_code as code, name_ko as "nameKo", name_vi as "nameVi",
        is_employer_selected as "employerSelected" from public.store_holidays where calendar_year=2027 order by holiday_date`), manifest);
      assert.deepEqual(await eligible(), []);
      const selectedDates = [manifest[0].date, manifest.find(row => row.code === "TET").date];
      const selected = await rows("select id from public.store_holidays where calendar_year=2027 and holiday_date=any($1::date[])", [selectedDates]);
      for (const [index, { id }] of selected.entries()) {
        assert.equal((await rows("select public.store_toggle_holiday_operation_policy_v1($1,true,$2)->>'status' as status",
          [id, index ? 3 : 1]))[0].status, "ok");
      }
      assert.deepEqual(await eligible(), selectedDates);
      const [{ revision }] = await rows("select updated_at::text as revision from public.store_holiday_calendars where year=2027");
      assert.deepEqual(await rows(`select public.store_review_holiday_calendar_v1(
        2027,'https://example.test/notice','2026-12-01',$1::date[],$2,3)->>'status' as status`,
      [manifest.map(row => row.date), revision]), [{ status: "confirmed" }]);
      assert.deepEqual(await eligible(), selectedDates);
      assert.deepEqual(await rows("select outcome, verified_by::int from public.store_holiday_official_reviews"),
        [{ outcome: "confirmed", verified_by: 3 }]);
      await assert.rejects(db.exec("delete from public.store_holidays where calendar_year=2027"), /confirmed statutory holiday dates are immutable/);
      await db.exec("rollback");
    }
    assert.deepEqual(await snapshot(), before);
    await db.exec("reset role");
  } finally {
    await db.close();
  }
});

test("draft revision preserves retained selections, audits removal, and fences review and edits", async () => {
  const db = new PGlite();
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  const initial = buildHolidayManifest(2090, "before1", "before");
  const proposed = buildHolidayManifest(2090, "before3", "after");
  const current = async () => (await rows("select updated_at::text as revision from public.store_holiday_calendars where year=2090"))[0].revision;
  const days = () => rows(`select h.id, h.holiday_date::text as date, p.internal_pay_multiplier::int as premium
    from public.store_holidays h left join public.store_holiday_operation_policies p on p.holiday_id=h.id
    where h.calendar_year=2090 order by h.holiday_date`);
  const revise = async (manifest, revision, actor = 1, year = 2090) => (await rows(
    "select public.store_revise_draft_holiday_calendar_v1($1,$2::jsonb,$3,$4)->>'status' as status",
    [year, JSON.stringify(manifest), revision, actor]
  ))[0].status;
  const review = async (dates, revision) => (await rows(
    "select public.store_review_holiday_calendar_v1(2090,'https://example.test/notice','2026-12-01',$1::date[],$2,3)->>'status' as status",
    [dates, revision]
  ))[0].status;
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create table public.users (id bigint primary key, role text, is_active boolean);
      insert into public.users values (1,'owner',true),(2,'manager',true),(3,'master',true);
      grant select on public.users to service_role;`);
    for (const file of [...migrations, "20261218142949_restrict_store_holiday_review_sequence_acl.sql",
      "20261218145222_release_2027_holiday_generation.sql", "20261218153311_revise_draft_holiday_calendar.sql"]) await apply(db, file);
    const legacyBefore = await rows("select to_jsonb(h) as day from public.store_holidays h where calendar_year=2026 order by id");
    await db.exec("set role service_role");
    await rows("select public.store_prepare_holiday_calendar_v2(2090,$1::jsonb,1)", [JSON.stringify(initial)]);
    const first = await days();
    const kept = first.find(row => row.date === "2090-01-01");
    const removed = first.find(row => row.date === "2090-09-01");
    for (const row of [kept, removed]) await rows("select public.store_toggle_holiday_operation_policy_v1($1,true,1)", [row.id]);
    const before = await days();
    assert.equal(await review(initial.map(row => row.date).slice(1), await current()), "difference");
    const revision = await current();
    assert.equal(await revise(proposed, revision, 2), "forbidden");
    assert.equal(await revise(proposed, null, 1, 2026), "calendar_locked");
    assert.equal(await revise([proposed[1], ...proposed.slice(1)], revision), "invalid_dates");
    assert.deepEqual(await days(), before);

    // Force an audit failure after the row mutations to exercise transaction rollback.
    await db.exec("reset role; alter table public.store_holiday_schedule_revisions add check (false); set role service_role");
    assert.equal(await revise(proposed, revision), "invalid_dates");
    assert.deepEqual(await days(), before);
    assert.equal(await current(), revision);
    await db.exec("reset role; alter table public.store_holiday_schedule_revisions drop constraint store_holiday_schedule_revisions_check; set role service_role");

    assert.equal(await revise(proposed, revision, 3), "ok");
    assert.equal(await revise(initial, revision), "stale");
    assert.equal(await review(initial.map(row => row.date), revision), "stale");
    const after = await days();
    assert.deepEqual(after.map(row => row.date), proposed.map(row => row.date));
    assert.deepEqual(after.filter(row => row.premium === 2), [{ ...kept, premium: 2 }]);
    assert.deepEqual(await rows("select holiday_id from public.store_holiday_operation_policies where holiday_id=$1", [removed.id]), []);
    assert.deepEqual(await rows("select source_url,source_published_at,status from public.store_holiday_calendars where year=2090"),
      [{ source_url: null, source_published_at: null, status: "draft" }]);
    const [audit] = await rows("select revised_by::int,previous_schedule,revised_schedule,revised_at from public.store_holiday_schedule_revisions");
    assert.equal(audit.revised_by, 3);
    assert.ok(audit.revised_at);
    assert.equal(audit.previous_schedule.find(row => row.date === removed.date).internalPayMultiplier, 2);
    assert.deepEqual(audit.revised_schedule.map(row => row.date), after.map(row => row.date));
    assert.equal(await review(proposed.map(row => row.date), await current()), "confirmed");
    assert.equal(await revise(initial, await current()), "calendar_locked");
    assert.deepEqual(await days(), after);
    assert.deepEqual(await rows("select to_jsonb(h) as day from public.store_holidays h where calendar_year=2026 order by id"), legacyBefore);
    await assert.rejects(db.exec("delete from public.store_holiday_schedule_revisions"), /permission denied/);
    await db.exec("reset role; set role authenticated");
    await assert.rejects(rows("select public.store_revise_draft_holiday_calendar_v1(2090,'[]',null,1)"), /permission denied/);
  } finally {
    await db.close();
  }
});

test("initial premium and calendar writes are atomic, with only selected dates stored", async () => {
  const db = new PGlite();
  const rows = async (sql, params) => (await db.query(sql, params)).rows;
  const manifest = buildHolidayManifest(2027, "before2", "before");
  const payDates = ["2027-01-01", "2027-02-06"];
  const prepare = async (dates, actor = 1) => (await rows(`
    select public.store_prepare_holiday_calendar_with_premiums_v1(2027,$1::jsonb,$2::date[],$3)->>'status' as status
  `, [JSON.stringify(manifest), dates, actor]))[0].status;
  const calendars = () => rows("select year,status from public.store_holiday_calendars where year=2027");
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create table public.users (id bigint primary key, role text, is_active boolean);
      insert into public.users values (1,'owner',true),(2,'manager',true),(3,'master',true);
      grant select on public.users to service_role;`);
    for (const file of [...migrations, "20261218142949_restrict_store_holiday_review_sequence_acl.sql",
      "20261218145222_release_2027_holiday_generation.sql", "20261218153311_revise_draft_holiday_calendar.sql",
      "20261218162203_prepare_holiday_calendar_with_premiums.sql"]) await apply(db, file);
    const original2026 = await rows("select to_jsonb(h) as day from public.store_holidays h where calendar_year=2026 order by id");
    await db.exec("set role authenticated");
    await assert.rejects(prepare(payDates), /permission denied/);
    await db.exec("reset role; set role service_role");
    assert.equal(await prepare(payDates, 2), "forbidden");
    for (const invalid of [["2027-09-03"], ["2027-01-01", "2027-01-01"], [null]]) {
      assert.equal(await prepare(invalid), "invalid_premium_dates");
    }
    assert.deepEqual(await calendars(), []);
    await db.exec(`reset role; alter table public.store_holiday_operation_policies
      add constraint fixture_reject_premium check (false); set role service_role`);
    await assert.rejects(prepare(payDates), /fixture_reject_premium/);
    assert.deepEqual(await calendars(), []);
    assert.deepEqual(await rows("select id from public.store_holidays where calendar_year=2027"), []);
    await db.exec("reset role; alter table public.store_holiday_operation_policies drop constraint fixture_reject_premium; set role service_role");
    assert.equal(await prepare(payDates, 3), "ok");
    assert.equal(await prepare(["2027-09-02"]), "year_already_exists");
    assert.deepEqual(await calendars(), [{ year: 2027, status: "draft" }]);
    assert.equal((await rows("select count(*)::int as count from public.store_holidays where calendar_year=2027"))[0].count, 13);
    const saved = await rows(`select h.holiday_date::text as date, h.holiday_group, p.internal_pay_multiplier::int as multiplier
      from public.store_holidays h join public.store_holiday_operation_policies p on p.holiday_id=h.id
      where h.calendar_year=2027 order by h.holiday_date`);
    assert.deepEqual(saved.map(row => row.date), payDates);
    for (const row of saved) assert.equal(policy.isBabaPremiumHoliday({
      holidayDate: row.date, holidayGroup: row.holiday_group, internalPayMultiplier: row.multiplier, calendarConfirmed: false,
    }, 1), true);
    assert.deepEqual(await rows("select to_jsonb(h) as day from public.store_holidays h where calendar_year=2026 order by id"), original2026);
    await db.exec("reset role");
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

test("calendar reads pin the revision, dates and pay selections to one request during a concurrent edit", async () => {
  let finishEdit;
  const editCommitted = new Promise(resolve => { finishEdit = resolve; });
  const queries = [];
  const oldDate = {
    id: 1, holiday_date: "2027-09-01", holiday_code: "NATIONAL_DAY", holiday_group: "NATIONAL_DAY",
    store_holiday_operation_policies: { internal_pay_multiplier: 2 },
  };
  const newDate = {
    id: 2, holiday_date: "2027-09-03", holiday_code: "NATIONAL_DAY", holiday_group: "NATIONAL_DAY",
    store_holiday_operation_policies: null,
  };
  const draft = { year: 2027, country_code: "VN", status: "draft", updated_at: "2026-12-18T08:00:00Z" };
  const revised = { ...draft, updated_at: "2026-12-18T08:01:00Z" };
  let state = { calendar: draft, holidays: [oldDate] };
  const server = load("lib/store-settings/holidays-server.ts", {
    "server-only": {},
    "@/lib/store-settings/holidays-policy": policy,
    "@/lib/store-settings/holidays-data": holidayData,
    "@/lib/supabase/server": { supabaseServer: { from(table) {
      let columns;
      let year;
      return {
        select(value) { columns = value; return this; },
        eq(_key, value) { year = value; return this; },
        order(_key, options) {
          if (table === "store_holidays") {
            queries.push(table);
            return Promise.resolve({ data: structuredClone(state.holidays) });
          }
          assert.equal(options.referencedTable, "holidays");
          return this;
        },
        async maybeSingle() {
          queries.push(table);
          if (!columns.includes("holidays:store_holidays(")) {
            // A separate calendar read can start after the edit while a
            // separate date read still returns the old payload.
            await editCommitted;
            return { data: structuredClone(state.calendar) };
          }
          const snapshot = structuredClone(state);
          await editCommitted;
          return { data: snapshot.calendar?.year === year ? { ...snapshot.calendar, holidays: snapshot.holidays } : null };
        },
      };
    } } },
  });
  const pending = server.loadHolidayCalendar(2027);
  state = { calendar: revised, holidays: [newDate] };
  finishEdit();
  const before = await pending;
  assert.equal(before.calendar.revision, draft.updated_at);
  assert.deepEqual(Array.from(before.holidays, day => [day.holidayDate, day.internalPayMultiplier]),
    [["2027-09-01", 2]]);
  const after = await server.loadHolidayCalendar(2027);
  assert.equal(after.calendar.revision, revised.updated_at);
  assert.deepEqual(Array.from(after.holidays, day => [day.holidayDate, day.internalPayMultiplier]),
    [["2027-09-03", null]]);
  assert.deepEqual(queries, ["store_holiday_calendars", "store_holiday_calendars"]);

  state = { calendar: { ...revised, status: "confirmed", source_url: "https://example.test/notice",
    source_published_at: "2026-12-18", confirmed_at: revised.updated_at, confirmed_by: 1 }, holidays: [newDate] };
  assert.equal((await server.loadHolidayCalendar(2027)).holidays[0].calendarConfirmed, true);
  assert.equal((await server.loadHolidayCalendar(2028)).calendar, null);
  assert.equal((await server.loadHolidayCalendar(2028)).holidays.length, 0);
});

test("existing schema without the migration keeps reads and legacy policy available, and future writes fail closed", async () => {
  const queries = [];
  const rpcCalls = [];
  const server = load("lib/store-settings/holidays-server.ts", {
    "server-only": {},
    "@/lib/store-settings/holidays-policy": policy,
    "@/lib/store-settings/holidays-data": holidayData,
    "@/lib/supabase/server": { supabaseServer: {
      rpc: async (name, args) => {
        rpcCalls.push([name, args]);
        return { error: { code: "PGRST202", message: name } };
      },
      from: name => ({
        select(columns) {
          queries.push([name, columns]);
          return this;
        },
        eq(_column, value) { this.year = value; return this; },
        order() {
          if (name !== "store_holidays") return this;
          return { data: [{ id: 1, holiday_date: `${this.year}-01-01`, holiday_group: "NEW_YEAR",
            store_holiday_operation_policies: { internal_pay_multiplier: 2 },
            store_holiday_calendars: { status: "draft" } }], error: null };
        },
        maybeSingle() {
          return { data: { year: this.year, country_code: "VN", status: "draft", holidays: [
            { id: 1, holiday_date: `${this.year}-01-01`, holiday_group: "NEW_YEAR",
              store_holiday_operation_policies: { internal_pay_multiplier: 2 } },
          ] } };
        },
        limit() { return { error: { code: "PGRST205" } }; },
      }),
    } },
  });
  assert.equal((await server.loadPayrollHolidayPremiumPoliciesForMonth("2026-01")).length, 1);
  assert.equal((await server.loadPayrollHolidayPremiumPoliciesForMonth("2027-01")).length, 1);
  assert.equal((await server.loadHolidaysForMonth("2027-01")).length, 1);
  assert.equal(queries.length, 3);
  assert.doesNotMatch(queries[0][1], /store_holiday_calendars/);
  assert.equal(queries[1][0], "store_holiday_calendars");
  assert.match(queries[1][1], /holidays:store_holidays/);
  assert.equal((await server.loadHolidayReviews(2027)).available, false);
  assert.equal(await server.prepareHolidayManifest(2028, [], 1), "schema_unavailable");
  const dates = ["2028-01-01"];
  assert.equal(await server.prepareHolidayManifest(2028, [], 1, dates), "schema_unavailable");
  assert.deepEqual(rpcCalls.map(([name]) => name),
    ["store_prepare_holiday_calendar_v2", "store_prepare_holiday_calendar_with_premiums_v1"]);
  assert.equal(rpcCalls[1][1].p_premium_dates, dates);
  assert.equal(await server.reviseHolidayManifest(2028, [], null, 1), "schema_unavailable");
  assert.equal(await server.reviewHolidayCalendar(2028, "", "", [], null, 1), "schema_unavailable");
});

test("2027 prepare route uses only v2 and waits for the DB release safely", async () => {
  const calls = [];
  let result = "generation_held";
  const actor = { id: 1, role: "owner" };
  const scheduled = [];
  const route = load("app/api/admin/store-settings/holidays/prepare-year/route.ts", {
    "@/lib/notifications/types": { HOLIDAY_NOTIFICATION_TYPE: "system.holiday_unprepared" },
    "@/lib/notifications/work": { scheduleWorkSubject: (...args) => scheduled.push(args) },
    "next/server": { NextResponse: { json: Response.json } },
    "@/lib/store-settings/server": { getStoreSettingsActor: async () => ({ actor }),
      canMutateStoreSettings: value => value.role === "owner" },
    "@/lib/store-settings/holidays-data": holidayData,
    "@/lib/store-settings/vietnam-holiday-calendar": {},
    "@/lib/store-settings/holidays-server": { prepareHolidayCalendar: async () => assert.fail("Legacy RPC called"),
      prepareHolidayManifest: async (year, rows, actor, dates) => {
        calls.push([year, rows, actor, Array.from(dates)]);
        return result;
      } },
  });
  const request = year => new Request("https://example.test", { method: "POST",
    body: JSON.stringify({ year, tetOption: "before1", nationalDayOption: "after" }) });
  actor.role = "manager";
  assert.equal((await route.POST(request(2027))).status, 403);
  assert.equal(calls.length, 0);
  actor.role = "owner";
  for (result of ["generation_held", "schema_unavailable"]) {
    const unavailable = await route.POST(request(2027));
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).code, "SCHEMA_UNAVAILABLE");
  }
  result = "ok";
  assert.deepEqual(await (await route.POST(request(2027))).json(), { ok: true, year: 2027 });
  const manifest = buildHolidayManifest(2027, "before1", "after");
  assert.deepEqual(calls, Array.from({ length: 3 }, () => [2027, manifest, 1, []]));
  const withPremium = premiumDates => new Request("https://example.test", { method: "POST",
    body: JSON.stringify({ year: 2027, tetOption: "before1", nationalDayOption: "after", premiumDates }) });
  for (const invalid of [["2027-09-01"], ["2027-01-01", "2027-01-01"], [1]]) {
    assert.equal((await route.POST(withPremium(invalid))).status, 400);
  }
  assert.equal(calls.length, 3);
  const selected = ["2027-01-01", "2027-09-03"];
  result = "schema_unavailable";
  assert.equal((await route.POST(withPremium(selected))).status, 503);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[3], [2027, manifest, 1, selected]);
  result = "ok";
  assert.equal((await route.POST(withPremium(selected))).status, 200);
  assert.deepEqual(scheduled, Array.from({ length: 2 }, () => ["system.holiday_unprepared", 2027]), "a saved year only");
});

test("official review route validates source, dates and role before calling the transactional RPC", async () => {
  const calls = [];
  const actor = { id: 1, role: "manager" };
  let outcome = "stale";
  const route = load("app/api/admin/store-settings/holidays/review/route.ts", {
    "next/server": { NextResponse: { json: Response.json } },
    "@/lib/store-settings/business-time-core": { isStoreDateKey },
    "@/lib/store-settings/holidays-data": holidayData,
    "@/lib/store-settings/vietnam-holiday-calendar": holidayCalendar,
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
  assert.deepEqual(calls[0].slice(0, 7), [2028, defaults.sourceUrl, defaults.publishedAt, defaults.dates, null, 1, null]);
  assert.deepEqual(calls[0][7], buildHolidayManifest(2028, "before2", "before").map(row => row.date));
  outcome = "difference";
  assert.deepEqual(await (await post({})).json(), { ok: true, outcome: "difference" });
  outcome = "schema_unavailable";
  assert.equal((await post({})).status, 503);
});

test("draft revision route validates roles, a future year and canonical options before writing", async () => {
  const actor = { id: 1, role: "manager" };
  const calls = [];
  let result = "schema_unavailable";
  const route = load("app/api/admin/store-settings/holidays/revise-year/route.ts", {
    "next/server": { NextResponse: { json: Response.json } },
    "@/lib/common/business-time": { getVietnamDateParts: () => ({ year: 2026 }) },
    "@/lib/store-settings/server": { getStoreSettingsActor: async () => ({ actor }),
      canMutateStoreSettings: value => value.role === "owner" },
    "@/lib/store-settings/holidays-data": holidayData,
    "@/lib/store-settings/holidays-server": { reviseHolidayManifest: async (...args) => { calls.push(args); return result; } },
  });
  const request = patch => new Request("https://example.test", { method: "POST", body: JSON.stringify({
    year: 2027, tetOption: "before2", nationalDayOption: "after", revision: null, ...patch,
  }) });
  assert.equal((await route.POST(request({}))).status, 403);
  actor.role = "owner";
  assert.equal((await route.POST(request({ tetOption: "invalid" }))).status, 400);
  assert.equal((await route.POST(request({ revision: "invalid" }))).status, 400);
  assert.equal((await route.POST(request({ dates: [] }))).status, 400);
  assert.deepEqual(calls, []);
  assert.equal((await route.POST(request({}))).status, 503);
  assert.deepEqual(calls[0], [2027, buildHolidayManifest(2027, "before2", "after"), null, 1]);
  result = "stale";
  assert.equal((await route.POST(request({}))).status, 409);
  result = "ok";
  assert.deepEqual(await (await route.POST(request({}))).json(), { ok: true, year: 2027 });
});

test("BABA selection survives official review, reload and the attendance and payroll premium calculation",
  { skip: !process.env.PLAYWRIGHT_MODULE_PATH }, async () => {
    const db = new PGlite();
    let fixture;
    let reviewReadFails = false;
    const query = async (sql, args) => (await db.query(sql, args)).rows;
    try {
      await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
        create table public.users (id bigint primary key, role text, is_active boolean);
        insert into public.users values (1,'owner',true);
        grant select on public.users to service_role;`);
      for (const file of [...migrations, "20261218142949_restrict_store_holiday_review_sequence_acl.sql",
        "20261218145222_release_2027_holiday_generation.sql", "20261218153311_revise_draft_holiday_calendar.sql",
        "20261218162203_prepare_holiday_calendar_with_premiums.sql", "20261218171207_separate_baba_holiday_selection.sql"]) await apply(db, file);
      const legacy = await query("select to_jsonb(h) as day from public.store_holidays h where calendar_year=2026 order by id");
      await db.exec("set role service_role");
      const common = {
        "next/server": { NextResponse: { json: Response.json } },
        "@/lib/store-settings/business-time-core": { isStoreDateKey },
        "@/lib/store-settings/holidays-data": holidayData,
        "@/lib/store-settings/vietnam-holiday-calendar": holidayCalendar,
        "@/lib/store-settings/server": { getStoreSettingsActor: async () => ({ actor: { id: 1 } }), canMutateStoreSettings: () => true },
      };
      const adapter = load("lib/store-settings/holidays-server.ts", {
        "server-only": {}, "@/lib/store-settings/holidays-data": holidayData, "@/lib/store-settings/holidays-policy": policy,
        "@/lib/supabase/server": { supabaseServer: {
          async rpc(name, args) {
            const calls = {
              store_save_baba_holiday_selection_v1: ["$1,$2::jsonb,$3,$4,$5",
                [args.p_year, JSON.stringify(args.p_selection), args.p_expected_revision, args.p_actor_user_id, args.p_create]],
              store_confirm_baba_holiday_calendar_v1: ["$1,$2,$3,$4::date[],$5,$6,$7::jsonb,$8::date[]",
                [args.p_year, args.p_source_url, args.p_source_published_at, args.p_official_dates, args.p_expected_revision,
                  args.p_actor_user_id, args.p_rows && JSON.stringify(args.p_rows), args.p_calculated_dates]],
              store_toggle_baba_holiday_premium_v1: ["$1,$2,$3,$4", [args.p_year, args.p_date, args.p_selected, args.p_actor_user_id]],
            };
            assert.ok(Object.hasOwn(calls, name), name);
            const [placeholders, values] = calls[name];
            const data = await query(`select public.${name}(${placeholders}) as result`, values);
            return { data: data[0].result };
          },
          from(table) {
            let year;
            return { select() { return this; }, eq(_key, value) { year = value; return this; },
              order() { return this; },
              async maybeSingle() {
                assert.equal(table, "store_holiday_calendars");
                const rows = await query(`select c.*,coalesce((select jsonb_agg(to_jsonb(h) ||
                  jsonb_build_object('store_holiday_operation_policies', to_jsonb(p)) order by h.holiday_date)
                  from public.store_holidays h left join public.store_holiday_operation_policies p on p.holiday_id=h.id
                  where h.calendar_year=c.year),'[]'::jsonb) as holidays
                  from public.store_holiday_calendars c where year=$1`, [year]);
                return { data: rows[0] ?? null };
              },
              limit() {
                assert.equal(table, "store_holiday_official_reviews");
                if (reviewReadFails) return Promise.resolve({ error: { message: "Fixture unavailable" } });
                return query("select * from public.store_holiday_official_reviews where calendar_year=$1 order by id desc limit 20", [year])
                  .then(data => ({ data }));
              },
            };
          },
        } },
      });
      const endpoints = { ...common, "@/lib/store-settings/holidays-server": adapter,
        "@/lib/notifications/types": {}, "@/lib/notifications/work": { scheduleWorkSubject() {} } };
      const prepare = load("app/api/admin/store-settings/holidays/prepare-year/route.ts", endpoints).POST;
      const review = load("app/api/admin/store-settings/holidays/review/route.ts", endpoints).POST;
      const { GET: read, POST: toggle } = load("app/api/admin/store-settings/holidays/route.ts", endpoints);
      const { GET: attendance } = load("app/api/attendance/holidays/route.ts", {
        "@/lib/attendance/server-api": { requireAttendanceActor: async () => ({ ok: true }),
          attendanceJson: (body, status) => Response.json(body, { status }) },
        "@/lib/store-settings/holidays-server": adapter,
      });
      fixture = await maintenanceFixture("app/(protected)/admin/settings/store/page.tsx", {
        "@/components/Container": "module.exports=({children})=>children;",
        "@/components/notifications/NotificationSettingsTab": "module.exports=()=>null;",
      });
      const { page } = fixture;
      await page.clock.setFixedTime(new Date("2026-12-19T12:00:00+07:00"));
      await page.setViewportSize({ width: 320, height: 850 });
      await page.evaluate(() => {
        localStorage.setItem("baba_user", JSON.stringify({ id: 1, role: "owner" }));
        window.fetch = window.qa.fetch;
        window.mount();
      });
      async function respond(index) {
        await page.waitForFunction(i => !!window.qa.requests[i], index);
        const wire = await page.evaluate(i => {
          const { url, init } = window.qa.requests[i];
          return { url, method: init?.method ?? "GET", body: init?.body };
        }, index);
        const req = new Request(new URL(wire.url, "https://example.test"), { method: wire.method, body: wire.body });
        const post = wire.url.endsWith("/prepare-year") ? prepare : toggle;
        const resp = wire.method === "POST" ? await post(req) : await read(req);
        assert.equal(resp.status, 200);
        const body = await resp.json();
        await page.evaluate(({ index, body }) => window.qa.requests[index].resolve(Response.json(body)), { index, body });
        return body;
      }
      await page.waitForFunction(() => !!window.qa.requests[0]);
      await page.evaluate(() => window.qa.requests[0].resolve(Response.json({
        ok: true, overview: { businessDate: "2026-12-19", current: null, scheduled: null }, capabilities: { mutate: true, audit: false },
      })));
      await page.getByRole("button", { name: "공휴일", exact: true }).click();
      await respond(1);
      await respond(2);
      await page.getByRole("button", { name: "다음 연도" }).click();
      await page.getByRole("button", { name: "2027년 공휴일 준비", exact: true }).click();
      const dialog = page.getByRole("dialog");
      const submit = dialog.getByRole("button", { name: "준비 완료" });
      assert.equal(await submit.isEnabled(), true);
      const tet = ["2027-02-03", "2027-02-05", "2027-02-06", "2027-02-09"];
      for (const date of [...tet, "2027-09-02", "2027-09-03"]) await dialog.getByRole("button", { name: date, exact: true }).click();
      const payButtons = dialog.getByTestId("holiday-prepare-premiums").getByRole("button");
      assert.deepEqual(await payButtons.allTextContents(), Array(12).fill("200%"));
      for (const button of await payButtons.all()) {
        if (!/^(01\/01|09\/03)/.test(await button.getAttribute("aria-label"))) await button.click();
      }
      await page.getByText("4일 선택", { exact: true }).waitFor();
      await page.getByText("2일 선택", { exact: true }).waitFor();
      await submit.click();
      await respond(3);
      const saved = await respond(4);
      await dialog.waitFor({ state: "detached" });
      assert.equal(await page.getByTestId("baba-holiday-list").getByRole("listitem").count(), 12);
      assert.equal(await page.getByTestId("baba-holiday-list").getByText("200%", { exact: true }).count(), 2);
      assert.deepEqual(saved.holidays, []);
      assert.deepEqual(saved.calendar.babaSelection.rows.filter(row => row.code === "TET").map(row => row.date), tet);
      assert.deepEqual(saved.calendar.babaSelection.rows.filter(row => row.code === "NATIONAL_DAY").map(row => row.date), ["2027-09-02", "2027-09-03"]);
      assert.deepEqual(saved.calendar.babaSelection.premiumDates, ["2027-01-01", "2027-09-03"]);
      reviewReadFails = true;
      const partial = await read(new Request("https://example.test/api/admin/store-settings/holidays?year=2027"));
      assert.equal(partial.status, 200);
      const partialData = await partial.json();
      assert.deepEqual(partialData.calendar.babaSelection, saved.calendar.babaSelection);
      assert.deepEqual(partialData.review, { available: false, reviews: [] });
      reviewReadFails = false;
      assert.deepEqual(await query("select to_jsonb(h) as day from public.store_holidays h where calendar_year=2026 order by id"), legacy);
      assert.deepEqual(await query("select id from public.store_holidays where calendar_year=2027"), []);
      assert.equal((await query(`select public.store_save_baba_holiday_selection_v1(
        2028,'{"rows":[],"premiumDates":[]}',null,1,true)->>'status' as status`))[0].status, "ok");
      const official = buildHolidayManifest(2027, "before2", "before");
      const officialDates = official.map(row => row.date);
      const monthRequest = new Request("https://example.test/attendance/holidays?month=2027-09");
      async function assertPremiumDuringReview() {
        const attendanceDates = (await (await attendance(monthRequest)).json()).holidays;
        assert.deepEqual(attendanceDates.map(row => [row.holidayDate, row.internalPayMultiplier, row.isPaidHoliday]),
          [["2027-09-03", 2, false]]);
        const premiums = await adapter.loadPayrollHolidayPremiumPoliciesForMonth("2027-09");
        assert.deepEqual(premiums.map(row => [row.holidayDate, row.effectivePayMultiplier, row.id]), [["2027-09-03", 2, null]]);
        const computed = calculateSelectionPayroll(premiums);
        assert.deepEqual(computed.items.filter(row => row.category === "holiday_work_premium")
          .map(row => [row.businessDate, row.amount, row.sourceSnapshot.holidayId]), [["2027-09-03", 500_000, null]]);
        return computed;
      }
      const beforeReview = JSON.stringify(await assertPremiumDuringReview());
      const submitReview = async (dates, revision) => {
        const response = await review(new Request("https://example.test/api/admin/store-settings/holidays/review", {
          method: "POST",
          body: JSON.stringify({ year: 2027, revision, dates, sourceUrl: "https://example.test/notice", publishedAt: "2026-12-01" }),
        }));
        assert.equal(response.status, 200);
        return response.json();
      };
      assert.deepEqual(await submitReview([...officialDates.slice(0, -1), "2027-12-01"], saved.calendar.revision),
        { ok: true, outcome: "difference" });
      const difference = await (await read(new Request("https://example.test/api/admin/store-settings/holidays?year=2027"))).json();
      assert.equal(difference.review.reviews[0].outcome, "difference");
      assert.deepEqual(difference.holidays, []);
      assert.deepEqual(difference.calendar.babaSelection, saved.calendar.babaSelection);
      assert.equal(JSON.stringify(await assertPremiumDuringReview()), beforeReview);
      assert.deepEqual(await submitReview(officialDates, difference.calendar.revision), { ok: true, outcome: "confirmed" });
      await page.getByRole("button", { name: "운영시간", exact: true }).click();
      await page.getByRole("button", { name: "공휴일", exact: true }).click();
      await respond(5);
      const confirmed = await respond(6);
      await page.getByRole("button", { name: "다음 연도" }).click();
      const banner = page.locator("#holiday-official-review");
      await banner.getByRole("button", { name: /확인 완료/ }).click();
      assert.equal(await banner.getByTestId("official-holiday-review-dates").getByRole("listitem").count(), officialDates.length);
      assert.deepEqual(confirmed.calendar.babaSelection.premiumDates, ["2027-01-01", "2027-09-03"]);
      assert.deepEqual(confirmed.review.reviews.map(row => row.outcome), ["confirmed", "difference"]);
      assert.deepEqual((await query("select holiday_date::text as date from public.store_holidays where calendar_year=2027 order by holiday_date"))
        .map(row => row.date), officialDates);
      assert.deepEqual(confirmed.calendar.babaSelection, saved.calendar.babaSelection);
      const computed = await assertPremiumDuringReview();
      const savedSnapshot = JSON.stringify(computed);
      assert.equal(savedSnapshot, beforeReview);
      const switcher = page.getByTestId("baba-holiday-list").getByRole("button", { name: /^09\/03/ });
      assert.equal(await switcher.getAttribute("aria-pressed"), "true");
      await switcher.click();
      assert.equal((await respond(7)).selected, false);
      const off = await respond(8);
      assert.equal(off.calendar.revision, confirmed.calendar.revision);
      assert.equal(off.calendar.needsReview, false);
      assert.deepEqual(off.calendar.babaSelection.premiumDates, ["2027-01-01"]);
      assert.deepEqual((await (await attendance(monthRequest)).json()).holidays, []);
      assert.equal(calculateSelectionPayroll(await adapter.loadPayrollHolidayPremiumPoliciesForMonth("2027-09"))
        .items.some(row => row.category === "holiday_work_premium"), false);
      assert.equal(JSON.stringify(computed), savedSnapshot);
      await switcher.click();
      assert.equal((await respond(9)).selected, true);
      assert.equal((await respond(10)).calendar.revision, confirmed.calendar.revision);
      assert.equal((await (await attendance(monthRequest)).json()).holidays[0].holidayDate, "2027-09-03");
    } finally {
      await fixture?.close();
      await db.close();
    }
  });

function calculateSelectionPayroll(policies) {
  const requirePackage = createRequire(import.meta.url);
  const modules = new Map();
  function local(file) {
    if (modules.has(file)) return modules.get(file).exports;
    const entry = { exports: {} };
    modules.set(file, entry);
    const compiled = ts.transpileModule(readFileSync(file, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    new Function("require", "module", "exports", compiled)(name => {
      if (name === "server-only" || name === "@/lib/supabase/server") return {};
      if (name.startsWith("@/") || name.startsWith(".")) {
        const path = name.startsWith("@/") ? name.slice(2) : resolve(dirname(file), name);
        return local(resolve(path.endsWith(".ts") ? path : path + ".ts"));
      }
      return requirePackage(name);
    }, entry, entry.exports);
    return entry.exports;
  }
  const { calculatePayrollBatch } = local(resolve("lib/payroll/monthly-run.ts"));
  const dates = ["2027-09-02", "2027-09-03"];
  return calculatePayrollBatch({
    month: "2027-09", dates,
    users: [{ id: 1, name: "Isolated employee", username: "fixture", role: "staff", is_active: true,
      hire_date: "2025-11-13", is_system_account: false, payroll_eligible_override: true, level_program_enabled: false }],
    attendance: dates.map((date, index) => ({ id: index + 1, user_id: 1, status: "done", work_date: date,
      check_in_at: `${date}T09:00:00+07:00`, check_out_at: `${date}T18:00:00+07:00`,
      approval_status: "approved", late_minutes: 0, early_leave_minutes: 0, work_minutes: 540 })),
    contracts: [{ id: 1, userId: 1, payType: "daily", calculationBasis: "minute", baseSalary: 500_000, fixedRaiseAmount: 0,
      standardWorkdays: 26, standardMinutesPerDay: 540, timeBlockMinutes: 1, roundingMode: "none",
      lateAdjustmentMode: "separate", earlyLeaveAdjustmentMode: "separate", overtimeMode: "requires_approval",
      paidLeaveMode: "unpaid", effectiveFrom: "2026-01-01", effectiveTo: null, revision: 1 }],
    schedules: [{ id: 1, userId: 1, startTime: "09:00", endTime: "18:00", unpaidBreakMinutes: 0,
      effectiveFrom: "2026-01-01", effectiveTo: null, revision: 1 }],
    lateNormalizedRecordIds: new Set(), settingsByDate: new Map(), extraWorkSettingsByDate: new Map(),
    holidayPremiumByDate: new Map(policies.map(row => [row.holidayDate, row])),
    decisionsByAttendanceId: new Map(), insuranceVersionsByUser: new Map(),
    insuranceGlobal: { employeeRateBp: 0, employerRateBp: 0, directorEnabled: false },
    penaltySettings: { lateMajorThresholdMinutes: 20, lateMinorPenaltyMinutes: 60, lateMajorPenaltyRateBp: 5000, unauthorizedAbsencePenaltyDays: 3 },
  })[0];
}
