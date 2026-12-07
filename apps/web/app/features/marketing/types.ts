export interface FundingRecord {
  id: string;
  senderId: string;
  receiverId: string;
  amount: string;
  receiptUrl: string | null;
  status: string;
  sentAt: string;
  verifiedAt: string | null;
  senderName?: string | null;
  receiverName?: string | null;
  /**
   * When this transfer was created from an approved funding request, this points back at
   * the request id. The unified feeds use it to drop the request row (now redundant) and
   * keep the transfer as the canonical record post-approval.
   */
  sourceFundingRequestId?: string | null;
}

export interface FundingBalanceRow {
  userId: string;
  name: string;
  role: string;
  isTeamSupervisor?: boolean;
  /** Account is ACTIVE. False for a deactivated recipient still holding funds. */
  isActive?: boolean;
  /** User status — only set for inactive/deactivated MBs surfaced via leaderboard. */
  userStatus?: 'ACTIVE' | 'INACTIVE' | 'PROBATION';
  totalReceived: string;
  totalDistributed: string;
  totalSpend: string;
  /** Breakdown of `totalSpend`: approvedAdSpend + pendingAdSpend + otherExpenses = totalSpend. */
  spendBreakdown?: {
    approvedAdSpend: string;
    pendingAdSpend: string;
    otherExpenses: string;
  };
  balance: string;
  /** This month's confirmation rate (0–100), when loaded from team page with leaderboard */
  confirmationRate?: number;
  /** This month's delivery rate (0–100), when loaded from team page with leaderboard */
  deliveryRate?: number;
  /** Orders created in period (`orders.created_at`), when merged from leaderboard — Media Buyers only */
  totalOrders?: number;
  /** Orders confirmed or beyond (includes delivered/remitted) */
  confirmedOrders?: number;
  /** Orders delivered + remitted */
  deliveredOrders?: number;
  /** Delivered revenue (funnel + cart) in ₦, every currency FX-converted. From leaderboard, Media Buyers only. */
  deliveredRevenue?: number;
  /** Delivered revenue split by frozen currency ({ NGN: x, GHS: y }), raw
   *  amounts. `deliveredRevenue` is these converted to ₦ via FX. */
  deliveredRevenueByCurrency?: Record<string, number>;
  /** Raw amounts per currency with no FX rate, left out of `deliveredRevenue` and ROAS. */
  unconvertedRevenueByCurrency?: Record<string, number>;
  /** Carry-over delivered: delivered this period but generated in a prior month. Display-only. */
  deliveredThisMonth?: number;
  /** AD_SPEND-only total (drives CPA/ROAS), when merged from leaderboard */
  adSpend?: number;
  /** Ad spend / total orders (period), when merged from leaderboard */
  cpa?: number;
  /** Ad spend / funnel (front-end) orders only. Reported alongside `cpa`. */
  funnelCpa?: number;
  /** Front-end order count — the Funnel CPA denominator. */
  funnelOrders?: number;
  trueRoas?: number;
  /** min(1, trueRoas / target); null when no ad spend in period */
  profitabilityScore?: number | null;
}

export interface MarketingTeamOverviewStats {
  teamMembers: number;
  totalOrders: number;
  activeOrders: number;
  inactiveOrders: number;
  averageConfirmationRate: number | null;
  averageDeliveryRate: number | null;
  totalAdSpend: number;
  totalExpenses: number;
  avgCpa: number;
  /** Team-level ad spend / funnel orders. Shown beside `avgCpa`. */
  funnelCpa: number;
  /** Team-level front-end order count. */
  funnelOrders: number;
  /** Sum of members' delivered revenue in ₦ (FX-converted). ROAS numerator. */
  totalDeliveredRevenue: number;
  /** Team ROAS = totalDeliveredRevenue / totalAdSpend; null when no ad spend. */
  roas: number | null;
  totalDisbursed: number;
  mbUnspentBalance: number;
  mbCount: number;
  /** Sum of carry-over delivered across all members: delivered this period but generated in a prior month. Display-only. */
  totalCarryOver?: number;
}

