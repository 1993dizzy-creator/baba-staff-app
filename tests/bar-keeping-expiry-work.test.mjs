import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import ts from "typescript";
import * as keeping from "../lib/bar/keeping.ts";
import * as permissions from "../lib/bar/permissions.ts";

const today = "2026-12-10";
const window = keeping.keepingExpiryWindow(today);

test("Vietnam calendar partitions expired, today, +14 and +15 before and after midnight", () => {
  const at = value => keeping.vietnamToday(new Date(value));
  assert.equal(at("2026-12-09T16:59:59.999Z"), "2026-12-09");
  assert.equal(at("2026-12-09T17:00:00.000Z"), today);
  assert.equal(at("2026-12-09T19:59:59.000Z"), today);
  assert.equal(at("2026-12-09T20:00:00.000Z"), today);
  assert.deepEqual(window, { today, through: "2026-12-24" });
  for (const [date, days, expired, soon] of [
    ["2026-12-25", 15, false, false], ["2026-12-24", 14, false, true],
    [today, 0, false, true], ["2026-12-09", -1, true, false],
    [null, null, false, false], ["infinity", null, false, false],
    ["2026-02-30", null, false, false], ["2026-12", null, false, false],
  ]) {
    assert.deepEqual(keeping.keepingExpiryState(date, today), { remainingDays: days, isExpired: expired, isExpirySoon: soon });
  }
  assert.equal(keeping.keepingExpiryState(today, "2026-12-11").isExpired, true);
  assert.equal(keeping.keepingExpiryWindow("2026-12-24").through, "2027-01-07");
});

