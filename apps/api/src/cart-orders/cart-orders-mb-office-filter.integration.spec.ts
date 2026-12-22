/**
 * Cart Orders "Media buyer office" filter (CEO 2026-12-21).
 *
 * The page is scoped by the CS branch (`servicing_branch_id`), so a
 * marketing-only office such as Remote or Ibadan showed 0 there while CS was
 * working its carts under another branch. The filter narrows by `branch_id` on
 * top of that scope; the strip and the list must agree.
 *
 * Everything runs in one transaction that is rolled back.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { db as schema } from '@yannis/shared';
import { getDb, closeConnections } from '../test/setup-integration';
import { createTestUser, createTestBranch } from '../test/factories/order.factory';
import { CartOrdersService } from './cart-orders.service';

const SKIP_IF_NO_DB = !process.env['TEST_DATABASE_URL'] && !process.env['DATABASE_URL'];

type Tx = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];
class Rollback extends Error {}

describe.skipIf(SKIP_IF_NO_DB)('Cart Orders media buyer office filter', () => {
  const db = getDb();

  afterAll(async () => {
    await closeConnections();
  });

  async function inRollback(fn: (tx: Tx, svc: CartOrdersService) => Promise<void>) {
    try {
      await db.transaction(async (tx) => {
        const svc = Object.create(CartOrdersService.prototype) as any;
        svc.db = tx;
        await fn(tx, svc as CartOrdersService);
        throw new Rollback();
      });
    } catch (e) {
      if (!(e instanceof Rollback)) throw e;
    }
  }

  async function seed(tx: Tx) {
    const t = tx as any;
    const remote = await createTestBranch(t);
    const ibadan = await createTestBranch(t);
    const csLagos = await createTestBranch(t);
    const csZambia = await createTestBranch(t);
    const otherCompanyCs = await createTestBranch(t);
    const mb = await createTestUser(t, { role: 'MEDIA_BUYER' as any });
    const add = (branchId: string, servicingBranchId: string, deleted = false) =>
      tx.insert(schema.cartOrders).values({
        mediaBuyerId: mb.id,
        status: deleted ? 'DELETED' : 'UNPROCESSED',
        ...(deleted ? { deletedAt: new Date() } : {}),
        customerName: 'Cart customer',
        customerPhoneHash: `hash-${randomUUID()}`,
        orderSource: 'online',
        branchId,
        servicingBranchId,
      } as any);
    await add(remote.id, csLagos.id);
    await add(remote.id, csLagos.id);
    await add(remote.id, csZambia.id);
    await add(remote.id, csZambia.id, true);
    await add(ibadan.id, csLagos.id);
    await add(ibadan.id, csLagos.id, true);
    await add(remote.id, otherCompanyCs.id);
    return { remote, ibadan, csLagos, csZambia, company: [remote.id, ibadan.id, csLagos.id, csZambia.id] };
  }

  const list = (svc: CartOrdersService, extra: Record<string, unknown>, branchId: string | null, scope: string[]) =>
    svc.list({ page: 1, limit: 50, sortBy: 'createdAt', sortOrder: 'desc', ...extra } as any, branchId, scope);
  const counts = (svc: CartOrdersService, office: string | undefined, branchId: string | null, scope: string[]) =>
    svc.getStatusCounts(branchId, undefined, undefined, undefined, scope, undefined, null, 'servicing', undefined, undefined, undefined, undefined, office);

  it('shows an office its carts under every CS branch, and the strip matches the list', async () => {
    await inRollback(async (tx, svc) => {
      const s = await seed(tx);
      // The reported problem: the office picked as the CS branch has nothing.
      expect((await list(svc, {}, s.remote.id, s.company)).total).toBe(0);

      const rows = await list(svc, { marketingBranchId: s.remote.id }, null, s.company);
      expect(rows.total).toBe(3);
      expect(rows.orders.every((o) => o.branchId === s.remote.id)).toBe(true);
      expect(await counts(svc, s.remote.id, null, s.company)).toEqual({ UNPROCESSED: 3, DELETED: 1 });
      expect((await list(svc, { marketingBranchId: s.remote.id, showDeleted: true }, null, s.company)).total).toBe(1);
      expect(await counts(svc, s.ibadan.id, null, s.company)).toEqual({ UNPROCESSED: 1, DELETED: 1 });
    });
  });

  it('narrows a chosen CS branch and never widens the scope', async () => {
    await inRollback(async (tx, svc) => {
      const s = await seed(tx);
      expect((await list(svc, { marketingBranchId: s.remote.id }, s.csZambia.id, s.company)).total).toBe(1);
      expect(await counts(svc, s.remote.id, s.csZambia.id, s.company)).toEqual({ UNPROCESSED: 1, DELETED: 1 });
      // No filter: unchanged.
      expect((await list(svc, {}, null, s.company)).total).toBe(4);
      expect(await counts(svc, undefined, null, s.company)).toEqual({ UNPROCESSED: 4, DELETED: 2 });
    });
  });

  it('offers only offices that have carts in scope', async () => {
    await inRollback(async (tx, svc) => {
      const s = await seed(tx);
      const ids = async (branchId: string | null) =>
        (await svc.listMarketingOffices(branchId, s.company)).map((b) => b.id).sort();
      expect(await ids(null)).toEqual([s.remote.id, s.ibadan.id].sort());
      expect(await ids(s.csZambia.id)).toEqual([s.remote.id]);
    });
  });
});
