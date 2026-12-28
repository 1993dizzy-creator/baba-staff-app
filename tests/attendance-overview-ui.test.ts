import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const page = readFileSync(
  new URL("../app/(protected)/admin/payroll/attendance/page.tsx", import.meta.url),
  "utf8"
);
const detailPage = readFileSync(
  new URL("../app/(protected)/admin/payroll/attendance/[userId]/page.tsx", import.meta.url),
  "utf8"
);
const text = readFileSync(new URL("../lib/text/attendance.ts", import.meta.url), "utf8");

test("overview keeps the single-row layout and always renders work and leave statistics", () => {
  assert.doesNotMatch(page, /<h1 style=\{pageTitleStyle\}/);
  assert.match(page, /gridTemplateColumns: "minmax\(0, 1fr\) auto 12px"/);
  assert.match(page, /<IconStat icon="📅"/);
  assert.match(page, /<IconStat icon="🌴"/);
});

test("late and early-leave statistics render only for positive counts", () => {
  assert.match(
    page,
    /summary\.lateCount > 0 && \([\s\S]*?<IconStat icon="⏰" label=\{t\.workLate\} value=\{summary\.lateCount\}/
  );
  assert.match(
    page,
    /summary\.earlyLeaveCount > 0 && \([\s\S]*?<IconStat icon="🏃" label=\{t\.workEarlyLeave\} value=\{summary\.earlyLeaveCount\}/
  );
  assert.doesNotMatch(page, /summary\.(?:lateCount|earlyLeaveCount) >= 0/);
});

test("zero anomalies show two stats and both positive anomalies show four", () => {
  const alwaysVisibleCount = (page.match(/<IconStat icon="(?:📅|🌴)"/g) || []).length;
  const conditionalCount = (page.match(/<IconStat icon="(?:⏰|🏃)"/g) || []).length;
  assert.equal(alwaysVisibleCount, 2);
  assert.equal(conditionalCount, 2);
  assert.equal(alwaysVisibleCount + conditionalCount, 4);
});

test("statistics use icon-number spacing without separator dots", () => {
  assert.match(page, /const staffStatsStyle[\s\S]*?gap: 5/);
  assert.doesNotMatch(page, /staffStatsStyle[\s\S]*?[>}]·[<{]/);
});

test("mobile identity and month calendar keep shrink and overflow guards", () => {
  assert.equal(
    page.match(/gridTemplateColumns: "repeat\(7, minmax\(0, 1fr\)\)"/g)?.length,
    2
  );
  assert.match(page, /const staffLeftStyle[\s\S]*?minWidth: 0,[\s\S]*?overflow: "hidden"/);
  assert.match(page, /const staffNameStyle[\s\S]*?textOverflow: "ellipsis"/);
  assert.match(page, /const staffMetaStyle[\s\S]*?textOverflow: "ellipsis"/);
  assert.match(page, /const detailButtonWrapStyle[\s\S]*?minWidth: 0/);
  assert.match(page, /const nextLevelMessageStyle[\s\S]*?minWidth: 0[\s\S]*?overflowWrap: "anywhere"/);
  assert.match(page, /const detailButtonStyle[\s\S]*?flexShrink: 0/);
});

test("next-level schedule appears only in the expanded overview footer beside detail", () => {
  assert.match(page, /getNextLevelSchedule\(user\.levelInfo, vietnamToday\)/);
  assert.match(page, /\{isExpanded && \([\s\S]*?\{nextLevelMessage \? \([\s\S]*?nextLevelMessageStyle[\s\S]*?onClick=\{\(\) => goDetail\(user\.id\)\}/);
  assert.doesNotMatch(detailPage, /getNextLevelSchedule|employeeLevelScheduleText|nextLevelMessage|nextLevelStyle/);
  assert.match(page, /const detailButtonWrapStyle[\s\S]*?alignItems: "center"[\s\S]*?justifyContent: "space-between"/);
});

test("month weekdays run Sunday through Saturday with calendar weekend colors", () => {
  assert.match(page, /c\.calendarWeekdays\.map\(\(weekday, weekdayIndex\)/);
  assert.match(page, /weekdayIndex === 0[\s\S]*?"#dc2626"/);
  assert.match(page, /weekdayIndex === 6[\s\S]*?"#2563eb"/);
  assert.match(page, /\{Number\(dateKey\.slice\(-2\)\)\}/);
  assert.doesNotMatch(page, /calendarWeekdays\[getDateKeyWeekdayIndex\(dateKey\)\].*Number/);
});

test("employee detail removes the duplicate attendance back link", () => {
  assert.doesNotMatch(detailPage, /backToAttendance|backLinkStyle/);
  // The only link leads to the employee's own page, where employment is managed.
  assert.deepEqual(detailPage.match(/<Link href=\{`[^`?]*/g), ["<Link href={`/admin/users"]);
  assert.match(detailPage, /const headerCardStyle[\s\S]*?marginTop: 8/);
});

test("monthly attendance title is available in Korean and Vietnamese", () => {
  assert.match(text, /monthlyAttendance: "월간 근태"/);
  assert.match(text, /monthlyAttendance: "Chấm công tháng"/);
});

test("expanded month calendar keeps the title left and existing user work hours right", () => {
  assert.match(page, /work_start_time: string \| null/);
  assert.match(page, /work_end_time: string \| null/);
  assert.match(page, /const match = value\?\.match\(\/\^\(\\d\{2\}\):\(\\d\{2\}\)\//);
  assert.match(page, /recentTitleRowStyle[\s\S]*style=\{recentTitleStyle\}>\{t\.monthlyAttendance\}[\s\S]*style=\{recentTitleStyle\}>\{formatWorkHours\(user\)\}/);
  assert.match(page, /const recentTitleRowStyle[\s\S]*display: "flex"[\s\S]*justifyContent: "space-between"[\s\S]*whiteSpace: "nowrap"/);
  assert.match(page, /return start && end \? `\$\{start\}~\$\{end\}` : "-"/);
  assert.doesNotMatch(page, /t\.workHours|recentWorkHoursStyle/);
  assert.doesNotMatch(text, /workHours:|Giờ làm việc/);
});
