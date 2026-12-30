-- BABA-POS-MAPPING-RENEWAL-01-P1-UNIFY-FIX-01
-- Save configuration only. The deduction engine, stock, costs and execution controls are untouched.
begin;

create table public.pos_menu_deduction_changes (
  request_id uuid primary key,
  actor_id bigint not null,
  actor_username text not null,
  pos_product_id bigint not null,
  pos_option_id text,
  recipe_version integer not null,
  mapping_id bigint not null,
  request jsonb not null,
  result jsonb not null,
  saved_at timestamptz not null default now()
);
alter table public.pos_menu_deduction_changes enable row level security;
revoke all on public.pos_menu_deduction_changes from public, anon, authenticated, service_role;
grant select on public.pos_menu_deduction_changes to service_role;

-- Serialize legacy row edits on the parent used by the aggregate writer. NOWAIT avoids
-- lock inversion when a legacy UPDATE already owns the child row. Deletes by FK cascade
-- may see a deleted parent. Legacy non-cascade deletion retains its own eligibility rules.
create function public.pos_lock_mapping_recipe_parent_v1() returns trigger
language plpgsql set search_path = pg_catalog, public
as $$
declare
  v_parent public.pos_item_mappings%rowtype;
begin
  if tg_op = 'UPDATE' and new.mapping_id is distinct from old.mapping_id then
    raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
  end if;
  select * into v_parent from public.pos_item_mappings
    where id = case when tg_op = 'DELETE' then old.mapping_id else new.mapping_id end
    for no key update nowait;
  if tg_op = 'DELETE' then return old; end if;
  if not found or v_parent.archived_at is not null or v_parent.mapping_type <> 'recipe' then
    raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
  end if;
  if tg_op = 'INSERT' and exists (
    select 1 from public.pos_item_mapping_recipes where mapping_id = new.mapping_id and inventory_item_id = new.inventory_item_id
  ) then
    raise exception 'Duplicate deduction ingredient' using errcode = '23505';
  end if;
  return new;
end $$;
revoke all on function public.pos_lock_mapping_recipe_parent_v1() from public, anon, authenticated;
create trigger pos_lock_mapping_recipe_parent
  before insert or update or delete on public.pos_item_mapping_recipes
  for each row execute function public.pos_lock_mapping_recipe_parent_v1();

-- The browser compares precisely this shape. IDs, versions, flags and quantities are
-- also checked in the locked write transaction, including rows that are already inactive.
create function public.pos_menu_deduction_snapshot_v1(p_product_id bigint, p_option_id text) returns jsonb
language sql stable set search_path = pg_catalog, public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', m.id, 'productId', m.pos_product_id, 'optionId', p_option_id, 'type', m.mapping_type,
    'inventoryItemId', m.inventory_item_id, 'multiplier', m.quantity_multiplier,
    'sourceQuantity', m.source_quantity, 'sourceUnit', m.source_unit,
    'sourcePackageQuantity', m.source_package_content_quantity, 'sourcePackageUnit', m.source_package_content_unit,
    'active', m.is_active, 'archived', m.archived_at is not null, 'version', m.mapping_version,
    'codeSnapshot', m.pos_product_code_snapshot,
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', r.id, 'inventoryItemId', r.inventory_item_id, 'quantity', r.quantity_per_pos_unit,
        'sourceQuantity', r.source_quantity, 'sourceUnit', r.source_unit,
        'sourcePackageQuantity', r.source_package_content_quantity, 'sourcePackageUnit', r.source_package_content_unit,
        'active', r.is_active, 'required', r.is_required, 'version', r.version
      ) order by r.id)
      from public.pos_item_mapping_recipes r where r.mapping_id = m.id
    ), '[]'::jsonb)
  ) order by m.id), '[]'::jsonb)
  from public.pos_item_mappings m
  where m.pos_product_id = p_product_id
    and m.target_type = case when p_option_id is null then 'product' else 'option' end
    and m.pos_option_id is not distinct from p_option_id
$$;
revoke all on function public.pos_menu_deduction_snapshot_v1(bigint, text) from public, anon, authenticated;
grant execute on function public.pos_menu_deduction_snapshot_v1(bigint, text) to service_role;

