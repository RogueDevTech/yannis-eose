-- ============================================================================
-- PROPOSED BACKFILL: stamp ad_spend_logs.branch_id on legacy rows (NOT RUN)
--
-- Ends in ROLLBACK by default. Review the counts it prints, then change the
-- last line to COMMIT only with the owner's go-ahead. Run the read-only check
-- (ad-spend-branch-null-check.sql) first.
--
-- Why: CPA/ROAS scope spend by branch like orders (orders.branch_id). New rows
-- are stamped at log time; old rows fall back at read time to the form branch,
-- then the MB's CURRENT primary branch. This backfill freezes the branch the
-- MB was in WHEN THEY SPENT, so a later move or a leaver never shifts history.
--
-- Branch chosen per row (first non-NULL):
--   1. the form's (campaign's) branch, when the row was logged on a form;
--   2. the MB's primary branch at spend_date (users_history validity window);
--   3. the MB's current users.primary_branch_id;
--   4. the MB's first user_branches row (primary first, then id).
-- Rows still unresolved stay NULL (visible only in a global view).
--
-- The UPDATE fires the ad_spend_logs history trigger, so the actor is set to
-- the System user (migration 0367).
-- ============================================================================

BEGIN;

SELECT set_config('yannis.current_user_id', '00000000-0000-0000-0000-000000000002', true);

CREATE TEMP TABLE ad_spend_branch_fill ON COMMIT DROP AS
SELECT
  a.id,
  COALESCE(
    (SELECT c.branch_id FROM campaigns c WHERE c.id = a.campaign_id),
    (SELECT h.primary_branch_id FROM users_history h
      WHERE h.id = a.media_buyer_id
        AND h.valid_from <= a.spend_date
        AND h.valid_to   >  a.spend_date
      ORDER BY h.valid_to DESC
      LIMIT 1),
    (SELECT u.primary_branch_id FROM users u WHERE u.id = a.media_buyer_id),
    (SELECT ub.branch_id FROM user_branches ub
      WHERE ub.user_id = a.media_buyer_id
      ORDER BY ub.is_primary DESC, ub.branch_id
      LIMIT 1)
  ) AS branch_id
FROM ad_spend_logs a
WHERE a.branch_id IS NULL;

-- Preview: rows to stamp per company, and rows that stay NULL.
SELECT
  COALESCE(g.name, '(unresolved: stays NULL)') AS company,
  count(*)                                     AS rows
FROM ad_spend_branch_fill f
LEFT JOIN branches b      ON b.id = f.branch_id
LEFT JOIN branch_groups g ON g.id = b.group_id
GROUP BY 1
ORDER BY 1;

UPDATE ad_spend_logs a
SET branch_id = f.branch_id
FROM ad_spend_branch_fill f
WHERE a.id = f.id
  AND a.branch_id IS NULL
  AND f.branch_id IS NOT NULL;

-- After: should match the "unresolved" row count above.
SELECT count(*) AS still_null FROM ad_spend_logs WHERE branch_id IS NULL;

ROLLBACK;  -- change to COMMIT only after review and owner approval
