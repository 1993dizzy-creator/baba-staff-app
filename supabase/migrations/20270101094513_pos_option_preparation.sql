begin;

create schema pos_option_preparation;
revoke all on schema pos_option_preparation from public, anon, authenticated, service_role;

-- Read-only observation from the approved 92-day Notion review. A candidate
-- has no authority to resolve a receipt or verify a recipe.
create function pos_option_preparation.observations()
returns table (product_id bigint, pos_id text, canonical_id text, raw_candidate text, policy text, policy_hold boolean)
language sql immutable set search_path = pg_catalog
as $$
  values
    (167::bigint, 'ad40d782-e196-491a-bc4c-c5b707387ba0', 'b29a6ad6-ba12-40a0-85f2-9fa58fc24d5f', '46dfc96b-100d-4a12-bd26-9fdb76a5c06a', 'increment_only', false),
    (166::bigint, '864dd656-acfb-4707-b4cd-91dd004443c1', 'b29a6ad6-ba12-40a0-85f2-9fa58fc24d5f', 'd4a3d9d7-77e0-44cb-ae51-0b474d975200', 'increment_only', false),
    (165::bigint, 'bda010f0-48c4-4e7b-a6be-a590b5851899', 'b29a6ad6-ba12-40a0-85f2-9fa58fc24d5f', 'b1fa5e18-1674-44e0-b1a8-b2ddf09d4993', 'increment_only', false),
    (266::bigint, '1a8e72f6-3102-4216-9863-1528154f6a53', 'f6b9c519-11b9-4838-9f3a-25390d089bdd', '31a1f009-36ef-427d-a381-5323edb8cc80', 'increment_only', false),
    (256::bigint, '861b1c14-4ac5-4917-b43c-48a9a544978e', '55c45f1c-52be-4a96-85aa-cf343a5b7089', 'b38635b0-c818-4fae-a686-db0fd72b5e85', 'increment_only', false),
    (256::bigint, '861b1c14-4ac5-4917-b43c-48a9a544978e', 'c3f5dde9-cf9d-4f06-9518-eae863db7f01', '9ea56917-bfe5-43b6-8b84-6178a3aefb30', 'increment_only', false),
    (256::bigint, '861b1c14-4ac5-4917-b43c-48a9a544978e', '7ccc416b-e790-4a65-818a-edbc10acb927', '0818789e-75af-4a74-a9f9-ea0189271cc9', 'increment_only', false),
    (49::bigint, 'b10052c8-3a8c-4983-ad55-031121ae837b', 'd24c4abf-e752-4877-bd25-81d7bce8ec62', '07246e42-6024-4f17-8cec-1789e4de77a2', 'complete_drink', false),
    (49::bigint, 'b10052c8-3a8c-4983-ad55-031121ae837b', 'fd16a34c-9229-496f-a8d8-9a2d5e501110', '936a6164-9981-4248-856d-0058f86da4e8', 'complete_drink', false),
    (49::bigint, 'b10052c8-3a8c-4983-ad55-031121ae837b', 'f5a478e5-7686-4ae1-95b0-dec8576e37db', 'd731f0d9-7e60-44f8-8046-144ea117e1c0', 'complete_drink', false),
    (48::bigint, '2b399289-5778-400c-b7bb-89074f2387a4', '788615e3-f708-42ce-861a-46391776bc7d', '6057cc56-ef4f-441e-a49a-f47c28c7f75d', 'complete_drink', true),
    (48::bigint, '2b399289-5778-400c-b7bb-89074f2387a4', '9d90304c-097e-4dde-a2f7-88524a6cd600', 'b4c9e8dd-ae41-4945-bd72-722248a74f7b', 'complete_drink', false),
    (48::bigint, '2b399289-5778-400c-b7bb-89074f2387a4', '1d3fd811-2019-4f44-b441-ae2991383882', '6f5a7311-e53b-448c-a82d-9fd12f144e2e', 'complete_drink', false),
    (308::bigint, '86dc473f-45dd-4c74-bd29-8121a794ec80', '20fc517a-2d0f-48f1-a34d-1dafb7154e90', null, 'complete_drink', false),
    (308::bigint, '86dc473f-45dd-4c74-bd29-8121a794ec80', '6d9f3ad7-e57e-41e6-89c7-20ce9fdd6daf', 'ad49fd57-fdd6-41f0-8c57-b869ad5f0394', 'complete_drink', false),
    (308::bigint, '86dc473f-45dd-4c74-bd29-8121a794ec80', '6d57b0d8-2ebb-456e-af17-be7fa6fb1812', 'e873f7a4-c4c9-432a-bd1a-9836bd345bcb', 'complete_drink', false),
    (46::bigint, '07cfe1ee-73f8-4c12-9c1a-acf6a18197e9', '7c8644ed-d198-42b7-a326-13d66a814828', null, 'complete_drink', false),
    (46::bigint, '07cfe1ee-73f8-4c12-9c1a-acf6a18197e9', 'd7be29cb-ba55-4651-b442-4a30f70395d9', null, 'complete_drink', false),
    (46::bigint, '07cfe1ee-73f8-4c12-9c1a-acf6a18197e9', '4b3d2b43-58d2-40f6-8c98-a8b434b0235c', '9f90a808-b9ca-4841-a68e-80c177766be4', 'complete_drink', false),
    (306::bigint, 'e65a527a-853d-4c8b-97a8-0d2d69bf774a', 'c64e923a-6d38-4360-87fc-11f41882e6d2', null, 'complete_drink', false),
    (306::bigint, 'e65a527a-853d-4c8b-97a8-0d2d69bf774a', 'bec05c28-ef1e-47b2-8122-39f768dba958', 'f0123453-100d-4fd5-8f6e-ce86a35566b0', 'complete_drink', false),
    (306::bigint, 'e65a527a-853d-4c8b-97a8-0d2d69bf774a', 'f0470471-d43d-4d7e-a808-ad0be7a1f1bc', '959002cf-68e1-426f-8f48-ec42e6feef67', 'complete_drink', false)
