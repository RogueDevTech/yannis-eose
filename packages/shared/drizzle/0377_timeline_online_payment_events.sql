-- Migration 0377 (renumbered from 0376, which #843 also used; idempotent): Pay online timeline events (2026-12-08).
--
-- PAYMENT_NOT_STARTED: the customer chose Pay online but no Paystack payment
-- was started (no valid email, not a naira order, price to check, Paystack
-- refused). The order stays a normal Pay on delivery order; the event says why.
-- PAYMENT_REFUNDED: finance refunded an online payment through Paystack.
-- Additive only.

ALTER TYPE timeline_event_type ADD VALUE IF NOT EXISTS 'PAYMENT_NOT_STARTED';
ALTER TYPE timeline_event_type ADD VALUE IF NOT EXISTS 'PAYMENT_REFUNDED';
