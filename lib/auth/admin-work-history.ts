"use client";

import type { AdminWorkSummary } from "@/lib/auth/admin-work-summary";
import { readWorkBannerScope, subscribeWorkBannerScope } from "@/lib/auth/work-banner-scope";

let snapshot: AdminWorkSummary | undefined;
let unsubscribe: (() => void) | undefined;
let revision = 0;
let activeWrites = 0;

export function invalidateAdminWorkHistory() {
  revision++;
  snapshot = undefined;
  unsubscribe?.();
  unsubscribe = undefined;
}

export async function fenceAdminWorkWrite<T>(send: () => Promise<T>) {
  invalidateAdminWorkHistory();
  activeWrites++;
  try {
    return await send();
  } finally {
    activeWrites--;
    invalidateAdminWorkHistory();
  }
}

export function readAdminWorkHistory(scope: string) {
  const atStart = revision;
  const startedDuringWrite = activeWrites > 0;
  const isCurrent = () => !startedDuringWrite && revision === atStart &&
    readWorkBannerScope() === scope;
  return {
    isCurrent,
    previous: () => isCurrent() ? snapshot : undefined,
    remember(result: AdminWorkSummary) {
      if (!isCurrent()) return;
      // Never carry an older value forward through a second unsuccessful read.
      snapshot = result;
      unsubscribe ??= subscribeWorkBannerScope(() => {
        if (readWorkBannerScope() !== scope) invalidateAdminWorkHistory();
      });
    },
  };
}