/** Rolled-up metrics for one marketing squad (`branch_teams` MARKETING). */
export interface MarketingSquadOverview {
  id: string;
  name: string;
  branchId: string;
  supervisorNames: string[];
  memberIds: string[];
  memberCount: number;
  totalOrders: number;
  confirmedOrders: number;
  deliveredOrders: number;
  /** Carry-over delivered: delivered this period but generated in a prior month. Display-only. */
  deliveredThisMonth?: number;
  confirmationRate: number | null;
  deliveryRate: number | null;
  totalAdSpend: number;
  avgCpa: number | null;
  /** Squad ad spend / funnel orders. Shown beside `avgCpa`. */
  funnelCpa: number | null;
  /** Squad front-end order count. */
  funnelOrders: number;
  /** Squad delivered revenue in ₦ (FX-converted). */
  deliveredRevenue: number;
  /** Squad ROAS = deliveredRevenue / totalAdSpend; null when no ad spend. */
  roas: number | null;
  totalBalance: number;
  totalReceived: number;
  totalSpent: number;
  totalDistributed: number;
  /** Mean profitability among members who have a score; null when none. */
  profitabilityScore: number | null;
}

export interface FundingRequestRecord {
  id: string;
  requesterId: string;
  targetUserId?: string | null;
  amount: string;
  reason: string | null;
  status: string;
  receiptUrl: string | null;
  createdAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  /** Requester display name when returned by API (e.g. listFundingRequests join) */
  requesterName?: string | null;
  targetUserName?: string | null;
}

export type DistributingFundingEntryType = 'transfer' | 'request';

export interface DistributingFundingTransferEntry {
  id: string;
  entryType: 'transfer';
  status: 'SENT' | 'COMPLETED' | 'DISPUTED' | 'REVERSED';
  amount: string;
  createdAt: string;
  senderId: string;
  senderName: string | null;
  receiverId: string;
  receiverName: string | null;
  receiptUrl: string | null;
  /**
   * When this transfer was created from an approved funding request. Used in the unified
   * feed to drop the now-redundant request row and surface a small "from request" chip
   * on the transfer instead.
   */
  sourceFundingRequestId?: string | null;
  /** Optional — original requester's name (for the "from request" chip). */
  sourceRequesterName?: string | null;
}

export interface DistributingFundingRequestEntry {
  id: string;
  entryType: 'request';
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  amount: string;
  createdAt: string;
  requesterId: string;
  requesterName: string | null;
  targetUserId: string | null;
  targetUserName: string | null;
  reason: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  receiptUrl: string | null;
}

export type DistributingFundingEntry =
  | DistributingFundingTransferEntry
  | DistributingFundingRequestEntry;

export type AdPlatform = 'FACEBOOK' | 'TIKTOK' | 'GOOGLE' | 'OTHER';
export type ExpenseCategory = 'AD_SPEND' | 'AD_ACCOUNT' | 'RECRUITMENT_AD' | 'WHATSAPP_CAMPAIGN' | 'UGC_PRODUCTION' | 'OTHER';

export interface AdSpendRecord {
  id: string;
  mediaBuyerId: string;
  productId: string;
  campaignId: string;
  spendAmount: string;
  screenshotUrl: string;
  adUrl?: string | null;
  platform?: AdPlatform;
  platformCustomLabel?: string | null;
  category?: ExpenseCategory;
  description?: string | null;
  spendDate: string;
  createdAt?: string;
  status: string;
  approvedAt: string | null;
  approvedBy: string | null;
  rejectionReason?: string | null;
  rejectedAt?: string | null;
  rejectedBy?: string | null;
  /** Populated by `listAdSpend` — same window as Log Ad Spend preview. */
  orderCount?: number;
  indicativeCpa?: number | null;
}

/** `marketing.previewAdSpendInterval` — form helper, not the same window as dashboard CPA. */
export interface AdSpendIntervalPreview {
  orderCount: number;
  priorSpendDate: string | null;
  windowStartExclusive: string | null;
  indicativeCpa: number | null;
}

/** Counts for ad spend log status filter (scoped by date + branch + search + optional product/campaign). */
export interface AdSpendStatusCounts {
  PENDING: number;
  APPROVED: number;
  REJECTED: number;
  ALL: number;
}

