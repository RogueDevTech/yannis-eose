import { Injectable, Inject, Logger } from '@nestjs/common';
import { TRPCError } from '@trpc/server';
import { eq, and, or, asc, desc, count, sql, inArray, gt, lt, like, type SQL } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { db as schema } from '@yannis/shared';
import {
  formatOrderNumber,
  isOverdueAllocation,
  daysSinceAllocation,
  RESERVATION_RELEASE_SETTING_KEY,
  resolveReservationReleaseDays,
  LIST_PAGE_LIMIT_MAX,
} from '@yannis/shared';
import type {
  StockIntakeInput,
  StockTransferInput,
  StockTransferBatchInput,
  VerifyTransferInput,
  ApproveTransferInput,
  RejectTransferInput,
  StockAdjustmentInput,
  ListInventoryInput,
  ListMovementsInput,
  StockOutSummaryInput,
  StockOutTransactionsInput,
  CreateReconciliationInput,
  ResolveReconciliationInput,
} from '@yannis/shared';

/** Transaction executor from `withActor` / `.transaction` — matches FIFO paging helpers. */
type InventoryDbTx = Parameters<
  Parameters<PostgresJsDatabase<typeof schema>['transaction']>[0]
>[0];

/**
 * Who may see which stock-out rows. Company via the product, branch + country
 * via the location the units left from. TPL managers are pinned to their own
 * warehouse by the router.
 */
export type StockOutScope = {
  groupId: string | null;
  effectiveBranchIds: string[] | null;
  effectiveCurrencyCodes: string[] | null;
  tplLocationId?: string | null;
};

/** Result of creating a single transfer line — drives the post-commit side effects. */
type TransferLineResult = {
  transfer: typeof schema.stockTransfers.$inferSelect;
  requiresApproval: boolean;
  sourceProviderKind: 'WAREHOUSE' | 'THIRD_PARTY' | null;
  sourceLocationName: string;
};
import { DRIZZLE } from '../database/database.module';
import { EventsService } from '../events/events.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SettingsService } from '../settings/settings.service';
import type { SessionUser } from '../common/decorators/current-user.decorator';
import { isAdminLevel } from '../common/authz';
import { withActor, withActorAndBranch } from '../common/db/with-actor';
import { isMissingRelationError } from '../common/db/missing-relation';
import { countryScopeCondition } from '../common/db/country-scope-condition';
import { nigeriaDayEnd, nigeriaDayStart } from '../common/utils/date-range';

/** Virtual buffer: show 10% less stock to prevent overselling during bursts */
const VIRTUAL_BUFFER_RATIO = 0.10;

