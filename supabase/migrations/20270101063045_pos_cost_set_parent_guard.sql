-- Guard actual cost recipe writes, including option targets and new verification.
-- Existing request replay, unchanged saves and verified results do not write.
begin;

create function public.pos_guard_cost_set_parent_v1() returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_product_id bigint;
  v_children jsonb;
begin
  if tg_table_name = 'pos_cost_recipe_versions' then
    select r.pos_product_id into strict v_product_id
      from public.pos_cost_recipes r where r.id = new.recipe_id;
  else
    v_product_id := new.pos_product_id;
  end if;

  select coalesce(nullif(p.raw_json->'Children', 'null'::jsonb), p.raw_json->'Detail'->'Children')
    into v_children from public.pos_products p
    where p.id = v_product_id
    for share nowait;
  if jsonb_typeof(v_children) = 'array' then
    if jsonb_array_length(v_children) > 0 then
      raise exception 'COST_RECIPE_SET' using errcode = 'P0001';
    end if;
  end if;
  if exists (
    select from public.pos_item_mappings m
      where m.pos_product_id = v_product_id and m.target_type = 'product'
        and m.mapping_type = 'combo' and m.is_active and m.archived_at is null
  ) then
    raise exception 'COST_RECIPE_SET' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke all on function public.pos_guard_cost_set_parent_v1() from public, anon, authenticated, service_role;
create trigger pos_guard_cost_set_parent_v1
  before insert or update of current_version, pos_product_id, target_type on public.pos_cost_recipes
  for each row execute function public.pos_guard_cost_set_parent_v1();

-- The verification RPC writes the price basis to its lines before marking the
-- version verified. Rejecting the version update rolls back both writes.
create trigger pos_guard_cost_set_verification_v1
  before update of verified_at on public.pos_cost_recipe_versions
  for each row when (old.verified_at is null and new.verified_at is not null)
  execute function public.pos_guard_cost_set_parent_v1();

-- The app can let a known set reach the existing write RPCs for historical
-- replays only when the database has the mutation guard.
create function public.pos_cost_set_guard_ready_v1() returns boolean
language sql stable set search_path = pg_catalog
as $$ select true $$;
revoke all on function public.pos_cost_set_guard_ready_v1() from public, anon, authenticated;
grant execute on function public.pos_cost_set_guard_ready_v1() to service_role;

commit;
