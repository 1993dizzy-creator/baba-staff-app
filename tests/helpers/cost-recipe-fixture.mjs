// BABA-POS-MAPPING-RENEWAL-01-P1: the real cost recipe migration, routes and loader on a throwaway local PostgreSQL.
// Synthetic rows only; never a production DB. Files are read from the current directory.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { load } from './extra-work-notification-fixture.mjs';
import { startPushCluster } from './push-native-pg.mjs';

pg.types.setTypeParser(1082, value => value); pg.types.setTypeParser(20, Number);
export const MIGRATION = readFileSync('supabase/migrations/20261226160234_pos_cost_recipes.sql', 'utf8');
// The columns this feature reads, with production types, plus the tables that must never change.
const BASE = `
  create table users(id bigint primary key, username text, name text, role text, is_active boolean not null, app_login_enabled boolean default true);
  create table inventory(id bigint primary key, item_name text not null, item_name_vi text, code text, part text not null, unit text not null, quantity numeric not null default 5,
    purchase_price numeric, package_content_quantity numeric, package_content_unit text, is_active boolean not null default true, category text, category_vi text);
  create table inventory_price_logs(id bigint generated always as identity, item_id bigint not null, new_price numeric not null, business_date date not null, changed_at timestamptz not null);
  create table pos_products(id bigint primary key, source text not null default 'cukcuk', branch_id text, pos_item_id text, item_code text, item_name text not null, item_name_vi text, category_name text, unit_price numeric not null default 0, is_active boolean not null default true, raw_json jsonb);
  create table pos_item_mappings(id bigint primary key, pos_product_id bigint references pos_products(id) on update cascade on delete restrict,
    target_type text not null default 'product', pos_option_id text, mapping_type text not null, inventory_item_id bigint references inventory(id) on delete restrict,
    quantity_multiplier numeric(12,4) not null default 1, source_quantity numeric check(source_quantity > 0), source_unit text,
    is_active boolean not null default true, archived_at timestamptz,
    source_package_content_quantity numeric check(source_package_content_quantity > 0), source_package_content_unit text,
    mapping_version integer not null default 1 check(mapping_version > 0), pos_item_code text unique, pos_product_code_snapshot text,
    updated_at timestamptz not null default now(), updated_by text,
    check ((mapping_type='direct') = (inventory_item_id is not null)),
    check ((target_type='product' and pos_option_id is null) or (target_type='option' and pos_option_id is not null)));
  create unique index pos_item_mappings_active_product_uidx on pos_item_mappings(pos_product_id)
    where target_type='product' and is_active and archived_at is null and pos_product_id is not null;
  create unique index pos_item_mappings_active_option_uidx on pos_item_mappings(pos_product_id,pos_option_id)
    where target_type='option' and is_active and archived_at is null and pos_product_id is not null and pos_option_id is not null;
  create function public.set_updated_at() returns trigger language plpgsql set search_path to public as $$
    begin new.updated_at=now(); return new; end $$;
  create trigger trg_pos_item_mappings_updated_at before update on pos_item_mappings
    for each row execute function public.set_updated_at();
  create table pos_item_mapping_recipes(id bigint primary key, mapping_id bigint not null, inventory_item_id bigint not null, quantity_per_pos_unit numeric(12,4) not null check (quantity_per_pos_unit > 0),
    source_quantity numeric check (source_quantity > 0), source_unit text, is_active boolean not null default true,
    source_package_content_quantity numeric check (source_package_content_quantity > 0), source_package_content_unit text, is_required boolean default true, version integer default 1);
  create table inventory_keg_tracking_mappings(id bigint primary key, target_type text not null,
    pos_product_id bigint not null references pos_products(id) on delete restrict,
    inventory_item_id bigint not null references inventory(id) on delete restrict,
    quantity_per_pos_unit numeric not null, unit text not null, is_active boolean not null, updated_at timestamptz not null default now(),
    pos_option_id text, updated_by text, check(quantity_per_pos_unit > 0 and unit='ml'),
    check ((target_type='product' and pos_option_id is null) or (target_type='option' and pos_option_id is not null)));
  create unique index inventory_keg_tracking_product_active_uidx on inventory_keg_tracking_mappings(pos_product_id)
    where target_type='product' and is_active;
  create unique index inventory_keg_tracking_option_active_uidx on inventory_keg_tracking_mappings(pos_product_id,pos_option_id)
    where target_type='option' and is_active;
  create table pos_sales_receipts(id bigint primary key, business_date date not null default '2026-12-26', payment_status integer, is_canceled boolean not null default false);
  create table pos_sales_receipt_lines(id bigint generated always as identity, receipt_id bigint, ref_detail_id text, parent_ref_detail_id text, business_date date not null, item_id text, quantity numeric not null, final_amount numeric not null, item_code text, item_name text, inventory_item_type integer, mapping_status text not null default 'unmapped',
    ref_detail_type integer default 1, is_option boolean not null default false, is_canceled boolean not null default false, is_excluded boolean not null default false, payment_status integer default 3, raw_json jsonb not null default '{}');
  create table inventory_logs(id bigint, item_id bigint); create table inventory_keg_sessions(id bigint, inventory_item_id bigint); create table pos_inventory_deductions(id bigint, mapping_id bigint);
  insert into users values(1,'own','Owner','owner',true),(2,'lead','Leader','leader',true),(3,'st','Staff','staff',true),(4,'old','Old','manager',false),(5,'mas','Master','master',true),(6,'man','Manager','manager',true),(7,'ex','Ex','owner',false);
  insert into inventory(id,item_name,code,part,unit,purchase_price,package_content_quantity,package_content_unit,is_active) values
    (1,'진','Y1','bar','Chai',380000,700,'ml',true),(2,'밀가루',null,'kitchen','Kg',25000,null,null,true),(3,'파슬리',null,'kitchen','Kg',null,null,null,true),(4,'파슬리',null,'kitchen','Gói',90000,220,'g',true),(5,'구형',null,'kitchen','Kg',1000,null,null,false),(6,'생맥주','L3','hall','Keg',2350000,20000,'ml',true);
  update inventory set category = '진', category_vi = 'Gin' where id = 1;
  insert into inventory_price_logs(item_id,new_price,business_date,changed_at) values(1,350000,'2026-10-01','2026-10-01'),(1,380000,'2026-12-01','2026-12-01'),(2,20000,'2026-12-02','2026-12-02');
  insert into pos_products(id,pos_item_id,item_code,item_name,unit_price,raw_json) values(1,'p1','A1','Pizza',250000,'{}'),(2,'p2','T3','Highball',0,'{"AdditionCategories":[{"Id":"g","Additions":[{"Id":"jack","Description":"Jack","Price":170000},{"Id":"ice","Description":"Ice","Price":0},{"Id":"gone","Description":"Gone","Price":0,"InActive":true}]}]}'),
    (3,'p3','CB1','Set',690000,'{"Children":[{"Id":"p1","Code":"A1","Name":"Pizza","Quantity":1}]}'),(4,'p4','L3','Sapporo',70000,'{}');
  insert into pos_item_mappings(id,pos_product_id,target_type,pos_option_id,mapping_type,inventory_item_id) values(1,1,'product',null,'recipe',null),(2,2,'product',null,'ignore',null),(3,2,'option','jack','direct',1),(4,3,'product',null,'combo',null),(5,4,'product',null,'manual',null);
  insert into pos_item_mapping_recipes(id,mapping_id,inventory_item_id,quantity_per_pos_unit) values(1,1,2,0.2);
  insert into inventory_keg_tracking_mappings values(1,'product',4,6,330,'ml',true);
  insert into pos_sales_receipts(id,payment_status,is_canceled,business_date) values(1,3,false,'2026-12-26'),(2,3,true,'2026-12-26'),(3,1,false,'2026-12-26'),(4,3,false,'2026-11-26'),(5,3,false,'2026-11-27');`;
