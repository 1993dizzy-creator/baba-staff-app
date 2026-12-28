// Where a menu is listed on the recipe screen, read from its POS code alone. For the display only:
// it decides nothing about cost, stock or who may do what.
export type MenuPart = "kitchen" | "bar" | "etc";
export const MENU_PARTS = ["kitchen", "bar", "etc"] as const;
export const MENU_CATEGORIES: Record<MenuPart, readonly string[]> = {
  kitchen: ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "CB"],
  bar: ["R", "S", "T", "U", "V", "W", "X"],
  etc: ["K", "L", "M", "N", "O", "P", "Q", "Y", "Z", "ETC", "EVENT"],
};
// No code, or one this list does not know. Always shown under "etc", never dropped.
export const UNCLASSIFIED = "none";

const PART_OF = new Map(MENU_PARTS.flatMap((part) => MENU_CATEGORIES[part].map((category) => [category, part] as const)));

// The whole letter group counts: CB1 is a set and not C, B1-CB is chicken, P1-1 is whisky, ETC1 is not E.
export function classifyMenu(code: string | null): { part: MenuPart; category: string } {
  const category = /^([A-Z]+)\d+(?:-[A-Z0-9]+)*$/.exec((code ?? "").trim().toUpperCase())?.[1] ?? "";
  const part = PART_OF.get(category);
  return part ? { part, category } : { part: "etc", category: UNCLASSIFIED };
}

export const defaultMenuPart = (userPart: unknown): MenuPart => (userPart === "bar" ? "bar" : "kitchen");

// The stock part whose items are offered first as ingredients. Bottles by the glass are kept at the bar, beer in the hall.
export function ingredientPart(code: string | null): "kitchen" | "bar" | "hall" {
  const { part, category } = classifyMenu(code);
  return part !== "etc" ? part : ["P", "Y", "Z"].includes(category) ? "bar" : "hall";
}

// The name shown next to the code, without what every menu of a group repeats: "[R1] Rượu pha chế/ MARY PICKFORD"
// is "MARY PICKFORD". What the brackets add to the code stays: "[P1(Cốc)] rượu" next to P1-1 is "(Cốc) rượu".
// Only these exact openings are dropped, and only while a name of its own is left; otherwise the POS name is shown.
const GENERIC = /^(?:rượu|đồ uống) pha chế(?=[\s/])[\s/]*(?=[\p{L}\p{N}])/iu;
export function menuTitle({ code, name }: { code: string | null; name: string }): string {
  const text = name.normalize("NFC").replace(/\s+/g, " ").trim();
  const [prefix, inner, note = ""] = /^\[([^\]()]+)(\([^\]()]+\))?\]/.exec(text) ?? [""];
  const own = code && (inner === code || code.startsWith(`${inner}-`)) ? text.slice(prefix.length).trim() : text;
  return own ? [note && own !== text ? note : "", own.replace(GENERIC, "")].filter(Boolean).join(" ") : name;
}
