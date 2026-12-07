-- Migration 0368: one orders table, phase 1: pipeline columns (2026-12-07).
--
-- Plan: .claude/docs/one-orders-table-plan.md. Cart and follow-up orders will
-- move into the orders table (one row per sale for its whole life, no
-- graduation copy). This migration only adds the columns those rows need.
-- Nothing reads or writes them yet: no behaviour change.
--
--   pipeline          'funnel' | 'cart' | 'follow_up'. Every existing row is
--                     'funnel' for now; the cutover sets cart/follow-up rows.
--   graduated_at      when a cart/follow-up sale reached the point where the old
--                     model copied it into orders (NULL = not yet).
--   source_cart_id    cart_orders.source_cart_id (the abandoned cart).
--   routing_rule_id   cart_orders.routing_rule_id.
--   routing_team_id   cart_orders / follow_up_orders.routing_team_id (no FK there either).
--   follow_up_rule_id follow_up_orders.follow_up_rule_id.
-- (follow_up_orders.source_order_id maps to the existing follow_up_source_order_id.)
--
-- ADD COLUMN with a constant default is metadata-only (no table rewrite). FKs
-- are NOT VALID: every value is NULL today, so there is nothing to scan.
--
-- orders IS system-versioned: orders_history gets the same columns in the same
-- order (last on both sides), and the NAMED insert capture
-- yannis_capture_history_insert_orders is rebuilt from the catalog (as 0362).

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS pipeline text NOT NULL DEFAULT 'funnel',
  ADD COLUMN IF NOT EXISTS graduated_at timestamptz,
  ADD COLUMN IF NOT EXISTS source_cart_id uuid,
  ADD COLUMN IF NOT EXISTS routing_rule_id uuid,
  ADD COLUMN IF NOT EXISTS routing_team_id uuid,
  ADD COLUMN IF NOT EXISTS follow_up_rule_id uuid;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_pipeline_check') THEN
    ALTER TABLE orders ADD CONSTRAINT orders_pipeline_check
      CHECK (pipeline IN ('funnel', 'cart', 'follow_up'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_source_cart_id_fkey') THEN
    ALTER TABLE orders ADD CONSTRAINT orders_source_cart_id_fkey
      FOREIGN KEY (source_cart_id) REFERENCES cart_abandonments(id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_routing_rule_id_fkey') THEN
    ALTER TABLE orders ADD CONSTRAINT orders_routing_rule_id_fkey
      FOREIGN KEY (routing_rule_id) REFERENCES cart_order_routing_rules(id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_follow_up_rule_id_fkey') THEN
    ALTER TABLE orders ADD CONSTRAINT orders_follow_up_rule_id_fkey
      FOREIGN KEY (follow_up_rule_id) REFERENCES follow_up_rules(id) NOT VALID;
  END IF;
END $$;

DO $$ BEGIN
  IF to_regclass('public.orders_history') IS NOT NULL THEN
    ALTER TABLE orders_history
      ADD COLUMN IF NOT EXISTS pipeline text,
      ADD COLUMN IF NOT EXISTS graduated_at timestamptz,
      ADD COLUMN IF NOT EXISTS source_cart_id uuid,
      ADD COLUMN IF NOT EXISTS routing_rule_id uuid,
      ADD COLUMN IF NOT EXISTS routing_team_id uuid,
      ADD COLUMN IF NOT EXISTS follow_up_rule_id uuid;
  END IF;
END $$;

DO $$
DECLARE
  _cols text;
  _vals text;
BEGIN
  IF to_regclass('public.orders_history') IS NULL THEN
    RETURN;
  END IF;
  SELECT string_agg(quote_ident(l.attname), ', ' ORDER BY l.attnum),
         string_agg('NEW.' || quote_ident(l.attname), ', ' ORDER BY l.attnum)
    INTO _cols, _vals
  FROM pg_attribute l
  WHERE l.attrelid = 'public.orders'::regclass AND l.attnum > 0 AND NOT l.attisdropped
    AND EXISTS (
      SELECT 1 FROM pg_attribute h
      WHERE h.attrelid = 'public.orders_history'::regclass
        AND h.attnum > 0 AND NOT h.attisdropped AND h.attname = l.attname
    );
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION yannis_capture_history_insert_orders() RETURNS trigger AS $f$ BEGIN INSERT INTO orders_history (%s) VALUES (%s); RETURN NEW; END; $f$ LANGUAGE plpgsql',
    _cols, _vals
  );
END $$;
