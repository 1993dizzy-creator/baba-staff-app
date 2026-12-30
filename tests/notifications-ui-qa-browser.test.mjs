// UI-QA A-D: the real notification center page: tabs with the refresh button, the work filter over a paged list, and the
// slim cards in KO/VI at 320, 390 and 1280 px. Deferred fake transport only. Needs PLAYWRIGHT_MODULE_PATH.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { unfoldExtraWork } from './helpers/unfold-extra-work.mjs';
import { notificationDetailText, notificationText } from '../lib/text/notifications.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const stubs = {
  '@/components/Container': 'module.exports=({children})=>require("react").createElement("main",{style:{padding:12,maxWidth:800,margin:"0 auto",fontFamily:"sans-serif"}},children);',
  '@/components/notifications/PushDeviceSettings': 'module.exports=()=>require("react").createElement("p",{"data-push-settings":""},"PUSH");',
  './NotificationRefreshButton.module.css': 'module.exports={button:"button"};',
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.qa.fetch(...args);',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.invalidateMonthlyAttendanceSummary=()=>{};',
};
const css = readFileSync('components/notifications/NotificationRefreshButton.module.css', 'utf8') + 'body{margin:0}';
const base = { severity: 'warning', status: 'open', firstObservedAt: '2026-12-30T12:10:00Z', lastObservedAt: '2026-12-30T12:10:00Z', resolvedAt: null, readAt: null };
const cards = {
  early: { ...base, id: 170, typeCode: 'attendance.early_leave_review', domain: 'attendance', titleKo: '조퇴 검토', titleVi: 'Xem xét về sớm', bodyKo: 'Uyen · 2026-12-30 · 200분\n조퇴 기록을 검토해 주세요.', bodyVi: 'Uyen · 2026-12-30 · 200 phút\nVui lòng xem xét lượt về sớm.',
    subjectType: 'attendance_record', subjectId: '3343', href: null, current: { kind: 'early_leave', minutes: 240 } },
  work: { ...base, id: 169, typeCode: 'payroll.extra_work_review', domain: 'payroll', titleKo: '추가근무 검토', titleVi: 'Duyệt làm thêm giờ', bodyKo: 'Nhung · 2026-12-29 · 112분\n추가근무를 승인하거나 거절해 주세요.', bodyVi: 'Nhung · 2026-12-29 · 112 phút\nVui lòng duyệt hoặc từ chối giờ làm thêm.',
    subjectType: 'attendance_record', subjectId: '3300', href: '/admin/payroll?month=2026-12' },
  stock: { ...base, id: 168, typeCode: 'inventory.low_stock', domain: 'inventory', titleKo: '재고 부족', titleVi: 'Tồn kho thấp', bodyKo: '진로\n알림 시 38 Chai · 기준 40 Chai', bodyVi: 'Jinro\nLúc thông báo 38 Chai · Mức tối thiểu 40 Chai',
    subjectType: 'inventory_item', subjectId: '21', href: '/inventory?itemId=21', current: { kind: 'low_stock', quantity: 40, threshold: 40, unit: 'Chai' } },
  supplier: { ...base, id: 167, typeCode: 'partner.supplier_payment_unconfirmed', domain: 'partner', severity: 'normal', titleKo: '거래처 결제 확인 필요', titleVi: 'Cần xác nhận thanh toán NCC',
    bodyKo: 'Wow Spirit · 알림 시 3건 · 잔액 1,953,000₫\n미납금 현황의 기타에서 결제를 확인해 주세요.', bodyVi: 'Wow Spirit · Lúc báo 3 phiếu · nợ 1,953,000₫\nVui lòng kiểm tra thanh toán ở mục Khác của công nợ.',
    subjectType: 'ledger_party', subjectId: '3', href: '/admin/ledger/payables', current: { kind: 'supplier_payment', count: 4, amount: 2953000 } },
  keeping: { ...base, id: 166, typeCode: 'bar.keeping_expiry', domain: 'bar', severity: 'normal', titleKo: 'BAR 키핑 만료 확인', titleVi: 'Kiểm tra hạn lưu giữ tại BAR', bodyKo: '조니워커 블랙 · 2026-10-18\n키핑 만료일을 확인해 주세요.', bodyVi: 'Johnnie Walker Black · 2026-10-18\nVui lòng kiểm tra hạn lưu giữ.',
    subjectType: 'bar_keeping', subjectId: '6', href: '/bar/keeping/6', check: null, checkVersion: 'a'.repeat(32), customerName: 'Mr.UngJe' },
};
const plain = (id, domain, extra = {}) => ({ ...base, id, typeCode: `${domain}.qa_test`, domain, titleKo: `QA ${id}`, titleVi: `QA ${id}`, bodyKo: 'x', bodyVi: 'x', subjectType: null, subjectId: null, href: null, ...extra });
const review = { attendanceRecordId: 3300, userId: 301, name: 'Nhung', month: '2026-12', businessDate: '2026-12-29', checkInAt: '2026-12-29T08:55:00Z', checkOutAt: '2026-12-29T17:52:00Z', actualMinutes: 537,
  scheduleStartTime: '16:00', scheduleEndTime: '23:00', scheduledMinutes: 420, candidateMinutes: 112, candidateAmount: 50000, status: 'review_required', sourceHash: 'a'.repeat(64), decisionId: null, previousDecision: null, paid: false };

