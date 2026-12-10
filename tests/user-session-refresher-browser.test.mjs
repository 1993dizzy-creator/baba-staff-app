import assert from "node:assert/strict";
import test from "node:test";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

// DB-PERF-05-A: the real UserSessionRefresher in an isolated React DOM with a virtual clock and a
// deferred /api/session transport (no Next server, no database). Each /api/session request is one
// users lookup on the server (getAuthenticatedActor), so request counts equal users-lookup counts.
// The transport honours AbortSignal like a browser before response headers; `qa.ignoreAbort`
// models a response whose headers already arrived (abort can no longer cancel it).
// Cookie behaviour over real HTTP is covered by tests/user-session-cookie-race-browser.test.mjs.
const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const MIN = 60 * 1000;
const A = { id: 7, username: "a", name: "A", role: "staff", part: "hall", language: "vi" };
const B = { id: 8, username: "b", name: "B", role: "owner", part: null, language: "ko" };
const actor = user => ({ id: user.id, username: user.username, name: user.name, role: user.role, part: user.part, position: null });

const stubs = {
  "@/lib/auth/client-session": `exports.BABA_SESSION_EXPIRED_EVENT="baba_session_expired";
    exports.handleSessionUnauthorized=response=>{if(response.status!==401)return false;window.qa.unauthorized++;
      window.localStorage.removeItem("baba_user");window.dispatchEvent(new Event("baba_session_expired"));return true;};`,
  // The real logout fence, exposed to the test page.
  "@/lib/auth/session-logout-fence": `const fence=require("../lib/auth/session-logout-fence.ts");window.qa.fence=fence;module.exports=fence;`,
};

async function setup(component = "components/UserSessionRefresher.tsx") {
  const fixture = await maintenanceFixture(component, stubs);
  const { page } = fixture;
  await page.evaluate(A => {
    window.qa.now = Date.UTC(2026, 11, 10, 1, 0, 0);
    Date.now = () => window.qa.now;
    window.qa.unauthorized = 0;
    window.qa.updated = 0;
    window.qa.key = 0;
    window.qa.ignoreAbort = false;
    window.qa.visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => window.qa.visibility });
    window.addEventListener("baba_user_updated", () => window.qa.updated++);
    window.fetch = (url, init) => {
      const promise = window.qa.fetch(url, init);
      const request = window.qa.requests[window.qa.requests.length - 1];
      request.aborted = false;
      init?.signal?.addEventListener("abort", () => {
        request.aborted = true;
        if (!window.qa.ignoreAbort) request.reject(new DOMException("The operation was aborted.", "AbortError"));
      });
      return promise;
    };
    window.localStorage.setItem("baba_user", JSON.stringify(A));
    window.qa.pathname = "/inventory";
  }, A);
  const settle = () => page.waitForTimeout(15);
  const setCache = (user, { event = false } = {}) => page.evaluate(({ user, event }) => {
    const oldValue = window.localStorage.getItem("baba_user");
    const newValue = user === null ? null : JSON.stringify(user);
    if (newValue === null) window.localStorage.removeItem("baba_user"); else window.localStorage.setItem("baba_user", newValue);
    if (event) window.dispatchEvent(new StorageEvent("storage", { key: "baba_user", oldValue, newValue }));
  }, { user, event });
  return {
    page,
    close: () => fixture.close(),
    settle,
    setCache,
    count: () => page.evaluate(() => window.qa.requests.length),
    aborted: index => page.evaluate(index => window.qa.requests[index].aborted, index),
    raw: () => page.evaluate(() => window.localStorage.getItem("baba_user")),
    user: () => page.evaluate(() => JSON.parse(window.localStorage.getItem("baba_user") || "null")),
    unauthorized: () => page.evaluate(() => window.qa.unauthorized),
    advance: async ms => { await page.evaluate(ms => { window.qa.now += ms; }, ms); },
    mount: async () => { await page.evaluate(() => window.mount({ key: window.qa.key })); await settle(); },
    // A real remount: the previous instance unmounts and a new one mounts (same React root).
    remount: async () => { await page.evaluate(() => window.mount({ key: ++window.qa.key })); await settle(); },
    go: async path => { await page.evaluate(path => { window.qa.pathname = path; window.mount({ key: window.qa.key }); }, path); await settle(); },
    focus: async () => { await page.evaluate(() => window.dispatchEvent(new Event("focus"))); await settle(); },
    visible: async () => { await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); await settle(); },
    respond: async (index, body = { authenticated: true, user: actor(A) }, status = 200) => {
      await page.waitForFunction(index => window.qa.requests[index], index);
      await page.evaluate(({ index, body, status }) => window.qa.requests[index].resolve(
        typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status })), { index, body, status });
      await settle();
    },
    fail: async index => {
      await page.waitForFunction(index => window.qa.requests[index], index);
      await page.evaluate(index => window.qa.requests[index].reject(new TypeError("Failed to fetch")), index);
      await settle();
    },
  };
}

