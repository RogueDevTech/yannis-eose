import { formViewBeaconSchema, recordFormViewBeacon } from '../../marketing/form-view-beacon';
import { addDays, buildFormViewWeek, weekMonday } from '../../marketing/form-view-week';
import { CacheService } from '../../common/cache/cache.service';
import { nigeriaToday } from '../../common/utils/date-range';
import {
  createFundingSchema,
  verifyFundingSchema,
  reverseFundingSchema,
  listFundingDisputesSchema,
  listFundingSchema,
  fundingStatusCountsSchema,
  fundingRequestStatusCountsSchema,
  fundingDirectionSummarySchema,
  listFundingRequestsSchema,
  getFundingBalanceSchema,
  approveFundingRequestSchema,
  rejectFundingRequestSchema,
  createAdSpendWithBranchSchema,
  createAdSpendBatchWithBranchSchema,
  listAdSpendSchema,
  adSpendStatusCountsSchema,
  approveAdSpendSchema,
  rejectAdSpendSchema,
  updateAdSpendSchema,
  previewAdSpendIntervalSchema,
  campaignOrderTotalForBatchSchema,
  createOfferTemplateSchema,
  updateOfferTemplateSchema,
  listOfferTemplatesSchema,
  archiveAllOfferTemplatesForProductSchema,
  createOfferGroupSchema,
  updateOfferGroupSchema,
  listOfferGroupsSchema,
  getOfferGroupSchema,
  clearLegacyOfferTemplatesSchema,
  createCampaignProcedureSchema,
  updateCampaignSchema,
  listCampaignsSchema,
  logDailyAdSpendWithBranchSchema,
  updateDailyAdSpendSchema,
  fundingLedgerSchema,
  createMbFundTransferSchema,
  approveMbFundTransferSchema,
  rejectMbFundTransferSchema,
  acceptMbFundTransferSchema,
  listMbFundTransfersSchema,
  type ListFundingInput,
  type ListFundingRequestsInput,
  dateOrDateTimeOptional,
  canonicalPermissionCode,
  formCountryCurrencyCodes,
  LIST_PAGE_LIMIT_MAX,
} from '@yannis/shared';
import {
  requestFundingRefundSchema,
  FUNDING_AMOUNT_MAX,
  FUNDING_AMOUNT_MAX_MESSAGE,
  reviewFundingRefundSchema,
  fundingRefundIdSchema,
  listFundingRefundsSchema,
  createFundingAdjustmentSchema,
  reviewFundingAdjustmentSchema,
  listFundingAdjustmentsSchema,
  fundingReconciliationSchema,
  closeFundingPeriodSchema,
  expenseCategorySchema,
} from '@yannis/shared';
import { selectedCountryCode } from '../context';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { router, publicProcedure, authedProcedure, permissionProcedure } from '../trpc';
import { FORM_VISITOR_OUTCOMES, MarketingService } from '../../marketing/marketing.service';
import { getBranchTeamsService, listBranchesForUser } from './branches.router';
import {
  applySupervisorScope,
  buildOrdersListOpts,
  getOrdersService,
  narrowOrdersAggregateFiltersForViewer,
} from './orders.router';
import { getProductsService } from './products.router';
import { getUsersService } from './users.router';
import { getCartService } from './cart.router';
import { getCartOrdersService } from './cart-orders.router';
import { getSettingsService } from './settings.router';

import { isAdminLevel } from '../../common/authz';
import { editableCurrencyCodesForActor } from '../../common/authz/offer-currency-scope';
import { hasFinanceAccess } from '../../common/utils/strip-finance-fields';
import type { SessionUser } from '../../common/decorators/current-user.decorator';
import type { OrdersAggregateSupervisorScope } from '../../orders/orders.service';

let marketingServiceInstance: MarketingService | null = null;

export function setMarketingService(service: MarketingService) {
  marketingServiceInstance = service;
}

let marketingCacheService: CacheService | null = null;
export function setMarketingCacheService(service: CacheService) {
  marketingCacheService = service;
}

const WEEK_PAST_DAYS_TTL_SECONDS = 600;

/**
 * Form views this week vs last week. The Analytics page refreshes every 15 s, so
 * only today is counted live. Finished days no longer change (views are only
 * added, stamped with the current time), so they are cached; the key holds
 * today's date and the full scope, so there is nothing to invalidate.
 */
async function formViewWeekCompare(scope: Parameters<MarketingService['getFormViewsByDay']>[0]) {
  const today = nigeriaToday();
  const from = addDays(weekMonday(today), -7);
  const fetchPast = () => getMarketingService().getFormViewsByDay(scope, from, addDays(today, -1));
  const key = `cache:marketing:form-view-week:${today}:${CacheService.hashInput(scope)}`;
  const [past, current] = await Promise.all([
    marketingCacheService
      ? marketingCacheService.getOrSet(key, WEEK_PAST_DAYS_TTL_SECONDS, fetchPast)
      : fetchPast(),
    getMarketingService().getFormViewsByDay(scope, today, today),
  ]);
  return buildFormViewWeek(today, [...past, ...current]);
}

/** Exported for cross-router lookups (e.g. finance `overviewPageBundle`). */
export function getMarketingService(): MarketingService {
  if (!marketingServiceInstance) {
    throw new Error('MarketingService not initialized. Call setMarketingService() first.');
  }
  return marketingServiceInstance;
}

/**
 * Phase B: when a non-admin / non-org-wide caller is a Marketing supervisor on
 * the active branch, scope marketing list/count queries (ad spend, campaigns,
 * etc.) to their team — supervisor + supervised MBs.
 *
 * Skips when the caller already pins a specific `mediaBuyerId` (e.g. an MB
 * seeing their own, or HoM filtering by buyer in the dropdown).
 *
 * Important: gated on supervisor STATUS, not supervisee count. A supervisor
 * of a freshly-created empty team gets scoped to `[self]` — they see only
 * their own forms / spend until they assign MBs to the team. The previous
 * behaviour returned `input` unchanged in that case, which let an empty-team
 * supervisor see ALL campaigns in the branch (because the query then ran
 * with no buyer filter at all).
 */
async function applyMarketingSupervisorScope<
  T extends { mediaBuyerId?: string; mediaBuyerIds?: string[] },
>(
  ctx: { user: SessionUser; currentBranchId: string | null },
  input: T,
): Promise<T> {
  // Fall back to the user's first branch when on "All Branches" so supervisors
  // still get team-scoped data instead of seeing nothing or everything.
  const branchId = ctx.currentBranchId ?? (ctx.user.branchIds?.[0] ?? null);
  if (!branchId) return input;
  if (input.mediaBuyerId) return input;
  if (input.mediaBuyerIds) return input;
  const perms = ctx.user.permissions ?? [];
  if (perms.includes('marketing.scope.global')) return input;
  if (isAdminLevel(ctx.user)) return input;
  if (ctx.user.role === 'HEAD_OF_MARKETING') return input;
  const teams = getBranchTeamsService();
  const isSupervisor = await teams.isMarketingSupervisorOnBranch(ctx.user.id, branchId);
  if (!isSupervisor) return input;
  const scope = await teams.listSupervisorScopeIds(ctx.user.id, branchId);
  // `marketingUserIds` already includes the actor.
  return {
    ...input,
    mediaBuyerIds: scope.marketingUserIds,
  };
}

/**
 * Ad spend rows a viewer may see. A rank-and-file Media Buyer sees only their
 * own. A Media Buyer who supervises a marketing team sees their own plus their
 * team's, whatever branch is picked in the top bar (they approve the team's
 * entries). Everyone else keeps the existing supervisor / branch scoping.
 */
async function scopeAdSpendForViewer<T extends { mediaBuyerId?: string; mediaBuyerIds?: string[] }>(
  ctx: { user: SessionUser; currentBranchId: string | null },
  input: T,
): Promise<T> {
  if (ctx.user.role !== 'MEDIA_BUYER') return applyMarketingSupervisorScope(ctx, input);
  const team =
    ctx.user.isMarketingTeamSupervisorOnActiveBranch === true
      ? await getBranchTeamsService().listMarketingSuperviseeIdsAnywhere(ctx.user.id)
      : [];
  if (team.length === 0) return { ...input, mediaBuyerId: ctx.user.id, mediaBuyerIds: undefined };
  const allowed = [ctx.user.id, ...team];
  if (input.mediaBuyerId) {
    return allowed.includes(input.mediaBuyerId)
      ? { ...input, mediaBuyerIds: undefined }
      : { ...input, mediaBuyerId: ctx.user.id, mediaBuyerIds: undefined };
  }
  return { ...input, mediaBuyerId: undefined, mediaBuyerIds: allowed };
}

function seesFullMarketingTeamSurfaces(user: SessionUser): boolean {
  if (isAdminLevel(user)) return true;
  if (user.role === 'HEAD_OF_MARKETING') return true;
  return (user.permissions ?? []).includes('marketing.teamOverview');
}

/** HoM-class / perm holders, or branch marketing supervisor with an active branch session. */
function assertMarketingTeamSurfacesAccess(ctx: { user: SessionUser; currentBranchId: string | null }) {
  if (seesFullMarketingTeamSurfaces(ctx.user)) return;
  if (ctx.user.isMarketingTeamSupervisorOnActiveBranch === true) return;
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'Missing marketing.teamOverview access',
  });
}

async function resolveMarketingTeamViewerScope(ctx: {
  user: SessionUser;
  currentBranchId: string | null;
}): Promise<{
  supervisorScope?: OrdersAggregateSupervisorScope;
  restrictMediaBuyerIds?: string[];
}> {
  if (seesFullMarketingTeamSurfaces(ctx.user)) return {};
  const branchId = ctx.currentBranchId ?? (ctx.user.branchIds?.[0] ?? null);
  if (!branchId || ctx.user.isMarketingTeamSupervisorOnActiveBranch !== true) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Marketing team overview access denied.' });
  }
  const scope = await getBranchTeamsService().listSupervisorScopeIds(ctx.user.id, branchId);
  // Always include the supervisor themselves — they are also a Media Buyer with their own orders.
  // Even if the team is empty, the supervisor should see their own data.
  const mbIds = scope.marketingUserIds.length > 0
    ? scope.marketingUserIds
    : [ctx.user.id];
  // Ensure supervisor is always in the list
  if (!mbIds.includes(ctx.user.id)) mbIds.push(ctx.user.id);
  return {
    supervisorScope: { csUserIds: scope.csUserIds, mediaBuyerIds: mbIds },
    restrictMediaBuyerIds: mbIds,
  };
}

