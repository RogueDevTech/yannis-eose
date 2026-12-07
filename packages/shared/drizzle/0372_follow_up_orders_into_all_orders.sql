-- Migration 0372: one orders table, phase 4: follow-up orders move into all_orders (2026-12-08).
--
-- Plan: .claude/docs/one-orders-table-plan.md. Same pattern as 0371 (cart).
-- Needs the release-A code that reads follow-up orders from the merged
-- structure once `follow_up_orders_legacy` exists (it must be live first).
--
-- What happens (one transaction, all or nothing):
--  1. Pairs: a follow-up order that graduated has a copy in orders (same sale
--     twice). The COPY row survives (remittances, stock, ledger, calls point at
--     it) and becomes the follow-up row: pipeline 'follow_up', graduated_at set,
--     follow-up-only columns filled. The copy ALWAYS keeps its values, items
--     and markers (order_source 'graduated_follow_up', is_follow_up,
--     is_delivered_follow_up), so every orders number stays exactly the same.
--     Prod 2026-12-07: 863 pairs, 839 copies hold money or a retrack, 22 are
--     identical, and the 2 others differ only because a closer reassignment
--     set the follow-up row back to CS_ASSIGNED (fixed in release A).
--     One value is added: a copy without the source-order link gets it from its
--     follow-up row (prod: 1).
--     Follow-up events not already on the copy are added to it.
--  2. Every other follow-up order is inserted into all_orders with the SAME id,
--     pipeline 'follow_up', graduated_at NULL: invisible in `orders`, as today.
--     Items and events move with the same ids.
--     source_order_id goes to the existing follow_up_source_order_id column.
--     A graduation skipped as a duplicate (graduated_order_id = ANOTHER order,
--     prod: 4) keeps that id in the new column graduation_blocked_by_id, so the
--     view still shows it and the retry still leaves the row alone.
--     Shared ids: 20 deleted follow-up orders (Jun 11-12 2026) have the same id
--     and number as a cart order (now in all_orders); they get a new id and
--     number, recorded in cutover_0372_follow_up_ids. Item / event ids that
--     already exist in the orders tables get new ids the same way.
--  3. Links: cart_abandonments.duplicate_of_follow_up_order_id and moved rows'
--     duplicate_of_id follow a paired / renumbered follow-up to its row.
--  4. The old tables stay read-only as *_legacy; follow_up_orders /
--     follow_up_order_items / follow_up_order_timeline_events become views of
--     the moved rows with the old column names and types, writable through
--     INSTEAD OF triggers, so every reader and writer keeps working.
--  5. Checks at the end: any mismatch raises and the whole migration rolls back.
--
-- Numbers: the `orders` view shows exactly the same rows and values before and
-- after (fingerprint check, no exceptions). Follow-up pages show the same
-- orders; paired ones show the copy's status, values and order number (the ones
-- the orders, logistics and finance pages already show); search by the old
-- follow-up number still finds them (release A).

LOCK TABLE follow_up_orders, follow_up_order_items, follow_up_order_timeline_events IN ACCESS EXCLUSIVE MODE;
LOCK TABLE all_orders IN SHARE ROW EXCLUSIVE MODE;

INSERT INTO users (id, name, email, password_hash, role, status, crm_linked, attendance_excluded)
VALUES ('00000000-0000-0000-0000-000000000002', 'System', 'system@actor.yannis.invalid', '!no-login', 'TPL_RIDER', 'ARCHIVED', false, true)
ON CONFLICT DO NOTHING;
SELECT set_config('yannis.current_user_id', '00000000-0000-0000-0000-000000000002', true);

-- ── 0. New column: the order that blocked a graduation (duplicate guard) ─────
-- all_orders is system-versioned: history gets it too and the named insert
-- capture is rebuilt from the catalog (as 0368 / 0369). `orders` is recreated so
-- it keeps every all_orders column (orders-view spec); Drizzle does not read it.
ALTER TABLE all_orders ADD COLUMN IF NOT EXISTS graduation_blocked_by_id uuid;
ALTER TABLE all_orders_history ADD COLUMN IF NOT EXISTS graduation_blocked_by_id uuid;
-- follow_up_orders had a unique index on graduated_order_id: one order blocks at
-- most one follow-up graduation. Keep that rule.
CREATE UNIQUE INDEX IF NOT EXISTS idx_all_orders_graduation_blocked_by_id
  ON all_orders (graduation_blocked_by_id) WHERE graduation_blocked_by_id IS NOT NULL;
