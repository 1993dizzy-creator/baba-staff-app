"use client";

import { fenceAdminWorkWrite } from "@/lib/auth/admin-work-history";
import { handleSessionUnauthorized } from "@/lib/auth/client-session";

export function fetchBarApi(input: RequestInfo | URL, init: RequestInit = {}) {
  if (typeof input === "string" && /^\/api\/bar\/keepings(?:\/|$)/.test(input) &&
    init.method && init.method !== "GET") return fenceAdminWorkWrite(() => fetch(input, init));
  return fetch(input, init);
}

export async function handleBarApiUnauthorized(response: Response) {
  return handleSessionUnauthorized(response);
}
