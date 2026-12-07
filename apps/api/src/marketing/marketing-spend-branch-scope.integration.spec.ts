/**
 * Integration: ad spend is scoped by branch/company exactly like orders
 * (CPA bug, Dec 2026).
 *
 * Every approved prod spend row is a daily-flow row (campaign_id NULL), and
 * those rows skipped the branch filter while orders were filtered on
 * `orders.branch_id`. So a branch or company view divided spend from every
 * company by its own orders. Spend now belongs to one branch
 * (`adSpendBranchSql`: stamped branch_id, else form branch, else the MB's
 * primary branch, else first membership), filtered with the same condition.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { sql } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { eq } from 'drizzle-orm';
import { db as schema } from '@yannis/shared';
import { getPgClient, getDb, closeConnections } from '../test/setup-integration';
import { createTestUser, createTestBranch } from '../test/factories/order.factory';
import { MarketingService } from './marketing.service';
import { BranchTeamsService } from '../branches/branch-teams.service';
import { createFakeCacheService } from '../test/fake-cache';
import type { EventsService } from '../events/events.service';
import type { NotificationsService } from '../notifications/notifications.service';
import type { SettingsService } from '../settings/settings.service';

const SKIP_IF_NO_DB = !process.env['TEST_DATABASE_URL'] && !process.env['DATABASE_URL'];

describe.skipIf(SKIP_IF_NO_DB)('Ad spend branch/company scope (CPA)', () => {
  const pgClient = getPgClient();
  const db = getDb();

  const mkMarketing = () =>
    new MarketingService(
      db as any,
      { emitToUser: () => undefined, emitToRoom: () => undefined } as unknown as EventsService,
      { create: async () => undefined, createForRole: async () => undefined } as unknown as NotificationsService,
      new BranchTeamsService(db as any, createFakeCacheService()),
      { get: async () => null } as unknown as SettingsService,
      {} as any,
    );

  beforeEach(async () => {
    await pgClient`BEGIN`;
  });
  afterEach(async () => {
    await pgClient`ROLLBACK`;
  });
  afterAll(async () => {
    await closeConnections();
  });

  /**
   * Company X = branches A + B. Company Y = branch C.
   * mb1 is a member of A (primary) and B; mb2 only of C.
   *   mb1: ₦10,000 stamped A, ₦20,000 stamped B, ₦5,000 legacy unstamped
   *        (no form, resolves to primary branch A). 2 orders in A, 1 in B.
   *   mb2: ₦40,000 stamped C. 4 orders in C.
   */
  async function seed() {
    const a = await createTestBranch(db as any);
    const b = await createTestBranch(db as any, { groupId: a.groupId });
    const c = await createTestBranch(db as any);
    const mb1 = await createTestUser(db as any, { role: 'MEDIA_BUYER' });
    const mb2 = await createTestUser(db as any, { role: 'MEDIA_BUYER' });
    await db.update(schema.users).set({ primaryBranchId: a.id }).where(eq(schema.users.id, mb1.id));
    await db.insert(schema.userBranches).values([
      { userId: mb1.id, branchId: a.id, isPrimary: true },
      { userId: mb1.id, branchId: b.id, isPrimary: false },
      { userId: mb2.id, branchId: c.id, isPrimary: true },
    ]);

    const spend = (mediaBuyerId: string, branchId: string | null, amount: string) => ({
      mediaBuyerId,
      campaignId: null,
      branchId,
      spendAmount: sql`${amount}::numeric`,
      spendDate: new Date(),
      status: 'APPROVED' as const,
      category: 'AD_SPEND' as const,
    });
    await db.insert(schema.adSpendLogs).values([
      spend(mb1.id, a.id, '10000'),
      spend(mb1.id, b.id, '20000'),
      spend(mb1.id, null, '5000'),
      spend(mb2.id, c.id, '40000'),
    ] as any);

    const order = (mediaBuyerId: string, branchId: string) => ({
      customerName: 'Spend Scope Test',
      customerPhoneHash: `hash-${randomUUID()}`,
      customerPhone: '08000000000',
      status: 'UNPROCESSED' as const,
      mediaBuyerId,
      branchId,
      orderSource: 'edge-form',
      currencyCode: 'NGN',
      totalAmount: sql`${'10000'}::numeric`,
    });
    await db.insert(schema.orders).values([
      order(mb1.id, a.id),
      order(mb1.id, a.id),
      order(mb1.id, b.id),
      order(mb2.id, c.id),
      order(mb2.id, c.id),
      order(mb2.id, c.id),
      order(mb2.id, c.id),
    ] as any);
    return { a, b, c, mb1, mb2 };
  }

  const metrics = (
    mbId: string | undefined,
    branchId: string | null,
    effectiveBranchIds: string[] | null,
  ) =>
    mkMarketing().getPerformanceMetrics(
      mbId, 'all_time', undefined, undefined, branchId, undefined, undefined, effectiveBranchIds,
    );

  it('MB with spend in branches A and B, viewed in A, gets only A spend', async () => {
    const { a, b, mb1 } = await seed();

    const inA = await metrics(mb1.id, a.id, [a.id, b.id]);
    // ₦10,000 stamped A + ₦5,000 legacy row resolved to primary branch A.
    expect(inA.approvedSpend).toBe(15000);
    expect(inA.totalOrders).toBe(2);
    expect(inA.cpa).toBe(7500);

    const inB = await metrics(mb1.id, b.id, [a.id, b.id]);
    expect(inB.approvedSpend).toBe(20000);
    expect(inB.totalOrders).toBe(1);
    expect(inB.cpa).toBe(20000);
  });

  it('company view sums only that company\'s branches', async () => {
    const { a, b, c, mb1, mb2 } = await seed();

    const companyX = await metrics(undefined, null, [a.id, b.id]);
    expect(companyX.approvedSpend).toBe(35000);
    expect(companyX.totalOrders).toBe(3);

    const companyY = await metrics(undefined, null, [c.id]);
    expect(companyY.approvedSpend).toBe(40000);
    expect(companyY.totalOrders).toBe(4);

    // An MB-scoped view in company Y never picks up mb1's company X spend.
    const mb1InY = await metrics(mb1.id, null, [c.id]);
    expect(mb1InY.approvedSpend).toBe(0);
    const mb2InX = await metrics(mb2.id, null, [a.id, b.id]);
    expect(mb2InX.approvedSpend).toBe(0);
  });

  it('leaderboard (batched) per-buyer spend adds up to the stat strip for the same scope', async () => {
    const { a, b, mb1, mb2 } = await seed();
    const svc = mkMarketing();

    const byBuyerA = await svc.getPerformanceMetricsBatched([mb1.id, mb2.id], 'all_time', undefined, undefined, a.id, [a.id, b.id]);
    expect(byBuyerA.get(mb1.id)?.totalSpend).toBe(15000);
    expect(byBuyerA.get(mb2.id)?.totalSpend ?? 0).toBe(0);

    const byBuyerX = await svc.getPerformanceMetricsBatched([mb1.id, mb2.id], 'all_time', undefined, undefined, null, [a.id, b.id]);
    const leaderboardSpend = [...byBuyerX.values()].reduce((t, m) => t + m.totalSpend, 0);
    const strip = await metrics(undefined, null, [a.id, b.id]);
    expect(leaderboardSpend).toBe(35000);
    expect(leaderboardSpend).toBe(strip.approvedSpend);
  });

  it('new spend is stamped with the active branch, else the MB\'s branch in the active company', async () => {
    const { a, b, c, mb1 } = await seed();
    const svc = mkMarketing() as any;

    expect(await svc.resolveAdSpendBranchIdInTx(db, mb1.id, b.id, [a.id, b.id])).toBe(b.id);
    // "All branches" in company X: primary branch A.
    expect(await svc.resolveAdSpendBranchIdInTx(db, mb1.id, null, [a.id, b.id])).toBe(a.id);
    // Primary branch outside the active company: first membership inside it.
    expect(await svc.resolveAdSpendBranchIdInTx(db, mb1.id, null, [b.id, c.id])).toBe(b.id);
  });
});
