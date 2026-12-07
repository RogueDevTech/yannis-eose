-- ============================================================================
-- 0367: A users row for the System actor.
--
-- Cron jobs and other automated writes act as SYSTEM_ACTOR_ID
-- (00000000-0000-0000-0000-000000000002, packages/shared/src/validators/orders.ts)
-- when no person made the change. No users row had that id, so every write
-- whose actor column has a FK to users failed (stock_movements.actor_id,
-- *_timeline_events.actor_id). Found 2026-12-07 on prod:
--   - delivered cart orders never took stock out or recorded landed cost
--     (graduation stock deduction, since June 2026, about 1,700 orders);
--   - automatic reserved-stock release (0362) never released an order.
-- Owner decision (2026-12-07): automated actions are attributed to "System";
-- the past orders are not backfilled (logistics corrected stock by hand).
--
-- The row cannot log in: ARCHIVED status (login allows ACTIVE/PENDING only), a
-- password hash no password matches, TPL_RIDER role (login refused). It is
-- hidden from the users roster (users.service buildUsersListConditions) and
-- excluded from attendance. Fixed id on purpose: it is a reserved constant.
-- ============================================================================

INSERT INTO users (id, name, email, password_hash, role, status, crm_linked, attendance_excluded)
VALUES (
  '00000000-0000-0000-0000-000000000002',
  'System',
  'system@actor.yannis.invalid',
  '!no-login',
  'TPL_RIDER',
  'ARCHIVED',
  false,
  true
)
ON CONFLICT DO NOTHING;