function getHandler(path, imports) {
  const source = ts.transpileModule(readFileSync(path, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function("require", "exports", source)(name => {
    assert.ok(Object.hasOwn(imports, name), name);
    return imports[name];
  }, exports);
  return exports.GET;
}

test("actual routes count and filter PostgreSQL dates beyond a page and preserve authorization and status transitions", async () => {
  const db = new PGlite();
  try {
    const migration = readFileSync("supabase/migrations/202607150002_create_bar_keeping_management.sql", "utf8");
    const expiryIndex = migration.match(/create index bar_keepings_expiry_idx[^;]+;/i)[0];
    await db.exec(`
      create table bar_keepings (id int primary key, status text, expires_at date, remaining_percent int, zone_code text);
      ${expiryIndex}
      insert into bar_keepings select i, 'active', '2026-12-09'::date, case when i=1 then 0 else 40 end, case when i=1 then 'A1' else 'B1' end from generate_series(1,25) i;
      insert into bar_keepings values
        (26,'active','2026-12-10',50,'A1'),(27,'active','2026-12-24',50,'A1'),
        (28,'active','2026-12-25',50,'A1'),(29,'active',null,50,'A1'),
        (30,'closed','2026-12-09',50,'A1'),(31,'active','infinity',50,'A1');
      alter table bar_keepings add column updated_at timestamptz, add column thumbnail_path text;
    `);
    let actor = { role: "owner", part: "hall", is_active: true };
    let authFailure = 0;
    let failWork = false;
    let failLegacy = false;
    let commitBetweenExpiryReads = null;
    let expiredRead;
    let signs = 0;
    const calls = [];
    const supabaseServer = {
      from(table) {
        assert.equal(table, "bar_keepings");
        const values = [], where = [], ordering = [];
        let head = false, columns, range;
        function filter(column, operator, value) {
          assert.match(column, /^[a-z_]+$/);
          where.push(`${column} ${operator} $${values.push(value)}`);
          return query;
        }
        const query = {
          select(fields, options) { columns = fields; head = options?.head === true; return query; },
          eq: (column, value) => filter(column, "=", value),
          gte: (column, value) => filter(column, ">=", value),
          lt: (column, value) => filter(column, "<", value),
          lte: (column, value) => filter(column, "<=", value),
          abortSignal(signal) { assert.ok(signal instanceof AbortSignal); return query; },
          or(expression) {
            assert.equal(expression, "expires_at.is.null,expires_at.lt.0001-01-01,expires_at.gt.9999-12-31");
            where.push("(expires_at is null or expires_at < date '0001-01-01' or expires_at > date '9999-12-31')");
            return query;
          },
          order(column, { ascending }) { ordering.push(`${column} ${ascending ? "asc" : "desc"} nulls last`); return query; },
          range(start, end) { range = ` limit ${end - start + 1} offset ${start}`; return query; },
          then(resolve, reject) {
            const whereSql = where.length ? " where " + where.join(" and ") : "";
            calls.push({ head, columns, whereSql, range });
            const failed = head && (where.length > 1 ? failWork : failLegacy);
            const sql = `select ${head ? "count(*)::int count" : "*"} from bar_keepings${whereSql}${ordering.length ? " order by " + ordering.join(",") : ""}${range ?? ""}`;
            const perform = () => db.query(sql, values).then(({ rows }) => head ? { count: rows[0].count } : {
                data: rows.map(row => ({ ...row, expires_at: row.expires_at instanceof Date ? row.expires_at.toISOString().slice(0, 10) : row.expires_at, use_count: 0 })),
              });
            let result;
            if (failed) result = Promise.resolve({ error: new Error("fixture failed"), count: null });
            else if (commitBetweenExpiryReads && head && values[1] === keeping.KEEPING_MIN_EXPIRY_DATE) {
              result = expiredRead = perform().then(async count => {
                await db.exec(commitBetweenExpiryReads);
                return count;
              });
            } else if (commitBetweenExpiryReads && head && values[1] === today) {
              result = expiredRead.then(perform);
            } else result = perform();
            return result.then(resolve, reject);
          },
        };
        return query;
      },
    };
    const imports = {
      "next/server": { NextResponse: { json: (body, options) => Response.json(body, options) } },
      "@/lib/bar/keeping": { ...keeping, keepingExpiryWindow: () => window },
      "@/lib/bar/permissions": permissions,
      "@/lib/bar/server-auth": { getBarServerActor: async () => authFailure
        ? { response: Response.json({ ok: false }, { status: authFailure }) }
        : { actor, response: null } },
      "@/lib/supabase/server": { supabaseServer },
      "@/lib/notifications/types": {}, "@/lib/notifications/work": {},
      "@/lib/bar/zone-map": { isBarZoneCode: value => ["A1", "B1"].includes(value) },
      "@/lib/bar/keeping-server": { keepingInventoryNames: async () => new Map(), signedUrl: async () => { signs++; return null; } },
    };
    const getCounts = getHandler("app/api/bar/keepings/counts/route.ts", imports);
    const getList = getHandler("app/api/bar/keepings/route.ts", imports);
    const list = async params => (await getList({ nextUrl: new URL("https://fixture.test/?" + params) })).json();
    const read = async () => (await getCounts()).json();
    const counts = { active: 30, closed: 1 };
    const expiryWork = { expired: 25, soon: 2, unknown: 2 };
    for (const [role, part, allowed] of [
      ["owner", "hall", true], ["master", "hall", true], ["leader", "bar", true], ["staff", "bar", true],
      ["leader", "hall", false], ["staff", "hall", false], ["manager", "bar", false],
    ]) {
      actor = { role, part, is_active: true };
      calls.length = 0;
      assert.deepEqual(await read(), allowed ? { ok: true, counts, expiryWork } : { ok: true, counts });
      assert.equal(calls.length, allowed ? 5 : 2);
      assert.ok(calls.every(call => call.head && call.columns === "id" && !call.range));
    }
    assert.equal(signs, 0);
    actor = { ...actor, is_active: false };
    assert.equal((await getCounts()).status, 403);
    for (authFailure of [401, 403, 500]) {
      calls.length = 0;
      assert.equal((await getCounts()).status, authFailure);
      assert.equal(calls.length, 0);
    }
    authFailure = 0;
    actor = { role: "owner", part: null, is_active: true };
    failWork = true;
    assert.deepEqual(await read(), { ok: true, counts, expiryWork: null });
    failWork = false;
    failLegacy = true;
    assert.equal((await getCounts()).status, 500);
    failLegacy = false;

    // Force a commit after the expired statement and before the soon statement.
    commitBetweenExpiryReads = "update bar_keepings set expires_at='2026-12-10' where id in (1,2)";
    calls.length = 0;
    assert.deepEqual(await read(), { ok: true, counts, expiryWork: null });
    assert.equal(calls.length, 5, "inconsistent totals do not add a retry");
    await db.exec("update bar_keepings set expires_at='2026-12-09' where id in (1,2)");
    commitBetweenExpiryReads = "update bar_keepings set expires_at='2026-12-10' where id=1";
    assert.deepEqual((await read()).expiryWork, { expired: 25, soon: 3, unknown: 2 });
    commitBetweenExpiryReads = "update bar_keepings set expires_at='2026-12-09' where id=1";
    assert.deepEqual((await read()).expiryWork, { expired: 24, soon: 2, unknown: 2 });
    commitBetweenExpiryReads = null;

    const first = await list("status=active&expiry=expired&sort=expiry_soon");
    assert.equal(first.items.length, 20);
    assert.equal(first.items[0].remainingPercent, 0);
    assert.ok(first.items.every(item => item.isExpired && !item.isExpirySoon && item.remainingDays === -1));
    assert.equal(first.nextCursor, Buffer.from("20").toString("base64url"));
    const second = await list(`status=active&expiry=expired&sort=expiry_soon&cursor=${first.nextCursor}`);
    assert.deepEqual(second.items.map(item => item.id), [21,22,23,24,25]);
    assert.deepEqual((await list("status=active&expiry=soon&sort=expiry_soon")).items.map(item => [item.id, item.remainingDays]), [[26,0],[27,14]]);
    assert.equal((await list("status=active&expiry=expired&zone=A1")).items.length, 1);
    assert.deepEqual((await read()).expiryWork, expiryWork);

    await db.exec("update bar_keepings set remaining_percent=0, zone_code='B1', updated_at=now(), thumbnail_path='fixture/changed.jpg' where id=1");
    assert.deepEqual((await read()).expiryWork, expiryWork);
    await db.exec("update bar_keepings set status='closed' where id=1");
    assert.equal((await read()).expiryWork.expired, 24);
    await db.exec("update bar_keepings set status='active', expires_at='2026-12-18' where id=1");
    assert.deepEqual((await read()).expiryWork, { expired: 24, soon: 3, unknown: 2 });
    await db.exec("update bar_keepings set expires_at='2026-12-30' where id=1");
    assert.equal((await read()).expiryWork.soon, 2);
    await db.exec("delete from bar_keepings where id=2");
    assert.equal((await read()).expiryWork.expired, 23);

    await db.exec("set enable_seqscan=off");
    const plan = await db.query("explain select count(*) from bar_keepings where status='active' and expires_at >= '0001-01-01' and expires_at < '2026-12-10'");
    assert.ok(plan.rows.some(row => row["QUERY PLAN"].includes("bar_keepings_expiry_idx")));
    console.info(plan.rows.map(row => row["QUERY PLAN"]).join("\n"));
  } finally {
    await db.close();
  }
});
