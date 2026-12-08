/**
 * Pay online, end to end on the database (owner 2026-12-08).
 *
 * - The order is created at submit, before payment, and never rejected.
 * - No payment can start: the order is Pay on delivery and says why.
 * - Paystack confirming twice (redirect + webhook) marks it paid once.
 * - Money that does not match the order is recorded, never marked paid.
 * - A paid online order is never on a cash remittance.
 *
 * Writes real rows (create() runs its own transactions): run it against a
 * throwaway database.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import { randomUUID } from 'crypto';
import { sql, eq, and } from 'drizzle-orm';
import { db as schema, createOrderSchema } from '@yannis/shared';
import { getDb, closeConnections } from '../test/setup-integration';
import { createTestBranch, createTestProduct, createTestUser } from '../test/factories/order.factory';
import { BranchTeamsService } from '../branches/branch-teams.service';
import { createFakeCacheService } from '../test/fake-cache';
import { OrdersService } from '../orders/orders.service';
import { LogisticsService } from '../logistics/logistics.service';
import { PaystackUnavailableError } from './paystack.service';
import { withPaystackFeeKobo } from './online-payment';

const SKIP_IF_NO_DB = !process.env['TEST_DATABASE_URL'] && !process.env['DATABASE_URL'];

/** Any method: resolves to null. Enough for the side services create() touches. */
const lenient = (): any =>
  new Proxy(
    {},
    { get: (_t, prop) => (prop === 'then' ? undefined : (..._a: unknown[]) => Promise.resolve(null)) },
  );

/** In-memory Redis: get / set (with NX) / del. */
const memRedis = () => {
  const m = new Map<string, string>();
  return {
    get: async (k: string) => m.get(k) ?? null,
    set: async (k: string, v: string, ...args: unknown[]) => {
      if (args.includes('NX') && m.has(k)) return null;
      m.set(k, v);
      return 'OK';
    },
    del: async (k: string) => (m.delete(k) ? 1 : 0),
  };
};

type PaystackStub = {
  initCalls: number;
  lastAmountKobo?: number;
  init: null | { authorizationUrl: string; reference: string; accessCode: string };
  verify: null | 'down' | { status: 'success' | 'failed'; amount: number; currency: string; reference: string };
};

