# One orders table (plan, 2026-12-07)

## Goal
One physical table for every order: funnel, cart and follow-up. A cart or
follow-up sale is ONE row for its whole life (no graduation copy). Pages, URLs,
numbers and workflows stay the same for users.

Why: today 2,717 sales exist twice (1,855 cart copies, 862 follow-up copies).
Every strip, report and dashboard must remember which copy to skip, and the
copies drift (about 150 pairs disagree on status, total or items). Most
strip-vs-table bugs come from this.

## Prod today (read-only checks, 2026-12-07)
| | rows | items | timeline events |
|---|---|---|---|
| orders | 75,348 | | |
| cart_orders | 14,873 | 14,884 | 85,712 |
| follow_up_orders | 37,480 | 37,478 | 262,999 |

- `cart_orders` and `follow_up_orders` have the same columns as `orders` plus 4
  each (cart: source_cart_id, routing_rule_id, routing_team_id,
  graduated_order_id; follow-up: follow_up_rule_id, routing_team_id,
  source_order_id, graduated_order_id). Their `status` is text, orders uses the
  enum. Items and timeline tables have identical columns.
- Money and stock only ever point at `orders` rows: `delivery_remittance_orders`,
  stock movements, ledger, `call_logs` all FK to `orders`. A cart/follow-up sale
  reaches money only through its copy.
- IDs stored without FK: `invoices.order_id` (2,959 cart + 1,631 follow-up ids),
  `cart_abandonments.duplicate_of_cart_order_id / _follow_up_order_id`,
  `automation_jobs.order_id` (0 pipeline ids), `stock_movements.reference_id`
  (0 pipeline ids).
- Order numbers come from one sequence: no clashes except the 20 rows below and
  1 follow-up whose copy reused its number (they merge into one row anyway).
- Code: `orders` is referenced about 2,100 times in 38 API files; cart/follow-up
  tables are written in about 90 places in 7 files.
- DB objects bound to `orders`: materialized views `mv_order_pipeline`,
  `mv_profit_summary`; trigger function `yannis_capture_history_insert_orders`.

## Design
1. The physical table becomes `all_orders` (history: `all_orders_history`), with
   two new columns:
   - `pipeline` text NOT NULL: `funnel` | `cart` | `follow_up`.
   - `graduated_at` timestamptz: when a cart/follow-up sale would have been copied
     into orders under the old model (null = never).
   Plus the 4 pipeline columns above (source_cart_id, routing_rule_id,
   follow_up_rule_id, routing_team_id); `follow_up_orders.source_order_id` maps
   to the existing `orders.follow_up_source_order_id`.
2. `orders` becomes a VIEW: `SELECT * FROM all_orders WHERE pipeline = 'funnel'
   OR graduated_at IS NOT NULL`. That is exactly today's content of `orders`
   (funnel rows + graduated copies), so the ~2,100 existing reads and writes see
   the same rows. Verified locally: insert with defaults, update, delete,
   RETURNING, FOR UPDATE, ON CONFLICT and history capture all work through the
   view, and lookups use the base table's indexes.
3. `cart_orders` / `follow_up_orders` become read-only VIEWs over `all_orders`
   (`pipeline = 'cart'` / `'follow_up'`) with the old column names and `status`
   as text, so every read keeps working. Their writes (about 90 sites, 7 files)
   move to `all_orders` in the same release.
4. Items and timeline events move into `order_items` / `order_timeline_events`;
   `cart_order_items` etc. become views the same way.
5. Graduation stops copying: reaching the graduation point sets `graduated_at` on
   the same row. The status "mirror" code goes away.
6. Existing pairs (pipeline row + copy) become ONE row: the copy's row survives
   (remittances, stock, ledger, calls point at it) with `pipeline` set and the
   pipeline row's CS history merged in. `source_cart_order_id` /
   `source_follow_up_order_id` keep the old id; old links redirect by it;
   invoices and cart_abandonments references are re-pointed.
7. After the switch, numbers are identical by construction (same rows behind
   every name). Then, page by page under the parity tests, the double-counting
   code is removed (`excludeGraduated`, `excludeCartGraduated`, cross-table
   sums) and pages read `all_orders` by pipeline. Finally the views are dropped.

## Phases (each its own PR, each shippable alone)
| # | What | Risk | Undo |
|---|---|---|---|
| 0 | Data cleanup: resolve drifted pairs and orphans (list below) with owner/accountant sign-off | data | per-row script |
| 1 | Add columns to `orders` + history + named function. No behaviour change | low | drop columns |
| 2 | Rename to `all_orders`, `orders` view, recreate the 2 MVs. Numbers identical | medium (one short lock) | rename back |
| 3 | Cart cutover: move cart rows/items/events, merge 1,855 pairs, `cart_orders` view, cart writes + graduation on `all_orders` | high | restore script from legacy tables |
| 4 | Follow-up cutover: same for 37,480 rows / 862 pairs | high | same |
| 5 | Remove double counting page by page; pages read by pipeline | medium | per page |
| 6 | Drop legacy tables and views after 30 days | low | backup |

