/**
 * Cart orders are credited to the right media buyer (Dec 7 2026).
 *
 * 1. The boot backfill only takes the MB from the cart order's own source cart
 *    campaign. A former second pass picked a RANDOM campaign + MB from the cart
 *    order's branch for anything left unattributed.
 * 2. A cart saved without an MB (backup form) is credited to its campaign's MB
 *    on pull, and a NULL-MB cart order is credited to its campaign's MB when it
 *    graduates (and the cart order gets the MB written back).
 *
 * Runs everything inside one drizzle transaction per test that is always rolled
 * back. The service gets that transaction as both its Drizzle handle and its raw
 * postgres client, so its own withActor()/unsafeWithActor() writes nest inside it.
 */

import { describe, it, expect, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { eq, or, sql } from 'drizzle-orm';
import { Logger } from '@nestjs/common';
import { db as schema, SYSTEM_ACTOR_ID } from '@yannis/shared';
import { getDb, closeConnections } from '../test/setup-integration';
import { createTestUser, createTestProduct, createTestBranch } from '../test/factories/order.factory';
import { CartOrdersService } from './cart-orders.service';
import { CartService } from '../cart/cart.service';

const SKIP_IF_NO_DB = !process.env['TEST_DATABASE_URL'] && !process.env['DATABASE_URL'];

type Tx = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];

class Rollback extends Error {}

const OFF = { enabled: false, windowDays: 14 };
const duplicateRulesOff = {
  forBranch: async () => ({ graduationGuard: OFF, cartPullGuard: OFF }),
  forBranches: async () => () => ({ graduationGuard: OFF, cartPullGuard: OFF }),
};

/** Build the service without its constructor (which fires boot jobs). */
function makeService(tx: Tx): CartOrdersService {
  const svc = Object.create(CartOrdersService.prototype) as any;
  svc.db = tx;
  svc.pg = (tx as any).session.client;
  svc.duplicateRules = duplicateRulesOff;
  svc.inventoryService = {};
  svc.generalLedger = {};
  svc.logger = new Logger('CartOrdersServiceTest');
  return svc as CartOrdersService;
}

