#!/bin/bash
# usage: undo-test.sh <base_db> <scratch_db>
# seed -> 0371 -> writes through the new structure -> undo -> checks.
set -euo pipefail
BASE=$1; DB=$2; HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../../../.." && pwd)
dropdb --if-exists "$DB" 2>/dev/null; createdb -T "$BASE" "$DB"
P="psql -v ON_ERROR_STOP=1 -qAt $DB"
$P -f "$HERE/seed.sql" >/dev/null
$P -c "CREATE TABLE _undo_before AS SELECT id, order_number, status, total_amount, deleted_at, graduated_order_id FROM cart_orders" >/dev/null
$P -c "CREATE TABLE _undo_orders_before AS SELECT id, status, total_amount FROM orders WHERE pipeline = 'funnel' AND source_cart_order_id IS NULL" >/dev/null
$P -1 -f "$ROOT/packages/shared/drizzle/0371_cart_orders_into_all_orders.sql" >/dev/null
$P -c "INSERT INTO _yannis_applied_migrations(filename) VALUES ('0371_cart_orders_into_all_orders.sql')" >/dev/null
# Writes after the move: a new cart order graduated in place, a new one not
# graduated, an update to an unpaired one, a status change on a pair.
$P >/dev/null <<'SQL'
SELECT set_config('yannis.current_user_id', '00000000-0000-0000-0000-000000000002', false);
INSERT INTO cart_orders (id, source_cart_id, customer_name, customer_phone_hash, total_amount, branch_id, servicing_branch_id, order_source)
VALUES ('0193f000-0000-7000-8000-0000000000e1', '0193f000-0000-7000-8000-0000000aa001', 'N1', 'h-n1', 7000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'online'),
       ('0193f000-0000-7000-8000-0000000000e2', '0193f000-0000-7000-8000-0000000aa001', 'N2', 'h-n2', 8000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'online');
INSERT INTO cart_order_items (cart_order_id, product_id, quantity, unit_price) VALUES
  ('0193f000-0000-7000-8000-0000000000e1', '0193f000-0000-7000-8000-00000000d001', 1, 7000),
  ('0193f000-0000-7000-8000-0000000000e2', '0193f000-0000-7000-8000-00000000d001', 1, 8000);
UPDATE cart_orders SET status = 'DELIVERED', graduated_order_id = id WHERE id = '0193f000-0000-7000-8000-0000000000e1';
UPDATE cart_orders SET status = 'CONFIRMED' WHERE id = '0193f000-0000-7000-8000-000000000ca1';
UPDATE all_orders SET status = 'REMITTED' WHERE id = '0193f000-0000-7000-8000-000000000cc6';
SQL
echo "0371 applied + writes"
$P -1 -f "$ROOT/scripts/ops/one-off/2026-12-cart-cutover-undo.sql" >/dev/null
echo "undo applied"
$P <<'SQL'
CREATE TEMP TABLE _v (name text, ok boolean, detail text);
INSERT INTO _v SELECT 'tables are back', (SELECT relkind FROM pg_class WHERE relname = 'cart_orders') = 'r'
  AND to_regclass('cart_orders_legacy') IS NULL AND to_regclass('cutover_0371_cart_pairs') IS NULL
  AND NOT EXISTS (SELECT 1 FROM _yannis_applied_migrations WHERE filename LIKE '0371%'), NULL;
INSERT INTO _v SELECT 'no cart rows left in all_orders', NOT EXISTS (SELECT 1 FROM all_orders WHERE pipeline = 'cart'), NULL;
INSERT INTO _v SELECT 'every old cart order is back with its number', NOT EXISTS (SELECT 1 FROM _undo_before b WHERE NOT EXISTS (SELECT 1 FROM cart_orders c WHERE c.id = b.id AND c.order_number = b.order_number)), NULL;
INSERT INTO _v SELECT 'untouched cart orders have their old values',
  NOT EXISTS (SELECT 1 FROM _undo_before b JOIN cart_orders c ON c.id = b.id
              WHERE b.id NOT IN ('0193f000-0000-7000-8000-000000000ca1', '0193f000-0000-7000-8000-000000000ca5', '0193f000-0000-7000-8000-000000000ca6', '0193f000-0000-7000-8000-000000000ca4', '0193f000-0000-7000-8000-000000000ca7')
                AND (c.status, c.total_amount, c.deleted_at, c.graduated_order_id) IS DISTINCT FROM (b.status, b.total_amount, b.deleted_at, b.graduated_order_id)),
  (SELECT string_agg(c.id::text || ' ' || c.status, ', ') FROM _undo_before b JOIN cart_orders c ON c.id = b.id WHERE (c.status, c.total_amount, c.deleted_at, c.graduated_order_id) IS DISTINCT FROM (b.status, b.total_amount, b.deleted_at, b.graduated_order_id));
