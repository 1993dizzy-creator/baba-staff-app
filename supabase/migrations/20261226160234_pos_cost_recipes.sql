-- BABA-POS-MAPPING-RENEWAL-01-P1: standard recipes for menu cost analysis only.
-- Additive: three new tables and three new functions. No existing table, trigger, constraint,
-- function or row is changed, and nothing here is read by the inventory deduction path.
-- There is on purpose no foreign key to pos_products or inventory, so these tables can never
-- block or alter an existing product sync or item deletion; the functions check that ids exist.
begin;

create table public.pos_cost_recipes (
  id bigint generated always as identity primary key,
  target_type text not null check (target_type in ('product', 'option')),
  pos_product_id bigint not null check (pos_product_id > 0),
  pos_option_id text not null default '',
  current_version integer not null check (current_version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((target_type = 'option') = (pos_option_id <> '')),
  unique (pos_product_id, pos_option_id)
);
comment on table public.pos_cost_recipes is
  'Cost analysis only. Never used for inventory deduction (that is pos_item_mapping_recipes).';

-- One row per saved version. Only the verified_* columns are ever filled in later, once.
create table public.pos_cost_recipe_versions (
  id bigint generated always as identity primary key,
  recipe_id bigint not null references public.pos_cost_recipes(id),
  version integer not null check (version > 0),
  note text,
  request_id uuid not null unique,
  saved_by bigint not null,
  saved_by_name text not null,
  saved_at timestamptz not null default now(),
  verified_by bigint,
  verified_by_name text,
  verified_at timestamptz,
  verified_unit_cost numeric(16, 4) check (verified_unit_cost > 0),
  check (num_nulls(verified_by, verified_by_name, verified_at, verified_unit_cost) in (0, 4)),
  unique (recipe_id, version)
);

-- The unit and package size of the item are kept as they were when the version was saved:
-- if the item is changed later, "30 ml" or "2 bottles" may no longer mean the same amount.
create table public.pos_cost_recipe_lines (
  version_id bigint not null references public.pos_cost_recipe_versions(id),
  position integer not null check (position > 0),
  inventory_item_id bigint not null check (inventory_item_id > 0),
  quantity numeric(14, 4) not null check (quantity > 0 and quantity <> 'NaN'),
  unit text not null check (length(unit) between 1 and 40),
  item_name text,
  item_unit text not null,
  item_content_quantity numeric,
  item_content_unit text,
  primary key (version_id, position),
  unique (version_id, inventory_item_id)
);

alter table public.pos_cost_recipes enable row level security;
alter table public.pos_cost_recipe_versions enable row level security;
alter table public.pos_cost_recipe_lines enable row level security;
revoke all on public.pos_cost_recipes, public.pos_cost_recipe_versions, public.pos_cost_recipe_lines
  from public, anon, authenticated, service_role;
grant select on public.pos_cost_recipes, public.pos_cost_recipe_versions, public.pos_cost_recipe_lines to service_role;

-- Saves a complete recipe as a new version. A repeated request id returns the version it
-- created; an outdated expected version, or a menu whose cost comes from its set items, saves nothing.
create function public.pos_save_cost_recipe_v1(
  p_target_type text,
  p_pos_product_id bigint,
  p_pos_option_id text,
  p_expected_version integer,
  p_request_id uuid,
  p_lines jsonb,
  p_note text,
  p_actor_user_id bigint
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_option text := coalesce(p_pos_option_id, '');
  v_note text := nullif(btrim(p_note), '');
  v_actor text;
  v_recipe public.pos_cost_recipes%rowtype;
  v_replay record;
  v_version_id bigint;
  v_new jsonb;
  v_old jsonb;
begin
  select coalesce(nullif(btrim(name), ''), username) into v_actor from public.users
    where id = p_actor_user_id and is_active and role in ('owner', 'master', 'manager', 'leader');
  if v_actor is null then raise exception 'COST_RECIPE_FORBIDDEN' using errcode = '42501'; end if;
  if p_target_type is null or p_target_type not in ('product', 'option')
    or (p_target_type = 'option') <> (v_option <> '')
    or p_expected_version is null or p_expected_version < 0 or p_request_id is null
    or length(v_note) > 500
    or p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) > 100 then
    raise exception 'COST_RECIPE_INVALID' using errcode = '22023';
  end if;
  if not exists (select 1 from public.pos_products where id = p_pos_product_id) then
    raise exception 'COST_RECIPE_INVALID' using errcode = '22023';
  end if;

  -- One writer per menu, also while the menu has no recipe row yet.
  perform pg_advisory_xact_lock(hashtextextended('pos_cost_recipe:' || p_pos_product_id || ':' || v_option, 0));

  select coalesce(jsonb_agg(jsonb_build_object('item', (l.value->>'inventoryItemId')::bigint,
      'quantity', (l.value->>'quantity')::numeric(14, 4), 'unit', btrim(l.value->>'unit')) order by l.ordinality), '[]')
    into v_new from jsonb_array_elements(p_lines) with ordinality l;

  select r.id, r.pos_product_id, r.pos_option_id, v.id as version_id, v.version, v.note into v_replay
    from public.pos_cost_recipe_versions v join public.pos_cost_recipes r on r.id = v.recipe_id
    where v.request_id = p_request_id;
  if found then
    select coalesce(jsonb_agg(jsonb_build_object('item', inventory_item_id, 'quantity', quantity, 'unit', unit) order by position), '[]')
      into v_old from public.pos_cost_recipe_lines where version_id = v_replay.version_id;
    if v_replay.pos_product_id <> p_pos_product_id or v_replay.pos_option_id <> v_option
      or v_old <> v_new or v_replay.note is distinct from v_note then
      raise exception 'COST_RECIPE_REQUEST_REUSED' using errcode = '22023';
    end if;
    return jsonb_build_object('status', 'saved', 'recipeId', v_replay.id, 'version', v_replay.version);
  end if;

  if p_target_type = 'product' and exists (select 1 from public.pos_item_mappings
      where pos_product_id = p_pos_product_id and target_type = 'product' and mapping_type = 'combo'
        and is_active and archived_at is null) then
    return jsonb_build_object('status', 'combo_target');
  end if;

  select * into v_recipe from public.pos_cost_recipes
    where pos_product_id = p_pos_product_id and pos_option_id = v_option;
  if coalesce(v_recipe.current_version, 0) <> p_expected_version then
    return jsonb_build_object('status', 'conflict', 'version', coalesce(v_recipe.current_version, 0));
  end if;

  if v_recipe.id is null then
    if v_new = '[]' then raise exception 'COST_RECIPE_INVALID' using errcode = '22023'; end if;
    insert into public.pos_cost_recipes(target_type, pos_product_id, pos_option_id, current_version)
      values (p_target_type, p_pos_product_id, v_option, 1) returning * into v_recipe;
  else
    select v.id, coalesce((select jsonb_agg(jsonb_build_object('item', l.inventory_item_id, 'quantity', l.quantity, 'unit', l.unit)
        order by l.position) from public.pos_cost_recipe_lines l where l.version_id = v.id), '[]')
      into v_version_id, v_old from public.pos_cost_recipe_versions v
      where v.recipe_id = v_recipe.id and v.version = v_recipe.current_version and v.note is not distinct from v_note;
    -- Nothing to save, unless the item units changed: then saving again is how the amounts are confirmed anew.
    if found and v_old = v_new and not exists (select 1 from public.pos_cost_recipe_lines l
        left join public.inventory i on i.id = l.inventory_item_id
        where l.version_id = v_version_id and (l.item_unit, l.item_content_quantity, l.item_content_unit)
          is distinct from (i.unit, i.package_content_quantity, i.package_content_unit)) then
      return jsonb_build_object('status', 'unchanged', 'recipeId', v_recipe.id, 'version', v_recipe.current_version);
    end if;
    update public.pos_cost_recipes set current_version = current_version + 1, updated_at = now()
      where id = v_recipe.id returning * into v_recipe;
  end if;

  insert into public.pos_cost_recipe_versions(recipe_id, version, note, request_id, saved_by, saved_by_name)
    values (v_recipe.id, v_recipe.current_version, v_note, p_request_id, p_actor_user_id, v_actor)
    returning id into v_version_id;
  insert into public.pos_cost_recipe_lines(version_id, position, inventory_item_id, quantity, unit,
      item_name, item_unit, item_content_quantity, item_content_unit)
    select v_version_id, l.ordinality, i.id, (l.value->>'quantity')::numeric, l.value->>'unit',
      coalesce(nullif(btrim(i.item_name), ''), i.item_name_vi), i.unit, i.package_content_quantity, i.package_content_unit
    from jsonb_array_elements(v_new) with ordinality l
    join public.inventory i on i.id = (l.value->>'item')::bigint;
  if (select count(*) from public.pos_cost_recipe_lines where version_id = v_version_id) <> jsonb_array_length(v_new) then
    raise exception 'COST_RECIPE_ITEM_NOT_FOUND' using errcode = '22023';
  end if;
  return jsonb_build_object('status', 'saved', 'recipeId', v_recipe.id, 'version', v_recipe.current_version);
end $$;

-- A person confirms that the current version is the real standard recipe. The app has already
-- calculated the cost; whatever could have changed since then is read again here.
create function public.pos_verify_cost_recipe_v1(
  p_recipe_id bigint,
  p_expected_version integer,
  p_unit_cost numeric,
  p_actor_user_id bigint
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_actor text;
  v_recipe public.pos_cost_recipes%rowtype;
  v_version public.pos_cost_recipe_versions%rowtype;
begin
  select coalesce(nullif(btrim(name), ''), username) into v_actor from public.users
    where id = p_actor_user_id and is_active and role in ('owner', 'master', 'manager', 'leader');
  if v_actor is null then raise exception 'COST_RECIPE_FORBIDDEN' using errcode = '42501'; end if;
  if p_unit_cost is null or not (p_unit_cost > 0 and p_unit_cost < 1e12) then
    raise exception 'COST_RECIPE_INVALID' using errcode = '22023';
  end if;
  select * into v_recipe from public.pos_cost_recipes where id = p_recipe_id;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  perform pg_advisory_xact_lock(hashtextextended('pos_cost_recipe:' || v_recipe.pos_product_id || ':' || v_recipe.pos_option_id, 0));
  select * into v_recipe from public.pos_cost_recipes where id = p_recipe_id;
  if v_recipe.current_version is distinct from p_expected_version then
    return jsonb_build_object('status', 'conflict', 'version', v_recipe.current_version);
  end if;
  select * into v_version from public.pos_cost_recipe_versions
    where recipe_id = p_recipe_id and version = p_expected_version;
  if v_version.verified_at is not null then
    return jsonb_build_object('status', 'verified', 'recipeId', p_recipe_id, 'version', p_expected_version);
  end if;
  if not exists (select 1 from public.pos_cost_recipe_lines where version_id = v_version.id)
    or exists (select 1 from public.pos_cost_recipe_lines l left join public.inventory i on i.id = l.inventory_item_id
      where l.version_id = v_version.id and (i.id is null or not i.is_active or not coalesce(i.purchase_price > 0, false)
        or (l.item_unit, l.item_content_quantity, l.item_content_unit)
          is distinct from (i.unit, i.package_content_quantity, i.package_content_unit))) then
    return jsonb_build_object('status', 'incomplete');
  end if;
  update public.pos_cost_recipe_versions set verified_by = p_actor_user_id, verified_by_name = v_actor,
    verified_at = now(), verified_unit_cost = p_unit_cost where id = v_version.id;
  return jsonb_build_object('status', 'verified', 'recipeId', p_recipe_id, 'version', p_expected_version);
end $$;

-- Everything the cost screen needs beyond the existing tables, in one read: the current
-- recipes, the date of each current purchase price, and sales per menu in a short period.
-- Sales follow lib/sales/menu-sales.ts: paid, not canceled, not excluded; the amount of an
-- option or set item belongs to its parent line, and only the parent counts as a sale.
create function public.pos_menu_cost_context_v1(p_from date, p_through date) returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, public
as $$
declare
  v_result jsonb;
begin
  if p_from is null or p_through is null or p_from > p_through or p_through - p_from > 92 then
    raise exception 'COST_CONTEXT_INVALID' using errcode = '22023';
  end if;
  with lines as materialized (
    select l.receipt_id, l.ref_detail_id, l.item_id, l.quantity, l.final_amount,
      coalesce(l.parent_ref_detail_id, nullif(btrim(l.raw_json->>'ParentID'), '')) as parent_id,
      l.is_option or l.ref_detail_type is distinct from 1 as is_child
    from public.pos_sales_receipt_lines l join public.pos_sales_receipts r on r.id = l.receipt_id
    where l.business_date between p_from and p_through and l.payment_status = 3 and not l.is_canceled and not l.is_excluded
      and r.business_date between p_from and p_through and r.payment_status = 3 and not r.is_canceled
  ), sales as (
    select p.item_id, sum(p.quantity) as quantity, sum(p.final_amount + coalesce(c.amount, 0)) as amount
    from lines p left join (
      select receipt_id, parent_id, sum(final_amount) as amount from lines where parent_id is not null group by 1, 2
    ) c on c.receipt_id = p.receipt_id and c.parent_id = p.ref_detail_id
    where not p.is_child and p.parent_id is null and p.item_id is not null
    group by p.item_id
  ), prices as (
    select distinct on (item_id) item_id, new_price, business_date
    from public.inventory_price_logs order by item_id, changed_at desc, id desc
  )
  select jsonb_build_object(
    'sales', coalesce((select jsonb_agg(jsonb_build_object('posItemId', item_id, 'quantity', quantity, 'amount', amount)) from sales), '[]'),
    'priceDates', coalesce((select jsonb_agg(jsonb_build_array(i.id, p.business_date)) from prices p
      join public.inventory i on i.id = p.item_id and i.purchase_price = p.new_price), '[]'),
    'recipes', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'targetType', r.target_type,
        'productId', r.pos_product_id, 'optionId', nullif(r.pos_option_id, ''), 'version', v.version, 'note', v.note,
        'savedAt', v.saved_at, 'savedBy', v.saved_by_name, 'verifiedAt', v.verified_at, 'verifiedBy', v.verified_by_name,
        'verifiedUnitCost', v.verified_unit_cost,
        'lines', coalesce((select jsonb_agg(jsonb_build_object('inventoryItemId', l.inventory_item_id, 'quantity', l.quantity,
            'unit', l.unit, 'itemName', l.item_name, 'itemUnit', l.item_unit, 'itemContentQuantity', l.item_content_quantity,
            'itemContentUnit', l.item_content_unit) order by l.position)
          from public.pos_cost_recipe_lines l where l.version_id = v.id), '[]')) order by r.id)
      from public.pos_cost_recipes r join public.pos_cost_recipe_versions v
        on v.recipe_id = r.id and v.version = r.current_version), '[]')
  ) into v_result;
  return v_result;
end $$;

revoke all on function public.pos_save_cost_recipe_v1(text, bigint, text, integer, uuid, jsonb, text, bigint) from public, anon, authenticated;
revoke all on function public.pos_verify_cost_recipe_v1(bigint, integer, numeric, bigint) from public, anon, authenticated;
revoke all on function public.pos_menu_cost_context_v1(date, date) from public, anon, authenticated;
grant execute on function public.pos_save_cost_recipe_v1(text, bigint, text, integer, uuid, jsonb, text, bigint) to service_role;
grant execute on function public.pos_verify_cost_recipe_v1(bigint, integer, numeric, bigint) to service_role;
grant execute on function public.pos_menu_cost_context_v1(date, date) to service_role;

commit;
