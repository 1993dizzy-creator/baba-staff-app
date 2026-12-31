-- BABA-NOTIFICATION-FINAL-QA-FIX-04: a waiting supplier chosen in the receipt edit is judged again inside the save transaction.
--
-- Cause (reproduced in isolation, FIX-03)
--   The server checks that the chosen name still waits for registration (등록대기), then calls the save RPC. The RPC never read the
--   candidate, so a registration, link, ignore, archive or a direct registration committed in between was not seen: an unbooked
--   receipt got a payable, a booked one was moved to another supplier.
--
-- Change (function bodies and the registry of writer bodies; no data row is changed)
--   1. pos_signed_private.rpc_successors keeps one row per function and never changes a row, and the receipt edit already has its
--      row (20261108170000). Rows get a revision: existing rows stay as they are with revision 1. A new revision has to follow the
--      latest one and to name its body as the prior one. current_rpc_body reads the latest revision, else the first contract.
--   2. inventory_apply_purchase_receipt_edit_v1 takes an optional p_edit.supplier_alias_id. With it, and before any write:
--        * another session registers this name or changes this candidate right now -> inventory_busy_retry (existing answer)
--        * the candidate is gone, not waiting any more or has another name        -> supplier_choice_changed (existing 409)
--        * an active partner has this name                                       -> supplier_registered (existing 409)
--      Without the key (an older app) nothing changes. An RPC without this migration refuses the key as invalid_payload.
--   3. create_v4, update_v4 and the create_partner action of review_supplier_alias_v4 first take a transaction lock on the partner
--      name (business_partner_name_key), so that a direct registration, a rename or a reactivation is covered as well.
--
-- Lock order
--   Registration: name lock -> candidate / partner row -> items of that name.
--   Receipt edit: writer lock -> source -> payable -> item -> name and candidate, which it only TRIES (never waits for).
--   It holds the item there, as the journal does before it calls the RPC; waiting would close a circle with a registration that
--   waits for that item. A registration that comes second waits for this one receipt edit. Other names are not affected.
begin;
set local lock_timeout = '10s'; -- never queue the writers of the store behind this migration

do $migration$
declare
  v_edit constant oid := 'public.inventory_apply_purchase_receipt_edit_v1(bigint,bigint,numeric,jsonb,jsonb,date,bigint)'::regprocedure;
  v_create constant oid := 'public.business_partner_create_v4(text,text,text,text,text,integer,bigint,bigint,text,text,text,boolean,bigint,bigint,integer[])'::regprocedure;
  v_update constant oid := 'public.business_partner_update_v4(bigint,text,text,text,text,text,integer,bigint,bigint,text,text,text,boolean,bigint,bigint,integer[])'::regprocedure;
  v_review constant oid := 'public.business_partner_review_supplier_alias_v4(bigint,text,bigint,text,text,text,text,text,integer,bigint,bigint,text,text,text,bigint,integer[])'::regprocedure;
  v_reader constant oid := 'pos_signed_private.current_rpc_body(oid)'::regprocedure;
  v_oid oid; v_md5 text[]; v_anchor text[]; v_patch text[]; i integer;
  v_definition text; v_prior text; v_new text;
  v_rights jsonb; v_others jsonb; v_rows jsonb; v_registry jsonb;
