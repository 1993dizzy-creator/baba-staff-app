// BABA-POS-MAPPING-RENEWAL-01-P1: the real migration and the real routes on a throwaway local PostgreSQL.
// Synthetic rows only; never a production DB.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { after, before } from 'node:test';
import pg from 'pg';
import { load } from './helpers/extra-work-notification-fixture.mjs';
import { startPushCluster } from './helpers/push-native-pg.mjs';

pg.types.setTypeParser(1082, value => value); pg.types.setTypeParser(20, Number);
const MIGRATION = readFileSync('supabase/migrations/20261226160234_pos_cost_recipes.sql', 'utf8');
// The columns this feature reads, with production types, plus the tables that must never change.
const BASE = `
  create table users(id bigint primary key, username text, name text, role text, is_active boolean not null);
  create table inventory(id bigint primary key, item_name text not null, item_name_vi text, code text, part text not null, unit text not null, quantity numeric not null default 5,
    purchase_price numeric, package_content_quantity numeric, package_content_unit text, is_active boolean not null default true);
  create table inventory_price_logs(id bigint generated always as identity, item_id bigint not null, new_price numeric not null, business_date date not null, changed_at timestamptz not null);
  create table pos_products(id bigint primary key, source text not null default 'cukcuk', pos_item_id text, item_code text, item_name text not null, item_name_vi text, category_name text, unit_price numeric not null default 0, is_active boolean not null default true, raw_json jsonb);
  create table pos_item_mappings(id bigint primary key, pos_product_id bigint, target_type text not null default 'product', pos_option_id text, mapping_type text not null, inventory_item_id bigint,
    quantity_multiplier numeric not null default 1, source_quantity numeric, source_unit text, is_active boolean not null default true, archived_at timestamptz);
  create table pos_item_mapping_recipes(id bigint primary key, mapping_id bigint not null, inventory_item_id bigint not null, quantity_per_pos_unit numeric not null, source_quantity numeric, source_unit text, is_active boolean not null default true);
  create table inventory_keg_tracking_mappings(id bigint primary key, target_type text not null, pos_product_id bigint not null, inventory_item_id bigint not null, quantity_per_pos_unit numeric not null, unit text not null, is_active boolean not null);
  create table pos_sales_receipts(id bigint primary key, business_date date not null default '2026-12-26', payment_status integer, is_canceled boolean not null default false);
  create table pos_sales_receipt_lines(id bigint generated always as identity, receipt_id bigint, ref_detail_id text, parent_ref_detail_id text, business_date date not null, item_id text, quantity numeric not null, final_amount numeric not null,
    ref_detail_type integer default 1, is_option boolean not null default false, is_canceled boolean not null default false, is_excluded boolean not null default false, payment_status integer default 3, raw_json jsonb not null default '{}');
  create table inventory_logs(id bigint, item_id bigint); create table inventory_keg_sessions(id bigint, inventory_item_id bigint); create table pos_inventory_deductions(id bigint, mapping_id bigint);
  insert into users values(1,'own','Owner','owner',true),(2,'lead','Leader','leader',true),(3,'st','Staff','staff',true),(4,'old','Old','manager',false);
  insert into inventory(id,item_name,code,part,unit,purchase_price,package_content_quantity,package_content_unit,is_active) values
    (1,'진','Y1','bar','Chai',380000,700,'ml',true),(2,'밀가루',null,'kitchen','Kg',25000,null,null,true),(3,'파슬리',null,'kitchen','Kg',null,null,null,true),(4,'파슬리',null,'kitchen','Gói',90000,220,'g',true),(5,'구형',null,'kitchen','Kg',1000,null,null,false),(6,'생맥주','L3','hall','Keg',2350000,20000,'ml',true);
  insert into inventory_price_logs(item_id,new_price,business_date,changed_at) values(1,350000,'2026-10-01','2026-10-01'),(1,380000,'2026-12-01','2026-12-01'),(2,20000,'2026-12-02','2026-12-02');
  insert into pos_products(id,pos_item_id,item_code,item_name,unit_price,raw_json) values(1,'p1','A1','Pizza',250000,'{}'),(2,'p2','T3','Highball',0,'{"AdditionCategories":[{"Id":"g","Additions":[{"Id":"jack","Description":"Jack","Price":170000}]}]}'),
    (3,'p3','CB1','Set',690000,'{"Children":[{"Id":"p1","Code":"A1","Name":"Pizza","Quantity":1}]}'),(4,'p4','L3','Sapporo',70000,'{}');
  insert into pos_item_mappings(id,pos_product_id,target_type,pos_option_id,mapping_type,inventory_item_id) values(1,1,'product',null,'recipe',null),(2,2,'product',null,'ignore',null),(3,2,'option','jack','direct',1),(4,3,'product',null,'combo',null),(5,4,'product',null,'manual',null);
  insert into pos_item_mapping_recipes values(1,1,2,0.2,null,null,true);
  insert into inventory_keg_tracking_mappings values(1,'product',4,6,330,'ml',true);
  insert into pos_sales_receipts(id,payment_status,is_canceled,business_date) values(1,3,false,'2026-12-26'),(2,3,true,'2026-12-26'),(3,1,false,'2026-12-26'),(4,3,false,'2026-11-26'),(5,3,false,'2026-11-27');`;