-- Same mass/volume units as menu-cost.ts. Counted units have a ratio of one
-- only when the recipe uses the inventory's own unit.
create function public.pos_menu_deduction_quantity_v1(
  p_quantity numeric, p_unit text, p_managed text, p_content_quantity numeric, p_content_unit text
) returns numeric
language sql immutable set search_path = pg_catalog, public
as $$
  with units(unit, kind, factor) as (values
    ('g', 'mass', 1), ('gr', 'mass', 1), ('kg', 'mass', 1000),
    ('ml', 'volume', 1), ('l', 'volume', 1000), ('lít', 'volume', 1000), ('lit', 'volume', 1000)
  )
  select round(case
    when nullif(btrim(p_managed), '') is null or p_quantity::text in ('NaN','Infinity','-Infinity') or p_quantity <= 0 then null
    when m.kind is not null and c.kind is not null and p_content_quantity > 0
      and (m.kind <> c.kind or m.factor <> c.factor * p_content_quantity) then null
    when lower(normalize(btrim(p_unit))) = lower(normalize(btrim(p_managed))) then p_quantity
    when u.kind = m.kind then p_quantity * u.factor / m.factor
    when m.kind is null and u.kind = c.kind and p_content_quantity > 0 and p_content_quantity::text not in ('NaN','Infinity','-Infinity')
      then p_quantity * u.factor / (c.factor * p_content_quantity)
  end, 6)
  from (values (1)) seed(n)
  left join units u on u.unit = lower(normalize(btrim(p_unit)))
  left join units m on m.unit = lower(normalize(btrim(p_managed)))
  left join units c on c.unit = lower(normalize(btrim(p_content_unit)))
$$;
revoke all on function public.pos_menu_deduction_quantity_v1(numeric, text, text, numeric, text) from public, anon, authenticated, service_role;

