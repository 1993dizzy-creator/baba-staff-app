"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import {
  BABA_SESSION_EXPIRED_EVENT,
  handleSessionUnauthorized,
} from "@/lib/auth/client-session";
import { readWorkBannerIdentity } from "@/lib/auth/work-banner-scope";
import {
  BABA_LOGOUT_STARTED_EVENT,
  isSessionLogoutInProgress,
  registerSessionCheck,
} from "@/lib/auth/session-logout-fence";

type CachedUser = {
  language?: string | null;
  [key: string]: unknown;
};

type SessionResponse = {
  authenticated: boolean;
  user?: CachedUser;
  code?: string;
};

type ActiveRequest = { id: number; controller: AbortController };

// focus·visibilitychange: duplicate-event throttle (counted from the last attempt).
const REFRESH_THROTTLE_MS = 60 * 1000;
// Ordinary in-app navigation: minimum gap after the last SUCCESSFUL check (DB-PERF-05-A).
// This is not a session lifetime or a server auth cache; every protected API still
// authenticates on each request. No timer is started when it elapses.
const NAVIGATION_REFRESH_MIN_INTERVAL_MS = 30 * 60 * 1000;
const USER_UPDATED_EVENT = "baba_user_updated";

type RefreshReason = "force" | "navigation" | "event";

function readCachedUserRaw() {
  try {
    return window.localStorage.getItem("baba_user");
  } catch {
    return null;
  }
}

function parseCachedUser(raw: string | null) {
  try {
    return raw ? (JSON.parse(raw) as CachedUser) : null;
  } catch {
    return null;
  }
}

function isAttendancePath(pathname: string) {
  return pathname.startsWith("/attendance");
}

// elapsed < 0 means the clock moved backwards: never let that suppress a check.
function elapsedAtLeast(now: number, since: number, minimum: number) {
  const elapsed = now - since;
  return elapsed < 0 || elapsed >= minimum;
}

