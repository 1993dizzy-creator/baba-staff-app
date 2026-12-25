// BABA-TABLE-HOME-01-PARTIAL-FIX: production migration chain + synthetic facts for display evidence.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import * as core from '../../lib/pos/cukcuk/open-orders-core.ts';
import { BABA_TABLES } from '../../lib/sales/baba-table-catalog.ts';
import { scope, CHAIN } from './tables-cleaning-fixture.mjs';
import { cleaningServiceFixture } from './tables-cleaning-service-fixture.mjs';
import { autoContext } from './tables-auto-normal-fixture.mjs';
import { loadTs } from './sales-auth-harness.mjs';
import * as autoNormal from '../../lib/sales/table-auto-normal.ts';

export const sql = name => readFileSync(new URL(`../../supabase/migrations/${name}`, import.meta.url), 'utf8');
/** Between automatic normal and the 40001 -> PT409 migration, in production order. */
export { CHAIN };
export const DISPLAY = sql('20261224161754_tables_display_evidence.sql');
/** FIX-02: execution keys of merges proven at payment + 15-minute return. */
export const PROOF = sql('20261224163653_tables_merge_proof_15min.sql');
/** FIX-03: an ending whose receipt evidence ended releases its own order only. */
export const RELEASE = sql('20261224175909_pos_open_orders_closure_release.sql');
export const branchId = scope.split(':')[1];
export const idOf = name => BABA_TABLES.find(t => t.MapObjectName === name).MapObjectID;
export const nameOf = id => BABA_TABLES.find(t => t.MapObjectID === id).MapObjectName;
export const ago = minutes => new Date(Date.now() - minutes * 60_000).toISOString();

/** The collector's evidence hash (commit_merge_v1) for a merge closed by this receipt without a link. */
export const seal = (db, receipt) => db.query(`update pos_open_orders_private.orders m set closure_evidence_hash=(select md5(concat_ws('|',x.id::text,
    lower(m.closure_merged_into_order_id),x.branch_id,x.business_date::text,trim_scale(x.total_amount)::text,pos_open_orders_private.merge_receipt_menu_v2(x.raw_json)::text,
    (select jsonb_agg(n.order_id order by n.order_id) from pos_open_orders_private.orders n where n.closure_receipt_id=x.id)::text))
   from pos_sales_receipts x where x.id=m.closure_receipt_id) where m.closure_receipt_id=$1::bigint`, [receipt]);
/** A stored order row, as the collector leaves it. */
export async function putOrder(db, day, id, { table = null, start = 60, status = 4, quarantined = null, closedBy = null, into = null, link = null } = {}) {
  await db.query(`insert into pos_open_orders_private.orders(scope,business_date,order_id,order_no,status,status_class,order_date,total_amount,table_name,has_lines,run_id,observed_at,
     closure_receipt_id,closure_merged_into_order_id,closure_confirmed_at,merge_target_order_id,merge_linked_at,merge_target_table)
    values($1,$2,$3,$3,$4,$5,clock_timestamp()-make_interval(mins=>$6),100000,$7,false,'00000000-0000-4000-8000-000000000001',clock_timestamp()-interval '1 minute',
     $8::bigint,$9::text,case when $8::bigint is null then null else clock_timestamp() end,$10::text,case when $10::text is null then null else clock_timestamp() end,case when $10::text is null then null else 'BAR6, 8' end)`,
  [scope, day, id, status, status === 1 ? 'open' : status === 4 ? 'paid_candidate' : status === 5 ? 'canceled' : 'unknown', start, table, closedBy, into, link]);
  if (into && !link) await seal(db, closedBy);
  if (quarantined !== null) await db.query(`update pos_open_orders_private.orders set quarantined_at=clock_timestamp(),quarantine_reason='vanished_unconfirmed' where order_id=$1`, [id]);
}
export async function putReceipt(db, day, id, orderId, table, { paidAgo = 20, status = 3, canceled = false, amount = 100000,
  details = table?.includes(',') ? [{ RefDetailType: 1, ItemID: 'item', ItemName: 'Synthetic', Quantity: 1, UnitPrice: amount, Amount: amount }] : [] } = {}) {
  await db.query(`insert into pos_sales_receipts(id,source,branch_id,business_date,payment_status,is_canceled,total_amount,final_amount,ref_date,ref_no,raw_json)
    values($1::bigint,'cukcuk',$2,$3,$4,$5,$6,$6,clock_timestamp()-make_interval(mins=>$7),$8,$9)`, [id, branchId, day, status, canceled, amount, paidAgo, String(id),
    JSON.stringify({ OrderId: orderId, TableName: table, DiscountAmount: 0, PromotionAmount: 0, PromotionItemsAmount: 0, SAInvoiceDetails: details })]);
}
/** The real claim: a live `collecting` lease, no POS access. */
export async function claim(db, day) {
  const run = randomUUID(), owner = randomUUID();
  await db.query('select public.pos_open_orders_claim($1,$2,$3,$4,$5,0)', [run, owner, scope, branchId, day]);
  return { finish: () => db.query("update pos_open_orders_private.runs set status='failed',finished_at=clock_timestamp(),lease_until=clock_timestamp() where id=$1", [run]) };
}

