import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';

// The real payroll page, card, payment modal and confirmation dialog with a deferred transport.
const css = ['components/work-banner/WorkBanner.module.css', 'components/payroll/bulk-payroll-payment.module.css'].map(file => readFileSync(file, 'utf8')).join('\n');
const proxy = 'module.exports=new Proxy({}, { get: (_, key) => key === "__esModule" ? false : key });';
const stubs = {
  '@/components/Container': 'module.exports=({children})=>children;',
  '@/components/LoadingState': 'module.exports=()=>null;',
  '@/components/payroll/BulkPayrollPayment': 'module.exports=()=>null;',
  '@/components/employee/EmployeeNameWithLevel': `const React=require("react");exports.__esModule=true;
    exports.default=({name})=>React.createElement("span",null,name);exports.EmployeeLevelDisabledBadgeScope=({children})=>children;`,
  './PartTimeExtraWorkSection.module.css': proxy, './bulk-payroll-payment.module.css': proxy,
};
const skip = !process.env.PLAYWRIGHT_MODULE_PATH;
const month = '2026-11', overviewUrl = `/api/admin/payroll/overview?month=${month}`, endpoint = '/api/admin/payroll/accounting';
const app = { preInsurancePayoutAmount: 9000000, advanceAmount: 500000, employeeInsuranceAmount: 100000, employerInsuranceAmount: 200000, employeePitAmount: null, companyPitAmount: null, netAmount: null };
const confirmation = { id: 5, basis: 'statement', sourceRef: 'row 1', approvalReference: null, sourceId: 'sheet', sourceVersion: 'v1', sourceFingerprint: null, directorInsuranceAmount: 700000,
  sourceHash: 'a'.repeat(64), differenceReason: null, confirmedBy: 1, confirmedAt: '2026-12-05T00:00:00Z', app,
  employeeInsuranceAmount: 110000, employerInsuranceAmount: 210000, employeePitAmount: 90000, companyPitAmount: 0, netAmount: 8300000 };
const employee = (status, extra = {}) => ({
  userId: 41, name: 'Fixture One', username: 'fixture', part: 'hall', position: null, role: 'staff', birthDate: null, levelInfo: { eligible: false }, levelApplication: { status: 'not_applicable' },
  contract: { payType: 'monthly', calculationBasis: 'fixed_monthly' },
  amounts: { combinedSalary: 9000000, contractSalary: 9000000, contractBaseSalary: 9000000, contractMonthlyEquivalent: 9000000, fixedRaiseAmount: 0, levelRaiseAmount: 0, currentAmount: null, workAppliedAmount: 9000000,
    netPayoutAmount: 8400000, preInsurancePayoutAmount: 9000000, partTimeExtraWorkAmount: 0, employeeInsuranceDeductionAmount: 100000, employerInsuranceAmount: 200000, companyPitAmount: 0, insuranceBaseAmount: 0,
    incentiveAmount: 0, incentiveCount: 0, penaltyAmount: 0, penaltyCount: 0, advanceAmount: 500000, advanceCount: 1, otherDeductionAmount: 0, holidayWorkPremiumAmount: 0 },
  tax: { status: 'requires_review', taxMode: null, accountingName: 'ACC ONE', warningCodes: ['TAX_PROFILE_REQUIRES_REVIEW'] },
  recognizedMinutes: 60, recognizedWorkdays: 1, unresolvedAttendanceCount: 0, insuranceEnrolled: true,
  adjustments: [], automaticIncentives: [], automaticPenalties: [], partTimeExtraWork: [], calculationStatus: 'calculable', payment: null, batchId: null, batchStatus: null, warningCodes: [], calculationHash: 'qa-hash',
  accounting: ['unavailable', 'unknown'].includes(status) ? { status, sourceHash: null, app: null, confirmation: null }
    : { status, sourceHash: 'a'.repeat(64), app, confirmation: status === 'confirmed' ? confirmation : null }, ...extra,
});
const body = (employees, accountingState = 'available') => ({ ok: true, month, future: false, monthClosed: true, employees, paymentBatch: null, accountingState });

