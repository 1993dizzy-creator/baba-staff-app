"use client";

import { readWorkBannerScope } from "@/lib/auth/work-banner-scope";

let revision = 0;
let activeWrites = 0;

export function invalidateAdminWorkHistory() {
  revision++;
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
  return { isCurrent: () => !startedDuringWrite && revision === atStart && readWorkBannerScope() === scope };
}
