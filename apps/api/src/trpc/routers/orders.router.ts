import {
  collectedCustomerEmail,
  createOrderSchema,
  createOfflineOrderSchema,
  createDeliveredFollowUpOrderSchema,
  importOrderSchema,
  importContractorDeliverySchema,
  orderItemSchema,
  EDGE_FORM_ACTOR_ID,
  transitionOrderSchema,
  updateOrderSchema,
  requestOrderLinePriceChangeSchema,
  requestOrderDeletionSchema,
  requestDeliveredOrderDeletionSchema,
  requestOrderRetrackSchema,
  resolveRetrackSchema,
  retrackOrderSchema,
  assignOrderSchema,
  bulkReassignSchema,
  listOrdersSchema,
  orderDateFieldSchema,
  scheduleCalendarHeatSchema,
  createCsRoutingRuleSchema,
  updateCsRoutingRuleSchema,
  deleteCsRoutingRuleSchema,
  listCsRoutingRulesSchema,
  getCsRoutingBranchSettingsSchema,
  setCsRoutingRelationshipModeSchema,
  type ListOrdersInput,
  type ScheduleCalendarHeatInput,
  type OrderStatus,
  createFollowUpRuleSchema,
  updateFollowUpRuleSchema,
  deleteFollowUpRuleSchema,
  listFollowUpRulesSchema,
  listFollowUpSyncLogsSchema,
  listFollowUpOrdersSchema,
  followUpOrderDetailSchema,
  assignFollowUpOrderSchema,
  bulkAssignFollowUpOrdersSchema,
  transitionFollowUpOrderSchema,
  dateOrDateTimeOptional,
} from '@yannis/shared';
import { selectedCountryCode } from '../context';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { canonicalPermissionCode, staffStatusFilterSchema, LIST_PAGE_LIMIT_MAX } from '@yannis/shared';
import { router, authedProcedure, permissionProcedure, publicProcedure } from '../trpc';
import { getBranchTeamsService } from './branches.router';
import { getUsersService } from './users.router';
import { getProductsService } from './products.router';
import { getLogisticsService } from './logistics.router';
import { getCartService } from './cart.router';
import { getCartOrdersService } from './cart-orders.router';
import { assertOrderIdInAnyTableScope } from './order-scope';
import { getInventoryService } from './inventory.router';
import { getFinanceService } from './finance.router';
import {
  OrdersService,
  type OrdersAggregateSupervisorScope,
} from '../../orders/orders.service';
import { CsOrderRoutingService } from '../../orders/cs-order-routing.service';
import { TestOrderPurgeService } from '../../orders/test-order-purge.service';
import { FollowUpConfigService } from '../../orders/follow-up-config.service';
import type { VoipService } from '../../voip/voip.service';
import { canViewCustomerJourney, isAdminLevel } from '../../common/authz';
import type { SessionUser } from '../../common/decorators/current-user.decorator';
import { CacheService } from '../../common/cache/cache.service';

// We need to pass the service instance through context or create it inline.
// Since tRPC routers in this architecture are static, we use a factory pattern.
let ordersServiceInstance: OrdersService | null = null;
let voipServiceInstance: VoipService | null = null;
let ordersCacheService: CacheService | null = null;
let csOrderRoutingInstance: CsOrderRoutingService | null = null;
let testOrderPurgeInstance: TestOrderPurgeService | null = null;
let followUpConfigInstance: FollowUpConfigService | null = null;

export function setOrdersService(service: OrdersService) {
  ordersServiceInstance = service;
}

export function setCsOrderRoutingService(service: CsOrderRoutingService) {
  csOrderRoutingInstance = service;
}

export function setVoipService(service: VoipService) {
  voipServiceInstance = service;
}

export function setOrdersCacheService(service: CacheService) {
  ordersCacheService = service;
}

export function setTestOrderPurgeService(service: TestOrderPurgeService) {
  testOrderPurgeInstance = service;
}

export function setFollowUpConfigService(service: FollowUpConfigService) {
  followUpConfigInstance = service;
}

export function getFollowUpConfigService(): FollowUpConfigService {
  if (!followUpConfigInstance) {
    throw new Error('FollowUpConfigService not initialized. Call setFollowUpConfigService() first.');
  }
  return followUpConfigInstance;
}

const ORDERS_AGG_TTL_SECONDS = 15;

async function invalidateOrdersAggregatesCache(): Promise<void> {
  if (!ordersCacheService) return;
  await ordersCacheService.delPattern('cache:orders:aggregates:*').catch(() => {});
}

/**
 * Drop the cached `orders.getById` payload for a single order. Must be called
 * by every mutation that changes order state, items, assignments, callbacks,
 * remittances, or any field surfaced in the order-detail UI.
 *
 * The cache key is built by `OrdersService.buildOrderDetailCacheKey` so the
 * service and router stay aligned without exporting the prefix.
 */
async function invalidateOrderDetailCache(orderId: string | null | undefined): Promise<void> {
  if (!ordersCacheService || !orderId) return;
  await ordersCacheService
    .del(OrdersService.buildOrderDetailCacheKey(orderId))
    .catch(() => {});
}

/**
 * Drop the cached `orders.getById` payloads for many orders at once — used by
 * bulk mutations (`bulkTransition`, `bulkReassign`, `bulkAssignToCS`,
 * `redistributeOrdersFromAgent`, `distributeUnassignedOrders`,
 * `redistributeCSOrders`).
 */
async function invalidateOrderDetailCacheMany(orderIds: ReadonlyArray<string>): Promise<void> {
  if (!ordersCacheService || orderIds.length === 0) return;
  await Promise.all(orderIds.map((id) => invalidateOrderDetailCache(id)));
}

/**
 * Wipe every per-order detail cache entry. Used as the safe fallback when a
 * bulk mutation does not return the precise list of touched orders (e.g.
 * `redistributeCSOrders`, `releaseExpiredLocks`).
 */
export async function invalidateAllOrderDetailCache(): Promise<void> {
  if (!ordersCacheService) return;
  await ordersCacheService.delPattern('cache:orders:detail:*').catch(() => {});
}

/** Exported for cross-router reads that must share the same `OrdersService` singleton (e.g. finance invoice gates). */
export function getOrdersService(): OrdersService {
  if (!ordersServiceInstance) {
    throw new Error('OrdersService not initialized. Call setOrdersService() first.');
  }
  return ordersServiceInstance;
}

function getVoipService(): VoipService {
  if (!voipServiceInstance) {
    throw new Error('VoipService not initialized. Call setVoipService() first.');
  }
  return voipServiceInstance;
}

function getCsOrderRoutingService(): CsOrderRoutingService {
  if (!csOrderRoutingInstance) {
    throw new Error('CsOrderRoutingService not initialized. Call setCsOrderRoutingService() first.');
  }
  return csOrderRoutingInstance;
}

/**
 * Currency for a manually keyed order (offline / delivered follow-up). The
 * service falls back to NGN when none is sent, so a Zambia-only closer who left
 * the picker on its default created an NGN order that no ZMW agent could take.
 * An omitted currency now follows the top-bar country, or the user's only
 * country; an explicit one must be a country the user works in.
 */
function resolveManualOrderCurrency(
  requested: string | undefined,
  ctx: { permittedCurrencyCodes: string[] | null; currentCurrencyCode: string | null },
): string | undefined {
  const permitted = ctx.permittedCurrencyCodes?.map((c) => c.toUpperCase()) ?? null;
  const viewing =
    ctx.currentCurrencyCode && (!permitted || permitted.includes(ctx.currentCurrencyCode))
      ? ctx.currentCurrencyCode
      : undefined;
  const code =
    requested?.toUpperCase() ||
    viewing ||
    (permitted && new Set(permitted).size === 1 ? permitted[0] : undefined);
  if (code && permitted && !permitted.includes(code)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `You can only create ${[...new Set(permitted)].join(' or ')} orders. Change the order currency and try again.`,
    });
  }
  return code;
}

/** HoCS / Branch Admin branch scope for CS routing settings (mirrors CsOrderRoutingService). */
function assertCsRoutingBranchAccess(actor: SessionUser, ownerBranchId: string): void {
  if (actor.role === 'SUPER_ADMIN' || actor.role === 'ADMIN') return;
  if (actor.role === 'HEAD_OF_CS') return;
  if (actor.role === 'BRANCH_ADMIN') {
    if (!actor.currentBranchId || actor.currentBranchId !== ownerBranchId) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Branch admins may only access Sales routing for their active branch.',
      });
    }
    return;
  }
  throw new TRPCError({ code: 'FORBIDDEN', message: 'Not allowed to access CS order routing' });
}

/**
 * Session branch for orders list / statusCounts / timeSeries: non-null = restrict to that branch;
 * null = org-wide (all branches). Applies to admin-class and org-wide department heads the same
 * as everyone else — previously these roles forced null and ignored the branch switcher.
 */

function csCloserSelfQueueListOpts(
  user: { id: string; role: string },
  input: { assignedCsId?: string },
):
  | { assignedCloserViewerId: string }
  | undefined {
  if (user.role === 'CS_CLOSER' && input.assignedCsId === user.id) {
    return { assignedCloserViewerId: user.id };
  }
  return undefined;
}

/** CS / ops list: self-queue pin + optional customer_phone substring search (orders.read holders). */
export function buildOrdersListOpts(
  user: SessionUser,
  input: Partial<Pick<ListOrdersInput, 'assignedCsId'>> = {},
):
  | {
      assignedCloserViewerId?: string;
      searchIncludeCustomerPhone?: boolean;
      branchScope?: 'servicing' | 'marketing';
      effectiveBranchIds?: string[] | null;
      effectiveCurrencyCodes?: string[] | null;
    }
  | undefined {
  const closer = csCloserSelfQueueListOpts(user, input);
  const perms = user.permissions ?? [];
  // Session stamps canonical codes (`orders.view`); legacy snapshots may still hold `orders.read`.
  const searchIncludeCustomerPhone =
    perms.some((p) => canonicalPermissionCode(p) === 'orders.view') || isAdminLevel(user);
  const out: {
    assignedCloserViewerId?: string;
    searchIncludeCustomerPhone?: boolean;
    branchScope?: 'servicing' | 'marketing';
  } = {};
  if (closer) Object.assign(out, closer);
  if (searchIncludeCustomerPhone) out.searchIncludeCustomerPhone = true;
  // Head of Marketing's order lists scope by the *marketing* branch
  // (`orders.branch_id`), not the CS servicing branch — see OrdersService.list.
  if (user.role === 'HEAD_OF_MARKETING' || user.role === 'MEDIA_BUYER') out.branchScope = 'marketing';
  return Object.keys(out).length > 0 ? out : undefined;
}

function orderListBranchId(_user: { role: string }, sessionBranchId: string | null): string | null {
  return sessionBranchId;
}

/**
 * `orders.list` for a CS_CLOSER self-query expands the branch predicate to
 * `(servicing_branch_id = :branchId OR assigned_cs_id = me)` so the closer
 * also sees orders assigned to them that were CS-routed to a different
 * servicing branch (or have a NULL `servicing_branch_id` — possible for older
 * rows pre-migration 0150). Aggregate queries (`getStatusCounts`,
 * `getOrdersTimeSeriesByCreated`, `scheduleCalendarHeat`) don't support that
 * OR-expansion — they AND a single branch filter — so without this carve-out
 * the strip pill counts would silently disagree with the list rows.
 *
 * `assigned_cs_id = me` is already an exact ownership scope, so dropping the
 * branch filter when the closer is self-querying yields the same row set as
 * the list's OR-expansion. Returns `null` (no branch filter) in that case;
 * otherwise returns `branchId` unchanged.
 *
 * Callers must still pass `ctx.effectiveBranchIds`. The list bounds the
 * assigned-to-me arm to the active company (servicing branch IN
 * effectiveBranchIds), and with a null branch the aggregates apply exactly that
 * bound. Dropping it too counted a two-company closer's other-company orders in
 * the strip while the list hid them.
 */
function aggregateBranchIdForCloserSelfQuery(
  user: { id: string; role: string },
  narrowedAssignedCsId: string | undefined,
  branchId: string | null,
): string | null {
  if (user.role === 'CS_CLOSER' && narrowedAssignedCsId === user.id) return null;
  return branchId;
}

/**
 * Country scope for a CS_CLOSER looking at their OWN assigned orders: none.
 *
 * An order assigned to a closer must always be visible to that closer, even in
 * a currency they hold no country grant for in this company (2026-11-03: a
 * Kenya closer with KES granted only in 2B21 was assigned KES orders serviced
 * by a Yannis Marketing branch; she got the notification but the list and the
 * Assigned tile showed 0). The `assigned_cs_id = me` filter already limits the
 * rows to her own orders, and the company bound (effectiveBranchIds) still
 * applies, so this widens nothing beyond "orders assigned to me".
 *
 * Every other viewer, and a closer querying anything other than themselves,
 * keeps the normal country scope.
 */
export function currencyScopeForCloserSelfQuery(
  user: { id: string; role: string },
  narrowedAssignedCsId: string | undefined,
  effectiveCurrencyCodes: string[] | null,
): string[] | null {
  if (user.role === 'CS_CLOSER' && narrowedAssignedCsId === user.id) return null;
  return effectiveCurrencyCodes;
}

/**
 * Branch filter for endpoints that ALSO scope Media Buyers by ownership
 * (`media_buyer_id = me`). A Media Buyer's branch is their header data lens:
 *   - currentBranchId = a branch  → their orders attributed to that branch
 *   - currentBranchId = null ("All Branches") → all their orders, every branch
 * The ownership filter stays exact either way, so selecting a branch the buyer
 * was since removed from still surfaces only their own historical orders there.
 *
 * SAFETY: every caller MUST apply the MB ownership scope — directly
 * (`orders.list`) or via `narrowOrdersAggregateFiltersForViewer`. Without that,
 * a non-null branch here would let a buyer read another buyer's orders.
 */
/**
 * True when the viewer has org-wide marketing visibility — they may read any
 * media buyer's orders across every branch. Head of Marketing is org-wide for
 * marketing per the RBAC matrix; admin-class sees everything.
 */
export function isOrgWideMarketingViewer(user: { role: string }): boolean {
  return isAdminLevel(user) || user.role === 'HEAD_OF_MARKETING';
}

function orderListBranchIdOwnerAware(
  user: { role: string },
  sessionBranchId: string | null,
): string | null {
  // A Media Buyer scopes by their header branch lens (see comment above):
  // null currentBranchId = "All Branches" → no branch filter, all their orders.
  if (user.role === 'MEDIA_BUYER') return sessionBranchId;
  // Always respect the viewer's branch selection. When HoM selects a specific
  // branch, filtering by a media buyer must still scope to that branch.
  // Only go org-wide when the viewer is on "All Branches" (sessionBranchId = null).
  return sessionBranchId;
}

/** Mirrors Remix `requirePermissionOrRoles` on `/admin/inventory` for movement customer labels. */
function canAccessDeliveryMovementCustomerNames(user: SessionUser): boolean {
  if (isAdminLevel(user)) return true;
  if (user.role === 'HEAD_OF_MARKETING' || user.role === 'HEAD_OF_CS') return true;
  const inv = canonicalPermissionCode('inventory.read');
  return (user.permissions ?? []).some((p) => canonicalPermissionCode(p) === inv);
}

/**
 * Phase B supervisor scoping: when the viewer is a non-org-wide branch supervisor
 * on the active branch, restrict the list to:
 *   - orders **assigned to** their Sales team members (assignedCsIds), AND
 *   - orders **created by** their MB team members (mediaBuyerIds).
 * Org-wide scope, admin-class, and the role-restricted CS_CLOSER / MEDIA_BUYER
 * paths short-circuit before this helper. Their own id is always in the set so
 * a supervisor still sees their own work.
 *
 * Returns the input unchanged when there's no active branch or the viewer is
 * not a supervisor on it.
 */
/** Inputs that accept router-injected `supervisorScope` (`orders.list`, `scheduleCalendarHeat`). */
export type SupervisorScopeListInput = ListOrdersInput | ScheduleCalendarHeatInput;