begin
  -- No body may change between the checks and the end of this transaction.
  lock table pos_signed_private.rpc_successors in access exclusive mode;
  lock table inventory_writer_private.rpc_contracts in share mode;

  -- 1. Reviewed versions only (line ends do not count). The receipt edit has two reviewed texts: production and this repository
  --    differ in the escaping of one LIKE pattern in its error handler.
  foreach v_oid in array array[v_edit,v_create,v_update,v_review,v_reader] loop
    v_md5 := case v_oid
      when v_edit then array['dcc5585af54a8550998e40cb3645fce5','948095ca7b38182f0e1f3144ef7619aa']
      when v_create then array['cfff4f5df4e97bf50e5f310cfbff1597']
      when v_update then array['9ac44eb1ffe71f1cfc5e7bc43afbfd7f']
      when v_review then array['2bc80950d4c3b1c66d16621ad851aff8']
      else array['1a5ce07ceb7ee40a2208189239c6df57'] end;
    if not exists(select 1 from pg_proc where oid=v_oid and md5(replace(prosrc,E'\r',''))=any(v_md5)) then
      raise exception 'SUPPLIER_CHOICE_LOCK_VERSION_MISMATCH: %',v_oid::regprocedure;
    end if;
  end loop;
  if exists(select 1 from inventory_writer_private.rpc_contracts c left join pg_proc p on p.oid=c.function_oid
      where p.prosrc is distinct from pos_signed_private.current_rpc_body(c.function_oid)) then
    raise exception 'INVENTORY_WRITER_RPC_DRIFT_UNREVIEWED';
  end if;
  if (select count(*) from pos_signed_private.rpc_successors where function_oid=v_edit)<>1 then
    raise exception 'RECEIPT_EDIT_WRITER_SUCCESSOR_MISSING';
  end if;

  -- What has to be the same at the end.
  select jsonb_object_agg(oid::text,jsonb_build_array(proowner,proacl::text,prosecdef,proconfig,provolatile)) into v_rights
    from pg_proc where oid in (v_edit,v_create,v_update,v_review,v_reader);
  select jsonb_object_agg(p.oid::text,md5(p.prosrc)) into v_others from inventory_writer_private.rpc_contracts c
    join pg_proc p on p.oid=c.function_oid where p.oid<>v_edit;
  select jsonb_object_agg(function_oid::text,jsonb_build_array(md5(prior_body),md5(installed_body))) into v_rows from pos_signed_private.rpc_successors;
  select jsonb_build_array(relowner,relacl::text,relrowsecurity,(select jsonb_agg(jsonb_build_array(tgname,tgenabled) order by tgname) from pg_trigger where tgrelid=c.oid and not tgisinternal))
    into v_registry from pg_class c where oid='pos_signed_private.rpc_successors'::regclass;

  -- 2. Registry revisions. A constant default does not touch the stored rows.
  alter table pos_signed_private.rpc_successors add column revision integer not null default 1 check (revision>=1);
  alter table pos_signed_private.rpc_successors drop constraint rpc_successors_pkey, add primary key (function_oid,revision);
  create function pos_signed_private.rpc_successor_chain() returns trigger
  language plpgsql set search_path=pg_catalog as $chain$
  declare v_last pos_signed_private.rpc_successors%rowtype;
  begin
    select * into v_last from pos_signed_private.rpc_successors where function_oid=new.function_oid order by revision desc limit 1;
    if new.revision<>coalesce(v_last.revision,0)+1 then raise exception 'RPC_SUCCESSOR_REVISION_ORDER' using errcode='23514'; end if;
    if new.revision>1 and new.prior_body is distinct from v_last.installed_body then
      raise exception 'RPC_SUCCESSOR_PRIOR_BODY_MISMATCH' using errcode='23514';
    end if;
    return new;
  end $chain$;
  alter function pos_signed_private.rpc_successor_chain() owner to postgres;
  revoke all on function pos_signed_private.rpc_successor_chain() from public,anon,authenticated,service_role;
  create trigger successor_chain before insert on pos_signed_private.rpc_successors
    for each row execute function pos_signed_private.rpc_successor_chain();
  create or replace function pos_signed_private.current_rpc_body(p_oid oid) returns text language sql stable set search_path=pg_catalog as $body$
 select coalesce((select installed_body from pos_signed_private.rpc_successors where function_oid=p_oid order by revision desc limit 1),
 (select installed_body from inventory_writer_private.rpc_contracts where function_oid=p_oid))