// --- the real collector on a scripted transport (for the 2026-12-24 22:42 board) ---
const FIELDS = { pos_open_orders_claim: ['p_run_id', 'p_owner_token', 'p_scope', 'p_branch_id', 'p_business_date'],
  pos_open_orders_commit: ['p_run_id', 'p_owner_token', 'p_manifest', 'p_orders'], pos_open_orders_read: ['p_scope', 'p_business_date'],
  pos_open_orders_fail: ['p_run_id', 'p_owner_token', 'p_code'] };
async function rpc(db, name, args) {
  const values = FIELDS[name].map(key => typeof args[key] === 'object' ? JSON.stringify(args[key]) : args[key]);
  if (name === 'pos_open_orders_claim') values.push(0);
  try { return (await db.query(`select public.${name}(${values.map((_, i) => '$' + (i + 1)).join(',')}) as result`, values)).rows[0].result; }
  catch (error) { throw Error(core.openOrdersRpcErrorCode(error)); }
}
const line = id => ({ detailId: id + '-l', parentDetailId: null, additionId: null, itemId: 'item-' + id, itemName: 'Synthetic', unitName: null,
  quantity: 1, price: 100000, amount: 100000, lineStatus: 1, isOption: false, isOrphanOption: false, isCanceled: false });
export const receiptRows = async (db, day) => (await db.query(`select id, branch_id, business_date::text bd, payment_status, is_canceled, total_amount, discount_amount,
  raw_json r, ref_date from public.pos_sales_receipts where source='cukcuk' and business_date in ($1::date, $1::date + 1) order by id`, [day])).rows
  .map(x => ({ orderId: x.r.OrderId ?? '', receiptId: Number(x.id), paymentStatus: x.payment_status, isCanceled: x.is_canceled, businessDate: x.bd, branchId: x.branch_id,
    totalAmount: Number(x.total_amount), discountAmount: Number(x.discount_amount), headerDiscounts: [x.r.DiscountAmount, x.r.PromotionAmount, x.r.PromotionItemsAmount],
    details: x.r.SAInvoiceDetails, tableName: x.r.TableName, refDate: x.ref_date ? new Date(x.ref_date).toISOString() : null }));

export const ORDINARY = ['1', '4', '5', '6', '7', '12', '14', '17', '18', 'BAR1'], EXPIRED = ['5', '6'], OCCUPIED = ['2', '11', '13', '15', '16'];
/** The 22:42 board with synthetic ids and amounts: 10 ordinary payments, "BAR6, 8" merged and paid
 * between two runs, BAR9 with a second unpaid bill, BAR11 with a vanished and a Status 2 order. */
