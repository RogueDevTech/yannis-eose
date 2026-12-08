-- Migration 0376: external order form intake (owner 2026-12-08).
--
-- MBs can take orders on an external form. Each submit lands in a Google
-- Sheet, and a Sheet script POSTs every row to /api/external/orders.
--
-- external_api_keys: one key per integration. Only the sha256 of the key is
--   stored. default_branch_id NULL = the key works for every company (the
--   products list returns all of them); set = that company only.
-- external_order_rows: one row per Sheet row received, keyed by the Sheet's
--   rowid, so a resend never creates a second order. Points at the order or
--   cart order it created (both live in all_orders).

CREATE TABLE IF NOT EXISTS external_api_keys (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  name text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  default_branch_id uuid REFERENCES branches(id),
  active boolean NOT NULL DEFAULT true,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS external_order_rows (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  api_key_id uuid NOT NULL REFERENCES external_api_keys(id),
  row_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('ORDER', 'CART')),
  result text NOT NULL DEFAULT 'PROCESSING' CHECK (result IN ('PROCESSING', 'CREATED', 'DUPLICATE')),
  order_id uuid,
  order_number integer,
  media_buyer_id uuid REFERENCES users(id),
  flags text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT external_order_rows_key_row_uidx UNIQUE (api_key_id, row_id)
);

CREATE INDEX IF NOT EXISTS external_order_rows_order_idx ON external_order_rows (order_id);
CREATE INDEX IF NOT EXISTS external_order_rows_created_idx ON external_order_rows (created_at);
