import assert from "node:assert/strict";
import test from "node:test";
import { maintenanceFixture } from "./non-ledger-maintenance-browser.mjs";

// DB-PERF-05-A: the real UserSessionRefresher in an isolated React DOM with a virtual clock and a
// deferred /api/session transport (no Next server, no database). Each /api/session request is one
// users lookup on the server (getAuthenticatedActor), so request counts equal users-lookup counts.
const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const MIN = 60 * 1000;

const stubs = {
  "@/lib/auth/client-session": `exports.BABA_SESSION_EXPIRED_EVENT="baba_session_expired";
    exports.handleSessionUnauthorized=response=>{if(response.status!==401)return false;window.qa.unauthorized++;
      window.localStorage.removeItem("baba_user");window.dispatchEvent(new Event("baba_session_expired"));return true;};`,
};

async function setup() {
  const fixture = await maintenanceFixture("components/UserSessionRefresher.tsx", stubs);
  const { page } = fixture;
  await page.evaluate(() => {
    window.qa.now = Date.UTC(2026, 11, 10, 1, 0, 0);
    Date.now = () => window.qa.now;
    window.qa.unauthorized = 0;
    window.qa.key = 0;
    window.qa.updated = 0;
    window.qa.visibility = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => window.qa.visibility });
    window.addEventListener("baba_user_updated", () => window.qa.updated++);
    window.fetch = window.qa.fetch;
    window.localStorage.setItem("baba_user", JSON.stringify({ id: 7, username: "a", name: "A", role: "staff", part: "hall", language: "vi" }));
    window.qa.pathname = "/inventory";
  });
  const settle = () => page.waitForTimeout(15);
  const api = {
    page,
    close: () => fixture.close(),
    settle,
    count: () => page.evaluate(() => window.qa.requests.length),
    user: () => page.evaluate(() => JSON.parse(window.localStorage.getItem("baba_user") || "null")),
    advance: async ms => { await page.evaluate(ms => { window.qa.now += ms; }, ms); },
    mount: async () => { await page.evaluate(() => window.mount({ key: window.qa.key })); await settle(); },
    // A real remount: the previous instance unmounts and a new one mounts (same React root).
    remount: async () => { await page.evaluate(() => window.mount({ key: ++window.qa.key })); await settle(); },
    go: async path => { await page.evaluate(path => { window.qa.pathname = path; window.mount({ key: window.qa.key }); }, path); await settle(); },
    focus: async () => { await page.evaluate(() => window.dispatchEvent(new Event("focus"))); await settle(); },
    visible: async () => { await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))); await settle(); },
    respond: async (index, body = { authenticated: true, user: { id: 7, username: "a", name: "A", role: "staff", part: "hall", position: null } }, status = 200) => {
      await page.waitForFunction(index => window.qa.requests[index], index);
      await page.evaluate(({ index, body, status }) => window.qa.requests[index].resolve(Response.json(body, { status })), { index, body, status });
      await settle();
    },
    fail: async index => {
      await page.waitForFunction(index => window.qa.requests[index], index);
      await page.evaluate(index => window.qa.requests[index].reject(new TypeError("Failed to fetch")), index);
      await settle();
    },
  };
  return api;
}

