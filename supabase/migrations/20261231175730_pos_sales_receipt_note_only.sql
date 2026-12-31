begin;

create function public.admin_update_paid_sales_receipt_note_v1(
  p_receipt_id bigint, p_expected_revision bigint, p_expected_note_revision bigint, p_request_id uuid,
  p_actor_username text, p_modification_note text
) returns jsonb
language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  v_receipt public.pos_sales_receipts%rowtype;
  v_previous public.pos_sales_receipt_modifications%rowtype;
  v_prior_note public.pos_sales_receipt_modifications%rowtype;
  v_note_revision bigint;
  v_note text := nullif(btrim(p_modification_note), '');
  v_result jsonb;
begin
  if p_request_id is null or p_expected_revision is null or p_expected_note_revision is null or nullif(btrim(p_actor_username), '') is null then
    raise exception 'receipt_invalid_note_request';
  end if;
  perform set_config('lock_timeout', '3s', true);
  select * into v_receipt from public.pos_sales_receipts where id = p_receipt_id for update;
  if not found then raise exception 'receipt_not_found'; end if;
  select * into v_previous from public.pos_sales_receipt_modifications
    where receipt_id = p_receipt_id and request_id = p_request_id;
  if found then
    if v_previous.after_state->>'editIntent' is distinct from 'note'
      or v_previous.revision_before is distinct from p_expected_revision
      or (v_previous.before_state->>'noteRevision')::bigint is distinct from p_expected_note_revision
      or v_previous.modified_by is distinct from p_actor_username
      or v_previous.modification_note is distinct from v_note then
      raise exception 'receipt_revision_conflict';
    end if;
    return v_previous.result;
  end if;
  if v_receipt.source not in ('manual', 'cukcuk') or v_receipt.payment_status is distinct from 3
    or v_receipt.is_canceled is true then
    raise exception 'receipt_note_not_editable';
  end if;
  -- Keep notes in the existing audit ledger. The entire receipt row participates
  -- in table evidence, so even a note-only column would change existing versions.
  select * into v_prior_note from public.pos_sales_receipt_modifications
    where receipt_id = p_receipt_id and revision_after = v_receipt.revision
      and after_state->>'editIntent' = 'note'
    order by id desc limit 1;
  v_note_revision := coalesce((v_prior_note.after_state->>'noteRevision')::bigint, 0);
  if v_receipt.revision is distinct from p_expected_revision
    or v_note_revision is distinct from p_expected_note_revision then
    raise exception 'receipt_revision_conflict';
  end if;

  v_result := jsonb_build_object(
    'id', p_receipt_id, 'taxOverrideMode', coalesce(v_receipt.tax_override_mode,
      case when v_receipt.source = 'manual' and v_receipt.raw_json->'vatEnabled' = 'false'::jsonb then 'exclude_all' end),
    'totalAmount', v_receipt.total_amount, 'vatAmount', v_receipt.vat_amount,
    'calculatedVatAmount', v_receipt.calculated_vat_amount,
    'calculatedFinalAmount', v_receipt.calculated_final_amount,
    'finalAmountOverride', v_receipt.final_amount_override,
    'finalAmount', v_receipt.final_amount, 'receiveAmount', v_receipt.receive_amount,
    'returnAmount', v_receipt.return_amount, 'revision', v_receipt.revision, 'noteRevision', v_note_revision + 1,
    'isModified', coalesce(v_receipt.is_modified, false), 'modifiedAt', v_receipt.modified_at,
    'modifiedBy', v_receipt.modified_by, 'modificationNote', v_note
  );
  insert into public.pos_sales_receipt_modifications (
    receipt_id, request_id, revision_before, revision_after, modified_by, modification_note,
    before_state, after_state, result
  ) values (
    p_receipt_id, p_request_id, v_receipt.revision, v_receipt.revision, p_actor_username, v_note,
    jsonb_build_object('editIntent', 'note', 'modificationNote', case when v_prior_note.id is not null then v_prior_note.modification_note else v_receipt.modification_note end,
      'noteRevision', v_note_revision),
    jsonb_build_object('editIntent', 'note', 'modificationNote', v_note, 'noteRevision', v_note_revision + 1), v_result
  );
  return v_result;
end;
$$;

revoke all on function public.admin_update_paid_sales_receipt_note_v1(bigint,bigint,bigint,uuid,text,text)
  from public, anon, authenticated;
grant execute on function public.admin_update_paid_sales_receipt_note_v1(bigint,bigint,bigint,uuid,text,text)
  to service_role;

-- Serialize financial edits with note changes before calling the existing editor.
create function public.admin_update_paid_sales_receipt_checked_v1(
  p_receipt_id bigint, p_expected_revision bigint, p_expected_note_revision bigint, p_request_id uuid,
  p_actor_username text, p_modification_note text, p_tax_override_mode text,
  p_final_amount_override numeric, p_payment_method text, p_cash_received_amount numeric,
  p_lines jsonb, p_split_cash_amount numeric, p_inventory jsonb
) returns jsonb
language plpgsql security invoker set search_path = pg_catalog
as $function$
declare
  v_revision bigint;
  v_note_revision bigint;
  v_audit public.pos_sales_receipt_modifications%rowtype;
  v_result jsonb;
begin
  perform set_config('lock_timeout', '3s', true);
  select revision into v_revision from public.pos_sales_receipts where id = p_receipt_id for update;
  if not found then raise exception 'receipt_not_found'; end if;
  select * into v_audit from public.pos_sales_receipt_modifications
    where receipt_id = p_receipt_id and request_id = p_request_id;
  if found then
    if v_audit.after_state->>'editIntent' = 'note' then raise exception 'receipt_revision_conflict'; end if;
  else
    select (after_state->>'noteRevision')::bigint into v_note_revision from public.pos_sales_receipt_modifications
      where receipt_id = p_receipt_id and revision_after = v_revision and after_state->>'editIntent' = 'note'
      order by id desc limit 1;
    if coalesce(v_note_revision, 0) is distinct from p_expected_note_revision then
      raise exception 'receipt_revision_conflict';
    end if;
  end if;

  if to_regprocedure('public.admin_update_paid_sales_receipt_with_inventory_v1(bigint,bigint,uuid,text,text,text,numeric,text,numeric,jsonb,numeric,jsonb)') is not null then
    v_result := public.admin_update_paid_sales_receipt_with_inventory_v1(
      p_receipt_id, p_expected_revision, p_request_id, p_actor_username, p_modification_note,
      p_tax_override_mode, p_final_amount_override, p_payment_method, p_cash_received_amount,
      p_lines, p_split_cash_amount, p_inventory);
  else
    v_result := public.admin_update_paid_sales_receipt(
      p_receipt_id, p_expected_revision, p_request_id, p_actor_username, p_modification_note,
      p_tax_override_mode, p_final_amount_override, p_payment_method, p_cash_received_amount,
      p_lines, p_split_cash_amount);
  end if;
  return v_result || jsonb_build_object('noteRevision', 0);
end;
$function$;

revoke all on function public.admin_update_paid_sales_receipt_checked_v1(bigint,bigint,bigint,uuid,text,text,text,numeric,text,numeric,jsonb,numeric,jsonb)
  from public, anon, authenticated;
grant execute on function public.admin_update_paid_sales_receipt_checked_v1(bigint,bigint,bigint,uuid,text,text,text,numeric,text,numeric,jsonb,numeric,jsonb)
  to service_role;

notify pgrst, 'reload schema';
commit;
