// KEEPING-01: keeping cards of the notification center on the real page: the customer as the title, the confirmation on
// the card and the link to the keeping. Deferred fake transport only. Needs PLAYWRIGHT_MODULE_PATH.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import test from 'node:test';
import { maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { notificationDetailText } from '../lib/text/notifications.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const stubs = {
  '@/components/Container': 'module.exports=({children})=>require("react").createElement("main",{style:{padding:12,maxWidth:720,margin:"0 auto",fontFamily:"sans-serif"}},children);',
  '@/components/notifications/PushDeviceSettings': 'module.exports=()=>null;',
  '@/components/notifications/NotificationRefreshButton': 'exports.NotificationRefreshButton=props=>require("react").createElement("button",props,"R");',
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.qa.fetch(...args);',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.invalidateMonthlyAttendanceSummary=()=>{};',
};
const day = offset => new Date(Date.now() + 7 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10);
const V = id => String(id).padStart(32, 'a');
const keeping = (id, offset, extra = {}) => ({ id, typeCode: 'bar.keeping_expiry', domain: 'bar', severity: 'normal', status: 'open', titleKo: 'BAR 키핑 만료 확인', titleVi: 'Kiểm tra hạn lưu giữ tại BAR',
  bodyKo: `QA Gin ${id} · ${offset === null ? '-' : day(offset)}\n키핑 만료일을 확인해 주세요.`, bodyVi: `QA Gin ${id} · ${offset === null ? '-' : day(offset)}\nVui lòng kiểm tra hạn lưu giữ.`,
  subjectType: 'bar_keeping', subjectId: String(id), href: `/bar/keeping/${id}`, firstObservedAt: '2026-12-29T20:17:00Z', lastObservedAt: '2026-12-29T20:17:00Z', resolvedAt: null, readAt: null, check: null,
  customerName: `QA 손님 ${id}`, checkVersion: offset === null ? null : V(id), ...extra });
async function reply(page, part, body, { status = 200, method = 'GET', fail = false } = {}) {
  await page.waitForFunction(([part, method]) => window.qa.requests.some(r => !r.done && r.url.includes(part) && (r.init?.method ?? 'GET') === method), [part, method]);
  await page.evaluate(([part, body, status, method, fail]) => {
    const r = window.qa.requests.find(r => !r.done && r.url.includes(part) && (r.init?.method ?? 'GET') === method); r.done = true;
    if (fail) r.reject(new TypeError('network')); else r.resolve(Response.json(body, { status }));
  }, [part, body, status, method, fail]);
}
const list = (page, items) => reply(page, '/api/notifications?', { ok: true, available: true, items, nextBeforeId: null });
async function refreshed(page, items) {
  await reply(page, '/api/notifications/summary', { ok: true, available: true, unreadCount: 0, openCount: items.length }); await list(page, items);
}
async function open(page, { lang, width, items, role = 'owner' }) {
  await page.setViewportSize({ width, height: 760 }); await page.reload();
  await page.evaluate(([lang, role]) => {
    localStorage.setItem('baba_user', JSON.stringify({ id: 1, role, part: 'bar' }));
    window.qa.lang = lang; window.qa.pathname = '/notifications'; window.qa.pushed = []; window.qa.router.push = href => window.qa.pushed.push(href);
    window.fetch = window.qa.fetch; window.mount();
  }, [lang, role]);
  await list(page, items);
}
const card = (page, id) => page.locator(`[data-notification-id="${id}"]`);
const posts = page => page.evaluate(() => window.qa.requests.filter(r => r.init?.method === 'POST').map(r => [r.url, JSON.parse(r.init.body)]));
const pushed = page => page.evaluate(() => window.qa.pushed);

