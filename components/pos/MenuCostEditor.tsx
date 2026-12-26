"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CostValue, StatusBadge, won } from "@/components/pos/MenuCostParts";
import { fetchInventoryApi } from "@/lib/inventory/client-auth";
import { normalizeVietnameseText } from "@/lib/inventory/normalize";
import {
  evaluateLines, isUnitChoice, menuOptions, menuStatus, metricOf, pricesAsVerified, unitChoices,
  type CostInventoryItem, type CostLineInput, type CostRecipe, type MenuCostData, type MenuCosts,
} from "@/lib/pos/menu-cost";
import type { MenuCostText } from "@/lib/text/menu-cost";
import styles from "./MenuCost.module.css";

export type CostTarget = { productId: number; optionId: string | null };
type DraftLine = { inventoryItemId: number; quantity: string; unit: string };
type Props = {
  target: CostTarget; data: MenuCostData; costs: MenuCosts; t: MenuCostText; lang: "ko" | "vi";
  onOpen: (target: CostTarget) => void; onClose: () => void; onSaved: (recipe: CostRecipe) => void;
  onReload: () => Promise<boolean>; onDirtyChange?: (dirty: boolean) => void;
};

const amount = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 4 });
const at = (value: string) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Ho_Chi_Minh", dateStyle: "short", timeStyle: "short" }).format(new Date(value));
const toNumber = (value: string) => (/^\d*[.,]?\d{0,4}$/.test(value.trim()) && /\d/.test(value) ? Number(value.trim().replace(",", ".")) : Number.NaN);
const toDraft = (lines: CostLineInput[]): DraftLine[] =>
  lines.map((line) => ({ inventoryItemId: line.inventoryItemId, quantity: String(Number(line.quantity.toFixed(4))), unit: line.unit }));
const toInput = (lines: DraftLine[]): CostLineInput[] => lines.map((line) => ({ ...line, quantity: toNumber(line.quantity) }));
const packageText = (item: CostInventoryItem) =>
  item.contentQuantity && item.contentUnit ? `${amount(item.contentQuantity)}${item.contentUnit}/${item.unit}` : null;

