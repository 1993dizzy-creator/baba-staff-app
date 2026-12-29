begin;

-- Serialize partner edits and their audit snapshots while allowing concurrent
-- references to the unchanged partner ID. PostgreSQL still locks key changes.
do $migration$
declare
  target constant regprocedure := 'public.business_partner_update_v4(bigint,text,text,text,text,text,integer,bigint,bigint,text,text,text,boolean,bigint,bigint,integer[])'::regprocedure;
  old_clause constant text := 'from public.business_partners p where p.id = p_partner_id for update;';
  definition text := pg_get_functiondef(target);
begin
  if length(definition) - length(replace(definition, old_clause, '')) <> length(old_clause) then
    raise exception 'Unexpected business_partner_update_v4 row lock definition';
  end if;

  execute replace(definition, old_clause,
    'from public.business_partners p where p.id = p_partner_id for no key update;');
end;
$migration$;

commit;