describe.skipIf(SKIP_IF_NO_DB)('cart order MB credit', () => {
  const db = getDb();

  afterAll(async () => {
    await closeConnections();
  });

  /** Run `fn` in a transaction that is always rolled back. */
  async function inRollback(fn: (tx: Tx, svc: CartOrdersService) => Promise<void>) {
    try {
      await db.transaction(async (tx) => {
        await fn(tx, makeService(tx));
        throw new Rollback();
      });
    } catch (e) {
      if (!(e instanceof Rollback)) throw e;
    }
  }

  async function seed(tx: Tx) {
    const t = tx as any;
    await tx.insert(schema.users).values({
      id: SYSTEM_ACTOR_ID, name: 'System', email: 'system@actor.yannis.invalid',
      passwordHash: '!no-login', role: 'TPL_RIDER', status: 'ARCHIVED',
    } as any).onConflictDoNothing();
    const branch = await createTestBranch(t);
    const product = await createTestProduct(t);
    const formMb = await createTestUser(t, { role: 'MEDIA_BUYER' as any });
    const [campaign] = await tx.insert(schema.campaigns)
      .values({ name: 'MB credit form', mediaBuyerId: formMb.id, branchId: branch.id })
      .returning({ id: schema.campaigns.id });
    // Decoy campaigns in the same branch: the old random pass picked from these.
    const decoyMbs: string[] = [];
    for (let i = 0; i < 5; i++) {
      const mb = await createTestUser(t, { role: 'MEDIA_BUYER' as any });
      decoyMbs.push(mb.id);
      await tx.insert(schema.campaigns).values({ name: `Decoy ${i}`, mediaBuyerId: mb.id, branchId: branch.id });
    }
    return { branch, product, formMb, campaignId: campaign!.id, decoyMbs };
  }

  async function insertCart(tx: Tx, campaignId: string, productId: string, mediaBuyerId: string | null) {
    const [cart] = await tx.insert(schema.cartAbandonments).values({
      campaignId,
      mediaBuyerId,
      customerName: 'Cart Customer',
      customerPhoneHash: `hash-${randomUUID()}`,
      customerPhone: `080${Math.floor(10_000_000 + Math.random() * 89_999_999)}`,
      productId,
      status: 'ABANDONED',
    } as any).returning({ id: schema.cartAbandonments.id });
    return cart!.id;
  }

  async function insertCartOrder(
    tx: Tx,
    sourceCartId: string,
    vals: { campaignId: string | null; mediaBuyerId: string | null; branchId: string; status?: string },
  ) {
    const [co] = await tx.insert(schema.cartOrders).values({
      sourceCartId,
      campaignId: vals.campaignId,
      mediaBuyerId: vals.mediaBuyerId,
      status: vals.status ?? 'UNPROCESSED',
      customerName: 'Cart Customer',
      customerPhoneHash: `hash-${randomUUID()}`,
      customerPhone: '08011112222',
      totalAmount: '10000',
      branchId: vals.branchId,
      servicingBranchId: vals.branchId,
      orderSource: 'online',
    } as any).returning({ id: schema.cartOrders.id });
    return co!.id;
  }

  async function cartOrderMb(tx: Tx, id: string) {
    const [row] = await tx
      .select({ mediaBuyerId: schema.cartOrders.mediaBuyerId, campaignId: schema.cartOrders.campaignId })
      .from(schema.cartOrders)
      .where(eq(schema.cartOrders.id, id));
    return row!;
  }

  it('boot backfill credits only the source cart campaign MB, never a random branch campaign', async () => {
    await inRollback(async (tx, svc) => {
      const s = await seed(tx);
      // Unattributed cart orders (MB and campaign NULL) in a branch full of decoys.
      const ids: string[] = [];
      for (let i = 0; i < 8; i++) {
        const cartId = await insertCart(tx, s.campaignId, s.product.id, null);
        ids.push(await insertCartOrder(tx, cartId, { campaignId: null, mediaBuyerId: null, branchId: s.branch.id }));
      }
      // A cart order that already has an MB keeps it.
      const otherMb = s.decoyMbs[0]!;
      const keptCart = await insertCart(tx, s.campaignId, s.product.id, null);
      const kept = await insertCartOrder(tx, keptCart, { campaignId: s.campaignId, mediaBuyerId: otherMb, branchId: s.branch.id });

      await svc.backfillMissingMediaBuyers();

      for (const id of ids) {
        expect(await cartOrderMb(tx, id)).toEqual({ mediaBuyerId: s.formMb.id, campaignId: s.campaignId });
      }
      expect((await cartOrderMb(tx, kept)).mediaBuyerId).toBe(otherMb);
    });
  });

  it('boot backfill reads only the source cart chain, never the cart order branch', async () => {
    // cart_abandonments.campaign_id and campaigns.media_buyer_id are NOT NULL, so
    // every source cart resolves to exactly one MB. Put the source cart on a form
    // in ANOTHER branch: the MB must be that form's MB, never a decoy campaign in
    // the cart order's own branch (what the removed random pass picked from).
    await inRollback(async (tx, svc) => {
      const s = await seed(tx);
      const otherBranch = await createTestBranch(tx as any);
      const farMb = await createTestUser(tx as any, { role: 'MEDIA_BUYER' as any });
      const [farCampaign] = await tx.insert(schema.campaigns)
        .values({ name: 'Far form', mediaBuyerId: farMb.id, branchId: otherBranch.id })
        .returning({ id: schema.campaigns.id });
      const farCart = await insertCart(tx, farCampaign!.id, s.product.id, null);
      const coId = await insertCartOrder(tx, farCart, { campaignId: null, mediaBuyerId: null, branchId: s.branch.id });

      await svc.backfillMissingMediaBuyers();

      const row = await cartOrderMb(tx, coId);
      expect(row.mediaBuyerId).toBe(farMb.id);
      expect(s.decoyMbs).not.toContain(row.mediaBuyerId);
      expect(row.mediaBuyerId).not.toBe(s.formMb.id);
    });
  });

  it('pull credits a cart saved without an MB to its campaign MB; an MB on the cart wins', async () => {
    await inRollback(async (tx, svc) => {
      const s = await seed(tx);
      const noMbCart = await insertCart(tx, s.campaignId, s.product.id, null);
      const ownMb = s.decoyMbs[1]!;
      const withMbCart = await insertCart(tx, s.campaignId, s.product.id, ownMb);

      const res = await svc.pullFromAbandonedCarts([noMbCart, withMbCart], s.branch.id, { id: SYSTEM_ACTOR_ID } as any, null);
      expect(res.pulled).toBe(2);

      const rows = await tx
        .select({ sourceCartId: schema.cartOrders.sourceCartId, mediaBuyerId: schema.cartOrders.mediaBuyerId })
        .from(schema.cartOrders)
        .where(eq(schema.cartOrders.campaignId, s.campaignId));
      const bySource = new Map(rows.map((r) => [r.sourceCartId, r.mediaBuyerId]));
      expect(bySource.get(noMbCart)).toBe(s.formMb.id);
      expect(bySource.get(withMbCart)).toBe(ownMb);
    });
  });

  it('graduation of a NULL-MB cart order credits the campaign MB and writes it back', async () => {
    await inRollback(async (tx, svc) => {
      const s = await seed(tx);
      const cartId = await insertCart(tx, s.campaignId, s.product.id, null);
      const coId = await insertCartOrder(tx, cartId, {
        campaignId: s.campaignId, mediaBuyerId: null, branchId: s.branch.id, status: 'DELIVERED',
      });
      await tx.insert(schema.cartOrderItems).values({
        cartOrderId: coId, productId: s.product.id, quantity: 1, unitPrice: '10000',
      } as any);

      await (svc as any).graduateToOrders(coId);

      const [order] = await tx
        .select({ id: schema.orders.id, mediaBuyerId: schema.orders.mediaBuyerId })
        .from(schema.orders)
        // Before 0371 a copy points at the cart order; after it the cart order IS the row.
        .where(or(eq(schema.orders.sourceCartOrderId, coId), eq(schema.orders.id, coId)));
      expect(order?.mediaBuyerId).toBe(s.formMb.id);
      expect((await cartOrderMb(tx, coId)).mediaBuyerId).toBe(s.formMb.id);
    });
  });

  it('a cart event naming a deleted branch does not block graduation (prod: 2 stuck since Jul 31 2026)', async () => {
    // Before 0371 only: after it, cart events are order events and cannot name a missing branch.
    const [m] = (await db.execute(sql`SELECT to_regclass('public.cart_orders_legacy') IS NOT NULL AS merged`)) as unknown as Array<{ merged: boolean }>;
    if (m?.merged) return;
    await inRollback(async (tx, svc) => {
      const s = await seed(tx);
      const cartId = await insertCart(tx, s.campaignId, s.product.id, null);
      const coId = await insertCartOrder(tx, cartId, {
        campaignId: s.campaignId, mediaBuyerId: null, branchId: s.branch.id, status: 'DELIVERED',
      });
      await tx.insert(schema.cartOrderItems).values({
        cartOrderId: coId, productId: s.product.id, quantity: 1, unitPrice: '10000',
      } as any);
      // Delivered Jul 31 like the two prod orders: stock was corrected by hand, no deduction now.
      await tx.update(schema.cartOrders).set({ deliveredAt: new Date('2026-07-31T13:43:30Z') } as any).where(eq(schema.cartOrders.id, coId));
      const deductions: string[] = [];
      (svc as any).inventoryService = { completeDeliveryInventory: async (id: string) => { deductions.push(id); return { landedCost: 0 }; } };
      (svc as any).generalLedger = { postSalesInvoice: async () => ({ posted: false }) };
      const deadBranch = randomUUID();
      await tx.insert(schema.cartOrderTimelineEvents).values({
        cartOrderId: coId, eventType: 'ORDER_CONFIRMED', description: 'Order confirmed.', branchId: deadBranch,
      } as any);

      await (svc as any).graduateToOrders(coId);

      const [order] = await tx
        .select({ id: schema.orders.id })
        .from(schema.orders)
        .where(eq(schema.orders.sourceCartOrderId, coId));
      expect(order).toBeDefined();
      const events = await tx
        .select({ branchId: schema.orderTimelineEvents.branchId, metadata: schema.orderTimelineEvents.metadata })
        .from(schema.orderTimelineEvents)
        .where(eq(schema.orderTimelineEvents.orderId, order!.id));
      const copied = events.find((e) => (e.metadata as Record<string, unknown> | null)?.['missingBranchId'] === deadBranch);
      expect(copied?.branchId ?? null).toBeNull();
      expect(deductions).toEqual([]);
    });
  });

  it('graduation keeps an MB already on the cart order', async () => {
    await inRollback(async (tx, svc) => {
      const s = await seed(tx);
      const ownMb = s.decoyMbs[2]!;
      const cartId = await insertCart(tx, s.campaignId, s.product.id, ownMb);
      const coId = await insertCartOrder(tx, cartId, {
        campaignId: s.campaignId, mediaBuyerId: ownMb, branchId: s.branch.id, status: 'DELIVERED',
      });
      await tx.insert(schema.cartOrderItems).values({
        cartOrderId: coId, productId: s.product.id, quantity: 1, unitPrice: '10000',
      } as any);

      await (svc as any).graduateToOrders(coId);

      const [order] = await tx
        .select({ mediaBuyerId: schema.orders.mediaBuyerId })
        .from(schema.orders)
        // Before 0371 a copy points at the cart order; after it the cart order IS the row.
        .where(or(eq(schema.orders.sourceCartOrderId, coId), eq(schema.orders.id, coId)));
      expect(order?.mediaBuyerId).toBe(ownMb);
    });
  });

  it('cart save without an MB stores the campaign MB; an MB in the payload wins', async () => {
    await inRollback(async (tx) => {
      const s = await seed(tx);
      const cartService = new CartService(tx as any, { emitToRoom: () => {} } as any, {} as any, {} as any);
      const base = { campaignId: s.campaignId, customerName: 'Backup Form', productId: s.product.id };
      const noMb = await cartService.save({ ...base, customerPhoneHash: `hash-${randomUUID()}` });
      const ownMb = s.decoyMbs[3]!;
      const withMb = await cartService.save({ ...base, customerPhoneHash: `hash-${randomUUID()}`, mediaBuyerId: ownMb });
      // A later save without an MB never replaces the stored one.
      await cartService.save({ ...base, customerPhoneHash: (await tx
        .select({ h: schema.cartAbandonments.customerPhoneHash })
        .from(schema.cartAbandonments)
        .where(eq(schema.cartAbandonments.id, withMb.id)))[0]!.h });

      const mbOf = async (id: string) => (await tx
        .select({ mb: schema.cartAbandonments.mediaBuyerId })
        .from(schema.cartAbandonments)
        .where(eq(schema.cartAbandonments.id, id)))[0]!.mb;
      expect(await mbOf(noMb.id)).toBe(s.formMb.id);
      expect(await mbOf(withMb.id)).toBe(ownMb);
    });
  });
});
