-- ============================================================================
-- 0365: Foreign keys on order link columns + status checks on the side tables.
--
-- 1. Link columns that point at another order or a branch had no FK, so a
--    typo or a removed row left a dangling id nothing noticed. Added NOT VALID:
--    new writes are checked, existing rows are not scanned (no long lock on
--    orders). Validate later by hand with
--    scripts/ops/prod-audits/validate-order-links.sql once it reports 0 orphans.
--    NO ACTION on delete, like every other FK on these tables (nothing
--    hard-deletes orders).
--    Left out because they point at more than one table:
--    cart_orders/follow_up_orders.duplicate_of_id, and
--    follow_up_orders.graduated_order_id (the graduation guard stores the id of
--    the live cart order or follow-up order that blocked graduation there).
--
-- 2. cart_orders.status and follow_up_orders.status are free text. CHECK with
--    every order_status value plus CONVERTED (a cart order whose graduation was
--    skipped because the delivery already exists). Added only when no existing
--    row breaks it, since a NOT VALID check would still fail any later UPDATE of
--    such a row; otherwise a WARNING names the table and nothing changes.
--    Added NOT VALID (no scan under the exclusive lock): the rows were just
--    checked above. validate-order-links.sql validates it later.
--
-- Locks: taken all at once at the top, in one order, so the file never holds
-- one table while waiting on the next (the first prod run on 2026-12-07
-- deadlocked with live traffic that way). The runner sets lock_timeout and
-- retries, so a busy table delays the deploy instead of hanging the site.
-- ============================================================================

LOCK TABLE cart_orders, follow_up_orders IN ACCESS EXCLUSIVE MODE;
LOCK TABLE orders, branches IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  _fk record;
BEGIN
  FOR _fk IN
    SELECT * FROM (VALUES
      ('orders', 'parent_order_id', 'orders'),
      ('orders', 'duplicate_of_id', 'orders'),
      ('orders', 'source_cart_order_id', 'cart_orders'),
      ('orders', 'source_follow_up_order_id', 'follow_up_orders'),
      ('cart_orders', 'branch_id', 'branches'),
      ('cart_orders', 'servicing_branch_id', 'branches'),
      ('cart_orders', 'graduated_order_id', 'orders'),
      ('follow_up_orders', 'branch_id', 'branches'),
      ('follow_up_orders', 'servicing_branch_id', 'branches')
    ) AS v(tbl, col, ref)
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
      WHERE c.contype = 'f' AND c.conrelid = format('public.%I', _fk.tbl)::regclass AND a.attname = _fk.col
    ) THEN
      EXECUTE format(
        'ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES %I (id) NOT VALID',
        _fk.tbl, _fk.tbl || '_' || _fk.col || '_fkey', _fk.col, _fk.ref
      );
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE
  _t text;
  _bad text;
BEGIN
  FOREACH _t IN ARRAY ARRAY['cart_orders', 'follow_up_orders']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = _t || '_status_check') THEN
      CONTINUE;
    END IF;
    EXECUTE format(
      $q$SELECT string_agg(DISTINCT status, ', ') FROM %I
         WHERE status NOT IN (SELECT enumlabel::text FROM pg_enum WHERE enumtypid = 'order_status'::regtype)
           AND status <> 'CONVERTED'$q$,
      _t
    ) INTO _bad;
    IF _bad IS NOT NULL THEN
      RAISE WARNING '0365: %.status has values outside order_status (%): check NOT added', _t, _bad;
      CONTINUE;
    END IF;
    EXECUTE format(
      $q$ALTER TABLE %I ADD CONSTRAINT %I CHECK (status IN (
        'UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED', 'CONFIRMED', 'AGENT_ASSIGNED', 'DISPATCHED',
        'IN_TRANSIT', 'DELIVERED', 'PARTIALLY_DELIVERED', 'RETURNED', 'RESTOCKED', 'WRITTEN_OFF',
        'REMITTED', 'CANCELLED', 'DELETED', 'CONVERTED')) NOT VALID$q$,
      _t, _t || '_status_check'
    );
  END LOOP;
END $$;
