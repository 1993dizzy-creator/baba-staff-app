import Link from "next/link";
import type { ReactNode } from "react";
import styles from "./WorkBanner.module.css";

export function WorkDetailLine({ href, label, children }: { href: string; label: string; children: ReactNode }) {
  return <div className={styles.detailLine}>
    <div>{children}</div>
    <Link href={href} prefetch={false}>{label}</Link>
  </div>;
}
