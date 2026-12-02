-- BABA-LEGACY-CLEANUP-02D-1 restore (supporting file). Recreates the 9 legacy Business Partner RPCs
-- dropped by supabase/migrations/20261202174426_legacy_drop_partner_rpc_v1_v3.sql, exactly as production had them
-- on 2026-12-03 (PostgreSQL 17.6): same definition (md5 of pg_get_functiondef verified below), owner postgres,
-- SECURITY DEFINER, search_path pg_catalog, public, EXECUTE only for service_role (no PUBLIC/anon/authenticated),
-- and the create_v3 comment. Run ONLY with Owner approval, by the operator that applies production SQL.
-- Generated from the source migrations by .local tooling; bodies use E'' literals because production prosrc
-- has CRLF line endings. Aborts without change if any of the 9 already exists or a postflight check fails.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';
do $guard$
begin
  if to_regprocedure('public.business_partner_create_v1(text, text, text, integer, text, text, text, boolean, bigint, bigint)') is not null
     or to_regprocedure('public.business_partner_create_v2(text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint)') is not null
     or to_regprocedure('public.business_partner_create_v3(text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint)') is not null
     or to_regprocedure('public.business_partner_update_v1(bigint, text, text, text, integer, text, text, text, boolean, bigint, bigint)') is not null
     or to_regprocedure('public.business_partner_update_v2(bigint, text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint)') is not null
     or to_regprocedure('public.business_partner_update_v3(bigint, text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint)') is not null
     or to_regprocedure('public.business_partner_review_supplier_alias_v1(bigint, text, bigint, text, text, text, integer, text, text, text, bigint)') is not null
     or to_regprocedure('public.business_partner_review_supplier_alias_v2(bigint, text, bigint, text, text, text, text, text, integer, text, text, text, bigint)') is not null
     or to_regprocedure('public.business_partner_review_supplier_alias_v3(bigint, text, bigint, text, text, text, text, text, integer, bigint, text, text, text, bigint)') is not null then
    raise exception 'LC02D1_RESTORE_TARGET_ALREADY_EXISTS';
  end if;
end $guard$;

