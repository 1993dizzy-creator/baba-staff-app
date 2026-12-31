import { useId, useState } from "react";
import { compareDeductionLine, deductionRecipeQuantity, managedUnitKey, type DeductionStatus, type MenuDeduction } from "@/lib/pos/menu-deduction";
import type { CostInventoryItem, CostLineInput } from "@/lib/pos/menu-cost";
import type { menuDeductionText } from "@/lib/text/menu-cost";
import styles from "./MenuCost.module.css";

type Props = {
  showCard: boolean;
  snapshot: ReturnType<MenuDeduction["target"]>;
  status: DeductionStatus;
  draft: CostLineInput[];
  ingredients: number;
  dirty: boolean;
  recipeVersion: number | null;
  recipeDirty: boolean;
  itemById: Map<number, CostInventoryItem>;
  nameOf: (id: number, item?: CostInventoryItem) => string;
  text: typeof menuDeductionText.ko;
  onAdvanced: () => void;
  busy: boolean;
  saving: boolean;
  disabledReason: string | null;
  confirmed: boolean;
  onConfirm: (checked: boolean) => void;
  onSave: () => void;
  reload?: { label: string; run: () => void };
};

const amount = (value: number) => value.toLocaleString("en-US", { maximumFractionDigits: 6 });

export default function MenuDeductionSummary({
  showCard, snapshot, status, draft, ingredients, dirty, recipeVersion, recipeDirty, itemById, nameOf, text, onAdvanced, busy,
  saving, disabledReason, confirmed, onConfirm, onSave, reload,
}: Props) {
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const editable = ingredients >= 0;
  const existing = snapshot.records.flatMap((mapping) => {
    const rows = mapping.type === "direct" && mapping.inventoryItemId !== null
      ? [{ ...mapping, inventoryItemId: mapping.inventoryItemId, quantity: mapping.multiplier, required: undefined }]
      : mapping.rows;
    return rows.map((line) => ({ mapping, line }));
  });
  const proposed = new Map(draft.map((line) => [line.inventoryItemId, line]));
  const ids = new Set([...existing.map(({ line }) => line.inventoryItemId), ...proposed.keys()]);
  const comparison = Array.from(ids, (id) => {
    const rows = existing.filter(({ line }) => line.inventoryItemId === id);
    const active = rows.filter(({ mapping, line }) => !mapping.archived && mapping.active !== false && line.active !== false);
    const next = proposed.get(id);
    const item = itemById.get(id);
    const result = snapshot.records.filter((mapping) => !mapping.archived).length > 1 || active.length > 1
      ? "duplicate" as const : compareDeductionLine(active[0]?.line, next, item);
    return { id, rows, next, item, result };
  });
  const review = editable && status !== "unknown" && comparison.some(({ result }) => result !== "unchanged");
  const removed = comparison.filter(({ result }) => result === "existingOnly");
  const showBlockedReason = editable && disabledReason && ((showCard && expanded) || disabledReason === text.stale
    || disabledReason === text.advancedOnly || disabledReason === text.unavailable
    || disabledReason === text.quantityRange || disabledReason === text.rejected);
  const count = editable ? <span data-selection-count>{draft.length}/{ingredients}</span> : null;
  const advanced = <button type="button" data-advanced-target className={styles.secondary} disabled={busy} onClick={onAdvanced}>{text.advanced}</button>;
  const reloadButton = editable && reload
    ? <button type="button" className={styles.secondary} disabled={busy} onClick={reload.run}>{reload.label}</button> : null;

  if (!showCard) {
    const existingConnection = status !== "unlinked" || snapshot.records.length > 0 || snapshot.kegLinks.length > 0;
    return (
      <div className={styles.deductionFallback}>
        {existingConnection ? <p className={styles.hint} data-deduction-status={status}>{text.statuses[status]} · {text.executionOff}</p> : null}
        {showBlockedReason ? <p className={styles.hint} data-deduction-disabled>{disabledReason}</p> : null}
        {existingConnection && review ? <p className={styles.issue} data-deduction-review>{text.recipeDifference}</p> : null}
        {reloadButton}
        <button type="button" data-advanced-target className={styles.link} disabled={busy} onClick={onAdvanced}>{text.advanced}</button>
      </div>
    );
  }

  return (
    <section className={styles.deductionSummary} data-deduction-summary>
      <h3>
        <button type="button" className={styles.deductionToggle} aria-expanded={expanded} aria-controls={panelId} onClick={() => setExpanded(!expanded)}>
          <span>{text.title}</span>
          <span className={`${styles.badge} ${styles.deductionBadge}`} data-deduction-status={status}>{text.statuses[status]}</span>
        </button>
      </h3>
      {expanded ? (
        <dl className={`${styles.info} ${styles.deductionMeta}`}>
          {count ? <div><dt>{text.selected}</dt><dd>{count}</dd></div> : null}
          <div><dt>{text.auto}</dt><dd>{text.executionOff}</dd></div>
        </dl>
      ) : (
        <p className={styles.deductionMeta}><span>{text.executionOff}</span>{count}</p>
      )}
      {showBlockedReason ? <p className={styles.deductionNotice} data-deduction-disabled>{disabledReason}</p> : null}
      {review ? <p className={`${styles.issue} ${styles.deductionNotice}`} data-deduction-review>{text.recipeDifference}</p> : null}
      {reloadButton}
      <div id={panelId} hidden={!expanded}>
        {dirty ? <p className={styles.hint}>{text.draft}</p> : null}
        {snapshot.kegLinks.length && status !== "unknown" ? (
          <ul className={styles.deductionDetails}>
            {snapshot.kegLinks.map((keg, index) => (
              <li key={index}>{nameOf(keg.inventoryItemId, itemById.get(keg.inventoryItemId))} · {amount(keg.quantity)} {keg.unit}</li>
            ))}
          </ul>
        ) : null}
        {status !== "unknown" && (comparison.length || snapshot.records.length) ? (
          <details className={styles.fold} data-deduction-comparison>
            <summary>{text.review}</summary>
            <p className={styles.hint}>
              {recipeVersion !== null ? `${text.recipeFilter} · ${text.version} ${recipeVersion}` : null}
              {recipeDirty ? ` · ${text.notSaved}` : null}
            </p>
            <ul className={styles.deductionDetails}>
              {snapshot.records.map((mapping, index) => (
                <li key={index}>{text.previous} · {text.version} {mapping.version ?? text.empty} · {mapping.archived ? text.archived : mapping.active === false ? text.inactive : text.active}</li>
              ))}
              {comparison.map(({ id, rows, next, item, result }) => {
                const managed = next && item ? deductionRecipeQuantity(next.quantity, next.unit, item) : null;
                return (
                  <li key={id} data-deduction-diff={editable ? result : undefined}>
                    <strong>{nameOf(id, item)}</strong>
                    {rows.map(({ line, mapping }, index) => (
                      <div key={index}>
                        {text.previous} · {amount(line.quantity)} {line.managedUnitSnapshot && line.managedUnitSnapshot !== managedUnitKey(item?.unit ?? "")
                          ? line.managedUnitSnapshot : item?.unit ?? ""}
                        {line.sourceQuantity != null ? ` (${amount(line.sourceQuantity)} ${line.sourceUnit ?? ""})` : ""}
                        {line.sourcePackageQuantity != null ? ` · ${text.package} ${amount(line.sourcePackageQuantity)} ${line.sourcePackageUnit ?? ""}` : ""}
                        {line.required != null ? ` · ${line.required ? text.required : text.optional}` : ""}
                        {line.version != null ? ` · ${text.version} ${line.version}` : ""}
                        {mapping.archived ? ` · ${text.archived}` : ` · ${mapping.active === false || line.active === false ? text.inactive : text.active}`}
                      </div>
                    ))}
                    {editable ? <div>
                      {text.proposed} · {next ? `${Number.isFinite(next.quantity) ? amount(next.quantity) : text.empty} ${next.unit}` : text.empty}
                      {managed !== null && (next?.unit !== item?.unit || next?.quantity !== managed) ? ` (= ${amount(managed)} ${item?.unit})` : ""}
                      {item?.contentQuantity != null ? ` · ${text.package} ${amount(item.contentQuantity)} ${item.contentUnit ?? ""}` : ""}
                      {result !== "unchanged" ? <div className={styles.issue}>{text.compare[result]}</div> : null}
                    </div> : null}
                  </li>
                );
              })}
            </ul>
          </details>
        ) : null}
        {editable ? <>
          <p className={styles.hint}>{text.explanation}</p>
          {review ? <p className={styles.hint} data-deduction-change-count>
            {text.changes(comparison.filter(({ result }) => result === "newLine").length,
              comparison.filter(({ result }) => result === "changed").length, removed.length)}
            {removed.length ? <><br />{text.removing} · {removed.map(({ id, item }) => nameOf(id, item)).join(", ")}</> : null}
          </p> : null}
          {!disabledReason ? (
            <label className={styles.deductionCheck}>
              <input type="checkbox" checked={confirmed} disabled={busy} onChange={(event) => onConfirm(event.target.checked)} />
              {text.confirmChange}
            </label>
          ) : null}
        </> : null}
        <div className={styles.deductionActions}>
          {editable ? (
            <button type="button" className={styles.secondary} disabled={busy || Boolean(disabledReason) || !confirmed} onClick={onSave}>
              {saving ? text.savingConnection : text.saveConnection}
            </button>
          ) : null}
          {advanced}
        </div>
        <details className={styles.fold}><summary>{text.adminDetail}</summary><p className={styles.hint}>HOLD · Shadow BLOCKED</p></details>
      </div>
    </section>
  );
}
