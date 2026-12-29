// F-9-C form with answers supplied by the test. No server, no database.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';

const css = readFileSync('app/(protected)/admin/ledger/entries/entries.module.css', 'utf8');
const cssModule = 'module.exports=new Proxy({}, {get:(_,key)=>key==="__esModule"?false:key});';
const stubs = { './entries.module.css': cssModule, './KeepingUi.module.css': cssModule,
  '@/components/bar/keeping/KeepingUi': 'module.exports=require("../components/bar/keeping/KeepingUi");' };
const api = '/api/admin/ledger/payroll-advances/sheet';
const source = 'sheet-entry:fixture-ledger-file-2026:20261201:2026-12-24:expense-ung-luong-them';

test('sheet advance form: KO/VI, narrow and wide, look-alike, lost answer', { skip: !process.env.PLAYWRIGHT_MODULE_PATH }, async () => {
  const fixture = await maintenanceFixture('app/(protected)/admin/ledger/entries/SheetPayrollAdvance.tsx', stubs, { css }), { page } = fixture;
  const start = async (vi, withDraft = true) => {
    await page.setViewportSize({ width: vi ? 1000 : 320, height: 900 });
    await page.goto(page.url()); // a reload keeps session storage
    await page.evaluate(({ vi, withDraft }) => {
      localStorage.setItem('baba_user', JSON.stringify({ id: 2, role: 'owner' }));
      window.recorded = []; window.active = null; window.fetch = window.qa.fetch;
      const onActive = value => { window.active = value; };
      window.show = amount => window.mount({ vi, disabled: false, onActive, onBusy: () => {}, onRecorded: async value => { window.recorded.push(value); },
        draft: withDraft ? { userId: 24, employee: 'Cô thêm', amount, accountId: 1, date: '2026-12-24', time: '', memo: '' } : null });
      window.show(1500000);
    }, { vi, withDraft });
  };
  const answer = async (url, json, status = 200) => {
    await page.waitForFunction(url => window.qa.requests.some(r => r.url === url && !r.done), url);
    return page.evaluate(({ url, json, status }) => { const r = window.qa.requests.find(r => r.url === url && !r.done); r.done = true; r.resolve(Response.json(json, { status })); return JSON.parse(r.init.body); }, { url, json, status });
  };
  const posts = () => page.evaluate(api => window.qa.requests.filter(r => r.url === api).length, api);
  const stored = () => page.evaluate(() => Object.keys(sessionStorage).length);
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'no sideways scroll');
  const shot = async name => { if (process.env.F9C_SCREENSHOTS) { mkdirSync(process.env.F9C_SCREENSHOTS, { recursive: true }); await page.screenshot({ path: `${process.env.F9C_SCREENSHOTS}/${name}.png`, fullPage: true }); } };
  try {
    for (const vi of [false, true]) {
      const lang = vi ? 'vi' : 'ko', open = page.getByRole('button', { name: vi ? /Ghi theo nguồn/ : /장부 시트 원천으로 등록/ }), submit = page.getByRole('button', { name: vi ? 'Ghi khoản ứng theo nguồn' : '시트 원천 가불 등록' });
      const paid = page.getByRole('checkbox', { name: vi ? /khoản ứng này đã chi/ : /실제 지급된 것을 확인/ }), separate = page.getByRole('checkbox', { name: vi ? /khoản này khác/ : /다른 지급입니다/ });
      const sourceInput = page.getByPlaceholder(/^sheet-entry:/);
      await start(vi); await page.evaluate(() => sessionStorage.clear());
      await open.waitFor(); assert.equal(await page.evaluate(() => window.active), false, 'the ordinary advance form is untouched until opened');
      await open.click(); await submit.waitFor(); assert.equal(await page.evaluate(() => window.active), true);
      await page.getByPlaceholder('NGUYEN VAN A').fill('Cô thêm'); await page.getByPlaceholder('12월!G394').fill('12월!G394'); await sourceInput.fill(source);
      const review = await page.getByTestId('sheet-advance-review').innerText();
      for (const text of ['#24', 'Cô thêm', '1.500.000 ₫', '2026-12-24', '2026-12']) assert.ok(review.includes(text), text);
      assert.equal(await submit.isEnabled(), false, 'needs the explicit confirmation'); await paid.check(); assert.equal(await submit.isEnabled(), true);
      await page.evaluate(() => window.show(1400000)); await page.getByText('1.400.000 ₫').waitFor(); assert.equal(await submit.isEnabled(), false, 'an edit clears the confirmation');
      await page.evaluate(() => window.show(1500000)); await page.getByText('1.500.000 ₫').waitFor();
      await sourceInput.fill(source.replace('expense-ung-luong-them', 'row-394')); assert.equal(await paid.isEnabled(), false, 'a row number is not a source');
      await sourceInput.fill(source); await paid.check(); await fits(); await shot(`form-${lang}`);
      // A look-alike is shown and must be named before the same facts can be sent again.
      await submit.dblclick(); assert.equal(await posts(), 1, 'one request');
      const first = await answer(api, { ok: false, refused: true, code: 'POSSIBLE_DUPLICATE', candidates: [{ transactionId: 6516, payrollAdjustmentId: 64 }] }, 409);
      assert.deepEqual({ ...first, requestId: null }, { requestId: null, userId: 24, employeeName: 'Cô thêm', amount: 1500000, occurredAt: '2026-12-24T12:00:00+07:00', fromAccountId: 1, payrollMonth: '2026-12-01',
        sheetReference: '12월!G394', sheetSourceKey: source, memo: null, separateTransactionIds: [], paymentConfirmed: true });
      await separate.waitFor(); assert.ok((await page.getByTestId('sheet-advance').innerText()).includes('#6516')); assert.equal(await submit.isEnabled(), false); assert.equal(await paid.isEnabled(), false); await fits(); await shot(`look-alike-${lang}`);
      await separate.check(); await paid.check(); await submit.click();
      // The answer is lost after the commit; the exact request survives a reload in any form state.
      const sent = await answer(api, { ok: false }, 504); assert.deepEqual(sent.separateTransactionIds, [6516]); assert.equal(sent.requestId, first.requestId);
      await page.getByTestId('sheet-advance-pending').getByRole('alert').waitFor(); await start(vi, false);
      const lookup = page.getByRole('button', { name: vi ? 'Tra cứu trạng thái' : '가불 상태 조회' }), again = page.getByRole('button', { name: vi ? 'Gửi lại cùng yêu cầu' : '같은 요청 다시 보내기' });
      await lookup.click(); await answer(api + '/status', { ok: true, status: 'unconfirmed', resendable: false }); await page.getByRole('alert').waitFor(); assert.equal(await again.count(), 0); assert.equal(await stored(), 1);
      await lookup.click(); await answer(api + '/status', { ok: true, status: 'unconfirmed', resendable: true }); await again.waitFor(); await fits(); await shot(`pending-${lang}`);
      await lookup.click(); assert.deepEqual(await answer(api + '/status', { ok: true, status: 'completed', transactionId: 7, payrollAdjustmentId: 8 }), sent);
      await page.waitForFunction(() => window.recorded.length === 1 && sessionStorage.length === 0); assert.equal(await posts(), 0, 'recovery does not send it again');
      assert.equal(await page.evaluate(() => window.recorded[0].transactionId), 7);
    }
  } finally { await fixture.close(); }
});

