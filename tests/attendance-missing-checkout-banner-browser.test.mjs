// BABA-NOTIFICATION-10E-UI-SLIM: the missing check-out records of the attendance banner, on the real page in a browser.
// Deferred fake transport only (no server, no database). Needs PLAYWRIGHT_MODULE_PATH. Captures: a new folder per run.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { assertNameMarks, attendanceStubs, maintenanceFixture } from './non-ledger-maintenance-browser.mjs';
import { attendanceText } from '../lib/text/attendance.ts';

const options = { skip: !process.env.PLAYWRIGHT_MODULE_PATH };
const css = readFileSync('components/work-banner/WorkBanner.module.css', 'utf8');
const ADMIN = '/api/attendance/admin';
const stubs = { ...attendanceStubs,
  '@/lib/auth/client-session': 'exports.attendanceFetch=(...args)=>window.qa.fetch(...args);',
  '@/lib/supabase/auth': 'exports.getUser=()=>JSON.parse(localStorage.getItem("baba_user"));exports.isAdmin=(user=exports.getUser())=>["owner","master"].includes(user?.role);',
  '@/lib/common/business-time': 'exports.getBusinessDate=()=>"2026-12-24";exports.formatVietnamTime=iso=>iso?new Date(Date.parse(iso)+7*36e5).toISOString().slice(11,16):"-";',
  '@/components/attendance/AttendanceBonusProgressBadge': 'module.exports=()=>null;',
  '@/components/attendance/useMonthlyAttendanceSummary': 'exports.useMonthlyAttendanceSummary=()=>new Map();exports.invalidateMonthlyAttendanceSummary=()=>{};',
};
const record = (id, user, extra = {}) => ({ id, user_id: id + 100, work_date: '2026-12-22', check_in_at: '2026-12-22T09:05:00Z', auto_close_at: '2026-12-22T18:00:00Z',
  user: user && { id: id + 100, username: 'qa', is_active: true, ...user }, ...extra });
const records = [record(1, { name: 'QA Cô' }), record(2, { name: 'QA Nguyễn Thị Hoàng Phương Uyên Trâm' }), record(3, { name: 'QA Inactive', is_active: false }), record(4, null)];
const early = { ...record(9, { name: 'QA Early' }), rawEarlyLeaveMinutes: 23, effectiveEarlyLeaveMinutes: 13, effectiveScheduleStart: '16:00', effectiveScheduleEnd: '01:00',
  actualCheckOutAt: '2026-12-22T17:35:00Z', peerAverageCheckOutAt: '2026-12-22T17:55:00Z' };

async function answer(page, path, data, { status = 200, method = 'GET' } = {}) {
  await page.waitForFunction(([path, method]) => window.qa.requests.some(r => !r.done && r.url.startsWith(path) && (r.init?.method ?? 'GET') === method), [path, method]);
  await page.evaluate(([path, method, data, status]) => {
    const r = window.qa.requests.find(r => !r.done && r.url.startsWith(path) && (r.init?.method ?? 'GET') === method);
    r.done = true; r.resolve(Response.json(data, { status }));
  }, [path, method, data, status]);
}
async function reads(page, rows, earlyRows = []) {
  await answer(page, ADMIN, { ok: true, unresolvedOpenRecords: rows, earlyLeaveReviewRecords: earlyRows });
  await answer(page, '/api/attendance/users', { ok: true, users: [] });
  await answer(page, '/api/attendance/records', { ok: true, records: [] });
}
async function open(page, lang, width, rows = records, earlyRows = []) {
  await page.setViewportSize({ width, height: 900 });
  await page.reload();
  await page.evaluate(lang => {
    localStorage.setItem('baba_user', JSON.stringify({ id: 9, role: 'owner' }));
    window.qa.lang = lang; window.qa.query = 'month=2026-12'; window.qa.pushed = []; window.qa.router.push = url => window.qa.pushed.push(url);
    window.fetch = window.qa.fetch; window.mount();
  }, lang);
  await reads(page, rows, earlyRows);
  const banner = page.locator('[data-work-banner="pending"]');
  await banner.waitFor();
  assert.equal(await banner.getByText('QA Cô', { exact: true }).isVisible(), false, 'collapsed as before');
  await banner.locator('button[aria-expanded=false]').click();
  return banner;
}
const posts = page => page.evaluate(() => window.qa.requests.filter(r => r.init?.method === 'POST').map(r => [r.url, JSON.parse(r.init.body)]));

