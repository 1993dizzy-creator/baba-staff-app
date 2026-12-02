# BABA-NOTIFICATION-02A(-FINAL, -FINAL-2, -FINAL-3) — POS stock-shortage (재고 미차감) notifications

Status: code on main. **Production DB not applied** (GPT review + Owner approval → GPT applies, in order):

1. `supabase/migrations/20261201163831_notification_open_occurrences_v1.sql` (02-A; kept unchanged, no longer called by the app)
2. `supabase/migrations/20261201170428_notification_pos_shortage_recovery_v1.sql` (02-A-FINAL; required, unchanged)
3. `supabase/migrations/20261202092131_notification_occurrence_state_v2.sql` (02-A-FINAL-2; required: adds
   `notification_occurrence_state_v2`, drops the v1 function created by (2), which nothing calls any more)

Until (2) is applied the deduction cron runs exactly as before and the writer creates/resolves nothing; until (3) is
applied the writer's state read reports `not_installed` and it creates/resolves nothing (markers keep everything due).
The type policy (`inventory.pos_deduction_pending`) stays OFF; this stage does not enable it.

## Scope

Only receipts held back by an **actual stock shortage**: unified preview `stockShortage` (raw `insufficient_stock`, not
executable, no paused / processing-error gate) or execute-time `insufficient_stock_after_reversal` /
`not_ready:insufficient_stock`. Recipe / mapping / reprocess-gate / paused / error holds create nothing.

## Event

dedupe `receipt:<pos_sales_receipts.id>:stock`, severity warning, KO/VI title, body = the receipt's **own** business date,
ref no, up to 3 items (required / current / shortage + products), then
`재고를 확인하고 입고 또는 재고차감 확인 화면에서 처리해 주세요.` /
`Vui lòng kiểm tra tồn kho và xử lý bằng cách nhập hàng hoặc tại màn hình kiểm tra trừ kho.`
(no promise of an automatic retry: P0/P0-B may route a later-date restock to review).
href `/admin/sales/receipts?businessDate=<date>&receiptId=<id>`: the receipts screen loads that business date and opens
that receipt once. Lock screen: generic `POS 재고 미차감` only.

Note: the receipts screen/API allows owner/master/manager; the type ceiling (01-A seed) also allows leader. A leader
selected by the policy would receive the event but cannot open the screen (Owner decision; not changed here).

## Durable recovery state

Existing records cannot tell "create failed" from "held while the policy was OFF" or "held before 02-A" (all are just a
shortage `pending_status` without an event). So 02-A-FINAL adds one nullable column:
`pos_sales_receipts.inventory_deduction_shortage_detected_at` — written **only inside the cron's existing conditional
finalize UPDATE** (first detection = set, same hold = untouched, any other state incl. terminal = cleared). No extra
receipt write, no index, no default (catalog-only ALTER). Receipts held before the column have no marker → never back-filled.

## Per cron run (after every receipt is settled; budget 8 s, ≤20 creates, ≤30 resolves, sweep ≤30, verify ≤100)

1. **State read** (1 RPC, read-only) `notification_occurrence_state_v2`: for each marker / terminal / cleared receipt the
   OPEN occurrence (index `notifications_open_event_unique`), and whether the policy stayed enabled from
   [detected − 2 min] up to now (policy_audit history, DB side); plus a random sample of open events whose receipt is not a
   candidate this run.
2. **Create** when: marker present, no open occurrence, policy enabled since the detection, and the recorded hold is
   still current (FINAL-3, production RPC contract). A successful manual deduction —
   `apply_sales_inventory_deduction_batch`, `reprocess_modified_sales_inventory_deduction_receipt`,
   `rollback_canceled_sales_inventory_deduction_receipt` — does **not** write `pos_sales_receipts` (their only receipt
   UPDATE is the P0 `stock_check_boundary_requires_review` conflict path); it sets a `pos_inventory_deduction_receipts`
   row to `status = 'applied'` (a preview-batch row may exist earlier as `ready`). So "still current" =
   - the receipt row carries exactly the `updated_at` the cron's finalize returned (trigger `now()`; moves on POS edits
     and later cron finalizes), the same marker and a shortage status, **and**
   - the receipt has no applied workflow row that the cron's own preview did not see (ids from the rows that preview
     already fetched; set comparison, no clock, no reliance on row id order).
   Two indexed reads in parallel (receipt PK; `pos_inventory_deduction_receipts_receipt_idx`) before the creates.
   04A-FINAL: the create passes the marker as the business fact time (`notification_upsert_v2` `occurredAt`), so a
   create recovered after a store-wide / INV push OFF period makes the in-app event but queues no push
   (docs/notification-04a-push-scope.md).
   Not current → not created this run (`staleDetection`); the marker keeps it, the next run's preview decides from the
   deduction history (a deducted receipt becomes terminal and the marker is cleared). Display data comes from the same
   run's preview.