DO $$
DECLARE _cols text; _vals text;
BEGIN
  SELECT string_agg(quote_ident(l.attname), ', ' ORDER BY l.attnum),
         string_agg('NEW.' || quote_ident(l.attname), ', ' ORDER BY l.attnum)
    INTO _cols, _vals
  FROM pg_attribute l
  WHERE l.attrelid = 'public.all_orders'::regclass AND l.attnum > 0 AND NOT l.attisdropped
    AND EXISTS (
      SELECT 1 FROM pg_attribute h
      WHERE h.attrelid = 'public.all_orders_history'::regclass
        AND h.attnum > 0 AND NOT h.attisdropped AND h.attname = l.attname
    );
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION yannis_capture_history_insert_orders() RETURNS trigger AS $f$ BEGIN INSERT INTO all_orders_history (%s) VALUES (%s); RETURN NEW; END; $f$ LANGUAGE plpgsql',
    _cols, _vals
  );
END $$;
CREATE OR REPLACE VIEW orders WITH (security_invoker = true) AS
SELECT * FROM all_orders WHERE pipeline = 'funnel' OR graduated_at IS NOT NULL;

-- ── 0b. Before-state ─────────────────────────────────────────────────────────
-- Fingerprint of everything the `orders` view shows: every row, every column
-- except the pipeline columns and audit stamps (the merge stamps them).
CREATE OR REPLACE FUNCTION pg_temp.orders_fingerprint(_skip uuid[]) RETURNS text AS $f$
DECLARE _cols text; _fp text;
BEGIN
  SELECT string_agg(format('o.%I', column_name), ', ' ORDER BY ordinal_position) INTO _cols
  FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'orders'
    AND column_name NOT IN ('pipeline', 'graduated_at', 'source_cart_id', 'routing_rule_id',
                            'routing_team_id', 'follow_up_rule_id', 'graduation_blocked_by_id',
                            'modified_by', 'valid_from', 'valid_to');
  EXECUTE format('SELECT md5(string_agg(md5(row(%s)::text), %L ORDER BY o.id)) FROM orders o WHERE o.id <> ALL ($1)', _cols, '')
    INTO _fp USING _skip;
  RETURN coalesce(_fp, 'empty');
END;
$f$ LANGUAGE plpgsql;

CREATE TEMP TABLE _fu_before ON COMMIT DROP AS
SELECT
  (SELECT count(*) FROM orders) AS orders_rows,
  (SELECT count(*) FROM follow_up_orders) AS fu_rows,
  (SELECT count(*) FROM follow_up_order_items) AS fu_items,
  (SELECT count(*) FROM follow_up_order_timeline_events) AS fu_events,
  NULL::text AS orders_fingerprint;

DO $$ BEGIN
  -- A copy whose follow-up row does not point back is a pair we cannot merge safely.
  IF EXISTS (
    SELECT 1 FROM all_orders o JOIN follow_up_orders f ON f.id = o.source_follow_up_order_id
    WHERE f.graduated_order_id IS DISTINCT FROM o.id
  ) THEN
    RAISE EXCEPTION '0372: follow-up order <-> copy links disagree; fix them before the cutover';
  END IF;
  IF EXISTS (
    SELECT 1 FROM follow_up_order_timeline_events e
    WHERE e.event_type NOT IN (SELECT unnest(enum_range(NULL::timeline_event_type))::text)
  ) THEN
    RAISE EXCEPTION '0372: follow-up timeline has event types the orders timeline does not know (%)',
      (SELECT string_agg(DISTINCT event_type, ', ') FROM follow_up_order_timeline_events
       WHERE event_type NOT IN (SELECT unnest(enum_range(NULL::timeline_event_type))::text));
  END IF;
  IF EXISTS (SELECT 1 FROM follow_up_orders WHERE status NOT IN (SELECT unnest(enum_range(NULL::order_status))::text)) THEN
    RAISE EXCEPTION '0372: a follow-up order has a status orders do not know';
  END IF;
END $$;

-- ── 1. Pairs ─────────────────────────────────────────────────────────────────
CREATE TEMP TABLE _fu_pairs ON COMMIT DROP AS
SELECT f.id AS fu_id, o.id AS copy_id,
  -- the copy lacks the source-order link the follow-up row has (prod: 1); the
  -- duplicate cleanup's "an order and its own follow-up" guard needs it
  (o.follow_up_source_order_id IS NULL AND f.source_order_id IS NOT NULL) AS fill_source
