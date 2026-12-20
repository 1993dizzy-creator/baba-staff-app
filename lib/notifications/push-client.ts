// Browser side of device Web Push (01-B). Everything is feature-detected; nothing here runs on an
// unsupported browser, and nothing registers a service worker or asks for permission unless the
// staff member clicks "turn on" (enablePushOnThisDevice).
//
// Account safety on a shared device:
// - The server binds a device row to the session that registered it; logout revokes that session's
//   rows (server) and unsubscribes the browser (local).
// - On every app start / user switch, syncPushDevice() reports the browser's existing subscription:
//   if another account owned it, the server revokes that row and this code unsubscribes locally, so
//   the new user never receives the previous user's alerts.
// - A registration answer that arrives after the cached user changed is undone immediately.

import { readCachedUserKey } from "./client.ts";
import { isSessionLogoutInProgress, registerSessionCheck } from "../auth/session-logout-fence.ts";

export type PushSupport = "supported" | "unsupported" | "needs_install";
export type PushServerState = { available: boolean; reason: string | null; publicKey: string | null; activeDevices: number };

const OPT_IN_KEY = "baba_push_opt_in";
const SW_URL = "/sw.js";

function isIos() {
  const ua = navigator.userAgent || "";
  return /iPad|iPhone|iPod/.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1);
}

function isStandalone() {
  try {
    return window.matchMedia?.("(display-mode: standalone)").matches === true
      || (navigator as Navigator & { standalone?: boolean }).standalone === true;
  } catch {
    return false;
  }
}

