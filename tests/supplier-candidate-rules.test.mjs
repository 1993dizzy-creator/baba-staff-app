// FINAL-QA-FIX-01 B/C: the recommended class, the state of a name waiting for registration, its one-tap API and the default supplier rule.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { loadTs } from './helpers/sales-auth-harness.mjs';
import * as rules from '../lib/partners/candidate-recommendation.ts';
import * as duplicates from '../lib/partners/duplicate-partner.ts';
import * as policy from '../lib/partners/policy.ts';
import { defaultSupplierBlock } from '../lib/inventory/default-supplier.ts';
import { notificationCardText } from '../lib/notifications/card.ts';

const subtype = (id, code, partner_type, name_ko, is_active = true) => ({ id, code, partner_type, name_ko, name_vi: `VI ${name_ko}`, is_active });
const SUBTYPES = [subtype(4, 'spirits', 'alcohol', '양주'), subtype(7, 'alcohol_other', 'alcohol', '일반 주류'), subtype(12, 'meat', 'food', '육류'), subtype(15, 'vegetable_fruit', 'food', '채소·과일'), subtype(42, 'general_food', 'food', '종합 식자재')];
const item = (part, category, extra = {}) => ({ id: 1, itemName: 'x', itemNameVi: null, part, category, categoryVi: null, isActive: true, received: true, isDefault: true, ...extra });
const recommend = (items, subtypes = SUBTYPES) => { const r = rules.recommendCandidate(items, subtypes.map(s => ({ id: s.id, code: s.code, partnerType: s.partner_type, nameKo: s.name_ko, nameVi: s.name_vi, isActive: s.is_active }))); return r && [r.partnerType, r.subtypeCode, r.mixed]; };

test('recommendation: one class, several foods, and unclear whenever it would be a guess', () => {
  assert.deepEqual(recommend([item('kitchen', '과일'), item('kitchen', '채소'), item('kitchen', null, { categoryVi: 'Nấm' })]), ['food', 'vegetable_fruit', false]);
  assert.deepEqual(recommend([item('kitchen', '과일'), item('kitchen', '육류')]), ['food', 'general_food', true]);
  assert.deepEqual(recommend([item('bar', '진'), item('bar', '위스키')]), ['alcohol', 'spirits', false]);
  assert.deepEqual(recommend([item('hall', '소주')]), ['alcohol', 'alcohol_other', false]);
  assert.deepEqual(recommend([item('kitchen', '육류'), item('hall', '음료', { received: false })]), ['food', 'meat', false], 'a mere default says nothing');
  assert.deepEqual(recommend([item('kitchen', '육류', { isActive: false, isDefault: false })]), ['food', 'meat', false], 'delivered, whatever the item is now');
  for (const items of [[], [item('kitchen', '과일', { received: false })], [item('kitchen', '기타')], [item('kitchen', '과일'), item('kitchen', '없는 분류')], [item('kitchen', '과일'), item('bar', '진')],
    [item('bar', '진'), item('hall', '맥주')], [item('bar', '음료')], [item(null, '과일')]]) assert.equal(recommend(items), null, JSON.stringify(items));
  assert.equal(recommend([item('kitchen', '육류')], SUBTYPES.map(s => ({ ...s, is_active: s.code !== 'meat' }))), null, 'no inactive class');
});

