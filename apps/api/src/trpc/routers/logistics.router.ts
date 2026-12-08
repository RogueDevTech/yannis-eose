import {
  createProviderSchema,
  updateProviderSchema,
  listProvidersSchema,
  createLocationSchema,
  updateLocationSchema,
  listLocationsSchema,
  createRemittanceSchema,
  listRemittancesSchema,
  markRemittanceReceivedSchema,
  createDeliveryRemittanceSchema,
  updateDeliveryRemittanceSchema,
  listDeliveryRemittancesSchema,
  listDeliveryRemittanceEligibleOrdersSchema,
  markDeliveryRemittanceReceivedSchema,
  getDeliveryRemittanceSchema,
  disputeDeliveryRemittanceSchema,
  getCashLedgerStatementSchema,
  submitDeliveryConfirmationSchema,
  listDeliveryConfirmationRequestsSchema,
  approveDeliveryConfirmationSchema,
  rejectDeliveryConfirmationSchema,
  canonicalPermissionCode,
  dateOrDateTimeOptional,
} from '@yannis/shared';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { router, authedProcedure, permissionProcedure, middleware } from '../trpc';
import { LogisticsService } from '../../logistics/logistics.service';
import { invalidateAllOrderDetailCache } from './orders.router';
import { isAdminLevel } from '../../common/authz';
import { CacheService } from '../../common/cache/cache.service';

let logisticsServiceInstance: LogisticsService | null = null;
let logisticsCacheService: CacheService | null = null;

export function setLogisticsService(service: LogisticsService) {
  logisticsServiceInstance = service;
}

export function setLogisticsCacheService(service: CacheService) {
  logisticsCacheService = service;
}

const LOGISTICS_OPTIONS_TTL_SECONDS = 60 * 15;

/**
 * Bust the logistics options cache (provider + location option lists). Exported
 * so sibling routers that mutate warehouses/providers/locations — e.g. the
 * inventory router's `warehouses.create`/`update` — can invalidate the shipment
 * destination picker, which reads `logistics.locationOptions` (cached 15m).
 */
export async function invalidateLogisticsOptionsCache(): Promise<void> {
  if (!logisticsCacheService) return;
  await logisticsCacheService.delPattern('cache:logistics:options:*').catch(() => {
    /* fail-open */
  });
}

/** Exported for cross-router lookups (e.g. `*PageBundle` procedures). */
export function getLogisticsService(): LogisticsService {
  if (!logisticsServiceInstance) {
    throw new Error('LogisticsService not initialized. Call setLogisticsService() first.');
  }
  return logisticsServiceInstance;
}

/**
 * Matches Remix `requirePermissionOrRoles` on `/admin/logistics/team`: admin-class
 * and Head of Logistics may load the page by role; others need the stamped
 * `logistics.teamOverview` code. `permissionProcedure` alone 403s HoL/Admin when
 * the snapshot predates that permission — the loader then shows an empty table.
 */
const logisticsTeamOverviewGate = middleware(async ({ ctx, next }) => {
  const user = ctx.user!;
  if (isAdminLevel(user)) return next();
  if (user.role === 'HEAD_OF_LOGISTICS') return next();
  if (user.role === 'STOCK_MANAGER') return next();
  const required = canonicalPermissionCode('logistics.teamOverview');
  const perms = new Set((user.permissions ?? []).map((c) => canonicalPermissionCode(c)));
  if (perms.has(required)) return next();
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'Missing required permission: logistics.teamOverview',
  });
});

