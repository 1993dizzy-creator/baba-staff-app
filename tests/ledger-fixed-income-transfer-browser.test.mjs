// F-11: the real entries page. Fixed income and transfer from input to the confirmed voucher; answers come from the test.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';

const css = readFileSync('app/(protected)/admin/ledger/entries/entries.module.css', 'utf8');
const cssModule = 'module.exports=new Proxy({}, {get:(_,key)=>key==="__esModule"?false:key});';
const stubs = {
  ...Object.fromEntries(['./MonthCloseSheet', './PartnerSelect', './ManualDisplayEditor', './CancelledManualTransactions', './ManualDisplayHistory', './RevenueReclassification',
    './PaymentVerificationSection', '@/components/ledger/InventoryProjectionResolution', '@/components/ledger/InventoryPurchaseCaseSummary', '@/components/ledger/InventoryPurchaseCaseDetails',
    '@/components/ledger/PurchaseSettlementDetails', '@/components/ledger/ReserveEntryHistoryList', '@/components/ledger/PayablePaymentRecovery', '@/components/inventory/InventoryLoadingCard'].map(name => [name, 'module.exports=()=>null;'])),
  './entries.module.css': cssModule, './KeepingUi.module.css': cssModule, './SettlementPeriodSummary.module.css': cssModule, './card-settlements.module.css': cssModule,
  '@/components/bar/keeping/KeepingUi': 'module.exports=require("../components/bar/keeping/KeepingUi");',
  '@/components/Container': 'module.exports=({children})=>children;', '@/components/ledger/InventoryWorkBanner': 'exports.InventoryWorkBanner=()=>null;',
};
const shots = '.local/f11-20261231/shots';
const api = '/api/admin/ledger', month = '2026-12';
const key = id => `sheet-entry:fixture-ledger-file-2026:20261201:2026-12-30:${id}`;
const status = sourceKey => `${api}/manual-status?${new URLSearchParams({ sourceKey })}`;
const account = (id, type, display_name, extra = {}) => ({ id, code: type === 'cash' ? 'store_cash' : `a${id}`, type, display_name, is_active: true, is_business_fund: true, balance: 0, ...extra });
const ledger = { month, fundsView: { month, mode: 'live', asOf: '2026-12-31', businessDateExclusive: null },
  summary: { receivedIncome: 0, otherIncome: 0, actualCashOutflow: 0, displayedExpense: 0, cardGrossSales: 0, monthlySettledGross: 0, cardSettlementDifference: 0 },
  accounts: [account(1, 'cash', 'CASH'), account(3, 'personal_custody', 'CHO'), account(4, 'card_clearing', 'CLEARING', { is_business_fund: false }), account(6, 'bank', 'CLOSED', { is_active: false })],
  categories: [{ id: 20, name: '영업수입', kind: 'income' }, { id: 30, name: '예금이자', kind: 'income' }, { id: 5, name: 'POS 매출', kind: 'income' }], partners: [], entries: [] };
const voucher = (body, id, patch = {}) => ({ ok: true, closedMonths: [], hasCorrection: false, audit: { id: 900, reason: body.reason || body.memo, actor_user_id: 2, created_at: '2026-12-31T01:00:00+00:00' },
  transaction: { id, type: body.type, source_key: body.sourceKey, occurred_at: body.occurredAt, business_date: '2026-12-30', recognition_month: body.recognitionMonth, category_id: body.categoryId, party_id: null, amount: body.amount,
    status: 'confirmed', memo: body.memo, correction_of_id: null, economic_effect_sign: 1,
    movements: [[body.fromAccountId, -body.amount], [body.toAccountId, body.amount]].filter(([id]) => id !== null).map(([fund_account_id, amount], index) => ({ id: index + 1, fund_account_id, amount })), ...patch } });

