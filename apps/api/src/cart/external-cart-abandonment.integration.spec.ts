/**
 * External form "Cart Abandonment" rows count on the MB's Cart Abandonment
 * tile and appear in its list (owner 2026-12-14).
 *
 * An MB's external Sheet form sends abandoned forms straight in as a cart order
 * (external_order_rows kind CART). They never get a cart_abandonments row, so
 * before this the MB could not see them anywhere. The tile (`countAllCarts`)
 * and its list (`listAbandoned`) must agree for every source and filter.
 *
 * Everything runs in one transaction that is rolled back.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { sql } from 'drizzle-orm';
import { db as schema } from '@yannis/shared';
import { getDb, closeConnections } from '../test/setup-integration';
import { createTestUser, createTestProduct, createTestBranch } from '../test/factories/order.factory';
import { CartService, type CartSources } from './cart.service';

const SKIP_IF_NO_DB = !process.env['TEST_DATABASE_URL'] && !process.env['DATABASE_URL'];

type Tx = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];
class Rollback extends Error {}

const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());

describe.skipIf(SKIP_IF_NO_DB)('external form cart abandonments on Marketing Orders', () => {
  const db = getDb();

  afterAll(async () => {
    await closeConnections();
  });

  async function inRollback(fn: (tx: Tx, svc: CartService) => Promise<void>) {
    try {
      await db.transaction(async (tx) => {
        const svc = Object.create(CartService.prototype) as any;
        svc.db = tx;
        await fn(tx, svc as CartService);
        throw new Rollback();
      });
    } catch (e) {
      if (!(e instanceof Rollback)) throw e;
    }
  }

  async function seed(tx: Tx) {
    const t = tx as any;
    const branch = await createTestBranch(t);
    const product = await createTestProduct(t);
    const otherProduct = await createTestProduct(t);
    const mb = await createTestUser(t, { role: 'MEDIA_BUYER' as any });
    const otherMb = await createTestUser(t, { role: 'MEDIA_BUYER' as any });
    const [campaign] = await tx.insert(schema.campaigns)
      .values({ name: 'Own form', mediaBuyerId: mb.id, branchId: branch.id })
      .returning({ id: schema.campaigns.id });

    // Two abandoned carts on the MB's own form.
    for (let i = 0; i < 2; i++) {
      await tx.insert(schema.cartAbandonments).values({
        campaignId: campaign!.id,
        customerName: `Form cart ${i}`,
        customerPhoneHash: `hash-${randomUUID()}`,
        customerPhone: `0803${String(1000000 + i)}`,
        productId: product.id,
        status: 'ABANDONED',
        currencyCode: 'NGN',
      } as any);
    }

    const [key] = (await tx.execute(
      sql`INSERT INTO external_api_keys (name, key_hash) VALUES ('test', ${randomUUID()}) RETURNING id`,
    )) as unknown as Array<{ id: string }>;

    async function externalCart(name: string, mbId: string, productId: string | null) {
      const [co] = await tx.insert(schema.cartOrders).values({
        mediaBuyerId: mbId,
        status: 'CS_ENGAGED',
        customerName: name,
        customerPhoneHash: `hash-${randomUUID()}`,
        customerPhone: '08037922863',
        branchId: branch.id,
        servicingBranchId: branch.id,
        orderSource: 'online',
        currencyCode: 'NGN',
      } as any).returning({ id: schema.cartOrders.id });
      if (productId) {
        await tx.insert(schema.cartOrderItems).values({ id: randomUUID(), cartOrderId: co!.id, productId, quantity: 1, unitPrice: '10000' } as any);
      }
      await tx.execute(sql`
        INSERT INTO external_order_rows (api_key_id, row_id, kind, result, order_id, media_buyer_id)
        VALUES (${key!.id}, ${randomUUID()}, 'CART', 'CREATED', ${co!.id}, ${mbId})
      `);
      return co!.id;
    }

    // MB's external cart row, plus a resend matched as a duplicate (must not count twice).
    const extId = await externalCart('Sheet cart', mb.id, product.id);
    await tx.execute(sql`
      INSERT INTO external_order_rows (api_key_id, row_id, kind, result, order_id, media_buyer_id)
      VALUES (${key!.id}, ${randomUUID()}, 'CART', 'DUPLICATE', ${extId}, ${mb.id})
    `);
    // A cart row with no known product (allowed for carts).
    await externalCart('Sheet cart no product', mb.id, null);
    // Another MB's external cart row.
    await externalCart('Other MB sheet cart', otherMb.id, otherProduct.id);

    return { branch, product, otherProduct, mb, otherMb, campaignId: campaign!.id, extId };
  }

  async function tileAndList(
    svc: CartService,
    scope: { mediaBuyerId?: string; branchId: string; productId?: string; campaignId?: string; sources: CartSources },
  ) {
    const opts = { ...scope, startDate: TODAY, endDate: TODAY };
    const tile = await svc.countAllCarts(opts);
    const list = await svc.listAbandoned({ ...opts, page: 1, limit: 50, includeRecovered: true });
    return { tile, list };
  }

  it('the tile counts own-form carts plus external cart rows, and the list matches it', async () => {
    await inRollback(async (tx, svc) => {
      const s = await seed(tx);
      const expectations: Array<[CartSources, number]> = [['form', 2], ['external', 2], ['all', 4]];
      for (const [sources, expected] of expectations) {
        const { tile, list } = await tileAndList(svc, { mediaBuyerId: s.mb.id, branchId: s.branch.id, sources });
        expect(tile, sources).toBe(expected);
        expect(list.total, sources).toBe(expected);
        expect(list.items, sources).toHaveLength(expected);
      }
    });
  });

  it('an external row shows the cart order it became, its status and the MB', async () => {
    await inRollback(async (tx, svc) => {
      const s = await seed(tx);
      const { list } = await tileAndList(svc, { mediaBuyerId: s.mb.id, branchId: s.branch.id, sources: 'external' });
      const row = list.items.find((i) => i.id === s.extId)!;
      expect(row.source).toBe('external');
      expect(row.cartOrderNumber).toEqual(expect.any(Number));
      expect(row.cartOrderStatus).toBe('CS_ENGAGED');
      expect(row.mediaBuyerId).toBe(s.mb.id);
      expect(row.productId).toBe(s.product.id);
      expect(row.campaignId).toBeNull();
      // Raw phone only when asked for.
      expect(row.customerPhone).toBeNull();
    });
  });

  it('filters: Product narrows both sources, a Form leaves external rows out, Head of Marketing sees every MB', async () => {
    await inRollback(async (tx, svc) => {
      const s = await seed(tx);
      const cases: Array<[string, Parameters<typeof tileAndList>[1], number]> = [
        ['product', { mediaBuyerId: s.mb.id, branchId: s.branch.id, productId: s.product.id, sources: 'all' }, 3],
        ['form', { mediaBuyerId: s.mb.id, branchId: s.branch.id, campaignId: s.campaignId, sources: 'all' }, 2],
        ['all MBs', { branchId: s.branch.id, sources: 'all' }, 5],
        ['other MB', { mediaBuyerId: s.otherMb.id, branchId: s.branch.id, sources: 'all' }, 1],
      ];
      for (const [label, scope, expected] of cases) {
        const { tile, list } = await tileAndList(svc, scope);
        expect(tile, label).toBe(expected);
        expect(list.total, label).toBe(expected);
      }
    });
  });

  it('paging across both sources returns every row once', async () => {
    await inRollback(async (tx, svc) => {
      const s = await seed(tx);
      const seen: string[] = [];
      for (let page = 1; page <= 4; page++) {
        const list = await svc.listAbandoned({
          mediaBuyerId: s.mb.id, branchId: s.branch.id, startDate: TODAY, endDate: TODAY,
          includeRecovered: true, sources: 'all', page, limit: 1,
        });
        expect(list.items).toHaveLength(1);
        seen.push(`${list.items[0]!.source}:${list.items[0]!.id}`);
      }
      expect(new Set(seen).size).toBe(4);
    });
  });

  it('without sources, CS lists are unchanged: own-form carts only', async () => {
    await inRollback(async (tx, svc) => {
      const s = await seed(tx);
      const list = await svc.listAbandoned({ branchId: s.branch.id, startDate: TODAY, endDate: TODAY });
      expect(list.items.every((i) => i.source === 'form')).toBe(true);
      expect(await svc.countAllCarts({ branchId: s.branch.id, startDate: TODAY, endDate: TODAY })).toBe(2);
    });
  });
});
