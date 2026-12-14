-- Migration 0380: external form typing signals (CEO 2026-12-12).
--
-- "Same script as on the CRM: device, number of orders and tries. Basically
-- to know who is still manually filling orders." The external form loads our
-- tracking script (GET /api/external/track.js); it puts these values in hidden
-- fields, the Sheet stores them and sends them with the row. Kept per Sheet
-- row. The order itself gets session_id = 'ext:' || device_id so the Typed in
-- tag counts customers per device the same way as on our own form.
-- external_order_rows is a non-temporal log: no history table.

ALTER TABLE external_order_rows
  ADD COLUMN IF NOT EXISTS device_id text,
  ADD COLUMN IF NOT EXISTS user_agent text,
  ADD COLUMN IF NOT EXISTS fill_seconds integer,
  ADD COLUMN IF NOT EXISTS tries integer,
  ADD COLUMN IF NOT EXISTS device_submits integer,
  ADD COLUMN IF NOT EXISTS keys_typed integer,
  ADD COLUMN IF NOT EXISTS pasted integer;

CREATE INDEX IF NOT EXISTS external_order_rows_device_idx ON external_order_rows (device_id) WHERE device_id IS NOT NULL;

-- Script-only mode (owner 2026-12-14): the script also beacons its signals to
-- POST /api/external/track on submit, with the phone typed (only a hash of its
-- last 9 digits is stored, so 0803... and 803... match). The Sheet row arriving
-- later is matched on it within 30 minutes, so the form developer only adds the script line. Log table, no
-- history; unmatched rows are only signals, never orders.
CREATE TABLE IF NOT EXISTS external_form_signals (
  id uuid PRIMARY KEY DEFAULT uuidv7(),
  device_id text NOT NULL,
  user_agent text,
  fill_seconds integer,
  tries integer,
  device_submits integer,
  keys_typed integer,
  pasted integer,
  phone_tail_hash text,
  page text,
  matched_row_id uuid REFERENCES external_order_rows(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS external_form_signals_phone_idx ON external_form_signals (phone_tail_hash, created_at DESC) WHERE matched_row_id IS NULL;
CREATE INDEX IF NOT EXISTS external_form_signals_created_idx ON external_form_signals (created_at);
