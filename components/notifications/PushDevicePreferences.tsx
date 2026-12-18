"use client";

import { useEffect, useRef, useState } from "react";
import { readWorkBannerScope } from "@/lib/auth/work-banner-scope";
import { requestPushDevicePreferences, type PushDevicePreference } from "@/lib/notifications/push-client";
import { notificationSettingsText } from "@/lib/text/notifications";

const copy = {
  ko: {
    title: "이 기기의 유형별 수신 설정",
    hint: "실제 수신에는 기기 푸시와 해당 유형의 매장 정책이 모두 켜져 있어야 합니다.",
    loading: "수신 대상을 확인하고 있습니다.",
    unavailable: "기기별 Push 설정을 준비 중입니다.",
    empty: "이 기기에 설정할 Push 수신 대상이 없습니다.",
    error: "기기별 알림 설정을 확인하지 못했습니다.",
    saveError: "저장을 확인하지 못했습니다. 설정을 다시 불러오세요.",
    denied: "현재 계정에서 이 설정에 접근할 수 없습니다.",
    retry: "설정 다시 불러오기",
    policyOff: "매장 정책으로 중지",
    on: "켜짐",
    off: "꺼짐",
  },
  vi: {
    title: "Cài đặt nhận theo loại trên thiết bị này",
    hint: "Chỉ nhận khi thiết bị bật thông báo đẩy và cửa hàng cho phép loại đó.",
    loading: "Đang kiểm tra loại thông báo được nhận.",
    unavailable: "Đang chuẩn bị cài đặt thông báo đẩy theo thiết bị.",
    empty: "Bạn không được chỉ định nhận loại thông báo đẩy nào.",
    error: "Không tải được cài đặt thông báo của thiết bị.",
    saveError: "Chưa xác nhận đã lưu. Hãy tải lại cài đặt.",
    denied: "Tài khoản hiện tại không có quyền truy cập cài đặt này.",
    retry: "Tải lại cài đặt",
    policyOff: "Tạm dừng theo chính sách cửa hàng",
    on: "Bật",
    off: "Tắt",
  },
} as const;

export default function PushDevicePreferences({ lang, scope }: { lang: "ko" | "vi"; scope: string }) {
  const t = copy[lang];
  const [items, setItems] = useState<PushDevicePreference[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "unavailable" | "denied" | "error" | "saveError">("loading");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const mounted = useRef(false);
  const saving = useRef(false);

  useEffect(() => {
    let active = true;
    mounted.current = true;
    const current = () => active && readWorkBannerScope() === scope;
    queueMicrotask(async () => {
      if (!current()) return;
      const result = await requestPushDevicePreferences(current);
      if (!current()) return;
      setItems(Array.isArray(result) ? result : []);
      setState(Array.isArray(result) ? "ready" : result);
    });
    return () => { active = false; mounted.current = false; };
  }, [scope, revision]);

  async function save(item: PushDevicePreference) {
    if (saving.current || state !== "ready") return;
    saving.current = true;
    setBusy(true);
    const current = () => mounted.current && readWorkBannerScope() === scope;
    try {
      const result = await requestPushDevicePreferences(current, { typeCode: item.code, enabled: !item.enabled });
      if (!current()) return;
      if (Array.isArray(result)) setItems(result);
      else {
        if (result !== "error") setItems([]);
        setState(result === "error" ? "saveError" : result);
      }
    } finally {
      saving.current = false;
      if (current()) setBusy(false);
    }
  }

  return <div className="mt-3 border-t border-slate-200 pt-3 text-sm" aria-busy={busy || state === "loading"}>
    <h2 className="my-0 text-sm font-semibold">{t.title}</h2>
    <p className="my-2 text-slate-600">{t.hint}</p>
    {state !== "ready" && <p className="my-2" role={state === "saveError" || state === "error" ? "alert" : "status"}>{t[state]}</p>}
    {state === "ready" && items.length === 0 && <p className="my-2" role="status">{t.empty}</p>}
    {(state === "error" || state === "saveError" || state === "denied") &&
      <button className="my-1 underline" type="button" onClick={() => {
        setState("loading");
        setRevision(value => value + 1);
      }}>{t.retry}</button>}
    {items.length > 0 && <ul className="m-0 list-none p-0">
      {items.map(item => {
        const label = notificationSettingsText[lang].typeNames[item.code] ?? item.code;
        const on = item.enabled;
        return <li className="flex min-w-0 items-center justify-between gap-2 border-b border-slate-200 py-2" key={item.code}>
          <span className="min-w-0 break-words">{label}{!item.allowed && <small className="block text-slate-600">{t.policyOff}</small>}</span>
          <button type="button" role="switch" aria-checked={on} aria-label={label} data-type={item.code}
            className={`min-h-9 min-w-16 shrink-0 rounded-full border px-2 text-xs font-semibold disabled:opacity-60 ${on
              ? "border-emerald-700 bg-emerald-700 text-white" : "border-slate-400 bg-slate-100 text-slate-800"}`}
            disabled={!item.allowed || busy || state !== "ready"} onClick={() => void save(item)}>{on ? t.on : t.off}</button>
        </li>;
      })}
    </ul>}
  </div>;
}