export const PROTECTED = ['inventory', 'inventory_logs', 'inventory_price_logs', 'inventory_keg_sessions', 'inventory_keg_tracking_mappings', 'pos_item_mappings', 'pos_item_mapping_recipes', 'pos_inventory_deductions', 'pos_products', 'pos_sales_receipts', 'pos_sales_receipt_lines', 'users'];


export async function costRecipeFixture() {
const cluster = await startPushCluster('cost-recipe', { bare: true }), { admin } = cluster;
// beforeRpc runs between what a route read and its RPC; afterRpc before the route sees the RPC's answer.
const hooks = { calls: [], actor: { id: 1, role: 'owner' }, beforeRpc: null, afterRpc: null };
// Just enough of PostgREST for these routes, on the service_role connection.
function from(table) {
  const where = [], params = []; let columns = '*', order = '', limit = '', single = false, update = null;
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); return api; };
  const api = {
    abortSignal: () => api,
    select(list) {
      const [own, embedded] = list.replace(/\s+/g, '').split(/,(?=\w+:\w+\()/);
      const names = text => text.split(',').map(part => { const [alias, name] = part.split(':'); return name ? `${name} as "${alias}"` : alias; }).join(',');
      columns = names(own);
      if (embedded) { const [, alias, child, inner] = embedded.match(/^(\w+):(\w+)\((.*)\)$/); columns += `,(select coalesce(json_agg(c),'[]') from (select ${names(inner)} from ${child} where version_id=${table}.id) c) as "${alias}"`; }
      return api;
    },
    update(values) {
      update = Object.entries(values).map(([key, value]) => {
        params.push(value);
        return `${key}=$${params.length}`;
      }).join(',');
      return api;
    },
    eq: (key, value) => add(`${key}=?`, value), in: (key, value) => add(`${key}=any(?)`, value), is: key => { where.push(`${key} is null`); return api; }, not: key => { where.push(`${key} is not null`); return api; },
    order: (key, options) => { order = ` order by ${key}${options?.ascending === false ? ' desc' : ''}`; return api; }, limit: n => { limit = ` limit ${n}`; return api; }, range: (a, b) => { limit = ` limit ${b - a + 1} offset ${a}`; return api; },
    maybeSingle: () => { single = true; return api; },
    then: (done, bad) => {
      hooks.calls.push(table);
      const filter = where.length ? ' where ' + where.join(' and ') : '';
      const query = update ? `update ${table} set ${update}${filter} returning ${columns}` : `select ${columns} from ${table}${filter}${order}${limit}`;
      return service.query(query, params)
        .then(result => ({ data: single ? result.rows[0] ?? null : result.rows, error: null }),
          error => ({ data: null, error: { code: error.code, message: error.message } })).then(done, bad);
    },
  };
  return api;
}
async function rpc(name, args, on = service) {
  hooks.calls.push(name); const keys = Object.keys(args);
  if (hooks.unavailableRpc === name) return { data: null, error: { code: 'PGRST202', message: `Could not find function public.${name}(...)` } };
  await hooks.beforeRpc?.(name);
  try { return { data: (await on.query(`select public.${name}(${keys.map((key, i) => `${key}=>$${i + 1}`)}) r`, keys.map(key => Array.isArray(args[key]) ? JSON.stringify(args[key]) : args[key]))).rows[0].r, error: null }; }
  catch (error) { return { data: null, error: error.code === '42883' && error.message.startsWith(`function public.${name}(`)
    ? { code: 'PGRST202', message: `Could not find the function public.${name}(${keys}) in the schema cache` }
    : { code: error.code, message: error.message } }; }
}
  // Supabase's default privileges: every new table and function is open to these roles unless revoked.
  await admin.query(`create role anon; create role authenticated; create role service_role bypassrls;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role; alter default privileges in schema public grant execute on functions to anon, authenticated, service_role; ${BASE}`);
  const service = await cluster.connect('service_role');
  const once = async (name, args) => { const result = await rpc(name, args, hooks.rpcConnection?.(args) ?? service); const hook = hooks.afterRpc; await hook?.(name); return result; };
  const stubs = new Map([['next/server', { NextResponse: { json: (value, init) => Response.json(value, init) } }], ['@/lib/supabase/server', { supabaseServer: {
    from, rpc: (...args) => { const pending = once(...args); pending.abortSignal = () => pending; return pending; },
  } }],
    ['@/lib/auth/server-auth', { requireRole: async roles => !hooks.actor ? { ok: false, status: 401, code: 'RELOGIN_REQUIRED' } : roles.includes(hooks.actor.role) ? { ok: true, actor: hooks.actor } : { ok: false, status: 403, code: 'FORBIDDEN' } }]]);
  const cache = new Map();
  const listRoute = load('app/api/admin/pos/menu-costs/route.ts', stubs, cache); const noCostRoute = load('app/api/admin/pos/menu-costs/no-cost/route.ts', stubs, cache); const recipeRoute = load('app/api/admin/pos/menu-costs/[recipeId]/route.ts', stubs, cache); const loader = load('lib/pos/menu-cost-server.ts', stubs, cache);
  const coreRoute = load('app/api/admin/pos/menu-costs/core/route.ts', stubs, cache);
  const optionPreparationRoute = load('app/api/admin/pos/option-preparation/route.ts', stubs, cache);
  const displayClassificationRoute = load('app/api/admin/pos/menu-display-classification/route.ts', stubs, cache);
  const deductionRoute = load('app/api/admin/pos/menu-deduction/route.ts', stubs, cache);
  const connectionRoute = load('app/api/admin/pos/menu-connection/route.ts', stubs, cache);
  const legacyMappingRoute = load('app/api/admin/pos/mappings/[id]/route.ts', stubs, cache);
  const legacyKegRoute = load('app/api/admin/inventory/keg-tracking-mappings/[id]/route.ts', stubs, cache);
  const catalogRoute = load('app/api/admin/pos/mappings/route.ts', stubs, cache);
  const legacyRecipeRoute = load('app/api/admin/pos/mappings/[id]/recipes/[recipeId]/route.ts', stubs, cache);
  const legacyRecipesRoute = load('app/api/admin/pos/mappings/[id]/recipes/route.ts', stubs, cache);
  const routeAt = (revision, path, overrides = []) => load(path, new Map([...stubs, ...overrides]), new Map(),
    execFileSync('git', ['show', `${revision}:${path}`], { encoding: 'utf8', windowsHide: true }));
const snapshot = async () => Object.fromEntries(await Promise.all(PROTECTED.map(async table => [table, (await admin.query(`select md5(coalesce(string_agg(t::text, '|' order by t::text), '')) h from ${table} t`)).rows[0].h])));

return { cluster, admin, service, hooks, rpc, listRoute, coreRoute, recipeRoute, noCostRoute, deductionRoute, connectionRoute, legacyMappingRoute, legacyKegRoute, catalogRoute, legacyRecipeRoute, legacyRecipesRoute, loader, snapshot, routeAt, optionPreparationRoute, displayClassificationRoute };
}
export const body = async response => ({ http: response.status, ...await response.json() });
export const post = async (route, value, params) => body(await route.POST(new Request('http://x', { method: 'POST', body: JSON.stringify(value) }), params && { params: Promise.resolve(params) }));
