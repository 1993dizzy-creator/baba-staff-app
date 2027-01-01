import { classifyMenu, MENU_CATEGORIES, MENU_PARTS, UNCLASSIFIED, type MenuPart } from "./menu-part.ts";

export type MenuDisplay = { part: MenuPart; category: string };
export type MenuDisplaySnapshot = {
  productId: number;
  source: "cukcuk";
  branchId: string | null;
  posItemId: string | null;
  code: string | null;
  revision: number;
  editable: boolean;
  defaultDisplay: MenuDisplay;
  display: MenuDisplay;
  status: "default" | "custom" | "review";
};
export type MenuDisplaySaveResult = {
  rows: MenuDisplaySnapshot[];
  latest?: MenuDisplaySnapshot[];
  changed: number;
  unchanged: number;
  restored: number;
};
type DisplayMenu = { id: number; posItemId: string | null; code: string | null; displayBranchId?: string | null };
export const MENU_DISPLAY_ROLES = ["owner", "master"] as const;
export const MAX_MENU_DISPLAY_BATCH = 500;

const object = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));
const nullableText = (value: unknown) => value === null || typeof value === "string";
// Match PostgreSQL char_length and the SQL identity predicate. Accept the exact
// value only, with no edge whitespace, control characters or lone surrogates.
const invalidIdentityCharacter = /[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u;
const validIdentityText = (value: string | null) => typeof value === "string" && value.length > 0
  && value.trim() === value && !invalidIdentityCharacter.test(value) && Array.from(value).length <= 256;

function hasWritableIdentity(state: MenuDisplaySnapshot) {
  return validIdentityText(state.branchId) && validIdentityText(state.posItemId) && validIdentityText(state.code);
}

export function isMenuDisplay(value: unknown, allowUnclassified = false): value is MenuDisplay {
  if (!object(value) || Object.keys(value).length !== 2 || typeof value.category !== "string") return false;
  const part = MENU_PARTS.find((part) => part === value.part);
  return !!part && (MENU_CATEGORIES[part].includes(value.category)
    || (allowUnclassified && part === "etc" && value.category === UNCLASSIFIED));
}

export function isMenuDisplaySnapshot(value: unknown): value is MenuDisplaySnapshot {
  return object(value) && Object.keys(value).length === 10 && value.source === "cukcuk"
    && Number.isSafeInteger(value.productId) && Number(value.productId) > 0
    && Number.isSafeInteger(value.revision) && Number(value.revision) >= 0
    && nullableText(value.branchId) && nullableText(value.posItemId) && nullableText(value.code)
    && typeof value.editable === "boolean" && isMenuDisplay(value.defaultDisplay, true) && isMenuDisplay(value.display, true)
    && (value.status === "default" || value.status === "custom" || value.status === "review");
}

export function isMenuDisplaySnapshotList(value: unknown): value is MenuDisplaySnapshot[] {
  return Array.isArray(value) && value.every(isMenuDisplaySnapshot)
    && new Set(value.map((row) => row.productId)).size === value.length;
}

export function isMenuDisplayWriteList(value: unknown): value is MenuDisplaySnapshot[] {
  return isMenuDisplaySnapshotList(value) && value.every(hasWritableIdentity);
}

export function reviewInvalidMenuDisplayIdentity(state: MenuDisplaySnapshot): MenuDisplaySnapshot {
  if (hasWritableIdentity(state)) return state;
  const defaultDisplay = classifyMenu(state.code);
  return { ...state, editable: false, status: "review", defaultDisplay, display: defaultDisplay };
}

export function isMenuDisplaySaveResult(value: unknown): value is MenuDisplaySaveResult {
  return object(value) && isMenuDisplaySnapshotList(value.rows)
    && (value.latest === undefined || isMenuDisplaySnapshotList(value.latest))
    && [value.changed, value.unchanged, value.restored].every((count) => Number.isSafeInteger(count) && Number(count) >= 0)
    && Number(value.changed) + Number(value.unchanged) === value.rows.length && Number(value.restored) <= Number(value.changed);
}

export function menuDisplayIdentityMatches(menu: DisplayMenu, state: MenuDisplaySnapshot) {
  return menu.id === state.productId && menu.posItemId === state.posItemId && menu.code === state.code
    && menu.displayBranchId === state.branchId;
}

export function resolveMenuDisplay(menu: DisplayMenu, state?: MenuDisplaySnapshot) {
  return state && menuDisplayIdentityMatches(menu, state) ? state.display : classifyMenu(menu.code);
}

export const sameMenuDisplay = (a: MenuDisplay, b: MenuDisplay) => a.part === b.part && a.category === b.category;

export function previewMenuDisplay(state: MenuDisplaySnapshot, destination: MenuDisplay | null) {
  const after = destination ?? state.defaultDisplay;
  const changed = state.status === "review" || !sameMenuDisplay(state.display, after);
  return { after, changed, restored: changed && sameMenuDisplay(after, state.defaultDisplay) };
}