export default function UserSessionRefresher() {
  const pathname = usePathname();
  const lastAttemptAtRef = useRef(0);
  // 0 = no confirmed success that can cover a navigation (never, failed, or invalidated).
  const lastSuccessAtRef = useRef(0);
  // The exact cached user written by the last success. Any other value (another login,
  // another account, logout) is never covered by that success.
  const lastSuccessCacheRef = useRef<string | null>(null);
  // The single real network request of this instance (null = none in progress).
  const activeRequestRef = useRef<ActiveRequest | null>(null);
  const requestSeqRef = useRef(0);
  // Bumped when the account in this browser may have changed or this instance unmounts:
  // a response started before that can no longer restore an earlier user.
  const epochRef = useRef(0);
  const previousPathRef = useRef<string | null>(null);

  useEffect(() => {
    const invalidate = () => {
      epochRef.current += 1;
      lastSuccessAtRef.current = 0;
      lastSuccessCacheRef.current = null;
      // Cancel the earlier account's request: before its response arrives the browser drops
      // it (including Set-Cookie); after that, the epoch check discards its result.
      const active = activeRequestRef.current;
      activeRequestRef.current = null;
      active?.controller.abort();
    };
    const handleStorage = (event: StorageEvent) => {
      // Another tab logged in, out or switched accounts (shared session cookie).
      if (event.key === "baba_user" || event.key === null) invalidate();
    };
    window.addEventListener("storage", handleStorage);
    window.addEventListener(BABA_SESSION_EXPIRED_EVENT, invalidate);
    // Logout started in this tab: nothing earlier may restore the user or the cookie.
    window.addEventListener(BABA_LOGOUT_STARTED_EVENT, invalidate);
    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener(BABA_SESSION_EXPIRED_EVENT, invalidate);
      window.removeEventListener(BABA_LOGOUT_STARTED_EVENT, invalidate);
      invalidate();
    };
  }, []);

  useEffect(() => {
    const previousPath = previousPathRef.current;
    previousPathRef.current = pathname;

    // Attendance has its own stricter server-session guard.
    if (isAttendancePath(pathname)) return;

    function navigationRefreshNeeded(now: number) {
      if (lastSuccessAtRef.current === 0) return true;
      if (lastSuccessCacheRef.current !== readCachedUserRaw()) return true;
      return elapsedAtLeast(now, lastSuccessAtRef.current, NAVIGATION_REFRESH_MIN_INTERVAL_MS);
    }

    async function refreshUserSession(reason: RefreshReason) {
      // One real request at a time; a later event re-evaluates after it settles.
      if (activeRequestRef.current) return;
      // No new session check while this tab is logging out (it would re-issue the cookie).
      if (isSessionLogoutInProgress()) return;

      const now = Date.now();
      if (reason === "navigation" && !navigationRefreshNeeded(now)) return;
      if (reason === "event" && !elapsedAtLeast(now, lastAttemptAtRef.current, REFRESH_THROTTLE_MS)) {
        return;
      }

      const epoch = epochRef.current;
      const startIdentity = readWorkBannerIdentity();
      const request: ActiveRequest = { id: ++requestSeqRef.current, controller: new AbortController() };
      activeRequestRef.current = request;
      lastAttemptAtRef.current = now;
      const releaseSessionCheck = registerSessionCheck(request.controller);
      // Stale = the account changed in any tab, this instance unmounted, or the cached user
      // was replaced or removed in this tab (no storage event there) while waiting.
      const isStale = () =>
        epoch !== epochRef.current || readWorkBannerIdentity() !== startIdentity;
      const markFailed = () => {
        // A failed check never counts as success: the next navigation confirms again.
        if (epoch === epochRef.current) {
          lastSuccessAtRef.current = 0;
          lastSuccessCacheRef.current = null;
        }
      };

      try {
        const sessionResponse = await fetch("/api/session", {
          cache: "no-store",
          signal: request.controller.signal,
        });
        if (isStale()) return;
        if (sessionResponse.status === 401) {
          markFailed();
          handleSessionUnauthorized(sessionResponse);
          return;
        }

        const sessionResult = (await sessionResponse
          .json()
          .catch(() => null)) as SessionResponse | null;
        if (isStale()) return;

        const succeeded = Boolean(
          sessionResult?.authenticated === true
        );
        if (!sessionResponse.ok || !succeeded || !sessionResult?.user) {
          markFailed();
          console.warn(
            "Failed to refresh baba_user",
            sessionResult?.code
          );
          return;
        }

        const cachedUser = parseCachedUser(readCachedUserRaw());
        // Logged out in this tab while waiting: never write the user back.
        if (!cachedUser) return;
        const nextUser = {
          ...cachedUser,
          ...sessionResult.user,
          language: cachedUser?.language ?? sessionResult.user.language,
        };
        const previousJson = JSON.stringify(cachedUser);
        const nextJson = JSON.stringify(nextUser);

        window.localStorage.setItem("baba_user", nextJson);

        if (previousJson !== nextJson) {
          window.dispatchEvent(new Event(USER_UPDATED_EVENT));
        }
        if (epoch === epochRef.current) {
          lastSuccessAtRef.current = Date.now();
          lastSuccessCacheRef.current = readCachedUserRaw();
        }
      } catch (error) {
        if (!isStale()) {
          markFailed();
          console.warn("Failed to refresh baba_user", error);
        }
      } finally {
        releaseSessionCheck();
        // Only this request may release the slot (never a newer request's).
        if (activeRequestRef.current?.id === request.id) activeRequestRef.current = null;
      }
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        refreshUserSession("event");
      }
    };

    const handleFocus = () => {
      refreshUserSession("event");
    };

    // First mount (or a real remount) and the return from attendance confirm immediately;
    // other route changes only refresh when no successful check is recent.
    refreshUserSession(
      previousPath === null || isAttendancePath(previousPath) ? "force" : "navigation"
    );
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("focus", handleFocus);

    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", handleFocus);
    };
  }, [pathname]);

  return null;
}
