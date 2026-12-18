"use client";

import { Children, Fragment, isValidElement, useId, useState, type ReactNode, type Ref } from "react";
import { workBannerText } from "@/lib/text/work-banner";
import styles from "./WorkBanner.module.css";

export type WorkBannerKind = "info" | "success" | "failure" | "pending" | "urgent" | "follow-up";
export type WorkBannerLanguage = keyof typeof workBannerText;

export type WorkBannerContent = {
  kind: WorkBannerKind;
  title: string;
  description?: ReactNode;
  /** Pass only a verified count for this exact work item. Unknown counts can be omitted. */
  count?: number | null;
  countSuffix?: string;
  sideAction?: ReactNode;
  action?: ReactNode;
  details?: ReactNode;
  /** Reserve live announcements for results of a user action. */
  announce?: "status" | "alert";
};

const icons: Record<WorkBannerKind, ReactNode> = {
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5m0-8h.01" /></>,
  success: <><circle cx="12" cy="12" r="9" /><path d="m8 12 2.5 2.5 5.5-5.5" /></>,
  failure: <><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6m0-6-6 6" /></>,
  "follow-up": <><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5m0 3.5h.01" /></>,
  pending: <><path d="M10.3 4.8a2 2 0 0 1 3.4 0l7.1 12.3a2 2 0 0 1-1.7 3H4.9a2 2 0 0 1-1.7-3Z" /><path d="M12 9v4m0 3h.01" /></>,
  urgent: <><path d="m8.2 3 7.6 0L21 8.2v7.6L15.8 21H8.2L3 15.8V8.2Z" /><path d="M12 7.5v5m0 3.5h.01" /></>,
};

type Props = WorkBannerContent & {
  lang: WorkBannerLanguage;
  row?: boolean;
  icon?: ReactNode;
  expansion?: { open: boolean; toggle: () => void };
  ref?: Ref<HTMLDivElement>;
  "data-testid"?: string;
};

function hasContent(content: ReactNode): boolean {
  return Children.toArray(content).some(child => {
    if (typeof child === "string") return child.trim() !== "";
    if (isValidElement<{ children?: ReactNode }>(child) && child.type === Fragment) {
      return hasContent(child.props.children);
    }
    return true;
  });
}

export function WorkBanner({ lang, kind, title, description, count, countSuffix, sideAction, action, details, announce, row, icon, expansion, ref, "data-testid": testId }: Props) {
  const detailId = useId();
  const [localExpanded, setExpanded] = useState(false);
  const expanded = expansion?.open ?? localExpanded;
  const t = workBannerText[lang];
  if (kind === "pending" && count === 0) return null;
  const showDescription = hasContent(description);
  const showActions = hasContent([action, sideAction]);
  const hasDetails = showDescription || showActions || hasContent(details);

  return (
    <div ref={ref} className={row ? `${styles.banner} ${styles.row}` : styles.banner} data-work-banner={kind} data-testid={testId}>
      <svg className={styles.icon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {icon ?? icons[kind]}
      </svg>
      <div className={styles.copy} role={announce} aria-atomic={announce ? true : undefined}>
        <span className={styles.srOnly}>{t[kind]}{" "}</span>
        <strong className={styles.title}>{title}{count != null && (row ? count >= 0 : count > 0)
          ? <> · <span className={styles.count}>{countSuffix ? count + countSuffix : t.count(count)}</span></> : null}</strong>
      </div>
      {hasDetails ? (
        <>
          <button type="button" className={styles.toggle} aria-expanded={expanded} aria-controls={detailId}
            aria-label={`${title} · ${expanded ? t.detailsClose : t.detailsOpen}`} onClick={expansion?.toggle ?? (() => setExpanded(value => !value))}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
              strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
          </button>
          <div id={detailId} className={styles.details} hidden={!expanded}>
            {showDescription ? <div className={styles.description}>{description}</div> : null}
            {details}
            {showActions ? <div className={styles.actions}>{action}{sideAction}</div> : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
