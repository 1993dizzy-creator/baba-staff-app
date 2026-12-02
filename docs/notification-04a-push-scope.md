# BABA-NOTIFICATION-04A(-FINAL) — store-wide and per-area business push switches

Status: code on main. **Production DB not applied** (GPT review of the GitHub SQL + Owner approval → GPT applies):

- `supabase/migrations/20261202114632_notification_push_scope_policy_v1.sql`

Depends only on 01-A `20261126124217` and 01-B `20261128073109` (both applied). Independent of the 02-A
migrations and of the two receipt custom-item migrations `20261202100205` / `20261202104547` (all applied in
production; schema_migrations checked 2026-12-02): it touches only `notification_private` plus the push enqueue
trigger function and `notification_push_claim_v1`, and adds `notification_upsert_v2`.

File name: the Supabase CLI `migration new` was refused by the local policy hook in this session; the file was
created by hand with the CLI's format (UTC `YYYYMMDDHHMMSS_name.sql`) in the formal path.

This stage adds no business notification type and enables nothing. Both existing types stay
`enabled = false`, `push_enabled = false` (the migration does not touch `notification_private.policies`).

## Layers

A business Web Push is queued and sent only when **all** of these allow it:

1. store-wide business push (`push_scopes` row `ALL`),
2. the type's area switch (`push_scopes` row of the area in `type_push_areas`),
3. the existing per-type policy: `enabled`, `push_enabled`, rules (role / part / people), access ceiling,
4. the existing recipient, device and session gates (subscription active/unexpired, device not moved, account active).

Upper switches are separate rows. Turning one OFF never writes a per-type policy; turning it ON restores exactly
what was saved underneath. Initial state: every scope ON (behavior = per-type policy, i.e. unchanged).

In-app notifications are independent: list, unread count, read, resolve and the push click
(`notification_push_open_v1`, which accepts in-app visibility) are unchanged. Device test pushes (01B-TEST) do not
use the queue and are not affected.

## Fixed areas

`SALES` 매출·POS, `LEDGER` 장부·자금·카드정산, `INV` 재고·입고·Keg, `PARTNER` 거래처·결제조건, `PAYROLL` 급여·지급,
`ATT` 근태·휴무, `STAFF` 직원관리·계약·레벨, `BAR` BAR·키핑, `STORE` 매장 통합설정, `AUTH` 보안·인증·API.

These are the Notion function areas, not `types.domain` (the 9 technical domains are kept). Mapping:
`attendance.leave_request_pending → ATT`, `inventory.pos_deduction_pending → INV`. A follow-up stage that adds a
type must also insert its `type_push_areas` row in the same migration. No row = never pushed (fail closed); an
unknown area or `ALL` cannot be stored (FK + check). The app constant `NOTIFICATION_TYPE_AREAS` only groups the
settings screen while 04A is not applied (a test asserts it equals the DB seed).

## No retroactive push (OFF → ON)

Every ON→OFF transition increments the scope's `off_generation`. A delivery stores the generations of `ALL` and of its
area at enqueue (`scope_all_generation`, `scope_area_code`, `scope_area_generation`; NULL for rows queued before 04A =
generation 0). The claim sends a row only while both scopes are ON **with the same generations** (otherwise
`skipped / push_scope_off`). So pending rows, retry back-offs and rows of a sender that died are never sent after an
OFF, even once ON again. Exact under concurrency: an enqueue that read the scope before the OFF committed stored the
older generation; one that reads after it sees OFF and queues nothing. Saving a switch does not update the queue:
stale rows are closed lazily by the existing bounded claim (same partial-index scans, same batch caps).

Limit (inherent, reported): a row already claimed (`sending`) before the OFF committed is in its sender's hands and
may still be sent (claim age ≤ 20 s, send ≤ 12 s); a message already accepted by the push service cannot be recalled.
No lock is held across the network call; saving a switch locks only its own scope row and never waits for a claim.

## Delayed business events (04A-FINAL)

Generations protect rows queued **before** an OFF. A writer may also create an event long **after** the business fact
(02-A recovers a failed / deferred create from its persisted marker): queued after an OFF → ON cycle, it would get the
new generation and push a fact that happened while push was OFF. FINAL closes this inside the same (still unapplied)
migration file, so 04A can never be applied without it:

- Common contract: `notifications.occurred_at` = business fact time from the writer's **persisted source evidence**,
  passed via `notification_upsert_v2(type, key, payload, occurredAt)` (service_role only; a future value is clamped to
  now; `infinity` refused). NULL = the fact is the creation itself (`notification_upsert_v1` unchanged; every 01-A
  writer). `first_observed_at` keeps its meaning (creation); TTL (1 h from creation), dedupe, re-observation (never
  changes `occurred_at`) and resolution are unchanged.
