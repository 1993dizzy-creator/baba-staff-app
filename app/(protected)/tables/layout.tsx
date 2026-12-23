"use client";

import { usePathname } from "next/navigation";
import SubNav from "@/components/SubNav";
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
  ].map(tab => ({
    ...tab,
    active: pathname === tab.href,
    prefetch: false,
    ariaCurrent: pathname === tab.href ? "page" as const : undefined,
  }));

  const content = <>
    <nav className={styles.navigation} aria-label={t.mainNavigation}>
      <SubNav tabs={tabs} />
    </nav>
    {pathname === "/tables" ? <div className={styles.canvas}>{children}</div> : children}
  </>;
  // This layout stays mounted when changing store tabs, so the current-order views share one read.
  return <TablesReadProvider active={pathname === "/tables" || pathname === "/tables/kitchen" || pathname === "/tables/bar"}>
    {content}
  </TablesReadProvider>;
}
