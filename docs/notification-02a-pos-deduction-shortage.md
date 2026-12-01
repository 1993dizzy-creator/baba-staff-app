# BABA-NOTIFICATION-02A(-FINAL) — POS stock-shortage (재고 미차감) notifications

Status: code on main. **Production DB not applied** (GPT review + Owner approval → GPT applies, in order):

1. `supabase/migrations/20261201163831_notification_open_occurrences_v1.sql` (02-A; kept unchanged, no longer called by the app)
2. `supabase/migrations/20261201170428_notification_pos_shortage_recovery_v1.sql` (02-A-FINAL; required)

Until (2) is applied the deduction cron runs exactly as before and the writer creates/resolves nothing.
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

1. **State read** (1 RPC, read-only) `notification_occurrence_state_v1`: for each marker / cleared receipt the open
   occurrence, the newest occurrence and whether the policy was enabled during [detected − 2 min, detected + 2 min]
   (policy_audit history, DB side); plus a random sample of open events whose receipt is not a candidate this run.
2. **Verification read** (existing unified preview, one batch, only when something is due) of the receipts' CURRENT
   deduction state, taken after step 1 — so every occurrence id from step 1 is older than the evidence (no clock involved).
3. **Create** when: marker present, no open event, no occurrence since the detection (− margin), policy enabled at the
   detection, and the receipt is still in that hold (shortage hold, or still waiting to be re-applied for an execute-time
   shortage). Applied / canceled / nothing to move / paused / other hold → stale detection, nothing created.
4. **Resolve** an occurrence id from step 1 only when the verification shows `no_op` (applied or nothing to move):
   reason `deduction_applied` (stock movement exists) or `deduction_not_required`. `notification_resolve_v1` id contract
   unchanged (an earlier occurrence returns `already_resolved`, a recurrence is never touched).

Not reached within the budget/caps → still recoverable: the marker keeps the create due, the open event stays in the sweep.
State/verification failure or timeout → nothing created or resolved this run.

Manual apply (admin unified execute): `after()` runs the same writer for applied / already-processed receipts (verified,
no sweep). If it never runs: the receipt is still a cron candidate (terminal next run) or the sweep resolves it.

## Isolation and load

- Notification work never throws into the loop and never changes deduction results or receipt writes (tested with throw /
  timeout / missing function / throwing writer). Per-call RPC timeout = min(5 s, remaining budget).
- Receipt queue: same calls as before (candidate read adds 2 columns; finalize returns its row and may carry the marker).
  Before migration (2): one failed candidate read per process per 30 min, then the old column list.
- Notification RPCs per run: 1 state read always (sweep), + 1 upsert per due create, + 1 resolve per due resolve.
  Verification read only when a create/resolve is due. Notification DB writes only on create / resolve.

Tests: `tests/notifications-pos-shortage-db.test.mjs`, `tests/notifications-pos-shortage-cron.test.mjs`.
