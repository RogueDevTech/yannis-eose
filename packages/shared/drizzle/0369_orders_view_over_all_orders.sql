-- Migration 0369: one orders table, phase 2: `orders` becomes a view (2026-12-07).
--
-- Plan: .claude/docs/one-orders-table-plan.md. The physical table is renamed
-- `all_orders` (history: `all_orders_history`) and `orders` becomes a view of
-- exactly the rows `orders` holds today:
--
--     pipeline = 'funnel' OR graduated_at IS NOT NULL
--
-- Every row is pipeline 'funnel' until the cart / follow-up cutovers, so the view
-- returns every row and NOTHING changes for the app: the same ~2,100 reads and
-- writes run against the view. Postgres treats a single-table view with a plain
-- WHERE as updatable: INSERT (with the table's defaults), UPDATE, DELETE,
-- RETURNING, FOR UPDATE and ON CONFLICT all go through to all_orders, using its
-- indexes, triggers and foreign keys (foreign keys follow the table, not the name).
--
-- security_invoker: row-level security policies on all_orders keep applying to
-- the user running the query, as they do on the table today.
--
-- From now on:
--   - ALTER TABLE / CREATE INDEX / triggers / VALIDATE target `all_orders`
--     (they fail on the view, loudly).
--   - A new column on all_orders must ALSO be added to the view: the view's
--     SELECT * is expanded when it is created. Recreate it with
--     CREATE OR REPLACE VIEW orders ... (new columns go last). The CI spec
--     orders-view.integration.spec.ts fails when the two drift.
--
-- The 2 materialized views that read `orders` are bound to the table itself, not
-- the name: they are dropped before the rename and rebuilt on the view from their
-- own definitions (same SQL, same indexes), so their numbers do not change.
--
-- The NAMED insert capture yannis_capture_history_insert_orders writes to
-- `orders_history` by name: rebuilt from the catalog to write all_orders_history.
-- The generic capture uses TG_TABLE_NAME || '_history' and follows the rename.

-- Writers wait (bounded by the runner's lock_timeout + retry) instead of the
-- rename racing them.
LOCK TABLE orders IN ACCESS EXCLUSIVE MODE;

-- 1. Save the materialized views that read orders, and their indexes, then drop them.
CREATE TEMP TABLE _yannis_mv_defs ON COMMIT DROP AS
SELECT DISTINCT v.relname::text AS name,
       rtrim(pg_get_viewdef(v.oid), E'; \n') AS def,
       v.relispopulated AS populated
FROM pg_depend d
JOIN pg_rewrite r ON r.oid = d.objid
JOIN pg_class v ON v.oid = r.ev_class
WHERE d.refobjid = 'public.orders'::regclass
  AND v.relkind = 'm';

CREATE TEMP TABLE _yannis_mv_indexes ON COMMIT DROP AS
SELECT i.indexdef
FROM pg_indexes i
JOIN _yannis_mv_defs m ON m.name = i.tablename
WHERE i.schemaname = 'public';

DO $$
DECLARE
  _m record;
BEGIN
  -- Any other view on orders would silently start reading all_orders: refuse.
  IF EXISTS (
    SELECT 1 FROM pg_depend d
    JOIN pg_rewrite r ON r.oid = d.objid
    JOIN pg_class v ON v.oid = r.ev_class
    WHERE d.refobjid = 'public.orders'::regclass
      AND v.oid <> 'public.orders'::regclass
      AND v.relkind <> 'm'
  ) THEN
    RAISE EXCEPTION '0369: a plain view depends on orders; rebuild it here too';
  END IF;
  FOR _m IN SELECT name FROM _yannis_mv_defs LOOP
    EXECUTE format('DROP MATERIALIZED VIEW %I', _m.name);
  END LOOP;
END $$;

-- 2. Rename the table and its history twin.
ALTER TABLE orders RENAME TO all_orders;
ALTER TABLE orders_history RENAME TO all_orders_history;

-- 3. The named insert capture writes to all_orders_history.
DO $$
DECLARE
  _cols text;
  _vals text;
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

-- 4. The view. Same rows as the table had (every row is 'funnel' today).
CREATE VIEW orders WITH (security_invoker = true) AS
SELECT * FROM all_orders
WHERE pipeline = 'funnel' OR graduated_at IS NOT NULL;

-- 5. Rebuild the materialized views on the view, with their indexes. The saved
--    definitions say `FROM orders`, which now resolves to the view.
DO $$
DECLARE
  _m record;
  _i record;
BEGIN
  FOR _m IN SELECT name, def, populated FROM _yannis_mv_defs LOOP
    EXECUTE format('CREATE MATERIALIZED VIEW %I AS %s %s', _m.name, _m.def,
      CASE WHEN _m.populated THEN 'WITH DATA' ELSE 'WITH NO DATA' END);
  END LOOP;
  FOR _i IN SELECT indexdef FROM _yannis_mv_indexes LOOP
    EXECUTE _i.indexdef;
  END LOOP;
END $$;
