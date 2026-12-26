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
    : { status, sourceHash: 'a'.repeat(64), app, confirmation: status === 'confirmed' ? confirmation : null, version: status === 'confirmed' ? '5:active' : 'none' }, ...extra,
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
  ko: { open: /^회계 확정 \d/, save: /^선택 직원 회계 확정/, source: '회계 원본 식별자', ref: '명세서 행(이름·사번)', version: '원본 버전', director: '법인장 보험비(확정)', fill: 'APP 예상값 넣기', insurance: /^직원 보험/, companyInsurance: /^회사 보험/,
    pit: /^직원 TNCN/, companyPit: /^회사 TNCN/, net: /^최종 실수령/, reason: '차액 사유', check: '보낸 요청 결과 확인', revoke: '확정 해제', revokeReason: '해제 사유' },
  vi: { open: /^Xác nhận kế toán \d/, save: /^Xác nhận nhân viên đã chọn/, source: 'Mã tài liệu kế toán', ref: 'Dòng trong bảng (tên·mã)', version: 'Phiên bản tài liệu', director: 'BH giám đốc (đã chốt)', fill: 'Điền số APP dự kiến', insurance: /^BH nhân viên/, companyInsurance: /^BH công ty/,
    pit: /^TNCN nhân viên/, companyPit: /^TNCN công ty/, net: /^Thực nhận cuối cùng/, reason: 'Lý do chênh lệch', check: 'Kiểm tra kết quả đã gửi', revoke: 'Bỏ xác nhận', revokeReason: 'Lý do bỏ xác nhận' },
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
      assert.equal(await dialog.getByRole('button', { name: t.fill }).count(), 0, 'a statement is typed, never copied from the APP');
      await box(t.insurance).fill('100000');
      await box(t.companyInsurance).fill('200000');
      assert.equal(await save.isDisabled(), true);
      await box(t.pit).fill('0');
      await box(t.companyPit).fill('0');
      await box(t.net).fill('8400001');
      await dialog.getByLabel(t.reason, { exact: true }).waitFor();
      assert.equal(await save.isDisabled(), true, 'a difference needs a reason');
      await box(t.net).fill('8400000');
      assert.equal(await box(t.ref).inputValue(), '', 'the registered accounting name is only a reference');
      assert.match(await dialog.locator('section').first().textContent(), /ACC ONE/);
      assert.equal(await save.isDisabled(), true, 'the statement row has to be typed');
      await box(t.ref).fill('row 7');
      assert.equal(await dialog.getByLabel(t.reason, { exact: true }).count(), 0);
      const size = await dialog.evaluate(node => ({ scroll: node.scrollWidth, client: node.clientWidth, page: document.documentElement.scrollWidth }));
      assert.ok(size.scroll <= size.client + 1 && size.page <= 320, JSON.stringify(size));
      assert.equal(await count(), 1, 'opening and typing send no request');
      await save.click();
      const first = await request(1, endpoint, 'POST');
      assert.deepEqual(first.employees, [{ userId: 41, sourceHash: 'a'.repeat(64), basis: 'statement', sourceRef: 'row 7', approvalReference: '', differenceReason: '', comparedApp: app,
        employeeInsuranceAmount: 100000, employerInsuranceAmount: 200000, employeePitAmount: 0, companyPitAmount: 0, netAmount: 8400000 }]);
      await page.evaluate(() => window.qa.requests[1].reject(new Error('lost')));
      await request(2, overviewUrl);
      await reply(2, body([employee('unconfirmed')]));
      await dialog.getByRole('alert').first().waitFor();
      assert.equal(await save.isDisabled(), true, 'the sent request comes first');
      await dialog.getByRole('button', { name: t.check }).click();
      assert.deepEqual(await request(3, endpoint, 'POST'), { ...first, checkOnly: true });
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
        assert.match(await dialog.textContent(), lang === 'ko' ? /APP 예상 실수령.*TNCN 미확정.*회계 확정 실수령/s : /APP dự kiến.*Chưa xác định BH·TNCN.*Kế toán đã chốt/s);
        assert.ok(await dialog.locator('input').evaluateAll(inputs => inputs.some(input => input.value.replace(/\D/g, '') === '8300000')));
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth) <= 320);
    });
  });
}

