"use client";

import { useEffect, useId, useRef, useState } from "react";
import { won } from "@/components/pos/MenuCostParts";
import { PART_META } from "@/lib/common/parts";
import { normalizeVietnameseText } from "@/lib/inventory/normalize";
import { INVENTORY_PART_VALUES } from "@/lib/inventory/parts";
import { ingredientCategories, ingredientCategoryKey, ingredientCategoryLabel } from "@/lib/pos/ingredient-categories";
import { connectionInventory, ConnectionWriteError, sendConnection, type ConnectionEdit, type ConnectionRequest } from "@/lib/pos/connection-request";
import { ambiguousConnectionQuantity, connectionQuantity, connectionUnits, directConnectionQuantity, displayConnectionQuantity, formatDirectConnectionQuantity, isKegItem, kegNameVolume, plainConnectionQuantity, previewConnection, type menuConnection } from "@/lib/pos/menu-connection";
import { type CostInventoryItem, type CostMenu, type MenuCosts } from "@/lib/pos/menu-cost";
import { classifyMenu, menuTitle } from "@/lib/pos/menu-part";
import { menuConnectionText, menuCostText, menuDeductionText } from "@/lib/text/menu-cost";
import styles from "./MenuCost.module.css";

type Props = {
  menu: CostMenu;
  connection: NonNullable<ReturnType<typeof menuConnection>>;
  costs: MenuCosts;
  lang: "ko" | "vi";
  dataCurrent: boolean;
  writesEnabled: boolean;
  onReload: () => Promise<boolean>;
  onClose: () => void;
  onRecipe: () => void;
  onAdvanced: () => void;
};

const number = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 20 });
const amount = (value: number | null | undefined, unit?: string | null) =>
  value == null || !Number.isFinite(value) ? "—" : [number(value), unit].filter(Boolean).join(" ");