const log = (id, supplier, change, { root = null, partner = null, itemId = 323, reason = 'purchase' } = {}) => ({ id, item_id: itemId, reason, change_quantity: change, new_supplier: supplier, purchase_supplier_partner_id: partner, correction_of_inventory_log_id: root });
const evidence = (...logs) => rules.receiptEvidence('Sinh điểm', logs.map(l => ({ id: l.id, itemId: l.item_id, reason: l.reason, change: l.change_quantity, supplier: l.new_supplier, partnerId: l.purchase_supplier_partner_id, rootId: l.correction_of_inventory_log_id })));
test('receipts: the latest correction names the supplier and the sum decides; malformed history is not judged', () => {
  assert.deepEqual(evidence(log(1, 'Sinh điểm', 3)), { valid: 1, moved: 0, items: new Set([323]) });
  assert.deepEqual(evidence(log(18574, ' SINH ĐIỂM ', 3), log(18576, 'Chợ', 0, { root: 18574, partner: 10 })), { valid: 0, moved: 1, items: new Set() });
  assert.deepEqual(evidence(log(1, 'Chợ', 3, { partner: 10 }), log(2, 'Sinh điểm', 0, { root: 1 })), { valid: 1, moved: 0, items: new Set([323]) });
  assert.deepEqual(evidence(log(1, 'Sinh điểm', 3), log(2, 'Sinh điểm', -3, { root: 1 })), { valid: 0, moved: 0, items: new Set() }, 'cancelled');
  assert.deepEqual(evidence(log(1, 'Sinh điểm', 0.3), log(2, 'Sinh điểm', -0.1, { root: 1 }), log(3, 'Sinh điểm', -0.2, { root: 1 })), { valid: 0, moved: 0, items: new Set() });
  assert.deepEqual(evidence(log(1, 'Chợ', 3, { partner: 10 })), { valid: 0, moved: 0, items: new Set() });
  for (const bad of [[log(2, 'Sinh điểm', 1, { root: 1 })], [log(1, 'Sinh điểm', 3), log(2, 'Chợ', 0, { root: 1, itemId: 9 })], [log(1, 'Sinh điểm', 3), log(2, 'Chợ', null, { root: 1 })]]) assert.equal(evidence(...bad), null);
});

test('state: every doubt closes the one-tap registration; a deliberate reopening is not called unused', () => {
  const ready = { items: [item('kitchen', '과일')], recommendation: { mixed: false }, duplicate: false, conflict: false, receipts: { valid: 1, moved: 0 }, reopened: false };
  const judge = change => rules.judgeCandidate({ ...ready, ...change });
  const none = { valid: 0, moved: 0 }, moved = { valid: 0, moved: 1 };
  assert.deepEqual([judge({}), judge({ duplicate: true }), judge({ conflict: true }), judge({ receipts: null }), judge({ recommendation: null }), judge({ items: [] }), judge({ receipts: moved }), judge({ receipts: none, items: [] }), judge({ receipts: moved, items: [] })],
    ['ready', 'duplicate', 'unknown', 'unknown', 'unclear', 'ready', 'corrected', 'unused', 'unused']);
  assert.equal(judge({ receipts: none }), 'no_receipt', 'a default that never came from a receipt shows no delivery');
  assert.equal(judge({ recommendation: { mixed: true } }), 'mixed');
  assert.equal(judge({ receipts: { valid: 1, moved: 3 } }), 'ready', 'a corrected receipt does not undo a valid one');
  assert.deepEqual([judge({ receipts: moved, reopened: true }), judge({ receipts: none, items: [], reopened: true })], ['no_receipt', 'no_items']);
});

const inv = (id, supplier, extra = {}) => ({ id, supplier, supplier_partner_id: null, item_name: `품목 ${id}`, item_name_vi: null, part: 'kitchen', category: '과일', category_vi: null, is_active: true, ...extra });
function server(answers) {
  const calls = [];
  const supabaseServer = createClient('https://offline.invalid', 'offline', { auth: { persistSession: false }, global: { fetch: async input => {
    const url = new URL(input instanceof Request ? input.url : input), table = url.pathname.split('/').pop(); calls.push([table, url.searchParams]);
    const answer = answers[table]; if (answer === 'fail') return Response.json({ message: 'down' }, { status: 500 });
    return Response.json(typeof answer === 'function' ? answer(url.searchParams) : answer ?? []);
  } } });
  const { readSupplierCandidates } = loadTs('lib/partners/candidate-server.ts', { 'server-only': {}, 'node:crypto': { createHash }, '@/lib/supabase/server': { supabaseServer }, './duplicate-partner.ts': duplicates, './candidate-recommendation.ts': rules });
  return { calls, read: readSupplierCandidates };
}
const base = { business_partner_supplier_aliases: [{ id: 42, supplier_name: 'Sinh điểm' }, { id: 43, supplier_name: '50%_"A", (B)' }, { id: 44, supplier_name: 'Thủy Nam' }], business_partners: [{ id: 10, name: 'Chợ', is_active: true }, { id: 11, name: 'THUỶ NAM', is_active: false }],
  business_partner_subtypes: SUBTYPES, inventory: [inv(323, 'Sinh điểm'), inv(5, '50%_"a", (b) '), inv(6, 'Chợ', { supplier_partner_id: 10 })],
  business_partner_supplier_alias_audit_logs: [{ id: 53, supplier_alias_id: 42, action: 'candidate_created' }],
  inventory_logs: query => (query.get('select').startsWith('id,item_id') ? [log(18574, 'Sinh điểm', 3), log(18576, 'Chợ', 0, { root: 18574, partner: 10 }), log(7, '50%_"A", (B)', 1, { itemId: 5 })]
    : [log(18574, 'Sinh điểm', 3), log(7, '50%_"A", (B)', 1), log(9, 'Sinh điểm Hà Nội', 1)]) };