FROM follow_up_orders f
JOIN all_orders o ON o.id = f.graduated_order_id AND o.source_follow_up_order_id = f.id;
CREATE UNIQUE INDEX ON _fu_pairs (fu_id);
CREATE UNIQUE INDEX ON _fu_pairs (copy_id);

-- Unpaired rows whose id or order number is already taken in all_orders.
CREATE TEMP TABLE _fu_renumber ON COMMIT DROP AS
SELECT f.id AS fu_id, uuidv7() AS new_id, nextval('order_number_seq')::int AS new_number, f.order_number AS old_number
FROM follow_up_orders f
WHERE NOT EXISTS (SELECT 1 FROM _fu_pairs p WHERE p.fu_id = f.id)
  AND (EXISTS (SELECT 1 FROM all_orders a WHERE a.id = f.id)
       OR EXISTS (SELECT 1 FROM all_orders a WHERE a.order_number = f.order_number));
CREATE UNIQUE INDEX ON _fu_renumber (fu_id);

-- Kept (not temp) for the undo script, old-link redirects and phase 6: which
-- old follow-up id became which row.
CREATE TABLE cutover_0372_follow_up_ids (
  follow_up_id uuid PRIMARY KEY,
  row_id uuid NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('pair', 'renumbered')),
  old_order_number int
);
INSERT INTO cutover_0372_follow_up_ids (follow_up_id, row_id, kind)
SELECT fu_id, copy_id, 'pair' FROM _fu_pairs;
INSERT INTO cutover_0372_follow_up_ids (follow_up_id, row_id, kind, old_order_number)
SELECT fu_id, new_id, 'renumbered', old_number FROM _fu_renumber;

-- old follow-up id -> row id, for every follow-up order
CREATE TEMP TABLE _fu_map ON COMMIT DROP AS
SELECT f.id AS fu_id, coalesce(p.copy_id, r.new_id, f.id) AS row_id
FROM follow_up_orders f
LEFT JOIN _fu_pairs p ON p.fu_id = f.id
LEFT JOIN _fu_renumber r ON r.fu_id = f.id;
CREATE UNIQUE INDEX ON _fu_map (fu_id);

-- The only orders value that changes: the filled source link (those rows are
-- left out of the fingerprint and checked on their own at the end).
UPDATE _fu_before SET orders_fingerprint = pg_temp.orders_fingerprint(
  coalesce((SELECT array_agg(copy_id) FROM _fu_pairs WHERE fill_source), '{}'::uuid[]));

UPDATE all_orders o SET
  pipeline = 'follow_up',
  graduated_at = coalesce(o.delivered_at, f.delivered_at, f.updated_at),
  follow_up_rule_id = f.follow_up_rule_id,
  routing_team_id = coalesce(o.routing_team_id, f.routing_team_id),
  follow_up_source_order_id = coalesce(o.follow_up_source_order_id, f.source_order_id)
FROM _fu_pairs p JOIN follow_up_orders f ON f.id = p.fu_id
WHERE o.id = p.copy_id;

-- Follow-up events the copy does not already carry (graduation copied the early
-- ones). Prod has 7,261 follow-up events (Jul 2-8 2026) naming a deleted
-- branch: they move with branch_id NULL and the old id in metadata.
INSERT INTO order_timeline_events (id, order_id, event_type, actor_id, actor_name, description, metadata, branch_id, created_at)
SELECT CASE WHEN EXISTS (SELECT 1 FROM order_timeline_events x WHERE x.id = e.id) THEN uuidv7() ELSE e.id END,
  p.copy_id, e.event_type::timeline_event_type, e.actor_id, e.actor_name, e.description,
  CASE WHEN b.id IS NULL AND e.branch_id IS NOT NULL
       THEN coalesce(e.metadata, '{}'::jsonb) || jsonb_build_object('missing_branch_id', e.branch_id) ELSE e.metadata END,
  b.id, e.created_at
FROM follow_up_order_timeline_events e
JOIN _fu_pairs p ON p.fu_id = e.follow_up_order_id
LEFT JOIN branches b ON b.id = e.branch_id
WHERE NOT EXISTS (
  SELECT 1 FROM order_timeline_events x
  WHERE x.order_id = p.copy_id AND x.event_type::text = e.event_type
    AND x.created_at = e.created_at AND x.description IS NOT DISTINCT FROM e.description
);