export interface Metrics {
  totalSpend: number;
  pendingSpend: number;
  approvedSpend: number;
  otherExpenses?: number;
  totalOrders: number;
  deliveredOrders: number;
  /** Carry-over delivered: delivered this period but generated in a prior month. Display-only. */
  deliveredThisMonth?: number;
  deliveredRevenue: number;
  /** Delivered revenue split by frozen currency ({ NGN: x, GHS: y }), raw
   *  amounts. `deliveredRevenue` is these converted to ₦ via FX. */
  deliveredRevenueByCurrency?: Record<string, number>;
  /** Raw amounts per currency with no FX rate, left out of `deliveredRevenue` and ROAS. */
  unconvertedRevenueByCurrency?: Record<string, number>;
  confirmedOrders: number;
  confirmationRate: number;
  cpa: number;
  /** Ad spend / funnel (front-end) orders only. Sits beside `cpa`. */
  funnelCpa: number;
  /** Front-end order count — the Funnel CPA denominator. */
  funnelOrders: number;
  trueRoas: number;
  deliveryRate: number;
}

export interface LeaderboardEntry {
  mediaBuyerId: string;
  /** False for a deactivated media buyer shown for the period they worked. */
  isActive?: boolean;
  name: string;
  email: string;
  totalSpend: number;
  totalOrders: number;
  deliveredOrders: number;
  /** Carry-over delivered: delivered this period but generated in a prior month. Display-only. */
  deliveredThisMonth?: number;
  deliveredRevenue: number;
  /** Delivered revenue split by frozen currency ({ NGN: x, GHS: y }), raw
   *  amounts. `deliveredRevenue` is these converted to ₦ via FX. */
  deliveredRevenueByCurrency?: Record<string, number>;
  /** Raw amounts per currency with no FX rate, left out of `deliveredRevenue` and ROAS. */
  unconvertedRevenueByCurrency?: Record<string, number>;
  confirmedOrders: number;
  confirmationRate: number;
  cpa: number;
  /** Ad spend / funnel (front-end) orders only. Sits beside `cpa`. */
  funnelCpa: number;
  /** Front-end order count — the Funnel CPA denominator. */
  funnelOrders: number;
  trueRoas: number;
  deliveryRate: number;
}

/** Minimal order row for Marketing Overview "Live orders" list. */
export interface MarketingOverviewRecentOrder {
  id: string;
  status: string;
  createdAt: string;
  totalAmount: string | null;
  currencyCode?: string;
  customerName: string;
  mediaBuyerName?: string | null;
}

export interface User {
  id: string;
  name: string;
  email: string;
  role: string;
}

export interface Product {
  id: string;
  name: string;
  sku: string;
}

export interface Campaign {
  id: string;
  name: string;
  status: string;
  /** Pulled through from marketing.listCampaigns so the Add Expense modal can
   * auto-fill the product when a campaign is picked. May be empty/null on older rows. */
  productIds?: string[] | null;
}

/** Optional date filter — when provided, DateFilterBar is shown and data is filtered by it */
export interface MarketingDateFilters {
  startDate: string;
  endDate: string;
  startTime?: string;
  endTime?: string;
  periodAllTime: boolean;
}

/** Counts for funding ledger filters (scoped by date + branch + optional receiver). */
export interface FundingStatusCounts {
  SENT: number;
  COMPLETED: number;
  DISPUTED: number;
  ALL: number;
}

/** Counts for funding request filters (scoped by date + branch + requester for media buyers). */
export interface FundingRequestStatusCounts {
  PENDING: number;
  APPROVED: number;
  REJECTED: number;
  ALL: number;
  PENDING_AMOUNT?: string;
  APPROVED_AMOUNT?: string;
  REJECTED_AMOUNT?: string;
}

export type FundingRequestStatusFilter = 'PENDING' | 'APPROVED' | 'REJECTED';

/**
 * Funding page section — mirrors the two-tier model so the URL matches the user's
 * mental map: "Funds I've Received" or "Funds I Distribute".
 */
export type FundingSection = 'received' | 'distributing' | 'balances' | 'peer';

