begin;

-- Recipe management uses the same latest price log and exact current recipe
-- version as the full context. Period sales remain in pos_menu_cost_context_v1.
create function public.pos_menu_cost_core_v1() returns jsonb
language sql
stable
security definer
set search_path = pg_catalog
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
        on v.recipe_id = r.id and v.version = r.current_version), '[]')
  )
$$;

revoke all on function public.pos_menu_cost_core_v1() from public, anon, authenticated, service_role;
grant execute on function public.pos_menu_cost_core_v1() to service_role;

commit;
