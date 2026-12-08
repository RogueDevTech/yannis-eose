import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { router, authedProcedure, permissionProcedure } from '../trpc';
import {
  stockIntakeSchema,
  stockTransferSchema,
  stockTransferBatchSchema,
  verifyTransferSchema,
  approveTransferSchema,
  rejectTransferSchema,
  stockAdjustmentSchema,
  listInventorySchema,
  listMovementsSchema,
  stockOutSummarySchema,
  stockOutTransactionsSchema,
  createReconciliationSchema,
  resolveReconciliationSchema,
  createShipmentSchema,
  updateShipmentLinesSchema,
  shipmentTransitionSchema,
  verifyShipmentSchema,
  cancelShipmentSchema,
  listShipmentsSchema,
  getShipmentSchema,
  createWarehouseSchema,
  updateWarehouseSchema,
  listWarehousesSchema,
  INVENTORY_ADMIN_LEVELS_LIMIT_MAX,
  INVENTORY_TPL_LEVELS_LIMIT_MAX,
  LIST_PAGE_LIMIT_MAX,
} from '@yannis/shared';
import type { InventoryService } from '../../inventory/inventory.service';
import type { ShipmentsService } from '../../inventory/shipments.service';
import type { LogisticsService } from '../../logistics/logistics.service';
import { getProductsService } from './products.router';
import { getLogisticsService, invalidateLogisticsOptionsCache } from './logistics.router';
import { getSettingsService } from './settings.router';
import { resolveWriteCurrencyCode } from '../context';

let inventoryServiceInstance: InventoryService | null = null;
let shipmentsServiceInstance: ShipmentsService | null = null;
let logisticsServiceInstance: LogisticsService | null = null;

export function setInventoryService(service: InventoryService) {
  inventoryServiceInstance = service;
}

export function setShipmentsService(service: ShipmentsService) {
  shipmentsServiceInstance = service;
}

export function setLogisticsServiceForInventory(service: LogisticsService) {
  logisticsServiceInstance = service;
}

/** Exported for cross-router lookups (e.g. `*PageBundle` procedures). */
export function getInventoryService(): InventoryService {
  if (!inventoryServiceInstance) {
    throw new Error('InventoryService not initialized. Call setInventoryService() first.');
  }
  return inventoryServiceInstance;
}

function getShipmentsService(): ShipmentsService {
  if (!shipmentsServiceInstance) {
    throw new Error('ShipmentsService not initialized. Call setShipmentsService() first.');
  }
  return shipmentsServiceInstance;
}

function getLogisticsServiceForInventory(): LogisticsService {
  if (!logisticsServiceInstance) {
    throw new Error('LogisticsService not initialized for inventory router.');
  }
  return logisticsServiceInstance;
}

/**
 * TPL isolation, enforced server-side. A 3PL manager is scoped to their own
 * warehouse: every inventory read either forces this locationId into the query
 * or rejects a mismatching explicit filter. Returns null for all other roles.
 * (Pre-fix, the ONLY scoping was a frontend loader default — any TPL session
 * could read every warehouse of every company by calling the API directly.)
 */
function tplLocationScope(user: { role: string; logisticsLocationId: string | null }): string | null {
  if (user.role !== 'TPL_MANAGER') return null;
  if (!user.logisticsLocationId) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Your account has no assigned warehouse location.',
    });
  }
  return user.logisticsLocationId;
}

/** Admin-side inventory surfaces a 3PL manager has no business reading. */
function denyTpl(user: { role: string }): void {
  if (user.role === 'TPL_MANAGER') {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Not available for 3PL accounts.' });
  }
}

