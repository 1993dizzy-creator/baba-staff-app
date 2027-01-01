"use client";

import { useEffect, useRef, useState } from "react";
import { fetchInventoryApi } from "@/lib/inventory/client-auth";
import { normalizeVietnameseText } from "@/lib/inventory/normalize";
import type { CostMenu } from "@/lib/pos/menu-cost";
import {
  isMenuDisplaySaveResult, menuDisplayIdentityMatches, previewMenuDisplay, resolveMenuDisplay,
  type MenuDisplay, type MenuDisplaySaveResult, type MenuDisplaySnapshot,
} from "@/lib/pos/menu-display-classification";
import { classifyMenu, MENU_CATEGORIES, MENU_PARTS, menuTitle, UNCLASSIFIED, type MenuPart } from "@/lib/pos/menu-part";
import { menuCostText } from "@/lib/text/menu-cost";
import { displayClassificationText, menuDisplayCategoryName, menuDisplayName } from "@/lib/text/menu-display-classification";
import styles from "./MenuCost.module.css";

type Props = {
  menus: CostMenu[];
  snapshots: MenuDisplaySnapshot[];
  initialPart: MenuPart;
  lang: "ko" | "vi";
  dataCurrent: boolean;
  onClose: () => void;
  onReload: () => Promise<boolean>;
  onUnconfirmed: () => void;
  onSaved: (result: MenuDisplaySaveResult, destination: MenuDisplay | null) => void;
};
type Preview = { mode: "move" | "restore"; items: MenuDisplaySnapshot[] };
type RequestAttempt = { requestId: string; confirmed: true; destination: MenuDisplay | null; items: MenuDisplaySnapshot[] };
type Failure = "conflict" | "uncertainty" | "unavailable" | "rejected";

function Code({ code }: { code: string | null }) {
  return <span className={styles.menuCode} data-category-color={classifyMenu(code).category}
    data-code-length={code && code.length > 5 ? "long" : code && code.length > 3 ? "medium" : undefined}><span>{code || "–"}</span></span>;
}

