"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import ChevronIcon from "@/components/ChevronIcon";
import EmployeeName from "@/components/employee/EmployeeName";
import { sameNameLabels } from "@/lib/common/employee-display-name";
import { getEmployeeRoleLabel } from "@/lib/common/roles";
import { getPartMeta } from "@/lib/common/parts";
import { notificationSettingsText } from "@/lib/text/notifications";
import { readWorkBannerScope, useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { NotificationSwitch } from "./NotificationSwitch";
import PushWorkIcon from "./PushWorkIcon";
import {
  NOTIFICATION_RULE_PARTS,
  NOTIFICATION_RULE_ROLES,
  previewRecipients,
  recipientRulesKey,
} from "@/lib/notifications/rules";
import { configuredPushCounts, DAILY_RESERVATION_NOTIFICATION_TYPE, isNotificationActivationReady, isPushChannelReady, NOTIFICATION_PUSH_AREAS, NOTIFICATION_TYPE_AREAS } from "@/lib/notifications/types";
import type {
  NotificationPolicyAudit,
  NotificationPushScope,
  NotificationPushScopes,
  NotificationStaff,
  NotificationTypePolicy,
} from "@/lib/notifications/types";

type Lang = "ko" | "vi";
type Group = { roles: string[]; parts: string[] };
type GroupKey = keyof Group;
// baseRevision = the saved revision this draft was started from; it is sent as expectedRevision so a
// draft kept across a reload can never silently overwrite another admin's newer save.
// pushEnabled is undefined while the 01-B push DB is not applied (the channel is then shown as
// pending and never sent, so the 01-A save contract is unchanged).
type Draft = { enabled: boolean; inAppEnabled: boolean; pushEnabled?: boolean; groups: Group[]; userIds: number[]; baseRevision: number };
type LoadState = "loading" | "ready" | "error" | "unavailable" | "forbidden";

// One icon per notification type; a new type without its own entry falls back to its domain, then to a bell,
// so a future type reuses the same card without extra UI work.
const TYPE_ICONS: Record<string, string> = {
  "attendance.leave_request_pending": "🗓️",
  "inventory.pos_deduction_pending": "📦",
};
const DOMAIN_ICONS: Record<string, string> = { attendance: "🗓️", inventory: "📦", payroll: "💵", ledger: "📒", pos: "🧾", bar: "🍸", system: "🏪" };
const typeIcon = (code: string) => TYPE_ICONS[code] ?? DOMAIN_ICONS[code.split(".")[0]] ?? "🔔";
// 04A fixed business areas (store-wide switch first).
const AREA_ICONS: Record<string, string> = {
  ALL: "📣", SALES: "🧾", LEDGER: "📒", INV: "📦", PARTNER: "🤝", PAYROLL: "💵", ATT: "🗓️", STAFF: "👥", BAR: "🍸", STORE: "🏪", AUTH: "🔐",
};
const REQUEST_TIMEOUT_MS = 20_000;
async function requestSettings(url: string, owner: AbortSignal, options?: RequestInit) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  owner.addEventListener("abort", abort, { once: true });
  if (owner.aborted) abort();
  const timer = setTimeout(abort, REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...options, cache: "no-store", signal: controller.signal });
    return { response, json: await response.json().catch(() => null) };
  } finally {
    clearTimeout(timer);
    owner.removeEventListener("abort", abort);
  }
}

const NOT_INSTALLED: NotificationPushScopes = { available: false, reason: "not_installed" };

const toDraft = (type: NotificationTypePolicy, scopes: NotificationPushScopes): Draft => ({
  enabled: type.enabled,
  inAppEnabled: type.inAppEnabled,
  ...(typeof type.pushEnabled === "boolean" && isPushChannelReady(type.code, scopes) ? { pushEnabled: type.pushEnabled } : {}),
  groups: (type.rules.groups ?? []).map((group) => ({
    roles: [...(group.roles ?? [])], parts: [...(group.parts ?? [])],
  })),
  userIds: [...(type.rules.userIds ?? [])],
  baseRevision: type.revision,
});
/** The settings payload has no full names, so same-named people are told apart by ID. Saving sends user IDs only. */
type LabelledStaff = NotificationStaff & { nameMarked: boolean };
const withStaffLabels = (staff: NotificationStaff[]): LabelledStaff[] => {
  const labels = sameNameLabels(staff);
  return staff.map((member) => ({ ...member, name: labels.get(member.id) ?? member.name, nameMarked: labels.has(member.id) }));
};
const ruleKey = (draft: Draft) => JSON.stringify([
  draft.enabled, draft.inAppEnabled, draft.pushEnabled ?? null,
  recipientRulesKey(draft),
]);
const sameSettings = (a: Draft | undefined, b: Draft | undefined) =>
  !!a && !!b && ruleKey(a) === ruleKey(b);

type SaveTarget = { kind: "type"; code: string; draft: Draft }
  | { kind: "scope"; code: string; scope: NotificationPushScope; enabled: boolean };
type MessageKey = Exclude<keyof typeof notificationSettingsText.ko, "typeNames" | "typeTriggers" | "areaNames" | "groupHelp">;
type SaveMessage = { ok: boolean; key: MessageKey };
type PendingSave = { target: SaveTarget; outcome: "accepted" | "conflict" | "unknown" };
const toggle = (list: string[], value: string) => (list.includes(value) ? list.filter((item) => item !== value) : [...list, value]);
const partLabel = (part: string | null) => (part ? getPartMeta(part).label : "-");
const toggleKey = (set: Set<string>, key: string) => {
  const next = new Set(set);
  if (next.has(key)) next.delete(key); else next.add(key);
  return next;
};
const normalize = (value: string) => value.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/gi, "d").toLowerCase().trim();

export default function NotificationSettingsTab({ lang }: { lang: Lang }) {
  const scope = useWorkBannerScope();
  return scope === null ? null : <AccountNotificationSettings key={scope} lang={lang} accountScope={scope} />;
}

