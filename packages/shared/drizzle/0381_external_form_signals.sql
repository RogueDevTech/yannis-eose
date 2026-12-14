-- Migration 0381: external form tracking, script-only mode (owner 2026-12-14).
--
-- The tracking script (0380) also beacons its signals to
-- POST /api/external/track on submit, with the phone typed (only a hash of its
-- last 9 digits is stored, so 0803... and 803... match). The Sheet row arriving
-- later is matched on it within 30 minutes, so the form developer only adds
-- the script line. Log table, no history; unmatched rows are only signals,
-- never orders.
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