const component = process.env.REFRESHER_COMPONENT || "components/UserSessionRefresher.tsx";

test("navigation uses the 30-minute success window; focus and visibility keep 60 seconds", options, async () => {
  const qa = await setup(component);
  try {
    await qa.mount();
    assert.equal(await qa.count(), 1, "first protected mount confirms immediately");
    assert.equal(await qa.page.evaluate(() => window.qa.requests[0].url), "/api/session");
    // Navigation while the first check is in flight: in-flight protection, no extra request.
    await qa.go("/tables");
    assert.equal(await qa.count(), 1);
    await qa.respond(0);
    for (const [path, ms] of [["/bar", 2 * MIN], ["/admin", 5 * MIN], ["/inventory", 10 * MIN], ["/tables", 12 * MIN]]) {
      await qa.advance(ms);
      await qa.go(path);
    }
    assert.equal(await qa.count(), 1, "29 minutes of navigation reuse the last successful check");
    await qa.focus();
    await qa.visible();
    assert.equal(await qa.count(), 2, "events keep the 60s throttle (last attempt was 29 min ago)");
    await qa.focus();
    await qa.visible();
    assert.equal(await qa.count(), 2, "in-flight + 60s throttle block the burst");
    await qa.respond(1);
    await qa.advance(30 * 1000);
    await qa.focus();
    assert.equal(await qa.count(), 2);
    await qa.advance(31 * 1000);
    await qa.page.evaluate(() => { window.qa.visibility = "hidden"; });
    await qa.visible();
    assert.equal(await qa.count(), 2, "hidden visibility never refreshes");
    await qa.page.evaluate(() => { window.qa.visibility = "visible"; });
    await qa.visible();
    assert.equal(await qa.count(), 3, "background return after 60s refreshes");
    await qa.respond(2);
    await qa.advance(29 * MIN);
    await qa.go("/bar");
    assert.equal(await qa.count(), 3);
    await qa.advance(1 * MIN);
    await qa.go("/inventory");
    assert.equal(await qa.count(), 4, "navigation after 30 minutes refreshes");
    await qa.respond(3);
    await qa.advance(120 * MIN);
    await qa.page.waitForTimeout(50);
    assert.equal(await qa.count(), 4, "an idle screen sends nothing (no timer)");
    assert.equal((await qa.user()).language, "vi", "language setting preserved");
  } finally { await qa.close(); }
});

test("attendance keeps its own guard and the return to a general screen confirms immediately", options, async () => {
  const qa = await setup(component);
  try {
    await qa.mount();
    await qa.respond(0);
    await qa.advance(MIN);
    await qa.go("/attendance");
    await qa.go("/attendance/leave");
    await qa.advance(5 * MIN);
    await qa.focus();
    assert.equal(await qa.count(), 1, "the refresher sends nothing on attendance (no listeners there)");
    await qa.go("/tables");
    assert.equal(await qa.count(), 2, "returning from attendance confirms immediately");
    await qa.respond(1);
    await qa.go("/bar");
    assert.equal(await qa.count(), 2);
    await qa.remount();
    assert.equal(await qa.count(), 3, "a real remount confirms immediately");
    await qa.respond(2);
    // A general check still in flight while entering attendance: same account, it completes
    // once; the return from attendance adds no parallel request, the next return confirms.
    await qa.advance(31 * MIN);
    await qa.go("/inventory");
    assert.equal(await qa.count(), 4);
    await qa.go("/attendance");
    assert.equal(await qa.aborted(3), false, "same-account check is not cancelled by attendance");
    await qa.go("/tables");
    assert.equal(await qa.count(), 4, "return while the earlier check is in flight adds no parallel request");
    await qa.respond(3);
    await qa.go("/attendance");
    await qa.go("/bar");
    assert.equal(await qa.count(), 5, "next return from attendance confirms");
    await qa.respond(4);
  } finally { await qa.close(); }
});