Old tables are renamed `*_legacy` at cutover (read-only), not dropped, until phase 6.

### Phase 3 as built (cart cutover)
Two releases, deployed separately (migrations run while the old build still serves):
- **Release A (code, + 0370 enum values):** works on both structures; detects the move by `cart_orders_legacy` (`apps/api/src/cart-orders/cart-merge-mode.ts`). After the move: graduation marks the row (`graduated_order_id = own id` sets `graduated_at`), no copy, no mirror; a skipped graduation is DELETED (no CONVERTED on orders); old cart ids redirect via `cartOrders.resolveId`. Must be live on prod before release B.
- **Release B (0371):** pairs: the copy row survives (FK target of remittances/stock/GL). Copy values win when it has a remittance, stock movement or ORDER_RETRACKED; otherwise the cart values win if they differ (prod 2026-12-07: 1,820 pairs, 1,793 copy wins, 0 cart wins, 27 identical). Other 13,058 cart rows move with the same id, hidden from `orders` (`pipeline='cart'`, `graduated_at` NULL); CONVERTED (1) becomes DELETED with a note. Items/events move with their ids. Old tables become read-only `*_legacy`; `cart_orders`, `cart_order_items`, `cart_order_timeline_events` become views with INSTEAD OF triggers, so cart code keeps working. `cutover_0371_cart_pairs` keeps old cart id -> row. Final checks (row counts, values of every moved row, fingerprint of every `orders` row and column, view columns = legacy columns) roll the whole migration back on any mismatch.
- **Tests:** `scripts/ops/one-off/cart-cutover-test/run.sh <base> <scratch>` (fixtures C1-C8, 22 checks); `undo-test.sh` (move, writes after the move, undo, 13 checks, re-apply). All integration specs before vs after 0371: same results.
- **Undo:** `scripts/ops/one-off/2026-12-cart-cutover-undo.sql` rebuilds the cart tables from the CURRENT rows (nothing written after the move is lost), API stopped, release A still deployed.

- **Deployed 2026-12-07 22:12 UTC** (A and B in one deploy, which worked because 0371 ran before the API started). Cart page numbers for the 1,822 pairs now show the surviving row's order number; search by the old cart number works from phase 4 release A.

### Phase 4 as built (follow-up cutover)
Same two-release pattern. **Release A must be live on prod before release B.**
- **Release A (code only):** works on both structures; detects the move by `follow_up_orders_legacy` (`isFollowUpMerged`, `cart-merge-mode.ts`). After the move: graduation marks the row in place (`graduateInPlace`: `graduated_at`, `order_source='graduated_follow_up'`, `is_follow_up`, `is_delivered_follow_up`), no copy, no mirror; deleting a graduated row reverses its delivery on that row; the remittance mirror and the phone-hash fallback skip non-funnel rows (they would mark the customer's other follow-ups REMITTED); the duplicate cleanup never pairs a follow-up row with its own source order; old follow-up ids and numbers resolve via `cutover_0372_follow_up_ids`. Assigning a closer to a follow-up order no longer moves CONFIRMED+ back to CS_ASSIGNED (prod: 2 pairs drifted that way). The stock cutoff for late graduations lives in `apps/api/src/orders/graduation-stock-cutoff.ts`. Spec: `follow-up-merged-mode.integration.spec.ts` (7 tests, both structures).
- **Release B (0372):** pairs (prod 863): the copy row survives and ALWAYS keeps its values, items and markers (839 copies hold money/retrack, 22 identical, 2 drifted by the reassignment bug); only the follow-up-only columns are filled, plus the missing source-order link on 1 copy. 20 unpaired follow-up rows whose id or number already exists in `all_orders` (all deleted, Jun 11-12) get a new id and number (timeline note; old number kept in `cutover_0372_follow_up_ids`). A graduation blocked as a duplicate (prod 4) keeps pointing at the other order in `all_orders.graduation_blocked_by_id` (unique, as before). 7,261 events naming a deleted branch move with `branch_id` NULL and the old id in metadata. Invoices (1,631) and cart_abandonments links on moved ids are re-pointed. Views `follow_up_orders`, `follow_up_order_items`, `follow_up_order_timeline_events` with INSTEAD OF triggers; old tables read-only `*_legacy`. Final checks roll everything back on any mismatch; the `orders` fingerprint must be identical except the 1 filled source link.
- **Rehearsal on a laptop copy of prod (2026-12-07 22:43 UTC dump):** 0372 took 9.1 s. 406/448 page numbers identical; the 42 that changed are follow-up page / CEO follow-up strip / team follow-up strip / logistics numbers for the 45 drifted pairs, now showing the copy's real status (CONFIRMED +45, REMITTED -28, DELIVERED -8, CS_ENGAGED -6, CS_ASSIGNED -3). Funnel, totals, marketing, cart unchanged. Undo took 117 s: all 37,514 rows back with the same ids, numbers and graduation links, no events lost; only the 78 drifted pairs differ (they take the copy's values, like the old mirror).
- **Tests:** `scripts/ops/one-off/follow-up-cutover-test/run.sh <base> <scratch>` (25 checks); `undo-test.sh` (14 checks, re-apply). Logistics still lists a follow-up pair twice (copy + view row) until phase 5, as before the move.
- **Undo:** `scripts/ops/one-off/2026-12-follow-up-cutover-undo.sql`, API stopped, release A still deployed.

