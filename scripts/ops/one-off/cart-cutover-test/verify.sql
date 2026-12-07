-- Checks after migration 0371 on the seed.sql fixtures. Prints one line per
-- check: "ok <name>" or "FAIL <name> ...". Ends with the number of failures.

CREATE TEMP TABLE _v (name text, ok boolean, detail text);

-- helper: id shortcuts
CREATE TEMP VIEW _ids AS SELECT
  '0193f000-0000-7000-8000-000000000ca1'::uuid c1, '0193f000-0000-7000-8000-000000000ca2'::uuid c2,
  '0193f000-0000-7000-8000-000000000ca3'::uuid c3, '0193f000-0000-7000-8000-000000000ca4'::uuid c4,
  '0193f000-0000-7000-8000-000000000ca5'::uuid c5, '0193f000-0000-7000-8000-000000000ca6'::uuid c6,
  '0193f000-0000-7000-8000-000000000ca7'::uuid c7, '0193f000-0000-7000-8000-000000000ca8'::uuid c8,
  '0193f000-0000-7000-8000-000000000cc4'::uuid k4, '0193f000-0000-7000-8000-000000000cc5'::uuid k5,
  '0193f000-0000-7000-8000-000000000cc6'::uuid k6, '0193f000-0000-7000-8000-000000000cc7'::uuid k7,
  '0193f000-0000-7000-8000-00000000f0f1'::uuid f1;

INSERT INTO _v SELECT 'structure: legacy tables + views',
  to_regclass('cart_orders_legacy') IS NOT NULL
  AND (SELECT relkind FROM pg_class WHERE relname = 'cart_orders') = 'v'
  AND (SELECT relkind FROM pg_class WHERE relname = 'cart_order_items') = 'v'
  AND (SELECT relkind FROM pg_class WHERE relname = 'cart_order_timeline_events') = 'v', NULL;

-- C1 unpaired: same id, hidden from orders, values/items/events moved
INSERT INTO _v SELECT 'C1 unpaired moved with same id, hidden from orders',
  EXISTS (SELECT 1 FROM all_orders a, _ids WHERE a.id = c1 AND a.pipeline = 'cart' AND a.graduated_at IS NULL AND a.status = 'CS_ENGAGED' AND a.total_amount = 20000)
  AND NOT EXISTS (SELECT 1 FROM orders o, _ids WHERE o.id = c1)
  AND EXISTS (SELECT 1 FROM cart_orders v, _ids WHERE v.id = c1 AND v.status = 'CS_ENGAGED' AND v.graduated_order_id IS NULL), NULL;
INSERT INTO _v SELECT 'C1 items (2) and events (2, incl. CS_COMMENT)',
  (SELECT count(*) FROM cart_order_items i, _ids WHERE i.cart_order_id = c1) = 2
  AND (SELECT count(*) FROM cart_order_timeline_events e, _ids WHERE e.cart_order_id = c1) = 2
  AND EXISTS (SELECT 1 FROM order_timeline_events e, _ids WHERE e.order_id = c1 AND e.event_type = 'CS_COMMENT'), NULL;

INSERT INTO _v SELECT 'C1 event naming a deleted branch: branch empty, old id kept in metadata',
  EXISTS (SELECT 1 FROM order_timeline_events e WHERE e.id = '0193f000-0000-7000-8000-0000000e1102'
          AND e.branch_id IS NULL AND e.metadata->>'missing_branch_id' = '0193f000-0000-7000-8000-0000000dead1'), NULL;

-- C2 CONVERTED -> DELETED + note
INSERT INTO _v SELECT 'C2 CONVERTED became DELETED with deleted_at and a note',
  EXISTS (SELECT 1 FROM all_orders a, _ids WHERE a.id = c2 AND a.status = 'DELETED' AND a.deleted_at IS NOT NULL)
  AND EXISTS (SELECT 1 FROM order_timeline_events e, _ids WHERE e.order_id = c2 AND e.metadata->>'reason' = 'CART_CONVERTED_TO_DELETED'), NULL;

