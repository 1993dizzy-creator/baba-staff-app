"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { CostValue, StatusBadge, won } from "@/components/pos/MenuCostParts";
import MenuDeductionSummary from "@/components/pos/MenuDeductionSummary";
import { OptionRelation, optionSourceLabel, PreparationMaterials, PreparationSourceSelect, type PreparationSubmit } from "@/components/pos/OptionPreparation";
import { PART_META } from "@/lib/common/parts";
import { fetchInventoryApi } from "@/lib/inventory/client-auth";
import { normalizeVietnameseText } from "@/lib/inventory/normalize";
import { INVENTORY_PART_VALUES } from "@/lib/inventory/parts";
import {
  evaluateLines, isUnitChoice, menuOptions, menuStatus, metricOf, pricesAsVerified, unitChoices,
  type CostInventoryItem, type CostLineInput, type CostRecipe, type DeductionMapping, type MenuCostCoreData, type MenuCosts,
} from "@/lib/pos/menu-cost";
import { ingredientCategories, ingredientCategoryKey, ingredientCategoryLabel, NO_CATEGORY } from "@/lib/pos/ingredient-categories";
import { classifyMenu, ingredientPart, menuTitle, nameIn } from "@/lib/pos/menu-part";
import { compareDeductionLine, deductionRecipeQuantity, deductionSnapshotKey, type MenuDeduction } from "@/lib/pos/menu-deduction";
import { menuDeductionText, menuVariantsText, type MenuCostText } from "@/lib/text/menu-cost";
import { optionPreparationText } from "@/lib/text/option-preparation";
import { getOptionPreparationPolicy, OPTION_SOURCES, optionSnapshotMatches, type OptionPreparationAction, type OptionPreparationState, type OptionSource } from "@/lib/pos/option-preparation";
import styles from "./MenuCost.module.css";

export type CostTarget = { productId: number; optionId: string | null; baseDetail?: boolean };
type DraftLine = { inventoryItemId: number; quantity: string; unit: string };
type Props = {
  target: CostTarget; data: MenuCostCoreData; costs: MenuCosts; t: MenuCostText; lang: "ko" | "vi"; dataCurrent: boolean;
  deduction: MenuDeduction;
  onOpen: (target: CostTarget) => void; onClose: () => void; onSaved: (recipe: CostRecipe) => void;
  onPreparation: (state: OptionPreparationState | null, previous: OptionPreparationState, recipe?: CostRecipe) => void;
  onPreparationStale: (productId: number, optionId: string | null) => void;
  onDeduction: (records: DeductionMapping[]) => void;
  onDeductionStale: (productId: number, optionId: string | null, stale: boolean) => void;
  onReload: () => Promise<boolean>; onAdvanced: () => void;
};

const amount = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 4 });
const at = (value: string) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Ho_Chi_Minh", dateStyle: "short", timeStyle: "short" }).format(new Date(value));
const toNumber = (value: string) => (/^\d*[.,]?\d{0,4}$/.test(value.trim()) && /\d/.test(value) ? Number(value.trim().replace(",", ".")) : Number.NaN);
const displayQuantity = (value: string) => Number.isFinite(toNumber(value))
  ? value.trim().replace(",", ".").replace(/^\d+/, (whole) => whole.replace(/\B(?=(\d{3})+(?!\d))/g, ","))
  : value;
const toDraft = (lines: CostLineInput[]): DraftLine[] =>
  lines.map((line) => ({ inventoryItemId: line.inventoryItemId, quantity: String(Number(line.quantity.toFixed(4))), unit: line.unit }));
const toInput = (lines: DraftLine[]): CostLineInput[] => lines.map((line) => ({ ...line, quantity: toNumber(line.quantity) }));
// The note of a confirmation is its reason, not a note for a recipe written later.
const noteOf = (recipe: CostRecipe | null) => (recipe?.kind === "recipe" ? recipe.note ?? "" : "");
// How many ingredients are listed at once, and how many more each time.
const PAGE = 20, MORE = 50;
const packageText = (item: CostInventoryItem) =>
  item.contentQuantity && item.contentUnit ? `${amount(item.contentQuantity)}${item.contentUnit}/${item.unit}` : null;
// Only a sign: the button around it says what it does.
const Icon = ({ d }: { d: string }) => (
  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
);

async function readDeduction(url: string, cancel = new AbortController().signal): Promise<DeductionMapping[] | null> {
  const response = await fetchInventoryApi(url, {
    cache: "no-store", signal: AbortSignal.any([cancel, AbortSignal.timeout(8000)]),
  }, () => !cancel.aborted);
  const body = await response.json();
  if (!response.ok || !body.ok) throw new Error("Deductions could not be read");
  if (body.enabled === false) return null;
  if (body.enabled !== true || !Array.isArray(body.records)) throw new Error("Missing deduction snapshot");
  return body.records;
}

