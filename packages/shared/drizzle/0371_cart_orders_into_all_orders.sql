-- Migration 0371: one orders table, phase 3: cart orders move into all_orders (2026-12-07).
--
-- Plan: .claude/docs/one-orders-table-plan.md. Needs 0369 (orders view over
-- all_orders) and the release-A code that reads cart orders from the merged
-- structure once `cart_orders_legacy` exists.
--
-- What happens (one transaction, all or nothing):
--  1. Pairs: a cart order that graduated has a copy in orders (same sale twice).
--     The COPY row survives (remittances, stock, ledger, calls point at it) and
--     becomes the cart row: pipeline 'cart', graduated_at set, cart-only columns
--     filled. The copy's values stay, because after delivery the copy is where
--     finance works (prod: almost every status gap is a finance retrack on the
--     copy that never reached the cart row). Only when the copy has NO money
--     (no remittance, no stock movement) and NO retrack do the cart row's
--     status / total / branch / CS / deletion / items win, since CS changed it last.
--     Cart events not already on the copy are added to it.
--  2. Every other cart order is inserted into all_orders with the SAME id,
--     pipeline 'cart', graduated_at NULL: invisible in the `orders` view, exactly
--     as today. Its items and events move with the same ids.
--     The one 'CONVERTED' cart order (graduation skipped as a duplicate) becomes
--     DELETED with a timeline note: orders have no CONVERTED status.
--  3. Links to a paired cart order now point at the copy id:
--     cart_abandonments.duplicate_of_cart_order_id, moved rows' duplicate_of_id.
--  4. The old tables are kept read-only as *_legacy (with their history), and
--     cart_orders / cart_order_items / cart_order_timeline_events become views of
--     the moved rows with the old column names and types, writable through
--     INSTEAD OF triggers, so every existing reader and writer keeps working.
--  5. Checks at the end: any mismatch raises and the whole migration rolls back.
--
-- Numbers: the `orders` view shows exactly the same rows before and after.
-- The cart pages show the same orders; paired ones now show the copy's status
-- and values (the real ones) instead of the stale cart row.

LOCK TABLE cart_orders, cart_order_items, cart_order_timeline_events IN ACCESS EXCLUSIVE MODE;
LOCK TABLE all_orders IN SHARE ROW EXCLUSIVE MODE;

-- Audit: every change below is stamped as the System user (0367; re-created
-- here if a test DB lost it, so the timeline note's actor FK holds).
INSERT INTO users (id, name, email, password_hash, role, status, crm_linked, attendance_excluded)
VALUES ('00000000-0000-0000-0000-000000000002', 'System', 'system@actor.yannis.invalid', '!no-login', 'TPL_RIDER', 'ARCHIVED', false, true)
ON CONFLICT DO NOTHING;
SELECT set_config('yannis.current_user_id', '00000000-0000-0000-0000-000000000002', true);

-- ── 0. Before-state ──────────────────────────────────────────────────────────
-- Fingerprint of everything the `orders` view shows: every row, every column
-- except the new pipeline columns and the audit stamps (the merge stamps them).
-- Must be identical after the move, apart from pairs where the cart row won.
CREATE OR REPLACE FUNCTION pg_temp.orders_fingerprint(_skip uuid[]) RETURNS text AS $f$
DECLARE _cols text; _fp text;
BEGIN
  SELECT string_agg(format('o.%I', column_name), ', ' ORDER BY ordinal_position) INTO _cols
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'orders'
    AND column_name NOT IN ('pipeline', 'graduated_at', 'source_cart_id', 'routing_rule_id',
                            'routing_team_id', 'follow_up_rule_id', 'modified_by', 'valid_from', 'valid_to');
  EXECUTE format('SELECT md5(string_agg(md5(row(%s)::text), %L ORDER BY o.id)) FROM orders o WHERE o.id <> ALL ($1)', _cols, '')
    INTO _fp USING _skip;
  RETURN coalesce(_fp, 'empty');
END;
$f$ LANGUAGE plpgsql;

CREATE TEMP TABLE _cut_before ON COMMIT DROP AS
SELECT
  (SELECT count(*) FROM orders) AS orders_rows,
  (SELECT count(*) FROM cart_orders) AS cart_rows,
  (SELECT count(*) FROM cart_order_items) AS cart_items,
  (SELECT coalesce(sum(quantity), 0) FROM cart_order_items) AS cart_qty,
  (SELECT count(*) FROM cart_order_timeline_events) AS cart_events,
  NULL::text AS orders_fingerprint;

-- Half-links would mean a pair we cannot merge safely.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM cart_orders c JOIN all_orders o ON o.id = c.graduated_order_id
    WHERE o.source_cart_order_id IS DISTINCT FROM c.id
  ) OR EXISTS (
    SELECT 1 FROM all_orders o JOIN cart_orders c ON c.id = o.source_cart_order_id
    WHERE c.graduated_order_id IS DISTINCT FROM o.id
  ) THEN
    RAISE EXCEPTION '0371: cart order <-> copy links disagree; fix them before the cutover';
  END IF;
  IF EXISTS (SELECT 1 FROM cart_orders c JOIN all_orders o ON o.id = c.id) THEN
    RAISE EXCEPTION '0371: a cart order id already exists in all_orders';
  END IF;
  IF EXISTS (
    SELECT 1 FROM cart_order_timeline_events e
    WHERE e.event_type NOT IN (SELECT unnest(enum_range(NULL::timeline_event_type))::text)
  ) THEN
    RAISE EXCEPTION '0371: cart timeline has event types the orders timeline does not know (%)',
      (SELECT string_agg(DISTINCT event_type, ', ') FROM cart_order_timeline_events
       WHERE event_type NOT IN (SELECT unnest(enum_range(NULL::timeline_event_type))::text));
  END IF;