-- ── 2. Every other follow-up order: pipeline 'follow_up', hidden from `orders` ─
DO $$
DECLARE _cols text; _vals text;
BEGIN
  -- Columns follow_up_orders and all_orders share with the same type.
  SELECT string_agg(quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position),
         string_agg(CASE c.column_name
           WHEN 'duplicate_of_id' THEN 'coalesce((SELECT m.row_id FROM _fu_map m WHERE m.fu_id = f.duplicate_of_id), f.duplicate_of_id)'
           WHEN 'order_number' THEN 'coalesce(r.new_number, f.order_number)'
           ELSE 'f.' || quote_ident(c.column_name) END, ', ' ORDER BY c.ordinal_position)
    INTO _cols, _vals
  FROM information_schema.columns c
  JOIN information_schema.columns a
    ON a.table_schema = 'public' AND a.table_name = 'all_orders' AND a.column_name = c.column_name
   AND a.udt_name = c.udt_name
  WHERE c.table_schema = 'public' AND c.table_name = 'follow_up_orders'
    AND c.column_name NOT IN ('id', 'status', 'modified_by', 'graduated_order_id', 'source_order_id', 'valid_from', 'valid_to');

  EXECUTE format($q$
    INSERT INTO all_orders (id, %s, status, pipeline, graduated_at, is_follow_up, follow_up_source_order_id, graduation_blocked_by_id)
    SELECT coalesce(r.new_id, f.id), %s, f.status::order_status, 'follow_up', NULL, true, f.source_order_id,
      CASE WHEN f.graduated_order_id IS NOT NULL THEN coalesce((SELECT m.row_id FROM _fu_map m WHERE m.fu_id = f.graduated_order_id), f.graduated_order_id) END
    FROM follow_up_orders f
    LEFT JOIN _fu_renumber r ON r.fu_id = f.id
    WHERE NOT EXISTS (SELECT 1 FROM _fu_pairs p WHERE p.fu_id = f.id)
  $q$, _cols, _vals);
END $$;

INSERT INTO order_items (id, order_id, product_id, quantity, unit_price, offer_label, batch_id, created_at, updated_at)
SELECT CASE WHEN EXISTS (SELECT 1 FROM order_items x WHERE x.id = fi.id) THEN uuidv7() ELSE fi.id END,
  m.row_id, fi.product_id, fi.quantity, fi.unit_price, fi.offer_label, fi.batch_id, fi.created_at, fi.updated_at
FROM follow_up_order_items fi
JOIN _fu_map m ON m.fu_id = fi.follow_up_order_id
WHERE NOT EXISTS (SELECT 1 FROM _fu_pairs p WHERE p.fu_id = fi.follow_up_order_id);

INSERT INTO order_timeline_events (id, order_id, event_type, actor_id, actor_name, description, metadata, branch_id, created_at)
SELECT CASE WHEN EXISTS (SELECT 1 FROM order_timeline_events x WHERE x.id = e.id) THEN uuidv7() ELSE e.id END,
  m.row_id, e.event_type::timeline_event_type, e.actor_id, e.actor_name, e.description,
  CASE WHEN b.id IS NULL AND e.branch_id IS NOT NULL
       THEN coalesce(e.metadata, '{}'::jsonb) || jsonb_build_object('missing_branch_id', e.branch_id) ELSE e.metadata END,
  b.id, e.created_at
FROM follow_up_order_timeline_events e
JOIN _fu_map m ON m.fu_id = e.follow_up_order_id
LEFT JOIN branches b ON b.id = e.branch_id
WHERE NOT EXISTS (SELECT 1 FROM _fu_pairs p WHERE p.fu_id = e.follow_up_order_id);

-- Renumbered rows: say so on their timeline.
INSERT INTO order_timeline_events (order_id, event_type, actor_id, actor_name, description, metadata, branch_id)
SELECT r.new_id, 'ORDER_DETAILS_UPDATED', '00000000-0000-0000-0000-000000000002', 'System',
  'Follow-up order #' || r.old_number || ' shared its id with a cart order; it got order number #' || r.new_number || ' in the move to one orders table.',
  jsonb_build_object('reason', 'FOLLOW_UP_RENUMBERED', 'migration', '0372', 'old_id', r.fu_id, 'old_order_number', r.old_number),
  b.id
