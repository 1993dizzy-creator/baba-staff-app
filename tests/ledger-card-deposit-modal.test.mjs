import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';

// 장부 내역 추가 › 수입 › 💳 카드입금: 공통 CardDepositForm(입력·미리보기·저장)과 모달/카드정산 페이지 연결.
const require = createRequire(import.meta.url);
const h = React.createElement;
const formPath = 'app/(protected)/admin/ledger/card-settlements/CardDepositForm.tsx';
const entriesPath = 'app/(protected)/admin/ledger/entries/page.tsx';
const verificationCode = ts.transpileModule(readFileSync('lib/ledger/verification-draft.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const cardStorageKey = 'ledger-verification:2:card';
const cardPath = 'app/(protected)/admin/ledger/card-settlements/page.tsx';

// Renders the real component with seeded useState slots; effects are captured, never run automatically.
function formFixture({ states = {}, lang = 'ko', sources = null, sourcesError = null, saving = false, fetcher = () => { throw new Error('Unexpected network request'); }, onCreated = () => {}, shared = new Map(), actor = { id: 2, scope: "1" } } = {}) {
  let index = 0; const updates = [], calls = [], effects = [], elements = [];
  const react = { ...React,
    useState(initial) { const slot = index++; const value = Object.hasOwn(states, slot) ? states[slot] : typeof initial === 'function' ? initial() : initial; return [value, next => updates.push({ slot, value: next })]; },
    useEffect(callback) { effects.push(callback); }, useRef(initial) { return { current: initial }; } };
  const runtime = require('react/jsx-runtime');
  const tracked = { ...runtime, ...Object.fromEntries(['jsx', 'jsxs'].map(name => [name, (type, props, ...rest) => { elements.push({ type, props }); return runtime[name](type, props, ...rest); }])) };
  const storage = new Map();
  const storageApi = map => ({ getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) });
  const session = storageApi(storage), local = storageApi(shared);
  const draftModule = { exports: {} };
  const cache = { ...local, getItem: key => key === "baba_user" ? JSON.stringify({ id: actor.id }) : local.getItem(key) };
  new Function('require', 'exports', 'sessionStorage', 'localStorage', verificationCode)(
    () => ({ readWorkBannerScope: () => actor.scope }), draftModule.exports, session, cache);
  const deps = {
    react, 'react/jsx-runtime': tracked,
    '@/components/bar/keeping/KeepingUi': { BarField: ({ children, label }) => h('label', null, label, children({ id: 'field' })), keepingInputStyle: {} },
    '@/lib/ledger/card-fee-policy': require('../lib/ledger/card-fee-policy.ts'),
    '@/lib/ledger/manual-entry-amount': require('../lib/ledger/manual-entry-amount.ts'),
    '@/lib/common/business-time': require('../lib/common/business-time.ts'),
    '@/lib/ledger/card-deposit-verification': require('../lib/ledger/card-deposit-verification.ts'),
    '@/lib/ledger/verification-draft': draftModule.exports,
    './card-settlements.module.css': { default: new Proxy({}, { get: (_, key) => String(key) }) },
  };
  const loaded = { exports: {} };
  const code = ts.transpileModule(readFileSync(formPath, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  new Function('require', 'module', 'exports', 'fetch', 'sessionStorage', code)(name => { assert.ok(name in deps, `Unexpected dependency ${name}`); return deps[name]; }, loaded, loaded.exports, (url, options) => { calls.push({ url: String(url), options }); return fetcher(String(url), options); }, session);
  const form = loaded.exports;
  const savingUpdates = [];
  let draft;
  // Hook order: 0 depositAt, 1 amount, 2 memo, 3 error.
  const Harness = () => {
    draft = form.useCardDepositDraft({ lang, sources, saving, setSaving: value => savingUpdates.push(value), onCreated });
    return h(form.CardDepositFields, { lang, draft, sources, sourcesError, disabled: saving });
  };
  const html = renderToStaticMarkup(h(Harness));
  return { html, draft, form, updates, calls, effects, elements, savingUpdates, storage, shared };
}
const sale = (id, date, outstanding, amount = outstanding) => ({ id, business_date: date, amount, allocatedGrossAmount: amount - outstanding, outstandingGrossAmount: outstanding });
const sources = (sales, autoFeeMonths = []) => ({ month: '2026-09', sales, autoFeeMonths });

test('historical deposit requires an explicit second submit against the reviewed allocation', async () => {
  const preview = { status:'preview', previewToken:'a'.repeat(64), changes:[{
    reconciliationId:null, depositDate:'2026-12-07', depositAmount:10000, before:[],
    after:[{transactionId:6167,allocatedAmount:10000,sourceType:'manual'}],
  }] };
  const inputs = { 0:'2026-12-07T12:00', 1:'10000', 2:'Statement', 4:'Missing deposit' };
  const data = { ...sources([]), latestActiveDepositDate:'2026-12-08' };
  const initial = formFixture({ sources:data, states:inputs, fetcher:() => Response.json({ result:preview }) });
  assert.equal(initial.draft.canSubmit,true);
  assert.equal(initial.draft.submitLabel,initial.form.cardDepositText.ko.previewReplay);
  await initial.draft.submit();
  assert.equal(initial.calls[0].url,'/api/admin/ledger/card-settlements/replay');
  assert.equal(JSON.parse(initial.calls[0].options.body).previewToken,undefined);
  const reviewed = initial.updates.find(update => update.slot === 5).value;
  const explicit = formFixture({ sources:data, states:{...inputs,5:reviewed},
    fetcher:() => Response.json({ result:{ status:'created',allocations:preview.changes[0].after } }) });
  assert.match(explicit.html,/#6167/);
  assert.equal(explicit.draft.submitLabel,explicit.form.cardDepositText.ko.applyReplay);
  await explicit.draft.submit();
  assert.equal(JSON.parse(explicit.calls[0].options.body).previewToken,preview.previewToken);
  const changed = formFixture({ sources:data, states:{...inputs,1:'20000',5:reviewed} });
  assert.equal(changed.draft.preview,null);
});

test('card deposit fields format the amount and preview FIFO allocation of exactly the deposit', () => {
  const data = sources([sale(16, '2026-09-16', 900), sale(15, '2026-09-15', 14_606_200), sale(14, '2026-09-14', 6_245_400, 7_000_000)]);
  const state = formFixture({ sources: data, states: { 0: '2026-09-15T10:00', 1: '10000000' } });
  for (const label of ['📅 입금일시', '💵 실제 입금액', '💡 자동 정산 미리보기', '📝 메모']) assert.ok(state.html.includes(label), label);
  assert.doesNotMatch(state.html, /참조번호|Reference|입금계정|<select|수수료율|추천|<form/);
  const input = state.elements.find(element => element.type === 'input' && element.props.inputMode === 'numeric');
  assert.equal(input.props.value, '10,000,000'); assert.notEqual(input.props.type, 'number');
  input.props.onChange({ target: { value: '5,000,0001' } });
  assert.equal(state.updates.findLast(update => update.slot === 1).value, '50000001', 'the stored value stays digits only');
  const preview = state.html.slice(state.html.indexOf('💡 자동 정산 미리보기'), state.html.indexOf('📝 메모'));
  assert.match(preview, /<li><div><time dateTime="2026-09-14">매출일 09\/14<\/time><span>이번 정산 <strong>6\.245\.400 ₫<\/strong><\/span><\/div><div class="previewBalance">6\.245\.400 ₫ → 0 ₫ · #14<\/div><\/li>/);
  assert.match(preview, /<li><div><time dateTime="2026-09-15">매출일 09\/15<\/time><span>이번 정산 <strong>3\.754\.600 ₫<\/strong><\/span><\/div><div class="previewBalance">14\.606\.200 ₫ → 10\.851\.600 ₫ · #15<\/div><\/li>/);
  assert.match(preview, /총 정산 <strong>10\.000\.000 ₫<\/strong> = 실제 입금/);
  assert.doesNotMatch(preview, /09\/16|수수료/);
  assert.equal(state.draft.canSubmit, true);
});

test('card deposit fields block short, missing and review-required plans and hint before an amount', () => {
  const data = sources([sale(14, '2026-09-14', 6_245_400), sale(16, '2026-09-16', 9_000_000)]);
  const short = formFixture({ sources: data, states: { 0: '2026-09-15T10:00', 1: '6245401' } });
  assert.match(short.html, /role="alert" class="validation">미정산 카드매출 잔액이 실제 입금액보다 부족합니다\. \(정산 가능 미정산 6\.245\.400 ₫\)/);
  assert.equal(short.draft.canSubmit, false);
  const empty = formFixture({ sources: data, states: { 0: '2026-09-15T10:00' } });
  assert.match(empty.html, /실제 입금액을 입력하면 오래된 미정산 카드매출부터 자동 정산합니다\./);
  assert.match(empty.html, /정산 가능 미정산 6\.245\.400 ₫/);
  assert.equal(empty.draft.canSubmit, false);
  assert.match(formFixture({ sources: data, states: { 0: '2026-09-13T10:00', 1: '100' } }).html, /입금일 이전의 미정산 카드매출이 없습니다\./);
  // Actual-deposit policy: any closed-month remainder is ordinary FIFO principal (no rate window), so it can be paid.
  const remainder = formFixture({ sources: sources([sale(1, '2026-08-20', 1_000)], [{ month: '2026-08', gross: 1_000_000, outstanding: 1_000 }]), states: { 0: '2026-09-05T10:00', 1: '500' } });
  assert.equal(remainder.draft.plan.error, null); assert.deepEqual(remainder.draft.plan.rows.map(row => row.allocatedAmount), [500]); assert.equal(remainder.draft.canSubmit, true);
  // An unresolved legacy (unallocated) deposit still blocks saving; the reason is named and the old
  // "cancel and register again" advice is never given.
  const legacySources = sources([sale(1, '2026-08-20', 1_000)], [{ month: '2026-08', gross: 1_000_000, outstanding: 1_000, provisionalFee: 1_000, reviewRequired: true }]);
  const review = formFixture({ sources: legacySources, states: { 0: '2026-09-05T10:00', 1: '500' } });
  assert.equal(review.draft.plan.reviewReason, 'legacy_unallocated_deposits'); assert.equal(review.draft.canSubmit, false);
  assert.match(review.html, /role="alert" class="validation">카드매출 배분이 복원되지 않은 과거 카드입금이 있어 자동 정산을 할 수 없습니다\. 과거 입금을 취소·재등록하지 말고 장부 관리자에게 배분 복원을 요청하세요\./);
  const reviewVi = formFixture({ lang: 'vi', sources: legacySources, states: { 0: '2026-09-05T10:00', 1: '500' } });
  assert.match(reviewVi.html, /Có khoản tiền thẻ về cũ chưa được phân bổ vào doanh thu thẻ nên không thể tự động quyết toán\./); assert.equal(reviewVi.draft.canSubmit, false);
  for (const html of [review.html, reviewVi.html]) assert.doesNotMatch(html, /취소 후 다시 등록|hủy tiền về rồi ghi nhận lại/);
  // Other review reasons (provisional fee mismatch) keep the generic data-review message.
  const mismatch = formFixture({ sources: sources([sale(1, '2026-08-20', 1_000)], [{ month: '2026-08', gross: 1_000_000, outstanding: 1_000, provisionalFee: 2_000 }]), states: { 0: '2026-09-05T10:00', 1: '500' } });
  assert.equal(mismatch.draft.plan.reviewReason, 'provisional_fee_mismatch'); assert.match(mismatch.html, /카드 정산 데이터를 확인해주세요\./); assert.equal(mismatch.draft.canSubmit, false);
  // Save-time rejection from the RPC names the same cause (KO/VI); other codes are unchanged.
  const { cardDepositErrorMessage } = review.form;
  assert.match(cardDepositErrorMessage('CARD_FEE_REVIEW_REQUIRED', 'ko', 'legacy_unallocated_deposits'), /과거 카드입금이 있어 저장하지 않았습니다\. 과거 입금을 취소·재등록하지 말고/);
  assert.match(cardDepositErrorMessage('CARD_FEE_REVIEW_REQUIRED', 'vi', 'legacy_unallocated_deposits'), /khoản này chưa được lưu\./);
  assert.equal(cardDepositErrorMessage('CARD_FEE_REVIEW_REQUIRED', 'ko', 'provisional_fee_mismatch'), '카드 정산 데이터를 확인해주세요. 입금은 저장되지 않았습니다.');
  // Sources still loading or failed: no preview numbers and no save.
  const loading = formFixture({ states: { 0: '2026-09-15T10:00', 1: '100' } });
  assert.match(loading.html, /카드 정산 정보를 불러오는 중…/); assert.equal(loading.draft.canSubmit, false);
  assert.match(formFixture({ sourcesError: 'CARD_FEES_LOAD_FAILED' }).html, /role="alert" class="validation">카드 정산 정보를 불러오지 못했습니다\. CARD_FEES_LOAD_FAILED/);
});

test('deposits before 03:00 settle against the previous Vietnam business date like the RPC', () => {
  const data = sources([sale(14, '2026-09-14', 1_000), sale(15, '2026-09-15', 2_000)]);
  const early = formFixture({ sources: data, states: { 0: '2026-09-15T02:30', 1: '1500' } });
  assert.match(early.html, /03:00 이전이라 2026-09-14 영업일 입금으로 정산합니다\./);
  assert.match(early.html, /미정산 카드매출 잔액이 실제 입금액보다 부족합니다\. \(정산 가능 미정산 1\.000 ₫\)/);
  const at3 = formFixture({ sources: data, states: { 0: '2026-09-15T03:00', 1: '1500' } });
  assert.doesNotMatch(at3.html, /03:00 이전이라/); assert.equal(at3.draft.canSubmit, true);
  const { cardDepositBusinessDate } = early.form;
  assert.equal(cardDepositBusinessDate('2026-10-01T02:59'), '2026-09-30');
  assert.equal(cardDepositBusinessDate('2026-10-01T03:00'), '2026-10-01');
});

function depositEvidence(amount, occurredAt, memo = null) {
  return { id: 88, deposit_transaction_id: 101, deposit_date: '2026-09-14', deposit_amount: amount,
    matched_gross_amount: amount, difference_amount: 0, status: 'auto_allocated', memo,
    destination: { id: 3, code: 'baba_corporate_bank' }, audit: { id: 190, actor_user_id: 2 },
    deposit: { occurred_at: occurredAt, status: 'confirmed', source_type: 'card_settlement_deposit', movements: [
      { id: 91, fund_account: { id: 3, code: 'baba_corporate_bank' }, amount },
      { id: 92, fund_account: { id: 7, code: 'card_clearing' }, amount: -amount },
    ] },
    lines: [{ id: 1, pos_card_transaction_id: 1, allocated_gross_amount: amount }] };
}

test('normal deposit preserves seconds or the explicit date-only noon and verifies the stored FIFO result', async () => {
  const data = sources([sale(1, '2026-09-10', 5_000_000)]);
  for (const [input, timestamp] of [
    ['2026-09-14T18:22:49', '2026-09-14T18:22:49+07:00'],
    ['2026-09-14T12:30', '2026-09-14T12:30:00+07:00'],
    ['2026-09-14', '2026-09-14T12:00:00+07:00'],
  ]) {
    let posted = false;
    const created = [], actual = depositEvidence(982000, timestamp, 'Memo');
    const state = formFixture({ sources: data, states: { 0: input, 1: '982000', 2: 'Memo' }, onCreated: (count, row) => created.push([count, row.id]),
      fetcher(url, options) {
        if (options.method === 'POST') {
          posted = true;
          return Response.json({ ok: true, result: { status: 'created', reconciliationId: 88, transactionId: 101 } }, { status: 201 });
        }
        assert.equal(new URL(url, 'http://fixture').searchParams.get('depositAt'), timestamp);
        return Response.json(posted ? { ok: true, status: 'found', reconciliation: actual } : { ok: true, status: 'absent' });
      } });
    await state.draft.submit();
    assert.equal(state.calls.length, 3);
    assert.equal(state.calls[1].url, '/api/admin/ledger/card-settlements');
    assert.deepEqual(JSON.parse(state.calls[1].options.body), { depositAt: timestamp, amount: 982000, memo: 'Memo' });
    assert.deepEqual(created, [[1, 88]]);
    assert.equal(state.storage.size, 0);
    assert.deepEqual(state.savingUpdates, [true, false]);
  }
  for (const input of ['2026-02-30T12:30:00', '2026-09-14T12:30:60']) {
    const invalid = formFixture({ sources: data, states: { 0: input, 1: '982' } });
    await invalid.draft.submit();
    assert.equal(invalid.calls.length, 0);
  }
  const blocked = formFixture({ sources: sources([]), states: { 0: '2026-09-14T12:30', 1: '982' } });
  await blocked.draft.submit();
  assert.equal(blocked.calls.length, 0);
  const absent = { ok: true, status: 'absent' };
  for (const code of ['INSUFFICIENT_CARD_PENDING', 'MONTH_CLOSED']) {
    const failed = formFixture({ sources: data, states: { 0: '2026-09-14T12:30', 1: '982000' }, onCreated: () => assert.fail('must not close'),
      fetcher: (_url, options) => options.method === 'POST' ? Response.json({ ok: false, code }, { status: 409 }) : Response.json(absent) });
    await failed.draft.submit();
    assert.equal(failed.storage.size, 1);
    assert.match(failed.updates.findLast(update => update.slot === 3).value, /^등록 실패:/);
  }
});

test('card collision, lost response and mismatched or absent reads hold the original deposit', async () => {
  const data = sources([sale(1, '2026-09-10', 1000)]);
  const time = '2026-09-14T18:22:49+07:00', actual = depositEvidence(500, time);
  const initial = { 0: '2026-09-14T18:22:49', 1: '500' };
  for (const result of [{ status: 'ambiguous' }, { status: 'found', reconciliation: { ...actual, status: 'cancelled' } }]) {
    const collision = formFixture({ sources: data, states: initial, fetcher: () => Response.json({ ok: true, ...result }) });
    await collision.draft.submit();
    assert.equal(collision.calls.length, 1);
    assert.equal(JSON.parse(collision.storage.get(cardStorageKey)).collision, true);
  }
  const initialSend = formFixture({ sources: data, states: initial, fetcher: (_url, options) => {
    if (options.method === 'POST') throw new Error('response lost');
    return Response.json({ ok: true, status: 'absent' });
  } });
  await initialSend.draft.submit();
  const pending = JSON.parse(initialSend.storage.get(cardStorageKey));
  assert.equal(pending.depositAt, time);
  for (const result of [{ status: 'absent' }, { status: 'found', reconciliation: { ...actual, lines: [] } },
    { status: 'found', reconciliation: { ...actual, audit: { id: 190, actor_user_id: 3 } } }, { status: 'found', reconciliation: actual }]) {
    const completed = [];
    const recovery = formFixture({ sources: data, states: { ...initial, 6: pending }, onCreated: (_count, record) => completed.push(record.id),
      fetcher: () => Response.json({ ok: true, ...result }) });
    recovery.storage.set(cardStorageKey, JSON.stringify(pending));
    await recovery.draft.submit();
    assert.equal(recovery.calls.length, 0);
    await recovery.draft.readPending();
    assert.equal(recovery.calls.length, 1);
    assert.notEqual(recovery.calls[0].options.method, 'POST');
    assert.deepEqual(completed, result.reconciliation === actual ? [88] : []);
  }
});

test('result lookup tells an unregistered deposit apart from a submitted one that is still undecided', async () => {
  const at = '2026-09-14T18:22:49+07:00', actual = depositEvidence(500, at), cancelled = { ...actual, status: 'cancelled' };
  const first = { 0: '2026-09-14T18:22:49', 1: '500' }, data = sources([sale(1, '2026-09-10', 1000)]);
  const request = { depositAt: at, businessDate: '2026-09-14', amount: 500, memo: '', allocations: [{ transactionId: 1, allocatedAmount: 500 }] };
  const heldKey = `${cardStorageKey}:held:${at}:500`;
  const reply = body => () => body ? Response.json({ ok: true, ...body }) : Response.json({ ok: false }, { status: 503 });
  const last = (state, slot) => state.updates.findLast(update => update.slot === slot)?.value;
  for (const lang of ['ko', 'vi']) {
    const t = formFixture({ lang, sources: data }).form.cardDepositText[lang];
    // Nothing submitted: no checkpoint, no hold wording, registration stays available.
    for (const [body, text, alert] of [
      [{ status: 'absent' }, t.lookupAbsent, false], [{ status: 'found', reconciliation: actual }, t.lookupFound, false],
      [{ status: 'found', reconciliation: cancelled }, t.foundCancelled, true], [{ status: 'ambiguous' }, t.foundMultiple, true],
      [null, t.lookupFailed, true],
    ]) {
      const state = formFixture({ lang, sources: data, states: first, fetcher: reply(body) });
      await state.draft.readPending();
      assert.deepEqual(last(state, 9), { text, alert });
      assert.equal(last(state, 3), '');
      assert.equal(state.storage.size + state.shared.size, 0);
      assert.equal(state.calls.length, 1);
      const shown = formFixture({ lang, sources: data, states: { ...first, 9: { text, alert } } });
      assert.ok(shown.html.includes(`role="${alert ? 'alert' : 'status'}" data-card-deposit-lookup`));
      assert.ok(shown.html.includes(text));
      assert.equal(shown.draft.canSubmit, true);
      shown.draft.setAmount('600');
      assert.equal(last(shown, 9), null, 'a changed key drops the old answer');
      shown.updates.length = 0;
      shown.draft.setDepositAt('2026-09-15T10:00');
      assert.equal(last(shown, 9), null);
    }
    // Submitted: always held, whether active in this tab or resumed from the shared checkpoint.
    const mismatch = { ...actual, lines: [] }, collision = { ...request, collision: true };
    for (const [original, body, text, onCreated] of [
      [request, { status: 'absent' }, t.pendingAbsent], [request, { status: 'found', reconciliation: mismatch }, t.pendingMismatch],
      [request, { status: 'found', reconciliation: cancelled }, t.foundCancelled], [request, { status: 'ambiguous' }, t.foundMultiple],
      [request, null, t.pendingLookupFailed],
      [request, { status: 'found', reconciliation: actual }, t.pendingUnfinished, () => { throw new Error('refresh failed'); }],
      [collision, { status: 'found', reconciliation: actual }, t.collision], [collision, { status: 'absent' }, t.collision],
      [collision, null, t.pendingLookupFailed],
    ]) for (const active of [true, false]) {
      const stored = JSON.stringify(original);
      const state = formFixture({ lang, sources: data, states: active ? { ...first, 6: original } : first,
        shared: new Map([[heldKey, stored]]), fetcher: reply(body), ...(onCreated ? { onCreated } : {}) });
      if (active) state.storage.set(cardStorageKey, stored);
      await state.draft.readPending();
      assert.equal(last(state, 3), text);
      assert.equal(last(state, 9), null);
      assert.equal(state.storage.get(cardStorageKey), stored);
      assert.equal(state.shared.get(heldKey), stored);
      assert.equal(state.calls.length, 1);
      assert.notEqual(state.calls[0].options.method, 'POST');
      if (active) assert.equal(state.draft.canSubmit, false);
    }
    // Another active request in this tab: never answered as a new deposit.
    const blocked = formFixture({ lang, sources: data, states: first, shared: new Map([[heldKey, JSON.stringify(request)]]) });
    blocked.storage.set(cardStorageKey, JSON.stringify({ ...request, amount: 700 }));
    await blocked.draft.readPending();
    assert.equal(last(blocked, 3), t.hold);
    assert.equal(blocked.calls.length, 0);
    if (lang === 'vi') for (const key of Object.keys(t).filter(key => /^(lookup|found|pending)/.test(key))) assert.doesNotMatch(t[key], /[가-힣]/);
  }
});

test('a historical deposit without a record is never worded as free to register, and a lost answer stays undecided', async () => {
  const at = '2026-09-14T18:22:49+07:00', actual = depositEvidence(500, at), absent = { ok: true, status: 'absent' };
  const inputs = { 0: '2026-09-14T18:22:49', 1: '500', 4: 'Historical fixture' };
  const data = { ...sources([sale(1, '2026-09-10', 1000)]), latestActiveDepositDate: '2026-09-16' };
  const reviewed = { key: JSON.stringify([inputs[0], '500', '', inputs[4]]), preview: { previewToken: 'a'.repeat(64), changes: [] } };
  const last = state => state.updates.findLast(update => update.slot === 9)?.value;
  for (const lang of ['ko', 'vi']) {
    const t = formFixture({ lang, sources: data }).form.cardDepositText[lang];
    const read = (states, body, given = data) => formFixture({ lang, sources: given, states, fetcher: () => body ? Response.json(body) : Response.json({ ok: false }, { status: 503 }) });
    // First lookup and lookup after a reload are the same to this form: conservative. So is a date not yet known to be historical.
    for (const given of [data, null]) {
      const state = read(inputs, absent, given);
      await state.draft.readPending();
      assert.deepEqual(last(state), { text: t.lookupUnverified, alert: true });
      assert.equal(state.storage.size + state.shared.size, 0);
    }
    const failed = read(inputs, null);
    await failed.draft.readPending();
    assert.deepEqual(last(failed), { text: t.lookupFailed, alert: true });
    const found = read(inputs, { ok: true, status: 'found', reconciliation: actual });
    await found.draft.readPending();
    assert.deepEqual(last(found), { text: t.lookupFound, alert: false });
    // Sent from this form: undecided only when no definite answer came back.
    for (const [answer, text] of [
      [() => { throw new Error('response lost'); }, t.pendingAbsent], [() => Response.json({ ok: false, code: 'CARD_FIFO_REPLAY_FAILED' }, { status: 500 }), t.pendingAbsent],
      [() => new Response('gateway', { status: 504 }), t.pendingAbsent], [() => Response.json({ ok: false, code: 'STALE_CARD_FIFO_PREVIEW' }, { status: 409 }), t.lookupUnverified],
    ]) {
      let status = absent, send = answer;
      const state = formFixture({ lang, sources: data, states: { ...inputs, 5: reviewed },
        fetcher: (_url, options) => options.method === 'POST' ? send() : status ? Response.json(status) : Response.json({ ok: false }, { status: 503 }) });
      await state.draft.submit();
      await state.draft.readPending();
      assert.deepEqual(last(state), { text, alert: true });
      status = null;
      await state.draft.readPending();
      assert.deepEqual(last(state), { text: text === t.pendingAbsent ? t.pendingLookupFailed : t.lookupFailed, alert: true });
      if (text === t.pendingAbsent) {
        // A later refusal does not settle the earlier unanswered request.
        status = absent; send = () => Response.json({ ok: false, code: 'STALE_CARD_FIFO_PREVIEW' }, { status: 409 });
        await state.draft.submit();
        await state.draft.readPending();
        assert.deepEqual(last(state), { text, alert: true });
      }
      assert.equal(state.storage.size + state.shared.size, 0, 'no new stored checkpoint');
    }
    // The preview request writes nothing, so losing its answer leaves nothing undecided.
    const previewOnly = formFixture({ lang, sources: data, states: inputs, fetcher: (_url, options) => { if (options.method === 'POST') throw new Error('response lost'); return Response.json(absent); } });
    await previewOnly.draft.submit();
    await previewOnly.draft.readPending();
    assert.deepEqual(last(previewOnly), { text: t.lookupUnverified, alert: true });
  }
});

test('a parked ordinary deposit is held before either replay POST and can recover in another tab', async () => {
  const at = '2026-09-14T18:22:49+07:00', actual = depositEvidence(500, at);
  const data = sources([sale(1, '2026-09-10', 1000)]), first = { 0: '2026-09-14T18:22:49', 1: '500' };
  const writer = formFixture({ sources: data, states: first, fetcher: (_url, options) => {
    if (options.method === 'POST') throw new Error('lost response');
    return Response.json({ ok: true, status: 'absent' });
  } });
  await writer.draft.submit();
  const pending = JSON.parse(writer.storage.get(cardStorageKey));
  const park = formFixture({ sources: data, states: { ...first, 6: pending }, shared: writer.shared });
  park.storage.set(cardStorageKey, JSON.stringify(pending));
  park.draft.parkPending();
  assert.equal(park.storage.size, 0);
  assert.equal(park.shared.size, 1);
  const historical = { ...data, latestActiveDepositDate: '2026-09-16' };
  const replayInput = { ...first, 4: 'Historical fixture' };
  const reviewKey = JSON.stringify([first[0], first[1], '', replayInput[4]]);
  for (const reviewed of [null, { key: reviewKey, preview: { previewToken: 'already-reviewed', changes: [] } }]) {
    const replayTab = formFixture({ sources: historical, states: { ...replayInput, 5: reviewed }, shared: park.shared });
    assert.equal(replayTab.draft.replay, true);
    await replayTab.draft.submit();
    assert.equal(replayTab.calls.length, 0);
    assert.deepEqual(JSON.parse(replayTab.storage.get(cardStorageKey)), pending);
  }
  let refreshed = false;
  const recovery = formFixture({ sources: historical, states: replayInput, shared: park.shared,
    fetcher: () => Response.json({ ok: true, status: 'found', reconciliation: actual }),
    onCreated: (_count, _record, postflight) => {
      postflight.check(); assert.equal(park.shared.size, 1); refreshed = true;
    } });
  await recovery.draft.readPending();
  assert.equal(refreshed, true);
  assert.equal(recovery.calls.length, 1);
  assert.notEqual(recovery.calls[0].options.method, 'POST');
  assert.equal(park.shared.size, 0);
});

test('card checkpoint survives failed read, failed refresh, and a session change while awaiting refresh', async () => {
  const at = '2026-09-14T18:22:49+07:00', actual = depositEvidence(500, at);
  const data = sources([sale(1, '2026-09-10', 1000)]), first = { 0: '2026-09-14T18:22:49', 1: '500' };
  for (const failure of ['read', 'refresh', 'switch']) {
    const actor = { id: 2, scope: '1' };
    const writer = formFixture({ sources: data, states: first, actor, fetcher: (_url, options) => {
      if (options.method === 'POST') throw new Error('lost response');
      return Response.json({ ok: true, status: 'absent' });
    } });
    await writer.draft.submit();
    const pending = JSON.parse(writer.storage.get(cardStorageKey));
    const tab = formFixture({ sources: data, states: first, shared: writer.shared, actor,
      fetcher: () => failure === 'read' ? Response.json({ ok: false }, { status: 503 })
        : Response.json({ ok: true, status: 'found', reconciliation: actual }),
      onCreated: async (_count, _record, postflight) => {
        postflight.check();
        assert.equal(writer.shared.size, 1);
        if (failure === 'refresh') throw new Error('refresh failed');
        actor.scope = '2';
      } });
    await tab.draft.readPending();
    assert.equal(tab.calls.length, 1);
    assert.deepEqual(JSON.parse(tab.storage.get(cardStorageKey)), pending);
    assert.equal(writer.shared.size, 1);
  }
});

test('a duplicate write response records the collision on the original checkpoint through a session change', async () => {
  const data = sources([sale(1, '2026-09-10', 1000)]), actor = { id: 2, scope: '1' };
  const writer = formFixture({ sources: data, states: { 0: '2026-09-14T18:22:49', 1: '500' }, actor,
    fetcher: (_url, options) => {
      if (options.method !== 'POST') return Response.json({ ok: true, status: 'absent' });
      actor.id = 3;
      actor.scope = '2';
      return Response.json({ ok: false, code: 'DUPLICATE_CARD_DEPOSIT' }, { status: 409 });
    } });
  await writer.draft.submit();
  const original = JSON.parse(writer.storage.get(cardStorageKey));
  assert.equal(original.collision, true);
  assert.equal(original.amount, 500);
  assert.equal(original.depositAt, '2026-09-14T18:22:49+07:00');
  assert.equal(writer.shared.size, 1);
  assert.match([...writer.shared.keys()][0], /^ledger-verification:2:card:held:/);
});

test('sources load both card settlement reads for the ledger month only when enabled', async () => {
  const fetcher = async url => Response.json(url.includes('card-fees') ? { autoFeeMonths: [{ month: '2026-08', gross: 10, outstanding: 1 }] } : { month: '2026-09', sales: [sale(1, '2026-09-01', 1)] });
  let index = 0; const updates = [], effects = [], calls = [];
  const react = { ...React, useState(initial) { const slot = index++; return [initial, next => updates.push({ slot, value: next })]; }, useEffect(callback) { effects.push(callback); }, useRef(initial) { return { current: initial }; } };
  const deps = { react, 'react/jsx-runtime': require('react/jsx-runtime'), '@/components/bar/keeping/KeepingUi': {}, '@/lib/ledger/card-fee-policy': {}, '@/lib/ledger/manual-entry-amount': {}, '@/lib/ledger/manual-transaction-form': {}, './card-settlements.module.css': { default: {} } };
  const loaded = { exports: {} };
  const code = ts.transpileModule(readFileSync(formPath, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  new Function('require', 'module', 'exports', 'fetch', code)(name => deps[name], loaded, loaded.exports, (url, options) => { calls.push(String(url)); return fetcher(String(url), options); });
  loaded.exports.useCardDepositSources('2026-09', false);
  effects.pop()(); assert.equal(calls.length, 0, 'disabled: no request');
  loaded.exports.useCardDepositSources('2026-09', true);
  effects.pop()(); for (let tick = 0; tick < 20 && !updates.length; tick++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['/api/admin/ledger/card-settlements?month=2026-09', '/api/admin/ledger/card-fees?month=2026-09']);
  // Second hook call: its useState slots are 2 (sources) and 3 (error).
  assert.deepEqual(updates.find(update => update.slot === 3)?.value, null);
  assert.deepEqual(updates.find(update => update.slot === 2)?.value, { month: '2026-09', sales: [sale(1, '2026-09-01', 1)], autoFeeMonths: [{ month: '2026-08', gross: 10, outstanding: 1 }] });
});

test('card deposit fields render Vietnamese throughout', () => {
  const data = sources([sale(1, '2026-08-01', 1000)]);
  const form = formFixture({ lang: 'vi', sources: data, states: { 0: '2026-08-20T10:00', 1: '600' } }).html;
  for (const label of ['Thời điểm tiền về', 'Số tiền thực nhận', 'Xem trước quyết toán tự động', 'Ghi chú']) assert.ok(form.includes(label), label);
  assert.match(form, /<time dateTime="2026-08-01">Ngày bán 08\/01<\/time><span>Lần này <strong>600 ₫<\/strong><\/span>/);
  assert.match(form, /Tổng quyết toán <strong>600 ₫<\/strong> = Tiền thực nhận/);
  assert.doesNotMatch(form, /[가-힣]/);
  assert.match(formFixture({ lang: 'vi', sources: data, states: { 0: '2026-08-20T01:00', 1: '600' } }).html, /Trước 03:00 nên quyết toán theo ngày kinh doanh 2026-08-19\./);
});

test('ledger entry sheet: income starts with a 5:5 card/general choice and card deposits never post as manual income', () => {
  const page = readFileSync(entriesPath, 'utf8');
  const sheet = page.slice(page.indexOf('function ManualEntrySheet('), page.indexOf('function entryDisplayEmoji('));
  // 기존 지출/수입/이체/잔액조정 탭 유지
  for (const tab of ['value: "expense"', 'value: "income"', 'value: "transfer"', 'value: "balance_adjustment"']) assert.ok(sheet.includes(tab), tab);
  assert.match(sheet, /\[\["card", `💳 \$\{vi \? "Tiền thẻ về" : "카드입금"\}`\], \["general", `💵 \$\{vi \? "Thu thông thường" : "일반수입"\}`\]\]/);
  assert.match(sheet, /if \(next === "income"\) setIncomeMode\(null\);/);
  assert.match(sheet, /\{cardDeposit \? \(\s*<CardDepositFields /);
  assert.match(sheet, /\) : incomeChooser \? null : \(\s*<div className=\{styles\.manualGrid\}>/);
  // 카드입금은 manual POST(/api/admin/ledger) 이전에 공통 카드정산 저장으로 분기한다.
  const submit = sheet.slice(sheet.indexOf('async function submit('));
  assert.ok(submit.indexOf('if (cardDeposit) { void cardDraft.submit(); return; }') > -1);
  assert.ok(submit.indexOf('if (cardDeposit) { void cardDraft.submit(); return; }') < submit.indexOf('"/api/admin/ledger"'));
  assert.match(sheet, /onCreated: \(count, evidence, postflight\) => onSaved\(cardDepositText\[lang\]\.created\(count\)/);
  assert.match(sheet, /disabled=\{saving \|\| Boolean\(pending\) \|\| incomeChooser \|\| \(cardDeposit && !cardDraft\.canSubmit\)\}/);
  // 저장 성공 → 모달 닫기 + load()(목록·잔액, 카드정산 요약 재조회 키 갱신) → 갱신 성공 시 자동 정산 N건 안내
  assert.match(page, /onSaved=\{async \(message\?: string, postflight\?: LedgerPostflight\) => \{[\s\S]*if \(!fresh \|\| !postflight\.accountIds\.every[\s\S]*if \(fresh && message\) setNotice\(message\);/);
  // 일반 수기 저장은 안내 메시지 없이 기존대로
  assert.match(sheet, /if \(!manualSheetMountedRef\.current\) return;\s*await onSaved\(\);/);
  assert.match(page, /bumpInvestmentsVersion\(\);/); assert.match(page, /const key = `\$\{requestedMonth\}:\$\{investmentsVersion\}`;\s*if \(cardSettlementLoadedKeyRef/);
  const css = readFileSync('app/(protected)/admin/ledger/entries/entries.module.css', 'utf8');
  assert.match(css, /\.incomeModeChooser\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.doesNotMatch(css, /@media[^{]*\{[^}]*\.incomeModeChooser/);
  // 선택 전·후 같은 버튼 클래스: 최소 높이 60px, 선택 상태는 색만 바뀐다.
  assert.match(css, /\.incomeModeButton\{[^}]*min-height:60px;box-sizing:border-box;/);
  assert.doesNotMatch(css.match(/\.incomeModeButton\[aria-pressed="true"\]\{[^}]*\}/)[0], /height|padding|border-width|font-size/);
});

test('card deposit success notice reports the auto-settled sale count in Korean and Vietnamese', () => {
  const { cardDepositText } = formFixture().form;
  assert.equal(cardDepositText.ko.created(2), '카드 입금을 등록하고 카드매출 2건을 자동 정산했습니다.');
  assert.equal(cardDepositText.ko.created(0), '카드 입금을 등록했습니다.');
  assert.equal(cardDepositText.vi.created(3), 'Đã ghi nhận tiền thẻ và tự động quyết toán 3 doanh thu thẻ.');
  assert.equal(cardDepositText.vi.created(0), 'Đã ghi nhận tiền thẻ.');
});

test('card settlement page keeps history, cancellation and fees but has no second registration form', () => {
  const page = readFileSync(cardPath, 'utf8');
  assert.doesNotMatch(page, /card-deposit-form|planCardDepositWithFees|setCreateOpen|method: "POST", headers: \{ "Content-Type": "application\/json" \}, body: JSON\.stringify\(\{ depositAt/);
  assert.doesNotMatch(page, /registerLink|registerDeposit|from "next\/link"/);
  for (const kept of ['/api/admin/ledger/card-settlements/${inspectedDeposit.id}/cancel', '/api/admin/ledger/card-fees/${fee.closure.id}/cancel', '/api/admin/ledger/card-fees?month=', 'pos-drilldown']) assert.ok(page.includes(kept), kept);
  const entries = readFileSync(entriesPath, 'utf8');
  assert.match(entries, /카드 입금 등록은 장부 내역 추가 › 수입 › 카드입금에서 진행합니다\./);
});
