-- Undo for migration 0371 (cart orders moved into all_orders).
--
-- Run in ONE transaction, with the API stopped, then deploy a build that has
-- release A (it works on both structures) and restart:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f scripts/ops/one-off/2026-12-cart-cutover-undo.sql
--
-- It puts back the separate cart tables FROM THE CURRENT DATA, so nothing
-- written since the move is lost:
--   * a cart row not graduated     -> back into cart_orders (same id), items and
--                                     events with it, then removed from all_orders
--   * a pair from the move          -> the old cart row is restored, it takes the
--                                     surviving row's current status / values (what
--                                     the old mirror did); the surviving row stays
--                                     in orders as the graduated copy
--   * graduated in place after move -> gets a new cart_orders row (new id) that
--                                     points at it, as the old graduation did
-- CONVERTED rows that became DELETED go back to CONVERTED if still deleted.
-- Finally the 0371 bookkeeping row is removed so the migration can run again.

SET LOCAL lock_timeout = '10s';
SELECT set_config('yannis.current_user_id', '00000000-0000-0000-0000-000000000002', true);

DO $$ BEGIN
  IF to_regclass('public.cart_orders_legacy') IS NULL THEN
    RAISE EXCEPTION 'undo 0371: cart_orders_legacy not found, nothing to undo';
  END IF;
END $$;

LOCK TABLE all_orders IN SHARE ROW EXCLUSIVE MODE;

-- ── 1. Views and their triggers go; legacy tables get their names back ───────
DROP VIEW cart_order_timeline_events;
DROP VIEW cart_order_items;
DROP VIEW cart_orders;
DROP FUNCTION IF EXISTS yannis_cart_orders_view_write();
DROP FUNCTION IF EXISTS yannis_cart_order_items_view_write();
DROP FUNCTION IF EXISTS yannis_cart_order_timeline_events_view_write();

DROP TRIGGER trg_cart_orders_legacy_read_only ON cart_orders_legacy;
DROP TRIGGER trg_cart_order_items_legacy_read_only ON cart_order_items_legacy;
DROP TRIGGER trg_cart_order_timeline_events_legacy_read_only ON cart_order_timeline_events_legacy;
DROP FUNCTION yannis_legacy_read_only();

ALTER TABLE cart_orders_legacy RENAME TO cart_orders;
ALTER TABLE cart_orders_legacy_history RENAME TO cart_orders_history;
ALTER TABLE cart_order_items_legacy RENAME TO cart_order_items;
ALTER TABLE cart_order_items_legacy_history RENAME TO cart_order_items_history;
ALTER TABLE cart_order_timeline_events_legacy RENAME TO cart_order_timeline_events;

-- ── 2. Which row goes where ──────────────────────────────────────────────────
CREATE TEMP TABLE _u_rows ON COMMIT DROP AS
SELECT a.id AS row_id,
  CASE
    WHEN p.copy_id IS NOT NULL THEN p.cart_id                 -- pair from the move
    WHEN a.graduated_at IS NULL THEN a.id                     -- not graduated: same id
    ELSE uuidv7()                                             -- graduated in place
  END AS cart_id,
  CASE
    WHEN p.copy_id IS NOT NULL THEN 'pair'
    WHEN a.graduated_at IS NULL THEN 'cart'
    ELSE 'in_place'
  END AS kind
FROM all_orders a
LEFT JOIN cutover_0371_cart_pairs p ON p.copy_id = a.id
WHERE a.pipeline = 'cart';
CREATE UNIQUE INDEX ON _u_rows (row_id);
CREATE UNIQUE INDEX ON _u_rows (cart_id);

-- ── 3. cart_orders from the current rows ─────────────────────────────────────
DO $$
DECLARE _cols text; _vals text; _set text;
BEGIN
  -- Columns cart_orders and all_orders share with the same type.
  SELECT string_agg(quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position),
         string_agg(CASE c.column_name
           WHEN 'duplicate_of_id' THEN 'coalesce((SELECT r2.cart_id FROM _u_rows r2 WHERE r2.row_id = a.duplicate_of_id AND r2.kind = ''cart''), a.duplicate_of_id)'
           -- 0371 gave CONVERTED rows a deleted_at; going back to CONVERTED takes the old one back.
           WHEN 'deleted_at' THEN 'CASE WHEN a.status::text = ''DELETED'' AND old.status = ''CONVERTED'' THEN old.deleted_at ELSE a.deleted_at END'
           -- a pair's cart row keeps its own number (the copy has another)
           WHEN 'order_number' THEN 'CASE WHEN r.kind = ''pair'' THEN old.order_number ELSE a.order_number END'
           ELSE 'a.' || quote_ident(c.column_name) END, ', ' ORDER BY c.ordinal_position),
         string_agg(format('%I = EXCLUDED.%I', c.column_name, c.column_name), ', ' ORDER BY c.ordinal_position)
    INTO _cols, _vals, _set
  FROM information_schema.columns c
  JOIN information_schema.columns x
    ON x.table_schema = 'public' AND x.table_name = 'all_orders' AND x.column_name = c.column_name
   AND x.udt_name = c.udt_name
  WHERE c.table_schema = 'public' AND c.table_name = 'cart_orders'
    AND c.column_name NOT IN ('id', 'status', 'modified_by', 'graduated_order_id', 'valid_from', 'valid_to');

  EXECUTE format($q$
    INSERT INTO cart_orders (id, %s, status, graduated_order_id)
    SELECT r.cart_id, %s,
      CASE
        WHEN a.status::text = 'DELETED' AND old.status = 'CONVERTED' THEN 'CONVERTED'
        ELSE a.status::text
      END,
      CASE WHEN r.kind = 'cart' THEN NULL ELSE a.id END
    FROM _u_rows r
    JOIN all_orders a ON a.id = r.row_id
    LEFT JOIN cart_orders old ON old.id = r.cart_id
    ON CONFLICT (id) DO UPDATE SET %s, status = EXCLUDED.status, graduated_order_id = EXCLUDED.graduated_order_id
  $q$, _cols, _vals, _set);