test('KO/VI at 320, 390 and 1280 px: information left, buttons right, nothing cut, overlapping or scrolling', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/admin/payroll/attendance/page.tsx', stubs, { css });
  const { page } = fixture;
  try {
    mkdirSync('.local', { recursive: true });
    const shots = mkdtempSync('.local/attendance-banner-');
    const seen = [];
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      const banner = await open(page, lang, width, records, [early]);
      await banner.screenshot({ path: `${shots}/${lang}-${width}.png` });
      const t = attendanceText[lang];
      seen.push([`${lang} ${width}`, await banner.evaluate((node, texts) => {
        // A record is the bordered element around a button that also holds the work date, in any layout.
        const own = [...node.querySelectorAll('button')].filter(b => texts.includes(b.textContent.trim()) && !b.closest('[aria-busy]'));
        const cardOf = b => { let n = b.parentElement; while (!n.querySelector('time') || !n.style.border) n = n.parentElement; return n; };
        const box = n => { const r = n.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom,
          cut: getComputedStyle(n).display !== 'inline' && n.scrollWidth > n.clientWidth + 1 }; };
        return { overflow: document.documentElement.scrollWidth > innerWidth, cards: [...new Set(own.map(cardOf))].map(card => ({ card: box(card), text: card.innerText,
          buttons: [...card.querySelectorAll('button')].map(b => ({ ...box(b), label: b.textContent.trim() })),
          info: [...card.querySelectorAll('span, time')].filter(n => !n.children.length).map(box) })) };
      }, [t.unresolvedOpenRecordDetailButton, t.unresolvedOpenRecordAutoButton, t.orphanRecordDeleteButton])]);
    }
    console.log(JSON.stringify(seen.map(([at, s]) => [at, s.cards.map(c => Math.round(c.card.bottom - c.card.top))])));
    for (const [at, state] of seen) {
      const t = attendanceText[at.slice(0, 2)];
      assert.equal(state.overflow, false, at);
      assert.deepEqual(state.cards.map(c => c.buttons.map(b => b.label)),
        [...Array(3).fill([t.unresolvedOpenRecordDetailButton, t.unresolvedOpenRecordAutoButton]), [t.orphanRecordDeleteButton]], at);
      for (const { card, text, buttons, info } of state.cards) {
        assert.match(text, /2026-12-22/);
        assert.match(text, /16:05/);
        if (buttons.length === 2) assert.ok(text.includes(t.unresolvedOpenRecordAutoTarget.replace('{time}', '01:00')), 'the planned check-out as before');
        for (const b of buttons) {
          assert.ok(!b.cut && b.left >= card.left && b.right <= card.right && b.bottom <= card.bottom, `${at} ${b.label}`);
          for (const i of info) assert.ok(!i.cut && i.right <= b.left, `${at} the information stays left of the buttons`);
        }
        if (buttons.length === 2) assert.ok(buttons[0].bottom <= buttons[1].top || buttons[0].right <= buttons[1].left, `${at} buttons apart`);
      }
    }
  } finally { await fixture.close(); }
});

test('detail, automatic correction and orphan deletion: same confirmation, request, refusal and refresh', options, async () => {
  const fixture = await maintenanceFixture('app/(protected)/admin/payroll/attendance/page.tsx', stubs, { css });
  const { page } = fixture; const t = attendanceText.ko;
  const said = []; let accept = false;
  page.on('dialog', d => { said.push([d.type(), d.message()]); void (accept ? d.accept() : d.dismiss()); });
  try {
    const banner = await open(page, 'ko', 320);
    const button = (label, n = 0) => banner.getByRole('button', { name: label, exact: true }).nth(n);
    await button(t.unresolvedOpenRecordDetailButton).click();
    assert.deepEqual(await page.evaluate(() => window.qa.pushed), ['/admin/payroll/attendance/101?month=2026-12&date=2026-12-22']);
    const ask = t.unresolvedOpenRecordAutoConfirm.replace('{time}', '01:00');
    await button(t.unresolvedOpenRecordAutoButton).click();
    assert.deepEqual([said, await posts(page)], [[['confirm', ask]], []], 'declined: nothing is sent');

    accept = true;
    await button(t.unresolvedOpenRecordAutoButton).evaluate(b => { b.click(); b.click(); });
    assert.deepEqual(await posts(page), [[ADMIN, { action: 'auto_close_missing_checkout', attendance_id: 1, user_id: 101, work_date: '2026-12-22', lang: 'ko' }]]);
    assert.equal(await button(t.unresolvedOpenRecordAutoProcessing).isDisabled(), true);
    await button(t.unresolvedOpenRecordAutoButton).click();
    assert.equal((await posts(page)).length, 1, 'another record waits for the answer');
    await answer(page, ADMIN, { ok: false, message: 'QA refused' }, { status: 409, method: 'POST' });
    await button(t.unresolvedOpenRecordAutoButton, 2).waitFor();
    assert.deepEqual(said.at(-1), ['alert', 'QA refused']);
    assert.equal(await banner.getByText('QA Cô', { exact: true }).count(), 1, 'a refused record stays');

    await button(t.unresolvedOpenRecordAutoButton).click();
    await answer(page, ADMIN, { ok: true }, { method: 'POST' });
    await reads(page, records.slice(1));
    await page.waitForFunction(() => !document.body.innerText.includes('QA Cô')
      && ![...document.querySelectorAll('button')].find(b => b.textContent.trim() === '›').disabled);

    await button(t.orphanRecordDeleteButton).click();
    assert.deepEqual([said.at(-1), (await posts(page)).at(-1)[1]], [['confirm', t.orphanRecordDeleteConfirm],
      { action: 'delete_orphan_record', attendance_id: 4, user_id: 104, work_date: '2026-12-22', lang: 'ko' }]);
  } finally { await fixture.close(); }
});

