"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import {
  BABA_SESSION_EXPIRED_EVENT,
  handleSessionUnauthorized,
} from "@/lib/auth/client-session";
import { readWorkBannerIdentity } from "@/lib/auth/work-banner-scope";

type CachedUser = {
  language?: string | null;
  [key: string]: unknown;
};

type SessionResponse = {
  authenticated: boolean;
  user?: CachedUser;
  code?: string;
};

// focus·visibilitychange: duplicate-event throttle (counted from the last attempt).
const REFRESH_THROTTLE_MS = 60 * 1000;
// Ordinary in-app navigation: minimum gap after the last SUCCESSFUL check (DB-PERF-05-A).
// This is not a session lifetime or a server auth cache; every protected API still
// authenticates on each request. No timer is started when it elapses.
const NAVIGATION_REFRESH_MIN_INTERVAL_MS = 30 * 60 * 1000;
const USER_UPDATED_EVENT = "baba_user_updated";

type RefreshReason = "force" | "navigation" | "event";

function readCachedUser() {
  try {
    const raw = window.localStorage.getItem("baba_user");
    return raw ? (JSON.parse(raw) as CachedUser) : null;
  } catch {
    return null;
  }
}

function isAttendancePath(pathname: string) {
  return pathname.startsWith("/attendance");
}

export default function UserSessionRefresher() {
  const pathname = usePathname();
  const lastRefreshAtRef = useRef(0);
  const lastSuccessAtRef = useRef(0);
  const lastSuccessIdentityRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);
  // Bumped when the account in this browser may have changed or this instance unmounts:
  // a response started before that can no longer restore an earlier user.
  const epochRef = useRef(0);
  const previousPathRef = useRef<string | null>(null);

  useEffect(() => {
    const invalidate = () => {
      epochRef.current += 1;
      lastSuccessAtRef.current = 0;
      lastSuccessIdentityRef.current = null;
      inFlightRef.current = false;
    };
    const handleStorage = (event: StorageEvent) => {
      // Another tab logged in, out or switched accounts (shared session cookie).
      if (event.key === "baba_user" || event.key === null) invalidate();
    };
    window.addEventListener("storage", handleStorage);
    window.addEventListener(BABA_SESSION_EXPIRED_EVENT, invalidate);
    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener(BABA_SESSION_EXPIRED_EVENT, invalidate);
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
      if (lastSuccessIdentityRef.current !== readWorkBannerIdentity()) return true;
      const elapsed = now - lastSuccessAtRef.current;
      // A clock moved backwards must not suppress refreshes indefinitely.
      return elapsed < 0 || elapsed >= NAVIGATION_REFRESH_MIN_INTERVAL_MS;
    }

    async function refreshUserSession(reason: RefreshReason) {
      if (inFlightRef.current) return;

      const now = Date.now();
      if (reason === "navigation" && !navigationRefreshNeeded(now)) return;
      if (reason === "event" && now - lastRefreshAtRef.current < REFRESH_THROTTLE_MS) {
        return;
      }

      const epoch = epochRef.current;
      inFlightRef.current = true;
      lastRefreshAtRef.current = now;

      try {
        const sessionResponse = await fetch("/api/session", {
          cache: "no-store",
        });
        // Stale: the account changed or this instance unmounted while waiting.
        if (epoch !== epochRef.current) return;
        if (sessionResponse.status === 401) {
          handleSessionUnauthorized(sessionResponse);
          return;
        }

        const sessionResult = (await sessionResponse
          .json()
          .catch(() => null)) as SessionResponse | null;
        if (epoch !== epochRef.current) return;

        const succeeded = Boolean(
          sessionResult?.authenticated === true
        );
        if (!sessionResponse.ok || !succeeded || !sessionResult?.user) {
          console.warn(
            "Failed to refresh baba_user",
            sessionResult?.code
          );
          return;
        }

        const cachedUser = readCachedUser();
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
        lastSuccessAtRef.current = Date.now();
        lastSuccessIdentityRef.current = readWorkBannerIdentity();
      } catch (error) {
        console.warn("Failed to refresh baba_user", error);
      } finally {
        if (epoch === epochRef.current) inFlightRef.current = false;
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
