-- BABA-POS-MAPPING-RENEWAL-01-P1: standard recipes for menu cost analysis only.
-- Additive: three new tables and six new functions. No existing table, trigger, constraint,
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

-- One row per saved version. Only the verified_* columns are ever filled in later, once: who confirmed
-- the recipe, and the cost at that moment. A later purchase price changes neither.
-- kind says what the version states. 'recipe': its lines, also when there are none yet, which says nothing
-- about the cost. The other two have no lines and exist only as the explicit confirmation of an owner or
-- master, with the reason in note: 'no_extra_cost', this option uses no additional ingredient (cost 0), and
-- 'option_based', the menu itself uses none because it is made of its options (no cost of its own, so null).
create table public.pos_cost_recipe_versions (
  id bigint generated always as identity primary key,
  recipe_id bigint not null references public.pos_cost_recipes(id),
  version integer not null check (version > 0),
  kind text not null default 'recipe' check (kind in ('recipe', 'no_extra_cost', 'option_based')),
  note text,
  request_id uuid not null unique,
  saved_by bigint not null,
  saved_by_name text not null,
  saved_at timestamptz not null default now(),
  verified_by bigint,
  verified_by_name text,
  verified_at timestamptz,
  verified_unit_cost numeric(16, 4),
  check (case kind
    when 'recipe' then num_nulls(verified_by, verified_by_name, verified_at, verified_unit_cost) = 4
      or (num_nulls(verified_by, verified_by_name, verified_at, verified_unit_cost) = 0 and verified_unit_cost > 0)
    else num_nulls(verified_by, verified_by_name, verified_at) = 0 and coalesce(note, '') ~ '\S'
      and verified_unit_cost is not distinct from case kind when 'no_extra_cost' then 0 end end),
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
  -- What verified_unit_cost was made of: the purchase price of one item_unit, and the amount in item_unit.
  verified_unit_price numeric check (verified_unit_price > 0),
  verified_managed_quantity numeric check (verified_managed_quantity > 0),
  verified_cost numeric(16, 4),
  check (num_nulls(verified_unit_price, verified_managed_quantity, verified_cost) in (0, 3)),
  primary key (version_id, position),
  unique (version_id, inventory_item_id)
);

alter table public.pos_cost_recipes enable row level security;
alter table public.pos_cost_recipe_versions enable row level security;
alter table public.pos_cost_recipe_lines enable row level security;
revoke all on public.pos_cost_recipes, public.pos_cost_recipe_versions, public.pos_cost_recipe_lines
  from public, anon, authenticated, service_role;
grant select on public.pos_cost_recipes, public.pos_cost_recipe_versions, public.pos_cost_recipe_lines to service_role;

-- One exact version with its lines, as the app shows it. Internal: only the functions below call it.
create function public.pos_cost_recipe_version_json_v1(p_version_id bigint) returns jsonb
language sql
stable
set search_path = pg_catalog, public
as $$
  select jsonb_build_object('id', r.id, 'targetType', r.target_type, 'productId', r.pos_product_id,
    'optionId', nullif(r.pos_option_id, ''), 'version', v.version, 'kind', v.kind, 'note', v.note,
    'savedAt', v.saved_at, 'savedBy', v.saved_by_name, 'verifiedAt', v.verified_at, 'verifiedBy', v.verified_by_name,
    'verifiedUnitCost', v.verified_unit_cost,
    'lines', coalesce((select jsonb_agg(jsonb_build_object('inventoryItemId', l.inventory_item_id, 'quantity', l.quantity,
        'unit', l.unit, 'itemName', l.item_name, 'itemUnit', l.item_unit, 'itemContentQuantity', l.item_content_quantity,
        'itemContentUnit', l.item_content_unit, 'verifiedUnitPrice', l.verified_unit_price,
        'verifiedManagedQuantity', l.verified_managed_quantity, 'verifiedCost', l.verified_cost) order by l.position)
      from public.pos_cost_recipe_lines l where l.version_id = v.id), '[]'))
  from public.pos_cost_recipe_versions v join public.pos_cost_recipes r on r.id = v.recipe_id where v.id = p_version_id
$$;

-- Who may verify a recipe or confirm that there is no ingredient cost: an active owner or master, by the
-- account as it is now, whatever the session says. Internal.
create function public.pos_cost_recipe_verifier_v1(p_actor_user_id bigint) returns text
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  v_name text;
begin
  select coalesce(nullif(btrim(name), ''), username) into v_name from public.users
    where id = p_actor_user_id and is_active and role in ('owner', 'master');
  if v_name is null then raise exception 'COST_RECIPE_FORBIDDEN' using errcode = '42501'; end if;
  return v_name;