test("navigation uses the 30-minute success window; focus and visibility keep 60 seconds", options, async () => {
  const qa = await setup();
  try {
    await qa.mount();
    assert.equal(await qa.count(), 1, "first protected mount confirms immediately");
    assert.equal(await qa.page.evaluate(() => window.qa.requests[0].url), "/api/session");
    // Navigation while the first check is in flight: in-flight protection, no extra request.
    await qa.go("/tables");
    assert.equal(await qa.count(), 1);
    await qa.respond(0);
    // Ordinary navigation within 30 minutes of a successful check: no request.
    for (const [path, ms] of [["/bar", 2 * MIN], ["/admin", 5 * MIN], ["/inventory", 10 * MIN], ["/tables", 12 * MIN]]) {
      await qa.advance(ms);
      await qa.go(path);
    }
    assert.equal(await qa.count(), 1, "29 minutes of navigation reuse the last successful check");
    // Focus/visibility bursts: one request per 60 seconds, independent of the navigation window.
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
    // The success at the event refresh restarts the navigation window.
    await qa.advance(29 * MIN);
    await qa.go("/bar");
    assert.equal(await qa.count(), 3);
    await qa.advance(1 * MIN);
    await qa.go("/inventory");
    assert.equal(await qa.count(), 4, "navigation after 30 minutes refreshes");
    await qa.respond(3);
    // No timer: idling past 30 minutes produces no request by itself.
    await qa.advance(120 * MIN);
    await qa.page.waitForTimeout(50);
    assert.equal(await qa.count(), 4, "an idle screen sends nothing");
    assert.equal((await qa.user()).language, "vi", "language setting preserved");
  } finally { await qa.close(); }
});

test("attendance keeps its own guard and the return to a general screen confirms immediately", options, async () => {
  const qa = await setup();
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
    // A real remount (reload / protected layout remount) confirms immediately.
    await qa.remount();
    assert.equal(await qa.count(), 3);
    await qa.respond(2);
  } finally { await qa.close(); }
});

test("failed checks never count as success and recover on the next navigation without a storm", options, async () => {
  const qa = await setup();
  try {
    await qa.mount();
    await qa.respond(0, { authenticated: false, code: "SESSION_CHECK_FAILED" }, 500);
    await qa.go("/tables");
    assert.equal(await qa.count(), 2, "a server error is not a success: next navigation retries");
    await qa.fail(1);
    assert.deepEqual((await qa.user()).id, 7, "cached user kept on network error");
    await qa.go("/bar");
    assert.equal(await qa.count(), 3, "network error is retried on the next navigation");
    await qa.go("/inventory");
    await qa.go("/admin");
    assert.equal(await qa.count(), 3, "while one retry is in flight, navigation adds nothing");
    await qa.respond(2);
    await qa.go("/tables");
    assert.equal(await qa.count(), 3, "after success the 30-minute window applies");
    // Clock moved backwards must not suppress refreshes forever.
    await qa.advance(-3 * 60 * MIN);
    await qa.go("/bar");
    assert.equal(await qa.count(), 4);
    await qa.respond(3);
  } finally { await qa.close(); }
});

test("401 keeps the existing relogin path; role changes reach the menu through baba_user_updated", options, async () => {
  const qa = await setup();
  try {
    await qa.mount();
    // Staff -> Leader on the server: the next successful check updates storage and notifies BottomNav.
    await qa.respond(0, { authenticated: true, user: { id: 7, username: "a", name: "A", role: "leader", part: "hall", position: null } });
    assert.equal((await qa.user()).role, "leader");
    assert.equal(await qa.page.evaluate(() => window.qa.updated), 1);
    assert.equal((await qa.user()).language, "vi");
    // Same data again: no extra event.
    await qa.advance(61 * 1000);
    await qa.focus();
    await qa.respond(1, { authenticated: true, user: { id: 7, username: "a", name: "A", role: "leader", part: "hall", position: null } });
    assert.equal(await qa.page.evaluate(() => window.qa.updated), 1);
    await qa.advance(31 * MIN);
    await qa.go("/tables");
    await qa.respond(2, { authenticated: false, code: "RELOGIN_REQUIRED" }, 401);
    assert.equal(await qa.page.evaluate(() => window.qa.unauthorized), 1, "401 delegated to handleSessionUnauthorized");
    assert.equal(await qa.user(), null);
  } finally { await qa.close(); }
});

