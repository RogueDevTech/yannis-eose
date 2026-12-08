import { Injectable, Inject, Logger } from '@nestjs/common';
import { TRPCError } from '@trpc/server';
import { eq, and, or, desc, gte, lte, count, sum, sql, inArray, isNotNull, isNull, type SQL, type Column } from 'drizzle-orm';
import { loadFxToNgn } from '../common/db/fx-to-ngn-sql';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';
import { db as schema } from '@yannis/shared';
import type {
  UpdateInvoiceStatusInput,
  ListInvoicesInput,
  ProfitReportInput,
  ProfitByShipmentInput,
  ProductProfitBreakdownRow,
  CreateApprovalRequestInput,
  ProcessApprovalInput,
  ListApprovalRequestsInput,
  SetBudgetInput,
  GeneralLedgerInput,
} from '@yannis/shared';
import { DRIZZLE, PG_CLIENT } from '../database/database.module';
import { NotificationsService } from '../notifications/notifications.service';
import { withActor } from '../common/db/with-actor';
import { assertEntityInScopeAny, assertGroupInScope } from '../common/db/assert-entity-in-scope';
import { branchScopeCondition } from '../common/db/branch-scope-condition';
import { adSpendBranchScopeCondition } from '../marketing/ad-spend-branch-scope';
import { nigeriaDayStart, nigeriaDayEnd } from '../common/utils/date-range';
import { uuidv7 } from 'uuidv7';

@Injectable()
export class FinanceService {
  private readonly logger = new Logger(FinanceService.name);
  /**
   * Whether the materialized-view init has succeeded in THIS process. False on boot and after
   * any refresh failure that looks like a missing view, so the next refresh attempt re-runs
   * init and self-heals fresh deployments without anyone touching the admin endpoint.
   */
  private mvInitVerified = false;

  constructor(
    @Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>,
    @Inject(PG_CLIENT) private readonly pgClient: ReturnType<typeof postgres>,
    private readonly notifications: NotificationsService,
  ) {}

