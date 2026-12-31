"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import type { CSSProperties } from "react";
import Container from "@/components/Container";
import { AdminWork } from "@/components/work-banner/AdminWork";
import { useLanguage } from "@/lib/language-context";
import { canAccessAdmin, getUser, isAdmin, isManage } from "@/lib/supabase/auth";
import { ui } from "@/lib/styles/ui";

type AdminMenuAccess = "manage" | "admin" | "leader" | "leader-or-admin" | "all-admin";

const adminMenus = [
  {
    title: {
      ko: "매출확인",
      vi: "Kiểm tra doanh thu",
    },
    description: {
      ko: "POS 매출, 영수증, 일간/월간 현황을 확인합니다.",
      vi: "Kiểm tra doanh thu POS, hóa đơn và tình hình bán hàng.",
    },
    href: "/admin/sales",
    badge: "SALES",
    emoji: "💰",
    access: "manage" as AdminMenuAccess,
  },
  {
    title: {
      ko: "매출확인",
      vi: "Kiểm tra doanh thu",
    },
    description: {
      ko: "월간 매출 현황을 확인합니다.",
      vi: "Kiểm tra tình hình doanh thu hàng tháng.",
    },
    href: "/admin/sales/monthly",
    badge: "SALES",
    emoji: "💰",
    access: "leader" as AdminMenuAccess,
  },
  {
    title: {
      ko: "직원관리",
      vi: "Quản lý nhân viên",
    },
    description: {
      ko: "직원 계정, 권한, 파트, 직급, 근무시간을 관리합니다.",
      vi: "Quản lý tài khoản, quyền, bộ phận, chức vụ và giờ làm.",
    },
    href: "/admin/users",
    badge: "USER",
    emoji: "👤",
    access: "admin" as AdminMenuAccess,
  },
  {
    title: {
      ko: "급여관리",
      vi: "Quản lý lương",
    },
    description: {
      ko: "근태 현황과 급여를 관리하고 급여 기준을 설정합니다.",
      vi: "Quản lý chấm công, tiền lương và thiết lập tiêu chuẩn tính lương.",
    },
    href: "/admin/payroll/attendance",
    badge: "PAY",
    emoji: "💳",
    access: "admin" as AdminMenuAccess,
  },
  {
    title: { ko: "가게 장부", vi: "Sổ cửa hàng" },
    description: { ko: "수입, 비용과 자금계정 잔액을 관리합니다.", vi: "Quản lý thu, chi và số dư tài khoản." },
    href: "/admin/ledger", badge: "LEDGER", emoji: "📒",
    access: "admin" as AdminMenuAccess,
  },
  {
    title: {
      ko: "레시피 등록",
      vi: "Đăng ký công thức",
    },
    description: {
      ko: "메뉴별 레시피 및 POS 차감 연결을 관리합니다.",
      vi: "Quản lý công thức món và liên kết trừ kho POS.",
    },
    href: "/admin/pos/mappings",
    badge: "RECIPE",
    icon: (
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 5 3 2.5v17L12 22l9-2.5v-17L12 5Zm0 0v17M6.5 10l2 .6m7 0 2-.6" />
      </svg>
    ),
    access: "leader-or-admin" as AdminMenuAccess,
  },
  {
    title: { ko: "매장설정", vi: "Cài đặt cửa hàng" },
    description: {
      ko: "매장 영업시간과 근태 기준을 설정합니다.",
      vi: "Thiết lập giờ hoạt động của cửa hàng và tiêu chuẩn chấm công.",
    },
    href: "/admin/settings/store",
    badge: "STORE",
    emoji: "⚙️",
    access: "all-admin" as AdminMenuAccess,
  },
];

const adminPageText = {
  ko: {
    title: "관리자 메뉴",
    description: "매출, 직원, 급여, 레시피 등을 한곳에서 관리합니다.",
    pendingTitle: "운영 기능 준비 중",
    pendingDescription:
      "현재 manager 권한으로 접근 가능한 운영 메뉴를 준비하고 있습니다.",
  },
  vi: {
    title: "Menu quản trị",
    description: "Quản lý doanh thu, nhân viên, lương và công thức tại một nơi.",
    pendingTitle: "Chức năng vận hành đang chuẩn bị",
    pendingDescription:
      "Hiện chỉ có menu kiểm tra doanh thu dành cho quyền manager.",
  },
} as const;

