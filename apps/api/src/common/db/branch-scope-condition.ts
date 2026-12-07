/**
 * Shared SQL condition builder for branch-scoped queries.
 *
 * Replaces the fragile `if (branchId) conditions.push(eq(col, branchId))`
 * pattern that treated `null` as "show everything". Now `null` only means
 * "unfiltered" for global users; branch-scoped users get an `IN (…)` guard
 * over their assigned branches via `effectiveBranchIds`.
 *
 * Usage in a service method:
 * ```ts
 * const cond = branchScopeCondition(schema.orders.servicingBranchId, scope);
 * if (cond) conditions.push(cond);
 * ```
 */
import { and, eq, inArray, or, sql, type SQL, type Column } from 'drizzle-orm';

/**
 * Branch scope context — passed from routers to services as a single object.
 * Routers build this from `ctx.currentBranchId` + `ctx.effectiveBranchIds`.
 */
export interface BranchScope {
  /** The specific branch the user selected, or null for "All branches". */
  branchId: string | null;
  /**
   * When branchId is null: the concrete set of branches the user can see.
   * null = truly global (SuperAdmin etc.), string[] = branch-scoped user's
   * assigned branches.
   */
  effectiveBranchIds: string[] | null;
}

/**
 * Build a branch-scope SQL condition.
 *
 * Overload 1: pass a BranchScope object (preferred — routers build this from ctx).
 * Overload 2: pass branchId + effectiveBranchIds separately (for gradual migration).
 *
 * @returns A SQL condition to push into the WHERE clause, or `null` when no
 *          branch filter is required (global user with "All branches").
 */
export function branchScopeCondition(
  column: Column | SQL,
  scope: BranchScope,
): SQL | null;
export function branchScopeCondition(
  column: Column | SQL,
  branchId: string | null | undefined,
  effectiveBranchIds?: string[] | null | undefined,
): SQL | null;
export function branchScopeCondition(
  columnOrExpr: Column | SQL,
  branchIdOrScope: string | null | undefined | BranchScope,
  effectiveBranchIds?: string[] | null | undefined,
): SQL | null {
  // eq / inArray accept a SQL expression too (e.g. `adSpendBranchSql()`); the
  // cast only picks one of their overloads.
  const column = columnOrExpr as Column;
  let branchId: string | null | undefined;
  let eIds: string[] | null | undefined;

  if (branchIdOrScope && typeof branchIdOrScope === 'object') {
    branchId = branchIdOrScope.branchId;
    eIds = branchIdOrScope.effectiveBranchIds;
  } else {
    branchId = branchIdOrScope;
    eIds = effectiveBranchIds;
  }

  // Specific branch selected → exact match
  if (branchId) return eq(column, branchId);

  // "All branches" for a non-global user → IN their assigned branches.
  //
  // NULL branch rows are deliberately EXCLUDED. A row with no branch has no
  // company either (company is derived via branches.company_id), so admitting
  // NULLs here made every unrouted row — imported orders awaiting CS routing,
  // follow-up copies that inherited a NULL servicing branch — visible to every
  // company at once. That is a cross-company leak, not a convenience: a
  // branchless row belongs to no company, so only a truly global user (eIds ===
  // null, handled below) may see it.
  if (eIds && eIds.length > 0) {
    return eIds.length === 1 ? eq(column, eIds[0]!) : inArray(column, eIds);
  }

  // Empty array = company selected but no branches resolved yet (stale session,
  // new company). Return a "match nothing" condition to prevent data leaking
  // across companies. The /auth/me backfill will fix the session shortly.
  if (eIds && eIds.length === 0) {
    return sql`false`;
  }

  // Global user or no branch context → no filter
  return null;
}

/**
 * CS closer self-query scope: "my branch OR assigned to me".
 *
 * A closer also sees orders assigned to them that another branch services, but
 * only within the ACTIVE company (servicing branch IN effectiveBranchIds). A
 * closer who is a member of a branch in two companies otherwise saw the other
 * company's assignments in lists and counts, and opening one failed the by-id
 * company guard with "This order is not in your company."
 *
 * `branchCond` is the caller's normal branch condition; when it is null (global
 * viewer, no filter) the caller should not use this helper at all.
 */
export function closerBranchOrAssignedCondition(
  branchCond: SQL,
  servicingBranchColumn: Column,
  assignedCsColumn: Column,
  closerId: string,
  effectiveBranchIds: string[] | null | undefined,
): SQL {
  const companyBound = branchScopeCondition(servicingBranchColumn, null, effectiveBranchIds);
  return or(branchCond, and(eq(assignedCsColumn, closerId), companyBound ?? undefined))!;
}
