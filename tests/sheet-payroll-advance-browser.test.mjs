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
