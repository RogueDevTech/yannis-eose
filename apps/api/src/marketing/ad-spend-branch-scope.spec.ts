import { describe, it, expect } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { adSpendBranchScopeCondition } from './ad-spend-branch-scope';

/**
 * Spend must use the same branch semantics as `branchScopeCondition` on
 * `orders.branch_id`, applied to the resolved spend branch, never only to
 * campaign-linked rows (every prod daily-flow row has campaign_id NULL).
 */
describe('adSpendBranchScopeCondition', () => {
  const dialect = new PgDialect();
  const A = '00000000-0000-0000-0000-0000000000aa';
  const B = '00000000-0000-0000-0000-0000000000bb';
  const render = (cond: ReturnType<typeof adSpendBranchScopeCondition>) =>
    cond ? dialect.sqlToQuery(cond) : null;

  it('global view: no filter', () => {
    expect(adSpendBranchScopeCondition(null, null)).toBeNull();
  });

  it('branch view: resolved spend branch = that branch, with the fallback chain', () => {
    const q = render(adSpendBranchScopeCondition(A, [A, B]))!;
    expect(q.sql).toContain('COALESCE(');
    expect(q.sql).toContain('"ad_spend_logs"."branch_id"');
    expect(q.sql).toContain('FROM campaigns');
    expect(q.sql).toContain('primary_branch_id');
    expect(q.sql).toContain('FROM user_branches');
    expect(q.sql).not.toMatch(/campaign_id"? is null/i);
    expect(q.params).toEqual([A]);
  });

  it('company view: IN the company branches', () => {
    const q = render(adSpendBranchScopeCondition(null, [A, B]))!;
    expect(q.sql).toMatch(/\) in \(\$1, \$2\)/i);
    expect(q.params).toEqual([A, B]);
  });

  it('unresolved company scope matches nothing', () => {
    expect(render(adSpendBranchScopeCondition(null, []))!.sql).toBe('false');
  });
});
