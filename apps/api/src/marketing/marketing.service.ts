import { Injectable, Inject, Logger } from '@nestjs/common';
import { TRPCError } from '@trpc/server';
import {
  asc,
  eq,
  ne,
  and,
  desc,
  gte,
  lte,
  gt,
  lt,
  count,
  sum,
  inArray,
  or,
  ilike,
  getTableColumns,
  isNull,
  isNotNull,
  sql,
  exists,
  type AnyColumn,
  type SQL,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { db as schema, canonicalPermissionCode, regionsForCountry } from '@yannis/shared';
import { uuidv7 } from 'uuidv7';
import type {
  CreateFundingInput,
  VerifyFundingInput,
  ReverseFundingInput,
  ListFundingDisputesInput,
  ListFundingInput,
  FundingStatusCountsInput,
  FundingRequestStatusCountsInput,
  CreateAdSpendInput,
  CreateAdSpendBatchInput,
  ListAdSpendInput,
  ListAdSpendGroupedInput,
  AdSpendStatusCountsInput,
  PreviewAdSpendIntervalInput,
  CampaignOrderTotalForBatchInput,
  UpdateAdSpendInput,
  LogDailyAdSpendInput,
  CreateOfferTemplateInput,
  UpdateOfferTemplateInput,
  ListOfferTemplatesInput,
  CreateOfferGroupInput,
  UpdateOfferGroupInput,
  ListOfferGroupsInput,
  ClearLegacyOfferTemplatesInput,
  CreateCampaignInput,
  UpdateCampaignInput,
  ListCampaignsInput,
} from '@yannis/shared';
import { DRIZZLE } from '../database/database.module';
import { EventsService } from '../events/events.service';
import { NotificationsService } from '../notifications/notifications.service';
import { withActor } from '../common/db/with-actor';
import { branchScopeCondition } from '../common/db/branch-scope-condition';
import {
  baseToCurrency,
  buildFxRateLookup,
  convertRevenueToBase,
  revenueInCurrency,
  type FxRateLookup,
  type RevenueSlice,
} from './revenue-fx';
import { adSpendBranchScopeCondition } from './ad-spend-branch-scope';
import { campaignCurrencyCodeSql } from '../common/db/campaign-currency';
import { countryScopeCondition } from '../common/db/country-scope-condition';
import { nigeriaDayStart, nigeriaDayEnd, nigeriaCarryOverMonthStart } from '../common/utils/date-range';
import { trimmedSearchLooksLikeUuid } from '../common/utils/uuid-search';
import { BranchTeamsService } from '../branches/branch-teams.service';
import { SettingsService } from '../settings/settings.service';
import { GeneralLedgerService } from '../finance/general-ledger.service';
import { runGlPostWithFinanceAlert } from '../finance/gl-posting-notify';
import {
  emptyExtraTerms,
  extraNet,
  loadFundingExtraTerms,
  loadFundingExtraTermsForUser,
  userCompanyIds,
  type FundingExtraTerms,
} from './funding-balance-terms';
import { FundingRefundsService } from './funding-refunds.service';

import { FundingReconciliationService } from './funding-reconciliation.service';
import type { SessionUser } from '../common/decorators/current-user.decorator';
import { isAdminLevel, canViewAllBranches } from '../common/authz';
import {
  canEditBasePrice,
  mergeScopedPrices,
  mergeScopedItemPrices,
  offerGroupItemKey,
} from '../common/authz/offer-currency-scope';
import { hasFinanceAccess } from '../common/utils/strip-finance-fields';
import {
  appendOrdersAggregateScopeConditions,
  type OrdersAggregateSupervisorScope,
} from '../orders/orders.service';

/** Who a team supervisor may send a peer transfer to (same company, any branch). */
const PEER_TRANSFER_RECEIVER_ROLES = new Set(['MEDIA_BUYER', 'HEAD_OF_MARKETING']);

/** Default profitability config when `MARKETING_PROFITABILITY` system setting is unset. */
/** Form Analytics visitor list: what a form visitor did next on that form. */
export type FormVisitorOutcome = 'ORDERED' | 'FAILED' | 'STARTED' | 'LEFT';
export const FORM_VISITOR_OUTCOMES = ['ORDERED', 'FAILED', 'STARTED', 'LEFT'] as const;
const FORM_VISITORS_PAGE_SIZE = 50;

export interface FormVisitorsPage {
  rows: Array<{
    sessionId: string;
    firstAt: string;
    lastAt: string;
    views: number;
    dwellMs: number | null;
    country: string | null;
    /** Website the form was shown on (0356); null for older views. */
    hostDomain: string | null;
    outcome: FormVisitorOutcome;
    orderId: string | null;
    orderNumber: number | null;
    orderStatus: string | null;
    orderedAt: string | null;
    cartStatus: string | null;
    cartAt: string | null;
    failedSubmits: number;
    lastFailure: string | null;
  }>;
  byOutcome: Record<FormVisitorOutcome, number>;
  outcome: FormVisitorOutcome | null;
  page: number;
  pageSize: number;
  total: number;
}

/**
 * The form beacon's host hostname, cleaned. A malformed value is dropped (null),
 * never an error: a view must still be recorded.
 */
export function normaliseHostDomain(raw: string | null | undefined): string | null {
  const v = (raw ?? '').trim().toLowerCase().replace(/^www\./, '');
  if (!v || v.length > 253) return null;
  return /^[a-z0-9.-]+$/.test(v) && v.includes('.') ? v : null;
}

const DEFAULT_PROFITABILITY_TARGET_ROAS = 3;
const DEFAULT_PROFITABILITY_GREEN_THRESHOLD = 2.5;
export const MARKETING_PROFITABILITY_KEY = 'MARKETING_PROFITABILITY';

/** Drizzle transaction client (same as `withActor` callback `tx`). */
type MarketingFundingTx = Parameters<
  Parameters<PostgresJsDatabase<typeof schema>['transaction']>[0]
>[0];

export type ProfitabilityConfig = {
  /** True-ROAS multiple where the profitability score caps at 1.0 (default 3). */
  targetRoas: number;
  /** True-ROAS multiple at/above which the leaderboard pill is green (default 2.5). */
  greenThreshold: number;
};

@Injectable()
export class MarketingService {
  private readonly logger = new Logger(MarketingService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>,
    private readonly events: EventsService,
    private readonly notifications: NotificationsService,
    private readonly branchTeams: BranchTeamsService,
    private readonly settings: SettingsService,
    private readonly generalLedger: GeneralLedgerService,
  ) {
    this.refunds = new FundingRefundsService({
      db: this.db,
      events: this.events,
      notifications: this.notifications,
      generalLedger: this.generalLedger,
      logger: this.logger,
      computeAvailableInTx: (tx, userId) => this.computeMbBalanceInTx(tx, userId, null, null),
      getScopeUserIds: (actor, effectiveBranchIds) => this.getReversalScopeUserIds(actor, null, effectiveBranchIds),
    });
    this.reconciliation = new FundingReconciliationService({
      db: this.db,
      branchTeams: this.branchTeams,
      getScopeUserIds: (actor, effectiveBranchIds) => this.getReversalScopeUserIds(actor, null, effectiveBranchIds),
      getSystemBalance: (userId) => this.getFundingBalance(userId, null, null),
    });
  }

  /** Funding refunds + adjustments (mig 0361). */
  readonly refunds: FundingRefundsService;
  /** Funding reconciliation, ledger and month close (mig 0361). */
  readonly reconciliation: FundingReconciliationService;

  /**
   * Reads the org-wide profitability config from `system_settings`. SuperAdmin sets it on
   * Settings → System; cached in Redis 5min by `SettingsService`. Returns sensible defaults
   * (target=3x, green threshold=2.5x — CEO directive 2026-05-03) when unset or malformed.
   */
  async getProfitabilityConfig(): Promise<ProfitabilityConfig> {
    const raw = await this.settings.get(MARKETING_PROFITABILITY_KEY).catch(() => null);
    const target = Number((raw as Record<string, unknown> | null)?.targetRoas);
    const threshold = Number((raw as Record<string, unknown> | null)?.greenThreshold);
    return {
      targetRoas:
        Number.isFinite(target) && target > 0 ? target : DEFAULT_PROFITABILITY_TARGET_ROAS,
      greenThreshold:
        Number.isFinite(threshold) && threshold > 0
          ? threshold
          : DEFAULT_PROFITABILITY_GREEN_THRESHOLD,
    };
  }

  private async getBranchUserIds(branchId?: string | null, effectiveBranchIds?: string[] | null): Promise<string[] | null> {
    // When a specific branch is selected, scope to that single branch.
    // When no branch is selected but effectiveBranchIds is present (company group
    // isolation), scope to the union of those branches. When neither is set, the
    // caller is truly global — return null (no filter).
    const branchIds: string[] | null = branchId
      ? [branchId]
      : (effectiveBranchIds && effectiveBranchIds.length > 0 ? effectiveBranchIds : null);
    if (!branchIds) return null;
    // Include users from both the junction table (userBranches) AND those whose
    // primaryBranchId matches. Some users may have a primaryBranchId set without
    // a corresponding userBranches row — querying both sources prevents them from
    // vanishing when the viewer switches to that branch individually.
    const [junctionRows, primaryRows] = await Promise.all([
      this.db
        .select({ userId: schema.userBranches.userId })
        .from(schema.userBranches)
        .where(
          branchIds.length === 1
            ? eq(schema.userBranches.branchId, branchIds[0]!)
            : inArray(schema.userBranches.branchId, branchIds),
        ),
      this.db
        .select({ userId: schema.users.id })
        .from(schema.users)
        .where(
          branchIds.length === 1
            ? eq(schema.users.primaryBranchId, branchIds[0]!)
            : inArray(schema.users.primaryBranchId, branchIds),
        ),
    ]);
    const ids = new Set(junctionRows.map((r) => r.userId));
    for (const r of primaryRows) ids.add(r.userId);
    return [...ids];
  }

  /**
   * Same-branch guard for funding mutations (Pillar 4: Absolute Accountability,
   * multi-branch isolation).
   *
   * Branch-scoped actors (MEDIA_BUYER, CS_CLOSER, BRANCH_ADMIN, branch-only
   * HEAD_OF_MARKETING) must be members of `currentBranchId` themselves.
   *
   * Company-wide actors (SUPER_ADMIN, ADMIN, FINANCE_OFFICER + finance hat,
   * HR_MANAGER, org-wide Heads, anyone with a `*.scope.global` permission)
   * skip the actor-membership check — they act on any branch's data. Ledger
   * pairing is still enforced by `assertLedgerTransferAllowed` after load.
   *
   * Receiver membership: when a branch is in play (`currentBranchId !== null`),
   * the receiver must still belong to it so the ledger row stays attributable.
   */
  private async assertSameBranchOrAdmin(
    actor: { id: string; role: string; permissions?: string[]; scopeOrgWideHead?: boolean },
    otherUserId: string,
    currentBranchId: string | null,
  ): Promise<void> {
    const isOrgWide = canViewAllBranches(actor);

    if (currentBranchId === null) {
      if (isOrgWide) return;
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'No active branch. Switch to a branch before initiating a funding transfer.',
      });
    }

    const idsToCheck = isOrgWide ? [otherUserId] : [actor.id, otherUserId];
    const memberships = await this.db
      .select({ userId: schema.userBranches.userId })
      .from(schema.userBranches)
      .where(
        and(
          eq(schema.userBranches.branchId, currentBranchId),
          inArray(schema.userBranches.userId, idsToCheck),
        ),
      );

    const memberSet = new Set(memberships.map((m) => m.userId));
    if (!isOrgWide && !memberSet.has(actor.id)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You are not a member of the active branch',
      });
    }
    if (!memberSet.has(otherUserId)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Recipient is not a member of the active branch',
      });
    }
  }

  /**
   * Branch to stamp on a new ad spend row (`ad_spend_logs.branch_id`), so CPA /
   * ROAS can scope spend exactly like orders (`orders.branch_id`). Order:
   * the active branch the MB logged from; else the form's branch; else the
   * MB's primary branch; else their first branch membership. The last two are
   * limited to `effectiveBranchIds` (the active company) when one is set.
   * Mirrors the read-side fallback in `adSpendBranchSql()`.
   */
  private async resolveAdSpendBranchIdInTx(
    tx: MarketingFundingTx,
    mediaBuyerId: string,
    branchId: string | null | undefined,
    effectiveBranchIds: string[] | null | undefined,
    campaignId?: string | null,
  ): Promise<string | null> {
    if (branchId) return branchId;
    if (campaignId) {
      const [c] = await tx
        .select({ branchId: schema.campaigns.branchId })
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, campaignId))
        .limit(1);
      if (c?.branchId) return c.branchId;
    }
    const inScope = (id: string | null | undefined): id is string =>
      !!id && (!effectiveBranchIds || effectiveBranchIds.length === 0 || effectiveBranchIds.includes(id));
    const [u] = await tx
      .select({ primaryBranchId: schema.users.primaryBranchId })
      .from(schema.users)
      .where(eq(schema.users.id, mediaBuyerId))
      .limit(1);
    if (inScope(u?.primaryBranchId)) return u.primaryBranchId;
    const memberships = await tx
      .select({ branchId: schema.userBranches.branchId })
      .from(schema.userBranches)
      .where(eq(schema.userBranches.userId, mediaBuyerId))
      .orderBy(desc(schema.userBranches.isPrimary), asc(schema.userBranches.branchId));
    return memberships.find((m) => inScope(m.branchId))?.branchId ?? null;
  }

  private async getBranchCampaignIds(branchId?: string | null, effectiveBranchIds?: string[] | null): Promise<string[] | null> {
    const branchIds: string[] | null = branchId
      ? [branchId]
      : (effectiveBranchIds && effectiveBranchIds.length > 0 ? effectiveBranchIds : null);
    if (!branchIds) return null;
    const rows = await this.db
      .select({ id: schema.campaigns.id })
      .from(schema.campaigns)
      .where(
        branchIds.length === 1
          ? eq(schema.campaigns.branchId, branchIds[0]!)
          : inArray(schema.campaigns.branchId, branchIds),
      );
    return rows.map((row) => row.id);
  }

  /**
   * Serialise every balance-checked write for one user (sends, spend, peer
   * transfers, reversals). Each caller checks then writes; without this two
   * concurrent writes can both pass the check and drive the balance negative.
   * Transaction-scoped, so it releases on commit/rollback.
   */
  private async lockFundingBalanceInTx(tx: MarketingFundingTx, userId: string): Promise<void> {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'funding-balance:' + userId}))`);
  }

  /**
   * HoM / marketing-supervisor disbursable pool: COMPLETED funding received minus all outbound
   * ledger rows (SENT, COMPLETED, DISPUTED) minus non-REJECTED ad spend (branch-scoped when branchId is set).
   * Run inside the same transaction as the outbound insert so checks align with concurrent sends.
   */
  private async computeMarketingDisbursableInTx(
    tx: MarketingFundingTx,
    userId: string,
    branchId: string | null,
    effectiveBranchIds?: string[] | null,
  ): Promise<number> {
    // Campaign lookup runs on its own connection: do it BEFORE taking the lock,
    // so a transaction never holds the lock while waiting for a second pool slot.
    const branchCampaignIds = await this.getBranchCampaignIds(branchId, effectiveBranchIds);
    await this.lockFundingBalanceInTx(tx, userId);

    // Credits: only COMPLETED — receiver must mark-received before funds count.
    // SENT funds are in-flight and deducted from the sender, but not yet
    // available to the receiver until they confirm receipt.
    const [inRow] = await tx
      .select({ total: sum(schema.marketingFunding.amount) })
      .from(schema.marketingFunding)
      .where(
        and(
          eq(schema.marketingFunding.receiverId, userId),
          eq(schema.marketingFunding.status, 'COMPLETED'),
        ),
      );

    const [outRow] = await tx
      .select({ total: sum(schema.marketingFunding.amount) })
      .from(schema.marketingFunding)
      .where(
        and(
          eq(schema.marketingFunding.senderId, userId),
          inArray(schema.marketingFunding.status, ['SENT', 'COMPLETED', 'DISPUTED']),
        ),
      );

    let spendTotalStr = '0';
    if (branchCampaignIds && branchCampaignIds.length === 0) {
      spendTotalStr = '0';
    } else {
      const [spendRow] = await tx
        .select({ total: sum(schema.adSpendLogs.spendAmount) })
        .from(schema.adSpendLogs)
        .where(
          and(
            eq(schema.adSpendLogs.mediaBuyerId, userId),
            inArray(schema.adSpendLogs.status, ['PENDING', 'APPROVED']),
            branchCampaignIds
              ? or(inArray(schema.adSpendLogs.campaignId, branchCampaignIds), isNull(schema.adSpendLogs.campaignId))
              : undefined,
          ),
        );
      spendTotalStr = spendRow?.total ?? '0';
    }

    const received = Number(inRow?.total ?? '0');
    const outgoing = Number(outRow?.total ?? '0');
    const spend = Number(spendTotalStr);
    // Refunds + approved adjustments (mig 0361): a completed refund back to this
    // HoM is spendable again; refunds they owe are held.
    const extra = extraNet(await loadFundingExtraTermsForUser(tx, userId));
    return Math.max(0, received - outgoing - spend + extra);
  }

  private assertSufficientMarketingDisbursable(disbursable: number, transferAmount: number): void {
    const d = Math.round(disbursable * 100);
    const t = Math.round(transferAmount * 100);
    if (d < t) {
      const fmt = (n: number) =>
        n.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Insufficient marketing funding balance to send ₦${fmt(transferAmount)}. Disbursable: ₦${fmt(disbursable)}.`,
      });
    }
  }

  /**
   * Compute a Media Buyer's available balance inside a transaction.
   * Matches the ledger formula: received (COMPLETED) − distributed (SENT+COMPLETED+DISPUTED) − spend (non-REJECTED).
   */
  private async computeMbBalanceInTx(
    tx: MarketingFundingTx,
    userId: string,
    branchId: string | null,
    effectiveBranchIds?: string[] | null,
  ): Promise<number> {
    // Campaign lookup runs on its own connection: do it BEFORE taking the lock,
    // so a transaction never holds the lock while waiting for a second pool slot.
    const branchCampaignIds = await this.getBranchCampaignIds(branchId, effectiveBranchIds);
    await this.lockFundingBalanceInTx(tx, userId);

    const [receivedRow, outRow] = await Promise.all([
      tx
        .select({ total: sum(schema.marketingFunding.amount) })
        .from(schema.marketingFunding)
        .where(
          and(
            eq(schema.marketingFunding.receiverId, userId),
            eq(schema.marketingFunding.status, 'COMPLETED'),
          ),
        )
        .then((r) => r[0]),
      tx
        .select({ total: sum(schema.marketingFunding.amount) })
        .from(schema.marketingFunding)
        .where(
          and(
            eq(schema.marketingFunding.senderId, userId),
            inArray(schema.marketingFunding.status, ['SENT', 'COMPLETED', 'DISPUTED']),
          ),
        )
        .then((r) => r[0]),
    ]);

    let spendTotalStr = '0';
    if (branchCampaignIds && branchCampaignIds.length === 0) {
      spendTotalStr = '0';
    } else {
      const [spendRow] = await tx
        .select({ total: sum(schema.adSpendLogs.spendAmount) })
        .from(schema.adSpendLogs)
        .where(
          and(
            eq(schema.adSpendLogs.mediaBuyerId, userId),
            inArray(schema.adSpendLogs.status, ['PENDING', 'APPROVED']),
            branchCampaignIds
              ? or(inArray(schema.adSpendLogs.campaignId, branchCampaignIds), isNull(schema.adSpendLogs.campaignId))
              : undefined,
          ),
        );
      spendTotalStr = spendRow?.total ?? '0';
    }

    const received = Number(receivedRow?.total ?? '0');
    const outgoing = Number(outRow?.total ?? '0');
    const spend = Number(spendTotalStr);
    // Refunds + approved adjustments (mig 0361). Pending/approved refunds are
    // held here, so the same money cannot be spent or refunded twice.
    const extra = extraNet(await loadFundingExtraTermsForUser(tx, userId));
    return received - outgoing - spend + extra;
  }

  private assertSufficientMbBalance(balance: number, expenseAmount: number): void {
    const b = Math.round(balance * 100);
    const e = Math.round(expenseAmount * 100);
    if (b < e) {
      const fmt = (n: number) =>
        n.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Insufficient funding balance to log ₦${fmt(expenseAmount)} expense. Available: ₦${fmt(Math.max(0, balance))}.`,
      });
    }
  }

  private spendDateToYmd(spendDate: Date | string): string {
    if (typeof spendDate === 'string') {
      return spendDate.length >= 10 ? spendDate.slice(0, 10) : spendDate;
    }
    const y = spendDate.getUTCFullYear();
    const m = String(spendDate.getUTCMonth() + 1).padStart(2, '0');
    const d = String(spendDate.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  private adSpendLineSnapshotKey(
    mediaBuyerId: string,
    campaignId: string,
    productId: string,
    spendYmd: string,
  ): string {
    return `${mediaBuyerId}|${campaignId}|${productId}|${spendYmd}`;
  }

  private orderIntervalCountGroupKey(parts: {
    mediaBuyerId: string;
    campaignId: string;
    productId: string;
    branchId?: string | null;
    windowStartExclusiveMs: number | null;
  }): string {
    return `${parts.mediaBuyerId}|${parts.campaignId}|${parts.productId}|${parts.branchId ?? ''}|${parts.windowStartExclusiveMs ?? 'null'}`;
  }

  private windowExclusiveFromApprovedPrior(priorSpend: Date | null | undefined): Date | null {
    if (!priorSpend) return null;
    const y = priorSpend.getUTCFullYear();
    const m = priorSpend.getUTCMonth();
    const d = priorSpend.getUTCDate();
    return new Date(Date.UTC(y, m, d + 1, 0, 0, 0, 0));
  }

  private async countOrdersInAdSpendIntervalWindow(params: {
    mediaBuyerId: string;
    campaignId: string;
    productId: string;
    windowStartExclusive: Date | null;
    branchId?: string | null;
  }): Promise<number> {
    const now = new Date();
    const hasProductLine = exists(
      this.db
        .select({ id: schema.orderItems.id })
        .from(schema.orderItems)
        .where(
          and(
            eq(schema.orderItems.orderId, schema.orders.id),
            eq(schema.orderItems.productId, params.productId),
          ),
        ),
    );
    const orderConditions: SQL[] = [
      eq(schema.orders.mediaBuyerId, params.mediaBuyerId),
      eq(schema.orders.campaignId, params.campaignId),
      hasProductLine,
      lte(schema.orders.createdAt, now),
      sql`${schema.orders.status} != 'DELETED'`,
    ];
    if (params.windowStartExclusive) {
      orderConditions.push(gt(schema.orders.createdAt, params.windowStartExclusive));
    }
    if (params.branchId) {
      orderConditions.push(eq(schema.orders.branchId, params.branchId));
    }
    const [countRow] = await this.db
      .select({ c: count() })
      .from(schema.orders)
      .where(and(...orderConditions));
    return Number(countRow?.c ?? 0);
  }

  private async batchFetchAdSpendPriorSpendDates(
    keys: Array<{ mediaBuyerId: string; campaignId: string; productId: string; spendYmd: string }>,
  ): Promise<Map<string, Date | null>> {
    const out = new Map<string, Date | null>();
    if (keys.length === 0) return out;

    const dedup = new Map<string, (typeof keys)[number]>();
    for (const k of keys) {
      const sk = this.adSpendLineSnapshotKey(k.mediaBuyerId, k.campaignId, k.productId, k.spendYmd);
      dedup.set(sk, k);
    }
    const unique = [...dedup.values()];
    const chunkSize = 40;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const valuesSql = sql.join(
        chunk.map(
          (k) =>
            sql`(${k.mediaBuyerId}::uuid, ${k.campaignId}::uuid, ${k.productId}::uuid, ${k.spendYmd}::date)`,
        ),
        sql`, `,
      );
      const rows = await this.db.execute<{
        media_buyer_id: string;
        campaign_id: string;
        product_id: string;
        spend_day: string;
        prior_spend_date: Date | string | null;
      }>(sql`
        SELECT
          k.mb AS media_buyer_id,
          k.campaign AS campaign_id,
          k.product AS product_id,
          k.spend_day::text AS spend_day,
          prior.spend_date AS prior_spend_date
        FROM (
          VALUES ${valuesSql}
        ) AS k(mb, campaign, product, spend_day)
        LEFT JOIN LATERAL (
          SELECT spend_date
          FROM ad_spend_logs
          WHERE media_buyer_id = k.mb
            AND campaign_id = k.campaign
            AND product_id = k.product
            AND status = 'APPROVED'
            AND spend_date::date < k.spend_day
          ORDER BY spend_date DESC, created_at DESC
          LIMIT 1
        ) prior ON true
      `);
      const list = Array.from(
        rows as unknown as Iterable<{
          media_buyer_id: string;
          campaign_id: string;
          product_id: string;
          spend_day: string;
          prior_spend_date: Date | string | null;
        }>,
      );
      for (const r of list) {
        const sk = this.adSpendLineSnapshotKey(
          r.media_buyer_id,
          r.campaign_id,
          r.product_id,
          r.spend_day,
        );
        const p = r.prior_spend_date;
        out.set(sk, p == null ? null : p instanceof Date ? p : new Date(p));
      }
    }
    return out;
  }

  private async batchAdSpendIntervalSnapshots(
    rows: Array<{
      mediaBuyerId: string;
      campaignId: string;
      productId: string;
      spendYmd: string;
      spendAmount: number;
    }>,
    branchCampaignIds: string[] | null,
    branchId?: string | null,
  ): Promise<
    Map<
      string,
      {
        orderCount: number;
        priorSpendDate: string | null;
        windowStartExclusive: string | null;
        indicativeCpa: number | null;
      }
    >
  > {
    const zeroSnap = () => ({
      orderCount: 0,
      priorSpendDate: null as string | null,
      windowStartExclusive: null as string | null,
      indicativeCpa: null as number | null,
    });
    const out = new Map<
      string,
      {
        orderCount: number;
        priorSpendDate: string | null;
        windowStartExclusive: string | null;
        indicativeCpa: number | null;
      }
    >();
    if (rows.length === 0) return out;

    if (branchCampaignIds && branchCampaignIds.length === 0) {
      for (const r of rows) {
        const k = this.adSpendLineSnapshotKey(
          r.mediaBuyerId,
          r.campaignId,
          r.productId,
          r.spendYmd,
        );
        out.set(k, zeroSnap());
      }
      return out;
    }

    const priorFetch: typeof rows = [];
    for (const r of rows) {
      const k = this.adSpendLineSnapshotKey(r.mediaBuyerId, r.campaignId, r.productId, r.spendYmd);
      if (branchCampaignIds && !branchCampaignIds.includes(r.campaignId)) {
        out.set(k, zeroSnap());
        continue;
      }
      priorFetch.push(r);
    }

    const priors = await this.batchFetchAdSpendPriorSpendDates(
      priorFetch.map((r) => ({
        mediaBuyerId: r.mediaBuyerId,
        campaignId: r.campaignId,
        productId: r.productId,
        spendYmd: r.spendYmd,
      })),
    );

    const countJobs = new Map<
      string,
      {
        mediaBuyerId: string;
        campaignId: string;
        productId: string;
        windowStartExclusive: Date | null;
        branchId?: string | null;
      }
    >();

    for (const r of priorFetch) {
      const k = this.adSpendLineSnapshotKey(r.mediaBuyerId, r.campaignId, r.productId, r.spendYmd);
      const priorDate = priors.get(k) ?? null;
      const win = this.windowExclusiveFromApprovedPrior(priorDate);
      const gk = this.orderIntervalCountGroupKey({
        mediaBuyerId: r.mediaBuyerId,
        campaignId: r.campaignId,
        productId: r.productId,
        branchId,
        windowStartExclusiveMs: win ? win.getTime() : null,
      });
      if (!countJobs.has(gk)) {
        countJobs.set(gk, {
          mediaBuyerId: r.mediaBuyerId,
          campaignId: r.campaignId,
          productId: r.productId,
          windowStartExclusive: win,
          branchId,
        });
      }
    }

    const countResults = new Map<string, number>();
    await Promise.all(
      [...countJobs.entries()].map(async ([gk, job]) => {
        const c = await this.countOrdersInAdSpendIntervalWindow(job);
        countResults.set(gk, c);
      }),
    );

    for (const r of rows) {
      const k = this.adSpendLineSnapshotKey(r.mediaBuyerId, r.campaignId, r.productId, r.spendYmd);
      if (out.has(k)) continue;

      const priorDate = priors.get(k) ?? null;
      const win = this.windowExclusiveFromApprovedPrior(priorDate);
      const gk = this.orderIntervalCountGroupKey({
        mediaBuyerId: r.mediaBuyerId,
        campaignId: r.campaignId,
        productId: r.productId,
        branchId,
        windowStartExclusiveMs: win ? win.getTime() : null,
      });
      const orderCount = countResults.get(gk) ?? 0;
      const spendAmt = r.spendAmount;
      const indicativeCpa =
        spendAmt !== undefined && spendAmt > 0 ? spendAmt / Math.max(orderCount, 1) : null;
      const priorSpendDate =
        priorDate != null
          ? `${priorDate.getUTCFullYear()}-${String(priorDate.getUTCMonth() + 1).padStart(2, '0')}-${String(priorDate.getUTCDate()).padStart(2, '0')}`
          : null;

      out.set(k, {
        orderCount,
        priorSpendDate,
        windowStartExclusive: win ? win.toISOString() : null,
        indicativeCpa,
      });
    }

    return out;
  }

  /**
   * Orders (all statuses) for buyer + campaign + product since the UTC calendar day after the
   * latest APPROVED prior spend strictly before `spendDate`, through now. Indicative CPA =
   * spendAmount / count. Same semantics as the Log Ad Spend preview.
   * When `branchCampaignIds` would exclude the campaign, returns zeros (list enrichment).
   * Callers that need a hard error (wrong campaign in branch) should validate before calling.
   */
  private async getAdSpendIntervalSnapshot(params: {
    mediaBuyerId: string;
    campaignId: string;
    productId: string;
    spendDate: string;
    spendAmount: number;
    branchId?: string | null;
    /** When supplied, avoids re-querying campaigns for the branch (list / batch paths). */
    branchCampaignIds?: string[] | null;
  }): Promise<{
    orderCount: number;
    priorSpendDate: string | null;
    windowStartExclusive: string | null;
    indicativeCpa: number | null;
  }> {
    const branchCampaignIds =
      params.branchCampaignIds !== undefined
        ? params.branchCampaignIds
        : await this.getBranchCampaignIds(params.branchId);
    if (branchCampaignIds && branchCampaignIds.length === 0) {
      return {
        orderCount: 0,
        priorSpendDate: null,
        windowStartExclusive: null,
        indicativeCpa: null,
      };
    }
    if (branchCampaignIds && !branchCampaignIds.includes(params.campaignId)) {
      return {
        orderCount: 0,
        priorSpendDate: null,
        windowStartExclusive: null,
        indicativeCpa: null,
      };
    }

    const priorDateLt = sql`${schema.adSpendLogs.spendDate}::date < ${params.spendDate}::date`;

    const [prior] = await this.db
      .select({
        spendDate: schema.adSpendLogs.spendDate,
      })
      .from(schema.adSpendLogs)
      .where(
        and(
          eq(schema.adSpendLogs.mediaBuyerId, params.mediaBuyerId),
          eq(schema.adSpendLogs.campaignId, params.campaignId),
          eq(schema.adSpendLogs.productId, params.productId),
          eq(schema.adSpendLogs.status, 'APPROVED'),
          priorDateLt,
        ),
      )
      .orderBy(desc(schema.adSpendLogs.spendDate), desc(schema.adSpendLogs.createdAt))
      .limit(1);

    const priorSpend = prior?.spendDate;
    const windowStartExclusive = this.windowExclusiveFromApprovedPrior(priorSpend);
    const orderCount = await this.countOrdersInAdSpendIntervalWindow({
      mediaBuyerId: params.mediaBuyerId,
      campaignId: params.campaignId,
      productId: params.productId,
      windowStartExclusive,
      branchId: params.branchId,
    });
    const spendAmt = params.spendAmount;
    const indicativeCpa =
      spendAmt !== undefined && spendAmt > 0 ? spendAmt / Math.max(orderCount, 1) : null;

    const priorSpendDate =
      priorSpend != null
        ? `${priorSpend.getUTCFullYear()}-${String(priorSpend.getUTCMonth() + 1).padStart(2, '0')}-${String(priorSpend.getUTCDate()).padStart(2, '0')}`
        : null;

    return {
      orderCount,
      priorSpendDate,
      windowStartExclusive: windowStartExclusive ? windowStartExclusive.toISOString() : null,
      indicativeCpa,
    };
  }

  /**
   * Campaign-level order count for the Add Expense batch flow (CEO directive
   * 2026-05-08). Unlike `getAdSpendIntervalSnapshot` (which is keyed on
   * campaign × product), this aggregates orders across all products in the
   * campaign so the Media Buyer sees one number to split.
   *
   * Window: orders created AFTER the most recent APPROVED ad spend on this
   * campaign (any product) by this MB, up through `spendDate`. When no prior
   * APPROVED spend exists, the window starts at the campaign's birth.
   */
  private async getCampaignOrderTotalSnapshot(params: {
    mediaBuyerId: string;
    campaignId: string;
    spendDate: string;
    branchId?: string | null;
  }): Promise<{
    orderCount: number;
    priorSpendDate: string | null;
    windowStartExclusive: string | null;
  }> {
    const branchCampaignIds = await this.getBranchCampaignIds(params.branchId);
    if (branchCampaignIds && branchCampaignIds.length === 0) {
      return { orderCount: 0, priorSpendDate: null, windowStartExclusive: null };
    }
    if (branchCampaignIds && !branchCampaignIds.includes(params.campaignId)) {
      return { orderCount: 0, priorSpendDate: null, windowStartExclusive: null };
    }

    const priorDateLt = sql`${schema.adSpendLogs.spendDate}::date < ${params.spendDate}::date`;

    const [prior] = await this.db
      .select({ spendDate: schema.adSpendLogs.spendDate })
      .from(schema.adSpendLogs)
      .where(
        and(
          eq(schema.adSpendLogs.mediaBuyerId, params.mediaBuyerId),
          eq(schema.adSpendLogs.campaignId, params.campaignId),
          eq(schema.adSpendLogs.status, 'APPROVED'),
          priorDateLt,
        ),
      )
      .orderBy(desc(schema.adSpendLogs.spendDate), desc(schema.adSpendLogs.createdAt))
      .limit(1);

    const priorSpend = prior?.spendDate;
    let windowStartExclusive: Date | null = null;
    if (priorSpend) {
      const y = priorSpend.getUTCFullYear();
      const m = priorSpend.getUTCMonth();
      const d = priorSpend.getUTCDate();
      windowStartExclusive = new Date(Date.UTC(y, m, d + 1, 0, 0, 0, 0));
    }

    const now = new Date();
    const orderConditions: SQL[] = [
      eq(schema.orders.mediaBuyerId, params.mediaBuyerId),
      eq(schema.orders.campaignId, params.campaignId),
      lte(schema.orders.createdAt, now),
      sql`${schema.orders.status} != 'DELETED'`,
    ];
    if (windowStartExclusive) {
      orderConditions.push(gt(schema.orders.createdAt, windowStartExclusive));
    }
    if (params.branchId) {
      orderConditions.push(eq(schema.orders.branchId, params.branchId));
    }

    const [countRow] = await this.db
      .select({ c: count() })
      .from(schema.orders)
      .where(and(...orderConditions));

    const orderCount = Number(countRow?.c ?? 0);

    const priorSpendDate =
      priorSpend != null
        ? `${priorSpend.getUTCFullYear()}-${String(priorSpend.getUTCMonth() + 1).padStart(2, '0')}-${String(priorSpend.getUTCDate()).padStart(2, '0')}`
        : null;

    return {
      orderCount,
      priorSpendDate,
      windowStartExclusive: windowStartExclusive ? windowStartExclusive.toISOString() : null,
    };
  }

  /** All-status order count for a media buyer on a single UTC calendar day (branch-scoped when `branchId` is set). */
  /**
   * Count orders per (mediaBuyerId, UTC-day) for many pairs in a single grouped
   * query — replaces N separate COUNT round-trips. Returns a map keyed
   * `${spendDateYmd}::${mediaBuyerId}`; a pair with no orders is simply absent
   * (callers default to 0). The query range spans min..max requested day, so it
   * may aggregate a few buyer×day combos that weren't asked for — harmless,
   * those keys just aren't looked up.
   */
  private async countOrdersForMediaBuyersOnUtcDays(params: {
    pairs: Array<{ mediaBuyerId: string; spendDateYmd: string }>;
    branchId?: string | null;
    effectiveBranchIds?: string[] | null;
  }): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    const pairs = params.pairs.filter((p) => p.mediaBuyerId && p.spendDateYmd);
    if (pairs.length === 0) return result;

    const mediaBuyerIds = [...new Set(pairs.map((p) => p.mediaBuyerId))];
    const sortedDays = [...pairs.map((p) => p.spendDateYmd)].sort();
    const rangeStart = new Date(`${sortedDays[0]}T00:00:00.000Z`);
    const rangeEnd = new Date(`${sortedDays[sortedDays.length - 1]}T23:59:59.999Z`);

    const dayExpr = sql<string>`to_char(${schema.orders.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD')`;
    const conditions: SQL[] = [
      inArray(schema.orders.mediaBuyerId, mediaBuyerIds),
      gte(schema.orders.createdAt, rangeStart),
      lte(schema.orders.createdAt, rangeEnd),
      sql`${schema.orders.status} != 'DELETED'`,
    ];
    const bCond = branchScopeCondition(schema.orders.branchId, params.branchId, params.effectiveBranchIds);
    if (bCond) conditions.push(bCond);

    const rows = await this.db
      .select({ mediaBuyerId: schema.orders.mediaBuyerId, day: dayExpr, c: count() })
      .from(schema.orders)
      .where(and(...conditions))
      .groupBy(schema.orders.mediaBuyerId, dayExpr);

    for (const row of rows) {
      result.set(`${row.day}::${row.mediaBuyerId}`, Number(row.c ?? 0));
    }
    return result;
  }

  /**
   * Validates who may appear as sender/receiver on marketing_funding.
   * `viaFundingRequest`: when true, Finance/SuperAdmin/Admin may fund a Media Buyer
   * (approve-with-receipt path); `createFunding` uses false and keeps HoM-only → MB.
   */
  private assertLedgerTransferAllowed(
    senderRole: string,
    receiverRole: string,
    opts?: { viaFundingRequest?: boolean; marketingSupervisorToMb?: boolean },
  ): void {
    const adminFinance = ['SUPER_ADMIN', 'ADMIN', 'FINANCE_OFFICER'];
    if (receiverRole === 'HEAD_OF_MARKETING') {
      if (!adminFinance.includes(senderRole)) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only Super Admin, Admin, or Finance Officer can disburse to Head of Marketing',
        });
      }
      return;
    }
    if (receiverRole === 'MEDIA_BUYER') {
      if (senderRole === 'HEAD_OF_MARKETING') {
        return;
      }
      if (opts?.marketingSupervisorToMb) {
        return;
      }
      if (opts?.viaFundingRequest && adminFinance.includes(senderRole)) {
        return;
      }
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: opts?.viaFundingRequest
          ? 'Only Head of Marketing, Super Admin, Admin, or Finance Officer can approve funding to a Media Buyer'
          : 'Only Head of Marketing or a branch marketing supervisor may disburse to Media Buyers',
      });
    }
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Receiver must be Head of Marketing or Media Buyer',
    });
  }

  // ============================================
  // Marketing Funding
  // ============================================

  async createFunding(
    input: CreateFundingInput,
    actor: {
      id: string;
      role: string;
      permissions?: string[];
      scopeOrgWideHead?: boolean;
    },
    currentBranchId: string | null,
    effectiveBranchIds?: string[] | null,
  ) {
    // Branch isolation: receiver must be on `currentBranchId`; sender must be too unless
    // admin-class (session branch is enough — no `user_branches` row required). Global NULL
    // branch = admin cross-branch path.
    await this.assertSameBranchOrAdmin(actor, input.receiverId, currentBranchId);

    const senderId = actor.id;
    let marketingSupervisorToMb = false;
    if (currentBranchId) {
      marketingSupervisorToMb = await this.branchTeams.isMarketingSupervisorOf(
        senderId,
        input.receiverId,
        currentBranchId,
      );
    }

    const funding = await withActor(this.db, { id: senderId }, async (tx) => {
      const [sender, receiver] = await Promise.all([
        tx
          .select({ role: schema.users.role })
          .from(schema.users)
          .where(eq(schema.users.id, senderId))
          .limit(1),
        tx
          .select({ role: schema.users.role })
          .from(schema.users)
          .where(eq(schema.users.id, input.receiverId))
          .limit(1),
      ]);
      const receiverRole = receiver[0]?.role;
      const senderRole = sender[0]?.role;
      if (!receiverRole || !senderRole) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Sender or receiver not found' });
      }
      this.assertLedgerTransferAllowed(senderRole, receiverRole, {
        viaFundingRequest: false,
        marketingSupervisorToMb,
      });

      // Balance check: sender must have sufficient funds for ANY outbound transfer.
      // Admin-class roles (SUPER_ADMIN, ADMIN, FINANCE_OFFICER) are exempt — they
      // disburse from company funds, not a personal marketing balance.
      const isAdminClass = senderRole === 'SUPER_ADMIN' || senderRole === 'ADMIN' || senderRole === 'FINANCE_OFFICER';
      if (!isAdminClass) {
        const disbursable = await this.computeMarketingDisbursableInTx(
          tx,
          senderId,
          currentBranchId,
          effectiveBranchIds,
        );
        this.assertSufficientMarketingDisbursable(disbursable, input.amount);
      }

      const rows = await tx
        .insert(schema.marketingFunding)
        .values({
          senderId,
          receiverId: input.receiverId,
          amount: sql`${input.amount}::numeric`,
          receiptUrl: input.receiptUrl,
          notes: input.notes?.trim() ? input.notes.trim() : null,
          status: 'SENT',
        })
        .returning();

      const inserted = rows[0];
      if (!inserted) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create funding' });
      }
      return inserted;
    });

    // Notify the receiver (real-time + persistent)
    this.events.emitToUser(input.receiverId, 'funding:received', {
      fundingId: funding.id,
      amount: input.amount,
    });
    this.notifications.enqueueCreate({
      userId: input.receiverId,
      type: 'funding:sent',
      title: 'Funding received',
      body: `You have received funding. Please mark as Received or Not Received.`,
      data: { fundingId: funding.id, amount: input.amount },
    });

    return funding;
  }

  async verifyFunding(input: VerifyFundingInput, receiverId: string) {
    const { funding, updated } = await withActor(this.db, { id: receiverId }, async (tx) => {
      // Row lock: an admin reversal must not be overwritten by a late verify.
      const rows = await tx
        .select()
        .from(schema.marketingFunding)
        .where(eq(schema.marketingFunding.id, input.fundingId))
        .limit(1)
        .for('update');

      const found = rows[0];
      if (!found) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Funding record not found' });
      }

      if (found.receiverId !== receiverId) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only the receiver can verify this funding',
        });
      }

      if (found.status === 'REVERSED') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'This funding was reversed back to the sender' });
      }
      if (found.status !== 'SENT') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Funding has already been verified' });
      }

      if (
        input.action === 'DISPUTED' &&
        (!input.disputeReason || input.disputeReason.length < 10)
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Dispute requires a reason with at least 10 characters',
        });
      }

      const updatedRows = await tx
        .update(schema.marketingFunding)
        .set({
          status: input.action,
          verifiedAt: new Date(),
          disputeReason: input.action === 'DISPUTED' ? input.disputeReason?.trim() ?? null : null,
        })
        .where(and(eq(schema.marketingFunding.id, input.fundingId), eq(schema.marketingFunding.status, 'SENT')))
        .returning();
      if (updatedRows.length === 0) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Funding changed while saving. Refresh and try again.' });
      }

      return { funding: found, updated: updatedRows };
    });

    if (input.action === 'DISPUTED') {
      // Alert SuperAdmin and Head of Marketing (real-time + persistent)
      this.events.emitToRoom('admin', 'funding:disputed', {
        fundingId: funding.id,
        amount: funding.amount,
        reason: input.disputeReason,
      });

      // Look up the receiver's primary branch for notification group isolation
      const [receiverBranch] = await this.db
        .select({ branchId: schema.userBranches.branchId })
        .from(schema.userBranches)
        .where(and(eq(schema.userBranches.userId, receiverId), eq(schema.userBranches.isPrimary, true)))
        .limit(1);

      const disputedPayload = {
        type: 'funding:disputed' as const,
        title: 'Funding disputed',
        body: `A Media Buyer marked funding as Not Received. Requires resolution.`,
        data: { fundingId: funding.id, amount: funding.amount, branchId: receiverBranch?.branchId ?? null },
      };
      this.notifications.enqueueCreateForRole('SUPER_ADMIN', disputedPayload);
      this.notifications.enqueueCreateForRole('HEAD_OF_MARKETING', disputedPayload);
    }

    return updated[0];
  }

  /**
   * Reverse an erroneous funding (mig 0348). The original row is kept and flipped
   * to REVERSED, which drops it out of every balance query (they all filter on a
   * SENT/COMPLETED/DISPUTED allow-list): the sender is credited back and, if the
   * receiver had marked it received, the receiver is debited. A linked
   * marketing_funding_reversals row records amount, reason, previous status and
   * the approving admin.
   *
   * Guards: row lock + status check + unique index on funding_id (no double
   * reversal); company scope on the by-id write; and when the receiver was
   * already credited (COMPLETED), their available balance must still cover the
   * amount, so a reversal can never push them negative.
   */
  /**
   * Company scope for the dispute / reversal surfaces, fail-closed: `[]` (company
   * selected but branches not resolved) and a non-global caller without branches
   * mean "nothing", never "everything". Only a global caller with no company
   * selection (null) sees all companies.
   */
  private async getReversalScopeUserIds(
    actor: SessionUser,
    branchId: string | null,
    effectiveBranchIds: string[] | null | undefined,
  ): Promise<string[] | null> {
    if (!branchId && Array.isArray(effectiveBranchIds) && effectiveBranchIds.length === 0) return [];
    const ids = await this.getBranchUserIds(branchId, effectiveBranchIds);
    if (ids === null && !canViewAllBranches(actor)) return [];
    return ids;
  }

  async reverseFunding(
    input: ReverseFundingInput,
    actor: SessionUser,
    effectiveBranchIds?: string[] | null,
  ) {
    const reason = input.reason.trim();
    // Company boundary for a by-id write: one party must be in the caller's company.
    const scopedUserIds = await this.getReversalScopeUserIds(actor, null, effectiveBranchIds);

    const { original, reversal } = await withActor(this.db, { id: actor.id }, async (tx) => {
      const [found] = await tx
        .select()
        .from(schema.marketingFunding)
        .where(eq(schema.marketingFunding.id, input.fundingId))
        .limit(1)
        .for('update');

      const inScope =
        !!found &&
        (!scopedUserIds ||
          scopedUserIds.includes(found.senderId) ||
          scopedUserIds.includes(found.receiverId));
      if (!found || !inScope) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Funding record not found' });
      }
      if (found.status === 'REVERSED') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'This funding has already been reversed' });
      }
      // Peer transfers own their ledger row via mb_fund_transfers; reversing only
      // the ledger would leave the transfer ACCEPTED and the two pages disagreeing.
      const [peer] = await tx
        .select({ id: schema.mbFundTransfers.id })
        .from(schema.mbFundTransfers)
        .where(eq(schema.mbFundTransfers.ledgerEntryId, found.id))
        .limit(1);
      if (peer) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This is a peer transfer between media buyers and cannot be reversed here.',
        });
      }
      // A refund already returned (or is returning) part of this funding. Reversing
      // the whole amount on top would give the sender the money back twice.
      const [refund] = await tx
        .select({ reference: schema.marketingFundingRefunds.reference })
        .from(schema.marketingFundingRefunds)
        .where(
          and(
            eq(schema.marketingFundingRefunds.fundingId, found.id),
            inArray(schema.marketingFundingRefunds.status, ['PENDING', 'APPROVED', 'COMPLETED']),
          ),
        )
        .limit(1);
      if (refund) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `This funding has a refund (${refund.reference}). Reject or cancel open refunds first; a completed refund cannot be reversed again. Use an adjustment to correct the rest.`,
        });
      }
      // Non-admin holders (Head of Marketing) resolve disputes on their OWN sends
      // only, and only before the receiver accepted the money. Clawing back a
      // received (COMPLETED) funding stays with Admin.
      if (!isAdminLevel(actor)) {
        if (found.senderId !== actor.id) {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'You can only reverse funding you sent.' });
        }
        if (found.status === 'COMPLETED') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'The receiver already marked this funding received. Ask an admin to reverse it.',
          });
        }
      }

      let receiverBalanceBefore: number | null = null;
      if (found.status === 'COMPLETED') {
        receiverBalanceBefore = await this.computeMbBalanceInTx(tx, found.receiverId, null, null);
        const amount = Number(found.amount);
        if (Math.round(receiverBalanceBefore * 100) < Math.round(amount * 100)) {
          const fmt = (n: number) =>
            n.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `Cannot reverse ₦${fmt(amount)}: the receiver's available balance is only ₦${fmt(Math.max(0, receiverBalanceBefore))}. They have already spent or passed on part of this funding.`,
          });
        }
      }

      // Conditional on the status we just read, so a concurrent verify/reverse cannot slip in.
      const flipped = await tx
        .update(schema.marketingFunding)
        .set({ status: 'REVERSED' })
        .where(
          and(
            eq(schema.marketingFunding.id, found.id),
            eq(schema.marketingFunding.status, found.status),
          ),
        )
        .returning({ id: schema.marketingFunding.id });
      if (flipped.length === 0) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Funding changed while reversing. Refresh and try again.' });
      }

      const [inserted] = await tx
        .insert(schema.marketingFundingReversals)
        .values({
          fundingId: found.id,
          senderId: found.senderId,
          receiverId: found.receiverId,
          amount: sql`${found.amount}::numeric`,
          previousStatus: found.status,
          reason,
          receiverBalanceBefore:
            receiverBalanceBefore == null ? null : sql`${receiverBalanceBefore}::numeric`,
          reversedBy: actor.id,
        })
        .returning();
      if (!inserted) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to record reversal' });
      }
      return { original: found, reversal: inserted };
    });

    // Funding approved from a request auto-posted a GL expense voucher; offset it.
    // Non-fatal by contract, same as the original posting.
    if (original.sourceFundingRequestId) {
      const requestId = original.sourceFundingRequestId;
      await runGlPostWithFinanceAlert(
        this.notifications,
        this.logger,
        'Marketing funding reversal',
        requestId,
        async () => {
          const res = await this.generalLedger.reverseVoucher(
            'EXPENSE',
            requestId,
            { id: actor.id },
            `Funding reversed: ${reason}`,
          );
          return res.reversed || res.reason === 'nothing-posted' || res.reason === 'already-reversed'
            ? { posted: true }
            : { posted: false, reason: res.reason };
        },
      );
    }

    const nf = Number(original.amount).toLocaleString('en-NG');
    const data = { fundingId: original.id, reversalId: reversal.id, amount: original.amount };
    this.notifications.enqueueCreate({
      userId: original.senderId,
      type: 'funding:reversed',
      title: 'Funding reversed',
      body: `₦${nf} you sent was reversed and credited back to your balance. Reason: ${reason}`,
      data,
    });
    this.notifications.enqueueCreate({
      userId: original.receiverId,
      type: 'funding:reversed',
      title: 'Funding reversed',
      body:
        original.status === 'COMPLETED'
          ? `₦${nf} funding was reversed and deducted from your balance. Reason: ${reason}`
          : `₦${nf} funding was reversed back to the sender. Reason: ${reason}`,
      data,
    });
    this.events.emitToUser(original.senderId, 'funding:reversed', data);
    this.events.emitToUser(original.receiverId, 'funding:reversed', data);

    return { fundingId: original.id, reversal };
  }

  /**
   * Admin dispute / reversal queue: funding rows across the caller's company
   * (any sender), filtered to one status. Rows carry the receiver's dispute
   * reason and, for REVERSED rows, the linked reversal record.
   */
  async listFundingDisputes(
    input: ListFundingDisputesInput,
    actor: SessionUser,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
  ) {
    const sender = alias(schema.users, 'dispute_sender');
    const receiver = alias(schema.users, 'dispute_receiver');
    const reverser = alias(schema.users, 'dispute_reverser');
    const emptyCounts = { DISPUTED: 0, SENT: 0, COMPLETED: 0, REVERSED: 0 };

    const scopedUserIds = await this.getReversalScopeUserIds(actor, branchId ?? null, effectiveBranchIds);
    if (scopedUserIds && scopedUserIds.length === 0) {
      return {
        records: [],
        pagination: { page: input.page, limit: input.limit, total: 0 },
        filteredTotalAmount: '0',
        statusCounts: emptyCounts,
      };
    }

    // Peer transfers are not reversible here (see reverseFunding), so keep them out.
    const scopeConds: SQL[] = [
      sql`NOT EXISTS (
        SELECT 1 FROM ${schema.mbFundTransfers} mft
        WHERE mft.ledger_entry_id = ${schema.marketingFunding.id}
      )`,
    ];
    // Non-admin holders (Head of Marketing) work only their own sends.
    if (!isAdminLevel(actor)) scopeConds.push(eq(schema.marketingFunding.senderId, actor.id));
    if (scopedUserIds) {
      const partyInScope = or(
        inArray(schema.marketingFunding.senderId, scopedUserIds),
        inArray(schema.marketingFunding.receiverId, scopedUserIds),
      );
      if (partyInScope) scopeConds.push(partyInScope);
    }
    const searchTrimmed = input.search?.trim();
    if (searchTrimmed) {
      if (trimmedSearchLooksLikeUuid(searchTrimmed)) {
        scopeConds.push(eq(schema.marketingFunding.id, searchTrimmed));
      } else {
        const searchOr = or(
          ilike(sender.name, `%${searchTrimmed}%`),
          ilike(receiver.name, `%${searchTrimmed}%`),
        );
        if (searchOr) scopeConds.push(searchOr);
      }
    }
    const whereClause = and(eq(schema.marketingFunding.status, input.status), ...scopeConds);
    const offset = (input.page - 1) * input.limit;
    const orderKey =
      input.status === 'REVERSED'
        ? desc(schema.marketingFundingReversals.reversedAt)
        : desc(sql`COALESCE(${schema.marketingFunding.verifiedAt}, ${schema.marketingFunding.sentAt})`);

    const [records, totals, countRows] = await Promise.all([
      this.db
        .select({
          id: schema.marketingFunding.id,
          senderId: schema.marketingFunding.senderId,
          receiverId: schema.marketingFunding.receiverId,
          amount: schema.marketingFunding.amount,
          status: schema.marketingFunding.status,
          notes: schema.marketingFunding.notes,
          receiptUrl: schema.marketingFunding.receiptUrl,
          sentAt: schema.marketingFunding.sentAt,
          verifiedAt: schema.marketingFunding.verifiedAt,
          disputeReason: schema.marketingFunding.disputeReason,
          sourceFundingRequestId: schema.marketingFunding.sourceFundingRequestId,
          senderName: sender.name,
          senderRole: sender.role,
          receiverName: receiver.name,
          receiverRole: receiver.role,
          reversalId: schema.marketingFundingReversals.id,
          reversalReason: schema.marketingFundingReversals.reason,
          reversalPreviousStatus: schema.marketingFundingReversals.previousStatus,
          reversedAt: schema.marketingFundingReversals.reversedAt,
          reversedByName: reverser.name,
        })
        .from(schema.marketingFunding)
        .leftJoin(sender, eq(sender.id, schema.marketingFunding.senderId))
        .leftJoin(receiver, eq(receiver.id, schema.marketingFunding.receiverId))
        .leftJoin(
          schema.marketingFundingReversals,
          eq(schema.marketingFundingReversals.fundingId, schema.marketingFunding.id),
        )
        .leftJoin(reverser, eq(reverser.id, schema.marketingFundingReversals.reversedBy))
        .where(whereClause)
        .orderBy(orderKey, desc(schema.marketingFunding.id))
        .limit(input.limit)
        .offset(offset),
      this.db
        .select({
          total: count(),
          amount: sql<string>`COALESCE(SUM(${schema.marketingFunding.amount}), 0)::text`,
        })
        .from(schema.marketingFunding)
        .leftJoin(sender, eq(sender.id, schema.marketingFunding.senderId))
        .leftJoin(receiver, eq(receiver.id, schema.marketingFunding.receiverId))
        .where(whereClause),
      // Tab counts share the scope + search, not the status filter.
      this.db
        .select({ status: schema.marketingFunding.status, c: count() })
        .from(schema.marketingFunding)
        .leftJoin(sender, eq(sender.id, schema.marketingFunding.senderId))
        .leftJoin(receiver, eq(receiver.id, schema.marketingFunding.receiverId))
        .where(and(...scopeConds))
        .groupBy(schema.marketingFunding.status),
    ]);

    const statusCounts = { ...emptyCounts };
    for (const r of countRows) statusCounts[r.status] = Number(r.c);

    return {
      records,
      pagination: { page: input.page, limit: input.limit, total: Number(totals[0]?.total ?? 0) },
      filteredTotalAmount: totals[0]?.amount ?? '0',
      statusCounts,
    };
  }

  async listFunding(input: ListFundingInput, branchId?: string | null, effectiveBranchIds?: string[] | null) {
    const fundingSender = alias(schema.users, 'funding_sender');
    const fundingReceiver = alias(schema.users, 'funding_receiver');

    const conditions: SQL[] = [];
    if (input.status) {
      conditions.push(eq(schema.marketingFunding.status, input.status));
    } else {
      // Reversed funding lives on the Disputes page; keeping it out of the default
      // view keeps table totals equal to the SENT+COMPLETED+DISPUTED stat strips.
      conditions.push(ne(schema.marketingFunding.status, 'REVERSED'));
    }
    if (input.receiverId) {
      conditions.push(eq(schema.marketingFunding.receiverId, input.receiverId));
    }
    if (input.receiverRole) {
      const roleReceiverIds = await this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.role, input.receiverRole as typeof schema.users.role.enumValues[number]));
      if (roleReceiverIds.length === 0) {
        return { records: [], pagination: { total: 0, page: input.page, limit: input.limit, totalPages: 0 } };
      }
      conditions.push(inArray(schema.marketingFunding.receiverId, roleReceiverIds.map((r) => r.id)));
    }
    if (input.senderId) {
      conditions.push(eq(schema.marketingFunding.senderId, input.senderId));
    }
    if (input.startDate) {
      conditions.push(gte(schema.marketingFunding.sentAt, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      conditions.push(lte(schema.marketingFunding.sentAt, nigeriaDayEnd(input.endDate)));
    }
    if (input.excludePeerTransfers) {
      // Peer transfers write a marketing_funding ledger row referenced by
      // mb_fund_transfers.ledger_entry_id. The Finance Disbursements page
      // (Finance→HoM only) excludes these; they remain visible on the Marketing
      // Funding page, which shows HoM→MB disbursements and peer transfers.
      conditions.push(
        sql`NOT EXISTS (
          SELECT 1 FROM ${schema.mbFundTransfers} mft
          WHERE mft.ledger_entry_id = ${schema.marketingFunding.id}
        )`,
      );
    }
    // Branch-scope: restrict to transfers where at least one party (sender or receiver)
    // is a member of the active branch. This prevents HoM from seeing cross-branch funding.
    const branchUserIdsForFunding = await this.getBranchUserIds(branchId, effectiveBranchIds);
    if (branchUserIdsForFunding && branchUserIdsForFunding.length === 0) {
      return {
        records: [],
        pagination: { total: 0, page: input.page, limit: input.limit, totalPages: 0 },
        filteredTotalAmount: '0',
      };
    }
    if (branchUserIdsForFunding) {
      const partyInBranch = or(
        inArray(schema.marketingFunding.senderId, branchUserIdsForFunding),
        inArray(schema.marketingFunding.receiverId, branchUserIdsForFunding),
      );
      if (partyInBranch) conditions.push(partyInBranch);
    }
    const searchTrimmed = input.search?.trim();
    if (searchTrimmed) {
      if (trimmedSearchLooksLikeUuid(searchTrimmed)) {
        conditions.push(eq(schema.marketingFunding.id, searchTrimmed));
      } else {
        const searchOr = or(
          ilike(fundingSender.name, `%${searchTrimmed}%`),
          ilike(fundingReceiver.name, `%${searchTrimmed}%`),
        );
        if (searchOr) conditions.push(searchOr);
      }
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = (input.page - 1) * input.limit;

    const baseFrom = this.db
      .select({
        ...getTableColumns(schema.marketingFunding),
        senderName: fundingSender.name,
        receiverName: fundingReceiver.name,
      })
      .from(schema.marketingFunding)
      .leftJoin(fundingSender, eq(schema.marketingFunding.senderId, fundingSender.id))
      .leftJoin(fundingReceiver, eq(schema.marketingFunding.receiverId, fundingReceiver.id))
      .where(whereClause);

    const [records, totalRows, sumRows] = await Promise.all([
      baseFrom.orderBy(desc(schema.marketingFunding.sentAt)).limit(input.limit).offset(offset),
      this.db
        .select({ count: count() })
        .from(schema.marketingFunding)
        .leftJoin(fundingSender, eq(schema.marketingFunding.senderId, fundingSender.id))
        .leftJoin(fundingReceiver, eq(schema.marketingFunding.receiverId, fundingReceiver.id))
        .where(whereClause),
      this.db
        .select({ total: sql<string>`COALESCE(SUM(${schema.marketingFunding.amount}), 0)::text` })
        .from(schema.marketingFunding)
        .leftJoin(fundingSender, eq(schema.marketingFunding.senderId, fundingSender.id))
        .leftJoin(fundingReceiver, eq(schema.marketingFunding.receiverId, fundingReceiver.id))
        .where(whereClause),
    ]);

    const total = Number(totalRows[0]?.count ?? 0);

    // When filtered to a single receiver, compute a running balance for each row.
    // Balance = cumulative received (oldest→newest) at the point of each transaction.
    // We query ALL disbursements for this receiver (not just the current page) to get
    // accurate running totals, then attach the balance to only the page's rows.
    let balanceByRowId: Map<string, string> | null = null;
    if (input.receiverId) {
      const runningRows = await this.db.execute<{ id: string; balanceAfter: string }>(sql`
        SELECT id, SUM(amount) OVER (ORDER BY sent_at ASC, id ASC)::text AS "balanceAfter"
        FROM marketing_funding
        WHERE receiver_id = ${input.receiverId}
          AND status = 'COMPLETED'
        ORDER BY sent_at DESC
      `);
      balanceByRowId = new Map(runningRows.map((r) => [r.id, r.balanceAfter]));
    }

    const enrichedRecords = records.map((r) => ({
      ...r,
      balanceAfter: balanceByRowId?.get(r.id) ?? null,
    }));

    return {
      records: enrichedRecords,
      pagination: { page: input.page, limit: input.limit, total },
      filteredTotalAmount: sumRows[0]?.total ?? '0',
    };
  }

  async fundingStatusCounts(input: FundingStatusCountsInput, branchId?: string | null, effectiveBranchIds?: string[] | null) {
    const fundingSender = alias(schema.users, 'funding_status_sender');
    const fundingReceiver = alias(schema.users, 'funding_status_receiver');

    const conditions: SQL[] = [];
    if (input.receiverId) {
      conditions.push(eq(schema.marketingFunding.receiverId, input.receiverId));
    }
    // Direction filter — used by the "Distributing" section to count outgoing-only transfers
    // (HoM disbursing to MBs). Mutually compatible with `receiverId` (both can constrain).
    if (input.senderId) {
      conditions.push(eq(schema.marketingFunding.senderId, input.senderId));
    }
    if (input.startDate) {
      conditions.push(gte(schema.marketingFunding.sentAt, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      conditions.push(lte(schema.marketingFunding.sentAt, nigeriaDayEnd(input.endDate)));
    }
    // Branch-scope: restrict to transfers where at least one party is a branch member.
    const branchUserIdsForCounts = await this.getBranchUserIds(branchId, effectiveBranchIds);
    if (branchUserIdsForCounts && branchUserIdsForCounts.length === 0) {
      return { SENT: 0, COMPLETED: 0, DISPUTED: 0, ALL: 0 };
    }
    if (branchUserIdsForCounts) {
      const partyInBranch = or(
        inArray(schema.marketingFunding.senderId, branchUserIdsForCounts),
        inArray(schema.marketingFunding.receiverId, branchUserIdsForCounts),
      );
      if (partyInBranch) conditions.push(partyInBranch);
    }
    const searchTrimmed = input.search?.trim();
    if (searchTrimmed) {
      if (trimmedSearchLooksLikeUuid(searchTrimmed)) {
        conditions.push(eq(schema.marketingFunding.id, searchTrimmed));
      } else {
        const searchOr = or(
          ilike(fundingSender.name, `%${searchTrimmed}%`),
          ilike(fundingReceiver.name, `%${searchTrimmed}%`),
        );
        if (searchOr) conditions.push(searchOr);
      }
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const rows = await this.db
      .select({
        status: schema.marketingFunding.status,
        c: count(),
      })
      .from(schema.marketingFunding)
      .leftJoin(fundingSender, eq(schema.marketingFunding.senderId, fundingSender.id))
      .leftJoin(fundingReceiver, eq(schema.marketingFunding.receiverId, fundingReceiver.id))
      .where(whereClause)
      .groupBy(schema.marketingFunding.status);

    const out = { SENT: 0, COMPLETED: 0, DISPUTED: 0, ALL: 0 };
    for (const r of rows) {
      const n = Number(r.c);
      if (r.status === 'SENT') out.SENT = n;
      else if (r.status === 'COMPLETED') out.COMPLETED = n;
      else if (r.status === 'DISPUTED') out.DISPUTED = n;
      else continue; // REVERSED: not part of ALL (matches listFunding's default view)
      out.ALL += n;
    }
    return out;
  }

  async fundingRequestStatusCounts(
    input: FundingRequestStatusCountsInput,
    user: {
      id: string;
      role: string;
      permissions?: string[];
      isMarketingTeamSupervisorOnActiveBranch?: boolean;
    },
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
  ) {
    const conditions: SQL[] = [];

    // Direction filters — `requesterId` ("My Requests" view) and `excludeSelfAsRequester`
    // ("MB Requests" inbox view, HoM-side) are mutually exclusive in practice; if both
    // are set the explicit `requesterId` wins. Anyone without funding-approve capability
    // sees only their own requests by default.
    const userPerms = (user.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const canApproveFunding =
      isAdminLevel(user) ||
      userPerms.includes(canonicalPermissionCode('marketing.funding.approve')) ||
      // Finance disburses against pending funding requests via
      // /admin/finance/disbursements — they need to see every request, not
      // just their own, even though the catalog reserves the legacy
      // `marketing.funding.approve` code for HoM (2026-05-05).
      userPerms.includes(canonicalPermissionCode('finance.disburse')) ||
      hasFinanceAccess(user);
    // Marketing-team supervisors don't hold `marketing.funding.approve` but
    // they DO act as the approver of inbox requests (CEO directive 2026-05-11).
    // Bypass the "own requests only" default so the inbox-pin from the
    // tRPC layer (`targetUserId = ctx.user.id`) drives the counts.
    const isMarketingSupervisor = user.isMarketingTeamSupervisorOnActiveBranch === true;
    if (input.requesterId) {
      conditions.push(eq(schema.marketingFundingRequests.requesterId, input.requesterId));
    } else if (input.excludeSelfAsRequester) {
      conditions.push(ne(schema.marketingFundingRequests.requesterId, user.id));
    } else if (!canApproveFunding && !isMarketingSupervisor) {
      // Default visibility for non-approvers (and non-supervisors): own requests only.
      conditions.push(eq(schema.marketingFundingRequests.requesterId, user.id));
    }
    if (input.requesterRole) {
      // Mirror listFundingRequests — subquery keeps it join-free so the count
      // query stays a plain aggregate over marketing_funding_requests.
      conditions.push(
        inArray(
          schema.marketingFundingRequests.requesterId,
          this.db
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(eq(schema.users.role, input.requesterRole)),
        ),
      );
    }
    // Migration 0106 — caller-supplied targetUserId (their inbox); legacy NULL-target
    // rows are included so pre-migration broadcasts remain visible to their historical
    // audience.
    if (input.targetUserId) {
      conditions.push(
        or(
          eq(schema.marketingFundingRequests.targetUserId, input.targetUserId),
          isNull(schema.marketingFundingRequests.targetUserId),
        ) as SQL,
      );
    }
    if (input.startDate) {
      conditions.push(gte(schema.marketingFundingRequests.createdAt, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      conditions.push(lte(schema.marketingFundingRequests.createdAt, nigeriaDayEnd(input.endDate)));
    }
    // Branch-scope: restrict to requests from branch members.
    const branchUserIds = await this.getBranchUserIds(branchId, effectiveBranchIds);
    if (branchUserIds && branchUserIds.length === 0) {
      return { PENDING: 0, APPROVED: 0, REJECTED: 0, ALL: 0 };
    }
    if (branchUserIds) {
      conditions.push(inArray(schema.marketingFundingRequests.requesterId, branchUserIds));
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const rows = await this.db
      .select({
        status: schema.marketingFundingRequests.status,
        c: count(),
        total: sql<string>`COALESCE(SUM(${schema.marketingFundingRequests.amount}), 0)`,
      })
      .from(schema.marketingFundingRequests)
      .where(whereClause)
      .groupBy(schema.marketingFundingRequests.status);

    const out = {
      PENDING: 0, APPROVED: 0, REJECTED: 0, ALL: 0,
      PENDING_AMOUNT: '0', APPROVED_AMOUNT: '0', REJECTED_AMOUNT: '0',
    };
    for (const r of rows) {
      const n = Number(r.c);
      if (r.status === 'PENDING') { out.PENDING = n; out.PENDING_AMOUNT = String(r.total); }
      else if (r.status === 'APPROVED') { out.APPROVED = n; out.APPROVED_AMOUNT = String(r.total); }
      else if (r.status === 'REJECTED') { out.REJECTED = n; out.REJECTED_AMOUNT = String(r.total); }
      out.ALL += n;
    }
    return out;
  }

  async getFundingSummary(
    branchId?: string | null,
    opts?: { restrictToReceiverIds?: string[]; restrictToReceiverRole?: string; startDate?: string; endDate?: string; excludePeerTransfers?: boolean },
    effectiveBranchIds?: string[] | null,
  ) {
    const emptyFundingSummary = {
      totalSent: '0', totalCompleted: '0', totalDisputed: '0',
      sentCount: 0, completedCount: 0, disputedCount: 0,
    };
    const branchUserIds = await this.getBranchUserIds(branchId, effectiveBranchIds);
    if (branchUserIds && branchUserIds.length === 0) {
      return emptyFundingSummary;
    }

    // Resolve role restriction to IDs if provided
    let restrict = opts?.restrictToReceiverIds;
    if (opts?.restrictToReceiverRole) {
      const roleUsers = await this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.role, opts.restrictToReceiverRole as typeof schema.users.role.enumValues[number]));
      const roleIds = roleUsers.map((u) => u.id);
      if (roleIds.length === 0) return emptyFundingSummary;
      restrict = restrict?.length
        ? restrict.filter((id) => roleIds.includes(id))
        : roleIds;
      if (restrict.length === 0) return emptyFundingSummary;
    }

    let receiverScope: SQL | undefined;
    if (branchUserIds && restrict?.length) {
      const intersect = branchUserIds.filter((id) => restrict.includes(id));
      if (intersect.length === 0) {
        return emptyFundingSummary;
      }
      receiverScope = inArray(schema.marketingFunding.receiverId, intersect);
    } else if (branchUserIds) {
      receiverScope = inArray(schema.marketingFunding.receiverId, branchUserIds);
    } else if (restrict?.length) {
      receiverScope = inArray(schema.marketingFunding.receiverId, restrict);
    }

    const dateConditions: SQL[] = [];
    if (opts?.startDate) {
      dateConditions.push(gte(schema.marketingFunding.sentAt, nigeriaDayStart(opts.startDate)));
    }
    if (opts?.endDate) {
      dateConditions.push(lte(schema.marketingFunding.sentAt, nigeriaDayEnd(opts.endDate)));
    }
    if (opts?.excludePeerTransfers) {
      // Match listFunding: keep peer transfers off the Finance Disbursements strip.
      dateConditions.push(
        sql`NOT EXISTS (
          SELECT 1 FROM ${schema.mbFundTransfers} mft
          WHERE mft.ledger_entry_id = ${schema.marketingFunding.id}
        )`,
      );
    }

    const rows = await this.db
      .select({
        totalSent: sql<string>`COALESCE(SUM(CASE WHEN ${schema.marketingFunding.status} = 'SENT' THEN ${schema.marketingFunding.amount} ELSE 0 END), 0)::text`,
        totalCompleted: sql<string>`COALESCE(SUM(CASE WHEN ${schema.marketingFunding.status} = 'COMPLETED' THEN ${schema.marketingFunding.amount} ELSE 0 END), 0)::text`,
        totalDisputed: sql<string>`COALESCE(SUM(CASE WHEN ${schema.marketingFunding.status} = 'DISPUTED' THEN ${schema.marketingFunding.amount} ELSE 0 END), 0)::text`,
        sentCount: sql<number>`COUNT(*) FILTER (WHERE ${schema.marketingFunding.status} = 'SENT')::int`,
        completedCount: sql<number>`COUNT(*) FILTER (WHERE ${schema.marketingFunding.status} = 'COMPLETED')::int`,
        disputedCount: sql<number>`COUNT(*) FILTER (WHERE ${schema.marketingFunding.status} = 'DISPUTED')::int`,
      })
      .from(schema.marketingFunding)
      .where(and(receiverScope, ...dateConditions));

    const r = rows[0];
    return {
      totalSent: r?.totalSent ?? '0',
      totalCompleted: r?.totalCompleted ?? '0',
      totalDisputed: r?.totalDisputed ?? '0',
      sentCount: r?.sentCount ?? 0,
      completedCount: r?.completedCount ?? 0,
      disputedCount: r?.disputedCount ?? 0,
    };
  }

  /**
   * Per-actor directional summary used by the Funding page top strip. Returns the totals
   * the actor cares about most: how much they've received in the period and (for HoM) how
   * much they've distributed. Pending mark-received and disputed counts are surfaced as
   * action signals so the UI can highlight items needing attention without a separate fetch.
   *
   * Period filter applies to `sent_at` (when the transfer was initiated). Branch scoping
   * does NOT apply — this is keyed entirely on the actor's own id (received TO them or
   * sent BY them), so cross-branch admin behaviour is irrelevant.
   */
  async fundingByDirectionSummary(
    actorId: string,
    input: { startDate?: string; endDate?: string },
    effectiveBranchIds?: string[] | null,
  ) {
    const dateConditions: SQL[] = [];
    if (input.startDate) {
      dateConditions.push(gte(schema.marketingFunding.sentAt, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      dateConditions.push(lte(schema.marketingFunding.sentAt, nigeriaDayEnd(input.endDate)));
    }

    // Company-group isolation: when effectiveBranchIds is set, only count funding
    // where the receiver belongs to one of the selected branches.
    const branchFilter: SQL[] = [];
    if (effectiveBranchIds && effectiveBranchIds.length > 0) {
      branchFilter.push(
        sql`${schema.marketingFunding.receiverId} IN (
          SELECT DISTINCT user_id FROM user_branches
          WHERE branch_id IN (${sql.join(effectiveBranchIds.map(id => sql`${id}`), sql`, `)})
        )`,
      );
    }

    // Total received: COMPLETED only — matches the balance formula so the strip tallies.
    // SENT transfers are not yet confirmed by the receiver, shown separately as "Pending Mark-Received".
    const incomingWhere = and(
      eq(schema.marketingFunding.receiverId, actorId),
      eq(schema.marketingFunding.status, 'COMPLETED'),
      ...dateConditions,
      ...branchFilter,
    );
    // Total distributed: SENT + COMPLETED + DISPUTED — all non-cancelled outflows (money left sender's hands).
    const outgoingWhere = and(
      eq(schema.marketingFunding.senderId, actorId),
      inArray(schema.marketingFunding.status, ['SENT', 'COMPLETED', 'DISPUTED']),
      ...dateConditions,
      ...branchFilter,
    );

    const [received, distributed, pendingReceiveRow, disputedReceiveRow, disputedSendRow] =
      await Promise.all([
        this.db
          .select({ total: sum(schema.marketingFunding.amount), c: count() })
          .from(schema.marketingFunding)
          .where(incomingWhere),
        this.db
          .select({ total: sum(schema.marketingFunding.amount), c: count() })
          .from(schema.marketingFunding)
          .where(outgoingWhere),
        this.db
          .select({ c: count(), total: sum(schema.marketingFunding.amount) })
          .from(schema.marketingFunding)
          .where(
            and(
              eq(schema.marketingFunding.receiverId, actorId),
              eq(schema.marketingFunding.status, 'SENT'),
              ...dateConditions,
            ),
          ),
        this.db
          .select({ c: count() })
          .from(schema.marketingFunding)
          .where(
            and(
              eq(schema.marketingFunding.receiverId, actorId),
              eq(schema.marketingFunding.status, 'DISPUTED'),
              ...dateConditions,
            ),
          ),
        this.db
          .select({ c: count() })
          .from(schema.marketingFunding)
          .where(
            and(
              eq(schema.marketingFunding.senderId, actorId),
              eq(schema.marketingFunding.status, 'DISPUTED'),
              ...dateConditions,
            ),
          ),
      ]);

    const refunds = await this.refundDirectionSummary(input, { actorId });

    return {
      totalReceived: received[0]?.total ?? '0',
      receivedCount: Number(received[0]?.c ?? 0),
      totalDistributed: distributed[0]?.total ?? '0',
      distributedCount: Number(distributed[0]?.c ?? 0),
      pendingMarkReceived: Number(pendingReceiveRow[0]?.c ?? 0),
      pendingMarkReceivedAmount: pendingReceiveRow[0]?.total ?? '0',
      disputedAsReceiver: Number(disputedReceiveRow[0]?.c ?? 0),
      disputedAsSender: Number(disputedSendRow[0]?.c ?? 0),
      ...refunds,
    };
  }

  /**
   * Refund totals for the Funding summary strip (mig 0361). Completed refunds
   * only, dated by completion, kept apart from funding received / distributed
   * so a refund is never counted as new funding.
   *   refundsMade      = refunds completed BY the actor (or anyone in scope)
   *   refundsReceived  = refunds completed TO the actor (or anyone in scope)
   *   refundsToReview  = PENDING + APPROVED refunds waiting on the actor (or scope)
   */
  private async refundDirectionSummary(
    input: { startDate?: string; endDate?: string },
    who: { actorId: string } | { scopeUserIds: string[] | null },
  ): Promise<{ refundsMade: string; refundsMadeCount: number; refundsReceived: string; refundsReceivedCount: number; refundsToReview: number }> {
    const r = schema.marketingFundingRefunds;
    const dates: SQL[] = [];
    if (input.startDate) dates.push(gte(r.completedAt, nigeriaDayStart(input.startDate)));
    if (input.endDate) dates.push(lte(r.completedAt, nigeriaDayEnd(input.endDate)));
    const empty = { refundsMade: '0', refundsMadeCount: 0, refundsReceived: '0', refundsReceivedCount: 0, refundsToReview: 0 };
    let made: SQL | undefined;
    let got: SQL | undefined;
    let review: SQL | undefined;
    if ('actorId' in who) {
      made = eq(r.refunderId, who.actorId);
      got = eq(r.funderId, who.actorId);
      review = eq(r.funderId, who.actorId);
    } else if (who.scopeUserIds) {
      if (who.scopeUserIds.length === 0) return empty;
      made = inArray(r.refunderId, who.scopeUserIds);
      got = inArray(r.funderId, who.scopeUserIds);
      review = or(inArray(r.refunderId, who.scopeUserIds), inArray(r.funderId, who.scopeUserIds));
    }
    const [madeRow, gotRow, reviewRow] = await Promise.all([
      this.db.select({ total: sum(r.amount), c: count() }).from(r).where(and(eq(r.status, 'COMPLETED'), made, ...dates)),
      this.db.select({ total: sum(r.amount), c: count() }).from(r).where(and(eq(r.status, 'COMPLETED'), got, ...dates)),
      this.db.select({ c: count() }).from(r).where(and(inArray(r.status, ['PENDING', 'APPROVED']), review)),
    ]);
    return {
      refundsMade: madeRow[0]?.total ?? '0',
      refundsMadeCount: Number(madeRow[0]?.c ?? 0),
      refundsReceived: gotRow[0]?.total ?? '0',
      refundsReceivedCount: Number(gotRow[0]?.c ?? 0),
      refundsToReview: Number(reviewRow[0]?.c ?? 0),
    };
  }

  /**
   * Org-wide direction summary for admin-class users. Shows all COMPLETED transfers as
   * "received" and all outbound (SENT+COMPLETED+DISPUTED) as "distributed" across all users.
   */
  async fundingByDirectionSummaryOrgWide(
    input: { startDate?: string; endDate?: string },
    effectiveBranchIds?: string[] | null,
  ) {
    const dateConditions: SQL[] = [];
    if (input.startDate) dateConditions.push(gte(schema.marketingFunding.sentAt, nigeriaDayStart(input.startDate)));
    if (input.endDate) dateConditions.push(lte(schema.marketingFunding.sentAt, nigeriaDayEnd(input.endDate)));

    const branchFilter: SQL[] = [];
    if (effectiveBranchIds && effectiveBranchIds.length > 0) {
      branchFilter.push(
        sql`${schema.marketingFunding.receiverId} IN (
          SELECT DISTINCT user_id FROM user_branches
          WHERE branch_id IN (${sql.join(effectiveBranchIds.map(id => sql`${id}`), sql`, `)})
        )`,
      );
    }

    const [received, distributed, pendingRow, disputedRow] = await Promise.all([
      this.db
        .select({ total: sum(schema.marketingFunding.amount), c: count() })
        .from(schema.marketingFunding)
        .where(and(eq(schema.marketingFunding.status, 'COMPLETED'), ...dateConditions, ...branchFilter)),
      this.db
        .select({ total: sum(schema.marketingFunding.amount), c: count() })
        .from(schema.marketingFunding)
        .where(and(inArray(schema.marketingFunding.status, ['SENT', 'COMPLETED', 'DISPUTED']), ...dateConditions, ...branchFilter)),
      this.db
        .select({ c: count(), total: sum(schema.marketingFunding.amount) })
        .from(schema.marketingFunding)
        .where(and(eq(schema.marketingFunding.status, 'SENT'), ...dateConditions, ...branchFilter)),
      this.db
        .select({ c: count() })
        .from(schema.marketingFunding)
        .where(and(eq(schema.marketingFunding.status, 'DISPUTED'), ...dateConditions, ...branchFilter)),
    ]);

    const scopeUserIds =
      effectiveBranchIds && effectiveBranchIds.length > 0
        ? await this.getBranchUserIds(null, effectiveBranchIds)
        : null;
    const refunds = await this.refundDirectionSummary(input, { scopeUserIds });

    return {
      totalReceived: received[0]?.total ?? '0',
      receivedCount: Number(received[0]?.c ?? 0),
      totalDistributed: distributed[0]?.total ?? '0',
      distributedCount: Number(distributed[0]?.c ?? 0),
      pendingMarkReceived: Number(pendingRow[0]?.c ?? 0),
      pendingMarkReceivedAmount: pendingRow[0]?.total ?? '0',
      disputedAsReceiver: Number(disputedRow[0]?.c ?? 0),
      disputedAsSender: 0,
      ...refunds,
    };
  }

  /**
   * Funding balance for one user: COMPLETED received − COMPLETED distributed − non-REJECTED ad spend.
   * Expenses deduct immediately on creation (PENDING + APPROVED both count); only REJECTED
   * entries are excluded — effectively "returned" to the balance.
   */
  async getFundingBalance(
    userId: string,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    dateRange?: { startDate?: string; endDate?: string },
  ): Promise<{
    totalReceived: string;
    totalDistributed: string;
    totalSpend: string;
    balance: string;
    /** Refund + adjustment terms (mig 0361), already included in `balance`. */
    refundsHeld: string;
    refundsOut: string;
    refundsIn: string;
    credits: string;
    debits: string;
  }> {
    const branchCampaignIds = await this.getBranchCampaignIds(branchId, effectiveBranchIds);
    // A branch with no campaigns has no campaign spend in scope, but the person's
    // funding still counts. (Returning all zeros here showed a funded Head of
    // Marketing a ₦0 balance.) Spend logged without a campaign still applies.
    const noCampaigns = !!branchCampaignIds && branchCampaignIds.length === 0;

    const fundingDateConds: SQL[] = [];
    const spendDateConds: SQL[] = [];
    if (dateRange?.startDate) {
      fundingDateConds.push(gte(schema.marketingFunding.sentAt, nigeriaDayStart(dateRange.startDate)));
      spendDateConds.push(gte(schema.adSpendLogs.spendDate, nigeriaDayStart(dateRange.startDate)));
    }
    if (dateRange?.endDate) {
      fundingDateConds.push(lte(schema.marketingFunding.sentAt, nigeriaDayEnd(dateRange.endDate)));
      spendDateConds.push(lte(schema.adSpendLogs.spendDate, nigeriaDayEnd(dateRange.endDate)));
    }

    // Match the enforcement logic in computeMarketingDisbursableInTx:
    // - Received: COMPLETED only (receiver must mark-received first)
    // - Distributed: SENT + COMPLETED + DISPUTED (all non-cancelled outflows)
    // - Spend: non-REJECTED (PENDING + APPROVED)
    const [receivedRow, distributedRow, spendRow] = await Promise.all([
      this.db
        .select({ total: sum(schema.marketingFunding.amount) })
        .from(schema.marketingFunding)
        .where(
          and(
            eq(schema.marketingFunding.receiverId, userId),
            eq(schema.marketingFunding.status, 'COMPLETED'),
            ...fundingDateConds,
          ),
        )
        .then((r) => r[0]),
      this.db
        .select({ total: sum(schema.marketingFunding.amount) })
        .from(schema.marketingFunding)
        .where(
          and(
            eq(schema.marketingFunding.senderId, userId),
            inArray(schema.marketingFunding.status, ['SENT', 'COMPLETED', 'DISPUTED']),
            ...fundingDateConds,
          ),
        )
        .then((r) => r[0]),
      this.db
        .select({ total: sum(schema.adSpendLogs.spendAmount) })
        .from(schema.adSpendLogs)
        .where(
          and(
            eq(schema.adSpendLogs.mediaBuyerId, userId),
            inArray(schema.adSpendLogs.status, ['PENDING', 'APPROVED']),
            noCampaigns
              ? isNull(schema.adSpendLogs.campaignId)
              : branchCampaignIds
                ? or(inArray(schema.adSpendLogs.campaignId, branchCampaignIds), isNull(schema.adSpendLogs.campaignId))
                : undefined,
            ...spendDateConds,
          ),
        )
        .then((r) => r[0]),
    ]);

    const totalReceived = receivedRow?.total ?? '0';
    const totalDistributed = distributedRow?.total ?? '0';
    const totalSpend = spendRow?.total ?? '0';
    const extra = await loadFundingExtraTermsForUser(this.db, userId, {
      start: dateRange?.startDate ? nigeriaDayStart(dateRange.startDate) : undefined,
      end: dateRange?.endDate ? nigeriaDayEnd(dateRange.endDate) : undefined,
    });
    // Show actual balance (can be negative for historical overspend).
    const balance = String(
      Number(totalReceived) - Number(totalDistributed) - Number(totalSpend) + extraNet(extra),
    );

    return {
      totalReceived,
      totalDistributed,
      totalSpend,
      balance,
      refundsHeld: String(extra.refundsHeld),
      refundsOut: String(extra.refundsOut),
      refundsIn: String(extra.refundsIn),
      credits: String(extra.credits),
      debits: String(extra.debits),
    };
  }

  /**
   * List funding balances for recipient users. Scoped by caller role:
   * - HEAD_OF_MARKETING: self + all Media Buyers
   * - SUPER_ADMIN / FINANCE_OFFICER: all Head of Marketing + all Media Buyers
   */
  async listFundingBalances(
    caller: { id: string; role: string; permissions?: string[] },
    branchId?: string | null,
    opts?: { activeOnly?: boolean; /** Pre-resolved user IDs to restrict to (e.g. supervisor team scope). */ restrictToUserIds?: string[]; startDate?: string; endDate?: string },
    effectiveBranchIds?: string[] | null,
  ): Promise<
    Array<{
      userId: string;
      name: string;
      role: string;
      isActive: boolean;
      isTeamSupervisor: boolean;
      totalReceived: string;
      totalDistributed: string;
      totalSpend: string;
      spendBreakdown: {
        approvedAdSpend: string;
        pendingAdSpend: string;
        otherExpenses: string;
      };
      balance: string;
      refunds: { held: string; out: string; in: string };
      adjustmentsNet: string;
    }>
  > {
    // `activeOnly` drops DEACTIVATED / ARCHIVED *zero-balance* ghost rows so the
    // Team Analysis roster matches `getMediaBuyerLeaderboard` (ACTIVE-only): a
    // deactivated MB with funding ₦0 and dashes for every metric is just noise.
    // A deactivated recipient still holding money (non-zero balance) is ALWAYS
    // kept — regardless of `activeOnly` — so outstanding funds surface identically
    // on every surface (fixes the Team-card vs Funding-strip total mismatch).
    // Finance/report callers leave `activeOnly` off, so they additionally see
    // zero-balance deactivated recipients too.
    const activeOnly = opts?.activeOnly === true;
    const restrictToUserIds = opts?.restrictToUserIds;
    const recipientUserIds: string[] = [];

    // When the caller already resolved a team scope (e.g. supervisor's team),
    // skip the internal user resolution and use those IDs directly.
    if (restrictToUserIds && restrictToUserIds.length > 0) {
      recipientUserIds.push(...restrictToUserIds);
    } else {
    const callerPerms = (caller.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const hasGlobalView =
      isAdminLevel(caller) ||
      callerPerms.includes(canonicalPermissionCode('finance.read')) ||
      callerPerms.includes(canonicalPermissionCode('marketing.scope.global'));

    // NOTE: `activeOnly` is NOT applied here as a hard status filter. A DEACTIVATED
    // recipient can still hold real unspent company money (non-zero balance) that
    // must stay visible for recovery/reconciliation, and the two surfaces that pass
    // `activeOnly` (Team Analysis card + Funding "MB Balance" strip) were showing
    // different totals because one dropped such a recipient and the other kept them.
    // Instead we fetch everyone and, when `activeOnly` is set, drop only the
    // *zero-balance* deactivated "ghost" rows at the end (see result filter below).
    if (hasGlobalView) {
      const recipients = await this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(inArray(schema.users.role, ['HEAD_OF_MARKETING', 'MEDIA_BUYER']));
      recipientUserIds.push(...recipients.map((r) => r.id));
    } else {
      // Non-global viewer (e.g. HoM without scope.global, or branch-scoped marketing reader)
      // sees themselves plus all Media Buyers (they fund MBs).
      recipientUserIds.push(caller.id);
      const mediaBuyers = await this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.role, 'MEDIA_BUYER'));
      for (const u of mediaBuyers) {
        if (u.id !== caller.id) recipientUserIds.push(u.id);
      }
    }

    const holdsTeamOverview =
      caller.role === 'HEAD_OF_MARKETING' ||
      callerPerms.includes(canonicalPermissionCode('marketing.teamOverview'));
    if (!hasGlobalView && branchId && !holdsTeamOverview && !isAdminLevel({ role: caller.role })) {
      const supervisedMb = await this.branchTeams.listSupervisedUserIds(caller.id, branchId, 'MARKETING');
      if (supervisedMb.length > 0) {
        const keep = new Set<string>([caller.id, ...supervisedMb]);
        const narrowed = recipientUserIds.filter((id) => keep.has(id));
        recipientUserIds.length = 0;
        recipientUserIds.push(...narrowed);
      }
    }
    } // end else (no restrictToUserIds)

    const branchUserIds = await this.getBranchUserIds(branchId, effectiveBranchIds);
    if (branchUserIds) {
      const allowed = new Set(branchUserIds);
      const filtered = recipientUserIds.filter((id) => allowed.has(id));
      recipientUserIds.length = 0;
      recipientUserIds.push(...filtered);
    }

    if (recipientUserIds.length === 0) {
      return [];
    }

    // Match the enforcement logic in computeMarketingDisbursableInTx / getFundingBalance:
    // - Received: COMPLETED only (receiver must mark-received first)
    // - Distributed: SENT + COMPLETED + DISPUTED (all non-cancelled outflows)
    // - Spend: PENDING + APPROVED (pending deducts immediately; REJECTED excluded)
    // Date conditions: funding filtered by sentAt, spend filtered by spendDate.
    const fundingDateConds: SQL[] = [];
    const spendDateConds: SQL[] = [];
    if (opts?.startDate) {
      fundingDateConds.push(gte(schema.marketingFunding.sentAt, nigeriaDayStart(opts.startDate)));
      spendDateConds.push(gte(schema.adSpendLogs.spendDate, nigeriaDayStart(opts.startDate)));
    }
    if (opts?.endDate) {
      fundingDateConds.push(lte(schema.marketingFunding.sentAt, nigeriaDayEnd(opts.endDate)));
      spendDateConds.push(lte(schema.adSpendLogs.spendDate, nigeriaDayEnd(opts.endDate)));
    }

    const [fundingByReceiver, fundingBySender, spendByMediaBuyer, userRows] = await Promise.all([
      this.db
        .select({
          receiverId: schema.marketingFunding.receiverId,
          total: sum(schema.marketingFunding.amount),
        })
        .from(schema.marketingFunding)
        .where(
          and(
            inArray(schema.marketingFunding.receiverId, recipientUserIds),
            eq(schema.marketingFunding.status, 'COMPLETED'),
            ...fundingDateConds,
          ),
        )
        .groupBy(schema.marketingFunding.receiverId),
      this.db
        .select({
          senderId: schema.marketingFunding.senderId,
          total: sum(schema.marketingFunding.amount),
        })
        .from(schema.marketingFunding)
        .where(
          and(
            inArray(schema.marketingFunding.senderId, recipientUserIds),
            inArray(schema.marketingFunding.status, ['SENT', 'COMPLETED', 'DISPUTED']),
            ...fundingDateConds,
          ),
        )
        .groupBy(schema.marketingFunding.senderId),
      // Ad spend is NOT branch-filtered here — each user's balance must match
      // what they see on their own Funding page (which uses getFundingBalance
      // under their own branch context). Applying the CALLER's branch would
      // exclude spend logged under a different branch's campaigns and inflate
      // the balance compared to the recipient's own view.
      // Spend: PENDING + APPROVED (same as getFundingBalance / computeMarketingDisbursableInTx).
      // Pending expenses deduct immediately; only REJECTED is excluded.
      // Grouped by (isAdSpend, status) so we can hand the UI a breakdown of what
      // makes up `totalSpend` — approved ad spend + pending ad spend + other
      // (non-AD_SPEND) expenses. The three buckets sum back to `totalSpend`, which
      // is why "Total Spent" on Team Analysis can exceed the "Ad Spend" column.
      this.db
        .select({
          mediaBuyerId: schema.adSpendLogs.mediaBuyerId,
          isAdSpend: sql<boolean>`${schema.adSpendLogs.category} = 'AD_SPEND'`,
          status: schema.adSpendLogs.status,
          total: sum(schema.adSpendLogs.spendAmount),
        })
        .from(schema.adSpendLogs)
        .where(
          and(
            inArray(schema.adSpendLogs.mediaBuyerId, recipientUserIds),
            inArray(schema.adSpendLogs.status, ['PENDING', 'APPROVED']),
            ...spendDateConds,
          ),
        )
        .groupBy(
          schema.adSpendLogs.mediaBuyerId,
          sql`${schema.adSpendLogs.category} = 'AD_SPEND'`,
          schema.adSpendLogs.status,
        ),
      this.db
        .select({ id: schema.users.id, name: schema.users.name, role: schema.users.role, isTeamSupervisor: schema.users.isTeamSupervisor, status: schema.users.status })
        .from(schema.users)
        .where(inArray(schema.users.id, recipientUserIds)),
    ]);
    // Refunds + approved adjustments (mig 0361), same window as the funding dates.
    const extraByUser = await loadFundingExtraTerms(this.db, recipientUserIds, {
      start: opts?.startDate ? nigeriaDayStart(opts.startDate) : undefined,
      end: opts?.endDate ? nigeriaDayEnd(opts.endDate) : undefined,
    });

    const receivedMap = new Map<string, string>();
    for (const r of fundingByReceiver) {
      receivedMap.set(r.receiverId, r.total ?? '0');
    }
    const distributedMap = new Map<string, string>();
    for (const r of fundingBySender) {
      distributedMap.set(r.senderId, r.total ?? '0');
    }
    // Total spend + its breakdown buckets, per media buyer.
    const spendMap = new Map<string, number>();
    const approvedAdSpendMap = new Map<string, number>();
    const pendingAdSpendMap = new Map<string, number>();
    const otherExpensesMap = new Map<string, number>();
    for (const s of spendByMediaBuyer) {
      const amt = Number(s.total ?? '0');
      spendMap.set(s.mediaBuyerId, (spendMap.get(s.mediaBuyerId) ?? 0) + amt);
      if (s.isAdSpend) {
        if (s.status === 'APPROVED') {
          approvedAdSpendMap.set(s.mediaBuyerId, (approvedAdSpendMap.get(s.mediaBuyerId) ?? 0) + amt);
        } else {
          pendingAdSpendMap.set(s.mediaBuyerId, (pendingAdSpendMap.get(s.mediaBuyerId) ?? 0) + amt);
        }
      } else {
        otherExpensesMap.set(s.mediaBuyerId, (otherExpensesMap.get(s.mediaBuyerId) ?? 0) + amt);
      }
    }

    const result: Array<{
      userId: string;
      name: string;
      role: string;
      isActive: boolean;
      isTeamSupervisor: boolean;
      totalReceived: string;
      totalDistributed: string;
      totalSpend: string;
      /** Breakdown of `totalSpend` (approved ad spend + pending ad spend + other = total). */
      spendBreakdown: {
        approvedAdSpend: string;
        pendingAdSpend: string;
        otherExpenses: string;
      };
      balance: string;
      /** Refunds + adjustments (mig 0361), already included in `balance`. */
      refunds: { held: string; out: string; in: string };
      adjustmentsNet: string;
    }> = [];
    for (const u of userRows) {
      const totalReceived = receivedMap.get(u.id) ?? '0';
      const totalDistributed = distributedMap.get(u.id) ?? '0';
      const totalSpend = String(spendMap.get(u.id) ?? 0);
      const extra: FundingExtraTerms = extraByUser.get(u.id) ?? emptyExtraTerms();
      const balance = String(
        Number(totalReceived) - Number(totalDistributed) - Number(totalSpend) + extraNet(extra),
      );
      // `activeOnly` drops DEACTIVATED / ARCHIVED "ghost" rows (funding ₦0, dashes
      // for every metric) so the roster matches the ACTIVE-only leaderboard — BUT a
      // deactivated recipient still holding money (non-zero balance) must remain
      // visible so their outstanding funds surface consistently on every surface.
      if (activeOnly && u.status !== 'ACTIVE' && Number(balance) === 0) {
        continue;
      }
      result.push({
        userId: u.id,
        name: u.name,
        role: u.role,
        /** Account is ACTIVE (a deactivated recipient stays listed while holding money). */
        isActive: u.status === 'ACTIVE',
        isTeamSupervisor: u.isTeamSupervisor,
        totalReceived,
        totalDistributed,
        totalSpend,
        spendBreakdown: {
          approvedAdSpend: String(approvedAdSpendMap.get(u.id) ?? 0),
          pendingAdSpend: String(pendingAdSpendMap.get(u.id) ?? 0),
          otherExpenses: String(otherExpensesMap.get(u.id) ?? 0),
        },
        balance,
        refunds: { held: String(extra.refundsHeld), out: String(extra.refundsOut), in: String(extra.refundsIn) },
        adjustmentsNet: String(extra.credits - extra.debits),
      });
    }

    return result.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Get funding balance for a user with caller authorization.
   * Allowed: own balance; HoM viewing MB; SA/FO viewing any; users.read viewing HoM/MB.
   */
  async getFundingBalanceWithAuth(
    userId: string,
    caller: { id: string; role: string; permissions?: string[] },
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
  ): Promise<{ totalReceived: string; totalDistributed: string; totalSpend: string; balance: string }> {
    const [target] = await this.db
      .select({ role: schema.users.role })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);

    if (!target) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
    }

    const targetRole = target.role;
    const isRecipient = targetRole === 'HEAD_OF_MARKETING' || targetRole === 'MEDIA_BUYER';
    if (!isRecipient) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Funding balance is only available for Head of Marketing or Media Buyer',
      });
    }

    if (caller.id === userId) {
      return this.getFundingBalance(userId, branchId, effectiveBranchIds);
    }
    const balancePerms = (caller.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const hasBalancePerm = (code: string) =>
      isAdminLevel(caller) || balancePerms.includes(canonicalPermissionCode(code));
    // Anyone with finance read, marketing org-wide scope, or general user-read can view a
    // recipient's funding balance. HoM-can-view-MB is captured by `marketing.scope.global`.
    if (
      hasBalancePerm('finance.read') ||
      hasBalancePerm('marketing.scope.global') ||
      hasBalancePerm('users.read')
    ) {
      return this.getFundingBalance(userId, branchId, effectiveBranchIds);
    }

    throw new TRPCError({
      code: 'FORBIDDEN',
      message: "You do not have permission to view this user's funding balance",
    });
  }

  /**
   * Media Buyer or Head of Marketing requests funds. Persists the request.
   * Media Buyer → notifies Head of Marketing. Head of Marketing → notifies SuperAdmin + Finance Officer.
   */
  /**
   * List recipient candidates for a funding request (Migration 0106). Returned
   * in the order the UI should preselect them — for MBs, the HoM in their
   * branch comes first; for HoMs, the first FINANCE_OFFICER.
   *
   * The Finance "hat" pattern was retired in migration 0101, so Finance is
   * identified solely by `role === 'FINANCE_OFFICER'`.
   */
  async listFundingRequestRecipients(
    requesterRole: 'MEDIA_BUYER' | 'HEAD_OF_MARKETING',
    branchId: string | null | undefined,
    /**
     * MB requester id — when supplied alongside a `branchId`, the picker also
     * surfaces the requester's marketing-team supervisor(s) on that branch
     * and marks the supervisor as the preselected default. Falls back to the
     * legacy "HoM is the default" behavior when no supervisor exists.
     */
    requesterId?: string,
    /**
     * All branch IDs the requester is assigned to. When `branchId` is null
     * ("All branches" view), we still scope HoM candidates to branches the
     * requester actually belongs to — not every HoM in the org.
     */
    requesterBranchIds?: string[],
  ): Promise<
    Array<{
      id: string;
      name: string;
      role: string;
      isFinance: boolean;
      /** True when this row is the requester's marketing-team supervisor on
       *  the active branch — drives the "Team supervisor" UI label and is
       *  given highest sort/preselect priority. */
      isSupervisor: boolean;
      isPreferred: boolean;
      branchId: string | null;
    }>
  > {
    // A normal Media Buyer requests funding from their team supervisor or Head
    // of Marketing — never directly from a Finance Officer. Finance disburses
    // to HoMs only; the HoM then funds their Media Buyers.
    const allowedRoles: Array<'FINANCE_OFFICER' | 'HEAD_OF_MARKETING' | 'MEDIA_BUYER' | 'SUPER_ADMIN' | 'ADMIN'> =
      requesterRole === 'MEDIA_BUYER'
        ? ['HEAD_OF_MARKETING', 'MEDIA_BUYER']
        : ['FINANCE_OFFICER', 'SUPER_ADMIN', 'ADMIN'];

    // Resolve the requester's marketing supervisors on this branch. When
    // present, they become the preferred recipients; HoM stays in the list
    // as a secondary option.
    const supervisorIdsSet = new Set<string>();
    if (requesterRole === 'MEDIA_BUYER' && requesterId && branchId) {
      const ids = await this.branchTeams.listSupervisorIdsForUser(
        requesterId,
        branchId,
        'MARKETING',
      );
      for (const id of ids) supervisorIdsSet.add(id);
    }

    // Resolve the set of user-ids that belong to the requester's branch(es)
    // via both `user_branches` (multi-branch assignments) AND `primaryBranchId`.
    // When branchId is set → scope to that single branch.
    // When branchId is null ("All branches") → union across ALL branches the
    // requester is assigned to. "All branches" means "all MY branches", not
    // every branch in the org.
    let branchUserIdSet: Set<string> | null = null;
    if (branchId) {
      const ids = await this.getBranchUserIds(branchId);
      branchUserIdSet = ids ? new Set(ids) : null;
    } else if (requesterBranchIds && requesterBranchIds.length > 0) {
      const allIds = await Promise.all(
        requesterBranchIds.map((bid) => this.getBranchUserIds(bid)),
      );
      const merged = new Set<string>();
      for (const ids of allIds) {
        if (ids) for (const id of ids) merged.add(id);
      }
      if (merged.size > 0) branchUserIdSet = merged;
    }

    const rows = await this.db
      .select({
        id: schema.users.id,
        name: schema.users.name,
        role: schema.users.role,
        primaryBranchId: schema.users.primaryBranchId,
        status: schema.users.status,
      })
      .from(schema.users)
      .where(
        and(eq(schema.users.status, 'ACTIVE' as const), inArray(schema.users.role, allowedRoles)),
      );

    const hasSupervisor = supervisorIdsSet.size > 0;

    return rows
      .filter((r) => {
        // Finance / SuperAdmin / Admin are valid recipients for HoM requesters
        // only — a normal Media Buyer cannot request funding directly from them.
        if (hasFinanceAccess(r)) {
          return requesterRole !== 'MEDIA_BUYER';
        }
        if (requesterRole !== 'MEDIA_BUYER') return false;
        // Marketing-team supervisor on this branch — the new preferred path.
        if (r.role === 'MEDIA_BUYER') return supervisorIdsSet.has(r.id);
        // HoM target — branch must match (via user_branches OR primaryBranchId).
        if (r.role !== 'HEAD_OF_MARKETING') return false;
        if (!branchUserIdSet) return true;
        return branchUserIdSet.has(r.id);
      })
      .map((r) => {
        const isFinance = hasFinanceAccess(r);
        const isHoM = r.role === 'HEAD_OF_MARKETING';
        const isSupervisor = supervisorIdsSet.has(r.id);
        // Preferred / preselected order:
        //   MB requester w/ supervisor → supervisor wins
        //   MB requester w/o supervisor → HoM (legacy)
        //   HoM requester → first Finance Officer
        const isPreferred =
          requesterRole === 'MEDIA_BUYER'
            ? hasSupervisor
              ? isSupervisor
              : isHoM
            : isFinance;
        return {
          id: r.id,
          name: r.name,
          role: r.role,
          isFinance,
          isSupervisor,
          isPreferred,
          branchId: r.primaryBranchId ?? null,
        };
      })
      .sort((a, b) => {
        // Supervisors first, then other preferred, then alphabetical.
        if (a.isSupervisor && !b.isSupervisor) return -1;
        if (!a.isSupervisor && b.isSupervisor) return 1;
        if (a.isPreferred && !b.isPreferred) return -1;
        if (!a.isPreferred && b.isPreferred) return 1;
        return a.name.localeCompare(b.name);
      });
  }

  async requestFunding(
    amount: number,
    reason: string,
    requesterId: string,
    requesterRole: 'MEDIA_BUYER' | 'HEAD_OF_MARKETING',
    branchId?: string | null,
    targetUserId?: string,
  ) {
    const branchUserIds = await this.getBranchUserIds(branchId);
    if (branchUserIds && !branchUserIds.includes(requesterId)) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Requester is not in the active branch' });
    }

    // ── Validate the target recipient (CEO directive 2026-05-03 / migration 0106) ──
    // Allowed targets per requester role:
    //   MB → their marketing-team supervisor, or HEAD_OF_MARKETING in the same
    //        branch. A normal Media Buyer can NOT request from Finance directly.
    //   HoM → any FINANCE_OFFICER (org-wide)
    // When `targetUserId` is omitted we fall back to the legacy broadcast flow
    // (HoM-by-role for MB; Finance + SuperAdmin for HoM) — keeps older clients
    // working until they ship the new dropdown.
    let validatedTargetUserId: string | null = null;
    if (targetUserId) {
      const [target] = await this.db
        .select({
          id: schema.users.id,
          role: schema.users.role,
          primaryBranchId: schema.users.primaryBranchId,
        })
        .from(schema.users)
        .where(eq(schema.users.id, targetUserId))
        .limit(1);
      if (!target) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Recipient not found' });
      }
      const targetIsFinance = hasFinanceAccess(target);
      const targetIsHoM = target.role === 'HEAD_OF_MARKETING';
      const targetIsMediaBuyer = target.role === 'MEDIA_BUYER';
      const requesterIsMb = requesterRole === 'MEDIA_BUYER';
      // MB → another MEDIA_BUYER is allowed when that MB is the requester's
      // marketing-team supervisor on the same branch (CEO directive 2026-05-11
      // — supervisors are the new default funding-approval recipient for MBs
      // on supervised teams).
      let targetIsSupervisor = false;
      if (requesterIsMb && targetIsMediaBuyer && branchId) {
        targetIsSupervisor = await this.branchTeams.isMarketingSupervisorOf(
          target.id,
          requesterId,
          branchId,
        );
      }
      // Finance / Admin / SuperAdmin are valid targets for HoM requesters;
      // a normal Media Buyer must route through their supervisor / Head of Marketing.
      const targetIsAdminLevel = ['SUPER_ADMIN', 'ADMIN'].includes(target.role);
      const nonMbTargetAllowed = !requesterIsMb && (targetIsFinance || targetIsAdminLevel);
      const mbMarketingTargetAllowed =
        requesterIsMb && (targetIsHoM || targetIsSupervisor);
      if (!nonMbTargetAllowed && !mbMarketingTargetAllowed) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: requesterIsMb
            ? 'Funding requests must be sent to your team supervisor or Head of Marketing'
            : 'Funding requests must be sent to a Finance Officer, Admin, or Super Admin',
        });
      }
      // Branch check for HoM targets only — Finance is org-wide; the supervisor
      // path already enforced same-branch via `isMarketingSupervisorOf`.
      // Check both `user_branches` and `primaryBranchId` so a HoM assigned to
      // multiple branches is reachable from any of them.
      if (targetIsHoM && branchId) {
        if (branchUserIds && !branchUserIds.includes(target.id)) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Recipient is not in your branch',
          });
        }
      }
      validatedTargetUserId = target.id;
    }

    const { request, requester } = await withActor(this.db, { id: requesterId }, async (tx) => {
      const rows = await tx
        .insert(schema.marketingFundingRequests)
        .values({
          requesterId,
          targetUserId: validatedTargetUserId ?? undefined,
          amount: sql`${amount}::numeric`,
          reason: reason.trim() || null,
          status: 'PENDING',
        })
        .returning();

      const inserted = rows[0];
      if (!inserted) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create funding request',
        });
      }

      const [foundRequester] = await tx
        .select({ name: schema.users.name })
        .from(schema.users)
        .where(eq(schema.users.id, requesterId))
        .limit(1);

      return { request: inserted, requester: foundRequester };
    });

    const name =
      requester?.name ??
      (requesterRole === 'HEAD_OF_MARKETING' ? 'Head of Marketing' : 'A Media Buyer');
    const bodySuffix = reason.trim() ? ` Reason: ${reason}` : '';
    const body = `${name} requested ₦${Number(amount).toLocaleString()}.${bodySuffix}`;

    if (validatedTargetUserId) {
      this.notifications.enqueueCreate({
        userId: validatedTargetUserId,
        type: 'funding:request',
        title: 'Funding request',
        body,
        data: { requesterId, amount, reason: reason || null, requestId: request.id },
      });
    } else if (requesterRole === 'HEAD_OF_MARKETING') {
      const bodyWithAction = `${body} Disburse via Finance → Disbursements.`;
      const payload = {
        type: 'funding:request' as const,
        title: 'Funding request',
        body: bodyWithAction,
        data: { requesterId, amount, reason: reason || null, requestId: request.id },
      };
      this.notifications.enqueueCreateForRole('SUPER_ADMIN', payload);
      this.notifications.enqueueCreateForRole('FINANCE_OFFICER', payload);
    } else {
      this.notifications.enqueueCreateForRole('HEAD_OF_MARKETING', {
        type: 'funding:request',
        title: 'Funding request',
        body,
        data: { requesterId, amount, reason: reason || null, requestId: request.id },
      });
    }

    return request;
  }

  /**
   * List funding requests. Media Buyer: only their own. HoM/Admin: can filter by requesterId or get all.
   */
  async listFundingRequests(
    input: {
      requesterId?: string;
      /** Caller id used when `excludeSelfAsRequester` is set (HoM's "MB Requests" inbox). */
      callerId?: string;
      excludeSelfAsRequester?: boolean;
      /** Migration 0106 — list only requests targeted at this user. When set together with
       *  `requesterId`, both apply (caller's own outbound requests will not match unless they
       *  targeted themselves, which the create flow disallows). */
      targetUserId?: string;
      /** When true, also include legacy NULL-target rows in the result set. Used by the
       *  inbox view so pre-migration broadcasts remain visible to their historical audience. */
      includeLegacyNullTarget?: boolean;
      /** Restrict to requests whose requester holds this role (Finance Disbursements
       *  page pins this to HEAD_OF_MARKETING). */
      requesterRole?: 'HEAD_OF_MARKETING' | 'MEDIA_BUYER';
      startDate?: string;
      endDate?: string;
      status?: 'PENDING' | 'APPROVED' | 'REJECTED';
      search?: string;
      page: number;
      limit: number;
    },
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
  ) {
    const conditions = [];
    if (input.requesterId) {
      conditions.push(eq(schema.marketingFundingRequests.requesterId, input.requesterId));
    } else if (input.excludeSelfAsRequester && input.callerId) {
      conditions.push(ne(schema.marketingFundingRequests.requesterId, input.callerId));
    }
    if (input.requesterRole) {
      // Subquery keeps this a single condition that works uniformly across the
      // rows query and the count query (neither needs an extra join).
      conditions.push(
        inArray(
          schema.marketingFundingRequests.requesterId,
          this.db
            .select({ id: schema.users.id })
            .from(schema.users)
            .where(eq(schema.users.role, input.requesterRole)),
        ),
      );
    }
    if (input.targetUserId) {
      conditions.push(
        input.includeLegacyNullTarget
          ? (or(
              eq(schema.marketingFundingRequests.targetUserId, input.targetUserId),
              isNull(schema.marketingFundingRequests.targetUserId),
            ) as SQL)
          : eq(schema.marketingFundingRequests.targetUserId, input.targetUserId),
      );
    }
    if (input.startDate) {
      conditions.push(gte(schema.marketingFundingRequests.createdAt, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      conditions.push(lte(schema.marketingFundingRequests.createdAt, nigeriaDayEnd(input.endDate)));
    }
    if (input.status) {
      conditions.push(eq(schema.marketingFundingRequests.status, input.status));
    }
    if (input.search) {
      const term = `%${input.search}%`;
      conditions.push(
        or(
          ilike(schema.users.name, term),
          ilike(schema.marketingFundingRequests.reason, term),
        ) as SQL,
      );
    }
    // Branch-scope: restrict to requests from branch members so HoM only sees
    // their own branch's MBs, not the whole org.
    const branchUserIds = await this.getBranchUserIds(branchId, effectiveBranchIds);
    if (branchUserIds && branchUserIds.length === 0) {
      return { records: [], pagination: { page: input.page, limit: input.limit, total: 0, totalPages: 0 } };
    }
    if (branchUserIds) {
      conditions.push(inArray(schema.marketingFundingRequests.requesterId, branchUserIds));
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = (input.page - 1) * input.limit;

    const targetUser = alias(schema.users, 'target_user');
    const [rows, totalRows] = await Promise.all([
      this.db
        .select({
          id: schema.marketingFundingRequests.id,
          requesterId: schema.marketingFundingRequests.requesterId,
          targetUserId: schema.marketingFundingRequests.targetUserId,
          amount: schema.marketingFundingRequests.amount,
          reason: schema.marketingFundingRequests.reason,
          status: schema.marketingFundingRequests.status,
          receiptUrl: schema.marketingFundingRequests.receiptUrl,
          createdAt: schema.marketingFundingRequests.createdAt,
          resolvedAt: schema.marketingFundingRequests.resolvedAt,
          resolvedBy: schema.marketingFundingRequests.resolvedBy,
          requesterName: schema.users.name,
          targetUserName: targetUser.name,
        })
        .from(schema.marketingFundingRequests)
        .leftJoin(schema.users, eq(schema.marketingFundingRequests.requesterId, schema.users.id))
        .leftJoin(targetUser, eq(schema.marketingFundingRequests.targetUserId, targetUser.id))
        .where(whereClause)
        .orderBy(desc(schema.marketingFundingRequests.createdAt))
        .limit(input.limit)
        .offset(offset),
      this.db.select({ count: count() }).from(schema.marketingFundingRequests).where(whereClause),
    ]);

    // Requester's available balance when each request was made: the same terms as
    // the wallet (computeMbBalanceInTx), each counted as of the request time.
    //   received (marked Received by then) - sent on - expenses logged (pending +
    //   approved, still not rejected) - refunds asked for (held from request)
    //   + refunds received back + approved adjustments.
    const requesterIds = Array.from(new Set(rows.map((r) => r.requesterId)));
    let balanceByRowId: Map<string, string> | null = null;
    if (requesterIds.length > 0) {
      const balanceRows = await this.db.execute<{ id: string; balanceAtRequest: string }>(sql`
        SELECT
          fr.id,
          GREATEST(0,
            COALESCE((
              SELECT SUM(mf.amount)
              FROM marketing_funding mf
              WHERE mf.receiver_id = fr.requester_id
                AND mf.status = 'COMPLETED'
                AND COALESCE(mf.verified_at, mf.sent_at) <= fr.created_at
            ), 0)
            - COALESCE((
              SELECT SUM(mf2.amount)
              FROM marketing_funding mf2
              WHERE mf2.sender_id = fr.requester_id
                AND mf2.status IN ('SENT', 'COMPLETED', 'DISPUTED')
                AND mf2.sent_at <= fr.created_at
            ), 0)
            - COALESCE((
              SELECT SUM(al.spend_amount)
              FROM ad_spend_logs al
              WHERE al.media_buyer_id = fr.requester_id
                AND al.status IN ('PENDING', 'APPROVED')
                AND al.created_at <= fr.created_at
            ), 0)
            - COALESCE((
              SELECT SUM(rf.amount)
              FROM marketing_funding_refunds rf
              WHERE rf.refunder_id = fr.requester_id
                AND rf.status IN ('PENDING', 'APPROVED', 'COMPLETED')
                AND rf.requested_at <= fr.created_at
            ), 0)
            + COALESCE((
              SELECT SUM(rf2.amount)
              FROM marketing_funding_refunds rf2
              WHERE rf2.funder_id = fr.requester_id
                AND rf2.status = 'COMPLETED'
                AND rf2.completed_at <= fr.created_at
            ), 0)
            + COALESCE((
              SELECT SUM(CASE WHEN fa.direction = 'CREDIT' THEN fa.amount ELSE -fa.amount END)
              FROM marketing_funding_adjustments fa
              WHERE fa.user_id = fr.requester_id
                AND fa.status = 'APPROVED'
                AND fa.reviewed_at <= fr.created_at
            ), 0)
          )::text AS "balanceAtRequest"
        FROM marketing_funding_requests fr
        WHERE fr.id IN (${sql.join(rows.map((r) => sql`${r.id}`), sql`, `)})
      `);
      balanceByRowId = new Map(balanceRows.map((r) => [r.id, r.balanceAtRequest]));
    }

    const enrichedRows = rows.map((r) => ({
      ...r,
      balanceAtRequest: balanceByRowId?.get(r.id) ?? null,
    }));

    return {
      records: enrichedRows,
      pagination: { page: input.page, limit: input.limit, total: totalRows[0]?.count ?? 0 },
    };
  }

  /**
   * Head of Marketing (or SuperAdmin / Finance) approves a funding request: money sent manually, receipt attached.
   * Updates the request and inserts a matching `marketing_funding` ledger row (SENT) so totals / Transfers / balance
   * stay aligned with My Requests. Notifies the requester; emits `funding:received` for live lists (no duplicate
   * `funding:sent` push — `funding:approved` remains the primary in-app notification).
   *
   * `sentAmount` may be less than the requested amount (e.g. partial disbursement); it is stamped on the request
   * row and ledger. HoM→MB approvals require sufficient disbursable marketing wallet (Finance/Admin→MB skips).
   */
  async approveFundingRequest(
    requestId: string,
    sentAmount: number,
    receiptUrl: string | undefined,
    actor: {
      id: string;
      role: string;
      permissions?: string[];
      scopeOrgWideHead?: boolean;
    },
    currentBranchId: string | null,
    effectiveBranchIds?: string[] | null,
  ) {
    const approverId = actor.id;
    const [existing] = await this.db
      .select()
      .from(schema.marketingFundingRequests)
      .where(eq(schema.marketingFundingRequests.id, requestId))
      .limit(1);

    if (!existing) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Funding request not found' });
    }
    if (existing.status !== 'PENDING') {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Request is not pending' });
    }

    const requestedAmount = Number(existing.amount);
    const sentCents = Math.round(sentAmount * 100);
    const requestedCents = Math.round(requestedAmount * 100);
    if (!Number.isFinite(sentAmount) || sentCents <= 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Approved amount must be a positive number',
      });
    }
    if (sentCents > requestedCents) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Approved amount cannot exceed the requested amount',
      });
    }

    // Migration 0106 — only the request's targeted recipient (or admin / finance)
    // can approve. Finance bypasses too: `/admin/finance/disbursements` legitimately
    // disburses any pending request as part of the company-wide finance flow.
    const canBypassRecipientGate = isAdminLevel(actor) || hasFinanceAccess(actor);
    const actorPerms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const hasApprovePerm =
      actorPerms.includes(canonicalPermissionCode('marketing.funding.approve')) ||
      actorPerms.includes(canonicalPermissionCode('finance.disburse'));
    if (existing.targetUserId) {
      // Targeted request — only the recipient, admin, or finance can approve.
      if (existing.targetUserId !== actor.id && !canBypassRecipientGate) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only the recipient of this funding request can approve it',
        });
      }
    } else if (!canBypassRecipientGate && !hasApprovePerm) {
      // Legacy NULL-target rows — require explicit permission.
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Missing required permission to approve funding requests',
      });
    }

    // Branch isolation: requester must be on `currentBranchId`; approver must be too unless
    // admin-class (session branch only). Global NULL = admin cross-branch approvals.
    await this.assertSameBranchOrAdmin(actor, existing.requesterId, currentBranchId);

    const [ledgerDup] = await this.db
      .select({ id: schema.marketingFunding.id })
      .from(schema.marketingFunding)
      .where(eq(schema.marketingFunding.sourceFundingRequestId, requestId))
      .limit(1);
    if (ledgerDup) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'This funding request already has a ledger transfer',
      });
    }

    const { updated, ledger } = await withActor(this.db, { id: approverId }, async (tx) => {
      const [sender, receiver] = await Promise.all([
        tx
          .select({ role: schema.users.role })
          .from(schema.users)
          .where(eq(schema.users.id, approverId))
          .limit(1),
        tx
          .select({ role: schema.users.role })
          .from(schema.users)
          .where(eq(schema.users.id, existing.requesterId))
          .limit(1),
      ]);
      const receiverRole = receiver[0]?.role;
      const senderRole = sender[0]?.role;
      if (!receiverRole || !senderRole) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Sender or receiver not found' });
      }
      // If the approver is the targeted recipient of this request, they already
      // passed the recipient gate — skip the role-pair validation so supervisors
      // and targeted recipients can approve without needing a specific role.
      const isTargetedRecipient = existing.targetUserId === approverId;
      if (!isTargetedRecipient) {
        this.assertLedgerTransferAllowed(senderRole, receiverRole, { viaFundingRequest: true });
      }

      // Balance check: approver must have sufficient funds. Admin-class roles exempt.
      const isApproverAdminClass = senderRole === 'SUPER_ADMIN' || senderRole === 'ADMIN' || senderRole === 'FINANCE_OFFICER';
      if (!isApproverAdminClass) {
        const disbursable = await this.computeMarketingDisbursableInTx(
          tx,
          approverId,
          currentBranchId,
          effectiveBranchIds,
        );
        this.assertSufficientMarketingDisbursable(disbursable, sentAmount);
      }

      const [row] = await tx
        .update(schema.marketingFundingRequests)
        .set({
          status: 'APPROVED',
          amount: sql`${sentAmount}::numeric`,
          receiptUrl,
          resolvedAt: new Date(),
          resolvedBy: approverId,
        })
        .where(eq(schema.marketingFundingRequests.id, requestId))
        .returning();

      if (!row) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to update funding request',
        });
      }

      const [inserted] = await tx
        .insert(schema.marketingFunding)
        .values({
          senderId: approverId,
          receiverId: existing.requesterId,
          amount: sql`${sentAmount}::numeric`,
          receiptUrl,
          status: 'SENT',
          sourceFundingRequestId: requestId,
        })
        .returning();

      if (!inserted) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create funding ledger row',
        });
      }

      return { updated: row, ledger: inserted };
    });

    // GL auto-post: marketing expense (non-fatal — never blocks funding approval)
    await runGlPostWithFinanceAlert(
      this.notifications,
      this.logger,
      'Marketing funding disbursement',
      requestId,
      () =>
        this.generalLedger.postMarketingFunding(
          requestId,
          sentAmount,
          currentBranchId,
          { id: approverId },
        ),
    );

    this.events.emitToUser(existing.requesterId, 'funding:received', {
      fundingId: ledger.id,
      amount: sentAmount,
    });

    const nf = (n: number) => n.toLocaleString('en-NG');
    const body =
      sentCents < requestedCents
        ? `Your funding request (₦${nf(requestedAmount)}) was approved for ₦${nf(sentAmount)}. You can view the receipt in Marketing → Funding.`
        : `Your funding request of ₦${nf(sentAmount)} was approved. You can view the receipt in Marketing → Funding.`;
    this.notifications.enqueueCreate({
      userId: existing.requesterId,
      type: 'funding:approved',
      title: 'Funding request approved',
      body,
      data: {
        requestId: updated.id,
        receiptUrl: updated.receiptUrl,
        amount: sentAmount,
      },
    });

    return updated;
  }

  /**
   * Head of Marketing (or SuperAdmin) rejects a funding request. Notifies the Media Buyer.
   */
  async rejectFundingRequest(
    requestId: string,
    _reason: string | undefined,
    rejector:
      | {
          id: string;
          role: string;
          permissions?: string[];
          scopeOrgWideHead?: boolean;
        }
      | string,
  ) {
    const rejectorId = typeof rejector === 'string' ? rejector : rejector.id;
    const rejectorObj =
      typeof rejector === 'string' ? null : rejector;
    const [existing] = await this.db
      .select()
      .from(schema.marketingFundingRequests)
      .where(eq(schema.marketingFundingRequests.id, requestId))
      .limit(1);

    if (!existing) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Funding request not found' });
    }
    if (existing.status !== 'PENDING') {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Request is not pending' });
    }

    // Migration 0106 — only the request's targeted recipient (or admin / finance)
    // can reject. Finance bypasses too — `/admin/finance/disbursements` rejects
    // pending requests as part of the company-wide finance inbox flow.
    const canBypassRecipientGate =
      rejectorObj !== null && (isAdminLevel(rejectorObj) || hasFinanceAccess(rejectorObj));
    if (existing.targetUserId) {
      if (existing.targetUserId !== rejectorId && !canBypassRecipientGate) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only the recipient of this funding request can reject it',
        });
      }
    } else if (!canBypassRecipientGate) {
      // Legacy NULL-target rows — require explicit permission.
      const rejPerms = rejectorObj ? (rejectorObj.permissions ?? []).map((p: string) => canonicalPermissionCode(p)) : [];
      const hasRejectPerm =
        rejPerms.includes(canonicalPermissionCode('marketing.funding.approve')) ||
        rejPerms.includes(canonicalPermissionCode('finance.disburse'));
      if (!hasRejectPerm) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Missing required permission to reject funding requests',
        });
      }
    }

    const updated = await withActor(this.db, { id: rejectorId }, async (tx) => {
      const [row] = await tx
        .update(schema.marketingFundingRequests)
        .set({
          status: 'REJECTED',
          resolvedAt: new Date(),
          resolvedBy: rejectorId,
        })
        .where(eq(schema.marketingFundingRequests.id, requestId))
        .returning();

      if (!row) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to update funding request',
        });
      }
      return row;
    });

    // Look up the requester's primary branch for notification group isolation
    const [requesterBranch] = await this.db
      .select({ branchId: schema.userBranches.branchId })
      .from(schema.userBranches)
      .where(and(eq(schema.userBranches.userId, existing.requesterId), eq(schema.userBranches.isPrimary, true)))
      .limit(1);

    const amount = Number(existing.amount);
    this.notifications.enqueueCreate({
      userId: existing.requesterId,
      type: 'funding:rejected',
      title: 'Funding request not approved',
      body: `Your funding request of ₦${amount.toLocaleString()} was not approved.`,
      data: { requestId: updated.id, amount, branchId: requesterBranch?.branchId ?? null },
    });

    return updated;
  }

  /**
   * Build the chronological "back-and-forth" timeline for a funding request and its
   * resulting transfer. Pass either a `requestId` or a `transferId`; the method walks
   * the `source_funding_request_id` link to fetch the other side and stitches both into
   * one event list:
   *   - Requested  (request.created_at + requester)
   *   - Approved   (request.resolved_at + resolver)        — when status === 'APPROVED'
   *   - Rejected   (request.resolved_at + resolver)        — when status === 'REJECTED'
   *   - Sent       (transfer.sent_at + sender)
   *   - Received   (transfer.verified_at + receiver)       — when status === 'COMPLETED'
   *   - Disputed   (transfer.verified_at OR sent_at + receiver)  — when status === 'DISPUTED'
   *
   * Permission gate: actor must be a party (requester / target / sender / receiver) OR
   * admin-class / Finance hat (`hasFinanceAccess`).
   */
  async getFundingFlow(
    input: { transferId?: string; requestId?: string },
    actor: { id: string; role: string; permissions?: string[] },
    /**
     * COMPANY BOUNDARY. The gate below says a marketing.funding.approve holder
     * sees "every funding flow in their scope" — but no scope was ever
     * computed, so it meant every flow in every company: amounts, sender and
     * receiver names, reasons and receipt URLs. Parties to the flow still see
     * their own row regardless.
     */
    effectiveBranchIds?: string[] | null,
  ) {
    if (!input.transferId && !input.requestId) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Provide either transferId or requestId',
      });
    }

    // Resolve transfer (with sender + receiver names) — by id or via request linkage.
    const transferSender = alias(schema.users, 'flow_transfer_sender');
    const transferReceiver = alias(schema.users, 'flow_transfer_receiver');
    const transferReverser = alias(schema.users, 'flow_transfer_reverser');
    const transferQuery = this.db
      .select({
        id: schema.marketingFunding.id,
        senderId: schema.marketingFunding.senderId,
        senderName: transferSender.name,
        senderRole: transferSender.role,
        receiverId: schema.marketingFunding.receiverId,
        receiverName: transferReceiver.name,
        receiverRole: transferReceiver.role,
        amount: schema.marketingFunding.amount,
        status: schema.marketingFunding.status,
        sentAt: schema.marketingFunding.sentAt,
        verifiedAt: schema.marketingFunding.verifiedAt,
        sourceFundingRequestId: schema.marketingFunding.sourceFundingRequestId,
        receiptUrl: schema.marketingFunding.receiptUrl,
        disputeReason: schema.marketingFunding.disputeReason,
        reversalReason: schema.marketingFundingReversals.reason,
        reversalPreviousStatus: schema.marketingFundingReversals.previousStatus,
        reversedAt: schema.marketingFundingReversals.reversedAt,
        reversedBy: schema.marketingFundingReversals.reversedBy,
        reversedByName: transferReverser.name,
        reversedByRole: transferReverser.role,
      })
      .from(schema.marketingFunding)
      .leftJoin(transferSender, eq(schema.marketingFunding.senderId, transferSender.id))
      .leftJoin(transferReceiver, eq(schema.marketingFunding.receiverId, transferReceiver.id))
      .leftJoin(
        schema.marketingFundingReversals,
        eq(schema.marketingFundingReversals.fundingId, schema.marketingFunding.id),
      )
      .leftJoin(transferReverser, eq(schema.marketingFundingReversals.reversedBy, transferReverser.id));

    const transferRow = input.transferId
      ? (await transferQuery.where(eq(schema.marketingFunding.id, input.transferId)).limit(1))[0]
      : input.requestId
        ? (
            await transferQuery
              .where(eq(schema.marketingFunding.sourceFundingRequestId, input.requestId))
              .limit(1)
          )[0]
        : undefined;

    // Resolve request (with requester + resolver names) — by id, or by transfer link.
    const requester = alias(schema.users, 'flow_request_requester');
    const resolver = alias(schema.users, 'flow_request_resolver');
    const requestQuery = this.db
      .select({
        id: schema.marketingFundingRequests.id,
        requesterId: schema.marketingFundingRequests.requesterId,
        requesterName: requester.name,
        requesterRole: requester.role,
        targetUserId: schema.marketingFundingRequests.targetUserId,
        amount: schema.marketingFundingRequests.amount,
        reason: schema.marketingFundingRequests.reason,
        status: schema.marketingFundingRequests.status,
        createdAt: schema.marketingFundingRequests.createdAt,
        resolvedAt: schema.marketingFundingRequests.resolvedAt,
        resolvedBy: schema.marketingFundingRequests.resolvedBy,
        resolvedByName: resolver.name,
        resolvedByRole: resolver.role,
      })
      .from(schema.marketingFundingRequests)
      .leftJoin(requester, eq(schema.marketingFundingRequests.requesterId, requester.id))
      .leftJoin(resolver, eq(schema.marketingFundingRequests.resolvedBy, resolver.id));

    const requestRow = input.requestId
      ? (
          await requestQuery.where(eq(schema.marketingFundingRequests.id, input.requestId)).limit(1)
        )[0]
      : transferRow?.sourceFundingRequestId
        ? (
            await requestQuery
              .where(eq(schema.marketingFundingRequests.id, transferRow.sourceFundingRequestId))
              .limit(1)
          )[0]
        : undefined;

    if (!requestRow && !transferRow) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Funding flow not found' });
    }

    // Permission gate (permission-first per CLAUDE.md / RBAC matrix):
    //   • SuperAdmin: only role allowed to bypass — short-circuit since their `permissions`
    //     array is intentionally empty (they short-circuit at `permissionProcedure`).
    //   • Parties to the flow (requester / target / sender / receiver) always see their own
    //     row — no extra permission needed since the data identifies them as the audience.
    //   • Anyone holding `marketing.funding.approve` (HoM / Finance / Admin templates) can
    //     view every funding flow in their scope — they're the people who'd be approving
    //     or reviewing it anyway.
    //   • Finance-hat (`finance.costView`) sees every flow for audit.
    // No other role checks — ADMIN goes through `marketing.funding.approve` like everyone else.
    if (actor.role !== 'SUPER_ADMIN') {
      const perms = actor.permissions ?? [];
      const canViewAllFlows =
        perms.includes('marketing.funding.approve') ||
        perms.includes('marketing.funding.reverse') ||
        perms.includes('finance.costView');
      // Confine that "all flows" grant to the caller's own company. Funding
      // rows carry no branch, so company resolves through the counterparties'
      // branch memberships.
      const partyIds = [
        transferRow?.senderId,
        transferRow?.receiverId,
        requestRow?.requesterId,
        requestRow?.targetUserId,
      ].filter((id): id is string => typeof id === 'string' && id.length > 0);
      let flowInScope = true;
      if (canViewAllFlows && effectiveBranchIds?.length && partyIds.length > 0) {
        const shared = await this.db
          .select({ userId: schema.userBranches.userId })
          .from(schema.userBranches)
          .where(
            and(
              inArray(schema.userBranches.userId, partyIds),
              inArray(schema.userBranches.branchId, effectiveBranchIds),
            ),
          )
          .limit(1);
        flowInScope = shared.length > 0;
      }
      const isParty =
        (transferRow &&
          (transferRow.senderId === actor.id || transferRow.receiverId === actor.id)) ||
        (requestRow &&
          (requestRow.requesterId === actor.id || requestRow.targetUserId === actor.id));
      // A party always sees their own flow. The blanket grant additionally
      // requires the flow to be in the caller's company.
      if (!(canViewAllFlows && flowInScope) && !isParty) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You do not have access to this funding flow',
        });
      }
    }

    type FlowEvent = {
      kind: 'requested' | 'approved' | 'rejected' | 'sent' | 'received' | 'disputed' | 'reversed';
      at: string;
      actorId: string | null;
      actorName: string | null;
      actorRole: string | null;
      note: string | null;
    };
    const events: FlowEvent[] = [];

    if (requestRow) {
      events.push({
        kind: 'requested',
        at: requestRow.createdAt.toISOString(),
        actorId: requestRow.requesterId,
        actorName: requestRow.requesterName ?? null,
        actorRole: requestRow.requesterRole ?? null,
        note: requestRow.reason ?? null,
      });
      if (requestRow.status === 'APPROVED' && requestRow.resolvedAt) {
        events.push({
          kind: 'approved',
          at: requestRow.resolvedAt.toISOString(),
          actorId: requestRow.resolvedBy ?? null,
          actorName: requestRow.resolvedByName ?? null,
          actorRole: requestRow.resolvedByRole ?? null,
          note: null,
        });
      } else if (requestRow.status === 'REJECTED' && requestRow.resolvedAt) {
        events.push({
          kind: 'rejected',
          at: requestRow.resolvedAt.toISOString(),
          actorId: requestRow.resolvedBy ?? null,
          actorName: requestRow.resolvedByName ?? null,
          actorRole: requestRow.resolvedByRole ?? null,
          note: null,
        });
      }
    }

    if (transferRow) {
      events.push({
        kind: 'sent',
        at: transferRow.sentAt.toISOString(),
        actorId: transferRow.senderId,
        actorName: transferRow.senderName ?? null,
        actorRole: transferRow.senderRole ?? null,
        note: transferRow.receiptUrl ? 'Receipt uploaded' : null,
      });
      // A reversed transfer keeps the receiver's step it was reversed from.
      const settledStatus =
        transferRow.status === 'REVERSED' ? transferRow.reversalPreviousStatus : transferRow.status;
      if (settledStatus === 'COMPLETED') {
        events.push({
          kind: 'received',
          at: (transferRow.verifiedAt ?? transferRow.sentAt).toISOString(),
          actorId: transferRow.receiverId,
          actorName: transferRow.receiverName ?? null,
          actorRole: transferRow.receiverRole ?? null,
          note: null,
        });
      } else if (settledStatus === 'DISPUTED') {
        events.push({
          kind: 'disputed',
          at: (transferRow.verifiedAt ?? transferRow.sentAt).toISOString(),
          actorId: transferRow.receiverId,
          actorName: transferRow.receiverName ?? null,
          actorRole: transferRow.receiverRole ?? null,
          note: transferRow.disputeReason ?? null,
        });
      }
      if (transferRow.status === 'REVERSED' && transferRow.reversedAt) {
        events.push({
          kind: 'reversed',
          at: transferRow.reversedAt.toISOString(),
          actorId: transferRow.reversedBy ?? null,
          actorName: transferRow.reversedByName ?? null,
          actorRole: transferRow.reversedByRole ?? null,
          note: transferRow.reversalReason ?? null,
        });
      }
    }

    events.sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime());

    return {
      request: requestRow
        ? {
            id: requestRow.id,
            status: requestRow.status,
            amount: requestRow.amount,
            requesterId: requestRow.requesterId,
            requesterName: requestRow.requesterName ?? null,
            reason: requestRow.reason ?? null,
            createdAt: requestRow.createdAt.toISOString(),
            resolvedAt: requestRow.resolvedAt ? requestRow.resolvedAt.toISOString() : null,
          }
        : null,
      transfer: transferRow
        ? {
            id: transferRow.id,
            status: transferRow.status,
            amount: transferRow.amount,
            senderId: transferRow.senderId,
            senderName: transferRow.senderName ?? null,
            receiverId: transferRow.receiverId,
            receiverName: transferRow.receiverName ?? null,
            sentAt: transferRow.sentAt.toISOString(),
            verifiedAt: transferRow.verifiedAt ? transferRow.verifiedAt.toISOString() : null,
            receiptUrl: transferRow.receiptUrl ?? null,
            sourceFundingRequestId: transferRow.sourceFundingRequestId ?? null,
          }
        : null,
      events,
    };
  }

  // ============================================
  // Ad Spend Logs
  // ============================================

  async createAdSpend(input: CreateAdSpendInput, mediaBuyerId: string, branchId?: string | null, effectiveBranchIds?: string[] | null) {
    return withActor(this.db, { id: mediaBuyerId }, async (tx) => {
      if (branchId && input.campaignId) {
        const [campaign] = await tx
          .select({ id: schema.campaigns.id })
          .from(schema.campaigns)
          .where(
            and(
              eq(schema.campaigns.id, input.campaignId),
              eq(schema.campaigns.branchId, branchId),
            ),
          )
          .limit(1);
        if (!campaign) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Campaign is not in your active branch',
          });
        }
      }

      // Enforce: expense cannot exceed available funding balance
      const balance = await this.computeMbBalanceInTx(tx, mediaBuyerId, branchId ?? null, effectiveBranchIds);
      this.assertSufficientMbBalance(balance, input.spendAmount);

      // Screenshot is optional per CEO 2026-05 — empty string preserves the
      // column's NOT NULL constraint without a schema migration. status
      // defaults to PENDING in DB.
      const platform = input.platform ?? 'FACEBOOK';
      const category = input.category ?? 'AD_SPEND';
      const spendBranchId = await this.resolveAdSpendBranchIdInTx(
        tx, mediaBuyerId, branchId, effectiveBranchIds, input.campaignId || null,
      );
      const rows = await tx
        .insert(schema.adSpendLogs)
        .values({
          mediaBuyerId,
          productId: input.productId || null,
          campaignId: input.campaignId || null,
          branchId: spendBranchId,
          spendAmount: sql`${String(input.spendAmount)}::numeric`,
          screenshotUrl: input.screenshotUrl ?? '',
          spendDate: new Date(input.spendDate),
          platform,
          platformCustomLabel:
            platform === 'OTHER' && input.platformCustomLabel ? input.platformCustomLabel : null,
          adUrl: input.adUrl ?? null,
          category,
          description: input.description ?? null,
        })
        .returning();

      const spend = rows[0];
      if (!spend) {
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to log ad spend' });
      }
      return spend;
    });
  }

  /**
   * Multi-line "Add Expense" submission. Writes N ad_spend_logs rows in a single
   * `withActor` transaction, all sharing the same `spend_date`. HoM gets ONE
   * notification for the whole batch (not N).
   */
  async createAdSpendBatch(
    input: CreateAdSpendBatchInput,
    mediaBuyerId: string,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
  ) {
    if (input.lines.length === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Add at least one ad' });
    }
    // Branch fence: the single campaign must belong to the actor's active branch.
    if (branchId) {
      const [validCampaign] = await this.db
        .select({ id: schema.campaigns.id })
        .from(schema.campaigns)
        .where(
          and(eq(schema.campaigns.id, input.campaignId), eq(schema.campaigns.branchId, branchId)),
        )
        .limit(1);
      if (!validCampaign) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Campaign is not in your active branch',
        });
      }
    }

    // CEO directive 2026-05-08: Media Buyer manually splits the campaign's
    // actual order count across the lines they're logging. Sum must equal the
    // system-computed count for (campaign, MB, spendDate window) — otherwise
    // we can't trust the per-line CPA.
    const snapshot = await this.getCampaignOrderTotalSnapshot({
      mediaBuyerId,
      campaignId: input.campaignId,
      spendDate: input.spendDate,
      branchId,
    });
    const totalSplit = input.lines.reduce(
      (acc, l) => acc + (Number.isFinite(l.attributedOrderCount) ? l.attributedOrderCount : 0),
      0,
    );
    if (totalSplit !== snapshot.orderCount) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Order split must total ${snapshot.orderCount} (the form's order count). Currently splits to ${totalSplit}.`,
      });
    }

    const spendDateAt = new Date(input.spendDate);
    const batchTotal = input.lines.reduce((acc, l) => acc + l.spendAmount, 0);
    const inserted = await withActor(this.db, { id: mediaBuyerId }, async (tx) => {
      // Enforce: batch total cannot exceed available funding balance
      const balance = await this.computeMbBalanceInTx(tx, mediaBuyerId, branchId ?? null, effectiveBranchIds);
      this.assertSufficientMbBalance(balance, batchTotal);
      const spendBranchId = await this.resolveAdSpendBranchIdInTx(
        tx, mediaBuyerId, branchId, effectiveBranchIds, input.campaignId,
      );

      return tx
        .insert(schema.adSpendLogs)
        .values(
          input.lines.map((line) => {
            const platform = line.platform ?? 'FACEBOOK';
            return {
              mediaBuyerId,
              productId: line.productId,
              campaignId: input.campaignId,
              branchId: spendBranchId,
              spendAmount: sql`${String(line.spendAmount)}::numeric`,
              // Schema flips screenshot to optional (CEO 2026-05-10) but the
              // ad_spend_logs.screenshot_url column is still NOT NULL — coerce
              // missing values to '' so existing rows stay readable.
              screenshotUrl: line.screenshotUrl ?? '',
              spendDate: spendDateAt,
              platform,
              platformCustomLabel:
                platform === 'OTHER' && line.platformCustomLabel ? line.platformCustomLabel : null,
              adUrl: line.adUrl ?? null,
              attributedOrderCount: line.attributedOrderCount,
              category: line.category ?? 'AD_SPEND',
              description: line.description ?? null,
            };
          }),
        )
        .returning();
    });

    if (inserted.length !== input.lines.length) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to log ad spend batch',
      });
    }

    // One notification per batch — not per line. HoM should never wake up to
    // 12 push pings because someone logged a busy day.
    const total = input.lines.reduce((acc, l) => acc + l.spendAmount, 0);

    // Personalize the body with the submitter's name + campaign(s) so HoM
    // can scan and triage at a glance instead of clicking through. Falls
    // back to "A Media Buyer" / no campaign when lookups fail (notifications
    // must never block the write).
    const uniqueCampaignIds = [input.campaignId];
    const [mbRow, campaignRows] = await Promise.all([
      this.db
        .select({ name: schema.users.name })
        .from(schema.users)
        .where(eq(schema.users.id, mediaBuyerId))
        .limit(1)
        .catch(() => []),
      uniqueCampaignIds.length > 0
        ? this.db
            .select({ name: schema.campaigns.name })
            .from(schema.campaigns)
            .where(inArray(schema.campaigns.id, uniqueCampaignIds))
            .catch(() => [])
        : Promise.resolve([]),
    ]);
    const mbName = mbRow[0]?.name?.trim() || 'A Media Buyer';
    const campaignNames = campaignRows.map((c) => c.name).filter(Boolean);
    const campaignSegment =
      campaignNames.length === 1
        ? ` on ${campaignNames[0]}`
        : campaignNames.length > 1
          ? ` across ${campaignNames.length} campaigns`
          : '';
    // Friendly date — "May 3, 2026" reads better than "2026-05-03". Parse the
    // YMD as local-date components so we don't shift across timezones.
    let dateLabel = input.spendDate;
    const parts = input.spendDate.split('-').map((p) => parseInt(p, 10));
    if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
      const [y, m, d] = parts as [number, number, number];
      dateLabel = new Date(y, m - 1, d).toLocaleDateString('en-NG', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      });
    }
    const lineWord = input.lines.length === 1 ? 'ad' : 'ads';

    this.notifications.enqueueCreateForRole('HEAD_OF_MARKETING', {
      type: 'marketing:ad_spend_submitted',
      title: `${mbName} logged ad spend`,
      body: `${input.lines.length} ${lineWord} · ₦${total.toLocaleString()}${campaignSegment} · ${dateLabel}`,
      data: {
        mediaBuyerId,
        mediaBuyerName: mbName,
        spendDate: input.spendDate,
        count: input.lines.length,
        totalAmount: total,
        campaignIds: uniqueCampaignIds,
        campaignNames,
      },
    });

    return { count: inserted.length, total: String(total) };
  }

  private async assertMayApproveOrRejectAdSpend(
    actor: SessionUser,
    mediaBuyerId: string,
  ): Promise<void> {
    const perms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
    if (perms.includes(canonicalPermissionCode('marketing.adSpend.approve'))) {
      return;
    }
    // Team supervisor (HoM request 2026-11-11): approve / reject the ad spend of
    // Media Buyers they supervise in a marketing team, on any branch and any
    // top-bar selection. Never their own entries.
    if (mediaBuyerId === actor.id) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You cannot approve or reject your own ad spend.',
      });
    }
    const ok = await this.branchTeams.isMarketingSupervisorOfAnywhere(actor.id, mediaBuyerId);
    if (!ok) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You can only approve ad spend for Media Buyers on your team.',
      });
    }
  }

  /** Head of Marketing / SuperAdmin / branch marketing supervisor (supervisee rows only). */
  async approveAdSpend(adSpendId: string, actor: SessionUser) {
    const approverId = actor.id;
    // LEFT JOIN: new-flow rows have campaignId=NULL so innerJoin would miss them.
    const [joined] = await this.db
      .select({
        row: schema.adSpendLogs,
        campaignBranchId: schema.campaigns.branchId,
      })
      .from(schema.adSpendLogs)
      .leftJoin(schema.campaigns, eq(schema.campaigns.id, schema.adSpendLogs.campaignId))
      .where(eq(schema.adSpendLogs.id, adSpendId))
      .limit(1);

    if (!joined) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Ad spend record not found' });
    }
    const existing = joined.row;
    if (existing.status !== 'PENDING') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Only PENDING ad spend can be approved',
      });
    }

    await this.assertMayApproveOrRejectAdSpend(actor, existing.mediaBuyerId);

    const updated = await withActor(this.db, { id: approverId }, async (tx) => {
      const [row] = await tx
        .update(schema.adSpendLogs)
        .set({
          status: 'APPROVED',
          approvedAt: new Date(),
          approvedBy: approverId,
          rejectionReason: null,
          rejectedAt: null,
          rejectedBy: null,
        })
        .where(eq(schema.adSpendLogs.id, adSpendId))
        .returning();
      return row;
    });

    if (!updated) {
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to approve ad spend' });
    }
    return updated;
  }

  /** Same gate as {@link approveAdSpend}. */
  async rejectAdSpend(adSpendId: string, reason: string | undefined, actor: SessionUser) {
    const rejectorId = actor.id;
    const [joined] = await this.db
      .select({
        row: schema.adSpendLogs,
        campaignBranchId: schema.campaigns.branchId,
      })
      .from(schema.adSpendLogs)
      .leftJoin(schema.campaigns, eq(schema.campaigns.id, schema.adSpendLogs.campaignId))
      .where(eq(schema.adSpendLogs.id, adSpendId))
      .limit(1);

    if (!joined) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Ad spend record not found' });
    }
    const existing = joined.row;
    if (existing.status !== 'PENDING') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Only PENDING ad spend can be rejected',
      });
    }

    await this.assertMayApproveOrRejectAdSpend(actor, existing.mediaBuyerId);

    const updated = await withActor(this.db, { id: rejectorId }, async (tx) => {
      const [row] = await tx
        .update(schema.adSpendLogs)
        .set({
          status: 'REJECTED',
          rejectionReason: reason?.trim() ? reason.trim() : null,
          rejectedAt: new Date(),
          rejectedBy: rejectorId,
          approvedAt: null,
          approvedBy: null,
        })
        .where(eq(schema.adSpendLogs.id, adSpendId))
        .returning();
      return row;
    });

    if (!updated) {
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to reject ad spend' });
    }
    return updated;
  }

  /**
   * Media Buyer (own rows) or Head of Marketing / admin-class: update PENDING or REJECTED log.
   * Resubmit from REJECTED clears rejection metadata and sets status back to PENDING.
   */
  async updateAdSpend(
    input: UpdateAdSpendInput,
    actor: { id: string; role: string; permissions?: string[] },
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
  ) {
    const [existing] = await this.db
      .select()
      .from(schema.adSpendLogs)
      .where(eq(schema.adSpendLogs.id, input.adSpendId))
      .limit(1);

    if (!existing) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Ad spend record not found' });
    }

    // COMPANY BOUNDARY — the campaign/branch validation below runs only when a
    // campaign is present ("Skip campaign/branch validation for daily-flow
    // rows"), and daily-flow rows are almost all of them: on prod just 3 of
    // 5,550 ad-spend rows carry a campaign with a branch. So the existing row
    // itself was never checked, and another company's ad spend was editable.
    //
    // ad_spend_logs.branch_id is NULL on every prod row, so scope resolves
    // through the media buyer's branch memberships instead. A row whose owner
    // shares no company with the caller is refused.
    if (effectiveBranchIds?.length && existing.mediaBuyerId) {
      const [owned] = await this.db
        .select({ userId: schema.userBranches.userId })
        .from(schema.userBranches)
        .where(
          and(
            eq(schema.userBranches.userId, existing.mediaBuyerId),
            inArray(schema.userBranches.branchId, effectiveBranchIds),
          ),
        )
        .limit(1);
      if (!owned) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Ad spend record not found' });
      }
    }

    // New daily-flow rows (productId IS NULL) allow editing even when APPROVED
    // (edit-after-lock → flips to PENDING for re-approval).
    const isDailyFlow = existing.productId === null;
    const allowedStatuses = isDailyFlow
      ? ['PENDING', 'REJECTED', 'APPROVED']
      : ['PENDING', 'REJECTED'];
    if (!allowedStatuses.includes(existing.status)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: isDailyFlow
          ? 'Cannot edit this ad spend record'
          : 'Only PENDING or REJECTED ad spend can be edited',
      });
    }

    const adSpendPerms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const hasSpendPerm = (code: string) =>
      isAdminLevel(actor) || adSpendPerms.includes(canonicalPermissionCode(code));
    // Caller may update if they can submit ad spend (their own) or approve it (anyone's).
    const canSubmit = hasSpendPerm('marketing.adSpend');
    const canApprove = hasSpendPerm('marketing.adSpend.approve');
    if (!canSubmit && !canApprove) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Not allowed to update ad spend' });
    }
    // Submitter without approve capability can only edit their own rows.
    if (!canApprove && existing.mediaBuyerId !== actor.id) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'You can only edit your own ad spend' });
    }

    const nextCampaignId = input.campaignId ?? existing.campaignId;
    const nextProductId = input.productId ?? existing.productId;

    // Skip campaign/branch validation for daily-flow rows (no campaign).
    if (nextCampaignId) {
      const branchCampaignIds = await this.getBranchCampaignIds(branchId, effectiveBranchIds);
      if (branchCampaignIds && branchCampaignIds.length === 0) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'No campaigns in your active branch' });
      }
      if (branchCampaignIds && !branchCampaignIds.includes(nextCampaignId)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Campaign is not in your active branch' });
      }

      if (branchId) {
        const [campaign] = await this.db
          .select({ id: schema.campaigns.id })
          .from(schema.campaigns)
          .where(
            and(eq(schema.campaigns.id, nextCampaignId), eq(schema.campaigns.branchId, branchId)),
          )
          .limit(1);
        if (!campaign) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Campaign is not in your active branch',
          });
        }
      }
    }

    const needsStatusReset = existing.status === 'REJECTED' || existing.status === 'APPROVED';

    // For daily-flow updates, refresh the order count snapshot.
    let orderCountSnapshot: number | undefined;
    if (isDailyFlow) {
      const spendDateStr = input.spendDate ?? existing.spendDate.toISOString().slice(0, 10);
      orderCountSnapshot = await this.getOrderCountForDate(existing.mediaBuyerId, spendDateStr, branchId, effectiveBranchIds);
    }

    return withActor(this.db, { id: actor.id }, async (tx) => {
      // Balance check on the delta: if the new amount exceeds the old,
      // the MB needs enough balance to cover the increase.
      const oldAmount = existing.status === 'REJECTED' ? 0 : Number(existing.spendAmount);
      const delta = input.spendAmount - oldAmount;
      if (delta > 0) {
        const balance = await this.computeMbBalanceInTx(tx, existing.mediaBuyerId, branchId ?? null, effectiveBranchIds);
        this.assertSufficientMbBalance(balance, delta);
      }

      // Keep the row's branch stamp unless the form changed (then follow the
      // new form's branch) or it was never stamped (legacy rows). The caller
      // may be an approver in another branch, so their active branch is not
      // used here.
      const campaignChanged = !!nextCampaignId && nextCampaignId !== existing.campaignId;
      const spendBranchId =
        campaignChanged || !existing.branchId
          ? ((await this.resolveAdSpendBranchIdInTx(
              tx, existing.mediaBuyerId, null, effectiveBranchIds, nextCampaignId,
            )) ?? existing.branchId)
          : existing.branchId;

      const [row] = await tx
        .update(schema.adSpendLogs)
        .set({
          productId: nextProductId,
          campaignId: nextCampaignId,
          branchId: spendBranchId,
          spendAmount: sql`${input.spendAmount}::numeric`,
          screenshotUrl: input.screenshotUrl,
          spendDate: input.spendDate ? new Date(input.spendDate) : existing.spendDate,
          ...(input.category ? { category: input.category } : {}),
          ...(orderCountSnapshot !== undefined ? { orderCountSnapshot } : {}),
          ...(needsStatusReset
            ? {
                status: 'PENDING' as const,
                rejectionReason: null,
                rejectedAt: null,
                rejectedBy: null,
                approvedAt: null,
                approvedBy: null,
              }
            : {}),
        })
        .where(eq(schema.adSpendLogs.id, input.adSpendId))
        .returning();

      if (!row) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to update ad spend',
        });
      }
      return row;
    });
  }

  // ── MB Fund Transfers (peer-to-peer within a branch) ───────────────────────

  async createMbFundTransfer(
    input: { receiverMbId: string; amount: number; reason?: string },
    actor: SessionUser,
    branchId: string | null,
    effectiveBranchIds?: string[] | null,
  ) {
    if (actor.id === input.receiverMbId) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Cannot send funds to yourself' });
    }
    // Heads of Marketing (2026-11-16: two Remote HoMs could not find each
    // other from their home branch) and team supervisors (HoM request
    // 2026-11-11) may send to any marketer in their company, on any branch.
    // Everyone else keeps the same-branch rule. The supervisor lookup runs
    // before the transaction: it reads on its own connection.
    const senderIsCompanyWide =
      actor.role === 'HEAD_OF_MARKETING' || (await this.branchTeams.isMarketingTeamSupervisorAnywhere(actor.id));

    return withActor(this.db, actor, async (tx) => {
      // Validate sender + receiver exist
      const [sender, receiver] = await Promise.all([
        tx
          .select({ role: schema.users.role, name: schema.users.name, primaryBranchId: schema.users.primaryBranchId })
          .from(schema.users)
          .where(eq(schema.users.id, actor.id))
          .limit(1),
        tx
          .select({ role: schema.users.role, name: schema.users.name, status: schema.users.status })
          .from(schema.users)
          .where(eq(schema.users.id, input.receiverMbId))
          .limit(1),
      ]);
      if (!sender[0]) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Sender not found' });
      }
      if (!receiver[0]) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Recipient not found' });
      }

      // Every sender: peer money only goes to an active marketer.
      if (receiver[0].status !== 'ACTIVE' || !PEER_TRANSFER_RECEIVER_ROLES.has(receiver[0].role)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Peer transfers can only go to an active Media Buyer, supervisor or Head of Marketing.',
        });
      }

      if (senderIsCompanyWide) {
        const [senderCompanies, receiverCompanies] = await Promise.all([
          userCompanyIds(tx, actor.id),
          userCompanyIds(tx, input.receiverMbId),
        ]);
        if (!senderCompanies.some((g) => receiverCompanies.includes(g))) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'You and this person are not in the same company.',
          });
        }
      } else if (branchId) {
        // Validate same branch
        const [senderBranch, receiverBranch] = await Promise.all([
          tx.select({ branchId: schema.userBranches.branchId }).from(schema.userBranches).where(and(eq(schema.userBranches.userId, actor.id), eq(schema.userBranches.branchId, branchId))).limit(1),
          tx.select({ branchId: schema.userBranches.branchId }).from(schema.userBranches).where(and(eq(schema.userBranches.userId, input.receiverMbId), eq(schema.userBranches.branchId, branchId))).limit(1),
        ]);
        if (!senderBranch[0] || !receiverBranch[0]) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'Both sender and recipient must be in the same branch' });
        }
      }

      // Balance check
      const balance = await this.computeMbBalanceInTx(tx, actor.id, branchId, effectiveBranchIds);
      this.assertSufficientMbBalance(balance, input.amount);

      const senderPrimaryMembership =
        branchId || sender[0].primaryBranchId
          ? []
          : await tx
              .select({ branchId: schema.userBranches.branchId })
              .from(schema.userBranches)
              .where(eq(schema.userBranches.userId, actor.id))
              .orderBy(desc(schema.userBranches.isPrimary), asc(schema.userBranches.branchId))
              .limit(1);

      const [transfer] = await tx
        .insert(schema.mbFundTransfers)
        .values({
          senderMbId: actor.id,
          receiverMbId: input.receiverMbId,
          amount: sql`${input.amount}::numeric`,
          reason: input.reason ?? null,
          status: 'PENDING',
          // The sender's branch: the Head of Marketing's approval inbox filters on it.
          branchId: branchId ?? sender[0].primaryBranchId ?? senderPrimaryMembership[0]?.branchId ?? undefined,
        })
        .returning();

      return {
        transfer: transfer!,
        senderName: sender[0].name,
        receiverName: receiver[0].name,
      };
    }).then(async ({ transfer, senderName, receiverName }) => {
      // MB→MB: notify all three parties (sender, receiver, HoM). HoM must approve.
      if (this.notifications && transfer) {
        const amountLabel = `₦${input.amount.toLocaleString()}`;
        const pendingData = {
          transferId: transfer.id,
          branchId: branchId ?? null,
          link: '/admin/marketing/funding?section=peer&direction=pending_approval',
        };
        const pendingBody = `${senderName} wants to send ${amountLabel} to ${receiverName}`;

        this.notifications.enqueueCreateForRole('HEAD_OF_MARKETING', {
          type: 'mb_fund_transfer:pending',
          title: 'Peer fund transfer needs approval',
          body: `${pendingBody}. Open Peer transfers to approve.`,
          data: pendingData,
        });
        this.notifications.enqueueCreate({
          userId: input.receiverMbId,
          type: 'mb_fund_transfer:pending',
          title: 'Incoming peer fund transfer',
          body: `${senderName} is sending you ${amountLabel}. Waiting for HoM approval.`,
          data: pendingData,
        });
        this.notifications.enqueueCreate({
          userId: actor.id,
          type: 'mb_fund_transfer:pending',
          title: 'Peer fund transfer submitted',
          body: `Your ${amountLabel} transfer to ${receiverName} is pending HoM approval.`,
          data: pendingData,
        });

        // Branch marketing supervisors can also approve — notify them too.
        if (branchId) {
          const supervisorIds = new Set<string>();
          for (const uid of [actor.id, input.receiverMbId]) {
            const ids = await this.branchTeams.listSupervisorIdsForUser(uid, branchId, 'MARKETING');
            for (const id of ids) supervisorIds.add(id);
          }
          for (const supervisorId of supervisorIds) {
            if (supervisorId === actor.id || supervisorId === input.receiverMbId) continue;
            this.notifications.enqueueCreate({
              userId: supervisorId,
              type: 'mb_fund_transfer:pending',
              title: 'Peer fund transfer needs approval',
              body: `${pendingBody}. Open Peer transfers to approve.`,
              data: pendingData,
            });
          }
        }
      }
      return transfer;
    });
  }

  /**
   * Who may approve a peer transfer. It had no check at all: any signed-in
   * user could approve, and a receiver approving collapses approve + accept,
   * so a Media Buyer could pull a pending transfer into their own balance.
   * Now: never the sender; the Head of Marketing (or a holder of
   * marketing.funding.approve) in the sender's company; admins; or a team
   * supervisor when both people are on their team and they are not the receiver.
   */
  private async assertMayApprovePeerTransfer(transferId: string, actor: SessionUser): Promise<void> {
    const [t] = await this.db
      .select({ senderMbId: schema.mbFundTransfers.senderMbId, receiverMbId: schema.mbFundTransfers.receiverMbId })
      .from(schema.mbFundTransfers)
      .where(eq(schema.mbFundTransfers.id, transferId))
      .limit(1);
    if (!t) throw new TRPCError({ code: 'NOT_FOUND', message: 'Transfer not found' });
    if (t.senderMbId === actor.id) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'You cannot approve your own transfer.' });
    }
    if (isAdminLevel(actor)) return;

    const perms = (actor.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const isApprover =
      actor.role === 'HEAD_OF_MARKETING' || perms.includes(canonicalPermissionCode('marketing.funding.approve'));
    if (isApprover) {
      const [mine, senders] = await Promise.all([
        userCompanyIds(this.db, actor.id),
        userCompanyIds(this.db, t.senderMbId),
      ]);
      // Org-wide approvers with no branch are not company-bound.
      if (mine.length > 0 && senders.length > 0 && !mine.some((g) => senders.includes(g))) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'This transfer belongs to another company.' });
      }
      return;
    }

    if (actor.id !== t.receiverMbId) {
      const team = await this.branchTeams.listMarketingSuperviseeIdsAnywhere(actor.id);
      if (team.includes(t.senderMbId) && team.includes(t.receiverMbId)) return;
    }
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the Head of Marketing can approve this transfer.' });
  }

  async approveMbFundTransfer(
    transferId: string,
    actor: SessionUser,
    branchId: string | null,
    effectiveBranchIds?: string[] | null,
  ) {
    await this.assertMayApprovePeerTransfer(transferId, actor);
    const result = await withActor(this.db, actor, async (tx) => {
      const [transfer] = await tx
        .select()
        .from(schema.mbFundTransfers)
        .where(eq(schema.mbFundTransfers.id, transferId))
        .limit(1);

      if (!transfer) throw new TRPCError({ code: 'NOT_FOUND', message: 'Transfer not found' });
      if (transfer.status !== 'PENDING') throw new TRPCError({ code: 'BAD_REQUEST', message: 'Transfer is not pending' });

      // When the approver IS the receiver (e.g. an MB sends funds up to the HoM
      // who then approves), there is no distinct third party left to "accept".
      // Collapse approve + accept into one step: move the money now.
      const approverIsReceiver = actor.id === transfer.receiverMbId;

      if (approverIsReceiver) {
        // Re-check sender balance inside the transaction, same as acceptMbFundTransfer.
        const senderBalance = await this.computeMbBalanceInTx(tx, transfer.senderMbId, branchId, effectiveBranchIds);
        this.assertSufficientMbBalance(senderBalance, Number(transfer.amount));

        const now = new Date();

        // Ledger entry: sender→receiver, COMPLETED (approver-receiver agreed by approving).
        const [ledgerEntry] = await tx
          .insert(schema.marketingFunding)
          .values({
            senderId: transfer.senderMbId,
            receiverId: transfer.receiverMbId,
            amount: transfer.amount,
            status: 'COMPLETED',
            sentAt: now,
            verifiedAt: now,
          })
          .returning();

        const [updated] = await tx
          .update(schema.mbFundTransfers)
          .set({
            status: 'ACCEPTED',
            approvedBy: actor.id,
            approvedAt: now,
            acceptedAt: now,
            ledgerEntryId: ledgerEntry?.id ?? null,
            updatedAt: now,
          })
          .where(eq(schema.mbFundTransfers.id, transferId))
          .returning();

        const [sender] = await tx
          .select({ name: schema.users.name })
          .from(schema.users)
          .where(eq(schema.users.id, transfer.senderMbId))
          .limit(1);

        return { updated, transfer, senderName: sender?.name ?? 'A media buyer', autoAccepted: true };
      }

      const [updated] = await tx
        .update(schema.mbFundTransfers)
        .set({
          status: 'APPROVED',
          approvedBy: actor.id,
          approvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(schema.mbFundTransfers.id, transferId))
        .returning();

      const [sender] = await tx
        .select({ name: schema.users.name })
        .from(schema.users)
        .where(eq(schema.users.id, transfer.senderMbId))
        .limit(1);

      return { updated, transfer, senderName: sender?.name ?? 'A media buyer', autoAccepted: false };
    });

    if (this.notifications && result.updated && result.autoAccepted) {
      const amountLabel = `₦${Number(result.transfer.amount).toLocaleString()}`;
      const data = {
        transferId,
        link: '/admin/marketing/funding?section=peer&direction=all&status=ACCEPTED',
      };
      // Sender: their money has now moved.
      this.notifications.enqueueCreate({
        userId: result.transfer.senderMbId,
        type: 'mb_fund_transfer:accepted',
        title: 'Peer fund transfer completed',
        body: `Your ${amountLabel} transfer was approved and received.`,
        data,
      });
    }

    if (this.notifications && result.updated && !result.autoAccepted) {
      const amountLabel = `₦${Number(result.transfer.amount).toLocaleString()}`;
      const data = {
        transferId,
        link: '/admin/marketing/funding?section=peer&direction=all&status=APPROVED',
      };
      this.notifications.enqueueCreate({
        userId: result.transfer.receiverMbId,
        type: 'mb_fund_transfer:approved',
        title: 'Peer fund transfer ready to accept',
        body: `${result.senderName} sent you ${amountLabel}. Tap to accept.`,
        data,
      });
      this.notifications.enqueueCreate({
        userId: result.transfer.senderMbId,
        type: 'mb_fund_transfer:approved',
        title: 'Peer fund transfer approved',
        body: `Your ${amountLabel} transfer was approved. Waiting for the recipient to accept.`,
        data,
      });
    }

    return result.updated;
  }

  async rejectMbFundTransfer(transferId: string, rejectionReason: string, actor: SessionUser) {
    // The sender (cancel) and receiver (decline) may reject. So may whoever is
    // allowed to approve it: the HoM's approval inbox needs a Reject that works.
    const [parties] = await this.db
      .select({ senderMbId: schema.mbFundTransfers.senderMbId, receiverMbId: schema.mbFundTransfers.receiverMbId })
      .from(schema.mbFundTransfers)
      .where(eq(schema.mbFundTransfers.id, transferId))
      .limit(1);
    if (!parties) throw new TRPCError({ code: 'NOT_FOUND', message: 'Transfer not found' });
    const isParty = parties.senderMbId === actor.id || parties.receiverMbId === actor.id;
    if (!isParty) await this.assertMayApprovePeerTransfer(transferId, actor);

    const result = await withActor(this.db, actor, async (tx) => {
      const [transfer] = await tx
        .select()
        .from(schema.mbFundTransfers)
        .where(eq(schema.mbFundTransfers.id, transferId))
        .limit(1);

      if (!transfer) throw new TRPCError({ code: 'NOT_FOUND', message: 'Transfer not found' });
      // Who may reject was checked above (a party, or an allowed approver).
      if (transfer.status !== 'PENDING') throw new TRPCError({ code: 'BAD_REQUEST', message: 'Transfer is not pending' });

      const [updated] = await tx
        .update(schema.mbFundTransfers)
        .set({
          status: 'REJECTED',
          rejectedBy: actor.id,
          rejectedAt: new Date(),
          rejectionReason,
          updatedAt: new Date(),
        })
        .where(eq(schema.mbFundTransfers.id, transferId))
        .returning();

      return { updated, transfer };
    });

    if (this.notifications && result.updated) {
      const amountLabel = `₦${Number(result.transfer.amount).toLocaleString()}`;
      const data = {
        transferId,
        link: '/admin/marketing/funding?section=peer&direction=all&status=REJECTED',
      };
      this.notifications.enqueueCreate({
        userId: result.transfer.senderMbId,
        type: 'mb_fund_transfer:rejected',
        title: 'Peer fund transfer rejected',
        body: `Your ${amountLabel} transfer was rejected: ${rejectionReason}`,
        data,
      });
      this.notifications.enqueueCreate({
        userId: result.transfer.receiverMbId,
        type: 'mb_fund_transfer:rejected',
        title: 'Peer fund transfer rejected',
        body: `An incoming ${amountLabel} transfer to you was rejected: ${rejectionReason}`,
        data,
      });
    }

    return result.updated;
  }

  async acceptMbFundTransfer(transferId: string, actor: SessionUser, branchId: string | null, effectiveBranchIds?: string[] | null) {
    const result = await withActor(this.db, actor, async (tx) => {
      const [transfer] = await tx
        .select()
        .from(schema.mbFundTransfers)
        .where(eq(schema.mbFundTransfers.id, transferId))
        .limit(1);

      if (!transfer) throw new TRPCError({ code: 'NOT_FOUND', message: 'Transfer not found' });
      if (transfer.status !== 'APPROVED') throw new TRPCError({ code: 'BAD_REQUEST', message: 'Transfer must be approved before accepting' });
      if (transfer.receiverMbId !== actor.id) throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the recipient can accept' });

      // Re-check sender balance inside transaction
      const senderBalance = await this.computeMbBalanceInTx(tx, transfer.senderMbId, branchId, effectiveBranchIds);
      this.assertSufficientMbBalance(senderBalance, Number(transfer.amount));

      // Create ledger entry: sender→receiver, COMPLETED (both parties agreed)
      const [ledgerEntry] = await tx
        .insert(schema.marketingFunding)
        .values({
          senderId: transfer.senderMbId,
          receiverId: transfer.receiverMbId,
          amount: transfer.amount,
          status: 'COMPLETED',
          sentAt: new Date(),
          verifiedAt: new Date(),
        })
        .returning();

      // Mark transfer as accepted
      const [updated] = await tx
        .update(schema.mbFundTransfers)
        .set({
          status: 'ACCEPTED',
          acceptedAt: new Date(),
          ledgerEntryId: ledgerEntry?.id ?? null,
          updatedAt: new Date(),
        })
        .where(eq(schema.mbFundTransfers.id, transferId))
        .returning();

      const [receiver] = await tx
        .select({ name: schema.users.name })
        .from(schema.users)
        .where(eq(schema.users.id, actor.id))
        .limit(1);

      return { updated, transfer, receiverName: receiver?.name ?? 'Recipient' };
    });

    if (this.notifications && result.updated) {
      const amountLabel = `₦${Number(result.transfer.amount).toLocaleString()}`;
      const data = {
        transferId,
        link: '/admin/marketing/funding?section=peer&direction=all&status=ACCEPTED',
      };
      this.notifications.enqueueCreate({
        userId: result.transfer.senderMbId,
        type: 'mb_fund_transfer:accepted',
        title: 'Peer fund transfer accepted',
        body: `${result.receiverName} accepted your ${amountLabel} transfer.`,
        data,
      });
      // HoM FYI that the peer transfer completed (third party in MB→MB).
      this.notifications.enqueueCreateForRole('HEAD_OF_MARKETING', {
        type: 'mb_fund_transfer:accepted',
        title: 'Peer fund transfer completed',
        body: `${result.receiverName} accepted a ${amountLabel} peer transfer.`,
        data,
      });
      // Supervisor approver (not HoM) also gets the completion ping.
      if (
        result.transfer.approvedBy &&
        result.transfer.approvedBy !== result.transfer.senderMbId &&
        result.transfer.approvedBy !== result.transfer.receiverMbId
      ) {
        this.notifications.enqueueCreate({
          userId: result.transfer.approvedBy,
          type: 'mb_fund_transfer:accepted',
          title: 'Peer fund transfer completed',
          body: `${result.receiverName} accepted a ${amountLabel} peer transfer you approved.`,
          data,
        });
      }
    }

    return result.updated;
  }

  async listMbFundTransfers(
    input: { direction: string; status?: string; page: number; limit: number; startDate?: string; endDate?: string },
    actorId: string,
    actorRole: string,
    branchId: string | null,
    effectiveBranchIds?: string[] | null,
    /**
     * Media Buyer callers only: the team they supervise (excluding self). In
     * the approval inbox they see only transfers between two team members,
     * the same rule `assertMayApprovePeerTransfer` enforces.
     */
    supervisedTeamIds?: string[],
  ) {
    const conditions: Parameters<typeof and>[0][] = [];

    // Role-based scoping. pending_approval is an approver inbox (branch PENDING
    // rows) — must not fall through MEDIA_BUYER self-scope or supervisors miss
    // team transfers awaiting approval.
    if (input.direction === 'pending_approval') {
      conditions.push(eq(schema.mbFundTransfers.status, 'PENDING'));
      if (branchId) conditions.push(eq(schema.mbFundTransfers.branchId, branchId));
      if (effectiveBranchIds?.length) {
        conditions.push(inArray(schema.mbFundTransfers.branchId, effectiveBranchIds));
      }
      if (actorRole === 'MEDIA_BUYER') {
        const team = supervisedTeamIds ?? [];
        if (team.length === 0) {
          conditions.push(sql`false`);
        } else {
          conditions.push(inArray(schema.mbFundTransfers.senderMbId, team));
          conditions.push(inArray(schema.mbFundTransfers.receiverMbId, team));
        }
      }
    } else if (actorRole === 'MEDIA_BUYER') {
      if (input.direction === 'sent') {
        conditions.push(eq(schema.mbFundTransfers.senderMbId, actorId));
      } else if (input.direction === 'received') {
        conditions.push(eq(schema.mbFundTransfers.receiverMbId, actorId));
      } else {
        // 'all' — show sent and received
        conditions.push(
          or(
            eq(schema.mbFundTransfers.senderMbId, actorId),
            eq(schema.mbFundTransfers.receiverMbId, actorId),
          )!,
        );
      }
    } else {
      // HoM / Admin / supervisor-as-approver — all transfers in branch scope
      if (branchId) conditions.push(eq(schema.mbFundTransfers.branchId, branchId));
      if (effectiveBranchIds?.length) {
        conditions.push(inArray(schema.mbFundTransfers.branchId, effectiveBranchIds));
      }
    }

    if (input.status && input.direction !== 'pending_approval') {
      conditions.push(eq(schema.mbFundTransfers.status, input.status as 'PENDING' | 'APPROVED' | 'REJECTED' | 'ACCEPTED'));
    }
    if (input.startDate) conditions.push(gte(schema.mbFundTransfers.createdAt, nigeriaDayStart(input.startDate)));
    if (input.endDate) conditions.push(lte(schema.mbFundTransfers.createdAt, nigeriaDayEnd(input.endDate)));

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = (input.page - 1) * input.limit;

    const senderAlias = alias(schema.users, 'mb_ft_sender');
    const receiverAlias = alias(schema.users, 'mb_ft_receiver');
    const approverAlias = alias(schema.users, 'mb_ft_approver');

    const [rows, totalRows] = await Promise.all([
      this.db
        .select({
          id: schema.mbFundTransfers.id,
          senderMbId: schema.mbFundTransfers.senderMbId,
          senderName: senderAlias.name,
          receiverMbId: schema.mbFundTransfers.receiverMbId,
          receiverName: receiverAlias.name,
          amount: schema.mbFundTransfers.amount,
          reason: schema.mbFundTransfers.reason,
          status: schema.mbFundTransfers.status,
          branchId: schema.mbFundTransfers.branchId,
          createdAt: schema.mbFundTransfers.createdAt,
          approvedBy: schema.mbFundTransfers.approvedBy,
          approverName: approverAlias.name,
          approvedAt: schema.mbFundTransfers.approvedAt,
          rejectedAt: schema.mbFundTransfers.rejectedAt,
          rejectionReason: schema.mbFundTransfers.rejectionReason,
          acceptedAt: schema.mbFundTransfers.acceptedAt,
        })
        .from(schema.mbFundTransfers)
        .leftJoin(senderAlias, eq(senderAlias.id, schema.mbFundTransfers.senderMbId))
        .leftJoin(receiverAlias, eq(receiverAlias.id, schema.mbFundTransfers.receiverMbId))
        .leftJoin(approverAlias, eq(approverAlias.id, schema.mbFundTransfers.approvedBy))
        .where(whereClause)
        .orderBy(desc(schema.mbFundTransfers.createdAt))
        .limit(input.limit)
        .offset(offset),
      this.db.select({ count: count() }).from(schema.mbFundTransfers).where(whereClause),
    ]);

    return {
      transfers: rows,
      pagination: {
        page: input.page,
        limit: input.limit,
        total: totalRows[0]?.count ?? 0,
        totalPages: Math.ceil((totalRows[0]?.count ?? 0) / input.limit),
      },
    };
  }

  /** List all active users in a branch (for fund transfer recipient selector). */
  /**
   * Peer-transfer recipients for a team supervisor: active Media Buyers,
   * supervisors and Heads of Marketing who share a company with them, any branch.
   */
  async listCompanyMarketersForTransfer(userId: string): Promise<Array<{ id: string; name: string }>> {
    const companies = await userCompanyIds(this.db, userId);
    if (companies.length === 0) return [];
    const rows = await this.db.execute<{ id: string; name: string }>(sql`
      SELECT DISTINCT u.id, u.name
      FROM users u
      JOIN branches b
        ON b.id = u.primary_branch_id
        OR b.id IN (SELECT ub.branch_id FROM user_branches ub WHERE ub.user_id = u.id)
      WHERE u.status = 'ACTIVE'
        AND u.role IN ('MEDIA_BUYER', 'HEAD_OF_MARKETING')
        AND u.id <> ${userId}
        AND b.group_id IN (${sql.join(companies.map((g) => sql`${g}::uuid`), sql`, `)})
      ORDER BY u.name
    `);
    return rows as unknown as Array<{ id: string; name: string }>;
  }

  async listBranchMembersForTransfer(
    branchId: string,
  ): Promise<Array<{ id: string; name: string }>> {
    const rows = await this.db
      .select({ id: schema.users.id, name: schema.users.name })
      .from(schema.userBranches)
      .innerJoin(schema.users, eq(schema.userBranches.userId, schema.users.id))
      .where(
        and(
          eq(schema.userBranches.branchId, branchId),
          eq(schema.users.status, 'ACTIVE'),
          // Same receivers createMbFundTransfer accepts (not HR, CS, ...).
          inArray(schema.users.role, [...PEER_TRANSFER_RECEIVER_ROLES] as Array<'MEDIA_BUYER' | 'HEAD_OF_MARKETING'>),
        ),
      )
      .orderBy(asc(schema.users.name));
    return rows;
  }

  // ── Daily Ad Spend (Simplified Flow — 2026-05) ─────────────────────────────

  /** Count non-DELETED orders created on a single Nigeria-timezone day for this MB. */
  async getOrderCountForDate(
    mediaBuyerId: string,
    spendDate: string,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
  ): Promise<number> {
    const dayStart = nigeriaDayStart(spendDate);
    const dayEnd = nigeriaDayEnd(spendDate);
    const conditions: SQL[] = [
      eq(schema.orders.mediaBuyerId, mediaBuyerId),
      sql`${schema.orders.status} != 'DELETED'`,
      gte(schema.orders.createdAt, dayStart),
      lte(schema.orders.createdAt, dayEnd),
    ];
    const bCond = branchScopeCondition(schema.orders.branchId, branchId, effectiveBranchIds);
    if (bCond) conditions.push(bCond);
    const [row] = await this.db.select({ c: count() }).from(schema.orders).where(and(...conditions));
    return Number(row?.c ?? 0);
  }

  /**
   * Returns order count + any existing daily-flow record for (MB, date).
   * Used by the frontend form to show order count and detect upsert vs create.
   */
  async getOrderCountForAdSpendDate(
    spendDate: string,
    mediaBuyerId: string,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
  ): Promise<{
    orderCount: number;
    existingRecord: { id: string; spendAmount: string; status: string; orderCountSnapshot: number | null } | null;
  }> {
    const orderCount = await this.getOrderCountForDate(mediaBuyerId, spendDate, branchId, effectiveBranchIds);
    const dayStart = nigeriaDayStart(spendDate);
    const dayEnd = nigeriaDayEnd(spendDate);
    const [existing] = await this.db
      .select({
        id: schema.adSpendLogs.id,
        spendAmount: schema.adSpendLogs.spendAmount,
        status: schema.adSpendLogs.status,
        orderCountSnapshot: schema.adSpendLogs.orderCountSnapshot,
      })
      .from(schema.adSpendLogs)
      .where(
        and(
          eq(schema.adSpendLogs.mediaBuyerId, mediaBuyerId),
          gte(schema.adSpendLogs.spendDate, dayStart),
          lte(schema.adSpendLogs.spendDate, dayEnd),
          isNull(schema.adSpendLogs.productId),
          eq(schema.adSpendLogs.category, 'AD_SPEND'),
        ),
      )
      .limit(1);
    return { orderCount, existingRecord: existing ?? null };
  }

  /**
   * Simplified daily ad spend upsert.
   * - No existing record: creates a new PENDING row.
   * - Existing PENDING/REJECTED: updates spend + refreshes order count snapshot.
   * - Existing APPROVED: flips to PENDING (edit-after-lock), updates spend + snapshot.
   */
  async logDailyAdSpend(
    input: LogDailyAdSpendInput,
    actor: SessionUser,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
  ) {
    const mediaBuyerId = actor.id;
    const orderCount = await this.getOrderCountForDate(mediaBuyerId, input.spendDate, branchId, effectiveBranchIds);

    const dayStart = nigeriaDayStart(input.spendDate);
    const dayEnd = nigeriaDayEnd(input.spendDate);
    const [existing] = await this.db
      .select()
      .from(schema.adSpendLogs)
      .where(
        and(
          eq(schema.adSpendLogs.mediaBuyerId, mediaBuyerId),
          gte(schema.adSpendLogs.spendDate, dayStart),
          lte(schema.adSpendLogs.spendDate, dayEnd),
          isNull(schema.adSpendLogs.productId),
          eq(schema.adSpendLogs.category, 'AD_SPEND'),
        ),
      )
      .limit(1);

    const cpa = orderCount > 0 ? Number(input.spendAmount) / orderCount : null;

    if (existing) {
      const wasApproved = existing.status === 'APPROVED';
      const wasRejected = existing.status === 'REJECTED';
      // Balance check on the delta: if the new amount is higher than the old,
      // the MB needs enough balance to cover the increase.
      const oldAmount = wasRejected ? 0 : Number(existing.spendAmount);
      const delta = input.spendAmount - oldAmount;
      const row = await withActor(this.db, actor, async (tx) => {
        if (delta > 0) {
          const balance = await this.computeMbBalanceInTx(tx, mediaBuyerId, branchId ?? null, effectiveBranchIds);
          this.assertSufficientMbBalance(balance, delta);
        }
        // The snapshot above is recomputed for the active branch, so the row
        // follows it; with no active branch, keep the stamp it already has.
        const spendBranchId =
          branchId ??
          existing.branchId ??
          (await this.resolveAdSpendBranchIdInTx(tx, mediaBuyerId, null, effectiveBranchIds));
        const [updated] = await tx
          .update(schema.adSpendLogs)
          .set({
            spendAmount: sql`${String(input.spendAmount)}::numeric`,
            orderCountSnapshot: orderCount,
            branchId: spendBranchId,
            ...(wasApproved || wasRejected
              ? {
                  status: 'PENDING' as const,
                  approvedAt: null,
                  approvedBy: null,
                  rejectionReason: null,
                  rejectedAt: null,
                  rejectedBy: null,
                }
              : {}),
          })
          .where(eq(schema.adSpendLogs.id, existing.id))
          .returning();
        return updated;
      });

      if (wasApproved) {
        void this.notifyAdSpendReApprovalNeeded(actor, input.spendDate, branchId);
      }

      return { record: row!, orderCount, cpa, isUpdate: true };
    }

    // Insert new record — enforce balance check
    const row = await withActor(this.db, actor, async (tx) => {
      const balance = await this.computeMbBalanceInTx(tx, mediaBuyerId, branchId ?? null, effectiveBranchIds);
      this.assertSufficientMbBalance(balance, input.spendAmount);
      const spendBranchId = await this.resolveAdSpendBranchIdInTx(tx, mediaBuyerId, branchId, effectiveBranchIds);
      const [inserted] = await tx
        .insert(schema.adSpendLogs)
        .values({
          mediaBuyerId,
          productId: null,
          campaignId: null,
          branchId: spendBranchId,
          spendAmount: sql`${String(input.spendAmount)}::numeric`,
          screenshotUrl: null,
          spendDate: new Date(input.spendDate),
          platform: 'FACEBOOK',
          orderCountSnapshot: orderCount,
        })
        .returning();
      return inserted;
    });

    void this.notifyAdSpendSubmitted(actor, input.spendDate, input.spendAmount, branchId);

    return { record: row!, orderCount, cpa, isUpdate: false };
  }

  /** Notify HoM + branch supervisors that an MB submitted new daily spend. */
  private async notifyAdSpendSubmitted(
    actor: SessionUser,
    spendDate: string,
    spendAmount: number,
    branchId?: string | null,
  ): Promise<void> {
    const recipientIds = await this.getAdSpendApproverIds(actor.id, branchId);
    const formatted = new Date(spendDate).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' });
    for (const userId of recipientIds) {
      this.notifications.enqueueCreate({
        userId,
        type: 'marketing:ad_spend_submitted',
        title: 'Ad spend logged',
        body: `${actor.name ?? 'A media buyer'} logged ₦${Math.round(spendAmount).toLocaleString('en-NG')} spend for ${formatted}.`,
        data: { mediaBuyerId: actor.id },
      });
    }
  }

  /** Notify HoM + branch supervisors that an approved spend was edited (needs re-approval). */
  private async notifyAdSpendReApprovalNeeded(
    actor: SessionUser,
    spendDate: string,
    branchId?: string | null,
  ): Promise<void> {
    const recipientIds = await this.getAdSpendApproverIds(actor.id, branchId);
    const formatted = new Date(spendDate).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' });
    for (const userId of recipientIds) {
      this.notifications.enqueueCreate({
        userId,
        type: 'marketing:ad_spend_submitted',
        title: 'Ad spend edited: re-approval needed',
        body: `${actor.name ?? 'A media buyer'} updated approved spend for ${formatted}. Review under Ads Expense.`,
        data: { mediaBuyerId: actor.id },
      });
    }
  }

  /** Resolve approver user IDs for ad spend notifications (HoM + branch marketing supervisors). */
  private async getAdSpendApproverIds(excludeUserId: string, branchId?: string | null): Promise<string[]> {
    const ids = new Set<string>();
    const [admins, heads] = await Promise.all([
      this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(and(eq(schema.users.status, 'ACTIVE'), inArray(schema.users.role, ['SUPER_ADMIN', 'ADMIN']))),
      this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(
          and(
            eq(schema.users.status, 'ACTIVE'),
            eq(schema.users.role, 'HEAD_OF_MARKETING'),
            ...(branchId ? [eq(schema.users.primaryBranchId, branchId)] : []),
          ),
        ),
    ]);
    for (const r of [...admins, ...heads]) {
      if (r.id !== excludeUserId) ids.add(r.id);
    }
    return [...ids];
  }

  /**
   * Read-only preview for the Log Ad Spend form: orders (all statuses) for this buyer +
   * campaign + product with created_at after the UTC calendar day of the latest APPROVED
   * prior spend (strictly before spendDate), through now. Indicative CPA = spendAmount / count.
   */
  async previewAdSpendInterval(
    input: PreviewAdSpendIntervalInput,
    mediaBuyerId: string,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
  ) {
    if (branchId) {
      const [campaign] = await this.db
        .select({ id: schema.campaigns.id })
        .from(schema.campaigns)
        .where(
          and(eq(schema.campaigns.id, input.campaignId), eq(schema.campaigns.branchId, branchId)),
        )
        .limit(1);
      if (!campaign) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Campaign is not in your active branch',
        });
      }
    }

    const branchCampaignIds = await this.getBranchCampaignIds(branchId, effectiveBranchIds);
    if (branchCampaignIds && branchCampaignIds.length === 0) {
      return {
        orderCount: 0,
        priorSpendDate: null as string | null,
        windowStartExclusive: null as string | null,
        indicativeCpa: null as number | null,
      };
    }
    if (branchCampaignIds && !branchCampaignIds.includes(input.campaignId)) {
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Campaign is not in your active branch' });
    }

    return this.getAdSpendIntervalSnapshot({
      mediaBuyerId,
      campaignId: input.campaignId,
      productId: input.productId,
      spendDate: input.spendDate,
      spendAmount: input.spendAmount ?? 0,
      branchId,
      branchCampaignIds,
    });
  }

  /**
   * Public counterpart of `getCampaignOrderTotalSnapshot` — used by the new
   * Add Expense modal so the Media Buyer can see the campaign's actual order
   * count and split it across the lines they're logging.
   */
  async getCampaignOrderTotalForBatch(
    input: CampaignOrderTotalForBatchInput,
    mediaBuyerId: string,
    branchId?: string | null,
    _effectiveBranchIds?: string[] | null,
  ) {
    if (branchId) {
      const [campaign] = await this.db
        .select({ id: schema.campaigns.id })
        .from(schema.campaigns)
        .where(
          and(eq(schema.campaigns.id, input.campaignId), eq(schema.campaigns.branchId, branchId)),
        )
        .limit(1);
      if (!campaign) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Campaign is not in your active branch',
        });
      }
    }

    return this.getCampaignOrderTotalSnapshot({
      mediaBuyerId,
      campaignId: input.campaignId,
      spendDate: input.spendDate,
      branchId,
    });
  }

  /**
   * All distinct mediaBuyerId values present in ad_spend_logs, optionally
   * scoped to a branch's campaigns (+ daily-flow NULL-campaign rows).
   * Used to backfill the filter dropdown with MBs no longer in the branch.
   */
  async distinctAdSpendMediaBuyerIds(branchId?: string | null, effectiveBranchIds?: string[] | null): Promise<string[]> {
    const conditions: SQL[] = [];
    const spendBranchCond = adSpendBranchScopeCondition(branchId, effectiveBranchIds);
    if (spendBranchCond) conditions.push(spendBranchCond);
    const rows = await this.db
      .selectDistinct({ mediaBuyerId: schema.adSpendLogs.mediaBuyerId })
      .from(schema.adSpendLogs)
      .where(conditions.length > 0 ? and(...conditions) : undefined);
    return rows.map((r) => r.mediaBuyerId);
  }

  /**
   * Ad spend compliance gaps — scans backwards from today and returns the
   * first `minGapDays` days that have at least one MB with no logged spend.
   * Scans up to `scanDays` into the past (default 90) to find enough gaps.
   */
  async getAdSpendComplianceGaps(
    minGapDays: number = 30,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    restrictToMediaBuyerIds?: string[],
  ): Promise<
    Array<{
      date: string;
      filledCount: number;
      totalMBs: number;
      unfilledMBs: Array<{ id: string; name: string }>;
    }>
  > {
    const scanDays = Math.max(minGapDays, 90);

    // Get all active MBs scoped by branch (include createdAt to skip pre-creation dates)
    const allBuyers = await this.db
      .select({ id: schema.users.id, name: schema.users.name, createdAt: schema.users.createdAt })
      .from(schema.users)
      .where(and(eq(schema.users.role, 'MEDIA_BUYER'), eq(schema.users.status, 'ACTIVE')));

    const branchUserIds = await this.getBranchUserIds(branchId, effectiveBranchIds);
    let eligibleBuyers = branchUserIds
      ? allBuyers.filter((b) => branchUserIds.includes(b.id))
      : allBuyers;
    if (restrictToMediaBuyerIds && restrictToMediaBuyerIds.length > 0) {
      const allow = new Set(restrictToMediaBuyerIds);
      eligibleBuyers = eligibleBuyers.filter((b) => allow.has(b.id));
    }

    if (eligibleBuyers.length === 0) return [];

    // Build date range: last scanDays days (Nigeria time)
    const now = new Date();
    const nigeriaFormatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Lagos',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const dates: string[] = [];
    for (let i = 0; i < scanDays; i++) {
      const d = new Date(now);
      d.setDate(now.getDate() - i);
      dates.push(nigeriaFormatter.format(d));
    }

    const startDate = dates[dates.length - 1]!;
    const endDate = dates[0]!;
    const buyerIds = eligibleBuyers.map((b) => b.id);

    // Single query: get all (mediaBuyerId, spendDate) pairs in the range
    const spendRows = await this.db
      .select({
        mediaBuyerId: schema.adSpendLogs.mediaBuyerId,
        spendDay: sql<string>`to_char(${schema.adSpendLogs.spendDate} AT TIME ZONE 'Africa/Lagos', 'YYYY-MM-DD')`,
      })
      .from(schema.adSpendLogs)
      .where(
        and(
          inArray(schema.adSpendLogs.mediaBuyerId, buyerIds),
          gte(schema.adSpendLogs.spendDate, nigeriaDayStart(startDate)),
          lte(schema.adSpendLogs.spendDate, nigeriaDayEnd(endDate)),
        ),
      )
      .groupBy(
        schema.adSpendLogs.mediaBuyerId,
        sql`to_char(${schema.adSpendLogs.spendDate} AT TIME ZONE 'Africa/Lagos', 'YYYY-MM-DD')`,
      );

    // Build a set of "buyerId:date" for quick lookup
    const filledSet = new Set(spendRows.map((r) => `${r.mediaBuyerId}:${r.spendDay}`));
    const buyerMap = new Map(eligibleBuyers.map((b) => [b.id, b.name]));
    // Map each buyer to their first required date (day AFTER creation in Nigeria TZ)
    const buyerFirstRequiredDate = new Map(
      eligibleBuyers.map((b) => {
        const createdDay = nigeriaFormatter.format(b.createdAt);
        const nextDay = new Date(`${createdDay}T00:00:00+01:00`);
        nextDay.setDate(nextDay.getDate() + 1);
        return [b.id, nigeriaFormatter.format(nextDay)];
      }),
    );

    const result: Array<{
      date: string;
      filledCount: number;
      totalMBs: number;
      unfilledMBs: Array<{ id: string; name: string }>;
    }> = [];

    for (const date of dates) {
      const unfilled: Array<{ id: string; name: string }> = [];
      // Only count MBs whose first required date is on or before this date
      const eligibleForDate = buyerIds.filter((id) => (buyerFirstRequiredDate.get(id) ?? '9999') <= date);
      for (const buyerId of eligibleForDate) {
        if (!filledSet.has(`${buyerId}:${date}`)) {
          unfilled.push({ id: buyerId, name: buyerMap.get(buyerId) ?? 'Unknown' });
        }
      }
      // Only include days with gaps
      if (unfilled.length > 0) {
        unfilled.sort((a, b) => a.name.localeCompare(b.name));
        result.push({
          date,
          filledCount: eligibleForDate.length - unfilled.length,
          totalMBs: eligibleForDate.length,
          unfilledMBs: unfilled,
        });
        if (result.length >= minGapDays) break;
      }
    }

    return result;
  }

  /**
   * Returns the list of Nigeria-TZ dates for which a single Media Buyer has
   * NOT logged any ad spend entry. Dates within the 2-day grace window
   * (yesterday + today) are excluded — only older dates count as backlog.
   */
  async getMyAdSpendBacklog(userId: string): Promise<{ missingDates: string[]; isBlocked: boolean }> {
    // 24-hour rule: today is always excused (grace), but any past calendar day
    // left unfilled is now >24h stale and blocks the MB. cutoff = today - 1.
    const GRACE_DAYS = 1;

    // 1. Get user's creation date
    const [user] = await this.db
      .select({ createdAt: schema.users.createdAt })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);

    if (!user) return { missingDates: [], isBlocked: false };

    // 2. Compute date boundaries in Nigeria TZ
    const now = new Date();
    const nigeriaFormatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Lagos',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });

    // User's first required date = day AFTER creation (in Nigeria TZ)
    const createdDateNigeria = nigeriaFormatter.format(user.createdAt);
    const firstRequiredDate = new Date(`${createdDateNigeria}T00:00:00+01:00`);
    firstRequiredDate.setDate(firstRequiredDate.getDate() + 1);
    const firstRequired = nigeriaFormatter.format(firstRequiredDate);

    // Cutoff = today minus GRACE_DAYS (inclusive). Dates up to and including cutoff must be filled.
    const cutoffDate = new Date(now);
    cutoffDate.setDate(cutoffDate.getDate() - GRACE_DAYS);
    const cutoff = nigeriaFormatter.format(cutoffDate);

    // If the user is too new (first required date > cutoff), no backlog possible
    if (firstRequired > cutoff) return { missingDates: [], isBlocked: false };

    // 3. Generate all expected dates (firstRequired .. cutoff inclusive)
    const expectedDates: string[] = [];
    const cursor = new Date(`${firstRequired}T12:00:00+01:00`);
    const cutoffEnd = new Date(`${cutoff}T12:00:00+01:00`);
    while (cursor <= cutoffEnd) {
      expectedDates.push(nigeriaFormatter.format(cursor));
      cursor.setDate(cursor.getDate() + 1);
    }

    if (expectedDates.length === 0) return { missingDates: [], isBlocked: false };

    // 4. Query distinct spend dates for this user in the range
    const spendRows = await this.db
      .selectDistinct({
        spendDay: sql<string>`to_char(${schema.adSpendLogs.spendDate} AT TIME ZONE 'Africa/Lagos', 'YYYY-MM-DD')`,
      })
      .from(schema.adSpendLogs)
      .where(
        and(
          eq(schema.adSpendLogs.mediaBuyerId, userId),
          gte(schema.adSpendLogs.spendDate, nigeriaDayStart(expectedDates[0]!)),
          lte(schema.adSpendLogs.spendDate, nigeriaDayEnd(expectedDates[expectedDates.length - 1]!)),
        ),
      );

    const filledSet = new Set(spendRows.map((r) => r.spendDay));

    // 5. Set difference — dates without any entry
    const missingDates = expectedDates.filter((d) => !filledSet.has(d));

    return { missingDates, isBlocked: missingDates.length > 0 };
  }

  async listAdSpend(input: ListAdSpendInput, branchId?: string | null, effectiveBranchIds?: string[] | null) {
    const buyer = alias(schema.users, 'ad_spend_list_buyer');
    const prod = alias(schema.products, 'ad_spend_list_product');
    const camp = alias(schema.campaigns, 'ad_spend_list_campaign');

    const conditions: SQL[] = [];
    if (input.mediaBuyerId) {
      conditions.push(eq(schema.adSpendLogs.mediaBuyerId, input.mediaBuyerId));
    }
    if (input.mediaBuyerIds && input.mediaBuyerIds.length > 0) {
      conditions.push(inArray(schema.adSpendLogs.mediaBuyerId, input.mediaBuyerIds));
    } else if (input.mediaBuyerIds && input.mediaBuyerIds.length === 0) {
      return {
        records: [],
        totalSpend: '0',
        pagination: { page: input.page, limit: input.limit, total: 0 },
      };
    }
    if (input.productId) {
      conditions.push(eq(schema.adSpendLogs.productId, input.productId));
    }
    if (input.campaignId) {
      conditions.push(eq(schema.adSpendLogs.campaignId, input.campaignId));
    }
    if (input.status) {
      conditions.push(eq(schema.adSpendLogs.status, input.status));
    }
    if (input.category) {
      conditions.push(eq(schema.adSpendLogs.category, input.category));
    }
    if (input.excludeCategory) {
      conditions.push(ne(schema.adSpendLogs.category, input.excludeCategory));
    }
    if (input.startDate) {
      conditions.push(gte(schema.adSpendLogs.spendDate, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      conditions.push(lte(schema.adSpendLogs.spendDate, nigeriaDayEnd(input.endDate)));
    }
    {
      // Same branch rule as CPA/ROAS spend (`adSpendBranchScopeCondition`), so
      // this page's totals match the leaderboard and stat strips for the scope.
      const spendBranchCond = adSpendBranchScopeCondition(branchId, effectiveBranchIds);
      if (spendBranchCond) conditions.push(spendBranchCond);
    }
    const searchTrimmed = input.search?.trim();
    if (searchTrimmed) {
      if (trimmedSearchLooksLikeUuid(searchTrimmed)) {
        conditions.push(eq(schema.adSpendLogs.id, searchTrimmed));
      } else {
        const searchOr = or(
          ilike(buyer.name, `%${searchTrimmed}%`),
          ilike(prod.name, `%${searchTrimmed}%`),
          ilike(camp.name, `%${searchTrimmed}%`),
          ilike(schema.adSpendLogs.platformCustomLabel, `%${searchTrimmed}%`),
        );
        if (searchOr) conditions.push(searchOr);
      }
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = (input.page - 1) * input.limit;

    const [records, totalRows, totalSpendRows] = await Promise.all([
      this.db
        .select({ ...getTableColumns(schema.adSpendLogs) })
        .from(schema.adSpendLogs)
        .leftJoin(buyer, eq(schema.adSpendLogs.mediaBuyerId, buyer.id))
        .leftJoin(prod, eq(schema.adSpendLogs.productId, prod.id))
        .leftJoin(camp, eq(schema.adSpendLogs.campaignId, camp.id))
        .where(whereClause)
        .orderBy((() => {
          const dirFn = input.sortDir === 'asc' ? asc : desc;
          switch (input.sortBy) {
            case 'spendAmount': return dirFn(schema.adSpendLogs.spendAmount);
            case 'status': return dirFn(schema.adSpendLogs.status);
            case 'createdAt': return dirFn(schema.adSpendLogs.createdAt);
            default: return dirFn(schema.adSpendLogs.spendDate);
          }
        })())
        .limit(input.limit)
        .offset(offset),
      this.db
        .select({ count: count() })
        .from(schema.adSpendLogs)
        .leftJoin(buyer, eq(schema.adSpendLogs.mediaBuyerId, buyer.id))
        .leftJoin(prod, eq(schema.adSpendLogs.productId, prod.id))
        .leftJoin(camp, eq(schema.adSpendLogs.campaignId, camp.id))
        .where(whereClause),
      this.db
        .select({ total: sum(schema.adSpendLogs.spendAmount) })
        .from(schema.adSpendLogs)
        .leftJoin(buyer, eq(schema.adSpendLogs.mediaBuyerId, buyer.id))
        .leftJoin(prod, eq(schema.adSpendLogs.productId, prod.id))
        .leftJoin(camp, eq(schema.adSpendLogs.campaignId, camp.id))
        .where(whereClause),
    ]);

    // Only enrich legacy rows (campaignId + productId set) with interval snapshots.
    // Daily-flow rows (productId IS NULL) already carry orderCountSnapshot.
    const legacyRecords = records.filter((r) => r.campaignId && r.productId);
    const snapshotKeys = legacyRecords.map((r) => ({
      mediaBuyerId: r.mediaBuyerId,
      campaignId: r.campaignId!,
      productId: r.productId!,
      spendYmd: this.spendDateToYmd(r.spendDate),
      spendAmount: Number(r.spendAmount),
    }));
    const snapshotMap = legacyRecords.length > 0
      ? await this.batchAdSpendIntervalSnapshots(
          snapshotKeys,
          await this.getBranchCampaignIds(branchId, effectiveBranchIds),
          branchId,
        )
      : new Map<string, { orderCount: number; indicativeCpa: number | null }>();
    const enriched = records.map((r) => {
      // Daily-flow rows use the frozen snapshot from the row itself.
      if (!r.campaignId || !r.productId) {
        const oc = r.orderCountSnapshot ?? 0;
        const spend = Number(r.spendAmount);
        return {
          ...r,
          orderCount: oc,
          indicativeCpa: oc > 0 ? spend / oc : null,
        };
      }
      const spendYmd = this.spendDateToYmd(r.spendDate);
      const sk = this.adSpendLineSnapshotKey(r.mediaBuyerId, r.campaignId, r.productId, spendYmd);
      const snap = snapshotMap.get(sk) ?? {
        orderCount: 0,
        indicativeCpa: null,
      };
      return { ...r, orderCount: snap.orderCount, indicativeCpa: snap.indicativeCpa };
    });

    return {
      records: enriched,
      totalSpend: totalSpendRows[0]?.total ?? '0',
      pagination: { page: input.page, limit: input.limit, total: Number(totalRows[0]?.count ?? 0) },
    };
  }

  /**
   * Returns ad spend records grouped by `(spend_date, media_buyer_id)` for the
   * accordion UI on /admin/marketing/ad-spend. Each group rolls up to a single
   * accordion row showing total + line count + status.
   *
   * Rolled-up status semantics:
   *  - 'APPROVED' if every line is APPROVED
   *  - 'REJECTED' if every line is REJECTED
   *  - 'MIXED'    if both APPROVED and REJECTED appear and no PENDING
   *  - 'PENDING'  if any line is PENDING
   */
  async listAdSpendGrouped(input: ListAdSpendGroupedInput, branchId?: string | null, effectiveBranchIds?: string[] | null) {
    const page = Math.max(1, input.page ?? 1);
    const limit = Math.min(50, Math.max(1, input.limit ?? 20));

    const buyer = alias(schema.users, 'ad_spend_grouped_buyer');
    const prod = alias(schema.products, 'ad_spend_grouped_product');
    const camp = alias(schema.campaigns, 'ad_spend_grouped_campaign');

    const conditions: SQL[] = [];
    if (input.mediaBuyerId) {
      conditions.push(eq(schema.adSpendLogs.mediaBuyerId, input.mediaBuyerId));
    }
    if (input.mediaBuyerIds && input.mediaBuyerIds.length > 0) {
      conditions.push(inArray(schema.adSpendLogs.mediaBuyerId, input.mediaBuyerIds));
    } else if (input.mediaBuyerIds && input.mediaBuyerIds.length === 0) {
      return {
        groups: [],
        pagination: { page, limit, total: 0 },
      };
    }
    if (input.productId) {
      conditions.push(eq(schema.adSpendLogs.productId, input.productId));
    }
    if (input.campaignId) {
      conditions.push(eq(schema.adSpendLogs.campaignId, input.campaignId));
    }
    if (input.status) {
      conditions.push(eq(schema.adSpendLogs.status, input.status));
    }
    if (input.category) {
      conditions.push(eq(schema.adSpendLogs.category, input.category));
    }
    if (input.excludeCategory) {
      conditions.push(ne(schema.adSpendLogs.category, input.excludeCategory));
    }
    if (input.startDate) {
      conditions.push(gte(schema.adSpendLogs.spendDate, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      conditions.push(lte(schema.adSpendLogs.spendDate, nigeriaDayEnd(input.endDate)));
    }
    {
      // Same branch rule as CPA/ROAS spend (`adSpendBranchScopeCondition`), so
      // this page's totals match the leaderboard and stat strips for the scope.
      const spendBranchCond = adSpendBranchScopeCondition(branchId, effectiveBranchIds);
      if (spendBranchCond) conditions.push(spendBranchCond);
    }
    const searchTrimmed = input.search?.trim();
    if (searchTrimmed) {
      if (trimmedSearchLooksLikeUuid(searchTrimmed)) {
        conditions.push(eq(schema.adSpendLogs.id, searchTrimmed));
      } else {
        const searchOr = or(
          ilike(buyer.name, `%${searchTrimmed}%`),
          ilike(prod.name, `%${searchTrimmed}%`),
          ilike(camp.name, `%${searchTrimmed}%`),
          ilike(schema.adSpendLogs.platformCustomLabel, `%${searchTrimmed}%`),
        );
        if (searchOr) conditions.push(searchOr);
      }
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const spendDayUtc = sql`(${schema.adSpendLogs.spendDate} AT TIME ZONE 'UTC')::date`;

    const groupedFrom = this.db
      .select({
        spendDay: sql<string>`${spendDayUtc}`.mapWith(String),
        mediaBuyerId: schema.adSpendLogs.mediaBuyerId,
      })
      .from(schema.adSpendLogs)
      .leftJoin(buyer, eq(schema.adSpendLogs.mediaBuyerId, buyer.id))
      .leftJoin(prod, eq(schema.adSpendLogs.productId, prod.id))
      .leftJoin(camp, eq(schema.adSpendLogs.campaignId, camp.id))
      .where(whereClause)
      .groupBy(spendDayUtc, schema.adSpendLogs.mediaBuyerId)
      .as('ad_spend_group_keys');

    const [totalRow] = await this.db.select({ c: count() }).from(groupedFrom);
    const total = Number(totalRow?.c ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const pageSafe = Math.min(Math.max(1, page), totalPages);
    const start = (pageSafe - 1) * limit;

    const pageGroupRows = await this.db
      .select({
        spendDay: sql<string>`${spendDayUtc}`.mapWith(String),
        mediaBuyerId: schema.adSpendLogs.mediaBuyerId,
        mediaBuyerName: sql<string>`MAX(${buyer.name})`.mapWith(String),
        lineCount: count(),
        totalAmount: sum(schema.adSpendLogs.spendAmount),
        pendingLines:
          sql<number>`COALESCE(SUM(CASE WHEN ${schema.adSpendLogs.status} = 'PENDING' THEN 1 ELSE 0 END), 0)::int`.mapWith(
            Number,
          ),
        approvedLines:
          sql<number>`COALESCE(SUM(CASE WHEN ${schema.adSpendLogs.status} = 'APPROVED' THEN 1 ELSE 0 END), 0)::int`.mapWith(
            Number,
          ),
        rejectedLines:
          sql<number>`COALESCE(SUM(CASE WHEN ${schema.adSpendLogs.status} = 'REJECTED' THEN 1 ELSE 0 END), 0)::int`.mapWith(
            Number,
          ),
      })
      .from(schema.adSpendLogs)
      .leftJoin(buyer, eq(schema.adSpendLogs.mediaBuyerId, buyer.id))
      .leftJoin(prod, eq(schema.adSpendLogs.productId, prod.id))
      .leftJoin(camp, eq(schema.adSpendLogs.campaignId, camp.id))
      .where(whereClause)
      .groupBy(spendDayUtc, schema.adSpendLogs.mediaBuyerId)
      .orderBy(desc(spendDayUtc), sql`MAX(${buyer.name})`)
      .limit(limit)
      .offset(start);

    if (pageGroupRows.length === 0) {
      return {
        groups: [],
        pagination: { page: pageSafe, limit, total },
      };
    }

    const tupleOrParts = pageGroupRows.map((g) =>
      and(
        eq(schema.adSpendLogs.mediaBuyerId, g.mediaBuyerId),
        sql`${spendDayUtc} = ${g.spendDay}::date`,
      ),
    );
    const tupleOr: SQL | undefined =
      tupleOrParts.length === 0
        ? undefined
        : tupleOrParts.length === 1
          ? tupleOrParts[0]
          : or(...(tupleOrParts as [SQL, ...SQL[]]));
    const lineWhere =
      tupleOr == null ? whereClause : whereClause ? and(whereClause, tupleOr) : tupleOr;

    type LineRow = {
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
      platform: string;
      platformCustomLabel: string | null;
      spendDate: Date;
      status: string;
      rejectionReason: string | null;
      approvedAt: Date | null;
      rejectedAt: Date | null;
      createdAt: Date;
    };

    const lineRows = await this.db
      .select({
        id: schema.adSpendLogs.id,
        mediaBuyerId: schema.adSpendLogs.mediaBuyerId,
        mediaBuyerName: buyer.name,
        productId: schema.adSpendLogs.productId,
        productName: prod.name,
        campaignId: schema.adSpendLogs.campaignId,
        campaignName: camp.name,
        spendAmount: schema.adSpendLogs.spendAmount,
        screenshotUrl: schema.adSpendLogs.screenshotUrl,
        adUrl: schema.adSpendLogs.adUrl,
        platform: schema.adSpendLogs.platform,
        platformCustomLabel: schema.adSpendLogs.platformCustomLabel,
        spendDate: schema.adSpendLogs.spendDate,
        status: schema.adSpendLogs.status,
        rejectionReason: schema.adSpendLogs.rejectionReason,
        approvedAt: schema.adSpendLogs.approvedAt,
        rejectedAt: schema.adSpendLogs.rejectedAt,
        createdAt: schema.adSpendLogs.createdAt,
      })
      .from(schema.adSpendLogs)
      .leftJoin(buyer, eq(schema.adSpendLogs.mediaBuyerId, buyer.id))
      .leftJoin(prod, eq(schema.adSpendLogs.productId, prod.id))
      .leftJoin(camp, eq(schema.adSpendLogs.campaignId, camp.id))
      .where(lineWhere)
      .orderBy(desc(schema.adSpendLogs.spendDate));

    const linesByGroup = new Map<string, LineRow[]>();
    for (const row of lineRows) {
      const ymd = this.spendDateToYmd(row.spendDate);
      const gk = `${ymd}::${row.mediaBuyerId}`;
      const arr = linesByGroup.get(gk) ?? [];
      arr.push(row as LineRow);
      linesByGroup.set(gk, arr);
    }

    // Only legacy rows (with campaignId + productId) need interval snapshot enrichment.
    const snapshotInputs: Array<{
      mediaBuyerId: string;
      campaignId: string;
      productId: string;
      spendYmd: string;
      spendAmount: number;
    }> = [];
    for (const row of lineRows) {
      if (row.campaignId && row.productId) {
        snapshotInputs.push({
          mediaBuyerId: row.mediaBuyerId,
          campaignId: row.campaignId,
          productId: row.productId,
          spendYmd: this.spendDateToYmd(row.spendDate),
          spendAmount: Number(row.spendAmount),
        });
      }
    }
    const snapshotMap = snapshotInputs.length > 0 ? await this.batchAdSpendIntervalSnapshots(
      snapshotInputs,
      await this.getBranchCampaignIds(branchId, effectiveBranchIds),
      branchId,
    ) : new Map<string, { orderCount: number; indicativeCpa: number | null }>();

    // One grouped query for every (mediaBuyerId, UTC-day) pair on the page
    // instead of N COUNT round-trips. Keyed `${spendDay}::${mediaBuyerId}`.
    const overallCounts = await this.countOrdersForMediaBuyersOnUtcDays({
      pairs: pageGroupRows.map((g) => ({
        mediaBuyerId: g.mediaBuyerId,
        spendDateYmd: g.spendDay,
      })),
      branchId,
      effectiveBranchIds,
    });

    const groups = pageGroupRows.map((g) => {
      let rolledStatus: 'PENDING' | 'APPROVED' | 'REJECTED' | 'MIXED';
      if (g.pendingLines > 0) rolledStatus = 'PENDING';
      else if (g.approvedLines === g.lineCount) rolledStatus = 'APPROVED';
      else if (g.rejectedLines === g.lineCount) rolledStatus = 'REJECTED';
      else rolledStatus = 'MIXED';

      const gKey = `${g.spendDay}::${g.mediaBuyerId}`;
      const rawLines = linesByGroup.get(gKey) ?? [];
      const overallOrderCount = overallCounts.get(gKey) ?? 0;
      const totalAmt = Number(g.totalAmount);
      const overallCpa = overallOrderCount > 0 ? totalAmt / overallOrderCount : null;

      const lines = rawLines.map((line) => {
        // Daily-flow rows use frozen snapshot; legacy rows use interval calc.
        if (!line.campaignId || !line.productId) {
          const oc = (line as { orderCountSnapshot?: number | null }).orderCountSnapshot ?? 0;
          const spend = Number(line.spendAmount);
          return {
            ...line,
            orderCount: oc,
            indicativeCpa: oc > 0 ? spend / oc : null,
          } as typeof line & { orderCount: number; indicativeCpa: number | null };
        }
        const spendYmd = this.spendDateToYmd(line.spendDate);
        const sk = this.adSpendLineSnapshotKey(
          line.mediaBuyerId,
          line.campaignId,
          line.productId,
          spendYmd,
        );
        const snap = snapshotMap.get(sk) ?? { orderCount: 0, indicativeCpa: null };
        return {
          ...line,
          spendDate: spendYmd,
          approvedAt:
            line.approvedAt == null
              ? null
              : line.approvedAt instanceof Date
                ? line.approvedAt.toISOString()
                : line.approvedAt,
          rejectedAt:
            line.rejectedAt == null
              ? null
              : line.rejectedAt instanceof Date
                ? line.rejectedAt.toISOString()
                : line.rejectedAt,
          createdAt: line.createdAt instanceof Date ? line.createdAt.toISOString() : line.createdAt,
          orderCount: snap.orderCount,
          indicativeCpa: snap.indicativeCpa,
        };
      });

      return {
        spendDate: g.spendDay,
        mediaBuyerId: g.mediaBuyerId,
        mediaBuyerName: g.mediaBuyerName,
        lineCount: g.lineCount,
        totalAmount: String(g.totalAmount ?? '0'),
        rolledStatus,
        overallOrderCount,
        overallCpa,
        lines,
      };
    });

    return {
      groups,
      pagination: { page: pageSafe, limit, total },
    };
  }

  async adSpendStatusCounts(input: AdSpendStatusCountsInput, branchId?: string | null, effectiveBranchIds?: string[] | null) {
    const buyer = alias(schema.users, 'ad_spend_cnt_buyer');
    const prod = alias(schema.products, 'ad_spend_cnt_product');
    const camp = alias(schema.campaigns, 'ad_spend_cnt_campaign');

    const conditions: SQL[] = [];
    if (input.mediaBuyerId) {
      conditions.push(eq(schema.adSpendLogs.mediaBuyerId, input.mediaBuyerId));
    }
    if (input.mediaBuyerIds && input.mediaBuyerIds.length > 0) {
      conditions.push(inArray(schema.adSpendLogs.mediaBuyerId, input.mediaBuyerIds));
    } else if (input.mediaBuyerIds && input.mediaBuyerIds.length === 0) {
      return { PENDING: 0, APPROVED: 0, REJECTED: 0, ALL: 0 };
    }
    if (input.productId) {
      conditions.push(eq(schema.adSpendLogs.productId, input.productId));
    }
    if (input.campaignId) {
      conditions.push(eq(schema.adSpendLogs.campaignId, input.campaignId));
    }
    if (input.category) {
      conditions.push(eq(schema.adSpendLogs.category, input.category));
    }
    if (input.excludeCategory) {
      conditions.push(ne(schema.adSpendLogs.category, input.excludeCategory));
    }
    if (input.startDate) {
      conditions.push(gte(schema.adSpendLogs.spendDate, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      conditions.push(lte(schema.adSpendLogs.spendDate, nigeriaDayEnd(input.endDate)));
    }
    {
      // Same branch rule as CPA/ROAS spend (`adSpendBranchScopeCondition`), so
      // this page's totals match the leaderboard and stat strips for the scope.
      const spendBranchCond = adSpendBranchScopeCondition(branchId, effectiveBranchIds);
      if (spendBranchCond) conditions.push(spendBranchCond);
    }
    const searchTrimmed = input.search?.trim();
    if (searchTrimmed) {
      if (trimmedSearchLooksLikeUuid(searchTrimmed)) {
        conditions.push(eq(schema.adSpendLogs.id, searchTrimmed));
      } else {
        const searchOr = or(
          ilike(buyer.name, `%${searchTrimmed}%`),
          ilike(prod.name, `%${searchTrimmed}%`),
          ilike(camp.name, `%${searchTrimmed}%`),
        );
        if (searchOr) conditions.push(searchOr);
      }
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const rows = await this.db
      .select({
        status: schema.adSpendLogs.status,
        c: count(),
      })
      .from(schema.adSpendLogs)
      .leftJoin(buyer, eq(schema.adSpendLogs.mediaBuyerId, buyer.id))
      .leftJoin(prod, eq(schema.adSpendLogs.productId, prod.id))
      .leftJoin(camp, eq(schema.adSpendLogs.campaignId, camp.id))
      .where(whereClause)
      .groupBy(schema.adSpendLogs.status);

    const out = { PENDING: 0, APPROVED: 0, REJECTED: 0, ALL: 0 };
    for (const r of rows) {
      const n = Number(r.c);
      if (r.status === 'PENDING') out.PENDING = n;
      else if (r.status === 'APPROVED') out.APPROVED = n;
      else if (r.status === 'REJECTED') out.REJECTED = n;
      out.ALL += n;
    }
    return out;
  }

  /**
   * Aggregates counts + total spend for all non-AD_SPEND categories in a
   * **single query** (replaces the previous 15-call fan-out that saturated the
   * connection pool and crashed the page).
   */
  async getOtherExpensesSummary(
    input: {
      mediaBuyerId?: string;
      mediaBuyerIds?: string[];
      startDate?: string;
      endDate?: string;
    },
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
  ): Promise<{
    PENDING: number;
    APPROVED: number;
    REJECTED: number;
    ALL: number;
    totalSpend: number;
    pendingSpend: number;
  }> {
    const conditions: SQL[] = [
      ne(schema.adSpendLogs.category, 'AD_SPEND'),
    ];
    if (input.mediaBuyerId) {
      conditions.push(eq(schema.adSpendLogs.mediaBuyerId, input.mediaBuyerId));
    }
    if (input.mediaBuyerIds && input.mediaBuyerIds.length > 0) {
      conditions.push(inArray(schema.adSpendLogs.mediaBuyerId, input.mediaBuyerIds));
    }
    if (input.startDate) {
      conditions.push(gte(schema.adSpendLogs.spendDate, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      conditions.push(lte(schema.adSpendLogs.spendDate, nigeriaDayEnd(input.endDate)));
    }
    {
      // Same branch rule as CPA/ROAS spend (`adSpendBranchScopeCondition`), so
      // this page's totals match the leaderboard and stat strips for the scope.
      const spendBranchCond = adSpendBranchScopeCondition(branchId, effectiveBranchIds);
      if (spendBranchCond) conditions.push(spendBranchCond);
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const rows = await this.db
      .select({
        status: schema.adSpendLogs.status,
        c: count(),
        total: sum(schema.adSpendLogs.spendAmount),
      })
      .from(schema.adSpendLogs)
      .where(whereClause)
      .groupBy(schema.adSpendLogs.status);

    const out = { PENDING: 0, APPROVED: 0, REJECTED: 0, ALL: 0, totalSpend: 0, pendingSpend: 0 };
    for (const r of rows) {
      const n = Number(r.c);
      const spend = Number(r.total ?? 0);
      if (r.status === 'PENDING') {
        out.PENDING = n;
        out.pendingSpend = spend;
      } else if (r.status === 'APPROVED') {
        out.APPROVED = n;
        out.totalSpend = spend;
      } else if (r.status === 'REJECTED') {
        out.REJECTED = n;
      }
      out.ALL += n;
    }
    return out;
  }

  async getPerformanceMetrics(
    mediaBuyerId?: string,
    period: 'this_month' | 'all_time' = 'this_month',
    startDate?: string,
    endDate?: string,
    branchId?: string | null,
    assignedCsId?: string,
    supervisorScope?: OrdersAggregateSupervisorScope,
    effectiveBranchIds?: string[] | null,
    /** Which branch column to scope orders by. Defaults to `branchId` (marketing).
     *  CS/Sales roles should pass `'servicing'` so orders scope by `servicing_branch_id`. */
    orderBranchScope?: 'marketing' | 'servicing',
    /**
     * One country (currency code) picked in the top-bar switcher, or null for
     * all countries. When set: orders and cart orders are only that currency,
     * ad spend is only spend logged on that country's forms, and every money
     * figure comes back in that currency (see `currencyCode` / `fxRateMissing`
     * on the result). When null, money stays consolidated in ₦ via FX.
     */
    opts?: { currencyCode?: string | null },
  ) {
    const countryCode = opts?.currencyCode?.trim().toUpperCase() || null;
    // Started now so it overlaps the campaign / branch lookups below.
    const rateOfPromise = this.loadFxRateLookup();
    // Early returns below never await it; keep a failure from going unhandled.
    rateOfPromise.catch(() => undefined);
    let periodStart: Date | null = null;
    let periodEnd: Date | null = null;
    if (startDate && endDate) {
      periodStart = nigeriaDayStart(startDate);
      periodEnd = nigeriaDayEnd(endDate);
    } else if (period === 'this_month') {
      periodStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    }

    const spendConditions: Parameters<typeof and>[0][] = [
      eq(schema.adSpendLogs.status, 'APPROVED'),
      // Only AD_SPEND rows count toward CPA/ROAS — other categories (recruitment,
      // WhatsApp, UGC) deduct from balance but don't affect performance metrics.
      eq(schema.adSpendLogs.category, 'AD_SPEND'),
    ];
    // Same scope but for PENDING spend (stat strip breakdown).
    const pendingSpendConditions: Parameters<typeof and>[0][] = [
      eq(schema.adSpendLogs.status, 'PENDING'),
      eq(schema.adSpendLogs.category, 'AD_SPEND'),
    ];
    // Other expenses (non-AD_SPEND) — separate line item on the stat strip.
    const otherExpenseConditions: Parameters<typeof and>[0][] = [
      inArray(schema.adSpendLogs.status, ['APPROVED', 'PENDING']),
      sql`${schema.adSpendLogs.category} != 'AD_SPEND'`,
    ];
    // Helper: push the same scope condition into all spend arrays.
    const pushSpendScope = (cond: Parameters<typeof and>[0]) => {
      spendConditions.push(cond);
      pendingSpendConditions.push(cond);
      otherExpenseConditions.push(cond);
    };
    if (mediaBuyerId && mediaBuyerId !== '__system__') pushSpendScope(eq(schema.adSpendLogs.mediaBuyerId, mediaBuyerId));
    // Spend is scoped by the branch it belongs to, with the SAME branch
    // condition the orders below use (`orders.branch_id` vs branch /
    // effectiveBranchIds), so CPA never divides one scope's spend by another
    // scope's orders. One definition: `adSpendBranchScopeCondition`. Spend is
    // always marketing-scoped (it has no servicing branch).
    const spendBranchCond = adSpendBranchScopeCondition(branchId, effectiveBranchIds);
    if (spendBranchCond) pushSpendScope(spendBranchCond);
    if (
      supervisorScope &&
      !mediaBuyerId &&
      supervisorScope.mediaBuyerIds &&
      supervisorScope.mediaBuyerIds.length > 0
    ) {
      pushSpendScope(inArray(schema.adSpendLogs.mediaBuyerId, supervisorScope.mediaBuyerIds));
    }
    if (periodStart) {
      pushSpendScope(gte(schema.adSpendLogs.spendDate, periodStart));
    }
    if (periodEnd) {
      pushSpendScope(lte(schema.adSpendLogs.spendDate, periodEnd));
    }
    if (countryCode) {
      // Spend has no currency of its own: it belongs to the country of the form
      // it was logged against. Spend with no form (legacy daily flow) can't be
      // placed in a country, so it only shows under "All countries".
      pushSpendScope(
        inArray(
          schema.adSpendLogs.campaignId,
          this.db
            .select({ id: schema.campaigns.id })
            .from(schema.campaigns)
            .where(sql`${campaignCurrencyCodeSql(schema.campaigns.formConfig, schema.campaigns.branchId)} = ${countryCode}`),
        ),
      );
    }
    const spendWhere = and(...spendConditions);
    const pendingSpendWhere = and(...pendingSpendConditions);
    const otherExpenseWhere = and(...otherExpenseConditions);

    /** Same ownership semantics as `orders.list` / `getStatusCounts` (supervisor OR replaces single-ID filters). */
    const appendMetricsOrderScope = (conditions: Parameters<typeof and>[0][]) => {
      if (supervisorScope) {
        appendOrdersAggregateScopeConditions(conditions, { supervisorScope });
      } else {
        if (mediaBuyerId) {
          if (mediaBuyerId === '__system__') {
            conditions.push(isNull(schema.orders.mediaBuyerId));
          } else {
            conditions.push(eq(schema.orders.mediaBuyerId, mediaBuyerId));
          }
        }
        if (assignedCsId) conditions.push(eq(schema.orders.assignedCsId, assignedCsId));
      }
      // Branch-scope the orders side whenever a branch is in play — matches the
      // spend side above (`adSpendBranchScopeCondition`, applied regardless of
      // mediaBuyerId). Callers that want an org-wide result for one buyer (the
      // team-analysis drill) already pass `branchId = null`, so a non-null
      // branchId here always means "scope to this branch" — including for a
      // Media Buyer viewing their own metrics after switching branches.
      const branchCol = orderBranchScope === 'servicing' ? schema.orders.servicingBranchId : schema.orders.branchId;
      const bCond = branchScopeCondition(branchCol, branchId, effectiveBranchIds);
      if (bCond) conditions.push(bCond);
      // Same country condition as orders.statusCounts, so the money tiles and
      // the count tiles describe the same orders.
      const cCond = countryScopeCondition(schema.orders.currencyCode, countryCode ? [countryCode] : null);
      if (cCond) conditions.push(cCond);
    };
    const appendCartCountryScope = (conds: SQL[]) => {
      const cCond = countryScopeCondition(schema.cartOrders.currencyCode, countryCode ? [countryCode] : null);
      if (cCond) conds.push(cCond);
    };

    // CS/servicing scope includes ALL order sources (offline, edge-form, online).
    // Marketing scope: edge-form + import + cart-graduated (online). Excludes offline and delivered_follow_up.
    const isServicingScope = orderBranchScope === 'servicing';
    const orderConditions: Parameters<typeof and>[0][] = [
      // Exclude DELETED orders (editorial) from all marketing metrics.
      // CART is a synthetic frontend status — never exists in the orders table.
      sql`${schema.orders.status} != 'DELETED'`,
      // Marketing: include funnel (edge-form) and import orders.
      // Exclude offline, cart-graduated (online), and delivered_follow_up.
      // Cart-graduated orders are added separately on the frontend (only DELIVERED/REMITTED count).
      ...(isServicingScope ? [] : [
        eq(schema.orders.isFollowUp, false),
        sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} IN ('edge-form', 'import'))`,
      ]),
      // CS/servicing: include all sources (offline etc.) but exclude graduated
      // follow-up and cart-graduated orders — those have their own dashboard strips.
      // Also excludes delivered_follow_up copies (is_follow_up=false, order_source='delivered_follow_up').
      ...(isServicingScope ? [
        eq(schema.orders.isFollowUp, false),
        sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} NOT IN ('online', 'delivered_follow_up'))`,
      ] : []),
    ];
    appendMetricsOrderScope(orderConditions);
    if (periodStart) orderConditions.push(gte(schema.orders.createdAt, periodStart));
    if (periodEnd) orderConditions.push(lte(schema.orders.createdAt, periodEnd));
    const orderWhere =
      orderConditions.length > 0
        ? and(...orderConditions)
        : mediaBuyerId
          ? eq(schema.orders.mediaBuyerId, mediaBuyerId)
          : assignedCsId
            ? eq(schema.orders.assignedCsId, assignedCsId)
            : undefined;

    const deliveredConditions: Parameters<typeof and>[0][] = [
      inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
      ...(isServicingScope ? [] : [
        eq(schema.orders.isFollowUp, false),
        sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} IN ('edge-form', 'import'))`,
      ]),
      ...(isServicingScope ? [
        eq(schema.orders.isFollowUp, false),
        sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} NOT IN ('online', 'delivered_follow_up'))`,
      ] : []),
    ];
    appendMetricsOrderScope(deliveredConditions);
    // Cohort semantics: count orders **created** in period that have since
    // reached DELIVERED/REMITTED. Using `deliveredAt` here while
    // `confirmedOrders` below uses `createdAt` produced delivery rates > 100%
    // when orders from a prior period got delivered in the current one.
    if (periodStart) deliveredConditions.push(gte(schema.orders.createdAt, periodStart));
    if (periodEnd) deliveredConditions.push(lte(schema.orders.createdAt, periodEnd));
    const deliveredWhere = and(...deliveredConditions);

    // "Carry-over Delivered": same status/scope as the cohort delivered count
    // above, but counts orders DELIVERED within the LAST month of the range (by
    // delivered_at) that were GENERATED before that month began (created_at <
    // carryOverStart). Anchoring to the range's final month — not its first day —
    // is what "delivered this period from a prior month" means when the range
    // spans more than one month. The created_at bound excludes the final month's
    // own cohort. Display-only — NEVER used in deliveryRate/cpa/roas.
    // carryOverStart = first day of the range's last month. periodEnd anchors it;
    // for `this_month` (periodEnd null) periodStart already IS that month's 1st.
    const carryOverStart = periodEnd
      ? nigeriaCarryOverMonthStart(periodEnd)
      : periodStart;
    const deliveredThisMonthConditions: Parameters<typeof and>[0][] = [
      inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
      ...(isServicingScope ? [] : [
        eq(schema.orders.isFollowUp, false),
        sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} IN ('edge-form', 'import'))`,
      ]),
      ...(isServicingScope ? [
        eq(schema.orders.isFollowUp, false),
        sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} NOT IN ('online', 'delivered_follow_up'))`,
      ] : []),
    ];
    appendMetricsOrderScope(deliveredThisMonthConditions);
    if (carryOverStart) {
      deliveredThisMonthConditions.push(gte(schema.orders.deliveredAt, carryOverStart));
      deliveredThisMonthConditions.push(lt(schema.orders.createdAt, carryOverStart));
    }
    if (periodEnd) deliveredThisMonthConditions.push(lte(schema.orders.deliveredAt, periodEnd));
    const deliveredThisMonthWhere = and(...deliveredThisMonthConditions);

    // Orders that CS have scheduled (reached CONFIRMED or beyond)
    const confirmedStatuses = [
      'CONFIRMED',
      'AGENT_ASSIGNED',
      'DISPATCHED',
      'IN_TRANSIT',
      'DELIVERED',
      'PARTIALLY_DELIVERED',
      'RETURNED',
      'RESTOCKED',
      'WRITTEN_OFF',
      'REMITTED',
    ] as const;
    const confirmedConditions: Parameters<typeof and>[0][] = [
      inArray(schema.orders.status, [...confirmedStatuses]),
      ...(isServicingScope ? [] : [
        eq(schema.orders.isFollowUp, false),
        sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} IN ('edge-form', 'import'))`,
      ]),
      ...(isServicingScope ? [
        eq(schema.orders.isFollowUp, false),
        sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} NOT IN ('online', 'delivered_follow_up'))`,
      ] : []),
    ];
    appendMetricsOrderScope(confirmedConditions);
    if (periodStart) confirmedConditions.push(gte(schema.orders.createdAt, periodStart));
    if (periodEnd) confirmedConditions.push(lte(schema.orders.createdAt, periodEnd));
    const confirmedWhere = and(...confirmedConditions);

    // Cart graduated (DELIVERED/REMITTED from cart_orders table) — marketing scope only.
    // Matches getPerformanceMetricsBatched so CPA/CR/DR are consistent with leaderboard.
    const cartQuery = !isServicingScope
      ? (() => {
          const cartConds: SQL[] = [
            isNull(schema.cartOrders.deletedAt),
            inArray(schema.cartOrders.status, ['DELIVERED', 'REMITTED']),
          ];
          const bCond = branchScopeCondition(schema.cartOrders.branchId, branchId, effectiveBranchIds);
          if (bCond) cartConds.push(bCond);
          appendCartCountryScope(cartConds);
          if (mediaBuyerId && mediaBuyerId !== '__system__') cartConds.push(eq(schema.cartOrders.mediaBuyerId, mediaBuyerId));
          if (supervisorScope?.mediaBuyerIds && supervisorScope.mediaBuyerIds.length > 0) {
            cartConds.push(inArray(schema.cartOrders.mediaBuyerId, supervisorScope.mediaBuyerIds));
          }
          if (periodStart) cartConds.push(gte(schema.cartOrders.createdAt, periodStart));
          if (periodEnd) cartConds.push(lte(schema.cartOrders.createdAt, periodEnd));
          return this.db
            .select({ deliveredCount: count() })
            .from(schema.cartOrders)
            .where(and(...cartConds));
        })()
      : Promise.resolve([{ deliveredCount: 0 }] as { deliveredCount: number }[]);

    // Cart contribution to "Total Delivered This Month" — same scope but by
    // delivered_at (carry-over-inclusive). Display-only.
    const cartDeliveredThisMonthQuery = !isServicingScope
      ? (() => {
          const cartConds: SQL[] = [
            isNull(schema.cartOrders.deletedAt),
            inArray(schema.cartOrders.status, ['DELIVERED', 'REMITTED']),
          ];
          const bCond = branchScopeCondition(schema.cartOrders.branchId, branchId, effectiveBranchIds);
          if (bCond) cartConds.push(bCond);
          appendCartCountryScope(cartConds);
          if (mediaBuyerId && mediaBuyerId !== '__system__') cartConds.push(eq(schema.cartOrders.mediaBuyerId, mediaBuyerId));
          if (supervisorScope?.mediaBuyerIds && supervisorScope.mediaBuyerIds.length > 0) {
            cartConds.push(inArray(schema.cartOrders.mediaBuyerId, supervisorScope.mediaBuyerIds));
          }
          // Carry-over: delivered in the range's last month, generated before
          // that month began (carryOverStart, computed above from periodEnd).
          if (carryOverStart) {
            cartConds.push(gte(schema.cartOrders.deliveredAt, carryOverStart));
            cartConds.push(lt(schema.cartOrders.createdAt, carryOverStart));
          }
          if (periodEnd) cartConds.push(lte(schema.cartOrders.deliveredAt, periodEnd));
          return this.db.select({ deliveredCount: count() }).from(schema.cartOrders).where(and(...cartConds));
        })()
      : Promise.resolve([{ deliveredCount: 0 }] as { deliveredCount: number }[]);

    // Spend summed per company (via the form's branch): FX rates are per
    // company, so converting ₦ spend into a country's currency needs the split.
    // Spend with no form lands in the NULL-company slice.
    const spendByCompany = (where: SQL | undefined) =>
      this.db
        .select({
          groupId: schema.branches.groupId,
          total: sql<number>`coalesce(sum(${schema.adSpendLogs.spendAmount}), 0)`.mapWith(Number),
        })
        .from(schema.adSpendLogs)
        .leftJoin(schema.campaigns, eq(schema.campaigns.id, schema.adSpendLogs.campaignId))
        .leftJoin(schema.branches, eq(schema.branches.id, schema.campaigns.branchId))
        .where(where)
        .groupBy(schema.branches.groupId);

    const [
      totalSpendRows,
      pendingSpendRows,
      otherExpenseRows,
      totalOrdersRows,
      deliveredOrdersRows,
      confirmedOrdersRows,
      cartDeliveredRows,
      deliveredThisMonthRows,
      cartDeliveredThisMonthRows,
      funnelRevenueByCurrencyRows,
      cartRevenueByCurrencyRows,
      rateOf,
    ] = await Promise.all([
      spendByCompany(spendWhere),
      spendByCompany(pendingSpendWhere),
      spendByCompany(otherExpenseWhere),
      this.db.select({ count: count() }).from(schema.orders).where(orderWhere),
      this.db.select({ count: count() }).from(schema.orders).where(deliveredWhere),
      this.db.select({ count: count() }).from(schema.orders).where(confirmedWhere),
      cartQuery,
      this.db.select({ count: count() }).from(schema.orders).where(deliveredThisMonthWhere),
      cartDeliveredThisMonthQuery,
      // Delivered revenue grouped by company × frozen currency (funnel side),
      // the only funnel revenue source. Reuses `deliveredWhere` so it matches
      // the delivered count. Company is in the key because FX rates are per company.
      this.db
        .select({
          groupId: schema.branches.groupId,
          currencyCode: schema.orders.currencyCode,
          total: sql<number>`coalesce(sum(${schema.orders.totalAmount}), 0)`.mapWith(Number),
        })
        .from(schema.orders)
        .leftJoin(schema.branches, eq(schema.branches.id, schema.orders.branchId))
        .where(deliveredWhere)
        .groupBy(schema.branches.groupId, schema.orders.currencyCode),
      // Cart side, grouped by currency. Mirrors the cart delivered scope.
      !isServicingScope
        ? (() => {
            const cartConds: SQL[] = [
              isNull(schema.cartOrders.deletedAt),
              inArray(schema.cartOrders.status, ['DELIVERED', 'REMITTED']),
            ];
            const bCond = branchScopeCondition(schema.cartOrders.branchId, branchId, effectiveBranchIds);
            if (bCond) cartConds.push(bCond);
            appendCartCountryScope(cartConds);
            if (mediaBuyerId && mediaBuyerId !== '__system__') cartConds.push(eq(schema.cartOrders.mediaBuyerId, mediaBuyerId));
            if (supervisorScope?.mediaBuyerIds && supervisorScope.mediaBuyerIds.length > 0) {
              cartConds.push(inArray(schema.cartOrders.mediaBuyerId, supervisorScope.mediaBuyerIds));
            }
            if (periodStart) cartConds.push(gte(schema.cartOrders.createdAt, periodStart));
            if (periodEnd) cartConds.push(lte(schema.cartOrders.createdAt, periodEnd));
            return this.db
              .select({
                groupId: schema.branches.groupId,
                currencyCode: schema.cartOrders.currencyCode,
                total: sql<number>`coalesce(sum(${schema.cartOrders.totalAmount}), 0)`.mapWith(Number),
              })
              .from(schema.cartOrders)
              .leftJoin(schema.branches, eq(schema.branches.id, schema.cartOrders.branchId))
              .where(and(...cartConds))
              .groupBy(schema.branches.groupId, schema.cartOrders.currencyCode);
          })()
        : Promise.resolve([] as RevenueSlice[]),
      rateOfPromise,
    ]);

    const sumSlices = (rows: { total: number }[]) => rows.reduce((t, r) => t + Number(r.total ?? 0), 0);
    // ₦ figures. CPA/ROAS ratios are computed in ₦ first.
    const approvedSpendBase = sumSlices(totalSpendRows);
    const pendingSpendBase = sumSlices(pendingSpendRows);
    const otherExpensesBase = sumSlices(otherExpenseRows);
    const cartDelivered = cartDeliveredRows[0]?.deliveredCount ?? 0;
    // Revenue in ₦: each company × currency slice converted at its FX rate.
    // Currencies with no rate stay out (returned raw in `unconvertedRevenueByCurrency`).
    const metricsContext = `metrics ${mediaBuyerId ?? 'all media buyers'}`;
    const funnelFx = this.convertRevenueLogged(funnelRevenueByCurrencyRows, rateOf, `${metricsContext}, funnel`);
    const cartFx = this.convertRevenueLogged(cartRevenueByCurrencyRows, rateOf, `${metricsContext}, cart`);
    const unconvertedBase: Record<string, number> = { ...funnelFx.unconverted };
    for (const [code, amount] of Object.entries(cartFx.unconverted)) {
      unconvertedBase[code] = (unconvertedBase[code] ?? 0) + amount;
    }
    // Pure funnel cohort (orders table only) — Funnel CPA's denominator,
    // before cart-graduated deliveries are added into `totalOrders` below.
    const funnelOrders = totalOrdersRows[0]?.count ?? 0;
    const totalOrders = funnelOrders + cartDelivered;
    const deliveredOrders = (deliveredOrdersRows[0]?.count ?? 0) + cartDelivered;
    const deliveredRevenueBase = funnelFx.base + cartFx.base;
    // Per-currency delivered revenue (funnel + cart), raw amounts keyed by ISO
    // code. `deliveredRevenue` is the same money converted to ₦ (all countries)
    // or kept in the selected country's currency.
    const deliveredRevenueByCurrency: Record<string, number> = {};
    for (const r of [...funnelRevenueByCurrencyRows, ...cartRevenueByCurrencyRows]) {
      const code = (r.currencyCode ?? 'NGN').toUpperCase();
      deliveredRevenueByCurrency[code] = (deliveredRevenueByCurrency[code] ?? 0) + Number(r.total ?? 0);
    }
    const confirmedOrders = (confirmedOrdersRows[0]?.count ?? 0) + cartDelivered;
    const confirmationRate = totalOrders > 0 ? (confirmedOrders / totalOrders) * 100 : 0;
    // Carry-over-inclusive delivered count (by delivered_at). Additive/display-only.
    const deliveredThisMonth =
      (deliveredThisMonthRows[0]?.count ?? 0) + (cartDeliveredThisMonthRows[0]?.deliveredCount ?? 0);

    // ROAS is a ratio, so it is the same in any currency: both sides in ₦.
    // Revenue with no FX rate is left out (never counted 1:1).
    const trueRoasBase = approvedSpendBase > 0 ? deliveredRevenueBase / approvedSpendBase : 0;

    // Money in the selected country's currency. Revenue is already in it (the
    // orders are filtered to it); ₦ spend is converted at the company FX rate.
    // No rate → `fxRateMissing`, and the UI shows "Set FX rate" instead of a ₦
    // number under another country's symbol.
    let money = {
      approvedSpend: approvedSpendBase,
      pendingSpend: pendingSpendBase,
      otherExpenses: otherExpensesBase,
      funnelRevenue: funnelFx.base,
      cartRevenue: cartFx.base,
      unconvertedRevenueByCurrency: unconvertedBase,
      trueRoas: trueRoasBase,
      fxRateMissing: false,
    };
    if (countryCode) {
      const approvedLocal = baseToCurrency(totalSpendRows, countryCode, rateOf);
      const pendingLocal = baseToCurrency(pendingSpendRows, countryCode, rateOf);
      const otherLocal = baseToCurrency(otherExpenseRows, countryCode, rateOf);
      const fxRateMissing =
        approvedLocal == null || pendingLocal == null || otherLocal == null || Object.keys(unconvertedBase).length > 0;
      money = {
        approvedSpend: approvedLocal ?? 0,
        pendingSpend: pendingLocal ?? 0,
        otherExpenses: otherLocal ?? 0,
        funnelRevenue: revenueInCurrency(funnelRevenueByCurrencyRows, countryCode),
        cartRevenue: revenueInCurrency(cartRevenueByCurrencyRows, countryCode),
        unconvertedRevenueByCurrency: {},
        trueRoas: fxRateMissing ? 0 : trueRoasBase,
        fxRateMissing,
      };
    }
    const { approvedSpend, pendingSpend, otherExpenses } = money;
    const deliveredRevenue = money.funnelRevenue + money.cartRevenue;

    return {
      totalSpend: approvedSpend + pendingSpend,
      pendingSpend,
      approvedSpend,
      otherExpenses,
      totalOrders,
      funnelOrders,
      deliveredOrders,
      // Total Delivered This Month (carry-over-inclusive, by delivered_at).
      // Display-only — intentionally NOT used in deliveryRate/cpa/roas below.
      deliveredThisMonth,
      deliveredRevenue,
      /** Pieces of `deliveredRevenue` for CEO hero breakdown modals. */
      deliveredRevenueBreakdown: {
        funnel: money.funnelRevenue,
        cart: money.cartRevenue,
      },
      /** Delivered revenue split by frozen currency ({ NGN: x, GHS: y }), raw amounts. */
      deliveredRevenueByCurrency,
      /** Raw amounts per currency with no FX rate, left out of `deliveredRevenue` and ROAS. */
      unconvertedRevenueByCurrency: money.unconvertedRevenueByCurrency,
      confirmedOrders,
      confirmationRate,
      // CPA uses approved spend only — pending spend is unverified and would
      // inflate the metric, confusing the overview strip where "Ad Spend" shows
      // approved-only next to CPA.
      cpa: totalOrders > 0 ? approvedSpend / totalOrders : 0,
      // Ad spend / front-end orders only (excludes cart-graduated deliveries
      // that `totalOrders` carries). Approved-spend numerator, same as `cpa`.
      funnelCpa: funnelOrders > 0 ? approvedSpend / funnelOrders : 0,
      trueRoas: money.trueRoas,
      // DR = delivered cohort / total cohort (DELETED-excluded) — same
      // denominator as CR so the two read as a funnel: of every N orders
      // taken in period, X% reached confirmed-or-beyond and Y% delivered.
      // (The conditional rate delivered/confirmed lives on the CS Closer
      // leaderboard's `engaged` denominator, which is also total.)
      deliveryRate: totalOrders > 0 ? (deliveredOrders / totalOrders) * 100 : 0,
      /** Currency every money field above is in: the selected country, or null = ₦ (all countries, FX-consolidated). */
      currencyCode: countryCode,
      /** True when the selected country has no FX rate: spend, CPA and ROAS can't be shown in its currency. */
      fxRateMissing: money.fxRateMissing,
      /** CPA in ₦ whatever the display currency, so CPA colour thresholds (set in ₦) still apply. */
      cpaBase: totalOrders > 0 ? approvedSpendBase / totalOrders : 0,
    };
  }

  // ============================================
  // Media Buyer Leaderboard & CPA Alerts
  // ============================================

  /**
   * Order statuses that count as "confirmed or beyond" — orders the Sales team has
   * scheduled (got past CS_ENGAGED). Used for the confirmation-rate KPI.
   */
  private static readonly CONFIRMED_OR_BEYOND_STATUSES = [
    'CONFIRMED',
    'AGENT_ASSIGNED',
    'DISPATCHED',
    'IN_TRANSIT',
    'DELIVERED',
    'PARTIALLY_DELIVERED',
    'RETURNED',
    'RESTOCKED',
    'WRITTEN_OFF',
    'REMITTED',
  ] as const;

  /**
   * FX lookup for converting delivered revenue to ₦ (see `revenue-fx.ts`).
   * `currencies` is a few rows per company, so one unscoped read covers every
   * company an order can belong to. Concurrent callers (a page bundle runs the
   * leaderboard and metrics in parallel) share the one in-flight read; nothing
   * is kept once it settles, so a rate change is picked up on the next call.
   */
  private fxRateLookupInFlight: Promise<FxRateLookup> | null = null;
  private loadFxRateLookup(): Promise<FxRateLookup> {
    if (!this.fxRateLookupInFlight) {
      this.fxRateLookupInFlight = this.db
        .select({
          groupId: schema.currencies.groupId,
          code: schema.currencies.code,
          isDefault: schema.currencies.isDefault,
          fxRateToBase: schema.currencies.fxRateToBase,
        })
        .from(schema.currencies)
        .then(buildFxRateLookup)
        .finally(() => {
          this.fxRateLookupInFlight = null;
        });
    }
    return this.fxRateLookupInFlight;
  }

  /** Convert revenue slices to ₦, logging any slice whose SUM was not a number. */
  private convertRevenueLogged(slices: RevenueSlice[], rateOf: FxRateLookup, context: string) {
    const result = convertRevenueToBase(slices, rateOf);
    for (const bad of result.invalid) {
      this.logger.warn(
        `Delivered revenue SUM is not a number (${context}, company ${bad.groupId ?? 'none'}, ${bad.currencyCode ?? 'NGN'}): an order has an invalid total_amount; that group is left out of revenue and ROAS.`,
      );
    }
    return result;
  }

  /** Derive ratio metrics (CPA, true ROAS, delivery/confirmation rate) from raw counts. */
  private deriveBuyerMetrics(raw: {
    totalSpend: number;
    totalOrders: number;
    deliveredOrders: number;
    deliveredRevenue: number;
    confirmedOrders: number;
    deliveredThisMonth?: number;
    /**
     * Front-end/funnel orders only — the orders table cohort before
     * cart-graduated deliveries are added into `totalOrders`. Denominator for
     * `funnelCpa`. Defaults to `totalOrders` for callers that predate the split
     * (single-source surfaces where the two are the same number).
     */
    funnelOrders?: number;
    /** Delivered revenue split by frozen ISO currency code, raw amounts in each
     *  currency. `deliveredRevenue` is these converted to ₦ via FX. */
    deliveredRevenueByCurrency?: Record<string, number>;
    /** Raw amounts per currency with no FX rate, left out of `deliveredRevenue`
     *  and ROAS (never counted 1:1). */
    unconvertedRevenueByCurrency?: Record<string, number>;
  }) {
    const { totalSpend, totalOrders, deliveredOrders, deliveredRevenue, confirmedOrders } = raw;
    const funnelOrders = raw.funnelOrders ?? totalOrders;
    return {
      totalSpend,
      totalOrders,
      funnelOrders,
      deliveredOrders,
      // Total Delivered This Month (carry-over-inclusive, by delivered_at).
      // Pass-through display value — NEVER used in any rate below.
      deliveredThisMonth: raw.deliveredThisMonth ?? 0,
      // ₦-equivalent across every currency (FX-converted), so it can sit
      // beside ₦ ad spend in ROAS.
      deliveredRevenue,
      // Per-currency delivered revenue (funnel + cart), raw, keyed by ISO code.
      deliveredRevenueByCurrency: raw.deliveredRevenueByCurrency ?? {},
      unconvertedRevenueByCurrency: raw.unconvertedRevenueByCurrency ?? {},
      confirmedOrders,
      confirmationRate: totalOrders > 0 ? (confirmedOrders / totalOrders) * 100 : 0,
      cpa: totalOrders > 0 ? totalSpend / totalOrders : 0,
      // Funnel CPA = ad spend / front-end orders only. `cpa` above divides by
      // `totalOrders`, which also carries cart-graduated deliveries, so it
      // answers a different question: cost per acquired order across every
      // source. Both are reported; neither replaces the other.
      funnelCpa: funnelOrders > 0 ? totalSpend / funnelOrders : 0,
      trueRoas: totalSpend > 0 ? deliveredRevenue / totalSpend : 0,
      // DR = delivered / total — same funnel denominator as CR (see
      // getPerformanceMetrics for full rationale).
      deliveryRate: totalOrders > 0 ? (deliveredOrders / totalOrders) * 100 : 0,
    };
  }

  /**
   * Batched performance metrics for many media buyers in a single round-trip.
   * Replaces the N+1 fanout in `getMediaBuyerLeaderboard` (was 5 queries × N
   * buyers; now 2 grouped queries regardless of N). Use this whenever you need
   * metrics for a list of buyers; `getPerformanceMetrics(buyerId)` stays for
   * single-buyer call sites.
   *
   * Returns a Map keyed by `buyerId`. Every buyer in `buyerIds` gets an entry;
   * buyers with zero spend AND zero orders return zero metrics so the caller
   * doesn't have to special-case "buyer not in result".
   *
   * Date scoping mirrors `getPerformanceMetrics`:
   *   - `total_spend` filtered by `spend_date` (in WHERE for index selectivity)
   *   - `total_orders` / `confirmed_orders` filtered by `created_at` (FILTER clause)
   *   - `delivered_orders` / `delivered_revenue` filtered by `delivered_at` (FILTER clause)
   * Two date columns on the same table → FILTER clauses instead of split queries.
   */
  async getPerformanceMetricsBatched(
    buyerIds: string[],
    period: 'this_month' | 'all_time' = 'this_month',
    startDate?: string,
    endDate?: string,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    /** When true, only return metrics for the requested buyerIds (supervisor view).
     *  When false (default), also includes inactive MBs with orders on the branch. */
    restrictToBuyerIds = false,
  ): Promise<Map<string, ReturnType<MarketingService['deriveBuyerMetrics']>>> {
    if (buyerIds.length === 0) return new Map();
    // Started now so it overlaps the campaign lookup below.
    const rateOfPromise = this.loadFxRateLookup();
    // Early returns below never await it; keep a failure from going unhandled.
    rateOfPromise.catch(() => undefined);

    let periodStart: Date | null = null;
    let periodEnd: Date | null = null;
    if (startDate && endDate) {
      periodStart = nigeriaDayStart(startDate);
      periodEnd = nigeriaDayEnd(endDate);
    } else if (period === 'this_month') {
      periodStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    }

    // Spend conditions (date in WHERE — single index path on `spend_date`).
    // Only AD_SPEND category rows feed into CPA/ROAS (other categories deduct from balance only).
    // Spend is read for EVERY buyer unless the caller restricted the list
    // (supervisor view). `buyerIds` holds ACTIVE buyers only, so filtering on it
    // dropped a deactivated buyer's ad spend while their orders were still
    // counted: they showed orders and revenue with no spend and no ROAS.
    const spendConditions: SQL[] = [
      eq(schema.adSpendLogs.status, 'APPROVED'),
      eq(schema.adSpendLogs.category, 'AD_SPEND'),
      ...(restrictToBuyerIds ? [inArray(schema.adSpendLogs.mediaBuyerId, buyerIds)] : []),
    ];
    {
      // Same branch condition as `funnelOrdersWhere` (orders.branch_id), so each
      // buyer's CPA is this scope's spend over this scope's orders.
      const spendBranchCond = adSpendBranchScopeCondition(branchId, effectiveBranchIds);
      if (spendBranchCond) spendConditions.push(spendBranchCond);
    }
    if (periodStart) spendConditions.push(gte(schema.adSpendLogs.spendDate, periodStart));
    if (periodEnd) spendConditions.push(lte(schema.adSpendLogs.spendDate, periodEnd));

    // Per-metric date conditions for the orders FILTER clauses. Note: the spread
    // expression returns `SQL` not `SQL | undefined`, but `and(...empty)` returns
    // undefined — `?? sql\`true\`` keeps the FILTER tautologically valid when no
    // date scope is provided (period === 'all_time' with no explicit dates).
    // Both confirmed and delivered counts filter by `createdAt` so DR stays
    // ≤ 100% (no cross-period leakage when an old order delivers in this one).
    const inCreatedPeriod: SQL[] = [];
    if (periodStart) inCreatedPeriod.push(gte(schema.orders.createdAt, periodStart));
    if (periodEnd) inCreatedPeriod.push(lte(schema.orders.createdAt, periodEnd));

    const isDelivered = inArray(schema.orders.status, ['DELIVERED', 'REMITTED']);
    const isConfirmedOrBeyond = inArray(schema.orders.status, [
      ...MarketingService.CONFIRMED_OR_BEYOND_STATUSES,
    ]);

    // Follow-up revenue never counts toward MB metrics or ROAS (owner decision
    // 2026-12-07): `funnelOrdersWhere` keeps is_follow_up = false and leaves out
    // delivered_follow_up copies. Do not add follow-ups back.
    const totalOrdersFilter =
      inCreatedPeriod.length > 0 ? (and(...inCreatedPeriod) ?? sql`true`) : sql`true`;
    const confirmedOrdersFilter =
      inCreatedPeriod.length > 0
        ? (and(isConfirmedOrBeyond, ...inCreatedPeriod) ?? isConfirmedOrBeyond)
        : isConfirmedOrBeyond;
    const deliveredFilter =
      inCreatedPeriod.length > 0
        ? (and(isDelivered, ...inCreatedPeriod) ?? isDelivered)
        : isDelivered;

    // Carry-over Delivered: delivered within the range's LAST month (by
    // delivered_at) but generated before that month began (created_at <
    // carryOverStart), so it excludes the final month's cohort. Anchored to the
    // range's last month, not its first day. Display-only — NOT used in DR.
    // periodEnd anchors carryOverStart; for `this_month` (periodEnd null)
    // periodStart already IS the current month's 1st.
    const carryOverStart = periodEnd
      ? nigeriaCarryOverMonthStart(periodEnd)
      : periodStart;
    const inDeliveredPeriod: SQL[] = [];
    if (carryOverStart) {
      inDeliveredPeriod.push(gte(schema.orders.deliveredAt, carryOverStart));
      inDeliveredPeriod.push(lt(schema.orders.createdAt, carryOverStart));
    }
    if (periodEnd) inDeliveredPeriod.push(lte(schema.orders.deliveredAt, periodEnd));
    const deliveredThisMonthFilter =
      inDeliveredPeriod.length > 0
        ? (and(isDelivered, ...inDeliveredPeriod) ?? isDelivered)
        : isDelivered;

    // Cart graduated per-MB: only DELIVERED/REMITTED from cart_orders table.
    // Date scope is applied as FILTER clauses (not WHERE) so a single grouped
    // query can produce BOTH the cohort count (by created_at) and the
    // carry-over-inclusive Total (by delivered_at) without a second round-trip.
    const cartConditions: SQL[] = [
      isNull(schema.cartOrders.deletedAt),
      inArray(schema.cartOrders.status, ['DELIVERED', 'REMITTED']),
      isNotNull(schema.cartOrders.mediaBuyerId),
    ];
    {
      // Marketing surfaces scope by branch_id (campaign attribution), not servicing_branch_id
      const bCond = branchScopeCondition(schema.cartOrders.branchId, branchId, effectiveBranchIds);
      if (bCond) cartConditions.push(bCond);
    }
    const cartInCreated: SQL[] = [];
    if (periodStart) cartInCreated.push(gte(schema.cartOrders.createdAt, periodStart));
    if (periodEnd) cartInCreated.push(lte(schema.cartOrders.createdAt, periodEnd));
    const cartCreatedFilter = cartInCreated.length > 0 ? (and(...cartInCreated) ?? sql`true`) : sql`true`;
    // Carry-over: cart orders delivered in the range's last month but generated
    // before that month began (carryOverStart, computed above from periodEnd).
    const cartInDelivered: SQL[] = [];
    if (carryOverStart) {
      cartInDelivered.push(gte(schema.cartOrders.deliveredAt, carryOverStart));
      cartInDelivered.push(lt(schema.cartOrders.createdAt, carryOverStart));
    }
    if (periodEnd) cartInDelivered.push(lte(schema.cartOrders.deliveredAt, periodEnd));
    const cartDeliveredFilter = cartInDelivered.length > 0 ? (and(...cartInDelivered) ?? sql`true`) : sql`true`;

    // Shared WHERE for the funnel orders queries — reused by the scalar
    // deliveredRevenue query AND the per-currency breakdown so they can never
    // drift. Include ALL media buyers (active + inactive/probation) so the
    // overview total matches the Marketing Orders page.
    const funnelOrdersWhere = and(
      isNotNull(schema.orders.mediaBuyerId),
      sql`${schema.orders.status} != 'DELETED'`,
      // Exclude graduated follow-up and cart-graduated orders.
      // Cart-graduated are added separately (only DELIVERED/REMITTED count).
      eq(schema.orders.isFollowUp, false),
      sql`(${schema.orders.orderSource} IS NULL OR ${schema.orders.orderSource} IN ('edge-form', 'import'))`,
      branchScopeCondition(schema.orders.branchId, branchId, effectiveBranchIds) ?? undefined,
    );

    const [spendRows, orderRows, cartRows, orderCurrencyRows, cartCurrencyRows, rateOf] = await Promise.all([
      this.db
        .select({
          mediaBuyerId: schema.adSpendLogs.mediaBuyerId,
          totalSpend: sum(schema.adSpendLogs.spendAmount).mapWith(Number),
        })
        .from(schema.adSpendLogs)
        .where(and(...spendConditions))
        .groupBy(schema.adSpendLogs.mediaBuyerId),
      this.db
        .select({
          mediaBuyerId: schema.orders.mediaBuyerId,
          totalOrders: sql<number>`count(*) FILTER (WHERE ${totalOrdersFilter})`.mapWith(Number),
          confirmedOrders: sql<number>`count(*) FILTER (WHERE ${confirmedOrdersFilter})`.mapWith(
            Number,
          ),
          deliveredOrders: sql<number>`count(*) FILTER (WHERE ${deliveredFilter})`.mapWith(Number),
          deliveredThisMonth: sql<number>`count(*) FILTER (WHERE ${deliveredThisMonthFilter})`.mapWith(Number),
        })
        .from(schema.orders)
        .where(funnelOrdersWhere)
        .groupBy(schema.orders.mediaBuyerId),
      // Per-MB cart graduated delivered — attributed to original MB.
      // deliveredCount = cohort (by created_at); deliveredThisMonth =
      // carry-over-inclusive (by delivered_at). Both from one grouped query.
      this.db
        .select({
          mediaBuyerId: schema.cartOrders.mediaBuyerId,
          deliveredCount: sql<number>`count(*) FILTER (WHERE ${cartCreatedFilter})`.mapWith(Number),
          deliveredThisMonth: sql<number>`count(*) FILTER (WHERE ${cartDeliveredFilter})`.mapWith(Number),
        })
        .from(schema.cartOrders)
        .where(and(...cartConditions))
        .groupBy(schema.cartOrders.mediaBuyerId),
      // Per-(MB × company × currency) funnel delivered revenue: the only
      // revenue source. Grouped by company too because FX rates are
      // per company. Same WHERE as the count query + `deliveredFilter`.
      this.db
        .select({
          mediaBuyerId: schema.orders.mediaBuyerId,
          groupId: schema.branches.groupId,
          currencyCode: schema.orders.currencyCode,
          total: sql<number>`coalesce(sum(${schema.orders.totalAmount}) FILTER (WHERE ${deliveredFilter}), 0)`.mapWith(Number),
        })
        .from(schema.orders)
        .leftJoin(schema.branches, eq(schema.branches.id, schema.orders.branchId))
        .where(funnelOrdersWhere)
        .groupBy(schema.orders.mediaBuyerId, schema.branches.groupId, schema.orders.currencyCode),
      // Per-(MB × company × currency) cart graduated delivered revenue. Same
      // conditions + `cartCreatedFilter` (cohort by created_at) as the count.
      this.db
        .select({
          mediaBuyerId: schema.cartOrders.mediaBuyerId,
          groupId: schema.branches.groupId,
          currencyCode: schema.cartOrders.currencyCode,
          total: sql<number>`coalesce(sum(${schema.cartOrders.totalAmount}) FILTER (WHERE ${cartCreatedFilter}), 0)`.mapWith(Number),
        })
        .from(schema.cartOrders)
        .leftJoin(schema.branches, eq(schema.branches.id, schema.cartOrders.branchId))
        .where(and(...cartConditions))
        .groupBy(schema.cartOrders.mediaBuyerId, schema.branches.groupId, schema.cartOrders.currencyCode),
      rateOfPromise,
    ]);

    const spendByBuyer = new Map<string, number>(
      spendRows
        .filter((row): row is typeof row & { mediaBuyerId: string } => row.mediaBuyerId != null)
        .map((row) => [row.mediaBuyerId, Number(row.totalSpend ?? 0)]),
    );
    const orderByBuyer = new Map(
      orderRows
        .filter((row): row is typeof row & { mediaBuyerId: string } => row.mediaBuyerId != null)
        .map((row) => [row.mediaBuyerId, row]),
    );
    const cartByBuyer = new Map(
      cartRows
        .filter((row): row is typeof row & { mediaBuyerId: string } => row.mediaBuyerId != null)
        .map((row) => [row.mediaBuyerId, row]),
    );
    // Per-buyer delivered revenue (funnel + cart): the raw per-currency split
    // plus the company × currency slices that get FX-converted to ₦.
    const revenueByCurrencyByBuyer = new Map<string, Record<string, number>>();
    const revenueSlicesByBuyer = new Map<string, RevenueSlice[]>();
    for (const row of [...orderCurrencyRows, ...cartCurrencyRows]) {
      if (row.mediaBuyerId == null) continue;
      const code = (row.currencyCode ?? 'NGN').toUpperCase();
      const bucket = revenueByCurrencyByBuyer.get(row.mediaBuyerId) ?? {};
      bucket[code] = (bucket[code] ?? 0) + Number(row.total ?? 0);
      revenueByCurrencyByBuyer.set(row.mediaBuyerId, bucket);
      const slices = revenueSlicesByBuyer.get(row.mediaBuyerId) ?? [];
      slices.push(row);
      revenueSlicesByBuyer.set(row.mediaBuyerId, slices);
    }

    const result = new Map<string, ReturnType<MarketingService['deriveBuyerMetrics']>>();
    // When restrictToBuyerIds is true (supervisor view), only include the
    // requested buyer IDs. Otherwise include inactive MBs with orders too.
    const allBuyerIdsWithData = restrictToBuyerIds
      ? new Set(buyerIds)
      : new Set([...buyerIds, ...orderByBuyer.keys(), ...cartByBuyer.keys(), ...spendByBuyer.keys()]);
    for (const buyerId of allBuyerIdsWithData) {
      const spend = spendByBuyer.get(buyerId) ?? 0;
      const orderRow = orderByBuyer.get(buyerId);
      const cartRow = cartByBuyer.get(buyerId);
      const cartDelivered = cartRow?.deliveredCount ?? 0;
      const revenue = this.convertRevenueLogged(revenueSlicesByBuyer.get(buyerId) ?? [], rateOf, `media buyer ${buyerId}`);
      result.set(
        buyerId,
        this.deriveBuyerMetrics({
          totalSpend: spend,
          totalOrders: Number(orderRow?.totalOrders ?? 0) + cartDelivered,
          // Funnel CPA denominator: the orders-table cohort WITHOUT the
          // cart-graduated deliveries folded in on the line above.
          funnelOrders: Number(orderRow?.totalOrders ?? 0),
          deliveredOrders: Number(orderRow?.deliveredOrders ?? 0) + cartDelivered,
          deliveredRevenue: revenue.base,
          deliveredRevenueByCurrency: revenueByCurrencyByBuyer.get(buyerId) ?? {},
          unconvertedRevenueByCurrency: revenue.unconverted,
          confirmedOrders: Number(orderRow?.confirmedOrders ?? 0) + cartDelivered,
          // Carry-over-inclusive delivered (by delivered_at), orders + cart.
          deliveredThisMonth:
            Number(orderRow?.deliveredThisMonth ?? 0) + Number(cartRow?.deliveredThisMonth ?? 0),
        }),
      );
    }
    return result;
  }

  async getMediaBuyerLeaderboard(
    period: 'this_month' | 'all_time' = 'this_month',
    startDate?: string,
    endDate?: string,
    branchId?: string | null,
    restrictToMediaBuyerIds?: string[],
    effectiveBranchIds?: string[] | null,
  ) {
    // Include ALL active media buyers so the leaderboard is always populated,
    // not just those who have approved ad spend in the period.
    const activeBuyers = await this.db
      .select({ id: schema.users.id, name: schema.users.name, email: schema.users.email })
      .from(schema.users)
      .where(and(eq(schema.users.role, 'MEDIA_BUYER'), eq(schema.users.status, 'ACTIVE')));

    const branchUserIds = await this.getBranchUserIds(branchId, effectiveBranchIds);
    let eligibleBuyers = branchUserIds
      ? activeBuyers.filter((buyer) => branchUserIds.includes(buyer.id))
      : activeBuyers;
    if (restrictToMediaBuyerIds && restrictToMediaBuyerIds.length > 0) {
      const allow = new Set(restrictToMediaBuyerIds);
      eligibleBuyers = eligibleBuyers.filter((b) => allow.has(b.id));
    }

    const isSupervisorScoped = !!(restrictToMediaBuyerIds && restrictToMediaBuyerIds.length > 0);
    const [profitability, metricsByBuyer] = await Promise.all([
      this.getProfitabilityConfig(),
      this.getPerformanceMetricsBatched(
        eligibleBuyers.map((b) => b.id),
        period,
        startDate,
        endDate,
        branchId,
        effectiveBranchIds,
        isSupervisorScoped,
      ),
    ]);

    const eligibleIds = new Set(eligibleBuyers.map((b) => b.id));
    // Inactive/probation buyers, and buyers who have since left this branch,
    // with orders or spend in the period: look up their names so they appear
    // as rows in the leaderboard. `metricsByBuyer` is already scoped to this
    // branch/company row by row (orders.branch_id, adSpendBranchSql), so no
    // other branch's data can leak in, and the rows add up to the stat strip
    // (getPerformanceMetrics) for the same scope.
    // When restrictToMediaBuyerIds is provided (supervisor view), skip this —
    // only show the supervisor's team members, not other branch members.
    let extraBuyers: Array<{ id: string; name: string; email: string | null; status: string }> = [];
    if (!restrictToMediaBuyerIds || restrictToMediaBuyerIds.length === 0) {
      const extraBuyerIds = [...metricsByBuyer.keys()].filter((id) => !eligibleIds.has(id));
      if (extraBuyerIds.length > 0) {
        extraBuyers = await this.db
          .select({
            id: schema.users.id,
            name: schema.users.name,
            email: schema.users.email,
            status: schema.users.status,
          })
          .from(schema.users)
          .where(inArray(schema.users.id, extraBuyerIds));
      }
    }
    const allBuyers = [
      ...eligibleBuyers.map((b) => ({ ...b, status: 'ACTIVE' })),
      ...extraBuyers,
    ];

    const leaderboard = allBuyers.map((buyer) => {
      const metrics =
        metricsByBuyer.get(buyer.id) ??
        this.deriveBuyerMetrics({
          totalSpend: 0,
          totalOrders: 0,
          deliveredOrders: 0,
          deliveredRevenue: 0,
          confirmedOrders: 0,
        });
      const profitabilityScore =
        metrics.totalSpend > 0 ? Math.min(1, metrics.trueRoas / profitability.targetRoas) : null;
      return {
        mediaBuyerId: buyer.id,
        name: buyer.name,
        email: buyer.email,
        /** Account is ACTIVE. False for a deactivated / inactive buyer shown for their history. */
        isActive: buyer.status === 'ACTIVE',
        ...metrics,
        profitabilityScore,
      };
    });

    // Sort by True ROAS descending. Tiebreakers in order:
    //   1. deliveredRevenue (real revenue beats no revenue)
    //   2. deliveredOrders  (real deliveries beat zero)
    //   3. totalOrders      (volume — beats a single-sample buyer)
    //   4. confirmationRate (only after volume — keeps a buyer with 7/23
    //      ahead of one with 1/1 when everyone else is tied)
    //   5. name             (deterministic order so the list is stable)
    //
    // Why the layered tiebreaker: most periods start with everyone at
    // trueRoas = 0 (no ad spend logged yet), so the primary sort produces
    // ties for the entire roster. The previous code used confirmationRate
    // alone, which let a buyer with 1 confirmed / 1 order (100%) beat a
    // buyer with 7 confirmed / 23 orders (30%) — the small-sample problem.
    // Revenue + delivered count + volume put real performance ahead of a
    // statistical fluke before rate even enters the picture.
    leaderboard.sort((a, b) => {
      if (b.trueRoas !== a.trueRoas) return b.trueRoas - a.trueRoas;
      if (b.deliveredRevenue !== a.deliveredRevenue) return b.deliveredRevenue - a.deliveredRevenue;
      if (b.deliveredOrders !== a.deliveredOrders) return b.deliveredOrders - a.deliveredOrders;
      if (b.totalOrders !== a.totalOrders) return b.totalOrders - a.totalOrders;
      if (b.confirmationRate !== a.confirmationRate) return b.confirmationRate - a.confirmationRate;
      return (a.name ?? '').localeCompare(b.name ?? '');
    });

    return leaderboard;
  }

  async checkHighCpaAlerts(cpaThreshold: number, branchId?: string | null, effectiveBranchIds?: string[] | null) {
    const leaderboard = await this.getMediaBuyerLeaderboard(
      'this_month',
      undefined,
      undefined,
      branchId,
      undefined,
      effectiveBranchIds,
    );
    const alerts = leaderboard.filter((buyer) => buyer.isActive && buyer.cpa > cpaThreshold && buyer.totalOrders > 0);

    // Emit alerts and notify SuperAdmin + Head of Marketing for each high-CPA buyer
    for (const buyer of alerts) {
      this.events.emitToRoom('admin', 'marketing:high-cpa', {
        mediaBuyerId: buyer.mediaBuyerId,
        name: buyer.name,
        cpa: buyer.cpa,
        threshold: cpaThreshold,
      });
      const highCpaPayload = {
        type: 'marketing:high_cpa' as const,
        title: 'High CPA warning',
        body: `${buyer.name} has CPA ${buyer.cpa.toFixed(2)} (threshold: ${cpaThreshold}).`,
        data: { mediaBuyerId: buyer.mediaBuyerId, cpa: buyer.cpa, threshold: cpaThreshold },
      };
      this.notifications.enqueueCreateForRole('SUPER_ADMIN', highCpaPayload);
      this.notifications.enqueueCreateForRole('HEAD_OF_MARKETING', highCpaPayload);
    }

    return alerts;
  }

  // ============================================
  // Cross-Funnel Attempts (per-MB visibility, never CS)
  // ============================================

  /**
   * List cross-funnel attempts the actor is allowed to see.
   * - MEDIA_BUYER: their own attempts (where they were the runner-up MB)
   * - HEAD_OF_MARKETING: every MB on their currentBranchId
   * - admin-class: all (optionally filtered by branchId)
   *
   * Never includes data CS or non-marketing staff would see — call sites should
   * only mount this in the marketing module.
   */
  async listMyCrossFunnelAttempts(
    caller: { id: string; role: string; permissions?: string[] },
    input: {
      startDate?: string;
      endDate?: string;
      productId?: string;
      campaignId?: string;
      mediaBuyerId?: string;
      search?: string;
      duplicateType?: string;
      page?: number;
      limit?: number;
    },
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    activeGroupId?: string | null,
  ) {
    const page = Math.max(1, input.page ?? 1);
    const limit = Math.min(100, Math.max(1, input.limit ?? 20));
    const offset = (page - 1) * limit;

    const conditions: SQL[] = [];
    const callerPerms = (caller.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const hasCallerPerm = (code: string) =>
      isAdminLevel(caller) || callerPerms.includes(canonicalPermissionCode(code));

    if (hasCallerPerm('marketing.scope.global')) {
      // Explicit org-wide marketing scope → optionally narrow to a branch.
      const bCond = branchScopeCondition(schema.crossFunnelAttempts.branchId, branchId, effectiveBranchIds);
      if (bCond) conditions.push(bCond);
    } else if (caller.role === 'HEAD_OF_MARKETING') {
      // Branch-scoped HoM sees every Media Buyer's attempts on the active branch.
      const bCond = branchScopeCondition(schema.crossFunnelAttempts.branchId, branchId, effectiveBranchIds);
      if (bCond) conditions.push(bCond);
    } else if (hasCallerPerm('marketing.read')) {
      // Branch-scoped marketing reader: only their own rows (MB) — broader marketing.read
      // without org-wide does NOT bleed into other MBs' funnels (Pillar 4).
      conditions.push(eq(schema.crossFunnelAttempts.mediaBuyerId, caller.id));
    } else {
      return { rows: [], total: 0, page, limit, totalPages: 0 };
    }

    // Company isolation: a row with NO branch belongs to NO company, because a
    // company is derived via `branches.group_id`. Historically these rows were
    // harmless (single company), but once a second company exists an unscoped
    // row would surface under whichever company the viewer has selected — a
    // global viewer (SuperAdmin / SUPPORT) gets `null` from branchScopeCondition
    // (no filter at all), so NULL-branch rows leaked across the boundary.
    // Whenever a company IS selected, exclude them; only a truly org-wide view
    // (no activeGroupId) may see branchless legacy rows.
    if (activeGroupId) {
      conditions.push(isNotNull(schema.crossFunnelAttempts.branchId));
    }

    if (input.startDate) {
      conditions.push(gte(schema.crossFunnelAttempts.attemptedAt, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      conditions.push(lte(schema.crossFunnelAttempts.attemptedAt, nigeriaDayEnd(input.endDate)));
    }
    if (input.productId) {
      conditions.push(eq(schema.crossFunnelAttempts.productId, input.productId));
    }
    if (input.campaignId) {
      conditions.push(eq(schema.crossFunnelAttempts.campaignId, input.campaignId));
    }
    if (input.mediaBuyerId) {
      conditions.push(eq(schema.crossFunnelAttempts.mediaBuyerId, input.mediaBuyerId));
    }
    if (input.search) {
      const q = `%${input.search.trim().toLowerCase()}%`;
      conditions.push(
        or(
          ilike(schema.crossFunnelAttempts.customerName, q),
          ilike(schema.crossFunnelAttempts.customerPhoneHash, q),
          sql`${schema.crossFunnelAttempts.customerPhone} ILIKE ${q}`,
        )!,
      );
    }
    // Duplicate type filter — campaign match takes priority (forms are 1:1 with MBs).
    // Same campaign = resubmission regardless of MB; cross-funnel requires different campaign + different MB.
    //
    // The winner campaign is read source-agnostically: the denormalized
    // `original_campaign_id` (mig 0305) first, falling back to the legacy
    // `orders` join for rows written before 0305. This is what makes follow-up
    // and cart winners classify identically to orders winners — before 0305 the
    // orders-only join returned NULL for them and they could never be tagged
    // "resubmission" (and dropped out of the tab MBs were looking at).
    const winnerCampaignId = sql`COALESCE(${schema.crossFunnelAttempts.originalCampaignId}, ${schema.orders.campaignId})`;
    const typeConditions: SQL[] = [];
    if (input.duplicateType === 'resubmission') {
      typeConditions.push(
        sql`${schema.crossFunnelAttempts.campaignId} IS NOT DISTINCT FROM ${winnerCampaignId}`,
      );
    } else if (input.duplicateType === 'same-mb') {
      typeConditions.push(
        sql`${schema.crossFunnelAttempts.campaignId} IS DISTINCT FROM ${winnerCampaignId}`,
        sql`${schema.crossFunnelAttempts.mediaBuyerId} = ${schema.crossFunnelAttempts.originalMediaBuyerId}`,
      );
    } else if (input.duplicateType === 'cross-funnel') {
      typeConditions.push(
        sql`${schema.crossFunnelAttempts.campaignId} IS DISTINCT FROM ${winnerCampaignId}`,
        or(
          sql`${schema.crossFunnelAttempts.mediaBuyerId} != ${schema.crossFunnelAttempts.originalMediaBuyerId}`,
          isNull(schema.crossFunnelAttempts.originalMediaBuyerId),
        )!,
      );
    }

    const allConditions = [...conditions, ...typeConditions];
    const whereClause = allConditions.length > 0 ? and(...allConditions) : undefined;

    // Count query — needs the orders join for type classification (campaign comparison).
    const [{ value: total } = { value: 0 }] = await this.db
      .select({ value: count() })
      .from(schema.crossFunnelAttempts)
      .leftJoin(schema.orders, eq(schema.crossFunnelAttempts.originalOrderId, schema.orders.id))
      .where(whereClause);
    const totalCount = Number(total);

    const productAlias = alias(schema.products, 'cfa_product');
    const winnerAlias = alias(schema.users, 'cfa_winner');
    const ownerAlias = alias(schema.users, 'cfa_owner');

    const campaignAlias = alias(schema.campaigns, 'cfa_campaign');
    const originalCampaignAlias = alias(schema.campaigns, 'cfa_orig_campaign');
    // The order the duplicate cleanup removed or flagged (0355). NULL = blocked at entry.
    const duplicateOrderAlias = alias(schema.orders, 'cfa_dup_order');

    const rows = await this.db
      .select({
        id: schema.crossFunnelAttempts.id,
        customerName: schema.crossFunnelAttempts.customerName,
        customerPhone: schema.crossFunnelAttempts.customerPhone,
        attemptedAt: schema.crossFunnelAttempts.attemptedAt,
        productId: schema.crossFunnelAttempts.productId,
        productName: productAlias.name,
        mediaBuyerId: schema.crossFunnelAttempts.mediaBuyerId,
        mediaBuyerName: ownerAlias.name,
        campaignId: schema.crossFunnelAttempts.campaignId,
        campaignName: campaignAlias.name,
        originalOrderId: schema.crossFunnelAttempts.originalOrderId,
        originalOrderSource: schema.crossFunnelAttempts.originalOrderSource,
        originalMediaBuyerId: schema.crossFunnelAttempts.originalMediaBuyerId,
        originalMediaBuyerName: winnerAlias.name,
        // Prefer the denormalized winner identity (source-agnostic, mig 0305);
        // fall back to the legacy orders join for rows written before 0305.
        originalCampaignId: sql<string | null>`COALESCE(${schema.crossFunnelAttempts.originalCampaignId}, ${schema.orders.campaignId})`,
        originalCampaignName: originalCampaignAlias.name,
        originalOrderStatus: sql<string | null>`COALESCE(${schema.crossFunnelAttempts.originalOrderStatus}, ${schema.orders.status}::text)`,
        originalOrderAmount: schema.orders.totalAmount,
        originalOrderCurrency: schema.orders.currencyCode,
        originalOrderNumber: sql<number | null>`COALESCE(${schema.crossFunnelAttempts.originalOrderNumber}, ${schema.orders.orderNumber})`,
        originalOrderCreatedAt: schema.orders.createdAt,
        originalOrderPhone: schema.orders.customerPhone,
        originalOrderCustomerName: schema.orders.customerName,
        duplicateOrderId: schema.crossFunnelAttempts.duplicateOrderId,
        duplicateOrderNumber: duplicateOrderAlias.orderNumber,
        duplicateOrderStatus: duplicateOrderAlias.status,
        duplicateOrderCreatedAt: duplicateOrderAlias.createdAt,
      })
      .from(schema.crossFunnelAttempts)
      .leftJoin(productAlias, eq(schema.crossFunnelAttempts.productId, productAlias.id))
      .leftJoin(winnerAlias, eq(schema.crossFunnelAttempts.originalMediaBuyerId, winnerAlias.id))
      .leftJoin(ownerAlias, eq(schema.crossFunnelAttempts.mediaBuyerId, ownerAlias.id))
      .leftJoin(schema.orders, eq(schema.crossFunnelAttempts.originalOrderId, schema.orders.id))
      .leftJoin(campaignAlias, eq(schema.crossFunnelAttempts.campaignId, campaignAlias.id))
      .leftJoin(duplicateOrderAlias, eq(schema.crossFunnelAttempts.duplicateOrderId, duplicateOrderAlias.id))
      // Resolve the winner campaign NAME from the source-agnostic denormalized
      // id first, falling back to the legacy orders join for pre-0305 rows.
      // Raw-SQL equality (not eq() with a raw left operand) so the ON clause
      // renders unambiguously.
      .leftJoin(
        originalCampaignAlias,
        sql`${originalCampaignAlias.id} = COALESCE(${schema.crossFunnelAttempts.originalCampaignId}, ${schema.orders.campaignId})`,
      )
      .where(whereClause)
      .orderBy(desc(schema.crossFunnelAttempts.attemptedAt))
      .limit(limit)
      .offset(offset);

    return {
      rows,
      total: totalCount,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(totalCount / limit)),
    };
  }

  /**
   * Aggregate cross-funnel attempt stats for the actor's view (count, per-product
   * breakdown). Same scoping rules as listMyCrossFunnelAttempts.
   */
  async crossFunnelStats(
    caller: { id: string; role: string; permissions?: string[] },
    input: { startDate?: string; endDate?: string },
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    activeGroupId?: string | null,
  ) {
    const conditions: SQL[] = [];
    const callerPerms = (caller.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const hasCallerPerm = (code: string) =>
      isAdminLevel(caller) || callerPerms.includes(canonicalPermissionCode(code));

    if (hasCallerPerm('marketing.scope.global')) {
      const bCond = branchScopeCondition(schema.crossFunnelAttempts.branchId, branchId, effectiveBranchIds);
      if (bCond) conditions.push(bCond);
    } else if (caller.role === 'HEAD_OF_MARKETING') {
      const bCond = branchScopeCondition(schema.crossFunnelAttempts.branchId, branchId, effectiveBranchIds);
      if (bCond) conditions.push(bCond);
    } else if (hasCallerPerm('marketing.read')) {
      conditions.push(eq(schema.crossFunnelAttempts.mediaBuyerId, caller.id));
    } else {
      return { totalAttempts: 0, uniqueCustomers: 0, perProduct: [] };
    }

    // Company isolation: a row with NO branch belongs to NO company, because a
    // company is derived via `branches.group_id`. Historically these rows were
    // harmless (single company), but once a second company exists an unscoped
    // row would surface under whichever company the viewer has selected — a
    // global viewer (SuperAdmin / SUPPORT) gets `null` from branchScopeCondition
    // (no filter at all), so NULL-branch rows leaked across the boundary.
    // Whenever a company IS selected, exclude them; only a truly org-wide view
    // (no activeGroupId) may see branchless legacy rows.
    if (activeGroupId) {
      conditions.push(isNotNull(schema.crossFunnelAttempts.branchId));
    }

    if (input.startDate) {
      conditions.push(gte(schema.crossFunnelAttempts.attemptedAt, nigeriaDayStart(input.startDate)));
    }
    if (input.endDate) {
      conditions.push(lte(schema.crossFunnelAttempts.attemptedAt, nigeriaDayEnd(input.endDate)));
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    // Total + unique + per-type breakdown in one query using CASE.
    // Type logic: campaign match takes priority (forms are 1:1 with MBs).
    //   same campaign = resubmission (regardless of MB attribution)
    //   different campaign + same MB = same-mb
    //   different campaign + different MB = cross-funnel
    // Winner campaign, source-agnostic: denormalized original_campaign_id (mig
    // 0305) with the legacy orders join as fallback for pre-0305 rows. Keeps
    // follow-up / cart winners in the correct type bucket (see the list query).
    const winnerCampaignId = sql`COALESCE(${schema.crossFunnelAttempts.originalCampaignId}, ${schema.orders.campaignId})`;
    const [totals = { totalAttempts: 0, uniqueCustomers: 0, resubmissions: 0, sameMb: 0, crossFunnel: 0 }] = await this.db
      .select({
        totalAttempts: count(),
        uniqueCustomers: sql<number>`COUNT(DISTINCT ${schema.crossFunnelAttempts.customerPhoneHash})`,
        resubmissions: sql<number>`COUNT(*) FILTER (WHERE ${schema.crossFunnelAttempts.campaignId} IS NOT DISTINCT FROM ${winnerCampaignId})`,
        sameMb: sql<number>`COUNT(*) FILTER (WHERE ${schema.crossFunnelAttempts.campaignId} IS DISTINCT FROM ${winnerCampaignId} AND ${schema.crossFunnelAttempts.mediaBuyerId} = ${schema.crossFunnelAttempts.originalMediaBuyerId})`,
        crossFunnel: sql<number>`COUNT(*) FILTER (WHERE ${schema.crossFunnelAttempts.campaignId} IS DISTINCT FROM ${winnerCampaignId} AND (${schema.crossFunnelAttempts.mediaBuyerId} != ${schema.crossFunnelAttempts.originalMediaBuyerId} OR ${schema.crossFunnelAttempts.originalMediaBuyerId} IS NULL))`,
      })
      .from(schema.crossFunnelAttempts)
      .leftJoin(schema.orders, eq(schema.crossFunnelAttempts.originalOrderId, schema.orders.id))
      .where(whereClause);

    const productAlias = alias(schema.products, 'cfa_product');
    const perProduct = await this.db
      .select({
        productId: schema.crossFunnelAttempts.productId,
        productName: productAlias.name,
        attempts: count(),
      })
      .from(schema.crossFunnelAttempts)
      .leftJoin(productAlias, eq(schema.crossFunnelAttempts.productId, productAlias.id))
      .where(whereClause)
      .groupBy(schema.crossFunnelAttempts.productId, productAlias.name)
      .orderBy(desc(count()));

    return {
      totalAttempts: Number(totals.totalAttempts),
      uniqueCustomers: Number(totals.uniqueCustomers),
      resubmissions: Number(totals.resubmissions),
      sameMb: Number(totals.sameMb),
      crossFunnel: Number(totals.crossFunnel),
      perProduct: perProduct.map((row) => ({
        productId: row.productId,
        productName: row.productName,
        attempts: Number(row.attempts),
      })),
    };
  }

  // ============================================
  // Offer Templates
  // ============================================

  private async syncProductBaseSalePriceFromTemplates(
    tx: MarketingFundingTx,
    productId: string,
  ): Promise<void> {
    const [row] = await tx
      .select({
        minP: sql<string>`min(${schema.offerTemplates.price}::numeric)`,
      })
      .from(schema.offerTemplates)
      .where(
        and(
          eq(schema.offerTemplates.productId, productId),
          eq(schema.offerTemplates.status, 'ACTIVE'),
        ),
      );
    if (row?.minP == null || row.minP === '') return;
    await tx
      .update(schema.products)
      .set({ baseSalePrice: sql`${row.minP}::numeric`, updatedAt: new Date() })
      .where(eq(schema.products.id, productId));
  }

  private async assertCampaignOfferTemplatesAllowed(
    tx: MarketingFundingTx,
    productId: string,
    selectedIds: string[] | undefined | null,
  ): Promise<void> {
    const ids = selectedIds?.filter(Boolean) ?? [];
    if (ids.length === 0) return;
    const rows = await tx
      .select({ id: schema.offerTemplates.id })
      .from(schema.offerTemplates)
      .where(
        and(
          inArray(schema.offerTemplates.id, ids),
          eq(schema.offerTemplates.productId, productId),
          eq(schema.offerTemplates.status, 'ACTIVE'),
        ),
      );
    if (rows.length !== ids.length) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'One or more selected offer tiers are invalid for this product.',
      });
    }
  }

  /**
   * Replace the non-default currency prices for an offer template. The base
   * (NGN) price lives on offer_templates.price and is NOT stored here. Codes
   * with price <= 0 are dropped (that currency becomes "not priced" → hidden).
   */
  private async replaceOfferTemplatePrices(
    tx: MarketingFundingTx,
    offerTemplateId: string,
    prices: Record<string, number> | undefined,
    // null = view-all (incoming map is authoritative); otherwise out-of-scope
    // currencies are preserved from what's already stored (merge, not replace).
    editableCurrencyCodes: string[] | null = null,
  ): Promise<void> {
    if (prices === undefined) return; // caller isn't touching currency prices

    // Load current non-default prices so a scoped submit can't wipe currencies
    // the actor isn't allowed to edit.
    const currentRows = await tx
      .select({
        currencyCode: schema.offerTemplatePrices.currencyCode,
        price: schema.offerTemplatePrices.price,
      })
      .from(schema.offerTemplatePrices)
      .where(eq(schema.offerTemplatePrices.offerTemplateId, offerTemplateId));
    const existing: Record<string, number> = {};
    for (const r of currentRows) existing[r.currencyCode.toUpperCase()] = Number(r.price);

    const merged = mergeScopedPrices(existing, prices, editableCurrencyCodes);

    await tx.delete(schema.offerTemplatePrices).where(eq(schema.offerTemplatePrices.offerTemplateId, offerTemplateId));
    const rows = Object.entries(merged)
      .filter(([, v]) => Number.isFinite(v) && v > 0)
      .map(([code, v]) => ({
        id: uuidv7(),
        offerTemplateId,
        currencyCode: code.toUpperCase(),
        price: sql`${v}::numeric`,
      }));
    if (rows.length) await tx.insert(schema.offerTemplatePrices).values(rows);
  }

  /** Resolve the branch group (company) for a branch id (NULL → NULL/global). */
  private async resolveGroupIdForBranch(branchId: string | null): Promise<string | null> {
    if (!branchId) return null;
    const [row] = await this.db
      .select({ groupId: schema.branches.groupId })
      .from(schema.branches)
      .where(eq(schema.branches.id, branchId))
      .limit(1);
    return row?.groupId ?? null;
  }

  /**
   * The country a campaign's form should start in.
   *
   * Prefers the campaign's own `formConfig.deliveryCountry`, but falls back to
   * the company's DEFAULT CURRENCY country when that key is absent.
   *
   * The key lives inside the `form_config` JSONB blob, which the campaign
   * editor rewrites wholesale — so any save from a UI holding a pre-backfill
   * copy silently drops it. That happened: a backfill of 414 campaigns lost 3
   * within four days, and a campaign with no country falls through to
   * phoneRuleForCountry('')'s permissive international rule (\+?[0-9]{7,15}),
   * which accepts almost any digits. The public form then stops validating
   * phone numbers at all.
   *
   * Deriving it here means there is nothing for a UI write to clobber: an NGN
   * company resolves to Nigeria whether or not the key survived.
   */
  private async resolveCampaignCountry(
    branchId: string | null,
    storedCountry: string | null | undefined,
  ): Promise<string | undefined> {
    const stored = typeof storedCountry === 'string' ? storedCountry.trim() : '';
    if (stored) return stored;
    const groupId = await this.resolveGroupIdForBranch(branchId);
    const [row] = await this.db
      .select({ countryName: schema.currencies.countryName })
      .from(schema.currencies)
      .where(and(this.currencyGroupEq(groupId), eq(schema.currencies.active, true), eq(schema.currencies.isDefault, true)))
      .limit(1);
    const derived = row?.countryName?.trim();
    return derived ? derived : undefined;
  }

  /**
   * The currency codes a form config sells in: its pinned currency, the
   * currency of its delivery country, or the company base when it names neither.
   * `allowMultiCurrency` / `allowCountrySelection` mean "any country" ('*').
   */
  private formConfigCurrencyCodes(
    cfg: Record<string, unknown> | null | undefined,
    companyCurrencies: { code: string; countryName: string; isDefault: boolean }[],
  ): Set<string> {
    const codes = new Set<string>();
    if (cfg?.['allowMultiCurrency'] === true || cfg?.['allowCountrySelection'] === true) codes.add('*');
    const pinned = typeof cfg?.['pinnedCurrency'] === 'string' ? cfg['pinnedCurrency'].trim().toUpperCase() : '';
    if (pinned) codes.add(pinned);
    const country = typeof cfg?.['deliveryCountry'] === 'string' ? cfg['deliveryCountry'].trim().toLowerCase() : '';
    const countryCurrency = country
      ? companyCurrencies.find((c) => c.countryName.trim().toLowerCase() === country)
      : undefined;
    if (countryCurrency) codes.add(countryCurrency.code.toUpperCase());
    if (!pinned && !countryCurrency) {
      const base = companyCurrencies.find((c) => c.isDefault);
      codes.add((base?.code ?? 'NGN').toUpperCase());
    }
    return codes;
  }

  /**
   * A Media Buyer may only build forms for the countries they are assigned
   * (`formCountryCurrencyCodes`). `allowed` null = any country; [] = base only.
   * On update, pass `previousConfig`: a form whose country is unchanged can
   * always be edited, so a revoked grant never locks an MB out of a live form.
   */
  private async assertFormCountryAllowed(
    groupId: string | null,
    nextConfig: Record<string, unknown> | null | undefined,
    allowed: string[] | null | undefined,
    previousConfig?: Record<string, unknown> | null,
  ): Promise<void> {
    if (allowed == null) return;
    const companyCurrencies = await this.db
      .select({
        code: schema.currencies.code,
        countryName: schema.currencies.countryName,
        isDefault: schema.currencies.isDefault,
      })
      .from(schema.currencies)
      .where(and(this.currencyGroupEq(groupId), eq(schema.currencies.active, true)));
    const next = this.formConfigCurrencyCodes(nextConfig, companyCurrencies);
    if (previousConfig !== undefined) {
      const prev = this.formConfigCurrencyCodes(previousConfig, companyCurrencies);
      if (prev.size === next.size && [...next].every((c) => prev.has(c))) return;
    }
    const baseCode = (companyCurrencies.find((c) => c.isDefault)?.code ?? 'NGN').toUpperCase();
    const permitted = new Set(allowed.length > 0 ? allowed.map((c) => c.toUpperCase()) : [baseCode]);
    if ([...next].every((c) => permitted.has(c))) return;

    const nameFor = (code: string) =>
      companyCurrencies.find((c) => c.code.toUpperCase() === code)?.countryName || code;
    const permittedNames = [...permitted].map(nameFor).join(', ');
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: next.has('*')
        ? `You can only create forms for ${permittedNames}. Turn off country and currency selection.`
        : `You can only create forms for ${permittedNames}. Ask an admin to give you access to ${[...next]
            .filter((c) => !permitted.has(c))
            .map(nameFor)
            .join(', ')}.`,
    });
  }

  /** currencies.group_id = X (or IS NULL) predicate. */
  private currencyGroupEq(groupId: string | null) {
    return groupId == null ? sql`${schema.currencies.groupId} IS NULL` : eq(schema.currencies.groupId, groupId);
  }

  /**
   * Batch-load non-default currency prices for a set of offer template ids,
   * as a Map<templateId, { CODE: priceString }>. Only currencies with a stored
   * (priced) row appear — that IS the "hidden until priced" data for the form.
   */
  async loadOfferTemplatePriceMap(templateIds: string[]): Promise<Map<string, Record<string, string>>> {
    const out = new Map<string, Record<string, string>>();
    if (templateIds.length === 0) return out;
    const rows = await this.db
      .select({
        templateId: schema.offerTemplatePrices.offerTemplateId,
        code: schema.offerTemplatePrices.currencyCode,
        price: schema.offerTemplatePrices.price,
      })
      .from(schema.offerTemplatePrices)
      .where(inArray(schema.offerTemplatePrices.offerTemplateId, templateIds));
    for (const r of rows) {
      const m = out.get(r.templateId) ?? {};
      m[r.code] = String(r.price);
      out.set(r.templateId, m);
    }
    return out;
  }

  /** Same as {@link loadOfferTemplatePriceMap} for offer group item ids. */
  async loadOfferGroupItemPriceMap(itemIds: string[]): Promise<Map<string, Record<string, string>>> {
    const out = new Map<string, Record<string, string>>();
    if (itemIds.length === 0) return out;
    const rows = await this.db
      .select({
        itemId: schema.offerGroupItemPrices.offerGroupItemId,
        code: schema.offerGroupItemPrices.currencyCode,
        price: schema.offerGroupItemPrices.price,
      })
      .from(schema.offerGroupItemPrices)
      .where(inArray(schema.offerGroupItemPrices.offerGroupItemId, itemIds));
    for (const r of rows) {
      const m = out.get(r.itemId) ?? {};
      m[r.code] = String(r.price);
      out.set(r.itemId, m);
    }
    return out;
  }

  async createOfferTemplate(input: CreateOfferTemplateInput, createdBy: string) {
    return withActor(this.db, { id: createdBy }, async (tx) => {
      // Verify product exists
      const productRows = await tx
        .select()
        .from(schema.products)
        .where(eq(schema.products.id, input.productId))
        .limit(1);

      if (productRows.length === 0) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Product not found' });
      }

      const rows = await tx
        .insert(schema.offerTemplates)
        .values({
          productId: input.productId,
          name: input.name,
          price: sql`${input.price}::numeric`,
          quantity: input.quantity ?? 1,
          imageUrls: input.imageUrls ?? [],
          variants: input.variants ?? null,
          createdBy,
          status: 'ACTIVE',
        })
        .returning();

      const template = rows[0];
      if (!template) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create offer template',
        });
      }
      await this.replaceOfferTemplatePrices(tx, template.id, input.prices);
      await this.syncProductBaseSalePriceFromTemplates(tx, input.productId);
      return template;
    });
  }


  /**
   * COMPANY BOUNDARY for offer-template and offer-group by-id paths.
   *
   * listOfferTemplates(input, groupId) and listOfferGroups(input, groupId)
   * both filter on products.groupId. Their by-id read and update siblings took no
   * groupId, so another company's offer names, prices and variants were
   * readable — and editable, which cascades into products.baseSalePrice via
   * syncProductBaseSalePriceFromTemplates.
   */
  private async assertOfferTemplateInCompany(templateId: string, groupId?: string | null): Promise<void> {
    if (!groupId) return;
    const [row] = await this.db
      .select({ productGroupId: schema.products.groupId })
      .from(schema.offerTemplates)
      .innerJoin(schema.products, eq(schema.products.id, schema.offerTemplates.productId))
      .where(eq(schema.offerTemplates.id, templateId))
      .limit(1);
    if (!row || (row.productGroupId ?? null) !== groupId) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Offer not found' });
    }
  }

  private async assertOfferGroupInCompany(offerGroupId: string, groupId?: string | null): Promise<void> {
    if (!groupId) return;
    // offer_groups has no product link of its own — it reaches products through
    // offer_group_items. Mirrors the subquery listOfferGroups already uses.
    const [row] = await this.db
      .select({ id: schema.offerGroups.id })
      .from(schema.offerGroups)
      .where(
        and(
          eq(schema.offerGroups.id, offerGroupId),
          sql`${schema.offerGroups.id} IN (
            SELECT ogi.offer_group_id FROM offer_group_items ogi
            INNER JOIN products p ON p.id = ogi.product_id
            WHERE (p.group_id = ${groupId} OR p.group_id IS NULL)
          )`,
        ),
      )
      .limit(1);
    if (!row) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Offer group not found' });
    }
  }

  async updateOfferTemplate(
    input: UpdateOfferTemplateInput,
    actorId: string,
    // Multi-country: currencies this actor may edit (null = view-all / any).
    // When set, out-of-scope currency prices are preserved and the base (NGN)
    // price is only writable if NGN is in the set. See offer-currency-scope.ts.
    editableCurrencyCodes: string[] | null = null,
  ) {
    return withActor(this.db, { id: actorId }, async (tx) => {
      const existing = await tx
        .select()
        .from(schema.offerTemplates)
        .where(eq(schema.offerTemplates.id, input.id))
        .limit(1);

      if (existing.length === 0) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Offer template not found' });
      }

      const updateData: Record<string, unknown> = {};
      if (input.name !== undefined) updateData['name'] = input.name;
      // Base price is NGN by design — only writable by an actor scoped to NGN.
      if (input.price !== undefined && canEditBasePrice(editableCurrencyCodes)) {
        updateData['price'] = sql`${input.price}::numeric`;
      }
      if (input.quantity !== undefined) updateData['quantity'] = input.quantity;
      if (input.imageUrls !== undefined) updateData['imageUrls'] = input.imageUrls;
      if (input.variants !== undefined) updateData['variants'] = input.variants;
      if (input.status !== undefined) updateData['status'] = input.status;

      const updated = await tx
        .update(schema.offerTemplates)
        .set(updateData)
        .where(eq(schema.offerTemplates.id, input.id))
        .returning();

      const row = updated[0];
      if (row) {
        await this.replaceOfferTemplatePrices(tx, row.id, input.prices, editableCurrencyCodes);
        await this.syncProductBaseSalePriceFromTemplates(tx, row.productId);
      }
      return row;
    });
  }

  /**
   * Archive every ACTIVE / INACTIVE offer tier for a product so ops can rebuild tiers (qty, images,
   * form `selectedOfferTemplateIds`) without editing rows one-by-one. Clears stale tier IDs from
   * campaign `form_config` and legacy `offer_template_id` when they pointed at archived tiers.
   * Catalog list price is only recomputed when at least one ACTIVE tier remains (otherwise unchanged).
   */
  async archiveAllOfferTemplatesForProduct(
    productId: string,
    actorId: string,
  ): Promise<{ archivedCount: number }> {
    return withActor(this.db, { id: actorId }, async (tx) => {
      const [productRow] = await tx
        .select({ id: schema.products.id })
        .from(schema.products)
        .where(eq(schema.products.id, productId))
        .limit(1);

      if (!productRow) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Product not found' });
      }

      const tierRows = await tx
        .select({ id: schema.offerTemplates.id })
        .from(schema.offerTemplates)
        .where(
          and(
            eq(schema.offerTemplates.productId, productId),
            inArray(schema.offerTemplates.status, ['ACTIVE', 'INACTIVE']),
          ),
        );

      const archivedIds = new Set(tierRows.map((r) => r.id));
      if (archivedIds.size === 0) {
        return { archivedCount: 0 };
      }

      const productIdsContains = sql`${schema.campaigns.productIds}::jsonb @> ${JSON.stringify([productId])}::jsonb`;

      const campaignRows = await tx
        .select({
          id: schema.campaigns.id,
          formConfig: schema.campaigns.formConfig,
          offerTemplateId: schema.campaigns.offerTemplateId,
        })
        .from(schema.campaigns)
        .where(and(isNull(schema.campaigns.validTo), productIdsContains));

      for (const c of campaignRows) {
        const fc = { ...((c.formConfig as Record<string, unknown> | null) ?? {}) };
        let dirtyForm = false;

        const sel = fc['selectedOfferTemplateIds'];
        if (Array.isArray(sel)) {
          const filtered = sel.filter(
            (x): x is string => typeof x === 'string' && !archivedIds.has(x),
          );
          if (filtered.length !== sel.length) {
            dirtyForm = true;
            if (filtered.length === 0) delete fc['selectedOfferTemplateIds'];
            else fc['selectedOfferTemplateIds'] = filtered;
          }
        }

        const clearLegacyFk = c.offerTemplateId != null && archivedIds.has(c.offerTemplateId);

        if (!dirtyForm && !clearLegacyFk) continue;

        const setPayload: Record<string, unknown> = { updatedAt: new Date() };
        if (dirtyForm) setPayload['formConfig'] = fc;
        if (clearLegacyFk) setPayload['offerTemplateId'] = null;

        await tx.update(schema.campaigns).set(setPayload).where(eq(schema.campaigns.id, c.id));
      }

      await tx
        .update(schema.offerTemplates)
        .set({ status: 'ARCHIVED', updatedAt: new Date() })
        .where(
          and(
            eq(schema.offerTemplates.productId, productId),
            inArray(schema.offerTemplates.status, ['ACTIVE', 'INACTIVE']),
          ),
        );

      await this.syncProductBaseSalePriceFromTemplates(tx, productId);

      return { archivedCount: archivedIds.size };
    });
  }

  async getOfferTemplate(id: string, groupId?: string | null) {
    await this.assertOfferTemplateInCompany(id, groupId);
    const rows = await this.db
      .select()
      .from(schema.offerTemplates)
      .where(eq(schema.offerTemplates.id, id))
      .limit(1);

    if (rows.length === 0) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Offer template not found' });
    }
    return rows[0];
  }

  async listOfferTemplates(input: ListOfferTemplatesInput, groupId?: string | null) {
    const conditions = [];
    if (input.productId) {
      conditions.push(eq(schema.offerTemplates.productId, input.productId));
    }
    if (input.status) {
      conditions.push(eq(schema.offerTemplates.status, input.status));
    }
    if (groupId) {
      conditions.push(eq(schema.products.groupId, groupId));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = (input.page - 1) * input.limit;

    const baseFrom = this.db
      .select({
        ...getTableColumns(schema.offerTemplates),
        productName: schema.products.name,
      })
      .from(schema.offerTemplates)
      .innerJoin(schema.products, eq(schema.offerTemplates.productId, schema.products.id));

    const countBase = this.db
      .select({ count: count() })
      .from(schema.offerTemplates)
      .innerJoin(schema.products, eq(schema.offerTemplates.productId, schema.products.id));

    const [templates, totalRows] = await Promise.all([
      (whereClause ? baseFrom.where(whereClause) : baseFrom)
        .orderBy(desc(schema.offerTemplates.createdAt))
        .limit(input.limit)
        .offset(offset),
      whereClause ? countBase.where(whereClause) : countBase,
    ]);

    // Attach non-default currency prices for the admin editor (so Stock Manager
    // sees existing GHS etc. when editing). Base/NGN price stays on `.price`.
    const priceMap = await this.loadOfferTemplatePriceMap(templates.map((t) => t.id));
    const templatesWithPrices = templates.map((t) => ({
      ...t,
      pricesByCurrency: priceMap.get(t.id) ?? {},
    }));

    return {
      templates: templatesWithPrices,
      pagination: { page: input.page, limit: input.limit, total: totalRows[0]?.count ?? 0 },
    };
  }

  // ============================================
  // Offer Groups
  // ============================================

  private assertOfferGroupItemsSingleProduct(items: Array<{ productId: string }>): string {
    if (items.length === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Add at least one offer item.' });
    }
    const pid = items[0]!.productId;
    for (const it of items) {
      if (it.productId !== pid) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            'All items in an offer must use the same catalog product (single-SKU Edge forms).',
        });
      }
    }
    return pid;
  }

  private async assertOfferItemImageInProductGallery(
    tx: MarketingFundingTx,
    productId: string,
    imageUrl: string | undefined,
  ): Promise<void> {
    if (!imageUrl) return;
    const [p] = await tx
      .select({ gallery: schema.products.galleryImageUrls })
      .from(schema.products)
      .where(eq(schema.products.id, productId))
      .limit(1);
    if (!p) throw new TRPCError({ code: 'NOT_FOUND', message: 'Product not found' });
    const gallery = Array.isArray(p.gallery)
      ? p.gallery.filter((x): x is string => typeof x === 'string')
      : [];
    if (!gallery.includes(imageUrl)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Selected image must be from the product gallery.',
      });
    }
  }

  async createOfferGroup(input: CreateOfferGroupInput, actorId: string) {
    return withActor(this.db, { id: actorId }, async (tx) => {
      const productId = this.assertOfferGroupItemsSingleProduct(input.items);

      // Reject duplicate names (case-insensitive, against non-archived rows).
      // Pre-check inside the transaction so rapid double/triple clicks return a
      // friendly CONFLICT instead of letting the unique index surface as
      // INTERNAL_SERVER_ERROR. Migration 0122 enforces this at the DB level too.
      const conflict = await tx
        .select({ id: schema.offerGroups.id, name: schema.offerGroups.name })
        .from(schema.offerGroups)
        .where(
          and(
            ne(schema.offerGroups.status, 'ARCHIVED'),
            sql`lower(${schema.offerGroups.name}) = lower(${input.name})`,
          ),
        )
        .limit(1);
      if (conflict[0]) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: `An offer named "${conflict[0].name}" already exists. Pick a different name.`,
        });
      }

      // Verify product exists once (and validate all chosen images are from gallery).
      const [p] = await tx
        .select({
          id: schema.products.id,
          gallery: schema.products.galleryImageUrls,
          baseSalePrice: schema.products.baseSalePrice,
        })
        .from(schema.products)
        .where(eq(schema.products.id, productId))
        .limit(1);
      if (!p) throw new TRPCError({ code: 'NOT_FOUND', message: 'Product not found' });
      const gallery = Array.isArray(p.gallery)
        ? p.gallery.filter((x): x is string => typeof x === 'string')
        : [];
      const inheritedUnitPrice = p.baseSalePrice != null ? Number(p.baseSalePrice) : NaN;

      for (const it of input.items) {
        const img = typeof it.imageUrl === 'string' ? it.imageUrl : undefined;
        if (img && !gallery.includes(img)) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Selected image must be from the product gallery.',
          });
        }
      }

      const [group] = await tx
        .insert(schema.offerGroups)
        .values({
          name: input.name,
          createdBy: actorId,
          status: 'ACTIVE',
        })
        .returning();
      if (!group)
        throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Failed to create offer' });

      const itemValues = input.items.map((it, idx) => ({
        offerGroupId: group.id,
        productId: it.productId,
        label: it.label,
        quantity: it.quantity ?? 1,
        // Use the submitted price when provided (allows discounts); fall back
        // to unit price × qty when price is 0 or missing.
        price: it.price > 0
          ? sql`${String(it.price)}::numeric`
          : Number.isFinite(inheritedUnitPrice)
            ? sql`${String(inheritedUnitPrice * (it.quantity ?? 1))}::numeric`
            : sql`0::numeric`,
        imageUrl: it.imageUrl ?? null,
        sortOrder: it.sortOrder ?? idx,
        status: 'ACTIVE' as const,
      }));

      const items = await tx.insert(schema.offerGroupItems).values(itemValues).returning();

      // Per-currency prices, zipped by index (itemValues preserves input order).
      await this.insertOfferGroupItemPrices(tx, items, input.items);

      return { group, items };
    });
  }

  /**
   * Insert non-default currency prices for freshly-created offer group items.
   * `createdItems` and `inputItems` are index-aligned (same order). Base (NGN)
   * price stays on offer_group_items.price. Prices <= 0 are dropped.
   */
  private async insertOfferGroupItemPrices(
    tx: MarketingFundingTx,
    createdItems: Array<{ id: string }>,
    inputItems: Array<{
      productId: string;
      label?: string | null;
      quantity?: number | null;
      prices?: Record<string, number>;
    }>,
    // Multi-country: currencies the actor may edit (null = view-all). When set,
    // out-of-scope currency prices are preserved from `existingByKey` so a
    // scoped edit can't drop other countries' item prices during the rebuild.
    editableCurrencyCodes: string[] | null = null,
    existingByKey?: Map<string, Record<string, number>>,
  ): Promise<void> {
    const rows: Array<{ id: string; offerGroupItemId: string; currencyCode: string; price: SQL }> = [];
    createdItems.forEach((item, idx) => {
      const inputItem = inputItems[idx];
      if (!inputItem) return;
      // View-all (or a create with no snapshot): incoming map is authoritative.
      // Scoped: merge against the pre-edit snapshot for this item's natural key.
      const prices =
        editableCurrencyCodes == null || !existingByKey
          ? inputItem.prices
          : mergeScopedItemPrices(
              existingByKey,
              offerGroupItemKey(inputItem),
              inputItem.prices,
              editableCurrencyCodes,
            );
      if (!prices) return;
      for (const [code, v] of Object.entries(prices)) {
        if (!Number.isFinite(v) || v <= 0) continue;
        rows.push({ id: uuidv7(), offerGroupItemId: item.id, currencyCode: code.toUpperCase(), price: sql`${v}::numeric` });
      }
    });
    if (rows.length) await tx.insert(schema.offerGroupItemPrices).values(rows);
  }

  async updateOfferGroup(
    input: UpdateOfferGroupInput,
    actorId: string,
    // Multi-country: currencies this actor may edit (null = view-all / any).
    // See offer-currency-scope.ts. Preserves out-of-scope per-item currency
    // prices (and the NGN item base price) across the item rebuild below.
    editableCurrencyCodes: string[] | null = null,
  ) {
    return withActor(this.db, { id: actorId }, async (tx) => {
      const [existing] = await tx
        .select()
        .from(schema.offerGroups)
        .where(eq(schema.offerGroups.id, input.id))
        .limit(1);
      if (!existing) throw new TRPCError({ code: 'NOT_FOUND', message: 'Offer not found' });

      const updateData: Record<string, unknown> = { updatedAt: new Date() };
      if (input.name !== undefined) updateData['name'] = input.name;
      if (input.status !== undefined) updateData['status'] = input.status;

      let updatedGroup = existing;
      if (Object.keys(updateData).length > 1) {
        const [row] = await tx
          .update(schema.offerGroups)
          .set(updateData)
          .where(eq(schema.offerGroups.id, input.id))
          .returning();
        if (row) updatedGroup = row;
      }

      if (input.items) {
        const productId = this.assertOfferGroupItemsSingleProduct(input.items);
        const [priceRow] = await tx
          .select({ baseSalePrice: schema.products.baseSalePrice })
          .from(schema.products)
          .where(eq(schema.products.id, productId))
          .limit(1);
        const inheritedUnitPrice =
          priceRow?.baseSalePrice != null ? Number(priceRow.baseSalePrice) : NaN;
        // Validate images against product gallery.
        for (const it of input.items) {
          await this.assertOfferItemImageInProductGallery(tx, productId, it.imageUrl);
        }

        // Normalize the incoming items with a concrete sortOrder up front so the
        // natural key (which includes sortOrder) aligns with the stored rows'
        // sort_order on both the snapshot and the rebuild. The web form preserves
        // line order across an edit, so ordinal i here == the pre-edit row's
        // sort_order for the same line.
        const normalizedItems = input.items.map((it, idx) => ({
          ...it,
          sortOrder: it.sortOrder ?? idx,
        }));

        // Multi-country: before the rebuild, snapshot the current per-item prices
        // (base NGN + non-default currencies) keyed by natural key, so a scoped
        // actor's edit preserves currencies / base prices they may not touch.
        const scoped = editableCurrencyCodes != null;
        const existingItemPricesByKey = new Map<string, Record<string, number>>();
        const existingItemBaseByKey = new Map<string, number>();
        if (scoped) {
          const prevItems = await tx
            .select({
              id: schema.offerGroupItems.id,
              productId: schema.offerGroupItems.productId,
              label: schema.offerGroupItems.label,
              quantity: schema.offerGroupItems.quantity,
              price: schema.offerGroupItems.price,
              sortOrder: schema.offerGroupItems.sortOrder,
            })
            .from(schema.offerGroupItems)
            .where(eq(schema.offerGroupItems.offerGroupId, input.id));
          const prevPrices = prevItems.length
            ? await tx
                .select({
                  offerGroupItemId: schema.offerGroupItemPrices.offerGroupItemId,
                  currencyCode: schema.offerGroupItemPrices.currencyCode,
                  price: schema.offerGroupItemPrices.price,
                })
                .from(schema.offerGroupItemPrices)
                .where(
                  inArray(
                    schema.offerGroupItemPrices.offerGroupItemId,
                    prevItems.map((i) => i.id),
                  ),
                )
            : [];
          const pricesByItemId = new Map<string, Record<string, number>>();
          for (const p of prevPrices) {
            const m = pricesByItemId.get(p.offerGroupItemId) ?? {};
            m[p.currencyCode.toUpperCase()] = Number(p.price);
            pricesByItemId.set(p.offerGroupItemId, m);
          }
          for (const it of prevItems) {
            const key = offerGroupItemKey(it);
            existingItemPricesByKey.set(key, pricesByItemId.get(it.id) ?? {});
            existingItemBaseByKey.set(key, Number(it.price));
          }
        }

        await tx
          .delete(schema.offerGroupItems)
          .where(eq(schema.offerGroupItems.offerGroupId, input.id));

        // Base item price is NGN — a scoped actor who can't edit NGN keeps the
        // prior base price instead of overwriting it from the submit.
        const canWriteBase = canEditBasePrice(editableCurrencyCodes);
        const itemValues = normalizedItems.map((it) => {
          const key = offerGroupItemKey(it);
          const inheritedBase = Number.isFinite(inheritedUnitPrice)
            ? inheritedUnitPrice * (it.quantity ?? 1)
            : 0;
          const submittedBase = it.price > 0 ? Number(it.price) : inheritedBase;
          // Base price is NGN. A scoped actor who can't edit NGN never sets it:
          // an existing line keeps its prior base; a brand-new line falls back to
          // the product's inherited unit price rather than the submitted amount.
          const effectiveBase =
            scoped && !canWriteBase
              ? existingItemBaseByKey.has(key)
                ? existingItemBaseByKey.get(key)!
                : inheritedBase
              : submittedBase;
          return {
            offerGroupId: input.id,
            productId: it.productId,
            label: it.label,
            quantity: it.quantity ?? 1,
            price: sql`${String(effectiveBase)}::numeric`,
            imageUrl: it.imageUrl ?? null,
            sortOrder: it.sortOrder,
            status: 'ACTIVE' as const,
          };
        });
        // Old offer_group_item_prices cascade-deleted with the items above.
        const insertedItems = await tx.insert(schema.offerGroupItems).values(itemValues).returning();
        await this.insertOfferGroupItemPrices(
          tx,
          insertedItems,
          normalizedItems,
          editableCurrencyCodes,
          scoped ? existingItemPricesByKey : undefined,
        );
      }

      const items = await tx
        .select({
          ...getTableColumns(schema.offerGroupItems),
          productName: schema.products.name,
        })
        .from(schema.offerGroupItems)
        .innerJoin(schema.products, eq(schema.offerGroupItems.productId, schema.products.id))
        .where(
          and(
            eq(schema.offerGroupItems.offerGroupId, input.id),
            eq(schema.offerGroupItems.status, 'ACTIVE'),
          ),
        )
        .orderBy(schema.offerGroupItems.sortOrder);

      return { group: updatedGroup, items };
    });
  }

  async getOfferGroup(id: string, groupId?: string | null) {
    await this.assertOfferGroupInCompany(id, groupId);
    const [group] = await this.db
      .select()
      .from(schema.offerGroups)
      .where(eq(schema.offerGroups.id, id))
      .limit(1);
    if (!group) throw new TRPCError({ code: 'NOT_FOUND', message: 'Offer not found' });

    const items = await this.db
      .select({
        ...getTableColumns(schema.offerGroupItems),
        productName: schema.products.name,
      })
      .from(schema.offerGroupItems)
      .innerJoin(schema.products, eq(schema.offerGroupItems.productId, schema.products.id))
      .where(
        and(
          eq(schema.offerGroupItems.offerGroupId, id),
          eq(schema.offerGroupItems.status, 'ACTIVE'),
        ),
      )
      .orderBy(schema.offerGroupItems.sortOrder);

    // Attach non-default currency prices so the editor pre-fills them.
    const priceMap = await this.loadOfferGroupItemPriceMap(items.map((it) => it.id));
    const itemsWithPrices = items.map((it) => ({ ...it, pricesByCurrency: priceMap.get(it.id) ?? {} }));

    return { group, items: itemsWithPrices };
  }

  async listOfferGroups(input: ListOfferGroupsInput, groupId?: string | null) {
    const conditions: SQL[] = [];
    if (input.status) conditions.push(eq(schema.offerGroups.status, input.status));
    // Company-group scoping: only return offer groups whose products belong to the active group.
    if (groupId) {
      conditions.push(
        sql`${schema.offerGroups.id} IN (
          SELECT ogi.offer_group_id FROM offer_group_items ogi
          INNER JOIN products p ON p.id = ogi.product_id
          WHERE (p.group_id = ${groupId} OR p.group_id IS NULL)
        )`,
      );
    }
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = (input.page - 1) * input.limit;

    const base = this.db.select().from(schema.offerGroups);
    const countBase = this.db.select({ count: count() }).from(schema.offerGroups);

    const [groups, totalRows] = await Promise.all([
      (whereClause ? base.where(whereClause) : base)
        .orderBy(desc(schema.offerGroups.createdAt))
        .limit(input.limit)
        .offset(offset),
      whereClause ? countBase.where(whereClause) : countBase,
    ]);

    const ids = groups.map((g) => g.id);
    const items =
      ids.length === 0
        ? []
        : await this.db
            .select({
              ...getTableColumns(schema.offerGroupItems),
              productName: schema.products.name,
            })
            .from(schema.offerGroupItems)
            .innerJoin(schema.products, eq(schema.offerGroupItems.productId, schema.products.id))
            .where(
              and(
                inArray(schema.offerGroupItems.offerGroupId, ids),
                eq(schema.offerGroupItems.status, 'ACTIVE'),
              ),
            )
            .orderBy(schema.offerGroupItems.offerGroupId, schema.offerGroupItems.sortOrder);

    // Attach non-default currency prices so the offers list/detail can show them.
    const priceMap = await this.loadOfferGroupItemPriceMap(items.map((it) => it.id));
    const itemsWithPrices = items.map((it) => ({ ...it, pricesByCurrency: priceMap.get(it.id) ?? {} }));

    const itemsByGroup = new Map<string, typeof itemsWithPrices>();
    for (const it of itemsWithPrices) {
      const arr = itemsByGroup.get(it.offerGroupId) ?? [];
      arr.push(it);
      itemsByGroup.set(it.offerGroupId, arr);
    }

    return {
      groups: groups.map((g) => ({ ...g, items: itemsByGroup.get(g.id) ?? [] })),
      pagination: { page: input.page, limit: input.limit, total: totalRows[0]?.count ?? 0 },
    };
  }

  async clearLegacyOfferTemplates(
    input: ClearLegacyOfferTemplatesInput,
    actorId: string,
    /**
     * COMPANY BOUNDARY. This is a destructive org-wide sweep: it archives
     * offer templates and strips offer references from live campaign forms.
     * Unscoped, one products.offers holder wiped EVERY company's offer
     * templates and detached every company's forms. Templates reach a company
     * through their product; campaigns through their branch.
     */
    activeGroupId?: string | null,
  ): Promise<{ archivedCount: number; detachedCampaigns: number }> {
    return withActor(this.db, { id: actorId }, async (tx) => {
      const tierRows = await tx
        .select({ id: schema.offerTemplates.id })
        .from(schema.offerTemplates)
        .where(
          and(
            inArray(schema.offerTemplates.status, ['ACTIVE', 'INACTIVE']),
            ...(activeGroupId
              ? [sql`${schema.offerTemplates.productId} IN (SELECT id FROM products WHERE group_id = ${activeGroupId})`]
              : []),
          ),
        );
      const archivedIds = new Set(tierRows.map((r) => r.id));

      let detachedCampaigns = 0;
      if (input.detachCampaigns !== false) {
        const campaignRows = await tx
          .select({
            id: schema.campaigns.id,
            formConfig: schema.campaigns.formConfig,
            offerTemplateId: schema.campaigns.offerTemplateId,
          })
          .from(schema.campaigns)
          .where(
            and(
              isNull(schema.campaigns.validTo),
              ...(activeGroupId
                ? [sql`${schema.campaigns.branchId} IN (SELECT id FROM branches WHERE group_id = ${activeGroupId})`]
                : []),
              or(
                sql`${schema.campaigns.offerTemplateId} IS NOT NULL`,
                sql`${schema.campaigns.formConfig}::jsonb ? 'selectedOfferTemplateIds'`,
              ),
            ),
          );

        for (const c of campaignRows) {
          const fc = { ...((c.formConfig as Record<string, unknown> | null) ?? {}) };
          let dirtyForm = false;

          if ('selectedOfferTemplateIds' in fc) {
            dirtyForm = true;
            delete fc['selectedOfferTemplateIds'];
          }

          const clearLegacyFk = c.offerTemplateId != null;
          if (!dirtyForm && !clearLegacyFk) continue;

          const setPayload: Record<string, unknown> = { updatedAt: new Date() };
          if (dirtyForm) setPayload['formConfig'] = fc;
          if (clearLegacyFk) setPayload['offerTemplateId'] = null;

          await tx.update(schema.campaigns).set(setPayload).where(eq(schema.campaigns.id, c.id));
          detachedCampaigns += 1;
        }
      }

      if (archivedIds.size > 0) {
        await tx
          .update(schema.offerTemplates)
          .set({ status: 'ARCHIVED', updatedAt: new Date() })
          .where(inArray(schema.offerTemplates.id, [...archivedIds]));
      }

      return { archivedCount: archivedIds.size, detachedCampaigns };
    });
  }

  // ============================================
  // Campaigns
  // ============================================

  /** Ordered distinct product ids from active offer lines (first appearance by sort_order). */
  /**
   * The default branch to stamp on a form created without a specific branch
   * (e.g. SuperAdmin with a company selected but no branch). Prefers a branch in
   * the caller's effectiveBranchIds; else the oldest ACTIVE branch of the active
   * company; else null (truly no company/branch context → stays branchless).
   */
  private async resolveDefaultBranchId(
    tx: PostgresJsDatabase<typeof schema>,
    activeGroupId: string | null,
    effectiveBranchIds: string[] | null,
  ): Promise<string | null> {
    // If the caller has a concrete effective-branch set, pick the first ACTIVE
    // one (oldest) — it belongs to the active company by construction.
    if (effectiveBranchIds && effectiveBranchIds.length > 0) {
      const [b] = await tx
        .select({ id: schema.branches.id })
        .from(schema.branches)
        .where(
          and(
            inArray(schema.branches.id, effectiveBranchIds),
            eq(schema.branches.status, 'ACTIVE'),
          ),
        )
        .orderBy(asc(schema.branches.createdAt))
        .limit(1);
      if (b) return b.id;
    }
    // Else fall back to the oldest ACTIVE branch of the active company.
    if (activeGroupId) {
      const [b] = await tx
        .select({ id: schema.branches.id })
        .from(schema.branches)
        .where(
          and(
            eq(schema.branches.groupId, activeGroupId),
            eq(schema.branches.status, 'ACTIVE'),
          ),
        )
        .orderBy(asc(schema.branches.createdAt))
        .limit(1);
      if (b) return b.id;
    }
    return null;
  }

  private async deriveProductIdsFromOfferGroup(
    tx: PostgresJsDatabase<typeof schema>,
    offerGroupId: string,
  ): Promise<string[]> {
    const rows = await tx
      .select({
        productId: schema.offerGroupItems.productId,
        sortOrder: schema.offerGroupItems.sortOrder,
      })
      .from(schema.offerGroupItems)
      .where(
        and(
          eq(schema.offerGroupItems.offerGroupId, offerGroupId),
          eq(schema.offerGroupItems.status, 'ACTIVE'),
        ),
      )
      .orderBy(schema.offerGroupItems.sortOrder);

    if (rows.length === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Selected offer has no active items.' });
    }

    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const row of rows) {
      const id = row.productId;
      if (!seen.has(id)) {
        seen.add(id);
        ordered.push(id);
      }
    }
    return ordered;
  }

  async createCampaign(
    input: CreateCampaignInput,
    mediaBuyerId: string,
    branchId?: string | null,
    opts?: {
      activeGroupId?: string | null;
      effectiveBranchIds?: string[] | null;
      /** formCountryCurrencyCodes(actor): null = any country. */
      formCountryCodes?: string[] | null;
    },
  ) {
    return withActor(this.db, { id: mediaBuyerId }, async (tx) => {
      // Never leave a form branchless. When no specific branch is selected (e.g.
      // a SuperAdmin creating with a company selected but no branch), stamp the
      // company's default branch so the form is properly scoped and visible to
      // everyone in the company — not just its creator via the callerId fallback.
      let resolvedBranchId = branchId ?? null;
      if (!resolvedBranchId) {
        resolvedBranchId = await this.resolveDefaultBranchId(
          tx,
          opts?.activeGroupId ?? null,
          opts?.effectiveBranchIds ?? null,
        );
      }
      if (opts?.formCountryCodes != null) {
        await this.assertFormCountryAllowed(
          (await this.resolveGroupIdForBranch(resolvedBranchId)) ?? opts.activeGroupId ?? null,
          input.formConfig as Record<string, unknown> | undefined,
          opts.formCountryCodes,
        );
      }
      // Form names are unique org-wide, case-insensitive. Pre-check so callers
      // get a friendly CONFLICT instead of a Postgres unique-violation surfacing
      // as an INTERNAL_SERVER_ERROR.
      const conflict = await tx
        .select({ id: schema.campaigns.id, name: schema.campaigns.name })
        .from(schema.campaigns)
        .where(
          and(
            isNull(schema.campaigns.validTo),
            sql`lower(${schema.campaigns.name}) = lower(${input.name})`,
          ),
        )
        .limit(1);
      if (conflict[0]) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: `A form named "${conflict[0].name}" already exists. Pick a different name.`,
        });
      }

      let productIdsToStore: string[];
      if (input.offerGroupId) {
        productIdsToStore = await this.deriveProductIdsFromOfferGroup(tx, input.offerGroupId);
      } else {
        const raw = input.productIds;
        if (!raw || raw.length === 0) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Provide offerGroupId or at least one product id.',
          });
        }
        productIdsToStore = raw;
        await this.assertCampaignOfferTemplatesAllowed(
          tx,
          productIdsToStore[0]!,
          input.formConfig?.selectedOfferTemplateIds,
        );
      }

      const rows = await tx
        .insert(schema.campaigns)
        .values({
          mediaBuyerId,
          name: input.name,
          productIds: productIdsToStore,
          offerGroupId: input.offerGroupId ?? null,
          deploymentType: input.deploymentType,
          formConfig: input.formConfig ?? null,
          status: 'ACTIVE',
          branchId: resolvedBranchId,
        })
        .returning();

      const campaign = rows[0];
      if (!campaign) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create campaign',
        });
      }
      return campaign;
    });
  }

  async updateCampaign(
    input: UpdateCampaignInput,
    actorId: string,
    effectiveBranchIds?: string[] | null,
    /** formCountryCurrencyCodes(actor): null = any country. */
    formCountryCodes?: string[] | null,
  ) {
    return withActor(this.db, { id: actorId }, async (tx) => {
      const existing = await tx
        .select()
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, input.id))
        .limit(1);

      if (existing.length === 0) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Campaign not found' });
      }
      // COMPANY BOUNDARY — campaigns are live revenue forms. Without this a
      // marketing.campaigns holder could rename, re-point or DEACTIVATE another
      // company's form by id. createCampaign already takes branchId and
      // listCampaigns takes effectiveBranchIds; this write took neither.
      if (
        effectiveBranchIds?.length &&
        existing[0]?.branchId &&
        !effectiveBranchIds.includes(existing[0].branchId)
      ) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Campaign not found' });
      }

      // Pre-check name uniqueness when renaming, excluding the row being edited.
      if (input.name !== undefined && input.name !== existing[0]!.name) {
        const conflict = await tx
          .select({ id: schema.campaigns.id, name: schema.campaigns.name })
          .from(schema.campaigns)
          .where(
            and(
              isNull(schema.campaigns.validTo),
              ne(schema.campaigns.id, input.id),
              sql`lower(${schema.campaigns.name}) = lower(${input.name})`,
            ),
          )
          .limit(1);
        if (conflict[0]) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: `A form named "${conflict[0].name}" already exists. Pick a different name.`,
          });
        }
      }

      const updateData: Record<string, unknown> = {};
      if (input.name !== undefined) updateData['name'] = input.name;
      if (input.formConfig !== undefined) updateData['formConfig'] = input.formConfig;
      if (input.offerGroupId !== undefined) {
        updateData['offerGroupId'] = input.offerGroupId;
        if (input.offerGroupId !== null) {
          updateData['productIds'] = await this.deriveProductIdsFromOfferGroup(
            tx,
            input.offerGroupId,
          );
        }
      }
      if (input.status !== undefined) updateData['status'] = input.status;

      // Form transfer (migration 0150): when a parked/deactivated form is
      // reactivated, re-stamp its branch to the owner's current primary branch
      // so the form follows the media buyer to whichever branch they now
      // belong to. A form removed from a branch (its owner left) parks as
      // DEACTIVATED and resurfaces under the owner's new branch; activating it
      // there makes it a form of that branch.
      if (input.status === 'ACTIVE' && existing[0]!.status !== 'ACTIVE') {
        const [owner] = await tx
          .select({ primaryBranchId: schema.users.primaryBranchId })
          .from(schema.users)
          .where(eq(schema.users.id, existing[0]!.mediaBuyerId))
          .limit(1);
        if (owner?.primaryBranchId && owner.primaryBranchId !== existing[0]!.branchId) {
          updateData['branchId'] = owner.primaryBranchId;
        }
      }

      if (input.formConfig !== undefined) {
        const prevRow = existing[0]!;
        const prev = (prevRow.formConfig as Record<string, unknown> | null) ?? {};
        const merged = { ...prev, ...input.formConfig };
        const pid = ((prevRow.productIds ?? []) as string[])[0];
        const effectiveOfferGroupId =
          input.offerGroupId !== undefined ? input.offerGroupId : prevRow.offerGroupId;
        if (pid && effectiveOfferGroupId == null) {
          await this.assertCampaignOfferTemplatesAllowed(
            tx,
            pid,
            merged.selectedOfferTemplateIds as string[] | undefined,
          );
        }
        if (formCountryCodes != null) {
          await this.assertFormCountryAllowed(
            await this.resolveGroupIdForBranch(prevRow.branchId ?? null),
            merged,
            formCountryCodes,
            prev,
          );
        }
      }

      const updated = await tx
        .update(schema.campaigns)
        .set(updateData)
        .where(eq(schema.campaigns.id, input.id))
        .returning();

      return updated[0];
    });
  }

  async getCampaign(id: string, effectiveBranchIds?: string[] | null) {
    // COMPANY BOUNDARY — the authenticated admin-facing read. listCampaigns is
    // branch-scoped; this by-id sibling was not, so another company's form
    // config, product ids and media buyer were readable by id.
    // getPublicCampaign is the separate frozen public path and is unaffected.
    const rows = await this.db
      .select()
      .from(schema.campaigns)
      .where(
        and(
          eq(schema.campaigns.id, id),
          ...(effectiveBranchIds?.length
            ? [inArray(schema.campaigns.branchId, effectiveBranchIds)]
            : []),
        ),
      )
      .limit(1);

    if (rows.length === 0) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Campaign not found' });
    }
    return rows[0];
  }

  /**
   * Get public campaign config for the Edge Worker form rendering.
   * Returns campaign with resolved product info from offer template.
   * No auth required — called by the Cloudflare Edge Worker.
   */
  async getPublicCampaign(campaignId: string) {
    const campaignRows = await this.db
      .select()
      .from(schema.campaigns)
      .where(and(eq(schema.campaigns.id, campaignId), eq(schema.campaigns.status, 'ACTIVE')))
      .limit(1);

    const campaign = campaignRows[0];
    if (!campaign) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Campaign not found or inactive' });
    }

    type PublicProduct = {
      id: string;
      name: string;
      price: string;
      galleryImageUrls?: string[];
      offers: Array<{ label: string; qty: number; price: string; imageUrls?: string[]; pricesByCurrency?: Record<string, string> }>;
    };
    const products: PublicProduct[] = [];

    const pIds = (campaign.productIds ?? []) as string[];

    const formConfigRaw = campaign.formConfig as Record<string, unknown> | null;
    const selectedIdsRaw = formConfigRaw?.selectedOfferTemplateIds;
    const selectedSet =
      Array.isArray(selectedIdsRaw) && selectedIdsRaw.length > 0
        ? new Set(selectedIdsRaw.filter((x): x is string => typeof x === 'string'))
        : null;

    const parseGallery = (raw: unknown): string[] => {
      if (!Array.isArray(raw)) return [];
      return raw.filter((x): x is string => typeof x === 'string' && x.length > 0);
    };

    if (campaign.offerGroupId) {
      const itemRows = await this.db
        .select({
          id: schema.offerGroupItems.id,
          productId: schema.offerGroupItems.productId,
          label: schema.offerGroupItems.label,
          quantity: schema.offerGroupItems.quantity,
          price: schema.offerGroupItems.price,
          imageUrl: schema.offerGroupItems.imageUrl,
          sortOrder: schema.offerGroupItems.sortOrder,
        })
        .from(schema.offerGroupItems)
        .where(
          and(
            eq(schema.offerGroupItems.offerGroupId, campaign.offerGroupId),
            eq(schema.offerGroupItems.status, 'ACTIVE'),
          ),
        )
        .orderBy(schema.offerGroupItems.sortOrder);

      const orderedProductIds: string[] = [];
      const seenId = new Set<string>();
      for (const row of itemRows) {
        if (!seenId.has(row.productId)) {
          seenId.add(row.productId);
          orderedProductIds.push(row.productId);
        }
      }

      // Batch-load every product in one query instead of one SELECT per id —
      // the loop below still walks `orderedProductIds` so output order is kept.
      const productRows =
        orderedProductIds.length > 0
          ? await this.db
              .select({
                id: schema.products.id,
                name: schema.products.name,
                baseSalePrice: schema.products.baseSalePrice,
                galleryImageUrls: schema.products.galleryImageUrls,
              })
              .from(schema.products)
              .where(inArray(schema.products.id, orderedProductIds))
          : [];
      const productById = new Map(productRows.map((p) => [p.id, p]));

      for (const productId of orderedProductIds) {
        const p = productById.get(productId);
        if (!p) {
          continue;
        }

        const galleryImageUrls = parseGallery(p.galleryImageUrls);
        const itemsForProduct = itemRows.filter((r) => r.productId === productId);
        const itemPriceMap = await this.loadOfferGroupItemPriceMap(itemsForProduct.map((r) => r.id));
        const offerList = itemsForProduct.map((it) => ({
          label: it.label,
          qty: it.quantity ?? 1,
          price: String(it.price),
          pricesByCurrency: itemPriceMap.get(it.id),
          imageUrls:
            typeof it.imageUrl === 'string' && it.imageUrl.length > 0
              ? [it.imageUrl]
              : galleryImageUrls.length > 0
                ? galleryImageUrls
                : undefined,
        }));

        products.push({
          id: p.id,
          name: p.name,
          price: String(p.baseSalePrice),
          galleryImageUrls: galleryImageUrls.length > 0 ? galleryImageUrls : undefined,
          offers: offerList,
        });
      }
    } else {
      const pid = pIds.length > 0 ? pIds[0] : null;

      if (pid) {
        const pRows = await this.db
          .select({
            id: schema.products.id,
            name: schema.products.name,
            baseSalePrice: schema.products.baseSalePrice,
            offers: schema.products.offers,
            galleryImageUrls: schema.products.galleryImageUrls,
          })
          .from(schema.products)
          .where(eq(schema.products.id, pid))
          .limit(1);

        const p = pRows[0];
        if (p) {
          const galleryImageUrls = parseGallery(p.galleryImageUrls);

          let offerList: Array<{
            label: string;
            qty: number;
            price: string;
            imageUrls?: string[];
          }> = [];

          const templateConditions = [
            eq(schema.offerTemplates.productId, p.id),
            eq(schema.offerTemplates.status, 'ACTIVE'),
          ];
          if (selectedSet && selectedSet.size > 0) {
            templateConditions.push(inArray(schema.offerTemplates.id, [...selectedSet]));
          }

          const templateRows = await this.db
            .select({
              id: schema.offerTemplates.id,
              name: schema.offerTemplates.name,
              price: schema.offerTemplates.price,
              quantity: schema.offerTemplates.quantity,
              imageUrls: schema.offerTemplates.imageUrls,
            })
            .from(schema.offerTemplates)
            .where(and(...templateConditions));

          // Batch-load non-default currency prices for these tiers (additive —
          // the base price stays on `price`; multi-currency forms read this map).
          const tplPriceMap = await this.loadOfferTemplatePriceMap(templateRows.map((t) => t.id));

          offerList = templateRows.map((t) => ({
            label: t.name,
            qty: t.quantity ?? 1,
            price: String(t.price),
            pricesByCurrency: tplPriceMap.get(t.id),
            imageUrls:
              parseGallery(t.imageUrls).length > 0
                ? parseGallery(t.imageUrls)
                : galleryImageUrls.length > 0
                  ? galleryImageUrls
                  : undefined,
          }));

          if (offerList.length === 0) {
            const legacy = (p.offers ?? []) as Array<{
              label: string;
              qty: number;
              price: string;
              imageUrls?: string[];
            }>;
            offerList =
              legacy.length > 0
                ? legacy.map((o) => ({
                    label: o.label,
                    qty: o.qty,
                    price: typeof o.price === 'string' ? o.price : String(o.price),
                    imageUrls:
                      o.imageUrls ?? (galleryImageUrls.length ? galleryImageUrls : undefined),
                  }))
                : [
                    {
                      label: 'Standard',
                      qty: 1,
                      price: String(p.baseSalePrice),
                      imageUrls: galleryImageUrls.length ? galleryImageUrls : undefined,
                    },
                  ];
          }

          products.push({
            id: p.id,
            name: p.name,
            price: String(p.baseSalePrice),
            galleryImageUrls: galleryImageUrls.length > 0 ? galleryImageUrls : undefined,
            offers: offerList,
          });
        }
      }
    }

    // Multi-currency: only expose the currency list when the company has 2+ active
    // currencies AND at least one offer is priced beyond base. Otherwise omit it
    // entirely so the form is byte-identical to the single-currency world.
    const anyOfferPriced = products.some((p) =>
      p.offers.some((o) => o.pricesByCurrency && Object.keys(o.pricesByCurrency).length > 0),
    );
    let formCurrencies:
      | Array<{ code: string; symbol: string; precision: number; isDefault: boolean; countryName: string }>
      | undefined;
    // Regions per configured country — lets the public form swap the "Delivery
    // State" list when the customer picks a country (country-selection mode).
    let regionsByCountry: Record<string, string[]> | undefined;
    if (anyOfferPriced) {
      const groupId = await this.resolveGroupIdForBranch(campaign.branchId ?? null);
      const active = await this.db
        .select({
          code: schema.currencies.code,
          symbol: schema.currencies.symbol,
          precision: schema.currencies.precision,
          isDefault: schema.currencies.isDefault,
          countryName: schema.currencies.countryName,
        })
        .from(schema.currencies)
        .where(and(this.currencyGroupEq(groupId), eq(schema.currencies.active, true)));
      if (active.length > 1) {
        // base first, then the rest by code
        formCurrencies = active
          .slice()
          .sort((a, b) => (a.isDefault ? -1 : b.isDefault ? 1 : a.code.localeCompare(b.code)));
        // Region lists for each configured country (deduped).
        const regions: Record<string, string[]> = {};
        for (const c of active) {
          if (c.countryName && !regions[c.countryName]) {
            const r = regionsForCountry(c.countryName);
            if (r.length > 0) regions[c.countryName] = [...r];
          }
        }
        if (Object.keys(regions).length > 0) regionsByCountry = regions;
      }
    }

    // Country the form starts in. Derived when the stored key is missing, so a
    // campaign edit that rewrites form_config cannot silently disable phone
    // validation on the public form.
    const storedFormConfig = campaign.formConfig as Record<string, unknown> | null;
    const resolvedDeliveryCountry = await this.resolveCampaignCountry(
      campaign.branchId ?? null,
      typeof storedFormConfig?.deliveryCountry === 'string' ? storedFormConfig.deliveryCountry : null,
    );

    return {
      id: campaign.id,
      name: campaign.name,
      mediaBuyerId: campaign.mediaBuyerId,
      deploymentType: campaign.deploymentType,
      products,
      ...(formCurrencies ? { currencies: formCurrencies } : {}),
      ...(regionsByCountry ? { regionsByCountry } : {}),
      formConfig: (resolvedDeliveryCountry
        ? { ...(storedFormConfig ?? {}), deliveryCountry: resolvedDeliveryCountry }
        : campaign.formConfig) as {
        heading?: string;
        subtitle?: string;
        buttonText?: string;
        accentColor?: string;
        successMessage?: string;
        successCallbackUrl?: string;
        showDeliveryAddress?: boolean;
        showDeliveryNotes?: boolean;
        showDeliveryState?: boolean;
        showGender?: boolean;
        showPreferredDeliveryDate?: boolean;
        deliveryStateOptions?: string[];
        preferredDeliveryDateOptions?: string[];
      } | null,
    };
  }

  /**
   * Record a public-form submit that did not go through (form_submit_attempts).
   * Telemetry: never throws, unknown campaigns are dropped. Branch/MB come from
   * the campaign, never from the beacon.
   */
  async recordSubmitAttempt(input: {
    campaignId: string;
    outcome: string;
    reason?: string | null;
    sessionId?: string | null;
    deploymentType?: string | null;
    userAgent?: string | null;
    country?: string | null;
  }): Promise<void> {
    try {
      const [campaign] = await this.db
        .select({ mediaBuyerId: schema.campaigns.mediaBuyerId, branchId: schema.campaigns.branchId })
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, input.campaignId))
        .limit(1);
      if (!campaign) return;
      await this.db.insert(schema.formSubmitAttempts).values({
        id: uuidv7(),
        campaignId: input.campaignId,
        mediaBuyerId: campaign.mediaBuyerId ?? null,
        branchId: campaign.branchId ?? null,
        sessionId: input.sessionId ?? null,
        outcome: input.outcome,
        reason: input.reason ?? null,
        deploymentType: input.deploymentType ?? null,
        userAgent: input.userAgent ? input.userAgent.slice(0, 300) : null,
        country: input.country ?? null,
      });
    } catch (err) {
      this.logger.debug(`recordSubmitAttempt swallowed error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Failed public-form submits (form_submit_attempts) for the Form failures
   * report. Scoped like Form Analytics: campaign branch via branchScopeCondition
   * (company isolation through effectiveBranchIds). Orders column = edge-form
   * orders on the same forms in the same window, for a fail-vs-ordered ratio.
   */
  async getSubmitFailures(
    input: { startDate?: string; endDate?: string },
    branchId: string | null | undefined,
    effectiveBranchIds: string[] | null | undefined,
  ) {
    const fsa = schema.formSubmitAttempts;
    const conds: SQL[] = [];
    const bCond = branchScopeCondition(fsa.branchId, branchId, effectiveBranchIds);
    if (bCond) conds.push(bCond);
    if (input.startDate) conds.push(gte(fsa.attemptedAt, nigeriaDayStart(input.startDate)));
    if (input.endDate) conds.push(lte(fsa.attemptedAt, nigeriaDayEnd(input.endDate)));
    const where = conds.length > 0 ? and(...conds) : undefined;

    // Independent reads: run together (CLAUDE.md, never waterfall).
    const [totals, perForm, topReasons] = await Promise.all([
      this.db
        .select({ outcome: fsa.outcome, count: sql<number>`count(*)::int` })
        .from(fsa)
        .where(where)
        .groupBy(fsa.outcome),
      this.db
        .select({
          campaignId: fsa.campaignId,
          campaignName: schema.campaigns.name,
          mediaBuyerName: schema.users.name,
          browserBlocked: sql<number>`count(*) FILTER (WHERE ${fsa.outcome} = 'BROWSER_BLOCKED')::int`,
          formBlocked: sql<number>`count(*) FILTER (WHERE ${fsa.outcome} = 'FORM_BLOCKED')::int`,
          serverRejected: sql<number>`count(*) FILTER (WHERE ${fsa.outcome} = 'SERVER_REJECTED')::int`,
          total: sql<number>`count(*)::int`,
          topReason: sql<string | null>`mode() WITHIN GROUP (ORDER BY ${fsa.reason})`,
        })
        .from(fsa)
        .innerJoin(schema.campaigns, eq(schema.campaigns.id, fsa.campaignId))
        .leftJoin(schema.users, eq(schema.users.id, schema.campaigns.mediaBuyerId))
        .where(where)
        .groupBy(fsa.campaignId, schema.campaigns.name, schema.users.name)
        .orderBy(desc(sql`count(*)`))
        .limit(200),
      this.db
        .select({ outcome: fsa.outcome, reason: fsa.reason, count: sql<number>`count(*)::int` })
        .from(fsa)
        .where(where)
        .groupBy(fsa.outcome, fsa.reason)
        .orderBy(desc(sql`count(*)`))
        .limit(15),
    ]);

    // What happened AFTER a failure, per customer (browser session_id, which the
    // form sends with the failure beacon, the cart and the order):
    //  ordered    = the customer's own order (submitted, not auto-created) after the first failure
    //  autoOrder  = no submitted order, but their properly filled form was auto-created
    //               as an order (orders.capture_source = 'UNSUBMITTED_FORM')
    //  cartOrder  = neither, but their cart was pulled into Cart Orders after the failure
    //  abandoned  = none of these (yet)
    // Failures without a sessionId (storage blocked) cannot be followed: untraceable.
    const outcomeSql = (groupByForm: boolean) => sql`
      WITH f AS (
        SELECT ${fsa.sessionId} AS session_id,
               ${groupByForm ? sql`${fsa.campaignId}` : sql`NULL::uuid`} AS campaign_id,
               min(${fsa.attemptedAt}) AS first_fail
        FROM ${fsa}
        WHERE ${fsa.sessionId} IS NOT NULL ${where ? sql`AND ${where}` : sql``}
        GROUP BY 1, 2
      ), o AS (
        SELECT f.campaign_id,
          EXISTS (SELECT 1 FROM orders ord WHERE ord.session_id = f.session_id AND ord.created_at >= f.first_fail
                  AND ord.deleted_at IS NULL AND ord.capture_source IS NULL) AS ordered,
          EXISTS (SELECT 1 FROM orders ord WHERE ord.session_id = f.session_id AND ord.created_at >= f.first_fail
                  AND ord.deleted_at IS NULL AND ord.capture_source = 'UNSUBMITTED_FORM') AS auto_order,
          EXISTS (SELECT 1 FROM cart_orders co JOIN cart_abandonments ca ON ca.id = co.source_cart_id
                  WHERE ca.session_id = f.session_id AND co.created_at >= f.first_fail) AS cart_order
        FROM f
      )
      SELECT campaign_id,
        count(*)::int AS sessions,
        count(*) FILTER (WHERE ordered)::int AS ordered,
        count(*) FILTER (WHERE NOT ordered AND auto_order)::int AS auto_order,
        count(*) FILTER (WHERE NOT ordered AND NOT auto_order AND cart_order)::int AS cart_order,
        count(*) FILTER (WHERE NOT ordered AND NOT auto_order AND NOT cart_order)::int AS abandoned
      FROM o GROUP BY campaign_id
    `;
    type OutcomeRow = { campaign_id: string | null; sessions: number; ordered: number; auto_order: number; cart_order: number; abandoned: number };
    // Independent reads: run together. Totals count each customer once even if
    // they failed on several forms; the per-form rows count them per form.
    const [outcomeRows, outcomeTotalRows, untraceableRows] = await Promise.all([
      this.db.execute(outcomeSql(true)) as unknown as Promise<OutcomeRow[]>,
      this.db.execute(outcomeSql(false)) as unknown as Promise<OutcomeRow[]>,
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(fsa)
        .where(and(isNull(fsa.sessionId), ...(where ? [where] : []))),
    ]);
    const outcomeTotal = outcomeTotalRows[0];
    const untraceableRow = untraceableRows[0];
    const outcomeByForm = new Map(outcomeRows.map((r) => [r.campaign_id ?? '', r]));

    const campaignIds = perForm.map((r) => r.campaignId);
    const orderCounts = new Map<string, number>();
    if (campaignIds.length > 0) {
      // Same definition as "Later ordered": submitted (not auto-created), not deleted.
      const oConds: SQL[] = [
        inArray(schema.orders.campaignId, campaignIds),
        eq(schema.orders.orderSource, 'edge-form'),
        isNull(schema.orders.deletedAt),
        isNull(schema.orders.captureSource),
      ];
      if (input.startDate) oConds.push(gte(schema.orders.createdAt, nigeriaDayStart(input.startDate)));
      if (input.endDate) oConds.push(lte(schema.orders.createdAt, nigeriaDayEnd(input.endDate)));
      const rows = await this.db
        .select({ campaignId: schema.orders.campaignId, count: sql<number>`count(*)::int` })
        .from(schema.orders)
        .where(and(...oConds))
        .groupBy(schema.orders.campaignId);
      for (const r of rows) if (r.campaignId) orderCounts.set(r.campaignId, r.count);
    }

    const byOutcome = Object.fromEntries(totals.map((t) => [t.outcome, t.count])) as Record<string, number>;
    return {
      totals: {
        browserBlocked: byOutcome['BROWSER_BLOCKED'] ?? 0,
        formBlocked: byOutcome['FORM_BLOCKED'] ?? 0,
        serverRejected: byOutcome['SERVER_REJECTED'] ?? 0,
        total: totals.reduce((n, t) => n + t.count, 0),
      },
      // Customers (sessions) who hit at least one failure, and what they did next.
      outcomes: {
        customers: outcomeTotal?.sessions ?? 0,
        ordered: outcomeTotal?.ordered ?? 0,
        autoOrder: outcomeTotal?.auto_order ?? 0,
        cartOrder: outcomeTotal?.cart_order ?? 0,
        abandoned: outcomeTotal?.abandoned ?? 0,
        untraceableFailures: untraceableRow?.count ?? 0,
      },
      forms: perForm.map((r) => {
        const o = outcomeByForm.get(r.campaignId);
        return {
          ...r,
          orders: orderCounts.get(r.campaignId) ?? 0,
          customers: o?.sessions ?? 0,
          laterOrdered: o?.ordered ?? 0,
          autoOrder: o?.auto_order ?? 0,
          becameCartOrder: o?.cart_order ?? 0,
          abandoned: o?.abandoned ?? 0,
        };
      }),
      topReasons,
    };
  }

  /**
   * Form Analytics ingestion — record one form-landing telemetry row.
   *
   * Called (fire-and-forget) by the edge worker's /track-view beacon on form load.
   * NON-temporal telemetry: a bare insert (no withActor) is intentional — this is
   * not an auditable business write and must stay off the intake hot path's cost
   * profile. media_buyer_id / branch_id are resolved from the campaign so reporting
   * can scope without a join.
   *
   * NEVER throws: any failure (bad campaignId, DB down) is swallowed and logged at
   * debug. This method is called adjacent to the frozen intake surface; it must not
   * be able to surface an error to the worker.
   */
  async recordFormView(input: {
    sessionId: string;
    campaignId: string;
    mediaBuyerId?: string | null;
    deploymentType?: string | null;
    referrer?: string | null;
    hostDomain?: string | null;
    userAgent?: string | null;
    country?: string | null;
  }): Promise<void> {
    try {
      // Authoritative branch/MB from the campaign (client-supplied values are hints
      // only and never trusted for scoping).
      const [campaign] = await this.db
        .select({ mediaBuyerId: schema.campaigns.mediaBuyerId, branchId: schema.campaigns.branchId })
        .from(schema.campaigns)
        .where(eq(schema.campaigns.id, input.campaignId))
        .limit(1);
      if (!campaign) return; // unknown campaign — drop silently

      await this.db.insert(schema.campaignViews).values({
        id: uuidv7(),
        campaignId: input.campaignId,
        mediaBuyerId: campaign.mediaBuyerId ?? null,
        branchId: campaign.branchId ?? null,
        sessionId: input.sessionId,
        dwellMs: null,
        deploymentType: input.deploymentType ?? null,
        referrer: input.referrer ?? null,
        hostDomain: normaliseHostDomain(input.hostDomain),
        userAgent: input.userAgent ?? null,
        country: input.country ?? null,
      });

      // Live Analytics page ping (best-effort; safeEmit swallows any failure).
      this.events.emitFormView({
        campaignId: input.campaignId,
        mediaBuyerId: campaign.mediaBuyerId ?? null,
        branchId: campaign.branchId ?? null,
      });
    } catch (err) {
      this.logger.debug(`recordFormView swallowed error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Form Analytics ingestion — enrich a view row with dwell time on leave.
   *
   * Called (fire-and-forget) by the leave-beacon (visibilitychange/pagehide).
   * Updates the open landing row for this session (dwell_ms IS NULL). If the
   * landing beacon was lost, this no-ops — dwell is best-effort. NEVER throws.
   */
  async recordFormDwell(sessionId: string, dwellMs: number): Promise<void> {
    try {
      // Stamp ONLY the latest open (dwell_ms IS NULL) landing row for this session.
      // A refresh creates multiple rows with the same session_id; updating all of them
      // would multiply this one visit's dwell into AVG(dwell_ms). Target the newest by id
      // (uuidv7 is time-ordered) so exactly one row is enriched.
      const [latest] = await this.db
        .select({ id: schema.campaignViews.id })
        .from(schema.campaignViews)
        .where(and(eq(schema.campaignViews.sessionId, sessionId), isNull(schema.campaignViews.dwellMs)))
        .orderBy(desc(schema.campaignViews.id))
        .limit(1);
      if (!latest) return;
      await this.db
        .update(schema.campaignViews)
        .set({ dwellMs, updatedAt: new Date() })
        .where(eq(schema.campaignViews.id, latest.id));
    } catch (err) {
      this.logger.debug(`recordFormDwell swallowed error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Form Analytics reporting — landings, dwell, funnel, conversion, trend, top forms.
   *
   * Reuses the exact scoping model of getPerformanceMetrics: a concrete
   * `mediaBuyerId` scopes to one buyer (MB sees own); `supervisorScope.mediaBuyerIds`
   * scopes to a team (supervisor); otherwise `branchId` / `effectiveBranchIds` scope
   * branch-wide (HoM / admin). campaign_views carries media_buyer_id + branch_id so
   * it scopes the same way as orders without a join.
   *
   * Attribution is a READ-TIME join on session_id (views ↔ orders / carts) — no
   * write-back into the intake path.
   */
  async getFormAnalytics(
    mediaBuyerId: string | undefined,
    startDate: string | undefined,
    endDate: string | undefined,
    branchId: string | null | undefined,
    supervisorScope: OrdersAggregateSupervisorScope | undefined,
    effectiveBranchIds: string[] | null | undefined,
    /** When set, narrows EVERY query to a single campaign (per-form detail page). */
    opts?: {
      campaignId?: string;
      /** Per-form detail only: one page of the visitor list. */
      visitors?: { outcome?: FormVisitorOutcome; page?: number };
    },
  ) {
    const periodStart = startDate ? nigeriaDayStart(startDate) : null;
    const periodEnd = endDate ? nigeriaDayEnd(endDate) : null;
    const campaignId = opts?.campaignId;

    // Trend granularity: a single-day range (start === end) buckets the views
    // time-series by HOUR so the chart spreads across the day; any wider range
    // stays daily. Bucketed in Africa/Lagos so hour/day boundaries match the WAT
    // business day the rest of the analytics uses.
    const trendUnit: 'hour' | 'day' =
      startDate && endDate && startDate === endDate ? 'hour' : 'day';
    const trendBucket = (col: SQL | AnyColumn) =>
      trendUnit === 'hour'
        ? sql`date_trunc('hour', ${col} AT TIME ZONE 'Africa/Lagos')`
        : sql`date_trunc('day', ${col} AT TIME ZONE 'Africa/Lagos')`;
    const trendTrunc = trendBucket(schema.campaignViews.viewedAt);

    // ── Scope builders, one per table, mirroring getPerformanceMetrics ──
    // Views scope (media_buyer_id / branch_id live on campaign_views directly).
    const viewConditions: Parameters<typeof and>[0][] = [];
    if (mediaBuyerId) {
      viewConditions.push(eq(schema.campaignViews.mediaBuyerId, mediaBuyerId));
    } else if (supervisorScope?.mediaBuyerIds?.length) {
      viewConditions.push(inArray(schema.campaignViews.mediaBuyerId, supervisorScope.mediaBuyerIds));
    } else {
      const bCond = branchScopeCondition(schema.campaignViews.branchId, branchId, effectiveBranchIds);
      if (bCond) viewConditions.push(bCond);
    }
    // Per-form detail: narrow to one campaign ON TOP of the role scope (so a user
    // can only drill into a form the scope already permits).
    if (campaignId) viewConditions.push(eq(schema.campaignViews.campaignId, campaignId));
    if (periodStart) viewConditions.push(gte(schema.campaignViews.viewedAt, periodStart));
    if (periodEnd) viewConditions.push(lte(schema.campaignViews.viewedAt, periodEnd));
    const viewWhere = viewConditions.length ? and(...viewConditions) : undefined;

    // Days older than 30 days live in campaign_view_daily (one row per form per
    // Lagos day, 0373) instead of raw campaign_views. A day is in one or the
    // other, never both, so every figure below = raw part + daily part.
    const daily = schema.campaignViewDaily;
    const dailyConditions: Parameters<typeof and>[0][] = [];
    if (mediaBuyerId) {
      dailyConditions.push(eq(daily.mediaBuyerId, mediaBuyerId));
    } else if (supervisorScope?.mediaBuyerIds?.length) {
      dailyConditions.push(inArray(daily.mediaBuyerId, supervisorScope.mediaBuyerIds));
    } else {
      const bCond = branchScopeCondition(daily.branchId, branchId, effectiveBranchIds);
      if (bCond) dailyConditions.push(bCond);
    }
    if (campaignId) dailyConditions.push(eq(daily.campaignId, campaignId));
    if (startDate) dailyConditions.push(gte(daily.day, startDate));
    if (endDate) dailyConditions.push(lte(daily.day, endDate));
    const dailyWhere = dailyConditions.length ? and(...dailyConditions) : undefined;
    const dailyBucket = sql<string>`to_char(${daily.day}::timestamp, 'YYYY-MM-DD"T"HH24:MI:SS')`;

    // Orders scope (marketing branch column — Form Analytics is a marketing surface).
    const orderConditions: Parameters<typeof and>[0][] = [sql`${schema.orders.status} != 'DELETED'`];
    if (mediaBuyerId) {
      orderConditions.push(eq(schema.orders.mediaBuyerId, mediaBuyerId));
    } else if (supervisorScope?.mediaBuyerIds?.length) {
      orderConditions.push(inArray(schema.orders.mediaBuyerId, supervisorScope.mediaBuyerIds));
    } else {
      const bCond = branchScopeCondition(schema.orders.branchId, branchId, effectiveBranchIds);
      if (bCond) orderConditions.push(bCond);
    }
    if (campaignId) orderConditions.push(eq(schema.orders.campaignId, campaignId));
    if (periodStart) orderConditions.push(gte(schema.orders.createdAt, periodStart));
    if (periodEnd) orderConditions.push(lte(schema.orders.createdAt, periodEnd));
    const orderWhere = and(...orderConditions);

    // Carts scope (cart_abandonments carries media_buyer_id; branch via campaign — but
    // media_buyer_id + branch parity holds, so scope by media_buyer_id / campaign branch).
    const cartConditions: Parameters<typeof and>[0][] = [];
    if (mediaBuyerId) {
      cartConditions.push(eq(schema.cartAbandonments.mediaBuyerId, mediaBuyerId));
    } else if (supervisorScope?.mediaBuyerIds?.length) {
      cartConditions.push(inArray(schema.cartAbandonments.mediaBuyerId, supervisorScope.mediaBuyerIds));
    }
    // For branch-wide (HoM/admin) with no MB filter, restrict carts to the branch's
    // campaigns so a company switch stays isolated.
    if (!mediaBuyerId && !supervisorScope?.mediaBuyerIds?.length) {
      const branchCampaignIds = await this.getBranchCampaignIds(branchId, effectiveBranchIds);
      if (branchCampaignIds) {
        cartConditions.push(
          branchCampaignIds.length
            ? inArray(schema.cartAbandonments.campaignId, branchCampaignIds)
            : sql`false`,
        );
      }
    }
    if (campaignId) cartConditions.push(eq(schema.cartAbandonments.campaignId, campaignId));
    if (periodStart) cartConditions.push(gte(schema.cartAbandonments.createdAt, periodStart));
    if (periodEnd) cartConditions.push(lte(schema.cartAbandonments.createdAt, periodEnd));
    const cartWhere = cartConditions.length ? and(...cartConditions) : undefined;

    // The set of session_ids from tracked views in scope. The funnel's cart/order/
    // confirmed/delivered stages restrict to this set so they're a true subset of
    // Form views (attributed funnel) — otherwise historical orders with no view
    // swamp the funnel and conversion exceeds 100%.
    const scopedViewSessionIds = this.db
      .select({ sessionId: schema.campaignViews.sessionId })
      .from(schema.campaignViews)
      .where(viewWhere);

    // ── Aggregates (all independent → Promise.all) ──
    const [
      landingRow,
      funnelStartedRow,
      funnelOrderedRow,
      rawTrendRows,
      matchedOrdersRow,
      totalOrdersRow,
      rawFormRows,
      perCampaignMatchedRows,
      dailyTotalsRow,
      dailyTrendRows,
      dailyFormRows,
    ] = await Promise.all([
      // Landings + dwell.
      this.db
        .select({
          rawLandings: count(),
          uniqueLandings: sql<number>`COUNT(DISTINCT ${schema.campaignViews.sessionId})`,
          dwellSumMs: sql<number>`COALESCE(SUM(${schema.campaignViews.dwellMs}), 0)`,
          dwellCount: sql<number>`COUNT(${schema.campaignViews.dwellMs})`,
        })
        .from(schema.campaignViews)
        .where(viewWhere),
      // Started cart = distinct tracked-view sessions that reached cart_abandonments.
      // ATTRIBUTED funnel: only carts whose session_id matches a scoped tracked view
      // count, so every stage is a true subset of Form views (never inverts, and
      // conversion stays ≤100%). Historical carts with no tracked view are excluded.
      this.db
        .select({ startedCart: sql<number>`COUNT(DISTINCT ${schema.cartAbandonments.sessionId})` })
        .from(schema.cartAbandonments)
        .where(and(cartWhere, inArray(schema.cartAbandonments.sessionId, scopedViewSessionIds))),
      // Ordered + Confirmed(or beyond) + Delivered — ATTRIBUTED: only orders whose
      // session_id matches a scoped tracked view. This is what makes the funnel honest:
      // without it, thousands of pre-tracking historical orders swamp a handful of
      // views and conversion blows past 100%. Confirmed mirrors the confirmation-rate
      // status set (CONFIRMED..REMITTED).
      this.db
        .select({
          ordered: count(),
          confirmed: sql<number>`COUNT(*) FILTER (WHERE ${schema.orders.status} IN ('CONFIRMED','AGENT_ASSIGNED','DISPATCHED','IN_TRANSIT','DELIVERED','PARTIALLY_DELIVERED','RETURNED','RESTOCKED','WRITTEN_OFF','REMITTED'))`,
          delivered: sql<number>`COUNT(*) FILTER (WHERE ${schema.orders.status} IN ('DELIVERED','REMITTED'))`,
        })
        .from(schema.orders)
        .where(and(orderWhere, isNotNull(schema.orders.sessionId), inArray(schema.orders.sessionId, scopedViewSessionIds))),
      // Views trend (raw + unique) — bucketed by hour for a single-day range,
      // else by day. `bucket` carries the full local timestamp so the client can
      // format it as an hour ("9 AM") or a date ("6 Aug") per `trendUnit`.
      this.db
        .select({
          day: sql<string>`to_char(${trendTrunc}, 'YYYY-MM-DD"T"HH24:MI:SS')`,
          viewsRaw: count(),
          viewsUnique: sql<number>`COUNT(DISTINCT ${schema.campaignViews.sessionId})`,
        })
        .from(schema.campaignViews)
        .where(viewWhere)
        .groupBy(trendTrunc)
        .orderBy(trendTrunc),
      // Attribution coverage numerator: orders whose session_id matches a view IN THE
      // SAME SCOPE. The matched set is restricted to session_ids from the scoped view
      // query (viewWhere) — never all campaign_views globally — so an order can't be
      // counted as matched against a view in another branch/company.
      this.db
        .select({ matched: count() })
        .from(schema.orders)
        .where(
          and(
            orderWhere,
            isNotNull(schema.orders.sessionId),
            inArray(
              schema.orders.sessionId,
              this.db
                .select({ sessionId: schema.campaignViews.sessionId })
                .from(schema.campaignViews)
                .where(viewWhere),
            ),
          ),
        ),
      // Attribution coverage denominator: total orders in scope.
      this.db.select({ total: count() }).from(schema.orders).where(orderWhere),
      // Per-form rows for the clickable forms table: unique views + avg dwell per
      // campaign. Conversion is joined in below from a matched-orders-per-campaign map.
      this.db
        .select({
          campaignId: schema.campaignViews.campaignId,
          name: sql<string | null>`MAX(${schema.campaigns.name})`,
          mediaBuyerName: sql<string | null>`MAX(${schema.users.name})`,
          views: sql<number>`COUNT(DISTINCT ${schema.campaignViews.sessionId})`,
          rawViews: count(),
          dwellSumMs: sql<number>`COALESCE(SUM(${schema.campaignViews.dwellMs}), 0)`,
          dwellCount: sql<number>`COUNT(${schema.campaignViews.dwellMs})`,
        })
        .from(schema.campaignViews)
        .leftJoin(schema.campaigns, eq(schema.campaigns.id, schema.campaignViews.campaignId))
        .leftJoin(schema.users, eq(schema.users.id, schema.campaigns.mediaBuyerId))
        .where(viewWhere)
        .groupBy(schema.campaignViews.campaignId)
        .orderBy(sql`COUNT(DISTINCT ${schema.campaignViews.sessionId}) DESC`),
      // Matched orders per campaign (scoped view sessions) — the conversion numerator
      // per form. Keyed by campaign_id for the join below.
      this.db
        .select({
          campaignId: schema.orders.campaignId,
          matched: count(),
        })
        .from(schema.orders)
        .where(
          and(
            orderWhere,
            isNotNull(schema.orders.sessionId),
            inArray(
              schema.orders.sessionId,
              this.db
                .select({ sessionId: schema.campaignViews.sessionId })
                .from(schema.campaignViews)
                .where(viewWhere),
            ),
          ),
        )
        .groupBy(schema.orders.campaignId),
      // Daily summaries (days older than 30 days): totals, trend, per form.
      this.db
        .select({
          views: sql<number>`COALESCE(SUM(${daily.views}), 0)`,
          visitors: sql<number>`COALESCE(SUM(${daily.visitors}), 0)`,
          dwellSumMs: sql<number>`COALESCE(SUM(${daily.dwellSumMs}), 0)`,
          dwellCount: sql<number>`COALESCE(SUM(${daily.dwellCount}), 0)`,
          startedCart: sql<number>`COALESCE(SUM(${daily.startedCart}), 0)`,
          ordered: sql<number>`COALESCE(SUM(${daily.ordered}), 0)`,
          confirmed: sql<number>`COALESCE(SUM(${daily.confirmed}), 0)`,
          delivered: sql<number>`COALESCE(SUM(${daily.delivered}), 0)`,
        })
        .from(daily)
        .where(dailyWhere),
      this.db
        .select({
          day: dailyBucket,
          viewsRaw: sql<number>`SUM(${daily.views})`,
          viewsUnique: sql<number>`SUM(${daily.visitors})`,
          startedCart: sql<number>`SUM(${daily.startedCart})`,
          ordered: sql<number>`SUM(${daily.ordered})`,
        })
        .from(daily)
        .where(dailyWhere)
        .groupBy(daily.day),
      this.db
        .select({
          campaignId: daily.campaignId,
          name: sql<string | null>`MAX(${schema.campaigns.name})`,
          mediaBuyerName: sql<string | null>`MAX(${schema.users.name})`,
          views: sql<number>`SUM(${daily.visitors})`,
          rawViews: sql<number>`SUM(${daily.views})`,
          dwellSumMs: sql<number>`SUM(${daily.dwellSumMs})`,
          dwellCount: sql<number>`SUM(${daily.dwellCount})`,
          ordered: sql<number>`SUM(${daily.ordered})`,
        })
        .from(daily)
        .leftJoin(schema.campaigns, eq(schema.campaigns.id, daily.campaignId))
        .leftJoin(schema.users, eq(schema.users.id, schema.campaigns.mediaBuyerId))
        .where(dailyWhere)
        .groupBy(daily.campaignId),
    ]);

    // ── Merge raw + daily summaries ──
    const dailyTotals = dailyTotalsRow[0];
    const trendMap = new Map<string, { day: string; viewsRaw: number; viewsUnique: number }>();
    for (const r of [...rawTrendRows, ...dailyTrendRows]) {
      const cur = trendMap.get(r.day) ?? { day: r.day, viewsRaw: 0, viewsUnique: 0 };
      cur.viewsRaw += Number(r.viewsRaw);
      cur.viewsUnique += Number(r.viewsUnique);
      trendMap.set(r.day, cur);
    }
    const trendRows = [...trendMap.values()];
    const formMap = new Map<
      string,
      { campaignId: string; name: string | null; mediaBuyerName: string | null; views: number; rawViews: number; dwellSumMs: number; dwellCount: number }
    >();
    for (const r of [...rawFormRows, ...dailyFormRows]) {
      const cur = formMap.get(r.campaignId) ?? {
        campaignId: r.campaignId, name: r.name, mediaBuyerName: r.mediaBuyerName,
        views: 0, rawViews: 0, dwellSumMs: 0, dwellCount: 0,
      };
      cur.name = cur.name ?? r.name;
      cur.mediaBuyerName = cur.mediaBuyerName ?? r.mediaBuyerName;
      cur.views += Number(r.views);
      cur.rawViews += Number(r.rawViews);
      cur.dwellSumMs += Number(r.dwellSumMs);
      cur.dwellCount += Number(r.dwellCount);
      formMap.set(r.campaignId, cur);
    }
    const formRows = [...formMap.values()]
      .map((r) => ({ ...r, avgDwellMs: r.dwellCount > 0 ? r.dwellSumMs / r.dwellCount : null }))
      .sort((x, y) => y.views - x.views);
    const topFormRows = formRows.slice(0, 25).map((r) => ({ ...r, landings: r.views }));

    // Per-form detail extras: carts + orders per trend bucket (same attributed
    // definitions as the funnel, so the buckets add up to the funnel bars), and
    // one page of the visitor list. Run only on the drill-in page.
    const [cartTrendRows, orderTrendRows, visitors] = campaignId
      ? await Promise.all([
          this.db
            .select({
              day: sql<string>`to_char(${trendBucket(schema.cartAbandonments.createdAt)}, 'YYYY-MM-DD"T"HH24:MI:SS')`,
              n: sql<number>`COUNT(DISTINCT ${schema.cartAbandonments.sessionId})`,
            })
            .from(schema.cartAbandonments)
            .where(and(cartWhere, inArray(schema.cartAbandonments.sessionId, scopedViewSessionIds)))
            .groupBy(trendBucket(schema.cartAbandonments.createdAt)),
          this.db
            .select({
              day: sql<string>`to_char(${trendBucket(schema.orders.createdAt)}, 'YYYY-MM-DD"T"HH24:MI:SS')`,
              n: count(),
            })
            .from(schema.orders)
            .where(and(orderWhere, isNotNull(schema.orders.sessionId), inArray(schema.orders.sessionId, scopedViewSessionIds)))
            .groupBy(trendBucket(schema.orders.createdAt)),
          this.getFormVisitors(campaignId, viewWhere, opts?.visitors, { start: periodStart, end: periodEnd }),
        ])
      : [[], [], null] as const;
    const cartsByBucket = new Map(cartTrendRows.map((r) => [r.day, Number(r.n)]));
    const ordersByBucket = new Map(orderTrendRows.map((r) => [r.day, Number(r.n)]));
    if (campaignId) {
      for (const r of dailyTrendRows) {
        if (Number(r.startedCart)) cartsByBucket.set(r.day, (cartsByBucket.get(r.day) ?? 0) + Number(r.startedCart));
        if (Number(r.ordered)) ordersByBucket.set(r.day, (ordersByBucket.get(r.day) ?? 0) + Number(r.ordered));
      }
    }
    // A bucket with carts/orders but no view (e.g. an order a minute past the last
    // view's hour) still needs a point on the chart.
    const extraBuckets = [...new Set([...cartsByBucket.keys(), ...ordersByBucket.keys()])]
      .filter((day) => !trendRows.some((r) => r.day === day))
      .map((day) => ({ day, viewsRaw: 0, viewsUnique: 0 }));
    const trendAll = [...trendRows, ...extraBuckets].sort((x, y) => (x.day < y.day ? -1 : x.day > y.day ? 1 : 0));

    const rawLandings = Number(landingRow[0]?.rawLandings ?? 0) + Number(dailyTotals?.views ?? 0);
    const uniqueLandings = Number(landingRow[0]?.uniqueLandings ?? 0) + Number(dailyTotals?.visitors ?? 0);
    const dwellCount = Number(landingRow[0]?.dwellCount ?? 0) + Number(dailyTotals?.dwellCount ?? 0);
    const dwellSumMs = Number(landingRow[0]?.dwellSumMs ?? 0) + Number(dailyTotals?.dwellSumMs ?? 0);
    const avgDwellMs = dwellCount > 0 ? Math.round(dwellSumMs / dwellCount) : null;
    const startedCart = Number(funnelStartedRow[0]?.startedCart ?? 0) + Number(dailyTotals?.startedCart ?? 0);
    const ordered = Number(funnelOrderedRow[0]?.ordered ?? 0) + Number(dailyTotals?.ordered ?? 0);
    const confirmed = Number(funnelOrderedRow[0]?.confirmed ?? 0) + Number(dailyTotals?.confirmed ?? 0);
    const delivered = Number(funnelOrderedRow[0]?.delivered ?? 0) + Number(dailyTotals?.delivered ?? 0);
    const matchedOrders = Number(matchedOrdersRow[0]?.matched ?? 0) + Number(dailyTotals?.ordered ?? 0);
    const totalOrders = Number(totalOrdersRow[0]?.total ?? 0);

    // `ordered` is now attributed (a subset of tracked-view sessions), so this is a
    // real conversion. Clamp at 1.0 defensively — one session could place >1 order.
    const conversionRate = uniqueLandings > 0 ? Math.min(1, ordered / uniqueLandings) : 0;
    const attributionCoverage = totalOrders > 0 ? matchedOrders / totalOrders : 0;

    // Product label per form (single-product forms only; else "Mixed"/null) for
    // the forms table — so you can see which product each form is driving.
    const productNameByCampaign = await this.resolveCampaignProductNames(
      formRows.map((r) => r.campaignId).filter((id): id is string => !!id),
    );

    // Show the owning media buyer's name beside each form ONLY for team-wide
    // viewers (HoM / supervisor / admin). An individual MB scopes to their own
    // `mediaBuyerId`, so every form is theirs and the name is noise.
    const showMediaBuyer = !mediaBuyerId;

    return {
      statStrip: {
        rawLandings,
        uniqueLandings,
        avgDwellMs,
        conversionRate,
        attributionCoverage,
        /** Orders in scope with no tracked form visit (no browser session, or a session that never logged a view). */
        unlinkedOrders: Math.max(0, totalOrders - matchedOrders),
      },
      funnel: { formViews: uniqueLandings, startedCart, ordered, confirmed, delivered },
      /** 'hour' for a single-day range (chart labels as hours), else 'day'. */
      trendUnit,
      timeSeries: trendAll.map((r) => ({
        date: r.day,
        viewsRaw: Number(r.viewsRaw),
        viewsUnique: Number(r.viewsUnique),
        ...(campaignId
          ? { startedCart: cartsByBucket.get(r.day) ?? 0, ordered: ordersByBucket.get(r.day) ?? 0 }
          : {}),
      })),
      /** Per-form detail only (null on the overview). */
      visitors,
      topForms: topFormRows.map((r) => ({
        campaignId: r.campaignId,
        label: r.name ?? 'Unknown form',
        // Only surface the owning MB for team-wide viewers (HoM / supervisor /
        // admin). An individual MB (mediaBuyerId set) sees only their own forms,
        // so the name would be redundant — null it out.
        mediaBuyerName: showMediaBuyer ? (r.mediaBuyerName ?? null) : null,
        count: Number(r.landings),
      })),
      forms: (() => {
        const matchedByCampaign = new Map<string, number>();
        for (const r of perCampaignMatchedRows) {
          if (r.campaignId) matchedByCampaign.set(r.campaignId, Number(r.matched));
        }
        for (const r of dailyFormRows) {
          matchedByCampaign.set(r.campaignId, (matchedByCampaign.get(r.campaignId) ?? 0) + Number(r.ordered));
        }
        return formRows.map((r) => {
          const views = Number(r.views);
          const converted = matchedByCampaign.get(r.campaignId) ?? 0;
          return {
            campaignId: r.campaignId,
            label: r.name ?? 'Unknown form',
            mediaBuyerName: showMediaBuyer ? (r.mediaBuyerName ?? null) : null,
            productName: productNameByCampaign.get(r.campaignId) ?? null,
            views,
            rawViews: Number(r.rawViews),
            avgDwellMs: r.avgDwellMs != null ? Math.round(Number(r.avgDwellMs)) : null,
            converted,
            conversionRate: views > 0 ? converted / views : 0,
          };
        });
      })(),
    };
  }

  /**
   * Visitor list for the per-form analytics page: one row per browser session
   * that viewed the form in scope, with when they arrived, how long they stayed
   * and what happened next on THIS form. Outcome precedence: ORDERED (a
   * non-deleted order, same definition as the funnel) > FAILED (a recorded
   * failed submit) > STARTED (a cart, i.e. started typing) > LEFT.
   * No phones or typed values are returned.
   */
  private async getFormVisitors(
    campaignId: string,
    viewWhere: SQL | undefined,
    input?: { outcome?: FormVisitorOutcome; page?: number },
    period?: { start?: Date | null; end?: Date | null },
  ): Promise<FormVisitorsPage> {
    // Same period as the funnel, so "Ordered" here matches the funnel's Ordered.
    const inPeriod = (col: SQL) =>
      sql`${period?.start ? sql`AND ${col} >= ${period.start.toISOString()}::timestamptz` : sql``} ${period?.end ? sql`AND ${col} <= ${period.end.toISOString()}::timestamptz` : sql``}`;
    const page = Math.max(1, Math.floor(input?.page ?? 1));
    const outcomeFilter = input?.outcome ?? null;
    const cte = sql`
      WITH s AS (
        SELECT session_id, min(viewed_at) AS first_at, max(viewed_at) AS last_at, count(*)::int AS views,
               max(dwell_ms) AS dwell_ms, max(country) AS country, max(host_domain) AS host_domain
        FROM campaign_views
        WHERE ${viewWhere ?? sql`TRUE`}
        GROUP BY session_id
      ),
      o AS (
        SELECT DISTINCT ON (session_id) session_id, id, order_number, status::text AS status, created_at
        FROM orders
        WHERE campaign_id = ${campaignId}::uuid AND session_id IS NOT NULL AND status <> 'DELETED' ${inPeriod(sql`created_at`)}
        ORDER BY session_id, created_at
      ),
      ca AS (
        SELECT DISTINCT ON (session_id) session_id, status::text AS status, created_at
        FROM cart_abandonments
        WHERE campaign_id = ${campaignId}::uuid AND session_id IS NOT NULL ${inPeriod(sql`created_at`)}
        ORDER BY session_id, created_at DESC
      ),
      f AS (
        SELECT session_id, count(*)::int AS n,
               (array_agg(coalesce(nullif(reason, ''), outcome) ORDER BY attempted_at DESC))[1] AS last_reason
        FROM form_submit_attempts
        WHERE campaign_id = ${campaignId}::uuid AND session_id IS NOT NULL ${inPeriod(sql`attempted_at`)}
        GROUP BY session_id
      ),
      y AS (
        SELECT s.*, o.id AS order_id, o.order_number, o.status AS order_status, o.created_at AS ordered_at,
               ca.status AS cart_status, ca.created_at AS cart_at,
               coalesce(f.n, 0) AS failed, f.last_reason,
               CASE WHEN o.id IS NOT NULL THEN 'ORDERED'
                    WHEN f.n > 0 THEN 'FAILED'
                    WHEN ca.session_id IS NOT NULL THEN 'STARTED'
                    ELSE 'LEFT' END AS outcome
        FROM s
        LEFT JOIN o ON o.session_id = s.session_id
        LEFT JOIN ca ON ca.session_id = s.session_id
        LEFT JOIN f ON f.session_id = s.session_id
      )`;
    const [rows, counts] = await Promise.all([
      this.db.execute<{
        session_id: string; first_at: Date | string; last_at: Date | string; views: number; dwell_ms: number | null; country: string | null; host_domain: string | null;
        order_id: string | null; order_number: number | null; order_status: string | null; ordered_at: Date | string | null;
        cart_status: string | null; cart_at: Date | string | null; failed: number; last_reason: string | null;
        outcome: FormVisitorOutcome;
      }>(sql`${cte}
        SELECT session_id, first_at, last_at, views, dwell_ms, country, host_domain, order_id, order_number, order_status, ordered_at,
               cart_status, cart_at, failed, last_reason, outcome
        FROM y
        ${outcomeFilter ? sql`WHERE outcome = ${outcomeFilter}` : sql``}
        ORDER BY first_at DESC
        LIMIT ${FORM_VISITORS_PAGE_SIZE} OFFSET ${(page - 1) * FORM_VISITORS_PAGE_SIZE}`),
      this.db.execute<{ outcome: FormVisitorOutcome; n: number }>(sql`${cte}
        SELECT outcome, count(*)::int AS n FROM y GROUP BY outcome`),
    ]);
    const iso = (v: Date | string | null) => (v == null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString());
    const byOutcome: Record<FormVisitorOutcome, number> = { ORDERED: 0, FAILED: 0, STARTED: 0, LEFT: 0 };
    for (const c of counts) byOutcome[c.outcome] = Number(c.n);
    const total = outcomeFilter ? byOutcome[outcomeFilter] : Object.values(byOutcome).reduce((a, b) => a + b, 0);
    return {
      rows: [...rows].map((r) => ({
        sessionId: r.session_id,
        firstAt: iso(r.first_at)!,
        lastAt: iso(r.last_at)!,
        views: Number(r.views),
        dwellMs: r.dwell_ms == null ? null : Number(r.dwell_ms),
        country: r.country,
        hostDomain: r.host_domain,
        outcome: r.outcome,
        orderId: r.order_id,
        orderNumber: r.order_number == null ? null : Number(r.order_number),
        orderStatus: r.order_status,
        orderedAt: iso(r.ordered_at),
        cartStatus: r.cart_status,
        cartAt: iso(r.cart_at),
        failedSubmits: Number(r.failed),
        lastFailure: r.last_reason,
      })),
      byOutcome,
      outcome: outcomeFilter,
      page,
      pageSize: FORM_VISITORS_PAGE_SIZE,
      total,
    };
  }

  /**
   * Resolve the product label shown per form in the analytics forms table.
   * A campaign carries product_ids (jsonb array). Per the CEO decision, we only
   * name the product for SINGLE-product forms; a form advertising more than one
   * product shows "Mixed", and a form with none shows null (rendered as "—").
   */
  private async resolveCampaignProductNames(
    campaignIds: string[],
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (campaignIds.length === 0) return out;

    const rows = await this.db
      .select({ id: schema.campaigns.id, productIds: schema.campaigns.productIds })
      .from(schema.campaigns)
      .where(inArray(schema.campaigns.id, campaignIds));

    // Collect the single product id per single-product campaign; batch-resolve names.
    const singleProductByCampaign = new Map<string, string>();
    const productIdSet = new Set<string>();
    for (const r of rows) {
      const ids = Array.isArray(r.productIds)
        ? (r.productIds as unknown[]).filter((x): x is string => typeof x === 'string')
        : [];
      if (ids.length === 1) {
        const pid = ids[0]!;
        singleProductByCampaign.set(r.id, pid);
        productIdSet.add(pid);
      } else if (ids.length > 1) {
        out.set(r.id, 'Mixed');
      }
      // ids.length === 0 → leave unset (null → "—")
    }

    if (productIdSet.size > 0) {
      const productRows = await this.db
        .select({ id: schema.products.id, name: schema.products.name })
        .from(schema.products)
        .where(inArray(schema.products.id, [...productIdSet]));
      const nameById = new Map(productRows.map((p) => [p.id, p.name]));
      for (const [campaignId, pid] of singleProductByCampaign) {
        const name = nameById.get(pid);
        if (name) out.set(campaignId, name);
      }
    }

    return out;
  }

  async listCampaigns(input: ListCampaignsInput, branchId?: string | null, opts?: { enrichProductIds?: boolean; callerId?: string; effectiveBranchIds?: string[] | null }) {
    const conditions = [];
    if (input.mediaBuyerId) {
      conditions.push(eq(schema.campaigns.mediaBuyerId, input.mediaBuyerId));
    } else if (input.mediaBuyerIds && input.mediaBuyerIds.length > 0) {
      // Supervisor-scoped: any MB in the set (their team + themselves).
      conditions.push(inArray(schema.campaigns.mediaBuyerId, input.mediaBuyerIds));
    }
    if (input.status) {
      conditions.push(eq(schema.campaigns.status, input.status));
    }
    if (input.search) {
      const term = `%${input.search}%`;
      conditions.push(
        or(
          ilike(schema.campaigns.name, term),
          ilike(schema.campaigns.id, term),
          inArray(
            schema.campaigns.mediaBuyerId,
            this.db
              .select({ id: schema.users.id })
              .from(schema.users)
              .where(ilike(schema.users.name, term)),
          ),
        )!,
      );
    }
    const eIds = opts?.effectiveBranchIds;
    if (branchId) {
      // A branch's form list shows forms attributed to it, PLUS "parked" forms
      // (migration 0150): when a media buyer is moved to this branch, their
      // forms from the old branch are DEACTIVATED but still carry the old
      // branch_id. They resurface here — under the owner's new primary branch —
      // so the MB can reactivate them (which re-stamps branch_id; see
      // updateCampaign). The branch_id only moves on reactivation.
      //
      // Also include the caller's own forms regardless of branch — an HoM who
      // created a form in Branch A must still see it when viewing Branch B.
      const branchOr: SQL[] = [
        eq(schema.campaigns.branchId, branchId),
        and(
          eq(schema.campaigns.status, 'DEACTIVATED'),
          ne(schema.campaigns.branchId, branchId),
          inArray(
            schema.campaigns.mediaBuyerId,
            this.db
              .select({ id: schema.users.id })
              .from(schema.users)
              .where(eq(schema.users.primaryBranchId, branchId)),
          ),
        )!,
      ];
      if (opts?.callerId) {
        branchOr.push(eq(schema.campaigns.mediaBuyerId, opts.callerId));
      }
      conditions.push(or(...branchOr)!);
    } else if (eIds && eIds.length > 0) {
      // No specific branch selected but company-group isolation is active.
      // Restrict to campaigns belonging to the group's branches — PLUS the
      // caller's own forms regardless of branch. A form created by a SuperAdmin
      // (or anyone) while a company is selected but no specific branch is picked
      // saves with branch_id=NULL, so it would otherwise vanish from both "All"
      // and "My forms". Mirrors the callerId fallback in the branch path above.
      const bCond = eIds.length === 1
        ? eq(schema.campaigns.branchId, eIds[0]!)
        : inArray(schema.campaigns.branchId, eIds);
      if (opts?.callerId) {
        conditions.push(or(bCond, eq(schema.campaigns.mediaBuyerId, opts.callerId))!);
      } else {
        conditions.push(bCond);
      }
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = (input.page - 1) * input.limit;

    const [campaigns, totalRows] = await Promise.all([
      this.db
        .select()
        .from(schema.campaigns)
        .where(whereClause)
        .orderBy(desc(schema.campaigns.createdAt))
        .limit(input.limit)
        .offset(offset),
      this.db.select({ count: count() }).from(schema.campaigns).where(whereClause),
    ]);

    const mediaBuyerIds = [
      ...new Set(campaigns.map((c) => c.mediaBuyerId).filter(Boolean)),
    ] as string[];
    const enrichProductIds = opts?.enrichProductIds !== false;
    const offerGroupIds = enrichProductIds
      ? ([...new Set(campaigns.map((c) => c.offerGroupId).filter(Boolean))] as string[])
      : [];

    const [mediaBuyerRows, offerGroupItemRows] = await Promise.all([
      mediaBuyerIds.length > 0
        ? this.db
            .select({ id: schema.users.id, name: schema.users.name })
            .from(schema.users)
            .where(inArray(schema.users.id, mediaBuyerIds))
        : Promise.resolve([]),
      offerGroupIds.length > 0
        ? this.db
            .select({
              offerGroupId: schema.offerGroupItems.offerGroupId,
              productId: schema.offerGroupItems.productId,
            })
            .from(schema.offerGroupItems)
            .where(inArray(schema.offerGroupItems.offerGroupId, offerGroupIds))
        : Promise.resolve([]),
    ]);

    const mediaBuyerNames = new Map(mediaBuyerRows.map((u) => [u.id, u.name]));

    // Build offerGroupId → Set<productId> so campaigns using offer groups
    // surface all their products in the product filter.
    const offerGroupProductIds = new Map<string, string[]>();
    for (const row of offerGroupItemRows) {
      const list = offerGroupProductIds.get(row.offerGroupId) ?? [];
      if (!list.includes(row.productId)) list.push(row.productId);
      offerGroupProductIds.set(row.offerGroupId, list);
    }

    return {
      campaigns: campaigns.map((c) => {
        if (!enrichProductIds) {
          return {
            ...c,
            mediaBuyerName: c.mediaBuyerId ? (mediaBuyerNames.get(c.mediaBuyerId) ?? null) : null,
          };
        }
        // Merge productIds from legacy field + offer group items so the
        // product filter on the Forms page finds forms by any product
        // referenced in the offer group (not just the legacy productIds).
        const legacyIds = Array.isArray(c.productIds) ? (c.productIds as string[]) : [];
        const groupIds = c.offerGroupId ? (offerGroupProductIds.get(c.offerGroupId) ?? []) : [];
        const mergedProductIds = [...new Set([...legacyIds, ...groupIds])];
        return {
          ...c,
          productIds: mergedProductIds.length > 0 ? mergedProductIds : c.productIds,
          mediaBuyerName: c.mediaBuyerId ? (mediaBuyerNames.get(c.mediaBuyerId) ?? null) : null,
        };
      }),
      pagination: { page: input.page, limit: input.limit, total: totalRows[0]?.count ?? 0 },
    };
  }
}
