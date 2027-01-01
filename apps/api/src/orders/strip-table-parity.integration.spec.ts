/**
 * Stat strip vs table parity (CLAUDE.md "Data Consistency Rules").
 *
 * Every order page shows a stat strip (counts per status) above a table
 * ("Showing x of N"). The two must count the same orders. This spec seeds one
 * small company with every order type, calls the REAL tRPC procedures each page
 * uses (same inputs the web loader sends), and compares:
 *   strip total (sum of the status map, minus DELETED like the UI) == list total.
 *
 * Cross-table pages (Team Analysis) are checked against an independent count
 * where every sale appears exactly once: a delivered cart / follow-up order
 * lives in its own table AND as a copy in `orders`, and must not be counted twice.
 *
 * Known mismatches that exist today are listed in KNOWN_GAPS and run with
 * `it.fails`: they document the gap, and start failing (asking to be moved to a
 * normal `it`) the day someone fixes them.
 *
 * Data is created in one transaction and rolled back.
 */
import { randomUUID } from 'crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db as schema } from '@yannis/shared';
import type { TrpcContext } from '../trpc/context';
import { getDb, getPgClient, closeConnections, setSessionActor } from '../test/setup-integration';
import { createTestBranch, createTestProduct, createTestUser } from '../test/factories/order.factory';
import { createFakeCacheService } from '../test/fake-cache';
import { BranchTeamsService } from '../branches/branch-teams.service';
import { OrdersService } from './orders.service';
import { FollowUpConfigService } from './follow-up-config.service';
import { CartOrdersService } from '../cart-orders/cart-orders.service';
import { LogisticsService } from '../logistics/logistics.service';
import { UsersService } from '../users/users.service';
import { ordersRouter, setOrdersService, setFollowUpConfigService } from '../trpc/routers/orders.router';
import { setCartService } from '../trpc/routers/cart.router';
import { setBranchTeamsService, setBranchesDb } from '../trpc/routers/branches.router';
import { setUsersService } from '../trpc/routers/users.router';
import { cartOrdersRouter, setCartOrdersService } from '../trpc/routers/cart-orders.router';
import { logisticsRouter, setLogisticsService } from '../trpc/routers/logistics.router';
import { marketingRouter, setMarketingService } from '../trpc/routers/marketing.router';
import { setProductsService } from '../trpc/routers/products.router';
import { dashboardRouter, setDashboardServices } from '../trpc/routers/dashboard.router';

const SKIP_IF_NO_DB = !process.env['TEST_DATABASE_URL'] && !process.env['DATABASE_URL'];

type StatusMap = Record<string, number>;

/** What the UI shows as the strip total: every status except DELETED/CANCELLED and category keys. */
function stripTotal(map: StatusMap | null | undefined): number {
  if (!map) return 0;
  return Object.entries(map)
    .filter(([k]) => k !== 'DELETED' && k !== 'CANCELLED' && k !== 'CART' && !k.startsWith('__'))
    .reduce((s, [, v]) => s + Number(v ?? 0), 0);
}

/** Today in Lagos, YYYY-MM-DD (the app's date filters are Lagos days). */
const TODAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
const HEAT_MONTH = TODAY.slice(0, 7);

