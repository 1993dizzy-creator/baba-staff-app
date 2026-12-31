"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { fenceAdminWorkWrite } from "@/lib/auth/admin-work-history";
import { getInventoryCategoryLabel } from "@/lib/inventory/categories";
import { notificationCardText } from "@/lib/notifications/card";
import { readCachedUserKey } from "@/lib/notifications/client";
import type { NotificationItem } from "@/lib/notifications/types";
import type { SupplierCandidate } from "@/lib/partners/candidate-recommendation";
import { formatPartnerPaymentMode, partnerTypeLabels } from "@/lib/partners/text";
import { notificationDetailText, supplierCandidateText } from "@/lib/text/notifications";
import { DetailDialog } from "./DetailDialog";
import { detailStyles as styles } from "./detail-styles";

type Alias = { status: "pending" | "linked" | "ignored" | "archived"; supplierName: string };
type Loaded = { kind: "ready"; alias: Alias; candidate: SupplierCandidate | null } | { kind: "denied" | "gone" | "error" };

async function read(id: number, signal?: AbortSignal): Promise<Loaded> {
  try {
    const response = await fetch(`/api/admin/partners/aliases/${id}`, { cache: "no-store", signal });
    const json = await response.json().catch(() => null);
    if (response.status === 401 || response.status === 403) return { kind: "denied" };
    if (response.status === 404) return { kind: "gone" };
    if (!response.ok || json?.ok !== true || !json.alias) return { kind: "error" };
    return { kind: "ready", alias: json.alias as Alias, candidate: (json.candidate as SupplierCandidate | undefined) ?? null };
  } catch { return { kind: "error" }; }
}

/**
 * FINAL-QA-FIX-01: a supplier name waiting for registration. Opening it writes nothing. One confirmation registers it with
 * the recommended class through the existing registration, only while the server still judges it as shown here; a name left
 * without any use can be cleared the same way. Everything unclear leads to the full form. After an answer that was lost, the
 * present state is read before anything is said.
 */
