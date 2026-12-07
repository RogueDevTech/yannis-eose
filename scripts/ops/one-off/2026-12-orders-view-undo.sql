-- UNDO for migration 0369 (orders view over all_orders). Run by hand ONLY if
-- phase 2 must be rolled back, BEFORE any cart/follow-up rows are moved into
-- all_orders (phase 3). Refuses to run if any row is not pipeline 'funnel'.
--
-- Puts back: table `orders`, history `orders_history`, the named insert capture
-- writing to orders_history, and the 2 materialized views on the table.
-- Also removes the 0369 row from _yannis_applied_migrations so the runner would
-- re-apply it on next boot: deploy a build WITHOUT 0369 first.
--
-- Run in one transaction:  BEGIN; \i this file; (check output) COMMIT;

SET LOCAL lock_timeout = '5s';

DO $$ BEGIN
  IF to_regclass('public.all_orders') IS NULL THEN
    RAISE EXCEPTION 'all_orders does not exist: nothing to undo';
  END IF;
  IF EXISTS (SELECT 1 FROM all_orders WHERE pipeline <> 'funnel') THEN
    RAISE EXCEPTION 'cart/follow-up rows already moved into all_orders: this undo is not safe';
  END IF;
END $$;

LOCK TABLE all_orders IN ACCESS EXCLUSIVE MODE;

CREATE TEMP TABLE _undo_mv_defs ON COMMIT DROP AS
SELECT DISTINCT v.relname::text AS name, rtrim(pg_get_viewdef(v.oid), E'; \n') AS def, v.relispopulated AS populated
FROM pg_depend d JOIN pg_rewrite r ON r.oid = d.objid JOIN pg_class v ON v.oid = r.ev_class
WHERE d.refobjid = 'public.orders'::regclass AND v.relkind = 'm';

CREATE TEMP TABLE _undo_mv_indexes ON COMMIT DROP AS
SELECT i.indexdef FROM pg_indexes i JOIN _undo_mv_defs m ON m.name = i.tablename WHERE i.schemaname = 'public';

DO $$ DECLARE _m record; BEGIN
  FOR _m IN SELECT name FROM _undo_mv_defs LOOP
    EXECUTE format('DROP MATERIALIZED VIEW %I', _m.name);
  END LOOP;
END $$;

DROP VIEW orders;
ALTER TABLE all_orders RENAME TO orders;
ALTER TABLE all_orders_history RENAME TO orders_history;

DO $$
DECLARE _cols text; _vals text;
BEGIN
  SELECT string_agg(quote_ident(l.attname), ', ' ORDER BY l.attnum),
         string_agg('NEW.' || quote_ident(l.attname), ', ' ORDER BY l.attnum)
    INTO _cols, _vals
  FROM pg_attribute l
  WHERE l.attrelid = 'public.orders'::regclass AND l.attnum > 0 AND NOT l.attisdropped
    AND EXISTS (SELECT 1 FROM pg_attribute h WHERE h.attrelid = 'public.orders_history'::regclass
                AND h.attnum > 0 AND NOT h.attisdropped AND h.attname = l.attname);
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION yannis_capture_history_insert_orders() RETURNS trigger AS $f$ BEGIN INSERT INTO orders_history (%s) VALUES (%s); RETURN NEW; END; $f$ LANGUAGE plpgsql',
    _cols, _vals);
END $$;

DO $$ DECLARE _m record; _i record; BEGIN
  FOR _m IN SELECT name, def, populated FROM _undo_mv_defs LOOP
    EXECUTE format('CREATE MATERIALIZED VIEW %I AS %s %s', _m.name, _m.def,
      CASE WHEN _m.populated THEN 'WITH DATA' ELSE 'WITH NO DATA' END);
  END LOOP;
  FOR _i IN SELECT indexdef FROM _undo_mv_indexes LOOP EXECUTE _i.indexdef; END LOOP;
END $$;

DELETE FROM _yannis_applied_migrations WHERE filename = '0369_orders_view_over_all_orders.sql';

SELECT relname, relkind::text FROM pg_class
WHERE relname IN ('orders', 'all_orders', 'orders_history', 'all_orders_history') ORDER BY 1;