const summary = { totalPreInsurancePayoutAmount: 131000000, totalEmployeeInsuranceDeductionAmount: 100000, totalEmployeePitDeductionAmount: 0, totalCompanyPitAmount: 0, totalAdvanceAmount: 500000,
  totalNetAmount: 130400000, totalEmployerInsuranceAmount: 200000, directorInsuranceAmount: 700000, totalInsuranceRemittanceAmount: 1000000, totalCompanyCostAmount: 132900000, mealAllowanceAmount: 1000000 };
for (const [lang, t] of Object.entries({
  ko: { open: /^회계 확정 \d/, save: /^선택 직원 회계 확정/, source: '회계 원본 식별자', ref: '명세서 행(이름·사번)', version: '원본 버전', director: '법인장 보험비(확정)', fill: 'APP 예상값 넣기', insurance: /^직원 보험/, companyInsurance: /^회사 보험/, pit: /^직원 TNCN/, companyPit: /^회사 TNCN/, net: /^최종 실수령/,
    unregistered: /미등록/, note: /재확인이 필요한 상태로 바뀝니다: Fixture Two/, saved: /이전 버전으로 확정된 1명/, changed: '회계 원본이 새 버전으로 바뀜', strip: 'APP 예상 · 보험 미등록', zero: /보험 미등록 1명.*확정된 0원이 아닙니다/ },
  vi: { open: /^Xác nhận kế toán \d/, save: /^Xác nhận nhân viên đã chọn/, source: 'Mã tài liệu kế toán', ref: 'Dòng trong bảng (tên·mã)', version: 'Phiên bản tài liệu', director: 'BH giám đốc (đã chốt)', fill: 'Điền số APP dự kiến', insurance: /^BH nhân viên/, companyInsurance: /^BH công ty/, pit: /^TNCN nhân viên/, companyPit: /^TNCN công ty/, net: /^Thực nhận cuối cùng/,
    unregistered: /Chưa đăng ký/, note: /sẽ cần xác nhận lại: Fixture Two/, saved: /1 người theo phiên bản cũ/, changed: 'Tài liệu kế toán đã có phiên bản mới', strip: 'APP dự kiến · chưa có BH', zero: /1 người chưa đăng ký BH.*không phải số 0₫ đã chốt/ },
})) {
  test(`${lang}: unregistered insurance is never copied as 0, a new version warns, and the three totals stay apart`, { skip }, async () => {
    await run(lang, async ({ page, request, reply }) => {
      const tax = { status: 'not_applicable', taxMode: 'not_applicable', accountingName: 'ACC ONE', warningCodes: [], employeePitDeductionAmount: 0, companyPitAmount: 0 };
      const unregistered = { ...app, employeeInsuranceAmount: null, employerInsuranceAmount: null, employeePitAmount: 0, companyPitAmount: 0, netAmount: null };
      const base = employee('unconfirmed');
      const one = { ...base, tax, insuranceEnrolled: false, amounts: { ...base.amounts, currentAmount: 8500000, netPayoutAmount: 8500000, employeeInsuranceDeductionAmount: 0, employerInsuranceAmount: 0 },
        accounting: { ...base.accounting, app: unregistered } };
      const two = { ...employee('confirmed'), userId: 42, name: 'Fixture Two' };
      await request(0, overviewUrl);
      const paymentBatch = { id: 9, status: 'paying', target_employee_count: 3, paid_employee_count: 1, calculated_net_total: 120000000, actual_paid_total: 120000100, difference_total: 100, completed_at: null,
        employee_insurance_total: 1, employer_insurance_total: 2, employee_pit_total: 3, company_pit_total: 4, actual_company_cost_total: 121000000 };
      await reply(0, { ...body([one, two]), summary, projectedSummary: null, paymentBatch });
      const totals = page.getByTestId('payroll-status-totals');
      const rows = await totals.getByRole('row').evaluateAll(items => items.map(item => [...item.children].map(cell => cell.textContent.replace(/[^\d—]/g, ''))));
      assert.deepEqual(rows[3].slice(1), ['130400000', '8300000', '120000100'], 'net: APP expected, confirmed, paid');
      assert.deepEqual(rows[6].slice(1), ['131900000', String(8300000 + 110000 + 90000 + 500000 + 210000 + 700000), '121000000'], 'company cost');
      assert.match(await totals.textContent(), t.zero);
      assert.ok(await totals.evaluate(node => [...node.querySelectorAll('[role="cell"]')].every(cell => cell.scrollWidth <= cell.clientWidth + 1)), 'amounts fit at 320px');
      await totals.screenshot({ path: `.local/payroll-status/totals-${lang}.png` });
      await page.locator('button[aria-controls="payroll-part-hall"]').click();
      assert.match(await page.locator('#payroll-review-41').textContent(), new RegExp(t.strip));

      await page.getByRole('button', { name: t.open }).click();
      const dialog = page.getByRole('dialog'), box = label => dialog.getByLabel(label, { exact: typeof label === 'string' });
      await box(t.source).fill('sheet');
      await box(t.version).fill('v1');
      await box(t.director).fill('700000');
      await dialog.getByRole('checkbox').first().check();
      assert.equal(await dialog.getByRole('note').count(), 0, 'the same version sends nobody back');
      await box(t.version).fill('v2');
      assert.match(await dialog.getByRole('note').textContent(), t.note);
      await dialog.getByRole('combobox').selectOption('exception');
      await dialog.getByRole('button', { name: t.fill }).click();
      assert.deepEqual([await box(t.insurance).inputValue(), await box(t.companyInsurance).inputValue(), await box(t.companyPit).inputValue(), await box(t.net).inputValue()], ['', '', '0', '']);
      assert.match(await dialog.locator('section').first().textContent(), t.unregistered);
      assert.equal(await dialog.getByRole('button', { name: t.save }).isDisabled(), true);
      await dialog.getByRole('combobox').selectOption('statement');
      assert.equal(await box(t.companyPit).inputValue(), '', 'a copied value never becomes a statement amount');
      await box(t.pit).fill('0');
      await box(t.companyPit).fill('0');
      await box(t.insurance).fill('0');
      await box(t.companyInsurance).fill('0');
      await box(t.net).fill('8500000');
      await box(t.ref).fill('row 7');
      await dialog.screenshot({ path: `.local/payroll-status/version-${lang}.png` });
      await dialog.getByRole('button', { name: t.save }).click();
      assert.equal((await request(1, endpoint, 'POST')).employees[0].employeeInsuranceAmount, 0);
      await reply(1, { ok: true, result: { confirmedCount: 1, supersededCount: 1 } });
      await request(2, overviewUrl);
      const recheck = { ...two, accounting: { ...two.accounting, status: 'recheck', recheckReason: 'document' } };
      await reply(2, { ...body([one, recheck]), summary, projectedSummary: null, paymentBatch });
      await dialog.getByRole('status').filter({ hasText: t.saved }).waitFor();
      await dialog.getByText(t.changed).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth) <= 320);
    });
  });
}

