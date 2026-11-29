-- 03C-1: bounded group summaries and full keyset history. No source writes,
-- policies, table grants, snapshots or triggers. ICU root case conversion is
-- deliberate: database/default C or Turkish collations do not match JS lower.
-- Keyword is trim().toLowerCase() in the app; strpos treats %, _ and \ literally.
begin;
create function public.inventory_log_groups_v1(
  p_keyword text default '', p_lang text default 'ko', p_part text default 'all',
  p_action text default 'all', p_limit integer default 100,
  p_before_at timestamptz default null, p_before_id bigint default null
) returns jsonb language plpgsql stable security invoker
set search_path = pg_catalog, public
as $function$
begin
  if p_lang is null or p_lang not in ('ko','vi') or p_part is null or p_action is null
    or p_action not in ('all','create','update','delete') or p_keyword is null
    or length(p_keyword) > 4096 or p_limit is null or p_limit < 1 or p_limit > 100
    or (p_before_at is null) <> (p_before_id is null) or p_before_id <= 0 then
    raise exception using errcode = '22023', message = 'Invalid inventory history query';
  end if;
  return (
    with filtered as materialized (
      select l.id, case when l.item_id is not null then 'item-' || l.item_id::text else concat(coalesce(l.part,''),'|',coalesce(l.code,''),'|',coalesce(l.item_name,''),'|',coalesce(l.item_name_vi,'')) end as group_key,
        coalesce(l.created_at, timestamptz '1970-01-01 00:00:00+00') as sort_at
      from public.inventory_logs l where (p_part = 'all' or l.part = p_part)
      and (p_action = 'all' or l.action = p_action or (p_action = 'update' and l.action = 'receipt_edit'))
      and (p_keyword = '' or
        strpos(lower((case when p_lang = 'vi'
          then coalesce(nullif(l.item_name_vi,''),nullif(l.item_name,''),'-')
          else coalesce(nullif(l.item_name,''),nullif(l.item_name_vi,''),'-') end) collate "und-x-icu"), p_keyword) > 0 or
        strpos(lower((case when p_lang = 'vi'
          then coalesce(nullif(l.category_vi,''),nullif(l.category,''),'-')
          else coalesce(nullif(l.category,''),nullif(l.category_vi,''),'-') end) collate "und-x-icu"), p_keyword) > 0 or
        strpos(lower(coalesce(l.code,'') collate "und-x-icu"), p_keyword) > 0)
    ), ranked as (
      select *, count(*) over (partition by group_key) as match_count,
        row_number() over (partition by group_key order by sort_at desc, id desc) as position
      from filtered
    ), groups as materialized (
      select id, group_key, sort_at, match_count from ranked where position = 1
    ), page as materialized (
      select * from groups where p_before_at is null or (sort_at,id) < (p_before_at,p_before_id)
      order by sort_at desc, id desc limit p_limit + 1
    ), visible as (
      select * from page order by sort_at desc, id desc limit p_limit
    ), cards as (
      select v.group_key, v.sort_at, v.id, v.match_count, to_jsonb(payload) as latest
      from visible v join public.inventory_logs l on l.id = v.id
      cross join lateral (select l.id, l.item_id, l.item_name, l.item_name_vi, l.category, l.category_vi, l.part, l.code, l.unit, l.action, l.reason, l.source, l.created_at, l.actor_name, l.change_quantity, l.business_date, l.correction_of_inventory_log_id, l.billed_amount, l.billed_amount_mode, l.prev_quantity, l.new_quantity, l.prev_purchase_price, l.new_purchase_price, l.prev_note, l.new_note, l.prev_supplier, l.new_supplier, l.prev_code, l.new_code, l.prev_unit, l.new_unit, l.prev_category, l.new_category, l.prev_category_vi, l.new_category_vi, l.prev_part, l.new_part, l.prev_low_stock_threshold, l.new_low_stock_threshold) payload
    )
    select jsonb_build_object(
      'groups', coalesce((select jsonb_agg(jsonb_build_object('groupKey',group_key,'matchCount',match_count,'latest',latest) order by sort_at desc,id desc) from cards),'[]'::jsonb),
      'totalCount', (select coalesce(sum(match_count),0) from groups),
      'groupCount', (select count(*) from groups),
      'hasMore', (select count(*) > p_limit from page),
      'nextCursor', (select jsonb_build_object('at',sort_at,'id',id) from visible order by sort_at asc,id asc limit 1)
    )
  );
end;
$function$;

