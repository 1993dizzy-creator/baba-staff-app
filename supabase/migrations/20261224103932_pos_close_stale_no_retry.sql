-- BABA-RPC-RETRY-01-A. NOT APPLIED: production apply needs separate approval.
--
-- Three business-day close refusals used SQLSTATE 40001 for a business decision (the receipts changed
-- after they were read, or a POS sync is still running). PostgREST treats 40001 as a transient
-- serialization failure and re-runs the same request, taking the month/day advisory locks and the
-- receipt SHARE locks every time. 40001 -> PT409 (PostgREST: HTTP 409, not retried).
--
-- Only these three SQLSTATEs change. The live body is patched in place, so the sales work notification
-- hooks added by 20261210074916 stay. A genuine PostgreSQL 40001 is still 40001.
-- Deploy the app first: it accepts both codes. The previous app does not record PT409 as source_invalid.
-- Avoid the 03:00-03:10 ICT final window. Rollback: the same replacement in the other direction.
begin;
set local lock_timeout = '5s';

do $$
declare f record; v_before jsonb; v_after jsonb; v_args text; v_md5 text;
begin
  for f in select * from (values
    ('pos_sales_close_private.validate_source(date,text,jsonb,jsonb)',
      '1287ec85d09f1c642f698694d587e247', '522e85c0d6be7390bd136328aa83def7',
      false, '{postgres=X/postgres}'),
    ('public.sales_close_business_day_after_sync_v1(date,text,jsonb,jsonb,bigint,text,boolean,bigint)',
      '0f76411647019d1ff233d16f801413e1', '9a68bbb6c619c7a5200592515c62ac68',
      true, '{postgres=X/postgres,service_role=X/postgres}'),
    ('public.sales_finalize_business_day_v1(date,bigint,uuid,timestamptz,bigint,text,jsonb,jsonb,text,jsonb)',
      '6e5cc8ce93aa32f4962e14b7524740e9', '3ea8239dc41e69a12e1f13d6709435b1',
      true, '{postgres=X/postgres,service_role=X/postgres}')
  ) v(signature, old_md5, new_md5, secdef, acl) loop
    -- The production function of 2026-12-24, or nothing is changed.
    select to_jsonb(p) - 'prosrc' - 'proargdefaults', pg_get_function_arguments(p.oid), md5(p.prosrc)
      into v_before, v_args, v_md5
    from pg_proc p where p.oid = to_regprocedure(f.signature)
      and p.prosecdef = f.secdef and p.proacl::text = f.acl
      and p.proowner = 'postgres'::regrole and p.proconfig = array['search_path=pg_catalog, public'];
    if v_md5 is distinct from f.old_md5 then
      raise exception 'pos_close_stale_no_retry_source_mismatch: %', f.signature;
    end if;

    -- The hash above guarantees exactly one '40001' in the body.
    execute replace(pg_get_functiondef(to_regprocedure(f.signature)), '''40001''', '''PT409''');

    -- Same oid, owner, ACL, security, search_path, volatility and arguments; only the expected body.
    select to_jsonb(p) - 'prosrc' - 'proargdefaults', md5(p.prosrc) into v_after, v_md5
    from pg_proc p where p.oid = to_regprocedure(f.signature);
    if v_md5 is distinct from f.new_md5 or v_after is distinct from v_before
      or pg_get_function_arguments(to_regprocedure(f.signature)) is distinct from v_args then
      raise exception 'pos_close_stale_no_retry_postcheck_failed: %', f.signature;
    end if;
  end loop;
end $$;
commit;