FROM _fu_renumber r
JOIN follow_up_orders f ON f.id = r.fu_id
LEFT JOIN branches b ON b.id = f.servicing_branch_id;

-- ── 3. Links to a paired / renumbered follow-up order follow it ─────────────
UPDATE cart_abandonments a SET duplicate_of_follow_up_order_id = m.row_id
FROM _fu_map m WHERE a.duplicate_of_follow_up_order_id = m.fu_id AND m.row_id <> m.fu_id;
UPDATE invoices i SET order_id = r.new_id
FROM _fu_renumber r WHERE i.order_id = r.fu_id;

-- ── 4. Old tables become read-only *_legacy; views take their names ──────────
CREATE TEMP TABLE _fu_defaults ON COMMIT DROP AS
SELECT column_name::text AS col, column_default::text AS def, table_name::text AS tbl
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('follow_up_orders', 'follow_up_order_items', 'follow_up_order_timeline_events')
  AND column_default IS NOT NULL;

ALTER TABLE follow_up_orders RENAME TO follow_up_orders_legacy;
ALTER TABLE follow_up_order_items RENAME TO follow_up_order_items_legacy;
ALTER TABLE follow_up_order_timeline_events RENAME TO follow_up_order_timeline_events_legacy;
DO $$ BEGIN
  IF to_regclass('public.follow_up_orders_history') IS NOT NULL THEN
    ALTER TABLE follow_up_orders_history RENAME TO follow_up_orders_legacy_history;
  END IF;
  IF to_regclass('public.follow_up_order_items_history') IS NOT NULL THEN
    ALTER TABLE follow_up_order_items_history RENAME TO follow_up_order_items_legacy_history;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION yannis_legacy_read_only() RETURNS trigger AS $f$
BEGIN
  RAISE EXCEPTION '% is read-only since the move to one orders table (migrations 0371 / 0372)', TG_TABLE_NAME;
END;
$f$ LANGUAGE plpgsql;

CREATE TRIGGER trg_follow_up_orders_legacy_read_only BEFORE INSERT OR UPDATE OR DELETE ON follow_up_orders_legacy
  FOR EACH ROW EXECUTE FUNCTION yannis_legacy_read_only();
CREATE TRIGGER trg_follow_up_order_items_legacy_read_only BEFORE INSERT OR UPDATE OR DELETE ON follow_up_order_items_legacy
  FOR EACH ROW EXECUTE FUNCTION yannis_legacy_read_only();
CREATE TRIGGER trg_follow_up_order_timeline_events_legacy_read_only BEFORE INSERT OR UPDATE OR DELETE ON follow_up_order_timeline_events_legacy
  FOR EACH ROW EXECUTE FUNCTION yannis_legacy_read_only();

-- The views: same column names, order and types as the old tables.
DO $$
DECLARE _sel text;
BEGIN
  SELECT string_agg(
    CASE c.column_name
      WHEN 'status' THEN 'o.status::text AS status'
      WHEN 'modified_by' THEN 'o.modified_by::text AS modified_by'
      WHEN 'source_order_id' THEN 'o.follow_up_source_order_id AS source_order_id'
      WHEN 'graduated_order_id' THEN 'CASE WHEN o.graduated_at IS NOT NULL THEN o.id ELSE o.graduation_blocked_by_id END AS graduated_order_id'
      ELSE 'o.' || quote_ident(c.column_name)
    END, ', ' ORDER BY c.ordinal_position)
    INTO _sel
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'follow_up_orders_legacy';
  EXECUTE format('CREATE VIEW follow_up_orders AS SELECT %s FROM all_orders o WHERE o.pipeline = %L', _sel, 'follow_up');

  SELECT string_agg(
    CASE c.column_name
      WHEN 'follow_up_order_id' THEN 'i.order_id AS follow_up_order_id'
      WHEN 'modified_by' THEN 'i.modified_by::text AS modified_by'
      ELSE 'i.' || quote_ident(c.column_name)
    END, ', ' ORDER BY c.ordinal_position)
    INTO _sel
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'follow_up_order_items_legacy';
  EXECUTE format('CREATE VIEW follow_up_order_items AS SELECT %s FROM order_items i WHERE EXISTS (SELECT 1 FROM all_orders o WHERE o.id = i.order_id AND o.pipeline = %L)', _sel, 'follow_up');

  SELECT string_agg(
    CASE c.column_name
      WHEN 'follow_up_order_id' THEN 'e.order_id AS follow_up_order_id'
      WHEN 'event_type' THEN 'e.event_type::text AS event_type'
      ELSE 'e.' || quote_ident(c.column_name)
    END, ', ' ORDER BY c.ordinal_position)
    INTO _sel
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'follow_up_order_timeline_events_legacy';
  EXECUTE format('CREATE VIEW follow_up_order_timeline_events AS SELECT %s FROM order_timeline_events e WHERE EXISTS (SELECT 1 FROM all_orders o WHERE o.id = e.order_id AND o.pipeline = %L)', _sel, 'follow_up');
