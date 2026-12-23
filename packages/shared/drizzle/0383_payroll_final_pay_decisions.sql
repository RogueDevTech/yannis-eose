-- Migration 0383: HR decides a leaver's final pay (ticket 2026-12-23).
--
-- Someone who left during a payroll month is held out of that month's payroll
-- until HR approves their final pay. One row per decision, never updated or
-- deleted: the newest row for a person + month is the current decision, and the
-- table itself is the audit trail (so it has no *_history twin).

CREATE TABLE IF NOT EXISTS payroll_final_pay_decisions (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  staff_id     uuid NOT NULL REFERENCES users (id),
  period_month date NOT NULL CHECK (EXTRACT(DAY FROM period_month) = 1),
  decision     text NOT NULL CHECK (decision IN ('APPROVED', 'DECLINED')),
  decided_by   uuid NOT NULL REFERENCES users (id),
  created_at   timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS payroll_final_pay_decisions_staff_month_idx
  ON payroll_final_pay_decisions (staff_id, period_month, created_at DESC, id DESC);