export default function MenuCostEditor({ target, data, costs, t, lang, onOpen, onClose, onSaved, onReload, onDirtyChange }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const menu = costs.menuById.get(target.productId)!;
  const option = target.optionId ? menu.options.find((row) => row.id === target.optionId) ?? null : null;
  const cost = costs.evaluate(target.productId, target.optionId);
  const stored = costs.recipeOf(target.productId, target.optionId);
  const isSet = !option && costs.isSet(menu.id);
  const name = option ? option.name : menu.name;
  const itemName = (item: CostInventoryItem) => (lang === "vi" ? item.nameVi || item.name : item.name || item.nameVi) || "-";

  // The version this draft started from. A later one saved by someone else must not be overwritten unseen.
  const [base, setBase] = useState<CostRecipe | null>(stored);
  const [lines, setLines] = useState<DraftLine[]>(() => toDraft(stored?.lines ?? []));
  const [note, setNote] = useState(stored?.note ?? "");
  const [query, setQuery] = useState("");
  const [part, setPart] = useState("all");
  const [busy, setBusy] = useState<"save" | "verify" | "reload" | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string; reload?: boolean } | null>(null);
  const [checked, setChecked] = useState(false);
  // The saved version on screen was already replaced by a later one.
  const [superseded, setSuperseded] = useState(false);
  const [history, setHistory] = useState<CostRecipe[] | null>(null);
  const busyRef = useRef(false);
  // The same content keeps its request id until the server has answered it.
  const requestRef = useRef<{ content: string; id: string } | null>(null);

  const dirty = JSON.stringify([lines, note.trim()]) !== JSON.stringify([toDraft(base?.lines ?? []), base?.note ?? ""]);
  const evaluated = useMemo(() => evaluateLines(
    // An untouched line keeps what was saved with it, so a changed item is noticed.
    toInput(lines).map((line) => {
      const saved = base?.lines.find((row) => row.inventoryItemId === line.inventoryItemId && row.quantity === line.quantity && row.unit === line.unit);
      return saved ? { ...saved, ...line } : line;
    }), costs.itemById), [lines, base, costs]);
  const needsResave = evaluated.lines.some((line) => line.issue === "conversion_changed");
  const quantitiesOk = evaluated.lines.every((line) => Number.isFinite(line.quantity) && line.quantity > 0 && line.item);
  const canSave = data.storage === "ready" && !busy && (dirty || needsResave) && quantitiesOk && (lines.length > 0 || Boolean(base));
  const verified = Boolean(base?.verifiedAt) && !dirty && !needsResave;
  const priceChanged = verified && !pricesAsVerified(base!, costs.itemById);
  const canVerify = !busy && !dirty && !superseded && Boolean(base) && !base?.verifiedAt && evaluated.total !== null;

  useEffect(() => { const dialog = dialogRef.current; if (dialog && !dialog.open) dialog.showModal(); }, []);
  useEffect(() => { onDirtyChange?.(dirty); return () => onDirtyChange?.(false); }, [dirty, onDirtyChange]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const leave = (go: () => void) => { if (!busyRef.current && (!dirty || confirm(t.discard))) go(); };
  // A browser may close a dialog on a repeated Escape or back gesture without asking; the draft must survive that.
  // On the document, because focus is outside the dialog once the pressed button is disabled.
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); leave(onClose); } };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  });
  const reset = (recipe: CostRecipe | null) => { setBase(recipe); setLines(toDraft(recipe?.lines ?? [])); setNote(recipe?.note ?? ""); setChecked(false); setHistory(null); setSuperseded(false); };
  const edit = (next: DraftLine[]) => { setLines(next); setChecked(false); setMessage(null); };
  const update = (id: number, change: Partial<DraftLine>) => edit(lines.map((line) => (line.inventoryItemId === id ? { ...line, ...change } : line)));

  async function send(url: string, body: unknown): Promise<{ recipe?: CostRecipe; currentVersion?: number; status?: string; code?: string }> {
    try {
      const response = await fetchInventoryApi(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const result = await response.json();
      return response.ok && result.ok ? result : { code: response.status >= 500 && result.code !== "COST_STORAGE_MISSING" ? "LOST" : result.code ?? "DEFAULT" };
    } catch { return { code: "LOST" }; }
  }
  const showError = (code: string) => setMessage({ kind: "error", text: t.error[code] ?? t.error.DEFAULT,
    reload: ["COST_RECIPE_CONFLICT", "COST_RECIPE_INCOMPLETE", "COST_CHANGED", "COST_RECIPE_ITEM_NOT_FOUND"].includes(code) });
  async function run(kind: "save" | "verify" | "reload", work: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(kind); setMessage(null);
    try { await work(); } finally { busyRef.current = false; setBusy(null); }
  }
  const save = () => canSave && run("save", async () => {
    const content = { productId: target.productId, optionId: target.optionId, expectedVersion: base?.version ?? 0, note: note.trim(), lines: toInput(lines) };
    const key = JSON.stringify(content);
    if (requestRef.current?.content !== key) requestRef.current = { content: key, id: crypto.randomUUID() };
    const result = await send("/api/admin/pos/menu-costs", { ...content, requestId: requestRef.current.id });
    if (!result.recipe) return showError(result.code ?? "DEFAULT");
    requestRef.current = null;
    const { recipe, currentVersion = recipe.version } = result;
    reset(recipe);
    // This save did succeed, but it is no longer what the menu uses.
    if (currentVersion > recipe.version) {
      setSuperseded(true);
      return setMessage({ kind: "error", text: t.superseded(recipe.version, currentVersion), reload: true });
    }
    onSaved(recipe);
    setMessage(result.status === "unchanged" ? { kind: "ok", text: t.unchanged, reload: needsResave } : { kind: "ok", text: t.saved(recipe.version) });
  });
  const verify = () => canVerify && checked && run("verify", async () => {
    const result = await send(`/api/admin/pos/menu-costs/${base!.id}`, { expectedVersion: base!.version, confirmed: true, shownCost: evaluated.total,
      shownPrices: evaluated.lines.map((line) => [line.inventoryItemId, line.item?.price ?? null]) });
    if (!result.recipe) return showError(result.code ?? "DEFAULT");
    onSaved(result.recipe); reset(result.recipe); setMessage({ kind: "ok", text: result.status === "already_verified" ? t.alreadyVerified : t.verified });
  });
  const [reloaded, setReloaded] = useState(false);
  const reload = () => { if (!dirty || confirm(t.discard)) void run("reload", async () => { if (await onReload()) setReloaded(true); else showError("DEFAULT"); }); };
  // The fresh data arrives through props; the draft then starts again from it.
  if (reloaded) { setReloaded(false); reset(stored); }
  const loadHistory = () => run("reload", async () => {
    try {
      const response = await fetchInventoryApi(`/api/admin/pos/menu-costs/${base!.id}`, { cache: "no-store" });
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error();
      setHistory(body.versions);
    } catch { showError("DEFAULT"); }
  });

  const used = new Set(lines.map((line) => line.inventoryItemId));
  const keyword = normalizeVietnameseText(query);
  const found = keyword || part !== "all" ? data.inventory.filter((item) => item.isActive && (part === "all" || item.part === part)
    && normalizeVietnameseText(`${item.name ?? ""} ${item.nameVi ?? ""} ${item.code ?? ""} #${item.id}`).includes(keyword)) : [];
  const add = (item: CostInventoryItem) => {
    const metric = unitChoices(item).find((unit) => unit === "g" || unit === "ml");
    edit([...lines, { inventoryItemId: item.id, quantity: "", unit: metric ?? item.unit }]); setQuery(""); setPart("all");
  };

  // Copy sources: this menu's own stock link first, then recipes of the same category.
  const own = costs.mappingLines(target.productId, target.optionId);
  const sources = data.recipes.filter((recipe) => recipe.lines.length && recipe.id !== base?.id).map((recipe) => {
    const from = costs.menuById.get(recipe.productId);
    const optionName = recipe.optionId ? from?.options.find((row) => row.id === recipe.optionId)?.name ?? recipe.optionId : null;
    return { key: String(recipe.id), label: [from?.name ?? `#${recipe.productId}`, optionName].filter(Boolean).join(" · "), lines: recipe.lines, near: from?.category === menu.category };
  }).toSorted((a, b) => Number(b.near) - Number(a.near) || a.label.localeCompare(b.label));
  const copy = (key: string) => {
    const from = key === "own" ? own : sources.find((row) => row.key === key)?.lines;
    if (from && (!lines.length || confirm(t.copyConfirm))) edit(toDraft(from));
  };

  // The badge is about the recipe on this screen; the options below carry their own.
  const optionRows = option || isSet ? [] : menuOptions(costs, menu);
  const status = !option && cost.reason === "option_based" ? menuStatus(costs, menu) : !option && cost.reason === "excluded" ? "excluded" : cost.status;

  return (
    <dialog ref={dialogRef} className={styles.dialog} aria-label={name} onCancel={(event) => { event.preventDefault(); leave(onClose); }}
      onClose={() => { if (dirty || busyRef.current) dialogRef.current?.showModal(); else onClose(); }}>
      <header className={styles.dialogHeader}>
        <div>
          {option ? <button type="button" className={styles.link} onClick={() => leave(() => onOpen({ productId: menu.id, optionId: null }))}>{t.backTo(menu.name)}</button> : null}
          <h2>{name}</h2>
          <p><StatusBadge status={status} t={t} /> <CostValue cost={cost} t={t} caption={optionRows.length ? t.baseCost : undefined} /> <span>{t.basis[cost.basis]}</span></p>
          {cost.reason ? <p className={styles.reason}>{t.reason[cost.reason]}</p> : null}
        </div>
        <button type="button" className={styles.secondary} onClick={() => leave(onClose)}>{t.close}</button>
      </header>

      <div className={styles.dialogBody}>
        {isSet ? (
          <section>
            <h3>{t.children}</h3><p className={styles.hint}>{t.setNotice}</p>
            <ul className={styles.subList}>
              {cost.children.map((child, index) => (
                <li key={index}>
                  <span><strong>{child.name}</strong> × {amount(child.quantity)}{child.cost ? null : <small className={styles.issue}>{t.unknownChild}</small>}</span>
                  {child.cost ? <><CostValue cost={child.cost} t={t} /><button type="button" className={styles.secondary} onClick={() => onOpen({ productId: child.productId!, optionId: null })}>{t.open}</button></> : null}
                </li>
              ))}
            </ul>
          </section>
        ) : (
          <section>
            <h3>{t.ingredients} <b>{lines.length}</b></h3>
            {lines.length ? (
              <ul className={styles.lines}>
                {evaluated.lines.map((line, index) => {
                  const { item } = line, draft = lines[index];
                  return (
                    <li key={line.inventoryItemId} data-line={line.inventoryItemId} data-issue={line.issue ?? ""}>
                      <div className={styles.lineName}>
                        <strong>{item ? itemName(item) : base?.lines.find((row) => row.inventoryItemId === line.inventoryItemId)?.itemName ?? "-"}</strong>
                        <small>{[`#${line.inventoryItemId}`, item?.code, item?.part ? t.parts[item.part] ?? item.part : null, item ? packageText(item) && t.package(packageText(item)!) : null].filter(Boolean).join(" · ")}</small>
                        {item?.price ? <small>{t.unitPrice(won(item.price), item.unit)} · {item.priceDate ? t.priceDate(item.priceDate) : t.noPriceDate}</small> : null}
                      </div>
                      <div className={styles.lineInput}>
                        <input inputMode="decimal" value={draft.quantity} disabled={Boolean(busy)} aria-label={`${t.quantity} ${item ? itemName(item) : ""}`}
                          onChange={(event) => update(line.inventoryItemId, { quantity: event.target.value })} />
                        <select value={draft.unit} disabled={Boolean(busy)} aria-label={`${t.unit} ${item ? itemName(item) : ""}`} onChange={(event) => update(line.inventoryItemId, { unit: event.target.value })}>
                          {item && isUnitChoice(item, draft.unit) && unitChoices(item).includes(draft.unit) ? null : <option value={draft.unit}>{draft.unit}</option>}
                          {(item ? unitChoices(item) : []).map((unit) => <option key={unit} value={unit}>{unit}</option>)}
                        </select>
                      </div>
                      <div className={styles.lineCost}>
                        <strong>{line.cost === null ? "-" : won(line.cost)}</strong>
                        {item && line.managedQuantity !== null && (metricOf(line.unit) && line.unit !== item.unit) ? <small>{t.converted(`${amount(line.managedQuantity)} ${item.unit}`)}</small> : null}
                      </div>
                      <button type="button" className={styles.remove} disabled={Boolean(busy)} onClick={() => edit(lines.filter((row) => row.inventoryItemId !== line.inventoryItemId))} aria-label={`${t.remove} ${item ? itemName(item) : ""}`}>×</button>
                      {line.issue ? <p className={styles.issue}>{t.issue[line.issue]}</p> : null}
                    </li>
                  );
                })}
              </ul>
            ) : <p className={styles.empty}>{t.noIngredients}</p>}

            <div className={styles.addBox}>
              <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t.addSearch} aria-label={t.addSearch} />
              <select value={part} onChange={(event) => setPart(event.target.value)} aria-label={t.part}>
                {Object.entries(t.parts).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </div>
            {keyword || part !== "all" ? (
              <ul className={styles.results}>
                {found.slice(0, 20).map((item) => (
                  <li key={item.id}>
                    <button type="button" disabled={used.has(item.id) || Boolean(busy)} onClick={() => add(item)} data-item={item.id}>
                      <span><strong>{itemName(item)}</strong><small>{[`#${item.id}`, item.code, item.part ? t.parts[item.part] ?? item.part : null, packageText(item) ?? item.unit].filter(Boolean).join(" · ")}</small></span>
                      <span>{used.has(item.id) ? t.added : item.price ? t.unitPrice(won(item.price), item.unit) : t.issue.missing_price}</span>
                    </button>
                  </li>
                ))}
                {found.length > 20 ? <li className={styles.hint}>{t.more(found.length - 20)}</li> : null}
                {!found.length ? <li className={styles.hint}>{t.noItems}</li> : null}
              </ul>
            ) : null}
            {own.length || sources.length ? (
              <label className={styles.field}>{t.copy}
                <select value="" disabled={Boolean(busy)} onChange={(event) => copy(event.target.value)}>
                  <option value="">{t.copyPlaceholder}</option>
                  {own.length ? <option value="own">{t.copyOwn}</option> : null}
                  {sources.map((source) => <option key={source.key} value={source.key}>{source.label}</option>)}
                </select>
              </label>
            ) : null}
            <label className={styles.field}>{t.note}
              <input value={note} maxLength={500} disabled={Boolean(busy)} onChange={(event) => { setNote(event.target.value); setChecked(false); }} />
            </label>
          </section>
        )}

        {optionRows.length ? (
          <section>
            <h3>{t.options} <b>{optionRows.length}</b></h3>
            <ul className={styles.subList}>
              {optionRows.map((row) => (
                <li key={row.option.id}>
                  <span><strong>{row.option.name}</strong><small>{row.option.price > 0 ? `+${won(row.option.price)}` : ""}</small></span>
                  <CostValue cost={row.cost} t={t} /><StatusBadge status={row.cost.status} t={t} />
                  <button type="button" className={styles.secondary} onClick={() => leave(() => onOpen({ productId: menu.id, optionId: row.option.id }))}>{t.open}</button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {base && !isSet ? (
          <section className={styles.history}>
            {history ? (
              <><h3>{t.history}</h3><ul>
                {history.map((version) => (
                  <li key={version.version}>
                    <strong>{t.version(version.version)}</strong> {t.savedBy(version.savedBy, at(version.savedAt))}
                    {version.verifiedAt ? <span> · {t.verifiedBy(version.verifiedBy ?? "", at(version.verifiedAt), won(version.verifiedUnitCost ?? 0))}</span> : null}
                    <small>{version.lines.length ? version.lines.map((line) => `${line.itemName ?? "-"} #${line.inventoryItemId} ${amount(line.quantity)}${line.unit}${line.verifiedUnitPrice && line.verifiedManagedQuantity
                      ? ` ${t.basisLine(amount(line.verifiedManagedQuantity), line.itemUnit, won(line.verifiedUnitPrice), won(line.verifiedCost ?? 0))}` : ""}`).join(", ") : t.cleared}{version.note ? ` · ${version.note}` : ""}</small>
                  </li>
                ))}
              </ul></>
            ) : <button type="button" className={styles.link} disabled={Boolean(busy)} onClick={() => void loadHistory()}>{t.history} · {t.version(base.version)}</button>}
          </section>
        ) : null}
      </div>

      {isSet ? null : (
        <footer className={styles.dialogFooter}>
          {message ? <p role={message.kind === "error" ? "alert" : "status"} className={message.kind === "error" ? styles.error : styles.notice}>{message.text}
            {message.reload ? <> <button type="button" className={styles.link} onClick={reload}>{t.reload}</button></> : null}</p> : null}
          {data.storage === "missing" ? <p className={styles.notice}>{t.error.COST_STORAGE_MISSING}</p> : null}
          <div className={styles.total}>
            <span>{t.total}<small>{evaluated.total !== null || !lines.length ? evaluated.oldestPriceDate ? t.asOf(evaluated.oldestPriceDate) : t.currentPrice : t.partialTotal(evaluated.issueCount)}</small></span>
            <strong data-total={evaluated.total === null ? "partial" : "complete"}>{evaluated.total !== null ? won(evaluated.total) : evaluated.known > 0 ? `(${won(evaluated.known)})` : "-"}</strong>
          </div>
          {verified ? <p className={styles.hint}>{t.verifiedBy(base!.verifiedBy ?? "", at(base!.verifiedAt!), won(base!.verifiedUnitCost ?? 0))}<br />{priceChanged ? <><strong data-price-changed>{t.priceChanged}</strong><br /></> : null}{t.reverify}</p>
            : canVerify ? <label className={styles.check}><input type="checkbox" checked={checked} onChange={(event) => setChecked(event.target.checked)} /> {t.verifyCheck}</label>
              : lines.length && !superseded ? <p className={styles.hint}>{t.verifyHint}</p> : null}
          <div className={styles.actions}>
            {canVerify ? <button type="button" className={styles.primary} disabled={!checked || Boolean(busy)} onClick={() => void verify()}>{busy === "verify" ? t.verifying : t.verify}</button> : null}
            <button type="button" className={canVerify ? styles.secondary : styles.primary} disabled={!canSave} onClick={() => void save()}>{busy === "save" ? t.saving : t.save}</button>
          </div>
        </footer>
      )}
    </dialog>
  );
}
