-- ============================================================================
-- CART ORDER MB CREDIT: SIZING (READ ONLY)
--
-- Two bugs in how cart orders were credited to media buyers (fixed on branch
-- fix/cart-order-mb-credit):
--   1. The boot backfill had a "Pass 2" that gave unattributed cart orders a
--      RANDOM campaign + MB from the cart order's branch. Signature: the cart
--      order's campaign_id differs from its source cart's campaign_id (or the
--      source cart has no campaign), and/or its MB differs from the source
--      cart's MB (the cart's own MB, else its campaign's MB).
--   2. Carts saved without an MB (backup form) became cart orders with NULL MB;
--      if they graduated, the orders copy kept NULL forever.
--
-- Every statement is a SELECT. Nothing is written. No phone numbers.
-- Money is grouped by currency and never summed across currencies.
-- Run: PGOPTIONS='-c default_transaction_read_only=on' psql "$URL" -f <this file>
-- ============================================================================


-- ── Q1. Cart orders that look randomly re-attributed (Pass 2 signature) ─────
-- By month of cart order creation since 2026-06-01, split delivered/remitted
-- vs other, with delivered revenue in the order's own currency.
SELECT
  to_char(date_trunc('month', co.created_at), 'YYYY-MM')                 AS month,
  co.currency_code,
  CASE WHEN co.status IN ('DELIVERED', 'REMITTED') THEN 'delivered/remitted' ELSE 'other' END AS bucket,
  count(*)                                                                AS cart_orders,
  count(*) FILTER (WHERE ca.id IS NULL OR ca.campaign_id IS NULL)         AS source_cart_no_campaign,
  count(*) FILTER (WHERE co.campaign_id IS DISTINCT FROM ca.campaign_id)  AS campaign_differs,
  count(*) FILTER (
    WHERE co.media_buyer_id IS DISTINCT FROM COALESCE(ca.media_buyer_id, src.media_buyer_id)
  )                                                                       AS mb_differs,
  count(*) FILTER (WHERE co.graduated_order_id IS NOT NULL)               AS graduated,
  COALESCE(sum(co.total_amount) FILTER (WHERE co.status IN ('DELIVERED', 'REMITTED')), 0) AS delivered_revenue
FROM cart_orders co
LEFT JOIN cart_abandonments ca ON ca.id = co.source_cart_id
LEFT JOIN campaigns src        ON src.id = ca.campaign_id
WHERE co.created_at >= '2026-06-01'
  AND co.deleted_at IS NULL
  AND (
    ca.id IS NULL
    OR ca.campaign_id IS NULL
    OR co.campaign_id IS DISTINCT FROM ca.campaign_id
    OR co.media_buyer_id IS DISTINCT FROM COALESCE(ca.media_buyer_id, src.media_buyer_id)
  )
GROUP BY 1, 2, 3
ORDER BY 1, 2, 3;


-- ── Q2. Cart orders with NULL MB whose campaign has an MB (bug 2) ───────────
-- "Campaign" = the cart order's campaign, else its source cart's campaign.
SELECT
  to_char(date_trunc('month', co.created_at), 'YYYY-MM')                 AS month,
  co.currency_code,
  CASE WHEN co.status IN ('DELIVERED', 'REMITTED') THEN 'delivered/remitted' ELSE 'other' END AS bucket,
  count(*)                                                                AS null_mb_cart_orders,
  count(*) FILTER (WHERE co.graduated_order_id IS NOT NULL)               AS graduated,
  COALESCE(sum(co.total_amount) FILTER (WHERE co.status IN ('DELIVERED', 'REMITTED')), 0) AS delivered_revenue
FROM cart_orders co
LEFT JOIN cart_abandonments ca ON ca.id = co.source_cart_id
LEFT JOIN campaigns c          ON c.id = COALESCE(co.campaign_id, ca.campaign_id)
WHERE co.created_at >= '2026-06-01'
  AND co.deleted_at IS NULL
  AND co.media_buyer_id IS NULL
  AND c.media_buyer_id IS NOT NULL
GROUP BY 1, 2, 3
ORDER BY 1, 2, 3;


-- ── Q3. Graduated orders (orders copy of a cart order) with NULL MB ─────────
-- whose campaign (order's, else the cart order's, else the source cart's) has an MB.
SELECT
  to_char(date_trunc('month', o.created_at), 'YYYY-MM')                  AS month,
  o.currency_code,
  CASE WHEN o.status IN ('DELIVERED', 'REMITTED') THEN 'delivered/remitted' ELSE 'other' END AS bucket,
  count(*)                                                                AS null_mb_graduated_orders,
  count(*) FILTER (WHERE co.media_buyer_id IS NOT NULL)                   AS cart_order_has_mb,
  COALESCE(sum(o.total_amount) FILTER (WHERE o.status IN ('DELIVERED', 'REMITTED')), 0) AS delivered_revenue
FROM orders o
JOIN cart_orders co            ON co.id = o.source_cart_order_id
LEFT JOIN cart_abandonments ca ON ca.id = co.source_cart_id
LEFT JOIN campaigns c          ON c.id = COALESCE(o.campaign_id, co.campaign_id, ca.campaign_id)
WHERE o.created_at >= '2026-06-01'
  AND o.deleted_at IS NULL
  AND o.media_buyer_id IS NULL
  AND c.media_buyer_id IS NOT NULL
GROUP BY 1, 2, 3
ORDER BY 1, 2, 3;


-- ── Q4. Graduated orders whose MB differs from their cart order's MB ────────
-- (credit that would move if the cart order was re-attributed after graduation)
SELECT
  to_char(date_trunc('month', o.created_at), 'YYYY-MM')                  AS month,
  o.currency_code,
  count(*)                                                                AS graduated_orders,
  COALESCE(sum(o.total_amount) FILTER (WHERE o.status IN ('DELIVERED', 'REMITTED')), 0) AS delivered_revenue
FROM orders o
JOIN cart_orders co ON co.id = o.source_cart_order_id
WHERE o.created_at >= '2026-06-01'
  AND o.deleted_at IS NULL
  AND o.media_buyer_id IS DISTINCT FROM co.media_buyer_id
GROUP BY 1, 2
ORDER BY 1, 2;
