import { Injectable, Inject, Logger } from '@nestjs/common';
import { TRPCError } from '@trpc/server';
import { and, count, desc, eq, gte, ilike, inArray, isNull, lt, lte, ne, notInArray, or, sql, asc, exists, type SQL } from 'drizzle-orm';
import { offerLabelMatches } from '../common/db/offer-label-match';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { db as schema, SYSTEM_ACTOR_ID, formatOrderCustomerPhoneDisplay, formatOrderNumber, type OrderStatus, type DuplicateRules } from '@yannis/shared';
import type { ListCartOrdersInput, UpdateCartOrderInput, CreateCartOrderRoutingRuleInput, UpdateCartOrderRoutingRuleInput } from '@yannis/shared';
import { DRIZZLE, PG_CLIENT_RAW } from '../database/database.module';
import type postgres from 'postgres';
import { withActor } from '../common/db/with-actor';
import { unsafeWithActor, uuidListLiteral } from '../common/db/unsafe-with-actor';
import {
  cartRealOrderMatchesQuery,
  CART_SESSION_WINDOW_SQL,
  PHONE_TAIL_DIGITS,
  type CartRealOrderMatch,
} from './cart-order-real-order-match';
import { branchScopeCondition, closerBranchOrAssignedCondition } from '../common/db/branch-scope-condition';
import { countryScopeCondition } from '../common/db/country-scope-condition';
import { loadCloserServicingBranchResolver } from '../common/db/closer-servicing-branch';
import { assertEntityInScopeAny } from '../common/db/assert-entity-in-scope';
import { nigeriaDayStart, nigeriaDayEnd, nigeriaCarryOverMonthStart } from '../common/utils/date-range';
import type { SessionUser } from '../common/decorators/current-user.decorator';
import { isTransitionAllowed } from '../orders/order-state-machine';
import { expandCustomerPhoneSearchDigitRuns } from '../orders/orders.service';
import { InventoryService } from '../inventory/inventory.service';
import { GeneralLedgerService } from '../finance/general-ledger.service';
import { DuplicateRulesService } from '../settings/duplicate-rules.service';
import { FULL_FORM_CART_SQL, PULL_HOLD_MINUTES } from './unsubmitted-form';
import { noTargetServicingBranch } from './cart-routing-no-target';
import { CART_LINE_PRICE_SQL } from './cart-line-price';
import { parseOrderNumberSearch } from '../common/utils/parse-order-number';
import { isCartMerged } from './cart-merge-mode';
import { GRADUATION_STOCK_RETRY_FROM, stockAlreadyHandledByHand } from '../orders/graduation-stock-cutoff';
// Raw SQL pull/backfill calls PostgreSQL uuidv7().
// PG 18 has it natively; older DBs get a polyfill via migration 0275.

/** Valid values for the order_timeline_events.event_type enum.
 *  Cart order timeline uses plain text — filter before copying to orders. */
const VALID_TIMELINE_EVENT_TYPES = new Set([
  'ORDER_RECEIVED', 'ORDER_AUTO_ASSIGNED', 'ORDER_MANUALLY_ASSIGNED',
  'ORDER_REASSIGNED', 'ORDER_CLAIMED', 'ORDER_VIEWED',
  'CALL_INITIATED', 'CALL_COMPLETED', 'CALL_NO_ANSWER', 'CALL_FAILED',
  'MANUAL_CALL_LOGGED', 'SMS_SENT', 'WHATSAPP_SENT',
  'ORDER_CONFIRMED', 'ORDER_CANCELLED', 'ADDRESS_UPDATED', 'QUANTITY_UPDATED',
  'CALLBACK_SCHEDULED', 'ORDER_ALLOCATED', 'ORDER_DISPATCHED',
  'ORDER_IN_TRANSIT', 'ORDER_DELIVERED', 'ORDER_PARTIALLY_DELIVERED',
  'ORDER_RETURNED', 'ORDER_RESTOCKED', 'ORDER_WRITTEN_OFF',
  'SUPERVISOR_WATCHING', 'PAYMENT_RECEIVED', 'ORDER_ARCHIVED', 'ORDER_DELETED',
  'LINE_PRICE_CHANGE_REQUESTED', 'LINE_PRICE_CHANGE_APPROVED', 'LINE_PRICE_CHANGE_REJECTED',
  'CS_ORDER_COMMENT', 'ORDER_RESTORED', 'ORDER_RETRACKED',
  'ORDER_CS_TRANSFERRED_POST_STATUS', 'ORDER_DUPLICATE_FLAGGED', 'ORDER_UNFROZEN',
  'ORDER_FROZEN', 'ORDER_REMITTED',
]);

/** Timeline wording for a cart order matched to a real order. */
function cartRealOrderReasonText(m: CartRealOrderMatch, label: string): string {
  switch (m.match_type) {
    case 'CART_LINK': return `the customer completed this cart as order ${label}`;
    case 'CART_CONVERTED': return `this cart was converted into order ${label}`;
    case 'SAME_PRODUCT': return `the customer already has order ${label} for the same product`;
    case 'SAME_SESSION': return `the customer placed order ${label} in the same session`;
  }
}

/** Re-exported: older importers. */
export { GRADUATION_STOCK_RETRY_FROM };

/** Marketing Orders table filters, applied to cart orders by `getStatusCounts` / `getDeliveredCarryOverCount`. */
export type CartOrderFormFilters = {
  campaignId?: string;
  formType?: 'crm' | 'external';
  productId?: string;
};

/** Cron runs that pull nothing write a sync-log heartbeat at most this often. */
const EMPTY_SYNC_LOG_EVERY_MINUTES = 60;

@Injectable()
export class CartOrdersService {

  /**
   * Company order prefix for a record, via its branch. Labels written into
   * timeline text carry the company (ZAR-113037) rather than a shared YNS-.
   */
  private async resolveOrderPrefix(rec: {
    servicingBranchId?: string | null;
    branchId?: string | null;
  }): Promise<string | null> {
    const branchId = rec.servicingBranchId ?? rec.branchId;
    if (!branchId) return null;
    const [row] = await this.db
      .select({ orderPrefix: schema.branchGroups.orderPrefix })
      .from(schema.branches)
      .innerJoin(schema.branchGroups, eq(schema.branchGroups.id, schema.branches.groupId))
      .where(eq(schema.branches.id, branchId))
      .limit(1);
    return row?.orderPrefix ?? null;
  }
  private readonly logger = new Logger(CartOrdersService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>,
    @Inject(PG_CLIENT_RAW) private readonly pg: ReturnType<typeof postgres>,
    private readonly inventoryService: InventoryService,
    private readonly generalLedger: GeneralLedgerService,
    private readonly duplicateRules: DuplicateRulesService,
  ) {
    // Boot backfill: set media_buyer_id on cart_orders that are missing it, ONLY
    // from the source cart abandonment's own campaign MB. Never guesses.
    this.backfillMissingMediaBuyers().catch((err) =>
      this.logger.warn(`Cart orders MB backfill failed: ${err.message}`),
    );
    // Seed default routing rule on boot (idempotent)
    this.seedDefaultRoutingRule().catch((err) =>
      this.logger.warn(`Cart routing rule seed failed: ${err.message}`),
    );
    // Backfill cart_order_items for any cart orders missing line items.
    // Also re-run on the abandon cron — pull Step A+B are not transactional, so a
    // failed Step B leaves orphan cart_orders with no products until repair.
    this.backfillMissingCartOrderItems().catch((err) =>
      this.logger.warn(`Cart order items backfill failed: ${err.message}`),
    );
    // Retry orphaned graduations 60s after boot
    setTimeout(() => {
      this.retryFailedGraduations().catch((err) =>
        this.logger.error(`Cart graduation retry failed: ${err instanceof Error ? err.message : err}`),
      );
    }, 60_000);
  }

  /** Exposed for integration tests; runs on every boot (cheap, idempotent). */
  async backfillMissingMediaBuyers() {
    // Resolve only from the cart order's own source cart → its campaign → MB.
    // Skips rows where nothing would change, so a boot does not rewrite (and
    // re-history) every unattributable row.
    const r1 = await withActor(this.db, { id: SYSTEM_ACTOR_ID }, (tx) => tx.execute(sql`
      UPDATE cart_orders co
      SET media_buyer_id = COALESCE(co.media_buyer_id, c.media_buyer_id),
          campaign_id    = COALESCE(co.campaign_id, ca.campaign_id)
      FROM cart_abandonments ca
      JOIN campaigns c ON c.id = ca.campaign_id
      WHERE co.source_cart_id = ca.id
        AND (
          (co.media_buyer_id IS NULL AND c.media_buyer_id IS NOT NULL)
          OR co.campaign_id IS NULL
        )
    `));
    // No second pass. A cart order whose source cart has no campaign (or whose
    // campaign has no MB) stays media_buyer_id = NULL: unattributed is better than
    // misattributed. A former Pass 2 picked a random campaign + MB from the cart
    // order's branch on every boot, crediting sales to MBs who never ran the ad.
    const total = (r1 as unknown as { count?: number })?.count ?? 0;
    if (total > 0) {
      this.logger.log(`Backfilled media_buyer_id/campaign_id on ${total} cart orders`);
    }
  }

  private async seedDefaultRoutingRule() {
    const LAGOS_BRANCH_ID = '00000000-0000-0000-0000-000000000001';
    const RULE_ID = 'a0000000-0000-0000-0000-000000000001';
    // Seed the default "carts → Lagos" rule. This runs in the CONSTRUCTOR, which
    // executes BEFORE the OnApplicationBootstrap migration runner — so on the
    // first boot after this feature deploys, the currency_code column may not
    // exist yet. We therefore DON'T reference currency_code here: insert the base
    // rule with the always-present columns, and let migration 0337 stamp the
    // NGN scope + rename (it runs idempotently on boot). The currency-scoping of
    // this rule is thus owned by 0337, not the seeder. `updated_at`/`created_at`
    // default in-DB.
    await withActor(this.db, { id: SYSTEM_ACTOR_ID }, (tx) => tx.execute(sql`
      INSERT INTO cart_order_routing_rules (id, name, source_branch_id, target_branch_id, priority, enabled)
      VALUES (${RULE_ID}, 'NGN carts → Lagos', NULL, ${LAGOS_BRANCH_ID}, 10, true)
      ON CONFLICT (id) DO NOTHING
    `));
    // NOTE: the previous per-boot backfill that force-moved EVERY cart order to
    // Lagos was REMOVED — it would clobber the servicing branch of non-NGN carts
    // (and any cart correctly routed by a country rule) on every restart. Cart
    // servicing branch is now set once at pull time by resolveRoutingBranch,
    // which honours currency-scoped rules. Only NULL (never-routed) carts are
    // given the NGN default, and only when they are NGN.
    const result = await withActor(this.db, { id: SYSTEM_ACTOR_ID }, (tx) => tx.execute(sql`
      UPDATE cart_orders
      SET servicing_branch_id = ${LAGOS_BRANCH_ID}, updated_at = now()
      WHERE servicing_branch_id IS NULL
        AND COALESCE(currency_code, 'NGN') = 'NGN'
    `));
    const backfilled = (result as unknown as { count?: number })?.count ?? 0;
    if (backfilled > 0) {
      this.logger.log(`Set default Lagos branch on ${backfilled} unrouted NGN cart order(s)`);
    }
  }

  /**
   * Backfill cart_order_items for cart orders that were pulled without line items.
   * Safe to call repeatedly (idempotent). Used on boot and every abandon cron tick
   * because pull Step A commits before Step B — a failed/partial Step B otherwise
   * leaves Product/Amount blank on Cart Orders until the next API restart.
   */
  async backfillMissingCartOrderItems(): Promise<number> {
    // Use pg.unsafe() to bypass Drizzle — simple protocol avoids trigger conflict.
    // RETURNING id: the system-actor prefix makes this a two-statement query, whose
    // command count postgres.js does not report reliably, so count returned rows.
    const insertedRows = await unsafeWithActor<{ id: string }>(this.pg, { id: SYSTEM_ACTOR_ID }, `
      INSERT INTO cart_order_items (id, cart_order_id, product_id, quantity, unit_price, offer_label)
      SELECT
        uuidv7(), co.id, ca.product_id, COALESCE(ca.quantity, 1),
        -- Same precedence as Step B in pullFromAbandonedCarts and as the catalog's
        -- own loadActiveOfferTemplatesByProductIds: offer_group_items (newest) ->
        -- offer_templates -> products.offers jsonb -> base_sale_price, matching the
        -- cart's offer_label first and falling back to the cheapest ACTIVE tier.
        -- Reading only products.offers booked every offer_group_items-priced
        -- product at 0. This repair path runs on every API boot, so leaving it
        -- unfixed would re-create the free orders Step B now avoids.
        ${CART_LINE_PRICE_SQL},
        ca.offer_label
      FROM cart_orders co
      JOIN cart_abandonments ca ON ca.id = co.source_cart_id
      JOIN products p ON p.id = ca.product_id
      WHERE NOT EXISTS (
        SELECT 1 FROM cart_order_items coi WHERE coi.cart_order_id = co.id
      )
        AND ca.product_id IS NOT NULL
        -- unit_price is NOT NULL: skip unpriced carts instead of aborting the
        -- batch or booking them free. They are retried once the catalog is priced.
        AND ${CART_LINE_PRICE_SQL} IS NOT NULL
      RETURNING id
    `);
    const inserted = insertedRows.length;
    if (inserted > 0) {
      this.logger.log(`Backfilled ${inserted} missing cart_order_items from source carts`);
      await unsafeWithActor(this.pg, { id: SYSTEM_ACTOR_ID }, `
        UPDATE cart_orders co
        SET total_amount = sub.line_total, updated_at = now()
        FROM (
          SELECT coi.cart_order_id, SUM(coi.unit_price * coi.quantity) AS line_total
          FROM cart_order_items coi
          GROUP BY coi.cart_order_id
        ) sub
        WHERE co.id = sub.cart_order_id
          AND (co.total_amount IS NULL OR co.total_amount = 0)
      `);
    }
    return inserted;
  }

  /**
   * Reconcile cart orders that are really real orders — the background safety
   * net for the edge-form ↔ cart double-order race (the edge-form supersede
   * block is best-effort and only matches phone_hash + exact product).
   *
   * Matching lives in `cartRealOrderMatchesQuery` (cart_id link, CONVERTED
   * source cart, same phone + same product, same phone in the same session).
   *
   *  - UNPROCESSED / CS_ASSIGNED / CS_ENGAGED → soft-deleted as a duplicate.
   *  - CONFIRMED and beyond carry financial + graduation state and are NEVER
   *    auto-deleted; they are flagged (is_duplicate = CART_EDGE_FORM_DUPE) for
   *    HoCS review, once. A same-product match more than 14 days after the cart
   *    is a repeat purchase, not a duplicate, so it is not flagged.
   *  - Every write runs through withActor() with a timeline event naming the
   *    real order (Pillar 4).
   *  - Per-company switch DUPLICATE_RULES.cartReconcile: DELETE (above), FLAG
   *    (early stages are flagged like progressed ones, never deleted), OFF.
   *
   * Runs the always-on own-order pass first (see `reconcileOwnOrderCartOrders`),
   * then the duplicate-rule pass.
   */
  async reconcileDuplicateCartOrders(): Promise<number> {
    const own = await this.reconcileOwnOrderCartOrders();
    return own + (await this.reconcileRuleDuplicateCartOrders());
  }

