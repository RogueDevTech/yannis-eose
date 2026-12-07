-- yannis:no-transaction
-- 0366: Indexes for link columns that had none (merge/duplicate lookups, split
-- orders, branch filters on the side tables). CONCURRENTLY so orders keeps
-- taking writes while they build. Partial: most rows have no link.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_parent_order_id ON orders (parent_order_id) WHERE parent_order_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_orders_duplicate_of_id ON orders (duplicate_of_id) WHERE duplicate_of_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cart_orders_duplicate_of_id ON cart_orders (duplicate_of_id) WHERE duplicate_of_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_follow_up_orders_duplicate_of_id ON follow_up_orders (duplicate_of_id) WHERE duplicate_of_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cart_orders_branch_id ON cart_orders (branch_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_follow_up_orders_branch_id ON follow_up_orders (branch_id) WHERE branch_id IS NOT NULL;
