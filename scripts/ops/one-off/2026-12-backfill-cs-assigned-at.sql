-- One-off (2026-12-11): fill all_orders.cs_assigned_at for orders that already had a
-- Sales Closer before migration 0378. Run by hand ONCE after 0378 is applied:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/ops/one-off/2026-12-backfill-cs-assigned-at.sql
--
-- Source of truth: all_orders_history. The generic capture trigger copies the OLD
-- row with valid_to = now() on every update, so the latest history version whose
-- assigned_cs_id differs from today's closer ends at the exact moment today's closer
-- got the order (A -> B -> C: the last non-C version ends when C took it).
-- No such version = the order had this closer from creation: use created_at.
--
-- Only rows with a closer and no stamp are touched; re-running changes nothing.
-- Two triggers are switched off for this one UPDATE only (inside the transaction):
--   * history capture: the stamp is derived from history itself, and a copy of
--     every assigned order (~100k rows) would only grow all_orders_history;
--   * actor stamp: it would overwrite modified_by (the last real editor) with
--     NULL on every row, and with capture off that name would be lost.
-- The order sanity guard stays on. No other column changes (updated_at,
-- modified_by included).

BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '15min';

-- 1. Work out the stamps BEFORE taking any lock (plain reads do not block writers).
CREATE TEMP TABLE _cs_assigned_backfill ON COMMIT DROP AS
SELECT o.id,
       COALESCE(last_other.valid_to, o.created_at) AS cs_assigned_at,
       (last_other.valid_to IS NOT NULL) AS from_history
FROM all_orders o
LEFT JOIN LATERAL (
  SELECT max(h.valid_to) AS valid_to
  FROM all_orders_history h
  WHERE h.id = o.id
    AND h.valid_to IS NOT NULL
    AND h.assigned_cs_id IS DISTINCT FROM o.assigned_cs_id
) last_other ON true
WHERE o.assigned_cs_id IS NOT NULL
  AND o.cs_assigned_at IS NULL;

SELECT count(*) AS to_fill,
       count(*) FILTER (WHERE from_history) AS from_history,
       count(*) FILTER (WHERE NOT from_history) AS from_created_at
FROM _cs_assigned_backfill;

-- 2. Fill, with history capture + actor stamp off for this statement only.
DO $$
DECLARE _t text;
BEGIN
  FOR _t IN
    SELECT tgname FROM pg_trigger
    WHERE tgrelid = 'public.all_orders'::regclass
      AND NOT tgisinternal
      AND tgfoid IN ('public.yannis_capture_history()'::regprocedure,
                     'public.yannis_stamp_actor()'::regprocedure)
  LOOP
    EXECUTE format('ALTER TABLE all_orders DISABLE TRIGGER %I', _t);
  END LOOP;
END $$;

UPDATE all_orders o
SET cs_assigned_at = b.cs_assigned_at
FROM _cs_assigned_backfill b
WHERE o.id = b.id
  AND o.cs_assigned_at IS NULL
  AND o.assigned_cs_id IS NOT NULL;

DO $$
DECLARE _t text;
BEGIN
  FOR _t IN
    SELECT tgname FROM pg_trigger
    WHERE tgrelid = 'public.all_orders'::regclass
      AND NOT tgisinternal
      AND tgfoid IN ('public.yannis_capture_history()'::regprocedure,
                     'public.yannis_stamp_actor()'::regprocedure)
  LOOP
    EXECUTE format('ALTER TABLE all_orders ENABLE TRIGGER %I', _t);
  END LOOP;
END $$;

-- 3. Check: nothing assigned is left without a stamp, and every trigger is back on (O).
SELECT count(*) AS assigned_without_stamp
FROM all_orders WHERE assigned_cs_id IS NOT NULL AND cs_assigned_at IS NULL;

SELECT tgname, tgenabled
FROM pg_trigger
WHERE tgrelid = 'public.all_orders'::regclass AND NOT tgisinternal
ORDER BY tgname;

COMMIT;
