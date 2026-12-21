import assert from "node:assert/strict";
import test from "node:test";
import { loadTs, nextMock } from "./helpers/sales-auth-harness.mjs";

const status = loadTs("lib/attendance/status.ts");
const leaveState = loadTs("lib/attendance/leave-state.ts");
const first = "6819d5c4-0143-4272-86b4-783fe3a7878a";
const second = "36cd79fa-c992-4f85-8562-582129593259";

test("admin writers only invalidate the observed pending generation after a successful write", async () => {
  const source = { id: 12, user_id: 8, work_date: "2026-12-04", status: "leave",
    approval_status: "pending", leave_state_version: first, check_in_at: null, check_out_at: null };
  let row;
  let concurrentVersion;
  let writeError;
  let orphan;
  const syncs = [], audits = [];
  const supabaseServer = { from(table) {
    const filters = [];
    let payload;
    let deleting = false;
    const run = () => {
      if (table === "users") return { data: orphan ? null : { id: 8 }, error: null };
      if (table === "payroll_employee_payments") return { data: [], error: null };
      if (!payload && !deleting) return { data: { ...row }, error: null };
      if (writeError) return { data: null, error: { code: "55000" } };
      if (concurrentVersion) row.leave_state_version = concurrentVersion;
      if (!filters.every(([field,value]) => row[field] === value)) return { data: null, error: null };
      const before = row;
      row = deleting ? null : { ...row, ...payload, leave_state_version: second };
      return { data: deleting ? { id: before.id } : row, error: null };
    };
    const q = {
      select: () => q, limit: () => q,
      eq(field,value) { filters.push([field,value]); return q; },
      is(field,value) { filters.push([field,value]); return q; },
      update(value) { payload = value; return q; },
      delete() { deleting = true; return q; },
      then(resolve) { return Promise.resolve(run()).then(resolve); },
      maybeSingle: async () => run(), single: async () => run(),
    };
    return q;
  } };
  const route = loadTs("app/api/attendance/admin/route.ts", {
    "next/server": nextMock,
    "@/lib/supabase/server": { supabaseServer },
    "@/lib/attendance/server-api": { requireAttendanceActor: async () => ({ ok: true, actor: { id: 99, role: "owner" } }) },
    "@/lib/attendance/api-policy": { isAttendanceAdminRole: role => role === "owner" },
    "@/lib/attendance/status": status,
    "@/lib/attendance/leave-state": leaveState,
    "@/lib/attendance/time": { makeCheckInIso: () => "2026-12-04T09:00:00Z" },
    "@/lib/attendance/policy-resolution-adapter": { resolveAttendanceRecordPolicy: async () => ({ status: "working" }) },
    "@/lib/attendance/tracking-policy": { isAttendanceTrackingUser: () => true },
    "@/lib/attendance/audit-log": { recordAttendanceAuditLog: async audit => audits.push(audit) },
    "@/lib/notifications/leave-pending": { scheduleLeaveNotification: (...args) => syncs.push(args) },
    "@/lib/notifications/work": { scheduleWorkNotificationSweep() {} },
  });
  const send = action => route.POST({ json: async () =>
    ({ action, user_id: 8, work_date: source.work_date, time: "09:00",
      ...(action === "delete_orphan_record" ? { attendance_id: 12 } : {}) }) });
  for (const action of ["set_leave", "force_check_in", "delete_orphan_record"]) {
    orphan = action === "delete_orphan_record";
    row = { ...source };
    concurrentVersion = second;
    const conflict = await send(action);
    assert.equal(conflict.status,409);
    assert.equal((await conflict.json()).code,"LEAVE_REQUEST_STATE_CHANGED");
    assert.equal(row.status,"leave");
    assert.deepEqual(syncs,[]);
    row = { ...source };
    concurrentVersion = null;
    writeError = true;
    assert.equal((await send(action)).status,500);
    assert.deepEqual(syncs,[]);
    writeError = false;
    const success = await send(action);
    assert.equal(success.status,200);
    assert.equal((await success.json()).leaveWorkChanged,true);
    assert.deepEqual(syncs.splice(0),[[12,first]]);
  }
  assert.equal(audits.length,1);
  assert.equal(audits[0].beforeSnapshot.leave_state_version,first);
  assert.equal(audits[0].afterSnapshot.status,"working");
});

test("recovery coalesces rapid navigation, advances past failures and dispatches after synchronization", async (context) => {
  let clock = 100_000;
  context.mock.method(Date,"now",() => clock);
  const after = [], calls = [], pushes = [];
  const recovery = loadTs("lib/notifications/leave-pending.ts", {
    "server-only": {},
    "next/server": { after: callback => after.push(callback) },
    "@/lib/attendance/leave-state": leaveState,
    "@/lib/supabase/server": { supabaseServer: { rpc(name,args) {
      calls.push({ name,args });
      return { abortSignal: async () => {
        if (name.endsWith("candidates_v1")) {
          return { data: args.p_after_missing === 0
            ? { items: [{ id: 12, version: first }, { id: 13, version: second }], afterMissing: 13, afterObsolete: 0 }
            : { items: [], afterMissing: 0, afterObsolete: 0 } };
        }
        if (args.p_record_id === 12) throw new Error("synthetic transport failure");
        return { data: { status: "created", id: 89 } };
      } };
    } } },
    "./push/server.ts": { dispatchPushDeliveries: async options => {
      pushes.push(options);
      // Push has a separate budget after the candidate and synchronization work.
      clock += 3500;
    } },
  });
  context.mock.method(console,"warn");
  recovery.scheduleLeaveNotificationRecovery();
  recovery.scheduleLeaveNotificationRecovery();
  await Promise.all(after.splice(0).map(callback => callback()));
  assert.equal(calls.length,3);
  assert.deepEqual(pushes,[{ notificationId: 89 }]);
  recovery.scheduleLeaveNotificationRecovery();
  assert.equal(after.length,0);
  clock += 1501;
  recovery.scheduleLeaveNotificationRecovery();
  await after.shift()();
  assert.deepEqual(calls[3].args,{ p_after_missing: 13, p_after_obsolete: 0 });
  assert.equal(calls.length,4);
  assert.equal(pushes.length,1);
});