end $$;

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

  select r.id, r.pos_product_id, r.pos_option_id, r.current_version, v.id as version_id, v.version, v.kind, v.note, v.saved_by into v_replay
    from public.pos_cost_recipe_versions v join public.pos_cost_recipes r on r.id = v.recipe_id
    where v.request_id = p_request_id;
  if found then
    select coalesce(jsonb_agg(jsonb_build_object('item', inventory_item_id, 'quantity', quantity, 'unit', unit) order by position), '[]')
      into v_old from public.pos_cost_recipe_lines where version_id = v_replay.version_id;
    if v_replay.pos_product_id <> p_pos_product_id or v_replay.pos_option_id <> v_option
      or v_replay.kind <> 'recipe' or v_old <> v_new or v_replay.note is distinct from v_note
      or v_replay.saved_by <> p_actor_user_id or v_replay.version <> p_expected_version + 1 then
      raise exception 'COST_RECIPE_REQUEST_REUSED' using errcode = '22023';
    end if;
    -- The version this request made, even if someone saved a later one since: currentVersion tells.
    return jsonb_build_object('status', 'saved', 'currentVersion', v_replay.current_version,
      'recipe', public.pos_cost_recipe_version_json_v1(v_replay.version_id));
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
      where v.recipe_id = v_recipe.id and v.version = v_recipe.current_version and v.kind = 'recipe' and v.note is not distinct from v_note;
    -- Nothing to save, unless the item units changed: then saving again is how the amounts are confirmed anew.
    if found and v_old = v_new and not exists (select 1 from public.pos_cost_recipe_lines l
        left join public.inventory i on i.id = l.inventory_item_id
        where l.version_id = v_version_id and (l.item_unit, l.item_content_quantity, l.item_content_unit)
          is distinct from (i.unit, i.package_content_quantity, i.package_content_unit)) then
      return jsonb_build_object('status', 'unchanged', 'currentVersion', v_recipe.current_version,
        'recipe', public.pos_cost_recipe_version_json_v1(v_version_id));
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
  return jsonb_build_object('status', 'saved', 'currentVersion', v_recipe.current_version,
    'recipe', public.pos_cost_recipe_version_json_v1(v_version_id));
end $$;

