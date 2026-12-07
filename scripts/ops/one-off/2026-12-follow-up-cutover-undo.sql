-- Undo for migration 0372 (follow-up orders moved into all_orders).
--
-- Run in ONE transaction, with the API stopped, then deploy a build that has
-- release A (it works on both structures) and restart:
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -1 -f scripts/ops/one-off/2026-12-follow-up-cutover-undo.sql
--
-- It puts back the separate follow-up tables FROM THE CURRENT DATA, so nothing
-- written since the move is lost:
--   * not graduated                 -> back into follow_up_orders (same id; a row
--                                      0372 renumbered gets its old id and number
--                                      back), items and events with it, then
--                                      removed from all_orders
--   * a pair from the move          -> the old follow-up row is restored with the
--                                      surviving row's current values (what the old
--                                      mirror did); the surviving row stays in
--                                      orders as the graduated copy
--   * graduated in place after move -> gets a new follow_up_orders row (new id)
--                                      that points at it, as the old graduation did
-- A graduation blocked as a duplicate keeps pointing at the other order.
-- The column all_orders.graduation_blocked_by_id stays (empty, harmless; 0372
-- adds it IF NOT EXISTS). The 0372 bookkeeping row is removed so it can run again.
-- Cart orders (0371) are not touched.

SET LOCAL lock_timeout = '10s';
SELECT set_config('yannis.current_user_id', '00000000-0000-0000-0000-000000000002', true);

DO $$ BEGIN
  IF to_regclass('public.follow_up_orders_legacy') IS NULL THEN
    RAISE EXCEPTION 'undo 0372: follow_up_orders_legacy not found, nothing to undo';
  END IF;
END $$;

LOCK TABLE all_orders IN SHARE ROW EXCLUSIVE MODE;

-- ── 1. Views and their triggers go; legacy tables get their names back ───────
DROP VIEW follow_up_order_timeline_events;
DROP VIEW follow_up_order_items;
DROP VIEW follow_up_orders;
DROP FUNCTION IF EXISTS yannis_follow_up_orders_view_write();
DROP FUNCTION IF EXISTS yannis_follow_up_order_items_view_write();
DROP FUNCTION IF EXISTS yannis_follow_up_order_timeline_events_view_write();

DROP TRIGGER trg_follow_up_orders_legacy_read_only ON follow_up_orders_legacy;
DROP TRIGGER trg_follow_up_order_items_legacy_read_only ON follow_up_order_items_legacy;
DROP TRIGGER trg_follow_up_order_timeline_events_legacy_read_only ON follow_up_order_timeline_events_legacy;
-- yannis_legacy_read_only() stays: the cart legacy tables (0371) use it.

ALTER TABLE follow_up_orders_legacy RENAME TO follow_up_orders;
ALTER TABLE follow_up_order_items_legacy RENAME TO follow_up_order_items;
ALTER TABLE follow_up_order_timeline_events_legacy RENAME TO follow_up_order_timeline_events;
DO $$ BEGIN
  IF to_regclass('public.follow_up_orders_legacy_history') IS NOT NULL THEN
    ALTER TABLE follow_up_orders_legacy_history RENAME TO follow_up_orders_history;
  END IF;
  IF to_regclass('public.follow_up_order_items_legacy_history') IS NOT NULL THEN
    ALTER TABLE follow_up_order_items_legacy_history RENAME TO follow_up_order_items_history;
  END IF;
END $$;

-- ── 2. Which row goes where ──────────────────────────────────────────────────
CREATE TEMP TABLE _u_rows ON COMMIT DROP AS
SELECT a.id AS row_id,
  CASE
    WHEN m.kind = 'pair' THEN m.follow_up_id                 -- pair from the move
    WHEN m.kind = 'renumbered' THEN m.follow_up_id           -- old id back
    WHEN a.graduated_at IS NULL THEN a.id                    -- not graduated: same id
    ELSE uuidv7()                                            -- graduated in place
  END AS fu_id,
  CASE
    WHEN m.kind = 'pair' THEN 'pair'
    WHEN a.graduated_at IS NULL THEN 'fu'
    ELSE 'in_place'
  END AS kind,
  CASE WHEN m.kind = 'renumbered' THEN m.old_order_number END AS old_number
FROM all_orders a
LEFT JOIN cutover_0372_follow_up_ids m ON m.row_id = a.id
WHERE a.pipeline = 'follow_up';
CREATE UNIQUE INDEX ON _u_rows (row_id);
CREATE UNIQUE INDEX ON _u_rows (fu_id);

-- any id that now names a moved row -> the follow-up id it had
CREATE TEMP TABLE _u_back ON COMMIT DROP AS
SELECT row_id, fu_id FROM _u_rows WHERE row_id <> fu_id AND kind <> 'in_place';
CREATE UNIQUE INDEX ON _u_back (row_id);