test('KO/VI: the customer as the title, a separate confirmation, the history, and every other answer keeps the card', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/notifications/page.tsx', stubs);
  const { page } = fixture, shots = process.env.KEEPING_EXPIRY_SCREENSHOTS;
  try {
    if (shots) mkdirSync(shots, { recursive: true });
    for (const lang of ['ko', 'vi']) for (const width of [320, 390]) {
      const ko = lang === 'ko', t = notificationDetailText[lang];
      const items = [keeping(1, -11, { customerName: 'Nguyễn Hoàng Phương Khánh Linh 아주 긴 손님 이름 QA' }), keeping(2, 5), keeping(3, null), keeping(4, 2, { customerName: undefined })];
      await open(page, { lang, width, items, role: 'leader' });
      await card(page, 1).waitFor();
      if (shots) await page.screenshot({ path: `${shots}/center-${lang}-${width}.png` });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${lang} ${width}`);
      const text = id => card(page, id).innerText();
      assert.match(await text(1), /Nguyễn Hoàng Phương/); assert.match(await text(1), ko ? /만료/ : /Đã hết hạn/); assert.match(await text(2), /QA 손님 2[\s\S]*QA Gin 2/);
      if (ko) { assert.ok(!(await text(2)).includes('BAR - 키핑 만료')); assert.ok((await text(4)).includes('BAR - 키핑 만료'), 'no name read: the type'); }
      const confirm = id => card(page, id).getByRole('button', { name: new RegExp(`^${t.keeping.confirm}: `) });
      assert.deepEqual([await confirm(1).count(), await confirm(2).count(), await confirm(3).count(), await confirm(4).count()], [1, 1, 0, 1], 'none without a usable date');
      assert.match(await text(2), /BAR - QA 손님 2/);
      assert.ok((await card(page, 1).boundingBox()).height < 114, 'a long name takes two lines at most');
      const slim = (await card(page, 2).boundingBox()).height; assert.ok(slim <= (width === 320 ? (ko ? 96 : 114) : 86), `two slim lines ${lang} ${width} ${slim}`);
      const size = await confirm(1).boundingBox(); assert.ok(size.height >= 44 && size.width >= 44 && size.x + size.width <= width, JSON.stringify(size));

      await confirm(1).evaluate(b => { b.click(); b.click(); });
      assert.deepEqual(await posts(page), [['/api/notifications/check', { id: 1, typeCode: 'bar.keeping_expiry', version: V(1) }]]);
      assert.deepEqual(await pushed(page), [], 'confirming does not open the keeping');
      await reply(page, '/api/notifications/check', { ok: true, available: true, already: false, check: { at: '2026-12-30T03:00:00Z', by: 'QA Lead' } }, { method: 'POST' });
      await page.getByText(t.keeping.saved).waitFor();
      await refreshed(page, items.slice(1)); await card(page, 1).waitFor({ state: 'detached' });
      assert.equal(await page.locator('[role=dialog]').count(), 0);

      for (const [body, extra, message] of [[{ ok: false, code: 'VERSION_CONFLICT' }, { status: 409 }, t.changed], [{ ok: false, code: 'ALREADY_RESOLVED' }, { status: 409 }, t.ended],
        [{ ok: false, code: 'FORBIDDEN' }, { status: 403 }, t.forbidden], [{ ok: true, available: false }, {}, t.failed], [null, { fail: true }, t.unknown]]) {
        await confirm(2).click(); await reply(page, '/api/notifications/check', body, { method: 'POST', ...extra });
        await page.getByRole('alert').filter({ hasText: message }).waitFor(); await refreshed(page, items.slice(1));
        assert.equal(await confirm(2).count(), 1, message);
      }
      await card(page, 2).getByRole('button').last().click(); await reply(page, '/api/notifications/read', { ok: true, available: true }, { method: 'POST' }); await page.waitForFunction(() => window.qa.pushed.length); assert.deepEqual(await pushed(page), ['/bar/keeping/2'], 'the existing link opens the keeping');

      await page.getByRole('button', { name: ko ? '전체' : 'Tất cả', exact: true }).click();
      await list(page, [keeping(1, -11, { status: 'resolved', check: { at: '2026-12-30T03:00:00Z', by: 'QA Lead' } }), keeping(5, 1, { status: 'resolved', resolvedAt: '2026-12-29T21:00:00Z', customerName: undefined, checkVersion: null })]);
      await card(page, 5).waitFor();
      assert.match(await card(page, 1).locator('[data-notification-check]').innerText(), /QA Lead/); assert.equal(await confirm(1).count(), 0); assert.equal(await confirm(5).count(), 0);
      if (shots) await page.screenshot({ path: `${shots}/center-${lang}-${width}-history.png` });
    }
  } finally { await fixture.close(); }
});