-- business_partner_create_v1(text, text, text, integer, text, text, text, boolean, bigint, bigint)  source: supabase/migrations/202608220001_create_business_partner_master.sql
create function public.business_partner_create_v1(
  p_name text,
  p_partner_type text,
  p_payment_mode text,
  p_default_payment_term_days integer,
  p_phone text,
  p_contact_name text,
  p_memo text,
  p_is_active boolean,
  p_ledger_party_id bigint,
  p_actor_user_id bigint
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as E'\r\ndeclare\r\n  v_role text;\r\n  v_id bigint;\r\nbegin\r\n  select lower(role::text) into v_role\r\n  from public.users\r\n  where id = p_actor_user_id and is_active = true and app_login_enabled = true;\r\n  if coalesce(v_role, '''') not in (''owner'', ''master'') then\r\n    return jsonb_build_object(''status'', ''forbidden'');\r\n  end if;\r\n\r\n  if p_ledger_party_id is not null and not exists (\r\n    select 1 from public.ledger_parties where id = p_ledger_party_id and is_active = true\r\n  ) then\r\n    return jsonb_build_object(''status'', ''invalid_ledger_party'');\r\n  end if;\r\n  if p_ledger_party_id is not null and exists (\r\n    select 1 from public.business_partner_ledger_parties where ledger_party_id = p_ledger_party_id\r\n  ) then\r\n    return jsonb_build_object(''status'', ''ledger_party_already_linked'');\r\n  end if;\r\n\r\n  insert into public.business_partners(\r\n    name, partner_type, payment_mode, default_payment_term_days,\r\n    phone, contact_name, memo, is_active\r\n  ) values (\r\n    btrim(p_name), btrim(p_partner_type), p_payment_mode, p_default_payment_term_days,\r\n    nullif(btrim(p_phone), ''''), nullif(btrim(p_contact_name), ''''), nullif(btrim(p_memo), ''''), p_is_active\r\n  ) returning id into v_id;\r\n\r\n  if p_ledger_party_id is not null then\r\n    insert into public.business_partner_ledger_parties(business_partner_id, ledger_party_id)\r\n    values(v_id, p_ledger_party_id);\r\n  end if;\r\n\r\n  insert into public.business_partner_audit_logs(\r\n    business_partner_id, actor_user_id, action, after_snapshot\r\n  ) values (\r\n    v_id, p_actor_user_id, ''created'',\r\n    (select to_jsonb(p) from public.business_partners p where p.id = v_id)\r\n  );\r\n  return jsonb_build_object(''status'', ''created'', ''partnerId'', v_id);\r\nexception\r\n  when unique_violation then return jsonb_build_object(''status'', ''duplicate_name'');\r\n  when check_violation or foreign_key_violation or not_null_violation then return jsonb_build_object(''status'', ''invalid_input'');\r\nend;\r\n';

-- business_partner_create_v2(text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint)  source: supabase/migrations/202608230001_add_business_partner_settlement_policy.sql
create function public.business_partner_create_v2(
  p_name text,
  p_partner_type text,
  p_payment_mode text,
  p_settlement_mode text,
  p_settlement_rule text,
  p_default_payment_term_days integer,
  p_phone text,
  p_contact_name text,
  p_memo text,
  p_is_active boolean,
  p_ledger_party_id bigint,
  p_actor_user_id bigint
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as E'\r\ndeclare\r\n  v_role text;\r\n  v_id bigint;\r\nbegin\r\n  select lower(role::text) into v_role\r\n  from public.users\r\n  where id = p_actor_user_id and is_active = true and app_login_enabled = true;\r\n  if coalesce(v_role, '''') not in (''owner'', ''master'') then\r\n    return jsonb_build_object(''status'', ''forbidden'');\r\n  end if;\r\n\r\n  if p_ledger_party_id is not null and not exists (\r\n    select 1 from public.ledger_parties where id = p_ledger_party_id and is_active = true\r\n  ) then\r\n    return jsonb_build_object(''status'', ''invalid_ledger_party'');\r\n  end if;\r\n  if p_ledger_party_id is not null and exists (\r\n    select 1 from public.business_partner_ledger_parties where ledger_party_id = p_ledger_party_id\r\n  ) then\r\n    return jsonb_build_object(''status'', ''ledger_party_already_linked'');\r\n  end if;\r\n\r\n  insert into public.business_partners(\r\n    name, partner_type, payment_mode, settlement_mode, settlement_rule,\r\n    default_payment_term_days, phone, contact_name, memo, is_active\r\n  ) values (\r\n    btrim(p_name), btrim(p_partner_type), p_payment_mode, p_settlement_mode,\r\n    p_settlement_rule, p_default_payment_term_days, nullif(btrim(p_phone), ''''),\r\n    nullif(btrim(p_contact_name), ''''), nullif(btrim(p_memo), ''''), p_is_active\r\n  ) returning id into v_id;\r\n\r\n  if p_ledger_party_id is not null then\r\n    insert into public.business_partner_ledger_parties(business_partner_id, ledger_party_id)\r\n    values(v_id, p_ledger_party_id);\r\n  end if;\r\n\r\n  insert into public.business_partner_audit_logs(\r\n    business_partner_id, actor_user_id, action, after_snapshot\r\n  ) values (\r\n    v_id, p_actor_user_id, ''created'',\r\n    (select to_jsonb(p) from public.business_partners p where p.id = v_id)\r\n  );\r\n  return jsonb_build_object(''status'', ''created'', ''partnerId'', v_id);\r\nexception\r\n  when unique_violation then return jsonb_build_object(''status'', ''duplicate_name'');\r\n  when check_violation or foreign_key_violation or not_null_violation then return jsonb_build_object(''status'', ''invalid_input'');\r\nend;\r\n';

-- business_partner_create_v3(text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint)  source: supabase/migrations/202608230003_add_business_partner_default_fund_account.sql
create function public.business_partner_create_v3(
  p_name text,
  p_partner_type text,
  p_payment_mode text,
  p_settlement_mode text,
  p_settlement_rule text,
  p_default_payment_term_days integer,
  p_default_fund_account_id bigint,
  p_phone text,
  p_contact_name text,
  p_memo text,
  p_is_active boolean,
  p_ledger_party_id bigint,
  p_actor_user_id bigint
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as E'\r\ndeclare\r\n  v_role text;\r\n  v_id bigint;\r\nbegin\r\n  select lower(role::text) into v_role\r\n  from public.users\r\n  where id = p_actor_user_id and is_active = true and app_login_enabled = true;\r\n  if coalesce(v_role, '''') not in (''owner'', ''master'') then\r\n    return jsonb_build_object(''status'', ''forbidden'');\r\n  end if;\r\n\r\n  if not public.business_partner_fund_account_is_eligible_v1(p_default_fund_account_id) then\r\n    return jsonb_build_object(''status'', ''invalid_fund_account'');\r\n  end if;\r\n\r\n  if p_ledger_party_id is not null and not exists (\r\n    select 1 from public.ledger_parties where id = p_ledger_party_id and is_active = true\r\n  ) then\r\n    return jsonb_build_object(''status'', ''invalid_ledger_party'');\r\n  end if;\r\n  if p_ledger_party_id is not null and exists (\r\n    select 1 from public.business_partner_ledger_parties where ledger_party_id = p_ledger_party_id\r\n  ) then\r\n    return jsonb_build_object(''status'', ''ledger_party_already_linked'');\r\n  end if;\r\n\r\n  insert into public.business_partners(\r\n    name, partner_type, payment_mode, settlement_mode, settlement_rule,\r\n    default_payment_term_days, default_fund_account_id, phone, contact_name, memo, is_active\r\n  ) values (\r\n    btrim(p_name), btrim(p_partner_type), p_payment_mode, p_settlement_mode,\r\n    p_settlement_rule, p_default_payment_term_days, p_default_fund_account_id, nullif(btrim(p_phone), ''''),\r\n    nullif(btrim(p_contact_name), ''''), nullif(btrim(p_memo), ''''), p_is_active\r\n  ) returning id into v_id;\r\n\r\n  if p_ledger_party_id is not null then\r\n    insert into public.business_partner_ledger_parties(business_partner_id, ledger_party_id)\r\n    values(v_id, p_ledger_party_id);\r\n  end if;\r\n\r\n  insert into public.business_partner_audit_logs(\r\n    business_partner_id, actor_user_id, action, after_snapshot\r\n  ) values (\r\n    v_id, p_actor_user_id, ''created'',\r\n    (select to_jsonb(p) from public.business_partners p where p.id = v_id)\r\n  );\r\n  return jsonb_build_object(''status'', ''created'', ''partnerId'', v_id);\r\nexception\r\n  when unique_violation then return jsonb_build_object(''status'', ''duplicate_name'');\r\n  when check_violation or foreign_key_violation or not_null_violation then return jsonb_build_object(''status'', ''invalid_input'');\r\nend;\r\n';

-- business_partner_update_v1(bigint, text, text, text, integer, text, text, text, boolean, bigint, bigint)  source: supabase/migrations/202608220001_create_business_partner_master.sql
create function public.business_partner_update_v1(
  p_partner_id bigint,
  p_name text,
  p_partner_type text,
  p_payment_mode text,
  p_default_payment_term_days integer,
  p_phone text,
  p_contact_name text,
  p_memo text,
  p_is_active boolean,
  p_ledger_party_id bigint,
  p_actor_user_id bigint
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as E'\r\ndeclare\r\n  v_role text;\r\n  v_before jsonb;\r\n  v_previous_ledger_party_id bigint;\r\nbegin\r\n  select lower(role::text) into v_role\r\n  from public.users\r\n  where id = p_actor_user_id and is_active = true and app_login_enabled = true;\r\n  if coalesce(v_role, '''') not in (''owner'', ''master'') then\r\n    return jsonb_build_object(''status'', ''forbidden'');\r\n  end if;\r\n\r\n  select to_jsonb(p) into v_before\r\n  from public.business_partners p where p.id = p_partner_id for update;\r\n  if v_before is null then return jsonb_build_object(''status'', ''not_found''); end if;\r\n\r\n  if p_ledger_party_id is not null and not exists (\r\n    select 1 from public.ledger_parties where id = p_ledger_party_id and is_active = true\r\n  ) then\r\n    return jsonb_build_object(''status'', ''invalid_ledger_party'');\r\n  end if;\r\n  if p_ledger_party_id is not null and exists (\r\n    select 1 from public.business_partner_ledger_parties\r\n    where ledger_party_id = p_ledger_party_id and business_partner_id <> p_partner_id\r\n  ) then\r\n    return jsonb_build_object(''status'', ''ledger_party_already_linked'');\r\n  end if;\r\n\r\n  select ledger_party_id into v_previous_ledger_party_id\r\n  from public.business_partner_ledger_parties where business_partner_id = p_partner_id;\r\n\r\n  update public.business_partners set\r\n    name = btrim(p_name),\r\n    partner_type = btrim(p_partner_type),\r\n    payment_mode = p_payment_mode,\r\n    default_payment_term_days = p_default_payment_term_days,\r\n    phone = nullif(btrim(p_phone), ''''),\r\n    contact_name = nullif(btrim(p_contact_name), ''''),\r\n    memo = nullif(btrim(p_memo), ''''),\r\n    is_active = p_is_active,\r\n    updated_at = now()\r\n  where id = p_partner_id;\r\n\r\n  if p_ledger_party_id is null then\r\n    delete from public.business_partner_ledger_parties where business_partner_id = p_partner_id;\r\n  else\r\n    insert into public.business_partner_ledger_parties(business_partner_id, ledger_party_id, updated_at)\r\n    values(p_partner_id, p_ledger_party_id, now())\r\n    on conflict(business_partner_id) do update\r\n      set ledger_party_id = excluded.ledger_party_id, updated_at = now();\r\n  end if;\r\n\r\n  insert into public.business_partner_audit_logs(\r\n    business_partner_id, actor_user_id, action, before_snapshot, after_snapshot\r\n  ) values (\r\n    p_partner_id, p_actor_user_id, ''updated'', v_before,\r\n    (select to_jsonb(p) from public.business_partners p where p.id = p_partner_id)\r\n  );\r\n  if v_previous_ledger_party_id is distinct from p_ledger_party_id then\r\n    insert into public.business_partner_audit_logs(\r\n      business_partner_id, actor_user_id, action, before_snapshot, after_snapshot\r\n    ) values (\r\n      p_partner_id, p_actor_user_id,\r\n      case when p_ledger_party_id is null then ''ledger_party_unlinked'' else ''ledger_party_linked'' end,\r\n      case when v_previous_ledger_party_id is null then null else jsonb_build_object(''ledgerPartyId'', v_previous_ledger_party_id) end,\r\n      case when p_ledger_party_id is null then null else jsonb_build_object(''ledgerPartyId'', p_ledger_party_id) end\r\n    );\r\n  end if;\r\n  return jsonb_build_object(''status'', ''updated'', ''partnerId'', p_partner_id);\r\nexception\r\n  when unique_violation then return jsonb_build_object(''status'', ''duplicate_name'');\r\n  when check_violation or foreign_key_violation or not_null_violation then return jsonb_build_object(''status'', ''invalid_input'');\r\nend;\r\n';

-- business_partner_update_v2(bigint, text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint)  source: supabase/migrations/202608230001_add_business_partner_settlement_policy.sql
create function public.business_partner_update_v2(
  p_partner_id bigint,
  p_name text,
  p_partner_type text,
  p_payment_mode text,
  p_settlement_mode text,
  p_settlement_rule text,
  p_default_payment_term_days integer,
  p_phone text,
  p_contact_name text,
  p_memo text,
  p_is_active boolean,
  p_ledger_party_id bigint,
  p_actor_user_id bigint
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as E'\r\ndeclare\r\n  v_role text;\r\n  v_before jsonb;\r\n  v_previous_ledger_party_id bigint;\r\nbegin\r\n  select lower(role::text) into v_role\r\n  from public.users\r\n  where id = p_actor_user_id and is_active = true and app_login_enabled = true;\r\n  if coalesce(v_role, '''') not in (''owner'', ''master'') then\r\n    return jsonb_build_object(''status'', ''forbidden'');\r\n  end if;\r\n\r\n  select to_jsonb(p) into v_before\r\n  from public.business_partners p where p.id = p_partner_id for update;\r\n  if v_before is null then return jsonb_build_object(''status'', ''not_found''); end if;\r\n\r\n  if p_ledger_party_id is not null and not exists (\r\n    select 1 from public.ledger_parties where id = p_ledger_party_id and is_active = true\r\n  ) then\r\n    return jsonb_build_object(''status'', ''invalid_ledger_party'');\r\n  end if;\r\n  if p_ledger_party_id is not null and exists (\r\n    select 1 from public.business_partner_ledger_parties\r\n    where ledger_party_id = p_ledger_party_id and business_partner_id <> p_partner_id\r\n  ) then\r\n    return jsonb_build_object(''status'', ''ledger_party_already_linked'');\r\n  end if;\r\n\r\n  select ledger_party_id into v_previous_ledger_party_id\r\n  from public.business_partner_ledger_parties where business_partner_id = p_partner_id;\r\n\r\n  update public.business_partners set\r\n    name = btrim(p_name),\r\n    partner_type = btrim(p_partner_type),\r\n    payment_mode = p_payment_mode,\r\n    settlement_mode = p_settlement_mode,\r\n    settlement_rule = p_settlement_rule,\r\n    default_payment_term_days = p_default_payment_term_days,\r\n    phone = nullif(btrim(p_phone), ''''),\r\n    contact_name = nullif(btrim(p_contact_name), ''''),\r\n    memo = nullif(btrim(p_memo), ''''),\r\n    is_active = p_is_active,\r\n    updated_at = now()\r\n  where id = p_partner_id;\r\n\r\n  if p_ledger_party_id is null then\r\n    delete from public.business_partner_ledger_parties where business_partner_id = p_partner_id;\r\n  else\r\n    insert into public.business_partner_ledger_parties(business_partner_id, ledger_party_id, updated_at)\r\n    values(p_partner_id, p_ledger_party_id, now())\r\n    on conflict(business_partner_id) do update\r\n      set ledger_party_id = excluded.ledger_party_id, updated_at = now();\r\n  end if;\r\n\r\n  insert into public.business_partner_audit_logs(\r\n    business_partner_id, actor_user_id, action, before_snapshot, after_snapshot\r\n  ) values (\r\n    p_partner_id, p_actor_user_id, ''updated'', v_before,\r\n    (select to_jsonb(p) from public.business_partners p where p.id = p_partner_id)\r\n  );\r\n  if v_previous_ledger_party_id is distinct from p_ledger_party_id then\r\n    insert into public.business_partner_audit_logs(\r\n      business_partner_id, actor_user_id, action, before_snapshot, after_snapshot\r\n    ) values (\r\n      p_partner_id, p_actor_user_id,\r\n      case when p_ledger_party_id is null then ''ledger_party_unlinked'' else ''ledger_party_linked'' end,\r\n      case when v_previous_ledger_party_id is null then null else jsonb_build_object(''ledgerPartyId'', v_previous_ledger_party_id) end,\r\n      case when p_ledger_party_id is null then null else jsonb_build_object(''ledgerPartyId'', p_ledger_party_id) end\r\n    );\r\n  end if;\r\n  return jsonb_build_object(''status'', ''updated'', ''partnerId'', p_partner_id);\r\nexception\r\n  when unique_violation then return jsonb_build_object(''status'', ''duplicate_name'');\r\n  when check_violation or foreign_key_violation or not_null_violation then return jsonb_build_object(''status'', ''invalid_input'');\r\nend;\r\n';

-- business_partner_update_v3(bigint, text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint)  source: supabase/migrations/202608230003_add_business_partner_default_fund_account.sql
create function public.business_partner_update_v3(
  p_partner_id bigint,
  p_name text,
  p_partner_type text,
  p_payment_mode text,
  p_settlement_mode text,
  p_settlement_rule text,
  p_default_payment_term_days integer,
  p_default_fund_account_id bigint,
  p_phone text,
  p_contact_name text,
  p_memo text,
  p_is_active boolean,
  p_ledger_party_id bigint,
  p_actor_user_id bigint
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as E'\r\ndeclare\r\n  v_role text;\r\n  v_before jsonb;\r\n  v_previous_ledger_party_id bigint;\r\nbegin\r\n  select lower(role::text) into v_role\r\n  from public.users\r\n  where id = p_actor_user_id and is_active = true and app_login_enabled = true;\r\n  if coalesce(v_role, '''') not in (''owner'', ''master'') then\r\n    return jsonb_build_object(''status'', ''forbidden'');\r\n  end if;\r\n\r\n  select to_jsonb(p) into v_before\r\n  from public.business_partners p where p.id = p_partner_id for update;\r\n  if v_before is null then return jsonb_build_object(''status'', ''not_found''); end if;\r\n\r\n  if not public.business_partner_fund_account_is_eligible_v1(p_default_fund_account_id) then\r\n    return jsonb_build_object(''status'', ''invalid_fund_account'');\r\n  end if;\r\n\r\n  if p_ledger_party_id is not null and not exists (\r\n    select 1 from public.ledger_parties where id = p_ledger_party_id and is_active = true\r\n  ) then\r\n    return jsonb_build_object(''status'', ''invalid_ledger_party'');\r\n  end if;\r\n  if p_ledger_party_id is not null and exists (\r\n    select 1 from public.business_partner_ledger_parties\r\n    where ledger_party_id = p_ledger_party_id and business_partner_id <> p_partner_id\r\n  ) then\r\n    return jsonb_build_object(''status'', ''ledger_party_already_linked'');\r\n  end if;\r\n\r\n  select ledger_party_id into v_previous_ledger_party_id\r\n  from public.business_partner_ledger_parties where business_partner_id = p_partner_id;\r\n\r\n  update public.business_partners set\r\n    name = btrim(p_name),\r\n    partner_type = btrim(p_partner_type),\r\n    payment_mode = p_payment_mode,\r\n    settlement_mode = p_settlement_mode,\r\n    settlement_rule = p_settlement_rule,\r\n    default_payment_term_days = p_default_payment_term_days,\r\n    default_fund_account_id = p_default_fund_account_id,\r\n    phone = nullif(btrim(p_phone), ''''),\r\n    contact_name = nullif(btrim(p_contact_name), ''''),\r\n    memo = nullif(btrim(p_memo), ''''),\r\n    is_active = p_is_active,\r\n    updated_at = now()\r\n  where id = p_partner_id;\r\n\r\n  if p_ledger_party_id is null then\r\n    delete from public.business_partner_ledger_parties where business_partner_id = p_partner_id;\r\n  else\r\n    insert into public.business_partner_ledger_parties(business_partner_id, ledger_party_id, updated_at)\r\n    values(p_partner_id, p_ledger_party_id, now())\r\n    on conflict(business_partner_id) do update\r\n      set ledger_party_id = excluded.ledger_party_id, updated_at = now();\r\n  end if;\r\n\r\n  insert into public.business_partner_audit_logs(\r\n    business_partner_id, actor_user_id, action, before_snapshot, after_snapshot\r\n  ) values (\r\n    p_partner_id, p_actor_user_id, ''updated'', v_before,\r\n    (select to_jsonb(p) from public.business_partners p where p.id = p_partner_id)\r\n  );\r\n  if v_previous_ledger_party_id is distinct from p_ledger_party_id then\r\n    insert into public.business_partner_audit_logs(\r\n      business_partner_id, actor_user_id, action, before_snapshot, after_snapshot\r\n    ) values (\r\n      p_partner_id, p_actor_user_id,\r\n      case when p_ledger_party_id is null then ''ledger_party_unlinked'' else ''ledger_party_linked'' end,\r\n      case when v_previous_ledger_party_id is null then null else jsonb_build_object(''ledgerPartyId'', v_previous_ledger_party_id) end,\r\n      case when p_ledger_party_id is null then null else jsonb_build_object(''ledgerPartyId'', p_ledger_party_id) end\r\n    );\r\n  end if;\r\n  return jsonb_build_object(''status'', ''updated'', ''partnerId'', p_partner_id);\r\nexception\r\n  when unique_violation then return jsonb_build_object(''status'', ''duplicate_name'');\r\n  when check_violation or foreign_key_violation or not_null_violation then return jsonb_build_object(''status'', ''invalid_input'');\r\nend;\r\n';

-- business_partner_review_supplier_alias_v1(bigint, text, bigint, text, text, text, integer, text, text, text, bigint)  source: supabase/migrations/202608220003_fix_supplier_alias_ignore_behavior.sql
create function public.business_partner_review_supplier_alias_v1(
  p_alias_id bigint,
  p_action text,
  p_existing_partner_id bigint,
  p_name text,
  p_partner_type text,
  p_payment_mode text,
  p_default_payment_term_days integer,
  p_phone text,
  p_contact_name text,
  p_memo text,
  p_actor_user_id bigint
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as E'\r\ndeclare\r\n  v_role text;\r\n  v_alias public.business_partner_supplier_aliases%rowtype;\r\n  v_before jsonb;\r\n  v_partner_id bigint;\r\n  v_audit_action text;\r\n  v_inventory_count integer := 0;\r\nbegin\r\n  select lower(role::text) into v_role from public.users\r\n  where id = p_actor_user_id and is_active = true and app_login_enabled = true;\r\n  if coalesce(v_role, '''') not in (''owner'', ''master'') then return jsonb_build_object(''status'', ''forbidden''); end if;\r\n\r\n  select * into v_alias from public.business_partner_supplier_aliases where id = p_alias_id for update;\r\n  if not found then return jsonb_build_object(''status'', ''not_found''); end if;\r\n  v_before := to_jsonb(v_alias);\r\n\r\n  if p_action = ''create_partner'' then\r\n    if v_alias.status <> ''pending'' then return jsonb_build_object(''status'', ''invalid_state''); end if;\r\n    insert into public.business_partners(name, partner_type, payment_mode, default_payment_term_days, phone, contact_name, memo, is_active)\r\n    values(btrim(p_name), btrim(p_partner_type), p_payment_mode, p_default_payment_term_days, nullif(btrim(p_phone), ''''), nullif(btrim(p_contact_name), ''''), nullif(btrim(p_memo), ''''), true)\r\n    returning id into v_partner_id;\r\n    insert into public.business_partner_audit_logs(business_partner_id, actor_user_id, action, after_snapshot)\r\n    values(v_partner_id, p_actor_user_id, ''created'', (select to_jsonb(p) from public.business_partners p where p.id = v_partner_id));\r\n    v_audit_action := ''candidate_linked_new_partner'';\r\n  elsif p_action = ''link_existing'' then\r\n    if v_alias.status <> ''pending'' then return jsonb_build_object(''status'', ''invalid_state''); end if;\r\n    select id into v_partner_id from public.business_partners where id = p_existing_partner_id and is_active = true;\r\n    if v_partner_id is null then return jsonb_build_object(''status'', ''invalid_partner''); end if;\r\n    v_audit_action := ''candidate_linked_existing_partner'';\r\n  elsif p_action = ''ignore'' then\r\n    if v_alias.status <> ''pending'' then return jsonb_build_object(''status'', ''invalid_state''); end if;\r\n    update public.business_partner_supplier_aliases set status=''ignored'', business_partner_id=null, reviewed_at=now(), reviewed_by=p_actor_user_id, updated_at=now() where id=p_alias_id returning * into v_alias;\r\n    v_audit_action := ''candidate_ignored'';\r\n  elsif p_action = ''reopen'' then\r\n    if v_alias.status <> ''ignored'' then return jsonb_build_object(''status'', ''invalid_state''); end if;\r\n    update public.business_partner_supplier_aliases set status=''pending'', business_partner_id=null, reviewed_at=null, reviewed_by=null, updated_at=now() where id=p_alias_id returning * into v_alias;\r\n    v_audit_action := ''candidate_reopened'';\r\n  else\r\n    return jsonb_build_object(''status'', ''invalid_action'');\r\n  end if;\r\n\r\n  if p_action in (''create_partner'',''link_existing'') then\r\n    update public.business_partner_supplier_aliases set status=''linked'', business_partner_id=v_partner_id, reviewed_at=now(), reviewed_by=p_actor_user_id, updated_at=now() where id=p_alias_id returning * into v_alias;\r\n    update public.inventory set supplier_partner_id=v_partner_id where lower(btrim(supplier))=v_alias.normalized_name and supplier_partner_id is null;\r\n    get diagnostics v_inventory_count = row_count;\r\n  end if;\r\n\r\n  insert into public.business_partner_supplier_alias_audit_logs(supplier_alias_id, actor_user_id, action, before_snapshot, after_snapshot)\r\n  values(p_alias_id, p_actor_user_id, v_audit_action, v_before, to_jsonb(v_alias));\r\n  return jsonb_build_object(''status'', ''reviewed'', ''partnerId'', v_partner_id, ''inventoryLinkedCount'', v_inventory_count);\r\nexception\r\n  when unique_violation then return jsonb_build_object(''status'', ''duplicate_name'');\r\n  when check_violation or foreign_key_violation or not_null_violation then return jsonb_build_object(''status'', ''invalid_input'');\r\nend;\r\n';

-- business_partner_review_supplier_alias_v2(bigint, text, bigint, text, text, text, text, text, integer, text, text, text, bigint)  source: supabase/migrations/202608230001_add_business_partner_settlement_policy.sql
create function public.business_partner_review_supplier_alias_v2(
  p_alias_id bigint,
  p_action text,
  p_existing_partner_id bigint,
  p_name text,
  p_partner_type text,
  p_payment_mode text,
  p_settlement_mode text,
  p_settlement_rule text,
  p_default_payment_term_days integer,
  p_phone text,
  p_contact_name text,
  p_memo text,
  p_actor_user_id bigint
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as E'\r\ndeclare\r\n  v_role text;\r\n  v_alias public.business_partner_supplier_aliases%rowtype;\r\n  v_before jsonb;\r\n  v_partner_id bigint;\r\n  v_audit_action text;\r\n  v_inventory_count integer := 0;\r\nbegin\r\n  select lower(role::text) into v_role from public.users\r\n  where id = p_actor_user_id and is_active = true and app_login_enabled = true;\r\n  if coalesce(v_role, '''') not in (''owner'', ''master'') then return jsonb_build_object(''status'', ''forbidden''); end if;\r\n\r\n  select * into v_alias from public.business_partner_supplier_aliases where id = p_alias_id for update;\r\n  if not found then return jsonb_build_object(''status'', ''not_found''); end if;\r\n  v_before := to_jsonb(v_alias);\r\n\r\n  if p_action = ''create_partner'' then\r\n    if v_alias.status <> ''pending'' then return jsonb_build_object(''status'', ''invalid_state''); end if;\r\n    insert into public.business_partners(\r\n      name, partner_type, payment_mode, settlement_mode, settlement_rule,\r\n      default_payment_term_days, phone, contact_name, memo, is_active\r\n    ) values (\r\n      btrim(p_name), btrim(p_partner_type), p_payment_mode, p_settlement_mode,\r\n      p_settlement_rule, p_default_payment_term_days, nullif(btrim(p_phone), ''''),\r\n      nullif(btrim(p_contact_name), ''''), nullif(btrim(p_memo), ''''), true\r\n    ) returning id into v_partner_id;\r\n    insert into public.business_partner_audit_logs(business_partner_id, actor_user_id, action, after_snapshot)\r\n    values(v_partner_id, p_actor_user_id, ''created'', (select to_jsonb(p) from public.business_partners p where p.id = v_partner_id));\r\n    v_audit_action := ''candidate_linked_new_partner'';\r\n  elsif p_action = ''link_existing'' then\r\n    if v_alias.status <> ''pending'' then return jsonb_build_object(''status'', ''invalid_state''); end if;\r\n    select id into v_partner_id from public.business_partners where id = p_existing_partner_id and is_active = true;\r\n    if v_partner_id is null then return jsonb_build_object(''status'', ''invalid_partner''); end if;\r\n    v_audit_action := ''candidate_linked_existing_partner'';\r\n  elsif p_action = ''ignore'' then\r\n    if v_alias.status <> ''pending'' then return jsonb_build_object(''status'', ''invalid_state''); end if;\r\n    update public.business_partner_supplier_aliases set status=''ignored'', business_partner_id=null, reviewed_at=now(), reviewed_by=p_actor_user_id, updated_at=now() where id=p_alias_id returning * into v_alias;\r\n    v_audit_action := ''candidate_ignored'';\r\n  elsif p_action = ''reopen'' then\r\n    if v_alias.status <> ''ignored'' then return jsonb_build_object(''status'', ''invalid_state''); end if;\r\n    update public.business_partner_supplier_aliases set status=''pending'', business_partner_id=null, reviewed_at=null, reviewed_by=null, updated_at=now() where id=p_alias_id returning * into v_alias;\r\n    v_audit_action := ''candidate_reopened'';\r\n  else\r\n    return jsonb_build_object(''status'', ''invalid_action'');\r\n  end if;\r\n\r\n  if p_action in (''create_partner'',''link_existing'') then\r\n    update public.business_partner_supplier_aliases set status=''linked'', business_partner_id=v_partner_id, reviewed_at=now(), reviewed_by=p_actor_user_id, updated_at=now() where id=p_alias_id returning * into v_alias;\r\n    update public.inventory set supplier_partner_id=v_partner_id where lower(btrim(supplier))=v_alias.normalized_name and supplier_partner_id is null;\r\n    get diagnostics v_inventory_count = row_count;\r\n  end if;\r\n\r\n  insert into public.business_partner_supplier_alias_audit_logs(supplier_alias_id, actor_user_id, action, before_snapshot, after_snapshot)\r\n  values(p_alias_id, p_actor_user_id, v_audit_action, v_before, to_jsonb(v_alias));\r\n  return jsonb_build_object(''status'', ''reviewed'', ''partnerId'', v_partner_id, ''inventoryLinkedCount'', v_inventory_count);\r\nexception\r\n  when unique_violation then return jsonb_build_object(''status'', ''duplicate_name'');\r\n  when check_violation or foreign_key_violation or not_null_violation then return jsonb_build_object(''status'', ''invalid_input'');\r\nend;\r\n';

-- business_partner_review_supplier_alias_v3(bigint, text, bigint, text, text, text, text, text, integer, bigint, text, text, text, bigint)  source: supabase/migrations/202608230003_add_business_partner_default_fund_account.sql
create function public.business_partner_review_supplier_alias_v3(
  p_alias_id bigint,
  p_action text,
  p_existing_partner_id bigint,
  p_name text,
  p_partner_type text,
  p_payment_mode text,
  p_settlement_mode text,
  p_settlement_rule text,
  p_default_payment_term_days integer,
  p_default_fund_account_id bigint,
  p_phone text,
  p_contact_name text,
  p_memo text,
  p_actor_user_id bigint
) returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, public
as E'\r\ndeclare\r\n  v_role text;\r\n  v_alias public.business_partner_supplier_aliases%rowtype;\r\n  v_before jsonb;\r\n  v_partner_id bigint;\r\n  v_audit_action text;\r\n  v_inventory_count integer := 0;\r\nbegin\r\n  select lower(role::text) into v_role from public.users\r\n  where id = p_actor_user_id and is_active = true and app_login_enabled = true;\r\n  if coalesce(v_role, '''') not in (''owner'', ''master'') then return jsonb_build_object(''status'', ''forbidden''); end if;\r\n\r\n  select * into v_alias from public.business_partner_supplier_aliases where id = p_alias_id for update;\r\n  if not found then return jsonb_build_object(''status'', ''not_found''); end if;\r\n  v_before := to_jsonb(v_alias);\r\n\r\n  if p_action = ''create_partner'' then\r\n    if v_alias.status <> ''pending'' then return jsonb_build_object(''status'', ''invalid_state''); end if;\r\n    if not public.business_partner_fund_account_is_eligible_v1(p_default_fund_account_id) then\r\n      return jsonb_build_object(''status'', ''invalid_fund_account'');\r\n    end if;\r\n    insert into public.business_partners(\r\n      name, partner_type, payment_mode, settlement_mode, settlement_rule,\r\n      default_payment_term_days, default_fund_account_id, phone, contact_name, memo, is_active\r\n    ) values (\r\n      btrim(p_name), btrim(p_partner_type), p_payment_mode, p_settlement_mode,\r\n      p_settlement_rule, p_default_payment_term_days, p_default_fund_account_id, nullif(btrim(p_phone), ''''),\r\n      nullif(btrim(p_contact_name), ''''), nullif(btrim(p_memo), ''''), true\r\n    ) returning id into v_partner_id;\r\n    insert into public.business_partner_audit_logs(business_partner_id, actor_user_id, action, after_snapshot)\r\n    values(v_partner_id, p_actor_user_id, ''created'', (select to_jsonb(p) from public.business_partners p where p.id = v_partner_id));\r\n    v_audit_action := ''candidate_linked_new_partner'';\r\n  elsif p_action = ''link_existing'' then\r\n    if v_alias.status <> ''pending'' then return jsonb_build_object(''status'', ''invalid_state''); end if;\r\n    select id into v_partner_id from public.business_partners where id = p_existing_partner_id and is_active = true;\r\n    if v_partner_id is null then return jsonb_build_object(''status'', ''invalid_partner''); end if;\r\n    v_audit_action := ''candidate_linked_existing_partner'';\r\n  elsif p_action = ''ignore'' then\r\n    if v_alias.status <> ''pending'' then return jsonb_build_object(''status'', ''invalid_state''); end if;\r\n    update public.business_partner_supplier_aliases set status=''ignored'', business_partner_id=null, reviewed_at=now(), reviewed_by=p_actor_user_id, updated_at=now() where id=p_alias_id returning * into v_alias;\r\n    v_audit_action := ''candidate_ignored'';\r\n  elsif p_action = ''reopen'' then\r\n    if v_alias.status <> ''ignored'' then return jsonb_build_object(''status'', ''invalid_state''); end if;\r\n    update public.business_partner_supplier_aliases set status=''pending'', business_partner_id=null, reviewed_at=null, reviewed_by=null, updated_at=now() where id=p_alias_id returning * into v_alias;\r\n    v_audit_action := ''candidate_reopened'';\r\n  else\r\n    return jsonb_build_object(''status'', ''invalid_action'');\r\n  end if;\r\n\r\n  if p_action in (''create_partner'',''link_existing'') then\r\n    update public.business_partner_supplier_aliases set status=''linked'', business_partner_id=v_partner_id, reviewed_at=now(), reviewed_by=p_actor_user_id, updated_at=now() where id=p_alias_id returning * into v_alias;\r\n    update public.inventory set supplier_partner_id=v_partner_id where lower(btrim(supplier))=v_alias.normalized_name and supplier_partner_id is null;\r\n    get diagnostics v_inventory_count = row_count;\r\n  end if;\r\n\r\n  insert into public.business_partner_supplier_alias_audit_logs(supplier_alias_id, actor_user_id, action, before_snapshot, after_snapshot)\r\n  values(p_alias_id, p_actor_user_id, v_audit_action, v_before, to_jsonb(v_alias));\r\n  return jsonb_build_object(''status'', ''reviewed'', ''partnerId'', v_partner_id, ''inventoryLinkedCount'', v_inventory_count);\r\nexception\r\n  when unique_violation then return jsonb_build_object(''status'', ''duplicate_name'');\r\n  when check_violation or foreign_key_violation or not_null_violation then return jsonb_build_object(''status'', ''invalid_input'');\r\nend;\r\n';

alter function public.business_partner_create_v1(text, text, text, integer, text, text, text, boolean, bigint, bigint) owner to postgres;
alter function public.business_partner_create_v2(text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint) owner to postgres;
alter function public.business_partner_create_v3(text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint) owner to postgres;
alter function public.business_partner_update_v1(bigint, text, text, text, integer, text, text, text, boolean, bigint, bigint) owner to postgres;
alter function public.business_partner_update_v2(bigint, text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint) owner to postgres;
alter function public.business_partner_update_v3(bigint, text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint) owner to postgres;
alter function public.business_partner_review_supplier_alias_v1(bigint, text, bigint, text, text, text, integer, text, text, text, bigint) owner to postgres;
alter function public.business_partner_review_supplier_alias_v2(bigint, text, bigint, text, text, text, text, text, integer, text, text, text, bigint) owner to postgres;
alter function public.business_partner_review_supplier_alias_v3(bigint, text, bigint, text, text, text, text, text, integer, bigint, text, text, text, bigint) owner to postgres;
revoke all on function public.business_partner_create_v1(text, text, text, integer, text, text, text, boolean, bigint, bigint) from public, anon, authenticated;
revoke all on function public.business_partner_create_v2(text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint) from public, anon, authenticated;
revoke all on function public.business_partner_create_v3(text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint) from public, anon, authenticated;
revoke all on function public.business_partner_update_v1(bigint, text, text, text, integer, text, text, text, boolean, bigint, bigint) from public, anon, authenticated;
revoke all on function public.business_partner_update_v2(bigint, text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint) from public, anon, authenticated;
revoke all on function public.business_partner_update_v3(bigint, text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint) from public, anon, authenticated;
revoke all on function public.business_partner_review_supplier_alias_v1(bigint, text, bigint, text, text, text, integer, text, text, text, bigint) from public, anon, authenticated;
revoke all on function public.business_partner_review_supplier_alias_v2(bigint, text, bigint, text, text, text, text, text, integer, text, text, text, bigint) from public, anon, authenticated;
revoke all on function public.business_partner_review_supplier_alias_v3(bigint, text, bigint, text, text, text, text, text, integer, bigint, text, text, text, bigint) from public, anon, authenticated;
grant execute on function public.business_partner_create_v1(text, text, text, integer, text, text, text, boolean, bigint, bigint) to service_role;
grant execute on function public.business_partner_create_v2(text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint) to service_role;
grant execute on function public.business_partner_create_v3(text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint) to service_role;
grant execute on function public.business_partner_update_v1(bigint, text, text, text, integer, text, text, text, boolean, bigint, bigint) to service_role;
grant execute on function public.business_partner_update_v2(bigint, text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint) to service_role;
grant execute on function public.business_partner_update_v3(bigint, text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint) to service_role;
grant execute on function public.business_partner_review_supplier_alias_v1(bigint, text, bigint, text, text, text, integer, text, text, text, bigint) to service_role;
grant execute on function public.business_partner_review_supplier_alias_v2(bigint, text, bigint, text, text, text, text, text, integer, text, text, text, bigint) to service_role;
grant execute on function public.business_partner_review_supplier_alias_v3(bigint, text, bigint, text, text, text, text, text, integer, bigint, text, text, text, bigint) to service_role;
comment on function public.business_partner_create_v3(text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint) is 'V3 adds default_fund_account_id (nullable Ledger fund account suggestion). V1/V2 remain unchanged for existing clients.';
do $post$
declare
  v_expected jsonb := '{"business_partner_create_v1":"fa9405824db77afa5e7441926769d267","business_partner_create_v2":"48007fa11f6740a46aca01df04fbc5aa","business_partner_create_v3":"27cba35ea5f51e3bdc10a740f3c58248","business_partner_update_v1":"bbacba9e2043dd20cc7530de94b6711a","business_partner_update_v2":"e601510a6d66a3df48ae105daa9a4b7e","business_partner_update_v3":"23a9443bfd2a5baf1af2783d3a227551","business_partner_review_supplier_alias_v1":"381fa0e28905377d90a2d830980fdb01","business_partner_review_supplier_alias_v2":"2c37f6890dd74aa18ecacc5c36dcd3e2","business_partner_review_supplier_alias_v3":"a5f07637725d59a0d88f97dc2ea732e4"}';
  v_name text;
  v_oid oid;
begin
  for v_name, v_oid in
    select key, to_regprocedure('public.' || key || '(' || a.args || ')')
    from jsonb_each_text(v_expected) e
    join (values ('business_partner_create_v1', 'text, text, text, integer, text, text, text, boolean, bigint, bigint'),
                 ('business_partner_create_v2', 'text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint'),
                 ('business_partner_create_v3', 'text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint'),
                 ('business_partner_update_v1', 'bigint, text, text, text, integer, text, text, text, boolean, bigint, bigint'),
                 ('business_partner_update_v2', 'bigint, text, text, text, text, text, integer, text, text, text, boolean, bigint, bigint'),
                 ('business_partner_update_v3', 'bigint, text, text, text, text, text, integer, bigint, text, text, text, boolean, bigint, bigint'),
                 ('business_partner_review_supplier_alias_v1', 'bigint, text, bigint, text, text, text, integer, text, text, text, bigint'),
                 ('business_partner_review_supplier_alias_v2', 'bigint, text, bigint, text, text, text, text, text, integer, text, text, text, bigint'),
                 ('business_partner_review_supplier_alias_v3', 'bigint, text, bigint, text, text, text, text, text, integer, bigint, text, text, text, bigint')) a(fn, args) on a.fn = e.key
  loop
    if v_oid is null then raise exception 'LC02D1_RESTORE_MISSING: %', v_name; end if;
    if md5(pg_get_functiondef(v_oid)) <> v_expected->>v_name then raise exception 'LC02D1_RESTORE_DEFINITION_MISMATCH: %', v_name; end if;
    if has_function_privilege('anon', v_oid, 'EXECUTE') or has_function_privilege('authenticated', v_oid, 'EXECUTE')
       or exists (select 1 from aclexplode((select proacl from pg_proc where oid = v_oid)) x where x.grantee = 0)
       or not has_function_privilege('service_role', v_oid, 'EXECUTE') then
      raise exception 'LC02D1_RESTORE_ACL_MISMATCH: %', v_name;
    end if;
  end loop;
end $post$;
notify pgrst, 'reload schema';
commit;
