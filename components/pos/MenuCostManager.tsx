"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import Container from "@/components/Container";
import LoadingState from "@/components/LoadingState";
import MenuCostEditor, { type CostTarget } from "@/components/pos/MenuCostEditor";
import MenuConnectionEditor from "@/components/pos/MenuConnectionEditor";
import MenuDisplayManager from "@/components/pos/MenuDisplayManager";
import { StatusBadge } from "@/components/pos/MenuCostParts";
import { PART_META } from "@/lib/common/parts";
import { fetchInventoryApi } from "@/lib/inventory/client-auth";
import { normalizeVietnameseText } from "@/lib/inventory/normalize";
import { useLanguage } from "@/lib/language-context";
import { createMenuCosts, menuStatus, type CostRecipe, type DeductionMapping, type MenuCostCoreData, type MenuStatus } from "@/lib/pos/menu-cost";
import { createMenuDeduction, DEDUCTION_STATUSES, type DeductionStatus } from "@/lib/pos/menu-deduction";
import { optionSnapshotMatches, type OptionPreparationState } from "@/lib/pos/option-preparation";
import { menuConnection } from "@/lib/pos/menu-connection";
import { classifyMenu, defaultMenuPart, MENU_CATEGORIES, MENU_PARTS, menuTitle, UNCLASSIFIED, type MenuPart } from "@/lib/pos/menu-part";
import { getUser } from "@/lib/supabase/auth";
import { menuDisplayIdentityMatches, resolveMenuDisplay, type MenuDisplay, type MenuDisplaySaveResult } from "@/lib/pos/menu-display-classification";
import { menuConnectionText, menuCostText, menuDeductionText } from "@/lib/text/menu-cost";
import { displayClassificationText, menuDisplayName } from "@/lib/text/menu-display-classification";
import styles from "./MenuCost.module.css";

type RecipeStatus = Exclude<MenuStatus, "excluded"> | "unknown";
const STATUSES: RecipeStatus[] = ["none", "draft", "needs_fix", "partly_verified", "verified", "unknown"];

