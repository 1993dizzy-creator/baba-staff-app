-- BABA-DB-PERF-06-A. NOT APPLIED: production apply needs separate approval.
--
-- GET /api/admin/ledger/payables reads every non-cancelled payable in pages ordered by
-- created_at desc, id. No index has that order, so each page joined, converted to JSON and sorted
-- all ~2,900 rows, and the later pages spilled the sort to temporary files (work_mem 2184kB).
-- With this index a page stops at its last row and nothing is sorted.
--
-- Plain, not partial on status: PostgREST binds the status as a parameter, so a reusable (generic)
-- plan could not prove a partial predicate. Rows, order, amounts and all existing indexes are unchanged.
--
-- Transactional on purpose: the table is ~280 kB, so the write-blocking SHARE lock is held only for
-- the short build. If a writer is holding the table, give up after 5s instead of queueing others.
-- The app does not depend on this index; before/after deployment order does not matter.
-- Rollback: drop index public.ledger_payables_created_id_idx;
begin;
set local lock_timeout = '5s';
create index ledger_payables_created_id_idx on public.ledger_payables (created_at desc, id);
commit;