const PROTECTED = ['inventory', 'inventory_logs', 'inventory_price_logs', 'inventory_keg_sessions', 'inventory_keg_tracking_mappings', 'pos_item_mappings', 'pos_item_mapping_recipes', 'pos_inventory_deductions', 'pos_products', 'pos_sales_receipts', 'pos_sales_receipt_lines', 'users'];

let cluster, admin, service, actor = { id: 1, role: 'owner' }, calls = [], listRoute, recipeRoute, loader;
// Just enough of PostgREST for these routes, on the service_role connection.
function from(table) {
  const where = [], params = []; let columns = '*', order = '', limit = '', single = false;
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); return api; };
  const api = {
    select(list) {
      const [own, embedded] = list.replace(/\s+/g, '').split(/,(?=\w+:\w+\()/);
      const names = text => text.split(',').map(part => { const [alias, name] = part.split(':'); return name ? `${name} as "${alias}"` : alias; }).join(',');
      columns = names(own);
      if (embedded) { const [, alias, child, inner] = embedded.match(/^(\w+):(\w+)\((.*)\)$/); columns += `,(select coalesce(json_agg(c),'[]') from (select ${names(inner)} from ${child} where version_id=${table}.id) c) as "${alias}"`; }
      return api;
    },
    eq: (key, value) => add(`${key}=?`, value), in: (key, value) => add(`${key}=any(?)`, value), is: key => { where.push(`${key} is null`); return api; }, not: key => { where.push(`${key} is not null`); return api; },
    order: (key, options) => { order = ` order by ${key}${options?.ascending === false ? ' desc' : ''}`; return api; }, limit: n => { limit = ` limit ${n}`; return api; }, range: (a, b) => { limit = ` limit ${b - a + 1} offset ${a}`; return api; },
    maybeSingle: () => { single = true; return api; },
    then: (done, bad) => { calls.push(table); return service.query(`select ${columns} from ${table}${where.length ? ' where ' + where.join(' and ') : ''}${order}${limit}`, params)
      .then(result => ({ data: single ? result.rows[0] ?? null : result.rows, error: null }), error => ({ data: null, error })).then(done, bad); },
  };
  return api;
}
async function rpc(name, args, on = service) {
  calls.push(name); const keys = Object.keys(args);
  try { return { data: (await on.query(`select public.${name}(${keys.map((key, i) => `${key}=>$${i + 1}`)}) r`, keys.map(key => Array.isArray(args[key]) ? JSON.stringify(args[key]) : args[key]))).rows[0].r, error: null }; }
  catch (error) { return { data: null, error: error.code === '42883' ? { code: 'PGRST202', message: `Could not find the function public.${name}(${keys}) in the schema cache` } : { code: error.code, message: error.message } }; }
}
const body = async response => ({ http: response.status, ...await response.json() });
const post = async (route, value, params) => body(await route.POST(new Request('http://x', { method: 'POST', body: JSON.stringify(value) }), params && { params: Promise.resolve(params) }));
const L = (inventoryItemId, quantity, unit) => ({ inventoryItemId, quantity, unit });
const save = (productId, lines, over = {}) => post(listRoute, { productId, optionId: null, expectedVersion: 0, requestId: randomUUID(), note: '', lines, ...over });
const verify = (recipe, shownCost, over = {}) => post(recipeRoute, { expectedVersion: recipe.version, shownCost, confirmed: true, ...over }, { recipeId: String(recipe.id) });
const snapshot = async () => Object.fromEntries(await Promise.all(PROTECTED.map(async table => [table, (await admin.query(`select md5(coalesce(string_agg(t::text, '|' order by t::text), '')) h from ${table} t`)).rows[0].h])));

