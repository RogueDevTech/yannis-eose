-- 0379: repeat orders are caught and flagged, never blocked (CEO 2026-12-11).
--
-- "Accept/catch all first. Flag. Delete." MBs distrust the system when a
-- submitted order never shows up. Every company whose saved DUPLICATE_RULES
-- has intakeBlock = BLOCK moves to FLAG: a repeat submit (same phone +
-- product inside the window) becomes an order flagged Duplicate and linked to
-- the original, and the hourly clean-up (cleanupCron, unchanged) deletes the
-- early-stage ones. The window is kept. Companies on FLAG or OFF, and the code
-- defaults (all OFF), are untouched.
--
-- Runs as the System user so system_settings_history records who changed it.
-- The API's settings cache (Redis, 5 min) picks it up within 5 minutes.

SELECT set_config('yannis.current_user_id', '00000000-0000-0000-0000-000000000002', true);

UPDATE system_settings
SET value = jsonb_set(value, '{intakeBlock,mode}', '"FLAG"'::jsonb),
    updated_by = '00000000-0000-0000-0000-000000000002',
    updated_at = now()
WHERE key = 'DUPLICATE_RULES'
  AND value -> 'intakeBlock' ->> 'mode' = 'BLOCK';
