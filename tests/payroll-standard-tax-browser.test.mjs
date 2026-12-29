// BABA-NOTIFICATION-11-B3-A: the real employee create page and the real TNCN card against a fake transport that keeps
// the server's rules. No server, no database. Needs PLAYWRIGHT_MODULE_PATH; BABA_11B3A_SHOTS=<folder> keeps screenshots.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { attendanceStubs, maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { adminUsersText } from '../lib/text/admin-users.ts';
import { standardTaxErrorMessage, standardTaxSameMessage } from '../lib/payroll/standard-tax.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const shots = process.env.BABA_11B3A_SHOTS;
const TAX = '/api/admin/payroll/tax-settings';
const css = 'body{margin:0;font-family:Arial,sans-serif}*{box-sizing:border-box}';
const stubs = {
  '@/components/Container': 'module.exports=({children})=>require("react").createElement("main",{style:{padding:12,maxWidth:720,margin:"0 auto"}},children);',
  '@/components/SubNav': attendanceStubs['@/components/SubNav'], '@/lib/supabase/auth': attendanceStubs['@/lib/supabase/auth'],
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.fetch(...args);',
};
const label = {
  ko: { resident: '베트남 세무상 거주자임을 확인했습니다', term: '근로계약 기간이 3개월 이상임을 확인했습니다', bears: 'TNCN은 직원 부담임을 확인했습니다', insurance: '보험 상태', dependents: '등록된 부양가족 수', name: '회계/TNCN 명의' },
  vi: { resident: 'Đã xác nhận là cá nhân cư trú thuế tại Việt Nam', term: 'Đã xác nhận hợp đồng lao động từ 3 tháng trở lên', bears: 'Đã xác nhận nhân viên tự chịu thuế TNCN', insurance: 'Tình trạng bảo hiểm', dependents: 'Số người phụ thuộc đã đăng ký', name: 'Tên kế toán/TNCN' },
};