END $$;

DO $$
DECLARE _d record;
BEGIN
  FOR _d IN SELECT * FROM _fu_defaults LOOP
    EXECUTE format('ALTER VIEW %I ALTER COLUMN %I SET DEFAULT %s', _d.tbl, _d.col, _d.def);
  END LOOP;
END $$;

-- Writes through the views (INSTEAD OF triggers). Built from the catalog.
-- graduated_order_id: its own id = graduated (graduated_at); another order's id
-- = graduation skipped as a duplicate (graduation_blocked_by_id).
DO $$
DECLARE _ins_cols text; _ins_vals text; _upd text;
BEGIN
  SELECT string_agg(quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position),
         string_agg('NEW.' || quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position),
         string_agg(format('%1$I = NEW.%1$I', c.column_name), ', ' ORDER BY c.ordinal_position)
    INTO _ins_cols, _ins_vals, _upd
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'follow_up_orders'
    AND c.column_name NOT IN ('id', 'status', 'modified_by', 'graduated_order_id', 'source_order_id', 'valid_from', 'valid_to');

  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION yannis_follow_up_orders_view_write() RETURNS trigger AS $body$
    DECLARE _id uuid;
    BEGIN
      IF TG_OP = 'INSERT' THEN
        _id := coalesce(NEW.id, uuidv7());
        INSERT INTO all_orders (id, %1$s, status, pipeline, is_follow_up, follow_up_source_order_id, graduated_at, graduation_blocked_by_id)
        VALUES (_id, %2$s, NEW.status::order_status, 'follow_up', true, NEW.source_order_id,
                CASE WHEN NEW.graduated_order_id = _id THEN now() END,
                CASE WHEN NEW.graduated_order_id IS DISTINCT FROM _id THEN NEW.graduated_order_id END);
        SELECT * INTO NEW FROM follow_up_orders WHERE id = _id;
        RETURN NEW;
      ELSIF TG_OP = 'UPDATE' THEN
        UPDATE all_orders SET %3$s,
          status = NEW.status::order_status,
          follow_up_source_order_id = NEW.source_order_id,
          graduated_at = CASE
            WHEN NEW.graduated_order_id IS NULL THEN NULL
            WHEN NEW.graduated_order_id = OLD.id THEN coalesce(graduated_at, now())
            ELSE graduated_at END,
          graduation_blocked_by_id = CASE
            WHEN NEW.graduated_order_id IS NULL OR NEW.graduated_order_id = OLD.id THEN NULL
            ELSE NEW.graduated_order_id END
        WHERE id = OLD.id;
        SELECT * INTO NEW FROM follow_up_orders WHERE id = OLD.id;
        RETURN NEW;
      ELSE
        DELETE FROM all_orders WHERE id = OLD.id;
        RETURN OLD;
      END IF;
    END;
    $body$ LANGUAGE plpgsql
  $f$, _ins_cols, _ins_vals, _upd);

  -- follow_up_order_items -> order_items
  SELECT string_agg(quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position),
         string_agg('NEW.' || quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position),
         string_agg(format('%1$I = NEW.%2$I', CASE c.column_name WHEN 'follow_up_order_id' THEN 'order_id' ELSE c.column_name END, c.column_name), ', ' ORDER BY c.ordinal_position)
    INTO _ins_cols, _ins_vals, _upd
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'follow_up_order_items'
    AND c.column_name NOT IN ('id', 'modified_by', 'valid_from', 'valid_to');
  _ins_cols := replace(_ins_cols, 'follow_up_order_id', 'order_id');

  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION yannis_follow_up_order_items_view_write() RETURNS trigger AS $body$
    DECLARE _id uuid;
    BEGIN
      IF TG_OP = 'INSERT' THEN
        _id := coalesce(NEW.id, uuidv7());
        INSERT INTO order_items (id, %1$s) VALUES (_id, %2$s);
        SELECT * INTO NEW FROM follow_up_order_items WHERE id = _id;
        RETURN NEW;
      ELSIF TG_OP = 'UPDATE' THEN
        UPDATE order_items SET %3$s WHERE id = OLD.id;
        SELECT * INTO NEW FROM follow_up_order_items WHERE id = OLD.id;
        RETURN NEW;
      ELSE
        DELETE FROM order_items WHERE id = OLD.id;
        RETURN OLD;
      END IF;
    END;
    $body$ LANGUAGE plpgsql
  $f$, _ins_cols, _ins_vals, _upd);

  -- follow_up_order_timeline_events -> order_timeline_events
  SELECT string_agg(quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position),
         string_agg(CASE c.column_name WHEN 'event_type' THEN 'NEW.event_type::timeline_event_type' ELSE 'NEW.' || quote_ident(c.column_name) END, ', ' ORDER BY c.ordinal_position),
         string_agg(format('%1$I = %2$s',
            CASE c.column_name WHEN 'follow_up_order_id' THEN 'order_id' ELSE c.column_name END,
            CASE c.column_name WHEN 'event_type' THEN 'NEW.event_type::timeline_event_type' ELSE 'NEW.' || quote_ident(c.column_name) END),
            ', ' ORDER BY c.ordinal_position)
    INTO _ins_cols, _ins_vals, _upd
  FROM information_schema.columns c
  WHERE c.table_schema = 'public' AND c.table_name = 'follow_up_order_timeline_events'
    AND c.column_name NOT IN ('id');
  _ins_cols := replace(_ins_cols, 'follow_up_order_id', 'order_id');

  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION yannis_follow_up_order_timeline_events_view_write() RETURNS trigger AS $body$
    DECLARE _id uuid;
    BEGIN
      IF TG_OP = 'INSERT' THEN
        _id := coalesce(NEW.id, uuidv7());
        INSERT INTO order_timeline_events (id, %1$s) VALUES (_id, %2$s);
        SELECT * INTO NEW FROM follow_up_order_timeline_events WHERE id = _id;
        RETURN NEW;
      ELSIF TG_OP = 'UPDATE' THEN
        UPDATE order_timeline_events SET %3$s WHERE id = OLD.id;
        SELECT * INTO NEW FROM follow_up_order_timeline_events WHERE id = OLD.id;
        RETURN NEW;
      ELSE
        DELETE FROM order_timeline_events WHERE id = OLD.id;
        RETURN OLD;
      END IF;
    END;
    $body$ LANGUAGE plpgsql
  $f$, _ins_cols, _ins_vals, _upd);
