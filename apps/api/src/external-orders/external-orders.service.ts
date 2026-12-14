import { Inject, Injectable } from '@nestjs/common';
import { matchProduct } from './product-match';
import { createHash } from 'crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { db as schema, SYSTEM_ACTOR_ID, type CreateOrderInput } from '@yannis/shared';
import { DRIZZLE } from '../database/database.tokens';
import { withActor } from '../common/db/with-actor';
import { OrdersService, type OfferCheckResult } from '../orders/orders.service';
import { CartOrdersService } from '../cart-orders/cart-orders.service';
import { EXTERNAL_FORM_CAPTURE_SOURCE } from '../cart-orders/unsubmitted-form';
import { CacheService } from '../common/cache/cache.service';
import { trackingFrom, type ExternalOrderRow } from './external-order-row.schema';

/**
 * External order form intake (owner 2026-12-08).
 *
 * MBs take orders on an external form; every submit is a Google Sheet row, and
 * the Sheet script POSTs each row here. Rules:
 * - A row is identified by its `rowid`: the same rowid never creates a second
 *   order (resync is safe). Tracked in external_order_rows (0376).
 * - status "Order" → a normal funnel order (orders.create, edge-form), credited
 *   to the MB, marked capture_source = EXTERNAL_FORM (internal only).
 * - status "Cart Abandonment" → a cart order in Cart Orders for CS, credited to
 *   the MB, with no source cart and no form. When the same customer later
 *   submits, orders.create closes it as superseded (existing cart rule).
 * - Never refuses a valid row over price: a cost that is not one of the
 *   product's offers is created with "Check price" (orders.offer_check).
 * - An unknown MB email or product is answered 422 so the row stays unsent in
 *   the Sheet and goes through on resync once fixed (nothing is lost).
 */

export type IntakeResult =
  | { http: 200; body: { status: 'created' | 'exists' | 'duplicate'; orderNumber: number | null; type: 'order' | 'cart' } }
  | { http: 409; body: { status: 'in_progress'; message: string } }
  | { http: 422; body: { status: 'unknown_mb' | 'unknown_product'; message: string } };

type Tier = { label: string; quantity: number; prices: Record<string, number> };

@Injectable()
export class ExternalOrdersService {
  constructor(
    @Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>,
    private readonly ordersService: OrdersService,
    private readonly cartOrdersService: CartOrdersService,
    private readonly cache: CacheService,
  ) {}

  static hashKey(key: string): string {
    return createHash('sha256').update(key.trim()).digest('hex');
  }

  /** The active key row for a raw API key, or null. */
  async authenticate(rawKey: string | undefined): Promise<typeof schema.externalApiKeys.$inferSelect | null> {
    if (!rawKey || rawKey.trim().length < 16) return null;
    const [row] = await this.db
      .select()
      .from(schema.externalApiKeys)
      .where(and(eq(schema.externalApiKeys.keyHash, ExternalOrdersService.hashKey(rawKey)), eq(schema.externalApiKeys.active, true)))
      .limit(1);
    if (!row) return null;
    void withActor(this.db, { id: SYSTEM_ACTOR_ID }, (tx) =>
      tx.update(schema.externalApiKeys).set({ lastUsedAt: new Date() }).where(eq(schema.externalApiKeys.id, row.id)),
    ).catch(() => {});
    return row;
  }

  // ── Products list ────────────────────────────────────────────────────

  /** Active products with their offers (label, quantity, cost per currency). All companies when the key has no company. */
  async listProducts(defaultBranchId: string | null) {
    const groupId = defaultBranchId ? await this.companyOf(defaultBranchId) : null;
    const products = (await this.db.execute(sql`
      SELECT p.id, p.name, g.name AS company FROM products p
      LEFT JOIN branch_groups g ON g.id = p.group_id
      WHERE p.status = 'ACTIVE' AND ${groupId ? sql`p.group_id = ${groupId}` : sql`true`}
      ORDER BY g.name, p.name
    `)) as unknown as Array<{ id: string; name: string; company: string | null }>;
    const out: Array<{ company: string | null; product_name: string; offers: Array<{ offer: string; quantity: number; cost: number; prices: Record<string, number> }> }> = [];
    for (const p of products) {
      const tiers = await this.tiersForProduct(p.id);
      out.push({
        company: p.company,
        product_name: p.name,
        offers: tiers.map((t) => ({ offer: t.label, quantity: t.quantity, cost: t.prices.NGN ?? Object.values(t.prices)[0] ?? 0, prices: t.prices })),
      });
    }
    return out;
  }

