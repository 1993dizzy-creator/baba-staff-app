"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Container from "@/components/Container";
import LoadingState from "@/components/LoadingState";
import MenuCostEditor, { type CostTarget } from "@/components/pos/MenuCostEditor";
import { CostValue, StatusBadge, won } from "@/components/pos/MenuCostParts";
import { PART_META } from "@/lib/common/parts";
import { fetchInventoryApi } from "@/lib/inventory/client-auth";
import { normalizeVietnameseText } from "@/lib/inventory/normalize";
import { useLanguage } from "@/lib/language-context";
import { createMenuCosts, menuOptions, menuStatus, type CostRecipe, type MenuCostData, type MenuStatus } from "@/lib/pos/menu-cost";
import { classifyMenu, defaultMenuPart, MENU_CATEGORIES, MENU_PARTS, menuTitle, UNCLASSIFIED, type MenuPart } from "@/lib/pos/menu-part";
import { getUser } from "@/lib/supabase/auth";
import { menuCostText } from "@/lib/text/menu-cost";
import styles from "./MenuCost.module.css";

const STATUSES: MenuStatus[] = ["none", "draft", "needs_fix", "partly_verified", "verified", "excluded"];

export default function MenuCostManager({ onDirtyChange }: { onDirtyChange?: (dirty: boolean) => void }) {
  const { lang } = useLanguage();
  const t = menuCostText[lang];
  const [data, setData] = useState<MenuCostData | null>(null);
  const [failed, setFailed] = useState(false);
  const [part, setPart] = useState<MenuPart>(() => defaultMenuPart(getUser()?.part));
  const [category, setCategory] = useState("all");
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<MenuStatus | "all">("all");
  const [sort, setSort] = useState<"amount" | "quantity" | "code">("amount");
  const [opened, setOpened] = useState<number | null>(null);
  const [target, setTarget] = useState<CostTarget | null>(null);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const response = await fetchInventoryApi("/api/admin/pos/menu-costs", { cache: "no-store" });
      const body = await response.json();
      if (!response.ok || !body.ok) throw new Error(body.code);
      setData(body.data);
      return true;
    } catch {
      setFailed(true);
      return false;
    }
  }, []);
  useEffect(() => { queueMicrotask(() => void load()); }, [load]);

  const costs = useMemo(() => (data ? createMenuCosts(data) : null), [data]);
  const rows = useMemo(() => costs && data ? data.menus.map((menu) => ({
    menu, ...classifyMenu(menu.code), cost: costs.evaluate(menu.id), status: menuStatus(costs, menu), sale: costs.saleOf(menu),
    verifiedOptions: menuOptions(costs, menu).filter((row) => row.cost.status === "verified").length,
    text: normalizeVietnameseText([menu.name, menu.nameVi, menu.code, menu.category].filter(Boolean).join(" ")),
  })) : [], [costs, data]);
  const keyword = normalizeVietnameseText(search);
  const inPart = rows.filter((row) => row.part === part);
  const inCategory = inPart.filter((row) => category === "all" || row.category === category);
  const matches = rows.filter((row) => (filter === "all" || row.status === filter) && row.text.includes(keyword));
  const visible = matches.filter((row) => row.part === part && (category === "all" || row.category === category)).toSorted((a, b) =>
    (sort === "code" ? 0 : (b.sale?.[sort] ?? 0) - (a.sale?.[sort] ?? 0))
    || (a.menu.code ?? "").localeCompare(b.menu.code ?? "", "en", { numeric: true }) || a.menu.id - b.menu.id);
  // A search looks at the chosen part only, so what it finds elsewhere is pointed out.
  const elsewhere = keyword ? MENU_PARTS.map((value) => ({ value, count: matches.filter((row) => row.part === value).length }))
    .filter(({ value, count }) => count > (value === part ? visible.length : 0)) : [];
  const categories = ["all", ...MENU_CATEGORIES[part], ...(inPart.some((row) => row.category === UNCLASSIFIED) ? [UNCLASSIFIED] : [])];
  const selectPart = (value: MenuPart) => { setPart(value); setCategory("all"); };
  // An answer can arrive late: it never replaces a newer version.
  const saveRecipe = (recipe: CostRecipe) => setData((current) => current && {
    ...current, recipes: current.recipes.some((row) => row.id === recipe.id && row.version > recipe.version)
      ? current.recipes : [...current.recipes.filter((row) => row.id !== recipe.id), recipe],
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
      {data && costs ? (
        <>
          <div className={styles.search}>
            <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t.search} aria-label={t.search} />
          </div>
          <div className={styles.filterBox}>
            <div className={styles.partButtons} role="group" aria-label={t.part}>
              {MENU_PARTS.map((value) => (
                <button key={value} type="button" aria-pressed={part === value} data-part={value} onClick={() => selectPart(value)}
                  style={part === value ? { background: PART_META[value].color, borderColor: PART_META[value].color } : undefined}>
                  {PART_META[value].emoji} {t.parts[value]}
                </button>
              ))}
            </div>
            <div className={styles.categories} role="group" aria-label={t.category}>
              {categories.map((value) => (
                <button key={value} type="button" aria-pressed={category === value} data-category={value} onClick={() => setCategory(value)}>
                  {value === "all" ? t.all : value === UNCLASSIFIED ? t.categories[value] : `${value} ${t.categories[value]}`}
                  <b>{value === "all" ? inPart.length : inPart.filter((row) => row.category === value).length}</b>
                </button>
              ))}
            </div>
            <div className={styles.selects}>
              <select value={filter} onChange={(event) => setFilter(event.target.value as typeof filter)} aria-label={t.statusFilter}>
                {(["all", ...STATUSES] as const).map((value) => (
                  <option key={value} value={value}>{value === "all" ? t.allStatuses : t.status[value]} ({value === "all" ? inCategory.length : inCategory.filter((row) => row.status === value).length})</option>
                ))}
              </select>
              <select value={data.sales ? sort : "code"} onChange={(event) => setSort(event.target.value as typeof sort)} aria-label={t.sort} disabled={!data.sales}>
                <option value="amount">{t.sortAmount}</option><option value="quantity">{t.sortQuantity}</option><option value="code">{t.sortCode}</option>
              </select>
            </div>
          </div>
          {elsewhere.length ? (
            <p className={styles.elsewhere}>{t.elsewhere} {elsewhere.map(({ value, count }) => (
              <button key={value} type="button" data-elsewhere={value} onClick={() => selectPart(value)}>{t.parts[value]} {count}</button>
            ))}</p>
          ) : null}
          {visible.length ? (
            <ul className={styles.list}>
              {visible.map(({ menu, cost, status, sale, verifiedOptions }) => (
                <li key={menu.id}>
                  <div className={styles.row}>
                    <button type="button" className={styles.rowOpen} onClick={() => setTarget({ productId: menu.id, optionId: null })} data-menu={menu.id}>
                      <span className={styles.code}>{menu.code || "-"}</span>
                      <strong className={styles.rowName}>{menuTitle(menu)}</strong>
                      <span className={styles.rowState}>
                        <StatusBadge status={status} t={t} />
                        {cost.level === "partial" || cost.level === "unavailable" ? <small>{t.costOpen[cost.level]}</small> : null}
                      </span>
                    </button>
                    <button type="button" className={styles.more} aria-expanded={opened === menu.id} aria-label={`${t.info} ${menu.name}`} data-more={menu.id}
                      onClick={() => setOpened(opened === menu.id ? null : menu.id)}>▾</button>
                  </div>
                  {opened === menu.id ? (
                    <dl className={styles.info} data-info={menu.id}>
                      <div><dt>{t.cost}</dt><dd><CostValue cost={cost} t={t} caption={menu.options.length ? t.baseCost : undefined} /></dd></div>
                      {menu.options.length ? <div><dt>{t.options}</dt><dd>{t.optionProgress(verifiedOptions, menu.options.length)}</dd></div> : null}
                      <div><dt>{t.price}</dt><dd>{menu.price > 0 ? won(menu.price) : menu.options.length ? t.optionPrice : t.free}</dd></div>
                      {data.sales ? <div><dt>{t.sales}<small>{data.salesFrom} ~ {data.salesThrough}</small></dt><dd>{!sale ? t.noSales
                        : [sale.quantity || sale.amount ? t.sold(sale.quantity.toLocaleString("en-US"), won(sale.amount)) : null, sale.uncertain ? t.saleUncertain : null].filter(Boolean).join(" · ")}</dd></div> : null}
                    </dl>
                  ) : null}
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
          <p className={styles.hint}>{t.separate}</p>
          {target ? (
            <MenuCostEditor key={`${target.productId}:${target.optionId ?? ""}`} target={target} data={data} costs={costs} t={t} lang={lang}
              onOpen={setTarget} onClose={close} onSaved={saveRecipe} onReload={load} onDirtyChange={onDirtyChange} />
          ) : null}
        </>
      ) : null}
    </Container>
  );
}