test('server reader: item 323 is "corrected", others are judged in the same fixed number of reads, a cut or failed read throws', async () => {
  const s = server(base), found = await s.read([42, 43, 44]);
  assert.deepEqual([...found].map(([id, c]) => [id, c.state, c.items.map(i => i.id)]), [[42, 'corrected', [323]], [43, 'ready', [5]], [44, 'duplicate', []]]);
  assert.equal(found.get(44).duplicatePartner.id, 11);
  assert.equal(s.calls.length, 7);
  assert.match(s.calls.find(([table]) => table === 'inventory')[1].get('or'), /supplier\.ilike\..*Sinh điểm/, 'only the items of these names');
  const logs = s.calls.filter(([table]) => table === 'inventory_logs').map(([, query]) => query.get('or'));
  assert.ok(logs[0].includes('new_supplier.ilike."%50\\\\%\\\\_\\"A\\", (B)%"'), logs[0]);
  assert.doesNotMatch(logs[1], /\b9\b/, 'a longer name is another supplier');
  assert.equal((await server(base).read([42])).get(42).version, found.get(42).version);
  assert.notEqual((await server({ ...base, inventory: [inv(323, 'Sinh điểm'), inv(324, 'Sinh điểm')] }).read([42])).get(42).version, found.get(42).version);
  assert.equal((await server({ ...base, inventory: [] }).read([42])).get(42).state, 'unused');
  assert.equal((await server({ ...base, inventory: [inv(1, 'Sinh điểm', { supplier_partner_id: 10 })] }).read([42])).get(42).state, 'unknown');
  for (const table of Object.keys(base)) await assert.rejects(server({ ...base, [table]: 'fail' }).read([42]), undefined, table);
  await assert.rejects(server({ ...base, inventory: Array.from({ length: 1000 }, (_, n) => inv(n + 1, 'x')) }).read([42]), /SUPPLIER_CANDIDATE_READ/);
  const none = server(base); assert.equal((await none.read([])).size, 0); assert.equal(none.calls.length, 0);
});

test('server reader: the class comes from what was delivered, not from the items that default to the name', async () => {
  const receipts = [log(1, 'Sinh điểm', 3, { itemId: 500 })];
  const byId = (list, named = ['Sinh điểm']) => query => list.filter(row => (query.get('id') ? query.get('id').includes(String(row.id)) : named.includes(row.supplier)));
  const run = async (list, logs = receipts) => { const s = server({ ...base, inventory: byId(list), inventory_logs: logs }); return [(await s.read([42])).get(42), s.calls.length]; };
  // Delivers meat, is the default of fruit.
  const [meat, reads] = await run([inv(323, 'Sinh điểm'), inv(500, 'Khác', { category: '육류' })]);
  assert.deepEqual([meat.state, meat.recommendation.subtypeCode, meat.items.map(i => [i.id, i.received, i.isDefault]), reads], ['ready', 'meat', [[323, false, true], [500, true, false]], 8]);
  const [mixed] = await run([inv(323, 'Sinh điểm'), inv(500, 'Khác', { category: '육류' })], [...receipts, log(2, 'Sinh điểm', 1)]);
  assert.deepEqual([mixed.state, mixed.recommendation.subtypeCode], ['mixed', 'general_food']);
  const [gone] = await run([inv(323, 'Sinh điểm')]); assert.deepEqual([gone.state, gone.recommendation], ['unclear', null]);
  const [only] = await run([inv(323, 'Sinh điểm')], []); assert.equal(only.state, 'no_receipt');
  // One receipt corrected to another supplier, one still valid: a real supplier.
  const [partly] = await run([inv(323, 'Khác'), inv(500, 'Khác', { category: '육류', supplier_partner_id: 10 })], [...receipts, log(5, 'Sinh điểm', 1), log(6, 'Chợ', 0, { root: 5, partner: 10 })]);
  assert.deepEqual([partly.state, partly.recommendation.subtypeCode], ['ready', 'meat'], 'an item that defaults to a partner is no conflict of this name');
});

