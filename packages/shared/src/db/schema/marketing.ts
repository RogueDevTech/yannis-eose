import { uuid, pgTable, text, numeric, jsonb, timestamp, index, integer, bigint, date, uniqueIndex } from 'drizzle-orm/pg-core';
import { deploymentTypeEnum, fundingStatusEnum, fundingRequestStatusEnum, fundingRefundStatusEnum, fundingAdjustmentDirectionEnum, fundingAdjustmentStatusEnum, mbFundTransferStatusEnum, recordStatusEnum, adSpendStatusEnum, adPlatformEnum, expenseCategoryEnum } from './enums';
import { uuidv7Pk, temporalColumns, timestampColumns } from './helpers';
import { users } from './users';
import { products } from './products';
import { branches } from './branches';
import { branchGroups } from './branch-groups';

// Table: offer_groups — reusable multi-item offers
export const offerGroups = pgTable('offer_groups', {
  id: uuidv7Pk(),
  name: text('name').notNull(),
  status: recordStatusEnum('status').default('ACTIVE').notNull(),
  createdBy: uuid('created_by')
    .notNull()
    .references(() => users.id),
  ...temporalColumns,
  ...timestampColumns,
});

// Table: offer_group_items — offer items within a group
export const offerGroupItems = pgTable(
  'offer_group_items',
  {
    id: uuidv7Pk(),
    offerGroupId: uuid('offer_group_id')
      .notNull()
      .references(() => offerGroups.id, { onDelete: 'cascade' }),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id),
    label: text('label').notNull(),
    quantity: integer('quantity').notNull().default(1),
    price: numeric('price', { precision: 12, scale: 2 }).notNull(),
    imageUrl: text('image_url'),
    sortOrder: integer('sort_order').notNull().default(0),
    status: recordStatusEnum('status').default('ACTIVE').notNull(),
    ...temporalColumns,
    ...timestampColumns,
  },
  (table) => ({
    groupSortIdx: index('offer_group_items_group_sort_idx').on(table.offerGroupId, table.sortOrder),
    productIdx: index('offer_group_items_product_idx').on(table.productId),
    statusIdx: index('offer_group_items_status_idx').on(table.status),
  }),
);

// Table: offer_group_item_prices — per-currency price for an offer group item.
// Holds ONLY non-default currencies; the base (NGN) price stays on
// offer_group_items.price. Absent/<=0 = "not priced" → hidden on forms.
export const offerGroupItemPrices = pgTable(
  'offer_group_item_prices',
  {
    id: uuid('id').primaryKey().notNull(),
    offerGroupItemId: uuid('offer_group_item_id')
      .notNull()
      .references(() => offerGroupItems.id, { onDelete: 'cascade' }),
    currencyCode: text('currency_code').notNull(),
    price: numeric('price', { precision: 12, scale: 2 }).notNull(),
    ...timestampColumns,
  },
  (table) => ({
    uniq: index('offer_group_item_prices_item_idx').on(table.offerGroupItemId),
  }),
);

// Table 7: offer_templates — pre-configured sale offers
export const offerTemplates = pgTable('offer_templates', {
  id: uuidv7Pk(),
  productId: uuid('product_id')
    .notNull()
    .references(() => products.id),
  name: text('name').notNull(),
  price: numeric('price', { precision: 12, scale: 2 }).notNull(),
  /** Sellable bundle quantity for this tier (Edge form / orders). */
  quantity: integer('quantity').notNull().default(1),
  /** Thumbnail gallery for this tier on public forms (URLs). */
  imageUrls: jsonb('image_urls').notNull().default([]),
  variants: jsonb('variants'),
  createdBy: uuid('created_by')
    .notNull()
    .references(() => users.id),
  status: recordStatusEnum('status').default('ACTIVE').notNull(),
  ...temporalColumns,
  ...timestampColumns,
});