3. **Race re-check**: the same two reads after the creates. A deduction that succeeded (or a receipt write) in between —
   e.g. a manual deduction whose `after()` looked before the event existed — has its new occurrence re-verified (step 5)
   and resolved when nothing is left to deduct. No row lock, no transaction spans a notification call, nothing waits on
   Web Push.
4. **Resolve without a read**: an open occurrence of a receipt the cron itself finalized as terminal this run, when the
   occurrence's `first_observed_at` is strictly older than that write's `updated_at` (same DB clock). Reason
   `deduction_applied` (active stock movement) or `deduction_not_required`.
5. **Verification read** (existing unified preview, one batch) only for sweep / manual-apply / raced / not-provably-older
   occurrences, taken after step 1; resolve only on `no_op`. Aborted at the budget: the preview checks the abort signal
   between its phases and pages, so no further query is issued after the timeout.

**Occurrence rule (FINAL-2, no clock tolerance).** Only this writer resolves, and only on evidence that the receipt needs
no further deduction, so a resolved occurrence means its hold ended: a hold recorded after that is a real recurrence and
is notified, however soon it comes (FINAL's "newest occurrence ≥ detected − 2 min" rule blocked recurrences within 2
minutes and is removed). The same hold never creates twice: its occurrence stays OPEN until such evidence, and concurrent
writers converge on the open-event unique key. Holds detected while the policy was OFF, or that existed during any OFF
period since their detection, are never sent later; unmarked (pre-02-A) holds are never back-filled.

Not reached within the budget/caps → still recoverable: the marker keeps the create due, the open event stays in the sweep.
State failure / freshness-read failure / verification failure or timeout → nothing created or resolved on that basis.

Manual apply (admin unified execute): `after()` runs the same writer for applied / already-processed receipts (verified,
no sweep). If it never runs: the receipt is still a cron candidate (terminal next run) or the sweep resolves it.

## Isolation and load

- Notification work never throws into the loop and never changes deduction results or receipt writes (tested with throw /
  timeout / missing function / throwing writer). Per-call RPC timeout = min(5 s, remaining budget).
- Receipt queue: same calls as before (candidate read adds 2 columns; finalize returns its row and may carry the marker).
  Before migration (2): one failed candidate read per process per 30 min, then the old column list.
- Notification RPCs per run: 1 state read always (sweep), + 1 upsert per due create, + 1 resolve per due resolve.
  Freshness reads: 0 without a create, else 2 × (receipt PK read ∥ applied-workflow read) before / after the creates
  (production plan: index scan on `pos_inventory_deduction_receipts_receipt_idx`; 1,583 workflow rows, ≤57 per receipt).
  Verification preview: 0 for creates and for the cron's own terminal resolutions; 1 batch only for sweep / manual /
  raced occurrences. One preview ≈ 18 PostgREST requests at current catalog size (mapping validation 4, raw preview ~10,
  unified 4; products 351, active mappings 223, recipes 6, keg mappings 10, inventory 587 → single pages), the same cost
  as one receipt of the cron loop, which already runs one preview per candidate (≤200 per run).
- State RPC plan (PGlite, 30,050 history rows): v1 newest-occurrence lookup = backward `notifications_pkey` scan,
  30,050 rows filtered for a key without history, per key (200 keys: 1,241 ms); v2 = index scan on
  `notifications_open_event_unique` per key, sweep = same index + sort of the open rows (200 keys + sweep 30: ~10 ms).
  No new index.

Tests: `tests/notifications-pos-shortage-db.test.mjs`, `tests/notifications-pos-shortage-cron.test.mjs`.
