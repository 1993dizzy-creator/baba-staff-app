-- A1-FIX-01: configure one existing product connection without touching stock or recipes.
begin;

do $$
begin
  if (select format_type(atttypid, atttypmod) from pg_attribute
      where attrelid='public.pos_item_mappings'::regclass
        and attname='quantity_multiplier' and not attisdropped) is distinct from 'numeric(12,4)' then
    raise exception 'POS direct connections require the existing numeric(12,4) quantity_multiplier column';
  end if;
end $$;

alter table public.pos_item_mappings add column connection_managed_unit text;
alter table public.inventory_keg_tracking_mappings add column connection_package_quantity numeric;

create table public.pos_connection_requests (
  request_id uuid primary key,
  actor_id bigint not null,
  actor_username text not null,
  request jsonb not null,
  previous jsonb not null,
  result jsonb not null,
  saved_at timestamptz not null default clock_timestamp()
);
alter table public.pos_connection_requests enable row level security;
revoke all on public.pos_connection_requests from public, anon, authenticated, service_role;
grant select on public.pos_connection_requests to service_role;

-- Catch still-running, pre-upgrade REST writers after this transaction commits.
-- Existing direct lifecycle operations use mapping_version CAS. Keg REST writes
-- did not have CAS, so both edits and deactivation use the new RPC.
create function public.pos_guard_existing_connection_v1() returns trigger
language plpgsql set search_path = pg_catalog, public
as $$
begin
  if current_user in ('service_role', 'authenticated', 'anon', 'authenticator') then
    if tg_table_name = 'inventory_keg_tracking_mappings' then
      if old.target_type = 'product' then
        raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
      end if;
    elsif old.target_type = 'product' and old.pos_product_id is not null and old.is_active
      and old.archived_at is null and old.mapping_type = 'direct'
      and new.is_active and new.archived_at is null and new.mapping_type = 'direct' then
      raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
    end if;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  if tg_table_name = 'pos_item_mappings' then
    if (new.mapping_type <> 'direct' or not old.is_active or new.inventory_item_id is distinct from old.inventory_item_id)
      and current_user in ('service_role', 'authenticated', 'anon', 'authenticator') then
      new.connection_managed_unit := null;
    end if;
  end if;
  return new;
end $$;
revoke all on function public.pos_guard_existing_connection_v1() from public, anon, authenticated, service_role;
-- UPDATE OF detects an old save even if coercion makes the new basis identical.
-- Catalog reconciliation touches only identity snapshots and timestamps.
create trigger pos_guard_existing_direct before update of mapping_type, is_active, archived_at,
  inventory_item_id, quantity_multiplier, source_quantity, source_unit, source_package_content_quantity,
  source_package_content_unit, connection_managed_unit on public.pos_item_mappings
  for each row execute function public.pos_guard_existing_connection_v1();
create trigger pos_guard_existing_keg before update or delete on public.inventory_keg_tracking_mappings
  for each row execute function public.pos_guard_existing_connection_v1();

create function public.pos_connection_inventory_basis_v1(p_item public.inventory) returns jsonb
language sql immutable set search_path = pg_catalog, public
return jsonb_build_object('id', p_item.id, 'unit', p_item.unit, 'active', p_item.is_active,
  'pack', p_item.package_content_quantity, 'packUnit', p_item.package_content_unit);
revoke all on function public.pos_connection_inventory_basis_v1(public.inventory) from public, anon, authenticated, service_role;

create function public.pos_save_existing_connection_v1(p_actor_id bigint, p_request_id uuid, p_change jsonb) returns jsonb
language plpgsql security definer set search_path = pg_catalog, public
as $$
declare
  v_actor text;
  v_request public.pos_connection_requests%rowtype;
  v_product public.pos_products%rowtype;
  v_parent public.pos_item_mappings%rowtype;
  v_keg public.inventory_keg_tracking_mappings%rowtype;
  v_old public.inventory%rowtype;
  v_new public.inventory%rowtype;
  v_product_id bigint := (p_change->>'productId')::bigint;
  v_inventory_id bigint := (p_change->'newItem'->>'id')::bigint;
  v_kind text := p_change->>'kind';
  v_disable boolean := coalesce(p_change->>'action' = 'disable', false);
  v_before jsonb;
  v_result jsonb;
  v_basis jsonb;
  v_unit text;
  v_quantity numeric;
  v_multiplier numeric;
  v_numerator numeric;
  v_divisor numeric;
  v_source numeric;
  v_source_unit text;
  v_pack numeric;
  v_pack_unit text;
  v_managed_metric text;
  v_managed_factor numeric;
  v_pack_metric text;
  v_pack_factor numeric;
  v_changed boolean;
