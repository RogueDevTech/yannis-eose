-- ============================================================================
-- 0363: Capture history for the stock tables.
--
-- inventory_levels, stock_batches and stock_movements each have a *_history
-- twin and an actor-stamp trigger, but no UPDATE/DELETE capture trigger, so
-- the previous version of a stock row was never kept. FIFO landed COGS
-- (Financial Truth) runs on these rows; every change must be answerable as
-- "who changed this and when" (Absolute Accountability).
--
-- Adds the same BEFORE UPDATE OR DELETE capture every other audited table
-- uses (yannis_capture_history, positional copy of OLD). No INSERT capture:
-- the first UPDATE already copies the inserted version, and stock_movements is
-- append-only, so an insert copy would only double its size.
--
-- Guard: the positional copy needs live and history columns to line up by
-- name and position. If a table does not (an environment that drifted from a
-- fresh build), it is skipped with a WARNING instead of making every stock
-- UPDATE fail. The history-drift CI spec then reports it.
-- ============================================================================

DO $$
DECLARE
  _t text;
  _aligned boolean;
BEGIN
  FOREACH _t IN ARRAY ARRAY['inventory_levels', 'stock_batches', 'stock_movements']
  LOOP
    SELECT NOT EXISTS (
      SELECT 1
      FROM (
        SELECT attname, atttypid, row_number() OVER (ORDER BY attnum) AS pos
        FROM pg_attribute
        WHERE attrelid = format('public.%I', _t)::regclass AND attnum > 0 AND NOT attisdropped
      ) l
      FULL JOIN (
        SELECT attname, atttypid, row_number() OVER (ORDER BY attnum) AS pos
        FROM pg_attribute
        WHERE attrelid = format('public.%I', _t || '_history')::regclass AND attnum > 0 AND NOT attisdropped
      ) h ON h.pos = l.pos
      WHERE l.attname IS DISTINCT FROM h.attname OR l.atttypid IS DISTINCT FROM h.atttypid
    ) INTO _aligned;

    IF NOT _aligned THEN
      RAISE WARNING '0363: %_history does not line up with %, capture trigger NOT added', _t, _t;
      CONTINUE;
    END IF;

    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I', 'trg_' || _t || '_capture_history', _t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION yannis_capture_history()',
      'trg_' || _t || '_capture_history', _t
    );
  END LOOP;
END $$;