// The five compared amounts: what the APP expects, what the statement says, and the difference.
const KEYS = ['employeeInsuranceAmount', 'employerInsuranceAmount', 'employeePitAmount', 'companyPitAmount', 'netAmount'];
for (const [lang, t] of Object.entries({
  ko: { open: /^회계 확정 \d/, save: /^선택 직원 회계 확정/, source: '회계 원본 식별자', ref: '명세서 행(이름·사번)', version: '원본 버전', director: '법인장 보험비(확정)', entered: /회계 입력$/, reason: '차액 사유', approval: '예외 승인 근거', fill: 'APP 예상값 넣기',
    match: '일치', missing: '미입력', malformed: '숫자만 입력', undetermined: 'APP 미확정 · 비교 불가', check: '보낸 요청 결과 확인', notFound: /저장되지 않았다고 확정할 수 없습니다/, earlierStored: /먼저 보낸 요청이 이미 저장되어/, storage: /브라우저 저장소를 쓸 수 없어/, damaged: /기록이 손상되어/, damagedConfirm: '확정 상태를 직접 확인했습니다', pendingShort: /저장 결과 확인 필요$/, saved: '보낸 회계 확정이 저장되어 있습니다.', cleared: /예외에서 입력한 금액과 승인 근거를 비웠습니다/, stale: /비교한 뒤 APP 급여 값이나 회계 확정 상태가 바뀌었습니다/, recompare: '새 값으로 다시 확인했습니다', separate: /공제 전 급여 9,000,000 ₫ · 가불 500,000 ₫/, residual: /실수령의 차이 \+1 ₫/ },
  vi: { open: /^Xác nhận kế toán \d/, save: /^Xác nhận nhân viên đã chọn/, source: 'Mã tài liệu kế toán', ref: 'Dòng trong bảng (tên·mã)', version: 'Phiên bản tài liệu', director: 'BH giám đốc (đã chốt)', entered: /Kế toán nhập$/, reason: 'Lý do chênh lệch', approval: 'Căn cứ duyệt ngoại lệ', fill: 'Điền số APP dự kiến',
    match: 'Khớp', missing: 'Chưa nhập', malformed: 'Chỉ nhập chữ số', undetermined: 'APP chưa xác định · không so sánh được', check: 'Kiểm tra kết quả đã gửi', notFound: /chưa thể kết luận là chưa lưu/, earlierStored: /Yêu cầu gửi trước đã được lưu/, storage: /Không dùng được bộ nhớ trình duyệt/, damaged: /bị hỏng/, damagedConfirm: 'Tôi đã tự kiểm tra trạng thái xác nhận', pendingShort: /Cần kiểm tra kết quả lưu$/, saved: 'Lần xác nhận kế toán đã gửi đã được lưu.', cleared: /số tiền và căn cứ duyệt nhập ở ngoại lệ đã được xóa/, stale: /Số lương APP hoặc trạng thái xác nhận kế toán đã thay đổi sau khi so sánh/, recompare: 'Đã kiểm tra lại với số mới', separate: /Lương trước khấu trừ 9,000,000 ₫ · Tạm ứng 500,000 ₫/, residual: /các khoản đã chốt, tạm ứng \+1 ₫/ },
})) {
  const known = { ...app, employeePitAmount: 0, companyPitAmount: 0, netAmount: 8400000 };
  const withApp = value => ({ ...employee('unconfirmed'), accounting: { status: 'unconfirmed', sourceHash: 'a'.repeat(64), app: value, confirmation: null, version: 'none' } });
  const open = async ({ page, request, reply }, value) => {
    await request(0, overviewUrl);
    await reply(0, body([withApp(value)]));
    await page.getByRole('button', { name: t.open }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByLabel(t.source, { exact: true }).fill('sheet');
    await dialog.getByLabel(t.version, { exact: true }).fill('v1');
    await dialog.getByLabel(t.director, { exact: true }).fill('700000');
    await dialog.getByRole('checkbox').check();
    await dialog.getByLabel(t.ref, { exact: true }).fill('row 7');
    const inputs = dialog.getByLabel(t.entered);
    return { dialog, save: dialog.getByRole('button', { name: t.save }), reason: dialog.getByLabel(t.reason, { exact: true }),
      type: async values => { for (const [index, item] of values.entries()) await inputs.nth(index).fill(item); },
      values: () => inputs.evaluateAll(items => items.map(item => item.value)),
      states: () => dialog.locator('[data-amount]').evaluateAll(rows => rows.map(row => [row.dataset.amount, row.dataset.state, row.lastElementChild.lastElementChild.textContent])) };
  };
  const fits = async (page, dialog, width, name) => {
    await page.setViewportSize({ width, height: 900 });
    const size = await dialog.evaluate(node => ({ over: [...node.querySelectorAll('*')].filter(item => item.scrollWidth > item.clientWidth + 1 && item.clientWidth > 0 && getComputedStyle(item).display !== 'inline' && item.tagName !== 'INPUT').map(item => item.className || item.tagName),
      inputs: [...node.querySelectorAll('[data-amount] input')].every(item => item.scrollWidth <= item.clientWidth + 1), page: document.documentElement.scrollWidth }));
    assert.deepEqual([size.over, size.inputs, size.page <= width], [[], true, true], `${name} ${width}`);
    await dialog.locator(['pending', 'not-found'].includes(name) ? 'button[type="button"]' : 'section').first().evaluate(node => node.scrollIntoView({ block: 'start' }));
    await page.screenshot({ path: `.local/payroll-accounting-compare/${name}-${lang}-${width}.png` });
  };

  test(`${lang}: match, 0, missing, undetermined and real differences are told apart, and only differences need a reason`, { skip }, async () => {
    await run(lang, async context => {
      const { page, request, count } = context;
      const { dialog, save, reason, type, states } = await open(context, known);
      assert.deepEqual(await states(), KEYS.map(key => [key, 'missing', t.missing]));
      assert.match(await dialog.locator('section').first().textContent(), t.separate);
      await type(['100000', '200000', '0', '0', '8400000']);
      assert.deepEqual(await states(), KEYS.map(key => [key, 'match', t.match]));
      assert.deepEqual([await reason.count(), await save.isDisabled()], [0, false]);
      for (const width of [320, 390, 1280]) await fits(page, dialog, width, 'match');
      await type(['100000', '200000', '0', '0', '8,400,000']);
      assert.deepEqual((await states())[4], ['netAmount', 'missing', t.malformed]);
      assert.equal(await save.isDisabled(), true);
      // Company cost alone: the net still adds up, but the difference has to be explained.
      await type(['100000', '215000', '0', '0', '8400000']);
      assert.deepEqual((await states()).map(row => row[1]), ['match', 'difference', 'match', 'match', 'match']);
      assert.equal((await states())[1][2], '+15,000 ₫');
      assert.equal(await save.isDisabled(), true);
      await reason.fill('statement rate');
      assert.equal(await save.isDisabled(), false);
      await type(['110000', '215000', '0', '0', '8390001']);
      assert.deepEqual((await states()).map(row => row[2]), ['+10,000 ₫', '+15,000 ₫', t.match, t.match, '-9,999 ₫']);
      assert.match(await dialog.locator('section').first().textContent(), t.residual);
      for (const width of [320, 390, 1280]) await fits(page, dialog, width, 'difference');
      // A reason typed for a difference that is gone is not recorded.
      await type(['100000', '200000', '0', '0', '8400000']);
      assert.equal(await count(), 1, 'comparing sends no request');
      await save.click();
      const sent = (await request(1, endpoint, 'POST')).employees[0];
      assert.deepEqual([sent.differenceReason, sent.comparedApp], ['', known]);
    });
  });

  test(`${lang}: an undetermined APP amount is neither 0 nor a difference`, { skip }, async () => {
    await run(lang, async context => {
      const { dialog, save, reason, type, states } = await open(context, app);
      await type(['100000', '200000', '90000', '0', '8310000']);
      assert.deepEqual((await states()).map(row => row.slice(1)), [['match', t.match], ['match', t.match], ...Array(3).fill(['undetermined', t.undetermined])]);
      assert.deepEqual([await reason.count(), await save.isDisabled()], [0, false]);
      for (const width of [320, 390, 1280]) await fits(context.page, dialog, width, 'undetermined');
    });
  });

  test(`${lang}: exception copies are cleared for a statement, and changed APP values must be looked at again`, { skip }, async () => {
    await run(lang, async context => {
      const { page, request, reply } = context;
      const { dialog, save, reason, type, values, states } = await open(context, known);
      const basis = dialog.getByRole('combobox'), copied = ['100000', '200000', '0', '0', '8400000'];
      await basis.selectOption('exception');
      await dialog.getByRole('button', { name: t.fill }).click();
      assert.deepEqual(await values(), copied);
      assert.equal(await save.isDisabled(), true, 'an exception needs its approval');
      await dialog.getByLabel(t.approval, { exact: true }).fill('approval 1');
      assert.equal(await save.isDisabled(), false);
      for (const width of [320, 1280]) await fits(page, dialog, width, 'exception');
      await basis.selectOption('statement');
      assert.deepEqual(await values(), Array(5).fill(''));
      await dialog.getByText(t.cleared).waitFor();
      assert.equal(await dialog.getByRole('button', { name: t.fill }).count(), 0);
      assert.equal(await dialog.getByLabel(t.ref, { exact: true }).inputValue(), '');
      await basis.selectOption('exception');
      assert.equal(await dialog.getByLabel(t.approval, { exact: true }).inputValue(), '', 'the approval is not kept either');
      await basis.selectOption('statement');

      await type(['100000', '215000', '0', '0', '8400000']);
      await reason.fill('statement rate');
      assert.equal(await save.isDisabled(), true, 'the statement row is still missing');
      await dialog.getByLabel(t.ref, { exact: true }).fill('row 7');
      await save.click();
      const first = await request(1, endpoint, 'POST');
      await reply(1, { ok: false, code: 'PAYROLL_ACCOUNTING_COMPARISON_CHANGED' }, 409);
      await request(2, overviewUrl);
      const changed = { ...known, employerInsuranceAmount: 215000 };
      await reply(2, body([withApp(changed)]));
      await dialog.getByText(t.stale).waitFor();
      assert.deepEqual((await states())[1].slice(1), ['match', t.match], 'the new APP value is what is shown');
      assert.equal(await save.isDisabled(), true);
      for (const width of [320, 1280]) await fits(page, dialog, width, 'stale');
      await dialog.getByRole('button', { name: t.recompare }).click();
      assert.equal(await dialog.getByText(t.stale).count(), 0);
      await save.click();
      const second = await request(3, endpoint, 'POST');
      assert.notEqual(second.requestId, first.requestId);
      assert.deepEqual([second.employees[0].comparedApp, second.employees[0].differenceReason], [changed, '']);

      // The database is not ready for this version: nothing is stored, the entry stays, and it can be sent again.
      await reply(3, { ok: false, code: 'PAYROLL_ACCOUNTING_UNAVAILABLE' }, 409);
      await request(4, overviewUrl);
      await reply(4, body([withApp(changed)]));
      await dialog.getByText(lang === 'ko' ? /지금은 회계 확정을 저장할 수 없어/ : /Hiện không thể lưu xác nhận kế toán/).waitFor();
      assert.deepEqual(await values(), ['100000', '215000', '0', '0', '8400000']);
      await save.click();
      assert.deepEqual((await request(5, endpoint, 'POST')).confirmationBases, ['41:none']);
      await reply(5, { ok: false, code: 'PAYROLL_ACCOUNTING_CONFIRMATION_CHANGED' }, 409);
      await request(6, overviewUrl);
      // Confirmed and revoked by someone else meanwhile: still "unconfirmed", but it must be looked at again.
      const revoked = withApp(changed); revoked.accounting.version = '9:revoked';
      await reply(6, body([revoked]));
      await dialog.getByText(t.stale).waitFor();
      assert.equal(await save.isDisabled(), true);
      await dialog.getByRole('button', { name: t.recompare }).click();
      await save.click();
      assert.deepEqual((await request(7, endpoint, 'POST')).confirmationBases, ['41:9:revoked']);
    });
  });

  const lose = async ({ page, request, reply }, save, next) => {
    await save.click();
    const first = await request(1, endpoint, 'POST');
    await page.evaluate(() => window.qa.requests[1].reject(new Error('lost')));
    await request(2, overviewUrl);
    await reply(2, body(next));
    return first;
  };
  const stored = page => page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('payroll-accounting:')).map(key => [key, sessionStorage.getItem(key)]));

  test(`${lang}: after a lost answer the original request is checked first, even when the APP value and the list changed`, { skip }, async () => {
    await run(lang, async context => {
      const { page, request, reply, count } = context;
      const { dialog, save, type } = await open(context, known);
      await type(['100000', '200000', '0', '0', '8400000']);
      // The saved employee is paid meanwhile, so nobody is left to select.
      const paid = { ...employee('confirmed'), payment: { payment_status: 'paid' } };
      const first = await lose(context, save, [paid, { ...withApp({ ...known, employerInsuranceAmount: 1 }), userId: 42, name: 'Fixture Two' }]);
      const check = dialog.getByRole('button', { name: t.check });
      await check.waitFor();
      assert.deepEqual(await stored(page), [[`payroll-accounting:1:${month}`, first.requestId]], 'only the ID is kept: no name, no amount');
      assert.deepEqual([await save.isDisabled(), await dialog.getByRole('checkbox').first().isDisabled()], [true, true]);
      for (const width of [320, 1280]) await fits(page, dialog, width, 'pending');
      await page.waitForTimeout(300);
      assert.equal(await count(), 3, 'nothing is sent again by itself');
      // Leaving the page and coming back keeps the request.
      await page.evaluate(() => window.leave());
      await page.evaluate(() => window.mount());
      await request(3, overviewUrl);
      await reply(3, body([withApp({ ...known, employerInsuranceAmount: 1 })]));
      const opener = page.getByRole('button', { name: t.open });
      await page.getByRole('button', { name: t.pendingShort }).waitFor();
      await opener.click();
      await check.click();
      assert.deepEqual(await request(4, endpoint, 'POST'), { requestId: first.requestId, checkOnly: true }, 'a check, never a save');
      await reply(4, { ok: true, result: { confirmedCount: 1 } });
      await request(5, overviewUrl);
      await reply(5, body([paid]));
      await dialog.getByText(t.saved, { exact: true }).waitFor();
      assert.deepEqual([await stored(page), await check.count(), await count()], [[], 0, 6]);
    });
  });

  test(`${lang}: "not found" is not "not saved": a later save keeps the ID until the server says what is stored`, { skip }, async () => {
    await run(lang, async context => {
      const { page, request, reply } = context;
      const { dialog, save, type, values } = await open(context, known);
      await type(['100000', '200000', '0', '0', '8400000']);
      const changed = { ...known, employeeInsuranceAmount: 90000, netAmount: 8410000 };
      const first = await lose(context, save, [withApp(changed)]);
      assert.deepEqual(first.confirmationBases, ['41:none']);
      const check = dialog.getByRole('button', { name: t.check });
      let index = 3;
      const answer = async (value, status, next) => {
        await reply(index++, value, status);
        await request(index, overviewUrl);
        await reply(index++, body(next));
      };
      for (const [status, code] of [[401, 'UNAUTHORIZED'], [403, 'FORBIDDEN'], [409, 'PAYROLL_ACCOUNTING_UNAVAILABLE'], [500, 'PAYROLL_ACCOUNTING_CHECK_FAILED']]) {
        await check.click();
        assert.deepEqual(await request(index, endpoint, 'POST'), { ...first, checkOnly: true });
        await answer({ ok: false, code }, status, [withApp(changed)]);
        await check.waitFor();
        assert.deepEqual([await save.isDisabled(), await dialog.getByRole('checkbox').first().isDisabled(), await stored(page)], [true, true, [[`payroll-accounting:1:${month}`, first.requestId]]], code);
      }
      await check.click();
      await request(index, endpoint, 'POST');
      await answer({ ok: false, code: 'PAYROLL_ACCOUNTING_RESULT_NOT_FOUND' }, 404, [withApp(changed)]);
      await dialog.getByText(t.notFound).waitFor();
      await dialog.getByText(t.stale).waitFor();
      for (const width of [320, 1280]) await fits(page, dialog, width, 'not-found');
      assert.equal(await save.isDisabled(), true, 'the new values have to be compared first');
      await dialog.getByRole('button', { name: t.recompare }).click();
      await type(['90000', '200000', '0', '0', '8410000']);
      await save.click();
      const second = await request(index, endpoint, 'POST');
      assert.equal(second.requestId, first.requestId, 'the database can store only one of the two');
      assert.equal('checkOnly' in second, false);
      assert.deepEqual(second.employees[0].comparedApp, changed);
      // Refused for another reason: the first one is still undecided, so the ID stays.
      await answer({ ok: false, code: 'PAYROLL_ACCOUNTING_DIRECTOR_CONFLICT' }, 409, [withApp(changed)]);
      await dialog.getByText(t.notFound).waitFor();
      assert.equal((await stored(page))[0][1], first.requestId);
      await save.click();
      assert.equal((await request(index, endpoint, 'POST')).requestId, first.requestId);
      // The first one was stored after all: nothing is replaced, and the form must be compared again.
      const now = { ...withApp(changed), accounting: { ...withApp(changed).accounting, status: 'confirmed', confirmation, version: '5:active' } };
      await answer({ ok: false, code: 'PAYROLL_ACCOUNTING_REQUEST_CONFLICT' }, 409, [now]);
      await dialog.getByText(t.earlierStored).waitFor();
      await dialog.getByText(t.stale).waitFor();
      assert.deepEqual([await check.count(), await save.isDisabled(), await stored(page), (await values())[0]], [0, true, [], '90000']);
      await dialog.getByRole('button', { name: t.recompare }).click();
      await save.click();
      const third = await request(index, endpoint, 'POST');
      assert.notEqual(third.requestId, first.requestId);
      assert.deepEqual(third.confirmationBases, ['41:5:active']);
    });
  });

  test(`${lang}: changing the month and reloading the browser keep the unanswered request`, { skip }, async () => {
    await run(lang, async context => {
      const { page, request, reply, count } = context;
      const { dialog, save, type } = await open(context, known);
      await type(['100000', '200000', '0', '0', '8400000']);
      const first = await lose(context, save, [withApp(known)]);
      await dialog.getByRole('button', { name: t.check }).waitFor();
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: lang === 'vi' ? 'Tháng trước' : '이전 달' }).click();
      await request(3, '/api/admin/payroll/overview?month=2026-10');
      await reply(3, { ...body([withApp(known)]), month: '2026-10' });
      await page.getByRole('button', { name: lang === 'vi' ? 'Tháng sau' : '다음 달' }).click();
      await request(4, overviewUrl);
      await reply(4, body([withApp(known)]));
      const opener = page.getByRole('button', { name: t.open });
      await opener.waitFor();
      assert.match(await opener.textContent(), t.pendingShort);

      await page.reload();
      await page.evaluate(({ lang, month }) => {
        Object.assign(window.qa, { lang, query: `month=${month}`, pathname: '/admin/payroll' });
        window.fetch = window.qa.fetch;
        window.mount();
      }, { lang, month });
      await request(0, overviewUrl);
      await reply(0, body([withApp(known)]));
      await opener.waitFor();
      assert.match(await opener.textContent(), t.pendingShort);
      await opener.click();
      assert.equal(await page.getByRole('dialog').getByRole('checkbox').isDisabled(), true);
      await page.getByRole('dialog').getByRole('button', { name: t.check }).click();
      assert.deepEqual(await request(1, endpoint, 'POST'), { requestId: first.requestId, checkOnly: true });
      assert.equal(await count(), 2);
    });
  });

  test(`${lang}: signing out or changing the account or role leaves no amount behind, and a broken record keeps the lock`, { skip }, async () => {
    await run(lang, async context => {
      const { page, request, reply, count } = context;
      const { save, type } = await open(context, known);
      await type(['100000', '200000', '0', '0', '8400000']);
      const first = await lose(context, save, [withApp(known)]);
      const check = page.getByRole('dialog').getByRole('button', { name: t.check });
      await check.waitFor();
      const opener = page.getByRole('button', { name: t.open });
      let index = 3;
      const enter = async user => {
        await page.evaluate(value => {
          window.leave();
          if (value) localStorage.setItem('baba_user', JSON.stringify(value)); else localStorage.removeItem('baba_user');
          window.mount();
        }, user);
        if (user?.role !== 'owner') { await page.waitForTimeout(100); return; }
        await request(index, overviewUrl);
        await reply(index++, body([withApp(known)]));
        await opener.waitFor();
      };
      const everything = () => page.evaluate(() => JSON.stringify([{ ...sessionStorage }, { ...localStorage }]));
      const clean = async () => { const text = await everything(); for (const value of ['8400000', '700000', 'Fixture One', 'row 7', 'sheet']) assert.equal(text.includes(value), false, value); };
      await clean();
      await enter(null);
      assert.equal(await opener.count(), 0);
      await clean();
      await enter({ id: 1, role: 'staff' });
      assert.equal(await opener.count(), 0);
      await enter({ id: 2, role: 'owner' });
      assert.doesNotMatch(await opener.textContent(), t.pendingShort, 'another account has nothing to check');
      await opener.click();
      assert.equal(await check.count(), 0);
      await enter({ id: 1, role: 'owner' });
      assert.match(await opener.textContent(), t.pendingShort);
      await opener.click();
      await check.click();
      assert.deepEqual(await request(index, endpoint, 'POST'), { requestId: first.requestId, checkOnly: true });
      assert.equal(await count(), index + 1);
    });
    // A damaged or unreadable record: the lock stays until the administrator has looked, and nothing is sent without a record.
    for (const broken of ['damaged', 'unreadable', 'full']) await run(lang, async context => {
      const { page, count } = context;
      await page.evaluate(({ broken, key }) => {
        if (broken === 'damaged') sessionStorage.setItem(key, '{"requestId":');
        if (broken === 'unreadable') Storage.prototype.getItem = new Proxy(Storage.prototype.getItem, { apply(target, self, args) { if (self === sessionStorage) throw new Error('denied'); return Reflect.apply(target, self, args); } });
        if (broken === 'full') Storage.prototype.setItem = new Proxy(Storage.prototype.setItem, { apply(target, self, args) { if (self === sessionStorage) throw new Error('quota'); return Reflect.apply(target, self, args); } });
        window.leave();
      }, { broken, key: `payroll-accounting:1:${month}` });
      await page.evaluate(() => { window.qa.requests.length = 0; window.mount(); });
      if (broken === 'full') {
        const { dialog, save, type } = await open(context, known);
        await type(['100000', '200000', '0', '0', '8400000']);
        await save.click();
        await dialog.getByText(t.storage).waitFor();
        assert.equal(await count(), 1, 'nothing was sent');
        return;
      }
      await context.request(0, overviewUrl);
      await context.reply(0, body([withApp(known)]));
      await page.getByRole('button', { name: t.open }).click();
      const dialog = page.getByRole('dialog');
      await dialog.getByText(t.damaged).waitFor();
      assert.deepEqual([await dialog.getByRole('checkbox').isDisabled(), await dialog.getByRole('button', { name: t.check }).count()], [true, 0]);
      await dialog.getByRole('button', { name: t.damagedConfirm }).click();
      if (broken === 'damaged') {
        await page.waitForFunction(() => !document.querySelector('[role=dialog] input[type=checkbox]').disabled);
        assert.deepEqual(await stored(page), []);
      } else {
        await dialog.getByText(t.storage).waitFor();
        assert.equal(await dialog.getByRole('checkbox').isDisabled(), true);
      }
    });
  });
}