begin
  select username into v_actor from public.users where id = p_actor_id and is_active and app_login_enabled
    and lower(btrim(role::text)) in ('owner','master','manager','leader') for share;
  if not found or nullif(btrim(v_actor), '') is null then
    raise exception 'POS_DEDUCTION_FORBIDDEN' using errcode = '42501';
  end if;
  if p_request_id is null or p_change->'confirmed' is distinct from 'true'::jsonb
    or v_product_id is null or v_product_id < 1 or v_kind is null or v_kind not in ('direct','keg')
    or (v_disable and v_kind <> 'keg')
    or (not v_disable and p_change->>'action' is distinct from 'edit') then
    raise exception 'POS_CONNECTION_INVALID' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(781025, hashtext(p_request_id::text));
  select * into v_request from public.pos_connection_requests where request_id = p_request_id;
  if found then
    if v_request.actor_id is distinct from p_actor_id or v_request.request is distinct from p_change then
      raise exception 'POS_DEDUCTION_REQUEST_CONFLICT' using errcode = '40001';
    end if;
    return v_request.result;
  end if;

  -- The catalog row locks out concurrent POS synchronization and FK inserts for
  -- the same product. Mapping and inventory row locks cover existing writers.
  select * into v_product from public.pos_products where id = v_product_id for update;
  if not found or (not v_disable and (v_product.source <> 'cukcuk' or not v_product.is_active
    or nullif(btrim(v_product.pos_item_id), '') is null or nullif(btrim(v_product.item_code), '') is null
    or v_product.pos_item_id is distinct from p_change->>'posItemId' or v_product.item_code is distinct from p_change->>'code')) then
    raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
  end if;
  select * into v_parent from public.pos_item_mappings where id = (p_change->>'mappingId')::bigint for update;
  if v_disable and (
    (v_parent.id is null and (p_change->>'mappingId' is not null or p_change->>'version' is not null
      or exists (select from public.pos_item_mappings where pos_product_id=v_product_id and target_type='product' and is_active and archived_at is null)))
    or (v_parent.id is not null and (v_parent.pos_product_id is distinct from v_product_id
      or v_parent.target_type is distinct from 'product' or v_parent.mapping_version is distinct from (p_change->>'version')::integer))
  ) then
    raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
  end if;
  if not v_disable and (not found or v_parent.pos_product_id is distinct from v_product_id
    or v_parent.target_type is distinct from 'product' or v_parent.pos_option_id is not null
    or v_parent.archived_at is not null or not v_parent.is_active
    or v_parent.mapping_version is distinct from (p_change->>'version')::integer
    or coalesce(nullif(btrim(v_parent.pos_product_code_snapshot), ''), btrim(v_parent.pos_item_code)) is distinct from btrim(v_product.item_code)
    or v_parent.mapping_type is distinct from case when v_kind = 'direct' then 'direct' else 'manual' end
    or exists (select from public.pos_item_mappings m where m.pos_product_id=v_product_id
      and m.target_type='product' and m.archived_at is null and m.id<>v_parent.id)) then
    raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
  end if;
  if v_kind = 'keg' then
    select * into v_keg from public.inventory_keg_tracking_mappings where id = (p_change->>'kegId')::bigint for update;
    if not found or v_keg.pos_product_id is distinct from v_product_id
      or v_keg.target_type is distinct from 'product' or v_keg.pos_option_id is not null or not v_keg.is_active
      or p_change->>'kegRevision' is null or v_keg.updated_at is distinct from (p_change->>'kegRevision')::timestamptz
      or (not v_disable and (v_keg.unit <> 'ml' or v_keg.quantity_per_pos_unit <= 0
        or exists (select from public.inventory_keg_tracking_mappings k where k.pos_product_id=v_product_id and k.is_active
          and (k.target_type<>'product' or k.id<>v_keg.id)))) then
      raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
    end if;
  elsif exists (select from public.inventory_keg_tracking_mappings where pos_product_id=v_product_id and is_active) then
    raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
  end if;

  if v_disable then
    v_before := to_jsonb(v_keg);
    update public.inventory_keg_tracking_mappings set is_active=false, updated_by=v_actor,
      updated_at=greatest(clock_timestamp(),updated_at+interval '1 microsecond') where id=v_keg.id returning * into v_keg;
    if v_parent.id is not null then
      update public.pos_item_mappings set mapping_version=mapping_version+1,updated_by=v_actor,updated_at=clock_timestamp()
        where id=v_parent.id returning * into v_parent;
    end if;
    v_result := jsonb_build_object('changed', true, 'disabled', true, 'kegRevision', v_keg.updated_at, 'version', v_parent.mapping_version);
  else
    -- Lock both in a common order. Verify the raw unit/pack, even in whole-item mode.
    perform id from public.inventory where id in (coalesce(v_keg.inventory_item_id,v_parent.inventory_item_id), v_inventory_id)
      order by id for share;
    select * into v_old from public.inventory where id=coalesce(v_keg.inventory_item_id,v_parent.inventory_item_id);
    select * into v_new from public.inventory where id=v_inventory_id;
    v_basis := case when v_kind='direct' then jsonb_build_object(
      'multiplier', v_parent.quantity_multiplier, 'sourceQuantity', v_parent.source_quantity, 'sourceUnit', v_parent.source_unit,
      'pack', v_parent.source_package_content_quantity, 'packUnit', v_parent.source_package_content_unit)
      else jsonb_build_object('quantity',v_keg.quantity_per_pos_unit,'unit',v_keg.unit) end;
    if v_old.id is null or v_new.id is null or not v_old.is_active or not v_new.is_active
      or public.pos_connection_inventory_basis_v1(v_old) is distinct from p_change->'oldItem'
      or public.pos_connection_inventory_basis_v1(v_new) is distinct from p_change->'newItem'
      or v_basis is distinct from p_change->'basis' then
      raise exception 'POS_DEDUCTION_CONFLICT' using errcode = '40001';
    end if;
    if length(coalesce(p_change->>'quantity','')) > 48
      or coalesce(p_change->>'quantity','') !~ '^[0-9]+(\.[0-9]+)?$' then
      raise exception 'POS_CONNECTION_INVALID' using errcode = '22023';
    end if;
    v_quantity := (p_change->>'quantity')::numeric;
    v_unit := lower(btrim(p_change->>'unit'));
    -- Reject values that cannot be represented safely by the existing app DTO.
    if v_quantity <= 0 or v_quantity > 9007199254740991 or v_unit is null or v_unit = '' then
      raise exception 'POS_CONNECTION_QUANTITY' using errcode = '22023';
    end if;
    v_before := jsonb_build_object('basis', v_basis, 'inventory', public.pos_connection_inventory_basis_v1(v_old),
      'mappingId', v_parent.id, 'version', v_parent.mapping_version, 'managedUnit', v_parent.connection_managed_unit,
      'kegId', v_keg.id, 'kegRevision', v_keg.updated_at);
    if v_kind = 'direct' then
      with metric(alias, unit, factor) as (values ('g','g',1), ('gr','g',1), ('kg','g',1000),
        ('ml','ml',1), ('l','ml',1000), ('lít','ml',1000), ('lit','ml',1000))
      select m.unit, m.factor, p.unit, p.factor into v_managed_metric, v_managed_factor, v_pack_metric, v_pack_factor
        from (values (1)) seed(n)
        left join metric m on m.alias=lower(normalize(btrim(v_new.unit)))
        left join metric p on p.alias=lower(normalize(btrim(v_new.package_content_unit)));
      if v_managed_metric is not null and v_pack_metric is not null and v_new.package_content_quantity > 0
        and (v_managed_metric <> v_pack_metric or v_managed_factor <> v_pack_factor*v_new.package_content_quantity) then
        raise exception 'POS_CONNECTION_INVALID' using errcode = '22023';
      end if;
      if v_unit = lower(btrim(v_new.unit)) then
        v_numerator := v_quantity;
        v_divisor := 1;
      else
        v_pack := v_new.package_content_quantity;
        v_pack_unit := lower(btrim(v_new.package_content_unit));
        v_source_unit := case when v_unit='l' then 'ml' when v_unit='kg' then 'g' else v_unit end;
        if v_pack is null or v_pack <= 0 or v_pack_unit is null or v_pack_unit not in ('ml','g')
          or v_source_unit is distinct from v_pack_unit then
          raise exception 'POS_CONNECTION_INVALID' using errcode = '22023';
        end if;
        v_source := v_quantity * case when v_unit in ('l','kg') then 1000 else 1 end;
        v_numerator := v_source;
        v_divisor := v_pack;
      end if;
      -- Match the column before comparing or writing. Quotient/remainder keeps
      -- the half-up decision exact even when numeric division would round a near tie.
      v_multiplier := (div(v_numerator*10000,v_divisor) +
        case when mod(v_numerator*10000,v_divisor)*2 >= v_divisor then 1 else 0 end) * 0.0001;
      if v_multiplier <= 0 or v_multiplier > 99999999.9999 or v_source > 9007199254740991 then
        raise exception 'POS_CONNECTION_QUANTITY' using errcode = '22023';
      end if;
      v_changed := row(v_new.id,v_multiplier,v_source,v_source_unit,v_pack,v_pack_unit, v_new.unit)
        is distinct from row(v_parent.inventory_item_id,v_parent.quantity_multiplier,v_parent.source_quantity,v_parent.source_unit,
          v_parent.source_package_content_quantity,v_parent.source_package_content_unit,coalesce(v_parent.connection_managed_unit,v_old.unit));
      if v_changed then
        update public.pos_item_mappings set inventory_item_id=v_new.id, quantity_multiplier=v_multiplier,
          source_quantity=v_source,source_unit=v_source_unit,source_package_content_quantity=v_pack,source_package_content_unit=v_pack_unit,
          connection_managed_unit=v_new.unit,mapping_version=mapping_version+1,updated_by=v_actor,updated_at=clock_timestamp()
          where id=v_parent.id returning * into v_parent;
        if row(v_parent.quantity_multiplier,v_parent.source_quantity,v_parent.source_unit,
          v_parent.source_package_content_quantity,v_parent.source_package_content_unit,v_parent.connection_managed_unit)
          is distinct from row(v_multiplier,v_source,v_source_unit,v_pack,v_pack_unit,v_new.unit) then
          raise exception 'POS_CONNECTION_QUANTITY' using errcode = '22023';
        end if;
      end if;
    else
      if lower(btrim(v_old.unit)) <> 'keg' or lower(btrim(v_new.unit)) <> 'keg' or v_unit <> 'ml'
        or lower(btrim(v_new.package_content_unit)) is distinct from 'ml'
        or v_new.package_content_quantity is null or v_new.package_content_quantity <= 0
        or lower(btrim(v_old.package_content_unit)) is distinct from 'ml'
        or v_old.package_content_quantity is null or v_old.package_content_quantity <= 0 then
        raise exception 'POS_CONNECTION_INVALID' using errcode = '22023';
      end if;
      v_changed := row(v_new.id,v_quantity,v_new.package_content_quantity) is distinct from
        row(v_keg.inventory_item_id,v_keg.quantity_per_pos_unit,coalesce(v_keg.connection_package_quantity,v_old.package_content_quantity));
      if v_changed then
        update public.inventory_keg_tracking_mappings set inventory_item_id=v_new.id,quantity_per_pos_unit=v_quantity,
          connection_package_quantity=v_new.package_content_quantity,
          updated_by=v_actor,updated_at=greatest(clock_timestamp(),updated_at+interval '1 microsecond')
          where id=v_keg.id returning * into v_keg;
        update public.pos_item_mappings set mapping_version=mapping_version+1,updated_by=v_actor,updated_at=clock_timestamp()
          where id=v_parent.id returning * into v_parent;
      end if;
    end if;
    v_result := jsonb_build_object('changed',v_changed,'version',v_parent.mapping_version,
      'kegRevision',v_keg.updated_at,'multiplier',v_parent.quantity_multiplier,
      'sourceQuantity',v_parent.source_quantity,'sourceUnit',v_parent.source_unit,
      'pack',v_parent.source_package_content_quantity,'packUnit',v_parent.source_package_content_unit);
  end if;
  -- Store even no-op acknowledgements for request identity. Only changed rows
  -- carry a before-image and count as configuration audit events.
  insert into public.pos_connection_requests(request_id,actor_id,actor_username,request,previous,result)
    values(p_request_id,p_actor_id,v_actor,p_change,case when (v_result->>'changed')::boolean then v_before else '{}'::jsonb end,v_result);
  return v_result;
end $$;
revoke all on function public.pos_save_existing_connection_v1(bigint,uuid,jsonb) from public, anon, authenticated, service_role;
grant execute on function public.pos_save_existing_connection_v1(bigint,uuid,jsonb) to service_role;

commit;