/** Peer MB fund transfers slice embedded on the Funding page (`section=peer`). */
export interface PeerTransfersSliceData {
  transfers: Array<{
    id: string;
    senderMbId: string;
    senderName: string | null;
    receiverMbId: string;
    receiverName: string | null;
    amount: string;
    reason: string | null;
    status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'ACCEPTED';
    branchId: string | null;
    createdAt: string;
    approvedBy: string | null;
    approverName: string | null;
    approvedAt: string | null;
    rejectedAt: string | null;
    rejectionReason: string | null;
    acceptedAt: string | null;
  }>;
  total: number;
  page: number;
  totalPages: number;
  limit: number;
  direction: string;
  statusCounts: { PENDING: number; APPROVED: number; REJECTED: number; ACCEPTED: number; ALL: number };
  mediaBuyers: Array<{ id: string; name: string }>;
  /** Branch PENDING count for the Peer transfers tab badge (always loaded). */
  pendingApprovalCount: number;
}

/** Within a section, which list is showing — Transfers (money) or Requests (asks). */
export type FundingTab = 'transfers' | 'requests';

/** A paginated transfers slice (one section/tab combination's worth of rows + counts). */
export interface FundingSliceData {
  records: FundingRecord[];
  total: number;
  page: number;
  limit?: number;
  totalPages: number;
  statusCounts: FundingStatusCounts;
  statusFilter?: string;
  searchFilter?: string;
}

/** A paginated requests slice. */
export interface FundingRequestsSliceData {
  records: FundingRequestRecord[];
  total: number;
  page: number;
  limit?: number;
  totalPages: number;
  statusCounts: FundingRequestStatusCounts;
  statusFilter?: FundingRequestStatusFilter;
  searchFilter?: string;
}

/** Per-actor directional summary used by the page top strip. */
export interface FundingDirectionSummary {
  totalReceived: string;
  receivedCount?: number;
  totalDistributed: string;
  distributedCount?: number;
  pendingMarkReceived: number;
  pendingMarkReceivedAmount?: string;
  disputedAsReceiver: number;
  disputedAsSender: number;
  /** Completed refunds in the period (mig 0361), kept apart from funding received / distributed. */
  refundsMade?: string;
  refundsMadeCount?: number;
  refundsReceived?: string;
  refundsReceivedCount?: number;
  /** Open refunds (pending / approved) waiting on the viewer. */
  refundsToReview?: number;
}

/** `/admin/marketing/funding` loader + component props (post 2026-04-26 split) */
export interface MarketingFundingLoaderData {
  /** Role flags + identity */
  viewMode: 'admin' | 'media_buyer';
  currentUserId: string;
  currentUserRole: string;
  canSendFunding: boolean;
  /** Can open the dispute / reversal queue (`marketing.funding.reverse`). */
  canReverseFunding?: boolean;
  /** Can return unspent funding (`marketing.funding.refund`). */
  canRefundFunding?: boolean;
  /** Media Buyers, including team supervisors, can send peer transfers. */
  canPeerTransfer?: boolean;
  canApprovePeerTransfers?: boolean;
  /** Can open other people's reconciliation. */
  canReconcileFunding?: boolean;
  canRequestFunding: boolean;
  /** HoM/Admin: primary tab "Funds I Distribute" + outgoing slices. False for MB. */
  canDistribute: boolean;

  /** URL state */
  activeSection: FundingSection;
  activeTab: FundingTab;
  filters: MarketingDateFilters;

  /** Section 1 — "Funds I've Received" (always shown) */
  receivedTransfers: FundingSliceData;
  myRequests: FundingRequestsSliceData;

  /** Section 2 — "Funds I Distribute" (HoM / Admin only) */
  outgoingTransfers?: FundingSliceData;
  mbRequests?: FundingRequestsSliceData;
  distributingEntries?: {
    records: DistributingFundingEntry[];
    total: number;
    page: number;
    limit?: number;
    totalPages: number;
    typeFilter: 'all' | DistributingFundingEntryType;
    statusFilter?: string;
    searchFilter?: string;
    typeCounts: {
      all: number;
      transfer: number;
      request: number;
    };
    statusCounts: {
      SENT: number;
      COMPLETED: number;
      DISPUTED: number;
      PENDING: number;
      APPROVED: number;
      REJECTED: number;
      ALL: number;
    };
  };