END $$;

-- ── 1. Pairs ─────────────────────────────────────────────────────────────────
CREATE TEMP TABLE _cut_pairs ON COMMIT DROP AS
SELECT c.id AS cart_id, o.id AS copy_id,
  (
    EXISTS (SELECT 1 FROM delivery_remittance_orders d WHERE d.order_id = o.id)
    OR EXISTS (SELECT 1 FROM stock_movements m WHERE m.reference_id = o.id)
    OR EXISTS (SELECT 1 FROM order_timeline_events e WHERE e.order_id = o.id AND e.event_type = 'ORDER_RETRACKED')
  ) AS copy_has_money_or_retrack
FROM cart_orders c
JOIN all_orders o ON o.id = c.graduated_order_id;

CREATE UNIQUE INDEX ON _cut_pairs (cart_id);
CREATE UNIQUE INDEX ON _cut_pairs (copy_id);

-- Kept (not temp) for the undo script and the legacy drop (phase 6): which old
-- cart order became which row. Dropped together with the *_legacy tables.
CREATE TABLE cutover_0371_cart_pairs AS SELECT cart_id, copy_id FROM _cut_pairs;
ALTER TABLE cutover_0371_cart_pairs ADD PRIMARY KEY (cart_id);
CREATE UNIQUE INDEX ON cutover_0371_cart_pairs (copy_id);

-- Cart wins only when the copy has no money / retrack AND something differs.
CREATE TEMP TABLE _cut_cart_wins ON COMMIT DROP AS
SELECT p.* FROM _cut_pairs p
JOIN cart_orders c ON c.id = p.cart_id
JOIN all_orders o ON o.id = p.copy_id
WHERE NOT p.copy_has_money_or_retrack
  AND (
    o.status::text <> (CASE WHEN c.status = 'CONVERTED' THEN 'DELETED' ELSE c.status END)
    OR o.total_amount IS DISTINCT FROM c.total_amount
    OR o.servicing_branch_id IS DISTINCT FROM c.servicing_branch_id
    OR o.deleted_at IS DISTINCT FROM c.deleted_at
    OR (SELECT coalesce(sum(quantity), 0) FROM order_items WHERE order_id = o.id)
       <> (SELECT coalesce(sum(quantity), 0) FROM cart_order_items WHERE cart_order_id = c.id)
  );

UPDATE _cut_before SET orders_fingerprint = pg_temp.orders_fingerprint(
  coalesce((SELECT array_agg(copy_id) FROM _cut_cart_wins), '{}'::uuid[]));

UPDATE all_orders o SET
  pipeline = 'cart',
  graduated_at = coalesce(o.delivered_at, c.delivered_at, c.updated_at),
  source_cart_id = c.source_cart_id,
  routing_rule_id = c.routing_rule_id,
  routing_team_id = c.routing_team_id
FROM _cut_pairs p JOIN cart_orders c ON c.id = p.cart_id
WHERE o.id = p.copy_id;

