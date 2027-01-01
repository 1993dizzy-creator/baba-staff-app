begin;

create schema pos_menu_display;
revoke all on schema pos_menu_display from public, anon, authenticated, service_role;

create function pos_menu_display.category_part(p_category text) returns text
language sql immutable strict set search_path = pg_catalog
as $$
  select case
    when p_category in ('A','B','C','D','E','F','G','H','I','J','CB') then 'kitchen'
    when p_category in ('R','S','T','U','V','W','X') then 'bar'
    when p_category in ('K','L','M','N','O','P','Q','Y','Z','ETC','EVENT') then 'etc'
  end
$$;

-- The same code grammar as classifyMenu. This computes only a display default.
create function pos_menu_display.default_category(p_code text) returns jsonb
language sql immutable set search_path = pg_catalog
as $$
  select jsonb_build_object('part', coalesce(allowed.part, 'etc'),
    'category', case when allowed.part is null then 'none' else parsed.category end)
  from (select (regexp_match(upper(btrim(p_code,
    U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')),
    '^([A-Z]+)[0-9]+(?:-[A-Z0-9]+)*$'))[1] as category) parsed
  cross join lateral (select pos_menu_display.category_part(parsed.category) as part) allowed
$$;

-- Match the application's Unicode scalar count and edge whitespace predicate.
create function pos_menu_display.valid_identity_text(p_value text) returns boolean
language sql immutable set search_path = pg_catalog
as $$
  select coalesce(char_length(p_value) between 1 and 256
    and p_value = btrim(p_value,
      U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
    and p_value collate "C" !~ U&'[\0001-\001F\007F-\009F]', false)
$$;

create table pos_menu_display.classifications (
  product_id bigint primary key references public.pos_products(id) on delete restrict,
  source text not null check (source = 'cukcuk'),
  branch_id text not null check (pos_menu_display.valid_identity_text(branch_id)),
  pos_item_id text not null check (pos_menu_display.valid_identity_text(pos_item_id)),
  code text not null check (pos_menu_display.valid_identity_text(code)),
  part text,
  category text,
  revision integer not null check (revision > 0),
  actor_id bigint not null,
  updated_at timestamptz not null default now(),
  check ((part is null and category is null)
    or (part is not null and category is not null
      and coalesce(pos_menu_display.category_part(category) = part, false)))
);

create table pos_menu_display.requests (
  id uuid primary key,
  actor_id bigint not null,
  input jsonb not null,
  result jsonb not null,
  created_at timestamptz not null default now()
);

create table pos_menu_display.audit (
  request_id uuid not null references pos_menu_display.requests(id),
  product_id bigint not null,
  before_state jsonb not null,
  after_state jsonb not null,
  primary key (request_id, product_id)
);
revoke all on all tables in schema pos_menu_display from public, anon, authenticated, service_role;

-- Keep revisions even when the override is cleared. A changed/ambiguous POS
-- identity falls back to its code default without inheriting the old override.
create function pos_menu_display.snapshots(p_ids bigint[]) returns table (id bigint, state jsonb)
language sql stable set search_path = pg_catalog
as $$
  with products as (
    select p.id, p.source, p.branch_id, p.pos_item_id, p.item_code,
      pos_menu_display.default_category(p.item_code) as default_display,
      pos_menu_display.valid_identity_text(p.branch_id)
        and pos_menu_display.valid_identity_text(p.pos_item_id)
        and pos_menu_display.valid_identity_text(p.item_code)
        and not exists (select from public.pos_products other where other.id <> p.id
          and (other.source, other.branch_id, other.pos_item_id) = (p.source, p.branch_id, p.pos_item_id)) as editable
    from public.pos_products p
    where p.source = 'cukcuk' and p.is_active and (p_ids is null or p.id = any(p_ids))
  ), resolved as (
    select p.*, c.revision,
      case when c.part is not null then jsonb_build_object('part', c.part, 'category', c.category) end as custom,
      p.editable and (p.source, p.branch_id, p.pos_item_id, p.item_code)
        is not distinct from (c.source, c.branch_id, c.pos_item_id, c.code) as matches
    from products p left join pos_menu_display.classifications c on c.product_id = p.id
  )
  select id, jsonb_build_object('productId', id, 'source', source, 'branchId', branch_id, 'posItemId', pos_item_id,
    'code', item_code, 'revision', coalesce(revision, 0), 'editable', editable,
    'defaultDisplay', default_display,
    'display', case when matches and custom is not null then custom else default_display end,
    'status', case when not editable or (custom is not null and not matches) then 'review'
      when custom is not null then 'custom' else 'default' end)
  from resolved
$$;

create function public.pos_save_menu_display_classification_v1(
  p_actor_id bigint, p_request_id uuid, p_change jsonb
) returns jsonb language plpgsql security definer set search_path = pg_catalog
set lock_timeout = '1500ms'
as $$
declare
  v_actor bigint;
  v_requested jsonb;
  v_destination jsonb := p_change->'destination';
  v_ids bigint[];
  v_input jsonb;
  v_before jsonb;
  v_after jsonb;
  v_result jsonb;
  v_replay pos_menu_display.requests%rowtype;
  v_changed integer;
  v_restored integer;
begin
  select u.id into v_actor from public.users u where u.id = p_actor_id
    and u.is_active and u.app_login_enabled is true and u.role in ('owner', 'master') for share nowait;
  if not found then raise exception 'POS_DISPLAY_FORBIDDEN' using errcode = '42501'; end if;
  if p_request_id is null or p_change->'confirmed' is distinct from 'true'::jsonb
    or jsonb_typeof(p_change->'items') is distinct from 'array' or v_destination is null
  then raise exception 'POS_DISPLAY_INVALID' using errcode = '22023'; end if;
  if jsonb_array_length(p_change->'items') not between 1 and 500 or exists (
    select from jsonb_array_elements(p_change->'items') i
    where jsonb_typeof(i->'productId') is distinct from 'number'
      or coalesce(i->>'productId','') !~ '^[1-9][0-9]{0,15}$'
      or jsonb_typeof(i->'revision') is distinct from 'number'
      or coalesce(i->>'revision','') !~ '^(0|[1-9][0-9]{0,9})$'
      or jsonb_typeof(i->'branchId') is distinct from 'string'
      or jsonb_typeof(i->'posItemId') is distinct from 'string'
      or jsonb_typeof(i->'code') is distinct from 'string'
      or not pos_menu_display.valid_identity_text(i->>'branchId')
      or not pos_menu_display.valid_identity_text(i->>'posItemId')
      or not pos_menu_display.valid_identity_text(i->>'code')
  ) then raise exception 'POS_DISPLAY_INVALID' using errcode = '22023'; end if;
  if v_destination <> 'null'::jsonb and (
    jsonb_typeof(v_destination) <> 'object'
    or not coalesce(pos_menu_display.category_part(v_destination->>'category') = v_destination->>'part', false)
    or v_destination <> jsonb_build_object('part', v_destination->>'part', 'category', v_destination->>'category')
  ) then raise exception 'POS_DISPLAY_INVALID' using errcode = '22023'; end if;

  select array_agg(id order by id), jsonb_agg(i order by id) into v_ids, v_requested
    from jsonb_array_elements(p_change->'items') i cross join lateral (select (i->>'productId')::bigint as id) ids;
  if cardinality(v_ids) <> (select count(distinct id) from unnest(v_ids) id)
    then raise exception 'POS_DISPLAY_INVALID' using errcode = '22023'; end if;
  v_input := jsonb_build_object('items', v_requested, 'destination', v_destination);

  if not pg_try_advisory_xact_lock(hashtextextended('pos_menu_display:' || p_request_id, 0))
    then raise exception 'POS_DISPLAY_CONFLICT' using errcode = '55P03'; end if;
  select * into v_replay from pos_menu_display.requests where id = p_request_id;
  if found then
    if (v_replay.actor_id, v_replay.input) is distinct from (v_actor, v_input)
      then raise exception 'POS_DISPLAY_REQUEST_REUSED' using errcode = '23505'; end if;
    select coalesce(jsonb_agg(state order by id), '[]') into v_after from pos_menu_display.snapshots(v_ids);
    if v_after is distinct from v_replay.result->'rows'
      then return v_replay.result || jsonb_build_object('latest', v_after); end if;
    return v_replay.result;
  end if;

  -- The POS source index is not unique. A short NOWAIT SHARE lock prevents a
  -- sync from inserting a duplicate or changing identity during the check.
  lock table public.pos_products in share mode nowait;
  perform from public.pos_products where id = any(v_ids) order by id for no key update nowait;
  select jsonb_agg(state order by id) into v_before from pos_menu_display.snapshots(v_ids);
  if v_before is distinct from v_requested or exists (
    select from jsonb_array_elements(v_before) c where c->'editable' is distinct from 'true'::jsonb
  ) then raise exception 'POS_DISPLAY_CONFLICT' using errcode = '40001'; end if;

  insert into pos_menu_display.requests(id, actor_id, input, result) values (p_request_id, v_actor, v_input, '{}');
  with targets as (
    select s, case when v_destination = s->'defaultDisplay' then 'null'::jsonb else v_destination end as desired
    from jsonb_array_elements(v_before) s
  )
  insert into pos_menu_display.classifications(product_id, source, branch_id, pos_item_id, code, part, category, revision, actor_id)
    select (s->>'productId')::bigint, s->>'source', s->>'branchId', s->>'posItemId', s->>'code',
      desired->>'part', desired->>'category', 1, v_actor from targets
    where s->>'status' = 'review' or desired is distinct from
      case when s->>'status' = 'custom' then s->'display' else 'null'::jsonb end
    order by (s->>'productId')::bigint
  on conflict (product_id) do update set source = excluded.source, branch_id = excluded.branch_id,
    pos_item_id = excluded.pos_item_id, code = excluded.code, part = excluded.part, category = excluded.category,
    revision = classifications.revision + 1, actor_id = excluded.actor_id, updated_at = now();

  select jsonb_agg(state order by id) into v_after from pos_menu_display.snapshots(v_ids);
  insert into pos_menu_display.audit(request_id, product_id, before_state, after_state)
    select p_request_id, (b->>'productId')::bigint, b, a
      from jsonb_array_elements(v_before) b join jsonb_array_elements(v_after) a on a->'productId' = b->'productId'
      where b->'revision' is distinct from a->'revision';
  get diagnostics v_changed = row_count;
  select count(*) into v_restored from pos_menu_display.audit
    where request_id = p_request_id and after_state->>'status' = 'default';
  v_result := jsonb_build_object('rows', v_after, 'changed', v_changed,
    'unchanged', cardinality(v_ids) - v_changed, 'restored', v_restored);
  update pos_menu_display.requests set result = v_result where id = p_request_id;
  return v_result;
end
$$;

revoke all on function public.pos_save_menu_display_classification_v1(bigint, uuid, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.pos_save_menu_display_classification_v1(bigint, uuid, jsonb) to service_role;

-- Extend the existing core RPC. Keep price, recipe and preparation projections unchanged.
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
    'optionPreparations', coalesce((select jsonb_agg(state) from pos_option_preparation.snapshots(null, null)), '[]'),
    'displayClassifications', coalesce((select jsonb_agg(state order by id) from pos_menu_display.snapshots(null)), '[]')
  )
$$;

revoke all on all functions in schema pos_menu_display from public, anon, authenticated, service_role;

commit;