  /** Top strip + supporting data */
  directionSummary: FundingDirectionSummary;
  /** Media Buyer / HoM: running balance (received − distributed − APPROVED ad spend). */
  fundingBalance?: {
    totalReceived: string;
    totalDistributed: string;
    totalSpend: string;
    balance: string;
  };
  users: User[];
  balancesList?: FundingBalanceRow[];
  /**
   * Name of the caller's active branch (resolved from `currentBranchId`).
   * `null` when the caller is in global-view mode (admin viewing all branches) — the
   * Send Funding modal then omits the "Showing Media Buyers in <branch>" hint because
   * no branch scoping is being applied.
   */
  activeBranchName?: string | null;
  /**
   * Recipient candidates for the Request Funding modal. MBs on a supervised
   * marketing team see their supervisor first (preselected default); MBs
   * without a supervisor see HoMs in their branch (default) + Finance Officers
   * (org-wide). HoMs see Finance Officers.
   */
  fundingRequestRecipients?: Array<{
    id: string;
    name: string;
    role: string;
    isFinance: boolean;
    /** True when this recipient is the requester's marketing-team supervisor
     *  on the active branch — drives the "Team supervisor" picker label and
     *  takes preselection precedence over HoM. */
    isSupervisor: boolean;
    isPreferred: boolean;
    branchId: string | null;
  }>;

  /** Peer MB↔MB / MB→HoM transfers (Funding → Peer transfers tab). */
  peerTransfers?: PeerTransfersSliceData;
}

export type AdSpendStatusFilter = 'PENDING' | 'APPROVED' | 'REJECTED';
export type RolledStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'MIXED';

/** Single line within an ad-spend day group (Phase 17 accordion). */
export interface AdSpendGroupLine {
  id: string;
  mediaBuyerId: string;
  mediaBuyerName: string | null;
  productId: string;
  productName: string | null;
  campaignId: string;
  campaignName: string | null;
  spendAmount: string;
  screenshotUrl: string;
  adUrl: string | null;
  platform: AdPlatform;
  platformCustomLabel?: string | null;
  category?: ExpenseCategory;
  description?: string | null;
  spendDate: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  rejectionReason: string | null;
  approvedAt: string | null;
  rejectedAt: string | null;
  createdAt: string;
  /** Same interval window as detailed `listAdSpend` / Log Ad Spend preview. */
  orderCount?: number;
  indicativeCpa?: number | null;
}

/** One accordion row = one (date × MB) batch with its line items. */
export interface AdSpendGroup {
  spendDate: string;
  mediaBuyerId: string;
  mediaBuyerName: string | null;
  lineCount: number;
  totalAmount: string;
  rolledStatus: RolledStatus;
  /** All orders (any status) attributed to this media buyer on this UTC spend date. */
  overallOrderCount: number;
  /** `totalAmount / overallOrderCount` when orders exist; otherwise null. */
  overallCpa: number | null;
  lines: AdSpendGroupLine[];
}

