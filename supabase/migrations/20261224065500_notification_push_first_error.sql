-- BABA-NOTIFICATION-10E. Diagnosis of failed device pushes only: no send, retry, schedule or TTL rule changes.
--
-- push_deliveries.last_error is overwritten when a waiting retry expires (12/24: three deliveries ended as
-- 'ttl_expired' and the reason of their failed attempt was lost). The first failure code and its time now stay
-- with the row, also after a later success. Codes only (the same checked format as last_error). Earlier rows
-- keep null: their reason is unknown.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter table notification_private.push_deliveries add column first_error text, add column first_error_at timestamptz;

do $patch$
declare change record; definition text;
begin
  for change in select * from (values
    ('public.notification_push_report_v1(bigint,uuid,text,integer,integer,text)',
      $old$  v_error := coalesce(p_error_code, case p_outcome when 'retry' then 'transient_error' else 'permanent_error' end);$old$,
      $new$  v_error := coalesce(p_error_code, case p_outcome when 'retry' then 'transient_error' else 'permanent_error' end);
  update notification_private.push_deliveries set first_error = v_error, first_error_at = now()
    where id = r.id and first_error is null;$new$)
  ) p(signature,anchor,replacement) loop
    definition := replace(pg_get_functiondef(to_regprocedure(change.signature)),chr(13),'');
    if definition is null or length(definition)-length(replace(definition,change.anchor,'')) <> length(change.anchor) then
      raise exception 'Unexpected notification baseline: % (%)',change.signature,left(change.anchor,60);
    end if;
    execute replace(definition,change.anchor,change.replacement);
  end loop;
end
$patch$;

commit;