  /**
   * Offer tiers of a product, same sources as the cart line price
   * (cart-line-price.ts): offer_group_items, offer_templates, products.offers,
   * base sale price. Prices keyed by currency (NGN = base price).
   */
  private async tiersForProduct(productId: string): Promise<Tier[]> {
    const rows = await this.db.execute(sql`
      SELECT 'g:' || ogi.id AS k, ogi.label, ogi.quantity, ogi.price::float8 AS ngn,
             (SELECT jsonb_object_agg(gp.currency_code, gp.price::float8) FROM offer_group_item_prices gp
               WHERE gp.offer_group_item_id = ogi.id AND gp.price > 0) AS local
      FROM offer_group_items ogi JOIN offer_groups og ON og.id = ogi.offer_group_id
      WHERE ogi.product_id = ${productId} AND ogi.status = 'ACTIVE' AND og.status = 'ACTIVE'
      UNION ALL
      SELECT 't:' || ot.id, ot.name, ot.quantity, ot.price::float8,
             (SELECT jsonb_object_agg(tp.currency_code, tp.price::float8) FROM offer_template_prices tp
               WHERE tp.offer_template_id = ot.id AND tp.price > 0)
      FROM offer_templates ot
      WHERE ot.product_id = ${productId} AND ot.status = 'ACTIVE'
    `) as unknown as Array<{ k: string; label: string; quantity: number | null; ngn: number; local: Record<string, number> | null }>;

    let tiers: Tier[] = rows.map((r) => ({
      label: r.label.trim(),
      quantity: r.quantity && r.quantity >= 1 ? r.quantity : 1,
      prices: { ...(r.local ?? {}), ...(r.ngn > 0 ? { NGN: r.ngn } : {}) },
    }));
    if (tiers.length === 0) {
      const [p] = await this.db
        .select({ offers: schema.products.offers, base: schema.products.baseSalePrice })
        .from(schema.products)
        .where(eq(schema.products.id, productId))
        .limit(1);
      const embedded = (p?.offers ?? []) as Array<{ label?: string; qty?: number; price?: string | number }>;
      tiers = Array.isArray(embedded)
        ? embedded
            .filter((o) => Number(o.price) > 0)
            .map((o) => ({ label: String(o.label ?? 'Offer').trim(), quantity: o.qty && o.qty >= 1 ? o.qty : 1, prices: { NGN: Number(o.price) } }))
        : [];
      if (tiers.length === 0 && p && Number(p.base) > 0) tiers = [{ label: 'Standard', quantity: 1, prices: { NGN: Number(p.base) } }];
    }
    // Same label + quantity + price listed by two sources: keep one.
    const seen = new Set<string>();
    return tiers.filter((t) => {
      const key = `${t.label}|${t.quantity}|${JSON.stringify(t.prices)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  // ── Intake ───────────────────────────────────────────────────────────

  async intake(apiKey: typeof schema.externalApiKeys.$inferSelect, row: ExternalOrderRow): Promise<IntakeResult> {
    const kind: 'ORDER' | 'CART' = row.isCart ? 'CART' : 'ORDER';
    const type = kind === 'CART' ? 'cart' : 'order';

    // Resend of a row we already have → same answer, nothing changes.
    const existing = await this.findRow(apiKey.id, row.rowid);
    if (existing) {
      await this.traceReusedRowid(existing, row);
      return this.answerExisting(existing, type);
    }

    // Resolve before claiming the rowid, so a 422 leaves nothing behind.
    const mb = await this.resolveMediaBuyer(row.mbid);
    if (!mb) {
      return { http: 422, body: { status: 'unknown_mb', message: `No active CRM user matches mbid "${row.mbid}". It must start with the MB's CRM login email.` } };
    }
    // A cart needs only name + phone (owner 2026-12-12): a missing or unknown
    // product makes a cart order without a product line, CS picks it on the call.
    const product = row.productName ? await this.resolveProduct(row.productName, mb.id, mb.groupId) : null;
    if (!product && kind === 'ORDER') {
      return { http: 422, body: { status: 'unknown_product', message: `No active product named "${row.productName}" in this MB's company. Use a name from GET /api/external/products.` } };
    }

    // Claim the rowid. A concurrent request for the same row gets 409 and retries.
    const claimed = (await this.db.execute(sql`
      INSERT INTO external_order_rows (api_key_id, row_id, kind, media_buyer_id)
      VALUES (${apiKey.id}, ${row.rowid}, ${kind}, ${mb.id})
      ON CONFLICT ON CONSTRAINT external_order_rows_key_row_uidx DO NOTHING
      RETURNING id
    `)) as unknown as Array<{ id: string }>;
    const ledgerId = claimed[0]?.id;
    if (!ledgerId) {
      const again = await this.findRow(apiKey.id, row.rowid);
      return again ? this.answerExisting(again, type) : { http: 409, body: { status: 'in_progress', message: 'This row is being processed. Retry shortly.' } };
    }

    try {
      // Script-only tracking: the form's script beaconed its signals on submit;
      // match them to this row by phone (30 min) unless the row carries its own.
      const signalId = row.tracking.deviceId ? null : await this.takeSignal(row);
      const tiers = product ? await this.tiersForProduct(product.id) : [];
      const currency = row.currency;
      // Cart row with no cost: price it from the product's offer for that
      // quantity (else its first offer), like a cart from our own form.
      const cartPriceTier = kind === 'CART' && !(row.cost > 0)
        ? (tiers.find((t) => t.quantity === row.quantity && t.prices[currency] != null) ?? tiers.find((t) => t.prices[currency] != null) ?? null)
        : null;
      const cost = cartPriceTier ? (cartPriceTier.prices[currency] ?? 0) : row.cost;
      const quantity = cartPriceTier ? cartPriceTier.quantity : row.quantity;
      const tier = cartPriceTier ?? tiers.find((t) => t.quantity === row.quantity && Math.abs((t.prices[currency] ?? -1) - row.cost) < 0.02) ?? null;
      const flags: string[] = tier || !product ? [] : ['CHECK_PRICE'];
      if (!product) flags.push('NO_PRODUCT');
      const offerLabel = tier?.label ?? (row.unit ? `${row.quantity} ${row.unit}` : undefined);

      let result: { orderId: string | null; duplicate: boolean };
      if (kind === 'ORDER' && product) {
        const offerCheck: OfferCheckResult | null = tier
          ? null
          : {
              code: 'PRICE_NOT_IN_OFFERS',
              detail: `External form: x${row.quantity} at ${row.cost} ${currency}. Active offers: ${
                tiers.slice(0, 6).map((t) => `"${t.label}" x${t.quantity} at ${t.prices[currency] ?? '-'}`).join('; ') || 'none'
              }.`,
            };
        result = await this.createOrder(row, mb.id, mb.branchId, product.id, offerLabel, currency, offerCheck);
      } else {
        result = await this.createCartOrder({ ...row, cost, quantity }, mb.id, mb.branchId, product?.id ?? null, offerLabel, currency);
      }

      const orderNumber = result.orderId ? await this.orderNumberOf(result.orderId) : null;
      await this.db.execute(sql`
        UPDATE external_order_rows
        SET result = ${result.duplicate ? 'DUPLICATE' : 'CREATED'}, order_id = ${result.orderId},
            order_number = ${orderNumber}, flags = ${sql.raw(`ARRAY[${flags.map((f) => `'${f}'`).join(',')}]::text[]`)},
            device_id = ${row.tracking.deviceId}, user_agent = ${row.tracking.userAgent},
            fill_seconds = ${row.tracking.fillSeconds}, tries = ${row.tracking.tries},
            device_submits = ${row.tracking.deviceSubmits}, keys_typed = ${row.tracking.keysTyped},
            pasted = ${row.tracking.pasted}
        WHERE id = ${ledgerId}
      `);
      if (signalId) {
        await this.db.execute(sql`UPDATE external_form_signals SET matched_row_id = ${ledgerId} WHERE id = ${signalId}`);
      }
      await this.cache.delPattern('cache:orders:aggregates:*').catch(() => {});
      return { http: 200, body: { status: result.duplicate ? 'duplicate' : 'created', orderNumber, type } };
    } catch (err) {
      // Free the rowid so the Sheet's next resend retries cleanly.
      await this.db.execute(sql`DELETE FROM external_order_rows WHERE id = ${ledgerId}`).catch(() => {});
      throw err;
    }
  }

  private async createOrder(
    row: ExternalOrderRow,
    mediaBuyerId: string,
    mbBranchId: string | null,
    productId: string,
    offerLabel: string | undefined,
    currency: string,
    offerCheck: OfferCheckResult | null,
  ): Promise<{ orderId: string | null; duplicate: boolean }> {
    // Double-tap guard. orders.create only runs its 2-minute "same phone, same
    // form" guard when there is a campaign, and external rows have none. Two
    // Sheet rows (two rowids) from one customer pressing submit twice would
    // otherwise make two orders: same phone + product from an external form
    // within 2 minutes returns the first order. Same MB only (CEO 2026-12-11,
    // catch all): another MB's row for the same customer is not a double tap,
    // it becomes its own order, flagged by the intake duplicate rule. Exact
    // repeats only (same quantity and total, CEO 2026-12-11 "allow all"): a
    // second order with another quantity or price is created and flagged.
    const phoneHash = this.ordersService.hashPhone(row.phone);
    const [recent] = (await this.db.execute(sql`
      SELECT o.id FROM orders o
      WHERE o.customer_phone_hash = ${phoneHash}
        AND o.capture_source = ${EXTERNAL_FORM_CAPTURE_SOURCE}
        AND o.deleted_at IS NULL AND o.status NOT IN ('DELETED', 'CANCELLED')
        AND o.created_at >= now() - interval '2 minutes'
        AND o.media_buyer_id = ${mediaBuyerId}
        AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.product_id = ${productId}
                    AND oi.quantity = ${row.quantity})
        AND (SELECT count(*) FROM order_items oi WHERE oi.order_id = o.id) = 1
        AND round(o.total_amount * 100) = round(${row.cost}::numeric * 100)
      ORDER BY o.created_at DESC LIMIT 1
    `)) as unknown as Array<{ id: string }>;
    if (recent) {
      await this.recordSkipped(row, mediaBuyerId, mbBranchId, productId, recent.id, phoneHash);
      return { orderId: recent.id, duplicate: true };
    }

    const input: CreateOrderInput = {
      mediaBuyerId,
      customerName: row.name,
      customerPhoneHash: phoneHash,
      customerPhone: row.phone,
      customerAddress: row.address,
      deliveryAddress: row.address,
      deliveryState: row.state || undefined,
      deliveryNotes: row.laterDetails || undefined,
      customerGender: row.gender || undefined,
      preferredDeliveryDate: row.deliveryTime || undefined,
      customerEmail: row.email || undefined,
      paymentMethod: 'PAY_ON_DELIVERY',
      items: [{ productId, quantity: row.quantity, unitPrice: row.cost, offerLabel }],
      totalAmount: row.cost,
      currencyCode: currency,
      // Device from the tracking script: the Typed in tag counts customers per device.
      sessionId: externalSessionId(row),
    } as CreateOrderInput;
    const res = await this.ordersService.create(input, null, 'edge-form', {
      captureSource: EXTERNAL_FORM_CAPTURE_SOURCE,
      offerCheck,
    });
    if (res.duplicateRecorded) return { orderId: null, duplicate: true };
    return { orderId: res.id ?? null, duplicate: !!res.alreadySubmitted };
  }

  /**
   * Cart order with no source cart and no form, credited to the MB. Skipped as
   * a duplicate when the same phone already has a live order or cart order for
   * this product in the last 24 hours.
   */
  private async createCartOrder(
    row: ExternalOrderRow,
    mediaBuyerId: string,
    mbBranchId: string | null,
    productId: string | null,
    offerLabel: string | undefined,
    currency: string,
  ): Promise<{ orderId: string | null; duplicate: boolean }> {
    const phoneHash = this.ordersService.hashPhone(row.phone);
    const tail = row.phone.replace(/\D/g, '').slice(-9);
    const [dupe] = (await this.db.execute(sql`
      SELECT o.id FROM all_orders o
      WHERE (${productId}::uuid IS NULL
             OR EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.product_id = ${productId}::uuid))
        AND o.deleted_at IS NULL AND o.status NOT IN ('DELETED', 'CANCELLED')
        AND o.created_at >= now() - interval '24 hours'
        AND (o.customer_phone_hash = ${phoneHash}
             OR (length(${tail}) = 9 AND right(regexp_replace(coalesce(o.customer_phone, ''), '\\D', '', 'g'), 9) = ${tail}))
      ORDER BY o.created_at DESC LIMIT 1
    `)) as unknown as Array<{ id: string }>;
    if (dupe) {
      if (productId) await this.recordSkipped(row, mediaBuyerId, mbBranchId, productId, dupe.id, phoneHash);
      return { orderId: dupe.id, duplicate: true };
    }

    const routing = mbBranchId ? await this.cartOrdersService.resolveRoutingBranch(mbBranchId, currency) : null;
    const servicingBranchId = routing?.branchId ?? mbBranchId;
    const orderId = await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
      const [created] = (await tx.execute(sql`
        INSERT INTO cart_orders (
          id, media_buyer_id, status, customer_name, customer_phone_hash, customer_phone,
          customer_address, delivery_address, total_amount, delivery_notes, delivery_state,
          customer_gender, preferred_delivery_date, payment_method, customer_email,
          order_source, branch_id, servicing_branch_id, routing_rule_id, routing_team_id, currency_code
        ) VALUES (
          uuidv7(), ${mediaBuyerId}, 'UNPROCESSED', ${row.name}, ${phoneHash}, ${row.phone},
          ${row.address}, ${row.address}, ${productId && row.cost > 0 ? sql`${row.cost}::numeric` : null}, ${row.laterDetails || null}, ${row.state || null},
          ${row.gender || null}, ${row.deliveryTime || null}, 'PAY_ON_DELIVERY', ${row.email || null},
          'online', ${mbBranchId}, ${servicingBranchId}, ${routing?.ruleId ?? null}, ${routing?.teamId ?? null}, ${currency}
        )
        RETURNING id
      `)) as unknown as Array<{ id: string }>;
      const id = created!.id;
      const sessionId = externalSessionId(row);
      if (sessionId) await tx.execute(sql`UPDATE all_orders SET session_id = ${sessionId} WHERE id = ${id}`);
      if (productId) {
        await tx.execute(sql`
          INSERT INTO cart_order_items (id, cart_order_id, product_id, quantity, unit_price, offer_label)
          VALUES (uuidv7(), ${id}, ${productId}, ${row.quantity}, ${row.cost}::numeric, ${offerLabel ?? null})
        `);
      }
      await tx.execute(sql`
        INSERT INTO cart_order_timeline_events (id, cart_order_id, event_type, actor_name, description, metadata, branch_id)
        VALUES (uuidv7(), ${id}, 'ORDER_RECEIVED', 'System', ${productId ? 'Cart order received from an external form.' : `Cart order received from an external form without a known product${row.productName ? ` ("${row.productName.slice(0, 80)}")` : ''}. Choose the product on the call.`},
                ${JSON.stringify({ source: EXTERNAL_FORM_CAPTURE_SOURCE, rowId: row.rowid })}::jsonb, ${servicingBranchId})
      `);
      return id;
    });
    return { orderId, duplicate: false };
  }

  // ── Tracking script signals (script-only mode) ───────────────────────

  /**
   * The newest unmatched signal for this row's phone from the last 30 minutes:
   * copies it onto row.tracking and returns its id (marked matched by the caller).
   */
  private async takeSignal(row: ExternalOrderRow): Promise<string | null> {
    try {
      const tailHash = phoneTailHash(row.phone);
      if (!tailHash) return null;
      const [sig] = (await this.db.execute(sql`
        SELECT id, device_id, user_agent, fill_seconds, tries, device_submits, keys_typed, pasted
        FROM external_form_signals
        WHERE phone_tail_hash = ${tailHash} AND matched_row_id IS NULL AND created_at >= now() - interval '30 minutes'
        ORDER BY created_at DESC LIMIT 1
      `)) as unknown as Array<Record<string, unknown> & { id: string }>;
      if (!sig) return null;
      row.tracking = trackingFrom(sig);
      return row.tracking.deviceId ? sig.id : null;
    } catch {
      return null; // tracking never changes the intake answer
    }
  }

  /**
   * POST /api/external/track: the script's beacon on submit. Stores the
   * signals (phone only as a hash). If the Sheet row already arrived (last 30
   * min, same phone, no device yet), attaches the device to it now.
   */
  async recordSignal(body: Record<string, unknown>): Promise<void> {
    const tracking = trackingFrom(body);
    if (!tracking.deviceId) return;
    const digits = String(body['phone'] ?? '').replace(/\D/g, '');
    const tail = digits.length >= 9 && digits.length <= 15 ? digits.slice(-9) : null;
    const tailHash = phoneTailHash(digits);
    const page = String(body['page'] ?? '').slice(0, 200) || null;
    const [sig] = (await this.db.execute(sql`
      INSERT INTO external_form_signals (device_id, user_agent, fill_seconds, tries, device_submits, keys_typed, pasted, phone_tail_hash, page)
      VALUES (${tracking.deviceId}, ${tracking.userAgent}, ${tracking.fillSeconds}, ${tracking.tries},
              ${tracking.deviceSubmits}, ${tracking.keysTyped}, ${tracking.pasted}, ${tailHash}, ${page})
      RETURNING id
    `)) as unknown as Array<{ id: string }>;
    if (!tail || !sig) return;

    const [late] = (await this.db.execute(sql`
      SELECT e.id, e.order_id FROM external_order_rows e JOIN all_orders o ON o.id = e.order_id
      WHERE right(regexp_replace(coalesce(o.customer_phone, ''), '\\D', '', 'g'), 9) = ${tail} AND e.device_id IS NULL AND e.result = 'CREATED'
        AND e.created_at >= now() - interval '30 minutes'
      ORDER BY e.created_at DESC LIMIT 1
    `)) as unknown as Array<{ id: string; order_id: string }>;
    if (!late) return;
    await this.db.execute(sql`
      UPDATE external_order_rows SET device_id = ${tracking.deviceId}, user_agent = ${tracking.userAgent},
             fill_seconds = ${tracking.fillSeconds}, tries = ${tracking.tries}, device_submits = ${tracking.deviceSubmits},
             keys_typed = ${tracking.keysTyped}, pasted = ${tracking.pasted}
      WHERE id = ${late.id}
    `);
    await withActor(this.db, { id: SYSTEM_ACTOR_ID }, (tx) =>
      tx.execute(sql`UPDATE all_orders SET session_id = ${`ext:${tracking.deviceId}`} WHERE id = ${late.order_id} AND session_id IS NULL`),
    );
    await this.db.execute(sql`UPDATE external_form_signals SET matched_row_id = ${late.id} WHERE id = ${sig.id}`);
  }

  // ── Cross-funnel trace ───────────────────────────────────────────────

  /**
   * Every external row that does not become a new order must be traceable in
   * Cross-funnel (user 2026-12-11: MBs use this form because they do not trust
   * ours to catch every order). The 14-day intake block records itself inside
   * orders.create; this covers the external-only skips: the 2-minute repeat
   * guard, the cart-order duplicate check and a reused rowid. Best-effort: a
   * failure here never changes the answer to the Sheet.
   */
  private async recordSkipped(
    row: ExternalOrderRow,
    mediaBuyerId: string,
    mbBranchId: string | null,
    productId: string,
    winnerId: string,
    phoneHash: string,
  ): Promise<void> {
    try {
      const [w] = (await this.db.execute(sql`
        SELECT o.id, o.media_buyer_id, o.campaign_id, o.order_number, o.status::text AS status,
               CASE WHEN EXISTS (SELECT 1 FROM cart_orders c WHERE c.id = o.id) THEN 'cart_orders'
                    WHEN EXISTS (SELECT 1 FROM follow_up_orders f WHERE f.id = o.id) THEN 'follow_up_orders'
                    ELSE 'orders' END AS source
        FROM all_orders o WHERE o.id = ${winnerId} LIMIT 1
      `)) as unknown as Array<{
        id: string; media_buyer_id: string | null; campaign_id: string | null;
        order_number: number | null; status: string | null; source: 'orders' | 'cart_orders' | 'follow_up_orders';
      }>;
      if (!w) return;
      await this.ordersService.recordCrossFunnelAttempt({
        customerPhoneHash: phoneHash,
        customerPhone: null,
        customerName: row.name,
        productIds: [productId],
        mediaBuyerId,
        campaignId: null,
        branchId: mbBranchId,
        winner: {
          id: w.id,
          mediaBuyerId: w.media_buyer_id ?? '',
          source: w.source,
          campaignId: w.campaign_id,
          orderNumber: w.order_number,
          status: w.status,
        },
      });
    } catch {
      // Trace only: never let it change the intake answer.
    }
  }

  /**
   * A rowid we already have, sent again with a DIFFERENT customer (the Sheet
   * reused a rowid). Nothing new is created (rowid rule), so record it in
   * Cross-funnel against the order that rowid made, once (Sheet resyncs do not
   * add it again). A plain resend of the same customer is not recorded.
   */
  private async traceReusedRowid(existing: typeof schema.externalOrderRows.$inferSelect, row: ExternalOrderRow): Promise<void> {
    if (!existing.orderId || !existing.mediaBuyerId) return;
    try {
      const phoneHash = this.ordersService.hashPhone(row.phone);
      const [o] = (await this.db.execute(sql`
        SELECT o.customer_phone_hash, o.branch_id,
               COALESCE(
                 (SELECT oi.product_id FROM order_items oi WHERE oi.order_id = o.id LIMIT 1),
                 (SELECT ci.product_id FROM cart_order_items ci WHERE ci.cart_order_id = o.id LIMIT 1)
               ) AS product_id,
               EXISTS (
                 SELECT 1 FROM cross_funnel_attempts c
                 WHERE c.original_order_id = o.id AND c.customer_phone_hash = ${phoneHash}
               ) AS already_traced
        FROM all_orders o WHERE o.id = ${existing.orderId} LIMIT 1
      `)) as unknown as Array<{ customer_phone_hash: string | null; branch_id: string | null; product_id: string | null; already_traced: boolean }>;
      // Same customer = a plain resend. Already traced = the Sheet resyncing: record once.
      if (!o || !o.product_id || o.customer_phone_hash === phoneHash || o.already_traced) return;
      await this.recordSkipped(row, existing.mediaBuyerId, o.branch_id, o.product_id, existing.orderId, phoneHash);
    } catch {
      // Trace only.
    }
  }

  // ── Lookups ──────────────────────────────────────────────────────────

  private async findRow(apiKeyId: string, rowId: string) {
    const [r] = await this.db
      .select()
      .from(schema.externalOrderRows)
      .where(and(eq(schema.externalOrderRows.apiKeyId, apiKeyId), eq(schema.externalOrderRows.rowId, rowId)))
      .limit(1);
    return r ?? null;
  }

  private answerExisting(r: typeof schema.externalOrderRows.$inferSelect, fallbackType: 'order' | 'cart'): IntakeResult {
    if (r.result === 'PROCESSING') return { http: 409, body: { status: 'in_progress', message: 'This row is being processed. Retry shortly.' } };
    return { http: 200, body: { status: 'exists', orderNumber: r.orderNumber ?? null, type: r.kind === 'CART' ? 'cart' : r.kind === 'ORDER' ? 'order' : fallbackType } };
  }

  /**
   * `mbid` starts with the MB's CRM email; anything after it is ignored
   * ("jane@x.com-Product_form"). Tries each "-" cut, longest first, against
   * active users.
   */
  private async resolveMediaBuyer(mbid: string): Promise<{ id: string; branchId: string | null; groupId: string | null } | null> {
    const raw = mbid.trim().toLowerCase();
    const parts = raw.split('-');
    const candidates: string[] = [];
    for (let i = parts.length; i >= 1; i--) {
      const c = parts.slice(0, i).join('-').trim();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c)) candidates.push(c);
    }
    for (const email of candidates) {
      const [u] = (await this.db.execute(sql`
        SELECT u.id, ub.branch_id, b.group_id
        FROM users u
        LEFT JOIN LATERAL (
          SELECT branch_id FROM user_branches WHERE user_id = u.id ORDER BY is_primary DESC LIMIT 1
        ) ub ON true
        LEFT JOIN branches b ON b.id = ub.branch_id
        WHERE lower(u.email) = ${email} AND u.status = 'ACTIVE'
        LIMIT 1
      `)) as unknown as Array<{ id: string; branch_id: string | null; group_id: string | null }>;
      if (u) return { id: u.id, branchId: u.branch_id, groupId: u.group_id };
    }
    return null;
  }

  /**
   * Active product by name in the MB's companies (every company the MB has a
   * branch in, primary first), forgiving spelling: see matchProduct.
   */
  private async resolveProduct(name: string, mediaBuyerId: string, groupId: string | null): Promise<{ id: string } | null> {
    if (!name.trim()) return null;
    const rows = (await this.db.execute(sql`
      SELECT p.id, p.name, p.group_id FROM products p
      WHERE p.status = 'ACTIVE'
        AND ${groupId
          ? sql`(p.group_id = ${groupId}
                 OR p.group_id IN (SELECT b.group_id FROM user_branches ub JOIN branches b ON b.id = ub.branch_id WHERE ub.user_id = ${mediaBuyerId}))`
          : sql`true`}
      ORDER BY p.created_at DESC
    `)) as unknown as Array<{ id: string; name: string; group_id: string | null }>;
    // The MB's own (primary) company first; another of the MB's companies only if nothing matches there.
    // MB with no company (no branch): any company, as before.
    if (!groupId) return matchProduct(name, rows);
    return matchProduct(name, rows.filter((r) => r.group_id === groupId)) ?? matchProduct(name, rows.filter((r) => r.group_id !== groupId));
  }

  private async companyOf(branchId: string): Promise<string | null> {
    const [b] = await this.db.select({ groupId: schema.branches.groupId }).from(schema.branches).where(eq(schema.branches.id, branchId)).limit(1);
    return b?.groupId ?? null;
  }

  private async orderNumberOf(orderId: string): Promise<number | null> {
    const [r] = (await this.db.execute(sql`SELECT order_number FROM all_orders WHERE id = ${orderId}`)) as unknown as Array<{ order_number: number | null }>;
    return r?.order_number ?? null;
  }
}

/** orders.session_id for an external row: the tracking script's device, namespaced so it never matches our own form's ids. */
export function externalSessionId(row: Pick<ExternalOrderRow, 'tracking'>): string | undefined {
  return row.tracking.deviceId ? `ext:${row.tracking.deviceId}` : undefined;
}

/** Hash of a phone's last 9 digits: 0803... and 803... (and +234 803...) match. Never stored raw. */
export function phoneTailHash(phone: string): string | null {
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 9 || digits.length > 15) return null;
  return createHash('sha256').update(`yannis:phone-tail:${digits.slice(-9)}`).digest('hex');
}
