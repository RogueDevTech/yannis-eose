import { Injectable, Inject, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { TRPCError } from '@trpc/server';
import { createHash } from 'crypto';
import { eq, and, desc, asc, sql, ilike, or, count, gte, lte, lt, inArray, notInArray, exists, isNull, type SQL } from 'drizzle-orm';
import { itemsSignature, sameMoney } from './form-repeat';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type Redis from 'ioredis';
import { db as schema } from '@yannis/shared';
import {
  type CreateOrderInput,
  type CreateOfflineOrderInput,
  type ImportOrderInput,
  type ImportContractorDeliveryInput,
  type TransitionOrderInput,
  type UpdateOrderInput,
  type RequestOrderLinePriceChangeInput,
  type RequestOrderDeletionInput,
  type RequestDeliveredOrderDeletionInput,
  type ListOrdersInput,
  type OrderDateField,
  type ScheduleCalendarHeatInput,
  type OrderStatus,
  customFormFieldSchema,
  getMissingRequiredCustomFormLabels,
  FORM_PRODUCT_PLACEHOLDER,
  z,
} from '@yannis/shared';
import { EDGE_FORM_ACTOR_ID, SYSTEM_ACTOR_ID, canonicalPermissionCode, formatOrderNumber, buildOrderClipboardSummaryText, formatPhoneForClipboardPaste, formatOrderCustomerPhoneDisplay, formatCustomerPhoneForDisplay, toInternationalPhone, hasForeignDialCode, type CallablePhone, resolveOrderClipboardPhone, retrackCategoryLabel, normalizePhoneForHash, phoneSearchVariants, symbolForCurrencyCode, STRICT_PHONE_MODE_KEY, isStrictPhoneModeOn, isStrictPhoneModeRole, resolveDuplicateRules, type DuplicateRules, STOCK_HOLDING_STATUSES, fallbackDeliveryState, type StaffStatusFilter } from '@yannis/shared';
import { DRIZZLE, REDIS } from '../database/database.module';
import { importStatusForAssignee } from './import-status';
import { withActor, withActorAndBranch, type Tx } from '../common/db/with-actor';

/** A drizzle handle that is either the connection pool or an open transaction. */
type DbOrTx = PostgresJsDatabase<typeof schema> | Tx;

/** The winning (existing) order returned by the duplicate check. */
/** Order-form offer/price check outcome (orders.offer_check, migration 0351). */
export type OfferCheckResult = {
  code: 'PRICE_NOT_IN_OFFERS' | 'NO_ACTIVE_OFFERS' | 'PRODUCT_NOT_ON_FORM' | 'PRODUCT_MISSING' | 'CHECK_UNAVAILABLE';
  detail: string;
};

type DedupWinner = {
  id: string;
  mediaBuyerId: string | null;
  status: string;
  createdAt: Date;
  source: 'orders' | 'cart_orders' | 'follow_up_orders';
  campaignId: string | null;
  orderNumber: number | null;
};

/**
 * Thrown from inside a manual-create transaction when the in-tx dedup finds an
 * existing order. Carries the winner so the caller can record the cross-funnel
 * attempt and surface a user-facing duplicate error OUTSIDE the rolled-back tx.
 * Unwinding the tx rolls back any partial work. Never leaks to clients.
 */
class DedupBlock extends Error {
  constructor(readonly winner: DedupWinner) {
    super('DEDUP_BLOCK');
    this.name = 'DedupBlock';
  }
}
import { nigeriaDayStart, nigeriaDayEnd, nigeriaCarryOverMonthStart } from '../common/utils/date-range';
import { isAdminLevel } from '../common/authz';
import { loadCustomerJourney, type CustomerJourney } from './customer-journey';
import { hasFinanceAccess, hasFinanceWriteAccess } from '../common/utils/strip-finance-fields';
import { permissionRequestTypeTextEq } from '../common/db/permission-request-type-sql';
import { branchScopeCondition, closerBranchOrAssignedCondition } from '../common/db/branch-scope-condition';
import { assertEntityInScopeAny } from '../common/db/assert-entity-in-scope';
import { countryScopeCondition } from '../common/db/country-scope-condition';
import { loadFxToNgn } from '../common/db/fx-to-ngn-sql';
import { closerInCountriesCondition } from '../common/db/closer-country-condition';
import { offerLabelMatches } from '../common/db/offer-label-match';
import { EventsService } from '../events/events.service';
import { emitOrderAutomationEvents } from '../automation/automation-hooks';
import { NotificationsService } from '../notifications/notifications.service';
import { SettingsService } from '../settings/settings.service';
import { DuplicateRulesService } from '../settings/duplicate-rules.service';
import {
  UNSUBMITTED_FORM_CAPTURE_SOURCE,
  EXTERNAL_FORM_CAPTURE_SOURCE,
  FULL_FORM_CART_SQL,
  CONVERT_AFTER_ABANDONED_MINUTES,
  CONVERT_WINDOW_END_MINUTES,
  LATER_SUBMIT_WINDOW_HOURS,
} from '../cart-orders/unsubmitted-form';
import { InventoryService } from '../inventory/inventory.service';
import {
  isTransitionAllowed,
  getAllowedNextStatuses,
  TRANSITION_TIMESTAMPS,
} from './order-state-machine';
import { CartService } from '../cart/cart.service';
import { PAYSTACK_CURRENCY, PaystackService } from '../payments/paystack.service';
import {
  ONLINE_PAYMENT_SKIP_TEXT,
  PAID_ONLINE,
  REFUNDED_ONLINE,
  amountToChargeKobo,
  onlineChargeKobo,
  paysOrderTotal,
  onlinePaymentPrecheck,
  type OnlinePaymentSkipReason,
  type PaymentMethod,
} from '../payments/online-payment';
import type { SessionUser } from '../common/decorators/current-user.decorator';
import { BranchTeamsService } from '../branches/branch-teams.service';
import { CsOrderRoutingService } from './cs-order-routing.service';
import { GeneralLedgerService } from '../finance/general-ledger.service';
import { runGlPostWithFinanceAlert } from '../finance/gl-posting-notify';
import { CacheService } from '../common/cache/cache.service';
import { parseOrderNumberSearch } from '../common/utils/parse-order-number';
import { trimmedSearchLooksLikeUuid } from '../common/utils/uuid-search';
import { dedupExcludedStatuses } from './dedup-excluded-statuses';
import { Exclusive } from '../common/jobs/run-exclusive';

/**
 * OR-substrings for `customer_phone` ILIKE — DB often stores `0803…` while users search `+234803…`.
 * (Edge/API still persist plaintext `customer_phone` when provided; hash-only rows stay name-only.)
 */
export function expandCustomerPhoneSearchDigitRuns(digitRun: string): string[] {
  if (digitRun.length < 7 || digitRun.length > 24) return [];
  // Country-aware local ⇄ international expansion (Nigeria, Ghana, …).
  const runs = new Set<string>(phoneSearchVariants(digitRun));
  // Nigerian bare-national convenience: a 10-digit [789]… (no leading 0, no
  // dial code) is a Nigerian number typed without its 0 — expand both ways.
  if (digitRun.length === 10 && /^[789]\d{9}$/.test(digitRun)) {
    runs.add(`0${digitRun}`);
    runs.add(`234${digitRun}`);
  }
  return [...runs];
}

// Pay online before 2026-12-08 kept the order in Redis until paid (1 hour).
// Still read so a payment started before the deploy completes its order.
const PENDING_PAYMENT_PREFIX = 'pending_payment:';

/** Pre-confirmation + CANCELLED orders — avoids inventory side effects on soft-delete. */
const ARCHIVABLE_ORDER_STATUSES = ['UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED', 'CANCELLED'] as const;

/** ISO YYYY-MM-DD on `preferred_delivery_date` (excludes edge-form option strings). */
const PREFERRED_DELIVERY_ISO_SQL = sql`${schema.orders.preferredDeliveryDate} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`;

const CALLBACK_PRECONFIRM_STATUSES = ['UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED'] as const;

/** OR-scope for aggregate queries — mirrors `listOrders` when `supervisorScope` is set. */
export type OrdersAggregateSupervisorScope = {
  csUserIds: string[];
  mediaBuyerIds: string[];
};

export type OrdersAggregateScopeFilters = {
  mediaBuyerId?: string;
  csCloserId?: string;
  logisticsLocationId?: string;
  status?: string;
  statuses?: Array<(typeof schema.orders.$inferSelect)['status']>;
  supervisorScope?: OrdersAggregateSupervisorScope;
};

/**
 * Column a list / strip date range filters on. 'assigned' = when the current Sales
 * Closer got the order (cs_assigned_at, migration 0378); anything else = created_at.
 * orders.list and getStatusCounts both use this so the strip always matches the table.
 */
export function orderRangeDateColumn(dateField: OrderDateField | undefined) {
  return dateField === 'assigned' ? schema.orders.csAssignedAt : schema.orders.createdAt;
}

/** Applies single-ID filters or supervisor OR-scope — mutually exclusive with supervisorScope vs bare IDs. */
export function appendOrdersAggregateScopeConditions(
  conditions: Parameters<typeof and>[0][],
  opts: {
    mediaBuyerId?: string;
    assignedCsId?: string;
    supervisorScope?: OrdersAggregateSupervisorScope;
    /** Team filter: only orders assigned to these CS user IDs. */
    teamMemberIds?: string[];
  },
): void {
  // Team filter takes priority — scopes to exactly these closers.
  if (opts.teamMemberIds && opts.teamMemberIds.length > 0) {
    conditions.push(inArray(schema.orders.assignedCsId, opts.teamMemberIds));
    return;
  }
  if (opts.supervisorScope) {
    const { csUserIds, mediaBuyerIds } = opts.supervisorScope;
    const orParts: ReturnType<typeof inArray>[] = [];
    if (csUserIds.length > 0) orParts.push(inArray(schema.orders.assignedCsId, csUserIds));
    if (mediaBuyerIds.length > 0) orParts.push(inArray(schema.orders.mediaBuyerId, mediaBuyerIds));
    if (orParts.length === 0) conditions.push(sql`FALSE`);
    else {
      const combined = or(...orParts);
      if (combined) conditions.push(combined);
    }
    return;
  }
  if (opts.mediaBuyerId) {
    if (opts.mediaBuyerId === '__system__') {
      conditions.push(isNull(schema.orders.mediaBuyerId));
    } else {
      conditions.push(eq(schema.orders.mediaBuyerId, opts.mediaBuyerId));
    }
  }
  if (opts.assignedCsId) conditions.push(eq(schema.orders.assignedCsId, opts.assignedCsId));
}

/** Undelivered vs preferred date: exclude terminal / returned rows (OrdersService.list delivery_overdue). */
const DELIVERY_OVERDUE_EXCLUDED_STATUSES = [
  'DELIVERED',
  'REMITTED',
  'CANCELLED',
  'DELETED',
  'RETURNED',
  'RESTOCKED',
  'WRITTEN_OFF',
  'PARTIALLY_DELIVERED',
] as const;

/**
 * Revealed phone for the order's country: `phone` dials/copies (E.164 when the
 * stored number fits the country, Nigerian 0… → +234 fallback, else as stored);
 * `display` keeps Nigerian numbers in their stored local form.
 */
function toCallablePhone(rawPhone: string, currencyCode: string | null | undefined): CallablePhone {
  const intl = toInternationalPhone(rawPhone, currencyCode);
  return {
    phone: formatPhoneForClipboardPaste(rawPhone, currencyCode),
    isDialable: true,
    display: formatCustomerPhoneForDisplay(rawPhone, currencyCode),
    prefixMismatch: intl ? !intl.prefixMatchesCountry : hasForeignDialCode(rawPhone, currencyCode),
  };
}

/**
 * Parse a caller-supplied createdAt override, rejecting anything outside a
 * plausible order window.
 *
 * An isNaN check alone is NOT enough. `new Date("46141")` — an Excel date
 * serial arriving as a bare numeric string — parses as the YEAR 46141 and is a
 * perfectly valid Date, so it slips past isNaN and only dies at the Postgres
 * timestamp boundary with "time zone displacement out of range", failing the
 * write. Bounding the year turns that into a clean "ignore the override".
 *
 * Returns undefined (never throws) so callers fall back to their default
 * timestamp, matching the previous behaviour for an unparseable value.
 */
function parsePlausibleOrderDate(value: string): Date | undefined {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return undefined;
  const year = parsed.getUTCFullYear();
  if (year < 2000 || year > 2100) return undefined;
  return parsed;
}

/**
 * A cart order's graduated copy in `orders`: stamped `online`, or a legacy
 * un-stamped graduation (no source, linked cart, delivered). The cart itself is
 * counted from `cart_orders`; anything that counts both must exclude these.
 * Shared by the CS status counts and the Team Analysis leaderboard.
 */
// Must never be NULL: callers negate it (`NOT isCartGraduatedCopy()`), and
// `NOT NULL` drops the row. With a plain `order_source = 'online'`, every order
// with no source evaluated to NULL and vanished from the CS funnel strip while
// still showing in the table (found by strip-table-parity.integration.spec.ts).
const isCartGraduatedCopy = () =>
  sql`(${schema.orders.orderSource} IS NOT DISTINCT FROM 'online' OR (${schema.orders.orderSource} IS NULL AND ${schema.orders.cartId} IS NOT NULL AND ${schema.orders.status} IN ('DELIVERED', 'REMITTED')))`;

/**
 * A form order arrived for a customer who has cart orders for the same product.
 * `unworked` (nobody has called yet: UNPROCESSED / CS_ASSIGNED) are replaced by
 * the form order and deleted. `worked` (called, confirmed, out for delivery,
 * delivered) are NEVER deleted; newest first, the first one is the cart order
 * the new order is checked against (orders.cart_order_check).
 */
export function partitionCartOrdersForNewFormOrder<T extends { status: string; createdAt: Date | string }>(
  rows: T[],
): { unworked: T[]; worked: T[] } {
  const isUnworked = (s: string) => s === 'UNPROCESSED' || s === 'CS_ASSIGNED';
  return {
    unworked: rows.filter((r) => isUnworked(r.status)),
    worked: rows
      .filter((r) => !isUnworked(r.status))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
  };
}

/** Plain-words stage of a cart order, for timeline text. */
function cartOrderStageLabel(status: string): string {
  switch (status) {
    case 'CS_ENGAGED': return 'CS is calling the customer';
    case 'CONFIRMED': return 'confirmed';
    case 'AGENT_ASSIGNED':
    case 'DISPATCHED':
    case 'IN_TRANSIT': return 'out for delivery';
    case 'DELIVERED': return 'delivered';
    case 'REMITTED': return 'delivered and paid';
    default: return status.toLowerCase().replace(/_/g, ' ');
  }
}

/** Options for OrdersService.getStatusCounts. Every field is optional; omitted = no filter. */
/** Form / form type / product / offer filters shared by orders.list and the Marketing Orders strip. */
export type OrderFormFilters = {
  campaignId?: string;
  /** `external` = capture_source EXTERNAL_FORM; `crm` = every other order. */
  formType?: 'crm' | 'external';
  productId?: string;
  offerLabel?: string;
};

export interface OrderStatusCountsOptions {
  mediaBuyerId?: string;
  startDate?: string;
  endDate?: string;
  /** Which date startDate/endDate apply to (mirror orders.list `dateField`). Default 'created'. */
  dateField?: OrderDateField;
  assignedCsId?: string;
  logisticsLocationId?: string;
  branchId?: string | null;
  statuses?: Array<(typeof schema.orders.$inferSelect)['status']>;
  supervisorScope?: OrdersAggregateSupervisorScope;
  branchScope?: 'servicing' | 'marketing';
  effectiveBranchIds?: string[] | null;
  /** When true, count only follow-up orders. When false, exclude them. When undefined, count all. */
  isFollowUp?: boolean;
  /** When true, exclude offline-created orders from counts. Marketing surfaces pass true.
   *  When 'include-imports', exclude offline but include import-source orders. */
  excludeOffline?: boolean | 'include-imports';
  /** When true, exclude graduated follow-up orders (is_follow_up=true).
   *  Cart-graduated orders (order_source='online') are real MB sales and
   *  remain unless excludeCartGraduated is also true. */
  excludeGraduated?: boolean;
  /** When true, also exclude cart-graduated orders (order_source='online').
   *  CS funnel passes true (cart orders have their own strip). */
  excludeCartGraduated?: boolean;
  /** When true, only count offline orders (order_source='offline'). String overload scopes to any orderSource value. */
  onlyOffline?: boolean | string;
  /** Optional servicingBranchId filters to that servicing branch (for Logistics Orders page branch filter). */
  servicingBranchId?: string;
  /** Team filter: only count orders assigned to these user IDs. */
  teamMemberIds?: string[];
  /**
   * When true, the Total strip logic: marketing orders (edge-form / NULL source)
   * are counted at all statuses (full funnel), while non-marketing orders
   * (offline, follow-up, cart, delivered_follow_up) only contribute their
   * DELIVERED/REMITTED counts. This gives a "marketing + graduated" total.
   */
  onlyGraduateNonMarketing?: boolean;
  /** Multi-currency filter — mirror the list's currency filter so strip == list. */
  currencyCode?: string;
  /** Multi-country data-scope (`ctx.effectiveCurrencyCodes`). Stacks on branch
   *  scope. `null`/undefined = no country filter. See `countryScopeCondition`. */
  effectiveCurrencyCodes?: string[] | null;
}

/** "2026-12-08" → "8 Dec 2026" for timeline text. Date-only values are read as UTC so the day never shifts. */
/** Timeline date and time, same style as formatTimelineDate: "7 Dec 2026, 21:34" (Lagos time). */
function formatTimelineDateTime(value: Date): string {
  if (Number.isNaN(value.getTime())) return value.toISOString();
  return value.toLocaleString('en-NG', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'Africa/Lagos',
  });
}

function formatTimelineDate(value: string | Date): string {
  const raw = typeof value === 'string' ? value : value.toISOString();
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const d = new Date(dateOnly ? `${raw}T00:00:00Z` : raw);
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleDateString('en-NG', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    ...(dateOnly ? { timeZone: 'UTC' } : { timeZone: 'Africa/Lagos' }),
  });
}

/** Timeline actor label for orders from an MB's external form (capture_source EXTERNAL_FORM). */
const EXTERNAL_FORM_ACTOR_NAME = 'External form';

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly events: EventsService,
    private readonly notifications: NotificationsService,
    private readonly settingsService: SettingsService,
    private readonly cartService: CartService,
    private readonly inventoryService: InventoryService,
    private readonly paystackService: PaystackService,
    private readonly branchTeams: BranchTeamsService,
    private readonly cache: CacheService,
    private readonly csOrderRouting: CsOrderRoutingService,
    private readonly generalLedger: GeneralLedgerService,
    // Optional so hand-built test instances keep compiling; absent = the defaults (all rules off).
    @Optional() private readonly duplicateRules?: DuplicateRulesService,
  ) {}

  /**
   * Per-company duplicate rules for a create path. NEVER throws: on any error
   * (or no service) it returns the defaults (all rules off), so a settings problem can
   * never be the reason an order is lost on the public intake path.
   */
  private async duplicateRulesFor(branchId: string | null | undefined): Promise<DuplicateRules> {
    try {
      return this.duplicateRules ? await this.duplicateRules.forBranch(branchId) : resolveDuplicateRules(null);
    } catch {
      return resolveDuplicateRules(null);
    }
  }

  /** Per-order detail cache key used by `getById`. Kept here so the router-side
   *  invalidator (`invalidateOrderDetailCache`) can target the same key without
   *  reaching back into this service. */
  private static readonly ORDER_DETAIL_CACHE_KEY = (orderId: string) =>
    `cache:orders:detail:${orderId}`;
  private static readonly ORDER_DETAIL_CACHE_TTL_SECONDS = 60;

  /** HoCS / Admin / `orders.reassign`, or Sales team supervisor for same-branch team (supervisor: UNPROCESSED / CS_ASSIGNED only). */
  /**
   * Order statuses that block any CS-reassignment regardless of permission —
   * the row is administratively done (cancelled, soft-deleted, written off,
   * restocked back to inventory). Reattributing these would lie about who
   * owns work that no longer counts.
   */
  private static readonly CS_REASSIGN_TERMINAL_BLOCK = new Set([
    'CANCELLED',
    'DELETED',
    'RESTOCKED',
    'WRITTEN_OFF',
  ]);

  /**
   * Statuses where a `assignToCS` call should ALSO flip `status` to CS_ASSIGNED.
   * Past these, an assignee swap is a late-stage credit-attribution fix and the
   * existing status MUST be preserved.
   */
  private static readonly CS_REASSIGN_PRE_ENGAGEMENT = new Set([
    'UNPROCESSED',
    'CS_ASSIGNED',
    'CS_ENGAGED',
  ]);

  private async assertCanManualAssignToCs(
    actor: SessionUser,
    csCloserId: string,
    orderBranchId: string,
    orderStatus: string,
  ): Promise<void> {
    if (OrdersService.CS_REASSIGN_TERMINAL_BLOCK.has(orderStatus)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Orders in ${orderStatus} state cannot be reassigned — they are administratively closed.`,
      });
    }

    const perms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const hasReassign = perms.includes(canonicalPermissionCode('orders.reassign'));
    const hasLateStageTransfer = perms.includes(canonicalPermissionCode('orders.cs.transfer_any_status'));
    const isLateStage = !OrdersService.CS_REASSIGN_PRE_ENGAGEMENT.has(orderStatus);

    if (actor.role === 'SUPER_ADMIN') return;

    // Late-stage transfers (post-CS_ENGAGED) require the dedicated capability.
    // HoCS / SuperAdmin hold it by default; Admin inherits via snapshot.
    if (isLateStage) {
      if (!hasLateStageTransfer) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message:
            'Only Head of CS or Super Admin may transfer an order to a different Sales closer at this status.',
        });
      }
      return;
    }

    if (hasReassign) return;
    if (!actor.currentBranchId || actor.currentBranchId !== orderBranchId) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You cannot assign orders outside your active branch.',
      });
    }
    const ok = await this.branchTeams.isCsSupervisorOf(actor.id, csCloserId, orderBranchId);
    if (!ok) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only Head of CS, Admin, or a CS supervisor for this agent may assign orders.',
      });
    }
  }

  /**
   * True when the actor may change line unit prices (and derived totals) on this order.
   *
   * Capability gate: caller must hold `orders.line_price.edit`. SuperAdmin bypasses.
   * Scope gate (runs after capability passes): org-wide via `cs.scope.global` /
   * `logistics.scope.global` → any branch; otherwise same-branch only; Sales team supervisors
   * additionally pass for the orders of agents they supervise.
   */
  async canActorEditOrderLinePrices(
    actor: SessionUser,
    order: { branchId: string | null; assignedCsId: string | null },
  ): Promise<boolean> {
    if (actor.role === 'SUPER_ADMIN') return true;
    const perms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
    if (!perms.includes(canonicalPermissionCode('orders.line_price.edit'))) return false;
    const ob = order.branchId;
    if (!ob) return false;
    // Global scope (org-wide heads + admin who hold scope.global codes) → any branch.
    if (
      perms.includes(canonicalPermissionCode('cs.scope.global')) ||
      perms.includes(canonicalPermissionCode('logistics.scope.global'))
    ) {
      return true;
    }
    const cb = actor.currentBranchId ?? null;
    if (!cb || ob !== cb) return false;
    // Same-branch capability holders (e.g. Branch Admin) pass; otherwise fall back to
    // the supervisor relationship for CS-team supervisors who only hold the capability.
    if (perms.includes(canonicalPermissionCode('branches.manage'))) return true;
    if (order.assignedCsId) {
      return this.branchTeams.isCsSupervisorOf(actor.id, order.assignedCsId, ob);
    }
    return false;
  }

  /** Branch Sales team: actor is a supervisor row for this assignee on this branch. */
  async isActorCsTeamSupervisor(actorId: string, assignedCsId: string, branchId: string): Promise<boolean> {
    return this.branchTeams.isCsSupervisorOf(actorId, assignedCsId, branchId);
  }

  private async assertActorMayUpdateOrder(
    actor: SessionUser,
    order: { branchId: string | null; assignedCsId: string | null; status: string },
  ): Promise<void> {
    if (actor.role === 'SUPER_ADMIN') return;

    const perms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const has = (code: string) => perms.includes(canonicalPermissionCode(code));
    const ob = order.branchId;

    // Branchless orders require explicit any_branch capability.
    if (!ob) {
      if (has('orders.update.any_branch')) return;
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'This order has no branch context and you lack the org-wide update capability.',
      });
    }

    // Org-wide scope on branched orders.
    if (
      has('orders.update.any_branch') ||
      has('cs.scope.global') ||
      has('logistics.scope.global')
    ) {
      return;
    }

    // Same-branch admin (Branch Admin).
    if (has('branches.manage') && actor.currentBranchId === ob) return;

    // Sales team supervisor for the assignee in same branch.
    if (order.assignedCsId && actor.currentBranchId === ob) {
      const sup = await this.branchTeams.isCsSupervisorOf(actor.id, order.assignedCsId, ob);
      if (sup) return;
    }

    // Contextual ownership: assignee themselves, or claiming an unprocessed pool order.
    if (order.assignedCsId === actor.id) return;
    if (order.status === 'UNPROCESSED' && !order.assignedCsId && has('orders.read')) return;

    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'You are not allowed to update this order.',
    });
  }

  /** PENDING permission_request for this order's line price change (if any). */
  async findPendingOrderLinePriceRequest(orderId: string): Promise<{ id: string; payload: unknown; reason: string; requesterName: string | null } | null> {
    const [row] = await this.db
      .select({
        id: schema.permissionRequests.id,
        payload: schema.permissionRequests.payload,
        reason: schema.permissionRequests.reason,
        requesterId: schema.permissionRequests.requesterId,
      })
      .from(schema.permissionRequests)
      .where(
        and(
          eq(schema.permissionRequests.status, 'PENDING'),
          permissionRequestTypeTextEq(schema.permissionRequests.type, 'ORDER_LINE_PRICE_CHANGE'),
          sql`(${schema.permissionRequests.payload}->>'orderId') = ${orderId}`,
        ),
      )
      .limit(1);
    if (!row) return null;
    // Resolve requester name
    let requesterName: string | null = null;
    if (row.requesterId) {
      const [u] = await this.db.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, row.requesterId)).limit(1);
      requesterName = u?.name ?? null;
    }
    return { id: row.id, payload: row.payload, reason: row.reason, requesterName };
  }

  /** PENDING permission_request to archive (soft-delete) this order (if any). */
  async findPendingOrderDeletionRequestId(orderId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ id: schema.permissionRequests.id })
      .from(schema.permissionRequests)
      .where(
        and(
          eq(schema.permissionRequests.status, 'PENDING'),
          permissionRequestTypeTextEq(schema.permissionRequests.type, 'ORDER_DELETION'),
          sql`(${schema.permissionRequests.payload}->>'orderId') = ${orderId}`,
        ),
      )
      .limit(1);
    return row?.id ?? null;
  }

  async findPendingDeliveredOrderDeletionRequestId(orderId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ id: schema.permissionRequests.id })
      .from(schema.permissionRequests)
      .where(
        and(
          eq(schema.permissionRequests.status, 'PENDING'),
          permissionRequestTypeTextEq(schema.permissionRequests.type, 'DELIVERED_ORDER_DELETION'),
          sql`(${schema.permissionRequests.payload}->>'orderId') = ${orderId}`,
        ),
      )
      .limit(1);
    return row?.id ?? null;
  }

  async findPendingOrderRetrackRequestId(orderId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ id: schema.permissionRequests.id })
      .from(schema.permissionRequests)
      .where(
        and(
          eq(schema.permissionRequests.status, 'PENDING'),
          permissionRequestTypeTextEq(schema.permissionRequests.type, 'ORDER_STATUS_RETRACK'),
          sql`(${schema.permissionRequests.payload}->>'orderId') = ${orderId}`,
        ),
      )
      .limit(1);
    return row?.id ?? null;
  }

  /**
   * Check if a counterpart order (follow-up or original) is already DELIVERED/REMITTED.
   * Returns the counterpart info for the UI warning banner, or null if no duplicate.
   */
  private async findDuplicateDeliveryCounterpart(
    orderId: string,
    order: typeof schema.orders.$inferSelect,
  ): Promise<{ counterpartOrderNo: number; counterpartId: string; counterpartStatus: string; isFollowUp: boolean } | null> {
    // Case 1: Check follow_up_orders table for a delivered follow-up
    const [fuDelivered] = await this.db
      .select({
        id: schema.followUpOrders.id,
        orderNumber: schema.followUpOrders.orderNumber,
        status: schema.followUpOrders.status,
      })
      .from(schema.followUpOrders)
      .where(
        and(
          eq(schema.followUpOrders.sourceOrderId, orderId),
          inArray(schema.followUpOrders.status, ['DELIVERED', 'REMITTED']),
          isNull(schema.followUpOrders.deletedAt),
        ),
      )
      .limit(1);
    if (fuDelivered) {
      return {
        counterpartOrderNo: fuDelivered.orderNumber,
        counterpartId: fuDelivered.id,
        counterpartStatus: fuDelivered.status,
        isFollowUp: true,
      };
    }

    // Case 2: Check graduated follow-ups in orders table
    const [graduatedFu] = await this.db
      .select({
        id: schema.orders.id,
        orderNumber: schema.orders.orderNumber,
        status: schema.orders.status,
      })
      .from(schema.orders)
      .where(
        and(
          eq(schema.orders.followUpSourceOrderId, orderId),
          eq(schema.orders.isFollowUp, true),
          inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
          isNull(schema.orders.deletedAt),
        ),
      )
      .limit(1);
    if (graduatedFu) {
      return {
        counterpartOrderNo: graduatedFu.orderNumber!,
        counterpartId: graduatedFu.id,
        counterpartStatus: graduatedFu.status,
        isFollowUp: true,
      };
    }

    // Case 3: This is a follow-up — check if original is already delivered
    if (order.isFollowUp && order.followUpSourceOrderId) {
      const [origDelivered] = await this.db
        .select({
          id: schema.orders.id,
          orderNumber: schema.orders.orderNumber,
          status: schema.orders.status,
        })
        .from(schema.orders)
        .where(
          and(
            eq(schema.orders.id, order.followUpSourceOrderId),
            inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
            isNull(schema.orders.deletedAt),
          ),
        )
        .limit(1);
      if (origDelivered) {
        return {
          counterpartOrderNo: origDelivered.orderNumber!,
          counterpartId: origDelivered.id,
          counterpartStatus: origDelivered.status,
          isFollowUp: false,
        };
      }
    }

    return null;
  }

  private async proposedLineItemPricingDiffersFromDatabase(
    orderId: string,
    items: RequestOrderLinePriceChangeInput['items'],
  ): Promise<boolean> {
    const dbRows = await this.db
      .select()
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, orderId))
      .orderBy(asc(schema.orderItems.id));
    if (dbRows.length !== items.length) return true;
    const used = new Set<number>();
    for (const it of items) {
      const idx = dbRows.findIndex((r, i) => !used.has(i) && r.productId === it.productId);
      if (idx === -1) return true;
      used.add(idx);
      const row = dbRows[idx]!;
      const dbp = parseFloat(String(row.unitPrice));
      if (Number.isNaN(dbp) || Math.abs(dbp - it.unitPrice) > 0.0001) return true;
      // Also detect offer label or quantity changes — CS closers switching
      // offer tiers must go through the same approval flow even if the price
      // happens to remain identical (CEO directive 2026-05-28).
      if ((it.offerLabel ?? null) !== (row.offerLabel ?? null)) return true;
      if (it.quantity !== row.quantity) return true;
    }
    return false;
  }

  private async notifyOrderLinePriceChangeApprovers(params: {
    requestId: string;
    orderId: string;
    branchId: string | null;
    servicingBranchId: string | null;
    orderNumber?: number | null;
    requesterName: string | null;
    excludeUserId: string;
  }): Promise<void> {
    const orderLabel =
      params.orderNumber != null
        ? formatOrderNumber(params.orderNumber, await this.resolveOrderPrefix(params))
        : params.orderId.slice(0, 8).toUpperCase();
    const title = 'Order item change: approval needed';
    const body = `${params.requesterName ?? 'A teammate'} requested changes to items on order ${orderLabel}. Review it under Permission Requests.`;
    const data: Record<string, string> = {
      requestId: params.requestId,
      orderId: params.orderId,
      permissionRequestKind: 'order_line_price',
    };

    // Collect both marketing + servicing branch IDs — HoCS is matched by
    // servicing branch (where they work), BRANCH_ADMIN by either.
    const branchIdSet = new Set<string>();
    if (params.branchId) branchIdSet.add(params.branchId);
    if (params.servicingBranchId) branchIdSet.add(params.servicingBranchId);
    const branchIds = [...branchIdSet];

    const recipientIds = new Set<string>();
    const [admins, heads, hoLogistics] = await Promise.all([
      this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(and(eq(schema.users.status, 'ACTIVE'), inArray(schema.users.role, ['SUPER_ADMIN', 'ADMIN']))),
      branchIds.length > 0
        ? this.db
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(
              and(
                eq(schema.users.status, 'ACTIVE'),
                inArray(schema.users.role, ['HEAD_OF_CS', 'BRANCH_ADMIN']),
                inArray(schema.users.primaryBranchId, branchIds),
              ),
            )
        : Promise.resolve([] as Array<{ id: string }>),
      this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(and(eq(schema.users.status, 'ACTIVE'), eq(schema.users.role, 'HEAD_OF_LOGISTICS'))),
    ]);
    for (const r of [...admins, ...heads, ...hoLogistics]) {
      if (r.id !== params.excludeUserId) recipientIds.add(r.id);
    }

    for (const userId of recipientIds) {
      this.notifications.enqueueCreate({
        userId,
        type: 'approval:permission_request',
        title,
        body,
        data,
      });
    }
  }

  private async notifyOrderDeletionApprovers(params: {
    requestId: string;
    orderId: string;
    superAdminOnly?: boolean;
    branchId: string | null;
    servicingBranchId: string | null;
    requesterName: string | null;
    excludeUserId: string;
  }): Promise<void> {
    const short = params.orderId.slice(0, 8).toUpperCase();
    const title = 'Order archive: approval needed';
    const body = `${params.requesterName ?? 'A teammate'} requested to archive (soft-delete) order ${short}. Review under Permission Requests.`;
    const data: Record<string, string> = {
      requestId: params.requestId,
      orderId: params.orderId,
      permissionRequestKind: 'order_deletion',
    };

    const recipientIds = new Set<string>();

    if (params.superAdminOnly) {
      // Finance-initiated: only SuperAdmin/Admin approves
      const admins = await this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(and(eq(schema.users.status, 'ACTIVE'), inArray(schema.users.role, ['SUPER_ADMIN', 'ADMIN'])));
      for (const r of admins) {
        if (r.id !== params.excludeUserId) recipientIds.add(r.id);
      }
    } else {
      // Admin-initiated: dual approval (HoCS + HoL + Admins)
      const branchIdSet = new Set<string>();
      if (params.branchId) branchIdSet.add(params.branchId);
      if (params.servicingBranchId) branchIdSet.add(params.servicingBranchId);
      const branchIds = [...branchIdSet];

      const [admins, heads, hoLogisticsDeletion] = await Promise.all([
        this.db
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(and(eq(schema.users.status, 'ACTIVE'), inArray(schema.users.role, ['SUPER_ADMIN', 'ADMIN']))),
        branchIds.length > 0
          ? this.db
              .select({ id: schema.users.id })
              .from(schema.users)
              .where(
                and(
                  eq(schema.users.status, 'ACTIVE'),
                  inArray(schema.users.role, ['HEAD_OF_CS', 'BRANCH_ADMIN']),
                  inArray(schema.users.primaryBranchId, branchIds),
                ),
              )
          : Promise.resolve([] as Array<{ id: string }>),
        this.db
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(and(eq(schema.users.status, 'ACTIVE'), eq(schema.users.role, 'HEAD_OF_LOGISTICS'))),
      ]);
      for (const r of [...admins, ...heads, ...hoLogisticsDeletion]) {
        if (r.id !== params.excludeUserId) recipientIds.add(r.id);
      }
    }

    for (const userId of recipientIds) {
      this.notifications.enqueueCreate({
        userId,
        type: 'approval:permission_request',
        title,
        body,
        data,
      });
    }
  }

  /** Notify HoCS + HoL about a pending retrack request (fire-and-forget). */
  private async notifyRetrackApprovers(params: {
    requestId: string;
    orderId: string;
    orderNo: number | null;
    currentStatus: string;
    targetStatus: string;
    branchId: string | null;
    servicingBranchId: string | null;
    requesterName: string | null;
    excludeUserId: string;
  }): Promise<void> {
    const orderLabel = params.orderNo != null
      ? formatOrderNumber(params.orderNo, await this.resolveOrderPrefix(params))
      : params.orderId.slice(0, 8).toUpperCase();
    const title = 'Order retrack: approval needed';
    const body = `${params.requesterName ?? 'A teammate'} requested to retrack order ${orderLabel} from ${params.currentStatus} to ${params.targetStatus}. Review under Permission Requests.`;
    const data: Record<string, string> = {
      requestId: params.requestId,
      orderId: params.orderId,
      permissionRequestKind: 'order_retrack',
    };

    const branchIdSet = new Set<string>();
    if (params.branchId) branchIdSet.add(params.branchId);
    if (params.servicingBranchId) branchIdSet.add(params.servicingBranchId);
    const branchIds = [...branchIdSet];

    const recipientIds = new Set<string>();
    const [heads, hoLogistics] = await Promise.all([
      branchIds.length > 0
        ? this.db
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(
              and(
                eq(schema.users.status, 'ACTIVE'),
                inArray(schema.users.role, ['HEAD_OF_CS', 'BRANCH_ADMIN']),
                inArray(schema.users.primaryBranchId, branchIds),
              ),
            )
        : Promise.resolve([] as Array<{ id: string }>),
      this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(and(eq(schema.users.status, 'ACTIVE'), eq(schema.users.role, 'HEAD_OF_LOGISTICS'))),
    ]);
    for (const r of [...heads, ...hoLogistics]) {
      if (r.id !== params.excludeUserId) recipientIds.add(r.id);
    }

    for (const userId of recipientIds) {
      this.notifications.enqueueCreate({
        userId,
        type: 'approval:permission_request',
        title,
        body,
        data,
      });
    }
  }

  /**
   * CS (and others who cannot set prices directly) submit a permission_request; an approver applies `orders.update`.
   */
  async requestLinePriceChangeApproval(
    input: RequestOrderLinePriceChangeInput,
    actor: SessionUser,
    orderType?: 'followUp' | 'cart',
  ) {
    let orderBranchId: string | null = null;
    let orderStatus: string = '';
    let orderNumber: number | null = null;
    let orderAssignedCsId: string | null = null;
    let orderCurrencyCode: string = 'NGN';
    let currentTotal: number | null = null;
    // CS branch: Heads of CS are matched on it. Marketing branch alone missed them.
    let orderServicingBranchId: string | null = null;

    if (orderType === 'followUp') {
      const [fu] = await this.db
        .select({ id: schema.followUpOrders.id, status: schema.followUpOrders.status, branchId: schema.followUpOrders.branchId, servicingBranchId: schema.followUpOrders.servicingBranchId, assignedCsId: schema.followUpOrders.assignedCsId, orderNumber: schema.followUpOrders.orderNumber, currencyCode: schema.followUpOrders.currencyCode, totalAmount: schema.followUpOrders.totalAmount })
        .from(schema.followUpOrders)
        .where(eq(schema.followUpOrders.id, input.orderId))
        .limit(1);
      if (!fu) throw new TRPCError({ code: 'NOT_FOUND', message: 'Follow-up order not found' });
      orderBranchId = fu.servicingBranchId ?? fu.branchId ?? null;
      orderStatus = fu.status;
      orderNumber = fu.orderNumber;
      orderAssignedCsId = fu.assignedCsId ?? null;
      orderCurrencyCode = fu.currencyCode ?? 'NGN';
      currentTotal = fu.totalAmount != null ? Number(fu.totalAmount) : null;
      orderServicingBranchId = fu.servicingBranchId ?? null;
    } else if (orderType === 'cart') {
      const [co] = await this.db
        .select({ id: schema.cartOrders.id, status: schema.cartOrders.status, branchId: schema.cartOrders.branchId, servicingBranchId: schema.cartOrders.servicingBranchId, assignedCsId: schema.cartOrders.assignedCsId, orderNumber: schema.cartOrders.orderNumber, currencyCode: schema.cartOrders.currencyCode, totalAmount: schema.cartOrders.totalAmount })
        .from(schema.cartOrders)
        .where(eq(schema.cartOrders.id, input.orderId))
        .limit(1);
      if (!co) throw new TRPCError({ code: 'NOT_FOUND', message: 'Cart order not found' });
      orderBranchId = co.servicingBranchId ?? co.branchId ?? null;
      orderStatus = co.status;
      orderNumber = co.orderNumber;
      orderAssignedCsId = co.assignedCsId ?? null;
      orderCurrencyCode = co.currencyCode ?? 'NGN';
      currentTotal = co.totalAmount != null ? Number(co.totalAmount) : null;
      orderServicingBranchId = co.servicingBranchId ?? null;
    } else {
      const existingRows = await this.db
        .select()
        .from(schema.orders)
        .where(and(eq(schema.orders.id, input.orderId), isNull(schema.orders.deletedAt)))
        .limit(1);
      const order = existingRows[0];
      if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
      orderBranchId = order.branchId ?? null;
      orderStatus = order.status;
      orderNumber = order.orderNumber ?? null;
      orderAssignedCsId = order.assignedCsId ?? null;
      orderCurrencyCode = order.currencyCode ?? 'NGN';
      currentTotal = order.totalAmount != null ? Number(order.totalAmount) : null;
      orderServicingBranchId = order.servicingBranchId ?? null;
    }

    const blockedStatuses = ['DELIVERED', 'REMITTED'];
    if (blockedStatuses.includes(orderStatus)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Order items cannot be adjusted after delivery.',
      });
    }

    // Skip assertActorMayUpdateOrder for follow-up/cart — the permission procedure already gates access
    if (!orderType) {
      await this.assertActorMayUpdateOrder(actor, {
        branchId: orderBranchId,
        assignedCsId: orderAssignedCsId,
        status: orderStatus,
      });
    }

    const mayEditPrices = await this.canActorEditOrderLinePrices(actor, {
      branchId: orderBranchId,
      assignedCsId: orderAssignedCsId,
    });
    if (mayEditPrices) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'You can change order items directly — no approval request is needed.',
      });
    }

    // unitPrice is the offer/line total (not per-unit) — sum directly
    const sumLines = input.items.reduce((s, it) => s + it.unitPrice, 0);
    if (Math.abs(sumLines - input.totalAmount) > 0.02) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Total amount must match the sum of line prices.',
      });
    }

    // proposedLineItemPricingDiffersFromDatabase only works for the main orders table
    if (!orderType) {
      const differs = await this.proposedLineItemPricingDiffersFromDatabase(input.orderId, input.items);
      if (!differs) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'At least one item must differ (price, offer, or quantity) from the current order to submit an approval request.',
        });
      }
    }

    const [duplicate] = await this.db
      .select({ id: schema.permissionRequests.id })
      .from(schema.permissionRequests)
      .where(
        and(
          eq(schema.permissionRequests.status, 'PENDING'),
          permissionRequestTypeTextEq(schema.permissionRequests.type, 'ORDER_LINE_PRICE_CHANGE'),
          sql`(${schema.permissionRequests.payload}->>'orderId') = ${input.orderId}`,
        ),
      )
      .limit(1);
    if (duplicate) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'An item change request is already pending for this order.',
      });
    }

    const payload = {
      orderId: input.orderId,
      orderNo: orderNumber ?? null,
      ...(orderType ? { orderType } : {}),
      items: input.items,
      totalAmount: input.totalAmount,
      /** Order total when the request was made, so the reviewer sees before and after. */
      currentTotalAmount: currentTotal,
      currencyCode: orderCurrencyCode,
    };

    const [req] = await withActor(this.db, actor, async (tx) =>
      tx
        .insert(schema.permissionRequests)
        .values({
          type: 'ORDER_LINE_PRICE_CHANGE',
          status: 'PENDING',
          requesterId: actor.id,
          reason: input.reason,
          payload: payload as unknown as Record<string, unknown>,
        })
        .returning({ id: schema.permissionRequests.id }),
    );

    if (!req?.id) {
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create approval request' });
    }

    // Surface the request on the order timeline so the Sales rep, HoCS, and any approver
    // can see "<actor> proposed price change pending approval" right alongside the
    // other order events. Without this, the request was completely invisible on the
    // detail page until the approver acted on it.
    const proposedTotalForTimeline = Math.round(input.totalAmount * 100) / 100;
    const reasonSnippet =
      input.reason.length > 80 ? `${input.reason.slice(0, 77)}…` : input.reason;
    // Only write timeline event for normal orders — follow-up/cart have separate timeline tables
    if (!orderType) {
      void this.writeTimelineEvent({
        orderId: input.orderId,
        eventType: 'LINE_PRICE_CHANGE_REQUESTED',
        actorId: actor.id,
        actorName: actor.name ?? null,
        description:
          `${actor.name ?? 'Staff'} proposed a line price change pending approval — ` +
          `new total ${symbolForCurrencyCode(orderCurrencyCode)}${proposedTotalForTimeline.toLocaleString('en-NG')}. Reason: "${reasonSnippet}"`,
        metadata: {
          permissionRequestId: req.id,
          proposedItems: input.items,
          proposedTotalAmount: input.totalAmount,
          reason: input.reason,
        },
        branchId: orderBranchId,
      });
    }

    void this.notifyOrderLinePriceChangeApprovers({
      requestId: req.id,
      orderId: input.orderId,
      branchId: orderBranchId,
      servicingBranchId: orderServicingBranchId ?? orderBranchId,
      orderNumber,
      requesterName: actor.name ?? null,
      excludeUserId: actor.id,
    });

    return { success: true as const, requestId: req.id };
  }

  /**
   * CS (and others without archive authority) request soft-delete; approver sets `deleted_at` (row kept).
   */
  async requestOrderDeletionApproval(input: RequestOrderDeletionInput, actor: SessionUser) {
    const existingRows = await this.db
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, input.orderId), isNull(schema.orders.deletedAt)))
      .limit(1);
    const order = existingRows[0];
    if (!order) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }

    if (!ARCHIVABLE_ORDER_STATUSES.includes(order.status as (typeof ARCHIVABLE_ORDER_STATUSES)[number])) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message:
          'Only unprocessed or CS-stage orders can be archived this way. Cancel the order first if it is already confirmed.',
      });
    }

    await this.assertActorMayUpdateOrder(actor, {
      branchId: order.branchId ?? null,
      assignedCsId: order.assignedCsId ?? null,
      status: order.status,
    });

    const mayArchiveDirectly = await this.canActorEditOrderLinePrices(actor, {
      branchId: order.branchId ?? null,
      assignedCsId: order.assignedCsId ?? null,
    });
    if (mayArchiveDirectly) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'You can archive this order immediately from the order page — no approval request is needed.',
      });
    }

    const [duplicate] = await this.db
      .select({ id: schema.permissionRequests.id })
      .from(schema.permissionRequests)
      .where(
        and(
          eq(schema.permissionRequests.status, 'PENDING'),
          permissionRequestTypeTextEq(schema.permissionRequests.type, 'ORDER_DELETION'),
          sql`(${schema.permissionRequests.payload}->>'orderId') = ${input.orderId}`,
        ),
      )
      .limit(1);
    if (duplicate) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'An archive request is already pending for this order.',
      });
    }

    const payload = { orderId: input.orderId, orderNo: order.orderNumber ?? null, currencyCode: order.currencyCode ?? 'NGN' };

    const [req] = await withActor(this.db, actor, async (tx) =>
      tx
        .insert(schema.permissionRequests)
        .values({
          type: 'ORDER_DELETION',
          status: 'PENDING',
          requesterId: actor.id,
          reason: input.reason,
          payload: payload as unknown as Record<string, unknown>,
        })
        .returning({ id: schema.permissionRequests.id }),
    );

    if (!req?.id) {
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create approval request' });
    }

    void this.notifyOrderDeletionApprovers({
      requestId: req.id,
      orderId: input.orderId,
      branchId: order.branchId ?? null,
      servicingBranchId: order.servicingBranchId ?? null,
      requesterName: actor.name ?? null,
      excludeUserId: actor.id,
    });

    return { success: true as const, requestId: req.id };
  }

  /**
   * Block delivery if the counterpart (follow-up or original) is already DELIVERED/REMITTED.
   * Prevents double-counted deliveries in Cash Remittances.
   */
  private async blockDuplicateDelivery(
    orderId: string,
    order: typeof schema.orders.$inferSelect,
  ): Promise<void> {
    // Counterpart orders are always in the same company as this one, so its
    // prefix labels them correctly.
    const orderPrefixForMessages = await this.resolveOrderPrefix(order);

    // Case 1: This is an original order — check if any follow-up already delivered.
    // Check follow_up_orders table (not yet graduated)
    const [fuDelivered] = await this.db
      .select({ id: schema.followUpOrders.id, orderNumber: schema.followUpOrders.orderNumber })
      .from(schema.followUpOrders)
      .where(
        and(
          eq(schema.followUpOrders.sourceOrderId, orderId),
          inArray(schema.followUpOrders.status, ['DELIVERED', 'REMITTED']),
          isNull(schema.followUpOrders.deletedAt),
        ),
      )
      .limit(1);
    if (fuDelivered) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Cannot mark as delivered — follow-up order ${formatOrderNumber(fuDelivered.orderNumber, orderPrefixForMessages)} has already been delivered for this customer.`,
      });
    }

    // Check graduated follow-ups in orders table
    const [graduatedFu] = await this.db
      .select({ id: schema.orders.id, orderNumber: schema.orders.orderNumber })
      .from(schema.orders)
      .where(
        and(
          eq(schema.orders.followUpSourceOrderId, orderId),
          eq(schema.orders.isFollowUp, true),
          inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
          isNull(schema.orders.deletedAt),
        ),
      )
      .limit(1);
    if (graduatedFu) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Cannot mark as delivered — follow-up order ${formatOrderNumber(graduatedFu.orderNumber, orderPrefixForMessages)} has already been delivered for this customer.`,
      });
    }

    // Case 2: This is a graduated follow-up — check if the original already delivered.
    if (order.isFollowUp && order.followUpSourceOrderId) {
      const [origDelivered] = await this.db
        .select({ id: schema.orders.id, orderNumber: schema.orders.orderNumber })
        .from(schema.orders)
        .where(
          and(
            eq(schema.orders.id, order.followUpSourceOrderId),
            inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
            isNull(schema.orders.deletedAt),
          ),
        )
        .limit(1);
      if (origDelivered) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Cannot mark as delivered — original order ${formatOrderNumber(origDelivered.orderNumber, orderPrefixForMessages)} has already been delivered for this customer.`,
        });
      }
    }
  }

  /**
   * Soft-delete: transitions order to DELETED status and sets `deleted_at`.
   * DELETED orders are excluded from ALL metrics/counts but the row stays in
   * the DB for audit trail. Admin/SuperAdmin can restore to UNPROCESSED.
   * The `deleted_at` timestamp is also set for backward compat with existing
   * `isNull(deleted_at)` filters throughout the codebase.
   */
  async softDeleteOrder(
    orderId: string,
    actor: SessionUser,
    opts?: { approverNote?: string },
  ): Promise<{ success: true }> {
    const existingRows = await this.db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    const order = existingRows[0];
    if (!order) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }

    if (order.status === 'DELETED') {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Order is already deleted.' });
    }

    if (!ARCHIVABLE_ORDER_STATUSES.includes(order.status as (typeof ARCHIVABLE_ORDER_STATUSES)[number])) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message:
          'Only pre-confirmation or cancelled orders can be deleted. Orders past confirmation have inventory side effects.',
      });
    }

    // Permission-gated: `orders.delete` — Admin/SuperAdmin by default, can be
    // delegated to other roles via the permission matrix (CEO directive 2026-05-23).
    const perms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
    if (!isAdminLevel(actor) && !perms.includes(canonicalPermissionCode('orders.delete'))) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You do not have permission to delete orders. Contact an Admin to get the orders.delete permission.',
      });
    }

    const note = opts?.approverNote?.trim();
    const actorLabel = actor.name ?? 'Staff';
    const description = note
      ? `Order deleted (removed from metrics). Note: ${note.slice(0, 500)}`
      : `Order deleted (removed from metrics) by ${actorLabel}.`;

    const now = new Date();
    await withActor(this.db, actor, async (tx) => {
      const updatedRows = await tx
        .update(schema.orders)
        .set({ status: 'DELETED', deletedAt: now, updatedAt: now })
        .where(eq(schema.orders.id, orderId))
        .returning({ id: schema.orders.id });
      if (!updatedRows[0]) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
      }
      await tx.insert(schema.orderTimelineEvents).values({
        orderId,
        eventType: 'ORDER_DELETED',
        actorId: actor.id,
        actorName: actor.name ?? null,
        description,
        metadata: { reason: 'MANUAL', ...(note ? { note } : {}) },
        branchId: order.branchId ?? null,
      });
    });

    // The order just dropped out of the active set — bust the status-count /
    // time-series cache so marketing/CS overview strips don't keep counting
    // it. The tRPC `softDeleteOrder` procedure also invalidates, but archiving
    // via the order-deletion approval flow goes straight through this service
    // method, bypassing that router call. Mirrors `invalidateOrdersAggregatesCache`.
    await this.cache.delPattern('cache:orders:aggregates:*').catch(() => {});

    return { success: true };
  }

  /**
   * Resolve an open retrack hold. Cleared ONLY here (no auto-clear on edit). Once
   * resolved, `value_hold_pending`/`retrack_category` are cleared and the order can
   * be re-delivered/re-remitted. Gated to the assigned closer, Head of CS, Admin, or
   * Finance-write — the person confirms the retrack reason (price/quantity/agent/
   * duplicate/not-delivered) has actually been fixed. A resolution note is required.
   */
  async resolveRetrack(
    orderId: string,
    actor: SessionUser,
    opts: { note: string },
  ): Promise<{ success: true }> {
    const [order] = await this.db
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, orderId), isNull(schema.orders.deletedAt)))
      .limit(1);
    if (!order) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }
    if (!order.valueHoldPending) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'This order does not have an open retrack hold to resolve.',
      });
    }

    // Gate: assigned closer, Head of CS, Admin-level, or Finance-write.
    const isAssignedCloser = order.assignedCsId != null && order.assignedCsId === actor.id;
    const allowed =
      isAssignedCloser ||
      actor.role === 'HEAD_OF_CS' ||
      isAdminLevel(actor) ||
      hasFinanceWriteAccess(actor);
    if (!allowed) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only the assigned closer, Head of CS, an Admin, or Finance can resolve a retrack.',
      });
    }

    const note = opts.note.trim();
    if (note.length < 10) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'A resolution note of at least 10 characters is required.',
      });
    }

    const resolvedCategory = order.retrackCategory;
    const categoryLabel = retrackCategoryLabel(resolvedCategory);
    const now = new Date();
    await withActor(this.db, actor, async (tx) => {
      await tx
        .update(schema.orders)
        .set({
          valueHoldPending: false,
          retrackCategory: null,
          valueHoldHint: null,
          updatedAt: now,
        })
        .where(eq(schema.orders.id, orderId));

      await tx.insert(schema.orderTimelineEvents).values({
        orderId,
        eventType: 'ORDER_RETRACK_RESOLVED',
        actorId: actor.id,
        actorName: actor.name ?? null,
        description: `Retrack resolved${categoryLabel ? ` (${categoryLabel})` : ''} by ${actor.name ?? 'Staff'}. ${note.slice(0, 500)}`,
        metadata: { category: resolvedCategory ?? null, note },
        branchId: order.branchId ?? null,
      });
    });

    await this.cache.delPattern('cache:orders:aggregates:*').catch(() => {});

    return { success: true };
  }

  // ============================================
  // Delivered Order Deletion — Finance-initiated, dual-approval (HoCS + HoL)
  // ============================================

  /** Statuses eligible for Finance-initiated deletion (post-delivery duplicates). */
  private static readonly DELIVERED_DELETION_STATUSES = ['DELIVERED', 'REMITTED'] as const;

  /**
   * Finance requests deletion of a DELIVERED/REMITTED order. Creates a
   * DELIVERED_ORDER_DELETION permission request requiring dual approval
   * from both HoCS and HoL before the order is soft-deleted + stock reversed.
   */
  async requestDeliveredOrderDeletion(
    input: RequestDeliveredOrderDeletionInput,
    actor: SessionUser,
  ) {
    const [order] = await this.db
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, input.orderId), isNull(schema.orders.deletedAt)))
      .limit(1);
    if (!order) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }

    if (
      !OrdersService.DELIVERED_DELETION_STATUSES.includes(
        order.status as (typeof OrdersService.DELIVERED_DELETION_STATUSES)[number],
      )
    ) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Only delivered or remitted orders can be requested for deletion via this flow.',
      });
    }

    // Permission gate: orders.deletion.request or finance access
    const perms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
    if (
      !isAdminLevel(actor) &&
      !perms.includes(canonicalPermissionCode('orders.deletion.request')) &&
      !hasFinanceAccess(actor)
    ) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You do not have permission to request delivered order deletion.',
      });
    }

    // Check for existing pending request
    const [duplicate] = await this.db
      .select({ id: schema.permissionRequests.id })
      .from(schema.permissionRequests)
      .where(
        and(
          eq(schema.permissionRequests.status, 'PENDING'),
          permissionRequestTypeTextEq(schema.permissionRequests.type, 'DELIVERED_ORDER_DELETION'),
          sql`(${schema.permissionRequests.payload}->>'orderId') = ${input.orderId}`,
        ),
      )
      .limit(1);
    if (duplicate) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'A deletion request is already pending for this order.',
      });
    }

    // Finance-access users (not admin-level) → SuperAdmin-only approval.
    // Admin-level requesters → dual approval (HoCS + HoL) as before.
    const isSuperAdminOnly = !isAdminLevel(actor);

    const payload = {
      orderId: input.orderId,
      orderNo: order.orderNumber ?? null,
      orderStatus: order.status,
      ...(isSuperAdminOnly ? { superAdminOnly: true } : {}),
    };

    const [req] = await withActor(this.db, actor, async (tx) =>
      tx
        .insert(schema.permissionRequests)
        .values({
          type: 'DELIVERED_ORDER_DELETION',
          status: 'PENDING',
          requesterId: actor.id,
          reason: input.reason,
          payload: payload as unknown as Record<string, unknown>,
        })
        .returning({ id: schema.permissionRequests.id }),
    );

    if (!req?.id) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to create deletion request',
      });
    }

    void this.notifyOrderDeletionApprovers({
      requestId: req.id,
      superAdminOnly: isSuperAdminOnly,
      orderId: input.orderId,
      branchId: order.branchId ?? null,
      servicingBranchId: order.servicingBranchId ?? null,
      requesterName: actor.name ?? null,
      excludeUserId: actor.id,
    });

    return { success: true as const, requestId: req.id };
  }

  /**
   * Finance-access users request a status retrack on a DELIVERED/REMITTED order.
   * Creates a permission_request of type ORDER_STATUS_RETRACK; requires dual
   * approval from HoCS + HoL before the actual retrack executes.
   */
  async requestOrderRetrack(
    input: { orderId: string; targetStatus: string; reason: string },
    actor: SessionUser,
  ): Promise<{ success: true; requestId: string }> {
    const [order] = await this.db
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, input.orderId), isNull(schema.orders.deletedAt)))
      .limit(1);
    if (!order) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }

    // Retrack via this finance flow is scoped to DELIVERED orders. The approval
    // executor reverses the FIFO delivery deduction on the way out of DELIVERED,
    // so inventory reconciles cleanly. REMITTED is deliberately excluded: a
    // remitted order belongs to a settled multi-order delivery-remittance batch,
    // and there is no un-remit primitive to void that cash record — retracking it
    // here would leave the remittance outcome overstated (breaks Financial Truth).
    // The accountant must unwind the remittance first, which cascades the order
    // back to DELIVERED; it can then be retracked.
    if (order.status === 'REMITTED') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message:
          'This order is remitted. Reverse the cash remittance first (which returns it to Delivered), then retrack.',
      });
    }
    if (order.status !== 'DELIVERED') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Only delivered orders can be retrack-requested via this flow.',
      });
    }

    // Permission gate: finance access or orders.retrack.request
    const perms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
    if (
      !hasFinanceAccess(actor) &&
      !perms.includes(canonicalPermissionCode('orders.retrack.request'))
    ) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You do not have permission to request an order status retrack.',
      });
    }

    // Validate target status is a valid backward step
    const RETRACK_LIFECYCLE: Record<string, number> = {
      UNPROCESSED: 0, CS_ASSIGNED: 1, CS_ENGAGED: 2, CONFIRMED: 3,
      AGENT_ASSIGNED: 4, DISPATCHED: 5, IN_TRANSIT: 6, DELIVERED: 7, REMITTED: 8,
    };
    const currentPos = RETRACK_LIFECYCLE[order.status] ?? -1;
    const targetPos = RETRACK_LIFECYCLE[input.targetStatus] ?? -1;
    if (targetPos < 0 || targetPos >= currentPos) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Cannot retrack from ${order.status} to ${input.targetStatus}.`,
      });
    }
    // Finance retrack requests only allow rolling back to CONFIRMED or later
    if (targetPos < 3) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Finance retrack requests can only roll back to Confirmed or later.',
      });
    }
    // The target must be a single valid backward hop in the state machine —
    // otherwise the request is approvable but throws at execution time (e.g.
    // REMITTED only retracks to DELIVERED, never straight to CONFIRMED). Reject
    // unexecutable requests up front so dual-approval never dead-ends.
    if (!isTransitionAllowed(order.status as OrderStatus, input.targetStatus as OrderStatus)) {
      const allowed = getAllowedNextStatuses(order.status as OrderStatus)
        .filter((s) => (RETRACK_LIFECYCLE[s] ?? 99) < currentPos);
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: allowed.length
          ? `Cannot retrack ${order.status} directly to ${input.targetStatus}. Allowed: ${allowed.join(', ')}.`
          : `Cannot retrack an order in ${order.status}.`,
      });
    }

    // Check for existing pending request
    const [duplicate] = await this.db
      .select({ id: schema.permissionRequests.id })
      .from(schema.permissionRequests)
      .where(
        and(
          eq(schema.permissionRequests.status, 'PENDING'),
          permissionRequestTypeTextEq(schema.permissionRequests.type, 'ORDER_STATUS_RETRACK'),
          sql`(${schema.permissionRequests.payload}->>'orderId') = ${input.orderId}`,
        ),
      )
      .limit(1);
    if (duplicate) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'A retrack request is already pending for this order.',
      });
    }

    const payload = {
      orderId: input.orderId,
      orderNo: order.orderNumber ?? null,
      currentStatus: order.status,
      targetStatus: input.targetStatus,
    };

    const [req] = await withActor(this.db, actor, async (tx) =>
      tx
        .insert(schema.permissionRequests)
        .values({
          type: 'ORDER_STATUS_RETRACK',
          status: 'PENDING',
          requesterId: actor.id,
          reason: input.reason,
          payload: payload as unknown as Record<string, unknown>,
        })
        .returning({ id: schema.permissionRequests.id }),
    );

    if (!req?.id) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to create retrack request',
      });
    }

    void this.notifyRetrackApprovers({
      requestId: req.id,
      orderId: input.orderId,
      orderNo: order.orderNumber ?? null,
      currentStatus: order.status,
      targetStatus: input.targetStatus,
      branchId: order.branchId ?? null,
      servicingBranchId: order.servicingBranchId ?? null,
      requesterName: actor.name ?? null,
      excludeUserId: actor.id,
    });

    return { success: true as const, requestId: req.id };
  }

  /**
   * Soft-delete a DELIVERED/REMITTED order after dual approval.
   * Sets status to DELETED, reverses stock via inventory ADJUSTMENT movements,
   * and logs the full dual-approval context in the timeline.
   */
  async softDeleteDeliveredOrder(
    orderId: string,
    actor: SessionUser,
    opts?: { approverNote?: string; csApproverName?: string; logiApproverName?: string },
  ): Promise<{ success: true }> {
    const [order] = await this.db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    if (!order) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }
    if (order.status === 'DELETED') {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Order is already deleted.' });
    }
    // The dual-approval executor can run days after the request was filed. If
    // the order was retracked out of DELIVERED in between, this delete would
    // reverse a deduction that has already been reversed (and skip the live
    // reservation the retrack re-applied). Route those through the normal
    // delete flow instead.
    if (order.status !== 'DELIVERED' && order.status !== 'REMITTED') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Order is no longer delivered (now ${order.status}). Use the standard delete flow.`,
      });
    }

    const note = opts?.approverNote?.trim();
    const csLabel = opts?.csApproverName ?? 'CS Head';
    const logiLabel = opts?.logiApproverName ?? 'Logistics Head';
    const description = [
      'Order deleted via dual-approval (Finance request).',
      `CS approved by ${csLabel}.`,
      `Logistics approved by ${logiLabel}.`,
      ...(note ? [`Note: ${note.slice(0, 500)}`] : []),
    ].join(' ');

    const now = new Date();
    await withActor(this.db, actor, async (tx) => {
      // 1. Mark order as DELETED
      await tx
        .update(schema.orders)
        .set({ status: 'DELETED', deletedAt: now, updatedAt: now })
        .where(eq(schema.orders.id, orderId));
      await tx.insert(schema.orderTimelineEvents).values({
        orderId,
        eventType: 'ORDER_DELETED',
        actorId: actor.id,
        actorName: actor.name ?? null,
        description,
        metadata: { reason: 'DUAL_APPROVAL', dualApproval: true, ...(note ? { note } : {}) },
        branchId: order.branchId ?? null,
      });

      // 2. Mirror DELETED onto the graduated source row in the same tx.
      if (order.sourceCartOrderId || order.sourceFollowUpOrderId) {
        await this.syncGraduatedStatusToSource(tx, order, 'DELETED');
      }

      // 3. Reverse stock INSIDE the same transaction — if this fails, the
      //    entire deletion rolls back so we never have a deleted order with
      //    un-reversed stock. The shared implementation nets out reversals
      //    already applied (e.g. a retrack) and restores FIFO batch remaining
      //    alongside the shelf count.
      await this.inventoryService.reverseDeliveryForOrderInTx(
        tx,
        orderId,
        actor,
        'delivered order deleted (dual-approval)',
      );
    });

    // GL reversal runs outside the stock tx — non-fatal by design. A failed GL
    // reversal is a bookkeeping discrepancy (fixable via manual JE), not a stock
    // integrity issue. Keeping it outside avoids blocking the deletion if the GL
    // account is missing or the fiscal year is closed.
    try {
      const rem = await this.db
        .select({ id: schema.deliveryRemittanceOrders.deliveryRemittanceId })
        .from(schema.deliveryRemittanceOrders)
        .where(eq(schema.deliveryRemittanceOrders.orderId, orderId));
      for (const r of rem) {
        const countRows = await this.db
          .select({ n: sql<number>`count(*)::int` })
          .from(schema.deliveryRemittanceOrders)
          .where(eq(schema.deliveryRemittanceOrders.deliveryRemittanceId, r.id));
        const n = countRows[0]?.n ?? 0;
        if (n === 1) {
          await this.generalLedger.reverseVoucher('PAYMENT', r.id, actor, 'delivered order deleted');
        } else {
          // Multi-order remittance: reverse only this order's settlement slice
          // (see reverseRemittanceOrderSlice) so Debtors stays balanced against
          // the SALES_INVOICE reversal below.
          await this.generalLedger.reverseRemittanceOrderSlice(
            r.id,
            orderId,
            actor,
            'delivered order deleted',
          );
        }
      }
      await this.generalLedger.reverseVoucher('SALES_INVOICE', orderId, actor, 'delivered order deleted');
    } catch (err) {
      this.logger.warn(`GL reversal on delivered-order delete for ${orderId} failed: ${err instanceof Error ? err.message : err}`);
    }

    await this.cache.delPattern('cache:orders:aggregates:*').catch(() => {});

    return { success: true };
  }

  /**
   * Resolves `branch_id` for a newly created order: campaign branch wins, else media buyer's
   * primary branch from `user_branches`, else explicit fallback (e.g. session branch).
   */
  private async resolveBranchIdForNewOrder(params: {
    campaignId?: string | null;
    mediaBuyerId?: string | null;
    fallbackBranchId?: string | null;
  }): Promise<string | null> {
    if (params.campaignId) {
      const [row] = await this.db
        .select({ branchId: schema.campaigns.branchId })
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, params.campaignId))
        .limit(1);
      if (row?.branchId) return row.branchId;
    }
    if (params.mediaBuyerId) {
      const [row] = await this.db
        .select({ branchId: schema.userBranches.branchId })
        .from(schema.userBranches)
        .where(eq(schema.userBranches.userId, params.mediaBuyerId))
        .orderBy(desc(schema.userBranches.isPrimary))
        .limit(1);
      if (row?.branchId) return row.branchId;
    }
    return params.fallbackBranchId ?? null;
  }

  /**
   * Servicing branch for closer-created orders (offline, delivered follow-up).
   * The branch selected in the header wins when the closer is a member of it, so
   * a closer on Lagos + Ife services Lagos orders from Lagos and Ife orders from
   * Ife. A non-member session branch (e.g. an admin-level view) or no branch
   * ("All branches") falls back to the closer's primary branch.
   */
  private async resolveCloserServicingBranchId(
    actorId: string,
    sessionBranchId: string | null | undefined,
    fallbackBranchId: string | null,
  ): Promise<string | null> {
    if (sessionBranchId) {
      const [membership] = await this.db
        .select({ branchId: schema.userBranches.branchId })
        .from(schema.userBranches)
        .where(and(eq(schema.userBranches.userId, actorId), eq(schema.userBranches.branchId, sessionBranchId)))
        .limit(1);
      if (membership) return sessionBranchId;
    }
    const [closer] = await this.db
      .select({ primaryBranchId: schema.users.primaryBranchId })
      .from(schema.users)
      .where(eq(schema.users.id, actorId))
      .limit(1);
    return closer?.primaryBranchId ?? sessionBranchId ?? fallbackBranchId;
  }

  /**
   * Offer/price check for order-form lines: each line must match an active tier
   * for this campaign (offer group, templates, or legacy base price).
   *
   * NEVER THROWS and never blocks an order (owner decision 2026-10-07: catch
   * first, check after). It used to reject the submit, which sent fully filled
   * orders to Carts. A mismatch now returns a reason; the order is created with
   * orders.offer_check set and CS must clear it ("Price checked") before
   * CONFIRMED. An error inside the check returns CHECK_UNAVAILABLE.
   */
  /**
   * The order form's BACKUP form (served by the edge when the form's settings
   * cannot load) sends `FORM_PRODUCT_PLACEHOLDER` instead of a product. Replace
   * it with the form's first active offer (offer group), else its first product
   * at the product's sale price. Returns true when it did, so the caller flags
   * the order "Check price". Mutates `orderInput.items` / `totalAmount`.
   *
   * Throws only when the form has no product at all: such a form cannot take an
   * order from the normal form either.
   */
  private async resolveBackupFormItems(orderInput: CreateOrderInput): Promise<boolean> {
    if (!orderInput.items.some((it) => it.productId === FORM_PRODUCT_PLACEHOLDER)) return false;

    let resolved: { productId: string; quantity: number; unitPrice: number; offerLabel?: string } | null = null;
    if (orderInput.campaignId) {
      const [camp] = await this.db
        .select({ productIds: schema.campaigns.productIds, offerGroupId: schema.campaigns.offerGroupId })
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, orderInput.campaignId))
        .limit(1);

      if (camp?.offerGroupId) {
        const [item] = await this.db
          .select({
            productId: schema.offerGroupItems.productId,
            label: schema.offerGroupItems.label,
            quantity: schema.offerGroupItems.quantity,
            price: schema.offerGroupItems.price,
          })
          .from(schema.offerGroupItems)
          .where(
            and(
              eq(schema.offerGroupItems.offerGroupId, camp.offerGroupId),
              eq(schema.offerGroupItems.status, 'ACTIVE'),
            ),
          )
          .orderBy(schema.offerGroupItems.sortOrder)
          .limit(1);
        if (item) {
          resolved = {
            productId: item.productId,
            quantity: item.quantity ?? 1,
            unitPrice: Number(item.price),
            offerLabel: item.label ?? undefined,
          };
        }
      }

      const firstProductId = ((camp?.productIds ?? []) as string[])[0];
      if (!resolved && firstProductId) {
        const [product] = await this.db
          .select({ id: schema.products.id, baseSalePrice: schema.products.baseSalePrice })
          .from(schema.products)
          .where(eq(schema.products.id, firstProductId))
          .limit(1);
        if (product) {
          resolved = { productId: product.id, quantity: 1, unitPrice: Number(product.baseSalePrice) };
        }
      }
    }

    if (!resolved) {
      this.logger.error(
        { campaignId: orderInput.campaignId ?? null },
        'backup order form submit: the form has no product to fill in',
      );
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'This order form has no product. Please try again later.' });
    }

    // The form's price is in the base currency (NGN); CS fixes it on the call.
    orderInput.items = [resolved];
    orderInput.totalAmount = resolved.unitPrice * resolved.quantity;
    orderInput.currencyCode = undefined;
    return true;
  }

  private async checkEdgeFormLineItems(orderInput: CreateOrderInput): Promise<OfferCheckResult | null> {
    try {
      return await this.runEdgeFormLineItemCheck(orderInput);
    } catch (err) {
      this.logger.warn(
        { campaignId: orderInput.campaignId ?? null, err: err instanceof Error ? err.message : String(err) },
        'offer check errored, order accepted and flagged CHECK_UNAVAILABLE',
      );
      return { code: 'CHECK_UNAVAILABLE', detail: 'The offer check could not run. Verify the price with the customer.' };
    }
  }

  private async runEdgeFormLineItemCheck(orderInput: CreateOrderInput): Promise<OfferCheckResult | null> {
    const campaignId = orderInput.campaignId;
    if (!campaignId) return null;
    // Human-readable submitted line, for the CS timeline note.
    const describeLine = (item: CreateOrderInput['items'][number]) =>
      `${item.offerLabel?.trim() ? `"${item.offerLabel.trim()}" ` : ''}x${item.quantity} at ${Number(item.unitPrice)}`;

    const [camp] = await this.db
      .select({
        productIds: schema.campaigns.productIds,
        formConfig: schema.campaigns.formConfig,
        offerGroupId: schema.campaigns.offerGroupId,
      })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId))
      .limit(1);

    const priceNearlyEq = (a: number, b: number) => Math.abs(a - b) < 0.02;

    // Multi-currency: the public form submits the price IN the customer's chosen
    // currency (e.g. GHS), so the tamper gate must compare against that tier's
    // per-currency price, not the base (NGN) price. Base-currency submissions
    // (the single-currency world) keep matching the base `price` exactly — the
    // per-currency branch below only engages when a non-base code is submitted.
    const submittedCode = (orderInput.currencyCode ?? '').toUpperCase();
    const [baseCur] = submittedCode
      ? await this.db
          .select({ code: schema.currencies.code })
          .from(schema.currencies)
          .where(and(eq(schema.currencies.isDefault, true), eq(schema.currencies.active, true)))
          .limit(1)
      : [];
    const baseCode = (baseCur?.code ?? 'NGN').toUpperCase();
    // Non-base only when a code was submitted AND it differs from base.
    const nonBaseCode = submittedCode && submittedCode !== baseCode ? submittedCode : null;

    if (camp?.offerGroupId) {
      const rows = await this.db
        .select({
          id: schema.offerGroupItems.id,
          productId: schema.offerGroupItems.productId,
          label: schema.offerGroupItems.label,
          price: schema.offerGroupItems.price,
          quantity: schema.offerGroupItems.quantity,
        })
        .from(schema.offerGroupItems)
        .where(
          and(
            eq(schema.offerGroupItems.offerGroupId, camp.offerGroupId),
            eq(schema.offerGroupItems.status, 'ACTIVE'),
          ),
        );

      if (rows.length === 0) {
        return { code: 'NO_ACTIVE_OFFERS', detail: 'This form has no active offers. Agree the price with the customer.' };
      }

      // For a non-base currency, load each item's per-currency price so the
      // match uses the GHS (etc.) price the form actually rendered + submitted.
      const perCurrency = nonBaseCode
        ? await this.loadOfferGroupItemPricesForCode(rows.map((r) => r.id), nonBaseCode)
        : new Map<string, number>();
      // Effective allowlist price for a tier in the submitted currency: the
      // per-currency price when set, else the base price (form falls back to
      // base when a tier has no per-currency price — mirror that here).
      const tierPrice = (r: (typeof rows)[number]): number =>
        nonBaseCode && perCurrency.has(r.id) ? perCurrency.get(r.id)! : Number(r.price);

      for (const item of orderInput.items) {
        const tierCandidates = rows.filter(
          (r) =>
            r.productId === item.productId &&
            (r.quantity ?? 1) === item.quantity &&
            priceNearlyEq(tierPrice(r), Number(item.unitPrice)),
        );

        let ok = false;
        const labelTrim = (item.offerLabel ?? '').trim();
        if (labelTrim.length > 0) {
          ok = tierCandidates.some((t) => t.label.trim() === labelTrim);
        } else if (tierCandidates.length === 1) {
          ok = true;
        }

        if (!ok) {
          const active = rows
            .filter((r) => r.productId === item.productId)
            .slice(0, 6)
            .map((r) => `"${r.label.trim()}" x${r.quantity ?? 1} at ${tierPrice(r)}`)
            .join('; ');
          return {
            code: 'PRICE_NOT_IN_OFFERS',
            detail: `Submitted ${describeLine(item)}. Active offers: ${active || 'none for this product'}.`,
          };
        }
      }
      return null;
    }

    const campaignProductId = ((camp?.productIds ?? []) as string[])[0];
    if (!campaignProductId) return null;

    const selectedIds = (
      camp?.formConfig as { selectedOfferTemplateIds?: string[] } | null | undefined
    )?.selectedOfferTemplateIds;

    const tmplConds = [
      eq(schema.offerTemplates.productId, campaignProductId),
      eq(schema.offerTemplates.status, 'ACTIVE'),
    ];
    if (selectedIds?.length) {
      tmplConds.push(inArray(schema.offerTemplates.id, selectedIds));
    }

    const allowList = await this.db
      .select({
        id: schema.offerTemplates.id,
        name: schema.offerTemplates.name,
        price: schema.offerTemplates.price,
        quantity: schema.offerTemplates.quantity,
      })
      .from(schema.offerTemplates)
      .where(and(...tmplConds));

    // id is null for synthetic tiers (embedded product offers), which have no
    // per-currency price table — they always match on base price (the form has
    // no per-currency price for them either).
    let synthetic: Array<{ id: string | null; name: string; price: string; quantity: number }> = [];

    if (allowList.length === 0) {
      const [p] = await this.db
        .select({
          baseSalePrice: schema.products.baseSalePrice,
          offers: schema.products.offers,
        })
        .from(schema.products)
        .where(eq(schema.products.id, campaignProductId))
        .limit(1);
      if (!p) {
        return { code: 'PRODUCT_MISSING', detail: "This form's product no longer exists. Check the product and price." };
      }
      const embedded = p.offers as Array<{ label?: string; qty?: number; price?: string | number }> | null;
      if (Array.isArray(embedded) && embedded.length > 0) {
        synthetic = embedded.map((o) => ({
          id: null,
          name: typeof o.label === 'string' ? o.label : 'Offer',
          price: String(o.price ?? p.baseSalePrice),
          quantity: typeof o.qty === 'number' && o.qty >= 1 ? o.qty : 1,
        }));
      } else {
        synthetic = [{ id: null, name: 'Standard', price: String(p.baseSalePrice), quantity: 1 }];
      }
    }

    const tiers: Array<{ id: string | null; name: string; price: string; quantity: number }> =
      synthetic.length ? synthetic : allowList;

    // Per-currency template prices for a non-base submission (synthetic tiers
    // have no id → always base price).
    const perCurrencyTpl = nonBaseCode
      ? await this.loadOfferTemplatePricesForCode(
          tiers.map((t) => t.id).filter((id): id is string => id != null),
          nonBaseCode,
        )
      : new Map<string, number>();
    const tplPrice = (t: (typeof tiers)[number]): number =>
      nonBaseCode && t.id && perCurrencyTpl.has(t.id) ? perCurrencyTpl.get(t.id)! : Number(t.price);

    for (const item of orderInput.items) {
      if (item.productId !== campaignProductId) {
        return { code: 'PRODUCT_NOT_ON_FORM', detail: `Submitted a product that is not this form's product (${describeLine(item)}).` };
      }

      const unitNum = Number(item.unitPrice);
      const templateQty = item.quantity;
      const labelTrim = (item.offerLabel ?? '').trim();

      const candidates = tiers.filter(
        (t) =>
          (t.quantity ?? 1) === templateQty && priceNearlyEq(tplPrice(t), unitNum),
      );

      let ok = false;
      if (labelTrim.length > 0) {
        ok = candidates.some((t) => t.name.trim() === labelTrim);
      } else if (candidates.length === 1) {
        ok = true;
      }

      if (!ok) {
        const active = tiers
          .slice(0, 6)
          .map((t) => `"${t.name.trim()}" x${t.quantity ?? 1} at ${tplPrice(t)}`)
          .join('; ');
        return {
          code: 'PRICE_NOT_IN_OFFERS',
          detail: `Submitted ${describeLine(item)}. Active offers: ${active || 'none'}.`,
        };
      }
    }
    return null;
  }

  /**
   * Per-currency prices for offer group items in ONE currency code. Used by the
   * edge-form tamper gate to match a non-base submission against the price the
   * public form actually rendered. Missing item → falls back to base (caller).
   */
  private async loadOfferGroupItemPricesForCode(
    itemIds: string[],
    code: string,
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (itemIds.length === 0) return out;
    const rows = await this.db
      .select({
        itemId: schema.offerGroupItemPrices.offerGroupItemId,
        price: schema.offerGroupItemPrices.price,
      })
      .from(schema.offerGroupItemPrices)
      .where(
        and(
          inArray(schema.offerGroupItemPrices.offerGroupItemId, itemIds),
          eq(schema.offerGroupItemPrices.currencyCode, code),
        ),
      );
    for (const r of rows) out.set(r.itemId, Number(r.price));
    return out;
  }

  /** Same as {@link loadOfferGroupItemPricesForCode} for offer template tiers. */
  private async loadOfferTemplatePricesForCode(
    templateIds: string[],
    code: string,
  ): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (templateIds.length === 0) return out;
    const rows = await this.db
      .select({
        templateId: schema.offerTemplatePrices.offerTemplateId,
        price: schema.offerTemplatePrices.price,
      })
      .from(schema.offerTemplatePrices)
      .where(
        and(
          inArray(schema.offerTemplatePrices.offerTemplateId, templateIds),
          eq(schema.offerTemplatePrices.currencyCode, code),
        ),
      );
    for (const r of rows) out.set(r.templateId, Number(r.price));
    return out;
  }

  /**
   * Resolve an order's currency code across all three order tables, in the same
   * `orders` -> `follow_up_orders` -> `cart_orders` order the rest of the shared
   * detail-page paths use. Defaults to NGN when the id is in none of them, which
   * preserves the previous behaviour for a genuinely unknown id.
   */
  private async resolveOrderCurrencyCode(orderId: string): Promise<string> {
    const [order] = await this.db
      .select({ currencyCode: schema.orders.currencyCode })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    if (order) return order.currencyCode ?? 'NGN';

    const [fu] = await this.db
      .select({ currencyCode: schema.followUpOrders.currencyCode })
      .from(schema.followUpOrders)
      .where(eq(schema.followUpOrders.id, orderId))
      .limit(1);
    if (fu) return fu.currencyCode ?? 'NGN';

    const [co] = await this.db
      .select({ currencyCode: schema.cartOrders.currencyCode })
      .from(schema.cartOrders)
      .where(eq(schema.cartOrders.id, orderId))
      .limit(1);
    if (co) return co.currencyCode ?? 'NGN';

    return 'NGN';
  }

  /**
   * The order's currency code when it differs from the company's base (default)
   * currency, else null. Non-null means preset prices must come from the
   * per-currency sibling tables (offer_template_prices / offer_group_item_prices);
   * base prices and embedded product offers are NGN only and never shown
   * relabelled with a foreign symbol.
   */
  private async nonBaseCurrencyCode(orderCurrencyCode: string | null | undefined): Promise<string | null> {
    const orderCode = (orderCurrencyCode ?? 'NGN').toUpperCase();
    const [baseCur] = await this.db
      .select({ code: schema.currencies.code })
      .from(schema.currencies)
      .where(and(eq(schema.currencies.isDefault, true), eq(schema.currencies.active, true)))
      .limit(1);
    const baseCode = (baseCur?.code ?? 'NGN').toUpperCase();
    return orderCode !== baseCode ? orderCode : null;
  }

  /**
   * Price of a preset tier in the order's currency. Base-currency order: the
   * base price. Foreign-currency order: the per-currency price, or null when the
   * tier is not priced in that currency (absent or <= 0), so the caller drops it.
   * Same rule as the forms, which hide an unpriced tier.
   */
  private presetTierPrice(
    nonBaseCode: string | null,
    id: string,
    basePrice: string | number,
    perCurrency: Map<string, number>,
  ): number | null {
    if (!nonBaseCode) return Number(basePrice);
    const priced = perCurrency.get(id);
    return priced != null && priced > 0 ? priced : null;
  }

  /**
   * Offer tiers, priced in the order's currency, for the product-swap picker in
   * the Adjust order items modal. Every product passed in is returned, with or
   * without offers: one with no offers in this currency is still pickable and the
   * modal falls back to Custom entry. Hiding offer-less products left a ZK order
   * able to pick only the product it already had (ticket 2026-11-21).
   *
   * - Base-currency order: embedded product offers, else active offer templates.
   * - Foreign-currency order: active offer templates that HAVE a price in that
   *   currency. Embedded offers and template base prices are NGN only, so they
   *   are never shown relabelled with a foreign symbol.
   */
  async listProductsForAdjustOffers(
    orderId: string,
    products: Array<{ id: string; name: string; offers?: unknown; baseSalePrice?: string | number | null }>,
  ): Promise<
    Array<{ id: string; name: string; offers: Array<{ label: string; qty: number; price: number }> }>
  > {
    if (products.length === 0) return [];
    const nonBaseCode = await this.nonBaseCurrencyCode(await this.resolveOrderCurrencyCode(orderId));

    const templates = await this.db
      .select({
        id: schema.offerTemplates.id,
        productId: schema.offerTemplates.productId,
        name: schema.offerTemplates.name,
        price: schema.offerTemplates.price,
        quantity: schema.offerTemplates.quantity,
      })
      .from(schema.offerTemplates)
      .where(
        and(
          inArray(
            schema.offerTemplates.productId,
            products.map((p) => p.id),
          ),
          eq(schema.offerTemplates.status, 'ACTIVE'),
        ),
      )
      // Stable order: the modal auto-selects the first tier on a product swap.
      .orderBy(
        asc(schema.offerTemplates.quantity),
        asc(schema.offerTemplates.price),
        asc(schema.offerTemplates.id),
      );
    const perCurrency = nonBaseCode
      ? await this.loadOfferTemplatePricesForCode(templates.map((t) => t.id), nonBaseCode)
      : new Map<string, number>();

    type AdjustOffer = { label: string; qty: number; price: number };
    const templateOffers = new Map<string, AdjustOffer[]>();
    for (const t of templates) {
      const price = this.presetTierPrice(nonBaseCode, t.id, t.price, perCurrency);
      if (price == null) continue;
      const list = templateOffers.get(t.productId) ?? [];
      list.push({ label: t.name, qty: t.quantity ?? 1, price });
      templateOffers.set(t.productId, list);
    }

    return products.map((p) => {
      let offers: AdjustOffer[] = [];
      if (!nonBaseCode && Array.isArray(p.offers) && p.offers.length > 0) {
        offers = (p.offers as Array<{ label?: unknown; qty?: unknown; price?: unknown }>)
          .map((o) => ({
            label: typeof o.label === 'string' ? o.label : 'Offer',
            qty: typeof o.qty === 'number' && o.qty >= 1 ? o.qty : 1,
            // An embedded offer without a price falls back to the product's base
            // sale price, as in listOrderItemOffers (never a silent 0).
            price: Number(o.price ?? p.baseSalePrice ?? Number.NaN),
          }))
          .filter((o) => Number.isFinite(o.price) && o.price > 0);
      }
      if (offers.length === 0) offers = templateOffers.get(p.id) ?? [];
      return { id: p.id, name: p.name, offers };
    });
  }

  /**
   * Campaign-scoped offer tiers for each product on an order. Powers the
   * "select an offer" picker in the Adjust order items modal — picking a tier
   * sets quantity + unit price together so a bundled discount applies instead
   * of hand-editing the amount. Tier resolution mirrors the edge-form tamper
   * check (`checkEdgeFormLineItems`): offer group → campaign-selected
   * offer templates → embedded product offers → a single "Standard" base tier.
   * Returns an empty tier list for products with no offers (UI falls back to
   * manual "Custom" entry).
   */
  /**
   * Resolve the fields `listOrderItemOffers` needs (currency, campaign, MB
   * attribution for the read check, and the product ids on the order) from
   * whichever of the three order tables holds this id. Probed in the same
   * `orders` -> `follow_up_orders` -> `cart_orders` order as every other shared
   * detail-page path. Returns null when no table holds it.
   */
  private async resolveOrderForOffers(orderId: string): Promise<
    | {
        order: { currencyCode: string | null; campaignId: string | null; mediaBuyerId: string | null };
        productIds: string[];
      }
    | null
  > {
    const [order] = await this.db
      .select({
        currencyCode: schema.orders.currencyCode,
        campaignId: schema.orders.campaignId,
        mediaBuyerId: schema.orders.mediaBuyerId,
      })
      .from(schema.orders)
      .where(and(eq(schema.orders.id, orderId), isNull(schema.orders.deletedAt)))
      .limit(1);
    if (order) {
      const rows = await this.db
        .select({ productId: schema.orderItems.productId })
        .from(schema.orderItems)
        .where(eq(schema.orderItems.orderId, orderId));
      return { order, productIds: rows.map((r) => r.productId) };
    }

    const [fu] = await this.db
      .select({
        currencyCode: schema.followUpOrders.currencyCode,
        campaignId: schema.followUpOrders.campaignId,
        mediaBuyerId: schema.followUpOrders.mediaBuyerId,
      })
      .from(schema.followUpOrders)
      .where(eq(schema.followUpOrders.id, orderId))
      .limit(1);
    if (fu) {
      const rows = await this.db
        .select({ productId: schema.followUpOrderItems.productId })
        .from(schema.followUpOrderItems)
        .where(eq(schema.followUpOrderItems.followUpOrderId, orderId));
      return { order: fu, productIds: rows.map((r) => r.productId) };
    }

    const [co] = await this.db
      .select({
        currencyCode: schema.cartOrders.currencyCode,
        campaignId: schema.cartOrders.campaignId,
        mediaBuyerId: schema.cartOrders.mediaBuyerId,
      })
      .from(schema.cartOrders)
      .where(eq(schema.cartOrders.id, orderId))
      .limit(1);
    if (co) {
      const rows = await this.db
        .select({ productId: schema.cartOrderItems.productId })
        .from(schema.cartOrderItems)
        .where(eq(schema.cartOrderItems.cartOrderId, orderId));
      return { order: co, productIds: rows.map((r) => r.productId) };
    }

    return null;
  }

  async listOrderItemOffers(orderId: string, actor: SessionUser) {
    // Resolve across all three order tables — the offer picker in the Adjust
    // modal is on the SHARED detail page, so this id may be a cart or follow-up
    // order. Looking only at `orders` threw NOT_FOUND for those, which the web
    // loader swallowed into an empty offer list: CS saw no preset tiers on cart
    // and follow-up orders and had to key every price in by hand.
    const resolved = await this.resolveOrderForOffers(orderId);
    if (!resolved) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }
    const { order, productIds } = resolved;
    this.assertActorMayViewOrderForRead(actor, order);

    const orderProductIds = [...new Set(productIds)];
    if (orderProductIds.length === 0) return [];

    // Per-currency offer pricing: for a non-base-currency order (e.g. GHS), each
    // preset offer must show ITS OWN price in that currency (from the sibling
    // offer_template_prices / offer_group_item_prices tables), not the base (NGN)
    // price relabelled with the foreign symbol. A tier with no price in that
    // currency is dropped, as the forms hide it.
    const nonBaseCode = await this.nonBaseCurrencyCode(order.currencyCode);

    type Tier = { label: string; quantity: number; unitPrice: number };
    const tiersByProduct = new Map<string, Tier[]>();

    if (order.campaignId) {
      const [camp] = await this.db
        .select({
          productIds: schema.campaigns.productIds,
          formConfig: schema.campaigns.formConfig,
          offerGroupId: schema.campaigns.offerGroupId,
        })
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, order.campaignId))
        .limit(1);

      if (camp?.offerGroupId) {
        const rows = await this.db
          .select({
            id: schema.offerGroupItems.id,
            productId: schema.offerGroupItems.productId,
            label: schema.offerGroupItems.label,
            price: schema.offerGroupItems.price,
            quantity: schema.offerGroupItems.quantity,
          })
          .from(schema.offerGroupItems)
          .where(
            and(
              eq(schema.offerGroupItems.offerGroupId, camp.offerGroupId),
              eq(schema.offerGroupItems.status, 'ACTIVE'),
            ),
          );
        // Per-currency prices keyed by offer-group-item id; a tier with no price
        // in the order's currency is dropped (the form hides it too).
        const perCurrency = nonBaseCode
          ? await this.loadOfferGroupItemPricesForCode(rows.map((r) => r.id), nonBaseCode)
          : new Map<string, number>();
        for (const r of rows) {
          const unitPrice = this.presetTierPrice(nonBaseCode, r.id, r.price, perCurrency);
          if (unitPrice == null) continue;
          const list = tiersByProduct.get(r.productId) ?? [];
          list.push({ label: r.label, quantity: r.quantity ?? 1, unitPrice });
          tiersByProduct.set(r.productId, list);
        }
      } else {
        const campaignProductId = ((camp?.productIds ?? []) as string[])[0];
        if (campaignProductId) {
          const selectedIds = (
            camp?.formConfig as { selectedOfferTemplateIds?: string[] } | null | undefined
          )?.selectedOfferTemplateIds;
          const tmplConds = [
            eq(schema.offerTemplates.productId, campaignProductId),
            eq(schema.offerTemplates.status, 'ACTIVE'),
          ];
          if (selectedIds?.length) {
            tmplConds.push(inArray(schema.offerTemplates.id, selectedIds));
          }
          const templates = await this.db
            .select({
              id: schema.offerTemplates.id,
              name: schema.offerTemplates.name,
              price: schema.offerTemplates.price,
              quantity: schema.offerTemplates.quantity,
            })
            .from(schema.offerTemplates)
            .where(and(...tmplConds));

          const perCurrency = nonBaseCode
            ? await this.loadOfferTemplatePricesForCode(templates.map((t) => t.id), nonBaseCode)
            : new Map<string, number>();
          let tiers: Tier[] = templates.flatMap((t) => {
            const unitPrice = this.presetTierPrice(nonBaseCode, t.id, t.price, perCurrency);
            return unitPrice == null ? [] : [{ label: t.name, quantity: t.quantity ?? 1, unitPrice }];
          });

          // Embedded product offers + baseSalePrice are BASE-currency (NGN) only —
          // they have no per-currency sibling. For a foreign-currency order we skip
          // them (leaving no presets → the modal offers Custom entry) rather than
          // show an NGN price mislabelled with the foreign symbol.
          if (tiers.length === 0 && !nonBaseCode) {
            const [p] = await this.db
              .select({
                baseSalePrice: schema.products.baseSalePrice,
                offers: schema.products.offers,
              })
              .from(schema.products)
              .where(eq(schema.products.id, campaignProductId))
              .limit(1);
            const embedded = (p?.offers ?? []) as Array<{
              label?: string;
              qty?: number;
              price?: string | number;
            }>;
            if (Array.isArray(embedded) && embedded.length > 0) {
              tiers = embedded.map((o) => ({
                label: typeof o.label === 'string' ? o.label : 'Offer',
                quantity: typeof o.qty === 'number' && o.qty >= 1 ? o.qty : 1,
                unitPrice: Number(o.price ?? p?.baseSalePrice ?? 0),
              }));
            } else if (p) {
              tiers = [{ label: 'Standard', quantity: 1, unitPrice: Number(p.baseSalePrice) }];
            }
          }
          if (tiers.length > 0) {
            tiersByProduct.set(campaignProductId, tiers);
          }
        }
      }
    }

    // Fallback for products without campaign-scoped offers (e.g. offline orders):
    // load offer templates or embedded product offers.
    const missingProductIds = orderProductIds.filter((id) => !tiersByProduct.has(id));
    if (missingProductIds.length > 0) {
      // Try offer templates first
      const templates = await this.db
        .select({
          id: schema.offerTemplates.id,
          productId: schema.offerTemplates.productId,
          name: schema.offerTemplates.name,
          price: schema.offerTemplates.price,
          quantity: schema.offerTemplates.quantity,
        })
        .from(schema.offerTemplates)
        .where(
          and(
            inArray(schema.offerTemplates.productId, missingProductIds),
            eq(schema.offerTemplates.status, 'ACTIVE'),
          ),
        );
      const perCurrency = nonBaseCode
        ? await this.loadOfferTemplatePricesForCode(templates.map((t) => t.id), nonBaseCode)
        : new Map<string, number>();
      for (const t of templates) {
        const unitPrice = this.presetTierPrice(nonBaseCode, t.id, t.price, perCurrency);
        if (unitPrice == null) continue;
        const list = tiersByProduct.get(t.productId) ?? [];
        list.push({ label: t.name, quantity: t.quantity ?? 1, unitPrice });
        tiersByProduct.set(t.productId, list);
      }

      // For any still missing, fall back to embedded product offers. These are
      // BASE-currency (NGN) only (no per-currency sibling), so skip them for a
      // foreign-currency order — the modal falls back to Custom entry.
      const stillMissing = nonBaseCode
        ? []
        : missingProductIds.filter((id) => !tiersByProduct.has(id));
      if (stillMissing.length > 0) {
        const products = await this.db
          .select({
            id: schema.products.id,
            baseSalePrice: schema.products.baseSalePrice,
            offers: schema.products.offers,
          })
          .from(schema.products)
          .where(inArray(schema.products.id, stillMissing));
        for (const p of products) {
          const embedded = (p.offers ?? []) as Array<{
            label?: string;
            qty?: number;
            price?: string | number;
          }>;
          if (Array.isArray(embedded) && embedded.length > 0) {
            tiersByProduct.set(
              p.id,
              embedded.map((o) => ({
                label: typeof o.label === 'string' ? o.label : 'Offer',
                quantity: typeof o.qty === 'number' && o.qty >= 1 ? o.qty : 1,
                unitPrice: Number(o.price ?? p.baseSalePrice ?? 0),
              })),
            );
          }
        }
      }
    }

    return orderProductIds.map((productId) => ({
      productId,
      offers: tiersByProduct.get(productId) ?? [],
    }));
  }

  /**
   * Resolve a `cartId` to one that is safe to store on `orders.cart_id`.
   *
   * PILLAR 1. `orders.cart_id` has an FK to `cart_abandonments(id)` (migration
   * 0142), and the column exists only so HoCS can filter "Recovered from cart"
   * on /admin/sales/orders. It carries no money and no lifecycle meaning — but
   * because the insert passed the id straight through, an id with no matching
   * cart row raised `orders_cart_id_fkey` and destroyed the WHOLE order.
   *
   * That is reachable on the happy path, not just in theory. Carts are upserted
   * on (campaign_id, phone_hash) with the id generated server-side, and the edge
   * worker's `/cart` returns `{ buffered: true }` with NO id when the API is
   * briefly 5xx — the row goes to QStash and lands later. A form session that
   * had already captured a cart id keeps it, so the order can arrive carrying an
   * id whose row is still queued. Prod saw a burst of these while 58 carts and
   * 40 cart-linked orders in the same window succeeded: a narrow race, and every
   * loss was an order the customer believed they had placed.
   *
   * So: verify, and drop the tag rather than the order. A lookup failure is
   * swallowed for the same reason — degrade to an untagged order, never a lost
   * one. This mirrors the attribution read further down, which has always done
   * `if (cart)` instead of assuming the row exists.
   *
   * The cart is still marked CONVERTED separately via `cartService.convert`,
   * which is already `.catch(() => {})` on every call site.
   */
  private async resolveStorableCartId(cartId: string | null | undefined): Promise<string | null> {
    if (!cartId) return null;
    try {
      const rows = await this.db
        .select({ id: schema.cartAbandonments.id })
        .from(schema.cartAbandonments)
        .where(eq(schema.cartAbandonments.id, cartId))
        .limit(1);
      if (rows.length > 0) return cartId;
      this.logger.warn(
        `Order create: cartId ${cartId} has no cart_abandonments row (cart save likely still buffered) — storing NULL so the order is not lost`,
      );
      return null;
    } catch (err) {
      this.logger.warn(
        `Order create: could not verify cartId ${cartId} (${(err as Error)?.message ?? err}) — storing NULL`,
      );
      return null;
    }
  }

  /**
   * Create a new order with status UNPROCESSED.
   * Called by Edge Worker or admin manual entry.
   * When paymentMethod is PAY_ONLINE, initializes Paystack and returns authorizationUrl for redirect.
   */
  async create(
    input: CreateOrderInput & { cartId?: string },
    actorId: string | null,
    orderSource?: 'edge-form' | 'offline' | null,
    /** captureSource: internal marker, see orders.capture_source (migration 0353). */
    opts?: {
      isFollowUp?: boolean;
      captureSource?: typeof UNSUBMITTED_FORM_CAPTURE_SOURCE | typeof EXTERNAL_FORM_CAPTURE_SOURCE;
      /** Price check result computed by the caller (external form intake has no campaign). */
      offerCheck?: OfferCheckResult | null;
      /**
       * The caller found this submit is an exact repeat of an existing order
       * (external form: same MB, phone, product, quantity and total within 2
       * minutes). The order is still created, flagged Duplicate of that order.
       */
      repeatOfOrderId?: string;
    },
  ): Promise<{ id?: string; authorizationUrl?: string; duplicateRecorded?: true; alreadySubmitted?: true }> {
    const { cartId, ...orderInput } = input;
    // Pay online never rejects (Order Capture, LOCKED; owner 2026-12-08). An
    // order that cannot start an online payment (no valid email, not naira,
    // Paystack not set up) is created as Pay on delivery and the reason goes on
    // its timeline. Rules: apps/api/src/payments/online-payment.ts.
    const payPrecheck = onlinePaymentPrecheck({
      paymentMethod: orderInput.paymentMethod,
      customerEmail: orderInput.customerEmail,
      currencyCode: orderInput.currencyCode,
      paystackConfigured: this.paystackService.isConfigured(),
    });
    const paymentMethod: PaymentMethod = payPrecheck.paymentMethod;
    let paymentSkipReason: OnlinePaymentSkipReason | null = payPrecheck.skipReason;

    // Backup order form (shown when the form's settings could not load): the
    // customer could not pick a product, so use the form's own first product
    // and offer. The order is flagged "Check price" below so CS confirms
    // product, quantity and price on the call. Never rejects.
    const fromBackupForm = await this.resolveBackupFormItems(orderInput);

    // Set when the customer submitted without a delivery state and we filled in
    // the country's main state (owner decision 2026-12-07). No automated
    // comment is posted on the order (owner 2026-12-07: CS saw it as spam).
    let deliveryStateFallback: string | null = null;
    // Required form questions the submit arrived without; noted for CS below.
    let missingCustomFormLabels: string[] = [];
    const needsStateFallback = !(orderInput.deliveryState ?? '').trim();

    if (orderInput.campaignId) {
      const [campaignRow] = await this.db
        .select({ formConfig: schema.campaigns.formConfig, mediaBuyerId: schema.campaigns.mediaBuyerId })
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, orderInput.campaignId))
        .limit(1);

      // NEVER BLOCK ON THE STATE. A missing delivery state stopped ~283
      // customers in two weeks (Nov 23 to Dec 7 2026) who then ended up in
      // Carts. The form now submits without one and we use the form's / the
      // country's main state (Nigeria = Lagos). Silent fill-in, never throws.
      if (needsStateFallback) {
        const fc = (campaignRow?.formConfig ?? {}) as { deliveryStateOptions?: unknown; deliveryCountry?: unknown };
        deliveryStateFallback = fallbackDeliveryState({
          currencyCode: orderInput.currencyCode ?? null,
          formCountry: typeof fc.deliveryCountry === 'string' ? fc.deliveryCountry : null,
          formStateOptions: Array.isArray(fc.deliveryStateOptions)
            ? fc.deliveryStateOptions.filter((o): o is string => typeof o === 'string')
            : null,
        });
        orderInput.deliveryState = deliveryStateFallback;
      }

      // GUARANTEE MB ATTRIBUTION — never reject.
      // The form payload MAY omit mediaBuyerId (tampered/cached/older form, or a
      // direct API post), but every campaign has a NOT-NULL media_buyer_id. When
      // the payload doesn't carry one, derive it from the campaign so the order,
      // its metrics, and any cross-funnel attempt are always attributed. This is
      // a silent fill-in (same pattern as cart-recovery below) — it must NEVER
      // block a submission. Freeze-safe: no throw, reuses this existing fetch.
      if (!orderInput.mediaBuyerId && campaignRow?.mediaBuyerId) {
        orderInput.mediaBuyerId = campaignRow.mediaBuyerId;
      }

      const customFieldsRaw = (campaignRow?.formConfig as { customFields?: unknown } | null | undefined)?.customFields;
      if (Array.isArray(customFieldsRaw) && customFieldsRaw.length > 0) {
        const parsed = z.array(customFormFieldSchema).safeParse(customFieldsRaw);
        if (parsed.success) {
          const missing = getMissingRequiredCustomFormLabels(parsed.data, orderInput.customFields);
          // Never rejects (catch first, check after): a page opened before a
          // required question was added, or the backup form, sends without it.
          // The order is created and CS is told which answers to ask for.
          if (missing.length > 0) missingCustomFormLabels = missing;
        } else {
          this.logger.debug(
            { campaignId: orderInput.campaignId, zodError: parsed.error.flatten() },
            'Campaign formConfig.customFields failed schema — skipping required-field API check',
          );
        }
      }
    }

    // No campaign (manual / API entry): same never-block state fallback, by currency.
    if (needsStateFallback && !(orderInput.deliveryState ?? '').trim()) {
      deliveryStateFallback = fallbackDeliveryState({ currencyCode: orderInput.currencyCode ?? null });
      orderInput.deliveryState = deliveryStateFallback;
    }



    // Repeat handling for edge-form orders is the API's job (the edge worker
    // keeps no KV dedup). A double tap, refresh, retry or QStash replay can
    // deliver the identical submission more than once: since 2026-12-17 each
    // one is created and flagged Duplicate of the first (exact-repeat flag
    // below), never rejected (rejecting edge-form orders caused the 2026-05-19
    // false-positive incident).
    //
    // RACE CONDITION FIX (2026-05-24, hardened 2026-05-29):
    // Concurrent edge-form submissions for the same phone can race past the
    // dedup SELECT before either INSERT commits. We acquire a PostgreSQL
    // advisory lock keyed on the phone hash BEFORE the dedup check.
    // If the lock is contended, we spin-retry up to 5×200ms so the second
    // request sees the first's INSERT. Advisory locks only affect same-phone.
    let advisoryLockAcquired = false;
    let advisoryLockKey1 = 0;
    let advisoryLockKey2 = 0;
    // Declared here so they're accessible after the try/finally block.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let order!: any;
    let servicingBranchId: string | null = null;
    // Set when the company's duplicate rules say "create and flag": the order is still created.
    let intakeFlagWinner: DedupWinner | null = null;
    // Set when the submit is an exact repeat (same phone, form, products,
    // quantities and total within 2 minutes). Created and flagged, never returned.
    let exactRepeatWinner: DedupWinner | null = null;
    // "Check price" result, set after the early-return guards below.
    let offerCheck: OfferCheckResult | null = null;
    if (orderSource === 'edge-form' && orderInput.customerPhoneHash) {
      const hashHex = orderInput.customerPhoneHash.slice(0, 16);
      advisoryLockKey1 = parseInt(hashHex.slice(0, 8), 16) | 0;
      advisoryLockKey2 = parseInt(hashHex.slice(8, 16), 16) | 0;
      // Spin-retry advisory lock (YNS-12351/12352 fix, 2026-05-29):
      // The old code used a single try_advisory_lock and proceeded immediately
      // on failure, letting both concurrent requests race past the dedup SELECT.
      // Now we retry up to 5×200ms so the second request waits for the first
      // to INSERT, then the dedup SELECT catches it.
      //
      // NOTE (2026-08-18): this session-lock is inherently best-effort under
      // postgres.js pooling — the lock lives on the pooled connection that ran
      // the SELECT, and the finally-block unlock may target a different pooled
      // connection. It is NOT the authoritative guard. The authoritative
      // same-phone serialization for the edge path is the 2-minute same-form
      // idempotency SELECT + the 14-day dedup SELECT below (both of which return
      // idempotently / record-CFA rather than reject — the freeze-safe contract).
      // A fully-atomic fix (pg_advisory_xact_lock co-located with the dedup
      // SELECT + INSERT in one tx, as done for createOffline /
      // createDeliveredFollowUp) is deferred as a separate, sign-off-gated change
      // on this frozen path.
      const lockResult = await this.db.execute<{ acquired: boolean }>(
        sql`SELECT pg_try_advisory_lock(${advisoryLockKey1}, ${advisoryLockKey2}) AS acquired`,
      );
      const lockRows = Array.isArray(lockResult) ? lockResult : (lockResult as unknown as { rows: Array<{ acquired: boolean }> })?.rows ?? [];
      advisoryLockAcquired = lockRows[0]?.acquired === true;
      if (!advisoryLockAcquired) {
        for (let attempt = 0; attempt < 5 && !advisoryLockAcquired; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          const retryResult = await this.db.execute<{ acquired: boolean }>(
            sql`SELECT pg_try_advisory_lock(${advisoryLockKey1}, ${advisoryLockKey2}) AS acquired`,
          );
          const retryRows = Array.isArray(retryResult) ? retryResult : (retryResult as unknown as { rows: Array<{ acquired: boolean }> })?.rows ?? [];
          advisoryLockAcquired = retryRows[0]?.acquired === true;
        }
        if (!advisoryLockAcquired) {
          this.logger.warn(
            { phoneHash: orderInput.customerPhoneHash.slice(0, 12) + '…' },
            'advisory lock contended after 5 retries — proceeding with dedup SELECT only',
          );
        }
      }
    }
    try {
    // MARKETING branch — the campaign/form branch this order is attributed to.
    const branchId = await this.resolveBranchIdForNewOrder({
      campaignId: orderInput.campaignId ?? null,
      mediaBuyerId: orderInput.mediaBuyerId ?? null,
      fallbackBranchId: null,
    });

    // CS SERVICING branch — which branch's CS team works this order.
    servicingBranchId = branchId;
    if (branchId) {
      const primaryProductId = orderInput.items[0]?.productId ?? null;
      // Multi-country: steer the order to a servicing branch by its country
      // (currency) as well as product. Mirrors the stamp at create (line ~2528):
      // missing/blank → NGN, so single-currency orders route exactly as before.
      const routingCurrency = orderInput.currencyCode
        ? orderInput.currencyCode.toUpperCase()
        : 'NGN';
      const servicingBranch = await this.csOrderRouting.resolveServicingBranchForProduct(
        branchId,
        primaryProductId,
        routingCurrency,
      );
      if (servicingBranch) {
        servicingBranchId = servicingBranch;
      }
    }

    // Per-company duplicate rules (DUPLICATE_RULES): intakeBlock. Default OFF;
    // BLOCK = the previous behaviour.
    const intakeRules = orderSource === 'edge-form' ? await this.duplicateRulesFor(branchId) : null;

    // Exact repeat (same phone + same form + same products, quantities and
    // total within 2 minutes): let it in and flag it Duplicate of the first
    // order (owner 2026-12-17, replaces the double-tap guard that returned the
    // first order). Not a setting: flagged whatever the company's duplicate
    // rules say, and never blocked by them. The flag is a label only; where the
    // company's clean-up is on, the 2-hourly clean-up clears early-stage repeats.
    // System resends (edge worker Redis / QStash retries) land here too.
    if (opts?.repeatOfOrderId) {
      exactRepeatWinner = await this.loadOrderAsDedupWinner(opts.repeatOfOrderId);
    } else if (orderSource === 'edge-form' && orderInput.customerPhoneHash && orderInput.campaignId) {
      const twoMinAgo = new Date(Date.now() - 2 * 60 * 1000);
      const recentSameForm = await this.db
        .select({
          id: schema.orders.id,
          totalAmount: schema.orders.totalAmount,
          mediaBuyerId: schema.orders.mediaBuyerId,
          status: schema.orders.status,
          createdAt: schema.orders.createdAt,
          campaignId: schema.orders.campaignId,
          orderNumber: schema.orders.orderNumber,
        })
        .from(schema.orders)
        .where(
          and(
            eq(schema.orders.customerPhoneHash, orderInput.customerPhoneHash),
            eq(schema.orders.campaignId, orderInput.campaignId),
            gte(schema.orders.createdAt, twoMinAgo),
            isNull(schema.orders.deletedAt),
            notInArray(schema.orders.status, ['CANCELLED', 'DELETED']),
          ),
        )
        .orderBy(desc(schema.orders.createdAt))
        .limit(5);
      const exactRepeat = recentSameForm.length === 0 ? undefined : await (async () => {
        const items = await this.db
          .select({ orderId: schema.orderItems.orderId, productId: schema.orderItems.productId, quantity: schema.orderItems.quantity })
          .from(schema.orderItems)
          .where(inArray(schema.orderItems.orderId, recentSameForm.map((r) => r.id)));
        const want = itemsSignature(orderInput.items);
        return recentSameForm.find(
          (r) =>
            itemsSignature(items.filter((i) => i.orderId === r.id)) === want &&
            sameMoney(r.totalAmount, orderInput.totalAmount),
        );
      })();
      if (exactRepeat) {
        this.logger.log(
          { existingId: exactRepeat.id, phoneHash: orderInput.customerPhoneHash.slice(0, 12) + '…', campaignId: orderInput.campaignId },
          'exact repeat within 2min: creating and flagging as duplicate',
        );
        exactRepeatWinner = {
          id: exactRepeat.id,
          mediaBuyerId: exactRepeat.mediaBuyerId ?? null,
          status: exactRepeat.status,
          createdAt: exactRepeat.createdAt,
          source: 'orders',
          campaignId: exactRepeat.campaignId ?? null,
          orderNumber: exactRepeat.orderNumber ?? null,
        };
      }
    }
    if (exactRepeatWinner) intakeFlagWinner = exactRepeatWinner;

    // The customer's properly filled form was already created as an order because
    // they had not pressed submit (capture_source UNSUBMITTED_FORM). If the same
    // browser now submits the same form, return that order: they see "already
    // submitted" and CS keeps one order (owner decision 2026-10-07). Never
    // rejects; an idempotent return (the exact-repeat check above flags instead). No
    // timeline note: the order must look like any other order to CS (owner).
    // Only the SAME order counts: same form, same customer (phone hash or last 9
    // digits), same product and quantity, within 24h, and the
    // captured order not yet confirmed. Anything different is a real new order
    // and is created normally (nothing a customer submits is dropped).
    if (orderSource === 'edge-form' && !opts?.captureSource && orderInput.campaignId && orderInput.items.length > 0) {
      const tail = (orderInput.customerPhone ?? '').replace(/\D/g, '').slice(-9);
      // Same PHONE is required (hash or last 9 digits). The browser session alone
      // is not enough: the same browser can order for a relative or fix a typo.
      const samePerson = [
        ...(orderInput.customerPhoneHash ? [eq(schema.orders.customerPhoneHash, orderInput.customerPhoneHash)] : []),
        ...(tail.length === 9 ? [sql`right(regexp_replace(coalesce(${schema.orders.customerPhone}, ''), '\\D', '', 'g'), 9) = ${tail}`] : []),
      ];
      const candidates = samePerson.length === 0 ? [] : await this.db
        .select({ id: schema.orders.id })
        .from(schema.orders)
        .where(
          and(
            or(...samePerson),
            eq(schema.orders.campaignId, orderInput.campaignId),
            eq(schema.orders.captureSource, UNSUBMITTED_FORM_CAPTURE_SOURCE),
            isNull(schema.orders.deletedAt),
            inArray(schema.orders.status, ['UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED']),
            gte(schema.orders.createdAt, new Date(Date.now() - LATER_SUBMIT_WINDOW_HOURS * 60 * 60 * 1000)),
          ),
        )
        .orderBy(desc(schema.orders.createdAt))
        .limit(5);
      const wanted = orderInput.items.map((it) => `${it.productId}:${it.quantity}`).sort().join('|');
      for (const cand of candidates) {
        const lines = await this.db
          .select({ productId: schema.orderItems.productId, quantity: schema.orderItems.quantity })
          .from(schema.orderItems)
          .where(eq(schema.orderItems.orderId, cand.id));
        if (lines.map((l) => `${l.productId}:${l.quantity}`).sort().join('|') !== wanted) continue;
        if (cartId) {
          await this.cartService.convert(cartId, cand.id, actorId ?? undefined).catch(() => {});
        }
        return { id: cand.id, alreadySubmitted: true };
      }
    }

    // Universal 14-day dedup:
    // Same phone + any overlapping product within 14 days = duplicate.
    // Duplicates are recorded in cross_funnel_attempts for MB visibility.
    // No order is created. Customer still sees success (pixel fires, redirect works).
    // Per-company intakeBlock: BLOCK (this), FLAG (order created + flagged), OFF.
    const intakeMode = intakeRules?.intakeBlock.mode ?? 'BLOCK';
    if (orderSource === 'edge-form' && orderInput.customerPhoneHash && intakeMode !== 'OFF' && !exactRepeatWinner) {
      const productIds = orderInput.items.map((i) => i.productId);
      const winner = await this.findExistingOrderForDedup(
        orderInput.customerPhoneHash,
        productIds,
        // Skip cart_orders as a dedup winner for edge-form submissions.
        // A real form submit must always win over a cart order created by the
        // 5-min abandonment cron — otherwise the cron "steals" the submission
        // and the customer ends up in the cart pipeline instead of orders.
        // After the order is created we supersede any matching cart order below.
        { skipCartOrders: true, windowDays: intakeRules?.intakeBlock.windowDays },
      );
      this.logger.log(
        { phoneHash: orderInput.customerPhoneHash.slice(0, 12) + '…', productIds, winnerFound: !!winner, winnerId: winner?.id, intakeMode },
        'universal dedup check result',
      );
      if (winner && intakeMode === 'FLAG') {
        // Create the order anyway; it is flagged below for CS to review.
        intakeFlagWinner = winner;
      } else if (winner) {
        // Always record the cross-funnel attempt — even without mediaBuyerId.
        // orderInput.mediaBuyerId is now campaign-derived (see the guarantee
        // above), so for any campaign submission it is set; winner's MB is a
        // further fallback so the CFA row is never orphaned.
        const cfaMbId = orderInput.mediaBuyerId ?? winner.mediaBuyerId ?? null;
        // Recorded UNCONDITIONALLY (0346 made media_buyer_id nullable). A blocked
        // submission with no resolvable MB used to be dropped entirely — the only
        // case where a rejected order left no trace a human could find. An
        // unattributed row is invisible to an individual MB but visible to
        // Admin/HoM via branch_id, which beats no row at all.
        {
          try {
            await this.recordCrossFunnelAttempt({
              customerPhoneHash: orderInput.customerPhoneHash,
              customerPhone: orderInput.customerPhone ?? null,
              customerName: orderInput.customerName,
              productIds,
              mediaBuyerId: cfaMbId,
              campaignId: orderInput.campaignId ?? null,
              branchId: branchId ?? null,
              // Denormalize the winner's identity (source table + campaign +
              // number + status) so the cross-funnel page renders it correctly
              // even when the winner lives in cart_orders / follow_up_orders and
              // has no `orders` row to join to (mig 0305).
              winner: {
                id: winner.id,
                mediaBuyerId: winner.mediaBuyerId ?? '',
                source: winner.source,
                campaignId: winner.campaignId,
                orderNumber: winner.orderNumber,
                status: winner.status,
              },
            });
            // Notify the runner-up MB that their submission came in but matched an
            // existing order (so it did NOT become a second order). Without this, the
            // MB sees "success" on the form but no order in their list and reports the
            // form "isn't tracking". Fire-and-forget (enqueueCreate never awaits) and
            // wrapped so it can NEVER throw into the frozen create() path.
            // Only notifiable when an MB was actually resolved.
            try {
              if (cfaMbId) this.notifications.enqueueCreate({
                userId: cfaMbId,
                type: 'order:duplicate_blocked',
                title: 'A submission matched an existing order',
                body: 'A customer submitted your form, but it matched an order already placed for the same customer and product recently, so no new order was created. See it in Cross-funnel.',
                data: {
                  campaignId: orderInput.campaignId ?? null,
                  winnerOrderId: winner.id,
                  productId: productIds[0] ?? null,
                },
              });
            } catch {
              // Notification is best-effort — never let it affect the block.
            }
          } catch (cfaErr) {
            // DIAGNOSTIC (Phase 1): the order is still correctly blocked, but the
            // MB will NOT see this attempt in Cross-funnel. Emit a durable, greppable
            // event so silent losses are observable instead of guessed at.
            this.logger.error(
              {
                event: 'cfa_insert_failed',
                err: cfaErr instanceof Error ? cfaErr.message : String(cfaErr),
                campaignId: orderInput.campaignId ?? null,
                mediaBuyerId: cfaMbId,
                winnerId: winner.id,
              },
              'cross-funnel attempt insert failed — dedup still blocks the order; MB will not see this attempt',
            );
          }
        }
        if (!cfaMbId) {
          // The attempt IS recorded (unattributed) but no individual MB will see
          // it, and none was notified. Kept as a warning so the data gap stays
          // observable. Should be near-zero now that MB is campaign-derived.
          this.logger.warn(
            {
              event: 'cfa_recorded_no_mb',
              campaignId: orderInput.campaignId ?? null,
              winnerId: winner.id,
              orderSource,
            },
            'duplicate blocked with no MB resolvable — cross-funnel attempt recorded UNATTRIBUTED (Admin/HoM only)',
          );
        }
        // Convert the cart so it doesn't linger as an abandonment — the customer
        // did submit, even though the order was a duplicate.
        if (cartId) {
          await this.cartService.convert(cartId, winner.id, actorId ?? undefined).catch(() => {});
        } else if (orderInput.campaignId && orderInput.customerPhoneHash && productIds[0]) {
          await this.cartService.convertByPhoneAndProduct(
            orderInput.campaignId,
            orderInput.customerPhoneHash,
            productIds[0],
            winner.id,
            actorId ?? undefined,
          ).catch(() => {});
        }
        this.logger.log(
          {
            winnerId: winner.id,
            winnerStatus: winner.status,
            submittingMbId: orderInput.mediaBuyerId,
            phoneHash: orderInput.customerPhoneHash,
          },
          'universal dedup: duplicate detected — CFA recorded, no order created',
        );
        // Return early — duplicate is recorded in cross_funnel_attempts for MB
        // visibility. No order is created. Customer still sees success.
        return { duplicateRecorded: true as const };
      }
    }

    // Offer/price check: never rejects (see checkEdgeFormLineItems). Runs after
    // the repeat and duplicate guards so a submit that returns early does not
    // pay for it. A mismatch flags the order "Check price"; CS clears it before
    // CONFIRMED.
    if (orderSource === 'edge-form' && orderInput.campaignId) {
      offerCheck = await this.checkEdgeFormLineItems(orderInput);
    } else if (opts?.offerCheck) {
      offerCheck = opts.offerCheck;
    }
    if (fromBackupForm) {
      offerCheck = {
        code: 'CHECK_UNAVAILABLE',
        detail:
          'Sent from the backup order form while the system was down, so the customer could not choose a product or offer. ' +
          'Confirm the product, quantity and price with the customer.',
      };
    }

    // Strip null bytes (\0) from all string fields — Postgres rejects 0x00 in
    // UTF-8 text columns. Edge-form submissions occasionally carry null bytes
    // from malformed form data or copy-paste artefacts, which causes
    // INTERNAL_SERVER_ERROR and lands orders in the QStash DLQ.
    const strip0 = (v: string | null | undefined): string | null | undefined =>
      typeof v === 'string' ? v.replace(/\0/g, '') : v;
    // Deep-strip null bytes from jsonb values (customFields, items).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const deepStrip0 = <T>(v: T): T => {
      if (typeof v === 'string') return v.replace(/\0/g, '') as unknown as T;
      if (Array.isArray(v)) return v.map(deepStrip0) as unknown as T;
      if (v && typeof v === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, val] of Object.entries(v)) out[k] = deepStrip0(val);
        return out as T;
      }
      return v;
    };

    const insertOrder = async (
      dbOrTx: PostgresJsDatabase<typeof schema> | Parameters<Parameters<PostgresJsDatabase<typeof schema>['transaction']>[0]>[0],
    ) => {
      // Explicitly compute order_number instead of relying on DEFAULT nextval().
      // After backfills/restores the sequence can fall behind existing rows, causing
      // permanent collisions. This picks MAX(order_number)+1 across all three tables
      // and also advances the sequence so follow_up_orders/cart_orders stay in sync.
      const [{ next_num }] = await dbOrTx.execute<{ next_num: number }>(sql`
        SELECT setval('order_number_seq',
          GREATEST(
            nextval('order_number_seq'),
            COALESCE((SELECT MAX(order_number) FROM orders), 0) + 1,
            COALESCE((SELECT MAX(order_number) FROM follow_up_orders), 0) + 1,
            COALESCE((SELECT MAX(order_number) FROM cart_orders), 0) + 1
          )) AS next_num
      `) as unknown as [{ next_num: number }];

      // Verified before the insert: an id whose cart row has not landed yet
      // must cost the tag, never the order. See resolveStorableCartId.
      const storableCartId = await this.resolveStorableCartId(cartId);

      const rows = await dbOrTx
        .insert(schema.orders)
        .values({
          orderNumber: next_num,
          campaignId: orderInput.campaignId ?? null,
          mediaBuyerId: orderInput.mediaBuyerId ?? null,
          branchId: branchId ?? null,
          servicingBranchId: servicingBranchId ?? null,
          customerName: strip0(orderInput.customerName) ?? orderInput.customerName,
          customerPhoneHash: orderInput.customerPhoneHash,
          customerPhone: strip0(orderInput.customerPhone) ?? null,
          customerAddress: strip0(orderInput.customerAddress) ?? null,
          deliveryAddress: strip0(orderInput.deliveryAddress) ?? null,
          deliveryNotes: strip0(orderInput.deliveryNotes) ?? null,
          deliveryState: strip0(orderInput.deliveryState) ?? null,
          customerGender: orderInput.customerGender ?? null,
          preferredDeliveryDate: orderInput.preferredDeliveryDate ?? null,
          customerEmail: strip0(orderInput.customerEmail) ?? null,
          paymentMethod: paymentMethod === 'PAY_ONLINE' ? 'PAY_ONLINE' : 'PAY_ON_DELIVERY',
          paymentStatus: paymentMethod === 'PAY_ONLINE' ? 'PENDING' : null,
          paymentProvider: paymentMethod === 'PAY_ONLINE' ? 'PAYSTACK' : null,
          items: deepStrip0(orderInput.items),
          totalAmount: orderInput.totalAmount != null ? sql`${orderInput.totalAmount}::numeric` : null,
          // Frozen currency. STAMP-never-reject: absent/blank → NGN (single-currency
          // behaviour unchanged). Never validated here — the edge form is frozen.
          currencyCode: orderInput.currencyCode ? orderInput.currencyCode.toUpperCase() : 'NGN',
          status: 'UNPROCESSED',
          orderSource: orderSource === 'edge-form' ? 'edge-form' : orderSource === 'offline' ? 'offline' : null,
          customFields: orderInput.customFields ? deepStrip0(orderInput.customFields) : null,
          // Back-link to the originating cart so HoCS can filter "Recovered from
          // cart" on /admin/sales/orders (migration 0142). NULL for direct orders.
          cartId: storableCartId,
          // Form Analytics attribution: links this order to the form view that
          // produced it (funnel Ordered/Confirmed/Delivered stages). NULL when the
          // beacon was blocked or for non-edge-form orders.
          sessionId: orderInput.sessionId ?? null,
          // Cart-recovered orders are follow-up from birth — never appear in main CS queue.
          ...(opts?.isFollowUp ? { isFollowUp: true } : {}),
          // intakeBlock = FLAG: possible duplicate, created and flagged for CS.
          // duplicate_of_id only links an `orders` winner (the Compare view reads orders).
          ...(intakeFlagWinner
            ? { isDuplicate: 'FLAGGED', duplicateOfId: intakeFlagWinner.source === 'orders' ? intakeFlagWinner.id : null }
            : {}),
          // "Check price": the submit did not match an active offer (never rejected).
          offerCheck: offerCheck?.code ?? null,
          // Internal capture marker (never a UI badge): see migration 0353.
          captureSource: opts?.captureSource ?? null,
        })
        .returning();
      const created = rows[0];
      if (!created) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create order' });
      }
      if (orderInput.items.length > 0) {
        await dbOrTx.insert(schema.orderItems).values(
          orderInput.items.map((item) => ({
            orderId: created.id,
            productId: item.productId,
            quantity: item.quantity,
            unitPrice: sql`${item.unitPrice}::numeric`,
            offerLabel: strip0(item.offerLabel) ?? null,
          })),
        );
      }
      return created;
    };

    // Retry up to 3 times on order_number sequence collision (rare under
    // concurrency when multiple edge-form submissions hit simultaneously).
    const MAX_ORDER_NUMBER_RETRIES = 3;
    for (let attempt = 0; attempt < MAX_ORDER_NUMBER_RETRIES; attempt++) {
      try {
        // Always use withActor — fallback to EDGE_FORM_ACTOR_ID for anonymous
        // edge-form submissions so the temporal audit trigger always has an actor.
        order = await withActor(this.db, { id: actorId ?? EDGE_FORM_ACTOR_ID }, insertOrder);
        break; // success
      } catch (err: unknown) {
        const isSeqCollision =
          err instanceof Error &&
          err.message?.includes('orders_order_number_unique');
        if (!isSeqCollision || attempt === MAX_ORDER_NUMBER_RETRIES - 1) throw err;
        this.logger.warn(`order_number collision — retry ${attempt + 1}/${MAX_ORDER_NUMBER_RETRIES}`);
      }
    }
    } finally {
      // Release advisory lock now that the order row is committed. Concurrent
      // requests for the same phone hash will now see it via findRecentIdenticalOrder.
      if (advisoryLockAcquired) {
        await this.db.execute(sql`SELECT pg_advisory_unlock(${advisoryLockKey1}, ${advisoryLockKey2})`).catch(() => {});
      }
    }

    // Emit real-time event for CS dispatch
    this.events.emitNewOrder({
      orderId: order.id,
      productName: 'Order created',
      branchId: order.branchId ?? null,
      servicingBranchId: servicingBranchId ?? null,
      mediaBuyerId: order.mediaBuyerId ?? null,
    });

    // Notify Head of CS + Head of Marketing only on new order (not every Sales closer — they get
    // order:assigned when Hot Swap / auto-dispatch / claim assigns them). SuperAdmin excluded (volume).
    // Company-prefixed so the recipient can tell at a glance which company an
    // order belongs to (ZAR-… vs YNS-…) instead of reading the campaign name.
    const orderLabel = formatOrderNumber(
      order.orderNumber,
      await this.resolveOrderPrefix(order),
    );
    const customerLabel = (order.customerName ?? '').trim() || 'A customer';
    const campaignName = order.campaignId
      ? (
          await this.db
            .select({ name: schema.campaigns.name })
            .from(schema.campaigns)
            .where(eq(schema.campaigns.id, order.campaignId))
            .limit(1)
        )[0]?.name ?? null
      : null;

    this.notifications.enqueueCreateForRole('HEAD_OF_CS', {
      type: 'order:new',
      title: `New order ${orderLabel}`,
      body: `${customerLabel} placed an order${campaignName ? ` via ${campaignName}` : ''}.`,
      data: { orderId: order.id, orderNumber: order.orderNumber, customerName: customerLabel },
    });
    this.notifications.enqueueCreateForRole('HEAD_OF_MARKETING', {
      type: 'order:new',
      title: `New order ${orderLabel}`,
      body: `${customerLabel} placed an order${campaignName ? ` via ${campaignName}` : ''}.`,
      data: { orderId: order.id, orderNumber: order.orderNumber, customerName: customerLabel },
    });

    // Notify Media Buyer if order is from their campaign.
    if (order.mediaBuyerId) {
      const body = campaignName
        ? `${customerLabel} just placed an order via ${campaignName}.`
        : `${customerLabel} just placed an order from your campaign.`;
      this.notifications.enqueueCreate({
        userId: order.mediaBuyerId,
        type: 'order:new_campaign',
        title: `New order ${orderLabel}`,
        body,
        data: { orderId: order.id, orderNumber: order.orderNumber, campaignId: order.campaignId ?? null, campaignName, customerName: customerLabel },
      });
    }

    // Auto-dispatch to least-loaded Sales closer
    await this.autoDispatchToCS(order.id);

    const mediaBuyerName = order.mediaBuyerId
      ? await this.resolveUserNameById(order.mediaBuyerId)
      : null;
    const mbSuffix = mediaBuyerName
      ? ` — attributed to media buyer ${mediaBuyerName}`
      : '';
    const isEdgeSubmission =
      orderSource === 'edge-form' ||
      actorId === EDGE_FORM_ACTOR_ID ||
      actorId === null;
    let receivedActorId: string | null;
    let receivedActorName: string | null;
    let receivedDescription: string;
    if (opts?.captureSource === EXTERNAL_FORM_CAPTURE_SOURCE) {
      // MB's own form (Google Sheet → External Order API), not our sales form.
      receivedActorId = actorId ?? EDGE_FORM_ACTOR_ID;
      receivedActorName = EXTERNAL_FORM_ACTOR_NAME;
      receivedDescription = `Order received from external sales form${mbSuffix}`;
    } else if (isEdgeSubmission) {
      receivedActorId = actorId ?? EDGE_FORM_ACTOR_ID;
      receivedActorName = 'Edge form';
      receivedDescription = `Order received from sales form${mbSuffix}`;
    } else {
      receivedActorId = actorId;
      receivedActorName = actorId ? await this.resolveUserNameById(actorId) : null;
      receivedDescription = `Order created${mbSuffix}`;
    }

    void this.writeTimelineEvent({
      orderId: order.id,
      eventType: 'ORDER_RECEIVED',
      actorId: receivedActorId,
      actorName: receivedActorName,
      description: receivedDescription,
      metadata:
        mediaBuyerName && order.mediaBuyerId
          ? { mediaBuyerId: order.mediaBuyerId, mediaBuyerName }
          : undefined,
      branchId: order.branchId ?? null,
    });

    if (missingCustomFormLabels.length > 0) {
      void this.writeTimelineEvent({
        orderId: order.id,
        eventType: 'CS_ORDER_COMMENT',
        actorId: null,
        actorName: 'System',
        description: `The order came in without these required answers: ${missingCustomFormLabels.join(', ')}. Ask the customer on the call.`,
        metadata: { reason: 'MISSING_REQUIRED_FORM_ANSWERS', labels: missingCustomFormLabels },
        branchId: order.branchId ?? null,
      });
    }

    if (offerCheck) {
      void this.writeTimelineEvent({
        orderId: order.id,
        eventType: 'OFFER_CHECK_FLAGGED',
        actorId: null,
        actorName: 'System',
        description: `Check price before confirming. ${offerCheck.detail}`,
        metadata: { reason: 'OFFER_CHECK', offerCheck: offerCheck.code },
        branchId: order.branchId ?? null,
      });
    }

    if (intakeFlagWinner) {
      const winnerRef = intakeFlagWinner.orderNumber != null
        ? formatOrderNumber(intakeFlagWinner.orderNumber, await this.resolveOrderPrefix(order).catch(() => null))
        : intakeFlagWinner.id.slice(0, 8);
      void this.writeTimelineEvent({
        orderId: order.id,
        eventType: 'ORDER_DUPLICATE_FLAGGED',
        actorId: null,
        actorName: 'System',
        description: exactRepeatWinner
          ? `Possible duplicate: same customer sent the same order as ${winnerRef} within 2 minutes. Created and flagged.`
          : `Possible duplicate: same phone and product as ${winnerRef}. Created and flagged because duplicate rules are set to flag, not block.`,
        metadata: {
          reason: exactRepeatWinner ? 'EXACT_REPEAT' : 'INTAKE_FLAG',
          winnerId: intakeFlagWinner.id,
          winnerSource: intakeFlagWinner.source,
        },
        branchId: order.branchId ?? null,
      });
    }

    // Mark cart as CONVERTED — use cartId if available, otherwise fall back to
    // phone+product lookup so the live activity feed shows "Order placed" even
    // when the edge worker's cart save didn't complete before submission.
    if (cartId) {
      await this.cartService.convert(cartId, order.id, actorId ?? undefined).catch(() => {});
    } else if (orderInput.campaignId && orderInput.customerPhoneHash && orderInput.items?.[0]?.productId) {
      await this.cartService
        .convertByPhoneAndProduct(
          orderInput.campaignId,
          orderInput.customerPhoneHash,
          orderInput.items[0].productId,
          order.id,
          actorId ?? undefined,
        )
        .catch(() => {});
    }

    // Cart orders for the same phone + product (14 days). The real form order
    // replaces ONLY cart orders nobody has called yet (UNPROCESSED /
    // CS_ASSIGNED): those are soft-deleted as before. A cart order CS has
    // called, confirmed, dispatched or delivered is NEVER deleted here
    // (2026-11-04: this step deleted every stage, so CO-146896, delivered Nov 3,
    // was deleted on Nov 4 by YNS-147334 and the customer could be delivered
    // twice). Instead this order is created anyway and marked
    // orders.cart_order_check, which blocks CONFIRMED until CS clears it.
    // Wrapped: a failure here never affects the order that was just created.
    if (orderSource === 'edge-form' && orderInput.customerPhoneHash) {
      const primaryProductId = orderInput.items?.[0]?.productId;
      if (primaryProductId) {
        try {
          // 14-day window to match the abandonment cron's pull guard
          // (`findExistingOrderForDedup`, 14 days).
          const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
          const matchingCartOrders = await this.db
            .selectDistinct({
              id: schema.cartOrders.id,
              status: schema.cartOrders.status,
              orderNumber: schema.cartOrders.orderNumber,
              createdAt: schema.cartOrders.createdAt,
            })
            .from(schema.cartOrders)
            .innerJoin(schema.cartOrderItems, eq(schema.cartOrderItems.cartOrderId, schema.cartOrders.id))
            .where(
              and(
                eq(schema.cartOrders.customerPhoneHash, orderInput.customerPhoneHash),
                inArray(schema.cartOrderItems.productId, orderInput.items.map((i) => i.productId)),
                gte(schema.cartOrders.createdAt, fourteenDaysAgo),
                notInArray(schema.cartOrders.status, ['CANCELLED', 'DELETED']),
                isNull(schema.cartOrders.deletedAt),
              ),
            )
            .limit(5);
          const { unworked, worked } = partitionCartOrdersForNewFormOrder(matchingCartOrders);
          if (matchingCartOrders.length > 0) {
            const prefix = await this.resolveOrderPrefix(order);
            const newOrderLabel = formatOrderNumber(order.orderNumber, prefix);
            const kept = worked[0];
            await withActor(this.db, { id: actorId ?? EDGE_FORM_ACTOR_ID }, async (tx) => {
              const now = new Date();
              if (unworked.length > 0) {
                await tx
                  .update(schema.cartOrders)
                  .set({ status: 'DELETED', deletedAt: now, updatedAt: now })
                  .where(inArray(schema.cartOrders.id, unworked.map((c) => c.id)));
                // Detailed deletion comment on each superseded cart order so its
                // activity log explains it was replaced by the real form order.
                await tx.insert(schema.cartOrderTimelineEvents).values(
                  unworked.map((c) => ({
                    cartOrderId: c.id,
                    eventType: 'ORDER_DELETED',
                    actorId: null,
                    actorName: 'System',
                    description: `Order deleted because it was superseded by a real order (${newOrderLabel}) submitted for the same customer and product.`,
                    metadata: { reason: 'GRADUATION_SUPERSEDED', supersededByOrderId: order.id },
                    branchId: order.branchId ?? null,
                  })),
                );
              }
              if (kept) {
                const keptLabel = formatOrderNumber(kept.orderNumber, prefix);
                await tx
                  .update(schema.orders)
                  .set({ cartOrderCheck: kept.id, updatedAt: now })
                  .where(eq(schema.orders.id, order.id));
                await tx.insert(schema.orderTimelineEvents).values({
                  orderId: order.id,
                  eventType: 'ORDER_DUPLICATE_FLAGGED',
                  actorId: null,
                  actorName: 'System',
                  description: `This customer already has cart order ${keptLabel} for the same product (${cartOrderStageLabel(kept.status)}). Check with the customer before confirming: confirm only if they want another order.`,
                  metadata: { reason: 'CART_ORDER_CHECK', cartOrderId: kept.id, cartOrderStatus: kept.status },
                  branchId: order.branchId ?? null,
                });
                await tx.insert(schema.cartOrderTimelineEvents).values(
                  worked.map((c) => ({
                    cartOrderId: c.id,
                    eventType: 'CS_COMMENT',
                    actorId: null,
                    actorName: 'System',
                    description: `The customer also submitted the form: order ${newOrderLabel}. This cart order was kept because CS is already working it. The new order cannot be confirmed until CS checks it.`,
                    metadata: { reason: 'KEPT_WORKED_CART_ORDER', newOrderId: order.id },
                    branchId: order.branchId ?? null,
                  })),
                );
              }
            });
            this.logger.log(
              { orderId: order.id, deletedCartOrderIds: unworked.map((c) => c.id), keptCartOrderIds: worked.map((c) => c.id) },
              'edge-form order checked against cart orders',
            );
          }
        } catch (err) {
          this.logger.warn(
            { err: err instanceof Error ? err.message : String(err), orderId: order.id },
            'failed to check cart orders after edge-form order creation — non-fatal',
          );
        }
      }
    }

    let authorizationUrl: string | undefined;
    if (paymentMethod === 'PAY_ONLINE') {
      // The order exists; now try to add a Paystack payment to it. The amount is
      // the order total only when it matches its checked lines: a "Check price"
      // order or a total that does not add up never starts a payment (CS agrees
      // the price on the call). Never a default amount.
      const amountKobo = offerCheck ? null : amountToChargeKobo(orderInput.totalAmount, orderInput.items ?? []);
      let started: { authorizationUrl: string; reference: string } | null = null;
      if (offerCheck) {
        paymentSkipReason = 'PRICE_TO_CHECK';
      } else if (amountKobo == null) {
        paymentSkipReason = 'NO_VALID_AMOUNT';
      } else {
        const callbackBase = process.env.PAYSTACK_CALLBACK_API_URL || process.env.API_URL || 'http://localhost:4444';
        const callbackUrl = `${callbackBase.replace(/\/$/, '')}/payments/complete`;
        started = await this.paystackService.initializeTransaction({
          email: (orderInput.customerEmail ?? '').trim(),
          // The customer also pays Paystack's fee, so we receive the full total.
          amountInKobo: onlineChargeKobo(amountKobo),
          reference: `order-${order.id}`,
          callbackUrl,
          metadata: { orderId: order.id, orderTotalKobo: String(amountKobo) },
        });
        if (!started) paymentSkipReason = 'PAYSTACK_REFUSED';
      }
      const paymentStarted = started;
      // The order already exists: a failure saving this must never fail the
      // submit (the edge would buffer a second copy). Without the saved reference
      // the payment is still matched by its order-<id> reference.
      try {
        await withActor(this.db, { id: actorId ?? EDGE_FORM_ACTOR_ID }, async (tx) => {
          await tx
            .update(schema.orders)
            .set(
              paymentStarted
                ? { paymentReference: paymentStarted.reference }
                // No payment started: a normal Pay on delivery order (cash is collected).
                : { paymentMethod: 'PAY_ON_DELIVERY', paymentStatus: null, paymentProvider: null },
            )
            .where(eq(schema.orders.id, order.id));
        });
      } catch (err) {
        this.logger.error(
          { err: err instanceof Error ? err.message : String(err), orderId: order.id },
          'could not save the Pay online result on the order (non-fatal)',
        );
      }
      if (paymentStarted) authorizationUrl = paymentStarted.authorizationUrl;
    }
    if (paymentSkipReason) {
      void this.writeTimelineEvent({
        orderId: order.id,
        eventType: 'PAYMENT_NOT_STARTED',
        actorId: null,
        actorName: 'System',
        description: `Customer chose Pay online, but ${ONLINE_PAYMENT_SKIP_TEXT[paymentSkipReason]}. Pay on delivery: collect cash.`,
        metadata: { reason: paymentSkipReason },
        branchId: order.branchId ?? null,
      });
    }

    return { id: order.id, authorizationUrl };
  }

  /**
   * Create an offline order (CS manual entry). Creator is set as assignee; no auto-dispatch.
   * Hashes customer phone server-side. Optionally checks for duplicate (same phone + product in 6h).
   */
  /**
   * The company's base (default) currency for a branch, used when a manually
   * keyed order arrives with no currency. Company row first, then the global
   * row (group_id NULL), then NGN.
   */
  private async baseCurrencyForBranch(branchId: string | null): Promise<string> {
    let groupId: string | null = null;
    if (branchId) {
      const [branch] = await this.db
        .select({ groupId: schema.branches.groupId })
        .from(schema.branches)
        .where(eq(schema.branches.id, branchId))
        .limit(1);
      groupId = branch?.groupId ?? null;
    }
    const rows = await this.db
      .select({ code: schema.currencies.code, groupId: schema.currencies.groupId })
      .from(schema.currencies)
      .where(
        and(
          eq(schema.currencies.isDefault, true),
          eq(schema.currencies.active, true),
          groupId ? or(eq(schema.currencies.groupId, groupId), isNull(schema.currencies.groupId)) : isNull(schema.currencies.groupId),
        ),
      );
    const pick = rows.find((r) => r.groupId === groupId) ?? rows[0];
    return (pick?.code ?? 'NGN').toUpperCase();
  }

  async createOffline(
    input: CreateOfflineOrderInput,
    actorId: string,
    sessionBranchId?: string | null,
  ): Promise<{ id: string }> {
    const customerPhoneHash = this.hashPhone(input.customerPhone);
    const paymentMethod = input.paymentMethod ?? 'PAY_ON_DELIVERY';

    if (paymentMethod === 'PAY_ONLINE' && (!input.customerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.customerEmail))) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Email is required for Pay online. Please provide a valid email address.',
      });
    }

    // Universal 14-day dedup — same phone + overlapping product within 14 days
    // blocks the offline order outright (CEO 2026-05-26). The dedup SELECT + the
    // order INSERT now run inside ONE transaction guarded by a transaction-scoped
    // advisory lock (see the withActor block below), so concurrent creates for
    // the same phone are serialized and the check-then-insert race that let rapid
    // CS re-submits duplicate can no longer occur. On a match the tx throws a
    // DedupBlock (rolling the tx back before any INSERT); the catch below records
    // the cross-funnel attempt and surfaces a user-facing duplicate error.
    const productIds = input.items.map((i) => i.productId);
    // Declared outside the try so the DedupBlock catch below can stamp the
    // cross-funnel attempt with the same marketing branch as the order.
    let branchId: string | null = null;
    try {

    // When recovering from a cart, pull attribution (MB + campaign) from the
    // cart row if the Sales rep didn't explicitly set it on the modal.
    if (input.cartId && (!input.campaignId || !input.mediaBuyerId)) {
      const cartRows = await this.db
        .select({
          campaignId: schema.cartAbandonments.campaignId,
          mediaBuyerId: schema.cartAbandonments.mediaBuyerId,
        })
        .from(schema.cartAbandonments)
        .where(eq(schema.cartAbandonments.id, input.cartId))
        .limit(1);
      const cart = cartRows[0];
      if (cart) {
        if (!input.campaignId && cart.campaignId) input.campaignId = cart.campaignId;
        if (!input.mediaBuyerId && cart.mediaBuyerId) input.mediaBuyerId = cart.mediaBuyerId;
      }
    }

    // MARKETING branch — attribution. Set once, never changes.
    branchId = await this.resolveBranchIdForNewOrder({
      campaignId: input.campaignId ?? null,
      mediaBuyerId: input.mediaBuyerId ?? null,
      fallbackBranchId: sessionBranchId ?? null,
    });

    // Offline orders are manually created by a closer — serviced by the branch
    // the closer is working in (see resolveCloserServicingBranchId).
    const servicingBranchId = await this.resolveCloserServicingBranchId(actorId, sessionBranchId, branchId);
    const manualBlock = (await this.duplicateRulesFor(branchId)).manualOrderBlock;

    const order = await withActor(this.db, { id: actorId }, async (tx) => {
      // Serialize concurrent creates for this phone (blocks; auto-released on
      // commit/rollback). Held on the SAME connection as the dedup SELECT below
      // and the INSERT, so check-then-insert is atomic per customer.
      await this.acquirePhoneXactLock(tx, customerPhoneHash);

      // Dedup runs INSIDE the locked transaction so a concurrent create that
      // committed while we waited on the lock is visible here.
      // Per-company DUPLICATE_RULES.manualOrderBlock (BLOCK / OFF + window).
      const dup = manualBlock.mode === 'BLOCK'
        ? await this.findExistingOrderForDedup(customerPhoneHash, productIds, { executor: tx, windowDays: manualBlock.windowDays })
        : null;
      if (dup) {
        // Unwind the tx (nothing has been inserted yet) and let the caller record
        // the cross-funnel attempt + surface the duplicate error outside the tx.
        throw new DedupBlock(dup);
      }

      // Same FK guard as the public intake path: drop the tag, keep the order.
      const storableCartId = await this.resolveStorableCartId(input.cartId);

      const rows = await tx
        .insert(schema.orders)
        .values({
          campaignId: input.campaignId ?? null,
          mediaBuyerId: input.mediaBuyerId ?? null,
          branchId: branchId ?? null,
          servicingBranchId: servicingBranchId ?? null,
          assignedCsId: actorId,
          customerName: input.customerName,
          customerPhoneHash,
          customerPhone: input.customerPhone,
          customerAddress: input.customerAddress ?? null,
          deliveryAddress: input.deliveryAddress ?? null,
          deliveryNotes: input.deliveryNotes ?? null,
          deliveryState: input.deliveryState ?? null,
          customerGender: input.customerGender ?? null,
          preferredDeliveryDate: input.preferredDeliveryDate ?? null,
          customerEmail: input.customerEmail ?? null,
          paymentMethod: paymentMethod === 'PAY_ONLINE' ? 'PAY_ONLINE' : 'PAY_ON_DELIVERY',
          paymentStatus: paymentMethod === 'PAY_ONLINE' ? 'PENDING' : null,
          paymentProvider: paymentMethod === 'PAY_ONLINE' ? 'PAYSTACK' : null,
          items: input.items,
          totalAmount: input.totalAmount != null ? sql`${input.totalAmount}::numeric` : null,
          currencyCode: input.currencyCode ? input.currencyCode.toUpperCase() : await this.baseCurrencyForBranch(branchId),
          status: 'CS_ASSIGNED',
          orderSource: 'offline',
          offlineOrderCategory: input.offlineOrderCategory ?? null,
          // Back-link to the cart when this offline order was created from a
          // recovered cart (Assign-from-Modal flow). NULL for direct offline orders.
          cartId: storableCartId,
          customFields: input.customFields ?? null,
        })
        .returning();

      const created = rows[0];
      if (!created) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create offline order' });
      }

      await tx.insert(schema.orderItems).values(
        input.items.map((item) => ({
          orderId: created.id,
          productId: item.productId,
          quantity: item.quantity,
          unitPrice: sql`${item.unitPrice}::numeric`,
          offerLabel: item.offerLabel ?? null,
        })),
      );
      return created;
    });

    // If recovered from a cart, flip the cart row to CONVERTED + link.
    if (input.cartId) {
      this.cartService.convert(input.cartId, order.id, actorId).catch(() => {});
    }

    this.events.emitNewOrder({
      orderId: order.id,
      productName: 'Offline order created',
      branchId: order.branchId ?? null,
      servicingBranchId: servicingBranchId ?? null,
      mediaBuyerId: order.mediaBuyerId ?? null,
    });
    this.events.emitToUser(actorId, 'order:assigned', { orderId: order.id });
    this.events.emitToRoom('cs-all', 'order:new', { orderId: order.id }, servicingBranchId ?? null);

    this.notifications.enqueueCreate({
      userId: actorId,
      type: 'order:assigned',
      title: 'Offline order created',
      body: 'You created an offline order. It is assigned to you.',
      data: { orderId: order.id },
    });

    const [actorRow, mediaBuyerName] = await Promise.all([
      this.db
        .select({ name: schema.users.name })
        .from(schema.users)
        .where(eq(schema.users.id, actorId))
        .limit(1),
      order.mediaBuyerId ? this.resolveUserNameById(order.mediaBuyerId) : Promise.resolve(null),
    ]);
    const actorName = actorRow[0]?.name ?? null;
    const mbSuffix = mediaBuyerName ? ` — attributed to media buyer ${mediaBuyerName}` : '';

    void this.writeTimelineEvent({
      orderId: order.id,
      eventType: 'ORDER_RECEIVED',
      actorId: actorId,
      actorName,
      description: `Offline order created${mbSuffix}`,
      metadata:
        mediaBuyerName && order.mediaBuyerId
          ? { mediaBuyerId: order.mediaBuyerId, mediaBuyerName }
          : undefined,
      branchId: order.branchId ?? null,
    });

    // Auto-assigned to creator — log the assignment event.
    void this.writeTimelineEvent({
      orderId: order.id,
      eventType: 'ORDER_MANUALLY_ASSIGNED',
      actorId: actorId,
      actorName,
      description: `Assigned to ${actorName ?? 'creator'} (auto-assigned on offline creation)`,
      branchId: order.branchId ?? null,
    });

    return { id: order.id };

    } catch (err) {
      if (err instanceof DedupBlock) {
        const w = err.winner;
        // Record the blocked attempt so the runner-up MB still sees it in the
        // cross-funnel view (mirrors the pre-lock behavior). Best-effort; the
        // user-facing duplicate error is what matters.
        await this.recordCrossFunnelAttempt({
          customerPhoneHash,
          customerPhone: input.customerPhone,
          customerName: input.customerName,
          productIds,
          mediaBuyerId: input.mediaBuyerId ?? actorId,
          campaignId: input.campaignId ?? null,
          // MARKETING branch — must match the branch stamped on the order itself.
          // Was hardcoded null, which produced cross-funnel rows belonging to no
          // company (company is derived via branches.group_id) that then surfaced
          // under whichever company a global viewer had selected.
          branchId: branchId ?? null,
          winner: {
            id: w.id,
            mediaBuyerId: w.mediaBuyerId ?? actorId,
            source: w.source,
            campaignId: w.campaignId,
            orderNumber: w.orderNumber,
            status: w.status,
          },
        }).catch(() => {});
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            `Duplicate: an order for this customer and product already exists (${w.id.slice(0, 8)}…, status: ${w.status}). Please check existing orders before creating a new one.`,
        });
      }
      throw err;
    }
  }

  /**
   * Import a single order from an external CRM export (SuperAdmin only).
   * Simplified version of createOffline that:
   * - Skips dedup (historical data would trigger false positives)
   * - Skips CS routing (branch is explicitly provided)
   * - Skips notifications and events (no need for historical imports)
   * - Sets status directly to targetStatus (CS_ASSIGNED or REMITTED)
   * - Preserves original createdAt from the CRM export
   */
  async importOrder(
    input: ImportOrderInput,
    actorId: string,
  ): Promise<{ id: string }> {
    const customerPhoneHash = this.hashPhone(input.customerPhone);
    const targetStatus = importStatusForAssignee(input.targetStatus, input.assignedCsId);

    // Parse createdAt override — fall back to now if not provided or invalid
    let createdAtDate: Date | undefined;
    if (input.createdAtOverride) {
      createdAtDate = parsePlausibleOrderDate(input.createdAtOverride);
    }

    // Build timestamp overrides based on how far along the target status is
    const statusTimestamps: Record<string, Date | undefined> = {};
    if (createdAtDate) {
      const ts = targetStatus;
      // CONFIRMED and beyond get confirmedAt
      if (['CONFIRMED', 'AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT', 'DELIVERED', 'RETURNED', 'REMITTED'].includes(ts)) {
        statusTimestamps.confirmedAt = createdAtDate;
      }
      // DELIVERED and beyond get dispatch + delivery timestamps
      if (['DELIVERED', 'RETURNED', 'REMITTED'].includes(ts)) {
        statusTimestamps.allocatedAt = createdAtDate;
        statusTimestamps.dispatchedAt = createdAtDate;
        statusTimestamps.deliveredAt = createdAtDate;
      }
    }

    const order = await withActor(this.db, { id: actorId }, async (tx) => {
      const rows = await tx
        .insert(schema.orders)
        .values({
          mediaBuyerId: input.mediaBuyerId ?? null,
          branchId: input.branchId,
          servicingBranchId: input.branchId,
          assignedCsId: input.assignedCsId ?? null,
          customerName: input.customerName,
          customerPhoneHash,
          customerPhone: input.customerPhone,
          customerAddress: input.customerAddress ?? null,
          deliveryAddress: input.deliveryAddress ?? input.customerAddress ?? null,
          deliveryNotes: input.deliveryNotes ?? null,
          deliveryState: input.deliveryState ?? null,
          customerGender: input.customerGender ?? null,
          customerEmail: input.customerEmail ?? null,
          paymentMethod: 'PAY_ON_DELIVERY',
          items: input.items,
          totalAmount: input.totalAmount != null ? sql`${input.totalAmount}::numeric` : null,
          status: targetStatus,
          orderSource: 'import',
          customFields: input.customFields ?? null,
          ...(createdAtDate ? { createdAt: createdAtDate } : {}),
          ...statusTimestamps,
        })
        .returning();

      const created = rows[0];
      if (!created) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to import order' });
      }

      await tx.insert(schema.orderItems).values(
        input.items.map((item) => ({
          orderId: created.id,
          productId: item.productId,
          quantity: item.quantity,
          unitPrice: sql`${item.unitPrice}::numeric`,
          offerLabel: item.offerLabel ?? null,
        })),
      );
      return created;
    });

    // Minimal timeline event for audit trail
    const actorRow = await this.db
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, actorId))
      .limit(1);
    const actorName = actorRow[0]?.name ?? null;

    void this.writeTimelineEvent({
      orderId: order.id,
      eventType: 'ORDER_RECEIVED',
      actorId,
      actorName,
      description: `Imported from external CRM (status: ${targetStatus})`,
      branchId: input.branchId,
    });

    return { id: order.id };
  }

  /**
   * Idempotent bulk-import upsert of ONE order, keyed by `importExternalId`
   * (the unique id from the source CRM file). Used by the resumable
   * BulkImportService worker. Re-processing the same external id OVERWRITES the
   * existing order instead of creating a duplicate — this is what makes Continue
   * and Retry safe, and guarantees no duplicates even mid-import.
   *
   * Same simplified semantics as `importOrder` (no dedup-by-phone, no CS routing,
   * no notifications). The ON CONFLICT target is the partial unique index
   * `orders_import_external_id_uidx` (mig 0332); the matching WHERE clause is
   * required for a partial-index upsert (see MEMORY partial_index_onconflict).
   */
  async upsertImportOrderByExternalId(
    input: ImportOrderInput & { importExternalId: string },
    actorId: string,
  ): Promise<{ id: string; created: boolean; heldByLogisticsStatus?: string }> {
    const customerPhoneHash = this.hashPhone(input.customerPhone);
    const targetStatus = importStatusForAssignee(input.targetStatus, input.assignedCsId);

    let createdAtDate: Date | undefined;
    if (input.createdAtOverride) {
      createdAtDate = parsePlausibleOrderDate(input.createdAtOverride);
    }

    const statusTimestamps: Record<string, Date | undefined> = {};
    if (createdAtDate) {
      const ts = targetStatus;
      if (['CONFIRMED', 'AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT', 'DELIVERED', 'RETURNED', 'REMITTED'].includes(ts)) {
        statusTimestamps.confirmedAt = createdAtDate;
      }
      if (['DELIVERED', 'RETURNED', 'REMITTED'].includes(ts)) {
        statusTimestamps.allocatedAt = createdAtDate;
        statusTimestamps.dispatchedAt = createdAtDate;
        statusTimestamps.deliveredAt = createdAtDate;
      }
    }

    const result = await withActor(this.db, { id: actorId }, async (tx) => {
      // ── Identity resolution ────────────────────────────────────────────────
      // The external id stays the PRIMARY key: when the file carries one and it
      // matches an existing order, that order is updated (unchanged behaviour).
      //
      // The identity key is the FALLBACK, for the case that used to silently
      // duplicate: a corrected file re-exported with NEW Order IDs. Same phone,
      // same product, same day = the same order, so we update it in place and
      // adopt the new external id rather than inserting a second row.
      //
      // Matching is deliberately NOT phone-only: repeat customers share a phone,
      // so phone identifies a customer, not an order.
      let existingIdByIdentity: string | null = null;
      if (input.importIdentityKey) {
        const byExternal = await tx
          .select({ id: schema.orders.id })
          .from(schema.orders)
          .where(eq(schema.orders.importExternalId, input.importExternalId))
          .limit(1);
        // Only look up the fingerprint when the external id does NOT already
        // resolve — the external id always wins when it matches.
        if (byExternal.length === 0) {
          const byIdentity = await tx
            .select({ id: schema.orders.id })
            .from(schema.orders)
            .where(eq(schema.orders.importIdentityKey, input.importIdentityKey))
            // Deterministic when several orders share a fingerprint (a customer
            // genuinely ordering the same item twice in one day): always the
            // oldest, so repeated runs converge on the same row instead of
            // ping-ponging between them.
            .orderBy(schema.orders.createdAt, schema.orders.id)
            .limit(1);
          existingIdByIdentity = byIdentity[0]?.id ?? null;
        }
      }

      // An order already with logistics (allocated, dispatched, in transit)
      // holds reserved stock. Overwriting its status/items here would skip the
      // stock release (and the delivery deduction), leaving the reservation
      // stuck forever. Leave it untouched; the row is reported as a warning.
      const existingId =
        existingIdByIdentity ??
        (
          await tx
            .select({ id: schema.orders.id })
            .from(schema.orders)
            .where(eq(schema.orders.importExternalId, input.importExternalId))
            .limit(1)
        )[0]?.id ??
        null;
      if (existingId) {
        const [current] = await tx
          .select({ status: schema.orders.status })
          .from(schema.orders)
          .where(eq(schema.orders.id, existingId))
          .limit(1);
        if (current && (STOCK_HOLDING_STATUSES as readonly string[]).includes(current.status)) {
          return { id: existingId, created: false, heldByLogisticsStatus: current.status as string };
        }
      }

      const values = {
        mediaBuyerId: input.mediaBuyerId ?? null,
        branchId: input.branchId,
        servicingBranchId: input.branchId,
        assignedCsId: input.assignedCsId ?? null,
        customerName: input.customerName,
        customerPhoneHash,
        customerPhone: input.customerPhone,
        customerAddress: input.customerAddress ?? null,
        deliveryAddress: input.deliveryAddress ?? input.customerAddress ?? null,
        deliveryNotes: input.deliveryNotes ?? null,
        deliveryState: input.deliveryState ?? null,
        customerGender: input.customerGender ?? null,
        customerEmail: input.customerEmail ?? null,
        paymentMethod: 'PAY_ON_DELIVERY',
        items: input.items,
        totalAmount: input.totalAmount != null ? sql`${input.totalAmount}::numeric` : null,
        status: targetStatus,
        orderSource: 'import',
        importExternalId: input.importExternalId,
        importIdentityKey: input.importIdentityKey ?? null,
        customFields: input.customFields ?? null,
        // Multi-country: stamp the order currency when the importer resolved one.
        // Omitted → column default (base currency), so single-currency imports
        // behave exactly as before.
        ...(input.currencyCode ? { currencyCode: input.currencyCode } : {}),
        ...(createdAtDate ? { createdAt: createdAtDate } : {}),
        ...statusTimestamps,
      };

      // Fingerprint matched an order whose external id differs (the file was
      // re-exported with new ids): UPDATE that row by id and adopt the new
      // external id, instead of inserting a duplicate.
      if (existingIdByIdentity) {
        const updated = await tx
          .update(schema.orders)
          .set({
            mediaBuyerId: values.mediaBuyerId,
            branchId: values.branchId,
            servicingBranchId: values.servicingBranchId,
            assignedCsId: values.assignedCsId,
            customerName: values.customerName,
            customerPhoneHash: values.customerPhoneHash,
            customerPhone: values.customerPhone,
            customerAddress: values.customerAddress,
            deliveryAddress: values.deliveryAddress,
            deliveryNotes: values.deliveryNotes,
            deliveryState: values.deliveryState,
            customerGender: values.customerGender,
            customerEmail: values.customerEmail,
            items: values.items,
            totalAmount: values.totalAmount,
            status: values.status,
            customFields: values.customFields,
            importExternalId: values.importExternalId,
            importIdentityKey: values.importIdentityKey,
            ...(input.currencyCode ? { currencyCode: input.currencyCode } : {}),
            ...(createdAtDate ? { createdAt: createdAtDate } : {}),
            ...statusTimestamps,
            updatedAt: sql`now()`,
          })
          .where(eq(schema.orders.id, existingIdByIdentity))
          .returning({ id: schema.orders.id });
        const row = updated[0];
        if (row) {
          await tx.delete(schema.orderItems).where(eq(schema.orderItems.orderId, row.id));
          await tx.insert(schema.orderItems).values(
            input.items.map((item) => ({
              orderId: row.id,
              productId: item.productId,
              quantity: item.quantity,
              unitPrice: sql`${item.unitPrice}::numeric`,
              offerLabel: item.offerLabel ?? null,
            })),
          );
          // created:false — this repaired an existing order, it did not add one.
          return { id: row.id, created: false };
        }
      }

      const rows = await tx
        .insert(schema.orders)
        .values(values)
        .onConflictDoUpdate({
          target: schema.orders.importExternalId,
          targetWhere: sql`${schema.orders.importExternalId} IS NOT NULL`,
          set: {
            mediaBuyerId: values.mediaBuyerId,
            branchId: values.branchId,
            servicingBranchId: values.servicingBranchId,
            assignedCsId: values.assignedCsId,
            customerName: values.customerName,
            customerPhoneHash: values.customerPhoneHash,
            customerPhone: values.customerPhone,
            customerAddress: values.customerAddress,
            deliveryAddress: values.deliveryAddress,
            deliveryNotes: values.deliveryNotes,
            deliveryState: values.deliveryState,
            customerGender: values.customerGender,
            customerEmail: values.customerEmail,
            items: values.items,
            totalAmount: values.totalAmount,
            status: values.status,
            customFields: values.customFields,
            importIdentityKey: values.importIdentityKey,
            // Re-import back-fills/updates currency when one was resolved. Not
            // spread when absent, so a re-import without a currency doesn't wipe
            // an existing one back to default.
            ...(input.currencyCode ? { currencyCode: input.currencyCode } : {}),
            ...(createdAtDate ? { createdAt: createdAtDate } : {}),
            ...statusTimestamps,
            updatedAt: sql`now()`,
          },
        })
        .returning({
          id: schema.orders.id,
          createdAt: schema.orders.createdAt,
          // xmax = 0 on a fresh INSERT; non-zero when ON CONFLICT took the UPDATE
          // path. Lets us log the "imported" timeline event only on first import,
          // not on every idempotent re-import/retry.
          wasInsert: sql<boolean>`(xmax = 0)`,
        });

      const upserted = rows[0];
      if (!upserted) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to upsert imported order' });
      }

      // Replace line items wholesale so a re-import reflects the latest file.
      await tx.delete(schema.orderItems).where(eq(schema.orderItems.orderId, upserted.id));
      await tx.insert(schema.orderItems).values(
        input.items.map((item) => ({
          orderId: upserted.id,
          productId: item.productId,
          quantity: item.quantity,
          unitPrice: sql`${item.unitPrice}::numeric`,
          offerLabel: item.offerLabel ?? null,
        })),
      );

      return { id: upserted.id, created: !!upserted.wasInsert };
    });

    // Activity log: record that this order was IMPORTED — but only on first
    // import (not on idempotent re-imports/retries, which take the UPDATE path).
    // Best-effort (void) so a timeline hiccup never fails the import row.
    if (result.created) {
      void this.writeTimelineEvent({
        orderId: result.id,
        eventType: 'ORDER_RECEIVED',
        actorId,
        description: 'Order imported from a bulk spreadsheet upload.',
        branchId: input.branchId,
        metadata: { source: 'import', importExternalId: input.importExternalId },
      });
    }

    return result;
  }

  /**
   * Import an OFFLINE contractor delivery. Creates a DELIVERED (or REMITTED)
   * offline order attributed to a logistics provider/location so the delivery
   * feeds both the logistics performance dashboard and payroll metrics, even
   * though the contractor has no CRM user account. One row = one delivery.
   */
  async importContractorDelivery(
    input: ImportContractorDeliveryInput,
    actorId: string,
  ): Promise<{ id: string }> {
    const customerPhoneHash = this.hashPhone(input.customerPhone);

    let deliveredAt: Date = new Date();
    if (input.deliveredAtOverride) {
      const parsed = new Date(input.deliveredAtOverride);
      if (!isNaN(parsed.getTime())) deliveredAt = parsed;
    }

    const status = input.remitted ? 'REMITTED' : 'DELIVERED';

    const order = await withActor(this.db, { id: actorId }, async (tx) => {
      const rows = await tx
        .insert(schema.orders)
        .values({
          branchId: input.branchId,
          servicingBranchId: input.branchId,
          customerName: input.customerName,
          customerPhoneHash,
          customerPhone: input.customerPhone,
          deliveryAddress: input.deliveryAddress ?? null,
          deliveryState: input.deliveryState ?? null,
          paymentMethod: 'PAY_ON_DELIVERY',
          items: input.items,
          totalAmount: input.totalAmount != null ? sql`${input.totalAmount}::numeric` : null,
          status,
          orderSource: 'offline',
          logisticsProviderId: input.logisticsProviderId ?? null,
          logisticsLocationId: input.logisticsLocationId ?? null,
          // Capture the contractor's identity — they have no user row to link to.
          customFields: { contractorName: input.contractorName },
          createdAt: deliveredAt,
          confirmedAt: deliveredAt,
          allocatedAt: deliveredAt,
          dispatchedAt: deliveredAt,
          deliveredAt,
        })
        .returning();

      const created = rows[0];
      if (!created) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to import contractor delivery' });
      }

      await tx.insert(schema.orderItems).values(
        input.items.map((item) => ({
          orderId: created.id,
          productId: item.productId,
          quantity: item.quantity,
          unitPrice: sql`${item.unitPrice}::numeric`,
          offerLabel: item.offerLabel ?? null,
        })),
      );
      return created;
    });

    const actorRow = await this.db
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, actorId))
      .limit(1);

    void this.writeTimelineEvent({
      orderId: order.id,
      eventType: 'ORDER_RECEIVED',
      actorId,
      actorName: actorRow[0]?.name ?? null,
      description: `Imported contractor delivery (${input.contractorName}, status: ${status})`,
      branchId: input.branchId,
    });

    return { id: order.id };
  }

  /**
   * Create a delivered follow-up order — CS creates orders for customers who
   * were previously delivered to. Same lifecycle as offline orders (starts
   * at CS_ASSIGNED) but tagged with `orderSource: 'delivered_follow_up'` and
   * `isDeliveredFollowUp: true` for isolation from Offline / Follow-Up pages.
   */
  async createDeliveredFollowUp(
    input: Omit<CreateOfflineOrderInput, 'offlineOrderCategory'>,
    actorId: string,
    sessionBranchId?: string | null,
  ): Promise<{ id: string }> {
    const customerPhoneHash = this.hashPhone(input.customerPhone);
    const paymentMethod = input.paymentMethod ?? 'PAY_ON_DELIVERY';

    if (paymentMethod === 'PAY_ONLINE' && (!input.customerEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.customerEmail))) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Email is required for Pay online. Please provide a valid email address.',
      });
    }

    // 14-day dedup — the SELECT + INSERT run inside ONE transaction guarded by a
    // transaction-scoped advisory lock (see the withActor block below) so
    // concurrent delivered-follow-up creates for the same phone are serialized
    // and the check-then-insert race is closed.
    const productIds = input.items.map((i) => i.productId);
    // Declared outside the try so the DedupBlock catch below can stamp the
    // cross-funnel attempt with the same marketing branch as the order.
    let branchId: string | null = null;
    try {

    // Cart attribution pull (if recovering from cart)
    if (input.cartId && (!input.campaignId || !input.mediaBuyerId)) {
      const cartRows = await this.db
        .select({
          campaignId: schema.cartAbandonments.campaignId,
          mediaBuyerId: schema.cartAbandonments.mediaBuyerId,
        })
        .from(schema.cartAbandonments)
        .where(eq(schema.cartAbandonments.id, input.cartId))
        .limit(1);
      const cart = cartRows[0];
      if (cart) {
        if (!input.campaignId && cart.campaignId) input.campaignId = cart.campaignId;
        if (!input.mediaBuyerId && cart.mediaBuyerId) input.mediaBuyerId = cart.mediaBuyerId;
      }
    }

    // Branch resolution
    branchId = await this.resolveBranchIdForNewOrder({
      campaignId: input.campaignId ?? null,
      mediaBuyerId: input.mediaBuyerId ?? null,
      fallbackBranchId: sessionBranchId ?? null,
    });

    // Delivered follow-up orders are manually created by a closer — serviced by
    // the branch the closer is working in. CS routing rules should NOT override
    // this; routing is for incoming funnel orders, not closer-created orders.
    const servicingBranchId = await this.resolveCloserServicingBranchId(actorId, sessionBranchId, branchId);
    const manualBlock = (await this.duplicateRulesFor(branchId)).manualOrderBlock;

    const order = await withActor(this.db, { id: actorId }, async (tx) => {
      // Serialize concurrent creates for this phone; held on the same connection
      // as the dedup SELECT + INSERT so check-then-insert is atomic.
      await this.acquirePhoneXactLock(tx, customerPhoneHash);

      // Per-company DUPLICATE_RULES.manualOrderBlock (BLOCK / OFF + window).
      const dup = manualBlock.mode === 'BLOCK'
        ? await this.findExistingOrderForDedup(customerPhoneHash, productIds, { executor: tx, windowDays: manualBlock.windowDays })
        : null;
      if (dup) {
        throw new DedupBlock(dup);
      }

      // Same FK guard as the public intake path: drop the tag, keep the order.
      const storableCartId = await this.resolveStorableCartId(input.cartId);

      const rows = await tx
        .insert(schema.orders)
        .values({
          campaignId: input.campaignId ?? null,
          mediaBuyerId: input.mediaBuyerId ?? null,
          branchId: branchId ?? null,
          servicingBranchId: servicingBranchId ?? null,
          assignedCsId: actorId,
          customerName: input.customerName,
          customerPhoneHash,
          customerPhone: input.customerPhone,
          customerAddress: input.customerAddress ?? null,
          deliveryAddress: input.deliveryAddress ?? null,
          deliveryNotes: input.deliveryNotes ?? null,
          deliveryState: input.deliveryState ?? null,
          customerGender: input.customerGender ?? null,
          preferredDeliveryDate: input.preferredDeliveryDate ?? null,
          customerEmail: input.customerEmail ?? null,
          paymentMethod: paymentMethod === 'PAY_ONLINE' ? 'PAY_ONLINE' : 'PAY_ON_DELIVERY',
          paymentStatus: paymentMethod === 'PAY_ONLINE' ? 'PENDING' : null,
          paymentProvider: paymentMethod === 'PAY_ONLINE' ? 'PAYSTACK' : null,
          items: input.items,
          totalAmount: input.totalAmount != null ? sql`${input.totalAmount}::numeric` : null,
          currencyCode: input.currencyCode ? input.currencyCode.toUpperCase() : await this.baseCurrencyForBranch(branchId),
          status: 'CS_ASSIGNED',
          orderSource: 'delivered_follow_up',
          isDeliveredFollowUp: true,
          cartId: storableCartId,
          customFields: input.customFields ?? null,
        })
        .returning();

      const created = rows[0];
      if (!created) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create delivered follow-up order' });
      }

      await tx.insert(schema.orderItems).values(
        input.items.map((item) => ({
          orderId: created.id,
          productId: item.productId,
          quantity: item.quantity,
          unitPrice: sql`${item.unitPrice}::numeric`,
          offerLabel: item.offerLabel ?? null,
        })),
      );
      return created;
    });

    if (input.cartId) {
      this.cartService.convert(input.cartId, order.id, actorId).catch(() => {});
    }

    this.events.emitNewOrder({
      orderId: order.id,
      productName: 'Delivered follow-up order created',
      branchId: order.branchId ?? null,
      servicingBranchId: servicingBranchId ?? null,
      mediaBuyerId: order.mediaBuyerId ?? null,
    });
    this.events.emitToUser(actorId, 'order:assigned', { orderId: order.id });
    this.events.emitToRoom('cs-all', 'order:new', { orderId: order.id }, servicingBranchId ?? null);

    this.notifications.enqueueCreate({
      userId: actorId,
      type: 'order:assigned',
      title: 'Delivered follow-up order created',
      body: 'You created a delivered follow-up order. It is assigned to you.',
      data: { orderId: order.id },
    });

    const [actorRow, mediaBuyerName] = await Promise.all([
      this.db
        .select({ name: schema.users.name })
        .from(schema.users)
        .where(eq(schema.users.id, actorId))
        .limit(1),
      order.mediaBuyerId ? this.resolveUserNameById(order.mediaBuyerId) : Promise.resolve(null),
    ]);
    const actorName = actorRow[0]?.name ?? null;
    const mbSuffix = mediaBuyerName ? ` — attributed to media buyer ${mediaBuyerName}` : '';

    void this.writeTimelineEvent({
      orderId: order.id,
      eventType: 'ORDER_RECEIVED',
      actorId: actorId,
      actorName,
      description: `Delivered follow-up order created${mbSuffix}`,
      metadata:
        mediaBuyerName && order.mediaBuyerId
          ? { mediaBuyerId: order.mediaBuyerId, mediaBuyerName }
          : undefined,
      branchId: order.branchId ?? null,
    });

    void this.writeTimelineEvent({
      orderId: order.id,
      eventType: 'ORDER_MANUALLY_ASSIGNED',
      actorId: actorId,
      actorName,
      description: `Assigned to ${actorName ?? 'creator'} (auto-assigned on delivered follow-up creation)`,
      branchId: order.branchId ?? null,
    });

    return { id: order.id };

    } catch (err) {
      if (err instanceof DedupBlock) {
        const w = err.winner;
        await this.recordCrossFunnelAttempt({
          customerPhoneHash,
          customerPhone: input.customerPhone,
          customerName: input.customerName,
          productIds,
          mediaBuyerId: input.mediaBuyerId ?? actorId,
          campaignId: input.campaignId ?? null,
          // MARKETING branch — must match the branch stamped on the order itself.
          // Was hardcoded null, which produced cross-funnel rows belonging to no
          // company (company is derived via branches.group_id) that then surfaced
          // under whichever company a global viewer had selected.
          branchId: branchId ?? null,
          winner: {
            id: w.id,
            mediaBuyerId: w.mediaBuyerId ?? actorId,
            source: w.source,
            campaignId: w.campaignId,
            orderNumber: w.orderNumber,
            status: w.status,
          },
        }).catch(() => {});
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            `Duplicate: an order for this customer and product already exists (${w.id.slice(0, 8)}…, status: ${w.status}). Please check existing orders before creating a new one.`,
        });
      }
      throw err;
    }
  }

  /**
   * Recover an abandoned cart as an offline order (CEO 2026-06-09).
   * Cart-recovered orders use `orderSource: 'offline'` so they are excluded from
   * marketing CR/DR/CPA metrics. MB attribution (mediaBuyerId) is preserved for
   * reference but the order only surfaces in CS/offline metrics.
   * CS can supplement missing fields (address, items, etc.) from the modal.
   */
  async recoverFromCart(
    cartId: string,
    overrides: {
      customerAddress?: string;
      deliveryAddress?: string;
      deliveryNotes?: string;
      deliveryState?: string;
      customerGender?: string;
      preferredDeliveryDate?: string;
      paymentMethod?: 'PAY_ON_DELIVERY' | 'PAY_ONLINE';
      customerEmail?: string;
      items?: Array<{ productId: string; quantity: number; unitPrice: number; offerLabel?: string }>;
      totalAmount?: number;
    },
    actorId: string,
  ): Promise<{ id: string }> {
    // 1. Read the cart row for attribution + customer data.
    const [cart] = await this.db
      .select()
      .from(schema.cartAbandonments)
      .where(eq(schema.cartAbandonments.id, cartId))
      .limit(1);
    if (!cart) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Cart not found' });
    }
    if (cart.status === 'CONVERTED') {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'This cart has already been converted to an order' });
    }
    if (!cart.customerPhone) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Cart has no phone number — cannot create order' });
    }

    // 2. Build order input from cart + CS overrides.
    const phoneHash = this.hashPhone(cart.customerPhone);
    let items: Array<{ productId: string; quantity: number; unitPrice: number; offerLabel?: string }>;
    if (overrides.items && overrides.items.length > 0) {
      items = overrides.items;
    } else if (cart.productId) {
      // No CS override — synthesize from the cart. Resolve the real tier price: a
      // placeholder 0 would not match the campaign's allowlisted tiers in
      // `checkEdgeFormLineItems` (edge-form source), and the order would be
      // created flagged "Check price" instead of clean.
      const quantity = cart.quantity ?? 1;
      const unitPrice = await this.resolveCartTierPrice({
        campaignId: cart.campaignId,
        productId: cart.productId,
        offerLabel: cart.offerLabel,
        quantity,
      });
      items = [{ productId: cart.productId, quantity, unitPrice, offerLabel: cart.offerLabel ?? undefined }];
    } else {
      items = [];
    }
    if (items.length === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'At least one item is required' });
    }

    // Dedup guard — the recovery path creates the order as `offline`, and every
    // dedup branch in create() is gated to orderSource==='edge-form', so without
    // this check CS recovery runs NO order-vs-order dedup. If the customer already
    // submitted the edge form (or was recovered elsewhere) for this same
    // phone+product, recovering again would create a second live order. Refuse and
    // link the cart to the existing order so it leaves the abandonment queue.
    // NOTE: do NOT skipCartOrders here — unlike the edge-form path, recovery must
    // treat an existing cart order as a genuine duplicate, not something to beat.
    // NOT a duplicate rule (always on): recovery asks "which order did this cart
    // become?" and links to it, so a recovered cart can never become a second
    // order for a purchase that already exists.
    const existing = await this.findExistingOrderForDedup(
      phoneHash,
      items.map((i) => i.productId),
      // Recovery is a "which order did this cart become?" lookup, not a dedup
      // rejection — a DELIVERED/REMITTED order must still be found and linked.
      { includeCompleted: true },
    );
    if (existing) {
      try {
        await this.cartService.convert(cartId, existing.id, actorId);
      } catch (err) {
        this.logger.warn(`Failed to link cart ${cartId} to existing order ${existing.id}: ${err instanceof Error ? err.message : err}`);
      }
      throw new TRPCError({
        code: 'CONFLICT',
        message: `This customer already has a live order (${formatOrderNumber(existing.orderNumber, await this.resolveOrderPrefixByOrderId(existing.id))}) for this product. The cart was linked to it instead of creating a duplicate.`,
      });
    }

    const orderInput: CreateOrderInput & { cartId: string } = {
      cartId,
      campaignId: cart.campaignId ?? undefined,
      mediaBuyerId: cart.mediaBuyerId ?? undefined,
      customerName: cart.customerName,
      customerPhoneHash: phoneHash,
      customerPhone: cart.customerPhone,
      customerAddress: overrides.customerAddress ?? cart.customerAddress ?? undefined,
      deliveryAddress: overrides.deliveryAddress ?? cart.deliveryAddress ?? undefined,
      deliveryNotes: overrides.deliveryNotes ?? cart.deliveryNotes ?? undefined,
      deliveryState: overrides.deliveryState ?? cart.deliveryState ?? undefined,
      customerGender: overrides.customerGender ?? cart.customerGender ?? undefined,
      preferredDeliveryDate: overrides.preferredDeliveryDate ?? cart.preferredDeliveryDate ?? undefined,
      // Recovered by staff: no customer at the screen to pay online, so Pay on
      // delivery unless staff chose otherwise (the cart's own choice is not used).
      paymentMethod: overrides.paymentMethod ?? 'PAY_ON_DELIVERY',
      customerEmail: overrides.customerEmail ?? cart.customerEmail ?? undefined,
      items,
      totalAmount: overrides.totalAmount,
    };

    // 3. Create as offline order (CEO 2026-06-09: cart recovery is CS-only,
    // should not pollute marketing metrics). MB attribution is preserved via
    // mediaBuyerId on the order; orderSource='offline' excludes it from
    // marketing CR/DR/CPA. If campaign tier validation fails (offers changed
    // after cart was abandoned), retry without the campaign.
    // 3. Create as offline follow-up order — isFollowUp=true from birth so
    // the order NEVER appears in the main CS queue. CEO 2026-06-09: cart
    // recovery goes exclusively through Follow-Up assignment.
    let result: { id?: string };
    try {
      result = await this.create(orderInput, actorId, 'offline', { isFollowUp: true });
    } catch {
      const { campaignId: _dropped, ...inputWithoutCampaign } = orderInput;
      result = await this.create(inputWithoutCampaign, actorId, 'offline', { isFollowUp: true });
    }
    if (!result.id) {
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Order creation returned no ID' });
    }

    // 5. Convert the cart — mark as CONVERTED so it disappears from the abandonment list.
    try {
      await this.cartService.convert(cartId, result.id, actorId);
    } catch (err) {
      this.logger.warn(`Failed to mark cart ${cartId} as CONVERTED: ${err instanceof Error ? err.message : err}`);
    }

    // 6. Timeline event — record that this order was recovered from an abandoned cart.
    await withActor(this.db, { id: actorId }, async (tx) => {
      await tx.insert(schema.orderTimelineEvents).values({
        orderId: result.id!,
        eventType: 'ORDER_RESTORED' as const,
        actorId,
        actorName: null,
        description: `Order recovered from abandoned cart.`,
        metadata: { cartId, customerName: cart.customerName },
        branchId: null,
      });
    });

    return { id: result.id };
  }

  /**
   * Bulk-recover abandoned carts — optimised for speed.
   *  1. Fetches all carts + product prices in batch (2 queries)
   *  2. Resolves branches in batch
   *  3. Inserts all orders + items + timeline in ONE withActor transaction
   *  4. Converts carts fire-and-forget
   *  5. Skips auto-dispatch, notifications, dedup (batch handles assignment)
   */
  async bulkRecoverCarts(
    cartIds: string[],
    actorId: string,
  ): Promise<{ succeeded: number; failed: number; skipped: number; orderIds: string[] }> {
    if (cartIds.length === 0) return { succeeded: 0, failed: 0, skipped: 0, orderIds: [] };

    // ── 1. Batch-fetch carts ────────────────────────────────────
    const carts = await this.db
      .select()
      .from(schema.cartAbandonments)
      .where(inArray(schema.cartAbandonments.id, cartIds));

    // ── 2. Batch-resolve branches (campaign → branch) ────────────
    const campaignIds = [...new Set(carts.map((c) => c.campaignId).filter(Boolean))] as string[];
    const campaignBranches = campaignIds.length > 0
      ? await this.db
          .select({ id: schema.campaigns.id, branchId: schema.campaigns.branchId })
          .from(schema.campaigns)
          .where(inArray(schema.campaigns.id, campaignIds))
      : [];
    const campaignBranchMap = new Map(campaignBranches.map((c) => [c.id, c.branchId]));

    // ── 3. Build valid cart rows (resolve offer-aware prices) ────
    type PreparedCart = {
      cart: (typeof carts)[0];
      phoneHash: string;
      items: Array<{ productId: string; quantity: number; unitPrice: number; offerLabel?: string }>;
      branchId: string | null;
    };
    const prepared: PreparedCart[] = [];
    let failed = 0;
    const cartMap = new Map(carts.map((c) => [c.id, c]));

    for (const cartId of cartIds) {
      const cart = cartMap.get(cartId);
      if (!cart || cart.status === 'CONVERTED' || !cart.customerPhone || !cart.productId) {
        failed++;
        continue;
      }
      const quantity = cart.quantity ?? 1;
      // Resolve the real tier price (offer group → offer template → embedded
      // offers → baseSalePrice) instead of using baseSalePrice directly.
      let unitPrice = 0;
      try {
        unitPrice = cart.campaignId
          ? await this.resolveCartTierPrice({
              campaignId: cart.campaignId,
              productId: cart.productId,
              offerLabel: cart.offerLabel,
              quantity,
            })
          : 0;
      } catch {
        // Price resolution failed (campaign deleted, etc.) — proceed with 0
        // so the order still gets created; CS can fix the amount manually.
      }
      prepared.push({
        cart,
        phoneHash: this.hashPhone(cart.customerPhone),
        items: [{ productId: cart.productId, quantity, unitPrice, offerLabel: cart.offerLabel ?? undefined }],
        branchId: cart.campaignId ? (campaignBranchMap.get(cart.campaignId) ?? null) : null,
      });
    }

    if (prepared.length === 0) return { succeeded: 0, failed, skipped: 0, orderIds: [] };

    // ── 3b. Dedup guard — drop carts whose customer already has a live order ──
    // Same hole as recoverFromCart: this path inserts orders directly and runs no
    // create()-level dedup. Without this, bulk-recovering a cart whose customer
    // already submitted the edge form (or was recovered elsewhere) for the same
    // phone+product would create a second live order. Link those carts to the
    // existing order and skip them instead of creating a duplicate.
    let skipped = 0;
    // Always on (not a duplicate rule): see recoverFromCart.
    const dedupChecks = await Promise.all(
      prepared.map((p) =>
        this.findExistingOrderForDedup(
          p.phoneHash,
          p.items.map((i) => i.productId),
          // See above: recovery must still match completed orders.
          { includeCompleted: true },
        ).catch(() => null),
      ),
    );
    const deduped: PreparedCart[] = [];
    for (let i = 0; i < prepared.length; i++) {
      const existing = dedupChecks[i];
      if (existing) {
        skipped++;
        // Link the cart to the existing order so it leaves the abandonment queue.
        void this.cartService.convert(prepared[i]!.cart.id, existing.id, actorId).catch(() => {});
      } else {
        deduped.push(prepared[i]!);
      }
    }
    prepared.length = 0;
    prepared.push(...deduped);

    if (prepared.length === 0) return { succeeded: 0, failed, skipped, orderIds: [] };

    // ── 4. Single transaction: insert all orders + items + timeline ──
    const orderIds = await withActor(this.db, { id: actorId }, async (tx) => {
      const ids: string[] = [];
      // Bulk insert orders
      const orderRows = await tx
        .insert(schema.orders)
        .values(
          prepared.map((p) => ({
            campaignId: p.cart.campaignId ?? null,
            mediaBuyerId: p.cart.mediaBuyerId ?? null,
            branchId: p.branchId,
            servicingBranchId: p.branchId,
            customerName: p.cart.customerName,
            customerPhoneHash: p.phoneHash,
            customerPhone: p.cart.customerPhone ?? null,
            customerAddress: p.cart.customerAddress ?? null,
            deliveryAddress: p.cart.deliveryAddress ?? null,
            deliveryNotes: p.cart.deliveryNotes ?? null,
            deliveryState: p.cart.deliveryState ?? null,
            customerGender: p.cart.customerGender ?? null,
            preferredDeliveryDate: p.cart.preferredDeliveryDate ?? null,
            customerEmail: p.cart.customerEmail ?? null,
            // Recovered in bulk by staff: no customer to pay online.
            paymentMethod: 'PAY_ON_DELIVERY',
            items: p.items,
            totalAmount: p.items[0] ? sql`${p.items[0].unitPrice}::numeric` : null,
            status: 'UNPROCESSED' as const,
            orderSource: 'offline' as const,
            isFollowUp: true,
            cartId: p.cart.id,
            customFields: null,
          })),
        )
        .returning({ id: schema.orders.id });

      for (const row of orderRows) ids.push(row.id);

      // Bulk insert order_items
      const allItems: Array<{ orderId: string; productId: string; quantity: number; unitPrice: ReturnType<typeof sql>; offerLabel: string | null }> = [];
      for (let i = 0; i < prepared.length; i++) {
        const orderId = ids[i];
        if (!orderId) continue;
        for (const item of prepared[i]!.items) {
          allItems.push({
            orderId,
            productId: item.productId,
            quantity: item.quantity,
            unitPrice: sql`${item.unitPrice}::numeric`,
            offerLabel: item.offerLabel ?? null,
          });
        }
      }
      if (allItems.length > 0) {
        await tx.insert(schema.orderItems).values(allItems);
      }

      // Bulk insert timeline events
      const timelineRows = prepared.map((p, i) => ({
        orderId: ids[i]!,
        eventType: 'ORDER_RESTORED' as const,
        actorId,
        actorName: null as string | null,
        description: 'Order recovered from abandoned cart.',
        metadata: { cartId: p.cart.id, customerName: p.cart.customerName },
        branchId: null as string | null,
      })).filter((r) => r.orderId);
      if (timelineRows.length > 0) {
        await tx.insert(schema.orderTimelineEvents).values(timelineRows);
      }

      return ids;
    });

    // ── 5. Fire-and-forget: convert carts ────────────────────────
    for (let i = 0; i < prepared.length; i++) {
      const orderId = orderIds[i];
      if (orderId) {
        void this.cartService.convert(prepared[i]!.cart.id, orderId, actorId).catch(() => {});
      }
    }

    return { succeeded: orderIds.length, failed, skipped, orderIds };
  }

  /** SHA-256 hash of phone for offline order creation (server-side only). */
  /**
   * Hash a phone number for dedup / cross-funnel matching.
   * Must produce the SAME hash as the edge-worker's `hashPhone()`:
   *   sha256("yannis:phone:" + normalizedDigits)
   * Nigerian local format (0XXXXXXXXXX) is normalized to international (234XXXXXXXXXX)
   * so the same physical phone always matches regardless of how the customer typed it.
   */
  hashPhone(phone: string): string {
    // Country-aware canonicalization (shared so edge/API/seed hashes match).
    const digits = normalizePhoneForHash(phone);
    return createHash('sha256').update(`yannis:phone:${digits}`).digest('hex');
  }

  /**
   * Derive the two 32-bit advisory-lock keys from a phone hash. Shared by the
   * inline session-lock (legacy edge path) and the transaction-scoped lock used
   * by the manual create paths so both key off the same customer identity.
   */
  private phoneAdvisoryLockKeys(phoneHash: string): { key1: number; key2: number } {
    const hashHex = phoneHash.slice(0, 16);
    return {
      key1: parseInt(hashHex.slice(0, 8), 16) | 0,
      key2: parseInt(hashHex.slice(8, 16), 16) | 0,
    };
  }

  /**
   * Acquire a TRANSACTION-scoped advisory lock on the given tx connection.
   * Unlike the session-level `pg_try_advisory_lock` this replaced, it:
   *   - BLOCKS until the lock is free (never fails open), and
   *   - is held on the SAME connection as the dedup SELECT + INSERT, and
   *   - is auto-released on commit/rollback (no manual unlock, no leak).
   * This is what actually serializes concurrent creates for the same phone and
   * closes the check-then-insert race that let rapid CS re-submits duplicate.
   */
  private async acquirePhoneXactLock(tx: Tx, phoneHash: string): Promise<void> {
    const { key1, key2 } = this.phoneAdvisoryLockKeys(phoneHash);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${key1}, ${key2})`);
  }

  /**
   * Cart recovery: pull the tier price for (campaign, product, offerLabel, quantity).
   * Mirrors the source-of-truth lookup in `checkEdgeFormLineItems` so the
   * synthesized line items pass the same allowlist gate.
   *
   * Lookup order matches the gate: campaign offer_group → product offer_templates →
   * product.offers JSON → product.baseSalePrice. If nothing matches the label/qty,
   * falls back to product.baseSalePrice (the cart predates the current tier list).
   */
  private async resolveCartTierPrice(params: {
    campaignId: string;
    productId: string;
    offerLabel: string | null | undefined;
    quantity: number;
  }): Promise<number> {
    const { campaignId, productId, offerLabel, quantity } = params;
    const labelTrim = (offerLabel ?? '').trim();

    const [camp] = await this.db
      .select({
        offerGroupId: schema.campaigns.offerGroupId,
        formConfig: schema.campaigns.formConfig,
      })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId))
      .limit(1);

    if (camp?.offerGroupId) {
      const rows = await this.db
        .select({
          label: schema.offerGroupItems.label,
          price: schema.offerGroupItems.price,
          quantity: schema.offerGroupItems.quantity,
        })
        .from(schema.offerGroupItems)
        .where(
          and(
            eq(schema.offerGroupItems.offerGroupId, camp.offerGroupId),
            eq(schema.offerGroupItems.productId, productId),
            eq(schema.offerGroupItems.status, 'ACTIVE'),
          ),
        );
      const match = rows.find(
        (r) =>
          (r.quantity ?? 1) === quantity &&
          (labelTrim ? r.label.trim() === labelTrim : true),
      ) ?? rows[0];
      if (match) return Number(match.price);
    }

    const selectedIds = (camp?.formConfig as { selectedOfferTemplateIds?: string[] } | null | undefined)
      ?.selectedOfferTemplateIds;
    const tmplConds = [
      eq(schema.offerTemplates.productId, productId),
      eq(schema.offerTemplates.status, 'ACTIVE'),
    ];
    if (selectedIds?.length) {
      tmplConds.push(inArray(schema.offerTemplates.id, selectedIds));
    }
    const templates = await this.db
      .select({
        name: schema.offerTemplates.name,
        price: schema.offerTemplates.price,
        quantity: schema.offerTemplates.quantity,
      })
      .from(schema.offerTemplates)
      .where(and(...tmplConds));
    const tmplMatch =
      templates.find(
        (t) =>
          (t.quantity ?? 1) === quantity &&
          (labelTrim ? t.name.trim() === labelTrim : true),
      ) ?? templates[0];
    if (tmplMatch) return Number(tmplMatch.price);

    const [product] = await this.db
      .select({ baseSalePrice: schema.products.baseSalePrice, offers: schema.products.offers })
      .from(schema.products)
      .where(eq(schema.products.id, productId))
      .limit(1);
    const embedded = product?.offers as
      | Array<{ label?: string; qty?: number; price?: string | number }>
      | null
      | undefined;
    if (Array.isArray(embedded)) {
      const embMatch =
        embedded.find(
          (o) =>
            (typeof o.qty === 'number' ? o.qty : 1) === quantity &&
            (labelTrim ? String(o.label ?? '').trim() === labelTrim : true),
        ) ?? embedded[0];
      if (embMatch?.price != null) return Number(embMatch.price);
    }
    return Number(product?.baseSalePrice ?? 0);
  }

  // ── Unsubmitted properly filled forms → orders (owner decision 2026-10-07) ──

  private convertingUnsubmittedForms = false;
  /** Carts the converter already tried and left for the pull (in-process, per window). */
  private readonly unsubmittedFormsTried = new Map<string, number>();

  /**
   * Every 2 minutes: a cart whose customer filled every required field and chose
   * an offer, but never pressed submit, is created as a NORMAL order ~30 min
   * after they went quiet (orders.capture_source = 'UNSUBMITTED_FORM', internal
   * only, no badge). Going forward only (recently abandoned carts). Anything it
   * cannot convert cleanly is left for the cart pull, which takes it as a cart
   * order after PULL_HOLD_MINUTES. Never throws.
   */
  @Cron('30 */2 * * * *')
  @Exclusive('convert-unsubmitted-forms')
  async convertUnsubmittedFullForms(): Promise<number> {
    if (this.convertingUnsubmittedForms) return 0;
    this.convertingUnsubmittedForms = true;
    let converted = 0;
    try {
      // Window 25..55 min after ABANDONED: never overlaps the pull (60 min hold).
      const rows = (await this.db.execute(sql.raw(`
        SELECT ca.id FROM cart_abandonments ca
        WHERE ${FULL_FORM_CART_SQL}
          AND ca.converted_order_id IS NULL
          AND ca.skip_reason IS NULL
          AND NOT EXISTS (SELECT 1 FROM cart_orders co WHERE co.source_cart_id = ca.id)
          AND ca.updated_at <= now() - INTERVAL '${CONVERT_AFTER_ABANDONED_MINUTES} minutes'
          AND ca.updated_at > now() - INTERVAL '${CONVERT_WINDOW_END_MINUTES} minutes'
        ORDER BY ca.updated_at DESC
        LIMIT 200
      `))) as unknown as Array<{ id: string }>;
      // Newest first, skipping carts already tried, so unconvertible carts can
      // never crowd out new ones.
      const now = Date.now();
      for (const [id, at] of this.unsubmittedFormsTried) {
        if (now - at > 2 * 60 * 60 * 1000) this.unsubmittedFormsTried.delete(id);
      }
      const todo = rows.filter((r) => !this.unsubmittedFormsTried.has(r.id)).slice(0, 50);
      for (const row of todo) {
        this.unsubmittedFormsTried.set(row.id, now);
        try {
          if (await this.convertUnsubmittedCart(row.id)) converted++;
        } catch (err) {
          this.logger.warn(`Unsubmitted form ${row.id} not converted (falls back to cart order): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (converted > 0) this.logger.log(`Created ${converted} order(s) from properly filled forms that were not submitted`);
    } catch (err) {
      this.logger.error(`convertUnsubmittedFullForms failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.convertingUnsubmittedForms = false;
    }
    return converted;
  }

  /** Create the order for one unsubmitted full-form cart. False = left for the cart pull. */
  private async convertUnsubmittedCart(cartId: string): Promise<boolean> {
    const [cart] = await this.db
      .select()
      .from(schema.cartAbandonments)
      .where(eq(schema.cartAbandonments.id, cartId))
      .limit(1);
    if (!cart || cart.status !== 'ABANDONED' || !cart.campaignId || !cart.productId || !cart.customerPhoneHash) return false;

    // The customer already has a real order from this visit (another browser,
    // or a submit we have not linked): this cart is that order, not a new one.
    // SAME PHONE only (hash or last 9 digits). The browser session alone is NOT
    // the same customer (CLAUDE.md): a media buyer typing many customers into
    // one browser shares one session, and matching on it skipped every
    // properly filled cart after their first order (2026-11-03).
    const since = new Date(new Date(cart.createdAt).getTime() - 2 * 60 * 60 * 1000);
    const [existing] = await this.db
      .select({ id: schema.orders.id })
      .from(schema.orders)
      .where(
        and(
          // "Same phone" = hash OR last 9 raw digits (CLAUDE.md: 803… vs 0803…).
          or(
            eq(schema.orders.customerPhoneHash, cart.customerPhoneHash),
            ...((cart.customerPhone ?? '').replace(/\D/g, '').length >= 9
              ? [sql`right(regexp_replace(coalesce(${schema.orders.customerPhone}, ''), '\\D', '', 'g'), 9) = ${(cart.customerPhone ?? '').replace(/\D/g, '').slice(-9)}`]
              : []),
          ),
          gte(schema.orders.createdAt, since),
          isNull(schema.orders.deletedAt),
        ),
      )
      .limit(1);
    if (existing) return false;

    const currency = (cart.currencyCode ?? 'NGN').toUpperCase();
    if (currency !== 'NGN') return false; // per-currency tier prices: leave for CS
    const tier = await this.resolveOfferTierByLabel(cart.campaignId, cart.productId, cart.offerLabel ?? '');
    if (!tier) return false;

    // Respect the company's repeat-order rule. If it is on and this customer
    // already has an order for the product inside its window, do not create one
    // (and do not let create() log a Cross-funnel attempt or notify the MB about
    // a submission that never happened). The cart stays for the pull.
    const [camp] = await this.db
      .select({ branchId: schema.campaigns.branchId })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, cart.campaignId))
      .limit(1);
    const intakeBlock = (await this.duplicateRulesFor(camp?.branchId ?? null)).intakeBlock;
    if (intakeBlock.mode !== 'OFF') {
      const winner = await this.findExistingOrderForDedup(cart.customerPhoneHash, [cart.productId], {
        skipCartOrders: true,
        windowDays: intakeBlock.windowDays,
      });
      if (winner) return false;
    }

    const result = await this.create(
      {
        cartId: cart.id,
        campaignId: cart.campaignId,
        mediaBuyerId: cart.mediaBuyerId ?? undefined,
        customerName: cart.customerName,
        customerPhoneHash: cart.customerPhoneHash,
        customerPhone: cart.customerPhone ?? undefined,
        customerAddress: cart.customerAddress ?? undefined,
        deliveryAddress: cart.deliveryAddress ?? cart.customerAddress ?? undefined,
        deliveryState: cart.deliveryState ?? undefined,
        deliveryNotes: cart.deliveryNotes ?? undefined,
        customerGender: cart.customerGender ?? undefined,
        preferredDeliveryDate: cart.preferredDeliveryDate ?? undefined,
        customerEmail: cart.customerEmail ?? undefined,
        // Never start an online payment for a customer who is not on the page.
        paymentMethod: 'PAY_ON_DELIVERY',
        items: [{ productId: cart.productId, quantity: tier.quantity, unitPrice: tier.price, offerLabel: tier.label }],
        totalAmount: tier.price,
        currencyCode: currency,
        customFields: (cart.customFieldValues as Record<string, unknown> | null) ?? undefined,
        sessionId: cart.sessionId ?? undefined,
      } as CreateOrderInput & { cartId: string },
      null,
      'edge-form',
      { captureSource: UNSUBMITTED_FORM_CAPTURE_SOURCE },
    );
    return !!result.id && !result.alreadySubmitted && !result.duplicateRecorded;
  }

  /**
   * The base-currency tier a cart's offer label names, for this campaign's
   * product: offer group items, else the campaign's offer templates, else the
   * product's embedded offers. Null when the label matches no tier, or more than
   * one (no guessing a price).
   */
  private async resolveOfferTierByLabel(
    campaignId: string,
    productId: string,
    offerLabel: string,
  ): Promise<{ label: string; price: number; quantity: number } | null> {
    const label = offerLabel.trim();
    if (!label) return null;
    const pick = (list: Array<{ label: string; price: number; quantity: number }>) => {
      const hits = list.filter((t) => t.label.trim() === label);
      return hits.length === 1 ? hits[0]! : null;
    };
    const [camp] = await this.db
      .select({ offerGroupId: schema.campaigns.offerGroupId, formConfig: schema.campaigns.formConfig })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId))
      .limit(1);
    if (camp?.offerGroupId) {
      const items = await this.db
        .select({ label: schema.offerGroupItems.label, price: schema.offerGroupItems.price, quantity: schema.offerGroupItems.quantity })
        .from(schema.offerGroupItems)
        .where(
          and(
            eq(schema.offerGroupItems.offerGroupId, camp.offerGroupId),
            eq(schema.offerGroupItems.productId, productId),
            eq(schema.offerGroupItems.status, 'ACTIVE'),
          ),
        );
      return pick(items.map((i) => ({ label: i.label, price: Number(i.price), quantity: i.quantity ?? 1 })));
    }
    const selectedIds = (camp?.formConfig as { selectedOfferTemplateIds?: string[] } | null | undefined)?.selectedOfferTemplateIds;
    const templates = await this.db
      .select({ name: schema.offerTemplates.name, price: schema.offerTemplates.price, quantity: schema.offerTemplates.quantity })
      .from(schema.offerTemplates)
      .where(
        and(
          eq(schema.offerTemplates.productId, productId),
          eq(schema.offerTemplates.status, 'ACTIVE'),
          ...(selectedIds?.length ? [inArray(schema.offerTemplates.id, selectedIds)] : []),
        ),
      );
    if (templates.length > 0) {
      return pick(templates.map((t) => ({ label: t.name, price: Number(t.price), quantity: t.quantity ?? 1 })));
    }
    const [product] = await this.db
      .select({ offers: schema.products.offers })
      .from(schema.products)
      .where(eq(schema.products.id, productId))
      .limit(1);
    const embedded = (product?.offers as Array<{ label?: string; qty?: number; price?: string | number }> | null) ?? [];
    return pick(
      embedded
        .filter((o) => typeof o.label === 'string' && o.price != null)
        .map((o) => ({ label: o.label as string, price: Number(o.price), quantity: typeof o.qty === 'number' && o.qty >= 1 ? o.qty : 1 })),
    );
  }

  /**
   * Pay online from an older edge worker (the current one calls orders.create).
   * Order first since 2026-12-08: the order is created by create(), with the
   * same checks, never rejected. Returns the Paystack link, or the thank-you
   * page when no payment could start (the order then exists as Pay on delivery).
   * The old payment-first flow (no order until paid) lost every customer who
   * did not finish paying.
   */
  async preparePaystackOrder(input: CreateOrderInput & { cartId?: string }, actorId: string | null): Promise<{ authorizationUrl: string; reference: string }> {
    const { source: _source, ...rest } = input as CreateOrderInput & { cartId?: string; source?: string };
    const result = await this.create({ ...rest, paymentMethod: 'PAY_ONLINE' }, actorId ?? EDGE_FORM_ACTOR_ID, 'edge-form');
    if (result.authorizationUrl) {
      return { authorizationUrl: result.authorizationUrl, reference: result.id ? `order-${result.id}` : '' };
    }
    const thankYouBase = process.env.PAYSTACK_CALLBACK_BASE_URL || process.env.APP_URL || 'http://localhost:4003';
    const ref = result.id ? await this.customerOrderRef(result.id) : null;
    const thankYou = `${thankYouBase.replace(/\/$/, '')}/payment/thank-you?status=received${ref ? `&order=${encodeURIComponent(ref)}` : ''}`;
    return { authorizationUrl: thankYou, reference: '' };
  }

  /**
   * Get a single order by ID with masked phone.
   */
  /**
   * Per-order detail cache key — exposed via the static helper so the tRPC
   * router can build the same key for explicit invalidation on every order
   * mutation (transition, update, softDelete, assignToCS, bulkReassign,
   * scheduleCallback, etc.).
   */
  static buildOrderDetailCacheKey(orderId: string): string {
    return OrdersService.ORDER_DETAIL_CACHE_KEY(orderId);
  }

  /**
   * Loads the full order-detail payload (order row, items, call logs, resolved
   * names, remittance status, pending-request ids, allowed transitions) for a
   * given order id.
   *
   * Wrapped in a 60s Redis cache (`cache:orders:detail:${orderId}`). The base
   * payload is actor-independent — viewer-specific flags
   * (`viewerCanEditOrderLinePrices`, `viewerIsCsTeamSupervisor`) are computed
   * AFTER the cache lookup in the tRPC `orders.getById` procedure, and the
   * finance-stripping middleware runs after that. The customer phone is
   * stripped *inside* this method before the cache value is set, so PII never
   * touches the cache.
   *
   * Cache invalidation is explicit: every mutation that changes order state,
   * assignments, items, or remittance must call `invalidateOrderDetailCache`
   * in `apps/api/src/trpc/routers/orders.router.ts`.
   *
   * Note on serialisation: tRPC v11 in this codebase has no superjson
   * transformer, so the over-the-wire payload is plain JSON anyway — Date
   * fields become ISO strings on transit. The cache stores the same JSON
   * roundtrip; downstream consumers (finance.ensureInvoiceForOrder, etc.)
   * already accept `string | Date | null` shapes for date columns.
   */
  /**
   * Company-isolation guard for SINGLE-ORDER operations (getById / transition /
   * update / assign / delete / retrack …). Those take a raw client-supplied
   * `orderId`, so without this an org-wide-scoped caller in Company A can reach
   * Company B's order simply by passing its id — the list queries are scoped by
   * `effectiveBranchIds` but the by-id path was not.
   *
   * An order carries TWO branches: `branchId` (marketing attribution, fixed) and
   * `servicingBranchId` (the CS/fulfillment branch, set at routing). Per the
   * multi-branch rules these can legitimately differ, so the order is in scope
   * when EITHER lands inside the caller's active company — otherwise a
   * cross-branch-serviced order would vanish for the company that owns its
   * marketing attribution.
   *
   * Deliberately bypasses the order-detail cache: this reads only the two branch
   * columns, and the guard must run before any payload is served.
   */
  /** Customer journey for the order detail Journey panel (see customer-journey.ts). Caller checks company scope first. */
  async getCustomerJourney(orderId: string, effectiveBranchIds: string[] | null | undefined): Promise<CustomerJourney> {
    return loadCustomerJourney(this.db, orderId, effectiveBranchIds);
  }

  /**
   * Batch form of {@link assertOrderInCompanyScope} for the bulk endpoints, which
   * accept client-supplied id arrays (up to 2000). One query for the whole batch
   * rather than N round-trips — these run against a high-latency DB.
   *
   * All-or-nothing: if ANY id is outside the caller's company the batch is
   * refused, so a caller cannot smuggle foreign orders into an otherwise valid
   * bulk action. (`bulkTransition` is the exception — it reports per-order
   * results, so it checks inside its own loop.)
   */
  async assertOrdersInCompanyScope(
    orderIds: string[],
    effectiveBranchIds: string[] | null | undefined,
  ): Promise<void> {
    if (effectiveBranchIds == null) return; // org-wide caller
    if (orderIds.length === 0) return;

    const ids = [...new Set(orderIds)];
    const rows = await this.db
      .select({
        id: schema.orders.id,
        branchId: schema.orders.branchId,
        servicingBranchId: schema.orders.servicingBranchId,
      })
      .from(schema.orders)
      .where(inArray(schema.orders.id, ids));

    const scoped = new Set(effectiveBranchIds);
    const admitted = new Set(
      rows
        .filter(
          (r) =>
            (r.branchId != null && scoped.has(r.branchId)) ||
            (r.servicingBranchId != null && scoped.has(r.servicingBranchId)),
        )
        .map((r) => r.id),
    );
    const rejected = ids.filter((id) => !admitted.has(id));
    if (rejected.length > 0) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: `${rejected.length} of ${ids.length} order(s) are not in your company.`,
      });
    }
  }

  /**
   * Details behind the red "Typed in" tag: what this order's browser did in the
   * 30 days either side of it. Counts only, never phones (Lead Fortress).
   */
  async getTypedInDetails(orderId: string): Promise<{
    customers: number;
    orders: number;
    firstOrderAt: string | null;
    lastOrderAt: string | null;
    within2Min: number;
    shortestGapSeconds: number | null;
    forms: number;
    mediaBuyers: number;
    device: string | null;
    /** External form only (tracking script, 0380): signals over this device's rows. */
    external: {
      rows: number;
      medianFillSeconds: number | null;
      pastedRows: number;
      noTypingRows: number;
      maxTries: number | null;
      deviceSubmits: number | null;
    } | null;
  } | null> {
    const [row] = (await this.db.execute(sql`
      WITH me AS (SELECT session_id, created_at FROM all_orders WHERE id = ${orderId} AND session_id IS NOT NULL),
      s AS (
        SELECT o.customer_phone_hash, o.created_at, o.campaign_id, o.media_buyer_id,
               o.created_at - lag(o.created_at) OVER (ORDER BY o.created_at) AS gap
        FROM all_orders o, me
        WHERE o.session_id = me.session_id
          AND o.created_at BETWEEN me.created_at - interval '30 days' AND me.created_at + interval '30 days'
      )
      SELECT count(DISTINCT customer_phone_hash)::int AS customers,
             count(*)::int AS orders,
             min(created_at) AS first_order_at,
             max(created_at) AS last_order_at,
             count(*) FILTER (WHERE gap < interval '2 minutes')::int AS within_2_min,
             extract(epoch FROM min(gap))::int AS shortest_gap_seconds,
             count(DISTINCT campaign_id)::int AS forms,
             count(DISTINCT media_buyer_id)::int AS media_buyers,
             COALESCE(
               (SELECT cv.user_agent FROM campaign_views cv, me WHERE cv.session_id = me.session_id
                 ORDER BY cv.viewed_at DESC LIMIT 1),
               (SELECT e.user_agent FROM external_order_rows e, me
                 WHERE me.session_id LIKE 'ext:%' AND e.device_id = substr(me.session_id, 5) AND e.user_agent IS NOT NULL
                 ORDER BY e.created_at DESC LIMIT 1)
             ) AS user_agent,
             (SELECT jsonb_build_object(
                       'rows', count(*),
                       'medianFillSeconds', percentile_disc(0.5) WITHIN GROUP (ORDER BY e.fill_seconds),
                       'pastedRows', count(*) FILTER (WHERE e.pasted > 0),
                       'noTypingRows', count(*) FILTER (WHERE e.keys_typed = 0),
                       'maxTries', max(e.tries),
                       'deviceSubmits', max(e.device_submits))
                FROM external_order_rows e, me
               WHERE me.session_id LIKE 'ext:%' AND e.device_id = substr(me.session_id, 5)
                 AND e.created_at BETWEEN me.created_at - interval '30 days' AND me.created_at + interval '30 days'
             ) AS external
      FROM s
      HAVING count(*) > 0
    `)) as unknown as Array<{
      customers: number; orders: number; first_order_at: Date | string | null; last_order_at: Date | string | null;
      within_2_min: number; shortest_gap_seconds: number | null; forms: number; media_buyers: number; user_agent: string | null;
      external: { rows: number; medianFillSeconds: number | null; pastedRows: number; noTypingRows: number; maxTries: number | null; deviceSubmits: number | null } | null;
    }>;
    if (!row) return null;
    const iso = (v: Date | string | null) => (v == null ? null : new Date(v).toISOString());
    return {
      customers: row.customers,
      orders: row.orders,
      firstOrderAt: iso(row.first_order_at),
      lastOrderAt: iso(row.last_order_at),
      within2Min: row.within_2_min,
      shortestGapSeconds: row.shortest_gap_seconds,
      forms: row.forms,
      mediaBuyers: row.media_buyers,
      device: describeDevice(row.user_agent),
      external: row.external && row.external.rows > 0 ? row.external : null,
    };
  }

  async assertOrderInCompanyScope(
    orderId: string,
    effectiveBranchIds: string[] | null | undefined,
  ): Promise<void> {
    // Org-wide caller (SuperAdmin / Support / no company selected) — nothing to check.
    if (effectiveBranchIds == null) return;

    const rows = await this.db
      .select({
        branchId: schema.orders.branchId,
        servicingBranchId: schema.orders.servicingBranchId,
      })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);

    const row = rows[0];
    if (!row) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }

    assertEntityInScopeAny([row.branchId, row.servicingBranchId], effectiveBranchIds, {
      message: 'This order is not in your company.',
    });
  }

  async getById(orderId: string): ReturnType<OrdersService['loadOrderDetailPayload']> {
    return this.cache.getOrSet(
      OrdersService.ORDER_DETAIL_CACHE_KEY(orderId),
      OrdersService.ORDER_DETAIL_CACHE_TTL_SECONDS,
      () => this.loadOrderDetailPayload(orderId),
    );
  }

  private async loadOrderDetailPayload(orderId: string) {
    const rows = await this.db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);

    const order = rows[0];
    if (!order) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }

    // Get allowed next statuses for UI button state
    const allowedTransitions = getAllowedNextStatuses(order.status as OrderStatus);

    // Resolve display names for users, campaign, logistics (so UI shows names instead of IDs)
    const userIds = [
      order.assignedCsId,
      order.mediaBuyerId,
      order.riderId,
      order.lockedBy,
    ].filter((id): id is string => Boolean(id));
    const uniqueUserIds = [...new Set(userIds)];

    // One parallel wave. Order items + call logs are keyed only on `orderId`
    // and independent of the name-resolution queries, so they run alongside
    // them rather than as two extra sequential round-trips beforehand.
    const [itemRows, calls, userRows, campaignRow, providerRow, locationRow] = await Promise.all([
      this.db
        .select({
          id: schema.orderItems.id,
          orderId: schema.orderItems.orderId,
          productId: schema.orderItems.productId,
          quantity: schema.orderItems.quantity,
          unitPrice: schema.orderItems.unitPrice,
          offerLabel: schema.orderItems.offerLabel,
          productName: schema.products.name,
        })
        .from(schema.orderItems)
        .leftJoin(schema.products, eq(schema.orderItems.productId, schema.products.id))
        .where(eq(schema.orderItems.orderId, orderId)),
      this.db
        .select()
        .from(schema.callLogs)
        .where(eq(schema.callLogs.orderId, orderId))
        .orderBy(desc(schema.callLogs.startedAt)),
      uniqueUserIds.length > 0
        ? this.db
            .select({ id: schema.users.id, name: schema.users.name })
            .from(schema.users)
            .where(inArray(schema.users.id, uniqueUserIds))
        : Promise.resolve([]),
      order.campaignId
        ? this.db
            // Pull formConfig too — the order-detail UI needs `formConfig.customFields[]`
            // to map the saved `orders.custom_fields` response object back into labelled
            // rows ("Shirt size: Large"). Without the field definitions all the UI has is
            // an opaque { fieldId: value } map.
            .select({ id: schema.campaigns.id, name: schema.campaigns.name, formConfig: schema.campaigns.formConfig })
            .from(schema.campaigns)
            .where(eq(schema.campaigns.id, order.campaignId))
            .limit(1)
        : Promise.resolve([]),
      order.logisticsProviderId
        ? this.db
            .select({ id: schema.logisticsProviders.id, name: schema.logisticsProviders.name })
            .from(schema.logisticsProviders)
            .where(eq(schema.logisticsProviders.id, order.logisticsProviderId))
            .limit(1)
        : Promise.resolve([]),
      order.logisticsLocationId
        ? this.db
            .select({ id: schema.logisticsLocations.id, name: schema.logisticsLocations.name })
            .from(schema.logisticsLocations)
            .where(eq(schema.logisticsLocations.id, order.logisticsLocationId))
            .limit(1)
        : Promise.resolve([]),
    ]);

    const items = itemRows.map((row) => ({
      id: row.id,
      orderId: row.orderId,
      productId: row.productId,
      quantity: row.quantity,
      unitPrice: row.unitPrice,
      offerLabel: row.offerLabel ?? null,
      productName: row.productName ?? null,
    }));

    const userNames = new Map(userRows.map((r) => [r.id, r.name]));
    const assignedCsName = order.assignedCsId ? userNames.get(order.assignedCsId) ?? null : null;
    const mediaBuyerName = order.mediaBuyerId ? userNames.get(order.mediaBuyerId) ?? null : null;
    const riderName = order.riderId ? userNames.get(order.riderId) ?? null : null;
    const lockedByName = order.lockedBy ? userNames.get(order.lockedBy) ?? null : null;
    const campaignName = campaignRow[0]?.name ?? null;
    /**
     * Field definitions for the campaign's form-builder custom fields. Returned alongside
     * the order so order-detail UIs can render `label: value` pairs from the response object
     * stored in `orders.custom_fields`. Empty array when the campaign has no custom fields
     * (or when the order has no campaign at all).
     */
    const campaignCustomFieldDefs: Array<{
      id: string;
      type: string;
      label: string;
      order: number;
      options?: string[];
    }> = (() => {
      const fc = campaignRow[0]?.formConfig as { customFields?: unknown } | undefined | null;
      if (!fc || !Array.isArray(fc.customFields)) return [];
      return (fc.customFields as Array<{ id: string; type: string; label: string; order: number; options?: string[] }>)
        .filter((f) => f && typeof f.id === 'string')
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    })();
    const logisticsProviderName = providerRow[0]?.name ?? null;
    const logisticsLocationName = locationRow[0]?.name ?? null;

    // Final wave — three independent lookups keyed only on `orderId`:
    //   1) delivery remittance status for this order (if any),
    //   2) pending permission_request to change a line price,
    //   3) pending permission_request to archive (soft-delete) the order.
    // Previously these ran sequentially (3 RTTs); fanning out collapses them
    // to a single wall-clock round-trip on the cache-miss detail load.
    const [remittanceRow, pendingPriceRequest, pendingOrderDeletionRequestId, pendingDeliveredOrderDeletionRequestId, pendingRetrackRequestId, duplicateDeliveryWarning, deliveredByEvent] =
      await Promise.all([
        this.db
          .select({
            remittanceId: schema.deliveryRemittances.id,
            remittanceStatus: schema.deliveryRemittances.status,
          })
          .from(schema.deliveryRemittanceOrders)
          .innerJoin(
            schema.deliveryRemittances,
            eq(schema.deliveryRemittanceOrders.deliveryRemittanceId, schema.deliveryRemittances.id),
          )
          .where(eq(schema.deliveryRemittanceOrders.orderId, orderId))
          .limit(1),
        this.findPendingOrderLinePriceRequest(orderId),
        this.findPendingOrderDeletionRequestId(orderId),
        this.findPendingDeliveredOrderDeletionRequestId(orderId),
        this.findPendingOrderRetrackRequestId(orderId),
        this.findDuplicateDeliveryCounterpart(orderId, order),
        // Who marked this order DELIVERED — shown on order detail as "Delivered by [name]"
        order.deliveredAt
          ? this.db
              .select({ actorName: schema.orderTimelineEvents.actorName })
              .from(schema.orderTimelineEvents)
              .where(
                and(
                  eq(schema.orderTimelineEvents.orderId, orderId),
                  eq(schema.orderTimelineEvents.eventType, 'ORDER_DELIVERED'),
                ),
              )
              .orderBy(desc(schema.orderTimelineEvents.createdAt))
              .limit(1)
          : Promise.resolve([]),
      ]);

    const remittanceStatus = remittanceRow[0]?.remittanceStatus ?? null;
    const remittanceId = remittanceRow[0]?.remittanceId ?? null;

    // "Already a cart order": the cart order this order may duplicate, for the
    // banner. Best-effort: a missing row just shows the banner without a number.
    let cartOrderCheckInfo: { id: string; label: string; status: string } | null = null;
    if (order.cartOrderCheck) {
      try {
        const [co] = await this.db
          .select({ id: schema.cartOrders.id, orderNumber: schema.cartOrders.orderNumber, status: schema.cartOrders.status })
          .from(schema.cartOrders)
          .where(eq(schema.cartOrders.id, order.cartOrderCheck))
          .limit(1);
        if (co) {
          cartOrderCheckInfo = {
            id: co.id,
            label: formatOrderNumber(co.orderNumber, await this.resolveOrderPrefix(order).catch(() => null)),
            status: co.status,
          };
        }
      } catch {
        cartOrderCheckInfo = null;
      }
    }

    const { customerPhone: _rawPhone, ...orderSafe } = order;
    // Flagged duplicate the 2-hourly clean-up will remove (company cleanupCron = DELETE).
    // Only the sure cases: early stage and not locked for follow-up (duplicateLosersQuery
    // skips frozen orders). CONFIRMED copies have extra conditions (DELETABLE_CONFIRMED),
    // so they keep the "compare and tell your Head of CS" banner. Drives the CS banner.
    const duplicateAutoClear =
      order.isDuplicate === 'FLAGGED' &&
      ['UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED'].includes(order.status) &&
      !order.frozenForFollowUp &&
      // Paid online or paying: the clean-up never deletes it (duplicateLosersQuery).
      order.paymentStatus !== 'PAID' &&
      order.paymentStatus !== 'PENDING' &&
      (await this.duplicateRulesFor(order.branchId)).cleanupCron.mode === 'DELETE';

    return {
      ...orderSafe,
      duplicateAutoClear,
      cartOrderCheckInfo,
      customerPhoneDisplay: formatOrderCustomerPhoneDisplay(order.customerPhone, order.customerPhoneHash, order.currencyCode),
      orderItems: items,
      callLogs: calls,
      allowedTransitions,
      assignedCsName,
      mediaBuyerName,
      campaignName,
      campaignCustomFieldDefs,
      logisticsProviderName,
      logisticsLocationName,
      riderName,
      lockedByName,
      remittanceStatus,
      remittanceId,
      pendingOrderLinePriceRequestId: pendingPriceRequest?.id ?? null,
      pendingLinePriceChangeProposal: pendingPriceRequest ? {
        items: ((pendingPriceRequest.payload as Record<string, unknown>)?.items ?? []) as Array<{ productId: string; quantity: number; unitPrice: number; offerLabel?: string }>,
        totalAmount: Number((pendingPriceRequest.payload as Record<string, unknown>)?.totalAmount ?? 0),
        reason: pendingPriceRequest.reason,
        requesterName: pendingPriceRequest.requesterName,
      } : null,
      pendingOrderDeletionRequestId,
      pendingDeliveredOrderDeletionRequestId,
      pendingRetrackRequestId,
      duplicateDeliveryWarning,
      deliveredByName: deliveredByEvent[0]?.actorName ?? null,
    };
  }

  /**
   * Same rules as tRPC `orders.getById` — call after loading an order row before returning
   * order-scoped payloads (e.g. `finance.getInvoiceByOrder`).
   */
  assertActorMayViewOrderForRead(
    actor: SessionUser,
    order: { mediaBuyerId: string | null },
  ): void {
    if (actor.role === 'SUPER_ADMIN' || actor.role === 'ADMIN') return;
    const perms = actor.permissions ?? [];
    const hasOrdersView = perms.some((p) => canonicalPermissionCode(p) === 'orders.view');
    if (hasOrdersView) return;

    const hasMarketingOrdersView = perms.some(
      (p) => canonicalPermissionCode(p) === 'marketing.orders.view',
    );
    if (!hasMarketingOrdersView) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Not authorized to view this order',
      });
    }
    if (actor.role !== 'HEAD_OF_MARKETING' && order.mediaBuyerId !== actor.id) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Not authorized to view this order',
      });
    }
  }

  /**
   * Batch customer names for inventory DELIVERY movement labels. Same visibility as
   * `orders.getById` + `assertActorMayViewOrderForRead`; rows the actor cannot read are omitted.
   */
  async listCustomerNamesByOrderIds(
    actor: SessionUser,
    orderIds: string[],
  ): Promise<Array<{ orderId: string; customerName: string }>> {
    const unique = [...new Set(orderIds)];
    if (unique.length === 0) return [];

    const rows = await this.db
      .select({
        id: schema.orders.id,
        mediaBuyerId: schema.orders.mediaBuyerId,
        customerName: schema.orders.customerName,
      })
      .from(schema.orders)
      .where(and(inArray(schema.orders.id, unique), isNull(schema.orders.deletedAt)));

    const out: Array<{ orderId: string; customerName: string }> = [];
    for (const row of rows) {
      try {
        this.assertActorMayViewOrderForRead(actor, { mediaBuyerId: row.mediaBuyerId });
        out.push({ orderId: row.id, customerName: row.customerName });
      } catch {
        /* same as failed per-order getById — omit */
      }
    }
    return out;
  }

  /**
   * Stock-band threshold for the CS_CLOSER allocate dropdown — they're not
   * allowed to see exact counts (CEO directive), but a coarse "Above 50 /
   * Below 50" hint is enough for them to spot hubs that are running low
   * before they assign.
   */
  private static readonly CS_STOCK_BAND_THRESHOLD = 50;

  async listAllocatableLocations(
    orderId: string,
    viewerRole?: string | null,
  ): Promise<Array<{
    id: string;
    name: string;
    address: string | null;
    whatsappGroupLink: string | null;
    providerName: string | null;
    /** `WAREHOUSE` = internal hub; `THIRD_PARTY` = external 3PL. */
    providerKind: string | null;
    eligible: boolean;
    reason: string | null;
    availabilityByProduct: Array<{
      productId: string;
      productName: string;
      needed: number;
      available: number;
    }> | null;
    /**
     * Coarse stock-level hint for viewers who aren't allowed to see exact
     * counts (CS_CLOSER). `null` for everyone else — they get exact numbers
     * via `availabilityByProduct`. Band threshold lives in `CS_STOCK_BAND_THRESHOLD`.
     */
    stockBandByProduct: Array<{
      productId: string;
      productName: string;
      band: 'ABOVE_THRESHOLD' | 'BELOW_THRESHOLD';
    }> | null;
  }>> {
    // Check orders table first, then fall back to follow_up_orders
    let orderItems: Array<{ productId: string; quantity: number; productName: string | null }>;
    // Currency + fulfilling branch of the order, used below to only offer
    // logistics agents in the same country and company.
    let orderScope: { currencyCode: string | null; branchId: string | null } | undefined;

    const [orderRow] = await this.db
      .select({
        id: schema.orders.id,
        currencyCode: schema.orders.currencyCode,
        branchId: sql<string | null>`COALESCE(${schema.orders.servicingBranchId}, ${schema.orders.branchId})`,
      })
      .from(schema.orders)
      .where(and(eq(schema.orders.id, orderId), isNull(schema.orders.deletedAt)))
      .limit(1);

    if (orderRow) {
      orderScope = orderRow;
      orderItems = await this.db
        .select({
          productId: schema.orderItems.productId,
          quantity: schema.orderItems.quantity,
          productName: schema.products.name,
        })
        .from(schema.orderItems)
        .leftJoin(schema.products, eq(schema.orderItems.productId, schema.products.id))
        .where(eq(schema.orderItems.orderId, orderId));
    } else {
      // Fallback: follow-up order
      const [fuRow] = await this.db
        .select({
          id: schema.followUpOrders.id,
          currencyCode: schema.followUpOrders.currencyCode,
          branchId: sql<string | null>`COALESCE(${schema.followUpOrders.servicingBranchId}, ${schema.followUpOrders.branchId})`,
        })
        .from(schema.followUpOrders)
        .where(and(eq(schema.followUpOrders.id, orderId), isNull(schema.followUpOrders.deletedAt)))
        .limit(1);
      if (!fuRow) {
        // Fallback: cart order
        const [coRow] = await this.db
          .select({
            id: schema.cartOrders.id,
            currencyCode: schema.cartOrders.currencyCode,
            branchId: sql<string | null>`COALESCE(${schema.cartOrders.servicingBranchId}, ${schema.cartOrders.branchId})`,
          })
          .from(schema.cartOrders)
          .where(and(eq(schema.cartOrders.id, orderId), isNull(schema.cartOrders.deletedAt)))
          .limit(1);
        if (!coRow) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
        }
        orderScope = coRow;
        orderItems = await this.db
          .select({
            productId: schema.cartOrderItems.productId,
            quantity: schema.cartOrderItems.quantity,
            productName: schema.products.name,
          })
          .from(schema.cartOrderItems)
          .leftJoin(schema.products, eq(schema.cartOrderItems.productId, schema.products.id))
          .where(eq(schema.cartOrderItems.cartOrderId, orderId));
      } else {
        orderScope = fuRow;
        orderItems = await this.db
          .select({
            productId: schema.followUpOrderItems.productId,
            quantity: schema.followUpOrderItems.quantity,
            productName: schema.products.name,
          })
          .from(schema.followUpOrderItems)
          .leftJoin(schema.products, eq(schema.followUpOrderItems.productId, schema.products.id))
          .where(eq(schema.followUpOrderItems.followUpOrderId, orderId));
      }
    }

    if (orderItems.length === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Order has no line items to allocate.' });
    }

    // Expand bundle products into their components for allocation eligibility.
    // The order item shows the bundle name, but stock lives on the components.
    const rawProductIds = [...new Set(orderItems.map((i) => i.productId))];
    const bundleRows = rawProductIds.length > 0
      ? await this.db
          .select({
            bundleProductId: schema.productBundleComponents.bundleProductId,
            componentProductId: schema.productBundleComponents.componentProductId,
            quantity: schema.productBundleComponents.quantity,
          })
          .from(schema.productBundleComponents)
          .where(inArray(schema.productBundleComponents.bundleProductId, rawProductIds))
      : [];
    const bundleComponentMap = new Map<string, Array<{ componentProductId: string; quantity: number }>>();
    for (const row of bundleRows) {
      let comps = bundleComponentMap.get(row.bundleProductId);
      if (!comps) { comps = []; bundleComponentMap.set(row.bundleProductId, comps); }
      comps.push({ componentProductId: row.componentProductId, quantity: row.quantity });
    }

    // Resolve component product names if needed
    const componentIds = new Set<string>();
    for (const comps of bundleComponentMap.values()) {
      for (const c of comps) componentIds.add(c.componentProductId);
    }
    const componentNameMap = new Map<string, string>();
    if (componentIds.size > 0) {
      const nameRows = await this.db
        .select({ id: schema.products.id, name: schema.products.name })
        .from(schema.products)
        .where(inArray(schema.products.id, [...componentIds]));
      for (const r of nameRows) componentNameMap.set(r.id, r.name);
    }

    // Build the needs map — expanding bundles into component products
    const needsByProduct = new Map<string, { qty: number; name: string }>();
    for (const item of orderItems) {
      const components = bundleComponentMap.get(item.productId);
      if (components) {
        for (const comp of components) {
          const need = item.quantity * comp.quantity;
          const curr = needsByProduct.get(comp.componentProductId);
          needsByProduct.set(comp.componentProductId, {
            qty: (curr?.qty ?? 0) + need,
            name: componentNameMap.get(comp.componentProductId) ?? 'Unknown product',
          });
        }
      } else {
        const curr = needsByProduct.get(item.productId);
        needsByProduct.set(item.productId, {
          qty: (curr?.qty ?? 0) + item.quantity,
          name: item.productName ?? 'Unknown product',
        });
      }
    }

    // Only offer agents that can actually take this order: same currency
    // (country) as the order, and inside the order's company. The AGENT_ASSIGNED
    // transition enforces the currency rule too; filtering here keeps a ZMW
    // agent from ever showing on an NGN order.
    const orderCurrency = (orderScope?.currencyCode ?? 'NGN').toUpperCase();
    let orderGroupId: string | null = null;
    if (orderScope?.branchId) {
      const [branchRow] = await this.db
        .select({ groupId: schema.branches.groupId })
        .from(schema.branches)
        .where(eq(schema.branches.id, orderScope.branchId))
        .limit(1);
      orderGroupId = branchRow?.groupId ?? null;
    }
    const locationConditions = [
      eq(schema.logisticsLocations.status, 'ACTIVE'),
      sql`UPPER(COALESCE(${schema.logisticsProviders.currencyCode}, 'NGN')) = ${orderCurrency}`,
    ];
    if (orderGroupId) {
      locationConditions.push(
        or(eq(schema.logisticsProviders.groupId, orderGroupId), isNull(schema.logisticsProviders.groupId))!,
      );
    }

    const locations = await this.db
      .select({
        id: schema.logisticsLocations.id,
        name: schema.logisticsLocations.name,
        address: schema.logisticsLocations.address,
        whatsappGroupLink: schema.logisticsLocations.whatsappGroupLink,
        providerName: schema.logisticsProviders.name,
        providerKind: schema.logisticsProviders.kind,
        dispatchLocked: schema.logisticsLocations.dispatchLocked,
      })
      .from(schema.logisticsLocations)
      .leftJoin(
        schema.logisticsProviders,
        eq(schema.logisticsProviders.id, schema.logisticsLocations.providerId),
      )
      .where(and(...locationConditions))
      .orderBy(asc(schema.logisticsLocations.name));

    // CS_CLOSER must NOT see remaining-stock numbers (per CEO directive). Hide both the
    // per-product availability array AND the leaky "have X" details inside the reason text.
    // Everyone else with allocate authority (HoCS, HoLogistics, LogisticsManager, TPL_MANAGER,
    // BranchAdmin, StockManager, Admin, SuperAdmin, ...) sees the full breakdown.
    const hideStockCounts = viewerRole === 'CS_CLOSER';

    type LocationResult = {
      id: string;
      name: string;
      address: string | null;
      whatsappGroupLink: string | null;
      providerName: string | null;
      providerKind: string | null;
      eligible: boolean;
      reason: string | null;
      availabilityByProduct: Array<{
        productId: string;
        productName: string;
        needed: number;
        available: number;
      }> | null;
      stockBandByProduct: Array<{
        productId: string;
        productName: string;
        band: 'ABOVE_THRESHOLD' | 'BELOW_THRESHOLD';
      }> | null;
    };
    const results: LocationResult[] = [];
    const productIds = [...needsByProduct.keys()];

    // Batch availability across ALL active locations in one query to avoid N×round-trips
    // (which regularly times out on remote DBs and makes the UI show an empty list).
    const locationIds = locations.map((l) => l.id);
    const shelfAgg =
      productIds.length === 0 || locationIds.length === 0
        ? []
        : await this.db
            .select({
              locationId: schema.inventoryLevels.locationId,
              productId: schema.inventoryLevels.productId,
              available: sql<number>`COALESCE(
                SUM(${schema.inventoryLevels.stockCount} - ${schema.inventoryLevels.reservedCount}),
                0
              )::int`,
            })
            .from(schema.inventoryLevels)
            .where(
              and(
                inArray(schema.inventoryLevels.locationId, locationIds),
                inArray(schema.inventoryLevels.productId, productIds),
              ),
            )
            .groupBy(schema.inventoryLevels.locationId, schema.inventoryLevels.productId);

    const availableByLocationProduct = new Map<string, number>();
    for (const row of shelfAgg) {
      availableByLocationProduct.set(`${row.locationId}:${row.productId}`, Number(row.available) || 0);
    }

    for (const location of locations) {
      if (location.dispatchLocked) {
        results.push({
          id: location.id,
          name: location.name,
          address: location.address,
          whatsappGroupLink: location.whatsappGroupLink,
          providerName: location.providerName ?? null,
          providerKind: location.providerKind ?? null,
          eligible: false,
          reason: 'Dispatch locked at this location. Resolve stock reconciliations first.',
          availabilityByProduct: null,
          stockBandByProduct: null,
        });
        continue;
      }

      const availabilityByProduct: Array<{
        productId: string;
        productName: string;
        needed: number;
        available: number;
      }> = [];
      let detailedReason: string | null = null;
      let genericReason: string | null = null;

      for (const [productId, need] of needsByProduct) {
        const available = availableByLocationProduct.get(`${location.id}:${productId}`) ?? 0;
        availabilityByProduct.push({
          productId,
          productName: need.name,
          needed: need.qty,
          available,
        });

        if (detailedReason == null) {
          if (available <= 0) {
            detailedReason = `No sellable shelf stock for ${need.name} at this hub. Receive stock first.`;
            genericReason = 'No inventory at this location.';
          } else if (available < need.qty) {
            detailedReason = `Insufficient ${need.name} stock (need ${need.qty}, have ${available}).`;
            genericReason = 'Insufficient stock for one or more products.';
          }
        }
      }

      // CS_CLOSER gets a coarse band per product instead of exact counts — enough
      // signal to spot a hub that's running low, no precise leakage.
      const stockBandByProduct = hideStockCounts
        ? availabilityByProduct.map((p) => ({
            productId: p.productId,
            productName: p.productName,
            band:
              p.available >= OrdersService.CS_STOCK_BAND_THRESHOLD
                ? ('ABOVE_THRESHOLD' as const)
                : ('BELOW_THRESHOLD' as const),
          }))
        : null;

      results.push({
        id: location.id,
        name: location.name,
        address: location.address,
        whatsappGroupLink: location.whatsappGroupLink,
        providerName: location.providerName ?? null,
        providerKind: location.providerKind ?? null,
        eligible: detailedReason == null,
        reason: hideStockCounts ? genericReason : detailedReason,
        availabilityByProduct: hideStockCounts ? null : availabilityByProduct,
        stockBandByProduct,
      });
    }

    // Sort: eligible first, then by total available stock descending (locations
    // with more stock surface first so CS picks the best-stocked hub), then alphabetical.
    return results.sort((a, b) => {
      const eligibleDiff = Number(b.eligible) - Number(a.eligible);
      if (eligibleDiff !== 0) return eligibleDiff;
      // Sum available stock across all products at each location
      const aStock = a.availabilityByProduct?.reduce((sum, p) => sum + p.available, 0) ?? 0;
      const bStock = b.availabilityByProduct?.reduce((sum, p) => sum + p.available, 0) ?? 0;
      if (bStock !== aStock) return bStock - aStock;
      return a.name.localeCompare(b.name);
    });
  }

  /**
   * Get the customer contact for manual calling (VOIP off).
   * Only works when VOIP feature flag is OFF. Does NOT insert MANUAL_CALL — that is recorded
   * when the agent clicks "Copy number" or "Call on my phone" in the UI (via initiateCall).
   * When the order was created via the edge form, customer_phone_hash stores a one-way hash,
   * so the real number cannot be revealed; we return isDialable: false and the UI shows a message.
   */
  async revealPhoneForManualCall(orderId: string, actor: SessionUser): Promise<CallablePhone> {
    const voipSetting = await this.settingsService.get('VOIP_ENABLED');
    const isVoipEnabled = voipSetting?.['enabled'] === true;
    if (isVoipEnabled) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'VOIP is enabled. Phone numbers cannot be revealed. Use the VOIP call button instead.',
      });
    }

    const rows = await this.db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);

    let order = rows[0];
    if (!order) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }

    if (order.status === 'UNPROCESSED' || order.status === 'CS_ASSIGNED') {
      // Pass `engagementMethod: 'phone_revealed'` so the timeline records the EXACT
      // action the Sales rep took (revealed + copied the customer's phone for a manual
      // dial) instead of the generic "started customer engagement" line.
      await this.transition(
        {
          orderId,
          newStatus: 'CS_ENGAGED',
          metadata: { engagementMethod: 'phone_revealed' },
        },
        actor,
      );

      const refreshedRows = await this.db
        .select()
        .from(schema.orders)
        .where(eq(schema.orders.id, orderId))
        .limit(1);
      const refreshed = refreshedRows[0];
      if (!refreshed) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found after engagement transition' });
      }
      order = refreshed;
    }

    // Phone is always available regardless of status — no re-masking after first call.
    // VOIP gate + role/assignment gate above are sufficient.

    const elevatedPerms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const isElevated =
      actor.role === 'SUPER_ADMIN' ||
      elevatedPerms.includes(canonicalPermissionCode('cs.scope.global')) ||
      elevatedPerms.includes(canonicalPermissionCode('orders.update.any_branch'));
    if (!isElevated && order.assignedCsId !== actor.id) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You are not assigned to this order',
      });
    }

    // Prefer stored raw phone (set by Edge on create) so CS can copy/dial when VOIP is off
    const rawPhone = order.customerPhone?.trim();
    if (rawPhone) {
      return toCallablePhone(rawPhone, order.currencyCode);
    }

    const value = order.customerPhoneHash;
    // Edge form may send only SHA-256 hash (64 hex chars); we cannot reveal the real number
    const isDialable = !/^[a-f0-9]{64}$/i.test(value ?? '');
    return { phone: value ?? '', isDialable };
  }

  /**
   * Read-only phone lookup for the order detail loader. Returns the callable phone
   * when VOIP is off and the viewer is authorised; `null` otherwise. No side effects
   * — the CS_ENGAGED transition + MANUAL_CALL log happen via `initiateCall` on click.
   */
  /**
   * Of `branchIds`, the ones whose company has strict phone mode OFF. A branch
   * with no company, or a company that never saved the setting, stays strict.
   */
  private async branchesWithStrictPhoneModeOff(branchIds: string[]): Promise<Set<string>> {
    const open = new Set<string>();
    const unique = [...new Set(branchIds)];
    if (unique.length === 0) return open;
    const rows = await this.db
      .select({ id: schema.branches.id, groupId: schema.branches.groupId })
      .from(schema.branches)
      .where(inArray(schema.branches.id, unique));
    const groupIds = [...new Set(rows.map((r) => r.groupId).filter((g): g is string => !!g))];
    const strictByGroup = new Map<string, boolean>();
    await Promise.all(
      groupIds.map(async (groupId) => {
        const setting = await this.settingsService.get(STRICT_PHONE_MODE_KEY, groupId);
        strictByGroup.set(groupId, isStrictPhoneModeOn(setting));
      }),
    );
    for (const r of rows) {
      if (r.groupId && strictByGroup.get(r.groupId) === false) open.add(r.id);
    }
    return open;
  }

  /**
   * List rows for a phone column: `customerPhoneDisplay` becomes the full number
   * where the viewer may see it, and the raw `customerPhone` is always stripped.
   * Same rule as `getCallablePhoneForViewer`: VOIP on hides it for everyone;
   * strict phone mode (per order's company) hides it from marketing roles.
   * Rows must come from a list already scoped to what the viewer may read.
   */
  async applyViewerPhoneDisplay<
    T extends {
      customerPhone?: string | null;
      customerPhoneDisplay: string;
      branchId: string | null;
      servicingBranchId?: string | null;
      currencyCode: string | null;
    },
  >(rows: T[], actor: SessionUser): Promise<Array<Omit<T, 'customerPhone'>>> {
    const stripped = rows.map(({ customerPhone: _raw, ...rest }) => rest);
    const voipSetting = await this.settingsService.get('VOIP_ENABLED');
    if (voipSetting?.['enabled'] === true) return stripped;

    let openBranches: Set<string> | null = null;
    if (isStrictPhoneModeRole(actor.role)) {
      openBranches = await this.branchesWithStrictPhoneModeOff(
        rows.map((r) => r.branchId ?? r.servicingBranchId).filter((b): b is string => !!b),
      );
    }
    return rows.map((row, i) => {
      const rest = stripped[i]!;
      const raw = row.customerPhone?.trim();
      if (!raw) return rest;
      const companyBranchId = row.branchId ?? row.servicingBranchId;
      if (openBranches && !(companyBranchId && openBranches.has(companyBranchId))) return rest;
      return { ...rest, customerPhoneDisplay: formatCustomerPhoneForDisplay(raw, row.currencyCode) };
    });
  }

  async getCallablePhoneForViewer(
    orderId: string,
    actor: SessionUser,
  ): Promise<CallablePhone | null> {
    const voipSetting = await this.settingsService.get('VOIP_ENABLED');
    if (voipSetting?.['enabled'] === true) return null;

    // The id may belong to a regular order, a cart order (cart_orders), or a
    // follow-up order (follow_up_orders) — all three flow through the same CS
    // detail page. Detail APIs seal the raw phone (Lead Fortress), so this
    // authorized channel is the only place the assigned CS can reveal/dial it.
    //
    // We also pull the branch columns so the phone is only revealed for orders
    // this actor can actually SEE. Without the scope check below, any non-marketing
    // authed user could harvest every customer's phone by iterating order ids
    // across branches/companies (Pillar-2 IDOR). "As long as they see the order"
    // = the order's servicing branch is in the actor's scoped branch set.
    const [regular] = await this.db
      .select({
        customerPhone: schema.orders.customerPhone,
        customerPhoneHash: schema.orders.customerPhoneHash,
        branchId: schema.orders.branchId,
        servicingBranchId: schema.orders.servicingBranchId,
        mediaBuyerId: schema.orders.mediaBuyerId,
        currencyCode: schema.orders.currencyCode,
      })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    let phoneRow:
      | {
          customerPhone: string | null;
          customerPhoneHash: string | null;
          branchId: string | null;
          servicingBranchId: string | null;
          mediaBuyerId: string | null;
          currencyCode: string | null;
        }
      | undefined = regular;

    if (!phoneRow) {
      const [cart] = await this.db
        .select({
          customerPhone: schema.cartOrders.customerPhone,
          customerPhoneHash: schema.cartOrders.customerPhoneHash,
          branchId: schema.cartOrders.branchId,
          servicingBranchId: schema.cartOrders.servicingBranchId,
          mediaBuyerId: schema.cartOrders.mediaBuyerId,
          currencyCode: schema.cartOrders.currencyCode,
        })
        .from(schema.cartOrders)
        .where(eq(schema.cartOrders.id, orderId))
        .limit(1);
      phoneRow = cart;
    }

    if (!phoneRow) {
      const [followUp] = await this.db
        .select({
          customerPhone: schema.followUpOrders.customerPhone,
          customerPhoneHash: schema.followUpOrders.customerPhoneHash,
          branchId: schema.followUpOrders.branchId,
          servicingBranchId: schema.followUpOrders.servicingBranchId,
          mediaBuyerId: schema.followUpOrders.mediaBuyerId,
          currencyCode: schema.followUpOrders.currencyCode,
        })
        .from(schema.followUpOrders)
        .where(eq(schema.followUpOrders.id, orderId))
        .limit(1);
      phoneRow = followUp;
    }

    if (!phoneRow) return null;

    // Strict phone mode (per company, default ON): marketing roles never see the
    // full number. Read from the ORDER's company, not the viewer's selection, so
    // one company turning it off never exposes another company's customers.
    if (isStrictPhoneModeRole(actor.role)) {
      const companyBranchId = phoneRow.branchId ?? phoneRow.servicingBranchId;
      if (!companyBranchId) return null;
      const openBranches = await this.branchesWithStrictPhoneModeOff([companyBranchId]);
      if (!openBranches.has(companyBranchId)) return null;
    }

    // Visibility gate — reveal only for orders this actor may READ, using the
    // exact rule `orders.getById` applies (`assertActorMayViewOrderForRead`).
    // This is the same Pillar-2 IDOR protection as before: an actor who cannot
    // read the order cannot harvest its phone by iterating ids.
    //
    // It deliberately does NOT filter on `effectiveBranchIds`. That set is a
    // LIST-scoping device, not an authorization one: when a company is selected
    // but `selectedBranchIds` is empty (stale session, or the race before the
    // /auth/me backfill lands) the context resolves it to a sentinel UUID that
    // matches no branch (see trpc/context.ts). Feeding that into an authz check
    // denied the phone for a fully-authorized CS who was already looking at the
    // order, and denied every branchless legacy order outright — while getById
    // happily returned the order itself. The two gates must not disagree.
    try {
      this.assertActorMayViewOrderForRead(actor, { mediaBuyerId: phoneRow.mediaBuyerId });
    } catch {
      return null;
    }

    // Phone is always visible once loaded — no status restriction.
    // VOIP gate + strict phone mode gate above are sufficient.
    const rawPhone = phoneRow.customerPhone?.trim();
    if (rawPhone) return toCallablePhone(rawPhone, phoneRow.currencyCode);

    const value = phoneRow.customerPhoneHash;
    const isDialable = !/^[a-f0-9]{64}$/i.test(value ?? '');
    return { phone: value ?? '', isDialable };
  }

  /**
   * Plain-text order summary for WhatsApp / logistics. Same read gate as `getById`.
   * Phone line uses the stored `customer_phone` when present; otherwise scans delivery
   * notes, address, and custom field strings for a Nigerian mobile so paste is the
   * full number (not a mask). Nigerian GSM is normalized to compact `+234…` for
   * tap-to-call in WhatsApp/dialers. If nothing is found, paste explains VOIP fallback.
   */
  async getClipboardSummaryText(orderId: string, actor: SessionUser): Promise<string> {
    let detail: Awaited<ReturnType<typeof this.getById>>;
    try {
      detail = await this.getById(orderId);
      this.assertActorMayViewOrderForRead(actor, detail);
    } catch {
      // Fallback: try follow_up_orders, then cart_orders
      try {
        return await this.getFollowUpClipboardSummaryText(orderId);
      } catch {
        return await this.getCartOrderClipboardSummaryText(orderId, actor);
      }
    }

    const [phoneRow] = await this.db
      .select({
        customerPhone: schema.orders.customerPhone,
        customerPhoneHash: schema.orders.customerPhoneHash,
      })
      .from(schema.orders)
      .where(and(eq(schema.orders.id, orderId), isNull(schema.orders.deletedAt)))
      .limit(1);

    const resolved = resolveOrderClipboardPhone({
      customerPhone: phoneRow?.customerPhone,
      deliveryNotes: detail.deliveryNotes,
      customerAddress: detail.customerAddress,
      customFields: detail.customFields as Record<string, unknown> | null | undefined,
    });

    const phoneForPaste =
      resolved != null
        ? formatPhoneForClipboardPaste(resolved.trim(), detail.currencyCode)
        : 'Not available — full phone was not found on this order. Use VOIP from the order screen to contact the customer.';

    return buildOrderClipboardSummaryText({
      id: detail.id,
      orderNumber: detail.orderNumber,
      status: detail.status,
      customerName: detail.customerName,
      customerPhoneForPaste: phoneForPaste,
      deliveryAddress: detail.deliveryAddress ?? null,
      customerAddress: detail.customerAddress ?? null,
      deliveryState: detail.deliveryState ?? null,
      orderItems: detail.orderItems,
      totalAmount: detail.totalAmount ?? null,
      currencyCode: detail.currencyCode ?? 'NGN',
      createdAt: detail.createdAt ? String(detail.createdAt) : null,
      preferredDeliveryDate: detail.preferredDeliveryDate ?? null,
      logisticsLocationName: detail.logisticsLocationName ?? null,
      logisticsProviderName: detail.logisticsProviderName ?? null,
      paymentStatus: detail.paymentStatus ?? null,
      deliveryNotes: detail.deliveryNotes ?? null,
      assignedCsName: detail.assignedCsName ?? null,
      campaignCustomFieldDefs: detail.campaignCustomFieldDefs,
      customFields: detail.customFields as Record<string, unknown> | null | undefined,
    });
  }

  /** Clipboard summary for a follow-up order (lives in follow_up_orders, not orders). */
  private async getFollowUpClipboardSummaryText(orderId: string): Promise<string> {
    const [fu] = await this.db.select().from(schema.followUpOrders).where(eq(schema.followUpOrders.id, orderId)).limit(1);
    if (!fu) throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });

    const [items, closerName] = await Promise.all([
      this.db
        .select({ productId: schema.followUpOrderItems.productId, quantity: schema.followUpOrderItems.quantity, unitPrice: schema.followUpOrderItems.unitPrice, offerLabel: schema.followUpOrderItems.offerLabel, productName: schema.products.name })
        .from(schema.followUpOrderItems)
        .innerJoin(schema.products, eq(schema.products.id, schema.followUpOrderItems.productId))
        .where(eq(schema.followUpOrderItems.followUpOrderId, orderId)),
      fu.assignedCsId
        ? this.db.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, fu.assignedCsId)).limit(1).then((r) => r[0]?.name ?? null)
        : Promise.resolve(null),
    ]);

    const resolved = resolveOrderClipboardPhone({
      customerPhone: fu.customerPhone,
      deliveryNotes: fu.deliveryNotes,
      customerAddress: fu.customerAddress,
      customFields: fu.customFields as Record<string, unknown> | null | undefined,
    });
    const phoneForPaste = resolved != null
      ? formatPhoneForClipboardPaste(resolved.trim(), fu.currencyCode)
      : 'Not available';

    return buildOrderClipboardSummaryText({
      id: fu.id,
      orderNumber: fu.orderNumber,
      status: fu.status,
      customerName: fu.customerName,
      customerPhoneForPaste: phoneForPaste,
      deliveryAddress: fu.deliveryAddress ?? null,
      customerAddress: fu.customerAddress ?? null,
      deliveryState: fu.deliveryState ?? null,
      orderItems: items.map((it) => ({ id: it.productId, productId: it.productId, quantity: it.quantity, unitPrice: it.unitPrice, productName: it.productName, offerLabel: it.offerLabel })),
      totalAmount: fu.totalAmount ?? null,
      currencyCode: fu.currencyCode ?? 'NGN',
      createdAt: fu.createdAt ? String(fu.createdAt) : null,
      preferredDeliveryDate: fu.preferredDeliveryDate ?? null,
      logisticsLocationName: null,
      logisticsProviderName: null,
      paymentStatus: fu.paymentStatus ?? null,
      deliveryNotes: fu.deliveryNotes ?? null,
      assignedCsName: closerName,
      campaignCustomFieldDefs: [],
      customFields: fu.customFields as Record<string, unknown> | null | undefined,
    });
  }

  /** Clipboard summary for a cart order (lives in cart_orders, not orders). */
  private async getCartOrderClipboardSummaryText(orderId: string, _actor: SessionUser): Promise<string> {
    const [co] = await this.db.select().from(schema.cartOrders).where(and(eq(schema.cartOrders.id, orderId), isNull(schema.cartOrders.deletedAt))).limit(1);
    if (!co) throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });

    const [items, closerName] = await Promise.all([
      this.db
        .select({ productId: schema.cartOrderItems.productId, quantity: schema.cartOrderItems.quantity, unitPrice: schema.cartOrderItems.unitPrice, offerLabel: schema.cartOrderItems.offerLabel, productName: schema.products.name })
        .from(schema.cartOrderItems)
        .innerJoin(schema.products, eq(schema.products.id, schema.cartOrderItems.productId))
        .where(eq(schema.cartOrderItems.cartOrderId, orderId)),
      co.assignedCsId
        ? this.db.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, co.assignedCsId)).limit(1).then((r) => r[0]?.name ?? null)
        : Promise.resolve(null),
    ]);

    const resolved = resolveOrderClipboardPhone({
      customerPhone: co.customerPhone,
      deliveryNotes: co.deliveryNotes,
      customerAddress: co.customerAddress,
      customFields: co.customFields as Record<string, unknown> | null | undefined,
    });
    const phoneForPaste = resolved != null
      ? formatPhoneForClipboardPaste(resolved.trim(), co.currencyCode)
      : 'Not available';

    return buildOrderClipboardSummaryText({
      id: co.id,
      orderNumber: co.orderNumber,
      status: co.status,
      customerName: co.customerName,
      customerPhoneForPaste: phoneForPaste,
      deliveryAddress: co.deliveryAddress ?? null,
      customerAddress: co.customerAddress ?? null,
      deliveryState: co.deliveryState ?? null,
      orderItems: items.map((it) => ({ id: it.productId, productId: it.productId, quantity: it.quantity, unitPrice: it.unitPrice, productName: it.productName, offerLabel: it.offerLabel })),
      totalAmount: co.totalAmount ?? null,
      currencyCode: co.currencyCode ?? 'NGN',
      createdAt: co.createdAt ? String(co.createdAt) : null,
      preferredDeliveryDate: co.preferredDeliveryDate ?? null,
      logisticsLocationName: null,
      logisticsProviderName: null,
      paymentStatus: co.paymentStatus ?? null,
      deliveryNotes: co.deliveryNotes ?? null,
      assignedCsName: closerName,
      campaignCustomFieldDefs: [],
      customFields: co.customFields as Record<string, unknown> | null | undefined,
    });
  }

  /**
   * List orders with filtering, search, and pagination.
   */
  async list(
    input: ListOrdersInput,
    branchId?: string | null,
    listOpts?: {
      assignedCloserViewerId?: string;
      searchIncludeCustomerPhone?: boolean;
      /** Branch scoping — see `orderBranchScopeCondition`. `'marketing'` filters
       *  by `orders.branch_id` (campaign branch); `'servicing'` (default) by
       *  `orders.servicing_branch_id` (CS branch). Marketing viewers pass
       *  `'marketing'`. */
      branchScope?: 'servicing' | 'marketing';
      effectiveBranchIds?: string[] | null;
      /**
       * Multi-country data-scope — the currency codes this viewer may see
       * (`ctx.effectiveCurrencyCodes`). `null`/undefined = no country filter
       * (MB / admin / view_all). STACKS with branch scope. See
       * `countryScopeCondition`.
       */
      effectiveCurrencyCodes?: string[] | null;
      /** When true, exclude graduated follow-up orders (is_follow_up=true). */
      excludeGraduated?: boolean;
      /** When true, also exclude cart-graduated orders (order_source='online').
       *  CS surfaces pass true (cart orders have their own strip). */
      excludeCartGraduated?: boolean;
      /** Team filter: only orders assigned to these CS user IDs. Resolved from teamId at the router. */
      teamMemberIds?: string[];
      /** When true, include raw customerPhone in results (for exports). Caller must gate on export permission. */
      includeRawPhone?: boolean;
      /** When true, compute `typedInCustomers` ("Typed in" tag). Admin / Support only
       *  (owner 2026-12-14: internal tracking, never shown to MBs or HoM). */
      includeTypedIn?: boolean;
    },
  ) {
    // Skip the exclusion gate when explicitly querying DELETED orders —
    // otherwise the isNull(deletedAt) + status != CANCELLED filter would exclude them.
    // CEO directive 2026-05-23: CANCELLED is legacy-deleted, excluded from default views.
    const wantsDeleted =
      input.status === 'DELETED' || (input.statuses?.includes('DELETED') ?? false);
    const conditions: Parameters<typeof and>[0][] = wantsDeleted
      ? []
      : [isNull(schema.orders.deletedAt), sql`${schema.orders.status} != 'CANCELLED'`];

    // Follow-up / cart-graduated isolation.
    if (listOpts?.excludeGraduated) {
      // Exclude graduated follow-up orders (is_follow_up=true) and delivered
      // follow-up copies (order_source='delivered_follow_up', is_follow_up=false).
      conditions.push(eq(schema.orders.isFollowUp, false));
      conditions.push(sql`(${schema.orders.orderSource} IS DISTINCT FROM 'delivered_follow_up' AND ${schema.orders.orderSource} IS DISTINCT FROM 'graduated_follow_up')`);
      if (listOpts.excludeCartGraduated) {
        // Also exclude cart-graduated copies, with the SAME rule as the status
        // counts (getStatusCounts), so the strip and the table agree.
        // CS funnel passes this — cart orders have their own strip.
        conditions.push(sql`NOT ${isCartGraduatedCopy()}`);
      }
    } else if (input.isFollowUp) {
      // Show ONLY follow-ups (follow-up batch detail page).
      conditions.push(eq(schema.orders.isFollowUp, true));
    } else if (input.excludeFollowUp !== false) {
      // Default: exclude follow-ups but let delivered/remitted ones "graduate"
      // into normal views for marketing metrics (CEO 2026-06-09).
      conditions.push(
        sql`(${schema.orders.isFollowUp} = false OR (${schema.orders.isFollowUp} = true AND ${schema.orders.status} IN ('DELIVERED', 'REMITTED')))`,
      );
    }

    // Frozen filter — 'frozen' = only frozen orders, 'active' = only non-frozen
    if (input.frozenFilter === 'frozen') {
      conditions.push(eq(schema.orders.frozenForFollowUp, true));
    } else if (input.frozenFilter === 'active') {
      conditions.push(eq(schema.orders.frozenForFollowUp, false));
    }

    if (input.status) {
      // CEO directive 2026-05-23: CANCELLED is legacy — merge into DELETED tab.
      // When user requests DELETED, show both DELETED and legacy CANCELLED.
      if (input.status === 'DELETED') {
        conditions.push(inArray(schema.orders.status, ['DELETED', 'CANCELLED']));
      } else {
        conditions.push(eq(schema.orders.status, input.status));
      }
    }
    if (input.statuses?.length) {
      // Expand DELETED → [DELETED, CANCELLED] in multi-status queries too.
      const expanded = input.statuses.includes('DELETED')
        ? [...new Set([...input.statuses, 'CANCELLED' as typeof input.statuses[number]])]
        : input.statuses;
      conditions.push(inArray(schema.orders.status, expanded));
    }
    // Multi-currency filter — a specific currency, or omitted = all currencies.
    if (input.currencyCode) {
      conditions.push(eq(schema.orders.currencyCode, input.currencyCode));
    }
    // Mirrors `appendOrdersAggregateScopeConditions` / `narrowOrdersAggregateFiltersForViewer`:
    // supervisor OR-scope replaces single-ID filters — AND-ing `assignedCsId` would hide
    // supervised MB funnel rows (`assigned_cs_id` IS NULL) from list/count parity.
    if (input.supervisorScope) {
      const { csUserIds, mediaBuyerIds } = input.supervisorScope;
      // When a specific mediaBuyerId filter is also present (e.g. supervisor viewing
      // a team member's orders from Team Analysis), narrow to that single MB within
      // the team boundary instead of showing all team orders.
      if (input.mediaBuyerId && mediaBuyerIds.includes(input.mediaBuyerId)) {
        conditions.push(eq(schema.orders.mediaBuyerId, input.mediaBuyerId));
      } else {
        // Supervisor "my team only" scope (Phase B) — OR across the two dimensions:
        // assigned to a Sales team agent OR created by a supervised MB. Both lists also
        // include the actor's own id so a supervisor sees their own work.
        const orParts = [];
        if (csUserIds.length > 0) orParts.push(inArray(schema.orders.assignedCsId, csUserIds));
        if (mediaBuyerIds.length > 0) orParts.push(inArray(schema.orders.mediaBuyerId, mediaBuyerIds));
        if (orParts.length === 0) {
          conditions.push(sql`FALSE`);
        } else {
          const combined = or(...orParts);
          if (combined) conditions.push(combined);
        }
      }
    } else {
      if (input.assignedCsId) {
        conditions.push(eq(schema.orders.assignedCsId, input.assignedCsId));
      }
      if (input.mediaBuyerId) {
        if (input.mediaBuyerId === '__system__') {
          conditions.push(isNull(schema.orders.mediaBuyerId));
        } else {
          conditions.push(eq(schema.orders.mediaBuyerId, input.mediaBuyerId));
        }
      }
    }
    // Team filter: only orders assigned to members of a specific team.
    if (listOpts?.teamMemberIds && listOpts.teamMemberIds.length > 0) {
      conditions.push(inArray(schema.orders.assignedCsId, listOpts.teamMemberIds));
    }
    // Form / form type / product / offer: one builder shared with the
    // Marketing Orders stat strip so the strip always matches this table.
    conditions.push(...this.orderFormFilterConditions(input));
    if (input.riderId) {
      conditions.push(eq(schema.orders.riderId, input.riderId));
    }
    if (input.logisticsLocationId) {
      conditions.push(eq(schema.orders.logisticsLocationId, input.logisticsLocationId));
    }
    if (input.servicingBranchId) {
      conditions.push(eq(schema.orders.servicingBranchId, input.servicingBranchId));
    }
    if (input.fromCart) {
      // Recovered-from-cart filter — orders.cart_id back-link populated when
      // the order was created from an abandoned/converted cart. Index lives on
      // the partial index `orders_cart_id_idx` (migration 0142).
      conditions.push(sql`${schema.orders.cartId} IS NOT NULL`);
    }
    if (input.testOrders) {
      // Same whole-word "test" match as TestOrderPurgeService.
      conditions.push(sql`btrim(${schema.orders.customerName}) ~* '^test([^[:alpha:]]|$)'`);
    }
    if (input.orderSource) {
      if (input.orderSource === 'edge-form') {
        // edge-form includes legacy orders with NULL orderSource (pre-migration)
        // plus cart-graduated orders ('online') so recovered carts appear on Marketing Orders.
        conditions.push(sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} = 'edge-form' OR ${schema.orders.orderSource} = 'online')`);
      } else if (input.orderSource === 'edge-form-and-import') {
        // Funnel Orders page: edge-form + imported orders (imports with MB/CS belong in the main funnel).
        conditions.push(sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} = 'edge-form' OR ${schema.orders.orderSource} = 'online' OR ${schema.orders.orderSource} = 'import')`);
      } else if (input.orderSource === 'offline_and_import') {
        // Offline Orders page: both manually created offline orders AND spreadsheet imports.
        conditions.push(inArray(schema.orders.orderSource, ['offline', 'import']));
      } else if (input.orderSource === 'delivered_follow_up') {
        // Delivered Follow-Up page: manually created DFU copies only.
        // Pipeline graduations (graduated_follow_up) belong under Follow-Up Orders.
        conditions.push(eq(schema.orders.orderSource, 'delivered_follow_up'));
      } else {
        conditions.push(eq(schema.orders.orderSource, input.orderSource));
      }
    }
    if (input.offlineOrderCategory) {
      conditions.push(eq(schema.orders.offlineOrderCategory, input.offlineOrderCategory));
    }
    if (input.search) {
      const trimmed = input.search.trim();
      if (trimmedSearchLooksLikeUuid(trimmed)) {
        // Fast-path: exact ID match can use the PK index (ILIKE would force a scan).
        conditions.push(eq(schema.orders.id, trimmed));
      } else if (trimmed.length > 0) {
        // Check if search looks like an order number: "YNS-00123", "YNS00123", or bare "00123"
        const parsedOrderNum = parseOrderNumberSearch(trimmed);

        if (!Number.isNaN(parsedOrderNum) && parsedOrderNum > 0) {
          // Could be an order number OR a name/phone — OR them so both paths work.
          const numCondition = eq(schema.orders.orderNumber, parsedOrderNum);
          const nameMatch = ilike(schema.orders.customerName, `%${trimmed}%`);
          const combined = or(numCondition, nameMatch);
          if (combined) conditions.push(combined);
        } else {
          const nameMatch = ilike(schema.orders.customerName, `%${trimmed}%`);
          const digitRun = trimmed.replace(/\D/g, '');
          const canMatchStoredPhone =
            listOpts?.searchIncludeCustomerPhone === true &&
            digitRun.length >= 7 &&
            digitRun.length <= 24;
          if (canMatchStoredPhone) {
            const runs = expandCustomerPhoneSearchDigitRuns(digitRun);
            const phoneParts = runs.map((r) => ilike(schema.orders.customerPhone, `%${r}%`));
            const phoneOr = phoneParts.length > 1 ? or(...phoneParts) : phoneParts[0];
            const combined = phoneOr ? or(nameMatch, phoneOr) : nameMatch;
            if (combined) conditions.push(combined);
          } else {
            conditions.push(nameMatch);
          }
        }
      }
    }
    // Carry-over view: the orders behind the "Carry-over Delivered" tile —
    // DELIVERED/REMITTED in the range's final month (by delivered_at) but
    // GENERATED before that month began (created_at < carryOverStart). This
    // REPLACES the normal created_at range filter so the set the list returns
    // matches exactly what the tile counts (getCarryOverDeliveredCount). Needs a
    // date bound to anchor the final month; without one it is a no-op.
    const carryOverAnchor = input.carryOver ? input.endDate ?? input.startDate : undefined;
    if (carryOverAnchor) {
      const carryOverStart = nigeriaCarryOverMonthStart(nigeriaDayEnd(carryOverAnchor));
      // Match getCarryOverDeliveredCount / the tile exactly: only DELIVERED or
      // REMITTED orders count as "delivered this period". Without this, an order
      // with a delivered_at that later moved to RETURNED would leak in and the
      // list would over-count the tile.
      conditions.push(inArray(schema.orders.status, ['DELIVERED', 'REMITTED']));
      // The marketing carry-over count excludes cart-graduated ('online') and
      // follow-up copies; mirror that here so the list total equals the tile.
      conditions.push(eq(schema.orders.isFollowUp, false));
      conditions.push(
        sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} NOT IN ('online', 'delivered_follow_up', 'graduated_follow_up'))`,
      );
      conditions.push(gte(schema.orders.deliveredAt, carryOverStart));
      conditions.push(lt(schema.orders.createdAt, carryOverStart));
      conditions.push(lte(schema.orders.deliveredAt, nigeriaDayEnd(carryOverAnchor)));
    } else {
      // dateField 'assigned': the range is when the CURRENT closer got the order
      // (cs_assigned_at), whenever it was created. Unassigned orders drop out.
      const rangeColumn = orderRangeDateColumn(input.dateField);
      if (input.startDate) {
        conditions.push(gte(rangeColumn, nigeriaDayStart(input.startDate)));
      }
      if (input.endDate) {
        conditions.push(lte(rangeColumn, nigeriaDayEnd(input.endDate)));
      }
    }
    {
      const scope = listOpts?.branchScope ?? 'servicing';
      const eIds = listOpts?.effectiveBranchIds;
      if (
        branchId &&
        listOpts?.assignedCloserViewerId &&
        input.assignedCsId &&
        input.assignedCsId === listOpts.assignedCloserViewerId
      ) {
        // CS-closer "my servicing branch OR assigned to me" path — a closer
        // sees the pool of orders their branch services, plus any order
        // assigned to them even if attributed/serviced elsewhere, bounded to
        // the active company (see `closerBranchOrAssignedCondition`). That
        // bound is exactly what the closer's aggregate counts apply (see
        // `aggregateBranchIdForCloserSelfQuery`), so strip == list.
        conditions.push(
          closerBranchOrAssignedCondition(
            eq(schema.orders.servicingBranchId, branchId),
            schema.orders.servicingBranchId,
            schema.orders.assignedCsId,
            input.assignedCsId,
            eIds,
          ),
        );
      } else {
        const cond = this.orderBranchScopeCondition(branchId, scope, eIds);
        if (cond) conditions.push(cond);
      }
    }

    // Multi-country data-scope — stacks on top of branch scope. A country-scoped
    // viewer only sees orders in their assigned currencies. No-op for MB / admin
    // / view_all (effectiveCurrencyCodes == null).
    {
      const cCond = countryScopeCondition(
        schema.orders.currencyCode,
        listOpts?.effectiveCurrencyCodes,
      );
      if (cCond) conditions.push(cCond);
    }

    if (input.scheduleKind === 'callback_due') {
      conditions.push(sql`${schema.orders.callbackScheduledAt} IS NOT NULL`);
      conditions.push(sql`${schema.orders.callbackScheduledAt} <= NOW()`);
      conditions.push(inArray(schema.orders.status, [...CALLBACK_PRECONFIRM_STATUSES]));
    } else if (input.scheduleKind === 'callback_on_day' && input.scheduleDate) {
      conditions.push(sql`${schema.orders.callbackScheduledAt} IS NOT NULL`);
      conditions.push(sql`${schema.orders.callbackAttempts} > 0`);
      conditions.push(inArray(schema.orders.status, [...CALLBACK_PRECONFIRM_STATUSES]));
      // Lagos wall date — org ops default (same as scheduleCalendarHeat).
      conditions.push(
        sql`(${schema.orders.callbackScheduledAt} AT TIME ZONE 'Africa/Lagos')::date = ${input.scheduleDate}::date`,
      );
    } else if (input.scheduleKind === 'delivery_on_day' && input.scheduleDate) {
      conditions.push(PREFERRED_DELIVERY_ISO_SQL);
      conditions.push(eq(schema.orders.preferredDeliveryDate, input.scheduleDate));
    } else if (input.scheduleKind === 'delivery_overdue') {
      conditions.push(PREFERRED_DELIVERY_ISO_SQL);
      conditions.push(
        sql`(${schema.orders.preferredDeliveryDate})::date < (timezone('Africa/Lagos', now()))::date`,
      );
      conditions.push(notInArray(schema.orders.status, [...DELIVERY_OVERDUE_EXCLUDED_STATUSES]));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const orderByColumn = {
      // "Newest first" on the assigned-date view = newest assignment first.
      createdAt: input.dateField === 'assigned' ? schema.orders.csAssignedAt : schema.orders.createdAt,
      updatedAt: schema.orders.updatedAt,
      status: schema.orders.status,
      totalAmount: schema.orders.totalAmount,
      preferredDeliveryDate: schema.orders.preferredDeliveryDate,
    }[input.sortBy];

    const orderDirection = input.sortOrder === 'asc' ? asc : desc;

    // For preferredDeliveryDate, push NULLs to the end so orders with a date come first
    const orderByClauses =
      input.sortBy === 'preferredDeliveryDate'
        ? [
            sql`${schema.orders.preferredDeliveryDate} IS NULL ASC`,
            orderDirection(orderByColumn),
          ]
        : [orderDirection(orderByColumn)];

    const offset = (input.page - 1) * input.limit;

    // List pages only need a narrow subset of the order row (avoid pulling heavy JSON/text
    // columns like `items` / `custom_fields` that are used only on detail screens).
    const ordersListSelect = {
      id: schema.orders.id,
      orderNumber: schema.orders.orderNumber,
      status: schema.orders.status,
      customerName: schema.orders.customerName,
      customerPhoneHash: schema.orders.customerPhoneHash,
      customerPhone: schema.orders.customerPhone,
      totalAmount: schema.orders.totalAmount,
      // Frozen currency the amount is denominated in (multi-currency). List rows
      // render via <MoneyAmount currencyCode=…> so non-NGN orders show GH₵ etc.
      currencyCode: schema.orders.currencyCode,
      createdAt: schema.orders.createdAt,
      updatedAt: schema.orders.updatedAt,
      preferredDeliveryDate: schema.orders.preferredDeliveryDate,
      callbackScheduledAt: schema.orders.callbackScheduledAt,
      assignedCsId: schema.orders.assignedCsId,
      csAssignedAt: schema.orders.csAssignedAt,
      mediaBuyerId: schema.orders.mediaBuyerId,
      campaignId: schema.orders.campaignId,
      branchId: schema.orders.branchId,
      logisticsProviderId: schema.orders.logisticsProviderId,
      logisticsLocationId: schema.orders.logisticsLocationId,
      // Allocation time: drives the "Overdue at logistics" tag (30+ days).
      allocatedAt: schema.orders.allocatedAt,
      reservationReleasedAt: schema.orders.reservationReleasedAt,
      riderId: schema.orders.riderId,
      // Back-link to the abandoned cart this order was recovered from (migration 0142).
      // Surfaced so list rows can offer a "View cart" quick-detail action.
      cartId: schema.orders.cartId,
      // Duplicate flag — shown as a badge on the orders list table.
      isDuplicate: schema.orders.isDuplicate,
      // MB of the original order (duplicate_of_id): the Duplicate pill reads
      // "Cross-funnel" when it differs from this order's MB. PK lookup per row.
      // Table-qualified by hand: drizzle drops the table name in a single-table
      // select, so ${schema.orders.duplicateOfId} would bind to d's own column.
      duplicateOfMediaBuyerId: sql<string | null>`(SELECT d.media_buyer_id FROM all_orders d WHERE d.id = "orders"."duplicate_of_id")`,
      // "Check price" flag (offer_check) — shown as a badge; blocks Confirm.
      offerCheck: schema.orders.offerCheck,
      // EXTERNAL_FORM → external-form tag on Marketing Orders.
      captureSource: schema.orders.captureSource,
      // "Typed in" tag (owner 2026-12-11): how many different customers ordered
      // from this order's browser within 30 days either side. A customer orders
      // from their own phone; one browser ordering for many people is someone
      // typing orders in. External-form orders count too when the form runs
      // our tracking script (session_id = 'ext:<device>', 0380). Uses
      // orders_session_id_idx. Table-qualified by hand:
      // drizzle drops the table name in a single-table select.
      // Admin / Support only (owner 2026-12-14): everyone else gets NULL, so the
      // tag never renders and the number never leaves the API.
      typedInCustomers: listOpts?.includeTypedIn
        ? sql<number | null>`CASE WHEN "orders"."session_id" IS NULL OR ("orders"."capture_source" IS NOT NULL AND "orders"."capture_source" <> 'EXTERNAL_FORM') THEN NULL ELSE (
        SELECT count(DISTINCT s.customer_phone_hash)::int FROM all_orders s
        WHERE s.session_id = "orders"."session_id"
          AND s.created_at BETWEEN "orders"."created_at" - interval '30 days' AND "orders"."created_at" + interval '30 days'
      ) END`
        : sql<number | null>`NULL::int`,
      // "Already a cart order" (cart_order_check) — shown as a badge; blocks Confirm.
      cartOrderCheck: schema.orders.cartOrderCheck,
      // Follow-up flag — shown as a badge when order was reopened via Follow Up page.
      isFollowUp: schema.orders.isFollowUp,
      // Frozen flag — order pulled into follow-up pipeline, no further mutations.
      frozenForFollowUp: schema.orders.frozenForFollowUp,
      // Delivery address — used in exports.
      deliveryAddress: schema.orders.deliveryAddress,
      // Offline order category — shown on the Offline Orders list table.
      offlineOrderCategory: schema.orders.offlineOrderCategory,
      // How the order entered the system (edge-form / offline / import / online /
      // delivered_follow_up). Drives the "Imported" tag on list rows so a
      // migrated historical order is never mistaken for a live one.
      orderSource: schema.orders.orderSource,
    } as const;

    const [orders, totalRows] = await Promise.all([
      this.db
        .select(ordersListSelect)
        .from(schema.orders)
        .where(whereClause)
        .orderBy(...orderByClauses)
        .limit(input.limit)
        .offset(offset),
      this.db
        .select({ count: count() })
        .from(schema.orders)
        .where(whereClause),
    ]);

    const total = totalRows[0]?.count ?? 0;

    // Enrichment fan-out: 3 independent queries that previously ran serially (~4 RTTs to a
    // remote DB). Now collapsed into one Promise.all batch (1 wall-clock RTT) and the two
    // `users` lookups (mediaBuyer + assignedCs) merged into a single IN-list query.
    //   1) users — names for media buyers + assigned CS in one shot
    //   2) order_items — used to surface the "primary product" + item count per row
    //   3) campaigns — campaign names for the Form column in marketing views
    const mediaBuyerIds = [...new Set(orders.map((o) => o.mediaBuyerId).filter(Boolean))] as string[];
    const assignedCsIds = [...new Set(orders.map((o) => o.assignedCsId).filter(Boolean))] as string[];
    const userIdsToLookup = [...new Set([...mediaBuyerIds, ...assignedCsIds])];
    const orderIds = orders.map((o) => o.id);
    const campaignIds = [...new Set(orders.map((o) => o.campaignId).filter(Boolean))] as string[];

    const [usersRes, itemsRes, campsRes, commentsRes] = await Promise.all([
      userIdsToLookup.length > 0
        ? this.db
            .select({ id: schema.users.id, name: schema.users.name })
            .from(schema.users)
            .where(inArray(schema.users.id, userIdsToLookup))
        : Promise.resolve([] as Array<{ id: string; name: string }>),
      orderIds.length > 0
        ? this.db
            .select({
              orderId: schema.orderItems.orderId,
              itemId: schema.orderItems.id,
              productId: schema.orderItems.productId,
              productName: schema.products.name,
              quantity: schema.orderItems.quantity,
            })
            .from(schema.orderItems)
            .leftJoin(schema.products, eq(schema.products.id, schema.orderItems.productId))
            .where(inArray(schema.orderItems.orderId, orderIds))
            .orderBy(asc(schema.orderItems.orderId), asc(schema.orderItems.id))
        : Promise.resolve(
            [] as Array<{
              orderId: string | null;
              itemId: string;
              productId: string;
              productName: string | null;
              quantity: number;
            }>,
          ),
      campaignIds.length > 0
        ? this.db
            .select({ id: schema.campaigns.id, name: schema.campaigns.name })
            .from(schema.campaigns)
            .where(inArray(schema.campaigns.id, campaignIds))
        : Promise.resolve([] as Array<{ id: string; name: string }>),
      // 4) Last CS comment per order — for the list view comment indicator.
      orderIds.length > 0
        ? this.db
            .select({
              orderId: schema.orderTimelineEvents.orderId,
              eventType: schema.orderTimelineEvents.eventType,
              description: schema.orderTimelineEvents.description,
              actorName: schema.orderTimelineEvents.actorName,
              createdAt: schema.orderTimelineEvents.createdAt,
              metadata: schema.orderTimelineEvents.metadata,
            })
            .from(schema.orderTimelineEvents)
            .where(
              and(
                inArray(schema.orderTimelineEvents.orderId, orderIds),
                inArray(schema.orderTimelineEvents.eventType, ['CS_ORDER_COMMENT', 'CALLBACK_SCHEDULED']),
              ),
            )
            .orderBy(desc(schema.orderTimelineEvents.createdAt))
        : Promise.resolve(
            [] as Array<{
              orderId: string;
              eventType: string;
              description: string;
              actorName: string | null;
              createdAt: Date;
              metadata: unknown;
            }>,
          ),
    ]);

    const userNamesById = new Map<string, string>();
    for (const u of usersRes) userNamesById.set(u.id, u.name);

    const primaryItemByOrder = new Map<
      string,
      { productId: string; productName: string | null; itemCount: number; items: Array<{ name: string | null; qty: number }> }
    >();
    for (const item of itemsRes) {
      const oid = item.orderId;
      if (!oid) continue;
      const cur = primaryItemByOrder.get(oid);
      if (!cur) {
        primaryItemByOrder.set(oid, {
          productId: item.productId,
          productName: item.productName,
          itemCount: 1,
          items: [{ name: item.productName, qty: item.quantity }],
        });
      } else {
        cur.itemCount += 1;
        cur.items.push({ name: item.productName, qty: item.quantity });
      }
    }

    const campaignNames = new Map<string, string>();
    for (const c of campsRes) campaignNames.set(c.id, c.name);

    // Build last-comment map (first occurrence per order = most recent, since ordered DESC).
    const lastCommentByOrder = new Map<string, { comment: string; actorName: string | null; at: Date }>();
    for (const c of commentsRes) {
      if (lastCommentByOrder.has(c.orderId)) continue;
      let comment: string;
      if (c.eventType === 'CALLBACK_SCHEDULED') {
        // Extract just the note from "Callback scheduled for ... (note)" or use full description
        const noteMatch = c.description.match(/\(([^)]+)\)\s*$/);
        comment = noteMatch ? `Callback: ${noteMatch[1]}` : c.description;
      } else {
        const meta = c.metadata as { commentBody?: string } | null;
        comment = meta?.commentBody ?? c.description.replace(/^Comment:\s*/, '');
      }
      lastCommentByOrder.set(c.orderId, { comment, actorName: c.actorName, at: c.createdAt });
    }

    return {
      orders: orders.map((order) => {
        const { customerPhone, ...orderRest } = order;
        const primary = primaryItemByOrder.get(order.id);
        const lastComment = lastCommentByOrder.get(order.id) ?? null;
        return {
          ...orderRest,
          customerPhoneDisplay: formatOrderCustomerPhoneDisplay(customerPhone, order.customerPhoneHash, order.currencyCode),
          ...(listOpts?.includeRawPhone ? { customerPhone } : {}),
          mediaBuyerName: order.mediaBuyerId ? userNamesById.get(order.mediaBuyerId) ?? null : null,
          assignedCsName: order.assignedCsId ? userNamesById.get(order.assignedCsId) ?? null : null,
          primaryProductId: primary?.productId ?? null,
          primaryProductName: primary?.productName ?? null,
          // Quantity of the primary (first) line item — the offer/pack size,
          // e.g. 3 for a "3 pack". Surfaced so order lists can show "BCG-35 · 3 pack".
          primaryQuantity: primary?.items[0]?.qty ?? null,
          itemCount: primary?.itemCount ?? 0,
          productLines: primary?.items.map((i) => `${i.name ?? 'Unknown'} x${i.qty}`).join('; ') ?? '',
          // Structured twin of `productLines`. Exports need per-line quantities
          // to sum total units; parsing them back out of the display string
          // would break the moment that format changes.
          productItems: primary?.items.map((i) => ({ name: i.name, qty: i.qty })) ?? [],
          campaignName: order.campaignId ? campaignNames.get(order.campaignId) ?? null : null,
          lastCsComment: lastComment,
        };
      }),
      pagination: {
        page: input.page,
        limit: input.limit,
        total,
        totalPages: Math.ceil(total / input.limit),
      },
    };
  }

  /**
   * Per-day counts for CS schedule heat: ISO `preferred_delivery_date` + scheduled callbacks
   * (`callback_attempts > 0`, pre-confirm statuses), callback days in Africa/Lagos.
   */
  async scheduleCalendarHeat(
    input: ScheduleCalendarHeatInput,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    effectiveCurrencyCodes?: string[] | null,
  ): Promise<
    Array<{ date: string; callbackCount: number; deliveryCount: number; deliveredCount: number }>
  > {
    const [yearStr, monthStr] = input.yearMonth.split('-');
    const year = parseInt(yearStr!, 10);
    const month = parseInt(monthStr!, 10);
    const pad = (n: number) => String(n).padStart(2, '0');
    const firstDay = `${year}-${pad(month)}-01`;
    const lastDayNum = new Date(year, month, 0).getDate();
    const lastDay = `${year}-${pad(month)}-${pad(lastDayNum)}`;

    const base: Parameters<typeof and>[0][] = [isNull(schema.orders.deletedAt)];
    // CS schedule calendar — scope by the servicing branch (migration 0150).
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    if (bCond) base.push(bCond);
    {
      const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
      if (cCond) base.push(cCond);
    }
    if (input.supervisorScope) {
      const { csUserIds, mediaBuyerIds } = input.supervisorScope;
      const orParts = [];
      if (csUserIds.length > 0) orParts.push(inArray(schema.orders.assignedCsId, csUserIds));
      if (mediaBuyerIds.length > 0) orParts.push(inArray(schema.orders.mediaBuyerId, mediaBuyerIds));
      if (orParts.length === 0) {
        base.push(sql`FALSE`);
      } else {
        const combined = or(...orParts);
        if (combined) base.push(combined);
      }
    } else {
      if (input.assignedCsId) base.push(eq(schema.orders.assignedCsId, input.assignedCsId));
      if (input.mediaBuyerId) {
        if (input.mediaBuyerId === '__system__') {
          base.push(isNull(schema.orders.mediaBuyerId));
        } else {
          base.push(eq(schema.orders.mediaBuyerId, input.mediaBuyerId));
        }
      }
    }
    if (input.status) base.push(eq(schema.orders.status, input.status));

    const deliveryWhere = and(
      ...base,
      PREFERRED_DELIVERY_ISO_SQL,
      gte(schema.orders.preferredDeliveryDate, firstDay),
      lte(schema.orders.preferredDeliveryDate, lastDay),
    );

    const deliveryRows = await this.db
      .select({
        date: schema.orders.preferredDeliveryDate,
        deliveryCount: count(),
        deliveredCount: sql<number>`sum(case when ${schema.orders.status} in ('DELIVERED', 'REMITTED', 'PARTIALLY_DELIVERED') then 1 else 0 end)::int`,
      })
      .from(schema.orders)
      .where(deliveryWhere)
      .groupBy(schema.orders.preferredDeliveryDate);

    const lagosDayExpr = sql`(${schema.orders.callbackScheduledAt} AT TIME ZONE 'Africa/Lagos')::date`;

    const callbackWhere = and(
      ...base,
      sql`${schema.orders.callbackScheduledAt} IS NOT NULL`,
      sql`${schema.orders.callbackAttempts} > 0`,
      inArray(schema.orders.status, [...CALLBACK_PRECONFIRM_STATUSES]),
      sql`${lagosDayExpr} >= ${firstDay}::date`,
      sql`${lagosDayExpr} <= ${lastDay}::date`,
    );

    const callbackRows = await this.db
      .select({
        date: lagosDayExpr,
        callbackCount: count(),
      })
      .from(schema.orders)
      .where(callbackWhere)
      .groupBy(lagosDayExpr);

    const normalizeDate = (d: unknown): string => {
      if (typeof d === 'string') return d.split('T')[0]!;
      if (d instanceof Date) return d.toISOString().split('T')[0]!;
      return String(d);
    };

    const map = new Map<
      string,
      { date: string; callbackCount: number; deliveryCount: number; deliveredCount: number }
    >();
    for (const row of deliveryRows) {
      if (!row.date) continue;
      const date = row.date;
      map.set(date, {
        date,
        deliveryCount: Number(row.deliveryCount ?? 0),
        deliveredCount: Number(row.deliveredCount ?? 0),
        callbackCount: 0,
      });
    }
    for (const row of callbackRows) {
      const date = normalizeDate(row.date);
      const existing = map.get(date);
      if (existing) {
        existing.callbackCount = Number(row.callbackCount ?? 0);
      } else {
        map.set(date, {
          date,
          callbackCount: Number(row.callbackCount ?? 0),
          deliveryCount: 0,
          deliveredCount: 0,
        });
      }
    }

    return Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
  }

  /**
   * Batched line labels + campaign + branch names for marketing CSV export (avoids N+1).
   */
  async getMarketingExportEnrichment(orderIds: string[]): Promise<
    Map<string, { productLines: string; campaignName: string; branchName: string }>
  > {
    const out = new Map<string, { productLines: string; campaignName: string; branchName: string }>();
    if (orderIds.length === 0) return out;
    const unique = [...new Set(orderIds)];
    const chunks: string[][] = [];
    for (let i = 0; i < unique.length; i += 400) chunks.push(unique.slice(i, i + 400));

    for (const chunk of chunks) {
      const lineRows = await this.db
        .select({
          orderId: schema.orderItems.orderId,
          productLines:
            sql<string>`string_agg(${schema.products.name} || ' x' || ${schema.orderItems.quantity}::text, '; ' ORDER BY ${schema.orderItems.id})`.as(
              'product_lines',
            ),
        })
        .from(schema.orderItems)
        .innerJoin(schema.products, eq(schema.orderItems.productId, schema.products.id))
        .where(inArray(schema.orderItems.orderId, chunk))
        .groupBy(schema.orderItems.orderId);

      const metaRows = await this.db
        .select({
          id: schema.orders.id,
          campaignName: schema.campaigns.name,
          branchName: schema.branches.name,
        })
        .from(schema.orders)
        .leftJoin(schema.campaigns, eq(schema.orders.campaignId, schema.campaigns.id))
        .leftJoin(schema.branches, eq(schema.orders.branchId, schema.branches.id))
        .where(and(inArray(schema.orders.id, chunk), isNull(schema.orders.deletedAt)));

      const metaById = new Map(metaRows.map((r) => [r.id, r]));
      const linesByOrder = new Map(lineRows.map((r) => [r.orderId, r.productLines]));

      for (const id of chunk) {
        const meta = metaById.get(id);
        out.set(id, {
          productLines: linesByOrder.get(id) ?? '—',
          campaignName: meta?.campaignName ?? '—',
          branchName: meta?.branchName ?? '—',
        });
      }
    }

    return out;
  }

  /**
   * Transition an order to a new status.
   * Enforces the state machine, gates, and side effects.
   */
  /**
   * Retrack an order backward to an earlier status, walking one valid hop at a time.
   * The state machine only permits single-hop backward moves (e.g. REMITTED can only
   * step to DELIVERED), so a multi-step retrack like REMITTED → CONFIRMED is done by
   * chaining `transition()` through each intermediate status. Every hop runs its full
   * side effects (GL reversals, FIFO/COGS reversal, un-remit batch reconciliation), so
   * the ledgers stay consistent. The retrack metadata (category → opens the hold,
   * corrected-value hint) is applied on the FINAL hop only, so the order lands at the
   * target status with the retrack hold + category set once.
   */
  async retrackOrder(
    input: { orderId: string; targetStatus: OrderStatus; metadata?: TransitionOrderInput['metadata'] },
    actor: SessionUser,
  ) {
    const RETRACK_POS: Record<string, number> = {
      UNPROCESSED: 0, CS_ASSIGNED: 1, CS_ENGAGED: 2, CONFIRMED: 3,
      AGENT_ASSIGNED: 4, DISPATCHED: 5, IN_TRANSIT: 6, DELIVERED: 7, REMITTED: 8,
    };
    const [order] = await this.db
      .select({ status: schema.orders.status })
      .from(schema.orders)
      .where(eq(schema.orders.id, input.orderId))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });

    const startPos = RETRACK_POS[order.status] ?? -1;
    const targetPos = RETRACK_POS[input.targetStatus] ?? -1;
    if (targetPos < 0 || targetPos >= startPos) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Cannot retrack from ${order.status} to ${input.targetStatus}.`,
      });
    }

    // Build the backward path: at each step pick the allowed next status that moves
    // toward the target (the single valid backward hop). Guard against a broken chain.
    let result: Awaited<ReturnType<typeof this.transition>> | undefined;
    let currentStatus = order.status as OrderStatus;
    const MAX_HOPS = 9; // lifecycle length — hard stop against an accidental loop
    for (let i = 0; i < MAX_HOPS; i++) {
      if (currentStatus === input.targetStatus) break;
      const curPos = RETRACK_POS[currentStatus] ?? -1;
      // Pick the LARGEST allowed backward hop toward the target — i.e. jump straight
      // to the lowest-pos allowed status that is still >= target. The state machine
      // exposes direct retrack edges (e.g. DELIVERED->CONFIRMED), so this lands in the
      // fewest hops and avoids needless intermediate side effects (FIFO reverse +
      // re-reserve churn) from walking IN_TRANSIT/DISPATCHED/AGENT_ASSIGNED one by one.
      // Prefer landing directly on the target when it's a single allowed hop.
      const candidates = getAllowedNextStatuses(currentStatus).filter((s) => {
        const p = RETRACK_POS[s] ?? -1;
        return p >= 0 && p < curPos && p >= targetPos;
      });
      const nextStatus = candidates.includes(input.targetStatus)
        ? input.targetStatus
        : candidates.sort((a, b) => (RETRACK_POS[a] ?? 99) - (RETRACK_POS[b] ?? 99))[0]; // lowest pos = largest hop
      if (!nextStatus) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Cannot retrack ${order.status} to ${input.targetStatus}: no valid path from ${currentStatus}.`,
        });
      }
      const isFinalHop = nextStatus === input.targetStatus;
      result = await this.transition(
        {
          orderId: input.orderId,
          newStatus: nextStatus,
          // Carry the retrack metadata (category/hint/reason) only on the final hop
          // so the hold + category are set once, at the landing status.
          metadata: isFinalHop ? input.metadata : { reason: input.metadata?.reason },
        },
        actor,
      );
      currentStatus = nextStatus;
    }
    return result;
  }

  async transition(input: TransitionOrderInput, actor: SessionUser) {
    // Get current order. We intentionally do NOT filter `isNull(deletedAt)` here:
    // DELETED rows still need to be selectable so Admin/SuperAdmin can run the
    // explicit `DELETED → UNPROCESSED` restore branch handled below (the state
    // machine + status-based permission gates control which transitions are
    // valid, so other status changes from DELETED are still blocked).
    const rows = await this.db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.id, input.orderId))
      .limit(1);

    const order = rows[0];
    if (!order) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }

    // Frozen orders cannot be transitioned (follow-up config or manual freeze).
    if (order.frozenForFollowUp) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'This order is frozen. No further changes allowed.' });
    }

    const currentStatus = order.status as OrderStatus;
    const newStatus = input.newStatus;

    // Validate transition is allowed
    if (!isTransitionAllowed(currentStatus, newStatus)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Cannot transition from ${currentStatus} to ${newStatus}. Allowed: ${getAllowedNextStatuses(currentStatus).join(', ') || 'none'}`,
      });
    }

    // "Check price" (orders.offer_check): the form submit did not match an active
    // offer. The order was accepted; it cannot be confirmed until CS has agreed
    // the price with the customer and cleared the flag (clearOfferCheck).
    if (newStatus === 'CONFIRMED' && order.offerCheck) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Check the price first. This order did not match an active offer on the form. Agree the price with the customer, fix it if needed, then press "Price checked".',
      });
    }

    // "Already a cart order" (orders.cart_order_check): the customer already has
    // a cart order CS is working or has delivered for the same product. Confirm
    // only after CS checks with the customer and clears it (clearCartOrderCheck).
    if (newStatus === 'CONFIRMED' && order.cartOrderCheck) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'This customer already has a cart order for this product. Check with the customer first, then press "Checked" on this order. Confirm only if they want another order.',
      });
    }

    // Permission gates: short-circuit for SUPER_ADMIN, otherwise resolve the actor's
    // canonical permission set once and reuse across the transition checks below.
    const transitionPerms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const hasPerm = (code: string) =>
      actor.role === 'SUPER_ADMIN' || transitionPerms.includes(canonicalPermissionCode(code));
    const sameBranchAsOrder =
      !!order.branchId && !!actor.currentBranchId && order.branchId === actor.currentBranchId;

    // Retrack guard: backward transitions (e.g. CONFIRMED → CS_ENGAGED) are
    // restricted to HoCS, HoLogistics, Admin, SuperAdmin, Support. A regular
    // CS_CLOSER must not be able to roll an order back — only forward or engage.
    const RETRACK_LIFECYCLE: Record<string, number> = {
      UNPROCESSED: 0, CS_ASSIGNED: 1, CS_ENGAGED: 2, CONFIRMED: 3,
      AGENT_ASSIGNED: 4, DISPATCHED: 5, IN_TRANSIT: 6, DELIVERED: 7, REMITTED: 8,
    };
    // Delivery outcomes (returned, partial, restocked, written off) sit off the main line but
    // always move forward (order-state-machine.ts). Unranked, they read as -1 and a 3PL
    // Manager's "Mark Returned" was refused as a retrack.
    const DELIVERY_OUTCOMES = new Set(['RETURNED', 'PARTIALLY_DELIVERED', 'RESTOCKED', 'WRITTEN_OFF']);
    const isBackward =
      (RETRACK_LIFECYCLE[currentStatus] ?? -1) > (RETRACK_LIFECYCLE[newStatus] ?? -1) &&
      !DELIVERY_OUTCOMES.has(newStatus) &&
      newStatus !== 'UNPROCESSED'; // DELETED→UNPROCESSED is a restore, handled separately
    if (isBackward) {
      const canRetrack =
        actor.role === 'SUPER_ADMIN' ||
        actor.role === 'ADMIN' ||
        actor.role === 'SUPPORT' ||
        actor.role === 'HEAD_OF_CS' ||
        actor.role === 'HEAD_OF_LOGISTICS' ||
        // Retrack reverses GL vouchers and re-adjusts inventory — a WRITE action.
        // Use hasFinanceWriteAccess (excludes read-only AUDITOR) not hasFinanceAccess.
        // AUDITOR must never reverse the financial timeline; SUPPORT is retained
        // explicitly above.
        hasFinanceWriteAccess(actor);
      if (!canRetrack) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only Head of CS, Head of Logistics, Finance, or an Admin can retrack an order to an earlier status.',
        });
      }
    }

    // CS-only transitions (engagement, confirm): assigned Sales closer, anyone with
    // Sales scope (`cs.scope.global`), or branch admin (`branches.manage` + same-branch).
    const csOnlyTransitions =
      (currentStatus === 'UNPROCESSED' && newStatus === 'CS_ENGAGED') ||
      (currentStatus === 'CS_ASSIGNED' && newStatus === 'CS_ENGAGED') ||
      (currentStatus === 'CS_ENGAGED' && newStatus === 'CONFIRMED');
    if (csOnlyTransitions) {
      const isElevated =
        actor.role === 'SUPER_ADMIN' ||
        hasPerm('cs.scope.global') ||
        (hasPerm('branches.manage') && sameBranchAsOrder);
      if ((currentStatus === 'UNPROCESSED' || currentStatus === 'CS_ASSIGNED') && newStatus === 'CS_ENGAGED') {
        // Anyone with CS read access can engage an order from the pool.
        if (!isElevated && !hasPerm('orders.read')) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'You do not have CS access required to take this order.',
          });
        }
      } else {
        const isAssignedCs = order.assignedCsId === actor.id;
        if (!isElevated && !isAssignedCs) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message:
              'Only the assigned Sales closer, anyone with Sales scope, a Branch Admin (same branch), or an Admin may perform this transition.',
          });
        }
      }
    }

    // {UNPROCESSED|CS_ASSIGNED|CS_ENGAGED|CANCELLED} → DELETED: soft-delete.
    // Permission-gated via `orders.delete` — HoCS gets it by default (requires Admin
    // approval via permission request). CEO directive 2026-05-23: no more CANCELLED,
    // only DELETED. Replaces the old cancel flow entirely.
    if (newStatus === 'DELETED') {
      if (!isAdminLevel(actor) && !hasPerm('orders.delete')) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You do not have permission to delete orders. Request the orders.delete permission from an Admin.',
        });
      }
    }

    // → REMITTED: accountant/finance-write only. The canonical path is the
    // accountant-led Cash Remittance flow (logistics.markReceived, which gates on
    // hasFinanceWriteAccess || finance.cashRemittance.markReceived and posts the
    // settlement voucher). Marking REMITTED directly via orders.transition would
    // otherwise be ungated — a plain CS closer could self-remit their own order,
    // skipping the cash-remittance record AND the GL PAYMENT settlement. Enforce
    // the same finance gate here. ("CS never marks REMITTED — accountant only.")
    if (newStatus === 'REMITTED') {
      const canRemit =
        hasFinanceWriteAccess(actor) || hasPerm('finance.cashRemittance.markReceived');
      if (!canRemit) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message:
            'Only Finance can mark an order Remitted. Use the Cash Remittance flow (accountant-led close-out).',
        });
      }
    }

    // CANCELLED → UNPROCESSED: restore legacy cancelled orders. Admin-only.
    if (currentStatus === 'CANCELLED' && newStatus === 'UNPROCESSED') {
      if (!isAdminLevel(actor)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only an Admin or Super Admin can restore a cancelled order.',
        });
      }
    }

    // DELETED → UNPROCESSED: restore a deleted order back to the queue.
    if (currentStatus === 'DELETED' && newStatus === 'UNPROCESSED') {
      if (!isAdminLevel(actor)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only an Admin or Super Admin can restore a deleted order.',
        });
      }
    }

    // CONFIRMED → ALLOCATED: assigned Sales closer (CS-as-rider-proxy), anyone with logistics
    // capability (`logistics.read` covers HoLogistics + LogisticsManager), or org-wide Sales scope.
    if (currentStatus === 'CONFIRMED' && newStatus === 'AGENT_ASSIGNED') {
      const isAssignedCs = order.assignedCsId === actor.id;
      const isAuthorized =
        actor.role === 'SUPER_ADMIN' ||
        hasPerm('cs.scope.global') ||
        hasPerm('logistics.scope.global') ||
        hasPerm('logistics.read') ||
        isAssignedCs;
      if (!isAuthorized) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only the assigned Sales closer, Logistics, or an Admin can allocate this order to a 3PL location.',
        });
      }
    }

    // ALLOCATED → ALLOCATED: reassign to a different 3PL hub (same actor rules as first allocation).
    if (currentStatus === 'AGENT_ASSIGNED' && newStatus === 'AGENT_ASSIGNED') {
      const isAssignedCs = order.assignedCsId === actor.id;
      const isAuthorized =
        actor.role === 'SUPER_ADMIN' ||
        hasPerm('cs.scope.global') ||
        hasPerm('logistics.scope.global') ||
        hasPerm('logistics.read') ||
        isAssignedCs;
      if (!isAuthorized) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only the assigned Sales closer, Logistics, or an Admin can reallocate this order to another 3PL location.',
        });
      }
    }

    // {ALLOCATED|DISPATCHED|IN_TRANSIT} → DELIVERED/PARTIALLY_DELIVERED:
    //   - anyone holding `orders.delivery.confirm` (HoLogistics, CS, TPL_MANAGER w/ receipt, Admin via ALL),
    //   - assigned Sales closer (rider-proxy follow-up call),
    //   - TPL_MANAGER specifically requires the receipt to be present (resolveReceiptUrl).
    //   3PL isn't in-app yet, so CS / HoLogistics marks delivered directly after ALLOCATED.
    if (
      (currentStatus === 'AGENT_ASSIGNED' || currentStatus === 'DISPATCHED' || currentStatus === 'IN_TRANSIT') &&
      (newStatus === 'DELIVERED' || newStatus === 'PARTIALLY_DELIVERED')
    ) {
      const hasResolveReceipt = !!order.resolveReceiptUrl?.trim();
      const isAssignedCs = order.assignedCsId === actor.id;
      // TPL_MANAGER specifically must have a resolve receipt — they're off-platform partners
      // who can only mark delivered after the resolve flow attached the receipt.
      const tplBlockedWithoutReceipt = actor.role === 'TPL_MANAGER' && !hasResolveReceipt;
      const isAuthorized =
        actor.role === 'SUPER_ADMIN' ||
        hasPerm('logistics.scope.global') ||
        (hasPerm('orders.delivery.confirm') && !tplBlockedWithoutReceipt) ||
        isAssignedCs;
      if (!isAuthorized) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message:
            'Delivery confirmation requires Head of Logistics approval. Submit a delivery confirmation request instead.',
        });
      }
      // Delivery note is optional (CEO directive 2026-04-24 reversed the prior mandatory rule).
      // The note + screenshot fields are still persisted when provided.

      // Guard: block delivery if a follow-up (or original) order already delivered.
      // Prevents double-counted deliveries in Cash Remittances.
      await this.blockDuplicateDelivery(input.orderId, order);
    }

    // Block ALL forward transitions while a line-item change approval is
    // pending. CEO directive 2026-06-10: "All edit must seek permission …
    // if the order is not approved they should not be able to move forward."
    // Price AND product changes go through the same ORDER_LINE_PRICE_CHANGE
    // request type, so one check covers both.
    const forwardStatuses: string[] = [
      'CONFIRMED', 'AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT', 'DELIVERED', 'REMITTED',
    ];
    if (forwardStatuses.includes(newStatus) && newStatus !== currentStatus) {
      const pendingPriceReq = await this.findPendingOrderLinePriceRequest(order.id);
      const pendingPriceReqId = pendingPriceReq?.id ?? null;
      if (pendingPriceReqId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            'This order has a pending item/price change approval. It cannot move forward until the change is approved or rejected.',
        });
      }
    }

    // Validate gates based on the transition
    await this.validateTransitionGates(order, newStatus, input.metadata, actor);

    let allocationProviderId: string | undefined;
    if (newStatus === 'AGENT_ASSIGNED' && typeof input.metadata?.logisticsLocationId === 'string') {
      const locRow = await this.db
        .select({
          providerId: schema.logisticsLocations.providerId,
          providerCurrency: schema.logisticsProviders.currencyCode,
        })
        .from(schema.logisticsLocations)
        .leftJoin(
          schema.logisticsProviders,
          eq(schema.logisticsProviders.id, schema.logisticsLocations.providerId),
        )
        .where(eq(schema.logisticsLocations.id, input.metadata.logisticsLocationId))
        .limit(1);
      allocationProviderId = locRow[0]?.providerId ?? undefined;

      // Multi-country block point (Phase 3): an order can only be assigned to a
      // logistics provider/agent in the SAME country (currency). This is where
      // fulfillment coherence is enforced — NOT at routing. If the order's
      // country has no matching provider the CS picker is already empty; this
      // guards the direct-mutation path too. NGN vs NGN (single-currency) always
      // passes, so existing behaviour is unchanged.
      const orderCurrency = (order.currencyCode ?? 'NGN').toUpperCase();
      const providerCurrency = (locRow[0]?.providerCurrency ?? 'NGN').toUpperCase();
      if (orderCurrency !== providerCurrency) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `This order is a ${orderCurrency} order and can only be assigned to a ${orderCurrency} logistics agent. The selected agent operates in ${providerCurrency}.`,
        });
      }
    }

    // Build update fields
    const updateFields: Record<string, unknown> = {
      status: newStatus,
      updatedAt: new Date(),
    };

    // Set timestamp for specific transitions
    const tsField = TRANSITION_TIMESTAMPS[newStatus];
    if (tsField) {
      updateFields[tsField] = new Date();
    }

    // Retrack: when rolling back to an earlier status, clear timestamps of
    // all later lifecycle stages so the order doesn't carry stale dates.
    // The timeline / activity log is untouched — it records every event permanently.
    const LIFECYCLE_ORDER: Array<{ status: string; tsField: string }> = [
      { status: 'CONFIRMED', tsField: 'confirmedAt' },
      { status: 'AGENT_ASSIGNED', tsField: 'allocatedAt' },
      { status: 'DISPATCHED', tsField: 'dispatchedAt' },
      { status: 'DELIVERED', tsField: 'deliveredAt' },
    ];
    const targetIdx = LIFECYCLE_ORDER.findIndex((s) => s.status === newStatus);
    const currentIdx = LIFECYCLE_ORDER.findIndex((s) => s.status === currentStatus);
    if (currentIdx > targetIdx) {
      // Rolling backward — clear all timestamp fields after the target status
      const startClear = targetIdx < 0 ? 0 : targetIdx + 1;
      for (let i = startClear; i < LIFECYCLE_ORDER.length; i++) {
        updateFields[LIFECYCLE_ORDER[i]!.tsField] = null;
      }
    }

    // Retrack hold: Finance retracks directly (no approval) and picks a CATEGORY.
    // ANY category opens the hold, which blocks re-delivery/re-remittance (manual +
    // via the cart / follow-up mirrors + the remittance cascades) until CS/HoCS
    // explicitly RESOLVES the retrack. The hold no longer auto-clears on a price
    // edit — see resolveRetrack(). The optional correctedTotalAmount is a hint for
    // price/quantity categories. Use `isBackward` (FULL 9-status RETRACK_LIFECYCLE),
    // NOT the truncated LIFECYCLE_ORDER indices (they return -1 for a REMITTED
    // source and would silently skip opening the hold on a REMITTED retrack).
    const retrackCategory = input.metadata?.retrackCategory;
    if (isBackward && retrackCategory) {
      updateFields['valueHoldPending'] = true;
      updateFields['retrackCategory'] = retrackCategory;
      const hint = Number(input.metadata?.correctedTotalAmount);
      updateFields['valueHoldHint'] =
        Number.isFinite(hint) && hint > 0 ? sql`${hint}::numeric` : null;
    }

    // 15-min order lock on CS_ENGAGED (agent clicks Call)
    if (newStatus === 'CS_ENGAGED') {
      const lockExpiry = new Date(Date.now() + 15 * 60 * 1000);
      updateFields['lockedUntil'] = lockExpiry;
      updateFields['lockedBy'] = actor.id;
    }

    // Save preferred delivery date on CONFIRMED (required — set by CS via confirm modal).
    // On a retrack (backward transition), the modal sends no date; only overwrite
    // when one is actually provided so we don't wipe an existing scheduled date.
    if (newStatus === 'CONFIRMED') {
      const incomingPreferred = String(
        input.metadata?.preferredDeliveryDate ?? '',
      ).trim();
      if (incomingPreferred) {
        updateFields['preferredDeliveryDate'] = incomingPreferred;
      }
    }

    // Clear lock when order moves past CS engagement.
    if (
      newStatus === 'CONFIRMED' ||
      newStatus === 'CANCELLED'
    ) {
      updateFields['lockedUntil'] = null;
      updateFields['lockedBy'] = null;
    }

    // Any status change clears the scheduled callback — once the closer acts
    // on the order (confirm, engage, transition, delete, etc.) the reminder
    // is no longer relevant.
    if (newStatus !== currentStatus) {
      updateFields['callbackScheduledAt'] = null;
    }

    // Restoring a cancelled or deleted order — send it back to the unassigned pool:
    // drop the previous closer + any stale lock so it re-enters CS distribution cleanly.
    if ((currentStatus === 'CANCELLED' || currentStatus === 'DELETED') && newStatus === 'UNPROCESSED') {
      updateFields['assignedCsId'] = null;
      updateFields['lockedUntil'] = null;
      updateFields['lockedBy'] = null;
      updateFields['deletedAt'] = null;
    }

    // Soft-delete: set deletedAt for backward compat with isNull(deletedAt) filters.
    if (newStatus === 'DELETED') {
      updateFields['deletedAt'] = new Date();
    }

    // Update agent's lastActionAt for dispatch tiebreaker + inactivity tracking.
    // Tracked for anyone with Sales scope (Sales closers, anyone with cs.scope.global, etc.).
    if (
      transitionPerms.includes(canonicalPermissionCode('orders.read')) &&
      (transitionPerms.includes(canonicalPermissionCode('cs.leaderboard')) ||
        transitionPerms.includes(canonicalPermissionCode('cs.scope.global')) ||
        transitionPerms.includes(canonicalPermissionCode('cs.teamOverview')))
    ) {
      await withActor(this.db, actor, async (tx) => {
        await tx
          .update(schema.users)
          .set({ lastActionAt: new Date() })
          .where(eq(schema.users.id, actor.id));
      });
    }

    // Generate OTP on DISPATCHED (single-use, sent to customer)
    if (newStatus === 'DISPATCHED') {
      const otp = Math.floor(1000 + Math.random() * 9000).toString();
      updateFields['deliveryOtp'] = otp;
    }

    // Persist GPS and clear OTP on DELIVERED (v2 may reintroduce OTP)
    if (newStatus === 'DELIVERED') {
      if (input.metadata?.gpsLat !== undefined) {
        updateFields['deliveryGpsLat'] = input.metadata.gpsLat.toString();
      }
      if (input.metadata?.gpsLng !== undefined) {
        updateFields['deliveryGpsLng'] = input.metadata.gpsLng.toString();
      }
      updateFields['deliveryOtp'] = null;
    }

    // v1: persist delivery proof URL when 3PL marks DELIVERED or PARTIALLY_DELIVERED
    if ((newStatus === 'DELIVERED' || newStatus === 'PARTIALLY_DELIVERED') && input.metadata?.deliveryProofUrl) {
      updateFields['deliveryProofUrl'] = String(input.metadata.deliveryProofUrl).trim();
    }

    // Persist the delivery note when provided on DELIVERED/PARTIALLY_DELIVERED (currently required
    // for CS-triggered confirmations; optional when elevated roles mark it).
    if ((newStatus === 'DELIVERED' || newStatus === 'PARTIALLY_DELIVERED') && input.metadata?.deliveryNote) {
      updateFields['deliveryNotes'] = String(input.metadata.deliveryNote).trim();
    }

    // Delivery fee add-on when marking DELIVERED or PARTIALLY_DELIVERED (3PL records delivery cost; required in v1)
    if (
      (newStatus === 'DELIVERED' || newStatus === 'PARTIALLY_DELIVERED') &&
      input.metadata?.deliveryFeeAddOn !== undefined
    ) {
      const addOn = Number(input.metadata.deliveryFeeAddOn);
      if (!Number.isNaN(addOn) && addOn >= 0) {
        const current = parseFloat(String(order.deliveryFee ?? 0)) || 0;
        updateFields['deliveryFee'] = sql`${current + addOn}::numeric`;
      }
    }

    // Delivery discount when marking DELIVERED or PARTIALLY_DELIVERED (3PL can reduce order total at delivery)
    if (
      (newStatus === 'DELIVERED' || newStatus === 'PARTIALLY_DELIVERED') &&
      input.metadata?.deliveryDiscountAmount !== undefined
    ) {
      const discount = Number(input.metadata.deliveryDiscountAmount);
      if (!Number.isNaN(discount) && discount >= 0) {
        const currentTotal = parseFloat(String(order.totalAmount ?? 0)) || 0;
        const newTotal = Math.max(0, currentTotal - discount);
        updateFields['totalAmount'] = sql`${newTotal}::numeric`;
        updateFields['deliveryDiscountAmount'] = sql`${discount}::numeric`;
      }
    }

    // Set assignment fields based on transition metadata. Only update
    // location/provider on AGENT_ASSIGNED — later transitions (DISPATCHED,
    // DELIVERED) must not overwrite the assigned location with stale form values.
    if (newStatus === 'AGENT_ASSIGNED') {
      if (input.metadata?.logisticsLocationId) {
        updateFields['logisticsLocationId'] = input.metadata.logisticsLocationId;
      }
      if (input.metadata?.logisticsProviderId) {
        updateFields['logisticsProviderId'] = input.metadata.logisticsProviderId;
      } else if (allocationProviderId) {
        updateFields['logisticsProviderId'] = allocationProviderId;
      }
    } else if (allocationProviderId) {
      updateFields['logisticsProviderId'] = allocationProviderId;
    }
    if (currentStatus === 'AGENT_ASSIGNED' && newStatus === 'AGENT_ASSIGNED') {
      updateFields['riderId'] = null;
      updateFields['deliveryOtp'] = null;
    }
    if (input.metadata?.riderId && !(currentStatus === 'AGENT_ASSIGNED' && newStatus === 'AGENT_ASSIGNED')) {
      updateFields['riderId'] = input.metadata.riderId;
    }

    // Perform the update + source-table mirror in ONE withActor transaction.
    // Optimistic lock: only update if the status is still what we read earlier.
    // Syncing cart_orders / follow_up_orders in the same tx means a failed mirror
    // rolls back the parent status too — no permanent parent/child drift.
    const updated = await withActor(this.db, actor, async (tx) => {
      const updatedRows = await tx
        .update(schema.orders)
        .set(updateFields)
        .where(
          and(
            eq(schema.orders.id, input.orderId),
            eq(schema.orders.status, currentStatus),
          ),
        )
        .returning();

      const row = updatedRows[0];
      if (!row) return null;

      if (row.sourceCartOrderId || row.sourceFollowUpOrderId) {
        await this.syncGraduatedStatusToSource(tx, row, newStatus);
      }
      return row;
    });

    if (!updated) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'Order status changed concurrently. Please refresh and try again.',
      });
    }

    // Execute side effects (stock reservation, deduction, etc.)
    // If critical side effects fail, revert the status AND the source mirror so
    // parent + child stay aligned (e.g. order marked DELIVERED but stock never deducted).
    try {
      await this.executeTransitionSideEffects(newStatus, order, updated, actor, input.metadata);
    } catch (sideEffectErr) {
      this.logger.error(
        `Side effects failed for order ${updated.id} transition ${currentStatus} → ${newStatus}. Reverting status + source mirror.`,
        sideEffectErr instanceof Error ? sideEffectErr.stack : sideEffectErr,
      );
      await withActor(this.db, actor, async (tx) => {
        await tx
          .update(schema.orders)
          .set({ status: currentStatus, updatedAt: new Date() })
          .where(eq(schema.orders.id, updated.id));
        if (updated.sourceCartOrderId || updated.sourceFollowUpOrderId) {
          await this.syncGraduatedStatusToSource(tx, updated, currentStatus);
        }
      });
      throw sideEffectErr;
    }

    // Auto-generate a draft invoice the first time an order is CONFIRMED. Idempotent
    // (skips if an invoice for this orderId already exists). Failures don't block the
    // status transition — they're logged so an admin can manually create the invoice.
    if (newStatus === 'CONFIRMED') {
      try {
        // Pass the already-loaded order through so the helper doesn't
        // re-fetch it on the hot CONFIRM path.
        await this.autoCreateInvoiceForOrder(order.id, actor, updated);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Auto-invoice for order ${order.id} failed: ${message}`);
      }
    }

    // Timeline event for this status transition
    // Maps `order_status` (the new value after the transition) to the
    // `event_type` enum value persisted on `order_timeline_events`. The
    // event_type enum still uses the legacy `ORDER_ALLOCATED` label so
    // existing audit rows stay valid; only the lookup key was renamed in
    // step with the status enum (`ALLOCATED` → `AGENT_ASSIGNED` per
    // CEO directive 2026-05-04, migration 0110). Without this rename the
    // map lookup returned `undefined` for re-allocations and we silently
    // dropped the timeline event for "Reassign to another location".
    const timelineEventMap: Partial<Record<string, string>> = {
      CS_ENGAGED: 'CALL_INITIATED',
      CONFIRMED: 'ORDER_CONFIRMED',
      CANCELLED: 'ORDER_CANCELLED',
      UNPROCESSED: 'ORDER_RESTORED',
      AGENT_ASSIGNED: 'ORDER_ALLOCATED',
      DISPATCHED: 'ORDER_DISPATCHED',
      IN_TRANSIT: 'ORDER_IN_TRANSIT',
      DELIVERED: 'ORDER_DELIVERED',
      PARTIALLY_DELIVERED: 'ORDER_PARTIALLY_DELIVERED',
      RETURNED: 'ORDER_RETURNED',
      RESTOCKED: 'ORDER_RESTOCKED',
      WRITTEN_OFF: 'ORDER_WRITTEN_OFF',
      REMITTED: 'ORDER_REMITTED',
    };
    // Detect retrack (backward transition) by lifecycle position
    const LIFECYCLE_POSITION: Record<string, number> = {
      UNPROCESSED: 0, CS_ASSIGNED: 1, CS_ENGAGED: 2, CONFIRMED: 3,
      AGENT_ASSIGNED: 4, DISPATCHED: 5, IN_TRANSIT: 6, DELIVERED: 7, REMITTED: 8,
    };
    const isRetrack =
      (LIFECYCLE_POSITION[currentStatus] ?? -1) > (LIFECYCLE_POSITION[newStatus] ?? -1) &&
      newStatus !== 'UNPROCESSED'; // DELETED→UNPROCESSED is a restore, not a retrack

    const timelineType = isRetrack ? 'ORDER_RETRACKED' : timelineEventMap[newStatus];
    if (timelineType) {
      const reason = typeof input.metadata?.reason === 'string' ? input.metadata.reason : undefined;
      // Resolve the 3PL location name so the timeline reads
      // "Agent assigned for delivery at <Location>" instead of the generic logistics line.
      let logisticsLocationName: string | undefined;
      let logisticsProviderName: string | undefined;
      let reallocatedFromName: string | undefined;
      let reallocatedFromProviderName: string | undefined;
      if (newStatus === 'AGENT_ASSIGNED' && typeof input.metadata?.logisticsLocationId === 'string') {
        const locRows = await this.db
          .select({
            locationName: schema.logisticsLocations.name,
            providerName: schema.logisticsProviders.name,
          })
          .from(schema.logisticsLocations)
          .innerJoin(
            schema.logisticsProviders,
            eq(schema.logisticsLocations.providerId, schema.logisticsProviders.id),
          )
          .where(eq(schema.logisticsLocations.id, input.metadata.logisticsLocationId))
          .limit(1);
        logisticsLocationName = locRows[0]?.locationName ?? undefined;
        logisticsProviderName = locRows[0]?.providerName ?? undefined;
      }
      if (
        currentStatus === 'AGENT_ASSIGNED' &&
        newStatus === 'AGENT_ASSIGNED' &&
        order.logisticsLocationId
      ) {
        const prevRows = await this.db
          .select({
            locationName: schema.logisticsLocations.name,
            providerName: schema.logisticsProviders.name,
          })
          .from(schema.logisticsLocations)
          .innerJoin(
            schema.logisticsProviders,
            eq(schema.logisticsLocations.providerId, schema.logisticsProviders.id),
          )
          .where(eq(schema.logisticsLocations.id, order.logisticsLocationId))
          .limit(1);
        reallocatedFromName = prevRows[0]?.locationName ?? undefined;
        reallocatedFromProviderName = prevRows[0]?.providerName ?? undefined;
      }
      void this.writeTimelineEvent({
        orderId: input.orderId,
        eventType: timelineType,
        actorId: actor.id,
        actorName: actor.name ?? null,
        description: isRetrack
          ? `Order retracked from ${currentStatus.replace(/_/g, ' ')} to ${newStatus.replace(/_/g, ' ')}${reason ? ` — ${reason}` : ''}`
          : this.buildTransitionActivityDescription(newStatus, {
          reason,
          preferredDeliveryDate:
            typeof input.metadata?.preferredDeliveryDate === 'string'
              ? input.metadata.preferredDeliveryDate
              : undefined,
          logisticsLocationName,
          logisticsProviderName,
          reallocatedFromName,
          reallocatedFromProviderName,
          engagementMethod:
            typeof input.metadata?.engagementMethod === 'string'
              ? input.metadata.engagementMethod
              : undefined,
        }),
        metadata: input.metadata as Record<string, unknown> | undefined,
        branchId: updated.branchId ?? null,
      });
    }

    // Emit real-time event
    this.events.emitOrderStatusChange({
      orderId: order.id,
      oldStatus: currentStatus,
      newStatus,
      assignedCsId: updated.assignedCsId,
      mediaBuyerId: updated.mediaBuyerId,
      logisticsLocationId: updated.logisticsLocationId,
      riderId: updated.riderId,
      branchId: updated.branchId ?? null,
      servicingBranchId: updated.servicingBranchId ?? null,
    });

    // Marketing automation: fire EVENT rules for this status transition. This is
    // a NON-FROZEN path (status change, not intake), so it's safe to hook. Uses
    // the module-singleton (set at boot) to avoid an orders↔automation import
    // cycle; fire-and-forget so a marketing failure never breaks the order flow.
    void emitOrderAutomationEvents({
      orderId: order.id,
      newStatus,
      customerPhoneHash: order.customerPhoneHash ?? updated.customerPhoneHash ?? null,
      branchId: updated.branchId ?? null,
    });

    // Persistent notifications for logistics flow
    if (newStatus === 'AGENT_ASSIGNED' && updated.logisticsLocationId) {
      this.notifications.enqueueCreateForLocation(updated.logisticsLocationId, {
        type: 'order:allocated',
        title: 'Agent-assigned order at your location',
        body: 'An order was assigned for delivery here. Ready to dispatch.',
        data: { orderId: order.id },
      });
    }
    if (newStatus === 'DISPATCHED' && updated.riderId) {
      this.notifications.enqueueCreate({
        userId: updated.riderId,
        type: 'delivery:assigned',
        title: 'Delivery assigned to you',
        body: 'A delivery has been assigned to you. Please pick up and deliver.',
        data: { orderId: order.id },
      });
    }

    // Notify HoCS and the assigned CS closer when an order is retracked
    if (isRetrack) {
      const orderLabel = formatOrderNumber(
        updated.orderNumber,
        await this.resolveOrderPrefix(updated),
      );
      const actorName = await this.resolveUserNameById(actor.id).catch(() => null) ?? 'Someone';
      const categoryLabel = retrackCategoryLabel(input.metadata?.retrackCategory);
      const categorySuffix = categoryLabel ? ` Reason: ${categoryLabel}.` : '';
      const retrackBody = `${actorName} retracked order ${orderLabel} from ${currentStatus} to ${newStatus}.${categorySuffix}`;
      const retrackData = {
        orderId: order.id,
        orderNumber: updated.orderNumber,
        fromStatus: currentStatus,
        toStatus: newStatus,
        retrackCategory: input.metadata?.retrackCategory ?? null,
      };

      this.notifications.enqueueCreateForRole('HEAD_OF_CS', {
        type: 'order:retracked',
        title: `Order retracked: ${orderLabel}`,
        body: retrackBody,
        data: retrackData,
      });

      // Notify the assigned CS closer so they know the order is back in their queue
      if (updated.assignedCsId && updated.assignedCsId !== actor.id) {
        this.notifications.enqueueCreate({
          userId: updated.assignedCsId,
          type: 'order:retracked',
          title: `Order retracked: ${orderLabel}`,
          body: `${orderLabel} was moved back to ${newStatus}.${categorySuffix} Please review.`,
          data: retrackData,
        });
      }
    }

    const { customerPhone: transitionPhone, ...updatedSafe } = updated;
    return {
      ...updatedSafe,
      customerPhoneDisplay: formatOrderCustomerPhoneDisplay(transitionPhone, updated.customerPhoneHash, updated.currencyCode),
      allowedTransitions: getAllowedNextStatuses(newStatus),
    };
  }

  /**
   * Update order details (address, items, notes).
   * The temporal table automatically preserves old values.
   */
  async update(input: UpdateOrderInput, actor: SessionUser) {
    const existingRows = await this.db
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, input.orderId), isNull(schema.orders.deletedAt)))
      .limit(1);

    const order = existingRows[0];
    if (!order) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }

    if (input.items !== undefined) {
      // Items may be adjusted at any status before delivery.
      const blockedStatuses = ['DELIVERED', 'REMITTED'];
      if (blockedStatuses.includes(order.status)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Order items cannot be adjusted after delivery.',
        });
      }
    }

    // 3PL operators (e.g. TPL_MANAGER who hold `orders.delivery.confirm` but no
    // generic update capability) may update preferred delivery date, optional
    // delivery fee/discount, and required receipt (Resolve order). They bypass
    // the generic update gate via the narrow shape below.
    const actorPerms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const isLogisticsResolveOnly =
      actor.role !== 'SUPER_ADMIN' &&
      actorPerms.includes(canonicalPermissionCode('orders.delivery.confirm')) &&
      !actorPerms.includes(canonicalPermissionCode('orders.update.any_branch')) &&
      !actorPerms.includes(canonicalPermissionCode('cs.scope.global')) &&
      !actorPerms.includes(canonicalPermissionCode('logistics.scope.global')) &&
      !actorPerms.includes(canonicalPermissionCode('branches.manage'));

    let workingInput: UpdateOrderInput = isLogisticsResolveOnly
      ? {
          orderId: input.orderId,
          preferredDeliveryDate: input.preferredDeliveryDate,
          deliveryFeeAddOn: input.deliveryFeeAddOn,
          deliveryDiscountAmount: input.deliveryDiscountAmount,
          resolveReceiptUrl: input.resolveReceiptUrl,
        }
      : input;

    if (!isLogisticsResolveOnly) {
      await this.assertActorMayUpdateOrder(actor, {
        branchId: order.branchId ?? null,
        assignedCsId: order.assignedCsId ?? null,
        status: order.status,
      });
    }

    if (!isLogisticsResolveOnly && workingInput.items) {
      const mayPrice = await this.canActorEditOrderLinePrices(actor, {
        branchId: order.branchId ?? null,
        assignedCsId: order.assignedCsId ?? null,
      });
      if (!mayPrice) {
        // CEO directive 2026-06-10: CS closers cannot directly edit items at
        // all — price, product, quantity, or offer changes must ALL go through
        // requestLinePriceChangeApproval. Reject the direct update outright.
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Item changes require approval. Use "Submit change for approval" instead of saving directly.',
        });
      }
    } else if (
      !isLogisticsResolveOnly &&
      workingInput.totalAmount !== undefined &&
      workingInput.items === undefined
    ) {
      const mayPrice = await this.canActorEditOrderLinePrices(actor, {
        branchId: order.branchId ?? null,
        assignedCsId: order.assignedCsId ?? null,
      });
      if (!mayPrice) {
        const { totalAmount: _ignored, ...rest } = workingInput;
        workingInput = rest;
      }
    }

    const updateFields: Record<string, unknown> = { updatedAt: new Date() };
    if (workingInput.customerAddress !== undefined) updateFields['customerAddress'] = workingInput.customerAddress;
    if (workingInput.deliveryAddress !== undefined) updateFields['deliveryAddress'] = workingInput.deliveryAddress;
    if (workingInput.deliveryNotes !== undefined) updateFields['deliveryNotes'] = workingInput.deliveryNotes;
    if (workingInput.deliveryState !== undefined) updateFields['deliveryState'] = workingInput.deliveryState;
    if (workingInput.customerGender !== undefined) updateFields['customerGender'] = workingInput.customerGender;
    if (workingInput.preferredDeliveryDate !== undefined) updateFields['preferredDeliveryDate'] = workingInput.preferredDeliveryDate;
    if (workingInput.customFields !== undefined) updateFields['customFields'] = workingInput.customFields;

    // Delivery fee add-on (Resolve order / TPL)
    if (workingInput.deliveryFeeAddOn !== undefined) {
      const addOn = Number(workingInput.deliveryFeeAddOn);
      if (!Number.isNaN(addOn) && addOn >= 0) {
        const current = parseFloat(String(order.deliveryFee ?? 0)) || 0;
        updateFields['deliveryFee'] = sql`${current + addOn}::numeric`;
      }
    }
    // Delivery discount (Resolve order / TPL) — reduces total and stores amount
    if (workingInput.deliveryDiscountAmount !== undefined) {
      const discount = Number(workingInput.deliveryDiscountAmount);
      if (!Number.isNaN(discount) && discount >= 0) {
        const currentTotal = parseFloat(String(order.totalAmount ?? 0)) || 0;
        const newTotal = Math.max(0, currentTotal - discount);
        updateFields['totalAmount'] = sql`${newTotal}::numeric`;
        updateFields['deliveryDiscountAmount'] = sql`${discount}::numeric`;
      }
    }
    // Resolve order receipt (required when TPL resolves)
    if (workingInput.resolveReceiptUrl !== undefined) {
      updateFields['resolveReceiptUrl'] = workingInput.resolveReceiptUrl.trim();
    }
    if (workingInput.paymentMethod !== undefined) updateFields['paymentMethod'] = workingInput.paymentMethod;
    if (workingInput.customerEmail !== undefined) updateFields['customerEmail'] = workingInput.customerEmail;
    if (workingInput.totalAmount !== undefined) updateFields['totalAmount'] = sql`${workingInput.totalAmount}::numeric`;
    if (workingInput.items !== undefined) updateFields['items'] = workingInput.items;

    // NOTE: a price edit no longer auto-clears the retrack hold. The hold is now a
    // general retrack hold (any category) and is cleared ONLY by the explicit
    // "Resolve retrack" action — see resolveRetrack(). This lets CS/HoCS confirm the
    // specific problem (price, quantity, agent, duplicate, not-delivered) is fixed
    // before the order can be re-delivered, rather than assuming any edit fixed it.

    const updated = await withActor(this.db, actor, async (tx) => {
      const updatedRows = await tx
        .update(schema.orders)
        .set(updateFields)
        .where(eq(schema.orders.id, input.orderId))
        .returning();

      const row = updatedRows[0];
      if (!row) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to update order' });
      }

      if (workingInput.items) {
        // Post-allocation edits must keep the 3PL reservation in sync with
        // the lines: release against the OLD lines, replace, re-reserve the
        // NEW lines. All in this one tx — if the new quantities don't fit in
        // free stock, the re-reserve throws and the edit rolls back whole.
        const RESERVED_STATUSES = ['AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT'];
        // An order whose reservation was already released (N days with
        // logistics, migration 0362) holds nothing: no release, no re-reserve.
        const syncReservation =
          RESERVED_STATUSES.includes(order.status) &&
          !!order.logisticsLocationId &&
          !order.reservationReleasedAt;
        if (syncReservation) {
          await this.inventoryService.releaseOrderReservationInTx(
            tx,
            input.orderId,
            order.logisticsLocationId!,
          );
        }

        const deletedItems = await tx
          .delete(schema.orderItems)
          .where(eq(schema.orderItems.orderId, input.orderId))
          .returning({ id: schema.orderItems.id });
        this.logger.log(`orders.update: deleted ${deletedItems.length} existing items for ${input.orderId}`);

        await tx.insert(schema.orderItems).values(
          workingInput.items.map((item) => ({
            orderId: input.orderId,
            productId: item.productId,
            quantity: item.quantity,
            unitPrice: sql`${item.unitPrice}::numeric`,
            ...(item.offerLabel != null && item.offerLabel !== ''
              ? { offerLabel: item.offerLabel }
              : {}),
          })),
        );
        this.logger.log(`orders.update: inserted ${workingInput.items.length} new items for ${input.orderId}`);

        if (syncReservation) {
          await this.inventoryService.reserveOrderStockInTx(
            tx,
            input.orderId,
            order.logisticsLocationId!,
            actor.id,
          );
        }
      }
      return row;
    });

    const actorName = actor.name ?? 'Sales closer';
    if (
      workingInput.customerAddress !== undefined ||
      workingInput.deliveryAddress !== undefined ||
      workingInput.deliveryNotes !== undefined ||
      workingInput.deliveryState !== undefined ||
      workingInput.preferredDeliveryDate !== undefined ||
      workingInput.customFields !== undefined
    ) {
      // Build a more descriptive message when the delivery date changes.
      let description = `Delivery details updated by ${actorName}`;
      if (workingInput.preferredDeliveryDate !== undefined) {
        const oldDate = order.preferredDeliveryDate
          ? new Date(order.preferredDeliveryDate).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })
          : 'not set';
        const newDate = workingInput.preferredDeliveryDate
          ? new Date(workingInput.preferredDeliveryDate).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })
          : 'removed';
        description = `Delivery date changed from ${oldDate} to ${newDate} by ${actorName}`;
      }
      void this.writeTimelineEvent({
        orderId: input.orderId,
        eventType: 'ADDRESS_UPDATED',
        actorId: actor.id,
        actorName: actor.name ?? null,
        description,
        branchId: updated.branchId ?? null,
      });
    }
    if (workingInput.items !== undefined) {
      const oldQty = Array.isArray(order.items)
        ? order.items.reduce((sum: number, item: unknown) => {
            if (item && typeof item === 'object' && 'quantity' in item) {
              const qty = Number((item as { quantity?: unknown }).quantity);
              return Number.isNaN(qty) ? sum : sum + qty;
            }
            return sum;
          }, 0)
        : 0;
      const newQty = workingInput.items.reduce(
        (sum, item) => sum + item.quantity,
        0,
      );
      // Say what actually changed: a price-only change used to read "quantity updated from 1 to 1".
      const changes: string[] = [];
      if (oldQty !== newQty) changes.push(`quantity ${oldQty} to ${newQty}`);
      const oldTotal = Number(order.totalAmount);
      const newTotal = Number(updated.totalAmount);
      if (Number.isFinite(oldTotal) && Number.isFinite(newTotal) && Math.abs(oldTotal - newTotal) > 0.005) {
        const sym = symbolForCurrencyCode(updated.currencyCode ?? order.currencyCode ?? 'NGN');
        changes.push(`total ${sym}${oldTotal.toLocaleString('en-NG')} to ${sym}${newTotal.toLocaleString('en-NG')}`);
      }
      void this.writeTimelineEvent({
        orderId: input.orderId,
        eventType: 'QUANTITY_UPDATED',
        actorId: actor.id,
        actorName: actor.name ?? null,
        description: changes.length
          ? `Order items updated (${changes.join(', ')}) by ${actorName}`
          : `Order items updated by ${actorName}`,
        branchId: updated.branchId ?? null,
      });
      // Items changed → the cached order-detail payload is now stale. Invalidate it
      // so subsequent getById() reads see the committed items. Without this, a
      // follow-up getById (e.g. the price-change approval handler) returns the
      // pre-edit items and can clobber the freshly-synced invoice (YNS-77587).
      await this.cache.del(OrdersService.ORDER_DETAIL_CACHE_KEY(input.orderId)).catch(() => {});
      // Sync invoice line items + total after item adjustment
      try {
        const freshItems = await this.db
          .select({ quantity: schema.orderItems.quantity, unitPrice: schema.orderItems.unitPrice, productName: schema.products.name })
          .from(schema.orderItems)
          .leftJoin(schema.products, eq(schema.products.id, schema.orderItems.productId))
          .where(eq(schema.orderItems.orderId, input.orderId));
        const { getFinanceService } = await import('../trpc/routers/finance.router');
        await getFinanceService().updateInvoiceLineItems({
          orderId: input.orderId,
          orderItems: freshItems.map((it) => ({ quantity: it.quantity, unitPrice: String(it.unitPrice), productName: it.productName })),
          actorId: actor.id,
        });
      } catch { /* invoice sync is best-effort */ }
      // Items edited to a valid offer clear "Check price" automatically.
      if (order.offerCheck) await this.autoClearOfferCheckIfMatched(input.orderId, actor);
    }

    const { customerPhone: updatedPhone, ...updatedForResponse } = updated;
    return {
      ...updatedForResponse,
      customerPhoneDisplay: formatOrderCustomerPhoneDisplay(updatedPhone, updated.customerPhoneHash, updated.currencyCode),
    };
  }

  /**
   * Finance refunds an online payment in full through Paystack (owner
   * 2026-12-08). Only an order Paystack confirmed as paid; the order then counts
   * as unpaid again (cash on delivery) and the refund is on its timeline.
   */
  async refundOnlinePayment(orderId: string, actor: SessionUser): Promise<{ success: true; message: string }> {
    if (!isAdminLevel(actor) && !hasFinanceWriteAccess(actor)) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Only Finance can refund an online payment.' });
    }
    const [order] = await this.db
      .select({
        paymentStatus: schema.orders.paymentStatus,
        paymentReference: schema.orders.paymentReference,
        branchId: schema.orders.branchId,
        status: schema.orders.status,
      })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    if (order.paymentStatus !== PAID_ONLINE || !order.paymentReference) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Only an order paid online can be refunded.' });
    }
    // Refund only before delivery (owner 2026-12-08): a delivered or remitted
    // order would stay counted as sold / remitted with the money gone. After
    // delivery a refund goes through the returns process.
    if (order.status === 'DELIVERED' || order.status === 'REMITTED') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'This order was already delivered. Handle the refund through a return, not here.',
      });
    }
    const refund = await this.paystackService.refundTransaction(order.paymentReference);
    if (!refund.ok) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: `Paystack did not accept the refund: ${refund.message}` });
    }
    await withActor(this.db, actor, async (tx) => {
      await tx
        .update(schema.orders)
        .set({ paymentStatus: REFUNDED_ONLINE, updatedAt: new Date() })
        .where(and(eq(schema.orders.id, orderId), eq(schema.orders.paymentStatus, PAID_ONLINE)));
    });
    void this.writeTimelineEvent({
      orderId,
      eventType: 'PAYMENT_REFUNDED',
      actorId: actor.id,
      actorName: actor.name ?? null,
      description: 'Online payment refunded in full through Paystack. The order is unpaid again: collect cash if it still goes out.',
      metadata: { paymentReference: order.paymentReference },
      branchId: order.branchId ?? null,
    });
    return { success: true, message: 'Refund sent to Paystack. The customer gets the money back in a few working days.' };
  }

  /**
   * Second check before finance settles a paid-online order: ask Paystack again
   * that this reference is a successful naira payment of exactly the order total.
   * Throws PaystackUnavailableError when Paystack cannot answer.
   */
  async recheckOnlinePayment(reference: string, totalAmount: string | number | null): Promise<boolean> {
    if (!this.paystackService.isConfigured()) return false;
    const verified = await this.paystackService.verifyTransaction(reference);
    if (!verified || verified.status !== 'success' || verified.currency !== PAYSTACK_CURRENCY) return false;
    return paysOrderTotal(verified.amount, Math.round(Number(totalAmount ?? 0) * 100));
  }

  /**
   * A Paystack payment that could not be put on an order. The money is real, so
   * it is logged and finance is told; it is never dropped silently.
   */
  private alertUnrecordedPayment(reference: string, why: string, paidKobo: number): void {
    this.logger.error({ reference, paidKobo, why }, 'Paystack payment received but not recorded on an order');
    this.notifications.enqueueCreateForRole('FINANCE_OFFICER', {
      type: 'payment:unrecorded',
      title: 'Online payment not recorded',
      body: `A Paystack payment of ₦${(paidKobo / 100).toLocaleString('en-NG')} (reference ${reference}) was received but not recorded on an order: ${why}. Check it in Paystack and refund or match it.`,
      data: { paymentReference: reference },
    });
  }

  /**
   * Verify Paystack transaction by reference and mark order as PAID.
   * If reference was from preparePaystackOrder (payment-first), creates the order from Redis payload then deletes the key.
   * If order already existed (legacy flow), updates payment_status to PAID. Idempotent.
   */
  async completePaymentByReference(reference: string): Promise<{ orderId: string; success: boolean } | null> {
    if (!this.paystackService.isConfigured()) return null;
    const verified = await this.paystackService.verifyTransaction(reference);
    if (!verified || verified.status !== 'success') return null;
    // Pay online is naira only: a payment in any other currency is never
    // recorded against an order (the amounts would not compare).
    if (verified.currency !== PAYSTACK_CURRENCY) {
      this.alertUnrecordedPayment(reference, `it was paid in ${verified.currency}, not naira`, verified.amount);
      return null;
    }

    // Payment-first flow: create order from pending payload stored in Redis
    const pendingKey = PENDING_PAYMENT_PREFIX + reference;
    const pendingRaw = await this.redis.get(pendingKey);
    if (pendingRaw) {
      let payload: CreateOrderInput & { cartId?: string };
      try {
        payload = JSON.parse(pendingRaw) as CreateOrderInput & { cartId?: string };
      } catch {
        await this.redis.del(pendingKey);
        return null;
      }
      // Derive order amount from payload (totalAmount or sum of items) for verification
      let orderAmountKobo = Math.round((parseFloat(String(payload.totalAmount ?? 0)) || 0) * 100);
      if (orderAmountKobo <= 0 && payload.items?.length) {
        // unitPrice is the offer/line total — sum directly without multiplying by quantity
        const sum = payload.items.reduce(
          (acc, item) => acc + (parseFloat(String(item.unitPrice)) || 0),
          0,
        );
        orderAmountKobo = Math.round(sum * 100);
      }
      if (!paysOrderTotal(verified.amount, orderAmountKobo)) {
        // Paid, but not the amount the customer was quoted: no order is created
        // automatically. Finance is told so the money is never silently lost.
        this.alertUnrecordedPayment(reference, `the amount paid does not match the order (expected ${orderAmountKobo} kobo)`, verified.amount);
        return null;
      }
      const actorId = EDGE_FORM_ACTOR_ID;

      const { cartId, ...orderInput } = payload;
      // MARKETING branch — attribution. Set once, never changes.
      const paystackBranchId = await this.resolveBranchIdForNewOrder({
        campaignId: orderInput.campaignId ?? null,
        mediaBuyerId: orderInput.mediaBuyerId ?? null,
        fallbackBranchId: null,
      });

      // CS SERVICING branch — routing may service the order elsewhere, but must
      // NEVER overwrite the marketing `branchId` (migration 0150).
      let paystackServicingBranchId = paystackBranchId;
      if (paystackBranchId) {
        const primaryProductId = orderInput.items?.[0]?.productId ?? null;
        // Paystack is NGN-only (online pay is out of the multi-currency scope),
        // so route explicitly as NGN. This matches the edge-form create path so
        // an explicit NGN routing rule applies to Paystack orders too (not only
        // country-agnostic rules).
        const servicingBranch = await this.csOrderRouting.resolveServicingBranchForProduct(
          paystackBranchId,
          primaryProductId,
          'NGN',
        );
        if (servicingBranch) {
          paystackServicingBranchId = servicingBranch;
        }
      }

      // Online-pay orders skip create(), so run the offer/price check here too.
      // Flag only (the customer has paid): CS checks the price before CONFIRMED.
      const paidOfferCheck = orderInput.campaignId ? await this.checkEdgeFormLineItems(orderInput) : null;

      const order = await withActor(this.db, { id: actorId }, async (tx) => {
        // Paystack's redirect and its webhook arrive at the same moment: both
        // run this. The lock makes them take turns, and the second finds the
        // order the first created (one payment, one order).
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`paystack:${reference}`}))`);
        const [existing] = await tx
          .select({ id: schema.orders.id })
          .from(schema.orders)
          .where(eq(schema.orders.paymentReference, reference))
          .limit(1);
        if (existing) return { ...existing, alreadyCreated: true as const };
        const rows = await tx
          .insert(schema.orders)
          .values({
            offerCheck: paidOfferCheck?.code ?? null,
            campaignId: orderInput.campaignId ?? null,
            mediaBuyerId: orderInput.mediaBuyerId ?? null,
            branchId: paystackBranchId ?? null,
            servicingBranchId: paystackServicingBranchId ?? null,
            customerName: orderInput.customerName,
            customerPhoneHash: orderInput.customerPhoneHash,
            customerPhone: orderInput.customerPhone ?? null,
            customerAddress: orderInput.customerAddress ?? null,
            deliveryAddress: orderInput.deliveryAddress ?? null,
            deliveryNotes: orderInput.deliveryNotes ?? null,
            deliveryState: orderInput.deliveryState ?? null,
            customerGender: orderInput.customerGender ?? null,
            preferredDeliveryDate: orderInput.preferredDeliveryDate ?? null,
            customerEmail: orderInput.customerEmail ?? null,
            paymentMethod: 'PAY_ONLINE',
            paymentStatus: 'PAID',
            paymentReference: reference,
            paymentProvider: 'PAYSTACK',
            items: orderInput.items,
            totalAmount: orderInput.totalAmount != null ? sql`${orderInput.totalAmount}::numeric` : null,
            status: 'UNPROCESSED',
          })
          .returning();

        const created = rows[0];
        if (!created) return null;

        if (orderInput.items.length > 0) {
          await tx.insert(schema.orderItems).values(
            orderInput.items.map((item) => ({
              orderId: created.id,
              productId: item.productId,
              quantity: item.quantity,
              unitPrice: sql`${item.unitPrice}::numeric`,
              offerLabel: item.offerLabel ?? null,
            })),
          );
        }
        return created;
      });

      if (!order) {
        return null;
      }
      if ('alreadyCreated' in order) {
        return { orderId: order.id, success: true };
      }

      if (paidOfferCheck) {
        void this.writeTimelineEvent({
          orderId: order.id,
          eventType: 'OFFER_CHECK_FLAGGED',
          actorId: null,
          actorName: 'System',
          description: `Check price before confirming (paid online). ${paidOfferCheck.detail}`,
          metadata: { reason: 'OFFER_CHECK', offerCheck: paidOfferCheck.code, paidOnline: true },
          branchId: order.branchId ?? null,
        });
      }

      await this.redis.del(pendingKey);

      this.events.emitNewOrder({
        orderId: order.id,
        productName: 'Order created',
        branchId: order.branchId ?? null,
        servicingBranchId: paystackServicingBranchId ?? null,
        mediaBuyerId: order.mediaBuyerId ?? null,
      });
      const orderLabelPay = formatOrderNumber(
        order.orderNumber,
        await this.resolveOrderPrefix(order),
      );
      const customerLabelPay = (order.customerName ?? '').trim() || 'A customer';
      const campaignNamePay = order.campaignId
        ? (
            await this.db
              .select({ name: schema.campaigns.name })
              .from(schema.campaigns)
              .where(eq(schema.campaigns.id, order.campaignId))
              .limit(1)
          )[0]?.name ?? null
        : null;

      this.notifications.enqueueCreateForRole('HEAD_OF_CS', {
        type: 'order:new',
        title: `New order ${orderLabelPay}`,
        body: `${customerLabelPay} placed an order${campaignNamePay ? ` via ${campaignNamePay}` : ''}.`,
        data: { orderId: order.id, orderNumber: order.orderNumber, customerName: customerLabelPay },
      });
      this.notifications.enqueueCreateForRole('HEAD_OF_MARKETING', {
        type: 'order:new',
        title: `New order ${orderLabelPay}`,
        body: `${customerLabelPay} placed an order${campaignNamePay ? ` via ${campaignNamePay}` : ''}.`,
        data: { orderId: order.id, orderNumber: order.orderNumber, customerName: customerLabelPay },
      });
      if (order.mediaBuyerId) {
        const bodyPay = campaignNamePay
          ? `${customerLabelPay} just placed an order via ${campaignNamePay}.`
          : `${customerLabelPay} just placed an order from your campaign.`;
        this.notifications.enqueueCreate({
          userId: order.mediaBuyerId,
          type: 'order:new_campaign',
          title: `New order ${orderLabelPay}`,
          body: bodyPay,
          data: { orderId: order.id, orderNumber: order.orderNumber, campaignId: order.campaignId ?? null, campaignName: campaignNamePay, customerName: customerLabelPay },
        });
      }
      const mediaBuyerNamePay = order.mediaBuyerId
        ? await this.resolveUserNameById(order.mediaBuyerId)
        : null;
      const mbSuffixPay = mediaBuyerNamePay
        ? ` — attributed to media buyer ${mediaBuyerNamePay}`
        : '';
      this.autoDispatchToCS(order.id).catch(() => {});
      void this.writeTimelineEvent({
        orderId: order.id,
        eventType: 'ORDER_RECEIVED',
        actorId: actorId,
        actorName: 'Edge form',
        description: `Order received from sales form${mbSuffixPay}`,
        metadata:
          mediaBuyerNamePay && order.mediaBuyerId
            ? { mediaBuyerId: order.mediaBuyerId, mediaBuyerName: mediaBuyerNamePay }
            : undefined,
        branchId: order.branchId ?? null,
      });
      void this.writeTimelineEvent({
        orderId: order.id,
        eventType: 'PAYMENT_RECEIVED',
        actorId: actorId,
        actorName: 'Paystack',
        description: 'Online payment received',
        metadata: { paymentReference: reference },
        branchId: order.branchId ?? null,
      });
      if (cartId) {
        this.cartService.convert(cartId, order.id, actorId).catch(() => {});
      }

      return { orderId: order.id, success: true };
    }

    // Order-first flow (every Pay online order since 2026-12-08): the order was
    // created at submit with payment_reference order-<id>.
    let orderId: string | null = null;
    const byRef = await this.db
      .select({ id: schema.orders.id })
      .from(schema.orders)
      .where(eq(schema.orders.paymentReference, reference))
      .limit(1);
    if (byRef[0]) orderId = byRef[0].id;
    else if (/^order-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference)) {
      // The reference was not saved on the order (the save after Paystack
      // failed): match by id, but only an order that started a Paystack payment.
      const id = reference.slice(6);
      const byId = await this.db
        .select({ id: schema.orders.id })
        .from(schema.orders)
        .where(and(eq(schema.orders.id, id), eq(schema.orders.paymentProvider, 'PAYSTACK')))
        .limit(1);
      if (byId[0]) orderId = byId[0].id;
    }
    if (!orderId) {
      this.alertUnrecordedPayment(reference, 'no order uses this payment reference', verified.amount);
      return null;
    }

    const orderRow = await this.db
      .select({
        totalAmount: schema.orders.totalAmount,
        paymentStatus: schema.orders.paymentStatus,
        branchId: schema.orders.branchId,
        status: schema.orders.status,
        currencyCode: schema.orders.currencyCode,
      })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    const order = orderRow[0];
    if (!order) return null;
    if (order.paymentStatus === PAID_ONLINE) return { orderId, success: true };
    // Refunded: the payment still verifies as a success at Paystack, but it was
    // given back. Never flip it to paid again (webhook retry, old callback link).
    if (order.paymentStatus === REFUNDED_ONLINE) return { orderId, success: true };
    // A naira payment is never compared with, or recorded on, a non-naira order.
    if ((order.currencyCode ?? PAYSTACK_CURRENCY).toUpperCase() !== PAYSTACK_CURRENCY) {
      this.alertUnrecordedPayment(reference, `the order is in ${order.currencyCode}, not naira`, verified.amount);
      return null;
    }

    const naira = (kobo: number) => `₦${(kobo / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
    const orderAmountKobo = Math.round((parseFloat(String(order.totalAmount ?? 0)) || 0) * 100);
    if (!paysOrderTotal(verified.amount, orderAmountKobo)) {
      // The money arrived but does not match the order (the total was changed
      // after the link was sent). Never lost: it is recorded on the timeline and
      // finance is told, once per payment (redirect, webhook and retries all land
      // here). The order is NOT marked paid, so cash is still collected until
      // finance settles the difference.
      const [already] = await this.db
        .select({ id: schema.orderTimelineEvents.id })
        .from(schema.orderTimelineEvents)
        .where(
          and(
            eq(schema.orderTimelineEvents.orderId, orderId),
            sql`${schema.orderTimelineEvents.metadata}->>'paymentReference' = ${reference}`,
            sql`${schema.orderTimelineEvents.metadata}->>'mismatch' = 'true'`,
          ),
        )
        .limit(1);
      if (already) return { orderId, success: true };
      // Atomic claim: the redirect and the webhook can both pass the check above.
      const claimed = await this.redis.set(`paystack:mismatch:${reference}`, '1', 'EX', 7 * 24 * 3600, 'NX');
      if (claimed !== 'OK') return { orderId, success: true };
      await this.writeTimelineEvent({
        orderId,
        eventType: 'PAYMENT_RECEIVED',
        actorId: null,
        actorName: 'Paystack',
        description: `${naira(verified.amount)} received online, but the order total is ${naira(orderAmountKobo)}. Not marked paid: finance must check before delivery.`,
        metadata: { paymentReference: reference, paidKobo: verified.amount, orderTotalKobo: orderAmountKobo, mismatch: true },
        branchId: order.branchId ?? null,
      });
      this.notifications.enqueueCreateForRole('FINANCE_OFFICER', {
        type: 'payment:amount_mismatch',
        title: 'Online payment does not match the order',
        body: `${naira(verified.amount)} was paid online, but the order total is ${naira(orderAmountKobo)}. Check it before delivery.`,
        data: { orderId },
      });
      return { orderId, success: true };
    }

    // Conditional update: the redirect and the webhook both get here; only the
    // first one flips the order and writes the timeline event.
    // SYSTEM_ACTOR_ID: the audit actor must be a user id (the old 'SYSTEM_PAYSTACK'
    // string failed the uuid cast, so a payment was never saved).
    const flipped = await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) =>
      tx
        .update(schema.orders)
        .set({ paymentStatus: PAID_ONLINE, paymentMethod: 'PAY_ONLINE', updatedAt: new Date() })
        // Only from "not paid yet": never re-flips PAID, and never REFUNDED.
        .where(and(eq(schema.orders.id, orderId), sql`(${schema.orders.paymentStatus} IS NULL OR ${schema.orders.paymentStatus} = 'PENDING')`))
        .returning({ id: schema.orders.id }),
    );
    if (flipped.length === 0) return { orderId, success: true };

    // Paid after the delivery or after the order was deleted: the customer may
    // have paid twice (cash too), or paid for an order we are not sending.
    const late = ['DELIVERED', 'REMITTED', 'DELETED', 'CANCELLED', 'RETURNED'].includes(String(order.status));
    void this.writeTimelineEvent({
      orderId,
      eventType: 'PAYMENT_RECEIVED',
      actorId: null,
      actorName: 'Paystack',
      description: late
        ? `Online payment received after the order was ${String(order.status).toLowerCase()}. Finance: check for a double payment or refund it.`
        : 'Online payment received. Do not collect cash on delivery.',
      metadata: {
        paymentReference: reference,
        paidKobo: verified.amount,
        orderTotalKobo: orderAmountKobo,
        // Paystack's charge, paid by the customer on top of the order total.
        customerFeeKobo: Math.max(0, verified.amount - orderAmountKobo),
        ...(late ? { receivedAfterStatus: order.status } : {}),
      },
      branchId: order.branchId ?? null,
    });
    if (late) {
      this.notifications.enqueueCreateForRole('FINANCE_OFFICER', {
        type: 'payment:late',
        title: 'Online payment after delivery or deletion',
        body: `An online payment arrived for an order that is already ${String(order.status).toLowerCase()}. Check for a double payment or refund it.`,
        data: { orderId },
      });
    }
    return { orderId, success: true };
  }

  /**
   * After a manual assignment: which closers were given orders in a currency
   * they hold no country grant for in that order's company?
   *
   * The closer still sees those orders on My Orders (see
   * `currencyScopeForCloserSelfQuery` in orders.router), but every other
   * country-scoped page of theirs leaves them out, so whoever assigned should
   * fix the closer's country access. Mirrors the session rule in trpc/context:
   * no grant at all in a company = base currency (NGN) only; countries.view_all
   * sees everything. Read-only, never blocks the assignment: returns a message
   * or null, and swallows its own errors.
   */
  async closerCountryAccessWarning(orderIds: string[]): Promise<string | null> {
    if (orderIds.length === 0) return null;
    try {
      const ids = sql.join(orderIds.map((id) => sql`${id}::uuid`), sql`, `);
      const result = await this.db.execute(sql`
        SELECT u.name AS closer_name,
               bg.name AS company_name,
               upper(coalesce(o.currency_code, 'NGN')) AS currency_code,
               count(*)::int AS orders
        FROM orders o
        JOIN users u ON u.id = o.assigned_cs_id
        JOIN branches sb ON sb.id = o.servicing_branch_id
        JOIN branch_groups bg ON bg.id = sb.group_id
        WHERE o.id IN (${ids})
          AND u.role = 'CS_CLOSER'
          AND NOT EXISTS (
            SELECT 1 FROM user_permissions up
            JOIN permissions p ON p.id = up.permission_id
            WHERE up.user_id = u.id AND up.granted AND p.code = 'countries.view_all'
          )
          AND NOT EXISTS (
            SELECT 1 FROM user_countries uc
            WHERE uc.user_id = u.id AND uc.group_id = sb.group_id
              AND uc.currency_code = upper(coalesce(o.currency_code, 'NGN'))
          )
          AND NOT (
            upper(coalesce(o.currency_code, 'NGN')) = 'NGN'
            AND NOT EXISTS (
              SELECT 1 FROM user_countries uc2
              WHERE uc2.user_id = u.id AND uc2.group_id = sb.group_id
            )
          )
        GROUP BY 1, 2, 3
        ORDER BY 1, 2, 3
      `);
      type GapRow = { closer_name: string; company_name: string; currency_code: string; orders: number };
      const rows: GapRow[] = Array.isArray(result)
        ? (result as unknown as GapRow[])
        : ((result as unknown as { rows?: GapRow[] })?.rows ?? []);
      if (rows.length === 0) return null;
      const parts = rows.map(
        (r) =>
          `${r.closer_name} has no ${r.currency_code} access in ${r.company_name} (${r.orders} order${r.orders === 1 ? '' : 's'})`,
      );
      return `${parts.join('; ')}. They can still see these orders in My Orders. Add the country in their user settings so their other pages count them.`;
    } catch (err) {
      this.logger.warn(
        `closerCountryAccessWarning skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /**
   * Manually assign an order to a Sales closer.
   * Callers with `orders.reassign` (HoCS / Admin), or a branch Sales team supervisor for in-team agents
   * on orders in UNPROCESSED or CS_ASSIGNED (supervisors only).
   */
  async assignToCS(
    orderId: string,
    csCloserId: string,
    actor: SessionUser,
    options?: { reason?: string },
  ) {
    const existingRows = await this.db
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, orderId), isNull(schema.orders.deletedAt)))
      .limit(1);

    if (!existingRows[0]) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }
    const orderRow = existingRows[0];

    // Block assignment of test orders — they should be purged, not worked.
    if (/^test([^a-zA-Z]|$)/i.test(orderRow.customerName?.trim() ?? '')) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Test orders cannot be assigned to closers. Delete them from the Test orders filter instead.',
      });
    }

    const ob = orderRow.branchId;
    if (!ob) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Order has no branch context' });
    }
    await this.assertCanManualAssignToCs(actor, csCloserId, ob, orderRow.status);

    const isLateStageTransfer = !OrdersService.CS_REASSIGN_PRE_ENGAGEMENT.has(orderRow.status);
    const trimmedReason = options?.reason?.trim() ?? '';

    // Late-stage transfers must carry an audit reason — the CEO directive
    // requires "Absolute Accountability" for any change after engagement.
    if (isLateStageTransfer && trimmedReason.length === 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'A short reason is required when transferring an order at this status.',
      });
    }

    const updated = await withActor(this.db, actor, async (tx) => {
      // Preserve status when this is a late-stage credit-attribution transfer.
      // Resetting a DELIVERED/REMITTED order back to CS_ASSIGNED would corrupt
      // the financial timeline and re-trigger downstream events.
      const patch: Partial<typeof schema.orders.$inferInsert> = {
        assignedCsId: csCloserId,
        updatedAt: new Date(),
      };
      // Pre-engagement reassignment intentionally resets to CS_ASSIGNED.
      // This is NOT a retrack — the closer hasn't confirmed or progressed
      // the order beyond the CS engagement phase, so resetting is safe.
      if (!isLateStageTransfer) {
        patch.status = 'CS_ASSIGNED';
      }
      const updatedRows = await tx
        .update(schema.orders)
        .set(patch)
        .where(eq(schema.orders.id, orderId))
        .returning();

      const row = updatedRows[0];
      if (!row) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to assign order' });
      }
      return row;
    });

    // Notify the assigned agent (real-time + persistent)
    this.events.emitToUser(csCloserId, 'order:assigned', {
      orderId,
      customerName: updated.customerName,
    });
    // Notify cs-all so CS overview (Head of CS) refreshes — servicing branch
    this.events.emitToRoom('cs-all', 'order:assigned', {
      orderId,
      customerName: updated.customerName,
    }, updated.servicingBranchId ?? null);
    // Notify marketing-all so HoM stat strip (Unassigned count) refreshes
    this.events.emitToRoom('marketing-all', 'order:assigned', {
      orderId,
      customerName: updated.customerName,
    }, updated.branchId ?? null);
    this.notifications.enqueueCreate({
      userId: csCloserId,
      type: 'order:assigned',
      title: 'Order assigned to you',
      body: this.formatAssignedOrderBody({
        customerName: updated.customerName,
        totalAmount: updated.totalAmount,
        currencyCode: updated.currencyCode ?? 'NGN',
      }),
      data: {
        orderId,
        customerName: updated.customerName,
        totalAmount: updated.totalAmount,
        assignedBy: actor.name ?? null,
      },
    });

    // Timeline event: manually assigned (or reassigned if a previous owner existed).
    // Late-stage reassignments reuse the existing `ORDER_REASSIGNED` enum value
    // (the timeline_event_type pgEnum doesn't include a dedicated marker, and
    // inserting one without a migration silently fails inside writeTimelineEvent).
    // We differentiate via metadata (`lateStage: true`, `statusAtTransfer`,
    // `reason`) and a distinct description format that the timeline renderer
    // falls through to as plain text — preserving the reason in the visible row.
    const previousCsAgentId = orderRow.assignedCsId;
    const isReassignment = !!previousCsAgentId && previousCsAgentId !== csCloserId;
    const namesNeeded = isReassignment ? [csCloserId, previousCsAgentId!] : [csCloserId];
    const nameRows = await this.db
      .select({ id: schema.users.id, name: schema.users.name })
      .from(schema.users)
      .where(inArray(schema.users.id, namesNeeded));
    const nameById = new Map(nameRows.map((r) => [r.id, r.name]));
    const agentName = nameById.get(csCloserId) ?? null;
    const previousAgentName = previousCsAgentId ? nameById.get(previousCsAgentId) ?? null : null;
    const actorName = actor.name ?? 'Head of CS';

    let description: string;
    if (isLateStageTransfer) {
      // Distinct shape — does NOT match the timeline renderer's
      // `^Reassigned to (.+?) by (.+)$` regex, so it falls back to plain-text
      // rendering and the reason stays visible on the order timeline panel.
      const fromClause = previousAgentName ?? previousCsAgentId
        ? ` from ${previousAgentName ?? previousCsAgentId}`
        : '';
      description = `Closer reassigned${fromClause} to ${agentName ?? csCloserId} by ${actorName} at status ${orderRow.status} — ${trimmedReason}`;
    } else {
      const verb = isReassignment ? 'Reassigned' : 'Assigned';
      const fromClause = isReassignment ? ` from ${previousAgentName ?? previousCsAgentId}` : '';
      description = `${verb} to ${agentName ?? csCloserId}${fromClause} by ${actorName}`;
    }

    const eventType = isReassignment || isLateStageTransfer ? 'ORDER_REASSIGNED' : 'ORDER_MANUALLY_ASSIGNED';
    void this.writeTimelineEvent({
      orderId,
      eventType,
      actorId: actor.id,
      actorName: actor.name ?? null,
      description,
      metadata: {
        csCloserId,
        toAgentId: csCloserId,
        ...(previousCsAgentId ? { fromAgentId: previousCsAgentId } : {}),
        statusAtTransfer: orderRow.status,
        ...(isLateStageTransfer ? { reason: trimmedReason, lateStage: true } : {}),
      },
      branchId: updated.branchId ?? null,
    });

    return updated;
  }

  /**
   * Bulk reassign orders from one agent to another (Hot Swap).
   */
  async bulkReassign(
    orderIds: string[],
    fromAgentId: string,
    toAgentId: string,
    actor: SessionUser,
  ) {
    const updated = await withActor(this.db, actor, async (tx) =>
      tx
        .update(schema.orders)
        .set({
          assignedCsId: toAgentId,
          status: 'CS_ASSIGNED',
          updatedAt: new Date(),
        })
        .where(
          and(
            inArray(schema.orders.id, orderIds),
            eq(schema.orders.assignedCsId, fromAgentId),
          ),
        )
        .returning(),
    );

    // Notify both agents (real-time + persistent)
    this.events.emitToUser(fromAgentId, 'order:reassigned', {
      count: updated.length,
      toAgentId,
    });
    this.events.emitToUser(toAgentId, 'order:assigned_bulk', {
      count: updated.length,
      fromAgentId,
    });
    // Total value of the reassigned batch — gives the receiving rep a sense of priority
    // ("3 orders · ₦45,000" lands harder than "3 order(s) reassigned to you").
    const bulkTotal = updated.reduce((sum, o) => {
      const n = Number(o.totalAmount ?? 0);
      return Number.isFinite(n) ? sum + n : sum;
    }, 0);
    const formattedTotal =
      bulkTotal > 0 ? `₦${Math.round(bulkTotal).toLocaleString('en-NG')}` : null;
    const noun = updated.length === 1 ? 'order' : 'orders';

    this.notifications.enqueueCreate({
      userId: fromAgentId,
      type: 'order:reassigned',
      title: 'Orders reassigned',
      body: `${updated.length} ${noun}${formattedTotal ? ` (${formattedTotal})` : ''} moved off your queue.`,
      data: { count: updated.length, toAgentId },
    });
    this.notifications.enqueueCreate({
      userId: toAgentId,
      type: 'order:assigned_bulk',
      title: 'Orders assigned to you',
      body: `${updated.length} ${noun}${formattedTotal ? ` · ${formattedTotal}` : ''} added to your queue — tap to start calling.`,
      data: { count: updated.length, fromAgentId, orderIds: updated.map((o) => o.id) },
    });

    // Notify cs-all so CS overview refreshes
    this.events.emitToRoom('cs-all', 'order:reassigned', {
      count: updated.length,
      fromAgentId,
      toAgentId,
    }, actor.currentBranchId ?? null);
    this.events.emitToRoom('cs-all', 'order:assigned_bulk', {
      count: updated.length,
      fromAgentId,
      toAgentId,
    }, actor.currentBranchId ?? null);
    const toNameRow = await this.db
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, toAgentId))
      .limit(1);
    const toAgentName = toNameRow[0]?.name ?? toAgentId;
    for (const changed of updated) {
      void this.writeTimelineEvent({
        orderId: changed.id,
        eventType: 'ORDER_REASSIGNED',
        actorId: actor.id,
        actorName: actor.name ?? null,
        description: `Reassigned to ${toAgentName} by ${actor.name ?? 'Head of CS'}`,
        metadata: { fromAgentId, toAgentId },
        branchId: changed.branchId ?? null,
      });
    }

    return { reassignedCount: updated.length };
  }

  /**
   * Redistribute CS_ASSIGNED orders across agents using the same load-balanced or
   * performance strategy as auto-dispatch. Only Head of CS or SuperAdmin.
   * Returns the number of orders whose assignment was changed.
   */
  async redistributeCSOrders(actor: SessionUser): Promise<{ redistributed: number }> {
    await this.releaseExpiredLocks(actor.id);

    const workloads = await this.getCSCloserWorkloads();
    const workloadMap = new Map(
      workloads.map((w) => [
        w.agentId,
        { pendingCount: w.pendingCount, capacity: w.capacity, lastActionAt: w.lastActionAt },
      ]),
    );

    const csAssignedOrders = await this.db
      .select({
        id: schema.orders.id,
        assignedCsId: schema.orders.assignedCsId,
        createdAt: schema.orders.createdAt,
      })
      .from(schema.orders)
      .where(eq(schema.orders.status, 'CS_ASSIGNED'))
      .orderBy(asc(schema.orders.createdAt));

    if (csAssignedOrders.length === 0) {
      return { redistributed: 0 };
    }

    const dispatchSetting = await this.settingsService.get('CS_DISPATCH_STRATEGY');
    const strategy = dispatchSetting?.strategy === 'performance' ? 'performance' : 'load_balanced';
    let perfMap: Map<string, { deliveryRate: number; confirmationRate: number }> = new Map();
    if (strategy === 'performance') {
      const leaderboard = await this.getCSCloserLeaderboard('this_month');
      perfMap = new Map(
        leaderboard.map((e) => [e.agentId, { deliveryRate: e.deliveryRate, confirmationRate: e.confirmationRate }]),
      );
    }

    function sortAvailable(
      available: Array<{ agentId: string; pendingCount: number; capacity: number; lastActionAt: Date | null }>,
    ) {
      if (strategy === 'performance') {
        available.sort((a, b) => {
          const aPerf = perfMap.get(a.agentId) ?? { deliveryRate: 0, confirmationRate: 0 };
          const bPerf = perfMap.get(b.agentId) ?? { deliveryRate: 0, confirmationRate: 0 };
          if (bPerf.deliveryRate !== aPerf.deliveryRate) return bPerf.deliveryRate - aPerf.deliveryRate;
          if (bPerf.confirmationRate !== aPerf.confirmationRate)
            return bPerf.confirmationRate - aPerf.confirmationRate;
          if (a.pendingCount !== b.pendingCount) return a.pendingCount - b.pendingCount;
          const aTime = a.lastActionAt?.getTime() ?? 0;
          const bTime = b.lastActionAt?.getTime() ?? 0;
          return aTime - bTime;
        });
      } else {
        available.sort((a, b) => {
          if (a.pendingCount !== b.pendingCount) return a.pendingCount - b.pendingCount;
          const aTime = a.lastActionAt?.getTime() ?? 0;
          const bTime = b.lastActionAt?.getTime() ?? 0;
          return aTime - bTime;
        });
      }
    }

    let redistributed = 0;
    for (const order of csAssignedOrders) {
      const currentAssignedId = order.assignedCsId ?? null;
      const available = workloads.map((w) => {
        const state = workloadMap.get(w.agentId)!;
        return { agentId: w.agentId, ...state };
      });

      sortAvailable(available);
      const target = available[0];
      if (!target || target.agentId === currentAssignedId) continue;

      await this.assignToCS(order.id, target.agentId, actor);

      if (currentAssignedId) {
        const prev = workloadMap.get(currentAssignedId);
        if (prev) workloadMap.set(currentAssignedId, { ...prev, pendingCount: Math.max(0, prev.pendingCount - 1) });
      }
      const next = workloadMap.get(target.agentId);
      if (next) workloadMap.set(target.agentId, { ...next, pendingCount: next.pendingCount + 1 });
      redistributed++;
    }

    if (redistributed > 0) {
      this.events.emitToRoom('cs-all', 'order:assignments_changed', { redistributed }, actor.currentBranchId ?? null);
    }
    return { redistributed };
  }

  /**
   * Redistribute one agent's CS_ASSIGNED and CS_ENGAGED orders to other agents using the same
   * load-balanced or performance strategy. Used from Sales Team page (Head of CS). Excludes the source
   * agent from receiving orders. Returns the number of orders reassigned.
   */
  async redistributeOrdersFromAgent(agentId: string, actor: SessionUser): Promise<{ redistributed: number }> {
    await this.releaseExpiredLocks(actor.id);

    const orders = await this.db
      .select({ id: schema.orders.id })
      .from(schema.orders)
      .where(
        and(
          eq(schema.orders.assignedCsId, agentId),
          inArray(schema.orders.status, ['CS_ASSIGNED', 'CS_ENGAGED']),
        ),
      )
      .orderBy(asc(schema.orders.createdAt));

    if (orders.length === 0) {
      return { redistributed: 0 };
    }

    const workloads = await this.getCSCloserWorkloads();
    const targetWorkloads = workloads.filter((w) => w.agentId !== agentId);
    const workloadMap = new Map(
      targetWorkloads.map((w) => [
        w.agentId,
        { pendingCount: w.pendingCount, capacity: w.capacity, lastActionAt: w.lastActionAt },
      ]),
    );

    const dispatchSetting = await this.settingsService.get('CS_DISPATCH_STRATEGY');
    const strategy = dispatchSetting?.strategy === 'performance' ? 'performance' : 'load_balanced';
    let perfMap: Map<string, { deliveryRate: number; confirmationRate: number }> = new Map();
    if (strategy === 'performance') {
      const leaderboard = await this.getCSCloserLeaderboard('this_month');
      perfMap = new Map(
        leaderboard.map((e) => [e.agentId, { deliveryRate: e.deliveryRate, confirmationRate: e.confirmationRate }]),
      );
    }

    function sortAvailable(
      available: Array<{ agentId: string; pendingCount: number; capacity: number; lastActionAt: Date | null }>,
    ) {
      if (strategy === 'performance') {
        available.sort((a, b) => {
          const aPerf = perfMap.get(a.agentId) ?? { deliveryRate: 0, confirmationRate: 0 };
          const bPerf = perfMap.get(b.agentId) ?? { deliveryRate: 0, confirmationRate: 0 };
          if (bPerf.deliveryRate !== aPerf.deliveryRate) return bPerf.deliveryRate - aPerf.deliveryRate;
          if (bPerf.confirmationRate !== aPerf.confirmationRate)
            return bPerf.confirmationRate - aPerf.confirmationRate;
          if (a.pendingCount !== b.pendingCount) return a.pendingCount - b.pendingCount;
          const aTime = a.lastActionAt?.getTime() ?? 0;
          const bTime = b.lastActionAt?.getTime() ?? 0;
          return aTime - bTime;
        });
      } else {
        available.sort((a, b) => {
          if (a.pendingCount !== b.pendingCount) return a.pendingCount - b.pendingCount;
          const aTime = a.lastActionAt?.getTime() ?? 0;
          const bTime = b.lastActionAt?.getTime() ?? 0;
          return aTime - bTime;
        });
      }
    }

    let redistributed = 0;
    const ordersByTarget = new Map<string, string[]>();

    for (const order of orders) {
      const available = targetWorkloads.map((w) => {
        const state = workloadMap.get(w.agentId)!;
        return { agentId: w.agentId, ...state };
      });

      sortAvailable(available);
      const target = available[0];
      if (!target) continue;

      await this.assignToCS(order.id, target.agentId, actor);

      const prev = workloadMap.get(target.agentId);
      if (prev) workloadMap.set(target.agentId, { ...prev, pendingCount: prev.pendingCount + 1 });
      const list = ordersByTarget.get(target.agentId) ?? [];
      list.push(order.id);
      ordersByTarget.set(target.agentId, list);
      redistributed++;
    }

    if (redistributed > 0) {
      this.events.emitToUser(agentId, 'order:reassigned', {
        count: redistributed,
        toAgentId: undefined,
      });
      this.notifications.enqueueCreate({
        userId: agentId,
        type: 'order:reassigned',
        title: 'Orders redistributed',
        body: `${redistributed} ${redistributed === 1 ? 'order' : 'orders'} moved off your queue and spread across the team.`,
        data: { count: redistributed },
      });
      for (const [toAgentId, orderIds] of ordersByTarget) {
        this.events.emitToUser(toAgentId, 'order:assigned_bulk', {
          count: orderIds.length,
          fromAgentId: agentId,
          orderIds,
        });
        const noun = orderIds.length === 1 ? 'order' : 'orders';
        this.notifications.enqueueCreate({
          userId: toAgentId,
          type: 'order:assigned_bulk',
          title: 'Orders assigned to you',
          body: `${orderIds.length} ${noun} added to your queue — tap to start calling.`,
          data: { count: orderIds.length, fromAgentId: agentId, orderIds },
        });
      }
      this.events.emitToRoom('cs-all', 'order:assignments_changed', { redistributed }, actor.currentBranchId ?? null);
    }

    return { redistributed };
  }

  /**
   * List active Sales closers (id + name) for Hot Swap dropdowns (HoCS/SuperAdmin only).
   * Agent-initiated order transfers have been removed — reassignment is management-only.
   *
   * `effectiveCurrencyCodes` (top-bar country) narrows the list to closers who
   * work that country, so an order is never assigned to another country's team.
   */
  async listCSClosers(
    actor: SessionUser,
    effectiveBranchIds?: string[] | null,
    effectiveCurrencyCodes?: string[] | null,
  ): Promise<Array<{ agentId: string; agentName: string }>> {
    const countryCond = closerInCountriesCondition(schema.users.id, effectiveCurrencyCodes, effectiveBranchIds);
    const hasReassign =
      (actor.permissions ?? [])
        .map((p) => canonicalPermissionCode(p))
        .includes(canonicalPermissionCode('orders.reassign'));
    if (actor.role === 'SUPER_ADMIN' || hasReassign) {
      // When group-scoped, only return closers belonging to branches in the active group
      if (effectiveBranchIds && effectiveBranchIds.length > 0) {
        const agents = await this.db
          .selectDistinct({ id: schema.users.id, name: schema.users.name })
          .from(schema.users)
          .innerJoin(schema.userBranches, eq(schema.userBranches.userId, schema.users.id))
          .where(and(
            eq(schema.users.role, 'CS_CLOSER'),
            eq(schema.users.status, 'ACTIVE'),
            inArray(schema.userBranches.branchId, effectiveBranchIds),
            ...(countryCond ? [countryCond] : []),
          ));
        return agents.map((a) => ({ agentId: a.id, agentName: a.name }));
      }
      const agents = await this.db
        .select({ id: schema.users.id, name: schema.users.name })
        .from(schema.users)
        .where(and(
          eq(schema.users.role, 'CS_CLOSER'),
          eq(schema.users.status, 'ACTIVE'),
          ...(countryCond ? [countryCond] : []),
        ));
      return agents.map((a) => ({ agentId: a.id, agentName: a.name }));
    }
    const branchId = actor.currentBranchId;
    if (!branchId) return [];
    const ids = await this.branchTeams.listSupervisedUserIds(actor.id, branchId, 'CS');
    if (ids.length === 0) return [];
    const agents = await this.db
      .select({ id: schema.users.id, name: schema.users.name })
      .from(schema.users)
      .where(and(
        inArray(schema.users.id, ids),
        eq(schema.users.status, 'ACTIVE'),
        ...(countryCond ? [countryCond] : []),
      ));
    return agents.map((a) => ({ agentId: a.id, agentName: a.name }));
  }

  /** Like listCSClosers but includes branch memberships for filtering in the UI. */
  async listCSClosersWithBranches(
    actor: SessionUser,
    effectiveBranchIds?: string[] | null,
    effectiveCurrencyCodes?: string[] | null,
  ): Promise<Array<{
    agentId: string;
    agentName: string;
    branches: Array<{ branchId: string; branchName: string }>;
  }>> {
    const closers = await this.listCSClosers(actor, effectiveBranchIds, effectiveCurrencyCodes);
    if (closers.length === 0) return [];

    const agentIds = closers.map((c) => c.agentId);
    const memberships = await this.db
      .select({
        userId: schema.userBranches.userId,
        branchId: schema.userBranches.branchId,
        branchName: schema.branches.name,
      })
      .from(schema.userBranches)
      .innerJoin(schema.branches, eq(schema.branches.id, schema.userBranches.branchId))
      .where(inArray(schema.userBranches.userId, agentIds));

    const branchesByUser = new Map<string, Array<{ branchId: string; branchName: string }>>();
    for (const m of memberships) {
      const list = branchesByUser.get(m.userId) ?? [];
      list.push({ branchId: m.branchId, branchName: m.branchName });
      branchesByUser.set(m.userId, list);
    }

    return closers.map((c) => ({
      ...c,
      branches: branchesByUser.get(c.agentId) ?? [],
    }));
  }

  /**
   * Branch-scoping WHERE fragment for order queries (migration 0150).
   *
   * - `'servicing'` (default): the CS branch that works the order —
   *   `orders.servicing_branch_id`. Correct for CS / Sales / Logistics surfaces.
   * - `'marketing'`: the campaign/form branch the order is attributed to —
   *   `orders.branch_id`. Used by Marketing surfaces (MB / HoM) so an order
   *   CS-routed to a different servicing branch still counts under the branch
   *   that actually ran the campaign. `orders.branch_id` is stamped once at
   *   creation and never changes, so past orders correctly stay in their
   *   original marketing branch even after the campaign is moved.
   */
  private orderBranchScopeCondition(
    branchId: string | null | undefined,
    scope: 'servicing' | 'marketing',
    effectiveBranchIds?: string[] | null,
  ): SQL | null {
    const col = scope === 'marketing' ? schema.orders.branchId : schema.orders.servicingBranchId;
    return branchScopeCondition(col, branchId, effectiveBranchIds);
  }

  /**
   * Form (campaign), form type, product and offer filters on `orders`. Shared
   * by `list` and the Marketing Orders strip counts
   * (`getStatusCountsByOrderSource`, `getDeliveredCarryOverCount`) so a filter
   * on the table always narrows the strip the same way.
   */
  orderFormFilterConditions(f: OrderFormFilters): SQL[] {
    const conditions: SQL[] = [];
    if (f.campaignId) {
      conditions.push(eq(schema.orders.campaignId, f.campaignId));
    }
    if (f.formType === 'external') {
      conditions.push(eq(schema.orders.captureSource, EXTERNAL_FORM_CAPTURE_SOURCE));
    } else if (f.formType === 'crm') {
      conditions.push(sql`${schema.orders.captureSource} IS DISTINCT FROM ${EXTERNAL_FORM_CAPTURE_SOURCE}`);
    }
    if (f.productId || f.offerLabel) {
      // Both filters must hold on the SAME line, so "Product X, offer Buy 2"
      // never matches an order with X on one line and "Buy 2" of Y on another.
      conditions.push(
        exists(
          this.db
            .select({ one: sql`1` })
            .from(schema.orderItems)
            .where(
              and(
                eq(schema.orderItems.orderId, schema.orders.id),
                f.productId ? eq(schema.orderItems.productId, f.productId) : undefined,
                f.offerLabel ? offerLabelMatches(schema.orderItems.offerLabel, f.offerLabel) : undefined,
              ),
            ),
        ),
      );
    }
    return conditions;
  }

  /**
   * Get order counts by status — for dashboard stats.
   * Status counts using the SAME orderSource filter as orders.list.
   * Ensures the stat strip always matches the table.
   */
  async getStatusCountsByOrderSource(opts: {
    mediaBuyerId?: string; startDate?: string; endDate?: string;
    assignedCsId?: string; branchId?: string | null;
    supervisorScope?: OrdersAggregateSupervisorScope;
    branchScope?: 'servicing' | 'marketing';
    effectiveBranchIds?: string[] | null;
    /** Multi-country data-scope (`ctx.effectiveCurrencyCodes`). Stacks on branch
     *  scope. `null`/undefined = no country filter. See `countryScopeCondition`. */
    effectiveCurrencyCodes?: string[] | null;
    orderSource?: string; teamMemberIds?: string[];
    /** When true, exclude all follow-up orders (is_follow_up=true) and
     *  delivered_follow_up copies. Matches orders.list excludeGraduated=true
     *  so strip counts align with the table. */
    excludeFollowUps?: boolean;
    /** When true, exclude cart-graduated orders (order_source='online').
     *  Used when cart-graduated orders are counted in a separate query. */
    excludeCartGraduated?: boolean;
    /** Multi-currency filter — restrict to one currency so the strip matches a
     *  currency-filtered list. Undefined = all currencies (single-currency world). */
    currencyCode?: string;
  } & OrderFormFilters): Promise<Record<string, number>> {
    const conditions: Parameters<typeof and>[0][] = [
      sql`(${schema.orders.deletedAt} IS NULL OR ${schema.orders.status} IN ('DELETED', 'CANCELLED'))`,
      ...this.orderFormFilterConditions(opts),
    ];
    if (opts.currencyCode) conditions.push(eq(schema.orders.currencyCode, opts.currencyCode));
    // Follow-up exclusion: matches orders.list's excludeGraduated=true behavior
    // so strip counts align with the table rows.
    if (opts.excludeFollowUps) {
      conditions.push(eq(schema.orders.isFollowUp, false));
      conditions.push(sql`(${schema.orders.orderSource} IS DISTINCT FROM 'delivered_follow_up' AND ${schema.orders.orderSource} IS DISTINCT FROM 'graduated_follow_up')`);
    }
    // Cart-graduated exclusion: when cart-graduated orders are counted separately
    // (in the breakdown modal), exclude them from the funnel count.
    if (opts.excludeCartGraduated) {
      // Same cart-copy rule as orders.list / getStatusCounts (legacy copies too):
      // the marketing strip adds cart_orders DELIVERED/REMITTED separately.
      conditions.push(sql`NOT ${isCartGraduatedCopy()}`);
    }
    if (opts.orderSource === 'edge-form') {
      conditions.push(sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} = 'edge-form' OR ${schema.orders.orderSource} = 'online')`);
    } else if (opts.orderSource === 'edge-form-and-import') {
      conditions.push(sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} = 'edge-form' OR ${schema.orders.orderSource} = 'online' OR ${schema.orders.orderSource} = 'import')`);
    } else if (opts.orderSource === 'offline_and_import') {
      conditions.push(inArray(schema.orders.orderSource, ['offline', 'import']));
    } else if (opts.orderSource === 'delivered_follow_up') {
      conditions.push(eq(schema.orders.orderSource, 'delivered_follow_up'));
    } else if (opts.orderSource) {
      conditions.push(eq(schema.orders.orderSource, opts.orderSource));
    }
    appendOrdersAggregateScopeConditions(conditions, {
      mediaBuyerId: opts.mediaBuyerId, assignedCsId: opts.assignedCsId,
      supervisorScope: opts.supervisorScope, teamMemberIds: opts.teamMemberIds,
    });
    const bCond = this.orderBranchScopeCondition(opts.branchId, opts.branchScope ?? 'servicing', opts.effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    {
      const cCond = countryScopeCondition(schema.orders.currencyCode, opts.effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }
    if (opts.startDate) conditions.push(gte(schema.orders.createdAt, nigeriaDayStart(opts.startDate)));
    if (opts.endDate) conditions.push(lte(schema.orders.createdAt, nigeriaDayEnd(opts.endDate)));
    const results = await this.db
      .select({ status: schema.orders.status, count: count() })
      .from(schema.orders).where(and(...conditions)).groupBy(schema.orders.status);
    const counts: Record<string, number> = {};
    for (const row of results) counts[row.status] = row.count;
    if (counts['CANCELLED']) { counts['DELETED'] = (counts['DELETED'] ?? 0) + counts['CANCELLED']; delete counts['CANCELLED']; }
    return counts;
  }

  /**
   * "Total Delivered This Month" — orders DELIVERED within the date window by
   * `delivered_at`, REGARDLESS of when they were generated. This is the
   * carry-over-inclusive count: an order created last month but delivered this
   * month is counted here (unlike the cohort count in
   * getStatusCountsByOrderSource, which filters by created_at).
   *
   * Additive/display-only: this MUST NOT be wired into any delivery-rate,
   * conversion-rate, or CPA numerator/denominator. The reported DR keeps using
   * the created-in-period cohort so it stays ≤ 100%.
   *
   * Uses the SAME scope/source condition builders as getStatusCountsByOrderSource
   * so branch/media-buyer/team/supervisor/source scoping stays identical between
   * the two tiles — only the date field (delivered_at) and the status filter
   * (DELIVERED/REMITTED) differ.
   */
  /**
   * Carry-over delivered count: orders DELIVERED/REMITTED within the period by
   * delivery date, but GENERATED before the period started (created_at <
   * periodStart). This is the "delivered this period but from a prior month"
   * slice — NOT the full delivered-by-date total, and NOT the cohort. Purely a
   * display metric; never feeds any rate.
   */
  async getDeliveredCarryOverCount(opts: {
    mediaBuyerId?: string; startDate?: string; endDate?: string;
    assignedCsId?: string; branchId?: string | null;
    supervisorScope?: OrdersAggregateSupervisorScope;
    branchScope?: 'servicing' | 'marketing';
    effectiveBranchIds?: string[] | null;
    /** Multi-country data-scope (`ctx.effectiveCurrencyCodes`). Stacks on branch
     *  scope. `null`/undefined = no country filter. See `countryScopeCondition`. */
    effectiveCurrencyCodes?: string[] | null;
    orderSource?: string; teamMemberIds?: string[];
    excludeFollowUps?: boolean;
    excludeCartGraduated?: boolean;
    /** Multi-currency filter — restrict to one currency. Undefined = all. */
    currencyCode?: string;
  } & OrderFormFilters): Promise<number> {
    const conditions: Parameters<typeof and>[0][] = [
      sql`(${schema.orders.deletedAt} IS NULL OR ${schema.orders.status} IN ('DELETED', 'CANCELLED'))`,
      inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
      ...this.orderFormFilterConditions(opts),
    ];
    if (opts.currencyCode) conditions.push(eq(schema.orders.currencyCode, opts.currencyCode));
    if (opts.excludeFollowUps) {
      conditions.push(eq(schema.orders.isFollowUp, false));
      conditions.push(sql`(${schema.orders.orderSource} IS DISTINCT FROM 'delivered_follow_up' AND ${schema.orders.orderSource} IS DISTINCT FROM 'graduated_follow_up')`);
    }
    if (opts.excludeCartGraduated) {
      // Same cart-copy rule as orders.list / getStatusCounts (legacy copies too):
      // the marketing strip adds cart_orders DELIVERED/REMITTED separately.
      conditions.push(sql`NOT ${isCartGraduatedCopy()}`);
    }
    if (opts.orderSource === 'edge-form') {
      conditions.push(sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} = 'edge-form' OR ${schema.orders.orderSource} = 'online')`);
    } else if (opts.orderSource === 'edge-form-and-import') {
      conditions.push(sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} = 'edge-form' OR ${schema.orders.orderSource} = 'online' OR ${schema.orders.orderSource} = 'import')`);
    } else if (opts.orderSource === 'offline_and_import') {
      conditions.push(inArray(schema.orders.orderSource, ['offline', 'import']));
    } else if (opts.orderSource === 'delivered_follow_up') {
      conditions.push(eq(schema.orders.orderSource, 'delivered_follow_up'));
    } else if (opts.orderSource) {
      conditions.push(eq(schema.orders.orderSource, opts.orderSource));
    }
    appendOrdersAggregateScopeConditions(conditions, {
      mediaBuyerId: opts.mediaBuyerId, assignedCsId: opts.assignedCsId,
      supervisorScope: opts.supervisorScope, teamMemberIds: opts.teamMemberIds,
    });
    const bCond = this.orderBranchScopeCondition(opts.branchId, opts.branchScope ?? 'servicing', opts.effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    {
      const cCond = countryScopeCondition(schema.orders.currencyCode, opts.effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }
    // Carry-over is anchored to the LAST month of the filter range: delivered
    // within that final month (by delivered_at) AND generated before that month
    // began (created_at < carryOverStart). The created_at bound excludes the
    // final month's own cohort, leaving only orders carried over into it. For a
    // single whole-month filter, carryOverStart === the range start (unchanged).
    if (opts.endDate) {
      const carryOverStart = nigeriaCarryOverMonthStart(nigeriaDayEnd(opts.endDate));
      conditions.push(gte(schema.orders.deliveredAt, carryOverStart));
      conditions.push(lt(schema.orders.createdAt, carryOverStart));
      conditions.push(lte(schema.orders.deliveredAt, nigeriaDayEnd(opts.endDate)));
    }
    const [row] = await this.db
      .select({ count: count() })
      .from(schema.orders).where(and(...conditions));
    return row?.count ?? 0;
  }

  /**
   * Optional mediaBuyerId filters to that buyer's orders (for Marketing Orders page).
   * Optional assignedCsId filters to that Sales closer's orders (for Sales Orders page).
   * Optional logisticsLocationId filters to that 3PL location (for Logistics Orders page / TPL_MANAGER scoping).
   * Optional startDate/endDate filter by orders.createdAt (when provided: counts = orders created in period).
   * `branchScope` — see `orderBranchScopeCondition`. Marketing viewers pass `'marketing'`.
   */
  async getStatusCounts(opts: OrderStatusCountsOptions = {}) {
    const {
      mediaBuyerId,
      startDate,
      endDate,
      assignedCsId,
      logisticsLocationId,
      branchId,
      statuses,
      supervisorScope,
      branchScope = 'servicing',
      effectiveBranchIds,
      isFollowUp,
      excludeOffline,
      excludeGraduated,
      excludeCartGraduated,
      onlyOffline,
      servicingBranchId,
      teamMemberIds,
      onlyGraduateNonMarketing,
      currencyCode,
      effectiveCurrencyCodes,
      dateField,
    } = opts;
    // Match orders.list: soft-deleted rows (deletedAt IS NOT NULL) must only
    // count under DELETED/CANCELLED, never inflate other status buckets.
    // Legacy CANCELLED is merged into DELETED post-query (CEO directive 2026-05-23).
    const conditions: Parameters<typeof and>[0][] = [
      sql`(${schema.orders.deletedAt} IS NULL OR ${schema.orders.status} IN ('DELETED', 'CANCELLED'))`,
    ];

    // Multi-currency: mirror orders.list's currency filter so the strip == list.
    if (currencyCode) {
      conditions.push(eq(schema.orders.currencyCode, currencyCode));
    }

    if (onlyGraduateNonMarketing) {
      // Marketing orders (edge-form or legacy NULL, NOT follow-ups): full funnel.
      // Everything else (offline, follow-up, cart, delivered_follow_up): only DELIVERED/REMITTED.
      conditions.push(
        sql`(
          ((${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} = 'edge-form') AND ${schema.orders.isFollowUp} = false)
          OR
          (${schema.orders.status} IN ('DELIVERED', 'REMITTED'))
        )`,
      );
    } else if (excludeGraduated) {
      // Exclude graduated follow-up orders (is_follow_up=true) and delivered
      // follow-up copies (order_source='delivered_follow_up', is_follow_up=false).
      conditions.push(eq(schema.orders.isFollowUp, false));
      conditions.push(sql`(${schema.orders.orderSource} IS DISTINCT FROM 'delivered_follow_up' AND ${schema.orders.orderSource} IS DISTINCT FROM 'graduated_follow_up')`);
      if (excludeCartGraduated) {
        // Exclude cart-graduated orders — CS funnel; cart orders have their own strip.
        // Primary: order_source='online' (stamped since cart graduation was added).
        // Fallback: catch any legacy un-stamped graduations via cartId + DELIVERED.
        conditions.push(sql`NOT ${isCartGraduatedCopy()}`);
      }
    } else if (isFollowUp === true) {
      conditions.push(eq(schema.orders.isFollowUp, true));
    } else if (isFollowUp === false) {
      // Follow-up isolation: delivered/remitted follow-ups "graduate" into
      // normal counts so marketing metrics stay accurate (CEO 2026-06-09).
      conditions.push(
        sql`(${schema.orders.isFollowUp} = false OR (${schema.orders.isFollowUp} = true AND ${schema.orders.status} IN ('DELIVERED', 'REMITTED')))`,
      );
    }
    if (onlyOffline) {
      if (typeof onlyOffline === 'string') {
        // Delivered Follow-Up strip: manual DFU copies only. Pipeline graduations
        // (graduated_follow_up) are tracked under Follow-Up Orders after remittance.
        conditions.push(eq(schema.orders.orderSource, onlyOffline));
      } else {
        // true = include both offline and imported orders
        conditions.push(inArray(schema.orders.orderSource, ['offline', 'import']));
      }
    } else if (excludeOffline === true) {
      // Match the edge-form filter in orders.list — only count orders from the
      // sales form (NULL = legacy pre-migration, 'edge-form' = explicit) plus
      // cart-graduated orders ('online') so recovered carts count for the MB.
      conditions.push(sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} = 'edge-form' OR ${schema.orders.orderSource} = 'online')`);
    } else if (excludeOffline === 'include-imports') {
      // Funnel Orders page: edge-form + imports, but still exclude manual offline orders.
      conditions.push(sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} = 'edge-form' OR ${schema.orders.orderSource} = 'online' OR ${schema.orders.orderSource} = 'import')`);
    }
    appendOrdersAggregateScopeConditions(conditions, {
      mediaBuyerId,
      assignedCsId,
      supervisorScope,
      teamMemberIds,
    });
    if (logisticsLocationId) conditions.push(eq(schema.orders.logisticsLocationId, logisticsLocationId));
    if (servicingBranchId) conditions.push(eq(schema.orders.servicingBranchId, servicingBranchId));
    if (statuses?.length) conditions.push(inArray(schema.orders.status, statuses));
    const bCond = this.orderBranchScopeCondition(branchId, branchScope, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    {
      const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }
    if (startDate) conditions.push(gte(orderRangeDateColumn(dateField), nigeriaDayStart(startDate)));
    if (endDate) conditions.push(lte(orderRangeDateColumn(dateField), nigeriaDayEnd(endDate)));
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const results = await this.db
      .select({
        status: schema.orders.status,
        count: count(),
      })
      .from(schema.orders)
      .where(whereClause)
      .groupBy(schema.orders.status);

    const counts: Record<string, number> = {};
    for (const row of results) {
      counts[row.status] = row.count;
    }
    // CEO directive 2026-05-23: merge legacy CANCELLED into DELETED count.
    if (counts['CANCELLED']) {
      counts['DELETED'] = (counts['DELETED'] ?? 0) + counts['CANCELLED'];
      delete counts['CANCELLED'];
    }
    return counts;
  }

  /**
   * Supplementary counts for the stat strip: offline-created orders and flagged duplicates.
   * Uses the same scope as `getStatusCounts` so numbers are consistent.
   */
  async getSupplementaryCounts(
    mediaBuyerId?: string,
    startDate?: string,
    endDate?: string,
    assignedCsId?: string,
    branchId?: string | null,
    supervisorScope?: OrdersAggregateSupervisorScope,
    branchScope: 'servicing' | 'marketing' = 'servicing',
    effectiveBranchIds?: string[] | null,
    /** Multi-currency filter — restrict to one currency. Undefined = all. */
    currencyCode?: string,
    /** Multi-country data-scope (`ctx.effectiveCurrencyCodes`). Stacks on branch
     *  scope. `null`/undefined = no country filter. See `countryScopeCondition`. */
    effectiveCurrencyCodes?: string[] | null,
  ): Promise<{ offlineCount: number; offlineDeliveredCount: number; duplicateCount: number; deliveredFollowUpCount: number }> {
    const conditions: Parameters<typeof and>[0][] = [
      eq(schema.orders.isFollowUp, false),
    ];
    if (currencyCode) conditions.push(eq(schema.orders.currencyCode, currencyCode));
    const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
    if (cCond) conditions.push(cCond);
    appendOrdersAggregateScopeConditions(conditions, { mediaBuyerId, assignedCsId, supervisorScope });
    const bCond = this.orderBranchScopeCondition(branchId, branchScope, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    if (startDate) conditions.push(gte(schema.orders.createdAt, nigeriaDayStart(startDate)));
    if (endDate) conditions.push(lte(schema.orders.createdAt, nigeriaDayEnd(endDate)));
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    // Offline count includes:
    //  1. Normal offline orders (isFollowUp=false, orderSource='offline')
    //  2. Delivered follow-up offline orders (cart-recovered, CEO 2026-06-09)
    //     — these are invisible to normal metrics but count once delivered.
    const deliveredFollowUpOfflineConditions: Parameters<typeof and>[0][] = [
      eq(schema.orders.isFollowUp, true),
      eq(schema.orders.orderSource, 'offline'),
      inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
    ];
    if (currencyCode) deliveredFollowUpOfflineConditions.push(eq(schema.orders.currencyCode, currencyCode));
    if (cCond) deliveredFollowUpOfflineConditions.push(cCond);
    appendOrdersAggregateScopeConditions(deliveredFollowUpOfflineConditions, { mediaBuyerId, assignedCsId, supervisorScope });
    if (bCond) deliveredFollowUpOfflineConditions.push(bCond);
    if (startDate) deliveredFollowUpOfflineConditions.push(gte(schema.orders.createdAt, nigeriaDayStart(startDate)));
    if (endDate) deliveredFollowUpOfflineConditions.push(lte(schema.orders.createdAt, nigeriaDayEnd(endDate)));
    const deliveredFollowUpOfflineWhere = and(...deliveredFollowUpOfflineConditions);

    // Consolidated: 5 COUNT queries → 2 queries (main + follow-up-offline with different base conditions)
    const [mainRow, followUpOfflineRow] = await Promise.all([
      // Main query: 4 counts from base conditions (isFollowUp=false)
      this.db
        .select({
          offlineCount: sql<number>`COUNT(*) FILTER (WHERE ${schema.orders.orderSource} = 'offline')`.as('offline_count'),
          duplicateCount: sql<number>`COUNT(*) FILTER (WHERE ${schema.orders.isDuplicate} IS NOT NULL AND ${schema.orders.isDuplicate} != '')`.as('duplicate_count'),
          offlineDeliveredCount: sql<number>`COUNT(*) FILTER (WHERE ${schema.orders.orderSource} = 'offline' AND ${schema.orders.status} IN ('DELIVERED', 'REMITTED'))`.as('offline_delivered_count'),
          deliveredFollowUpCount: sql<number>`COUNT(*) FILTER (WHERE ${schema.orders.orderSource} IN ('delivered_follow_up', 'graduated_follow_up'))`.as('delivered_follow_up_count'),
        })
        .from(schema.orders)
        .where(whereClause),
      // Separate query: delivered follow-up offline (different base: isFollowUp=true)
      this.db
        .select({ count: count() })
        .from(schema.orders)
        .where(deliveredFollowUpOfflineWhere),
    ]);

    const main = mainRow[0];
    const followUpOfflineCount = followUpOfflineRow[0]?.count ?? 0;

    return {
      // Merge delivered follow-up offline orders into the offline count so they
      // surface in the "Offline orders" stat strip tile (CEO 2026-06-09).
      offlineCount: (main?.offlineCount ?? 0) + followUpOfflineCount,
      offlineDeliveredCount: (main?.offlineDeliveredCount ?? 0) + followUpOfflineCount,
      duplicateCount: main?.duplicateCount ?? 0,
      deliveredFollowUpCount: main?.deliveredFollowUpCount ?? 0,
    };
  }

  /**
   * Per-category order counts for the Team Analysis stat strip.
   * One query with FILTER clauses — mirrors the category definitions used in
   * getCSCloserLeaderboard so the numbers are consistent.
   */
  async getCategoryBreakdown(
    startDate?: string,
    endDate?: string,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    effectiveCurrencyCodes?: string[] | null,
  ): Promise<{ funnel: number; offline: number; followUp: number; cart: number; deliveredFollowUp: number }> {
    const conditions: Parameters<typeof and>[0][] = [
      sql`${schema.orders.status} <> 'DELETED'`,
    ];
    const bCond = this.orderBranchScopeCondition(branchId, 'servicing', effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    {
      const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }
    if (startDate) conditions.push(gte(schema.orders.createdAt, nigeriaDayStart(startDate)));
    if (endDate) conditions.push(lte(schema.orders.createdAt, nigeriaDayEnd(endDate)));

    const [row] = await this.db
      .select({
        funnel: sql<number>`COUNT(*) FILTER (WHERE ${schema.orders.isFollowUp} = false AND (${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} = 'edge-form'))::int`,
        offline: sql<number>`COUNT(*) FILTER (WHERE ${schema.orders.isFollowUp} = false AND ${schema.orders.orderSource} = 'offline')::int`,
        followUp: sql<number>`COUNT(*) FILTER (WHERE ${schema.orders.isFollowUp} = true)::int`,
        cart: sql<number>`COUNT(*) FILTER (WHERE ${schema.orders.orderSource} = 'online')::int`,
        deliveredFollowUp: sql<number>`COUNT(*) FILTER (WHERE ${schema.orders.orderSource} IN ('delivered_follow_up', 'graduated_follow_up'))::int`,
      })
      .from(schema.orders)
      .where(and(...conditions));

    return {
      funnel: row?.funnel ?? 0,
      offline: row?.offline ?? 0,
      followUp: row?.followUp ?? 0,
      cart: row?.cart ?? 0,
      deliveredFollowUp: row?.deliveredFollowUp ?? 0,
    };
  }

  /**
   * Get order pipeline chart data — Volume, Unconfirmed, Confirmed, Logistics distributed, Delivered.
   * For the CEO Executive Overview order funnel chart. Same date filter as getStatusCounts (created_at).
   */
  async getOrderPipelineChart(startDate?: string, endDate?: string, branchId?: string | null, effectiveBranchIds?: string[] | null, effectiveCurrencyCodes?: string[] | null): Promise<{
    volume: number;
    unconfirmed: number;
    confirmed: number;
    logisticsDistributed: number;
    delivered: number;
  }> {
    const counts = await this.getStatusCounts({
      startDate,
      endDate,
      branchId,
      branchScope: 'servicing',
      effectiveBranchIds,
      effectiveCurrencyCodes,
    });
    // `volume` is the funnel's top-of-stack count. DELETED orders are editorial
    // removals (test/fake/mistake), never real business volume — exclude them.
    // `getStatusCounts` intentionally returns DELETED so the strip can show its
    // own pill, but every aggregate over `counts` must filter it out here.
    const volume = Object.entries(counts).reduce(
      (sum, [status, c]) => (status === 'DELETED' ? sum : sum + (c ?? 0)),
      0,
    );
    return {
      volume,
      unconfirmed: counts['CS_ENGAGED'] ?? 0,
      confirmed: counts['CONFIRMED'] ?? 0,
      logisticsDistributed: (counts['AGENT_ASSIGNED'] ?? 0) + (counts['DISPATCHED'] ?? 0),
      delivered: (counts['DELIVERED'] ?? 0) + (counts['REMITTED'] ?? 0),
    };
  }

  /**
   * Distinct orders per assigned Sales closer whose CS stage closed today (Africa/Lagos calendar).
   * Uses timeline ORDER_CONFIRMED / ORDER_CANCELLED joined to orders by assigned_cs_id (display-only).
   * Attribution uses current assigned_cs_id — rare reassignment after close could mis-attribute.
   */
  private async getTodayCsStageCloseCountsByAgent(
    branchId?: string | null,
    onlyAgentId?: string,
    effectiveBranchIds?: string[] | null,
    effectiveCurrencyCodes?: string[] | null,
  ): Promise<Record<string, number>> {
    // Include follow-up orders — CS confirms/cancels on follow-up orders
    // count toward daily performance (CEO 2026-06-09).
    const conditions: Parameters<typeof and>[0][] = [
      inArray(schema.orderTimelineEvents.eventType, ['ORDER_CONFIRMED', 'ORDER_CANCELLED']),
      sql`(timezone('Africa/Lagos', ${schema.orderTimelineEvents.createdAt}))::date = (timezone('Africa/Lagos', now()))::date`,
      sql`${schema.orders.assignedCsId} IS NOT NULL`,
      isNull(schema.orders.deletedAt),
    ];
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    {
      const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }
    if (onlyAgentId) {
      conditions.push(eq(schema.orders.assignedCsId, onlyAgentId));
    }

    const rows = await this.db
      .select({
        assignedCsId: schema.orders.assignedCsId,
        cnt: sql<number>`COUNT(DISTINCT ${schema.orders.id})::int`,
      })
      .from(schema.orderTimelineEvents)
      .innerJoin(schema.orders, eq(schema.orderTimelineEvents.orderId, schema.orders.id))
      .where(and(...conditions))
      .groupBy(schema.orders.assignedCsId);

    const map: Record<string, number> = {};
    for (const row of rows) {
      if (row.assignedCsId) map[row.assignedCsId] = Number(row.cnt ?? 0);
    }
    return map;
  }

  /**
   * Get Sales closer workload — for dispatch algorithm and dashboard.
   * Single aggregation query + user list (no N+1).
   */
  async getCSCloserWorkloads(
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    opts?: { pendingCountsAcrossAllBranches?: boolean },
    /** Filter pending counts to specific order categories. Empty/undefined = all. */
    categories?: string[] | null,
    effectiveCurrencyCodes?: string[] | null,
  ) {
    const pendingCountsAcrossAllBranches = opts?.pendingCountsAcrossAllBranches === true;
    // Top-bar country: only list closers who work that country.
    const agentCountryCond = closerInCountriesCondition(schema.users.id, effectiveCurrencyCodes, effectiveBranchIds);
    const agentWhere = and(
      eq(schema.users.role, 'CS_CLOSER'),
      eq(schema.users.status, 'ACTIVE'),
      ...(agentCountryCond ? [agentCountryCond] : []),
    );

    const agentCols = {
      id: schema.users.id,
      name: schema.users.name,
      capacity: schema.users.capacity,
      lastActionAt: schema.users.lastActionAt,
    };

    const agentsPromise = branchId
      ? this.db
          .select(agentCols)
          .from(schema.users)
          .innerJoin(
            schema.userBranches,
            and(
              eq(schema.userBranches.userId, schema.users.id),
              eq(schema.userBranches.branchId, branchId),
            ),
          )
          .where(agentWhere)
      : effectiveBranchIds?.length
        ? this.db
            .select(agentCols)
            .from(schema.users)
            .innerJoin(
              schema.userBranches,
              and(
                eq(schema.userBranches.userId, schema.users.id),
                inArray(schema.userBranches.branchId, effectiveBranchIds),
              ),
            )
            .where(agentWhere)
            .groupBy(schema.users.id, schema.users.name, schema.users.capacity, schema.users.lastActionAt)
        : this.db
            .select(agentCols)
            .from(schema.users)
            .where(agentWhere);

    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);

    // Build category conditions for pending count (same logic as getCSCloserLeaderboard).
    const catConditions: ReturnType<typeof sql>[] = [];
    if (categories?.length) {
      const clauses: ReturnType<typeof sql>[] = [];
      for (const cat of categories) {
        if (cat === 'funnel') clauses.push(sql`(${schema.orders.isFollowUp} = false AND (${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} = 'edge-form'))`);
        if (cat === 'offline') clauses.push(sql`(${schema.orders.isFollowUp} = false AND ${schema.orders.orderSource} = 'offline')`);
        if (cat === 'follow_up') clauses.push(sql`(${schema.orders.isFollowUp} = true)`);
        if (cat === 'cart') clauses.push(sql`(${schema.orders.orderSource} = 'online')`);
        if (cat === 'delivered_follow_up') clauses.push(sql`(${schema.orders.orderSource} IN ('delivered_follow_up', 'graduated_follow_up'))`);
      }
      if (clauses.length === 1) catConditions.push(clauses[0]!);
      else if (clauses.length > 1) catConditions.push(sql`(${sql.join(clauses, sql` OR `)})`);
    }

    const [agents, pendingByAgent, closesTodayMap] = await Promise.all([
      agentsPromise,
      this.db
        .select({
          assignedCsId: schema.orders.assignedCsId,
          count: count(),
        })
        .from(schema.orders)
        .where(
          and(
            isNull(schema.orders.deletedAt),
            inArray(schema.orders.status, ['UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED']),
            ...(!pendingCountsAcrossAllBranches && bCond ? [bCond] : []),
            ...(cCond ? [cCond] : []),
            ...catConditions,
          ),
        )
        .groupBy(schema.orders.assignedCsId),
      this.getTodayCsStageCloseCountsByAgent(branchId, undefined, effectiveBranchIds, effectiveCurrencyCodes),
    ]);

    const pendingMap: Record<string, number> = {};
    for (const row of pendingByAgent) {
      if (row.assignedCsId) pendingMap[row.assignedCsId] = row.count;
    }

    return agents.map((agent) => ({
      agentId: agent.id,
      agentName: agent.name,
      capacity: agent.capacity ?? 10,
      pendingCount: pendingMap[agent.id] ?? 0,
      todayClosesCount: closesTodayMap[agent.id] ?? 0,
      lastActionAt: agent.lastActionAt,
    }));
  }

  /**
   * Pending workload orders for a Sales closer (same status/branch rules as getCSCloserWorkloads),
   * with line items for HoCS queue modal. Sorted by updatedAt desc (most recently touched first).
   */
  async getCloserWorkloadOrdersWithItems(agentId: string, branchId?: string | null, effectiveBranchIds?: string[] | null, effectiveCurrencyCodes?: string[] | null) {
    const workloadStatuses = ['UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED'] as const;
    const conditions: Parameters<typeof and>[0][] = [
      eq(schema.orders.assignedCsId, agentId),
      inArray(schema.orders.status, [...workloadStatuses]),
    ];
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    {
      const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }

    const orderRows = await this.db
      .select({
        id: schema.orders.id,
        status: schema.orders.status,
        customerName: schema.orders.customerName,
        createdAt: schema.orders.createdAt,
        updatedAt: schema.orders.updatedAt,
        totalAmount: schema.orders.totalAmount,
        currencyCode: schema.orders.currencyCode,
        offerCheck: schema.orders.offerCheck,
        cartOrderCheck: schema.orders.cartOrderCheck,
      })
      .from(schema.orders)
      .where(and(...conditions))
      .orderBy(desc(schema.orders.updatedAt));

    if (orderRows.length === 0) {
      return [];
    }

    const orderIds = orderRows.map((o) => o.id);
    const itemRows = await this.db
      .select({
        orderId: schema.orderItems.orderId,
        quantity: schema.orderItems.quantity,
        unitPrice: schema.orderItems.unitPrice,
        offerLabel: schema.orderItems.offerLabel,
        productName: schema.products.name,
      })
      .from(schema.orderItems)
      .leftJoin(schema.products, eq(schema.orderItems.productId, schema.products.id))
      .where(inArray(schema.orderItems.orderId, orderIds));

    type ItemRow = (typeof itemRows)[number];
    const itemsByOrder = new Map<string, ItemRow[]>();
    for (const row of itemRows) {
      const list = itemsByOrder.get(row.orderId) ?? [];
      list.push(row);
      itemsByOrder.set(row.orderId, list);
    }

    return orderRows.map((o) => ({
      id: o.id,
      status: o.status,
      customerName: o.customerName,
      createdAt: o.createdAt,
      updatedAt: o.updatedAt,
      totalAmount: o.totalAmount != null ? String(o.totalAmount) : null,
      currencyCode: o.currencyCode ?? 'NGN',
      items: (itemsByOrder.get(o.id) ?? []).map((row) => ({
        productName: row.productName ?? null,
        quantity: row.quantity,
        unitPrice: String(row.unitPrice),
        offerLabel: row.offerLabel ?? null,
      })),
    }));
  }

  /**
   * Get workload for the current Sales closer — for \"My Orders\" page.
   * Returns null for non–Sales closers or inactive users.
   */
  async getMyCSWorkload(actor: SessionUser) {
    if (actor.role !== 'CS_CLOSER') {
      return null;
    }

    const userRows = await this.db
      .select()
      .from(schema.users)
      .where(
        and(
          eq(schema.users.id, actor.id),
          eq(schema.users.role, 'CS_CLOSER'),
          eq(schema.users.status, 'ACTIVE'),
        ),
      )
      .limit(1);

    const user = userRows[0];
    if (!user) {
      return null;
    }

    const [pendingRows, closesTodayMap] = await Promise.all([
      this.db
        .select({ count: count() })
        .from(schema.orders)
        .where(
          and(
            eq(schema.orders.assignedCsId, actor.id),
            or(
              eq(schema.orders.status, 'UNPROCESSED'),
              eq(schema.orders.status, 'CS_ASSIGNED'),
              eq(schema.orders.status, 'CS_ENGAGED'),
            ),
          ),
        ),
      this.getTodayCsStageCloseCountsByAgent(undefined, actor.id),
    ]);

    return {
      agentId: user.id,
      agentName: user.name,
      capacity: user.capacity ?? 10,
      pendingCount: pendingRows[0]?.count ?? 0,
      todayClosesCount: closesTodayMap[actor.id] ?? 0,
      lastActionAt: user.lastActionAt,
    };
  }

  /**
   * Get delivered orders aggregated by day — for CEO overview time-series chart.
   * Returns { date: YYYY-MM-DD, revenue, orderCount }[] for the given date range (delivered_at).
   */
  /**
   * `orders` row → ₦ rate (FX at the current rate; NULL = no rate, left out of
   * SUMs). Revenue reported in ₦ must never add KSh/ZK/GH₵ 1:1 (CEO 2026-11-11).
   */
  private async orderFxToNgn(): Promise<SQL> {
    const fx = await loadFxToNgn(this.db);
    return fx.byBranch(sql`${schema.orders.currencyCode}`, sql`${schema.orders.servicingBranchId}`);
  }

  async getDeliveredOrdersTimeSeries(startDate?: string, endDate?: string, branchId?: string | null, effectiveBranchIds?: string[] | null, effectiveCurrencyCodes?: string[] | null): Promise<{ date: string; revenue: number; orderCount: number }[]> {
    const conditions: Parameters<typeof and>[0][] = [
      inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
      sql`${schema.orders.deliveredAt} IS NOT NULL`,
    ];
    if (startDate) conditions.push(gte(schema.orders.deliveredAt, nigeriaDayStart(startDate)));
    if (endDate) conditions.push(lte(schema.orders.deliveredAt, nigeriaDayEnd(endDate)));
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    {
      const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }
    const whereClause = and(...conditions);
    const dateTrunc = sql`DATE_TRUNC('day', ${schema.orders.deliveredAt})::date`;
    // Money in ₦: other countries converted at the current FX rate, never 1:1 (CEO 2026-11-11).
    const ordFx = await this.orderFxToNgn();

    const rows = await this.db
      .select({
        date: dateTrunc,
        revenue: sql<string>`COALESCE(SUM(CAST(${schema.orders.totalAmount} AS numeric) * ${ordFx}), 0)`,
        orderCount: count(),
      })
      .from(schema.orders)
      .where(whereClause)
      .groupBy(dateTrunc)
      .orderBy(asc(dateTrunc));

    return rows.map((r) => ({
      date: typeof r.date === 'string' ? r.date.split('T')[0]! : (r.date as Date).toISOString().split('T')[0]!,
      revenue: Number(r.revenue ?? 0),
      orderCount: r.orderCount ?? 0,
    }));
  }

  /**
   * Lagos-timezone period boundaries (today / this week Mon-Sun / this month).
   * Nigeria does not observe DST so the +01:00 offset is constant.
   */
  private static lagosPeriodBoundaries() {
    const LAGOS_OFFSET_MS = 1 * 60 * 60 * 1000; // UTC+1
    const lagosNow = new Date(Date.now() + LAGOS_OFFSET_MS);

    const todayStart = new Date(lagosNow);
    todayStart.setUTCHours(0, 0, 0, 0);
    const todayStartUtc = new Date(todayStart.getTime() - LAGOS_OFFSET_MS);

    const weekStart = new Date(lagosNow);
    const dow = weekStart.getUTCDay() || 7; // Sunday=0 → 7 so we go back to Monday
    weekStart.setUTCDate(weekStart.getUTCDate() - dow + 1);
    weekStart.setUTCHours(0, 0, 0, 0);
    const weekStartUtc = new Date(weekStart.getTime() - LAGOS_OFFSET_MS);

    const monthStart = new Date(lagosNow);
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);
    const monthStartUtc = new Date(monthStart.getTime() - LAGOS_OFFSET_MS);

    return { todayStartUtc, weekStartUtc, monthStartUtc };
  }

  /**
   * Deliveries grouped by product (brand) — CEO dashboard widget.
   * Returns delivery counts for today, this week, and this month per product/brand.
   * Bounded to the current month for index-friendly scans.
   */
  /**
   * Per-source delivered counts for the dashboard Total Delivered breakdown modal.
   * Groups DELIVERED+REMITTED orders from the orders table by order_source.
   */
  async getDeliveredBySource(
    startDate?: string,
    endDate?: string,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    effectiveCurrencyCodes?: string[] | null,
  ): Promise<{ delivered: Record<string, number>; remitted: Record<string, number> }> {
    const conditions: SQL[] = [
      inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
      isNull(schema.orders.deletedAt),
    ];
    if (startDate) conditions.push(gte(schema.orders.createdAt, nigeriaDayStart(startDate)));
    if (endDate) conditions.push(lte(schema.orders.createdAt, nigeriaDayEnd(endDate)));
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    {
      const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }

    // Classify order sources for delivered/remitted breakdown.
    // Pipeline graduations (graduated_follow_up) belong under Follow-Up Orders so the
    // Remitted modal matches the Follow-Up strip. Manual DFU copies stay separate.
    const rows = await this.db
      .select({
        source: sql<string>`CASE
          WHEN ${schema.orders.orderSource} = 'delivered_follow_up' THEN 'delivered_follow_up'
          WHEN ${schema.orders.orderSource} = 'graduated_follow_up' OR ${schema.orders.isFollowUp} = true THEN 'follow-up'
          ELSE COALESCE(${schema.orders.orderSource}, 'edge-form')
        END`,
        status: schema.orders.status,
        count: sql<number>`COUNT(*)::int`,
      })
      .from(schema.orders)
      .where(and(...conditions))
      .groupBy(
        sql`CASE
          WHEN ${schema.orders.orderSource} = 'delivered_follow_up' THEN 'delivered_follow_up'
          WHEN ${schema.orders.orderSource} = 'graduated_follow_up' OR ${schema.orders.isFollowUp} = true THEN 'follow-up'
          ELSE COALESCE(${schema.orders.orderSource}, 'edge-form')
        END`,
        schema.orders.status,
      );

    const delivered: Record<string, number> = {};
    const remitted: Record<string, number> = {};
    for (const row of rows) {
      if (row.status === 'DELIVERED') {
        delivered[row.source] = row.count;
      } else {
        remitted[row.source] = row.count;
      }
    }
    return { delivered, remitted };
  }

  /**
   * Revenue per order-source bucket for the CEO dashboard "with revenue" toggle.
   *
   * Mirrors {@link getDeliveredBySource} EXACTLY (same status set, same createdAt
   * date basis, same servicing-branch scope, same source CASE) so the per-source
   * revenue reconciles with the per-source COUNTS shown in the dashboard's
   * Delivered / Remitted breakdown modals. Do not change the WHERE/CASE here
   * without changing it there — the two must stay in lockstep.
   *
   * Two figures per bucket:
   *   - gross = SUM(total_amount)                    → ties to Gross Order Value
   *   - net   = SUM(total_amount - delivery_fee)     → ties to Remitted (net of delivery fee)
   *
   * Additive and read-only. NOT wired into ROAS — ROAS keeps its own basis.
   */
  async getRevenueBySource(
    startDate?: string,
    endDate?: string,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    effectiveCurrencyCodes?: string[] | null,
  ): Promise<{
    delivered: Record<string, { gross: number; net: number }>;
    remitted: Record<string, { gross: number; net: number }>;
  }> {
    const conditions: SQL[] = [
      inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
      isNull(schema.orders.deletedAt),
    ];
    if (startDate) conditions.push(gte(schema.orders.createdAt, nigeriaDayStart(startDate)));
    if (endDate) conditions.push(lte(schema.orders.createdAt, nigeriaDayEnd(endDate)));
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    {
      const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }

    const sourceCase = sql<string>`CASE
      WHEN ${schema.orders.orderSource} = 'delivered_follow_up' THEN 'delivered_follow_up'
      WHEN ${schema.orders.orderSource} = 'graduated_follow_up' OR ${schema.orders.isFollowUp} = true THEN 'follow-up'
      ELSE COALESCE(${schema.orders.orderSource}, 'edge-form')
    END`;
    // Money in ₦: other countries converted at the current FX rate, never 1:1 (CEO 2026-11-11).
    const ordFx = await this.orderFxToNgn();

    const rows = await this.db
      .select({
        source: sourceCase,
        status: schema.orders.status,
        gross: sql<string>`COALESCE(SUM(${schema.orders.totalAmount} * ${ordFx}), 0)::text`,
        net: sql<string>`COALESCE(SUM((${schema.orders.totalAmount} - COALESCE(${schema.orders.deliveryFee}, 0)) * ${ordFx}), 0)::text`,
      })
      .from(schema.orders)
      .where(and(...conditions))
      .groupBy(sourceCase, schema.orders.status);

    const delivered: Record<string, { gross: number; net: number }> = {};
    const remitted: Record<string, { gross: number; net: number }> = {};
    for (const row of rows) {
      const target = row.status === 'DELIVERED' ? delivered : remitted;
      target[row.source] = { gross: Number(row.gross), net: Number(row.net) };
    }
    return { delivered, remitted };
  }

  async getDeliveriesByProduct(branchId?: string | null, effectiveBranchIds?: string[] | null, effectiveCurrencyCodes?: string[] | null): Promise<
    Array<{
      productId: string;
      productName: string;
      brandName: string | null;
      today: number;
      thisWeek: number;
      thisMonth: number;
    }>
  > {
    const { todayStartUtc, weekStartUtc, monthStartUtc } = OrdersService.lagosPeriodBoundaries();
    // Pre-serialise to ISO strings — raw `sql\`\`` templates don't carry the
    // column-type hint that `gte()` / `lte()` do, so postgres-js can't bind a
    // Date instance and throws "Received an instance of Date".
    const todayIso = todayStartUtc.toISOString();
    const weekIso = weekStartUtc.toISOString();

    const conditions: Parameters<typeof and>[0][] = [
      inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
      gte(schema.orders.deliveredAt, monthStartUtc), // bounds scan to current month
    ];
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    {
      const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }

    const rows = await this.db
      .select({
        productId: schema.orderItems.productId,
        productName: schema.products.name,
        brandName: schema.productCategories.brandName,
        today: sql<number>`COUNT(*) FILTER (WHERE ${schema.orders.deliveredAt} >= ${todayIso}::timestamptz)::int`,
        thisWeek: sql<number>`COUNT(*) FILTER (WHERE ${schema.orders.deliveredAt} >= ${weekIso}::timestamptz)::int`,
        thisMonth: sql<number>`COUNT(*)::int`,
      })
      .from(schema.orderItems)
      .innerJoin(schema.orders, eq(schema.orderItems.orderId, schema.orders.id))
      .innerJoin(schema.products, eq(schema.orderItems.productId, schema.products.id))
      .leftJoin(schema.productCategories, eq(schema.products.categoryId, schema.productCategories.id))
      .where(and(...conditions))
      .groupBy(schema.orderItems.productId, schema.products.name, schema.productCategories.brandName)
      .orderBy(sql`COUNT(*) DESC`);

    return rows.map((r) => ({
      productId: r.productId,
      productName: r.productName,
      brandName: r.brandName ?? null,
      today: r.today ?? 0,
      thisWeek: r.thisWeek ?? 0,
      thisMonth: r.thisMonth ?? 0,
    }));
  }

  /**
   * Per-product order counts for the Product Performance report (Admin →
   * Reports). Groups orders by their line product and returns, for the date
   * window, the funnel counts needed to compute confirmation rate, delivery
   * rate, returns, and carry-over per product.
   *
   * Scoping deliberately MIRRORS the marketing funnel counts in
   * `getStatusCounts(isFollowUp=false, excludeOffline='include-imports',
   * excludeGraduated, excludeCartGraduated)` so a product's totals reconcile
   * with the funnel and dashboard numbers (CLAUDE.md consistency rule):
   *   - soft-deleted rows only count under DELETED (excluded from every rate).
   *   - follow-up + delivered_follow_up + cart-graduated excluded.
   *   - branch scope on servicing_branch_id (P&L / fulfilment branch).
   *
   * Counting semantics (same cohort logic as getCSCloserLeaderboard):
   *   - totalOrders / confirmed / delivered / returned count by `created_at`
   *     in the window, so delivery/confirmation rates stay bounded by 100%.
   *   - carryOver counts orders DELIVERED/REMITTED in the window's final month
   *     but CREATED before that month began (nigeriaCarryOverMonthStart) — the
   *     same definition as the overall carry-over metric.
   *
   * An order with multiple line products contributes to each product it
   * contains (COUNT(DISTINCT orders.id) per product), matching how
   * getDeliveriesByProduct attributes per line.
   */
  async getProductPerformanceCounts(
    startDate?: string,
    endDate?: string,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    effectiveCurrencyCodes?: string[] | null,
  ): Promise<
    Array<{
      productId: string;
      productName: string;
      totalOrders: number;
      confirmedOrders: number;
      deliveredOrders: number;
      returnedOrders: number;
      carryOver: number;
    }>
  > {
    // Funnel scope — identical predicates to getStatusCounts' marketing funnel.
    const conditions: Parameters<typeof and>[0][] = [
      // Soft-deleted rows only ever count under DELETED (never a rate bucket).
      sql`(${schema.orders.deletedAt} IS NULL OR ${schema.orders.status} IN ('DELETED', 'CANCELLED'))`,
      // Exclude graduated follow-ups + delivered/graduated follow-up copies.
      eq(schema.orders.isFollowUp, false),
      sql`(${schema.orders.orderSource} IS DISTINCT FROM 'delivered_follow_up' AND ${schema.orders.orderSource} IS DISTINCT FROM 'graduated_follow_up')`,
      // Exclude cart-graduated orders (they have their own strip).
      sql`NOT (${schema.orders.orderSource} = 'online' OR (${schema.orders.orderSource} IS NULL AND ${schema.orders.cartId} IS NOT NULL AND ${schema.orders.status} IN ('DELIVERED', 'REMITTED')))`,
      // Funnel source set: edge-form + imports (exclude manual offline).
      sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} = 'edge-form' OR ${schema.orders.orderSource} = 'import')`,
    ];
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
    if (cCond) conditions.push(cCond);
    if (startDate) conditions.push(gte(schema.orders.createdAt, nigeriaDayStart(startDate)));
    if (endDate) conditions.push(lte(schema.orders.createdAt, nigeriaDayEnd(endDate)));

    // Per-status predicates (same lists as getCSCloserLeaderboard).
    const confirmedOrBeyond = sql`${schema.orders.status} IN ('CONFIRMED','AGENT_ASSIGNED','DISPATCHED','IN_TRANSIT','DELIVERED','PARTIALLY_DELIVERED','REMITTED','RETURNED','RESTOCKED','WRITTEN_OFF')`;
    const notDeleted = sql`${schema.orders.status} <> 'DELETED'`;
    const deliveredOrRemitted = sql`${schema.orders.status} IN ('DELIVERED','REMITTED')`;
    const returned = sql`${schema.orders.status} = 'RETURNED'`;

    // Carry-over: delivered in the window's final month, created before it.
    // Only meaningful with a bounded window; for all-time it is 0 (no anchor).
    const carryOverStart = endDate ? nigeriaCarryOverMonthStart(nigeriaDayEnd(endDate)) : null;
    const carryOverPredicate =
      carryOverStart != null
        ? sql`(${deliveredOrRemitted} AND ${schema.orders.deliveredAt} >= ${carryOverStart.toISOString()}::timestamptz AND ${schema.orders.createdAt} < ${carryOverStart.toISOString()}::timestamptz)`
        : sql`false`;

    // Carry-over deliveries are, by definition, created BEFORE the window, so
    // the created_at window filter would exclude them. Run carry-over as a
    // separate grouped query without the created_at lower bound.
    const baseConditions = conditions.filter(Boolean);
    const carryOverConditions: Parameters<typeof and>[0][] = [
      sql`(${schema.orders.deletedAt} IS NULL OR ${schema.orders.status} IN ('DELETED', 'CANCELLED'))`,
      eq(schema.orders.isFollowUp, false),
      sql`(${schema.orders.orderSource} IS DISTINCT FROM 'delivered_follow_up' AND ${schema.orders.orderSource} IS DISTINCT FROM 'graduated_follow_up')`,
      sql`NOT (${schema.orders.orderSource} = 'online' OR (${schema.orders.orderSource} IS NULL AND ${schema.orders.cartId} IS NOT NULL AND ${schema.orders.status} IN ('DELIVERED', 'REMITTED')))`,
      sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} = 'edge-form' OR ${schema.orders.orderSource} = 'import')`,
    ];
    if (bCond) carryOverConditions.push(bCond);
    if (cCond) carryOverConditions.push(cCond);

    const [mainRows, carryRows] = await Promise.all([
      this.db
        .select({
          productId: schema.orderItems.productId,
          productName: schema.products.name,
          totalOrders: sql<number>`COUNT(DISTINCT ${schema.orders.id}) FILTER (WHERE ${notDeleted})::int`,
          confirmedOrders: sql<number>`COUNT(DISTINCT ${schema.orders.id}) FILTER (WHERE ${confirmedOrBeyond})::int`,
          deliveredOrders: sql<number>`COUNT(DISTINCT ${schema.orders.id}) FILTER (WHERE ${deliveredOrRemitted})::int`,
          returnedOrders: sql<number>`COUNT(DISTINCT ${schema.orders.id}) FILTER (WHERE ${returned})::int`,
        })
        .from(schema.orderItems)
        .innerJoin(schema.orders, eq(schema.orderItems.orderId, schema.orders.id))
        .innerJoin(schema.products, eq(schema.orderItems.productId, schema.products.id))
        .where(and(...baseConditions))
        .groupBy(schema.orderItems.productId, schema.products.name),
      carryOverStart != null
        ? this.db
            .select({
              productId: schema.orderItems.productId,
              carryOver: sql<number>`COUNT(DISTINCT ${schema.orders.id}) FILTER (WHERE ${carryOverPredicate})::int`,
            })
            .from(schema.orderItems)
            .innerJoin(schema.orders, eq(schema.orderItems.orderId, schema.orders.id))
            .where(and(...carryOverConditions))
            .groupBy(schema.orderItems.productId)
        : Promise.resolve([] as Array<{ productId: string; carryOver: number }>),
    ]);

    const carryByProduct = new Map<string, number>();
    for (const r of carryRows) carryByProduct.set(r.productId, r.carryOver ?? 0);

    return mainRows.map((r) => ({
      productId: r.productId,
      productName: r.productName,
      totalOrders: r.totalOrders ?? 0,
      confirmedOrders: r.confirmedOrders ?? 0,
      deliveredOrders: r.deliveredOrders ?? 0,
      returnedOrders: r.returnedOrders ?? 0,
      carryOver: carryByProduct.get(r.productId) ?? 0,
    }));
  }

  /**
   * Revenue breakdown by day/week/month — CEO dashboard hero stat.
   * Bounded to current month for index-friendly scans; CASE expressions
   * compute the narrower today/week buckets within that range.
   */
  async getRevenueByPeriod(branchId?: string | null, effectiveBranchIds?: string[] | null, effectiveCurrencyCodes?: string[] | null): Promise<{
    today: number;
    thisWeek: number;
    thisMonth: number;
    deliveredThisMonth: number;
  }> {
    const { todayStartUtc, weekStartUtc, monthStartUtc } = OrdersService.lagosPeriodBoundaries();
    // See note in getDeliveriesByProduct — Date interpolation into raw `sql\`\``
    // breaks the postgres-js parameter binder; ISO string + ::timestamptz cast
    // is the safe path.
    const todayIso = todayStartUtc.toISOString();
    const weekIso = weekStartUtc.toISOString();

    const conditions: Parameters<typeof and>[0][] = [
      inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
      gte(schema.orders.deliveredAt, monthStartUtc), // bounds scan to current month
    ];
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    {
      const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }

    // Money in ₦: other countries converted at the current FX rate, never 1:1 (CEO 2026-11-11).
    const ordFx = await this.orderFxToNgn();

    const [row] = await this.db
      .select({
        today: sql<string>`COALESCE(SUM(CASE WHEN ${schema.orders.deliveredAt} >= ${todayIso}::timestamptz THEN CAST(${schema.orders.totalAmount} AS numeric) * ${ordFx} ELSE 0 END), 0)`,
        thisWeek: sql<string>`COALESCE(SUM(CASE WHEN ${schema.orders.deliveredAt} >= ${weekIso}::timestamptz THEN CAST(${schema.orders.totalAmount} AS numeric) * ${ordFx} ELSE 0 END), 0)`,
        thisMonth: sql<string>`COALESCE(SUM(CAST(${schema.orders.totalAmount} AS numeric) * ${ordFx}), 0)`,
        deliveredThisMonth: sql<string>`COUNT(*)`,
      })
      .from(schema.orders)
      .where(and(...conditions));

    return {
      today: Number(row?.today ?? 0),
      thisWeek: Number(row?.thisWeek ?? 0),
      thisMonth: Number(row?.thisMonth ?? 0),
      deliveredThisMonth: Number(row?.deliveredThisMonth ?? 0),
    };
  }

  /**
   * Daily delivered count by `delivered_at` (status DELIVERED only — same as CEO
   * `getDeliveredOrdersTimeSeries`), with the same scope filters as `getOrdersTimeSeriesByCreated`.
   */
  private async getOrdersTimeSeriesByDelivered(
    startDate?: string,
    endDate?: string,
    branchId?: string | null,
    extra?: OrdersAggregateScopeFilters,
    branchScope: 'servicing' | 'marketing' = 'servicing',
    effectiveBranchIds?: string[] | null,
    effectiveCurrencyCodes?: string[] | null,
  ): Promise<{ date: string; deliveredCount: number }[]> {
    const conditions: Parameters<typeof and>[0][] = [
      isNull(schema.orders.deletedAt),
      inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
      sql`${schema.orders.deliveredAt} IS NOT NULL`,
    ];
    if (startDate) conditions.push(gte(schema.orders.deliveredAt, nigeriaDayStart(startDate)));
    if (endDate) conditions.push(lte(schema.orders.deliveredAt, nigeriaDayEnd(endDate)));
    const bCond = this.orderBranchScopeCondition(branchId, branchScope, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    {
      const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }
    appendOrdersAggregateScopeConditions(conditions, {
      mediaBuyerId: extra?.mediaBuyerId,
      assignedCsId: extra?.csCloserId,
      supervisorScope: extra?.supervisorScope,
    });
    if (extra?.logisticsLocationId) conditions.push(eq(schema.orders.logisticsLocationId, extra.logisticsLocationId));
    // NOTE: intentionally do NOT apply extra.status / extra.statuses here.
    // The delivered line shows delivery throughput regardless of which status
    // tab the user is viewing. Adding e.g. `status = 'AGENT_ASSIGNED'` would
    // conflict with the `IN ('DELIVERED','REMITTED')` condition above and
    // return zero rows.
    const dateTrunc = sql`DATE_TRUNC('day', ${schema.orders.deliveredAt})::date`;

    const rows = await this.db
      .select({
        date: dateTrunc,
        deliveredCount: count(),
      })
      .from(schema.orders)
      .where(and(...conditions))
      .groupBy(dateTrunc)
      .orderBy(asc(dateTrunc));

    return rows.map((r) => ({
      date: typeof r.date === 'string' ? r.date.split('T')[0]! : (r.date as Date).toISOString().split('T')[0]!,
      deliveredCount: r.deliveredCount ?? 0,
    }));
  }

  /**
   * Get order volume by creation date plus delivered count by delivery date — used by the CEO
   * overview time-series chart and the "View data in chart" toggle on the per-role order list
   * pages (Marketing / CS / Logistics).
   *
   * Optional `mediaBuyerId` / `csCloserId` / `status` filters mirror the matching filters on
   * `listOrders` so each list page can request a daily series scoped to the table filters.
   *
   * - `orderCount`: grouped by `created_at` (unchanged).
   * - `deliveredCount`: grouped by `delivered_at`, `status = DELIVERED`, same filters and date
   *   window on `delivered_at` (CEO-style delivery throughput; can differ from rows created in
   *   the same window).
   *
   * Returns merged `{ date, orderCount, deliveredCount }[]` sorted ascending by date.
   */
  async getOrdersTimeSeriesByCreated(
    startDate?: string,
    endDate?: string,
    branchId?: string | null,
    extra?: OrdersAggregateScopeFilters,
    branchScope: 'servicing' | 'marketing' = 'servicing',
    effectiveBranchIds?: string[] | null,
    effectiveCurrencyCodes?: string[] | null,
  ): Promise<{ date: string; orderCount: number; deliveredCount: number }[]> {
    // CEO directive 2026-05-23: exclude both DELETED and legacy CANCELLED from default views.
    const conditions: Parameters<typeof and>[0][] = [
      isNull(schema.orders.deletedAt),
      sql`${schema.orders.status} != 'CANCELLED'`,
    ];
    if (startDate) conditions.push(gte(schema.orders.createdAt, nigeriaDayStart(startDate)));
    if (endDate) conditions.push(lte(schema.orders.createdAt, nigeriaDayEnd(endDate)));
    const bCond = this.orderBranchScopeCondition(branchId, branchScope, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    {
      const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }
    appendOrdersAggregateScopeConditions(conditions, {
      mediaBuyerId: extra?.mediaBuyerId,
      assignedCsId: extra?.csCloserId,
      supervisorScope: extra?.supervisorScope,
    });
    if (extra?.logisticsLocationId) conditions.push(eq(schema.orders.logisticsLocationId, extra.logisticsLocationId));
    if (extra?.status) {
      conditions.push(eq(schema.orders.status, extra.status as (typeof schema.orders.$inferSelect)['status']));
    }
    if (extra?.statuses?.length) {
      conditions.push(inArray(schema.orders.status, extra.statuses));
    }
    const dateTrunc = sql`DATE_TRUNC('day', ${schema.orders.createdAt})::date`;

    let createdQuery = this.db
      .select({
        date: dateTrunc,
        orderCount: count(),
      })
      .from(schema.orders)
      .$dynamic();
    if (conditions.length > 0) {
      createdQuery = createdQuery.where(and(...conditions));
    }

    // Created-day counts and delivered-day counts touch the same `orders` table but on
    // independent filters (created_at vs delivered_at) and grouped on different columns,
    // so we run them in parallel rather than sequentially. On a remote DB (~120 ms RTT)
    // this halves the wall-clock for the trend chart endpoint that powers the marketing /
    // CS / logistics order pages — previously the slowest call in the secondary fan-out
    // because it was a single 1-RTT-per-step waterfall with `db ≈ total`.
    const [createdRows, delivered] = await Promise.all([
      createdQuery.groupBy(dateTrunc).orderBy(asc(dateTrunc)),
      this.getOrdersTimeSeriesByDelivered(startDate, endDate, branchId, extra, branchScope, effectiveBranchIds, effectiveCurrencyCodes),
    ]);

    const created = createdRows.map((r) => ({
      date: typeof r.date === 'string' ? r.date.split('T')[0]! : (r.date as Date).toISOString().split('T')[0]!,
      orderCount: r.orderCount ?? 0,
    }));

    const byDate = new Map<string, { date: string; orderCount: number; deliveredCount: number }>();
    for (const row of created) {
      byDate.set(row.date, { date: row.date, orderCount: row.orderCount, deliveredCount: 0 });
    }
    for (const row of delivered) {
      const existing = byDate.get(row.date);
      if (existing) {
        existing.deliveredCount = row.deliveredCount;
      } else {
        byDate.set(row.date, { date: row.date, orderCount: 0, deliveredCount: row.deliveredCount });
      }
    }

    return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
  }

  /**
   * Release expired order locks (called periodically or before dispatch).
   * Orders locked for > 15 min are auto-released.
   * When actorId is provided (e.g. from tRPC), audit trail records that user; otherwise system/cron.
   */
  async releaseExpiredLocks(actorId?: string | null): Promise<{ releasedCount: number }> {
    const run = async (
      dbOrTx: PostgresJsDatabase<typeof schema> | Parameters<Parameters<PostgresJsDatabase<typeof schema>['transaction']>[0]>[0],
    ) =>
      dbOrTx
        .update(schema.orders)
        .set({ lockedUntil: null, lockedBy: null, updatedAt: new Date() })
        .where(
          and(
            sql`${schema.orders.lockedUntil} IS NOT NULL`,
            sql`${schema.orders.lockedUntil} < NOW()`,
          ),
        )
        .returning();

    const released = await withActor(this.db, { id: actorId ?? SYSTEM_ACTOR_ID }, run);

    return { releasedCount: released.length };
  }

  /**
   * Check for inactive Sales closers (no action for > 10 min).
   * Returns agent IDs that should receive an inactivity alert.
   *
   * Implementation note (perf): previously this issued **one COUNT per agent**
   * inside a sequential `for` loop, so on a Mac dev box hitting a remote DB
   * with 12 active agents it spent 12 × ~120ms RTT before returning. Called
   * from `dashboard.quickOverview` on every admin landing — the latency hit
   * the SuperAdmin/Admin home page directly.
   *
   * The rewrite collapses everything into **2 queries in parallel**:
   *   1) all active CS_CLOSER rows (id, name, lastActionAt),
   *   2) one grouped COUNT keyed on `assigned_cs_id` for orders in pending
   *      CS statuses, restricted to the same agent set via `IN (...)`.
   * Constant 2 RTTs regardless of agent count.
   */
  async getInactiveAgents(thresholdMinutes = 10, branchId?: string | null, effectiveBranchIds?: string[] | null, effectiveCurrencyCodes?: string[] | null) {
    const threshold = new Date(Date.now() - thresholdMinutes * 60 * 1000);

    const needsBranchJoin = branchId || (!branchId && effectiveBranchIds?.length);
    const agents = await (needsBranchJoin
      ? this.db
          .select({
            id: schema.users.id,
            name: schema.users.name,
            lastActionAt: schema.users.lastActionAt,
          })
          .from(schema.users)
          .innerJoin(
            schema.userBranches,
            and(
              eq(schema.userBranches.userId, schema.users.id),
              ...(branchId
                ? [eq(schema.userBranches.branchId, branchId)]
                : effectiveBranchIds?.length
                  ? [inArray(schema.userBranches.branchId, effectiveBranchIds)]
                  : []),
            ),
          )
          .where(
            and(
              eq(schema.users.role, 'CS_CLOSER'),
              eq(schema.users.status, 'ACTIVE'),
            ),
          )
      : this.db
          .select({
            id: schema.users.id,
            name: schema.users.name,
            lastActionAt: schema.users.lastActionAt,
          })
          .from(schema.users)
          .where(
            and(
              eq(schema.users.role, 'CS_CLOSER'),
              eq(schema.users.status, 'ACTIVE'),
            ),
          ));

    if (agents.length === 0) return [];

    const agentIds = agents.map((a) => a.id);
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
    const pendingRows = await this.db
      .select({
        agentId: schema.orders.assignedCsId,
        count: count(),
      })
      .from(schema.orders)
      .where(
        and(
          isNull(schema.orders.deletedAt),
          inArray(schema.orders.assignedCsId, agentIds),
          inArray(schema.orders.status, ['UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED']),
          ...(bCond ? [bCond] : []),
          ...(cCond ? [cCond] : []),
        ),
      )
      .groupBy(schema.orders.assignedCsId);

    const pendingByAgent = new Map<string, number>();
    for (const row of pendingRows) {
      if (row.agentId) pendingByAgent.set(row.agentId, Number(row.count) || 0);
    }

    const inactive: Array<{
      agentId: string;
      agentName: string;
      lastActionAt: Date | null;
      pendingCount: number;
    }> = [];
    for (const agent of agents) {
      const pendingCount = pendingByAgent.get(agent.id) ?? 0;
      const hasPending = pendingCount > 0;
      const isIdle = !agent.lastActionAt || agent.lastActionAt < threshold;
      if (hasPending && isIdle) {
        inactive.push({
          agentId: agent.id,
          agentName: agent.name,
          lastActionAt: agent.lastActionAt,
          pendingCount,
        });
      }
    }

    return inactive;
  }

  /**
   * Get Sales closer leaderboard — performance metrics for ranking.
   * period: 'this_month' (default) or 'all_time'; optional startDate/endDate override for custom range.
   *
   * Implementation note (perf): previously this issued **6 queries per agent**
   * (engaged, confirmed, cancelled, delivered, call count, avg call duration)
   * inside a `Promise.all(agents.map(...))`, so leaderboard latency grew
   * linearly with the active CS_CLOSER count and routinely dominated the CS
   * dashboard load (~22s `db` time observed in dev logs).
   *
   * The rewrite collapses everything into **3 grouped aggregations** by
   * `assigned_cs_id` / `agent_id` using Postgres `FILTER (WHERE …)` clauses:
   *   1) order metrics by created_at window (engaged / confirmed / cancelled),
   *   2) delivered metrics by delivered_at window,
   *   3) call metrics (count + AVG duration of COMPLETED calls).
   * Total round-trips: 3 (in parallel) regardless of how many agents exist.
   * Output shape, sort, and counted-status semantics are unchanged.
   */
  async getCSCloserLeaderboard(
    period: 'this_month' | 'all_time' = 'this_month',
    startDate?: string,
    endDate?: string,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    /** Filter leaderboard to specific order categories. Empty/undefined = all. */
    categories?: string[] | null,
    effectiveCurrencyCodes?: string[] | null,
    /**
     * Count follow-up and cart orders from their own tables (every status),
     * instead of only their graduated copies in `orders`. Same definition as
     * the CS dashboard TOTAL ORDERS strip, so Team Analysis matches it. Off by
     * default: performance-mode dispatch ranks closers with this leaderboard.
     */
    opts?: {
      includePipelineTables?: boolean;
      /**
       * Which closer accounts get a row. 'active' (default) = ACTIVE accounts
       * only, as before: performance-mode dispatch ranks closers with this list
       * and must never pick a deactivated one. 'inactive' / 'all' add closers
       * whose account is no longer ACTIVE, but only when they have orders or
       * calls in the period, so their history stays visible after they leave.
       */
      staffStatus?: StaffStatusFilter;
    },
  ) {
    const includePipelineTables = opts?.includePipelineTables === true;
    const staffStatus: StaffStatusFilter = opts?.staffStatus ?? 'active';
    const useCustomRange = startDate && endDate;
    const periodStart = useCustomRange
      ? nigeriaDayStart(startDate)
      : period === 'this_month'
        ? new Date(new Date().getFullYear(), new Date().getMonth(), 1)
        : null;
    const periodEnd: Date | null = useCustomRange ? nigeriaDayEnd(endDate) : null;

    const closerStatusCond =
      staffStatus === 'active'
        ? eq(schema.users.status, 'ACTIVE')
        : staffStatus === 'inactive'
          ? sql`${schema.users.status} NOT IN ('ACTIVE', 'PENDING')`
          : sql`${schema.users.status} <> 'PENDING'`;
    const needsBranchJoin = branchId || (!branchId && effectiveBranchIds?.length);
    const agentRows = await (needsBranchJoin
      ? this.db
          .select({ id: schema.users.id, name: schema.users.name, status: schema.users.status })
          .from(schema.users)
          .innerJoin(
            schema.userBranches,
            and(
              eq(schema.userBranches.userId, schema.users.id),
              ...(branchId
                ? [eq(schema.userBranches.branchId, branchId)]
                : effectiveBranchIds?.length
                  ? [inArray(schema.userBranches.branchId, effectiveBranchIds)]
                  : []),
            ),
          )
          .where(
            and(
              eq(schema.users.role, 'CS_CLOSER'),
              closerStatusCond,
            ),
          )
      : this.db
          .select({ id: schema.users.id, name: schema.users.name, status: schema.users.status })
          .from(schema.users)
          .where(
            and(
              eq(schema.users.role, 'CS_CLOSER'),
              closerStatusCond,
            ),
          ));

    // A closer on several branches of the scope joins once per branch: one row each.
    const agents = [...new Map(agentRows.map((a) => [a.id, a])).values()];
    if (agents.length === 0) return [];
    const agentIds = agents.map((a) => a.id);

    // Predicate templates — Postgres `FILTER (WHERE …)` evaluates per row inside
    // a single grouped aggregate, so we never materialize per-agent subqueries.
    // One status list for every source (orders, follow_up_orders, cart_orders).
    const CONFIRMED_OR_BEYOND = ['CONFIRMED', 'AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT', 'DELIVERED', 'PARTIALLY_DELIVERED', 'REMITTED', 'RETURNED', 'RESTOCKED', 'WRITTEN_OFF'];
    const DELIVERED_OR_REMITTED = ['DELIVERED', 'REMITTED'];
    type StatusColumn = typeof schema.orders.status | typeof schema.followUpOrders.status | typeof schema.cartOrders.status;
    const statusIn = (col: StatusColumn, list: string[]) => sql`${col}::text IN (${sql.join(list.map((v) => sql`${v}`), sql`, `)})`;
    const confirmedOrBeyond = statusIn(schema.orders.status, CONFIRMED_OR_BEYOND);
    // DELETED is an editorial action (test/fake/mistake orders), never a business
    // outcome — it must NOT appear in any rate's numerator or denominator. We still
    // surface legacy CANCELLED rejections (pre-2026-05-23 directive) as a real outcome.
    const legacyCancelled = sql`${schema.orders.status} = 'CANCELLED'`;
    const notDeleted = sql`${schema.orders.status} <> 'DELETED'`;
    const deliveredOrRemitted = statusIn(schema.orders.status, DELIVERED_OR_REMITTED);
    const callCompleted = sql`${schema.callLogs.callStatus} = 'COMPLETED'`;

    // Date range conditions reused inside each grouped query's WHERE clause.
    // Cohort semantics: both engaged and delivered count by `createdAt` so DR
    // is bounded by 100%. Counting deliveries by `deliveredAt` while engaged
    // counts by `createdAt` let cross-period deliveries push DR past 100% and
    // unfairly inflated agents in performance-mode dispatch ranking.
    const orderDateFilter = periodStart
      ? periodEnd
        ? and(gte(schema.orders.createdAt, periodStart), lte(schema.orders.createdAt, periodEnd))
        : gte(schema.orders.createdAt, periodStart)
      : undefined;
    const callLogsDateFilter = periodStart
      ? periodEnd
        ? and(gte(schema.callLogs.startedAt, periodStart), lte(schema.callLogs.startedAt, periodEnd))
        : gte(schema.callLogs.startedAt, periodStart)
      : undefined;

    // Category filter: scope leaderboard to specific order pipelines.
    // Each category maps to DB conditions on orderSource / isFollowUp.
    const categoryConditions: ReturnType<typeof sql>[] = [];
    if (categories?.length) {
      const clauses: ReturnType<typeof sql>[] = [];
      for (const cat of categories) {
        if (cat === 'funnel') clauses.push(sql`(${schema.orders.isFollowUp} = false AND (${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} = 'edge-form'))`);
        if (cat === 'offline') clauses.push(sql`(${schema.orders.isFollowUp} = false AND ${schema.orders.orderSource} = 'offline')`);
        if (cat === 'follow_up') clauses.push(sql`(${schema.orders.isFollowUp} = true)`);
        if (cat === 'cart') clauses.push(sql`(${schema.orders.orderSource} = 'online')`);
        if (cat === 'delivered_follow_up') clauses.push(sql`(${schema.orders.orderSource} IN ('delivered_follow_up', 'graduated_follow_up'))`);
      }
      if (clauses.length === 1) {
        categoryConditions.push(clauses[0]!);
      } else if (clauses.length > 1) {
        categoryConditions.push(sql`(${sql.join(clauses, sql` OR `)})`);
      }
    }
    // Order counts only (calls keep `categoryConditions`): with pipeline tables,
    // the graduated follow-up / cart copies in `orders` are swapped for their
    // source tables (every status), exactly as the dashboard's excludeGraduated
    // + excludeCartGraduated do, so nothing is counted twice.
    const orderCountConditions = includePipelineTables
      ? [
          ...categoryConditions,
          sql`${schema.orders.isFollowUp} = false AND ${schema.orders.orderSource} IS DISTINCT FROM 'graduated_follow_up' AND NOT ${isCartGraduatedCopy()}`,
        ]
      : categoryConditions;
    const includeFollowUpTable = includePipelineTables && (!categories?.length || categories.includes('follow_up'));
    const includeCartTable = includePipelineTables && (!categories?.length || categories.includes('cart'));

    // Include all orders (normal + follow-up) in agent metrics so that
    // delivered follow-up orders count toward CS delivery performance and
    // the engaged denominator stays consistent (CEO 2026-06-09).
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
    const orderWhere = and(
      inArray(schema.orders.assignedCsId, agentIds),
      ...(bCond ? [bCond] : []),
      ...(cCond ? [cCond] : []),
      ...(orderDateFilter ? [orderDateFilter] : []),
      ...orderCountConditions,
    );
    const deliveredWhere = and(
      inArray(schema.orders.assignedCsId, agentIds),
      deliveredOrRemitted,
      ...(bCond ? [bCond] : []),
      ...(cCond ? [cCond] : []),
      ...(orderDateFilter ? [orderDateFilter] : []),
      ...orderCountConditions,
    );

    // Follow-up / cart table rows per closer: same branch, country and period
    // scope as `orders`. Engaged excludes DELETED/CANCELLED like the dashboard.
    const pipelineTableCounts = (table: typeof schema.followUpOrders | typeof schema.cartOrders) => {
      const tb = branchScopeCondition(table.servicingBranchId, branchId, effectiveBranchIds);
      const tc = countryScopeCondition(table.currencyCode, effectiveCurrencyCodes);
      return this.db
        .select({
          agentId: table.assignedCsId,
          engaged: sql<number>`COUNT(*) FILTER (WHERE NOT ${statusIn(table.status, ['DELETED', 'CANCELLED'])})::int`,
          confirmed: sql<number>`COUNT(*) FILTER (WHERE ${statusIn(table.status, CONFIRMED_OR_BEYOND)})::int`,
          delivered: sql<number>`COUNT(*) FILTER (WHERE ${statusIn(table.status, DELIVERED_OR_REMITTED)})::int`,
        })
        .from(table)
        .where(
          and(
            inArray(table.assignedCsId, agentIds),
            isNull(table.deletedAt),
            ...(tb ? [tb] : []),
            ...(tc ? [tc] : []),
            ...(periodStart ? [gte(table.createdAt, periodStart)] : []),
            ...(periodEnd ? [lte(table.createdAt, periodEnd)] : []),
          ),
        )
        .groupBy(table.assignedCsId);
    };
    type PipelineRow = { agentId: string | null; engaged: number; confirmed: number; delivered: number };
    const noRows = Promise.resolve([] as PipelineRow[]);

    const [orderRows, deliveredRows, callRows, followUpRows, cartRows] = await Promise.all([
      this.db
        .select({
          agentId: schema.orders.assignedCsId,
          // `engaged` = all orders this CS handled in period, with DELETED excluded.
          // Without the filter, DELETED test/fake orders silently inflate the
          // workload denominator and drag every CS's CR down.
          engaged: sql<number>`COUNT(*) FILTER (WHERE ${notDeleted})::int`,
          confirmed: sql<number>`COUNT(*) FILTER (WHERE ${confirmedOrBeyond})::int`,
          cancelled: sql<number>`COUNT(*) FILTER (WHERE ${legacyCancelled})::int`,
        })
        .from(schema.orders)
        .where(orderWhere)
        .groupBy(schema.orders.assignedCsId),
      this.db
        .select({
          agentId: schema.orders.assignedCsId,
          delivered: sql<number>`COUNT(*)::int`,
        })
        .from(schema.orders)
        .where(deliveredWhere)
        .groupBy(schema.orders.assignedCsId),
      // When categories are active, call logs must join orders to scope by orderSource.
      // When branch-scoped (branchId or effectiveBranchIds), also requires the join.
      // Only the no-branch+no-category path can skip the join for efficiency.
      bCond || cCond || categoryConditions.length
        ? this.db
            .select({
              agentId: schema.callLogs.agentId,
              callsMade: sql<number>`COUNT(*)::int`,
              avgDuration: sql<number>`COALESCE(AVG(${schema.callLogs.durationSeconds}) FILTER (WHERE ${callCompleted}), 0)::numeric`,
            })
            .from(schema.callLogs)
            .innerJoin(schema.orders, eq(schema.callLogs.orderId, schema.orders.id))
            .where(
              and(
                inArray(schema.callLogs.agentId, agentIds),
                ...(bCond ? [bCond] : []),
                ...(cCond ? [cCond] : []),
                ...(callLogsDateFilter ? [callLogsDateFilter] : []),
                ...categoryConditions,
              ),
            )
            .groupBy(schema.callLogs.agentId)
        : this.db
            .select({
              agentId: schema.callLogs.agentId,
              callsMade: sql<number>`COUNT(*)::int`,
              avgDuration: sql<number>`COALESCE(AVG(${schema.callLogs.durationSeconds}) FILTER (WHERE ${callCompleted}), 0)::numeric`,
            })
            .from(schema.callLogs)
            .where(
              and(
                inArray(schema.callLogs.agentId, agentIds),
                ...(callLogsDateFilter ? [callLogsDateFilter] : []),
              ),
            )
            .groupBy(schema.callLogs.agentId),
      includeFollowUpTable ? pipelineTableCounts(schema.followUpOrders) : noRows,
      includeCartTable ? pipelineTableCounts(schema.cartOrders) : noRows,
    ]);

    type OrderAgg = { engaged: number; confirmed: number; cancelled: number };
    const orderByAgent = new Map<string, OrderAgg>();
    for (const r of orderRows) {
      if (!r.agentId) continue;
      orderByAgent.set(r.agentId, {
        engaged: Number(r.engaged) || 0,
        confirmed: Number(r.confirmed) || 0,
        cancelled: Number(r.cancelled) || 0,
      });
    }
    const deliveredByAgent = new Map<string, number>();
    for (const r of deliveredRows) {
      if (!r.agentId) continue;
      deliveredByAgent.set(r.agentId, Number(r.delivered) || 0);
    }
    for (const r of [...followUpRows, ...cartRows]) {
      if (!r.agentId) continue;
      const ord = orderByAgent.get(r.agentId) ?? { engaged: 0, confirmed: 0, cancelled: 0 };
      ord.engaged += Number(r.engaged) || 0;
      ord.confirmed += Number(r.confirmed) || 0;
      orderByAgent.set(r.agentId, ord);
      deliveredByAgent.set(r.agentId, (deliveredByAgent.get(r.agentId) ?? 0) + (Number(r.delivered) || 0));
    }
    type CallAgg = { callsMade: number; avgDurationSeconds: number };
    const callsByAgent = new Map<string, CallAgg>();
    for (const r of callRows) {
      if (!r.agentId) continue;
      callsByAgent.set(r.agentId, {
        callsMade: Number(r.callsMade) || 0,
        avgDurationSeconds: Number(r.avgDuration) || 0,
      });
    }

    const leaderboard = agents.map((agent) => {
      const ord = orderByAgent.get(agent.id) ?? { engaged: 0, confirmed: 0, cancelled: 0 };
      const ordersDelivered = deliveredByAgent.get(agent.id) ?? 0;
      const callAgg = callsByAgent.get(agent.id) ?? { callsMade: 0, avgDurationSeconds: 0 };

      // CR = confirmed (includes delivered+remitted) / total real workload
      // (DELETED already excluded from `engaged`).
      // DR = delivered / total — same denominator as CR for consistency.
      const confirmationRate = ord.engaged > 0 ? (ord.confirmed / ord.engaged) * 100 : 0;
      const deliveryRate = ord.engaged > 0 ? (ordersDelivered / ord.engaged) * 100 : 0;

      return {
        agentId: agent.id,
        agentName: agent.name,
        /** Account is ACTIVE. False for a deactivated closer shown for their history. */
        isActive: agent.status === 'ACTIVE',
        ordersEngaged: ord.engaged,
        ordersConfirmed: ord.confirmed,
        ordersCancelled: ord.cancelled,
        ordersDelivered,
        callsMade: callAgg.callsMade,
        confirmationRate,
        deliveryRate,
        avgCallDurationSeconds: Math.round(callAgg.avgDurationSeconds),
      };
    });

    // A closer who is no longer active only gets a row for a period they worked.
    const visible = leaderboard.filter(
      (r) => r.isActive || r.ordersEngaged > 0 || r.ordersDelivered > 0 || r.callsMade > 0,
    );

    visible.sort((a, b) => {
      if (b.deliveryRate !== a.deliveryRate) return b.deliveryRate - a.deliveryRate;
      return b.confirmationRate - a.confirmationRate;
    });

    return visible;
  }

  // ============================================
  // Private Methods
  // ============================================

  /**
   * Effective CS_DISPATCH_STRATEGY + CS_CLAIM_CAP for a CS squad (`branch_team_settings`), else system defaults.
   */
  private async getEffectiveCsDispatchStrategy(teamId: string | null): Promise<{
    strategy: string;
    claimCap: number;
  }> {
    const [globalStrategyRow, globalCapRow] = await Promise.all([
      this.settingsService.get('CS_DISPATCH_STRATEGY'),
      this.settingsService.get('CS_CLAIM_CAP'),
    ]);
    const globalStrategy = (globalStrategyRow?.strategy as string | undefined) ?? 'manual';
    const globalCap = typeof globalCapRow?.cap === 'number' ? globalCapRow.cap : 2;

    if (!teamId) {
      return { strategy: globalStrategy, claimCap: globalCap };
    }

    const [stratEff, capEff] = await Promise.all([
      this.settingsService.getEffectiveTeamSetting(teamId, 'CS_DISPATCH_STRATEGY'),
      this.settingsService.getEffectiveTeamSetting(teamId, 'CS_CLAIM_CAP'),
    ]);

    const strategy =
      stratEff.value?.strategy !== undefined && stratEff.value?.strategy !== null
        ? String(stratEff.value.strategy)
        : globalStrategy;

    const capRaw = capEff.value?.cap;
    const claimCap = typeof capRaw === 'number' ? capRaw : globalCap;

    return { strategy, claimCap };
  }

  /**
   * Assign a single UNPROCESSED order to the best available Sales closer using the configured
   * dispatch strategy. Used by auto-dispatch on creation and by distributeUnassignedOrders.
   * Returns true if the order was assigned, false if no eligible closer was found.
   */
  private async assignOrderToBestAvailableAgent(orderId: string): Promise<boolean> {
    const [orderRow] = await this.db
      .select({
        branchId: schema.orders.branchId,
        customerName: schema.orders.customerName,
        totalAmount: schema.orders.totalAmount,
        currencyCode: schema.orders.currencyCode,
      })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);

    const branchId = orderRow?.branchId ?? null;

    const [firstLine] = await this.db
      .select({ productId: schema.orderItems.productId })
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, orderId))
      .orderBy(asc(schema.orderItems.createdAt))
      .limit(1);
    const primaryProductId = firstLine?.productId ?? null;

    const routing =
      branchId != null
        ? await this.csOrderRouting.resolveRoutingForDispatch(
            branchId,
            primaryProductId,
            orderId,
            orderRow?.currencyCode ?? null,
          )
        : null;

    // Routing winner: when a routing rule resolved (`routing != null`), respect
    // its `servicingBranchId` — including an explicit `null` which means
    // "org-wide pool" (SPLIT_ALL_BRANCHES). Only fall back to the order's own
    // branch when no routing was resolved at all (e.g., orders without a
    // branch_id where `resolveRoutingForDispatch` short-circuits to null).
    const servicingBranchId: string | null = routing
      ? routing.servicingBranchId
      : (branchId ?? null);

    // COMPANY BOUNDARY — a null servicingBranchId means "org-wide pool"
    // (SPLIT_ALL_BRANCHES). Left unscoped, getCSCloserWorkloads falls through to
    // every active CS_CLOSER in the system, so an order in one company could be
    // auto-assigned to a closer in another — who then works it and calls that
    // customer. Confine the pool to the order's own company; "all branches"
    // means all branches WITHIN the company, never across.
    let companyBranchIds: string[] | null = null;
    if (servicingBranchId == null && branchId) {
      const rows = await this.db
        .select({ id: schema.branches.id })
        .from(schema.branches)
        .where(
          sql`${schema.branches.groupId} IS NOT DISTINCT FROM (SELECT group_id FROM branches WHERE id = ${branchId})`,
        );
      companyBranchIds = rows.map((r) => r.id);
    }

    const workloads = await this.getCSCloserWorkloads(servicingBranchId ?? undefined, companyBranchIds, {
      pendingCountsAcrossAllBranches: routing?.crossBranchServicing === true,
    });
    let available = [...workloads];
    if (available.length === 0) return false;

    const restrict = routing?.restrictToCloserIds;
    if (Array.isArray(restrict) && restrict.length > 0) {
      const rs = new Set(restrict);
      const narrowed = available.filter((w) => rs.has(w.agentId));
      if (narrowed.length > 0) available = narrowed;
    }

    const { strategy: dispatchMode } = await this.getEffectiveCsDispatchStrategy(
      routing?.dispatchSettingsTeamId ?? null,
    );
    if (dispatchMode === 'manual' || dispatchMode === 'claim') {
      return false;
    }

    const strategy = dispatchMode === 'performance' ? 'performance' : 'load_balanced';

    if (strategy === 'performance') {
      const leaderboard = await this.getCSCloserLeaderboard('this_month');
      const perfMap = new Map(
        leaderboard.map((e) => [e.agentId, { deliveryRate: e.deliveryRate, confirmationRate: e.confirmationRate }]),
      );
      available.sort((a, b) => {
        const aPerf = perfMap.get(a.agentId) ?? { deliveryRate: 0, confirmationRate: 0 };
        const bPerf = perfMap.get(b.agentId) ?? { deliveryRate: 0, confirmationRate: 0 };
        if (bPerf.deliveryRate !== aPerf.deliveryRate) return bPerf.deliveryRate - aPerf.deliveryRate;
        if (bPerf.confirmationRate !== aPerf.confirmationRate) return bPerf.confirmationRate - aPerf.confirmationRate;
        if (a.pendingCount !== b.pendingCount) return a.pendingCount - b.pendingCount;
        const aTime = a.lastActionAt?.getTime() ?? 0;
        const bTime = b.lastActionAt?.getTime() ?? 0;
        return aTime - bTime;
      });
    } else {
      available.sort((a, b) => {
        if (a.pendingCount !== b.pendingCount) return a.pendingCount - b.pendingCount;
        const aTime = a.lastActionAt?.getTime() ?? 0;
        const bTime = b.lastActionAt?.getTime() ?? 0;
        return aTime - bTime;
      });
    }

    const targetAgent = available[0];
    if (!targetAgent) return false;

    await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
      await tx
        .update(schema.orders)
        .set({ assignedCsId: targetAgent.agentId, status: 'CS_ASSIGNED', updatedAt: new Date() })
        .where(eq(schema.orders.id, orderId));
    });

    this.events.emitToUser(targetAgent.agentId, 'order:assigned', { orderId });
    this.events.emitToRoom('cs-all', 'order:assigned', { orderId }, servicingBranchId ?? null);
    this.notifications.enqueueCreate({
      userId: targetAgent.agentId,
      type: 'order:assigned',
      title: 'Order assigned to you',
      body: this.formatAssignedOrderBody({
        customerName: orderRow?.customerName ?? null,
        totalAmount: orderRow?.totalAmount ?? null,
        currencyCode: orderRow?.currencyCode ?? 'NGN',
      }),
      data: {
        orderId,
        customerName: orderRow?.customerName ?? null,
        totalAmount: orderRow?.totalAmount ?? null,
        assignedBy: 'Auto-dispatch',
      },
    });

    // Timeline event: auto-assigned
    void this.writeTimelineEvent({
      orderId,
      eventType: 'ORDER_AUTO_ASSIGNED',
      actorId: targetAgent.agentId,
      actorName: targetAgent.agentName,
      description: `Auto-assigned to ${targetAgent.agentName}`,
      metadata: { agentId: targetAgent.agentId, strategy },
      branchId: orderRow?.branchId ?? null,
    });

    return true;
  }

  /**
   * Auto-dispatch a new order to a Sales closer.
   * Strategy is configurable via system setting CS_DISPATCH_STRATEGY:
   * - manual (default): no auto-assignment; orders sit UNPROCESSED until HoCS assigns them.
   * - load_balanced: lowest pending count first, then most idle.
   * - performance: prioritise agents with higher delivery rate and confirmation rate (this month).
   * - claim: no auto-assignment; orders stay UNPROCESSED in the claim queue for agents to grab.
   */
  private async autoDispatchToCS(orderId: string) {
    await this.releaseExpiredLocks();

    const [orderRow] = await this.db
      .select({ branchId: schema.orders.branchId, currencyCode: schema.orders.currencyCode })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    const branchId = orderRow?.branchId ?? null;

    const [firstLine] = await this.db
      .select({ productId: schema.orderItems.productId })
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, orderId))
      .orderBy(asc(schema.orderItems.createdAt))
      .limit(1);
    const primaryProductId = firstLine?.productId ?? null;

    const routing =
      branchId != null
        ? await this.csOrderRouting.resolveRoutingForDispatch(
            branchId,
            primaryProductId,
            orderId,
            orderRow?.currencyCode ?? null,
          )
        : null;
    const { strategy } = await this.getEffectiveCsDispatchStrategy(routing?.dispatchSettingsTeamId ?? null);

    if (strategy === 'manual') {
      // Manual mode: no auto-assignment and no claim broadcast. Order remains UNPROCESSED
      // in the HoCS unassigned queue for manual assignment via Hot Swap.
      return;
    }

    if (strategy === 'claim') {
      // Claim mode: leave order in UNPROCESSED, broadcast to claim queue.
      // Scope to the servicing branch the routing rule resolved (falls back to
      // the order's owner branch when no rule matched).
      this.events.emitToRoom(
        'cs-all',
        'order:claim_available',
        { orderId },
        routing?.servicingBranchId ?? branchId,
      );
      return;
    }

    await this.assignOrderToBestAvailableAgent(orderId);
  }

  /**
   * Claim an order from the claim queue. Atomic lock prevents double-claiming.
   */
  async claimOrder(orderId: string, actor: SessionUser): Promise<{ success: boolean; message?: string }> {
    if (actor.role !== 'CS_CLOSER') {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Only Sales closers can claim orders' });
    }

    // Atomic claim using Postgres row lock (FOR UPDATE SKIP LOCKED)
    const now = new Date();
    const lockExpiry = new Date(now.getTime() + 15 * 60 * 1000);

    const claimedOrder = await withActor(this.db, actor, async (tx) => {
      return tx.execute<{ id: string }>(
        sql`
          UPDATE orders
          SET
            assigned_cs_id = ${actor.id},
            status = 'CS_ASSIGNED',
            locked_by = ${actor.id},
            locked_until = ${lockExpiry},
            updated_at = NOW()
          WHERE id = ${orderId}
            AND status = 'UNPROCESSED'
            AND (locked_until IS NULL OR locked_until < NOW())
          RETURNING id
        `,
      );
    });

    if (!claimedOrder || claimedOrder.length === 0) {
      return { success: false, message: 'Order already claimed by another agent or no longer available.' };
    }

    const [claimedRow] = await this.db
      .select({
        customerName: schema.orders.customerName,
        servicingBranchId: schema.orders.servicingBranchId,
      })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);

    this.events.emitToUser(actor.id, 'order:assigned', {
      orderId,
      customerName: claimedRow?.customerName ?? undefined,
    });
    this.events.emitToRoom('cs-all', 'order:assigned', {
      orderId,
      customerName: claimedRow?.customerName ?? undefined,
    }, claimedRow?.servicingBranchId ?? actor.currentBranchId ?? null);
    this.events.emitToRoom('cs-all', 'order:status_changed', {
      orderId,
      oldStatus: 'UNPROCESSED',
      newStatus: 'CS_ASSIGNED',
      assignedCsId: actor.id,
    }, actor.currentBranchId ?? null);

    this.notifications.enqueueCreate({
      userId: actor.id,
      type: 'order:assigned',
      title: 'Order assigned to you',
      body: 'You claimed this order from the queue. Please attend to it.',
      data: { orderId },
    });

    void this.writeTimelineEvent({
      orderId,
      eventType: 'ORDER_CLAIMED',
      actorId: actor.id,
      actorName: actor.name,
      description: `${actor.name} claimed this order`,
      metadata: { agentId: actor.id, mode: 'claim' },
      branchId: claimedRow?.servicingBranchId ?? actor.currentBranchId ?? null,
    });

    return { success: true };
  }

  /**
   * Get all UNPROCESSED orders available for claiming (claim mode only).
   * Sorted oldest-first so longer-waiting orders are visible first.
   */
  async getClaimQueue(branchId?: string | null, effectiveBranchIds?: string[] | null, effectiveCurrencyCodes?: string[] | null): Promise<Array<{
    id: string;
    customerName: string;
    createdAt: Date;
    status: string;
    totalAmount: string | null;
    productSummary: string;
  }>> {
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
    const orders = await this.db
      .select({
        id: schema.orders.id,
        customerName: schema.orders.customerName,
        createdAt: schema.orders.createdAt,
        status: schema.orders.status,
        totalAmount: schema.orders.totalAmount,
        currencyCode: schema.orders.currencyCode,
      })
      .from(schema.orders)
      .where(
        and(
          eq(schema.orders.status, 'UNPROCESSED'),
          sql`(${schema.orders.lockedUntil} IS NULL OR ${schema.orders.lockedUntil} < NOW())`,
          ...(bCond ? [bCond] : []),
          ...(cCond ? [cCond] : []),
        ),
      )
      .orderBy(asc(schema.orders.createdAt))
      .limit(100);

    return orders.map((o) => ({
      ...o,
      totalAmount: o.totalAmount != null ? String(o.totalAmount) : null,
      productSummary: '',
    }));
  }

  /**
   * Distribute all UNPROCESSED (unassigned) orders to Sales closers using the same algorithm as
   * auto-dispatch. Manual fallback when assignment on order creation did not run or failed.
   * Restricted to Head of CS and SuperAdmin.
   */
  async distributeUnassignedOrders(actor: SessionUser): Promise<{ distributed: number }> {
    await this.releaseExpiredLocks(actor.id);

    const unassigned = await this.db
      .select({ id: schema.orders.id })
      .from(schema.orders)
      .where(eq(schema.orders.status, 'UNPROCESSED'))
      .orderBy(asc(schema.orders.createdAt));

    let distributed = 0;
    for (const row of unassigned) {
      const assigned = await this.assignOrderToBestAvailableAgent(row.id);
      if (assigned) distributed++;
    }

    if (distributed > 0) {
      this.events.emitToRoom('cs-all', 'order:assignments_changed', { distributed }, actor.currentBranchId ?? null);
    }
    return { distributed };
  }

  /**
   * Validate transition gates.
   * Each transition has specific requirements that must be met.
   */
  private async validateTransitionGates(
    order: typeof schema.orders.$inferSelect,
    newStatus: OrderStatus,
    metadata: TransitionOrderInput['metadata'],
    actor: SessionUser,
  ) {
    switch (newStatus) {
      case 'CS_ENGAGED': {
        // Check if order is locked by another agent
        if (
          order.lockedBy &&
          order.lockedBy !== actor.id &&
          order.lockedUntil &&
          new Date(order.lockedUntil) > new Date()
        ) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'This order is currently locked by another agent',
          });
        }
        break;
      }

      case 'CONFIRMED': {
        const rawPreferred = metadata?.preferredDeliveryDate;
        const preferredTrimmed =
          typeof rawPreferred === 'string' ? rawPreferred.trim() : '';
        // A retrack is a backward transition (current status is past CONFIRMED).
        // Compute it up front so the delivery-date gate below can bypass on retrack:
        // the order was already confirmed before, and some legacy/offline/imported
        // orders reached delivery without ever storing a preferredDeliveryDate, so
        // demanding one on rollback dead-ends the retrack (the modal has no date field).
        const CONFIRMED_POS = 3;
        const RETRACK_STATUSES: Record<string, number> = {
          AGENT_ASSIGNED: 4, DISPATCHED: 5, IN_TRANSIT: 6, DELIVERED: 7, REMITTED: 8,
        };
        const isRetrackToConfirmed = (RETRACK_STATUSES[order.status] ?? -1) > CONFIRMED_POS;

        // Skip delivery date validation on retrack — this is a rollback, not a
        // fresh confirm, so a missing date must not block it.
        if (!isRetrackToConfirmed && !preferredTrimmed && !order.preferredDeliveryDate) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Scheduled delivery date is required to confirm the order.',
          });
        }
        if (preferredTrimmed && !/^\d{4}-\d{2}-\d{2}$/.test(preferredTrimmed)) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Scheduled delivery date must be a valid calendar date (YYYY-MM-DD).',
          });
        }

        const confirmPerms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
        const hasConfirmPerm = (code: string) =>
          actor.role === 'SUPER_ADMIN' ||
          confirmPerms.includes(canonicalPermissionCode(code));
        const sameBranch =
          !!order.branchId && !!actor.currentBranchId && order.branchId === actor.currentBranchId;
        // Retracks (backward transitions) always bypass the call gate — the order
        // was already confirmed before, requiring a new call makes no sense.
        const bypassCallGate =
          isRetrackToConfirmed ||
          actor.role === 'SUPER_ADMIN' ||
          hasConfirmPerm('orders.confirm.bypass_call_gate') ||
          (hasConfirmPerm('branches.manage') && sameBranch);
        const hoCsOversightPath = hasConfirmPerm('cs.scope.global') && !!order.branchId;

        // Run all the CONFIRMED-gate queries in parallel:
        //   - VOIP setting (Redis-cached, ~free on hit)
        //   - Call-log lookup (only when call gate not bypassed)
        //   - Inventory availability across locations + FIFO batches
        // Each is independent of the others. Previously these ran sequentially
        // and added 2-3 round-trips on a remote DB — combined they now cost a
        // single round-trip wall-time. The result-error checks below run AFTER
        // the parallel fetch, so we still throw the right message.
        const voipPromise = this.settingsService.get('VOIP_ENABLED');
        const inventoryPromise = this.inventoryService.assertGlobalAvailabilityForOrder(order.id);
        const callPromise = bypassCallGate
          ? Promise.resolve(null)
          : hoCsOversightPath
            ? // VOIP-or-not check is settled below — fetch BOTH a 15s+ row and a
              //  any-row in one query (LIMIT 1, ordered by duration desc breaks ties
              //  on startedAt). Cheaper than two separate queries.
              this.db
                .select({
                  startedAt: schema.callLogs.startedAt,
                  durationSeconds: schema.callLogs.durationSeconds,
                })
                .from(schema.callLogs)
                .where(eq(schema.callLogs.orderId, order.id))
                .orderBy(desc(schema.callLogs.startedAt))
                .limit(1)
                .then((rows) => rows[0] ?? null)
            : this.db
                .select({
                  startedAt: schema.callLogs.startedAt,
                  durationSeconds: schema.callLogs.durationSeconds,
                })
                .from(schema.callLogs)
                .where(
                  and(
                    eq(schema.callLogs.orderId, order.id),
                    eq(schema.callLogs.agentId, actor.id),
                  ),
                )
                .orderBy(desc(schema.callLogs.startedAt))
                .limit(1)
                .then((rows) => rows[0] ?? null);

        // Capture inventory rejection reason without throwing immediately so
        // we can report the right error in priority (call gate first).
        const [voipSetting, callRow, inventoryError] = await Promise.all([
          voipPromise,
          callPromise,
          inventoryPromise.then(() => null).catch((err: unknown) => err),
        ]);
        const isVoipEnabled = voipSetting?.['enabled'] === true;

        if (!bypassCallGate) {
          if (hoCsOversightPath) {
            if (isVoipEnabled) {
              if (!callRow || (callRow.durationSeconds ?? 0) < 15) {
                throw new TRPCError({
                  code: 'BAD_REQUEST',
                  message:
                    'Cannot confirm: no qualifying VOIP call (≥ 15 seconds) on this order yet. Have a rep complete a call first.',
                });
              }
            } else if (!callRow) {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'Cannot confirm: no call has been logged on this order yet.',
              });
            }
          } else if (isVoipEnabled) {
            if (!callRow || (callRow.durationSeconds ?? 0) < 15) {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: 'Cannot confirm: VOIP call duration must be at least 15 seconds',
              });
            }
          } else if (!callRow) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Cannot confirm: you must click Call before confirming',
            });
          }
        }

        // Re-throw the inventory error after the call gate has cleared.
        if (inventoryError) throw inventoryError;
        break;
      }

      case 'CANCELLED': {
        if (!metadata?.reason || metadata.reason.length < 10) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Cancellation requires a reason with at least 10 characters',
          });
        }
        break;
      }

      case 'AGENT_ASSIGNED': {
        if (!metadata?.logisticsLocationId) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Must specify a logistics location for allocation',
          });
        }
        const locationId = metadata.logisticsLocationId as string;
        if (order.status === 'AGENT_ASSIGNED') {
          if (!order.logisticsLocationId) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Order is marked allocated but has no logistics location — contact support.',
            });
          }
          if (order.logisticsLocationId === locationId) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message:
                'Order is already allocated to this logistics location. Pick a different location to reallocate.',
            });
          }
        }
        const isLocked = await this.inventoryService.isDispatchLocked(locationId);
        if (isLocked) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'Dispatch is locked at this location. Resolve pending stock reconciliations in Returns & Restock to unlock.',
          });
        }
        await this.inventoryService.assertLocationCanFulfillOrder(order.id, locationId);
        break;
      }

      case 'DISPATCHED': {
        // Rider assignment removed (flow ends at Agent). Dispatch no longer requires riderId.
        break;
      }

      case 'DELIVERED': {
        // Retrack hold: this order was retracked by Finance (any category) and has
        // NOT been resolved. Block re-delivery (manual or via CART_SOURCE_MIRROR)
        // until CS/HoCS resolves the retrack (see resolveRetrack). This is the guard
        // that stops the "retracked, silently re-delivered at the stale value" leak.
        if (order.valueHoldPending) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'This order has an open retrack hold. Resolve the retrack (fix the flagged issue first) before marking it delivered.',
          });
        }
        // 3PL marks delivered independently; proof/cost collected later in delivery remittance
        if (metadata?.deliveryProofUrl && typeof metadata.deliveryProofUrl === 'string' && metadata.deliveryProofUrl.trim() !== '') {
          try {
            new URL(metadata.deliveryProofUrl as string);
          } catch {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Delivery proof must be a valid URL (upload the screenshot first).',
            });
          }
        }
        if (metadata?.deliveryFeeAddOn !== undefined && metadata.deliveryFeeAddOn !== null) {
          const cost = Number(metadata.deliveryFeeAddOn);
          if (Number.isNaN(cost) || cost < 0) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Delivery cost must be a number greater than or equal to 0.',
            });
          }
        }
        break;
      }

      case 'PARTIALLY_DELIVERED': {
        // Value hold: same as DELIVERED — a held order (retracked for an incorrect
        // value, price not yet corrected) must not be (partially) delivered at the
        // stale value. PARTIALLY_DELIVERED can cascade to REMITTED, so it needs the
        // identical guard.
        if (order.valueHoldPending) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'This order has an open retrack hold. Resolve the retrack (fix the flagged issue first) before marking it delivered.',
          });
        }
        if (
          metadata?.deliveredQuantity === undefined ||
          metadata?.returnedQuantity === undefined
        ) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Partial delivery requires delivered and returned quantities',
          });
        }
        if (metadata?.deliveryProofUrl && typeof metadata.deliveryProofUrl === 'string' && metadata.deliveryProofUrl.trim() !== '') {
          try {
            new URL(metadata.deliveryProofUrl as string);
          } catch {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Delivery proof must be a valid URL (upload the screenshot first).',
            });
          }
        }
        if (metadata?.deliveryFeeAddOn !== undefined && metadata.deliveryFeeAddOn !== null) {
          const costPartial = Number(metadata.deliveryFeeAddOn);
          if (Number.isNaN(costPartial) || costPartial < 0) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Delivery cost must be a number greater than or equal to 0.',
            });
          }
        }
        break;
      }

      case 'RETURNED': {
        if (!metadata?.reason || metadata.reason.length < 10) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Return requires a reason with at least 10 characters',
          });
        }
        break;
      }

      case 'WRITTEN_OFF': {
        if (!metadata?.reason || metadata.reason.length < 10) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Write-off requires a damage note with at least 10 characters',
          });
        }
        break;
      }
    }
  }

  /**
   * Execute side effects after a successful state transition.
   * Stock reservation on CONFIRMED, deduction on DELIVERED, etc.
   */
  /**
   * Generate a draft invoice for an order on first CONFIRMED transition.
   * Idempotent: checks for an existing invoice tied to the orderId before inserting.
   * Pulls customer info + line items from the order; tax rate/due date stay null
   * (an admin can edit the draft from the Finance page before sending).
   */
  private async autoCreateInvoiceForOrder(
    orderId: string,
    actor: SessionUser,
    preloadedOrder?: typeof schema.orders.$inferSelect,
  ): Promise<void> {
    // Run the idempotency check + items+products fetch in parallel. The
    // caller passes `preloadedOrder` so we skip a re-fetch entirely on the
    // CONFIRM hot path. Worst case (no invoice yet) we pay one RTT for both
    // queries instead of four sequential.
    const [existingRows, items] = await Promise.all([
      this.db
        .select({ id: schema.invoices.id })
        .from(schema.invoices)
        .where(eq(schema.invoices.orderId, orderId))
        .limit(1),
      this.db
        .select({
          quantity: schema.orderItems.quantity,
          unitPrice: schema.orderItems.unitPrice,
          offerLabel: schema.orderItems.offerLabel,
          productName: schema.products.name,
        })
        .from(schema.orderItems)
        .leftJoin(schema.products, eq(schema.orderItems.productId, schema.products.id))
        .where(eq(schema.orderItems.orderId, orderId)),
    ]);

    // Idempotent — skip if an invoice already exists. The items fetch above is
    // wasted in this case but it's cheap and only fires on every CONFIRM, and
    // running it in parallel saves a round-trip in the common (first-confirm)
    // path which is the perf-sensitive one.
    if (existingRows[0]) return;

    let ord = preloadedOrder;
    if (!ord) {
      const orderRows = await this.db
        .select()
        .from(schema.orders)
        .where(eq(schema.orders.id, orderId))
        .limit(1);
      ord = orderRows[0];
      if (!ord) return;
    }

    if (items.length === 0) {
      this.logger.warn(`autoCreateInvoiceForOrder: order ${orderId} has no items, skipping`);
      return;
    }

    const lineItems = items.map((it) => ({
      description: `${it.productName ?? 'Product'}${it.offerLabel ? ` (${it.offerLabel})` : ''}`,
      quantity: it.quantity,
      unitPrice: String(it.unitPrice),
    }));

    // unitPrice is the offer/line total — sum directly
    const totalAmount = items.reduce(
      (sum, it) => sum + Number(it.unitPrice),
      0,
    );

    await withActor(this.db, actor, async (tx) => {
      await tx.insert(schema.invoices).values({
        orderId: ord.id,
        recipientInfo: {
          name: ord.customerName,
          address: ord.customerAddress ?? undefined,
        },
        lineItems,
        taxRate: null,
        totalAmount: sql`${totalAmount}::numeric`,
        dueDate: null,
        status: 'DRAFT',
      });
    });
  }

  /**
   * Sync status changes on graduated orders back to their source table
   * (cart_orders or follow_up_orders). Must run on the same `tx` as the parent
   * `orders` status write so parent + child commit or roll back together.
   *
   * Fatal inside the caller's transaction: do not swallow errors here.
   */
  private async syncGraduatedStatusToSource(
    tx: PostgresJsDatabase<typeof schema>,
    order: Pick<
      typeof schema.orders.$inferSelect,
      'id' | 'sourceCartOrderId' | 'sourceFollowUpOrderId'
    > & { pipeline?: string | null },
    newStatus: string,
  ) {
    // One orders table (0371 cart, 0372 follow-up): a cart or follow-up order
    // merged into orders IS its source row. Its old id (kept in
    // source_cart_order_id / source_follow_up_order_id) has no row of its own.
    if (order.pipeline === 'cart' || order.pipeline === 'follow_up') return;

    const updatePayload = {
      status: newStatus,
      updatedAt: new Date(),
      ...(newStatus === 'DELETED' ? { deletedAt: new Date() } : {}),
    };

    // Cart-graduated orders: sync via sourceCartOrderId FK
    if (order.sourceCartOrderId) {
      const mirrored = await tx
        .update(schema.cartOrders)
        .set(updatePayload)
        .where(
          and(
            eq(schema.cartOrders.id, order.sourceCartOrderId),
            isNull(schema.cartOrders.deletedAt),
          ),
        )
        .returning({ id: schema.cartOrders.id });
      if (mirrored.length === 0) {
        this.logger.warn(
          `syncGraduatedStatusToSource: cart_orders ${order.sourceCartOrderId} not updated for order ${order.id} → ${newStatus} (missing or already deleted)`,
        );
      }
    }

    // Follow-up graduated orders: sync via sourceFollowUpOrderId FK
    if (order.sourceFollowUpOrderId) {
      const mirrored = await tx
        .update(schema.followUpOrders)
        .set(updatePayload)
        .where(
          and(
            eq(schema.followUpOrders.id, order.sourceFollowUpOrderId),
            isNull(schema.followUpOrders.deletedAt),
          ),
        )
        .returning({ id: schema.followUpOrders.id });
      if (mirrored.length === 0) {
        this.logger.warn(
          `syncGraduatedStatusToSource: follow_up_orders ${order.sourceFollowUpOrderId} not updated for order ${order.id} → ${newStatus} (missing or already deleted)`,
        );
      }
    }
  }

  private async executeTransitionSideEffects(
    newStatus: OrderStatus,
    previousOrder: typeof schema.orders.$inferSelect,
    updatedOrder: typeof schema.orders.$inferSelect,
    actor: SessionUser,
    metadata: TransitionOrderInput['metadata'] | undefined,
  ) {
    const orderItems = await this.db
      .select()
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, updatedOrder.id));

    // ── Retrack reconciliation (stock + ledger) ─────────────────────────────
    // A backward transition out of DELIVERED / REMITTED must undo the effects
    // posted on the way up, in two dimensions:
    //   1. Inventory — restore the delivery-time FIFO deduction, else the units
    //      stay depleted while the CONFIRMED case below layers a fresh
    //      RESERVATION on top (double-counted stock loss).
    //   2. General ledger — reverse the GL vouchers (append-only reversal,
    //      idempotent, non-fatal): leaving DELIVERED undoes the sale (AR + COGS);
    //      leaving REMITTED undoes the cash settlement. Order: undo payment
    //      before sale.
    // PARTIALLY_DELIVERED sits at the DELIVERED position: IN_TRANSIT →
    // PARTIALLY_DELIVERED is a forward move (its own case below handles stock),
    // not a retrack. Statuses absent from this map (RETURNED, RESTOCKED,
    // WRITTEN_OFF, DELETED, ...) resolve to -1, so entering them from a
    // post-allocation status flows into the reserve-release branch below.
    const LIFECYCLE_POS: Record<string, number> = {
      UNPROCESSED: 0, CS_ASSIGNED: 1, CS_ENGAGED: 2, CONFIRMED: 3,
      AGENT_ASSIGNED: 4, DISPATCHED: 5, IN_TRANSIT: 6,
      DELIVERED: 7, PARTIALLY_DELIVERED: 7, REMITTED: 8,
    };
    const prevPos = LIFECYCLE_POS[previousOrder.status] ?? -1;
    const nextPos = LIFECYCLE_POS[newStatus] ?? -1;
    const isRetrackSideEffect = prevPos > nextPos && newStatus !== 'UNPROCESSED';

    if (isRetrackSideEffect) {
      if (previousOrder.status === 'DELIVERED') {
        // Reverse the FIFO delivery deduction before the switch re-reserves stock.
        await this.inventoryService.reverseDeliveryForOrder(
          updatedOrder.id,
          actor,
          'order retracked out of DELIVERED',
        );

        // When retracking DELIVERED → DISPATCHED/IN_TRANSIT, the order is still in
        // the logistics pipeline so reservedCount must be re-applied. DELIVERED →
        // CONFIRMED and DELIVERED → AGENT_ASSIGNED are handled by their switch cases.
        const POST_ALLOCATION_STATUSES = ['DISPATCHED', 'IN_TRANSIT'];
        if (POST_ALLOCATION_STATUSES.includes(newStatus) && updatedOrder.logisticsLocationId) {
          try {
            await this.inventoryService.reserveForAllocateWithMovements(
              updatedOrder.id,
              updatedOrder.logisticsLocationId,
              actor,
            );
          } catch (err) {
            this.logger.warn(
              `Re-reserve on retrack DELIVERED → ${newStatus} for order ${updatedOrder.id} failed: ${err instanceof Error ? err.message : err}`,
            );
          }
        }
      } else if (
        ['AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT'].includes(previousOrder.status) &&
        nextPos <= 3 && // retracking to CONFIRMED or earlier
        updatedOrder.logisticsLocationId
      ) {
        // Release the reservedCount that was set by reserveForAllocateWithMovements
        // when the order was assigned to an agent. Without this, available stock
        // stays permanently reduced by the phantom reservation.
        try {
          await this.inventoryService.releaseAllocationReserveAtLocation(
            updatedOrder.id,
            updatedOrder.logisticsLocationId,
            actor,
          );
        } catch (err) {
          this.logger.warn(
            `Reserve release on retrack for order ${updatedOrder.id} (${previousOrder.status} → ${newStatus}) failed: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
      // GL reversals mirror the postings made on the way up.
      if (prevPos >= 8 && nextPos < 8) {
        // Leaving REMITTED — the settlement JE is posted per-remittance-batch and
        // may cover many orders, so we can't cleanly reverse one order's slice by
        // voucher. Only auto-reverse when this order is the SOLE order on its
        // remittance; otherwise reverse just this order's slice.
        //
        // We ALSO reconcile the logistics remittance batch ledger so it stays
        // consistent with the GL: detach the order from delivery_remittance_orders
        // and reduce the batch's APPROVED outcome amount by this order's net
        // contribution (total_amount − delivery_fee — the same per-order term the
        // settlement summed) and decrement order_count. Without this, the GL would
        // show the cash un-settled while the batch still counts the order (frozen
        // outcome), a Financial-Truth divergence. This write bypasses the
        // updateDeliveryRemittance freeze guard intentionally (system reconciliation,
        // not a manual edit); the freeze guard lives only in that user-facing method.
        try {
          const rem = await this.db
            .select({ id: schema.deliveryRemittanceOrders.deliveryRemittanceId })
            .from(schema.deliveryRemittanceOrders)
            .where(eq(schema.deliveryRemittanceOrders.orderId, updatedOrder.id));
          // This order's net contribution to the batch outcome (matches settlement).
          const orderNet =
            (Number(updatedOrder.totalAmount ?? 0) || 0) - (Number(updatedOrder.deliveryFee ?? 0) || 0);
          for (const r of rem) {
            const countRows = await this.db
              .select({ n: sql<number>`count(*)::int` })
              .from(schema.deliveryRemittanceOrders)
              .where(eq(schema.deliveryRemittanceOrders.deliveryRemittanceId, r.id));
            const n = countRows[0]?.n ?? 0;
            if (n === 1) {
              await this.generalLedger.reverseVoucher('PAYMENT', r.id, actor, 'order retracted out of REMITTED');
            } else {
              // Multi-order remittance: can't reverse the whole batch voucher.
              // Reverse only this order's settlement slice so Debtors stays
              // balanced against the SALES_INVOICE reversal below.
              await this.generalLedger.reverseRemittanceOrderSlice(
                r.id,
                updatedOrder.id,
                actor,
                'order retracted out of REMITTED',
              );
            }
            // Reconcile the batch ledger: detach + adjust the APPROVED outcome, in
            // ONE tx (delete + outcome update commit together). The `amount -=` is
            // not idempotent, but the detach guarantees a re-run finds no junction
            // row (the loop reads via deliveryRemittanceOrders), so it never
            // double-subtracts. `${netRounded}` mirrors settlement's 2dp rounding.
            const netRounded = Number(orderNet.toFixed(2));
            await withActor(this.db, actor, async (tx) => {
              await tx
                .delete(schema.deliveryRemittanceOrders)
                .where(
                  and(
                    eq(schema.deliveryRemittanceOrders.deliveryRemittanceId, r.id),
                    eq(schema.deliveryRemittanceOrders.orderId, updatedOrder.id),
                  ),
                );
              await tx
                .update(schema.deliveryRemittanceOutcomes)
                .set({
                  amount: sql`GREATEST(0, ${schema.deliveryRemittanceOutcomes.amount} - ${netRounded}::numeric)`,
                  orderCount: sql`GREATEST(0, ${schema.deliveryRemittanceOutcomes.orderCount} - 1)`,
                })
                .where(
                  and(
                    eq(schema.deliveryRemittanceOutcomes.deliveryRemittanceId, r.id),
                    eq(schema.deliveryRemittanceOutcomes.status, 'APPROVED'),
                  ),
                );
            });
          }
        } catch (err) {
          // Deliberately NON-fatal (log, don't throw): this block runs inside
          // executeTransitionSideEffects, whose caller REVERTS the status on throw
          // (see ~5826). The GL reversal + batch reconcile run in their own txns
          // (the GL service owns its tx and can't share ours), so throwing here
          // would revert the status to REMITTED while leaving the GL already
          // reversed — a worse divergence than the one we're guarding against.
          // Instead surface it at ERROR (not warn) with an actionable message so an
          // operator reconciles the batch manually; the GL is the source of truth.
          this.logger.error(
            `Un-remit reconciliation FAILED for order ${updatedOrder.id} — GL reversed but the remittance batch outcome may not be reconciled. Manual check required (detach the order from its batch + adjust the outcome amount): ${err instanceof Error ? err.message : err}`,
          );
        }
      }
      if (prevPos >= 7 && nextPos < 7) {
        // Leaving DELIVERED — reverse the sale (AR + COGS).
        try {
          await this.generalLedger.reverseVoucher('SALES_INVOICE', updatedOrder.id, actor, 'order retracted out of DELIVERED');
        } catch (err) {
          this.logger.warn(`GL sales reversal on retract for order ${updatedOrder.id} failed: ${err instanceof Error ? err.message : err}`);
        }
      }
    }

    switch (newStatus) {
      case 'CONFIRMED': {
        await withActor(this.db, actor, async (tx) => {
          const movementValues = orderItems.map((item) => ({
            productId: item.productId,
            movementType: 'RESERVATION' as const,
            quantity: item.quantity,
            referenceId: updatedOrder.id,
            reason: `Stock reserved for order ${updatedOrder.id}`,
            actorId: actor.id,
          }));
          if (movementValues.length > 0) {
            await tx.insert(schema.stockMovements).values(movementValues);
          }

          const qtyByProduct = new Map<string, number>();
          for (const item of orderItems) {
            qtyByProduct.set(item.productId, (qtyByProduct.get(item.productId) ?? 0) + item.quantity);
          }

          // Multi-country: confirm-time COGS costs only from the order's country
          // pool, in lockstep with the confirm availability gate + delivery
          // consumption. Defaults to NGN so single-currency confirm is unchanged.
          const confirmCurrency = (updatedOrder.currencyCode ?? 'NGN').toUpperCase();
          let totalLandedCost = 0;
          for (const [productId, qty] of qtyByProduct) {
            totalLandedCost += await this.inventoryService.computeFifoLandedCostForQuantityInTx(
              tx,
              productId,
              qty,
              confirmCurrency,
            );
          }

          await tx
            .update(schema.orders)
            .set({ landedCost: sql`${totalLandedCost}::numeric` })
            .where(eq(schema.orders.id, updatedOrder.id));
        });
        break;
      }

      case 'AGENT_ASSIGNED': {
        const locationId =
          updatedOrder.logisticsLocationId ??
          (typeof metadata?.logisticsLocationId === 'string' ? metadata.logisticsLocationId : undefined);
        if (locationId) {
          const prevLoc = previousOrder.logisticsLocationId;
          const isReallocate =
            previousOrder.status === 'AGENT_ASSIGNED' && !!prevLoc && prevLoc !== locationId;
          if (isReallocate) {
            await this.inventoryService.releaseAllocationReserveAtLocation(
              previousOrder.id,
              prevLoc,
              actor,
            );
          }
          await this.inventoryService.reserveForAllocateWithMovements(updatedOrder.id, locationId, actor);

          const locationRows = await this.db
            .select()
            .from(schema.logisticsLocations)
            .where(eq(schema.logisticsLocations.id, locationId))
            .limit(1);

          const location = locationRows[0];
          if (location) {
            const providerRows = await this.db
              .select()
              .from(schema.logisticsProviders)
              .where(eq(schema.logisticsProviders.id, location.providerId))
              .limit(1);

            const provider = providerRows[0];
            if (provider?.rateCard) {
              const rateCard = provider.rateCard as Record<string, unknown>;
              const flatFee = parseFloat(String(rateCard.deliveryFee ?? rateCard.delivery_fee ?? '0'));
              const perItemRate = parseFloat(String(rateCard.perItemRate ?? rateCard.per_item_rate ?? '0'));

              let deliveryFee = flatFee;
              if (perItemRate > 0) {
                const totalQty = orderItems.reduce((sum, item) => sum + item.quantity, 0);
                deliveryFee = perItemRate * totalQty;
              }

              if (deliveryFee > 0) {
                await withActor(this.db, actor, async (tx) => {
                  await tx
                    .update(schema.orders)
                    .set({ deliveryFee: sql`${deliveryFee}::numeric` })
                    .where(eq(schema.orders.id, updatedOrder.id));
                });
              }
            }
          }
        }
        break;
      }

      case 'DELIVERED': {
        // Skip inventory deduction on REMITTED → DELIVERED retrack — stock was
        // already deducted when the order was first delivered. Re-running
        // completeDeliveryInventory would double-deduct stockCount, double-consume
        // FIFO batches, and drive reservedCount negative.
        const isRetrackFromRemitted = isRetrackSideEffect && previousOrder.status === 'REMITTED';
        if (isRetrackFromRemitted) {
          break;
        }

        const fulfillmentLocationId = updatedOrder.logisticsLocationId;
        if (!fulfillmentLocationId) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Cannot record delivery: order has no fulfillment location (allocate to a Logistics provider first).',
          });
        }
        // The Sales rep can pick a different logistics provider at delivery time (because
        // a different provider may have actually delivered). When that happens, the
        // ALLOCATED reserve still sits at the original location — release it before
        // depleting stock at the actual delivering location, otherwise we'd silently
        // double-count the reserved units (one stuck reserve + one delivery decrement).
        const previouslyAllocatedLocationId = previousOrder.logisticsLocationId;
        if (
          previouslyAllocatedLocationId &&
          previouslyAllocatedLocationId !== fulfillmentLocationId
        ) {
          await this.inventoryService.releaseAllocationReserveAtLocation(
            updatedOrder.id,
            previouslyAllocatedLocationId,
            actor,
          );
        }
        const { landedCost: actualLandedCost } = await this.inventoryService.completeDeliveryInventory(
          updatedOrder.id,
          fulfillmentLocationId,
          actor,
        );
        // Overwrite the CONFIRM-time landed-cost SIMULATION with the cost of
        // the batches actually consumed. Two orders confirmed together are
        // both priced off the same cheap head lot, but delivery order decides
        // who really consumes it — the GL COGS voucher below must carry the
        // real figure (Pillar 3).
        if (actualLandedCost > 0) {
          await withActor(this.db, actor, async (tx) => {
            await tx
              .update(schema.orders)
              .set({ landedCost: sql`${actualLandedCost}::numeric` })
              .where(eq(schema.orders.id, updatedOrder.id));
          });
        }
        // Safety net: ensure an invoice exists by the time the order is DELIVERED.
        // The primary creation point is the CONFIRMED transition, but it can silently
        // fail (logged, not thrown). Without an invoice the order shows "No invoice"
        // on the delivery-remittance page — this back-fill closes that gap.
        try {
          await this.autoCreateInvoiceForOrder(updatedOrder.id, actor, updatedOrder);
        } catch (err) {
          this.logger.warn(`Auto-invoice backfill on DELIVERED for order ${updatedOrder.id} failed: ${err instanceof Error ? err.message : err}`);
        }
        // Phase 2 — post the sale to the general ledger (Dr Debtors / Cr Sale +
        // Dr COGS / Cr Stock In Hand). Non-fatal: a missing account or fiscal year
        // must never block a delivery. Idempotent per order.
        await runGlPostWithFinanceAlert(
          this.notifications,
          this.logger,
          'Sales invoice (delivered)',
          updatedOrder.id,
          () => this.generalLedger.postSalesInvoice(updatedOrder.id, actor),
        );
        break;
      }

      case 'CANCELLED':
      case 'DELETED': {
        const RESERVED_STATUSES = ['AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT'];
        if (previousOrder.status === 'CONFIRMED') {
          try {
            await withActor(this.db, actor, async (tx) => {
              for (const item of orderItems) {
                await tx.insert(schema.stockMovements).values({
                  productId: item.productId,
                  movementType: 'ADJUSTMENT',
                  quantity: item.quantity,
                  referenceId: updatedOrder.id,
                  reason: `Released: order ${updatedOrder.id} deleted`,
                  actorId: actor.id,
                });
              }
            });
          } catch (stockErr) {
            // Compensate: revert status to CONFIRMED so the reservation stays consistent.
            this.logger.error(`Stock release failed for deleted order ${updatedOrder.id}, reverting to CONFIRMED: ${stockErr instanceof Error ? stockErr.message : stockErr}`);
            await withActor(this.db, actor, async (tx) => {
              await tx.update(schema.orders)
                .set({ status: 'CONFIRMED', deletedAt: null, updatedAt: new Date() })
                .where(eq(schema.orders.id, updatedOrder.id));
            });
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to release stock reservation. Order has been reverted to Confirmed status.',
            });
          }
        } else if (RESERVED_STATUSES.includes(previousOrder.status) && updatedOrder.logisticsLocationId) {
          // Release the reservedCount that was set by reserveForAllocateWithMovements
          // when the order was assigned to an agent.
          try {
            await this.inventoryService.releaseAllocationReserveAtLocation(
              updatedOrder.id,
              updatedOrder.logisticsLocationId,
              actor,
            );
          } catch (stockErr) {
            this.logger.error(
              `Reserve release failed for deleted order ${updatedOrder.id} from ${previousOrder.status}, reverting: ${stockErr instanceof Error ? stockErr.message : stockErr}`,
            );
            await withActor(this.db, actor, async (tx) => {
              await tx.update(schema.orders)
                .set({ status: previousOrder.status as any, deletedAt: null, updatedAt: new Date() })
                .where(eq(schema.orders.id, updatedOrder.id));
            });
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: `Failed to release stock reservation. Order has been reverted to ${previousOrder.status} status.`,
            });
          }
        }
        break;
      }

      case 'PARTIALLY_DELIVERED': {
        // Guard against a hypothetical REMITTED → PARTIALLY_DELIVERED retrack:
        // stock for the delivered units was already deducted the first time.
        if (isRetrackSideEffect && previousOrder.status === 'REMITTED') {
          break;
        }
        const partialLocationId = updatedOrder.logisticsLocationId;
        if (!partialLocationId) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Cannot record partial delivery: order has no fulfillment location.',
          });
        }
        const deliveredUnits = Number(metadata?.deliveredQuantity);
        const { landedCost: partialLandedCost } = await this.inventoryService.completePartialDeliveryInventory(
          updatedOrder.id,
          partialLocationId,
          deliveredUnits,
          actor,
        );
        // Record the cost of what actually shipped so profit reports don't
        // carry the full-order simulation for a partial delivery.
        if (partialLandedCost > 0) {
          await withActor(this.db, actor, async (tx) => {
            await tx
              .update(schema.orders)
              .set({ landedCost: sql`${partialLandedCost}::numeric` })
              .where(eq(schema.orders.id, updatedOrder.id));
          });
        }
        // No automatic GL sales posting: the order's invoice total does not
        // match the delivered value, so finance records this sale manually.
        this.logger.warn(
          `Order ${updatedOrder.id} partially delivered (${deliveredUnits} units): no automatic GL sales posting, finance must record the sale manually.`,
        );
        break;
      }

      case 'RETURNED': {
        // No stock mutation. Deduction only ever happens at DELIVERED, and
        // RETURNED is reachable only from AGENT_ASSIGNED / IN_TRANSIT, so the
        // units never left the shelf: the goods coming back to the 3PL are
        // already counted. The allocation reserve was released by the
        // reserve-release branch above (RETURNED resolves to lifecycle -1).
        // Writing RETURN movements here would double-count: pre-2026-07 this
        // case also bumped stock_count, inflating shelf stock on every failed
        // delivery.
        break;
      }

      case 'RESTOCKED': {
        // No stock mutation, same reasoning as RETURNED: the units were never
        // deducted, so passing the 3PL quality check changes nothing in the
        // counts. RETURNED → RESTOCKED is a pure status/QC transition.
        break;
      }

      case 'WRITTEN_OFF': {
        // The damaged goods are physically gone but were never deducted (the
        // order never reached DELIVERED), so the write-off is where the units
        // leave the books: FIFO batches + shelf stock in one transaction.
        if (!updatedOrder.logisticsLocationId) {
          this.logger.warn(
            `Order ${updatedOrder.id} written off without a logistics location: no stock deduction recorded.`,
          );
          break;
        }
        await this.inventoryService.writeOffOrderStock(
          updatedOrder.id,
          updatedOrder.logisticsLocationId,
          actor,
        );
        // No automatic GL posting for the write-off expense yet (no recipe in
        // GeneralLedgerService): finance records the stock write-off manually.
        this.logger.warn(
          `Order ${updatedOrder.id} written off: stock deducted, finance must record the write-off expense manually.`,
        );
        break;
      }
    }
  }

  // ============================================
  // Callback Reschedule Queue
  // ============================================

  /**
   * Schedule a callback for an order after "No Answer".
   * Auto-cancels after max attempts.
   */
  async scheduleCallback(
    orderId: string,
    actor: SessionUser,
    options?: { delayMinutes?: number; notes?: string },
  ) {
    const rows = await this.db
      .select()
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);

    const order = rows[0];
    if (!order) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }

    const currentAttempts = order.callbackAttempts ?? 0;
    const maxAttempts = 3;
    const delayMinutes = options?.delayMinutes ?? 120; // default: 2 hours

    if (currentAttempts >= maxAttempts) {
      // Auto-delete via state machine so side effects (stock release, etc.) fire.
      await this.transition(
        {
          orderId,
          newStatus: 'DELETED',
          metadata: {
            reason: `Auto-deleted: max callback attempts (${maxAttempts}) reached`,
          },
        },
        actor,
      );
      // Clear callback fields after transition
      await withActor(this.db, actor, async (tx) =>
        tx
          .update(schema.orders)
          .set({
            callbackScheduledAt: null,
            callbackNotes: `Auto-deleted: max callback attempts (${maxAttempts}) reached`,
            updatedAt: new Date(),
          })
          .where(eq(schema.orders.id, orderId)),
      );

      // Notify Head of CS about max-retry deletion
      this.events.emitToRoom('cs-all', 'callback:max_reached', {
        orderId,
        customerName: order.customerName,
        attempts: currentAttempts,
      }, order.servicingBranchId ?? null);
      void this.writeTimelineEvent({
        orderId,
        eventType: 'ORDER_DELETED',
        actorId: actor.id,
        actorName: actor.name ?? null,
        description: `Order deleted after ${currentAttempts} callback attempts`,
        branchId: order.branchId ?? null,
      });

      return { action: 'auto_deleted', attempts: currentAttempts, maxAttempts };
    }

    const scheduledAt = new Date(Date.now() + delayMinutes * 60 * 1000);

    await withActor(this.db, actor, async (tx) =>
      tx
        .update(schema.orders)
        .set({
          callbackScheduledAt: scheduledAt,
          callbackAttempts: currentAttempts + 1,
          callbackNotes: options?.notes ?? null,
          // Preserve the order's current status. Rescheduling a callback is a
          // post-engagement action — the agent already spoke (or tried to) with
          // the customer. Reverting to CS_ASSIGNED erases the engagement event
          // from the audit trail and makes the UI flip-flop. We only release
          // the lock so the agent isn't blocked from working other orders.
          lockedUntil: null,
          lockedBy: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.orders.id, orderId)),
    );

    // Status didn't change — do NOT emit a status-change event. The callback
    // notification + timeline event below are the right signals.

    // Notify assigned agent about the scheduled callback
    if (order.assignedCsId) {
      const timeLabel = scheduledAt.toLocaleString('en-NG', {
        month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
      });
      this.notifications.enqueueCreate({
        userId: order.assignedCsId,
        type: 'order:callback_scheduled',
        title: 'Callback scheduled',
        body: `Order ${orderId.slice(0, 8)}... callback scheduled for ${timeLabel}. Attempt ${currentAttempts + 1}/${maxAttempts}.`,
        data: { orderId, scheduledAt: scheduledAt.toISOString() },
      });
    }
    const noteSuffix =
      options?.notes && options.notes.trim().length > 0
        ? ` (${options.notes.trim()})`
        : '';
    void this.writeTimelineEvent({
      orderId,
      eventType: 'CALLBACK_SCHEDULED',
      actorId: actor.id,
      actorName: actor.name ?? null,
      description: `Callback scheduled for ${formatTimelineDateTime(scheduledAt)}${noteSuffix}`,
      metadata: { scheduledAt: scheduledAt.toISOString(), delayMinutes },
      branchId: order.branchId ?? null,
    });

    return {
      action: 'scheduled',
      scheduledAt: scheduledAt.toISOString(),
      attempt: currentAttempts + 1,
      maxAttempts,
    };
  }

  /**
   * Append a manual CS note to the order timeline (does not change order status).
   */
  async addCsOrderComment(orderId: string, actor: SessionUser, body: { comment: string }) {
    const trimmed = body.comment.trim();
    if (trimmed.length === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Comment cannot be empty' });
    }
    if (trimmed.length > 2000) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Comment must be at most 2000 characters' });
    }

    const rows = await this.db
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, orderId), isNull(schema.orders.deletedAt)))
      .limit(1);

    const order = rows[0];
    if (!order) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }

    await this.assertActorMayUpdateOrder(actor, {
      branchId: order.branchId ?? null,
      assignedCsId: order.assignedCsId ?? null,
      status: order.status,
    });

    const description = `Comment: ${trimmed}`;

    await withActor(this.db, actor, async (tx) => {
      await tx.insert(schema.orderTimelineEvents).values({
        orderId,
        eventType: 'CS_ORDER_COMMENT',
        actorId: actor.id,
        actorName: actor.name ?? null,
        description,
        metadata: { source: 'cs_manual', commentBody: trimmed },
        branchId: order.branchId ?? null,
      });
    });

    return { success: true as const };
  }

  /**
   * Re-run the offer/price check against an order's CURRENT items (after CS
   * edits). Null = every line now matches an active offer.
   */
  private async offerCheckForPersistedOrder(order: { id: string; campaignId: string | null; currencyCode: string | null }): Promise<OfferCheckResult | null> {
    if (!order.campaignId) return null;
    const items = await this.db
      .select({
        productId: schema.orderItems.productId,
        quantity: schema.orderItems.quantity,
        unitPrice: schema.orderItems.unitPrice,
        offerLabel: schema.orderItems.offerLabel,
      })
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, order.id));
    return this.checkEdgeFormLineItems({
      campaignId: order.campaignId,
      currencyCode: order.currencyCode ?? undefined,
      items: items.map((it) => ({
        productId: it.productId,
        quantity: it.quantity,
        unitPrice: Number(it.unitPrice),
        offerLabel: it.offerLabel ?? undefined,
      })),
    } as CreateOrderInput);
  }

  /**
   * Clear the "Check price" flag (orders.offer_check). The current items are
   * re-checked: if they now match an active offer anyone allowed to update the
   * order may clear it; if they still do not, only Head of CS or admin-level may
   * approve the off-offer price (a closer typing "ok" must not wave through a
   * tampered price). Audited via withActor + an OFFER_CHECK_CLEARED event.
   */
  async clearOfferCheck(orderId: string, actor: SessionUser, body: { note: string }) {
    const note = body.note.trim();
    if (note.length === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Say what price was agreed.' });
    }
    const [order] = await this.db
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, orderId), isNull(schema.orders.deletedAt)))
      .limit(1);
    if (!order) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }
    if (!order.offerCheck) return { success: true as const };

    await this.assertActorMayUpdateOrder(actor, {
      branchId: order.branchId ?? null,
      assignedCsId: order.assignedCsId ?? null,
      status: order.status,
    });

    const stillOff = await this.offerCheckForPersistedOrder(order);
    const canApproveOffOffer = isAdminLevel(actor) || actor.role === 'HEAD_OF_CS';
    if (stillOff && !canApproveOffOffer) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'The items still do not match an active offer. Edit the items to the agreed price, or ask Head of CS to approve this price.',
      });
    }

    await withActor(this.db, actor, async (tx) => {
      await tx
        .update(schema.orders)
        .set({ offerCheck: null, updatedAt: new Date() })
        .where(eq(schema.orders.id, orderId));
      await tx.insert(schema.orderTimelineEvents).values({
        orderId,
        eventType: 'OFFER_CHECK_CLEARED',
        actorId: actor.id,
        actorName: actor.name ?? null,
        description: stillOff
          ? `Price approved outside the form's offers: ${note}`
          : `Price checked: ${note}`,
        metadata: { reason: 'OFFER_CHECK_CLEARED', previous: order.offerCheck, note, offOffer: !!stillOff },
        branchId: order.branchId ?? null,
      });
    });
    return { success: true as const };
  }

  /**
   * Clear "Already a cart order" (orders.cart_order_check) once CS has checked
   * with the customer that they want this order as well. Anyone allowed to
   * update the order may clear it; a note is required. Audited via withActor + a
   * CS_ORDER_COMMENT event naming the cart order.
   */
  async clearCartOrderCheck(orderId: string, actor: SessionUser, body: { note: string }) {
    const note = body.note.trim();
    if (note.length === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Say what the customer told you.' });
    }
    const [order] = await this.db
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, orderId), isNull(schema.orders.deletedAt)))
      .limit(1);
    if (!order) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }
    if (!order.cartOrderCheck) return { success: true as const };

    await this.assertActorMayUpdateOrder(actor, {
      branchId: order.branchId ?? null,
      assignedCsId: order.assignedCsId ?? null,
      status: order.status,
    });

    const [co] = await this.db
      .select({ orderNumber: schema.cartOrders.orderNumber, status: schema.cartOrders.status })
      .from(schema.cartOrders)
      .where(eq(schema.cartOrders.id, order.cartOrderCheck))
      .limit(1);
    const coLabel = co
      ? formatOrderNumber(co.orderNumber, await this.resolveOrderPrefix(order).catch(() => null))
      : 'the cart order';

    await withActor(this.db, actor, async (tx) => {
      await tx
        .update(schema.orders)
        .set({ cartOrderCheck: null, updatedAt: new Date() })
        .where(eq(schema.orders.id, orderId));
      await tx.insert(schema.orderTimelineEvents).values({
        orderId,
        eventType: 'CS_ORDER_COMMENT',
        actorId: actor.id,
        actorName: actor.name ?? null,
        description: `Checked against cart order ${coLabel}: ${note}`,
        metadata: { reason: 'CART_ORDER_CHECK_CLEARED', cartOrderId: order.cartOrderCheck, cartOrderStatus: co?.status ?? null, note },
        branchId: order.branchId ?? null,
      });
    });
    return { success: true as const };
  }

  /** After an item edit: clear "Check price" if the items now match an active offer. Never throws. */
  private async autoClearOfferCheckIfMatched(orderId: string, actor: SessionUser): Promise<void> {
    try {
      const [order] = await this.db
        .select({ id: schema.orders.id, campaignId: schema.orders.campaignId, currencyCode: schema.orders.currencyCode, offerCheck: schema.orders.offerCheck, branchId: schema.orders.branchId })
        .from(schema.orders)
        .where(eq(schema.orders.id, orderId))
        .limit(1);
      if (!order?.offerCheck) return;
      if ((await this.offerCheckForPersistedOrder(order)) !== null) return;
      await withActor(this.db, actor, async (tx) => {
        await tx.update(schema.orders).set({ offerCheck: null, updatedAt: new Date() }).where(eq(schema.orders.id, orderId));
        await tx.insert(schema.orderTimelineEvents).values({
          orderId,
          eventType: 'OFFER_CHECK_CLEARED',
          actorId: actor.id,
          actorName: actor.name ?? null,
          description: 'Price checked: items now match an active offer.',
          metadata: { reason: 'OFFER_CHECK_CLEARED', previous: order.offerCheck, auto: true },
          branchId: order.branchId ?? null,
        });
      });
    } catch (err) {
      this.logger.warn(`autoClearOfferCheckIfMatched failed for ${orderId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Get orders due for callback (callbackScheduledAt <= now).
   */
  async getCallbackQueue() {
    const orders = await this.db
      .select()
      .from(schema.orders)
      .where(
        and(
          sql`${schema.orders.callbackScheduledAt} IS NOT NULL`,
          sql`${schema.orders.callbackScheduledAt} <= NOW()`,
          or(
            eq(schema.orders.status, 'UNPROCESSED'),
            eq(schema.orders.status, 'CS_ASSIGNED'),
            eq(schema.orders.status, 'CS_ENGAGED'),
          ),
        ),
      )
      .orderBy(asc(schema.orders.callbackScheduledAt));

    return orders.map((order) => {
      const { customerPhone, ...rest } = order;
      return {
        ...rest,
        customerPhoneDisplay: formatOrderCustomerPhoneDisplay(customerPhone, order.customerPhoneHash, order.currencyCode),
      };
    });
  }

  /**
   * Get all orders with scheduled callbacks (including future ones).
   */
  async getScheduledCallbacks(branchId?: string | null, effectiveBranchIds?: string[] | null, effectiveCurrencyCodes?: string[] | null) {
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
    const orders = await this.db
      .select()
      .from(schema.orders)
      .where(
        and(
          sql`${schema.orders.callbackScheduledAt} IS NOT NULL`,
          sql`${schema.orders.callbackAttempts} > 0`,
          or(
            eq(schema.orders.status, 'UNPROCESSED'),
            eq(schema.orders.status, 'CS_ASSIGNED'),
            eq(schema.orders.status, 'CS_ENGAGED'),
          ),
          ...(bCond ? [bCond] : []),
          ...(cCond ? [cCond] : []),
        ),
      )
      .orderBy(asc(schema.orders.callbackScheduledAt));

    return orders.map((order) => {
      const { customerPhone, ...rest } = order;
      return {
        ...rest,
        customerPhoneDisplay: formatOrderCustomerPhoneDisplay(customerPhone, order.customerPhoneHash, order.currencyCode),
      };
    });
  }

  /**
   * Cron: every 2 minutes, check for callbacks that are due and notify the assigned Sales closer.
   * Max 3 reminders per callback schedule — after 3 the callback is auto-cleared.
   */
  @Cron('0 */2 * * * *')
  @Exclusive('order-due-callbacks')
  async handleDueCallbacks(): Promise<void> {
    const MAX_REMINDERS = 3;
    try {
      const dueOrders = await this.getCallbackQueue();
      for (const order of dueOrders) {
        if (!order.assignedCsId) continue;

        // Track how many reminders have been sent for this callback schedule.
        // Key resets when a new callback is scheduled (callbackAttempts changes).
        const counterKey = `callback_reminders:${order.id}:${order.callbackAttempts ?? 0}`;
        const sent = Number(await this.redis.get(counterKey) ?? 0);

        if (sent >= MAX_REMINDERS) {
          // Max reminders reached — clear the callback so cron stops picking it up.
          await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
            await tx
              .update(schema.orders)
              .set({ callbackScheduledAt: null })
              .where(eq(schema.orders.id, order.id));
          });
          await this.redis.del(counterKey);
          continue;
        }

        // Reminder gap scales with the original callback delay:
        // gap = delay / 3, floored at 5 min, capped at 30 min.
        // e.g. 10-min callback → reminders every ~3 min; 2-hr callback → every 30 min.
        const callbackDue = order.callbackScheduledAt ? new Date(order.callbackScheduledAt).getTime() : 0;
        const updatedMs = order.updatedAt ? new Date(order.updatedAt).getTime() : callbackDue;
        const originalDelayMs = Math.max(callbackDue - updatedMs, 0);
        const gapSeconds = Math.max(300, Math.min(1800, Math.round(originalDelayMs / 3 / 1000)));

        const dedupKey = `callback_notified:${order.id}:${order.callbackAttempts ?? 0}`;
        const alreadyNotified = await this.redis.get(dedupKey);
        if (alreadyNotified) continue;

        await this.redis.set(dedupKey, '1', 'EX', gapSeconds);
        await this.redis.incr(counterKey);
        // Expire counter after 24h as a safety net
        await this.redis.expire(counterKey, 86400);

        const reminderNum = sent + 1;
        this.notifications.enqueueCreate({
          userId: order.assignedCsId,
          type: 'order:callback_due',
          title: 'Callback due now',
          body: `Order ${order.id.slice(0, 8)}… is due for a callback (reminder ${reminderNum}/${MAX_REMINDERS}).`,
          data: { orderId: order.id },
        });

        // Also push to the CS room so the queue tab refreshes
        this.events.emitToRoom('cs-all', 'order:callback_due', { orderId: order.id }, order.servicingBranchId ?? null);
      }
    } catch {
      // Cron failure is non-fatal — will retry in 2 minutes
    }
  }

  // ============================================
  // Duplicate Order Merge/Dismiss
  // ============================================

  /**
   * Flag an order as a potential duplicate of another order.
   */
  async flagDuplicate(orderId: string, duplicateOfId: string, actorId: string) {
    await withActor(this.db, { id: actorId }, async (tx) =>
      tx
        .update(schema.orders)
        .set({
          isDuplicate: 'FLAGGED',
          duplicateOfId,
          updatedAt: new Date(),
        })
        .where(eq(schema.orders.id, orderId)),
    );

    return { flagged: true };
  }

  /**
   * Get all flagged duplicate orders for review.
   *
   * Batched lookup: previously this issued one `SELECT` per flagged row to fetch its
   * original (`duplicate_of_id`). Now we collect distinct non-null original ids and
   * pull them in a single `WHERE id IN (...)` query, then merge in memory. Saves
   * (N − 1) round-trips on the remote DB.
   */
  /**
   * Return raw customer phones for a legitimate duplicate pair so the comparison
   * modal can show them side-by-side. Validates that the two IDs form an actual
   * FLAGGED/POSSIBLY_DUPLICATE relationship — prevents abuse as an arbitrary
   * phone lookup. Permission gate is at the tRPC layer.
   */
  async getDuplicateComparisonPhones(
    orderId: string,
    originalOrderId: string,
  ): Promise<{ orderPhone: string; originalPhone: string }> {
    const rows = await this.db
      .select({
        id: schema.orders.id,
        customerPhone: schema.orders.customerPhone,
        customerPhoneHash: schema.orders.customerPhoneHash,
        isDuplicate: schema.orders.isDuplicate,
        duplicateOfId: schema.orders.duplicateOfId,
      })
      .from(schema.orders)
      .where(inArray(schema.orders.id, [orderId, originalOrderId]));

    const dupRow = rows.find((r) => r.id === orderId);
    const origRow = rows.find((r) => r.id === originalOrderId);

    // Validate this is a legitimate pair
    if (
      !dupRow ||
      !origRow ||
      !['FLAGGED', 'POSSIBLY_DUPLICATE'].includes(dupRow.isDuplicate ?? '') ||
      dupRow.duplicateOfId !== originalOrderId
    ) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Invalid duplicate pair — cannot retrieve comparison phones.',
      });
    }

    const resolve = (phone: string | null, hash: string | null) => {
      if (phone?.trim()) return phone.trim();
      if (hash && !/^[a-f0-9]{64}$/i.test(hash)) return hash;
      return 'Hidden';
    };

    return {
      orderPhone: resolve(dupRow.customerPhone, dupRow.customerPhoneHash),
      originalPhone: resolve(origRow.customerPhone, origRow.customerPhoneHash),
    };
  }

  async getFlaggedDuplicates(branchId?: string | null, effectiveBranchIds?: string[] | null, effectiveCurrencyCodes?: string[] | null) {
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    const cCond = countryScopeCondition(schema.orders.currencyCode, effectiveCurrencyCodes);
    const flagged = await this.db
      .select()
      .from(schema.orders)
      .where(
        and(
          inArray(schema.orders.isDuplicate, ['FLAGGED', 'POSSIBLY_DUPLICATE']),
          ...(bCond ? [bCond] : []),
          ...(cCond ? [cCond] : []),
        ),
      )
      .orderBy(desc(schema.orders.createdAt));

    if (flagged.length === 0) return [];

    const originalIds = [...new Set(flagged.map((d) => d.duplicateOfId).filter(Boolean))] as string[];
    const originalById = new Map<string, (typeof flagged)[number]>();
    if (originalIds.length > 0) {
      const originalRows = await this.db
        .select()
        .from(schema.orders)
        .where(
          and(
            inArray(schema.orders.id, originalIds),
            ...(bCond ? [bCond] : []),
            ...(cCond ? [cCond] : []),
          ),
        );
      for (const row of originalRows) originalById.set(row.id, row);
    }

    return flagged.map((dup) => {
      const origRow = dup.duplicateOfId ? originalById.get(dup.duplicateOfId) ?? null : null;
      const original = (() => {
        if (!origRow) return null;
        const { customerPhone, ...o } = origRow;
        return {
          ...o,
          customerPhoneDisplay: formatOrderCustomerPhoneDisplay(customerPhone, origRow.customerPhoneHash, origRow.currencyCode),
        };
      })();
      const { customerPhone: dupPhone, ...dupRest } = dup;
      return {
        duplicate: {
          ...dupRest,
          customerPhoneDisplay: formatOrderCustomerPhoneDisplay(dupPhone, dup.customerPhoneHash, dup.currencyCode),
        },
        original,
        flagKind: (dup.isDuplicate === 'POSSIBLY_DUPLICATE' ? 'POSSIBLY_DUPLICATE' : 'FLAGGED') as
          | 'FLAGGED'
          | 'POSSIBLY_DUPLICATE',
      };
    });
  }

  /**
   * Merge a duplicate order into the original (combine quantities).
   */
  async mergeDuplicate(duplicateId: string, originalId: string, actor: SessionUser) {
    // Get both orders
    const [dupRows, origRows] = await Promise.all([
      this.db.select().from(schema.orders).where(eq(schema.orders.id, duplicateId)).limit(1),
      this.db.select().from(schema.orders).where(eq(schema.orders.id, originalId)).limit(1),
    ]);

    const duplicate = dupRows[0];
    const original = origRows[0];

    if (!duplicate || !original) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    }

    // Merging mutates the original's quantities and cancels the duplicate
    // outside the transition machinery, so both must still be PRE-ALLOCATION:
    // beyond CONFIRMED the duplicate holds a 3PL reservation that a direct
    // status write would leak, and the original's new quantities would bypass
    // the availability gate and the allocated reservation entirely.
    const MERGEABLE_STATUSES = ['UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED', 'CONFIRMED'];
    if (!MERGEABLE_STATUSES.includes(original.status)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Cannot merge into an order in status ${original.status}. Merge before allocation.`,
      });
    }
    if (!MERGEABLE_STATUSES.includes(duplicate.status)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Cannot merge away an order in status ${duplicate.status}. Merge before allocation.`,
      });
    }

    // Get items from both orders
    const [dupItems, origItems] = await Promise.all([
      this.db.select().from(schema.orderItems).where(eq(schema.orderItems.orderId, duplicateId)),
      this.db.select().from(schema.orderItems).where(eq(schema.orderItems.orderId, originalId)),
    ]);

    await withActor(this.db, actor, async (tx) => {
      // Merge quantities: for matching products add quantities, for new products add items
      for (const dupItem of dupItems) {
        const matchingOrig = origItems.find((oi) => oi.productId === dupItem.productId);
        if (matchingOrig) {
          // Add quantities
          await tx
            .update(schema.orderItems)
            .set({ quantity: matchingOrig.quantity + dupItem.quantity })
            .where(eq(schema.orderItems.id, matchingOrig.id));
        } else {
          // Add new item to original order
          await tx.insert(schema.orderItems).values({
            orderId: originalId,
            productId: dupItem.productId,
            quantity: dupItem.quantity,
            unitPrice: dupItem.unitPrice,
          });
        }
      }

      // Update original order total
      const newTotal =
        parseFloat(original.totalAmount ?? '0') + parseFloat(duplicate.totalAmount ?? '0');
      await tx
        .update(schema.orders)
        .set({
          totalAmount: sql`${newTotal}::numeric`,
          deliveryNotes: [original.deliveryNotes, `[Merged from order ${duplicateId}]`]
            .filter(Boolean)
            .join(' | '),
          updatedAt: new Date(),
        })
        .where(eq(schema.orders.id, originalId));

      // Mark duplicate as merged and cancel it
      await tx
        .update(schema.orders)
        .set({
          isDuplicate: 'MERGED',
          duplicateOfId: originalId,
          status: 'CANCELLED',
          deliveryNotes: `Merged into order ${originalId}`,
          updatedAt: new Date(),
        })
        .where(eq(schema.orders.id, duplicateId));
    });

    this.events.emitToRoom('cs-all', 'cs:duplicates_changed', {}, actor.currentBranchId ?? null);
    return { merged: true, originalId, duplicateId };
  }

  /**
   * Dismiss a flagged duplicate — mark as legitimate new order.
   */
  async dismissDuplicate(orderId: string, actor: SessionUser) {
    await withActor(this.db, actor, async (tx) =>
      tx
        .update(schema.orders)
        .set({
          isDuplicate: 'DISMISSED',
          duplicateOfId: null,
          updatedAt: new Date(),
        })
        .where(eq(schema.orders.id, orderId)),
    );

    this.events.emitToRoom('cs-all', 'cs:duplicates_changed', {}, actor.currentBranchId ?? null);
    return { dismissed: true };
  }

  /**
   * Detect potential duplicates for a new order.
   * Checks for orders with the same phone hash + product within 24 hours.
   */
  async detectDuplicates(phoneHash: string, productIds: string[]) {
    if (productIds.length === 0) return [];
    const potential = await this.db
      .select()
      .from(schema.orders)
      .where(
        and(
          eq(schema.orders.customerPhoneHash, phoneHash),
          exists(
            this.db
              .select({ one: sql`1` })
              .from(schema.orderItems)
              .where(
                and(
                  eq(schema.orderItems.orderId, schema.orders.id),
                  inArray(schema.orderItems.productId, productIds),
                ),
              ),
          ),
          sql`${schema.orders.createdAt} >= NOW() - INTERVAL '24 hours'`,
          sql`${schema.orders.isDuplicate} IS NULL OR ${schema.orders.isDuplicate} = 'DISMISSED'`,
          sql`${schema.orders.status} != 'CANCELLED'`,
        ),
      )
      .orderBy(desc(schema.orders.createdAt))
      .limit(5);

    return potential.map((order) => {
      const { customerPhone, ...rest } = order;
      return {
        ...rest,
        customerPhoneDisplay: formatOrderCustomerPhoneDisplay(customerPhone, order.customerPhoneHash, order.currencyCode),
      };
    });
  }


  /**
   * Record one `cross_funnel_attempts` row per product when the new order
   * collides with a prior different-MB winner. Idempotency is not guaranteed
   * by the table (no unique index) — callers gate via `findCrossFunnelCandidates`.
   *
   * Insert failures are logged at `error` level (not swallowed) — these rows
   * are the audit trail for Pillar 2 / attribution truth, and a silent drop
   * is exactly what masked the 2026-05-24 incident.
   */

  /**
   * Universal 14-day dedup: same phone + any overlapping product within 14 days.
   * Ignores MB, campaign, offer label, quantity — pure phone×product match.
   * Winner: highest lifecycle status, ties → oldest createdAt.
   * Beyond 14 days, treat as a legitimate repeat purchase.
   */
  /** An `orders` row as a duplicate winner (exact repeat flag). Null when it is gone. */
  private async loadOrderAsDedupWinner(orderId: string): Promise<DedupWinner | null> {
    const [row] = await this.db
      .select({
        id: schema.orders.id,
        mediaBuyerId: schema.orders.mediaBuyerId,
        status: schema.orders.status,
        createdAt: schema.orders.createdAt,
        campaignId: schema.orders.campaignId,
        orderNumber: schema.orders.orderNumber,
      })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    if (!row) return null;
    return {
      id: row.id,
      mediaBuyerId: row.mediaBuyerId ?? null,
      status: row.status,
      createdAt: row.createdAt,
      source: 'orders',
      campaignId: row.campaignId ?? null,
      orderNumber: row.orderNumber ?? null,
    };
  }

  private async findExistingOrderForDedup(
    phoneHash: string,
    productIds: string[],
    opts?: { skipCartOrders?: boolean; executor?: DbOrTx; includeCompleted?: boolean; windowDays?: number },
  ): Promise<DedupWinner | null> {
    if (!phoneHash || productIds.length === 0) return null;

    // Run every read on the caller-supplied executor when provided. Manual create
    // paths pass their INSERT transaction so the dedup SELECT and the INSERT are
    // serialized by the same transaction-scoped advisory lock (fixes the
    // fail-open race that let rapid CS re-submits create duplicates). Defaults to
    // the pool for the edge-form path, which passes no executor.
    const db = opts?.executor ?? this.db;

    // Which statuses can never block a new order. Rationale, prod measurements
    // and the includeCompleted contract live in `dedup-excluded-statuses.ts`,
    // which is unit-tested — this decision is the whole behaviour of the guard.
    //
    // Applies to EVERY create path, edge form included (owner sign-off
    // 2026-09-11). Loosening dedup is fail-OPEN: it can only ever create more
    // orders, never reject one, so it cannot repeat the 2026-08-04 freeze.
    const excludedStatuses = dedupExcludedStatuses(
      opts?.includeCompleted ?? false,
    ) as unknown as (typeof schema.orders.$inferSelect)['status'][];

    // 14-day window (DUPLICATE_RULES windowDays when the caller passes one):
    // same phone + overlapping product inside the window = duplicate.
    const fourteenDaysAgo = new Date(Date.now() - (opts?.windowDays ?? 14) * 24 * 60 * 60 * 1000);

    // Step 1: find candidates across orders, cart_orders, and follow_up_orders.
    type Candidate = {
      id: string;
      mediaBuyerId: string | null;
      status: string;
      createdAt: Date;
      campaignId: string | null;
      orderNumber: number | null;
      source: 'orders' | 'cart_orders' | 'follow_up_orders';
    };

    const [orderCandidates, cartCandidates, followUpCandidates] = await Promise.all([
      db
        .select({
          id: schema.orders.id,
          mediaBuyerId: schema.orders.mediaBuyerId,
          status: schema.orders.status,
          createdAt: schema.orders.createdAt,
          campaignId: schema.orders.campaignId,
          orderNumber: schema.orders.orderNumber,
        })
        .from(schema.orders)
        .where(
          and(
            eq(schema.orders.customerPhoneHash, phoneHash),
            notInArray(schema.orders.status, excludedStatuses),
            isNull(schema.orders.deletedAt),
            gte(schema.orders.createdAt, fourteenDaysAgo),
          ),
        )
        .orderBy(desc(schema.orders.createdAt))
        .limit(50),
      opts?.skipCartOrders
        ? Promise.resolve([])
        : db
            .select({
              id: schema.cartOrders.id,
              mediaBuyerId: schema.cartOrders.mediaBuyerId,
              status: schema.cartOrders.status,
              createdAt: schema.cartOrders.createdAt,
              campaignId: schema.cartOrders.campaignId,
              orderNumber: schema.cartOrders.orderNumber,
            })
            .from(schema.cartOrders)
            .where(
              and(
                eq(schema.cartOrders.customerPhoneHash, phoneHash),
                notInArray(schema.cartOrders.status, excludedStatuses),
                isNull(schema.cartOrders.deletedAt),
                gte(schema.cartOrders.createdAt, fourteenDaysAgo),
              ),
            )
            .orderBy(desc(schema.cartOrders.createdAt))
            .limit(50),
      db
        .select({
          id: schema.followUpOrders.id,
          mediaBuyerId: schema.followUpOrders.mediaBuyerId,
          status: schema.followUpOrders.status,
          createdAt: schema.followUpOrders.createdAt,
          campaignId: schema.followUpOrders.campaignId,
          orderNumber: schema.followUpOrders.orderNumber,
        })
        .from(schema.followUpOrders)
        .where(
          and(
            eq(schema.followUpOrders.customerPhoneHash, phoneHash),
            notInArray(schema.followUpOrders.status, excludedStatuses),
            isNull(schema.followUpOrders.deletedAt),
            gte(schema.followUpOrders.createdAt, fourteenDaysAgo),
          ),
        )
        .orderBy(desc(schema.followUpOrders.createdAt))
        .limit(50),
    ]);

    const candidates: Candidate[] = [
      ...orderCandidates.map((c) => ({ ...c, source: 'orders' as const })),
      ...cartCandidates.map((c) => ({ ...c, source: 'cart_orders' as const })),
      ...followUpCandidates.map((c) => ({ ...c, source: 'follow_up_orders' as const })),
    ];

    if (candidates.length === 0) return null;

    // Step 2: check which candidates have overlapping products across all item tables.
    // Collect ALL matching order IDs (no limit) so winner ranking sees every overlap.
    const orderIds = orderCandidates.map((c) => c.id);
    const cartIds = cartCandidates.map((c) => c.id);
    const fuIds = followUpCandidates.map((c) => c.id);

    const itemQueries = await Promise.all([
      orderIds.length > 0
        ? db
            .selectDistinct({ orderId: schema.orderItems.orderId })
            .from(schema.orderItems)
            .where(and(inArray(schema.orderItems.orderId, orderIds), inArray(schema.orderItems.productId, productIds)))
        : Promise.resolve([] as { orderId: string }[]),
      cartIds.length > 0
        ? db
            .selectDistinct({ orderId: schema.cartOrderItems.cartOrderId })
            .from(schema.cartOrderItems)
            .where(and(inArray(schema.cartOrderItems.cartOrderId, cartIds), inArray(schema.cartOrderItems.productId, productIds)))
        : Promise.resolve([] as { orderId: string }[]),
      fuIds.length > 0
        ? db
            .selectDistinct({ orderId: schema.followUpOrderItems.followUpOrderId })
            .from(schema.followUpOrderItems)
            .where(and(inArray(schema.followUpOrderItems.followUpOrderId, fuIds), inArray(schema.followUpOrderItems.productId, productIds)))
        : Promise.resolve([] as { orderId: string }[]),
    ]);

    const matchingOrderIdSet = new Set([
      ...itemQueries[0].map((m) => m.orderId),
      ...itemQueries[1].map((m) => m.orderId),
      ...itemQueries[2].map((m) => m.orderId),
    ]);

    if (matchingOrderIdSet.size === 0) return null;

    // Step 3: pick the winner (highest lifecycle status, then oldest).
    const STATUS_RANK: Record<string, number> = {
      REMITTED: 10, DELIVERED: 9, PARTIALLY_DELIVERED: 8, IN_TRANSIT: 7,
      DISPATCHED: 6, AGENT_ASSIGNED: 5, CONFIRMED: 4, CS_ENGAGED: 3,
      CS_ASSIGNED: 2, UNPROCESSED: 1,
    };
    const matches = candidates
      .filter((c) => matchingOrderIdSet.has(c.id))
      .sort((a, b) => {
        const rankDiff = (STATUS_RANK[b.status] ?? 0) - (STATUS_RANK[a.status] ?? 0);
        if (rankDiff !== 0) return rankDiff;
        return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      });

    const winner = matches[0];
    if (!winner) return null;
    return {
      id: winner.id,
      mediaBuyerId: winner.mediaBuyerId,
      status: winner.status,
      createdAt: winner.createdAt,
      source: winner.source,
      campaignId: winner.campaignId,
      orderNumber: winner.orderNumber,
    };
  }

  /** Public: the external order intake records its own skipped rows here too. */
  async recordCrossFunnelAttempt(args: {
    customerPhoneHash: string;
    customerPhone: string | null;
    customerName: string;
    productIds: string[];
    /** Null when no MB could be resolved — the row is recorded unattributed (0346). */
    mediaBuyerId: string | null;
    campaignId: string | null;
    branchId: string | null;
    winner: {
      id: string;
      mediaBuyerId: string;
      // Winner may live in orders / cart_orders / follow_up_orders. Denormalize
      // its identity here so the cross-funnel read path never has to know which
      // table it came from (mig 0305). Optional for back-compat with any caller
      // that hasn't been updated — reads COALESCE over the legacy orders join.
      source?: 'orders' | 'cart_orders' | 'follow_up_orders';
      campaignId?: string | null;
      orderNumber?: number | null;
      status?: string | null;
    };
  }): Promise<void> {
    try {
      await this.db.insert(schema.crossFunnelAttempts).values(
        args.productIds.map((productId) => ({
          customerPhoneHash: args.customerPhoneHash,
          // Pillar 2 — Lead Fortress: do not persist raw phone in secondary tables.
          // The cross-funnel UI derives the display phone from the original order
          // (behind role-based access control).
          customerPhone: null,
          customerName: args.customerName,
          productId,
          mediaBuyerId: args.mediaBuyerId,
          campaignId: args.campaignId,
          branchId: args.branchId,
          originalOrderId: args.winner.id,
          originalOrderSource: args.winner.source ?? 'orders',
          originalMediaBuyerId: args.winner.mediaBuyerId,
          originalCampaignId: args.winner.campaignId ?? null,
          originalOrderNumber: args.winner.orderNumber ?? null,
          originalOrderStatus: args.winner.status ?? null,
        })),
      );
      // Info log so monitoring can verify detection is firing without waiting
      // for someone to open the cross-funnel UI.
      this.logger.log(
        {
          runnerUpMbId: args.mediaBuyerId,
          winnerMbId: args.winner.mediaBuyerId,
          winnerOrderId: args.winner.id,
          productCount: args.productIds.length,
        },
        'cross-funnel attempt recorded',
      );
    } catch (err) {
      this.logger.error(
        {
          err,
          phoneHash: args.customerPhoneHash,
          runnerUpMbId: args.mediaBuyerId,
          winnerMbId: args.winner.mediaBuyerId,
          winnerOrderId: args.winner.id,
        },
        'cross-funnel attempt insert FAILED — runner-up not recorded',
      );
    }
  }



  /**
   * Bulk transition multiple orders to a new status.
   * Each order is validated individually — partial success is possible.
   * Returns success/failure counts with per-order details.
   */
  async bulkTransition(
    orderIds: string[],
    newStatus: string,
    metadata: Record<string, unknown> | undefined,
    actor: SessionUser,
    effectiveBranchIds?: string[] | null,
  ) {
    const results: Array<{
      orderId: string;
      success: boolean;
      error?: string;
    }> = [];

    for (const orderId of orderIds) {
      try {
        // Per-order company check inside the loop: a cross-company id is
        // reported as a failed row rather than aborting the whole batch,
        // matching how every other per-order error is handled here.
        await this.assertOrderInCompanyScope(orderId, effectiveBranchIds);
        await this.transition(
          { orderId, newStatus: newStatus as OrderStatus, metadata },
          actor,
        );
        results.push({ orderId, success: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown error';
        results.push({ orderId, success: false, error: message });
      }
    }

    const succeeded = results.filter((r) => r.success).length;
    const failed = results.filter((r) => !r.success).length;

    return { results, succeeded, failed, total: orderIds.length };
  }

  /**
   * Bulk assign multiple orders to one or more Sales closers.
   * - One agent: every order goes to that agent (same as before).
   * - Multiple agents: each order is assigned to a uniformly random pick from the list.
   */
  async bulkAssignToCS(
    orderIds: string[],
    csCloserIds: string[],
    actor: SessionUser,
    options?: { reason?: string },
  ) {
    const agents = [...new Set(csCloserIds)].filter(Boolean);
    if (agents.length === 0) {
      throw new Error('At least one closer is required');
    }

    const results: Array<{
      orderId: string;
      success: boolean;
      error?: string;
    }> = [];

    for (const orderId of orderIds) {
      try {
        const idx = Math.floor(Math.random() * agents.length);
        await this.assignToCS(orderId, agents[idx]!, actor, { reason: options?.reason });
        results.push({ orderId, success: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown error';
        results.push({ orderId, success: false, error: message });
      }
    }

    const succeeded = results.filter((r) => r.success).length;
    const failed = results.filter((r) => !r.success).length;

    return { results, succeeded, failed, total: orderIds.length };
  }

  /**
   * Build a meaningful notification body for "order assigned to you" pings — replaces
   * the legacy "An order has been assigned to you. Please attend to it." stub. Includes
   * customer name + amount so the Sales rep can prioritise without opening the order.
   */
  private formatAssignedOrderBody(input: {
    customerName: string | null;
    totalAmount: string | number | null;
    currencyCode?: string | null;
    branchName?: string | null;
  }): string {
    const parts: string[] = [];
    const name = input.customerName?.trim();
    if (name) parts.push(name);
    const amt =
      typeof input.totalAmount === 'string'
        ? Number(input.totalAmount)
        : input.totalAmount;
    if (typeof amt === 'number' && Number.isFinite(amt) && amt > 0) {
      parts.push(`${symbolForCurrencyCode(input.currencyCode)}${Math.round(amt).toLocaleString('en-US')}`);
    }
    if (input.branchName?.trim()) parts.push(input.branchName.trim());
    if (parts.length === 0) {
      return 'A new order is in your queue. Tap to call the customer.';
    }
    return `${parts.join(' • ')} — tap to call the customer.`;
  }

  /**
   * Get the order timeline for a specific order, filtered by the actor's role.
   * CS roles see: ORDER_RECEIVED, ORDER_AUTO_ASSIGNED, ORDER_MANUALLY_ASSIGNED, ORDER_REASSIGNED,
   *   ORDER_CLAIMED, CALL_INITIATED, CALL_COMPLETED, CALL_NO_ANSWER, CALL_FAILED,
   *   MANUAL_CALL_LOGGED, SMS_SENT, WHATSAPP_SENT, ORDER_CONFIRMED, ORDER_CANCELLED,
   *   ADDRESS_UPDATED, QUANTITY_UPDATED, CALLBACK_SCHEDULED, SUPERVISOR_WATCHING,
   *   CS_ORDER_COMMENT.
   * Logistics roles see: ORDER_ALLOCATED, ORDER_DISPATCHED, ORDER_IN_TRANSIT, ORDER_DELIVERED,
   *   ORDER_PARTIALLY_DELIVERED, ORDER_RETURNED, ORDER_RESTOCKED, ORDER_WRITTEN_OFF.
   * Marketing/Finance/SuperAdmin see all events.
   */
  async getOrderTimeline(orderId: string, actor: SessionUser) {
    const CS_EVENTS = new Set([
      'ORDER_RECEIVED', 'ORDER_AUTO_ASSIGNED', 'ORDER_MANUALLY_ASSIGNED', 'ORDER_REASSIGNED',
      'ORDER_CLAIMED', 'ORDER_VIEWED', 'CALL_INITIATED', 'CALL_COMPLETED', 'CALL_NO_ANSWER',
      'CALL_FAILED', 'MANUAL_CALL_LOGGED', 'SMS_SENT', 'WHATSAPP_SENT', 'ORDER_CONFIRMED',
      'ORDER_CANCELLED', 'ADDRESS_UPDATED', 'QUANTITY_UPDATED', 'CALLBACK_SCHEDULED',
      'SUPERVISOR_WATCHING', 'PAYMENT_RECEIVED', 'ORDER_ARCHIVED',
      'LINE_PRICE_CHANGE_REQUESTED', 'LINE_PRICE_CHANGE_APPROVED', 'LINE_PRICE_CHANGE_REJECTED',
      'CS_ORDER_COMMENT', 'OFFER_CHECK_FLAGGED', 'OFFER_CHECK_CLEARED',
    ]);
    const LOGISTICS_EVENTS = new Set([
      'ORDER_ALLOCATED', 'ORDER_DISPATCHED', 'ORDER_IN_TRANSIT', 'ORDER_DELIVERED',
      'ORDER_PARTIALLY_DELIVERED', 'ORDER_RETURNED', 'ORDER_RESTOCKED', 'ORDER_WRITTEN_OFF',
      'ORDER_ARCHIVED',
    ]);

    // Match the same visibility rules as `orders.getById` (which is what the
    // order detail page itself uses). Relying on RLS alone here caused a
    // confusing "No timeline events yet" empty state for branch-scoped users
    // when `order_timeline_events.branch_id` (or the synthetic ORDER_RECEIVED)
    // didn't match their active branch session.
    let order: Awaited<ReturnType<typeof this.getById>>;
    try {
      order = await this.getById(orderId);
    } catch {
      // Fallback: the ID may be a follow-up order — return its timeline from
      // the follow_up_order_timeline_events table instead.
      const fuRows = await this.db
        .select()
        .from(schema.followUpOrderTimelineEvents)
        .where(eq(schema.followUpOrderTimelineEvents.followUpOrderId, orderId))
        .orderBy(asc(schema.followUpOrderTimelineEvents.createdAt));
      const isCloser = actor.role === 'CS_CLOSER';
      return fuRows.map((r) => ({
        ...r,
        orderId,
        actorName: r.actorName ?? null,
        // Closers see a generic message — no source order reference
        ...(isCloser && r.eventType === 'ORDER_RECEIVED' ? {
          description: 'Order received for follow-up.',
          metadata: null,
        } : {}),
      }));
    }
    this.assertActorMayViewOrderForRead(actor, order);

    // CS_CLOSER viewing a follow-up order sees it as a fresh order — no prior history.
    // HoCS / Admin / SuperAdmin still see the full timeline.
    if (actor.role === 'CS_CLOSER' && order.isFollowUp) {
      return [];
    }

    const rows = await this.db
      .select()
      .from(schema.orderTimelineEvents)
      .where(eq(schema.orderTimelineEvents.orderId, orderId))
      .orderBy(asc(schema.orderTimelineEvents.createdAt));

    const hasOrderReceived = rows.some((r) => r.eventType === 'ORDER_RECEIVED');
    let mergedRows = rows;
    if (!hasOrderReceived) {
      // Use the already-authorized order row as the source of truth.
      // Important: `order_timeline_events` is branch-scoped, so stamp the
      // synthetic ORDER_RECEIVED with the order's branchId (not null) to keep it
      // visible under branch-scoped RLS.
      const ord = {
        id: order.id,
        createdAt: order.createdAt,
        orderSource: order.orderSource,
        mediaBuyerId: order.mediaBuyerId,
        assignedCsId: order.assignedCsId,
        branchId: order.branchId ?? null,
      };
      {
        const [mediaBuyerName, assignedCsName] = await Promise.all([
          ord.mediaBuyerId ? this.resolveUserNameById(ord.mediaBuyerId) : Promise.resolve(null),
          ord.orderSource === 'offline' && ord.assignedCsId
            ? this.resolveUserNameById(ord.assignedCsId)
            : Promise.resolve(null),
        ]);
        const mbSuffix = mediaBuyerName ? ` — attributed to media buyer ${mediaBuyerName}` : '';
        const synthetic =
          ord.orderSource === 'offline'
            ? ({
                id: `derived:${ord.id}:order_received`,
                orderId: ord.id,
                eventType: 'ORDER_RECEIVED' as const,
                actorId: ord.assignedCsId,
                actorName: assignedCsName,
                description: `Offline order created${mbSuffix}`,
                metadata: {
                  derivedFromOrderRow: true,
                  ...(mediaBuyerName && ord.mediaBuyerId
                    ? { mediaBuyerId: ord.mediaBuyerId, mediaBuyerName }
                    : {}),
                },
                branchId: ord.branchId,
                createdAt: ord.createdAt,
              } satisfies (typeof rows)[number])
            : ({
                id: `derived:${ord.id}:order_received`,
                orderId: ord.id,
                eventType: 'ORDER_RECEIVED' as const,
                actorId: EDGE_FORM_ACTOR_ID,
                actorName: 'Edge form',
                description: `Order received from sales form${mbSuffix}`,
                metadata: {
                  derivedFromOrderRow: true,
                  ...(mediaBuyerName && ord.mediaBuyerId
                    ? { mediaBuyerId: ord.mediaBuyerId, mediaBuyerName }
                    : {}),
                },
                branchId: ord.branchId,
                createdAt: ord.createdAt,
              } satisfies (typeof rows)[number]);
        mergedRows = [...rows, synthetic].sort(
          (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
        );
      }
    }

    // Permission-based filtering. Anyone with broad audit access sees everything;
    // CS-scope actors and logistics-scope actors see CS+logistics events; marketing
    // sees lifecycle events but not supervisor mirror events.
    const eventPerms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const hasEventPerm = (code: string) =>
      actor.role === 'SUPER_ADMIN' || eventPerms.includes(canonicalPermissionCode(code));
    const seesAll =
      actor.role === 'SUPER_ADMIN' ||
      hasEventPerm('audit.read') ||
      hasEventPerm('finance.read') ||
      hasEventPerm('hr.read');
    const seesCsAndLogistics =
      hasEventPerm('cs.scope.global') ||
      hasEventPerm('logistics.scope.global') ||
      hasEventPerm('cs.leaderboard') ||
      hasEventPerm('logistics.read') ||
      actor.role === 'CS_CLOSER';

    // External-form orders were stamped "from sales form" before the external
    // wording existed: show the true source on read (stored rows stay as-is).
    if (order.captureSource === EXTERNAL_FORM_CAPTURE_SOURCE) {
      mergedRows = mergedRows.map((row) =>
        row.eventType === 'ORDER_RECEIVED' && row.description?.startsWith('Order received from sales form')
          ? {
              ...row,
              actorName: EXTERNAL_FORM_ACTOR_NAME,
              description: row.description.replace('Order received from sales form', 'Order received from external sales form'),
            }
          : row,
      );
    }

    return mergedRows.filter((row) => {
      const eventType = row.eventType as string;
      if (seesAll) return true;
      if (seesCsAndLogistics) {
        return CS_EVENTS.has(eventType) || LOGISTICS_EVENTS.has(eventType);
      }
      // Marketing and other roles — see order lifecycle but not supervisor events
      return eventType !== 'SUPERVISOR_WATCHING';
    });
  }

  private async resolveUserNameById(userId: string): Promise<string | null> {
    const row = await this.db
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);
    return row[0]?.name ?? null;
  }

  /**
   * The order's company order prefix, via its branch. Used so a notification
   * reads "ZAR-113037" rather than "YNS-113037" — with one shared prefix,
   * nothing on the face of a notification said which company an order belonged
   * to. Returns null when the order has no branch, in which case the formatter
   * keeps the default rather than guessing a company.
   */
  /** resolveOrderPrefix for callers that hold only an order id. */
  /**
   * The order number customers see (e.g. YNS-12332, with the company prefix), for
   * the payment thank-you page. Never the internal id. Null when unknown.
   */
  async customerOrderRef(orderId: string): Promise<string | null> {
    const [row] = await this.db
      .select({
        orderNumber: schema.orders.orderNumber,
        branchId: schema.orders.branchId,
        servicingBranchId: schema.orders.servicingBranchId,
      })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    if (!row?.orderNumber) return null;
    return formatOrderNumber(row.orderNumber, (await this.resolveOrderPrefix(row)) ?? undefined);
  }

  private async resolveOrderPrefixByOrderId(orderId: string): Promise<string | null> {
    const [row] = await this.db
      .select({
        branchId: schema.orders.branchId,
        servicingBranchId: schema.orders.servicingBranchId,
      })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    return row ? this.resolveOrderPrefix(row) : null;
  }

  private async resolveOrderPrefix(order: {
    servicingBranchId?: string | null;
    branchId?: string | null;
  }): Promise<string | null> {
    const branchId = order.servicingBranchId ?? order.branchId;
    if (!branchId) return null;
    const [row] = await this.db
      .select({ orderPrefix: schema.branchGroups.orderPrefix })
      .from(schema.branches)
      .innerJoin(schema.branchGroups, eq(schema.branchGroups.id, schema.branches.groupId))
      .where(eq(schema.branches.id, branchId))
      .limit(1);
    return row?.orderPrefix ?? null;
  }

  /**
   * DIAGNOSTIC: trace an order by its human YNS number, including DELETED rows.
   *
   * The normal order search/list tools apply `deleted_at IS NULL` + graduation
   * exclusions, so a soft-deleted order is invisible to them — which is exactly
   * why "my order is missing" reports can't be answered by the standard tools.
   * This method deliberately ignores those filters so an authorized investigator
   * (Admin / HoCS via the AI assistant) can see:
   *   - the order row even when status = DELETED,
   *   - its full timeline (why/when/who),
   *   - if it was auto-deleted as a duplicate, the resolved "winner" order and
   *     whether that winner was already delivered (i.e. a false-positive on a
   *     legitimate repeat purchase).
   *
   * Phone numbers are NOT included here — the AI executor masks them anyway, and
   * the caller must be admin/CS-lead gated at the tool layer.
   */
  async traceOrderByNumber(
    orderNumber: number,
    /**
     * COMPANY BOUNDARY. Order numbers are a single global sequence shared by
     * every company, so a bare `WHERE order_number = ?` lets any caller pull
     * another company's order by guessing a number. The AI assistant's
     * trace_order tool reaches this, and it was the only tool in the executor
     * passing no scope — so the model would surface another company's customer
     * name, status and assigned staff on request.
     */
    effectiveBranchIds?: string[] | null,
  ): Promise<{
    found: boolean;
    order?: {
      id: string;
      orderNumber: number;
      customerName: string | null;
      status: string;
      orderSource: string | null;
      isFollowUp: boolean;
      isDuplicate: string | null;
      deletedAt: Date | null;
      deliveredAt: Date | null;
      createdAt: Date;
      updatedAt: Date;
      assignedCsName: string | null;
      branchId: string | null;
      servicingBranchId: string | null;
    };
    timeline?: Array<{
      eventType: string;
      actorName: string | null;
      description: string;
      metadata: unknown;
      createdAt: Date;
    }>;
    deletion?: {
      deletedAsDuplicate: boolean;
      winnerOrderNumber: number | null;
      winnerStatus: string | null;
      winnerDeliveredAt: Date | null;
      likelyFalsePositive: boolean;
      explanation: string;
    };
  }> {
    const [order] = await this.db
      .select({
        id: schema.orders.id,
        orderNumber: schema.orders.orderNumber,
        customerName: schema.orders.customerName,
        status: schema.orders.status,
        orderSource: schema.orders.orderSource,
        isFollowUp: schema.orders.isFollowUp,
        isDuplicate: schema.orders.isDuplicate,
        deletedAt: schema.orders.deletedAt,
        deliveredAt: schema.orders.deliveredAt,
        createdAt: schema.orders.createdAt,
        updatedAt: schema.orders.updatedAt,
        assignedCsName: schema.users.name,
        branchId: schema.orders.branchId,
        servicingBranchId: schema.orders.servicingBranchId,
      })
      .from(schema.orders)
      .leftJoin(schema.users, eq(schema.users.id, schema.orders.assignedCsId))
      .where(
        and(
          eq(schema.orders.orderNumber, orderNumber),
          ...(effectiveBranchIds?.length
            ? [or(
                inArray(schema.orders.servicingBranchId, effectiveBranchIds),
                inArray(schema.orders.branchId, effectiveBranchIds),
              )!]
            : []),
        ),
      )
      .limit(1);

    if (!order) {
      return { found: false };
    }

    const timelineRows = await this.db
      .select({
        eventType: schema.orderTimelineEvents.eventType,
        actorName: schema.orderTimelineEvents.actorName,
        description: schema.orderTimelineEvents.description,
        metadata: schema.orderTimelineEvents.metadata,
        createdAt: schema.orderTimelineEvents.createdAt,
      })
      .from(schema.orderTimelineEvents)
      .where(eq(schema.orderTimelineEvents.orderId, order.id))
      .orderBy(asc(schema.orderTimelineEvents.createdAt));

    // If this order was auto-deleted as a duplicate, resolve the winner and
    // judge whether the deletion was a false positive (winner already delivered
    // before this order was even created => legitimate repeat purchase).
    let deletion: Awaited<ReturnType<OrdersService['traceOrderByNumber']>>['deletion'];
    const dupEvent = [...timelineRows]
      .reverse()
      .find((e) => e.eventType === 'ORDER_DUPLICATE_FLAGGED');
    const winnerId =
      dupEvent && dupEvent.metadata && typeof dupEvent.metadata === 'object'
        ? (dupEvent.metadata as Record<string, unknown>)['winnerId']
        : undefined;

    if (order.status === 'DELETED' && dupEvent) {
      let winnerOrderNumber: number | null = null;
      let winnerStatus: string | null = null;
      let winnerDeliveredAt: Date | null = null;
      let dupWinnerPrefix: string | null = null;
      if (typeof winnerId === 'string') {
        const [winner] = await this.db
          .select({
            orderNumber: schema.orders.orderNumber,
            status: schema.orders.status,
            deliveredAt: schema.orders.deliveredAt,
            branchId: schema.orders.branchId,
            servicingBranchId: schema.orders.servicingBranchId,
          })
          .from(schema.orders)
          .where(eq(schema.orders.id, winnerId))
          .limit(1);
        if (winner) {
          winnerOrderNumber = winner.orderNumber;
          winnerStatus = winner.status;
          winnerDeliveredAt = winner.deliveredAt;
          dupWinnerPrefix = await this.resolveOrderPrefix(winner);
        }
      }
      const likelyFalsePositive =
        (winnerStatus === 'DELIVERED' || winnerStatus === 'REMITTED') &&
        winnerDeliveredAt != null &&
        winnerDeliveredAt < order.createdAt;
      deletion = {
        deletedAsDuplicate: true,
        winnerOrderNumber,
        winnerStatus,
        winnerDeliveredAt,
        likelyFalsePositive,
        explanation: likelyFalsePositive
          ? `Auto-deleted as a duplicate of ${formatOrderNumber(winnerOrderNumber, dupWinnerPrefix)}, but that order was already ${winnerStatus} before this one was created. This is a legitimate repeat purchase, not a duplicate — it should be restored.`
          : `Auto-deleted as a duplicate of ${winnerOrderNumber != null ? formatOrderNumber(winnerOrderNumber, dupWinnerPrefix) : '(unknown)'} by the duplicate-detection rules (same customer + product within the dedup window).`,
      };
    } else if (order.status === 'DELETED') {
      deletion = {
        deletedAsDuplicate: false,
        winnerOrderNumber: null,
        winnerStatus: null,
        winnerDeliveredAt: null,
        likelyFalsePositive: false,
        explanation:
          'Order was deleted, but not by the duplicate rules. See the timeline for the deleting event and actor.',
      };
    }

    return { found: true, order, timeline: timelineRows, deletion };
  }

  /**
   * Append an event to the order_timeline_events table.
   * Best-effort — never throws so it does not interrupt the calling flow.
   *
   * Critical: `order_timeline_events` is branch-scoped. Always persist `branchId` so the
   * timeline remains visible under RLS when the viewer has a branch session selected.
   */
  async writeTimelineEvent(params: {
    orderId: string;
    eventType: string;
    actorId?: string | null;
    actorName?: string | null;
    description: string;
    metadata?: Record<string, unknown>;
    branchId?: string | null;
  }): Promise<void> {
    const actorId = params.actorId ?? EDGE_FORM_ACTOR_ID;
    const branchId = params.branchId ?? null;

    // We open a tiny transaction so we can reliably set both session variables
    // on the same pinned connection for branch-scoped insert policies.
    await withActorAndBranch(
      this.db,
      { id: actorId, currentBranchId: branchId },
      async (tx) => {
        await tx.insert(schema.orderTimelineEvents).values({
          orderId: params.orderId,
          eventType: params.eventType as (typeof schema.orderTimelineEvents.$inferInsert)['eventType'],
          actorId: params.actorId ?? null,
          actorName: params.actorName ?? null,
          description: params.description,
          metadata: params.metadata ?? null,
          branchId,
        });
      },
    ).catch(() => {});
  }

  /**
   * Central deletion logger — every order soft-delete MUST call this so the
   * activity log always answers "why was this order deleted, when, and by whom".
   * (Pillar 4 — Absolute Accountability.)
   *
   * Writes a single, detailed ORDER_DELETED timeline event with a machine-readable
   * `reason` in metadata plus a human sentence. Best-effort: never throws, so it
   * cannot interrupt the delete flow. Call it inside/after the delete tx.
   *
   * Reasons:
   *  - TEST_ORDER          test-order purge (name contains the word "test")
   *  - DUPLICATE_RULE      duplicate-detection cron collapsed it into a winner
   *  - MANUAL              a user deleted it directly
   *  - DUAL_APPROVAL       Finance-requested delete, CS + Logistics approved
   *  - BATCH_REVERT        follow-up batch reverted; untouched copy removed
   *  - GRADUATION_SUPERSEDED  superseded by a graduated/real order
   *  - OTHER               anything else (include a clear `detail`)
   */
  async logOrderDeletion(params: {
    orderId: string;
    reason:
      | 'TEST_ORDER'
      | 'DUPLICATE_RULE'
      | 'MANUAL'
      | 'DUAL_APPROVAL'
      | 'BATCH_REVERT'
      | 'GRADUATION_SUPERSEDED'
      | 'OTHER';
    actorId?: string | null;
    actorName?: string | null;
    branchId?: string | null;
    /** Free-text specifics shown in the sentence, e.g. the winner order, note, batch name. */
    detail?: string | null;
    /** Extra structured context merged into metadata (winnerId, batchId, note, etc.). */
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const who = params.actorName ?? (params.actorId ? 'a user' : 'the system');
    const detail = params.detail?.trim();
    const base: Record<typeof params.reason, string> = {
      TEST_ORDER:
        'Order deleted because it was detected as a test order (its name contains the word "test").',
      DUPLICATE_RULE:
        'Order deleted by the duplicate-detection rules (same customer and product as an existing order).',
      MANUAL: `Order manually deleted by ${who}.`,
      DUAL_APPROVAL:
        'Order deleted via dual-approval (Finance requested; CS and Logistics approved).',
      BATCH_REVERT:
        'Order deleted because its follow-up batch was reverted and this copy had not been worked.',
      GRADUATION_SUPERSEDED:
        'Order deleted because it was superseded by a graduated/real order for the same customer.',
      OTHER: `Order deleted by ${who}.`,
    };
    const description = detail
      ? `${base[params.reason]} ${detail}`.slice(0, 900)
      : base[params.reason];

    await this.writeTimelineEvent({
      orderId: params.orderId,
      eventType: 'ORDER_DELETED',
      actorId: params.actorId ?? null,
      actorName: params.actorName ?? null,
      description,
      branchId: params.branchId ?? null,
      metadata: { reason: params.reason, ...(detail ? { detail } : {}), ...(params.metadata ?? {}) },
    });
  }

  private buildTransitionActivityDescription(
    newStatus: string,
    options?: {
      reason?: string;
      preferredDeliveryDate?: string;
      logisticsLocationName?: string;
      /** Provider (3PL company) that owns `logisticsLocationName`. When present the
       *  timeline reads "Agent assigned for delivery at Ikeja (GIG Logistics)". */
      logisticsProviderName?: string;
      reallocatedFromName?: string;
      reallocatedFromProviderName?: string;
      /** What action triggered the CS_ENGAGED transition — drives a precise timeline line
       *  ("revealed phone for manual call" vs "started VOIP call" vs generic). */
      engagementMethod?: string;
    },
  ): string {
    const reasonSuffix = options?.reason ? ` (${options.reason})` : '';
    switch (newStatus) {
      case 'CS_ENGAGED':
        switch (options?.engagementMethod) {
          case 'phone_revealed':
            return 'CS revealed and copied the customer phone for a manual call';
          case 'voip_call_started':
            return 'CS started a VOIP call to the customer';
          case 'manual_call_logged':
            return 'CS logged a manual call to the customer';
          default:
            return 'CS started customer engagement';
        }
      case 'CONFIRMED':
        return options?.preferredDeliveryDate
          ? `Order confirmed for delivery on ${formatTimelineDate(options.preferredDeliveryDate)}`
          : 'Order confirmed';
      case 'CANCELLED':
        return `Order cancelled${reasonSuffix}`;
      case 'DELETED':
        return `Order deleted${reasonSuffix}`;
      case 'UNPROCESSED':
        return 'Order restored to the unprocessed queue';
      case 'AGENT_ASSIGNED': {
        // Render "Location (Provider)" when both are known so a reader sees the
        // 3PL company name, not just the warehouse / pickup point. CEO directive
        // 2026-05-24 — provider was previously invisible on the timeline.
        const formatLocation = (loc?: string, provider?: string) =>
          loc && provider ? `${loc} (${provider})` : loc ?? '';
        if (options?.reallocatedFromName && options?.logisticsLocationName) {
          const from = formatLocation(options.reallocatedFromName, options.reallocatedFromProviderName);
          const to = formatLocation(options.logisticsLocationName, options.logisticsProviderName);
          return `Delivery assignment moved from ${from} to ${to}`;
        }
        if (options?.logisticsLocationName) {
          return `Agent assigned for delivery at ${formatLocation(options.logisticsLocationName, options.logisticsProviderName)}`;
        }
        return 'Agent assigned for delivery (logistics)';
      }
      case 'DISPATCHED':
        return 'Order dispatched';
      case 'IN_TRANSIT':
        return 'Order marked in transit';
      case 'DELIVERED':
        return 'Order marked delivered';
      case 'PARTIALLY_DELIVERED':
        return 'Order marked partially delivered';
      case 'RETURNED':
        return `Order marked returned${reasonSuffix}`;
      case 'RESTOCKED':
        return 'Returned order restocked';
      case 'WRITTEN_OFF':
        return `Order written off${reasonSuffix}`;
      default:
        return `Order moved to ${newStatus.replace(/_/g, ' ').toLowerCase()}`;
    }
  }

  /**
   * Get per-branch order and revenue breakdown for the CEO dashboard.
   * SuperAdmin only — bypasses RLS, queries all branches directly.
   * Returns branches sorted by total orders descending.
   *
   * `branchScope` picks which column drives the grouping:
   *   - `'marketing'` (default) → `orders.branch_id` (campaign / form attribution)
   *   - `'servicing'`           → `orders.servicing_branch_id` (CS team that worked the order)
   *
   * Same order can land in two different rows depending on the scope (e.g. funnel
   * branded to Lagos but CS-routed to Abuja). The split exists because migration
   * 0150 separated attribution from servicing — see `cs_routing_sets_branch` memory.
   */
  async getBranchBreakdown(
    startDate?: string,
    endDate?: string,
    branchScope: 'marketing' | 'servicing' = 'marketing',
    effectiveBranchIds?: string[] | null,
  ): Promise<Array<{
    branchId: string;
    branchName: string;
    branchCode: string;
    totalOrders: number;
    deliveredOrders: number;
    activeOrders: number;
  }>> {
    const conditions: Parameters<typeof and>[0][] = [isNull(schema.orders.deletedAt), eq(schema.orders.isFollowUp, false)];
    if (startDate) conditions.push(gte(schema.orders.createdAt, nigeriaDayStart(startDate)));
    if (endDate) conditions.push(lte(schema.orders.createdAt, nigeriaDayEnd(endDate)));

    const branchJoinColumn =
      branchScope === 'servicing' ? schema.orders.servicingBranchId : schema.orders.branchId;

    // Scope to the active branch group when set
    const bCond = branchScopeCondition(branchJoinColumn, null, effectiveBranchIds);
    if (bCond) conditions.push(bCond);

    const whereClause = and(...conditions);

    // Join orders with branches to get per-branch counts. Scope determines whether
    // we group by marketing branch (attribution) or servicing branch (CS work).
    const rows = await this.db
      .select({
        branchId: schema.branches.id,
        branchName: schema.branches.name,
        branchCode: schema.branches.code,
        status: schema.orders.status,
        orderCount: count(),
      })
      .from(schema.orders)
      .innerJoin(schema.branches, eq(branchJoinColumn, schema.branches.id))
      .where(whereClause)
      .groupBy(schema.branches.id, schema.branches.name, schema.branches.code, schema.orders.status);

    // Aggregate counts per branch
    const byBranch = new Map<string, {
      branchId: string;
      branchName: string;
      branchCode: string;
      totalOrders: number;
      deliveredOrders: number;
      activeOrders: number;
    }>();

    const ACTIVE_STATUSES = new Set(['UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED', 'CONFIRMED', 'AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT']);

    for (const row of rows) {
      let entry = byBranch.get(row.branchId);
      if (!entry) {
        entry = { branchId: row.branchId, branchName: row.branchName, branchCode: row.branchCode, totalOrders: 0, deliveredOrders: 0, activeOrders: 0 };
        byBranch.set(row.branchId, entry);
      }
      entry.totalOrders += row.orderCount;
      if (row.status === 'DELIVERED' || row.status === 'REMITTED') {
        entry.deliveredOrders += row.orderCount;
      }
      if (ACTIVE_STATUSES.has(row.status)) entry.activeOrders += row.orderCount;
    }

    return Array.from(byBranch.values()).sort((a, b) => b.totalOrders - a.totalOrders);
  }

  /**
   * Move orders to a different branch. Resets status to UNPROCESSED, clears CS
   * assignment. MB credit preserved. Timeline history stays intact.
   * Used by HoCS/Admin for inter-branch routing.
   */
  async moveOrdersToBranch(
    orderIds: string[],
    targetBranchId: string,
    actor: SessionUser,
    opts?: { clearMediaBuyer?: boolean },
  ) {
    const results: Array<{ orderId: string; success: boolean; error?: string }> = [];

    // Resolve target branch name for timeline descriptions
    const [targetBranch] = await this.db
      .select({ name: schema.branches.name })
      .from(schema.branches)
      .where(eq(schema.branches.id, targetBranchId))
      .limit(1);
    const targetBranchName = targetBranch?.name ?? 'unknown branch';

    for (const orderId of orderIds) {
      try {
        const [order] = await this.db
          .select({
            id: schema.orders.id,
            servicingBranchId: schema.orders.servicingBranchId,
            status: schema.orders.status,
          })
          .from(schema.orders)
          .where(and(eq(schema.orders.id, orderId), isNull(schema.orders.deletedAt)))
          .limit(1);

        if (!order) {
          results.push({ orderId, success: false, error: 'Order not found' });
          continue;
        }

        // Inter-branch CS routing moves the *servicing* branch only — marketing
        // attribution (`branch_id` + media buyer credit) is preserved. Migration 0150.
        // CEO directive 2026-05-25: preserve status and records on branch transfer.
        // Only clear CS assignment for pre-confirmation statuses (closer belongs to old branch).
        const preConfirmStatuses = ['UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED'];
        const isPreConfirm = preConfirmStatuses.includes(order.status as string);
        const updateFields: Record<string, unknown> = {
          servicingBranchId: targetBranchId,
          updatedAt: new Date(),
        };
        // Pre-confirmation: reset to UNPROCESSED + clear CS so the new branch pool picks it up.
        // Post-confirmation: keep status + assignment intact — order has progressed past CS.
        if (isPreConfirm) {
          updateFields.status = 'UNPROCESSED';
          updateFields.assignedCsId = null;
          // Clear claim lock so the order doesn't stay locked to the previous branch's agent.
          updateFields.lockedBy = null;
          updateFields.lockedUntil = null;
        }
        if (opts?.clearMediaBuyer) {
          updateFields.mediaBuyerId = null;
        }

        await withActorAndBranch(
          this.db,
          { id: actor.id, currentBranchId: targetBranchId },
          async (tx) => {
            await tx
              .update(schema.orders)
              .set(updateFields)
              .where(eq(schema.orders.id, orderId));
          },
        );

        const eventType = opts?.clearMediaBuyer ? 'FOLLOW_UP_REASSIGNED' : 'BRANCH_MOVED';
        const actorDisplay = actor.name ?? 'unknown';
        const description = opts?.clearMediaBuyer
          ? `Order reassigned for follow-up by ${actorDisplay}. Previous status: ${order.status}.`
          : isPreConfirm
            ? `Transferred to ${targetBranchName} by ${actorDisplay}. Status reset to Unprocessed.`
            : `Transferred to ${targetBranchName} by ${actorDisplay}. Status preserved: ${order.status}.`;

        await this.writeTimelineEvent({
          orderId,
          eventType: eventType as 'STATUS_CHANGED',
          actorId: actor.id,
          actorName: actor.name ?? null,
          description,
          metadata: {
            previousServicingBranchId: order.servicingBranchId,
            targetServicingBranchId: targetBranchId,
            previousStatus: order.status,
            clearMediaBuyer: opts?.clearMediaBuyer ?? false,
          },
          branchId: targetBranchId,
        });

        results.push({ orderId, success: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown error';
        results.push({ orderId, success: false, error: message });
      }
    }

    return {
      results,
      succeeded: results.filter((r) => r.success).length,
      failed: results.filter((r) => !r.success).length,
      total: orderIds.length,
    };
  }

  /**
   * Create follow-up copies of existing orders. The originals are NEVER mutated.
   * Each copy gets a new order number (YNS-XXXXX), isFollowUp = true, and a
   * follow_up_source_order_id linking back to the original. Customer data,
   * items, and amounts are copied. The copy starts as UNPROCESSED.
   *
   * Returns the newly created order IDs (not the originals).
   */
  async reopenForFollowUp(
    orderIds: string[],
    actor: SessionUser,
    opts?: { targetBranchId?: string },
  ) {
    const unique = [...new Set(orderIds)];
    if (unique.length === 0) return { results: [], succeeded: 0, failed: 0, total: 0 };

    // 1. Read full original orders
    const originals = await this.db
      .select()
      .from(schema.orders)
      .where(inArray(schema.orders.id, unique));

    const orderMap = new Map(originals.map((o) => [o.id, o]));

    // 2. Read all order items for originals
    const originalItems = originals.length > 0
      ? await this.db
          .select()
          .from(schema.orderItems)
          .where(inArray(schema.orderItems.orderId, unique))
      : [];
    const itemsByOrder = new Map<string, typeof originalItems>();
    for (const item of originalItems) {
      const list = itemsByOrder.get(item.orderId) ?? [];
      list.push(item);
      itemsByOrder.set(item.orderId, list);
    }

    const targetBranch = opts?.targetBranchId;
    const results: Array<{ orderId: string; newOrderId: string; success: boolean; error?: string }> = [];

    // 3. Create copies one by one (each gets a new auto-incremented order_number)
    for (const sourceId of unique) {
      const orig = orderMap.get(sourceId);
      if (!orig) { results.push({ orderId: sourceId, newOrderId: '', success: false, error: 'Order not found' }); continue; }

      try {
        const [newOrder] = await withActorAndBranch(
          this.db,
          { id: actor.id, currentBranchId: targetBranch ?? actor.currentBranchId },
          async (tx) => {
            return tx
              .insert(schema.orders)
              .values({
                // Copy customer + product data from original
                customerName: orig.customerName,
                customerPhoneHash: orig.customerPhoneHash,
                customerPhone: orig.customerPhone,
                customerAddress: orig.customerAddress,
                deliveryAddress: orig.deliveryAddress,
                deliveryNotes: orig.deliveryNotes,
                deliveryState: orig.deliveryState,
                customerGender: orig.customerGender,
                customerEmail: orig.customerEmail,
                totalAmount: orig.totalAmount,
                items: orig.items,
                paymentMethod: orig.paymentMethod,
                preferredDeliveryDate: orig.preferredDeliveryDate,
                customFields: orig.customFields,
                orderSource: 'follow-up',
                // Follow-up specific
                isFollowUp: true,
                followUpSourceOrderId: sourceId,
                status: 'UNPROCESSED',
                // Branch: use target or original's servicing branch
                servicingBranchId: targetBranch ?? orig.servicingBranchId,
                branchId: orig.branchId,
                // Keep marketing attribution for tracking
                campaignId: orig.campaignId,
                mediaBuyerId: orig.mediaBuyerId,
              })
              .returning({ id: schema.orders.id, orderNumber: schema.orders.orderNumber });
          },
        );

        // 4. Copy order items + 5. Write timeline event — inside withActor
        //    so stockMovements history rows get proper modified_by attribution.
        const sourceItems = itemsByOrder.get(sourceId) ?? [];
        if (newOrder) {
          await withActor(this.db, actor, async (tx) => {
            if (sourceItems.length > 0) {
              await tx.insert(schema.orderItems).values(
                sourceItems.map((item) => ({
                  orderId: newOrder.id,
                  productId: item.productId,
                  quantity: item.quantity,
                  unitPrice: item.unitPrice,
                  offerLabel: item.offerLabel,
                })),
              );
            }

            await tx.insert(schema.orderTimelineEvents).values({
              orderId: newOrder.id,
              eventType: 'ORDER_RECEIVED' as const,
              actorId: actor.id,
              actorName: actor.name ?? null,
              description: `Follow-up order created from original ${formatOrderNumber(orig.orderNumber, await this.resolveOrderPrefix(orig))}. Original status: ${orig.status}.`,
              metadata: {
                sourceOrderId: sourceId,
                sourceOrderNumber: orig.orderNumber,
                sourceStatus: orig.status,
              },
              branchId: targetBranch ?? orig.servicingBranchId,
            });
          });
        }

        results.push({ orderId: sourceId, newOrderId: newOrder?.id ?? '', success: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown error';
        results.push({ orderId: sourceId, newOrderId: '', success: false, error: message });
      }
    }

    return {
      results,
      succeeded: results.filter((r) => r.success).length,
      failed: results.filter((r) => !r.success).length,
      total: unique.length,
    };
  }

  // ── Follow-Up Batches ──────────────────────────────────────

  /**
   * Create a follow-up batch with its items. Called after reopenForFollowUp
   * or bulkRecoverCarts succeeds.
   */
  async createFollowUpBatch(input: {
    name: string;
    source: 'orders' | 'carts';
    branchId?: string;
    createdById: string;
    items: Array<{ orderId: string; originalStatus: string }>;
    groupId?: string;
    assignmentMode?: 'EQUAL' | 'MANUAL';
  }) {
    const mode = input.assignmentMode ?? 'MANUAL';
    const actor = { id: input.createdById };
    const batch = await withActor(this.db, actor, async (tx) => {
      const [created] = await tx
        .insert(schema.followUpBatches)
        .values({
          name: input.name,
          source: input.source,
          branchId: input.branchId ?? null,
          createdById: input.createdById,
          orderCount: input.items.length,
          groupId: input.groupId ?? null,
          assignmentMode: mode,
        })
        .returning({ id: schema.followUpBatches.id });

      if (input.items.length > 0) {
        await tx.insert(schema.followUpBatchItems).values(
          input.items.map((item) => ({
            batchId: created!.id,
            orderId: item.orderId,
            originalStatus: item.originalStatus,
          })),
        );
      }
      return created;
    });

    // Auto-assign if mode is EQUAL and a group is set
    if (mode === 'EQUAL' && input.groupId) {
      await this.autoAssignBatchItems(batch!.id, input.groupId, actor);
    }

    return batch!;
  }

  /** List all follow-up batches with summary stats. */
  async listFollowUpBatches(input: { page: number; limit: number; startDate?: string; endDate?: string; includeReverted?: boolean }, effectiveBranchIds?: string[] | null) {
    const offset = (input.page - 1) * input.limit;
    const conditions: SQL[] = [];
    if (!input.includeReverted) conditions.push(eq(schema.followUpBatches.status, 'ACTIVE'));
    if (input.startDate) conditions.push(gte(schema.followUpBatches.createdAt, new Date(`${input.startDate}T00:00:00+01:00`)));
    if (input.endDate) conditions.push(lte(schema.followUpBatches.createdAt, new Date(`${input.endDate}T23:59:59+01:00`)));

    // Company-group isolation: filter batches by their branchId
    const bCond = branchScopeCondition(schema.followUpBatches.branchId, null, effectiveBranchIds);
    if (bCond) conditions.push(bCond);

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [batches, countRows] = await Promise.all([
      this.db
        .select({
          id: schema.followUpBatches.id,
          name: schema.followUpBatches.name,
          source: schema.followUpBatches.source,
          branchId: schema.followUpBatches.branchId,
          groupId: schema.followUpBatches.groupId,
          createdById: schema.followUpBatches.createdById,
          orderCount: schema.followUpBatches.orderCount,
          batchStatus: schema.followUpBatches.status,
          createdAt: schema.followUpBatches.createdAt,
        })
        .from(schema.followUpBatches)
        .where(whereClause)
        .orderBy(desc(schema.followUpBatches.createdAt))
        .limit(input.limit)
        .offset(offset),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.followUpBatches)
        .where(whereClause),
    ]);

    const total = countRows[0]?.count ?? 0;

    // Enrich with creator names, branch names, and group names
    const creatorIds = [...new Set(batches.map((b) => b.createdById))];
    const branchIds = [...new Set(batches.map((b) => b.branchId).filter(Boolean))] as string[];
    const groupIds = [...new Set(batches.map((b) => b.groupId).filter(Boolean))] as string[];

    const [creators, branchRows, groupRows] = await Promise.all([
      creatorIds.length > 0
        ? this.db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, creatorIds))
        : Promise.resolve([]),
      branchIds.length > 0
        ? this.db.select({ id: schema.branches.id, name: schema.branches.name }).from(schema.branches).where(inArray(schema.branches.id, branchIds))
        : Promise.resolve([]),
      groupIds.length > 0
        ? this.db.select({ id: schema.followUpGroups.id, name: schema.followUpGroups.name }).from(schema.followUpGroups).where(inArray(schema.followUpGroups.id, groupIds))
        : Promise.resolve([]),
    ]);

    const creatorNames = new Map(creators.map((u) => [u.id, u.name]));
    const branchNames = new Map(branchRows.map((b) => [b.id, b.name]));
    const groupNames = new Map(groupRows.map((g) => [g.id, g.name]));

    // Get per-batch order status breakdown in one query
    const batchIds = batches.map((b) => b.id);
    const ordFx = batchIds.length > 0 ? await this.orderFxToNgn() : sql`1`;
    const statusBreakdown = batchIds.length > 0
      ? await this.db
          .select({
            batchId: schema.followUpBatchItems.batchId,
            status: schema.orders.status,
            count: sql<number>`count(*)::int`,
            // ₦: other countries converted at the current FX rate, never 1:1.
            revenue: sql<string>`coalesce(sum(${schema.orders.totalAmount} * ${ordFx}), 0)::text`,
          })
          .from(schema.followUpBatchItems)
          .innerJoin(schema.orders, eq(schema.orders.id, schema.followUpBatchItems.orderId))
          .where(inArray(schema.followUpBatchItems.batchId, batchIds))
          .groupBy(schema.followUpBatchItems.batchId, schema.orders.status)
      : [];

    const breakdownByBatch = new Map<string, Record<string, { count: number; revenue: string }>>();
    for (const row of statusBreakdown) {
      let map = breakdownByBatch.get(row.batchId);
      if (!map) { map = {}; breakdownByBatch.set(row.batchId, map); }
      map[row.status] = { count: row.count, revenue: row.revenue };
    }

    return {
      batches: batches.map((b) => {
        const breakdown = breakdownByBatch.get(b.id) ?? {};
        const confirmed = (breakdown.CONFIRMED?.count ?? 0) + (breakdown.AGENT_ASSIGNED?.count ?? 0) +
          (breakdown.DISPATCHED?.count ?? 0) + (breakdown.IN_TRANSIT?.count ?? 0) +
          (breakdown.DELIVERED?.count ?? 0) + (breakdown.REMITTED?.count ?? 0);
        const delivered = (breakdown.DELIVERED?.count ?? 0) + (breakdown.REMITTED?.count ?? 0);
        const deliveredRevenue =
          Number(breakdown.DELIVERED?.revenue ?? 0) + Number(breakdown.REMITTED?.revenue ?? 0);

        return {
          id: b.id,
          name: b.name,
          source: b.source,
          branchName: b.branchId ? branchNames.get(b.branchId) ?? null : null,
          groupName: b.groupId ? groupNames.get(b.groupId) ?? null : null,
          createdByName: creatorNames.get(b.createdById) ?? null,
          orderCount: b.orderCount,
          batchStatus: b.batchStatus,
          confirmed,
          delivered,
          deliveredRevenue: String(deliveredRevenue),
          confirmationRate: b.orderCount > 0 ? Math.round((confirmed / b.orderCount) * 100) : 0,
          deliveryRate: b.orderCount > 0 ? Math.round((delivered / b.orderCount) * 100) : 0,
          createdAt: b.createdAt,
        };
      }),
      pagination: { page: input.page, limit: input.limit, total, totalPages: Math.ceil(total / input.limit) },
    };
  }

  /** Get detail for a single follow-up batch: order list + analytics. */
  async getFollowUpBatchDetail(batchId: string) {
    const [batch] = await this.db
      .select()
      .from(schema.followUpBatches)
      .where(eq(schema.followUpBatches.id, batchId))
      .limit(1);

    if (!batch) return null;

    // Get all items with current order data
    const items = await this.db
      .select({
        itemId: schema.followUpBatchItems.id,
        orderId: schema.followUpBatchItems.orderId,
        originalStatus: schema.followUpBatchItems.originalStatus,
        assignedCsId: schema.followUpBatchItems.assignedCsId,
        addedAt: schema.followUpBatchItems.createdAt,
        orderStatus: schema.orders.status,
        orderNumber: schema.orders.orderNumber,
        customerName: schema.orders.customerName,
        totalAmount: schema.orders.totalAmount,
        currencyCode: schema.orders.currencyCode,
        orderCreatedAt: schema.orders.createdAt,
        followUpSourceOrderId: schema.orders.followUpSourceOrderId,
      })
      .from(schema.followUpBatchItems)
      .innerJoin(schema.orders, eq(schema.orders.id, schema.followUpBatchItems.orderId))
      .where(eq(schema.followUpBatchItems.batchId, batchId))
      .orderBy(desc(schema.orders.createdAt));

    // Creator + branch + group names
    const [creator] = await this.db
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, batch.createdById))
      .limit(1);

    let branchName: string | null = null;
    if (batch.branchId) {
      const [br] = await this.db
        .select({ name: schema.branches.name })
        .from(schema.branches)
        .where(eq(schema.branches.id, batch.branchId))
        .limit(1);
      branchName = br?.name ?? null;
    }

    let groupName: string | null = null;
    let groupMembers: Array<{ userId: string; userName: string }> = [];
    if (batch.groupId) {
      const [grp] = await this.db
        .select({ name: schema.followUpGroups.name })
        .from(schema.followUpGroups)
        .where(eq(schema.followUpGroups.id, batch.groupId))
        .limit(1);
      groupName = grp?.name ?? null;

      groupMembers = await this.db
        .select({ userId: schema.followUpGroupMembers.userId, userName: schema.users.name })
        .from(schema.followUpGroupMembers)
        .innerJoin(schema.users, eq(schema.users.id, schema.followUpGroupMembers.userId))
        .where(eq(schema.followUpGroupMembers.groupId, batch.groupId));
    }

    // Resolve assigned CS names for batch items
    const assignedCsIds = [...new Set(items.map((i) => i.assignedCsId).filter(Boolean))] as string[];
    const assignedCsNames = assignedCsIds.length > 0
      ? new Map(
          (await this.db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, assignedCsIds)))
            .map((u) => [u.id, u.name]),
        )
      : new Map<string, string>();

    // Compute funnel
    const statusCounts: Record<string, number> = {};
    let totalRevenue = 0;
    let deliveredRevenue = 0;
    for (const item of items) {
      statusCounts[item.orderStatus] = (statusCounts[item.orderStatus] ?? 0) + 1;
      const amt = Number(item.totalAmount) || 0;
      totalRevenue += amt;
      if (item.orderStatus === 'DELIVERED' || item.orderStatus === 'REMITTED') {
        deliveredRevenue += amt;
      }
    }

    const confirmed = (statusCounts.CONFIRMED ?? 0) + (statusCounts.AGENT_ASSIGNED ?? 0) +
      (statusCounts.DISPATCHED ?? 0) + (statusCounts.IN_TRANSIT ?? 0) +
      (statusCounts.DELIVERED ?? 0) + (statusCounts.REMITTED ?? 0);
    const delivered = (statusCounts.DELIVERED ?? 0) + (statusCounts.REMITTED ?? 0);

    return {
      id: batch.id,
      name: batch.name,
      source: batch.source,
      branchName,
      createdByName: creator?.name ?? null,
      orderCount: items.length,
      assignmentMode: batch.assignmentMode,
      batchStatus: batch.status,
      groupId: batch.groupId,
      groupName,
      groupMembers,
      createdAt: batch.createdAt,
      items: items.map((item) => ({
        ...item,
        assignedCsName: item.assignedCsId ? assignedCsNames.get(item.assignedCsId) ?? null : null,
      })),
      analytics: {
        statusCounts,
        confirmed,
        delivered,
        confirmationRate: items.length > 0 ? Math.round((confirmed / items.length) * 100) : 0,
        deliveryRate: items.length > 0 ? Math.round((delivered / items.length) * 100) : 0,
        totalRevenue: String(totalRevenue),
        deliveredRevenue: String(deliveredRevenue),
      },
    };
  }

  /** Next auto-generated batch name: "Follow Up #N". */
  async nextFollowUpBatchName(): Promise<string> {
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.followUpBatches);
    return `Follow Up #${(row?.count ?? 0) + 1}`;
  }

  /**
   * Delete a follow-up batch. Reverts untouched orders (UNPROCESSED/CS_ASSIGNED)
   * to their original state. Orders that have progressed beyond CS_ASSIGNED are
   * left as-is — you can't un-confirm a real order.
   */
  /**
   * Delete a follow-up batch. Since batch items now point to COPY orders
   * (not originals), we soft-delete untouched copies and keep worked ones.
   * Original orders are NEVER touched.
   */
  async deleteFollowUpBatch(batchId: string, actor: { id: string }) {
    const [batch] = await this.db
      .select()
      .from(schema.followUpBatches)
      .where(eq(schema.followUpBatches.id, batchId))
      .limit(1);
    if (!batch) throw new TRPCError({ code: 'NOT_FOUND', message: 'Batch not found' });

    const items = await this.db
      .select({
        orderId: schema.followUpBatchItems.orderId,
        orderStatus: schema.orders.status,
      })
      .from(schema.followUpBatchItems)
      .innerJoin(schema.orders, eq(schema.orders.id, schema.followUpBatchItems.orderId))
      .where(eq(schema.followUpBatchItems.batchId, batchId));

    const UNTOUCHED = new Set(['UNPROCESSED', 'CS_ASSIGNED']);
    const untouched = items.filter((i) => UNTOUCHED.has(i.orderStatus));
    const worked = items.filter((i) => !UNTOUCHED.has(i.orderStatus));

    // Soft-delete untouched copy orders (through the audited actor so the
    // history trigger captures who, and log a detailed deletion comment).
    const now = new Date();
    for (const item of untouched) {
      await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
        await tx
          .update(schema.orders)
          .set({ status: 'DELETED', deletedAt: now, updatedAt: now })
          .where(eq(schema.orders.id, item.orderId));
      });
      await this.logOrderDeletion({
        orderId: item.orderId,
        reason: 'BATCH_REVERT',
        actorId: null,
        actorName: 'System',
        detail: `Batch: ${batch.name ?? batchId}.`,
        metadata: { batchId, batchName: batch.name ?? null },
      });
    }

    // Worked copies stay as-is — work remains with the closer

    // Mark batch as REVERTED
    await withActor(this.db, actor, async (tx) => {
      await tx
        .update(schema.followUpBatches)
        .set({ status: 'REVERTED' })
        .where(eq(schema.followUpBatches.id, batchId));
    });

    return { deleted: untouched.length, kept: worked.length };
  }

  // ── Follow-Up Groups ────────────────────────────────────────

  async createFollowUpGroup(input: { name: string; memberIds: string[]; createdById: string }) {
    const group = await withActor(this.db, { id: input.createdById }, async (tx) => {
      const [created] = await tx
        .insert(schema.followUpGroups)
        .values({ name: input.name, createdById: input.createdById })
        .returning({ id: schema.followUpGroups.id, name: schema.followUpGroups.name });

      if (input.memberIds.length > 0) {
        await tx.insert(schema.followUpGroupMembers).values(
          input.memberIds.map((userId) => ({ groupId: created!.id, userId })),
        );
      }
      return created;
    });

    return { ...group!, memberCount: input.memberIds.length };
  }

  async updateFollowUpGroup(groupId: string, input: { name?: string; memberIds?: string[] }, actor: { id: string }) {
    await withActor(this.db, actor, async (tx) => {
      if (input.name) {
        await tx
          .update(schema.followUpGroups)
          .set({ name: input.name, updatedAt: new Date() })
          .where(eq(schema.followUpGroups.id, groupId));
      }

      if (input.memberIds !== undefined) {
        // Replace all members
        await tx.delete(schema.followUpGroupMembers).where(eq(schema.followUpGroupMembers.groupId, groupId));
        if (input.memberIds.length > 0) {
          await tx.insert(schema.followUpGroupMembers).values(
            input.memberIds.map((userId) => ({ groupId, userId })),
          );
        }
      }
    });

    return { success: true };
  }

  async deleteFollowUpGroup(
    groupId: string,
    transferTo: { branchId?: string; groupId?: string } | undefined,
    actor: { id: string },
  ) {
    // Check if any rules target this group
    const rulesUsingGroup = await this.db
      .select({ id: schema.followUpRules.id })
      .from(schema.followUpRules)
      .where(eq(schema.followUpRules.targetGroupId, groupId));

    await withActor(this.db, actor, async (tx) => {
      if (rulesUsingGroup.length > 0) {
        if (transferTo?.branchId) {
          // Transfer rules to target a branch instead
          await tx
            .update(schema.followUpRules)
            .set({ targetGroupId: null, targetBranchId: transferTo.branchId })
            .where(eq(schema.followUpRules.targetGroupId, groupId));
        } else if (transferTo?.groupId) {
          // Transfer rules to another group
          await tx
            .update(schema.followUpRules)
            .set({ targetGroupId: transferTo.groupId })
            .where(eq(schema.followUpRules.targetGroupId, groupId));
        } else {
          // Clear the group target — rules become "All branches"
          await tx
            .update(schema.followUpRules)
            .set({ targetGroupId: null, targetBranchId: null })
            .where(eq(schema.followUpRules.targetGroupId, groupId));
        }
      }

      // Clear group reference on any batches
      await tx
        .update(schema.followUpBatches)
        .set({ groupId: null })
        .where(eq(schema.followUpBatches.groupId, groupId));

      await tx.delete(schema.followUpGroups).where(eq(schema.followUpGroups.id, groupId));
    });
    return { success: true };
  }

  async listFollowUpGroups(effectiveBranchIds?: string[] | null) {
    const groups = await this.db
      .select({
        id: schema.followUpGroups.id,
        name: schema.followUpGroups.name,
        createdById: schema.followUpGroups.createdById,
        createdAt: schema.followUpGroups.createdAt,
      })
      .from(schema.followUpGroups)
      .orderBy(desc(schema.followUpGroups.createdAt));

    // Get member counts + member details
    const groupIds = groups.map((g) => g.id);
    const members = groupIds.length > 0
      ? await this.db
          .select({
            groupId: schema.followUpGroupMembers.groupId,
            userId: schema.followUpGroupMembers.userId,
            userName: schema.users.name,
          })
          .from(schema.followUpGroupMembers)
          .innerJoin(schema.users, eq(schema.users.id, schema.followUpGroupMembers.userId))
          .where(inArray(schema.followUpGroupMembers.groupId, groupIds))
      : [];

    // When group-scoped, find user IDs that belong to branches in the active group
    // and filter groups to those with at least one matching member.
    let allowedUserIds: Set<string> | null = null;
    if (effectiveBranchIds && effectiveBranchIds.length > 0 && members.length > 0) {
      const memberUserIds = [...new Set(members.map((m) => m.userId))];
      const branchMembers = await this.db
        .select({ userId: schema.userBranches.userId })
        .from(schema.userBranches)
        .where(and(
          inArray(schema.userBranches.userId, memberUserIds),
          inArray(schema.userBranches.branchId, effectiveBranchIds),
        ));
      allowedUserIds = new Set(branchMembers.map((r) => r.userId));
    }

    const membersByGroup = new Map<string, Array<{ userId: string; userName: string }>>();
    for (const m of members) {
      const list = membersByGroup.get(m.groupId) ?? [];
      list.push({ userId: m.userId, userName: m.userName });
      membersByGroup.set(m.groupId, list);
    }

    // Creator names
    const creatorIds = [...new Set(groups.map((g) => g.createdById))];
    const creators = creatorIds.length > 0
      ? await this.db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, creatorIds))
      : [];
    const creatorNames = new Map(creators.map((u) => [u.id, u.name]));

    const result = groups.map((g) => ({
      id: g.id,
      name: g.name,
      createdByName: creatorNames.get(g.createdById) ?? null,
      memberCount: membersByGroup.get(g.id)?.length ?? 0,
      members: membersByGroup.get(g.id) ?? [],
      createdAt: g.createdAt,
    }));

    // When group-scoped, only return groups that have at least one member in the active group's branches.
    if (allowedUserIds) {
      return result.filter((g) =>
        g.members.some((m) => allowedUserIds!.has(m.userId)),
      );
    }
    return result;
  }

  async getFollowUpGroup(groupId: string) {
    const [group] = await this.db
      .select()
      .from(schema.followUpGroups)
      .where(eq(schema.followUpGroups.id, groupId))
      .limit(1);
    if (!group) return null;

    const members = await this.db
      .select({
        userId: schema.followUpGroupMembers.userId,
        userName: schema.users.name,
      })
      .from(schema.followUpGroupMembers)
      .innerJoin(schema.users, eq(schema.users.id, schema.followUpGroupMembers.userId))
      .where(eq(schema.followUpGroupMembers.groupId, groupId));

    return { ...group, members };
  }

  /**
   * Batch assignment moves the order into the closer's queue only while nobody
   * has worked it (UNPROCESSED / CS_ASSIGNED). Batches hold delivered and
   * remitted orders: setting those to CS_ASSIGNED would move them backwards and
   * take them out of remittance and closer credit. Other orders are untouched;
   * the batch item itself still records the assignment.
   */
  private async assignUnworkedBatchOrder(
    tx: Tx,
    orderId: string,
    csCloserId: string,
  ): Promise<void> {
    await tx
      .update(schema.orders)
      .set({ assignedCsId: csCloserId, status: 'CS_ASSIGNED', updatedAt: new Date() })
      .where(
        and(
          eq(schema.orders.id, orderId),
          inArray(schema.orders.status, ['UNPROCESSED', 'CS_ASSIGNED']),
          isNull(schema.orders.deletedAt),
        ),
      );
  }

  /** Auto-assign batch items equally to group members (round-robin). */
  async autoAssignBatchItems(batchId: string, groupId: string, actor: { id: string }) {
    const members = await this.db
      .select({ userId: schema.followUpGroupMembers.userId })
      .from(schema.followUpGroupMembers)
      .where(eq(schema.followUpGroupMembers.groupId, groupId));

    if (members.length === 0) return;

    const items = await this.db
      .select({ id: schema.followUpBatchItems.id, orderId: schema.followUpBatchItems.orderId })
      .from(schema.followUpBatchItems)
      .where(eq(schema.followUpBatchItems.batchId, batchId))
      .orderBy(asc(schema.followUpBatchItems.createdAt));

    if (items.length === 0) return;

    // Round-robin assignment
    for (let i = 0; i < items.length; i++) {
      const member = members[i % members.length]!;
      await withActor(this.db, actor, async (tx) => {
        await tx
          .update(schema.followUpBatchItems)
          .set({ assignedCsId: member.userId })
          .where(eq(schema.followUpBatchItems.id, items[i]!.id));

        // Also put the order in the closer's queue, only if nobody has worked it yet.
        await this.assignUnworkedBatchOrder(tx, items[i]!.orderId, member.userId);
      });
    }
  }

  /** Manually assign a batch item to a CS closer. */
  async assignBatchItem(batchItemId: string, csCloserId: string, actor: { id: string }) {
    const [item] = await this.db
      .select({ id: schema.followUpBatchItems.id, orderId: schema.followUpBatchItems.orderId })
      .from(schema.followUpBatchItems)
      .where(eq(schema.followUpBatchItems.id, batchItemId))
      .limit(1);
    if (!item) throw new TRPCError({ code: 'NOT_FOUND', message: 'Batch item not found' });

    await withActor(this.db, actor, async (tx) => {
      await tx
        .update(schema.followUpBatchItems)
        .set({ assignedCsId: csCloserId })
        .where(eq(schema.followUpBatchItems.id, batchItemId));

      await this.assignUnworkedBatchOrder(tx, item.orderId, csCloserId);
    });

    return { success: true };
  }

  /** Bulk assign batch items to CS closers (round-robin across provided closerIds). */
  async bulkAssignBatchItems(itemIds: string[], csCloserIds: string[], actor: { id: string }) {
    if (csCloserIds.length === 0) throw new TRPCError({ code: 'BAD_REQUEST', message: 'No closers provided' });

    const items = await this.db
      .select({ id: schema.followUpBatchItems.id, orderId: schema.followUpBatchItems.orderId })
      .from(schema.followUpBatchItems)
      .where(inArray(schema.followUpBatchItems.id, itemIds));

    for (let i = 0; i < items.length; i++) {
      const closerId = csCloserIds[i % csCloserIds.length]!;
      await withActor(this.db, actor, async (tx) => {
        await tx
          .update(schema.followUpBatchItems)
          .set({ assignedCsId: closerId })
          .where(eq(schema.followUpBatchItems.id, items[i]!.id));

        await this.assignUnworkedBatchOrder(tx, items[i]!.orderId, closerId);
      });
    }

    return { succeeded: items.length };
  }
}

/** Plain device label from a user agent ("Windows computer", "Android phone (itel S665L)"). */
export function describeDevice(ua: string | null | undefined): string | null {
  if (!ua) return null;
  const android = /Android[^;)]*;\s*(?:[a-z]{2}-[a-z]{2};\s*)?([^;)]+?)(?:\s+Build\/[^;)]*)?[;)]/i.exec(ua);
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (android) {
    const model = android[1]?.trim();
    const tablet = !/Mobile/i.test(ua);
    const base = tablet ? 'Android tablet' : 'Android phone';
    return model && model !== 'K' && !/^wv$/i.test(model) ? `${base} (${model})` : base;
  }
  if (/Windows/i.test(ua)) return 'Windows computer';
  if (/Macintosh|Mac OS X/i.test(ua)) return 'Mac computer';
  if (/Linux/i.test(ua)) return 'Linux computer';
  return 'Unknown device';
}
