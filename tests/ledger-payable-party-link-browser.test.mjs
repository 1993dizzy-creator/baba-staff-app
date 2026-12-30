// UI-QA C-2: a supplier payment notification opens 장부작성 > 미납금 현황 > the supplier, on the real ledger page with the
// existing sheets. Deferred fake transport only. Needs PLAYWRIGHT_MODULE_PATH.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const cssModule = 'module.exports=new Proxy({}, {get:(_,key)=>key==="__esModule"?false:key});';
const stubs = {
  ...Object.fromEntries(['./MonthCloseSheet', './PartnerSelect', './ManualDisplayEditor', './ManualTransactionForm', './CancelledManualTransactions', './ManualDisplayHistory', './RevenueReclassification',
    '@/components/ledger/InventoryProjectionResolution', '@/components/ledger/InventoryPurchaseCaseSummary', '@/components/ledger/InventoryPurchaseCaseDetails', '@/components/ledger/ReserveEntryHistoryList',
    '@/components/inventory/InventoryLoadingCard'].map(key => [key, 'module.exports=()=>null;'])),
  ...Object.fromEntries(['./entries.module.css', './SettlementPeriodSummary.module.css', './KeepingUi.module.css', './card-settlements.module.css', './PurchaseSettlementDetails.module.css'].map(key => [key, cssModule])),
  '@/components/Container': 'module.exports=({children})=>children;',
  '@/components/bar/keeping/KeepingUi': 'module.exports=require("../components/bar/keeping/KeepingUi");',
  '@/components/ledger/InventoryWorkBanner': 'exports.InventoryWorkBanner=()=>null;',
};
const css = readFileSync('components/work-banner/WorkBanner.module.css', 'utf8') + readFileSync('app/(protected)/admin/ledger/entries/entries.module.css', 'utf8') + readFileSync('components/bar/keeping/KeepingUi.module.css', 'utf8') + 'body{font-family:sans-serif}';
const purchase = (payableId, partyId, supplierName, businessDate, amount) => ({ payableId, partyId, supplierName, businessDate, itemName: `Gin ${payableId}`, itemNameVi: null, quantity: 1, unitPrice: amount, amount, paidAmount: 0, remainingAmount: amount, appPaymentStatus: 'unconfirmed', paymentDate: null });
const verification = { items: [purchase(1, 3, 'Wow Spirit', '2026-12-26', 2953000), purchase(2, 3, 'Wow Spirit', '2026-12-30', 230000), purchase(3, 10, 'Chợ', '2026-12-28', 800000)], totalPending: 3983000, pendingCount: 3 };
const party = (partyId, partyName, amount) => ({ partyId, partyName, settlementMonth: '2026-12', settlementAsOf: '2026-12-30', settlementPolicy: { paymentMode: 'postpaid', settlementMode: 'none' }, balanceAnchors: [], closingOutstanding: amount, outstandingAmount: amount,
  openCount: amount ? 1 : 0, settlementPeriods: [], periodPurchases: amount, periodPayments: 0 });
const parties = [party(5, 'Fixture supplier', 100), party(6, 'Paid supplier', 0)];

async function reply(page, part, body, status = 200) {
  await page.waitForFunction(part => window.qa.requests.some(r => !r.done && r.url.startsWith(part)), part);
  await page.evaluate(([part, body, status]) => { const r = window.qa.requests.find(r => !r.done && r.url.startsWith(part)); r.done = true; r.resolve(Response.json(body, { status })); }, [part, body, status]);
}
async function open(page, query, { lang = 'ko', width = 390, role = 'owner', payables = { month: '2026-12', totalOutstanding: 100, payables: [], parties, verification }, status = 200, ledgerStatus = 200, month = '2026-12' } = {}) {
  await page.setViewportSize({ width, height: 800 });
  await page.reload();
  await page.clock.setFixedTime(new Date('2026-12-30T05:00:00Z'));
  await page.evaluate(([lang, query, role]) => {
    window.qa.lang = lang; window.qa.pathname = '/admin/ledger/entries'; window.qa.query = query; window.qa.replaced = [];
    const { replace } = window.qa.router; window.qa.router.replace = path => { window.qa.replaced.push(path); replace(path); };
    localStorage.setItem('baba_user', JSON.stringify({ id: 1, role })); window.fetch = window.qa.fetch; window.mount();
  }, [lang, query, role]);
  await reply(page, `/api/admin/ledger?month=${month}`, ledgerStatus !== 200 ? { ok: false, code: 'FORBIDDEN' } : { month, fundsView: { month, mode: 'provisional', asOf: `${month}-01`, businessDateExclusive: null },
    summary: { receivedIncome: 0, otherIncome: 0, actualCashOutflow: 0, displayedExpense: 0, cardGrossSales: 0, monthlySettledGross: 0, cardSettlementDifference: 0 }, accounts: [], categories: [], partners: [], entries: [] }, ledgerStatus);
  await reply(page, '/api/admin/ledger/month-close', { month, state: 'open' }, ledgerStatus);
  await reply(page, '/api/admin/ledger/investments', { month, configured: false });
  await reply(page, '/api/admin/ledger/payables?', payables, status);
}
const dialog = page => page.getByRole('dialog');
const expanded = page => page.locator('.payableSummary button[aria-expanded]').first().getAttribute('aria-expanded');
const requests = (page, method) => page.evaluate(method => window.qa.requests.filter(r => (r.init?.method ?? 'GET') === method).map(r => r.url), method);
const replaced = page => page.evaluate(() => window.qa.replaced);