test('fixed income and transfer: review, one write, lost answer, refusals, KO/VI', { skip: !process.env.PLAYWRIGHT_MODULE_PATH }, async () => {
  const fixture = await maintenanceFixture('app/(protected)/admin/ledger/entries/page.tsx', stubs, { css }), { page } = fixture;
  const pending = (url, method) => page.waitForFunction(({ url, method }) => window.qa.requests.some(r => r.url === url && !r.done && (r.init?.method ?? 'GET') === method), { url, method });
  const answer = async (url, json, code = 200, method = 'GET') => { await pending(url, method);
    return page.evaluate(({ url, json, code, method }) => { const r = window.qa.requests.find(r => r.url === url && !r.done && (r.init?.method ?? 'GET') === method); r.done = true; r.resolve(Response.json(json, { status: code })); return r.init?.body ? JSON.parse(r.init.body) : null; }, { url, json, code, method }); };
  const posts = () => page.evaluate(() => window.qa.requests.filter(r => r.init?.method === 'POST').length);
  const settle = () => page.evaluate(() => new Promise(resolve => setTimeout(resolve, 60)));
  const signIn = id => page.evaluate(id => localStorage.setItem('baba_user', JSON.stringify({ id, role: 'owner' })), id);
  const shot = async name => { if (existsSync(shots)) await page.screenshot({ path: `${shots}/${name}.png` }); };
  const open = async (vi, keep = false) => {
    await page.setViewportSize({ width: vi ? 390 : 320, height: 1100 }); await page.reload(); await page.clock.setFixedTime(new Date('2026-12-31T05:00:00Z'));
    await page.evaluate(({ lang, month, keep }) => { window.qa.lang = lang; window.qa.pathname = '/admin/ledger/entries'; window.qa.query = 'month=' + month; window.qa.router.push = window.qa.router.replace;
      if (!keep) { localStorage.clear(); sessionStorage.clear(); } localStorage.setItem('baba_user', JSON.stringify({ id: 2, role: 'owner' })); window.fetch = window.qa.fetch; window.mount(); }, { lang: vi ? 'vi' : 'ko', month, keep });
    await answer(`${api}?month=${month}&scope=entries`, ledger); await answer(`${api}/month-close?month=${month}&mode=status`, { month, state: 'open' }); await answer(`${api}/investments?month=${month}&mode=summary`, { month, configured: false });
    await page.getByRole('button', { name: vi ? /Thêm/ : /추가/ }).first().click();
    const dialog = page.getByRole('dialog'), field = name => dialog.locator(`[data-manual-field=${name}]`);
    return { dialog, field, save: dialog.locator('button[form=manual-ledger-entry]'), look: dialog.getByRole('button', { name: vi ? 'Tra cứu kết quả ghi sổ' : '기표 결과 조회' }) };
  };
  const fill = async (form, vi, type, id) => {
    await form.dialog.getByText(type === 'income' ? `💰 ${vi ? 'Thu' : '수입'}` : `🔄 ${vi ? 'Chuyển tiền' : '이체'}`, { exact: true }).click();
    if (type === 'income') {
      assert.equal(await form.field('source-key').count(), 0, 'no fixed key before the kind of income is chosen');
      await form.field('income-mode').locator('button').nth(1).click(); await form.field('income-category').selectOption('20'); await form.field('income-account').selectOption('1');
    } else { await form.field('transfer-from-account').selectOption('1'); await form.field('transfer-to-account').selectOption('3'); }
    await form.field('amount').fill(type === 'income' ? '198000' : '50000000'); await form.field('date').fill('2026-12-30'); await form.field('memo').fill('sheet row'); await form.field('source-key').fill(key(id));
  };
  const refused = async (form, text) => { await form.save.click(); await form.dialog.getByRole('alert').getByText(text).waitFor(); assert.equal(await form.dialog.locator('[data-manual-review]').count(), 0); };
  try {
    for (const vi of [false, true]) for (const type of ['income', 'transfer']) {
      const lang = vi ? 'vi' : 'ko', id = `${type}-cash-${lang}`, sourceKey = key(id);
      let form = await open(vi); await fill(form, vi, type, id);
      // Wrong facts stop before the review.
      if (type === 'income') {
        assert.deepEqual(await form.field('income-category').locator('option').evaluateAll(nodes => nodes.map(n => n.value)), ['', '20', '30'], 'POS sales are not offered');
        await form.field('income-category').selectOption('30'); await refused(form, vi ? /chỉ dùng cho danh mục/ : /영업수입 분류만/); await form.field('income-category').selectOption('20');
      } else {
        assert.equal(await form.field('transfer-to-account').locator('option[value="6"]').count(), 0, 'an inactive account is not offered');
        await form.field('transfer-to-account').selectOption('1'); await refused(form, vi ? /hai tài khoản khác nhau/ : /서로 다른 두 계좌/);
        await form.field('transfer-to-account').selectOption('4'); await refused(form, vi ? /tài khoản tiền thật/ : /실자금 계좌만/); await form.field('transfer-to-account').selectOption('3');
      }
      const wrongDay = vi ? /Mã nguồn không khớp/ : /고정 키 형식/;
      await form.field('date').fill('2026-12-29'); await refused(form, wrongDay); await form.field('date').fill('2026-12-30');
      await form.field('time').fill('02:59:59'); await refused(form, wrongDay); await form.field('time').fill('');
      // The first press reviews, the second sends; more presses send nothing more.
      await form.save.click(); const review = await form.dialog.locator('[data-manual-review]').innerText();
      for (const text of [sourceKey, '2026-12-30T12:00:00+07:00', type === 'income' ? '2026-12-01' : 'CHO #3', 'CASH #1']) assert.ok(review.includes(text), text);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no sideways scroll'); await form.dialog.locator('[data-manual-review]').scrollIntoViewIfNeeded(); await shot(`${type}-review-${lang}`);
      assert.equal(await posts(), 0); await form.save.dblclick({ force: true }); await page.evaluate(() => document.getElementById('manual-ledger-entry').requestSubmit());
      await answer(status(sourceKey), { ok: true, transaction: null }); await pending(api, 'POST'); await settle(); assert.equal(await posts(), 1);
      const lost = vi, body = await answer(api, lost ? { ok: false, code: 'LEDGER_CREATE_FAILED' } : { ok: true, result: { status: 'created', transactionId: 7001 } }, lost ? 500 : 201, 'POST');
      assert.deepEqual(body, { type, amount: type === 'income' ? 198000 : 50000000, occurredAt: '2026-12-30T12:00:00+07:00', recognitionMonth: type === 'income' ? '2026-12-01' : null, categoryId: type === 'income' ? 20 : null,
        partyId: null, businessPartnerId: null, fromAccountId: type === 'income' ? null : 1, toAccountId: type === 'income' ? 1 : 3, memo: 'sheet row', reason: '', sourceKey });
      if (lost) {
        // The held request survives a reload, cannot be sent again, and only a full match completes it.
        await form.dialog.getByRole('alert').waitFor(); assert.equal(await form.save.isEnabled(), false);
        form = await open(vi, true); await form.dialog.getByText(/Yêu cầu đang được giữ/).waitFor(); assert.equal(await form.save.isEnabled(), false); await page.evaluate(() => document.getElementById('manual-ledger-entry').requestSubmit()); await settle(); assert.equal(await posts(), 0);
        const unknown = form.dialog.getByText(/Chưa xác nhận được kết quả/), failed = form.dialog.getByText(/Không thể tra cứu/);
        for (const wrong of [{ ok: true, transaction: null }, voucher(body, 7001, { amount: 1 }), voucher(body, 7001, { status: 'cancelled' }), voucher(body, 7001, { movements: [{ id: 1, fund_account_id: 1, amount: 1 }] }), { ...voucher(body, 7001), hasCorrection: true }]) {
          await form.look.click(); await answer(status(sourceKey), wrong); await unknown.waitFor(); assert.equal(await form.save.isEnabled(), false); }
        await shot(`${type}-pending-${lang}`);
        // Someone else signs in while the lookup runs: this voucher is not completed for them.
        await form.look.click(); await pending(status(sourceKey), 'GET'); await signIn(1); await answer(status(sourceKey), voucher(body, 7001)); await failed.waitFor(); await signIn(2);
        // Permission or server failure keeps the request.
        await form.look.click(); await answer(status(sourceKey), { ok: false, code: 'FORBIDDEN' }, 403); await failed.waitFor(); assert.equal(await form.save.isEnabled(), false);
        await form.look.click();
      }
      await answer(status(sourceKey), voucher(body, 7001)); await answer(`${api}?month=${month}&scope=entries`, ledger); await answer(`${api}/month-close?month=${month}&mode=status`, { month, state: 'open' }); await page.getByRole('dialog').waitFor({ state: 'detached' }); await page.getByText(/#7001/).first().waitFor();
      assert.equal(await posts(), lost ? 0 : 1); assert.deepEqual(await page.evaluate(() => [...Object.keys(localStorage), ...Object.keys(sessionStorage)].filter(name => name.startsWith('ledger-verification'))), []);
    }
    // A voucher already under the key is shown, never written over.
    const used = await open(false); await fill(used, false, 'income', 'income-used'); await used.save.click(); await used.dialog.locator('[data-manual-review]').waitFor(); await used.save.click();
    await answer(status(key('income-used')), voucher({ type: 'expense', sourceKey: key('income-used'), occurredAt: '2026-12-30T12:00:00+07:00', recognitionMonth: '2026-12-01', categoryId: 67, amount: 5, fromAccountId: 1, toAccountId: null, memo: 'x', reason: '' }, 6000));
    await used.dialog.locator('[data-manual-status]').getByText(/#6000/).waitFor(); await settle(); assert.equal(await posts(), 0); assert.equal(await used.save.isEnabled(), false);
    // Card deposits have no fixed key here, and unkeyed income is sent as before.
    const plain = await open(false); await plain.dialog.getByText('💰 수입', { exact: true }).click(); await plain.field('income-mode').locator('button').nth(0).click(); assert.equal(await plain.field('source-key').count(), 0);
    await plain.field('income-mode').locator('button').nth(1).click(); await plain.field('income-category').selectOption('30'); await plain.field('income-account').selectOption('1'); await plain.field('amount').fill('10'); await plain.save.click();
    const ordinary = await answer(api, { ok: false, code: 'MONTH_CLOSED' }, 409, 'POST'); assert.equal('sourceKey' in ordinary, false); assert.equal(ordinary.categoryId, 30);
  } finally { await fixture.close(); }
});
