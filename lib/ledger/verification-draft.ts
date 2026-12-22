import { readWorkBannerScope } from "@/lib/auth/work-banner-scope";

function verificationUserId() {
  const user = JSON.parse(localStorage.getItem("baba_user") || "null");
  if (!user?.id) throw new Error("LEDGER_SESSION_REQUIRED");
  return String(user.id);
}

export type LedgerPostflight = { accountIds: number[]; check: () => void };
type DraftSession = { key: string; actorId: string; check: () => void };

export function ledgerDraftSession(flow: "manual" | "card"): DraftSession {
  const actorId = verificationUserId(), scope = readWorkBannerScope();
  if (scope === null) throw new Error("LEDGER_SESSION_REQUIRED");
  return { key: `ledger-verification:${actorId}:${flow}`, actorId, check() {
    if (verificationUserId() !== actorId || readWorkBannerScope() !== scope)
      throw new Error("LEDGER_SESSION_REQUIRED");
  } };
}

function checkpointKey(session: DraftSession, identity: string) {
  return `${session.key}:held:${identity}`;
}

// Keep the user's exact request before sending it. The per-identity checkpoint is
// available to other tabs on this browser. Older tab-only checkpoints still recover.
export function keepLedgerDraft(session: DraftSession, identity: string, request: object) {
  session.check();
  const key = checkpointKey(session, identity);
  if (sessionStorage.getItem(session.key) || localStorage.getItem(key) || sessionStorage.getItem(key))
    throw new Error("LEDGER_STATUS_PENDING");
  const original = JSON.stringify(request);
  localStorage.setItem(key, original);
  sessionStorage.setItem(session.key, original);
}

export function resumeLedgerDraft(session: DraftSession, identity: string) {
  session.check();
  const key = checkpointKey(session, identity);
  const legacy = sessionStorage.getItem(key);
  const held = localStorage.getItem(key) ?? legacy;
  if (held === null) return null;
  if ((legacy !== null && legacy !== held) || sessionStorage.getItem(session.key))
    throw new Error("LEDGER_STATUS_PENDING");
  localStorage.setItem(key, held);
  sessionStorage.setItem(session.key, held);
  if (legacy !== null) sessionStorage.removeItem(key);
  return held;
}

function bindLedgerDraft(session: DraftSession, identity: string, request: object) {
  session.check();
  const key = checkpointKey(session, identity), original = JSON.stringify(request);
  if (sessionStorage.getItem(session.key) !== original) throw new Error("LEDGER_STATUS_PENDING");
  // Migrate an active attempt created by the old version before checking it.
  if (localStorage.getItem(key) === null) localStorage.setItem(key, original);
  return { key, check() {
    session.check();
    if (sessionStorage.getItem(session.key) !== original || localStorage.getItem(key) !== original)
      throw new Error("LEDGER_STATUS_PENDING");
  } };
}

export function parkLedgerDraft(session: DraftSession, identity: string, request: object) {
  bindLedgerDraft(session, identity, request).check();
  sessionStorage.removeItem(session.key);
}

export function updateLedgerDraft(session: DraftSession, identity: string, before: object, after: object) {
  // Record a write's collision against the captured request even if logout
  // started while the response was in flight. Never change a replacement draft.
  const key = checkpointKey(session, identity), original = JSON.stringify(before);
  if (localStorage.getItem(key) !== original || sessionStorage.getItem(session.key) !== original)
    throw new Error("LEDGER_STATUS_PENDING");
  const updated = JSON.stringify(after);
  localStorage.setItem(key, updated);
  sessionStorage.setItem(session.key, updated);
  session.check();
}

export function checkLedgerDraft(session: DraftSession, identity: string, request: object) {
  const checkpoint = bindLedgerDraft(session, identity, request);
  checkpoint.check();
  return checkpoint.check;
}

export async function finishLedgerDraft(session: DraftSession, identity: string, request: object, refresh: (check: () => void) => Promise<void>) {
  const checkpoint = bindLedgerDraft(session, identity, request);
  checkpoint.check();
  await refresh(checkpoint.check);
  checkpoint.check();
  sessionStorage.removeItem(session.key);
  localStorage.removeItem(checkpoint.key);
}