- 02-A passes `occurredAt = pos_sales_receipts.inventory_deduction_shortage_detected_at` (the marker the run re-read
  unchanged just before the create). Future writers pass their own persisted evidence (e.g. a request's created time).
- Enqueue (atomic, the event's transaction): with `occurred_at` set, `push_scopes_steady_since(area, occurred_at)`
  requires no `push_scope_audit` row for `ALL` or the area after `occurred_at − 2 min` (the 02-A app/DB clock
  margin; index `push_scope_audit_scope_time_idx`). Both ON now + any change in the window ⇒ an OFF period existed. The
  event, its recipients, in-app list / read / resolve follow the business policy as before.
  A change committed after the enqueue's snapshot is still stopped at the claim by the generations.
- Conservative edge: a fact within 2 minutes of a switch change is not pushed (in-app only).
- Reads only the push history (`push_scope_audit`), never the business occurrence history (`policy_audit`).
- App before 04A is applied: `notification_upsert_v2` is missing → the writer falls back to v1 (one failed call per
  process per 30 min). Without 04A there are no upper switches, so there is nothing to guard.

### Fact time required per type (04A-FINAL-2)

The guard must not depend on which RPC the app calls: a process that cached "v2 missing" before the migration (or
any other v1 caller) creates events with `occurred_at = NULL`, which `push_scopes_steady_since` accepts.

- `type_push_areas.requires_occurred_at` (default `false`): `true` = the type's events may be created after the fact,
  so the enqueue queues a push **only** with `occurred_at` set. Seeded `true` for `inventory.pos_deduction_pending`;
  `false` for `attendance.leave_request_pending` and every real-time type (unchanged behavior).
- Such an event created via v1 (or v2 with a NULL time) is created, deduped, listed, read and resolved exactly as
  before; it only queues no push (fail closed). A follow-up delayed type sets the flag in the migration that maps it.
- The 30-minute "v2 missing" cache therefore costs at most push delivery for the delayed type during the first
  ≤ 30 min after the migration (policy OFF today); safety never depends on its expiry. Kept for now by Owner
  decision; removed in 04A-CLEANUP (all callers on v2, real-time with `occurredAt = NULL`, then a migration drops
  v1) after v2 is applied and verified in production.

Per-type `push_enabled` keeps its 01-B behavior (current-value gate at claim); it is not changed here.

## Administration and audit

- `notification_push_scope_list_v1(actor)`: scopes, type→area (null = unmapped), last 20 push-scope audit rows.
- `notification_push_scope_update_v1(actor, scope, expectedRevision, pushEnabled)`: owner/master only
  (`is_policy_admin`: active, login-enabled, `users.role` owner/master), optimistic revision (`version_conflict`
  with `latestRevision`), a save that changes nothing writes nothing (`changed: false`).
- `push_scope_audit` (append-only): before/after `{pushEnabled, offGeneration, revision}`, actor, time. Kept apart
  from `policy_audit` (business occurrence policy history used by 02-A `policy_enabled_throughout`).
- New tables: RLS on, no policies, every privilege revoked from public/anon/authenticated/service_role; RPCs
  service_role only; security definer with `search_path = pg_catalog, public`.

Routes: settings `GET /api/admin/notification-settings` adds `pushScopes` (one extra RPC in parallel, owner/master
only); `PUT /api/admin/notification-settings/push-scope {scope, expectedRevision, pushEnabled}` (owner/master, 1 RPC).

## Settings UI (`/admin/settings/store` → 알림설정)

Store-wide switch, then the 10 area cards (icon, name, `업무 알림 n개` / `등록된 알림 없음`, area switch), folded by
default; opening an area shows the existing type cards (occurrence policy, in-app, push, roles/parts/people,
preview). A type whose own push is ON but stopped by an upper switch shows "전체/영역 Push 꺼짐으로 일시 중지"
(its own setting unchanged). Switches always show the saved server state; failures and revision conflicts say so
and reload the actual state. Without the 04A DB the switches are disabled with a pending notice and nothing is
shown as applied; type settings keep working.

## Load

- Enqueue (event creation only): 3 joins on tiny tables (11 scopes, 1 mapping row per type) per statement.
- Claim: 3 primary-key lookups per claimed row; queue scans unchanged (native PostgreSQL plans with 10k / 100k
  finished rows re-run with 04A: partial indexes only, no seq scan, no sort spill).
- Settings: +1 RPC per settings load, 1 RPC per switch save. No polling, cron, or per-notification policy read
  added; the 120 s header poll is unchanged.

## Required before 02-B (not changed here)

POS shortage (`inventory.pos_deduction_pending`) type ceiling includes leader (01-A seed), but the receipts
screen/API (`/admin/sales/receipts`) allows owner/master/manager only. A leader selected by the policy would receive
the event and could not open it. 02-B must resolve this (Owner decision: narrow the recipients or open the screen)
before the type is enabled. The type policy stays OFF.

Tests: `tests/notifications-push-scope-db.test.mjs`, `-api`, `-browser`, `-concurrency` (FINAL: delayed creates racing
switch changes on real PostgreSQL), `tests/notifications-pos-shortage-cron.test.mjs` (02-A recovery after ALL / INV
OFF → ON: in-app event, no push row);
`BABA_NOTIFICATION_WITH_04A=1` re-runs `notifications-push-db`, `-push-concurrency`, `-push-plan` on top of 04A.
