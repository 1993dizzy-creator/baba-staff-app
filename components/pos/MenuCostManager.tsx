"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Container from "@/components/Container";
import LoadingState from "@/components/LoadingState";
import MenuCostEditor, { type CostTarget } from "@/components/pos/MenuCostEditor";
import { StatusBadge, won } from "@/components/pos/MenuCostParts";
import { PART_META } from "@/lib/common/parts";
import { fetchInventoryApi } from "@/lib/inventory/client-auth";
import { normalizeVietnameseText } from "@/lib/inventory/normalize";
import { useLanguage } from "@/lib/language-context";
import { createMenuCosts, menuStatus, type CostRecipe, type DeductionMapping, type MenuCostData, type MenuStatus } from "@/lib/pos/menu-cost";
import { compareDeductionLine, createMenuDeduction, DEDUCTION_STATUSES, type DeductionStatus } from "@/lib/pos/menu-deduction";
import { classifyMenu, defaultMenuPart, MENU_CATEGORIES, MENU_PARTS, menuTitle, UNCLASSIFIED, type MenuPart } from "@/lib/pos/menu-part";
import { getUser } from "@/lib/supabase/auth";
import { menuCostText, menuDeductionText } from "@/lib/text/menu-cost";
import styles from "./MenuCost.module.css";

type RecipeStatus = Exclude<MenuStatus, "excluded"> | "unknown";
const STATUSES: RecipeStatus[] = ["none", "draft", "needs_fix", "partly_verified", "verified", "unknown"];

