-- Checks after migration 0372 on the seed.sql fixtures. Prints one line per
-- check: "ok <name>" or "FAIL <name> ...". Ends with the number of failures.

CREATE TEMP TABLE _v (name text, ok boolean, detail text);
CREATE TEMP VIEW _ids AS SELECT
  '0193f000-0000-7000-8000-000000000f01'::uuid u1, '0193f000-0000-7000-8000-000000000f02'::uuid u2,
  '0193f000-0000-7000-8000-000000000f03'::uuid p3, '0193f000-0000-7000-8000-000000000f04'::uuid p4,
  '0193f000-0000-7000-8000-000000000f05'::uuid p5, '0193f000-0000-7000-8000-000000000f06'::uuid b6,
  '0193f000-0000-7000-8000-000000000f07'::uuid r7, '0193f000-0000-7000-8000-000000000f08'::uuid u8,
  '0193f000-0000-7000-8000-000000000fc3'::uuid k3, '0193f000-0000-7000-8000-000000000fc4'::uuid k4,
  '0193f000-0000-7000-8000-000000000fc5'::uuid k5,
  '0193f000-0000-7000-8000-0000000005a1'::uuid s1, '0193f000-0000-7000-8000-0000000005a2'::uuid s2;

INSERT INTO _v SELECT 'structure: legacy tables + views + id map',
  to_regclass('follow_up_orders_legacy') IS NOT NULL AND to_regclass('cutover_0372_follow_up_ids') IS NOT NULL
  AND (SELECT relkind FROM pg_class WHERE relname = 'follow_up_orders') = 'v'
  AND (SELECT relkind FROM pg_class WHERE relname = 'follow_up_order_items') = 'v'
  AND (SELECT relkind FROM pg_class WHERE relname = 'follow_up_order_timeline_events') = 'v', NULL;
INSERT INTO _v SELECT 'orders view has the new column (orders-view spec)',
  EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'graduation_blocked_by_id')
  AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'all_orders_history' AND column_name = 'graduation_blocked_by_id'), NULL;

INSERT INTO _v SELECT 'U1 unpaired: same id, hidden from orders, source link, values',
  EXISTS (SELECT 1 FROM all_orders a, _ids WHERE a.id = u1 AND a.pipeline = 'follow_up' AND a.graduated_at IS NULL
          AND a.status = 'CS_ENGAGED' AND a.total_amount = 20000 AND a.follow_up_source_order_id = s1 AND a.is_follow_up)
  AND NOT EXISTS (SELECT 1 FROM orders o, _ids WHERE o.id = u1)
  AND EXISTS (SELECT 1 FROM follow_up_orders v, _ids WHERE v.id = u1 AND v.source_order_id = s1 AND v.graduated_order_id IS NULL AND v.order_source = 'follow-up'), NULL;
INSERT INTO _v SELECT 'U1 items (2) and events (2, incl. CS_COMMENT)',
  (SELECT count(*) FROM follow_up_order_items i, _ids WHERE i.follow_up_order_id = u1) = 2
  AND (SELECT count(*) FROM follow_up_order_timeline_events e, _ids WHERE e.follow_up_order_id = u1) = 2, NULL;
INSERT INTO _v SELECT 'U1 event naming a deleted branch: branch empty, old id in metadata',
  EXISTS (SELECT 1 FROM order_timeline_events e WHERE e.id = '0193f000-0000-7000-8000-0000000fe102'
          AND e.branch_id IS NULL AND e.metadata->>'missing_branch_id' = '0193f000-0000-7000-8000-0000000dead1'), NULL;
INSERT INTO _v SELECT 'U2 deleted stays as it was (DELETED, no deleted_at)',
  EXISTS (SELECT 1 FROM follow_up_orders v, _ids WHERE v.id = u2 AND v.status = 'DELETED' AND v.deleted_at IS NULL AND v.order_source = 'online'), NULL;

INSERT INTO _v SELECT 'P3 pair: copy survives with its values, marked follow_up + graduated',
  EXISTS (SELECT 1 FROM all_orders a, _ids WHERE a.id = k3 AND a.pipeline = 'follow_up' AND a.graduated_at IS NOT NULL
          AND a.status = 'CONFIRMED' AND a.total_amount = 28000 AND a.order_source = 'graduated_follow_up')
  AND NOT EXISTS (SELECT 1 FROM all_orders a, _ids WHERE a.id = p3)
  AND EXISTS (SELECT 1 FROM follow_up_orders v, _ids WHERE v.id = k3 AND v.graduated_order_id = k3 AND v.status = 'CONFIRMED')
  AND EXISTS (SELECT 1 FROM orders o, _ids WHERE o.id = k3)
  AND EXISTS (SELECT 1 FROM cutover_0372_follow_up_ids m, _ids WHERE m.follow_up_id = p3 AND m.row_id = k3 AND m.kind = 'pair'), NULL;