/** `/admin/marketing/expenses` loader + component props */
export interface MarketingAdSpendLoaderData {
  adSpend: AdSpendRecord[];
  totalAdSpend: number;
  adSpendTotal: string;
  page: number;
  limit: number;
  totalPages: number;
  statusFilter?: AdSpendStatusFilter;
  categoryFilter?: string;
  searchFilter?: string;
  /** Currently selected product filter — narrows the list to one product so HoM can audit
   * spend product-by-product. `undefined` = all products. */
  productIdFilter?: string;
  /** Narrow to one campaign (HoM / admin). */
  campaignIdFilter?: string;
  /** Narrow to one media buyer (HoM / admin). */
  mediaBuyerIdFilter?: string;
  /** Active sort key for the flat list. */
  sortBy?: 'spendDate' | 'spendAmount' | 'status' | 'createdAt';
  /** Active sort direction for the flat list. */
  sortDir?: 'asc' | 'desc';
  /** Active MEDIA_BUYER users for the media-buyer filter dropdown (admin view only). */
  mediaBuyersForFilter?: Array<{ id: string; name: string }>;
  /** Marketing teams for the team filter (HoM / admin). */
  marketingTeams?: Array<{ id: string; name: string; memberIds: string[] }>;
  statusCounts?: AdSpendStatusCounts;
  campaigns?: Campaign[];
  /** Loaded post-mount from `/api/marketing-ad-spend-secondary`. */
  metrics: Metrics | null;
  /** Loaded post-mount from `/api/marketing-ad-spend-secondary`. */
  users: User[] | null;
  /** Loaded post-mount from `/api/marketing-ad-spend-secondary`. */
  products: Product[] | null;
  leaderboardPeriod: 'this_month' | 'all_time';
  filters: MarketingDateFilters;
  viewMode: 'admin' | 'media_buyer';
  /**
   * Phase 21: true when the actor can approve / reject ad-spend submissions
   * (legacy roles `SUPER_ADMIN` / `ADMIN` / `HEAD_OF_MARKETING`, OR a custom role
   * with `marketing.adSpend.approve`). Distinct from `viewMode` because admin
   * roles without moderation power (e.g. data-only Finance) shouldn't see the
   * Approve/Reject buttons even though they're not in media-buyer view.
   */
  canApproveAdSpend: boolean;
  /** Team supervisor: may approve/reject only their team's entries, never their own. */
  adSpendTeamOnlyModeration?: boolean;
  /** Grouped accordion view (Phase 17). Groups are page-sliced — pagination is on groups. */
  /** Loaded post-mount from `/api/marketing-ad-spend-secondary`. */
  groups: AdSpendGroup[] | null;
  groupsTotal: number;
  groupsPage: number;
  groupsTotalPages: number;
  /** URL-driven rows-per-page for the daily-grouped accordion (`?gPerPage=`). */
  groupsPerPage: number;
  /** Current user's id — used to gate per-line "Edit" actions on the accordion
   *  (MB can edit their own PENDING/REJECTED rows; moderators can edit any). */
  currentUserId: string;
  /** True while deferred picklists stream on first paint (route Suspense fallback). */
  picklistsLoading?: boolean;
}

// ── Funding Ledger ──────────────────────────────────────────

export interface FundingLedgerEntry {
  id: string;
  entryType:
    | 'transfer_in'
    | 'transfer_out'
    | 'expense'
    | 'request'
    | 'refund_in'
    | 'refund_out'
    | 'adjustment'
    | 'correction';
  /** TXN-…, EXP-…, RF-…, ADJ-…, REQ-… (from the API). */
  reference?: string;
  eventDate: string;
  amount: string;
  balanceEffect: number;
  runningBalance: number;
  status: string;
  description: string;
  counterpartyName: string | null;
}

/** Form Analytics (landings / dwell / funnel / conversion) — from marketing.formAnalyticsPageBundle. */
export interface FormAnalytics {
  statStrip: {
    rawLandings: number;
    uniqueLandings: number;
    /** Average time on form in milliseconds; null when no dwell data recorded yet. */
    avgDwellMs: number | null;
    /** Orders ÷ unique landings (0..1). */
    conversionRate: number;
    /** Orders matched to a form view ÷ total orders (0..1). */
    attributionCoverage: number;
    /** Orders in scope with no tracked form visit. */
    unlinkedOrders?: number;
  };
  funnel: {
    formViews: number;
    startedCart: number;
    ordered: number;
    confirmed: number;
    delivered: number;
  };
  /** Time-series bucket unit: 'hour' for a single-day range, else 'day'. Drives
   *  how the trend chart formats each point's label (hour vs date). */
  trendUnit: 'hour' | 'day';
  /** startedCart / ordered are set on the per-form detail page only. */
  timeSeries: Array<{ date: string; viewsRaw: number; viewsUnique: number; startedCart?: number; ordered?: number }>;
  /** Per-form detail page only: one page of the visitor list. */
  visitors?: FormVisitorsPage | null;
  topForms: Array<{ campaignId: string; label: string; mediaBuyerName: string | null; count: number }>;
  /** Per-form rows for the clickable forms table. */
  forms: Array<{
    campaignId: string;
    label: string;
    /** Owning media buyer's name — set for HoM/supervisor/admin views, null for an individual MB. */
    mediaBuyerName: string | null;
    /** Product the form advertises: the product name for single-product forms,
     *  "Mixed" for multi-product forms, null when the form has no product. */
    productName: string | null;
    views: number;
    rawViews: number;
    avgDwellMs: number | null;
    converted: number;
    conversionRate: number;
  }>;
  /** Cross-funnel attempt stats (same phone+product via different MBs). */
  crossFunnel: {
    totalAttempts: number;
    uniqueCustomers: number;
    resubmissions: number;
    sameMb: number;
    crossFunnel: number;
    perProduct: Array<{ productId: string | null; productName: string | null; attempts: number }>;
  };
}

