import { z } from 'zod';

// ============================================
// Order Input Validators
// ============================================

/**
 * All 14 order statuses.
 */
export const orderStatusSchema = z.enum([
  'UNPROCESSED',
  'CS_ASSIGNED',
  'CS_ENGAGED',
  'CONFIRMED',
  'CANCELLED',
  // Renamed from ALLOCATED — CEO directive 2026-05-04, migration 0110.
  'AGENT_ASSIGNED',
  'DISPATCHED',
  'IN_TRANSIT',
  'DELIVERED',
  'PARTIALLY_DELIVERED',
  'RETURNED',
  'RESTOCKED',
  'WRITTEN_OFF',
  // Renamed from COMPLETED — CEO directive 2026-05-04, migration 0110.
  'REMITTED',
  // Soft-removal — excluded from metrics, row stays in DB. Migration 0153.
  'DELETED',
]);

export type OrderStatusInput = z.infer<typeof orderStatusSchema>;

/**
 * Order item — line item for an order.
 */
export const orderItemSchema = z.object({
  productId: z.string().uuid(),
  quantity: z.number().int().min(1),
  unitPrice: z.coerce.number().min(0).multipleOf(0.01),
  offerLabel: z.string().max(100).optional(),
});

/**
 * Product id the order form's BACKUP form sends. The backup form is shown when
 * the form's settings cannot load (API or database down) and it has no product
 * list, so the customer cannot pick one. orders.create replaces this with the
 * form's own first product and offer and flags the order "Check price" so CS
 * confirms product and price on the call (Dec 7 2026: the backup form could
 * not submit at all, ~15 to 20 orders lost in a 52-minute outage).
 */
export const FORM_PRODUCT_PLACEHOLDER = 'from-campaign';

/** Order-form line item: a product id, or the backup form's placeholder. */
export const createOrderItemSchema = orderItemSchema.extend({
  productId: z.union([z.string().uuid(), z.literal(FORM_PRODUCT_PLACEHOLDER)]),
});

/**
 * Reserved system actor ID for Edge Form order creation.
 * Stored in audit trail to distinguish from generic "System" (null) and other actors.
 */
export const EDGE_FORM_ACTOR_ID = '00000000-0000-0000-0000-000000000001';

/**
 * Reserved system actor ID for cron and automated actions (e.g. lock release, cart mark abandoned).
 * Stored in audit trail so automated writes are distinguishable from user actions.
 */
export const SYSTEM_ACTOR_ID = '00000000-0000-0000-0000-000000000002';

/**
 * Customer email, collected exactly as typed (owner decision 2026-12-07).
 * No format check anywhere: a badly formed email must never stop an order, an
 * edit or a cart recovery. Trimmed; empty or non-string = no email; cut to 255
 * characters instead of rejecting. A REQUIRED email only has to be non-empty
 * (checked on the form). The one exception is Pay online: Paystack needs a real
 * address, so OrdersService still checks the email when PAY_ONLINE is chosen.
 *
 * History: `z.string().email()` here threw "Invalid email" and orders.create
 * returned a 4xx, which the edge worker does not buffer, so the order was lost.
 */
export const collectedCustomerEmail = z.preprocess((value) => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 255) : undefined;
}, z.string().max(255).optional());

/** Same as `collectedCustomerEmail`, but `null` passes through (clears the email on edit). */
export const collectedCustomerEmailNullable = z.preprocess((value) => {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 255) : undefined;
}, z.string().max(255).nullable().optional());

/**
 * Create order — used by Edge Worker or admin manual entry.
 * Phone number comes pre-hashed from the Edge Worker.
 * When source is 'edge-form', the audit trail uses EDGE_FORM_ACTOR_ID for traceability.
 */