UPDATE all_orders o SET
  status = (CASE WHEN c.status = 'CONVERTED' THEN 'DELETED' ELSE c.status END)::order_status,
  total_amount = c.total_amount,
  servicing_branch_id = c.servicing_branch_id,
  assigned_cs_id = c.assigned_cs_id,
  deleted_at = c.deleted_at
FROM _cut_cart_wins w JOIN cart_orders c ON c.id = w.cart_id
WHERE o.id = w.copy_id;

DELETE FROM order_items i USING _cut_cart_wins w WHERE i.order_id = w.copy_id;
INSERT INTO order_items (id, order_id, product_id, quantity, unit_price, offer_label, batch_id, created_at, updated_at)
SELECT ci.id, w.copy_id, ci.product_id, ci.quantity, ci.unit_price, ci.offer_label, ci.batch_id, ci.created_at, ci.updated_at
FROM cart_order_items ci JOIN _cut_cart_wins w ON w.cart_id = ci.cart_order_id;

-- Cart events the copy does not already carry (graduation copied the early ones).
-- Cart events never had a branch FK; order events do. Prod has 1,881 events (Jul
-- 2-8 2026) naming a deleted branch: they move with branch_id NULL and the old
-- id kept in metadata.missing_branch_id.
INSERT INTO order_timeline_events (id, order_id, event_type, actor_id, actor_name, description, metadata, branch_id, created_at)
SELECT e.id, p.copy_id, e.event_type::timeline_event_type, e.actor_id, e.actor_name, e.description,
  CASE WHEN b.id IS NULL AND e.branch_id IS NOT NULL
       THEN coalesce(e.metadata, '{}'::jsonb) || jsonb_build_object('missing_branch_id', e.branch_id) ELSE e.metadata END,
  b.id, e.created_at
FROM cart_order_timeline_events e
JOIN _cut_pairs p ON p.cart_id = e.cart_order_id
LEFT JOIN branches b ON b.id = e.branch_id
WHERE NOT EXISTS (
  SELECT 1 FROM order_timeline_events x
  WHERE x.order_id = p.copy_id AND x.event_type::text = e.event_type
    AND x.created_at = e.created_at AND x.description IS NOT DISTINCT FROM e.description
);

-- ── 2. Every other cart order: same id, pipeline 'cart', hidden from `orders` ─
DO $$
DECLARE
  _cols text;
  _vals text;
BEGIN
  -- Columns cart_orders and all_orders share with the same type.
  -- duplicate_of_id may name a paired cart order, whose row is now the copy.
  SELECT string_agg(quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position),
         string_agg(CASE c.column_name
           WHEN 'duplicate_of_id' THEN 'coalesce((SELECT p.copy_id FROM _cut_pairs p WHERE p.cart_id = c.duplicate_of_id), c.duplicate_of_id)'
           ELSE 'c.' || quote_ident(c.column_name) END, ', ' ORDER BY c.ordinal_position)
    INTO _cols, _vals
  FROM information_schema.columns c
  JOIN information_schema.columns a
    ON a.table_schema = 'public' AND a.table_name = 'all_orders' AND a.column_name = c.column_name
   AND a.udt_name = c.udt_name
  WHERE c.table_schema = 'public' AND c.table_name = 'cart_orders'
    AND c.column_name NOT IN ('status', 'modified_by', 'graduated_order_id', 'valid_from', 'valid_to');

  EXECUTE format($q$
    INSERT INTO all_orders (%s, status, pipeline, graduated_at)
    SELECT %s,
      (CASE WHEN c.status = 'CONVERTED' THEN 'DELETED' ELSE c.status END)::order_status,
      'cart', NULL
    FROM cart_orders c
    WHERE NOT EXISTS (SELECT 1 FROM _cut_pairs p WHERE p.cart_id = c.id)
  $q$, _cols, _vals);
END $$;

-- CONVERTED -> DELETED needs a deletion time and a note.
UPDATE all_orders o SET deleted_at = coalesce(c.deleted_at, c.updated_at)
FROM cart_orders c
WHERE c.status = 'CONVERTED' AND o.id = c.id AND o.deleted_at IS NULL;

INSERT INTO order_timeline_events (order_id, event_type, actor_id, actor_name, description, metadata, branch_id)
SELECT c.id, 'ORDER_DELETED', '00000000-0000-0000-0000-000000000002', 'System',
  'Cart order was marked CONVERTED (graduation skipped as a duplicate); shown as deleted after the move to one orders table.',
  jsonb_build_object('reason', 'CART_CONVERTED_TO_DELETED', 'migration', '0371'), c.servicing_branch_id
