import "server-only";
import { createECDH } from "node:crypto";

// Web Push configuration (01-B). Values are read from the server environment and are never
// logged, returned (except the public key) or stored. Push stays unavailable unless every item is
// present and well-formed AND WEB_PUSH_ENABLED is exactly "true" (default OFF).
//   WEB_PUSH_ENABLED   global switch ("true" to send; anything else = off)
//   VAPID_PUBLIC_KEY   base64url P-256 public key (65 bytes)
//   VAPID_PRIVATE_KEY  base64url P-256 private key (32 bytes)
//   VAPID_SUBJECT      mailto: or https: contact URI required by push services

export const PUSH_ENV_NAMES = ["WEB_PUSH_ENABLED", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"] as const;

export type PushConfig =
  | { ok: true; publicKey: string; privateKey: string; subject: string }
  | { ok: false; reason: "disabled" | "not_configured" };

const bytes = (value: string) => {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return -1;
  try { return Buffer.from(value, "base64url").length; } catch { return -1; }
};

export function getPushConfig(env: Record<string, string | undefined> = process.env): PushConfig {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim() ?? "";
  const privateKey = env.VAPID_PRIVATE_KEY?.trim() ?? "";
  const subject = env.VAPID_SUBJECT?.trim() ?? "";
  const configured = bytes(publicKey) === 65 && Buffer.from(publicKey, "base64url")[0] === 4
    && bytes(privateKey) === 32
    && /^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(subject) && subject.length <= 200;
  if (!configured) return { ok: false, reason: "not_configured" };
  if (env.WEB_PUSH_ENABLED !== "true") return { ok: false, reason: "disabled" };
  return { ok: true, publicKey, privateKey, subject };
}

// Owner-only, non-sensitive diagnosis of the same env items (BABA-NOTIFICATION-01B-CONFIG).
// Returns only fixed status codes per item; never a value, a fragment, a hash or a length of a
// secret. "pair" checks that the private key derives the public key (both well-formed first).
export type PushKeyIssue =
  | "missing" | "quoted" | "whitespace" | "pem" | "padding" | "base64_std" | "invalid_chars" | "wrong_length" | "not_uncompressed_point";
export type PushConfigDiagnosis = {
  publicKey: "ok" | PushKeyIssue;
  privateKey: "ok" | PushKeyIssue;
  pair: "match" | "mismatch" | "unchecked";
  subject: "ok" | "missing" | "quoted" | "whitespace" | "bad_scheme" | "bad_format" | "too_long";
  enabled: "ok" | "missing" | "not_exact_true";
  nameMismatch: string[];
  deployment: { env: string | null; commit: string | null };
};

const QUOTED = /^["'`][\s\S]*["'`]$/;

function keyIssue(raw: string | undefined, size: 32 | 65): "ok" | PushKeyIssue {
  const value = raw?.trim() ?? "";
  if (value === "") return "missing";
  if (QUOTED.test(value)) return "quoted";
  if (value.includes("-----BEGIN")) return "pem";
  if (/\s/.test(value)) return "whitespace";
  if (/^[A-Za-z0-9_+/-]+=+$/.test(value)) return "padding";
  if (/^[A-Za-z0-9+/]+$/.test(value) && /[+/]/.test(value)) return "base64_std";
  const length = bytes(value);
  if (length < 0) return "invalid_chars";
  if (length !== size) return "wrong_length";
  if (size === 65 && Buffer.from(value, "base64url")[0] !== 4) return "not_uncompressed_point";
  return "ok";
}

export function diagnosePushConfig(env: Record<string, string | undefined> = process.env): PushConfigDiagnosis {
  const publicKey = keyIssue(env.VAPID_PUBLIC_KEY, 65);
  const privateKey = keyIssue(env.VAPID_PRIVATE_KEY, 32);
  let pair: PushConfigDiagnosis["pair"] = "unchecked";
  if (publicKey === "ok" && privateKey === "ok") {
    try {
      const ecdh = createECDH("prime256v1");
      ecdh.setPrivateKey(Buffer.from(env.VAPID_PRIVATE_KEY!.trim(), "base64url"));
      pair = ecdh.getPublicKey().equals(Buffer.from(env.VAPID_PUBLIC_KEY!.trim(), "base64url")) ? "match" : "mismatch";
    } catch { pair = "mismatch"; }
  }
  const s = env.VAPID_SUBJECT?.trim() ?? "";
  const subject: PushConfigDiagnosis["subject"] = s === "" ? "missing"
    : QUOTED.test(s) ? "quoted"
      : /\s/.test(s) ? "whitespace"
        : !/^(mailto:|https:\/\/)/.test(s) ? "bad_scheme"
          : !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(s) ? "bad_format"
            : s.length > 200 ? "too_long" : "ok";
  const flag = env.WEB_PUSH_ENABLED;
  const enabled = flag === undefined || flag === "" ? "missing" : flag === "true" ? "ok" : "not_exact_true";
  // Env names that differ from an expected name only by case or surrounding spaces (names only).
  const names = PUSH_ENV_NAMES as readonly string[];
  const nameMismatch = Object.keys(env).filter((name) => !names.includes(name) && names.includes(name.trim().toUpperCase()));
  const commit = env.VERCEL_GIT_COMMIT_SHA?.trim() ?? "";
  return {
    publicKey, privateKey, pair, subject, enabled, nameMismatch,
    deployment: { env: env.VERCEL_ENV?.trim() || null, commit: /^[0-9a-f]{7,40}$/i.test(commit) ? commit.slice(0, 8) : null },
  };
}