before(async () => {
  cluster = await startPushCluster('cost-recipe', { bare: true }); admin = cluster.admin;
  // Supabase's default privileges: every new table and function is open to these roles unless revoked.
  await admin.query(`create role anon; create role authenticated; create role service_role bypassrls;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role; alter default privileges in schema public grant execute on functions to anon, authenticated, service_role; ${BASE}`);
  service = await cluster.connect('service_role');
  const stubs = new Map([['next/server', { NextResponse: { json: (value, init) => Response.json(value, init) } }], ['@/lib/supabase/server', { supabaseServer: { from, rpc } }],
    ['@/lib/auth/server-auth', { requireRole: async roles => !actor ? { ok: false, status: 401, code: 'RELOGIN_REQUIRED' } : roles.includes(actor.role) ? { ok: true, actor } : { ok: false, status: 403, code: 'FORBIDDEN' } }]]);
  const cache = new Map();
  listRoute = load('app/api/admin/pos/menu-costs/route.ts', stubs, cache); recipeRoute = load('app/api/admin/pos/menu-costs/[recipeId]/route.ts', stubs, cache); loader = load('lib/pos/menu-cost-server.ts', stubs, cache);
});
after(() => cluster?.stop());

test('without the migration: the screen data loads as estimates, saving is refused, nothing breaks', async () => {
  const loaded = await body(await listRoute.GET());
  assert.equal(loaded.http, 200); assert.equal(loaded.data.storage, 'missing'); assert.equal(loaded.data.sales, null); assert.equal(loaded.data.menus.length, 4); assert.equal(loaded.data.mappings.length, 5);
  assert.deepEqual([await save(1, [L(2, 100, 'g')])].map(r => [r.http, r.code]), [[503, 'COST_STORAGE_MISSING']]);
});

test('the migration changes nothing that exists and opens nothing to the browser roles', async () => {
  const old = await snapshot();
  const catalog = `select c.relname, (select count(*) from pg_trigger t where t.tgrelid=c.oid) tr, (select count(*) from pg_constraint k where k.conrelid=c.oid or k.confrelid=c.oid) co, c.relacl::text from pg_class c where c.relname = any($1) order by 1`;
  const before = (await admin.query(catalog, [PROTECTED])).rows;
  await admin.query(MIGRATION);
  assert.deepEqual((await admin.query(catalog, [PROTECTED])).rows, before); assert.deepEqual(await snapshot(), old);
  const rights = (await admin.query(`select r, t, has_table_privilege(r,t,'select') s, has_table_privilege(r,t,'insert,update,delete,truncate') w from unnest(array['anon','authenticated','service_role']) r, unnest(array['pos_cost_recipes','pos_cost_recipe_versions','pos_cost_recipe_lines']) t`)).rows;
  assert.ok(rights.every(row => !row.w && row.s === (row.r === 'service_role')));
  const run = (await admin.query(`select r, has_function_privilege(r,p.oid,'execute') x from pg_proc p, unnest(array['anon','authenticated','service_role']) r where proname like 'pos_%cost%'`)).rows;
  assert.equal(run.length, 9); assert.ok(run.every(row => row.x === (row.r === 'service_role')));
});