export interface FundingLedgerLoaderData {
  entries: FundingLedgerEntry[];
  total: number;
  page: number;
  totalPages: number;
  limit: number;
  summary: {
    totalCredits: string;
    totalDebits: string;
    closingBalance: string;
    openingBalance?: string;
    /** Pending expenses + open refunds: out of the available balance, not yet final. */
    onHold?: string;
  };
  selectedUserId: string;
  selectedUserName: string;
  mediaBuyers: Array<{ id: string; name: string }>;
  filters: MarketingDateFilters;
  entryTypeFilter: string;
}

/** Funding dispute / reversal queue (mig 0348). */
export type FundingDisputeStatus = 'DISPUTED' | 'SENT' | 'COMPLETED' | 'REVERSED';

export interface FundingDisputeRecord {
  id: string;
  senderId: string;
  receiverId: string;
  amount: string;
  status: FundingDisputeStatus;
  notes: string | null;
  receiptUrl: string | null;
  sentAt: string;
  verifiedAt: string | null;
  disputeReason: string | null;
  sourceFundingRequestId: string | null;
  senderName: string | null;
  senderRole: string | null;
  receiverName: string | null;
  receiverRole: string | null;
  reversalId: string | null;
  reversalReason: string | null;
  reversalPreviousStatus: FundingDisputeStatus | null;
  reversedAt: string | null;
  reversedByName: string | null;
}

export interface FundingDisputesLoaderData {
  /** Admin: any funding incl. received. HoM: own sends that are not yet received. */
  canReverseAny: boolean;
  status: FundingDisputeStatus;
  search: string;
  records: FundingDisputeRecord[];
  page: number;
  limit: number;
  total: number;
  filteredTotalAmount: string;
  statusCounts: Record<FundingDisputeStatus, number>;
}

/** What a form visitor did next on that form (Form Analytics visitor list). */
export type FormVisitorOutcome = 'ORDERED' | 'FAILED' | 'STARTED' | 'LEFT';

export interface FormVisitorRow {
  /** Browser session id (same id on carts, orders and failed submits). */
  sessionId: string;
  firstAt: string;
  lastAt: string;
  views: number;
  dwellMs: number | null;
  country: string | null;
  /** Website the form was shown on; null for views before host tracking. */
  hostDomain?: string | null;
  outcome: FormVisitorOutcome;
  orderId: string | null;
  orderNumber: number | null;
  orderStatus: string | null;
  orderedAt: string | null;
  cartStatus: string | null;
  cartAt: string | null;
  failedSubmits: number;
  lastFailure: string | null;
}

export interface FormVisitorsPage {
  rows: FormVisitorRow[];
  byOutcome: Record<FormVisitorOutcome, number>;
  outcome: FormVisitorOutcome | null;
  page: number;
  pageSize: number;
  total: number;
}

// ── Funding refunds, adjustments, reconciliation (mig 0361) ─────────────────

export type FundingRefundStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'COMPLETED' | 'CANCELLED';
export type FundingRefundView = 'mine' | 'to_review' | 'all';

export interface FundingRefundRecord {
  id: string;
  reference: string;
  fundingId: string;
  fundingReference: string;
  fundingAmount: string;
  fundingSentAt: string;
  fundingReceivedAt: string | null;
  refunderId: string;
  refunderName: string | null;
  funderId: string;
  funderName: string | null;
  amount: string;
  currencyCode: string;
  reason: string;
  receiptUrl: string | null;
  status: FundingRefundStatus;
  requestedAt: string;
  reviewedAt: string | null;
  reviewedByName: string | null;
  reviewNote: string | null;
  completedAt: string | null;
  completedByName: string | null;
  cancelledAt: string | null;
  canReview: boolean;
}

export interface RefundableFunding {
  id: string;
  reference: string;
  amount: string;
  alreadyRefunded: string;
  refundable: string;
  receivedAt: string;
  funderId: string;
  funderName: string;
  notes: string | null;
}