- **Deployed 2026-12-07 23:51 UTC** (A and B in one deploy at low traffic). Old build served ~2.5 min after the move: 0 stray copies, 0 legacy writes, 0 remits.

### Phase 5 as built (double counting)
Audit 2026-12-08 on prod: every strip and total (CEO, HoCS, Team Analysis, marketing, payroll recovery) already counts each order once. They skip graduated copies by markers (`order_source` 'online' / 'graduated_follow_up', `is_follow_up`) and add cart/follow-up deliveries from the pipeline views. The markers agree with `pipeline` on every row except ~70 legacy funnel rows (36 unlinked 'online' copies, 31 old `is_follow_up` funnel rows, none delivered).
- **The one real double count: unified Logistics list and status counts** (`listUnifiedLogisticsOrders`, `getUnifiedLogisticsStatusCounts`). They union `orders` with `cart_orders` and `follow_up_orders`; a graduated cart/follow-up order is in both, so 2,589 orders were listed twice (1,824 cart, 765 follow-up): 48,098 rows for 45,509 orders. Fix: the `orders` leg takes `pipeline = 'funnel'` only; graduated cart/follow-up orders show once, under the Cart / Follow-Up badge. Prod after the fix: 45,509 rows = 45,509 orders (Funnel 41,814, Cart 2,302, Follow-up 1,393; REMITTED 31,417 -> 28,978, CONFIRMED 14,395 -> 14,307, DELIVERED 1,734 -> 1,672). Spec: `logistics-unified-once.integration.spec.ts`.
- Not done (no number changes, only cleanup): replacing the marker filters (`excludeGraduated`, `excludeCartGraduated`, `isCartGraduatedCopy`) with `pipeline`. Would move the ~70 legacy rows; do it with phase 6 if wanted.
- Phase 6 (drop `*_legacy` tables, cutover maps after links are re-pointed) not before 2027-01-07.

## Data to resolve before cutover (phase 0)
- D1 Drifted pairs: cart 53 status / 22 total / 22 items / 7 servicing branch;
  follow-up 45 status / 6 total / 25 items. Mostly pipeline row REMITTED or
  DELIVERED while the copy is CONFIRMED (mirror skipped: value hold, old bugs).
  15 cart rows are DELETED while their copy is live (6 REMITTED, 9 CONFIRMED).
  Rule proposed: the copy wins on money (total, items) when it has a remittance
  or stock movement; status takes the furthest lifecycle step that money
  confirms; everything else goes on a review sheet for CS/accounts. No guessing
  on money.
- D2 20 rows share the same id and number in cart_orders and follow_up_orders
  (same customer, all DELETED, 2026-06-11/12): keep the cart one, the
  follow-up one gets a new id and number.
- D3 36 cart copies with no link to a cart order; 2 delivered cart orders with
  no copy; 4 follow-ups whose `graduated_order_id` points at a normal edge-form
  order.

## Test plan
1. **Compatibility suite** (phase 2): run every API integration spec plus the
   parity spec against a DB where `orders` is the view. Must pass unchanged.
2. **Migration script tests**: synthetic fixtures for every case above (plain
   rows, pairs, drifted pairs, shared ids, orphans, deleted rows, invoices,
   cart_abandonments links), assert row counts, money totals, item quantities,
   event counts and every FK before vs after; then run the script twice
   (idempotent) and the undo script (exact restore).
3. **Prod dry run** (read-only): the script in report mode prints what it would
   move/merge/re-point and every anomaly. Must match this document.
4. **Rehearsal on a clone of prod** (Cloud SQL clone):
   - snapshot every number: each strip, list total, report and dashboard
     figure for several date ranges, branches and roles (scripted through the
     same tRPC calls);
   - run the migration, time it, snapshot again: must be identical except the
     rows resolved in phase 0;
   - run the undo script, snapshot again: must equal the first snapshot;
   - click through the main pages on the clone.
5. **Cutover runbook**: low-traffic window, cart/follow-up crons paused, order
   intake untouched (edge worker + QStash buffer cover the short lock), backup
   right before, verification queries right after, undo ready.

## Never
- Never change the order intake path (`orders.create`, edge worker) behaviour.
- Never move money links off the copy row.
- Never drop a legacy table before phase 6.