test('draft, verification, edit and version conflict', async () => {
  const start = await snapshot();
  const first = await save(1, [L(2, 150, 'g'), L(1, 12.5, 'ml')], { note: 'standard' });
  assert.equal(first.http, 200); assert.equal(first.recipe.version, 1); assert.equal(first.recipe.verifiedAt, null); assert.equal(first.recipe.lines[1].itemContentQuantity, 700);
  const cost = 25000 * 0.15 + 380000 * 12.5 / 700;
  assert.equal((await verify(first.recipe, cost, { confirmed: undefined })).code, 'COST_RECIPE_INVALID', 'needs the explicit confirmation');
  assert.equal((await verify(first.recipe, cost + 5)).code, 'COST_CHANGED');
  const done = await verify(first.recipe, cost);
  assert.equal(done.recipe.verifiedBy, 'Owner'); assert.ok(Math.abs(done.recipe.verifiedUnitCost - cost) < 0.001);
  assert.equal((await verify(first.recipe, cost)).recipe.verifiedAt, done.recipe.verifiedAt, 'a repeated verification keeps the first one');
  assert.equal((await save(1, [L(2, 150, 'g'), L(1, 12.5, 'ml')], { note: 'standard', expectedVersion: 1 })).status, 'unchanged');
  const edited = await save(1, [L(2, 160, 'g')], { expectedVersion: 1 });
  assert.equal(edited.recipe.version, 2); assert.equal(edited.recipe.verifiedAt, null, 'an edit needs a new verification');
  assert.equal((await save(1, [L(2, 170, 'g')], { expectedVersion: 1 })).code, 'COST_RECIPE_CONFLICT'); assert.equal((await save(1, [L(2, 170, 'g')])).code, 'COST_RECIPE_CONFLICT');
  assert.equal((await verify(first.recipe, cost)).code, 'COST_RECIPE_CONFLICT');
  const history = await body(await recipeRoute.GET(new Request('http://x'), { params: Promise.resolve({ recipeId: String(first.recipe.id) }) }));
  assert.deepEqual(history.versions.map(v => [v.version, Boolean(v.verifiedAt), v.lines.length]), [[2, false, 1], [1, true, 2]]);
  const cleared = await save(1, [], { expectedVersion: 2 }); assert.equal(cleared.recipe.version, 3); assert.equal(cleared.recipe.lines.length, 0);
  assert.equal((await verify(cleared.recipe, 1)).code, 'COST_RECIPE_INCOMPLETE');
  assert.deepEqual(await snapshot(), start, 'mappings, deduction recipes, stock, kegs, receipts and deductions are untouched');
});

