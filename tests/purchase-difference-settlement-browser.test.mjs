// F-9-B in the real payment-confirmation sheet, with answers supplied by the test. No server, no database.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';

const css = readFileSync('app/(protected)/admin/ledger/entries/entries.module.css', 'utf8');
const cssModule = 'module.exports=new Proxy({}, {get:(_,key)=>key==="__esModule"?false:key});';
const stubs = { './entries.module.css': cssModule, './KeepingUi.module.css': cssModule, './PurchaseSettlementDetails.module.css': cssModule,
  '@/components/bar/keeping/KeepingUi': 'module.exports=require("../components/bar/keeping/KeepingUi");' };
const api = '/api/admin/ledger/payables/settle-difference';
const sourceKey = 'sheet-entry:fixture-ledger-file-2026:20261201:2026-12-24:expense-an-lien-fruit';
const item = (payableId, partyId, amount, payments = []) => ({ payableId, partyId, businessDate: '2026-12-24', itemName: `품목${payableId}`, itemNameVi: null, supplierName: partyId === 27 ? 'An Liên' : 'Chợ', quantity: 1, unitPrice: amount,
  amount, paidAmount: 0, remainingAmount: amount, appPaymentStatus: 'unconfirmed', paymentDate: null,
  purchaseSettlement: { originalAmount: amount, adjustmentAmount: 0, effectiveAmount: amount, cashPaidAmount: 0, remainingAmount: amount, status: 'unpaid', adjustments: [], payments } });

