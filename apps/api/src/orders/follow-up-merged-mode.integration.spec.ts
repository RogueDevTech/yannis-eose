/**
 * One orders table, phase 4 release A (plan: .claude/docs/one-orders-table-plan.md).
 *
 * After migration 0372 a follow-up order lives in all_orders. These check that
 * the follow-up code then graduates the row IN PLACE (no copy) with the copy's
 * markers, that deletion acts on that one row, that a graduation blocked as a
 * duplicate keeps pointing at the other order, that old ids and old order
 * numbers still find the row, and that the remittance mirror leaves a
 * customer's other follow-up orders alone. Skipped where 0372 has not run.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { randomUUID } from 'crypto';
import { eq, or, sql } from 'drizzle-orm';
import { Logger } from '@nestjs/common';
import { db as schema, SYSTEM_ACTOR_ID } from '@yannis/shared';
import { getDb, closeConnections } from '../test/setup-integration';
import { createTestUser, createTestProduct, createTestBranch } from '../test/factories/order.factory';
import { FollowUpConfigService } from './follow-up-config.service';
import { resetCartMergedCacheForTests } from '../cart-orders/cart-merge-mode';
import { syncRemittedToSourceTables } from '../logistics/logistics.service';

const SKIP_IF_NO_DB = !process.env['TEST_DATABASE_URL'] && !process.env['DATABASE_URL'];

type Tx = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];
class Rollback extends Error {}

const OFF = { enabled: false, windowDays: 14 };
const rules = (graduationGuardOn: boolean) => ({
  forBranch: async () => ({
    graduationGuard: graduationGuardOn ? { enabled: true, windowDays: 14 } : OFF,
    cartPullGuard: OFF,
    preDeliveryCheck: { mode: 'OFF', windowDays: 14 },
  }),
  forBranches: async () => () => ({ graduationGuard: OFF, cartPullGuard: OFF }),
});

function makeService(tx: Tx, calls: string[], graduationGuardOn = false): FollowUpConfigService {
  const svc = Object.create(FollowUpConfigService.prototype) as any;
  svc.db = tx;
  svc.duplicateRules = rules(graduationGuardOn);
  svc.inventoryService = {
    reverseDeliveryForOrderInTx: async (_tx: unknown, id: string) => { calls.push(`reverse:${id}`); },
    completeDeliveryInventory: async (id: string) => { calls.push(`deduct:${id}`); return { landedCost: 0 }; },
  };
  svc.generalLedger = { postSalesInvoice: async () => ({ posted: false }) };
  svc.logger = new Logger('FollowUpMergedModeTest');
  return svc as FollowUpConfigService;
}

describe.skipIf(SKIP_IF_NO_DB)('follow-up orders after the move to one orders table (0372)', () => {
  const db = getDb();
  let merged = false;

  beforeAll(async () => {
    resetCartMergedCacheForTests();
    const rows = (await db.execute(sql`SELECT to_regclass('public.follow_up_orders_legacy') IS NOT NULL AS m`)) as unknown as Array<{ m: boolean }>;
    merged = rows[0]?.m === true;
  });

  afterAll(async () => {
    await closeConnections();
  });

  async function inRollback(fn: (tx: Tx, calls: string[]) => Promise<void>) {
    const calls: string[] = [];
    try {
      await db.transaction(async (tx) => {
        await fn(tx, calls);
        throw new Rollback();
      });
    } catch (e) {
      if (!(e instanceof Rollback)) throw e;
    }
  }

  async function seed(tx: Tx, opts: { status?: string; phoneHash?: string; deliveredAt?: Date | null } = {}) {
    const t = tx as any;
    await tx.insert(schema.users).values({
      id: SYSTEM_ACTOR_ID, name: 'System', email: 'system@actor.yannis.invalid',
      passwordHash: '!no-login', role: 'TPL_RIDER', status: 'ARCHIVED',
    } as any).onConflictDoNothing();
    const branch = await createTestBranch(t);
    const product = await createTestProduct(t);
    const mb = await createTestUser(t, { role: 'MEDIA_BUYER' as any });
    const admin = await createTestUser(t, { role: 'ADMIN' as any });
    const phoneHash = opts.phoneHash ?? `hash-${randomUUID()}`;
    const [source] = await tx.insert(schema.orders).values({
      status: 'CS_ENGAGED', customerName: 'Source', customerPhoneHash: phoneHash, totalAmount: '10000',
      branchId: branch.id, servicingBranchId: branch.id, orderSource: 'edge-form', frozenForFollowUp: true,
    } as any).returning({ id: schema.orders.id });
    const [fu] = await tx.insert(schema.followUpOrders).values({
      sourceOrderId: source!.id,
      mediaBuyerId: mb.id,
      status: opts.status ?? 'DELIVERED',
      customerName: 'FU Customer',
      customerPhoneHash: phoneHash,
      totalAmount: '10000',
      branchId: branch.id,
      servicingBranchId: branch.id,
      orderSource: 'follow-up',
      deliveredAt: opts.deliveredAt === undefined ? new Date() : opts.deliveredAt,
    } as any).returning({ id: schema.followUpOrders.id, orderNumber: schema.followUpOrders.orderNumber });
    await tx.insert(schema.followUpOrderItems).values({
      followUpOrderId: fu!.id, productId: product.id, quantity: 1, unitPrice: '10000',
    } as any);
    return { fuId: fu!.id, orderNumber: fu!.orderNumber, sourceId: source!.id, mbId: mb.id, admin, branchId: branch.id, productId: product.id, phoneHash };
  }

  it('graduation marks the follow-up order itself, with the copy markers; no copy is made', async () => {
    if (!merged) return;
    await inRollback(async (tx, calls) => {
      const s = await seed(tx);
      const svc = makeService(tx, calls);
      await (svc as any).graduateToOrders(s.fuId);

      const inOrders = await tx
        .select({
          id: schema.orders.id, pipeline: schema.orders.pipeline, orderSource: schema.orders.orderSource,
          isFollowUp: schema.orders.isFollowUp, isDeliveredFollowUp: schema.orders.isDeliveredFollowUp,
          followUpSourceOrderId: schema.orders.followUpSourceOrderId, mediaBuyerId: schema.orders.mediaBuyerId,
        })
        .from(schema.orders)
        .where(or(eq(schema.orders.id, s.fuId), eq(schema.orders.sourceFollowUpOrderId, s.fuId)));
      expect(inOrders).toEqual([{
        id: s.fuId, pipeline: 'follow_up', orderSource: 'graduated_follow_up', isFollowUp: true,
        isDeliveredFollowUp: true, followUpSourceOrderId: s.sourceId, mediaBuyerId: s.mbId,
      }]);

      const [view] = await tx
        .select({ graduatedOrderId: schema.followUpOrders.graduatedOrderId, status: schema.followUpOrders.status })
        .from(schema.followUpOrders)
        .where(eq(schema.followUpOrders.id, s.fuId));
      expect(view).toEqual({ graduatedOrderId: s.fuId, status: 'DELIVERED' });

      const events = await tx.select({ eventType: schema.orderTimelineEvents.eventType, metadata: schema.orderTimelineEvents.metadata })
        .from(schema.orderTimelineEvents).where(eq(schema.orderTimelineEvents.orderId, s.fuId));
      expect(events.filter((e) => (e.metadata as any)?.inPlace === true)).toHaveLength(1);
      const invoices = await tx.select({ id: schema.invoices.id }).from(schema.invoices).where(eq(schema.invoices.orderId, s.fuId));
      expect(invoices).toHaveLength(1);

      // A second attempt changes nothing.
      await (svc as any).graduateToOrders(s.fuId);
      const again = await tx.select({ id: schema.orders.id }).from(schema.orders)
        .where(or(eq(schema.orders.id, s.fuId), eq(schema.orders.sourceFollowUpOrderId, s.fuId)));
      expect(again).toHaveLength(1);
    });
  });

  it('a graduation skipped as a duplicate keeps the other order id and stays out of orders', async () => {
    if (!merged) return;
    await inRollback(async (tx, calls) => {
      const s = await seed(tx);
      const [other] = await tx.insert(schema.orders).values({
        status: 'CONFIRMED', customerName: 'Other', customerPhoneHash: s.phoneHash, totalAmount: '10000',
        branchId: s.branchId, servicingBranchId: s.branchId, orderSource: 'edge-form',
      } as any).returning({ id: schema.orders.id });
      await tx.insert(schema.orderItems).values({ orderId: other!.id, productId: s.productId, quantity: 1, unitPrice: '10000' } as any);

      await (makeService(tx, calls, true) as any).graduateToOrders(s.fuId);
      const [view] = await tx.select({ graduatedOrderId: schema.followUpOrders.graduatedOrderId })
        .from(schema.followUpOrders).where(eq(schema.followUpOrders.id, s.fuId));
      expect(view?.graduatedOrderId).toBe(other!.id);
      const inOrders = await tx.select({ id: schema.orders.id }).from(schema.orders).where(eq(schema.orders.id, s.fuId));
      expect(inOrders).toHaveLength(0);
      expect(calls).toEqual([]);
    });
  });

  it('deleting a graduated follow-up order acts on the one row and reverses its stock', async () => {
    if (!merged) return;
    await inRollback(async (tx, calls) => {
      const s = await seed(tx);
      const svc = makeService(tx, calls);
      await (svc as any).graduateToOrders(s.fuId);
      const admin = { id: s.admin.id, name: 'Admin', role: 'ADMIN' } as any;
      // A delivered order cannot be deleted directly: a manager retracks it first.
      await svc.transitionFollowUpOrderStatus(s.fuId, 'CONFIRMED', admin);
      const [mid] = await tx.select({ status: schema.orders.status }).from(schema.orders).where(eq(schema.orders.id, s.fuId));
      expect(mid?.status).toBe('CONFIRMED');
      await svc.transitionFollowUpOrderStatus(s.fuId, 'CS_ENGAGED', admin);
      await svc.transitionFollowUpOrderStatus(s.fuId, 'DELETED', admin);
      const [row] = await tx.select({ status: schema.orders.status, deletedAt: schema.orders.deletedAt })
        .from(schema.orders).where(eq(schema.orders.id, s.fuId));
      expect(row?.status).toBe('DELETED');
      expect(row?.deletedAt).not.toBeNull();
      expect(calls.filter((c) => c.startsWith('reverse:'))).toEqual([`reverse:${s.fuId}`]);
    });
  });

  it('graduation deducts stock for a new delivery, not for one delivered before 2026-12-07 13:00 UTC (hand-corrected)', async () => {
    if (!merged) return;
    await inRollback(async (tx, calls) => {
      const locId = (await tx.execute(sql`SELECT id FROM logistics_locations LIMIT 1`) as unknown as Array<{ id: string }>)[0]?.id;
      if (!locId) return;
      const fresh = await seed(tx);
      const old = await seed(tx, { deliveredAt: new Date('2026-07-31T13:43:30Z') });
      await tx.update(schema.followUpOrders).set({ logisticsLocationId: locId } as any).where(or(eq(schema.followUpOrders.id, fresh.fuId), eq(schema.followUpOrders.id, old.fuId)));
      const svc = makeService(tx, calls);
      await (svc as any).graduateToOrders(fresh.fuId);
      await (svc as any).graduateToOrders(old.fuId);
      expect(calls).toEqual([`deduct:${fresh.fuId}`]);
    });
  });

  it('an old follow-up id and an old order number find the row it became', async () => {
    if (!merged) return;
    await inRollback(async (tx, calls) => {
      const s = await seed(tx);
      const svc = makeService(tx, calls);
      await (svc as any).graduateToOrders(s.fuId);
      const oldId = randomUUID();
      const oldNumber = 9_000_000 + Math.floor(Math.random() * 999_999);
      await tx.execute(sql`ALTER TABLE follow_up_orders_legacy DISABLE TRIGGER trg_follow_up_orders_legacy_read_only`);
      await tx.execute(sql`
        INSERT INTO follow_up_orders_legacy (id, order_number, customer_name, customer_phone_hash, status, graduated_order_id)
        VALUES (${oldId}::uuid, ${oldNumber}, 'Old', 'hash-old', 'DELIVERED', ${s.fuId}::uuid)
      `);
      await tx.execute(sql`INSERT INTO cutover_0372_follow_up_ids (follow_up_id, row_id, kind) VALUES (${oldId}::uuid, ${s.fuId}::uuid, 'pair')`);

      expect(await svc.resolveFollowUpOrderId(oldId)).toBe(s.fuId);
      expect(await svc.resolveFollowUpOrderId(s.fuId)).toBe(s.fuId);
      const unknown = randomUUID();
      expect(await svc.resolveFollowUpOrderId(unknown)).toBe(unknown);

      const list = await svc.listFollowUpOrders({ search: String(oldNumber), page: 1, limit: 10 } as any, null, null);
      expect(list.orders.map((o: { id: string }) => o.id)).toEqual([s.fuId]);
    });
  });

  it('assigning a closer never moves a follow-up order back (both structures)', async () => {
    await inRollback(async (tx, calls) => {
      const confirmed = await seed(tx, { status: 'CONFIRMED', deliveredAt: null });
      const fresh = await seed(tx, { status: 'UNPROCESSED', deliveredAt: null });
      const closer = await createTestUser(tx as any, { role: 'CS_CLOSER' as any });
      const svc = makeService(tx, calls);
      (svc as any).events = { emitToUser: () => {} };
      await svc.assignFollowUpOrder(confirmed.fuId, closer.id, confirmed.admin as any, true);
      await svc.bulkAssignFollowUpOrders([fresh.fuId], [closer.id], fresh.admin as any);
      const rows = await tx.select({ id: schema.followUpOrders.id, status: schema.followUpOrders.status, cs: schema.followUpOrders.assignedCsId })
        .from(schema.followUpOrders).where(or(eq(schema.followUpOrders.id, confirmed.fuId), eq(schema.followUpOrders.id, fresh.fuId)));
      const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
      expect(byId[confirmed.fuId]).toMatchObject({ status: 'CONFIRMED', cs: closer.id });
      expect(byId[fresh.fuId]).toMatchObject({ status: 'CS_ASSIGNED', cs: closer.id });
    });
  });

  it("remitting a graduated follow-up order does not touch the customer's other follow-up orders", async () => {
    if (!merged) return;
    await inRollback(async (tx, calls) => {
      const s = await seed(tx);
      const live = await seed(tx, { status: 'CS_ENGAGED', phoneHash: s.phoneHash, deliveredAt: null });
      await tx.update(schema.followUpOrders).set({ servicingBranchId: s.branchId } as any).where(eq(schema.followUpOrders.id, live.fuId));
      await (makeService(tx, calls) as any).graduateToOrders(s.fuId);
      await tx.update(schema.orders).set({ status: 'REMITTED' } as any).where(eq(schema.orders.id, s.fuId));

      await syncRemittedToSourceTables(tx as never, [{
        id: s.fuId, orderSource: 'graduated_follow_up', isFollowUp: true, customerPhoneHash: s.phoneHash, servicingBranchId: s.branchId,
      }]);
      const [other] = await tx.select({ status: schema.followUpOrders.status })
        .from(schema.followUpOrders).where(eq(schema.followUpOrders.id, live.fuId));
      expect(other?.status).toBe('CS_ENGAGED');
    });
  });
});