INSERT INTO _v SELECT 'P3 copy items kept, later FU event added once, copied one not duplicated',
  (SELECT string_agg(quantity || '@' || unit_price, ',') FROM order_items i, _ids WHERE i.order_id = k3) = '2@14000.00'
  AND (SELECT count(*) FROM order_timeline_events e, _ids WHERE e.order_id = k3 AND e.event_type = 'ORDER_ARCHIVED') = 1
  AND (SELECT count(*) FROM order_timeline_events e, _ids WHERE e.order_id = k3 AND e.event_type = 'ORDER_RECEIVED') = 1, NULL;
INSERT INTO _v SELECT 'A1 abandoned cart now points at P3 copy',
  (SELECT duplicate_of_follow_up_order_id FROM cart_abandonments WHERE id = '0193f000-0000-7000-8000-0000000aa001') = (SELECT k3 FROM _ids), NULL;

INSERT INTO _v SELECT 'P4 pair: copy values win even without money (DELIVERED, 15000, 1 item)',
  EXISTS (SELECT 1 FROM all_orders a, _ids WHERE a.id = k4 AND a.status = 'DELIVERED' AND a.total_amount = 15000 AND a.assigned_cs_id IS NULL)
  AND (SELECT sum(quantity) FROM order_items i, _ids WHERE i.order_id = k4) = 1
  AND EXISTS (SELECT 1 FROM follow_up_orders v, _ids WHERE v.id = k4 AND v.status = 'DELIVERED'),
  (SELECT status || ' ' || total_amount FROM all_orders a, _ids WHERE a.id = k4);

INSERT INTO _v SELECT 'P5 identical pair: source link filled; U8 duplicate_of_id now P5 copy',
  EXISTS (SELECT 1 FROM all_orders a, _ids WHERE a.id = k5 AND a.status = 'DELIVERED' AND a.pipeline = 'follow_up' AND a.follow_up_source_order_id = s2)
  AND (SELECT duplicate_of_id FROM all_orders a, _ids WHERE a.id = u8) = (SELECT k5 FROM _ids), NULL;

INSERT INTO _v SELECT 'B6 blocked graduation: view keeps the other order id, row hidden from orders',
  EXISTS (SELECT 1 FROM follow_up_orders v, _ids WHERE v.id = b6 AND v.graduated_order_id = s2 AND v.status = 'DELIVERED')
  AND EXISTS (SELECT 1 FROM all_orders a, _ids WHERE a.id = b6 AND a.graduation_blocked_by_id = s2 AND a.graduated_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM orders o, _ids WHERE o.id = b6), NULL;

INSERT INTO _v SELECT 'R7 shared id: new id + number, cart order K7 untouched, items/events/invoice follow',
  (SELECT m.kind = 'renumbered' AND m.old_order_number = 990000007 FROM cutover_0372_follow_up_ids m, _ids WHERE m.follow_up_id = r7)
  AND EXISTS (SELECT 1 FROM follow_up_orders v JOIN cutover_0372_follow_up_ids m ON m.row_id = v.id, _ids
              WHERE m.follow_up_id = r7 AND v.order_number <> 990000007 AND v.customer_name = 'R7' AND v.status = 'DELETED')
  AND EXISTS (SELECT 1 FROM cart_orders c, _ids WHERE c.id = r7 AND c.customer_name = 'K7' AND c.order_number = 990000007)
  AND (SELECT count(*) FROM follow_up_order_items i JOIN cutover_0372_follow_up_ids m ON m.row_id = i.follow_up_order_id, _ids WHERE m.follow_up_id = r7) = 1
  AND (SELECT count(*) FROM cart_order_items i, _ids WHERE i.cart_order_id = r7) = 1
  AND (SELECT count(*) FROM follow_up_order_timeline_events e JOIN cutover_0372_follow_up_ids m ON m.row_id = e.follow_up_order_id, _ids WHERE m.follow_up_id = r7) = 2
  AND (SELECT i.order_id FROM invoices i WHERE i.id = '0193f000-0000-7000-8000-00000000a7f3') = (SELECT row_id FROM cutover_0372_follow_up_ids, _ids WHERE follow_up_id = r7), NULL;

INSERT INTO _v SELECT 'S1/S2 funnel orders untouched',
  (SELECT count(*) FROM orders o, _ids WHERE o.id IN (s1, s2) AND o.pipeline = 'funnel') = 2, NULL;

DO $$ BEGIN
  BEGIN
    UPDATE follow_up_orders_legacy SET customer_name = 'x' WHERE id = '0193f000-0000-7000-8000-000000000f01';
    INSERT INTO _v VALUES ('legacy tables are read-only', false, 'update succeeded');
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO _v VALUES ('legacy tables are read-only', SQLERRM LIKE '%read-only%', SQLERRM);
  END;
END $$;

