import { Injectable, Inject } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { eq, and, lt, gte, lte, desc, count, inArray, ilike, isNull, sql, type SQL } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { db as schema } from '@yannis/shared';
import { SYSTEM_ACTOR_ID, formatOrderCustomerPhoneDisplay, LIST_PAGE_LIMIT_MAX } from '@yannis/shared';
import { emitCartAbandonedAutomationEvent } from '../automation/automation-hooks';
import { DRIZZLE } from '../database/database.module';
import { EventsService } from '../events/events.service';
import { TRPCError } from '@trpc/server';
import { withActor } from '../common/db/with-actor';
import { campaignCurrencyCodeSql } from '../common/db/campaign-currency';
import { assertEntityInScope } from '../common/db/assert-entity-in-scope';
import { nigeriaDayStart, nigeriaDayEnd } from '../common/utils/date-range';
import { CartOrdersService } from '../cart-orders/cart-orders.service';
import { DuplicateRulesService } from '../settings/duplicate-rules.service';
import { Exclusive } from '../common/jobs/run-exclusive';

type CartDbOrTx =
  | PostgresJsDatabase<typeof schema>
  | Parameters<Parameters<PostgresJsDatabase<typeof schema>['transaction']>[0]>[0];

/**
 * Strip NUL bytes (U+0000) and other C0 control chars that Postgres text columns
 * reject, recursing into objects/arrays. The public cart form occasionally
 * receives a stray control byte (bad paste / broken autofill), which Postgres
 * rejects with `invalid byte sequence for encoding "UTF8": 0x00`, failing the
 * whole `cart.save`. Sanitising the payload up front keeps this Pillar-1 intake
 * path from ever 500ing on unclean input. Tab, newline, and CR are preserved.
 */
// C0 controls except \t (\u0009), \n (\u000A), \r (\u000D).
// eslint-disable-next-line no-control-regex
const INVALID_TEXT_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;
function stripNulDeep<T>(value: T): T {
  if (typeof value === 'string') {
    return value.replace(INVALID_TEXT_CONTROL_CHARS, '') as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => stripNulDeep(v)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = stripNulDeep(v);
    }
    return out as unknown as T;
  }
  return value;
}

/**
 * Best-effort display from cart row: digit mask when raw phone is present,
 * otherwise "Hidden" / "—" when only a hash or nothing (never hash fragments as a "phone").
 */
function maskCartPhone(rawPhone: string | null, phoneHash: string, currencyCode?: string | null): string {
  return formatOrderCustomerPhoneDisplay(rawPhone, phoneHash, currencyCode);
}

@Injectable()
export class CartService {
  constructor(
    @Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>,
    private readonly events: EventsService,
    private readonly cartOrdersService: CartOrdersService,
    private readonly duplicateRules: DuplicateRulesService,
  ) {}

  private async getCampaignBranchId(campaignId: string): Promise<string | null> {
    const info = await this.getCampaignInfo(campaignId);
    return info.branchId;
  }

  private async getCampaignInfo(campaignId: string): Promise<{ branchId: string | null; mediaBuyerId: string | null }> {
    const rows = await this.db
      .select({ branchId: schema.campaigns.branchId, mediaBuyerId: schema.campaigns.mediaBuyerId })
      .from(schema.campaigns)
      .where(eq(schema.campaigns.id, campaignId))
      .limit(1);
    return { branchId: rows[0]?.branchId ?? null, mediaBuyerId: rows[0]?.mediaBuyerId ?? null };
  }

  /**
   * Emit `cart:updated` to CS, marketing-all (HoM), and the individual MB room
   * so the "Open Carts" KPI live-updates for every role that sees it.
   */
  private emitCartUpdated(branchId: string | null, mediaBuyerId?: string | null): void {
    this.events.emitToRoom('cs-all', 'cart:updated', {}, branchId);
    this.events.emitToRoom('marketing-all', 'cart:updated', {}, branchId);
    if (mediaBuyerId) {
      this.events.emitToRoom(`marketing-${mediaBuyerId}`, 'cart:updated', {});
    }
  }

  /**
   * Save or upsert a cart. Called by Edge Worker when user fills name + phone.
   * Same campaign + phone + product = upsert (refresh updated_at).
   * When actorId is provided (e.g. edge-form), audit trail records it; otherwise no actor.
   */
  async save(
    input: {
      campaignId: string;
      mediaBuyerId?: string;
      customerName: string;
      customerPhoneHash: string;
      /** Raw phone — captured for CS reveal-to-call when the cart drops off. */
      customerPhone?: string;
      /** Optional at first save — phone-only capture before product selection. */
      productId?: string;
      offerLabel?: string;
      // Progressive form-field capture (migration 0142). Optional — Edge sends
      // whatever the customer has typed at debounce time; we merge field-by-field
      // so a later partial save never wipes an earlier value.
      customerEmail?: string;
      customerAddress?: string;
      deliveryAddress?: string;
      deliveryState?: string;
      deliveryNotes?: string;
      customerGender?: string;
      preferredDeliveryDate?: string;
      paymentMethod?: string;
      quantity?: number;
      customFieldValues?: Record<string, unknown>;
      /** Frozen currency the customer selected (optional). STAMP-never-reject —
       *  absent defaults to NGN downstream. Drives country-scoped cart routing. */
      currencyCode?: string;
      /** Form Analytics attribution key from the edge beacon (persisted to session_id). */
      sessionId?: string;
    },
    actorId?: string | null,
  ) {
    // Sanitize first: strip NUL / control bytes from every string (incl. nested
    // customFieldValues) so a stray control char in the public form never 500s
    // the whole save with a Postgres "invalid byte sequence 0x00" (Pillar 1).
    input = stripNulDeep(input);
    const trimmedPhone = input.customerPhone?.trim() || null;
    // Pick only fields that arrived in this payload — never overwrite an earlier
    // captured value with `null` on a partial save. Keys map 1:1 to schema columns.
    const trim = (v: string | undefined) => (typeof v === 'string' ? v.trim() || undefined : undefined);
    const progressive = {
      customerEmail: trim(input.customerEmail),
      customerAddress: trim(input.customerAddress),
      deliveryAddress: trim(input.deliveryAddress),
      deliveryState: trim(input.deliveryState),
      deliveryNotes: trim(input.deliveryNotes),
      customerGender: trim(input.customerGender),
      preferredDeliveryDate: trim(input.preferredDeliveryDate),
      paymentMethod: trim(input.paymentMethod),
      quantity: typeof input.quantity === 'number' ? input.quantity : undefined,
      customFieldValues:
        input.customFieldValues && Object.keys(input.customFieldValues).length > 0
          ? input.customFieldValues
          : undefined,
    } as const;
    // One campaign lookup serves both the realtime emit (branch) and the MB
    // fallback: a save without an MB (backup form, older edge builds) is credited
    // to the campaign's MB. An MB sent in the payload always wins.
    const campaignInfo = await this.getCampaignInfo(input.campaignId);
    const fallbackMediaBuyerId = campaignInfo.mediaBuyerId;
    const run = async (db: CartDbOrTx) => {
      // Guard: if a CONVERTED cart already exists for this campaign + phone,
      // skip the save — the customer already placed an order and a late-firing
      // debounced cart save must not create a new PENDING row.
      const [converted] = await db
        .select({ id: schema.cartAbandonments.id })
        .from(schema.cartAbandonments)
        .where(
          and(
            eq(schema.cartAbandonments.campaignId, input.campaignId),
            eq(schema.cartAbandonments.customerPhoneHash, input.customerPhoneHash),
            eq(schema.cartAbandonments.status, 'CONVERTED'),
          ),
        )
        .limit(1);
      if (converted) {
        return { id: converted.id, created: false as const };
      }

      // Upsert key: campaign_id + phone_hash — one open cart per person per
      // campaign. Match PENDING *or* ABANDONED (latest first) so a returning
      // customer revives their existing cart instead of spawning a duplicate
      // row (the cron may have flipped the earlier cart to ABANDONED between
      // visits).
      const existing = await db
        .select()
        .from(schema.cartAbandonments)
        .where(
          and(
            eq(schema.cartAbandonments.campaignId, input.campaignId),
            eq(schema.cartAbandonments.customerPhoneHash, input.customerPhoneHash),
            inArray(schema.cartAbandonments.status, ['PENDING', 'ABANDONED']),
          ),
        )
        .orderBy(desc(schema.cartAbandonments.updatedAt))
        .limit(1);

      const now = new Date();
      const existingRow = existing[0];
      if (existingRow) {
        await db
          .update(schema.cartAbandonments)
          .set({
            // Revive an ABANDONED cart back to PENDING — the customer is active
            // again, so the abandonment clock restarts from this save.
            status: 'PENDING',
            // Only overwrite name when caller sent a real name (not the "Unknown" default).
            customerName: input.customerName && input.customerName !== 'Unknown' ? input.customerName : existingRow.customerName,
            // Progressive: never wipe a previously captured product with a phone-only save.
            productId: input.productId ?? existingRow.productId,
            offerLabel: input.offerLabel ?? existingRow.offerLabel,
            mediaBuyerId: input.mediaBuyerId ?? existingRow.mediaBuyerId ?? fallbackMediaBuyerId,
            // Keep an existing phone if the new payload missed it (older Edge Worker
            // builds, partial form retries) — only overwrite when caller actually
            // sent something usable.
            customerPhone: trimmedPhone ?? existingRow.customerPhone,
            // Progressive merge: only overwrite a column when this payload carries a
            // value. `??` keeps the prior captured value intact when the field is
            // missing from the current debounce.
            customerEmail: progressive.customerEmail ?? existingRow.customerEmail,
            customerAddress: progressive.customerAddress ?? existingRow.customerAddress,
            deliveryAddress: progressive.deliveryAddress ?? existingRow.deliveryAddress,
            deliveryState: progressive.deliveryState ?? existingRow.deliveryState,
            deliveryNotes: progressive.deliveryNotes ?? existingRow.deliveryNotes,
            customerGender: progressive.customerGender ?? existingRow.customerGender,
            preferredDeliveryDate: progressive.preferredDeliveryDate ?? existingRow.preferredDeliveryDate,
            paymentMethod: progressive.paymentMethod ?? existingRow.paymentMethod,
            quantity: progressive.quantity ?? existingRow.quantity,
            customFieldValues: progressive.customFieldValues ?? existingRow.customFieldValues,
            // Progressive merge: keep a previously captured currency if this save
            // omits it. Never rejects — absent stays absent (defaults to NGN downstream).
            currencyCode: input.currencyCode ?? existingRow.currencyCode,
            // Attribution: keep the first session_id captured for this cart (a later
            // debounce shouldn't overwrite it), but backfill if it was missing before.
            sessionId: existingRow.sessionId ?? input.sessionId ?? null,
            updatedAt: now,
          })
          .where(eq(schema.cartAbandonments.id, existingRow.id));
        return { id: existingRow.id, created: false as const };
      }

      const [row] = await db
        .insert(schema.cartAbandonments)
        .values({
          campaignId: input.campaignId,
          mediaBuyerId: input.mediaBuyerId ?? fallbackMediaBuyerId ?? null,
          customerName: input.customerName,
          customerPhoneHash: input.customerPhoneHash,
          customerPhone: trimmedPhone,
          productId: input.productId ?? null,
          offerLabel: input.offerLabel ?? null,
          status: 'PENDING',
          customerEmail: progressive.customerEmail ?? null,
          customerAddress: progressive.customerAddress ?? null,
          deliveryAddress: progressive.deliveryAddress ?? null,
          deliveryState: progressive.deliveryState ?? null,
          deliveryNotes: progressive.deliveryNotes ?? null,
          customerGender: progressive.customerGender ?? null,
          preferredDeliveryDate: progressive.preferredDeliveryDate ?? null,
          paymentMethod: progressive.paymentMethod ?? null,
          quantity: progressive.quantity ?? null,
          customFieldValues: progressive.customFieldValues ?? null,
          // Frozen currency the customer selected (STAMP-never-reject; NULL is
          // fine and defaults to NGN downstream).
          currencyCode: input.currencyCode ?? null,
          // Form Analytics attribution: links this started cart to the form view.
          sessionId: input.sessionId ?? null,
        })
        .returning({ id: schema.cartAbandonments.id });

      if (!row) {
        throw new Error('Failed to create cart');
      }
      return { id: row.id, created: true as const };
    };

    const result = actorId
      ? await withActor(this.db, { id: actorId }, (tx) => run(tx))
      : await run(this.db);

    this.emitCartUpdated(campaignInfo.branchId, input.mediaBuyerId ?? fallbackMediaBuyerId);
    return result;
  }