END $$;

CREATE TRIGGER trg_follow_up_orders_view_write INSTEAD OF INSERT OR UPDATE OR DELETE ON follow_up_orders
  FOR EACH ROW EXECUTE FUNCTION yannis_follow_up_orders_view_write();
CREATE TRIGGER trg_follow_up_order_items_view_write INSTEAD OF INSERT OR UPDATE OR DELETE ON follow_up_order_items
  FOR EACH ROW EXECUTE FUNCTION yannis_follow_up_order_items_view_write();
CREATE TRIGGER trg_follow_up_order_timeline_events_view_write INSTEAD OF INSERT OR UPDATE OR DELETE ON follow_up_order_timeline_events
  FOR EACH ROW EXECUTE FUNCTION yannis_follow_up_order_timeline_events_view_write();

-- ── 5. Checks: any failure rolls the whole migration back ───────────────────
DO $$
DECLARE b record; _n bigint;
BEGIN
  SELECT * INTO b FROM _fu_before;

  SELECT count(*) INTO _n FROM orders;
  IF _n <> b.orders_rows THEN
    RAISE EXCEPTION '0372 check: orders view rows changed (% -> %)', b.orders_rows, _n;
  END IF;
  IF pg_temp.orders_fingerprint(coalesce((SELECT array_agg(copy_id) FROM _fu_pairs WHERE fill_source), '{}'::uuid[]))
     <> b.orders_fingerprint THEN
    RAISE EXCEPTION '0372 check: a value in the orders view changed';
  END IF;

  -- One follow-up row per old follow-up order.
  SELECT count(*) INTO _n FROM follow_up_orders;
  IF _n <> b.fu_rows THEN
    RAISE EXCEPTION '0372 check: follow-up orders % -> %', b.fu_rows, _n;
  END IF;
  IF EXISTS (
    SELECT 1 FROM follow_up_orders_legacy l
    LEFT JOIN cutover_0372_follow_up_ids m ON m.follow_up_id = l.id
    WHERE NOT EXISTS (SELECT 1 FROM follow_up_orders v WHERE v.id = coalesce(m.row_id, l.id))
  ) THEN
    RAISE EXCEPTION '0372 check: an old follow-up order has no row in the follow-up view';
  END IF;

  -- Unpaired: identical values, items and events.
  IF EXISTS (
    SELECT 1 FROM follow_up_orders_legacy l
    LEFT JOIN cutover_0372_follow_up_ids m ON m.follow_up_id = l.id
    JOIN follow_up_orders v ON v.id = coalesce(m.row_id, l.id)
    WHERE coalesce(m.kind, 'same') <> 'pair'
      AND (v.total_amount IS DISTINCT FROM l.total_amount
        OR v.status <> l.status
        OR v.servicing_branch_id IS DISTINCT FROM l.servicing_branch_id
        OR v.branch_id IS DISTINCT FROM l.branch_id
        OR v.assigned_cs_id IS DISTINCT FROM l.assigned_cs_id
        OR v.created_at IS DISTINCT FROM l.created_at
        OR v.customer_phone_hash IS DISTINCT FROM l.customer_phone_hash
        OR v.currency_code IS DISTINCT FROM l.currency_code
        OR v.source_order_id IS DISTINCT FROM l.source_order_id
        OR v.order_source IS DISTINCT FROM l.order_source
        OR v.deleted_at IS DISTINCT FROM l.deleted_at
        OR (v.graduated_order_id IS NULL) <> (l.graduated_order_id IS NULL))
  ) THEN
    RAISE EXCEPTION '0372 check: a moved follow-up order changed value';
  END IF;
  IF (SELECT count(*) FROM follow_up_order_items_legacy i
      WHERE NOT EXISTS (SELECT 1 FROM cutover_0372_follow_up_ids m WHERE m.follow_up_id = i.follow_up_order_id AND m.kind = 'pair'))
     <> (SELECT count(*) FROM follow_up_order_items i
      WHERE NOT EXISTS (SELECT 1 FROM cutover_0372_follow_up_ids m WHERE m.row_id = i.follow_up_order_id AND m.kind = 'pair')) THEN
    RAISE EXCEPTION '0372 check: moved follow-up order items do not match';
  END IF;
  IF (SELECT count(*) FROM follow_up_order_timeline_events_legacy e
      WHERE NOT EXISTS (SELECT 1 FROM cutover_0372_follow_up_ids m WHERE m.follow_up_id = e.follow_up_order_id AND m.kind = 'pair'))
     > (SELECT count(*) FROM follow_up_order_timeline_events e
      WHERE NOT EXISTS (SELECT 1 FROM cutover_0372_follow_up_ids m WHERE m.row_id = e.follow_up_order_id AND m.kind = 'pair')) THEN
    RAISE EXCEPTION '0372 check: moved follow-up order events are missing';
  END IF;

  IF EXISTS (
    SELECT 1 FROM cutover_0372_follow_up_ids m JOIN all_orders o ON o.id = m.row_id
    WHERE m.kind = 'pair' AND (o.pipeline <> 'follow_up' OR o.graduated_at IS NULL)
  ) THEN
    RAISE EXCEPTION '0372 check: a paired copy was not marked as a graduated follow-up order';
  END IF;

  IF EXISTS (SELECT 1 FROM cart_abandonments a JOIN cutover_0372_follow_up_ids m ON m.follow_up_id = a.duplicate_of_follow_up_order_id) THEN
    RAISE EXCEPTION '0372 check: cart_abandonments still point at a moved follow-up id';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns l
    LEFT JOIN information_schema.columns v
      ON v.table_schema = 'public' AND v.table_name = replace(l.table_name, '_legacy', '')
     AND v.column_name = l.column_name AND v.ordinal_position = l.ordinal_position AND v.udt_name = l.udt_name
    WHERE l.table_schema = 'public'
      AND l.table_name IN ('follow_up_orders_legacy', 'follow_up_order_items_legacy', 'follow_up_order_timeline_events_legacy')
      AND v.column_name IS NULL
  ) THEN
    RAISE EXCEPTION '0372 check: a follow-up view does not match its old table';
  END IF;
END $$;