// Table: offer_template_prices — per-currency price for an offer template tier.
// Holds ONLY non-default currencies; the base (NGN) price stays on
// offer_templates.price. Absent/<=0 = "not priced" → hidden on forms.
export const offerTemplatePrices = pgTable(
  'offer_template_prices',
  {
    id: uuid('id').primaryKey().notNull(),
    offerTemplateId: uuid('offer_template_id')
      .notNull()
      .references(() => offerTemplates.id, { onDelete: 'cascade' }),
    currencyCode: text('currency_code').notNull(),
    price: numeric('price', { precision: 12, scale: 2 }).notNull(),
    ...timestampColumns,
  },
  (table) => ({
    tplIdx: index('offer_template_prices_tpl_idx').on(table.offerTemplateId),
  }),
);

// Table 8: campaigns — media buyer campaigns
export const campaigns = pgTable('campaigns', {
  id: uuidv7Pk(),
  mediaBuyerId: uuid('media_buyer_id')
    .notNull()
    .references(() => users.id),
  name: text('name').notNull(),
  productIds: jsonb('product_ids'),
  offerTemplateId: uuid('offer_template_id').references(() => offerTemplates.id),
  offerGroupId: uuid('offer_group_id').references(() => offerGroups.id),
  formConfig: jsonb('form_config'),
  deploymentType: deploymentTypeEnum('deployment_type').default('HOSTED').notNull(),
  status: recordStatusEnum('status').default('ACTIVE').notNull(),
  /** Branch this campaign belongs to; aligns with orders and RLS. */
  branchId: uuid('branch_id').references(() => branches.id),
  ...temporalColumns,
  ...timestampColumns,
});

