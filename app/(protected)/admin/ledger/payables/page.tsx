import { redirect } from "next/navigation";

// The separate payables screen was merged into 장부작성 > 미납금 현황.
// Old bookmarks/links land there, keeping a valid ?month=YYYY-MM and ?payableParty=<ledger party id>.
export default async function LegacyPayablesRedirect({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const { month, payableParty } = await searchParams;
  const query = new URLSearchParams();
  if (typeof month === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(month)) query.set("month", month);
  if (typeof payableParty === "string" && /^[1-9]\d{0,14}$/.test(payableParty)) query.set("payableParty", payableParty);
  redirect(query.size ? `/admin/ledger/entries?${query}` : "/admin/ledger/entries");
}
