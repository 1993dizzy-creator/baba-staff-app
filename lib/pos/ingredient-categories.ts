import { CATEGORY_OPTIONS_BY_PART, getInventoryCategoryLabel, resolveInventoryCategoryOption } from "../inventory/categories.ts";

type Filed = { part: string | null; category?: string | null; categoryVi?: string | null };
// Stock without any category. Listed last, never dropped.
export const NO_CATEGORY = "-";
// The key the stock screen files an item under, so both screens show the same groups with the same counts.
export const ingredientCategoryKey = (item: Filed) =>
  resolveInventoryCategoryOption(item.part, item.category, item.categoryVi)?.ko || item.category || item.categoryVi || NO_CATEGORY;
export const ingredientCategoryLabel = (item: Filed, lang: "ko" | "vi") => getInventoryCategoryLabel(item.part, item.category, item.categoryVi, lang);

// The categories in use among the items of one part: in the order of the stock form, own ones before "other".
export function ingredientCategories(items: Filed[], part: string, lang: "ko" | "vi") {
  const order: string[] = (CATEGORY_OPTIONS_BY_PART[part as keyof typeof CATEGORY_OPTIONS_BY_PART] ?? []).map((option) => option.ko);
  const rank = (key: string) => (key === NO_CATEGORY ? order.length : order.includes(key) ? order.indexOf(key) : order.length - 1.5);
  const groups = new Map<string, { key: string; label: string; count: number }>();
  for (const item of items) if (item.part === part) {
    const key = ingredientCategoryKey(item), group = groups.get(key);
    // An own category can lack one language on some items; the name in the language of the screen wins.
    const named = (lang === "vi" ? item.categoryVi : item.category)?.trim();
    if (!group) groups.set(key, { key, label: ingredientCategoryLabel(item, lang), count: 1 });
    else { group.count += 1; if (named) group.label = ingredientCategoryLabel(item, lang); }
  }
  return [...groups.values()].toSorted((a, b) => rank(a.key) - rank(b.key) || a.label.localeCompare(b.label));
}
