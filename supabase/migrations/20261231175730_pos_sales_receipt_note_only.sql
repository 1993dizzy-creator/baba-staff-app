begin;

alter table public.pos_sales_receipts add column note_revision bigint not null default 0;

create function public.admin_update_paid_sales_receipt_note_v1(
  p_receipt_id bigint, p_expected_revision bigint, p_expected_note_revision bigint, p_request_id uuid,
  p_actor_username text, p_modification_note text
) returns jsonb
language plpgsql security invoker set search_path = pg_catalog
as $$
declare
  v_receipt public.pos_sales_receipts%rowtype;
  v_previous public.pos_sales_receipt_modifications%rowtype;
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
  if v_receipt.revision is distinct from p_expected_revision
    or v_receipt.note_revision is distinct from p_expected_note_revision then
    raise exception 'receipt_revision_conflict';
  end if;

  -- Financial revision participates in existing payment and inventory fingerprints.
  update public.pos_sales_receipts set modification_note = v_note, note_revision = note_revision + 1
    where id = p_receipt_id;

  v_result := jsonb_build_object(
    'id', p_receipt_id, 'taxOverrideMode', v_receipt.tax_override_mode,
    'totalAmount', v_receipt.total_amount, 'vatAmount', v_receipt.vat_amount,
    'calculatedVatAmount', v_receipt.calculated_vat_amount,
    'calculatedFinalAmount', v_receipt.calculated_final_amount,
    'finalAmountOverride', v_receipt.final_amount_override,
    'finalAmount', v_receipt.final_amount, 'receiveAmount', v_receipt.receive_amount,
    'returnAmount', v_receipt.return_amount, 'revision', v_receipt.revision, 'noteRevision', v_receipt.note_revision + 1,
    'isModified', coalesce(v_receipt.is_modified, false), 'modifiedAt', v_receipt.modified_at,
    'modifiedBy', v_receipt.modified_by, 'modificationNote', v_note
  );
  insert into public.pos_sales_receipt_modifications (
    receipt_id, request_id, revision_before, revision_after, modified_by, modification_note,
    before_state, after_state, result
  ) values (
    p_receipt_id, p_request_id, v_receipt.revision, v_receipt.revision, p_actor_username, v_note,
    jsonb_build_object('editIntent', 'note', 'modificationNote', v_receipt.modification_note, 'noteRevision', v_receipt.note_revision),
    jsonb_build_object('editIntent', 'note', 'modificationNote', v_note, 'noteRevision', v_receipt.note_revision + 1), v_result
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
  v_note_revision bigint;
  v_audit public.pos_sales_receipt_modifications%rowtype;
  v_result jsonb;
begin
  perform set_config('lock_timeout', '3s', true);
  select note_revision into v_note_revision from public.pos_sales_receipts where id = p_receipt_id for update;
  if not found then raise exception 'receipt_not_found'; end if;
  select * into v_audit from public.pos_sales_receipt_modifications
    where receipt_id = p_receipt_id and request_id = p_request_id;
  if found then
    if v_audit.after_state->>'editIntent' = 'note' then raise exception 'receipt_revision_conflict'; end if;
  elsif v_note_revision is distinct from p_expected_note_revision then
    raise exception 'receipt_revision_conflict';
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
  return v_result || jsonb_build_object('noteRevision', p_expected_note_revision);
end;
$function$;

revoke all on function public.admin_update_paid_sales_receipt_checked_v1(bigint,bigint,bigint,uuid,text,text,text,numeric,text,numeric,jsonb,numeric,jsonb)
  from public, anon, authenticated;
grant execute on function public.admin_update_paid_sales_receipt_checked_v1(bigint,bigint,bigint,uuid,text,text,text,numeric,text,numeric,jsonb,numeric,jsonb)
  to service_role;

commit;