async function reply(page, part, body, { status = 200, method = 'GET' } = {}) {
  await page.waitForFunction(([part, method]) => window.qa.requests.some(r => !r.done && r.url.includes(part) && (r.init?.method ?? 'GET') === method), [part, method]);
  return page.evaluate(([part, body, status, method]) => {
    const r = window.qa.requests.find(r => !r.done && r.url.includes(part) && (r.init?.method ?? 'GET') === method); r.done = true;
    r.resolve(Response.json(body, { status })); return r.url;
  }, [part, body, status, method]);
}
const list = (page, items, nextBeforeId = null) => reply(page, '/api/notifications?', { ok: true, available: true, items, nextBeforeId });
async function start(page, { lang = 'ko', width = 390 } = {}) {
  await page.setViewportSize({ width, height: 800 }); await page.reload(); await page.evaluate(unfoldExtraWork);
  await page.evaluate(lang => {
    const Real = Date; window.Date = class extends Real { constructor(...args) { super(...(args.length ? args : ['2026-12-30T13:00:00Z'])); } static now() { return Real.parse('2026-12-30T13:00:00Z'); } };
    localStorage.setItem('baba_user', JSON.stringify({ id: 1, role: 'owner' }));
    window.qa.lang = lang; window.qa.pathname = '/notifications'; window.qa.pushed = []; window.qa.router.push = href => window.qa.pushed.push(href); window.fetch = window.qa.fetch; window.mount();
  }, lang);
}
const lists = page => page.evaluate(() => window.qa.requests.filter(r => r.url.startsWith('/api/notifications?')).map(r => r.url));
const ids = page => page.locator('[data-notification-id]').evaluateAll(nodes => nodes.map(n => Number(n.dataset.notificationId)));
const works = page => page.locator('[data-notification-works]');

