"use client";

import { Component, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useLanguage } from "@/lib/language-context";
import { notificationText } from "@/lib/text/notifications";
import { readCachedUserKey } from "@/lib/notifications/client";
import { useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import PushDevicePreferences from "./PushDevicePreferences";
import { NotificationSwitch } from "./NotificationSwitch";
import layout from "./PushDeviceSettings.module.css";
import PushWorkIcon from "./PushWorkIcon";
import {
  currentPermission,
  detectPushSupport,
  disablePushOnThisDevice,
  enablePushOnThisDevice,
  fetchPushServerState,
  syncPushDevice,
} from "@/lib/notifications/push-client";

type PanelState ="checking" | "on" | "off" | "unsupported" | "needs_install" | "denied" | "unavailable" | "paused" | "error";

// Compact per-device push switch shown at the top of the notification center (every staff member
// manages only their own device). Permission is requested only from the "turn on" click.
function Panel() {
  const { lang } = useLanguage();
  const t = notificationText[lang].push;
  const scope = useWorkBannerScope();
  const [openedScope, setOpenedScope] = useState<string | null>(null);
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [state, setState] = useState<PanelState>("checking");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const publicKeyRef = useRef<string | null>(null);
  const generationRef = useRef(0);
  useEffect(() => {
    if (detailsRef.current?.open) setOpenedScope(scope);
  }, [scope]);

  const check = useCallback(async () => {
    const generation = ++generationRef.current;
    const current = () => generation === generationRef.current;
    const support = detectPushSupport();
    if (support !== "supported") { setState(support); return; }
    const server = await fetchPushServerState();
    if (!current()) return;
    if (server === "denied" || server === "error") { setState("error"); return; }
    publicKeyRef.current = server.publicKey;
    const device = await syncPushDevice(lang);
    if (!current()) return;
    // Service switched off / not configured: never shown as "on", even if this device is registered.
    if (!server.available || !server.publicKey) { setState(device === "on" ? "paused" : "unavailable"); return; }
    if (device === "on") { setState("on"); return; }
    setState(currentPermission() === "denied" ? "denied" : "off");
  }, [lang]);

  useEffect(() => {
    queueMicrotask(() => { void check(); });
    const onUser = () => { void check(); };
    const onStorage = (event: StorageEvent) => { if (event.key === "baba_user") onUser(); };
    window.addEventListener("baba_user_updated", onUser);
    window.addEventListener("storage", onStorage);
    return () => {
      generationRef.current += 1;
      window.removeEventListener("baba_user_updated", onUser);
      window.removeEventListener("storage", onStorage);
    };
  }, [check]);

  async function turnOn() {
    const publicKey = publicKeyRef.current;
    if (busy || !publicKey) return;
    setBusy(true);
    setFailed(false);
    const userKey = readCachedUserKey();
    try {
      const result = await enablePushOnThisDevice({ publicKey, lang });
      if (readCachedUserKey() !== userKey) return;
      if (result === "on") setState("on");
      else if (result === "denied") setState(currentPermission() === "denied" ? "denied" : "off");
      else if (result === "unsupported" || result === "needs_install" || result === "unavailable") setState(result);
      else if (result === "error") setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  async function turnOff() {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const result = await disablePushOnThisDevice();
      if (result === "off") setState(!publicKeyRef.current ? "unavailable" : currentPermission() === "denied" ? "denied" : "off");
      else setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  const attention = failed || (state !== "on" && state !== "off" && state !== "checking");
  const deviceOn = state === "on" || state === "paused";
  const switchLabel = deviceOn ? t.turnOff : t.turnOn;

  return (
    <section className={layout.card} style={styles.card} data-testid="push-device-panel" data-state={state} aria-live="polite">
      <details className={layout.disclosure} ref={detailsRef} onToggle={event => { if (event.currentTarget.open) setOpenedScope(scope); }}>
        <summary className={layout.summary} style={styles.summary}>
          <span className={layout.marker} aria-hidden="true" />
          <PushWorkIcon />
          <span className={layout.summaryText}>
            <span style={styles.title}>{t.title}</span>
            {" · "}
            <span style={attention ? styles.statusAttention : undefined}>
              {lang === "ko" ? "기기 전체 " : "Toàn thiết bị "}{t.state[state]}
              {failed && state !== "error" ? ` · ${t.state.error}` : ""}
            </span>
          </span>
        </summary>
        <div style={styles.details}>
          <p style={styles.hint}>{t.hint[state]}</p>
          {scope !== null && openedScope === scope && <PushDevicePreferences key={scope} scope={scope} lang={lang} />}
        </div>
      </details>
      <NotificationSwitch on={deviceOn} aria-label={t.title} aria-busy={busy}
        title={busy ? t.working : switchLabel} disabled={busy || (!deviceOn && state !== "off")}
        className={layout.switch} onClick={() => void (deviceOn ? turnOff() : turnOn())} />
      {failed && <p className={layout.error} style={styles.actionError}>{t.hint.error}</p>}
    </section>
  );
}

class PanelBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown) { console.warn("Push device panel disabled", (error as Error)?.name); }
  render() { return this.state.failed ? null : this.props.children; }
}

export default function PushDeviceSettings() {
  return (
    <PanelBoundary>
      <Panel />
    </PanelBoundary>
  );
}

const styles = {
  card: {
    background: "#fff", border: "1px solid #d8dce3", borderRadius: 12, marginBottom: 12, minWidth: 0,
  },
  summary: { boxSizing: "border-box", minHeight: 48, padding: "11.5px 70px 11.5px 12px", borderRadius: 12, fontSize: 13, lineHeight: 1.5, color: "#475569", cursor: "pointer", overflowWrap: "anywhere" },
  title: { fontWeight: 750, color: "#111827" },
  statusAttention: { color: "#92400e", fontWeight: 650 },
  details: { borderTop: "1px solid #e2e8f0", padding: "4px 12px 10px" },
  hint: { margin: "6px 0 0", fontSize: 12, color: "#475569", lineHeight: 1.5, overflowWrap: "anywhere" },
  actionError: { margin: "0 12px 10px", fontSize: 12, color: "#b91c1c", overflowWrap: "anywhere" },
} satisfies Record<string, CSSProperties>;
