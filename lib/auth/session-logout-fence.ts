// Logout fence for client /api/session checks (DB-PERF-05-A-FINAL-2).
// A /api/session response can re-issue baba_session; one that lands after the logout response would
// restore the deleted cookie. Every client session check registers its AbortController here, and the
// logout aborts them all BEFORE /api/logout is sent (the browser drops an aborted request's response,
// Set-Cookie included) and refuses new ones until the next successful login. A full page load resets
// this module. No imports, so Node tests can load it next to lib/notifications/push-client.ts.

export const BABA_LOGOUT_STARTED_EVENT = "baba_logout_started";

let logoutInProgress = false;
const sessionChecks = new Set<AbortController>();

export function isSessionLogoutInProgress() {
  return logoutInProgress;
}

/** Registers a /api/session check; it is aborted at once while a logout is in progress. */
export function registerSessionCheck(controller: AbortController) {
  if (logoutInProgress) {
    controller.abort();
    return () => undefined;
  }
  sessionChecks.add(controller);
  return () => {
    sessionChecks.delete(controller);
  };
}

export function beginSessionLogout() {
  logoutInProgress = true;
  const pending = [...sessionChecks];
  sessionChecks.clear();
  pending.forEach((controller) => controller.abort());
  if (typeof window !== "undefined") window.dispatchEvent(new Event(BABA_LOGOUT_STARTED_EVENT));
}

export function endSessionLogout() {
  logoutInProgress = false;
}