async function run(lang, callback) {
  const { page, close } = await maintenanceFixture('app/(protected)/admin/payroll/page.tsx', stubs, { css });
  try {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.clock.setFixedTime(new Date('2026-12-10T06:00:00Z'));
    await page.evaluate(({ lang, month }) => {
      localStorage.setItem('baba_user', JSON.stringify({ id: 1, role: 'owner' }));
      Object.assign(window.qa, { lang, query: `month=${month}`, pathname: '/admin/payroll' });
      window.fetch = window.qa.fetch;
      window.mount();
    }, { lang, month });
    const request = async (index, url, method = 'GET') => {
      await page.waitForFunction(index => Boolean(window.qa.requests[index]), index);
      const [actualUrl, actualMethod, sent] = await page.evaluate(index => {
        const item = window.qa.requests[index];
        return [item.url, item.init?.method ?? 'GET', item.init?.body ?? null];
      }, index);
      assert.deepEqual([actualUrl, actualMethod], [url, method]);
      return sent && JSON.parse(sent);
    };
    const reply = (index, value, status = 200) => page.evaluate(({ index, value, status }) => {
      window.qa.requests[index].resolve(Response.json(value, { status }));
    }, { index, value, status });
    const count = () => page.evaluate(() => window.qa.requests.length);
    await callback({ page, request, reply, count });
  } finally { await close(); }
}

for (const [lang, t] of Object.entries({
  ko: { open: /^회계 확정 \d/, save: /^선택 직원 회계 확정/, source: '회계 원본 식별자', version: '원본 버전', director: '법인장 보험비(확정)', fill: 'APP 예상값 넣기',
    pit: /^직원 TNCN/, companyPit: /^회사 TNCN/, net: /^최종 실수령/, reason: '차액 사유', revoke: '확정 해제', revokeReason: '해제 사유' },
  vi: { open: /^Xác nhận kế toán \d/, save: /^Xác nhận nhân viên đã chọn/, source: 'Mã tài liệu kế toán', version: 'Phiên bản tài liệu', director: 'BH giám đốc (đã chốt)', fill: 'Điền số APP dự kiến',
    pit: /^TNCN nhân viên/, companyPit: /^TNCN công ty/, net: /^Thực nhận cuối cùng/, reason: 'Lý do chênh lệch', revoke: 'Bỏ xác nhận', revokeReason: 'Lý do bỏ xác nhận' },
})) {
  test(`${lang}: blank stays unconfirmed, explicit 0 confirms, and a lost response is retried with the same request`, { skip }, async () => {
    await run(lang, async ({ page, request, reply, count }) => {
      await request(0, overviewUrl);
      await reply(0, body([employee('unconfirmed')]));
      await page.getByRole('button', { name: t.open }).click();
      const dialog = page.getByRole('dialog');
      const save = dialog.getByRole('button', { name: t.save });
      const box = label => dialog.getByLabel(label, { exact: typeof label === 'string' });
      assert.equal(await save.isDisabled(), true);
      await box(t.source).fill('sheet');
      await box(t.version).fill('v1');
      await box(t.director).fill('700000');
      await dialog.getByRole('checkbox').check();
      assert.equal(await box(t.pit).inputValue(), '');
      await dialog.getByRole('button', { name: t.fill }).click();
      assert.equal(await box(t.pit).inputValue(), '', 'an undetermined tax is not filled as 0');
      assert.equal(await save.isDisabled(), true);
      await box(t.pit).fill('0');
      await box(t.companyPit).fill('0');
      await box(t.net).fill('8400001');
      await dialog.getByLabel(t.reason, { exact: true }).waitFor();
      assert.equal(await save.isDisabled(), true, 'a difference needs a reason');
      await box(t.net).fill('8400000');
      assert.equal(await dialog.getByLabel(t.reason, { exact: true }).count(), 0);
      const size = await dialog.evaluate(node => ({ scroll: node.scrollWidth, client: node.clientWidth, page: document.documentElement.scrollWidth }));
      assert.ok(size.scroll <= size.client + 1 && size.page <= 320, JSON.stringify(size));
      assert.equal(await count(), 1, 'opening and typing send no request');
      await save.click();
      const first = await request(1, endpoint, 'POST');
      assert.deepEqual(first.employees, [{ userId: 41, sourceHash: 'a'.repeat(64), basis: 'statement', sourceRef: 'ACC ONE', approvalReference: '', differenceReason: '',
        employeeInsuranceAmount: 100000, employerInsuranceAmount: 200000, employeePitAmount: 0, companyPitAmount: 0, netAmount: 8400000 }]);
      await page.evaluate(() => window.qa.requests[1].reject(new Error('lost')));
      await request(2, overviewUrl);
      await reply(2, body([employee('unconfirmed')]));
      await dialog.getByRole('alert').waitFor();
      await save.click();
      assert.equal((await request(3, endpoint, 'POST')).requestId, first.requestId);
      await reply(3, { ok: true, result: { confirmedCount: 1 } });
      await request(4, overviewUrl);
      await reply(4, body([employee('confirmed')]));
      await dialog.getByText(/8[.,]300[.,]000/).first().waitFor();
      await dialog.getByRole('button', { name: t.revoke, exact: true }).click();
      await dialog.getByLabel(t.revokeReason, { exact: true }).fill('wrong file');
      await dialog.getByRole('button', { name: t.revoke, exact: true }).click();
      assert.deepEqual(await request(5, endpoint, 'DELETE'), { month, confirmationId: 5, reason: 'wrong file' });
    });
  });
}