  /**
   * Mark cart as CONVERTED when user submits order.
   * When actorId is provided (e.g. from order create flow), audit trail records it.
   */
  async convert(cartId: string, orderId: string, actorId?: string | null): Promise<void> {
    const run = async (db: CartDbOrTx) => {
      const cartRows = await db
        .select({
          campaignId: schema.cartAbandonments.campaignId,
          mediaBuyerId: schema.cartAbandonments.mediaBuyerId,
        })
        .from(schema.cartAbandonments)
        .where(eq(schema.cartAbandonments.id, cartId))
        .limit(1);

      await db
        .update(schema.cartAbandonments)
        .set({
          status: 'CONVERTED',
          convertedOrderId: orderId,
          updatedAt: new Date(),
        })
        .where(eq(schema.cartAbandonments.id, cartId));

      return { campaignId: cartRows[0]?.campaignId ?? null, mediaBuyerId: cartRows[0]?.mediaBuyerId ?? null };
    };

    const { campaignId, mediaBuyerId } = actorId
      ? await withActor(this.db, { id: actorId }, (tx) => run(tx))
      : await run(this.db);

    const branchId = campaignId ? await this.getCampaignBranchId(campaignId) : null;
    this.emitCartUpdated(branchId, mediaBuyerId);
  }

  /**
   * Mark cart as CONVERTED by phone hash + product (when cartId not available).
   * Matches both PENDING and ABANDONED so we "bring back" carts that were marked abandoned if the user completes later.
   * When actorId is provided, audit trail records it.
   */
  async convertByPhoneAndProduct(
    campaignId: string,
    customerPhoneHash: string,
    productId: string,
    orderId: string,
    actorId?: string | null,
  ): Promise<void> {
    const run = async (db: CartDbOrTx) =>
      db
        .update(schema.cartAbandonments)
        .set({
          status: 'CONVERTED',
          convertedOrderId: orderId,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.cartAbandonments.campaignId, campaignId),
            eq(schema.cartAbandonments.customerPhoneHash, customerPhoneHash),
            eq(schema.cartAbandonments.productId, productId),
            inArray(schema.cartAbandonments.status, ['PENDING', 'ABANDONED']),
          ),
        );

    if (actorId) {
      await withActor(this.db, { id: actorId }, (tx) => run(tx));
    } else {
      await run(this.db);
    }

