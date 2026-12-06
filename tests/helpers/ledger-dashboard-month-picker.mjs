export function ledgerDashboardMonthPicker(page) {
  return page.getByRole("region", { name: /^(조회 월|Tháng báo cáo)$/ }).locator("details");
}

export async function chooseLedgerDashboardMonth(page, value) {
  const [year, month] = value.split("-");
  const picker = ledgerDashboardMonthPicker(page);
  await picker.locator("summary").click();
  await picker.locator('input[name="year"]').fill(year);
  await picker.locator('select[name="month"]').selectOption(month);
  await picker.getByRole("button", { name: /^(조회|Xem báo cáo)$/ }).click();
}