export const logisticsRouter = router({
  // Providers
  listProviders: authedProcedure
    .input(listProvidersSchema)
    .query(async ({ input, ctx }) => {
      return getLogisticsService().listProviders(input, ctx.activeGroupId, ctx.effectiveCurrencyCodes);
    }),

  /**
   * Minimal provider options for dropdowns / label resolution.
   */
  providerOptions: authedProcedure
    .input(
      z
        .object({
          status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
          kind: z.enum(['THIRD_PARTY', 'WAREHOUSE']).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const effective = {
        status: input?.status ?? 'ACTIVE',
        kind: input?.kind,
      } as const;

      const withGroup = { ...effective, groupId: ctx.activeGroupId };
      if (!logisticsCacheService) {
        return getLogisticsService().listProviderOptions(withGroup);
      }

      const key =
        'cache:logistics:options:providers:' +
        CacheService.hashInput({
          branchId: ctx.currentBranchId ?? null,
          groupId: ctx.activeGroupId ?? null,
          role: ctx.user.role,
          status: effective.status,
          kind: effective.kind ?? null,
        });
      return logisticsCacheService.getOrSet(key, LOGISTICS_OPTIONS_TTL_SECONDS, () =>
        getLogisticsService().listProviderOptions(withGroup),
      );
    }),

  getProvider: permissionProcedure('logistics.read')
    .input(z.object({ providerId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      return getLogisticsService().getProviderById(input.providerId, ctx.activeGroupId);
    }),

  createProvider: permissionProcedure('logistics.write')
    .input(createProviderSchema)
    .mutation(async ({ input, ctx }) => {
      const res = await getLogisticsService().createProvider(
        input,
        ctx.user.id,
        ctx.activeGroupId,
        ctx.currentCurrencyCode,
      );
      await invalidateLogisticsOptionsCache();
      return res;
    }),

  updateProvider: permissionProcedure('logistics.write')
    .input(updateProviderSchema)
    .mutation(async ({ input, ctx }) => {
      const res = await getLogisticsService().updateProvider(input, ctx.user.id, ctx.currentCurrencyCode);
      await invalidateLogisticsOptionsCache();
      return res;
    }),

  // Locations
  listLocations: authedProcedure
    .input(listLocationsSchema)
    .query(async ({ input, ctx }) => {
      return getLogisticsService().listLocations(input, ctx.activeGroupId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
    }),

  /**
   * Minimal location options for dropdowns / label resolution.
   */
  locationOptions: authedProcedure
    .input(
      z
        .object({
          status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
          providerKind: z.enum(['THIRD_PARTY', 'WAREHOUSE']).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const effective = {
        status: input?.status ?? 'ACTIVE',
        providerKind: input?.providerKind,
      } as const;

      const withGroup = {
        ...effective,
        groupId: ctx.activeGroupId,
        effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
      };
      if (!logisticsCacheService) {
        return getLogisticsService().listLocationOptions(withGroup);
      }

      const key =
        'cache:logistics:options:locations:' +
        CacheService.hashInput({
          branchId: ctx.currentBranchId ?? null,
          groupId: ctx.activeGroupId ?? null,
          role: ctx.user.role,
          // Country scope MUST be in the cache key — else a scoped user gets
          // another country's cached location options.
          currencyCodes: ctx.effectiveCurrencyCodes ?? null,
          status: effective.status,
          providerKind: effective.providerKind ?? null,
        });
      return logisticsCacheService.getOrSet(key, LOGISTICS_OPTIONS_TTL_SECONDS, () =>
        getLogisticsService().listLocationOptions(withGroup),
      );
    }),

  createLocation: permissionProcedure('logistics.write')
    .input(createLocationSchema)
    .mutation(async ({ input, ctx }) => {
      const res = await getLogisticsService().createLocation(input, ctx.user.id);
      await invalidateLogisticsOptionsCache();
      return res;
    }),

  updateLocation: permissionProcedure('logistics.write')
    .input(updateLocationSchema)
    .mutation(async ({ input, ctx }) => {
      const res = await getLogisticsService().updateLocation(input, ctx.user.id);
      await invalidateLogisticsOptionsCache();
      return res;
    }),

  deleteProvider: permissionProcedure('logistics.write')
    .input(z.object({ providerId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      const res = await getLogisticsService().deleteProvider(input.providerId, ctx.user.id);
      await invalidateLogisticsOptionsCache();
      return res;
    }),

  /**
   * Retire a location: hard-delete when nothing references it, ARCHIVE when it
   * has history. See LogisticsService.deleteLocation for why archiving is the
   * only correct path for a used location.
   *
   * Archiving is the privileged action and restoring is not, mirroring the
   * products convention (products.service.ts gates ARCHIVED to SuperAdmin /
   * approval request, but ungates setting a status back).
   */
  deleteLocation: permissionProcedure('logistics.write')
    .input(z.object({ locationId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      if (!isAdminLevel(ctx.user) && ctx.user.role !== 'HEAD_OF_LOGISTICS') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only an admin or the Head of Logistics may retire a location.',
        });
      }
      const res = await getLogisticsService().deleteLocation(input.locationId, ctx.user.id);
      await invalidateLogisticsOptionsCache();
      return res;
    }),

  /** Bring an archived location back into use. Not admin-gated — see above. */
  restoreLocation: permissionProcedure('logistics.write')
    .input(z.object({ locationId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      const res = await getLogisticsService().restoreLocation(input.locationId, ctx.user.id);
      await invalidateLogisticsOptionsCache();
      return res;
    }),

  /**
   * Staff still assigned to a location, so the UI can warn before archiving.
   * Read-only: archiving never edits `users.logistics_location_id` (no FK, and
   * the TPL inventory scope fails closed), so reassignment stays deliberate.
   */
  locationAssignedStaff: permissionProcedure('logistics.read')
    .input(z.object({ locationId: z.string().uuid() }))
    .query(async ({ input }) => {
      return getLogisticsService().getLocationAssignedStaff(input.locationId);
    }),

  // Escalation & Monitoring
  shrinkageAlerts: permissionProcedure('logistics.read')
    .query(async ({ ctx }) => {
      return getLogisticsService().getShrinkageAlerts(ctx.effectiveBranchIds);
    }),

  stuckOrders: permissionProcedure('logistics.read')
    .input(z.object({ thresholdHours: z.number().min(1).default(24) }))
    .query(async ({ input, ctx }) => {
      return getLogisticsService().getStuckOrders(input.thresholdHours, ctx.effectiveBranchIds);
    }),

  transferDelays: permissionProcedure('logistics.read')
    .input(z.object({ thresholdHours: z.number().min(1).default(48) }))
    .query(async ({ input, ctx }) => {
      return getLogisticsService().getTransferDelays(input.thresholdHours, ctx.effectiveBranchIds);
    }),

  healthDashboard: permissionProcedure('logistics.read')
    .query(async ({ ctx }) => {
      return getLogisticsService().getLogisticsHealthDashboard(ctx.effectiveBranchIds);
    }),

  // Transfer remittances (3PL → warehouse)
  createRemittance: permissionProcedure('logistics.remit')
    .input(createRemittanceSchema)
    .mutation(async ({ input, ctx }) => {
      return getLogisticsService().createRemittance(input, ctx.user);
    }),

  listRemittances: permissionProcedure('logistics.read')
    .input(listRemittancesSchema)
    .query(async ({ input, ctx }) => {
      return getLogisticsService().listRemittances(input, ctx.user, ctx.effectiveBranchIds);
    }),

  markRemittanceReceived: permissionProcedure('logistics.write')
    .input(markRemittanceReceivedSchema)
    .mutation(async ({ input, ctx }) => {
      return getLogisticsService().markRemittanceReceived(input, ctx.user);
    }),

  // Delivery remittances. Phase 18 (CEO directive 2026-04-29): the accountant
  // (Finance / Finance hat / admin) is the primary creator while 3PL partners
  // are not on-platform. The legacy TPL_MANAGER path still works — service
  // layer is the gate. tRPC stays as `authedProcedure` so the service can run
  // its multi-role check; the explicit `logistics.remit` permission is no
  // longer the right gate now that Finance is the main caller.
  createDeliveryRemittance: authedProcedure
    .input(createDeliveryRemittanceSchema)
    .mutation(async ({ input, ctx }) => {
      const result = await getLogisticsService().createDeliveryRemittance(input, ctx.user, ctx.effectiveBranchIds);
      // Order status moves (DELIVERED <-> REMITTED): drop the 60s order-detail cache.
      await invalidateAllOrderDetailCache();
      return result;
    }),

  updateDeliveryRemittance: authedProcedure
    .input(updateDeliveryRemittanceSchema)
    .mutation(async ({ input, ctx }) => {
      const result = await getLogisticsService().updateDeliveryRemittance(input, ctx.user, ctx.effectiveBranchIds);
      // Order status moves (DELIVERED <-> REMITTED): drop the 60s order-detail cache.
      await invalidateAllOrderDetailCache();
      return result;
    }),

  listDeliveryRemittances: authedProcedure
    .input(listDeliveryRemittancesSchema)
    .query(async ({ input, ctx }) => {
      return getLogisticsService().listDeliveryRemittances(input, ctx.user, ctx.activeGroupId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
    }),

  /** Flat list of individual orders across remittance batches (unbatched view). */
  listDeliveryRemittanceOrders: authedProcedure
    .input(listDeliveryRemittancesSchema)
    .query(async ({ input, ctx }) => {
      return getLogisticsService().listDeliveryRemittanceOrders(input, ctx.user, ctx.activeGroupId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
    }),

  /** Duplicate order comparison: original + all duplicates with invoices and remittance info. */
  getDuplicateGroup: permissionProcedure('logistics.read')
    .input(z.object({ orderId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      return getLogisticsService().getDuplicateGroup(input.orderId, ctx.activeGroupId, ctx.effectiveBranchIds);
    }),

  /**
   * Unified logistics orders page bundle. Queries orders + cart_orders +
   * follow_up_orders via SQL UNION so the stat strip and table are consistent.
   */
  logisticsOrdersPageBundle: permissionProcedure('logistics.read')
    .input(
      z.object({
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(1000).default(100),
        status: z.enum([
          'UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED', 'CONFIRMED', 'CANCELLED',
          'AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT', 'DELIVERED',
          'PARTIALLY_DELIVERED', 'RETURNED', 'RESTOCKED', 'WRITTEN_OFF',
          'REMITTED', 'DELETED',
        ]).optional(),
        statuses: z.array(z.enum([
          'UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED', 'CONFIRMED', 'CANCELLED',
          'AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT', 'DELIVERED',
          'PARTIALLY_DELIVERED', 'RETURNED', 'RESTOCKED', 'WRITTEN_OFF',
          'REMITTED', 'DELETED',
        ])).min(1).optional(),
        search: z.string().trim().max(200).optional(),
        logisticsLocationId: z.string().uuid().optional(),
        servicingBranchId: z.string().uuid().optional(),
        startDate: z.string().optional(),
        endDate: z.string().optional(),
        scheduleKind: z.enum(['delivery_overdue']).optional(),
        sortBy: z.string().optional(),
        sortOrder: z.enum(['asc', 'desc']).optional(),
        /** Multi-currency filter — mirror the list so the strip matches the table. */
        currencyCode: z.string().trim().toUpperCase().max(5).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const [ordersResult, statusCounts, locations, branches] = await Promise.all([
        getLogisticsService().listUnifiedLogisticsOrders(input, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes),
        getLogisticsService().getUnifiedLogisticsStatusCounts(
          {
            statuses: input.statuses,
            logisticsLocationId: input.logisticsLocationId,
            servicingBranchId: input.servicingBranchId,
            startDate: input.startDate,
            endDate: input.endDate,
            currencyCode: input.currencyCode,
          },
          ctx.effectiveBranchIds,
          ctx.effectiveCurrencyCodes,
        ),
        getLogisticsService().listLocationOptions({ status: 'ACTIVE', groupId: ctx.activeGroupId, effectiveCurrencyCodes: ctx.effectiveCurrencyCodes }),
        (async () => {
          const { listBranchesForUser } = await import('./branches.router');
          return listBranchesForUser(ctx.user);
        })(),
      ]);
      return { ...ordersResult, statusCounts, locations, branches };
    }),

  /**
   * Single-request bundle for the Cash Remittances page. Replaces 4 parallel
   * HTTP round-trips (listDeliveryRemittances + locationOptions + users.list +
   * eligible orders) with one server-side fan-out. Eligible orders are excluded
   * from the bundle — they load on demand when the Create modal opens.
   */
  deliveryRemittancesPageBundle: authedProcedure
    .input(
      z.object({
        page: z.number().int().min(1).default(1),
        // Up to 500 for normal paginated views; higher ceiling lets the
        // "Generate report" export pull the full filtered set in one request.
        limit: z.number().int().min(1).max(10000).default(500),
        status: z.enum(['SENT', 'RECEIVED', 'DISPUTED']).optional(),
        logisticsLocationId: z.string().uuid().optional(),
        sentBy: z.string().uuid().optional(),
        startDate: dateOrDateTimeOptional,
        endDate: dateOrDateTimeOptional,
        search: z.string().trim().max(200).optional(),
        dateScope: z.enum(['createdAt', 'deliveredAt']).optional().default('createdAt'),
        /** When true, skip paginated records and only return summary + locations + users. */
        summaryOnly: z.boolean().optional().default(false),
        /** Scope every total + list to a single currency (never mix currencies). */
        currencyCode: z.string().trim().toUpperCase().max(5).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const { getUsersService } = await import('./users.router');
      const [remittances, locations, usersResult] = await Promise.all([
        getLogisticsService().listDeliveryRemittances(input, ctx.user, ctx.activeGroupId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes),
        getLogisticsService().listLocationOptions({ status: 'ACTIVE', groupId: ctx.activeGroupId, effectiveCurrencyCodes: ctx.effectiveCurrencyCodes }),
        getUsersService().list(
          { page: 1, limit: 100, sortBy: 'createdAt', sortOrder: 'desc', includeBranchMemberships: false },
          ctx.user,
          ctx.currentBranchId,
          ctx.effectiveBranchIds,
        ),
      ]);
      return { remittances, locations, users: usersResult.users ?? [] };
    }),

  listDeliveryRemittanceEligibleOrders: authedProcedure
    .input(listDeliveryRemittanceEligibleOrdersSchema.optional())
    .query(async ({ input, ctx }) => {
      return getLogisticsService().listDeliveryRemittanceEligibleOrders(
        input ?? { page: 1, limit: 100 },
        ctx.user,
        ctx.effectiveBranchIds,
        ctx.effectiveCurrencyCodes,
      );
    }),

  /** Location or partner cash statement for Finance partner reconciliation. */
  getCashLedgerStatement: authedProcedure
    .input(getCashLedgerStatementSchema)
    .query(async ({ input, ctx }) => {
      return getLogisticsService().getCashLedgerStatement(
        input,
        ctx.user,
        ctx.activeGroupId,
        ctx.effectiveBranchIds,
        ctx.effectiveCurrencyCodes,
      );
    }),

  // Same codes as the web action and the service: a custom role or per-user grant
  // of `finance.cashRemittance.markReceived` (an accountant on another role) must
  // not be stopped here by `finance.approve` alone.
  markDeliveryRemittanceReceived: permissionProcedure('finance.approve', 'finance.cashRemittance.markReceived')
    .input(markDeliveryRemittanceReceivedSchema)
    .mutation(async ({ input, ctx }) => {
      const result = await getLogisticsService().markDeliveryRemittanceReceived(input, ctx.user, ctx.effectiveBranchIds);
      // Order status moves (DELIVERED <-> REMITTED): drop the 60s order-detail cache.
      await invalidateAllOrderDetailCache();
      return result;
    }),

  /** Delivered, paid online (Paystack) orders waiting for finance to confirm. */
  listPaidOnlineToConfirm: authedProcedure
    .input(
      z.object({
        search: z.string().max(200).optional(),
        // Same window + date column as the stat strip, so the tab matches its tile.
        startDate: dateOrDateTimeOptional,
        endDate: dateOrDateTimeOptional,
        dateScope: z.enum(['createdAt', 'deliveredAt']).optional(),
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(500).default(200),
      }),
    )
    .query(async ({ input, ctx }) => {
      return getLogisticsService().listPaidOnlineToConfirm(input, ctx.user, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
    }),

  /** Finance confirms Paystack received the money: DELIVERED -> REMITTED. */
  confirmOnlinePayments: authedProcedure
    .input(z.object({ orderIds: z.array(z.string().uuid()).min(1).max(500) }))
    .mutation(async ({ input, ctx }) => {
      const result = await getLogisticsService().confirmOnlinePayments(input, ctx.user, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
      await invalidateAllOrderDetailCache();
      return result;
    }),

  getDeliveryRemittance: authedProcedure
    .input(getDeliveryRemittanceSchema)
    .query(async ({ input, ctx }) => {
      return getLogisticsService().getDeliveryRemittance(input.deliveryRemittanceId, ctx.user);
    }),

  disputeDeliveryRemittance: permissionProcedure('finance.approve')
    .input(disputeDeliveryRemittanceSchema)
    .mutation(async ({ input, ctx }) => {
      const result = await getLogisticsService().disputeDeliveryRemittance(input, ctx.user, ctx.effectiveBranchIds);
      // Order status moves (DELIVERED <-> REMITTED): drop the 60s order-detail cache.
      await invalidateAllOrderDetailCache();
      return result;
    }),

  // Delivery confirmation requests (rider/3PL submit → HOL approve/reject)
  submitDeliveryConfirmation: authedProcedure
    .input(submitDeliveryConfirmationSchema)
    .mutation(async ({ input, ctx }) => {
      return getLogisticsService().submitDeliveryConfirmation(input, ctx.user);
    }),

  listDeliveryConfirmationRequests: permissionProcedure('logistics.read')
    .input(listDeliveryConfirmationRequestsSchema)
    .query(async ({ input, ctx }) => {
      return getLogisticsService().listDeliveryConfirmationRequests(input, ctx.user, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
    }),

  approveDeliveryConfirmation: permissionProcedure('logistics.write')
    .input(approveDeliveryConfirmationSchema)
    .mutation(async ({ input, ctx }) => {
      return getLogisticsService().approveDeliveryConfirmation(input, ctx.user);
    }),

  rejectDeliveryConfirmation: permissionProcedure('logistics.write')
    .input(rejectDeliveryConfirmationSchema)
    .mutation(async ({ input, ctx }) => {
      return getLogisticsService().rejectDeliveryConfirmation(input, ctx.user);
    }),

  // Logistics Team Analysis (provider performance rollup) — gates the
  // /admin/logistics/team page. Branch scoping flows through ctx.currentBranchId.
  teamOverview: authedProcedure
    .use(logisticsTeamOverviewGate)
    .input(
      z.object({
        startDate: dateOrDateTimeOptional,
        endDate: dateOrDateTimeOptional,
        productId: z.string().uuid().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      return getLogisticsService().getLogisticsProviderPerformance(
        input.startDate,
        input.endDate,
        ctx.currentBranchId,
        ctx.effectiveBranchIds,
        input.productId,
        false,
        ctx.activeGroupId,
        ctx.effectiveCurrencyCodes,
      );
    }),

  /** Per-location performance rollup — same gate as teamOverview. */
  locationOverview: authedProcedure
    .use(logisticsTeamOverviewGate)
    .input(
      z.object({
        startDate: z.string().date().optional(),
        endDate: z.string().date().optional(),
        productId: z.string().uuid().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      return getLogisticsService().getLogisticsLocationPerformance(
        input.startDate,
        input.endDate,
        ctx.currentBranchId,
        ctx.effectiveBranchIds,
        input.productId,
        ctx.activeGroupId,
        ctx.effectiveCurrencyCodes,
      );
    }),
});
