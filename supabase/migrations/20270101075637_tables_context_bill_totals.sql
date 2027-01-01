-- BABA-TABLE-ACCURACY-01-FIX-01. NOT APPLIED: production apply needs separate approval.
--
-- An order still open in the POS (Status 1/3) can hold more than its paid bill. The board must see that
-- from the same facts on every request; a separate read could fail and let the table look paid again.
-- The contexts carry only final_amount (with VAT), which is not comparable with an order amount.
--
-- Adds read-only v2 contexts: exactly the v1 context plus 'billTotals', for each paid receipt the POS's own
-- item total (before VAT, like the order header) and its discounts, as received. Corrections made in the
-- app do not change these values. raw_json is part of receipt_version_v1, so the saving functions already
-- refuse a receipt whose totals changed after this read.
-- v1, the saving functions and the snapshot/receipts/keys they compare are unchanged. No table, trigger,
-- policy or existing grant is changed. The previous app keeps calling v1. The new app without these
-- functions uses v1 and keeps the earlier rule for Status 1/3.
begin;
set local lock_timeout = '5s';

-- One snapshot for the whole answer holds only while every part is STABLE, and the receipts listed here
-- must be the ones the context lists (line endings ignored).
do $$ declare name text; begin
 foreach name in array array['table_operations_private.context_v1(text,date)','table_operations_private.auto_context_v1(text,date,uuid)',
   'table_operations_private.receipts_v1(text,date)'] loop
  if to_regprocedure(name) is null then raise exception 'tables_context_bill_totals_dependency_missing';end if;
  if (select provolatile from pg_proc where oid=to_regprocedure(name))<>'s' then raise exception 'tables_context_bill_totals_not_stable';end if;
 end loop;
 if (select md5(replace(prosrc,E'\r\n',E'\n')) from pg_proc where oid=to_regprocedure('table_operations_private.receipts_v1(text,date)'))
   is distinct from '26a191148bf0ff01df8bf11bf2a126aa' then raise exception 'tables_context_bill_totals_source_mismatch';end if;
end $$;

create function table_operations_private.bill_totals_v1(p_scope text,p_day date) returns jsonb
language sql stable security definer set search_path='' as $$
 select coalesce(jsonb_object_agg(r.id::text,jsonb_build_object('itemTotal',r.raw_json->>'TotalItemAmount',
  'discounts',jsonb_build_array(r.raw_json->>'DiscountAmount',r.raw_json->>'PromotionAmount',r.raw_json->>'PromotionItemsAmount'))),'{}'::jsonb)
 from public.pos_sales_receipts r where r.source='cukcuk' and r.branch_id=split_part(p_scope,':',2)
  and r.business_date between p_day and p_day+1 and r.payment_status=3 and r.is_canceled is false
$$;
-- materialized: the context is computed once, however often its result is used.
create function public.tables_cleaning_context_v2(p_scope text,p_day date) returns jsonb
language sql stable security invoker set search_path='' as $$
 with c as materialized (select table_operations_private.context_v1(p_scope,p_day) v)
 select case when v->'enabled'='true'::jsonb then v||jsonb_build_object('billTotals',table_operations_private.bill_totals_v1(p_scope,p_day)) else v end from c $$;
create function public.tables_auto_context_v2(p_scope text,p_day date,p_activation uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
 with c as materialized (select table_operations_private.auto_context_v1(p_scope,p_day,p_activation) v)
 select case when v->'enabled'='true'::jsonb then v||jsonb_build_object('billTotals',table_operations_private.bill_totals_v1(p_scope,p_day)) else v end from c $$;

revoke all on function table_operations_private.bill_totals_v1(text,date),public.tables_cleaning_context_v2(text,date),
 public.tables_auto_context_v2(text,date,uuid) from public,anon,authenticated,service_role;
grant execute on function table_operations_private.bill_totals_v1(text,date),public.tables_cleaning_context_v2(text,date),
 public.tables_auto_context_v2(text,date,uuid) to service_role;
notify pgrst,'reload schema';
commit;