test("P1-3: a failure after a success is never covered by that success; no storm", options, async () => {
  const qa = await setup(component);
  try {
    // First request fails (500): the next navigation confirms.
    await qa.mount();
    await qa.respond(0, { authenticated: false, code: "SESSION_CHECK_FAILED" }, 500);
    await qa.go("/tables");
    assert.equal(await qa.count(), 2);
    await qa.respond(1);
    // Success, then a focus check (after 60s) fails with a network error: next navigation confirms.
    await qa.advance(2 * MIN);
    await qa.focus();
    assert.equal(await qa.count(), 3);
    await qa.fail(2);
    assert.equal((await qa.user()).id, 7, "cached user kept on network error");
    await qa.go("/bar");
    assert.equal(await qa.count(), 4, "focus failure cleared the 30-minute window");
    await qa.respond(3);
    // Success, then a forced check (return from attendance) gets an invalid body: next navigation confirms.
    await qa.go("/attendance");
    await qa.go("/inventory");
    assert.equal(await qa.count(), 5);
    await qa.respond(4, "not json", 200);
    await qa.go("/admin");
    assert.equal(await qa.count(), 6, "forced-check failure cleared the window");
    // authenticated:false with 200 is also a failure.
    await qa.respond(5, { authenticated: false });
    await qa.go("/tables");
    assert.equal(await qa.count(), 7);
    // Rapid navigation while a retry is in flight adds nothing; no automatic retry loop.
    await qa.go("/bar");
    await qa.go("/inventory");
    await qa.go("/admin");
    assert.equal(await qa.count(), 7);
    await qa.fail(6);
    await qa.page.waitForTimeout(80);
    assert.equal(await qa.count(), 7, "a failure never schedules a retry by itself");
    await qa.go("/tables");
    assert.equal(await qa.count(), 8, "at most one request per user navigation after failures");
    await qa.respond(7);
    await qa.go("/bar");
    assert.equal(await qa.count(), 8, "after success the 30-minute window applies again");
    // Clock moved backwards: both navigation and focus recover.
    await qa.advance(-3 * 60 * MIN);
    await qa.go("/inventory");
    assert.equal(await qa.count(), 9);
    await qa.respond(8);
    await qa.advance(-3 * 60 * MIN);
    await qa.focus();
    assert.equal(await qa.count(), 10, "focus is not throttled forever by a backwards clock");
    await qa.respond(9);
  } finally { await qa.close(); }
});

test("401 keeps the existing relogin path; role changes reach the menu through baba_user_updated", options, async () => {
  const qa = await setup(component);
  try {
    await qa.mount();
    await qa.respond(0, { authenticated: true, user: { ...actor(A), role: "leader" } });
    assert.equal((await qa.user()).role, "leader", "Staff -> Leader reaches the cache");
    assert.equal(await qa.page.evaluate(() => window.qa.updated), 1, "BottomNav is notified");
    assert.equal((await qa.user()).language, "vi");
    await qa.advance(61 * 1000);
    await qa.focus();
    await qa.respond(1, { authenticated: true, user: { ...actor(A), role: "leader" } });
    assert.equal(await qa.page.evaluate(() => window.qa.updated), 1, "same data: no extra event");
    await qa.advance(61 * 1000);
    await qa.visible();
    await qa.respond(2, { authenticated: true, user: actor(A) });
    assert.equal((await qa.user()).role, "staff", "Leader -> Staff reaches the cache");
    assert.equal(await qa.page.evaluate(() => window.qa.updated), 2);
    await qa.advance(31 * MIN);
    await qa.go("/tables");
    await qa.respond(3, { authenticated: false, code: "RELOGIN_REQUIRED" }, 401);
    assert.equal(await qa.unauthorized(), 1, "401 delegated to handleSessionUnauthorized");
    assert.equal(await qa.user(), null);
  } finally { await qa.close(); }
});