export default function MenuConnectionEditor({ menu, connection, costs, lang, dataCurrent, writesEnabled, onReload, onClose, onRecipe, onAdvanced }: Props) {
  const t = menuCostText[lang], d = menuDeductionText[lang], c = menuConnectionText[lang];
  const dialogRef = useRef<HTMLDialogElement>(null);
  const heading = useId(), warning = useId(), pickerId = useId();
  const [draft, setDraft] = useState<{ itemId: number | null; quantity: string; unit: string; basis: string } | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [editingQuantity, setEditingQuantity] = useState(false);
  const [ambiguousPaste, setAmbiguousPaste] = useState(false);
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState("");
  const [part, setPart] = useState("");
  const [category, setCategory] = useState("all");
  const pending = useRef<ConnectionRequest | null>(null);
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<"saved" | "unchanged" | "stale" | "retry" | "unavailable" | "rejected" | null>(null);
  const keg = connection.kind === "keg";
  const name = menuTitle(menu, lang);
  const itemName = (item: CostInventoryItem) => (lang === "vi" ? item.nameVi || item.name : item.name || item.nameVi) || `#${item.id}`;
  const current = connection.inventoryItemId != null ? costs.itemById.get(connection.inventoryItemId) : undefined;
  const stored = {
    itemId: current?.id ?? null,
    quantity: connection.sourceQuantity == null ? "" : plainConnectionQuantity(connection.sourceQuantity),
    unit: connection.sourceUnit ?? current?.unit ?? "",
  };
  const initial = connection.status === "review" ? { ...stored, quantity: "" } : stored;
  const selectedId = draft ? draft.itemId : initial.itemId;
  const item = selectedId === null ? undefined : costs.itemById.get(selectedId);
  const inventoryBasis = (stock: CostInventoryItem) =>
    connectionInventory(stock.id, stock.unit, stock.isActive, stock.contentQuantity, stock.contentUnit);
  const draftBasis = (stock?: CostInventoryItem) => JSON.stringify([current && inventoryBasis(current), stock && inventoryBasis(stock)]);
  const needsEntry = draft !== null && draft.basis !== draftBasis(item);
  const values = draft ? { ...draft, quantity: needsEntry ? "" : draft.quantity } : initial;
  const units = item ? connectionUnits(item, connection.kind) : [];
  const quantity = connectionQuantity(values.quantity);
  const status = dataCurrent ? connection.status : "unknown";
  const changed = Boolean(draft && (draft.itemId !== initial.itemId || draft.quantity !== initial.quantity || draft.unit !== initial.unit));
  const unitAllowed = units.some((unit) => unit.trim().toLowerCase() === values.unit.trim().toLowerCase());
  const preview = item && unitAllowed && quantity !== null && dataCurrent && (status !== "review" || changed)
    ? previewConnection(item, quantity, values.unit, costs.itemById) : null;
  const storedManaged = keg ? connection.sourceQuantity : connection.managedQuantity;
  const displayedManaged = keg ? quantity : item && quantity !== null
    ? directConnectionQuantity(quantity, values.unit, item.unit, item.contentQuantity, item.contentUnit) : null;
  const validQuantity = displayedManaged != null && preview != null;
  const discrepancy = keg ? kegNameVolume(menu) : null;
  const keyword = normalizeVietnameseText(query.trim());
  const selectable = picking ? Array.from(costs.itemById.values()).filter((candidate) => candidate.isActive &&
    (keg ? isKegItem(candidate) : Boolean(candidate.unit.trim()))) : [];
  const categories = ingredientCategories(selectable, part, lang);
  const choices = selectable.filter((candidate) => (!part || candidate.part === part)
    && (category === "all" || ingredientCategoryKey(candidate) === category)
    && normalizeVietnameseText([candidate.name, candidate.nameVi, candidate.code, candidate.category, candidate.categoryVi]
      .filter(Boolean).join(" ")).includes(keyword));
  const managedText = (value: number | null | undefined, unit?: string | null) =>
    value != null && !keg
      ? [formatDirectConnectionQuantity(value), unit].filter(Boolean).join(" ") : amount(value, unit);
  const beforeManaged = managedText(storedManaged, keg ? "ml" : status === "direct" ? current?.unit : null);
  const afterManaged = managedText(preview ? displayedManaged : null, keg ? "ml" : item?.unit);
  const savedSource = amount(connection.sourceQuantity, stored.unit);
  const parent = connection.mapping, kegLink = connection.keg;
  const validParent = parent?.active && !parent.archived && parent.id && parent.version && menu.code && menu.posItemId;
  const kegPackChanged = Boolean(kegLink?.savedPack && current && kegLink.savedPack !== current.contentQuantity);
  const eligible = Boolean(validParent && (keg
    ? (status === "keg" || (status === "review" && kegPackChanged && current && isKegItem(current)))
      && parent.type === "manual" && kegLink?.id && kegLink.updatedAt
    : parent.type === "direct" && status !== "unknown"));
  const edit: ConnectionEdit | null = eligible && parent?.id && parent.version && menu.code && menu.posItemId
    && current?.isActive && item && validQuantity && quantity !== null ? {
      action: "edit", productId: menu.id, posItemId: menu.posItemId, code: menu.code,
      mappingId: parent.id, version: parent.version, oldItem: inventoryBasis(current), newItem: inventoryBasis(item),
      quantity: plainConnectionQuantity(quantity), unit: values.unit,
      ...(keg && kegLink?.id && kegLink.updatedAt
        ? { kind: "keg", kegId: kegLink.id, kegRevision: kegLink.updatedAt, basis: { quantity: kegLink.quantity, unit: kegLink.unit } }
        : { kind: "direct", basis: { multiplier: parent.multiplier, sourceQuantity: parent.sourceQuantity,
            sourceUnit: parent.sourceUnit, pack: parent.sourcePackageQuantity ?? null, packUnit: parent.sourcePackageUnit ?? null } }),
    } : null;
  const locked = busy || Boolean(pending.current) || feedback === "stale";

  async function save() {
    if (busyRef.current || !writesEnabled || feedback === "stale") return;
    const saved = pending.current ?? (edit && confirmed && changed ? { ...edit, confirmed: true as const, requestId: crypto.randomUUID() } : null);
    if (!saved) return;
    pending.current = saved;
    busyRef.current = true;
    setBusy(true);
    try {
      const result = await sendConnection(saved);
      pending.current = null;
      setConfirmed(false);
      setFeedback(result.changed ? "saved" : "unchanged");
      setDraft(null);
      await onReload();
    } catch (error) {
      if (error instanceof ConnectionWriteError && error.status < 500) {
        pending.current = null;
        setConfirmed(false);
        setFeedback(error.status === 409 ? "stale" : "rejected");
      } else if (error instanceof ConnectionWriteError && error.status === 503) {
        setFeedback("unavailable");
      } else {
        setFeedback("retry");
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  const reload = () => {
    if (busyRef.current) return;
    void onReload().then((ok) => {
      if (!ok) return;
      // Keep the pending request on an uncertain response. It is the same
      // request even if this read observes a subsequent edit.
      if (!pending.current) setFeedback(null);
      setConfirmed(false);
    });
  };

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) dialog.showModal();
    const view = window.visualViewport;
    if (!dialog || !view) return;
    const resize = () => {
      const covered = view.height < window.innerHeight - 80;
      Object.assign(dialog.style, covered
        ? { top: `${view.offsetTop}px`, bottom: "auto", marginBlock: "0", maxHeight: `${view.height}px` }
        : { top: "", bottom: "", marginBlock: "", maxHeight: "" });
      if (covered && document.activeElement instanceof HTMLElement && dialog.contains(document.activeElement)) {
        document.activeElement.scrollIntoView({ block: "nearest" });
      }
    };
    view.addEventListener("resize", resize);
    view.addEventListener("scroll", resize);
    return () => {
      view.removeEventListener("resize", resize);
      view.removeEventListener("scroll", resize);
    };
  }, []);

  const leave = (go: () => void) => {
    if (!busyRef.current && ((!changed && !pending.current) || window.confirm(t.discard))) go();
  };
  const update = (patch: Partial<typeof initial>) => {
    const next = { ...values, ...patch };
    setDraft({ ...next, basis: draftBasis(next.itemId === null ? undefined : costs.itemById.get(next.itemId)) });
    setConfirmed(false);
    setAmbiguousPaste(false);
  };
  const selectItem = (choice: CostInventoryItem) => {
    const allowed = connectionUnits(choice, connection.kind);
    update({ itemId: choice.id, quantity: "", unit: allowed.includes(values.unit) ? values.unit : allowed[0] ?? "" });
    setPicking(false);
    dialogRef.current?.querySelector<HTMLInputElement>("input[inputmode=decimal]")?.focus();
  };

  return (
    <dialog ref={dialogRef} className={styles.dialog} aria-labelledby={heading} data-connection-editor={connection.kind}
      onCancel={(event) => { event.preventDefault(); leave(onClose); }}
      onClose={() => { if (busyRef.current || changed || pending.current) dialogRef.current?.showModal(); else onClose(); }}>
      <header className={styles.dialogHeader}>
        <div>
          <h2 id={heading}>
            {menu.code ? (
              <span className={`${styles.menuCode} ${styles.headerCode}`} data-category-color={classifyMenu(menu.code).category}
                data-code-length={menu.code.length > 5 ? "long" : menu.code.length > 3 ? "medium" : undefined}><span>{menu.code}</span></span>
            ) : null}
            <span>{name}</span>
          </h2>
          <p className={styles.state}><span className={styles.badge} data-connection={status}>{c.statuses[status]}</span><span>{t.perUnit}</span></p>
        </div>
        <button type="button" className={styles.closeButton} aria-label={t.close} onClick={() => leave(onClose)}>
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="M4 4l12 12M16 4L4 16" /></svg>
        </button>
      </header>
      <div className={`${styles.dialogBody} ${styles.connectionBody}`}>
        {!dataCurrent ? <p className={styles.notice} role="status">{t.staleRead} <button type="button" className={styles.link}
          onClick={reload}>{t.reload}</button></p> : null}
        <h3>{keg ? c.kegSection : c.section}</h3>
        <section className={styles.connectionItem}>
          <div>
            <small>{keg ? c.kegItem : c.current}</small>
            <strong>{current ? [current.code, itemName(current)].filter(Boolean).join(" · ") : c.missing}</strong>
            {current ? <small>{[ingredientCategoryLabel(current, lang), current.unit].filter(Boolean).join(" · ")}</small> : null}
          </div>
          <button type="button" className={styles.link} disabled={!dataCurrent || locked}
            aria-expanded={picking} aria-controls={picking ? pickerId : undefined}
            onClick={() => { setQuery(""); setPart(""); setCategory("all"); setPicking(!picking); }}>{c.change}</button>
        </section>
        {picking ? <section id={pickerId} className={styles.connectionPicker} aria-label={c.choose}>
          <div className={`${styles.menuParts} ${styles.ingredientParts}`} role="group" aria-label={t.part}>
            <button type="button" aria-pressed={!part} onClick={() => { setPart(""); setCategory("all"); }}>{t.all}</button>
            {INVENTORY_PART_VALUES.map((value) => (
              <button key={value} type="button" aria-pressed={part === value} data-item-part={value}
                style={part === value ? { background: PART_META[value].color } : undefined}
                onClick={() => { setPart(value); setCategory("all"); }}>{t.parts[value]}</button>
            ))}
          </div>
          {categories.length ? <div className={`${styles.categories} ${styles.menuCategories}`} role="group" aria-label={t.category}>
            <button type="button" aria-pressed={category === "all"} onClick={() => setCategory("all")}>{t.all}</button>
            {categories.map(({ key, label, count }) => <button type="button" key={key} aria-pressed={category === key}
              onClick={() => setCategory(key)}>{label || t.noCategory}<b>{count}</b></button>)}
          </div> : null}
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t.ingredientSearchPlaceholder} aria-label={t.addSearch} />
          {choices.length ? <ul className={styles.results}>{choices.map((choice) => (
            <li key={choice.id}><button type="button" data-item={choice.id} onClick={() => selectItem(choice)}>
              <span>{[choice.code, itemName(choice)].filter(Boolean).join(" · ")}</span>
              <small>{amount(choice.contentQuantity, choice.contentUnit)}</small>
            </button></li>
          ))}</ul> : <p className={styles.hint}>{t.empty}</p>}
        </section> : null}
        <div className={styles.connectionFields}>
          <label>{c.quantity}
            <input inputMode="decimal" value={editingQuantity ? values.quantity : displayConnectionQuantity(values.quantity)}
              aria-invalid={Boolean(values.quantity && quantity === null)} disabled={!dataCurrent || locked}
              onFocus={() => setEditingQuantity(true)} onBlur={() => setEditingQuantity(false)}
              onChange={(event) => update({ quantity: event.target.value })}
              onPaste={(event) => {
                const { value, selectionStart, selectionEnd } = event.currentTarget;
                const text = event.clipboardData.getData("text");
                const next = value.slice(0, selectionStart ?? 0) + text + value.slice(selectionEnd ?? value.length);
                if (ambiguousConnectionQuantity(next)) {
                  event.preventDefault();
                  setAmbiguousPaste(true);
                  setConfirmed(false);
                } else if (next.includes(",") && connectionQuantity(next) !== null) {
                  event.preventDefault();
                  update({ quantity: displayConnectionQuantity(next).replaceAll(",", "") });
                }
              }} />
          </label>
          <label>{c.unit}
            <select value={values.unit} disabled={!dataCurrent || locked || units.length < 2} onChange={(event) => update({ unit: event.target.value, quantity: "" })}>
              {!units.includes(values.unit) ? <option value={values.unit}>{values.unit || "—"}</option> : null}
              {units.map((unit) => <option key={unit} value={unit}>{unit}</option>)}
            </select>
          </label>
        </div>
        {ambiguousPaste ? <p className={styles.hint} role="status">{t.ambiguousQuantity}</p> : null}
        {needsEntry ? <p className={styles.hint} role="status">{c.review}</p> : changed && !validQuantity ? <p className={styles.hint} role="status">{c.invalid}</p> : null}
        <dl className={styles.connectionBasis}>
          <div><dt>{keg ? c.kegCapacity : item?.contentQuantity ? c.package : c.measure}</dt><dd>
            {item?.contentQuantity ? amount(item.contentQuantity, keg ? item.contentUnit : [item.contentUnit, item.unit].filter(Boolean).join("/")) : item?.unit || "—"}
          </dd></div>
          <div data-connection-quantity><dt>{keg ? c.kegDeduction : c.managed}</dt><dd>
            {!changed && (status === "direct" || status === "keg") ? beforeManaged : afterManaged}
          </dd></div>
        </dl>
        {changed || status === "review" ? <section className={styles.connectionCompare}>
          <h3>{c.comparison}</h3>
          <dl>
            <div><dt>{c.before}</dt><dd>{current ? itemName(current) : "—"} · {savedSource}
              {!keg && beforeManaged !== savedSource ? <small>{beforeManaged}</small> : null}</dd></div>
            <div><dt>{c.after}</dt><dd>{changed && preview && item ? `${itemName(item)} · ${amount(quantity, values.unit)}` : "—"}
              {!keg && preview && afterManaged !== amount(quantity, values.unit) ? <small>{afterManaged}</small> : null}</dd></div>
          </dl>
          <label><input type="checkbox" checked={confirmed} disabled={!changed || !validQuantity || locked || ambiguousPaste} onChange={(event) => setConfirmed(event.target.checked)} />{c.confirm}</label>
        </section> : null}
        <div className={styles.connectionWarning} role="status">
          <strong>{c.hold}</strong>
          {status === "review" ? <p>{c.review}</p> : null}
          {discrepancy !== null && connection.sourceQuantity != null && discrepancy !== connection.sourceQuantity ? <p>{c.nameVolume}</p> : null}
        </div>
        <details className={styles.fold}><summary>{c.costDetail}<small>{t.level.estimate}</small></summary>
          <dl className={styles.connectionBasis}>
            <div><dt>{c.unitPrice}</dt><dd>{item?.price ? won(item.price) : "—"}</dd></div>
            <div><dt>{c.cost}</dt><dd>{preview?.estimate != null ? won(preview.estimate) : "—"}</dd></div>
          </dl>
        </details>
        <details className={styles.fold}><summary>{c.admin}</summary>
          <dl className={styles.connectionBasis}>
            <div><dt>{c.parentVersion}</dt><dd>{connection.mapping?.version ?? "—"}</dd></div>
            {!keg ? <div><dt>{c.storedPack}</dt><dd>{amount(connection.mapping?.sourcePackageQuantity, connection.mapping?.sourcePackageUnit)}</dd></div>
              : kegLink?.savedPack ? <div><dt>{c.storedPack}</dt><dd>{amount(kegLink.savedPack, "ml")}</dd></div> : null}
          </dl>
          <div className={styles.connectionLinks}>
            <button type="button" className={styles.link} onClick={() => leave(onRecipe)}>{c.recipe}</button>
            <button type="button" className={styles.link} onClick={() => leave(onAdvanced)}>{d.advanced}</button>
          </div>
        </details>
      </div>
      <footer className={`${styles.dialogFooter} ${styles.connectionFooter}`}>
        <div><small>{c.cost}</small><strong>{preview?.estimate != null ? won(preview.estimate) : "—"}</strong></div>
        <button type="button" className={styles.primary} aria-describedby={warning}
          disabled={busy || !writesEnabled || feedback === "stale" || (!pending.current && (!edit || !changed || !confirmed))}
          onClick={() => void save()}>{feedback === "retry" || (pending.current && feedback === "unavailable") ? c.retry : c.save}</button>
        <p id={warning} role="status">
          {feedback === "retry" ? c.uncertain : feedback ? c[feedback] : !writesEnabled ? c.saveHold : null}
          {feedback === "stale" ? <button type="button" className={styles.link} onClick={reload}>{t.reload}</button> : null}
        </p>
      </footer>
    </dialog>
  );
}