  /**
   * Ensure init has run, then await a synchronous REFRESH MATERIALIZED VIEW across all 4
   * finance views. Used by the user-triggered `dashboard.refreshExecutiveData` mutation.
   *
   * No automatic / cron-based refresh exists — the user clicks Refresh on the page when
   * they want fresher numbers, this method runs to completion, and the page revalidator
   * picks up the new snapshot on its next read.
   */
  async refreshMaterializedViewsForUser() {
    if (!this.mvInitVerified) {
      try {
        await this.initMaterializedViews();
        this.mvInitVerified = true;
      } catch (err) {
        this.logger.error(`mv_init failed: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
    }

    const startedAt = Date.now();
    const results = await this.refreshMaterializedViews();
    const failures = Object.entries(results).filter(([, ok]) => ok !== true);

    if (failures.length > 0) {
      // A failure usually means a view was dropped manually — retry init next time.
      this.mvInitVerified = false;
      this.logger.warn(
        `mv_refresh_user partial_failure count=${failures.length} views=${failures.map(([n]) => n).join(',')}`,
      );
    } else {
      this.logger.log(
        `mv_refresh_user success count=${Object.keys(results).length} took=${Date.now() - startedAt}ms`,
      );
    }

    return results;
  }

  // ============================================
  // Invoices
  // ============================================

  async updateInvoiceStatus(
    input: UpdateInvoiceStatusInput,
    actorId: string,
    effectiveBranchIds?: string[] | null,
  ) {
    return withActor(this.db, { id: actorId }, async (tx) => {
      // Company isolation: invoices carry no branch of their own, so scope via
      // the linked order's branch. Invoices with no order (rare) are only
      // reachable org-wide.
      if (effectiveBranchIds != null) {
        const [inv] = await tx
          .select({ orderId: schema.invoices.orderId })
          .from(schema.invoices)
          .where(eq(schema.invoices.id, input.invoiceId))
          .limit(1);
        if (!inv) throw new TRPCError({ code: 'NOT_FOUND', message: 'Invoice not found' });
        let branchIds: Array<string | null | undefined> = [null];
        if (inv.orderId) {
          const [ord] = await tx
            .select({
              branchId: schema.orders.branchId,
              servicingBranchId: schema.orders.servicingBranchId,
            })
            .from(schema.orders)
            .where(eq(schema.orders.id, inv.orderId))
            .limit(1);
          if (ord) branchIds = [ord.servicingBranchId, ord.branchId];
        }
        assertEntityInScopeAny(branchIds, effectiveBranchIds, {
          message: 'This invoice is not in your company.',
        });
      }

      const rows = await tx
        .update(schema.invoices)
        .set({ status: input.status })
        .where(eq(schema.invoices.id, input.invoiceId))
        .returning();

      if (!rows[0]) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Invoice not found' });
      }

      return {
        ...rows[0],
        referenceFormatted: this.formatReference(rows[0].referenceNumber),
      };
    });
  }

  async getInvoiceById(invoiceId: string, effectiveBranchIds?: string[] | null) {
    const rows = await this.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.id, invoiceId))
      .limit(1);

    if (!rows[0]) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Invoice not found' });
    }

    // COMPANY BOUNDARY — mirrors updateInvoiceStatus, which already performs
    // this check on the write path. The read path had none, so an invoice from
    // another company could be fetched by id. An invoice has no branch of its
    // own; it inherits the linked order's.
    if (effectiveBranchIds != null && rows[0].orderId) {
      const [ord] = await this.db
        .select({
          branchId: schema.orders.branchId,
          servicingBranchId: schema.orders.servicingBranchId,
        })
        .from(schema.orders)
        .where(eq(schema.orders.id, rows[0].orderId))
        .limit(1);
      if (ord) {
        assertEntityInScopeAny([ord.servicingBranchId, ord.branchId], effectiveBranchIds, {
          message: 'Invoice is not in your company.',
        });
      }
    }

    // Invoices carry no currency column — they inherit the order's frozen
    // currency. Resolve it so the preview/PDF render the right symbol (₦, GH₵…),
    // mirroring getInvoiceByOrderId. Without this, foreign-currency invoices
    // fetched by id fell back to ₦.
    let currencyCode = 'NGN';
    if (rows[0].orderId) {
      const [ord] = await this.db
        .select({ currencyCode: schema.orders.currencyCode })
        .from(schema.orders)
        .where(eq(schema.orders.id, rows[0].orderId))
        .limit(1);
      currencyCode = ord?.currencyCode ?? 'NGN';
    }

    return {
      ...rows[0],
      referenceFormatted: this.formatReference(rows[0].referenceNumber),
      currencyCode,
    };
  }

  /**
   * Fetch the invoice tied to an order, if one was auto-generated on CONFIRMED.
   * Returns null when no invoice exists yet — callers (CS / Logistics order detail
   * pages) should render a placeholder rather than treating null as an error.
   */
  async getInvoiceByOrderId(orderId: string) {
    const rows = await this.db
      .select()
      .from(schema.invoices)
      .where(eq(schema.invoices.orderId, orderId))
      .orderBy(desc(schema.invoices.createdAt))
      .limit(1);

    if (!rows[0]) return null;

    // `markedPaid` — true when the order is on a delivery remittance whose
    // status has been confirmed `RECEIVED`. Drives the "MARKED AS PAID"
    // rubber-stamp on the invoice preview + PDF (web). Done via a single LEFT
    // JOIN so the typical "no remittance yet" path stays free.
    const remittanceLink = await this.db
      .select({ status: schema.deliveryRemittances.status })
      .from(schema.deliveryRemittanceOrders)
      .innerJoin(
        schema.deliveryRemittances,
        eq(schema.deliveryRemittanceOrders.deliveryRemittanceId, schema.deliveryRemittances.id),
      )
      .where(eq(schema.deliveryRemittanceOrders.orderId, orderId))
      .limit(1);
    const markedPaid = remittanceLink[0]?.status === 'RECEIVED';

    // Invoices carry no currency column — they inherit the order's frozen
    // currency. Resolve it so the preview/PDF render the right symbol (₦, GH₵…).
    const [ord] = await this.db
      .select({ currencyCode: schema.orders.currencyCode })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);

    return {
      ...rows[0],
      referenceFormatted: this.formatReference(rows[0].referenceNumber),
      markedPaid,
      currencyCode: ord?.currencyCode ?? 'NGN',
    };
  }

  /**
   * Idempotently create a draft invoice for a confirmed order if it doesn't exist yet.
   * Used as an ops escape-hatch when auto-invoice failed on CONFIRM (best-effort) or
   * for older orders created before auto-invoice existed.
   */
  async ensureInvoiceForOrder(params: {
    order: {
      id: string;
      confirmedAt: string | Date | null;
      status?: string;
      customerName: string;
      customerAddress: string | null;
      orderItems: Array<{ quantity: number; unitPrice: string; productName: string | null; productId: string }>;
    };
    actorId: string;
  }) {
    // Orders that are CONFIRMED or beyond can always get an invoice, even if
    // confirmedAt is null (e.g. cart-graduated orders that skipped the timestamp).
    const POST_CONFIRM_STATUSES = ['CONFIRMED', 'AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT', 'DELIVERED', 'REMITTED'];
    const isPastConfirm = params.order.status && POST_CONFIRM_STATUSES.includes(params.order.status);
    if (!params.order.confirmedAt && !isPastConfirm) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Invoice can only be generated after the order is confirmed',
      });
    }

    if (!params.order.orderItems || params.order.orderItems.length === 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Order has no items; cannot generate invoice',
      });
    }

    const lineItems = params.order.orderItems.map((it) => ({
      description: `${it.productName ?? 'Product'}`,
      quantity: it.quantity,
      unitPrice: String(it.unitPrice),
    }));

    // unitPrice is the offer/line total — sum directly
    const totalAmount = params.order.orderItems.reduce(
      (sum, it) => sum + Number(it.unitPrice),
      0,
    );

    return withActor(this.db, { id: params.actorId }, async (tx) => {
      // Check inside tx to prevent concurrent duplicate creation
      const existing = await this.getInvoiceByOrderId(params.order.id);
      if (existing) return existing;
      // Insert via raw SQL so we can explicitly set reference_number to
      // MAX+1, bypassing the serial sequence entirely. This avoids the
      // "duplicate key" error that occurs when the serial sequence is out
      // of sync (e.g. after data import/restore).
      const [row] = await tx.execute<{
        id: string;
        reference_number: number;
        order_id: string | null;
        recipient_info: unknown;
        line_items: unknown;
        tax_rate: string | null;
        total_amount: string;
        status: string;
        due_date: string | null;
        created_at: string;
      }>(sql`
        INSERT INTO invoices (id, reference_number, order_id, recipient_info, line_items, tax_rate, total_amount, status, due_date)
        VALUES (
          ${uuidv7()}::uuid,
          COALESCE((SELECT MAX(reference_number) FROM invoices), 0) + 1,
          ${params.order.id},
          ${JSON.stringify({ name: params.order.customerName, address: params.order.customerAddress ?? undefined })}::jsonb,
          ${JSON.stringify(lineItems)}::jsonb,
          NULL,
          ${totalAmount.toFixed(2)}::numeric,
          'DRAFT',
          NULL
        )
        RETURNING *
      `);

      if (!row) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create invoice' });
      }

      return {
        id: row.id,
        referenceNumber: row.reference_number,
        orderId: row.order_id,
        recipientInfo: row.recipient_info,
        lineItems: row.line_items,
        taxRate: row.tax_rate,
        totalAmount: row.total_amount,
        status: row.status,
        dueDate: row.due_date,
        createdAt: row.created_at,
        referenceFormatted: this.formatReference(row.reference_number),
      };
    });
  }

  /**
   * Re-sync an existing invoice's line_items and total_amount after order items
   * are adjusted (e.g. via an approved price/quantity change request).
   */
  async updateInvoiceLineItems(params: {
    orderId: string;
    orderItems: Array<{ quantity: number; unitPrice: string; productName: string | null }>;
    actorId: string;
  }) {
    const existing = await this.getInvoiceByOrderId(params.orderId);
    if (!existing) return; // no invoice to update

    const lineItems = params.orderItems.map((it) => ({
      description: it.productName ?? 'Product',
      quantity: it.quantity,
      unitPrice: String(it.unitPrice),
    }));

    // unitPrice is the offer/line total — sum directly
    const totalAmount = params.orderItems.reduce(
      (sum, it) => sum + Number(it.unitPrice),
      0,
    );

    await withActor(this.db, { id: params.actorId }, async (tx) => {
      await tx
        .update(schema.invoices)
        .set({
          lineItems,
          totalAmount: sql`${totalAmount}::numeric`,
        })
        .where(eq(schema.invoices.id, existing.id));
    });
  }

  async listInvoices(input: ListInvoicesInput, branchId?: string | null, effectiveBranchIds?: string[] | null) {
    const conditions: SQL[] = [];
    if (input.status) {
      conditions.push(eq(schema.invoices.status, input.status));
    }
    if (input.startDate) {
      conditions.push(gte(schema.invoices.createdAt, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      conditions.push(lte(schema.invoices.createdAt, nigeriaDayEnd(input.endDate)));
    }
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    const needsBranchJoin = !!bCond;
    if (bCond) conditions.push(bCond);

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = (input.page - 1) * input.limit;

    const selectFields = {
      id: schema.invoices.id,
      referenceNumber: schema.invoices.referenceNumber,
      orderId: schema.invoices.orderId,
      totalAmount: schema.invoices.totalAmount,
      taxRate: schema.invoices.taxRate,
      status: schema.invoices.status,
      dueDate: schema.invoices.dueDate,
      createdAt: schema.invoices.createdAt,
      validFrom: schema.invoices.validFrom,
      validTo: schema.invoices.validTo,
      modifiedBy: schema.invoices.modifiedBy,
    };
    const baseQuery = needsBranchJoin
      ? this.db.select(selectFields).from(schema.invoices).leftJoin(schema.orders, eq(schema.invoices.orderId, schema.orders.id))
      : this.db.select(selectFields).from(schema.invoices);
    const countQuery = needsBranchJoin
      ? this.db.select({ count: count() }).from(schema.invoices).leftJoin(schema.orders, eq(schema.invoices.orderId, schema.orders.id))
      : this.db.select({ count: count() }).from(schema.invoices);

    const [invoices, totalRows] = await Promise.all([
      baseQuery
        .where(whereClause)
        .orderBy(desc(schema.invoices.createdAt))
        .limit(input.limit)
        .offset(offset),
      countQuery.where(whereClause),
    ]);

    return {
      invoices: invoices.map((inv) => ({
        ...inv,
        referenceFormatted: this.formatReference(inv.referenceNumber),
      })),
      pagination: { page: input.page, limit: input.limit, total: totalRows[0]?.count ?? 0 },
    };
  }

  async getInvoiceSummary(branchId?: string | null, effectiveBranchIds?: string[] | null, dateRange?: { startDate?: string; endDate?: string }) {
    const conditions: SQL[] = [];
    const bCond = branchScopeCondition(schema.orders.servicingBranchId, branchId, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    if (dateRange?.startDate) conditions.push(gte(schema.invoices.createdAt, nigeriaDayStart(dateRange.startDate)));
    if (dateRange?.endDate) conditions.push(lte(schema.invoices.createdAt, nigeriaDayEnd(dateRange.endDate)));

    const needsOrderJoin = !!bCond;
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const baseQuery = this.db
      .select({ status: schema.invoices.status, count: count(), total: sum(schema.invoices.totalAmount) })
      .from(schema.invoices);

    const query = needsOrderJoin
      ? baseQuery.leftJoin(schema.orders, eq(schema.invoices.orderId, schema.orders.id)).where(whereClause).groupBy(schema.invoices.status)
      : baseQuery.where(whereClause).groupBy(schema.invoices.status);

    const statusCounts = await query;

    const summary: Record<string, { count: number; total: string }> = {};
    for (const row of statusCounts) {
      summary[row.status] = { count: row.count, total: row.total ?? '0' };
    }
    return summary;
  }

  // ============================================
  // Profit Reports
  // ============================================

  async getProfitReport(input: ProfitReportInput, effectiveBranchIds?: string[] | null) {
    // ── 1. Revenue from delivered orders ──────────────────
    const orderConditions: Parameters<typeof and>[0][] = [];
    if (input.startDate) {
      orderConditions.push(gte(schema.orders.deliveredAt, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      orderConditions.push(lte(schema.orders.deliveredAt, nigeriaDayEnd(input.endDate)));
    }
    {
      // P&L follows the CS servicing branch — the branch that actually worked
      // and delivered the order (migration 0150). `orders.branch_id` is the
      // marketing attribution branch and is reported on Marketing surfaces.
      const bCond = branchScopeCondition(schema.orders.servicingBranchId, input.branchId, effectiveBranchIds);
      if (bCond) orderConditions.push(bCond);
    }
    if (input.mediaBuyerId) {
      // Optional MB filter — narrows revenue (delivered orders attributed to MB)
      // AND ad spend (logs by MB) so the report shows that buyer's funnel slice.
      orderConditions.push(eq(schema.orders.mediaBuyerId, input.mediaBuyerId));
    }
    // REMITTED is post-delivery — same physical delivery, just remittance
    // received. Excluding it dropped revenue for any order the accountant
    // had already marked received within the window.
    orderConditions.push(inArray(schema.orders.status, ['DELIVERED', 'REMITTED']));
    orderConditions.push(isNull(schema.orders.deletedAt));
    orderConditions.push(eq(schema.orders.isFollowUp, false));
    // Currency lens: scope revenue/COGS to one currency when requested.
    if (input.currencyCode) orderConditions.push(eq(schema.orders.currencyCode, input.currencyCode));
    const orderWhere = and(...orderConditions);

    // ── Money is in ₦ (CEO 2026-11-11) ────────────────────
    // Order money (revenue, landed cost, delivery fee) is frozen in the order's
    // own currency: a ZMW order's revenue is ZK and its FIFO landed cost comes
    // from ZMW batches. Ad spend and commission are always ₦. Summing ZK as ₦
    // made true profit and margin collapse for every foreign order, so every
    // order amount is converted to ₦ at its company's current FX rate (same
    // rule as the CEO "Delivered revenue" tiles). Unrated currencies are left
    // out and reported in `unconvertedRevenueByCurrency`, never counted 1:1.
    const fxToNgn = await loadFxToNgn(this.db);
    const orderFx = fxToNgn.byBranch(sql`${schema.orders.currencyCode}`, sql`${schema.orders.servicingBranchId}`);
    const batchUnitCostNgn = (productIdCol: SQL | Column) => sql`(
      SELECT COALESCE(AVG(
        CAST(sb.total_landed_cost AS numeric) / NULLIF(sb.quantity, 0)
        * ${fxToNgn.byGroup(sql`sb.currency_code`, sql`(SELECT pg.group_id FROM products pg WHERE pg.id = sb.product_id)`)}
      ), 0)
      FROM stock_batches sb
      WHERE sb.product_id = ${productIdCol}
    )`;

    // ── Branch-group scoping helpers ──────────────────────
    // When effectiveBranchIds is set, ad spend and commission must be scoped
    // to the active company group. Ad spend goes through adSpendBranchSql();
    // commissions go through user_branches.branchId; write-offs/shrinkage go
    // through products.groupId.
    const branchIds: string[] | null =
      input.branchId ? [input.branchId]
        : (effectiveBranchIds && effectiveBranchIds.length > 0 ? effectiveBranchIds : null);

    // Pre-resolve staff IDs scoped to the active branches (commission filter)
    let scopedStaffIds: string[] | null = null;
    if (branchIds) {
      const sRows = await this.db
        .selectDistinct({ userId: schema.userBranches.userId })
        .from(schema.userBranches)
        .where(
          branchIds.length === 1
            ? eq(schema.userBranches.branchId, branchIds[0]!)
            : inArray(schema.userBranches.branchId, branchIds),
        );
      scopedStaffIds = sRows.map((r) => r.userId as string);
    }

    // Resolve groupId from the first effective branch (for product-level scoping)
    let scopedGroupId: string | null = null;
    if (branchIds) {
      const [gRow] = await this.db
        .select({ groupId: schema.branches.groupId })
        .from(schema.branches)
        .where(eq(schema.branches.id, branchIds[0]!))
        .limit(1);
      scopedGroupId = gRow?.groupId ?? null;
    }

    // ── 2. Ad spend date range — only APPROVED counts toward profit ───────────────────────
    // Pending expenses are not finalized — only approved entries count in
    // financial totals. This prevents unverified spend from distorting P&L.
    const adSpendConditions: Parameters<typeof and>[0][] = [eq(schema.adSpendLogs.status, 'APPROVED')];
    if (input.startDate) {
      adSpendConditions.push(gte(schema.adSpendLogs.spendDate, new Date(input.startDate)));
    }
    if (input.endDate) {
      adSpendConditions.push(lte(schema.adSpendLogs.spendDate, new Date(input.endDate)));
    }
    if (input.mediaBuyerId) {
      adSpendConditions.push(eq(schema.adSpendLogs.mediaBuyerId, input.mediaBuyerId));
    }
    // Ad spend belongs to a branch through `adSpendBranchSql()` (stamped branch,
    // else form branch, else the MB's branch). Filtering on campaign ids alone
    // dropped every daily-flow row (campaign_id NULL), so branch and company
    // views showed no ad spend and overstated profit.
    {
      const spendBranchCond = adSpendBranchScopeCondition(input.branchId, effectiveBranchIds);
      if (spendBranchCond) adSpendConditions.push(spendBranchCond);
    }
    const adSpendWhere = and(...adSpendConditions);

    // ── 3. Commission — approved/paid payouts overlapping period ──
    const commissionConditions: Parameters<typeof and>[0][] = [
      inArray(schema.payoutRecords.status, ['APPROVED', 'PAID']),
    ];
    if (input.startDate) {
      // Payout period must overlap: periodEnd >= startDate
      commissionConditions.push(gte(schema.payoutRecords.periodEnd, new Date(input.startDate)));
    }
    if (input.endDate) {
      // Payout period must overlap: periodStart <= endDate
      commissionConditions.push(lte(schema.payoutRecords.periodStart, new Date(input.endDate)));
    }
    if (scopedStaffIds) {
      if (scopedStaffIds.length === 0) {
        commissionConditions.push(sql`false`);
      } else {
        commissionConditions.push(inArray(schema.payoutRecords.staffId, scopedStaffIds));
      }
    }
    const commissionWhere = and(...commissionConditions);

    // ── 4. Fulfillment cost ──
    // stockTransfers.transferCost stores the FIFO landed cost of goods moved
    // between internal warehouses — this is NOT a P&L expense, it's an
    // inventory transfer at book value. The actual cost of sold goods is
    // already captured in orders.landedCost (Landed COGS above). Summing
    // transferCost here double-counts product cost and inflates total costs
    // by the entire value of all warehouse-to-warehouse movements.
    //
    // Fulfillment cost should represent logistics fees (shipping, handling)
    // which are not yet tracked as a separate column. Until that column
    // exists, fulfillment = 0 to keep the P&L accurate.

    // ── 5. Operational loss — write-offs + shrinkage ──────
    const writeOffConditions: Parameters<typeof and>[0][] = [
      eq(schema.stockMovements.movementType, 'WRITE_OFF'),
    ];
    if (input.startDate) {
      writeOffConditions.push(gte(schema.stockMovements.createdAt, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      writeOffConditions.push(lte(schema.stockMovements.createdAt, nigeriaDayEnd(input.endDate)));
    }
    if (scopedGroupId) {
      writeOffConditions.push(
        inArray(schema.stockMovements.productId,
          this.db.select({ id: schema.products.id }).from(schema.products).where(eq(schema.products.groupId, scopedGroupId)),
        ),
      );
    }
    const writeOffWhere = and(...writeOffConditions);

    // Shrinkage from disputed transfers (same date range as fulfillment)
    const shrinkageConditions: Parameters<typeof and>[0][] = [
      eq(schema.stockTransfers.transferStatus, 'DISPUTED'),
    ];
    if (input.startDate) {
      shrinkageConditions.push(gte(schema.stockTransfers.verifiedAt, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      shrinkageConditions.push(lte(schema.stockTransfers.verifiedAt, nigeriaDayEnd(input.endDate)));
    }
    if (scopedGroupId) {
      shrinkageConditions.push(
        inArray(schema.stockTransfers.productId,
          this.db.select({ id: schema.products.id }).from(schema.products).where(eq(schema.products.groupId, scopedGroupId)),
        ),
      );
    }
    const shrinkageWhere = and(...shrinkageConditions);

    // ── Run all queries in parallel ──────────────────────
    const [
      revenueRows,
      revenueByCurrencyRows,
      adSpendRows,
      commissionRows,
      fulfillmentRows,
      writeOffRows,
      shrinkageRows,
    ] = await Promise.all([
      // Revenue + COGS + delivery fee from delivered orders
      this.db
        .select({
          totalRevenue: sql<string>`COALESCE(SUM(${schema.orders.totalAmount} * ${orderFx}), 0)`,
          totalLandedCost: sql<string>`COALESCE(SUM(COALESCE(${schema.orders.landedCost}, 0) * ${orderFx}), 0)`,
          totalDeliveryFee: sql<string>`COALESCE(SUM(COALESCE(${schema.orders.deliveryFee}, 0) * ${orderFx}), 0)`,
          orderCount: count(),
        })
        .from(schema.orders)
        .where(orderWhere),

      // Revenue grouped by frozen currency — same scope as the SUM above so it
      // can't drift. Powers the currency lens on P&L / dashboard revenue tiles.
      this.db
        .select({
          currencyCode: schema.orders.currencyCode,
          total: sql<number>`coalesce(sum(${schema.orders.totalAmount}), 0)`.mapWith(Number),
          unconverted: sql<number>`coalesce(sum(${schema.orders.totalAmount}) FILTER (WHERE ${orderFx} IS NULL), 0)`.mapWith(Number),
        })
        .from(schema.orders)
        .where(orderWhere)
        .groupBy(schema.orders.currencyCode),

      // Total ad spend
      this.db
        .select({ total: sum(schema.adSpendLogs.spendAmount) })
        .from(schema.adSpendLogs)
        .where(adSpendWhere),

      // Total commission (approved + paid payouts)
      this.db
        .select({ total: sum(schema.payoutRecords.totalPayout) })
        .from(schema.payoutRecords)
        .where(commissionWhere),

      // Fulfillment cost — see note above; zeroed until a real logistics-fee
      // column is introduced.
      Promise.resolve([{ total: '0' }]),

      // Write-off loss: quantity × avg batch cost per product
      // Join write-off movements with stock batches to get cost
      this.db
        .select({
          totalLoss: sql<string>`COALESCE(SUM(
            ${schema.stockMovements.quantity} * ${batchUnitCostNgn(schema.stockMovements.productId)}
          ), 0)`,
        })
        .from(schema.stockMovements)
        .where(writeOffWhere),

      // Shrinkage loss: (sent - received) × avg batch cost per product
      this.db
        .select({
          totalLoss: sql<string>`COALESCE(SUM(
            (${schema.stockTransfers.quantitySent} - COALESCE(${schema.stockTransfers.quantityReceived}, 0)) * ${batchUnitCostNgn(schema.stockTransfers.productId)}
          ), 0)`,
        })
        .from(schema.stockTransfers)
        .where(shrinkageWhere),
    ]);

    // ── Parse results ────────────────────────────────────
    const revenue = Number(revenueRows[0]?.totalRevenue ?? 0);
    // Per-currency revenue map for the currency lens ({ NGN: x, GHS: y }).
    const revenueByCurrency: Record<string, number> = {};
    const unconvertedRevenueByCurrency: Record<string, number> = {};
    for (const r of revenueByCurrencyRows) {
      const code = (r.currencyCode ?? 'NGN').toUpperCase();
      revenueByCurrency[code] = (revenueByCurrency[code] ?? 0) + Number(r.total ?? 0);
      if (Number(r.unconverted ?? 0) !== 0) {
        unconvertedRevenueByCurrency[code] = (unconvertedRevenueByCurrency[code] ?? 0) + Number(r.unconverted);
      }
    }
    const landedCost = Number(revenueRows[0]?.totalLandedCost ?? 0);
    const deliveryFee = Number(revenueRows[0]?.totalDeliveryFee ?? 0);
    const adSpend = Number(adSpendRows[0]?.total ?? 0);
    const commission = Number(commissionRows[0]?.total ?? 0);
    const fulfillmentCost = Number(fulfillmentRows[0]?.total ?? 0);
    const writeOffLoss = Number(writeOffRows[0]?.totalLoss ?? 0);
    const shrinkageLoss = Number(shrinkageRows[0]?.totalLoss ?? 0);
    const operationalLoss = writeOffLoss + shrinkageLoss;
    const orderCount = revenueRows[0]?.orderCount ?? 0;

    // True Profit = Revenue - ALL 6 cost layers
    const trueProfit = revenue - landedCost - deliveryFee - adSpend - commission - fulfillmentCost - operationalLoss;

    let byProduct: ProductProfitBreakdownRow[] | undefined;
    if (
      input.groupBy === 'product' &&
      input.includeProductBreakdown === true &&
      orderWhere &&
      adSpendWhere
    ) {
      byProduct = await this.computeProductProfitBreakdown(orderWhere, adSpendWhere, orderFx, {
        revenue,
        commission,
        fulfillmentCost,
        operationalLoss,
      });
    }

    return {
      /** Every amount below except revenueByCurrency is in ₦ (FX-converted). */
      currencyCode: 'NGN' as const,
      revenue,
      revenueByCurrency,
      unconvertedRevenueByCurrency,
      landedCost,
      deliveryFee,
      adSpend,
      commission,
      fulfillmentCost,
      operationalLoss,
      trueProfit,
      orderCount,
      margin: revenue > 0 ? (trueProfit / revenue) * 100 : 0,
      byProduct,
    };
  }

  /**
   * Per-product contribution for delivered orders in the report window: line revenue + allocated
   * order-level landed/delivery, product ad spend, and proportional commission / fulfillment / ops.
   */
  private async computeProductProfitBreakdown(
    orderWhere: SQL,
    adSpendWhere: SQL,
    orderFx: SQL,
    pools: {
      revenue: number;
      commission: number;
      fulfillmentCost: number;
      operationalLoss: number;
    },
  ): Promise<ProductProfitBreakdownRow[]> {
    const lineRows = await this.db
      .select({
        orderId: schema.orderItems.orderId,
        productId: schema.orderItems.productId,
        productName: schema.products.name,
        quantity: schema.orderItems.quantity,
        unitPrice: schema.orderItems.unitPrice,
        orderLanded: schema.orders.landedCost,
        orderDelivery: schema.orders.deliveryFee,
        // ₦ per unit of the order's currency; NULL = no FX rate (line left out).
        fx: sql<string | null>`${orderFx}`,
      })
      .from(schema.orderItems)
      .innerJoin(schema.orders, eq(schema.orderItems.orderId, schema.orders.id))
      .innerJoin(schema.products, eq(schema.orderItems.productId, schema.products.id))
      .where(orderWhere);

    if (lineRows.length === 0) {
      return [];
    }

    type LineEntry = { productId: string; productName: string; lineRev: number };
    type OrderAgg = { lines: LineEntry[]; landed: number; delivery: number };
    const byOrder = new Map<string, OrderAgg>();

    for (const row of lineRows) {
      // Order money is in the order's currency; convert to ₦ like the totals.
      const fx = row.fx == null ? NaN : Number(row.fx);
      if (!(fx > 0)) continue;
      // unitPrice is the offer/line total — use directly
      const lineRev = Number(row.unitPrice) * fx;
      let agg = byOrder.get(row.orderId);
      if (!agg) {
        agg = {
          lines: [],
          landed: Number(row.orderLanded ?? 0) * fx,
          delivery: Number(row.orderDelivery ?? 0) * fx,
        };
        byOrder.set(row.orderId, agg);
      }
      agg.lines.push({
        productId: row.productId,
        productName: row.productName,
        lineRev,
      });
    }

    type Prod = { name: string; revenue: number; landed: number; delivery: number; orderIds: Set<string> };
    const productMap = new Map<string, Prod>();

    const ensureProd = (id: string, name: string): Prod => {
      let p = productMap.get(id);
      if (!p) {
        p = { name, revenue: 0, landed: 0, delivery: 0, orderIds: new Set() };
        productMap.set(id, p);
      }
      return p;
    };

    for (const [orderId, agg] of byOrder) {
      const sumLines = agg.lines.reduce((s, l) => s + l.lineRev, 0);
      const n = agg.lines.length;
      for (const line of agg.lines) {
        const share = sumLines > 0 ? line.lineRev / sumLines : n > 0 ? 1 / n : 0;
        const p = ensureProd(line.productId, line.productName);
        p.revenue += line.lineRev;
        p.landed += agg.landed * share;
        p.delivery += agg.delivery * share;
        p.orderIds.add(orderId);
      }
    }

    // Spend logged against a campaign but not a product (the usual case) belongs to
    // the campaign's product when the campaign sells exactly one. Spend with neither
    // stays unallocated, as before.
    const adProduct = sql<string | null>`COALESCE(${schema.adSpendLogs.productId}, CASE WHEN jsonb_array_length(COALESCE(${schema.campaigns.productIds}, '[]'::jsonb)) = 1 THEN (${schema.campaigns.productIds}->>0)::uuid END)`;
    const adRows = await this.db
      .select({
        productId: adProduct,
        total: sum(schema.adSpendLogs.spendAmount),
      })
      .from(schema.adSpendLogs)
      .leftJoin(schema.campaigns, eq(schema.campaigns.id, schema.adSpendLogs.campaignId))
      .where(adSpendWhere)
      .groupBy(adProduct);

    const adByProduct = new Map<string, number>();
    for (const r of adRows) {
      if (r.productId) adByProduct.set(r.productId, Number(r.total ?? 0));
    }

    const revTotal = pools.revenue;
    const rows: ProductProfitBreakdownRow[] = [];

    for (const [productId, p] of productMap) {
      const share = revTotal > 0 ? p.revenue / revTotal : 0;
      const allocComm = pools.commission * share;
      const allocFulfill = pools.fulfillmentCost * share;
      const allocOps = pools.operationalLoss * share;
      const productAd = adByProduct.get(productId) ?? 0;
      const contribution =
        p.revenue - p.landed - p.delivery - productAd - allocComm - allocFulfill - allocOps;
      const marginPct = p.revenue > 0 ? (contribution / p.revenue) * 100 : 0;
      rows.push({
        productId,
        productName: p.name,
        revenue: p.revenue,
        landedCost: p.landed,
        deliveryFee: p.delivery,
        adSpend: productAd,
        allocatedCommission: allocComm,
        allocatedFulfillment: allocFulfill,
        allocatedOperationalLoss: allocOps,
        contribution,
        marginPct,
        orderCount: p.orderIds.size,
      });
    }

    rows.sort((a, b) => b.contribution - a.contribution);
    return rows;
  }

  async getFinancialOverview(effectiveBranchIds?: string[] | null) {
    // Summary across all time
    const [profitData, invoiceSummary] = await Promise.all([
      this.getProfitReport({ groupBy: 'product' }, effectiveBranchIds),
      this.getInvoiceSummary(null, effectiveBranchIds),
    ]);

    return {
      ...profitData,
      invoices: invoiceSummary,
    };
  }

  // ============================================
  // Approval Requests
  // ============================================

  async createApprovalRequest(input: CreateApprovalRequestInput, actorId: string) {
    const request = await withActor(this.db, { id: actorId }, async (tx) => {
      const rows = await tx
        .insert(schema.approvalRequests)
        .values({
          type: input.type,
          requesterId: actorId,
          amount: sql`${input.amount}::numeric`,
          description: input.description,
          budgetId: input.budgetId ?? null,
        })
        .returning();

      const inserted = rows[0];
      if (!inserted) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create approval request' });
      }
      return inserted;
    });

    // Look up the actor's primary branch for notification group isolation
    const [actorBranch] = await this.db
      .select({ branchId: schema.userBranches.branchId })
      .from(schema.userBranches)
      .where(and(eq(schema.userBranches.userId, actorId), eq(schema.userBranches.isPrimary, true)))
      .limit(1);

    const approverPayload = {
      type: 'finance:approval_required' as const,
      title: 'Approval request pending',
      body: `A ${input.type} approval request for ${input.amount} requires your review.`,
      data: { requestId: request.id, type: input.type, amount: input.amount, branchId: actorBranch?.branchId ?? null },
    };
    this.notifications.enqueueCreateForRole('FINANCE_OFFICER', approverPayload);
    this.notifications.enqueueCreateForRole(
      'SUPER_ADMIN',
      {
        ...approverPayload,
        body: `A ${input.type} approval request for ${input.amount} requires review.`,
      },
    );

    return request;
  }

  async processApproval(input: ProcessApprovalInput, actorId: string) {
    const { updated, request } = await withActor(this.db, { id: actorId }, async (tx) => {
      // Get the existing request
      const existing = await tx
        .select()
        .from(schema.approvalRequests)
        .where(eq(schema.approvalRequests.id, input.requestId))
        .limit(1);

      const found = existing[0];
      if (!found) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Approval request not found' });
      }
      if (found.status !== 'PENDING' && found.status !== 'QUERIED') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Request already processed' });
      }
      // Self-approval prevention
      if (found.requesterId === actorId) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Cannot approve/reject your own request' });
      }

      const updateFields: Record<string, unknown> = {
        status: input.action,
        approverId: actorId,
        approvalReason: input.reason,
        updatedAt: new Date(),
      };
      if (input.action === 'APPROVED' || input.action === 'REJECTED') {
        updateFields['approvedAt'] = new Date();
      }

      const rows = await tx
        .update(schema.approvalRequests)
        .set(updateFields)
        .where(eq(schema.approvalRequests.id, input.requestId))
        .returning();

      const result = rows[0];
      if (!result) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to process approval' });
      }
      return { updated: result, request: found };
    });

    // Notify requester of outcome (outside the transaction)
    if (input.action === 'APPROVED' || input.action === 'REJECTED') {
      this.notifications
        .create({
          userId: request.requesterId,
          type: 'finance:approval_processed',
          title: `Approval request ${input.action.toLowerCase()}`,
          body:
            input.action === 'APPROVED'
              ? 'Your approval request has been approved.'
              : 'Your approval request has been rejected.',
          data: { requestId: request.id, action: input.action },
        })
        .catch(() => {});
    }

    return updated;
  }

  /**
   * Count of approval requests currently in PENDING state. Used by the lightweight admin
   * landing KPI — a single indexed count, intentionally cheap.
   * Scoped by effectiveBranchIds (via requester's branch membership) for company isolation.
   */
  async countPendingApprovalRequests(effectiveBranchIds?: string[] | null): Promise<number> {
    const conditions: SQL[] = [eq(schema.approvalRequests.status, 'PENDING')];
    const bCond = branchScopeCondition(schema.userBranches.branchId, null, effectiveBranchIds);
    if (bCond) {
      conditions.push(bCond);
      const [row] = await this.db
        .select({ count: sql<number>`COUNT(DISTINCT ${schema.approvalRequests.id})` })
        .from(schema.approvalRequests)
        .innerJoin(schema.userBranches, eq(schema.approvalRequests.requesterId, schema.userBranches.userId))
        .where(and(...conditions));
      return row?.count ?? 0;
    }
    const [row] = await this.db
      .select({ count: count() })
      .from(schema.approvalRequests)
      .where(and(...conditions));
    return row?.count ?? 0;
  }

  async listApprovalRequests(input: ListApprovalRequestsInput, effectiveBranchIds?: string[] | null) {
    const conditions: SQL[] = [];
    if (input.status) {
      conditions.push(eq(schema.approvalRequests.status, input.status));
    }
    if (input.approverId) {
      conditions.push(eq(schema.approvalRequests.approverId, input.approverId));
    }

    // Branch-group isolation: approval_requests has no branchId column, so we
    // scope via the requester's branch membership. When effectiveBranchIds is
    // set, only show requests from users who belong to one of those branches.
    const bCond = branchScopeCondition(schema.userBranches.branchId, null, effectiveBranchIds);
    const needsBranchJoin = !!bCond;
    if (bCond) conditions.push(bCond);

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = (input.page - 1) * input.limit;

    const baseFrom = needsBranchJoin
      ? this.db.select().from(schema.approvalRequests)
          .innerJoin(schema.userBranches, eq(schema.approvalRequests.requesterId, schema.userBranches.userId))
      : this.db.select().from(schema.approvalRequests);
    const countFrom = needsBranchJoin
      ? this.db.select({ count: count() }).from(schema.approvalRequests)
          .innerJoin(schema.userBranches, eq(schema.approvalRequests.requesterId, schema.userBranches.userId))
      : this.db.select({ count: count() }).from(schema.approvalRequests);

    const [rawRows, totalRows] = await Promise.all([
      baseFrom
        .where(whereClause)
        .orderBy(desc(schema.approvalRequests.createdAt))
        .limit(input.limit)
        .offset(offset),
      countFrom.where(whereClause),
    ]);

    // When we join user_branches, the result shape nests under
    // `approval_requests` + `user_branches`. Normalise back to flat rows and
    // deduplicate (a requester in multiple branches produces duplicate rows).
    const seen = new Set<string>();
    const requests = [];
    for (const row of rawRows) {
      const ar = needsBranchJoin
        ? (row as Record<string, unknown>)['approval_requests'] as typeof schema.approvalRequests.$inferSelect
        : row as typeof schema.approvalRequests.$inferSelect;
      if (seen.has(ar.id)) continue;
      seen.add(ar.id);
      requests.push(ar);
    }

    return {
      requests,
      pagination: {
        page: input.page,
        limit: input.limit,
        total: totalRows[0]?.count ?? 0,
      },
    };
  }

  // ============================================
  // Budgets
  // ============================================

  async setBudget(input: SetBudgetInput, actorId: string, groupId?: string | null) {
    return withActor(this.db, { id: actorId }, async (tx) => {
      const rows = await tx
        .insert(schema.budgets)
        .values({
          name: input.name,
          departmentOrCampaign: input.departmentOrCampaign,
          totalBudget: sql`${input.totalBudget}::numeric`,
          periodStart: new Date(input.periodStart),
          periodEnd: new Date(input.periodEnd),
          createdBy: actorId,
          groupId: groupId ?? null,
        })
        .returning();

      const budget = rows[0];
      if (!budget) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create budget' });
      }

      return budget;
    });
  }

  async listBudgets(groupId?: string | null) {
    const conditions: SQL[] = [];
    if (groupId) conditions.push(or(eq(schema.budgets.groupId, groupId), isNull(schema.budgets.groupId))!);

    return this.db
      .select()
      .from(schema.budgets)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(schema.budgets.createdAt));
  }

  /**
   * List all budgets together with their approved/committed/remaining totals so the
   * finance overview can render utilization without N+1 lookups.
   */
  async listBudgetsWithUtilization(groupId?: string | null) {
    const conditions: SQL[] = [];
    if (groupId) conditions.push(or(eq(schema.budgets.groupId, groupId), isNull(schema.budgets.groupId))!);

    const budgets = await this.db
      .select()
      .from(schema.budgets)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(schema.budgets.createdAt));

    if (budgets.length === 0) return [];

    const usageRows = await this.db
      .select({
        budgetId: schema.approvalRequests.budgetId,
        status: schema.approvalRequests.status,
        total: sum(schema.approvalRequests.amount),
      })
      .from(schema.approvalRequests)
      .where(
        and(
          isNotNull(schema.approvalRequests.budgetId),
          inArray(
            schema.approvalRequests.status,
            ['APPROVED', 'PENDING'] as const,
          ),
        ),
      )
      .groupBy(schema.approvalRequests.budgetId, schema.approvalRequests.status);

    const usageMap = new Map<string, { approved: number; committed: number }>();
    for (const row of usageRows) {
      if (!row.budgetId) continue;
      const existing = usageMap.get(row.budgetId) ?? { approved: 0, committed: 0 };
      const value = parseFloat(row.total ?? '0');
      if (row.status === 'APPROVED') existing.approved = value;
      else if (row.status === 'PENDING') existing.committed = value;
      usageMap.set(row.budgetId, existing);
    }

    const now = Date.now();
    return budgets.map((b) => {
      const usage = usageMap.get(b.id) ?? { approved: 0, committed: 0 };
      const total = parseFloat(b.totalBudget ?? '0');
      const remaining = total - usage.approved - usage.committed;
      const utilizationPct = total > 0 ? ((usage.approved + usage.committed) / total) * 100 : 0;
      const start = b.periodStart ? new Date(b.periodStart).getTime() : null;
      const end = b.periodEnd ? new Date(b.periodEnd).getTime() : null;
      const isActive = (start === null || start <= now) && (end === null || end >= now);
      return {
        ...b,
        approved: usage.approved,
        committed: usage.committed,
        remaining,
        total,
        utilizationPct,
        isActive,
      };
    });
  }

  async getBudgetUtilization(budgetId: string, activeGroupId?: string | null) {
    const budgetRows = await this.db
      .select()
      .from(schema.budgets)
      .where(eq(schema.budgets.id, budgetId))
      .limit(1);

    const budget = budgetRows[0];
    if (!budget) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Budget not found' });
    }
    assertGroupInScope(budget.groupId, activeGroupId, { message: 'This budget is outside your active company.' });

    const [approvedRows, committedRows] = await Promise.all([
      this.db
        .select({ total: sum(schema.approvalRequests.amount) })
        .from(schema.approvalRequests)
        .where(
          and(
            eq(schema.approvalRequests.budgetId, budgetId),
            eq(schema.approvalRequests.status, 'APPROVED'),
          ),
        ),
      this.db
        .select({ total: sum(schema.approvalRequests.amount) })
        .from(schema.approvalRequests)
        .where(
          and(
            eq(schema.approvalRequests.budgetId, budgetId),
            eq(schema.approvalRequests.status, 'PENDING'),
          ),
        ),
    ]);

    const approved = parseFloat(approvedRows[0]?.total ?? '0');
    const committed = parseFloat(committedRows[0]?.total ?? '0');
    const total = parseFloat(budget.totalBudget ?? '0');

    return {
      budget,
      approved,
      committed,
      remaining: total - approved - committed,
      total,
    };
  }

  // ============================================
  // Materialized Views
  // ============================================

  /**
   * Initialize materialized views for report performance.
   * Creates views if they don't exist. Safe to call multiple times.
   */
  async initMaterializedViews() {
    const { MV_PROFIT_SUMMARY, MV_AD_SPEND_SUMMARY, MV_ORDER_PIPELINE, MV_COMMISSION_SUMMARY, MV_INDEXES } = await import('./materialized-views');

    try {
      // Drop + recreate ad spend MV: definition uses `status = 'APPROVED'` —
      // only approved expenses count in financial totals. `IF NOT EXISTS`
      // on the CREATE won't pick up definition changes otherwise.
      await this.pgClient.unsafe('DROP MATERIALIZED VIEW IF EXISTS mv_ad_spend_summary CASCADE');
      await this.pgClient.unsafe(MV_PROFIT_SUMMARY);
      await this.pgClient.unsafe(MV_AD_SPEND_SUMMARY);
      await this.pgClient.unsafe(MV_ORDER_PIPELINE);
      await this.pgClient.unsafe(MV_COMMISSION_SUMMARY);

      for (const idx of MV_INDEXES) {
        await this.pgClient.unsafe(idx);
      }
    } catch (err) {
      // Views may already exist — not an error
      console.warn('[Finance] Materialized view init:', (err as Error).message);
    }
  }

  /**
   * Refresh all materialized views. Called after data changes
   * (order delivery, cost update, etc.) or on a schedule.
   */
  async refreshMaterializedViews() {
    const { MV_REFRESH_COMMANDS } = await import('./materialized-views');

    const results: Record<string, boolean> = {};

    for (const [name, cmd] of Object.entries(MV_REFRESH_COMMANDS)) {
      try {
        await this.pgClient.unsafe(cmd);
        results[name] = true;
      } catch (err) {
        console.warn(`[Finance] MV refresh ${name} failed:`, (err as Error).message);
        results[name] = false;
      }
    }

    return results;
  }

  /**
   * Fast profit report using materialized views.
   * Falls back to full query if views don't exist.
   */
  // TODO: Materialized views (mv_profit_summary, mv_ad_spend_summary, etc.) do
  // not carry branch/group columns. When effectiveBranchIds is set, fall back to
  // the branch-aware full query. Once servicing_branch_id is added to the MV
  // definitions, the raw SQL path below can be branch-filtered directly.
  async getFastProfitReport(startDate?: string, endDate?: string, effectiveBranchIds?: string[] | null) {
    // Fall back to the branch-aware full query when a company-group scope is active
    if (effectiveBranchIds && effectiveBranchIds.length > 0) {
      const report = await this.getProfitReport({ groupBy: 'product' as const, startDate, endDate }, effectiveBranchIds);
      return { ...report, statusCounts: {} as Record<string, number>, source: 'direct_query' as const };
    }

    try {
      let profitRows: Array<Record<string, unknown>>;
      if (startDate && endDate) {
        profitRows = await this.pgClient.unsafe(
          `SELECT
            COALESCE(SUM(revenue), 0) AS revenue,
            COALESCE(SUM(landed_cost), 0) AS landed_cost,
            COALESCE(SUM(delivery_fee), 0) AS delivery_fee,
            COALESCE(SUM(order_count), 0) AS order_count
          FROM mv_profit_summary
          WHERE delivery_date >= $1 AND delivery_date <= $2`,
          [startDate, endDate],
        );
      } else {
        profitRows = await this.pgClient.unsafe(
          `SELECT
            COALESCE(SUM(revenue), 0) AS revenue,
            COALESCE(SUM(landed_cost), 0) AS landed_cost,
            COALESCE(SUM(delivery_fee), 0) AS delivery_fee,
            COALESCE(SUM(order_count), 0) AS order_count
          FROM mv_profit_summary`,
        );
      }

      // Get ad spend, commission, pipeline from MVs; fulfillment zeroed (see getProfitReport note)
      const [adSpendRows, commissionRows, pipelineRows, fulfillmentRows, revenueByCurrencyRows] = await Promise.all([
        this.pgClient.unsafe(
          startDate && endDate
            ? `SELECT COALESCE(SUM(total_spend), 0) AS total FROM mv_ad_spend_summary WHERE spend_date >= $1 AND spend_date <= $2`
            : `SELECT COALESCE(SUM(total_spend), 0) AS total FROM mv_ad_spend_summary`,
          startDate && endDate ? [startDate, endDate] : [],
        ),
        // mv_commission_summary buckets payouts by DATE_TRUNC('month', period_start); filter by
        // the month range derived from the user's date filter so a request for "April 2026" does
        // not return the all-time total (which produced the inflated numbers on the CEO dashboard).
        this.pgClient.unsafe(
          startDate && endDate
            ? `SELECT COALESCE(SUM(total_commission), 0) AS total
               FROM mv_commission_summary
               WHERE period_month >= DATE_TRUNC('month', $1::date)
                 AND period_month <= DATE_TRUNC('month', $2::date)`
            : `SELECT COALESCE(SUM(total_commission), 0) AS total FROM mv_commission_summary`,
          startDate && endDate ? [startDate, endDate] : [],
        ),
        this.pgClient.unsafe(
          `SELECT status, order_count, total_amount FROM mv_order_pipeline`,
        ),
        Promise.resolve([{ total: '0' }]),
        // Revenue by currency — the MV has no currency dimension, so run a light
        // live grouped query. Its WHERE must MATCH mv_profit_summary's revenue
        // definition EXACTLY (materialized-views.ts): status IN DELIVERED/REMITTED
        // AND delivered_at IS NOT NULL AND is_follow_up = false, grouped by
        // DATE_TRUNC('day', delivered_at). The MV does NOT filter deleted_at, so
        // neither do we — otherwise the per-currency map wouldn't sum to `revenue`.
        this.pgClient.unsafe(
          startDate && endDate
            ? `SELECT COALESCE(currency_code, 'NGN') AS currency_code, COALESCE(SUM(total_amount), 0) AS total
               FROM orders
               WHERE status IN ('DELIVERED','REMITTED') AND delivered_at IS NOT NULL AND is_follow_up = false
                 AND DATE_TRUNC('day', delivered_at) >= $1::date AND DATE_TRUNC('day', delivered_at) <= $2::date
               GROUP BY COALESCE(currency_code, 'NGN')`
            : `SELECT COALESCE(currency_code, 'NGN') AS currency_code, COALESCE(SUM(total_amount), 0) AS total
               FROM orders
               WHERE status IN ('DELIVERED','REMITTED') AND delivered_at IS NOT NULL AND is_follow_up = false
               GROUP BY COALESCE(currency_code, 'NGN')`,
          startDate && endDate ? [startDate, endDate] : [],
        ),
      ]);

      const revenueByCurrency: Record<string, number> = {};
      for (const r of revenueByCurrencyRows as unknown as Array<{ currency_code: string; total: unknown }>) {
        const code = (r.currency_code ?? 'NGN').toUpperCase();
        revenueByCurrency[code] = (revenueByCurrency[code] ?? 0) + Number(r.total ?? 0);
      }

      const revenue = Number(profitRows[0]?.revenue ?? 0);
      const landedCost = Number(profitRows[0]?.landed_cost ?? 0);
      const deliveryFee = Number(profitRows[0]?.delivery_fee ?? 0);
      const adSpend = Number(adSpendRows[0]?.total ?? 0);
      const commission = Number(commissionRows[0]?.total ?? 0);
      const orderCount = Number(profitRows[0]?.order_count ?? 0);
      const fulfillmentCost = Number(fulfillmentRows[0]?.total ?? 0);
      const operationalLoss = 0; // Full report uses correlated subqueries for write-off/shrinkage; keep 0 in fast path

      const trueProfit = revenue - landedCost - deliveryFee - adSpend - commission - fulfillmentCost - operationalLoss;

      const statusCounts: Record<string, number> = {};
      for (const row of pipelineRows) {
        // Exclude DELETED and legacy CANCELLED from pipeline counts —
        // both are "removed" orders (CEO directive 2026-05-23).
        if (row.status === 'DELETED' || row.status === 'CANCELLED') continue;
        statusCounts[row.status as string] = Number(row.order_count ?? 0);
      }

      return {
        revenue,
        revenueByCurrency,
        landedCost,
        deliveryFee,
        adSpend,
        commission,
        fulfillmentCost,
        operationalLoss,
        trueProfit,
        orderCount,
        margin: revenue > 0 ? (trueProfit / revenue) * 100 : 0,
        statusCounts,
        source: 'materialized_view' as const,
      };
    } catch {
      // Materialized views don't exist — fall back to full query
      const report = await this.getProfitReport({ groupBy: 'product' });
      return { ...report, statusCounts: {}, source: 'direct_query' as const };
    }
  }

  // ============================================
  // Overdue Auto-Flagging
  // ============================================

  /**
   * Scan all SENT invoices whose dueDate is in the past.
   * Auto-update their status to OVERDUE with actor = 'SYSTEM'.
   * Returns the count of invoices flagged.
   */
  async flagOverdueInvoices(actorId: string) {
    return withActor(this.db, { id: actorId }, async (tx) => {
      const now = new Date();
      const overdueRows = await tx
        .update(schema.invoices)
        .set({ status: 'OVERDUE' })
        .where(
          and(
            eq(schema.invoices.status, 'SENT'),
            lte(schema.invoices.dueDate, now),
          ),
        )
        .returning();

      return {
        flaggedCount: overdueRows.length,
        flaggedIds: overdueRows.map((inv) => inv.id),
      };
    });
  }

  // ============================================
  // Private helpers
  // ============================================

  private formatReference(refNumber: number): string {
    const year = new Date().getFullYear();
    return `INV-${year}-${String(refNumber).padStart(4, '0')}`;
  }

  /**
   * Per-shipment unit economics (CEO directive 2026-05-08): "what did it cost
   * to bring this shipment in, and what did we make selling it?"
   *
   * Cost side is exact:
   *  - factoryCost × receivedQty per line
   *  - allocatedLandingCost (per-line slice of shipments.totalLandingCost)
   *
   * Sold side is FIFO-deterministic at the *aggregate* level: each shipment
   * line links to a `stock_batches` row whose `quantity − remaining_quantity`
   * tells us how many units from THAT specific batch have been delivered.
   * We can't yet pin which exact orders consumed those units (no
   * `order_items.batch_id` link), so revenue is approximated as
   * `unitsSold × avgDeliveredPrice` where `avgDeliveredPrice` is the
   * average per-unit revenue across that product's recent delivered orders.
   * The UI labels this clearly so finance reads it as an estimate, not a
   * line-item P&L.
   */
  async getProfitByShipment(input: ProfitByShipmentInput, groupId?: string | null) {
    // Company-group isolation: verify shipment's destination location belongs to the caller's group
    const groupCondition = groupId
      ? and(
          eq(schema.shipments.id, input.shipmentId),
          sql`${schema.shipments.destinationLocationId} IN (
            SELECT ll.id FROM logistics_locations ll
            JOIN logistics_providers lp ON lp.id = ll.provider_id
            WHERE lp.group_id = ${groupId}
          )`,
        )
      : eq(schema.shipments.id, input.shipmentId);

    const [shipment] = await this.db
      .select({
        id: schema.shipments.id,
        referenceNumber: schema.shipments.referenceNumber,
        label: schema.shipments.label,
        status: schema.shipments.status,
        supplierName: schema.shipments.supplierName,
        supplierReference: schema.shipments.supplierReference,
        totalLandingCost: schema.shipments.totalLandingCost,
        arrivedAt: schema.shipments.arrivedAt,
        verifiedAt: schema.shipments.verifiedAt,
        createdAt: schema.shipments.createdAt,
      })
      .from(schema.shipments)
      .where(groupCondition)
      .limit(1);

    if (!shipment) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Shipment not found' });
    }

    const lineRows = await this.db
      .select({
        id: schema.shipmentLines.id,
        productId: schema.shipmentLines.productId,
        productName: schema.products.name,
        expectedQuantity: schema.shipmentLines.expectedQuantity,
        receivedQuantity: schema.shipmentLines.receivedQuantity,
        factoryCost: schema.shipmentLines.factoryCost,
        allocatedLandingCost: schema.shipmentLines.allocatedLandingCost,
        batchId: schema.shipmentLines.batchId,
        batchQuantity: schema.stockBatches.quantity,
        batchRemainingQuantity: schema.stockBatches.remainingQuantity,
        baseSalePrice: schema.products.baseSalePrice,
      })
      .from(schema.shipmentLines)
      .leftJoin(schema.products, eq(schema.shipmentLines.productId, schema.products.id))
      .leftJoin(schema.stockBatches, eq(schema.shipmentLines.batchId, schema.stockBatches.id))
      .where(eq(schema.shipmentLines.shipmentId, input.shipmentId));

    // Average per-unit delivered price by product — anchors the revenue
    // estimate. We bound the lookup to the last 90 days so a defunct promo
    // from a year ago doesn't skew an active product.
    const productIds = lineRows
      .map((l) => l.productId)
      .filter((id): id is string => !!id);
    let avgPriceByProduct = new Map<string, number>();
    if (productIds.length > 0) {
      const ninetyDaysAgo = new Date();
      ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);
      const priceRows = await this.db
        .select({
          productId: schema.orderItems.productId,
          avg: sql<string>`AVG((${schema.orderItems.unitPrice})::numeric)`.as('avg'),
        })
        .from(schema.orderItems)
        .innerJoin(schema.orders, eq(schema.orderItems.orderId, schema.orders.id))
        .where(
          and(
            inArray(schema.orderItems.productId, productIds),
            inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
            gte(schema.orders.deliveredAt, ninetyDaysAgo),
          ),
        )
        .groupBy(schema.orderItems.productId);
      avgPriceByProduct = new Map(
        priceRows.map((r) => [r.productId, Number(r.avg ?? 0)]),
      );
    }

    type ShipmentProfitLine = {
      lineId: string;
      productId: string | null;
      productName: string | null;
      expectedQuantity: number;
      receivedQuantity: number;
      factoryCost: number;
      allocatedLandingCost: number;
      totalCostIn: number;
      unitsSold: number;
      unitsRemaining: number;
      avgUnitPrice: number;
      estimatedRevenue: number;
      estimatedProfit: number;
    };

    const linesOut: ShipmentProfitLine[] = lineRows.map((l) => {
      const received = l.receivedQuantity ?? 0;
      const factoryCost = Number(l.factoryCost ?? 0);
      const landing = Number(l.allocatedLandingCost ?? 0);
      const totalCostIn = factoryCost * received + landing;
      const batchQty = l.batchQuantity ?? 0;
      const batchRemaining = l.batchRemainingQuantity ?? 0;
      const unitsSold = Math.max(0, batchQty - batchRemaining);
      const avgUnitPrice = l.productId
        ? (avgPriceByProduct.get(l.productId) ?? Number(l.baseSalePrice ?? 0))
        : 0;
      const estimatedRevenue = unitsSold * avgUnitPrice;
      const perUnitCost = received > 0 ? totalCostIn / received : 0;
      const soldCost = perUnitCost * unitsSold;
      const estimatedProfit = estimatedRevenue - soldCost;
      return {
        lineId: l.id,
        productId: l.productId ?? null,
        productName: l.productName ?? null,
        expectedQuantity: l.expectedQuantity,
        receivedQuantity: received,
        factoryCost,
        allocatedLandingCost: landing,
        totalCostIn,
        unitsSold,
        unitsRemaining: batchRemaining,
        avgUnitPrice,
        estimatedRevenue,
        estimatedProfit,
      };
    });

    const totals = linesOut.reduce(
      (acc, l) => ({
        receivedQuantity: acc.receivedQuantity + l.receivedQuantity,
        factoryCostTotal: acc.factoryCostTotal + l.factoryCost * l.receivedQuantity,
        landingCostTotal: acc.landingCostTotal + l.allocatedLandingCost,
        totalCostIn: acc.totalCostIn + l.totalCostIn,
        unitsSold: acc.unitsSold + l.unitsSold,
        unitsRemaining: acc.unitsRemaining + l.unitsRemaining,
        estimatedRevenue: acc.estimatedRevenue + l.estimatedRevenue,
        estimatedProfit: acc.estimatedProfit + l.estimatedProfit,
      }),
      {
        receivedQuantity: 0,
        factoryCostTotal: 0,
        landingCostTotal: 0,
        totalCostIn: 0,
        unitsSold: 0,
        unitsRemaining: 0,
        estimatedRevenue: 0,
        estimatedProfit: 0,
      },
    );

    return {
      shipment: {
        id: shipment.id,
        referenceNumber: shipment.referenceNumber,
        label: shipment.label,
        status: shipment.status,
        supplierName: shipment.supplierName,
        supplierReference: shipment.supplierReference,
        totalLandingCost: Number(shipment.totalLandingCost ?? 0),
        arrivedAt: shipment.arrivedAt,
        verifiedAt: shipment.verifiedAt,
        createdAt: shipment.createdAt,
      },
      lines: linesOut,
      totals,
      /**
       * Revenue + profit are *estimates* — see service docstring. UI must
       * render the "estimated" label so finance reads it as a planning
       * number, not a closed P&L.
       */
      revenueIsEstimated: true,
    };
  }

  // ── General Ledger ─────────────────────────────────────────

  async getGeneralLedger(
    input: GeneralLedgerInput,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
  ) {
    const { startDate, endDate, entryType, search, page, limit } = input;

    // ── Company scoping ──
    // gl_entries carry a group_id (company). Without this filter the ledger
    // returned every company's entries to any finance.read user (cross-company
    // leak). Resolve the company group(s) from the caller's branch scope and
    // constrain gl_entries.group_id. A null scope (SUPER_ADMIN / SUPPORT with no
    // company selected) intentionally sees all companies.
    const scopeBranchIds =
      branchId ? [branchId] : (effectiveBranchIds && effectiveBranchIds.length ? effectiveBranchIds : null);
    let scopedGroupIds: string[] | null = null;
    if (scopeBranchIds) {
      const gRows = await this.db
        .select({ groupId: schema.branches.groupId })
        .from(schema.branches)
        .where(inArray(schema.branches.id, scopeBranchIds));
      const ids = [...new Set(gRows.map((r) => r.groupId).filter((g): g is string => !!g))];
      // Non-empty branch scope that resolves to no group → match nothing rather
      // than fall through to org-wide (prevents an empty-scope leak).
      scopedGroupIds = ids;
    }

    // ── Query gl_entries directly — single source of truth ──
    const conditions: SQL[] = [];
    if (scopedGroupIds !== null) {
      conditions.push(
        scopedGroupIds.length
          ? inArray(schema.glEntries.groupId, scopedGroupIds)
          : sql`false`,
      );
    }
    if (startDate) conditions.push(gte(schema.glEntries.postingDate, startDate));
    if (endDate) conditions.push(lte(schema.glEntries.postingDate, endDate));
    if (entryType && entryType !== 'all') {
      const voucherMap: Record<string, string> = {
        journal_entry: 'JOURNAL_ENTRY',
        sales_invoice: 'SALES_INVOICE',
        payment: 'PAYMENT',
        purchase_receipt: 'PURCHASE_RECEIPT',
        payroll: 'PAYROLL',
        expense: 'EXPENSE',
      };
      const mapped = voucherMap[entryType];
      if (mapped) conditions.push(eq(schema.glEntries.voucherType, mapped as typeof schema.glEntries.voucherType.enumValues[number]));
    }
    if (search) {
      const q = `%${search.toLowerCase()}%`;
      conditions.push(
        or(
          sql`LOWER(${schema.glEntries.remarks}) LIKE ${q}`,
          sql`LOWER(${schema.accounts.name}) LIKE ${q}`,
          sql`LOWER(${schema.accounts.code}) LIKE ${q}`,
        )!,
      );
    }

    const whereClause = conditions.length ? and(...conditions) : undefined;

    // Count + summary in parallel with paginated rows
    const [rows, [totalsRow]] = await Promise.all([
      this.db
        .select({
          id: schema.glEntries.id,
          postingDate: schema.glEntries.postingDate,
          debit: schema.glEntries.debit,
          credit: schema.glEntries.credit,
          voucherType: schema.glEntries.voucherType,
          voucherId: schema.glEntries.voucherId,
          remarks: schema.glEntries.remarks,
          journalDescription: schema.journalEntries.description,
          accountCode: schema.accounts.code,
          accountName: schema.accounts.name,
          accountRootType: schema.accounts.rootType,
          createdAt: schema.glEntries.createdAt,
        })
        .from(schema.glEntries)
        .innerJoin(schema.accounts, eq(schema.accounts.id, schema.glEntries.accountId))
        // Journal lines often carry no remarks of their own: show the entry's description.
        .leftJoin(
          schema.journalEntries,
          and(
            eq(schema.glEntries.voucherType, 'JOURNAL_ENTRY'),
            eq(schema.journalEntries.id, schema.glEntries.voucherId),
          ),
        )
        .where(whereClause)
        .orderBy(desc(schema.glEntries.createdAt))
        .limit(limit)
        .offset((page - 1) * limit),

      this.db
        .select({
          total: count(),
          totalDebits: sum(schema.glEntries.debit),
          totalCredits: sum(schema.glEntries.credit),
        })
        .from(schema.glEntries)
        .innerJoin(schema.accounts, eq(schema.accounts.id, schema.glEntries.accountId))
        .where(whereClause),
    ]);

    const total = Number(totalsRow?.total ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));

    return {
      entries: rows.map((r) => ({
        id: r.id,
        entryType: r.voucherType.toLowerCase(),
        eventDate: new Date(r.postingDate).toISOString(),
        amount: String(Math.max(Number(r.debit), Number(r.credit))),
        balanceEffect: Number(r.debit) - Number(r.credit),
        status: 'POSTED',
        description: r.remarks ?? r.journalDescription ?? '',
        counterpartyName: null,
        userName: null,
        accountCode: r.accountCode,
        accountName: r.accountName,
      })),
      total,
      page,
      totalPages,
      limit,
      summary: {
        totalDebits: String(totalsRow?.totalDebits ?? 0),
        totalCredits: String(totalsRow?.totalCredits ?? 0),
      },
    };
  }

  // ── General Ledger — User Picker ───────────────────────────

  async getGeneralLedgerUsers(
    effectiveBranchIds?: string[] | null,
  ): Promise<Array<{ id: string; name: string; role: string }>> {
    // Collect distinct user IDs from all financial-transaction sources
    const [mbIds, adSpendIds, fundingIds, payrollIds, remittanceIds] = await Promise.all([
      // Orders — media buyers
      this.db
        .selectDistinct({ userId: schema.orders.mediaBuyerId })
        .from(schema.orders)
        .where(
          and(
            isNotNull(schema.orders.mediaBuyerId),
            isNull(schema.orders.deletedAt),
            ...(effectiveBranchIds?.length ? [inArray(schema.orders.servicingBranchId, effectiveBranchIds)] : []),
          ),
        ),
      // Ad spend logs — media buyers
      this.db
        .selectDistinct({ userId: schema.adSpendLogs.mediaBuyerId })
        .from(schema.adSpendLogs),
      // Marketing funding — senders + receivers
      this.db
        .select({ userId: schema.marketingFunding.senderId })
        .from(schema.marketingFunding)
        .union(
          this.db
            .select({ userId: schema.marketingFunding.receiverId })
            .from(schema.marketingFunding),
        ),
      // Payout records — staff
      this.db
        .selectDistinct({ userId: schema.payoutRecords.staffId })
        .from(schema.payoutRecords),
      // Delivery remittances — sent by
      this.db
        .selectDistinct({ userId: schema.deliveryRemittances.sentBy })
        .from(schema.deliveryRemittances),
    ]);

    const userIdSet = new Set<string>();
    for (const row of [...mbIds, ...adSpendIds, ...fundingIds, ...payrollIds, ...remittanceIds]) {
      if (row.userId) userIdSet.add(row.userId);
    }

    if (userIdSet.size === 0) return [];

    const users = await this.db
      .select({ id: schema.users.id, name: schema.users.name, role: schema.users.role })
      .from(schema.users)
      .where(inArray(schema.users.id, [...userIdSet]))
      .orderBy(schema.users.name);

    return users;
  }
}
