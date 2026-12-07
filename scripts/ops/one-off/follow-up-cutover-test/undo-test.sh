#!/bin/bash
# usage: undo-test.sh <base_db_at_0371> <scratch_db>
# seed -> 0372 -> writes through the new structure -> undo -> checks -> 0372 again.
set -euo pipefail
BASE=$1; DB=$2; HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../../../.." && pwd)
MIG="$ROOT/packages/shared/drizzle/0372_follow_up_orders_into_all_orders.sql"
dropdb --if-exists "$DB" 2>/dev/null; createdb -T "$BASE" "$DB"
P="psql -v ON_ERROR_STOP=1 -qAt $DB"
$P -f "$HERE/seed.sql" >/dev/null
$P -c "CREATE TABLE _undo_before AS SELECT id, order_number, status, total_amount, deleted_at, graduated_order_id, source_order_id FROM follow_up_orders" >/dev/null
$P -c "CREATE TABLE _undo_orders_before AS SELECT id, status, total_amount FROM orders WHERE source_follow_up_order_id IS NULL" >/dev/null
$P -c "CREATE TABLE _undo_counts AS SELECT (SELECT count(*) FROM follow_up_order_items) items, (SELECT count(*) FROM follow_up_order_timeline_events) events" >/dev/null
$P -1 -f "$MIG" >/dev/null
$P -c "INSERT INTO _yannis_applied_migrations(filename) VALUES ('0372_follow_up_orders_into_all_orders.sql')" >/dev/null
# Writes after the move: one new follow-up graduated in place (as release A
# does), one new not graduated, an update to U1, a status change on pair P5's
# row, a new graduation blocked by S2.
$P >/dev/null <<'SQL'
SELECT set_config('yannis.current_user_id', '00000000-0000-0000-0000-000000000002', false);
INSERT INTO follow_up_orders (id, source_order_id, customer_name, customer_phone_hash, total_amount, branch_id, servicing_branch_id, order_source)
VALUES ('0193f000-0000-7000-8000-0000000000e1', '0193f000-0000-7000-8000-0000000005a1', 'N1', 'h-n1', 7000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'follow-up'),
       ('0193f000-0000-7000-8000-0000000000e2', NULL, 'N2', 'h-n2', 8000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'follow-up'),
       ('0193f000-0000-7000-8000-0000000000e3', NULL, 'N3', 'h-n3', 9000, '0193f000-0000-7000-8000-00000000b001', '0193f000-0000-7000-8000-00000000b001', 'follow-up');
INSERT INTO follow_up_order_items (follow_up_order_id, product_id, quantity, unit_price) VALUES
  ('0193f000-0000-7000-8000-0000000000e1', '0193f000-0000-7000-8000-00000000d001', 1, 7000),
  ('0193f000-0000-7000-8000-0000000000e2', '0193f000-0000-7000-8000-00000000d001', 1, 8000);
UPDATE follow_up_orders SET status = 'DELIVERED' WHERE id = '0193f000-0000-7000-8000-0000000000e1';
UPDATE all_orders SET graduated_at = now(), is_delivered_follow_up = true, order_source = 'graduated_follow_up'
WHERE id = '0193f000-0000-7000-8000-0000000000e1';
UPDATE follow_up_orders SET status = 'DELIVERED', graduated_order_id = '0193f000-0000-7000-8000-0000000005a1' WHERE id = '0193f000-0000-7000-8000-0000000000e3';
UPDATE follow_up_orders SET status = 'CONFIRMED' WHERE id = '0193f000-0000-7000-8000-000000000f01';
UPDATE all_orders SET status = 'REMITTED' WHERE id = '0193f000-0000-7000-8000-000000000fc5';
SQL
echo "0372 applied + writes"
$P -1 -f "$ROOT/scripts/ops/one-off/2026-12-follow-up-cutover-undo.sql" >/dev/null
echo "undo applied"
$P <<'SQL'
CREATE TEMP TABLE _v (name text, ok boolean, detail text);
INSERT INTO _v SELECT 'tables are back', (SELECT relkind FROM pg_class WHERE relname = 'follow_up_orders') = 'r'
  AND to_regclass('follow_up_orders_legacy') IS NULL AND to_regclass('cutover_0372_follow_up_ids') IS NULL
  AND NOT EXISTS (SELECT 1 FROM _yannis_applied_migrations WHERE filename LIKE '0372%')
  AND to_regclass('cart_orders_legacy') IS NOT NULL, NULL;