test("P1-1: invalidation cancels the earlier request; only its own request can release the slot", options, async () => {
  const qa = await setup(component);
  try {
    await qa.mount();
    await qa.respond(0);
    await qa.advance(31 * MIN);
    await qa.go("/tables");
    assert.equal(await qa.count(), 2);
    // Another tab switches to B: A's in-flight request is cancelled (before headers).
    await qa.setCache(B, { event: true });
    assert.equal(await qa.aborted(1), true, "earlier account's request aborted");
    await qa.go("/bar");
    assert.equal(await qa.count(), 3, "B's check is not lost behind the cancelled request");
    await qa.respond(1);
    assert.equal((await qa.user()).id, 8, "a resolve after abort changes nothing");
    await qa.respond(2, { authenticated: true, user: actor(B) });
    assert.equal((await qa.user()).language, "ko");
    // Headers already received (abort can no longer cancel): the late response settles while
    // the new account's request is active. Its finally must not release that slot.
    await qa.page.evaluate(() => { window.qa.ignoreAbort = true; });
    await qa.advance(31 * MIN);
    await qa.go("/inventory");
    assert.equal(await qa.count(), 4);
    await qa.setCache(A, { event: true });
    await qa.go("/admin");
    assert.equal(await qa.count(), 5, "one new request for the new account");
    await qa.respond(3, { authenticated: true, user: actor(B) });
    assert.equal((await qa.user()).id, 7, "stale B response ignored");
    await qa.advance(2 * MIN);
    await qa.focus();
    await qa.go("/tables");
    assert.equal(await qa.count(), 5, "the stale finally did not free the active slot: still one request");
    await qa.respond(4);
    await qa.advance(2 * MIN);
    await qa.focus();
    assert.equal(await qa.count(), 6, "after its own completion the slot is free again");
    await qa.respond(5);
  } finally { await qa.close(); }
});