export const marketingRouter = router({
  // ── Funding ──────────────────────────────────────
  createFunding: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(createFundingSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId, ...fundingInput } = input;
      const bId = branchId ?? ctx.currentBranchId ?? null;
      const perms = ctx.user.permissions ?? [];
      const hasFundingPerm =
        ctx.user.role === 'SUPER_ADMIN' ||
        perms.includes('marketing.funding') ||
        perms.includes('finance.disburse');
      if (!hasFundingPerm) {
        if (!bId) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Switch to a branch to send funding',
          });
        }
        const supervisorOk = await getBranchTeamsService().isMarketingSupervisorOf(
          ctx.user.id,
          fundingInput.receiverId,
          bId,
        );
        if (!supervisorOk) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'You do not have permission to send funding to this user',
          });
        }
      }
      return getMarketingService().createFunding(fundingInput, ctx.user, bId, ctx.effectiveBranchIds);
    }),

  verifyFunding: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(verifyFundingSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      return getMarketingService().verifyFunding(input, ctx.user.id);
    }),

  /** Admin: reverse an erroneous funding back to the sender (mig 0348). */
  reverseFunding: permissionProcedure('marketing.funding.reverse')
    .input(reverseFundingSchema)
    .mutation(async ({ input, ctx }) => {
      return getMarketingService().reverseFunding(input, ctx.user, ctx.effectiveBranchIds);
    }),

  /** Admin dispute / reversal queue across the caller's company. */
  listFundingDisputes: permissionProcedure('marketing.funding.reverse')
    .input(listFundingDisputesSchema)
    .query(async ({ input, ctx }) => {
      return getMarketingService().listFundingDisputes(input, ctx.user, ctx.currentBranchId, ctx.effectiveBranchIds);
    }),

  // ── Refunds (mig 0361) ──────────────────────────
  /** Fundings the caller can still return money on, and their available balance. */
  listRefundableFundings: permissionProcedure('marketing.funding.refund')
    .query(async ({ ctx }) => getMarketingService().refunds.listRefundableFundings(ctx.user)),

  requestFundingRefund: permissionProcedure('marketing.funding.refund')
    .input(requestFundingRefundSchema)
    .mutation(async ({ input, ctx }) => getMarketingService().refunds.requestRefund(input, ctx.user)),

  /** Original funder (or Admin; Finance for company money) approves or rejects. */
  reviewFundingRefund: authedProcedure
    .input(reviewFundingRefundSchema)
    .mutation(async ({ input, ctx }) => getMarketingService().refunds.reviewRefund(input, ctx.user, ctx.effectiveBranchIds)),

  /** Funder confirms the money arrived: debits the refunder, credits the funder. */
  completeFundingRefund: authedProcedure
    .input(fundingRefundIdSchema)
    .mutation(async ({ input, ctx }) => getMarketingService().refunds.completeRefund(input.refundId, ctx.user, ctx.effectiveBranchIds)),

  cancelFundingRefund: authedProcedure
    .input(fundingRefundIdSchema)
    .mutation(async ({ input, ctx }) => getMarketingService().refunds.cancelRefund(input.refundId, ctx.user)),

  listFundingRefunds: authedProcedure
    .input(listFundingRefundsSchema)
    .query(async ({ input, ctx }) => getMarketingService().refunds.listRefunds(input, ctx.user, ctx.effectiveBranchIds)),

  // ── Adjustments (mig 0361) ──────────────────────
  createFundingAdjustment: permissionProcedure('marketing.funding.adjust')
    .input(createFundingAdjustmentSchema)
    .mutation(async ({ input, ctx }) => getMarketingService().refunds.createAdjustment(input, ctx.user, ctx.effectiveBranchIds)),

  reviewFundingAdjustment: permissionProcedure('marketing.funding.adjust')
    .input(reviewFundingAdjustmentSchema)
    .mutation(async ({ input, ctx }) => getMarketingService().refunds.reviewAdjustment(input, ctx.user, ctx.effectiveBranchIds)),

  listFundingAdjustments: permissionProcedure('marketing.funding.adjust', 'marketing.funding.reconcile')
    .input(listFundingAdjustmentsSchema)
    .query(async ({ input, ctx }) => getMarketingService().refunds.listAdjustments(input, ctx.user, ctx.effectiveBranchIds)),

  // ── Reconciliation + month close (mig 0361) ─────
  fundingReconciliation: authedProcedure
    .input(fundingReconciliationSchema)
    .query(async ({ input, ctx }) =>
      getMarketingService().reconciliation.getReconciliation(input, ctx.user, {
        currentBranchId: ctx.currentBranchId,
        effectiveBranchIds: ctx.effectiveBranchIds,
      }),
    ),

  fundingReconcilableUsers: authedProcedure.query(async ({ ctx }) =>
    getMarketingService().reconciliation.listReconcilableUsers(ctx.user, {
      currentBranchId: ctx.currentBranchId,
      effectiveBranchIds: ctx.effectiveBranchIds,
    }),
  ),

  listFundingPeriodCloses: permissionProcedure('marketing.funding.closePeriod', 'marketing.funding.reconcile')
    .query(async ({ ctx }) => getMarketingService().reconciliation.listCloses(ctx.user)),

  closeFundingPeriod: permissionProcedure('marketing.funding.closePeriod')
    .input(closeFundingPeriodSchema)
    .mutation(async ({ input, ctx }) => getMarketingService().reconciliation.closePeriod(input, ctx.user)),

  listFunding: authedProcedure
    .input(listFundingSchema)
    .query(async ({ input, ctx }) => {
      return getMarketingService().listFunding(input, ctx.currentBranchId, ctx.effectiveBranchIds);
    }),

  fundingStatusCounts: authedProcedure
    .input(fundingStatusCountsSchema)
    .query(async ({ input, ctx }) => {
      return getMarketingService().fundingStatusCounts(input, ctx.currentBranchId, ctx.effectiveBranchIds);
    }),

  fundingRequestStatusCounts: authedProcedure
    .input(fundingRequestStatusCountsSchema)
    .query(async ({ input, ctx }) => {
      // Migration 0106 — same scoping rule as listFundingRequests. Non-admin
      // viewers without an explicit `requesterId` see counts for their own
      // inbox (target = caller) plus legacy NULL-target rows.
      const isAdminClass = ctx.user.role === 'SUPER_ADMIN' || ctx.user.role === 'ADMIN';
      const askingForOwnOutbound = input.requesterId === ctx.user.id;
      const scopedTargetUserId =
        !isAdminClass && !askingForOwnOutbound
          ? (input.targetUserId ?? ctx.user.id)
          : input.targetUserId;
      return getMarketingService().fundingRequestStatusCounts(
        { ...input, targetUserId: scopedTargetUserId },
        ctx.user,
        ctx.currentBranchId,
        ctx.effectiveBranchIds,
      );
    }),

  fundingSummary: permissionProcedure('marketing.fundingSummary')
    .query(async ({ ctx }) => {
      return getMarketingService().getFundingSummary(ctx.currentBranchId, undefined, ctx.effectiveBranchIds);
    }),

  /** Per-actor directional summary used by the Funding page top strip — totals received,
   * totals distributed, plus pending mark-received and disputed counts (action signals). */
  fundingByDirectionSummary: authedProcedure
    .input(fundingDirectionSummarySchema)
    .query(async ({ input, ctx }) => {
      return getMarketingService().fundingByDirectionSummary(ctx.user.id, input);
    }),

  /** Funding balance for one user. Allowed: own; HoM viewing MB; SA/FO; users.read viewing HoM/MB. */
  getFundingBalance: permissionProcedure('marketing.fundingSummary', 'marketing.read', 'users.read')
    .input(getFundingBalanceSchema)
    .query(async ({ input, ctx }) => {
      return getMarketingService().getFundingBalanceWithAuth(input.userId, ctx.user, ctx.currentBranchId, ctx.effectiveBranchIds);
    }),

  /** Chronological ledger of all funding events for a user — transfers, expenses, requests. */
  /**
   * Funding Ledger: one person's movements with the running balance. Same
   * movement list as the reconciliation. Access: self, Admin, Finance, HoM /
   * reconcile holders, or their marketing supervisor; always within the
   * caller's company.
   */
  fundingLedger: permissionProcedure('marketing.fundingSummary', 'marketing.read', 'users.read', 'marketing.funding.reconcile')
    .input(fundingLedgerSchema)
    .query(async ({ input, ctx }) => {
      return getMarketingService().reconciliation.getLedger(input, ctx.user, {
        currentBranchId: ctx.currentBranchId,
        effectiveBranchIds: ctx.effectiveBranchIds,
      });
    }),

  /** List funding balances for recipients. HoM sees self + Media Buyers; SA/FO see all HoM + MB.
   * Super Admin and Head of Marketing allowed by role (no permission required); others need permission. */
  listFundingBalances: authedProcedure
    .use(async ({ ctx, next }) => {
      if ((ctx.user.role === 'SUPER_ADMIN' || ctx.user.role === 'ADMIN') || ctx.user.role === 'HEAD_OF_MARKETING') {
        return next({ ctx });
      }
      const perms = ctx.user.permissions ?? [];
      const hasAny = ['marketing.fundingSummary', 'marketing.read', 'marketing.teamOverview', 'finance.disburse'].some((p) => perms.includes(p));
      if (!hasAny) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Not allowed to list funding balances' });
      }
      return next({ ctx });
    })
    .query(async ({ ctx }) => {
      // Supervisors only see their team members, not all branch MBs.
      let restrictToUserIds: string[] | undefined;
      if (
        ctx.user.role === 'MEDIA_BUYER' &&
        ctx.user.isMarketingTeamSupervisorOnActiveBranch === true &&
        ctx.currentBranchId
      ) {
        const scope = await getBranchTeamsService().listSupervisorScopeIds(ctx.user.id, ctx.currentBranchId);
        if (scope.marketingUserIds.length > 0) {
          restrictToUserIds = scope.marketingUserIds;
          if (!restrictToUserIds.includes(ctx.user.id)) restrictToUserIds.push(ctx.user.id);
        }
      }
      return getMarketingService().listFundingBalances(ctx.user, ctx.currentBranchId, { restrictToUserIds }, ctx.effectiveBranchIds);
    }),

  /** Recipient candidates for the Request Funding modal (migration 0106).
   *  MBs get their marketing-team supervisor (preselected when present) +
   *  HoMs in their branch + Finance Officers (org-wide); HoMs get Finance Officers. */
  listFundingRequestRecipients: permissionProcedure('marketing.funding.request')
    .query(async ({ ctx }) => {
      const requesterRole: 'MEDIA_BUYER' | 'HEAD_OF_MARKETING' =
        ctx.user.role === 'HEAD_OF_MARKETING' ? 'HEAD_OF_MARKETING' : 'MEDIA_BUYER';
      return getMarketingService().listFundingRequestRecipients(
        requesterRole,
        ctx.currentBranchId,
        ctx.user.id,
        ctx.user.branchIds ?? [],
      );
    }),

  /** Media Buyer or Head of Marketing: submit a funding request to a specific recipient.
   *  MB picks HoM (default, branch-scoped) or Finance Officer; HoM picks Finance.
   *  Pre-migration-0106 broadcast flow remains as the fallback when no target is given. */
  requestFunding: permissionProcedure('marketing.funding.request')
    .meta({ branchScopedMutation: true })
    .input(
      z.object({
        amount: z.coerce
          .number()
          .positive('Funding amount must be greater than zero')
          .max(FUNDING_AMOUNT_MAX, FUNDING_AMOUNT_MAX_MESSAGE),
        reason: z.string().max(500).optional().default(''),
        branchId: z.string().uuid().optional(),
        /**
         * Recipient user (CEO directive 2026-05-03). When set, only that user
         * (plus admin-class) sees the request and can approve/reject.
         * The service validates the target's role + branch scope. When omitted
         * (legacy clients), the service falls back to broadcast-by-role.
         */
        targetUserId: z.string().uuid().optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      const requesterRole: 'MEDIA_BUYER' | 'HEAD_OF_MARKETING' =
        ctx.user.role === 'HEAD_OF_MARKETING' ? 'HEAD_OF_MARKETING' : 'MEDIA_BUYER';
      return getMarketingService().requestFunding(
        input.amount,
        input.reason ?? '',
        ctx.user.id,
        requesterRole,
        input.branchId ?? ctx.currentBranchId,
        input.targetUserId,
      );
    }),

  listFundingRequests: authedProcedure
    .input(listFundingRequestsSchema)
    .query(async ({ input, ctx }) => {
      // A marketing-team supervisor (still role=MEDIA_BUYER) needs to act as
      // an inbox holder for their team's requests — same shape as HoM. So we
      // skip the MB-only "self as requester" pin and let the inbox-scope rule
      // below do its job (`targetUserId = ctx.user.id`). Without this, a
      // supervisor's `/admin/marketing/funding` page would only show their
      // own outbound requests and never the ones their teammates sent them.
      const isMarketingSupervisorViewer =
        ctx.user.role === 'MEDIA_BUYER' &&
        ctx.user.isMarketingTeamSupervisorOnActiveBranch === true;

      // MB visibility is always self-only (defense-in-depth) — except for
      // supervisors (above). For other roles, honour the explicit
      // `requesterId` or `excludeSelfAsRequester` filters from the caller.
      const requesterId =
        ctx.user.role === 'MEDIA_BUYER' && !isMarketingSupervisorViewer
          ? ctx.user.id
          : input.requesterId;
      const excludeSelfAsRequester =
        (ctx.user.role !== 'MEDIA_BUYER' || isMarketingSupervisorViewer) &&
        !requesterId &&
        input.excludeSelfAsRequester;

      // Migration 0106 — auto-scope inbox views to requests targeted at the
      // caller. Admin-class (SuperAdmin / Admin) bypass scoping and see every
      // request. Plain MBs are already self-scoped via `requesterId` above.
      // For everyone else (HoM, Finance, branch heads, AND marketing-team
      // supervisors), we apply `targetUserId = ctx.user.id` when the caller
      // isn't asking for their own outbound — turning the "all pending
      // requests" view into "my inbox". Legacy NULL-target rows (pre-migration
      // broadcasts) are still included so historical audiences keep
      // visibility until those rows close out.
      const isAdminClass = ctx.user.role === 'SUPER_ADMIN' || ctx.user.role === 'ADMIN';
      const askingForOwnOutbound = requesterId === ctx.user.id;
      const targetUserId =
        !isAdminClass && !askingForOwnOutbound
          ? (input.targetUserId ?? ctx.user.id)
          : input.targetUserId;
      // Legacy NULL-target rows: include for HoM/Finance/branch heads (their
      // historical broadcast audience) but NOT for marketing-team supervisors
      // — they were never the target of pre-migration broadcasts and showing
      // those rows would leak branch-wide history they shouldn't see.
      const includeLegacyNullTarget =
        !isAdminClass && !askingForOwnOutbound && !isMarketingSupervisorViewer;

      return getMarketingService().listFundingRequests(
        {
          requesterId,
          excludeSelfAsRequester,
          targetUserId,
          includeLegacyNullTarget,
          requesterRole: input.requesterRole,
          callerId: ctx.user.id,
          startDate: input.startDate,
          endDate: input.endDate,
          status: input.status,
          search: input.search,
          page: input.page,
          limit: input.limit,
        },
        ctx.currentBranchId,
        ctx.effectiveBranchIds,
      );
    }),

  /**
   * Approve a funding request. Allowed for:
   *   - SUPER_ADMIN / SUPPORT (permissionProcedure bypass)
   *   - Users with `marketing.funding.approve` or `finance.disburse` permission
   *   - The targeted recipient of the request (HoM, supervisor, or anyone the
   *     requester picked in the "Request from" modal — the service layer validates
   *     `existing.targetUserId === actor.id`)
   *
   * Uses `authedProcedure` instead of `permissionProcedure` so the targeted-
   * recipient path isn't blocked before the service can check it.
   */
  approveFundingRequest: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(approveFundingRequestSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      return getMarketingService().approveFundingRequest(
        input.requestId,
        input.amount,
        input.receiptUrl,
        ctx.user,
        input.branchId ?? ctx.currentBranchId,
        ctx.effectiveBranchIds,
      );
    }),

  /** Reject parity — same gate as approve (targeted recipient OR perm holder). */
  rejectFundingRequest: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(rejectFundingRequestSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      return getMarketingService().rejectFundingRequest(input.requestId, input.reason, ctx.user);
    }),

  /**
   * "Back-and-forth" timeline for one funding flow — pass a transferId or requestId and
   * the service stitches together the request + transfer rows + their event sequence.
   * Permission gate lives in the service (party / admin / Finance) so we use `authedProcedure`.
   */
  getFundingFlow: authedProcedure
    .input(
      z
        .object({
          transferId: z.string().uuid().optional(),
          requestId: z.string().uuid().optional(),
        })
        .refine((v) => v.transferId || v.requestId, {
          message: 'Provide transferId or requestId',
        }),
    )
    .query(async ({ input, ctx }) => {
      return getMarketingService().getFundingFlow(
        input,
        {
          id: ctx.user.id,
          role: ctx.user.role,
          permissions: ctx.user.permissions ?? [],
        },
        ctx.effectiveBranchIds,
      );
    }),

  // ── Ad Spend ─────────────────────────────────────
  createAdSpend: permissionProcedure('marketing.adSpend')
    .meta({ branchScopedMutation: true })
    .input(createAdSpendWithBranchSchema)
    .mutation(async ({ input, ctx }) => {
      const { branchId, ...adSpendInput } = input;
      return getMarketingService().createAdSpend(adSpendInput, ctx.user.id, branchId ?? ctx.currentBranchId, ctx.effectiveBranchIds);
    }),

  /**
   * Multi-line "Add Expense" submission. One day, N lines, single transaction.
   * HoM gets ONE notification for the whole batch — see MarketingService.createAdSpendBatch.
   */
  createAdSpendBatch: permissionProcedure('marketing.adSpend')
    .meta({ branchScopedMutation: true })
    .input(createAdSpendBatchWithBranchSchema)
    .mutation(async ({ input, ctx }) => {
      const { branchId, ...batchInput } = input;
      return getMarketingService().createAdSpendBatch(
        batchInput,
        ctx.user.id,
        branchId ?? ctx.currentBranchId,
        ctx.effectiveBranchIds,
      );
    }),

  listAdSpend: authedProcedure
    .input(listAdSpendSchema)
    .query(async ({ input, ctx }) => {
      // Media Buyers see their own ad spend; team supervisors also their team's.
      const effectiveInput = await scopeAdSpendForViewer(ctx, input);
      return getMarketingService().listAdSpend(effectiveInput, ctx.currentBranchId, ctx.effectiveBranchIds);
    }),

  adSpendStatusCounts: authedProcedure
    .input(adSpendStatusCountsSchema)
    .query(async ({ input, ctx }) => {
      const effectiveInput = await scopeAdSpendForViewer(ctx, input);
      return getMarketingService().adSpendStatusCounts(effectiveInput, ctx.currentBranchId, ctx.effectiveBranchIds);
    }),

  /** Orders since last APPROVED spend (same funnel) + indicative CPA — Log Ad Spend form preview. */
  previewAdSpendInterval: permissionProcedure('marketing.adSpend')
    .input(previewAdSpendIntervalSchema)
    .query(async ({ input, ctx }) => {
      return getMarketingService().previewAdSpendInterval(input, ctx.user.id, ctx.currentBranchId, ctx.effectiveBranchIds);
    }),

  /**
   * Campaign-level order total for the Add Expense modal split UX
   * (CEO directive 2026-05-08). Returns the form's order count the MB
   * must split across their batch lines.
   */
  campaignOrderTotalForBatch: permissionProcedure('marketing.adSpend')
    .input(campaignOrderTotalForBatchSchema)
    .query(async ({ input, ctx }) => {
      return getMarketingService().getCampaignOrderTotalForBatch(
        input,
        ctx.user.id,
        ctx.currentBranchId,
        ctx.effectiveBranchIds,
      );
    }),

  /**
   * Phase 20: `marketing.adSpend.approve` — plus branch marketing supervisors for supervisee rows only
   * (enforced in MarketingService).
   */
  approveAdSpend: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(approveAdSpendSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      return getMarketingService().approveAdSpend(input.adSpendId, ctx.user);
    }),

  rejectAdSpend: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(rejectAdSpendSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      return getMarketingService().rejectAdSpend(input.adSpendId, input.reason, ctx.user);
    }),

  updateAdSpend: authedProcedure
    .meta({ branchScopedMutation: true })
    .input(updateAdSpendSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId, ...adSpendInput } = input;
      return getMarketingService().updateAdSpend(
        adSpendInput,
        {
          id: ctx.user.id,
          role: ctx.user.role,
          permissions: ctx.user.permissions ?? [],
        },
        branchId ?? ctx.currentBranchId,
        ctx.effectiveBranchIds,
      );
    }),

  // ── Daily Ad Spend (Simplified Flow — 2026-05) ──────────────────────
  logDailySpend: permissionProcedure('marketing.adSpend')
    .meta({ branchScopedMutation: true })
    .input(logDailyAdSpendWithBranchSchema)
    .mutation(async ({ input, ctx }) => {
      const { branchId, ...spendInput } = input;
      return getMarketingService().logDailyAdSpend(
        spendInput,
        ctx.user,
        branchId ?? ctx.currentBranchId,
        ctx.effectiveBranchIds,
      );
    }),

  orderCountForDate: permissionProcedure('marketing.adSpend')
    .input(z.object({ spendDate: z.string().date() }))
    .query(async ({ input, ctx }) => {
      return getMarketingService().getOrderCountForAdSpendDate(
        input.spendDate,
        ctx.user.id,
        ctx.currentBranchId,
        ctx.effectiveBranchIds,
      );
    }),

  updateDailySpend: permissionProcedure('marketing.adSpend')
    .meta({ branchScopedMutation: true })
    .input(updateDailyAdSpendSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId, ...spendInput } = input;
      // Reuse updateAdSpend — it handles PENDING/REJECTED/APPROVED status transitions.
      return getMarketingService().updateAdSpend(
        { adSpendId: spendInput.adSpendId, spendAmount: spendInput.spendAmount },
        {
          id: ctx.user.id,
          role: ctx.user.role,
          permissions: ctx.user.permissions ?? [],
        },
        branchId ?? ctx.currentBranchId,
        ctx.effectiveBranchIds,
      );
    }),

  // ── Performance Metrics ──────────────────────────
  metrics: authedProcedure
    .input(
      z.object({
        mediaBuyerId: z.string().uuid().optional(),
        assignedCsId: z.string().uuid().optional(),
        startDate: dateOrDateTimeOptional,
        endDate: dateOrDateTimeOptional,
        /** When true, skip supervisor scope expansion — return only the caller's own metrics. */
        personalOnly: z.boolean().optional(),
        /**
         * Team supervisor only: aggregate across self + team. Without it the
         * aggregate helper treats the supervisor's own id as "My performance".
         * The Ad Spend page sends it so the ₦ strip matches its team table.
         */
        teamScope: z.boolean().optional(),
        /**
         * Follow the top-bar country pick: only that country's orders, carts
         * and form spend, money in its currency. Opt-in, because some callers
         * (Ad Spend page, HR profile) pair these numbers with ₦ lists that
         * are not country-filtered and must keep matching them.
         */
        countryView: z.boolean().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const country = { currencyCode: input.countryView ? selectedCountryCode(ctx) : null };
      let mediaBuyerId = input.mediaBuyerId;
      let assignedCsId = input.assignedCsId;

      if (ctx.user.role === 'MEDIA_BUYER') {
        if (input.mediaBuyerId && input.mediaBuyerId !== ctx.user.id) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Cannot query another media buyer funnel.',
          });
        }
        // A Media Buyer who's been promoted to supervise their branch's
        // marketing team gets the team-aggregated view (their own funnel +
        // every supervised peer) — same plumbing the orders aggregates use.
        // The narrow helper auto-derives `supervisorScope.mediaBuyerIds[]`
        // from `applySupervisorScope` and drops the single `mediaBuyerId`
        // filter; the metrics service then OR-aggregates across the IDs.
        // When `personalOnly` is set, skip this expansion — supervisor sees only their own stats.
        const supervisorBranch = ctx.currentBranchId ?? (ctx.user.branchIds?.[0] ?? null);
        if (
          !input.personalOnly &&
          ctx.user.isMarketingTeamSupervisorOnActiveBranch === true &&
          supervisorBranch
        ) {
          const narrowed = await narrowOrdersAggregateFiltersForViewer(ctx, supervisorBranch, {
            // No id (dashboard "Team", Ad Spend page) = self + team; their own
            // id = "My performance". Before, the own id was always forced in,
            // so the dashboard's Team totals were really personal.
            mediaBuyerId: input.teamScope ? undefined : input.mediaBuyerId,
            startDate: input.startDate,
            endDate: input.endDate,
          });
          return getMarketingService().getPerformanceMetrics(
            narrowed.mediaBuyerId,
            input.startDate && input.endDate ? 'this_month' : 'all_time',
            input.startDate,
            input.endDate,
            ctx.currentBranchId,
            undefined,
            narrowed.supervisorScope,
            ctx.effectiveBranchIds,
            undefined,
            country,
          );
        }
        mediaBuyerId = ctx.user.id;
        assignedCsId = undefined;
      } else if (ctx.user.role === 'CS_CLOSER') {
        if (input.mediaBuyerId) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Media buyer filter is not available for Sales closers.',
          });
        }
        if (input.assignedCsId && input.assignedCsId !== ctx.user.id) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Cannot scope metrics to another Sales closer.',
          });
        }
        assignedCsId = ctx.user.id;
      } else if (!isAdminLevel(ctx.user)) {
        assignedCsId = undefined;
      }

      if (ctx.user.role === 'CS_CLOSER') {
        const narrowed = await narrowOrdersAggregateFiltersForViewer(ctx, ctx.currentBranchId, {
          assignedCsId: ctx.user.id,
          startDate: input.startDate,
          endDate: input.endDate,
        });
        // CS_CLOSER self-query: the closer's orders list ignores the marketing
        // branch — they see every order assigned to them across branches. The
        // metrics must mirror that or the dashboard reports fewer Delivered /
        // Confirmed than the list shows (see project_closer_self_query_branch_parity).
        // `assignedCsId = me` is already an exact ownership scope, so dropping
        // the branch AND here yields the same row set as the list.
        // Servicing (CS) rules, same as Head of CS: all sources except the
        // graduated copies, and no cart_orders added on top. The marketing
        // default added every delivered cart order in the company, because its
        // cart query filters by media buyer, never by closer.
        return getMarketingService().getPerformanceMetrics(
          narrowed.mediaBuyerId,
          input.startDate && input.endDate ? 'this_month' : 'all_time',
          input.startDate,
          input.endDate,
          null,
          narrowed.assignedCsId,
          narrowed.supervisorScope,
          ctx.effectiveBranchIds,
          'servicing',
        );
      }

      // Head of CS sees orders scoped by servicing branch (where CS works),
      // not marketing branch (where the lead was attributed).
      const csRoles = new Set(['HEAD_OF_CS']);
      const orderBranchScope = csRoles.has(ctx.user.role) ? 'servicing' as const : undefined;

      return getMarketingService().getPerformanceMetrics(
        mediaBuyerId,
        input.startDate && input.endDate ? 'this_month' : 'all_time',
        input.startDate,
        input.endDate,
        ctx.currentBranchId,
        assignedCsId,
        undefined,
        ctx.effectiveBranchIds,
        orderBranchScope,
        // Top-bar country pick (null = all countries). Closers return above:
        // their own assigned orders are never hidden by country.
        country,
      );
    }),

  /**
   * Form Analytics page bundle for `/admin/marketing/analytics`.
   *
   * Landings (unique + raw), avg time on form, funnel (Landed → Started cart →
   * Ordered → Delivered), conversion, attribution coverage, daily trend, top forms.
   *
   * Scope mirrors `metrics` exactly: a plain MEDIA_BUYER sees their OWN forms; a
   * marketing team supervisor sees their TEAM; HoM / admin see the branch. This is
   * why MEDIA_BUYER is allowed here (unlike the team-only overview bundle).
   */
  formAnalyticsPageBundle: authedProcedure
    .input(
      z.object({
        mediaBuyerId: z.string().uuid().optional(),
        startDate: dateOrDateTimeOptional,
        endDate: dateOrDateTimeOptional,
        personalOnly: z.boolean().optional(),
        /** When set, returns per-form detail scoped to a single campaign (drill-in page). */
        campaignId: z.string().uuid().optional(),
        /** Per-form detail: visitor list filter + page. */
        visitorOutcome: z.enum(FORM_VISITOR_OUTCOMES).optional(),
        visitorPage: z.number().int().min(1).max(10000).optional(),
        /** Overview page only: adds form views this week vs last week (ignores the dates). */
        weekCompare: z.boolean().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      // Resolve the caller's scope ONCE (mirrors the `metrics` procedure), then run a
      // single getFormAnalytics call + cross-funnel stats. MB sees own; promoted
      // supervisor sees team; HoM/admin see branch.
      let scopedMediaBuyerId = input.mediaBuyerId;
      let supervisorScope: Awaited<ReturnType<typeof narrowOrdersAggregateFiltersForViewer>>['supervisorScope'];

      if (ctx.user.role === 'MEDIA_BUYER') {
        if (input.mediaBuyerId && input.mediaBuyerId !== ctx.user.id) {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Cannot query another media buyer.' });
        }
        const supervisorBranch = ctx.currentBranchId ?? (ctx.user.branchIds?.[0] ?? null);
        if (!input.personalOnly && ctx.user.isMarketingTeamSupervisorOnActiveBranch === true && supervisorBranch) {
          const narrowed = await narrowOrdersAggregateFiltersForViewer(ctx, supervisorBranch, {
            mediaBuyerId: ctx.user.id,
            startDate: input.startDate,
            endDate: input.endDate,
          });
          scopedMediaBuyerId = narrowed.mediaBuyerId;
          supervisorScope = narrowed.supervisorScope;
        } else {
          scopedMediaBuyerId = ctx.user.id;
        }
      } else if (!isAdminLevel(ctx.user) && !seesFullMarketingTeamSurfaces(ctx.user)) {
        const supervisorBranch = ctx.currentBranchId ?? (ctx.user.branchIds?.[0] ?? null);
        if (ctx.user.isMarketingTeamSupervisorOnActiveBranch === true && supervisorBranch) {
          const narrowed = await narrowOrdersAggregateFiltersForViewer(ctx, supervisorBranch, {
            startDate: input.startDate,
            endDate: input.endDate,
          });
          scopedMediaBuyerId = narrowed.mediaBuyerId;
          supervisorScope = narrowed.supervisorScope;
        } else {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Missing marketing analytics access.' });
        }
      }

      const [analytics, crossFunnel, weekCompare] = await Promise.all([
        getMarketingService().getFormAnalytics(
          scopedMediaBuyerId,
          input.startDate,
          input.endDate,
          ctx.currentBranchId,
          supervisorScope,
          ctx.effectiveBranchIds,
          input.campaignId
            ? { campaignId: input.campaignId, visitors: { outcome: input.visitorOutcome, page: input.visitorPage } }
            : undefined,
        ),
        getMarketingService().crossFunnelStats(
          ctx.user,
          { startDate: input.startDate, endDate: input.endDate },
          ctx.currentBranchId,
          ctx.effectiveBranchIds,
          ctx.activeGroupId,
        ),
        input.weekCompare
          ? formViewWeekCompare({
              mediaBuyerId: scopedMediaBuyerId,
              supervisorScope,
              branchId: ctx.currentBranchId,
              effectiveBranchIds: ctx.effectiveBranchIds,
            })
          : undefined,
      ]);

      return { ...analytics, crossFunnel, ...(weekCompare && { weekCompare }) };
    }),

  /** Org-wide profitability config (target ROAS + green/red threshold). Drives the
   * Profitability column color on `/admin/marketing/team` and the ROAS pill color on
   * `/admin/marketing/leaderboard`. SuperAdmin sets it on Settings → System. */
  profitabilityConfig: permissionProcedure('marketing.read').query(async () => {
    return getMarketingService().getProfitabilityConfig();
  }),

  // ── Media Buyer Leaderboard ─────────────────────
  leaderboard: permissionProcedure('marketing.leaderboard')
    .input(
      z.object({
        period: z.enum(['this_month', 'all_time']).optional().default('this_month'),
        startDate: dateOrDateTimeOptional,
        endDate: dateOrDateTimeOptional,
      }),
    )
    .query(async ({ input, ctx }) => {
      return getMarketingService().getMediaBuyerLeaderboard(
        input.period ?? 'this_month',
        input.startDate,
        input.endDate,
        ctx.currentBranchId,
        undefined,
        ctx.effectiveBranchIds,
      );
    }),

  /**
   * Single-request bundle for `/admin/marketing/overview`.
   *
   * Replaces 5 parallel HTTP round-trips — `marketing.metrics`,
   * `marketing.leaderboard`, `marketing.listFundingBalances`, `orders.list`
   * (recent orders), and `cart.listActivity` — with one request. Same
   * fan-out runs server-side via `Promise.all`.
   *
   * Permission gate: `marketing.teamOverview` / HoM / admin — **or** branch marketing supervisor.
   */
  overviewPageBundle: authedProcedure
    .input(
      z.object({
        period: z.enum(['this_month', 'all_time']).optional().default('this_month'),
        startDate: dateOrDateTimeOptional,
        endDate: dateOrDateTimeOptional,
        recentOrdersLimit: z.number().int().min(1).max(100).default(20),
        liveActivityLimit: z.number().int().min(1).max(200).default(60),
      }),
    )
    .query(async ({ input, ctx }) => {
      assertMarketingTeamSurfacesAccess(ctx);
      const branchId = ctx.currentBranchId;
      const eIds = ctx.effectiveBranchIds;
      const viewer = await resolveMarketingTeamViewerScope(ctx);
      const supervisorScope = viewer.supervisorScope;
      const restrictMbIds = viewer.restrictMediaBuyerIds;

      const perms = ctx.user.permissions ?? [];
      const canQueryLiveActivity =
        isAdminLevel(ctx.user) ||
        perms.includes('cart.read') ||
        perms.includes('marketing.read') ||
        ctx.user.isMarketingTeamSupervisorOnActiveBranch === true;

      const recentOrdersInputBase = {
        page: 1,
        limit: input.recentOrdersLimit,
        sortBy: 'createdAt' as const,
        sortOrder: 'desc' as const,
        ...(input.startDate && { startDate: input.startDate }),
        ...(input.endDate && { endDate: input.endDate }),
      };
      const recentOrdersInput = await applySupervisorScope(ctx, recentOrdersInputBase, branchId);

      const fetchLiveActivity = async () => {
        if (!canQueryLiveActivity) return [];
        if (ctx.user.role === 'MEDIA_BUYER') {
          // A plain MB sees ALL their own carts/orders across every branch
          // (mediaBuyerId is itself an exact scope). Same rationale as
          // `marketingOrdersOverviewStripFor`.
          return getCartService().listActivity({
            limit: input.liveActivityLimit,
            mediaBuyerId: ctx.user.id,
          });
        }
        if (restrictMbIds && restrictMbIds.length > 1) {
          const perMb = Math.max(1, Math.ceil(input.liveActivityLimit / restrictMbIds.length));
          const chunks = await Promise.all(
            restrictMbIds.map((mediaBuyerId) =>
              getCartService().listActivity({
                limit: perMb,
                mediaBuyerId,
                branchId: branchId ?? undefined,
                effectiveBranchIds: eIds,
              }),
            ),
          );
          const merged = chunks.flat();
          merged.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
          return merged.slice(0, input.liveActivityLimit);
        }
        if (restrictMbIds?.length === 1) {
          return getCartService().listActivity({
            limit: input.liveActivityLimit,
            mediaBuyerId: restrictMbIds[0],
            branchId: branchId ?? undefined,
            effectiveBranchIds: eIds,
          });
        }
        return getCartService().listActivity({
          limit: input.liveActivityLimit,
          branchId: branchId ?? undefined,
          effectiveBranchIds: eIds,
        });
      };

      const [metrics, leaderboard, balancesList, recentOrders, liveActivity, abandonedCartCount] = await Promise.all([
        getMarketingService().getPerformanceMetrics(
          undefined,
          input.startDate && input.endDate ? 'this_month' : 'all_time',
          input.startDate,
          input.endDate,
          branchId,
          undefined,
          supervisorScope,
          ctx.effectiveBranchIds,
        ),
        getMarketingService().getMediaBuyerLeaderboard(
          input.period,
          input.startDate,
          input.endDate,
          branchId,
          restrictMbIds,
          ctx.effectiveBranchIds,
        ),
        getMarketingService().listFundingBalances(ctx.user, branchId, { restrictToUserIds: restrictMbIds ?? undefined }, ctx.effectiveBranchIds),
        getOrdersService().list(recentOrdersInput, branchId, { ...buildOrdersListOpts(ctx.user), effectiveBranchIds: eIds }),
        fetchLiveActivity(),
        getCartService().countAllCarts({
          mediaBuyerId: restrictMbIds?.length === 1 ? restrictMbIds[0] : undefined,
          branchId,
          effectiveBranchIds: ctx.effectiveBranchIds,
          startDate: input.startDate,
          endDate: input.endDate,
        }).catch(() => 0),
      ]);

      return {
        metrics,
        leaderboard,
        balancesList,
        recentOrders,
        liveActivity,
        abandonedCartCount,
      };
    }),

  checkHighCpa: permissionProcedure('marketing.checkHighCpa')
    .input(z.object({ threshold: z.number().positive() }))
    .query(async ({ input, ctx }) => {
      return getMarketingService().checkHighCpaAlerts(input.threshold, ctx.currentBranchId, ctx.effectiveBranchIds);
    }),

  // ── Offer Templates ──────────────────────────────
  createOfferTemplate: permissionProcedure('products.offers')
    .meta({ branchScopedMutation: true })
    .input(createOfferTemplateSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, ...offerTemplateInput } = input;
      return getMarketingService().createOfferTemplate(offerTemplateInput, ctx.user.id);
    }),

  updateOfferTemplate: permissionProcedure('products.offers')
    .meta({ branchScopedMutation: true })
    .input(updateOfferTemplateSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, ...offerTemplateInput } = input;
      // Multi-country: a country-scoped actor may only edit their assigned
      // currencies' prices; out-of-scope currencies are preserved server-side.
      const editableCurrencyCodes = editableCurrencyCodesForActor(ctx.user);
      return getMarketingService().updateOfferTemplate(
        offerTemplateInput,
        ctx.user.id,
        editableCurrencyCodes,
      );
    }),

  archiveAllOfferTemplatesForProduct: permissionProcedure('products.offers')
    .meta({ branchScopedMutation: true })
    .input(archiveAllOfferTemplatesForProductSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _b, ...rest } = input;
      return getMarketingService().archiveAllOfferTemplatesForProduct(rest.productId, ctx.user.id);
    }),

  getOfferTemplate: authedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      return getMarketingService().getOfferTemplate(input.id, ctx.activeGroupId);
    }),

  listOfferTemplates: authedProcedure
    .input(listOfferTemplatesSchema)
    .query(async ({ input, ctx }) => {
      return getMarketingService().listOfferTemplates(input, ctx.activeGroupId);
    }),

  // ── Offer Groups ─────────────────────────────────
  createOfferGroup: permissionProcedure('products.offers')
    .meta({ branchScopedMutation: true })
    .input(createOfferGroupSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, ...offerGroupInput } = input;
      return getMarketingService().createOfferGroup(offerGroupInput, ctx.user.id);
    }),

  updateOfferGroup: permissionProcedure('products.offers')
    .meta({ branchScopedMutation: true })
    .input(updateOfferGroupSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, ...offerGroupInput } = input;
      // Multi-country: preserve out-of-scope per-item currency prices on edit.
      const editableCurrencyCodes = editableCurrencyCodesForActor(ctx.user);
      return getMarketingService().updateOfferGroup(
        offerGroupInput,
        ctx.user.id,
        editableCurrencyCodes,
      );
    }),

  getOfferGroup: authedProcedure
    .input(getOfferGroupSchema)
    .query(async ({ input, ctx }) => {
      return getMarketingService().getOfferGroup(input.id, ctx.activeGroupId);
    }),

  listOfferGroups: authedProcedure
    .input(listOfferGroupsSchema)
    .query(async ({ input, ctx }) => {
      return getMarketingService().listOfferGroups(input, ctx.activeGroupId);
    }),

  clearLegacyOfferTemplates: permissionProcedure('products.offers')
    .meta({ branchScopedMutation: true })
    .input(clearLegacyOfferTemplatesSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, ...rest } = input;
      return getMarketingService().clearLegacyOfferTemplates(rest, ctx.user.id, ctx.activeGroupId);
    }),

  // ── Campaigns ────────────────────────────────────
  createCampaign: permissionProcedure('marketing.campaigns')
    .meta({ branchScopedMutation: true })
    .input(createCampaignProcedureSchema)
    .mutation(async ({ input, ctx }) => {
      const { branchId, ...campaignInput } = input;
      return getMarketingService().createCampaign(campaignInput, ctx.user.id, branchId ?? ctx.currentBranchId, {
        activeGroupId: ctx.activeGroupId,
        effectiveBranchIds: ctx.effectiveBranchIds,
        formCountryCodes: formCountryCurrencyCodes(ctx.user),
      });
    }),

  updateCampaign: permissionProcedure('marketing.campaigns')
    .meta({ branchScopedMutation: true })
    .input(updateCampaignSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, ...campaignInput } = input;
      return getMarketingService().updateCampaign(
        campaignInput,
        ctx.user.id,
        ctx.effectiveBranchIds,
        formCountryCurrencyCodes(ctx.user),
      );
    }),

  getCampaign: authedProcedure
    .input(z.object({ id: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      return getMarketingService().getCampaign(input.id, ctx.effectiveBranchIds);
    }),

  listCampaigns: authedProcedure
    .input(listCampaignsSchema)
    .query(async ({ input, ctx }) => {
      // Rank-and-file MB sees only their own forms — always pinned to self so
      // an MB can never pass another buyer's id. Supervisors get team scope
      // via `applyMarketingSupervisorScope`. Admin / HoM / global-scope see all.
      const isOwnMbView = ctx.user.role === 'MEDIA_BUYER';
      let effectiveInput = isOwnMbView ? { ...input, mediaBuyerId: ctx.user.id } : input;
      effectiveInput = await applyMarketingSupervisorScope(ctx, effectiveInput);
      // Forms are branch-scoped: a form belongs to its campaign's branch, so
      // the selected branch filters the forms list. `null` currentBranchId
      // ("All branches") = no filter. `listCampaigns` also surfaces a moved
      // MB's parked (DEACTIVATED) forms under their new primary branch.
      return getMarketingService().listCampaigns(effectiveInput, ctx.currentBranchId, { callerId: ctx.user.id, effectiveBranchIds: ctx.effectiveBranchIds });
    }),

  /**
   * Single-request bundle for the `/admin/marketing/orders` secondary fan-out.
   *
   * Why this exists: the page loader previously made 6 parallel HTTP calls
   * (orders.statusCounts, marketing.metrics, orders.timeSeriesByCreated,
   * users.list[MEDIA_BUYER], products.list, marketing.listCampaigns). Each
   * paid the full HTTP + auth-middleware + session-resolution cost on its own
   * — even though the user, branch, and permissions were identical for all
   * six. Collapsing them into one tRPC procedure fans out to the same
   * services in parallel via Promise.all, but pays the per-request overhead
   * once. The wall-clock for the page's secondary defer drops from
   * ~max(slowest endpoint) + N × middleware to ~max(slowest single query) +
   * 1 × middleware.
   *
   * Permission gate matches the page itself (`marketing.orders`) — every role
   * that can land on `/admin/marketing/orders` (MEDIA_BUYER, HEAD_OF_MARKETING,
   * SUPER_ADMIN, ADMIN) holds this code.
   */
  ordersPageBundle: permissionProcedure('marketing.orders')
    .input(
      z.object({
        // Shared scope — applies to status counts, metrics, daily counts.
        mediaBuyerId: z.union([z.string().uuid(), z.literal('__system__')]).optional(),
        // Optional status filter for the trend chart only (mirrors timeSeriesByCreated).
        status: z.string().optional(),
        // Date window — accept ISO datetime in addition to plain dates so this matches
        // the regex used by orders.statusCounts / orders.timeSeriesByCreated.
        startDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/)
          .optional(),
        endDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/)
          .optional(),
        // Only HoM / admin loaders ask for the buyer picklist (Media Buyers don't
        // have the export modal). When false, the buyers query is skipped.
        includeMarketingExportPicklists: z.boolean().optional().default(false),
        // Multi-currency filter — mirrors orders.list so the stat strip matches
        // the table when a currency is selected. Dormant unless the company has
        // a 2nd active currency (the client only sends it once one exists).
        currencyCode: z.string().trim().toUpperCase().max(5).optional(),
        // Table filters the strip must follow (same meaning as orders.list).
        productId: z.string().uuid().optional(),
        campaignId: z.string().uuid().optional(),
        formType: z.enum(['crm', 'external']).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const { mediaBuyerId, status, startDate, endDate, includeMarketingExportPicklists, currencyCode } = input;
      // Form / form type / product: the table's filters, applied to every strip
      // count so the strip matches the table. External forms have no form
      // entries in our system, so that tile is null (shown as "-"); their cart
      // rows do count on Cart Abandonment (see cartSources).
      const formFilters = {
        productId: input.productId,
        campaignId: input.campaignId,
        formType: input.formType,
      };
      const cartEntriesApply = input.formType !== 'external';
      // Cart Abandonment tile: our own forms' carts plus the MB's external form
      // "Cart Abandonment" rows (owner 2026-12-14), narrowed by Form type. The
      // tile's list (cart.listAbandoned, same `sources`) uses the same rule.
      const cartSources = input.formType === 'external' ? 'external' : input.formType === 'crm' ? 'form' : 'all';
      // Multi-country: the top-bar country pick narrows this page (strip,
      // metrics, carts), the same as the table (`orders.list`). "All countries"
      // (no pick) shows every country: a Media Buyer is cross-country by
      // design, so the user's country grants are NOT applied here. The per-page
      // `currencyCode` filter still stacks on top.
      const viewCountry = selectedCountryCode(ctx);
      const marketingCurrencyScope: string[] | null = viewCountry ? [viewCountry] : null;
      // Branch scope must mirror `orders.list` (`orderListBranchIdOwnerAware`)
      // so the overview strip matches the orders table:
      //  - A plain Media Buyer scopes by their header branch lens — the
      //    currently-selected branch, or null ("All Branches") for all their
      //    orders across every branch. The media-buyer-id filter keeps the
      //    result exact either way, so the strip always matches the table.
      //  - Everyone else (HoM / admin drilling into one buyer included) uses the
      //    selected branch too; "All Branches" (null) is org-wide. Since Jul 16
      //    the table respects the selected branch for a buyer filter; the strip
      //    still went org-wide and counted the buyer's other-branch orders the
      //    table hid (found by strip-table-parity.integration.spec.ts).
      const branchId = ctx.currentBranchId;

      const ordersScope = await narrowOrdersAggregateFiltersForViewer(ctx, branchId, {
        mediaBuyerId,
        startDate,
        endDate,
      });

      // Defense-in-depth: the original page loader gated the buyer picklist on
      // `users.list` (which is `permissionProcedure('users.read')`). Calling
      // `getUsersService().list(...)` directly here bypasses that gate, so we
      // re-check the caller actually holds `users.read` before honouring
      // `includeMarketingExportPicklists`. MEDIA_BUYER does NOT hold it; HoM /
      // admin-class do.
      // Marketing team supervisors are also allowed — but we restrict their
      // picklist to their supervised team (handled below where we feed
      // `restrictBuyerIds` instead of opening the global users.list query).
      const callerPerms = ctx.user.permissions ?? [];
      const isMarketingSupervisor =
        ctx.user.isMarketingTeamSupervisorOnActiveBranch === true;
      const canSeeBuyerPicklist =
        includeMarketingExportPicklists &&
        (isAdminLevel(ctx.user) || callerPerms.includes('users.read') || isMarketingSupervisor);
      const supervisorBuyerIds = isMarketingSupervisor && ordersScope.supervisorScope
        ? ordersScope.supervisorScope.mediaBuyerIds
        : null;

      const metricsBuyerId = ordersScope.mediaBuyerId ?? mediaBuyerId;

      // Six concurrent service calls — same shape as the old loader fan-out, but
      // running in-process without per-call HTTP / auth overhead.
      const [
        statusCounts,
        cartStatusCounts,
        metrics,
        timeSeries,
        buyersResult,
        productsResult,
        campaignsResult,
        abandonedCartCount,
        formEntryBreakdown,
        supplementaryCounts,
        deliveredThisMonthOrders,
        deliveredThisMonthCart,
      ] = await Promise.all([
        // Status counts must use the SAME filter as orders.list so the strip
        // matches the table. The list uses orderSource='edge-form-and-import'
        // (or no filter for __system__). We replicate that here via the
        // orderSource-aware overload instead of the old excludeOffline flags.
        getOrdersService().getStatusCountsByOrderSource(
          {
            mediaBuyerId: ordersScope.mediaBuyerId,
            startDate: ordersScope.startDate,
            endDate: ordersScope.endDate,
            assignedCsId: ordersScope.assignedCsId,
            branchId,
            supervisorScope: ordersScope.supervisorScope,
            branchScope: 'marketing',
            effectiveBranchIds: ctx.effectiveBranchIds,
            effectiveCurrencyCodes: marketingCurrencyScope,
            orderSource: mediaBuyerId === '__system__' ? undefined : 'edge-form-and-import',
            excludeFollowUps: true,
            excludeCartGraduated: true,
            currencyCode,
            ...formFilters,
          },
        ),
        // Cart orders — count from cart_orders table, scoped by marketing branch
        // (branchId) since this is a marketing surface.
        getCartOrdersService().getStatusCounts(
          branchId,
          ordersScope.assignedCsId,
          ordersScope.startDate,
          ordersScope.endDate,
          ctx.effectiveBranchIds,
          ordersScope.mediaBuyerId,
          undefined,
          'marketing',
          supervisorBuyerIds,
          currencyCode,
          marketingCurrencyScope,
          formFilters,
        ),
        getMarketingService().getPerformanceMetrics(
          metricsBuyerId,
          startDate && endDate ? 'this_month' : 'all_time',
          startDate,
          endDate,
          branchId,
          ordersScope.assignedCsId,
          ordersScope.supervisorScope,
          ctx.effectiveBranchIds,
          undefined,
          { currencyCode: viewCountry ?? currencyCode ?? null },
        ),
        getOrdersService().getOrdersTimeSeriesByCreated(
          ordersScope.startDate,
          ordersScope.endDate,
          branchId,
          {
            mediaBuyerId: ordersScope.mediaBuyerId,
            csCloserId: ordersScope.assignedCsId,
            supervisorScope: ordersScope.supervisorScope,
            status,
          },
          // Marketing Orders page — scope the trend by the marketing branch.
          'marketing',
          ctx.effectiveBranchIds,
          marketingCurrencyScope,
        ),
        canSeeBuyerPicklist
          ? supervisorBuyerIds && supervisorBuyerIds.length > 0
            ? // Supervisor path: only their team's MBs (the supervisor themselves
              // is included in `supervisorBuyerIds`). Skips users.list which
              // requires `users.read` (MBs don't hold it).
              getUsersService()
                .listByIds(supervisorBuyerIds)
                .then((rows) => ({ users: rows, total: rows.length }))
            : getUsersService().list(
                {
                  page: 1,
                  limit: 100,
                  role: 'MEDIA_BUYER',
                  status: 'ACTIVE',
                  sortBy: 'createdAt',
                  sortOrder: 'desc',
                  // Picklist consumers only need id + name — skip the membership join.
                  includeBranchMemberships: false,
                },
                ctx.user,
                ctx.currentBranchId,
                ctx.effectiveBranchIds,
              )
          : Promise.resolve(null),
        getProductsService().list(
          {
            page: 1,
            limit: 100,
            status: 'ACTIVE',
            sortBy: 'name',
            sortOrder: 'asc',
          },
          ctx.user.id,
          ctx.user.role,
          ctx.activeGroupId,
        ),
        getMarketingService().listCampaigns(
          {
            page: 1,
            limit: 100,
            status: 'ACTIVE',
            // An MB's Form-filter dropdown lists their own forms, every branch.
            ...(ctx.user.role === 'MEDIA_BUYER' ? { mediaBuyerId: ctx.user.id } : {}),
          },
          null, // Forms are global — never branch-scoped (but company-group-scoped via effectiveBranchIds)
          { enrichProductIds: false, effectiveBranchIds: ctx.effectiveBranchIds }, // Orders page only needs id+name for the filter dropdown
        ),
        // Total abandoned carts from cart_abandonments — the real marketing
        // metric (how many people started filling the form but didn't finish).
        // Independent of the cart-orders pull pipeline so the number is always
        // accurate even when the cron pull has a delay.
        getCartService().countAllCarts({
          mediaBuyerId: ordersScope.mediaBuyerId,
          branchId,
          effectiveBranchIds: ctx.effectiveBranchIds,
          startDate,
          endDate,
          currencyCodes: [viewCountry, currencyCode].filter((c): c is string => !!c),
          campaignId: input.campaignId,
          productId: input.productId,
          sources: cartSources,
        }).catch(() => 0),
        // Every form entry in the period, split by what it became (converted /
        // still open / abandoned). Same scope as countAllCarts above so the
        // breakdown is comparable with the rest of the strip. Display-only.
        cartEntriesApply
          ? getCartService().getEntryBreakdown({
              mediaBuyerId: ordersScope.mediaBuyerId,
              branchId,
              effectiveBranchIds: ctx.effectiveBranchIds,
              startDate,
              endDate,
              currencyCodes: [viewCountry, currencyCode].filter((c): c is string => !!c),
              campaignId: input.campaignId,
              productId: input.productId,
            }).catch(() => ({ converted: 0, pending: 0, abandoned: 0, blocked: 0, cleared: 0, total: 0 }))
          : Promise.resolve(null),
        // Supplementary counts: offline + duplicate — same scope as statusCounts.
        getOrdersService().getSupplementaryCounts(
          ordersScope.mediaBuyerId,
          ordersScope.startDate,
          ordersScope.endDate,
          ordersScope.assignedCsId,
          branchId,
          ordersScope.supervisorScope,
          'marketing',
          ctx.effectiveBranchIds,
          currencyCode,
          marketingCurrencyScope,
        ),
        // "Total Delivered This Month" (carry-over-inclusive, by delivered_at).
        // SAME scope as statusCounts/cartStatusCounts above so it's comparable.
        // Display-only — never wired into a rate.
        getOrdersService().getDeliveredCarryOverCount({
          mediaBuyerId: ordersScope.mediaBuyerId,
          startDate: ordersScope.startDate,
          endDate: ordersScope.endDate,
          assignedCsId: ordersScope.assignedCsId,
          branchId,
          supervisorScope: ordersScope.supervisorScope,
          branchScope: 'marketing',
          effectiveBranchIds: ctx.effectiveBranchIds,
          effectiveCurrencyCodes: marketingCurrencyScope,
          orderSource: mediaBuyerId === '__system__' ? undefined : 'edge-form-and-import',
          excludeFollowUps: true,
          excludeCartGraduated: true,
          currencyCode,
          ...formFilters,
        }),
        getCartOrdersService().getDeliveredCarryOverCount(
          branchId,
          ordersScope.assignedCsId,
          ordersScope.startDate,
          ordersScope.endDate,
          ctx.effectiveBranchIds,
          ordersScope.mediaBuyerId,
          undefined,
          'marketing',
          supervisorBuyerIds,
          currencyCode,
          marketingCurrencyScope,
          formFilters,
        ),
      ]);

      // Slim the picklist payloads down to what the page actually uses (id + name)
      // so we're not shipping full product / campaign rows over the wire.
      const productsForFilter = (productsResult.products ?? []).map((p) => ({
        id: p.id,
        name: p.name,
      }));
      const campaignsForFilter = (campaignsResult.campaigns ?? []).map((c) => ({
        id: c.id,
        name: c.name,
      }));
      let mediaBuyersForFilter = buyersResult
        ? (buyersResult.users ?? []).map((u) => ({ id: u.id, name: u.name }))
        : [];

      // When the page is opened pre-filtered to a specific media buyer — e.g.
      // the "View orders" link from team analysis — guarantee that buyer is in
      // the picklist so the filter dropdown can render the active selection.
      // The active-buyers query above is scoped to ACTIVE status (and the
      // current branch), so a probation / deactivated / cross-branch buyer who
      // still shows on the team leaderboard would otherwise be missing and the
      // dropdown would silently fall back to "All media buyers".
      if (
        mediaBuyerId &&
        canSeeBuyerPicklist &&
        !mediaBuyersForFilter.some((b) => b.id === mediaBuyerId)
      ) {
        const [extraBuyer] = await getUsersService().listByIds([mediaBuyerId]);
        if (extraBuyer) {
          mediaBuyersForFilter = [
            { id: extraBuyer.id, name: extraBuyer.name },
            ...mediaBuyersForFilter,
          ];
        }
      }

      return {
        statusCounts,
        cartStatusCounts,
        metrics,
        // Total Delivered This Month (carry-over-inclusive): orders + cart,
        // both by delivered_at. Display-only card; DR keeps using the cohort.
        deliveredThisMonth: deliveredThisMonthOrders + deliveredThisMonthCart,
        dailyCounts: timeSeries,
        mediaBuyersForFilter,
        productsForFilter,
        campaignsForFilter,
        abandonedCartCount,
        formEntryBreakdown,
        offlineCount: supplementaryCounts.offlineCount,
        duplicateCount: supplementaryCounts.duplicateCount,
      };
    }),

  /**
   * Single-request bundle for `/admin/marketing/team`.
   *
   * Replaces 4 parallel loader calls (listFundingBalances, fundingSummary,
   * leaderboard, profitabilityConfig) plus an optional 2-call fallback when the
   * balances list is empty (users.list MEDIA_BUYER + HEAD_OF_MARKETING). One
   * HTTP request, one auth pass, parallel service calls.
   *
   * Permission gate: `marketing.teamOverview` / HoM / admin — **or** branch marketing supervisor.
   */
  teamPageBundle: authedProcedure
    .input(
      z.object({
        period: z.enum(['this_month', 'all_time']).optional().default('this_month'),
        startDate: dateOrDateTimeOptional,
        endDate: dateOrDateTimeOptional,
      }),
    )
    .query(async ({ input, ctx }) => {
      assertMarketingTeamSurfacesAccess(ctx);
      const branchId = ctx.currentBranchId;
      const viewer = await resolveMarketingTeamViewerScope(ctx);
      const restrictMbIds = viewer.restrictMediaBuyerIds;
      const fundingOpts: { restrictToReceiverIds?: string[]; startDate?: string; endDate?: string } =
        restrictMbIds && restrictMbIds.length > 0 ? { restrictToReceiverIds: restrictMbIds } : {};
      if (input.startDate) fundingOpts.startDate = input.startDate;
      if (input.endDate) fundingOpts.endDate = input.endDate;

      const hasDateFilter = !!(input.startDate || input.endDate);
      const balancesBaseOpts = { activeOnly: true, restrictToUserIds: restrictMbIds ?? undefined };
      const [balancesAllTime, balancesFiltered, fundingSummary, leaderboard, profitabilityConfig, cartOrdersCounts, teamsRaw] = await Promise.all([
        // All-time balances for the Balance column (always reflects actual running balance)
        getMarketingService().listFundingBalances(ctx.user, branchId, balancesBaseOpts, ctx.effectiveBranchIds),
        // Date-filtered balances for Received/Spent/Distributed columns
        hasDateFilter
          ? getMarketingService().listFundingBalances(ctx.user, branchId, { ...balancesBaseOpts, startDate: input.startDate, endDate: input.endDate }, ctx.effectiveBranchIds)
          : null,
        getMarketingService().getFundingSummary(branchId, Object.keys(fundingOpts).length > 0 ? fundingOpts : undefined, ctx.effectiveBranchIds),
        getMarketingService().getMediaBuyerLeaderboard(
          input.period,
          input.startDate,
          input.endDate,
          branchId,
          restrictMbIds,
          ctx.effectiveBranchIds,
        ),
        getMarketingService().getProfitabilityConfig(),
        // Cart order status counts — only DELIVERED/REMITTED count toward marketing total.
        // Marketing surface: scope by branchId (campaign attribution).
        getCartOrdersService().getStatusCounts(branchId, undefined, input.startDate, input.endDate, ctx.effectiveBranchIds, undefined, undefined, 'marketing', restrictMbIds),
        // Marketing squads for Team view overview cards (HoM / admin-class).
        (async () => {
          const ids =
            branchId
              ? [branchId]
              : (ctx.effectiveBranchIds ?? []).filter(Boolean);
          if (ids.length === 0) return [];
          const nested = await Promise.all(
            ids.map((id) => getBranchTeamsService().listTeamsWithMembers(id, { includeLeavers: true }).catch(() => [])),
          );
          return nested.flat();
        })(),
      ]);

      // Merge: date-filtered received/spent/distributed with all-time balance
      const allTimeById = new Map(balancesAllTime.map((b) => [b.userId, b]));
      const balances = balancesFiltered
        ? balancesFiltered.map((b) => ({
            ...b,
            balance: allTimeById.get(b.userId)?.balance ?? b.balance,
          }))
        : balancesAllTime;

      // Fallback: when balances is empty AND the caller is admin-class / HoM, the
      // legacy loader fired two more `users.list` queries to surface MB + HoM as
      // 0-balance rows. Inline that here so we keep one HTTP round-trip.
      let usersFallback: Array<{ id: string; name: string; role: string }> | null = null;
      if (balances.length === 0 && (isAdminLevel(ctx.user) || ctx.user.role === 'HEAD_OF_MARKETING')) {
        const [mbRes, homRes] = await Promise.all([
          getUsersService().list(
            {
              page: 1,
              limit: 20,
              role: 'MEDIA_BUYER',
              excludeLeavers: true,
              sortBy: 'createdAt',
              sortOrder: 'desc',
              includeBranchMemberships: false,
            },
            ctx.user,
            branchId,
            ctx.effectiveBranchIds,
          ),
          getUsersService().list(
            {
              page: 1,
              limit: 20,
              role: 'HEAD_OF_MARKETING',
              excludeLeavers: true,
              sortBy: 'createdAt',
              sortOrder: 'desc',
              includeBranchMemberships: false,
            },
            ctx.user,
            branchId,
            ctx.effectiveBranchIds,
          ),
        ]);
        usersFallback = [...(homRes.users ?? []), ...(mbRes.users ?? [])].map((u) => ({
          id: u.id,
          name: u.name,
          role: u.role,
        }));
      } else if (
        balances.length === 0 &&
        restrictMbIds &&
        restrictMbIds.length > 0 &&
        ctx.user.isMarketingTeamSupervisorOnActiveBranch === true
      ) {
        const mbRes = await getUsersService().list(
          {
            page: 1,
            limit: 100,
            role: 'MEDIA_BUYER',
            excludeLeavers: true,
            sortBy: 'createdAt',
            sortOrder: 'desc',
            includeBranchMemberships: false,
          },
          ctx.user,
          branchId,
          ctx.effectiveBranchIds,
        );
        const allow = new Set(restrictMbIds);
        const picked = (mbRes.users ?? [])
          .filter((u) => allow.has(u.id))
          .map((u) => ({ id: u.id, name: u.name, role: u.role }));
        usersFallback = picked.length > 0 ? picked : null;
      }

      const marketingTeams = (teamsRaw ?? [])
        .filter((t) => t.department === 'MARKETING')
        // Skip auto-seeded default teams that nobody has staffed yet: a team with
        // no members AND no supervisor is just noise on the overview. Teams that
        // have a supervisor (but no MBs yet) still show so the lead isn't hidden.
        .filter((t) => t.members.length > 0)
        .map((t) => {
          const supervisors = t.members.filter((m) => m.isSupervisor);
          return {
            id: t.id,
            name: t.name?.trim() || 'Unnamed team',
            branchId: t.branchId,
            supervisorNames: supervisors.map((s) => s.name).filter(Boolean),
            memberIds: t.members.map((m) => m.userId),
          };
        });

      return {
        balances,
        fundingSummary,
        leaderboard,
        profitabilityConfig,
        usersFallback,
        cartOrdersCounts,
        marketingTeams,
      };
    }),

  /**
   * Single-request bundle for the `/admin/marketing/ad-spend` page picklists.
   *
   * Replaces 3 parallel calls in the loader's `adSpendPicklists` deferred
   * promise: `marketing.adSpendStatusCounts`, `marketing.listCampaigns`, and
   * `users.list[MEDIA_BUYER]` (only fetched for non-MB viewers). Page itself is
   * gated by `marketing.read`; we mirror that here.
   */
  otherExpensesSummary: permissionProcedure('marketing.read')
    .input(
      z.object({
        mediaBuyerId: z.string().uuid().optional(),
        startDate: z.string().date().optional(),
        endDate: z.string().date().optional(),
      }).optional(),
    )
    .query(async ({ input, ctx }) => {
      // Same viewer scope as listAdSpend: MB = self, supervisor = self + team.
      const scoped = await scopeAdSpendForViewer(ctx, {
        mediaBuyerId: input?.mediaBuyerId,
        mediaBuyerIds: undefined as string[] | undefined,
      });
      return getMarketingService().getOtherExpensesSummary(
        {
          mediaBuyerId: scoped.mediaBuyerId,
          mediaBuyerIds: scoped.mediaBuyerIds,
          startDate: input?.startDate,
          endDate: input?.endDate,
        },
        ctx.currentBranchId,
        ctx.effectiveBranchIds,
      );
    }),

  adSpendComplianceGaps: permissionProcedure('marketing.read')
    .input(
      z.object({
        days: z.number().int().min(1).max(90).default(30),
      }).optional(),
    )
    .query(async ({ input, ctx }) => {
      // MB → self only; supervisor → team; admin/HoM → all
      let restrictMediaBuyerIds: string[] | undefined;
      if (seesFullMarketingTeamSurfaces(ctx.user)) {
        // admin / HoM — no restriction
      } else if (ctx.user.isMarketingTeamSupervisorOnActiveBranch === true) {
        const viewer = await resolveMarketingTeamViewerScope(ctx);
        restrictMediaBuyerIds = viewer.restrictMediaBuyerIds;
      } else {
        // Plain MB — scope to self
        restrictMediaBuyerIds = [ctx.user.id];
      }
      return getMarketingService().getAdSpendComplianceGaps(
        input?.days ?? 30,
        ctx.currentBranchId,
        ctx.effectiveBranchIds,
        restrictMediaBuyerIds,
      );
    }),

  /**
   * Lightweight self-check for the current Media Buyer's ad spend backlog.
   * Called on every admin page load (deferred) to gate the blocking modal.
   * Returns early with no backlog for non-MB roles or when strict mode is off.
   */
  myAdSpendBacklog: authedProcedure
    .query(async ({ ctx }) => {
      // Non-MBs are never blocked
      if (ctx.user.role !== 'MEDIA_BUYER') {
        return { missingDates: [] as string[], isBlocked: false };
      }

      // Check the system toggle — default true (null = never configured = enabled)
      const setting = await getSettingsService().get('STRICT_AD_SPEND_MODE', ctx.activeGroupId);
      const enabled = setting ? setting['enabled'] !== false : true;
      if (!enabled) {
        return { missingDates: [] as string[], isBlocked: false };
      }

      return getMarketingService().getMyAdSpendBacklog(ctx.user.id);
    }),

  adSpendPagePicklistsBundle: permissionProcedure('marketing.read')
    .input(
      z.object({
        // Same shape as adSpendStatusCounts (subset — no date.date enum so we accept
        // ISO and yyyy-mm-dd both)
        mediaBuyerId: z.string().uuid().optional(),
        startDate: z.string().date().optional(),
        endDate: z.string().date().optional(),
        search: z.string().trim().max(200).optional(),
        productId: z.string().uuid().optional(),
        campaignId: z.string().uuid().optional(),
        // Ad Spend vs Others tab: without these the counts mixed both tabs.
        category: expenseCategorySchema.optional(),
        excludeCategory: expenseCategorySchema.optional(),
        // The campaigns dropdown — non-paginated for the picker.
        campaignsLimit: z.number().int().min(1).max(500).optional().default(20),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = ctx.currentBranchId;
      const isMediaBuyer = ctx.user.role === 'MEDIA_BUYER';
      const isMarketingSupervisor =
        isMediaBuyer && ctx.user.isMarketingTeamSupervisorOnActiveBranch === true;
      const callerPerms = ctx.user.permissions ?? [];
      const canSeeBuyerPicklist =
        (!isMediaBuyer && (isAdminLevel(ctx.user) || callerPerms.includes('users.read'))) ||
        isMarketingSupervisor;

      // Auto-pin to self ONLY for rank-and-file MBs. Supervisors fall through
      // so `applyMarketingSupervisorScope` can broaden to their team.
      const pinToSelf = isMediaBuyer && !isMarketingSupervisor;
      let adSpendCountsScope: typeof input & { mediaBuyerId?: string; mediaBuyerIds?: string[] } = {
        ...input,
        ...(pinToSelf ? { mediaBuyerId: ctx.user.id } : {}),
      };
      let campaignsScope: { mediaBuyerId?: string; mediaBuyerIds?: string[]; page: number; limit: number } = {
        page: 1,
        limit: input.campaignsLimit,
        ...(pinToSelf ? { mediaBuyerId: ctx.user.id } : {}),
      };
      // Same scope as listAdSpend, so the status strip matches the table.
      adSpendCountsScope = await scopeAdSpendForViewer(ctx, adSpendCountsScope);
      campaignsScope = await scopeAdSpendForViewer(ctx, campaignsScope);

      const supervisorBuyerIds =
        isMarketingSupervisor && campaignsScope.mediaBuyerIds && campaignsScope.mediaBuyerIds.length > 0
          ? campaignsScope.mediaBuyerIds
          : null;

      const [adSpendStatusCounts, campaigns, buyersResult, teamsRaw] = await Promise.all([
        getMarketingService().adSpendStatusCounts(adSpendCountsScope, branchId, ctx.effectiveBranchIds),
        // Forms are global — never branch-scoped (but company-group-scoped via effectiveBranchIds).
        getMarketingService().listCampaigns(campaignsScope, null, { enrichProductIds: false, effectiveBranchIds: ctx.effectiveBranchIds }),
        canSeeBuyerPicklist
          ? supervisorBuyerIds
            ? getUsersService()
                .listByIds(supervisorBuyerIds)
                .then((rows) => ({ users: rows, total: rows.length }))
            : getUsersService().list(
                {
                  page: 1,
                  limit: 100,
                  role: 'MEDIA_BUYER',
                  status: 'ACTIVE',
                  sortBy: 'createdAt',
                  sortOrder: 'desc',
                  includeBranchMemberships: false,
                },
                ctx.user,
                branchId,
                ctx.effectiveBranchIds,
              )
          : Promise.resolve(null),
        // Marketing teams for the team filter (HoM / admin / supervisor only).
        branchId && !isMediaBuyer
          ? getBranchTeamsService().listTeamsWithMembers(branchId, { includeLeavers: true }).catch(() => [])
          : Promise.resolve([]),
      ]);

      const canApproveAdSpend =
        isAdminLevel(ctx.user) ||
        callerPerms.includes('marketing.adSpend.approve') ||
        ctx.user.isMarketingTeamSupervisorOnActiveBranch === true;

      // Marketing teams with their MB member IDs — drives the Team filter dropdown.
      const marketingTeams = (teamsRaw ?? [])
        .filter((t) => t.department === 'MARKETING')
        .map((t) => ({
          id: t.id,
          name: t.name ?? 'Unnamed team',
          memberIds: t.members.map((m) => m.userId),
        }));

      // The branch-scoped users.list may miss MBs who were removed from the
      // branch but still have ad-spend records (or daily-flow rows with
      // campaignId=NULL). Merge any extra MB IDs actually present in ad_spend_logs
      // so the filter dropdown always lets you reach every row in the list.
      let mediaBuyersForFilter = buyersResult
        ? (buyersResult.users ?? []).map((u) => ({ id: u.id, name: u.name }))
        : [];

      if (canSeeBuyerPicklist && !supervisorBuyerIds) {
        const knownIds = new Set(mediaBuyersForFilter.map((b) => b.id));
        const extraBuyerIds = await getMarketingService().distinctAdSpendMediaBuyerIds(branchId, ctx.effectiveBranchIds);
        const missingIds = extraBuyerIds.filter((id) => !knownIds.has(id));
        if (missingIds.length > 0) {
          const extraUsers = await getUsersService().listByIds(missingIds);
          mediaBuyersForFilter = [
            ...mediaBuyersForFilter,
            ...extraUsers.map((u) => ({ id: u.id, name: u.name })),
          ];
        }
      }

      return {
        adSpendStatusCounts,
        campaigns: campaigns.campaigns ?? [],
        mediaBuyersForFilter,
        marketingTeams,
        canApproveAdSpend,
      };
    }),

  /**
   * Single-request bundle for `/admin/finance/disbursements`.
   *
   * Replaces 6 parallel loader calls — `marketing.listFunding`,
   * `marketing.listFundingBalances`, `marketing.fundingSummary`,
   * `marketing.listFundingRequests`, `marketing.fundingRequestStatusCounts`, and
   * `users.list` — with one HTTP request. Same fan-out runs server-side.
   *
   * Permission gate matches the page (`finance.disburse`).
   */
  disbursementsPageBundle: permissionProcedure('finance.disburse')
    .input(
      z.object({
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(LIST_PAGE_LIMIT_MAX).default(20),
        startDate: dateOrDateTimeOptional,
        endDate: dateOrDateTimeOptional,
        status: z.enum(['SENT', 'COMPLETED', 'DISPUTED']).optional(),
        receiverId: z.string().uuid().optional(),
        search: z.string().trim().max(200).optional(),
        requestsPage: z.number().int().min(1).default(1),
        requestsLimit: z.number().int().min(1).max(LIST_PAGE_LIMIT_MAX).default(20),
        usersLimit: z.number().int().min(1).max(500).default(200),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = ctx.currentBranchId;

      const listFundingInput = {
        page: input.page,
        limit: input.limit,
        receiverRole: 'HEAD_OF_MARKETING' as const,
        // Finance Disbursements = Finance→HoM only. Peer transfers (MB↔MB, MB→HoM)
        // write a marketing_funding row too, but they belong on the Marketing Funding
        // page, not here — exclude them even when the receiver is a Head of Marketing.
        excludePeerTransfers: true,
        ...(input.startDate && { startDate: input.startDate }),
        ...(input.endDate && { endDate: input.endDate }),
        ...(input.status && { status: input.status }),
        ...(input.receiverId && { receiverId: input.receiverId }),
        ...(input.search && { search: input.search }),
      };

      // Mirror the standalone `listFundingRequests`/`fundingRequestStatusCounts`
      // scoping for non-company-wide callers (target = caller). Finance / Admin
      // are company-wide and see every pending HoM disbursement request on this
      // page — they are the disbursers, not the targets.
      //
      // `requesterRole: 'HEAD_OF_MARKETING'` is the key scope for this page:
      // Finance disburses to Heads of Marketing only — Media Buyer funding
      // requests are the HoM's to manage, not Finance's, so they must not
      // appear on the Disbursements pending tab or in its status counts.
      const seesAllRequests = isAdminLevel(ctx.user) || hasFinanceAccess(ctx.user);
      const requestsInput = {
        page: input.requestsPage,
        limit: input.requestsLimit,
        requesterRole: 'HEAD_OF_MARKETING' as const,
        ...(seesAllRequests ? {} : { targetUserId: ctx.user.id }),
      };

      // Pre-fetch HoM IDs so we can scope the summary to Finance→HoM transfers only.
      // Two balance fetches: all-time for actual Balance column, date-filtered for Received/Spent/Distributed.
      const hasDateFilter = !!(input.startDate || input.endDate);
      const [homBalancesAllTime, homBalancesFiltered] = await Promise.all([
        getMarketingService().listFundingBalances(ctx.user, branchId, undefined, ctx.effectiveBranchIds),
        hasDateFilter
          ? getMarketingService().listFundingBalances(ctx.user, branchId, { startDate: input.startDate, endDate: input.endDate }, ctx.effectiveBranchIds)
          : null,
      ]);
      // Merge: use all-time balance, date-filtered received/spent/distributed
      const allTimeById = new Map(homBalancesAllTime.map((b) => [b.userId, b]));
      const homBalances = homBalancesFiltered
        ? homBalancesFiltered.map((b) => ({
            ...b,
            balance: allTimeById.get(b.userId)?.balance ?? b.balance,
          }))
        : homBalancesAllTime;
      const homUserIds = homBalancesAllTime
        .filter((b) => b.role === 'HEAD_OF_MARKETING')
        .map((b) => b.userId);

      const [funding, summary, requests, requestsCounts, users] =
        await Promise.all([
          getMarketingService().listFunding(listFundingInput, branchId, ctx.effectiveBranchIds),
          getMarketingService().getFundingSummary(branchId, {
            restrictToReceiverIds: homUserIds,
            excludePeerTransfers: true,
            ...(input.startDate && { startDate: input.startDate }),
            ...(input.endDate && { endDate: input.endDate }),
          }, ctx.effectiveBranchIds),
          getMarketingService().listFundingRequests(requestsInput, branchId, ctx.effectiveBranchIds),
          getMarketingService().fundingRequestStatusCounts(
            {
              requesterRole: 'HEAD_OF_MARKETING',
              ...(seesAllRequests ? {} : { targetUserId: ctx.user.id }),
            },
            ctx.user,
            branchId,
            ctx.effectiveBranchIds,
          ),
          // Requesters list — id + name + role only.
          getUsersService().list(
            {
              page: 1,
              limit: input.usersLimit,
              excludeLeavers: true,
              sortBy: 'createdAt',
              sortOrder: 'desc',
              includeBranchMemberships: false,
            },
            ctx.user,
            branchId,
            ctx.effectiveBranchIds,
          ),
        ]);
      const balances = homBalances;

      return {
        funding,
        balances,
        summary,
        requests,
        requestsCounts,
        users: (users.users ?? []).map((u) => ({
          id: u.id,
          name: u.name,
          email: (u as { email?: string }).email ?? '',
          role: u.role,
        })),
      };
    }),

  /**
   * Single-request bundle for `/admin/marketing/funding`.
   *
   * Replaces up to 14 parallel HTTP round-trips — direction summary, status
   * counts (incoming + outgoing + my-requests + mb-requests), funding ledger
   * (received + distributing transfers + requests), funding balance,
   * balances list, users picklist, branches list, request recipients — with
   * a single request. All fan-out runs server-side via `Promise.all`.
   *
   * Replicates the conditional fetch logic from
   * `apps/web/app/routes/admin.marketing.funding/route.tsx` so empty slices
   * stay empty (no wasted DB hits) and admin-only slices only run for
   * `isFundingAdmin` callers.
   */
  fundingPageBundle: permissionProcedure('marketing.read')
    .input(
      z.object({
        section: z.enum(['received', 'distributing']).default('distributing'),
        entryType: z.enum(['all', 'transfer', 'request']).default('all'),
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(LIST_PAGE_LIMIT_MAX).default(20),
        mergedFetchLimit: z.number().int().min(1).max(LIST_PAGE_LIMIT_MAX).default(100),
        startDate: z.string().date().optional(),
        endDate: z.string().date().optional(),
        status: z.enum(['SENT', 'COMPLETED', 'DISPUTED']).optional(),
        requestStatus: z.enum(['PENDING', 'APPROVED', 'REJECTED']).optional(),
        search: z.string().trim().min(1).max(200).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const branchId = ctx.currentBranchId;
      const role = ctx.user.role;
      const isMediaBuyer = role === 'MEDIA_BUYER';
      // When branchId is null (All Branches), fall back to the user's first branch
      // for the supervisor check so they still see admin funding surfaces.
      const supervisorFallbackBranchId = branchId ?? (ctx.user.branchIds?.[0] ?? null);
      let isMarketingSupervisor = false;
      if (isMediaBuyer && ctx.user.isTeamSupervisor && supervisorFallbackBranchId) {
        isMarketingSupervisor = await getBranchTeamsService().isMarketingSupervisorOnBranch(ctx.user.id, supervisorFallbackBranchId);
      }
      const isFundingAdmin =
        isAdminLevel(ctx.user) ||
        role === 'HEAD_OF_MARKETING' ||
        role === 'FINANCE_OFFICER' ||
        isMarketingSupervisor;
      const canDistribute = !isMediaBuyer || isMarketingSupervisor;
      const canRequestFunding =
        role === 'MEDIA_BUYER' || role === 'HEAD_OF_MARKETING' || isMarketingSupervisor;
      const showFundingBalance =
        role === 'MEDIA_BUYER' || role === 'HEAD_OF_MARKETING' || isMarketingSupervisor;

      // Same skip logic as the loader: if `entryStatus` is request-only
      // (PENDING/APPROVED/REJECTED), the transfer ledger pull is wasted; same in
      // reverse for transfer-only statuses.
      const skipTransfersForStatus =
        input.entryType !== 'transfer' && !!input.requestStatus && !input.status;
      const skipRequestsForStatus =
        input.entryType !== 'request' && !!input.status && !input.requestStatus;

      const dateRange = {
        ...(input.startDate && { startDate: input.startDate }),
        ...(input.endDate && { endDate: input.endDate }),
      };
      const transferPage = input.entryType === 'transfer' ? input.page : 1;
      const transferLimit = input.entryType === 'transfer' ? input.limit : input.mergedFetchLimit;
      const requestPage = input.entryType === 'request' ? input.page : 1;
      const requestLimit = input.entryType === 'request' ? input.limit : input.mergedFetchLimit;

      type ListFundingArgs = ListFundingInput;
      type ListFundingRequestsArgs = ListFundingRequestsInput;

      // Build per-section fetch promises. The same MarketingService.listFunding
      // backs both received (receiverId) and distributing (senderId) paths.
      const buildTransferInput = (mode: 'received' | 'distributing'): ListFundingArgs | null => {
        if (input.section !== mode) return null;
        if (input.entryType === 'request' || skipTransfersForStatus) return null;
        return {
          page: transferPage,
          limit: transferLimit,
          ...(mode === 'received'
            ? { receiverId: ctx.user.id }
            : { senderId: ctx.user.id }),
          ...dateRange,
          ...(input.status && { status: input.status }),
          ...(input.search && { search: input.search }),
        };
      };
      const buildRequestInput = (mode: 'received' | 'distributing'): ListFundingRequestsArgs | null => {
        if (input.section !== mode) return null;
        if (input.entryType === 'transfer' || skipRequestsForStatus) return null;
        return {
          page: requestPage,
          limit: requestLimit,
          ...(mode === 'received'
            ? { requesterId: ctx.user.id }
            : {
                excludeSelfAsRequester: true,
                callerId: ctx.user.id,
                // Supervisors only see requests targeted at them (their team MBs),
                // not every request in the branch.
                ...(isMarketingSupervisor && { targetUserId: ctx.user.id }),
              }),
          ...dateRange,
          ...(input.requestStatus && { status: input.requestStatus }),
          ...(input.search && { search: input.search }),
        };
      };

      const receivedTransferInput = buildTransferInput('received');
      const receivedRequestInput = buildRequestInput('received');
      const distributingTransferInput = buildTransferInput('distributing');
      const distributingRequestInput = buildRequestInput('distributing');

      // Run all 14 calls in parallel server-side. Branch list + funding balance
      // are scoped by user; counts always run; ledger calls are conditional.
      const [
        directionSummary,
        usersResult,
        balancesList,
        fundingBalance,
        allTimeBalance,
        branches,
        fundingRequestRecipients,
        incomingCounts,
        myRequestsCounts,
        outgoingCounts,
        mbRequestsCounts,
        receivedTransfers,
        receivedRequests,
        distributingTransfers,
        distributingRequests,
      ] = await Promise.all([
        // Admin-class users see org-wide totals; HoM/MB/supervisor see personal direction stats
        isFundingAdmin && isAdminLevel(ctx.user)
          ? getMarketingService().fundingByDirectionSummaryOrgWide(dateRange, ctx.effectiveBranchIds)
          : getMarketingService().fundingByDirectionSummary(ctx.user.id, dateRange, ctx.effectiveBranchIds),
        isFundingAdmin
          ? (async () => {
              // Supervisors see only their team members as funding recipients
              if (isMarketingSupervisor) {
                const scope = await getBranchTeamsService().listSupervisorScopeIds(ctx.user.id, supervisorFallbackBranchId!);
                const teamMemberIds = scope.marketingUserIds.filter((id) => id !== ctx.user.id);
                if (teamMemberIds.length === 0) return null;
                return getUsersService().list(
                  { page: 1, limit: 200, sortBy: 'createdAt' as const, sortOrder: 'desc' as const, excludeLeavers: true, includeBranchMemberships: false, userIds: teamMemberIds },
                  ctx.user,
                  branchId,
                  ctx.effectiveBranchIds,
                );
              }
              return getUsersService().list(
                { page: 1, limit: 200, sortBy: 'createdAt' as const, sortOrder: 'desc' as const, excludeLeavers: true, includeBranchMemberships: false },
                ctx.user,
                branchId,
                ctx.effectiveBranchIds,
              );
            })()
          : Promise.resolve(null),
        isFundingAdmin
          ? (async () => {
              // Supervisors only see their team's balances, not all branch MBs.
              let restrictToUserIds: string[] | undefined;
              if (isMarketingSupervisor && supervisorFallbackBranchId) {
                const scope = await getBranchTeamsService().listSupervisorScopeIds(ctx.user.id, supervisorFallbackBranchId);
                if (scope.marketingUserIds.length > 0) {
                  restrictToUserIds = scope.marketingUserIds;
                  if (!restrictToUserIds.includes(ctx.user.id)) restrictToUserIds.push(ctx.user.id);
                }
              }
              // Recipient balances table: Received/Spent columns reflect the date
              // filter, but the Balance column must always be all-time (true running
              // balance). When date-filtered, fetch both and merge below so only the
              // Balance column stays all-time.
              const hasBalancesDateFilter = !!(dateRange.startDate || dateRange.endDate);
              const [dateScoped, allTime] = await Promise.all([
                getMarketingService().listFundingBalances(
                  ctx.user,
                  branchId,
                  { restrictToUserIds, ...dateRange },
                  ctx.effectiveBranchIds,
                ),
                hasBalancesDateFilter
                  ? getMarketingService().listFundingBalances(ctx.user, branchId, { restrictToUserIds }, ctx.effectiveBranchIds)
                  : null,
              ]);
              if (!allTime) return dateScoped;
              const allTimeById = new Map(allTime.map((b) => [b.userId, b]));
              return dateScoped.map((b) => ({
                ...b,
                balance: allTimeById.get(b.userId)?.balance ?? b.balance,
              }));
            })().catch(() => null)
          : Promise.resolve(null),
        showFundingBalance
          ? getMarketingService().getFundingBalance(ctx.user.id, branchId, ctx.effectiveBranchIds, dateRange)
          : Promise.resolve(null),
        // Current balance is always all-time so it reflects the true running balance
        // even when the page is date-filtered.
        showFundingBalance && (dateRange.startDate || dateRange.endDate)
          ? getMarketingService().getFundingBalance(ctx.user.id, branchId, ctx.effectiveBranchIds)
          : Promise.resolve(null),
        ctx.currentBranchId
          ? listBranchesForUser(ctx.user).catch(() => [] as Array<{ id: string; name: string }>)
          : Promise.resolve([] as Array<{ id: string; name: string }>),
        canRequestFunding
          ? getMarketingService()
              .listFundingRequestRecipients(
                role as 'MEDIA_BUYER' | 'HEAD_OF_MARKETING',
                branchId,
                ctx.user.id,
              )
              .catch(() => [] as Array<unknown>)
          : Promise.resolve([] as Array<unknown>),
        getMarketingService().fundingStatusCounts(
          { receiverId: ctx.user.id, ...dateRange },
          branchId,
          ctx.effectiveBranchIds,
        ),
        getMarketingService().fundingRequestStatusCounts(
          { requesterId: ctx.user.id, ...dateRange },
          ctx.user,
          branchId,
          ctx.effectiveBranchIds,
        ),
        canDistribute
          ? getMarketingService().fundingStatusCounts(
              { senderId: ctx.user.id, ...dateRange },
              branchId,
              ctx.effectiveBranchIds,
            )
          : Promise.resolve(null),
        canDistribute
          ? getMarketingService().fundingRequestStatusCounts(
              {
                excludeSelfAsRequester: true,
                // Supervisors: only count requests targeted at them (their team).
                ...(isMarketingSupervisor && { targetUserId: ctx.user.id }),
                ...dateRange,
              },
              ctx.user,
              branchId,
              ctx.effectiveBranchIds,
            )
          : Promise.resolve(null),
        receivedTransferInput
          ? getMarketingService().listFunding(receivedTransferInput, branchId, ctx.effectiveBranchIds)
          : Promise.resolve(null),
        receivedRequestInput
          ? getMarketingService().listFundingRequests(receivedRequestInput, branchId, ctx.effectiveBranchIds)
          : Promise.resolve(null),
        distributingTransferInput
          ? getMarketingService().listFunding(distributingTransferInput, branchId, ctx.effectiveBranchIds)
          : Promise.resolve(null),
        distributingRequestInput
          ? getMarketingService().listFundingRequests(distributingRequestInput, branchId, ctx.effectiveBranchIds)
          : Promise.resolve(null),
      ]);

      return {
        directionSummary,
        users: usersResult
          ? (usersResult.users ?? []).map((u) => ({
              id: u.id,
              name: u.name,
              email: (u as { email?: string }).email ?? '',
              role: u.role,
            }))
          : [],
        balancesList,
        fundingBalance,
        // When date-filtered, allTimeBalance carries the true running balance;
        // when no date filter, fundingBalance is already all-time so this is null.
        allTimeBalance: allTimeBalance ?? undefined,
        branches,
        fundingRequestRecipients,
        incomingCounts,
        myRequestsCounts,
        outgoingCounts,
        mbRequestsCounts,
        receivedTransfers,
        receivedRequests,
        distributingTransfers,
        distributingRequests,
        // Surface the resolved flags so the loader doesn't re-derive them.
        flags: {
          isMediaBuyer,
          isFundingAdmin,
          canDistribute,
          canRequestFunding,
          showFundingBalance,
        },
      };
    }),

  // ── Cross-Funnel Attempts (per-MB visibility) ───
  /**
   * List cross-funnel attempts the caller is allowed to see.
   * Strictly per-MB visibility — Media Buyers see their own; HoM sees their branch;
   * admin-class sees all. CS / non-marketing roles get an empty list.
   */
  listMyCrossFunnelAttempts: authedProcedure
    .input(
      z.object({
        startDate: z.string().date().optional(),
        endDate: z.string().date().optional(),
        productId: z.string().uuid().optional(),
        campaignId: z.string().uuid().optional(),
        mediaBuyerId: z.string().uuid().optional(),
        search: z.string().max(200).optional(),
        duplicateType: z.enum(['resubmission', 'same-mb', 'cross-funnel']).optional(),
        page: z.number().int().min(1).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const res = await getMarketingService().listMyCrossFunnelAttempts(
        ctx.user,
        input,
        ctx.currentBranchId,
        ctx.effectiveBranchIds,
        ctx.activeGroupId,
      );
      // Lead Fortress: same phone rule as Marketing Orders (applyViewerPhoneDisplay).
      // The raw original-order phone never leaves the API; `customerPhoneDisplay`
      // is the full number only where this viewer may see it.
      const shown = await getOrdersService().applyViewerPhoneDisplay(
        res.rows.map((r) => ({
          id: r.id,
          customerPhone: r.originalOrderPhone,
          customerPhoneDisplay: '',
          branchId: r.originalOrderBranchId ?? null,
          currencyCode: r.originalOrderCurrency ?? null,
        })),
        ctx.user,
      );
      return {
        ...res,
        rows: res.rows.map(({ originalOrderPhone: _raw, originalOrderBranchId: _b, ...r }, i) => ({
          ...r,
          customerPhone: null,
          originalOrderPhone: null,
          customerPhoneDisplay: shown[i]?.customerPhoneDisplay ?? '',
        })),
      };
    }),

  /**
   * Aggregate stats (count, unique customers, per-product breakdown) for the
   * caller's cross-funnel attempts view. Used by the marketing dashboard.
   */
  crossFunnelStats: authedProcedure
    .input(
      z.object({
        startDate: dateOrDateTimeOptional,
        endDate: dateOrDateTimeOptional,
      }),
    )
    .query(async ({ input, ctx }) => {
      return getMarketingService().crossFunnelStats(
        ctx.user,
        input,
        ctx.currentBranchId,
        ctx.effectiveBranchIds,
        ctx.activeGroupId,
      );
    }),

  // ── Public Endpoint (Edge Worker) ──────────────
  /**
   * Public campaign config for the Edge Worker form rendering.
   * No auth required — called by Cloudflare Edge Worker to load
   * campaign details, products, and form config for the sales form.
   */
  getPublic: publicProcedure
    .input(z.object({ campaignId: z.string().uuid() }))
    .query(async ({ input }) => {
      return getMarketingService().getPublicCampaign(input.campaignId);
    }),

  /**
   * Form Analytics ingestion — form-landing + dwell telemetry from the edge form.
   *
   * Called (fire-and-forget) by the edge worker's /track-view beacon. Uses
   * publicProcedure to MATCH cart.save (the proven intake-write path) — the worker's
   * forward does not carry X-Edge-Api-Key, so edgeProcedure would 401 every view when
   * EDGE_API_KEY is set on prod. This is anonymous telemetry (a random session id, no
   * PII), so a public write is appropriate and consistent with cart.save. Input is
   * deliberately lenient and the body ALWAYS resolves to { ok: true } — a landing/dwell
   * that fails to record must never surface an error to the worker, which sits on the
   * frozen revenue surface. Two shapes: landing (campaignId, no dwellMs) and leave
   * (sessionId + dwellMs).
   */
  trackView: publicProcedure
    .input(formViewBeaconSchema)
    .mutation(async ({ input, ctx }) => {
      await recordFormViewBeacon(getMarketingService(), input, ctx.req.headers);
      return { ok: true as const };
    }),

  /**
   * Form failures report: public-form submits that did not go through.
   * Admin-level and full-team marketing viewers only (HoM); scoped by
   * branch + company like Form Analytics.
   */
  submitFailures: authedProcedure
    .input(z.object({ startDate: dateOrDateTimeOptional, endDate: dateOrDateTimeOptional }))
    .query(async ({ input, ctx }) => {
      // Same rule as the web loader: admin-level, HoM, or marketing.teamOverview
      // in either its alias or canonical form (snapshots store canonical codes).
      const teamOverview = canonicalPermissionCode('marketing.teamOverview');
      const hasTeamOverview = (ctx.user.permissions ?? []).some((p) => canonicalPermissionCode(p) === teamOverview);
      if (!seesFullMarketingTeamSurfaces(ctx.user) && !hasTeamOverview) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Missing marketing analytics access.' });
      }
      return getMarketingService().getSubmitFailures(input, ctx.currentBranchId, ctx.effectiveBranchIds);
    }),

  /**
   * Submit-attempt beacon from the edge worker (/track-submit): a public-form
   * submit that did not go through. Telemetry only, never fails the caller.
   */
  // publicProcedure, same as trackView and cart.save: the prod worker's forward
  // does not carry an X-Edge-Api-Key the API accepts, so edgeProcedure 401'd
  // every beacon and form_submit_attempts recorded nothing after 2026-10-07.
  // Telemetry only (no PII, never intake); a fake row can only add noise to the
  // Form failures report, the same exposure trackView already accepts.
  trackSubmitAttempt: publicProcedure
    .input(
      z.object({
        campaignId: z.string().uuid(),
        outcome: z.enum(['BROWSER_BLOCKED', 'FORM_BLOCKED', 'SERVER_REJECTED']),
        reason: z.string().max(200).optional(),
        sessionId: z.string().min(1).max(128).optional(),
        deploymentType: z.string().max(32).optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      try {
        const headers = ctx.req.headers;
        const headerStr = (v: string | string[] | undefined): string | null =>
          Array.isArray(v) ? (v[0] ?? null) : (v ?? null);
        await getMarketingService().recordSubmitAttempt({
          ...input,
          userAgent: headerStr(headers['user-agent']),
          country: headerStr(headers['cf-ipcountry']),
        });
      } catch {
        // Telemetry must never fail the caller.
      }
      return { ok: true as const };
    }),

  // ── MB Fund Transfers ─────────────────────────────────────────────────

  createMbFundTransfer: authedProcedure
    .input(createMbFundTransferSchema)
    .mutation(async ({ input, ctx }) => {
      return getMarketingService().createMbFundTransfer(input, ctx.user, ctx.currentBranchId, ctx.effectiveBranchIds);
    }),

  approveMbFundTransfer: authedProcedure
    .input(approveMbFundTransferSchema)
    .mutation(async ({ input, ctx }) => {
      return getMarketingService().approveMbFundTransfer(input.transferId, ctx.user, ctx.currentBranchId, ctx.effectiveBranchIds);
    }),

  rejectMbFundTransfer: authedProcedure
    .input(rejectMbFundTransferSchema)
    .mutation(async ({ input, ctx }) => {
      return getMarketingService().rejectMbFundTransfer(input.transferId, input.rejectionReason, ctx.user);
    }),

  acceptMbFundTransfer: authedProcedure
    .input(acceptMbFundTransferSchema)
    .mutation(async ({ input, ctx }) => {
      return getMarketingService().acceptMbFundTransfer(input.transferId, ctx.user, ctx.currentBranchId, ctx.effectiveBranchIds);
    }),

  listMbFundTransfers: authedProcedure
    .input(listMbFundTransfersSchema)
    .query(async ({ input, ctx }) => {
      // Branch-wide view: approvers (HoM, admins, funding.approve) and Finance
      // (read-only). Anyone else, e.g. CS or Logistics, only sees transfers
      // they are a party to, the same self scope a Media Buyer gets.
      const seesBranchTransfers =
        isAdminLevel(ctx.user) ||
        ctx.user.role === 'HEAD_OF_MARKETING' ||
        (ctx.user.permissions ?? []).includes('marketing.funding.approve') ||
        hasFinanceAccess(ctx.user);
      const scopeRole = ctx.user.role === 'MEDIA_BUYER' || !seesBranchTransfers ? 'MEDIA_BUYER' : ctx.user.role;
      const supervisedTeamIds =
        input.direction === 'pending_approval' && ctx.user.role === 'MEDIA_BUYER'
          ? await getBranchTeamsService().listMarketingSuperviseeIdsAnywhere(ctx.user.id)
          : undefined;
      return getMarketingService().listMbFundTransfers(
        input,
        ctx.user.id,
        scopeRole,
        ctx.currentBranchId,
        ctx.effectiveBranchIds,
        supervisedTeamIds,
      );
    }),

  /** Recipients for the peer transfer selector (branch members, or company marketers for Heads of Marketing and supervisors). */
  listBranchMembersForTransfer: authedProcedure
    .query(async ({ ctx }) => {
      // Heads of Marketing and team supervisors send to any marketer in their
      // company, any branch (same rule as createMbFundTransfer).
      if (
        ctx.user.role === 'HEAD_OF_MARKETING' ||
        (ctx.user.role === 'MEDIA_BUYER' &&
          (await getBranchTeamsService().isMarketingTeamSupervisorAnywhere(ctx.user.id)))
      ) {
        return getMarketingService().listCompanyMarketersForTransfer(ctx.user.id);
      }
      if (!ctx.currentBranchId) return [];
      return getMarketingService().listBranchMembersForTransfer(ctx.currentBranchId);
    }),
});