FROM cart_orders c
WHERE c.status = 'CONVERTED' AND NOT EXISTS (SELECT 1 FROM _cut_pairs p WHERE p.cart_id = c.id);

INSERT INTO order_items (id, order_id, product_id, quantity, unit_price, offer_label, batch_id, created_at, updated_at)
SELECT ci.id, ci.cart_order_id, ci.product_id, ci.quantity, ci.unit_price, ci.offer_label, ci.batch_id, ci.created_at, ci.updated_at
FROM cart_order_items ci
WHERE NOT EXISTS (SELECT 1 FROM _cut_pairs p WHERE p.cart_id = ci.cart_order_id);

INSERT INTO order_timeline_events (id, order_id, event_type, actor_id, actor_name, description, metadata, branch_id, created_at)
SELECT e.id, e.cart_order_id, e.event_type::timeline_event_type, e.actor_id, e.actor_name, e.description,
  CASE WHEN b.id IS NULL AND e.branch_id IS NOT NULL
       THEN coalesce(e.metadata, '{}'::jsonb) || jsonb_build_object('missing_branch_id', e.branch_id) ELSE e.metadata END,
  b.id, e.created_at
FROM cart_order_timeline_events e
LEFT JOIN branches b ON b.id = e.branch_id
WHERE NOT EXISTS (SELECT 1 FROM _cut_pairs p WHERE p.cart_id = e.cart_order_id);

-- ── 3. Links to a paired cart order now point at the copy ─────────────────────
UPDATE cart_abandonments a SET duplicate_of_cart_order_id = p.copy_id
FROM _cut_pairs p WHERE a.duplicate_of_cart_order_id = p.cart_id;