create function public.pos_save_menu_deduction_v1(p_actor_id bigint, p_request_id uuid, p_change jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public
set lock_timeout = '1500ms'
as $$
declare
  v_actor text;
  v_replay public.pos_menu_deduction_changes%rowtype;
  v_product_id bigint := (p_change->>'productId')::bigint;
  v_option_id text := p_change->>'optionId';
  v_product public.pos_products%rowtype;
  v_raw jsonb;
  v_options text[];
  v_mapping public.pos_item_mappings%rowtype;
  v_recipe public.pos_cost_recipes%rowtype;
  v_version_id bigint;
  v_before jsonb;
  v_result jsonb;
  v_selected bigint[];
  v_exclude bigint[];
  v_removed bigint[];
  v_line_ids bigint[];
  v_line record;
  v_managed numeric;
  v_source_qty numeric;
  v_source_unit text;
  v_package_qty numeric;
  v_package_unit text;
  v_changed boolean := false;
  v_row_count integer;
begin
  -- SHARE protects the permission decision against an in-flight role or login change.
  select username into v_actor from public.users where id = p_actor_id and is_active and app_login_enabled
    and lower(btrim(role::text)) in ('owner','master','manager','leader') for share nowait;
  if not found or nullif(btrim(v_actor), '') is null then
    raise exception 'POS_DEDUCTION_FORBIDDEN' using errcode = '42501';
  end if;

  if p_request_id is null or v_product_id is null or v_product_id < 1 or jsonb_typeof(p_change) is distinct from 'object'
    or jsonb_typeof(p_change->'before') is distinct from 'array'
    or jsonb_typeof(p_change->'selected') is distinct from 'array'
    or jsonb_typeof(p_change->'excludeRowIds') is distinct from 'array' then
    raise exception 'POS_DEDUCTION_INVALID' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(781024, hashtext(p_request_id::text));
  select * into v_replay from public.pos_menu_deduction_changes where request_id = p_request_id;
  if found then
    if v_replay.actor_id is distinct from p_actor_id or v_replay.request is distinct from p_change then
      raise exception 'POS_DEDUCTION_REQUEST_CONFLICT' using errcode = '40001';
    end if;
    return v_replay.result;
  end if;

  -- Product row locking coordinates new configuration links through these
  -- existing FKs. NOT VALID FKs still enforce new references.
  if (select count(*) from pg_constraint
    where contype = 'f' and confrelid = 'public.pos_products'::regclass
      and ((conrelid = 'public.pos_item_mappings'::regclass and conname = 'pos_item_mappings_pos_product_id_fkey')
        or (conrelid = 'public.inventory_keg_tracking_mappings'::regclass and conname = 'inventory_keg_tracking_mappings_pos_product_id_fkey'))
  ) <> 2 then
    raise exception 'POS_DEDUCTION_UNAVAILABLE' using errcode = '55000';
  end if;

  select coalesce(array_agg(value::bigint order by value::bigint), '{}') into v_selected
    from jsonb_array_elements_text(p_change->'selected');
  select coalesce(array_agg(value::bigint order by value::bigint), '{}') into v_exclude
    from jsonb_array_elements_text(p_change->'excludeRowIds');
  if cardinality(v_selected) not between 1 and 100 or cardinality(v_exclude) > 100
    or cardinality(v_selected) <> (select count(distinct id) from unnest(v_selected) id)
    or exists (select 1 from unnest(v_selected) id where id <= 0) then
    raise exception 'POS_DEDUCTION_INVALID' using errcode = '22023';
  end if;

  -- Coordinate with existing cost writes before taking the product lock. The product
  -- lock also protects the FK used by new mapping/keg links for this product.
  perform pg_advisory_xact_lock(hashtextextended('pos_cost_recipe:' || v_product_id || ':' || coalesce(v_option_id,''), 0));
  select * into v_product from public.pos_products where id = v_product_id for update nowait;
  if not found or v_product.source is distinct from 'cukcuk' or v_product.is_active is not true
    or nullif(btrim(v_product.pos_item_id), '') is null or nullif(btrim(v_product.item_code), '') is null
    or v_product.pos_item_id is distinct from p_change->>'posItemId'
    or v_product.item_code is distinct from p_change->>'productCode' then
    raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
  end if;
  v_raw := coalesce(v_product.raw_json, '{}'::jsonb);

  -- A product with options is managed per option, and only an existing isolated
  -- recipe option under an explicitly ignored base can use this path.
  if exists (
    select from jsonb_array_elements(coalesce(nullif(v_raw->'Children', 'null'), nullif(v_raw#>'{Detail,Children}', 'null'), '[]')) c
    where c->'InActive' is distinct from 'true'::jsonb and c->'Inactive' is distinct from 'true'::jsonb
  ) or exists (select from public.inventory_keg_tracking_mappings where pos_product_id = v_product_id) then
    raise exception 'POS_DEDUCTION_SPECIAL' using errcode = '22023';
  end if;
  select coalesce(array_agg(coalesce(nullif(btrim(o->>'Id'),''), nullif(btrim(o->>'InventoryItemAdditionID'),''))), '{}')
    into v_options
    from jsonb_array_elements(coalesce(nullif(v_raw->'AdditionCategories', 'null'), nullif(v_raw#>'{Detail,AdditionCategories}', 'null'), '[]')) g
    cross join lateral jsonb_array_elements(coalesce(nullif(g->'Additions', 'null'), '[]')) o
    where o->'InActive' is distinct from 'true'::jsonb and o->'Inactive' is distinct from 'true'::jsonb;
  if (v_option_id is null and cardinality(v_options) > 0)
    or (v_option_id is not null and (not (v_option_id = any(v_options)) or cardinality(v_options) <>
        (select count(distinct id) from unnest(v_options) id))) then
    raise exception 'POS_DEDUCTION_SPECIAL' using errcode = '22023';
  end if;

  perform id from public.pos_item_mappings where pos_product_id = v_product_id
    or (pos_product_id is null and btrim(pos_item_code) in (btrim(v_product.item_code),
      btrim(v_product.item_code) || '::option::' || coalesce(v_option_id,'')))
    order by id for update nowait;

  if exists (
    select from public.pos_item_mappings where pos_product_id is null and archived_at is null
      and btrim(pos_item_code) in (btrim(v_product.item_code), btrim(v_product.item_code) || '::option::' || coalesce(v_option_id,''))
  ) or exists (
    select from public.pos_item_mappings where pos_product_id = v_product_id and
      ((target_type = 'product' and pos_option_id is not null) or (target_type = 'option' and pos_option_id is null)
        or target_type is null or target_type not in ('product','option'))
  ) then
    raise exception 'POS_DEDUCTION_SPECIAL' using errcode = '22023';
  end if;

  if v_option_id is not null then
    if (select count(*) from public.pos_item_mappings where pos_product_id = v_product_id and pos_option_id is null) <> 1
      or not exists (select from public.pos_item_mappings where pos_product_id = v_product_id and pos_option_id is null
        and is_active and archived_at is null and mapping_type = 'ignore'
        and pos_product_code_snapshot = v_product.item_code)
      or exists (select from public.pos_item_mappings where pos_product_id = v_product_id
        and pos_option_id <> v_option_id and (not is_active or archived_at is not null or mapping_type <> 'ignore'
          or pos_option_id <> all(v_options)))
      or cardinality(v_options) - 1 <> (select count(*) from public.pos_item_mappings
        where pos_product_id = v_product_id and pos_option_id <> v_option_id) then
      raise exception 'POS_DEDUCTION_SPECIAL' using errcode = '22023';
    end if;
  elsif exists (select from public.pos_item_mappings where pos_product_id = v_product_id and target_type = 'option') then
    raise exception 'POS_DEDUCTION_SPECIAL' using errcode = '22023';
  end if;

  select * into v_mapping from public.pos_item_mappings where pos_product_id = v_product_id
    and pos_option_id is not distinct from v_option_id
    order by id limit 1;

  if v_mapping.id is not null then
    perform id from public.pos_item_mapping_recipes where mapping_id = v_mapping.id order by id for update nowait;
  end if;
  v_before := public.pos_menu_deduction_snapshot_v1(v_product_id, v_option_id);
  if v_before is distinct from p_change->'before' then
    raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
  end if;

  if jsonb_array_length(v_before) > 1 or (v_mapping.id is not null and (
    v_mapping.archived_at is not null or v_mapping.is_active is not true or v_mapping.mapping_type <> 'recipe'
    or v_mapping.pos_product_code_snapshot is distinct from v_product.item_code
    or v_mapping.inventory_item_id is not null or v_mapping.quantity_multiplier is distinct from 1
  )) or (v_mapping.id is null and (v_option_id is not null or exists (
    select from public.pos_products where id <> v_product_id and source = 'cukcuk' and is_active
      and btrim(item_code) = btrim(v_product.item_code)
  ) or not exists (
    select from pg_index where indexrelid = to_regclass('public.pos_item_mappings_active_product_uidx')
      and indisvalid and indisunique
  ))) or exists (
    select from public.pos_item_mapping_recipes where mapping_id = v_mapping.id group by inventory_item_id having count(*) > 1
  ) or exists (
    select from public.pos_item_mapping_recipes where mapping_id = v_mapping.id and not is_active and inventory_item_id = any(v_selected)
  ) then
    raise exception 'POS_DEDUCTION_SPECIAL' using errcode = '22023';
  end if;

  select * into v_recipe from public.pos_cost_recipes where pos_product_id = v_product_id
    and pos_option_id = coalesce(v_option_id,'') for share nowait;
  if not found or v_recipe.id is distinct from (p_change->>'recipeId')::bigint
    or v_recipe.current_version is distinct from (p_change->>'recipeVersion')::integer then
    raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
  end if;
  select id into v_version_id from public.pos_cost_recipe_versions
    where recipe_id = v_recipe.id and version = v_recipe.current_version and kind = 'recipe';
  select coalesce(array_agg(inventory_item_id order by inventory_item_id), '{}') into v_line_ids
    from public.pos_cost_recipe_lines where version_id = v_version_id and inventory_item_id = any(v_selected);
  if v_line_ids <> v_selected then
    raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
  end if;

  select coalesce(array_agg(id order by id), '{}') into v_removed from public.pos_item_mapping_recipes
    where mapping_id = v_mapping.id and is_active and inventory_item_id <> all(v_selected);
  if v_removed <> v_exclude then
    raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
  end if;

  if v_mapping.id is null then
    insert into public.pos_item_mappings (
      pos_item_code, pos_item_name, pos_unit_name, mapping_type, inventory_item_id, quantity_multiplier, is_active,
      pos_product_id, target_type, pos_product_code_snapshot, pos_product_name_snapshot,
      mapping_version, last_reconciled_at, updated_at, updated_by
    ) values (
      btrim(v_product.item_code), v_product.item_name, v_product.unit_name, 'recipe', null, 1, true,
      v_product_id, 'product', v_product.item_code, v_product.item_name, 1, now(), now(), v_actor
    ) returning * into v_mapping;
  end if;

  -- Validate the recipe's item snapshots under row locks before using any factor.
  -- A failed row, audit insert or permissions check rolls back the whole request.
  v_row_count := 0;
  for v_line in
    select l.quantity, l.unit as input_unit, l.item_unit, l.item_content_quantity, l.item_content_unit,
      i.id, i.unit, i.package_content_quantity, i.package_content_unit, i.is_active
    from public.pos_cost_recipe_lines l join public.inventory i on i.id = l.inventory_item_id
    where l.version_id = v_version_id and l.inventory_item_id = any(v_selected)
    order by i.id for share of i nowait
  loop
    v_row_count := v_row_count + 1;
    v_managed := public.pos_menu_deduction_quantity_v1(v_line.quantity, v_line.input_unit, v_line.unit,
      v_line.package_content_quantity, v_line.package_content_unit);
    if v_line.is_active is not true or v_line.item_unit is distinct from v_line.unit
      or v_line.item_content_quantity is distinct from v_line.package_content_quantity
      or v_line.item_content_unit is distinct from v_line.package_content_unit
      or v_managed is null or v_managed <= 0 or v_managed::text in ('NaN','Infinity','-Infinity') then
      raise exception 'POS_DEDUCTION_ITEM_CHANGED' using errcode = '22023';
    end if;
    if exists (
      select from public.pos_item_mapping_recipes r
      where r.mapping_id = v_mapping.id and r.inventory_item_id = v_line.id
        and (r.quantity_per_pos_unit <= 0 or r.quantity_per_pos_unit::text in ('NaN','Infinity','-Infinity')
          or (num_nonnulls(r.source_quantity, r.source_unit, r.source_package_content_quantity, r.source_package_content_unit) <> 0
            and (r.source_package_content_quantity is distinct from v_line.package_content_quantity
              or lower(btrim(r.source_package_content_unit)) is distinct from lower(btrim(v_line.package_content_unit))
              or round(r.quantity_per_pos_unit, 6) is distinct from public.pos_menu_deduction_quantity_v1(r.source_quantity, r.source_unit,
                v_line.unit, v_line.package_content_quantity, v_line.package_content_unit))))
    ) then
      raise exception 'POS_DEDUCTION_ITEM_CHANGED' using errcode = '22023';
    end if;

    -- The legacy editor only supports source fields as a complete ml/g package
    -- conversion. Other units are saved as an exact managed quantity.
    v_source_qty := null; v_source_unit := null; v_package_qty := null; v_package_unit := null;
    if lower(btrim(v_line.input_unit)) in ('ml','g')
      and lower(btrim(v_line.input_unit)) = lower(btrim(v_line.package_content_unit))
      and v_line.package_content_quantity > 0
      and v_managed = round(v_line.quantity / v_line.package_content_quantity, 6) then
      v_source_qty := v_line.quantity;
      v_source_unit := lower(btrim(v_line.input_unit));
      v_package_qty := v_line.package_content_quantity;
      v_package_unit := v_source_unit;
    end if;

    if not exists (select from public.pos_item_mapping_recipes where mapping_id = v_mapping.id and inventory_item_id = v_line.id) then
      insert into public.pos_item_mapping_recipes(mapping_id, inventory_item_id, quantity_per_pos_unit, source_quantity, source_unit,
        source_package_content_quantity, source_package_content_unit, is_active, is_required, version, updated_at, updated_by)
      values (v_mapping.id, v_line.id, v_managed, v_source_qty, v_source_unit, v_package_qty, v_package_unit, true, true, 1, now(), v_actor);
      v_changed := true;
    else
      update public.pos_item_mapping_recipes set quantity_per_pos_unit = v_managed, source_quantity = v_source_qty,
        source_unit = v_source_unit, source_package_content_quantity = v_package_qty, source_package_content_unit = v_package_unit,
        version = version + 1, updated_at = now(), updated_by = v_actor
      where mapping_id = v_mapping.id and inventory_item_id = v_line.id and round(quantity_per_pos_unit, 6) is distinct from v_managed;
      v_changed := v_changed or found;
    end if;
  end loop;
  if v_row_count <> cardinality(v_selected) then
    raise exception 'POS_DEDUCTION_ITEM_CHANGED' using errcode = '22023';
  end if;

  update public.pos_item_mapping_recipes set is_active = false, version = version + 1, updated_at = now(), updated_by = v_actor
    where mapping_id = v_mapping.id and id = any(v_removed);
  v_changed := v_changed or found;
  if v_changed and jsonb_array_length(v_before) = 1 then
    update public.pos_item_mappings set mapping_version = mapping_version + 1, updated_at = now(), updated_by = v_actor
      where id = v_mapping.id;
  end if;

  v_result := jsonb_build_object('changed', v_changed, 'recipeVersion', v_recipe.current_version,
    'records', public.pos_menu_deduction_snapshot_v1(v_product_id, v_option_id));
  insert into public.pos_menu_deduction_changes(request_id, actor_id, actor_username, pos_product_id, pos_option_id,
    recipe_version, mapping_id, request, result)
    values (p_request_id, p_actor_id, v_actor, v_product_id, v_option_id, v_recipe.current_version, v_mapping.id, p_change, v_result);
  return v_result;
end $$;
revoke all on function public.pos_save_menu_deduction_v1(bigint, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.pos_save_menu_deduction_v1(bigint, uuid, jsonb) to service_role;

commit;
