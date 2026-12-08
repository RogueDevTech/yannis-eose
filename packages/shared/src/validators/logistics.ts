import { z } from 'zod';

// ============================================
// Logistics Provider Validators
// ============================================

export const createProviderSchema = z.object({
  name: z.string().trim().min(2).max(200),
  contactInfo: z.string().trim().min(1).max(500),
  coverageArea: z.string().trim().min(1).max(500),
  rateCard: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  /**
   * Multi-country: the currency/country this provider operates in. Mandatory at
   * create (defaults to base NGN so single-currency installs need no UI change).
   * A GHS order can only be assigned to a GHS provider.
   */
  currencyCode: z.string().trim().min(2).max(5).default('NGN'),
});
export type CreateProviderInput = z.infer<typeof createProviderSchema>;

export const updateProviderSchema = z.object({
  providerId: z.string().uuid(),
  name: z.string().trim().min(2).max(200).optional(),
  contactInfo: z.string().trim().min(1).max(500).optional(),
  coverageArea: z.string().trim().min(1).max(500).optional(),
  rateCard: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  /** Multi-country: reassign the provider's country/currency. */
  currencyCode: z.string().trim().min(2).max(5).optional(),
});
export type UpdateProviderInput = z.infer<typeof updateProviderSchema>;

export const listProvidersSchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  search: z.string().optional(),
  /** Filter by kind. The Logistics Partners page passes `THIRD_PARTY` to hide Yannis warehouses. */
  kind: z.enum(['THIRD_PARTY', 'WAREHOUSE']).optional(),
  /**
   * Multi-country: restrict to providers in this currency/country. The CS
   * assign-to-agent picker passes the order's currency so only same-country
   * agents appear.
   */
  currencyCode: z.string().trim().min(2).max(5).optional(),
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(1000).default(20),
});
export type ListProvidersInput = z.infer<typeof listProvidersSchema>;

// ============================================
// Logistics Location Validators
// ============================================

const whatsappGroupLinkSchema = z
  .string()
  .url()
  .refine((v) => v.startsWith('https://chat.whatsapp.com/') || v.startsWith('https://wa.me/'), {
    message: 'Must be a WhatsApp group invite (chat.whatsapp.com/...) or direct chat (wa.me/...) link',
  });

export const createLocationSchema = z.object({
  providerId: z.string().uuid(),
  name: z.string().min(2).max(200),
  address: z.string().min(5).max(500),
  coordinates: z.string().max(100).optional(),
  whatsappGroupLink: whatsappGroupLinkSchema.optional().nullable(),
  /** Per-location low-stock alert threshold. NULL = inherit the org-wide setting. */
  lowStockThreshold: z.number().int().min(1).max(10000).optional().nullable(),
});
export type CreateLocationInput = z.infer<typeof createLocationSchema>;

export const updateLocationSchema = z.object({
  locationId: z.string().uuid(),
  name: z.string().min(2).max(200).optional(),
  address: z.string().min(5).max(500).optional(),
  coordinates: z.string().max(100).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  whatsappGroupLink: whatsappGroupLinkSchema.optional().nullable(),
  lowStockThreshold: z.number().int().min(1).max(10000).optional().nullable(),
});
export type UpdateLocationInput = z.infer<typeof updateLocationSchema>;

export const listLocationsSchema = z.object({
  providerId: z.string().uuid().optional(),
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
  /** Filter by parent provider's kind — used by the shipment destination dropdown to show warehouses only. */
  providerKind: z.enum(['THIRD_PARTY', 'WAREHOUSE']).optional(),
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(1000).default(20),
});
export type ListLocationsInput = z.infer<typeof listLocationsSchema>;

// ============================================
// Transfer Remittance (3PL → warehouse)
// ============================================

/**
 * Optional asset URL — accepts blank, http(s), and rejects everything else.
 * Treats empty string as `undefined` for a single truthy check downstream.
 * Every image field is optional per the platform-wide directive (CEO 2026-05).
 */
const optionalAssetUrl = z
  .union([z.literal(''), z.string().url()])
  .optional()
  .transform((v) => (v ? v : undefined));

export const createRemittanceSchema = z.object({
  productId: z.string().uuid(),
  toLocationId: z.string().uuid(),
  quantitySent: z.number().int().min(1),
  receiptUrl: optionalAssetUrl,
});
export type CreateRemittanceInput = z.infer<typeof createRemittanceSchema>;

export const listRemittancesSchema = z.object({
  locationId: z.string().uuid().optional(),
  status: z.enum(['SENT', 'RECEIVED', 'DISPUTED']).optional(),
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(1000).default(20),
});
export type ListRemittancesInput = z.infer<typeof listRemittancesSchema>;

export const markRemittanceReceivedSchema = z.object({
  remittanceId: z.string().uuid(),
  quantityReceived: z.number().int().min(0),
  shrinkageReason: z.string().min(1).optional(),
});
export type MarkRemittanceReceivedInput = z.infer<typeof markRemittanceReceivedSchema>;

// ============================================
// Delivery confirmation requests (rider/3PL → HOL approval)
// ============================================