export default function MenuDisplayManager({ menus, snapshots, initialPart, lang, dataCurrent, onClose, onReload, onUnconfirmed, onSaved }: Props) {
  const t = displayClassificationText[lang], common = menuCostText[lang];
  const [part, setPart] = useState<MenuPart | "all">(initialPart);
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(() => new Set<number>());
  const [preview, setPreview] = useState<Preview | null>(null);
  const [targetPart, setTargetPart] = useState<MenuPart | null>(null);
  const [targetCategory, setTargetCategory] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [saved, setSaved] = useState<{ result: MenuDisplaySaveResult; destination: MenuDisplay | null } | null>(null);
  const [refreshed, setRefreshed] = useState(false);
  const request = useRef<RequestAttempt | null>(null);
  const busyRef = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const selectAll = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const byId = new Map(snapshots.map((row) => [row.productId, row]));
  const menuById = new Map(menus.map((menu) => [menu.id, menu]));
  const rows = menus.map((menu) => {
    const candidate = byId.get(menu.id);
    const state = candidate && menuDisplayIdentityMatches(menu, candidate) ? candidate : undefined;
    const display = resolveMenuDisplay(menu, state);
    const original = classifyMenu(menu.code);
    const text = normalizeVietnameseText([menu.code, menu.name, menu.nameVi, menu.category, menuTitle(menu, "ko"), menuTitle(menu, "vi"),
      menuDisplayName(display, "ko"), menuDisplayName(display, "vi"),
      menuDisplayName(original, "ko"), menuDisplayName(original, "vi")].filter(Boolean).join(" "));
    return { menu, state, display, text };
  }).toSorted((a, b) => (a.menu.code ?? "").localeCompare(b.menu.code ?? "", "en", { numeric: true }) || a.menu.id - b.menu.id);
  const inPart = rows.filter(({ display }) => part === "all" || display.part === part);
  const keyword = normalizeVietnameseText(query);
  const visible = inPart.filter(({ display, text }) => (category === "all" || display.category === category) && text.includes(keyword));
  const visibleEditable = visible.filter(({ state }) => state?.editable);
  const visibleSelected = visible.filter(({ menu }) => selected.has(menu.id)).length;
  const allChecked = visibleEditable.length > 0 && visibleEditable.every(({ menu }) => selected.has(menu.id));
  const mixed = !allChecked && visibleEditable.some(({ menu }) => selected.has(menu.id));
  const selectable = rows.filter(({ menu, state }) => selected.has(menu.id) && state?.editable)
    .flatMap(({ state }) => state ? [state] : []);
  const canPreview = dataCurrent && selectable.length > 0 && selectable.length === selected.size;
  const categories = part === "all" ? MENU_PARTS.flatMap((value) => MENU_CATEGORIES[value]) : MENU_CATEGORIES[part];
  const availableCategories = new Set(inPart.map(({ display }) => display.category));
  const shownCategories = [...categories, UNCLASSIFIED].filter((value) => availableCategories.has(value) || value === category);
  const destination = targetPart && targetCategory ? { part: targetPart, category: targetCategory } : null;
  const canCompare = !!preview && (preview.mode === "restore" || destination !== null);
  const comparisons = canCompare ? preview.items.map((state) => ({ state, ...previewMenuDisplay(state, preview.mode === "restore" ? null : destination) })) : [];
  const changed = comparisons.filter((row) => row.changed).length;
  const restored = comparisons.filter((row) => row.restored).length;
  const locked = busy || failure !== null || !dataCurrent;
  const canSave = canCompare && !busy && dataCurrent && (!failure || failure === "uncertainty");

  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => { if (selectAll.current) selectAll.current.indeterminate = mixed; }, [mixed, preview]);
  useEffect(() => {
    if (!selected.size) return;
    const protect = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [selected.size]);

  function close() {
    if (busyRef.current || (selected.size > 0 && !window.confirm(t.discard))) return;
    if (failure === "uncertainty" || failure === "conflict") onUnconfirmed();
    onClose();
  }
  function start(mode: Preview["mode"]) {
    if (!canPreview || locked) return;
    if (!refreshed) { setTargetPart(null); setTargetCategory(""); }
    setPreview({ mode, items: selectable });
    setSaved(null); setRefreshed(false);
    request.current = null;
    requestAnimationFrame(() => { body.current?.scrollTo(0, 0); previewHeading.current?.focus(); });
  }
  function back() {
    if (busyRef.current || failure === "uncertainty" || failure === "conflict") return;
    setPreview(null); setFailure(null); request.current = null;
    requestAnimationFrame(() => { body.current?.scrollTo(0, 0); searchRef.current?.focus(); });
  }
  function selectVisible() {
    const next = new Set(selected);
    for (const { menu } of visibleEditable) {
      if (allChecked) next.delete(menu.id); else next.add(menu.id);
    }
    setSelected(next);
  }
  async function reload() {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true);
    try {
      if (await onReload()) {
        setPreview(null); setFailure(null); setRefreshed(true); request.current = null;
      }
    } finally { busyRef.current = false; setBusy(false); }
  }
  async function save() {
    if (!preview || !canSave || busyRef.current) return;
    const attempt = request.current ?? {
      requestId: crypto.randomUUID(), confirmed: true, items: preview.items,
      destination: preview.mode === "restore" ? null : destination,
    };
    request.current = attempt;
    busyRef.current = true; setBusy(true);
    try {
      const response = await fetchInventoryApi("/api/admin/pos/menu-display-classification", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(attempt),
        signal: AbortSignal.timeout(8000),
      });
      const answer = await response.json().catch(() => null);
      if (!response.ok) {
        setFailure(response.status === 409 ? "conflict" : response.status === 503 ? "unavailable"
          : response.status >= 500 ? "uncertainty" : "rejected");
        return;
      }
      const ids = new Set(attempt.items.map(({ productId }) => productId));
      if (answer?.ok !== true || !isMenuDisplaySaveResult(answer) || answer.rows.length !== ids.size
        || [...answer.rows, ...(answer.latest ?? [])].some(({ productId }) => !ids.has(productId))) {
        setFailure("uncertainty");
        return;
      }
      onSaved(answer, attempt.destination);
      setSaved({ result: answer, destination: attempt.destination }); setPreview(null); setFailure(null);
      if (attempt.destination && !answer.latest) { setPart(attempt.destination.part); setCategory(attempt.destination.category); }
      request.current = null;
      requestAnimationFrame(() => body.current?.scrollTo(0, 0));
    } catch { setFailure("uncertainty"); }
    finally { busyRef.current = false; setBusy(false); }
  }

  return (
    <dialog className={`${styles.dialog} ${styles.displayDialog}`} ref={dialog} aria-label={preview ? (preview.mode === "move" ? t.move : t.restore) : t.title}
      data-display-manager onCancel={(event) => { event.preventDefault(); close(); }}>
      <header className={styles.dialogHeader}>
        <div className={styles.displayHeading}>
          {preview ? <button className={styles.closeButton} type="button" aria-label={t.back} disabled={busy || failure === "uncertainty" || failure === "conflict"} onClick={back}>←</button> : null}
          <h2>{preview ? (preview.mode === "move" ? t.move : t.restore) : t.title}</h2>
        </div>
        <button className={styles.closeButton} type="button" aria-label={t.close} onClick={close} disabled={busy}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>
        </button>
      </header>
      <div className={`${styles.dialogBody} ${styles.displayBody}`} ref={body}>
        {!preview ? <>
          <p className={styles.hint}>{t.scope}</p>
          <div className={styles.search}>
            <svg className={styles.searchIcon} width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m15.5 15.5 5 5" /></svg>
            <input type="search" ref={searchRef} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t.search} aria-label={t.search} />
          </div>
          <div className={`${styles.menuParts} ${styles.displayParts}`} role="group" aria-label={common.part}>
            {(["all", ...MENU_PARTS] as const).map((value) => <button type="button" key={value} aria-pressed={part === value}
              data-display-part={value} onClick={() => { setPart(value); setCategory("all"); }}>
              {value === "all" ? common.all : common.parts[value]}
            </button>)}
          </div>
          <div className={styles.categories} role="group" aria-label={common.category}>
            {["all", ...shownCategories].map((value) => <button type="button" key={value} aria-pressed={category === value} data-display-category={value}
              onClick={() => setCategory(value)}>{value === "all" ? common.all : menuDisplayCategoryName(value, lang)}
              <b>{value === "all" ? inPart.length : inPart.filter(({ display }) => display.category === value).length}</b>
            </button>)}
          </div>
          <label className={styles.displaySelectAll}>{t.visible(visible.length)} · {t.selectVisible}
            <input ref={selectAll} type="checkbox" aria-label={t.selectVisible} checked={allChecked} onChange={selectVisible} disabled={!visibleEditable.length || locked} />
          </label>
          {visible.length ? <ul className={`${styles.list} ${styles.displayList}`}>
            {visible.map(({ menu, display, state }) => <li key={menu.id}>
              <label className={styles.displayRow} data-display-menu={menu.id} data-selected={selected.has(menu.id)}>
                <input type="checkbox" checked={selected.has(menu.id)} disabled={!state?.editable || locked}
                  onChange={(event) => {
                    const next = new Set(selected);
                    if (event.target.checked) next.add(menu.id); else next.delete(menu.id);
                    setSelected(next);
                  }} />
                <Code code={menu.code} />
                <span><strong>{menuTitle(menu, lang)}</strong><small>{menuDisplayName(display, lang)} · {t[state?.status ?? "review"]}</small>
                  {state?.status === "custom" ? <small>{t.original} · {menuDisplayName(state.defaultDisplay, lang)}</small> : null}
                </span>
              </label>
            </li>)}
          </ul> : <p className={styles.empty}>{t.empty}</p>}
          <div className={styles.displaySelection} aria-live="polite">
            <div><strong>{t.selected(selected.size)}</strong>{selected.size > visibleSelected ? <small>{t.hidden(selected.size - visibleSelected)}</small> : null}</div>
            <button type="button" className={styles.link} disabled={!selected.size || busy} onClick={() => setSelected(new Set())}>{t.clear}</button>
          </div>
          {selected.size !== selectable.length ? <p className={styles.hint}>{t.missing}</p> : null}
        </> : <>
          <h3 ref={previewHeading} tabIndex={-1}>{t.targets(preview.items.length)}</h3>
          <ul className={`${styles.list} ${styles.displayList}`}>
            {preview.items.map((state) => { const menu = menuById.get(state.productId); return <li key={state.productId} className={styles.displayTarget}>
              <Code code={state.code} /><span><strong>{menu ? menuTitle(menu, lang) : `#${state.productId}`}</strong><small>{menuDisplayName(state.display, lang)}</small></span>
            </li>; })}
          </ul>
          {preview.mode === "move" ? <>
            <h3>{t.targetPart}</h3>
            <div className={`${styles.menuParts} ${styles.displayParts} ${styles.displayTargetParts}`} role="group" aria-label={t.targetPart}>
              {MENU_PARTS.map((value) => <button type="button" key={value} disabled={locked} data-target-part={value}
                aria-pressed={targetPart === value} onClick={() => { if (targetPart !== value) setTargetCategory(""); setTargetPart(value); }}>{common.parts[value]}</button>)}
            </div>
            <label className={`${styles.field} ${styles.displayDestination}`}>{t.targetCategory}
              <select value={targetCategory} disabled={!targetPart || locked} onChange={(event) => setTargetCategory(event.target.value)}>
                <option value="">{t.chooseCategory}</option>
                {(targetPart ? MENU_CATEGORIES[targetPart] : []).map((value) => <option key={value} value={value}>{menuDisplayCategoryName(value, lang)}</option>)}
              </select>
            </label>
          </> : null}
          <h3>{t.comparison}</h3>
          {canCompare ? <>
            <p className={styles.hint} data-display-comparison>{t.changed(changed)} · {t.unchanged(comparisons.length - changed)} · {t.restored(restored)}</p>
            <ul className={`${styles.list} ${styles.displayList}`}>{comparisons.map(({ state, after }) => (
              <li key={state.productId} className={styles.displayComparison}>
                {comparisons.length > 1 ? <strong>{state.code ?? `#${state.productId}`}</strong> : null}
                <div><small>{t.before}</small><strong>{menuDisplayName(state.display, lang)}</strong></div>
                <div><small>{t.after}</small><strong>{menuDisplayName(after, lang)}</strong></div>
              </li>
            ))}</ul>
          </> : <p className={styles.hint}>{t.chooseCategory}</p>}
          <p className={styles.displayNotice}>{t.scope}</p>
        </>}
      </div>
      <footer className={`${styles.dialogFooter} ${styles.displayFooter}`}>
        {failure || !dataCurrent ? <div role="alert" className={styles.displayMessage}>{t[failure ?? "unavailable"]}
          <button type="button" className={styles.link} onClick={() => void reload()} disabled={busy}>{t.refresh}</button>
        </div> : null}
        <div className={styles.displayActions}>
          {preview ? <>
            <button type="button" className={styles.secondary} onClick={back} disabled={busy || failure === "uncertainty" || failure === "conflict"}>{t.cancel}</button>
            <button type="button" className={styles.primary} disabled={!canSave} onClick={() => void save()}>
              {busy ? t.saving : failure === "uncertainty" ? t.retry : preview.mode === "restore" ? t.saveRestore(changed) : t.save(changed)}
            </button>
          </> : <>
            <button type="button" className={styles.secondary} disabled={!canPreview || locked} onClick={() => start("restore")}>{t.restore}</button>
            <button type="button" className={styles.primary} disabled={!canPreview || locked} onClick={() => start("move")}>{t.moveSelected(selected.size)}</button>
          </>}
        </div>
        <p className={styles.hint} role="status">{saved ? <>
          {saved.result.latest ? t.historyChanged : t.saved} {t.changed(saved.result.changed)} · {t.unchanged(saved.result.unchanged)} · {t.restored(saved.result.restored)}
          {saved.destination && !saved.result.latest ? <> · {t.savedLocation} {menuDisplayName(saved.destination, lang)}</> : null}
        </> : refreshed ? t.refreshed : preview ? t.confirmStage : t.idle}</p>
      </footer>
    </dialog>
  );
}