END $$;

-- Graduated in place: the row becomes an ordinary graduated copy of its new cart row.
UPDATE all_orders a SET source_cart_order_id = r.cart_id
FROM _u_rows r WHERE r.row_id = a.id AND r.kind = 'in_place';

-- ── 4. Items and events ──────────────────────────────────────────────────────
-- Not-graduated rows: move theirs back (same ids).
DELETE FROM cart_order_items ci USING _u_rows r WHERE ci.cart_order_id = r.cart_id AND r.kind = 'cart';
INSERT INTO cart_order_items (id, cart_order_id, product_id, quantity, unit_price, offer_label, batch_id, created_at, updated_at)
SELECT i.id, r.cart_id, i.product_id, i.quantity, i.unit_price, i.offer_label, i.batch_id, i.created_at, i.updated_at
FROM order_items i JOIN _u_rows r ON r.row_id = i.order_id AND r.kind = 'cart';

-- Graduated rows keep theirs; the cart row gets a copy (new ids), replacing the old set.
DELETE FROM cart_order_items ci USING _u_rows r WHERE ci.cart_order_id = r.cart_id AND r.kind IN ('pair', 'in_place');
INSERT INTO cart_order_items (id, cart_order_id, product_id, quantity, unit_price, offer_label, batch_id, created_at, updated_at)
SELECT uuidv7(), r.cart_id, i.product_id, i.quantity, i.unit_price, i.offer_label, i.batch_id, i.created_at, i.updated_at
FROM order_items i JOIN _u_rows r ON r.row_id = i.order_id AND r.kind IN ('pair', 'in_place');

-- Events: every event of a not-graduated row goes back; graduated rows keep theirs
-- and their cart row gets the ones it does not have yet.
INSERT INTO cart_order_timeline_events (id, cart_order_id, event_type, actor_id, actor_name, description, metadata, branch_id, created_at)
SELECT CASE WHEN r.kind = 'cart' THEN e.id ELSE uuidv7() END, r.cart_id, e.event_type::text,
  e.actor_id, e.actor_name, e.description, e.metadata, e.branch_id, e.created_at
FROM order_timeline_events e JOIN _u_rows r ON r.row_id = e.order_id
WHERE NOT EXISTS (
  SELECT 1 FROM cart_order_timeline_events x
  WHERE x.id = e.id
     OR (x.cart_order_id = r.cart_id AND x.event_type = e.event_type::text
         AND x.created_at = e.created_at AND x.description IS NOT DISTINCT FROM e.description)
);

-- ── 5. Links back ────────────────────────────────────────────────────────────
UPDATE cart_abandonments ab SET duplicate_of_cart_order_id = p.cart_id
FROM cutover_0371_cart_pairs p WHERE ab.duplicate_of_cart_order_id = p.copy_id;

-- ── 6. Not-graduated rows leave all_orders; the rest become funnel rows ─────
DELETE FROM order_timeline_events e USING _u_rows r WHERE e.order_id = r.row_id AND r.kind = 'cart';
DELETE FROM order_items i USING _u_rows r WHERE i.order_id = r.row_id AND r.kind = 'cart';
DELETE FROM all_orders a USING _u_rows r WHERE a.id = r.row_id AND r.kind = 'cart';

UPDATE all_orders a SET pipeline = 'funnel', graduated_at = NULL
FROM _u_rows r WHERE r.row_id = a.id AND r.kind IN ('pair', 'in_place');

-- ── 7. Checks ────────────────────────────────────────────────────────────────
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM all_orders WHERE pipeline = 'cart') THEN
    RAISE EXCEPTION 'undo 0371 check: cart rows left in all_orders';
  END IF;
  IF EXISTS (SELECT 1 FROM cart_orders c WHERE c.graduated_order_id IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = c.graduated_order_id)) THEN
    RAISE EXCEPTION 'undo 0371 check: a graduated cart order has no orders row';
  END IF;
  IF (SELECT count(*) FROM cart_orders) < (SELECT count(*) FROM _u_rows) THEN
    RAISE EXCEPTION 'undo 0371 check: cart rows missing';
  END IF;
END $$;

DROP TABLE cutover_0371_cart_pairs;
DELETE FROM _yannis_applied_migrations WHERE filename = '0371_cart_orders_into_all_orders.sql';