@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>,
    private readonly events: EventsService,
    private readonly notifications: NotificationsService,
    private readonly settings: SettingsService,
  ) {}

  /** Default low-stock threshold used when the setting row is missing or malformed. */
  private static readonly DEFAULT_LOW_STOCK_THRESHOLD = 100;
  private static readonly LOW_STOCK_DEDUP_HOURS = 6;

  /**
   * Cached check for migration 0143 (`logistics_locations.low_stock_threshold`).
   * `null` = not yet checked, `true` = column exists, `false` = column missing.
   * Re-checked on each app restart.
   */
  private hasLocationThresholdCol: boolean | null = null;
  private async locationThresholdColExists(): Promise<boolean> {
    if (this.hasLocationThresholdCol !== null) return this.hasLocationThresholdCol;
    try {
      await this.db.execute(sql`SELECT low_stock_threshold FROM logistics_locations LIMIT 0`);
      this.hasLocationThresholdCol = true;
    } catch {
      this.hasLocationThresholdCol = false;
    }
    return this.hasLocationThresholdCol;
  }
  private static readonly FIFO_BATCH_PAGE_SIZE = 256;

  /**
   * Company default low-stock threshold from `system_settings.INVENTORY_LOW_STOCK_CONFIG`.
   * Falls back to {@link DEFAULT_LOW_STOCK_THRESHOLD} when the row is missing or
   * malformed. A configured `0` is honoured (it means "global alerts off") —
   * per-location overrides can still fire independently.
   *
   * Read per company: the inventory page saves this setting under the active
   * company (`settings.updateSystemSetting` → activeGroupId). Reading it with no
   * company returned whichever company's row came back first, so one company's
   * default silently applied to another's locations. With no company there is
   * no company row to trust, so it falls back to the built-in default.
   */
  private async getGlobalLowStockThreshold(groupId: string | null | undefined): Promise<number> {
    const cfg = groupId ? await this.settings.get('INVENTORY_LOW_STOCK_CONFIG', groupId) : null;
    const raw =
      (cfg?.['threshold'] as number | string | undefined) ??
      InventoryService.DEFAULT_LOW_STOCK_THRESHOLD;
    const n = typeof raw === 'string' ? parseInt(raw, 10) : raw;
    return typeof n === 'number' && Number.isFinite(n)
      ? n
      : InventoryService.DEFAULT_LOW_STOCK_THRESHOLD;
  }

  /**
   * Fire in-app + push notifications to stock-aware admins when available stock at
   * (productId, locationId) drops below the EFFECTIVE threshold after a reduction.
   * Effective threshold = the location's own `low_stock_threshold` if set,
   * otherwise the org-wide threshold.
   *
   * Rate-limited: at most one notification per (productId, locationId) per 6 hours,
   * deduped against the notifications table by type and data payload.
   */
  async checkLowStockAndNotify(productId: string, locationId: string): Promise<void> {
    try {
      const hasLocCol = await this.locationThresholdColExists();

      const [row] = await this.db
        .select({
          stockCount: schema.inventoryLevels.stockCount,
          reservedCount: schema.inventoryLevels.reservedCount,
          locationName: schema.logisticsLocations.name,
          // Company-group of the owning provider — stamped on the notification
          // so the feed's group-isolation filter can scope it correctly.
          groupId: schema.logisticsProviders.groupId,
          ...(hasLocCol ? { locationThreshold: schema.logisticsLocations.lowStockThreshold } : {}),
        })
        .from(schema.inventoryLevels)
        .leftJoin(
          schema.logisticsLocations,
          eq(schema.logisticsLocations.id, schema.inventoryLevels.locationId),
        )
        .leftJoin(
          schema.logisticsProviders,
          eq(schema.logisticsProviders.id, schema.logisticsLocations.providerId),
        )
        .where(
          and(
            eq(schema.inventoryLevels.productId, productId),
            eq(schema.inventoryLevels.locationId, locationId),
          ),
        )
        .limit(1);
      if (!row) return;

      // Per-location override wins; null inherits the owning company's default.
      const threshold =
        (row as { locationThreshold?: number | null }).locationThreshold ??
        (await this.getGlobalLowStockThreshold(row.groupId));
      if (!Number.isFinite(threshold) || threshold <= 0) return;

      const available = row.stockCount - row.reservedCount;
      if (available >= threshold) return;

      // Dedup: skip if we already notified about this (productId, locationId) recently.
      const sinceIso = new Date(Date.now() - InventoryService.LOW_STOCK_DEDUP_HOURS * 3_600_000).toISOString();
      const recent = await this.db.execute<{ id: string }>(sql`
        SELECT id
        FROM notifications
        WHERE type = 'inventory:low_stock'
          AND data->>'productId' = ${productId}
          AND data->>'locationId' = ${locationId}
          AND created_at >= ${sinceIso}
        LIMIT 1
      `);
      if (recent.length > 0) return;

      // Lookup product name for a friendly body (location name came back above).
      const [productRow] = await this.db
        .select({ name: schema.products.name })
        .from(schema.products)
        .where(eq(schema.products.id, productId))
        .limit(1);
      const productName = productRow?.name ?? 'Unknown product';
      const locationName = row.locationName ?? 'Unknown location';

      const body = `Only ${available} unit${available === 1 ? '' : 's'} of ${productName} left at ${locationName} (threshold ${threshold}). Time to restock.`;
      const payload = {
        type: 'inventory:low_stock' as const,
        title: 'Low stock alert',
        body,
        data: { productId, locationId, available, threshold, groupId: row.groupId ?? null },
      };

      const roles = ['SUPER_ADMIN', 'ADMIN', 'STOCK_MANAGER'] as const;
      for (const role of roles) {
        this.notifications.enqueueCreateForRole(role, payload);
      }
    } catch {
      // Notifications are best-effort — never break a stock mutation because of them.
    }
  }

  /**
   * Deferred low-stock check — does not block the caller or extend mutation latency.
   * Fan-out notifications run after inventory rows are stable.
   */
  scheduleLowStockCheck(productId: string, locationId: string): void {
    void this.checkLowStockAndNotify(productId, locationId).catch((err: unknown) => {
      this.logger.warn(
        `Deferred low-stock check failed — product=${productId} location=${locationId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  }

  // ============================================
  // FIFO — paged batches (remaining > 0, received_at,id)
  // ============================================

  /**
   * Next window of active FIFO batches. Always reads from the head (`remaining > 0`, oldest first)
   * so partial consumption of the last row on a page cannot skip remaining units (keyset cursors would).
   */
  private async fifoActiveBatchPage(
    tx: InventoryDbTx,
    productId: string,
    /**
     * Multi-country: when set, draw ONLY from this currency/country's FIFO pool
     * so a GHS order never consumes NGN batches (COGS stays country-coherent).
     * When undefined, draws from every pool (legacy single-currency behaviour).
     */
    currencyCode?: string | null,
  ): Promise<Array<typeof schema.stockBatches.$inferSelect>> {
    return tx
      .select()
      .from(schema.stockBatches)
      .where(
        and(
          eq(schema.stockBatches.productId, productId),
          gt(schema.stockBatches.remainingQuantity, 0),
          currencyCode ? eq(schema.stockBatches.currencyCode, currencyCode) : undefined,
        ),
      )
      .orderBy(asc(schema.stockBatches.receivedAt), asc(schema.stockBatches.id))
      .limit(InventoryService.FIFO_BATCH_PAGE_SIZE)
      .for('update');
  }

  /**
   * Multi-country: resolve an orders-table order's currency (country) so FIFO
   * consumption/availability can be scoped to that country's pool. Defaults to
   * base NGN when the order is missing or unstamped, so single-currency
   * behaviour is unchanged. All delivery paths (funnel / cart / follow-up
   * graduation) resolve to an orders-table row, so reading `orders` is correct.
   */
  private async resolveOrderCurrency(
    orderId: string,
    ex: InventoryDbTx | PostgresJsDatabase<typeof schema> = this.db,
  ): Promise<string> {
    const [row] = await ex
      .select({ currencyCode: schema.orders.currencyCode })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    return (row?.currencyCode ?? 'NGN').toUpperCase();
  }

  /**
   * Multi-country: resolve the currency/country of a logistics location via its
   * provider (providers carry currency since mig 0329). Used to stamp the right
   * country onto stock batches at intake. Defaults to NGN.
   */
  private async resolveLocationCurrency(
    locationId: string,
    ex: InventoryDbTx | PostgresJsDatabase<typeof schema> = this.db,
  ): Promise<string> {
    const [row] = await ex
      .select({ currencyCode: schema.logisticsProviders.currencyCode })
      .from(schema.logisticsLocations)
      .leftJoin(
        schema.logisticsProviders,
        eq(schema.logisticsProviders.id, schema.logisticsLocations.providerId),
      )
      .where(eq(schema.logisticsLocations.id, locationId))
      .limit(1);
    return (row?.currencyCode ?? 'NGN').toUpperCase();
  }

  /**
   * FIFO landed cost for exactly `quantity` units — read-only simulation (CONFIRMED order, transfer costing).
   * Same per-unit arithmetic as legacy `parseFloat(batch.totalLandedCost)`.
   */
  async computeFifoLandedCostForQuantityInTx(
    tx: InventoryDbTx,
    productId: string,
    quantityNeeded: number,
    /** Multi-country: cost only from this currency's pool. See fifoActiveBatchPage. */
    currencyCode?: string | null,
  ): Promise<number> {
    if (quantityNeeded <= 0) return 0;
    let costTotal = 0;
    let costRemaining = quantityNeeded;

    // Keyset pagination: this simulation never decrements `remaining_quantity`,
    // so head-reads (as in the consuming path) would return the SAME page every
    // iteration and double-count the oldest batches whenever `quantityNeeded`
    // exceeds one page's remaining. Advance an explicit (received_at, id) cursor
    // instead — safe here because nothing mutates inside the tx.
    let cursor: { receivedAt: Date; id: string } | null = null;
    while (costRemaining > 0) {
      const page: Array<typeof schema.stockBatches.$inferSelect> = await tx
        .select()
        .from(schema.stockBatches)
        .where(
          and(
            eq(schema.stockBatches.productId, productId),
            gt(schema.stockBatches.remainingQuantity, 0),
            currencyCode ? eq(schema.stockBatches.currencyCode, currencyCode) : undefined,
            cursor
              ? sql`(${schema.stockBatches.receivedAt}, ${schema.stockBatches.id}) > (${cursor.receivedAt}, ${cursor.id})`
              : undefined,
          ),
        )
        .orderBy(asc(schema.stockBatches.receivedAt), asc(schema.stockBatches.id))
        .limit(InventoryService.FIFO_BATCH_PAGE_SIZE)
        .for('update');
      if (page.length === 0) break;

      for (const batch of page) {
        if (costRemaining <= 0) break;
        const batchRemaining = batch.remainingQuantity ?? 0;
        const units = Math.min(costRemaining, batchRemaining);
        const costPerUnit = parseFloat(batch.totalLandedCost ?? '0');
        costTotal += units * costPerUnit;
        costRemaining -= units;
      }
      const last = page[page.length - 1];
      if (!last) break;
      cursor = { receivedAt: last.receivedAt, id: last.id };
    }

    if (costRemaining > 0) {
      // Batches can't cover the quantity: cost what exists rather than
      // fabricating layers. Callers gate availability separately (CONFIRM
      // asserts FIFO remaining first), so this is a data-drift signal.
      this.logger.warn(
        `FIFO cost simulation for product ${productId}: batches cover only ${quantityNeeded - costRemaining}/${quantityNeeded} units; costing the covered units.`,
      );
    }

    return costTotal;
  }

  /**
   * Apply FIFO decrement for delivery — updates `remaining_quantity`.
   * Returns the landed cost of the units actually consumed (units × the
   * consumed batches' totalLandedCost), so delivery-time COGS reflects the
   * real cost layers rather than a confirm-time simulation.
   */
  private async consumeFifoRemainingInTx(
    tx: InventoryDbTx,
    productId: string,
    quantityNeeded: number,
    errorInsufficientMessage: string,
    /** Multi-country: consume only from this currency's pool. See fifoActiveBatchPage. */
    currencyCode?: string | null,
  ): Promise<number> {
    if (quantityNeeded <= 0) return 0;
    let remaining = quantityNeeded;
    let consumedCost = 0;

    while (remaining > 0) {
      const page = await this.fifoActiveBatchPage(tx, productId, currencyCode);
      if (page.length === 0) break;

      for (const batch of page) {
        if (remaining <= 0) break;
        const batchRemaining = batch.remainingQuantity ?? 0;
        if (batchRemaining <= 0) continue;
        const deduct = Math.min(remaining, batchRemaining);
        await tx
          .update(schema.stockBatches)
          .set({ remainingQuantity: batchRemaining - deduct })
          .where(eq(schema.stockBatches.id, batch.id));
        consumedCost += deduct * parseFloat(batch.totalLandedCost ?? '0');
        remaining -= deduct;
      }
    }

    if (remaining > 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: errorInsufficientMessage });
    }
    return consumedCost;
  }

  /**
   * Multi-country FX: convert a landed cost from one currency to another via the
   * base-anchored `currencies.fx_rate_to_base` (1 unit of X = rate base units).
   * costInBase = costFrom × rateFrom; costTo = costInBase / rateTo. The base
   * (default) currency has a NULL rate, treated as 1. Point-in-time conversion —
   * the destination batch freezes this value (documented in the plan).
   */
  private async convertCurrencyCost(
    tx: InventoryDbTx,
    amount: number,
    fromCurrency: string,
    toCurrency: string,
  ): Promise<number> {
    if (amount === 0 || fromCurrency === toCurrency) return amount;
    const rows = await tx
      .select({ code: schema.currencies.code, fxRateToBase: schema.currencies.fxRateToBase, isDefault: schema.currencies.isDefault })
      .from(schema.currencies)
      .where(inArray(schema.currencies.code, [fromCurrency, toCurrency]));
    const rateOf = (code: string): number => {
      const row = rows.find((r) => r.code === code);
      // Base/default currency (or missing rate) = 1.0 anchor.
      if (!row || row.isDefault || row.fxRateToBase == null) return 1;
      const parsed = parseFloat(String(row.fxRateToBase));
      return parsed > 0 ? parsed : 1;
    };
    const costInBase = amount * rateOf(fromCurrency);
    return costInBase / rateOf(toCurrency);
  }

  /**
   * Multi-country cross-country transfer FIFO handoff. Consumes `quantity` units
   * from the SOURCE country's FIFO pool (real remaining_quantity decrement, so
   * the source country's valuation drops), then creates a single NEW batch in
   * the DESTINATION country whose per-unit landed cost is the source cost
   * FX-converted into the destination currency. Keeps each country's COGS
   * coherent across a cross-border move. Same-country transfers never call this.
   */
  private async moveFifoLayersAcrossCountryInTx(
    tx: InventoryDbTx,
    productId: string,
    quantity: number,
    fromCurrency: string,
    toCurrency: string,
  ): Promise<void> {
    if (quantity <= 0) return;
    // Deduct the source-country FIFO layers, capturing their real landed cost.
    const sourceLandedTotal = await this.consumeFifoRemainingInTx(
      tx,
      productId,
      quantity,
      `Cross-country transfer: insufficient ${fromCurrency} FIFO batch remaining for this product.`,
      fromCurrency,
    );
    // FX-revalue into the destination currency and create the destination batch.
    const destTotal = await this.convertCurrencyCost(tx, sourceLandedTotal, fromCurrency, toCurrency);
    const perUnit = quantity > 0 ? destTotal / quantity : 0;
    await tx.insert(schema.stockBatches).values({
      productId,
      // factory vs landing split is not meaningful post-transfer; record the
      // full revalued cost as landing so total_landed_cost is exact.
      factoryCost: sql`0::numeric`,
      landingCost: sql`${perUnit}::numeric`,
      totalLandedCost: sql`${perUnit}::numeric`,
      quantity,
      remainingQuantity: quantity,
      currencyCode: toCurrency,
    });
  }

  // ============================================
  // Stock Intake — FIFO Batch Creation
  // ============================================

  /**
   * Receive stock into a location as a new FIFO batch.
   * Creates a stock_batch, updates inventory_levels, logs the movement.
   */
  async intake(input: StockIntakeInput, actor: SessionUser) {
    const totalLandedCost = input.factoryCost + input.landingCost;
    const reasonUnitCost = totalLandedCost.toFixed(2);

    // Multi-country: a batch belongs to the country of the location it lands at.
    // Derive from the location's provider currency (providers carry currency
    // since mig 0329). Defaults to NGN for single-currency installs.
    const intakeCurrency = await this.resolveLocationCurrency(input.locationId);

    try {
      // Branch context is set alongside the actor because `inventory_levels` is
      // branch-scoped (RLS in migration 0042). Without `yannis.current_branch_id`,
      // the existing-row UPDATE branch can fail policy checks when the user has
      // a branch selected but the row's `branch_id` doesn't match.
      const batch = await withActorAndBranch(this.db, actor, async (tx) => {
        // Create the FIFO batch. Numeric fields are explicitly cast to avoid trigger/history
        // failures where numeric values can degrade to text through dynamic SQL paths.
        const batchRows = await tx
          .insert(schema.stockBatches)
          .values({
            productId: input.productId,
            factoryCost: sql`${input.factoryCost}::numeric`,
            landingCost: sql`${input.landingCost}::numeric`,
            totalLandedCost: sql`${totalLandedCost}::numeric`,
            quantity: input.quantity,
            remainingQuantity: input.quantity,
            currencyCode: intakeCurrency,
          })
          .returning();

        const createdBatch = batchRows[0];
        if (!createdBatch) {
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create stock batch' });
        }

        // Upsert inventory level at the location. Levels are per
        // (product, location) totals — batch tracking lives in stock_batches,
        // so no batchId is stamped here (pre-0276 rows that carried one made
        // the level lookups mutually inconsistent and split stock across rows).
        await this.creditShelfStockInTx(tx, input.productId, input.locationId, input.quantity);

        // Log the movement
        await tx.insert(schema.stockMovements).values({
          productId: input.productId,
          movementType: 'INTAKE',
          quantity: input.quantity,
          toLocationId: input.locationId,
          referenceId: createdBatch.id,
          reason: `Stock intake: ${input.quantity} units at ${reasonUnitCost}/unit landed cost`,
          actorId: actor.id,
        });

        return createdBatch;
      });

      this.events.emitToRoom('inventory', 'stock:updated', {
        productId: input.productId,
        locationId: input.locationId,
      });

      return batch;
    } catch (error) {
      if (error instanceof TRPCError) {
        throw error;
      }

      // Always log the underlying error with full context — without this, we get
      // "Unexpected Server Error" on the client and zero clue server-side.
      const dbError = error as { code?: string; message?: string; detail?: string };
      this.logger.error(
        `intake failed actor=${actor.id} branch=${actor.currentBranchId ?? 'none'} product=${input.productId} location=${input.locationId} pgcode=${dbError.code ?? 'none'} msg=${dbError.message ?? '(no message)'} detail=${dbError.detail ?? ''}`,
        error instanceof Error ? error.stack : undefined,
      );

      if (dbError.code === '23503') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Invalid product or location selected for stock intake.',
        });
      }

      if (dbError.code === '22P02' || dbError.code === '23514') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Invalid stock intake values. Please check quantity and costs.',
        });
      }

      // RLS policy violation — almost always means the row's branch_id doesn't
      // match the actor's current branch. Surface a helpful message instead of
      // the generic "Unexpected Server Error".
      if (dbError.code === '42501') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message:
            'Stock intake blocked by branch isolation. Switch to the location\'s branch (or All branches) and retry.',
        });
      }

      // Bubble the actual underlying message up so the user can act on it. The
      // catch-all used to swallow this and return "Failed to complete stock
      // intake." which was indistinguishable from any other failure.
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: dbError.message
          ? `Stock intake failed: ${dbError.message}`
          : 'Stock intake failed. Check API logs for details.',
      });
    }
  }

  // ============================================
  // Stock Transfer — Warehouse to 3PL
  // ============================================

  /**
   * Resolve the source location's `(providerKind, providerId, locationName)` so
   * `canApproveSourceTransfer` can decide if the actor is the source authority.
   */
  private async getSourceLocationInfo(
    tx: InventoryDbTx,
    locationId: string,
  ): Promise<{ providerKind: 'WAREHOUSE' | 'THIRD_PARTY' | null; providerId: string | null; locationName: string }> {
    const rows = await tx
      .select({
        locationName: schema.logisticsLocations.name,
        providerId: schema.logisticsLocations.providerId,
        providerKind: schema.logisticsProviders.kind,
      })
      .from(schema.logisticsLocations)
      .leftJoin(
        schema.logisticsProviders,
        eq(schema.logisticsProviders.id, schema.logisticsLocations.providerId),
      )
      .where(eq(schema.logisticsLocations.id, locationId))
      .limit(1);
    const row = rows[0];
    if (!row) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Source location not found' });
    }
    return {
      providerKind: (row.providerKind as 'WAREHOUSE' | 'THIRD_PARTY' | null) ?? null,
      providerId: row.providerId ?? null,
      locationName: row.locationName ?? 'source',
    };
  }

  /**
   * Source-authority rule (role-based, no per-location manager assignment yet).
   *
   * | Source provider kind | Actors who skip approval (source authority)                                 |
   * | -------------------- | --------------------------------------------------------------------------- |
   * | WAREHOUSE            | STOCK_MANAGER, BRANCH_ADMIN, SUPER_ADMIN, ADMIN                             |
   * | THIRD_PARTY          | TPL_MANAGER, HEAD_OF_LOGISTICS, SUPER_ADMIN, ADMIN                          |
   *
   * Per CEO directive 2026-05-25, HEAD_OF_LOGISTICS skips approval for ALL
   * source types (including WAREHOUSE). Stock Manager + HoL + Admin go
   * straight to RECEIVED.
   */
  private canApproveSourceTransfer(
    actor: SessionUser,
    _providerKind: 'WAREHOUSE' | 'THIRD_PARTY' | null,
  ): boolean {
    if (isAdminLevel(actor)) return true;
    // Stock Manager + Head of Logistics go straight to RECEIVED — no approval
    // bottleneck. HoL manages agent-to-agent movements and notifies management
    // but doesn't wait for human approval (CEO directive 2026-05-25).
    return actor.role === 'STOCK_MANAGER' || actor.role === 'HEAD_OF_LOGISTICS';
  }

  /**
   * Roles to fan-out the "transfer pending approval" notification to.
   * Mirrors `canApproveSourceTransfer` minus admin-class (admins get notified
   * about everything via their broad permissions; we don't want to spam them
   * for every transfer — the `STOCK_MANAGER` / `TPL_MANAGER` row + their
   * `inventory.approveTransfer` grant cover their need to approve).
   */
  private getSourceAuthorityRolesForNotification(
    _providerKind: 'WAREHOUSE' | 'THIRD_PARTY' | null,
  ): Array<'STOCK_MANAGER'> {
    // Stock Manager is the sole approver for all pending transfers.
    return ['STOCK_MANAGER'];
  }

  /**
   * Initiate a stock transfer between locations.
   *
   * If the actor is the source-authority for the FROM location they keep the
   * legacy fast-path: source stock deducts immediately, status starts at
   * IN_TRANSIT, and the receiver verifies on arrival.
   *
   * Otherwise the row starts as PENDING (no source deduction, no movement row
   * yet). The source authority pool is notified to approve. On approve, source
   * stock deducts and the row flips to IN_TRANSIT. Reject is a clean status flip
   * to REJECTED — inventory-neutral. This way ops can record planned moves
   * without nuking the warehouse's view of available stock.
   *
   * See CLAUDE.md → Transfer Approval Gate.
   */
  async initiateTransfer(input: StockTransferInput, actor: SessionUser) {
    const now = new Date();
    const result = await withActor(this.db, actor, async (tx) => {
      const sourceInfo = await this.getSourceLocationInfo(tx, input.fromLocationId);
      return this.createTransferLineInTx(
        tx,
        { productId: input.productId, quantity: input.quantity },
        input.fromLocationId,
        input.toLocationId,
        sourceInfo,
        actor,
        now,
      );
    });

    await this.emitTransferSideEffects(
      result,
      { productId: input.productId, quantity: input.quantity },
      input.fromLocationId,
      input.toLocationId,
      actor,
    );

    return result.transfer;
  }

  /**
   * Multi-product transfer — one source → one destination, N product lines,
   * all created atomically in a single transaction. Either every line is
   * recorded or none is (one line short on stock rolls the whole batch back).
   * Each line still becomes its own `stock_transfers` row with an independent
   * approve / verify lifecycle, since a 3PL receives per product.
   *
   * See CLAUDE.md → Transfer Approval Gate.
   */
  async initiateTransferBatch(input: StockTransferBatchInput, actor: SessionUser) {
    const now = new Date();
    const results = await withActor(this.db, actor, async (tx) => {
      // Source location info is identical for every line — resolve it once.
      const sourceInfo = await this.getSourceLocationInfo(tx, input.fromLocationId);
      const lineResults: TransferLineResult[] = [];
      for (const line of input.lines) {
        lineResults.push(
          await this.createTransferLineInTx(
            tx,
            line,
            input.fromLocationId,
            input.toLocationId,
            sourceInfo,
            actor,
            now,
          ),
        );
      }
      return lineResults;
    });

    // Post-commit side effects, per line (events + notification fan-out).
    for (let i = 0; i < results.length; i += 1) {
      await this.emitTransferSideEffects(
        results[i]!,
        input.lines[i]!,
        input.fromLocationId,
        input.toLocationId,
        actor,
      );
    }

    return results.map((r) => r.transfer);
  }

  /**
   * Create one transfer row inside an existing transaction — the per-line core
   * shared by {@link initiateTransfer} (single) and {@link initiateTransferBatch}
   * (multi-product). Validates source stock, computes FIFO landed cost, inserts
   * the `stock_transfers` row, and — on the source-authority fast-path — deducts
   * source stock + writes the TRANSFER_OUT movement. Side effects that must run
   * AFTER commit (socket events, notifications) are returned for the caller to
   * hand to {@link emitTransferSideEffects}.
   */
  private async createTransferLineInTx(
    tx: InventoryDbTx,
    line: { productId: string; quantity: number },
    fromLocationId: string,
    toLocationId: string,
    sourceInfo: { providerKind: 'WAREHOUSE' | 'THIRD_PARTY' | null; locationName: string },
    actor: SessionUser,
    now: Date,
  ): Promise<TransferLineResult> {
    const requiresApproval = !this.canApproveSourceTransfer(actor, sourceInfo.providerKind);

    const sourceLevel = await tx
      .select()
      .from(schema.inventoryLevels)
      .where(
        and(
          eq(schema.inventoryLevels.productId, line.productId),
          eq(schema.inventoryLevels.locationId, fromLocationId),
        ),
      )
      .for('update')
      .limit(1);

    const available = (sourceLevel[0]?.stockCount ?? 0) - (sourceLevel[0]?.reservedCount ?? 0);
    if (available < line.quantity) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Insufficient stock. Available: ${available}, Requested: ${line.quantity}`,
      });
    }

    // Multi-country: resolve the source + destination country. A cross-country
    // transfer must actually MOVE FIFO layers (deduct source-country batches,
    // create a destination-country batch with FX-revalued cost) so each country's
    // COGS stays coherent. Same-country transfers stay shelf-only (unchanged).
    const fromCurrency = await this.resolveLocationCurrency(fromLocationId, tx);
    const toCurrency = await this.resolveLocationCurrency(toLocationId, tx);
    const isCrossCountry = fromCurrency !== toCurrency;

    // Cost the moved units against the SOURCE country's FIFO pool.
    const transferCostTotal = await this.computeFifoLandedCostForQuantityInTx(
      tx,
      line.productId,
      line.quantity,
      fromCurrency,
    );

    const transferRows = await tx
      .insert(schema.stockTransfers)
      .values({
        productId: line.productId,
        quantitySent: line.quantity,
        // Source-authority fast-path: auto-receive with full quantity.
        quantityReceived: requiresApproval ? null : line.quantity,
        fromLocationId,
        toLocationId,
        transferStatus: requiresApproval ? 'PENDING' : 'RECEIVED',
        transferCost: transferCostTotal > 0 ? sql`${transferCostTotal}::numeric` : null,
        verifiedAt: requiresApproval ? null : now,
        initiatedBy: actor.id,
      })
      .returning();

    const newTransfer = transferRows[0];
    if (!newTransfer) {
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create transfer' });
    }

    // Fast-path (source-authority initiator): deduct source, add to destination,
    // and write both movement rows inside the same transaction so the transfer
    // lands as RECEIVED in one step — no separate approve/verify needed.
    if (!requiresApproval) {
      // Deduct source stock
      if (sourceLevel[0]) {
        await tx
          .update(schema.inventoryLevels)
          .set({
            stockCount: sql`${schema.inventoryLevels.stockCount} - ${line.quantity}`,
            updatedAt: now,
          })
          .where(eq(schema.inventoryLevels.id, sourceLevel[0].id));
      }
      await tx.insert(schema.stockMovements).values({
        productId: line.productId,
        movementType: 'TRANSFER_OUT',
        quantity: line.quantity,
        fromLocationId,
        toLocationId,
        referenceId: newTransfer.id,
        actorId: actor.id,
      });

      // Add stock to destination — atomic upsert on (product_id, location_id)
      await this.creditShelfStockInTx(tx, line.productId, toLocationId, line.quantity);

      // Multi-country FIFO handoff (fast-path). Cross-country only: move the FIFO
      // cost layer, not just the shelf count.
      if (isCrossCountry) {
        await this.moveFifoLayersAcrossCountryInTx(
          tx,
          line.productId,
          line.quantity,
          fromCurrency,
          toCurrency,
        );
      }

      // Log TRANSFER_IN movement
      await tx.insert(schema.stockMovements).values({
        productId: line.productId,
        movementType: 'TRANSFER_IN',
        quantity: line.quantity,
        fromLocationId,
        toLocationId,
        referenceId: newTransfer.id,
        actorId: actor.id,
        reason: isCrossCountry ? `Cross-country transfer ${fromCurrency}→${toCurrency}` : undefined,
      });

      // Write settlement outcome row
      await tx.insert(schema.stockTransferOutcomes).values({
        transferId: newTransfer.id,
        status: 'APPROVED',
        quantity: line.quantity,
        recordedBy: actor.id,
      });
    }

    return {
      transfer: newTransfer,
      requiresApproval,
      sourceProviderKind: sourceInfo.providerKind,
      sourceLocationName: sourceInfo.locationName,
    };
  }

  /**
   * Post-commit side effects for one created transfer line: socket events plus,
   * for approval-gated transfers, the source-authority notification fan-out, or
   * for fast-path transfers the low-stock check. Best-effort — never throws.
   */
  private async emitTransferSideEffects(
    result: TransferLineResult,
    line: { productId: string; quantity: number },
    fromLocationId: string,
    toLocationId: string,
    actor: SessionUser,
  ): Promise<void> {
    if (result.requiresApproval) {
      this.events.emitToRoom('inventory', 'transfer:pending_approval', {
        transferId: result.transfer.id,
        productId: line.productId,
      });

      // Fan out to the source-authority pool. Best-effort, non-blocking.
      try {
        const [productRow] = await this.db
          .select({ name: schema.products.name })
          .from(schema.products)
          .where(eq(schema.products.id, line.productId))
          .limit(1);
        const productName = productRow?.name ?? 'product';
        const payload = {
          type: 'inventory:transfer_pending_approval' as const,
          title: 'Transfer awaiting your approval',
          body: `${actor.name ?? 'Someone'} initiated a transfer of ${line.quantity} × ${productName} out of ${result.sourceLocationName}. Approve before stock leaves.`,
          data: {
            transferId: result.transfer.id,
            productId: line.productId,
            quantity: line.quantity,
            fromLocationId,
            toLocationId,
            initiatedBy: actor.id,
          },
        };
        for (const role of this.getSourceAuthorityRolesForNotification(result.sourceProviderKind)) {
          this.notifications.enqueueCreateForRole(role, payload);
        }
      } catch {
        // Notifications are best-effort.
      }
    } else {
      this.events.emitToRoom('inventory', 'transfer:created', {
        transferId: result.transfer.id,
        productId: line.productId,
        completed: true,
      });
      this.scheduleLowStockCheck(line.productId, fromLocationId);
      this.scheduleLowStockCheck(line.productId, toLocationId);
    }
  }

  /**
   * Source-authority approves a PENDING transfer. This is when source stock
   * actually deducts and the TRANSFER_OUT movement row is written.
   *
   * Re-checks availability inside the transaction — the picture can change
   * between initiate and approve (other allocations, other approvals against
   * the same source). If the source no longer has the requested quantity, the
   * approver gets the same BAD_REQUEST shape as `initiateTransfer`.
   */
  async approveTransfer(input: ApproveTransferInput, actor: SessionUser, groupId?: string | null) {
    const now = new Date();
    const result = await withActor(this.db, actor, async (tx) => {
      // FOR UPDATE: two concurrent approvals both reading PENDING would each
      // deduct the source and credit the destination. The row lock serialises
      // them; the loser re-reads a RECEIVED status and rejects.
      const rows = await tx
        .select()
        .from(schema.stockTransfers)
        .where(eq(schema.stockTransfers.id, input.transferId))
        .for('update')
        .limit(1);
      const transfer = rows[0];
      if (!transfer) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Transfer not found' });
      }
      await this.assertProductInCompany(transfer.productId, groupId);
      if (transfer.transferStatus !== 'PENDING') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Cannot approve a transfer in status ${transfer.transferStatus}`,
        });
      }

      const sourceInfo = await this.getSourceLocationInfo(tx, transfer.fromLocationId);
      if (!this.canApproveSourceTransfer(actor, sourceInfo.providerKind)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You are not authorised to approve transfers from this source location',
        });
      }

      const sourceLevel = await tx
        .select()
        .from(schema.inventoryLevels)
        .where(
          and(
            eq(schema.inventoryLevels.productId, transfer.productId),
            eq(schema.inventoryLevels.locationId, transfer.fromLocationId),
          ),
        )
        .for('update')
        .limit(1);
      const available = (sourceLevel[0]?.stockCount ?? 0) - (sourceLevel[0]?.reservedCount ?? 0);
      if (available < transfer.quantitySent) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Insufficient stock at source. Available: ${available}, Requested: ${transfer.quantitySent}`,
        });
      }

      // Deduct source, add to destination, flip to RECEIVED in one tx.
      if (sourceLevel[0]) {
        await tx
          .update(schema.inventoryLevels)
          .set({
            stockCount: sql`${schema.inventoryLevels.stockCount} - ${transfer.quantitySent}`,
            updatedAt: now,
          })
          .where(eq(schema.inventoryLevels.id, sourceLevel[0].id));
      }
      await tx
        .update(schema.stockTransfers)
        .set({
          transferStatus: 'RECEIVED',
          quantityReceived: transfer.quantitySent,
          approvedBy: actor.id,
          approvedAt: now,
          verifiedAt: now,
        })
        .where(eq(schema.stockTransfers.id, transfer.id));
      await tx.insert(schema.stockMovements).values({
        productId: transfer.productId,
        movementType: 'TRANSFER_OUT',
        quantity: transfer.quantitySent,
        fromLocationId: transfer.fromLocationId,
        toLocationId: transfer.toLocationId,
        referenceId: transfer.id,
        actorId: actor.id,
      });

      // Add stock to destination — atomic upsert on (product_id, location_id)
      await this.creditShelfStockInTx(tx, transfer.productId, transfer.toLocationId, transfer.quantitySent);

      // Multi-country FIFO handoff (approval path). Cross-country only.
      const approveFromCurrency = await this.resolveLocationCurrency(transfer.fromLocationId, tx);
      const approveToCurrency = await this.resolveLocationCurrency(transfer.toLocationId, tx);
      const approveCrossCountry = approveFromCurrency !== approveToCurrency;
      if (approveCrossCountry) {
        await this.moveFifoLayersAcrossCountryInTx(
          tx,
          transfer.productId,
          transfer.quantitySent,
          approveFromCurrency,
          approveToCurrency,
        );
      }

      // TRANSFER_IN movement
      await tx.insert(schema.stockMovements).values({
        productId: transfer.productId,
        movementType: 'TRANSFER_IN',
        quantity: transfer.quantitySent,
        fromLocationId: transfer.fromLocationId,
        toLocationId: transfer.toLocationId,
        referenceId: transfer.id,
        actorId: actor.id,
        reason: approveCrossCountry
          ? `Cross-country transfer ${approveFromCurrency}→${approveToCurrency}`
          : undefined,
      });

      // Settlement outcome
      await tx.insert(schema.stockTransferOutcomes).values({
        transferId: transfer.id,
        status: 'APPROVED',
        quantity: transfer.quantitySent,
        recordedBy: actor.id,
      });

      return { transfer, sourceLocationName: sourceInfo.locationName };
    });

    this.events.emitToRoom('inventory', 'transfer:approved', {
      transferId: result.transfer.id,
      productId: result.transfer.productId,
    });
    this.scheduleLowStockCheck(result.transfer.productId, result.transfer.fromLocationId);

    if (result.transfer.initiatedBy) {
      try {
        const [productRow] = await this.db
          .select({ name: schema.products.name })
          .from(schema.products)
          .where(eq(schema.products.id, result.transfer.productId))
          .limit(1);
        const productName = productRow?.name ?? 'product';
        this.notifications.enqueueCreate({
          userId: result.transfer.initiatedBy,
          type: 'inventory:transfer_approved',
          title: 'Transfer approved',
          body: `${actor.name ?? 'A source manager'} approved your transfer of ${result.transfer.quantitySent} × ${productName} out of ${result.sourceLocationName}. Stock has been received at destination.`,
          data: {
            transferId: result.transfer.id,
            productId: result.transfer.productId,
            approvedBy: actor.id,
          },
        });
      } catch {
        // Notifications are best-effort.
      }
    }

    return { success: true };
  }

  /**
   * Source-authority rejects a PENDING transfer. Pure status flip — no inventory
   * side effects, since nothing was deducted at initiate. The original initiator
   * gets a notification with the rejection reason.
   */
  async rejectTransfer(input: RejectTransferInput, actor: SessionUser, groupId?: string | null) {
    const reason = input.reason.trim();
    if (reason.length < 10) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Rejection reason must be at least 10 characters',
      });
    }

    const now = new Date();
    const result = await withActor(this.db, actor, async (tx) => {
      // FOR UPDATE: serialise against a concurrent approve of the same row.
      const rows = await tx
        .select()
        .from(schema.stockTransfers)
        .where(eq(schema.stockTransfers.id, input.transferId))
        .for('update')
        .limit(1);
      const transfer = rows[0];
      if (!transfer) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Transfer not found' });
      }
      await this.assertProductInCompany(transfer.productId, groupId);
      if (transfer.transferStatus !== 'PENDING') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Cannot reject a transfer in status ${transfer.transferStatus}`,
        });
      }

      const sourceInfo = await this.getSourceLocationInfo(tx, transfer.fromLocationId);
      if (!this.canApproveSourceTransfer(actor, sourceInfo.providerKind)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You are not authorised to reject transfers from this source location',
        });
      }

      await tx
        .update(schema.stockTransfers)
        .set({
          transferStatus: 'REJECTED',
          rejectedBy: actor.id,
          rejectedAt: now,
          rejectionReason: reason,
        })
        .where(eq(schema.stockTransfers.id, transfer.id));

      return { transfer };
    });

    this.events.emitToRoom('inventory', 'transfer:rejected', {
      transferId: result.transfer.id,
      productId: result.transfer.productId,
    });

    if (result.transfer.initiatedBy) {
      try {
        const [productRow] = await this.db
          .select({ name: schema.products.name })
          .from(schema.products)
          .where(eq(schema.products.id, result.transfer.productId))
          .limit(1);
        const productName = productRow?.name ?? 'product';
        this.notifications.enqueueCreate({
          userId: result.transfer.initiatedBy,
          type: 'inventory:transfer_rejected',
          title: 'Transfer rejected',
          body: `${actor.name ?? 'The source manager'} rejected your transfer of ${result.transfer.quantitySent} × ${productName}. Reason: ${reason}`,
          data: {
            transferId: result.transfer.id,
            productId: result.transfer.productId,
            rejectedBy: actor.id,
            rejectionReason: reason,
          },
        });
      } catch {
        // Notifications are best-effort.
      }
    }

    return { success: true };
  }

  /**
   * 3PL manager verifies receipt of a transfer.
   * If received < sent, auto-generates a Shrinkage Alert.
   */
  async verifyTransfer(input: VerifyTransferInput, actor: SessionUser, groupId?: string | null) {
   return withActor(this.db, actor, async (tx) => {
    // FOR UPDATE: two concurrent verifies both reading IN_TRANSIT would each
    // credit the destination. The lock serialises them; the loser re-reads
    // RECEIVED/DISPUTED and rejects.
    const transferRows = await tx
      .select()
      .from(schema.stockTransfers)
      .where(eq(schema.stockTransfers.id, input.transferId))
      .for('update')
      .limit(1);

    const transfer = transferRows[0];
    if (!transfer) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Transfer not found' });
    }
    await this.assertProductInCompany(transfer.productId, groupId);

    // Destination authority: a 3PL manager can only verify transfers destined
    // for their own warehouse. Warehouse-side roles (Stock Manager, HoL,
    // admin-class) verify on behalf of off-platform 3PLs.
    if (actor.role === 'TPL_MANAGER' && transfer.toLocationId !== actor.logisticsLocationId) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You can only verify transfers destined for your own location.',
      });
    }

    if (transfer.transferStatus !== 'IN_TRANSIT') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Transfer is ${transfer.transferStatus}, cannot verify`,
      });
    }

    if (input.quantityReceived > transfer.quantitySent) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Cannot receive more than was sent. Sent: ${transfer.quantitySent}, Claimed: ${input.quantityReceived}`,
      });
    }

    const hasShrinkage = input.quantityReceived < transfer.quantitySent;

    const approvedQuantity = Math.max(0, input.quantityReceived);
    const disputedQuantity = Math.max(0, transfer.quantitySent - approvedQuantity);

    // Update transfer record
    await tx
      .update(schema.stockTransfers)
      .set({
        quantityReceived: approvedQuantity,
        transferStatus: hasShrinkage ? 'DISPUTED' : 'RECEIVED',
        shrinkageReason: input.shrinkageReason ?? null,
        receiverNotes: input.receiverNotes ?? null,
        verifiedAt: new Date(),
      })
      .where(eq(schema.stockTransfers.id, input.transferId));

    const outcomeRows: Array<{
      transferId: string;
      status: 'APPROVED' | 'DISPUTED';
      quantity: number;
      reason?: string | null;
      recordedBy: string;
    }> = [];
    if (approvedQuantity > 0) {
      outcomeRows.push({
        transferId: transfer.id,
        status: 'APPROVED',
        quantity: approvedQuantity,
        recordedBy: actor.id,
      });
    }
    if (disputedQuantity > 0) {
      outcomeRows.push({
        transferId: transfer.id,
        status: 'DISPUTED',
        quantity: disputedQuantity,
        reason: input.shrinkageReason ?? null,
        recordedBy: actor.id,
      });
    }
    if (outcomeRows.length > 0) {
      await tx.insert(schema.stockTransferOutcomes).values(outcomeRows);
    }

    // Shrinkage alert: notify SuperAdmin and Head of Logistics
    if (hasShrinkage) {
      const shortage = transfer.quantitySent - input.quantityReceived;
      // Company-group of the destination's provider — stamped so the feed's
      // group-isolation filter scopes the alert to the right company.
      const [destProvider] = await tx
        .select({ groupId: schema.logisticsProviders.groupId })
        .from(schema.logisticsLocations)
        .innerJoin(
          schema.logisticsProviders,
          eq(schema.logisticsProviders.id, schema.logisticsLocations.providerId),
        )
        .where(eq(schema.logisticsLocations.id, transfer.toLocationId))
        .limit(1);
      const groupId = destProvider?.groupId ?? null;
      const shrinkageData = { transferId: transfer.id, productId: transfer.productId, shortage, groupId };
      this.notifications.enqueueCreateForRole('SUPER_ADMIN', {
        type: 'logistics:shrinkage',
        title: 'Stock shrinkage alert',
        body: `Transfer received with shortage: ${shortage} unit(s) missing. Requires investigation.`,
        data: shrinkageData,
      });
      this.notifications.enqueueCreateForRole('HEAD_OF_LOGISTICS', {
        type: 'logistics:shrinkage',
        title: 'Stock shrinkage alert',
        body: `Transfer received with shortage: ${shortage} unit(s) missing. Requires investigation.`,
        data: shrinkageData,
      });
    }

    // Add stock to destination location — atomic upsert on (product_id, location_id)
    if (approvedQuantity > 0) {
      await this.creditShelfStockInTx(tx, transfer.productId, transfer.toLocationId, approvedQuantity);

      // Log movement: IN to destination
      await tx.insert(schema.stockMovements).values({
        productId: transfer.productId,
        movementType: 'TRANSFER_IN',
        quantity: approvedQuantity,
        fromLocationId: transfer.fromLocationId,
        toLocationId: transfer.toLocationId,
        referenceId: transfer.id,
        actorId: actor.id,
      });
    }

    // If shrinkage, emit alert to CEO & Head of Logistics
    if (hasShrinkage) {
      const shrinkageQty = transfer.quantitySent - input.quantityReceived;
      this.events.emitToRoom('alerts', 'shrinkage:detected', {
        transferId: transfer.id,
        productId: transfer.productId,
        sent: transfer.quantitySent,
        received: approvedQuantity,
        shrinkage: shrinkageQty,
        reason: input.shrinkageReason,
      });
    }

    return { success: true, hasShrinkage };
   });
  }

  /**
   * Cancel a stock transfer that was created in error.
   *
   * Adds the originally-sent quantity back to the source location, deducts the
   * received quantity from the destination, and flips the transfer row to
   * CANCELLED. Also writes two reversal movements (RETURN out of destination,
   * INTAKE-style return into source) so the audit trail explains the swing.
   *
   * Hard rules:
   *  - The transfer must not already be CANCELLED.
   *  - Destination must currently have at least the received quantity available
   *    (`stockCount - reservedCount`). If not, units have been allocated/shipped
   *    and cancelling would break inventory accounting — the user must do a
   *    Stock Adjustment instead.
   */
  async cancelTransfer(input: { transferId: string; reason?: string | null }, actor: SessionUser, groupId?: string | null) {
    return withActorAndBranch(this.db, actor, async (tx) => {
      // FOR UPDATE: two concurrent cancels both reading RECEIVED would each
      // restore the source (and deduct the destination twice).
      const rows = await tx
        .select()
        .from(schema.stockTransfers)
        .where(eq(schema.stockTransfers.id, input.transferId))
        .for('update')
        .limit(1);
      const transfer = rows[0];
      if (!transfer) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Transfer not found' });
      }
      await this.assertProductInCompany(transfer.productId, groupId);
      if (transfer.transferStatus === 'CANCELLED') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Transfer is already cancelled' });
      }
      if (transfer.transferStatus === 'REJECTED') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Transfer is already rejected' });
      }

      // PENDING transfers never deducted source stock — cancelling is a pure
      // status flip. No movement rows, no inventory changes.
      if (transfer.transferStatus === 'PENDING') {
        await tx
          .update(schema.stockTransfers)
          .set({
            transferStatus: 'CANCELLED',
            shrinkageReason: input.reason?.trim() ? input.reason.trim() : transfer.shrinkageReason,
          })
          .where(eq(schema.stockTransfers.id, input.transferId));

        this.events.emitToRoom('inventory', 'transfer:cancelled', {
          transferId: transfer.id,
          productId: transfer.productId,
        });
        return { success: true };
      }

      const receivedQty = transfer.quantityReceived ?? 0;
      const sentQty = transfer.quantitySent;
      // NULL quantityReceived = never verified (destination was never credited,
      // restore the full sent quantity to source). 0 = VERIFIED as zero received
      // (total shrinkage): those units are physically lost and must NOT be
      // recreated at the source on cancel.
      const wasVerified = transfer.quantityReceived !== null;

      // Refuse if destination can't give the units back. We use available
      // (stock - reserved) to avoid yanking units that are already on a CS-
      // confirmed order. FOR UPDATE so a concurrent confirm can't reserve the
      // same units between this check and the deduction below.
      if (receivedQty > 0) {
        const destRows = await tx
          .select()
          .from(schema.inventoryLevels)
          .where(
            and(
              eq(schema.inventoryLevels.productId, transfer.productId),
              eq(schema.inventoryLevels.locationId, transfer.toLocationId),
            ),
          )
          .for('update')
          .limit(1);
        const dest = destRows[0];
        const destAvailable = (dest?.stockCount ?? 0) - (dest?.reservedCount ?? 0);
        if (!dest || destAvailable < receivedQty) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `Cannot cancel. Destination only has ${Math.max(0, destAvailable)} unit(s) free, but ${receivedQty} were sent there. Use a Stock Adjustment instead.`,
          });
        }
      }

      const now = new Date();

      // 1. Deduct from destination (reverse the credit)
      if (receivedQty > 0) {
        await tx
          .update(schema.inventoryLevels)
          .set({
            stockCount: sql`${schema.inventoryLevels.stockCount} - ${receivedQty}`,
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.inventoryLevels.productId, transfer.productId),
              eq(schema.inventoryLevels.locationId, transfer.toLocationId),
            ),
          );
        await tx.insert(schema.stockMovements).values({
          productId: transfer.productId,
          movementType: 'TRANSFER_OUT',
          quantity: receivedQty,
          fromLocationId: transfer.toLocationId,
          toLocationId: transfer.fromLocationId,
          referenceId: transfer.id,
          reason: input.reason
            ? `Transfer cancelled: ${input.reason}`
            : 'Transfer cancelled',
          actorId: actor.id,
        });
      }

      // 2. Add back to source. If the transfer had shrinkage (received < sent),
      // only restore receivedQty — the shrinkage units are a real loss and must
      // not be re-created. For unverified transfers (quantityReceived NULL),
      // restore the full sentQty since nothing was credited to destination.
      // A transfer VERIFIED with 0 received (total loss) restores nothing.
      const restoreToSource = wasVerified ? receivedQty : sentQty;
      if (restoreToSource > 0) {
        await this.creditShelfStockInTx(tx, transfer.productId, transfer.fromLocationId, restoreToSource);
        await tx.insert(schema.stockMovements).values({
          productId: transfer.productId,
          movementType: 'TRANSFER_IN',
          quantity: restoreToSource,
          fromLocationId: transfer.toLocationId,
          toLocationId: transfer.fromLocationId,
          referenceId: transfer.id,
          reason: input.reason
            ? `Transfer cancelled: ${input.reason}`
            : 'Transfer cancelled',
          actorId: actor.id,
        });
      }

      // 3. Mark the transfer row CANCELLED. We tuck the cancellation reason
      // into shrinkage_reason since stock_transfers doesn't have a dedicated
      // field — UI labels it correctly based on transferStatus.
      await tx
        .update(schema.stockTransfers)
        .set({
          transferStatus: 'CANCELLED',
          shrinkageReason: input.reason?.trim() ? input.reason.trim() : transfer.shrinkageReason,
        })
        .where(eq(schema.stockTransfers.id, input.transferId));

      this.events.emitToRoom('inventory', 'transfer:cancelled', {
        transferId: transfer.id,
        productId: transfer.productId,
      });

      return { success: true };
    });
  }

  // ============================================
  // Stock Adjustment — Manual Correction
  // ============================================

  async adjust(input: StockAdjustmentInput, actor: SessionUser, groupId?: string | null) {
    await this.assertProductInCompany(input.productId, groupId);
    return withActor(this.db, actor, async (tx) => {
      // Atomic relative update with the floor guard in the WHERE clause. The
      // old shape (unlocked read, absolute write) silently overwrote any
      // concurrent delivery/transfer that landed between read and write.
      const updated = await tx
        .update(schema.inventoryLevels)
        .set({
          stockCount: sql`${schema.inventoryLevels.stockCount} + ${input.adjustmentQuantity}`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.inventoryLevels.productId, input.productId),
            eq(schema.inventoryLevels.locationId, input.locationId),
            sql`${schema.inventoryLevels.stockCount} + ${input.adjustmentQuantity} >= 0`,
          ),
        )
        .returning({ stockCount: schema.inventoryLevels.stockCount });

      const newCount = updated[0]?.stockCount;
      if (newCount === undefined) {
        const existing = await tx
          .select({ stockCount: schema.inventoryLevels.stockCount })
          .from(schema.inventoryLevels)
          .where(
            and(
              eq(schema.inventoryLevels.productId, input.productId),
              eq(schema.inventoryLevels.locationId, input.locationId),
            ),
          )
          .limit(1);
        if (!existing[0]) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'No inventory record found for this product at this location',
          });
        }
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Adjustment would result in negative stock (current: ${existing[0].stockCount})`,
        });
      }

      await tx.insert(schema.stockMovements).values({
        productId: input.productId,
        movementType: 'ADJUSTMENT',
        quantity: input.adjustmentQuantity,
        fromLocationId: input.adjustmentQuantity < 0 ? input.locationId : undefined,
        toLocationId: input.adjustmentQuantity > 0 ? input.locationId : undefined,
        reason: input.reason,
        actorId: actor.id,
      });

      return { stockCount: newCount };
    }).then((result) => {
      if (input.adjustmentQuantity < 0) {
        this.scheduleLowStockCheck(input.productId, input.locationId);
      }
      return result;
    });
  }

  // ============================================
  // Queries
  // ============================================

  /**
   * Get inventory levels with optional product/location filters.
   * Applies the virtual buffer for sales-facing queries.
   */
  /**
   * Parse JSON aggregation payloads from `json_agg` — driver may return object or string.
   */
  private parseShipmentLayersPayload(raw: unknown): Array<{ id: string; referenceLabel: string }> {
    if (raw == null) return [];
    if (Array.isArray(raw)) {
      return raw.filter(
        (x): x is { id: string; referenceLabel: string } =>
          typeof x === 'object' &&
          x !== null &&
          'id' in x &&
          'referenceLabel' in x &&
          typeof (x as { id: unknown }).id === 'string' &&
          typeof (x as { referenceLabel: unknown }).referenceLabel === 'string',
      );
    }
    if (typeof raw === 'string') {
      try {
        const v = JSON.parse(raw) as unknown;
        return this.parseShipmentLayersPayload(v);
      } catch {
        return [];
      }
    }
    return [];
  }

  /**
   * Annotate paginated `inventory_levels` rows with active FIFO shipment refs + manual-intake flag.
   */
  private async enrichLevelsWithShipmentLayers<
    T extends {
      id: string;
      productId: string;
      locationId: string;
      stockCount: number;
      reservedCount: number;
      status: string;
      batchId: string | null;
      updatedAt: Date;
    },
  >(levels: T[]): Promise<
    Array<
      T & {
        shipmentLayers: Array<{ id: string; referenceLabel: string }>;
        hasManualFifoRemaining: boolean;
      }
    >
  > {
    if (levels.length === 0) return [];

    const ids = levels.map((l) => l.id);
    const metaRows = await this.db
      .select({
        id: schema.inventoryLevels.id,
        // Correlated subquery: the body references the outer `inventory_levels`
        // row's product_id / location_id. Drizzle's column-template
        // interpolation generates a bare `product_id` / `location_id`
        // identifier without a table qualifier, which collides with
        // `stock_batches.product_id` and `stock_movements.to_location_id` etc.
        // inside this subquery (Postgres errors with "column reference is
        // ambiguous"). Use the literal table-qualified identifier instead.
        shipmentLayers: sql<unknown>`COALESCE(
          (
            SELECT json_agg(
              json_build_object(
                'id', x.id,
                'referenceLabel',
                  'SHIP-' ||
                  EXTRACT(YEAR FROM x.created_at AT TIME ZONE 'UTC')::int::text ||
                  '-' ||
                  LPAD(x.reference_number::text, 4, '0')
              )
              ORDER BY x.reference_number
            )
            FROM (
              SELECT DISTINCT ship.id, ship.reference_number, ship.created_at
              FROM stock_batches sb
              INNER JOIN shipment_lines sl ON sl.batch_id = sb.id
              INNER JOIN shipments ship ON ship.id = sl.shipment_id
              WHERE sb.product_id = inventory_levels.product_id
                AND sb.remaining_quantity > 0
                AND ship.destination_location_id = inventory_levels.location_id
            ) x
          ),
          '[]'::json
        )`,
        hasManualFifoRemaining: sql<boolean>`EXISTS (
          SELECT 1
          FROM stock_batches sb
          INNER JOIN stock_movements sm
            ON sm.reference_id = sb.id
           AND sm.movement_type = 'INTAKE'
           AND sm.to_location_id = inventory_levels.location_id
           AND sm.product_id = inventory_levels.product_id
          WHERE sb.remaining_quantity > 0
            AND NOT EXISTS (SELECT 1 FROM shipment_lines sl WHERE sl.batch_id = sb.id)
        )`,
      })
      .from(schema.inventoryLevels)
      .where(inArray(schema.inventoryLevels.id, ids));

    const byId = new Map(metaRows.map((r) => [r.id, r]));

    return levels.map((level) => {
      const meta = byId.get(level.id);
      return {
        ...level,
        shipmentLayers: this.parseShipmentLayersPayload(meta?.shipmentLayers),
        hasManualFifoRemaining: Boolean(meta?.hasManualFifoRemaining),
      };
    });
  }

  async listLevels(
    input: ListInventoryInput,
    groupId?: string | null,
    effectiveBranchIds?: string[] | null,
    effectiveCurrencyCodes?: string[] | null,
  ) {
    const conditions = [];

    // Multi-country: inventory_levels has no currency column (derived via
    // location → provider). Scope to the active country by restricting to
    // locations whose provider is in one of the allowed currencies. No-op for
    // view_all (effectiveCurrencyCodes null / empty).
    if (effectiveCurrencyCodes && effectiveCurrencyCodes.length > 0) {
      const curClause = sql.join(
        effectiveCurrencyCodes.map((c) => sql`${c.toUpperCase()}`),
        sql`, `,
      );
      conditions.push(
        sql`${schema.inventoryLevels.locationId} IN (
          SELECT ll.id FROM logistics_locations ll
          JOIN logistics_providers lp ON lp.id = ll.provider_id
          WHERE UPPER(lp.currency_code) IN (${curClause})
        )`,
      );
    }

    if (input.productId) {
      conditions.push(eq(schema.inventoryLevels.productId, input.productId));
    }
    if (input.locationId) {
      conditions.push(eq(schema.inventoryLevels.locationId, input.locationId));
    }
    if (input.providerId) {
      conditions.push(
        sql`${schema.inventoryLevels.locationId} IN (
          SELECT ll.id FROM logistics_locations ll
          WHERE ll.provider_id = ${input.providerId}
        )`,
      );
    }
    // Company-group isolation: only show inventory at locations belonging to providers in this group
    if (groupId) {
      conditions.push(
        sql`${schema.inventoryLevels.locationId} IN (
          SELECT ll.id FROM logistics_locations ll
          JOIN logistics_providers lp ON lp.id = ll.provider_id
          WHERE lp.group_id = ${groupId}
        )`,
      );
    }
    // Branch-scope isolation via effectiveBranchIds
    if (effectiveBranchIds) {
      if (effectiveBranchIds.length === 0) {
        conditions.push(sql`false`);
      } else {
        const inClause = sql.join(effectiveBranchIds.map(id => sql`${id}`), sql`, `);
        conditions.push(
          sql`${schema.inventoryLevels.locationId} IN (
            SELECT ll.id FROM logistics_locations ll
            WHERE ll.branch_id IS NULL OR ll.branch_id IN (${inClause})
          )`,
        );
      }
    }
    if (input.shipmentId) {
      // Fully-qualify the outer-table refs with `inventory_levels.…` — both
      // `inventory_levels` and `stock_batches sb` carry `product_id` /
      // `location_id`, so a bare `product_id` in this EXISTS body resolves
      // ambiguously and Postgres errors with "column reference is ambiguous".
      conditions.push(
        sql`EXISTS (
          SELECT 1
          FROM stock_batches sb
          INNER JOIN shipment_lines sl ON sl.batch_id = sb.id
          INNER JOIN shipments sh ON sh.id = sl.shipment_id
          WHERE sh.id = ${input.shipmentId}::uuid
            AND sb.product_id = inventory_levels.product_id
            AND inventory_levels.location_id = sh.destination_location_id
            AND sb.remaining_quantity > 0
        )`,
      );
    }
    if (input.search) {
      // Substring match against the product name. Subquery keeps the outer query simple
      // (no JOIN rewrite) while still letting Postgres use the products(name) index.
      conditions.push(
        sql`${schema.inventoryLevels.productId} IN (SELECT id FROM products WHERE name ILIKE ${'%' + input.search + '%'})`,
      );
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = (input.page - 1) * input.limit;

    // Build ORDER BY based on sortBy + sortOrder. `available` sorts by (stock_count - reserved_count)
    // so low-stock SKUs surface naturally when viewing "lowest available first".
    const direction = input.sortOrder === 'asc' ? asc : desc;
    const orderBy =
      input.sortBy === 'available'
        ? input.sortOrder === 'asc'
          ? sql`(${schema.inventoryLevels.stockCount} - ${schema.inventoryLevels.reservedCount}) ASC`
          : sql`(${schema.inventoryLevels.stockCount} - ${schema.inventoryLevels.reservedCount}) DESC`
        : direction(schema.inventoryLevels.updatedAt);

    // Units delivered to customers — sum of DELIVERY stock-movement quantities
    // (stored negative; ABS gives units shipped out). Scoped to the same
    // product/location filters as the level sums so the overview strip stays
    // internally consistent. `stock_movements` has no shipment/search linkage,
    // so those filters don't narrow this figure.
    const deliveredConditions = [eq(schema.stockMovements.movementType, 'DELIVERY')];
    if (input.productId) {
      deliveredConditions.push(eq(schema.stockMovements.productId, input.productId));
    }
    if (input.locationId) {
      deliveredConditions.push(eq(schema.stockMovements.fromLocationId, input.locationId));
    }

    // "Show every location even at zero inventory" — only when a product is the
    // sole narrowing filter (no shipment / location filter). Bounded by the
    // active-location count, so we fetch all rows and paginate in memory.
    const expandAllLocations =
      !!input.productId && !input.shipmentId && !input.locationId;

    // Explicit column projection (was `select()`): keeps synthetic zero rows
    // trivial to construct and avoids over-fetching temporal/JSON columns.
    const levelsQuery = this.db
      .select({
        id: schema.inventoryLevels.id,
        productId: schema.inventoryLevels.productId,
        locationId: schema.inventoryLevels.locationId,
        batchId: schema.inventoryLevels.batchId,
        stockCount: schema.inventoryLevels.stockCount,
        reservedCount: schema.inventoryLevels.reservedCount,
        status: schema.inventoryLevels.status,
        updatedAt: schema.inventoryLevels.updatedAt,
      })
      .from(schema.inventoryLevels)
      .where(whereClause)
      .orderBy(orderBy);

    // Must be computed before Promise.all so the levels query knows whether to skip LIMIT/OFFSET.
    const shouldExpandLocations = expandAllLocations || (!input.productId && !input.shipmentId && !input.search && !input.locationId);

    const [levelsRaw, totalRows, sumsRows, deliveredRows, activeLocations, globalThreshold] =
      await Promise.all([
        shouldExpandLocations ? levelsQuery : levelsQuery.limit(input.limit).offset(offset),
        this.db
          .select({ count: count() })
          .from(schema.inventoryLevels)
          .where(whereClause),
        this.db
          .select({
            totalStock: sql<number>`COALESCE(SUM(${schema.inventoryLevels.stockCount}), 0)`.mapWith(
              Number,
            ),
            totalReserved: sql<number>`COALESCE(SUM(${schema.inventoryLevels.reservedCount}), 0)`.mapWith(
              Number,
            ),
            totalLocations: sql<number>`COUNT(DISTINCT ${schema.inventoryLevels.locationId})`.mapWith(
              Number,
            ),
          })
          .from(schema.inventoryLevels)
          .where(whereClause),
        this.db
          .select({
            totalDelivered: sql<number>`COALESCE(SUM(ABS(${schema.stockMovements.quantity})), 0)`.mapWith(
              Number,
            ),
          })
          .from(schema.stockMovements)
          .where(and(...deliveredConditions)),
        // Active locations + their per-location threshold overrides — drives the
        // effective-threshold annotation and the all-locations expansion.
        (async () => {
          const hasLocCol = await this.locationThresholdColExists();
          return this.db
            .select({
              id: schema.logisticsLocations.id,
              ...(hasLocCol ? { lowStockThreshold: schema.logisticsLocations.lowStockThreshold } : {}),
            })
            .from(schema.logisticsLocations)
            .where(
              and(
                eq(schema.logisticsLocations.status, 'ACTIVE'),
                // Company scope (via provider group), same as listLocationThresholds.
                // These rows feed the zero-stock expansion below, so unscoped they
                // listed every company's locations on a single-product view.
                groupId
                  ? sql`${schema.logisticsLocations.providerId} IN (
                      SELECT lp.id FROM logistics_providers lp WHERE lp.group_id = ${groupId}
                    )`
                  : undefined,
              ),
            );
        })(),
        this.getGlobalLowStockThreshold(groupId),
      ]);

    const thresholdByLocation = new Map(
      activeLocations.map((l) => [l.id, (l as { lowStockThreshold?: number | null }).lowStockThreshold ?? null]),
    );

    type RawLevel = (typeof levelsRaw)[number];
    let workingRaw: RawLevel[] = levelsRaw;

    // Inject synthetic zero-rows for locations with no inventory when
    // filtering by a single product — show every location (even those
    // that never stocked the product) so stock gaps are visible.
    if (shouldExpandLocations) {
      const now = new Date();

      if (expandAllLocations && input.productId) {
        const byLocation = new Map(levelsRaw.map((l) => [l.locationId, l]));
        workingRaw = activeLocations.map((loc): RawLevel => {
          const real = byLocation.get(loc.id);
          if (real) return real;
          return {
            id: `zero:${input.productId}:${loc.id}`,
            productId: input.productId!,
            locationId: loc.id,
            batchId: null,
            stockCount: 0,
            reservedCount: 0,
            status: 'AVAILABLE',
            updatedAt: now,
          };
        });
      }

      // Re-apply the requested sort across the merged (real + synthetic) set.
      workingRaw.sort((a, b) => {
        if (input.sortBy === 'available') {
          const av = a.stockCount - a.reservedCount;
          const bv = b.stockCount - b.reservedCount;
          return input.sortOrder === 'asc' ? av - bv : bv - av;
        }
        const at = a.updatedAt instanceof Date ? a.updatedAt.getTime() : 0;
        const bt = b.updatedAt instanceof Date ? b.updatedAt.getTime() : 0;
        return input.sortOrder === 'asc' ? at - bt : bt - at;
      });
    }

    const total = shouldExpandLocations ? workingRaw.length : (totalRows[0]?.count ?? 0);
    const pagedRaw = shouldExpandLocations
      ? workingRaw.slice(offset, offset + input.limit)
      : workingRaw;

    // Enrich only real rows — synthetic zero rows have no FIFO shipment layers.
    const realPaged = pagedRaw.filter((l) => !l.id.startsWith('zero:') && !l.id.startsWith('empty:'));
    const enrichedReal = await this.enrichLevelsWithShipmentLayers(realPaged);
    const enrichedById = new Map(enrichedReal.map((l) => [l.id, l]));

    const levels = pagedRaw.map((l) => {
      const enriched = enrichedById.get(l.id);
      const base = enriched ?? { ...l, shipmentLayers: [], hasManualFifoRemaining: false };
      const locationThreshold = thresholdByLocation.get(l.locationId) ?? null;
      return {
        ...base,
        locationLowStockThreshold: locationThreshold,
        effectiveLowStockThreshold: locationThreshold ?? globalThreshold,
      };
    });

    const sums = sumsRows[0];

    return {
      levels,
      totals: {
        totalStock: sums?.totalStock ?? 0,
        totalReserved: sums?.totalReserved ?? 0,
        totalDelivered: deliveredRows[0]?.totalDelivered ?? 0,
        totalLocations: sums?.totalLocations ?? 0,
      },
      pagination: {
        page: input.page,
        limit: input.limit,
        total,
        totalPages: Math.ceil(total / input.limit),
      },
    };
  }

  /**
   * Aggregated stock per (product, location) — no batches, no pagination.
   * Used by the transfer form to show "X units in stock" per location without
   * being affected by FIFO batch count × page-size limits.
   */
  async listLevelsSummary(groupId?: string | null, locationId?: string | null): Promise<
    Array<{
      productId: string;
      locationId: string;
      stockCount: number;
      reservedCount: number;
    }>
  > {
    const conditions: SQL[] = [];
    if (locationId) {
      conditions.push(eq(schema.inventoryLevels.locationId, locationId));
    }
    if (groupId) {
      conditions.push(
        sql`${schema.inventoryLevels.locationId} IN (
          SELECT ll.id FROM logistics_locations ll
          JOIN logistics_providers lp ON lp.id = ll.provider_id
          WHERE lp.group_id = ${groupId}
        )`,
      );
    }
    const query = this.db
      .select({
        productId: schema.inventoryLevels.productId,
        locationId: schema.inventoryLevels.locationId,
        stockCount:
          sql<number>`COALESCE(SUM(${schema.inventoryLevels.stockCount}), 0)`.mapWith(Number),
        reservedCount:
          sql<number>`COALESCE(SUM(${schema.inventoryLevels.reservedCount}), 0)`.mapWith(Number),
      })
      .from(schema.inventoryLevels)
      .groupBy(schema.inventoryLevels.productId, schema.inventoryLevels.locationId);
    const rows = conditions.length > 0
      ? await query.where(and(...conditions))
      : await query;
    return rows;
  }

  /**
   * Detail payload for a single inventory row by its inventory_levels.id.
   * Convenience wrapper around `levelDetail` that also resolves product/location names
   * so a full-page view only needs one round-trip.
   */
  async getLevelById(
    id: string,
    opts: { page?: number; limit?: number; startDate?: string; endDate?: string } = {},
    groupId?: string | null,
  ) {
    const groupFilter = groupId
      ? sql` AND loc.id IN (
          SELECT ll.id FROM logistics_locations ll
          JOIN logistics_providers lp ON lp.id = ll.provider_id
          WHERE lp.group_id = ${groupId}
        )`
      : sql``;
    const rows = await this.db.execute<{
      id: string;
      productId: string;
      productName: string | null;
      locationId: string;
      locationName: string | null;
      stockCount: number;
      reservedCount: number;
      status: string;
      updatedAt: Date;
    }>(sql`
      SELECT
        il.id,
        il.product_id          AS "productId",
        p.name                 AS "productName",
        il.location_id         AS "locationId",
        loc.name               AS "locationName",
        il.stock_count         AS "stockCount",
        il.reserved_count      AS "reservedCount",
        il.status::text        AS "status",
        il.updated_at          AS "updatedAt"
      FROM inventory_levels il
      LEFT JOIN products p ON p.id = il.product_id
      LEFT JOIN logistics_locations loc ON loc.id = il.location_id
      WHERE il.id = ${id}${groupFilter}
      LIMIT 1
    `);

    const level = rows[0];
    if (!level) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Inventory level not found' });
    }

    const detail = await this.levelDetail(level.productId, level.locationId, opts);

    return {
      level,
      batches: detail.batches,
      movements: detail.movements,
      total: detail.total,
      page: detail.page,
      limit: detail.limit,
      totalPages: detail.totalPages,
      inQty: detail.inQty,
      outQty: detail.outQty,
    };
  }

  /**
   * Detail view for a single (productId, locationId) inventory level.
   *
   * Returns:
   *  - `batches`: stock_batches that had an INTAKE at this location, newest first, with
   *    factoryCost / landingCost / totalLandedCost / quantity / remainingQuantity.
   *  - `movements`: the complete audit trail affecting stock at this location, newest first.
   *    Matches rows where `fromLocationId = X` OR `toLocationId = X` OR the row references
   *    an order whose `logisticsLocationId = X` (rescues historical DELIVERY / RETURN /
   *    WRITE_OFF rows that were written before location fields were stamped).
   */

  /**
   * COMPANY BOUNDARY for by-id stock mutations.
   *
   * Stock transfers carry no company of their own — they resolve through
   * products.group_id, the same chain levelDetail already uses on the read
   * side ("otherwise this endpoint leaks another company's FIFO cost layers").
   * The mutations never got that treatment, so approve/reject/verify/cancel
   * and adjust could act on another company's stock given a transfer UUID.
   *
   * A null groupId keeps the previous behaviour for org-wide callers.
   */
  private async assertProductInCompany(productId: string, groupId?: string | null): Promise<void> {
    if (!groupId) return;
    const [row] = await this.db
      .select({ groupId: schema.products.groupId })
      .from(schema.products)
      .where(eq(schema.products.id, productId))
      .limit(1);
    // NOT_FOUND rather than FORBIDDEN so the endpoint does not confirm the
    // record exists in another company.
    if (!row || (row.groupId ?? null) !== groupId) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Inventory record not found' });
    }
  }

  async levelDetail(
    productId: string,
    locationId: string,
    opts: { page?: number; limit?: number; startDate?: string; endDate?: string } | number = {},
    groupId?: string | null,
  ) {
    // Company isolation: when a group is selected, the product must belong to
    // it — otherwise this endpoint leaks another company's FIFO cost layers.
    if (groupId) {
      const [productRow] = await this.db
        .select({ groupId: schema.products.groupId })
        .from(schema.products)
        .where(eq(schema.products.id, productId))
        .limit(1);
      if (!productRow || productRow.groupId !== groupId) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Inventory record not found' });
      }
    }
    // Back-compat: callers passing a bare `limit` number still work.
    const normalized = typeof opts === 'number' ? { limit: opts } : opts;
    const limit = Math.max(1, Math.min(normalized.limit ?? 20, LIST_PAGE_LIMIT_MAX));
    const page = Math.max(1, normalized.page ?? 1);
    const offset = (page - 1) * limit;
    const startDate = normalized.startDate?.trim() || null;
    const endDate = normalized.endDate?.trim() || null;

    // Batches: any stock_batch that was intaken at this location.
    // Not paginated/date-filtered — these are the cost layers currently feeding FIFO.
    const batches = await this.db.execute<{
      id: string;
      factoryCost: string;
      landingCost: string;
      totalLandedCost: string;
      quantity: number;
      remainingQuantity: number;
      receivedAt: Date;
    }>(sql`
      SELECT DISTINCT ON (sb.id)
        sb.id,
        sb.factory_cost       AS "factoryCost",
        sb.landing_cost       AS "landingCost",
        sb.total_landed_cost  AS "totalLandedCost",
        sb.quantity,
        sb.remaining_quantity AS "remainingQuantity",
        sb.received_at        AS "receivedAt"
      FROM stock_batches sb
      INNER JOIN stock_movements sm
        ON sm.reference_id = sb.id
        AND sm.movement_type = 'INTAKE'
        AND sm.to_location_id = ${locationId}
      WHERE sb.product_id = ${productId}
      ORDER BY sb.id, sb.received_at DESC
    `);

    // Movements: fromLocation or toLocation match, OR the movement references an order
    // at this location (rescues legacy rows without location stamping).
    // Joined with users (actor) + orders + locations so the audit panel can show
    // "who moved what, where, and why" without extra round-trips.
    // Date filter is applied to sm.created_at; endDate is treated as inclusive end-of-day.
    // Single roll-up query: total event count + signed in/out unit totals scoped to
    // (product, location, date range). Used both for pagination and for the overview
    // stat strip on the detail page so its numbers stay correct as the user pages
    // through the audit trail.
    const aggregateRows = await this.db.execute<{
      total: number;
      inQty: number;
      outQty: number;
      deliveredQty: number;
    }>(sql`
      SELECT
        COUNT(*)::int AS total,
        COALESCE(SUM(
          CASE
            WHEN sm.movement_type IN ('INTAKE','TRANSFER_IN','RESTOCK') THEN ABS(sm.quantity)
            WHEN sm.movement_type = 'ADJUSTMENT' AND sm.quantity > 0 THEN sm.quantity
            ELSE 0
          END
        ), 0)::int AS "inQty",
        COALESCE(SUM(
          CASE
            WHEN sm.movement_type IN ('DELIVERY','TRANSFER_OUT','WRITE_OFF','RETURN','DISPATCH') THEN ABS(sm.quantity)
            WHEN sm.movement_type = 'ADJUSTMENT' AND sm.quantity < 0 THEN ABS(sm.quantity)
            ELSE 0
          END
        ), 0)::int AS "outQty",
        COALESCE(SUM(
          CASE WHEN sm.movement_type = 'DELIVERY' THEN ABS(sm.quantity) ELSE 0 END
        ), 0)::int AS "deliveredQty"
      FROM stock_movements sm
      LEFT JOIN orders o ON o.id = sm.reference_id
      WHERE sm.product_id = ${productId}
        AND (
          sm.from_location_id = ${locationId}
          OR sm.to_location_id = ${locationId}
          OR o.logistics_location_id = ${locationId}
        )
        AND (${startDate}::date IS NULL OR sm.created_at >= ${startDate}::date)
        AND (${endDate}::date IS NULL OR sm.created_at < (${endDate}::date + INTERVAL '1 day'))
    `);
    const aggregate = aggregateRows[0] ?? { total: 0, inQty: 0, outQty: 0, deliveredQty: 0 };
    const total = aggregate.total;
    const totalPages = Math.max(1, Math.ceil(total / limit));

    const movements = await this.db.execute<{
      id: string;
      productId: string;
      movementType: string;
      quantity: number;
      fromLocationId: string | null;
      fromLocationName: string | null;
      toLocationId: string | null;
      toLocationName: string | null;
      referenceId: string | null;
      orderShortId: string | null;
      orderNumber: number | null;
      reason: string | null;
      actorId: string | null;
      actorName: string | null;
      actorRole: string | null;
      createdAt: Date;
    }>(sql`
      SELECT
        sm.id,
        sm.product_id        AS "productId",
        sm.movement_type     AS "movementType",
        sm.quantity,
        sm.from_location_id  AS "fromLocationId",
        from_loc.name        AS "fromLocationName",
        sm.to_location_id    AS "toLocationId",
        to_loc.name          AS "toLocationName",
        sm.reference_id      AS "referenceId",
        CASE WHEN o.id IS NOT NULL THEN o.id ELSE NULL END AS "orderShortId",
        o.order_number       AS "orderNumber",
        sm.reason,
        sm.actor_id          AS "actorId",
        u.name               AS "actorName",
        u.role::text         AS "actorRole",
        sm.created_at        AS "createdAt"
      FROM stock_movements sm
      LEFT JOIN orders o ON o.id = sm.reference_id
      LEFT JOIN users u ON u.id = sm.actor_id
      LEFT JOIN logistics_locations from_loc ON from_loc.id = sm.from_location_id
      LEFT JOIN logistics_locations to_loc ON to_loc.id = sm.to_location_id
      WHERE sm.product_id = ${productId}
        AND (
          sm.from_location_id = ${locationId}
          OR sm.to_location_id = ${locationId}
          OR o.logistics_location_id = ${locationId}
        )
        AND (${startDate}::date IS NULL OR sm.created_at >= ${startDate}::date)
        AND (${endDate}::date IS NULL OR sm.created_at < (${endDate}::date + INTERVAL '1 day'))
      ORDER BY sm.created_at DESC
      LIMIT ${limit}
      OFFSET ${offset}
    `);

    return {
      batches,
      movements,
      total,
      page,
      limit,
      totalPages,
      inQty: aggregate.inQty,
      outQty: aggregate.outQty,
      deliveredQty: aggregate.deliveredQty,
    };
  }

  /**
   * List shipments that were received at this provider's locations.
   * Powers the shipment filter dropdown on the provider detail page.
   */
  async getProviderShipments(
    providerId: string,
    groupId?: string | null,
    effectiveCurrencyCodes?: string[] | null,
  ) {
    const locConditions: SQL[] = [eq(schema.logisticsLocations.providerId, providerId)];
    if (groupId) {
      locConditions.push(
        sql`${schema.logisticsLocations.providerId} IN (
          SELECT lp.id FROM logistics_providers lp WHERE lp.group_id = ${groupId}
        )`,
      );
    }
    const locRows = await this.db
      .select({ id: schema.logisticsLocations.id })
      .from(schema.logisticsLocations)
      .where(and(...locConditions));

    if (locRows.length === 0) return [];

    const rows = await this.db
      .select({
        id: schema.shipments.id,
        referenceNumber: schema.shipments.referenceNumber,
        label: schema.shipments.label,
        destinationName: schema.logisticsLocations.name,
        verifiedAt: schema.shipments.verifiedAt,
      })
      .from(schema.shipments)
      .innerJoin(schema.logisticsLocations, eq(schema.logisticsLocations.id, schema.shipments.destinationLocationId))
      .where(
        and(
          inArray(schema.shipments.destinationLocationId, locRows.map((r) => r.id)),
          eq(schema.shipments.status, 'VERIFIED'),
          // Multi-country data scope: a country-scoped user only sees shipments
          // in their assigned countries. No-op for view_all.
          countryScopeCondition(schema.shipments.currencyCode, effectiveCurrencyCodes) ?? undefined,
        ),
      )
      .orderBy(desc(schema.shipments.verifiedAt));

    return rows.map((r) => ({
      id: r.id,
      referenceNumber: r.referenceNumber,
      label: r.label,
      destinationName: r.destinationName,
      verifiedAt: r.verifiedAt?.toISOString() ?? null,
    }));
  }

  /**
   * Per-location breakdown for a logistics provider.
   * Returns stock available, received, sold, and remittance data per location.
   */
  async getProviderLocationBreakdown(opts: {
    providerId: string;
    shipmentId?: string;
  }, groupId?: string | null) {
    const locConditions: SQL[] = [eq(schema.logisticsLocations.providerId, opts.providerId)];
    if (groupId) {
      locConditions.push(
        sql`${schema.logisticsLocations.providerId} IN (
          SELECT lp.id FROM logistics_providers lp WHERE lp.group_id = ${groupId}
        )`,
      );
    }
    const locRows = await this.db
      .select({
        id: schema.logisticsLocations.id,
        name: schema.logisticsLocations.name,
      })
      .from(schema.logisticsLocations)
      .where(and(...locConditions));

    if (locRows.length === 0) return [];

    // Stock per location
    const stockRows = await this.db.execute<{
      locationId: string;
      available: number;
      reserved: number;
    }>(sql`
      SELECT
        il.location_id AS "locationId",
        COALESCE(SUM(il.stock_count - il.reserved_count), 0)::int AS "available",
        COALESCE(SUM(il.reserved_count), 0)::int AS "reserved"
      FROM inventory_levels il
      WHERE il.location_id IN (${sql.join(locRows.map((l) => sql`${l.id}::uuid`), sql`,`)})
      GROUP BY il.location_id
    `);
    const stockMap = new Map<string, { available: number; reserved: number }>();
    for (const r of stockRows) stockMap.set(r.locationId, { available: r.available, reserved: r.reserved });

    const locIdList = sql.join(locRows.map((l) => sql`${l.id}::uuid`), sql`,`);

    // Received per location (all-time — total stock ever sent, not date-filtered)
    // Exclude intra-provider TRANSFER_IN (where both source and dest belong to this provider)
    // — those are just internal moves, not new stock entering the provider.
    const recvRows = await this.db.execute<{
      locationId: string;
      received: number;
    }>(sql`
      SELECT
        sm.to_location_id AS "locationId",
        COALESCE(SUM(ABS(sm.quantity)), 0)::int AS "received"
      FROM stock_movements sm
      WHERE sm.movement_type IN ('INTAKE','TRANSFER_IN','RESTOCK')
        AND sm.to_location_id IN (${locIdList})
        AND NOT (sm.movement_type = 'TRANSFER_IN' AND sm.from_location_id IN (${locIdList}))
      GROUP BY sm.to_location_id
    `);
    const recvMap = new Map<string, number>();
    for (const r of recvRows) recvMap.set(r.locationId, r.received);

    // Sold per location (all-time)
    const soldRows = await this.db.execute<{
      locationId: string;
      sold: number;
    }>(sql`
      SELECT
        COALESCE(sm.from_location_id, o.logistics_location_id) AS "locationId",
        COALESCE(SUM(ABS(sm.quantity)), 0)::int AS "sold"
      FROM stock_movements sm
      LEFT JOIN orders o ON o.id = sm.reference_id
      WHERE sm.movement_type = 'DELIVERY'
        AND (
          sm.from_location_id IN (${locIdList})
          OR o.logistics_location_id IN (${locIdList})
        )
      GROUP BY COALESCE(sm.from_location_id, o.logistics_location_id)
    `);
    const soldMap = new Map<string, number>();
    for (const r of soldRows) soldMap.set(r.locationId, r.sold);

    // Reconciliation: transferred out, adjustments, write-offs, dispatched per location
    // Exclude intra-provider TRANSFER_OUT (destination is also this provider's location)
    const reconRows = await this.db.execute<{
      locationId: string;
      transferredOut: number;
      adjusted: number;
      writtenOff: number;
      dispatched: number;
    }>(sql`
      SELECT
        COALESCE(sm.from_location_id, sm.to_location_id) AS "locationId",
        COALESCE(SUM(CASE WHEN sm.movement_type = 'TRANSFER_OUT' AND NOT (sm.to_location_id IN (${locIdList})) THEN ABS(sm.quantity) ELSE 0 END), 0)::int AS "transferredOut",
        COALESCE(SUM(CASE WHEN sm.movement_type = 'ADJUSTMENT' THEN sm.quantity ELSE 0 END), 0)::int AS "adjusted",
        COALESCE(SUM(CASE WHEN sm.movement_type = 'WRITE_OFF' THEN ABS(sm.quantity) ELSE 0 END), 0)::int AS "writtenOff",
        COALESCE(SUM(CASE WHEN sm.movement_type = 'DISPATCH' THEN ABS(sm.quantity) ELSE 0 END), 0)::int AS "dispatched"
      FROM stock_movements sm
      WHERE sm.movement_type IN ('TRANSFER_OUT', 'ADJUSTMENT', 'WRITE_OFF', 'DISPATCH')
        AND (sm.from_location_id IN (${locIdList}) OR sm.to_location_id IN (${locIdList}))
      GROUP BY COALESCE(sm.from_location_id, sm.to_location_id)
    `);
    const reconMap = new Map<string, { transferredOut: number; adjusted: number; writtenOff: number; dispatched: number }>();
    for (const r of reconRows) reconMap.set(r.locationId, r);

    // Remittance per location
    const remitRows = await this.db.execute<{
      locationId: string;
      qtyRemitted: number;
      qtyPending: number;
      amountRemitted: string;
      amountPending: string;
      qtyAwaitingRemittance: number;
      amountAwaitingRemittance: string;
    }>(sql`
      SELECT
        o.logistics_location_id AS "locationId",
        COALESCE(SUM(CASE WHEN dro.order_id IS NOT NULL AND dr.status = 'RECEIVED' THEN oi.quantity ELSE 0 END), 0)::int AS "qtyRemitted",
        COALESCE(SUM(CASE WHEN dro.order_id IS NOT NULL AND dr.status = 'SENT' THEN oi.quantity ELSE 0 END), 0)::int AS "qtyPending",
        COALESCE(SUM(CASE WHEN dro.order_id IS NOT NULL AND dr.status = 'RECEIVED' THEN oi.unit_price ELSE 0 END), 0)::text AS "amountRemitted",
        COALESCE(SUM(CASE WHEN dro.order_id IS NOT NULL AND dr.status = 'SENT' THEN oi.unit_price ELSE 0 END), 0)::text AS "amountPending",
        COALESCE(SUM(CASE WHEN dro.order_id IS NULL THEN oi.quantity ELSE 0 END), 0)::int AS "qtyAwaitingRemittance",
        COALESCE(SUM(CASE WHEN dro.order_id IS NULL THEN oi.unit_price ELSE 0 END), 0)::text AS "amountAwaitingRemittance"
      FROM order_items oi
      INNER JOIN orders o ON o.id = oi.order_id
      LEFT JOIN delivery_remittance_orders dro ON dro.order_id = o.id
      LEFT JOIN delivery_remittances dr ON dr.id = dro.delivery_remittance_id
      WHERE o.logistics_location_id IN (${sql.join(locRows.map((l) => sql`${l.id}::uuid`), sql`,`)})
        AND o.status IN ('DELIVERED', 'REMITTED')
      GROUP BY o.logistics_location_id
    `);
    const remitMap = new Map<string, { qtyRemitted: number; qtyPending: number; amountRemitted: string; amountPending: string; qtyAwaitingRemittance: number; amountAwaitingRemittance: string }>();
    for (const r of remitRows) remitMap.set(r.locationId, r);

    return locRows.map((l) => {
      const rm = remitMap.get(l.id);
      const rc = reconMap.get(l.id);
      return {
        locationId: l.id,
        locationName: l.name,
        available: stockMap.get(l.id)?.available ?? 0,
        reserved: stockMap.get(l.id)?.reserved ?? 0,
        received: recvMap.get(l.id) ?? 0,
        sold: soldMap.get(l.id) ?? 0,
        transferredOut: rc?.transferredOut ?? 0,
        adjusted: rc?.adjusted ?? 0,
        writtenOff: rc?.writtenOff ?? 0,
        dispatched: rc?.dispatched ?? 0,
        qtyRemitted: rm?.qtyRemitted ?? 0,
        qtyPending: rm?.qtyPending ?? 0,
        amountRemitted: rm?.amountRemitted ?? '0',
        amountPending: rm?.amountPending ?? '0',
        qtyAwaitingRemittance: rm?.qtyAwaitingRemittance ?? 0,
        amountAwaitingRemittance: rm?.amountAwaitingRemittance ?? '0',
      };
    });
  }

  /**
   * Per-product stock + sold breakdown for a logistics provider.
   * Returns current available stock and units sold (DELIVERY movements) in the date range.
   */
  async getProviderProductBreakdown(opts: {
    providerId: string;
    shipmentId?: string;
  }, groupId?: string | null) {
    const shipmentId = opts.shipmentId?.trim() || null;

    // Resolve location IDs for this provider
    const locConditions: SQL[] = [eq(schema.logisticsLocations.providerId, opts.providerId)];
    if (groupId) {
      locConditions.push(
        sql`${schema.logisticsLocations.providerId} IN (
          SELECT lp.id FROM logistics_providers lp WHERE lp.group_id = ${groupId}
        )`,
      );
    }
    const locRows = await this.db
      .select({ id: schema.logisticsLocations.id })
      .from(schema.logisticsLocations)
      .where(and(...locConditions));
    const locationIds = locRows.map((r) => r.id);

    if (locationIds.length === 0) return [];

    const locationList = sql.join(locationIds.map((id) => sql`${id}::uuid`), sql`,`);

    // Current stock per product across provider locations
    const stockRows = await this.db.execute<{
      productId: string;
      productName: string | null;
      available: number;
      reserved: number;
    }>(sql`
      SELECT
        il.product_id AS "productId",
        p.name AS "productName",
        COALESCE(SUM(il.stock_count - il.reserved_count), 0)::int AS "available",
        COALESCE(SUM(il.reserved_count), 0)::int AS "reserved"
      FROM inventory_levels il
      INNER JOIN products p ON p.id = il.product_id
      WHERE il.location_id IN (${locationList})
      GROUP BY il.product_id, p.name
    `);

    // Received — optionally scoped to a specific shipment's batches
    const shipmentReceivedClause = shipmentId
      ? sql`AND sm.reference_id IN (SELECT sb.id FROM stock_batches sb WHERE sb.shipment_id = ${shipmentId}::uuid)`
      : sql``;

    const receivedRows = await this.db.execute<{
      productId: string;
      received: number;
    }>(sql`
      SELECT
        sm.product_id AS "productId",
        COALESCE(SUM(ABS(sm.quantity)), 0)::int AS "received"
      FROM stock_movements sm
      WHERE sm.movement_type IN ('INTAKE','TRANSFER_IN','RESTOCK')
        AND sm.to_location_id IN (${locationList})
        AND NOT (sm.movement_type = 'TRANSFER_IN' AND sm.from_location_id IN (${locationList}))
        ${shipmentReceivedClause}
      GROUP BY sm.product_id
    `);
    const receivedMap = new Map<string, number>();
    for (const r of receivedRows) receivedMap.set(r.productId, r.received);

    // Sold (all-time)
    const soldRows = await this.db.execute<{
      productId: string;
      sold: number;
    }>(sql`
      SELECT
        sm.product_id AS "productId",
        COALESCE(SUM(ABS(sm.quantity)), 0)::int AS "sold"
      FROM stock_movements sm
      LEFT JOIN orders o ON o.id = sm.reference_id
      WHERE sm.movement_type = 'DELIVERY'
        AND (
          sm.from_location_id IN (${locationList})
          OR sm.to_location_id IN (${locationList})
          OR o.logistics_location_id IN (${locationList})
        )
      GROUP BY sm.product_id
    `);
    const soldMap = new Map<string, number>();
    for (const r of soldRows) soldMap.set(r.productId, r.sold);

    // Reconciliation: transferred out, adjustments, write-offs, dispatched per product
    const reconRows = await this.db.execute<{
      productId: string;
      transferredOut: number;
      adjusted: number;
      writtenOff: number;
      dispatched: number;
    }>(sql`
      SELECT
        sm.product_id AS "productId",
        COALESCE(SUM(CASE WHEN sm.movement_type = 'TRANSFER_OUT' AND NOT (sm.to_location_id IN (${locationList})) THEN ABS(sm.quantity) ELSE 0 END), 0)::int AS "transferredOut",
        COALESCE(SUM(CASE WHEN sm.movement_type = 'ADJUSTMENT' THEN sm.quantity ELSE 0 END), 0)::int AS "adjusted",
        COALESCE(SUM(CASE WHEN sm.movement_type = 'WRITE_OFF' THEN ABS(sm.quantity) ELSE 0 END), 0)::int AS "writtenOff",
        COALESCE(SUM(CASE WHEN sm.movement_type = 'DISPATCH' THEN ABS(sm.quantity) ELSE 0 END), 0)::int AS "dispatched"
      FROM stock_movements sm
      WHERE sm.movement_type IN ('TRANSFER_OUT', 'ADJUSTMENT', 'WRITE_OFF', 'DISPATCH')
        AND (sm.from_location_id IN (${locationList}) OR sm.to_location_id IN (${locationList}))
      GROUP BY sm.product_id
    `);
    const productReconMap = new Map<string, { transferredOut: number; adjusted: number; writtenOff: number; dispatched: number }>();
    for (const r of reconRows) productReconMap.set(r.productId, r);

    // Per-product remittance (all-time)
    const revenueRows = await this.db.execute<{
      productId: string;
      qtyRemitted: number;
      qtyPending: number;
      amountRemitted: string;
      amountPending: string;
      qtyAwaitingRemittance: number;
      amountAwaitingRemittance: string;
    }>(sql`
      SELECT
        oi.product_id AS "productId",
        COALESCE(SUM(CASE WHEN dro.order_id IS NOT NULL AND dr.status = 'RECEIVED' THEN oi.quantity ELSE 0 END), 0)::int AS "qtyRemitted",
        COALESCE(SUM(CASE WHEN dro.order_id IS NOT NULL AND dr.status = 'SENT' THEN oi.quantity ELSE 0 END), 0)::int AS "qtyPending",
        COALESCE(SUM(CASE WHEN dro.order_id IS NOT NULL AND dr.status = 'RECEIVED' THEN oi.unit_price ELSE 0 END), 0)::text AS "amountRemitted",
        COALESCE(SUM(CASE WHEN dro.order_id IS NOT NULL AND dr.status = 'SENT' THEN oi.unit_price ELSE 0 END), 0)::text AS "amountPending",
        COALESCE(SUM(CASE WHEN dro.order_id IS NULL THEN oi.quantity ELSE 0 END), 0)::int AS "qtyAwaitingRemittance",
        COALESCE(SUM(CASE WHEN dro.order_id IS NULL THEN oi.unit_price ELSE 0 END), 0)::text AS "amountAwaitingRemittance"
      FROM order_items oi
      INNER JOIN orders o ON o.id = oi.order_id
      LEFT JOIN delivery_remittance_orders dro ON dro.order_id = o.id
      LEFT JOIN delivery_remittances dr ON dr.id = dro.delivery_remittance_id
      WHERE o.logistics_location_id IN (${locationList})
        AND o.status IN ('DELIVERED', 'REMITTED')
      GROUP BY oi.product_id
    `);

    const revenueMap = new Map<string, { qtyRemitted: number; qtyPending: number; amountRemitted: string; amountPending: string; qtyAwaitingRemittance: number; amountAwaitingRemittance: string }>();
    for (const r of revenueRows) {
      revenueMap.set(r.productId, r);
    }

    return stockRows.map((r) => {
      const rv = revenueMap.get(r.productId);
      const rc = productReconMap.get(r.productId);
      return {
        productId: r.productId,
        productName: r.productName ?? 'Unknown',
        received: receivedMap.get(r.productId) ?? 0,
        sold: soldMap.get(r.productId) ?? 0,
        available: r.available,
        reserved: r.reserved,
        transferredOut: rc?.transferredOut ?? 0,
        adjusted: rc?.adjusted ?? 0,
        writtenOff: rc?.writtenOff ?? 0,
        dispatched: rc?.dispatched ?? 0,
        qtyRemitted: rv?.qtyRemitted ?? 0,
        qtyPending: rv?.qtyPending ?? 0,
        amountRemitted: rv?.amountRemitted ?? '0',
        amountPending: rv?.amountPending ?? '0',
        qtyAwaitingRemittance: rv?.qtyAwaitingRemittance ?? 0,
        amountAwaitingRemittance: rv?.amountAwaitingRemittance ?? '0',
      };
    });
  }

  /**
   * Stock movements across ALL locations belonging to a logistics provider.
   * Powers the provider detail page "Stock Activity" tab — same column layout
   * as the per-location inventory detail page, plus a `productName` column.
   */
  async getProviderMovements(opts: {
    providerId: string;
    productId?: string;
    locationId?: string;
    page?: number;
    limit?: number;
    startDate?: string;
    endDate?: string;
  }, groupId?: string | null) {
    const limit = Math.max(1, Math.min(opts.limit ?? 40, LIST_PAGE_LIMIT_MAX));
    const page = Math.max(1, opts.page ?? 1);
    const offset = (page - 1) * limit;
    const startDate = opts.startDate?.trim() || null;
    const endDate = opts.endDate?.trim() || null;
    const productId = opts.productId?.trim() || null;
    const locationId = opts.locationId?.trim() || null;

    // Resolve location IDs for this provider
    const locConditions: SQL[] = [eq(schema.logisticsLocations.providerId, opts.providerId)];
    if (groupId) {
      locConditions.push(
        sql`${schema.logisticsLocations.providerId} IN (
          SELECT lp.id FROM logistics_providers lp WHERE lp.group_id = ${groupId}
        )`,
      );
    }
    const locRows = await this.db
      .select({ id: schema.logisticsLocations.id })
      .from(schema.logisticsLocations)
      .where(and(...locConditions));
    let locationIds = locRows.map((r) => r.id);

    // If a specific location is selected, scope to just that one
    if (locationId && locationIds.includes(locationId)) {
      locationIds = [locationId];
    }

    if (locationIds.length === 0) {
      return {
        movements: [],
        total: 0,
        page,
        limit,
        totalPages: 1,
        inQty: 0,
        outQty: 0,
        deliveredQty: 0,
        products: [],
      };
    }

    // Build location scope clause (reused in aggregate + rows queries)
    const locationList = sql.join(locationIds.map((id) => sql`${id}::uuid`), sql`,`);

    // Product filter (optional)
    const productClause = productId
      ? sql`AND sm.product_id = ${productId}::uuid`
      : sql``;

    // ── Aggregate ──
    const aggregateRows = await this.db.execute<{
      total: number;
      inQty: number;
      outQty: number;
      deliveredQty: number;
    }>(sql`
      SELECT
        COUNT(*)::int AS total,
        COALESCE(SUM(
          CASE
            WHEN sm.movement_type IN ('INTAKE','TRANSFER_IN','RESTOCK') THEN ABS(sm.quantity)
            WHEN sm.movement_type = 'ADJUSTMENT' AND sm.quantity > 0 THEN sm.quantity
            ELSE 0
          END
        ), 0)::int AS "inQty",
        COALESCE(SUM(
          CASE
            WHEN sm.movement_type IN ('DELIVERY','TRANSFER_OUT','WRITE_OFF','RETURN','DISPATCH') THEN ABS(sm.quantity)
            WHEN sm.movement_type = 'ADJUSTMENT' AND sm.quantity < 0 THEN ABS(sm.quantity)
            ELSE 0
          END
        ), 0)::int AS "outQty",
        COALESCE(SUM(
          CASE WHEN sm.movement_type = 'DELIVERY' THEN ABS(sm.quantity) ELSE 0 END
        ), 0)::int AS "deliveredQty"
      FROM stock_movements sm
      LEFT JOIN orders o ON o.id = sm.reference_id
      WHERE (
        sm.from_location_id IN (${locationList})
        OR sm.to_location_id IN (${locationList})
        OR o.logistics_location_id IN (${locationList})
      )
      ${productClause}
      AND (${startDate}::date IS NULL OR sm.created_at >= ${startDate}::date)
      AND (${endDate}::date IS NULL OR sm.created_at < (${endDate}::date + INTERVAL '1 day'))
    `);
    const aggregate = aggregateRows[0] ?? { total: 0, inQty: 0, outQty: 0, deliveredQty: 0 };
    const total = aggregate.total;
    const totalPages = Math.max(1, Math.ceil(total / limit));

    // ── Movement rows ──
    const movements = await this.db.execute<{
      id: string;
      productId: string;
      productName: string | null;
      movementType: string;
      quantity: number;
      fromLocationId: string | null;
      fromLocationName: string | null;
      toLocationId: string | null;
      toLocationName: string | null;
      referenceId: string | null;
      orderShortId: string | null;
      orderNumber: number | null;
      reason: string | null;
      actorId: string | null;
      actorName: string | null;
      actorRole: string | null;
      createdAt: Date;
    }>(sql`
      SELECT
        sm.id,
        sm.product_id        AS "productId",
        p.name               AS "productName",
        sm.movement_type     AS "movementType",
        sm.quantity,
        sm.from_location_id  AS "fromLocationId",
        from_loc.name        AS "fromLocationName",
        sm.to_location_id    AS "toLocationId",
        to_loc.name          AS "toLocationName",
        sm.reference_id      AS "referenceId",
        CASE WHEN o.id IS NOT NULL THEN o.id ELSE NULL END AS "orderShortId",
        o.order_number       AS "orderNumber",
        sm.reason,
        sm.actor_id          AS "actorId",
        u.name               AS "actorName",
        u.role::text         AS "actorRole",
        sm.created_at        AS "createdAt"
      FROM stock_movements sm
      LEFT JOIN orders o ON o.id = sm.reference_id
      LEFT JOIN users u ON u.id = sm.actor_id
      LEFT JOIN logistics_locations from_loc ON from_loc.id = sm.from_location_id
      LEFT JOIN logistics_locations to_loc ON to_loc.id = sm.to_location_id
      LEFT JOIN products p ON p.id = sm.product_id
      WHERE (
        sm.from_location_id IN (${locationList})
        OR sm.to_location_id IN (${locationList})
        OR o.logistics_location_id IN (${locationList})
      )
      ${productClause}
      AND (${startDate}::date IS NULL OR sm.created_at >= ${startDate}::date)
      AND (${endDate}::date IS NULL OR sm.created_at < (${endDate}::date + INTERVAL '1 day'))
      ORDER BY sm.created_at DESC
      LIMIT ${limit}
      OFFSET ${offset}
    `);

    // ── Distinct products for filter dropdown ──
    const productRows = await this.db.execute<{
      id: string;
      name: string;
    }>(sql`
      SELECT DISTINCT p.id, p.name
      FROM stock_movements sm
      LEFT JOIN orders o ON o.id = sm.reference_id
      INNER JOIN products p ON p.id = sm.product_id
      WHERE (
        sm.from_location_id IN (${locationList})
        OR sm.to_location_id IN (${locationList})
        OR o.logistics_location_id IN (${locationList})
      )
      AND (${startDate}::date IS NULL OR sm.created_at >= ${startDate}::date)
      AND (${endDate}::date IS NULL OR sm.created_at < (${endDate}::date + INTERVAL '1 day'))
      ORDER BY p.name
    `);

    return {
      movements,
      total,
      page,
      limit,
      totalPages,
      inQty: aggregate.inQty,
      outQty: aggregate.outQty,
      deliveredQty: aggregate.deliveredQty,
      products: productRows,
    };
  }

  /**
   * Branch scope for movement reads — mirrors `ShipmentsService.resolveBranchFilter`.
   * `inventory_levels` is RLS branch-scoped; `stock_movements` has no RLS, so we filter
   * here or branch users would see org-wide ledger rows while Stock Levels stayed empty.
   */
  private movementsReadBranchFilter(
    actor: SessionUser,
    currentBranchId: string | null,
    effectiveBranchIds?: string[] | null,
  ): { branchId: string | null; effectiveBranchIds: string[] | null } {
    if (isAdminLevel(actor)) return { branchId: null, effectiveBranchIds: null };
    if (currentBranchId) return { branchId: currentBranchId, effectiveBranchIds: null };
    if (effectiveBranchIds && effectiveBranchIds.length > 0) return { branchId: null, effectiveBranchIds };
    return { branchId: null, effectiveBranchIds: null };
  }

  /**
   * Get stock movements log.
   */
  async listMovements(
    input: ListMovementsInput,
    actor: SessionUser,
    currentBranchId: string | null,
    effectiveBranchIds?: string[] | null,
  ) {
    const conditions = [];

    if (input.productId) {
      conditions.push(eq(schema.stockMovements.productId, input.productId));
    }
    if (input.actorId) {
      conditions.push(eq(schema.stockMovements.actorId, input.actorId));
    }
    if (input.movementType) {
      conditions.push(eq(schema.stockMovements.movementType, input.movementType));
    }
    if (input.locationId) {
      conditions.push(
        or(
          eq(schema.stockMovements.fromLocationId, input.locationId),
          eq(schema.stockMovements.toLocationId, input.locationId),
        )!,
      );
    }
    if (input.shipmentId) {
      // Trace: every INTAKE movement for this shipment carries `referenceId = shipment_line.id`.
      // Filter by EXISTS against shipment_lines so the index lookup stays in the planner without
      // pulling the full lines into memory. See validators/inventory.ts → `listMovementsSchema.shipmentId`
      // for the rationale + scope (intake events only; downstream allocation/delivery references
      // the order, not the line).
      conditions.push(
        sql<boolean>`EXISTS (
          SELECT 1 FROM shipment_lines sl
          WHERE sl.id = ${schema.stockMovements.referenceId}
            AND sl.shipment_id = ${input.shipmentId}
        )`,
      );
    }

    const branchScope = this.movementsReadBranchFilter(actor, currentBranchId, effectiveBranchIds);
    if (branchScope.branchId) {
      conditions.push(
        sql<boolean>`(
          EXISTS (
            SELECT 1 FROM logistics_locations ll
            WHERE ll.id = ${schema.stockMovements.fromLocationId}
              AND (ll.branch_id IS NULL OR ll.branch_id = ${branchScope.branchId})
          )
          OR EXISTS (
            SELECT 1 FROM logistics_locations ll
            WHERE ll.id = ${schema.stockMovements.toLocationId}
              AND (ll.branch_id IS NULL OR ll.branch_id = ${branchScope.branchId})
          )
        )`,
      );
    } else if (branchScope.effectiveBranchIds && branchScope.effectiveBranchIds.length > 0) {
      const ids = branchScope.effectiveBranchIds;
      const inClause = sql.join(ids.map(id => sql`${id}`), sql`, `);
      conditions.push(
        sql<boolean>`(
          EXISTS (
            SELECT 1 FROM logistics_locations ll
            WHERE ll.id = ${schema.stockMovements.fromLocationId}
              AND (ll.branch_id IS NULL OR ll.branch_id IN (${inClause}))
          )
          OR EXISTS (
            SELECT 1 FROM logistics_locations ll
            WHERE ll.id = ${schema.stockMovements.toLocationId}
              AND (ll.branch_id IS NULL OR ll.branch_id IN (${inClause}))
          )
        )`,
      );
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = (input.page - 1) * input.limit;

    const [movements, totalRows] = await Promise.all([
      this.db
        .select()
        .from(schema.stockMovements)
        .where(whereClause)
        .orderBy(desc(schema.stockMovements.createdAt))
        .limit(input.limit)
        .offset(offset),
      this.db
        .select({ count: count() })
        .from(schema.stockMovements)
        .where(whereClause),
    ]);

    const total = totalRows[0]?.count ?? 0;

    return {
      movements,
      pagination: {
        page: input.page,
        limit: input.limit,
        total,
        totalPages: Math.ceil(total / input.limit),
      },
    };
  }

  /**
   * FROM + WHERE shared by the stock-out summary and its transactions, so the
   * per-product total always equals the sum of the listed transactions.
   *
   * Stock out = DELIVERY (sold) + WRITE_OFF, minus delivery reversals (the
   * positive ADJUSTMENT stamped with DELIVERY_REVERSAL_REASON_PREFIX). Each row
   * is one stock_movements row and every join is by primary key, so nothing is
   * counted twice. The location is the one the units left from; legacy rows
   * without one fall back to the order's logistics location.
   */
  private stockOutFromWhere(input: StockOutSummaryInput, scope: StockOutScope): SQL {
    const reversalLike = `${InventoryService.DELIVERY_REVERSAL_REASON_PREFIX}%`;
    const conditions: SQL[] = [
      sql`(
        sm.movement_type IN ('DELIVERY', 'WRITE_OFF')
        OR (
          sm.movement_type = 'ADJUSTMENT' AND sm.quantity > 0 AND sm.reason LIKE ${reversalLike}
          -- A real reversal always references its order; a manual adjustment
          -- whose free-text reason happens to start with the prefix does not.
          AND o.id IS NOT NULL
        )
      )`,
    ];
    if (input.startDate) conditions.push(sql`sm.created_at >= ${nigeriaDayStart(input.startDate).toISOString()}::timestamptz`);
    if (input.endDate) conditions.push(sql`sm.created_at <= ${nigeriaDayEnd(input.endDate).toISOString()}::timestamptz`);
    if (input.productId) conditions.push(sql`sm.product_id = ${input.productId}`);
    if (input.locationId) conditions.push(sql`loc.id = ${input.locationId}`);
    if (scope.tplLocationId) conditions.push(sql`loc.id = ${scope.tplLocationId}`);
    if (scope.groupId) conditions.push(sql`p.group_id = ${scope.groupId}`);
    // Branch / country scopes need a known location: a row we cannot place
    // belongs to no one (fail closed), never to everyone.
    if (scope.effectiveBranchIds) {
      if (scope.effectiveBranchIds.length === 0) {
        conditions.push(sql`false`);
      } else {
        const inClause = sql.join(scope.effectiveBranchIds.map((id) => sql`${id}`), sql`, `);
        conditions.push(sql`loc.id IS NOT NULL AND (loc.branch_id IS NULL OR loc.branch_id IN (${inClause}))`);
      }
    }
    if (scope.effectiveCurrencyCodes && scope.effectiveCurrencyCodes.length > 0) {
      const curClause = sql.join(scope.effectiveCurrencyCodes.map((c) => sql`${c.toUpperCase()}`), sql`, `);
      conditions.push(sql`loc.provider_id IN (
        SELECT lp.id FROM logistics_providers lp WHERE UPPER(lp.currency_code) IN (${curClause})
      )`);
    }
    return sql`
      FROM stock_movements sm
      JOIN products p ON p.id = sm.product_id
      LEFT JOIN orders o ON o.id = sm.reference_id
      LEFT JOIN logistics_locations loc
        ON loc.id = COALESCE(sm.from_location_id, sm.to_location_id, o.logistics_location_id)
      LEFT JOIN users u ON u.id = sm.actor_id
      LEFT JOIN branches ob ON ob.id = COALESCE(o.servicing_branch_id, o.branch_id)
      LEFT JOIN branch_groups bg ON bg.id = ob.group_id
      WHERE ${sql.join(conditions, sql` AND `)}
    `;
  }

  /** Signed stock-out quantity of one row: sold / written off count up, reversals count down. */
  private static readonly STOCK_OUT_QTY_SQL = sql`
    CASE WHEN sm.movement_type = 'ADJUSTMENT' THEN -ABS(sm.quantity) ELSE ABS(sm.quantity) END
  `;

  /**
   * Product-level stock out for a period: net sold, written off and total per
   * product. Products with no stock out in the period are omitted.
   */
  async stockOutSummary(input: StockOutSummaryInput, scope: StockOutScope) {
    const rows = await this.db.execute<{
      productId: string;
      productName: string;
      soldQty: number;
      reversedQty: number;
      writtenOffQty: number;
      totalQty: number;
      transactionCount: number;
    }>(sql`
      SELECT
        p.id   AS "productId",
        p.name AS "productName",
        COALESCE(SUM(CASE WHEN sm.movement_type = 'DELIVERY' THEN ABS(sm.quantity) ELSE 0 END), 0)::int
          - COALESCE(SUM(CASE WHEN sm.movement_type = 'ADJUSTMENT' THEN ABS(sm.quantity) ELSE 0 END), 0)::int
          AS "soldQty",
        COALESCE(SUM(CASE WHEN sm.movement_type = 'ADJUSTMENT' THEN ABS(sm.quantity) ELSE 0 END), 0)::int AS "reversedQty",
        COALESCE(SUM(CASE WHEN sm.movement_type = 'WRITE_OFF' THEN ABS(sm.quantity) ELSE 0 END), 0)::int AS "writtenOffQty",
        COALESCE(SUM(${InventoryService.STOCK_OUT_QTY_SQL}), 0)::int AS "totalQty",
        COUNT(*)::int AS "transactionCount"
      ${this.stockOutFromWhere(input, scope)}
      GROUP BY p.id, p.name
      ORDER BY "totalQty" DESC, p.name ASC
    `);
    const products = [...rows];
    const totals = products.reduce(
      (acc, r) => ({
        soldQty: acc.soldQty + r.soldQty,
        writtenOffQty: acc.writtenOffQty + r.writtenOffQty,
        totalQty: acc.totalQty + r.totalQty,
        transactionCount: acc.transactionCount + r.transactionCount,
      }),
      { soldQty: 0, writtenOffQty: 0, totalQty: 0, transactionCount: 0 },
    );
    return { products, totals };
  }

  /**
   * The individual stock-out rows behind {@link stockOutSummary}, newest first.
   * `quantity` is signed the same way as the summary (reversals negative), and
   * `totalQty` is the sum over every page, so it reconciles with the product total.
   * Exports page through every row and pass `withTotals: false` to skip the
   * aggregate (totalQty / pagination.total are then 0).
   */
  async stockOutTransactions(
    input: StockOutTransactionsInput,
    scope: StockOutScope,
    opts: { withTotals?: boolean } = {},
  ) {
    const fromWhere = this.stockOutFromWhere(input, scope);
    const offset = (input.page - 1) * input.limit;
    const [aggregateRows, transactions] = await Promise.all([
      opts.withTotals === false
        ? Promise.resolve([] as Array<{ total: number; totalQty: number }>)
        : this.db.execute<{ total: number; totalQty: number }>(sql`
            SELECT COUNT(*)::int AS total, COALESCE(SUM(${InventoryService.STOCK_OUT_QTY_SQL}), 0)::int AS "totalQty"
            ${fromWhere}
          `),
      this.db.execute<{
        id: string;
        createdAt: Date;
        kind: 'SOLD' | 'REVERSAL' | 'WRITE_OFF';
        quantity: number;
        productId: string;
        productName: string;
        orderId: string | null;
        orderNumber: number | null;
        orderBranchId: string | null;
        orderPrefix: string | null;
        locationName: string | null;
        actorName: string | null;
        reason: string | null;
      }>(sql`
        SELECT
          sm.id,
          sm.created_at AS "createdAt",
          CASE sm.movement_type
            WHEN 'DELIVERY' THEN 'SOLD'
            WHEN 'WRITE_OFF' THEN 'WRITE_OFF'
            ELSE 'REVERSAL'
          END AS "kind",
          (${InventoryService.STOCK_OUT_QTY_SQL})::int AS "quantity",
          p.id   AS "productId",
          p.name AS "productName",
          o.id   AS "orderId",
          o.order_number AS "orderNumber",
          ob.id AS "orderBranchId",
          bg.order_prefix AS "orderPrefix",
          loc.name AS "locationName",
          u.name AS "actorName",
          sm.reason
        ${fromWhere}
        ORDER BY sm.created_at DESC, sm.id DESC
        LIMIT ${input.limit}
        OFFSET ${offset}
      `),
    ]);
    const total = aggregateRows[0]?.total ?? 0;
    return {
      transactions: [...transactions],
      totalQty: aggregateRows[0]?.totalQty ?? 0,
      pagination: {
        page: input.page,
        limit: input.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / input.limit)),
      },
    };
  }

  /**
   * Get transfers with optional status filter.
   *
   * `viewer` is optional — when provided, every PENDING row is annotated with
   * `canApprove: boolean` so the client can render the Approve / Reject buttons
   * without mirroring the source-authority rule. Server is canonical.
   */
  async listTransfers(
    status?: string,
    viewer?: SessionUser,
    page = 1,
    limit = 1000,
    groupId?: string | null,
    effectiveCurrencyCodes?: string[] | null,
  ) {
    const conditions = [];

    // Multi-country: stock_transfers has no currency column — a transfer's
    // country is derived from its endpoint locations (location → provider
    // currency, same pattern as listLevels). Scope to the active country by
    // restricting to transfers where EITHER endpoint is a location whose
    // provider is in one of the allowed currencies. No-op for view_all
    // (effectiveCurrencyCodes null / empty).
    if (effectiveCurrencyCodes && effectiveCurrencyCodes.length > 0) {
      const curClause = sql.join(
        effectiveCurrencyCodes.map((c) => sql`${c.toUpperCase()}`),
        sql`, `,
      );
      conditions.push(
        sql`(
          ${schema.stockTransfers.fromLocationId} IN (
            SELECT ll.id FROM logistics_locations ll
            JOIN logistics_providers lp ON lp.id = ll.provider_id
            WHERE UPPER(lp.currency_code) IN (${curClause})
          )
          OR ${schema.stockTransfers.toLocationId} IN (
            SELECT ll.id FROM logistics_locations ll
            JOIN logistics_providers lp ON lp.id = ll.provider_id
            WHERE UPPER(lp.currency_code) IN (${curClause})
          )
        )`,
      );
    }

    // TPL isolation: a 3PL manager only sees transfers touching their own
    // warehouse. Enforced server-side — the frontend location filter is
    // convenience, not security.
    if (viewer?.role === 'TPL_MANAGER') {
      if (!viewer.logisticsLocationId) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Your account has no assigned warehouse location.',
        });
      }
      conditions.push(
        or(
          eq(schema.stockTransfers.fromLocationId, viewer.logisticsLocationId),
          eq(schema.stockTransfers.toLocationId, viewer.logisticsLocationId),
        )!,
      );
    }
    if (status) {
      conditions.push(
        eq(
          schema.stockTransfers.transferStatus,
          status as 'PENDING' | 'IN_TRANSIT' | 'RECEIVED' | 'DISPUTED' | 'CANCELLED' | 'REJECTED',
        ),
      );
    }
    // Company-group isolation: only transfers involving locations in this group's providers
    if (groupId) {
      conditions.push(
        sql`${schema.stockTransfers.fromLocationId} IN (
          SELECT ll.id FROM logistics_locations ll
          JOIN logistics_providers lp ON lp.id = ll.provider_id
          WHERE lp.group_id = ${groupId}
        )`,
      );
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const safePage = Math.max(1, page);
    const safeLimit = Math.min(Math.max(1, limit), 1000);
    const offset = (safePage - 1) * safeLimit;

    const [transfers, countRows] = await Promise.all([
      this.db
        .select()
        .from(schema.stockTransfers)
        .where(whereClause)
        .orderBy(desc(schema.stockTransfers.createdAt))
        .limit(safeLimit)
        .offset(offset),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(schema.stockTransfers)
        .where(whereClause),
    ]);
    const total = countRows[0]?.count ?? 0;

    if (transfers.length === 0) return { transfers: [], total, page: safePage, limit: safeLimit, totalPages: Math.ceil(total / safeLimit) };

    // Batch-resolve location names so the frontend never sees "Unknown location".
    const allLocationIds = Array.from(
      new Set(transfers.flatMap((t) => [t.fromLocationId, t.toLocationId])),
    );
    const locationNameRows = allLocationIds.length
      ? await this.db
          .select({
            id: schema.logisticsLocations.id,
            name: schema.logisticsLocations.name,
            providerName: schema.logisticsProviders.name,
          })
          .from(schema.logisticsLocations)
          .leftJoin(
            schema.logisticsProviders,
            eq(schema.logisticsProviders.id, schema.logisticsLocations.providerId),
          )
          .where(inArray(schema.logisticsLocations.id, allLocationIds))
      : [];
    const locationNameMap = new Map(locationNameRows.map((r) => [r.id, r.name]));
    const locationProviderMap = new Map(locationNameRows.map((r) => [r.id, r.providerName ?? null]));

    const transferIds = transfers.map((t) => t.id);
    // Sender preference: TRANSFER_OUT movement actor (set on initiate fast-path
    // and on approve), then fall back to `initiated_by` (set on every initiate)
    // so PENDING rows still surface their initiator's name.
    const senderRows = await this.db
      .select({
        transferId: schema.stockMovements.referenceId,
        senderName: schema.users.name,
      })
      .from(schema.stockMovements)
      .innerJoin(schema.users, eq(schema.users.id, schema.stockMovements.actorId))
      .where(
        and(
          eq(schema.stockMovements.movementType, 'TRANSFER_OUT'),
          inArray(schema.stockMovements.referenceId, transferIds),
        ),
      );

    const senderByTransferId = new Map<string, string>();
    for (const row of senderRows) {
      if (!row.transferId || !row.senderName || senderByTransferId.has(row.transferId)) continue;
      senderByTransferId.set(row.transferId, row.senderName);
    }

    // Fallback: for PENDING transfers (no TRANSFER_OUT movement yet) we look up
    // the initiator's name via stock_transfers.initiated_by → users.name.
    const missingInitiatorIds = Array.from(
      new Set(
        transfers
          .filter((t) => !senderByTransferId.has(t.id) && t.initiatedBy)
          .map((t) => t.initiatedBy as string),
      ),
    );
    if (missingInitiatorIds.length > 0) {
      const initiatorRows = await this.db
        .select({ id: schema.users.id, name: schema.users.name })
        .from(schema.users)
        .where(inArray(schema.users.id, missingInitiatorIds));
      const nameById = new Map(initiatorRows.map((r) => [r.id, r.name]));
      for (const t of transfers) {
        if (senderByTransferId.has(t.id)) continue;
        if (t.initiatedBy && nameById.has(t.initiatedBy)) {
          senderByTransferId.set(t.id, nameById.get(t.initiatedBy)!);
        }
      }
    }

    // Enrich every row with the source provider's kind so the client can render
    // "requires approval" affordances and gate the Approve/Reject buttons.
    const sourceLocationIds = Array.from(new Set(transfers.map((t) => t.fromLocationId)));
    const providerInfoRows = sourceLocationIds.length
      ? await this.db
          .select({
            locationId: schema.logisticsLocations.id,
            providerKind: schema.logisticsProviders.kind,
          })
          .from(schema.logisticsLocations)
          .leftJoin(
            schema.logisticsProviders,
            eq(schema.logisticsProviders.id, schema.logisticsLocations.providerId),
          )
          .where(inArray(schema.logisticsLocations.id, sourceLocationIds))
      : [];
    const providerKindByLocation = new Map<string, 'WAREHOUSE' | 'THIRD_PARTY' | null>();
    for (const row of providerInfoRows) {
      providerKindByLocation.set(
        row.locationId,
        (row.providerKind as 'WAREHOUSE' | 'THIRD_PARTY' | null) ?? null,
      );
    }

    let outcomeRows: Array<{
      transferId: string;
      outcomeStatus: 'APPROVED' | 'DISPUTED';
      outcomeQuantity: number;
      outcomeReason: string | null;
      outcomeRecordedAt: Date;
    }> = [];
    if (transferIds.length > 0) {
      try {
        outcomeRows = await this.db
          .select({
            transferId: schema.stockTransferOutcomes.transferId,
            outcomeStatus: schema.stockTransferOutcomes.status,
            outcomeQuantity: schema.stockTransferOutcomes.quantity,
            outcomeReason: schema.stockTransferOutcomes.reason,
            outcomeRecordedAt: schema.stockTransferOutcomes.recordedAt,
          })
          .from(schema.stockTransferOutcomes)
          .where(inArray(schema.stockTransferOutcomes.transferId, transferIds))
          .orderBy(desc(schema.stockTransferOutcomes.recordedAt));
      } catch (err) {
        if (!isMissingRelationError(err, 'stock_transfer_outcomes')) throw err;
        // Fallback to transfer-level status fields if the outcomes split table is absent.
        outcomeRows = [];
      }
    }

    const outcomesByTransfer = new Map<string, typeof outcomeRows>();
    for (const row of outcomeRows) {
      const bucket = outcomesByTransfer.get(row.transferId) ?? [];
      bucket.push(row);
      outcomesByTransfer.set(row.transferId, bucket);
    }

    const mapped = transfers.flatMap((transfer) => {
      const senderName = senderByTransferId.get(transfer.id) ?? null;
      const outcomes = outcomesByTransfer.get(transfer.id) ?? [];
      const sourceProviderKind = providerKindByLocation.get(transfer.fromLocationId) ?? null;
      // Only PENDING rows are actionable. Non-PENDING rows are always
      // `canApprove: false` regardless of viewer role — keeps the UI honest.
      const canApprove =
        viewer && transfer.transferStatus === 'PENDING'
          ? this.canApproveSourceTransfer(viewer, sourceProviderKind)
          : false;
      const fromLocationName = locationNameMap.get(transfer.fromLocationId) ?? null;
      const toLocationName = locationNameMap.get(transfer.toLocationId) ?? null;
      const fromProviderName = locationProviderMap.get(transfer.fromLocationId) ?? null;
      const toProviderName = locationProviderMap.get(transfer.toLocationId) ?? null;
      if (outcomes.length === 0) {
        return [
          {
            ...transfer,
            senderName,
            sourceProviderKind,
            canApprove,
            fromLocationName,
            toLocationName,
            fromProviderName,
            toProviderName,
            outcomeStatus: transfer.transferStatus === 'RECEIVED' ? 'APPROVED' : transfer.transferStatus,
            outcomeQuantity: transfer.quantityReceived,
            outcomeReason: transfer.shrinkageReason,
          },
        ];
      }
      return outcomes.map((outcome) => ({
        ...transfer,
        senderName,
        sourceProviderKind,
        canApprove,
        fromLocationName,
        toLocationName,
        fromProviderName,
        toProviderName,
        outcomeStatus: outcome.outcomeStatus,
        outcomeQuantity: outcome.outcomeQuantity,
        outcomeReason: outcome.outcomeReason,
      }));
    });

    const paginationMeta = { total, page: safePage, limit: safeLimit, totalPages: Math.ceil(total / safeLimit) };
    if (!status) return { transfers: mapped, ...paginationMeta };
    if (status === 'RECEIVED') {
      return { transfers: mapped.filter((row) => row.outcomeStatus === 'APPROVED'), ...paginationMeta };
    }
    if (status === 'DISPUTED') {
      return { transfers: mapped.filter((row) => row.outcomeStatus === 'DISPUTED'), ...paginationMeta };
    }
    return { transfers: mapped.filter((row) => row.transferStatus === status), ...paginationMeta };
  }

  /**
   * Get available stock for a product across all locations.
   * Applies the virtual buffer (10% less for oversell protection).
   */
  async getAvailableStock(productId: string, groupId?: string | null) {
    const conditions: SQL[] = [eq(schema.inventoryLevels.productId, productId)];
    if (groupId) {
      conditions.push(
        sql`${schema.inventoryLevels.locationId} IN (
          SELECT ll.id FROM logistics_locations ll
          JOIN logistics_providers lp ON lp.id = ll.provider_id
          WHERE lp.group_id = ${groupId}
        )`,
      );
    }
    const levels = await this.db
      .select()
      .from(schema.inventoryLevels)
      .where(and(...conditions));

    const totalStock = levels.reduce((sum, l) => sum + l.stockCount, 0);
    const totalReserved = levels.reduce((sum, l) => sum + l.reservedCount, 0);
    const available = totalStock - totalReserved;
    const virtualAvailable = Math.floor(available * (1 - VIRTUAL_BUFFER_RATIO));

    return {
      totalStock,
      totalReserved,
      available,
      virtualAvailable,
      byLocation: levels.map((l) => ({
        locationId: l.locationId,
        stockCount: l.stockCount,
        reservedCount: l.reservedCount,
        available: l.stockCount - l.reservedCount,
      })),
    };
  }

  /**
   * Stock available per product — CEO dashboard widget.
   * SUM(stock_count - reserved_count) across all locations, grouped by product.
   * Joins product name and brand name via product_categories.
   */
  async getStockPerProduct(activeGroupId?: string | null): Promise<
    Array<{ productId: string; productName: string; brandName: string | null; available: number }>
  > {
    const conditions: Parameters<typeof and>[0][] = [];
    if (activeGroupId) {
      conditions.push(eq(schema.products.groupId, activeGroupId));
    }
    let query = this.db
      .select({
        productId: schema.inventoryLevels.productId,
        productName: schema.products.name,
        brandName: schema.productCategories.brandName,
        totalStock: sql<number>`COALESCE(SUM(${schema.inventoryLevels.stockCount}), 0)::int`,
        totalReserved: sql<number>`COALESCE(SUM(${schema.inventoryLevels.reservedCount}), 0)::int`,
      })
      .from(schema.inventoryLevels)
      .innerJoin(schema.products, eq(schema.inventoryLevels.productId, schema.products.id))
      .leftJoin(schema.productCategories, eq(schema.products.categoryId, schema.productCategories.id))
      .$dynamic();
    if (conditions.length > 0) {
      query = query.where(and(...conditions));
    }
    const rows = await query
      .groupBy(schema.inventoryLevels.productId, schema.products.name, schema.productCategories.brandName)
      .orderBy(schema.products.name);

    return rows.map((r) => ({
      productId: r.productId,
      productName: r.productName,
      brandName: r.brandName ?? null,
      available: r.totalStock - r.totalReserved,
    }));
  }

  /**
   * Get products that are below their minimum threshold.
   * TODO: re-implement once min_threshold is stored elsewhere (e.g. inventory settings).
   */
  /**
   * Return all inventory levels where (stockCount - reservedCount) < the
   * EFFECTIVE threshold — the location's own `low_stock_threshold` if set,
   * otherwise the org-wide threshold. Drives the low-stock banner on the
   * inventory page. Each item carries its own effective `threshold`.
   *
   * Note: no early-return when the global threshold is 0/disabled — a location
   * with an explicit override should still surface (COALESCE handles it).
   */
  async getLowStockAlerts(groupId?: string | null, effectiveBranchIds?: string[] | null) {
    const globalThreshold = await this.getGlobalLowStockThreshold(groupId);
    const hasLocCol = await this.locationThresholdColExists();

    // Single raw query that covers BOTH cases:
    //  1. inventory_levels rows where available < effective threshold
    //  2. active locations with NO inventory_levels rows at all (0 stock)
    // Uses a LEFT JOIN from locations → levels so empty locations appear as NULLs.
    const thresholdSql = hasLocCol ? 'll.low_stock_threshold' : 'NULL::integer';
    // groupId is a session-validated UUID; still use a safe UUID check before raw interpolation
    const groupFilter = groupId && /^[0-9a-f-]{36}$/i.test(groupId)
      ? `AND ll.provider_id IN (SELECT lp.id FROM logistics_providers lp WHERE lp.group_id = '${groupId}')`
      : '';
    // Branch-scope isolation via effectiveBranchIds
    let branchFilter = '';
    if (effectiveBranchIds) {
      if (effectiveBranchIds.length === 0) {
        branchFilter = 'AND false';
      } else {
        const safeIds = effectiveBranchIds.filter(id => /^[0-9a-f-]{36}$/i.test(id));
        if (safeIds.length > 0) {
          branchFilter = `AND (ll.branch_id IS NULL OR ll.branch_id IN (${safeIds.map(id => `'${id}'`).join(', ')}))`;
        } else {
          // Fail closed: a non-empty scope where every id failed the UUID
          // check must not silently widen to "all branches".
          branchFilter = 'AND false';
        }
      }
    }

    const rows = await this.db.execute<{
      level_id: string | null;
      product_id: string | null;
      location_id: string;
      stock_count: number;
      reserved_count: number;
      product_name: string | null;
      location_name: string;
      effective_threshold: number;
    }>(sql.raw(`
      SELECT
        il.id AS level_id,
        il.product_id,
        ll.id AS location_id,
        COALESCE(il.stock_count, 0) AS stock_count,
        COALESCE(il.reserved_count, 0) AS reserved_count,
        p.name AS product_name,
        ll.name AS location_name,
        COALESCE(${thresholdSql}, ${globalThreshold}) AS effective_threshold
      FROM logistics_locations ll
      LEFT JOIN inventory_levels il ON il.location_id = ll.id
      LEFT JOIN products p ON p.id = il.product_id
      WHERE ll.status = 'ACTIVE'
        ${groupFilter}
        ${branchFilter}
        AND (
          (il.id IS NOT NULL AND (il.stock_count - il.reserved_count) < COALESCE(${thresholdSql}, ${globalThreshold}))
          OR
          (il.id IS NULL)
        )
      ORDER BY COALESCE(il.stock_count - il.reserved_count, 0) ASC
      LIMIT 50
    `));

    return {
      threshold: globalThreshold,
      items: rows.map((r) => ({
        // Empty locations have no level — use a synthetic key so the UI can render them.
        levelId: r.level_id ?? `empty-${r.location_id}`,
        productId: r.product_id ?? null,
        productName: r.product_name ?? (r.level_id ? 'Unknown product' : 'No stock received'),
        locationId: r.location_id,
        locationName: r.location_name ?? 'Unknown location',
        stockCount: Number(r.stock_count),
        reservedCount: Number(r.reserved_count),
        availableCount: Number(r.stock_count) - Number(r.reserved_count),
        threshold: Number(r.effective_threshold),
      })),
    };
  }

  /**
   * Set (or clear) a location's per-location low-stock alert threshold.
   * `threshold === null` clears the override so the location inherits the
   * org-wide threshold again. Wrapped in `withActor` — the write is captured by
   * the `logistics_locations` temporal-audit trigger (Pillar 4).
   */
  async setLocationLowStockThreshold(
    locationId: string,
    threshold: number | null,
    actor: SessionUser,
  ): Promise<void> {
    const hasLocCol = await this.locationThresholdColExists();
    if (!hasLocCol) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Per-location thresholds require migration 0143. Run migrations and restart.',
      });
    }
    await withActor(this.db, actor, async (tx) => {
      const updated = await tx
        .update(schema.logisticsLocations)
        .set({ lowStockThreshold: threshold, updatedAt: new Date() })
        .where(eq(schema.logisticsLocations.id, locationId))
        .returning({ id: schema.logisticsLocations.id });
      if (!updated[0]) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Location not found' });
      }
    });
  }

  /**
   * List every active location with its per-location low-stock override and
   * the resolved org-wide threshold. Drives the per-location threshold editor
   * on the inventory page — surfaces locations even when they hold zero
   * inventory so admins can pre-set alerts before stock arrives.
   */
  async listLocationThresholds(
    groupId?: string | null,
    effectiveBranchIds?: string[] | null,
  ): Promise<{
    globalThreshold: number;
    locations: Array<{
      id: string;
      name: string;
      providerName: string | null;
      providerKind: 'WAREHOUSE' | 'THIRD_PARTY' | null;
      lowStockThreshold: number | null;
      effectiveThreshold: number;
    }>;
  }> {
    const globalThreshold = await this.getGlobalLowStockThreshold(groupId);

    const hasLocCol = await this.locationThresholdColExists();

    // Same scoping shape as getLowStockAlerts: company via provider group,
    // branch via effectiveBranchIds (org-wide NULL-branch locations included).
    const conditions: SQL[] = [eq(schema.logisticsLocations.status, 'ACTIVE')];
    if (groupId) {
      conditions.push(
        sql`${schema.logisticsLocations.providerId} IN (
          SELECT lp.id FROM logistics_providers lp WHERE lp.group_id = ${groupId}
        )`,
      );
    }
    if (effectiveBranchIds) {
      if (effectiveBranchIds.length === 0) {
        conditions.push(sql`false`);
      } else {
        conditions.push(
          or(
            sql`${schema.logisticsLocations.branchId} IS NULL`,
            inArray(schema.logisticsLocations.branchId, effectiveBranchIds),
          )!,
        );
      }
    }

    const rows = await this.db
      .select({
        id: schema.logisticsLocations.id,
        name: schema.logisticsLocations.name,
        ...(hasLocCol ? { lowStockThreshold: schema.logisticsLocations.lowStockThreshold } : {}),
        providerName: schema.logisticsProviders.name,
        providerKind: schema.logisticsProviders.kind,
      })
      .from(schema.logisticsLocations)
      .leftJoin(
        schema.logisticsProviders,
        eq(schema.logisticsProviders.id, schema.logisticsLocations.providerId),
      )
      .where(and(...conditions))
      .orderBy(asc(schema.logisticsLocations.name));

    return {
      globalThreshold,
      locations: rows.map((r) => {
        const locThreshold = (r as { lowStockThreshold?: number | null }).lowStockThreshold ?? null;
        return {
          id: r.id,
          name: r.name,
          providerName: r.providerName ?? null,
          providerKind:
            r.providerKind === 'WAREHOUSE'
              ? ('WAREHOUSE' as const)
              : r.providerKind === 'THIRD_PARTY'
                ? ('THIRD_PARTY' as const)
                : null,
          lowStockThreshold: locThreshold,
          effectiveThreshold: locThreshold ?? globalThreshold,
        };
      }),
    };
  }

  // ============================================
  // Returns Queue — orders in RETURNED status
  // ============================================

  /**
   * List orders in RETURNED status at a specific location (or all).
   */
  async listReturnedOrders(locationId?: string, effectiveBranchIds?: string[] | null) {
    const conditions = [eq(schema.orders.status, 'RETURNED')];
    if (locationId) {
      conditions.push(eq(schema.orders.logisticsLocationId, locationId));
    }
    // Branch-scope isolation via effectiveBranchIds
    if (effectiveBranchIds) {
      if (effectiveBranchIds.length === 0) {
        conditions.push(sql`false`);
      } else {
        conditions.push(inArray(schema.orders.servicingBranchId, effectiveBranchIds));
      }
    }

    return this.db
      .select()
      .from(schema.orders)
      .where(and(...conditions))
      .orderBy(desc(schema.orders.updatedAt))
      .limit(100);
  }

  // ============================================
  // Stock Reconciliation — Ghost Stock Prevention
  // ============================================

  /**
   * Submit a stock reconciliation report.
   * If physical count !== digital count, locks dispatch at that location.
   */
  async createReconciliation(input: CreateReconciliationInput, actor: SessionUser) {
    // A discrepancy locks dispatch at the target location, and a TPL manager
    // cannot unlock (no resolve permission) — so a TPL must only be able to
    // reconcile their own warehouse, not freeze another company's dispatch.
    if (actor.role === 'TPL_MANAGER' && input.locationId !== actor.logisticsLocationId) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You can only submit reconciliations for your own location.',
      });
    }
    const result = await withActor(this.db, actor, async (tx) => {
      // Get the current digital count
      const levelRows = await tx
        .select()
        .from(schema.inventoryLevels)
        .where(
          and(
            eq(schema.inventoryLevels.productId, input.productId),
            eq(schema.inventoryLevels.locationId, input.locationId),
          ),
        )
        .limit(1);

      const digitalCount = levelRows[0]?.stockCount ?? 0;
      const discrepancy = input.physicalCount - digitalCount;

      const rows = await tx
        .insert(schema.stockReconciliations)
        .values({
          locationId: input.locationId,
          productId: input.productId,
          digitalCount,
          physicalCount: input.physicalCount,
          discrepancy,
          reasonCode: input.reasonCode,
          notes: input.notes ?? null,
          submittedBy: actor.id,
        })
        .returning();

      const reconciliation = rows[0];
      if (!reconciliation) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create reconciliation' });
      }

      // If there's a discrepancy, lock dispatch at this location
      if (discrepancy !== 0) {
        await tx
          .update(schema.logisticsLocations)
          .set({ dispatchLocked: true })
          .where(eq(schema.logisticsLocations.id, input.locationId));
      }

      return { reconciliation, discrepancy, digitalCount };
    });

    if (result.discrepancy !== 0) {
      this.events.emitToRoom('alerts', 'ghost-stock:detected', {
        reconciliationId: result.reconciliation.id,
        locationId: input.locationId,
        productId: input.productId,
        digitalCount: result.digitalCount,
        physicalCount: input.physicalCount,
        discrepancy: result.discrepancy,
        reasonCode: input.reasonCode,
      });
    }

    return result.reconciliation;
  }

  /**
   * Resolve a reconciliation — approve adjusts stock, reject keeps current.
   * Unlocks dispatch at the location.
   */
  async resolveReconciliation(input: ResolveReconciliationInput, actor: SessionUser) {
    return withActor(this.db, actor, async (tx) => {
      // FOR UPDATE: serialise concurrent resolutions of the same reconciliation.
      const rows = await tx
        .select()
        .from(schema.stockReconciliations)
        .where(eq(schema.stockReconciliations.id, input.reconciliationId))
        .for('update')
        .limit(1);

      const reconciliation = rows[0];
      if (!reconciliation) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Reconciliation not found' });
      }

      if (reconciliation.reconciliationStatus !== 'PENDING') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Reconciliation already resolved' });
      }

      // Four-eyes: the submitter cannot approve their own count. Admin-class
      // may override (single-operator branches).
      if (reconciliation.submittedBy === actor.id && !isAdminLevel(actor)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You cannot resolve a reconciliation you submitted. Ask another stock authority to review it.',
        });
      }

      if (input.approved) {
        // Apply the counted DISCREPANCY as a relative adjustment, never the
        // absolute physical count: the count was taken at submission time and
        // deliveries/transfers may have moved stock since. Writing the stale
        // absolute would resurrect (or vanish) every unit moved in between.
        const updated = await tx
          .update(schema.inventoryLevels)
          .set({
            stockCount: sql`GREATEST(${schema.inventoryLevels.stockCount} + ${reconciliation.discrepancy}, 0)`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.inventoryLevels.productId, reconciliation.productId),
              eq(schema.inventoryLevels.locationId, reconciliation.locationId),
            ),
          )
          .returning({ stockCount: schema.inventoryLevels.stockCount });
        if (updated[0]) {
          this.logger.log(
            `Reconciliation ${reconciliation.id} approved: applied discrepancy ${reconciliation.discrepancy} at location ${reconciliation.locationId}, stock now ${updated[0].stockCount}.`,
          );
        }

        // Log adjustment movement
        await tx.insert(schema.stockMovements).values({
          productId: reconciliation.productId,
          movementType: 'ADJUSTMENT',
          quantity: reconciliation.discrepancy,
          fromLocationId: reconciliation.discrepancy < 0 ? reconciliation.locationId : undefined,
          toLocationId: reconciliation.discrepancy > 0 ? reconciliation.locationId : undefined,
          referenceId: reconciliation.id,
          reason: `Stock reconciliation: ${reconciliation.reasonCode}. ${reconciliation.notes ?? ''}`.trim(),
          actorId: actor.id,
        });
      }

      // Update reconciliation status
      await tx
        .update(schema.stockReconciliations)
        .set({
          reconciliationStatus: input.approved ? 'APPROVED' : 'REJECTED',
          approvedBy: actor.id,
          resolvedAt: new Date(),
        })
        .where(eq(schema.stockReconciliations.id, input.reconciliationId));

      // Check if there are other pending reconciliations for this location
      const pendingRows = await tx
        .select({ count: count() })
        .from(schema.stockReconciliations)
        .where(
          and(
            eq(schema.stockReconciliations.locationId, reconciliation.locationId),
            eq(schema.stockReconciliations.reconciliationStatus, 'PENDING'),
          ),
        );

      const pendingCount = pendingRows[0]?.count ?? 0;

      // Unlock dispatch if no more pending reconciliations
      if (pendingCount === 0) {
        await tx
          .update(schema.logisticsLocations)
          .set({ dispatchLocked: false })
          .where(eq(schema.logisticsLocations.id, reconciliation.locationId));
      }

      return { success: true, dispatchUnlocked: pendingCount === 0 };
    });
  }

  /**
   * List reconciliation records for a location.
   */
  async listReconciliations(locationId?: string, effectiveBranchIds?: string[] | null) {
    const conditions = [];
    if (locationId) {
      conditions.push(eq(schema.stockReconciliations.locationId, locationId));
    }
    // Branch-scope isolation via effectiveBranchIds
    if (effectiveBranchIds) {
      if (effectiveBranchIds.length === 0) {
        conditions.push(sql`false`);
      } else {
        const inClause = sql.join(effectiveBranchIds.map(id => sql`${id}`), sql`, `);
        conditions.push(
          sql`${schema.stockReconciliations.locationId} IN (
            SELECT ll.id FROM logistics_locations ll
            WHERE ll.branch_id IS NULL OR ll.branch_id IN (${inClause})
          )`,
        );
      }
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    return this.db
      .select()
      .from(schema.stockReconciliations)
      .where(whereClause)
      .orderBy(desc(schema.stockReconciliations.createdAt))
      .limit(50);
  }

  /**
   * Check if dispatch is locked at a location.
   */
  async isDispatchLocked(locationId: string) {
    const rows = await this.db
      .select({ dispatchLocked: schema.logisticsLocations.dispatchLocked })
      .from(schema.logisticsLocations)
      .where(eq(schema.logisticsLocations.id, locationId))
      .limit(1);

    return rows[0]?.dispatchLocked ?? false;
  }

  // ── Order lifecycle inventory integrity (global + per-location) ─────────────

  /**
   * Load order line quantities, expanding bundle products into their component
   * products. If product A is a bundle of (B×2, C×1) and the order has A×3,
   * the returned map contains B→6, C→3 (not A→3). Standalone products pass
   * through unchanged. This is the single chokepoint — every inventory op
   * (assert, reserve, release, deliver, FIFO) calls this, so bundle awareness
   * propagates automatically.
   */
  private async loadAggregatedOrderLineQuantities(
    orderId: string,
    ex: InventoryDbTx | PostgresJsDatabase<typeof schema> = this.db,
  ): Promise<Map<string, number>> {
    const rows = await ex
      .select({
        productId: schema.orderItems.productId,
        quantity: schema.orderItems.quantity,
      })
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, orderId));

    return this.expandLineQuantities(rows, ex);
  }

  /**
   * Bundle-expand an arbitrary set of (productId, quantity) lines. Partial
   * delivery attributes a delivered subset of an order's lines, so expansion
   * must work on any line set, not just a whole order. Accepts the caller's
   * tx so mid-transaction line edits see their own uncommitted rows.
   */
  private async expandLineQuantities(
    rows: Array<{ productId: string; quantity: number }>,
    ex: InventoryDbTx | PostgresJsDatabase<typeof schema> = this.db,
  ): Promise<Map<string, number>> {
    if (rows.length === 0) return new Map();

    // Check which of these products are bundles (have components)
    const productIds = [...new Set(rows.map((r) => r.productId))];
    const bundleRows = await ex
      .select({
        bundleProductId: schema.productBundleComponents.bundleProductId,
        componentProductId: schema.productBundleComponents.componentProductId,
        quantity: schema.productBundleComponents.quantity,
      })
      .from(schema.productBundleComponents)
      .where(inArray(schema.productBundleComponents.bundleProductId, productIds));

    // Group bundle components by bundle product ID
    const bundleMap = new Map<string, Array<{ componentProductId: string; quantity: number }>>();
    for (const row of bundleRows) {
      let components = bundleMap.get(row.bundleProductId);
      if (!components) {
        components = [];
        bundleMap.set(row.bundleProductId, components);
      }
      components.push({ componentProductId: row.componentProductId, quantity: row.quantity });
    }

    // Expand: bundle items → component items; standalone items pass through
    const byProduct = new Map<string, number>();
    for (const row of rows) {
      const components = bundleMap.get(row.productId);
      if (components) {
        // Bundle product — expand into component quantities
        for (const comp of components) {
          const need = row.quantity * comp.quantity;
          byProduct.set(comp.componentProductId, (byProduct.get(comp.componentProductId) ?? 0) + need);
        }
      } else {
        // Standalone product — pass through
        byProduct.set(row.productId, (byProduct.get(row.productId) ?? 0) + row.quantity);
      }
    }
    return byProduct;
  }

  /**
   * CONFIRMED gate: total (stock − reserved) across all locations and FIFO batch
   * remaining must cover every product on the order.
   */
  async assertGlobalAvailabilityForOrder(orderId: string): Promise<void> {
    const byProduct = await this.loadAggregatedOrderLineQuantities(orderId);
    if (byProduct.size === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Order has no line items to confirm against inventory.' });
    }

    // Multi-country LOCKSTEP with FIFO consumption: the FIFO batch check below
    // MUST count only the order's country pool, exactly as consumeFifoRemaining
    // draws only that pool. Without this, a GHS order could pass the confirm gate
    // on NGN batches and then fail at delivery — a split-brain "confirmed but
    // unfulfillable" bug. Defaults to NGN (single-currency unchanged).
    const orderCurrency = await this.resolveOrderCurrency(orderId);

    // Previously this iterated `byProduct` and ran two queries PER product
    // (`inventoryLevels` + `stockBatches`) sequentially — N×2 round-trips
    // dominate the CONFIRM latency on a remote DB. Two batched aggregate
    // queries (one per scope) drop it to a constant 2 round-trips that run
    // in parallel. We `GROUP BY product_id` and `SUM(...)` server-side so
    // we only pull one row per product, regardless of how many locations
    // / batches each one has.
    const productIds = [...byProduct.keys()];
    const [shelfRows, batchRows] = await Promise.all([
      // Multi-country: scope the shelf aggregate to the order's country too, so
      // the shelf gate and the FIFO gate describe the SAME country pool. Country
      // is derived location → provider (inventory_levels carries no currency by
      // design). Without this the shelf sum would count NGN-warehouse stock for
      // a GHS order (gate looser than fulfillment).
      this.db
        .select({
          productId: schema.inventoryLevels.productId,
          available: sql<number>`COALESCE(SUM(${schema.inventoryLevels.stockCount} - ${schema.inventoryLevels.reservedCount}), 0)::int`,
        })
        .from(schema.inventoryLevels)
        .innerJoin(
          schema.logisticsLocations,
          eq(schema.logisticsLocations.id, schema.inventoryLevels.locationId),
        )
        .innerJoin(
          schema.logisticsProviders,
          eq(schema.logisticsProviders.id, schema.logisticsLocations.providerId),
        )
        .where(
          and(
            inArray(schema.inventoryLevels.productId, productIds),
            eq(schema.logisticsProviders.currencyCode, orderCurrency),
          ),
        )
        .groupBy(schema.inventoryLevels.productId),
      this.db
        .select({
          productId: schema.stockBatches.productId,
          remaining: sql<number>`COALESCE(SUM(${schema.stockBatches.remainingQuantity}), 0)::int`,
        })
        .from(schema.stockBatches)
        .where(
          and(
            inArray(schema.stockBatches.productId, productIds),
            // Lockstep with FIFO consumption — same country pool only.
            eq(schema.stockBatches.currencyCode, orderCurrency),
          ),
        )
        .groupBy(schema.stockBatches.productId),
    ]);

    const shelfByProduct = new Map<string, number>();
    for (const row of shelfRows) shelfByProduct.set(row.productId, Number(row.available) || 0);
    const fifoByProduct = new Map<string, number>();
    for (const row of batchRows) fifoByProduct.set(row.productId, Number(row.remaining) || 0);

    for (const [productId, need] of byProduct) {
      const shelfAvailable = shelfByProduct.get(productId) ?? 0;
      if (shelfAvailable < need) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Cannot confirm: insufficient sellable shelf stock for this order (need ${need}, have ${shelfAvailable} across locations).`,
        });
      }
      const fifoAvailable = fifoByProduct.get(productId) ?? 0;
      if (fifoAvailable < need) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Cannot confirm: insufficient FIFO batch remaining for a product on this order (need ${need}, have ${fifoAvailable}).`,
        });
      }
    }
  }

  /**
   * ALLOCATED gate: each line must fit in unreserved stock at the chosen 3PL location.
   */
  async assertLocationCanFulfillOrder(orderId: string, locationId: string): Promise<void> {
    const byProduct = await this.loadAggregatedOrderLineQuantities(orderId);
    if (byProduct.size === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Order has no line items to allocate.' });
    }

    const productIds = [...byProduct.keys()];
    const shelfAgg = await this.db
      .select({
        productId: schema.inventoryLevels.productId,
        available: sql<number>`COALESCE(
          SUM(${schema.inventoryLevels.stockCount} - ${schema.inventoryLevels.reservedCount}),
          0
        )::int`,
      })
      .from(schema.inventoryLevels)
      .where(
        and(
          eq(schema.inventoryLevels.locationId, locationId),
          inArray(schema.inventoryLevels.productId, productIds),
        ),
      )
      .groupBy(schema.inventoryLevels.productId);

    const availableByProduct = new Map<string, number>();
    for (const row of shelfAgg) {
      availableByProduct.set(row.productId, Number(row.available) || 0);
    }

    for (const [productId, need] of byProduct) {
      const avail = availableByProduct.get(productId) ?? 0;
      if (avail < need) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            avail <= 0
              ? 'This logistics company location has no sellable shelf stock for a product on the order. Receive stock (intake or verified transfer) before allocating.'
              : `Insufficient stock at the selected location for this order (available ${avail}, need ${need} for one SKU).`,
        });
      }
    }
  }

  /**
   * ALLOCATED side effect: bump reserved_count at the 3PL and append ALLOCATION movements in one transaction.
   */
  /**
   * True when this order's reservation was already released while it was with
   * logistics (auto after N days, or manually; migration 0362). Every release
   * path checks this first: releasing again would take units reserved by
   * OTHER live orders at the same location.
   */
  private async reservationAlreadyReleased(
    orderId: string,
    ex: InventoryDbTx | PostgresJsDatabase<typeof schema> = this.db,
  ): Promise<boolean> {
    const [row] = await ex
      .select({ releasedAt: schema.orders.reservationReleasedAt })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    return !!row?.releasedAt;
  }

  async reserveForAllocateWithMovements(orderId: string, locationId: string, actor: SessionUser): Promise<void> {
    await withActor(this.db, actor, async (tx) => {
      await this.reserveOrderStockInTx(tx, orderId, locationId, actor.id);
    });
  }

  /**
   * Transaction-scoped reservation: reads the order's CURRENT lines through
   * the caller's tx (so a same-tx item edit reserves the NEW quantities) and
   * throws on insufficient free stock — the caller's whole tx rolls back.
   */
  async reserveOrderStockInTx(
    tx: InventoryDbTx,
    orderId: string,
    locationId: string,
    actorId: string,
  ): Promise<void> {
    const byProduct = await this.loadAggregatedOrderLineQuantities(orderId, tx);
    if (byProduct.size === 0) return;

    {
      for (const [productId, qty] of byProduct) {
        const rows = await tx
          .select()
          .from(schema.inventoryLevels)
          .where(
            and(
              eq(schema.inventoryLevels.productId, productId),
              eq(schema.inventoryLevels.locationId, locationId),
            ),
          )
          .orderBy(
            desc(
              sql`(${schema.inventoryLevels.stockCount} - ${schema.inventoryLevels.reservedCount})`,
            ),
          )
          .for('update');

        if (rows.length === 0) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Inventory row disappeared between validation and reservation.',
          });
        }

        const totalFree = rows.reduce(
          (sum, r) => sum + (r.stockCount - r.reservedCount),
          0,
        );
        if (totalFree < qty) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Stock changed while allocating. Not enough free units left at this location.',
          });
        }

        let remaining = qty;
        for (const level of rows) {
          if (remaining <= 0) break;
          const free = level.stockCount - level.reservedCount;
          if (free <= 0) continue;
          const add = Math.min(remaining, free);
          await tx
            .update(schema.inventoryLevels)
            .set({
              reservedCount: sql`${schema.inventoryLevels.reservedCount} + ${add}`,
              updatedAt: new Date(),
            })
            .where(eq(schema.inventoryLevels.id, level.id));
          remaining -= add;
        }
        if (remaining > 0) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Stock changed while allocating. Not enough free units left at this location.',
          });
        }

        await tx.insert(schema.stockMovements).values({
          productId,
          movementType: 'ALLOCATION',
          quantity: qty,
          toLocationId: locationId,
          referenceId: orderId,
          reason: `Allocated to logistics company for order ${orderId}`,
          actorId,
        });
      }
    }

    // The order holds its reservation again (reallocation, retrack back into
    // transit): clear any earlier release so the next exit releases it.
    await tx
      .update(schema.orders)
      .set({ reservationReleasedAt: null })
      .where(and(eq(schema.orders.id, orderId), sql`${schema.orders.reservationReleasedAt} IS NOT NULL`));
  }

  /**
   * Release the ENTIRE reservation for an order's current lines within the
   * caller's tx, clamped to what is actually reserved (legacy orders whose
   * reservation drifted under the pre-2026-07 edit bug never block). Used by
   * the item-edit flow: release old lines, replace items, re-reserve new.
   */
  async releaseOrderReservationInTx(
    tx: InventoryDbTx,
    orderId: string,
    locationId: string,
  ): Promise<void> {
    if (await this.reservationAlreadyReleased(orderId, tx)) return;
    const byProduct = await this.loadAggregatedOrderLineQuantities(orderId, tx);
    for (const [productId, qty] of byProduct) {
      await this.releaseReservedAtLocationInTx(tx, productId, locationId, qty);
    }
  }

  /**
   * Release the reserved stock of ONE order that is still with logistics,
   * without changing its status (migration 0362). Used by the N-days auto
   * release and by authorised users. Idempotent: an order that is no longer
   * with logistics, or was already released, is left alone (returns false).
   * The release is clamped to what is actually reserved at the location.
   * Records a RESERVATION stock movement per product (same convention as the
   * reallocation release), the release time on the order, and a timeline entry.
   */
  async releaseHeldReservation(
    orderId: string,
    actor: { id: string; name?: string | null },
    reason: string,
    opts?: { automatic?: boolean },
  ): Promise<boolean> {
    const automatic = opts?.automatic === true;
    const released = await withActor(this.db, { id: actor.id }, async (tx) => {
      const [order] = await tx
        .select({
          status: schema.orders.status,
          locationId: schema.orders.logisticsLocationId,
          releasedAt: schema.orders.reservationReleasedAt,
          branchId: schema.orders.branchId,
        })
        .from(schema.orders)
        .where(eq(schema.orders.id, orderId))
        .for('update');
      if (
        !order ||
        !order.locationId ||
        order.releasedAt ||
        !['AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT'].includes(order.status)
      ) {
        return false;
      }
      const byProduct = await this.loadAggregatedOrderLineQuantities(orderId, tx);
      for (const [productId, qty] of byProduct) {
        await this.releaseReservedAtLocationInTx(tx, productId, order.locationId, qty);
        await tx.insert(schema.stockMovements).values({
          productId,
          movementType: 'RESERVATION',
          quantity: qty,
          fromLocationId: order.locationId,
          referenceId: orderId,
          reason: `Reservation released (order still with logistics): ${reason}`,
          actorId: actor.id,
        });
      }
      await tx
        .update(schema.orders)
        .set({ reservationReleasedAt: new Date() })
        .where(eq(schema.orders.id, orderId));
      await tx.insert(schema.orderTimelineEvents).values({
        orderId,
        eventType: 'STOCK_RESERVATION_RELEASED',
        // Automatic releases are written as "System" (no user row), like the
        // other automated timeline entries.
        actorId: automatic ? null : actor.id,
        actorName: automatic ? 'System' : (actor.name ?? null),
        description: `Reserved stock released, the order stays with logistics. ${reason}`,
        metadata: { reason },
        branchId: order.branchId ?? null,
      });
      return true;
    });
    return released;
  }

  /**
   * Manual release by an authorised user (`inventory.reservations.release`):
   * release the reserved stock of the selected orders, which stay with
   * logistics. Orders outside the caller's company are refused per order.
   */
  async releaseHeldReservations(
    orderIds: string[],
    actor: SessionUser,
    reason: string,
    effectiveBranchIds?: string[] | null,
  ): Promise<{ released: number; skipped: number; total: number }> {
    const inScope = await this.db
      .select({ id: schema.orders.id })
      .from(schema.orders)
      .where(
        and(
          inArray(schema.orders.id, orderIds),
          ...(effectiveBranchIds && effectiveBranchIds.length > 0
            ? [inArray(schema.orders.servicingBranchId, effectiveBranchIds)]
            : []),
        ),
      );
    let released = 0;
    for (const { id } of inScope) {
      if (await this.releaseHeldReservation(id, { id: actor.id, name: actor.name }, `Released by ${actor.name ?? 'staff'}: ${reason}`)) {
        released += 1;
      }
    }
    return { released, skipped: orderIds.length - released, total: orderIds.length };
  }

  /**
   * Which orders hold the reserved stock of one product at one logistics
   * location (reserved-stock ticket 2026-11-12). An order reserves its lines
   * (bundles expanded to components) when allocated, and holds them while
   * AGENT_ASSIGNED / DISPATCHED / IN_TRANSIT. `unlinkedReserved` is reserved
   * stock with no live order behind it (drift), shown so it is never hidden.
   */
  async listReservationHolders(
    productId: string,
    locationId: string,
    effectiveBranchIds?: string[] | null,
    groupId?: string | null,
  ): Promise<{
    reserved: number;
    heldByOrders: number;
    unlinkedReserved: number;
    /** Company rule: reservations are released after this many days (0 = never). */
    releaseAfterDays: number;
    orders: Array<{
      orderId: string;
      orderNumber: string;
      status: string;
      allocatedAt: string | null;
      daysWaiting: number | null;
      overdue: boolean;
      quantity: number;
      closerName: string | null;
    }>;
  }> {
    if (groupId) {
      const [product] = await this.db
        .select({ groupId: schema.products.groupId })
        .from(schema.products)
        .where(eq(schema.products.id, productId))
        .limit(1);
      if (!product || (product.groupId && product.groupId !== groupId)) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Product not found' });
      }
    }
    const branchFilter =
      effectiveBranchIds && effectiveBranchIds.length > 0
        ? sql`AND o.servicing_branch_id IN (${sql.join(effectiveBranchIds.map((id) => sql`${id}::uuid`), sql`, `)})`
        : sql``;
    const rows = (await this.db.execute(sql`
      SELECT o.id AS order_id, o.order_number, bg.order_prefix, o.status, o.allocated_at,
             u.name AS closer_name,
             sum(oi.quantity * coalesce(bc.quantity, 1))::int AS qty
      FROM orders o
      JOIN order_items oi ON oi.order_id = o.id
      LEFT JOIN product_bundle_components bc ON bc.bundle_product_id = oi.product_id
      LEFT JOIN users u ON u.id = o.assigned_cs_id
      LEFT JOIN branches b ON b.id = o.servicing_branch_id
      LEFT JOIN branch_groups bg ON bg.id = b.group_id
      WHERE o.status IN ('AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT')
        AND o.reservation_released_at IS NULL
        AND o.logistics_location_id = ${locationId}::uuid
        AND coalesce(bc.component_product_id, oi.product_id) = ${productId}::uuid
        ${branchFilter}
      GROUP BY o.id, o.order_number, bg.order_prefix, o.status, o.allocated_at, u.name
      ORDER BY o.allocated_at NULLS FIRST, o.order_number
    `)) as unknown as Array<{
      order_id: string;
      order_number: number;
      order_prefix: string | null;
      status: string;
      allocated_at: Date | string | null;
      closer_name: string | null;
      qty: number;
    }>;

    const [level] = await this.db
      .select({ reserved: sql<number>`coalesce(sum(${schema.inventoryLevels.reservedCount}), 0)::int` })
      .from(schema.inventoryLevels)
      .where(
        and(
          eq(schema.inventoryLevels.productId, productId),
          eq(schema.inventoryLevels.locationId, locationId),
        ),
      );

    const releaseAfterDays = resolveReservationReleaseDays(
      await this.settings.get(RESERVATION_RELEASE_SETTING_KEY, groupId ?? null),
    );
    const now = new Date();
    const orders = rows.map((r) => {
      const allocatedAt = r.allocated_at ? new Date(r.allocated_at).toISOString() : null;
      return {
        orderId: r.order_id,
        orderNumber: formatOrderNumber(Number(r.order_number), r.order_prefix),
        status: r.status,
        allocatedAt,
        daysWaiting: daysSinceAllocation(allocatedAt, now),
        overdue: releaseAfterDays > 0 && isOverdueAllocation(r.status, allocatedAt, now, releaseAfterDays),
        quantity: Number(r.qty ?? 0),
        closerName: r.closer_name,
      };
    });
    const reserved = Number(level?.reserved ?? 0);
    const heldByOrders = orders.reduce((sum, o) => sum + o.quantity, 0);
    return {
      reserved,
      heldByOrders,
      unlinkedReserved: Math.max(0, reserved - heldByOrders),
      releaseAfterDays,
      orders,
    };
  }

  /**
   * Reverse {@link reserveForAllocateWithMovements} at a prior 3PL when reallocating ALLOCATED → ALLOCATED.
   */
  async releaseAllocationReserveAtLocation(orderId: string, locationId: string, actor: SessionUser): Promise<void> {
    // Already released after N days with logistics (or manually): nothing held.
    if (await this.reservationAlreadyReleased(orderId)) return;
    const byProduct = await this.loadAggregatedOrderLineQuantities(orderId);
    if (byProduct.size === 0) return;

    await withActor(this.db, actor, async (tx) => {
      for (const [productId, qty] of byProduct) {
        // FOR UPDATE: a double-fired release (reallocation racing the delivery
        // path) reading stale reservedCount would decrement below zero and
        // trip the 0272 CHECK constraint mid-flow.
        const rows = await tx
          .select()
          .from(schema.inventoryLevels)
          .where(
            and(
              eq(schema.inventoryLevels.productId, productId),
              eq(schema.inventoryLevels.locationId, locationId),
            ),
          )
          .orderBy(desc(schema.inventoryLevels.reservedCount))
          .for('update');

        if (rows.length === 0) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Inventory row missing at prior allocation location during reallocation.',
          });
        }
        const totalReserved = rows.reduce((sum, r) => sum + r.reservedCount, 0);
        if (totalReserved < qty) {
          throw new TRPCError({
            code: 'CONFLICT',
            message:
              'Cannot reallocate: reserved quantity at the prior location is below this order (inventory may have been adjusted).',
          });
        }

        let remaining = qty;
        for (const level of rows) {
          if (remaining <= 0) break;
          const take = Math.min(remaining, level.reservedCount);
          if (take <= 0) continue;
          await tx
            .update(schema.inventoryLevels)
            .set({
              reservedCount: sql`${schema.inventoryLevels.reservedCount} - ${take}`,
              updatedAt: new Date(),
            })
            .where(eq(schema.inventoryLevels.id, level.id));
          remaining -= take;
        }

        // RESERVATION type, not ADJUSTMENT: releasing a reservation changes no
        // stock_count, and positive ADJUSTMENTs are summed into stock-in
        // aggregates — every reallocation would inflate the location's in/out
        // ledger with no physical movement.
        await tx.insert(schema.stockMovements).values({
          productId,
          movementType: 'RESERVATION',
          quantity: qty,
          fromLocationId: locationId,
          referenceId: orderId,
          reason: `Reallocation: released logistics company reservation for order ${orderId}`,
          actorId: actor.id,
        });
      }
    });
  }

  /**
   * DELIVERED: consume FIFO batches, decrement shelf + reserved at the fulfillment location,
   * and append DELIVERY movements — one atomic transaction with actor attribution.
   */
  async completeDeliveryInventory(
    orderId: string,
    logisticsLocationId: string,
    actor: SessionUser,
    opts?: {
      /**
       * Release this order's allocation reserve (default true). Pass false for
       * graduated cart / follow-up copies: they were never reserved, and the
       * release would take units reserved by OTHER live orders at the same
       * location (prod 2026-11-12: ~112 units under-reserved this way).
       */
      releaseReservation?: boolean;
    },
  ): Promise<{ landedCost: number }> {
    const releaseReservation =
      opts?.releaseReservation !== false && !(await this.reservationAlreadyReleased(orderId));
    const byProduct = await this.loadAggregatedOrderLineQuantities(orderId);
    if (byProduct.size === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Order has no line items for delivery.' });
    }

    // Multi-country: consume FIFO only from the order's country pool so a GHS
    // delivery draws GHS batches and COGS stays country-coherent.
    const orderCurrency = await this.resolveOrderCurrency(orderId);

    let landedCost = 0;
    await withActor(this.db, actor, async (tx) => {
      landedCost = 0; // reset on tx retry
      for (const [productId, lineQty] of byProduct) {
        landedCost += await this.consumeFifoRemainingInTx(
          tx,
          productId,
          lineQty,
          'Cannot record delivery: insufficient FIFO batch remaining for a product on this order.',
          orderCurrency,
        );

        await tx.insert(schema.stockMovements).values({
          productId,
          movementType: 'DELIVERY',
          quantity: -lineQty,
          fromLocationId: logisticsLocationId,
          referenceId: orderId,
          reason: `Delivered: order ${orderId}`,
          actorId: actor.id,
        });

        await this.deductShelfStockInTx(tx, productId, logisticsLocationId, lineQty, {
          missingLevel:
            'Cannot record delivery: no inventory level at the fulfillment location for a product on this order.',
          insufficient: 'Cannot record delivery: shelf count at location is below shipped quantity.',
        });

        if (releaseReservation) {
          await this.releaseReservedAtLocationInTx(tx, productId, logisticsLocationId, lineQty);
        }
      }
    });

    for (const productId of byProduct.keys()) {
      this.scheduleLowStockCheck(productId, logisticsLocationId);
    }
    return { landedCost };
  }

  /**
   * Credit `qty` units of shelf stock at a location as a single atomic upsert.
   * Backed by the unique index on (product_id, location_id) from migration
   * 0276, so concurrent first-time credits can never create duplicate level
   * rows and the increment needs no prior read.
   */
  async creditShelfStockInTx(
    tx: InventoryDbTx,
    productId: string,
    locationId: string,
    qty: number,
  ): Promise<void> {
    await tx
      .insert(schema.inventoryLevels)
      .values({
        productId,
        locationId,
        stockCount: qty,
        reservedCount: 0,
        status: 'AVAILABLE',
      })
      .onConflictDoUpdate({
        target: [schema.inventoryLevels.productId, schema.inventoryLevels.locationId],
        set: {
          stockCount: sql`${schema.inventoryLevels.stockCount} + ${qty}`,
          updatedAt: new Date(),
        },
      });
  }

  /**
   * Decrement shelf stock_count for a product at a location across its level
   * rows (largest first), under FOR UPDATE. Throws when no level row exists or
   * the combined count is below `qty`.
   */
  private async deductShelfStockInTx(
    tx: InventoryDbTx,
    productId: string,
    locationId: string,
    qty: number,
    messages: { missingLevel: string; insufficient: string },
  ): Promise<void> {
    const levelRows = await tx
      .select()
      .from(schema.inventoryLevels)
      .where(
        and(
          eq(schema.inventoryLevels.productId, productId),
          eq(schema.inventoryLevels.locationId, locationId),
        ),
      )
      .orderBy(desc(schema.inventoryLevels.stockCount))
      .for('update');

    if (levelRows.length === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: messages.missingLevel });
    }

    const totalStock = levelRows.reduce((sum, r) => sum + r.stockCount, 0);
    if (totalStock < qty) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: messages.insufficient });
    }

    let stockRemaining = qty;
    for (const level of levelRows) {
      if (stockRemaining <= 0) break;
      const take = Math.min(stockRemaining, level.stockCount);
      if (take <= 0) continue;
      await tx
        .update(schema.inventoryLevels)
        .set({
          stockCount: sql`${schema.inventoryLevels.stockCount} - ${take}`,
          updatedAt: new Date(),
        })
        .where(eq(schema.inventoryLevels.id, level.id));
      stockRemaining -= take;
    }
  }

  /**
   * Release up to `qty` reserved units for a product at a location, clamped to
   * what is actually reserved (never drives reserved_count negative).
   */
  private async releaseReservedAtLocationInTx(
    tx: InventoryDbTx,
    productId: string,
    locationId: string,
    qty: number,
  ): Promise<void> {
    const rows = await tx
      .select()
      .from(schema.inventoryLevels)
      .where(
        and(
          eq(schema.inventoryLevels.productId, productId),
          eq(schema.inventoryLevels.locationId, locationId),
        ),
      )
      .orderBy(desc(schema.inventoryLevels.reservedCount))
      .for('update');

    const totalReserved = rows.reduce((sum, r) => sum + r.reservedCount, 0);
    let resRemaining = Math.min(qty, totalReserved);
    for (const level of rows) {
      if (resRemaining <= 0) break;
      const take = Math.min(resRemaining, level.reservedCount);
      if (take <= 0) continue;
      await tx
        .update(schema.inventoryLevels)
        .set({
          reservedCount: sql`${schema.inventoryLevels.reservedCount} - ${take}`,
          updatedAt: new Date(),
        })
        .where(eq(schema.inventoryLevels.id, level.id));
      resRemaining -= take;
    }
  }

  /**
   * PARTIALLY_DELIVERED: some units reached the customer, the rest came back
   * to the 3PL with the rider. `deliveredUnits` is the operator-entered total
   * across the order's lines, so units are attributed to lines in listed order
   * (earlier lines deliver first) and bundle-expanded per line. Delivered
   * units consume FIFO batches and shelf stock exactly like a full delivery;
   * undelivered units stay on the shelf. The order leaves the logistics
   * pipeline here, so the FULL reservation is released.
   */
  async completePartialDeliveryInventory(
    orderId: string,
    logisticsLocationId: string,
    deliveredUnits: number,
    actor: SessionUser,
  ): Promise<{ landedCost: number }> {
    const lines = await this.db
      .select({
        productId: schema.orderItems.productId,
        quantity: schema.orderItems.quantity,
      })
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, orderId));

    if (lines.length === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Order has no line items for delivery.' });
    }
    if (!Number.isInteger(deliveredUnits) || deliveredUnits <= 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Partial delivery requires a positive whole number of delivered units.',
      });
    }

    // Attribute delivered units to lines in listed order, clamped to the order total.
    let unitsLeft = deliveredUnits;
    const deliveredLines: Array<{ productId: string; quantity: number }> = [];
    for (const line of lines) {
      if (unitsLeft <= 0) break;
      const take = Math.min(unitsLeft, line.quantity);
      deliveredLines.push({ productId: line.productId, quantity: take });
      unitsLeft -= take;
    }

    const deliveredByProduct = await this.expandLineQuantities(deliveredLines);
    const fullByProduct = await this.expandLineQuantities(lines);

    // Multi-country: consume FIFO only from the order's country pool, exactly as
    // the full-delivery path does. Without this a foreign-currency partial
    // delivery would draw (and mis-cost) another country's batches.
    const orderCurrency = await this.resolveOrderCurrency(orderId);

    let landedCost = 0;
    await withActor(this.db, actor, async (tx) => {
      landedCost = 0; // reset on tx retry
      for (const [productId, qty] of deliveredByProduct) {
        landedCost += await this.consumeFifoRemainingInTx(
          tx,
          productId,
          qty,
          'Cannot record partial delivery: insufficient FIFO batch remaining for a product on this order.',
          orderCurrency,
        );

        await tx.insert(schema.stockMovements).values({
          productId,
          movementType: 'DELIVERY',
          quantity: -qty,
          fromLocationId: logisticsLocationId,
          referenceId: orderId,
          reason: `Partially delivered: ${qty} of order ${orderId}`,
          actorId: actor.id,
        });

        await this.deductShelfStockInTx(tx, productId, logisticsLocationId, qty, {
          missingLevel:
            'Cannot record partial delivery: no inventory level at the fulfillment location for a product on this order.',
          insufficient:
            'Cannot record partial delivery: shelf count at location is below the delivered quantity.',
        });
      }

      // The whole reservation goes: delivered units left the shelf above, and
      // the returned units are back on the shelf as free (unreserved) stock.
      // Skipped when the reservation was already released (migration 0362).
      if (!(await this.reservationAlreadyReleased(orderId, tx))) {
        for (const [productId, qty] of fullByProduct) {
          await this.releaseReservedAtLocationInTx(tx, productId, logisticsLocationId, qty);
        }
      }
    });

    for (const productId of deliveredByProduct.keys()) {
      this.scheduleLowStockCheck(productId, logisticsLocationId);
    }
    return { landedCost };
  }

  /**
   * WRITTEN_OFF: goods physically lost or damaged after a failed delivery.
   * Stock is only ever deducted at DELIVERED, and a written-off order never
   * got there, so this is the point where the units actually leave the books:
   * consume FIFO batches and decrement shelf stock at the logistics location.
   * The order's reservation was already released when it entered RETURNED.
   */
  async writeOffOrderStock(
    orderId: string,
    logisticsLocationId: string,
    actor: SessionUser,
  ): Promise<void> {
    const byProduct = await this.loadAggregatedOrderLineQuantities(orderId);
    if (byProduct.size === 0) return;

    // Multi-country: write off from the order's own country pool only.
    const orderCurrency = await this.resolveOrderCurrency(orderId);

    await withActor(this.db, actor, async (tx) => {
      for (const [productId, lineQty] of byProduct) {
        await this.consumeFifoRemainingInTx(
          tx,
          productId,
          lineQty,
          'Cannot write off: insufficient FIFO batch remaining for a product on this order.',
          orderCurrency,
        );

        await tx.insert(schema.stockMovements).values({
          productId,
          movementType: 'WRITE_OFF',
          quantity: -lineQty,
          fromLocationId: logisticsLocationId,
          referenceId: orderId,
          reason: `Written off: order ${orderId}`,
          actorId: actor.id,
        });

        await this.deductShelfStockInTx(tx, productId, logisticsLocationId, lineQty, {
          missingLevel:
            'Cannot write off: no inventory level at the logistics location for a product on this order.',
          insufficient: 'Cannot write off: shelf count at location is below the order quantity.',
        });
      }
    });

    for (const productId of byProduct.keys()) {
      this.scheduleLowStockCheck(productId, logisticsLocationId);
    }
  }

  /**
   * Reason prefix stamped on every delivery-reversal ADJUSTMENT. Doubles as the
   * idempotency marker: {@link reverseDeliveryForOrderInTx} nets prior rows with
   * this prefix against the order's DELIVERY movements, so re-running a reversal
   * (retrack then delete, double-fired side effect) restores nothing twice.
   */
  private static readonly DELIVERY_REVERSAL_REASON_PREFIX = 'Stock reversal:';

  /**
   * Reverse DELIVERY stock deductions for a delivered order that is being
   * retracked or deleted. Restores shelf stock AND FIFO batch remaining (the
   * delivery consumed both; restoring only the shelf permanently splits the
   * shelf-vs-FIFO invariant and blocks future confirms).
   *
   * Only reserved is left alone: it was released on delivery and the retrack
   * flow re-reserves when needed (e.g. DELIVERED → CONFIRMED re-allocation).
   */
  async reverseDeliveryForOrder(orderId: string, actor: SessionUser, reasonLabel?: string): Promise<void> {
    await withActor(this.db, actor, async (tx) => {
      await this.reverseDeliveryForOrderInTx(tx, orderId, actor, reasonLabel);
    });
  }

  /**
   * Transaction-scoped implementation, shared with the dual-approval delete so
   * the reversal commits atomically with the order's DELETED flip.
   */
  async reverseDeliveryForOrderInTx(
    tx: InventoryDbTx,
    orderId: string,
    actor: SessionUser,
    reasonLabel = 'delivered order retracked or deleted',
  ): Promise<void> {
    const [deliveryMovements, priorReversals] = await Promise.all([
      tx
        .select()
        .from(schema.stockMovements)
        .where(
          and(
            eq(schema.stockMovements.referenceId, orderId),
            eq(schema.stockMovements.movementType, 'DELIVERY'),
          ),
        ),
      tx
        .select()
        .from(schema.stockMovements)
        .where(
          and(
            eq(schema.stockMovements.referenceId, orderId),
            eq(schema.stockMovements.movementType, 'ADJUSTMENT'),
            like(schema.stockMovements.reason, `${InventoryService.DELIVERY_REVERSAL_REASON_PREFIX}%`),
          ),
        ),
    ]);

    if (deliveryMovements.length === 0) {
      // No stock was moved — nothing to reverse (e.g. order was pre-shipment)
      return;
    }

    // Net delivered minus already-reversed per (product, location). An order
    // that was delivered, retracked (reversed), and re-delivered has two
    // DELIVERY rows but only one un-reversed deduction outstanding.
    const key = (productId: string, locationId: string | null) => `${productId}|${locationId ?? ''}`;
    const outstanding = new Map<string, { productId: string; locationId: string | null; qty: number }>();
    for (const mov of deliveryMovements) {
      const k = key(mov.productId, mov.fromLocationId);
      const entry = outstanding.get(k) ?? { productId: mov.productId, locationId: mov.fromLocationId, qty: 0 };
      entry.qty += Math.abs(mov.quantity); // DELIVERY has negative qty
      outstanding.set(k, entry);
    }
    for (const rev of priorReversals) {
      const k = key(rev.productId, rev.toLocationId);
      const entry = outstanding.get(k);
      if (entry) entry.qty -= Math.abs(rev.quantity);
    }

    for (const { productId, locationId, qty } of outstanding.values()) {
      if (qty <= 0) continue;

      await tx.insert(schema.stockMovements).values({
        productId,
        movementType: 'ADJUSTMENT',
        quantity: qty,
        toLocationId: locationId,
        referenceId: orderId,
        reason: `${InventoryService.DELIVERY_REVERSAL_REASON_PREFIX} ${reasonLabel}. Reversing ${qty} units.`,
        actorId: actor.id,
      });

      // Un-consume FIFO batches so shelf and batch remaining move together.
      const restored = await this.restoreFifoRemainingInTx(tx, productId, qty);
      if (restored < qty) {
        this.logger.warn(
          `Delivery reversal for order ${orderId}: FIFO batches could only absorb ${restored}/${qty} units of product ${productId} (batch headroom exhausted).`,
        );
      }

      if (locationId) {
        await tx
          .update(schema.inventoryLevels)
          .set({
            stockCount: sql`${schema.inventoryLevels.stockCount} + ${qty}`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.inventoryLevels.productId, productId),
              eq(schema.inventoryLevels.locationId, locationId),
            ),
          );
      }
    }
  }

  /**
   * Mirror of {@link consumeFifoRemainingInTx}: re-add `qty` units to the most
   * recently consumed batches first (newest received_at), capped per batch at
   * its original quantity. Returns how many units the batches absorbed.
   */
  private async restoreFifoRemainingInTx(
    tx: InventoryDbTx,
    productId: string,
    qty: number,
  ): Promise<number> {
    let remaining = qty;

    while (remaining > 0) {
      const page = await tx
        .select()
        .from(schema.stockBatches)
        .where(
          and(
            eq(schema.stockBatches.productId, productId),
            lt(schema.stockBatches.remainingQuantity, schema.stockBatches.quantity),
          ),
        )
        .orderBy(desc(schema.stockBatches.receivedAt), desc(schema.stockBatches.id))
        .limit(InventoryService.FIFO_BATCH_PAGE_SIZE)
        .for('update');
      if (page.length === 0) break;

      let progressed = false;
      for (const batch of page) {
        if (remaining <= 0) break;
        const headroom = batch.quantity - batch.remainingQuantity;
        if (headroom <= 0) continue;
        const add = Math.min(remaining, headroom);
        await tx
          .update(schema.stockBatches)
          .set({ remainingQuantity: batch.remainingQuantity + add })
          .where(eq(schema.stockBatches.id, batch.id));
        remaining -= add;
        progressed = true;
      }
      if (!progressed) break;
    }

    return qty - remaining;
  }
}