-- An owner or master states, with a reason, that there is no ingredient cost to register: for an option,
-- that it uses no additional ingredient; for a menu, that it is made of its options only. That is a new
-- version, saved and confirmed in one step, so an unconfirmed "0" never exists. A free price, an exclusion
-- from the deduction or an empty recipe is no such statement. It is refused for a set and its options, whose
-- cost is that of the set items, and wherever the stock links already name an ingredient.
create function public.pos_confirm_no_ingredient_cost_v1(
  p_target_type text,
  p_pos_product_id bigint,
  p_pos_option_id text,
  p_expected_version integer,
  p_request_id uuid,
  p_reason text,
  p_actor_user_id bigint
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_option text := coalesce(p_pos_option_id, '');
  v_kind text := case p_target_type when 'option' then 'no_extra_cost' when 'product' then 'option_based' end;
  v_reason text := btrim(p_reason, E' \t\r\n');
  v_actor text;
  v_recipe public.pos_cost_recipes%rowtype;
  v_replay record;
  v_version_id bigint;
begin
  perform public.pos_cost_recipe_verifier_v1(p_actor_user_id);
  if v_kind is null or (p_target_type = 'option') <> (v_option <> '')
    or p_expected_version is null or p_expected_version < 0 or p_request_id is null
    or coalesce(length(v_reason), 0) not between 1 and 500
    or not exists (select 1 from public.pos_products where id = p_pos_product_id) then
    raise exception 'COST_RECIPE_INVALID' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('pos_cost_recipe:' || p_pos_product_id || ':' || v_option, 0));
  -- Again after the wait: the account may have lost the role meanwhile.
  v_actor := public.pos_cost_recipe_verifier_v1(p_actor_user_id);

  select r.pos_product_id, r.pos_option_id, r.current_version, v.id as version_id, v.version, v.kind, v.note, v.saved_by into v_replay
    from public.pos_cost_recipe_versions v join public.pos_cost_recipes r on r.id = v.recipe_id
    where v.request_id = p_request_id;
  if found then
    if v_replay.pos_product_id <> p_pos_product_id or v_replay.pos_option_id <> v_option or v_replay.kind <> v_kind
      or v_replay.note is distinct from v_reason or v_replay.saved_by <> p_actor_user_id or v_replay.version <> p_expected_version + 1 then
      raise exception 'COST_RECIPE_REQUEST_REUSED' using errcode = '22023';
    end if;
    return jsonb_build_object('status', 'verified', 'currentVersion', v_replay.current_version,
      'recipe', public.pos_cost_recipe_version_json_v1(v_replay.version_id));
  end if;

  if exists (select 1 from public.pos_item_mappings where pos_product_id = p_pos_product_id and target_type = 'product'
      and mapping_type = 'combo' and is_active and archived_at is null) then
    return jsonb_build_object('status', 'combo_target');
  end if;
  if exists (select 1 from public.pos_item_mappings m where m.pos_product_id = p_pos_product_id and m.target_type = p_target_type
        and (p_target_type = 'product' or m.pos_option_id = v_option) and m.is_active and m.archived_at is null
        and ((m.mapping_type = 'direct' and m.inventory_item_id is not null)
          or (m.mapping_type = 'recipe' and exists (select 1 from public.pos_item_mapping_recipes i where i.mapping_id = m.id and i.is_active))))
    or (p_target_type = 'product' and exists (select 1 from public.inventory_keg_tracking_mappings k
        where k.target_type = 'product' and k.pos_product_id = p_pos_product_id and k.is_active)) then
    return jsonb_build_object('status', 'has_ingredients');
  end if;

  select * into v_recipe from public.pos_cost_recipes
    where pos_product_id = p_pos_product_id and pos_option_id = v_option;
  if coalesce(v_recipe.current_version, 0) <> p_expected_version then
    return jsonb_build_object('status', 'conflict', 'currentVersion', coalesce(v_recipe.current_version, 0));
  end if;
  if v_recipe.id is null then
    insert into public.pos_cost_recipes(target_type, pos_product_id, pos_option_id, current_version)
      values (p_target_type, p_pos_product_id, v_option, 1) returning * into v_recipe;
  else
    select id into v_version_id from public.pos_cost_recipe_versions
      where recipe_id = v_recipe.id and version = v_recipe.current_version and kind = v_kind and note = v_reason;
    if found then
      return jsonb_build_object('status', 'already_verified', 'currentVersion', v_recipe.current_version,
        'recipe', public.pos_cost_recipe_version_json_v1(v_version_id));
    end if;
    update public.pos_cost_recipes set current_version = current_version + 1, updated_at = now()
      where id = v_recipe.id returning * into v_recipe;
  end if;
  insert into public.pos_cost_recipe_versions(recipe_id, version, kind, note, request_id, saved_by, saved_by_name,
      verified_by, verified_by_name, verified_at, verified_unit_cost)
    values (v_recipe.id, v_recipe.current_version, v_kind, v_reason, p_request_id, p_actor_user_id, v_actor,
      p_actor_user_id, v_actor, now(), case v_kind when 'no_extra_cost' then 0 end)
    returning id into v_version_id;
  return jsonb_build_object('status', 'verified', 'currentVersion', v_recipe.current_version,
    'recipe', public.pos_cost_recipe_version_json_v1(v_version_id));
end $$;

