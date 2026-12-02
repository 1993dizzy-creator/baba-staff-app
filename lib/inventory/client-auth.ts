"use client";

import { handleSessionUnauthorized } from "@/lib/auth/client-session";

export async function fetchInventoryApi(
  input: RequestInfo | URL,
  init: RequestInit = {},
  isCurrent: () => boolean = () => true,
) {
  const response = await fetch(input, init);

  if (response.status === 401 && isCurrent()) {
    handleSessionUnauthorized(response);
  }

  return response;
}