const deliveryConfirmationMetadataSchema = z.object({
  reason: z.string().optional(),
  deliveredQuantity: z.number().int().min(0).optional(),
  returnedQuantity: z.number().int().min(0).optional(),
  logisticsLocationId: z.string().uuid().optional(),
  logisticsProviderId: z.string().uuid().optional(),
  riderId: z.string().uuid().optional(),
  otp: z.string().length(4).regex(/^\d{4}$/).optional(),
  gpsLat: z.number().min(-90).max(90).optional(),
  gpsLng: z.number().min(-180).max(180).optional(),
  deliveryFeeAddOn: z.number().min(0).optional(),
  deliveryProofUrl: z.string().url().optional(),
  deliveryDiscountAmount: z.number().min(0).optional(),
  preferredDeliveryDate: z.string().optional(),
});

export const submitDeliveryConfirmationSchema = z.object({
  orderId: z.string().uuid(),
  newStatus: z.enum(['DELIVERED', 'PARTIALLY_DELIVERED']),
  metadata: deliveryConfirmationMetadataSchema.optional(),
});
export type SubmitDeliveryConfirmationInput = z.infer<typeof submitDeliveryConfirmationSchema>;

export const listDeliveryConfirmationRequestsSchema = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(1000).default(20),
});
export type ListDeliveryConfirmationRequestsInput = z.infer<typeof listDeliveryConfirmationRequestsSchema>;

export const approveDeliveryConfirmationSchema = z.object({
  requestId: z.string().uuid(),
});
export type ApproveDeliveryConfirmationInput = z.infer<typeof approveDeliveryConfirmationSchema>;

export const rejectDeliveryConfirmationSchema = z.object({
  requestId: z.string().uuid(),
  reason: z.string().max(1000).optional(),
});
export type RejectDeliveryConfirmationInput = z.infer<typeof rejectDeliveryConfirmationSchema>;

// ============================================
// Delivery remittances (3PL batches delivered orders + receipts; Finance marks received)
// ============================================

/** Non-negative numeric string (e.g. "100", "12.50"). Blocks negatives and non-numeric values. */
const nonNegativeNumericStr = z.string().regex(/^\d+(\.\d{1,2})?$/, 'Must be a non-negative number with up to 2 decimal places');

export const createDeliveryRemittanceSchema = z.object({
  orderIds: z.array(z.string().uuid()).min(1).max(500),
  receiptUrls: z.array(z.string().url()).max(20).default([]),
  /** Optional comment captured on the remittance row (Phase 18 — accountant-led flow). */
  notes: z.string().trim().max(1000).optional(),
  /**
   * When true, the same write transitions the remittance to RECEIVED and bulk-completes
   * every linked order (DELIVERED → COMPLETED). Phase 18 — accountant records cash + closes
   * the orders in one step. False (default) creates a Pending remittance the accountant
   * marks Received later from the detail page.
   */
  markReceivedNow: z.boolean().optional().default(false),
  /** Per-order delivery fee overrides. Keys are order UUIDs, values are fee amounts as strings (numeric). */
  deliveryFees: z.record(z.string().uuid(), nonNegativeNumericStr).optional(),
  /** Remittance-level deductions (not per-order). */
  commitmentFee: nonNegativeNumericStr.optional(),
  posFee: nonNegativeNumericStr.optional(),
  failedDeliveryCost: nonNegativeNumericStr.optional(),
  discount: nonNegativeNumericStr.optional(),
  waybillCost: nonNegativeNumericStr.optional(),
  /** When true, skip the same-customer-product duplicate warning and proceed. */
  skipDuplicateWarning: z.boolean().optional().default(false),
});
export type CreateDeliveryRemittanceInput = z.infer<typeof createDeliveryRemittanceSchema>;

export const updateDeliveryRemittanceSchema = z.object({
  id: z.string().uuid(),
  receiptUrls: z.array(z.string().url()).max(20).optional(),
  notes: z.string().trim().max(1000).optional().nullable(),
  commitmentFee: nonNegativeNumericStr.optional(),
  posFee: nonNegativeNumericStr.optional(),
  failedDeliveryCost: nonNegativeNumericStr.optional(),
  discount: nonNegativeNumericStr.optional(),
  waybillCost: nonNegativeNumericStr.optional(),
  /** Per-order delivery fees. Keys are order IDs, values are numeric fee amounts. */
  deliveryFees: z.record(z.string().uuid(), nonNegativeNumericStr).optional(),
});
export type UpdateDeliveryRemittanceInput = z.infer<typeof updateDeliveryRemittanceSchema>;

