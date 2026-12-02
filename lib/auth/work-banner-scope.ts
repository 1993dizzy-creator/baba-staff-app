"use client";

import { useSyncExternalStore } from "react";
import { getUser } from "@/lib/supabase/auth";

function identity(user: ReturnType<typeof getUser>): string | null {
  return user?.id == null ? null : JSON.stringify([user.id, user.role, user.part]);
}

export function readWorkBannerIdentity(): string | null {
  return identity(getUser());
}

let lastIdentity: string | null = null;
let generation = 0;
const listeners = new Set<() => void>();

// A local generation prevents A → B → A from reviving A's earlier responses.
// Server authorization still uses the existing session.
export function readWorkBannerScope(): string | null {
  const current = readWorkBannerIdentity();
  if (current !== lastIdentity) {
    lastIdentity = current;
    generation++;
  }
  return current === null ? null : String(generation);
}

function notify() {
  readWorkBannerScope();
  listeners.forEach(callback => callback());
}

function storedIdentity(value: string | null): string | null {
  try { return identity(value ? JSON.parse(value) : null); } catch { return null; }
}

function onStorage(event: StorageEvent) {
  if (event.key !== "baba_user" && event.key !== null) return;
  // Storage events can arrive after the cache has already returned to A.
  if (event.key === null || (
    storedIdentity(event.oldValue) !== storedIdentity(event.newValue) &&
    storedIdentity(event.newValue) !== readWorkBannerIdentity()
  )) generation++;
  notify();
}

function subscribe(callback: () => void) {
  if (listeners.size === 0) {
    window.addEventListener("storage", onStorage);
    window.addEventListener("baba_user_updated", notify);
    window.addEventListener("baba_session_expired", notify);
  }
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
    if (listeners.size === 0) {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("baba_user_updated", notify);
      window.removeEventListener("baba_session_expired", notify);
    }
  };
}

export function useWorkBannerScope() {
  return useSyncExternalStore(subscribe, readWorkBannerScope, () => null);
}
