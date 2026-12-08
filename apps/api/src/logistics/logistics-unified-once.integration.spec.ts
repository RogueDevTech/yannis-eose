/**
 * One orders table, phase 5 (plan: .claude/docs/one-orders-table-plan.md).
 *
 * Since 0371/0372 a graduated cart or follow-up order is ONE row that shows in
 * `orders` AND in its pipeline view. The unified Logistics list and its counts
 * union `orders` with `cart_orders` and `follow_up_orders`, so they listed it
 * twice (prod 2026-12-08: 2,589 orders). Every order must appear once, under
 * its own pipeline. Skipped where 0372 has not run.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { db as schema } from '@yannis/shared';
import { getDb, closeConnections } from '../test/setup-integration';
import { createTestBranch } from '../test/factories/order.factory';
import { LogisticsService } from './logistics.service';

const SKIP_IF_NO_DB = !process.env['TEST_DATABASE_URL'] && !process.env['DATABASE_URL'];

type Tx = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];
class Rollback extends Error {}

describe.skipIf(SKIP_IF_NO_DB)('unified Logistics list after the move to one orders table', () => {
  const db = getDb();
  let merged = false;

  beforeAll(async () => {
    const rows = (await db.execute(sql`SELECT to_regclass('public.follow_up_orders_legacy') IS NOT NULL AS m`)) as unknown as Array<{ m: boolean }>;
    merged = rows[0]?.m === true;
  });

  afterAll(async () => {
    await closeConnections();
  });

  async function inRollback(fn: (tx: Tx) => Promise<void>) {
    try {
      await db.transaction(async (tx) => {
        await fn(tx);
        throw new Rollback();
      });
    } catch (e) {
      if (!(e instanceof Rollback)) throw e;
    }
  }

  async function order(tx: Tx, branchId: string, status: string, pipeline: 'funnel' | 'cart' | 'follow_up', graduated: boolean) {
    const [row] = await tx.insert(schema.orders).values({
      status, customerName: `L-${pipeline}`, customerPhoneHash: `hash-${randomUUID()}`, totalAmount: '10000',
      branchId, servicingBranchId: branchId, orderSource: 'edge-form',
    } as any).returning({ id: schema.orders.id });
    if (pipeline !== 'funnel') {
      await tx.execute(sql`UPDATE all_orders SET pipeline = ${pipeline},
        graduated_at = ${graduated ? sql`now()` : sql`NULL`},
        is_follow_up = ${pipeline === 'follow_up'}
        WHERE id = ${row!.id}`);
    }
    return row!.id;
  }

  it('lists and counts every order once, under its own pipeline', async () => {
    if (!merged) return;
    await inRollback(async (tx) => {
      const branch = await createTestBranch(tx as any);
      const funnel = await order(tx, branch.id, 'CONFIRMED', 'funnel', false);
      const cartGraduated = await order(tx, branch.id, 'REMITTED', 'cart', true);
      const cartOpen = await order(tx, branch.id, 'CONFIRMED', 'cart', false);
      const fuGraduated = await order(tx, branch.id, 'DELIVERED', 'follow_up', true);
      const fuRetracked = await order(tx, branch.id, 'CONFIRMED', 'follow_up', true);

      const svc = Object.create(LogisticsService.prototype) as LogisticsService;
      (svc as any).db = tx;

      const list = await svc.listUnifiedLogisticsOrders({ page: 1, limit: 50, servicingBranchId: branch.id });
      const rows = (list as any).orders as Array<{ id: string; orderCategory: string }>;
      const byId = new Map<string, string[]>();
      for (const r of rows) byId.set(r.id, [...(byId.get(r.id) ?? []), r.orderCategory]);

      expect(Object.fromEntries(byId)).toEqual({
        [funnel]: ['funnel'],
        [cartGraduated]: ['cart'],
        [cartOpen]: ['cart'],
        [fuGraduated]: ['follow-up'],
        [fuRetracked]: ['follow-up'],
      });
      expect((list as any).pagination.total).toBe(5);

      const counts = await svc.getUnifiedLogisticsStatusCounts({ servicingBranchId: branch.id });
      expect(counts).toMatchObject({ CONFIRMED: 3, REMITTED: 1, DELIVERED: 1, __FUNNEL: 1, __CART: 2, __FOLLOW_UP: 2 });
    });
  });
});