test('repeated, simultaneous and failed saves', async () => {
  const requestId = randomUUID(), lines = [L(1, 45, 'ml')], option = { optionId: 'jack', requestId };
  const one = await save(2, lines, option), again = await save(2, lines, option);
  assert.deepEqual([one.recipe.version, again.recipe.version, one.recipe.targetType, one.recipe.optionId], [1, 1, 'option', 'jack']);
  assert.equal((await save(2, [L(1, 50, 'ml')], option)).code, 'COST_RECIPE_INVALID', 'a request id belongs to one content');
  const others = await Promise.all([1, 2, 3, 4].map(() => cluster.connect('service_role')));
  const args = (id, quantity) => ({ p_target_type: 'product', p_pos_product_id: 4, p_pos_option_id: '', p_expected_version: 0, p_request_id: id, p_lines: [L(6, quantity, 'ml')], p_note: '', p_actor_user_id: 1 });
  const race = await Promise.all(others.map((client, i) => rpc('pos_save_cost_recipe_v1', args(randomUUID(), 300 + i), client)));
  assert.deepEqual(race.map(r => r.data.status).toSorted(), ['conflict', 'conflict', 'conflict', 'saved']);
  const same = randomUUID(), twice = await Promise.all(others.slice(0, 2).map(client => rpc('pos_save_cost_recipe_v1', { ...args(same, 330), p_expected_version: 1 }, client)));
  assert.deepEqual(twice.map(r => [r.data.status, r.data.version]), [['saved', 2], ['saved', 2]]);
  const count = async () => (await admin.query('select (select count(*) from pos_cost_recipes) a, (select count(*) from pos_cost_recipe_versions) b, (select count(*) from pos_cost_recipe_lines) c')).rows[0];
  const now = await count();
  const failed = await rpc('pos_save_cost_recipe_v1', { ...args(randomUUID(), 1), p_expected_version: 2, p_lines: [L(6, 1, 'ml'), L(999, 1, 'g')] });
  assert.equal(failed.error.code, '22023'); assert.deepEqual(await count(), now, 'a failed save leaves nothing behind');
});

test('invalid input, wrong targets and roles', async () => {
  for (const [lines, over, code] of [[[L(2, 0, 'g')], {}, 'COST_RECIPE_INVALID'], [[L(2, -1, 'g')], {}, 'COST_RECIPE_INVALID'], [[L(2, 1.00001, 'g')], {}, 'COST_RECIPE_INVALID'], [[L(2, '5', 'g')], {}, 'COST_RECIPE_INVALID'], [[L(2, 1, 'g'), L(2, 2, 'g')], {}, 'COST_RECIPE_INVALID'],
    [[L(999, 1, 'g')], {}, 'COST_RECIPE_ITEM_NOT_FOUND'], [[L(2, 1, 'ml')], {}, 'COST_RECIPE_UNIT_INVALID'], [[L(2, 1, 'g')], { optionId: 'nope' }, 'COST_RECIPE_TARGET_NOT_FOUND'], [[L(2, 1, 'g')], { requestId: 'x' }, 'COST_RECIPE_INVALID']]) {
    assert.equal((await save(1, lines, { expectedVersion: 3, ...over })).code, code, JSON.stringify(lines));
  }
  assert.equal((await save(3, [L(2, 1, 'g')])).code, 'COST_RECIPE_SET'); assert.equal((await save(77, [L(2, 1, 'g')])).code, 'COST_RECIPE_INVALID');
  for (const [who, http] of [[null, 401], [{ id: 3, role: 'staff' }, 403]]) {
    actor = who; assert.equal((await listRoute.GET()).status, http); assert.equal((await save(1, [L(2, 1, 'g')])).http, http); assert.equal((await verify({ id: 1, version: 1 }, 1)).http, http);
  }
  // A session that still says "leader" while the account is staff or inactive: the database decides.
  for (const id of [3, 4]) { actor = { id, role: 'leader' }; assert.equal((await save(1, [L(2, 1, 'g')], { expectedVersion: 3 })).http, 403); }
  actor = { id: 1, role: 'owner' };
  const nan = await rpc('pos_save_cost_recipe_v1', { p_target_type: 'product', p_pos_product_id: 1, p_pos_option_id: '', p_expected_version: 3, p_request_id: randomUUID(), p_lines: [L(2, 'NaN', 'g')], p_note: '', p_actor_user_id: 1 });
  assert.equal(nan.error.code, '23514');
});

