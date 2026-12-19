-- Recovery for 20261219093858_legacy_retire_reserve_write_rpcs_v1.sql. Definitions captured read-only on 2026-12-19.
-- Execute only with separate Owner approval. Preserve the exact current catalog definitions.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';
set local search_path = pg_catalog, public;

do $preflight$
begin
  if exists (select 1 from pg_proc where pronamespace = 'public'::regnamespace
    and proname in ('ledger_confirm_reserve_schedule_v1', 'ledger_create_reserve_entry_v1', 'ledger_create_reserve_plan_v1', 'ledger_update_reserve_plan_v1')) then
    raise exception 'LC02E_RESTORE_ALREADY_PRESENT';
  end if;
end
$preflight$;

CREATE FUNCTION public.ledger_create_reserve_entry_v1(p_reserve_plan_id bigint, p_entry_type text, p_amount numeric, p_occurred_at timestamp with time zone, p_memo text, p_actor_user_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
declare
  v_role text;
  v_id bigint;
  v_plan public.ledger_reserve_plans%rowtype;
  v_current numeric;
  v_delta numeric;
  v_gross_balance numeric;
  v_reserved_total numeric;
begin
  select lower(role::text) into v_role
  from public.users
  where id = p_actor_user_id and is_active = true and app_login_enabled = true;
  if coalesce(v_role, '') not in ('owner', 'master') then
    return jsonb_build_object('status', 'forbidden');
  end if;
  select * into v_plan
  from public.ledger_reserve_plans
  where id = p_reserve_plan_id and is_active = true
  for update;
  if v_plan.id is null then
    return jsonb_build_object('status', 'invalid_plan');
  end if;
  if p_entry_type not in ('allocate', 'release', 'consume', 'adjustment')
    or p_amount is null
    or p_amount = 0
    or (p_entry_type <> 'adjustment' and p_amount < 0)
    or scale(p_amount) > 3
    or p_occurred_at is null then
    return jsonb_build_object('status', 'invalid_entry');
  end if;
  v_delta := case p_entry_type
    when 'allocate' then p_amount
    when 'release' then -p_amount
    when 'consume' then -p_amount
    else p_amount
  end;
  if v_plan.fund_account_id is not null then
    perform pg_advisory_xact_lock(hashtext('ledger_reserve_fund:' || v_plan.fund_account_id::text));
  end if;
  if v_plan.fund_account_id is not null and v_delta > 0 and not exists (
    select 1
    from public.ledger_fund_accounts account
    where account.id = v_plan.fund_account_id
      and account.is_active = true
      and account.is_business_fund = true
      and account.type in ('cash', 'bank', 'personal_custody')
      and account.code <> 'card_clearing'
  ) then
    return jsonb_build_object('status', 'invalid_fund_account');
  end if;
  select coalesce(sum(case entry_type
    when 'allocate' then amount
    when 'release' then -amount
    when 'consume' then -amount
    else amount
  end), 0) into v_current
  from public.ledger_reserve_entries
  where reserve_plan_id = p_reserve_plan_id;
  if v_current + v_delta < 0 then
    return jsonb_build_object('status', 'insufficient_reserve', 'currentAmount', v_current);
  end if;
  if v_plan.fund_account_id is not null and v_delta > 0 then
    select coalesce(sum(movement.amount), 0) into v_gross_balance
    from public.ledger_movements movement
    join public.ledger_transactions ledger_transaction on ledger_transaction.id = movement.transaction_id
    where movement.fund_account_id = v_plan.fund_account_id
      and ledger_transaction.status = 'confirmed'
      and ledger_transaction.occurred_at <= now()
    and not exists (select 1 from public.ledger_fund_accounts boundary_account where boundary_account.id=movement.fund_account_id and not (boundary_account.code not in ('store_cash','baba_corporate_bank','cho_personal_custody','vuong_personal_custody') or ((((p_occurred_at at time zone 'Asia/Ho_Chi_Minh')-interval '3 hours')::date >= date '2026-08-01' and ledger_transaction.business_date >= date '2026-08-01') or (((p_occurred_at at time zone 'Asia/Ho_Chi_Minh')-interval '3 hours')::date < date '2026-08-01' and ledger_transaction.business_date < date '2026-08-01'))));
    select coalesce(sum(case entry.entry_type
      when 'allocate' then entry.amount
      when 'release' then -entry.amount
      when 'consume' then -entry.amount
      else entry.amount
    end), 0) into v_reserved_total
    from public.ledger_reserve_plans plan
    join public.ledger_reserve_entries entry on entry.reserve_plan_id = plan.id
    where plan.fund_account_id = v_plan.fund_account_id;
    if v_reserved_total + v_delta > v_gross_balance then
      return jsonb_build_object(
        'status', 'insufficient_fund_balance',
        'grossBalance', v_gross_balance,
        'reservedBalance', v_reserved_total,
        'availableBalance', v_gross_balance - v_reserved_total
      );
    end if;
  end if;
  insert into public.ledger_reserve_entries(
    reserve_plan_id, entry_type, amount, occurred_at, memo, created_by
  ) values (
    p_reserve_plan_id, p_entry_type, p_amount, p_occurred_at,
    nullif(btrim(p_memo), ''), p_actor_user_id
  ) returning id into v_id;
  insert into public.ledger_audit_logs(
    actor_user_id, action, entity_type, entity_id,
    before_snapshot, after_snapshot, reason
  ) values (
    p_actor_user_id, 'reserve_entry_created', 'reserve_entry', v_id,
    jsonb_build_object('reserveAmount', v_current),
    jsonb_build_object(
      'reservePlanId', p_reserve_plan_id,
      'entryType', p_entry_type,
      'amount', p_amount,
      'reserveAmount', v_current + v_delta
    ),
    nullif(btrim(p_memo), '')
  );
  return jsonb_build_object(
    'status', 'created',
    'reserveEntryId', v_id,
    'currentAmount', v_current + v_delta
  );
end
$function$;
alter function public.ledger_create_reserve_entry_v1(bigint, text, numeric, timestamp with time zone, text, bigint) owner to postgres;
revoke all on function public.ledger_create_reserve_entry_v1(bigint, text, numeric, timestamp with time zone, text, bigint) from public, anon, authenticated;
grant execute on function public.ledger_create_reserve_entry_v1(bigint, text, numeric, timestamp with time zone, text, bigint) to service_role;
CREATE FUNCTION public.ledger_confirm_reserve_schedule_v1(p_schedule_id bigint, p_actor_user_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS E'\r
declare\r
  v_role text;\r
  v_occ public.ledger_reserve_scheduled_allocations%rowtype;\r
  v_plan public.ledger_reserve_plans%rowtype;\r
  v_now_month date;\r
  v_current numeric;\r
  v_manual numeric;\r
  v_monthly numeric;\r
  v_target_room numeric;\r
  v_monthly_room numeric;\r
  v_amount numeric;\r
  v_entry jsonb;\r
begin\r
  select lower(role::text) into v_role\r
  from public.users\r
  where id = p_actor_user_id and is_active = true and app_login_enabled = true;\r
  if coalesce(v_role, '''') not in (''owner'', ''master'') then\r
    return jsonb_build_object(''status'', ''forbidden'');\r
  end if;\r
\r
  select * into v_occ\r
  from public.ledger_reserve_scheduled_allocations\r
  where id = p_schedule_id\r
  for update;\r
  if v_occ.id is null then\r
    return jsonb_build_object(''status'', ''not_found'');\r
  end if;\r
  if v_occ.status <> ''pending'' then\r
    return jsonb_build_object(''status'', ''not_pending'', ''currentStatus'', v_occ.status);\r
  end if;\r
\r
  select * into v_plan\r
  from public.ledger_reserve_plans\r
  where id = v_occ.reserve_plan_id\r
  for update;\r
  if v_plan.id is null or v_plan.is_active = false then\r
    return jsonb_build_object(''status'', ''invalid_plan'');\r
  end if;\r
\r
  -- The allocate entry is always booked now, in the current open ledger month.\r
  v_now_month := date_trunc(''month'',\r
    ((now() at time zone ''Asia/Ho_Chi_Minh'') - interval ''3 hours'')::date)::date;\r
  if public.ledger_month_is_closed_v1(v_now_month) then\r
    return jsonb_build_object(''status'', ''current_month_closed'');\r
  end if;\r
\r
  select coalesce(sum(case entry_type\r
    when ''allocate'' then amount when ''release'' then -amount\r
    when ''consume'' then -amount else amount end), 0)\r
  into v_current\r
  from public.ledger_reserve_entries\r
  where reserve_plan_id = v_plan.id;\r
\r
  v_target_room := v_plan.target_amount - v_current;\r
  if v_target_room <= 0 then\r
    update public.ledger_reserve_scheduled_allocations\r
    set status = ''skipped'', resolved_by = p_actor_user_id, resolved_at = now(),\r
        skip_reason = ''목표 금액 달성'', updated_at = now()\r
    where id = p_schedule_id;\r
    insert into public.ledger_audit_logs(\r
      actor_user_id, action, entity_type, entity_id, before_snapshot, after_snapshot, reason\r
    ) values (\r
      p_actor_user_id, ''reserve_schedule_skipped'', ''reserve_scheduled_allocation'', p_schedule_id,\r
      to_jsonb(v_occ), jsonb_build_object(''status'', ''skipped'', ''autoReason'', ''target_reached''),\r
      ''목표 금액 달성''\r
    );\r
    return jsonb_build_object(''status'', ''target_reached'');\r
  end if;\r
\r
  v_monthly := coalesce(v_plan.recurring_monthly_amount,\r
    (v_occ.rule_snapshot->>''monthlyAmount'')::numeric);\r
  select coalesce(sum(entry.amount), 0) into v_manual\r
  from public.ledger_reserve_entries entry\r
  where entry.reserve_plan_id = v_plan.id\r
    and entry.entry_type = ''allocate''\r
    and date_trunc(''month'',\r
      ((entry.occurred_at at time zone ''Asia/Ho_Chi_Minh'') - interval ''3 hours'')::date)::date\r
      = v_occ.scheduled_month\r
    and not exists (\r
      select 1 from public.ledger_reserve_scheduled_allocations sched\r
      where sched.reserve_entry_id = entry.id\r
    );\r
  v_monthly_room := coalesce(v_monthly, v_occ.planned_amount) - v_manual;\r
\r
  v_amount := least(v_occ.planned_amount, v_target_room, greatest(v_monthly_room, 0));\r
  if v_amount is null or v_amount <= 0 then\r
    update public.ledger_reserve_scheduled_allocations\r
    set status = ''skipped'', resolved_by = p_actor_user_id, resolved_at = now(),\r
        skip_reason = ''이번 달 수동 적립으로 충족'', updated_at = now()\r
    where id = p_schedule_id;\r
    insert into public.ledger_audit_logs(\r
      actor_user_id, action, entity_type, entity_id, before_snapshot, after_snapshot, reason\r
    ) values (\r
      p_actor_user_id, ''reserve_schedule_skipped'', ''reserve_scheduled_allocation'', p_schedule_id,\r
      to_jsonb(v_occ),\r
      jsonb_build_object(''status'', ''skipped'', ''autoReason'', ''already_fulfilled'', ''manualThisMonth'', v_manual),\r
      ''이번 달 수동 적립으로 충족''\r
    );\r
    return jsonb_build_object(''status'', ''already_fulfilled'', ''manualThisMonth'', v_manual);\r
  end if;\r
  v_amount := round(v_amount, 3);\r
\r
  v_entry := public.ledger_create_reserve_entry_v1(\r
    v_plan.id, ''allocate'', v_amount, now(),\r
    ''정기 준비금 적립 '' || to_char(v_occ.scheduled_month, ''YYYY-MM''),\r
    p_actor_user_id\r
  );\r
  if coalesce(v_entry->>''status'', '''') <> ''created'' then\r
    return v_entry;\r
  end if;\r
\r
  update public.ledger_reserve_scheduled_allocations\r
  set status = ''confirmed'',\r
      reserve_entry_id = (v_entry->>''reserveEntryId'')::bigint,\r
      resolved_by = p_actor_user_id,\r
      resolved_at = now(),\r
      updated_at = now()\r
  where id = p_schedule_id;\r
\r
  insert into public.ledger_audit_logs(\r
    actor_user_id, action, entity_type, entity_id, before_snapshot, after_snapshot, reason\r
  ) values (\r
    p_actor_user_id, ''reserve_schedule_confirmed'', ''reserve_scheduled_allocation'', p_schedule_id,\r
    to_jsonb(v_occ),\r
    jsonb_build_object(''reservePlanId'', v_plan.id, ''scheduledMonth'', v_occ.scheduled_month,\r
      ''plannedAmount'', v_occ.planned_amount, ''confirmedAmount'', v_amount,\r
      ''reserveEntryId'', (v_entry->>''reserveEntryId'')::bigint),\r
    null\r
  );\r
\r
  return jsonb_build_object(''status'', ''confirmed'',\r
    ''reserveEntryId'', (v_entry->>''reserveEntryId'')::bigint, ''amount'', v_amount);\r
end\r
';
alter function public.ledger_confirm_reserve_schedule_v1(bigint, bigint) owner to postgres;
revoke all on function public.ledger_confirm_reserve_schedule_v1(bigint, bigint) from public, anon, authenticated;
grant execute on function public.ledger_confirm_reserve_schedule_v1(bigint, bigint) to service_role;
CREATE FUNCTION public.ledger_create_reserve_plan_v1(p_name text, p_target_amount numeric, p_target_date date, p_linked_plan_id bigint, p_memo text, p_actor_user_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$declare v_role text;v_id bigint;begin select lower(role::text)into v_role from public.users where id=p_actor_user_id and is_active=true and app_login_enabled=true;if coalesce(v_role,'')not in('owner','master')then return jsonb_build_object('status','forbidden');end if;if nullif(btrim(p_name),'')is null or p_target_amount<=0 or scale(p_target_amount)>3 then return jsonb_build_object('status','invalid_input');end if;insert into public.ledger_reserve_plans(name,target_amount,target_date,linked_recurring_plan_id,memo,created_by)values(btrim(p_name),p_target_amount,p_target_date,p_linked_plan_id,nullif(btrim(p_memo),''),p_actor_user_id)returning id into v_id;insert into public.ledger_audit_logs(actor_user_id,action,entity_type,entity_id,after_snapshot,reason)values(p_actor_user_id,'reserve_plan_created','reserve_plan',v_id,(select to_jsonb(r)from public.ledger_reserve_plans r where id=v_id),nullif(btrim(p_memo),''));return jsonb_build_object('status','created','reservePlanId',v_id);end$function$;
alter function public.ledger_create_reserve_plan_v1(text, numeric, date, bigint, text, bigint) owner to postgres;
revoke all on function public.ledger_create_reserve_plan_v1(text, numeric, date, bigint, text, bigint) from public, anon, authenticated;
grant execute on function public.ledger_create_reserve_plan_v1(text, numeric, date, bigint, text, bigint) to service_role;
CREATE FUNCTION public.ledger_update_reserve_plan_v1(p_reserve_plan_id bigint, p_target_amount numeric, p_target_date date, p_memo text, p_actor_user_id bigint)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$declare v_role text;v_before public.ledger_reserve_plans%rowtype;begin select lower(role::text)into v_role from public.users where id=p_actor_user_id and is_active=true and app_login_enabled=true;if coalesce(v_role,'')not in('owner','master')then return jsonb_build_object('status','forbidden');end if;select*into v_before from public.ledger_reserve_plans where id=p_reserve_plan_id and is_active=true for update;if v_before.id is null then return jsonb_build_object('status','not_found');end if;if p_target_amount<=0 or scale(p_target_amount)>3 then return jsonb_build_object('status','invalid_input');end if;update public.ledger_reserve_plans set target_amount=p_target_amount,target_date=p_target_date,memo=nullif(btrim(p_memo),''),updated_at=now()where id=p_reserve_plan_id;insert into public.ledger_audit_logs(actor_user_id,action,entity_type,entity_id,before_snapshot,after_snapshot,reason)values(p_actor_user_id,'reserve_plan_updated','reserve_plan',p_reserve_plan_id,to_jsonb(v_before),(select to_jsonb(r)from public.ledger_reserve_plans r where id=p_reserve_plan_id),nullif(btrim(p_memo),''));return jsonb_build_object('status','updated','reservePlanId',p_reserve_plan_id);end$function$;
alter function public.ledger_update_reserve_plan_v1(bigint, numeric, date, text, bigint) owner to postgres;
revoke all on function public.ledger_update_reserve_plan_v1(bigint, numeric, date, text, bigint) from public, anon, authenticated;
grant execute on function public.ledger_update_reserve_plan_v1(bigint, numeric, date, text, bigint) to service_role;

do $postflight$
declare
  target record;
begin
  for target in select * from (values
      ('public.ledger_confirm_reserve_schedule_v1(bigint, bigint)', '483d08e90bd78a9c4531eb72789ec623', 'd41d8cd98f00b204e9800998ecf8427e'),
      ('public.ledger_create_reserve_entry_v1(bigint, text, numeric, timestamp with time zone, text, bigint)', '94feff0e8f83636607221db8c925084a', 'd41d8cd98f00b204e9800998ecf8427e'),
      ('public.ledger_create_reserve_plan_v1(text, numeric, date, bigint, text, bigint)', '1ce1d142491c3e7c1f3a53bc4a6a1321', 'd41d8cd98f00b204e9800998ecf8427e'),
      ('public.ledger_update_reserve_plan_v1(bigint, numeric, date, text, bigint)', '89ed6e8518d76d37811b654e9a54cf9b', 'd41d8cd98f00b204e9800998ecf8427e')
  ) as t(signature, definition_md5, comment_md5) loop
    if not exists (
      select 1 from pg_proc p where p.oid = to_regprocedure(target.signature)
        and p.prokind = 'f' and md5(pg_get_functiondef(p.oid)) = target.definition_md5
        and md5(coalesce(obj_description(p.oid,'pg_proc'),'')) = target.comment_md5
        and p.proowner = 'postgres'::regrole
        and p.proacl @> '{postgres=X/postgres,service_role=X/postgres}'::aclitem[]
        and p.proacl <@ '{postgres=X/postgres,service_role=X/postgres}'::aclitem[]
    ) then
      raise exception 'LC02E_RESTORE_METADATA_MISMATCH: %', target.signature;
    end if;
  end loop;
end
$postflight$;

notify pgrst, 'reload schema';
commit;
