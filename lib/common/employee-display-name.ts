export type NamedEmployee = { id: number; name: string | null; full_name?: string | null; username?: string | null };

const words = (value: string | null | undefined) => (value ?? "").normalize("NFC").trim().split(/\s+/).filter(Boolean);
/** Accents tell names apart ("An" is not "Ân"); case and spaces do not. */
const same = (value: string) => words(value).join(" ").toLowerCase();

/**
 * BABA-NOTIFICATION-11-B3-C-PAYROLL-UX: what tells employees of the same name apart, by employee ID. Only those are in the
 * result: "giang (Nguyễn)" by family name, the full name where the family name is shared too, and "giang (#30)"
 * where neither tells them apart. A display label, never the stored name. Employees who left count as well, so that
 * a label does not depend on the month or a filter.
 */
export function sameNameLabels(employees: readonly NamedEmployee[]): Map<number, string> {
  const groups = new Map<string, Map<number, { name: string; full: string }>>();
  for (const { id, name, full_name, username } of employees) {
    const shown = name || full_name || username;
    if (!shown || !same(shown)) continue;
    const group = groups.get(same(shown)) ?? new Map<number, { name: string; full: string }>();
    group.set(Number(id), { name: shown, full: words(full_name).join(" ") });
    groups.set(same(shown), group);
  }
  const labels = new Map<number, string>();
  for (const group of groups.values()) {
    if (group.size < 2) continue;
    const family = (full: string) => (full.includes(" ") ? full.split(" ")[0] : "");
    const alone = (read: (full: string) => string, full: string) => read(full) !== ""
      && [...group.values()].filter(other => same(read(other.full)) === same(read(full))).length === 1;
    for (const [id, { name, full }] of group) {
      labels.set(id, `${name} (${alone(family, full) ? family(full) : alone(value => value, full) && same(full) !== same(name) ? full : `#${id}`})`);
    }
  }
  return labels;
}
