import { WorkBannerGroup } from "@/components/work-banner/WorkBannerGroup";
import { settlementWorkForMonth, type SettlementWorkItem } from "@/lib/ledger/settlement-work";

export function SettlementWorkBanner({ month, businessDate, parties, lang, onOpen }: {
  month: string;
  businessDate: string;
  parties: Parameters<typeof settlementWorkForMonth>[0];
  lang: "ko" | "vi";
  onOpen: (item: SettlementWorkItem) => void;
}) {
  const work = settlementWorkForMonth(parties, month, businessDate);
  const labels = lang === "vi"
    ? { today: "Kiểm tra kỳ thanh toán hôm nay", passed: "Còn số dư sau ngày đối chiếu", upcoming: "Kỳ thanh toán sắp tới" }
    : { today: "오늘 정산 확인", passed: "정산 기준일 경과 · 잔액 있음", upcoming: "정산 예정" };
  if (!work.today.length && !work.passed.length && !work.upcoming.length) return null;
  return <div style={{ marginTop: 8 }}><WorkBannerGroup lang={lang} items={(["today", "passed", "upcoming"] as const).map(group => {
    const items = work[group];
    if (!items.length) return null;
    return {
      id: group, kind: group === "upcoming" ? "info" : "pending",
      title: labels[group], count: items.length, countSuffix: lang === "vi" ? " kỳ" : "건",
      details: <ul data-work-detail="list">
        {items.map(item => <li key={`${item.partyId}:${item.periodKey}`} data-work-detail="actions">
          <button type="button" onClick={() => onOpen(item)}>
            {item.partyName} · <time data-work-detail="meta" dateTime={item.referenceDate}>{item.referenceDate}</time> →
          </button>
        </li>)}
      </ul>,
    };
  })} /></div>;
}