export default function MenuCostManager({ active, onAdvanced }: { active: boolean; onAdvanced: (target?: CostTarget) => void }) {
  const { lang } = useLanguage();
  const t = menuCostText[lang];
  const d = menuDeductionText[lang];
  const [data, setData] = useState<MenuCostCoreData | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [part, setPart] = useState<MenuPart>(() => defaultMenuPart(getUser()?.part));
  const [category, setCategory] = useState("all");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<RecipeStatus | "all">("all");
  const [deductionFilter, setDeductionFilter] = useState<DeductionStatus | "all">("all");
  const [filtering, setFiltering] = useState(false);
  const filterPanelId = useId();
  const filterRef = useRef<HTMLButtonElement>(null);
  const [target, setTarget] = useState<CostTarget | null>(null);
  const [showRecipe, setShowRecipe] = useState(false);
  const [managingDisplay, setManagingDisplay] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState<Map<number, Set<string | null>>>(() => new Map());
  const request = useRef<AbortController | null>(null);
  const revision = useRef(0);
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    const startedAt = revision.current;
    request.current = controller;
    setRefreshing(true);
    try {
      const response = await fetchInventoryApi("/api/admin/pos/menu-costs/core", {
        cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      }, () => !controller.signal.aborted);
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error(body.code);
      if (controller.signal.aborted || startedAt !== revision.current) return false;
      setNow(Date.now());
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

  useEffect(() => {
    const next = (data?.optionPreparations ?? []).flatMap((state) => Object.values(state.sources).map(({ relationship }) =>
      relationship.valid && relationship.validUntil ? Date.parse(relationship.validUntil) : 0))
      .filter((until) => until > now);
    if (next.length === 0) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, Math.min(Math.min(...next) - Date.now(), 2_147_483_647)));
    return () => window.clearTimeout(timer);
  }, [data, now]);
  const costs = useMemo(() => (data ? createMenuCosts(data, now) : null), [data, now]);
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
  const rows = useMemo(() => {
    if (!costs || !data || !deduction) return [];
    const displayById = new Map(data.displayClassifications?.map((state) => [state.productId, state]));
    return data.menus.map((menu) => {
      const status = menuStatus(costs, menu);
      const connection = costs.isSet(menu.id) ? null : menuConnection(menu, deduction);
      const display = resolveMenuDisplay(menu, displayById.get(menu.id));
      return {
        menu, title: menuTitle(menu, lang), ...display, codeCategory: classifyMenu(menu.code).category,
        status: data.storage === "missing" || failed || refreshing ? "unknown" as const : status === "excluded" ? "none" as const : status,
        deductionStatus: failed || refreshing || unconfirmed.has(menu.id) ? "unknown" as const : connection?.status ?? deduction.statusFor(menu),
        connection,
        text: normalizeVietnameseText([menu.name, menuTitle(menu, "ko"), menuTitle(menu, "vi"), menu.nameVi, menu.code, menu.category,
          menuDisplayName(display, "ko"), menuDisplayName(display, "vi")].filter(Boolean).join(" ")),
      };
    });
  }, [costs, data, deduction, failed, refreshing, lang, unconfirmed]);
  const keyword = normalizeVietnameseText(search);
  const inPart = rows.filter((row) => row.part === part);
  const inCategory = inPart.filter((row) => category === "all" || row.category === category);
  const matches = rows.filter((row) => (filter === "all" || row.status === filter)
    && (deductionFilter === "all" || row.deductionStatus === deductionFilter) && row.text.includes(keyword));
  const visible = matches.filter((row) => row.part === part && (category === "all" || row.category === category)).toSorted((a, b) =>
    (a.menu.code ?? "").localeCompare(b.menu.code ?? "", "en", { numeric: true }) || a.menu.id - b.menu.id);
  // A search looks at the chosen part only, so what it finds elsewhere is pointed out.
  const elsewhere = keyword ? MENU_PARTS.map((value) => ({ value, count: matches.filter((row) => row.part === value).length }))
    .filter(({ value, count }) => count > (value === part ? visible.length : 0)) : [];
  const categories = ["all", ...MENU_CATEGORIES[part], ...(inPart.some((row) => row.category === UNCLASSIFIED) ? [UNCLASSIFIED] : [])];
  const filterCount = Number(filter !== "all") + Number(deductionFilter !== "all");
  const selectPart = (value: MenuPart) => { setPart(value); setCategory("all"); };
  const closeFilters = () => { setFiltering(false); filterRef.current?.focus(); };
  const selectFilter = (value: typeof filter) => { setFilter(value); closeFilters(); };
  const recipeLabel = (value: RecipeStatus) => value === "unknown" ? d.recipeUnknown : t.statusShort[value];
  const recipeOption = (value: typeof filter) => value === "all"
    ? `${t.allStatuses} (${inCategory.length})`
    : `${recipeLabel(value)} (${inCategory.filter((row) => row.status === value).length})`;
  const categoryName = (value: string) => (value === "all" ? t.all : value === UNCLASSIFIED ? t.categories[value] : `${value} ${t.categories[value]}`);
  function invalidatePreparations(current: MenuCostCoreData, productId: number, optionId: string | null) {
    return current.optionPreparations?.map((state) => state.context.productId === productId
      && (state.context.optionId === optionId || (optionId === null && state.context.policy === "increment_only"))
      && !state.stale ? { ...state, stale: true as const } : state);
  }
  const stalePreparation = (productId: number, optionId: string | null) => {
    revision.current += 1;
    setData((current) => current && {
      ...current, optionPreparations: invalidatePreparations(current, productId, optionId),
    });
  };
  const saveRecipe = (recipe: CostRecipe) => {
    revision.current += 1;
    setData((current) => {
      if (!current) return current;
      const previous = current.recipes.find((row) => row.id === recipe.id);
      if (previous && (previous.version > recipe.version
        || (previous.version === recipe.version && previous.verifiedAt && !recipe.verifiedAt))) return current;
      const changed = previous?.version !== recipe.version || previous?.verifiedAt !== recipe.verifiedAt;
      return { ...current, recipes: [...current.recipes.filter((row) => row.id !== recipe.id), recipe],
        optionPreparations: changed ? invalidatePreparations(current, recipe.productId, recipe.optionId) : current.optionPreparations };
    });
  };
  const updateDeduction = (target: CostTarget, records: DeductionMapping[]) => setData((current) => current && {
    ...current, mappings: [...current.mappings.filter((record) =>
      record.productId !== target.productId || record.optionId !== target.optionId), ...records],
  });
  const updatePreparation = (state: OptionPreparationState | null, previous: OptionPreparationState, recipe?: CostRecipe) => {
    revision.current += 1;
    setNow(Date.now());
    setData((current) => {
      if (!current?.optionPreparations?.includes(previous)) return current;
      const { productId, optionId } = previous.context;
      const stored = current.recipes.find((row) => row.productId === productId && row.optionId === optionId) ?? null;
      const base = current.recipes.find((row) => row.productId === productId && row.optionId === null) ?? null;
      if (!state || state.context.productId !== productId || state.context.optionId !== optionId
        || (recipe && (recipe.id !== stored?.id || recipe.version !== stored.version))
        || !optionSnapshotMatches(state, recipe ?? stored, base)) {
        return { ...current, optionPreparations: invalidatePreparations(current, productId, optionId) };
      }
      return { ...current, recipes: recipe ? current.recipes.map((row) => row.id === recipe.id ? recipe : row) : current.recipes,
        optionPreparations: current.optionPreparations.map((row) => row === previous ? state : row) };
    });
  };
  const close = useCallback(() => setTarget(null), []);
  const open = (value: CostTarget) => { setShowRecipe(false); setTarget(value); };
  const saveDisplay = (result: MenuDisplaySaveResult, destination: MenuDisplay | null) => {
    revision.current += 1;
    const latest = result.latest ?? result.rows;
    const byId = new Map(latest.map((row) => [row.productId, row]));
    if (result.latest && (latest.length !== result.rows.length || latest.some((row) => {
      const menu = costs?.menuById.get(row.productId);
      return !menu || !menuDisplayIdentityMatches(menu, row);
    }))) setFailed(true);
    setData((current) => {
      if (!current?.displayClassifications) return current;
      const classifications = new Map(current.displayClassifications.map((row) => [row.productId, row]));
      for (const saved of result.rows) {
        const row = byId.get(saved.productId);
        if ((classifications.get(saved.productId)?.revision ?? 0) > (row?.revision ?? saved.revision)) continue;
        if (row) classifications.set(row.productId, row);
        else classifications.delete(saved.productId);
      }
      return { ...current, displayClassifications: [...classifications.values()] };
    });
    if (destination && !result.latest) {
      setPart(destination.part);
      setCategory(destination.category);
    }
  };
  const currentMenu = target && costs?.menuById.get(target.productId);
  const connection = currentMenu && target?.optionId === null && deduction && !costs?.isSet(currentMenu.id)
    ? menuConnection(currentMenu, deduction) : null;
  const connectionLabels = menuConnectionText[lang].statuses;

  return (
    <Container noPaddingTop>
      {data?.storage === "missing" ? <p className={styles.notice} role="status">{t.storageMissing}</p> : null}
      {failed ? (
        <div className={styles.error} role="alert">{data ? t.staleRead : t.loadFailed} <button type="button" onClick={() => void load()}>{t.retry}</button></div>
      ) : null}
      {!data && !failed ? <div className={styles.initialLoading}><LoadingState label={t.loading} /></div> : null}
      {data && costs && deduction ? (
        <>
          <div className={styles.displayToolbar}>
          <div className={styles.menuParts} role="group" aria-label={t.part}>
            {MENU_PARTS.map((value) => (
              <button key={value} type="button" aria-pressed={part === value} data-part={value} onClick={() => selectPart(value)}
                style={part === value ? { background: PART_META[value].color } : undefined}>
                {PART_META[value].emoji} {t.parts[value]}
              </button>
            ))}
          </div>
          {data.canManageDisplayClassifications && data.displayClassifications ? (
            <button type="button" className={styles.displayGear} aria-label={displayClassificationText[lang].title}
              title={displayClassificationText[lang].title} disabled={failed || refreshing} onClick={() => setManagingDisplay(true)}>
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
                <circle cx="12" cy="12" r="7" /><circle cx="12" cy="12" r="2.5" />
                <path d="M12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M19 5l-2 2M7 17l-2 2" />
              </svg>
            </button>
          ) : null}
          </div>
          <div key={part} className={`${styles.categories} ${styles.menuCategories}`} role="group" aria-label={t.category}>
            {categories.map((value) => {
              const count = value === "all" ? inPart.length : inPart.filter((row) => row.category === value).length;
              return (
                <button key={value} type="button" aria-pressed={category === value} data-category={value} aria-label={`${categoryName(value)} ${count}`}
                  onClick={(event) => { setCategory(value); event.currentTarget.scrollIntoView({ block: "nearest", inline: "nearest" }); }}>
                  {value !== "all" && value !== UNCLASSIFIED ? <span className={styles.categoryCode} data-category-color={value}>{value}</span> : null}
                  {value === "all" ? t.all : t.categoryShort[value] ?? t.categories[value]}
                  <b>{count}</b>
                </button>
              );
            })}
          </div>
          <div className={styles.searchRow}>
            <div className={styles.search}>
              <svg className={styles.searchIcon} width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <circle cx="10.5" cy="10.5" r="6.5" />
                <path d="m15.5 15.5 5 5" />
              </svg>
              <input type="search" value={search} onChange={(event) => setSearch(event.target.value)}
                placeholder={data.displayClassifications ? displayClassificationText[lang].search : t.searchPlaceholder} aria-label={t.search} />
            </div>
            <button ref={filterRef} type="button" className={styles.filterButton} aria-expanded={filtering} aria-controls={filtering ? filterPanelId : undefined}
              data-filter onClick={() => setFiltering(!filtering)}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M2 5h5m4 0h11M2 12h11m4 0h5M2 19h5m4 0h11" />
                <circle cx="9" cy="5" r="2" /><circle cx="15" cy="12" r="2" /><circle cx="9" cy="19" r="2" />
              </svg>
              {t.filter}
              {filterCount > 0 ? <b>{filterCount}</b> : null}
            </button>
          </div>
          {filtering ? (
            <div id={filterPanelId} className={styles.filters} role="group" aria-labelledby={`${filterPanelId}-title`}>
              <div className={styles.filterHeader}>
                <strong id={`${filterPanelId}-title`}>{t.filterTitle}</strong>
                <button type="button" onClick={() => { setFilter("all"); setDeductionFilter("all"); }}>{t.filterClear}</button>
              </div>
              <div className={styles.filterFields}>
                <label>
                  {d.recipeFilter}
                  <span className={styles.filterSelect}>
                    <span aria-hidden="true">{filter === "all" ? t.allStatuses : recipeOption(filter)}</span>
                    <select value={filter} data-recipe-filter onChange={(event) => selectFilter(event.target.value as typeof filter)}>
                      {(["all", ...STATUSES] as const).map((value) => (
                        <option key={value} value={value}>{recipeOption(value)}</option>
                      ))}
                    </select>
                  </span>
                </label>
                <label>
                  {d.title}
                  <span className={styles.filterSelect}>
                    <span aria-hidden="true">{deductionFilter === "all" ? d.all : d.statuses[deductionFilter]}</span>
                    <select value={deductionFilter} data-deduction-filter onChange={(event) => {
                      setDeductionFilter(event.target.value as typeof deductionFilter);
                      closeFilters();
                    }}>
                      <option value="all">{d.all}</option>
                      {DEDUCTION_STATUSES.map((status) => <option key={status} value={status}>{d.statuses[status]}</option>)}
                    </select>
                  </span>
                </label>
              </div>
            </div>
          ) : null}
          <div className={styles.listHead}>
            <span data-count>{category === "all" ? `${t.parts[part]} ${t.all}` : categoryName(category)} <b>{visible.length === inCategory.length ? visible.length : `${visible.length}/${inCategory.length}`}</b></span>
            {filter !== "all" ? <button type="button" data-filter-reset aria-label={`${t.filterReset}: ${recipeLabel(filter)}`} onClick={() => selectFilter("all")}>{recipeLabel(filter)} ×</button> : null}
            {deductionFilter !== "all" ? <button type="button" aria-label={`${t.filterReset}: ${d.statuses[deductionFilter]}`} onClick={() => setDeductionFilter("all")}>{d.statuses[deductionFilter]} ×</button> : null}
          </div>
          {elsewhere.length ? (
            <p className={styles.elsewhere}>{t.elsewhere} {elsewhere.map(({ value, count }) => (
              <button key={value} type="button" data-elsewhere={value} onClick={() => selectPart(value)}>{t.parts[value]} {count}</button>
            ))}</p>
          ) : null}
          {visible.length ? (
            <ul className={styles.list}>
              {visible.map(({ menu, title, codeCategory, status, deductionStatus, connection }) => (
                <li key={menu.id}>
                  <button type="button" className={styles.row} onClick={() => open({ productId: menu.id, optionId: null })}
                    data-menu={menu.id} data-deduction-status={deductionStatus}>
                    <span className={styles.menuCode} data-category-color={codeCategory} data-code-length={menu.code && menu.code.length > 5 ? "long" : menu.code && menu.code.length > 3 ? "medium" : undefined}>
                      <span>{menu.code || "-"}</span>
                    </span>
                    <strong className={styles.rowName}>{title}</strong>
                    {connection ? (
                      <span className={styles.badge} data-connection={deductionStatus === "unknown" ? "unknown" : connection.status}>
                        {connectionLabels[deductionStatus === "unknown" ? "unknown" : connection.status]}
                      </span>
                    ) : status === "unknown" ? <span className={styles.badge} data-status={status}>{d.recipeUnknown}</span> : <StatusBadge status={status} t={t} short />}
                    <span className={styles.arrow} aria-hidden="true">›</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className={styles.empty}>{t.empty}</p>}
          {active && target && currentMenu && connection && !showRecipe ? (
            <MenuConnectionEditor key={target.productId} menu={currentMenu} connection={connection} costs={costs} lang={lang}
              writesEnabled={data.connectionWrites === true}
              dataCurrent={!failed && !refreshing && !unconfirmed.has(target.productId)}
              onReload={load} onClose={close} onRecipe={() => setShowRecipe(true)}
              onAdvanced={() => { close(); onAdvanced(target); }} />
          ) : active && target && currentMenu ? (
            <MenuCostEditor key={JSON.stringify([target.productId, target.optionId, Boolean(target.baseDetail)])} target={target} data={data} costs={costs} deduction={deduction} t={t} lang={lang}
              dataCurrent={!failed && !refreshing}
              onOpen={open} onClose={close} onSaved={saveRecipe} onPreparation={updatePreparation} onPreparationStale={stalePreparation}
              onDeduction={(records) => updateDeduction(target, records)}
              onDeductionStale={markUnconfirmed} onReload={load} onAdvanced={() => { close(); onAdvanced(target); }} />
          ) : null}
          {active && managingDisplay && data.displayClassifications ? (
            <MenuDisplayManager menus={data.menus} snapshots={data.displayClassifications} initialPart={part}
              lang={lang} dataCurrent={!failed && !refreshing && data.canManageDisplayClassifications === true}
              onClose={() => setManagingDisplay(false)} onReload={load} onSaved={saveDisplay}
              onUnconfirmed={() => { revision.current += 1; setFailed(true); }} />
          ) : null}
        </>
      ) : null}
      {data || failed ? <button className={styles.secondary} data-advanced type="button" onClick={() => onAdvanced()}>{d.advanced}</button> : null}
    </Container>
  );
}
