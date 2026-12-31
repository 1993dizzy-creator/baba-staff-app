// A waiting supplier chosen in the receipt edit against real registrations: real route, real migrations, real PostgreSQL sessions
// (synthetic rows, throwaway local cluster). One template database before and one after the FIX-04 migration, a copy per scenario.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { startPushCluster } from './push-native-pg.mjs';
import { loadTs } from './sales-auth-harness.mjs';
import { supplierAliasFixture } from './supplier-alias-fixture.mjs';
import { definition, installStandaloneJournal } from './inventory-writer-integration-fixture.mjs';
import * as defaultSupplier from '../../lib/inventory/default-supplier.ts';
import * as duplicatePartner from '../../lib/partners/duplicate-partner.ts';
import * as selectOptions from '../../lib/partners/select-options.ts';

const m = name => readFileSync('supabase/migrations/' + name, 'utf8');
export const NAME = 'Trái cây Hoàng Phương', OLD = 'Nguồn Cũ';
export const LOCK_MIGRATION = '20261231163454_inventory_receipt_supplier_choice_lock.sql';
/** `production`: function definitions read from production, used in place of the repository ones where the two differ. */
export async function startSupplierChoice({ production = [] } = {}) {
  const cluster = await startPushCluster('supplier-choice', { bare: true }), { admin } = cluster, open = new Set();
  const connect = async database => { const c = new pg.Client({ host: '127.0.0.1', port: admin.port, user: admin.user, database, statement_timeout: 60000 }); await c.connect(); open.add(c); return c; };
  const close = async c => { open.delete(c); await c.end(); };
  // Copies of throwaway databases need no disk flush; locks and visibility are the same.
  await admin.query('alter system set fsync = off'); await admin.query('select pg_reload_conf()');
  await admin.query('create role postgres superuser'); await admin.query('create database template_old');
  const base = await connect('template_old');
  class Database { exec(sql) { return base.query(sql); } query(sql, args) { return base.query(sql, args); } }
  const db = await supplierAliasFixture(Database);
  await db.exec(`alter table business_partners add column if not exists partner_type text not null default 'other', add column if not exists created_at timestamptz default now(), add column if not exists updated_at timestamptz default now();
    create sequence qa_partner_ids start 100; alter table business_partners alter column id set default nextval('qa_partner_ids');
    create unique index business_partners_name_unique on business_partners(lower(btrim(name)));
    alter table business_partner_ledger_parties add primary key (business_partner_id), add foreign key (business_partner_id) references business_partners(id), add foreign key (ledger_party_id) references ledger_parties(id);
    alter table ledger_parties add column if not exists default_payment_term_days integer, add column if not exists updated_at timestamptz default now();
    create sequence if not exists qa_item_ids start 1000;`);
  await db.exec(`alter table business_partner_audit_logs add column if not exists before_snapshot jsonb;
    alter table inventory add foreign key(supplier_partner_id) references business_partners(id); alter table inventory_logs add foreign key(purchase_supplier_partner_id) references business_partners(id)`);
  await db.exec(m('20261105160000_business_partner_name_key_unique.sql'));
  const schedule = m('20261103095812_support_partner_settlement_schedule.sql').replaceAll('\r', '');
  for (const fn of ['business_partner_create_v4', 'business_partner_update_v4']) { await db.exec(definition(schedule, 'public.' + fn)); await db.exec(`alter function ${fn} owner to postgres; revoke all on function ${fn} from public, anon, authenticated; grant execute on function ${fn} to service_role`); }
  await db.exec(m('20261229173519_inventory_partner_fk_lock_compatibility.sql'));
  const bridge = m('20260824152518_auto_link_business_partners_to_ledger.sql').replaceAll('\r', '');
  for (const fn of ['ensure_ledger_party_v1', 'sync_ledger_party_trigger_v1', 'sync_supplier_ledger_mapping_trigger_v1']) await db.exec(definition(bridge, 'public.business_partner_' + fn));
  for (const trigger of ['business_partner_sync_ledger_party_trg', 'business_partner_sync_supplier_ledger_mapping_trg']) { const i = bridge.indexOf('create trigger ' + trigger); await db.exec(bridge.slice(i, bridge.indexOf(';', i) + 1)); }
  await db.exec(definition(m('202608230004_fix_business_partner_fund_account_eligibility.sql').replaceAll('\r', ''), 'public.business_partner_fund_account_is_eligible_v1'));
  await db.exec(m('20261030180000_inventory_receipt_supplier_all_staff.sql'));
  // The names wait for registration through the real resolver; receipt 200 is not booked (its supplier is not registered).
  for (const name of [NAME, OLD]) await db.query('select business_partner_resolve_inventory_supplier_v1($1,null,1)', [name]);
  await db.exec(`insert into inventory(id,quantity,purchase_price,item_name,item_name_vi,supplier,unit,category,updated_at,supplier_partner_id) values (2,3,30000,'수박','Dưa hấu','${OLD}','kg','Drinks','2026-10-11T03:00:00Z',null),(3,3,30000,'포도','Nho','${NAME}','kg','Drinks','2026-10-11T03:00:00Z',null);
    insert into inventory_logs(id,item_id,item_name,item_name_vi,category,category_vi,unit,change_quantity,new_purchase_price,new_supplier,purchase_supplier_partner_id,business_date,source,reason,actor_username,source_actor_user_id,created_at,action,prev_quantity,new_quantity)
      values (200,2,'수박','Dưa hấu','Drinks','Nuoc','kg',3,30000,'${OLD}',null,'2026-10-11','edit_form','purchase','staff',1,'2026-10-11T03:00:00Z','update',0,3),
      (300,3,'포도','Nho','Drinks','Nuoc','kg',3,30000,'${OLD}',null,'2026-10-11','edit_form','purchase','staff',1,'2026-10-11T03:00:00Z','update',0,3);
    update inventory_logs set purchase_supplier_partner_id=10 where id=100;
    select ledger_project_inventory_purchase_log_v1(200,1); select ledger_project_inventory_purchase_log_v1(300,1);`);
  await installStandaloneJournal(db);
  const signed = m('20261102142849_pos_signed_projection_epochs_and_handoff.sql');
  await db.exec('create schema pos_signed_private');
  await db.exec(signed.slice(signed.indexOf('create table pos_signed_private.rpc_successors'), signed.indexOf("do $$ declare n text;begin\n foreach n in array array['epochs'")));
  await db.exec(signed.slice(signed.indexOf('-- Update only the contract resolver'), signed.indexOf('create function public.pos_signed_compare')));
  for (const name of ['20261104170000_inventory_receipt_edit_month_and_paid_billed.sql', '20261105120000_inventory_paid_receipt_billed_increase.sql', '20261108170000_inventory_receipt_edit_writer_successor.sql', '20261206120638_supplier_alias_work_notifications.sql']) await db.exec(m(name));
  if (production.length) await db.exec('create table if not exists inventory_ledger_private.purchase_category_rules(item_id bigint, supplier_partner_id bigint, category_id bigint, starts_at timestamptz)');
  for (const definition of production) await db.exec(definition);
  // One writer that still runs its first contract, as most do in production.
  await db.exec(`create function public.qa_first_contract() returns jsonb language sql as $$ select '{}'::jsonb $$;
    insert into inventory_writer_private.rpc_contracts(function_oid,signature,name,original_definition,original_body,installed_body) select oid, oid::regprocedure::text, proname, prosrc, prosrc, prosrc from pg_proc where proname = 'qa_first_contract'`);
  // As in production: the receipt edit and four other writers have a registered successor, and the registry is immutable.
  await db.exec(`update pos_signed_private.rpc_successors s set installed_body = p.prosrc from pg_proc p where p.oid = s.function_oid;
    insert into pos_signed_private.rpc_successors select c.function_oid, 'earlier ' || c.name, p.prosrc from inventory_writer_private.rpc_contracts c join pg_proc p on p.oid = c.function_oid
      where c.name not in ('inventory_apply_purchase_receipt_edit_v1', 'qa_first_contract') order by c.function_oid limit 4;
    alter table pos_signed_private.rpc_successors enable row level security;
    create trigger immutable before update or delete on pos_signed_private.rpc_successors for each row execute function inventory_writer_private.immutable();
    create trigger no_truncate before truncate on pos_signed_private.rpc_successors for each statement execute function inventory_writer_private.immutable();`);
  await close(base);
  await admin.query('create database template_new template template_old');
  const next = await connect('template_new'); await next.query(m(LOCK_MIGRATION)); await close(next);
  let n = 0, queue = Promise.resolve();
  const inTurn = task => (queue = queue.then(task, task));
  return {
    /** A fresh copy: `a` the receipt edit, `b` the other admin, `c` a third session, `look` reads what is committed. */
    async scenario({ migrated = true } = {}) {
      const name = `choice_${++n}`;
      await inTurn(() => admin.query(`create database ${name} template ${migrated ? 'template_new' : 'template_old'}`));
      const [a, b, c, look] = await Promise.all([connect(name), connect(name), connect(name), connect(name)]);
      return { a, b, c, look, end: async () => { for (const client of [a, b, c, look]) await close(client); await inTurn(() => admin.query(`drop database ${name}`)); } };
    },
    stop: async () => { for (const c of [...open]) await close(c).catch(() => {}); await cluster.stop(); },
  };
}