function api({ candidate, rpc = { status: 'reviewed', partnerId: 77 }, role = 'owner' }) {
  const calls = [], scheduled = [], json = (body, status = 200) => Response.json(body, { status });
  const route = loadTs('app/api/admin/partners/aliases/[id]/route.ts', { '@/lib/partners/policy': policy,
    '@/lib/partners/server': { partnerJson: json, requirePartnerManager: async () => (role === 'owner' ? { actor: { id: 2 }, response: null } : { actor: null, response: json({ ok: false, code: 'FORBIDDEN' }, 403) }),
      findDuplicatePartnerByName: async () => null, duplicatePartnerResponse: () => json({ ok: false, code: 'DUPLICATE_NAME' }, 409) },
    '@/lib/partners/candidate-server': { readSupplierCandidates: async () => { if (candidate instanceof Error) throw candidate; return new Map(candidate ? [[42, candidate]] : []); } },
    '@/lib/supabase/server': { supabaseServer: { rpc: async (name, args) => { calls.push([name, args]); return { data: rpc, error: null }; } } },
    '@/lib/notifications/supplier-alias': { scheduleSupplierAliasNotifications: id => scheduled.push(id) } });
  const patch = async body => { const r = await route.PATCH(new Request('https://offline.invalid', { method: 'PATCH', body: JSON.stringify(body) }), { params: Promise.resolve({ id: '42' }) }); return [r.status, await r.json()]; };
  return { calls, scheduled, patch };
}
const ready = { name: 'Sinh điểm', state: 'ready', version: 'v1', items: [], duplicatePartner: null, recommendation: { partnerType: 'food', subtypeId: 15, subtypeCode: 'vegetable_fruit' } };
test('one-tap API: the server uses its own name and class, unspecified payment; anything changed, doubtful or unreadable writes nothing', async () => {
  const ok = api({ candidate: ready });
  assert.equal((await ok.patch({ action: 'create_partner', quick: true, version: 'v1', partner: { name: 'Other', partnerType: 'rent', paymentMode: 'immediate', isActive: true } }))[0], 200);
  assert.equal(ok.calls.length, 1);
  const [name, args] = ok.calls[0];
  assert.deepEqual([name, args.p_action, args.p_name, args.p_partner_type, args.p_partner_subtype_id, args.p_payment_mode, args.p_settlement_mode, args.p_default_fund_account_id, args.p_actor_user_id],
    ['business_partner_review_supplier_alias_v4', 'create_partner', 'Sinh điểm', 'food', 15, 'unspecified', null, null, 2]);
  assert.deepEqual(ok.scheduled, [42]);
  for (const [candidate, version, status, code] of [[ready, 'v0', 409, 'CANDIDATE_CHANGED'], [ready, undefined, 409, 'CANDIDATE_CHANGED'], ...['duplicate', 'no_items', 'no_receipt', 'unclear', 'mixed', 'corrected', 'unused', 'unknown'].map(state => [{ ...ready, state }, 'v1', 409, 'CANDIDATE_CHANGED']),
    [null, 'v1', 409, 'INVALID_STATE'], [new Error('x'), 'v1', 503, 'CANDIDATE_UNAVAILABLE']]) {
    const s = api({ candidate }); const [got, body] = await s.patch({ action: 'create_partner', quick: true, version });
    assert.deepEqual([got, body.code, s.calls.length, s.scheduled.length], [status, code, 0, 0]);
    if (candidate?.state !== 'unused') { const c = api({ candidate }); assert.notEqual((await c.patch({ action: 'archive', requireUnused: true, version }))[0], 200); assert.equal(c.calls.length, 0); }
  }
  const clean = api({ candidate: { ...ready, state: 'unused' }, rpc: { status: 'archived' } });
  assert.equal((await clean.patch({ action: 'archive', requireUnused: true, version: 'v1' }))[0], 200);
  assert.deepEqual([clean.calls[0][0], clean.scheduled], ['business_partner_archive_supplier_alias_v1', [42]]);
  assert.equal((await api({ candidate: ready, rpc: { status: 'duplicate_name' } }).patch({ action: 'create_partner', quick: true, version: 'v1' }))[1].code, 'DUPLICATE_NAME', 'a concurrent registration');
  assert.equal((await api({ candidate: ready, role: 'leader' }).patch({ action: 'create_partner', quick: true, version: 'v1' }))[0], 403);
  // The full form is as before: it reads no candidate and keeps the values of the user.
  const full = api({ candidate: new Error('not read') });
  assert.equal((await full.patch({ action: 'create_partner', partner: { name: 'Typed', partnerType: 'other', paymentMode: 'immediate', isActive: true } }))[0], 200);
  assert.deepEqual([full.calls[0][1].p_name, full.calls[0][1].p_payment_mode], ['Typed', 'immediate']);
  assert.equal((await api({ candidate: new Error('not read'), rpc: { status: 'archived' } }).patch({ action: 'archive' }))[0], 200);
});