/** Exported for marketing page bundles that call `OrdersService.list` with the same narrowing as `orders.list`. */
export async function applySupervisorScope<T extends SupervisorScopeListInput>(
  ctx: { user: SessionUser; currentBranchId: string | null },
  input: T,
  branchId: string | null,
): Promise<T> {
  if (!branchId) return input;
  if (input.supervisorScope) return input; // explicit override wins
  const perms = ctx.user.permissions ?? [];
  const hasOrgWideScope =
    perms.includes('cs.scope.global') ||
    perms.includes('marketing.scope.global') ||
    perms.includes('logistics.scope.global');
  if (hasOrgWideScope) return input;
  if (isAdminLevel(ctx.user)) return input;
  // Department heads see all branch orders — they are org-wide, not team-scoped.
  const role = ctx.user.role;
  if (role === 'HEAD_OF_CS' || role === 'HEAD_OF_MARKETING' || role === 'HEAD_OF_LOGISTICS') return input;
  // Trust the session flag first — it's set by `attachTeamSupervisorSessionFlags`
  // which checks supervisor STATUS (not supervisee count) so a fresh supervisor
  // of an empty team still gets scope = [self]. Without this, the call below
  // returned `isSupervisor=false` and the empty-team supervisor saw the full
  // branch-wide list (because the MEDIA_BUYER / CS_CLOSER pin had been
  // dropped by `narrowOrdersAggregateFiltersForViewer`).
  const flagOn =
    ctx.user.isMarketingTeamSupervisorOnActiveBranch === true ||
    ctx.user.isCsTeamSupervisorOnActiveBranch === true;
  const scope = await getBranchTeamsService().listSupervisorScopeIds(ctx.user.id, branchId);
  if (!scope.isSupervisor && !flagOn) return input;
  return {
    ...input,
    supervisorScope: {
      csUserIds: scope.csUserIds,
      mediaBuyerIds: scope.marketingUserIds,
    },
  };
}

/** Output filters for `getStatusCounts` / `getOrdersTimeSeriesByCreated` after viewer-safe narrowing. */
export type NarrowedOrdersAggregateFilters = {
  mediaBuyerId?: string;
  assignedCsId?: string;
  supervisorScope?: OrdersAggregateSupervisorScope;
  logisticsLocationId?: string;
  statuses?: OrderStatus[];
  startDate?: string;
  endDate?: string;
  status?: string;
};

/**
 * Mirrors `orders.list` narrowing so aggregate endpoints cannot return branch-wide counts for
 * MEDIA_BUYER / CS_CLOSER without supervisor OR-scope.
 */
export async function narrowOrdersAggregateFiltersForViewer(
  ctx: { user: SessionUser; currentBranchId: string | null },
  branchId: string | null,
  partial: NarrowedOrdersAggregateFilters,
): Promise<NarrowedOrdersAggregateFilters> {
  if (ctx.user.role === 'SUPER_ADMIN') {
    return { ...partial };
  }

  const perms = ctx.user.permissions ?? [];
  const hasOrdersRead = perms.includes('orders.read');
  const hasMarketingOrders = perms.includes('marketing.orders');
  const hasLogisticsRead = perms.includes('logistics.read');
  const hasOrgWideScope =
    perms.includes('cs.scope.global') ||
    perms.includes('marketing.scope.global') ||
    perms.includes('logistics.scope.global');

  if (!hasOrdersRead && !hasMarketingOrders && !hasLogisticsRead && !hasOrgWideScope) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Missing orders.read, marketing.orders, or logistics.read permission',
    });
  }
  if (hasOrgWideScope) {
    return { ...partial };
  }

  let merged: Record<string, unknown> = { ...partial };

  if (ctx.user.role === 'MEDIA_BUYER') {
    if (merged.mediaBuyerId && merged.mediaBuyerId !== ctx.user.id) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Cannot query another media buyer orders',
      });
    }
    merged.mediaBuyerId = ctx.user.id;
  }

  if (hasOrdersRead && ctx.user.role === 'CS_CLOSER') {
    merged.assignedCsId = ctx.user.id;
  }

  // "My Performance" detection: when the caller explicitly passes their own
  // mediaBuyerId (or assignedCsId), the intent is personal-scope — preserve
  // the exact ownership filter and skip the supervisor team-scope expansion.
  // Without this, the supervisor scope would silently replace the personal
  // filter with the full team list and the stat strip wouldn't change on tab
  // switch (the "My Performance" / "Team" toggle bug).
  const isPersonalMediaBuyerScope =
    partial.mediaBuyerId === ctx.user.id;
  const isPersonalCsScope =
    partial.assignedCsId === ctx.user.id;

  const withSupervisor = await applySupervisorScope(
    ctx,
    merged as unknown as ListOrdersInput,
    branchId,
  );

  const out = { ...withSupervisor } as Record<string, unknown>;

  // When supervisorScope is present but the caller explicitly asked for their
  // own data ("My Performance"), drop the team scope and keep the personal
  // ownership filter instead.
  if (out.supervisorScope && typeof out.supervisorScope === 'object') {
    if (isPersonalMediaBuyerScope) {
      delete out.supervisorScope;
      out.mediaBuyerId = ctx.user.id;
    } else if (isPersonalCsScope) {
      delete out.supervisorScope;
      out.assignedCsId = ctx.user.id;
    } else {
      delete out.mediaBuyerId;
      delete out.assignedCsId;
    }
  }

  const supervisorScope = out.supervisorScope as OrdersAggregateSupervisorScope | undefined;

  return {
    startDate: partial.startDate,
    endDate: partial.endDate,
    logisticsLocationId: partial.logisticsLocationId,
    statuses: partial.statuses,
    status: partial.status,
    ...(supervisorScope ? { supervisorScope } : {}),
    ...(!supervisorScope && typeof out.mediaBuyerId === 'string' ? { mediaBuyerId: out.mediaBuyerId } : {}),
    ...(!supervisorScope && typeof out.assignedCsId === 'string' ? { assignedCsId: out.assignedCsId } : {}),
  };
}