$$;

create table pos_option_preparation.relations (
  provider text not null check (provider = 'cukcuk'),
  receipt_source text not null check (receipt_source in ('cukcuk', 'manual')),
  option_origin text not null check (option_origin in ('pos-original', 'app-manual')),
  pos_id text not null,
  raw_id text not null check (raw_id <> ''),
  canonical_id text not null check (canonical_id <> ''),
  basis text not null check (basis in ('provider', 'approved_alias')),
  evidence text not null check (length(btrim(evidence)) between 12 and 1000),
  catalog jsonb not null,
  version integer not null check (version > 0),
  approved_by bigint not null,
  valid_from timestamptz not null,
  valid_until timestamptz not null check (valid_until > valid_from),
  active boolean not null,
  primary key (provider, receipt_source, option_origin, pos_id, canonical_id),
  unique (provider, receipt_source, option_origin, pos_id, raw_id),
  check ((option_origin = 'pos-original' and receipt_source = 'cukcuk')
    or (option_origin = 'app-manual' and raw_id = canonical_id and basis = 'approved_alias'))
);

create table pos_option_preparation.measurements (
  version_id bigint primary key references public.pos_cost_recipe_versions(id),
  actor_id bigint not null,
  context jsonb not null,
  evidence text not null check (length(btrim(evidence)) between 12 and 1000)
);

create table pos_option_preparation.plans (
  product_id bigint not null,
  option_id text not null,
  version integer not null check (version > 0),
  recipe_version_id bigint not null references public.pos_cost_recipe_versions(id),
  context jsonb not null,
  item_ids jsonb not null,
  actor_id bigint not null,
  primary key (product_id, option_id)
);

-- One material plan is shared. Each receipt scope confirms a specific
-- revision against its own relationship snapshot.
create table pos_option_preparation.plan_scopes (
  product_id bigint not null,
  option_id text not null,
  scope text not null check (scope in ('pos', 'manual', 'edited')),
  plan_version integer not null check (plan_version > 0),
  relationship jsonb not null,
  primary key (product_id, option_id, scope),
  foreign key (product_id, option_id) references pos_option_preparation.plans(product_id, option_id)
);

-- The same transaction records the actor, before/after, and replay result.
create table pos_option_preparation.requests (
  id uuid primary key,
  actor_id bigint not null,
  action text not null,
  input jsonb not null,
  previous jsonb,
  result jsonb not null,
  saved_at timestamptz not null default now()
);

revoke all on all tables in schema pos_option_preparation from public, anon, authenticated, service_role;
revoke all on all functions in schema pos_option_preparation from public, anon, authenticated, service_role;

create function pos_option_preparation.active_claims(basis jsonb)
returns boolean language sql immutable set search_path = pg_catalog
as $$
  select not exists (
    select from (values ('InActive', false), ('Inactive', false), ('IsActive', true)) f(field, positive)
    where nullif(basis->f.field, 'null') is not null
      and (jsonb_typeof(basis->f.field) not in ('boolean','string','number')
        or lower(btrim(basis->>f.field)) not in ('true','false','1','0','yes','no')
        or (lower(btrim(basis->>f.field)) in ('true','1','yes')) <> f.positive)
  )
$$;

create function pos_option_preparation.product_claims(raw jsonb, expected_id text)
returns boolean language sql immutable set search_path = pg_catalog
as $$
  select jsonb_typeof(raw) = 'object'
    and (nullif(raw->'Detail','null') is null or jsonb_typeof(raw->'Detail') = 'object')
    and not exists (
      select from (values (raw), (raw->'Detail')) source(basis)
      cross join (values ('Id'), ('InventoryItemID'), ('InventoryItemId'), ('ItemID'), ('ItemId')) f(field)
      where nullif(source.basis->f.field, 'null') is not null
        and (jsonb_typeof(source.basis->f.field) <> 'string' or nullif(btrim(source.basis->>f.field),'') is distinct from expected_id)
    )
    and pos_option_preparation.active_claims(raw)
    and pos_option_preparation.active_claims(raw->'Detail')
$$;