test('card: the recommendation stands beside the name; what is no registration is called so', () => {
  const card = (current, lang = 'ko', status = 'open') => notificationCardText({ typeCode: 'partner.supplier_registration_pending', titleKo: '거래처 등록대기', titleVi: 'Nhà cung cấp chờ đăng ký', bodyKo: 'Sinh điểm · 거래처 등록을 확인해 주세요.', bodyVi: 'Sinh điểm · Vui lòng kiểm tra đăng ký.', status, current }, lang).detail;
  const of = (state, extra) => ({ kind: 'supplier_candidate', state, ...extra });
  assert.deepEqual([card(of('ready', { subtype: { ko: '채소·과일', vi: 'Rau củ & trái cây' } })), card(of('mixed')), card(of('corrected')), card(null), card(undefined), card(of('corrected'), 'ko', 'resolved')],
    ['Sinh điểm · 추천: 채소·과일', 'Sinh điểm · 여러 분류 납품 · 분류 확인 필요', 'Sinh điểm\n입고 정정됨 · 기본 거래처 확인 필요', 'Sinh điểm · 추천 분류 확인 불가', 'Sinh điểm', 'Sinh điểm']);
  assert.equal(card(of('ready', { subtype: { ko: 'x', vi: 'Rau củ & trái cây' } }), 'vi'), 'Sinh điểm · Gợi ý: Rau củ & trái cây');
});

test('default supplier: only while it is still the one this receipt brought', () => {
  const previous = { name: 'Sinh điểm', partnerId: null }, l = extra => ({ id: 20, reason: 'purchase', source: 'edit_form', change_quantity: 0, correction_of_inventory_log_id: 1, prev_supplier: 'Sinh điểm', new_supplier: 'Chợ', ...extra });
  const own = l({ id: 10, correction_of_inventory_log_id: 1 });
  const block = (later = [], item = previous, before = previous, logs = [...later, own]) => defaultSupplierBlock({ item, previous: before, later: logs, rootId: 1, editedLogId: 10 });
  assert.equal(block([l({ correction_of_inventory_log_id: null })]), 'edited_elsewhere', 'an edit by hand saved as a purchase of nothing');
  assert.equal(block([l({ correction_of_inventory_log_id: 1 })]), 'receipt_changed', 'the receipt was edited again');
  assert.equal(block([], previous, previous, []), 'receipt_changed', 'the edit itself is not seen');
  assert.equal(block([l({ correction_of_inventory_log_id: 99 }), l({ reason: 'sale_deduction', source: 'pos', correction_of_inventory_log_id: null, prev_supplier: null })]), null);
  assert.equal(block([l({ correction_of_inventory_log_id: null, change_quantity: 2 })]), 'newer_receipt');
  assert.equal(block([l({ reason: 'other', correction_of_inventory_log_id: null, prev_supplier: 'A', new_supplier: 'Sinh điểm' })]), 'edited_elsewhere');
  assert.equal(block([], { name: 'Sinh điểm', partnerId: 9 }), 'edited_elsewhere');
  assert.equal(block([], { name: 'Khác', partnerId: null }), 'edited_elsewhere');
  assert.equal(block([], { name: null, partnerId: null }, { name: null, partnerId: null }), 'edited_elsewhere');
});