test('KO/VI at 320, 390 and 1280 px: no visible title, tabs with the refresh button, nine works, slim cards', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs, { css });
  const { page } = fixture, shots = process.env.KEEPING_EXPIRY_SCREENSHOTS;
  try {
    if (shots) mkdirSync(shots, { recursive: true });
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const ko = lang === 'ko', t = notificationText[lang];
      await start(page, { lang, width });
      await list(page, Object.values(cards));
      await reply(page, '/part-time-extra-work', { ok: true, reviews: [review] });
      await page.locator('[data-extra-work-approve]').waitFor();
      if (shots) await page.screenshot({ path: `${shots}/ui-qa-${lang}-${width}.png` });
      const title = await page.getByRole('heading', { level: 1 }).boundingBox();
      assert.ok(title.width <= 1 && title.height <= 1, 'the name of the page is only for assistive technology');
      assert.equal(await page.locator('[data-push-settings]').count(), 1);
      const tabs = await page.getByRole('navigation').boundingBox(), refresh = await page.getByRole('button', { name: t.refresh, exact: true }).boundingBox();
      assert.ok(refresh.x >= tabs.x + tabs.width && refresh.y >= tabs.y - 1 && refresh.y + refresh.height <= tabs.y + tabs.height + 1, 'beside the tabs');
      assert.equal(await page.getByRole('navigation').locator('[aria-pressed=true]').innerText(), t.tabs.open);
      assert.deepEqual(await works(page).getByRole('button').allInnerTexts(), Object.values(t.works));
      assert.deepEqual(await works(page).locator('[aria-pressed=true]').allInnerTexts(), [t.works.all]);
      assert.equal(await page.getByRole('group', { name: t.workFilter }).locator('svg').count(), 9);
      for (const { height, width: w } of await works(page).getByRole('button').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().toJSON()))) assert.ok(height >= 44 && w >= 44);
      const text = id => page.locator(`[data-notification-id="${id}"]`).evaluate(n => [n.querySelector('[data-notification-title]').innerText, n.querySelector('[data-notification-detail]').innerText]);
      assert.deepEqual(await text(170), ko ? ['근태 - 조퇴 판정 검토', 'Uyen · 12/30 · 조퇴 4시간'] : ['Chấm công - Xét duyệt về sớm', 'Uyen · 30/12 · Về sớm 4 giờ']);
      assert.deepEqual(await text(168), ko ? ['재고 - 재고 부족', '진로 · 부족 기준 40병 / 현재 40병'] : ['Tồn kho - Tồn kho thấp', 'Jinro · Mức tối thiểu 40 Chai / hiện có 40 Chai']);
      assert.deepEqual(await text(167), ko ? ['거래처 - 결제 미확인', 'Wow Spirit · 4건 · 2,953,000₫'] : ['NCC - Chưa xác nhận thanh toán', 'Wow Spirit · 4 phiếu · 2,953,000₫']);
      assert.deepEqual(await page.locator('[data-notification-basis]').allInnerTexts(), [ko ? '입고 후 24시간 경과 기준' : 'Tính sau 24 giờ kể từ khi nhập hàng'], 'four due now, three when it was opened: the rule is named');
      assert.deepEqual(await text(166), ko ? ['BAR - Mr.UngJe', '조니워커 블랙 · 26-10-18 · 만료'] : ['BAR - Mr.UngJe', 'Johnnie Walker Black · 18/10/2026 · Đã hết hạn']);
      assert.equal(await page.locator('[data-extra-work-direct] > span').first().innerText(), ko ? 'Nhung · 15:55~00:52\n12/29 · 추가근무 +1시간 52분' : 'Nhung · 15:55~00:52\n29/12 · Làm thêm +1 giờ 52 phút');
      assert.equal(await page.locator('[data-extra-work-direct] svg').count(), 0, 'no arrow');
      for (const button of [page.locator('[data-extra-work-approve]'), page.locator('[data-extra-work-reject]'), page.getByRole('button', { name: new RegExp(`^${notificationDetailText[lang].keeping.confirm}: `) })]) {
        const touch = await button.boundingBox(), face = await button.locator('span').boundingBox();
        assert.ok(touch.height >= 44 && touch.width >= 44 && face.height <= 32, `${lang} ${width} ${JSON.stringify([touch, face])}`);
        // Its whole target answers, also outside the visible face.
        assert.ok(await button.evaluate((n, y) => { const r = n.getBoundingClientRect(); return n.contains(document.elementFromPoint(r.x + r.width / 2, r.y + y)); }, 2));
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${lang} ${width} overflow`);
      await page.locator('[data-notification-id="167"]').getByRole('button').click();
      await reply(page, '/api/notifications/read', { ok: true, available: true }, { method: 'POST' });
      await page.waitForFunction(() => window.qa.pushed.length === 1);
      assert.deepEqual(await page.evaluate(() => window.qa.pushed), ['/admin/ledger/entries?payableParty=3']);
      assert.equal((await lists(page)).length, 1);
    }
  } finally { await fixture.close(); }
});

test('work filter with the tabs: loaded cards at once, further pages only when needed, and "none" only at the end of the list', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs, { css });
  const { page } = fixture; const t = notificationText.ko;
  const choose = name => works(page).getByRole('button', { name: name === 'all' ? t.allWorks : t.works[name], exact: true }).click();
  try {
    await start(page);
    await list(page, [plain(100, 'ledger'), plain(99, 'inventory'), plain(98, 'later')], 98);
    await page.locator('[data-notification-id="100"]').waitFor();
    await choose('inventory');
    assert.deepEqual(await ids(page), [99]);
    await choose('settings');
    assert.deepEqual(await ids(page), [98], 'an unknown kind of notification is still somewhere');
    assert.equal((await lists(page)).length, 1, 'nothing is read for what is there');
    // Not on the first page: the next pages of the same list, one after the other, until it is found.
    await choose('partner');
    assert.equal(await page.getByText(t.empty, { exact: true }).count(), 0);
    assert.match(await list(page, [plain(97, 'bar')], 97), /filter=open&before=98$/);
    assert.match(await list(page, [plain(96, 'partner'), plain(95, 'bar')], 95), /filter=open&before=97$/);
    await page.locator('[data-notification-id="96"]').waitFor();
    assert.deepEqual(await ids(page), [96]);
    assert.equal((await lists(page)).length, 3);
    await choose('bar'); assert.deepEqual(await ids(page), [97, 95]);
    // At most five pages for one choice; until the end is known the page does not say that there is none.
    await choose('store');
    for (const [id, next] of [[94, 94], [93, 93], [92, 92], [91, 91], [90, 90]]) await list(page, [plain(id, 'ledger')], next);
    await page.getByText(t.emptyLoaded, { exact: true }).waitFor();
    assert.equal(await page.getByText(t.empty, { exact: true }).count(), 0);
    assert.equal((await lists(page)).length, 8);
    await page.getByRole('button', { name: t.loadMore, exact: true }).click();
    await list(page, [plain(89, 'ledger')], null);
    await page.getByText(t.empty, { exact: true }).waitFor();
    await choose('all');
    assert.deepEqual(await ids(page), [100, 99, 98, 97, 96, 95, 94, 93, 92, 91, 90, 89], 'nothing is missing');
    // A failed page is an error, not an empty work; what was found before it stays.
    await choose('ledger');
    await page.getByRole('navigation').getByRole('button', { name: t.tabs.resolved, exact: true }).click();
    assert.match(await list(page, [plain(80, 'bar', { status: 'resolved' })], 80), /filter=resolved$/);
    assert.equal(await works(page).locator('[aria-pressed=true]').innerText(), t.works.ledger, 'the work stays chosen');
    await page.getByText(t.emptyLoaded, { exact: true }).waitFor();
    await page.getByRole('button', { name: t.loadMore, exact: true }).click();
    await reply(page, '/api/notifications?', { ok: false }, { status: 500 });
    await page.getByRole('alert').getByText(t.error).waitFor();
    assert.equal(await page.getByText(t.empty, { exact: true }).count(), 0);
    await page.getByRole('button', { name: t.loadMore, exact: true }).click();
    await list(page, [plain(79, 'ledger', { status: 'resolved' })], null);
    await page.locator('[data-notification-id="79"]').waitFor();
    assert.deepEqual(await ids(page), [79]);
  } finally { await fixture.close(); }
});