export default function MenuCostManager({ active, onAdvanced }: { active: boolean; onAdvanced: (target?: CostTarget) => void }) {
  const { lang } = useLanguage();
  const t = menuCostText[lang];
  const d = menuDeductionText[lang];
  const [data, setData] = useState<MenuCostData | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [part, setPart] = useState<MenuPart>(() => defaultMenuPart(getUser()?.part));
  const [category, setCategory] = useState("all");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<RecipeStatus | "all">("all");
  const [deductionFilter, setDeductionFilter] = useState<DeductionStatus | "all">("all");
  const [sort, setSort] = useState<"amount" | "quantity" | "code">("code");
  const [filtering, setFiltering] = useState(false);
  const filterRef = useRef<HTMLButtonElement>(null);
  const [target, setTarget] = useState<CostTarget | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<Map<number, Set<string | null>>>(() => new Map());
  const request = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setRefreshing(true);
    try {
      const response = await fetchInventoryApi("/api/admin/pos/menu-costs", {
        cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      }, () => !controller.signal.aborted);
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error(body.code);
      if (controller.signal.aborted) return false;
      setData(body.data);
      setUnconfirmed(new Map());
      setFailed(false);
      return true;
    } catch {
      if (!controller.signal.aborted) setFailed(true);
      return false;
    } finally {
      if (!controller.signal.aborted) setRefreshing(false);
    }
  }, []);
  useEffect(() => {
    if (!active) return;
    const start = window.setTimeout(() => void load(), 0);
    return () => { window.clearTimeout(start); request.current?.abort(); };
  }, [active, load]);

  const costs = useMemo(() => (data ? createMenuCosts(data) : null), [data]);
  const deduction = useMemo(() => data && createMenuDeduction(failed || refreshing ? { ...data, deductionLegacyCodes: undefined } : data), [data, failed, refreshing]);
  const markUnconfirmed = useCallback((productId: number, optionId: string | null, stale: boolean) => {
    setUnconfirmed((current) => {
      const options = new Set(current.get(productId));
      if (options.has(optionId) === stale) return current;
      if (stale) options.add(optionId);
      else options.delete(optionId);
      const next = new Map(current);
      if (options.size) next.set(productId, options);
      else next.delete(productId);
      return next;
    });
  }, []);
  // The POS name and both languages stay searchable, whichever is on screen.
  const rows = useMemo(() => costs && data && deduction ? data.menus.map((menu) => {
    const status = menuStatus(costs, menu);
    const recipeDiff = [null, ...menu.options.map((option) => option.id)].some((optionId) => {
      const recipe = costs.recipeOf(menu.id, optionId), connection = deduction.target(menu, optionId);
      return connection.status === "recipe" && recipe?.kind === "recipe" && connection.active.some((row) =>
        compareDeductionLine(row, recipe.lines.find((line) => line.inventoryItemId === row.inventoryItemId), costs.itemById.get(row.inventoryItemId)) !== "unchanged");
    });
    return {
      menu, title: menuTitle(menu, lang), ...classifyMenu(menu.code), cost: costs.evaluate(menu.id),
      status: data.storage === "missing" || failed || refreshing ? "unknown" as const : status === "excluded" ? "none" as const : status,
      deductionStatus: unconfirmed.has(menu.id) ? "unknown" as const : deduction.statusFor(menu),
      recipeDiff: !unconfirmed.has(menu.id) && recipeDiff, showCostWarning: status !== "none", sale: costs.saleOf(menu),
      text: normalizeVietnameseText([menu.name, menuTitle(menu, "ko"), menuTitle(menu, "vi"), menu.nameVi, menu.code, menu.category].filter(Boolean).join(" ")),
    };
  }) : [], [costs, data, deduction, failed, refreshing, lang, unconfirmed]);
  const keyword = normalizeVietnameseText(search);
  const inPart = rows.filter((row) => row.part === part);
  const inCategory = inPart.filter((row) => category === "all" || row.category === category);
  const matches = rows.filter((row) => (filter === "all" || row.status === filter)
    && (deductionFilter === "all" || row.deductionStatus === deductionFilter) && row.text.includes(keyword));
  const visible = matches.filter((row) => row.part === part && (category === "all" || row.category === category)).toSorted((a, b) =>
    (sort === "code" ? 0 : (b.sale?.[sort] ?? 0) - (a.sale?.[sort] ?? 0))
    || (a.menu.code ?? "").localeCompare(b.menu.code ?? "", "en", { numeric: true }) || a.menu.id - b.menu.id);
  // A search looks at the chosen part only, so what it finds elsewhere is pointed out.
  const elsewhere = keyword ? MENU_PARTS.map((value) => ({ value, count: matches.filter((row) => row.part === value).length }))
    .filter(({ value, count }) => count > (value === part ? visible.length : 0)) : [];
  const categories = ["all", ...MENU_CATEGORIES[part], ...(inPart.some((row) => row.category === UNCLASSIFIED) ? [UNCLASSIFIED] : [])];
  const selectPart = (value: MenuPart) => { setPart(value); setCategory("all"); };
  const selectFilter = (value: typeof filter) => { setFilter(value); setFiltering(false); filterRef.current?.focus(); };
  const recipeLabel = (value: RecipeStatus) => value === "unknown" ? d.recipeUnknown : t.statusShort[value];
  const categoryName = (value: string) => (value === "all" ? t.all : value === UNCLASSIFIED ? t.categories[value] : `${value} ${t.categories[value]}`);
  // An answer can arrive late: it never replaces a newer version.
  const saveRecipe = (recipe: CostRecipe) => setData((current) => current && {
    ...current, recipes: current.recipes.some((row) => row.id === recipe.id && row.version > recipe.version)
      ? current.recipes : [...current.recipes.filter((row) => row.id !== recipe.id), recipe],
  });
  const updateDeduction = (target: CostTarget, records: DeductionMapping[]) => setData((current) => current && {
    ...current, mappings: [...current.mappings.filter((record) =>
      record.productId !== target.productId || record.optionId !== target.optionId), ...records],
  });
  const unmatched = costs?.unmatchedSales ?? [];
  const close = useCallback(() => setTarget(null), []);

  return (
    <Container noPaddingTop>
      {data?.storage === "missing" ? <p className={styles.notice} role="status">{t.storageMissing}</p> : null}
      {failed ? (
        <div className={styles.error} role="alert">{t.loadFailed} <button type="button" onClick={() => void load()}>{t.retry}</button></div>
      ) : null}
      {!data && !failed ? <LoadingState label={t.loading} /> : null}
      {data && costs && deduction ? (
        <>
          <div className={styles.partButtons} role="group" aria-label={t.part}>
            {MENU_PARTS.map((value) => (
              <button key={value} type="button" aria-pressed={part === value} data-part={value} onClick={() => selectPart(value)}
                style={part === value ? { background: PART_META[value].color, borderColor: PART_META[value].color } : undefined}>
                {PART_META[value].emoji} {t.parts[value]}
              </button>
            ))}
          </div>
          <div key={part} className={styles.categories} role="group" aria-label={t.category}>
            {categories.map((value) => {
              const count = value === "all" ? inPart.length : inPart.filter((row) => row.category === value).length;
              return (
                <button key={value} type="button" aria-pressed={category === value} data-category={value} aria-label={`${categoryName(value)} ${count}`}
                  onClick={(event) => { setCategory(value); event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" }); }}>
                  {value === "all" ? t.all : value === UNCLASSIFIED ? t.categories[value] : `${value} ${t.categoryShort[value] ?? t.categories[value]}`}
                  <b>{count}</b>
                </button>
              );
            })}
          </div>
          <div className={styles.searchRow}>
            <div className={styles.search}>
              <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t.search} aria-label={t.search} />
            </div>
            <button ref={filterRef} type="button" className={styles.filterButton} aria-expanded={filtering} data-active={filter !== "all" || deductionFilter !== "all"} data-filter
              onClick={() => setFiltering(!filtering)}>{t.filter}</button>
          </div>
          {filtering ? (
            <div className={styles.filters}>
            <div className={styles.statuses} role="group" aria-label={d.recipeFilter}>
              {(["all", ...STATUSES] as const).map((value) => (
                <button key={value} type="button" aria-pressed={filter === value} data-filter-status={value} onClick={() => selectFilter(value)}>
                  {value === "all" ? t.allStatuses : recipeLabel(value)} <b>{value === "all" ? inCategory.length : inCategory.filter((row) => row.status === value).length}</b>
                </button>
              ))}
            </div>
            <label>{d.title}
              <select value={deductionFilter} data-deduction-filter onChange={(event) => {
                setDeductionFilter(event.target.value as typeof deductionFilter);
                setFiltering(false);
                filterRef.current?.focus();
              }}>
                <option value="all">{d.all}</option>
                {DEDUCTION_STATUSES.map((status) => <option key={status} value={status}>{d.statuses[status]}</option>)}
              </select>
            </label>
            </div>
          ) : null}
          <div className={styles.listHead}>
            <span data-count>{category === "all" ? `${t.parts[part]} ${t.all}` : categoryName(category)} <b>{visible.length === inCategory.length ? visible.length : `${visible.length}/${inCategory.length}`}</b></span>
            {filter !== "all" ? <button type="button" data-filter-reset aria-label={`${t.filterReset}: ${recipeLabel(filter)}`} onClick={() => selectFilter("all")}>{recipeLabel(filter)} ×</button> : null}
            {deductionFilter !== "all" ? <button type="button" aria-label={`${t.filterReset}: ${d.statuses[deductionFilter]}`} onClick={() => setDeductionFilter("all")}>{d.statuses[deductionFilter]} ×</button> : null}
            <select value={data.sales ? sort : "code"} onChange={(event) => setSort(event.target.value as typeof sort)} aria-label={t.sort} disabled={!data.sales}>
              <option value="code">{t.sortCode}</option><option value="amount">{t.sortAmount}</option><option value="quantity">{t.sortQuantity}</option>
            </select>
          </div>
          {elsewhere.length ? (
            <p className={styles.elsewhere}>{t.elsewhere} {elsewhere.map(({ value, count }) => (
              <button key={value} type="button" data-elsewhere={value} onClick={() => selectPart(value)}>{t.parts[value]} {count}</button>
            ))}</p>
          ) : null}
          {visible.length ? (
            <ul className={styles.list}>
              {visible.map(({ menu, title, cost, status, deductionStatus, recipeDiff, showCostWarning }) => (
                <li key={menu.id}>
                  <button type="button" className={styles.row} onClick={() => setTarget({ productId: menu.id, optionId: null })} data-menu={menu.id}>
                    <span className={styles.code}>{menu.code || "-"}</span>
                    <strong className={styles.rowName}>{title}
                      {/* "Not registered" already says that the cost is not known. Every other state does not. */}
                      {showCostWarning && (cost.level === "partial" || cost.level === "unavailable") ? <small>{t.costOpen[cost.level]}</small> : null}
                    </strong>
                    <span className={styles.rowStatuses}>
                      {status === "unknown" ? <span className={styles.badge} data-status={status}>{d.recipeUnknown}</span> : <StatusBadge status={status} t={t} short />}
                      <span className={styles.deductionBadge} data-deduction-status={deductionStatus}>{d.statuses[deductionStatus]}</span>
                      {recipeDiff ? <span className={styles.issue} data-recipe-difference>{d.recipeDifference}</span> : null}
                    </span>
                    <span className={styles.arrow} aria-hidden="true">›</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className={styles.empty}>{t.empty}</p>}
          {unmatched.length ? (
            <details className={styles.unmatched}>
              <summary>{t.unmatched(won(unmatched.reduce((sum, sale) => sum + sale.amount, 0)))}</summary>
              <p className={styles.hint}>{t.unmatchedHint}</p>
              <ul>{unmatched.toSorted((a, b) => b.amount - a.amount).map((sale, index) => (
                <li key={index}><span>{[t.saleKind[sale.kind], sale.code, sale.name].filter(Boolean).join(" · ")}</span> {t.sold(sale.quantity.toLocaleString("en-US"), won(sale.amount))}</li>
              ))}</ul>
            </details>
          ) : null}
          {active && target && costs.menuById.has(target.productId) ? (
            <MenuCostEditor key={`${target.productId}:${target.optionId ?? ""}`} target={target} data={data} costs={costs} deduction={deduction} t={t} lang={lang}
              onOpen={setTarget} onClose={close} onSaved={saveRecipe} onDeduction={(records) => updateDeduction(target, records)}
              onDeductionStale={markUnconfirmed} onReload={load} onAdvanced={() => { close(); onAdvanced(target); }} />
          ) : null}
        </>
      ) : null}
      <button className={styles.secondary} data-advanced type="button" onClick={() => onAdvanced()}>{d.advanced}</button>
    </Container>
  );
}