export default function MenuCostEditor({ target, data, costs, t, lang, deduction, dataCurrent, onOpen, onClose, onSaved, onPreparation, onPreparationStale, onDeduction, onDeductionStale, onReload, onAdvanced }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const menu = costs.menuById.get(target.productId)!;
  const option = target.optionId ? menu.options.find((row) => row.id === target.optionId) ?? null : null;
  const cost = costs.evaluate(target.productId, target.optionId);
  const stored = costs.recipeOf(target.productId, target.optionId);
  const isSet = !option && costs.isSet(menu.id);
  const snapshot = deduction.target(menu, target.optionId);
  const deductionStatus = dataCurrent ? deduction.statusFor(menu, target.optionId) : "unknown";
  const deductionText = menuDeductionText[lang];
  const variant = menuVariantsText[lang];
  const prepText = optionPreparationText[lang];
  const optionStates = data.optionPreparations?.filter(({ context }) => context.productId === menu.id) ?? [];
  const preparationInfo = option ? costs.optionPreparation(menu.id, option.id) : null;
  const preparation = preparationInfo?.state;
  const policy = preparation?.context.policy ?? optionStates[0]?.context.policy ?? getOptionPreparationPolicy(menu.id, menu.posItemId);
  const managedOption = Boolean(option && policy);
  const optionContainer = deduction.isOptionContainer(menu);
  const optionOverview = !isSet && !option && !target.baseDetail && menu.options.length > 0;
  const readOnlyOverview = isSet || optionOverview;
  const special = isSet || snapshot.kegLinks.length > 0 || snapshot.records.some((mapping) =>
    !mapping.archived && ["direct", "manual", "ignore", "combo"].includes(mapping.type));
  const initialSelection = (recipe: CostRecipe | null) => new Set(managedOption
    ? preparation?.plan?.itemIds ?? recipe?.lines.map((line) => line.inventoryItemId) ?? []
    : snapshot.mapping?.active !== false
    && snapshot.mapping?.type === "recipe" ? recipe?.lines
      .filter((line) => snapshot.active.some((row) => row.inventoryItemId === line.inventoryItemId))
      .map((line) => line.inventoryItemId) : []);
  const title = menuTitle(menu, lang), name = option ? nameIn(option.name, lang) : title;
  const itemName = (item: CostInventoryItem) => (lang === "vi" ? item.nameVi || item.name : item.name || item.nameVi) || "-";

  // The version this draft started from. A later one saved by someone else must not be overwritten unseen.
  const [base, setBase] = useState<CostRecipe | null>(stored);
  const [lines, setLines] = useState<DraftLine[]>(() => toDraft(stored?.lines ?? []));
  const [quantityFocus, setQuantityFocus] = useState<number | null>(null);
  const [ambiguousPaste, setAmbiguousPaste] = useState<number | null>(null);
  const [selection, setSelection] = useState(() => initialSelection(stored));
  const [selectionEdited, setSelectionEdited] = useState(false);
  const [note, setNote] = useState(noteOf(stored));
  const [query, setQuery] = useState("");
  const [part, setPart] = useState<string>(() => ingredientPart(menu.code));
  const [category, setCategory] = useState("all");
  const [shown, setShown] = useState(PAGE);
  // Open at once where the first step is to add something; a menu with options may need nothing of its own.
  const [adding, setAdding] = useState(() => !special && !stored?.lines.length && !optionOverview);
  const addedRef = useRef<number | null>(null);
  const [busy, setBusy] = useState<"save" | "verify" | "reload" | "deduction" | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string; reload?: boolean } | null>(null);
  const [checked, setChecked] = useState(false);
  const [reason, setReason] = useState("");
  // The saved version on screen was already replaced by a later one.
  const [superseded, setSuperseded] = useState(false);
  const [history, setHistory] = useState<CostRecipe[] | null>(null);
  const busyRef = useRef(false);
  // The same content keeps its request id until the server has answered it.
  const requestRef = useRef<{ content: string; id: string } | null>(null);
  const deductionRequest = useRef<{ content: string; id: string } | null>(null);
  const [deductionRead, setDeductionRead] = useState<DeductionMapping[] | "missing" | "failed" | null>(null);
  const [readRevision, setReadRevision] = useState(0);
  const [confirmedChange, setConfirmedChange] = useState<string | null>(null);
  const [relationDirty, setRelationDirty] = useState(false);
  const [measurement, setMeasurement] = useState("");
  const [preparationUnconfirmed, setPreparationUnconfirmed] = useState(false);
  const [scope, setScope] = useState<OptionSource | "">("");
  const [retryPreparation, setRetryPreparation] = useState<{ action: OptionPreparationAction; change: Record<string, unknown> } | null>(null);
  const preparationRequest = useRef<{ content: string; id: string } | null>(null);

  const dirty = JSON.stringify([lines, note.trim()]) !== JSON.stringify([toDraft(base?.lines ?? []), noteOf(base)]);
  const hasDraft = dirty || selectionEdited || relationDirty || Boolean(measurement);
  const evaluated = useMemo(() => evaluateLines(
    // An untouched line keeps what was saved with it, so a changed item is noticed.
    toInput(lines).map((line) => {
      const saved = base?.lines.find((row) => row.inventoryItemId === line.inventoryItemId && row.quantity === line.quantity && row.unit === line.unit);
      return saved ? { ...saved, ...line } : line;
    }), costs.itemById), [lines, base, costs]);
  const needsResave = evaluated.lines.some((line) => line.issue === "conversion_changed");
  const draftDeduction = special ? [] : toInput(lines).filter((line) => selection.has(line.inventoryItemId));
  const selected = draftDeduction.map((line) => line.inventoryItemId).toSorted((a, b) => a - b);
  const excluded = snapshot.active.filter((line) => !selected.includes(line.inventoryItemId));
  const canUseDeduction = !managedOption && !special && snapshot.records.length <= 1 && snapshot.records.every((mapping) =>
    mapping.type === "recipe" && mapping.active === true && !mapping.archived && Boolean(mapping.id && mapping.version)
    && mapping.codeSnapshot === menu.code && mapping.inventoryItemId === null && mapping.multiplier === 1)
    && (snapshot.records.length > 0 || deductionStatus === "unlinked")
    && new Set(snapshot.lines.map((line) => line.inventoryItemId)).size === snapshot.lines.length
    && menu.children.length === 0 && Boolean(menu.code && menu.posItemId)
    && (option ? deduction.canSaveOption(menu, option.id) : menu.options.length === 0);
  const searchParams = new URLSearchParams({ productId: String(target.productId) });
  if (target.optionId) searchParams.set("optionId", target.optionId);
  const deductionUrl = `/api/admin/pos/menu-deduction?${searchParams}`;
  const checkDeduction = canUseDeduction && base?.kind === "recipe" && Boolean(base.lines.length);
  const staleDeduction = deductionRead === "failed" || (Array.isArray(deductionRead)
    && deductionSnapshotKey(deductionRead) !== deductionSnapshotKey(snapshot.records));
  const invalidSelection = evaluated.lines.some((line) => selected.includes(line.inventoryItemId)
    && (!line.item?.isActive || (line.issue !== null && line.issue !== "missing_price")
      || compareDeductionLine(snapshot.active.find((row) => row.inventoryItemId === line.inventoryItemId), line, line.item) === "invalid"));
  const quantityOutOfRange = evaluated.lines.some((line) => selected.includes(line.inventoryItemId) && line.item?.isActive
    && line.managedQuantity !== null && deductionRecipeQuantity(line.quantity, line.unit, line.item) === null);
  const disabledDeduction = !dataCurrent ? deductionText.stale
    : !canUseDeduction ? (option || target.baseDetail ? variant.hold : deductionText.advancedOnly)
    : deductionStatus === "unknown" || staleDeduction ? deductionText.stale
    : !base || base.kind !== "recipe" || !base.lines.length || dirty || needsResave || superseded ? deductionText.notSaved
    : deductionRead === null ? deductionText.checkState
    : deductionRead === "missing" ? deductionText.unavailable
    : !selected.length ? deductionText.emptySelection
    : quantityOutOfRange ? deductionText.quantityRange
    : invalidSelection || excluded.some((line) => !line.id) || snapshot.lines.some((line) => line.active === false && selected.includes(line.inventoryItemId))
      ? deductionText.rejected : null;
  const deductionChange = !disabledDeduction && Array.isArray(deductionRead) && base ? {
    ...target, posItemId: menu.posItemId, productCode: menu.code, recipeId: base.id, recipeVersion: base.version,
    selected, excludeRowIds: excluded.map((line) => line.id!).toSorted((a, b) => a - b), before: deductionRead,
    confirmed: true,
  } : null;
  const deductionKey = deductionChange ? JSON.stringify(deductionChange) : null;
  const quantitiesOk = evaluated.lines.every((line) => Number.isFinite(line.quantity) && line.quantity > 0 && line.item);
  // A confirmation that there is no ingredient cost. Adding ingredients replaces it with an unverified recipe.
  const confirmed = base && base.kind !== "recipe" && !lines.length ? base : null;
  const canSave = dataCurrent && data.storage === "ready" && !busy && (dirty || needsResave) && quantitiesOk && (lines.length > 0 || base?.kind === "recipe");
  const historicallyVerified = Boolean(base?.verifiedAt) && base?.kind === "recipe" && !dirty && !needsResave;
  const verified = historicallyVerified && (!managedOption || Boolean(dataCurrent && preparationInfo?.verified));
  const priceChanged = historicallyVerified && !pricesAsVerified(base!, costs.itemById);
  const verifiable = !dirty && !superseded && Boolean(base) && !base?.verifiedAt && evaluated.total !== null;
  const canVerify = !managedOption && dataCurrent && verifiable && !busy && data.canVerify === true;
  const currentPreparation = Boolean(dataCurrent && preparationInfo?.current && !preparationUnconfirmed);
  const preparationPending = !currentPreparation || dirty || needsResave || superseded;
  const scopeState = scope ? preparation?.sources[scope] : null;
  const currentScopeRelation = Boolean(scope && currentPreparation && preparationInfo?.relationCurrent(scope));
  const canMeasure = !busy && !preparationPending && currentScopeRelation && scopeState?.canMeasure && data.canVerify === true;
  const preparationKey = scope && currentScopeRelation && scopeState?.verified && !preparationPending && selected.length
    ? JSON.stringify([preparation, scope, selected]) : null;
  const preparationLabel = (source: OptionSource) => {
    const state = preparation?.sources[source];
    if (preparationPending || !preparationInfo?.relationCurrent(source)) return prepText.review;
    if (state?.current) return prepText.prepared;
    return state?.verified && state.planVersion === null ? prepText.ready : prepText.review;
  };
  const changeScope = (next: OptionSource | "") => {
    setScope(next); setMeasurement(""); setChecked(false); setConfirmedChange(null);
  };
  // Offered only where it can be true: never for a set, nor where the stock links name an ingredient.
  const canBeNone = !managedOption && data.storage === "ready" && !superseded && !confirmed && !lines.length && !costs.isSet(menu.id)
    && Boolean(option || (!target.optionId && menu.options.length)) && !costs.namesIngredients(target.productId, target.optionId);

  useEffect(() => { const dialog = dialogRef.current; if (dialog && !dialog.open) dialog.showModal(); }, []);
  useEffect(() => {
    if (!checkDeduction) return;
    const controller = new AbortController();
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      void readDeduction(deductionUrl, controller.signal).then(
        (records) => { if (!controller.signal.aborted) setDeductionRead(records ?? "missing"); },
        () => { if (!controller.signal.aborted) setDeductionRead("failed"); },
      );
    });
    return () => controller.abort();
  }, [checkDeduction, deductionUrl, readRevision]);
  useEffect(() => {
    if (deductionRead === "failed" || Array.isArray(deductionRead)) onDeductionStale(target.productId, target.optionId, staleDeduction);
  }, [deductionRead, onDeductionStale, staleDeduction, target.optionId, target.productId]);
  // An on-screen keyboard covers the page without resizing it: keep the dialog, and its save button, above it.
  useEffect(() => {
    const view = window.visualViewport, dialog = dialogRef.current;
    if (!view || !dialog) return;
    const fit = () => {
      const covered = view.scale === 1 && window.innerHeight - view.height > 80;
      Object.assign(dialog.style, covered ? { top: `${view.offsetTop}px`, bottom: "auto", marginBlock: "0", maxHeight: `${view.height}px` }
        : { top: "", bottom: "", marginBlock: "", maxHeight: "" });
      if (covered && dialog.contains(document.activeElement)) document.activeElement!.scrollIntoView({ block: "nearest" });
    };
    view.addEventListener("resize", fit); view.addEventListener("scroll", fit);
    return () => { view.removeEventListener("resize", fit); view.removeEventListener("scroll", fit); };
  }, []);
  // The next thing to enter after picking an ingredient is its amount.
  useEffect(() => {
    if (addedRef.current) dialogRef.current?.querySelector<HTMLInputElement>(`[data-line="${addedRef.current}"] input[inputmode="decimal"]`)?.focus();
    addedRef.current = null;
  }, [lines]);
  useEffect(() => {
    if (!hasDraft) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasDraft]);

  const leave = (go: () => void) => { if (!busyRef.current && (!hasDraft || confirm(t.discard))) go(); };
  // A browser may close a dialog on a repeated Escape or back gesture without asking; the draft must survive that.
  // On the document, because focus is outside the dialog once the pressed button is disabled.
  useEffect(() => {
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); leave(onClose); } };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  });
  const reset = (recipe: CostRecipe | null) => { setBase(recipe); setLines(toDraft(recipe?.lines ?? [])); setNote(noteOf(recipe)); setChecked(false); setReason(""); setHistory(null); setSuperseded(false); setAmbiguousPaste(null); };
  const edit = (next: DraftLine[]) => { setLines(next); setChecked(false); setMessage(null); setAmbiguousPaste(null); };
  const update = (id: number, change: Partial<DraftLine>) => edit(lines.map((line) => (line.inventoryItemId === id ? { ...line, ...change } : line)));

  async function send(url: string, body: unknown): Promise<{ recipe?: CostRecipe; currentVersion?: number; status?: string; code?: string }> {
    try {
      const response = await fetchInventoryApi(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const result = await response.json();
      return response.ok && result.ok ? result : { code: response.status >= 500 && result.code !== "COST_STORAGE_MISSING" ? "LOST" : result.code ?? "DEFAULT" };
    } catch { return { code: "LOST" }; }
  }
  const showError = (code: string) => setMessage({ kind: "error", text: t.error[code] ?? t.error.DEFAULT,
    reload: ["COST_RECIPE_CONFLICT", "COST_RECIPE_INCOMPLETE", "COST_CHANGED", "COST_RECIPE_ITEM_NOT_FOUND", "COST_RECIPE_LINKED", "COST_RECIPE_NO_OPTIONS", "FORBIDDEN"].includes(code) });
  async function run(kind: "save" | "verify" | "reload" | "deduction", work: () => Promise<void>) {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(kind); setMessage(null);
    try { await work(); } finally { busyRef.current = false; setBusy(null); }
  }
  const submit = (kind: "save" | "verify", url: string, value: object, done: string | null = null) => run(kind, async () => {
    if (!dataCurrent) return;
    const content = { productId: target.productId, optionId: target.optionId, expectedVersion: base?.version ?? 0, ...value };
    const key = JSON.stringify([url, content]);
    if (requestRef.current?.content !== key) requestRef.current = { content: key, id: crypto.randomUUID() };
    const result = await send(url, { ...content, requestId: requestRef.current.id });
    if (!result.recipe) {
      if (managedOption) setPreparationUnconfirmed(true);
      onPreparationStale(menu.id, target.optionId);
      return showError(result.code ?? "DEFAULT");
    }
    requestRef.current = null;
    const { recipe, currentVersion = recipe.version } = result;
    reset(recipe);
    // This save did succeed, but it is no longer what the menu uses.
    if (currentVersion > recipe.version) {
      setSuperseded(true);
      if (managedOption) setPreparationUnconfirmed(true);
      onPreparationStale(menu.id, target.optionId);
      return setMessage({ kind: "error", text: t.superseded(recipe.version, currentVersion), reload: true });
    }
    setPreparationUnconfirmed(false);
    if (managedOption) setMeasurement("");
    onSaved(recipe);
    setMessage(result.status === "unchanged" ? { kind: "ok", text: t.unchanged, reload: needsResave } : { kind: "ok", text: done ?? t.saved(recipe.version) });
  });
  const save = () => canSave && submit("save", "/api/admin/pos/menu-costs", { note: note.trim(), lines: toInput(lines) });
  const saveDeduction = () => {
    if (!deductionChange || !deductionKey || confirmedChange !== deductionKey) return;
    void run("deduction", async () => {
      if (deductionRequest.current?.content !== deductionKey) {
        deductionRequest.current = { content: deductionKey, id: crypto.randomUUID() };
      }
      let result: { changed: boolean; records: DeductionMapping[] };
      try {
        const response = await fetchInventoryApi("/api/admin/pos/menu-deduction", {
          method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(8000),
          body: JSON.stringify({ ...deductionChange, requestId: deductionRequest.current.id }),
        });
        const body = await response.json();
        if (!response.ok || !body.ok || !Array.isArray(body.result?.records)) {
          if (body.code === "POS_DEDUCTION_RETRY" || response.status >= 500 && body.code !== "POS_DEDUCTION_UNAVAILABLE") {
            return setMessage({ kind: "error", text: deductionText.retrySave });
          }
          setConfirmedChange(null);
          setDeductionRead(body.code === "POS_DEDUCTION_UNAVAILABLE" ? "missing" : "failed");
          return setMessage({ kind: "error", reload: true, text: response.status === 409 ? deductionText.stale
            : body.code === "POS_DEDUCTION_UNAVAILABLE" ? deductionText.unavailable
            : body.code === "POS_RECIPE_QUANTITY_RANGE" ? deductionText.quantityRange : deductionText.rejected });
        }
        result = body.result;
      } catch {
        return setMessage({ kind: "error", text: deductionText.retrySave });
      }
      const savedText = result.changed ? deductionText.savedConnection : deductionText.unchangedConnection;
      deductionRequest.current = null;
      setConfirmedChange(null);
      setSelectionEdited(false);
      try {
        const fresh = await readDeduction(deductionUrl);
        if (fresh === null) throw new Error("Missing deduction snapshot after save");
        onDeduction(fresh);
        setDeductionRead(fresh);
        const currentIds = new Set(fresh.flatMap((record) => record.active && !record.archived ? record.rows.filter((row) => row.active).map((row) => row.inventoryItemId) : []));
        setSelection(new Set(lines.filter((line) => currentIds.has(line.inventoryItemId)).map((line) => line.inventoryItemId)));
        setMessage({ kind: "ok", text: deductionSnapshotKey(fresh) === deductionSnapshotKey(result.records)
          ? savedText : `${savedText} ${deductionText.latestChanged}` });
      } catch {
        setDeductionRead("failed");
        setMessage({ kind: "ok", text: `${savedText} ${deductionText.stale}`, reload: true });
      }
    });
  };
  const confirmNone = () => canBeNone && checked && reason.trim() && submit("verify", "/api/admin/pos/menu-costs/no-cost", { reason: reason.trim(), confirmed: true }, noneText.done);
  // Back to "not known": a new version without ingredients. The confirmation stays in the history.
  const revoke = () => { if (dataCurrent && confirmed && confirm(t.revokeConfirm)) void submit("save", "/api/admin/pos/menu-costs", { note: "", lines: [] }, t.revoked); };
  const verify = () => canVerify && checked && run("verify", async () => {
    const result = await send(`/api/admin/pos/menu-costs/${base!.id}`, { expectedVersion: base!.version, confirmed: true, shownCost: evaluated.total,
      shownPrices: evaluated.lines.map((line) => [line.inventoryItemId, line.item?.price ?? null]) });
    if (!result.recipe) return showError(result.code ?? "DEFAULT");
    onSaved(result.recipe); reset(result.recipe); setMessage({ kind: "ok", text: result.status === "already_verified" ? t.alreadyVerified : t.verified });
  });
  const submitPreparation: PreparationSubmit = async (action, change) => {
    if (!preparation || !dataCurrent || busyRef.current) return false;
    let succeeded = false;
    await run("deduction", async () => {
      const fields = { action, productId: menu.id, optionId: preparation.context.optionId };
      const expected = { ...preparation };
      delete expected.stale;
      const payload = action === "review" ? fields : { ...fields, ...change, expected, confirmed: true };
      const content = JSON.stringify(payload);
      if (action !== "review" && preparationRequest.current?.content !== content) {
        preparationRequest.current = { content, id: crypto.randomUUID() };
      }
      try {
        const response = await fetchInventoryApi("/api/admin/pos/option-preparation", {
          method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(8000),
          body: JSON.stringify({ ...payload, requestId: action === "review" ? undefined : preparationRequest.current?.id }),
        });
        const result = await response.json();
        if (!response.ok || !result.state) {
          setConfirmedChange(null); setChecked(false);
          onPreparation(null, preparation);
          setRetryPreparation(response.status >= 500 && response.status !== 503 && action !== "review" ? { action, change } : null);
          setMessage({ kind: "error", text: response.status === 409 ? prepText.conflict
            : response.status === 503 ? prepText.unavailable : response.status >= 500 ? prepText.retry : prepText.review });
          return;
        }
        const replayDrift = Object.hasOwn(result, "latest");
        const fresh = replayDrift ? result.latest : result.state;
        const verifiedRecipe = result.recipe && fresh?.context.recipeVersion === stored?.version ? result.recipe : undefined;
        onPreparation(fresh, preparation, verifiedRecipe);
        if (verifiedRecipe) { reset(verifiedRecipe); setMeasurement(""); }
        if (action === "prepare") setSelectionEdited(false);
        if (action === "review" && result.state.context.recipeVersion === (stored?.version ?? null)) {
          setPreparationUnconfirmed(false);
        }
        preparationRequest.current = null;
        setRetryPreparation(null);
        setConfirmedChange(null);
        setChecked(false);
        if (!fresh || !optionSnapshotMatches(fresh, stored, costs.recipeOf(menu.id, null))) {
          setMessage({ kind: "error", text: prepText.stale, reload: true });
        } else if (action !== "review") {
          setMessage({ kind: "ok", text: [result.changed ? prepText.saved : prepText.unchanged,
            replayDrift ? prepText.conflict : null].filter(Boolean).join(" ") });
        }
        succeeded = true;
      } catch {
        onPreparation(null, preparation);
        if (action !== "review") setRetryPreparation({ action, change });
        setMessage({ kind: "error", text: prepText.retry });
      }
    });
    return succeeded;
  };
  const [reloaded, setReloaded] = useState(false);
  const reload = () => { if (!hasDraft || confirm(t.discard)) void run("reload", async () => { if (await onReload()) setReloaded(true); else showError("DEFAULT"); }); };
  // The fresh data arrives through props; the draft then starts again from it.
  if (reloaded) {
    setReloaded(false); reset(stored); setSelection(initialSelection(stored)); setSelectionEdited(false);
    setPreparationUnconfirmed(false);
    setConfirmedChange(null); setDeductionRead(null); setReadRevision(readRevision + 1);
  }
  const loadHistory = () => run("reload", async () => {
    try {
      const response = await fetchInventoryApi(`/api/admin/pos/menu-costs/${base!.id}`, { cache: "no-store" });
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error();
      setHistory(body.versions);
    } catch { showError("DEFAULT"); }
  });

  const noneText = t.confirmNone[option ? "option" : "product"];
  const used = new Set(lines.map((line) => line.inventoryItemId));
  const keyword = normalizeVietnameseText(query);
  const activeItems = useMemo(() => data.inventory.filter((item) => item.isActive), [data.inventory]);
  const categories = useMemo(() => ingredientCategories(activeItems, part, lang).map((row) => ({ ...row, label: row.label || t.noCategory })), [activeItems, part, lang, t]);
  // Fresh data may no longer have the chosen category.
  const chosen = categories.find((row) => row.key === category) ?? null;
  const place = `${t.parts[part]} · ${chosen?.label ?? t.all}`;
  // In a category only what is filed there. Otherwise the chosen part, and with a search every part, the chosen one first.
  const found = adding ? activeItems.filter((item) => (chosen ? item.part === part && ingredientCategoryKey(item) === chosen.key : keyword || item.part === part)
    && normalizeVietnameseText(`${item.name ?? ""} ${item.nameVi ?? ""} ${item.code ?? ""} #${item.id}`).includes(keyword))
    .toSorted((a, b) => Number(b.part === part) - Number(a.part === part)) : [];
  const find = (text: string) => { setQuery(text); setShown(PAGE); };
  const go = (nextPart: string, nextCategory: string) => { setPart(nextPart); setCategory(nextCategory); setShown(PAGE); };
  const add = (item: CostInventoryItem) => {
    const metric = unitChoices(item).find((unit) => unit === "g" || unit === "ml");
    edit([...lines, { inventoryItemId: item.id, quantity: "", unit: metric ?? item.unit }]); find(""); setAdding(false); addedRef.current = item.id;
    if (managedOption) setSelection(new Set(selection).add(item.id));
  };

  // Copy sources: this menu's own stock link first, then recipes of the same category.
  const own = costs.mappingLines(target.productId, target.optionId);
  const sources = data.recipes.filter((recipe) => recipe.lines.length && recipe.id !== base?.id).map((recipe) => {
    const from = costs.menuById.get(recipe.productId);
    const optionName = recipe.optionId ? nameIn(from?.options.find((row) => row.id === recipe.optionId)?.name ?? recipe.optionId, lang) : null;
    const fromName = from ? [from.code ? `[${from.code}]` : "", menuTitle(from, lang)].filter(Boolean).join(" ") : `#${recipe.productId}`;
    return { key: String(recipe.id), label: [fromName, optionName].filter(Boolean).join(" · "), lines: recipe.lines, near: from?.category === menu.category };
  }).toSorted((a, b) => Number(b.near) - Number(a.near) || a.label.localeCompare(b.label));
  const copy = (key: string) => {
    const from = key === "own" ? own : sources.find((row) => row.key === key)?.lines;
    if (from && (!lines.length || confirm(t.copyConfirm))) edit(toDraft(from));
  };

  // The badge is about the recipe on this screen; the options below carry their own.
  const optionRows = optionOverview ? menuOptions(costs, menu) : [];
  const status = !option && ((policy && optionOverview) || cost.reason === "option_based" || cost.reason === "option_unconfirmed")
    ? menuStatus(costs, menu) : managedOption && dirty ? "draft" : cost.status;
  const recipeBadge = (value: typeof cost, badgeStatus: Parameters<typeof StatusBadge>[0]["status"] = value.status) => dataCurrent ? <StatusBadge status={badgeStatus} t={t} cost={value} />
    : <span className={styles.badge} data-status="unknown">{deductionText.recipeUnknown}</span>;
  const registration = (registered: number, total: number) => <small>{variant.registered} {registered}/{total}</small>;
  const openParent = () => leave(() => onOpen({ productId: menu.id, optionId: null }));
  const childWarnings = cost.children.flatMap((child) => {
    const linked = child.productId === null ? undefined : costs.menuById.get(child.productId);
    const state = linked && deduction.statusFor(linked);
    const label = linked?.code || child.code || child.name || "—";
    return child.issue ? [`${label} · ${variant.setIssues[child.issue]}`]
      : state && !["direct", "recipe", "ignored"].includes(state) ? [`${label} · ${deductionText.statuses[state]}`] : [];
  });

  // Two items can share a name. Code, part, category, package or unit tell them apart; where even these are
  // the same, the other name and the price are added and it is said. The number of an item is never shown.
  const describe = (item: CostInventoryItem, withPart = false) => [item.code, withPart && item.part ? t.parts[item.part] ?? item.part : null,
    ingredientCategoryKey(item) === NO_CATEGORY ? t.noCategory : ingredientCategoryLabel(item, lang), packageText(item) ?? item.unit].filter(Boolean).join(" · ");
  const lookOf = (item: CostInventoryItem) => `${itemName(item)}|${describe(item, true)}`;
  const looks = new Map<string, number>();
  for (const item of activeItems) looks.set(lookOf(item), (looks.get(lookOf(item)) ?? 0) + 1);
  const itemInfo = (item: CostInventoryItem, withPart = false) => ((looks.get(lookOf(item)) ?? 0) < 2 ? describe(item, withPart)
    : [describe(item, true), lang === "vi" ? item.name : item.nameVi, item.price ? won(item.price) : null, t.sameShown].filter(Boolean).join(" · "));
  const lineName = (id: number, item: CostInventoryItem | null) => (item ? itemName(item) : base?.lines.find((row) => row.inventoryItemId === id)?.itemName ?? "-");

  return (
    <dialog ref={dialogRef} className={styles.dialog} aria-label={name} onCancel={(event) => { event.preventDefault(); leave(onClose); }}
      onClose={() => { if (hasDraft || busyRef.current) dialogRef.current?.showModal(); else onClose(); }}>
      {/* That nothing is entered yet is said by the state and by the empty list. */}
      <header className={styles.dialogHeader}>
        <div>
          <h2>
            {menu.code ? (
              <span className={`${styles.menuCode} ${styles.headerCode}`} data-category-color={classifyMenu(menu.code).category}
                data-code-length={menu.code.length > 5 ? "long" : menu.code.length > 3 ? "medium" : undefined}>
                <span>{menu.code}</span>
              </span>
            ) : null}
            <span>{title}</span>
          </h2>
          <p className={styles.state}>
            {isSet ? <span>{deductionText.statuses.combo} · {t.price} {won(menu.price)}</span>
              : optionContainer ? <><span>{variant.optionRecipes}</span>{optionOverview && ["partly_verified", "verified", "needs_fix"].includes(status) ? recipeBadge(cost, status) : null}</>
                : <>{!option ? recipeBadge(cost, status) : null}<span>{option ? t.perOption : t.perUnit}</span></>}
          </p>
          {!readOnlyOverview && cost.reason && cost.reason !== "no_ingredients" && cost.reason !== "unmapped" ? <p className={styles.reason}>{t.reason[cost.reason]}</p> : null}
          {policy && (option || optionOverview) ? <p className={styles.reason}>{prepText.stopped}</p> : null}
        </div>
        <button type="button" className={styles.closeButton} aria-label={t.close} title={t.close} onClick={() => leave(onClose)}>
          <svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="M4 4l12 12M16 4L4 16" /></svg>
        </button>
      </header>

      <div className={styles.dialogBody}>
        {!dataCurrent ? <p className={styles.notice} role="status">{t.staleRead} <button type="button" className={styles.link} disabled={Boolean(busy)} onClick={reload}>{t.reload}</button></p> : null}
        {option || target.baseDetail ? (
          <section className={styles.variantHeading}>
            <button type="button" className={styles.link} onClick={openParent}>{t.backTo(title)}</button>
            <h3>{option ? name : variant.base}</h3>
            <div>{option ? <span>{optionContainer ? "" : "+"}{won(option.price)}</span> : <span>{t.perUnit}</span>}{recipeBadge(cost, status)}</div>
            {option && !optionContainer ? <p className={styles.hint}>{variant.addOn}</p> : null}
          </section>
        ) : null}
        {policy && (option || optionOverview) ? <aside className={styles.variantWarning} data-option-policy={policy}>
          <strong>{policy === "complete_drink" ? prepText.bar : ["B1", "B2", "B3"].includes(menu.code ?? "") ? prepText.half : prepText.increment}</strong>
          <p>{policy === "complete_drink" ? prepText.barHint : prepText.incrementHint}</p>
          {preparation?.policyHold ? <p>{prepText.policyHold}</p> : null}
        </aside> : null}
        {isSet ? (
          <section>
            <div className={styles.variantTitle}><h3>{t.children} · {cost.children.length}</h3>{registration(cost.children.filter((child) => child.cost?.recipe).length, cost.children.length)}</div>
            <ul className={styles.variantList} data-set-members>
              {cost.children.map((child, index) => {
                const linked = child.productId === null ? undefined : costs.menuById.get(child.productId);
                const code = linked?.code ?? child.code;
                const connection = linked && dataCurrent ? deduction.statusFor(linked) : "unknown";
                const content = <>
                  {code ? <span className={styles.menuCode} data-category-color={classifyMenu(code).category}><span>{code}</span></span> : null}
                  <span className={styles.variantLabel}><strong>{linked ? menuTitle(linked, lang) : nameIn(child.name, lang) || t.unknownChild}</strong>
                    <small>× {child.quantity === null ? "—" : child.quantity.toLocaleString("en-US", { maximumSignificantDigits: 21 })}</small>
                    <small>{child.issue ? variant.setIssues[child.issue] : deductionText.statuses[connection]}</small></span>
                  {child.cost ? recipeBadge(child.cost) : child.issue ? <span className={styles.issue}>{variant.review}</span> : null}
                </>;
                return <li key={index}>{linked && child.issue !== "nested" && linked.id !== menu.id
                  ? <button type="button" className={styles.variantRow} onClick={() => leave(() => onOpen({ productId: linked.id, optionId: null }))}>{content}<span aria-hidden="true">›</span></button>
                  : <div className={styles.variantRow}>{content}</div>}</li>;
              })}
            </ul>
            {childWarnings.length ? <div className={styles.variantWarning}><strong>{variant.review}</strong><ul>{childWarnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul></div> : null}
          </section>
        ) : optionOverview ? null : (
          <section className={styles.ingredientsSection}>
            <div className={styles.sectionHead}>
              <h3>{t.ingredients.beforeCount}<strong>{lines.length}</strong>{t.ingredients.afterCount}</h3>
              <button type="button" className={styles.addButton} aria-expanded={adding} disabled={Boolean(busy)} onClick={() => { setAdding(!adding); find(""); }}>
                {adding ? <>{t.addOpen}<Icon d="M3 10l5-5 5 5" /></> : t.add}
              </button>
            </div>
            {adding ? (
              <div className={styles.addPanel} data-add>
                <div className={`${styles.menuParts} ${styles.ingredientParts}`} role="group" aria-label={t.part}>
                  {INVENTORY_PART_VALUES.map((value) => (
                    <button key={value} type="button" aria-pressed={part === value} data-item-part={value} onClick={() => go(value, "all")}
                      style={part === value ? { background: PART_META[value].color } : undefined}>{PART_META[value].emoji} {t.parts[value]}</button>
                  ))}
                </div>
                <div key={part} className={`${styles.categories} ${styles.menuCategories}`} role="group" aria-label={t.category}>
                  {[{ key: "all", label: t.all, count: activeItems.filter((item) => item.part === part).length }, ...categories].map((row) => (
                    <button key={row.key} type="button" aria-pressed={(chosen?.key ?? "all") === row.key} data-item-category={row.key}
                      onClick={(event) => { go(part, row.key); event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" }); }}>{row.label}<b>{row.count}</b></button>
                  ))}
                </div>
                <div className={styles.search}>
                  <svg className={styles.searchIcon} width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                    <circle cx="10.5" cy="10.5" r="6.5" /><path d="m15.5 15.5 5 5" />
                  </svg>
                  <input type="search" value={query} onChange={(event) => find(event.target.value)} placeholder={t.ingredientSearchPlaceholder} aria-label={t.addSearch} />
                </div>
                <p className={styles.scope}>
                  <span data-scope>{keyword && !chosen ? t.everyPart : place} <b>{found.length}</b></span>
                  {chosen ? <button type="button" className={styles.link} data-scope-reset onClick={() => go(part, "all")}>{t.showAll}</button> : null}
                </p>
                <ul className={styles.results}>
                  {found.slice(0, shown).map((item) => (
                    <li key={item.id}>
                      <button type="button" disabled={used.has(item.id) || Boolean(busy)} onClick={() => add(item)} data-item={item.id} data-added={used.has(item.id) || undefined}>
                        <span><strong>{itemName(item)}</strong><small>{itemInfo(item, Boolean(keyword) && !chosen)}</small></span>
                        <span className={styles.mark}>{used.has(item.id) ? t.added : item.price ? null : t.issue.missing_price}<Icon d={used.has(item.id) ? "M3 8.5l3.5 3.5L13 4.5" : "M8 3v10M3 8h10"} /></span>
                      </button>
                    </li>
                  ))}
                  {found.length > shown ? <li><button type="button" className={styles.more} data-more onClick={() => setShown(shown + MORE)}>{t.more(found.length - shown)}</button></li> : null}
                  {!found.length ? <li className={styles.hint}>{t.noItems}</li> : null}
                </ul>
              </div>
            ) : null}
            {lines.length ? (
              <ul className={styles.lines}>
                {evaluated.lines.map((line, index) => {
                  const { item } = line, draft = lines[index], label = lineName(line.inventoryItemId, item);
                  const quantity = quantityFocus === line.inventoryItemId && !busy ? draft.quantity : displayQuantity(draft.quantity);
                  return (
                    <li key={line.inventoryItemId} data-line={line.inventoryItemId} data-issue={line.issue ?? ""}>
                      <div className={styles.lineName}>
                        <strong>{label}</strong>
                        {item ? <small>{itemInfo(item)}</small> : null}
                        {!special ? <label className={styles.deductionCheck}>
                          <input type="checkbox" aria-label={`${managedOption ? prepText.include : deductionText.include} · ${label}`} checked={selection.has(line.inventoryItemId)}
                            disabled={Boolean(busy) || (!managedOption && deductionStatus === "unknown") || !item?.isActive}
                            onChange={(event) => {
                              const next = new Set(selection);
                              if (event.target.checked) next.add(line.inventoryItemId);
                              else next.delete(line.inventoryItemId);
                              setSelection(next);
                              setSelectionEdited(true);
                            }} />
                          {managedOption ? prepText.include : deductionText.include}
                        </label> : null}
                      </div>
                      <div className={styles.lineInput} data-wide-quantity={quantity.length > (managedOption ? 7 : 9) || undefined}>
                        <input inputMode="decimal" value={quantity} disabled={Boolean(busy)} placeholder={t.quantity} aria-label={`${t.quantity} ${label}`}
                          onFocus={() => setQuantityFocus(line.inventoryItemId)} onBlur={() => setQuantityFocus(null)}
                          onChange={(event) => update(line.inventoryItemId, { quantity: event.target.value })}
                          onPaste={(event) => {
                            const { value, selectionStart, selectionEnd } = event.currentTarget;
                            const pasted = event.clipboardData.getData("text");
                            const next = value.slice(0, selectionStart ?? 0) + pasted + value.slice(selectionEnd ?? value.length);
                            if (/^\d{1,3},\d{3}$/.test(next.trim())) {
                              // A single comma can mean a decimal or thousands. Keep the previous value.
                              event.preventDefault();
                              setAmbiguousPaste(line.inventoryItemId);
                            } else if (/^\d{1,3}(?:,\d{3})+(?:\.\d{0,4})?$/.test(next.trim())) {
                              event.preventDefault();
                              update(line.inventoryItemId, { quantity: next.trim().replaceAll(",", "") });
                            }
                          }} />
                        <select value={draft.unit} disabled={Boolean(busy)} aria-label={`${t.unit} ${label}`} onChange={(event) => update(line.inventoryItemId, { unit: event.target.value })}>
                          {item && isUnitChoice(item, draft.unit) && unitChoices(item).includes(draft.unit) ? null : <option value={draft.unit}>{draft.unit}</option>}
                          {(item ? unitChoices(item) : []).map((unit) => <option key={unit} value={unit}>{unit}</option>)}
                        </select>
                      </div>
                      <button type="button" className={styles.remove} disabled={Boolean(busy)} onClick={() => edit(lines.filter((row) => row.inventoryItemId !== line.inventoryItemId))} aria-label={`${t.remove} ${label}`}>×</button>
                      {line.issue ? <p className={styles.issue}>{t.issue[line.issue]}</p> : null}
                      {ambiguousPaste === line.inventoryItemId ? <p className={styles.issue} role="status">{t.ambiguousQuantity}</p> : null}
                    </li>
                  );
                })}
              </ul>
            ) : adding ? null : <p className={styles.empty}>{t.noIngredients}</p>}
          </section>
        )}

        {optionOverview ? (
          <section>
            {!optionContainer ? <>
              <div className={styles.variantTitle}><h3>{variant.base}</h3></div>
              <button type="button" className={styles.variantRow} aria-label={variant.base}
                onClick={() => leave(() => onOpen({ productId: menu.id, optionId: null, baseDetail: true }))}>
                <span className={styles.variantLabel}><strong>{title}</strong><small>{deductionText.statuses[dataCurrent ? snapshot.status : "unknown"]}</small></span>
                {recipeBadge(cost)}<span aria-hidden="true">›</span>
              </button>
            </> : null}
            <div className={styles.variantTitle}><h3>{optionContainer ? variant.optionRecipes : variant.options} · {optionRows.length}</h3>
              {registration(optionRows.filter(({ cost }) => cost.recipe).length, optionRows.length)}</div>
            <ul className={styles.variantList} data-option-rows>
              {optionRows.map((row) => (
                <li key={row.option.id}><button type="button" className={styles.variantRow} aria-label={`${t.open} ${nameIn(row.option.name, lang)}`}
                  onClick={() => leave(() => onOpen({ productId: menu.id, optionId: row.option.id }))}>
                  <span className={styles.variantLabel}><strong>{nameIn(row.option.name, lang)}</strong>
                    <small>{optionContainer ? "" : "+"}{won(row.option.price)}</small>
                    <small>{dataCurrent && deduction.target(menu, row.option.id).mapping?.type === "recipe" && deduction.target(menu, row.option.id).active.length === 0
                      ? variant.emptyConnection : deductionText.statuses[dataCurrent ? deduction.statusFor(menu, row.option.id) : "unknown"]}</small>
                    {dataCurrent && (row.cost.total !== null || row.cost.known > 0) ? <CostValue cost={row.cost} t={t} /> : null}</span>
                  {recipeBadge(row.cost)}<span aria-hidden="true">›</span>
                </button>
                </li>
              ))}
            </ul>
            {dataCurrent && (deductionStatus === "review" || deduction.hasStaleOptions(menu)) ? <div className={styles.variantWarning}>
              <strong>{variant.review}</strong>{deduction.hasStaleOptions(menu) ? <p>{variant.historical}</p> : null}
            </div> : null}
          </section>
        ) : null}

        {preparation && deduction.hasStaleOptions(menu) ? <aside className={styles.variantWarning}>
          <strong>{variant.review}</strong><p>{variant.historical}</p>
        </aside> : null}
        {preparation ? <OptionRelation state={preparation} lang={lang} mayApprove={data.canApproveOptionRelations === true}
          disabled={!dataCurrent || Boolean(busy || retryPreparation)} submit={submitPreparation} onDirty={setRelationDirty}
          relationCurrent={(source) => Boolean(dataCurrent && preparationInfo?.relationCurrent(source))} /> : null}
        {retryPreparation ? <button type="button" className={styles.secondary} disabled={Boolean(busy) || !dataCurrent}
          onClick={() => void submitPreparation(retryPreparation.action, retryPreparation.change)}>{prepText.retrySame}</button> : null}
        {managedOption && stored?.kind === "recipe" && stored.lines.length > 0 ? (
          <section className={styles.noCost} data-verify>
            <h3>{t.verifySection}</h3>
            {preparation ? <PreparationSourceSelect scope={scope} lang={lang} disabled={Boolean(busy || retryPreparation)} onChange={changeScope} /> : null}
            {historicallyVerified ? <p className={styles.hint}>{prepText.historical}<br />
              {t.verifiedBy(base!.verifiedBy ?? "", at(base!.verifiedAt!), won(base!.verifiedUnitCost ?? 0))}
              {priceChanged ? <><br /><strong data-price-changed>{t.priceChanged}</strong></> : null}</p> : null}
            {currentScopeRelation && scopeState?.verified && !preparationPending ? <p className={styles.hint}>{prepText.verifiedDone}</p>
              : canMeasure && preparation && scope ? <>
                <PreparationMaterials items={preparation.context.materials} lang={lang} />
                <label className={styles.field}>{prepText.verifyEvidence}
                  <input maxLength={1000} value={measurement} onChange={(event) => { setMeasurement(event.target.value); setChecked(false); }} />
                </label>
                <label className={styles.check}><input type="checkbox" checked={checked}
                  onChange={(event) => setChecked(event.target.checked)} />{prepText.measured}</label>
                <button type="button" className={styles.secondary} disabled={!checked || measurement.trim().length < 12 || evaluated.total === null}
                  onClick={() => void submitPreparation("verify", { ...OPTION_SOURCES[scope], evidence: measurement.trim(), policy,
                    measuredItems: preparation.context.materials, prices: evaluated.lines
                      .map((line) => [line.inventoryItemId, line.item?.price ?? null] as const).toSorted((a, b) => a[0] - b[0]) })}>{t.verify}</button>
              </> : <p className={styles.hint}>{!preparation ? prepText.unavailable : !currentPreparation ? prepText.stale : prepText.review}</p>}
            {preparation && preparationUnconfirmed ? <button type="button" className={styles.link} disabled={!dataCurrent || Boolean(busy)}
              onClick={() => void submitPreparation("review", {})}>{prepText.refresh}</button> : null}
          </section>
        ) : null}
        {!managedOption && !readOnlyOverview && (verified || canVerify || (lines.length && !superseded && (verifiable || data.canVerify))) ? (
          <section className={styles.noCost} data-verify>
            <h3>{t.verifySection}</h3>
            {verified ? <p className={styles.hint}>{t.verifiedBy(base!.verifiedBy ?? "", at(base!.verifiedAt!), won(base!.verifiedUnitCost ?? 0))}<br />{priceChanged ? <><strong data-price-changed>{t.priceChanged}</strong><br /></> : null}{t.reverify}</p>
              : canVerify ? <>
                <label className={styles.check}><input type="checkbox" checked={checked} onChange={(event) => setChecked(event.target.checked)} /> {t.verifyCheck}</label>
                <button type="button" className={styles.secondary} disabled={!checked || Boolean(busy)} onClick={() => void verify()}>{t.verify}</button>
              </> : <p className={styles.hint}>{busy === "verify" ? t.verifying : verifiable && !data.canVerify ? t.verifierOnly : t.verifyHint}</p>}
          </section>
        ) : null}

        <details className={styles.fold} data-fold="cost">
          <summary>{option ? t.costDetail : t.info} {optionContainer && optionOverview ? <small>{cost.level === "by_option" ? t.level.by_option : variant.perOption}</small>
            : <CostValue cost={cost} t={t} caption={dirty ? t.savedBasis : optionRows.length ? t.baseCost : undefined} />}</summary>
          {option ? null : (
            <dl className={styles.info} data-info>
              <div><dt>{t.posName}</dt><dd>{menu.name}</dd></div>
              {menu.options.length ? <div><dt>{t.options}</dt><dd>{t.optionProgress(optionRows.filter((row) => row.cost.status === "verified").length, menu.options.length)}</dd></div> : null}
              <div><dt>{t.price}</dt><dd>{menu.price > 0 ? won(menu.price) : menu.options.length ? t.optionPrice : t.free}</dd></div>
            </dl>
          )}
          {t.basis[cost.basis] ? <p className={styles.hint}>{t.basis[cost.basis]}</p> : null}
          {lines.length ? (
            <ul className={styles.costLines}>
              {evaluated.lines.map((line) => (
                <li key={line.inventoryItemId} data-cost-line={line.inventoryItemId}>
                  <span><strong>{lineName(line.inventoryItemId, line.item)}</strong>
                    <small>{[line.item?.code, [Number.isFinite(line.quantity) ? `${amount(line.quantity)} ${line.unit}` : null,
                      line.item && line.managedQuantity !== null && metricOf(line.unit) && line.unit !== line.item.unit ? t.converted(`${amount(line.managedQuantity)} ${line.item.unit}`) : null].filter(Boolean).join(" ")].filter(Boolean).join(" · ")}</small>
                    {line.item?.price ? <small>{t.unitPrice(won(line.item.price), line.item.unit)} · {line.item.priceDate ? t.priceDate(line.item.priceDate) : t.noPriceDate}</small> : null}</span>
                  <strong>{line.cost === null ? "-" : won(line.cost)}</strong>
                </li>
              ))}
            </ul>
          ) : null}
        </details>
        {!isSet && confirmed && confirmed.kind !== "recipe" ? (
          <section className={styles.noCost} data-none="confirmed">
            <h3>{t.kind[confirmed.kind]}</h3>
            <p className={styles.hint}>{t.confirmedBy(confirmed.verifiedBy ?? "", at(confirmed.verifiedAt!))}<br />{t.reasonLine(confirmed.note ?? "")}<br />{t.reverify}</p>
            {superseded ? null : <button type="button" className={styles.link} disabled={!dataCurrent || Boolean(busy)} onClick={revoke}>{t.revoke}</button>}
          </section>
        ) : canBeNone ? (
          <details className={styles.fold} data-none="open">
            <summary>{noneText.title}</summary>
            <p className={styles.hint}>{noneText.hint}</p>
            {data.canVerify ? <>
              <label className={styles.field}>{t.confirmReason}
                <input value={reason} maxLength={500} disabled={Boolean(busy)} onChange={(event) => { setReason(event.target.value); setChecked(false); }} />
              </label>
              <label className={styles.check}><input type="checkbox" checked={checked} disabled={Boolean(busy)} onChange={(event) => setChecked(event.target.checked)} /> {noneText.check}</label>
              <button type="button" className={styles.secondary} disabled={!dataCurrent || !checked || !reason.trim() || Boolean(busy)} onClick={() => void confirmNone()}>{busy === "verify" ? t.verifying : t.confirm}</button>
            </> : <p className={styles.hint}>{t.verifierOnly}</p>}
          </details>
        ) : null}

        {!readOnlyOverview && (own.length || sources.length) ? (
          <details className={styles.fold} data-fold="copy">
            <summary>{t.copy}</summary>
            <label className={styles.field}>{t.copyPlaceholder}
              <select value="" disabled={Boolean(busy)} onChange={(event) => copy(event.target.value)}>
                <option value="">{t.copyPlaceholder}</option>
                {own.length ? <option value="own">{t.copyOwn}</option> : null}
                {sources.map((source) => <option key={source.key} value={source.key}>{source.label}</option>)}
              </select>
            </label>
          </details>
        ) : null}
        {isSet || confirmed || optionOverview ? null : (
          <details className={styles.fold} data-fold="note">
            <summary>{t.note} <small>{note}</small></summary>
            <input className={styles.noteInput} value={note} maxLength={500} disabled={Boolean(busy)} aria-label={t.note} onChange={(event) => { setNote(event.target.value); setChecked(false); }} />
          </details>
        )}
        {base && !isSet ? (
          history ? (
            <details className={`${styles.fold} ${styles.history}`} open>
              <summary>{t.history}</summary>
              <ul>
                {history.map((version) => (
                  <li key={version.version}>
                    <strong>{t.version(version.version)}</strong> {t.savedBy(version.savedBy, at(version.savedAt))}
                    {version.kind !== "recipe" ? <span> · {t.confirmedBy(version.verifiedBy ?? "", at(version.verifiedAt!))}</span>
                      : version.verifiedAt ? <span> · {t.verifiedBy(version.verifiedBy ?? "", at(version.verifiedAt), won(version.verifiedUnitCost ?? 0))}</span> : null}
                    <small>{version.lines.length ? version.lines.map((line) => `${line.itemName ?? "-"} #${line.inventoryItemId} ${amount(line.quantity)}${line.unit}${line.verifiedUnitPrice && line.verifiedManagedQuantity
                      ? ` ${t.basisLine(amount(line.verifiedManagedQuantity), line.itemUnit, won(line.verifiedUnitPrice), won(line.verifiedCost ?? 0))}` : ""}`).join(", ") : version.kind === "recipe" ? t.cleared : t.kind[version.kind]}{version.note ? ` · ${version.note}` : ""}</small>
                  </li>
                ))}
              </ul>
            </details>
          ) : (
            <button type="button" className={styles.historyButton} disabled={Boolean(busy)} onClick={() => void loadHistory()}>
              {t.history} <small>{t.version(base.version)}</small>
            </button>
          )
        ) : null}

        {isSet ? <p className={styles.hint}>{t.setNotice}</p> : null}
        {managedOption && dataCurrent && !preparationUnconfirmed && !superseded && busy !== "save" && stored?.kind === "recipe" && stored.lines.length > 0 ? (
          <section className={`${styles.noCost} ${styles.preparationCard}`} data-option-preparation data-ready={Boolean(preparationKey) || undefined}>
            <div className={styles.variantTitle}><h3>{prepText.title}</h3>
              <strong>{scope ? preparationLabel(scope) : prepText.review}</strong></div>
            <p className={styles.preparationStopped}>{prepText.stopped}</p>
            {preparation?.context.materials.some((item) => !item.usable) ? <p className={styles.deductionNotice} data-deduction-review>{prepText.materialWarning}</p> : null}
            <dl className={styles.preparationFacts}>
              {(Object.keys(OPTION_SOURCES) as OptionSource[]).map((source) => {
                const relationCurrent = preparationInfo?.relationCurrent(source);
                return <Fragment key={source}>
                  <dt>{optionSourceLabel(source, lang)}</dt>
                  <dd data-preparation-source={source}>{relationCurrent ? prepText.approved : prepText.review} · {preparationLabel(source)}</dd>
                </Fragment>;
              })}
              <dt>{prepText.materials}</dt><dd>{selected.length} / {stored.lines.length}</dd>
            </dl>
            {!preparation ? <p className={styles.hint}>{prepText.unavailable}</p> : <>
              <PreparationSourceSelect scope={scope} lang={lang} disabled={Boolean(busy || retryPreparation)} onChange={changeScope} />
              <button type="button" className={styles.link} disabled={Boolean(busy)} onClick={() => void submitPreparation("review", {})}>{prepText.refresh}</button>
              <details className={styles.fold}><summary>{prepText.evidence}</summary>
                <dl className={styles.preparationFacts}>
                  <dt>{prepText.parentId}</dt><dd>{preparation.context.posId}</dd>
                  <dt>{prepText.optionId}</dt><dd>{preparation.context.optionId}</dd>
                  <dt>{prepText.rawId}</dt><dd>{scopeState?.relationship.rawId ?? (scope === "pos" ? preparation.observedRawId : null) ?? "–"}</dd>
                  <dt>{prepText.version}</dt><dd>{scopeState?.relationship.version ?? "–"}</dd>
                  <dt>{prepText.evidence}</dt><dd>{scopeState?.relationship.evidence ?? "–"}</dd>
                </dl>
              </details>
              {preparationKey ? <details className={styles.fold}>
                <summary>{prepText.comparison}</summary>
                <h4>{prepText.before}</h4><PreparationMaterials items={preparation.plan?.materials ?? []} lang={lang} />
                <h4>{prepText.after}</h4><PreparationMaterials items={preparation.context.materials.filter((item) => selected.includes(item.itemId))} lang={lang} />
                <label className={styles.check}><input type="checkbox" checked={confirmedChange === preparationKey}
                  disabled={Boolean(busy)} onChange={(event) => setConfirmedChange(event.target.checked ? preparationKey : null)} />{prepText.confirm}</label>
              </details> : null}
            </>}
            <div className={styles.preparationActions}>
              <button type="button" className={styles.secondary} disabled={!scope || !preparationKey || confirmedChange !== preparationKey || Boolean(busy)}
                onClick={() => scope && void submitPreparation("prepare", { ...OPTION_SOURCES[scope], itemIds: selected })}>{prepText.save}</button>
              <button type="button" className={styles.link} onClick={() => leave(onAdvanced)}>{prepText.advanced}</button>
            </div>
          </section>
        ) : null}
        {!managedOption ? <MenuDeductionSummary showCard={dataCurrent && !readOnlyOverview && stored?.kind === "recipe" && stored.lines.length > 0} snapshot={snapshot} status={staleDeduction ? "unknown" : deductionStatus}
          draft={draftDeduction}
          ingredients={special || readOnlyOverview ? -1 : lines.length} dirty={selectionEdited} recipeVersion={base?.version ?? null}
          recipeDirty={dirty || superseded || needsResave} itemById={costs.itemById}
          nameOf={(_, item) => item ? itemName(item) : deductionText.itemMissing}
          text={deductionText} onAdvanced={() => leave(onAdvanced)} busy={Boolean(busy)}
          disabledReason={disabledDeduction} confirmed={deductionKey !== null && confirmedChange === deductionKey}
          saving={busy === "deduction"} onConfirm={(value) => setConfirmedChange(value ? deductionKey : null)} onSave={saveDeduction}
          reload={staleDeduction && !message?.reload ? { label: t.reload, run: reload } : undefined} /> : null}
      </div>

      {readOnlyOverview ? (
        <footer className={styles.dialogFooter}>
          {message ? <p role={message.kind === "error" ? "alert" : "status"} className={message.kind === "error" ? styles.error : styles.notice}>{message.text}
            {message.reload ? <> <button type="button" className={styles.link} onClick={reload}>{t.reload}</button></> : null}</p> : null}
          <div className={`${styles.total} ${styles.variantTotal}`}><span>{isSet ? variant.setTotal : t.total}</span>
            {optionContainer ? <strong data-total>{cost.level === "by_option" ? t.level.by_option : variant.perOption}</strong>
              : cost.total === null ? <strong data-total>{cost.known > 0 ? `${variant.partial} ${won(cost.known)}` : variant.unavailable}</strong>
              : <strong data-total>{won(cost.total)}</strong>}
          </div>
        </footer>
      ) : (
        <footer className={styles.dialogFooter}>
          {message ? <p role={message.kind === "error" ? "alert" : "status"} className={message.kind === "error" ? styles.error : styles.notice}>{message.text}
            {message.reload ? <> <button type="button" className={styles.link} onClick={reload}>{t.reload}</button></> : null}</p> : null}
          {data.storage === "missing" ? <p className={styles.notice}>{t.error.COST_STORAGE_MISSING}</p> : null}
          <div className={styles.total}>
            <span>{t.total}<small>{evaluated.total !== null || !lines.length ? [evaluated.total === null ? null : t.level[!verified ? "estimate" : priceChanged ? "current" : "verified"],
              evaluated.oldestPriceDate ? t.asOf(evaluated.oldestPriceDate) : t.currentPrice].filter(Boolean).join(" · ") : t.partialTotal(evaluated.issueCount)}</small></span>
            <strong data-total={evaluated.total === null && cost.basis !== "no_extra_cost" ? "partial" : "complete"}>{confirmed && !superseded ? cost.basis === "no_extra_cost" ? won(0) : cost.level === "by_option" ? t.level.by_option : "—" : evaluated.total !== null ? won(evaluated.total) : evaluated.known > 0 ? `(${won(evaluated.known)})` : "—"}</strong>
            <button type="button" className={styles.primary} disabled={!canSave} onClick={() => void save()}>{busy === "save" ? t.saving : t.save}</button>
          </div>
        </footer>
      )}
    </dialog>
  );
}
