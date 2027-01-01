-- A source set cannot acquire a separate cost recipe even before its combo
-- mapping is registered. Apply the rule to both existing cost-write RPCs.
begin;

create function public.pos_guard_cost_set_parent_v1() returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $$
declare
  v_children jsonb;
begin
  if new.target_type <> 'product' then
    return new;
  end if;

  select coalesce(nullif(p.raw_json->'Children', 'null'::jsonb), p.raw_json->'Detail'->'Children')
    into v_children from public.pos_products p
    where p.id = new.pos_product_id and p.source = 'cukcuk'
    for share nowait;
  if jsonb_typeof(v_children) = 'array' then
    if jsonb_array_length(v_children) > 0 then
      raise exception 'COST_RECIPE_SET' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.pos_guard_cost_set_parent_v1() from public, anon, authenticated, service_role;
create trigger pos_guard_cost_set_parent_v1
  before insert or update of current_version, pos_product_id, target_type on public.pos_cost_recipes
  for each row execute function public.pos_guard_cost_set_parent_v1();

commit;