-- Writes through the views (what the existing follow-up code does)
DO $$
DECLARE _id uuid := uuidv7(); _r record; _n int;
BEGIN
  INSERT INTO follow_up_orders (id, source_order_id, customer_name, customer_phone_hash, total_amount, branch_id, servicing_branch_id, order_source)
  VALUES (_id, '0193f000-0000-7000-8000-0000000005a1', 'W1', 'fu-hash-w1', 5000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'follow-up')
  RETURNING * INTO _r;
  INSERT INTO _v VALUES ('view insert: defaults applied, RETURNING row',
    _r.id = _id AND _r.status = 'UNPROCESSED' AND _r.order_number > 0 AND _r.callback_attempts = 0 AND _r.currency_code = 'NGN'
    AND _r.created_at IS NOT NULL AND _r.source_order_id = '0193f000-0000-7000-8000-0000000005a1' AND _r.graduated_order_id IS NULL,
    _r.status || ' ' || _r.order_number);
  INSERT INTO _v SELECT 'view insert: lands in all_orders as hidden follow-up row',
    EXISTS (SELECT 1 FROM all_orders WHERE id = _id AND pipeline = 'follow_up' AND graduated_at IS NULL AND is_follow_up
            AND follow_up_source_order_id = '0193f000-0000-7000-8000-0000000005a1')
    AND NOT EXISTS (SELECT 1 FROM orders WHERE id = _id), NULL;

  INSERT INTO follow_up_order_items (follow_up_order_id, product_id, quantity, unit_price)
  VALUES (_id, '0193f000-0000-7000-8000-00000000d001', 2, 2500);
  INSERT INTO follow_up_order_timeline_events (follow_up_order_id, event_type, description)
  VALUES (_id, 'CS_COMMENT', 'note');
  INSERT INTO _v SELECT 'view insert: items + events',
    (SELECT count(*) FROM follow_up_order_items WHERE follow_up_order_id = _id) = 1
    AND (SELECT count(*) FROM follow_up_order_timeline_events WHERE follow_up_order_id = _id) = 1, NULL;

  UPDATE follow_up_orders SET status = 'CS_ENGAGED', assigned_cs_id = '0193f000-0000-7000-8000-00000000c002' WHERE id = _id RETURNING * INTO _r;
  INSERT INTO _v VALUES ('view update: RETURNING new values, source link kept',
    _r.status = 'CS_ENGAGED' AND _r.assigned_cs_id IS NOT NULL AND _r.source_order_id = '0193f000-0000-7000-8000-0000000005a1', _r.status);

  -- graduation skipped as a duplicate: another order's id
  UPDATE follow_up_orders SET graduated_order_id = '0193f000-0000-7000-8000-0000000005a1' WHERE id = _id;
  INSERT INTO _v SELECT 'view update: another order id = blocked, still hidden',
    (SELECT graduated_order_id FROM follow_up_orders WHERE id = _id) = '0193f000-0000-7000-8000-0000000005a1'
    AND NOT EXISTS (SELECT 1 FROM orders WHERE id = _id), NULL;
  BEGIN
    UPDATE follow_up_orders SET graduated_order_id = '0193f000-0000-7000-8000-0000000005a2'
    WHERE id = '0193f000-0000-7000-8000-000000000f08';
    INSERT INTO _v VALUES ('one order blocks at most one follow-up (old unique rule kept)', false, 'second block accepted');
  EXCEPTION WHEN unique_violation THEN
    INSERT INTO _v VALUES ('one order blocks at most one follow-up (old unique rule kept)', true, NULL);
  END;
  UPDATE follow_up_orders SET graduated_order_id = NULL WHERE id = _id;

  UPDATE follow_up_orders SET status = 'DELIVERED', graduated_order_id = _id WHERE id = _id;
  INSERT INTO _v SELECT 'view update: own id = graduated, row appears in orders once, block cleared',
    (SELECT count(*) FROM orders WHERE id = _id) = 1
    AND (SELECT graduated_at IS NOT NULL AND graduation_blocked_by_id IS NULL FROM all_orders WHERE id = _id), NULL;
  UPDATE follow_up_orders SET customer_name = 'W1b' WHERE id = _id;
  INSERT INTO _v SELECT 'view update on a graduated row keeps it graduated',
    (SELECT count(*) FROM orders WHERE id = _id AND customer_name = 'W1b') = 1, NULL;

  SELECT count(*) INTO _n FROM all_orders_history WHERE id = _id;
  INSERT INTO _v VALUES ('history captured for view writes', _n >= 2, _n::text);

  DELETE FROM follow_up_order_timeline_events WHERE follow_up_order_id = _id;
  DELETE FROM follow_up_order_items WHERE follow_up_order_id = _id;
  DELETE FROM follow_up_orders WHERE id = _id;
  INSERT INTO _v SELECT 'view delete removes the row', NOT EXISTS (SELECT 1 FROM all_orders WHERE id = _id), NULL;
END $$;

SELECT CASE WHEN ok THEN 'ok   ' ELSE 'FAIL ' END || name || coalesce('  [' || detail || ']', '') FROM _v;
SELECT 'failures: ' || count(*) FILTER (WHERE NOT ok) FROM _v;
