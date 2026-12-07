-- ============================================================================
-- One-off repair: cart pull Steps B-D never ran from 2026-07-27 (9b2fe9a4) until
-- fix/audit-actor-gaps. pg.unsafe('set_config; INSERT ... RETURNING') returned
-- [set_config rows, insert rows], so the pull read the wrong array:
--   - Step B (line items) and C (totals) failed, but backfillMissingCartOrderItems
--     repaired both on the same run. Money is NOT affected.
--   - Step D (ORDER_RECEIVED timeline event) failed: about 11,004 cart orders on
--     prod have none. The UI shows a synthetic event, so only the stored audit
--     trail is missing.
--   - Every pulled cart was treated as skipped and tagged ALREADY_PULLED /
--     DUPLICATE_CART_ORDER / DUPLICATE_ORDER / DUPLICATE_FOLLOW_UP in
--     cart_abandonments.skip_reason.
--
-- Run AFTER fix/audit-actor-gaps is deployed. Part 1 is read-only. Part 2 is one
-- transaction: check the counts it prints, then COMMIT (or ROLLBACK).
-- ============================================================================

-- ── Part 1: counts (read only) ──────────────────────────────────────────────
SELECT 'cart orders missing ORDER_RECEIVED' AS what, count(*)
FROM cart_orders co
WHERE co.created_at >= '2026-07-27'
  AND NOT EXISTS (SELECT 1 FROM cart_order_timeline_events e
                  WHERE e.cart_order_id = co.id AND e.event_type = 'ORDER_RECEIVED')
UNION ALL
SELECT 'pulled carts wrongly skip-tagged by the same run', count(*)
FROM cart_abandonments ca
JOIN cart_orders co ON co.source_cart_id = ca.id
WHERE ca.skip_reason IN ('ALREADY_PULLED', 'DUPLICATE_CART_ORDER', 'DUPLICATE_ORDER', 'DUPLICATE_FOLLOW_UP')
  AND co.created_at >= '2026-07-27'
  -- tagged by the pull that created the cart order (same run), not earlier
  AND ca.skip_tagged_at BETWEEN co.created_at - interval '5 minutes' AND co.created_at + interval '5 minutes';

-- ── Part 2: repair (one transaction) ────────────────────────────────────────
BEGIN;
SELECT set_config('yannis.current_user_id', '00000000-0000-0000-0000-000000000002', true);

INSERT INTO cart_order_timeline_events (
  id, cart_order_id, event_type, actor_name, description, metadata, branch_id, created_at
)
SELECT
  uuidv7(), co.id, 'ORDER_RECEIVED', 'System',
  'Cart order created from abandoned cart.',
  jsonb_build_object('sourceCartId', co.source_cart_id, 'backfilled', '2026-12 cart pull repair'),
  co.servicing_branch_id,
  co.created_at
FROM cart_orders co
WHERE co.created_at >= '2026-07-27'
  AND NOT EXISTS (SELECT 1 FROM cart_order_timeline_events e
                  WHERE e.cart_order_id = co.id AND e.event_type = 'ORDER_RECEIVED');

UPDATE cart_abandonments ca
SET skip_reason = NULL, skip_tagged_at = NULL
FROM cart_orders co
WHERE co.source_cart_id = ca.id
  AND ca.skip_reason IN ('ALREADY_PULLED', 'DUPLICATE_CART_ORDER', 'DUPLICATE_ORDER', 'DUPLICATE_FOLLOW_UP')
  AND co.created_at >= '2026-07-27'
  AND ca.skip_tagged_at BETWEEN co.created_at - interval '5 minutes' AND co.created_at + interval '5 minutes';

-- Check the two row counts above match Part 1, then:
-- COMMIT;   (or ROLLBACK;)
