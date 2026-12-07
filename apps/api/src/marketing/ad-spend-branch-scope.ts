/**
 * Which branch does an ad spend row belong to? One definition, used by every
 * spend query that feeds CPA / ROAS / profit for a branch or company view.
 *
 * Orders are scoped by `orders.branch_id` (marketing branch). Spend must be
 * scoped by the SAME branch condition, or CPA divides one scope's spend by
 * another scope's orders. Before 2026-12 every daily-flow row (campaign_id
 * NULL, which is every approved row on prod) skipped the branch filter, so a
 * branch or company view summed spend from every company.
 *
 * Resolution order (first non-NULL wins):
 *   1. `ad_spend_logs.branch_id`: stamped at log time (the MB's active branch).
 *   2. the campaign's branch, when the row was logged against a form.
 *   3. the media buyer's `users.primary_branch_id`.
 *   4. the media buyer's first `user_branches` row (primary first, then id).
 *
 * Steps 2 to 4 only matter for rows logged before branch_id was stamped. Each
 * resolves to exactly ONE branch, so an MB in two branches never has the same
 * spend counted in both. A row that resolves to no branch has no company, so
 * (like orders) it is visible only in a truly global view.
 */
import { sql, type SQL } from 'drizzle-orm';
import { db as schema } from '@yannis/shared';
import { branchScopeCondition } from '../common/db/branch-scope-condition';

/** SQL expression: the branch an `ad_spend_logs` row belongs to (see file header). */
export function adSpendBranchSql(): SQL {
  return sql`COALESCE(
    ${schema.adSpendLogs.branchId},
    (SELECT asc_c.branch_id FROM campaigns asc_c WHERE asc_c.id = ${schema.adSpendLogs.campaignId}),
    (SELECT asc_u.primary_branch_id FROM users asc_u WHERE asc_u.id = ${schema.adSpendLogs.mediaBuyerId}),
    (SELECT asc_ub.branch_id FROM user_branches asc_ub
      WHERE asc_ub.user_id = ${schema.adSpendLogs.mediaBuyerId}
      ORDER BY asc_ub.is_primary DESC, asc_ub.branch_id
      LIMIT 1)
  )`;
}

/**
 * Branch scope for ad spend, with the exact semantics `branchScopeCondition`
 * applies to `orders.branch_id`: a branch → that branch; a company
 * (`effectiveBranchIds`) → those branches; `[]` → nothing; global → no filter.
 */
export function adSpendBranchScopeCondition(
  branchId: string | null | undefined,
  effectiveBranchIds?: string[] | null,
): SQL | null {
  return branchScopeCondition(adSpendBranchSql(), branchId, effectiveBranchIds);
}
