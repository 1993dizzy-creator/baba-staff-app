"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import LoadingState from "@/components/LoadingState";
import MenuCostEditor, { type CostTarget } from "@/components/pos/MenuCostEditor";
import { CostValue, StatusBadge, won } from "@/components/pos/MenuCostParts";
import { fetchInventoryApi } from "@/lib/inventory/client-auth";
import { normalizeVietnameseText } from "@/lib/inventory/normalize";
import { useLanguage } from "@/lib/language-context";
import { createMenuCosts, menuOptions, menuStatus, type CostRecipe, type MenuCostData, type MenuStatus } from "@/lib/pos/menu-cost";
import { menuCostText } from "@/lib/text/menu-cost";
import styles from "./MenuCost.module.css";

const STATUSES: MenuStatus[] = ["none", "draft", "needs_fix", "partly_verified", "verified", "excluded"];

export default function MenuCostManager({ tabs, onDirtyChange }: { tabs: ReactNode; onDirtyChange?: (dirty: boolean) => void }) {
  const { lang } = useLanguage();
  const t = menuCostText[lang];
  const [data, setData] = useState<MenuCostData | null>(null);
  const [failed, setFailed] = useState(false);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<MenuStatus | "all">("all");
  const [sort, setSort] = useState<"amount" | "quantity" | "code">("amount");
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
    menu, cost: costs.evaluate(menu.id), status: menuStatus(costs, menu), sale: costs.saleOf(menu),
    verifiedOptions: menuOptions(costs, menu).filter((row) => row.cost.status === "verified").length,
    text: normalizeVietnameseText([menu.name, menu.nameVi, menu.code, menu.category].filter(Boolean).join(" ")),
  })) : [], [costs, data]);
  const visible = useMemo(() => {
    const keyword = normalizeVietnameseText(search);
    return rows.filter((row) => (filter === "all" || row.status === filter) && row.text.includes(keyword)).toSorted((a, b) =>
      (sort === "code" ? 0 : (b.sale?.[sort] ?? 0) - (a.sale?.[sort] ?? 0))
      || (a.menu.code ?? "").localeCompare(b.menu.code ?? "", "en", { numeric: true }) || a.menu.id - b.menu.id);
  }, [rows, search, filter, sort]);
  // An answer can arrive late: it never replaces a newer version.
  const saveRecipe = (recipe: CostRecipe) => setData((current) => current && {
    ...current, recipes: current.recipes.some((row) => row.id === recipe.id && row.version > recipe.version)
      ? current.recipes : [...current.recipes.filter((row) => row.id !== recipe.id), recipe],
  });
  const unmatched = costs?.unmatchedSales ?? [];
  const close = useCallback(() => setTarget(null), []);

  return (
    <main className={styles.page}>
      <div className={styles.shell}>
        <header className={styles.header}>
          <Link href="/admin" className={styles.back}>{t.back}</Link>
          <h1>{t.title}</h1>
          {data ? <p>{t.intro(data.salesFrom, data.salesThrough)}</p> : null}
        </header>
        {tabs}
        <p className={styles.hint}>{t.separate}</p>
        {data?.storage === "missing" ? <p className={styles.notice} role="status">{t.storageMissing}</p> : null}
        {failed ? (
          <div className={styles.error} role="alert">{t.loadFailed} <button type="button" onClick={() => void load()}>{t.retry}</button></div>
        ) : null}
        {!data && !failed ? <LoadingState label={t.loading} /> : null}
        {data && costs ? (
          <>
            <div className={styles.summary} role="group" aria-label={t.title}>
              {(["all", ...STATUSES] as const).map((value) => (
                <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)} data-filter={value}>
                  {value === "all" ? t.all : t.status[value]} <b>{value === "all" ? rows.length : rows.filter((row) => row.status === value).length}</b>
                </button>
              ))}
            </div>
            <div className={styles.controls}>
              <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t.search} aria-label={t.search} />
              <select value={data.sales ? sort : "code"} onChange={(event) => setSort(event.target.value as typeof sort)} aria-label={t.sort} disabled={!data.sales}>
                <option value="amount">{t.sortAmount}</option><option value="quantity">{t.sortQuantity}</option><option value="code">{t.sortCode}</option>
              </select>
            </div>
            {unmatched.length ? (
              <details className={styles.unmatched}>
                <summary>{t.unmatched(won(unmatched.reduce((sum, sale) => sum + sale.amount, 0)))}</summary>
                <p className={styles.hint}>{t.unmatchedHint}</p>
                <ul>{unmatched.toSorted((a, b) => b.amount - a.amount).map((sale, index) => (
                  <li key={index}><span>{[t.saleKind[sale.kind], sale.code, sale.name].filter(Boolean).join(" · ")}</span> {t.sold(sale.quantity.toLocaleString("en-US"), won(sale.amount))}</li>
                ))}</ul>
              </details>
            ) : null}
            {visible.length ? (
              <ul className={styles.list}>
                {visible.map(({ menu, cost, status, sale, verifiedOptions }) => (
                  <li key={menu.id}>
                    <button type="button" className={styles.row} onClick={() => setTarget({ productId: menu.id, optionId: null })} data-menu={menu.id}>
                      <span className={styles.rowName}>
                        <strong>{menu.name}</strong>
                        <small>{[menu.category, menu.price > 0 ? `${t.price} ${won(menu.price)}` : menu.options.length ? t.optionPrice : t.free, menu.options.length ? t.optionProgress(verifiedOptions, menu.options.length) : null].filter(Boolean).join(" · ")}</small>
                      </span>
                      <span className={styles.rowSales}>{!data.sales ? "" : !sale ? t.noSales
                        : [sale.quantity || sale.amount ? t.sold(sale.quantity.toLocaleString("en-US"), won(sale.amount)) : null, sale.uncertain ? t.saleUncertain : null].filter(Boolean).join(" · ")}</span>
                      <span className={styles.rowCost}><CostValue cost={cost} t={t} caption={menu.options.length ? t.baseCost : undefined} /></span>
                      <StatusBadge status={status} t={t} />
                    </button>
                  </li>
                ))}
              </ul>
            ) : <p className={styles.empty}>{t.empty}</p>}
            {target ? (
              <MenuCostEditor key={`${target.productId}:${target.optionId ?? ""}`} target={target} data={data} costs={costs} t={t} lang={lang}
                onOpen={setTarget} onClose={close} onSaved={saveRecipe} onReload={load} onDirtyChange={onDirtyChange} />
            ) : null}
          </>
        ) : null}
      </div>
    </main>
  );
}
