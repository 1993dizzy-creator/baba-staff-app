begin;

revoke all privileges on sequence public.store_holiday_official_reviews_id_seq
  from public, anon, authenticated, service_role;
grant usage on sequence public.store_holiday_official_reviews_id_seq to service_role;

commit;
