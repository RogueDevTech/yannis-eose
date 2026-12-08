-- Migration 0373: daily summary of form page views (2026-12-08).
--
-- Owner 2026-12-08: keep raw campaign_views for 30 days only, but keep Form
-- Analytics for older periods. A daily job (DataRetentionService) folds each
-- Lagos day older than 30 days into one row per form (campaign + media buyer +
-- branch) here, then deletes that day's raw views. Form Analytics adds these rows
-- to whatever raw views remain. A day is either still raw or summarised, never both.
--
-- Funnel columns are frozen when the day is summarised: carts / orders created
-- that same day by a session that viewed the form that day.
--
-- Telemetry, like campaign_views: non-temporal, no _history twin, no triggers.

CREATE TABLE IF NOT EXISTS campaign_view_daily (
  id uuid PRIMARY KEY,
  day date NOT NULL,
  campaign_id uuid NOT NULL REFERENCES campaigns(id),
  media_buyer_id uuid REFERENCES users(id),
  branch_id uuid REFERENCES branches(id),
  views integer NOT NULL DEFAULT 0,
  visitors integer NOT NULL DEFAULT 0,
  dwell_sum_ms bigint NOT NULL DEFAULT 0,
  dwell_count integer NOT NULL DEFAULT 0,
  started_cart integer NOT NULL DEFAULT 0,
  ordered integer NOT NULL DEFAULT 0,
  confirmed integer NOT NULL DEFAULT 0,
  delivered integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT campaign_view_daily_key UNIQUE NULLS NOT DISTINCT (day, campaign_id, media_buyer_id, branch_id)
);

CREATE INDEX IF NOT EXISTS campaign_view_daily_day_idx ON campaign_view_daily (day);
CREATE INDEX IF NOT EXISTS campaign_view_daily_campaign_day_idx ON campaign_view_daily (campaign_id, day);
CREATE INDEX IF NOT EXISTS campaign_view_daily_mb_idx ON campaign_view_daily (media_buyer_id);
CREATE INDEX IF NOT EXISTS campaign_view_daily_branch_idx ON campaign_view_daily (branch_id);
