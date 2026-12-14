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
