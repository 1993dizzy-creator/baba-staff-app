import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { sameNameLabels } from "../lib/common/employee-display-name.ts";

const labels = (...rows) => Object.fromEntries(sameNameLabels(rows.map(([id, name, full_name]) => ({ id, name, full_name }))));

test("only employees of the same name get their family name, whatever the order", () => {
  const rows = [[30, "giang", "Nguyễn Trường Giang"], [31, "giang", "Hà Hương Giang"], [32, "Nhon", "Trần Nhơn"]];
  assert.deepEqual(labels(...rows), { 30: "giang (Nguyễn)", 31: "giang (Hà)" });
  assert.deepEqual(labels(...rows.toReversed()), { 30: "giang (Nguyễn)", 31: "giang (Hà)" });
  assert.deepEqual(labels(rows[0], rows[0], rows[2]), {}, "one employee read twice is not two employees");
});

test("the same family name takes the full name; without a telling name the ID stays", () => {
  assert.deepEqual(labels([1, "An", "Lê Văn An"], [2, "An", "Lê Thị An"], [3, "An", "Võ An"]), { 1: "An (Lê Văn An)", 2: "An (Lê Thị An)", 3: "An (Võ)" });
  assert.deepEqual(labels([1, "An", "Lê Văn An"], [2, "An", "Lê Văn An"]), { 1: "An (#1)", 2: "An (#2)" });
  assert.deepEqual(labels([1, "An", null], [2, "An", "An"], [3, "An", "Võ An"], [4, "An", "  "]), { 1: "An (#1)", 2: "An (#2)", 3: "An (Võ)", 4: "An (#4)" });
});

test("accents tell names apart, spelling of the same letters, case and spaces do not; the original name is kept", () => {
  assert.deepEqual(labels([1, "An", "Lê An"], [2, "Ân", "Võ Ân"]), {});
  assert.deepEqual(labels([1, "Sơn", "Đỗ Sơn"], [2, "Sơn".normalize("NFD"), "Ngô Sơn"], [3, "sơn ", "Lý Sơn"]), { 1: "Sơn (Đỗ)", 2: `${"Sơn".normalize("NFD")} (Ngô)`, 3: "sơn  (Lý)" });
  assert.deepEqual(labels([1, "An", "Hà An"], [2, "An", "Hạ An"]), { 1: "An (Hà)", 2: "An (Hạ)" });
});

test("the family name is shown with capitals, and one typed without accents is no difference", () => {
  assert.deepEqual(labels([30, "giang", "nguyễn trường giang"], [31, "giang", "hà hương giang"]), { 30: "giang (Nguyễn)", 31: "giang (Hà)" });
  assert.deepEqual(labels([1, "an", "NGUYỄN VĂN AN"], [2, "an", "nguyễn  thị an"], [3, "an", "đỗ an".normalize("NFD")]), { 1: "an (Nguyễn Văn An)", 2: "an (Nguyễn Thị An)", 3: "an (Đỗ)" });
  assert.deepEqual(labels([1, "An", "Nguyen Van An"], [2, "An", "Nguyễn Thị An"]), { 1: "An (Nguyen Van An)", 2: "An (Nguyễn Thị An)" });
  assert.deepEqual(labels([1, "An", "Do Van An"], [2, "An", "Đỗ Văn An"]), { 1: "An (#1)", 2: "An (#2)" });
});

test("without full names the ID tells them apart; on the payroll screen no further employee is read", () => {
  assert.doesNotMatch(readFileSync("app/api/attendance/users/route.ts", "utf8"), /full_name/, "the attendance list has none: labels by ID there");
  assert.deepEqual(labels([30, "giang"], [31, "giang"], [32, "Nhon"]), { 30: "giang (#30)", 31: "giang (#31)" });
  const overview = readFileSync("app/api/admin/payroll/overview/route.ts", "utf8");
  assert.match(overview, /sameNameLabels\(snapshot\.context\.users/);
  assert.equal((overview.match(/\.from\("users"\)/g) ?? []).length, 0);
});