create function public.inventory_log_group_history_v1(
  p_group_key text, p_keyword text default '', p_lang text default 'ko',
  p_part text default 'all', p_action text default 'all', p_limit integer default 100,
  p_before_at timestamptz default null, p_before_id bigint default null
) returns jsonb language plpgsql stable security invoker
set search_path = pg_catalog, public
as $function$
declare v_item_id bigint;
begin
  if p_lang is null or p_lang not in ('ko','vi') or p_part is null or p_action is null
    or p_action not in ('all','create','update','delete') or p_keyword is null
    or length(p_keyword) > 4096 or p_limit is null or p_limit < 1 or p_limit > 100
    or (p_before_at is null) <> (p_before_id is null) or p_before_id <= 0 then
    raise exception using errcode = '22023', message = 'Invalid inventory history query';
  end if;
  if p_group_key is null or length(p_group_key) > 32768 then
    raise exception using errcode = '22023', message = 'Invalid inventory history group';
  end if;
  if p_group_key ~ '^item--?[0-9]+$' then
    v_item_id := substring(p_group_key from 6)::bigint;
  end if;
  return (
    with page as materialized (
      select l.id, l.item_id, l.item_name, l.item_name_vi, l.category, l.category_vi, l.part, l.code, l.unit, l.action, l.reason, l.source, l.created_at, l.actor_name, l.change_quantity, l.business_date, l.correction_of_inventory_log_id, l.billed_amount, l.billed_amount_mode, l.prev_quantity, l.new_quantity, l.prev_purchase_price, l.new_purchase_price, l.prev_note, l.new_note, l.prev_supplier, l.new_supplier, l.prev_code, l.new_code, l.prev_unit, l.new_unit, l.prev_category, l.new_category, l.prev_category_vi, l.new_category_vi, l.prev_part, l.new_part, l.prev_low_stock_threshold, l.new_low_stock_threshold, coalesce(l.created_at, timestamptz '1970-01-01 00:00:00+00') as sort_at
      from public.inventory_logs l
      where ((v_item_id is not null and l.item_id = v_item_id)
        or (v_item_id is null and l.item_id is null and (case when l.item_id is not null then 'item-' || l.item_id::text else concat(coalesce(l.part,''),'|',coalesce(l.code,''),'|',coalesce(l.item_name,''),'|',coalesce(l.item_name_vi,'')) end) = p_group_key))
        and (p_part = 'all' or l.part = p_part)
      and (p_action = 'all' or l.action = p_action or (p_action = 'update' and l.action = 'receipt_edit'))
      and (p_keyword = '' or
        strpos(lower((case when p_lang = 'vi'
          then coalesce(nullif(l.item_name_vi,''),nullif(l.item_name,''),'-')
          else coalesce(nullif(l.item_name,''),nullif(l.item_name_vi,''),'-') end) collate "und-x-icu"), p_keyword) > 0 or
        strpos(lower((case when p_lang = 'vi'
          then coalesce(nullif(l.category_vi,''),nullif(l.category,''),'-')
          else coalesce(nullif(l.category,''),nullif(l.category_vi,''),'-') end) collate "und-x-icu"), p_keyword) > 0 or
        strpos(lower(coalesce(l.code,'') collate "und-x-icu"), p_keyword) > 0)
        and (p_before_at is null or (coalesce(l.created_at,timestamptz '1970-01-01 00:00:00+00'),l.id) < (p_before_at,p_before_id))
      order by coalesce(l.created_at,timestamptz '1970-01-01 00:00:00+00') desc,l.id desc limit p_limit + 1
    ), visible as (select * from page order by sort_at desc,id desc limit p_limit)
    select jsonb_build_object(
      'data', coalesce((select jsonb_agg(to_jsonb(v) - 'sort_at' order by sort_at desc,id desc) from visible v),'[]'::jsonb),
      'hasMore', (select count(*) > p_limit from page),
      'nextCursor', (select jsonb_build_object('at',sort_at,'id',id) from visible order by sort_at asc,id asc limit 1)
    )
  );
end;
$function$;

revoke all on function public.inventory_log_groups_v1(text,text,text,text,integer,timestamptz,bigint) from public, anon, authenticated;
grant execute on function public.inventory_log_groups_v1(text,text,text,text,integer,timestamptz,bigint) to service_role;
revoke all on function public.inventory_log_group_history_v1(text,text,text,text,text,integer,timestamptz,bigint) from public, anon, authenticated;
grant execute on function public.inventory_log_group_history_v1(text,text,text,text,text,integer,timestamptz,bigint) to service_role;
commit;