$body$;

  -- 3. The four functions. Every anchor has to occur exactly once.
  select prosrc into v_prior from pg_proc where oid=v_edit;
  if v_prior is distinct from (select installed_body from pos_signed_private.rpc_successors where function_oid=v_edit and revision=1) then
    raise exception 'RECEIPT_EDIT_WRITER_DRIFT_UNREVIEWED';
  end if;
  foreach v_oid in array array[v_edit,v_create,v_update,v_review] loop
    if v_oid=v_edit then
      v_anchor := array[
        E'v_paid_billed boolean:=false; v_sqlstate text;\n',
        E'''billed_amount'',''billed_amount_mode'']::text[])) then\n',
        E'    v_partner:=nullif(p_edit->>''supplier_partner_id'','''')::bigint;\n',
        E'  -- Billed amount: manual needs a positive amount',
        E'  if v_old.quantity is distinct from p_expected_quantity then return jsonb_build_object(''status'',''quantity_conflict''); end if;\n'
      ];
      v_patch := array[
        v_anchor[1] || E'  v_alias_id bigint; v_alias public.business_partner_supplier_aliases%rowtype; v_choice_busy boolean:=false;\n',
        E'''billed_amount'',''billed_amount_mode'',''supplier_alias_id'']::text[])) then\n',
        v_anchor[3] || E'    v_alias_id:=nullif(p_edit->>''supplier_alias_id'','''')::bigint;\n',
        $patch$  -- FIX-04: a chosen waiting supplier is its candidate id and its name, never a partner.
  if p_edit ? 'supplier_alias_id' and (v_alias_id is null or v_alias_id<=0 or v_partner is not null or v_supplier is null) then
    return jsonb_build_object('status','invalid_payload');
  end if;
$patch$ || v_anchor[4],
        $patch$  -- FIX-04: the choice is judged here, under locks that last until this edit is committed. Only tried, never waited for:
  -- the item is locked already and a registration locks the name and the candidate before its items.
  if v_alias_id is not null then
    if pg_try_advisory_xact_lock(hashtextextended('business_partner_name:' || coalesce(public.business_partner_name_key(v_supplier),''),0)) then
      begin
        select * into v_alias from public.business_partner_supplier_aliases where id=v_alias_id for share nowait;
      exception when lock_not_available then v_choice_busy:=true;
      end;
    else v_choice_busy:=true;
    end if;
    if v_choice_busy then
      return jsonb_build_object('status','purchase_correction_review_required','code','SUPPLIER_CHOICE_BUSY','blockReason','inventory_busy_retry','sqlState','55P03');
    end if;
    if v_alias.id is null or v_alias.status<>'pending' or v_alias.business_partner_id is not null
       or btrim(regexp_replace(v_alias.supplier_name,'\s+',' ','g')) is distinct from v_supplier then
      return jsonb_build_object('status','supplier_choice_changed');
    end if;
    if exists(select 1 from public.business_partners where is_active
        and public.business_partner_name_key(name)=public.business_partner_name_key(v_supplier)) then
      return jsonb_build_object('status','supplier_registered');
    end if;
  end if;
$patch$ || v_anchor[5]
      ];
    elsif v_oid=v_review then
      v_anchor := array[E'  select * into v_alias from public.business_partner_supplier_aliases where id = p_alias_id for update;\n'];
      v_patch := array[$patch$  -- FIX-04: a new active name waits for a receipt edit that uses it as an unregistered one. Before any row lock.
  if p_action = 'create_partner' then
    perform pg_advisory_xact_lock(hashtextextended('business_partner_name:' || coalesce(public.business_partner_name_key(p_name),''),0));
  end if;
$patch$ || v_anchor[1]];
    else
      v_anchor := array[case when v_oid=v_create
        then E'  insert into public.business_partners(\n' else E'  select to_jsonb(p),\n    (p.name, p.partner_type,' end];
      v_patch := array[$patch$  -- FIX-04: a new active name waits for a receipt edit that uses it as an unregistered one. Before any row lock.
  perform pg_advisory_xact_lock(hashtextextended('business_partner_name:' || coalesce(public.business_partner_name_key(p_name),''),0));
$patch$ || v_anchor[1]];
    end if;
    v_definition := replace(pg_get_functiondef(v_oid),E'\r','');
    for i in 1..array_length(v_anchor,1) loop
      v_anchor[i] := replace(v_anchor[i],E'\r',''); v_patch[i] := replace(v_patch[i],E'\r','');
      if length(v_definition)-length(replace(v_definition,v_anchor[i],''))<>length(v_anchor[i]) then
        raise exception 'SUPPLIER_CHOICE_LOCK_ANCHOR_MISMATCH: % (anchor %)',v_oid::regprocedure,i;
      end if;
      v_definition := replace(v_definition,v_anchor[i],v_patch[i]);
    end loop;
    execute v_definition;
  end loop;

  -- 4. The new receipt edit body is the second revision of its registration.
  select prosrc into v_new from pg_proc where oid=v_edit;
  if v_new=v_prior or position('INVENTORY_WRITER_P1_2E' in v_new)=0 or position('SUPPLIER_CHOICE_BUSY' in v_new)=0 then
    raise exception 'RECEIPT_EDIT_WRITER_SUCCESSOR_PATCH_MISSING';
  end if;
  insert into pos_signed_private.rpc_successors(function_oid,prior_body,installed_body,revision) values(v_edit,v_prior,v_new,2);

  -- 5. Nothing else moved.
  if exists(select 1 from inventory_writer_private.rpc_contracts c left join pg_proc p on p.oid=c.function_oid
      where p.prosrc is distinct from pos_signed_private.current_rpc_body(c.function_oid)) then
    raise exception 'INVENTORY_WRITER_RPC_DRIFT_REMAINS';
  end if;
  if v_others is distinct from (select jsonb_object_agg(p.oid::text,md5(p.prosrc)) from inventory_writer_private.rpc_contracts c
      join pg_proc p on p.oid=c.function_oid where p.oid<>v_edit)
    or v_rows is distinct from (select jsonb_object_agg(function_oid::text,jsonb_build_array(md5(prior_body),md5(installed_body)))
      from pos_signed_private.rpc_successors where revision=1)
    or (select count(*) from pos_signed_private.rpc_successors where revision<>1)<>1 then
    raise exception 'INVENTORY_WRITER_REGISTRY_CHANGED';
  end if;
  if v_rights is distinct from (select jsonb_object_agg(oid::text,jsonb_build_array(proowner,proacl::text,prosecdef,proconfig,provolatile))
      from pg_proc where oid in (v_edit,v_create,v_update,v_review,v_reader)) then
    raise exception 'SUPPLIER_CHOICE_LOCK_RIGHTS_CHANGED';
  end if;
  if v_registry is distinct from (select jsonb_build_array(relowner,relacl::text,relrowsecurity,(select jsonb_agg(jsonb_build_array(tgname,tgenabled) order by tgname)
      from pg_trigger where tgrelid=c.oid and not tgisinternal and tgname<>'successor_chain')) from pg_class c where oid='pos_signed_private.rpc_successors'::regclass) then
    raise exception 'INVENTORY_WRITER_REGISTRY_RIGHTS_CHANGED';
  end if;
end;
$migration$;

commit;