test("account changes and late responses never restore a previous account", options, async () => {
  const qa = await setup();
  const B = { id: 8, username: "b", name: "B", role: "owner", part: null, language: "ko" };
  try {
    await qa.mount();
    await qa.respond(0);
    // Another tab logs in as B while A's check is in flight: A's late response is discarded.
    await qa.advance(31 * MIN);
    await qa.go("/tables");
    assert.equal(await qa.count(), 2);
    await qa.page.evaluate(B => {
      const oldValue = window.localStorage.getItem("baba_user");
      const newValue = JSON.stringify(B);
      window.localStorage.setItem("baba_user", newValue);
      window.dispatchEvent(new StorageEvent("storage", { key: "baba_user", oldValue, newValue }));
    }, B);
    await qa.respond(1);
    assert.equal((await qa.user()).id, 8, "late A response did not overwrite B");
    // The cross-tab change cleared the window: the next navigation confirms B immediately.
    await qa.go("/bar");
    assert.equal(await qa.count(), 3);
    await qa.respond(2, { authenticated: true, user: { id: 8, username: "b", name: "B", role: "owner", part: null, position: null } });
    assert.equal((await qa.user()).language, "ko");
    // A -> B -> A: an earlier A response stays stale even when the cache returns to A.
    await qa.advance(31 * MIN);
    await qa.go("/inventory");
    assert.equal(await qa.count(), 4);
    for (const user of [{ id: 7, username: "a", name: "A", role: "staff", part: "hall" }, B, { id: 7, username: "a", name: "A", role: "staff", part: "hall", language: "vi" }]) {
      await qa.page.evaluate(user => {
        const oldValue = window.localStorage.getItem("baba_user");
        const newValue = JSON.stringify(user);
        window.localStorage.setItem("baba_user", newValue);
        window.dispatchEvent(new StorageEvent("storage", { key: "baba_user", oldValue, newValue }));
      }, user);
    }
    const before = await qa.page.evaluate(() => window.localStorage.getItem("baba_user"));
    await qa.respond(3, { authenticated: true, user: { id: 8, username: "b", name: "B", role: "owner", part: null, position: null } });
    assert.equal(await qa.page.evaluate(() => window.localStorage.getItem("baba_user")), before);
    // Same-tab identity change without a storage event (e.g. login page) also forces a check.
    await qa.go("/bar");
    assert.equal(await qa.count(), 5);
    await qa.respond(4);
    await qa.page.evaluate(() => window.localStorage.setItem("baba_user", JSON.stringify({ id: 9, username: "c", name: "C", role: "staff", part: "bar" })));
    await qa.go("/tables");
    assert.equal(await qa.count(), 6, "a different cached identity is never covered by the earlier success");
    // Logout in this tab while the check is in flight: the response must not write the user back.
    await qa.page.evaluate(() => window.localStorage.removeItem("baba_user"));
    await qa.respond(5, { authenticated: true, user: { id: 9, username: "c", name: "C", role: "staff", part: "bar", position: null } });
    assert.equal(await qa.user(), null);
    // Unmount (logout navigation) while in flight: ignored entirely, even a 401.
    await qa.page.evaluate(() => window.localStorage.setItem("baba_user", JSON.stringify({ id: 7, role: "staff", part: "hall" })));
    await qa.remount();
    assert.equal(await qa.count(), 7);
    await qa.remount();
    assert.equal(await qa.count(), 8, "the new instance confirms immediately");
    await qa.respond(6, { authenticated: false, code: "RELOGIN_REQUIRED" }, 401);
    assert.equal(await qa.page.evaluate(() => window.qa.unauthorized), 0, "the unmounted instance's late 401 is ignored");
    assert.equal((await qa.user()).id, 7);
    await qa.respond(7);
    // Session expiry elsewhere (another API's 401) also clears the window for the next navigation.
    await qa.page.evaluate(() => window.dispatchEvent(new Event("baba_session_expired")));
    await qa.go("/bar");
    assert.equal(await qa.count(), 9);
    await qa.respond(8);
  } finally { await qa.close(); }
});