export function SupplierCandidateDetail({ item, aliasId, lang, userKey, onClose, onOpenFull, onHandled }: {
  item: NotificationItem; aliasId: number; lang: "ko" | "vi"; userKey: string | null; onClose: () => void; onOpenFull: () => void;
  onHandled: (id: number, message: string) => void;
}) {
  const t = supplierCandidateText[lang];
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const busyRef = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    const controller = new AbortController();
    void read(aliasId, controller.signal).then((next) => { if (!controller.signal.aborted) setLoaded(next); });
    return () => controller.abort();
  }, [aliasId, attempt]);
  const current = useCallback(() => mounted.current && readCachedUserKey() === userKey, [userKey]);

  async function send(action: "register" | "clean", version: string) {
    if (busyRef.current || !current()) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    let answer: { ok?: boolean; code?: string } | null = null;
    try {
      const response = await fenceAdminWorkWrite(() => fetch(`/api/admin/partners/aliases/${aliasId}`, { method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(action === "register" ? { action: "create_partner", quick: true, version } : { action: "archive", requireUnused: true, version }) }));
      answer = await response.json().catch(() => null);
      if (response.ok && answer?.ok === true) { busyRef.current = false; if (current()) onHandled(item.id, t.done[action]); return; }
    } catch { /* the state is read below */ }
    // Refused, failed or unanswered: what is true now decides, never the assumption.
    const now = await read(aliasId);
    busyRef.current = false;
    if (!current()) return;
    setBusy(false);
    if (now.kind === "ready" && now.alias.status === "linked") { onHandled(item.id, t.linked); return; }
    if (now.kind === "ready" && now.alias.status !== "pending") { onHandled(item.id, t.ended); return; }
    if (now.kind !== "ready") { if (now.kind !== "error") setLoaded(now); setError(t.unknownResult); return; }
    setLoaded(now);
    setError(answer?.code === "DUPLICATE_NAME" ? t.state.duplicate : answer?.code === "CANDIDATE_CHANGED" || answer?.code === "CANDIDATE_IN_USE" ? t.changed : t.notSaved);
  }

  const candidate = loaded?.kind === "ready" && loaded.alias.status === "pending" ? loaded.candidate : null;
  const state = candidate?.state ?? "unknown";
  const pending = loaded?.kind === "ready" && loaded.alias.status === "pending";
  const recommended = candidate?.recommendation ?? null;
  const action = candidate && state === "ready" ? "register" as const : candidate && state === "unused" ? "clean" as const : null;
  const name = loaded?.kind === "ready" ? loaded.alias.supplierName : notificationCardText({ ...item, current: undefined }, lang).detail;
  return <DetailDialog title={t.title} closeLabel={notificationDetailText[lang].close} busy={busy} onClose={onClose} footer={<div style={styles.actions}>
    <button type="button" data-candidate-full style={styles.button} disabled={busy} onClick={onOpenFull}>{t.full}</button>
    {action ? <button type="button" data-candidate-confirm={action} style={{ ...styles.button, ...styles.primary, opacity: busy ? 0.6 : 1 }} disabled={busy}
      onClick={() => void send(action, candidate!.version)}>{busy ? t.working : t.confirm[action]}</button> : null}
  </div>}>
    <p style={{ ...styles.subject, fontSize: 16 }}>{name}</p>
    {loaded === null ? <p role="status" style={styles.note}>{t.loading}</p> : null}
    {loaded && loaded.kind !== "ready" ? <div style={{ ...styles.row, alignItems: "center" }}><p role="alert" style={styles.note}>{t[loaded.kind]}</p>
      {loaded.kind === "error" ? <button type="button" style={{ ...styles.button, flex: "none" }} onClick={() => { setLoaded(null); setAttempt((value) => value + 1); }}>{t.retry}</button> : null}</div> : null}
    {loaded?.kind === "ready" && !pending ? <p data-candidate-state="ended" style={styles.note}>{loaded.alias.status === "linked" ? t.linked : t.ended}</p> : null}
    {pending ? <>
      {state === "ready" ? null : <p data-candidate-state={state} role="note" style={{ ...styles.note, padding: "8px 10px", borderRadius: 8, background: "#fffbeb", color: "#92400e", fontWeight: 700, fontSize: 13, whiteSpace: "pre-line" }}>{t.state[state]}</p>}
      <dl style={styles.rows}>
        {state === "unused" ? null : <div style={styles.row}><dt style={styles.label}>{t.recommended}</dt><dd data-candidate-class style={styles.value}>{recommended
          ? `${partnerTypeLabels[recommended.partnerType][lang]} · ${(lang === "vi" ? recommended.nameVi || recommended.nameKo : recommended.nameKo || recommended.nameVi) ?? "-"}${recommended.mixed ? t.mixed : ""}` : t.none}</dd></div>}
        {state === "ready" ? <div style={styles.row}><dt style={styles.label}>{t.payment}</dt><dd data-candidate-payment style={styles.value}>{formatPartnerPaymentMode("unspecified", lang)}</dd></div> : null}
      </dl>
      {state === "ready" ? <p style={styles.note}>{t.paymentNote}</p> : null}
      {candidate && candidate.items.length ? <section>
        <h3 style={styles.heading}>{t.items(candidate.items.length)}</h3>
        <ul style={styles.items}>{candidate.items.map((entry) => {
          const label = (lang === "vi" ? entry.itemNameVi || entry.itemName : entry.itemName || entry.itemNameVi) || `#${entry.id}`;
          return <li key={entry.id} data-candidate-item style={styles.row}>
            {/* Where its default supplier is changed: the item itself. */}
            {state === "corrected" ? <Link href={`/inventory?itemId=${entry.id}`} style={{ ...styles.name, color: "#1d4ed8", fontWeight: 700, minHeight: 28 }}>{label}</Link> : <span style={styles.name}>{label}</span>}
            <span style={{ ...styles.value, fontWeight: 600, fontSize: 13, color: "#475569" }}><span style={{ display: "block", fontSize: 12, fontWeight: 500 }} data-candidate-source>{[entry.received ? t.received : null, entry.isDefault ? t.isDefault : null].filter(Boolean).join(" · ")}</span>
              {getInventoryCategoryLabel(entry.part, entry.category, entry.categoryVi, lang) || "-"}{entry.isActive ? "" : t.inactive}</span>
          </li>;
        })}</ul>
      </section> : null}
    </> : null}
    {error ? <p role="alert" style={{ ...styles.note, color: "#b91c1c", fontWeight: 700 }}>{error}</p> : null}
  </DetailDialog>;
}