export const ordersRouter = router({
  /**
   * Create a new order.
   * Public procedure — Edge Worker creates orders without auth.
   * When called by Edge Worker (source: edge-form), audit uses EDGE_FORM_ACTOR_ID.
   * When called by authenticated user, actor is tracked.
   */
  create: publicProcedure
    .input(createOrderSchema)
    .mutation(async ({ input, ctx }) => {
      const actorId =
        ctx.user?.id ??
        (input.source === 'edge-form' ? EDGE_FORM_ACTOR_ID : null);
      const source = input.source === 'edge-form' ? 'edge-form' : undefined;
      const { source: _source, cartId: _cartId, ...orderInput } = input;
      const res = await getOrdersService().create(
        { ...orderInput, cartId: input.cartId },
        actorId,
        source,
      );
      await invalidateOrdersAggregatesCache();
      return res;
    }),

  /**
   * Create an offline order (CS manual entry). Creator is set as assignee.
   * Phase 21: gated by `orders.createOffline` permission so a custom role can be granted just this capability
   * without inheriting all of CS_CLOSER.
   */
  createOffline: permissionProcedure('orders.createOffline')
    .meta({ branchScopedMutation: true })
    .input(createOfflineOrderSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId, ...offlineInput } = input;
      const res = await getOrdersService().createOffline(
        { ...offlineInput, currencyCode: resolveManualOrderCurrency(offlineInput.currencyCode, ctx) },
        ctx.user.id,
        branchId ?? ctx.currentBranchId,
      );
      await invalidateOrdersAggregatesCache();
      return res;
    }),

  /**
   * Create a delivered follow-up order. Same lifecycle as offline but tagged as
   * orderSource='delivered_follow_up' with isDeliveredFollowUp=true.
   */
  createDeliveredFollowUp: permissionProcedure('orders.createOffline')
    .meta({ branchScopedMutation: true })
    .input(createDeliveredFollowUpOrderSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId, ...dfuInput } = input;
      const res = await getOrdersService().createDeliveredFollowUp(
        { ...dfuInput, currencyCode: resolveManualOrderCurrency(dfuInput.currencyCode, ctx) },
        ctx.user.id,
        branchId ?? ctx.currentBranchId,
      );
      await invalidateOrdersAggregatesCache();
      return res;
    }),

  /**
   * Import a single order from an external CRM export (SuperAdmin only).
   * Skips dedup, CS routing, and notifications. Sets status + createdAt directly.
   */
  importOrder: authedProcedure
    .input(importOrderSchema)
    .mutation(async ({ input, ctx }) => {
      if (ctx.user.role !== 'SUPER_ADMIN' && ctx.user.role !== 'SUPPORT') {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only Super Admin and Support can import orders' });
      }
      const res = await getOrdersService().importOrder(input, ctx.user.id);
      await invalidateOrdersAggregatesCache();
      return res;
    }),

  /**
   * Import an offline contractor delivery record (HR / authorized supervisors).
   * Creates a DELIVERED offline order attributed to a logistics provider so the
   * delivery reaches payroll + the logistics dashboard, even for contractors
   * with no CRM account. Gated on the offline-order-creation permission.
   */
  importContractorDelivery: permissionProcedure('orders.createOffline')
    .input(importContractorDeliverySchema)
    .mutation(async ({ input, ctx }) => {
      const res = await getOrdersService().importContractorDelivery(input, ctx.user.id);
      await invalidateOrdersAggregatesCache();
      return res;
    }),

  /**
   * Recover an abandoned cart as a real edge-form order.
   * Creates with `orderSource: 'edge-form'` so the MB gets full attribution.
   * CS can supplement missing fields (address, items, etc.).
   */
  recoverFromCart: permissionProcedure('cart.delete')
    .input(
      z.object({
        cartId: z.string().uuid(),
        customerAddress: z.string().optional(),
        deliveryAddress: z.string().optional(),
        deliveryNotes: z.string().optional(),
        deliveryState: z.string().max(100).optional(),
        customerGender: z.string().max(50).optional(),
        preferredDeliveryDate: z.string().max(100).optional(),
        paymentMethod: z.enum(['PAY_ON_DELIVERY', 'PAY_ONLINE']).optional(),
        customerEmail: collectedCustomerEmail,
        items: z.array(orderItemSchema).optional(),
        totalAmount: z.coerce.number().min(0).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { cartId, ...overrides } = input;
      await getCartOrdersService().assertCartsInScope([cartId], ctx.effectiveBranchIds);
      const res = await getOrdersService().recoverFromCart(cartId, overrides, ctx.user.id);
      await invalidateOrdersAggregatesCache();
      return res;
    }),

  /**
   * Bulk-recover abandoned carts (single HTTP round-trip).
   * Uses a lean path: skips auto-dispatch + notifications (batch handles assignment).
   */
  bulkRecoverCarts: permissionProcedure('cart.delete')
    .input(
      z.object({
        cartIds: z.array(z.string().uuid()).min(1).max(200),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await getCartOrdersService().assertCartsInScope(input.cartIds, ctx.effectiveBranchIds);
      const result = await getOrdersService().bulkRecoverCarts(input.cartIds, ctx.user.id);
      if (result.orderIds.length > 0) await invalidateOrdersAggregatesCache();
      return result;
    }),

  /**
   * Pay online from an older edge worker. Creates the order first (same as
   * orders.create), then returns the Paystack link. Kept so a form served by an
   * edge worker deployed before 2026-12-08 keeps working during a deploy.
   */
  preparePaystackOrder: publicProcedure
    .input(createOrderSchema)
    .mutation(async ({ input, ctx }) => {
      const actorId =
        ctx.user?.id ??
        (input.source === 'edge-form' ? EDGE_FORM_ACTOR_ID : null);
      const res = await getOrdersService().preparePaystackOrder(
        { ...input, cartId: input.cartId },
        actorId,
      );
      await invalidateOrdersAggregatesCache();
      return res;
    }),

  /**
   * Allows orders.read (full access) or marketing.orders (own orders for Media Buyer, all for Head of Marketing).
   */
  getById: authedProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      // DELIBERATELY the single-table guard, and it MUST keep throwing NOT_FOUND
      // for an id this table does not hold. The shared order detail page loads
      // cart / follow-up orders by cascading `getById` → `followUpOrdersDetail`
      // → `cartOrders.getById`, and keys that cascade on NOT_FOUND
      // (`trpcOrderGetByIdIsNotFound` in apps/web/app/lib/trpc-http-response.ts).
      // Widening this to `assertOrderIdInAnyTableScope` would return FORBIDDEN
      // instead, breaking the fallback and blanking the page for both pipelines.
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const order = await getOrdersService().getById(input.orderId);
      getOrdersService().assertActorMayViewOrderForRead(ctx.user, order);
      const ob = order.branchId ?? null;
      const as = order.assignedCsId ?? null;
      const cb = ctx.user.currentBranchId ?? null;
      const [viewerCanEditOrderLinePrices, viewerIsCsTeamSupervisor] = await Promise.all([
        getOrdersService().canActorEditOrderLinePrices(ctx.user, { branchId: ob, assignedCsId: as }),
        ob && cb === ob
          ? as
            ? getOrdersService().isActorCsTeamSupervisor(ctx.user.id, as, ob)
            : getBranchTeamsService().isActorCsSupervisorOnBranch(ctx.user.id, ob)
          : Promise.resolve(false),
      ]);
      return { ...order, viewerCanEditOrderLinePrices, viewerIsCsTeamSupervisor };
    }),

  /**
   * Customer journey for the order detail Journey panel: form views, carts,
   * failed submits, orders and duplicate cleanups for the same customer or
   * browser, scoped to the caller's company. No phones in the payload.
   */
  customerJourney: authedProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      if (!canViewCustomerJourney(ctx.user)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized' });
      }
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      return getOrdersService().getCustomerJourney(input.orderId, ctx.effectiveBranchIds);
    }),

  /**
   * Campaign-scoped offer tiers per product on an order — powers the "select an
   * offer" picker in the Adjust order items modal. Same visibility as `getById`.
   */
  listItemOffers: authedProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      await assertOrderIdInAnyTableScope(input.orderId, ctx.effectiveBranchIds);
      return getOrdersService().listOrderItemOffers(input.orderId, ctx.user);
    }),

  /**
   * All active products with their offer tiers — powers the product-swap picker
   * in the Adjust order items modal. Group-scoped so only the current company's
   * catalog is shown. Lightweight: name + id + offers only, no inventory data.
   */
  listProductsForAdjust: permissionProcedure('orders.read')
    .input(z.object({ orderId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      // Offers come back priced in the order's currency (a ZK order gets ZK
      // offer-template prices, never NGN relabelled). Every active product is
      // returned, with or without offers, so CS can swap to any of them.
      await assertOrderIdInAnyTableScope(input.orderId, ctx.effectiveBranchIds);
      const result = await getProductsService().list(
        { page: 1, limit: 200, status: 'ACTIVE', sortBy: 'name', sortOrder: 'asc' },
        ctx.user.id,
        ctx.user.role,
        ctx.activeGroupId,
      );
      return getOrdersService().listProductsForAdjustOffers(
        input.orderId,
        (result?.products ?? []) as Array<{
          id: string;
          name: string;
          offers?: unknown;
          baseSalePrice?: string | number | null;
        }>,
      );
    }),

  /**
   * Full-field plain-text order summary for clipboard (includes stored customer phone when present).
   * Same visibility as `orders.getById` — does not bypass Lead Fortress for hash-only intakes.
   */
  clipboardSummary: authedProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      await assertOrderIdInAnyTableScope(input.orderId, ctx.effectiveBranchIds);
      return { text: await getOrdersService().getClipboardSummaryText(input.orderId, ctx.user) };
    }),

  /**
   * Single round-trip for inventory DELIVERY rows: customer names only.
   * Gated like `/admin/inventory`; per-order visibility matches `orders.getById`.
   */
  deliveryMovementCustomerNames: authedProcedure
    .input(z.object({ orderIds: z.array(z.string().uuid()).min(1).max(50) }))
    .query(async ({ input, ctx }) => {
      if (!canAccessDeliveryMovementCustomerNames(ctx.user)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized' });
      }
      await getOrdersService().assertOrdersInCompanyScope(input.orderIds, ctx.effectiveBranchIds);
      return getOrdersService().listCustomerNamesByOrderIds(ctx.user, input.orderIds);
    }),

  listAllocatableLocations: authedProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      await assertOrderIdInAnyTableScope(input.orderId, ctx.effectiveBranchIds);
      return getOrdersService().listAllocatableLocations(input.orderId, ctx.user.role);
    }),

  /**
   * List orders with filtering and pagination.
   * Allows:
   * - orders.read (full access)
   * - marketing.orders (scoped: Media Buyer = own only, Head of Marketing = all)
   * - logistics.read (logistics lists)
   */
  list: authedProcedure
    .input(listOrdersSchema)
    .query(async ({ input, ctx }) => {
      const branchId = orderListBranchIdOwnerAware(
        ctx.user,
        ctx.currentBranchId,
      );

      // Resolve scoping (authz + effective filters) BEFORE the cache so a cache
      // hit can never bypass a permission check.
      let effectiveInput = input;
      if (ctx.user.role === 'SUPER_ADMIN') {
        // Org-wide — no scoping narrowing.
      } else {
        const perms = ctx.user.permissions ?? [];
        const hasOrdersRead = perms.includes('orders.read');
        const hasMarketingOrders = perms.includes('marketing.orders');
        const hasLogisticsRead = perms.includes('logistics.read');
        // Org-wide scope holders see everything (admin via ALL_PERMISSION_CODES, org-wide heads via *.scope.global).
        const hasOrgWideScope =
          perms.includes('cs.scope.global') ||
          perms.includes('marketing.scope.global') ||
          perms.includes('logistics.scope.global');
        const marketingTeamSupervisorOrders =
          ctx.user.isMarketingTeamSupervisorOnActiveBranch === true;
        if (
          !hasOrdersRead &&
          !hasMarketingOrders &&
          !hasLogisticsRead &&
          !hasOrgWideScope &&
          !marketingTeamSupervisorOrders
        ) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Missing orders.read, marketing.orders, or logistics.read permission',
          });
        }
        if (!hasOrgWideScope) {
          if (ctx.user.role === 'MEDIA_BUYER' && !marketingTeamSupervisorOrders) {
            // This ownership filter is what keeps `orderListBranchIdOwnerAware`
            // safe: an MB scopes by their header branch lens (a branch, or null
            // for "All Branches"), and this `media_buyer_id = me` filter ensures
            // a selected branch only ever exposes the buyer's own orders.
            // Supervisors skip this — they can view specific team members' orders
            // via mediaBuyerId URL param; applySupervisorScope below enforces
            // team-boundary security.
            effectiveInput = { ...effectiveInput, mediaBuyerId: ctx.user.id };
          }
          if (hasOrdersRead && ctx.user.role === 'CS_CLOSER') {
            effectiveInput = { ...effectiveInput, assignedCsId: ctx.user.id };
          }
          // Supervisor scoping (Phase B): non-org-wide branch supervisors only see
          // orders assigned to their Sales team agents OR created by their MB team
          // members. Their own work is always included.
          effectiveInput = await applySupervisorScope(ctx, effectiveInput, branchId);
        }
      }

      const baseOpts = buildOrdersListOpts(ctx.user, effectiveInput) ?? {};
      // Caller-supplied branchScope (e.g. marketing pages pass 'marketing') takes
      // precedence over the role-based default — lets the same endpoint serve both
      // CS (servicing-scoped) and marketing (marketing-scoped) pages correctly.
      if (input.branchScope) baseOpts.branchScope = input.branchScope;
      baseOpts.effectiveBranchIds = ctx.effectiveBranchIds;
      // Multi-country: MARKETING order lists follow only the top-bar country
      // pick ("All countries" = every country). An MB is cross-country by
      // design, so their country grants are not applied here. The per-page
      // `input.currencyCode` filter still stacks on top. Every other surface
      // stays scoped by `effectiveCurrencyCodes`.
      const marketingCountry = selectedCountryCode(ctx);
      baseOpts.effectiveCurrencyCodes =
        input.branchScope === 'marketing'
          ? (marketingCountry ? [marketingCountry] : null)
          : currencyScopeForCloserSelfQuery(ctx.user, effectiveInput.assignedCsId, ctx.effectiveCurrencyCodes);
      // Exclude graduated follow-up orders from list views — they belong in
      // the Follow-Up strip only. CS also excludes cart-graduated (own strip);
      // Marketing keeps cart-graduated (MB credit). Logistics passes
      // excludeGraduated=false so graduated deliveries stay visible.
      const effectiveBranchScope = baseOpts.branchScope ?? 'servicing';
      const callerExcludeGraduated = input.excludeGraduated;
      // Skip excludeGraduated when orderSource is 'delivered_follow_up' — the
      // exclusion adds `orderSource IS DISTINCT FROM 'delivered_follow_up'` which
      // contradicts the orderSource filter and returns 0 rows.
      if (callerExcludeGraduated !== false && effectiveInput.orderSource !== 'delivered_follow_up') {
        (baseOpts as Record<string, unknown>).excludeGraduated = true;
        if (effectiveBranchScope === 'servicing') {
          (baseOpts as Record<string, unknown>).excludeCartGraduated = true;
        }
      }
      // Resolve team filter → member IDs
      if (effectiveInput.teamId) {
        const memberIds = await getBranchTeamsService().listTeamMemberIds(effectiveInput.teamId);
        if (memberIds.length > 0) {
          (baseOpts as Record<string, unknown>).teamMemberIds = memberIds;
        }
      }
      // "Typed in" tag: internal tracking, Admin / Support only (owner 2026-12-14).
      if (isAdminLevel(ctx.user)) {
        (baseOpts as Record<string, unknown>).includeTypedIn = true;
      }
      const opts = Object.keys(baseOpts).length > 0 ? baseOpts : undefined;
      type ListResult = Awaited<ReturnType<ReturnType<typeof getOrdersService>['list']>>;
      const fetchList: () => Promise<ListResult> = effectiveInput.phoneColumn
        ? async () => {
            const res = await getOrdersService().list(effectiveInput, branchId, {
              ...opts,
              includeRawPhone: true,
            });
            return { ...res, orders: await getOrdersService().applyViewerPhoneDisplay(res.orders, ctx.user) };
          }
        : () => getOrdersService().list(effectiveInput, branchId, opts);

      // Cache all pages — the 15s TTL keeps the keyspace bounded and every
      // existing `invalidateOrdersAggregatesCache()` call (create / createOffline
      // / transition / bulk / edits) already drops the `cache:orders:aggregates:*`
      // namespace. Extending beyond page 1 avoids the full DB round-trip when
      // users paginate or switch to limit=100.
      if (!ordersCacheService) {
        return fetchList();
      }
      const key =
        'cache:orders:aggregates:list:' +
        CacheService.hashInput({ userId: ctx.user.id, branchId, effectiveInput, opts });
      return ordersCacheService.getOrSet(key, ORDERS_AGG_TTL_SECONDS, fetchList);
    }),

  /**
   * CS schedule calendar: per-day callback + ISO delivery-date counts (Africa/Lagos for callbacks).
   * Same auth / branch / CS_CLOSER / Media Buyer scoping as `orders.list`.
   */
  scheduleCalendarHeat: authedProcedure
    .input(scheduleCalendarHeatSchema)
    .query(async ({ input, ctx }) => {
      const branchId = orderListBranchId(ctx.user, ctx.currentBranchId);
      if (ctx.user.role === 'SUPER_ADMIN') {
        return getOrdersService().scheduleCalendarHeat(input, branchId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
      }
      const perms = ctx.user.permissions ?? [];
      const hasOrdersRead = perms.includes('orders.read');
      const hasMarketingOrders = perms.includes('marketing.orders');
      const hasLogisticsRead = perms.includes('logistics.read');
      const hasOrgWideScope =
        perms.includes('cs.scope.global') ||
        perms.includes('marketing.scope.global') ||
        perms.includes('logistics.scope.global');
      const marketingTeamSupervisorOrders =
        ctx.user.isMarketingTeamSupervisorOnActiveBranch === true && !!ctx.currentBranchId;
      if (
        !hasOrdersRead &&
        !hasMarketingOrders &&
        !hasLogisticsRead &&
        !hasOrgWideScope &&
        !marketingTeamSupervisorOrders
      ) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Missing orders.read, marketing.orders, or logistics.read permission',
        });
      }
      if (hasOrgWideScope) {
        return getOrdersService().scheduleCalendarHeat(input, branchId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
      }
      let effectiveInput = input;
      if (ctx.user.role === 'MEDIA_BUYER') {
        effectiveInput = { ...effectiveInput, mediaBuyerId: ctx.user.id };
      }
      if (hasOrdersRead && ctx.user.role === 'CS_CLOSER') {
        effectiveInput = { ...effectiveInput, assignedCsId: ctx.user.id };
      }
      effectiveInput = await applySupervisorScope(ctx, effectiveInput, branchId);
      return getOrdersService().scheduleCalendarHeat(effectiveInput, branchId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
    }),

  /**
   * Transition an order to a new status.
   * Enforces the state machine + gates.
   */
  transition: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(transitionOrderSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, ...transitionInput } = input;
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().transition(transitionInput, ctx.user);
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCache(input.orderId),
      ]);
      return res;
    }),

  /**
   * Update order details (address, items, notes).
   */
  update: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(updateOrderSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, ...updateInput } = input;
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().update(updateInput, ctx.user);
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCache(input.orderId),
      ]);
      return res;
    }),

  /**
   * Submit proposed line prices for approval (actors who cannot apply prices via `orders.update`).
   */
  requestLinePriceChangeApproval: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(requestOrderLinePriceChangeSchema.extend({
      branchId: z.string().uuid().optional(),
      orderType: z.enum(['followUp', 'cart']).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, orderType, ...body } = input;
      // The shared order detail page serves all three pipelines and tells us
      // which one this id belongs to, so scope against THAT table — the service
      // below dispatches on the same flag, so guard and service provably agree
      // on the table. Guarding against `orders` alone rejected every cart /
      // follow-up price change as "Order not found".
      //
      // `orderType` is client-supplied, which is safe ONLY because every branch
      // fails closed: a mismatched flag runs the wrong table's guard, which
      // throws NOT_FOUND for an id that table does not hold. That is strictly
      // more restrictive, never less. Any future branch added here MUST preserve
      // that property — never add a permissive fallback.
      if (orderType === 'followUp') {
        await getFollowUpConfigService().assertFollowUpOrderInCompanyScope(
          input.orderId,
          ctx.effectiveBranchIds,
        );
      } else if (orderType === 'cart') {
        await getCartOrdersService().assertCartOrderInScope(input.orderId, ctx.effectiveBranchIds);
      } else {
        await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      }
      const res = await getOrdersService().requestLinePriceChangeApproval(body, ctx.user, orderType);
      // The cached `pendingOrderLinePriceRequestId` flips after this — drop the
      // detail cache so the next viewer sees the new pending-request hint.
      await invalidateOrderDetailCache(input.orderId);
      return res;
    }),

  /**
   * Request soft-delete (archive) approval — CS and others without direct archive authority.
   */
  requestOrderDeletionApproval: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(requestOrderDeletionSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, ...body } = input;
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().requestOrderDeletionApproval(body, ctx.user);
      // Same reasoning as `requestLinePriceChangeApproval` — the cached
      // `pendingOrderDeletionRequestId` field flips after the mutation.
      await invalidateOrderDetailCache(input.orderId);
      return res;
    }),

  /**
   * Soft-delete (archive) immediately — Head of CS / HoLogistics / Branch Admin / supervisors / admins.
   */
  softDeleteOrder: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(requestOrderDeletionSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, reason, orderId } = input;
      await getOrdersService().assertOrderInCompanyScope(orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().softDeleteOrder(orderId, ctx.user, { approverNote: reason });
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCache(orderId),
      ]);
      return res;
    }),

  /**
   * Resolve an open retrack hold (assigned closer / HoCS / Admin / Finance). Clears
   * the hold + category so the order can be re-delivered. Auth enforced in-service.
   */
  resolveRetrack: authedProcedure
    .input(resolveRetrackSchema)
    .mutation(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().resolveRetrack(input.orderId, ctx.user, { note: input.note });
      await invalidateOrderDetailCache(input.orderId);
      return res;
    }),

  /**
   * Multi-hop retrack (e.g. REMITTED → CONFIRMED). Chains each valid backward hop;
   * the category opens the hold at the landing status. Auth enforced per-hop in
   * transition() (retrack requires HoCS/HoLogistics/Finance-write/Admin).
   */
  retrackOrder: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(retrackOrderSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().retrackOrder(
        {
          orderId: input.orderId,
          targetStatus: input.targetStatus as OrderStatus,
          metadata: {
            reason: input.reason,
            retrackCategory: input.retrackCategory,
            ...(input.correctedTotalAmount != null ? { correctedTotalAmount: input.correctedTotalAmount } : {}),
            ...(input.preferredDeliveryDate ? { preferredDeliveryDate: input.preferredDeliveryDate } : {}),
          },
        },
        ctx.user,
      );
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCache(input.orderId),
      ]);
      return res;
    }),

  /**
   * Finance-initiated deletion request for DELIVERED/REMITTED orders.
   * Requires dual approval (HoCS + HoL) before execution.
   */
  requestDeliveredOrderDeletion: authedProcedure
    .input(requestDeliveredOrderDeletionSchema)
    .mutation(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().requestDeliveredOrderDeletion(input, ctx.user);
      await invalidateOrderDetailCache(input.orderId);
      return res;
    }),

  /**
   * Finance-initiated retrack request for DELIVERED/REMITTED orders.
   * Requires dual approval (HoCS + HoL) before the retrack executes.
   */
  requestOrderRetrack: authedProcedure
    .input(requestOrderRetrackSchema)
    .mutation(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().requestOrderRetrack(input, ctx.user);
      await invalidateOrderDetailCache(input.orderId);
      return res;
    }),

  /**
   * Assign an order to a Sales closer.
   * - Pre-engagement statuses (UNPROCESSED / CS_ASSIGNED / CS_ENGAGED): allowed for
   *   `orders.reassign` (HoCS / Admin) or a branch Sales team supervisor.
   * - Post-engagement (CONFIRMED → REMITTED, plus RETURNED / PARTIALLY_DELIVERED):
   *   requires `orders.cs.transfer_any_status` (HoCS / Admin by default). Status is
   *   preserved on the order; reason is mandatory for the audit trail.
   */
  assignToCS: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(assignOrderSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().assignToCS(input.orderId, input.csCloserId, ctx.user, {
        reason: input.reason,
      });
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCache(input.orderId),
      ]);
      // Warn (never block) when the closer lacks country access for the order.
      const countryAccessWarning = await getOrdersService().closerCountryAccessWarning([input.orderId]);
      return { ...res, countryAccessWarning };
    }),

  /**
   * Bulk reassign orders (Hot Swap).
   * Restricted to Head of CS and SuperAdmin.
   */
  bulkReassign: permissionProcedure('orders.reassign')
    .meta({ branchScopedMutation: true })
    .input(bulkReassignSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      await getOrdersService().assertOrdersInCompanyScope(input.orderIds, ctx.effectiveBranchIds);
      const res = await getOrdersService().bulkReassign(
        input.orderIds,
        input.fromAgentId,
        input.toAgentId,
        ctx.user,
      );
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCacheMany(input.orderIds),
      ]);
      const countryAccessWarning = await getOrdersService().closerCountryAccessWarning(input.orderIds);
      return { ...res, countryAccessWarning };
    }),

  /**
   * Redistribute CS_ASSIGNED orders across agents (load-balanced or performance strategy).
   * Restricted to Head of CS and SuperAdmin.
   */
  redistributeCSOrders: permissionProcedure('orders.reassign').mutation(async ({ ctx }) => {
    const res = await getOrdersService().redistributeCSOrders(ctx.user);
    await Promise.all([invalidateOrdersAggregatesCache(), invalidateAllOrderDetailCache()]);
    return res;
  }),

  /**
   * Redistribute one agent's CS_ASSIGNED and CS_ENGAGED orders to other agents (from Sales Team page).
   * Restricted to Head of CS and SuperAdmin.
   */
  redistributeOrdersFromAgent: permissionProcedure('orders.reassign')
    .meta({ branchScopedMutation: true })
    .input(z.object({ agentId: z.string().uuid(), branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const res = await getOrdersService().redistributeOrdersFromAgent(input.agentId, ctx.user);
      await Promise.all([invalidateOrdersAggregatesCache(), invalidateAllOrderDetailCache()]);
      return res;
    }),

  /**
   * Distribute all UNPROCESSED (unassigned) orders to Sales closers using the dispatch algorithm.
   * Manual fallback when auto-assignment on order creation did not run. Restricted to Head of CS and SuperAdmin.
   */
  distributeUnassignedOrders: permissionProcedure('orders.reassign')
    .meta({ branchScopedMutation: true })
    .input(z.object({ branchId: z.string().uuid().optional() }).optional())
    .mutation(async ({ ctx }) => {
      const res = await getOrdersService().distributeUnassignedOrders(ctx.user);
      await Promise.all([invalidateOrdersAggregatesCache(), invalidateAllOrderDetailCache()]);
      return res;
    }),

  /**
   * List Sales closers for assign dropdowns — full roster with `orders.reassign`, else supervised team agents only.
   */
  listCSClosers: authedProcedure.query(async ({ ctx }) => {
    return getOrdersService().listCSClosers(ctx.user, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
  }),

  /** Like listCSClosers but includes branch memberships — used by follow-up group modal. */
  listCSClosersWithBranches: permissionProcedure('orders.followUp').query(async ({ ctx }) => {
    return getOrdersService().listCSClosersWithBranches(ctx.user, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
  }),

  /**
   * Get order counts by status — for dashboard stats.
   * Optional mediaBuyerId filters to that buyer's orders (for Marketing Orders page).
   * Optional assignedCsId filters to that Sales closer's orders (for Sales Orders page).
   * Optional startDate/endDate filter by orders.createdAt.
   */
  statusCounts: authedProcedure
    .input(
      z
        .object({
          mediaBuyerId: z.string().uuid().optional(),
          assignedCsId: z.string().uuid().optional(),
          logisticsLocationId: z.string().uuid().optional(),
          servicingBranchId: z.string().uuid().optional(),
          statuses: z.array(z.enum([
            'UNPROCESSED',
            'CS_ASSIGNED',
            'CS_ENGAGED',
            'CONFIRMED',
            'CANCELLED',
            'AGENT_ASSIGNED',
            'DISPATCHED',
            'IN_TRANSIT',
            'DELIVERED',
            'PARTIALLY_DELIVERED',
            'RETURNED',
            'RESTOCKED',
            'WRITTEN_OFF',
            'REMITTED',
            'DELETED',
          ])).min(1).optional(),
          // Accept ISO datetime in addition to date — see listOrdersSchema.
          startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/).optional(),
          endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/).optional(),
          /** When true, return counts for follow-up orders only. When false/omitted, exclude them. */
          isFollowUp: z.boolean().optional(),
          /** When true, exclude graduated follow-up + cart orders from counts.
           *  Defaults to true for funnel pages; logistics passes false so
           *  graduated deliveries remain visible for remittance. */
          excludeGraduated: z.boolean().optional(),
          /** When true, exclude cart-graduated orders (order_source='online').
           *  Marketing dashboard passes true so cart orders are counted separately. */
          excludeCartGraduated: z.boolean().optional(),
          /** Filter counts to a specific order source. */
          orderSource: z.enum(['offline', 'edge-form', 'offline_and_import', 'import', 'edge-form-and-import', 'delivered_follow_up']).optional(),
          /** When true, marketing orders (edge-form/NULL) count at all statuses,
           *  non-marketing (offline, follow-up, cart) only at DELIVERED/REMITTED.
           *  Used for the Total Orders strip (SuperAdmin + Stock Manager). */
          onlyGraduateNonMarketing: z.boolean().optional(),
          /** When true, only count offline orders. */
          onlyOffline: z.boolean().optional(),
          /** When set, scope to orders assigned to members of this team. */
          teamId: z.string().uuid().optional(),
          /** Multi-currency filter — mirror orders.list so strip == list. */
          currencyCode: z.string().trim().toUpperCase().max(5).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const effectiveBranchId = orderListBranchIdOwnerAware(ctx.user, ctx.currentBranchId);
      const narrowed = await narrowOrdersAggregateFiltersForViewer(ctx, effectiveBranchId, {
        mediaBuyerId: input?.mediaBuyerId,
        assignedCsId: input?.assignedCsId,
        logisticsLocationId: input?.logisticsLocationId,
        statuses: input?.statuses,
        startDate: input?.startDate,
        endDate: input?.endDate,
      });
      // Marketing roles (HoM + MB) scope by the *marketing* branch (`orders.branch_id`);
      // every other role scopes by the CS servicing branch.
      const branchScope: 'servicing' | 'marketing' =
        ctx.user.role === 'HEAD_OF_MARKETING' || ctx.user.role === 'MEDIA_BUYER' ? 'marketing' : 'servicing';
      // Match `orders.list`'s CS_CLOSER self-query branch expansion so strip
      // counts agree with list row counts. See `aggregateBranchIdForCloserSelfQuery`.
      const countsBranchId = aggregateBranchIdForCloserSelfQuery(
        ctx.user,
        narrowed.assignedCsId,
        effectiveBranchId,
      );
      // Keep the company bound even when the closer self-query drops the branch
      // (see `aggregateBranchIdForCloserSelfQuery`).
      const countsEffectiveBranchIds = ctx.effectiveBranchIds;
      // A closer always sees their own assigned orders, whatever the currency
      // (see `currencyScopeForCloserSelfQuery`), so strip == list.
      const countsCurrencyCodes = currencyScopeForCloserSelfQuery(
        ctx.user,
        narrowed.assignedCsId,
        ctx.effectiveCurrencyCodes,
      );

      const isFollowUp = input?.isFollowUp;

      // Exclude graduated follow-up orders from funnel counts — they belong
      // in the Follow-Up strip only. Logistics passes excludeGraduated=false
      // so graduated deliveries stay visible for remittance.
      // When onlyGraduateNonMarketing is set, the service handles its own
      // filtering — don't also apply excludeGraduated/excludeCartGraduated.
      const excludeGraduated = input?.onlyGraduateNonMarketing ? undefined : (input?.excludeGraduated ?? !isFollowUp);
      // CS funnel (servicing scope) also excludes cart-graduated orders —
      // they have their own Cart Orders strip. Marketing dashboard also passes
      // explicit excludeCartGraduated=true so cart orders are counted separately.
      const excludeCartGraduated = input?.onlyGraduateNonMarketing ? undefined : (input?.excludeCartGraduated ?? (excludeGraduated && branchScope === 'servicing'));
      const onlyOffline: boolean | string | undefined =
        input?.onlyOffline ? true
        : input?.orderSource === 'offline' || input?.orderSource === 'offline_and_import' ? true
        : input?.orderSource === 'delivered_follow_up' ? 'delivered_follow_up'
        : undefined;
      const excludeOffline: boolean | 'include-imports' | undefined =
        input?.orderSource === 'edge-form' ? true
        : input?.orderSource === 'edge-form-and-import' ? 'include-imports'
        : undefined;
      // Resolve team filter → member IDs
      const teamMemberIds = input?.teamId
        ? await getBranchTeamsService().listTeamMemberIds(input.teamId)
        : undefined;

      if (!ordersCacheService) {
        return getOrdersService().getStatusCounts({
          mediaBuyerId: narrowed.mediaBuyerId,
          startDate: narrowed.startDate,
          endDate: narrowed.endDate,
          assignedCsId: narrowed.assignedCsId,
          logisticsLocationId: narrowed.logisticsLocationId,
          branchId: countsBranchId,
          statuses: narrowed.statuses,
          supervisorScope: narrowed.supervisorScope,
          branchScope,
          effectiveBranchIds: countsEffectiveBranchIds,
          isFollowUp,
          excludeOffline,
          excludeGraduated,
          excludeCartGraduated,
          onlyOffline,
          teamMemberIds,
          onlyGraduateNonMarketing: input?.onlyGraduateNonMarketing,
          currencyCode: input?.currencyCode,
          effectiveCurrencyCodes: countsCurrencyCodes,
        });
      }

      const key =
        'cache:orders:aggregates:statusCounts:' +
        CacheService.hashInput({
          branchId: countsBranchId,
          viewerId: ctx.user.id,
          viewerRole: ctx.user.role,
          narrowed,
          isFollowUp,
          branchScope,
          effectiveBranchIds: countsEffectiveBranchIds,
          orderSource: input?.orderSource,
          teamId: input?.teamId,
          onlyGraduateNonMarketing: input?.onlyGraduateNonMarketing,
          onlyOffline: input?.onlyOffline,
          currencyCode: input?.currencyCode,
          effectiveCurrencyCodes: countsCurrencyCodes,
        });

      return ordersCacheService.getOrSet(key, ORDERS_AGG_TTL_SECONDS, () =>
        getOrdersService().getStatusCounts({
          mediaBuyerId: narrowed.mediaBuyerId,
          startDate: narrowed.startDate,
          endDate: narrowed.endDate,
          assignedCsId: narrowed.assignedCsId,
          logisticsLocationId: narrowed.logisticsLocationId,
          branchId: countsBranchId,
          statuses: narrowed.statuses,
          supervisorScope: narrowed.supervisorScope,
          branchScope,
          effectiveBranchIds: countsEffectiveBranchIds,
          isFollowUp,
          excludeOffline,
          excludeGraduated,
          excludeCartGraduated,
          onlyOffline,
          teamMemberIds,
          onlyGraduateNonMarketing: input?.onlyGraduateNonMarketing,
          currencyCode: input?.currencyCode,
          effectiveCurrencyCodes: countsCurrencyCodes,
        }),
      );
    }),

  /** Lightweight offline + duplicate counts for dashboard stat strips. */
  supplementaryCounts: authedProcedure
    .input(
      z.object({
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/).optional(),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/).optional(),
      }).optional(),
    )
    .query(async ({ input, ctx }) => {
      const effectiveBranchId = orderListBranchIdOwnerAware(ctx.user, ctx.currentBranchId);
      const narrowed = await narrowOrdersAggregateFiltersForViewer(ctx, effectiveBranchId, {
        startDate: input?.startDate,
        endDate: input?.endDate,
      });
      const branchScope: 'servicing' | 'marketing' =
        ctx.user.role === 'HEAD_OF_MARKETING' || ctx.user.role === 'MEDIA_BUYER' ? 'marketing' : 'servicing';
      const countsBranchId = aggregateBranchIdForCloserSelfQuery(ctx.user, narrowed.assignedCsId, effectiveBranchId);
      const countsEffBranchIds = ctx.effectiveBranchIds;
      return getOrdersService().getSupplementaryCounts(
        narrowed.mediaBuyerId,
        narrowed.startDate,
        narrowed.endDate,
        narrowed.assignedCsId,
        countsBranchId,
        narrowed.supervisorScope,
        branchScope,
        countsEffBranchIds,
        undefined,
        currencyScopeForCloserSelfQuery(ctx.user, narrowed.assignedCsId, ctx.effectiveCurrencyCodes),
      );
    }),

  /**
   * Daily order volume (by `created_at`) plus delivered count (by `delivered_at`, DELIVERED only)
   * for the "View data in chart" trend on Marketing / CS / Logistics order lists. Mirrors the
   * same scoping filters as `statusCounts`.
   * Returns: [{ date: 'YYYY-MM-DD', orderCount, deliveredCount }] sorted ascending by date.
   */
  timeSeriesByCreated: authedProcedure
    .input(
      z
        .object({
          mediaBuyerId: z.string().uuid().optional(),
          assignedCsId: z.string().uuid().optional(),
          logisticsLocationId: z.string().uuid().optional(),
          status: z.string().optional(),
          statuses: z.array(z.enum([
            'UNPROCESSED',
            'CS_ASSIGNED',
            'CS_ENGAGED',
            'CONFIRMED',
            'CANCELLED',
            'AGENT_ASSIGNED',
            'DISPATCHED',
            'IN_TRANSIT',
            'DELIVERED',
            'PARTIALLY_DELIVERED',
            'RETURNED',
            'RESTOCKED',
            'WRITTEN_OFF',
            'REMITTED',
            'DELETED',
          ])).min(1).optional(),
          // Accept ISO datetime alongside date — see listOrdersSchema.
          startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/).optional(),
          endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const effectiveBranchId = orderListBranchIdOwnerAware(ctx.user, ctx.currentBranchId);
      const narrowed = await narrowOrdersAggregateFiltersForViewer(ctx, effectiveBranchId, {
        mediaBuyerId: input?.mediaBuyerId,
        assignedCsId: input?.assignedCsId,
        logisticsLocationId: input?.logisticsLocationId,
        statuses: input?.statuses,
        startDate: input?.startDate,
        endDate: input?.endDate,
        status: input?.status,
      });

      const filters = {
        mediaBuyerId: narrowed.mediaBuyerId,
        csCloserId: narrowed.assignedCsId,
        logisticsLocationId: narrowed.logisticsLocationId,
        status: narrowed.status,
        statuses: narrowed.statuses,
        supervisorScope: narrowed.supervisorScope,
      };
      // Marketing roles (HoM + MB) trend follows the marketing branch; everyone else the servicing branch.
      const tsBranchScope: 'servicing' | 'marketing' =
        ctx.user.role === 'HEAD_OF_MARKETING' || ctx.user.role === 'MEDIA_BUYER' ? 'marketing' : 'servicing';

      if (!ordersCacheService) {
        return getOrdersService().getOrdersTimeSeriesByCreated(
          narrowed.startDate,
          narrowed.endDate,
          effectiveBranchId,
          filters,
          tsBranchScope,
          ctx.effectiveBranchIds,
          ctx.effectiveCurrencyCodes,
        );
      }

      const key =
        'cache:orders:aggregates:timeSeriesByCreated:' +
        CacheService.hashInput({
          branchId: effectiveBranchId,
          viewerId: ctx.user.id,
          viewerRole: ctx.user.role,
          narrowed,
          tsBranchScope,
          effectiveBranchIds: ctx.effectiveBranchIds,
          effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
        });

      return ordersCacheService.getOrSet(key, ORDERS_AGG_TTL_SECONDS, () =>
        getOrdersService().getOrdersTimeSeriesByCreated(
          narrowed.startDate,
          narrowed.endDate,
          effectiveBranchId,
          filters,
          tsBranchScope,
          ctx.effectiveBranchIds,
          ctx.effectiveCurrencyCodes,
        ),
      );
    }),

  /**
   * Get Sales closer workloads — for dispatch dashboard.
   * Restricted to Head of CS and SuperAdmin.
   */
  csWorkloads: permissionProcedure('orders.csWorkloads').query(async ({ ctx }) => {
    return getOrdersService().getCSCloserWorkloads(ctx.currentBranchId, ctx.effectiveBranchIds, undefined, undefined, ctx.effectiveCurrencyCodes);
  }),

  /**
   * Pending orders + line items for one closer (Sales queue workload modal).
   */
  closerWorkloadOrders: permissionProcedure('orders.csWorkloads')
    .input(z.object({ agentId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      return getOrdersService().getCloserWorkloadOrdersWithItems(input.agentId, ctx.currentBranchId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
    }),

  /**
   * Get workload for the current Sales closer — for \"My Orders\" page.
   * Non–Sales closers receive null.
   */
  myCSWorkload: authedProcedure.query(async ({ ctx }) => {
    return getOrdersService().getMyCSWorkload(ctx.user);
  }),

  /**
   * Release expired order locks.
   * Can be called periodically or on-demand.
   */
  releaseExpiredLocks: permissionProcedure('orders.releaseLocks').mutation(async ({ ctx }) => {
    const res = await getOrdersService().releaseExpiredLocks(ctx.user?.id ?? null);
    // Locks live on the order row (`locked_by`, `locked_at`) and are part of
    // the cached payload — release applies across many rows so wipe wholesale.
    if (res.releasedCount > 0) {
      await invalidateAllOrderDetailCache();
    }
    return res;
  }),

  /**
   * Get inactive Sales closers (no action for > threshold minutes).
   * Used by Head of CS to monitor agent activity.
   */
  inactiveAgents: permissionProcedure('orders.inactiveAgents')
    .input(z.object({ thresholdMinutes: z.number().min(1).default(10) }).optional())
    .query(async ({ input, ctx }) => {
      return getOrdersService().getInactiveAgents(input?.thresholdMinutes ?? 10, ctx.currentBranchId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
    }),

  /**
   * Get Sales closer leaderboard — performance metrics for ranking.
   * Restricted to Head of CS, SuperAdmin, and CS_CLOSER (gamification).
   * period: 'this_month' (default) or 'all_time'
   */
  csLeaderboard: permissionProcedure('orders.csLeaderboard')
    .input(
      z.object({
        period: z.enum(['this_month', 'all_time']).optional().default('this_month'),
        startDate: dateOrDateTimeOptional,
        endDate: dateOrDateTimeOptional,
        /** Which closer accounts get a row. Default: active only. */
        staffStatus: staffStatusFilterSchema.optional(),
      }),
    )
    .query(async ({ input, ctx }) =>
      getOrdersService().getCSCloserLeaderboard(
        input.period ?? 'this_month',
        input.startDate,
        input.endDate,
        ctx.currentBranchId,
        ctx.effectiveBranchIds,
        undefined,
        ctx.effectiveCurrencyCodes,
        { staffStatus: input.staffStatus },
      ),
    ),

  /**
   * Single-request bundle for the `/admin/sales/orders` secondary fan-out.
   *
   * Replaces up to 7 parallel loader calls — `orders.statusCounts`,
   * `orders.myCSWorkload` (CS_CLOSER only), `orders.timeSeriesByCreated`,
   * `orders.scheduleCalendarHeat`, `products.list` (offline order modal),
   * `orders.csWorkloads` (HoCS / Admin column), `logistics.locationOptions`
   * (HoCS / Admin bulk allocate). Same fan-out, single HTTP round-trip and one
   * pass through auth + branch resolution.
   *
   * Permission gate matches the page (`orders.read`).
   */
  csOrdersPageBundle: permissionProcedure('orders.read')
    .input(
      z.object({
        // Counts scope (mirrors orders.statusCounts).
        countsAssignedCsId: z.string().uuid().optional(),
        countsStartDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/)
          .optional(),
        countsEndDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/)
          .optional(),
        // Trend scope (mirrors orders.timeSeriesByCreated). The trend chart can
        // additionally filter on `status` (e.g. delivered-only line).
        trendStatus: z.string().optional(),
        // Schedule heat — yearMonth is YYYY-MM.
        heatYearMonth: z.string().regex(/^\d{4}-\d{2}$/),
        heatStatus: z
          .enum([
            'UNPROCESSED',
            'CS_ASSIGNED',
            'CS_ENGAGED',
            'CONFIRMED',
            'CANCELLED',
            'AGENT_ASSIGNED',
            'DISPATCHED',
            'IN_TRANSIT',
            'DELIVERED',
            'PARTIALLY_DELIVERED',
            'RETURNED',
            'RESTOCKED',
            'WRITTEN_OFF',
            'REMITTED',
            'DELETED',
          ])
          .optional(),
        // Capability flags from the loader.
        isCSCloser: z.boolean().optional().default(false),
        showCSCloserColumn: z.boolean().optional().default(false),
        canCreateOffline: z.boolean().optional().default(false),
        // Cart abandonment moved to Follow-Up page only (CEO 2026-06-09).
        // Kept for backward compat with cached clients — always ignored now.
        includeCartAbandonment: z.boolean().optional().default(false),
        /** When set, scope status counts to this order source only. */
        orderSource: z.enum(['offline', 'edge-form', 'delivered_follow_up', 'offline_and_import', 'import', 'edge-form-and-import']).optional(),
        /** When set, scope to orders assigned to members of this team. */
        teamId: z.string().uuid().optional(),
        /** Multi-currency filter — mirror orders.list so the strip matches the table. */
        currencyCode: z.string().trim().toUpperCase().max(5).optional(),
        /** Which date countsStartDate/countsEndDate apply to (mirror orders.list `dateField`). */
        countsDateField: orderDateFieldSchema.optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = orderListBranchIdOwnerAware(ctx.user, ctx.currentBranchId);
      const scope = await narrowOrdersAggregateFiltersForViewer(ctx, branchId, {
        assignedCsId: input.countsAssignedCsId,
        startDate: input.countsStartDate,
        endDate: input.countsEndDate,
      });
      // CS_CLOSER self-query: drop the branch AND so aggregate counts match the
      // list's branch-OR-assignee expansion. See `aggregateBranchIdForCloserSelfQuery`.
      const aggregateBranchId = aggregateBranchIdForCloserSelfQuery(
        ctx.user,
        scope.assignedCsId,
        branchId,
      );
      // Keep the company bound even when the closer self-query drops the branch
      // (see `aggregateBranchIdForCloserSelfQuery`).
      const aggregateEffectiveBranchIds = ctx.effectiveBranchIds;
      // A closer always sees their own assigned orders, whatever the currency.
      const aggregateCurrencyCodes = currencyScopeForCloserSelfQuery(
        ctx.user,
        scope.assignedCsId,
        ctx.effectiveCurrencyCodes,
      );

      const trendFilters = {
        mediaBuyerId: scope.mediaBuyerId,
        csCloserId: scope.assignedCsId,
        supervisorScope: scope.supervisorScope,
        status: input.trendStatus,
      };
      // Marketing roles (HoM + MB) scope by the marketing branch; everyone else by the
      // CS servicing branch (matches the standalone statusCounts procedure).
      const bundleBranchScope: 'servicing' | 'marketing' =
        ctx.user.role === 'HEAD_OF_MARKETING' || ctx.user.role === 'MEDIA_BUYER' ? 'marketing' : 'servicing';

      const scheduleHeatInput =
        scope.supervisorScope != null
          ? {
              yearMonth: input.heatYearMonth,
              supervisorScope: scope.supervisorScope,
              status: input.heatStatus,
            }
          : {
              yearMonth: input.heatYearMonth,
              ...(scope.assignedCsId ? { assignedCsId: scope.assignedCsId } : {}),
              ...(scope.mediaBuyerId ? { mediaBuyerId: scope.mediaBuyerId } : {}),
              status: input.heatStatus,
            };

      // Resolve team filter → member IDs (outside fetchBundle so it's cached with the bundle)
      const bundleTeamMemberIds = input.teamId
        ? await getBranchTeamsService().listTeamMemberIds(input.teamId)
        : undefined;

      const fetchBundle = async () => {
        const [
        statusCounts,
        myWorkload,
        dailyCounts,
        scheduleHeat,
        csClosersForFilter,
        logisticsLocationsForBulk,
        productsForOfflineOrder,
        cartAbandonmentCount,
        supplementaryCounts,
        offlineStatusCounts,
        deliveredFollowUpStatusCounts,
        teamsForFilter,
      ] = await Promise.all([
        getOrdersService().getStatusCounts({
          mediaBuyerId: scope.mediaBuyerId,
          startDate: scope.startDate,
          endDate: scope.endDate,
          dateField: input.countsDateField, // mirror orders.list so strip == table
          assignedCsId: scope.assignedCsId,
          branchId: aggregateBranchId,
          supervisorScope: scope.supervisorScope,
          branchScope: bundleBranchScope,
          effectiveBranchIds: aggregateEffectiveBranchIds,
          isFollowUp: false, // matches orders.list default
          excludeOffline: input.orderSource === 'edge-form' ? true : input.orderSource === 'edge-form-and-import' ? 'include-imports' : undefined, // for edge-form / edge-form-and-import
          // Sub-funnel pages (offline, delivered_follow_up) use the old exclude logic;
          // the main Total strip uses onlyGraduateNonMarketing so non-marketing orders
          // only contribute their DELIVERED/REMITTED counts.
          excludeGraduated: input.orderSource && input.orderSource !== 'delivered_follow_up' ? true : undefined, // only for sub-funnels (not delivered_follow_up which uses onlyOffline scoping)
          excludeCartGraduated: input.orderSource && input.orderSource !== 'delivered_follow_up' ? (bundleBranchScope === 'servicing') : undefined, // only for sub-funnels
          onlyOffline: input.orderSource === 'offline' || input.orderSource === 'offline_and_import' ? true : input.orderSource === 'delivered_follow_up' ? 'delivered_follow_up' : undefined,
          teamMemberIds: bundleTeamMemberIds,
          onlyGraduateNonMarketing: !input.orderSource ? true : undefined, // Total strip only
          currencyCode: input.currencyCode, // mirror orders.list so strip == table
          effectiveCurrencyCodes: aggregateCurrencyCodes, // country data-scope (closer self-query: none)
        }),
        input.isCSCloser ? getOrdersService().getMyCSWorkload(ctx.user) : Promise.resolve(null),
        getOrdersService().getOrdersTimeSeriesByCreated(
          scope.startDate,
          scope.endDate,
          aggregateBranchId,
          trendFilters,
          bundleBranchScope,
          aggregateEffectiveBranchIds,
          aggregateCurrencyCodes,
        ),
        getOrdersService().scheduleCalendarHeat(scheduleHeatInput, aggregateBranchId, aggregateEffectiveBranchIds, aggregateCurrencyCodes),
        // csWorkloads requires `orders.csWorkloads` permission. Defense-in-depth
        // — bundle gate is `orders.read` so we re-check before exposing the
        // agent roster.
        input.showCSCloserColumn &&
        (ctx.user.permissions ?? []).includes('orders.csWorkloads')
          ? getOrdersService().getCSCloserWorkloads(branchId, ctx.effectiveBranchIds, undefined, undefined, ctx.effectiveCurrencyCodes)
          : Promise.resolve([]),
        input.showCSCloserColumn
          ? getLogisticsService().listLocationOptions({ status: 'ACTIVE', providerKind: 'THIRD_PARTY', groupId: ctx.activeGroupId, effectiveCurrencyCodes: ctx.effectiveCurrencyCodes })
          : Promise.resolve([]),
        input.canCreateOffline
          ? getProductsService().list(
              { page: 1, limit: 100, status: 'ACTIVE', sortBy: 'name', sortOrder: 'asc' },
              ctx.user.id,
              ctx.user.role,
              ctx.activeGroupId,
            )
          : Promise.resolve(null),
        getCartService().countAbandoned({
          mediaBuyerId: scope.mediaBuyerId,
          branchId: aggregateBranchId,
          effectiveBranchIds: aggregateEffectiveBranchIds,
          startDate: scope.startDate,
          endDate: scope.endDate,
        }),
        getOrdersService().getSupplementaryCounts(
          scope.mediaBuyerId,
          scope.startDate,
          scope.endDate,
          scope.assignedCsId,
          aggregateBranchId,
          scope.supervisorScope,
          bundleBranchScope,
          aggregateEffectiveBranchIds,
          undefined, // currencyCode
          ctx.effectiveCurrencyCodes,
        ),
        // Offline orders — separate funnel strip on HoCS/closer dashboards.
        getOrdersService().getStatusCounts({
          mediaBuyerId: scope.mediaBuyerId,
          startDate: scope.startDate,
          endDate: scope.endDate,
          assignedCsId: scope.assignedCsId,
          branchId: aggregateBranchId,
          supervisorScope: scope.supervisorScope,
          branchScope: bundleBranchScope,
          effectiveBranchIds: aggregateEffectiveBranchIds,
          isFollowUp: false,
          excludeOffline: false,
          excludeGraduated: false,
          excludeCartGraduated: false,
          onlyOffline: true,
          effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
        }),
        // Delivered follow-up orders — separate funnel strip.
        getOrdersService().getStatusCounts({
          mediaBuyerId: scope.mediaBuyerId,
          startDate: scope.startDate,
          endDate: scope.endDate,
          assignedCsId: scope.assignedCsId,
          branchId: aggregateBranchId,
          supervisorScope: scope.supervisorScope,
          branchScope: bundleBranchScope,
          effectiveBranchIds: aggregateEffectiveBranchIds,
          isFollowUp: false,
          excludeOffline: false,
          excludeGraduated: false,
          excludeCartGraduated: false,
          onlyOffline: 'delivered_follow_up', // onlyDeliveredFollowUp via string overload
          effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
        }),
        // Teams for the team filter dropdown
        branchId
          ? getBranchTeamsService().listTeamsForFilter(branchId, 'CS')
          : Promise.resolve([]),
      ]);

      return {
        statusCounts,
        myWorkload,
        dailyCounts,
        scheduleHeat,
        csClosersForFilter: (csClosersForFilter as Array<{ agentId: string; agentName: string }>).map(
          (w) => ({ agentId: w.agentId, agentName: w.agentName }),
        ),
        logisticsLocationsForBulk: (
          logisticsLocationsForBulk as Array<{ id: string; name: string; providerName: string | null }>
        ).map((loc) => ({
          id: loc.id,
          name: loc.name,
          providerName: loc.providerName ?? null,
        })),
        productsForOfflineOrder: productsForOfflineOrder?.products ?? [],
        cartAbandonmentCount: cartAbandonmentCount ?? 0,
        offlineCount: supplementaryCounts.offlineCount,
        deliveredFollowUpCount: supplementaryCounts.deliveredFollowUpCount,
        offlineStatusCounts: offlineStatusCounts ?? {},
        deliveredFollowUpStatusCounts: deliveredFollowUpStatusCounts ?? {},
        teamsForFilter: (teamsForFilter ?? []) as Array<{ id: string; name: string | null; department: string }>,
      };
      }; // end fetchBundle

      // Cache the bundle — same 15s TTL and `cache:orders:aggregates:*` namespace
      // as the list cache, so `invalidateOrdersAggregatesCache()` drops both.
      if (!ordersCacheService) {
        return fetchBundle();
      }
      const bundleCacheKey =
        'cache:orders:aggregates:csBundle:' +
        CacheService.hashInput({
          userId: ctx.user.id,
          branchId,
          scope,
          trendFilters,
          scheduleHeatInput,
          bundleBranchScope,
          isCSCloser: input.isCSCloser,
          showCSCloserColumn: input.showCSCloserColumn,
          canCreateOffline: input.canCreateOffline,
          includeCartAbandonment: input.includeCartAbandonment,
          effectiveBranchIds: ctx.effectiveBranchIds,
          // The bundle's counts are country-scoped: without this, the stat strip kept the
          // previous country's numbers for up to 15s after a country switch (list was right).
          effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
          orderSource: input.orderSource,
          teamId: input.teamId,
          countsDateField: input.countsDateField,
        });
      return ordersCacheService.getOrSet(bundleCacheKey, ORDERS_AGG_TTL_SECONDS, fetchBundle);
    }),

  /**
   * Single-request bundle for the `/admin/sales/team` page.
   *
   * Replaces 4 parallel loader calls — `users.listCSTeam`,
   * `orders.csWorkloads`, `orders.csLeaderboard`, `orders.inactiveAgents` — with
   * a single HTTP round-trip. The four service calls still run in parallel on
   * the API side. Permission gate matches the page (`cs.teamOverview`).
   */
  csTeamPageBundle: permissionProcedure('cs.teamOverview')
    .input(
      z.object({
        period: z.enum(['this_month', 'all_time']).optional().default('this_month'),
        startDate: dateOrDateTimeOptional,
        endDate: dateOrDateTimeOptional,
        inactiveThresholdMinutes: z.number().int().min(1).optional().default(10),
        /** Order category filter: funnel, offline, follow_up, cart, delivered_follow_up. */
        categories: z.array(z.enum(['funnel', 'offline', 'follow_up', 'cart', 'delivered_follow_up'])).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = ctx.currentBranchId;
      const eIds = ctx.effectiveBranchIds;
      const cats = input.categories?.length ? input.categories : undefined;

      // Resolve effective date range so supplementary counts (offline etc.) use
      // the same period as the leaderboard. Without this, `period: 'this_month'`
      // with no explicit dates left the offline count unfiltered (all-time).
      let effStart = input.startDate;
      let effEnd = input.endDate;
      if (!effStart && !effEnd && input.period === 'this_month') {
        const now = new Date();
        const y = now.getFullYear();
        const m = String(now.getMonth() + 1).padStart(2, '0');
        const d = String(now.getDate()).padStart(2, '0');
        effStart = `${y}-${m}-01`;
        effEnd = `${y}-${m}-${d}`;
      }

      // Closers the Assign lists hide (no grant for their branch's country).
      // Never fails the page: a warning that cannot load is just not shown.
      const countryGapsPromise = getUsersService()
        .listCloserCountryGaps(eIds)
        .catch(() => []);
      const [team, workloads, leaderboard, inactiveAgents, supplementary, funnelStatusCounts, offlineStatusCounts, totalOrdersStatusCounts, deliveredFollowUpStatusCounts, followUpCounts, cartCounts] = await Promise.all([
        getUsersService().listCSTeam(branchId, eIds),
        getOrdersService().getCSCloserWorkloads(branchId, eIds, undefined, cats, ctx.effectiveCurrencyCodes),
        // Per-closer totals use the CS dashboard TOTAL ORDERS definition
        // (follow-up + cart from their own tables), on this page's branch.
        getOrdersService().getCSCloserLeaderboard(
          input.period,
          input.startDate,
          input.endDate,
          branchId,
          eIds,
          cats,
          ctx.effectiveCurrencyCodes,
          // Every closer who worked in the period, active or not: the team
          // totals stay whole and the page filters rows by the Staff filter.
          { includePipelineTables: true, staffStatus: 'all' },
        ),
        getOrdersService().getInactiveAgents(input.inactiveThresholdMinutes, branchId, eIds, ctx.effectiveCurrencyCodes),
        getOrdersService().getSupplementaryCounts(
          undefined,
          effStart,
          effEnd,
          undefined,
          branchId,
          undefined,
          'servicing',
          ctx.effectiveBranchIds,
          undefined, // currencyCode
          ctx.effectiveCurrencyCodes,
        ),
        // Funnel: excludes offline, graduated follow-ups, and cart-graduated orders.
        // Matches Dashboard csStatusCounts (line 92 of dashboard.router.ts).
        getOrdersService().getStatusCounts({
          startDate: effStart,
          endDate: effEnd,
          branchId,
          branchScope: 'servicing',
          effectiveBranchIds: ctx.effectiveBranchIds,
          isFollowUp: false,
          excludeOffline: 'include-imports',
          excludeGraduated: true,
          excludeCartGraduated: true,
          effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
        }),
        // Offline orders — separate category on stat strip. Offline ONLY: imports
        // are already in the funnel count above ('include-imports'), and
        // onlyOffline: true (offline + import) counted every import twice in
        // TOTAL ORDERS (found by strip-table-parity.integration.spec.ts).
        getOrdersService().getStatusCounts({
          startDate: effStart,
          endDate: effEnd,
          branchId,
          branchScope: 'servicing',
          effectiveBranchIds: ctx.effectiveBranchIds,
          isFollowUp: false,
          excludeOffline: false,
          excludeGraduated: false,
          excludeCartGraduated: false,
          onlyOffline: 'offline',
          effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
        }),
        // Total orders: marketing orders at all statuses, non-marketing only at DELIVERED/REMITTED.
        // Prevents double-counting with follow-up/cart strips from their own tables.
        getOrdersService().getStatusCounts({
          startDate: effStart,
          endDate: effEnd,
          branchId,
          branchScope: 'servicing',
          effectiveBranchIds: ctx.effectiveBranchIds,
          onlyGraduateNonMarketing: true,
          effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
        }),
        // Delivered follow-up orders — separate category on stat strip.
        getOrdersService().getStatusCounts({
          startDate: effStart,
          endDate: effEnd,
          branchId,
          branchScope: 'servicing',
          effectiveBranchIds: ctx.effectiveBranchIds,
          isFollowUp: false,
          excludeOffline: false,
          excludeGraduated: false,
          excludeCartGraduated: false,
          onlyOffline: 'delivered_follow_up',
          effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
        }),
        // Follow-up and cart orders live in separate tables — fetch their counts
        // so the overview strip totals match the Dashboard's TotalOrdersStrip.
        getFollowUpConfigService().getFollowUpDashboardCounts({
          branchId: branchId ?? undefined,
          effectiveBranchIds: eIds,
          startDate: effStart,
          endDate: effEnd,
          effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
        }),
        getCartOrdersService().getStatusCounts(branchId, undefined, effStart, effEnd, eIds, undefined, undefined, 'servicing', undefined, undefined, ctx.effectiveCurrencyCodes),
      ]);

      // Derive category counts from status-count maps (same logic as Dashboard's TotalOrdersStrip).
      // Sum all statuses excluding DELETED/CANCELLED to get each category total.
      const sumExcludeDeleted = (sc: Record<string, number>) =>
        Object.entries(sc).filter(([k]) => k !== 'DELETED' && k !== 'CANCELLED').reduce((s, [, n]) => s + (n || 0), 0);

      const categoryCounts = {
        funnel: sumExcludeDeleted(funnelStatusCounts),
        offline: sumExcludeDeleted(offlineStatusCounts),
        followUp: 0, // follow-up orders come from separate table (followUpCounts)
        cart: 0, // cart orders come from separate table (cartCounts)
        deliveredFollowUp: sumExcludeDeleted(deliveredFollowUpStatusCounts),
      };

      // Total orders from the main orders table (onlyGraduateNonMarketing).
      // Follow-up and cart table counts are added client-side.
      const totalOrdersFromMainTable = sumExcludeDeleted(totalOrdersStatusCounts);

      // Cross-table delivered total — mirrors Dashboard TotalOrdersStrip.
      // Uses the same sources: main table (onlyGraduateNonMarketing) + follow-up + cart tables.
      const sumDelivered = (sc: Record<string, number>) =>
        (sc['DELIVERED'] ?? 0) + (sc['REMITTED'] ?? 0);
      const crossTableDeliveredTotal =
        sumDelivered(totalOrdersStatusCounts) +
        sumDelivered(followUpCounts) +
        sumDelivered(cartCounts);

      // Cross-table confirmed total — same approach.
      const sumConfirmed = (sc: Record<string, number>) =>
        (sc['CONFIRMED'] ?? 0) + (sc['AGENT_ASSIGNED'] ?? 0) +
        (sc['DISPATCHED'] ?? 0) + (sc['IN_TRANSIT'] ?? 0);
      const crossTableConfirmedTotal =
        sumConfirmed(totalOrdersStatusCounts) +
        sumConfirmed(followUpCounts) +
        sumConfirmed(cartCounts);

      const countryGaps = await countryGapsPromise;
      const canGrantCountry =
        ctx.user.role === 'SUPER_ADMIN' ||
        ctx.user.role === 'SUPPORT' ||
        (ctx.user.permissions ?? []).some(
          (p) => canonicalPermissionCode(p) === canonicalPermissionCode('users.update'),
        );

      return {
        team,
        workloads,
        leaderboard,
        inactiveAgents,
        countryGaps,
        canGrantCountry,
        offlineCount: supplementary.offlineCount,
        categoryCounts,
        totalOrdersFromMainTable,
        followUpCounts,
        cartCounts,
        crossTableDeliveredTotal,
        crossTableConfirmedTotal,
      };
    }),

  /**
   * Single-request bundle for the `/tpl` 3PL dashboard.
   *
   * Replaces 4 parallel loader calls — `orders.list`, `orders.statusCounts`,
   * `inventory.transfers`, `inventory.returnedOrders` — with one HTTP round-trip.
   * Same fan-out runs server-side via `Promise.all`. Permission gate is
   * `authedProcedure` because the page is reachable by any 3PL-side user; we
   * scope visibility through the location filter the same way the standalone
   * calls do.
   */
  tplDashboardBundle: authedProcedure
    .input(
      z.object({
        startDate: z.string().date().optional(),
        endDate: z.string().date().optional(),
        logisticsLocationId: z.string().uuid().optional(),
        recentLimit: z.number().int().min(1).max(50).default(8),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = orderListBranchId(ctx.user, ctx.currentBranchId);
      const locationFilter = input.logisticsLocationId;

      const listInput: Parameters<typeof OrdersService.prototype.list>[0] = {
        page: 1,
        limit: input.recentLimit,
        sortBy: 'preferredDeliveryDate',
        sortOrder: 'asc',
        ...(input.startDate && { startDate: input.startDate }),
        ...(input.endDate && { endDate: input.endDate }),
        ...(locationFilter && { logisticsLocationId: locationFilter }),
      };

      const [ordersResult, statusCounts, transfers, returnedOrders] =
        await Promise.all([
          getOrdersService().list(listInput, branchId, { ...buildOrdersListOpts(ctx.user, listInput), effectiveBranchIds: ctx.effectiveBranchIds, effectiveCurrencyCodes: ctx.effectiveCurrencyCodes }),
          getOrdersService().getStatusCounts({
            startDate: input.startDate,
            endDate: input.endDate,
            logisticsLocationId: locationFilter,
            branchId,
            branchScope: 'servicing',
            effectiveBranchIds: ctx.effectiveBranchIds,
            effectiveCurrencyCodes: ctx.effectiveCurrencyCodes, // multi-country data-scope (mirror the paired list above)
          }),
          getInventoryService().listTransfers(undefined, ctx.user, undefined, undefined, ctx.activeGroupId, ctx.effectiveCurrencyCodes),
          getInventoryService().listReturnedOrders(locationFilter, ctx.effectiveBranchIds),
        ]);

      const transferList = (transfers as unknown as { transfers: Array<{ transferStatus: string }> }).transfers ?? [];
      const inTransitTransfers = transferList.filter(
        (t) => t.transferStatus === 'IN_TRANSIT',
      ).length;

      type RecentOrder = {
        id: string;
        customerName: string;
        status: string;
        totalAmount: string | null;
        createdAt: string | Date;
        preferredDeliveryDate: string | Date | null;
      };
      const recentOrders = (ordersResult.orders as Array<RecentOrder>).map((o) => ({
        id: o.id,
        customerName: o.customerName,
        status: o.status,
        totalAmount: o.totalAmount,
        createdAt: o.createdAt,
        preferredDeliveryDate: o.preferredDeliveryDate,
      }));

      return {
        recentOrders,
        statusCounts,
        totalOrders: ordersResult.pagination?.total ?? 0,
        inTransitTransfers,
        returnsQueue: (returnedOrders as Array<unknown>).length,
      };
    }),

  /**
   * Single-request bundle for `/tpl/orders` (the 3PL Orders page).
   *
   * Replaces 3 parallel loader calls — `orders.list`, `orders.statusCounts`,
   * `logistics.listLocations` — with one HTTP round-trip. Same fan-out runs
   * server-side. Permission gate matches
   * the page (caller must hold `logistics.read` OR be a TPL_MANAGER).
   */
  tplOrdersPageBundle: authedProcedure
    .input(
      z.object({
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(LIST_PAGE_LIMIT_MAX).default(40),
        status: z
          .enum([
            'UNPROCESSED',
            'CS_ASSIGNED',
            'CS_ENGAGED',
            'CONFIRMED',
            'CANCELLED',
            'AGENT_ASSIGNED',
            'DISPATCHED',
            'IN_TRANSIT',
            'DELIVERED',
            'PARTIALLY_DELIVERED',
            'RETURNED',
            'RESTOCKED',
            'WRITTEN_OFF',
            'REMITTED',
            'DELETED',
          ])
          .optional(),
        statuses: z
          .array(
            z.enum([
              'UNPROCESSED',
              'CS_ASSIGNED',
              'CS_ENGAGED',
              'CONFIRMED',
              'CANCELLED',
              'AGENT_ASSIGNED',
              'DISPATCHED',
              'IN_TRANSIT',
              'DELIVERED',
              'PARTIALLY_DELIVERED',
              'RETURNED',
              'RESTOCKED',
              'WRITTEN_OFF',
              'REMITTED',
              'DELETED',
            ]),
          )
          .optional(),
        search: z.string().optional(),
        startDate: z.string().date().optional(),
        endDate: z.string().date().optional(),
        logisticsLocationId: z.string().uuid().optional(),
        /** Multi-currency filter — mirror the list so the strip matches the table. */
        currencyCode: z.string().trim().toUpperCase().max(5).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const perms = ctx.user.permissions ?? [];
      const isTplManager = ctx.user.role === 'TPL_MANAGER';
      if (
        !isAdminLevel(ctx.user) &&
        !isTplManager &&
        !perms.includes('logistics.read')
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'logistics.read required' });
      }

      const branchId = orderListBranchId(ctx.user, ctx.currentBranchId);

      const listInput: Parameters<typeof OrdersService.prototype.list>[0] = {
        page: input.page,
        limit: input.limit,
        sortBy: 'preferredDeliveryDate',
        sortOrder: 'asc',
        ...(input.status && { status: input.status }),
        ...(input.statuses?.length && { statuses: input.statuses }),
        ...(input.search && { search: input.search }),
        ...(input.startDate && { startDate: input.startDate }),
        ...(input.endDate && { endDate: input.endDate }),
        ...(input.logisticsLocationId && { logisticsLocationId: input.logisticsLocationId }),
        ...(input.currencyCode && { currencyCode: input.currencyCode }),
      };

      const [ordersResult, statusCounts, locationsResult] =
        await Promise.all([
          getOrdersService().list(listInput, branchId, { ...buildOrdersListOpts(ctx.user, listInput), effectiveBranchIds: ctx.effectiveBranchIds, effectiveCurrencyCodes: ctx.effectiveCurrencyCodes }),
          getOrdersService().getStatusCounts({
            startDate: input.startDate,
            endDate: input.endDate,
            logisticsLocationId: input.logisticsLocationId,
            branchId,
            statuses: input.statuses?.length ? input.statuses : undefined,
            branchScope: 'servicing',
            effectiveBranchIds: ctx.effectiveBranchIds,
            currencyCode: input.currencyCode, // strip mirrors the list's currency filter
            effectiveCurrencyCodes: ctx.effectiveCurrencyCodes, // multi-country data-scope (mirror the paired list above)
          }),
          getLogisticsService().listLocations(
            { page: 1, limit: 20, status: 'ACTIVE' },
            ctx.activeGroupId,
            ctx.effectiveBranchIds,
            ctx.effectiveCurrencyCodes,
          ),
        ]);

      return {
        orders: ordersResult.orders,
        pagination: ordersResult.pagination,
        statusCounts,
        locations: (locationsResult as { locations?: unknown[] }).locations ?? [],
        riders: [],
      };
    }),

  // ── Manual Call (Relaxed Mode) ──────────────────────────────────

  /**
   * Reveal the customer phone number for manual calling.
   * Only works when Strict Data Mode is OFF.
   * Logs an audit record and returns the raw phone number.
   */
  revealPhoneForManualCall: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(z.object({ orderId: z.string().uuid(), branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().revealPhoneForManualCall(input.orderId, ctx.user);
      // May have transitioned UNPROCESSED → CS_ENGAGED inside the service; the
      // cached payload's status / engagement timestamps are now stale.
      await invalidateOrderDetailCache(input.orderId);
      return res;
    }),

  /**
   * Read-only phone lookup — loaded with the order detail page so the Call
   * Customer modal can copy/dial without a separate reveal fetch.
   */
  getCallablePhone: authedProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      return getOrdersService().getCallablePhoneForViewer(input.orderId, ctx.user);
    }),

  // ── VOIP Procedures ────────────────────────────────────────────

  /**
   * Initiate a VOIP call for an order.
   * Agent must be assigned to the order (or HEAD_OF_CS / SUPER_ADMIN).
   * If the order is UNPROCESSED or CS_ASSIGNED, it is transitioned to CS_ENGAGED first, then the call is initiated.
   */
  initiateCall: authedProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const order = await getOrdersService().getById(input.orderId);
      if (order.status === 'UNPROCESSED' || order.status === 'CS_ASSIGNED') {
        await getOrdersService().transition(
          { orderId: input.orderId, newStatus: 'CS_ENGAGED' },
          ctx.user,
        );
      }
      const res = await getVoipService().initiateCall(input.orderId, ctx.user);
      // A new call_log row may exist (and the order may have transitioned).
      // Both are part of the cached payload — drop it.
      await invalidateOrderDetailCache(input.orderId);
      return res;
    }),

  /**
   * Get all call logs for a specific order.
   */
  getCallLogs: authedProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      return getVoipService().getCallLogsForOrder(input.orderId);
    }),

  /**
   * Get the latest (most recent) call for an order.
   */
  latestCall: authedProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      return getVoipService().getLatestCallForOrder(input.orderId);
    }),

  // ── Callback Reschedule Queue ─────────────────────────────

  /**
   * Schedule a callback for an order after "No Answer".
   */
  scheduleCallback: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(
      z.object({
        orderId: z.string().uuid(),
        delayMinutes: z.number().int().min(5).max(10080).optional(), // 5 min to 7 days
        notes: z.string().max(500).optional(),
        branchId: z.string().uuid().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().scheduleCallback(input.orderId, ctx.user, {
        delayMinutes: input.delayMinutes,
        notes: input.notes,
      });
      // Callback timestamps + status may have changed on the order row.
      await invalidateOrderDetailCache(input.orderId);
      return res;
    }),

  /**
   * Get orders due for callback (scheduled time has passed).
   */
  callbackQueue: permissionProcedure('orders.callbackQueue').query(async () => {
    return getOrdersService().getCallbackQueue();
  }),

  /**
   * Get all scheduled callbacks (including future).
   */
  scheduledCallbacks: permissionProcedure('orders.scheduledCallbacks').query(async ({ ctx }) => {
    return getOrdersService().getScheduledCallbacks(ctx.currentBranchId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
  }),

  // ── Duplicate Order Management ────────────────────────────

  /**
   * Get flagged duplicate orders for review.
   */
  flaggedDuplicates: permissionProcedure('orders.flaggedDuplicates').query(async ({ ctx }) => {
    return getOrdersService().getFlaggedDuplicates(ctx.currentBranchId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
  }),

  /** Raw phones for a duplicate pair — used by the comparison modal on the order detail page. */
  getDuplicateComparisonPhones: permissionProcedure('orders.flaggedDuplicates')
    .input(z.object({ orderId: z.string().uuid(), originalOrderId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      await Promise.all([
        getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds),
        getOrdersService().assertOrderInCompanyScope(input.originalOrderId, ctx.effectiveBranchIds),
      ]);
      return getOrdersService().getDuplicateComparisonPhones(input.orderId, input.originalOrderId);
    }),

  /**
   * Merge a duplicate order into the original.
   */
  mergeDuplicate: permissionProcedure('orders.mergeDuplicate')
    .meta({ branchScopedMutation: true })
    .input(
      z.object({
        duplicateId: z.string().uuid(),
        originalId: z.string().uuid(),
        branchId: z.string().uuid().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await Promise.all([
        getOrdersService().assertOrderInCompanyScope(input.duplicateId, ctx.effectiveBranchIds),
        getOrdersService().assertOrderInCompanyScope(input.originalId, ctx.effectiveBranchIds),
      ]);
      const res = await getOrdersService().mergeDuplicate(input.duplicateId, input.originalId, ctx.user);
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCache(input.duplicateId),
        invalidateOrderDetailCache(input.originalId),
      ]);
      return res;
    }),

  /**
   * Dismiss a flagged duplicate — mark as legitimate order.
   */
  dismissDuplicate: permissionProcedure('orders.dismissDuplicate')
    .meta({ branchScopedMutation: true })
    .input(z.object({ orderId: z.string().uuid(), branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().dismissDuplicate(input.orderId, ctx.user);
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCache(input.orderId),
      ]);
      return res;
    }),

  // ── Bulk Order Actions ─────────────────────────────────

  /**
   * Bulk transition multiple orders to a new status.
   * Each order validated individually — partial success allowed.
   */
  bulkTransition: permissionProcedure('orders.bulkTransition')
    .meta({ branchScopedMutation: true })
    .input(
      z.object({
        orderIds: z.array(z.string().uuid()).min(1).max(2000),
        newStatus: z.string(),
        metadata: z.record(z.unknown()).optional(),
        branchId: z.string().uuid().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const res = await getOrdersService().bulkTransition(
        input.orderIds,
        input.newStatus,
        input.metadata,
        ctx.user,
        ctx.effectiveBranchIds,
      );
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCacheMany(input.orderIds),
      ]);
      return res;
    }),

  /**
   * Move orders to a different branch. Resets to UNPROCESSED, clears CS assignment.
   * MB credit kept. HoCS + Admin only.
   */
  moveOrdersToBranch: authedProcedure
    .input(
      z.object({
        orderIds: z.array(z.string().uuid()).min(1).max(100),
        targetBranchId: z.string().uuid(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (
        !isAdminLevel(ctx.user) &&
        ctx.user.role !== 'HEAD_OF_CS'
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only Admin or Head of CS can move orders between branches' });
      }
      if (
        ctx.effectiveBranchIds != null &&
        !ctx.effectiveBranchIds.includes(input.targetBranchId)
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'That branch is not in your company.' });
      }
      await getOrdersService().assertOrdersInCompanyScope(input.orderIds, ctx.effectiveBranchIds);
      const res = await getOrdersService().moveOrdersToBranch(
        input.orderIds,
        input.targetBranchId,
        ctx.user,
      );
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCacheMany(input.orderIds),
      ]);
      return res;
    }),

  /**
   * Follow-up reassign: move closed orders to a new branch for re-engagement.
   * Clears MB credit, resets to UNPROCESSED. Permission-gated: orders.followUp.
   */
  followUpReassign: permissionProcedure('orders.followUp')
    .input(
      z.object({
        orderIds: z.array(z.string().uuid()).min(1).max(100),
        targetBranchId: z.string().uuid(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (
        ctx.effectiveBranchIds != null &&
        !ctx.effectiveBranchIds.includes(input.targetBranchId)
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'That branch is not in your company.' });
      }
      await getOrdersService().assertOrdersInCompanyScope(input.orderIds, ctx.effectiveBranchIds);
      const res = await getOrdersService().moveOrdersToBranch(
        input.orderIds,
        input.targetBranchId,
        ctx.user,
        { clearMediaBuyer: true },
      );
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCacheMany(input.orderIds),
      ]);
      return res;
    }),

  /** Reopen closed/stuck orders for follow-up — resets to UNPROCESSED, optional branch move. */
  reopenForFollowUp: permissionProcedure('orders.followUp')
    .input(
      z.object({
        orderIds: z.array(z.string().uuid()).min(1).max(2000),
        targetBranchId: z.string().uuid().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      if (
        input.targetBranchId &&
        ctx.effectiveBranchIds != null &&
        !ctx.effectiveBranchIds.includes(input.targetBranchId)
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'That branch is not in your company.' });
      }
      await getOrdersService().assertOrdersInCompanyScope(input.orderIds, ctx.effectiveBranchIds);
      const res = await getOrdersService().reopenForFollowUp(
        input.orderIds,
        ctx.user,
        { targetBranchId: input.targetBranchId },
      );
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCacheMany(input.orderIds),
      ]);
      return res;
    }),

  /**
   * Bulk assign multiple orders to a Sales closer (same gates as assignToCS).
   */
  bulkAssignToCS: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(
      z
        .object({
          orderIds: z.array(z.string().uuid()).min(1).max(2000),
          csCloserId: z.string().uuid().optional(),
          csCloserIds: z.array(z.string().uuid()).min(1).max(50).optional(),
          branchId: z.string().uuid().optional(),
          reason: z.string().max(500).optional(),
        })
        .superRefine((val, ctx) => {
          const fromMulti = val.csCloserIds && val.csCloserIds.length > 0;
          const fromSingle = Boolean(val.csCloserId);
          if (!fromMulti && !fromSingle) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: 'Provide csCloserId or csCloserIds',
              path: ['csCloserId'],
            });
          }
          if (fromMulti && fromSingle) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: 'Use either csCloserId or csCloserIds, not both',
              path: ['csCloserIds'],
            });
          }
        }),
    )
    .mutation(async ({ input, ctx }) => {
      const csCloserIds =
        input.csCloserIds && input.csCloserIds.length > 0
          ? input.csCloserIds
          : input.csCloserId
            ? [input.csCloserId]
            : [];
      await getOrdersService().assertOrdersInCompanyScope(input.orderIds, ctx.effectiveBranchIds);
      const res = await getOrdersService().bulkAssignToCS(input.orderIds, csCloserIds, ctx.user, { reason: input.reason });
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCacheMany(input.orderIds),
      ]);
      const countryAccessWarning = await getOrdersService().closerCountryAccessWarning(input.orderIds);
      return { ...res, countryAccessWarning };
    }),

  // ── Order Timeline ─────────────────────────────────────

  /**
   * Get the timeline of events for a specific order.
   * Role-filtered: Sales closers only see CS-relevant events; Logistics only see logistics events; etc.
   * Requires orders.read or marketing.orders permission.
   */
  /** Details behind the red "Typed in" tag on Marketing Orders (counts only, no phones). Admin / Support only. */
  typedInDetails: authedProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      // Internal tracking: Admin / Support only (owner 2026-12-14).
      if (!isAdminLevel(ctx.user)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Only Admin and Support can see this.' });
      }
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      return getOrdersService().getTypedInDetails(input.orderId);
    }),

  getTimeline: authedProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      return getOrdersService().getOrderTimeline(input.orderId, ctx.user);
    }),

  /**
   * Append a manual CS note to the order timeline (no status change).
   */
  addCsOrderComment: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(
      z.object({
        orderId: z.string().uuid(),
        comment: z.string().min(1).max(2000),
        branchId: z.string().uuid().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, ...rest } = input;
      await getOrdersService().assertOrderInCompanyScope(rest.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().addCsOrderComment(rest.orderId, ctx.user, {
        comment: rest.comment,
      });
      await invalidateOrderDetailCache(input.orderId);
      return res;
    }),

  /**
   * Finance refunds an online (Paystack) payment in full. Gate in the service.
   */
  refundOnlinePayment: authedProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().refundOnlinePayment(input.orderId, ctx.user);
      await invalidateOrderDetailCache(input.orderId);
      return res;
    }),

  /**
   * Clear the "Check price" flag once CS has agreed the price with the customer.
   * The order cannot be confirmed while the flag is set.
   */
  clearOfferCheck: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(
      z.object({
        orderId: z.string().uuid(),
        note: z.string().min(1).max(500),
        branchId: z.string().uuid().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().clearOfferCheck(input.orderId, ctx.user, { note: input.note });
      await invalidateOrderDetailCache(input.orderId);
      return res;
    }),

  /**
   * Clear "Already a cart order" once CS has checked with the customer that they
   * want this order as well. The order cannot be confirmed while it is set.
   */
  clearCartOrderCheck: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(
      z.object({
        orderId: z.string().uuid(),
        note: z.string().min(1).max(500),
        branchId: z.string().uuid().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().clearCartOrderCheck(input.orderId, ctx.user, { note: input.note });
      await Promise.all([invalidateOrderDetailCache(input.orderId), invalidateOrdersAggregatesCache()]);
      return res;
    }),

  // ── Claim Mode ────────────────────────────────────────

  /**
   * Get the claim queue — UNPROCESSED orders available for Sales closers to claim.
   * Only relevant when CS_DISPATCH_STRATEGY = 'claim'.
   */
  claimQueue: permissionProcedure('orders.read')
    .query(async ({ ctx }) => {
      return getOrdersService().getClaimQueue(ctx.currentBranchId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
    }),

  /**
   * Claim an order from the claim queue. Atomic — only one agent can claim at a time.
   */
  claimOrder: permissionProcedure('orders.read')
    .meta({ branchScopedMutation: true })
    .input(z.object({ orderId: z.string().uuid(), branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      await getOrdersService().assertOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const res = await getOrdersService().claimOrder(input.orderId, ctx.user);
      // Claim assigns the order + transitions UNPROCESSED → CS_ENGAGED — both
      // status and assignedCsId fields in the cached payload need refreshing.
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCache(input.orderId),
      ]);
      return res;
    }),

  // ── CS order routing (auto-dispatch pools) ─────────────

  listCsRoutingRules: permissionProcedure('orders.routing')
    .input(listCsRoutingRulesSchema)
    .query(async ({ input, ctx }) => {
      assertCsRoutingBranchAccess(ctx.user, input.ownerBranchId);
      return getCsOrderRoutingService().listRules(input.ownerBranchId);
    }),

  createCsRoutingRule: permissionProcedure('orders.routing')
    .input(createCsRoutingRuleSchema)
    .mutation(async ({ input, ctx }) => {
      return getCsOrderRoutingService().createRule(ctx.user, input);
    }),

  updateCsRoutingRule: permissionProcedure('orders.routing')
    .input(updateCsRoutingRuleSchema)
    .mutation(async ({ input, ctx }) => {
      return getCsOrderRoutingService().updateRule(ctx.user, input);
    }),

  deleteCsRoutingRule: permissionProcedure('orders.routing')
    .input(deleteCsRoutingRuleSchema)
    .mutation(async ({ input, ctx }) => {
      return getCsOrderRoutingService().deleteRule(ctx.user, input.ruleId);
    }),

  getCsRoutingBranchSettings: permissionProcedure('orders.routing')
    .input(getCsRoutingBranchSettingsSchema)
    .query(async ({ input, ctx }) => {
      assertCsRoutingBranchAccess(ctx.user, input.ownerBranchId);
      const relationshipMode = await getCsOrderRoutingService().getRelationshipMode(input.ownerBranchId);
      return { relationshipMode };
    }),

  setCsRoutingRelationshipMode: permissionProcedure('orders.routing')
    .input(setCsRoutingRelationshipModeSchema)
    .mutation(async ({ input, ctx }) => {
      return getCsOrderRoutingService().setRelationshipMode(
        ctx.user,
        input.ownerBranchId,
        input.relationshipMode,
      );
    }),

  /**
   * Manually purge test orders (customer name starts with "test").
   * Admin, HoM, and marketing team supervisors. Always runs armed.
   */
  purgeTestOrders: authedProcedure.mutation(async ({ ctx }) => {
    const allowed =
      isAdminLevel(ctx.user) ||
      ctx.user.role === 'HEAD_OF_MARKETING' ||
      ctx.user.isMarketingTeamSupervisorOnActiveBranch === true;
    if (!allowed) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Not authorized to purge test orders' });
    }
    if (!testOrderPurgeInstance) {
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'TestOrderPurgeService not initialized' });
    }
    // Manual trigger — scan every order (not just the cron's 48h window).
    return testOrderPurgeInstance.purgeTestOrders(true);
  }),

  // ── Follow-Up Batches ──────────────────────────────────────

  createFollowUpBatch: permissionProcedure('orders.followUp')
    .input(
      z.object({
        name: z.string().min(1).max(200),
        source: z.enum(['orders', 'carts']),
        branchId: z.string().uuid().optional(),
        groupId: z.string().uuid().optional(),
        assignmentMode: z.enum(['EQUAL', 'MANUAL']).default('MANUAL'),
        items: z.array(z.object({
          orderId: z.string().uuid(),
          originalStatus: z.string(),
        })).min(1).max(2000),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      // Batch items are `orders` rows chosen by the client — verify each is in
      // the caller's company before it is pulled into a follow-up batch.
      await Promise.all(
        input.items.map((it) =>
          getOrdersService().assertOrderInCompanyScope(it.orderId, ctx.effectiveBranchIds),
        ),
      );
      return getOrdersService().createFollowUpBatch({
        ...input,
        createdById: ctx.user.id,
      });
    }),

  listFollowUpBatches: permissionProcedure('orders.followUp')
    .input(z.object({
      page: z.number().int().min(1).default(1),
      limit: z.number().int().min(1).max(100).default(20),
      startDate: z.string().optional(),
      endDate: z.string().optional(),
    }))
    .query(async ({ input, ctx }) => {
      return getOrdersService().listFollowUpBatches(input, ctx.effectiveBranchIds);
    }),

  getFollowUpBatchDetail: permissionProcedure('orders.followUp')
    .input(z.object({ batchId: z.string().uuid() }))
    .query(async ({ input }) => {
      return getOrdersService().getFollowUpBatchDetail(input.batchId);
    }),

  nextFollowUpBatchName: permissionProcedure('orders.followUp')
    .query(async () => {
      return getOrdersService().nextFollowUpBatchName();
    }),

  deleteFollowUpBatch: permissionProcedure('orders.followUp')
    .input(z.object({ batchId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      const result = await getOrdersService().deleteFollowUpBatch(input.batchId, ctx.user);
      await invalidateOrdersAggregatesCache();
      return result;
    }),

  // ── Follow-Up Groups ──────────────────────────────────────

  createFollowUpGroup: permissionProcedure('orders.followUp')
    .input(z.object({
      name: z.string().min(1).max(200),
      memberIds: z.array(z.string().uuid()).min(1).max(100),
    }))
    .mutation(async ({ input, ctx }) => {
      return getOrdersService().createFollowUpGroup({
        ...input,
        createdById: ctx.user.id,
      });
    }),

  updateFollowUpGroup: permissionProcedure('orders.followUp')
    .input(z.object({
      groupId: z.string().uuid(),
      name: z.string().min(1).max(200).optional(),
      memberIds: z.array(z.string().uuid()).max(100).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return getOrdersService().updateFollowUpGroup(input.groupId, {
        name: input.name,
        memberIds: input.memberIds,
      }, ctx.user);
    }),

  deleteFollowUpGroup: permissionProcedure('orders.followUp')
    .input(z.object({
      groupId: z.string().uuid(),
      transferToBranchId: z.string().uuid().optional(),
      transferToGroupId: z.string().uuid().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      return getOrdersService().deleteFollowUpGroup(input.groupId, {
        branchId: input.transferToBranchId,
        groupId: input.transferToGroupId,
      }, ctx.user);
    }),

  listFollowUpGroups: permissionProcedure('orders.followUp')
    .query(async ({ ctx }) => {
      return getOrdersService().listFollowUpGroups(ctx.effectiveBranchIds);
    }),

  getFollowUpGroup: permissionProcedure('orders.followUp')
    .input(z.object({ groupId: z.string().uuid() }))
    .query(async ({ input }) => {
      return getOrdersService().getFollowUpGroup(input.groupId);
    }),

  assignBatchItem: permissionProcedure('orders.followUp')
    .input(z.object({
      batchItemId: z.string().uuid(),
      csCloserId: z.string().uuid(),
    }))
    .mutation(async ({ input, ctx }) => {
      return getOrdersService().assignBatchItem(input.batchItemId, input.csCloserId, ctx.user);
    }),

  bulkAssignBatchItems: permissionProcedure('orders.followUp')
    .input(z.object({
      itemIds: z.array(z.string().uuid()).min(1).max(2000),
      csCloserIds: z.array(z.string().uuid()).min(1).max(50),
    }))
    .mutation(async ({ input, ctx }) => {
      return getOrdersService().bulkAssignBatchItems(input.itemIds, input.csCloserIds, ctx.user);
    }),

  // ── Follow-Up Config (Admin only) ─────────────────────────────────

  followUpConfigListRules: permissionProcedure('orders.followUpConfig')
    .input(listFollowUpRulesSchema)
    .query(async ({ input, ctx }) => {
      return getFollowUpConfigService().listRules(input.enabledOnly, ctx.effectiveBranchIds);
    }),

  followUpConfigCreateRule: permissionProcedure('orders.followUpConfig')
    .input(createFollowUpRuleSchema)
    .mutation(async ({ input, ctx }) => {
      return getFollowUpConfigService().createRule(ctx.user, input);
    }),

  followUpConfigUpdateRule: permissionProcedure('orders.followUpConfig')
    .input(updateFollowUpRuleSchema)
    .mutation(async ({ input, ctx }) => {
      return getFollowUpConfigService().updateRule(ctx.user, input);
    }),

  followUpConfigDeleteRule: permissionProcedure('orders.followUpConfig')
    .input(deleteFollowUpRuleSchema)
    .mutation(async ({ input, ctx }) => {
      return getFollowUpConfigService().deleteRule(ctx.user, input.ruleId);
    }),

  followUpConfigDryRun: permissionProcedure('orders.followUpConfig')
    .query(async () => {
      return getFollowUpConfigService().dryRunSync();
    }),

  followUpConfigSyncNow: permissionProcedure('orders.followUpConfig')
    .mutation(async ({ ctx }) => {
      return getFollowUpConfigService().runSync('manual', ctx.user.id);
    }),

  followUpConfigListSyncLogs: permissionProcedure('orders.followUpConfig')
    .input(listFollowUpSyncLogsSchema)
    .query(async ({ input }) => {
      return getFollowUpConfigService().listSyncLogs(input.page, input.limit);
    }),

  /** Get current sync progress (Redis-backed, survives page refresh). Returns null if no sync running. */
  followUpConfigSyncStatus: permissionProcedure('orders.followUpConfig')
    .query(async () => {
      return getFollowUpConfigService().getSyncProgress();
    }),

  /** Redistribute unprocessed follow-up orders from a branch to remaining active branches. */
  followUpConfigRedistribute: permissionProcedure('orders.followUpConfig')
    .input(z.object({ branchId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      if (
        ctx.effectiveBranchIds != null &&
        !ctx.effectiveBranchIds.includes(input.branchId)
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'That branch is not in your company.' });
      }
      const moved = await getFollowUpConfigService().redistributeFromBranch(input.branchId, ctx.user);
      return { moved };
    }),

  transferFollowUpOrder: permissionProcedure('orders.followUp')
    .input(z.object({ orderId: z.string().uuid(), targetBranchId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      if (
        ctx.effectiveBranchIds != null &&
        !ctx.effectiveBranchIds.includes(input.targetBranchId)
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'That branch is not in your company.' });
      }
      await getFollowUpConfigService().assertFollowUpOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      return getFollowUpConfigService().transferFollowUpOrder(input.orderId, input.targetBranchId, ctx.user);
    }),

  bulkTransferFollowUpOrders: permissionProcedure('orders.followUp')
    .input(z.object({ orderIds: z.array(z.string().uuid()).min(1).max(2000), targetBranchId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      if (
        ctx.effectiveBranchIds != null &&
        !ctx.effectiveBranchIds.includes(input.targetBranchId)
      ) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'That branch is not in your company.' });
      }
      await getFollowUpConfigService().assertFollowUpOrdersInCompanyScope(input.orderIds, ctx.effectiveBranchIds);
      return getFollowUpConfigService().bulkTransferFollowUpOrders(input.orderIds, input.targetBranchId, ctx.user);
    }),

  bulkTransitionFollowUpOrders: permissionProcedure('orders.followUp')
    .input(z.object({
      orderIds: z.array(z.string().uuid()).min(1).max(2000),
      newStatus: z.string(),
      note: z.string().optional(),
      metadata: z.record(z.unknown()).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      await getFollowUpConfigService().assertFollowUpOrdersInCompanyScope(input.orderIds, ctx.effectiveBranchIds);
      const result = await getFollowUpConfigService().bulkTransitionFollowUpOrders(
        input.orderIds, input.newStatus, ctx.user, input.note, input.metadata,
      );
      // Auto-generate invoices for orders that transitioned to CONFIRMED
      if (input.newStatus === 'CONFIRMED' && result.succeededIds.length > 0) {
        for (const orderId of result.succeededIds) {
          try {
            const fuDetail = await getFollowUpConfigService().getFollowUpOrderDetail(orderId);
            await getFinanceService().ensureInvoiceForOrder({
              order: {
                id: fuDetail.id,
                confirmedAt: fuDetail.confirmedAt ?? new Date(),
                customerName: fuDetail.customerName,
                customerAddress: fuDetail.customerAddress ?? null,
                orderItems: fuDetail.items.map((it: { quantity: number; unitPrice: string; productName?: string | null; productId: string }) => ({
                  quantity: it.quantity, unitPrice: it.unitPrice, productName: it.productName ?? null, productId: it.productId,
                })),
              },
              actorId: ctx.user.id,
            });
          } catch { /* non-critical */ }
        }
      }
      return { succeeded: result.succeeded, failed: result.failed, total: result.total };
    }),

  unfreezeOrder: permissionProcedure('orders.freeze')
    .input(z.object({ orderId: z.string().uuid(), reason: z.string().optional() }))
    .mutation(async ({ input, ctx }) => {
      await getFollowUpConfigService().assertFollowUpOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      return getFollowUpConfigService().unfreezeOrder(input.orderId, ctx.user, input.reason);
    }),

  /**
   * Bulk freeze orders — blocks all status transitions, assignments, and edits.
   * CEO directive 2026-06-23: permission-based, CS group, SuperAdmin default.
   */
  bulkFreezeOrders: permissionProcedure('orders.freeze')
    .input(z.object({
      orderIds: z.array(z.string().uuid()).min(1).max(2000),
      reason: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      await getFollowUpConfigService().assertFollowUpOrdersInCompanyScope(input.orderIds, ctx.effectiveBranchIds);
      const res = await getFollowUpConfigService().bulkFreezeOrders(input.orderIds, ctx.user, input.reason);
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCacheMany(input.orderIds),
      ]);
      return res;
    }),

  /**
   * Bulk unfreeze orders — clears frozen flag; follow-up copies continue independently.
   * CEO directive 2026-06-23.
   */
  bulkUnfreezeOrders: permissionProcedure('orders.freeze')
    .input(z.object({
      orderIds: z.array(z.string().uuid()).min(1).max(2000),
      reason: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      await getFollowUpConfigService().assertFollowUpOrdersInCompanyScope(input.orderIds, ctx.effectiveBranchIds);
      const res = await getFollowUpConfigService().bulkUnfreezeOrders(input.orderIds, ctx.user, input.reason);
      await Promise.all([
        invalidateOrdersAggregatesCache(),
        invalidateOrderDetailCacheMany(input.orderIds),
      ]);
      return res;
    }),

  /** Branches with an active CS department — for follow-up config dropdowns. */
  listActiveCsBranches: permissionProcedure('orders.followUp')
    .query(async ({ ctx }) => {
      return getFollowUpConfigService().listActiveCsBranches(ctx.effectiveBranchIds);
    }),

  // ── Follow-Up Branches Summary ─────────────────────────────────────

  listFollowUpBranches: permissionProcedure('orders.followUp')
    .input(z.object({ startDate: z.string().optional(), endDate: z.string().optional(), branchId: z.string().uuid().optional() }))
    .query(async ({ input, ctx }) => {
      return getFollowUpConfigService().listFollowUpBranches({
        ...input,
        branchId: input.branchId ?? ctx.currentBranchId ?? undefined,
        effectiveBranchIds: ctx.effectiveBranchIds,
      });
    }),

  // ── Follow-Up Orders (HoCS + Closer) ──────────────────────────────

  followUpOrdersList: permissionProcedure('orders.followUp')
    .input(listFollowUpOrdersSchema)
    .query(async ({ input, ctx }) => {
      const viewerCloserId = ctx.user.role === 'CS_CLOSER' ? ctx.user.id : null;
      return getFollowUpConfigService().listFollowUpOrders(input, ctx.currentBranchId, ctx.effectiveBranchIds, viewerCloserId, { effectiveCurrencyCodes: ctx.effectiveCurrencyCodes });
    }),

  followUpOrdersStatusCounts: permissionProcedure('orders.followUp')
    .input(z.object({
      branchId: z.string().uuid().optional(),
      startDate: z.string().optional(),
      endDate: z.string().optional(),
      assignedCsId: z.string().uuid().optional(),
      /** Multi-currency filter — mirror the list so the strip matches the table. */
      currencyCode: z.string().trim().toUpperCase().max(5).optional(),
    }).optional().default({}))
    .query(async ({ input, ctx }) => {
      const assignedCsId = input.assignedCsId ?? (ctx.user?.role === 'CS_CLOSER' ? ctx.user.id : null);
      const branchId = input.branchId ?? ctx.currentBranchId ?? undefined;
      const viewerCloserId = ctx.user?.role === 'CS_CLOSER' ? ctx.user.id : null;
      return getFollowUpConfigService().getFollowUpOrderStatusCounts(branchId, assignedCsId, input.startDate, input.endDate, ctx.effectiveBranchIds, viewerCloserId, input.currencyCode, ctx.effectiveCurrencyCodes);
    }),

  /** Lightweight follow-up counts for dashboard stat strips (assigned + delivered). */
  followUpDashboardCounts: authedProcedure
    .input(z.object({ startDate: z.string().optional(), endDate: z.string().optional() }).optional())
    .query(async ({ input, ctx }) => {
      const role = ctx.user.role;
      const isCloser = role === 'CS_CLOSER';
      return getFollowUpConfigService().getFollowUpDashboardCounts({
        assignedCsId: isCloser ? ctx.user.id : undefined,
        branchId: ctx.currentBranchId ?? undefined,
        effectiveBranchIds: ctx.effectiveBranchIds,
        startDate: input?.startDate,
        endDate: input?.endDate,
        viewerCloserId: isCloser ? ctx.user.id : null,
        effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
      });
    }),

  followUpOrdersUpdate: permissionProcedure('orders.followUp')
    .input(z.object({
      orderId: z.string().uuid(),
      customerName: z.string().min(1).optional(),
      deliveryAddress: z.string().nullish(),
      deliveryState: z.string().nullish(),
      deliveryNotes: z.string().nullish(),
      customerEmail: z.string().nullish(),
      preferredDeliveryDate: z.string().nullish(),
    }))
    .mutation(async ({ input, ctx }) => {
      const { orderId, ...updates } = input;
      await getFollowUpConfigService().assertFollowUpOrderInCompanyScope(orderId, ctx.effectiveBranchIds);
      return getFollowUpConfigService().updateFollowUpOrder(orderId, updates, ctx.user);
    }),

  followUpOrdersAdjustItems: permissionProcedure('orders.followUp')
    .input(z.object({
      orderId: z.string().uuid(),
      items: z.array(z.object({
        productId: z.string().uuid(),
        quantity: z.number().int().min(1),
        unitPrice: z.coerce.number().min(0),
        offerLabel: z.string().max(100).optional(),
      })).min(1),
      totalAmount: z.coerce.number().min(0),
    }))
    .mutation(async ({ input, ctx }) => {
      await getFollowUpConfigService().assertFollowUpOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      return getFollowUpConfigService().adjustFollowUpOrderItems(input.orderId, input.items, input.totalAmount, ctx.user);
    }),

  followUpOrdersDetail: permissionProcedure('orders.followUp')
    .input(followUpOrderDetailSchema)
    .query(async ({ input, ctx }) => {
      const detail = await getFollowUpConfigService().getFollowUpOrderDetail(input.id);
      const viewerCanEditOrderLinePrices = await getOrdersService().canActorEditOrderLinePrices(ctx.user, {
        branchId: detail.servicingBranchId ?? detail.branchId ?? null,
        assignedCsId: detail.assignedCsId ?? null,
      });
      return { ...detail, viewerCanEditOrderLinePrices };
    }),

  followUpOrdersAssign: permissionProcedure('orders.followUp')
    .input(assignFollowUpOrderSchema)
    .mutation(async ({ input, ctx }) => {
      return getFollowUpConfigService().assignFollowUpOrder(input.orderId, input.closerId, ctx.user, input.force ?? false);
    }),

  followUpOrdersBulkAssign: permissionProcedure('orders.followUp')
    .input(bulkAssignFollowUpOrdersSchema)
    .mutation(async ({ input, ctx }) => {
      return getFollowUpConfigService().bulkAssignFollowUpOrders(input.orderIds, input.closerIds, ctx.user);
    }),

  addFollowUpOrderComment: authedProcedure
    .input(z.object({ orderId: z.string().uuid(), comment: z.string().min(1).max(2000) }))
    .mutation(async ({ input, ctx }) => {
      await getFollowUpConfigService().assertFollowUpOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      return getFollowUpConfigService().addFollowUpOrderComment(input.orderId, input.comment, ctx.user);
    }),

  followUpEnsureInvoice: authedProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      await getFollowUpConfigService().assertFollowUpOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const fuDetail = await getFollowUpConfigService().getFollowUpOrderDetail(input.orderId);
      await getFinanceService().ensureInvoiceForOrder({
        order: {
          id: fuDetail.id,
          confirmedAt: fuDetail.confirmedAt ?? new Date(),
          customerName: fuDetail.customerName,
          customerAddress: fuDetail.customerAddress ?? null,
          orderItems: fuDetail.items.map((it: { quantity: number; unitPrice: string; productName?: string | null; productId: string }) => ({
            quantity: it.quantity,
            unitPrice: it.unitPrice,
            productName: it.productName ?? null,
            productId: it.productId,
          })),
        },
        actorId: ctx.user.id,
      });
      return { success: true };
    }),

  followUpOrdersTransition: permissionProcedure('orders.followUp')
    .input(transitionFollowUpOrderSchema)
    .mutation(async ({ input, ctx }) => {
      await getFollowUpConfigService().assertFollowUpOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      const result = await getFollowUpConfigService().transitionFollowUpOrderStatus(
        input.orderId,
        input.newStatus,
        ctx.user,
        input.note,
        input.metadata,
      );

      // Auto-generate invoice on CONFIRMED — awaited so it's ready when the page reloads
      if (input.newStatus === 'CONFIRMED') {
        try {
          const fuDetail = await getFollowUpConfigService().getFollowUpOrderDetail(input.orderId);
          await getFinanceService().ensureInvoiceForOrder({
            order: {
              id: fuDetail.id,
              confirmedAt: fuDetail.confirmedAt ?? new Date(),
              customerName: fuDetail.customerName,
              customerAddress: fuDetail.customerAddress ?? null,
              orderItems: fuDetail.items.map((it: { quantity: number; unitPrice: string; productName?: string | null; productId: string }) => ({
                quantity: it.quantity,
                unitPrice: it.unitPrice,
                productName: it.productName ?? null,
                productId: it.productId,
              })),
            },
            actorId: ctx.user.id,
          });
        } catch (err) {
          // Non-critical — user can generate manually via the button
          console.warn(`[FollowUpInvoice] Auto-generate failed for ${input.orderId}:`, err instanceof Error ? err.message : err);
        }
      }

      return result;
    }),

  /** Record a manual call on a follow-up order. Transitions to CS_ENGAGED if pre-engaged,
   *  and always writes a MANUAL_CALL_LOGGED timeline event so the confirm gate is satisfied. */
  followUpRecordCall: authedProcedure
    .input(z.object({ orderId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      await getFollowUpConfigService().assertFollowUpOrderInCompanyScope(input.orderId, ctx.effectiveBranchIds);
      return getFollowUpConfigService().recordManualCall(input.orderId, ctx.user);
    }),

  /**
   * Global search — cross-table order/product/user lookup that ignores the
   * currently selected header BRANCH but stays inside the caller's COMPANY.
   *
   * Each service gets `branchId: null` (so branchScopeCondition does not pin to
   * one branch) but still receives `ctx.effectiveBranchIds` / `activeGroupId`.
   * Passing null for both, as this used to, meant "no filter at all" — which was
   * correct when there was one company and became a cross-company leak once
   * there were several: Cmd+K returned another company's orders, customers,
   * products and staff.
   */
  globalSearch: authedProcedure
    .input(z.object({ search: z.string().min(2).max(200) }))
    .query(async ({ input, ctx }) => {
      const search = input.search.trim();
      if (!search) return { orders: [], followUpOrders: [], cartOrders: [], products: [], users: [] };

      const listInput = { search, limit: 5 };

      // Phone-number search is Pillar-2 gated: only callers with orders-view
      // capability may match on stored `customer_phone`. `buildOrdersListOpts`
      // resolves that from the session; global search must honour the same gate
      // rather than falling back to name-only matching.
      const searchIncludeCustomerPhone =
        buildOrdersListOpts(ctx.user)?.searchIncludeCustomerPhone === true;

      const [ordersRes, fuRes, cartRes, productsRes, usersRes] = await Promise.all([
        getOrdersService()
          .list(
            { ...listInput, page: 1, sortBy: 'createdAt', sortOrder: 'desc' as const },
            null, // branchId — null bypasses the header BRANCH picker
            { effectiveBranchIds: ctx.effectiveBranchIds, searchIncludeCustomerPhone },
          )
          .catch(() => ({ orders: [], total: 0, totalPages: 0 })),
        getFollowUpConfigService()
          .listFollowUpOrders(
            { search, limit: 5, page: 1, sortBy: 'createdAt', sortOrder: 'desc' as const },
            null,
            ctx.effectiveBranchIds,
            null,
            { searchIncludeCustomerPhone, effectiveCurrencyCodes: ctx.effectiveCurrencyCodes },
          )
          .catch(() => ({ orders: [], total: 0, totalPages: 0 })),
        getCartOrdersService()
          .list(
            { search, limit: 5, page: 1, sortBy: 'createdAt', sortOrder: 'desc' as const },
            null,
            ctx.effectiveBranchIds,
            null,
            { searchIncludeCustomerPhone },
          )
          .catch(() => ({ orders: [], total: 0, totalPages: 0 })),
        getProductsService()
          .list({ search, limit: 3, page: 1, sortBy: 'createdAt', sortOrder: 'desc' as const }, ctx.user.id, ctx.user.role, ctx.activeGroupId)
          .catch(() => ({ products: [], pagination: { page: 1, limit: 3, total: 0, totalPages: 0 } })),
        getUsersService()
          .list({ search, limit: 3, page: 1, status: 'ACTIVE' as const, sortBy: 'name' as const, sortOrder: 'asc' as const }, ctx.user, null, ctx.effectiveBranchIds)
          .catch(() => ({ users: [], total: 0, totalPages: 0 })),
      ]);

      return {
        orders: ordersRes.orders,
        followUpOrders: fuRes.orders,
        cartOrders: cartRes.orders,
        products: productsRes.products,
        users: usersRes.users,
      };
    }),
});