// Table: marketing_funding_requests — declared before marketing_funding for FK from ledger → request
export const marketingFundingRequests = pgTable('marketing_funding_requests', {
  id: uuidv7Pk(),
  requesterId: uuid('requester_id')
    .notNull()
    .references(() => users.id),
  /**
   * The user the request is directed at — Head of Marketing or Finance Officer
   * (CEO directive 2026-05-03). NULL = legacy broadcast row created before
   * migration 0106; legacy visibility falls back to the role-based audience
   * (HoM for MB requests, Finance/SuperAdmin for HoM requests).
   */
  targetUserId: uuid('target_user_id').references(() => users.id),
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  reason: text('reason'),
  status: fundingRequestStatusEnum('status').default('PENDING').notNull(),
  receiptUrl: text('receipt_url'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  resolvedBy: uuid('resolved_by').references(() => users.id),
  ...temporalColumns,
});

// Table 14: marketing_funding — HoM funding to Media Buyers (and Finance→HoM); optional link to approved request
// Unique on source_funding_request_id (partial, WHERE NOT NULL) is enforced in SQL migration 0070 only.
export const marketingFunding = pgTable('marketing_funding', {
  id: uuidv7Pk(),
  senderId: uuid('sender_id')
    .notNull()
    .references(() => users.id),
  receiverId: uuid('receiver_id')
    .notNull()
    .references(() => users.id),
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  receiptUrl: text('receipt_url'),
  status: fundingStatusEnum('status').default('SENT').notNull(),
  /** Free-text reason captured when the disbursement is sent, so reviewers can see why the money moved. Optional. */
  notes: text('notes'),
  sentAt: timestamp('sent_at', { withTimezone: true }).defaultNow().notNull(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  /** When set, this ledger row was created by approving the linked funding request. */
  sourceFundingRequestId: uuid('source_funding_request_id').references(() => marketingFundingRequests.id),
  /** Receiver's reason when marking the funding Not Received (DISPUTED). Mig 0348. */
  disputeReason: text('dispute_reason'),
  ...temporalColumns,
});

/**
 * marketing_funding_reversals — the reversal transaction linked to an erroneous
 * funding (mig 0348). Append-only: one row per reversed funding (unique
 * funding_id guards against a double reversal). The original funding row is
 * kept and flipped to REVERSED, which drops it out of every balance.
 */
export const marketingFundingReversals = pgTable('marketing_funding_reversals', {
  id: uuidv7Pk(),
  fundingId: uuid('funding_id')
    .notNull()
    .references(() => marketingFunding.id),
  senderId: uuid('sender_id')
    .notNull()
    .references(() => users.id),
  receiverId: uuid('receiver_id')
    .notNull()
    .references(() => users.id),
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  /** Status of the original funding when it was reversed. */
  previousStatus: fundingStatusEnum('previous_status').notNull(),
  reason: text('reason').notNull(),
  /** Receiver's available balance just before the reversal; null when never credited. */
  receiverBalanceBefore: numeric('receiver_balance_before', { precision: 14, scale: 2 }),
  reversedBy: uuid('reversed_by')
    .notNull()
    .references(() => users.id),
  reversedAt: timestamp('reversed_at', { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * marketing_funding_refunds (mig 0361): a funding receiver returns unspent money
 * to the person who funded them. Always linked to ONE original funding row,
 * which is never edited. PENDING/APPROVED hold the amount out of the refunder's
 * balance; COMPLETED debits the refunder and credits the funder; REJECTED and
 * CANCELLED release the hold. System-versioned (history twin).
 */
export const marketingFundingRefunds = pgTable('marketing_funding_refunds', {
  id: uuidv7Pk(),
  /** Human reference shown everywhere, e.g. RF-0F3A9C21. Unique. */
  reference: text('reference').notNull(),
  fundingId: uuid('funding_id')
    .notNull()
    .references(() => marketingFunding.id),
  /** The receiver of the original funding, returning money. */
  refunderId: uuid('refunder_id')
    .notNull()
    .references(() => users.id),
  /** The sender of the original funding, receiving the money back. */
  funderId: uuid('funder_id')
    .notNull()
    .references(() => users.id),
  /** The company both parties share (refunds never cross companies). Null only for company-money funders with no branch. */
  groupId: uuid('group_id').references(() => branchGroups.id),
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  /** Funding is naira-only today; recorded for the audit trail. */
  currencyCode: text('currency_code').default('NGN').notNull(),
  reason: text('reason').notNull(),
  receiptUrl: text('receipt_url'),
  status: fundingRefundStatusEnum('status').default('PENDING').notNull(),
  requestedAt: timestamp('requested_at', { withTimezone: true }).defaultNow().notNull(),
  /** Funder (or admin) who approved or rejected. */
  reviewedBy: uuid('reviewed_by').references(() => users.id),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  /** Rejection reason, or an optional approval note. */
  reviewNote: text('review_note'),
  completedBy: uuid('completed_by').references(() => users.id),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
  ...temporalColumns,
  ...timestampColumns,
});

/**
 * marketing_funding_adjustments (mig 0361): approved credit/debit corrections to
 * a funding balance. Requested by one Finance/Admin user and approved by a
 * different one. Only APPROVED rows touch a balance, dated by reviewed_at.
 */
export const marketingFundingAdjustments = pgTable('marketing_funding_adjustments', {
  id: uuidv7Pk(),
  /** e.g. ADJ-0F3A9C21. Unique. */
  reference: text('reference').notNull(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id),
  direction: fundingAdjustmentDirectionEnum('direction').notNull(),
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  currencyCode: text('currency_code').default('NGN').notNull(),
  reason: text('reason').notNull(),
  relatedFundingId: uuid('related_funding_id').references(() => marketingFunding.id),
  /** First day of the closed month this corrects, if any. */
  relatedPeriodMonth: date('related_period_month'),
  status: fundingAdjustmentStatusEnum('status').default('PENDING').notNull(),
  requestedBy: uuid('requested_by')
    .notNull()
    .references(() => users.id),
  requestedAt: timestamp('requested_at', { withTimezone: true }).defaultNow().notNull(),
  reviewedBy: uuid('reviewed_by').references(() => users.id),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  reviewNote: text('review_note'),
  ...temporalColumns,
  ...timestampColumns,
});

/**
 * marketing_funding_period_closes (mig 0361): Finance closes a month per company.
 * Append-only (DB trigger). One row per company per month.
 */
export const marketingFundingPeriodCloses = pgTable(
  'marketing_funding_period_closes',
  {
    id: uuidv7Pk(),
    groupId: uuid('group_id')
      .notNull()
      .references(() => branchGroups.id),
    /** First day of the closed month, 'YYYY-MM-01' (Lagos calendar). */
    periodMonth: date('period_month').notNull(),
    closedBy: uuid('closed_by')
      .notNull()
      .references(() => users.id),
    closedAt: timestamp('closed_at', { withTimezone: true }).defaultNow().notNull(),
    userCount: integer('user_count').default(0).notNull(),
    totalClosing: numeric('total_closing', { precision: 14, scale: 2 }).default('0').notNull(),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    groupMonthUq: uniqueIndex('marketing_funding_period_closes_group_month_uq').on(t.groupId, t.periodMonth),
  }),
);

/**
 * marketing_funding_period_balances (mig 0361): each recipient's frozen figures
 * for a closed month. Append-only (DB trigger).
 */
export const marketingFundingPeriodBalances = pgTable(
  'marketing_funding_period_balances',
  {
    id: uuidv7Pk(),
    closeId: uuid('close_id')
      .notNull()
      .references(() => marketingFundingPeriodCloses.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    opening: numeric('opening', { precision: 14, scale: 2 }).notNull(),
    received: numeric('received', { precision: 14, scale: 2 }).notNull(),
    distributed: numeric('distributed', { precision: 14, scale: 2 }).notNull(),
    expenses: numeric('expenses', { precision: 14, scale: 2 }).notNull(),
    refundsOut: numeric('refunds_out', { precision: 14, scale: 2 }).notNull(),
    refundsIn: numeric('refunds_in', { precision: 14, scale: 2 }).notNull(),
    credits: numeric('credits', { precision: 14, scale: 2 }).notNull(),
    debits: numeric('debits', { precision: 14, scale: 2 }).notNull(),
    corrections: numeric('corrections', { precision: 14, scale: 2 }).notNull(),
    closing: numeric('closing', { precision: 14, scale: 2 }).notNull(),
    pendingExpenses: numeric('pending_expenses', { precision: 14, scale: 2 }).notNull(),
    pendingRefunds: numeric('pending_refunds', { precision: 14, scale: 2 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    closeUserUq: uniqueIndex('marketing_funding_period_balances_close_user_uq').on(t.closeId, t.userId),
  }),
);

// Table 15: ad_spend_logs — daily ad spend records
export const adSpendLogs = pgTable('ad_spend_logs', {
  id: uuidv7Pk(),
  mediaBuyerId: uuid('media_buyer_id')
    .notNull()
    .references(() => users.id),
  productId: uuid('product_id')
    .references(() => products.id),
  campaignId: uuid('campaign_id')
    .references(() => campaigns.id),
  /**
   * Branch the spend belongs to (column since migration 0041). Stamped at log
   * time; CPA/ROAS scope spend by it the same way they scope orders by
   * `orders.branch_id`. Older rows are NULL: readers fall back through
   * `adSpendBranchSql()` (apps/api/src/marketing/ad-spend-branch-scope.ts).
   */
  branchId: uuid('branch_id').references(() => branches.id),
  spendAmount: numeric('spend_amount', { precision: 12, scale: 2 }).notNull(),
  screenshotUrl: text('screenshot_url'),
  /** Optional link to the actual ad creative (Meta Ads Manager URL, TikTok Ads URL, etc.). */
  adUrl: text('ad_url'),
  /** Ad platform — defaults to FACEBOOK (vast majority of spend). */
  platform: adPlatformEnum('platform').default('FACEBOOK').notNull(),
  /** When `platform` is OTHER, Media Buyer–supplied label (e.g. Snapchat). Otherwise null. */
  platformCustomLabel: text('platform_custom_label'),
  /** Expense category — only AD_SPEND rows feed into CPA/ROAS. Others deduct from balance only. */
  category: expenseCategoryEnum('category').default('AD_SPEND').notNull(),
  /** Free-text description for non-AD_SPEND categories (e.g. "WhatsApp API credits for May"). */
  description: text('description'),
  /**
   * Manual order-split entered by the Media Buyer when creating the batch.
   * The Add Expense modal asks for the form's total order count from the
   * system, then has the MB split that total across each line — sum of
   * line.attributed_order_count must equal the system total. Used to compute
   * per-line CPA (= spend / attributed_order_count) at view time.
   *
   * 0 means "not yet split" — pre-directive rows fall back to the snapshot
   * interval calc so historical reports stay valid.
   */
  attributedOrderCount: integer('attributed_order_count').default(0).notNull(),
  /** System-derived order count frozen at log/update time (new daily flow). */
  orderCountSnapshot: integer('order_count_snapshot'),
  spendDate: timestamp('spend_date', { withTimezone: true }).notNull(),
  status: adSpendStatusEnum('status').default('PENDING').notNull(),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  approvedBy: uuid('approved_by').references(() => users.id),
  rejectionReason: text('rejection_reason'),
  rejectedAt: timestamp('rejected_at', { withTimezone: true }),
  rejectedBy: uuid('rejected_by').references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  ...temporalColumns,
});

/**
 * cross_funnel_attempts — same customer (phone) tried to order the same product
 * via a DIFFERENT Media Buyer's funnel within the dedup window. The first MB to
 * land an order wins attribution; subsequent submissions are recorded here, NOT
 * created as orders, NOT seen by CS, and NOT counted in any metric.
 *
 * Purpose: give each MB visibility that their funnel is generating real interest
 * even when they didn't get attribution. Strictly per-MB visibility.
 *
 * `original_order_id` FK is enforced at the DB level only (SQL migration) to
 * avoid a circular Drizzle import between marketing.ts and orders.ts.
 */
export const crossFunnelAttempts = pgTable(
  'cross_funnel_attempts',
  {
    id: uuidv7Pk(),
    /** SHA-256 hash of the normalized phone. */
    customerPhoneHash: text('customer_phone_hash').notNull(),
    /** Raw phone — visible to the runner-up MB on the cross-funnel page. */
    customerPhone: text('customer_phone'),
    customerName: text('customer_name').notNull(),
    productId: uuid('product_id')
      .notNull()
      .references(() => products.id),
    /**
     * Whose form caught the duplicate. They are the only non-admin who can see
     * this row.
     *
     * NULLABLE since 0346: when neither the submission nor the winning order
     * yields a media buyer, the attempt is still recorded rather than dropped.
     * Such a row is invisible to any individual MB (they match on
     * media_buyer_id = caller.id) but remains visible to Admin/HoM via
     * branch_id — an admin-visible row beats no row at all.
     */
    mediaBuyerId: uuid('media_buyer_id').references(() => users.id),
    /** Their funnel/campaign. */
    campaignId: uuid('campaign_id').references(() => campaigns.id),
    /** Branch context for HoM scoping. Derived from campaign or MB at insert. */
    branchId: uuid('branch_id').references(() => branches.id),
    /**
     * The winning order id. POLYMORPHIC — it may reference a row in `orders`,
     * `cart_orders`, or `follow_up_orders` (see originalOrderSource), and may be
     * null if the order was hard-deleted. The orders-only DB foreign key that
     * migration 0082 created here was dropped in migration 0305 precisely so
     * non-orders winners are insertable; do NOT re-add a single-table FK.
     */
    originalOrderId: uuid('original_order_id'),
    /** Which table the winner lives in: 'orders' | 'cart_orders' | 'follow_up_orders'. */
    originalOrderSource: text('original_order_source'),
    /** Denormalized — who got attribution. Useful for the MB to see "credited to X". */
    originalMediaBuyerId: uuid('original_media_buyer_id').references(() => users.id),
    /** Denormalized winner campaign (source-agnostic). Prefer over joining to orders. */
    originalCampaignId: uuid('original_campaign_id'),
    /** Denormalized winner human order number (YNS-XXXXX) across all order tables. */
    originalOrderNumber: integer('original_order_number'),
    /** Denormalized winner lifecycle status at time of the blocked attempt. */
    originalOrderStatus: text('original_order_status'),
    /**
     * The order the duplicate cleanup cron removed or flagged (0355). NULL when
     * the submission was blocked at entry, so no order exists. Not an FK: the
     * order may later be hard-deleted.
     */
    duplicateOrderId: uuid('duplicate_order_id'),
    attemptedAt: timestamp('attempted_at', { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    mediaBuyerAttemptedAtIdx: index('cfa_media_buyer_attempted_at_idx').on(
      table.mediaBuyerId,
      table.attemptedAt,
    ),
    branchAttemptedAtIdx: index('cfa_branch_attempted_at_idx').on(
      table.branchId,
      table.attemptedAt,
    ),
    phoneProductIdx: index('cfa_phone_product_idx').on(
      table.customerPhoneHash,
      table.productId,
      table.attemptedAt,
    ),
    originalOrderIdx: index('cfa_original_order_idx').on(table.originalOrderId),
  }),
);

// ── MB Fund Transfers — peer-to-peer funding within a branch ────────────
export const mbFundTransfers = pgTable('mb_fund_transfers', {
  id: uuidv7Pk(),
  senderMbId: uuid('sender_mb_id').notNull().references(() => users.id),
  receiverMbId: uuid('receiver_mb_id').notNull().references(() => users.id),
  amount: numeric('amount', { precision: 12, scale: 2 }).notNull(),
  reason: text('reason'),
  status: mbFundTransferStatusEnum('status').default('PENDING').notNull(),
  branchId: uuid('branch_id').references(() => branches.id),
  approvedBy: uuid('approved_by').references(() => users.id),
  approvedAt: timestamp('approved_at', { withTimezone: true }),
  rejectedBy: uuid('rejected_by').references(() => users.id),
  rejectedAt: timestamp('rejected_at', { withTimezone: true }),
  rejectionReason: text('rejection_reason'),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  /** The marketing_funding ledger row created on acceptance. */
  ledgerEntryId: uuid('ledger_entry_id').references(() => marketingFunding.id),
  ...temporalColumns,
  ...timestampColumns,
}, (table) => ({
  senderStatusIdx: index('mb_ft_sender_status_idx').on(table.senderMbId, table.status),
  receiverStatusIdx: index('mb_ft_receiver_status_idx').on(table.receiverMbId, table.status),
  branchStatusIdx: index('mb_ft_branch_status_idx').on(table.branchId, table.status),
}));

/**
 * Table: campaign_views — form-landing telemetry (Form Analytics).
 *
 * One row per public-form load, written by the edge worker's fire-and-forget
 * `/track-view` beacon. Append-mostly: the only mutation is a single dwell_ms
 * enrichment when the visitor leaves. Intentionally NON-temporal — this is
 * high-cardinality analytics telemetry, not an auditable business record, so it
 * carries no temporalColumns and is deliberately excluded from the history-capture
 * trigger loop (see migration 0296 header). A "unique visitor" = distinct
 * session_id, deduped at READ time (COUNT DISTINCT); there is no write-time
 * unique constraint because a legitimate reload creates a new row.
 *
 * media_buyer_id + branch_id are copied from the campaign at view time so
 * reporting can scope (branchScopeCondition / mediaBuyerId / supervisorScope)
 * without joining campaigns, and so counts survive later campaign edits.
 */
export const campaignViews = pgTable(
  'campaign_views',
  {
    id: uuidv7Pk(),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => campaigns.id),
    /** Copied from the campaign at view time (nullable defensively). */
    mediaBuyerId: uuid('media_buyer_id').references(() => users.id),
    /** Copied from the campaign at view time; enables direct branch scoping. */
    branchId: uuid('branch_id').references(() => branches.id),
    /** Client-generated UUID (crypto.randomUUID). Dedupe key + attribution join to orders/carts. */
    sessionId: text('session_id').notNull(),
    viewedAt: timestamp('viewed_at', { withTimezone: true }).defaultNow().notNull(),
    /** Filled by the leave-beacon (visibilitychange/pagehide). NULL until then. */
    dwellMs: integer('dwell_ms'),
    /**
     * Which render path served the form: 'hosted' | 'iframe' | 'embedded' | 'fallback'.
     * Plain text (not the deployment_type enum) — the worker's formMode strings are
     * lowercase and include 'fallback', which the enum does not model. Telemetry, so
     * we store the raw string rather than risk an enum-mismatch insert failure.
     */
    deploymentType: text('deployment_type'),
    referrer: text('referrer'),
    /**
     * Hostname of the website the form was shown on (0356). Embedded: the page
     * itself; iframe: the parent page; hosted: the page that sent the visitor.
     * Hostname only, never a path or query. NULL for views before 0356.
     */
    hostDomain: text('host_domain'),
    userAgent: text('user_agent'),
    /** From Cloudflare's cf-ipcountry header. */
    country: text('country'),
    ...timestampColumns,
  },
  (table) => ({
    campaignIdx: index('campaign_views_campaign_idx').on(table.campaignId),
    viewedAtIdx: index('campaign_views_viewed_at_idx').on(table.viewedAt),
    sessionIdx: index('campaign_views_session_idx').on(table.sessionId),
    branchIdx: index('campaign_views_branch_idx').on(table.branchId),
    mbIdx: index('campaign_views_mb_idx').on(table.mediaBuyerId),
    campaignViewedIdx: index('campaign_views_campaign_viewed_idx').on(table.campaignId, table.viewedAt),
  }),
);

/**
 * Table: campaign_view_daily — one row per form per Lagos day, for days whose raw
 * campaign_views were removed after 30 days (0373, owner 2026-12-08). Filled by
 * DataRetentionService; Form Analytics adds it to the remaining raw views. A day is
 * either raw or summarised, never both. Funnel counts are frozen at summary time.
 * Non-temporal telemetry like campaign_views (no history twin).
 */
export const campaignViewDaily = pgTable(
  'campaign_view_daily',
  {
    id: uuidv7Pk(),
    day: date('day').notNull(),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => campaigns.id),
    mediaBuyerId: uuid('media_buyer_id').references(() => users.id),
    branchId: uuid('branch_id').references(() => branches.id),
    /** Raw page loads that day. */
    views: integer('views').notNull().default(0),
    /** Distinct sessions that day (a visitor on two days counts on both). */
    visitors: integer('visitors').notNull().default(0),
    dwellSumMs: bigint('dwell_sum_ms', { mode: 'number' }).notNull().default(0),
    dwellCount: integer('dwell_count').notNull().default(0),
    /** Carts / orders created that day by a session that viewed the form that day. */
    startedCart: integer('started_cart').notNull().default(0),
    ordered: integer('ordered').notNull().default(0),
    confirmed: integer('confirmed').notNull().default(0),
    delivered: integer('delivered').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => ({
    dayIdx: index('campaign_view_daily_day_idx').on(table.day),
    campaignDayIdx: index('campaign_view_daily_campaign_day_idx').on(table.campaignId, table.day),
    mbIdx: index('campaign_view_daily_mb_idx').on(table.mediaBuyerId),
    branchIdx: index('campaign_view_daily_branch_idx').on(table.branchId),
  }),
);

/**
 * Table: form_submit_attempts — public-form submits that did NOT go through
 * (migration 0350). Written by the edge worker's fire-and-forget /track-submit
 * beacon. Non-temporal telemetry like campaign_views: no history twin.
 *
 * outcome: BROWSER_BLOCKED (reason = field names the browser refused),
 * FORM_BLOCKED (reason = error the form showed before sending),
 * SERVER_REJECTED (reason = error shown after sending).
 * Reasons never contain values the customer typed.
 */
export const formSubmitAttempts = pgTable(
  'form_submit_attempts',
  {
    id: uuidv7Pk(),
    campaignId: uuid('campaign_id')
      .notNull()
      .references(() => campaigns.id),
    /** Copied from the campaign at write time. */
    mediaBuyerId: uuid('media_buyer_id').references(() => users.id),
    /** Copied from the campaign at write time. */
    branchId: uuid('branch_id').references(() => branches.id),
    sessionId: text('session_id'),
    outcome: text('outcome').notNull(),
    reason: text('reason'),
    deploymentType: text('deployment_type'),
    userAgent: text('user_agent'),
    country: text('country'),
    attemptedAt: timestamp('attempted_at', { withTimezone: true }).defaultNow().notNull(),
    ...timestampColumns,
  },
  (table) => ({
    campaignAttemptedIdx: index('form_submit_attempts_campaign_attempted_idx').on(table.campaignId, table.attemptedAt),
    attemptedIdx: index('form_submit_attempts_attempted_idx').on(table.attemptedAt),
    branchIdx: index('form_submit_attempts_branch_idx').on(table.branchId),
    sessionIdx: index('form_submit_attempts_session_idx').on(table.sessionId),
  }),
);