-- C3 deleted stays deleted
INSERT INTO _v SELECT 'C3 deleted stays deleted',
  EXISTS (SELECT 1 FROM cart_orders v, _ids WHERE v.id = c3 AND v.status = 'DELETED' AND v.deleted_at = '2026-11-04 10:00+00'), NULL;

-- C4 copy wins (remittance + retrack)
INSERT INTO _v SELECT 'C4 pair: copy row survives with its values, marked cart + graduated',
  EXISTS (SELECT 1 FROM all_orders a, _ids WHERE a.id = k4 AND a.pipeline = 'cart' AND a.graduated_at IS NOT NULL
          AND a.status = 'CONFIRMED' AND a.total_amount = 28000 AND a.source_cart_id = '0193f000-0000-7000-8000-0000000aa004')
  AND NOT EXISTS (SELECT 1 FROM all_orders a, _ids WHERE a.id = c4)
  AND EXISTS (SELECT 1 FROM cart_orders v, _ids WHERE v.id = k4 AND v.graduated_order_id = k4 AND v.status = 'CONFIRMED')
  AND EXISTS (SELECT 1 FROM orders o, _ids WHERE o.id = k4), NULL;
INSERT INTO _v SELECT 'C4 copy items kept (qty 2 @ 14000), later cart event added once, copied one not duplicated',
  (SELECT string_agg(quantity || '@' || unit_price, ',') FROM order_items i, _ids WHERE i.order_id = k4) = '2@14000.00'
  AND (SELECT count(*) FROM order_timeline_events e, _ids WHERE e.order_id = k4 AND e.event_type = 'ORDER_REMITTED') = 1
  AND (SELECT count(*) FROM order_timeline_events e, _ids WHERE e.order_id = k4 AND e.event_type = 'ORDER_RECEIVED') = 1,
  (SELECT string_agg(quantity || '@' || unit_price, ',') FROM order_items i, _ids WHERE i.order_id = k4);
INSERT INTO _v SELECT 'C4 remittance still on the surviving row',
  EXISTS (SELECT 1 FROM delivery_remittance_orders d, _ids WHERE d.order_id = k4), NULL;
INSERT INTO _v SELECT 'A1 abandoned cart now points at C4 copy',
  (SELECT duplicate_of_cart_order_id FROM cart_abandonments WHERE id = '0193f000-0000-7000-8000-0000000aa009') = (SELECT k4 FROM _ids), NULL;

-- C5 cart wins (no money, no retrack, differs)
INSERT INTO _v SELECT 'C5 pair: cart values win (CS_ENGAGED, 45000, CS set, 3 items)',
  EXISTS (SELECT 1 FROM all_orders a, _ids WHERE a.id = k5 AND a.status = 'CS_ENGAGED' AND a.total_amount = 45000 AND a.assigned_cs_id = '0193f000-0000-7000-8000-00000000c002')
  AND (SELECT sum(quantity) FROM order_items i, _ids WHERE i.order_id = k5) = 3,
  (SELECT status || ' ' || total_amount FROM all_orders a, _ids WHERE a.id = k5);

-- C6 identical pair; C8 duplicate_of_id remapped to C6 copy
INSERT INTO _v SELECT 'C6 identical pair unchanged',
  EXISTS (SELECT 1 FROM all_orders a, _ids WHERE a.id = k6 AND a.status = 'DELIVERED' AND a.total_amount = 15000 AND a.pipeline = 'cart'), NULL;
INSERT INTO _v SELECT 'C8 duplicate_of_id remapped to C6 copy',
  (SELECT duplicate_of_id FROM all_orders a, _ids WHERE a.id = c8) = (SELECT k6 FROM _ids), NULL;

-- C7 copy remitted with stock wins over cart deletion
INSERT INTO _v SELECT 'C7 pair: copy stays live REMITTED (cart deletion ignored, money exists)',
  EXISTS (SELECT 1 FROM all_orders a, _ids WHERE a.id = k7 AND a.status = 'REMITTED' AND a.deleted_at IS NULL), NULL;

