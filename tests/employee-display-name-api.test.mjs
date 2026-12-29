// BABA-EMPLOYEE-DISPLAY-UX: the real list routes with an in-memory database. Labels come from the reads that already
// existed; the full name reaches only whoever could see it before. No environment and no remote client.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { runInThisContext } from "node:vm";
import ts from "typescript";

const external = createRequire(import.meta.url);
function loader(stubs) {
  const cache = new Map();
  return function load(file) {
    const path = resolve(file); if (cache.has(path)) return cache.get(path).exports;
    const loaded = { exports: {} }; cache.set(path, loaded);
    const code = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    const local = (name) => {
      if (stubs.has(name)) return stubs.get(name);
      if (name === "server-only") return {};
      if (!name.startsWith(".") && !name.startsWith("@/")) return external(name);
      let child = name.startsWith("@/") ? resolve(name.slice(2)) : resolve(dirname(path), name);
      if (!existsSync(child)) child += ".ts";
      return load(child);
    };
    runInThisContext(`(function(require,module,exports){${code}\n})`, { filename: path })(local, loaded, loaded.exports);
    return loaded.exports;
  };
}

const row = (id, name, full_name, extra = {}) => ({ id, username: `u${id}`, name, full_name, role: "staff", part: "bar", position: null, is_active: true, attendance_tracking_enabled: true,
  hire_date: "2026-01-01", termination_date: null, birth_date: "2000-05-06", is_system_account: false, payroll_eligible_override: null, ...extra });
const USERS = [
  row(30, "giang", "nguyễn trường giang"), row(33, "giang", "Hà Hương Giang"),
  row(41, "An", "Lê Văn An"), row(42, "An", "Lê Thị An", { is_active: false, termination_date: "2026-06-30" }),
  row(50, "Nhon", "Trần Bí Mật Nhơn"), row(60, "Boss", "Phạm Boss", { role: "owner", part: "owner" }),
];
/** Applies the select list like the database: a field that was not asked for is not there. */
function harness(role) {
  const reads = [];
  const from = (table) => {
    const filters = []; let fields = [], single = false;
    const q = {
      select(value) { fields = value.split(",").map((field) => field.trim()); reads.push({ table, fields }); return q; },
      eq(key, value) { filters.push((item) => !(key in item) || item[key] === value); return q; },
      maybeSingle() { single = true; return q; },
      then(done, failed) {
        const source = table === "users" ? USERS : table === "attendance_records" ? [{ id: 1, user_id: 30 }] : [];
        const data = source.filter((item) => filters.every((keep) => keep(item))).map((item) => Object.fromEntries(fields.map((field) => [field, item[field] ?? null])));
        return Promise.resolve({ data: single ? data[0] ?? null : data, error: null }).then(done, failed);
      },
    };
    for (const name of ["order", "gte", "lte", "limit", "in"]) q[name] = () => q;
    return q;
  };
  const actor = { id: 1, role, part: "bar" };
  const json = (value, init) => Response.json(value, typeof init === "number" ? { status: init } : init);
  const load = loader(new Map([
    ["next/server", { NextResponse: { json } }],
    ["@/lib/supabase/server", { supabaseServer: { from } }],
    ["@/lib/attendance/server-api", { requireAttendanceActor: async () => ({ ok: true, actor }), attendanceJson: json, attendanceAuthFailure: () => assert.fail("auth") }],
    ["@/lib/attendance/time", { getAttendanceWorkDate: () => "2026-12-29" }],
    ["@/lib/employee-level/server", { loadEmployeeLevelProgramVersions: async () => new Map(), applyEmployeeLevelProgramVersion: (user) => user, withEmployeeLevelInfo: (user) => ({ ...user, levelInfo: {} }) }],
    ["@/lib/bar/server-auth", { getBarServerActor: async () => ({ actor, response: null }) }],
    ["@/lib/bar/permissions", { canAssignBarZone: () => true, normalizeBarPermissionValue: (value) => value }],
    ["@/lib/ledger/server", { ledgerJson: json, requireLedgerActor: async () => ({ actor, response: null }) }],
  ]));
  const get = async (file, query = "") => { const response = await load(file).GET(new Request(`http://fixture/api${query}`)); assert.equal(response.status, 200); return response.json(); };
  return { get, reads };
}
const ATTENDANCE = "app/api/attendance/users/route.ts";
const FULL = { 30: "giang (Nguyễn)", 33: "giang (Hà)", 41: "An (Lê Văn An)", 42: "An (Lê Thị An)" };

test("owner and master get one label per same-named employee, the same in every month and also for those who left", async () => {
  for (const role of ["owner", "master"]) for (const query of ["?mode=month&month=2026-12", "?mode=month&month=2026-02", "?mode=leave_month&month=2026-12", ""]) {
    const { get, reads } = harness(role);
    const body = await get(ATTENDANCE, query);
    assert.deepEqual(body.displayNames, FULL, `${role} ${query}`);
    assert.equal(body.users.find((user) => user.id === 30).name, "giang", "the stored name stays");
    assert.ok(body.users.every((user) => !("full_name" in user)));
    assert.equal(reads.filter((read) => read.table === "users").length, 1);
  }
});

test("other roles get the family name where it is enough, the ID otherwise, and no full name anywhere in the answer", async () => {
  for (const role of ["staff", "leader", "manager"]) for (const [query, expected] of [
    ["", { 30: "giang (Nguyễn)", 33: "giang (Hà)", 41: "An (#41)" }], ["?mode=leave_month&month=2026-12", { 30: "giang (Nguyễn)", 33: "giang (Hà)", 41: "An (#41)" }],
    ["?mode=month&month=2026-06", { 30: "giang (Nguyễn)", 33: "giang (Hà)", 41: "An (#41)", 42: "An (#42)" }],
  ]) {
    const body = await harness(role).get(ATTENDANCE, query), text = JSON.stringify(body);
    assert.deepEqual(body.displayNames, expected, `${role} ${query}`);
    assert.doesNotMatch(text, /full_name|birth_date|Trường|Hương|Văn|Thị|Bí Mật|Trần/i);
  }
});

test("the single-employee read of the calendar stays as it was: no full name read, no label made from one person", async () => {
  const { get, reads } = harness("owner");
  const body = await get(ATTENDANCE, "?mode=admin_user_month&month=2026-12&user_id=30");
  assert.deepEqual(Object.keys(body).sort(), ["ok", "user"]);
  assert.ok(reads.every((read) => !read.fields.includes("full_name")));
});

test("BAR assignment names carry no full name and need no further read", async () => {
  const { get, reads } = harness("leader");
  const body = await get("app/api/bar/staff/route.ts");
  assert.deepEqual(Object.fromEntries(body.staff.map((person) => [person.id, person.name])), { 30: "giang (Nguyễn)", 33: "giang (Hà)", 41: "An", 50: "Nhon" });
  assert.doesNotMatch(JSON.stringify(body), /full_name|Trường|Hương|Văn|Bí Mật/i);
  assert.deepEqual(reads.map((read) => read.table), ["users", "bar_staff_profiles"]);
});

test("the advance list labels only the selection; the name for the memo and the ID for the request stay", async () => {
  const { get, reads } = harness("owner");
  const { employees } = await get("app/api/admin/ledger/payroll-advances/route.ts");
  assert.deepEqual(employees, [{ userId: 41, name: "An", part: "bar" }, { userId: 30, name: "giang", part: "bar", label: "giang (Nguyễn)" },
    { userId: 33, name: "giang", part: "bar", label: "giang (Hà)" }, { userId: 50, name: "Nhon", part: "bar" }]);
  assert.equal(reads.length, 1);
});
