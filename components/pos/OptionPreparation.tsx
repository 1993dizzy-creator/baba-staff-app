"use client";

import { useState } from "react";
import { OPTION_SOURCES, type OptionPreparationAction, type OptionPreparationState, type OptionSource, type PreparationMaterial } from "@/lib/pos/option-preparation";
import { optionPreparationText } from "@/lib/text/option-preparation";
import styles from "./MenuCost.module.css";

type Lang = keyof typeof optionPreparationText;
export type PreparationSubmit = (action: OptionPreparationAction, change: Record<string, unknown>) => Promise<boolean>;
export function optionSourceLabel(source: OptionSource, lang: Lang) {
  return source === "pos" ? "CUKCUK POS" : optionPreparationText[lang][source];
}

export function PreparationSourceSelect({ scope, lang, disabled, onChange }: {
  scope: OptionSource | ""; lang: Lang; disabled: boolean; onChange: (scope: OptionSource | "") => void;
}) {
  const t = optionPreparationText[lang];
  return <label className={styles.field}>{t.scope}
    <select data-preparation-scope value={scope} disabled={disabled} onChange={(event) => onChange(event.target.value as OptionSource | "")}>
      <option value="">{t.chooseScope}</option>
      {(Object.keys(OPTION_SOURCES) as OptionSource[]).map((source) => (
        <option key={source} value={source}>{optionSourceLabel(source, lang)}</option>
      ))}
    </select>
  </label>;
}
const amount = (n: number | null) => n?.toLocaleString("en-US", { maximumFractionDigits: 4 }) ?? "–";

export function PreparationMaterials({ items, lang }: { items: PreparationMaterial[]; lang: Lang }) {
  if (!items.length) return <p className={styles.hint}>{optionPreparationText[lang].empty}</p>;
  return <ul className={styles.preparationMaterials}>{items.map((item) => (
    <li key={item.itemId}>
      <strong>{(lang === "vi" ? item.nameVi || item.name : item.name || item.nameVi) ?? "–"} #{item.itemId}</strong>
      <span>{amount(item.quantity)} {item.inputUnit} → {amount(item.managedQuantity)} {item.unit}
        {item.packQuantity !== null ? ` · ${amount(item.packQuantity)} ${item.packUnit}/${item.unit}` : ""}</span>
    </li>
  ))}</ul>;
}

export function OptionRelation({ state, lang, mayApprove, disabled, submit, onDirty, relationCurrent }: {
  state: OptionPreparationState; lang: Lang; mayApprove: boolean; disabled: boolean;
  submit: PreparationSubmit; onDirty: (dirty: boolean) => void;
  relationCurrent: (source: OptionSource) => boolean;
}) {
  const t = optionPreparationText[lang];
  const [source, setSource] = useState<OptionSource>("pos");
  const [evidence, setEvidence] = useState("");
  const [expires, setExpires] = useState("");
  const [basis, setBasis] = useState("approved_alias");
  const [confirmed, setConfirmed] = useState(false);
  const relation = state.sources[source].relationship;
  const rawId = source === "pos" ? state.observedRawId : state.context.optionId;
  const date = (value: string | null) => value ? new Date(value).toLocaleString(lang === "ko" ? "ko-KR" : "vi-VN", { timeZone: "Asia/Ho_Chi_Minh" }) : "–";
  async function persist(action: "approve" | "revoke") {
    const validUntil = expires ? new Date(`${expires}T23:59:59+07:00`).toISOString() : null;
    if (await submit(action, { ...OPTION_SOURCES[source], rawId, evidence: evidence.trim(), validUntil,
      basis: source === "pos" ? basis : "approved_alias", expectedRelationVersion: relation.version })) {
      setEvidence(""); setExpires(""); setConfirmed(false); onDirty(false);
    }
  }
  return (
    <details className={styles.fold} data-option-relationship>
      <summary>{t.relation}<small>{relationCurrent(source) ? t.approved : relation.version ? t.review : state.observedRawId ? t.candidate : t.unobserved}</small></summary>
      {state.stale ? <button type="button" className={styles.link} disabled={disabled} onClick={() => void submit("review", {})}>{t.refresh}</button> : null}
      <label className={styles.field}>{t.source}
        <select value={source} disabled={disabled}
          onChange={(event) => {
            setSource(event.target.value as OptionSource); setEvidence(""); setExpires("");
            setBasis("approved_alias"); setConfirmed(false); onDirty(false);
          }}>
          {(Object.keys(OPTION_SOURCES) as OptionSource[]).map((scope) =>
            <option key={scope} value={scope}>{optionSourceLabel(scope, lang)}</option>)}
        </select>
      </label>
      <p className={styles.hint}>{t.sourceConflict}</p>
      <dl className={styles.preparationFacts}>
        <dt>{t.parentId}</dt><dd>{state.context.posId}</dd><dt>{t.optionId}</dt><dd>{state.context.optionId}</dd>
        <dt>{t.rawId}</dt><dd>{relation.rawId ?? rawId ?? "–"}</dd>
        <dt>{t.version}</dt><dd>{relation.version ?? "–"}</dd><dt>{t.approver}</dt><dd>{relation.approvedBy ?? "–"}</dd>
        <dt>{t.from}</dt><dd>{date(relation.validFrom)}</dd><dt>{t.until}</dt><dd>{date(relation.validUntil)}</dd>
        <dt>{t.evidence}</dt><dd>{relation.evidence ?? "–"}</dd>
      </dl>
      {mayApprove && ((state.optionActive && state.observedRawId) || relation.version !== null) ? <>
        {source === "pos" ? <label className={styles.field}>{t.evidence}
          <select value={basis} disabled={disabled} onChange={(event) => { setBasis(event.target.value); setConfirmed(false); }}>
            <option value="approved_alias">{t.alias}</option><option value="provider">{t.provider}</option>
          </select>
        </label> : null}
        <label className={styles.field}>{t.relationEvidence}
          <input maxLength={1000} value={evidence} disabled={disabled}
            onChange={(event) => { setEvidence(event.target.value); setConfirmed(false); onDirty(Boolean(event.target.value || expires)); }} />
        </label>
        <label className={styles.field}>{t.validUntil}
          <input type="date" value={expires} disabled={disabled}
            onChange={(event) => { setExpires(event.target.value); setConfirmed(false); onDirty(Boolean(evidence || event.target.value)); }} />
        </label>
        <label className={styles.check}><input type="checkbox" checked={confirmed} disabled={disabled}
          onChange={(event) => setConfirmed(event.target.checked)} />{t.confirm}</label>
        <div className={styles.preparationActions}>
          <button type="button" className={styles.secondary} disabled={disabled || !state.optionActive || !state.observedRawId || !confirmed || evidence.trim().length < 12 || !expires}
            onClick={() => void persist("approve")}>{t.approve}</button>
          {relation.version !== null ? <button type="button" className={styles.secondary} disabled={disabled || !confirmed || evidence.trim().length < 12}
            onClick={() => void persist("revoke")}>{t.revoke}</button> : null}
        </div>
      </> : null}
    </details>
  );
}
