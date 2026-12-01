# BABA-NOTIFICATION-02A — POS stock-shortage (재고 미차감) notifications

Status: code on main. **Production DB not applied**: `supabase/migrations/20261201163831_notification_open_occurrences_v1.sql`
(GPT review + Owner approval → GPT applies). Until then the writer creates and resolves nothing (see below).
The type policy (`inventory.pos_deduction_pending`) stays OFF; this stage does not enable it.

## Scope

Only receipts held back by an **actual stock shortage**. Recipe / mapping / reprocess-gate
(`pos_reprocess_migration_required`) / processing-error / paused holds are not shortages and create nothing.
No back-fill: receipts that were already in a shortage hold before deploy (or before the policy is turned on) do not
get an event until their state changes and the shortage is detected again.

Shortage signals (structured, not text matching):

- unified preview `stockShortage` = raw preview status `insufficient_stock`, not executable, no paused / processing-error gate;
  `stockShortageItems` = per inventory item: required (this receipt), current, shortage, POS product names;
- execute-time `needs_check` with `insufficient_stock_after_reversal` (modified-receipt reprocess) or `not_ready:insufficient_stock`.

## Event

| Field | Value |
|---|---|
| dedupe key | `receipt:<pos_sales_receipts.id>:stock` (amounts / fingerprint never split an event) |
| severity | warning |
| title | `재고 부족으로 POS 영수증 미차감` / `Hóa đơn POS chưa trừ kho do thiếu hàng` |
| body (KO/VI) | receipt's **own** business date + ref no, up to 3 items (required / current / shortage + products), "입고 후 자동 재차감" note. No internal error text. |
| href | `/admin/sales/receipts?businessDate=<receipt date>&receiptId=<id>` (existing receipt / deduction review screen) |
| subject | `pos_receipt` / id |
| push | existing 01-B queue; lock screen shows only the generic type text `POS 재고 미차감` |

Recipients, ceiling (owner/master/manager/leader), per-type in-app/push switches, inactive/no-login blocking: unchanged 01-A/01-B DB rules.

## Create (deduction cron, `lib/sales/sales-deduction-cron-shared.ts`)

1. The candidate query also reads the previous `inventory_deduction_pending_status` (same query).
2. `finalizeDeductionCandidate` keeps its conditional write (`updated_at` + not paused) and now returns the written row
   (`id, business_date, updated_at`) in the same request. **No row = no fact** (another run or an edit won).
3. First detection = confirmed write, shortage now, previous status was not a shortage. Repeat observations call nothing.
4. After the whole loop: one batched read `notification_open_occurrences_v1`; create only keys without an open
   occurrence (`notification_upsert_v1`, one immediate retry on failure — safe because of the open-event unique key).

## Resolve

Only with positive evidence that the deduction is no longer needed:

- cron: a confirmed **terminal** write (applied / already processed / terminal no-op, incl. cancel rollback);
- manual: admin unified execute result `applied` / `already_processed` (scheduled with `after()`; response unchanged).

Reason `deduction_applied`, or `deduction_not_required` for a cancel rollback / nothing to move. The occurrence id comes
from the lookup; an occurrence first observed **after** the confirmation is skipped, and `notification_resolve_v1`
keeps its id contract (`already_resolved` for an earlier occurrence). Lookup failure, timeout or a receipt missing from
the candidate list never resolves. Read state is never touched. A later shortage after resolution = new occurrence.

## Isolation and load

- Notification work runs after every receipt is settled, never throws into the loop; DB/API/push failure leaves
  deduction results and receipt writes identical (tested with throw / timeout / missing function / throwing writer).
- No new cron, polling, snapshot or full receipt scan. Receipt queue calls are unchanged (same count; one extra column
  read, the finalize returns its row).
- Notification RPCs per cron run: 0 when nothing is new or terminal; otherwise 1 lookup + 1 upsert per first detection
  + 1 resolve per cleared open event. Notification DB writes only on create / resolve.
- Lookup migration missing → `not_installed`: nothing created or resolved (no event without its resolve path).

Tests: `tests/notifications-pos-shortage-db.test.mjs`, `tests/notifications-pos-shortage-cron.test.mjs`.