export const createOrderSchema = z.object({
  campaignId: z.string().uuid().optional(),
  mediaBuyerId: z.string().uuid().optional(),
  customerName: z.string().min(2, 'Customer name is required'),
  customerPhoneHash: z.string().min(1, 'Phone hash is required'),
  /** Raw phone for manual-call reveal when VOIP is off. Sent by Edge on create only; never exposed except via reveal endpoint. */
  customerPhone: z.string().max(50).optional(),
  customerAddress: z.string().optional(),
  deliveryAddress: z.string().optional(),
  deliveryNotes: z.string().optional(),
  deliveryState: z.string().max(100).optional(),
  /** Edge forms may send configurable dropdown labels (see campaign formConfig.genderOptions). */
  customerGender: z.string().max(50).optional(),
  preferredDeliveryDate: z.string().max(100).optional(),
  items: z.array(createOrderItemSchema).min(1, 'At least one item is required'),
  totalAmount: z.coerce.number().min(0).multipleOf(0.01).optional(),
  /**
   * Currency the order was placed in (frozen). OPTIONAL + never-reject: absent →
   * defaults to 'NGN' server-side (single-currency behaviour unchanged). Sent by
   * the multi-currency edge form. Must never gate/reject an intake (edge freeze).
   */
  currencyCode: z.string().trim().toUpperCase().max(5).optional(),
  /** Payment method: PAY_ON_DELIVERY (default) or PAY_ONLINE (requires customerEmail for Paystack) */
  paymentMethod: z.enum(['PAY_ON_DELIVERY', 'PAY_ONLINE']).optional(),
  /** Required when paymentMethod is PAY_ONLINE (for Paystack receipt and initialize).
   *  Collected as typed, never format-checked (see `collectedCustomerEmail`). */
  customerEmail: collectedCustomerEmail,
  /** Set by Edge Worker to identify order source in audit trail */
  source: z.enum(['edge-form']).optional(),
  /** Cart ID from prior cart save — marks cart as CONVERTED when order created.
   *  Never rejects: anything that is not a uuid (the form's 'buffered' marker
   *  when the cart save was queued) is dropped, so the order is still created. */
  cartId: z.preprocess(
    (v) => (typeof v === 'string' && z.string().uuid().safeParse(v).success ? v : undefined),
    z.string().uuid().optional(),
  ),
  /**
   * Form-builder responses, keyed by `customField.id`. Persisted as-is to
   * `orders.custom_fields` (JSONB). Per-field types vary — text/email/number/dropdown
   * are strings (or numbers), checkbox_group is string[], toggle is boolean.
   */
  customFields: z
    .record(z.union([z.string(), z.number(), z.boolean(), z.array(z.string()).max(50)]))
    .optional(),
  /**
   * Form Analytics attribution key from the edge beacon. Persisted to
   * orders.session_id so the analytics funnel can match a delivered order back to
   * the form view that produced it. Optional (older beacons / blocked storage).
   */
  sessionId: z.string().min(1).max(128).optional(),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;

/**
 * Create offline order — used by Sales closer or Head of CS.
 * Accepts raw customerPhone; API hashes it server-side. Creator is set as assignee (no auto-dispatch).
 */
export const createOfflineOrderSchema = z.object({
  /** Back-link to an abandoned cart this order is recovering. When set the
   *  service flips the cart to CONVERTED and copies the MB attribution. */
  cartId: z.string().uuid().optional(),
  campaignId: z.string().uuid().optional(),
  mediaBuyerId: z.string().uuid().optional(),
  customerName: z.string().min(2, 'Customer name is required'),
  /** Raw phone — API hashes server-side; never send pre-hashed from Sales UI */
  customerPhone: z.string().min(1, 'Customer phone is required').max(50),
  customerAddress: z.string().optional(),
  /**
   * Required, matching the public edge form (CEO directive 2026-05-26, enforced
   * worker-side in `validateSubmission`).
   *
   * These CS-entry paths used a different schema where the address was optional
   * and the modals did not mark the field required, so ~31% of `offline` and
   * `delivered_follow_up` orders reached logistics with no address at all,
   * while the public form produced 0 such orders in 3,149. Two entry systems,
   * two rules; this closes the gap.
   *
   * Bulk import (`importOrderSchema`) is deliberately NOT changed: historical
   * CRM rows legitimately predate the requirement, and rejecting them would
   * block the migration rather than improve a live order.
   */
  deliveryAddress: z.string().trim().min(1, 'Delivery address is required'),
  deliveryNotes: z.string().optional(),
  deliveryState: z.string().trim().min(1, 'Delivery state is required').max(100),
  customerGender: z.string().max(50).optional(),
  preferredDeliveryDate: z.string().max(100).optional(),
  items: z.array(orderItemSchema).min(1, 'At least one item is required'),
  totalAmount: z.coerce.number().min(0).multipleOf(0.01).optional(),
  /** Currency for the offline order (frozen). Absent → 'NGN'. */
  currencyCode: z.string().trim().toUpperCase().max(5).optional(),
  paymentMethod: z.enum(['PAY_ON_DELIVERY', 'PAY_ONLINE']).optional(),
  customerEmail: collectedCustomerEmail,
  /** Category for offline orders: 'website_order' or 'referrals'. */
  offlineOrderCategory: z.enum(['website_order', 'referrals']).optional(),
  /** Ad-hoc custom fields added by the CS rep during offline order creation. */
  customFields: z
    .record(z.union([z.string(), z.number(), z.boolean(), z.array(z.string()).max(50), z.object({ label: z.string(), value: z.string() })]))
    .optional(),
});

export type CreateOfflineOrderInput = z.infer<typeof createOfflineOrderSchema>;

/**
 * Create delivered follow-up order — CS creates orders for previously-delivered customers.
 * Same shape as offline orders but without the category field.
 */
export const createDeliveredFollowUpOrderSchema = createOfflineOrderSchema.omit({
  offlineOrderCategory: true,
});

export type CreateDeliveredFollowUpOrderInput = z.infer<typeof createDeliveredFollowUpOrderSchema>;

/**
 * Import order — SuperAdmin-only bulk import from external CRM.
 * Accepts raw phone (hashed server-side), target status, and optional createdAt override.
 * Skips dedup, CS routing, and notifications.
 */
export const importOrderSchema = z.object({
  customerName: z.string().min(2, 'Customer name is required'),
  customerPhone: z.string().min(1, 'Customer phone is required').max(50),
  customerAddress: z.string().optional(),
  deliveryAddress: z.string().optional(),
  deliveryNotes: z.string().optional(),
  deliveryState: z.string().max(100).optional(),
  customerGender: z.string().max(50).optional(),
  customerEmail: collectedCustomerEmail,
  items: z.array(orderItemSchema).min(1, 'At least one item is required'),
  totalAmount: z.coerce.number().min(0).multipleOf(0.01).optional(),
  /** Target status for imported orders: maps CRM labels to system lifecycle states */
  targetStatus: z.enum(['UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED', 'CONFIRMED', 'DELIVERED', 'RETURNED', 'CANCELLED', 'REMITTED', 'DELETED']),
  /** Override createdAt to preserve original CRM date (ISO string) */
  createdAtOverride: z.string().optional(),
  /** Media buyer to attribute the order to */
  mediaBuyerId: z.string().uuid().optional(),
  /** CS agent to assign the order to. When omitted, order imports as UNPROCESSED. */
  assignedCsId: z.string().uuid().optional(),
  /** Branch for the order */
  branchId: z.string().uuid(),
  /**
   * Order currency/country (multi-country). Stamps orders.currency_code — feeds
   * FIFO COGS + remittance, so it must be an ACTIVE currency in the company.
   * Resolved by the importer (explicit column → media buyer/CS country → base).
   * Omit for single-currency installs (defaults to the base currency).
   */
  currencyCode: z.string().trim().toUpperCase().max(5).optional(),
  /**
   * Content fingerprint (sha256 of normalised phone|product|date), used as the
   * FALLBACK identity when the source file's Order ID is absent or was
   * regenerated between exports. Computed server-side by the importer; never
   * supplied by a client. See migration 0340.
   */
  importIdentityKey: z.string().length(64).nullable().optional(),
  /** Ad-hoc fields from the CRM export (whatsappNumber, unit, deliveryTime, importMediaBuyer, importCS, etc.) */
  customFields: z
    .record(z.union([z.string(), z.number(), z.boolean(), z.array(z.string()).max(50), z.object({ label: z.string(), value: z.string() })]))
    .optional(),
});

export type ImportOrderInput = z.infer<typeof importOrderSchema>;

// ── Resumable bulk import (large-file, server-side, idempotent) ───────────────

/** Column-mapping + options for a bulk import job (persisted on import_jobs.config). */
export const importJobConfigSchema = z.object({
  // Optional now: each order's branch is DERIVED from its media buyer / CS
  // closer primary branch (falling back to the company's first branch). Kept for
  // a caller that wants to pin every row to one branch.
  branchId: z.string().uuid().optional(),
  // Stamped server-side from the creator's active company (never client-trusted).
  groupId: z.string().uuid().nullish(),
  mediaBuyerId: z.string().uuid().nullish(),
  assignedCsId: z.string().uuid().nullish(),
  targetStatus: z.enum(['UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED', 'CONFIRMED', 'DELIVERED', 'RETURNED', 'CANCELLED', 'REMITTED', 'DELETED']),
  /** Source header holding the unique external id (the idempotency key). */
  externalIdColumn: z.string().min(1),
  columnMap: z.object({
    customerName: z.string().min(1),
    customerPhone: z.string().min(1),
    customerAddress: z.string().optional(),
    deliveryState: z.string().optional(),
    totalAmount: z.string().optional(),
    createdAt: z.string().optional(),
    productId: z.string().optional(),
    quantity: z.string().optional(),
    unitPrice: z.string().optional(),
    offerLabel: z.string().optional(),
    // Source header holding a per-row status label (Confirmed / Delivered /
    // Pending…). Parsed server-side; blank/unknown falls back to targetStatus.
    status: z.string().optional(),
    // ── Display-code columns (resolved to internal UUIDs at import time) ──
    // Each holds a source header whose cells carry a human-facing code:
    //   productCode    → products.product_number    (e.g. "PDT-7", "PDT7", "7")
    //   mediaBuyerCode → users.user_number           (e.g. "USR-3", "MB3", "3")
    //   closerCode     → users.user_number
    // Codes resolve only to entities in the caller's company. An unknown product,
    // media buyer, or closer code HARD-FAILS the row so the user can fix the code
    // or the record (product also falls back to defaultProductId first). Branch is
    // never taken from the sheet — it is derived from the MB / CS user.
    productCode: z.string().optional(),
    mediaBuyerCode: z.string().optional(),
    closerCode: z.string().optional(),
    // Source header holding a currency code or country name (e.g. "NGN",
    // "Ghana"). Resolved to an active company currency at import; enforced
    // against the caller's country scope (allowedCurrencyCodes) in the worker.
    currency: z.string().optional(),
  }),
  defaultProductId: z.string().uuid().optional(),
  defaultQuantity: z.coerce.number().int().min(1).optional(),
  defaultUnitPrice: z.coerce.number().min(0).optional(),
});
export type ImportJobConfigInput = z.infer<typeof importJobConfigSchema>;

export const createImportJobSchema = z.object({
  fileUrl: z.string().url(),
  fileKey: z.string().min(1),
  fileName: z.string().min(1).max(255),
  fileType: z.enum(['xlsx', 'csv']),
  // Client-counted data-row count, shown as TOTAL immediately. The worker still
  // recomputes the authoritative count on its first pass and overwrites this.
  totalRows: z.number().int().min(0).optional(),
  config: importJobConfigSchema,
});
export type CreateImportJobInput = z.infer<typeof createImportJobSchema>;

export const importJobIdSchema = z.object({ jobId: z.string().uuid() });

/**
 * Import of an OFFLINE contractor delivery record. Contractors / delivery
 * managers who are not CRM users have no order pipeline, so their delivered
 * volumes never reach payroll or the logistics dashboard. This creates a
 * DELIVERED offline order attributed to a logistics provider/location (so it
 * shows up on the logistics performance dashboard) with the contractor's name
 * captured for the record. One row = one delivered order.
 */
export const importContractorDeliverySchema = z.object({
  /** Name of the contractor / delivery manager credited with the delivery. */
  contractorName: z.string().min(2, 'Contractor name is required').max(200),
  customerName: z.string().min(2, 'Customer name is required').max(200),
  customerPhone: z.string().min(1, 'Customer phone is required').max(50),
  deliveryAddress: z.string().optional(),
  deliveryState: z.string().max(100).optional(),
  items: z.array(orderItemSchema).min(1, 'At least one item is required'),
  totalAmount: z.coerce.number().min(0).multipleOf(0.01).optional(),
  /** Delivered date (ISO / YYYY-MM-DD) — preserves the real delivery date. */
  deliveredAtOverride: z.string().optional(),
  /** Branch the delivery belongs to (servicing + marketing). */
  branchId: z.string().uuid(),
  /** Logistics provider (3PL company) credited — makes it appear on the dashboard. */
  logisticsProviderId: z.string().uuid().optional(),
  /** Logistics location — the canonical link the dashboard groups by. */
  logisticsLocationId: z.string().uuid().optional(),
  /** Whether this delivery has already been remitted (else stays DELIVERED). */
  remitted: z.boolean().optional(),
});

export type ImportContractorDeliveryInput = z.infer<typeof importContractorDeliverySchema>;

/**
 * Transition order — move order to a new status.
 * Metadata varies by transition (e.g. cancel reason, delivery qty).
 */
export const transitionOrderSchema = z.object({
  orderId: z.string().uuid(),
  newStatus: orderStatusSchema,
  metadata: z.object({
    reason: z.string().optional(),
    deliveredQuantity: z.number().int().min(0).optional(),
    returnedQuantity: z.number().int().min(0).optional(),
    logisticsLocationId: z.string().uuid().optional(),
    logisticsProviderId: z.string().uuid().optional(),
    riderId: z.string().uuid().optional(),
    otp: z.string().length(4).regex(/^\d{4}$/).optional(),
    gpsLat: z.number().min(-90).max(90).optional(),
    gpsLng: z.number().min(-180).max(180).optional(),
    /** Add-on to delivery fee when marking DELIVERED/PARTIALLY_DELIVERED (required in v1 — 3PL records delivery cost) */
    deliveryFeeAddOn: z.number().min(0).optional(),
    /** URL of screenshot from 3PL delivery app (required when marking DELIVERED/PARTIALLY_DELIVERED in v1) */
    deliveryProofUrl: z.string().url().optional(),
    /** Discount amount applied at delivery when marking DELIVERED/PARTIALLY_DELIVERED; reduces order totalAmount */
    deliveryDiscountAmount: z.number().min(0).optional(),
    /** Scheduled delivery date set by Sales closer when confirming the order */
    preferredDeliveryDate: z.string().optional(),
    /** Mandatory note when CS marks an order DELIVERED (e.g. "Customer confirmed receipt on call at 3:42pm"). */
    deliveryNote: z.string().min(10).max(500).optional(),
    /** What action triggered a CS_ENGAGED transition. Server uses this to write a precise
     *  timeline line ("revealed phone for manual call" vs "started VOIP call" vs generic). */
    engagementMethod: z
      .enum(['phone_revealed', 'voip_call_started', 'manual_call_logged'])
      .optional(),
    /** When a (direct) retrack is due to a value mismatch (remitted != posted).
     *  'value' opens a value hold that blocks re-delivery until the price is
     *  corrected. Only meaningful on a backward/retrack transition. */
    retrackReasonKind: z.enum(['value', 'other']).optional(),
    /** Optional corrected order total Finance believes is right, stored as a hint
     *  to pre-fill the CS line-price correction. Does not clear the hold itself. */
    correctedTotalAmount: z.number().positive().optional(),
    /** Required on a direct retrack: the reason category Finance selected. Opens
     *  the retrack hold and drives the closer banner + notifications. Keep in sync
     *  with the retrack_category enum + RETRACK_CATEGORIES. */
    retrackCategory: z
      .enum([
        'wrong_remittance_price',
        'understated_overstated_price',
        'wrong_quantity',
        'wrong_delivery_agent',
        'duplicate_delivery',
        'not_delivered_moved_by_cs',
      ])
      .optional(),
  }).optional(),
});

export type TransitionOrderInput = z.infer<typeof transitionOrderSchema>;

/**
 * Update order details — address change, upsell, quantity change.
 * Creates a version snapshot (temporal table preserves old values).
 */
export const updateOrderSchema = z.object({
  orderId: z.string().uuid(),
  customerName: z.string().min(1).max(255).optional(),
  customerAddress: z.string().optional(),
  deliveryAddress: z.string().optional(),
  deliveryNotes: z.string().optional(),
  deliveryState: z.string().max(100).optional(),
  customerGender: z.string().max(50).optional(),
  preferredDeliveryDate: z.string().max(100).optional(),
  /**
   * Form-builder responses (same shape as create). CS / supervisors / heads may correct
   * answers without changing line pricing when not permitted.
   */
  customFields: z
    .record(z.union([z.string(), z.number(), z.boolean(), z.array(z.string()).max(50)]))
    .optional(),
  /** Optional delivery fee add-on (e.g. from Resolve order modal). Added to existing deliveryFee. */
  deliveryFeeAddOn: z.number().min(0).optional(),
  /** Optional discount at delivery. Reduces totalAmount and stored on order. */
  deliveryDiscountAmount: z.number().min(0).optional(),
  /** Required when resolving order (3PL): URL of uploaded receipt. */
  resolveReceiptUrl: z.string().url().optional(),
  items: z.array(orderItemSchema).min(1).optional(),
  totalAmount: z.coerce.number().min(0).multipleOf(0.01).optional(),
  paymentMethod: z.enum(['PAY_ON_DELIVERY', 'PAY_ONLINE']).optional(),
  customerEmail: collectedCustomerEmail,
});

export type UpdateOrderInput = z.infer<typeof updateOrderSchema>;

/**
 * Proposed line-item prices + total submitted for approval (actors who cannot edit prices inline).
 */
export const requestOrderLinePriceChangeSchema = z.object({
  orderId: z.string().uuid(),
  items: z.array(orderItemSchema).min(1),
  totalAmount: z.coerce.number().min(0).multipleOf(0.01),
  reason: z.string().min(10, 'Reason must be at least 10 characters'),
});

export type RequestOrderLinePriceChangeInput = z.infer<typeof requestOrderLinePriceChangeSchema>;

/**
 * Request soft-delete (archive) for approval — row stays until an approver stamps `deleted_at`.
 */
export const requestOrderDeletionSchema = z.object({
  orderId: z.string().uuid(),
  reason: z.string().min(10, 'Reason must be at least 10 characters'),
});

export type RequestOrderDeletionInput = z.infer<typeof requestOrderDeletionSchema>;

/**
 * Immediate soft-delete by privileged roles (same approver matrix as line-price edits).
 */
export const softDeleteOrderSchema = requestOrderDeletionSchema;

export type SoftDeleteOrderInput = z.infer<typeof softDeleteOrderSchema>;

/**
 * Finance-initiated deletion request for DELIVERED/REMITTED orders.
 * Requires dual approval from HoCS + HoL before execution.
 */
export const requestDeliveredOrderDeletionSchema = z.object({
  orderId: z.string().uuid(),
  reason: z.string().min(10, 'Reason must be at least 10 characters'),
});

export type RequestDeliveredOrderDeletionInput = z.infer<typeof requestDeliveredOrderDeletionSchema>;

export const requestOrderRetrackSchema = z.object({
  orderId: z.string().uuid(),
  targetStatus: z.string().min(1),
  reason: z.string().min(10, 'Reason must be at least 10 characters'),
});

export const resolveRetrackSchema = z.object({
  orderId: z.string().uuid(),
  note: z.string().min(10, 'Resolution note must be at least 10 characters'),
});

export type ResolveRetrackInput = z.infer<typeof resolveRetrackSchema>;

/**
 * Multi-hop retrack (e.g. REMITTED → CONFIRMED). Walks each valid backward hop
 * internally; the category + optional corrected value apply at the landing status.
 */
export const retrackOrderSchema = z.object({
  orderId: z.string().uuid(),
  targetStatus: z.string().min(1),
  reason: z.string().min(10, 'Reason must be at least 10 characters'),
  retrackCategory: z.enum([
    'wrong_remittance_price',
    'understated_overstated_price',
    'wrong_quantity',
    'wrong_delivery_agent',
    'duplicate_delivery',
    'not_delivered_moved_by_cs',
  ]),
  correctedTotalAmount: z.number().positive().optional(),
  preferredDeliveryDate: z.string().optional(),
});

export type RetrackOrderInput = z.infer<typeof retrackOrderSchema>;

export type RequestOrderRetrackInput = z.infer<typeof requestOrderRetrackSchema>;

/**
 * Assign order to Sales closer — manual assignment or bulk reassign.
 */
export const assignOrderSchema = z.object({
  orderId: z.string().uuid(),
  csCloserId: z.string().uuid(),
  /**
   * Late-stage credit-attribution transfers (post-CS_ENGAGED) require a short
   * reason for the audit trail. Optional for normal pre-engagement assigns.
   * Server validates non-empty when the order's status is past CS_ENGAGED.
   */
  reason: z.string().trim().min(1).max(280).optional(),
});

export type AssignOrderInput = z.infer<typeof assignOrderSchema>;

/**
 * Bulk reassign orders from one agent to another.
 * Used by Head of CS for hot swap.
 */
export const bulkReassignSchema = z.object({
  orderIds: z.array(z.string().uuid()).min(1, 'At least one order is required'),
  fromAgentId: z.string().uuid(),
  toAgentId: z.string().uuid(),
});

export type BulkReassignInput = z.infer<typeof bulkReassignSchema>;

/** CS / list: filter by callback queue, delivery day, overdue undelivered, etc. (see OrdersService.list). */
export const listOrdersScheduleKindSchema = z.enum([
  'callback_due',
  'callback_on_day',
  'delivery_on_day',
  'delivery_overdue',
]);

export type ListOrdersScheduleKind = z.infer<typeof listOrdersScheduleKindSchema>;

/** Date a list's startDate/endDate apply to: creation, or assignment to the current closer. */
export const orderDateFieldSchema = z.enum(['created', 'assigned']);

export type OrderDateField = z.infer<typeof orderDateFieldSchema>;

/**
 * List orders — filtering and pagination.
 */
export const listOrdersSchema = z
  .object({
    status: orderStatusSchema.optional(),
    statuses: z.array(orderStatusSchema).min(1).optional(),
    /** Multi-currency filter: a specific currency code, or omitted = all currencies. */
    currencyCode: z.string().trim().toUpperCase().max(5).optional(),
    /**
     * Phone column: `customerPhoneDisplay` becomes the full number where the viewer
     * may see it (VOIP off + strict phone mode). Raw `customerPhone` is never returned.
     */
    phoneColumn: z.boolean().optional(),
    assignedCsId: z.string().uuid().optional(),
    mediaBuyerId: z.union([z.string().uuid(), z.literal('__system__')]).optional(),
    /**
     * Server-injected supervisor scope (OR semantics). When set, the list returns rows
     * where `assignedCsId IN csUserIds` OR `mediaBuyerId IN mediaBuyerIds`. Each set
     * always contains the supervisor's own id so they still see their own work.
     * Routers populate this; the UI never sends it.
     */
    supervisorScope: z
      .object({
        csUserIds: z.array(z.string().uuid()).max(2000),
        mediaBuyerIds: z.array(z.string().uuid()).max(2000),
      })
      .optional(),
    campaignId: z.string().uuid().optional(),
    /** Form type: `external` = orders.capture_source EXTERNAL_FORM (MB's own form via the External Order API); `crm` = every other order. */
    formType: z.enum(['crm', 'external']).optional(),
    productId: z.string().uuid().optional(),
    /** Offer label on a line item (case/whitespace-insensitive). Narrows to productId's lines when both are set. */
    offerLabel: z.string().trim().min(1).max(100).optional(),
    riderId: z.string().uuid().optional(),
    logisticsLocationId: z.string().uuid().optional(),
    servicingBranchId: z.string().uuid().optional(),
    /**
     * When true, returns only orders that were recovered from a dropped-off cart
     * (i.e. `orders.cart_id IS NOT NULL`). Used by the `/admin/orders` "Recovered
     * from cart" filter pill. When false or omitted, no filtering by cart origin.
     * Migration 0142 added the back-link column + index.
     */
    fromCart: z.boolean().optional(),
    /** Filter to orders where customer_name starts with "test" (whole word). Admin only. */
    testOrders: z.boolean().optional(),
    /**
     * Carry-over view: DELIVERED/REMITTED in the range's final month but generated
     * before that month began (the orders behind the "Carry-over Delivered" tile).
     * Replaces the normal created_at range filter. Needs startDate/endDate.
     */
    carryOver: z.boolean().optional(),
    /** Filter by order source: 'offline' (CS manual entry), 'edge-form' (sales form), 'delivered_follow_up', or 'offline_and_import' (both offline + spreadsheet imports). */
    orderSource: z.enum(['offline', 'edge-form', 'delivered_follow_up', 'offline_and_import', 'import', 'edge-form-and-import']).optional(),
    /** Filter offline orders by category: 'website_order' or 'referrals'. */
    offlineOrderCategory: z.enum(['website_order', 'referrals']).optional(),
    /** Filter to orders assigned to members of this team. Resolved to user IDs at the router. */
    teamId: z.string().uuid().optional(),
    search: z.string().optional(),
    // Accept either `YYYY-MM-DD` (whole-day default) OR `YYYY-MM-DDTHH:MM[:SS]`
    // (precise moment from the time-aware DateFilterBar). API service detects the
    // `T` and skips the end-of-day bump for ISO datetimes.
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/).optional(),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/).optional(),
    /**
     * Which date startDate/endDate filter: 'created' (default, orders.created_at) or
     * 'assigned' (orders.cs_assigned_at: when the current Sales Closer got the order).
     */
    dateField: orderDateFieldSchema.optional(),
    scheduleKind: listOrdersScheduleKindSchema.optional(),
    /** Required when scheduleKind is callback_on_day or delivery_on_day (YYYY-MM-DD). */
    scheduleDate: z.string().date().optional(),
    page: z.number().int().min(1).default(1),
    limit: z.number().int().min(1).max(2000).default(20),
    /**
     * Branch scoping strategy (migration 0150).
     * `'servicing'` (default) filters by `orders.servicing_branch_id` — the CS
     * branch that works the order. Correct for CS / Sales / Logistics surfaces.
     * `'marketing'` filters by `orders.branch_id` — the campaign/form branch the
     * order is attributed to. Marketing pages (MB / HoM) pass `'marketing'`.
     */
    branchScope: z.enum(['servicing', 'marketing']).optional(),
    /** When true, exclude follow-up orders from results. Default true — normal pages never see follow-ups. */
    excludeFollowUp: z.boolean().optional(),
    /** When false, include graduated follow-up + cart orders in results.
     *  Logistics passes false so graduated deliveries stay visible. */
    excludeGraduated: z.boolean().optional(),
    /** When true, only return follow-up orders. Used by the "Follow Up" pseudo-status filter. */
    isFollowUp: z.boolean().optional(),
    /** Filter by frozen status: 'frozen' = frozenForFollowUp true, 'active' = false, omit = all. */
    frozenFilter: z.enum(['frozen', 'active']).optional(),
    sortBy: z.enum(['createdAt', 'updatedAt', 'status', 'totalAmount', 'preferredDeliveryDate']).default('createdAt'),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
  })
  .superRefine((val, ctx) => {
    if (val.scheduleKind === 'callback_on_day' || val.scheduleKind === 'delivery_on_day') {
      if (!val.scheduleDate) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'scheduleDate is required for this scheduleKind',
          path: ['scheduleDate'],
        });
      }
    }
    if (val.scheduleDate && !val.scheduleKind) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'scheduleKind is required when scheduleDate is set',
        path: ['scheduleKind'],
      });
    }
    if (val.scheduleKind === 'delivery_overdue' && val.scheduleDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'scheduleDate must not be set for delivery_overdue',
        path: ['scheduleDate'],
      });
    }
  });

export type ListOrdersInput = z.infer<typeof listOrdersSchema>;

/** Per-day heat for CS schedule calendar (callbacks in Africa/Lagos + ISO preferred_delivery_date). */
export const scheduleCalendarHeatSchema = z.object({
  yearMonth: z.string().regex(/^\d{4}-\d{2}$/, 'Expected YYYY-MM'),
  assignedCsId: z.string().uuid().optional(),
  mediaBuyerId: z.string().uuid().optional(),
  supervisorScope: z
    .object({
      csUserIds: z.array(z.string().uuid()).max(2000),
      mediaBuyerIds: z.array(z.string().uuid()).max(2000),
    })
    .optional(),
  status: orderStatusSchema.optional(),
});

export type ScheduleCalendarHeatInput = z.infer<typeof scheduleCalendarHeatSchema>;