    const info = await this.getCampaignInfo(campaignId);
    this.emitCartUpdated(info.branchId, info.mediaBuyerId);
  }

  /**
   * Cron: mark PENDING carts as ABANDONED (runs every 2 minutes).
   * Carts not updated in 5+ minutes are considered abandoned.
   * If the user later completes the order, we still convert the cart (CONVERTED) via convert() / convertByPhoneAndProduct().
   */
  @Cron('0 */2 * * * *') // Every 2 minutes at :00 seconds
  @Exclusive('cart-abandoned-sweep')
  async handleAbandonedCarts(): Promise<void> {
    const thresholdMinutes = 5;

    // Each step is isolated — a failure in marking or merging must never
    // block the auto-pull, which is the critical path for cart recovery.
    try {
      const count = await this.markAbandoned(thresholdMinutes, SYSTEM_ACTOR_ID);
      if (count > 0) {
        console.log(`[Cart] Marked ${count} cart(s) as abandoned`);
      }
    } catch (err) {
      console.error(`[Cart] markAbandoned failed:`, err instanceof Error ? err.stack : err);
    }

    // Collapse any duplicate carts (e.g. from a save race) so one customer
    // never shows twice in the cart-abandonment backlog.
    try {
      const merged = await this.mergeDuplicateAbandonedCarts(SYSTEM_ACTOR_ID);
      if (merged > 0) {
        console.log(`[Cart] Merged ${merged} duplicate cart(s)`);
      }
    } catch (err) {
      console.error(`[Cart] mergeDuplicateAbandonedCarts failed:`, err instanceof Error ? err.stack : err);
    }

    // Auto-pull newly abandoned carts into Cart Orders via the shared
    // runAutoSync path (applies routing rules + writes sync logs).
    try {
      const result = await this.cartOrdersService.runAutoSync('cron');
      if (result.totalPulled > 0) {
        console.log(`[Cart] Auto-pulled ${result.totalPulled} abandoned cart(s) into Cart Orders`);
      }
    } catch (err) {
      console.error(`[Cart] Auto-pull to Cart Orders failed:`, err instanceof Error ? err.stack : err);
    }

    // Repair cart_orders that were inserted without line items (Step A committed
    // before a failed Step B). Without this, Product/Amount stay blank until
    // the next API restart boot backfill — often ~24h later.
    try {
      const repaired = await this.cartOrdersService.backfillMissingCartOrderItems();
      if (repaired > 0) {
        console.log(`[Cart] Repaired ${repaired} cart order(s) missing line items`);
      }
    } catch (err) {
      console.error(`[Cart] Missing line-item repair failed:`, err instanceof Error ? err.stack : err);
    }

    // Safety net for the edge-form ↔ cart double-order race: soft-delete any
    // early-stage cart order whose customer already has a live real order for
    // the same product. Catches cases the point-in-time supersede block missed.
    try {
      const reconciled = await this.cartOrdersService.reconcileDuplicateCartOrders();
      if (reconciled > 0) {
        console.log(`[Cart] Reconciled ${reconciled} duplicate cart order(s) against live orders`);
      }
    } catch (err) {
      console.error(`[Cart] Duplicate cart order reconciliation failed:`, err instanceof Error ? err.stack : err);
    }
  }

  /**
   * Collapse duplicate carts globally by phone hash. One customer should have
   * exactly one open cart across ALL campaigns. Deletes every non-CONVERTED
   * cart that has a newer sibling for the same phone hash, keeping only the
   * most recently updated row. Runs on the abandonment cron so duplicates
   * from save races or cross-campaign submissions never linger.
   *
   * CONVERTED carts are never touched — they are the audit link to a real order.
   *
   * Per-company switch: DUPLICATE_RULES.cartMerge. A cart whose campaign's
   * company switched it off is never removed, and carts are only merged with
   * newer carts in the same company.
   */
  async mergeDuplicateAbandonedCarts(actorId?: string | null): Promise<number> {
    const { byGroup, fallback } = await this.duplicateRules.allCompanies();
    const offGroups = [...byGroup.entries()].filter(([, r]) => !r.cartMerge.enabled).map(([g]) => g);
    if (!fallback.cartMerge.enabled && offGroups.length === byGroup.size) return 0;
    // Each open cart's company is resolved ONCE in the CTE (no per-row subqueries).
    const offList = offGroups.length > 0 ? sql.join(offGroups.map((g) => sql`${g}::uuid`), sql`, `) : null;
    const keep: SQL[] = [];
    if (offList) keep.push(sql`AND (me.group_id IS NULL OR me.group_id NOT IN (${offList}))`);
    // Carts with no company fall back to the default rule.
    if (!fallback.cartMerge.enabled) keep.push(sql`AND me.group_id IS NOT NULL`);
    const run = async (db: CartDbOrTx) => {
      const rows = await db.execute<{ id: string }>(sql`
        WITH open_carts AS MATERIALIZED (
          SELECT ca.id, ca.customer_phone_hash, ca.updated_at, b.group_id
          FROM cart_abandonments ca
          LEFT JOIN campaigns c ON c.id = ca.campaign_id
          LEFT JOIN branches b ON b.id = c.branch_id
          WHERE ca.status IN ('PENDING', 'ABANDONED')
        )
        DELETE FROM cart_abandonments AS ca
        USING open_carts me
        WHERE ca.id = me.id
          ${sql.join(keep, sql` `)}
          -- One open cart per customer PER COMPANY: a newer cart in another
          -- company never removes this one (company isolation).
          AND EXISTS (
            SELECT 1 FROM open_carts newer
            WHERE newer.customer_phone_hash = me.customer_phone_hash
              AND (newer.updated_at, newer.id) > (me.updated_at, me.id)
              AND newer.group_id IS NOT DISTINCT FROM me.group_id
          )
        RETURNING ca.id
      `);
      return rows.length;
    };
    return actorId
      ? await withActor(this.db, { id: actorId }, (tx) => run(tx))
      : await run(this.db);
  }

  /**
   * Mark PENDING carts as ABANDONED if updated_at is older than threshold.
   * When actorId is provided (e.g. from tRPC or SYSTEM_ACTOR_ID for cron), audit trail records it.
   */
  async markAbandoned(thresholdMinutes: number, actorId?: string | null): Promise<number> {
    const threshold = new Date(Date.now() - thresholdMinutes * 60 * 1000);
    const run = async (db: CartDbOrTx) =>
      db
        .update(schema.cartAbandonments)
        .set({ status: 'ABANDONED', updatedAt: new Date() })
        .where(
          and(
            eq(schema.cartAbandonments.status, 'PENDING'),
            lt(schema.cartAbandonments.updatedAt, threshold),
          ),
        )
        .returning({
          id: schema.cartAbandonments.id,
          campaignId: schema.cartAbandonments.campaignId,
          customerPhoneHash: schema.cartAbandonments.customerPhoneHash,
        });

    const result = actorId
      ? await withActor(this.db, { id: actorId }, (tx) => run(tx))
      : await run(this.db);

    if (result.length > 0) {
      const campaignIds = Array.from(new Set(result.map((row) => row.campaignId)));
      for (const campaignId of campaignIds) {
        const info = await this.getCampaignInfo(campaignId);
        this.emitCartUpdated(info.branchId, info.mediaBuyerId);
        // Marketing automation: fire cart:abandoned EVENT rules for each cart
        // newly flagged under this campaign. Fire-and-forget via the decoupled
        // hook (no cart↔automation import cycle); never breaks the recovery path.
        for (const row of result.filter((r) => r.campaignId === campaignId)) {
          emitCartAbandonedAutomationEvent({
            cartId: row.id,
            customerPhoneHash: row.customerPhoneHash,
            branchId: info.branchId ?? null,
          });
        }
      }
    }
    return result.length;
  }

  /**
   * List PENDING carts for CS dashboard (cart abandonment). Returns customer name, product, campaign, masked phone.
   */
  async listPending(
    limit = 50,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    /** Raw phone for the caller to run the viewer phone rule on; never sent to a browser as is. */
    opts: { includeRawPhone?: boolean } = {},
  ): Promise<
    Array<{
      id: string;
      customerName: string;
      customerPhoneDisplay: string;
      customerPhone?: string | null;
      /** The campaign's (marketing) branch: decides the company's phone rule. */
      branchId: string | null;
      currencyCode: string | null;
      productId: string | null;
      productName: string | null;
      campaignId: string;
      campaignName: string | null;
      offerLabel: string | null;
      updatedAt: Date;
    }>
  > {
    // DISTINCT ON (customerPhoneHash) keeps only the latest cart per customer phone.
    // A customer changing product/offer selections creates multiple rows — we show only the most recent.
    const branchClause = branchId
      ? sql`AND c.branch_id = ${branchId}`
      : (effectiveBranchIds && effectiveBranchIds.length > 0
          ? sql`AND c.branch_id IN (${sql.join(effectiveBranchIds.map(id => sql`${id}`), sql`, `)})`
          : sql``);
    const rows = await this.db.execute<{
      id: string;
      customerName: string;
      customerPhoneHash: string;
      customerPhone: string | null;
      currencyCode: string | null;
      productId: string | null;
      productName: string | null;
      campaignId: string;
      campaignName: string | null;
      offerLabel: string | null;
      updatedAt: Date;
      branchId: string | null;
    }>(sql`
      SELECT DISTINCT ON (ca.customer_phone_hash)
        ca.id,
        ca.customer_name   AS "customerName",
        ca.customer_phone_hash AS "customerPhoneHash",
        ca.customer_phone  AS "customerPhone",
        ca.currency_code   AS "currencyCode",
        ca.product_id      AS "productId",
        p.name             AS "productName",
        ca.campaign_id     AS "campaignId",
        c.name             AS "campaignName",
        ca.offer_label     AS "offerLabel",
        ca.updated_at      AS "updatedAt",
        c.branch_id        AS "branchId"
      FROM cart_abandonments ca
      LEFT JOIN products p ON p.id = ca.product_id
      LEFT JOIN campaigns c ON c.id = ca.campaign_id
      WHERE ca.status = 'PENDING'
        ${branchClause}
      ORDER BY ca.customer_phone_hash, ca.updated_at DESC
      LIMIT ${limit}
    `);

    return rows.map((r) => ({
      id: r.id,
      customerName: r.customerName,
      customerPhoneDisplay: maskCartPhone(r.customerPhone, r.customerPhoneHash, r.currencyCode),
      ...(opts.includeRawPhone ? { customerPhone: r.customerPhone ?? null } : {}),
      branchId: r.branchId ?? null,
      currencyCode: r.currencyCode ?? null,
      productId: r.productId,
      productName: r.productName ?? null,
      campaignId: r.campaignId,
      campaignName: r.campaignName ?? null,
      offerLabel: r.offerLabel ?? null,
      updatedAt: r.updatedAt ?? new Date(),
    }));
  }

  /**
   * List ABANDONED carts for CS dashboard. Abandoned carts persist until the
   * customer converts/returns, or the duplicate-collapse cron removes exact
   * duplicates — they are never deletable from the UI or API.
   * Paginated; `page` is clamped to the last page when out of range.
   *
   * When `includeRawPhone` is true (caller has `cart.delete` permission), the raw phone
   * is returned alongside the masked display so the abandoned-cart detail modal can render
   * dialable contact details without a second per-card reveal round-trip. The reveal endpoint
   * stays as the audited fallback for cases where the list payload is stale.
   */
  async listAbandoned(opts: {
    page?: number;
    limit?: number;
    includeRawPhone?: boolean;
    /** When set, only carts from this Media Buyer's campaigns are returned. */
    mediaBuyerId?: string | null;
    /** When set, only carts from this branch's campaigns are returned. */
    branchId?: string | null;
    /** When set, scope to carts from campaigns in these branches (company group isolation). */
    effectiveBranchIds?: string[] | null;
    /** Customer-name substring match (case-insensitive). Mirrors `orders.list` search. */
    search?: string;
    /** ISO date string — only carts updated on or after this date. */
    startDate?: string | null;
    /** ISO date string — only carts updated on or before this date. */
    endDate?: string | null;
    /**
     * When true, keep already-recovered carts in the result (marketing wants
     * the full abandonment volume). When false/omitted, use the strict
     * open-cart filter so a cart a CS agent already recovered into an order,
     * follow-up, or cart order disappears from the work queue — otherwise a
     * second CS agent re-works it on front call. Defaults to strict.
     */
    includeRecovered?: boolean;
    /**
     * Which abandoned forms to list: 'form' (default, our own forms), 'external'
     * (an MB's external Sheet form, see `externalCartConditions`) or 'all'.
     * Same meaning as `countAllCarts` so the Marketing Orders tile and list agree.
     */
    sources?: CartSources;
    /** Country filter(s), as `countAllCarts`. */
    currencyCodes?: string[] | null;
    /** Marketing Orders Form / Product filters, as `countAllCarts`. */
    campaignId?: string | null;
    productId?: string | null;
  } = {}): Promise<{
    items: Array<{
      id: string;
      /** 'form' = our own form's cart; 'external' = an MB's external form row (id = its cart order). */
      source: 'form' | 'external';
      /** External rows: the cart order it became, for the MB to follow. Null for form carts. */
      cartOrderNumber: number | null;
      cartOrderStatus: string | null;
      customerName: string;
      customerPhoneDisplay: string;
      customerPhone: string | null;
      /** Cart country (NULL on pre-0338 rows). Clients format dial links from it. */
      currencyCode: string | null;
      /** The campaign's (marketing) branch: decides the company's phone rule. */
      branchId: string | null;
      productId: string | null;
      productName: string | null;
      /** Null for external form rows (no campaign). */
      campaignId: string | null;
      campaignName: string | null;
      // Media buyer who owns the cart's campaign — surfaced so the cart-
      // abandonment view shows attribution, same as the orders table.
      mediaBuyerId: string | null;
      mediaBuyerName: string | null;
      offerLabel: string | null;
      updatedAt: Date;
      // Progressive form-field capture (migration 0142). Surfaced inline so the
      // detail modal pre-fills every value the customer typed — no second fetch.
      customerEmail: string | null;
      customerAddress: string | null;
      deliveryAddress: string | null;
      deliveryState: string | null;
      deliveryNotes: string | null;
      customerGender: string | null;
      preferredDeliveryDate: string | null;
      paymentMethod: string | null;
      quantity: number | null;
      customFieldValues: Record<string, unknown> | null;
      /** True when this cart has been pulled into the Cart Orders pipeline. */
      recovered: boolean;
      /** Why the auto-pull cron skipped this cart. NULL = not yet evaluated or successfully pulled. */
      skipReason: string | null;
      /** FK to the duplicate order that blocked recovery. */
      duplicateOfOrderId: string | null;
      /** FK to the duplicate cart order that blocked recovery. */
      duplicateOfCartOrderId: string | null;
      /** FK to the duplicate follow-up order that blocked recovery. */
      duplicateOfFollowUpOrderId: string | null;
    }>;
    total: number;
    page: number;
    limit: number;
  }> {
    // Up to the picker's 1000: the per-row EXISTS checks are index lookups or hashed
    // subplans, and Marketing / Sales / Follow-up abandoned tabs offer 200+ sizes.
    const limit = Math.min(Math.max(opts.limit ?? 25, 1), LIST_PAGE_LIMIT_MAX);
    let page = Math.max(1, Math.floor(opts.page ?? 1));

    // Default: only genuinely-open carts (strict) so a cart already recovered
    // into an order / follow-up / cart order drops off the CS work queue and a
    // second agent can't re-work it on front call. Marketing surfaces opt into
    // the full volume (including recovered) via `includeRecovered: true`.
    const trimmedSearch = opts.search?.trim();
    const searchClause = trimmedSearch
      ? ilike(schema.cartAbandonments.customerName, `%${trimmedSearch}%`)
      : undefined;
    const baseConditions = opts.includeRecovered
      ? this.abandonedCartConditions(opts)
      : this.openCartConditions(opts);
    const abandonedWhere = and(
      ...baseConditions,
      ...this.cartCountryConditions(opts.currencyCodes),
      ...this.cartFormFilterConditions(opts),
      searchClause,
    ) ?? sql`true`;
    const sources = opts.sources ?? 'form';
    const useForm = sources !== 'external';
    const useExternal = sources !== 'form';
    const externalScope: ExternalCartScope = { ...opts, search: trimmedSearch ?? null };
    const [formTotal, externalTotal] = await Promise.all([
      useForm
        ? this.db
            .select({ count: count() })
            .from(schema.cartAbandonments)
            .leftJoin(schema.campaigns, eq(schema.cartAbandonments.campaignId, schema.campaigns.id))
            .where(abandonedWhere)
            .then((r) => Number(r[0]?.count ?? 0))
        : Promise.resolve(0),
      useExternal ? this.countExternalCarts(externalScope) : Promise.resolve(0),
    ]);
    const total = formTotal + externalTotal;
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);
    if (totalPages > 0 && page > totalPages) page = totalPages;

    const offset = (page - 1) * limit;

    // One page across both sources, newest first: pick the page's ids, then
    // load each source's rows. Form-only keeps the single query below.
    let formIds: string[] | null = null;
    let pageKeys: Array<{ src: 'form' | 'external'; id: string }> = [];
    if (useExternal) {
      pageKeys = (await this.db.execute(sql`
        SELECT src, id FROM (
          ${useForm
            ? sql`SELECT 'form'::text AS src, ${schema.cartAbandonments.id} AS id, ${schema.cartAbandonments.updatedAt} AS ts
                  FROM ${schema.cartAbandonments}
                  LEFT JOIN ${schema.campaigns} ON ${schema.cartAbandonments.campaignId} = ${schema.campaigns.id}
                  WHERE ${abandonedWhere}
                  UNION ALL`
            : sql``}
          SELECT 'external'::text AS src, co.id AS id, r.created_at AS ts
          FROM external_order_rows r
          JOIN cart_orders co ON co.id = r.order_id
          WHERE ${this.externalCartConditions(externalScope)}
        ) u
        ORDER BY ts DESC, id DESC
        LIMIT ${limit} OFFSET ${offset}
      `)) as unknown as Array<{ src: 'form' | 'external'; id: string }>;
      formIds = pageKeys.filter((k) => k.src === 'form').map((k) => k.id);
    }

    const rows = formIds !== null && formIds.length === 0 ? [] : await this.db
      .select({
        id: schema.cartAbandonments.id,
        customerName: schema.cartAbandonments.customerName,
        customerPhoneHash: schema.cartAbandonments.customerPhoneHash,
        customerPhone: schema.cartAbandonments.customerPhone,
        currencyCode: schema.cartAbandonments.currencyCode,
        productId: schema.cartAbandonments.productId,
        productName: schema.products.name,
        campaignId: schema.cartAbandonments.campaignId,
        campaignName: schema.campaigns.name,
        campaignBranchId: schema.campaigns.branchId,
        // Prefer the cart's own media buyer; fall back to the campaign owner.
        mediaBuyerId: sql<string | null>`coalesce(${schema.cartAbandonments.mediaBuyerId}, ${schema.campaigns.mediaBuyerId})`,
        mediaBuyerName: schema.users.name,
        offerLabel: schema.cartAbandonments.offerLabel,
        updatedAt: schema.cartAbandonments.updatedAt,
        customerEmail: schema.cartAbandonments.customerEmail,
        customerAddress: schema.cartAbandonments.customerAddress,
        deliveryAddress: schema.cartAbandonments.deliveryAddress,
        deliveryState: schema.cartAbandonments.deliveryState,
        deliveryNotes: schema.cartAbandonments.deliveryNotes,
        customerGender: schema.cartAbandonments.customerGender,
        preferredDeliveryDate: schema.cartAbandonments.preferredDeliveryDate,
        paymentMethod: schema.cartAbandonments.paymentMethod,
        quantity: schema.cartAbandonments.quantity,
        customFieldValues: schema.cartAbandonments.customFieldValues,
        // Whether this cart has been recovered by ANY path: pulled into the
        // Cart Orders pipeline, CS-recovered into an order (status CONVERTED /
        // orders.cart_id), or turned into a follow-up order. Checking only
        // cart_orders left CS-recovered carts (recoverFromCart → offline
        // follow-up order, no cart_orders row) badged as still-open, so a
        // second agent re-worked them on front call.
        recovered: sql<boolean>`(
          ${schema.cartAbandonments.status} = 'CONVERTED'
          OR EXISTS (SELECT 1 FROM cart_orders co WHERE co.source_cart_id = ${schema.cartAbandonments.id})
          OR EXISTS (SELECT 1 FROM orders o WHERE o.cart_id = ${schema.cartAbandonments.id})
          OR EXISTS (SELECT 1 FROM follow_up_orders fu WHERE fu.cart_id = ${schema.cartAbandonments.id})
        )`,
        skipReason: schema.cartAbandonments.skipReason,
        duplicateOfOrderId: schema.cartAbandonments.duplicateOfOrderId,
        duplicateOfCartOrderId: schema.cartAbandonments.duplicateOfCartOrderId,
        duplicateOfFollowUpOrderId: schema.cartAbandonments.duplicateOfFollowUpOrderId,
      })
      .from(schema.cartAbandonments)
      .leftJoin(schema.products, eq(schema.cartAbandonments.productId, schema.products.id))
      .leftJoin(schema.campaigns, eq(schema.cartAbandonments.campaignId, schema.campaigns.id))
      .leftJoin(
        schema.users,
        eq(
          schema.users.id,
          sql`coalesce(${schema.cartAbandonments.mediaBuyerId}, ${schema.campaigns.mediaBuyerId})`,
        ),
      )
      .where(formIds !== null ? inArray(schema.cartAbandonments.id, formIds) : abandonedWhere)
      .orderBy(desc(schema.cartAbandonments.updatedAt))
      .limit(limit)
      .offset(formIds !== null ? 0 : offset);

    const formItems = rows.map((r) => ({
        id: r.id,
        source: 'form' as 'form' | 'external',
        cartOrderNumber: null as number | null,
        cartOrderStatus: null as string | null,
        customerName: r.customerName,
        customerPhoneDisplay: maskCartPhone(r.customerPhone, r.customerPhoneHash, r.currencyCode),
        // Raw, never reformatted: "Convert to order" copies it into a new order
        // whose phone hash must match the edge-form hash. Dial formatting is client-side.
        customerPhone: opts.includeRawPhone ? r.customerPhone ?? null : null,
        currencyCode: r.currencyCode ?? null,
        branchId: r.campaignBranchId ?? null,
        productId: r.productId,
        productName: r.productName ?? null,
        campaignId: r.campaignId as string | null,
        campaignName: r.campaignName ?? null,
        mediaBuyerId: r.mediaBuyerId ?? null,
        mediaBuyerName: r.mediaBuyerName ?? null,
        offerLabel: r.offerLabel ?? null,
        updatedAt: r.updatedAt ?? new Date(),
        customerEmail: r.customerEmail ?? null,
        customerAddress: r.customerAddress ?? null,
        deliveryAddress: r.deliveryAddress ?? null,
        deliveryState: r.deliveryState ?? null,
        deliveryNotes: r.deliveryNotes ?? null,
        customerGender: r.customerGender ?? null,
        preferredDeliveryDate: r.preferredDeliveryDate ?? null,
        paymentMethod: r.paymentMethod ?? null,
        quantity: r.quantity ?? null,
        customFieldValues: (r.customFieldValues as Record<string, unknown> | null) ?? null,
        recovered: r.recovered === true,
        skipReason: r.skipReason ?? null,
        duplicateOfOrderId: r.duplicateOfOrderId ?? null,
        duplicateOfCartOrderId: r.duplicateOfCartOrderId ?? null,
        duplicateOfFollowUpOrderId: r.duplicateOfFollowUpOrderId ?? null,
      }));
    if (!useExternal) return { items: formItems, total, page, limit };

    const externalIds = pageKeys.filter((k) => k.src === 'external').map((k) => k.id);
    const externalItems = await this.loadExternalCartItems(externalIds, opts.includeRawPhone === true);
    const byKey = new Map<string, (typeof formItems)[number]>();
    for (const it of formItems) byKey.set(`form:${it.id}`, it);
    for (const it of externalItems) byKey.set(`external:${it.id}`, it);
    const items = pageKeys.map((k) => byKey.get(`${k.src}:${k.id}`)).filter((it): it is (typeof formItems)[number] => !!it);
    return { items, total, page, limit };
  }

  /** List rows for external form cart abandonments, same shape as `listAbandoned` items. */
  private async loadExternalCartItems(cartOrderIds: string[], includeRawPhone: boolean) {
    if (cartOrderIds.length === 0) return [];
    const rows = (await this.db.execute(sql`
      SELECT co.id, co.order_number, co.status::text AS status, co.customer_name,
             co.customer_phone, co.customer_phone_hash, co.currency_code, co.branch_id,
             r.media_buyer_id, u.name AS media_buyer_name, r.created_at,
             ci.product_id, p.name AS product_name, ci.offer_label, ci.quantity,
             co.customer_email, co.customer_address, co.delivery_address, co.delivery_state,
             co.delivery_notes, co.customer_gender, co.preferred_delivery_date::text AS preferred_delivery_date,
             co.payment_method::text AS payment_method
      FROM external_order_rows r
      JOIN cart_orders co ON co.id = r.order_id
      LEFT JOIN users u ON u.id = r.media_buyer_id
      LEFT JOIN LATERAL (
        SELECT x.product_id, x.offer_label, x.quantity FROM cart_order_items x
        WHERE x.cart_order_id = co.id ORDER BY x.id LIMIT 1
      ) ci ON true
      LEFT JOIN products p ON p.id = ci.product_id
      WHERE r.kind = 'CART' AND co.id IN (${sql.join(cartOrderIds.map((id) => sql`${id}::uuid`), sql`, `)})
    `)) as unknown as Array<{
      id: string; order_number: number | null; status: string | null; customer_name: string;
      customer_phone: string | null; customer_phone_hash: string; currency_code: string | null; branch_id: string | null;
      media_buyer_id: string | null; media_buyer_name: string | null; created_at: Date | string;
      product_id: string | null; product_name: string | null; offer_label: string | null; quantity: number | null;
      customer_email: string | null; customer_address: string | null; delivery_address: string | null;
      delivery_state: string | null; delivery_notes: string | null; customer_gender: string | null;
      preferred_delivery_date: string | null; payment_method: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      source: 'external' as const,
      cartOrderNumber: r.order_number ?? null,
      cartOrderStatus: r.status ?? null,
      customerName: r.customer_name,
      customerPhoneDisplay: maskCartPhone(r.customer_phone, r.customer_phone_hash, r.currency_code),
      customerPhone: includeRawPhone ? r.customer_phone ?? null : null,
      currencyCode: r.currency_code ?? null,
      branchId: r.branch_id ?? null,
      productId: r.product_id ?? null,
      productName: r.product_name ?? null,
      campaignId: null,
      campaignName: null,
      mediaBuyerId: r.media_buyer_id ?? null,
      mediaBuyerName: r.media_buyer_name ?? null,
      offerLabel: r.offer_label ?? null,
      updatedAt: new Date(r.created_at),
      customerEmail: r.customer_email ?? null,
      customerAddress: r.customer_address ?? null,
      deliveryAddress: r.delivery_address ?? null,
      deliveryState: r.delivery_state ?? null,
      deliveryNotes: r.delivery_notes ?? null,
      customerGender: r.customer_gender ?? null,
      preferredDeliveryDate: r.preferred_delivery_date ?? null,
      paymentMethod: r.payment_method ?? null,
      quantity: r.quantity ?? null,
      customFieldValues: null,
      // Already in the Cart Orders pipeline: CS calls it from there.
      recovered: true,
      skipReason: null,
      duplicateOfOrderId: null,
      duplicateOfCartOrderId: null,
      duplicateOfFollowUpOrderId: null,
    }));
  }

  /**
   * Fetch a single cart by id — same row shape as `listAbandoned` items, but with
   * no status filter so a CONVERTED cart (one already recovered into an order) can
   * still be inspected. Powers the "View cart" quick-detail action on the recovered-
   * from-cart orders list. Returns null when the id matches nothing.
   *
   * `includeRawPhone` mirrors `listAbandoned`: only callers who could already trigger
   * the audited reveal (`cart.delete` / SUPER_ADMIN) get the dialable number inline.
   */
  /**
   * Company-isolation guard for a single abandoned cart. `cart_abandonments` has
   * no branch column — a cart's company is derived through its campaign
   * (`campaign_id -> campaigns.branch_id`), the same join the abandoned-cart LIST
   * queries scope on (see `openCartConditions`). Without this, a bare cartId from
   * another company resolves fine, which for `revealPhoneForAbandonedCart` means
   * a raw customer phone crossing the company boundary.
   *
   * A campaignless cart has no derivable company, so a scoped caller cannot reach it.
   */
  async assertAbandonedCartInScope(
    cartId: string,
    effectiveBranchIds: string[] | null | undefined,
  ): Promise<void> {
    if (effectiveBranchIds == null) return; // org-wide caller

    const [row] = await this.db
      .select({ branchId: schema.campaigns.branchId })
      .from(schema.cartAbandonments)
      .leftJoin(schema.campaigns, eq(schema.cartAbandonments.campaignId, schema.campaigns.id))
      .where(eq(schema.cartAbandonments.id, cartId))
      .limit(1);

    if (!row) throw new TRPCError({ code: 'NOT_FOUND', message: 'Cart not found' });
    assertEntityInScope(row.branchId, effectiveBranchIds, {
      message: 'This cart is not in your company.',
    });
  }

  async getById(
    cartId: string,
    opts: {
      includeRawPhone?: boolean;
      /** When set, the cart is only returned if it belongs to this MB's campaign. */
      requireMediaBuyerId?: string | null;
      /** Company-group scope; the cart's campaign branch must fall inside it. */
      effectiveBranchIds?: string[] | null;
    } = {},
  ): Promise<{
    id: string;
    customerName: string;
    customerPhoneDisplay: string;
    customerPhone: string | null;
    currencyCode: string | null;
    productId: string | null;
    productName: string | null;
    campaignId: string;
    campaignName: string | null;
    offerLabel: string | null;
    updatedAt: Date;
    customerEmail: string | null;
    customerAddress: string | null;
    deliveryAddress: string | null;
    deliveryState: string | null;
    deliveryNotes: string | null;
    customerGender: string | null;
    preferredDeliveryDate: string | null;
    paymentMethod: string | null;
    quantity: number | null;
    customFieldValues: Record<string, unknown> | null;
  } | null> {
    await this.assertAbandonedCartInScope(cartId, opts.effectiveBranchIds);
    const rows = await this.db
      .select({
        id: schema.cartAbandonments.id,
        customerName: schema.cartAbandonments.customerName,
        customerPhoneHash: schema.cartAbandonments.customerPhoneHash,
        customerPhone: schema.cartAbandonments.customerPhone,
        currencyCode: schema.cartAbandonments.currencyCode,
        productId: schema.cartAbandonments.productId,
        productName: schema.products.name,
        campaignId: schema.cartAbandonments.campaignId,
        campaignName: schema.campaigns.name,
        campaignMediaBuyerId: schema.campaigns.mediaBuyerId,
        offerLabel: schema.cartAbandonments.offerLabel,
        updatedAt: schema.cartAbandonments.updatedAt,
        customerEmail: schema.cartAbandonments.customerEmail,
        customerAddress: schema.cartAbandonments.customerAddress,
        deliveryAddress: schema.cartAbandonments.deliveryAddress,
        deliveryState: schema.cartAbandonments.deliveryState,
        deliveryNotes: schema.cartAbandonments.deliveryNotes,
        customerGender: schema.cartAbandonments.customerGender,
        preferredDeliveryDate: schema.cartAbandonments.preferredDeliveryDate,
        paymentMethod: schema.cartAbandonments.paymentMethod,
        quantity: schema.cartAbandonments.quantity,
        customFieldValues: schema.cartAbandonments.customFieldValues,
      })
      .from(schema.cartAbandonments)
      .leftJoin(schema.products, eq(schema.cartAbandonments.productId, schema.products.id))
      .leftJoin(schema.campaigns, eq(schema.cartAbandonments.campaignId, schema.campaigns.id))
      .where(eq(schema.cartAbandonments.id, cartId))
      .limit(1);

    const r = rows[0];
    if (!r) return null;
    // A Media Buyer may only inspect carts from their own campaigns — treat a
    // cart owned by another buyer as not found rather than leaking its data.
    if (opts.requireMediaBuyerId && r.campaignMediaBuyerId !== opts.requireMediaBuyerId) {
      return null;
    }

    return {
      id: r.id,
      customerName: r.customerName,
      customerPhoneDisplay: maskCartPhone(r.customerPhone, r.customerPhoneHash, r.currencyCode),
      // Raw, never reformatted (see listAbandoned).
      customerPhone: opts.includeRawPhone ? r.customerPhone ?? null : null,
      currencyCode: r.currencyCode ?? null,
      productId: r.productId,
      productName: r.productName ?? null,
      campaignId: r.campaignId,
      campaignName: r.campaignName ?? null,
      offerLabel: r.offerLabel ?? null,
      updatedAt: r.updatedAt ?? new Date(),
      customerEmail: r.customerEmail ?? null,
      customerAddress: r.customerAddress ?? null,
      deliveryAddress: r.deliveryAddress ?? null,
      deliveryState: r.deliveryState ?? null,
      deliveryNotes: r.deliveryNotes ?? null,
      customerGender: r.customerGender ?? null,
      preferredDeliveryDate: r.preferredDeliveryDate ?? null,
      paymentMethod: r.paymentMethod ?? null,
      quantity: r.quantity ?? null,
      customFieldValues: (r.customFieldValues as Record<string, unknown> | null) ?? null,
    };
  }

  /**
   * Live activity feed for CS dashboard.
   * Merges two sources:
   *   1. Cart-originated activity — carts in last 6h + their linked order status
   *   2. Direct orders (no cart) created in last 6h
   * Deduplicates by phone hash across both sources (latest activity wins).
   *
   * Optional filters:
   *   - mediaBuyerId: only include carts/orders owned by this MB (carts joined via
   *     campaigns.media_buyer_id; orders via orders.media_buyer_id directly).
   *   - branchId: only include carts/orders for this branch (carts joined via
   *     campaigns.branch_id; orders via orders.branch_id).
   * When no filter is passed (default), behavior is unchanged — caller has org-wide
   * visibility (CS dashboard / admin Marketing Overview for HoM/admin/global).
   */
  async listActivity(opts: { limit?: number; mediaBuyerId?: string; branchId?: string; effectiveBranchIds?: string[] | null } = {}): Promise<
    Array<{
      id: string;
      customerName: string;
      customerPhoneDisplay: string;
      productName: string | null;
      offerLabel: string | null;
      cartStatus: 'PENDING' | 'ABANDONED' | 'CONVERTED' | null;
      orderStatus: string | null;
      linkedOrderId: string | null;
      totalAmount: string | null;
      updatedAt: Date;
    }>
  > {
    const limit = opts.limit ?? 60;
    const mediaBuyerId = opts.mediaBuyerId ?? null;
    const branchId = opts.branchId ?? null;
    const eIds = opts.effectiveBranchIds ?? null;
    const eIdClauseCampaign = eIds && eIds.length > 0
      ? sql`AND c.branch_id IN (${sql.join(eIds.map(id => sql`${id}`), sql`, `)})`
      : sql``;
    const eIdClauseOrder = eIds && eIds.length > 0
      ? sql`AND o.branch_id IN (${sql.join(eIds.map(id => sql`${id}`), sql`, `)})`
      : sql``;
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const sixHoursAgo = todayStart.toISOString();
    const rows = await this.db.execute<{
      id: string;
      customerName: string;
      customerPhoneHash: string;
      productName: string | null;
      offerLabel: string | null;
      cartStatus: 'PENDING' | 'ABANDONED' | 'CONVERTED' | null;
      orderStatus: string | null;
      linkedOrderId: string | null;
      totalAmount: string | null;
      updatedAt: Date;
    }>(sql`
      SELECT DISTINCT ON (phone_hash)
        id,
        "customerName",
        phone_hash        AS "customerPhoneHash",
        "productName",
        "offerLabel",
        "cartStatus",
        "orderStatus",
        "linkedOrderId",
        "totalAmount",
        "updatedAt"
      FROM (
        -- Source 1: cart-originated (with or without linked order)
        SELECT
          ca.id,
          ca.customer_name                                              AS "customerName",
          ca.customer_phone_hash                                        AS phone_hash,
          p.name                                                        AS "productName",
          ca.offer_label                                                AS "offerLabel",
          ca.status::text                                               AS "cartStatus",
          o.status                                                      AS "orderStatus",
          ca.converted_order_id                                         AS "linkedOrderId",
          COALESCE(o.total_amount, ot.price, p.base_sale_price)::text  AS "totalAmount",
          GREATEST(ca.updated_at, COALESCE(o.updated_at, ca.updated_at)) AS "updatedAt"
        FROM cart_abandonments ca
        LEFT JOIN products p ON p.id = ca.product_id
        LEFT JOIN orders o ON o.id = ca.converted_order_id
        LEFT JOIN campaigns c ON c.id = ca.campaign_id
        LEFT JOIN offer_templates ot ON ot.id = c.offer_template_id
        WHERE ca.updated_at >= ${sixHoursAgo}
          AND ca.status IN ('PENDING', 'ABANDONED', 'CONVERTED')
          AND (${mediaBuyerId}::uuid IS NULL OR c.media_buyer_id = ${mediaBuyerId}::uuid)
          AND (${branchId}::uuid IS NULL OR c.branch_id = ${branchId}::uuid)
          ${eIdClauseCampaign}

        UNION ALL

        -- Source 2: direct orders with no linked cart (created in last 6h)
        SELECT
          o.id,
          o.customer_name                                               AS "customerName",
          o.customer_phone_hash                                         AS phone_hash,
          p.name                                                        AS "productName",
          NULL::text                                                    AS "offerLabel",
          NULL::text                                                    AS "cartStatus",
          o.status                                                      AS "orderStatus",
          o.id                                                          AS "linkedOrderId",
          o.total_amount::text                                          AS "totalAmount",
          o.updated_at                                                  AS "updatedAt"
        FROM orders o
        LEFT JOIN order_items oi ON oi.order_id = o.id
        LEFT JOIN products p ON p.id = oi.product_id
        WHERE o.updated_at >= ${sixHoursAgo}
          AND NOT EXISTS (
            SELECT 1 FROM cart_abandonments ca
            WHERE ca.converted_order_id = o.id
          )
          AND (${mediaBuyerId}::uuid IS NULL OR o.media_buyer_id = ${mediaBuyerId}::uuid)
          AND (${branchId}::uuid IS NULL OR o.branch_id = ${branchId}::uuid)
          ${eIdClauseOrder}
      ) combined
      ORDER BY phone_hash, "updatedAt" DESC
      LIMIT ${limit}
    `);

    return rows.map((r) => ({
      id: r.id,
      customerName: r.customerName,
      customerPhoneDisplay: formatOrderCustomerPhoneDisplay(null, r.customerPhoneHash),
      productName: r.productName ?? null,
      offerLabel: r.offerLabel ?? null,
      cartStatus: r.cartStatus,
      orderStatus: r.orderStatus ?? null,
      linkedOrderId: r.linkedOrderId ?? null,
      totalAmount: r.totalAmount ?? null,
      updatedAt: r.updatedAt ?? new Date(),
    }));
  }

  /**
   * Reveal the raw customer phone for a single dropped-off cart so a Sales rep
   * can dial / SMS / WhatsApp the customer (CEO directive 2026-05-08).
   *
   * Pillar 2: phone is never broadcast in lists — only this single-shot,
   * actor-audited reveal returns the raw value, and only for ABANDONED rows.
   * Pre-directive carts have `customerPhone = NULL` and return
   * `{ phone: '', isDialable: false }` so the UI can render a friendly
   * "phone wasn't captured" message.
   */
  async revealPhoneForAbandonedCart(
    cartId: string,
    actorId: string,
    effectiveBranchIds?: string[] | null,
  ): Promise<{ phone: string; isDialable: boolean; currencyCode?: string | null }> {
    await this.assertAbandonedCartInScope(cartId, effectiveBranchIds);
    const rows = await this.db
      .select({
        id: schema.cartAbandonments.id,
        status: schema.cartAbandonments.status,
        customerPhone: schema.cartAbandonments.customerPhone,
        currencyCode: schema.cartAbandonments.currencyCode,
      })
      .from(schema.cartAbandonments)
      .where(eq(schema.cartAbandonments.id, cartId))
      .limit(1);

    const row = rows[0];
    if (!row) {
      throw new Error('Cart not found');
    }
    // Only ABANDONED carts are surfaced in the dropped-off backlog. PENDING
    // carts are still being filled (we don't out them); CONVERTED rows have
    // a real order whose own reveal flow already covers it.
    if (row.status !== 'ABANDONED') {
      return { phone: '', isDialable: false };
    }

    const phone = row.customerPhone?.trim() ?? '';
    if (!phone) {
      return { phone: '', isDialable: false };
    }

    // Audit the reveal as a write so the action shows up in the actor's
    // activity timeline. The cart row itself isn't mutated — set_config
    // attribution on the tx is enough; nothing to commit.
    await withActor(this.db, { id: actorId }, async (tx) => {
      await tx.execute(
        sql`SELECT 1 FROM cart_abandonments WHERE id = ${cartId} LIMIT 1`,
      );
    });

    return { phone, isDialable: true, currencyCode: row.currencyCode ?? null };
  }

  /**
   * Get cart abandonment stats for CS dashboard.
   *
   * Scoped to `branchId` (via the cart's campaign) when provided — so the
   * "Cart abandonment" KPI on a branch-scoped page matches the branch the rest
   * of the page shows. Pass `null` (org-wide head / "All branches") to count
   * every branch.
   */
  async getStats(
    branchId?: string | null,
    startDate?: string | null,
    endDate?: string | null,
    effectiveBranchIds?: string[] | null,
  ): Promise<{ pending: number; abandonedOpen: number }> {
    const branchCond = branchId
      ? eq(schema.campaigns.branchId, branchId)
      : (effectiveBranchIds && effectiveBranchIds.length > 0
          ? inArray(schema.campaigns.branchId, effectiveBranchIds)
          : undefined);
    const dateConds: SQL[] = [];
    if (startDate) dateConds.push(gte(schema.cartAbandonments.updatedAt, nigeriaDayStart(startDate)));
    if (endDate) dateConds.push(lte(schema.cartAbandonments.updatedAt, nigeriaDayEnd(endDate)));
    const pendingRes = await this.db
      .select({ count: count() })
      .from(schema.cartAbandonments)
      .leftJoin(schema.campaigns, eq(schema.cartAbandonments.campaignId, schema.campaigns.id))
      .where(and(eq(schema.cartAbandonments.status, 'PENDING'), branchCond, ...dateConds));

    // Use the same openCartConditions as listAbandoned so the count matches the list.
    const abandonedRes = await this.db
      .select({ count: count() })
      .from(schema.cartAbandonments)
      .leftJoin(schema.campaigns, eq(schema.cartAbandonments.campaignId, schema.campaigns.id))
      .where(and(...this.openCartConditions({ branchId, effectiveBranchIds, startDate, endDate })));

    return {
      pending: pendingRes[0]?.count ?? 0,
      abandonedOpen: abandonedRes[0]?.count ?? 0,
    };
  }

  /**
   * WHERE conditions for an "open cart" — the SINGLE source of truth shared by
   * the "Open carts" KPI (`countAbandoned`) and the cart list (`listAbandoned`)
   * so the count can never disagree with what the list shows.
   *
   * An open cart is one that is `ABANDONED` (aged out by the cron) AND has not
   * produced an order. Two independent "became an order" checks — a cart drops
   * out if EITHER matches, so a completed cart can never linger as "open":
   *   1. The hard back-link `orders.cart_id` (set when the order carried the
   *      cartId, or via CS-led recovery).
   *   2. A content match — an order on the SAME campaign + customer phone +
   *      product, created at/after the cart. This catches "ghost" carts whose
   *      cart↔order link was never recorded (edge cart-save raced the submit,
   *      so neither `orders.cart_id` nor the `CONVERTED` flip happened). The
   *      `created_at` bound keeps a repeat customer's brand-new cart from being
   *      hidden by their own older order.
   *
   * PENDING carts (customer still typing) and CONVERTED carts are not "open".
   */
  /**
   * Base conditions for abandoned-cart queries: ABANDONED status + branch/MB/date
   * scoping. Shared by the count and list so they always agree.
   */
  private abandonedCartConditions(opts: {
    mediaBuyerId?: string | null;
    branchId?: string | null;
    effectiveBranchIds?: string[] | null;
    startDate?: string | null;
    endDate?: string | null;
  }): SQL[] {
    const conditions: SQL[] = [
      eq(schema.cartAbandonments.status, 'ABANDONED'),
    ];
    if (opts.mediaBuyerId) {
      if (opts.mediaBuyerId === '__system__') {
        conditions.push(isNull(schema.campaigns.mediaBuyerId));
      } else {
        conditions.push(eq(schema.campaigns.mediaBuyerId, opts.mediaBuyerId));
      }
    }
    if (opts.branchId) {
      conditions.push(eq(schema.campaigns.branchId, opts.branchId));
    } else if (opts.effectiveBranchIds && opts.effectiveBranchIds.length > 0) {
      conditions.push(inArray(schema.campaigns.branchId, opts.effectiveBranchIds));
    }
    if (opts.startDate) {
      conditions.push(gte(schema.cartAbandonments.updatedAt, nigeriaDayStart(opts.startDate)));
    }
    if (opts.endDate) {
      conditions.push(lte(schema.cartAbandonments.updatedAt, nigeriaDayEnd(opts.endDate)));
    }
    return conditions;
  }

  /**
   * Stricter conditions for genuinely "open" carts — excludes carts that have
   * been recovered into orders, follow-ups, or cart orders. Used by
   * `countAbandoned` (the open-cart KPI on the Cart Orders page).
   */
  private openCartConditions(opts: {
    mediaBuyerId?: string | null;
    branchId?: string | null;
    effectiveBranchIds?: string[] | null;
    startDate?: string | null;
    endDate?: string | null;
  }): SQL[] {
    return [
      ...this.abandonedCartConditions(opts),
      sql`NOT EXISTS (SELECT 1 FROM orders o WHERE o.cart_id = ${schema.cartAbandonments.id})`,
      sql`NOT EXISTS (
        SELECT 1 FROM orders o
        JOIN order_items oi ON oi.order_id = o.id
        WHERE o.campaign_id = ${schema.cartAbandonments.campaignId}
          AND o.customer_phone_hash = ${schema.cartAbandonments.customerPhoneHash}
          AND oi.product_id = ${schema.cartAbandonments.productId}
          AND o.created_at >= ${schema.cartAbandonments.createdAt}
      )`,
      sql`NOT EXISTS (SELECT 1 FROM follow_up_orders fu WHERE fu.cart_id = ${schema.cartAbandonments.id})`,
      sql`NOT EXISTS (SELECT 1 FROM cart_orders co WHERE co.source_cart_id = ${schema.cartAbandonments.id})`,
    ];
  }

  /**
   * Count open (un-recovered) carts — optionally scoped to one media buyer
   * and/or branch via the cart's campaign. Powers the "Open carts" KPI on the
   * Marketing Orders overview strip. Uses the exact same WHERE clause as
   * `listAbandoned` (see `openCartConditions`) so the KPI always equals the
   * number of rows the cart list shows.
   */
  async countAbandoned(
    opts: { mediaBuyerId?: string | null; branchId?: string | null; effectiveBranchIds?: string[] | null; startDate?: string | null; endDate?: string | null } = {},
  ): Promise<number> {
    const res = await this.db
      .select({ count: count() })
      .from(schema.cartAbandonments)
      .leftJoin(
        schema.campaigns,
        eq(schema.cartAbandonments.campaignId, schema.campaigns.id),
      )
      .where(and(...this.openCartConditions(opts)));
    return Number(res[0]?.count ?? 0);
  }

  /**
   * Count ALL abandoned carts (regardless of recovery status) — for the
   * Marketing Orders "Cart Abandonment" stat strip. Includes carts already
   * pulled into Cart Orders so marketers see the full abandonment volume.
   * Excludes PENDING (still typing) and CONVERTED (completed the form).
   */
  /**
   * Every form entry in the period, split by what it BECAME.
   *
   * Marketing only ever sees the survivors — the orders. This answers the
   * other half: of everyone who started the form, how many converted, how many
   * are still open, and how many walked away. The three cart statuses
   * (PENDING / CONVERTED / ABANDONED) partition the table exactly, so the
   * parts always sum to the total with no double-counting.
   *
   * Scoping is identical to countAllCarts/countAbandoned (media buyer + branch
   * via the cart's campaign, effectiveBranchIds for company isolation), so the
   * numbers are directly comparable with the rest of the Marketing Orders strip.
   *
   * NOTE: dated on updated_at, matching countAllCarts — a cart touched today
   * counts today, because a cart row is rewritten as the customer types.
   */
  async getEntryBreakdown(
    opts: {
      mediaBuyerId?: string | null;
      branchId?: string | null;
      effectiveBranchIds?: string[] | null;
      startDate?: string | null;
      endDate?: string | null;
      /** Country filter(s) (currency codes); every code must match. Empty/absent = all countries. */
      currencyCodes?: string[] | null;
      /** Marketing Orders Form filter: only this campaign's carts. */
      campaignId?: string | null;
      /** Marketing Orders Product filter: only carts for this product. */
      productId?: string | null;
    } = {},
  ): Promise<{ converted: number; pending: number; abandoned: number; blocked: number; cleared: number; total: number }> {
    const conditions: SQL[] = [];
    if (opts.mediaBuyerId) {
      if (opts.mediaBuyerId === '__system__') {
        conditions.push(isNull(schema.campaigns.mediaBuyerId));
      } else {
        conditions.push(eq(schema.campaigns.mediaBuyerId, opts.mediaBuyerId));
      }
    }
    if (opts.branchId) {
      conditions.push(eq(schema.campaigns.branchId, opts.branchId));
    } else if (opts.effectiveBranchIds && opts.effectiveBranchIds.length > 0) {
      conditions.push(inArray(schema.campaigns.branchId, opts.effectiveBranchIds));
    }
    if (opts.startDate) {
      conditions.push(gte(schema.cartAbandonments.updatedAt, nigeriaDayStart(opts.startDate)));
    }
    if (opts.endDate) {
      conditions.push(lte(schema.cartAbandonments.updatedAt, nigeriaDayEnd(opts.endDate)));
    }
    conditions.push(...this.cartCountryConditions(opts.currencyCodes));
    conditions.push(...this.cartFormFilterConditions(opts));
    const rows = await this.db
      .select({ status: schema.cartAbandonments.status, count: count() })
      .from(schema.cartAbandonments)
      .leftJoin(schema.campaigns, eq(schema.cartAbandonments.campaignId, schema.campaigns.id))
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .groupBy(schema.cartAbandonments.status);
    const by = (s: string) => Number(rows.find((r) => r.status === s)?.count ?? 0);
    const converted = by('CONVERTED');
    const pending = by('PENDING');
    const abandoned = by('ABANDONED');

    // Submissions the dedup guard refused, and repeat orders the clean-up
    // removed. Neither is a cart_abandonments row, so this is a FOURTH destination rather than
    // a slice of the three above. Scoped the same way (media buyer + branch +
    // date) so it stays comparable with the rest of the strip.
    const cfaConditions: SQL[] = [];
    if (opts.mediaBuyerId && opts.mediaBuyerId !== '__system__') {
      cfaConditions.push(eq(schema.crossFunnelAttempts.mediaBuyerId, opts.mediaBuyerId));
    }
    if (opts.branchId) {
      cfaConditions.push(eq(schema.crossFunnelAttempts.branchId, opts.branchId));
    } else if (opts.effectiveBranchIds && opts.effectiveBranchIds.length > 0) {
      cfaConditions.push(inArray(schema.crossFunnelAttempts.branchId, opts.effectiveBranchIds));
    }
    if (opts.startDate) {
      cfaConditions.push(gte(schema.crossFunnelAttempts.attemptedAt, nigeriaDayStart(opts.startDate)));
    }
    if (opts.endDate) {
      cfaConditions.push(lte(schema.crossFunnelAttempts.attemptedAt, nigeriaDayEnd(opts.endDate)));
    }
    if (opts.campaignId) cfaConditions.push(eq(schema.crossFunnelAttempts.campaignId, opts.campaignId));
    if (opts.productId) cfaConditions.push(eq(schema.crossFunnelAttempts.productId, opts.productId));
    // Blocked attempts have no currency: place them by their form's country.
    for (const code of normalizeCountryCodes(opts.currencyCodes)) {
      cfaConditions.push(
        inArray(
          schema.crossFunnelAttempts.campaignId,
          this.db
            .select({ id: schema.campaigns.id })
            .from(schema.campaigns)
            .where(sql`${campaignCurrencyCodeSql(schema.campaigns.formConfig, schema.campaigns.branchId)} = ${code}`),
        ),
      );
    }
    // Two kinds of row live in cross_funnel_attempts: a submit that was refused
    // (no order), and a repeat ORDER the duplicate clean-up removed later
    // (duplicate_order_id set). The second was created, flagged and shown, so it
    // must never be counted as "blocked" (CEO 2026-12-17: 250 repeats in Dec
    // 12 to 17 were all created orders, the page called them blocked).
    const [cfaRow] = await this.db
      .select({
        blocked: sql<number>`count(*) FILTER (WHERE ${schema.crossFunnelAttempts.duplicateOrderId} IS NULL)`,
        cleared: sql<number>`count(*) FILTER (WHERE ${schema.crossFunnelAttempts.duplicateOrderId} IS NOT NULL)`,
      })
      .from(schema.crossFunnelAttempts)
      .where(cfaConditions.length > 0 ? and(...cfaConditions) : undefined);
    const blocked = Number(cfaRow?.blocked ?? 0);
    const cleared = Number(cfaRow?.cleared ?? 0);

    return {
      converted,
      pending,
      abandoned,
      blocked,
      cleared,
      total: converted + pending + abandoned + blocked + cleared,
    };
  }

  /** Marketing Orders Form / Product filters on cart_abandonments. */
  private cartFormFilterConditions(opts: { campaignId?: string | null; productId?: string | null }): SQL[] {
    const conditions: SQL[] = [];
    if (opts.campaignId) conditions.push(eq(schema.cartAbandonments.campaignId, opts.campaignId));
    if (opts.productId) conditions.push(eq(schema.cartAbandonments.productId, opts.productId));
    return conditions;
  }

  /**
   * Country filter for cart_abandonments (joined to campaigns). A cart's country
   * is the currency the customer picked; a phone-only save made before any
   * currency was picked falls back to the form's country.
   */
  private cartCountryConditions(codes: string[] | null | undefined): SQL[] {
    return normalizeCountryCodes(codes).map(
      (code) =>
        sql`upper(coalesce(${schema.cartAbandonments.currencyCode}, ${campaignCurrencyCodeSql(schema.campaigns.formConfig, schema.campaigns.branchId)})) = ${code}`,
    );
  }

  async countAllCarts(
    opts: {
      mediaBuyerId?: string | null;
      branchId?: string | null;
      effectiveBranchIds?: string[] | null;
      startDate?: string | null;
      endDate?: string | null;
      /** Country filter(s) (currency codes); every code must match. Empty/absent = all countries. */
      currencyCodes?: string[] | null;
      /** Marketing Orders Form filter: only this campaign's carts. */
      campaignId?: string | null;
      /** Marketing Orders Product filter: only carts for this product. */
      productId?: string | null;
      /**
       * Which abandoned forms to count. 'form' (default) = carts from our own
       * forms (cart_abandonments). 'external' = an MB's external Sheet form
       * "Cart Abandonment" rows. 'all' = both. See `externalCartConditions`.
       */
      sources?: CartSources;
    } = {},
  ): Promise<number> {
    const sources = opts.sources ?? 'form';
    const [formCount, externalCount] = await Promise.all([
      sources === 'external' ? Promise.resolve(0) : this.countFormCarts(opts),
      sources === 'form' ? Promise.resolve(0) : this.countExternalCarts(opts),
    ]);
    return formCount + externalCount;
  }

  private async countFormCarts(opts: {
    mediaBuyerId?: string | null;
    branchId?: string | null;
    effectiveBranchIds?: string[] | null;
    startDate?: string | null;
    endDate?: string | null;
    currencyCodes?: string[] | null;
    campaignId?: string | null;
    productId?: string | null;
  }): Promise<number> {
    const conditions: SQL[] = [
      eq(schema.cartAbandonments.status, 'ABANDONED'),
    ];
    if (opts.mediaBuyerId) {
      if (opts.mediaBuyerId === '__system__') {
        conditions.push(isNull(schema.campaigns.mediaBuyerId));
      } else {
        conditions.push(eq(schema.campaigns.mediaBuyerId, opts.mediaBuyerId));
      }
    }
    if (opts.branchId) {
      conditions.push(eq(schema.campaigns.branchId, opts.branchId));
    } else if (opts.effectiveBranchIds && opts.effectiveBranchIds.length > 0) {
      conditions.push(inArray(schema.campaigns.branchId, opts.effectiveBranchIds));
    }
    if (opts.startDate) {
      conditions.push(gte(schema.cartAbandonments.updatedAt, nigeriaDayStart(opts.startDate)));
    }
    if (opts.endDate) {
      conditions.push(lte(schema.cartAbandonments.updatedAt, nigeriaDayEnd(opts.endDate)));
    }
    conditions.push(...this.cartCountryConditions(opts.currencyCodes));
    conditions.push(...this.cartFormFilterConditions(opts));
    const res = await this.db
      .select({ count: count() })
      .from(schema.cartAbandonments)
      .leftJoin(schema.campaigns, eq(schema.cartAbandonments.campaignId, schema.campaigns.id))
      .where(and(...conditions));
    return Number(res[0]?.count ?? 0);
  }

  // ── External form cart abandonments ─────────────────────────────────

  /**
   * "Cart Abandonment" rows from an MB's external Sheet form (owner
   * 2026-12-14). The Sheet sends them straight in as a cart order for CS, so
   * they never get a cart_abandonments row and the MB could not see them.
   * One definition, shared by the count and the list so the tile and its list
   * agree: rows that made a cart order (result CREATED; a resend or a
   * duplicate of an existing order is not a new abandoned form), credited to
   * the row's MB, dated when we received the row, scoped by the cart order's
   * branch (the MB's branch) and country. External forms have no campaign, so
   * a Form filter leaves them all out.
   * Query alias: `r` = external_order_rows, `co` = cart_orders.
   */
  private externalCartConditions(opts: ExternalCartScope): SQL {
    const c: SQL[] = [sql`r.kind = 'CART'`, sql`r.result = 'CREATED'`];
    if (opts.mediaBuyerId) {
      c.push(opts.mediaBuyerId === '__system__' ? sql`false` : sql`r.media_buyer_id = ${opts.mediaBuyerId}::uuid`);
    }
    if (opts.branchId) {
      c.push(sql`co.branch_id = ${opts.branchId}::uuid`);
    } else if (opts.effectiveBranchIds && opts.effectiveBranchIds.length > 0) {
      c.push(sql`co.branch_id IN (${sql.join(opts.effectiveBranchIds.map((id) => sql`${id}::uuid`), sql`, `)})`);
    }
    if (opts.startDate) c.push(sql`r.created_at >= ${nigeriaDayStart(opts.startDate).toISOString()}::timestamptz`);
    if (opts.endDate) c.push(sql`r.created_at <= ${nigeriaDayEnd(opts.endDate).toISOString()}::timestamptz`);
    for (const code of normalizeCountryCodes(opts.currencyCodes)) {
      c.push(sql`upper(co.currency_code) = ${code}`);
    }
    if (opts.campaignId) c.push(sql`false`);
    if (opts.productId) {
      c.push(sql`EXISTS (SELECT 1 FROM cart_order_items ci WHERE ci.cart_order_id = co.id AND ci.product_id = ${opts.productId}::uuid)`);
    }
    const search = opts.search?.trim();
    if (search) c.push(sql`co.customer_name ILIKE ${`%${search}%`}`);
    return sql.join(c, sql` AND `);
  }

  private async countExternalCarts(opts: ExternalCartScope): Promise<number> {
    const rows = (await this.db.execute(sql`
      SELECT count(*)::int AS n
      FROM external_order_rows r
      JOIN cart_orders co ON co.id = r.order_id
      WHERE ${this.externalCartConditions(opts)}
    `)) as unknown as Array<{ n: number }>;
    return Number(rows[0]?.n ?? 0);
  }
}

/** Which abandoned forms a cart count or list covers. */
export type CartSources = 'form' | 'external' | 'all';

type ExternalCartScope = {
  mediaBuyerId?: string | null;
  branchId?: string | null;
  effectiveBranchIds?: string[] | null;
  startDate?: string | null;
  endDate?: string | null;
  currencyCodes?: string[] | null;
  campaignId?: string | null;
  productId?: string | null;
  search?: string | null;
};

/** Distinct, upper-cased, non-empty currency codes. */
function normalizeCountryCodes(codes: string[] | null | undefined): string[] {
  return [...new Set((codes ?? []).map((c) => c.trim().toUpperCase()).filter(Boolean))];
}