export const listDeliveryRemittancesSchema = z.object({
  logisticsLocationId: z.string().uuid().optional(),
  /** Filter by who recorded the remittance (Phase 18 — Sent by filter on the Finance page). */
  sentBy: z.string().uuid().optional(),
  status: z.enum(['SENT', 'RECEIVED', 'DISPUTED']).optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  /** Controls which date column the stat strip uses for period scoping.
   *  'createdAt' = matches dashboard pipeline view (default).
   *  'deliveredAt' = matches cash collection operations view. */
  dateScope: z.enum(['createdAt', 'deliveredAt']).optional().default('createdAt'),
  search: z.string().trim().max(200).optional(),
  /** Filter by order category in the orders view. */
  category: z.enum(['marketing', 'cart', 'follow-up', 'offline']).optional(),
  /** Filter orders by deduction type — only show orders with this deduction > 0. */
  deduction: z.enum(['deliveryFee', 'commitmentFee', 'posFee', 'failedDeliveryCost']).optional(),
  /**
   * When 'any', restrict to orders that have EVER been retracked (a durable
   * ORDER_RETRACKED timeline event exists), including holds already resolved.
   * Applies on both the Awaiting and Remitted tabs. Finance reconciliation filter.
   */
  retracked: z.enum(['any']).optional(),
  /** Sort field. 'deliveredAt'/'totalAmount'/'orderNumber' are orders-view only;
   *  'orderCount'/'batchTotal'/'deliveryFee' sort the batches view by per-batch
   *  aggregates. Unknown-for-the-view values fall back to sentAt. */
  sortBy: z
    .enum(['sentAt', 'deliveredAt', 'totalAmount', 'deliveryFee', 'orderNumber', 'orderCount', 'batchTotal'])
    .optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
  page: z.number().int().min(1).default(1),
  // Up to 1000 for normal views; higher ceiling lets the "Generate report"
  // export pull the full filtered order set in a single request.
  limit: z.number().int().min(1).max(10000).default(20),
  /** When true, skip paginated records and only return summary stats + empty records array. */
  summaryOnly: z.boolean().optional().default(false),
  /**
   * Scope EVERY total, list, and batch to a single currency. Remittances never
   * mix currencies (a batch is single-currency; totals summed across currencies
   * are meaningless). When set, all SUMs + rows filter to this currency code.
   */
  currencyCode: z.string().trim().toUpperCase().max(5).optional(),
});
export type ListDeliveryRemittancesInput = z.infer<typeof listDeliveryRemittancesSchema>;

/**
 * Phase 18 — accountant view of "delivered orders not yet on a remittance".
 * Replaces the old TPL_MANAGER-only signature. Filters mirror the Finance page picker.
 */
export const listDeliveryRemittanceEligibleOrdersSchema = z.object({
  logisticsLocationId: z.string().uuid().optional(),
  search: z.string().trim().max(200).optional(),
  startDate: z.string().date().optional(),
  endDate: z.string().date().optional(),
  // Which date column the startDate/endDate window filters on, so the Awaiting
  // list matches the "Awaiting · Period" stat tile (which respects the same
  // toggle). 'deliveredAt' is the correct scope for remittance timing; defaults
  // to createdAt to mirror the tile's default.
  dateScope: z.enum(['createdAt', 'deliveredAt']).optional(),
  orderIds: z.array(z.string().uuid()).max(200).optional(),
  /** Scope the awaiting-remittance list to a single currency (never mix). */
  currencyCode: z.string().trim().toUpperCase().max(5).optional(),
  /**
   * When 'any', restrict to orders that have EVER been retracked (a durable
   * ORDER_RETRACKED timeline event exists). Mirrors the Remitted tab filter.
   */
  retracked: z.enum(['any']).optional(),
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(1000).default(100),
});
export type ListDeliveryRemittanceEligibleOrdersInput = z.infer<typeof listDeliveryRemittanceEligibleOrdersSchema>;

export const markDeliveryRemittanceReceivedSchema = z.object({
  deliveryRemittanceId: z.string().uuid(),
});
export type MarkDeliveryRemittanceReceivedInput = z.infer<typeof markDeliveryRemittanceReceivedSchema>;

export const getDeliveryRemittanceSchema = z.object({
  deliveryRemittanceId: z.string().uuid(),
});
export type GetDeliveryRemittanceInput = z.infer<typeof getDeliveryRemittanceSchema>;

export const disputeDeliveryRemittanceSchema = z.object({
  deliveryRemittanceId: z.string().uuid(),
  disputeReason: z.string().min(10, 'Dispute reason must be at least 10 characters').max(1000),
});
export type DisputeDeliveryRemittanceInput = z.infer<typeof disputeDeliveryRemittanceSchema>;

/**
 * Logistics cash statement (quick ledger) for one location or one partner rollup.
 * Exactly one of logisticsLocationId / providerId is required.
 */
export const getCashLedgerStatementSchema = z
  .object({
    logisticsLocationId: z.string().uuid().optional(),
    providerId: z.string().uuid().optional(),
    startDate: z.string().date().optional(),
    endDate: z.string().date().optional(),
    dateScope: z.enum(['createdAt', 'deliveredAt']).optional().default('createdAt'),
  })
  .refine((v) => Boolean(v.logisticsLocationId) !== Boolean(v.providerId), {
    message: 'Provide exactly one of logisticsLocationId or providerId',
  });
export type GetCashLedgerStatementInput = z.infer<typeof getCashLedgerStatementSchema>;