test('an unconfirmed supplier opens in its existing sheet alone, once, without sending anything', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/admin/ledger/entries/page.tsx', stubs, { css });
  const { page } = fixture, shots = process.env.KEEPING_EXPIRY_SCREENSHOTS;
  try {
    if (shots) mkdirSync(shots, { recursive: true });
    for (const lang of ['ko', 'vi']) for (const width of [320, 390]) {
      const ko = lang === 'ko';
      await open(page, 'payableParty=3', { lang, width });
      await dialog(page).waitFor();
      await reply(page, '/api/admin/ledger/prepayments', { prepayments: [] });
      if (shots) await page.screenshot({ path: `${shots}/ledger-supplier-${lang}-${width}.png` });
      const text = await dialog(page).innerText();
      assert.ok(text.includes('Wow Spirit') && !text.includes('Chợ') && text.includes('3.183.000') && text.includes('Gin 1') && text.includes('Gin 2'), text);
      assert.match(text, ko ? /24시간이 지나지 않은 건도 포함/ : /chưa đủ 24 giờ/);
      assert.equal(await expanded(page), 'true');
      assert.deepEqual(await replaced(page), ['/admin/ledger/entries'], 'the address no longer opens it');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      const all = await dialog(page).getByRole('button', { name: ko ? '전체 보기' : 'Xem tất cả', exact: true }).boundingBox();
      assert.ok(all.x >= 0 && all.x + all.width <= width - 12, `inside the sheet ${JSON.stringify(all)}`);
      assert.ok(await dialog(page).getByRole('note').filter({ hasText: '24' }).evaluate(n => [n, ...n.children].every(e => e.scrollWidth <= e.clientWidth || getComputedStyle(e).display === 'inline')), 'the note is whole');
      await dialog(page).getByRole('button', { name: ko ? '전체 보기' : 'Xem tất cả', exact: true }).click();
      assert.ok((await dialog(page).innerText()).includes('Chợ'));
      await page.keyboard.press('Escape');
      await dialog(page).waitFor({ state: 'detached' });
      assert.deepEqual(await requests(page, 'POST'), []);
      // The ordinary way still shows every supplier.
      await page.locator('#payable-parties-list button').last().click();
      await dialog(page).waitFor();
      assert.ok((await dialog(page).innerText()).includes('Chợ'));
      assert.equal((await requests(page, 'GET')).filter(url => url.startsWith('/api/admin/ledger/payables')).length, 1);
    }
  } finally { await fixture.close(); }
});

test('a supplier with an ordinary balance only, a paid, unknown or invalid one, a failed read and no permission open nothing', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/admin/ledger/entries/page.tsx', stubs, { css });
  const { page } = fixture;
  const settled = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  try {
    // 5 still has an ordinary balance, 11 only a purchase that was paid meanwhile; the other suppliers have open ones.
    const settledItem = { ...purchase(4, 11, 'Settled supplier', '2026-12-20', 500), paidAmount: 500, remainingAmount: 0, appPaymentStatus: 'confirmed' };
    const payables = { month: '2026-12', totalOutstanding: 100, payables: [], parties, verification: { ...verification, items: [...verification.items, settledItem] } };
    for (const lang of ['ko', 'vi']) for (const [id, name] of [[5, 'Fixture supplier'], [6, 'Paid supplier'], [11, 'Settled supplier'], [77, lang === 'ko' ? '해당 거래처' : 'Nhà cung cấp này']]) {
      await open(page, `month=2026-12&payableParty=${id}`, { lang, payables });
      await page.getByRole('status').filter({ hasText: lang === 'ko' ? `${name}: 결제 미확인 대상이 없습니다. 이미 처리되었을 수 있습니다.`
        : `${name}: không có khoản chưa xác nhận thanh toán cần kiểm tra (có thể đã được xử lý).` }).waitFor();
      await settled();
      assert.equal(await dialog(page).count(), 0, `${name}: neither its ordinary sheet nor another supplier's`); assert.equal(await expanded(page), 'true');
      assert.deepEqual(await replaced(page), ['/admin/ledger/entries?month=2026-12']);
      assert.ok(!(await requests(page, 'GET')).some(url => /payables\/\d|historyPartyId/.test(url)), 'no detail of the ordinary balance is read');
    }
    // Another month (or Back) while the supplier is open: its sheet does not stay over the other month.
    await open(page, 'payableParty=3');
    await dialog(page).waitFor();
    await page.evaluate(() => { window.qa.query = 'month=2026-11'; window.qa.setQuery(window.qa.query); });
    await page.waitForFunction(() => window.qa.requests.some(r => r.url.includes('/payables?month=2026-11')));
    await dialog(page).waitFor({ state: 'detached' });
    for (const query of ['payableParty=abc', 'payableParty=-3', 'payableParty=', 'month=2026-12']) {
      await open(page, query); await page.locator('.payableSummary').waitFor(); await settled();
      assert.deepEqual([await dialog(page).count(), await expanded(page), await replaced(page)], [0, 'false', []], query);
    }
    // Not read: said so, and the address still asks for the supplier at the next load of the page.
    await open(page, 'payableParty=3', { payables: { ok: false }, status: 500 });
    await page.getByRole('alert').filter({ hasText: '미납금을 불러오지 못했습니다' }).waitFor(); await settled();
    assert.deepEqual([await dialog(page).count(), await expanded(page), await replaced(page)], [0, 'true', []]);
    await open(page, 'payableParty=3', { payables: { ok: false, code: 'FORBIDDEN' }, status: 403, ledgerStatus: 403, role: 'staff' });
    await page.getByRole('alert').filter({ hasText: '장부를 불러오지 못했습니다' }).waitFor(); await settled();
    assert.equal(await dialog(page).count(), 0);
    // The user changed after the read: their data is not opened.
    await open(page, 'payableParty=3', { role: 'staff' }); await settled();
    assert.deepEqual([await dialog(page).count(), await replaced(page)], [0, []]);
  } finally { await fixture.close(); }
});