/** Fake server: one employee, first contract, append-only tax versions; script drops or refuses single writes. */
async function start(page, { lang = 'ko', width = 390, script = {}, tax = [], stored = null, props } = {}) {
  await page.setViewportSize({ width, height: 844 });
  await page.reload();
  await page.evaluate(({ lang, script, tax, stored, TAX, props }) => {
    sessionStorage.clear(); if (stored) sessionStorage.setItem('baba:admin-users:create-setup', JSON.stringify(stored));
    window.qa.lang = lang; window.qa.pathname = '/admin/users/create'; window.qa.router.push = (to) => { window.srv.pushed = to; };
    const srv = window.srv = { log: [], users: [], contracts: [], tax, script, finished: null };
    const json = (body, status = 200) => Response.json(body, { status });
    if (props) srv.contracts.push({ effectiveFrom: '2026-12-20' });
    window.fetch = async (url, init) => {
      const method = init?.method ?? 'GET', body = init?.body ? JSON.parse(init.body) : null;
      srv.log.push(`${method} ${url.split('?')[0]}`); srv.last = body;
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (url === '/api/admin/users/create') { srv.users.push(body); return json({ ok: true, user: { id: 77 } }); }
      if (url.startsWith('/api/admin/payroll/contracts')) {
        if (method === 'GET') return json({ ok: true, history: srv.contracts, user: { id: 77 } });
        if (srv.script.contract === 'fail') return json({ ok: false, code: 'PAYROLL_CONTRACT_CREATE_FAILED' }, 500);
        srv.contracts.push({ id: 1, ...body }); return json({ ok: true, contract: body }, 201);
      }
      if (url.startsWith(TAX) && method === 'GET') return json({ ok: true, history: srv.tax, current: srv.tax[0] ?? null, employee: { id: 77 } });
      if (url === TAX) {
        const mode = srv.script.tax; if (mode !== 'down') delete srv.script.tax;
        if (mode === 'down') throw new TypeError('network');
        if (mode === 'paid') return json({ ok: false, code: 'PAYROLL_TAX_SETTING_LOCKED_FOR_PAID_EMPLOYEE' }, 409);
        if (mode === 'forbidden') return json({ ok: false, code: 'FORBIDDEN' }, 403);
        if (mode === 'unavailable') return json({ ok: false, code: 'STANDARD_TAX_UNAVAILABLE' }, 503);
        if (srv.tax.length) return json({ ok: false, code: 'STANDARD_TAX_PROFILE_EXISTS' }, 409);
        const s = body.standard;
        srv.tax.push({ id: 1, revision: 1, userId: 77, effectiveMonth: '2026-12-01', taxMode: 'resident_progressive', dependentCount: s.dependentCount, burdenMode: 'employee_deducted', accountingName: s.accountingName, insuranceDeductionMode: 'payroll',
          note: `표준 자격 확인 등록: 세무 거주자 · 근로계약 3개월 이상 · 세금 직원 부담 · 보험 ${s.insurance === 'enrolled' ? '가입' : '미가입'}(적용월 기준) · 부양가족 ${s.dependentCount}명` });
        // somebody saves a manual version before the page can look
        if (mode === 'superseded') srv.tax.unshift({ ...srv.tax[0], id: 2, revision: 2, dependentCount: 2, note: 'manual' });
        if (mode === 'lost' || mode === 'superseded') throw new TypeError('network');
        return json({ ok: true, created: true, setting: srv.tax[0] }, 201);
      }
      throw new Error('unexpected ' + url);
    };
    if (props) {
      const slot = document.createElement('div'); slot.id = 'footer'; document.body.append(slot);
      window.mount({ ...props, vi: lang === 'vi', formRequest: { enable: null }, actionsTarget: slot, onFormFinish: (r) => { srv.finished = r; }, onDirtyChange: (d) => { srv.dirty = d; } });
    } else window.mount();
  }, { lang, script, tax, stored, TAX, props });
}
const srv = (page) => page.evaluate(() => ({ ...window.srv, stored: JSON.parse(sessionStorage.getItem('baba:admin-users:create-setup')) }));
const count = (log, entry) => log.filter((item) => item === entry).length;
async function fillEmployee(page, t) {
  await page.getByLabel(t.name, { exact: true }).fill('Kiểm Thử');
  await page.getByLabel(t.hireDate, { exact: true }).fill('2026-12-20');
  await page.getByLabel(t.createAmountMonthly, { exact: true }).fill('8000000');
  await page.getByLabel(t.username, { exact: true }).fill('fixture');
  await page.getByLabel(t.password, { exact: true }).fill('local-only');
}
async function confirmTax(page, l, { insurance = 'not_enrolled' } = {}) {
  for (const key of ['resident', 'term', 'bears']) await page.getByLabel(l[key]).check();
  await page.getByLabel(l.insurance).selectOption(insurance);
  await page.getByLabel(l.dependents).fill('0');
  await page.getByLabel(l.name).fill('Nguyễn Văn Kiểm Thử');
}
const noOverflow = async (page, where) => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${where} overflows`);
const shot = async (page, name) => { if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }); } };
const createPage = () => maintenanceFixture('app/(protected)/admin/users/create/page.tsx', stubs, { css });
const card = () => maintenanceFixture('components/payroll/EmployeeTaxSettings.tsx', stubs, { css });
const ko = adminUsersText.ko;

test('create page: every item must be confirmed; then the profile is saved after the contract (KO/VI × 320/390/1280)', options, async () => {
  const f = await createPage();
  try {
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const t = adminUsersText[lang], l = label[lang], page = f.page;
      await start(page, { lang, width });
      await fillEmployee(page, t);
      assert.equal(await page.getByRole('radio', { name: t.createTaxLater }).getAttribute('aria-checked'), 'true', 'nothing is confirmed by default');
      await page.getByRole('radio', { name: t.createTaxConfirm }).click();
      for (const key of ['resident', 'term', 'bears']) assert.equal(await page.getByLabel(l[key]).isChecked(), false);
      assert.deepEqual([await page.getByLabel(l.insurance).inputValue(), await page.getByLabel(l.dependents).inputValue(), await page.getByLabel(l.name).inputValue()], ['', '', '']);
      await page.getByRole('button', { name: t.create, exact: true }).click();
      assert.equal(await page.getByRole('alert').innerText(), standardTaxErrorMessage(lang, 'STANDARD_TAX_NOT_CONFIRMED'));
      assert.deepEqual((await srv(page)).log, [], 'no employee is created while the confirmation is incomplete');
      await confirmTax(page, l);
      await noOverflow(page, `form ${lang} ${width}`); await shot(page, `create-form-${lang}-${width}`);
      await page.getByRole('button', { name: t.create, exact: true }).click();
      await page.getByText(t.createdComplete.replace('{name}', 'Kiểm Thử')).waitFor();
      const s = await srv(page);
      assert.deepEqual(s.log, ['POST /api/admin/users/create', 'GET /api/admin/payroll/contracts', 'POST /api/admin/payroll/contracts', `GET ${TAX}`, `POST ${TAX}`]);
      assert.deepEqual(s.last, { userId: 77, standard: { residentConfirmed: true, contractTermConfirmed: true, employeeBearsConfirmed: true, insurance: 'not_enrolled', dependentCount: 0, accountingName: 'Nguyễn Văn Kiểm Thử' } });
      assert.equal('tax_draft' in s.users[0], false);
      await noOverflow(page, `done ${lang} ${width}`); await shot(page, `create-done-${lang}-${width}`);
    }
  } finally { await f.close(); }
});

test('create page: "later" registers the employee, sends no tax request and shows the unset state as unset', options, async () => {
  const f = await createPage();
  try {
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const t = adminUsersText[lang];
      await start(f.page, { lang, width });
      await fillEmployee(f.page, t);
      await f.page.getByRole('button', { name: t.create, exact: true }).click();
      await f.page.getByText(t.createTaxUnset).waitFor();
      assert.ok(await f.page.getByText(t.createTaxUnsetHelp).isVisible());
      await f.page.getByText(t.createdComplete.replace('{name}', 'Kiểm Thử')).waitFor();
      assert.deepEqual((await srv(f.page)).log, ['POST /api/admin/users/create', 'GET /api/admin/payroll/contracts', 'POST /api/admin/payroll/contracts'], 'same calls as before this change');
      await noOverflow(f.page, `${lang} ${width}`); await shot(f.page, `create-unset-${lang}-${width}`);
    }
  } finally { await f.close(); }
});

test('create page: failures keep the employee, never look complete, and a retry repeats only the tax step', options, async () => {
  const f = await createPage(), page = f.page;
  const submit = async (script) => {
    await start(page, { script }); await fillEmployee(page, ko);
    await page.getByRole('radio', { name: ko.createTaxConfirm }).click(); await confirmTax(page, label.ko);
    await page.getByRole('button', { name: ko.create, exact: true }).click();
  };
  const retry = page.getByRole('button', { name: ko.createSetupRetry });
  const alert = page.getByRole('alert');
  const complete = page.getByText(ko.createdComplete.replace('{name}', 'Kiểm Thử'));
  try {
    // saved, answer lost: the read after it finds the profile
    await submit({ tax: 'lost' }); await complete.waitFor();
    await page.getByText(standardTaxSameMessage('ko')).waitFor();
    assert.deepEqual([count((await srv(page)).log, `POST ${TAX}`), (await srv(page)).tax.length], [1, 1]);
    // no connection: unknown → not complete, kept for a retry, no second employee or contract
    await submit({ tax: 'down' }); await alert.waitFor();
    assert.equal(await alert.innerText(), standardTaxErrorMessage('ko', null));
    assert.equal(await complete.count(), 0); await shot(page, 'create-tax-unconfirmed-ko-390');
    let s = await srv(page);
    assert.deepEqual([s.stored.userId, s.stored.status.contract, s.stored.status.tax, s.tax.length], ['77', 'done', 'failed', 0]);
    // the page is opened again and continues from the stored state
    await start(page, { stored: s.stored }); await retry.click(); await complete.waitFor();
    s = await srv(page);
    assert.deepEqual([s.log, s.tax.length], [[`GET ${TAX}`, `POST ${TAX}`], 1]);
    // the server refuses
    await submit({ tax: 'paid' }); await alert.waitFor();
    assert.equal(await alert.innerText(), standardTaxErrorMessage('ko', 'PAYROLL_TAX_SETTING_LOCKED_FOR_PAID_EMPLOYEE'));
    await submit({ tax: 'forbidden' }); await alert.waitFor();
    assert.equal(await alert.innerText(), standardTaxErrorMessage('ko', 'STANDARD_TAX_REFUSED'));
    // the first profile is there, but a manual version followed: not complete, also not on a retry
    await submit({ tax: 'superseded' }); await alert.waitFor();
    assert.equal(await alert.innerText(), standardTaxErrorMessage('ko', 'STANDARD_TAX_CHANGED'));
    await retry.click(); await alert.waitFor();
    assert.deepEqual([await alert.innerText(), await complete.count(), (await srv(page)).tax.length, count((await srv(page)).log, `POST ${TAX}`)], [standardTaxErrorMessage('ko', 'STANDARD_TAX_CHANGED'), 0, 2, 1]);
    // the DB does not have the function yet: employee and contract are registered, TNCN stays unset and says so
    await submit({ tax: 'unavailable' }); await alert.waitFor();
    assert.equal(await alert.innerText(), standardTaxErrorMessage('ko', 'STANDARD_TAX_UNAVAILABLE'));
    s = await srv(page);
    assert.deepEqual([s.stored.status.contract, s.stored.status.tax, s.tax.length, await complete.count()], ['done', 'failed', 0, 0]);
    // the contract failed: no tax request at all
    await submit({ contract: 'fail' }); await page.getByText(standardTaxErrorMessage('ko', 'STANDARD_TAX_CONTRACT_REQUIRED')).waitFor();
    assert.deepEqual((await srv(page)).log.filter((item) => item.includes(TAX)), []);
  } finally { await f.close(); }
});

test('create page: another profile saved meanwhile is a conflict without a write; a setup stored by the previous version still opens', options, async () => {
  const f = await createPage(), page = f.page;
  const stored = { userId: '77', name: 'A', mode: 'payroll', contract: null, meal: null, bonus: null, status: {}, errors: {}, proration: null };
  const request = { residentConfirmed: true, contractTermConfirmed: true, employeeBearsConfirmed: true, insurance: 'not_enrolled', dependentCount: 0, accountingName: 'A' };
  try {
    await start(page, { tax: [{ id: 9, revision: 1, effectiveMonth: '2027-06-01', taxMode: 'not_applicable', dependentCount: 0 }],
      stored: { ...stored, tax: { request, effectiveMonth: '2026-12' }, status: { contract: 'done', tax: 'failed' } } });
    await page.getByRole('button', { name: ko.createSetupRetry }).click();
    await page.getByText(standardTaxErrorMessage('ko', 'STANDARD_TAX_PROFILE_EXISTS')).waitFor();
    assert.deepEqual((await srv(page)).log, [`GET ${TAX}`]);
    await start(page, { stored });
    await page.getByText(ko.createTaxUnset).waitFor();
    assert.equal(await page.getByRole('button', { name: ko.createSetupRetry }).count(), 0);
    assert.deepEqual((await srv(page)).log, []);
  } finally { await f.close(); }
});

test('detail TNCN card: only an employee without any profile gets the standard confirmation; a lost answer is read back', options, async () => {
  const f = await card(), page = f.page, props = { userId: 77, employeeName: 'giang' };
  try {
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const l = label[lang], on = lang === 'vi' ? 'Xác nhận tiêu chuẩn' : '표준 자격 확인', save = page.getByRole('button', { name: lang === 'vi' ? 'Lưu' : '저장', exact: true });
      await start(page, { lang, width, props, script: { tax: 'lost' } });
      await page.getByRole('radio', { name: on }).click();
      assert.equal(await save.isDisabled(), true);
      await confirmTax(page, l, { insurance: 'enrolled' });
      assert.equal((await srv(page)).dirty, true);
      await noOverflow(page, `card ${lang} ${width}`); await shot(page, `detail-standard-${lang}-${width}`);
      await save.dblclick();
      // the same setting is stored: said as such, the window stays open and shows it
      await page.getByText(standardTaxSameMessage(lang)).waitFor();
      await noOverflow(page, `card same ${lang} ${width}`); await shot(page, `detail-same-${lang}-${width}`);
      const s = await srv(page);
      assert.equal(s.finished, null);
      await page.getByRole('button', { name: lang === 'vi' ? 'Hủy' : '취소', exact: true }).click();
      await page.waitForFunction(() => window.srv.finished === 'saved');
      assert.deepEqual([count(s.log, `POST ${TAX}`), s.tax.length, s.dirty], [1, 1, false]);
    }
    // not saved: an error, never "saved"
    await start(page, { props, script: { tax: 'down' } });
    await page.getByRole('radio', { name: '표준 자격 확인' }).click(); await confirmTax(page, label.ko);
    await page.getByRole('button', { name: '저장', exact: true }).click();
    assert.equal(await page.getByRole('alert').innerText(), standardTaxErrorMessage('ko', null));
    assert.equal((await srv(page)).finished, null);
    // refused, or followed by a manual version: never "saved"
    for (const [tax, code] of [['forbidden', 'STANDARD_TAX_REFUSED'], ['paid', 'PAYROLL_TAX_SETTING_LOCKED_FOR_PAID_EMPLOYEE'], ['superseded', 'STANDARD_TAX_CHANGED']]) {
      await start(page, { props, script: { tax } });
      await page.getByRole('radio', { name: '표준 자격 확인' }).click(); await confirmTax(page, label.ko);
      await page.getByRole('button', { name: '저장', exact: true }).click();
      await page.getByText(standardTaxErrorMessage('ko', code)).waitFor();
      assert.equal((await srv(page)).finished, null);
    }
    // the server confirms this request: the window closes
    await start(page, { props });
    await page.getByRole('radio', { name: '표준 자격 확인' }).click(); await confirmTax(page, label.ko);
    await page.getByRole('button', { name: '저장', exact: true }).click();
    await page.waitForFunction(() => window.srv.finished === 'saved');
    // an existing (here: future, manual) profile hides the standard choice
    await start(page, { props, tax: [{ id: 9, revision: 1, effectiveMonth: '2027-06-01', taxMode: 'resident_progressive', dependentCount: 0, burdenMode: 'employee_deducted', accountingName: 'A', insuranceDeductionMode: 'none', manualInsuranceDeductionAmount: 0, note: 'manual' }] });
    await page.getByRole('radio', { name: '적용', exact: true }).waitFor();
    assert.equal(await page.getByRole('radio', { name: '표준 자격 확인' }).count(), 0);
  } finally { await f.close(); }
});

test('the accounting name starts from the stored name; the label of a same-named employee is never put into it', options, async () => {
  const f = await card();
  try {
    await start(f.page, { props: { userId: 30, employeeName: 'giang', displayName: 'giang (Nguyễn)' } });
    const texts = f.page.locator('input:not([type=checkbox]):not([type=radio])'); await texts.first().waitFor();
    assert.equal((await texts.evaluateAll((nodes) => nodes.map((n) => n.value))).some((value) => value.includes('(')), false);
  } finally { await f.close(); }
});