describe.skipIf(SKIP_IF_NO_DB)('stat strip vs table parity', () => {
  const pg = getPgClient();
  const db = getDb();

  // ids filled in beforeAll
  let branchA = '';
  let branchB = '';
  let groupId = '';
  let headOfCs = { id: '' };
  let closer1 = { id: '' };
  let closer2 = { id: '' };
  let mediaBuyer = { id: '' };
  let productId = '';
  let otherProductId = '';
  let campaignId = '';
  let locationId = '';
  /** Independent ground truth: one entry per real sale, any table. */
  const sales: Array<{ table: 'orders' | 'cart_orders' | 'follow_up_orders'; status: string; kind: string }> = [];

  function ctxFor(user: { id: string; role: string; permissions?: string[] }, opts: { branchId?: string | null } = {}): TrpcContext {
    const branchId = opts.branchId === undefined ? branchA : opts.branchId;
    return {
      user: {
        email: `${user.id}@yannis.test`,
        name: 'Parity Test',
        logisticsLocationId: null,
        permissions: user.permissions ?? [],
        currentBranchId: branchId,
        branchIds: [branchA, branchB],
        mirroredBy: null,
        mirrorSessionId: null,
        ...user,
      },
      req: {} as TrpcContext['req'],
      res: {} as TrpcContext['res'],
      sessionToken: null,
      currentBranchId: branchId,
      effectiveBranchIds: branchId ? null : [branchA, branchB],
      activeGroupId: groupId,
      effectiveCurrencyCodes: null,
      permittedCurrencyCodes: null,
      currentCurrencyCode: null,
    } as unknown as TrpcContext;
  }

  const CS_PERMS = ['orders.read', 'orders.followUp', 'cs.teamOverview', 'logistics.read', 'cs.scope.global'];

  beforeAll(async () => {
    await pg`BEGIN`;

    // ── services the routers call ────────────────────────────────────────
    const cache = createFakeCacheService();
    const branchTeams = new BranchTeamsService(db as never, cache);
    const noop = new Proxy({}, { get: () => () => undefined });
    const gl = { postSalesInvoice: async () => ({ posted: false }), reverseVoucher: async () => ({ reversed: false }) };
    const orders = new OrdersService(
      db as never, {} as never, noop as never, noop as never, {} as never, {} as never, {} as never, {} as never,
      branchTeams, {} as never, { resolveRoutingForDispatch: async () => null } as never, gl as never,
    );
    // CartOrdersService starts backfills in its constructor: build it without running it.
    const cartOrders = Object.create(CartOrdersService.prototype) as CartOrdersService;
    Object.assign(cartOrders, { db, pg, logger: { log() {}, warn() {}, error() {}, debug() {} } });
    const followUps = new FollowUpConfigService(db as never, cache, noop as never, {} as never, gl as never, {} as never);
    const logistics = new LogisticsService(db as never, noop as never, orders, gl as never, cache);
    const users = new UsersService(db as never, {} as never, noop as never, {} as never, noop as never, {} as never, branchTeams, cache);
    setOrdersService(orders);
    setFollowUpConfigService(followUps);
    setCartOrdersService(cartOrders);
    // Services whose results never feed a strip or a table total: empty stubs.
    const emptyStub = () =>
      new Proxy({}, { get: () => async () => ({ items: [], data: [], products: [], campaigns: [], users: [], total: 0 }) });
    setCartService(
      Object.assign(emptyStub(), { countAbandoned: async () => 0, countAllCarts: async () => 0 }) as never,
    );
    setMarketingService(emptyStub() as never);
    setDashboardServices({
      orders,
      finance: emptyStub() as never,
      marketing: emptyStub() as never,
      hr: emptyStub() as never,
      inventory: emptyStub() as never,
    });
    setProductsService(emptyStub() as never);
    setBranchTeamsService(branchTeams);
    setBranchesDb(db as never);
    setUsersService(users);
    setLogisticsService(logistics);

    // ── one company, two branches, a few people ──────────────────────────
    const a = await createTestBranch(db as never);
    branchA = a.id;
    groupId = a.groupId;
    branchB = (await createTestBranch(db as never, { groupId })).id;
    const admin = await createTestUser(db as never, { role: 'SUPER_ADMIN' });
    await setSessionActor(pg, admin.id);
    headOfCs = await createTestUser(db as never, { role: 'HEAD_OF_CS' });
    closer1 = await createTestUser(db as never, { role: 'CS_CLOSER' });
    closer2 = await createTestUser(db as never, { role: 'CS_CLOSER' });
    mediaBuyer = await createTestUser(db as never, { role: 'MEDIA_BUYER' });
    for (const u of [headOfCs, closer1, closer2, mediaBuyer]) {
      await db.insert(schema.userBranches).values({ userId: u.id, branchId: branchA }).onConflictDoNothing();
    }
    productId = (await createTestProduct(db as never)).id;
    otherProductId = (await createTestProduct(db as never)).id;
    const [provider] = await db
      .insert(schema.logisticsProviders)
      .values({ name: `Parity 3PL ${randomUUID().slice(0, 6)}` } as never)
      .returning({ id: schema.logisticsProviders.id });
    const [loc] = await db
      .insert(schema.logisticsLocations)
      .values({ providerId: provider!.id, name: 'Parity hub', address: 'Lagos', branchId: branchA } as never)
      .returning({ id: schema.logisticsLocations.id });
    locationId = loc!.id;
    const [campaign] = await db
      .insert(schema.campaigns)
      .values({ name: 'Parity campaign', mediaBuyerId: mediaBuyer.id, branchId: branchA } as never)
      .returning({ id: schema.campaigns.id });
    campaignId = campaign!.id;

    const now = new Date();
    let n = 0;
    const phone = () => `0803${String(1_000_000 + ++n).slice(-7)}`;

    async function order(o: {
      status: string;
      source?: string | null;
      kind: string;
      assigned?: string | null;
      branch?: string;
      servicing?: string;
      isFollowUp?: boolean;
      cartId?: string | null;
      deleted?: boolean;
      countsAsSale?: boolean;
      location?: boolean;
      product?: string;
      campaign?: string | null;
      captureSource?: string | null;
    }) {
      const p = phone();
      const [row] = await db
        .insert(schema.orders)
        .values({
          customerName: `Parity ${o.kind}`,
          customerPhone: p,
          customerPhoneHash: `parity-${p}`,
          status: o.status as never,
          orderSource: o.source ?? null,
          assignedCsId: o.assigned ?? null,
          mediaBuyerId: mediaBuyer.id,
          branchId: o.branch ?? branchA,
          servicingBranchId: o.servicing ?? o.branch ?? branchA,
          isFollowUp: o.isFollowUp ?? false,
          cartId: o.cartId ?? null,
          totalAmount: '10000',
          currencyCode: 'NGN',
          logisticsLocationId: o.location ? locationId : null,
          deletedAt: o.deleted ? now : null,
          deliveredAt: o.status === 'DELIVERED' || o.status === 'REMITTED' ? now : null,
          campaignId: o.campaign ?? null,
          captureSource: o.captureSource ?? null,
          createdAt: now,
        } as never)
        .returning({ id: schema.orders.id });
      await db.insert(schema.orderItems).values({ id: randomUUID(), orderId: row!.id, productId: o.product ?? productId, quantity: 1, unitPrice: '10000' });
      if (o.countsAsSale !== false && !o.deleted) sales.push({ table: 'orders', status: o.status, kind: o.kind });
      return row!.id;
    }

    async function cartAbandonment() {
      const p = phone();
      const [row] = await db
        .insert(schema.cartAbandonments)
        .values({ campaignId: campaign!.id, customerName: 'Parity cart', customerPhoneHash: `parity-${p}`, customerPhone: p } as never)
        .returning({ id: schema.cartAbandonments.id });
      return row!.id;
    }

    async function cartOrder(status: string, opts: { deleted?: boolean; assigned?: string | null } = {}) {
      const cartId = await cartAbandonment();
      const p = phone();
      const [row] = await db
        .insert(schema.cartOrders)
        .values({
          id: randomUUID(),
          sourceCartId: cartId,
          customerName: 'Parity cart order',
          customerPhone: p,
          customerPhoneHash: `parity-${p}`,
          status,
          branchId: branchA,
          servicingBranchId: branchA,
          mediaBuyerId: mediaBuyer.id,
          assignedCsId: opts.assigned ?? null,
          totalAmount: '10000',
          currencyCode: 'NGN',
          deletedAt: opts.deleted ? now : null,
          deliveredAt: status === 'DELIVERED' || status === 'REMITTED' ? now : null,
          createdAt: now,
        } as never)
        .returning({ id: schema.cartOrders.id });
      // Like real cart orders: one line, same product as its graduated copy.
      await db.insert(schema.cartOrderItems).values({ id: randomUUID(), cartOrderId: row!.id, productId, quantity: 1, unitPrice: '10000' } as never);
      if (!opts.deleted) sales.push({ table: 'cart_orders', status, kind: 'cart' });
      return { cartOrderId: row!.id, cartId };
    }

    async function followUpOrder(status: string, opts: { assigned?: string | null } = {}) {
      const p = phone();
      const [row] = await db
        .insert(schema.followUpOrders)
        .values({
          id: randomUUID(),
          customerName: 'Parity follow-up',
          customerPhone: p,
          customerPhoneHash: `parity-${p}`,
          status,
          branchId: branchA,
          servicingBranchId: branchA,
          assignedCsId: opts.assigned ?? null,
          totalAmount: '10000',
          currencyCode: 'NGN',
          deliveredAt: status === 'DELIVERED' || status === 'REMITTED' ? now : null,
          createdAt: now,
        } as never)
        .returning({ id: schema.followUpOrders.id });
      sales.push({ table: 'follow_up_orders', status, kind: 'follow_up' });
      return row!.id;
    }

    // ── funnel (edge-form and legacy NULL source) ────────────────────────
    await order({ status: 'UNPROCESSED', source: 'edge-form', kind: 'funnel' });
    await order({ status: 'UNPROCESSED', source: null, kind: 'funnel' });
    await order({ status: 'CS_ASSIGNED', source: 'edge-form', kind: 'funnel', assigned: closer1.id });
    await order({ status: 'CS_ENGAGED', source: 'edge-form', kind: 'funnel', assigned: closer1.id });
    await order({ status: 'CONFIRMED', source: 'edge-form', kind: 'funnel', assigned: closer2.id, location: true });
    await order({ status: 'DISPATCHED', source: 'edge-form', kind: 'funnel', assigned: closer2.id, location: true });
    await order({ status: 'DELIVERED', source: 'edge-form', kind: 'funnel', assigned: closer1.id, location: true });
    await order({ status: 'REMITTED', source: null, kind: 'funnel', assigned: closer1.id, location: true });
    // marketing branch B, serviced by A
    await order({ status: 'CS_ASSIGNED', source: 'edge-form', kind: 'funnel', assigned: closer2.id, branch: branchB, servicing: branchA });
    // soft-deleted: shown under DELETED only
    await order({ status: 'DELETED', source: 'edge-form', kind: 'funnel', deleted: true });
    // imports and offline
    await order({ status: 'CS_ASSIGNED', source: 'import', kind: 'import', assigned: closer1.id });
    await order({ status: 'DELIVERED', source: 'import', kind: 'import', assigned: closer1.id, location: true });
    await order({ status: 'CONFIRMED', source: 'offline', kind: 'offline', assigned: closer2.id, location: true });
    await order({ status: 'DELIVERED', source: 'offline', kind: 'offline', assigned: closer2.id, location: true });
    // manual delivered follow-up copies (their own page, a real sale in `orders`)
    await order({ status: 'CS_ASSIGNED', source: 'delivered_follow_up', kind: 'dfu', assigned: closer1.id });
    await order({ status: 'DELIVERED', source: 'delivered_follow_up', kind: 'dfu', assigned: closer1.id, location: true });

    // Marketing Orders filters: a second product's form order on the parity
    // campaign, and an order from an MB's external form (External Order API).
    await order({ status: 'CONFIRMED', source: 'edge-form', kind: 'funnel', assigned: closer1.id, product: otherProductId, campaign: campaignId });
    await order({ status: 'CS_ASSIGNED', source: 'edge-form', kind: 'funnel', assigned: closer2.id, captureSource: 'EXTERNAL_FORM' });

    // ── cart pipeline: cart_orders + graduated copies in orders ──────────
    await cartOrder('UNPROCESSED');
    await cartOrder('CS_ENGAGED', { assigned: closer2.id });
    const gradCart = await cartOrder('DELIVERED', { assigned: closer2.id });
    await order({ status: 'DELIVERED', source: 'online', kind: 'cart_copy', cartId: gradCart.cartId, assigned: closer2.id, location: true, countsAsSale: false });
    const legacyCart = await cartOrder('REMITTED', { assigned: closer2.id });
    // legacy un-stamped graduation: no source, linked cart, delivered
    await order({ status: 'REMITTED', source: null, kind: 'cart_copy_legacy', cartId: legacyCart.cartId, assigned: closer2.id, location: true, countsAsSale: false });
    await cartOrder('UNPROCESSED', { deleted: true });

    // ── follow-up pipeline: follow_up_orders + graduated copies ──────────
    await followUpOrder('UNPROCESSED');
    await followUpOrder('CS_ENGAGED', { assigned: closer1.id });
    await followUpOrder('DELIVERED', { assigned: closer1.id });
    await order({ status: 'DELIVERED', source: 'graduated_follow_up', kind: 'follow_up_copy', isFollowUp: true, assigned: closer1.id, location: true, countsAsSale: false });
  });

  afterAll(async () => {
    await pg`ROLLBACK`;
    await closeConnections();
  });

  const hocs = () => ordersRouter.createCaller(ctxFor({ ...headOfCs, role: 'HEAD_OF_CS', permissions: CS_PERMS }));
  const closer = () => ordersRouter.createCaller(ctxFor({ ...closer1, role: 'CS_CLOSER', permissions: CS_PERMS }));
  const dates = () => ({ startDate: TODAY, endDate: TODAY });

  /** Funnel / DFU pages: csOrdersPageBundle strip vs orders.list. */
  async function funnelPage(
    caller: ReturnType<typeof hocs>,
    orderSource: 'edge-form-and-import' | 'delivered_follow_up',
    assignedCsId?: string,
  ) {
    const bundle = (await caller.csOrdersPageBundle({
      countsStartDate: TODAY,
      countsEndDate: TODAY,
      heatYearMonth: HEAT_MONTH,
      orderSource,
      ...(assignedCsId ? { countsAssignedCsId: assignedCsId, isCSCloser: true } : {}),
    })) as { statusCounts: StatusMap };
    const list = (await caller.list({ page: 1, limit: 50, orderSource, ...dates(), ...(assignedCsId ? { assignedCsId } : {}) } as never)) as {
      pagination: { total: number };
      orders?: Array<{ customerName: string; status: string; orderSource: string | null }>;
      data?: Array<{ customerName: string; status: string; orderSource: string | null }>;
    };
    if (process.env['PARITY_DEBUG']) {
      const rows = list.orders ?? list.data ?? [];
      console.log(orderSource, assignedCsId ?? '', JSON.stringify(bundle.statusCounts), rows.map((r) => `${r.customerName}|${r.status}|${r.orderSource}`).sort());
    }
    return { strip: stripTotal(bundle.statusCounts), table: list.pagination.total, counts: bundle.statusCounts };
  }

  it('HoCS Funnel Orders: strip total equals table total', async () => {
    const { strip, table, counts } = await funnelPage(hocs(), 'edge-form-and-import');
    expect(table, JSON.stringify(counts)).toBeGreaterThan(0);
    expect(strip).toBe(table);
  });

  it('CS closer, own orders: strip total equals table total', async () => {
    const { strip, table } = await funnelPage(closer(), 'edge-form-and-import', closer1.id);
    expect(table).toBeGreaterThan(0);
    expect(strip).toBe(table);
  });

  it('Delivered Follow-Up: strip total equals table total', async () => {
    const { strip, table } = await funnelPage(hocs(), 'delivered_follow_up');
    expect(table).toBe(2);
    expect(strip).toBe(table);
  });

  it('Cart Orders: strip total equals table total', async () => {
    const caller = cartOrdersRouter.createCaller(ctxFor({ ...headOfCs, role: 'HEAD_OF_CS', permissions: CS_PERMS }));
    const counts = (await caller.getStatusCounts({ ...dates() })) as StatusMap;
    const list = (await caller.list({ page: 1, limit: 50, ...dates() } as never)) as { total: number };
    expect(list.total).toBe(4);
    expect(stripTotal(counts)).toBe(list.total);
  });

  it('Follow-Up Orders: strip total equals table total', async () => {
    const caller = hocs();
    const counts = (await caller.followUpOrdersStatusCounts({ ...dates() })) as StatusMap;
    const list = (await caller.followUpOrdersList({ page: 1, limit: 50, ...dates() } as never)) as { pagination: { total: number } };
    expect(list.pagination.total).toBe(3);
    expect(stripTotal(counts)).toBe(list.pagination.total);
  });

  it('Logistics Orders: strip total equals table total', async () => {
    const caller = logisticsRouter.createCaller(ctxFor({ ...headOfCs, role: 'HEAD_OF_LOGISTICS', permissions: CS_PERMS }));
    const res = (await caller.logisticsOrdersPageBundle({ page: 1, limit: 100, ...dates() } as never)) as {
      statusCounts: StatusMap;
      pagination: { total: number };
    };
    expect(res.pagination.total).toBeGreaterThan(0);
    expect(stripTotal(res.statusCounts)).toBe(res.pagination.total);
  });

  /**
   * Marketing Orders (/admin/marketing/orders). "All Statuses (N)" in the UI is
   * strip total + cart_orders DELIVERED/REMITTED (MarketingOrdersPage grandTotal);
   * the table is orders.list with branchScope marketing, which keeps cart-graduated
   * copies. Every delivered cart order has its copy, so the two must agree.
   */
  async function marketingPage(
    user: { id: string; role: string; permissions?: string[] },
    opts: {
      mediaBuyerId?: string;
      branchId?: string | null;
      /** Table filters the strip must follow. */
      filters?: { productId?: string; campaignId?: string; formType?: 'crm' | 'external' };
    } = {},
  ) {
    const ctx = ctxFor(user, { branchId: opts.branchId });
    const bundle = (await marketingRouter.createCaller(ctx).ordersPageBundle({
      ...dates(),
      ...(opts.mediaBuyerId ? { mediaBuyerId: opts.mediaBuyerId } : {}),
      ...opts.filters,
    })) as { statusCounts: StatusMap; cartStatusCounts: StatusMap; abandonedCartCount: number | null };
    const listInput = {
      page: 1,
      limit: 50,
      branchScope: 'marketing',
      orderSource: 'edge-form-and-import',
      ...dates(),
      ...(opts.mediaBuyerId ? { mediaBuyerId: opts.mediaBuyerId } : {}),
      ...opts.filters,
    };
    const list = (await ordersRouter.createCaller(ctx).list(listInput as never)) as { pagination: { total: number } };
    const cart = bundle.cartStatusCounts ?? {};
    const grandTotal = stripTotal(bundle.statusCounts) + (cart['DELIVERED'] ?? 0) + (cart['REMITTED'] ?? 0);
    if (process.env['PARITY_DEBUG']) console.log('marketing', user.role, JSON.stringify({ sc: bundle.statusCounts, cart, table: list.pagination.total }));
    return { grandTotal, table: list.pagination.total, abandonedCartCount: bundle.abandonedCartCount };
  }

  const MB_PERMS = ['marketing.orders', 'orders.read'];

  it('Marketing Orders, media buyer: All Statuses (N) equals table total', async () => {
    const { grandTotal, table } = await marketingPage({ ...mediaBuyer, role: 'MEDIA_BUYER', permissions: MB_PERMS }, { mediaBuyerId: mediaBuyer.id });
    expect(table).toBeGreaterThan(0);
    expect(grandTotal).toBe(table);
  });

  it('Marketing Orders, Head of Marketing (all buyers): All Statuses (N) equals table total', async () => {
    const { grandTotal, table } = await marketingPage({ id: headOfCs.id, role: 'HEAD_OF_MARKETING', permissions: MB_PERMS });
    expect(table).toBeGreaterThan(0);
    expect(grandTotal).toBe(table);
  });

  describe('Marketing Orders: the strip follows the Product, Form and Form type filters', () => {
    const hom = () => ({ id: headOfCs.id, role: 'HEAD_OF_MARKETING', permissions: MB_PERMS });
    const cases: Array<[string, () => { productId?: string; campaignId?: string; formType?: 'crm' | 'external' }, number]> = [
      // [label, filters, expected table total]
      ['Product (main product, incl. cart orders)', () => ({ productId }), -1],
      ['Product (second product)', () => ({ productId: otherProductId }), 1],
      ['Form', () => ({ campaignId }), 1],
      ['Form type: External form', () => ({ formType: 'external' }), 1],
      ['Form type: CRM form', () => ({ formType: 'crm' }), -1],
    ];
    for (const [label, filters, expected] of cases) {
      it(`${label}: All Statuses (N) equals table total`, async () => {
        const { grandTotal, table } = await marketingPage(hom(), { filters: filters() });
        if (expected >= 0) expect(table).toBe(expected);
        else expect(table).toBeGreaterThan(1);
        expect(grandTotal).toBe(table);
      });
    }

    it('External form: the Cart Abandonment tile still shows (external Sheet cart rows count)', async () => {
      const { abandonedCartCount } = await marketingPage(hom(), { filters: { formType: 'external' } });
      expect(abandonedCartCount).not.toBeNull();
    });
  });

  it('Marketing Orders, Head of Marketing filtered to one buyer with a branch selected: strip stays on that branch', async () => {
    const { grandTotal, table } = await marketingPage(
      { id: headOfCs.id, role: 'HEAD_OF_MARKETING', permissions: MB_PERMS },
      { mediaBuyerId: mediaBuyer.id, branchId: branchA },
    );
    expect(table).toBeGreaterThan(0);
    expect(grandTotal).toBe(table);
  });

  it('CEO dashboard: TOTAL ORDERS delivered + remitted counts every delivered sale once, and matches its per-source breakdown', async () => {
    const caller = dashboardRouter.createCaller(ctxFor({ id: headOfCs.id, role: 'SUPER_ADMIN', permissions: ['ceo.overview'] }));
    const res = (await caller.ceoOverview({ ...dates() })) as {
      totalOrdersCounts: StatusMap;
      deliveredBySource: { delivered: StatusMap; remitted: StatusMap };
    };
    const tc = res.totalOrdersCounts;
    const deliveredTile = (tc['DELIVERED'] ?? 0) + (tc['REMITTED'] ?? 0);
    const sum = (m: StatusMap) => Object.values(m ?? {}).reduce((a, b) => a + Number(b ?? 0), 0);
    const breakdown = sum(res.deliveredBySource.delivered) + sum(res.deliveredBySource.remitted);
    const deliveredSales = sales.filter((x) => x.status === 'DELIVERED' || x.status === 'REMITTED').length;
    expect(deliveredTile, JSON.stringify(res.deliveredBySource)).toBe(deliveredSales);
    expect(breakdown).toBe(deliveredTile);
  });

  it('CEO and Admin dashboards: every order count follows the top-bar country', async () => {
    // Delivered orders become Kenyan; everything else stays Nigerian.
    await pg`UPDATE all_orders SET currency_code = 'KES' WHERE servicing_branch_id = ${branchA} AND status = 'DELIVERED'`;
    const callerFor = (codes: string[]) =>
      dashboardRouter.createCaller({
        ...ctxFor({ id: headOfCs.id, role: 'SUPER_ADMIN', permissions: ['ceo.overview'] }),
        effectiveCurrencyCodes: codes,
      } as TrpcContext);
    const load = async (codes: string[]) => {
      const ceo = (await callerFor(codes).ceoOverview({ ...dates() })) as unknown as {
        orderPipeline: { statusCounts: StatusMap; csStatusCounts: StatusMap; offlineStatusCounts: StatusMap };
        totalOrdersCounts: StatusMap; cartOrdersCounts: StatusMap; followUpCounts: StatusMap; deliveredFollowUpCounts: StatusMap;
        deliveredBySource: { delivered: StatusMap };
      };
      const quick = (await callerFor(codes).quickOverview({ ...dates() })) as unknown as {
        statusCounts: StatusMap; cartOrdersCounts: StatusMap; followUpCounts: StatusMap;
      };
      return {
        ceo,
        strips: [
          ceo.orderPipeline.statusCounts, ceo.orderPipeline.csStatusCounts, ceo.orderPipeline.offlineStatusCounts,
          ceo.totalOrdersCounts, ceo.cartOrdersCounts, ceo.followUpCounts, ceo.deliveredFollowUpCounts,
          quick.statusCounts, quick.cartOrdersCounts, quick.followUpCounts,
        ],
      };
    };
    const kenya = await load(['KES']);
    for (const [i, strip] of kenya.strips.entries()) {
      expect(strip['DELIVERED'], `strip ${i}`).toBeGreaterThan(0);
      expect(stripTotal(strip), `strip ${i}`).toBe(strip['DELIVERED']);
    }
    expect(kenya.ceo.totalOrdersCounts['DELIVERED']).toBe(sales.filter((x) => x.status === 'DELIVERED').length);
    const nigeria = await load(['NGN']);
    for (const [i, strip] of nigeria.strips.entries()) expect(strip['DELIVERED'] ?? 0, `strip ${i}`).toBe(0);
    expect(nigeria.ceo.deliveredBySource.delivered).toEqual({});
  });

  it('Team Analysis: TOTAL ORDERS counts every sale exactly once', async () => {
    const res = (await hocs().csTeamPageBundle({ period: 'this_month', ...dates() })) as {
      categoryCounts: { funnel: number; offline: number; deliveredFollowUp: number };
      followUpCounts: StatusMap;
      cartCounts: StatusMap;
    };
    // Same sum as CSTeamPage.tsx grandTotal.
    const fuTableTotal = stripTotal(res.followUpCounts);
    const cartTableTotal = stripTotal(res.cartCounts);
    const grandTotal =
      res.categoryCounts.funnel + res.categoryCounts.offline + res.categoryCounts.deliveredFollowUp + fuTableTotal + cartTableTotal;
    expect(grandTotal, JSON.stringify({ ...res.categoryCounts, fuTableTotal, cartTableTotal })).toBe(sales.length);
  });

  it('Team Analysis: Delivered and Confirmed count every sale exactly once', async () => {
    const res = (await hocs().csTeamPageBundle({ period: 'this_month', ...dates() })) as {
      crossTableDeliveredTotal: number;
      crossTableConfirmedTotal: number;
    };
    const salesIn = (...statuses: string[]) => sales.filter((x) => statuses.includes(x.status)).length;
    expect(res.crossTableDeliveredTotal).toBe(salesIn('DELIVERED', 'REMITTED'));
    expect(res.crossTableConfirmedTotal).toBe(salesIn('CONFIRMED', 'AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT'));
  });
});
