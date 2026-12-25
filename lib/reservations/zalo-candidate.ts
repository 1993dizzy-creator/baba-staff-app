import { normalizeReservationCandidate, type ReservationCandidate } from "./candidate.ts";
import { isDateKey, reservationTables, visitParts } from "./policy.ts";
import type { InboxItem } from "./types.ts";

type Review = "change" | "multiple" | "duplicate" | "non_booking" | "unavailable";
export type InboxCandidate = { fields: ReservationCandidate } | { review: Review };

export function visibleZaloMessage(text: string): string {
  // Match only the configured Bot's displayed name, including its decomposed Unicode form.
  return text.replace(/(^|[^\p{L}\p{N}_.@+-])@(?:Bot[ \t]+)?đ(?:ặ|ă\u0323|a\u0323\u0306|a\u0306\u0323)t[ \t]+BABA(?![\p{L}\p{M}\p{N}_])[ \t]*/giu, "$1");
}

const cancel = /취소|(?<![\p{L}\p{N}])(?:hủy|huỷ|cancel|cancelled|canceled)(?![\p{L}\p{N}])/iu;
const change = /변경|수정|바꿔|바꾸|미뤄|연기|(?<![\p{L}\p{N}])(?:đổi|dời|hoãn|sửa|thay đổi|lùi\s+(?:xuống|sang|lại|giờ)|reschedule)(?![\p{L}\p{N}])/iu;
const multiple = /(?:두|둘|세|여러|[2-9])\s*(?:건|팀|개의?\s*예약)|(?:hai|ba|[2-9])\s*(?:lượt|nhóm|đơn|lịch|yêu cầu)\s*đặt|(?:예약|đặt bàn)\s*(?:#\s*)?[12]\s*[:.)](?!\d)/iu;
const alternative = /(?:또는|혹은|아니면|중\s*하나|(?<![\p{L}\p{N}])(?:hoặc|or)(?![\p{L}\p{N}]))/iu;
const duplicate = /중복\s*(?:예약|접수)|다시\s*보냄|이미\s*등록|(?:đặt|gửi)\s*trùng|gửi\s*lại|đã\s*đặt/iu;
const negatedBooking = /예약\s*(?:은\s*|을\s*)?(?:금지|불가|없|받지|하지\s*(?:마|않)|안\s*(?:해|함|받)|필요\s*없)|(?:안|못)\s*(?:받는|하는)\s*예약|(?<![\p{L}\p{N}])(?:(?:không|ko|k|đừng|chớ|cấm|ngừng|dừng|chưa)\s+(?:(?:cần|được|nhận|thể|muốn|cho|phải|có|thêm|khách|tiếp\s+tục|giúp)\s+){0,4}(?:đặt|giữ)\s+(?:bàn|chỗ)|(?:do\s+not|don['’]t|never|cannot|can['’]t|no\s+need\s+to)\s+(?:book|reserve)|(?:no\s+(?:more\s+)?|not\s+accepting\s+)(?:table\s+)?(?:bookings?|reservations?)\b)/iu;

function dateKey(year: string, month: string, day: string): string | null {
  const date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  return isDateKey(date) ? date : null;
}

function visitDates(text: string, messageAt: string | null): (string | null)[] {
  const dates: (string | null)[] = [];
  for (const m of text.matchAll(/(?<![\d/.-])(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?!\d|[-/.]\d)/g)) {
    dates.push(dateKey(m[1], m[3], m[4]));
  }
  for (const m of text.matchAll(/(?<![\d/.-])(\d{1,2})([-/.])(\d{1,2})\2(\d{4})(?!\d|[-/.]\d)/g)) {
    dates.push(dateKey(m[4], m[3], m[1]));
  }
  for (const m of text.matchAll(/(?<!\d)(\d{4})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/g)) {
    dates.push(dateKey(m[1], m[2], m[3]));
  }
  for (const m of text.matchAll(/(?<![\p{L}\p{N}])ngày\s*(\d{1,2})\s*tháng\s*(\d{1,2})\s*năm\s*(\d{4})(?!\d)/giu)) {
    dates.push(dateKey(m[3], m[2], m[1]));
  }
  const sentAt = messageAt && /(?:Z|[+-]\d{2}:\d{2})$/i.test(messageAt) ? Date.parse(messageAt) : NaN;
  for (const m of text.matchAll(/(?<![\p{L}\p{N}])(?:오늘|내일|모레|hôm nay|ngày mai|ngày kia)(?![\p{L}\p{N}])/giu)) {
    const relative = m[0].toLowerCase();
    const offset = ["오늘", "hôm nay"].includes(relative) ? 0 : ["내일", "ngày mai"].includes(relative) ? 1 : 2;
    const shifted = new Date(sentAt + offset * 86_400_000);
    dates.push(Number.isFinite(shifted.getTime()) ? visitParts(shifted.toISOString()).date : null);
  }
  return dates;
}

function timeKey(hour: string, minute: string, period?: string): string | null {
  let h = Number(hour);
  if (period) {
    if (h < 1 || h > 12) return null;
    h = h % 12 + (/오후|저녁|chiều|tối|trưa|pm/i.test(period) ? 12 : 0);
  }
  return h < 24 && Number(minute) < 60 ? `${String(h).padStart(2, "0")}:${minute.padStart(2, "0")}` : null;
}

function visitTimes(text: string): (string | null)[] {
  if (/\d{1,2}\s*(?:[-~–]|부터|đến)\s*\d{1,2}\s*(?:시|h|giờ)(?![\p{L}])/iu.test(text)) return [null];
  const times: (string | null)[] = [];
  // Consume a period together with its time so the same literal cannot be read twice.
  const pattern = /(?<![\d:/])(?:(오전|오후|저녁)[ \t]*)?(\d{1,2})(?::(\d{2})(?![\d:])|[ \t]*시(?:[ \t]*(?:(\d{1,2})[ \t]*분|(반)))?|[ \t]*h(\d{2}(?!\d))?(?![\p{L}\p{N}])|[ \t]*giờ(?![\p{L}])(?:[ \t]*(?:(\d{1,2})[ \t]*phút|(rưỡi)))?|[ \t]+(rưỡi)(?=[ \t]+(?:sáng|chiều|tối|trưa)(?!\p{L})))(?:[ \t]*(오전|오후|저녁|sáng|chiều|tối|trưa|am|pm)(?![\p{L}]))?/giu;
  for (const m of text.matchAll(pattern)) {
    const [, before, hour, clockMinute, koreanMinute, koreanHalf, compactMinute, vietnameseMinute, vietnameseHalf, shortHalf, after] = m;
    const prefix = text.slice(0, m.index);
    const suffix = text.slice(m.index + m[0].length);
    if (/(?<![\p{L}\p{N}])(?:약|대략|khoảng|tầm)[ \t]*$/iu.test(prefix) || /^[ \t]*(?:쯤|경|정도)/u.test(suffix)) {
      times.push(null);
      continue;
    }
    if (before && after && before !== after) { times.push(null); continue; }
    if (!before && !after && clockMinute === undefined && Number(hour) >= 1 && Number(hour) <= 12) {
      times.push(null);
      continue;
    }
    const minute = clockMinute ?? koreanMinute ?? compactMinute ?? vietnameseMinute ?? (koreanHalf || vietnameseHalf || shortHalf ? "30" : "00");
    times.push(timeKey(hour, minute, before ?? after));
  }
  return times;
}

function customerNames(text: string): (string | null)[] {
  const names: (string | null)[] = [];
  const label = /(?:^|[\s,;|])(?:예약자(?:명|[ \t]*이름)?|고객[ \t]*이름|성함|이름|họ và tên|họ tên|tên(?:[ \t]+(?:khách(?:[ \t]+hàng)?|người[ \t]+đặt)(?=[ \t]*[:：-]))?|người[ \t]+đặt|(?:guest[ \t]+)?name(?=[ \t]*[:：-]))(?:([ \t]*[:：-][ \t]*)|[ \t]+)([^\n,;|]+)/giu;
  for (const m of text.matchAll(label)) {
    if (!m[1] && /^khách(?:\s|$)/iu.test(m[2])) { names.push(null); continue; }
    const name = m[2].split(/[ \t]+(?:(?:방문|날짜|일시|시간|인원|예약자|내일|오늘|모레|vào|lúc|ngày|giờ|số|tên|đặt|xin|hôm)(?![\p{L}\p{N}])|\d)/iu)[0]
      .trim().replace(/^["“]|["”]$/g, "").replace(/님$/, "")
      .replace(/^(?:a|c)[ \t]+(?=\p{Lu})/u, "");
    names.push(name);
  }
  for (const m of text.matchAll(/(?:^|[\n,;])\s*([\p{L}\p{M}]{2,20})\s*(?:님\s*)?이름으로/gu)) {
    names.push(m[1]);
  }
  return names.map(name => name && /^[\p{L}\p{M}]+(?:[ '\u2019-][\p{L}\p{M}]+)*$/u.test(name)
    && !/^(?:미정|없음|모름|방문|날짜|시간|인원|không rõ|chưa rõ|chưa biết|ngày|giờ|lúc|tbd)$/iu.test(name) ? name : null);
}

function partySizes(text: string): number[] {
  const people = /\d{1,3}[ \t]*(?:[-~–/]|에서|đến)[ \t]*\d{1,3}[ \t]*(?:명|인|người|ng|khách|pax|people|guests)(?![\p{L}\p{N}])/iu;
  if (people.test(text)) return [];
  const sizes = [...text.matchAll(/(?<![\d.,-])(\d{1,3})[ \t]*(?:명|인|người|ng|khách|pax|people|guests)(?![\p{L}\p{N}])/giu)]
    .map(m => Number(m[1]));
  for (const m of text.matchAll(/(?:인원|số\s*(?:người|khách)|party(?:\s+size)?)\s*[:：]\s*(\d{1,3})(?![\d.,-])/giu)) sizes.push(Number(m[1]));
  return sizes;
}

export function zaloInboxCandidate(item: InboxItem): InboxCandidate {
  if (item.status !== "received" || item.piiPurged || item.reservationIds.length || !item.messageText?.trim()) {
    return { review: "unavailable" };
  }
  const text = visibleZaloMessage(item.messageText).normalize().trim();
  if (!text) return { review: "unavailable" };
  if (item.deliveryCount > 1 || item.payloadMismatchCount || duplicate.test(text)) return { review: "duplicate" };
  if (negatedBooking.test(text)) return { review: "non_booking" };
  if (change.test(text) || cancel.test(text)) return { review: "change" };
  if (multiple.test(text) || alternative.test(text)) return { review: "multiple" };

  const nameMatches = customerNames(text);
  const dateMatches = visitDates(text, item.messageAt);
  const timeMatches = visitTimes(text);
  if (nameMatches.length > 1 && (dateMatches.length > 1 || timeMatches.length > 1)) return { review: "multiple" };
  const names = [...new Set(nameMatches)];
  const dates = [...new Set(dateMatches)];
  const times = [...new Set(timeMatches)];
  const sizes = [...new Set(partySizes(text))];
  if ([names, dates, times, sizes].some(values => values.length > 1)) return { review: "multiple" };
  return { fields: normalizeReservationCandidate({
    customerName: names[0], visitDate: dates[0], visitTime: times[0], partySize: sizes[0],
  }) };
}

const tableHint = /(?<![\p{L}\p{N}])(?:BAR[ \t]*[:#]?[ \t]*\d+|b[ \t]*\d+|(?:bàn|table|테이블)[ \t]*(?:số|#|[:：])?[ \t]*\d+)(?![\p{L}\p{N}])/giu;

function tableRequest(text: string) {
  const shorthand: string[] = [];
  // A count following the list needs a separator and a person unit. Keep it
  // in the message text so it is never interpreted as another seat.
  const rest = text.replace(/(?<![\p{L}\p{N}])BAR[ \t]*[:#]?[ \t]*(\d{1,2})(?:(?:[ \t]*([-–])[ \t]*(?:BAR[ \t]*)?(\d{1,2}))|((?:[ \t]*[,/+][ \t]*(?:BAR[ \t]*)?\d{1,2})+))([ \t]+\d{1,3}[ \t]*(?:명|인|người|ng|khách|pax|people|guests))?[ \t]*[.!]?[ \t]*$/gimu,
    (_whole, first: string, range: string | undefined, last: string | undefined, list: string | undefined, party: string | undefined) => {
      if (range) {
        const n = Number(first), end = Number(last);
        if (n < 1 || n >= end || end > 11) shorthand.push("BAR?");
        else for (let seat = n; seat <= end; seat++) shorthand.push("BAR" + seat);
      } else {
        shorthand.push("BAR" + first, ...[...(list ?? "").matchAll(/\d+/g)].map(seat => "BAR" + seat[0]));
      }
      return party ?? "";
    });
  const hints = [...rest.matchAll(tableHint)];
  const names = [...shorthand, ...hints.map(m => {
    const number = m[0].match(/\d+$/)?.[0] ?? "";
    return /^bar/i.test(m[0]) ? "BAR" + number : number;
  })];
  const tableNames = [...new Set(names)];
  const withoutHints = rest.replace(tableHint, "");
  const bar = tableNames.some(n => n.startsWith("BAR"))
    || /(?<![\p{L}\p{N}])(?:quầy\s+bar|ghế\s+bar|chỗ\s+bar|bar\s+seats?|bar)(?![\p{L}\p{N}])|바\s*좌석/iu.test(withoutHints);
  const abbreviatedList = hints.some(h => /^[ \t]*(?:(?:[-~–/,;+]|và|đến|and)[ \t]*\d(?!\d*[:h])|[-~–][ \t]*BAR[ \t]*\d)|^[ \t]+\d+(?![\p{L}\d:])/iu
    .test(rest.slice(h.index + h[0].length)));
  const unsafe = names.some(n => !reservationTables.some(t => t.name === n))
    || (bar && names.some(n => !n.startsWith("BAR")))
    || names.length !== tableNames.length || (!bar && tableNames.length > 1)
    || abbreviatedList;
  return { tables: { bar, tableNames, unsafe }, dateText: rest };
}

export function analyzeZaloReservation(item: InboxItem) {
  const candidate = zaloInboxCandidate(item);
  const text = visibleZaloMessage(item.messageText ?? "").normalize().trim();
  const { tables, dateText } = tableRequest(text);
  const inquiry = /\?|예약\s*(?:가능|문의)|자리\s*있|(?:còn|có)\s+(?:bàn|chỗ)|(?:được|dc|đc)\s+(?:không|ko|k)\b|(?:can|could)\s+(?:we|i)\s+(?:book|reserve)/iu;
  const explicit = /(?<![\p{L}\p{N}])(?:đặt\s+(?:bàn|chỗ)|(?:book|reserve)\s+(?:a\s+)?table)(?![\p{L}\p{N}])|신규\s*예약|예약\s*(?:접수|등록|부탁|해주세요)/iu;
  const form = /(?:^|\n)\s*(?:tên(?:\s+khách)?|họ\s+(?:và\s+)?tên|guest\s+name|name|예약자(?:명)?|고객\s*이름)\s*[:：]/iu;
  const schedule = /(?:^|\n)\s*(?:ngày|giờ|date|time|방문일|날짜|방문시간|시간)[^:\n]{0,24}[:：]/iu;
  const size = /(?:^|\n)\s*(?:số\s+(?:người|khách)|party(?:\s+size)?|인원)\s*[:：]/iu;
  if ("review" in candidate) {
    const intent = candidate.review === "change" && cancel.test(text) ? "cancel" : candidate.review;
    return { intent, tables, candidate, ready: false } as const;
  }
  if (inquiry.test(text)) return { intent: "inquiry", tables, candidate, ready: false } as const;
  if (!explicit.test(text) && !(form.test(text) && schedule.test(text) && size.test(text))) {
    return { intent: "general", tables, candidate, ready: false } as const;
  }
  const f = candidate.fields;
  const unsupportedDate = /(?<![\d/.-])\d{1,2}([/.-])\d{1,2}(?!\d|[/.-]\d)/u.test(dateText);
  const uncertain = /미정|예정인원|확인\s*중|아마|(?<!\p{L})(?:(?:chưa\s+chốt|chưa\s+xác\s+nhận|có\s+thể|dự\s+kiến|tentative|maybe)(?!\p{L})|(?:khoảng|tầm)\s*\d)/iu;
  const ready = !tables.unsafe && !unsupportedDate && !uncertain.test(text) && !!(f.customerName && f.visitDate && f.visitTime && f.partySize)
    && (!tables.bar || !tables.tableNames.length || tables.tableNames.length === f.partySize);
  return { intent: "new", tables, candidate, ready } as const;
}