test('final settlement: KO/VI, narrow and wide, lost answer, existing payment', { skip: !process.env.PLAYWRIGHT_MODULE_PATH }, async () => {
  const fixture = await maintenanceFixture('app/(protected)/admin/ledger/entries/PaymentVerificationSection.tsx', stubs, { css }), { page } = fixture;
  const start = async (lang, items, canPay = true) => {
    await page.setViewportSize({ width: lang === 'ko' ? 320 : 1000, height: 900 });
    await page.goto(page.url()); // a reload keeps session storage
    await page.evaluate(({ lang, items, canPay }) => {
      localStorage.setItem('baba_user', JSON.stringify({ id: 2, role: 'owner' }));
      window.refreshed = 0; window.fetch = window.qa.fetch;
      window.show = rows => window.mount({ group: rows.length ? { items: rows, count: rows.length, amount: rows.reduce((sum, row) => sum + row.remainingAmount, 0) } : null,
        vi: lang === 'vi', canPay, accounts: [{ id: 1, display_name: 'CASH' }, { id: 2, display_name: 'BANK' }],
        onPaid: async () => { window.refreshed++; window.show(rows.filter(row => row.partyId !== 27)); } });
      window.show(items);
    }, { lang, items, canPay });
  };
  const answer = async (url, json, status = 200) => {
    await page.waitForFunction(url => window.qa.requests.some(r => r.url === url && !r.done), url);
    return page.evaluate(({ url, json, status }) => { const r = window.qa.requests.find(r => r.url === url && !r.done); r.done = true; r.resolve(Response.json(json, { status })); return JSON.parse(r.init.body); }, { url, json, status });
  };
  // No part of the sheet may scroll sideways.
  const fits = async () => assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll('[role=dialog], [role=dialog] *')].filter(e => ['auto', 'scroll'].includes(getComputedStyle(e).overflowX) && e.scrollWidth > e.clientWidth + 1).map(e => e.className)), []);
  const posts = () => page.evaluate(api => window.qa.requests.filter(r => r.url === api).length, api);
  const day = [item(1, 27, 80000), item(2, 27, 69000), item(3, 27, 42000), item(4, 27, 160000), item(9, 10, 22000)];
  const openForm = async vi => { await page.locator('#root button').first().click(); await page.getByRole('button', { name: vi ? /Quyết toán cuối/ : /최종 정산 \(차액/ }).click(); };
  const fill = async (dialog, paid) => {
    await dialog.locator('input[inputmode=decimal]').fill(String(paid));
    await dialog.locator('select').nth(0).selectOption('1'); await dialog.locator('select').nth(1).selectOption('prepaid');
    await dialog.locator('input[placeholder="12월!G385"]').fill('12월!G385');
    await dialog.locator('input[placeholder^="sheet-entry:"]').fill(sourceKey);
  };
  try {
    for (const lang of ['ko', 'vi']) {
      const vi = lang === 'vi', dialog = page.getByRole('dialog'), submitName = vi ? 'Xác nhận quyết toán' : '최종 정산 확정';
      await start(lang, day); await page.evaluate(() => sessionStorage.clear());
      await openForm(vi);
      const submit = dialog.getByRole('button', { name: submitName }), summary = dialog.getByTestId('difference-settlement-summary');
      for (const paid of [351000, 341000, 352000]) { await fill(dialog, paid); assert.equal(await summary.count(), 0); assert.equal(await dialog.getByRole('alert').count(), 1); assert.equal(await submit.isEnabled(), false); }
      await fill(dialog, 350000);
      for (const text of ['351.000 ₫', '350.000 ₫', '1.000 ₫', '0 ₫']) assert.ok((await summary.innerText()).includes(text), text);
      assert.equal(await submit.isEnabled(), false, 'needs the explicit confirmation');
      await dialog.locator('input[type=checkbox]').check(); assert.equal(await submit.isEnabled(), true);
      await dialog.locator('input[inputmode=decimal]').fill('349500'); assert.equal(await submit.isEnabled(), false, 'an edit clears the confirmation');
      await dialog.locator('input[inputmode=decimal]').fill('350000'); await dialog.locator('input[type=checkbox]').check();
      const source = dialog.locator('input[placeholder^="sheet-entry:"]');
      await source.fill(sourceKey.replace('expense-an-lien-fruit', 'row-385')); assert.equal(await dialog.getByRole('alert').count(), 1); assert.equal(await submit.isEnabled(), false, 'a row number is not a source');
      await source.fill(sourceKey); assert.equal(await submit.isEnabled(), false); await dialog.locator('input[type=checkbox]').check();
      await fits();
      if (process.env.F9B_SCREENSHOTS) { mkdirSync(process.env.F9B_SCREENSHOTS, { recursive: true }); await page.screenshot({ path: `${process.env.F9B_SCREENSHOTS}/form-${lang}.png` }); }
      await submit.dblclick(); assert.equal(await posts(), 1, 'one request');
      // The answer is lost after the commit; the exact request survives a reload.
      const sent = await answer(api, { ok: false, code: 'GATEWAY' }, 504);
      assert.deepEqual({ ...sent, requestId: null }, { requestId: null, partyId: 27, businessDate: '2026-12-24', payableIds: [1, 2, 3, 4], originalAmount: 351000, paidAmount: 350000, fundAccountId: 1, occurredAt: '2026-12-24T12:00:00+07:00', paymentTransactionId: null, basis: 'prepaid', sheetReference: '12월!G385', sheetSourceKey: sourceKey, paymentConfirmed: true });
      await start(lang, []); // everything else is gone from the list; the request is still reachable
      await page.locator('#root button').first().click(); await dialog.getByRole('button', { name: vi ? /chưa rõ kết quả/ : /결과 미확인 최종 정산/ }).click();
      const lookup = dialog.getByRole('button', { name: vi ? 'Tra cứu trạng thái' : '정산 상태 조회' }), again = dialog.getByRole('button', { name: vi ? 'Gửi lại cùng yêu cầu' : '같은 요청 다시 보내기' });
      await lookup.click(); await answer(api + '/status', { ok: true, status: 'unconfirmed', resendable: false }); await dialog.getByRole('alert').waitFor();
      assert.equal(await again.count(), 0, 'damaged evidence is never sent again'); assert.equal(await page.evaluate(() => Object.keys(sessionStorage).length), 1); await fits();
      await lookup.click(); await answer(api + '/status', { ok: true, status: 'unconfirmed', resendable: true }); await again.waitFor();
      await lookup.click();
      assert.deepEqual(await answer(api + '/status', { ok: true, status: 'completed' }), sent); assert.equal(await posts(), 0, 'recovery does not send it again');
      // Only the finished screen has this title; "완납" is also part of the pending screen's "완납 예정".
      await dialog.getByText(vi ? 'Đã quyết toán' : '정산을 완료했습니다', { exact: false }).waitFor(); assert.equal(await page.evaluate(() => window.refreshed), 1); await fits();
      if (process.env.F9B_SCREENSHOTS) await page.screenshot({ path: `${process.env.F9B_SCREENSHOTS}/done-${lang}.png` });
      assert.equal(await page.evaluate(() => Object.keys(sessionStorage).length), 0);

      // A payment already recorded: no payment time is sent and the payment is named.
      await start(lang, [item(4, 27, 1000, [{ transactionId: 6515, businessDate: '2026-12-24', amount: 159000 }])]); await openForm(vi); await fill(dialog, 350000);
      assert.ok((await dialog.innerText()).includes('#6515')); assert.ok((await summary.innerText()).includes('351.000 ₫'));
      await dialog.locator('input[type=checkbox]').check(); await submit.click();
      const existing = await answer(api, { ok: false, refused: true, code: 'MONTH_CLOSED' }, 409);
      assert.deepEqual([existing.paymentTransactionId, existing.occurredAt, existing.originalAmount], [6515, null, 351000]);
      await dialog.getByRole('alert').waitFor(); assert.equal(await page.evaluate(() => Object.keys(sessionStorage).length), 0, 'a refusal leaves nothing pending');

      // Never offered for another supplier or in a read-only month.
      await start(lang, [item(9, 10, 22000)]); await page.locator('#root button').first().click(); assert.equal(await page.getByRole('button', { name: vi ? /Quyết toán cuối/ : /최종 정산/ }).count(), 0);
      await start(lang, day, false); await page.locator('#root button').first().click(); assert.equal(await page.getByRole('button', { name: vi ? /Quyết toán cuối/ : /최종 정산/ }).count(), 0);
    }
  } finally { await fixture.close(); }
});