export interface FundingRefundsLoaderData {
  view: FundingRefundView;
  views: FundingRefundView[];
  status: FundingRefundStatus | null;
  search: string;
  records: FundingRefundRecord[];
  page: number;
  limit: number;
  total: number;
  filteredTotalAmount: string;
  statusCounts: Record<FundingRefundStatus, number>;
  canRefund: boolean;
  refundable: { available: string; fundings: RefundableFunding[] } | null;
}

export type ReconciliationView = 'day' | 'week' | 'month' | 'custom' | 'all';
export type ReconciliationCompare = 'none' | 'previous' | 'year';

export interface ReconciliationFigures {
  opening: string;
  received: string;
  distributed: string;
  expenses: string;
  refundsOut: string;
  refundsIn: string;
  credits: string;
  debits: string;
  corrections: string;
  closing: string;
}

export interface ReconciliationChangedItem {
  id: string;
  kind: string;
  reference: string;
  date: string;
  amount: string;
  status: string;
  changedAt: string;
  description: string;
}

export interface ReconciliationMovement {
  id: string;
  kind: string;
  reference: string;
  date: string;
  amount: string;
  effect: string;
  runningBalance: string;
  status: string;
  counterpartyName: string | null;
  description: string;
  fundingReference: string | null;
}

export interface FundingReconciliation {
  user: { id: string; name: string; role: string };
  period: { view: ReconciliationView; startDate: string | null; endDate: string | null };
  summary: ReconciliationFigures;
  frozen: boolean;
  overlapsClosed: boolean;
  closedPeriod: null | {
    month: string;
    closedAt: string;
    closedByName: string | null;
    frozen: ReconciliationFigures;
    live: ReconciliationFigures;
    drift: string;
    changedItems: ReconciliationChangedItem[];
  };
  priorCorrection: null | { month: string; amount: string; changedItems: ReconciliationChangedItem[] };
  toDate: ReconciliationFigures & { pendingExpenses: string; pendingRefunds: string; available: string };
  check: {
    ok: boolean;
    systemAvailable: string;
    derivedAvailable: string;
    difference: string;
    components: Array<{ key: string; label: string; system: string; derived: string; difference: string }>;
    /** The transactions that make the two sides differ (first 100). */
    items: Array<{
      reference: string;
      kind: string;
      date: string;
      status: string;
      description: string;
      derived: string;
      system: string;
      difference: string;
      reason: string;
    }>;
    itemCount: number;
  };
  comparison: null | { startDate: string; endDate: string; summary: ReconciliationFigures };
  breakdown: Array<ReconciliationFigures & { label: string; startDate: string; endDate: string }>;
  movements: ReconciliationMovement[];
  holds: Array<{ id: string; kind: string; reference: string; date: string; amount: string; status: string; description: string; counterpartyName: string | null }>;
  funders: Array<{
    sourceId: string;
    kind: 'funding' | 'refund_in' | 'adjustment' | 'correction';
    reference: string;
    funderName: string | null;
    at: string;
    amount: string;
    refunded: string;
    used: string;
    remaining: string;
  }>;
  overdraft: string;
  closedMonths: Array<{ month: string; closing: string; closedAt: string }>;
}

export interface FundingPeriodClose {
  id: string;
  periodMonth: string;
  closedAt: string;
  closedByName: string | null;
  userCount: number;
  totalClosing: string;
  note: string | null;
}

export interface FundingAdjustmentRecord {
  id: string;
  reference: string;
  userId: string;
  userName: string | null;
  direction: 'CREDIT' | 'DEBIT';
  amount: string;
  reason: string;
  relatedFundingReference: string | null;
  relatedPeriodMonth: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  requestedByName: string | null;
  requestedAt: string;
  reviewedByName: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  canReview: boolean;
}

export interface FundingReconciliationLoaderData {
  users: Array<{ id: string; name: string; role: string }>;
  selectedUserId: string;
  view: ReconciliationView;
  startDate: string;
  endDate: string;
  compare: ReconciliationCompare;
  data: FundingReconciliation | null;
  error: string | null;
  canAdjust: boolean;
  canClosePeriod: boolean;
  closes: {
    closes: FundingPeriodClose[];
    nextMonth: string | null;
    /** Months that can be closed now: just the next one, or a choice before the first close. */
    closableMonths: string[];
    groupId: string | null;
  } | null;
  adjustments: FundingAdjustmentRecord[];
}
