"use client";

import { Component, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useLanguage } from "@/lib/language-context";
import { notificationText } from "@/lib/text/notifications";
import { readCachedUserKey } from "@/lib/notifications/client";
import { useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import PushDevicePreferences from "./PushDevicePreferences";
import {
  currentPermission,
  detectPushSupport,
  disablePushOnThisDevice,
  enablePushOnThisDevice,
  fetchPushServerState,
  listenForTestPush,
  sendTestPushToThisDevice,
  syncPushDevice,
} from "@/lib/notifications/push-client";

type TestStatus = "accepted" | "received" | "noReceipt" | "rejected" | "rateLimited" | "notRegistered" | "failed";
const TEST_COOLDOWN_MS = 30_000;
const TEST_RECEIPT_WAIT_MS = 20_000;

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
  // Owner/master device test (01B-TEST).
  const [canTest, setCanTest] = useState(false);
  const [testBusy, setTestBusy] = useState(false);
  const [testCooling, setTestCooling] = useState(false);
  const [testStatus, setTestStatus] = useState<TestStatus | null>(null);
  const pendingTestRef = useRef<string | null>(null);
  const receivedTestsRef = useRef(new Set<string>());
  const testTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  useEffect(() => {
    if (detailsRef.current?.open) setOpenedScope(scope);
  }, [scope]);

  useEffect(() => {
    const stop = listenForTestPush((id) => {
      receivedTestsRef.current.add(id);
      if (pendingTestRef.current === id) { pendingTestRef.current = null; setTestStatus("received"); }
    });
    const timers = testTimersRef.current;
    return () => { stop(); timers.forEach(clearTimeout); };
  }, []);

  async function sendTest() {
    if (testBusy || testCooling) return;
    setTestBusy(true);
    setTestCooling(true);
    setTestStatus(null);
    pendingTestRef.current = null;
    let coolMs = TEST_COOLDOWN_MS;
    try {
      const result = await sendTestPushToThisDevice(lang);
      if (result.kind === "accepted") {
        if (receivedTestsRef.current.has(result.id)) { setTestStatus("received"); return; }
        pendingTestRef.current = result.id;
        setTestStatus("accepted");
        testTimersRef.current.push(setTimeout(() => {
          if (pendingTestRef.current === result.id) { pendingTestRef.current = null; setTestStatus("noReceipt"); }
        }, TEST_RECEIPT_WAIT_MS));
      } else if (result.kind === "rate_limited") {
        coolMs = result.retryAfterSeconds * 1000;
        setTestStatus("rateLimited");
      } else if (result.kind === "rejected") setTestStatus("rejected");
      else if (result.kind === "not_registered") setTestStatus("notRegistered");
      else if (result.kind === "user_changed") setTestStatus(null);
      else setTestStatus("failed");
    } finally {
      setTestBusy(false);
      testTimersRef.current.push(setTimeout(() => setTestCooling(false), coolMs));
    }
  }

  const check = useCallback(async () => {
    const generation = ++generationRef.current;
    const current = () => generation === generationRef.current;
    const support = detectPushSupport();
    if (support !== "supported") { setState(support); return; }
    const server = await fetchPushServerState();
    if (!current()) return;
    if (server === "denied" || server === "error") { setState("error"); return; }
    publicKeyRef.current = server.publicKey;
    setCanTest(server.canTest);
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
  const hasActions = state === "on" || state === "off" || state === "paused";

  return (
    <section style={styles.card} data-testid="push-device-panel" data-state={state} aria-live="polite">
      <details ref={detailsRef} onToggle={event => { if (event.currentTarget.open) setOpenedScope(scope); }}>
        <summary style={styles.summary}>
          <span style={styles.title}>{t.title}</span>
          {" · "}
          <span style={attention ? styles.statusAttention : undefined}>
            {lang === "ko" ? "기기 전체 " : "Toàn thiết bị "}{t.state[state]}
            {failed && state !== "error" ? ` · ${t.state.error}` : ""}
          </span>
        </summary>
        <div style={styles.details}>
          <p style={styles.hint}>{t.hint[state]}</p>
          {hasActions && <div style={styles.actions}>
            {state === "off" ? (
              <button type="button" style={styles.primaryButton} disabled={busy} onClick={() => void turnOn()}>
                {busy ? t.working : t.turnOn}
              </button>
            ) : null}
            {state === "on" && canTest ? (
              <button type="button" style={styles.secondaryButton} disabled={busy || testBusy || testCooling}
                data-testid="push-test-button" onClick={() => void sendTest()}>
                {testBusy ? t.test.sending : t.test.button}
              </button>
            ) : null}
            {state === "on" || state === "paused" ? (
              <button type="button" style={styles.secondaryButton} disabled={busy} onClick={() => void turnOff()}>
                {busy ? t.working : t.turnOff}
              </button>
            ) : null}
          </div>}
          {state === "on" && canTest && testStatus ? (
            <p style={{ ...styles.hint, ...(testStatus === "received" ? styles.testOk : testStatus === "accepted" ? null : styles.statusAttention) }}
              data-testid="push-test-status" data-status={testStatus}>
              {t.test[testStatus]}
            </p>
          ) : null}
          {scope !== null && openedScope === scope && <PushDevicePreferences key={scope} scope={scope} lang={lang} />}
        </div>
      </details>
      {failed && <p style={styles.actionError}>{t.hint.error}</p>}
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
  summary: { padding: "10px 12px", borderRadius: 12, fontSize: 13, lineHeight: 1.5, color: "#475569", cursor: "pointer", overflowWrap: "anywhere" },
  title: { fontWeight: 750, color: "#111827" },
  statusAttention: { color: "#92400e", fontWeight: 650 },
  details: { borderTop: "1px solid #e2e8f0", padding: "4px 12px 10px" },
  actions: { display: "flex", flexWrap: "wrap", gap: 8, marginTop: 8 },
  hint: { margin: "6px 0 0", fontSize: 12, color: "#475569", lineHeight: 1.5, overflowWrap: "anywhere" },
  actionError: { margin: "0 12px 10px", fontSize: 12, color: "#b91c1c", overflowWrap: "anywhere" },
  testOk: { color: "#047857", fontWeight: 700 },
  primaryButton: {
    border: 0, borderRadius: 10, padding: "7px 12px", background: "#111827", color: "#fff", fontSize: 13, fontWeight: 800, cursor: "pointer",
  },
  secondaryButton: {
    border: "1px solid #d1d5db", borderRadius: 10, padding: "7px 12px", background: "#fff", color: "#111827",
    fontSize: 13, fontWeight: 700, cursor: "pointer", whiteSpace: "nowrap",
  },
} satisfies Record<string, CSSProperties>;