test('same-named employees keep one label in the list and in the review of someone outside the month, KO/VI at 320, 390 and 1280 px', options, async () => {
  const real = { ...stubs }; delete real['@/components/employee/EmployeeNameWithLevel'];
  const fixture = await maintenanceFixture('app/(protected)/admin/payroll/attendance/page.tsx', real, { css: css + '*{box-sizing:border-box}' });
  const { page } = fixture, long = 'Nguyễn Hoàng Phương Trinh Bảo';
  const row = (id, name) => ({ id, name, username: `u${id}`, role: 'staff', part: 'hall', is_active: true, birth_date: '2000-01-02', levelInfo: { eligible: true, level: 2 } });
  const users = [row(30, 'giang'), row(33, 'giang'), row(41, 'An'), row(51, long), row(52, long), row(61, 'Tú'), row(70, 'Nhon')];
  const displayNames = { 30: 'giang (Nguyễn)', 33: 'giang (Hà)', 41: 'An (Lê Văn An)', 42: 'An (Lê Thị An)', 51: `${long} (Nguyễn)`, 52: `${long} (Trần)`, 61: 'Tú (#61)' };
  try {
    mkdirSync('.local/employee-display-ux-fix02/shots', { recursive: true });
    for (const lang of ['ko', 'vi']) for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: 900 }); await page.reload();
      await page.evaluate((lang) => { localStorage.setItem('baba_user', JSON.stringify({ id: 9, role: 'owner' })); window.qa.lang = lang; window.qa.query = 'month=2026-12'; window.fetch = window.qa.fetch; window.mount(); }, lang);
      await answer(page, ADMIN, { ok: true, unresolvedOpenRecords: [{ ...record(1, { name: 'An', is_active: false }), user_id: 42 }], earlyLeaveReviewRecords: [{ ...early, user_id: 30 }] });
      await answer(page, '/api/attendance/users', { ok: true, users, displayNames });
      await answer(page, '/api/attendance/records', { ok: true, records: [] });
      const banner = page.locator('[data-work-banner="pending"]'); await banner.locator('button[aria-expanded=false]').click();
      await banner.getByText('giang (Nguyễn)', { exact: true }).waitFor(); assert.match(await banner.innerText(), /An \(Lê Thị An\) · /);
      await assertNameMarks(page, Object.values(displayNames), `${lang} ${width}`); // never the age of an ordinary name
      const list = await page.locator('#root').innerText();
      for (const { id, name } of users) assert.match(list, new RegExp(`${(displayNames[id] ?? name).replace(/[()]/g, '\\$&')} \\(\\d+\\)`), `${lang} ${width}: the label, then the age`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `${lang} ${width}`);
      assert.equal(await page.evaluate(() => [...document.querySelectorAll('button[aria-expanded] span')].some((n) => /\(\d+\)$/.test(n.textContent) && n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).display !== 'inline')), false, 'no label is cut');
      assert.equal(await page.evaluate(() => window.qa.requests.length), 3, 'the same three reads');
      await page.screenshot({ path: `.local/employee-display-ux-fix02/shots/attendance-list-${lang}-${width}.png`, fullPage: true });
    }
  } finally { await fixture.close(); }
});
