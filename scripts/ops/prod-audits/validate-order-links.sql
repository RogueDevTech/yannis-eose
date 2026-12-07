-- Orphan check for the NOT VALID foreign keys added in 0365 (READ ONLY part).
-- Run the SELECT. Every row with orphans = 0 can be validated with the matching
-- ALTER below (SHARE UPDATE EXCLUSIVE lock: writes keep flowing). Rows with
-- orphans: find out why before clearing anything.
SELECT 'orders.parent_order_id' AS link, count(*) AS orphans FROM orders o WHERE o.parent_order_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM orders p WHERE p.id = o.parent_order_id)
UNION ALL SELECT 'orders.duplicate_of_id', count(*) FROM orders o WHERE o.duplicate_of_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM orders p WHERE p.id = o.duplicate_of_id)
UNION ALL SELECT 'orders.source_cart_order_id', count(*) FROM orders o WHERE o.source_cart_order_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM cart_orders c WHERE c.id = o.source_cart_order_id)
UNION ALL SELECT 'orders.source_follow_up_order_id', count(*) FROM orders o WHERE o.source_follow_up_order_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM follow_up_orders f WHERE f.id = o.source_follow_up_order_id)
UNION ALL SELECT 'cart_orders.branch_id', count(*) FROM cart_orders c WHERE c.branch_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM branches b WHERE b.id = c.branch_id)
UNION ALL SELECT 'cart_orders.servicing_branch_id', count(*) FROM cart_orders c WHERE c.servicing_branch_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM branches b WHERE b.id = c.servicing_branch_id)
UNION ALL SELECT 'cart_orders.graduated_order_id', count(*) FROM cart_orders c WHERE c.graduated_order_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = c.graduated_order_id)
UNION ALL SELECT 'follow_up_orders.branch_id', count(*) FROM follow_up_orders f WHERE f.branch_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM branches b WHERE b.id = f.branch_id)
UNION ALL SELECT 'follow_up_orders.servicing_branch_id', count(*) FROM follow_up_orders f WHERE f.servicing_branch_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM branches b WHERE b.id = f.servicing_branch_id)
UNION ALL SELECT 'follow_up_orders.graduated_order_id', count(*) FROM follow_up_orders f WHERE f.graduated_order_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.id = f.graduated_order_id);

-- Then, per clean link (writes keep flowing while it scans):
-- ALTER TABLE orders VALIDATE CONSTRAINT orders_parent_order_id_fkey;
-- ALTER TABLE orders VALIDATE CONSTRAINT orders_duplicate_of_id_fkey;
-- ALTER TABLE orders VALIDATE CONSTRAINT orders_source_cart_order_id_fkey;
-- ALTER TABLE orders VALIDATE CONSTRAINT orders_source_follow_up_order_id_fkey;
-- ALTER TABLE cart_orders VALIDATE CONSTRAINT cart_orders_branch_id_fkey;
-- ALTER TABLE cart_orders VALIDATE CONSTRAINT cart_orders_servicing_branch_id_fkey;
-- ALTER TABLE cart_orders VALIDATE CONSTRAINT cart_orders_graduated_order_id_fkey;
-- ALTER TABLE follow_up_orders VALIDATE CONSTRAINT follow_up_orders_branch_id_fkey;
-- ALTER TABLE follow_up_orders VALIDATE CONSTRAINT follow_up_orders_servicing_branch_id_fkey;
-- ALTER TABLE follow_up_orders VALIDATE CONSTRAINT follow_up_orders_graduated_order_id_fkey;
