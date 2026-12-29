import type { CSSProperties } from "react";

/**
 * A name on its own. `marked`: it ends with what tells same-named employees apart, "giang (Nguyễn)" or "giang (#30)"
 * (sameNameLabels), and that part is drawn smaller. Only the caller knows this: any other name, brackets or not, stays as it is.
 */
export default function EmployeeName({ name, marked = false }: { name: string; marked?: boolean }) {
  const cut = marked && name.endsWith(")") ? name.lastIndexOf(" (") + 1 : 0;
  return cut > 0 ? <>{name.slice(0, cut)}<span style={markStyle}>{name.slice(cut)}</span></> : <>{name}</>;
}

const markStyle: CSSProperties = { fontSize: "0.78em", fontWeight: 500 };