test("P1-2: same-tab and delayed account changes never restore or log out a different account", options, async () => {
  const qa = await setup(component);
  try {
    await qa.mount();
    await qa.respond(0);
    // A in flight, same-tab switch to B (no storage event), then A's success arrives.
    await qa.advance(31 * MIN);
    await qa.go("/tables");
    await qa.setCache(B);
    await qa.respond(1);
    assert.equal((await qa.user()).id, 8, "A's success did not overwrite B");
    await qa.go("/bar");
    assert.equal(await qa.count(), 3, "B is confirmed on the next navigation");
    // B in flight, same-tab switch to A, then B's late 401 arrives: no logout of A.
    await qa.setCache(A);
    await qa.respond(2, { authenticated: false, code: "RELOGIN_REQUIRED" }, 401);
    assert.equal(await qa.unauthorized(), 0);
    assert.equal((await qa.user()).id, 7);
    // Logout in this tab while a check is in flight, then a late 401.
    await qa.go("/inventory");
    assert.equal(await qa.count(), 4);
    await qa.setCache(null);
    await qa.respond(3, { authenticated: false, code: "RELOGIN_REQUIRED" }, 401);
    assert.equal(await qa.unauthorized(), 0, "late 401 after logout ignored");
    assert.equal(await qa.user(), null);
    // Same-user re-login (new session; cache rewritten with the login shape, same id/role/part):
    // the earlier success does not cover it.
    await qa.setCache({ id: 7, username: "a", name: "A", role: "staff", part: "hall" });
    await qa.go("/admin");
    assert.equal(await qa.count(), 5, "same id/role/part but a different cached login is re-confirmed");
    await qa.respond(4);
    await qa.go("/tables");
    assert.equal(await qa.count(), 5);
    // Delayed multi-tab event: the other tab already wrote B but its storage event arrives after
    // A's response. The response is discarded; the late event clears the window.
    await qa.advance(31 * MIN);
    await qa.go("/bar");
    assert.equal(await qa.count(), 6);
    const beforeB = await qa.raw();
    await qa.setCache(B);
    await qa.respond(5);
    assert.equal((await qa.user()).id, 8, "shared storage already showed B: A's response discarded");
    await qa.page.evaluate(({ oldValue, newValue }) => window.dispatchEvent(new StorageEvent("storage", { key: "baba_user", oldValue, newValue })),
      { oldValue: beforeB, newValue: await qa.raw() });
    await qa.go("/inventory");
    assert.equal(await qa.count(), 7);
    await qa.respond(6, { authenticated: true, user: actor(B) });
    // A -> B -> A across tabs while A's check is in flight: even with the cache back on A,
    // the earlier request stays stale.
    await qa.advance(31 * MIN);
    await qa.go("/admin");
    assert.equal(await qa.count(), 8);
    await qa.setCache(A, { event: true });
    await qa.setCache(B, { event: true });
    await qa.setCache(A, { event: true });
    const before = await qa.raw();
    await qa.respond(7, { authenticated: true, user: { ...actor(A), role: "owner" } });
    assert.equal(await qa.raw(), before, "A -> B -> A never revives the earlier response");
    // Unmount (logout navigation) while in flight: a late 401 is ignored.
    await qa.go("/tables");
    assert.equal(await qa.count(), 9);
    await qa.remount();
    assert.equal(await qa.count(), 10);
    await qa.respond(8, { authenticated: false, code: "RELOGIN_REQUIRED" }, 401);
    assert.equal(await qa.unauthorized(), 0);
    await qa.respond(9);
    // Session expiry elsewhere (another API's 401) also clears the window.
    await qa.page.evaluate(() => window.dispatchEvent(new Event("baba_session_expired")));
    await qa.go("/bar");
    assert.equal(await qa.count(), 11);
    await qa.respond(10);
  } finally { await qa.close(); }
});

test("FINAL-2: logout cancels the check and blocks new ones until the next login", options, async () => {
  const qa = await setup(component);
  const fence = name => qa.page.evaluate(name => window.qa.fence[name](), name);
  try {
    await qa.mount();
    await qa.respond(0);
    await qa.advance(31 * MIN);
    await qa.go("/tables");
    assert.equal(await qa.count(), 2);
    await fence("beginSessionLogout");
    assert.equal(await qa.aborted(1), true, "logout start cancels the in-flight check");
    // Focus, background return and navigation during the logout send nothing.
    await qa.advance(2 * MIN);
    await qa.focus();
    await qa.visible();
    await qa.go("/bar");
    await qa.advance(31 * MIN);
    await qa.go("/inventory");
    assert.equal(await qa.count(), 2, "no session check while logging out");
    await qa.respond(1);
    assert.equal((await qa.user()).id, 7);
    // Next login (same document) ends the fence; the new layout confirms at once.
    await fence("endSessionLogout");
    await qa.setCache(B);
    await qa.remount();
    assert.equal(await qa.count(), 3);
    await qa.respond(2, { authenticated: true, user: actor(B) });
    await qa.advance(31 * MIN);
    await qa.go("/admin");
    assert.equal(await qa.count(), 4, "refresh is not blocked after re-login");
    // Headers already received (abort ineffective): a late success during logout is ignored.
    await qa.page.evaluate(() => { window.qa.ignoreAbort = true; });
    const before = await qa.raw();
    await fence("beginSessionLogout");
    await qa.respond(3, { authenticated: true, user: { ...actor(B), role: "staff" } });
    assert.equal(await qa.raw(), before, "late success during logout does not touch the user");
    // ...and a late 401 during logout does not run the relogin flow.
    await fence("endSessionLogout");
    await qa.remount();
    assert.equal(await qa.count(), 5);
    await fence("beginSessionLogout");
    await qa.respond(4, { authenticated: false, code: "RELOGIN_REQUIRED" }, 401);
    assert.equal(await qa.unauthorized(), 0, "late 401 during logout ignored");
    await fence("endSessionLogout");
  } finally { await qa.close(); }
});