export async function board2242(db, day, observer) {
  await db.exec('delete from pos_sales_receipts');
  const row = (id, table, start, extra = {}) => ({ orderId: id, orderNo: id, status: 1, statusClass: 'open', orderDate: ago(start), businessDate: day,
    tableName: table, totalAmount: 100000, lines: [line(id)], ...extra });
  const open = OCCUPIED.map(t => row('o' + t, t, 50)), six = row('m-six', 'BAR6', 70), eight = row('m-eight', '8', 60);
  const vanished = row('q-old', 'BAR11', 55), s2 = row('s2', 'BAR11', 80, { status: 2, statusClass: 'unknown' });
  const paid = [...ORDINARY, 'BAR9'].map(t => row('p' + t.toLowerCase(), t, 75));
  const p_run_id = randomUUID(), p_owner_token = randomUUID();
  await rpc(db, 'pos_open_orders_claim', { p_run_id, p_owner_token, p_scope: scope, p_branch_id: branchId, p_business_date: day });
  await rpc(db, 'pos_open_orders_commit', { p_run_id, p_owner_token, p_manifest: {}, p_orders: [...open, six, eight, vanished, s2, ...paid] });
  const details = orders => orders.map(o => ({ RefDetailType: 1, ItemID: o.lines[0].itemId, ItemName: 'Synthetic', Quantity: 1, UnitPrice: 100000, Amount: 100000 }));
  let id = 100;
  for (const o of paid) await putReceipt(db, day, ++id, o.orderId, o.tableName, { paidAgo: 45, details: details([o]) });
  await putReceipt(db, day, ++id, 's2', 'BAR9', { paidAgo: 50, status: 1, details: details([s2]) });
  await putReceipt(db, day, ++id, 'm-six', 'BAR6, 8', { paidAgo: 45, amount: 200000, details: details([six, eight]) });
  const header = (o, extra = {}) => ({ Id: o.orderId, No: o.orderNo, Date: o.orderDate, Status: o.status, TotalAmount: o.totalAmount, TableName: o.tableName, ...extra });
  const listed = [...open, s2], rows = [...listed.map(o => header(o)), ...[...paid, { ...six, totalAmount: 200000 }].map(o => header(o, { Status: 4, TableName: null }))];
  const transport = { login: async () => {}, sleep: async () => {}, send: async request => {
    if (request.kind === 'page') return { status: 200, json: { Success: true, Total: rows.length, Data: rows } };
    const known = listed.find(o => o.orderId === request.orderId);
    return { status: 200, json: { Success: true, Data: known ? { ...header(known), OrderDetails: known.lines.map(l => ({ Id: l.detailId, ItemId: l.itemId,
      ParentId: null, AdditionId: null, ItemName: l.itemName, Quantity: 1, Price: l.price, Amount: l.amount, Status: 1 })) }
      : { Id: '00000000-0000-0000-0000-000000000000', Date: '0001-01-01T00:00:00', Status: 0, TotalAmount: 0, OrderDetails: [] } } };
  } };
  const tryCollect = async (deps = {}) => {
    const result = await core.runOpenOrderSync({ rpc: (n, a) => rpc(db, n, a), transport, uuid: randomUUID,
      loadReceiptEvidence: () => receiptRows(db, day), loadMergeReceiptEvidence: () => receiptRows(db, day), onCommitted: observer, ...deps },
    { scope, branchId, businessDate: day, windowFrom: new Date(`${day}T03:00:00+07:00`).toISOString(), cutoff: '03:00' });
    return result;
  };
  const collect = async () => { const result = await tryCollect(); assert.equal(result.status, 'committed', JSON.stringify(result)); };
  await collect();
  /** What the POS shows next: a guest's open order, then the same order paid (Status 4, no table name). */
  const guest = (id, table, start = 0) => { const order = row(id, table, start); listed.push(order); rows.push(header(order)); return order; };
  /** Merged in the POS: `from` disappears, `into` holds both tables and menus. */
  const merge = (into, from) => { listed.splice(listed.indexOf(from), 1); rows.splice(rows.findIndex(r => r.Id === from.orderId), 1);
    Object.assign(into, { tableName: into.tableName + ', ' + from.tableName, lines: [...into.lines, ...from.lines], totalAmount: into.totalAmount + from.totalAmount });
    Object.assign(rows.find(r => r.Id === into.orderId), { TableName: into.tableName, TotalAmount: into.totalAmount }); };
  const cancel = receipt => db.query('update pos_sales_receipts set is_canceled=true,payment_status=4,status_changed_at=clock_timestamp() where id=$1', [receipt]);
  const bill = (receiptId, order, paidAgo = 0) => putReceipt(db, day, receiptId, order.orderId, order.tableName, { paidAgo, amount: order.totalAmount, details: details(order.lines.map(l => ({ lines: [l] }))) });
  const pay = async (order, receiptId) => { listed.splice(listed.indexOf(order), 1);
    Object.assign(rows.find(r => r.Id === order.orderId), { Status: 4, TableName: null });
    await bill(receiptId, order); };
  return { collect, tryCollect, guest, pay, merge, cancel, bill, listed, rows, transport, mergedReceipt: id, mergedDetails: details([six, eight]) };
}

const ENV = ['BABA_TABLE_CLEANING_ENABLED', 'POS_OPEN_ORDERS_READ_ENABLED', 'BABA_TABLE_AUTO_NORMAL_ENABLED', 'BABA_TABLE_AUTO_NORMAL_ACTIVATION'];
/** The real server module and payment observer on one PGlite database. */
export async function run(options, body) {
  const saved = ENV.map(n => process.env[n]), f = await cleaningServiceFixture({ auto: true, chain: CHAIN, after: [DISPLAY], ...options });
  ENV.slice(0, 3).forEach(n => { process.env[n] = 'true'; }); process.env[ENV[3]] = f.activation;
  f.calls = []; const original = f.adapter.rpc; f.adapter.rpc = (name, args) => { f.calls.push(name); return original(name, args); };
  f.worker = loadTs('lib/sales/table-payment-observer-server.ts', { 'server-only': {}, '@/lib/supabase/server': { supabaseServer: f.adapter },
    './table-auto-normal': autoNormal, './table-cleaning-server': f.service });
  f.states = async () => Object.fromEntries((await f.service.readCleaningState()).overview.tables.map(t => [t.name, t.state]));
  f.auto = () => autoContext(f.db, f.day, f.activation);
  f.count = async table => (await f.db.query(`select count(*)::int n from table_operations_private.${table}`)).rows[0].n;
  try { await body(f); } finally { await f.db.close(); ENV.forEach((n, i) => saved[i] === undefined ? delete process.env[n] : process.env[n] = saved[i]); }
}
export const having = (states, state) => Object.keys(states).filter(n => states[n] === state).sort();
export const expire = (f, names, minutes = 40) => f.db.query(`update table_operations_private.payment_observations set first_verified_at=clock_timestamp()-make_interval(secs=>$2) where table_id=any($1::uuid[])`, [names.map(idOf), minutes * 60]);