export const q = async (client, sql, args) => (await client.query(sql, args)).rows;
const ident = name => { assert.match(name, /^[a-z_0-9]+$/); return name; };

/** The part of the Supabase client the route uses, on one connection; `at` runs between two statements of the route. */
function adapter(client, at, journal) {
  const answer = async (kind, name, run) => {
    await at(`before:${kind}:${name}`);
    let result; try { result = { data: await run(), error: null }; } catch (error) { result = { data: null, error: { code: error.code, message: error.message } }; }
    await at(`after:${kind}:${name}`); return result;
  };
  const writer = loadTs('lib/inventory/writer-rpc.ts', { 'server-only': {}, 'node:crypto': { createHash } });
  const direct = (name, args) => answer('rpc', name, async () => (await q(client, `select to_jsonb(public.${ident(name)}(${Object.keys(args).map((key, n) => `${ident(key)} => $${n + 1}`).join(',')})) r`,
      Object.values(args).map(value => (value !== null && typeof value === 'object' ? JSON.stringify(value) : value))))[0].r);
  return {
    // `journal`: what the route does in the journal mode of the server, chosen per call because these tests run side by side.
    rpc: (name, args) => (journal && name === 'inventory_apply_purchase_receipt_edit_v1' ? writer.inventoryWriterRpc({ rpc: direct }, name, args, args.p_actor_user_id) : direct(name, args)),
    from(table) {
      const where = [], args = []; let columns = '*', order = '', limit = '', single = false;
      const compare = (column, sign, value) => { args.push(value); where.push(`${ident(column)} ${sign} $${args.length}`); return query; };
      const query = {
        select(value) { columns = value.split(',').map(column => ident(column.trim())).join(','); return query; }, eq: (column, value) => compare(column, '=', value), gt: (column, value) => compare(column, '>', value), neq: (column, value) => compare(column, '<>', value),
        or(value) { where.push(`(${value.split(',').map(part => { const [, column, id] = /^([a-z_]+)\.eq\.(\d+)$/.exec(part); return `${column} = ${id}`; }).join(' or ')})`); return query; },
        order(column, { ascending = true } = {}) { order = ` order by ${ident(column)}${ascending ? '' : ' desc'}`; return query; }, limit(count) { limit = ` limit ${Number(count)}`; return query; },
        maybeSingle() { single = true; return query; }, single() { single = true; return query; },
        then: (resolve, reject) => answer('read', table, async () => { const data = (await q(client, `select to_jsonb(x) r from (select ${columns} from public.${ident(table)}${where.length ? ` where ${where.join(' and ')}` : ''}${order}${limit}) x`, args)).map(row => row.r); return single ? data[0] ?? null : data; }).then(resolve, reject),
      };
      return query;
    },
  };
}
export function route(client, { at = async () => {}, role = 'owner', id = 2, itemId = 1, logId = 100, businessDate = '2026-10-11', journal = false } = {}) {
  const db = adapter(client, at, journal), scheduled = [];
  const normalize = loadTs('lib/inventory/normalize.ts');
  const { PATCH } = loadTs('app/api/inventory/items/route.ts', {
    'next/server': { NextResponse: { json: (body, init) => Response.json(body, init) } }, '@supabase/supabase-js': { createClient: () => db },
    '@/lib/auth/server-auth': { getAuthenticatedActor: async () => ({ ok: true, actor: { id, name: 'Session actor', username: 'qa', role } }) },
    '@/lib/inventory/number': loadTs('lib/inventory/number.ts'), '@/lib/inventory/keg-progress': {}, '@/lib/inventory/normalize': normalize,
    '@/lib/inventory/items-server': { canToggleInventoryItemActiveStatus: () => true }, '@/lib/inventory/duplicate-item': loadTs('lib/inventory/duplicate-item.ts', { './normalize.ts': normalize }),
    '@/lib/inventory/inventory-business-time': { resolveInventoryBusinessDate: async () => ({ businessDate }) },
    '@/lib/inventory/purchase-correction-policy': loadTs('lib/inventory/purchase-correction-policy.ts'), '@/lib/inventory/billed-amount': loadTs('lib/inventory/billed-amount.ts'),
    '@/lib/inventory/price-logs': {}, '@/lib/ledger/inventory-projection': {},
    // The part of the resolver for a chosen partner: the active partner of this id.
    '@/lib/inventory/supplier-partners-server': { applyResolvedInventorySupplier: value => value, resolveInventorySupplier: async ({ payload }) => {
      const { data } = await db.from('business_partners').select('id,name,is_active').eq('id', payload.supplierPartnerId).maybeSingle();
      if (!data?.is_active) throw new Error('invalid_partner'); return { supplier: data.name, supplier_partner_id: Number(data.id) }; } },
    '@/lib/notifications/supplier-alias': { scheduleSupplierAliasNotifications: alias => scheduled.push(alias) }, '@/lib/notifications/inventory-projection': { scheduleCommittedProjectionResult() {} },
    '@/lib/notifications/work': { scheduleWorkNotificationSweep() {} }, '@/lib/partners/select-options': selectOptions, '@/lib/inventory/default-supplier': defaultSupplier, '@/lib/partners/duplicate-partner': duplicatePartner,
    '@/lib/inventory/reasons': loadTs('lib/inventory/reasons.ts'), '@/lib/inventory/parts': loadTs('lib/inventory/parts.ts'),
    '@/lib/inventory/writer-rpc': loadTs('lib/inventory/writer-rpc.ts', { 'server-only': {}, 'node:crypto': { createHash } }),
  });
  return { scheduled, async edit(choice, extra = {}, payload = {}) {
    const [item] = await q(client, 'select to_jsonb(i) i from inventory i where id=$1', [itemId]);
    const [last] = await q(client, 'select id::int from inventory_logs where id=$1 or correction_of_inventory_log_id=$1 order by id desc limit 1', [logId]);
    const response = await PATCH(new Request('http://test', { method: 'PATCH', body: JSON.stringify({ mode: 'purchase-receipt-edit', id: itemId, purchaseLogId: logId, expectedQuantity: item.i.quantity, expectedUpdatedAt: item.i.updated_at,
      supplierChoice: choice, expectedReceiptLogId: last.id, ...extra, payload: { quantity: 10, purchase_price: 20000, supplier: 'typed', supplierPartnerId: choice.kind === 'partner' ? choice.id : null, note: null, reason: 'QA', ...payload } }) }));
    return { status: response.status, body: await response.json() };
  } };
}