describe.skipIf(SKIP_IF_NO_DB)('Pay online flow', () => {
  const db = getDb();
  const stub: PaystackStub = { initCalls: 0, init: null, verify: null };
  const paystack = {
    isConfigured: () => true,
    initializeTransaction: async (p: { reference?: string; amountInKobo?: number }) => {
      stub.initCalls++;
      stub.lastAmountKobo = p.amountInKobo;
      return stub.init ? { ...stub.init, reference: p.reference ?? stub.init.reference } : null;
    },
    verifyTransaction: async () => {
      if (stub.verify === 'down') throw new PaystackUnavailableError('Paystack verify unavailable: http 503');
      return stub.verify;
    },
    refundTransaction: async () => ({ ok: true, message: 'Refund accepted' }),
  };
  const service = new OrdersService(
    db as any,
    memRedis() as any,
    lenient(),
    { enqueueCreate: () => undefined, enqueueCreateForRole: () => undefined, enqueueCreateForLocation: () => undefined, create: async () => undefined } as any,
    lenient(),
    lenient(),
    lenient(),
    paystack as any,
    new BranchTeamsService(db as any, createFakeCacheService()),
    lenient(),
    lenient(),
    { postSalesInvoice: async () => ({ posted: false }), reverseVoucher: async () => ({ reversed: false }) } as any,
  );
  let productId = '';
  let branchId = '';

  beforeAll(async () => {
    const product = await createTestProduct(db as any);
    productId = product.id;
    const branch = await createTestBranch(db as any);
    branchId = branch.id;
  });
  afterAll(async () => {
    await closeConnections();
  });

  function submit(over: Record<string, unknown> = {}) {
    return createOrderSchema.parse({
      customerName: 'Pay Online Test',
      customerPhone: '08000000009',
      customerPhoneHash: `paytest-${randomUUID()}`,
      deliveryAddress: '1 Test Street',
      items: [{ productId, quantity: 1, unitPrice: '45000' }],
      totalAmount: '45000',
      paymentMethod: 'PAY_ONLINE',
      customerEmail: 'ada@example.com',
      currencyCode: 'NGN',
      ...over,
    });
  }
  async function row(id: string) {
    const [o] = await db
      .select({ pm: schema.orders.paymentMethod, ps: schema.orders.paymentStatus, ref: schema.orders.paymentReference })
      .from(schema.orders)
      .where(eq(schema.orders.id, id));
    return o!;
  }
  async function events(id: string, type: string) {
    return db
      .select({ d: schema.orderTimelineEvents.description, m: schema.orderTimelineEvents.metadata })
      .from(schema.orderTimelineEvents)
      .where(and(eq(schema.orderTimelineEvents.orderId, id), sql`${schema.orderTimelineEvents.eventType}::text = ${type}`));
  }
  const settle = () => new Promise((r) => setTimeout(r, 300)); // timeline writes are fire-and-forget

  it('creates the order first and returns the Paystack link', async () => {
    stub.init = { authorizationUrl: 'https://checkout.paystack.test/x', reference: 'ignored', accessCode: 'a' };
    const res = await service.create(submit(), null, 'edge-form');
    expect(res.id).toBeTruthy();
    expect(res.authorizationUrl).toBe('https://checkout.paystack.test/x');
    expect(await row(res.id!)).toEqual({ pm: 'PAY_ONLINE', ps: 'PENDING', ref: `order-${res.id}` });
    // The customer is charged the order total plus Paystack's fee (₦45,000 -> ₦45,786.81).
    expect(stub.lastAmountKobo).toBe(withPaystackFeeKobo(4_500_000));
    expect(stub.lastAmountKobo).toBe(4_578_681);
  });

  it('a payment of total + fee marks the order paid; the order total is unchanged and the fee is recorded', async () => {
    stub.init = { authorizationUrl: 'https://checkout.paystack.test/f', reference: 'r', accessCode: 'a' };
    const { id } = await service.create(submit(), null, 'edge-form');
    stub.verify = { status: 'success', amount: 4_578_681, currency: 'NGN', reference: `order-${id}` };
    await service.completePaymentByReference(`order-${id}`);
    expect((await row(id!)).ps).toBe('PAID');
    const [o] = await db.select({ t: schema.orders.totalAmount }).from(schema.orders).where(eq(schema.orders.id, id!));
    expect(Number(o!.t)).toBe(45_000);
    await settle();
    const ev = await db
      .select({ m: schema.orderTimelineEvents.metadata })
      .from(schema.orderTimelineEvents)
      .where(and(eq(schema.orderTimelineEvents.orderId, id!), eq(schema.orderTimelineEvents.eventType, 'PAYMENT_RECEIVED')));
    expect(ev).toHaveLength(1);
    expect((ev[0]!.m as Record<string, unknown>).customerFeeKobo).toBe(78_681);
    // Finance's second check accepts total + fee too.
    expect(await service.recheckOnlinePayment(`order-${id}`, '45000')).toBe(true);
  });

  it('Paystack refuses: the order still exists, as Pay on delivery, and says why', async () => {
    stub.init = null;
    const res = await service.create(submit(), null, 'edge-form');
    expect(res.authorizationUrl).toBeUndefined();
    expect(await row(res.id!)).toEqual({ pm: 'PAY_ON_DELIVERY', ps: null, ref: null });
    await settle();
    expect((await events(res.id!, 'PAYMENT_NOT_STARTED')).map((e) => (e.m as any).reason)).toEqual(['PAYSTACK_REFUSED']);
  });

  it('a Kenya order, a bad email or a total that does not add up never reaches Paystack and is never rejected', async () => {
    stub.init = { authorizationUrl: 'https://checkout.paystack.test/x', reference: 'r', accessCode: 'a' };
    const before = stub.initCalls;
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ currencyCode: 'KES' }, 'NOT_NAIRA'],
      [{ customerEmail: 'not-an-email' }, 'NO_VALID_EMAIL'],
      [{ totalAmount: '100' }, 'NO_VALID_AMOUNT'],
    ];
    for (const [over, reason] of cases) {
      const res = await service.create(submit(over), null, 'edge-form');
      expect(res.id).toBeTruthy();
      expect(res.authorizationUrl).toBeUndefined();
      expect((await row(res.id!)).pm).toBe('PAY_ON_DELIVERY');
      await settle();
      expect((await events(res.id!, 'PAYMENT_NOT_STARTED')).map((e) => (e.m as any).reason)).toEqual([reason]);
    }
    expect(stub.initCalls).toBe(before);
  });

  it('redirect and webhook both confirm: marked paid once, one timeline event', async () => {
    stub.init = { authorizationUrl: 'https://checkout.paystack.test/y', reference: 'r', accessCode: 'a' };
    const { id } = await service.create(submit(), null, 'edge-form');
    stub.verify = { status: 'success', amount: 4_500_000, currency: 'NGN', reference: `order-${id}` };
    const [a, b] = await Promise.all([
      service.completePaymentByReference(`order-${id}`),
      service.completePaymentByReference(`order-${id}`),
    ]);
    expect(a).toEqual({ orderId: id, success: true });
    expect(b).toEqual({ orderId: id, success: true });
    expect((await row(id!)).ps).toBe('PAID');
    await settle();
    expect(await events(id!, 'PAYMENT_RECEIVED')).toHaveLength(1);
  });

  it('money that does not match the order is recorded but not marked paid', async () => {
    stub.init = { authorizationUrl: 'https://checkout.paystack.test/z', reference: 'r', accessCode: 'a' };
    const { id } = await service.create(submit(), null, 'edge-form');
    stub.verify = { status: 'success', amount: 100_00, currency: 'NGN', reference: `order-${id}` };
    await Promise.all([
      service.completePaymentByReference(`order-${id}`),
      service.completePaymentByReference(`order-${id}`),
    ]);
    await service.completePaymentByReference(`order-${id}`);
    expect((await row(id!)).ps).toBe('PENDING');
    await settle();
    const ev = await events(id!, 'PAYMENT_RECEIVED');
    expect(ev).toHaveLength(1);
    expect((ev[0]!.m as any).mismatch).toBe(true);
  });

  it('a payment not in naira is not recorded', async () => {
    const { id } = await service.create(submit(), null, 'edge-form');
    stub.verify = { status: 'success', amount: 4_500_000, currency: 'GHS', reference: `order-${id}` };
    expect(await service.completePaymentByReference(`order-${id}`)).toBeNull();
    expect((await row(id!)).ps).toBe('PENDING');
  });

  it('a paid online order is not awaiting cash and cannot go on a cash remittance', async () => {
    const admin = await createTestUser(db as any, { role: 'SUPER_ADMIN' as any });
    const loc = randomUUID();
    const prov = randomUUID();
    await db.execute(sql`INSERT INTO logistics_providers (id, name) VALUES (${prov}, ${'Pay test provider ' + prov.slice(0, 6)})`);
    await db.execute(sql`INSERT INTO logistics_locations (id, provider_id, name, address) VALUES (${loc}, ${prov}, ${'Pay test 3PL ' + loc.slice(0, 6)}, 'x')`);
    const make = async (paid: boolean) => {
      const { id } = await service.create(submit(), null, 'edge-form');
      await db.execute(sql`UPDATE all_orders SET status = 'DELIVERED', delivered_at = now(), servicing_branch_id = ${branchId},
        logistics_location_id = ${loc}, payment_status = ${paid ? 'PAID' : 'PENDING'} WHERE id = ${id}`);
      return id!;
    };
    const paidId = await make(true);
    const cashId = await make(false);

    const logistics = Object.create(LogisticsService.prototype) as LogisticsService;
    (logistics as any).db = db;
    const eligible = await logistics.listDeliveryRemittanceEligibleOrders(
      { orderIds: [paidId, cashId] } as any,
      { id: admin.id, role: 'SUPER_ADMIN', permissions: [] } as any,
    );
    const ids = ((eligible as any).orders ?? eligible).map((o: { id: string }) => o.id);
    expect(ids).toContain(cashId);
    expect(ids).not.toContain(paidId);

    await expect(
      logistics.createDeliveryRemittance(
        { orderIds: [paidId], skipDuplicateWarning: true } as any,
        { id: admin.id, role: 'SUPER_ADMIN', permissions: [], name: 'Admin' } as any,
      ),
    ).rejects.toThrow(/paid online/);
  });

  it('an older edge worker (preparePaystackOrder) now creates the order first', async () => {
    stub.init = { authorizationUrl: 'https://checkout.paystack.test/old', reference: 'r', accessCode: 'a' };
    const withLink = await service.preparePaystackOrder(submit({ source: 'edge-form' }) as any, null);
    expect(withLink.authorizationUrl).toBe('https://checkout.paystack.test/old');
    const orderId = withLink.reference.replace(/^order-/, '');
    expect((await row(orderId)).ps).toBe('PENDING');

    stub.init = null;
    const noLink = await service.preparePaystackOrder(submit() as any, null);
    expect(noLink.authorizationUrl).toMatch(/\/payment\/thank-you\?status=received&order=[A-Z0-9]+-\d+$/);
  });

  it('finance refunds a paid order; anything not paid cannot be refunded', async () => {
    stub.init = { authorizationUrl: 'https://checkout.paystack.test/r', reference: 'r', accessCode: 'a' };
    const { id } = await service.create(submit(), null, 'edge-form');
    const finance = await createTestUser(db as any, { role: 'SUPER_ADMIN' as any });
    const actor = { id: finance.id, role: 'SUPER_ADMIN', permissions: [], name: 'Finance' } as any;
    await expect(service.refundOnlinePayment(id!, actor)).rejects.toThrow(/Only an order paid online/);
    stub.verify = { status: 'success', amount: 4_500_000, currency: 'NGN', reference: `order-${id}` };
    await service.completePaymentByReference(`order-${id}`);
    await service.refundOnlinePayment(id!, actor);
    expect((await row(id!)).ps).toBe('REFUNDED');
    await settle();
    expect(await events(id!, 'PAYMENT_REFUNDED')).toHaveLength(1);
    const closer = await createTestUser(db as any, { role: 'CS_CLOSER' as any });
    await expect(service.refundOnlinePayment(id!, { id: closer.id, role: 'CS_CLOSER', permissions: [] } as any)).rejects.toThrow(/Only Finance/);

    // Once delivered or remitted, the refund button is refused: it goes through a return.
    for (const status of ['DELIVERED', 'REMITTED'] as const) {
      const { id: later } = await service.create(submit(), null, 'edge-form');
      stub.verify = { status: 'success', amount: 4_500_000, currency: 'NGN', reference: `order-${later}` };
      await service.completePaymentByReference(`order-${later}`);
      await db.execute(sql`UPDATE all_orders SET status = ${status} WHERE id = ${later}`);
      await expect(service.refundOnlinePayment(later!, actor)).rejects.toThrow(/already delivered/);
      expect((await row(later!)).ps).toBe('PAID');
    }
  });

  it('Paystack briefly down: completion throws (so the webhook is retried), nothing is marked', async () => {
    stub.init = { authorizationUrl: 'https://checkout.paystack.test/d', reference: 'r', accessCode: 'a' };
    const { id } = await service.create(submit(), null, 'edge-form');
    stub.verify = 'down';
    await expect(service.completePaymentByReference(`order-${id}`)).rejects.toThrow(PaystackUnavailableError);
    expect((await row(id!)).ps).toBe('PENDING');
    stub.verify = { status: 'success', amount: 4_500_000, currency: 'NGN', reference: `order-${id}` };
    await service.completePaymentByReference(`order-${id}`);
    expect((await row(id!)).ps).toBe('PAID');
  });

  it('a refunded order never flips back to paid', async () => {
    stub.init = { authorizationUrl: 'https://checkout.paystack.test/f', reference: 'r', accessCode: 'a' };
    const { id } = await service.create(submit(), null, 'edge-form');
    stub.verify = { status: 'success', amount: 4_500_000, currency: 'NGN', reference: `order-${id}` };
    await service.completePaymentByReference(`order-${id}`);
    const admin = await createTestUser(db as any, { role: 'SUPER_ADMIN' as any });
    await service.refundOnlinePayment(id!, { id: admin.id, role: 'SUPER_ADMIN', permissions: [], name: 'A' } as any);
    await service.completePaymentByReference(`order-${id}`); // webhook retry / old callback link
    expect((await row(id!)).ps).toBe('REFUNDED');
  });

  it('a naira payment is never recorded on a non-naira order, nor on an order that never started Paystack', async () => {
    stub.init = { authorizationUrl: 'https://checkout.paystack.test/k', reference: 'r', accessCode: 'a' };
    const { id } = await service.create(submit(), null, 'edge-form');
    await db.execute(sql`UPDATE all_orders SET currency_code = 'KES' WHERE id = ${id}`);
    stub.verify = { status: 'success', amount: 4_500_000, currency: 'NGN', reference: `order-${id}` };
    expect(await service.completePaymentByReference(`order-${id}`)).toBeNull();
    expect((await row(id!)).ps).toBe('PENDING');

    const pod = await service.create(submit({ paymentMethod: 'PAY_ON_DELIVERY' }), null, 'edge-form');
    stub.verify = { status: 'success', amount: 4_500_000, currency: 'NGN', reference: `order-${pod.id}` };
    expect(await service.completePaymentByReference(`order-${pod.id}`)).toBeNull();
    expect((await row(pod.id!)).ps).toBeNull();
  });

  it('paid online, delivered: waits in Cash Remittances > Paid online, finance confirms, it becomes REMITTED', async () => {
    const admin = await createTestUser(db as any, { role: 'SUPER_ADMIN' as any });
    const actor = { id: admin.id, role: 'SUPER_ADMIN', permissions: [], name: 'Finance' } as any;
    stub.init = { authorizationUrl: 'https://checkout.paystack.test/r', reference: 'r', accessCode: 'a' };
    const glPosted: string[] = [];
    const logistics = new LogisticsService(
      db as any,
      { enqueueCreateForRole: () => undefined, createForRole: async () => undefined, createForLocation: async () => undefined } as any,
      service,
      { postOnlinePaymentSettlement: async (id: string) => { glPosted.push(id); return { posted: true }; } } as any,
      createFakeCacheService(),
    );

    const strip = async () =>
      (await logistics.listDeliveryRemittances({ page: 1, limit: 1, summaryOnly: true } as any, actor, null, [branchId], null)).summary as unknown as Record<string, string>;
    const stripStart = await strip();

    // Customer pays, the order goes through delivery.
    const paid = (await service.create(submit(), null, 'edge-form')).id!;
    stub.verify = { status: 'success', amount: 4_500_000, currency: 'NGN', reference: `order-${paid}` };
    await service.completePaymentByReference(`order-${paid}`);
    // A second paid order whose total was changed after payment (45,000 -> 50,000).
    const edited = (await service.create(submit(), null, 'edge-form')).id!;
    stub.verify = { status: 'success', amount: 4_500_000, currency: 'NGN', reference: `order-${edited}` };
    await service.completePaymentByReference(`order-${edited}`);
    // A third whose payment Paystack cannot confirm right now.
    const down = (await service.create(submit(), null, 'edge-form')).id!;
    stub.verify = { status: 'success', amount: 4_500_000, currency: 'NGN', reference: `order-${down}` };
    await service.completePaymentByReference(`order-${down}`);
    await db.execute(sql`UPDATE all_orders SET status = 'DELIVERED', delivered_at = now(), servicing_branch_id = ${branchId}
      WHERE id IN (${paid}, ${edited}, ${down})`);
    await db.execute(sql`UPDATE all_orders SET total_amount = 50000 WHERE id = ${edited}`);
    expect((await row(paid)).ps).toBe('PAID');

    // The Cash Remittances strip counts them in their own "Paid online" tile,
    // never as Awaiting, so Total Delivered still adds up: +3 delivered, +3 paid online.
    const before = await strip();
    expect(Number(before.deliveredCount) - Number(stripStart.deliveredCount)).toBe(3);
    expect(Number(before.paidOnlineToConfirmCount) - Number(stripStart.paidOnlineToConfirmCount)).toBe(3);
    expect(Number(before.awaitingPeriodCount)).toBe(Number(stripStart.awaitingPeriodCount));

    // Listed for finance, with the reference.
    const list = await logistics.listPaidOnlineToConfirm({ page: 1, limit: 500 }, actor, [branchId], null);
    const listed = list.orders.map((o) => o.id);
    expect(listed).toEqual(expect.arrayContaining([paid, edited, down]));
    expect(list.orders.find((o) => o.id === paid)?.paymentReference).toBe(`order-${paid}`);

    // A user without finance rights cannot confirm.
    await expect(
      logistics.confirmOnlinePayments({ orderIds: [paid] }, { id: admin.id, role: 'CS_CLOSER', permissions: [] } as any, [branchId], null),
    ).rejects.toThrow(/cannot confirm/);

    // Finance confirms: the system re-checks Paystack first.
    stub.verify = { status: 'success', amount: 4_500_000, currency: 'NGN', reference: 'x' };
    const first = await logistics.confirmOnlinePayments({ orderIds: [paid, edited] }, actor, [branchId], null);
    expect(first.confirmed).toBe(1);
    expect(first.notConfirmed.map((n) => n.reason)).toEqual(['Paystack does not show a payment of this exact amount']);
    stub.verify = 'down';
    const second = await logistics.confirmOnlinePayments({ orderIds: [down] }, actor, [branchId], null);
    expect(second.confirmed).toBe(0);
    expect(second.notConfirmed[0]?.reason).toMatch(/could not be reached/);

    const status = async (id: string) =>
      (await db.select({ s: schema.orders.status }).from(schema.orders).where(eq(schema.orders.id, id)))[0]!.s;
    expect(await status(paid)).toBe('REMITTED');
    expect((await row(paid)).ps).toBe('PAID');
    expect(await status(edited)).toBe('DELIVERED');
    expect(await status(down)).toBe('DELIVERED');
    expect(glPosted).toEqual([paid]);
    const remitted = await events(paid, 'ORDER_REMITTED');
    expect(remitted).toHaveLength(1);
    expect(remitted[0]!.d).toMatch(/Online payment confirmed by finance/);

    // Confirming again changes nothing; it is no longer listed.
    stub.verify = { status: 'success', amount: 4_500_000, currency: 'NGN', reference: 'x' };
    expect((await logistics.confirmOnlinePayments({ orderIds: [paid] }, actor, [branchId], null)).confirmed).toBe(0);
    const after = await logistics.listPaidOnlineToConfirm({ page: 1, limit: 500 }, actor, [branchId], null);
    expect(after.orders.map((o) => o.id)).not.toContain(paid);
    // Moved from the Paid online tile to Remitted.
    const afterStrip = await strip();
    expect(Number(afterStrip.paidOnlineToConfirmCount)).toBe(Number(before.paidOnlineToConfirmCount) - 1);
    expect(Number(afterStrip.remittedOnlyCount)).toBe(Number(before.remittedOnlyCount) + 1);
  });
});
