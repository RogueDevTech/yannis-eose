-- ============================================================================
-- AD SPEND BRANCH CHECK (READ ONLY)
-- How many ad_spend_logs rows have no branch_id, by month and company, and
-- which branch the read-side fallback (adSpendBranchSql in
-- apps/api/src/marketing/ad-spend-branch-scope.ts) assigns them.
--
-- Fallback order: stamped branch_id -> form (campaign) branch -> media buyer's
-- users.primary_branch_id -> first user_branches row (primary first, then id).
-- Every statement is a SELECT. Run with:
--   PGOPTIONS='-c default_transaction_read_only=on' psql "$URL" -f this-file
-- ============================================================================


-- ── Q1. NULL branch_id by month ────────────────────────────────────────────
SELECT
  to_char(date_trunc('month', a.spend_date), 'YYYY-MM')                    AS month,
  count(*)                                                                  AS rows,
  count(*) FILTER (WHERE a.branch_id IS NULL)                               AS null_branch,
  count(*) FILTER (WHERE a.campaign_id IS NULL)                             AS no_form,
  count(*) FILTER (WHERE a.status = 'APPROVED' AND a.category = 'AD_SPEND') AS approved_ad_spend,
  sum(a.spend_amount) FILTER (WHERE a.branch_id IS NULL
                                AND a.status = 'APPROVED'
                                AND a.category = 'AD_SPEND')                AS null_branch_approved_amount
FROM ad_spend_logs a
GROUP BY 1
ORDER BY 1;


-- ── Q2. NULL branch_id rows by month x company (company of the fallback branch) ─
WITH resolved AS (
  SELECT
    a.*,
    COALESCE(
      a.branch_id,
      (SELECT c.branch_id FROM campaigns c WHERE c.id = a.campaign_id),
      (SELECT u.primary_branch_id FROM users u WHERE u.id = a.media_buyer_id),
      (SELECT ub.branch_id FROM user_branches ub
        WHERE ub.user_id = a.media_buyer_id
        ORDER BY ub.is_primary DESC, ub.branch_id LIMIT 1)
    ) AS resolved_branch_id
  FROM ad_spend_logs a
  WHERE a.branch_id IS NULL
)
SELECT
  to_char(date_trunc('month', r.spend_date), 'YYYY-MM') AS month,
  COALESCE(g.name, '(no company: global view only)')   AS company,
  count(*)                                              AS null_branch_rows,
  sum(r.spend_amount) FILTER (WHERE r.status = 'APPROVED' AND r.category = 'AD_SPEND') AS approved_ad_spend
FROM resolved r
LEFT JOIN branches b      ON b.id = r.resolved_branch_id
LEFT JOIN branch_groups g ON g.id = b.group_id
GROUP BY 1, 2
ORDER BY 1, 2;


-- ── Q3. Which fallback step resolves each NULL row ─────────────────────────
SELECT
  CASE
    WHEN c.branch_id IS NOT NULL         THEN '2. form branch'
    WHEN u.primary_branch_id IS NOT NULL THEN '3. MB primary branch'
    WHEN EXISTS (SELECT 1 FROM user_branches ub WHERE ub.user_id = a.media_buyer_id)
                                         THEN '4. MB first membership'
    ELSE '5. unresolved (global view only)'
  END                AS fallback_step,
  count(*)           AS rows,
  sum(a.spend_amount) AS amount
FROM ad_spend_logs a
LEFT JOIN campaigns c ON c.id = a.campaign_id
LEFT JOIN users u     ON u.id = a.media_buyer_id
WHERE a.branch_id IS NULL
GROUP BY 1
ORDER BY 1;


-- ── Q4. Media buyers whose spend may sit in a different branch than today ──
-- Spenders in more than one branch, or whose primary branch changed since
-- they logged spend (users_history). These are the rows where "branch at the
-- time" (used by the backfill) can differ from the current primary branch.
SELECT
  u.name,
  u.role,
  (SELECT count(*) FROM user_branches ub WHERE ub.user_id = u.id)                AS branch_memberships,
  (SELECT count(DISTINCT h.primary_branch_id) FROM users_history h
     WHERE h.id = u.id AND h.primary_branch_id IS NOT NULL
       AND h.primary_branch_id IS DISTINCT FROM u.primary_branch_id)            AS other_past_primary_branches,
  count(a.*)                                                                     AS null_branch_spend_rows
FROM ad_spend_logs a
JOIN users u ON u.id = a.media_buyer_id
WHERE a.branch_id IS NULL
GROUP BY u.id, u.name, u.role, u.primary_branch_id
HAVING (SELECT count(*) FROM user_branches ub WHERE ub.user_id = u.id) > 1
    OR EXISTS (SELECT 1 FROM users_history h
          WHERE h.id = u.id AND h.primary_branch_id IS NOT NULL
            AND h.primary_branch_id IS DISTINCT FROM u.primary_branch_id)
ORDER BY null_branch_spend_rows DESC;
