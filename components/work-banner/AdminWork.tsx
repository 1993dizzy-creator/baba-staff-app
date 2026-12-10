"use client";

import Link from "next/link";
import { useId } from "react";
import { AdminLeavePendingBanner } from "@/components/attendance/LeavePendingBanner";
import { useWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { canManageBarKeeping, normalizeBarPermissionValue } from "@/lib/bar/permissions";
import { isInventoryPart } from "@/lib/inventory/parts";
import { ledgerSettingsHref } from "@/lib/partners/settings-view";
import { inventoryWorkAdminRoles } from "@/lib/sales/inventory-work-status";
import { canAccessAdmin, getUser, isAdmin, isManage } from "@/lib/supabase/auth";
import { WorkBanner } from "./WorkBanner";

const copy = {
  ko: {
    title: "미처리 업무",
    directory: "업무 화면에서 확인",
    description: "아래 업무의 현재 상태는 각 화면에서 확인할 수 있습니다.",
    pos: "POS 재고 미차감", inventory: "입고 장부 업무", supplier: "거래처 등록대기",
    sales: "POS 결제·영업 마감", attendance: "근태 확인", extra: "추가근무 확인",
    employees: "직원 설정 확인", bar: "BAR 키핑 만료", settlement: "거래처 정산",
    reserves: "준비금 확정대기", payroll: "급여 검토", holidays: "매장설정 → 공휴일 탭",
  },
  vi: {
    title: "Việc chưa xử lý",
    directory: "Xem tại màn hình nghiệp vụ",
    description: "Bạn có thể kiểm tra tình trạng hiện tại tại từng màn hình nghiệp vụ.",
    pos: "POS chưa trừ kho", inventory: "Ghi sổ phiếu nhập kho", supplier: "Nhà cung cấp chờ đăng ký",
    sales: "Thanh toán POS và chốt ngày", attendance: "Kiểm tra chấm công", extra: "Kiểm tra làm thêm",
    employees: "Kiểm tra cài đặt nhân viên", bar: "Hạn lưu giữ rượu tại BAR", settlement: "Quyết toán với đối tác",
    reserves: "Xác nhận khoản dự phòng", payroll: "Kiểm tra lương", holidays: "Cài đặt cửa hàng → Thẻ ngày lễ",
  },
} as const;

export function AdminWork({ lang }: { lang: keyof typeof copy }) {
  const headingId = useId();
  const scope = useWorkBannerScope();
  const user = scope === null ? null : getUser();
  if (!user || !canAccessAdmin(user) || user.is_active === false || user.app_login_enabled === false) return null;

  const role = normalizeBarPermissionValue(user.role);
  const admin = isAdmin(user);
  const posHref = inventoryWorkAdminRoles.some(allowed => allowed === role) ? "/admin/sales"
    : role === "leader" && isInventoryPart(normalizeBarPermissionValue(user.part)) ? "/admin/sales/monthly" : null;

  return <AdminWorkSection key={scope} headingId={headingId} lang={lang} links={{
    pos: posHref,
    inventory: admin ? "/admin/ledger/entries" : null,
    supplier: admin ? ledgerSettingsHref("partners", "pending") : null,
    sales: isManage(user) ? "/admin/sales" : null,
    attendance: admin ? "/admin/payroll/attendance" : null,
    extra: admin ? "/admin/payroll" : null,
    employees: admin ? "/admin/users" : null,
    // The existing session returns an active actor without an is_active field.
    // This is link visibility only; the BAR endpoint authorizes every read.
    bar: canManageBarKeeping({ ...user, is_active: true }) ? "/bar/keeping" : null,
    settlement: admin ? "/admin/ledger/entries" : null,
    reserves: admin ? ledgerSettingsHref("reserves") : null,
    payroll: admin ? "/admin/payroll" : null,
    holidays: "/admin/settings/store",
  }} />;
}

type WorkLink = Exclude<keyof typeof copy.ko, "title" | "directory" | "description">;

function AdminWorkSection({ headingId, lang, links }: {
  headingId: string;
  lang: keyof typeof copy;
  links: Record<WorkLink, string | null>;
}) {
  const t = copy[lang];
  return <section aria-labelledby={headingId} className="mb-4 min-w-0 space-y-2">
    <h2 id={headingId} className="m-0 text-sm font-bold text-slate-900">{t.title}</h2>
    <AdminLeavePendingBanner />
    <WorkBanner
      kind="info"
      lang={lang}
      title={t.directory}
      details={<>
        <p className="m-0 mb-2">{t.description}</p>
        <ul className="m-0 grid list-none gap-2 p-0 sm:grid-cols-2">
          {(Object.keys(links) as WorkLink[]).map(key => {
            const href = links[key];
            return href && <li key={key} className="min-w-0">
              <Link className="block break-words rounded-md px-2 py-1.5 font-semibold underline focus-visible:outline-2" href={href} prefetch={false}>{t[key]}</Link>
            </li>;
          })}
        </ul>
      </>}
    />
  </section>;
}