function AccountNotificationSettings({ lang, accountScope }: { lang: Lang; accountScope: string }) {
  const t = notificationSettingsText[lang];
  const [state, setState] = useState<LoadState>("loading");
  const [types, setTypes] = useState<NotificationTypePolicy[]>([]);
  const [staff, setStaff] = useState<LabelledStaff[]>([]);
  const [audit, setAudit] = useState<NotificationPolicyAudit[]>([]);
  const [saved, setSaved] = useState<Record<string, Draft>>({});
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [messages, setMessages] = useState<Partial<Record<string, SaveMessage>>>({});
  const [openTypes, setOpenTypes] = useState<Set<string>>(() => new Set());
  const [openPeople, setOpenPeople] = useState<Set<string>>(() => new Set());
  const [openHelp, setOpenHelp] = useState<Set<string>>(() => new Set());
  // Only one role/part checklist is open at a time ("{code}:{groupIndex}:{roles|parts}").
  const [openPicker, setOpenPicker] = useState<string | null>(null);
  // The people search only filters what is listed; it never touches draft.userIds.
  const [search, setSearch] = useState<Record<string, string>>({});
  const [historyOpen, setHistoryOpen] = useState(false);
  // 04A upper push switches: always the SAVED server state (no optimistic toggle).
  const [pushScopes, setPushScopes] = useState<NotificationPushScopes>(NOT_INSTALLED);
  const [openAreas, setOpenAreas] = useState<Set<string>>(() => new Set());
  const [scopeSaving, setScopeSaving] = useState<string | null>(null);
  const [scopeMessage, setScopeMessage] = useState<(SaveMessage & { code: string }) | null>(null);
  // Saved state as of the previous load: a draft that still differs from it is unsaved work and
  // survives the reload (e.g. after saving another type); an untouched draft follows the server.
  const savedRef = useRef<Record<string, Draft>>({});
  const scopesRef = useRef<NotificationPushScopes>(NOT_INSTALLED);
  const mutation = useRef<SaveTarget | null>(null);
  const pending = useRef<PendingSave | null>(null);
  const reading = useRef(false);
  const stale = useRef(false);
  const lifecycle = useRef<AbortController | null>(null);
  const [readIssue, setReadIssue] = useState(false);
  const [awaitingRevision, setAwaitingRevision] = useState(false);
  const [scopeReadFailed, setScopeReadFailed] = useState(false);
  const saveBlocked = readIssue || awaitingRevision;
  const [refreshing, setRefreshing] = useState(false);
  const busy = saving !== null || scopeSaving !== null || refreshing;
  const configuredScopes = configuredPushCounts(types, pushScopes.available ? pushScopes.typeAreas : []);

  const load = useCallback(async () => {
    const signal = lifecycle.current?.signal;
    const active = () => signal && !signal.aborted && readWorkBannerScope() === accountScope;
    if (!signal || !active() || reading.current) return;
    reading.current = true;
    setRefreshing(true);
    try {
      const { response, json } = await requestSettings("/api/admin/notification-settings", signal);
      if (!active()) return;
      if (response.status === 401 || response.status === 403) { setState("forbidden"); return; }
      if (response.ok && json?.ok === true && json.available === false && !pending.current) {
        setState("unavailable");
        return;
      }
      if (!response.ok || json?.ok !== true || !Array.isArray(json.types)) throw new Error("Settings unavailable");
      const nextTypes = json.types as NotificationTypePolicy[];
      const previousSaved = savedRef.current;
      const scopes = json.pushScopes as NotificationPushScopes | undefined;
      const nextScopes: NotificationPushScopes = scopes && (scopes.available === false || (
        Array.isArray(scopes.scopes) && Array.isArray(scopes.typeAreas) && Array.isArray(scopes.audit)
      )) ? scopes : { available: false, reason: "failed" };
      const scopeFailed = !nextScopes.available && nextScopes.reason === "failed";
      // A failed read keeps the last confirmed switches (and with them which push channels exist).
      const shownScopes = scopeFailed && scopesRef.current.available ? scopesRef.current : nextScopes;
      const nextSaved = Object.fromEntries(nextTypes.map((type) => [type.code, toDraft(type, shownScopes)]));
      const check = pending.current;
      const nextScope = check?.target.kind === "scope" && nextScopes.available
        ? nextScopes.scopes.find((scope) => scope.code === check.target.code)
        : undefined;
      const target = check?.target;
      const currentType = target?.kind === "type" ? nextSaved[target.code] : undefined;
      const expectedRevision = target?.kind === "type" ? target.draft.baseRevision : target?.scope.revision;
      const observedRevision = target?.kind === "type" ? currentType?.baseRevision : nextScope?.revision;
      const comparable = typeof observedRevision === "number";
      // The original PUT may still win CAS after a read of its starting revision.
      const waiting = check?.outcome === "unknown" && expectedRevision !== undefined
        && comparable && observedRevision <= expectedRevision;
      const matches = target?.kind === "type" ? sameSettings(target.draft, currentType)
        : target?.kind === "scope" && nextScope?.pushEnabled === target.enabled;

      savedRef.current = nextSaved;
      setTypes(nextTypes);
      setStaff(withStaffLabels(Array.isArray(json.staff) ? json.staff : []));
      setAudit(Array.isArray(json.audit) ? json.audit : []);
      setScopeReadFailed(scopeFailed);
      scopesRef.current = shownScopes;
      setPushScopes(shownScopes);
      setSaved(nextSaved);
      setDrafts((current) => {
        const next = { ...current };
        for (const type of nextTypes) {
          const draft = current[type.code];
          const confirmed = nextSaved[type.code];
          if (!draft || sameSettings(draft, previousSaved[type.code]) || sameSettings(draft, confirmed)) {
            next[type.code] = confirmed;
          }
        }
        return next;
      });
      stale.current = !!check && (!comparable || waiting);
      setReadIssue(!!check && !comparable);
      setAwaitingRevision(waiting);
      setState("ready");
      if (check && comparable && !waiting) {
        pending.current = null;
        const ok = !!matches && check.outcome !== "conflict";
        const message: SaveMessage = { ok, key: check.outcome === "conflict"
          ? check.target.kind === "type" ? "conflict" : "scopeConflict"
          : matches ? check.outcome === "accepted" ? "saved" : "saveMatched"
            : check.outcome === "accepted" ? "saveChangedAgain" : "saveUnresolved" };
        if (check.target.kind === "scope") setScopeMessage(ok ? null : { code: check.target.code, ...message });
        else setMessages((current) => ({ ...current, [check.target.code]: message }));
      }
    } catch {
      if (!active()) return;
      stale.current = true;
      setReadIssue(true);
      setState((current) => current === "ready" ? current : "error");
    } finally {
      if (active()) {
        reading.current = false;
        setRefreshing(false);
      }
    }
  }, [accountScope]);

  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    reading.current = false;
    queueMicrotask(() => { if (!controller.signal.aborted) void load(); });
    return () => controller.abort();
  }, [load]);

  const update = (code: string, change: (draft: Draft) => Draft) => {
    if (mutation.current?.kind === "type" && mutation.current.code === code) return;
    setDrafts((current) => (current[code] ? { ...current, [code]: change(current[code]) } : current));
  };

  async function persist(target: SaveTarget) {
    const signal = lifecycle.current?.signal;
    const active = () => signal && !signal.aborted && readWorkBannerScope() === accountScope;
    if (!signal || !active() || mutation.current || reading.current || stale.current) return;
    const draft = target.kind === "type" ? target.draft : undefined;
    const confirmed = savedRef.current[target.code];
    if (draft && (!confirmed || sameSettings(draft, confirmed) || draft.baseRevision !== confirmed.baseRevision)) return;
    if (target.kind === "scope" && (scopeReadFailed || !configuredScopes.has(target.scope.code)
      || target.scope.pushEnabled === target.enabled)) return;

    const settingType = target.kind === "type";
    const revision = target.kind === "type" ? target.draft.baseRevision : target.scope.revision;
    const report = (message: SaveMessage) => {
      if (settingType) setMessages((current) => ({ ...current, [target.code]: message }));
      else setScopeMessage({ code: target.code, ...message });
    };
    mutation.current = target;
    if (settingType) setSaving(target.code);
    else setScopeSaving(target.code);
    if (settingType) setMessages((current) => {
      const next = { ...current };
      delete next[target.code];
      return next;
    });
    else setScopeMessage(null);
    try {
      let outcome: PendingSave["outcome"] = "unknown";
      try {
        const { response, json } = await requestSettings(
          settingType ? "/api/admin/notification-settings" : "/api/admin/notification-settings/push-scope", signal, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(target.kind === "type" ? {
            typeCode: target.code, expectedRevision: revision, enabled: target.draft.enabled, inAppEnabled: target.draft.inAppEnabled,
            ...(typeof target.draft.pushEnabled === "boolean" ? { pushEnabled: target.draft.pushEnabled } : {}),
            rules: { groups: target.draft.groups, userIds: target.draft.userIds },
          } : { scope: target.code, expectedRevision: revision, pushEnabled: target.enabled }),
        });
        if (!active()) return;
        if (response.ok && json?.ok === true && json.changed === false && json.revision === revision
          && (target.kind === "type" || json.pushEnabled === target.enabled)) {
          await load();
          return;
        } else if (response.ok && json?.ok === true && Number.isInteger(json.revision) && json.revision > revision
          && (target.kind === "type" || json.pushEnabled === target.enabled)) {
          outcome = "accepted";
        } else if (response.status === 409 && json?.code === "VERSION_CONFLICT") {
          outcome = "conflict";
        } else if (target.kind === "scope" && response.status === 409 && json?.code === "PUSH_SCOPE_NO_CONFIGURED_TYPES") {
          report({ ok: false, key: "scopeNoConfigured" });
          await load();
          return;
        } else if (json?.code === "NOTIFICATION_SETTINGS_PRECHECK_FAILED" || json?.code === "NOT_FOUND") {
          report({ ok: false, key: "failed" });
          await load();
          return;
        } else if (response.status === 401 || response.status === 403 || json?.code === "NOTIFICATIONS_DB_PENDING"
          || (response.status === 400 && json?.code === "INVALID_INPUT")) {
          report({ ok: false, key: response.status === 401 || response.status === 403 ? "forbidden"
            : json?.code === "NOTIFICATIONS_DB_PENDING" ? settingType ? "notInstalled" : "scopePending" : "failed" });
          if (response.status === 401 || response.status === 403) setState("forbidden");
          return;
        }
      } catch {
        // A rejected fetch can occur after the server has committed.
      }
      if (!active()) return;
      pending.current = { target, outcome };
      await load();
    } finally {
      if (active()) {
        mutation.current = null;
        setSaving(null);
        setScopeSaving(null);
      }
    }
  }

  function discard(code: string) {
    if (!saved[code] || mutation.current) return;
    setDrafts((current) => ({ ...current, [code]: saved[code] }));
    setMessages((current) => {
      const next = { ...current };
      delete next[code];
      return next;
    });
  }

  if (state === "loading") return <p style={styles.status}>…</p>;
  if (state === "unavailable") return <p style={styles.notice}>{t.notInstalled}</p>;
  if (state === "forbidden") return <p style={styles.notice}>{t.forbidden}</p>;
  if (state === "error") {
    return (
      <div style={styles.errorBox} role="alert">
        <span>{t.loadFailed}</span>
        <button type="button" style={styles.secondary} onClick={() => void load()}>↻</button>
      </div>
    );
  }

  const roleLabel = (role: string) => getEmployeeRoleLabel(role, lang);
  const groupSummary = (group: Group) => {
    const labels = [...group.roles.map(roleLabel), ...group.parts.map((part) => partLabel(part))];
    return labels.length ? labels.join(" · ") : t.any;
  };
  const listSummary = (values: string[], display: (value: string) => string) =>
    values.length ? values.map(display).join(", ") : t.any;

  const scopeList = pushScopes.available ? pushScopes.scopes : [];
  const scopeOf = (code: string) => scopeList.find((scope) => scope.code === code);
  const allScope = scopeOf("ALL");
  const pushReady = (code: string) => isPushChannelReady(code, pushScopes);
  const areaOfType = (code: string): string | null => {
    // Push channel not installed yet: grouped by its business area, without a push switch.
    if (!pushReady(code)) return NOTIFICATION_TYPE_AREAS[code] ?? null;
    return pushScopes.available ? pushScopes.typeAreas.find((entry) => entry.typeCode === code)?.areaCode ?? null
      : NOTIFICATION_TYPE_AREAS[code] ?? null;
  };
  const areas = NOTIFICATION_PUSH_AREAS.map((area) => {
    const areaTypes = types.filter((type) => areaOfType(type.code) === area);
    const pushTotal = areaTypes.filter((type) => pushReady(type.code)).length;
    const configured = configuredScopes.get(area) ?? 0;
    const active = allScope?.pushEnabled && scopeOf(area)?.pushEnabled ? configured : 0;
    return { area, areaTypes, pushTotal, configured, active };
  });
  const allActive = areas.reduce((count, area) => count + area.active, 0);
  const allTotal = areas.reduce((count, area) => count + area.pushTotal, 0);
  const scopeUncertain = saveBlocked || scopeReadFailed;
  const statusUnknown = scopeUncertain || !allScope;
  const hasPausedArea = areas.some(({ area, configured }) => configured > 0 && scopeOf(area)?.pushEnabled === false);
  const activeSummary = (active: number, total: number) =>
    t.areaActive.replace("{active}", String(active)).replace("{total}", String(total));

  const pausedScopes = (areaScope?: NotificationPushScope) => {
    if (statusUnknown || !allScope) return [];
    return [allScope, areaScope].filter((scope): scope is NotificationPushScope => !!scope && !scope.pushEnabled);
  };
  const pauseText = (scopes: NotificationPushScope[]) =>
    scopes.length === 2 ? t.pushPausedByBoth : scopes[0]?.code === "ALL" ? t.pushPausedByAll : t.pushPausedByArea;
  const resumeLinks = (scopes: NotificationPushScope[]) => (
    <div style={styles.scopeDetails}>
      {scopes.map(({ code }) => (
        <a key={code} style={styles.linkButton} href={`#notification-push-switch-${code}`}>
          {code === "ALL" ? t.resumeAll : t.resumeArea}
        </a>
      ))}
    </div>
  );
  const effectivePush = (type: NotificationTypePolicy, blockers: NotificationPushScope[]) => {
    if (scopeUncertain) return t.pushUnknown;
    if (typeof type.pushEnabled !== "boolean" || !pushReady(type.code)) return t.pushPending;
    if (!type.enabled || !type.pushEnabled) return t.pushOff;
    if (statusUnknown || !pushScopes.available) return t.pushUnknown;
    const area = areaOfType(type.code);
    if (!area) return t.unmappedNote;
    if (!scopeOf(area)) return t.pushUnknown;
    if (blockers.length) return pauseText(blockers);
    return type.matchedUserIds.length ? t.pushEligible : t.pushNoRecipients;
  };

  const renderType = (type: NotificationTypePolicy) => {
        const draft = drafts[type.code];
        if (!draft) return null;
        const rules = { groups: draft.groups, userIds: draft.userIds };
        const recipients = previewRecipients(rules, type.accessRoles, staff, type.code);
        const recipientCount = recipients.length;
        const message = messages[type.code];
        const dirty = !sameSettings(draft, saved[type.code]);
        const locked = saving === type.code;
        // Its rule is not installed (or could not be read): it cannot be turned ON, only OFF.
        const activationBlocked = !isNotificationActivationReady(type.code, pushScopes);
        const open = openTypes.has(type.code);
        const peopleOpen = openPeople.has(type.code);
        const helpOpen = openHelp.has(type.code);
        const staleDraft = dirty && draft.baseRevision !== saved[type.code]?.baseRevision;
        const area = areaOfType(type.code);
        const blockers = type.enabled && type.pushEnabled && area && pushReady(type.code)
          ? pausedScopes(scopeOf(area)) : [];
        const delivery = effectivePush(type, blockers);
        const inAppDelivery = readIssue || awaitingRevision ? t.deliveryUnknown
          : !type.enabled || !type.inAppEnabled ? t.inAppOff
            : type.matchedUserIds.length ? t.inAppOn : t.inAppNoRecipients;
        // Expanded details follow ONE state: the draft the switches show, its recipient preview and the
        // confirmed (saved) upper policies. Only the SAVED upper policy pauses (pausedScopes), never an area
        // shown OFF because no type is configured yet, so a new type-level Push setting is never blocked.
        // Normal states show no note, so an unsaved draft is never presented as applied.
        const draftPush = draft.enabled && draft.pushEnabled === true;
        const draftBlockers = draftPush && area ? pausedScopes(scopeOf(area)) : [];
        const pushPaused = draftBlockers.length > 0;
        const draftPushNote = !draftPush || pushPaused ? null
          : scopeUncertain || statusUnknown || !pushScopes.available ? t.pushUnknown
            : !area ? t.unmappedNote
              : !scopeOf(area) ? t.pushUnknown
                : recipientCount ? null : t.pushNoRecipients;
        const channelNotes = readIssue || awaitingRevision ? [t.deliveryUnknown]
          : !draft.enabled ? []
            : [
              ...(draft.inAppEnabled && !recipientCount ? [t.inAppNoRecipients] : []),
              ...(draftPushNote ? [draftPushNote] : []),
            ];
        const conditions = [
          ...draft.groups.map(groupSummary),
          ...(draft.userIds.length ? [t.peopleCount.replace("{n}", String(draft.userIds.length))] : []),
        ];
        const conditionText = conditions.length ? conditions.join(" / ") : t.noConditions;
        const picked = staff.filter((member) => draft.userIds.includes(member.id));
        const query = normalize(search[type.code] ?? "");
        const listed = query ? staff.filter((member) => normalize(member.name).includes(query)) : staff;
        const setGroupValues = (index: number, key: GroupKey, values: (current: string[]) => string[]) =>
          update(type.code, (d) => ({
            ...d,
            groups: d.groups.map((g, i) => (i === index ? { ...g, [key]: values(g[key]) } : g)),
          }));
        return (
          <div key={type.code} style={styles.card} data-testid={`notification-type-${type.code}`} data-enabled={draft.enabled}>
            <div style={styles.cardHeader}>
              <button
                type="button"
                style={styles.headerButton}
                aria-expanded={open}
                data-testid="notification-details-toggle"
                onClick={() => setOpenTypes((current) => toggleKey(current, type.code))}
              >
                <span style={{ ...styles.typeIcon, ...(draft.enabled ? null : styles.typeIconOff) }} aria-hidden="true">
                  <PushWorkIcon code={type.code} />
                </span>
                <span style={styles.headerText}>
                  <span style={styles.titleRow}>
                    <span style={{ ...styles.cardTitle, ...(draft.enabled ? null : styles.cardTitleOff) }}>
                      {t.typeNames[type.code] ?? type.code}
                    </span>
                    {dirty && !locked ? <span style={styles.unsavedBadge}>{t.unsaved}</span> : null}
                  </span>
                  <span style={styles.summary} data-testid="notification-summary">
                    {conditionText}
                    <span style={styles.summaryCount}> · {t.recipientsCount.replace("{n}", String(recipientCount))}</span>
                    {!open ? <span style={styles.delivery} data-testid="notification-push-effective">{activationBlocked ? t.activationPending : `${inAppDelivery} · ${delivery}`}</span> : null}
                  </span>
                </span>
                <span style={styles.headerChevron}><ChevronIcon open={open} /></span>
              </button>
              <NotificationSwitch on={draft.enabled} aria-label={t.enabled} disabled={locked || (activationBlocked && !draft.enabled)}
                onClick={() => update(type.code, (d) => ({ ...d, enabled: !d.enabled }))} />
            </div>

            {open ? (
              // A disabled fieldset freezes every control of this card while its save is in flight.
              <fieldset disabled={locked} style={styles.body} data-testid="notification-body">
                {t.typeTriggers[type.code] ? <Section title={t.trigger}>
                  <p style={styles.help}>{t.typeTriggers[type.code]}</p>
                </Section> : null}
                <Section title={t.channels}>
                  {activationBlocked ? <p style={styles.help} data-testid="notification-activation-pending">{t.activationPending}</p> : null}
                  {/* The switches show what this type would actually do: a type that is OFF greys both
                      channels out (display only — the stored channel values are kept and come back when the
                      type is turned ON again). */}
                  <div style={styles.row}>
                    <div style={styles.checkRow}>
                      <NotificationSwitch on={draft.enabled && draft.inAppEnabled} aria-label={t.inApp} style={styles.channelSwitch}
                        disabled={!draft.enabled} data-stored={draft.inAppEnabled}
                        onClick={() => update(type.code, (d) => ({ ...d, inAppEnabled: !d.inAppEnabled }))} />
                      <span style={draft.enabled ? undefined : styles.channelOff}>{t.inApp}</span>
                    </div>
                    {typeof draft.pushEnabled === "boolean" ? (
                      <div style={styles.checkRow}>
                        <NotificationSwitch on={draft.enabled && draft.pushEnabled} aria-label={t.push} style={styles.channelSwitch}
                          disabled={!draft.enabled || type.code === DAILY_RESERVATION_NOTIFICATION_TYPE} paused={pushPaused} data-stored={draft.pushEnabled}
                          onClick={() => update(type.code, (d) => ({ ...d, pushEnabled: !d.pushEnabled }))} />
                        <span style={draft.enabled ? undefined : styles.channelOff}>{t.push}</span>
                      </div>
                    ) : activationBlocked ? null : (
                      <span style={styles.help}>{scopeReadFailed ? t.pushUnknown : t.pushPending}</span>
                    )}
                  </div>
                  {/* Only states the switches cannot show: upper pause (with its recovery links), unknown
                      results and no recipients. The normal ON/OFF is not repeated. */}
                  {channelNotes.length || pushPaused ? (
                    <div style={styles.channelNotes} data-testid="notification-push-effective">
                      {channelNotes.map((note) => <p key={note} style={styles.help}>{note}</p>)}
                      {pushPaused ? <>
                        <p style={styles.pausedNote}>{pauseText(draftBlockers)}</p>
                        <p style={styles.help}>{t.pushResumeNote}</p>
                        {resumeLinks(draftBlockers)}
                      </> : null}
                    </div>
                  ) : null}
                </Section>

                <Section
                  title={t.groups}
                  aside={
                    <button
                      type="button"
                      style={styles.helpButton}
                      aria-expanded={helpOpen}
                      onClick={() => setOpenHelp((current) => toggleKey(current, type.code))}
                    >
                      {t.conditionHelp}
                      <ChevronIcon open={helpOpen} size={12} />
                    </button>
                  }
                >
                  <p style={styles.help}>
                    {t.accessCeiling}: {type.accessRoles.map(roleLabel).join(", ")}
                  </p>
                  {helpOpen ? (
                    <div style={styles.helpBox}>
                      {t.groupHelp.map((line) => <p key={line} style={styles.helpLine}>{line}</p>)}
                    </div>
                  ) : null}
                  {draft.groups.map((group, index) => (
                    <div key={index} style={styles.group} data-testid={`rule-group-${index}`}>
                      <div style={styles.groupHeader}>
                        <span style={styles.groupTitle}>{t.group} {index + 1}</span>
                        <button
                          type="button"
                          style={styles.linkButton}
                          onClick={() => {
                            setOpenPicker(null);
                            update(type.code, (d) => ({ ...d, groups: d.groups.filter((_, i) => i !== index) }));
                          }}
                        >
                          {t.removeGroup}
                        </button>
                      </div>
                      {([
                        ["roles", t.roles, NOTIFICATION_RULE_ROLES as readonly string[], roleLabel],
                        ["parts", t.parts, NOTIFICATION_RULE_PARTS as readonly string[], (v: string) => partLabel(v)],
                      ] as const).map(([key, label, values, display]) => {
                        const pickerKey = `${type.code}:${index}:${key}`;
                        const pickerOpen = openPicker === pickerKey;
                        const all = group[key].length === 0;
                        return (
                          <div key={key} style={styles.attr} data-testid={`rule-${key}`}>
                            <button
                              type="button"
                              style={styles.attrRow}
                              aria-expanded={pickerOpen}
                              data-testid={`rule-${key}-toggle`}
                              onClick={() => setOpenPicker((current) => (current === pickerKey ? null : pickerKey))}
                            >
                              <span style={styles.attrLabel}>{label}</span>
                              <span style={{ ...styles.attrValue, ...(all ? styles.attrValueAll : null) }} data-testid={`rule-${key}-summary`}>
                                {listSummary(group[key], display)}
                              </span>
                              <ChevronIcon open={pickerOpen} size={12} />
                            </button>
                            {pickerOpen ? (
                              <div style={styles.checklist}>
                                <CheckItem
                                  label={t.selectAll}
                                  checked={all}
                                  wide
                                  onChange={() => setGroupValues(index, key, () => [])}
                                />
                                {values.map((value) => {
                                  const outside = key === "roles" && !type.accessRoles.includes(value);
                                  return <CheckItem
                                    key={value}
                                    label={outside ? `${display(value)} · ${t.noAccess}` : display(value)}
                                    checked={group[key].includes(value)}
                                    disabled={outside && !group[key].includes(value)}
                                    onChange={() => setGroupValues(index, key, (current) => toggle(current, value))}
                                  />;
                                })}
                                <p style={{ ...styles.help, gridColumn: "1 / -1" }}>{t.emptyMeansAll}</p>
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  ))}
                  <button
                    type="button"
                    style={styles.addButton}
                    disabled={draft.groups.length >= 20}
                    onClick={() => update(type.code, (d) => ({ ...d, groups: [...d.groups, { roles: [], parts: [] }] }))}
                  >
                    + {t.addGroup}
                  </button>
                </Section>

                <div style={styles.section}>
                  <button
                    type="button"
                    style={styles.subDisclosure}
                    aria-expanded={peopleOpen}
                    data-testid="notification-people-toggle"
                    onClick={() => setOpenPeople((current) => toggleKey(current, type.code))}
                  >
                    <span style={styles.sectionTitle}>{t.people}</span>
                    <span style={styles.subDisclosureRight}>
                      <span style={styles.subDisclosureNames} data-testid="notification-people-summary">
                        {picked.length
                          ? `${t.selectedCount.replace("{n}", String(draft.userIds.length))} · ${picked.map((member) => member.name).join(", ")}`
                          : t.noneSelected}
                      </span>
                      <ChevronIcon open={peopleOpen} />
                    </span>
                  </button>
                  {peopleOpen ? (
                    <div style={styles.peopleBody}>
                      <p style={styles.help}>{t.peopleHelp}</p>
                      <input
                        type="search"
                        style={styles.search}
                        placeholder={t.searchPlaceholder}
                        aria-label={t.searchPlaceholder}
                        value={search[type.code] ?? ""}
                        onChange={(event) => setSearch((current) => ({ ...current, [type.code]: event.target.value }))}
                      />
                      <div style={styles.peopleList} data-testid="notification-people-list">
                        {listed.length === 0 ? <p style={styles.emptyLine}>{t.noMatch}</p> : null}
                        {listed.map((member) => {
                          const inCeiling = member.role !== null && type.accessRoles.includes(member.role);
                          const on = draft.userIds.includes(member.id);
                          const blocked = !inCeiling && !on;
                          return (
                            <label key={member.id} style={{ ...styles.personRow, ...(on ? styles.personRowOn : null), ...(blocked ? styles.personRowBlocked : null) }}>
                              <input
                                type="checkbox"
                                style={styles.checkbox}
                                checked={on}
                                disabled={blocked}
                                onChange={() => update(type.code, (d) => ({
                                  ...d,
                                  userIds: d.userIds.includes(member.id) ? d.userIds.filter((id) => id !== member.id) : [...d.userIds, member.id],
                                }))}
                              />
                              <span style={styles.personName}><EmployeeName name={member.name} marked={member.nameMarked} /></span>
                              <span style={styles.personMeta}>
                                {inCeiling ? `${roleLabel(member.role ?? "")} · ${partLabel(member.part)}` : t.noAccess}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                </div>

                <div style={styles.preview}>
                  <div style={styles.previewTitle}>
                    {t.preview} <span style={styles.previewCount}>{recipientCount}</span>
                  </div>
                  <div style={styles.previewNames} data-testid="recipient-preview">
                    {recipients.length > 0
                      ? recipients.map((member) => member.name).join(", ")
                      : t.previewNone}
                  </div>
                </div>
              </fieldset>
            ) : null}

            {open || dirty || message ? (
              <div style={styles.footer}>
                <span style={styles.meta}>
                  {t.revision} {type.revision}
                  {type.updatedByName ? ` · ${t.lastUpdated}: ${type.updatedByName}` : ""}
                </span>
                <span style={styles.actions}>
                  {dirty ? (
                    <button type="button" style={styles.secondary} disabled={busy || saveBlocked} onClick={() => discard(type.code)}>
                      {t.discard}
                    </button>
                  ) : null}
                  <button type="button" style={styles.primary} disabled={busy || saveBlocked || !dirty || (activationBlocked && draft.enabled) || draft.baseRevision !== saved[type.code]?.baseRevision} onClick={() => void persist({ kind: "type", code: type.code, draft })}>
                    {saving === type.code ? t.saving : t.save}
                  </button>
                </span>
              </div>
            ) : null}
            {staleDraft ? <p role="alert" style={styles.message}>{t.draftConflict}</p> : null}
            {message ? (
              <p role={message.ok ? "status" : "alert"} style={{ ...styles.message, color: message.ok ? "#047857" : "#b91c1c" }}>
                {message.ok ? "✓ " : ""}{t[message.key]}
              </p>
            ) : null}
          </div>
        );
  };

  const toggleScope = (scope: NotificationPushScope) =>
    void persist({ kind: "scope", code: scope.code, scope, enabled: !scope.pushEnabled });
  const scopeDisplay = (scope: NotificationPushScope | undefined) =>
    statusUnknown || !scope ? "unknown" : String(configuredScopes.has(scope.code) && scope.pushEnabled);
  const scopeSwitch = (code: string, label: string) => {
    const scope = scopeOf(code);
    if (scopeUncertain) {
      return (
        <span role="img" aria-label={`${label} · ${t.pushUnknown}`}
          data-testid={`push-scope-switch-${code}`} style={styles.scopeUnknown}>—</span>
      );
    }
    return (
      <NotificationSwitch on={scopeDisplay(scope) === "true"} aria-label={label} aria-busy={scopeSaving === code}
        id={`notification-push-switch-${code}`}
        disabled={!scope || busy || statusUnknown || !configuredScopes.has(scope.code)} data-testid={`push-scope-switch-${code}`}
        onClick={() => { if (scope) toggleScope(scope); }} />
    );
  };
  const scopeNote = (code: string) => (scopeMessage?.code === code ? (
    <p role={scopeMessage.ok ? "status" : "alert"} style={{ ...styles.message, color: scopeMessage.ok ? "#047857" : "#b91c1c" }}>
      {scopeMessage.ok ? "✓ " : ""}{t[scopeMessage.key]}
    </p>
  ) : null);
  const unmapped = types.filter((type) => !areaOfType(type.code));
  const scopeAudit = pushScopes.available ? pushScopes.audit : [];
  const history = [
    ...audit.map((entry) => ({ key: `t${entry.id}`, at: entry.changedAt, icon: typeIcon(entry.typeCode),
      label: `${t.typeNames[entry.typeCode] ?? entry.typeCode} · ${t.revision} ${entry.revision}`, actor: entry.actorName })),
    ...scopeAudit.map((entry) => ({ key: `s${entry.id}`, at: entry.changedAt, icon: AREA_ICONS[entry.scopeCode] ?? "📣",
      label: `${entry.scopeCode === "ALL" ? t.allPushTitle : `${t.areaNames[entry.scopeCode] ?? entry.scopeCode} ${t.pushHistory}`} · ${entry.pushEnabled ? t.on : t.off} · ${t.revision} ${entry.revision}`,
      actor: entry.actorName })),
  ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  return (
    <section>
      {readIssue || awaitingRevision || scopeReadFailed ? (
        <div style={styles.errorBox} role="alert">
          <span>{readIssue ? t.saveReadFailed : awaitingRevision ? t.saveAwaitingRevision
            : pushScopes.available ? t.scopeReadRetained : t.scopeFailed}</span>
          <button type="button" style={styles.secondary} disabled={busy} onClick={() => void load()}>{t.retryRead}</button>
        </div>
      ) : null}
      <div style={styles.card} data-testid="notification-push-all" data-push={scopeDisplay(allScope)}>
        <div style={styles.cardHeader}>
          <div style={styles.headerStatic}>
            <span style={{ ...styles.typeIcon, ...(!allActive ? styles.typeIconOff : null) }} aria-hidden="true"><PushWorkIcon /></span>
            <span style={styles.headerText}>
              <span style={styles.cardTitle}>{t.allPushTitle}</span>
              <span style={styles.summary}>
                {statusUnknown ? t.pushUnknown : !configuredScopes.has("ALL") ? t.scopeNoConfigured
                  : !allScope?.pushEnabled ? t.pushPausedByAll
                    : hasPausedArea ? `${activeSummary(allActive, allTotal)} · ${t.pushPausedByArea}`
                      : activeSummary(allActive, allTotal)}
              </span>
            </span>
          </div>
          {scopeSwitch("ALL", t.allPushTitle)}
        </div>
        {!pushScopes.available && !scopeReadFailed ? (
          <p style={styles.scopeNotice} data-testid="push-scope-unavailable">
            {pushScopes.reason === "failed" ? t.scopeFailed : t.scopePending}
          </p>
        ) : null}
        {scopeNote("ALL")}
      </div>

      {types.length === 0 ? <p style={styles.status}>{t.noTypes}</p> : null}
      {areas.map(({ area, areaTypes, pushTotal, configured, active }) => {
        const empty = areaTypes.length === 0;
        const noPush = !empty && pushTotal === 0;
        const scope = scopeOf(area);
        const open = openAreas.has(area);
        const label = `${t.areaNames[area] ?? area} ${t.areaPush}`;
        const blockers = configured > 0 && scope ? pausedScopes(scope) : [];
        return (
          <div key={area} style={styles.card} data-testid={`notification-area-${area}`} data-push={scopeDisplay(scope)}>
            <div style={styles.cardHeader}>
              <button
                type="button"
                style={styles.headerButton}
                aria-expanded={open}
                disabled={empty}
                data-testid="notification-area-toggle"
                onClick={() => setOpenAreas((current) => toggleKey(current, area))}
              >
                <span style={{ ...styles.typeIcon, ...(areaTypes.length === 0 ? styles.typeIconOff : null) }} aria-hidden="true">{AREA_ICONS[area]}</span>
                <span style={styles.headerText}>
                  <span style={{ ...styles.cardTitle, ...(areaTypes.length === 0 ? styles.cardTitleOff : null) }}>{t.areaNames[area] ?? area}</span>
                  <span style={styles.summary} data-testid="notification-area-summary">
                    {empty ? t.areaEmpty : noPush ? scopeReadFailed ? t.pushUnknown : t.pushPending : statusUnknown || !scope ? t.pushUnknown
                      : !configured ? t.scopeNoConfigured : blockers.length ? pauseText(blockers) : activeSummary(active, pushTotal)}
                  </span>
                </span>
                {!empty ? <span style={styles.headerChevron}><ChevronIcon open={open} /></span> : null}
              </button>
              {!noPush ? scopeSwitch(area, label) : null}
            </div>
            {scopeNote(area)}
            {open && blockers.some(({ code }) => code === "ALL")
              ? resumeLinks(blockers.filter(({ code }) => code === "ALL")) : null}
            {open && !empty ? (
              <div style={styles.areaBody} data-testid="notification-area-body">
                {areaTypes.map(renderType)}
              </div>
            ) : null}
          </div>
        );
      })}
      {unmapped.length > 0 ? (
        <div style={styles.card} data-testid="notification-area-unmapped">
          <div style={styles.headerStatic}>
            <span style={styles.typeIcon} aria-hidden="true">🔔</span>
            <span style={styles.headerText}>
              <span style={styles.cardTitle}>{t.unmappedTitle}</span>
              {pushScopes.available ? <span style={styles.summary}>{t.unmappedNote}</span> : null}
            </span>
          </div>
          <div style={styles.areaBody}>{unmapped.map(renderType)}</div>
        </div>
      ) : null}

      {history.length > 0 ? (
        <div style={styles.card}>
          <button
            type="button"
            style={styles.historyToggle}
            aria-expanded={historyOpen}
            data-testid="notification-history-toggle"
            onClick={() => setHistoryOpen((value) => !value)}
          >
            <span style={styles.historyTitle}><span aria-hidden="true">🗂️</span> {t.history}</span>
            <span style={styles.subDisclosureRight}>
              <span style={styles.countPill}>{history.length}</span>
              <ChevronIcon open={historyOpen} />
            </span>
          </button>
          {historyOpen ? (
            <ul style={styles.audit} data-testid="notification-history-list">
              {history.map((entry) => (
                <li key={entry.key} style={styles.auditRow}>
                  <span style={styles.auditMain}>
                    <span aria-hidden="true">{entry.icon}</span>
                    {entry.label}
                  </span>
                  <span style={styles.meta}>
                    {entry.actor ?? "-"} · {new Date(entry.at).toLocaleString(lang === "vi" ? "vi-VN" : "ko-KR", { timeZone: "Asia/Ho_Chi_Minh" })}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function Section(props: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <div style={styles.section}>
      <div style={styles.sectionHead}>
        <span style={styles.sectionTitle}>{props.title}</span>
        {props.aside}
      </div>
      {props.children}
    </div>
  );
}

function CheckItem(props: { label: string; checked: boolean; wide?: boolean; disabled?: boolean; onChange: () => void }) {
  return (
    <label style={{ ...styles.checkItem, ...(props.checked ? styles.checkItemOn : null), ...(props.wide ? styles.checkItemWide : null), ...(props.disabled ? styles.personRowBlocked : null) }}>
      <input type="checkbox" style={styles.checkbox} checked={props.checked} disabled={props.disabled} onChange={props.onChange} />
      <span style={styles.checkItemText}>{props.label}</span>
    </label>
  );
}

const styles = {
  status: { padding: "24px 0", textAlign: "center", color: "#6b7280", fontSize: 14 },
  notice: { padding: 12, borderRadius: 12, background: "#f9fafb", border: "1px solid #e5e7eb", color: "#374151", fontSize: 13 },
  errorBox: {
    display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, padding: 12, borderRadius: 12,
    background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: 13, fontWeight: 700,
  },
  card: {
    background: "#fff", border: "1px solid #e5e7eb", borderRadius: 12, boxShadow: "0 1px 2px rgba(15,23,42,0.04)",
    padding: "10px 12px", marginBottom: 10, minWidth: 0,
  },
  scopeDetails: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 12px", marginTop: 8 },
  scopeUnknown: { flexShrink: 0, width: 40, marginLeft: 9, textAlign: "center", fontWeight: 700, color: "#6b7280" },
  cardHeader: { display: "flex", alignItems: "center", gap: 8, minWidth: 0 },
  headerButton: {
    flex: 1, minWidth: 0, display: "grid", gridTemplateColumns: "32px minmax(0, 1fr) 14px", alignItems: "center", gap: 10,
    padding: "2px 0", border: 0, background: "transparent", textAlign: "left", color: "#111827", cursor: "pointer",
  },
  typeIcon: {
    width: 32, height: 32, display: "flex", alignItems: "center", justifyContent: "center", borderRadius: 9,
    borderWidth: 1, borderStyle: "solid", borderColor: "#e5e7eb", background: "#fff", fontSize: 16, lineHeight: 1,
  },
  typeIconOff: { filter: "grayscale(1)", opacity: 0.55 },
  headerText: { display: "grid", gap: 2, minWidth: 0 },
  headerChevron: { display: "flex", justifyContent: "center", color: "#6b7280" },
  titleRow: { display: "flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" },
  cardTitle: { fontSize: 14.5, fontWeight: 800, color: "#111827", lineHeight: 1.3 },
  cardTitleOff: { color: "#6b7280" },
  summary: { fontSize: 12, color: "#4b5563", lineHeight: 1.4, wordBreak: "break-word" },
  summaryCount: { color: "#9ca3af", whiteSpace: "nowrap" },
  delivery: { display: "block", color: "#4b5563" },
  unsavedBadge: {
    padding: "1px 7px", borderRadius: 999, background: "#fffbeb", color: "#b45309",
    borderWidth: 1, borderStyle: "solid", borderColor: "#fde68a", fontSize: 11, fontWeight: 800, whiteSpace: "nowrap",
  },
  headerStatic: {
    flex: 1, minWidth: 0, display: "grid", gridTemplateColumns: "32px minmax(0, 1fr)", alignItems: "center", gap: 10, padding: "2px 0",
  },
  areaBody: { display: "grid", gap: 0, margin: "10px 0 0", paddingTop: 10, borderTop: "1px solid #f1f2f4", minWidth: 0 },
  scopeNotice: {
    margin: "8px 0 0", padding: "8px 10px", borderRadius: 8, background: "#f9fafb", border: "1px solid #e5e7eb",
    color: "#4b5563", fontSize: 12, lineHeight: 1.45,
  },
  body: {
    margin: "10px 0 0", padding: 0, borderWidth: "1px 0 0", borderStyle: "solid", borderColor: "#f1f2f4", minWidth: 0, display: "grid", gap: 0,
  },
  section: { display: "grid", gap: 6, padding: "9px 0", borderBottom: "1px solid #f1f2f4", minWidth: 0 },
  sectionHead: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 },
  sectionTitle: { fontSize: 12.5, fontWeight: 800, color: "#111827" },
  row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 12px" },
  channelSwitch: { border: 0, padding: 0 },
  channelOff: { color: "#9ca3af" },
  channelNotes: { display: "grid", gap: 4 },
  pausedNote: { fontSize: 11.5, color: "#b45309", fontWeight: 700, lineHeight: 1.45, margin: 0 },
  checkRow: { display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13, fontWeight: 700, color: "#111827" },
  checkbox: { width: 16, height: 16, margin: 0, flexShrink: 0, accentColor: "#111827" },
  helpButton: { display: "inline-flex", alignItems: "center", gap: 3, border: 0, background: "transparent", padding: "2px 0", color: "#6b7280", fontSize: 11.5, fontWeight: 700, cursor: "pointer" },
  help: { fontSize: 11.5, color: "#6b7280", lineHeight: 1.45, margin: 0 },
  helpBox: { background: "#f9fafb", borderRadius: 8, padding: "8px 10px", display: "grid", gap: 4 },
  helpLine: { fontSize: 11.5, color: "#4b5563", lineHeight: 1.45, margin: 0 },
  group: {
    borderWidth: 1, borderStyle: "solid", borderColor: "#e5e7eb", borderRadius: 10, padding: "6px 10px 4px", display: "grid", minWidth: 0,
  },
  groupHeader: { display: "flex", justifyContent: "space-between", alignItems: "center", minHeight: 24 },
  groupTitle: { fontSize: 12, fontWeight: 800, color: "#374151" },
  linkButton: { border: 0, background: "transparent", color: "#9ca3af", fontSize: 11.5, fontWeight: 700, cursor: "pointer", padding: "2px 0" },
  attr: { borderTop: "1px solid #f1f2f4", minWidth: 0 },
  attrRow: {
    display: "grid", gridTemplateColumns: "auto minmax(0, 1fr) 12px", alignItems: "center", gap: 8, width: "100%",
    minHeight: 36, padding: "6px 0", border: 0, background: "transparent", color: "#6b7280", textAlign: "left", cursor: "pointer",
  },
  attrLabel: { fontSize: 11.5, fontWeight: 700, color: "#6b7280", whiteSpace: "nowrap" },
  attrValue: { fontSize: 12.5, fontWeight: 800, color: "#111827", textAlign: "right", lineHeight: 1.35, overflowWrap: "anywhere" },
  attrValueAll: { color: "#6b7280", fontWeight: 700 },
  checklist: {
    display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 6, padding: "2px 0 8px", minWidth: 0,
  },
  checkItem: {
    display: "flex", alignItems: "center", gap: 7, minWidth: 0, minHeight: 34, padding: "6px 8px", borderRadius: 8,
    borderWidth: 1, borderStyle: "solid", borderColor: "#e5e7eb", background: "#fff", color: "#374151",
    fontSize: 12.5, fontWeight: 700, lineHeight: 1.25, cursor: "pointer",
  },
  checkItemOn: { borderColor: "#111827", background: "#f9fafb", color: "#111827" },
  checkItemWide: { gridColumn: "1 / -1" },
  checkItemText: { minWidth: 0, overflowWrap: "anywhere" },
  addButton: {
    justifySelf: "start", border: 0, background: "transparent", padding: "2px 0", color: "#374151",
    fontSize: 12.5, fontWeight: 700, cursor: "pointer",
  },
  subDisclosure: {
    display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, width: "100%", minWidth: 0,
    padding: 0, border: 0, background: "transparent", cursor: "pointer", textAlign: "left",
  },
  subDisclosureRight: { display: "flex", alignItems: "center", gap: 6, minWidth: 0 },
  subDisclosureNames: { fontSize: 12, color: "#4b5563", textAlign: "right", wordBreak: "break-word" },
  peopleBody: { display: "grid", gap: 6, minWidth: 0 },
  search: {
    width: "100%", minWidth: 0, height: 34, padding: "6px 10px", borderRadius: 8, borderWidth: 1, borderStyle: "solid",
    borderColor: "#d1d5db", fontSize: 13, color: "#111827", background: "#fff", boxSizing: "border-box",
  },
  peopleList: {
    display: "grid", maxHeight: 280, overflowY: "auto", borderWidth: 1, borderStyle: "solid", borderColor: "#e5e7eb",
    borderRadius: 10, minWidth: 0,
  },
  personRow: {
    display: "grid", gridTemplateColumns: "16px minmax(0, 1fr) auto", alignItems: "center", gap: 8, minHeight: 38,
    padding: "6px 10px", borderBottom: "1px solid #f1f2f4", fontSize: 13, color: "#374151", cursor: "pointer",
  },
  personRowOn: { background: "#f9fafb", color: "#111827" },
  personRowBlocked: { opacity: 0.45, cursor: "not-allowed" },
  personName: { minWidth: 0, fontWeight: 700, overflowWrap: "anywhere" },
  personMeta: { fontSize: 11.5, color: "#6b7280", textAlign: "right", maxWidth: 150, overflowWrap: "anywhere" },
  emptyLine: { margin: 0, padding: "10px", fontSize: 12, color: "#6b7280", textAlign: "center" },
  preview: { display: "grid", gap: 4, padding: "9px 0 0" },
  previewTitle: { display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 800, color: "#111827" },
  previewCount: {
    minWidth: 20, padding: "0 6px", borderRadius: 999, background: "#111827", color: "#fff", fontSize: 11, fontWeight: 800,
    lineHeight: "18px", textAlign: "center",
  },
  previewNames: { fontSize: 12.5, color: "#374151", lineHeight: 1.45, wordBreak: "break-word" },
  footer: {
    display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8,
    marginTop: 10, paddingTop: 8, borderTop: "1px solid #f1f2f4",
  },
  actions: { display: "flex", gap: 6, marginLeft: "auto" },
  meta: { fontSize: 11.5, color: "#6b7280" },
  message: { fontSize: 12.5, fontWeight: 700, margin: "6px 0 0" },
  primary: { border: 0, borderRadius: 9, padding: "8px 16px", background: "#111827", color: "#fff", fontSize: 13, fontWeight: 800, cursor: "pointer" },
  secondary: {
    border: "1px solid #d1d5db", borderRadius: 9, padding: "7px 12px", background: "#fff", color: "#111827",
    fontSize: 12.5, fontWeight: 700, cursor: "pointer", justifySelf: "start",
  },
  historyToggle: {
    display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, width: "100%",
    padding: "2px 0", border: 0, background: "transparent", cursor: "pointer", textAlign: "left",
  },
  historyTitle: { fontSize: 14.5, fontWeight: 800, color: "#111827" },
  countPill: { padding: "0 7px", borderRadius: 999, background: "#f3f4f6", color: "#6b7280", fontSize: 11.5, fontWeight: 800, lineHeight: "18px" },
  audit: { listStyle: "none", margin: "8px 0 0", padding: 0, display: "grid", gap: 6 },
  auditRow: { display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: 4, fontSize: 12.5, color: "#374151", borderTop: "1px solid #f1f2f4", paddingTop: 6 },
  auditMain: { display: "inline-flex", gap: 6, alignItems: "center", fontWeight: 700 },
} satisfies Record<string, CSSProperties>;