-- Keep both identifier claims even when the row cannot supply a canonical option.
create function pos_option_preparation.options(raw jsonb)
returns table (location text, option_id text, claims text[], catalog jsonb, usable boolean, incomplete boolean)
language sql immutable set search_path = pg_catalog
as $$
  select src.location, coalesce(ids.primary_id, ids.addition_id),
    array_remove(array[ids.primary_id, ids.addition_id], null),
    case when jsonb_typeof(a) = 'object' and jsonb_typeof(g) = 'object' then
      jsonb_build_object('option', a - 'Id' - 'InventoryItemAdditionID' - 'InActive' - 'Inactive' - 'IsActive',
        'group', g - 'Additions')
    end,
    coalesce(jsonb_typeof(a) = 'object'
      and (not (a ? 'Id') or jsonb_typeof(a->'Id') in ('string', 'null'))
      and (not (a ? 'InventoryItemAdditionID') or jsonb_typeof(a->'InventoryItemAdditionID') in ('string', 'null'))
      and (ids.primary_id is null or ids.addition_id is null or ids.primary_id = ids.addition_id)
      and pos_option_preparation.active_claims(a), false),
    jsonb_typeof(src.categories) <> 'array'
      or g is not null and (jsonb_typeof(g) <> 'object' or jsonb_typeof(g->'Additions') is distinct from 'array')
      or a is not null and (jsonb_typeof(a) <> 'object' or coalesce(ids.primary_id, ids.addition_id) is null
        or coalesce(jsonb_typeof(a->'Id') not in ('string','number','null'), false)
        or coalesce(jsonb_typeof(a->'InventoryItemAdditionID') not in ('string','number','null'), false))
  from (values ('root', nullif(raw->'AdditionCategories','null')), ('detail', nullif(raw#>'{Detail,AdditionCategories}','null'))) src(location, categories)
  left join lateral jsonb_array_elements(case jsonb_typeof(src.categories)
    when 'array' then src.categories else '[]'::jsonb end) g on true
  left join lateral jsonb_array_elements(case jsonb_typeof(g->'Additions')
    when 'array' then g->'Additions' else '[]'::jsonb end) a on true
  cross join lateral (select
    case when jsonb_typeof(a->'Id') in ('string','number') then nullif(btrim(a->>'Id'),'') end primary_id,
    case when jsonb_typeof(a->'InventoryItemAdditionID') in ('string','number')
      then nullif(btrim(a->>'InventoryItemAdditionID'),'') end addition_id) ids
  where src.categories is not null
$$;

-- Compute the physical basis from the same units and packaging as live mapping
-- validation. Verification keeps the unrounded managed amount for costing.
create function pos_option_preparation.materials(p_versions bigint[])
returns table (version_id bigint, item_id bigint, basis jsonb, managed numeric, rounded numeric, price numeric, usable boolean)
language sql stable set search_path = pg_catalog
as $$
  select l.version_id, l.inventory_item_id,
    jsonb_build_object('itemId', l.inventory_item_id, 'name', i.item_name, 'nameVi', i.item_name_vi,
      'unit', i.unit, 'packQuantity', i.package_content_quantity, 'packUnit', i.package_content_unit,
      'quantity', l.quantity, 'inputUnit', l.unit),
    case
      when lower(normalize(btrim(l.unit))) = lower(normalize(btrim(i.unit))) then l.quantity
      when u.unit = m.unit then l.quantity * u.factor / m.factor
      when m.unit is null and u.unit = c.unit and i.package_content_quantity > 0
        then l.quantity * u.factor / (c.factor * i.package_content_quantity)
    end,
    public.pos_menu_deduction_quantity_v1(l.quantity, l.unit, i.unit, i.package_content_quantity, i.package_content_unit),
    i.purchase_price,
    coalesce(i.is_active and (l.item_unit, l.item_content_quantity, l.item_content_unit)
      is not distinct from (i.unit, i.package_content_quantity, i.package_content_unit), false)
      and (i.package_content_quantity is null and nullif(btrim(i.package_content_unit), '') is null
        or (i.package_content_quantity is not null and i.package_content_quantity > 0
          and i.package_content_quantity::text not in ('NaN','Infinity','-Infinity')
          and nullif(btrim(i.package_content_unit), '') is not null))
      and not exists (
        select from regexp_matches(coalesce(i.item_name, '') || ' ' || coalesce(i.item_name_vi, ''),
          '([0-9]+(?:[.,][0-9]+)?)[[:space:]]*ml\M', 'gi') cap
        where replace(cap[1], ',', '.')::numeric is distinct from i.package_content_quantity * c.factor
          and replace(cap[1], ',', '.')::numeric is distinct from case when m.unit = 'ml' then m.factor end
          and coalesce(c.unit, m.unit) = 'ml'
      )
  from public.pos_cost_recipe_lines l
  left join public.inventory i on i.id = l.inventory_item_id
  left join lateral public.pos_menu_deduction_metric_v1(l.unit) u on true
  left join lateral public.pos_menu_deduction_metric_v1(i.unit) m on true
  left join lateral public.pos_menu_deduction_metric_v1(i.package_content_unit) c on true
  where l.version_id = any(p_versions)
$$;

create function pos_option_preparation.relationship_state(
  r pos_option_preparation.relations, active_catalog jsonb, ids jsonb
) returns jsonb language sql stable set search_path = pg_catalog
as $$
  select jsonb_build_object('version', r.version, 'valid',
    coalesce(active_catalog is not null and r.active and r.catalog = active_catalog
      and now() >= r.valid_from and now() < r.valid_until
      and (r.raw_id = r.canonical_id or not (ids ? r.raw_id)), false),
    'source', r.receipt_source, 'origin', r.option_origin, 'rawId', r.raw_id, 'evidence', r.evidence, 'basis', r.basis,
    'approvedBy', r.approved_by, 'validFrom', r.valid_from, 'validUntil', r.valid_until)
$$;

-- Set-based projection for both the core read and locked single-target review.
create function pos_option_preparation.snapshots(p_product bigint, p_option text)
returns table (state jsonb) language sql stable set search_path = pg_catalog
as $$
  with products as materialized (
    select p.* from public.pos_products p where p.source = 'cukcuk' and p.is_active
      and (p_product is null or p.id = p_product)
      and exists (select from pos_option_preparation.observations() o
        where o.product_id = p.id and o.pos_id = p.pos_item_id)
  ), inventory_options as materialized (
    select p.id as product_id, o.* from products p cross join lateral pos_option_preparation.options(p.raw_json) o
  ), locations as (
    select product_id, count(distinct location) as count, bool_or(incomplete) as incomplete
    from inventory_options group by product_id
  ), catalog as materialized (
    select o.product_id, claim.id as option_id, (jsonb_agg(o.catalog order by o.location)->0) as option
    from inventory_options o
    cross join lateral (select distinct unnest(o.claims) as id) claim
    join locations src on src.product_id = o.product_id
    group by o.product_id, claim.id, src.count, src.incomplete
    having not src.incomplete and count(*) = src.count and count(distinct o.location) = src.count
      and count(distinct o.catalog) = 1 and bool_and(o.usable and o.option_id = claim.id)
  ), catalog_ids as (
    select o.product_id, jsonb_agg(distinct claim.id order by claim.id) as ids
    from inventory_options o cross join lateral unnest(o.claims) claim(id)
    group by o.product_id
  ), targets as materialized (
    select p.id as product_id, p.item_code, p.pos_item_id, p.raw_json, o.canonical_id as option_id,
      o.raw_candidate, o.policy, o.policy_hold,
      case when pos_option_preparation.product_claims(p.raw_json, p.pos_item_id) then c.option end as option,
      coalesce(ids.ids, '[]') as option_ids
    from products p join pos_option_preparation.observations() o on o.product_id = p.id
    left join catalog c on c.product_id = p.id and c.option_id = o.canonical_id
    left join catalog_ids ids on ids.product_id = p.id
    where (p_option is null or o.canonical_id = p_option)
  ), recipes as materialized (
    select r.pos_product_id as product_id, r.pos_option_id as option_id, r.id as recipe_id,
      v.id as version_id, v.version, v.kind, v.verified_at
    from products p join public.pos_cost_recipes r on r.pos_product_id = p.id
    join public.pos_cost_recipe_versions v on v.recipe_id = r.id and v.version = r.current_version
    where p_option is null or r.pos_option_id in ('', p_option)
  ), stock as (
    select m.version_id, jsonb_agg(m.basis || jsonb_build_object('managedQuantity',
      case when m.rounded between 0 and 99999999.9999 then m.rounded::numeric(12,4) end, 'usable',
      m.usable and coalesce(m.rounded between 0.0001 and 99999999.9999, false)) order by m.item_id) as materials,
      bool_and(m.usable and coalesce(m.rounded between 0.0001 and 99999999.9999, false)) as usable
    from pos_option_preparation.materials(array(select version_id from recipes)) m
    group by m.version_id
  ), map_lines as (
    select l.mapping_id, jsonb_agg(jsonb_build_array(l.id, l.version, l.is_active, l.inventory_item_id,
      l.quantity_per_pos_unit, l.source_quantity, l.source_unit, l.source_package_content_quantity,
      l.source_package_content_unit, l.is_required) order by l.id) as basis
    from products p join public.pos_item_mappings m on m.pos_product_id = p.id
      join public.pos_item_mapping_recipes l on l.mapping_id = m.id
    group by l.mapping_id
  ), map_rows as (
    select p.id as product_id, p.item_code, m.id, m.target_type, m.pos_option_id, m.mapping_type, m.is_active, m.archived_at,
      m.pos_product_code_snapshot, jsonb_build_array(m.id, m.target_type, m.pos_option_id,
      m.mapping_type, m.mapping_version, m.is_active, m.archived_at, m.pos_product_code_snapshot,
      m.inventory_item_id, m.quantity_multiplier, m.source_quantity, m.source_unit,
      m.source_package_content_quantity, m.source_package_content_unit,
      coalesce(l.basis, '[]')) as basis
    from products p join public.pos_item_mappings m on m.pos_product_id = p.id
    left join map_lines l on l.mapping_id = m.id
  ), parent_maps as (
    select product_id, jsonb_agg(basis order by id) as basis,
      count(*) filter (where is_active and archived_at is null) as parent_count,
      count(*) filter (where is_active and archived_at is null
        and mapping_type = 'ignore' and pos_product_code_snapshot is not distinct from item_code) as ignored_parents,
      count(*) filter (where is_active and archived_at is null and mapping_type <> 'recipe') as nonrecipe_parents
    from map_rows where target_type = 'product' group by product_id
  ), option_maps as (
    select product_id, pos_option_id, jsonb_agg(basis order by id) as basis
    from map_rows where target_type = 'option' group by product_id, pos_option_id
  ), facts as (
    select t.*, r.recipe_id, r.version_id, r.version, r.kind, r.verified_at,
      case when t.policy = 'increment_only' then base.version end as base_version,
      case when t.policy = 'increment_only' and base.kind = 'recipe' and base.verified_at is not null
        and coalesce(bs.usable, false)
        then jsonb_build_array(base.recipe_id, base.version, base.version_id, base.verified_at, bs.materials) end as base_recipe,
      coalesce(m.basis, '[]') || coalesce(om.basis, '[]') as mapping_basis,
      coalesce(s.materials, '[]') as materials, coalesce(s.usable, false) as stock_usable,
      t.option is not null and nullif(btrim(t.item_code), '') is not null
        and not exists (select from public.inventory_keg_tracking_mappings k where k.pos_product_id = t.product_id and k.is_active)
        and coalesce(nullif(t.raw_json->'Children','null'::jsonb),
          nullif(t.raw_json->'Detail'->'Children','null'::jsonb), '[]') = '[]'::jsonb
        and case when t.policy = 'complete_drink' then coalesce(m.parent_count = 1 and m.ignored_parents = 1, false)
          else coalesce(m.nonrecipe_parents = 0, true) end as policy_allowed,
      pos_option_preparation.relationship_state(rel, t.option, t.option_ids) as relationship,
      pos_option_preparation.relationship_state(man, t.option, t.option_ids) as manual_relationship,
      pos_option_preparation.relationship_state(edited, t.option, t.option_ids) as edited_relationship
    from targets t
    left join recipes r on r.product_id = t.product_id and r.option_id = t.option_id
    left join recipes base on base.product_id = t.product_id and base.option_id = ''
    left join stock s on s.version_id = r.version_id
    left join stock bs on bs.version_id = base.version_id
    left join parent_maps m on m.product_id = t.product_id
    left join option_maps om on om.product_id = t.product_id and om.pos_option_id = t.option_id
    left join pos_option_preparation.relations rel on rel.provider = 'cukcuk' and rel.receipt_source = 'cukcuk'
      and rel.option_origin = 'pos-original'
      and rel.pos_id = t.pos_item_id and rel.canonical_id = t.option_id
    left join pos_option_preparation.relations man on man.provider = 'cukcuk' and man.receipt_source = 'manual'
      and man.option_origin = 'app-manual'
      and man.pos_id = t.pos_item_id and man.canonical_id = t.option_id
    left join pos_option_preparation.relations edited on edited.provider = 'cukcuk' and edited.receipt_source = 'cukcuk'
      and edited.option_origin = 'app-manual'
      and edited.pos_id = t.pos_item_id and edited.canonical_id = t.option_id
  ), contexts as (
    select f.*, jsonb_build_object('productId', product_id, 'posId', pos_item_id, 'productCode', item_code,
      'optionId', option_id, 'catalog', option, 'policy', policy,
      'recipeId', recipe_id, 'recipeVersionId', version_id, 'recipeVersion', version,
      'baseRecipeVersion', base_version, 'baseRecipe', base_recipe,
      'mappingBasis', mapping_basis, 'materials', materials) as context,
      policy_allowed and not policy_hold and kind = 'recipe' and stock_usable
        and (policy <> 'increment_only' or base_recipe is not null) as can_measure
    from facts f
  ), checked as (
    select c.*, coalesce(c.can_measure and c.verified_at is not null and m.context = c.context, false) as measured
      from contexts c left join pos_option_preparation.measurements m on m.version_id = c.version_id
  ), scoped as (
    select c.product_id, c.option_id, jsonb_object_agg(s.scope, jsonb_build_object(
      'relationship', s.relationship, 'canMeasure', coalesce(c.can_measure, false) and (s.relationship->>'valid')::boolean,
      'verified', c.measured and (s.relationship->>'valid')::boolean,
      'planVersion', a.plan_version,
      'current', coalesce(c.measured and p.context = c.context and a.plan_version = p.version
        and (s.relationship->>'valid')::boolean and a.relationship = s.relationship, false)
    )) as states, bool_or(c.measured and (s.relationship->>'valid')::boolean) as verified
    from checked c cross join lateral (values
      ('pos', c.relationship), ('manual', c.manual_relationship), ('edited', c.edited_relationship)
    ) s(scope, relationship)
    left join pos_option_preparation.plans p on p.product_id = c.product_id and p.option_id = c.option_id
    left join pos_option_preparation.plan_scopes a on a.product_id = c.product_id and a.option_id = c.option_id and a.scope = s.scope
    group by c.product_id, c.option_id
  )
  select jsonb_build_object('context', c.context, 'catalogIds', c.option_ids, 'optionActive', c.option is not null,
    'observedRawId', c.raw_candidate, 'policyHold', c.policy_hold, 'policyAllowed', c.policy_allowed,
    'verified', sc.verified, 'measured', c.measured, 'recipeSaved', c.version_id is not null, 'sources', sc.states,
    'plan', case when p.version is not null then jsonb_build_object('version', p.version,
      'itemIds', p.item_ids, 'recipeVersion', p.context->'recipeVersion',
      'materials', (select coalesce(jsonb_agg(m), '[]') from jsonb_array_elements(p.context->'materials') m
        where p.item_ids @> jsonb_build_array(m->'itemId'))) end)
  from checked c join scoped sc using (product_id, option_id)
  left join pos_option_preparation.plans p on p.product_id = c.product_id and p.option_id = c.option_id
$$;

create function pos_option_preparation.snapshot(p_product bigint, p_option text)
returns jsonb language sql stable set search_path = pg_catalog
as $$ select state from pos_option_preparation.snapshots(p_product, p_option) $$;

-- Legacy API and direct calls may read existing verified results. Marking an
-- option version verified (including immediate zero-cost verification) needs
-- an attestation inserted by the guarded operation in this transaction.
create function pos_option_preparation.guard_verification() returns trigger
language plpgsql security definer set search_path = pg_catalog
as $$
begin
  if new.verified_at is null then return new; end if;
  if tg_op = 'UPDATE' and old.verified_at is not null then return new; end if;
  if exists (select from public.pos_cost_recipes r left join public.pos_products p on p.id = r.pos_product_id
    join pos_option_preparation.observations() o on o.product_id = r.pos_product_id or o.pos_id = p.pos_item_id
    where r.id = new.recipe_id and r.target_type = 'option')
    and not exists (select from pos_option_preparation.measurements m
      where m.version_id = new.id and m.actor_id = new.verified_by)
  then raise exception 'POS_OPTION_MEASUREMENT_REQUIRED' using errcode = 'P0001'; end if;
  return new;
end
$$;

create trigger pos_option_measurement_required
  before insert or update of verified_at on public.pos_cost_recipe_versions
  for each row execute function pos_option_preparation.guard_verification();

create function public.pos_option_preparation_v1(p_actor bigint, p_request uuid, p_action text, p_change jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog
set lock_timeout = '1500ms'
as $$
declare
  v_product bigint := (p_change->>'productId')::bigint;
  v_option text := p_change->>'optionId';
  v_source text := p_change->>'receiptSource';
  v_origin text := p_change->>'optionOrigin';
  v_scope text := case
    when (v_source, v_origin) = ('cukcuk', 'pos-original') then 'pos'
    when (v_source, v_origin) = ('manual', 'app-manual') then 'manual'
    when (v_source, v_origin) = ('cukcuk', 'app-manual') then 'edited'
  end;
  v_raw text := p_change->>'rawId';
  v_reason text := btrim(p_change->>'evidence');
  v_role text;
  v_before jsonb;
  v_context jsonb;
  v_after jsonb;
  v_stored pos_option_preparation.requests%rowtype;
  v_relation pos_option_preparation.relations%rowtype;
  v_plan pos_option_preparation.plans%rowtype;
  v_plan_version integer;
  v_scope_state jsonb;
  v_version bigint;
  v_recipe bigint;
  v_items jsonb;
  v_lines jsonb;
  v_until timestamptz;
  v_result jsonb;
  v_changed boolean := false;
begin
  if p_action is null or p_action not in ('review', 'approve', 'revoke', 'verify', 'prepare')
    or v_product is null or v_product <= 0 or coalesce(length(v_option), 0) not between 1 and 100
    or jsonb_typeof(p_change) is distinct from 'object'
    or (p_action <> 'review' and (p_request is null or v_scope is null or p_change->'confirmed' is distinct from 'true'::jsonb))
  then raise exception 'POS_OPTION_INVALID' using errcode = '22023'; end if;

  select u.role into v_role from public.users u where u.id = p_actor and u.is_active for share nowait;
  if v_role is null or v_role not in ('owner', 'master', 'manager', 'leader')
    or (p_action in ('approve', 'revoke') and v_role <> 'owner')
    or (p_action = 'verify' and v_role not in ('owner', 'master'))
  then raise exception 'POS_OPTION_FORBIDDEN' using errcode = '42501'; end if;

  if p_action = 'review' then
    v_before := pos_option_preparation.snapshot(v_product, v_option);
    if v_before is null then raise exception 'POS_OPTION_REVIEW' using errcode = 'P0001'; end if;
    return jsonb_build_object('state', v_before);
  end if;

  if not pg_try_advisory_xact_lock(hashtextextended('pos_option_request:' || p_request, 0))
    then raise exception 'POS_OPTION_CONFLICT' using errcode = '55P03'; end if;
  select * into v_stored from pos_option_preparation.requests where id = p_request;
  if found then
    if (v_stored.actor_id, v_stored.action, v_stored.input) is distinct from (p_actor, p_action, p_change)
    then raise exception 'POS_OPTION_REQUEST_REUSED' using errcode = '23505'; end if;
    v_after := pos_option_preparation.snapshot(v_product, v_option);
    if v_after is distinct from v_stored.result->'state' then
      return v_stored.result || jsonb_build_object('latest', v_after);
    end if;
    return v_stored.result;
  end if;

  if not pg_try_advisory_xact_lock(hashtextextended('pos_cost_recipe:' || v_product || ':', 0))
    or not pg_try_advisory_xact_lock(hashtextextended('pos_cost_recipe:' || v_product || ':' || v_option, 0))
  then raise exception 'POS_OPTION_CONFLICT' using errcode = '55P03'; end if;
  -- A product FOR UPDATE conflicts with the FK key share needed by a new
  -- mapping. A mapping FOR UPDATE does the same for ingredient rows.
  if (select count(*) from (values
      ('public.pos_item_mappings'::regclass, 'public.pos_products'::regclass, 'pos_product_id'),
      ('public.pos_item_mapping_recipes'::regclass, 'public.pos_item_mappings'::regclass, 'mapping_id'),
      ('public.inventory_keg_tracking_mappings'::regclass, 'public.pos_products'::regclass, 'pos_product_id')
    ) as required(child, parent, fk_column) where exists (
      select from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and c.conkey = array[a.attnum]
      where c.contype = 'f' and c.conrelid = child and c.confrelid = parent
        and a.attname = fk_column and not c.condeferrable
    )) <> 3 then raise exception 'POS_OPTION_UNAVAILABLE' using errcode = '55000'; end if;
  perform from public.pos_products p where p.id = v_product for update nowait;
  perform from public.pos_item_mappings m where m.pos_product_id = v_product order by m.id for update nowait;
  perform from public.pos_item_mapping_recipes l join public.pos_item_mappings m on m.id = l.mapping_id
    where m.pos_product_id = v_product order by l.id for share of l nowait;
  perform from public.inventory_keg_tracking_mappings k where k.pos_product_id = v_product order by k.id for share nowait;
  select v.id, r.id into v_version, v_recipe from public.pos_cost_recipes r
    join public.pos_cost_recipe_versions v on v.recipe_id = r.id and v.version = r.current_version
    where r.pos_product_id = v_product and r.pos_option_id = v_option;
  perform from public.inventory i where exists (
    select from public.pos_cost_recipes r
    join public.pos_cost_recipe_versions v on v.recipe_id = r.id and v.version = r.current_version
    join public.pos_cost_recipe_lines l on l.version_id = v.id
    where r.pos_product_id = v_product and r.pos_option_id in ('', v_option) and l.inventory_item_id = i.id
  ) order by i.id for share of i nowait;

  v_before := pos_option_preparation.snapshot(v_product, v_option);
  if v_before is null then raise exception 'POS_OPTION_REVIEW' using errcode = 'P0001'; end if;
  v_scope_state := v_before->'sources'->v_scope;
  if (v_before->'context', v_before->'catalogIds', v_scope_state)
    is distinct from (p_change#>'{expected,context}', p_change#>'{expected,catalogIds}', p_change->'expected'->'sources'->v_scope)
    or (p_action = 'prepare' and v_before->'plan' is distinct from p_change#>'{expected,plan}')
    then raise exception 'POS_OPTION_CONFLICT' using errcode = '40001'; end if;
  v_context := v_before->'context';

  if p_action in ('approve', 'revoke') then
    if coalesce(length(v_reason), 0) not between 12 and 1000
    then raise exception 'POS_OPTION_INVALID' using errcode = '22023'; end if;
    select * into v_relation from pos_option_preparation.relations where provider = 'cukcuk'
      and receipt_source = v_source and option_origin = v_origin
      and pos_id = v_context->>'posId' and canonical_id = v_option for update nowait;
    if v_relation.version is distinct from (p_change->>'expectedRelationVersion')::integer
      then raise exception 'POS_OPTION_CONFLICT' using errcode = '40001'; end if;
    if p_action = 'revoke' then
      update pos_option_preparation.relations set active = false, version = version + 1
        where provider = 'cukcuk' and receipt_source = v_source and option_origin = v_origin and pos_id = v_context->>'posId'
          and canonical_id = v_option and active;
      v_changed := found;
    else
      v_until := (p_change->>'validUntil')::timestamptz;
      if coalesce(v_until > now() and v_until <= now() + interval '1 year', false) is false
        or (v_before->>'optionActive')::boolean is not true or v_before->>'observedRawId' is null
        or p_change->>'basis' is null or p_change->>'basis' not in ('provider','approved_alias')
        or v_raw is distinct from (case v_origin when 'app-manual' then v_option else v_before->>'observedRawId' end)
        or (v_origin = 'app-manual' and p_change->>'basis' <> 'approved_alias')
        or (v_raw <> v_option and v_before->'catalogIds' ? v_raw)
      then raise exception 'POS_OPTION_REVIEW' using errcode = 'P0001'; end if;

      if (v_relation.raw_id, v_relation.basis, v_relation.evidence, v_relation.catalog, v_relation.valid_until, v_relation.active)
        is distinct from (v_raw, p_change->>'basis', v_reason, v_context->'catalog', v_until, true)
      then
        insert into pos_option_preparation.relations(provider, receipt_source, option_origin, pos_id, raw_id, canonical_id,
          basis, evidence, catalog, version, approved_by, valid_from, valid_until, active)
        values ('cukcuk', v_source, v_origin, v_context->>'posId', v_raw, v_option, p_change->>'basis', v_reason,
          v_context->'catalog', 1, p_actor, now(), v_until, true)
        on conflict (provider, receipt_source, option_origin, pos_id, canonical_id) do update
          set raw_id = excluded.raw_id, basis = excluded.basis, evidence = excluded.evidence,
            catalog = excluded.catalog, approved_by = excluded.approved_by, valid_from = excluded.valid_from,
            valid_until = excluded.valid_until, active = true, version = relations.version + 1;
        v_changed := true;
      end if;
    end if;
  else
    if (v_scope_state->>'canMeasure')::boolean is not true
      then raise exception 'POS_OPTION_REVIEW' using errcode = 'P0001'; end if;
    if p_action = 'verify' then
      if coalesce(length(v_reason), 0) not between 12 and 1000
        or p_change->>'policy' is distinct from v_context->>'policy'
        or p_change->'measuredItems' is distinct from v_context->'materials'
      then raise exception 'POS_OPTION_MEASUREMENT_REQUIRED' using errcode = 'P0001'; end if;

      select jsonb_agg(jsonb_build_object('inventoryItemId', item_id, 'unitPrice', price,
        'managedQuantity', managed) order by item_id) into v_lines
        from pos_option_preparation.materials(array[v_version]);
      if p_change->'prices' is distinct from (select jsonb_agg(jsonb_build_array(item_id, price) order by item_id)
        from pos_option_preparation.materials(array[v_version]))
      then raise exception 'COST_CHANGED' using errcode = '40001'; end if;
      insert into pos_option_preparation.measurements(version_id, actor_id, context, evidence)
      values (v_version, p_actor, v_context, v_reason)
      on conflict (version_id) do update set actor_id = excluded.actor_id, context = excluded.context,
        evidence = excluded.evidence
        where (measurements.context, measurements.evidence) is distinct from (excluded.context, excluded.evidence);
      v_changed := found;
      v_result := public.pos_verify_cost_recipe_v1(v_recipe, (v_context->>'recipeVersion')::integer, v_lines, p_actor);
      if coalesce(v_result->>'status','') not in ('verified', 'already_verified')
        then raise exception 'COST_CHANGED' using errcode = '40001'; end if;
    else
      if (v_scope_state->>'verified')::boolean is not true
        then raise exception 'POS_OPTION_MEASUREMENT_REQUIRED' using errcode = 'P0001'; end if;

      if jsonb_typeof(p_change->'itemIds') is distinct from 'array'
        then raise exception 'POS_OPTION_INVALID' using errcode = '22023'; end if;
      select jsonb_agg(m->'itemId' order by (m->>'itemId')::bigint) into v_items
        from jsonb_array_elements(v_context->'materials') m
        where (p_change->'itemIds') @> jsonb_build_array(m->'itemId');
      if v_items is null or jsonb_array_length(v_items) <> jsonb_array_length(p_change->'itemIds')
        then raise exception 'POS_OPTION_INVALID' using errcode = '22023'; end if;

      select * into v_plan from pos_option_preparation.plans where product_id = v_product and option_id = v_option for update nowait;
      v_plan_version := v_plan.version;
      if (v_plan.context, v_plan.item_ids) is distinct from (v_context, v_items) then
        insert into pos_option_preparation.plans(product_id, option_id, version, recipe_version_id, context, item_ids, actor_id)
        values (v_product, v_option, 1, v_version, v_context, v_items, p_actor)
        on conflict (product_id, option_id) do update
          set version = plans.version + 1, recipe_version_id = excluded.recipe_version_id,
            context = excluded.context, item_ids = excluded.item_ids, actor_id = excluded.actor_id
        returning version into v_plan_version;
        v_changed := true;
      end if;
      insert into pos_option_preparation.plan_scopes(product_id, option_id, scope, plan_version, relationship)
      values (v_product, v_option, v_scope, v_plan_version, v_scope_state->'relationship')
      on conflict (product_id, option_id, scope) do update
        set plan_version = excluded.plan_version, relationship = excluded.relationship
        where (plan_scopes.plan_version, plan_scopes.relationship)
          is distinct from (excluded.plan_version, excluded.relationship);
      v_changed := v_changed or found;
    end if;
  end if;

  v_after := pos_option_preparation.snapshot(v_product, v_option);
  v_result := coalesce(v_result, '{}'::jsonb) || jsonb_build_object('state', v_after, 'changed', v_changed);
  insert into pos_option_preparation.requests(id, actor_id, action, input, previous, result)
    values (p_request, p_actor, p_action, p_change, v_before, v_result);
  return v_result;
end
$$;
revoke all on function public.pos_option_preparation_v1(bigint, uuid, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.pos_option_preparation_v1(bigint, uuid, text, jsonb) to service_role;

create function public.pos_option_preparation_ready_v1() returns boolean
language sql stable set search_path = pg_catalog as $$ select true $$;
revoke all on function public.pos_option_preparation_ready_v1() from public, anon, authenticated, service_role;
grant execute on function public.pos_option_preparation_ready_v1() to service_role;

-- Extend the existing core RPC. Keep recipe and price projections unchanged.
create or replace function public.pos_menu_cost_core_v1() returns jsonb
language sql stable security definer set search_path = pg_catalog
as $$
  with prices as (
    select distinct on (item_id) item_id, new_price, business_date
    from public.inventory_price_logs order by item_id, changed_at desc, id desc
  )
  select jsonb_build_object(
    'priceDates', coalesce((select jsonb_agg(jsonb_build_array(i.id, p.business_date)) from prices p
      join public.inventory i on i.id = p.item_id and i.purchase_price = p.new_price), '[]'),
    'recipes', coalesce((select jsonb_agg(public.pos_cost_recipe_version_json_v1(v.id) order by r.id)
      from public.pos_cost_recipes r join public.pos_cost_recipe_versions v
        on v.recipe_id = r.id and v.version = r.current_version), '[]'),
    'optionPreparations', coalesce((select jsonb_agg(state) from pos_option_preparation.snapshots(null, null)), '[]')
  )
$$;

commit;