-- An owner or master confirms that the current version is the real standard recipe, and the cost of this
-- moment is recorded with its basis. p_lines is what the app calculated with: per item the unit
-- price and the amount in the item's own unit. One statement compares all of it with the inventory
-- as it is now and yields the prices that are stored, so a price, unit or item changed after the
-- app read it is refused instead of recorded. Inventory rows are not locked on purpose: this
-- must never make a receipt or a deduction wait.
create function public.pos_verify_cost_recipe_v1(
  p_recipe_id bigint,
  p_expected_version integer,
  p_lines jsonb,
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
  v_basis jsonb;
  v_usable boolean;
  v_same boolean;
begin
  perform public.pos_cost_recipe_verifier_v1(p_actor_user_id);
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' then
    raise exception 'COST_RECIPE_INVALID' using errcode = '22023';
  end if;
  select * into v_recipe from public.pos_cost_recipes where id = p_recipe_id;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  perform pg_advisory_xact_lock(hashtextextended('pos_cost_recipe:' || v_recipe.pos_product_id || ':' || v_recipe.pos_option_id, 0));
  -- Again after the wait: the account may have lost the role meanwhile.
  v_actor := public.pos_cost_recipe_verifier_v1(p_actor_user_id);
  select * into v_recipe from public.pos_cost_recipes where id = p_recipe_id;
  if v_recipe.current_version is distinct from p_expected_version then
    return jsonb_build_object('status', 'conflict', 'currentVersion', v_recipe.current_version);
  end if;
  select * into v_version from public.pos_cost_recipe_versions
    where recipe_id = p_recipe_id and version = p_expected_version;
  if v_version.verified_at is not null then
    return jsonb_build_object('status', 'already_verified', 'recipe', public.pos_cost_recipe_version_json_v1(v_version.id));
  end if;

  select bool_and(coalesce(i.is_active and i.purchase_price > 0 and i.purchase_price < 1e12, false)
      and (l.item_unit, l.item_content_quantity, l.item_content_unit)
        is not distinct from (i.unit, i.package_content_quantity, i.package_content_unit)),
    -- As double precision, which is how the app received the price.
    bool_and(coalesce(i.purchase_price::float8 = (b.value->>'unitPrice')::float8, false)
      and coalesce((b.value->>'managedQuantity')::numeric > 0 and (b.value->>'managedQuantity')::numeric < 1e12, false))
      and count(*) = jsonb_array_length(p_lines),
    jsonb_agg(jsonb_build_object('position', l.position, 'price', i.purchase_price, 'managed', (b.value->>'managedQuantity')::numeric))
    into v_usable, v_same, v_basis
    from public.pos_cost_recipe_lines l
    left join public.inventory i on i.id = l.inventory_item_id
    left join jsonb_array_elements(p_lines) b on (b.value->>'inventoryItemId')::bigint = l.inventory_item_id
    where l.version_id = v_version.id;
  if v_usable is not true then return jsonb_build_object('status', 'incomplete'); end if;
  if v_same is not true then return jsonb_build_object('status', 'changed'); end if;

  update public.pos_cost_recipe_lines l set verified_unit_price = b.price, verified_managed_quantity = b.managed,
      verified_cost = round(b.price * b.managed, 4)
    from jsonb_to_recordset(v_basis) as b(position integer, price numeric, managed numeric)
    where l.version_id = v_version.id and l.position = b.position;
  update public.pos_cost_recipe_versions set verified_by = p_actor_user_id, verified_by_name = v_actor, verified_at = now(),
      verified_unit_cost = (select round(sum(verified_unit_price * verified_managed_quantity), 4)
        from public.pos_cost_recipe_lines where version_id = v_version.id)
    where id = v_version.id;
  return jsonb_build_object('status', 'verified', 'recipe', public.pos_cost_recipe_version_json_v1(v_version.id));
end $$;

-- Everything the cost screen needs beyond the existing tables, in one read: the current
-- recipes, the date of each current purchase price, and sales per menu in a short period.
-- Sales are the same projection as buildMenuSales in lib/sales/menu-sales.ts (and isCustomReceiptLine):
-- paid, not canceled, not excluded; the amount of an option or set item belongs to its parent line.
-- Every eligible amount is returned: kind 'item' (menus, by POS id when the line has one), 'custom'
-- (typed-in items) or 'unlinked_option' (no countable parent), so nothing unmatched looks like "not sold".
-- tests/pos-cost-recipe-db.test.mjs compares both implementations on the same lines.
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
  with source as materialized (
    -- raw_json is opened once per line.
    select l.id, l.receipt_id, l.ref_detail_id, nullif(l.item_id, '') as item_id, nullif(l.item_code, '') as item_code,
      nullif(l.item_name, '') as item_name, l.quantity, l.final_amount,
      coalesce(nullif(l.parent_ref_detail_id, ''), case jsonb_typeof(x."ParentID")
        when 'string' then nullif(btrim(x."ParentID" #>> '{}', E' \t\n\r'), '') when 'number' then x."ParentID" #>> '{}' end) as parent_id,
      l.ref_detail_type is not distinct from 3 and l.inventory_item_type is not distinct from 9 and l.is_option is not true
        and coalesce(l.parent_ref_detail_id, '') !~ '\S' and coalesce(l.item_id, '') !~ '\S' and coalesce(l.item_code, '') !~ '\S'
        and not exists (select 1 from unnest(array[x."ParentID", x."InventoryItemAdditionID", x."InventoryItemAdditionId", x."AdditionID",
          x."AdditionId", x."OptionID", x."OptionId", x."additionId"]) k
          where jsonb_typeof(k) <> 'null' and (jsonb_typeof(k) <> 'string' or k #>> '{}' ~ '\S')) as is_custom,
      l.is_option is true or coalesce(l.parent_ref_detail_id, '') <> '' or l.ref_detail_type is distinct from 1
        or l.mapping_status is not distinct from 'option'
        or coalesce(x."ParentID" not in ('null', '""', '0', 'false'), false)
        or coalesce(x."InventoryItemAdditionID" not in ('null', '""', '0', 'false'), false) as is_child
    from public.pos_sales_receipt_lines l join public.pos_sales_receipts r on r.id = l.receipt_id
    cross join lateral jsonb_to_record(case when jsonb_typeof(l.raw_json) = 'object' then l.raw_json else '{}' end) as x(
      "ParentID" jsonb, "InventoryItemAdditionID" jsonb, "InventoryItemAdditionId" jsonb, "AdditionID" jsonb,
      "AdditionId" jsonb, "OptionID" jsonb, "OptionId" jsonb, "additionId" jsonb)
    where l.business_date between p_from and p_through and l.payment_status = 3 and l.is_canceled is not true and l.is_excluded is not true
      and r.business_date between p_from and p_through and r.payment_status = 3 and r.is_canceled is not true
  ), parents as (
    select *, row_number() over (partition by receipt_id, ref_detail_id order by id desc) as pick
    from source where is_custom or not is_child
  ), children as (
    select * from source where is_child and not is_custom
  ), entries as (
    select case when is_custom then 'custom' else 'item' end as kind, item_id, item_code, item_name, quantity, final_amount as amount from parents
    union all
    select case when p.id is null then 'unlinked_option' when p.is_custom then 'custom' else 'item' end,
      case when p.id is null then c.item_id else p.item_id end, case when p.id is null then c.item_code else p.item_code end,
      case when p.id is null then c.item_name else p.item_name end, case when p.id is null then c.quantity else 0 end, c.final_amount
    from children c left join parents p on p.receipt_id = c.receipt_id and p.ref_detail_id = c.parent_id and p.pick = 1
  ), sales as (
    select kind, case when kind = 'item' then item_id end as item_id,
      max(item_code) as item_code, max(item_name) as item_name, sum(quantity) as quantity, sum(amount) as amount
    from entries group by kind, 2, case when kind = 'item' and item_id is not null then null else item_code end,
      case when kind = 'item' and item_id is not null then null else item_name end
  ), prices as (
    select distinct on (item_id) item_id, new_price, business_date
    from public.inventory_price_logs order by item_id, changed_at desc, id desc
  )
  select jsonb_build_object(
    'sales', coalesce((select jsonb_agg(jsonb_build_object('kind', kind, 'posItemId', item_id, 'code', item_code, 'name', item_name, 'quantity', quantity, 'amount', amount)) from sales), '[]'),
    'priceDates', coalesce((select jsonb_agg(jsonb_build_array(i.id, p.business_date)) from prices p
      join public.inventory i on i.id = p.item_id and i.purchase_price = p.new_price), '[]'),
    'recipes', coalesce((select jsonb_agg(public.pos_cost_recipe_version_json_v1(v.id) order by r.id)
      from public.pos_cost_recipes r join public.pos_cost_recipe_versions v
        on v.recipe_id = r.id and v.version = r.current_version), '[]')
  ) into v_result;
  return v_result;
end $$;

revoke all on function public.pos_cost_recipe_version_json_v1(bigint) from public, anon, authenticated, service_role;
revoke all on function public.pos_cost_recipe_verifier_v1(bigint) from public, anon, authenticated, service_role;
revoke all on function public.pos_confirm_no_ingredient_cost_v1(text, bigint, text, integer, uuid, text, bigint) from public, anon, authenticated;
revoke all on function public.pos_save_cost_recipe_v1(text, bigint, text, integer, uuid, jsonb, text, bigint) from public, anon, authenticated;
revoke all on function public.pos_verify_cost_recipe_v1(bigint, integer, jsonb, bigint) from public, anon, authenticated;
revoke all on function public.pos_menu_cost_context_v1(date, date) from public, anon, authenticated;
grant execute on function public.pos_save_cost_recipe_v1(text, bigint, text, integer, uuid, jsonb, text, bigint) to service_role;
grant execute on function public.pos_confirm_no_ingredient_cost_v1(text, bigint, text, integer, uuid, text, bigint) to service_role;
grant execute on function public.pos_verify_cost_recipe_v1(bigint, integer, jsonb, bigint) to service_role;
grant execute on function public.pos_menu_cost_context_v1(date, date) to service_role;

commit;