  /**
   * ALWAYS ON, not a duplicate rule: close the cart order once the cart's OWN
   * order exists (cart_id link, CONVERTED source cart, or the same phone in the
   * cart's session; see OWN_ORDER_MATCH_TYPES).
   *
   * Why (2026-11-03): with DUPLICATE_RULES.cartReconcile OFF (the default) a
   * cart pulled a moment before its submit landed, or a customer typed in again
   * an hour later, kept a live cart order next to the real order, so CS chased
   * a customer who had already ordered and the media buyer saw the order "stuck
   * in Cart Orders". The pull already applies this same check as always-on; this
   * covers orders that land after the pull.
   *
   *  - UNPROCESSED / CS_ASSIGNED (nobody has called yet) → soft-deleted.
   *  - CS_ENGAGED and beyond → flagged only (CS is working it; called cart
   *    orders are never auto-closed, owner decision).
   * withActor + a timeline event naming the real order on every write.
   */
  private async reconcileOwnOrderCartOrders(): Promise<number> {
    // Runs every 2 minutes, so keep it to recent cart orders: an own order can
    // only appear within CART_LINK_WINDOW_SQL (72h) of the cart order, and 30
    // days still sweeps the backlog. Without this bound the progressed pass
    // matched every delivered cart order in history against every order.
    const recent = sql`co.created_at >= now() - INTERVAL '30 days'`;
    const unworked = (await this.db.execute(sql`
      ${cartRealOrderMatchesQuery(sql`${recent} AND co.status IN ('UNPROCESSED','CS_ASSIGNED')`, { ownOrderOnly: true })}
      LIMIT 500
    `)) as unknown as CartRealOrderMatch[];
    const worked = (await this.db.execute(sql`
      ${cartRealOrderMatchesQuery(sql`${recent} AND co.status NOT IN ('UNPROCESSED','CS_ASSIGNED') AND co.is_duplicate IS NULL`, { ownOrderOnly: true })}
      LIMIT 500
    `)) as unknown as CartRealOrderMatch[];
    if (unworked.length === 0 && worked.length === 0) return 0;

    const all = [...unworked, ...worked];
    const cartRows = await this.db
      .select({ id: schema.cartOrders.id, branchId: schema.cartOrders.branchId })
      .from(schema.cartOrders)
      .where(inArray(schema.cartOrders.id, all.map((m) => m.cart_order_id)));
    const branchByCartOrder = new Map(cartRows.map((r) => [r.id, r.branchId ?? null]));
    const prefixOf = this.memoizedOrderPrefix();
    const labelByOrder = new Map<string, string>();
    for (const m of all) {
      labelByOrder.set(m.order_id, formatOrderNumber(Number(m.order_number), await prefixOf(m.order_branch_id)));
    }
    const reason = (m: CartRealOrderMatch) => cartRealOrderReasonText(m, labelByOrder.get(m.order_id) ?? '');

    await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
      const now = new Date();
      for (const m of unworked) {
        await tx
          .update(schema.cartOrders)
          .set({ status: 'DELETED', deletedAt: now, updatedAt: now, isDuplicate: 'CART_EDGE_FORM_DUPE', duplicateOfId: m.order_id })
          .where(and(eq(schema.cartOrders.id, m.cart_order_id), isNull(schema.cartOrders.deletedAt)));
      }
      for (const m of worked) {
        await tx
          .update(schema.cartOrders)
          .set({ isDuplicate: 'CART_EDGE_FORM_DUPE', duplicateOfId: m.order_id, updatedAt: now })
          .where(and(eq(schema.cartOrders.id, m.cart_order_id), isNull(schema.cartOrders.isDuplicate)));
      }
      await tx.insert(schema.cartOrderTimelineEvents).values([
        ...unworked.map((m) => ({
          cartOrderId: m.cart_order_id,
          eventType: 'ORDER_DELETED',
          actorId: null,
          actorName: 'System',
          description: `Cart order deleted: ${reason(m)}. Not yet called, so closed automatically.`,
          metadata: { reason: 'RECONCILED_OWN_ORDER', matchType: m.match_type, orderId: m.order_id },
          branchId: branchByCartOrder.get(m.cart_order_id) ?? null,
        })),
        ...worked.map((m) => ({
          cartOrderId: m.cart_order_id,
          eventType: 'CS_COMMENT',
          actorId: null,
          actorName: 'System',
          description: `Already ordered: ${reason(m)}. Flagged, not deleted, because CS is already working this cart order.`,
          metadata: { reason: 'FLAGGED_OWN_ORDER', matchType: m.match_type, orderId: m.order_id },
          branchId: branchByCartOrder.get(m.cart_order_id) ?? null,
        })),
      ]);
    });
    this.logger.log(
      `Reconciled cart orders against their own orders: ${unworked.length} deleted, ${worked.length} flagged`,
    );
    return unworked.length + worked.length;
  }

  /** The duplicate-rule pass (DUPLICATE_RULES.cartReconcile), see reconcileDuplicateCartOrders. */
  private async reconcileRuleDuplicateCartOrders(): Promise<number> {
    const { byGroup, fallback } = await this.duplicateRules.allCompanies();
    const offGroups = [...byGroup.entries()].filter(([, r]) => r.cartReconcile.mode === 'OFF').map(([g]) => g);
    if (fallback.cartReconcile.mode === 'OFF' && offGroups.length === byGroup.size) return 0;
    // Keep switched-off companies out of the LIMIT so they cannot starve the rest.
    const notOffCompany = offGroups.length > 0
      ? sql` AND NOT EXISTS (SELECT 1 FROM branches rb WHERE rb.id = co.branch_id AND rb.group_id IN (${sql.join(offGroups.map((g) => sql`${g}::uuid`), sql`, `)}))`
      : sql``;
    // Cart orders with no company use the fallback; when that is OFF keep them
    // out of the LIMIT too, or they can fill it every tick.
    const notOffFallback = fallback.cartReconcile.mode === 'OFF'
      ? sql` AND EXISTS (SELECT 1 FROM branches fbb WHERE fbb.id = co.branch_id AND fbb.group_id IS NOT NULL)`
      : sql``;
    const notOff = sql`${notOffCompany}${notOffFallback}`;
    // In a FLAG-mode company an early-stage cart order it already flagged is
    // settled, so skip it (no re-flagging every tick). A company back on DELETE
    // still sees those rows and deletes them.
    const flagGroups = [...byGroup.entries()].filter(([, r]) => r.cartReconcile.mode === 'FLAG').map(([g]) => g);
    const notSettled = flagGroups.length > 0
      ? sql` AND NOT (co.is_duplicate = 'CART_EDGE_FORM_DUPE' AND EXISTS (SELECT 1 FROM branches fb WHERE fb.id = co.branch_id AND fb.group_id IN (${sql.join(flagGroups.map((g) => sql`${g}::uuid`), sql`, `)})))`
      : sql``;
    const early = (await this.db.execute(sql`
      ${cartRealOrderMatchesQuery(sql`co.status IN ('UNPROCESSED','CS_ASSIGNED','CS_ENGAGED')${notSettled}${notOff}`)}
      LIMIT 500
    `)) as unknown as CartRealOrderMatch[];
    const progressed = (await this.db.execute(sql`
      SELECT * FROM (
        ${cartRealOrderMatchesQuery(sql`co.status NOT IN ('UNPROCESSED','CS_ASSIGNED','CS_ENGAGED') AND co.is_duplicate IS NULL${notOff}`)}
      ) m
      WHERE m.match_type <> 'SAME_PRODUCT' OR m.hours_from_cart_order <= 14 * 24
      LIMIT 500
    `)) as unknown as CartRealOrderMatch[];
    if (early.length === 0 && progressed.length === 0) return 0;

    const cartRows = await this.db
      .select({ id: schema.cartOrders.id, branchId: schema.cartOrders.branchId })
      .from(schema.cartOrders)
      .where(inArray(schema.cartOrders.id, [...early, ...progressed].map((m) => m.cart_order_id)));
    const branchByCartOrder = new Map(cartRows.map((r) => [r.id, r.branchId ?? null]));
    const rulesFor = await this.duplicateRules.forBranches(cartRows.map((r) => r.branchId));
    const modeOf = (m: CartRealOrderMatch) => rulesFor(branchByCartOrder.get(m.cart_order_id)).cartReconcile.mode;
    const toDelete = early.filter((m) => modeOf(m) === 'DELETE');
    const toFlag = [
      ...early.filter((m) => modeOf(m) === 'FLAG'),
      ...progressed.filter((m) => modeOf(m) !== 'OFF'),
    ];
    if (toDelete.length === 0 && toFlag.length === 0) return 0;

    const all = [...toDelete, ...toFlag];
    // Real-order labels carry the real order's own company prefix.
    const prefixOf = this.memoizedOrderPrefix();
    const labelByOrder = new Map<string, string>();
    for (const m of all) {
      labelByOrder.set(m.order_id, formatOrderNumber(Number(m.order_number), await prefixOf(m.order_branch_id)));
    }
    const reasonText = (m: CartRealOrderMatch) => cartRealOrderReasonText(m, labelByOrder.get(m.order_id) ?? '');

    await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
      const now = new Date();
      for (const m of toDelete) {
        await tx
          .update(schema.cartOrders)
          .set({ status: 'DELETED', deletedAt: now, updatedAt: now, isDuplicate: 'CART_EDGE_FORM_DUPE', duplicateOfId: m.order_id })
          .where(and(eq(schema.cartOrders.id, m.cart_order_id), isNull(schema.cartOrders.deletedAt)));
      }
      for (const m of toFlag) {
        await tx
          .update(schema.cartOrders)
          .set({ isDuplicate: 'CART_EDGE_FORM_DUPE', duplicateOfId: m.order_id, updatedAt: now })
          .where(and(eq(schema.cartOrders.id, m.cart_order_id), isNull(schema.cartOrders.isDuplicate)));
      }
      await tx.insert(schema.cartOrderTimelineEvents).values([
        ...toDelete.map((m) => ({
          cartOrderId: m.cart_order_id,
          eventType: 'ORDER_DELETED',
          actorId: null,
          actorName: 'System',
          description: `Cart order deleted: ${reasonText(m)}. Reconciled duplicate.`,
          metadata: { reason: 'RECONCILED_DUPLICATE_OF_ORDER', matchType: m.match_type, orderId: m.order_id },
          branchId: branchByCartOrder.get(m.cart_order_id) ?? null,
        })),
        ...toFlag.map((m) => ({
          cartOrderId: m.cart_order_id,
          eventType: 'CS_COMMENT',
          actorId: null,
          actorName: 'System',
          description: early.includes(m)
            ? `Possible duplicate: ${reasonText(m)}. Flagged for review, not deleted (duplicate rules are set to flag only).`
            : `Possible duplicate: ${reasonText(m)}. Flagged for review, not deleted because this cart order has already progressed.`,
          metadata: { reason: 'FLAGGED_POSSIBLE_DUPLICATE_OF_ORDER', matchType: m.match_type, orderId: m.order_id },
          branchId: branchByCartOrder.get(m.cart_order_id) ?? null,
        })),
      ]);
    });
    this.logger.log(
      `Reconciled cart orders against live orders: ${toDelete.length} deleted, ${toFlag.length} flagged as possible duplicates`,
    );
    return toDelete.length + toFlag.length;
  }

  /** DUPLICATE_RULES.cartPullGuard for each cart, by its campaign's company. */
  private async pullGuardForCarts(cartIds: string[]): Promise<Map<string, DuplicateRules['cartPullGuard']>> {
    const rows = await this.db
      .select({ id: schema.cartAbandonments.id, branchId: schema.campaigns.branchId })
      .from(schema.cartAbandonments)
      .leftJoin(schema.campaigns, eq(schema.campaigns.id, schema.cartAbandonments.campaignId))
      .where(inArray(schema.cartAbandonments.id, cartIds));
    const branchByCart = new Map(rows.map((r) => [r.id, r.branchId ?? null]));
    const rulesFor = await this.duplicateRules.forBranches(rows.map((r) => r.branchId));
    return new Map(cartIds.map((id) => [id, rulesFor(branchByCart.get(id)).cartPullGuard]));
  }

  /** Source cart status (PENDING / ABANDONED / CONVERTED) per cart order, for the export. */
  async getSourceCartStatuses(cartOrderIds: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (let i = 0; i < cartOrderIds.length; i += 1000) {
      const rows = await this.db
        .select({ id: schema.cartOrders.id, status: schema.cartAbandonments.status })
        .from(schema.cartOrders)
        .innerJoin(schema.cartAbandonments, eq(schema.cartAbandonments.id, schema.cartOrders.sourceCartId))
        .where(inArray(schema.cartOrders.id, cartOrderIds.slice(i, i + 1000)));
      for (const r of rows) out.set(r.id, String(r.status));
    }
    return out;
  }

  /** Per-call cache of branch → company order prefix (one lookup per branch, not per row). */
  private memoizedOrderPrefix(): (branchId: string | null) => Promise<string | null> {
    const cache = new Map<string, Promise<string | null>>();
    return (branchId) => {
      if (!branchId) return Promise.resolve(null);
      let p = cache.get(branchId);
      if (!p) {
        p = this.resolveOrderPrefix({ branchId });
        cache.set(branchId, p);
      }
      return p;
    };
  }

  /**
   * Real-order match per cart order, for the export's reconciliation columns.
   * Same definition as the reconcile cron. Keyed by cart order id.
   */
  async findRealOrderMatches(cartOrderIds: string[]): Promise<Map<string, CartRealOrderMatch & { orderLabel: string }>> {
    const out = new Map<string, CartRealOrderMatch & { orderLabel: string }>();
    const prefixOf = this.memoizedOrderPrefix();
    for (let i = 0; i < cartOrderIds.length; i += 1000) {
      const chunk = cartOrderIds.slice(i, i + 1000);
      const rows = (await this.db.execute(
        cartRealOrderMatchesQuery(sql`co.id IN (${sql.join(chunk.map((id) => sql`${id}::uuid`), sql`, `)})`),
      )) as unknown as CartRealOrderMatch[];
      for (const m of rows) {
        out.set(m.cart_order_id, { ...m, orderLabel: formatOrderNumber(Number(m.order_number), await prefixOf(m.order_branch_id)) });
      }
    }
    return out;
  }

  // ── List Cart Orders ─────────────────────────────────────────────────

  async list(
    input: ListCartOrdersInput,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    /** The logged-in closer's ID — enables (branch OR assigned=me) expansion
     *  ONLY when the closer is viewing their own queue. */
    viewerCloserId?: string | null,
    listOpts?: { searchIncludeCustomerPhone?: boolean },
    /** Multi-country data-scope (`ctx.effectiveCurrencyCodes`). Stacks on branch
     *  scope. `null`/undefined = no country filter. See `countryScopeCondition`. */
    effectiveCurrencyCodes?: string[] | null,
  ) {
    const conditions: Parameters<typeof and>[0][] = input.showDeleted
      ? [sql`${schema.cartOrders.deletedAt} IS NOT NULL`]
      : [isNull(schema.cartOrders.deletedAt)];

    if (input.status) conditions.push(eq(schema.cartOrders.status, input.status));
    if (input.statuses && input.statuses.length > 0) {
      conditions.push(inArray(schema.cartOrders.status, input.statuses));
    }
    if (input.mediaBuyerId) conditions.push(eq(schema.cartOrders.mediaBuyerId, input.mediaBuyerId));
    if (input.marketingBranchId) conditions.push(eq(schema.cartOrders.branchId, input.marketingBranchId));
    if (input.currencyCode) conditions.push(eq(schema.cartOrders.currencyCode, input.currencyCode));
    if (input.unassignedOnly) conditions.push(isNull(schema.cartOrders.assignedCsId));
    if (input.search) {
      const trimmed = input.search.trim();
      if (trimmed.length > 0) {
        // Phone-number matching is Pillar-2 gated — only enabled when the caller
        // has orders-view capability (mirrors OrdersService.list).
        const digitRun = trimmed.replace(/\D/g, '');
        const phoneOr =
          listOpts?.searchIncludeCustomerPhone === true && digitRun.length >= 7 && digitRun.length <= 24
            ? (() => {
                const parts = expandCustomerPhoneSearchDigitRuns(digitRun).map((r) =>
                  ilike(schema.cartOrders.customerPhone, `%${r}%`),
                );
                return parts.length > 1 ? or(...parts) : parts[0];
              })()
            : undefined;
        const parsedOrderNum = parseOrderNumberSearch(trimmed);
        if (!Number.isNaN(parsedOrderNum) && parsedOrderNum > 0) {
          // One orders table (0371): a cart order that had graduated is now its
          // copy's row and shows the copy's number. Its old cart number still
          // finds it. (Reads the kept 0371 tables: remove with them in phase 6.)
          const oldNumber = (await isCartMerged(this.db as never))
            ? [sql`${schema.cartOrders.id} IN (SELECT p.copy_id FROM cutover_0371_cart_pairs p JOIN cart_orders_legacy l ON l.id = p.cart_id WHERE l.order_number = ${parsedOrderNum})`]
            : [];
          const combined = or(
            eq(schema.cartOrders.orderNumber, parsedOrderNum),
            ...oldNumber,
            ilike(schema.cartOrders.customerName, `%${trimmed}%`),
            ...(phoneOr ? [phoneOr] : []),
          );
          if (combined) conditions.push(combined);
        } else {
          const nameMatch = ilike(schema.cartOrders.customerName, `%${trimmed}%`);
          const combined = phoneOr ? or(nameMatch, phoneOr) : nameMatch;
          if (combined) conditions.push(combined);
        }
      }
    }
    if (input.assignedCsId) conditions.push(eq(schema.cartOrders.assignedCsId, input.assignedCsId));
    if (input.productId || input.offerLabel) {
      // Product and offer must match on the SAME line item.
      conditions.push(
        exists(
          this.db
            .select({ one: sql`1` })
            .from(schema.cartOrderItems)
            .where(
              and(
                eq(schema.cartOrderItems.cartOrderId, schema.cartOrders.id),
                input.productId ? eq(schema.cartOrderItems.productId, input.productId) : undefined,
                input.offerLabel ? offerLabelMatches(schema.cartOrderItems.offerLabel, input.offerLabel) : undefined,
              ),
            ),
        ),
      );
    }
    {
      const bCond = branchScopeCondition(schema.cartOrders.servicingBranchId, branchId ?? input.branchId, effectiveBranchIds);
      // CS closer self-query: show orders in their branch OR assigned to them
      // so orders serviced by a different branch are still visible to the closer.
      // Only applies when the closer is viewing their own queue (viewerCloserId matches).
      const isSelfQuery = viewerCloserId && input.assignedCsId === viewerCloserId;
      if (isSelfQuery && bCond) {
        conditions.push(closerBranchOrAssignedCondition(bCond, schema.cartOrders.servicingBranchId, schema.cartOrders.assignedCsId, viewerCloserId, effectiveBranchIds));
      } else if (bCond) {
        conditions.push(bCond);
      }
      const cCond = countryScopeCondition(schema.cartOrders.currencyCode, effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }
    // Status-aware date column: when filtering by a terminal status, use the
    // milestone timestamp so "delivered this month" shows orders delivered in
    // the period, not just created in it.
    const dateCol =
      input.showDeleted
        ? schema.cartOrders.deletedAt
        : input.status === 'DELIVERED' || input.status === 'REMITTED'
          ? schema.cartOrders.deliveredAt
          : input.status === 'CONFIRMED' || input.status === 'AGENT_ASSIGNED' || input.status === 'DISPATCHED' || input.status === 'IN_TRANSIT'
            ? schema.cartOrders.confirmedAt
            : schema.cartOrders.createdAt;
    if (input.startDate) conditions.push(gte(dateCol, nigeriaDayStart(input.startDate)));
    if (input.endDate) conditions.push(lte(dateCol, nigeriaDayEnd(input.endDate)));

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = ((input.page ?? 1) - 1) * (input.limit ?? 50);

    const orderDir = input.sortOrder === 'asc' ? asc : desc;
    const sortCol =
      input.sortBy === 'orderNumber'
        ? schema.cartOrders.orderNumber
        : input.sortBy === 'status'
          ? schema.cartOrders.status
          : schema.cartOrders.createdAt;

    const [orders, totalRows] = await Promise.all([
      this.db
        .select()
        .from(schema.cartOrders)
        .where(whereClause)
        .orderBy(orderDir(sortCol))
        .limit(input.limit ?? 50)
        .offset(offset),
      this.db.select({ count: count() }).from(schema.cartOrders).where(whereClause),
    ]);

    // Enrich with user names, campaign names, and order items
    const orderIds = orders.map((o) => o.id);
    const userIds = [...new Set(
      orders.flatMap((o) => [o.assignedCsId, o.mediaBuyerId].filter(Boolean)),
    )] as string[];
    const campaignIds = [...new Set(orders.map((o) => o.campaignId).filter(Boolean))] as string[];

    const [userRows, campaignRows, itemRows] = await Promise.all([
      userIds.length > 0
        ? this.db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, userIds))
        : Promise.resolve([]),
      campaignIds.length > 0
        ? this.db.select({ id: schema.campaigns.id, name: schema.campaigns.name }).from(schema.campaigns).where(inArray(schema.campaigns.id, campaignIds as string[]))
        : Promise.resolve([]),
      orderIds.length > 0
        ? this.db
            .select({
              cartOrderId: schema.cartOrderItems.cartOrderId,
              productId: schema.cartOrderItems.productId,
              quantity: schema.cartOrderItems.quantity,
              unitPrice: schema.cartOrderItems.unitPrice,
              offerLabel: schema.cartOrderItems.offerLabel,
              productName: schema.products.name,
            })
            .from(schema.cartOrderItems)
            .leftJoin(schema.products, eq(schema.products.id, schema.cartOrderItems.productId))
            .where(inArray(schema.cartOrderItems.cartOrderId, orderIds))
        : Promise.resolve([]),
    ]);

    const userMap = new Map(userRows.map((u) => [u.id, u.name]));
    const campaignMap = new Map(campaignRows.map((c) => [c.id, c.name]));
    const itemsMap = new Map<string, typeof itemRows>();
    for (const item of itemRows) {
      const list = itemsMap.get(item.cartOrderId) ?? [];
      list.push(item);
      itemsMap.set(item.cartOrderId, list);
    }

    const total = totalRows[0]?.count ?? 0;
    const enrichedOrders = orders.map((o) => {
      const { customerPhone, customerPhoneHash, ...rest } = o;
      return {
        ...rest,
        customerPhoneDisplay: formatOrderCustomerPhoneDisplay(customerPhone, customerPhoneHash, o.currencyCode),
        assignedCsName: o.assignedCsId ? userMap.get(o.assignedCsId) ?? null : null,
        mediaBuyerName: o.mediaBuyerId ? userMap.get(o.mediaBuyerId) ?? null : null,
        campaignName: o.campaignId ? campaignMap.get(o.campaignId) ?? null : null,
        orderItems: itemsMap.get(o.id) ?? [],
      };
    });

    return {
      orders: enrichedOrders,
      total,
      totalPages: Math.ceil(total / (input.limit ?? 50)),
    };
  }

  /**
   * Offices (`branch_id`, the media buyer's branch) that have cart orders worked
   * by the CS branches in scope. CS lists scope by `servicing_branch_id`, so a
   * marketing-only office such as Remote or Ibadan has no rows of its own there
   * (CEO 2026-12-21): this is what the "Media buyer office" filter offers.
   */
  async listMarketingOffices(
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
  ): Promise<Array<{ id: string; name: string }>> {
    const scope = branchScopeCondition(schema.cartOrders.servicingBranchId, branchId, effectiveBranchIds);
    return this.db
      .select({ id: schema.branches.id, name: schema.branches.name })
      .from(schema.branches)
      .where(
        exists(
          this.db
            .select({ one: sql`1` })
            .from(schema.cartOrders)
            .where(and(eq(schema.cartOrders.branchId, schema.branches.id), scope ?? undefined)),
        ),
      )
      .orderBy(asc(schema.branches.name));
  }

  // ── Status Counts ────────────────────────────────────────────────────

  /**
   * Marketing Orders filters applied to cart orders. Form = the cart order's
   * campaign; product = any line with that product. Form type: cart orders from
   * an external form carry no marker (no campaign, no capture_source on the
   * cart_orders view), so "External form" counts no cart orders and "CRM form"
   * keeps them all.
   */
  private cartOrderFormFilterConditions(f?: CartOrderFormFilters): SQL[] {
    if (!f) return [];
    const conditions: SQL[] = [];
    if (f.formType === 'external') conditions.push(sql`false`);
    if (f.campaignId) conditions.push(eq(schema.cartOrders.campaignId, f.campaignId));
    if (f.productId) {
      conditions.push(
        exists(
          this.db
            .select({ one: sql`1` })
            .from(schema.cartOrderItems)
            .where(
              and(
                eq(schema.cartOrderItems.cartOrderId, schema.cartOrders.id),
                eq(schema.cartOrderItems.productId, f.productId),
              ),
            ),
        ),
      );
    }
    return conditions;
  }

  async getStatusCounts(
    branchId?: string | null,
    assignedCsId?: string | null,
    startDate?: string,
    endDate?: string,
    effectiveBranchIds?: string[] | null,
    mediaBuyerId?: string | null,
    viewerCloserId?: string | null,
    branchScope: 'servicing' | 'marketing' = 'servicing',
    /** Filter by multiple media buyer IDs (supervisor team scoping). */
    mediaBuyerIds?: string[] | null,
    /** Multi-currency filter — restrict to one currency. Undefined = all. */
    currencyCode?: string,
    /** Multi-country data-scope (`ctx.effectiveCurrencyCodes`). Stacks on branch
     *  scope. `null`/undefined = no country filter. See `countryScopeCondition`. */
    effectiveCurrencyCodes?: string[] | null,
    /** Marketing Orders table filters (form, form type, product), so the strip follows the table. */
    formFilters?: CartOrderFormFilters,
    /** Media buyer's office (`branch_id`). Applied on top of the branch scope. */
    marketingBranchId?: string | null,
  ) {
    const formConds = this.cartOrderFormFilterConditions(formFilters);
    const conditions: Parameters<typeof and>[0][] = [isNull(schema.cartOrders.deletedAt), ...formConds];
    if (currencyCode) conditions.push(eq(schema.cartOrders.currencyCode, currencyCode));
    const cCond = countryScopeCondition(schema.cartOrders.currencyCode, effectiveCurrencyCodes);
    if (cCond) conditions.push(cCond);
    if (marketingBranchId) conditions.push(eq(schema.cartOrders.branchId, marketingBranchId));
    if (assignedCsId) conditions.push(eq(schema.cartOrders.assignedCsId, assignedCsId));
    if (mediaBuyerIds && mediaBuyerIds.length > 0) {
      conditions.push(inArray(schema.cartOrders.mediaBuyerId, mediaBuyerIds));
    } else if (mediaBuyerId) {
      conditions.push(eq(schema.cartOrders.mediaBuyerId, mediaBuyerId));
    }
    {
      const branchCol = branchScope === 'marketing' ? schema.cartOrders.branchId : schema.cartOrders.servicingBranchId;
      const bCond = branchScopeCondition(branchCol, branchId, effectiveBranchIds);
      const isSelfQuery = viewerCloserId && assignedCsId === viewerCloserId;
      if (isSelfQuery && bCond) {
        conditions.push(closerBranchOrAssignedCondition(bCond, schema.cartOrders.servicingBranchId, schema.cartOrders.assignedCsId, viewerCloserId, effectiveBranchIds));
      } else if (bCond) {
        conditions.push(bCond);
      }
    }
    // Date filter — counts must match the list so the pills agree with the rows.
    if (startDate) conditions.push(gte(schema.cartOrders.createdAt, nigeriaDayStart(startDate)));
    if (endDate) conditions.push(lte(schema.cartOrders.createdAt, nigeriaDayEnd(endDate)));

    const rows = await this.db
      .select({
        status: schema.cartOrders.status,
        count: sql<number>`COUNT(*)::int`,
      })
      .from(schema.cartOrders)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .groupBy(schema.cartOrders.status);

    const counts: Record<string, number> = {};
    for (const row of rows) counts[row.status] = row.count;

    // Deleted count (separate query, soft-deleted orders excluded from main)
    const deletedConditions: Parameters<typeof and>[0][] = [sql`${schema.cartOrders.deletedAt} IS NOT NULL`, ...formConds];
    if (currencyCode) deletedConditions.push(eq(schema.cartOrders.currencyCode, currencyCode));
    if (cCond) deletedConditions.push(cCond);
    {
      const bCond = branchScopeCondition(schema.cartOrders.servicingBranchId, branchId, effectiveBranchIds);
      if (bCond) deletedConditions.push(bCond);
    }
    if (marketingBranchId) deletedConditions.push(eq(schema.cartOrders.branchId, marketingBranchId));
    if (assignedCsId) deletedConditions.push(eq(schema.cartOrders.assignedCsId, assignedCsId));
    if (mediaBuyerId) deletedConditions.push(eq(schema.cartOrders.mediaBuyerId, mediaBuyerId));
    // Date-scope deleted count by deletedAt so the pill matches the list rows.
    if (startDate) deletedConditions.push(gte(schema.cartOrders.deletedAt, nigeriaDayStart(startDate)));
    if (endDate) deletedConditions.push(lte(schema.cartOrders.deletedAt, nigeriaDayEnd(endDate)));

    const [deletedRow] = await this.db
      .select({ count: sql<number>`COUNT(*)::int` })
      .from(schema.cartOrders)
      .where(and(...deletedConditions));
    if (deletedRow && deletedRow.count > 0) counts.DELETED = deletedRow.count;

    return counts;
  }

  /**
   * "Total Delivered This Month" contribution from the cart pipeline — cart
   * orders DELIVERED within the window by `delivered_at`, regardless of when
   * created. Used alongside the orders-table count so the Total Delivered tile
   * includes cart-graduated deliveries. Display-only; never feeds a rate.
   * Mirrors getStatusCounts scope conditions but filters DELIVERED/REMITTED by
   * deliveredAt instead of createdAt.
   */
  /**
   * Carry-over delivered count for cart orders: DELIVERED/REMITTED within the
   * period by delivery date, but generated before the period started. Mirrors
   * OrdersService.getDeliveredCarryOverCount. Display-only; never feeds a rate.
   */
  async getDeliveredCarryOverCount(
    branchId?: string | null,
    assignedCsId?: string | null,
    // Carry-over is anchored to the range's LAST month (derived from endDate),
    // so the range start is unused here; kept for positional-arg compatibility.
    _startDate?: string,
    endDate?: string,
    effectiveBranchIds?: string[] | null,
    mediaBuyerId?: string | null,
    viewerCloserId?: string | null,
    branchScope: 'servicing' | 'marketing' = 'servicing',
    mediaBuyerIds?: string[] | null,
    /** Multi-currency filter — restrict to one currency. Undefined = all. */
    currencyCode?: string,
    /** Multi-country data-scope (`ctx.effectiveCurrencyCodes`). Stacks on branch
     *  scope. `null`/undefined = no country filter. See `countryScopeCondition`. */
    effectiveCurrencyCodes?: string[] | null,
    /** Marketing Orders table filters (form, form type, product). */
    formFilters?: CartOrderFormFilters,
  ): Promise<number> {
    const conditions: Parameters<typeof and>[0][] = [
      isNull(schema.cartOrders.deletedAt),
      inArray(schema.cartOrders.status, ['DELIVERED', 'REMITTED']),
      ...this.cartOrderFormFilterConditions(formFilters),
    ];
    if (currencyCode) conditions.push(eq(schema.cartOrders.currencyCode, currencyCode));
    {
      const cCond = countryScopeCondition(schema.cartOrders.currencyCode, effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }
    if (assignedCsId) conditions.push(eq(schema.cartOrders.assignedCsId, assignedCsId));
    if (mediaBuyerIds && mediaBuyerIds.length > 0) {
      conditions.push(inArray(schema.cartOrders.mediaBuyerId, mediaBuyerIds));
    } else if (mediaBuyerId) {
      conditions.push(eq(schema.cartOrders.mediaBuyerId, mediaBuyerId));
    }
    {
      const branchCol = branchScope === 'marketing' ? schema.cartOrders.branchId : schema.cartOrders.servicingBranchId;
      const bCond = branchScopeCondition(branchCol, branchId, effectiveBranchIds);
      const isSelfQuery = viewerCloserId && assignedCsId === viewerCloserId;
      if (isSelfQuery && bCond) {
        conditions.push(closerBranchOrAssignedCondition(bCond, schema.cartOrders.servicingBranchId, schema.cartOrders.assignedCsId, viewerCloserId, effectiveBranchIds));
      } else if (bCond) {
        conditions.push(bCond);
      }
    }
    // Carry-over is anchored to the LAST month of the filter range: delivered
    // within that final month (by delivered_at) AND generated before that month
    // began (created_at < carryOverStart), which excludes the final month's own
    // cohort and leaves only cart orders carried over into it. For a single
    // whole-month filter, carryOverStart === the range start (unchanged).
    if (endDate) {
      const carryOverStart = nigeriaCarryOverMonthStart(nigeriaDayEnd(endDate));
      conditions.push(gte(schema.cartOrders.deliveredAt, carryOverStart));
      conditions.push(lt(schema.cartOrders.createdAt, carryOverStart));
      conditions.push(lte(schema.cartOrders.deliveredAt, nigeriaDayEnd(endDate)));
    }

    const [row] = await this.db
      .select({ count: sql<number>`COUNT(*)::int` })
      .from(schema.cartOrders)
      .where(and(...conditions));
    return row?.count ?? 0;
  }

  // ── Assign to CS ─────────────────────────────────────────────────────

  async assignToCS(orderId: string, closerId: string, actor: SessionUser, effectiveBranchIds?: string[] | null) {
    await this.assertCartOrderInScope(orderId, effectiveBranchIds);
    const [order] = await this.db
      .select({
        id: schema.cartOrders.id,
        branchId: schema.cartOrders.branchId,
        servicingBranchId: schema.cartOrders.servicingBranchId,
      })
      .from(schema.cartOrders)
      .where(eq(schema.cartOrders.id, orderId))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Cart order not found' });

    // The order moves to the closer's branch, but never out of its own company.
    const resolveBranch = await loadCloserServicingBranchResolver(this.db, [closerId], [order]);
    const closerBranchId = resolveBranch(order, closerId);

    return withActor(this.db, actor, async (tx) => {
      const [updated] = await tx
        .update(schema.cartOrders)
        .set({
          assignedCsId: closerId,
          status: 'CS_ASSIGNED',
          ...(closerBranchId ? { servicingBranchId: closerBranchId } : {}),
          updatedAt: new Date(),
        })
        .where(eq(schema.cartOrders.id, orderId))
        .returning();
      if (!updated) throw new TRPCError({ code: 'NOT_FOUND', message: 'Cart order not found' });

      const closerName = (await tx.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, closerId)).limit(1))[0]?.name ?? 'Unknown';
      await tx.insert(schema.cartOrderTimelineEvents).values({
        cartOrderId: orderId,
        eventType: 'ORDER_MANUALLY_ASSIGNED',
        actorId: actor.id,
        actorName: actor.name,
        description: `Assigned to ${closerName}.`,
        metadata: { closerId, closerName },
        branchId: updated.servicingBranchId,
      });

      return { success: true };
    });
  }

  // ── Bulk Assign ──────────────────────────────────────────────────────

  async bulkAssign(orderIds: string[], closerIds: string[], actor: SessionUser, effectiveBranchIds?: string[] | null) {
    const cartOrdersRaw = await this.db
      .select({
        id: schema.cartOrders.id,
        branchId: schema.cartOrders.branchId,
        servicingBranchId: schema.cartOrders.servicingBranchId,
      })
      .from(schema.cartOrders)
      .where(inArray(schema.cartOrders.id, orderIds));

    // Company isolation: drop any cart order outside the caller's active
    // company rather than failing the whole batch. Org-wide callers keep all.
    const cartOrders =
      effectiveBranchIds == null
        ? cartOrdersRaw
        : cartOrdersRaw.filter(
            (o) =>
              (o.servicingBranchId != null && effectiveBranchIds.includes(o.servicingBranchId)) ||
              (o.branchId != null && effectiveBranchIds.includes(o.branchId)),
          );

    // Resolve closer names + branches in parallel. An order moves to its
    // closer's branch, but never out of its own company.
    const uniqueCloserIds = [...new Set(closerIds)];
    const [closerRows, resolveBranch] = await Promise.all([
      this.db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, uniqueCloserIds)),
      loadCloserServicingBranchResolver(this.db, uniqueCloserIds, cartOrders),
    ]);
    const closerNameMap = new Map(closerRows.map((u) => [u.id, u.name]));

    // Build assignment plan (round-robin)
    const assignments: Array<{ orderId: string; closerId: string; closerName: string; branchId: string | null }> = [];
    for (let i = 0; i < orderIds.length; i++) {
      const orderId = orderIds[i]!;
      const closerId = closerIds[i % closerIds.length]!;
      const co = cartOrders.find((o) => o.id === orderId);
      if (!co) continue;

      assignments.push({
        orderId,
        closerId,
        closerName: closerNameMap.get(closerId) ?? 'Unknown',
        branchId: resolveBranch(co, closerId) ?? co.servicingBranchId,
      });
    }

    if (assignments.length > 0) {
      await withActor(this.db, actor, async (tx) => {
        // Group by (closer, target branch): orders from different companies
        // given to the same closer land in different branches.
        const byTarget = new Map<string, { closerId: string; branchId: string | null; ids: string[] }>();
        for (const a of assignments) {
          const key = `${a.closerId}|${a.branchId ?? ''}`;
          const entry = byTarget.get(key) ?? { closerId: a.closerId, branchId: a.branchId, ids: [] };
          entry.ids.push(a.orderId);
          byTarget.set(key, entry);
        }

        for (const { closerId, branchId: branch, ids } of byTarget.values()) {
          await tx
            .update(schema.cartOrders)
            .set({
              assignedCsId: closerId,
              status: 'CS_ASSIGNED',
              ...(branch ? { servicingBranchId: branch } : {}),
              updatedAt: new Date(),
            })
            .where(inArray(schema.cartOrders.id, ids));
        }

        // Insert timeline events for all assignments
        await tx.insert(schema.cartOrderTimelineEvents).values(
          assignments.map((a) => ({
            cartOrderId: a.orderId,
            eventType: 'ORDER_MANUALLY_ASSIGNED',
            actorId: actor.id,
            actorName: actor.name,
            description: `Assigned to ${a.closerName}.`,
            metadata: { closerId: a.closerId, closerName: a.closerName },
            branchId: a.branchId,
          })),
        );
      });
    }

    return { success: true, assigned: assignments.length };
  }

  // ── Transition Status ────────────────────────────────────────────────

  async transitionStatus(
    orderId: string,
    newStatus: string,
    actor: SessionUser,
    note?: string,
    metadata?: Record<string, unknown>,
    effectiveBranchIds?: string[] | null,
  ) {
    await this.assertCartOrderInScope(orderId, effectiveBranchIds);
    const [order] = await this.db
      .select()
      .from(schema.cartOrders)
      .where(eq(schema.cartOrders.id, orderId))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Cart order not found' });

    // Minimal lifecycle guards (cart orders have no full state machine):
    //  - only known statuses are writable;
    //  - DELIVERED is sticky: graduation already copied the order into the
    //    orders table and deducted stock, so retracking the cart side alone
    //    would leave the two tables diverging with stock gone. Delete instead.
    const CART_STATUSES = [
      'UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED', 'CONFIRMED', 'AGENT_ASSIGNED',
      'DISPATCHED', 'IN_TRANSIT', 'DELIVERED', 'REMITTED', 'DELETED',
    ];
    if (!CART_STATUSES.includes(newStatus)) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: `Unknown cart order status: ${newStatus}` });
    }
    if (order.status === 'DELIVERED' && !['DELIVERED', 'REMITTED', 'DELETED'].includes(newStatus)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Delivered cart orders cannot be retracked: the order already graduated and stock was deducted. Delete it instead.',
      });
    }
    if (order.status === 'REMITTED' && newStatus !== 'DELETED') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Remitted cart orders are settled. Only deletion is allowed.',
      });
    }
    if (newStatus !== order.status) {
      const skipMachineCheck = newStatus === 'DELETED' && order.status === 'DELIVERED';
      if (!skipMachineCheck && !isTransitionAllowed(order.status as OrderStatus, newStatus as OrderStatus)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Invalid cart order status transition from ${order.status} to ${newStatus}`,
        });
      }
    }

    // Pre-delivery duplicate guard: check BEFORE committing DELIVERED so we
    // never have a delivered cart order that can't graduate. The same check runs
    // in graduateToOrders() as a safety net, but this blocks the transition
    // entirely rather than silently converting to CONVERTED after delivery.
    // Per-company switch: DUPLICATE_RULES.preDeliveryCheck (BLOCK / OFF + window).
    const preDelivery = newStatus === 'DELIVERED' && order.customerPhoneHash
      ? (await this.duplicateRules.forBranch(order.branchId)).preDeliveryCheck
      : null;
    if (newStatus === 'DELIVERED' && order.customerPhoneHash && preDelivery?.mode === 'BLOCK') {
      const coItems = await this.db
        .select()
        .from(schema.cartOrderItems)
        .where(eq(schema.cartOrderItems.cartOrderId, orderId));
      const productIds = coItems.map((i) => i.productId).filter(Boolean) as string[];
      const itemPrices = coItems.map((i) => String(i.unitPrice)).filter(Boolean);
      if (productIds.length > 0) {
        const fourteenDaysAgo = new Date(Date.now() - preDelivery.windowDays * 24 * 60 * 60 * 1000);
        const existing = await this.db
          .select({ id: schema.orders.id })
          .from(schema.orders)
          .innerJoin(schema.orderItems, eq(schema.orderItems.orderId, schema.orders.id))
          .where(
            and(
              eq(schema.orders.customerPhoneHash, order.customerPhoneHash),
              inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
              isNull(schema.orders.deletedAt),
              // After 0371 a graduated cart order is itself an orders row.
              ne(schema.orders.id, orderId),
              gte(schema.orders.deliveredAt, fourteenDaysAgo),
              inArray(schema.orderItems.productId, productIds),
              ...(itemPrices.length > 0
                ? [sql`${schema.orderItems.unitPrice}::text IN (${sql.join(itemPrices.map(p => sql`${p}`), sql`, `)})`]
                : []),
            ),
          )
          .limit(1);
        if (existing[0]) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `Cannot mark as delivered: a matching order (${existing[0].id}) already exists with the same customer, product, and amount. This appears to be a duplicate.`,
          });
        }
      }
    }

    const timestampUpdates: Record<string, unknown> = { updatedAt: new Date() };
    if (newStatus === 'CONFIRMED') timestampUpdates.confirmedAt = new Date();
    if (newStatus === 'AGENT_ASSIGNED') timestampUpdates.allocatedAt = new Date();
    if (newStatus === 'DISPATCHED') timestampUpdates.dispatchedAt = new Date();
    if (newStatus === 'DELIVERED') timestampUpdates.deliveredAt = new Date();
    if (newStatus === 'DELETED') timestampUpdates.deletedAt = new Date();

    // Persist logistics fields from metadata. Only update location/provider/rider
    // on AGENT_ASSIGNED — later transitions (DISPATCHED, DELIVERED) must not
    // overwrite the assigned location with stale form values.
    const logisticsUpdates: Record<string, unknown> = {};
    if (newStatus === 'AGENT_ASSIGNED') {
      if (metadata?.logisticsLocationId) logisticsUpdates.logisticsLocationId = metadata.logisticsLocationId;
      if (metadata?.logisticsProviderId) logisticsUpdates.logisticsProviderId = metadata.logisticsProviderId;
      if (metadata?.riderId) logisticsUpdates.riderId = metadata.riderId;
    }
    if (metadata?.preferredDeliveryDate) logisticsUpdates.preferredDeliveryDate = metadata.preferredDeliveryDate;
    if (metadata?.deliveryNote) logisticsUpdates.deliveryNotes = metadata.deliveryNote;
    if (metadata?.deliveryProofUrl) logisticsUpdates.deliveryProofUrl = metadata.deliveryProofUrl;

    let cascadedGraduated: Array<{ id: string; branchId: string | null }> = [];

    await withActor(this.db, actor, async (tx) => {
      await tx
        .update(schema.cartOrders)
        .set({ status: newStatus, ...timestampUpdates, ...logisticsUpdates })
        .where(eq(schema.cartOrders.id, orderId));

      const eventTypeMap: Record<string, string> = {
        CS_ASSIGNED: 'ORDER_MANUALLY_ASSIGNED',
        CS_ENGAGED: 'ORDER_VIEWED',
        CONFIRMED: 'ORDER_CONFIRMED',
        AGENT_ASSIGNED: 'ORDER_ALLOCATED',
        DISPATCHED: 'ORDER_DISPATCHED',
        IN_TRANSIT: 'ORDER_IN_TRANSIT',
        DELIVERED: 'ORDER_DELIVERED',
        REMITTED: 'ORDER_ARCHIVED',
        DELETED: 'ORDER_DELETED',
      };
      const eventType = eventTypeMap[newStatus] ?? 'ORDER_VIEWED';

      // Detect retrack (rolling back to an earlier status).
      const STATUS_ORDER = ['UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED', 'CONFIRMED', 'AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT', 'DELIVERED', 'REMITTED'];
      const prevIdx = STATUS_ORDER.indexOf(order.status);
      const newIdx = STATUS_ORDER.indexOf(newStatus);
      const isRetrack = prevIdx > 0 && newIdx >= 0 && newIdx < prevIdx && newStatus !== 'DELETED';

      const statusLabel = (s: string) => {
        const labels: Record<string, string> = {
          UNPROCESSED: 'Unassigned', CS_ASSIGNED: 'Assigned', CS_ENGAGED: 'Unconfirmed',
          CONFIRMED: 'Confirmed', AGENT_ASSIGNED: 'Agent Assigned', DISPATCHED: 'Dispatched',
          IN_TRANSIT: 'In Transit', DELIVERED: 'Delivered', REMITTED: 'Remitted', DELETED: 'Deleted',
        };
        return labels[s] ?? s.replace(/_/g, ' ').toLowerCase();
      };

      // Build a descriptive timeline message instead of the generic "Status changed to X."
      let description: string | undefined;
      if (newStatus === 'DELETED') {
        // Always make deletions self-explanatory in the activity log (who + why).
        description = `Order manually deleted by ${actor.name ?? 'a user'}.${note ? ` ${note}` : ''}`;
      } else if (isRetrack) {
        description = `Order retracked from ${statusLabel(order.status)} to ${statusLabel(newStatus)}${note ? `. ${note}` : ''}`;
      } else if (note) {
        description = note;
      }
      if (!description) {
        const logisticsLocationId = metadata?.logisticsLocationId as string | undefined;
        let locationLabel: string | undefined;
        if (logisticsLocationId) {
          const [locRow] = await tx
            .select({ name: schema.logisticsLocations.name, providerName: schema.logisticsProviders.name })
            .from(schema.logisticsLocations)
            .innerJoin(schema.logisticsProviders, eq(schema.logisticsLocations.providerId, schema.logisticsProviders.id))
            .where(eq(schema.logisticsLocations.id, logisticsLocationId))
            .limit(1);
          locationLabel = locRow ? (locRow.providerName ? `${locRow.name} (${locRow.providerName})` : locRow.name) : undefined;
        }
        const isReassignment = order.status === 'AGENT_ASSIGNED' && newStatus === 'AGENT_ASSIGNED';
        switch (newStatus) {
          case 'CS_ASSIGNED': description = 'Order assigned to closer.'; break;
          case 'CS_ENGAGED': description = 'CS started customer engagement.'; break;
          case 'CONFIRMED': description = 'Order confirmed.'; break;
          case 'AGENT_ASSIGNED':
            description = isReassignment
              ? `Reassigned to logistics${locationLabel ? ` at ${locationLabel}` : ''}.`
              : `Order assigned to logistics${locationLabel ? ` at ${locationLabel}` : ''}.`;
            break;
          case 'DISPATCHED': description = 'Order dispatched.'; break;
          case 'IN_TRANSIT': description = 'Order in transit.'; break;
          case 'DELIVERED': description = 'Order marked delivered.'; break;
          case 'DELETED': description = 'Order deleted.'; break; // handled earlier; kept for exhaustiveness
          default: description = `Status changed to ${newStatus.replace(/_/g, ' ').toLowerCase()}.`;
        }
      }

      await tx.insert(schema.cartOrderTimelineEvents).values({
        cartOrderId: orderId,
        eventType,
        actorId: actor.id,
        actorName: actor.name,
        description,
        metadata: metadata ?? { previousStatus: order.status, newStatus },
        branchId: order.servicingBranchId,
      });

      // After graduation, cart status changes must mirror onto the parent order
      // in the same tx. graduateToOrders() no-ops when graduatedOrderId is set,
      // which previously left cart=DELIVERED and parent=CONFIRMED (dashboard drift).
      // After 0371 the parent is this same row (graduatedOrderId === orderId):
      // the update above already changed it, nothing to mirror.
      if (order.graduatedOrderId && order.graduatedOrderId !== orderId && newStatus !== 'DELETED') {
        // Retrack hold: if Finance retracked the graduated parent (any category)
        // and it hasn't been resolved, DO NOT let the cart mirror push it forward —
        // that is exactly how a held order gets silently re-delivered at the stale
        // value. Skip the mirror entirely while held; it resumes once CS/HoCS
        // resolves the retrack. Reads the current parent state so we can distinguish
        // "on hold" (intentional skip) from "missing/deleted" (existing warning) below.
        const [parentBefore] = await tx
          .select({ valueHoldPending: schema.orders.valueHoldPending })
          .from(schema.orders)
          .where(
            and(
              eq(schema.orders.id, order.graduatedOrderId),
              isNull(schema.orders.deletedAt),
            ),
          )
          .limit(1);

        if (parentBefore?.valueHoldPending) {
          // Skip ONLY the parent mirror-push; the cart order's own transition (and
          // the rest of this tx / method) proceeds normally. The graduated parent
          // stays put until CS/HoCS resolves the retrack, which clears the hold and
          // lets a later cart transition mirror through.
          this.logger.warn(
            `Cart order ${orderId} status → ${newStatus} NOT mirrored: graduated parent ${order.graduatedOrderId} is on a value hold (retracked for incorrect value, price not yet corrected).`,
          );
        } else {
          const parentPatch: Record<string, unknown> = {
            status: newStatus,
            updatedAt: new Date(),
          };
          if (newStatus === 'CONFIRMED') parentPatch.confirmedAt = new Date();
          if (newStatus === 'AGENT_ASSIGNED') parentPatch.allocatedAt = new Date();
          if (newStatus === 'DISPATCHED') parentPatch.dispatchedAt = new Date();
          if (newStatus === 'DELIVERED') parentPatch.deliveredAt = new Date();
          const mirrored = await tx
            .update(schema.orders)
            .set(parentPatch)
            .where(
              and(
                eq(schema.orders.id, order.graduatedOrderId),
                isNull(schema.orders.deletedAt),
              ),
            )
            .returning({ id: schema.orders.id, branchId: schema.orders.branchId });
          if (mirrored[0]) {
            await tx.insert(schema.orderTimelineEvents).values({
              orderId: mirrored[0].id,
              eventType: (eventTypeMap[newStatus] ?? 'ORDER_VIEWED') as (typeof schema.orderTimelineEvents.$inferInsert)['eventType'],
              actorId: actor.id,
              actorName: actor.name ?? null,
              description: description ?? `Status synced from graduated cart order (${newStatus}).`,
              metadata: { reason: 'CART_SOURCE_MIRROR', cartOrderId: orderId, previousStatus: order.status, newStatus },
              branchId: mirrored[0].branchId ?? null,
            });
          } else {
            this.logger.warn(
              `Cart order ${orderId} status → ${newStatus} but graduated parent ${order.graduatedOrderId} was not updated (missing or deleted)`,
            );
          }
        }
      }

      // Cascade delete to graduated order in the SAME transaction as the cart
      // DELETED flip. If stock reverse fails, the cart status rolls back too —
      // never leave cart DELETED with a live graduated parent (or the reverse).
      // Prefer sourceCartOrderId FK; fall back to cartId = sourceCartId for
      // pre-0263 graduates that lack the FK.
      if (newStatus === 'DELETED' && order.graduatedOrderId === orderId) {
        // One orders table (0371): the graduated "parent" is this same row, whose
        // deletion was just written above. Reverse its delivery stock here (the
        // update below would match nothing: deleted_at is already set). The
        // reversal nets out anything already reversed, so it is safe to repeat.
        await this.inventoryService.reverseDeliveryForOrderInTx(
          tx,
          orderId,
          actor,
          'graduated cart order deleted',
        );
        cascadedGraduated = [{ id: orderId, branchId: order.branchId ?? null }];
      } else if (newStatus === 'DELETED') {
        const link =
          order.graduatedOrderId != null
            ? eq(schema.orders.id, order.graduatedOrderId)
            : or(
                eq(schema.orders.sourceCartOrderId, orderId),
                order.sourceCartId
                  ? eq(schema.orders.cartId, order.sourceCartId)
                  : sql`false`,
              );
        const rows = await tx
          .update(schema.orders)
          .set({ status: 'DELETED', deletedAt: new Date(), updatedAt: new Date() })
          .where(and(link, isNull(schema.orders.deletedAt)))
          .returning({ id: schema.orders.id, branchId: schema.orders.branchId });
        for (const row of rows) {
          await this.inventoryService.reverseDeliveryForOrderInTx(
            tx,
            row.id,
            actor,
            'graduated cart order deleted',
          );
          await tx.insert(schema.orderTimelineEvents).values({
            orderId: row.id,
            eventType: 'ORDER_DELETED',
            actorId: actor.id,
            actorName: actor.name ?? null,
            description: `Order deleted because its originating cart order was deleted by ${actor.name ?? 'a user'}.`,
            metadata: { reason: 'GRADUATION_SUPERSEDED', cartOrderId: orderId },
            branchId: row.branchId ?? null,
          });
        }
        cascadedGraduated = rows;
      }
    });

    // Auto-generate a draft invoice when a cart order is CONFIRMED.
    // Mirrors the regular orders CONFIRMED trigger. Idempotent — the graduation
    // path also tries to create one, so whichever fires first wins.
    if (newStatus === 'CONFIRMED') {
      try {
        await this.autoCreateInvoiceForCartOrder(orderId, order);
      } catch (err) {
        this.logger.warn(`Auto-invoice for cart order ${orderId} on CONFIRMED failed: ${err instanceof Error ? err.message : err}`);
      }
    }

    // Graduate to orders on DELIVERED.
    // Must succeed — the pre-delivery dedup guard (above) catches duplicates
    // before status change, so graduation should never be blocked. If it fails
    // for an unexpected reason, let it throw so the user sees the error.
    if (newStatus === 'DELIVERED') {
      await this.graduateToOrders(orderId);
    }

    // GL reversal outside the stock tx — non-fatal by design (same shape as
    // softDeleteDeliveredOrder): a missing account must not block deletion.
    for (const row of cascadedGraduated) {
      try {
        await this.generalLedger.reverseVoucher(
          'SALES_INVOICE',
          row.id,
          actor,
          'graduated cart order deleted',
        );
      } catch (err) {
        this.logger.warn(`GL reversal for cascaded order ${row.id} failed: ${err instanceof Error ? err.message : err}`);
      }
    }

    return { success: true };
  }

  // ── Auto Invoice on CONFIRMED ────────────────────────────────────────

  private async autoCreateInvoiceForCartOrder(
    cartOrderId: string,
    order: typeof schema.cartOrders.$inferSelect,
  ): Promise<void> {
    // Idempotent — skip if an invoice already exists for this cart order
    const [existing] = await this.db
      .select({ id: schema.invoices.id })
      .from(schema.invoices)
      .where(eq(schema.invoices.orderId, cartOrderId))
      .limit(1);
    if (existing) return;

    const items = await this.db
      .select({
        quantity: schema.cartOrderItems.quantity,
        unitPrice: schema.cartOrderItems.unitPrice,
        offerLabel: schema.cartOrderItems.offerLabel,
        productName: schema.products.name,
      })
      .from(schema.cartOrderItems)
      .leftJoin(schema.products, eq(schema.cartOrderItems.productId, schema.products.id))
      .where(eq(schema.cartOrderItems.cartOrderId, cartOrderId));

    if (items.length === 0) {
      this.logger.warn(`autoCreateInvoiceForCartOrder: cart order ${cartOrderId} has no items, skipping`);
      return;
    }

    const lineItems = items.map((it) => ({
      description: `${it.productName ?? 'Product'}${it.offerLabel ? ` (${it.offerLabel})` : ''}`,
      quantity: it.quantity,
      unitPrice: String(it.unitPrice),
    }));
    const totalAmount = items.reduce((sum, it) => sum + Number(it.unitPrice), 0);

    await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
      await tx.insert(schema.invoices).values({
        orderId: cartOrderId,
        recipientInfo: {
          name: order.customerName,
          address: order.customerAddress ?? undefined,
        },
        lineItems,
        taxRate: null,
        totalAmount: totalAmount.toFixed(2),
        dueDate: null,
        status: 'DRAFT',
      });
    });
  }

  // ── Graduation Retry ─────────────────────────────────────────────────

  /**
   * Retry orphaned cart order graduations — DELIVERED in cart_orders but
   * no matching row in the orders table. Called on boot by the follow-up
   * service's sweep (which delegates here).
   */
  /**
   * Retry orphaned cart graduations. Returns a per-id report so ops can see
   * why a specific cart stayed at DELIVERED without a parent order.
   */
  async retryFailedGraduations(): Promise<{
    graduations: Array<{ id: string; ok: boolean; error?: string; graduatedOrderId?: string | null }>;
    stockLedger: Array<{ orderId: string; ok: boolean; skipped?: string; error?: string }>;
    invoices: Array<{ orderId: string; ok: boolean; created: boolean; error?: string }>;
  }> {
    // Prefer graduated_order_id / source_cart_order_id as the link of record.
    // Do NOT treat "any online order with same phone" as already-graduated — that
    // incorrectly skipped real orphans when the customer had an unrelated online order.
    const orphaned = await this.db.execute<{ id: string }>(sql`
      SELECT co.id
      FROM cart_orders co
      WHERE co.status = 'DELIVERED'
        AND co.deleted_at IS NULL
        AND co.graduated_order_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM orders o
          WHERE o.deleted_at IS NULL
            AND (
              o.source_cart_order_id = co.id
              OR (co.source_cart_id IS NOT NULL AND o.cart_id = co.source_cart_id AND o.order_source = 'online')
            )
        )
      LIMIT 200
    `);

    const graduations: Array<{ id: string; ok: boolean; error?: string; graduatedOrderId?: string | null }> = [];

    if (orphaned.length > 0) {
      this.logger.log(`Retrying graduation for ${orphaned.length} orphaned cart order(s)`);
      let succeeded = 0;
      for (const row of orphaned) {
        try {
          await this.graduateToOrders(row.id);
          const [after] = await this.db
            .select({ graduatedOrderId: schema.cartOrders.graduatedOrderId })
            .from(schema.cartOrders)
            .where(eq(schema.cartOrders.id, row.id))
            .limit(1);
          if (after?.graduatedOrderId) {
            succeeded++;
            graduations.push({ id: row.id, ok: true, graduatedOrderId: after.graduatedOrderId });
          } else {
            // Dedup path marks CONVERTED / skips without throwing.
            graduations.push({
              id: row.id,
              ok: false,
              error: 'graduateToOrders returned without creating a parent (dedup skip or already linked)',
              graduatedOrderId: null,
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logger.error(`Retry graduation failed for cart order ${row.id}: ${message}`);
          graduations.push({ id: row.id, ok: false, error: message });
        }
      }
      this.logger.log(`Cart order graduation retry: ${succeeded}/${orphaned.length} succeeded`);
    }

    // Second sweep: graduated copies whose STOCK deduction failed / was skipped
    // (e.g. SQL backfill that created parents without side effects).
    // `applyGraduationStockAndLedger` is safe to re-run: postSalesInvoice is
    // idempotent, and the movement-absence filter guards the deduction.
    const undeducted = await this.db.execute<{ id: string; logistics_location_id: string | null }>(sql`
      SELECT o.id, o.logistics_location_id
      FROM orders o
      WHERE o.deleted_at IS NULL
        AND o.status IN ('DELIVERED', 'REMITTED')
        AND (
          EXISTS (SELECT 1 FROM cart_orders co WHERE co.graduated_order_id = o.id AND co.deleted_at IS NULL)
          OR EXISTS (SELECT 1 FROM follow_up_orders fo WHERE fo.graduated_order_id = o.id AND fo.deleted_at IS NULL)
        )
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.reference_id = o.id AND sm.movement_type = 'DELIVERY'
        )
        -- Only deliveries since the System actor existed (0367). Older ones failed
        -- on the missing actor and logistics corrected that stock by hand: owner
        -- 2026-12-07, no backfill (re-deducting them would take the units twice).
        AND o.delivered_at >= ${GRADUATION_STOCK_RETRY_FROM}::timestamptz
      LIMIT 200
    `);
    const stockLedger: Array<{ orderId: string; ok: boolean; skipped?: string; error?: string }> = [];
    if (undeducted.length > 0) {
      this.logger.warn(`Found ${undeducted.length} graduated order(s) with no stock deduction: retrying.`);
      for (const row of undeducted) {
        if (!row.logistics_location_id) {
          stockLedger.push({
            orderId: row.id,
            ok: false,
            skipped: 'no logisticsLocationId — cannot deduct stock without a fulfillment location',
          });
          continue;
        }
        try {
          await this.applyGraduationStockAndLedger(row.id, row.logistics_location_id);
          // applyGraduationStockAndLedger swallows stock/GL errors — verify movement.
          const [moved] = await this.db
            .select({ id: schema.stockMovements.id })
            .from(schema.stockMovements)
            .where(
              and(
                eq(schema.stockMovements.referenceId, row.id),
                eq(schema.stockMovements.movementType, 'DELIVERY'),
              ),
            )
            .limit(1);
          if (moved) {
            stockLedger.push({ orderId: row.id, ok: true });
          } else {
            stockLedger.push({
              orderId: row.id,
              ok: false,
              error: 'applyGraduationStockAndLedger finished but no DELIVERY stock movement was written',
            });
          }
        } catch (err) {
          stockLedger.push({
            orderId: row.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // Third sweep: SQL-healed graduates may also lack draft invoices.
    const missingInvoices = await this.db.execute<{ id: string }>(sql`
      SELECT o.id
      FROM orders o
      WHERE o.deleted_at IS NULL
        AND o.status IN ('DELIVERED', 'REMITTED')
        AND (
          EXISTS (SELECT 1 FROM cart_orders co WHERE co.graduated_order_id = o.id AND co.deleted_at IS NULL)
          OR EXISTS (SELECT 1 FROM follow_up_orders fo WHERE fo.graduated_order_id = o.id AND fo.deleted_at IS NULL)
        )
        AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.order_id = o.id)
      LIMIT 200
    `);
    const invoices: Array<{ orderId: string; ok: boolean; created: boolean; error?: string }> = [];
    for (const row of missingInvoices) {
      try {
        const created = await this.ensureDraftInvoiceForGraduatedOrder(row.id);
        invoices.push({ orderId: row.id, ok: true, created });
      } catch (err) {
        invoices.push({
          orderId: row.id,
          ok: false,
          created: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return { graduations, stockLedger, invoices };
  }

  /** Create a DRAFT invoice for a graduated order if none exists. Idempotent. */
  private async ensureDraftInvoiceForGraduatedOrder(orderId: string): Promise<boolean> {
    const [existing] = await this.db
      .select({ id: schema.invoices.id })
      .from(schema.invoices)
      .where(eq(schema.invoices.orderId, orderId))
      .limit(1);
    if (existing) return false;

    const [order] = await this.db
      .select({
        customerName: schema.orders.customerName,
        customerAddress: schema.orders.customerAddress,
      })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    if (!order) throw new Error(`Order ${orderId} not found`);

    const gradItems = await this.db
      .select({
        quantity: schema.orderItems.quantity,
        unitPrice: schema.orderItems.unitPrice,
        offerLabel: schema.orderItems.offerLabel,
        productName: schema.products.name,
      })
      .from(schema.orderItems)
      .leftJoin(schema.products, eq(schema.orderItems.productId, schema.products.id))
      .where(eq(schema.orderItems.orderId, orderId));
    if (gradItems.length === 0) throw new Error(`Order ${orderId} has no line items for invoice`);

    const lineItems = gradItems.map((it) => ({
      description: `${it.productName ?? 'Product'}${it.offerLabel ? ` (${it.offerLabel})` : ''}`,
      quantity: it.quantity,
      unitPrice: String(it.unitPrice),
    }));
    // unitPrice IS the offer/line total — sum directly, never multiply by
    // quantity. A "BUY 2 GET 1 FREE" line is qty 3 at a unitPrice of ₦120,000
    // for the whole offer; multiplying billed ₦360,000. Matches
    // autoCreateInvoiceForCartOrder above and the orders/follow-up builders.
    const totalAmount = gradItems.reduce((sum, it) => sum + Number(it.unitPrice), 0);

    await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
      await tx.insert(schema.invoices).values({
        orderId,
        recipientInfo: {
          name: order.customerName,
          address: order.customerAddress ?? undefined,
        },
        lineItems,
        taxRate: null,
        totalAmount: totalAmount.toFixed(2),
        dueDate: null,
        status: 'DRAFT',
      }).onConflictDoNothing();
    });
    return true;
  }

  // ── Graduate to Orders ───────────────────────────────────────────────

  private async graduateToOrders(cartOrderId: string) {
    const [co] = await this.db
      .select()
      .from(schema.cartOrders)
      .where(eq(schema.cartOrders.id, cartOrderId))
      .limit(1);
    if (!co) return;

    // Graduation guard: if already graduated, skip (prevents double-graduation).
    if (co.graduatedOrderId) {
      this.logger.warn(`Cart order ${cartOrderId} already graduated to ${co.graduatedOrderId}, skipping.`);
      return;
    }

    // One orders table (0371): the cart order IS an orders row; graduation marks
    // it instead of copying it. Orders have no CONVERTED status: a graduation
    // skipped as a duplicate is DELETED (with a note) instead.
    const merged = await isCartMerged(this.db as never);
    const skipPatch = merged
      ? { status: 'DELETED', deletedAt: new Date(), updatedAt: new Date() }
      : { status: 'CONVERTED' };

    const coItems = await this.db
      .select()
      .from(schema.cartOrderItems)
      .where(eq(schema.cartOrderItems.cartOrderId, cartOrderId));

    // Dedup guard: skip graduation if the same phone+product+amount already has a
    // live order within 14 days. Broadened 2026-08-18 from DELIVERED/REMITTED-only
    // to ANY live status so an in-flight duplicate (edge-form order still at
    // CS_ENGAGED/CONFIRMED) also blocks a graduating copy — aligning graduation
    // with create-time dedup. Still price-matched (different amount = different
    // purchase) and still 14-day-windowed so legitimate re-orders graduate.
    // Excludes any order that graduated FROM this same cart (source_cart_order_id)
    // so a partial re-run can't mistake its own copy for a duplicate.
    // Per-company switch: DUPLICATE_RULES.graduationGuard (on/off + window).
    const graduationGuard = (await this.duplicateRules.forBranch(co.branchId)).graduationGuard;
    if (graduationGuard.enabled && co.customerPhoneHash && coItems.length > 0) {
      const fourteenDaysAgo = new Date(Date.now() - graduationGuard.windowDays * 24 * 60 * 60 * 1000);
      const productIds = coItems.map((i) => i.productId).filter(Boolean) as string[];
      const itemPrices = coItems.map((i) => String(i.unitPrice)).filter(Boolean);
      if (productIds.length > 0) {
        const existing = await this.db
          .select({ id: schema.orders.id })
          .from(schema.orders)
          .innerJoin(schema.orderItems, eq(schema.orderItems.orderId, schema.orders.id))
          .where(
            and(
              eq(schema.orders.customerPhoneHash, co.customerPhoneHash),
              notInArray(schema.orders.status, ['CANCELLED', 'DELETED']),
              isNull(schema.orders.deletedAt),
              // This cart's own graduated copy must never count as a duplicate.
              // IS DISTINCT FROM so NULL (direct orders) still pass the filter.
              sql`${schema.orders.sourceCartOrderId} IS DISTINCT FROM ${cartOrderId}`,
              ne(schema.orders.id, cartOrderId),
              gte(schema.orders.createdAt, fourteenDaysAgo),
              inArray(schema.orderItems.productId, productIds),
              // Must match price — different amount = different purchase
              ...(itemPrices.length > 0
                ? [sql`${schema.orderItems.unitPrice}::text IN (${sql.join(itemPrices.map(p => sql`${p}`), sql`, `)})`]
                : []),
            ),
          )
          .limit(1);
        const dupeMatch = existing[0];
        if (dupeMatch) {
          this.logger.warn(
            `Cart order ${cartOrderId} skipped graduation: duplicate delivery found (order ${dupeMatch.id}) for same phone+product+amount`,
          );
          await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
            await tx
              .update(schema.cartOrders)
              .set(skipPatch)
              .where(eq(schema.cartOrders.id, cartOrderId));
          });
          return;
        }

        // Also check follow_up_orders for same phone+product in any live status.
        const [existingFu] = await this.db
          .select({ id: schema.followUpOrders.id })
          .from(schema.followUpOrders)
          .innerJoin(schema.followUpOrderItems, eq(schema.followUpOrderItems.followUpOrderId, schema.followUpOrders.id))
          .where(
            and(
              eq(schema.followUpOrders.customerPhoneHash, co.customerPhoneHash),
              notInArray(schema.followUpOrders.status, ['CANCELLED', 'DELETED']),
              isNull(schema.followUpOrders.deletedAt),
              gte(schema.followUpOrders.createdAt, fourteenDaysAgo),
              inArray(schema.followUpOrderItems.productId, productIds),
            ),
          )
          .limit(1);
        if (existingFu) {
          this.logger.warn(
            `Cart order ${cartOrderId} skipped graduation: duplicate follow-up order found (${existingFu.id}) for same phone+product`,
          );
          await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
            await tx
              .update(schema.cartOrders)
              .set(skipPatch)
              .where(eq(schema.cartOrders.id, cartOrderId));
          });
          return;
        }

        // Also check other cart_orders (exclude self) for same phone+product in
        // any live status.
        const [existingCo] = await this.db
          .select({ id: schema.cartOrders.id })
          .from(schema.cartOrders)
          .innerJoin(schema.cartOrderItems, eq(schema.cartOrderItems.cartOrderId, schema.cartOrders.id))
          .where(
            and(
              ne(schema.cartOrders.id, cartOrderId),
              eq(schema.cartOrders.customerPhoneHash, co.customerPhoneHash),
              notInArray(schema.cartOrders.status, ['CANCELLED', 'DELETED']),
              isNull(schema.cartOrders.deletedAt),
              gte(schema.cartOrders.createdAt, fourteenDaysAgo),
              inArray(schema.cartOrderItems.productId, productIds),
            ),
          )
          .limit(1);
        if (existingCo) {
          this.logger.warn(
            `Cart order ${cartOrderId} skipped graduation: duplicate cart order found (${existingCo.id}) for same phone+product`,
          );
          await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
            await tx
              .update(schema.cartOrders)
              .set(skipPatch)
              .where(eq(schema.cartOrders.id, cartOrderId));
          });
          return;
        }
      }
    }

    if (merged) {
      await this.graduateInPlace(co);
      return;
    }

    const graduatedOrderId = await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
      // Drop stale FKs so a deleted campaign/user/location cannot abort graduation.
      // Orphan DELIVERED carts on prod failed here with FK violations while the
      // cart row stayed DELIVERED and graduated_order_id stayed NULL.
      const [safeCampaign] = co.campaignId
        ? await tx
            .select({ id: schema.campaigns.id, mediaBuyerId: schema.campaigns.mediaBuyerId })
            .from(schema.campaigns)
            .where(eq(schema.campaigns.id, co.campaignId))
            .limit(1)
        : [undefined];
      // A cart order without an MB is credited to its campaign's MB so the
      // graduated sale is not left unattributed forever. An MB already on the
      // cart order always wins.
      const creditMbId = co.mediaBuyerId ?? safeCampaign?.mediaBuyerId ?? null;
      const [safeMb] = creditMbId
        ? await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, creditMbId)).limit(1)
        : [undefined];
      const backfilledMbId = !co.mediaBuyerId && safeMb?.id ? safeMb.id : null;
      const [safeCs] = co.assignedCsId
        ? await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, co.assignedCsId)).limit(1)
        : [undefined];
      const [safeProvider] = co.logisticsProviderId
        ? await tx.select({ id: schema.logisticsProviders.id }).from(schema.logisticsProviders).where(eq(schema.logisticsProviders.id, co.logisticsProviderId)).limit(1)
        : [undefined];
      const [safeLocation] = co.logisticsLocationId
        ? await tx.select({ id: schema.logisticsLocations.id }).from(schema.logisticsLocations).where(eq(schema.logisticsLocations.id, co.logisticsLocationId)).limit(1)
        : [undefined];
      const [safeRider] = co.riderId
        ? await tx.select({ id: schema.users.id }).from(schema.users).where(eq(schema.users.id, co.riderId)).limit(1)
        : [undefined];
      const [safeCart] = co.sourceCartId
        ? await tx.select({ id: schema.cartAbandonments.id }).from(schema.cartAbandonments).where(eq(schema.cartAbandonments.id, co.sourceCartId)).limit(1)
        : [undefined];

      const [graduated] = await tx
        .insert(schema.orders)
        .values({
          campaignId: safeCampaign?.id ?? null,
          mediaBuyerId: safeMb?.id ?? null,
          assignedCsId: safeCs?.id ?? null,
          logisticsProviderId: safeProvider?.id ?? null,
          logisticsLocationId: safeLocation?.id ?? null,
          riderId: safeRider?.id ?? null,
          status: 'DELIVERED',
          items: co.items,
          customerName: co.customerName,
          customerPhoneHash: co.customerPhoneHash,
          customerPhone: co.customerPhone,
          customerAddress: co.customerAddress,
          deliveryAddress: co.deliveryAddress,
          totalAmount: co.totalAmount,
          landedCost: co.landedCost,
          deliveryFee: co.deliveryFee,
          deliveryNotes: co.deliveryNotes,
          deliveryState: co.deliveryState,
          customerGender: co.customerGender,
          preferredDeliveryDate: co.preferredDeliveryDate,
          paymentMethod: co.paymentMethod,
          paymentStatus: co.paymentStatus,
          paymentReference: co.paymentReference,
          paymentProvider: co.paymentProvider,
          customerEmail: co.customerEmail,
          orderSource: 'online',
          customFields: co.customFields,
          branchId: co.branchId,
          servicingBranchId: co.servicingBranchId,
          // Carry the cart's frozen currency onto the graduated order so it
          // counts in the right country's metrics (mirrors follow-up graduation).
          currencyCode: co.currencyCode ?? 'NGN',
          // Only link cart_id when the abandonment row still exists (FK-safe).
          cartId: safeCart?.id ?? null,
          deliveryProofUrl: co.deliveryProofUrl,
          deliveryDiscountAmount: co.deliveryDiscountAmount,
          deliveryOtp: co.deliveryOtp,
          deliveryGpsLat: co.deliveryGpsLat,
          deliveryGpsLng: co.deliveryGpsLng,
          createdAt: co.createdAt,
          isFollowUp: false,
          sourceCartOrderId: cartOrderId,
          confirmedAt: co.confirmedAt,
          allocatedAt: co.allocatedAt,
          dispatchedAt: co.dispatchedAt,
          deliveredAt: co.deliveredAt,
        })
        .returning({ id: schema.orders.id });

      // Link back: set graduatedOrderId on the source cart order.
      if (graduated) {
        await tx
          .update(schema.cartOrders)
          .set({
            graduatedOrderId: graduated.id,
            // Write the campaign MB back so the cart order and its graduated
            // copy credit the same MB.
            ...(backfilledMbId ? { mediaBuyerId: backfilledMbId } : {}),
            updatedAt: new Date(),
          })
          .where(eq(schema.cartOrders.id, cartOrderId));
      }

      if (graduated && coItems.length > 0) {
        const productIds = [...new Set(coItems.map((i) => i.productId).filter(Boolean))] as string[];
        const liveProducts = productIds.length
          ? await tx
              .select({ id: schema.products.id })
              .from(schema.products)
              .where(inArray(schema.products.id, productIds))
          : [];
        const liveProductSet = new Set(liveProducts.map((p) => p.id));
        const safeItems = coItems.filter((item) => item.productId && liveProductSet.has(item.productId));
        if (safeItems.length === 0) {
          throw new Error(
            `Cart order ${cartOrderId} has no live product line items (stale product_id); cannot graduate`,
          );
        }
        await tx.insert(schema.orderItems).values(
          safeItems.map((item) => ({
            orderId: graduated.id,
            productId: item.productId,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
            offerLabel: item.offerLabel,
            batchId: item.batchId,
          })),
        );
      }

      if (graduated) {
        // Copy the full cart order journey timeline.
        // cart_order_timeline_events uses a plain text column, but
        // order_timeline_events uses a strict enum — filter out any
        // event types that don't exist in the enum (e.g. raw status
        // strings like CS_ASSIGNED stored by older code paths).
        const coTimeline = await tx
          .select()
          .from(schema.cartOrderTimelineEvents)
          .where(eq(schema.cartOrderTimelineEvents.cartOrderId, cartOrderId))
          .orderBy(asc(schema.cartOrderTimelineEvents.createdAt));

        // Filter to only event types the orders timeline enum accepts
        const validTimeline = coTimeline.filter((t) => VALID_TIMELINE_EVENT_TYPES.has(t.eventType));
        if (validTimeline.length > 0) {
          // actor_id is FK → users. Deleted staff on old timeline rows must not
          // abort graduation; keep the name snapshot and drop the stale FK.
          const actorIds = [...new Set(validTimeline.map((t) => t.actorId).filter(Boolean))] as string[];
          const liveActors = actorIds.length
            ? await tx
                .select({ id: schema.users.id })
                .from(schema.users)
                .where(inArray(schema.users.id, actorIds))
            : [];
          const liveActorSet = new Set(liveActors.map((a) => a.id));
          // branch_id is FK → branches on order events (cart events have none).
          // A branch that existed only Jul 2-8 2026 left its id on 1,881 cart
          // events, and it blocked 2 graduations since Jul 31: keep the old id
          // in metadata and drop the stale FK, like actors above.
          const branchIds = [...new Set(validTimeline.map((t) => t.branchId).filter(Boolean))] as string[];
          const liveBranches = branchIds.length
            ? await tx
                .select({ id: schema.branches.id })
                .from(schema.branches)
                .where(inArray(schema.branches.id, branchIds))
            : [];
          const liveBranchSet = new Set(liveBranches.map((b) => b.id));
          await tx.insert(schema.orderTimelineEvents).values(
            validTimeline.map((t) => ({
              orderId: graduated.id,
              eventType: t.eventType as (typeof schema.orderTimelineEvents.$inferInsert)['eventType'],
              actorId: t.actorId && liveActorSet.has(t.actorId) ? t.actorId : null,
              actorName: t.actorName,
              description: t.description,
              metadata:
                t.branchId && !liveBranchSet.has(t.branchId)
                  ? { ...((t.metadata as Record<string, unknown> | null) ?? {}), missingBranchId: t.branchId }
                  : t.metadata,
              branchId: t.branchId && liveBranchSet.has(t.branchId) ? t.branchId : null,
              createdAt: t.createdAt,
            })),
          );
        }

        // Final graduation event
        await tx.insert(schema.orderTimelineEvents).values({
          orderId: graduated.id,
          eventType: 'ORDER_DELIVERED' as const,
          actorId: null,
          actorName: 'System',
          description: `Order graduated from cart recovery (${formatOrderNumber(co.orderNumber, await this.resolveOrderPrefix(co))}).`,
          metadata: { cartOrderId, sourceCartId: co.sourceCartId },
          branchId: co.servicingBranchId,
        });

        // Mark original cart as CONVERTED only when the abandonment row exists.
        if (safeCart?.id) {
          await tx
            .update(schema.cartAbandonments)
            .set({ status: 'CONVERTED', convertedOrderId: graduated.id })
            .where(eq(schema.cartAbandonments.id, safeCart.id));
        }

        // Auto-generate invoice inside the same transaction so a graduated
        // order can never land in the orders table without an invoice.
        const gradItems = await tx
          .select({
            quantity: schema.orderItems.quantity,
            unitPrice: schema.orderItems.unitPrice,
            offerLabel: schema.orderItems.offerLabel,
            productName: schema.products.name,
          })
          .from(schema.orderItems)
          .leftJoin(schema.products, eq(schema.orderItems.productId, schema.products.id))
          .where(eq(schema.orderItems.orderId, graduated.id));

        if (gradItems.length > 0) {
          const lineItems = gradItems.map((it) => ({
            description: `${it.productName ?? 'Product'}${it.offerLabel ? ` (${it.offerLabel})` : ''}`,
            quantity: it.quantity,
            unitPrice: String(it.unitPrice),
          }));
          const totalAmount = gradItems.reduce((sum, it) => sum + Number(it.unitPrice), 0);

          await tx.insert(schema.invoices).values({
            orderId: graduated.id,
            recipientInfo: {
              name: co.customerName,
              address: co.customerAddress ?? undefined,
            },
            lineItems,
            taxRate: null,
            totalAmount: totalAmount.toFixed(2),
            dueDate: null,
            status: 'DRAFT',
          }).onConflictDoNothing();
        }
      }

      return graduated?.id ?? null;
    });

    this.logger.log(`Cart order ${cartOrderId} graduated to orders table`);

    // Deduct stock + post the sale to the GL — exactly once per graduation.
    // The graduation insert above bypasses orders.transitionStatus (the funnel
    // path that normally does this), so without this block a recovered-cart
    // delivery would ship product without ever moving stock or hitting the
    // ledger. This runs AFTER the tx commits (completeDeliveryInventory opens
    // its own tx and reads the just-inserted order + items) and is guarded
    // against double-deduction by the `graduatedOrderId` check at the top of
    // this method — a re-run returns early before reaching here. Both calls
    // are NON-FATAL: a stock/GL hiccup must never break cart recovery.
    if (graduatedOrderId) {
      await this.applyGraduationStockAndLedger(graduatedOrderId, co.logisticsLocationId, co.deliveredAt);
    }
  }

  /**
   * Graduation after the move to one orders table (0371): the cart order row is
   * the sale. Marking it graduated (graduated_order_id = its own id, which sets
   * graduated_at) makes it visible in `orders` exactly as the copy used to be,
   * with the same side effects the copy got: MB backfill, abandoned cart
   * CONVERTED, timeline entry, invoice, then stock + ledger.
   */
  private async graduateInPlace(co: typeof schema.cartOrders.$inferSelect) {
    const cartOrderId = co.id;
    const done = await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
      const [safeCampaign] = co.campaignId
        ? await tx
            .select({ mediaBuyerId: schema.campaigns.mediaBuyerId })
            .from(schema.campaigns)
            .where(eq(schema.campaigns.id, co.campaignId))
            .limit(1)
        : [undefined];
      const backfillMbId = !co.mediaBuyerId ? safeCampaign?.mediaBuyerId ?? null : null;
      const marked = await tx
        .update(schema.cartOrders)
        .set({
          graduatedOrderId: cartOrderId,
          ...(backfillMbId ? { mediaBuyerId: backfillMbId } : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(schema.cartOrders.id, cartOrderId), isNull(schema.cartOrders.graduatedOrderId)))
        .returning({ id: schema.cartOrders.id });
      if (marked.length === 0) return false; // graduated concurrently

      await tx.insert(schema.orderTimelineEvents).values({
        orderId: cartOrderId,
        eventType: 'ORDER_DELIVERED' as const,
        actorId: null,
        actorName: 'System',
        description: `Order graduated from cart recovery (${formatOrderNumber(co.orderNumber, await this.resolveOrderPrefix(co))}).`,
        metadata: { cartOrderId, sourceCartId: co.sourceCartId, inPlace: true },
        branchId: co.servicingBranchId,
      });
      if (co.sourceCartId) {
        await tx
          .update(schema.cartAbandonments)
          .set({ status: 'CONVERTED', convertedOrderId: cartOrderId })
          .where(eq(schema.cartAbandonments.id, co.sourceCartId));
      }
      return true;
    });
    if (!done) {
      this.logger.warn(`Cart order ${cartOrderId} was graduated concurrently, skipping side effects.`);
      return;
    }
    // Invoice: the CONFIRMED step normally created it already (idempotent).
    try {
      await this.autoCreateInvoiceForCartOrder(cartOrderId, co);
    } catch (err) {
      this.logger.warn(`Invoice on graduation for cart order ${cartOrderId} failed: ${err instanceof Error ? err.message : err}`);
    }
    this.logger.log(`Cart order ${cartOrderId} graduated in place`);
    await this.applyGraduationStockAndLedger(cartOrderId, co.logisticsLocationId, co.deliveredAt);
  }

  /**
   * Post-graduation delivery side effects: single stock deduction + GL sale.
   * Shared shape for cart and follow-up graduation. Never throws — logs and
   * moves on, so a delivery is never blocked by an inventory/ledger problem.
   *
   * IMPORTANT (exactly-once): the only caller sites are guarded by the source
   * row's `graduatedOrderId` link, which is set inside the graduation tx. A
   * second graduation attempt short-circuits before calling this, so stock is
   * deducted exactly once. Cart/follow-up orders were never reserved, so the
   * delivery runs with `releaseReservation: false`: releasing would take units
   * reserved by other live orders at the same location.
   */
  private async applyGraduationStockAndLedger(
    orderId: string,
    logisticsLocationId: string | null,
    deliveredAt?: Date | string | null,
  ): Promise<void> {
    if (!logisticsLocationId) {
      // No fulfillment location recorded — we cannot know which location the
      // stock left from. Skip the deduction (do not guess) and leave a trail
      // for manual reconciliation rather than throwing.
      this.logger.warn(
        `Graduated order ${orderId} has no logisticsLocationId — skipping stock deduction; needs manual inventory reconciliation.`,
      );
      return;
    }

    const systemActor = { id: SYSTEM_ACTOR_ID } as SessionUser;

    // Owner 2026-12-07: deliveries from before the System actor existed had
    // their stock corrected by hand by logistics. A late graduation of one of
    // them (#40319 / #41158, delivered Jul 31 2026) must not take the units
    // again: it still graduates and posts its invoice, without the deduction.
    const stockAlreadyHandled = stockAlreadyHandledByHand(deliveredAt);
    if (stockAlreadyHandled) {
      this.logger.warn(
        `Graduated order ${orderId} was delivered before ${GRADUATION_STOCK_RETRY_FROM}: stock not deducted (corrected by hand), invoice still posted.`,
      );
    } else try {
      // Capture the real FIFO landed cost of the batches consumed and stamp it
      // onto the graduated orders row. postSalesInvoice reads orders.landedCost
      // and only posts the Dr COGS / Cr Stock pair when it is > 0 — without this
      // stamp a graduated cart order recorded 100% margin (Pillar 3 breach).
      // Mirrors the normal delivery path (orders.service.ts DELIVERED handler).
      // Graduated copies were never reserved: do not release (it would take
      // units reserved by other live orders at this location).
      const { landedCost } = await this.inventoryService.completeDeliveryInventory(
        orderId,
        logisticsLocationId,
        systemActor,
        { releaseReservation: false },
      );
      if (landedCost > 0) {
        await withActor(this.db, systemActor, async (tx) => {
          await tx
            .update(schema.orders)
            .set({ landedCost: sql`${landedCost}::numeric` })
            .where(eq(schema.orders.id, orderId));
        });
      }
    } catch (err) {
      this.logger.error(
        `Graduation stock deduction failed for order ${orderId}: ${err instanceof Error ? err.message : err}`,
      );
    }

    try {
      await this.generalLedger.postSalesInvoice(orderId, systemActor);
    } catch (err) {
      this.logger.warn(
        `Graduation GL sales-invoice post failed for order ${orderId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  // ── Get Single Cart Order ────────────────────────────────────────────

  /**
   * Company-isolation guard: assert the cart order (by id) belongs to the
   * caller's active company. In scope when EITHER its servicing branch OR its
   * marketing branch is in `effectiveBranchIds`. Org-wide callers (null) bypass.
   * Throws NOT_FOUND for a missing id, FORBIDDEN for a cross-company id.
   *
   * Public because `order-scope.ts::assertOrderIdInAnyTableScope` probes all
   * three order tables (orders / follow_up_orders / cart_orders) to resolve an id
   * supplied to a shared surface (finance invoices, the order detail page), and
   * needs this guard from outside the service.
   */
  async assertCartOrderInScope(
    id: string,
    effectiveBranchIds: string[] | null | undefined,
  ): Promise<void> {
    if (effectiveBranchIds == null) return; // org-wide
    const [row] = await this.db
      .select({
        branchId: schema.cartOrders.branchId,
        servicingBranchId: schema.cartOrders.servicingBranchId,
      })
      .from(schema.cartOrders)
      .where(eq(schema.cartOrders.id, id))
      .limit(1);
    if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Cart order not found' });
    assertEntityInScopeAny(
      [row.servicingBranchId, row.branchId],
      effectiveBranchIds,
      { message: 'This cart order is not in your company.' },
    );
  }

  /**
   * After 0371 a cart order that had graduated is the copy's row, so its old
   * cart id (in notifications, bookmarks, links) has no row. Map it to the row
   * it became. Any other id is returned as is.
   */
  async resolveCartOrderId(id: string): Promise<string> {
    if (!(await isCartMerged(this.db as never))) return id;
    const rows = (await this.db.execute(sql`
      SELECT l.graduated_order_id AS id
      FROM cart_orders_legacy l
      WHERE l.id = ${id}::uuid AND l.graduated_order_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM cart_orders v WHERE v.id = ${id}::uuid)
    `)) as unknown as Array<{ id: string }>;
    return rows[0]?.id ?? id;
  }

  async getById(requestedId: string, effectiveBranchIds?: string[] | null) {
    const id = await this.resolveCartOrderId(requestedId);
    await this.assertCartOrderInScope(id, effectiveBranchIds);
    const [order] = await this.db
      .select()
      .from(schema.cartOrders)
      .where(eq(schema.cartOrders.id, id))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Cart order not found' });

    const [items, timeline, userIds, pendingPriceReq] = await Promise.all([
      this.db
        .select({
          id: schema.cartOrderItems.id,
          productId: schema.cartOrderItems.productId,
          quantity: schema.cartOrderItems.quantity,
          unitPrice: schema.cartOrderItems.unitPrice,
          offerLabel: schema.cartOrderItems.offerLabel,
          productName: schema.products.name,
        })
        .from(schema.cartOrderItems)
        .leftJoin(schema.products, eq(schema.products.id, schema.cartOrderItems.productId))
        .where(eq(schema.cartOrderItems.cartOrderId, id)),
      this.db
        .select()
        .from(schema.cartOrderTimelineEvents)
        .where(eq(schema.cartOrderTimelineEvents.cartOrderId, id))
        .orderBy(asc(schema.cartOrderTimelineEvents.createdAt)),
      Promise.resolve([order.assignedCsId, order.mediaBuyerId].filter(Boolean) as string[]),
      this.db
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
            sql`${schema.permissionRequests.type}::text = 'ORDER_LINE_PRICE_CHANGE'`,
            sql`(${schema.permissionRequests.payload}->>'orderId') = ${id}`,
          ),
        )
        .limit(1),
    ]);

    const prReq = pendingPriceReq[0] ?? null;
    const allUserIds = [...userIds, ...(prReq?.requesterId ? [prReq.requesterId] : [])];
    const uniqueAllUserIds = [...new Set(allUserIds)];
    const userRows = uniqueAllUserIds.length > 0
      ? await this.db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, uniqueAllUserIds))
      : [];
    const userMap = new Map(userRows.map((u) => [u.id, u.name]));

    const campaignName = order.campaignId
      ? (await this.db.select({ name: schema.campaigns.name }).from(schema.campaigns).where(eq(schema.campaigns.id, order.campaignId)).limit(1))[0]?.name ?? null
      : null;

    // Synthetic ORDER_RECEIVED fallback — mirrors the orders service behaviour.
    // Cart orders pulled before Step D was added (or hit a race) may have no
    // timeline events at all.
    const hasOrderReceived = timeline.some((t) => t.eventType === 'ORDER_RECEIVED');
    const finalTimeline = hasOrderReceived
      ? timeline
      : [
          {
            id: `derived:${order.id}:order_received`,
            cartOrderId: order.id,
            eventType: 'ORDER_RECEIVED' as const,
            actorId: null,
            actorName: 'System',
            description: 'Cart order created from abandoned cart.',
            metadata: { sourceCartId: order.sourceCartId, derivedFromOrderRow: true },
            branchId: order.servicingBranchId,
            createdAt: order.createdAt,
          },
          ...timeline,
        ];

    const { customerPhone, customerPhoneHash, ...orderRest } = order;
    return {
      ...orderRest,
      customerPhoneDisplay: formatOrderCustomerPhoneDisplay(customerPhone, customerPhoneHash, order.currencyCode),
      assignedCsName: order.assignedCsId ? userMap.get(order.assignedCsId) ?? null : null,
      mediaBuyerName: order.mediaBuyerId ? userMap.get(order.mediaBuyerId) ?? null : null,
      pendingOrderLinePriceRequestId: prReq?.id ?? null,
      pendingLinePriceChangeProposal: prReq ? {
        items: ((prReq.payload as Record<string, unknown>)?.items ?? []) as Array<{ productId: string; quantity: number; unitPrice: number; offerLabel?: string }>,
        totalAmount: Number((prReq.payload as Record<string, unknown>)?.totalAmount ?? 0),
        reason: prReq.reason,
        requesterName: prReq.requesterId ? (userMap.get(prReq.requesterId) ?? null) : null,
      } : null,
      campaignName,
      orderItems: items,
      timeline: finalTimeline,
    };
  }

  // ── Update Cart Order Details ────────────────────────────────────────

  async update(input: UpdateCartOrderInput, actor: SessionUser, effectiveBranchIds?: string[] | null) {
    await this.assertCartOrderInScope(input.orderId, effectiveBranchIds);
    const [order] = await this.db
      .select({ id: schema.cartOrders.id, servicingBranchId: schema.cartOrders.servicingBranchId })
      .from(schema.cartOrders)
      .where(eq(schema.cartOrders.id, input.orderId))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Cart order not found' });

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (input.customerName !== undefined) updates.customerName = input.customerName;
    if (input.deliveryAddress !== undefined) updates.deliveryAddress = input.deliveryAddress;
    if (input.deliveryState !== undefined) updates.deliveryState = input.deliveryState;
    if (input.deliveryNotes !== undefined) updates.deliveryNotes = input.deliveryNotes;
    if (input.customerEmail !== undefined) updates.customerEmail = input.customerEmail;
    if (input.preferredDeliveryDate !== undefined) updates.preferredDeliveryDate = input.preferredDeliveryDate;

    return withActor(this.db, actor, async (tx) => {
      await tx
        .update(schema.cartOrders)
        .set(updates)
        .where(eq(schema.cartOrders.id, input.orderId));

      const fieldLabels: Record<string, string> = {
        customerName: 'customer name',
        deliveryAddress: 'delivery address',
        deliveryState: 'delivery state',
        deliveryNotes: 'delivery notes',
        customerEmail: 'customer email',
        preferredDeliveryDate: 'preferred delivery date',
      };
      const changedFields = Object.keys(updates).filter((k) => k !== 'updatedAt');
      const readableFields = changedFields.map((f) => fieldLabels[f] ?? f);
      await tx.insert(schema.cartOrderTimelineEvents).values({
        cartOrderId: input.orderId,
        eventType: 'ADDRESS_UPDATED',
        actorId: actor.id,
        actorName: actor.name,
        description: `Updated ${readableFields.join(', ')}.`,
        metadata: { changedFields },
        branchId: order.servicingBranchId,
      });

      return { success: true };
    });
  }

  // ── Adjust Items ──────────────────────────────────────────────────────
  async adjustItems(
    orderId: string,
    items: Array<{ productId: string; quantity: number; unitPrice: number; offerLabel?: string }>,
    totalAmount: number,
    actor: SessionUser,
    effectiveBranchIds?: string[] | null,
  ) {
    await this.assertCartOrderInScope(orderId, effectiveBranchIds);
    const [order] = await this.db
      .select({ id: schema.cartOrders.id, status: schema.cartOrders.status, servicingBranchId: schema.cartOrders.servicingBranchId })
      .from(schema.cartOrders)
      .where(eq(schema.cartOrders.id, orderId))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Cart order not found' });

    const blockedStatuses = ['DELIVERED', 'REMITTED'];
    if (blockedStatuses.includes(order.status)) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Cart order items cannot be adjusted after delivery.' });
    }

    return withActor(this.db, actor, async (tx) => {
      // Delete existing items and reinsert — use returning() to verify rows removed
      const deleted = await tx.delete(schema.cartOrderItems)
        .where(eq(schema.cartOrderItems.cartOrderId, orderId))
        .returning({ id: schema.cartOrderItems.id });
      this.logger.log(`adjustItems: deleted ${deleted.length} existing items for cart order ${orderId}`);

      const inserted = [];
      for (const item of items) {
        const [row] = await tx.insert(schema.cartOrderItems).values({
          cartOrderId: orderId,
          productId: item.productId,
          quantity: item.quantity,
          unitPrice: sql`${item.unitPrice}::numeric`,
          offerLabel: item.offerLabel ?? null,
        }).returning({ id: schema.cartOrderItems.id });
        inserted.push(row);
      }
      this.logger.log(`adjustItems: inserted ${inserted.length} new items for cart order ${orderId}`);

      // Update totalAmount + jsonb items on the cart order
      await tx
        .update(schema.cartOrders)
        .set({ totalAmount: sql`${totalAmount}::numeric`, items: items, updatedAt: new Date() })
        .where(eq(schema.cartOrders.id, orderId));

      await tx.insert(schema.cartOrderTimelineEvents).values({
        cartOrderId: orderId,
        eventType: 'QUANTITY_UPDATED',
        actorId: actor.id,
        actorName: actor.name,
        description: `Adjusted order items. New total ₦${totalAmount.toLocaleString('en-NG')}.`,
        metadata: { items, totalAmount },
        branchId: order.servicingBranchId,
      });

      return { success: true };
    });
  }

  // ── Initiate Call ─────────────────────────────────────────────────────
  // Mirrors orders.initiateCall: transitions to CS_ENGAGED + records MANUAL_CALL.

  /**
   * CS comment on a cart order. Mirrors `addFollowUpOrderComment` — cart orders
   * have their own timeline table, so the funnel path (`orders.addCsOrderComment`,
   * which writes `order_timeline_events` keyed on `orders.id`) cannot serve them:
   * it resolves the id against `orders` and threw NOT_FOUND for every cart order.
   */
  async addComment(
    orderId: string,
    comment: string,
    actor: SessionUser,
    effectiveBranchIds?: string[] | null,
  ) {
    await this.assertCartOrderInScope(orderId, effectiveBranchIds);

    const trimmed = comment.trim();
    if (trimmed.length === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Comment cannot be empty' });
    }
    if (trimmed.length > 2000) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Comment must be at most 2000 characters' });
    }

    const [order] = await this.db
      .select({
        id: schema.cartOrders.id,
        servicingBranchId: schema.cartOrders.servicingBranchId,
      })
      .from(schema.cartOrders)
      .where(eq(schema.cartOrders.id, orderId))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Cart order not found' });

    await withActor(this.db, actor, async (tx) => {
      await tx.insert(schema.cartOrderTimelineEvents).values({
        cartOrderId: orderId,
        eventType: 'CS_COMMENT',
        actorId: actor.id,
        actorName: actor.name,
        description: trimmed,
        branchId: order.servicingBranchId,
      });
    });

    return { success: true };
  }

  async initiateCall(orderId: string, actor: SessionUser, effectiveBranchIds?: string[] | null) {
    await this.assertCartOrderInScope(orderId, effectiveBranchIds);
    const [order] = await this.db
      .select({ id: schema.cartOrders.id, status: schema.cartOrders.status, servicingBranchId: schema.cartOrders.servicingBranchId })
      .from(schema.cartOrders)
      .where(eq(schema.cartOrders.id, orderId))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Cart order not found' });

    await withActor(this.db, actor, async (tx) => {
      // Transition to CS_ENGAGED if not already past it
      if (order.status === 'UNPROCESSED' || order.status === 'CS_ASSIGNED') {
        await tx
          .update(schema.cartOrders)
          .set({ status: 'CS_ENGAGED', updatedAt: new Date() })
          .where(eq(schema.cartOrders.id, orderId));
      }

      // Always record the manual call — even if already CS_ENGAGED.
      // The confirm gate requires at least one call log to exist.
      await tx.insert(schema.cartOrderTimelineEvents).values({
        cartOrderId: orderId,
        eventType: 'MANUAL_CALL_LOGGED',
        actorId: actor.id,
        actorName: actor.name,
        description: 'Manual call recorded.',
        metadata: { previousStatus: order.status },
        branchId: order.servicingBranchId,
      });
    });

    return { success: true, callInitiated: true, callLog: null };
  }

  // ── Pull Abandoned Carts into Cart Orders ────────────────────────────
  // Called from the queue.carts page or cron to convert abandoned carts
  // into cart_orders for CS to work.

  /**
   * Company-isolation guard for a batch of abandoned carts. `cart_abandonments`
   * has no branch column of its own — a cart's company is derived through its
   * campaign (`campaign_id -> campaigns.branch_id`), the same join the
   * abandoned-cart LIST queries scope on. Mirrors
   * `CartService::assertAbandonedCartInScope`, batched: one query for the whole
   * set, and the WHOLE pull is refused if any cart falls outside the company, so
   * a scoped caller cannot recover another company's leads into their pipeline.
   *
   * A campaignless cart has no derivable company, so a scoped caller cannot pull
   * it — matching the branchless rule in `assertEntityInScope`.
   */
  async assertCartsInScope(
    cartIds: string[],
    effectiveBranchIds: string[] | null | undefined,
  ): Promise<void> {
    if (effectiveBranchIds == null) return; // org-wide caller
    if (cartIds.length === 0) return;

    const ids = [...new Set(cartIds)];
    const rows = await this.db
      .select({
        id: schema.cartAbandonments.id,
        branchId: schema.campaigns.branchId,
      })
      .from(schema.cartAbandonments)
      .leftJoin(schema.campaigns, eq(schema.cartAbandonments.campaignId, schema.campaigns.id))
      .where(inArray(schema.cartAbandonments.id, ids));

    const scoped = new Set(effectiveBranchIds);
    const admitted = new Set(
      rows.filter((r) => r.branchId != null && scoped.has(r.branchId)).map((r) => r.id),
    );
    if (admitted.size !== ids.length) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'One or more of those carts is not in your company.',
      });
    }
  }

  async pullFromAbandonedCarts(
    cartIds: string[],
    targetBranchId: string | null,
    _actor: SessionUser,
    effectiveBranchIds?: string[] | null,
  ) {
    if (cartIds.length === 0) return { pulled: 0 };

    // Company isolation — refuse the whole batch if any cart is out of scope.
    await this.assertCartsInScope(cartIds, effectiveBranchIds);

    // Defence-in-depth: validate all IDs are strict UUIDs before interpolation
    // into raw SQL. Zod validates at the router, but we enforce here at the
    // SQL boundary to eliminate injection risk entirely.
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    for (const id of cartIds) {
      if (!UUID_RE.test(id)) throw new TRPCError({ code: 'BAD_REQUEST', message: `Invalid cart ID format: ${id}` });
    }
    if (targetBranchId && !UUID_RE.test(targetBranchId)) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid branch ID format' });
    }

    // Per-company duplicate rule DUPLICATE_RULES.cartPullGuard. A batch can span
    // companies (the auto-sync cron sweeps all due carts), so split it by the
    // rule each cart's company uses and pull each part with its own setting.
    const guardByCart = await this.pullGuardForCarts(cartIds);
    const guardKey = (id: string) => {
      const g = guardByCart.get(id)!;
      return `${g.enabled}:${g.windowDays}`;
    };
    const guardKeys = new Set(cartIds.map(guardKey));
    if (guardKeys.size > 1) {
      let pulled = 0;
      for (const key of guardKeys) {
        const res = await this.pullFromAbandonedCarts(cartIds.filter((id) => guardKey(id) === key), targetBranchId, _actor, effectiveBranchIds);
        pulled += res.pulled;
      }
      return { pulled };
    }
    const pullGuard = guardByCart.get(cartIds[0]!)!;
    // windowDays is a validated integer (1-90), safe to inline.
    const guardWindowSql = `INTERVAL '${Math.trunc(pullGuard.windowDays)} days'`;

    // Country-scoped routing: when the caller did NOT pin an explicit branch, the
    // servicing branch is resolved from currency rules — which can differ per
    // currency. A single pull batch may span currencies (e.g. an auto-pull cron
    // sweeps all due carts), so resolving ONE branch from the first cart would
    // misroute the rest. Split the batch by currency and process each group with
    // its own resolved branch. (When targetBranchId IS set, the caller chose the
    // branch explicitly — no per-currency split needed.)
    if (!targetBranchId && cartIds.length > 1) {
      const idListForGroup = uuidListLiteral(cartIds, 'cartIds');
      const rows = await this.pg.unsafe<Array<{ id: string; currency_code: string | null }>>(`
        SELECT ca.id, ca.currency_code FROM cart_abandonments ca
        WHERE ca.id IN (${idListForGroup})
      `);
      const byCurrency = new Map<string, string[]>();
      for (const id of cartIds) {
        // Treat NULL currency as NGN so legacy carts match the NGN default rule.
        const cc = (rows.find((r) => r.id === id)?.currency_code ?? 'NGN').toUpperCase();
        const list = byCurrency.get(cc) ?? [];
        list.push(id);
        byCurrency.set(cc, list);
      }
      if (byCurrency.size > 1) {
        let pulled = 0;
        for (const group of byCurrency.values()) {
          const res = await this.pullFromAbandonedCarts(group, null, _actor);
          pulled += res.pulled;
        }
        return { pulled };
      }
      // Single currency in the batch — fall through to the normal single-resolve path.
    }

    // ── 1. Resolve routing BEFORE the transaction (read-only, can use Drizzle) ──
    let resolvedBranchId = targetBranchId;
    let resolvedRuleId: string | null = null;
    let resolvedTeamId: string | null = null;
    if (!resolvedBranchId) {
      // Look up the first cart's campaign branch + currency to seed routing. After
      // the split above, every cart in this batch shares one currency, so the
      // first cart's currency is representative. Currency (stamped at intake on
      // cart_abandonments, mig 0338) drives country-scoped routing; NULL is
      // treated as NGN so legacy carts match the NGN default rule.
      const idList = uuidListLiteral(cartIds, 'cartIds');
      const [firstCart] = await this.pg.unsafe<Array<{ campaign_id: string | null; currency_code: string | null }>>(`
        SELECT ca.campaign_id, ca.currency_code FROM cart_abandonments ca
        WHERE ca.id IN (${idList}) AND ca.campaign_id IS NOT NULL
        LIMIT 1
      `);
      let campaignBranchId: string | null = null;
      if (firstCart?.campaign_id) {
        const [camp] = await this.db
          .select({ branchId: schema.campaigns.branchId })
          .from(schema.campaigns)
          .where(eq(schema.campaigns.id, firstCart.campaign_id))
          .limit(1);
        campaignBranchId = camp?.branchId ?? null;
      }
      const routing = await this.resolveRoutingBranch(campaignBranchId, firstCart?.currency_code ?? 'NGN');
      if (routing) {
        resolvedBranchId = routing.branchId;
        resolvedRuleId = routing.ruleId;
        resolvedTeamId = routing.teamId;
      }
    }
    // Validate DB-sourced IDs before interpolation (defence-in-depth).
    const assertUuid = (v: string | null, label: string) => {
      if (v && !UUID_RE.test(v)) throw new Error(`${label} is not a valid UUID: ${v}`);
    };
    assertUuid(resolvedBranchId, 'resolvedBranchId');
    assertUuid(resolvedRuleId, 'resolvedRuleId');
    assertUuid(resolvedTeamId, 'resolvedTeamId');

    const branchLiteral = resolvedBranchId ? `'${resolvedBranchId}'` : 'NULL';
    const ruleLiteral = resolvedRuleId ? `'${resolvedRuleId}'` : 'NULL';
    const teamLiteral = resolvedTeamId ? `'${resolvedTeamId}'` : 'NULL';
    const safeIdList = uuidListLiteral(cartIds, 'cartIds');

    // ── 2. Standalone pg.unsafe() calls (simple protocol) ──────────────
    // pg.begin() uses extended protocol internally which triggers the
    // "column valid_from does not exist" error even with UPDATE-only triggers.
    // Standalone pg.unsafe() calls stay on simple protocol and work reliably.
    // The NOT IN / NOT EXISTS guards on each step prevent duplicates if a
    // partial failure leaves orphaned rows — the next cron run completes them.

    // Every write below goes through unsafeWithActor: the audit actor (the user for a
    // manual pull, SYSTEM_ACTOR_ID for the cron) is set transaction-local inside the
    // same simple-protocol query as the write, so it never leaks onto the pooled
    // connection (see common/db/unsafe-with-actor.ts).
    const pullActor = { id: _actor.id };

    // Step A: Insert cart_orders from eligible abandoned carts
    this.logger.log(`[pull] Step A: starting INSERT for ${cartIds.length} cart(s), branch=${branchLiteral}, rule=${ruleLiteral}`);
    // Live orders a cart in this batch could duplicate — matched in memory below by
    // phone hash OR last ${PHONE_TAIL_DIGITS} raw digits (same phone typed "803…" vs
    // "0803…" hashes differently). Same definition as cartRealOrderMatchesQuery.
    const tailSql = (col: string) => `right(regexp_replace(coalesce(${col}, ''), '\\D', '', 'g'), ${PHONE_TAIL_DIGITS})`;
    const recentOrdersCte = `
      ro AS MATERIALIZED (
        SELECT o.id, o.created_at, o.cart_id, o.customer_phone_hash, ${tailSql('o.customer_phone')} AS p_tail
        FROM orders o
        WHERE o.deleted_at IS NULL
          AND o.status NOT IN ('DELETED', 'CANCELLED')
          AND o.created_at >= (SELECT min(created_at) FROM cart_abandonments WHERE id IN (${safeIdList})) - ${guardWindowSql}
      )`;
    const caTail = tailSql('ca.customer_phone');
    const samePhone = (alias: string) =>
      `(${alias}.customer_phone_hash = ca.customer_phone_hash OR (length(${caTail}) = ${PHONE_TAIL_DIGITS} AND ${alias}.p_tail = ${caTail}))`;

    // Skip carts whose customer already ordered the same product inside the window
    // (orders, cart orders, follow-ups). Empty when the company switched the pull
    // guard off. The same-session guards (this cart became a real order: cart_id
    // link or same phone within the session) are NOT a duplicate rule but the
    // cart's own order, so they always apply, as do idempotency, one cart order
    // per session and twin-in-batch.
    const orderDedupGuardSql = pullGuard.enabled ? `
        -- Dedup: skip if order already exists for same customer + product inside the
        -- window, across orders, cart_orders, and follow_up_orders.
        AND NOT EXISTS (
          SELECT 1
          FROM orders o
          JOIN order_items oi ON oi.order_id = o.id
          WHERE o.customer_phone_hash = ca.customer_phone_hash
            AND oi.product_id = ca.product_id
            AND o.deleted_at IS NULL
            AND o.status NOT IN ('DELETED', 'CANCELLED')
            AND o.created_at >= (ca.created_at - ${guardWindowSql})
        )
        AND NOT EXISTS (
          SELECT 1
          FROM cart_orders co2
          JOIN cart_order_items coi ON coi.cart_order_id = co2.id
          WHERE co2.customer_phone_hash = ca.customer_phone_hash
            AND coi.product_id = ca.product_id
            AND co2.deleted_at IS NULL
            AND co2.status NOT IN ('DELETED', 'CANCELLED')
            AND co2.created_at >= (ca.created_at - ${guardWindowSql})
        )
        AND NOT EXISTS (
          SELECT 1
          FROM follow_up_orders fu
          JOIN follow_up_order_items fui ON fui.follow_up_order_id = fu.id
          WHERE fu.customer_phone_hash = ca.customer_phone_hash
            AND fui.product_id = ca.product_id
            AND fu.deleted_at IS NULL
            AND fu.status NOT IN ('DELETED', 'CANCELLED')
            AND fu.created_at >= (ca.created_at - ${guardWindowSql})
        )
        -- Same raw phone + same product inside the window (hash drift version of the first guard).
        AND NOT EXISTS (
          SELECT 1 FROM ro JOIN order_items oi ON oi.order_id = ro.id
          WHERE length(${caTail}) = ${PHONE_TAIL_DIGITS} AND ro.p_tail = ${caTail}
            AND oi.product_id = ca.product_id
            AND ro.created_at >= ca.created_at - ${guardWindowSql}
        )
    ` : '';

    const inserted = await unsafeWithActor<{ id: string; source_cart_id: string }>(this.pg, pullActor, `
      WITH ${recentOrdersCte}
      INSERT INTO cart_orders (
        id, source_cart_id, campaign_id, media_buyer_id, status,
        customer_name, customer_phone_hash, customer_phone,
        customer_address, delivery_address, total_amount,
        delivery_notes, delivery_state, customer_gender,
        preferred_delivery_date, payment_method, customer_email,
        order_source, branch_id, servicing_branch_id, routing_rule_id, routing_team_id,
        currency_code, custom_fields
      )
      SELECT
        -- A cart saved without an MB (backup form, older edge builds) is credited
        -- to its campaign's MB. An MB on the cart always wins.
        uuidv7(), ca.id, ca.campaign_id, COALESCE(ca.media_buyer_id, camp.media_buyer_id),
        'UNPROCESSED', ca.customer_name, ca.customer_phone_hash, ca.customer_phone,
        ca.customer_address, ca.delivery_address, 0,
        ca.delivery_notes, ca.delivery_state, ca.customer_gender,
        ca.preferred_delivery_date, ca.payment_method, ca.customer_email,
        'online', camp.branch_id, ${branchLiteral}, ${ruleLiteral}, ${teamLiteral},
        COALESCE(ca.currency_code, 'NGN'), ca.custom_field_values
      FROM cart_abandonments ca
      LEFT JOIN campaigns camp ON camp.id = ca.campaign_id
      LEFT JOIN products p ON p.id = ca.product_id
      WHERE ca.id IN (${safeIdList})
        AND ca.status IN ('PENDING', 'ABANDONED')
        AND ca.product_id IS NOT NULL
        AND (ca.customer_phone IS NOT NULL OR ca.customer_phone_hash IS NOT NULL)
        -- NOT EXISTS, never NOT IN: external-form cart orders have no source cart
        -- (source_cart_id NULL), and one NULL makes NOT IN match nothing.
        AND NOT EXISTS (SELECT 1 FROM cart_orders pulled WHERE pulled.source_cart_id = ca.id)
        ${orderDedupGuardSql}
        -- A live order carries this cart's id (orders.cart_id).
        AND NOT EXISTS (
          SELECT 1 FROM ro WHERE ro.cart_id = ca.id AND ro.created_at >= ca.created_at - ${CART_SESSION_WINDOW_SQL}
        )
        -- Same phone (hash or raw digits) ordered anything in this cart's session:
        -- the customer switched product before submitting.
        AND NOT EXISTS (
          SELECT 1 FROM ro WHERE ${samePhone('ro')} AND ro.created_at >= ca.created_at - ${CART_SESSION_WINDOW_SQL}
        )
        -- One cart order per customer per session: skip if they already have a live
        -- cart order from this session (any product) ...
        AND NOT EXISTS (
          SELECT 1 FROM cart_orders co3
          WHERE co3.customer_phone_hash = ca.customer_phone_hash
            AND co3.deleted_at IS NULL
            AND co3.status NOT IN ('DELETED', 'CANCELLED')
            AND co3.created_at >= ca.created_at - ${CART_SESSION_WINDOW_SQL}
        )
        -- ... or a newer cart for the same phone is in this same batch (NOT EXISTS
        -- cannot see rows inserted by this statement, which produced twin cart orders).
        AND NOT EXISTS (
          SELECT 1 FROM cart_abandonments ca3
          WHERE ca3.id IN (${safeIdList})
            AND ca3.id > ca.id
            AND ca3.customer_phone_hash = ca.customer_phone_hash
            AND ca3.product_id IS NOT NULL
            AND ca3.status IN ('PENDING', 'ABANDONED')
        )
      RETURNING id, source_cart_id
    `);

    this.logger.log(`[pull] Step A: inserted ${inserted.length} cart orders`);

    // ── Tag skipped carts with the reason ────────────────────────────
    // Carts that were in the input but NOT inserted were blocked by one
    // of the dedup guards. Tag each with the specific reason + FK to
    // the duplicate so CS can see why recovery was blocked.
    const insertedSourceIds = new Set(inserted.map((r) => r.source_cart_id));
    const skippedIds = cartIds.filter((id) => !insertedSourceIds.has(id));
    if (skippedIds.length > 0) {
      const skippedIdList = uuidListLiteral(skippedIds, 'skippedIds');
      if (pullGuard.enabled) {
        // Tag: duplicate in orders table
        await unsafeWithActor(this.pg, pullActor, `
          UPDATE cart_abandonments ca
          SET skip_reason = 'DUPLICATE_ORDER',
              duplicate_of_order_id = sub.order_id,
              skip_tagged_at = now()
          FROM (
            SELECT DISTINCT ON (ca2.id) ca2.id AS cart_id, o.id AS order_id
            FROM cart_abandonments ca2
            JOIN orders o ON o.customer_phone_hash = ca2.customer_phone_hash
              AND o.deleted_at IS NULL
              AND o.status NOT IN ('DELETED', 'CANCELLED')
              AND o.created_at >= (ca2.created_at - ${guardWindowSql})
            JOIN order_items oi ON oi.order_id = o.id AND oi.product_id = ca2.product_id
            WHERE ca2.id IN (${skippedIdList})
              AND ca2.skip_reason IS NULL
            ORDER BY ca2.id, o.created_at DESC
          ) sub
          WHERE ca.id = sub.cart_id
        `).catch((e) => this.logger.warn(`[pull] skip-tag orders failed: ${e instanceof Error ? e.message : e}`));

        // Tag: duplicate in cart_orders table
        await unsafeWithActor(this.pg, pullActor, `
          UPDATE cart_abandonments ca
          SET skip_reason = 'DUPLICATE_CART_ORDER',
              duplicate_of_cart_order_id = sub.co_id,
              skip_tagged_at = now()
          FROM (
            SELECT DISTINCT ON (ca2.id) ca2.id AS cart_id, co2.id AS co_id
            FROM cart_abandonments ca2
            JOIN cart_orders co2 ON co2.customer_phone_hash = ca2.customer_phone_hash
              AND co2.deleted_at IS NULL
              AND co2.status NOT IN ('DELETED', 'CANCELLED')
              AND co2.created_at >= (ca2.created_at - ${guardWindowSql})
            JOIN cart_order_items coi ON coi.cart_order_id = co2.id AND coi.product_id = ca2.product_id
            WHERE ca2.id IN (${skippedIdList})
              AND ca2.skip_reason IS NULL
            ORDER BY ca2.id, co2.created_at DESC
          ) sub
          WHERE ca.id = sub.cart_id
        `).catch((e) => this.logger.warn(`[pull] skip-tag cart_orders failed: ${e instanceof Error ? e.message : e}`));

        // Tag: duplicate in follow_up_orders table
        await unsafeWithActor(this.pg, pullActor, `
          UPDATE cart_abandonments ca
          SET skip_reason = 'DUPLICATE_FOLLOW_UP',
              duplicate_of_follow_up_order_id = sub.fu_id,
              skip_tagged_at = now()
          FROM (
            SELECT DISTINCT ON (ca2.id) ca2.id AS cart_id, fu.id AS fu_id
            FROM cart_abandonments ca2
            JOIN follow_up_orders fu ON fu.customer_phone_hash = ca2.customer_phone_hash
              AND fu.deleted_at IS NULL
              AND fu.status NOT IN ('DELETED', 'CANCELLED')
              AND fu.created_at >= (ca2.created_at - ${guardWindowSql})
            JOIN follow_up_order_items fui ON fui.follow_up_order_id = fu.id AND fui.product_id = ca2.product_id
            WHERE ca2.id IN (${skippedIdList})
              AND ca2.skip_reason IS NULL
            ORDER BY ca2.id, fu.created_at DESC
          ) sub
          WHERE ca.id = sub.cart_id
        `).catch((e) => this.logger.warn(`[pull] skip-tag follow_up_orders failed: ${e instanceof Error ? e.message : e}`));
      }

      // Tag: already pulled (source_cart_id exists in cart_orders)
      await unsafeWithActor(this.pg, pullActor, `
        UPDATE cart_abandonments ca
        SET skip_reason = 'ALREADY_PULLED',
            duplicate_of_cart_order_id = sub.co_id,
            skip_tagged_at = now()
        FROM (
          SELECT ca2.id AS cart_id, co2.id AS co_id
          FROM cart_abandonments ca2
          JOIN cart_orders co2 ON co2.source_cart_id = ca2.id
          WHERE ca2.id IN (${skippedIdList})
            AND ca2.skip_reason IS NULL
        ) sub
        WHERE ca.id = sub.cart_id
      `).catch((e) => this.logger.warn(`[pull] skip-tag already-pulled failed: ${e instanceof Error ? e.message : e}`));

      // Tag: real order by the wider match (cart_id link, raw-phone match, same
      // session). Every skipped cart must get a reason, or runAutoSync re-tries it
      // on every tick.
      await unsafeWithActor(this.pg, pullActor, `
        WITH ${recentOrdersCte}
        UPDATE cart_abandonments ca
        SET skip_reason = 'DUPLICATE_ORDER',
            duplicate_of_order_id = sub.order_id,
            skip_tagged_at = now()
        FROM (
          SELECT DISTINCT ON (ca.id) ca.id AS cart_id, ro.id AS order_id
          FROM cart_abandonments ca
          JOIN ro ON (ro.cart_id = ca.id AND ro.created_at >= ca.created_at - ${CART_SESSION_WINDOW_SQL})
                  OR (${samePhone('ro')} AND ro.created_at >= ca.created_at - ${CART_SESSION_WINDOW_SQL})
                  ${pullGuard.enabled ? `OR (length(${caTail}) = ${PHONE_TAIL_DIGITS} AND ro.p_tail = ${caTail}
                      AND ro.created_at >= ca.created_at - ${guardWindowSql}
                      AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = ro.id AND oi.product_id = ca.product_id))` : ''}
          WHERE ca.id IN (${skippedIdList})
            AND ca.skip_reason IS NULL
          ORDER BY ca.id, (ro.cart_id = ca.id) DESC, ro.created_at DESC
        ) sub
        WHERE ca.id = sub.cart_id
      `).catch((e) => this.logger.warn(`[pull] skip-tag wider order match failed: ${e instanceof Error ? e.message : e}`));
    

      // Tag: customer already has a live cart order from this session (any product,
      // including one inserted by this batch).
      await unsafeWithActor(this.pg, pullActor, `
        UPDATE cart_abandonments ca
        SET skip_reason = 'DUPLICATE_CART_ORDER',
            duplicate_of_cart_order_id = sub.co_id,
            skip_tagged_at = now()
        FROM (
          SELECT DISTINCT ON (ca2.id) ca2.id AS cart_id, co2.id AS co_id
          FROM cart_abandonments ca2
          JOIN cart_orders co2 ON co2.customer_phone_hash = ca2.customer_phone_hash
            AND co2.deleted_at IS NULL
            AND co2.status NOT IN ('DELETED', 'CANCELLED')
            AND co2.created_at >= ca2.created_at - ${CART_SESSION_WINDOW_SQL}
          WHERE ca2.id IN (${skippedIdList})
            AND ca2.skip_reason IS NULL
          ORDER BY ca2.id, co2.created_at DESC
        ) sub
        WHERE ca.id = sub.cart_id
      `).catch((e) => this.logger.warn(`[pull] skip-tag session cart order failed: ${e instanceof Error ? e.message : e}`));

      this.logger.log(`[pull] Tagged ${skippedIds.length} skipped cart(s) with skip reasons`);
    }

    if (inserted.length === 0) return { pulled: 0 };

    const sourceIdList = uuidListLiteral(inserted.map((r) => r.source_cart_id), 'inserted.source_cart_id');

    // Step B: Create cart_order_items from product catalog.
    // INNER JOIN products to skip carts whose product was deleted — a dangling
    // product_id FK would cause the entire batch INSERT to fail, leaving all
    // cart orders in the batch without items.
    //
    // PRICE RESOLUTION — must mirror the catalog's own precedence, which lives in
    // `products.service.ts::loadActiveOfferTemplatesByProductIds`:
    //   1. offer_group_items  (newest system; takes precedence when present)
    //   2. offer_templates    (legacy tiers)
    //   3. products.offers    (jsonb column; older still)
    //   4. products.base_sale_price
    // Non-NGN carts read only their own currency prices (see cart-line-price.ts).
    // Within 1-3 we match the cart's `offer_label` first, then fall back to the
    // cheapest ACTIVE tier for the product so a cart abandoned BEFORE the customer
    // picked a tier still prices at a real number.
    //
    // This previously read ONLY `products.offers` then `base_sale_price`, and
    // bottomed out at a literal 0. Products priced through offer_group_items (the
    // current system) have an empty `offers` jsonb, so every cart abandonment for
    // them booked at ₦0 and flowed through CS -> delivery -> remittance as a free
    // order.
    //
    // `cart_order_items.unit_price` is NOT NULL, so an unpriced line cannot be
    // parked as NULL — that would abort the whole batch INSERT and leave every
    // cart order in it without items. Instead the WHERE clause skips carts whose
    // price resolves to nothing: no line is written, `backfillMissingCartOrderItems`
    // reports the shortfall, and the cart is retried on the next pull once the
    // catalog is priced. Financial Truth: refuse to invent a number, but never at
    // the cost of dropping the rest of the batch.
    let items: Array<{ id: string }> = [];
    try {
      items = await unsafeWithActor<{ id: string }>(this.pg, pullActor, `
        INSERT INTO cart_order_items (
          id, cart_order_id, product_id, quantity, unit_price, offer_label
        )
        SELECT
          uuidv7(),
          co.id,
          ca.product_id,
          COALESCE(ca.quantity, 1),
          ${CART_LINE_PRICE_SQL},
          ca.offer_label
        FROM cart_orders co
        JOIN cart_abandonments ca ON ca.id = co.source_cart_id
        JOIN products p ON p.id = ca.product_id
        WHERE co.source_cart_id IN (${sourceIdList})
          AND NOT EXISTS (
            SELECT 1 FROM cart_order_items coi WHERE coi.cart_order_id = co.id
          )
          -- Skip carts with no resolvable price rather than booking them free.
          -- Mirrors the COALESCE chain above; NULL here means every source came
          -- up empty, so the cart waits for the catalog to be priced.
          AND ${CART_LINE_PRICE_SQL} IS NOT NULL
        RETURNING id
      `);
      this.logger.log(`[pull] Step B: created ${items.length} line items`);
    } catch (err) {
      this.logger.error(
        `[pull] Step B failed after inserting ${inserted.length} cart order(s) — will repair via backfill: ${
          err instanceof Error ? err.message : err
        }`,
      );
    }

    // If Step B under-delivered (failure or INNER JOIN skips), repair immediately
    // so Cart Orders never sits with Product/Amount blank until the next API restart.
    if (items.length < inserted.length) {
      const repaired = await this.backfillMissingCartOrderItems().catch((err) => {
        this.logger.error(`[pull] Immediate item repair failed: ${err instanceof Error ? err.message : err}`);
        return 0;
      });
      this.logger.warn(
        `[pull] Step B created ${items.length}/${inserted.length} items; backfill repaired ${repaired}`,
      );
    }

    // Step C: Update total_amount from line items
    try {
      await unsafeWithActor(this.pg, pullActor, `
        UPDATE cart_orders co
        SET total_amount = sub.line_total, updated_at = now()
        FROM (
          SELECT coi.cart_order_id, SUM(coi.unit_price * coi.quantity) AS line_total
          FROM cart_order_items coi
          WHERE coi.cart_order_id IN (
            SELECT id FROM cart_orders WHERE source_cart_id IN (${sourceIdList})
          )
          GROUP BY coi.cart_order_id
        ) sub
        WHERE co.id = sub.cart_order_id
          AND (co.total_amount IS NULL OR co.total_amount = 0)
      `);
      this.logger.log(`[pull] Step C: updated totals`);
    } catch (err) {
      this.logger.error(`[pull] Step C failed: ${err instanceof Error ? err.message : err}`);
    }

    // Step D: Create timeline events
    try {
      await unsafeWithActor(this.pg, pullActor, `
        INSERT INTO cart_order_timeline_events (
          id, cart_order_id, event_type, actor_name, description, metadata, branch_id
        )
        SELECT
          uuidv7(),
          co.id,
          'ORDER_RECEIVED',
          'System',
          'Cart order created from abandoned cart.',
          jsonb_build_object('sourceCartId', co.source_cart_id),
          co.servicing_branch_id
        FROM cart_orders co
        WHERE co.source_cart_id IN (${sourceIdList})
          AND NOT EXISTS (
            SELECT 1 FROM cart_order_timeline_events cte WHERE cte.cart_order_id = co.id
          )
      `);
      this.logger.log(`[pull] Step D: created timeline events`);
    } catch (err) {
      this.logger.error(`[pull] Step D failed: ${err instanceof Error ? err.message : err}`);
    }

    this.logger.log(`pullFromAbandonedCarts: pulled ${inserted.length} of ${cartIds.length} requested`);
    return { pulled: inserted.length };
  }

  // ══════════════════════════════════════════════════════════════════════
  // Cart Order Routing Rules — CRUD + route resolution + auto-pull cron
  // ══════════════════════════════════════════════════════════════════════

  async listRoutingRules(enabledOnly?: boolean) {
    const conditions: Parameters<typeof and>[0][] = [];
    if (enabledOnly) conditions.push(eq(schema.cartOrderRoutingRules.enabled, true));

    const rules = await this.db
      .select({
        id: schema.cartOrderRoutingRules.id,
        name: schema.cartOrderRoutingRules.name,
        sourceBranchId: schema.cartOrderRoutingRules.sourceBranchId,
        targetBranchId: schema.cartOrderRoutingRules.targetBranchId,
        teamId: schema.cartOrderRoutingRules.teamId,
        currencyCode: schema.cartOrderRoutingRules.currencyCode,
        priority: schema.cartOrderRoutingRules.priority,
        enabled: schema.cartOrderRoutingRules.enabled,
        createdAt: schema.cartOrderRoutingRules.createdAt,
        updatedAt: schema.cartOrderRoutingRules.updatedAt,
      })
      .from(schema.cartOrderRoutingRules)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(schema.cartOrderRoutingRules.priority), asc(schema.cartOrderRoutingRules.createdAt));

    // Enrich with branch names
    const branchIds = [...new Set([
      ...rules.map((r) => r.sourceBranchId).filter(Boolean),
      ...rules.map((r) => r.targetBranchId).filter(Boolean),
    ])] as string[];

    const branchMap = new Map<string, string>();
    if (branchIds.length > 0) {
      const rows = await this.db
        .select({ id: schema.branches.id, name: schema.branches.name })
        .from(schema.branches)
        .where(inArray(schema.branches.id, branchIds));
      for (const r of rows) branchMap.set(r.id, r.name);
    }

    return rules.map((r) => ({
      ...r,
      sourceBranchName: r.sourceBranchId ? branchMap.get(r.sourceBranchId) ?? null : null,
      targetBranchName: r.targetBranchId ? branchMap.get(r.targetBranchId) ?? null : null,
    }));
  }

  async createRoutingRule(actor: SessionUser, input: CreateCartOrderRoutingRuleInput) {
    const [rule] = await withActor(this.db, actor, async (tx) => {
      return tx
        .insert(schema.cartOrderRoutingRules)
        .values({
          name: input.name,
          sourceBranchId: input.sourceBranchId ?? null,
          targetBranchId: input.targetBranchId ?? null,
          teamId: input.teamId ?? null,
          currencyCode: input.currencyCode ?? null,
          priority: input.priority ?? 0,
          enabled: input.enabled ?? true,
        })
        .returning();
    });
    return rule;
  }

  async updateRoutingRule(actor: SessionUser, input: UpdateCartOrderRoutingRuleInput) {
    const updateFields: Record<string, unknown> = { updatedAt: new Date() };
    if (input.name !== undefined) updateFields['name'] = input.name;
    if (input.sourceBranchId !== undefined) updateFields['sourceBranchId'] = input.sourceBranchId;
    if (input.targetBranchId !== undefined) updateFields['targetBranchId'] = input.targetBranchId;
    if (input.teamId !== undefined) updateFields['teamId'] = input.teamId;
    if (input.currencyCode !== undefined) updateFields['currencyCode'] = input.currencyCode;
    if (input.priority !== undefined) updateFields['priority'] = input.priority;
    if (input.enabled !== undefined) updateFields['enabled'] = input.enabled;

    const [updated] = await withActor(this.db, actor, async (tx) => {
      return tx
        .update(schema.cartOrderRoutingRules)
        .set(updateFields)
        .where(eq(schema.cartOrderRoutingRules.id, input.ruleId))
        .returning();
    });
    if (!updated) throw new TRPCError({ code: 'NOT_FOUND', message: 'Routing rule not found' });
    return updated;
  }

  async deleteRoutingRule(actor: SessionUser, ruleId: string) {
    const [deleted] = await withActor(this.db, actor, async (tx) => {
      return tx
        .delete(schema.cartOrderRoutingRules)
        .where(eq(schema.cartOrderRoutingRules.id, ruleId))
        .returning({ id: schema.cartOrderRoutingRules.id });
    });
    if (!deleted) throw new TRPCError({ code: 'NOT_FOUND', message: 'Routing rule not found' });
    return { success: true };
  }

  /**
   * Resolve the target servicing branch for a cart by evaluating routing rules.
   * Rules are evaluated in priority order (highest first). First match wins.
   * If no rule matches, returns null (caller decides fallback).
   */
  async resolveRoutingBranch(
    campaignBranchId: string | null,
    currencyCode?: string | null,
  ): Promise<{ branchId: string; ruleId: string; ruleName: string; teamId: string | null } | null> {
    // Multi-country precedence: a currency-specific rule wins over the NULL
    // catch-all (mirrors CsOrderRoutingService). We fetch enabled rules ordered
    // so that, at equal priority, a rule whose currency_code is set sorts before
    // a NULL one — then the first rule that also passes the source-branch +
    // currency filters wins.
    //
    // A cart with no currency is treated as NGN (the base currency), so legacy
    // carts (captured before mig 0338, currency_code NULL) still match the
    // NGN-scoped default rule instead of falling through to no rule.
    const cc = (currencyCode || 'NGN').toUpperCase();
    const rules = await this.db
      .select()
      .from(schema.cartOrderRoutingRules)
      .where(eq(schema.cartOrderRoutingRules.enabled, true))
      .orderBy(
        // currency-specific first, then priority, then oldest
        sql`(${schema.cartOrderRoutingRules.currencyCode} IS NOT NULL) DESC`,
        desc(schema.cartOrderRoutingRules.priority),
        asc(schema.cartOrderRoutingRules.createdAt),
      );

    if (rules.length === 0) return null;

    // COMPANY BOUNDARY — resolve the cart's own company once, so a rule can
    // never route it into a different one. A NULL sourceBranchId means "any
    // branch in MY company", not "any branch anywhere": without this, one
    // company's catch-all rule claimed another company's carts, exactly as
    // follow-up rules did before they were scoped.
    let cartGroupId: string | null = null;
    if (campaignBranchId) {
      const [row] = await this.db
        .select({ groupId: schema.branches.groupId })
        .from(schema.branches)
        .where(eq(schema.branches.id, campaignBranchId))
        .limit(1);
      cartGroupId = row?.groupId ?? null;
    }

    const ruleBranchGroup = new Map<string, string | null>();
    const groupOfBranch = async (branchId: string): Promise<string | null> => {
      if (ruleBranchGroup.has(branchId)) return ruleBranchGroup.get(branchId) ?? null;
      const [row] = await this.db
        .select({ groupId: schema.branches.groupId })
        .from(schema.branches)
        .where(eq(schema.branches.id, branchId))
        .limit(1);
      const g = row?.groupId ?? null;
      ruleBranchGroup.set(branchId, g);
      return g;
    };

    for (const rule of rules) {
      // sourceBranchId filter: if set, only match carts from this marketing branch
      if (rule.sourceBranchId && rule.sourceBranchId !== campaignBranchId) continue;
      // sourceBranchId=null matches any branch WITHIN the cart's own company.

      // Never let a rule pull a cart across a company line. Anchored on the
      // rule's own branch (target preferred, source as fallback).
      const ruleAnchor = rule.targetBranchId ?? rule.sourceBranchId;
      if (ruleAnchor) {
        const ruleGroupId = await groupOfBranch(ruleAnchor);
        if (ruleGroupId !== cartGroupId) continue;
      } else if (cartGroupId === null) {
        // Fully-unanchored rule (both branches NULL) and a cart we cannot place
        // in a company. Nothing proves they belong together, so fail closed
        // rather than round-robin the cart into an arbitrary company.
        continue;
      }

      // currencyCode filter: a rule scoped to a currency only matches carts of
      // that currency. A NULL rule matches any currency (catch-all). Because of
      // the ORDER BY above, a matching currency-specific rule is seen first.
      if (rule.currencyCode && rule.currencyCode.toUpperCase() !== cc) continue;

      if (rule.targetBranchId) {
        return { branchId: rule.targetBranchId, ruleId: rule.id, ruleName: rule.name, teamId: rule.teamId };
      }

      // targetBranchId=null → round-robin across active CS branches WITHIN the
      // cart's own company. Round-robin must NEVER deal across a company line:
      // unconstrained, this handed one company's carts to another company's
      // closers (the same bug follow-up routing had before `withinBranchId`).
      //
      // The anchor is the CART's branch, never the rule's target — the cart's
      // company is the boundary, and a rule cannot widen it. If we cannot place
      // the cart in a company, we refuse to distribute it at all: an unrouted
      // cart is a visible backlog, a misrouted one is a silent data leak.
      const rrAnchor = campaignBranchId ?? rule.sourceBranchId ?? null;
      if (!rrAnchor) {
        this.logger.warn(
          `[routing] rule "${rule.name}" wants round-robin but the cart has no branch to anchor a company; leaving unrouted rather than dealing org-wide`,
        );
        return null;
      }
      const activeBranches = await this.getActiveCsBranchIds(rrAnchor);
      if (activeBranches.length === 0) return null;

      // No target: the cart stays on its own form branch (like a funnel order).
      // Round-robin is only the fallback for a form branch with no CS, because
      // it cannot see a branch's country (2B21 Nigerian carts went abroad).
      let offset = 0;
      if (!campaignBranchId || !activeBranches.includes(campaignBranchId)) {
        const todayCount = await this.db
          .select({ c: count() })
          .from(schema.cartOrders)
          .where(gte(schema.cartOrders.createdAt, nigeriaDayStart(new Date().toISOString().slice(0, 10))));
        offset = Number(todayCount[0]?.c ?? 0);
      }
      const branchId = noTargetServicingBranch(campaignBranchId, activeBranches, offset);
      if (!branchId) return null;
      return { branchId, ruleId: rule.id, ruleName: rule.name, teamId: rule.teamId };
    }

    return null;
  }

  /**
   * Returns branch IDs that have an active CS department, confined to
   * `withinBranchId`'s company.
   *
   * The company filter is REQUIRED, not optional. This previously defaulted to
   * "every active CS branch org-wide", and cart round-robin called it that way —
   * which dealt one company's carts out to another company's closers. Callers
   * that cannot name a company must not distribute work at all, so there is no
   * unscoped overload: pass a branch, or don't call this.
   */
  private async getActiveCsBranchIds(withinBranchId: string): Promise<string[]> {
    const rows = await this.db
      .select({ branchId: schema.branchDepartments.branchId })
      .from(schema.branchDepartments)
      .innerJoin(schema.branches, eq(schema.branches.id, schema.branchDepartments.branchId))
      .where(and(
        eq(schema.branchDepartments.department, 'CS'),
        eq(schema.branchDepartments.status, 'ACTIVE'),
        eq(schema.branches.status, 'ACTIVE'),
        sql`(${schema.branches.groupId} IS NULL OR ${schema.branches.groupId} IN (SELECT id FROM branch_groups WHERE status = 'ACTIVE'))`,
        sql`${schema.branches.groupId} IS NOT DISTINCT FROM (SELECT group_id FROM branches WHERE id = ${withinBranchId}::uuid)`,
      ));
    return rows.map((r) => r.branchId);
  }

  async listActiveCsBranches(effectiveBranchIds?: string[] | null): Promise<Array<{ id: string; name: string }>> {
    const conditions = [
      eq(schema.branchDepartments.department, 'CS'),
      eq(schema.branchDepartments.status, 'ACTIVE'),
      eq(schema.branches.status, 'ACTIVE'),
      sql`(${schema.branches.groupId} IS NULL OR ${schema.branches.groupId} IN (SELECT id FROM branch_groups WHERE status = 'ACTIVE'))`,
    ];
    const bCond = branchScopeCondition(schema.branches.id, null, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    return this.db
      .select({ id: schema.branches.id, name: schema.branches.name })
      .from(schema.branchDepartments)
      .innerJoin(schema.branches, eq(schema.branches.id, schema.branchDepartments.branchId))
      .where(and(...conditions));
  }

  // ── Auto-Pull (called from cart.service.ts abandon cron) ─────────────
  // No standalone cron here — the abandoned-cart cron in CartService
  // marks PENDING→ABANDONED (5-min idle) then calls runAutoSync so
  // there is a single pull path with routing rules.
  // Phone-only carts (product_id NULL) stay on Cart Abandonment until a
  // product is captured on a later progressive save.

  async runAutoSync(triggeredBy: 'cron' | 'manual', actorId?: string) {
    const startedAt = new Date();

    // Find all ABANDONED carts not yet pulled into cart_orders.
    // "Not yet pulled" is NOT EXISTS, never `NOT IN (SELECT source_cart_id ...)`:
    // external-form cart orders have no source cart (source_cart_id NULL), and a
    // single NULL makes NOT IN match nothing. That stopped every cart pull from
    // Dec 14 2026 ~14:40 Lagos until this fix (no sync log is written on 0 found).
    // Ordered by company so each pull batch below holds carts from ONE company.
    // pullFromAbandonedCarts seeds routing from the FIRST cart in the batch and
    // applies it to every cart in it, so a batch spanning two companies routed
    // all of them into whichever company happened to sort first.
    const carts = await this.pg.unsafe<Array<{ id: string; group_id: string | null }>>(`
      SELECT ca.id, b.group_id
      FROM cart_abandonments ca
      LEFT JOIN campaigns c ON c.id = ca.campaign_id
      LEFT JOIN branches b ON b.id = c.branch_id
      WHERE ca.status = 'ABANDONED'
        AND ca.product_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM cart_orders pulled WHERE pulled.source_cart_id = ca.id)
        AND ca.skip_reason IS NULL
        -- Properly filled forms become ORDERS, not cart orders (see
        -- unsubmitted-form.ts): hold them back while the converter handles them;
        -- anything it could not convert falls back to Cart Orders after the hold.
        AND NOT (${FULL_FORM_CART_SQL} AND ca.updated_at > now() - INTERVAL '${PULL_HOLD_MINUTES} minutes')
      ORDER BY b.group_id NULLS FIRST, ca.id
      LIMIT 5000
    `);

    this.logger.log(`[runAutoSync] Found ${carts.length} ABANDONED cart(s) not yet pulled`);

    if (carts.length === 0) {
      // Heartbeat: a run that finds nothing still leaves a trace, at most once an
      // hour for cron (manual runs always). Dec 14-17 2026 the candidate query
      // silently matched nothing for 3 days and no row was written, so the stop
      // was invisible. Hourly "0 pulled" rows while carts keep arriving = alarm.
      try {
        const recent =
          triggeredBy === 'cron'
            ? ((await this.db.execute(sql`
                SELECT 1 FROM cart_order_sync_logs
                WHERE started_at > now() - make_interval(mins => ${EMPTY_SYNC_LOG_EVERY_MINUTES}::int)
                LIMIT 1
              `)) as unknown as unknown[])
            : [];
        if (recent.length === 0) await this.writeSyncLog(triggeredBy, actorId, startedAt, 0, null);
      } catch (logErr) {
        this.logger.warn(`[runAutoSync] Failed to write empty-run sync log: ${logErr instanceof Error ? logErr.message : logErr}`);
      }
      return { totalPulled: 0 };
    }

    const actor: SessionUser = {
      id: actorId ?? SYSTEM_ACTOR_ID,
      name: actorId ? undefined : 'System',
      role: 'SUPER_ADMIN',
    } as SessionUser;

    // Pull in batches of 100 to limit blast radius — if one batch fails,
    // the rest still get pulled on the next cron run.
    const BATCH_SIZE = 100;
    let totalPulled = 0;
    let errorMessage: string | null = null;

    // Group by company FIRST, then slice. Ordering alone is not enough: a
    // fixed-size slice can straddle two companies, and the batch's routing is
    // seeded from its first cart — which would route the tail of the batch into
    // the wrong company.
    const cartsByGroup = new Map<string, string[]>();
    for (const c of carts) {
      const key = c.group_id ?? '__nogroup__';
      const list = cartsByGroup.get(key) ?? [];
      list.push(c.id);
      cartsByGroup.set(key, list);
    }

    let batchNo = 0;
    for (const [groupKey, groupCartIds] of cartsByGroup) {
      for (let i = 0; i < groupCartIds.length; i += BATCH_SIZE) {
        const batch = groupCartIds.slice(i, i + BATCH_SIZE);
        batchNo++;
        try {
          const result = await this.pullFromAbandonedCarts(batch, null, actor);
          totalPulled += result.pulled;
        } catch (err) {
          const msg = err instanceof Error ? (err as Error).stack ?? err.message : String(err);
          this.logger.error(`[runAutoSync] Batch ${batchNo} (company ${groupKey}, ${batch.length} carts) failed: ${msg}`);
          errorMessage = errorMessage ? `${errorMessage}; ${msg}` : msg;
          // Continue with next batch — don't let one bad batch block everything
        }
      }
    }

    // Write sync log for observability (parameterized via Drizzle)
    try {
      await this.writeSyncLog(triggeredBy, actorId, startedAt, totalPulled, errorMessage);
    } catch (logErr) {
      this.logger.warn(`[runAutoSync] Failed to write sync log: ${logErr instanceof Error ? logErr.message : logErr}`);
    }

    this.logger.log(`[runAutoSync] Done: pulled ${totalPulled} of ${carts.length} cart(s) across ${cartsByGroup.size} company/companies${errorMessage ? ` (errors: ${errorMessage})` : ''}`);
    return { totalPulled };
  }

  private async writeSyncLog(
    triggeredBy: 'cron' | 'manual',
    actorId: string | undefined,
    startedAt: Date,
    totalPulled: number,
    errorMessage: string | null,
  ): Promise<void> {
    await withActor(this.db, { id: actorId ?? SYSTEM_ACTOR_ID }, async (tx) => {
      await tx.insert(schema.cartOrderSyncLogs).values({
        triggeredBy,
        triggeredByUserId: actorId ?? null,
        startedAt,
        finishedAt: new Date(),
        totalPulled,
        errorMessage,
      });
    });
  }
}
