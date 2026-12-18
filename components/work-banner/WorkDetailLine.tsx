import Link from "next/link";
import type { ReactNode } from "react";
import styles from "./WorkBanner.module.css";

export function WorkDetailLine({ href, label, children }: { href: string; label: string; children: ReactNode }) {
  return <div className={styles.detailLine}>
    <div>{children}</div>
    <Link href={href} prefetch={false}>{label}</Link>
  </div>;
}

export function WorkDetailMore({ href, label, lang, total, shown }: {
  href: string;
  label: string;
  lang: "ko" | "vi";
  total: number;
  shown: number | undefined;
}) {
  if (shown === undefined) return <Link href={href} prefetch={false}>{label}</Link>;
  const remaining = total - shown;
  if (remaining <= 0) return null;
  return <div className={styles.detailMore}>
    <WorkDetailLine href={href} label={label}>
      {lang === "ko" ? `외 ${remaining}건` : `Còn ${remaining} mục`}
    </WorkDetailLine>
  </div>;
}
