-- BABA-NOTIFICATION-11-B2-SAVE-FIX. Follows 20261224065000 (applied, unchanged).
--
-- extra_work_candidate returns the minute rate (double precision) inside jsonb. The database runs with
-- extra_float_digits = 0, so that conversion keeps 15 digits only: 35,000 / 60 = 583.3333333333334 became
-- 583.333333333333. extra_work_same compares the rate exactly, so with such a rate every decision was refused
-- as "changed" and a decided record still counted as work. With 1 the conversion is exact in both directions.
--
-- Only this function's own setting: its text, the rule, the comparison (still exact, no tolerance), owner and
-- grants are unchanged, and nothing is set for the database, a role or the caller's session. No row is touched.
-- A later "create or replace" of this function must repeat the setting.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '60s';

alter function notification_private.extra_work_candidate(bigint) set extra_float_digits = 1;

commit;
