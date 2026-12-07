-- Migration 0370: one orders table, cart cutover prep (2026-12-07).
--
-- Plan: .claude/docs/one-orders-table-plan.md. Cart and follow-up timelines store
-- event_type as free text; order timelines use the timeline_event_type enum.
-- These types are used by the cart / follow-up code but missing from the enum
-- (prod 2026-12-07: CS_COMMENT 1,396, BRANCH_CORRECTED 74, ORDER_DETAILS_UPDATED
-- 19 cart events). Adding them lets those events move into
-- order_timeline_events. Additive only: nothing uses them on orders yet.

ALTER TYPE timeline_event_type ADD VALUE IF NOT EXISTS 'CS_COMMENT';
ALTER TYPE timeline_event_type ADD VALUE IF NOT EXISTS 'BRANCH_CORRECTED';
ALTER TYPE timeline_event_type ADD VALUE IF NOT EXISTS 'ORDER_DETAILS_UPDATED';