for (const [lang, status, reason, amount] of [
  ['ko', 'unconfirmed', '회계 미확정', /9[.,]000[.,]000/], ['vi', 'recheck', 'Cần kế toán xác nhận lại', /9[.,]000[.,]000/],
  ['ko', 'unknown', '회계 확정 여부 확인 불가', /9[.,]000[.,]000/], ['ko', 'unavailable', 'TNCN 정보 확인 필요', /9[.,]000[.,]000/],
  ['ko', 'confirmed', null, /8[.,]300[.,]000/], ['vi', 'confirmed', null, /8[.,]300[.,]000/],
]) {
  test(`${lang} card, ${status}: calculated pay stays visible and payment follows the confirmation`, { skip }, async () => {
    await run(lang, async ({ page, request, reply }) => {
      const hidden = ['unavailable', 'unknown'].includes(status);
      await request(0, overviewUrl);
      await reply(0, body([employee(status)], hidden ? status : 'available'));
      await page.locator('button[aria-controls="payroll-part-hall"]').click();
      const strip = page.locator('#payroll-review-41');
      await strip.waitFor();
      assert.match(await strip.textContent(), amount);
      assert.equal(await page.getByRole('button', { name: /^(회계 확정|Xác nhận kế toán) \d/ }).count(), hidden ? 0 : 1);
      await page.locator('article button[aria-expanded]').first().click();
      const pay = page.getByRole('button', { name: /^(급여 지급|지급 불가|Chi trả lương|Không thể chi trả)$/ });
      assert.equal(await pay.isDisabled(), status !== 'confirmed');
      if (reason) assert.ok(await page.getByRole('alert').getByText(reason, { exact: true }).count() >= 1);
      else {
        await pay.click();
        const dialog = page.getByRole('dialog');
        assert.match(await dialog.textContent(), lang === 'ko' ? /APP 예상 실수령.*TNCN 미확정.*회계 확정 실수령/s : /APP dự kiến.*Chưa xác định TNCN.*Kế toán đã chốt/s);
        assert.ok(await dialog.locator('input').evaluateAll(inputs => inputs.some(input => input.value.replace(/\D/g, '') === '8300000')));
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth) <= 320);
    });
  });
}