// FIX-01: the real entries page. The ordinary form shows a sheet advance that may be the same payment, and an
// unknown sheet request cannot be entered again through the ordinary form.
const pageStubs = {
  ...Object.fromEntries(['./MonthCloseSheet', './PartnerSelect', './ManualDisplayEditor', './CancelledManualTransactions', './ManualDisplayHistory', './RevenueReclassification',
    './PaymentVerificationSection', '@/components/ledger/InventoryProjectionResolution', '@/components/ledger/InventoryPurchaseCaseSummary', '@/components/ledger/InventoryPurchaseCaseDetails',
    '@/components/ledger/PurchaseSettlementDetails', '@/components/ledger/ReserveEntryHistoryList', '@/components/ledger/PayablePaymentRecovery', '@/components/inventory/InventoryLoadingCard'].map(key => [key, 'module.exports=()=>null;'])),
  ...stubs, './SettlementPeriodSummary.module.css': cssModule, './card-settlements.module.css': cssModule,
  '@/components/Container': 'module.exports=({children})=>children;', '@/components/ledger/InventoryWorkBanner': 'exports.InventoryWorkBanner=()=>null;',
};

test('ordinary advance form: look-alike sheet advance and an unknown sheet request', { skip: !process.env.PLAYWRIGHT_MODULE_PATH }, async () => {
  const fixture = await maintenanceFixture('app/(protected)/admin/ledger/entries/page.tsx', pageStubs, { css }), { page } = fixture;
  const ordinary = '/api/admin/ledger/payroll-advances', month = '2026-12';
  const answer = async (url, json, status = 200, method = 'GET') => {
    await page.waitForFunction(({ url, method }) => window.qa.requests.some(r => r.url === url && !r.done && (r.init?.method ?? 'GET') === method), { url, method });
    return page.evaluate(({ url, json, status, method }) => { const r = window.qa.requests.find(r => r.url === url && !r.done && (r.init?.method ?? 'GET') === method); r.done = true; r.resolve(Response.json(json, { status })); return r.init?.body ? JSON.parse(r.init.body) : null; }, { url, json, status, method });
  };
  const writes = () => page.evaluate(() => window.qa.requests.filter(r => r.init?.method === 'POST').map(r => r.url));
  const open = async (vi, pending = null) => {
    await page.setViewportSize({ width: vi ? 390 : 320, height: 900 }); await page.reload(); await page.clock.setFixedTime(new Date('2026-12-24T05:00:00Z'));
    await page.evaluate(({ lang, month, pending }) => {
      window.qa.lang = lang; window.qa.pathname = '/admin/ledger/entries'; window.qa.query = 'month=' + month; window.qa.router.push = window.qa.router.replace;
      localStorage.setItem('baba_user', JSON.stringify({ id: 2, role: 'owner' })); sessionStorage.clear(); if (pending) sessionStorage.setItem('ledger-sheet-advance:2', JSON.stringify(pending));
      window.fetch = window.qa.fetch; window.mount();
    }, { lang: vi ? 'vi' : 'ko', month, pending });
    await answer(`/api/admin/ledger?month=${month}&scope=entries`, { month, fundsView: { month, mode: 'live', asOf: '2026-12-24', businessDateExclusive: null },
      summary: { receivedIncome: 0, otherIncome: 0, actualCashOutflow: 0, displayedExpense: 0, cardGrossSales: 0, monthlySettledGross: 0, cardSettlementDifference: 0 },
      accounts: [{ id: 1, code: 'store_cash', type: 'cash', display_name: 'CASH', is_active: true, is_business_fund: true, balance: 0 }], categories: [], partners: [], entries: [] });
    await answer(`/api/admin/ledger/month-close?month=${month}&mode=status`, { month, state: 'open' }); await answer(`/api/admin/ledger/investments?month=${month}&mode=summary`, { month, configured: false });
    await page.getByRole('button', { name: vi ? /Thêm/ : /추가/ }).first().click(); const dialog = page.getByRole('dialog');
    await dialog.locator('[data-manual-field=expense-category]').selectOption('__payroll_advance__'); await answer(ordinary, { ok: true, employees: [{ userId: 24, name: 'Cô thêm', part: 'kitchen' }, { userId: 30, name: 'giang', part: 'hall', label: 'giang (Nguyễn)' }, { userId: 33, name: 'giang', part: 'hall', label: 'giang (Hà)' }] });
    await dialog.locator('[data-manual-field=employee] option[value="24"]').waitFor({ state: 'attached' });
    // Told apart in the selection; the suggested memo keeps the stored name.
    assert.deepEqual((await dialog.locator('[data-manual-field=employee] option').allInnerTexts()).filter(name => name.startsWith('giang')), ['giang (Hà)', 'giang (Nguyễn)'].sort((a, b) => a.includes('Nguyễn') ? -1 : 1));
    await dialog.locator('[data-manual-field=employee]').selectOption('30'); assert.equal(await dialog.locator('input, textarea').evaluateAll(nodes => nodes.some(n => n.value.includes('giang') && !n.value.includes('('))), true);
    await dialog.locator('[data-manual-field=employee]').selectOption('24'); await dialog.locator('[data-manual-field=amount]').fill('1500000');
    await dialog.locator('[data-manual-field=expense-account]').selectOption('1');
    return { dialog, save: dialog.locator('button[form=manual-ledger-entry]') };
  };
  try {
    for (const vi of [false, true]) {
      const { dialog, save } = await open(vi); const separate = dialog.getByTestId('advance-separate').getByRole('checkbox');
      await save.click(); const refusal = { ok: false, code: 'POSSIBLE_DUPLICATE', result: { status: 'possible_duplicate', candidates: [{ transactionId: 7001, payrollAdjustmentId: 90 }] } };
      const first = await answer(ordinary, refusal, 409, 'POST'); assert.equal('separateTransactionIds' in first, false);
      await separate.waitFor(); assert.ok((await dialog.getByTestId('advance-separate').innerText()).includes('#7001')); assert.ok(!(await dialog.innerText()).includes('POSSIBLE_DUPLICATE'), 'a sentence, not a code');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (process.env.F9C_SCREENSHOTS) await page.screenshot({ path: `${process.env.F9C_SCREENSHOTS}/ordinary-${vi ? 'vi' : 'ko'}.png` });
      // Without the confirmation the same request goes out unnamed; an edit drops the confirmation.
      await separate.check(); await dialog.locator('[data-manual-field=amount]').fill('1600000'); assert.equal(await dialog.getByTestId('advance-separate').count(), 0);
      await dialog.locator('[data-manual-field=amount]').fill('1500000'); await separate.waitFor(); if (!await separate.isChecked()) await separate.check();
      await save.click(); const second = await answer(ordinary, { ok: false, code: 'MONTH_CLOSED' }, 409, 'POST'); assert.deepEqual(second.separateTransactionIds, [7001]); assert.equal(second.requestId, first.requestId);

      // An unknown sheet request: only the lookup is offered, and submitting the form by any means sends nothing.
      const held = { requestId: 'f418a078-c318-4a55-aea4-f0775c8f9d13', userId: 24, employeeName: 'Cô thêm', amount: 1500000, occurredAt: '2026-12-24T12:00:00+07:00', fromAccountId: 1, payrollMonth: '2026-12-01', sheetReference: '12월!G394', sheetSourceKey: source, paymentConfirmed: true, separateTransactionIds: [], memo: null };
      const blocked = await open(vi, held); await blocked.dialog.getByTestId('sheet-advance-pending').waitFor(); assert.equal(await blocked.save.count(), 0, 'no ordinary save button');
      await page.evaluate(() => document.getElementById('manual-ledger-entry').requestSubmit()); await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 50))); assert.deepEqual(await writes(), []);
      // The request appears only after the form was opened (another component state): the submit itself refuses.
      const late = await open(vi); await page.evaluate(held => sessionStorage.setItem('ledger-sheet-advance:2', JSON.stringify(held)), held);
      await late.save.click(); await late.dialog.getByText(vi ? /chưa rõ kết quả/ : /결과를 확인하지 못한 시트 원천/).waitFor(); assert.deepEqual(await writes(), []);
    }
  } finally { await fixture.close(); }
});
