"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useLanguage } from "@/lib/language-context";
import { tablesNavigationText } from "@/lib/text/tables-navigation";
import { TablesReadProvider } from "./TablesReadProvider";
import styles from "./navigation.module.css";

export default function TablesLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { lang } = useLanguage();
  const t = tablesNavigationText[lang];
  const tabs = [
    { href: "/tables", label: t.tables },
    { href: "/tables/reservations", label: t.reservations },
    { href: "/tables/kitchen", label: t.kitchen },
    { href: "/tables/bar", label: "BAR" },
  ];

  const content = <>
    <nav className={styles.navigation} aria-label={t.mainNavigation}>
      {tabs.map(({ href, label }) => <Link key={href} href={href} prefetch={false}
        aria-current={pathname === href ? "page" : undefined} className={styles.tab}>{label}</Link>)}
    </nav>
    {pathname === "/tables" ? <div className={styles.canvas}>{children}</div> : children}
  </>;
  // This layout stays mounted when changing store tabs, so the current-order views share one read.
  return <TablesReadProvider active={pathname === "/tables" || pathname === "/tables/kitchen" || pathname === "/tables/bar"}>
    {content}
  </TablesReadProvider>;
}