INSERT INTO _v SELECT 'no follow-up rows left in all_orders', NOT EXISTS (SELECT 1 FROM all_orders WHERE pipeline = 'follow_up'), NULL;
INSERT INTO _v SELECT 'every old follow-up order is back with its id and number',
  NOT EXISTS (SELECT 1 FROM _undo_before b WHERE NOT EXISTS (SELECT 1 FROM follow_up_orders f WHERE f.id = b.id AND f.order_number = b.order_number)), NULL;
INSERT INTO _v SELECT 'untouched follow-up orders have their old values',
  NOT EXISTS (SELECT 1 FROM _undo_before b JOIN follow_up_orders f ON f.id = b.id
              WHERE b.id NOT IN ('0193f000-0000-7000-8000-000000000f01', '0193f000-0000-7000-8000-000000000f03', '0193f000-0000-7000-8000-000000000f04', '0193f000-0000-7000-8000-000000000f05')
                AND (f.status, f.total_amount, f.deleted_at, f.graduated_order_id, f.source_order_id) IS DISTINCT FROM (b.status, b.total_amount, b.deleted_at, b.graduated_order_id, b.source_order_id)),
  (SELECT string_agg(f.id::text || ' ' || f.status, ', ') FROM _undo_before b JOIN follow_up_orders f ON f.id = b.id
   WHERE (f.status, f.total_amount, f.deleted_at, f.graduated_order_id, f.source_order_id) IS DISTINCT FROM (b.status, b.total_amount, b.deleted_at, b.graduated_order_id, b.source_order_id));
INSERT INTO _v SELECT 'B6 blocked graduation points at S2 again',
  (SELECT graduated_order_id FROM follow_up_orders WHERE id = '0193f000-0000-7000-8000-000000000f06') = '0193f000-0000-7000-8000-0000000005a2', NULL;
INSERT INTO _v SELECT 'R7 has its old id, number and invoice; cart K7 untouched',
  EXISTS (SELECT 1 FROM follow_up_orders WHERE id = '0193f000-0000-7000-8000-000000000f07' AND order_number = 990000007 AND customer_name = 'R7')
  AND (SELECT order_id FROM invoices WHERE id = '0193f000-0000-7000-8000-00000000a7f3') = '0193f000-0000-7000-8000-000000000f07'
  AND EXISTS (SELECT 1 FROM cart_orders WHERE id = '0193f000-0000-7000-8000-000000000f07' AND customer_name = 'K7'), NULL;
INSERT INTO _v SELECT 'item and event counts restored for old rows',
  (SELECT count(*) FROM follow_up_order_items i WHERE i.follow_up_order_id IN (SELECT id FROM _undo_before)) = (SELECT items FROM _undo_counts)
  AND (SELECT count(*) FROM follow_up_order_timeline_events e WHERE e.follow_up_order_id IN (SELECT id FROM _undo_before)) >= (SELECT events FROM _undo_counts),
  (SELECT count(*) FROM follow_up_order_items i WHERE i.follow_up_order_id IN (SELECT id FROM _undo_before))::text || ' items';
INSERT INTO _v SELECT 'update after the move kept (U1 CONFIRMED, source link, items back)',
  EXISTS (SELECT 1 FROM follow_up_orders WHERE id = '0193f000-0000-7000-8000-000000000f01' AND status = 'CONFIRMED' AND source_order_id = '0193f000-0000-7000-8000-0000000005a1')
  AND (SELECT count(*) FROM follow_up_order_items WHERE follow_up_order_id = '0193f000-0000-7000-8000-000000000f01') = 2, NULL;