-- (moved rows' duplicate_of_id was remapped on insert above)

-- ── 4. Old tables become read-only *_legacy; views take their names ──────────
CREATE TEMP TABLE _cut_defaults ON COMMIT DROP AS
SELECT column_name::text AS col, column_default::text AS def, table_name::text AS tbl
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('cart_orders', 'cart_order_items', 'cart_order_timeline_events')
  AND column_default IS NOT NULL;

ALTER TABLE cart_orders RENAME TO cart_orders_legacy;
ALTER TABLE cart_orders_history RENAME TO cart_orders_legacy_history;
ALTER TABLE cart_order_items RENAME TO cart_order_items_legacy;
ALTER TABLE cart_order_items_history RENAME TO cart_order_items_legacy_history;
ALTER TABLE cart_order_timeline_events RENAME TO cart_order_timeline_events_legacy;

CREATE OR REPLACE FUNCTION yannis_legacy_read_only() RETURNS trigger AS $f$
BEGIN
  RAISE EXCEPTION '% is read-only since the move to one orders table (migration 0371)', TG_TABLE_NAME;
END;
$f$ LANGUAGE plpgsql;

CREATE TRIGGER trg_cart_orders_legacy_read_only BEFORE INSERT OR UPDATE OR DELETE ON cart_orders_legacy
  FOR EACH ROW EXECUTE FUNCTION yannis_legacy_read_only();
CREATE TRIGGER trg_cart_order_items_legacy_read_only BEFORE INSERT OR UPDATE OR DELETE ON cart_order_items_legacy
  FOR EACH ROW EXECUTE FUNCTION yannis_legacy_read_only();
CREATE TRIGGER trg_cart_order_timeline_events_legacy_read_only BEFORE INSERT OR UPDATE OR DELETE ON cart_order_timeline_events_legacy
  FOR EACH ROW EXECUTE FUNCTION yannis_legacy_read_only();

-- The views: same column names, order and types as the old tables.
DO $$
DECLARE
  _sel text;
BEGIN
  SELECT string_agg(
    CASE c.column_name
      WHEN 'status' THEN 'o.status::text AS status'
      WHEN 'modified_by' THEN 'o.modified_by::text AS modified_by'
      WHEN 'graduated_order_id' THEN 'CASE WHEN o.graduated_at IS NOT NULL THEN o.id END AS graduated_order_id'
      ELSE 'o.' || quote_ident(c.column_name)
    END, ', ' ORDER BY c.ordinal_position)
    INTO _sel
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'cart_orders_legacy';
  EXECUTE format('CREATE VIEW cart_orders AS SELECT %s FROM all_orders o WHERE o.pipeline = %L', _sel, 'cart');

  SELECT string_agg(
    CASE c.column_name
      WHEN 'cart_order_id' THEN 'i.order_id AS cart_order_id'
      WHEN 'modified_by' THEN 'i.modified_by::text AS modified_by'
      ELSE 'i.' || quote_ident(c.column_name)
    END,
    ', ' ORDER BY c.ordinal_position)
    INTO _sel
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'cart_order_items_legacy';
  EXECUTE format('CREATE VIEW cart_order_items AS SELECT %s FROM order_items i WHERE EXISTS (SELECT 1 FROM all_orders o WHERE o.id = i.order_id AND o.pipeline = %L)', _sel, 'cart');

  SELECT string_agg(
    CASE c.column_name
      WHEN 'cart_order_id' THEN 'e.order_id AS cart_order_id'
      WHEN 'event_type' THEN 'e.event_type::text AS event_type'
      ELSE 'e.' || quote_ident(c.column_name)
    END, ', ' ORDER BY c.ordinal_position)
    INTO _sel
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'cart_order_timeline_events_legacy';
  EXECUTE format('CREATE VIEW cart_order_timeline_events AS SELECT %s FROM order_timeline_events e WHERE EXISTS (SELECT 1 FROM all_orders o WHERE o.id = e.order_id AND o.pipeline = %L)', _sel, 'cart');
END $$;

-- Column defaults carry over to the views, so an INSERT that leaves a column
-- out gets the same value it got from the table.
DO $$
DECLARE _d record;
BEGIN
  FOR _d IN SELECT * FROM _cut_defaults LOOP
    EXECUTE format('ALTER VIEW %I ALTER COLUMN %I SET DEFAULT %s', _d.tbl, _d.col, _d.def);
  END LOOP;
END $$;

-- Writes through the views (INSTEAD OF triggers). Built from the catalog.
DO $$
DECLARE
  _ins_cols text; _ins_vals text; _upd text;
BEGIN
  -- cart_orders -> all_orders
  SELECT string_agg(quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position),
         string_agg('NEW.' || quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position),
         string_agg(format('%1$I = NEW.%1$I', c.column_name), ', ' ORDER BY c.ordinal_position)
    INTO _ins_cols, _ins_vals, _upd
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'cart_orders'
    AND c.column_name NOT IN ('id', 'status', 'modified_by', 'graduated_order_id', 'valid_from', 'valid_to');

  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION yannis_cart_orders_view_write() RETURNS trigger AS $body$
    DECLARE _id uuid;
    BEGIN
      IF TG_OP = 'INSERT' THEN
        _id := coalesce(NEW.id, uuidv7());
        INSERT INTO all_orders (id, %1$s, status, pipeline, graduated_at)
        VALUES (_id, %2$s, NEW.status::order_status, 'cart',
                CASE WHEN NEW.graduated_order_id IS NOT NULL THEN now() END);
        SELECT * INTO NEW FROM cart_orders WHERE id = _id;
        RETURN NEW;
      ELSIF TG_OP = 'UPDATE' THEN
        UPDATE all_orders SET %3$s,
          status = NEW.status::order_status,
          graduated_at = CASE
            WHEN NEW.graduated_order_id IS NULL THEN NULL
            WHEN OLD.graduated_order_id IS NULL THEN now()
            ELSE graduated_at END
        WHERE id = OLD.id;
        SELECT * INTO NEW FROM cart_orders WHERE id = OLD.id;
        RETURN NEW;
      ELSE
        DELETE FROM all_orders WHERE id = OLD.id;
        RETURN OLD;
      END IF;
    END;
    $body$ LANGUAGE plpgsql
  $f$, _ins_cols, _ins_vals, _upd);

  -- cart_order_items -> order_items
  SELECT string_agg(quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position),
         string_agg(CASE c.column_name WHEN 'cart_order_id' THEN 'NEW.cart_order_id' ELSE 'NEW.' || quote_ident(c.column_name) END, ', ' ORDER BY c.ordinal_position),
         string_agg(format('%1$I = NEW.%2$I', CASE c.column_name WHEN 'cart_order_id' THEN 'order_id' ELSE c.column_name END, c.column_name), ', ' ORDER BY c.ordinal_position)
    INTO _ins_cols, _ins_vals, _upd
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'cart_order_items'
    AND c.column_name NOT IN ('id', 'modified_by', 'valid_from', 'valid_to');
  _ins_cols := replace(_ins_cols, 'cart_order_id', 'order_id');

  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION yannis_cart_order_items_view_write() RETURNS trigger AS $body$
    DECLARE _id uuid;
    BEGIN
      IF TG_OP = 'INSERT' THEN
        _id := coalesce(NEW.id, uuidv7());
        INSERT INTO order_items (id, %1$s) VALUES (_id, %2$s);
        SELECT * INTO NEW FROM cart_order_items WHERE id = _id;
        RETURN NEW;
      ELSIF TG_OP = 'UPDATE' THEN
        UPDATE order_items SET %3$s WHERE id = OLD.id;
        SELECT * INTO NEW FROM cart_order_items WHERE id = OLD.id;
        RETURN NEW;
      ELSE
        DELETE FROM order_items WHERE id = OLD.id;
        RETURN OLD;
      END IF;
    END;
    $body$ LANGUAGE plpgsql
  $f$, _ins_cols, _ins_vals, _upd);

  -- cart_order_timeline_events -> order_timeline_events
  SELECT string_agg(quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position),
         string_agg(CASE c.column_name WHEN 'event_type' THEN 'NEW.event_type::timeline_event_type' ELSE 'NEW.' || quote_ident(c.column_name) END, ', ' ORDER BY c.ordinal_position),
         string_agg(format('%1$I = %2$s',
            CASE c.column_name WHEN 'cart_order_id' THEN 'order_id' ELSE c.column_name END,
            CASE c.column_name WHEN 'event_type' THEN 'NEW.event_type::timeline_event_type' ELSE 'NEW.' || quote_ident(c.column_name) END),
            ', ' ORDER BY c.ordinal_position)
    INTO _ins_cols, _ins_vals, _upd
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'cart_order_timeline_events'
    AND c.column_name NOT IN ('id');
  _ins_cols := replace(_ins_cols, 'cart_order_id', 'order_id');

  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION yannis_cart_order_timeline_events_view_write() RETURNS trigger AS $body$
    DECLARE _id uuid;
    BEGIN
      IF TG_OP = 'INSERT' THEN
        _id := coalesce(NEW.id, uuidv7());
        INSERT INTO order_timeline_events (id, %1$s) VALUES (_id, %2$s);
        SELECT * INTO NEW FROM cart_order_timeline_events WHERE id = _id;
        RETURN NEW;
      ELSIF TG_OP = 'UPDATE' THEN
        UPDATE order_timeline_events SET %3$s WHERE id = OLD.id;
        SELECT * INTO NEW FROM cart_order_timeline_events WHERE id = OLD.id;
        RETURN NEW;
      ELSE
        DELETE FROM order_timeline_events WHERE id = OLD.id;
        RETURN OLD;
      END IF;
    END;
    $body$ LANGUAGE plpgsql
  $f$, _ins_cols, _ins_vals, _upd);