-- ── 3. follow_up_orders from the current rows ────────────────────────────────
DO $$
DECLARE _cols text; _vals text; _set text;
BEGIN
  SELECT string_agg(quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position),
         string_agg(CASE c.column_name
           WHEN 'duplicate_of_id' THEN 'coalesce((SELECT b.fu_id FROM _u_back b WHERE b.row_id = a.duplicate_of_id), a.duplicate_of_id)'
           -- a pair's follow-up row keeps its own number (the copy has another)
           WHEN 'order_number' THEN 'coalesce(r.old_number, (SELECT l.order_number FROM follow_up_orders l WHERE l.id = r.fu_id AND r.kind = ''pair''), a.order_number)'
           ELSE 'a.' || quote_ident(c.column_name) END, ', ' ORDER BY c.ordinal_position),
         string_agg(format('%I = EXCLUDED.%I', c.column_name, c.column_name), ', ' ORDER BY c.ordinal_position)
    INTO _cols, _vals, _set
  FROM information_schema.columns c
  JOIN information_schema.columns x
    ON x.table_schema = 'public' AND x.table_name = 'all_orders' AND x.column_name = c.column_name
   AND x.udt_name = c.udt_name
  WHERE c.table_schema = 'public' AND c.table_name = 'follow_up_orders'
    AND c.column_name NOT IN ('id', 'status', 'modified_by', 'graduated_order_id', 'source_order_id', 'valid_from', 'valid_to');

  EXECUTE format($q$
    INSERT INTO follow_up_orders (id, %s, status, source_order_id, graduated_order_id)
    SELECT r.fu_id, %s, a.status::text, a.follow_up_source_order_id,
      CASE
        WHEN r.kind <> 'fu' THEN a.id
        WHEN a.graduation_blocked_by_id IS NOT NULL
          THEN coalesce((SELECT b.fu_id FROM _u_back b WHERE b.row_id = a.graduation_blocked_by_id), a.graduation_blocked_by_id)
      END
    FROM _u_rows r
    JOIN all_orders a ON a.id = r.row_id
    ON CONFLICT (id) DO UPDATE SET %s, status = EXCLUDED.status, source_order_id = EXCLUDED.source_order_id,
      graduated_order_id = EXCLUDED.graduated_order_id
  $q$, _cols, _vals, _set);
END $$;

-- Graduated in place: the row becomes an ordinary graduated copy of its new follow-up row.
UPDATE all_orders a SET source_follow_up_order_id = r.fu_id
FROM _u_rows r WHERE r.row_id = a.id AND r.kind = 'in_place';

-- ── 4. Items and events ──────────────────────────────────────────────────────
DELETE FROM follow_up_order_items fi USING _u_rows r WHERE fi.follow_up_order_id = r.fu_id;
INSERT INTO follow_up_order_items (id, follow_up_order_id, product_id, quantity, unit_price, offer_label, batch_id, created_at, updated_at)
SELECT CASE WHEN r.kind = 'fu' AND NOT EXISTS (SELECT 1 FROM follow_up_order_items x WHERE x.id = i.id) THEN i.id ELSE uuidv7() END,
  r.fu_id, i.product_id, i.quantity, i.unit_price, i.offer_label, i.batch_id, i.created_at, i.updated_at
FROM order_items i JOIN _u_rows r ON r.row_id = i.order_id;

-- Events: every event of a not-graduated row goes back; graduated rows keep
-- theirs and their follow-up row gets the ones it does not have yet.
INSERT INTO follow_up_order_timeline_events (id, follow_up_order_id, event_type, actor_id, actor_name, description, metadata, branch_id, created_at)
SELECT CASE WHEN r.kind = 'fu' AND NOT EXISTS (SELECT 1 FROM follow_up_order_timeline_events x WHERE x.id = e.id) THEN e.id ELSE uuidv7() END,
  r.fu_id, e.event_type::text, e.actor_id, e.actor_name, e.description, e.metadata, e.branch_id, e.created_at
FROM order_timeline_events e JOIN _u_rows r ON r.row_id = e.order_id
WHERE NOT EXISTS (
  SELECT 1 FROM follow_up_order_timeline_events x
  WHERE x.follow_up_order_id = r.fu_id AND x.event_type = e.event_type::text
    AND x.created_at = e.created_at AND x.description IS NOT DISTINCT FROM e.description
);

-- ── 5. Links back ────────────────────────────────────────────────────────────
UPDATE cart_abandonments ab SET duplicate_of_follow_up_order_id = b.fu_id
FROM _u_back b WHERE ab.duplicate_of_follow_up_order_id = b.row_id;
UPDATE invoices i SET order_id = r.fu_id
FROM _u_rows r WHERE r.kind = 'fu' AND r.row_id <> r.fu_id AND i.order_id = r.row_id;

-- ── 6. Not-graduated rows leave all_orders; the rest become funnel rows ─────
DELETE FROM order_timeline_events e USING _u_rows r WHERE e.order_id = r.row_id AND r.kind = 'fu';
DELETE FROM order_items i USING _u_rows r WHERE i.order_id = r.row_id AND r.kind = 'fu';
DELETE FROM all_orders a USING _u_rows r WHERE a.id = r.row_id AND r.kind = 'fu';

UPDATE all_orders a SET pipeline = 'funnel', graduated_at = NULL, graduation_blocked_by_id = NULL
FROM _u_rows r WHERE r.row_id = a.id AND r.kind IN ('pair', 'in_place');

-- ── 7. Checks ────────────────────────────────────────────────────────────────
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM all_orders WHERE pipeline = 'follow_up') THEN
    RAISE EXCEPTION 'undo 0372 check: follow-up rows left in all_orders';
  END IF;
  IF EXISTS (SELECT 1 FROM follow_up_orders f JOIN all_orders o ON o.id = f.graduated_order_id
             WHERE o.source_follow_up_order_id IS DISTINCT FROM f.id AND o.pipeline = 'funnel'
               AND o.is_follow_up AND o.order_source = 'graduated_follow_up'
               AND EXISTS (SELECT 1 FROM _u_rows r WHERE r.row_id = o.id)) THEN
    RAISE EXCEPTION 'undo 0372 check: a graduated copy does not point back at its follow-up order';
  END IF;
  IF (SELECT count(*) FROM follow_up_orders) < (SELECT count(*) FROM _u_rows) THEN
    RAISE EXCEPTION 'undo 0372 check: follow-up rows missing';
  END IF;
END $$;

DROP TABLE cutover_0372_follow_up_ids;
DELETE FROM _yannis_applied_migrations WHERE filename = '0372_follow_up_orders_into_all_orders.sql';