export default function AdminPage() {
  const { lang } = useLanguage();
  const text = adminPageText[lang];
  const [permissionChecked, setPermissionChecked] = useState(false);
  const [currentUser, setCurrentUser] = useState<ReturnType<typeof getUser>>(null);
  useEffect(() => {
    let cancelled = false;

    queueMicrotask(() => {
      if (cancelled) return;
      setCurrentUser(getUser());
      setPermissionChecked(true);
    });

    return () => {
      cancelled = true;
    };
  }, []);

  const visibleMenus =
    permissionChecked && currentUser
      ? adminMenus.filter((menu) => {
          const role = currentUser.role;
          switch (menu.access) {
            case "manage": return isManage(currentUser);
            case "admin": return isAdmin(currentUser);
            case "leader": return role === "leader";
            case "leader-or-admin": return role === "leader" || isAdmin(currentUser);
            case "all-admin": return canAccessAdmin(currentUser);
            default: return false;
          }
        })
      : [];

  return (
    <Container>
      <section style={styles.header}>
        <div style={styles.badgeRow}>
          <span style={styles.adminBadge}>ADMIN</span>
        </div>
        <h1 style={styles.title}>{text.title}</h1>
        <p style={styles.description}>{text.description}</p>
      </section>

      <AdminWork lang={lang} />

      {permissionChecked && visibleMenus.length > 0 && (
        <section style={styles.menuList}>
          {visibleMenus.map((menu) => (
            <Link key={menu.href} href={menu.href} style={styles.menuCard}>
              <span style={menu.icon ? styles.recipeIconBox : styles.emojiBox} aria-hidden="true">
                {menu.icon ?? menu.emoji}
              </span>

              <span style={styles.menuBody}>
                <span style={styles.menuTitleRow}>
                  <strong style={styles.menuTitle}>{menu.title[lang]}</strong>
                  <span style={styles.menuBadge}>{menu.badge}</span>
                </span>
                <span style={menu.icon ? styles.recipeDescription : styles.menuDescription}>
                  {menu.description[lang]}
                </span>
              </span>

              <span style={styles.arrow} aria-hidden="true">
                &gt;
              </span>
            </Link>
          ))}
        </section>
      )}

      {permissionChecked && visibleMenus.length === 0 && (
        <section style={styles.pendingCard}>
          <span style={styles.emojiBox} aria-hidden="true">
            🏪
          </span>
          <span style={styles.menuBody}>
            <strong style={styles.menuTitle}>{text.pendingTitle}</strong>
            <span style={styles.menuDescription}>{text.pendingDescription}</span>
          </span>
        </section>
      )}
    </Container>
  );
}

const styles = {
  header: {
    marginBottom: 12,
  },
  badgeRow: {
    display: "flex",
    marginBottom: 6,
  },
  adminBadge: {
    ...ui.badgeMini,
    background: "#111827",
  },
  title: {
    margin: "0 0 5px",
    fontSize: 22,
    lineHeight: 1.25,
    fontWeight: 950,
    color: "#111827",
  },
  description: {
    ...ui.metaText,
    margin: 0,
    fontSize: 13,
    fontWeight: 700,
  },
  menuList: {
    display: "flex",
    flexDirection: "column",
    gap: 8,
  },
  menuCard: {
    ...ui.card,
    display: "flex",
    alignItems: "center",
    gap: 10,
    padding: "12px 13px",
    borderRadius: 14,
    color: "#111827",
    textDecoration: "none",
  },
  pendingCard: {
    ...ui.card,
    display: "flex",
    alignItems: "center",
    gap: 10,
    padding: "12px 13px",
    borderRadius: 14,
    color: "#111827",
  },
  emojiBox: {
    width: 34,
    height: 34,
    borderRadius: 10,
    background: "#f9fafb",
    border: "1px solid #eef0f3",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: 17,
    flexShrink: 0,
  },
  recipeIconBox: {
    width: 36,
    height: 36,
    borderRadius: 10,
    background: "#FFF3DC",
    color: "#A76A1B",
    display: "grid",
    placeItems: "center",
    flexShrink: 0,
  },
  menuBody: {
    flex: 1,
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: 3,
  },
  menuTitleRow: {
    display: "flex",
    alignItems: "center",
    gap: 7,
    minWidth: 0,
  },
  menuTitle: {
    fontSize: 14,
    fontWeight: 900,
    lineHeight: 1.3,
    color: "#111827",
  },
  menuBadge: {
    ...ui.badgeMini,
    background: "#111827",
    flexShrink: 0,
  },
  menuDescription: {
    ...ui.metaText,
    fontSize: 12,
    fontWeight: 700,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  recipeDescription: {
    ...ui.metaText,
    fontSize: 12,
    fontWeight: 700,
    overflowWrap: "anywhere",
  },
  arrow: {
    color: "#9ca3af",
    fontSize: 16,
    fontWeight: 900,
    flexShrink: 0,
  },
} satisfies Record<string, CSSProperties>;