END $$;

CREATE TRIGGER trg_cart_orders_view_write INSTEAD OF INSERT OR UPDATE OR DELETE ON cart_orders
  FOR EACH ROW EXECUTE FUNCTION yannis_cart_orders_view_write();
CREATE TRIGGER trg_cart_order_items_view_write INSTEAD OF INSERT OR UPDATE OR DELETE ON cart_order_items
  FOR EACH ROW EXECUTE FUNCTION yannis_cart_order_items_view_write();
CREATE TRIGGER trg_cart_order_timeline_events_view_write INSTEAD OF INSERT OR UPDATE OR DELETE ON cart_order_timeline_events
  FOR EACH ROW EXECUTE FUNCTION yannis_cart_order_timeline_events_view_write();

-- ── 5. Checks: any failure rolls the whole migration back ───────────────────
DO $$
DECLARE
  b record;
  _n bigint;
BEGIN
  SELECT * INTO b FROM _cut_before;

  -- `orders` shows exactly the same rows.
  SELECT count(*) INTO _n FROM orders;
  IF _n <> b.orders_rows THEN
    RAISE EXCEPTION '0371 check: orders view rows changed (% -> %)', b.orders_rows, _n;
  END IF;

  -- Same values in every row and column of `orders` (except cart-wins pairs).
  IF pg_temp.orders_fingerprint(coalesce((SELECT array_agg(copy_id) FROM _cut_cart_wins), '{}'::uuid[]))
     <> b.orders_fingerprint THEN
    RAISE EXCEPTION '0371 check: a value in the orders view changed';
  END IF;

  -- One cart row per old cart order.
  SELECT count(*) INTO _n FROM cart_orders;
  IF _n <> b.cart_rows THEN
    RAISE EXCEPTION '0371 check: cart orders % -> %', b.cart_rows, _n;
  END IF;
  IF EXISTS (
    SELECT 1 FROM cart_orders_legacy l
    WHERE NOT EXISTS (SELECT 1 FROM cart_orders v WHERE v.id = coalesce(l.graduated_order_id, l.id))
  ) THEN
    RAISE EXCEPTION '0371 check: an old cart order has no row in the cart view';
  END IF;

  -- Unpaired cart orders: identical values, items and events.
  IF EXISTS (
    SELECT 1 FROM cart_orders_legacy l JOIN cart_orders v ON v.id = l.id
    WHERE l.graduated_order_id IS NULL
      AND (v.total_amount IS DISTINCT FROM l.total_amount
        OR v.status <> (CASE WHEN l.status = 'CONVERTED' THEN 'DELETED' ELSE l.status END)
        OR v.servicing_branch_id IS DISTINCT FROM l.servicing_branch_id
        OR v.branch_id IS DISTINCT FROM l.branch_id
        OR v.assigned_cs_id IS DISTINCT FROM l.assigned_cs_id
        OR v.created_at IS DISTINCT FROM l.created_at
        OR v.customer_phone_hash IS DISTINCT FROM l.customer_phone_hash
        OR v.currency_code IS DISTINCT FROM l.currency_code
        OR (v.deleted_at IS NULL) <> (l.deleted_at IS NULL AND l.status <> 'CONVERTED'))
  ) THEN
    RAISE EXCEPTION '0371 check: a moved cart order changed value';
  END IF;
  IF (SELECT count(*) FROM cart_order_items_legacy i JOIN cart_orders_legacy l ON l.id = i.cart_order_id WHERE l.graduated_order_id IS NULL)
     <> (SELECT count(*) FROM cart_order_items i JOIN cart_orders_legacy l ON l.id = i.cart_order_id WHERE l.graduated_order_id IS NULL) THEN
    RAISE EXCEPTION '0371 check: moved cart order items do not match';
  END IF;
  IF (SELECT count(*) FROM cart_order_timeline_events_legacy e JOIN cart_orders_legacy l ON l.id = e.cart_order_id WHERE l.graduated_order_id IS NULL)
     > (SELECT count(*) FROM cart_order_timeline_events e JOIN cart_orders_legacy l ON l.id = e.cart_order_id WHERE l.graduated_order_id IS NULL) THEN
    RAISE EXCEPTION '0371 check: moved cart order events are missing';
  END IF;

  -- Paired: the copy keeps its money values unless the cart row won.
  IF EXISTS (
    SELECT 1 FROM _cut_pairs p
    JOIN all_orders o ON o.id = p.copy_id
    WHERE o.pipeline <> 'cart' OR o.graduated_at IS NULL
  ) THEN
    RAISE EXCEPTION '0371 check: a paired copy was not marked as a graduated cart order';
  END IF;

  -- Nothing left pointing at a paired cart id.
  IF EXISTS (SELECT 1 FROM cart_abandonments a JOIN _cut_pairs p ON p.cart_id = a.duplicate_of_cart_order_id) THEN
    RAISE EXCEPTION '0371 check: cart_abandonments still point at a paired cart order';
  END IF;

  -- Views: same columns and types as the legacy tables.
  IF EXISTS (
    SELECT 1 FROM information_schema.columns l
    LEFT JOIN information_schema.columns v
      ON v.table_schema = 'public' AND v.table_name = replace(l.table_name, '_legacy', '')
     AND v.column_name = l.column_name AND v.ordinal_position = l.ordinal_position AND v.udt_name = l.udt_name
    WHERE l.table_schema = 'public'
      AND l.table_name IN ('cart_orders_legacy', 'cart_order_items_legacy', 'cart_order_timeline_events_legacy')
      AND v.column_name IS NULL
  ) THEN
    RAISE EXCEPTION '0371 check: a cart view does not match its old table';
  END IF;
END $$;
