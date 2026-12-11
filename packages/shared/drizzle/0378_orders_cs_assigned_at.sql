-- Migration 0378: when an order was assigned to its current Sales Closer (2026-12-11).
--
-- Head of CS ticket: Funnel Orders could only filter by the day an order was
-- CREATED. An order created on 10 Dec and assigned on 11 Dec must show in the
-- 11 Dec assignment report. `cs_assigned_at` is the moment the CURRENT
-- assigned_cs_id was set:
--   * set to now() whenever assigned_cs_id changes to a closer (assign, reassign,
--     claim, auto-dispatch, bulk pick, imports, cart / follow-up views, any path);
--   * cleared when the order is unassigned (assigned_cs_id -> NULL);
--   * an INSERT that already names a closer keeps a given value, else now().
-- A database trigger (not app code) so no assignment path can forget it.
-- Every earlier assignment, with who and when, stays in all_orders_history and the
-- order timeline (ORDER_*_ASSIGNED / ORDER_REASSIGNED / ORDER_CLAIMED).
--
-- Existing rows start NULL; scripts/ops/one-off/2026-12-backfill-cs-assigned-at.sql
-- fills them from all_orders_history (run by hand, data stays out of migrations).
--
-- orders is a view over all_orders (0369): the column goes on all_orders and its
-- history twin (same position, last), the named insert capture is rebuilt from the
-- catalog (as 0372 does), and the view is recreated so it shows the new column.
-- The cart_orders / follow_up_orders views list their columns and are unchanged.

ALTER TABLE all_orders ADD COLUMN IF NOT EXISTS cs_assigned_at timestamptz;
ALTER TABLE all_orders_history ADD COLUMN IF NOT EXISTS cs_assigned_at timestamptz;

-- The column is empty here, so the index builds instantly inside this transaction.
CREATE INDEX IF NOT EXISTS idx_all_orders_cs_assigned_at
  ON all_orders (cs_assigned_at) WHERE cs_assigned_at IS NOT NULL;

CREATE OR REPLACE FUNCTION yannis_stamp_cs_assigned_at() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.assigned_cs_id IS NULL THEN
      NEW.cs_assigned_at := NULL;
    ELSIF NEW.cs_assigned_at IS NULL THEN
      NEW.cs_assigned_at := now();
    END IF;
  ELSIF NEW.assigned_cs_id IS DISTINCT FROM OLD.assigned_cs_id THEN
    NEW.cs_assigned_at := CASE WHEN NEW.assigned_cs_id IS NULL THEN NULL ELSE now() END;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_all_orders_stamp_cs_assigned_at ON all_orders;
CREATE TRIGGER trg_all_orders_stamp_cs_assigned_at
  BEFORE INSERT OR UPDATE OF assigned_cs_id ON all_orders
  FOR EACH ROW EXECUTE FUNCTION yannis_stamp_cs_assigned_at();

-- Named insert capture: rebuilt from the catalog so it carries the new column.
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