export const inventoryRouter = router({
  /**
   * List inventory levels — filtered by product/location.
   */
  levels: permissionProcedure('inventory.read')
    .input(listInventorySchema)
    .query(async ({ input, ctx }) => {
      const tplLoc = tplLocationScope(ctx.user);
      const scopedInput = tplLoc ? { ...input, locationId: tplLoc } : input;
      return getInventoryService().listLevels(scopedInput, ctx.activeGroupId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes);
    }),

  /** Aggregated stock per (product, location) — no batch rows, no pagination. */
  levelsSummary: permissionProcedure('inventory.read').query(async ({ ctx }) => {
    return getInventoryService().listLevelsSummary(ctx.activeGroupId, tplLocationScope(ctx.user));
  }),

  /**
   * Get available stock for a product (with virtual buffer).
   */
  availableStock: authedProcedure
    .input(z.object({ productId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      return getInventoryService().getAvailableStock(input.productId, ctx.activeGroupId);
    }),

  /**
   * Detail view for a single inventory row — FIFO batches intaken at this location
   * plus the full movement history affecting stock at this (product, location).
   */
  levelDetail: permissionProcedure('inventory.read')
    .input(z.object({
      productId: z.string().uuid(),
      locationId: z.string().uuid(),
      page: z.number().int().min(1).default(1),
      limit: z.number().int().min(1).max(LIST_PAGE_LIMIT_MAX).default(20),
      startDate: z.string().optional(),
      endDate: z.string().optional(),
    }))
    .query(async ({ input, ctx }) => {
      const tplLoc = tplLocationScope(ctx.user);
      if (tplLoc && input.locationId !== tplLoc) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'You can only view your own location.' });
      }
      return getInventoryService().levelDetail(input.productId, input.locationId, {
        page: input.page,
        limit: input.limit,
        startDate: input.startDate,
        endDate: input.endDate,
      }, ctx.activeGroupId);
    }),

  /**
   * Stock movements across all locations belonging to a logistics provider.
   * Powers the provider detail "Stock Activity" tab.
   */
  providerShipments: permissionProcedure('inventory.read')
    .input(z.object({ providerId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      denyTpl(ctx.user);
      return getInventoryService().getProviderShipments(input.providerId, ctx.activeGroupId, ctx.effectiveCurrencyCodes);
    }),

  providerLocationBreakdown: permissionProcedure('inventory.read')
    .input(z.object({
      providerId: z.string().uuid(),
      shipmentId: z.string().uuid().optional(),
    }))
    .query(async ({ input, ctx }) => {
      denyTpl(ctx.user);
      return getInventoryService().getProviderLocationBreakdown(input, ctx.activeGroupId);
    }),

  providerProductBreakdown: permissionProcedure('inventory.read')
    .input(z.object({
      providerId: z.string().uuid(),
      shipmentId: z.string().uuid().optional(),
    }))
    .query(async ({ input, ctx }) => {
      denyTpl(ctx.user);
      return getInventoryService().getProviderProductBreakdown(input, ctx.activeGroupId);
    }),

  providerMovements: permissionProcedure('inventory.read')
    .input(z.object({
      providerId: z.string().uuid(),
      productId: z.string().uuid().optional(),
      locationId: z.string().uuid().optional(),
      page: z.number().int().min(1).default(1),
      // Ceiling matches the `<Pagination>` per-page picker's largest option (1000).
      // At max(200) a user picking 1000 sent an out-of-range limit, Zod rejected the
      // whole call, and the loader's `!res.ok` fallback rendered an empty Activities
      // tab instead of an error — see getLevelById below, which already allows 1000.
      limit: z.number().int().min(1).max(1000).default(40),
      startDate: z.string().optional(),
      endDate: z.string().optional(),
    }))
    .query(async ({ input, ctx }) => {
      denyTpl(ctx.user);
      return getInventoryService().getProviderMovements(input, ctx.activeGroupId);
    }),

  /**
   * Product-level stock out (sold + written off, net of delivery reversals)
   * for a period. Powers /admin/inventory/stock-out.
   */
  stockOutSummary: permissionProcedure('inventory.read')
    .input(stockOutSummarySchema)
    .query(async ({ input, ctx }) => {
      return getInventoryService().stockOutSummary(input, {
        groupId: ctx.activeGroupId,
        effectiveBranchIds: ctx.effectiveBranchIds,
        effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
        tplLocationId: tplLocationScope(ctx.user),
      });
    }),

  /** The stock-out rows behind stockOutSummary; same filters, paginated. */
  stockOutTransactions: permissionProcedure('inventory.read')
    .input(stockOutTransactionsSchema)
    .query(async ({ input, ctx }) => {
      return getInventoryService().stockOutTransactions(input, {
        groupId: ctx.activeGroupId,
        effectiveBranchIds: ctx.effectiveBranchIds,
        effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
        tplLocationId: tplLocationScope(ctx.user),
      });
    }),

  /**
   * Single-inventory-row detail page loader — returns level + product/location names
   * + batches + movements in one round-trip.
   */
  getLevelById: permissionProcedure('inventory.read')
    .input(z.object({
      id: z.string().uuid(),
      page: z.number().int().min(1).default(1),
      limit: z.number().int().min(1).max(1000).default(50),
      startDate: z.string().optional(),
      endDate: z.string().optional(),
    }))
    .query(async ({ input, ctx }) => {
      denyTpl(ctx.user);
      return getInventoryService().getLevelById(input.id, {
        page: input.page,
        limit: input.limit,
        startDate: input.startDate,
        endDate: input.endDate,
      }, ctx.activeGroupId);
    }),

  /**
   * Orders holding the reserved stock of one product at one location, with
   * days waiting and the "Overdue at logistics" flag (30+ days).
   */
  reservationHolders: permissionProcedure('inventory.read')
    .input(z.object({ productId: z.string().uuid(), locationId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      denyTpl(ctx.user);
      return getInventoryService().listReservationHolders(
        input.productId,
        input.locationId,
        ctx.effectiveBranchIds,
        ctx.activeGroupId,
      );
    }),

  /**
   * Release the reserved stock of orders still with logistics (they keep their
   * status). Reservations are also released automatically after the company's
   * STOCK_RESERVATION_RELEASE_CONFIG days; this is the early, manual release.
   */
  releaseReservations: permissionProcedure('inventory.reservations.release')
    .input(
      z.object({
        orderIds: z.array(z.string().uuid()).min(1).max(500),
        reason: z.string().trim().min(10, 'Add a reason of at least 10 characters').max(500),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      denyTpl(ctx.user);
      return getInventoryService().releaseHeldReservations(
        input.orderIds,
        ctx.user,
        input.reason,
        ctx.effectiveBranchIds,
      );
    }),

  /**
   * Stock intake — receive new stock batch.
   * Stock Manager or SuperAdmin only.
   */
  intake: permissionProcedure('inventory.intake')
    .input(stockIntakeSchema)
    .mutation(async ({ input, ctx }) => {
      return getInventoryService().intake(input, ctx.user);
    }),

  /**
   * Initiate stock transfer between locations.
   */
  transfer: permissionProcedure('inventory.transfer')
    .input(stockTransferSchema)
    .mutation(async ({ input, ctx }) => {
      return getInventoryService().initiateTransfer(input, ctx.user);
    }),

  /**
   * Multi-product stock transfer — one source → one destination, N product
   * lines, created atomically in a single transaction.
   */
  transferBatch: permissionProcedure('inventory.transfer')
    .input(stockTransferBatchSchema)
    .mutation(async ({ input, ctx }) => {
      return getInventoryService().initiateTransferBatch(input, ctx.user);
    }),

  /**
   * Approve a PENDING transfer. Source authority only (gated by
   * `inventory.approveTransfer` permission AND a server-side
   * `canApproveSourceTransfer` check that compares the actor's role against
   * the source location's provider kind).
   *
   * On approval, source stock deducts and the row flips to IN_TRANSIT.
   */
  approveTransfer: permissionProcedure('inventory.approveTransfer')
    .input(approveTransferSchema)
    .mutation(async ({ input, ctx }) => {
      return getInventoryService().approveTransfer(input, ctx.user, ctx.activeGroupId);
    }),

  /**
   * Reject a PENDING transfer. Pure status flip — no inventory side effects.
   * Reason is mandatory (min 10 chars). Same gate as approveTransfer.
   */
  rejectTransfer: permissionProcedure('inventory.approveTransfer')
    .input(rejectTransferSchema)
    .mutation(async ({ input, ctx }) => {
      return getInventoryService().rejectTransfer(input, ctx.user, ctx.activeGroupId);
    }),

  /**
   * Verify transfer receipt — 3PL Manager, Stock Manager, or Head of Logistics (when 3PL is not on-platform).
   */
  verifyTransfer: permissionProcedure('inventory.verifyTransfer')
    .input(verifyTransferSchema)
    .mutation(async ({ input, ctx }) => {
      return getInventoryService().verifyTransfer(input, ctx.user, ctx.activeGroupId);
    }),

  /**
   * Cancel a transfer that was created in error. Reverses both inventory legs
   * and writes audit movements. Same permission as initiating — Stock Manager
   * (and admin-class) can undo their own mistake without going through HoL.
   */
  cancelTransfer: permissionProcedure('inventory.transfer')
    .input(
      z.object({
        transferId: z.string().uuid(),
        // Required: cancelling reverses inventory, and Pillar 4 demands the
        // ledger answer "why" (the web form already enforced this; the API
        // must too).
        reason: z.string().trim().min(10, 'Reason must be at least 10 characters').max(500),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      return getInventoryService().cancelTransfer(input, ctx.user, ctx.activeGroupId);
    }),

  /**
   * Manual stock adjustment.
   */
  adjust: permissionProcedure('inventory.adjust')
    .input(stockAdjustmentSchema)
    .mutation(async ({ input, ctx }) => {
      return getInventoryService().adjust(input, ctx.user, ctx.activeGroupId);
    }),

  /**
   * Stock movement history log.
   */
  movements: permissionProcedure('inventory.read')
    .input(listMovementsSchema)
    .query(async ({ input, ctx }) => {
      const tplLoc = tplLocationScope(ctx.user);
      const scopedInput = tplLoc ? { ...input, locationId: tplLoc } : input;
      return getInventoryService().listMovements(scopedInput, ctx.user, ctx.currentBranchId ?? null, ctx.effectiveBranchIds);
    }),

  /**
   * List stock transfers.
   */
  transfers: permissionProcedure('inventory.read')
    .input(z.object({ status: z.string().optional(), page: z.number().int().min(1).optional(), limit: z.number().int().min(1).max(1000).optional() }))
    .query(async ({ input, ctx }) => {
      return getInventoryService().listTransfers(input.status, ctx.user, input.page, input.limit, ctx.activeGroupId, ctx.effectiveCurrencyCodes);
    }),

  /**
   * Low stock alerts — products below threshold.
   */
  lowStockAlerts: permissionProcedure('inventory.lowStockAlerts')
    .query(async ({ ctx }) => {
      denyTpl(ctx.user);
      return getInventoryService().getLowStockAlerts(ctx.activeGroupId, ctx.effectiveBranchIds);
    }),

  /**
   * List every active location alongside the per-location low-stock override
   * and the resolved org-wide threshold. Surfaces zero-inventory locations
   * too — drives the per-location alert editor on /admin/inventory.
   */
  locationLowStockThresholds: permissionProcedure('inventory.lowStockAlerts')
    .query(async ({ ctx }) => {
      denyTpl(ctx.user);
      return getInventoryService().listLocationThresholds(ctx.activeGroupId, ctx.effectiveBranchIds);
    }),

  /**
   * Set (or clear) a location's per-location low-stock alert threshold.
   * Passing `threshold: null` clears the override so the location inherits
   * the org-wide threshold again. Gated by `settings.write` — this is a
   * config write, not an alert read (the old `inventory.lowStockAlerts` gate
   * let any alert viewer rewrite thresholds on any location).
   */
  setLocationLowStockThreshold: permissionProcedure('settings.write')
    .input(
      z.object({
        locationId: z.string().uuid(),
        threshold: z.number().int().min(1).max(10000).nullable(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      await getInventoryService().setLocationLowStockThreshold(
        input.locationId,
        input.threshold,
        ctx.user,
      );
      return { success: true };
    }),

  /**
   * List returned orders (for returns queue).
   */
  returnedOrders: permissionProcedure('inventory.returnedOrders')
    .input(z.object({ locationId: z.string().uuid().optional() }))
    .query(async ({ input, ctx }) => {
      return getInventoryService().listReturnedOrders(input.locationId, ctx.effectiveBranchIds);
    }),

  /**
   * Submit stock reconciliation.
   */
  createReconciliation: permissionProcedure('inventory.createReconciliation')
    .input(createReconciliationSchema)
    .mutation(async ({ input, ctx }) => {
      return getInventoryService().createReconciliation(input, ctx.user);
    }),

  /**
   * Resolve (approve/reject) a reconciliation.
   */
  resolveReconciliation: permissionProcedure('inventory.resolveReconciliation')
    .input(resolveReconciliationSchema)
    .mutation(async ({ input, ctx }) => {
      return getInventoryService().resolveReconciliation(input, ctx.user);
    }),

  /**
   * List reconciliation records.
   */
  reconciliations: permissionProcedure('inventory.reconciliations')
    .input(z.object({ locationId: z.string().uuid().optional() }))
    .query(async ({ input, ctx }) => {
      return getInventoryService().listReconciliations(input.locationId, ctx.effectiveBranchIds);
    }),

  /**
   * Single-request bundle for `/tpl/inventory` and `/admin/inventory` page
   * loaders. Replaces 7 parallel HTTP round-trips — `inventory.levels`,
   * `inventory.movements`, `products.options`, `logistics.locationOptions`,
   * `inventory.transfers`, `inventory.returnedOrders`,
   * `inventory.reconciliations` — with a single request. Same fan-out runs
   * server-side via `Promise.all`.
   *
   * Permission gate matches the page (`inventory.read`). Per-piece permissions
   * for `returnedOrders` and `reconciliations` are re-checked inline so the
   * bundle can no-op those slices for callers without the underlying grant.
   */
  inventoryPageBundle: permissionProcedure('inventory.read')
    .input(
      z.object({
        // Levels filter scope.
        locationId: z.string().uuid().optional(),
        levelsPage: z.number().int().min(1).default(1),
        levelsLimit: z.number().int().min(1).max(INVENTORY_TPL_LEVELS_LIMIT_MAX).default(100),
        // Movements filter scope.
        movementsPage: z.number().int().min(1).default(1),
        movementsLimit: z.number().int().min(1).max(200).default(50),
      }),
    )
    .query(async ({ input, ctx }) => {
      const perms = ctx.user.permissions ?? [];
      const canSeeReturned = perms.includes('inventory.returnedOrders');
      const canSeeReconciliations = perms.includes('inventory.reconciliations');

      // TPL isolation: force the 3PL manager's own warehouse over any
      // client-supplied filter. listTransfers scopes internally via ctx.user.
      const tplLoc = tplLocationScope(ctx.user);
      const effectiveLocationId = tplLoc ?? input.locationId;

      // Match `listInventorySchema` defaults (see `inventory.levels` procedure).
      const levelsInput = {
        page: input.levelsPage,
        limit: input.levelsLimit,
        sortBy: 'updatedAt' as const,
        sortOrder: 'desc' as const,
        ...(effectiveLocationId && { locationId: effectiveLocationId }),
      };
      const movementsInput = {
        page: input.movementsPage,
        limit: input.movementsLimit,
        ...(effectiveLocationId && { locationId: effectiveLocationId }),
      };

      const [
        levels,
        movements,
        products,
        locations,
        transfers,
        returnedOrders,
        reconciliations,
      ] = await Promise.all([
        getInventoryService().listLevels(levelsInput, ctx.activeGroupId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes),
        getInventoryService().listMovements(
          movementsInput,
          ctx.user,
          ctx.currentBranchId ?? null,
          ctx.effectiveBranchIds,
        ),
        getProductsService().listOptions(
          {},
          ctx.user.id,
          ctx.user.role,
          ctx.activeGroupId,
        ),
        getLogisticsService().listLocationOptions({ status: 'ACTIVE', groupId: ctx.activeGroupId, effectiveCurrencyCodes: ctx.effectiveCurrencyCodes }),
        getInventoryService().listTransfers(undefined, ctx.user, undefined, undefined, ctx.activeGroupId, ctx.effectiveCurrencyCodes).then((r) => r.transfers),
        canSeeReturned
          ? getInventoryService().listReturnedOrders(effectiveLocationId, ctx.effectiveBranchIds)
          : Promise.resolve([]),
        canSeeReconciliations
          ? getInventoryService().listReconciliations(effectiveLocationId, ctx.effectiveBranchIds)
          : Promise.resolve([]),
      ]);

      return {
        levels,
        movements,
        products,
        locations,
        transfers,
        returnedOrders,
        reconciliations,
      };
    }),

  /**
   * Single-request bundle for `/admin/inventory` page loader.
   *
   * Replaces 9 parallel HTTP round-trips — `inventory.levels`,
   * `inventory.movements`, `products.options`, `logistics.locationOptions`
   * (warehouse-only), `logistics.locationOptions` (display labels),
   * `settings.getSystemSettings`, `inventory.lowStockAlerts`,
   * `inventory.shipments.list`, and `inventory.warehouses.list` — with one
   * request. Same fan-out runs server-side via `Promise.all`.
   *
   * The `orders.deliveryMovementCustomerNames` follow-up still runs as a
   * separate request because it depends on the resolved movements payload.
   */
  inventoryAdminPageBundle: permissionProcedure('inventory.read')
    .input(
      z.object({
        // Levels filter scope.
        productId: z.string().uuid().optional(),
        locationId: z.string().uuid().optional(),
        shipmentId: z.string().uuid().optional(),
        search: z.string().trim().min(1).max(100).optional(),
        sortBy: z.enum(['updatedAt', 'available']).default('updatedAt'),
        sortOrder: z.enum(['asc', 'desc']).default('desc'),
        levelsPage: z.number().int().min(1).default(1),
        levelsLimit: z.number().int().min(1).max(INVENTORY_ADMIN_LEVELS_LIMIT_MAX).default(20),
        // Shipments page (single-page strip on the page).
        shipmentsLimit: z.number().int().min(1).max(200).default(100),
        warehousesLimit: z.number().int().min(1).max(100).default(50),
      }),
    )
    .query(async ({ input, ctx }) => {
      // Admin page loader: low-stock config, supplier shipments, warehouse
      // list. The 3PL portal has its own bundle (`inventoryPageBundle`).
      denyTpl(ctx.user);
      const levelsInput = {
        page: input.levelsPage,
        limit: input.levelsLimit,
        sortBy: input.sortBy,
        sortOrder: input.sortOrder,
        ...(input.productId && { productId: input.productId }),
        ...(input.locationId && { locationId: input.locationId }),
        ...(input.shipmentId && { shipmentId: input.shipmentId }),
        ...(input.search && { search: input.search }),
      };
      const movementsInput = {
        page: 1,
        limit: 50,
        sortBy: 'createdAt' as const,
        sortOrder: 'desc' as const,
        // Trace a single shipment's intake into the movement log when the user navigates
        // here from a Shipment detail page (button "View shipment stock"). Same scope rules
        // apply (referenceId IN shipment_lines for this shipment) — see InventoryService.listMovements.
        ...(input.shipmentId && { shipmentId: input.shipmentId }),
      };

      const [
        levels,
        movements,
        products,
        warehouseLocations,
        displayLocations,
        systemSettings,
        lowStockAlerts,
        locationThresholds,
        shipments,
        warehouses,
      ] = await Promise.all([
        getInventoryService().listLevels(levelsInput, ctx.activeGroupId, ctx.effectiveBranchIds, ctx.effectiveCurrencyCodes),
        getInventoryService().listMovements(
          movementsInput,
          ctx.user,
          ctx.currentBranchId ?? null,
          ctx.effectiveBranchIds,
        ),
        getProductsService().listOptions(
          {},
          ctx.user.id,
          ctx.user.role,
          ctx.activeGroupId,
        ),
        getLogisticsService().listLocationOptions({
          status: 'ACTIVE',
          providerKind: 'WAREHOUSE',
          groupId: ctx.activeGroupId,
          effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
        }),
        getLogisticsService().listLocationOptions({ status: 'ACTIVE', groupId: ctx.activeGroupId, effectiveCurrencyCodes: ctx.effectiveCurrencyCodes }),
        getSettingsService().getAll(ctx.activeGroupId).catch(() => [] as unknown[]),
        getInventoryService().getLowStockAlerts(ctx.activeGroupId, ctx.effectiveBranchIds).catch((err) => {
          console.error('[inventoryAdminPageBundle] getLowStockAlerts failed:', err?.message ?? err);
          return { threshold: 10, items: [] as unknown[] };
        }),
        getInventoryService()
          .listLocationThresholds(ctx.activeGroupId, ctx.effectiveBranchIds)
          .catch(() => ({ globalThreshold: 10, locations: [] as Array<unknown> })),
        getShipmentsService()
          .listShipments(
            { page: 1, limit: input.shipmentsLimit },
            ctx.user,
            ctx.currentBranchId ?? null,
            ctx.effectiveBranchIds,
            ctx.activeGroupId,
            ctx.effectiveCurrencyCodes,
          )
          .catch(() => null),
        getLogisticsServiceForInventory()
          .listWarehouses({ status: 'ACTIVE', listScope: 'our', page: 1, limit: input.warehousesLimit, groupId: ctx.activeGroupId, effectiveCurrencyCodes: ctx.effectiveCurrencyCodes })
          .catch(() => null),
      ]);

      return {
        levels,
        movements,
        products,
        warehouseLocations,
        displayLocations,
        systemSettings,
        lowStockAlerts,
        locationThresholds,
        shipments,
        warehouses,
      };
    }),

  /**
   * Check dispatch lock status for a location.
   */
  dispatchLockStatus: authedProcedure
    .input(z.object({ locationId: z.string().uuid() }))
    .query(async ({ input }) => {
      return { locked: await getInventoryService().isDispatchLocked(input.locationId) };
    }),

  // ============================================
  // Inbound shipments — multi-line supplier receipts
  // ============================================
  shipments: router({
    list: permissionProcedure('inventory.shipments.read')
      .input(listShipmentsSchema)
      .query(async ({ input, ctx }) => {
        return getShipmentsService().listShipments(input, ctx.user, ctx.currentBranchId ?? null, ctx.effectiveBranchIds, ctx.activeGroupId, ctx.effectiveCurrencyCodes);
      }),

    get: permissionProcedure('inventory.shipments.read')
      .input(getShipmentSchema)
      .query(async ({ input, ctx }) => {
        return getShipmentsService().getShipment(
          input.shipmentId,
          ctx.user,
          ctx.currentBranchId ?? null,
          ctx.effectiveBranchIds,
        );
      }),

    create: permissionProcedure('inventory.intake')
      .input(createShipmentSchema)
      .mutation(async ({ input, ctx }) => {
        return getShipmentsService().createShipment(input, ctx.user, ctx.effectiveCurrencyCodes);
      }),

    updateLines: permissionProcedure('inventory.intake')
      .input(updateShipmentLinesSchema)
      .mutation(async ({ input, ctx }) => {
        return getShipmentsService().updateShipmentLines(input, ctx.user, ctx.effectiveBranchIds);
      }),

    markInTransit: permissionProcedure('inventory.intake')
      .input(shipmentTransitionSchema)
      .mutation(async ({ input, ctx }) => {
        return getShipmentsService().markInTransit(input, ctx.user, ctx.effectiveBranchIds);
      }),

    markArrived: permissionProcedure('inventory.intake')
      .input(shipmentTransitionSchema)
      .mutation(async ({ input, ctx }) => {
        return getShipmentsService().markArrived(input, ctx.user, ctx.effectiveBranchIds);
      }),

    verify: permissionProcedure('inventory.verifyTransfer')
      .input(verifyShipmentSchema)
      .mutation(async ({ input, ctx }) => {
        return getShipmentsService().verifyShipment(input, ctx.user, ctx.effectiveBranchIds);
      }),

    close: permissionProcedure('inventory.verifyTransfer')
      .input(shipmentTransitionSchema)
      .mutation(async ({ input, ctx }) => {
        return getShipmentsService().closeShipment(input, ctx.user, ctx.effectiveBranchIds);
      }),

    cancel: permissionProcedure('inventory.intake')
      .input(cancelShipmentSchema)
      .mutation(async ({ input, ctx }) => {
        return getShipmentsService().cancelShipment(input, ctx.user, ctx.effectiveBranchIds);
      }),
  }),

  // ============================================
  // Company-owned warehouses (provider kind WAREHOUSE) — distinct from 3PL partners
  // ============================================
  warehouses: router({
    list: permissionProcedure('inventory.read')
      .input(listWarehousesSchema)
      .query(async ({ input, ctx }) => {
        return getLogisticsServiceForInventory().listWarehouses({
          ...input,
          groupId: ctx.activeGroupId,
          effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
        });
      }),

    overview: permissionProcedure('inventory.read')
      .query(async ({ ctx }) => {
        return getLogisticsServiceForInventory().getWarehousesOverview({
          status: 'ACTIVE',
          groupId: ctx.activeGroupId,
          effectiveCurrencyCodes: ctx.effectiveCurrencyCodes,
        });
      }),

    get: permissionProcedure('inventory.read')
      .input(z.object({ warehouseId: z.string().uuid() }))
      .query(async ({ input, ctx }) => {
        return getLogisticsServiceForInventory().getWarehouseById(input.warehouseId, ctx.activeGroupId);
      }),

    create: permissionProcedure('inventory.warehouses.write')
      .input(createWarehouseSchema)
      .mutation(async ({ input, ctx }) => {
        const result = await getLogisticsServiceForInventory().createWarehouse(
          { name: input.name, address: input.address, coordinates: input.coordinates },
          ctx.user.id,
          ctx.activeGroupId,
          resolveWriteCurrencyCode(ctx),
        );
        // A new warehouse must appear in the Receive-shipment destination picker
        // immediately — that picker reads the cached `logistics.locationOptions`,
        // so bust it here (warehouse mutations live in this router, not logistics).
        await invalidateLogisticsOptionsCache();
        return result;
      }),

    update: permissionProcedure('inventory.warehouses.write')
      .input(updateWarehouseSchema)
      .mutation(async ({ input, ctx }) => {
        const result = await getLogisticsServiceForInventory().updateWarehouse(
          {
            warehouseId: input.warehouseId,
            name: input.name,
            address: input.address,
            coordinates: input.coordinates,
          },
          ctx.user.id,
        );
        // Name/status changes affect the picker labels + active set — invalidate.
        await invalidateLogisticsOptionsCache();
        return result;
      }),
  }),
});
