-- 03C-2: existence, not totals. At most 500 IDs, below the existing Data API
-- row cap. Uses the existing sale_deduction partial index; no source writes.
begin;
create function public.inventory_recent_sale_deduction_item_ids_v1(
  p_item_ids bigint[], p_from_business_date date, p_through_business_date date
) returns table(item_id bigint)
language plpgsql stable security invoker
set search_path = pg_catalog, public
as $function$
begin
  if p_item_ids is null or cardinality(p_item_ids) > 500
    or coalesce(array_ndims(p_item_ids),1) <> 1
    or exists (select 1 from unnest(p_item_ids) v(id) where v.id is null or v.id <= 0 or v.id > 9007199254740991)
    or p_from_business_date is null or p_through_business_date is null
    or not isfinite(p_from_business_date) or not isfinite(p_through_business_date)
    or p_from_business_date > p_through_business_date
    or p_through_business_date - p_from_business_date > 60 then
    raise exception using errcode = '22023', message = 'Invalid recent sale deduction query';
  end if;
  return query
    select distinct requested.id
    from unnest(p_item_ids) requested(id)
    where exists (
      select 1 from public.inventory_logs l
      where l.item_id = requested.id and l.reason = 'sale_deduction'
        and l.source = 'pos_sales'
        and l.business_date between p_from_business_date and p_through_business_date
    ) order by requested.id;
end;
$function$;
revoke all on function public.inventory_recent_sale_deduction_item_ids_v1(bigint[],date,date) from public, anon, authenticated;
grant execute on function public.inventory_recent_sale_deduction_item_ids_v1(bigint[],date,date) to service_role;
commit;
