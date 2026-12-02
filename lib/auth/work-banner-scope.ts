"use client";

import { useSyncExternalStore } from "react";
import { getUser } from "@/lib/supabase/auth";

// Local identity only. The existing server response still decides access to business data.
export function readWorkBannerScope(): string | null {
  const user = getUser();
  return user?.id == null ? null : JSON.stringify([user.id, user.role, user.part]);
}

function subscribe(callback: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === "baba_user" || event.key === null) callback();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener("baba_user_updated", callback);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("baba_user_updated", callback);
  };
}

export function useWorkBannerScope() {
  return useSyncExternalStore(subscribe, readWorkBannerScope, () => null);
}
