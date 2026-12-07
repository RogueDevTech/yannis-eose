/**
 * One orders table, release A (plan: .claude/docs/one-orders-table-plan.md).
 *
 * After migration 0371 a cart order lives in all_orders. These check that the
 * cart code then graduates the row IN PLACE (no copy), that later status
 * changes and deletion work on that one row, and that an old cart order id
 * (one that became its graduated copy's row) still opens the right order.
 * Skipped on a database where 0371 has not run.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { randomUUID } from 'crypto';
import { eq, or, sql } from 'drizzle-orm';
import { Logger } from '@nestjs/common';
import { db as schema, SYSTEM_ACTOR_ID } from '@yannis/shared';
import { getDb, closeConnections } from '../test/setup-integration';
import { createTestUser, createTestProduct, createTestBranch } from '../test/factories/order.factory';
import { CartOrdersService } from './cart-orders.service';
import { resetCartMergedCacheForTests } from './cart-merge-mode';

const SKIP_IF_NO_DB = !process.env['TEST_DATABASE_URL'] && !process.env['DATABASE_URL'];

type Tx = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];
class Rollback extends Error {}

const OFF = { enabled: false, windowDays: 14 };
const duplicateRulesOff = {
  forBranch: async () => ({ graduationGuard: OFF, cartPullGuard: OFF, preDeliveryCheck: { mode: 'OFF', windowDays: 14 } }),
  forBranches: async () => () => ({ graduationGuard: OFF, cartPullGuard: OFF }),
};

function makeService(tx: Tx, reversals: string[]): CartOrdersService {
  const svc = Object.create(CartOrdersService.prototype) as any;
  svc.db = tx;
  svc.pg = (tx as any).session.client;
  svc.duplicateRules = duplicateRulesOff;
  svc.inventoryService = {
    reverseDeliveryForOrderInTx: async (_tx: unknown, id: string) => { reversals.push(id); },
    completeDeliveryInventory: async (id: string) => { reversals.push(`deduct:${id}`); return { landedCost: 0 }; },
  };
  svc.generalLedger = { reverseVoucher: async () => {}, postSalesInvoice: async () => ({ posted: false }) };
  svc.logger = new Logger('CartMergedModeTest');
  return svc as CartOrdersService;
}

describe.skipIf(SKIP_IF_NO_DB)('cart orders after the move to one orders table (0371)', () => {
  const db = getDb();
  let merged = false;

  beforeAll(async () => {
    resetCartMergedCacheForTests();
    const rows = (await db.execute(sql`SELECT to_regclass('public.cart_orders_legacy') IS NOT NULL AS m`)) as unknown as Array<{ m: boolean }>;
    merged = rows[0]?.m === true;
  });

  afterAll(async () => {
    await closeConnections();
  });

  async function inRollback(fn: (tx: Tx, svc: CartOrdersService, reversals: string[]) => Promise<void>) {
    const reversals: string[] = [];
    try {
      await db.transaction(async (tx) => {
        await fn(tx, makeService(tx, reversals), reversals);
        throw new Rollback();
      });
    } catch (e) {
      if (!(e instanceof Rollback)) throw e;
    }
  }

  async function seedDeliveredCartOrder(tx: Tx) {
    const t = tx as any;
    await tx.insert(schema.users).values({
      id: SYSTEM_ACTOR_ID, name: 'System', email: 'system@actor.yannis.invalid',
      passwordHash: '!no-login', role: 'TPL_RIDER', status: 'ARCHIVED',
    } as any).onConflictDoNothing();
    const branch = await createTestBranch(t);
    const product = await createTestProduct(t);
    const mb = await createTestUser(t, { role: 'MEDIA_BUYER' as any });
    const admin = await createTestUser(t, { role: 'ADMIN' as any });
    const [campaign] = await tx.insert(schema.campaigns)
      .values({ name: `Merged mode form ${randomUUID()}`, mediaBuyerId: mb.id, branchId: branch.id })
      .returning({ id: schema.campaigns.id });
    const [cart] = await tx.insert(schema.cartAbandonments).values({
      campaignId: campaign!.id,
      customerName: 'Cart Customer',
      customerPhoneHash: `hash-${randomUUID()}`,
      productId: product.id,
      status: 'ABANDONED',
    } as any).returning({ id: schema.cartAbandonments.id });
    const [co] = await tx.insert(schema.cartOrders).values({
      sourceCartId: cart!.id,
      campaignId: campaign!.id,
      mediaBuyerId: null,
      status: 'DELIVERED',
      customerName: 'Cart Customer',
      customerPhoneHash: `hash-${randomUUID()}`,
      totalAmount: '10000',
      branchId: branch.id,
      servicingBranchId: branch.id,
      orderSource: 'online',
    } as any).returning({ id: schema.cartOrders.id });
    await tx.insert(schema.cartOrderItems).values({
      cartOrderId: co!.id, productId: product.id, quantity: 1, unitPrice: '10000',
    } as any);
    return { coId: co!.id, cartId: cart!.id, mbId: mb.id, admin };
  }

  it('graduation marks the cart order itself; no copy is made', async () => {
    if (!merged) return;
    await inRollback(async (tx, svc) => {
      const s = await seedDeliveredCartOrder(tx);
      await (svc as any).graduateToOrders(s.coId);

      const inOrders = await tx
        .select({ id: schema.orders.id, mediaBuyerId: schema.orders.mediaBuyerId, pipeline: schema.orders.pipeline })
        .from(schema.orders)
        .where(or(eq(schema.orders.id, s.coId), eq(schema.orders.sourceCartOrderId, s.coId)));
      expect(inOrders).toHaveLength(1);
      expect(inOrders[0]).toMatchObject({ id: s.coId, mediaBuyerId: s.mbId, pipeline: 'cart' });

      const [view] = await tx
        .select({ graduatedOrderId: schema.cartOrders.graduatedOrderId, status: schema.cartOrders.status })
        .from(schema.cartOrders)
        .where(eq(schema.cartOrders.id, s.coId));
      expect(view).toEqual({ graduatedOrderId: s.coId, status: 'DELIVERED' });

      const [cart] = await tx
        .select({ status: schema.cartAbandonments.status, convertedOrderId: schema.cartAbandonments.convertedOrderId })
        .from(schema.cartAbandonments)
        .where(eq(schema.cartAbandonments.id, s.cartId));
      expect(cart).toEqual({ status: 'CONVERTED', convertedOrderId: s.coId });

      const events = await tx
        .select({ eventType: schema.orderTimelineEvents.eventType })
        .from(schema.orderTimelineEvents)
        .where(eq(schema.orderTimelineEvents.orderId, s.coId));
      expect(events.filter((e) => e.eventType === 'ORDER_DELIVERED')).toHaveLength(1);

      // A second attempt changes nothing.
      await (svc as any).graduateToOrders(s.coId);
      const again = await tx.select({ id: schema.orders.id }).from(schema.orders)
        .where(or(eq(schema.orders.id, s.coId), eq(schema.orders.sourceCartOrderId, s.coId)));
      expect(again).toHaveLength(1);
    });
  });

  it('deleting a graduated cart order acts on the one row and reverses its stock', async () => {
    if (!merged) return;
    await inRollback(async (tx, svc, reversals) => {
      const s = await seedDeliveredCartOrder(tx);
      await (svc as any).graduateToOrders(s.coId);
      const actor = { id: s.admin.id, name: 'Admin', role: 'ADMIN' } as any;

      await svc.transitionStatus(s.coId, 'DELETED', actor);
      const [row] = await tx
        .select({ status: schema.orders.status, deletedAt: schema.orders.deletedAt })
        .from(schema.orders)
        .where(eq(schema.orders.id, s.coId));
      expect(row?.status).toBe('DELETED');
      expect(row?.deletedAt).not.toBeNull();
      expect(reversals).toEqual([s.coId]);
    });
  });

  it('graduation deducts stock for a new delivery, not for one delivered before 2026-12-07 13:00 UTC (hand-corrected)', async () => {
    if (!merged) return;
    await inRollback(async (tx, svc, calls) => {
      const fresh = await seedDeliveredCartOrder(tx);
      const old = await seedDeliveredCartOrder(tx);
      const locId = (await tx.execute(sql`SELECT id FROM logistics_locations LIMIT 1`) as unknown as Array<{ id: string }>)[0]?.id;
      if (!locId) return; // no location in this database: nothing to deduct from
      await tx.update(schema.cartOrders).set({ logisticsLocationId: locId, deliveredAt: new Date() } as any).where(eq(schema.cartOrders.id, fresh.coId));
      await tx.update(schema.cartOrders).set({ logisticsLocationId: locId, deliveredAt: new Date('2026-07-31T13:43:30Z') } as any).where(eq(schema.cartOrders.id, old.coId));
      await (svc as any).graduateToOrders(fresh.coId);
      await (svc as any).graduateToOrders(old.coId);
      expect(calls).toEqual([`deduct:${fresh.coId}`]);
    });
  });

  it('remitting a graduated cart order changes the one row', async () => {
    if (!merged) return;
    await inRollback(async (tx, svc) => {
      const s = await seedDeliveredCartOrder(tx);
      await (svc as any).graduateToOrders(s.coId);
      await svc.transitionStatus(s.coId, 'REMITTED', { id: s.admin.id, name: 'Admin', role: 'ADMIN' } as any);
      const rows = await tx.select({ status: schema.orders.status }).from(schema.orders)
        .where(or(eq(schema.orders.id, s.coId), eq(schema.orders.sourceCartOrderId, s.coId)));
      expect(rows).toEqual([{ status: 'REMITTED' }]);
    });
  });

  it('an old cart order id that became its copy opens the copy; other ids are unchanged', async () => {
    if (!merged) return;
    await inRollback(async (tx, svc) => {
      const s = await seedDeliveredCartOrder(tx);
      const oldId = randomUUID();
      await tx.execute(sql`ALTER TABLE cart_orders_legacy DISABLE TRIGGER trg_cart_orders_legacy_read_only`);
      await tx.execute(sql`
        INSERT INTO cart_orders_legacy (id, source_cart_id, customer_name, customer_phone_hash, status, graduated_order_id)
        VALUES (${oldId}::uuid, ${s.cartId}::uuid, 'Old', 'hash-old', 'DELIVERED', ${s.coId}::uuid)
      `);
      expect(await svc.resolveCartOrderId(oldId)).toBe(s.coId);
      expect(await svc.resolveCartOrderId(s.coId)).toBe(s.coId);
      const unknown = randomUUID();
      expect(await svc.resolveCartOrderId(unknown)).toBe(unknown);
    });
  });
});