export function detectPushSupport(): PushSupport {
  if (typeof window === "undefined" || typeof navigator === "undefined") return "unsupported";
  // iOS/iPadOS 16.4+: Web Push exists only for a web app added to the Home Screen.
  if (isIos() && !isStandalone()) return "needs_install";
  if (!window.isSecureContext || !("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    return isIos() ? "needs_install" : "unsupported";
  }
  return "supported";
}

export function currentPermission(): NotificationPermission | "unsupported" {
  return typeof window !== "undefined" && "Notification" in window ? Notification.permission : "unsupported";
}

const withTimeout = <T,>(promise: Promise<T>, ms: number) => Promise.race([
  promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
]);

async function existingSubscription(): Promise<PushSubscription | null> {
  if (detectPushSupport() !== "supported") return null;
  try {
    const registration = await navigator.serviceWorker.getRegistration("/");
    return (await registration?.pushManager.getSubscription()) ?? null;
  } catch {
    return null;
  }
}

function readOptIn() {
  try { return window.localStorage.getItem(OPT_IN_KEY); } catch { return null; }
}
function writeOptIn(userKey: string | null) {
  try {
    if (userKey) window.localStorage.setItem(OPT_IN_KEY, userKey);
    else window.localStorage.removeItem(OPT_IN_KEY);
  } catch {
    // storage unavailable: the server row remains the source of truth
  }
}

async function rawPost(body: Record<string, unknown>) {
  const response = await fetch("/api/notifications/push", {
    method: "POST", cache: "no-store", credentials: "same-origin",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  return { status: response.status, json };
}

/**
 * The server acts only when the signed push device cookie belongs to the current session. A browser
 * whose cookie predates this session gets it from /api/session, then retries once.
 * `stillCurrent` is checked right before EVERY POST (first try and retry): an operation started for
 * an earlier account / superseded by a newer operation never sends anything with the browser's
 * current cookies. The body also names the expected account (expectUserId), which the server checks.
 * While this tab is logging out nothing is sent (the logout itself revokes and unsubscribes), and
 * the retry runs only after the session check really answered 200: a cancelled or failed check is
 * not a device initialisation (DB-PERF-05-A-FINAL-3).
 */
async function postDevice(body: Record<string, unknown>, stillCurrent: () => boolean) {
  const skipped = { status: 0, json: null as Record<string, unknown> | null, skipped: true };
  const mayPost = () => stillCurrent() && !isSessionLogoutInProgress();
  if (!mayPost()) return skipped;
  const result = { ...(await rawPost(body)), skipped: false };
  if (result.status !== 409 || result.json?.code !== "PUSH_DEVICE_INIT") return result;
  if (!mayPost()) return skipped;
  // Registered so a logout cancels it before the cookie is cleared (DB-PERF-05-A-FINAL-2).
  const sessionCheck = new AbortController();
  const releaseSessionCheck = registerSessionCheck(sessionCheck);
  let initialised = false;
  try {
    const response = await fetch("/api/session", { cache: "no-store", credentials: "same-origin", signal: sessionCheck.signal });
    initialised = response.ok && !sessionCheck.signal.aborted;
  } catch {
    initialised = false;
  } finally {
    releaseSessionCheck();
  }
  if (!mayPost()) return skipped;
  if (!initialised) return result;
  return { ...(await rawPost(body)), skipped: false };
}

export async function fetchPushServerState(signal?: AbortSignal): Promise<PushServerState | "denied" | "error"> {
  try {
    const response = await fetch("/api/notifications/push", { cache: "no-store", signal });
    const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (response.status === 401 || response.status === 403) return "denied";
    if (!response.ok || json?.ok !== true) return "error";
    return {
      available: json.available === true,
      reason: typeof json.reason === "string" ? json.reason : null,
      publicKey: typeof json.publicKey === "string" ? json.publicKey : null,
      activeDevices: Number(json.activeDevices) || 0,
    };
  } catch {
    return "error";
  }
}

export type PushDevicePreference = { code: string; enabled: boolean; allowed: boolean };

export async function requestPushDevicePreferences(stillCurrent: () => boolean, update?: { typeCode: string; enabled: boolean }) {
  const userKey = readCachedUserKey();
  const expectUserId = Number(userKey);
  if (!Number.isSafeInteger(expectUserId) || expectUserId < 1) return "error";
  try {
    const { status, json, skipped } = await postDevice({ action: "preferences", expectUserId, ...update },
      () => stillCurrent() && readCachedUserKey() === userKey);
    if (skipped || readCachedUserKey() !== userKey || status === 401 || status === 403 ||
        (status === 409 && json?.code !== "PUSH_DEVICE_INIT")) return "denied";
    if (status === 200 && json?.ok === true && json.available === false) return "unavailable";
    if (status !== 200 || json?.ok !== true || !Array.isArray(json.items) ||
        !json.items.every(item => typeof item?.code === "string" && typeof item.enabled === "boolean" &&
          typeof item.allowed === "boolean")) return "error";
    return json.items as PushDevicePreference[];
  } catch {
    return "error";
  }
}

function keyBytes(base64Url: string) {
  const padded = base64Url.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(base64Url.length / 4) * 4, "=");
  const raw = atob(padded);
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

function sameKey(subscription: PushSubscription, expected: Uint8Array) {
  const current = subscription.options?.applicationServerKey;
  if (!current) return true; // not exposed by this browser: keep it
  const bytes = new Uint8Array(current);
  return bytes.length === expected.length && bytes.every((value, index) => value === expected[index]);
}

// 09-A-2-FIX: one device request at a time in this tab. Every POST that can change this device's row
// (sync incl. its PUSH_DEVICE_INIT retry and re-subscribe, enable's subscribe, disable's unsubscribe)
// runs only after the previous one has really settled (answer or network failure). There is no
// timeout: a slow earlier request delays the next one instead of racing it, because the server
// applies the last request it processes (no ordering token in the current API) and cancelling a
// request does not stop the server from applying it.
let deviceQueue: Promise<void> = Promise.resolve();
function inDeviceQueue<T>(task: () => Promise<T>): Promise<T> {
  const prior = deviceQueue;
  let release!: () => void;
  deviceQueue = new Promise<void>((resolve) => { release = resolve; });
  return (async () => {
    await prior;
    try { return await task(); } finally { release(); }
  })();
}

export type EnableResult = "on" | "denied" | "unsupported" | "needs_install" | "unavailable" | "user_changed" | "error";

// Cross-tab operation stamp: enable/disable change it. A passive sync that started before may not
// unsubscribe the browser afterwards (it could drop a subscription another tab just turned on).
const OP_KEY = "baba_push_op";
function readOpStamp() {
  try { return window.localStorage.getItem(OP_KEY) ?? ""; } catch { return ""; }
}
function bumpOpStamp() {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try { window.localStorage.setItem(OP_KEY, stamp); } catch { /* single-tab fallback below */ }
  localOpStamp = stamp;
  return stamp;
}
let localOpStamp = "";
const currentOpStamp = () => readOpStamp() || localOpStamp;

/**
 * Must be called directly from a click handler: the permission prompt comes first (Safari requires
 * it inside the user gesture), then the worker registration, subscription and server registration.
 * The account that clicked is sent as expectUserId: if the session changed to another account while
 * the prompt or worker registration was pending, the server refuses (consent is never inherited).
 * A late or refused answer never unsubscribes the browser: it may already serve the next account.
 */
export async function enablePushOnThisDevice(options: { publicKey: string; lang: "ko" | "vi" }): Promise<EnableResult> {
  const support = detectPushSupport();
  if (support !== "supported") return support;
  const userKey = readCachedUserKey();
  const expectUserId = Number(userKey);
  if (!userKey || !Number.isSafeInteger(expectUserId) || expectUserId < 1) return "error";
  const op = bumpOpStamp();
  let permission: NotificationPermission;
  try { permission = await Notification.requestPermission(); } catch { return "error"; }
  if (permission !== "granted") return "denied";
  const stillMine = () => readCachedUserKey() === userKey && currentOpStamp() === op;
  try {
    const registration = await navigator.serviceWorker.register(SW_URL, { scope: "/", updateViaCache: "none" });
    await withTimeout(navigator.serviceWorker.ready, 15000);
    if (!stillMine()) return "user_changed";
    const key = keyBytes(options.publicKey);
    let subscription = await registration.pushManager.getSubscription();
    if (subscription && !sameKey(subscription, key)) {
      // Signed for an old server key: unusable for anyone.
      await subscription.unsubscribe().catch(() => false);
      subscription = null;
    }
    subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    if (!stillMine()) return "user_changed";
    const { status, json, skipped } = await inDeviceQueue(() => postDevice({ action: "subscribe", subscription: subscription!.toJSON(), lang: options.lang, expectUserId }, stillMine));
    if (skipped || readCachedUserKey() !== userKey || (status === 409 && json?.code === "PUSH_USER_CHANGED")) return "user_changed";
    if (status === 200 && json?.ok === true && json.available === false) return "unavailable";
    if (status !== 200 || json?.ok !== true || json.available !== true) return "error";
    writeSyncMark(null);
    // A newer turn-off (any tab) keeps its opt-out: this late answer never re-enables the device.
    if (currentOpStamp() !== op) return "user_changed";
    writeOptIn(userKey);
    return "on";
  } catch {
    return "error";
  }
}

/**
 * 09-FINAL: what a turn-off did, kept apart.
 * - local: this browser's subscription. "unsubscribed" means the device can no longer receive pushes
 *   (the push service rejects later sends with 404/410, which revokes the server row). It runs at once
 *   and never waits for an earlier device request.
 * - server: the single server unsubscribe for this endpoint. It keeps its place in the device queue
 *   (after an earlier sync/subscribe, so it is never overtaken), may finish later, and is not sent
 *   twice while one is pending.
 * result is "off" only when the device is really off: local unsubscribe succeeded, or (no local
 * success) the server confirmed the unsubscribe. Otherwise "error".
 */
export type DisableOutcome = {
  result: "off" | "error";
  local: "unsubscribed" | "no_subscription" | "failed" | "not_current";
  /** skipped = a newer turn-on/off (any tab), another account or a logout took over: nothing sent. */
  server: Promise<"revoked" | "failed" | "skipped"> | null;
};

type ServerUnsubscribe = { op: string; run: Promise<"revoked" | "failed" | "skipped"> };
const pendingServerUnsubscribe = new Map<string, ServerUnsubscribe>();
function unsubscribeOnServer(endpoint: string, userKey: string, op: string): Promise<"revoked" | "failed" | "skipped"> {
  const key = `${userKey}|${endpoint}`;
  const pending = pendingServerUnsubscribe.get(key);
  // A repeated turn-off joins the pending request (no duplicate) and becomes its owner.
  if (pending) { pending.op = op; return pending.run; }
  const entry: ServerUnsubscribe = { op, run: Promise.resolve("skipped" as const) };
  // Same contract as before 09: only while the same account's latest operation is this turn-off.
  // A newer turn-on (this or another tab, possibly reusing the endpoint) is never undone by it.
  const stillMine = () => readCachedUserKey() === userKey && currentOpStamp() === entry.op;
  entry.run = inDeviceQueue(async (): Promise<"revoked" | "failed" | "skipped"> => {
    try {
      const { status, json, skipped } = await postDevice({ action: "unsubscribe", endpoint, expectUserId: Number(userKey) }, stillMine);
      if (skipped) return "skipped";
      return status === 200 && json?.ok === true ? "revoked" : "failed";
    } catch {
      return "failed";
    }
  });
  pendingServerUnsubscribe.set(key, entry);
  void entry.run.finally(() => { if (pendingServerUnsubscribe.get(key) === entry) pendingServerUnsubscribe.delete(key); });
  return entry.run;
}

export async function disablePushOnThisDeviceDetailed(): Promise<DisableOutcome> {
  const userKey = readCachedUserKey();
  const op = bumpOpStamp();
  const subscription = await existingSubscription();
  const current = () => readCachedUserKey() === userKey && currentOpStamp() === op;
  // A newer turn-on finished while this read was pending: keep its opt-in, cache and subscription.
  if (!current()) return { result: "error", local: "not_current", server: null };
  writeOptIn(null);
  writeSyncMark(null);
  if (!subscription) return { result: "off", local: "no_subscription", server: null };
  // No cached account: nothing can be sent (as before), the local unsubscribe still runs.
  const server = userKey ? unsubscribeOnServer(subscription.endpoint, userKey, op) : Promise.resolve("skipped" as const);
  const unsubscribed = await subscription.unsubscribe().catch(() => false);
  if (unsubscribed) return { result: "off", local: "unsubscribed", server };
  // Local step failed: off only if the server confirms (and a newer operation did not take over).
  return { result: (await server) === "revoked" ? "off" : "error", local: "failed", server };
}

export async function disablePushOnThisDevice(): Promise<"off" | "error"> {
  return (await disablePushOnThisDeviceDetailed()).result;
}

export type DeviceState = "on" | "off";
let syncing: Promise<DeviceState> | null = null;
let syncingKey: string | null = null;

// Cross-tab de-duplication: the result of the last successful sync for (user, language, endpoint)
// is reused for SYNC_REUSE_MS, so tabs, page loads and baba_user refreshes do not repeat it.
const SYNC_MARK_KEY = "baba_push_synced";
const SYNC_REUSE_MS = 10 * 60 * 1000;
type SyncMark = { key: string; state: DeviceState; at: number };

function readSyncMark(key: string): DeviceState | null {
  try {
    const mark = JSON.parse(window.localStorage.getItem(SYNC_MARK_KEY) ?? "null") as SyncMark | null;
    return mark && mark.key === key && Date.now() - mark.at < SYNC_REUSE_MS && (mark.state === "on" || mark.state === "off") ? mark.state : null;
  } catch {
    return null;
  }
}
function writeSyncMark(key: string | null, state?: DeviceState) {
  try {
    if (key && state) window.localStorage.setItem(SYNC_MARK_KEY, JSON.stringify({ key, state, at: Date.now() } satisfies SyncMark));
    else window.localStorage.removeItem(SYNC_MARK_KEY);
  } catch {
    // storage unavailable: sync simply runs again
  }
}

/**
 * Reconciles this browser's subscription with the signed-in user (no prompt, no new worker) and
 * keeps the device language in step with the app language. No subscription = no request.
 * force skips the reuse window (e.g. the user just changed something).
 *
 * 09-A-2-FIX ordering and safety (current API, client side):
 * - The account and the enable/disable operation stamp are taken BEFORE waiting in the device queue.
 *   After the wait, before every POST (also the PUSH_DEVICE_INIT retry and the re-subscribe) and
 *   before any local unsubscribe or cache write, the sync must still be the newest one for the same
 *   account and stamp, with no logout in progress; otherwise it sends / changes nothing.
 * - The reuse mark is cleared right before a sync POST and written only for a confirmed
 *   "registered" answer while still current, so an unclear outcome (lost answer, error) is never
 *   reused as a success: the next natural sync (language change, app start, user change) sends again.
 * Limits: other tabs have their own queue, and a request whose answer was lost may still be applied
 * by the server later; strict server-side ordering would need an ordering value in the sync RPC.
 */
export function syncPushDevice(lang: "ko" | "vi", force = false): Promise<DeviceState> {
  const userKey = typeof window === "undefined" ? null : readCachedUserKey();
  if (!userKey) return Promise.resolve("off");
  const op = currentOpStamp();
  const runKey = `${userKey}:${lang}`;
  const queueKey = `${runKey}|${op}`;
  if (syncing && syncingKey === queueKey) return syncing;
  syncingKey = queueKey;
  const seq = ++syncSeq;
  const isCurrent = () => seq === syncSeq && readCachedUserKey() === userKey && currentOpStamp() === op && !isSessionLogoutInProgress();
  // No subscription in this browser (e.g. just turned off): nothing to send, so answer "off" at once
  // instead of waiting behind an earlier device request.
  const work = existingSubscription().then((subscription) => subscription
    ? inDeviceQueue(async () => (isCurrent() ? await syncOnce(userKey, lang, runKey, force, isCurrent) : null))
    : "off" as const);
  // Skipped / superseded: the caller gets the newest sync's answer only when it is for the same
  // account (never another account's result); otherwise "off".
  const run: Promise<DeviceState> = work.then((state) => {
    if (state) return state;
    const newest = syncing;
    return newest && newest !== run && syncingKey?.startsWith(`${userKey}:`) && readCachedUserKey() === userKey ? newest : "off";
  });
  syncing = run;
  void run.finally(() => { if (syncing === run) { syncing = null; syncingKey = null; } });
  return run;
}

let syncSeq = 0;

/** null = stopped because it is no longer current (nothing more was sent or changed). */
async function syncOnce(userKey: string, lang: "ko" | "vi", runKey: string, force: boolean,
  isCurrent: () => boolean): Promise<DeviceState | null> {
  const subscription = await existingSubscription();
  if (!subscription) return "off";
  if (!isCurrent()) return null;
  const markKey = `${runKey}:${subscription.endpoint}`;
  const reused = force ? null : readSyncMark(markKey);
  if (reused) return reused;
  try {
    // The previous success may describe a different language: never reuse it once this one is sent.
    writeSyncMark(null);
    const { status, json, skipped } = await postDevice({ action: "sync", endpoint: subscription.endpoint, lang, expectUserId: Number(userKey) }, isCurrent);
    if (skipped || !isCurrent()) return null;
    if (status !== 200 || json?.ok !== true || json.available !== true) return "off";
    if (json.device === "registered") { writeSyncMark(markKey, "on"); return "on"; }
    // This request is older than the browser's latest login/logout: change nothing.
    if (json.device === "superseded") return "off";
    if (json.device === "foreign" || readOptIn() !== userKey || currentPermission() !== "granted") {
      // Previous account's (or an abandoned) subscription: drop it locally.
      await subscription.unsubscribe().catch(() => false);
      if (json.device === "foreign") writeOptIn(null);
      return "off";
    }
    // Same user opted in on this device but the row is gone (renewed endpoint / expiry): re-register.
    const again = await postDevice({ action: "subscribe", subscription: subscription.toJSON(), lang, expectUserId: Number(userKey) }, isCurrent);
    if (again.skipped || !isCurrent()) return null;
    const state: DeviceState = again.status === 200 && again.json?.ok === true && again.json.available === true ? "on" : "off";
    if (state === "on") writeSyncMark(markKey, "on");
    return state;
  } catch {
    // Unclear outcome (network failure / lost answer): the mark stays cleared.
    return isCurrent() ? "off" : null;
  }
}

/** Logout: local unsubscribe + opt-in flag + badge (the server revoke runs in /api/logout). */
export async function cleanupPushOnLogout() {
  writeOptIn(null);
  writeSyncMark(null);
  syncing = null;
  syncingKey = null;
  syncSeq++; // a sync still queued for the account that logs out sends nothing
  setAppBadgeCount(null);
  try {
    const subscription = await withTimeout(existingSubscription(), 3000);
    if (subscription) await withTimeout(subscription.unsubscribe(), 3000);
  } catch {
    // offline / slow: the server row was revoked (or expires with the session) and is re-checked per send
  }
}

/** Home-screen icon badge where supported; null/0 clears it. Never marks anything read. */
export function setAppBadgeCount(count: number | null) {
  if (typeof navigator === "undefined") return;
  const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
  try {
    if (typeof count === "number" && count > 0 && nav.setAppBadge) void nav.setAppBadge(Math.min(99, Math.floor(count))).catch(() => undefined);
    else if (nav.clearAppBadge) void nav.clearAppBadge().catch(() => undefined);
  } catch {
    // optional API
  }
}
