-- ============================================================================
-- 0364: History tables must not be unique on id.
--
-- A *_history table holds one row per old version of a live row, so the same
-- id appears many times. Four history tables were created with a primary key
-- on id. Where the capture trigger runs (automation_rules,
-- automation_message_templates, target_groups) the SECOND edit of any row
-- fails: "duplicate key value violates unique constraint ..._history_pkey".
-- Reproduced on a fresh build: insert, update (ok), update (fails).
--
-- Drop the key and keep an (id, valid_from) index for time-travel lookups.
-- ============================================================================

ALTER TABLE automation_rules_history DROP CONSTRAINT IF EXISTS automation_rules_history_pkey;
ALTER TABLE automation_message_templates_history DROP CONSTRAINT IF EXISTS automation_message_templates_history_pkey;
ALTER TABLE target_groups_history DROP CONSTRAINT IF EXISTS target_groups_history_pkey;
ALTER TABLE cart_order_routing_rules_history DROP CONSTRAINT IF EXISTS cart_order_routing_rules_history_pkey;

CREATE INDEX IF NOT EXISTS automation_rules_history_id_valid_from_idx ON automation_rules_history (id, valid_from);
CREATE INDEX IF NOT EXISTS automation_message_templates_history_id_valid_from_idx ON automation_message_templates_history (id, valid_from);
CREATE INDEX IF NOT EXISTS target_groups_history_id_valid_from_idx ON target_groups_history (id, valid_from);
-- cart_order_routing_rules_history uses sys_period, not valid_from (and has no capture trigger yet).
CREATE INDEX IF NOT EXISTS cart_order_routing_rules_history_id_idx ON cart_order_routing_rules_history (id);