INSERT INTO _v SELECT 'pair status change mirrored (P5 REMITTED, copy kept as funnel)',
  (SELECT status FROM follow_up_orders WHERE id = '0193f000-0000-7000-8000-000000000f05') = 'REMITTED'
  AND (SELECT graduated_order_id FROM follow_up_orders WHERE id = '0193f000-0000-7000-8000-000000000f05') = '0193f000-0000-7000-8000-000000000fc5'
  AND EXISTS (SELECT 1 FROM orders WHERE id = '0193f000-0000-7000-8000-000000000fc5' AND pipeline = 'funnel' AND graduated_at IS NULL
              AND source_follow_up_order_id = '0193f000-0000-7000-8000-000000000f05'), NULL;
INSERT INTO _v SELECT 'U8 duplicate_of_id back to P5 follow-up id, A1 back to P3',
  (SELECT duplicate_of_id FROM follow_up_orders WHERE id = '0193f000-0000-7000-8000-000000000f08') = '0193f000-0000-7000-8000-000000000f05'
  AND (SELECT duplicate_of_follow_up_order_id FROM cart_abandonments WHERE id = '0193f000-0000-7000-8000-0000000aa001') = '0193f000-0000-7000-8000-000000000f03', NULL;
INSERT INTO _v SELECT 'new not-graduated (N2) back in follow_up_orders, out of all_orders',
  EXISTS (SELECT 1 FROM follow_up_orders WHERE id = '0193f000-0000-7000-8000-0000000000e2' AND status = 'UNPROCESSED' AND graduated_order_id IS NULL)
  AND (SELECT count(*) FROM follow_up_order_items WHERE follow_up_order_id = '0193f000-0000-7000-8000-0000000000e2') = 1
  AND NOT EXISTS (SELECT 1 FROM all_orders WHERE id = '0193f000-0000-7000-8000-0000000000e2'), NULL;
INSERT INTO _v SELECT 'new blocked (N3) keeps its block',
  (SELECT graduated_order_id FROM follow_up_orders WHERE id = '0193f000-0000-7000-8000-0000000000e3') = '0193f000-0000-7000-8000-0000000005a1'
  AND NOT EXISTS (SELECT 1 FROM all_orders WHERE id = '0193f000-0000-7000-8000-0000000000e3'), NULL;
INSERT INTO _v SELECT 'in-place graduated (N1) is a copy with a new follow-up row pointing at it',
  EXISTS (SELECT 1 FROM orders o JOIN follow_up_orders f ON f.graduated_order_id = o.id AND o.source_follow_up_order_id = f.id
          WHERE o.id = '0193f000-0000-7000-8000-0000000000e1' AND f.id <> o.id AND f.status = 'DELIVERED'
            AND f.source_order_id = '0193f000-0000-7000-8000-0000000005a1'
            AND (SELECT count(*) FROM follow_up_order_items i WHERE i.follow_up_order_id = f.id) = 1), NULL;
INSERT INTO _v SELECT 'funnel orders untouched',
  NOT EXISTS (SELECT 1 FROM _undo_orders_before b LEFT JOIN orders o ON o.id = b.id WHERE (o.status, o.total_amount) IS DISTINCT FROM (b.status, b.total_amount)), NULL;
UPDATE follow_up_orders SET customer_name = customer_name WHERE id = '0193f000-0000-7000-8000-000000000f02';
INSERT INTO _v SELECT 'follow_up_orders is writable again', true, NULL;
SELECT CASE WHEN ok THEN 'ok   ' ELSE 'FAIL ' END || name || coalesce('  [' || detail || ']', '') FROM _v;
SELECT 'failures: ' || count(*) FILTER (WHERE NOT ok) FROM _v;
SQL
$P -c "DROP TABLE _undo_before, _undo_orders_before, _undo_counts" >/dev/null
$P -1 -f "$MIG" >/dev/null && echo "0372 re-applied after undo: ok"