INSERT INTO _v SELECT 'C2 is CONVERTED again', (SELECT status FROM cart_orders WHERE id = '0193f000-0000-7000-8000-000000000ca2') = 'CONVERTED', NULL;
INSERT INTO _v SELECT 'update after the move kept (C1 CONFIRMED, items back)',
  (SELECT status FROM cart_orders WHERE id = '0193f000-0000-7000-8000-000000000ca1') = 'CONFIRMED'
  AND (SELECT count(*) FROM cart_order_items WHERE cart_order_id = '0193f000-0000-7000-8000-000000000ca1') = 2
  AND (SELECT count(*) FROM cart_order_timeline_events WHERE cart_order_id = '0193f000-0000-7000-8000-000000000ca1') >= 2, NULL;
INSERT INTO _v SELECT 'pair status change mirrored (C6 REMITTED, copy kept)',
  (SELECT status FROM cart_orders WHERE id = '0193f000-0000-7000-8000-000000000ca6') = 'REMITTED'
  AND (SELECT graduated_order_id FROM cart_orders WHERE id = '0193f000-0000-7000-8000-000000000ca6') = '0193f000-0000-7000-8000-000000000cc6'
  AND EXISTS (SELECT 1 FROM orders WHERE id = '0193f000-0000-7000-8000-000000000cc6' AND pipeline = 'funnel' AND graduated_at IS NULL), NULL;
INSERT INTO _v SELECT 'new not-graduated cart order (N2) back in cart_orders, out of all_orders',
  EXISTS (SELECT 1 FROM cart_orders WHERE id = '0193f000-0000-7000-8000-0000000000e2' AND status = 'UNPROCESSED' AND graduated_order_id IS NULL)
  AND (SELECT count(*) FROM cart_order_items WHERE cart_order_id = '0193f000-0000-7000-8000-0000000000e2') = 1
  AND NOT EXISTS (SELECT 1 FROM all_orders WHERE id = '0193f000-0000-7000-8000-0000000000e2'), NULL;
INSERT INTO _v SELECT 'in-place graduated (N1) is an orders row with a new cart row pointing at it',
  EXISTS (SELECT 1 FROM orders o JOIN cart_orders c ON c.graduated_order_id = o.id AND o.source_cart_order_id = c.id
          WHERE o.id = '0193f000-0000-7000-8000-0000000000e1' AND c.id <> o.id AND c.status = 'DELIVERED'
            AND (SELECT count(*) FROM cart_order_items i WHERE i.cart_order_id = c.id) = 1), NULL;
INSERT INTO _v SELECT 'A1 abandonment points at C4 again',
  (SELECT duplicate_of_cart_order_id FROM cart_abandonments WHERE id = '0193f000-0000-7000-8000-0000000aa009') = '0193f000-0000-7000-8000-000000000ca4', NULL;
INSERT INTO _v SELECT 'funnel orders untouched',
  NOT EXISTS (SELECT 1 FROM _undo_orders_before b LEFT JOIN orders o ON o.id = b.id WHERE (o.status, o.total_amount) IS DISTINCT FROM (b.status, b.total_amount)), NULL;
INSERT INTO _v SELECT 'cart_orders is writable again', true, NULL;
UPDATE cart_orders SET customer_name = customer_name WHERE id = '0193f000-0000-7000-8000-000000000ca3';
INSERT INTO _v SELECT '0371 can run again', true, NULL;
SELECT CASE WHEN ok THEN 'ok   ' ELSE 'FAIL ' END || name || coalesce('  [' || detail || ']', '') FROM _v;
SELECT 'failures: ' || count(*) FILTER (WHERE NOT ok) FROM _v;
SQL
# and the migration applies cleanly a second time
$P -c "DROP TABLE _undo_before, _undo_orders_before" >/dev/null
$P -1 -f "$ROOT/packages/shared/drizzle/0371_cart_orders_into_all_orders.sql" >/dev/null && echo "0371 re-applied after undo: ok"
