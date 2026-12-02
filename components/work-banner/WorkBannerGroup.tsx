"use client";

import { useId, useState } from "react";
import { workBannerText } from "@/lib/text/work-banner";
import { WorkBanner, type WorkBannerContent, type WorkBannerLanguage } from "./WorkBanner";
import styles from "./WorkBanner.module.css";

export type WorkBannerItem = WorkBannerContent & {
  /** Stable identity within the caller's current account and business scope. */
  id: string;
};

const priority = { urgent: 0, pending: 1, info: 2, success: 3, failure: 3, "follow-up": 3 };

export function WorkBannerGroup({ items, lang, collapseExtraInfo = false }: {
  items: readonly (WorkBannerItem | false | null | undefined)[];
  lang: WorkBannerLanguage;
  /** Keep the first info banner and all warnings visible. Fold additional info only. */
  collapseExtraInfo?: boolean;
}) {
  const extraId = useId();
  const [expanded, setExpanded] = useState(false);
  const seen = new Set<string>();
  const ordered = items.filter((item): item is WorkBannerItem => {
    if (!item || (item.kind === "pending" && item.count === 0) || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  }).sort((a, b) => priority[a.kind] - priority[b.kind]);
  if (!ordered.length) return null;

  const extra = collapseExtraInfo ? ordered.filter(item => item.kind === "info").slice(1) : [];
  const t = workBannerText[lang];
  const renderBanner = ({ id, ...item }: WorkBannerItem) => <WorkBanner key={id} lang={lang} {...item} />;
  return (
    <div className={styles.group}>
      {ordered.filter(item => !extra.includes(item)).map(renderBanner)}
      {extra.length > 0 ? <>
        <button type="button" className={styles.groupToggle} aria-expanded={expanded} aria-controls={extraId}
          onClick={() => setExpanded(!expanded)}>{expanded ? t.lessInfo : t.moreInfo}</button>
        <div id={extraId} className={styles.group} hidden={!expanded}>{extra.map(renderBanner)}</div>
      </> : null}
    </div>
  );
}