-- F1 funnel untouched
INSERT INTO _v SELECT 'F1 funnel order untouched',
  EXISTS (SELECT 1 FROM orders o, _ids WHERE o.id = f1 AND o.pipeline = 'funnel' AND o.status = 'CS_ASSIGNED' AND o.graduated_at IS NULL), NULL;

-- Legacy is read-only
DO $$ BEGIN
  BEGIN
    UPDATE cart_orders_legacy SET customer_name = 'x' WHERE id = '0193f000-0000-7000-8000-000000000ca1';
    INSERT INTO _v VALUES ('legacy tables are read-only', false, 'update succeeded');
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO _v VALUES ('legacy tables are read-only', SQLERRM LIKE '%read-only%', SQLERRM);
  END;
END $$;

-- Writes through the views (what the existing cart code does)
DO $$
DECLARE _id uuid := uuidv7(); _r record; _n int;
BEGIN
  INSERT INTO cart_orders (id, source_cart_id, customer_name, customer_phone_hash, total_amount, branch_id, servicing_branch_id, order_source)
  VALUES (_id, '0193f000-0000-7000-8000-0000000aa001', 'W1', 'cut-hash-w1', 5000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'online')
  RETURNING * INTO _r;
  INSERT INTO _v VALUES ('view insert: defaults applied, RETURNING row',
    _r.id = _id AND _r.status = 'UNPROCESSED' AND _r.order_number > 0 AND _r.callback_attempts = 0 AND _r.currency_code = 'NGN' AND _r.created_at IS NOT NULL,
    _r.status || ' ' || _r.order_number);
  INSERT INTO _v SELECT 'view insert: lands in all_orders as hidden cart row',
    EXISTS (SELECT 1 FROM all_orders WHERE id = _id AND pipeline = 'cart' AND graduated_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM orders WHERE id = _id), NULL;

  INSERT INTO cart_order_items (cart_order_id, product_id, quantity, unit_price)
  VALUES (_id, '0193f000-0000-7000-8000-00000000d001', 2, 2500);
  INSERT INTO cart_order_timeline_events (cart_order_id, event_type, description)
  VALUES (_id, 'CS_COMMENT', 'note');
  INSERT INTO _v SELECT 'view insert: items + events',
    (SELECT count(*) FROM cart_order_items WHERE cart_order_id = _id) = 1
    AND (SELECT count(*) FROM cart_order_timeline_events WHERE cart_order_id = _id) = 1, NULL;

  UPDATE cart_orders SET status = 'CS_ENGAGED', assigned_cs_id = '0193f000-0000-7000-8000-00000000c002' WHERE id = _id RETURNING * INTO _r;
  INSERT INTO _v VALUES ('view update: RETURNING new values', _r.status = 'CS_ENGAGED' AND _r.assigned_cs_id IS NOT NULL, _r.status);

  UPDATE cart_orders SET status = 'DELIVERED', graduated_order_id = _id WHERE id = _id;
  INSERT INTO _v SELECT 'view update: graduation marks graduated_at, row appears in orders once',
    (SELECT count(*) FROM orders WHERE id = _id) = 1
    AND (SELECT graduated_at IS NOT NULL FROM all_orders WHERE id = _id), NULL;

  SELECT count(*) INTO _n FROM all_orders_history WHERE id = _id;
  INSERT INTO _v VALUES ('history captured for view writes', _n >= 2, _n::text);

  DELETE FROM cart_order_timeline_events WHERE cart_order_id = _id;
  DELETE FROM cart_order_items WHERE cart_order_id = _id;
  DELETE FROM cart_orders WHERE id = _id;
  INSERT INTO _v SELECT 'view delete removes the row', NOT EXISTS (SELECT 1 FROM all_orders WHERE id = _id), NULL;
END $$;

SELECT CASE WHEN ok THEN 'ok   ' ELSE 'FAIL ' END || name || coalesce('  [' || detail || ']', '') FROM _v;
SELECT 'failures: ' || count(*) FILTER (WHERE NOT ok) FROM _v;