test('missing price, inactive item and a changed package block verification; saving again confirms the new package', async () => {
  const bad = await save(1, [L(2, 1, 'g'), L(3, 1, 'g'), L(5, 1, 'g')], { expectedVersion: 3 });
  assert.equal(bad.recipe.version, 4, 'an unfinished recipe can be saved'); assert.equal((await verify(bad.recipe, 25)).code, 'COST_RECIPE_INCOMPLETE');
  assert.equal((await rpc('pos_verify_cost_recipe_v1', { p_recipe_id: bad.recipe.id, p_expected_version: 4, p_unit_cost: 25, p_actor_user_id: 1 })).data.status, 'incomplete');
  const ok = await save(1, [L(1, 50, 'ml')], { expectedVersion: 4 });
  await admin.query('update inventory set package_content_quantity=750 where id=1');
  assert.equal((await verify(ok.recipe, 380000 * 50 / 750)).code, 'COST_RECIPE_INCOMPLETE');
  const again = await save(1, [L(1, 50, 'ml')], { expectedVersion: 5 });
  assert.deepEqual([again.status, again.recipe.version], ['saved', 6]); assert.equal((await verify(again.recipe, 380000 * 50 / 750)).http, 200);
  // Existing deletion of a stock item keeps working; the recipe then says the item is missing.
  await admin.query('delete from inventory where id=4');
});

test('screen data: sales rules, price dates, a fixed number of reads', async () => {
  const day = '2026-12-26';
  await admin.query(`insert into pos_sales_receipt_lines(receipt_id,ref_detail_id,parent_ref_detail_id,business_date,item_id,quantity,final_amount,ref_detail_type,is_option,is_canceled,is_excluded,payment_status,raw_json) values
    (1,'a',null,$1,'p2',2,0,1,false,false,false,3,'{}'),(1,'b','a',$1,'opt',2,340000,2,true,false,false,3,'{}'),(1,'c',null,$1,'child',1,10000,3,false,false,false,3,'{"ParentID":"a"}'),
    (1,'d',null,$1,'p1',1,250000,1,false,false,false,3,'{}'),(1,'e',null,$1,'p1',1,250000,1,false,true,false,3,'{}'),(1,'f',null,$1,'p1',1,250000,1,false,false,true,3,'{}'),(1,'g',null,$1,'p1',1,250000,1,false,false,false,1,'{}'),
    (2,'h',null,$1,'p1',1,250000,1,false,false,false,3,'{}'),(3,'i',null,$1,'p1',1,250000,1,false,false,false,3,'{}'),(4,'j',null,'2026-11-26','p1',9,1,1,false,false,false,3,'{}'),(5,'k',null,'2026-11-27','p1',1,1000,1,false,false,false,3,'{}')`, [day]);
  calls = [];
  const data = await loader.loadMenuCostData(new Date('2026-12-26T19:00:00Z')); // 02:00 on the 27th still belongs to the 26th
  assert.deepEqual([data.salesFrom, data.salesThrough, data.storage], ['2026-11-27', day, 'ready']);
  assert.deepEqual(data.sales.toSorted((a, b) => a.posItemId.localeCompare(b.posItemId)), [{ posItemId: 'p1', quantity: 2, amount: 251000 }, { posItemId: 'p2', quantity: 2, amount: 350000 }]);
  assert.deepEqual([1, 2].map(id => data.inventory.find(row => row.id === id).priceDate), ['2026-12-01', null], 'the date belongs to the current price only');
  assert.equal(data.recipes.length, 3); assert.equal(typeof data.recipes[0].lines[0].quantity, 'number');
  assert.deepEqual(calls.toSorted(), ['inventory', 'inventory_keg_tracking_mappings', 'pos_item_mapping_recipes', 'pos_item_mappings', 'pos_menu_cost_context_v1', 'pos_products']);
  assert.deepEqual(data.menus.find(row => row.id === 3).children, [{ productId: 1, name: 'Pizza', quantity: 1 }]); assert.equal(data.menus.find(row => row.id === 2).options[0].price, 170000);
});
