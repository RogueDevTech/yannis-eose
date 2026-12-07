import { Injectable, Inject, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { TRPCError } from '@trpc/server';
import { and, count, desc, eq, gte, ilike, inArray, isNull, lte, ne, notInArray, or, sql, asc, exists } from 'drizzle-orm';
import { offerLabelMatches } from '../common/db/offer-label-match';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { db as schema, SYSTEM_ACTOR_ID, formatOrderCustomerPhoneDisplay, formatOrderNumber } from '@yannis/shared';
import type {
  CreateFollowUpRuleInput,
  UpdateFollowUpRuleInput,
  ListFollowUpOrdersInput,
} from '@yannis/shared';
import { DRIZZLE } from '../database/database.module';
import { withActor } from '../common/db/with-actor';
import { isTransitionAllowed, getAllowedNextStatuses } from './order-state-machine';
import { expandCustomerPhoneSearchDigitRuns } from './orders.service';
import { isAdminLevel } from '../common/authz';
import { hasFinanceAccess } from '../common/utils/strip-finance-fields';
import { branchScopeCondition, closerBranchOrAssignedCondition } from '../common/db/branch-scope-condition';
import { assertEntityInScopeAny } from '../common/db/assert-entity-in-scope';
import { countryScopeCondition } from '../common/db/country-scope-condition';
import { loadFxToNgn } from '../common/db/fx-to-ngn-sql';
import { CacheService } from '../common/cache/cache.service';
import { nigeriaDayStart, nigeriaDayEnd } from '../common/utils/date-range';
import { EventsService } from '../events/events.service';
import type { SessionUser } from '../common/decorators/current-user.decorator';
import { InventoryService } from '../inventory/inventory.service';
import { GeneralLedgerService } from '../finance/general-ledger.service';
import { DuplicateRulesService } from '../settings/duplicate-rules.service';
import { parseOrderNumberSearch } from '../common/utils/parse-order-number';
import { loadCloserServicingBranchResolver } from '../common/db/closer-servicing-branch';
import { randomUUID } from 'node:crypto';
import { Exclusive } from '../common/jobs/run-exclusive';
import { isFollowUpMerged } from '../cart-orders/cart-merge-mode';
import { stockAlreadyHandledByHand, GRADUATION_STOCK_RETRY_FROM } from './graduation-stock-cutoff';

/**
 * Assigning a closer never moves a follow-up order backwards (same rule as
 * calls, CLAUDE.md 2026-11-11): only an order CS has not confirmed yet goes to
 * CS_ASSIGNED; from CONFIRMED on it keeps its status. Prod: a reassignment set a
 * retracked delivery (CONFIRMED) back to CS_ASSIGNED while its copy stayed
 * CONFIRMED. After 0372 the follow-up row IS the sale, so it would un-deliver it.
 */
const ASSIGN_STATUS = sql`CASE WHEN ${schema.followUpOrders.status} IN ('UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED') THEN 'CS_ASSIGNED' ELSE ${schema.followUpOrders.status} END`;

/** Valid values for the order_timeline_events.event_type enum.
 *  Follow-up order timeline uses plain text — filter before copying to orders. */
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

const MAX_PER_RULE = 10_000;
const SYNC_PROGRESS_KEY = 'cache:followup:sync_progress';
const SYNC_PROGRESS_TTL = 300; // 5 minutes

@Injectable()
export class FollowUpConfigService implements OnApplicationBootstrap {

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
  private readonly logger = new Logger(FollowUpConfigService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>,
    private readonly cache: CacheService,
    private readonly events: EventsService,
    private readonly inventoryService: InventoryService,
    private readonly generalLedger: GeneralLedgerService,
    private readonly duplicateRules: DuplicateRulesService,
  ) {}

  async onApplicationBootstrap() {
    // One-time: cancel all pending retrack permission requests — Finance now
    // has direct retrack access (CEO directive 2026-07-21).
    withActor(this.db, { id: SYSTEM_ACTOR_ID }, (tx) => tx.execute(sql`
      UPDATE permission_requests
      SET status = 'REJECTED', updated_at = NOW()
      WHERE type = 'ORDER_STATUS_RETRACK' AND status = 'PENDING'
    `)).then((res) => {
      const count = (res as unknown as { count?: number }).count ?? 0;
      if (count > 0) this.logger.log(`Cancelled ${count} pending retrack permission requests (Finance now has direct access)`);
    }).catch(() => {});

    setTimeout(() => {
      this.backfillFollowUpMbAttribution()
        .then(() => this.retryFailedGraduations())
        .then(() => this.runSync('cron'))
        .catch((err) =>
          this.logger.error(`Boot sync failed: ${err instanceof Error ? err.message : err}`),
        );
    }, 45_000);
  }

  /**
   * Backfill mediaBuyerId + campaignId on graduated follow-up orders that were
   * inserted with NULL (old code stripped MB for stale-order follow-ups).
   * Pulls from the source order via followUpSourceOrderId.
   */
  private async backfillFollowUpMbAttribution() {
    const result = await this.db.execute(sql`
      UPDATE orders o
      SET media_buyer_id = src.media_buyer_id,
          campaign_id    = src.campaign_id
      FROM orders src
      WHERE o.is_follow_up = true
        AND o.media_buyer_id IS NULL
        AND o.follow_up_source_order_id IS NOT NULL
        AND src.id = o.follow_up_source_order_id
        AND src.media_buyer_id IS NOT NULL
    `);
    const count = (result as any)?.count ?? (result as any)?.length ?? 0;
    if (count > 0) {
      this.logger.log(`Backfilled MB attribution on ${count} graduated follow-up orders`);
    }
  }

  // ── Cron ───────────────────────────────────────────────────────────

  @Cron('0 0 */2 * * *', { timeZone: 'Africa/Lagos' })
  @Exclusive('follow-up-sync')
  async handleMidnightSync() {
    try {
      const result = await this.runSync('cron');
      this.logger.log(`Follow-up sync complete: ${result.totalPulled} orders pulled`);
    } catch (err) {
      this.logger.error(`Midnight sync failed: ${err instanceof Error ? err.message : err}`);
    }
  }

  // Hourly cron removed — midnight + boot + manual sync is sufficient.

  /** Returns branches with an active CS department — for follow-up config dropdowns. */
  async listActiveCsBranches(effectiveBranchIds?: string[] | null): Promise<Array<{ id: string; name: string }>> {
    const conditions = [
      eq(schema.branchDepartments.department, 'CS'),
      eq(schema.branchDepartments.status, 'ACTIVE'),
      eq(schema.branches.status, 'ACTIVE'),
      sql`(${schema.branches.groupId} IS NULL OR ${schema.branches.groupId} IN (SELECT id FROM branch_groups WHERE status = 'ACTIVE'))`,
    ];

    // Company-group isolation: only return branches within the active group
    const bCond = branchScopeCondition(schema.branches.id, null, effectiveBranchIds);
    if (bCond) conditions.push(bCond);

    return this.db
      .select({ id: schema.branches.id, name: schema.branches.name })
      .from(schema.branchDepartments)
      .innerJoin(schema.branches, eq(schema.branches.id, schema.branchDepartments.branchId))
      .where(and(...conditions));
  }

  /**
   * Returns branch IDs that have an active CS department — used for follow-up
   * distribution.
   *
   * `withinBranchId` confines the result to that branch's company. Round-robin
   * distribution MUST pass it: without a company filter this returned every
   * active CS branch org-wide, so a rule with no explicit target dealt one
   * company's orders out to another company's closers.
   */
  private async getActiveCsBranchIds(withinBranchId?: string | null): Promise<string[]> {
    const rows = await this.db
      .select({ branchId: schema.branchDepartments.branchId })
      .from(schema.branchDepartments)
      .innerJoin(schema.branches, eq(schema.branches.id, schema.branchDepartments.branchId))
      .where(and(
        eq(schema.branchDepartments.department, 'CS'),
        eq(schema.branchDepartments.status, 'ACTIVE'),
        eq(schema.branches.status, 'ACTIVE'),
        sql`(${schema.branches.groupId} IS NULL OR ${schema.branches.groupId} IN (SELECT id FROM branch_groups WHERE status = 'ACTIVE'))`,
        ...(withinBranchId
          ? [sql`${schema.branches.groupId} IS NOT DISTINCT FROM (SELECT group_id FROM branches WHERE id = ${withinBranchId}::uuid)`]
          : []),
      ));
    return rows.map((r) => r.branchId);
  }

  // ── Rule CRUD ──────────────────────────────────────────────────────

  async listRules(enabledOnly?: boolean, effectiveBranchIds?: string[] | null) {
    // Always exclude CART_ABANDONMENT rules — cart orders have their own pipeline.
    const conditions = [ne(schema.followUpRules.sourceStatus, 'CART_ABANDONMENT')];
    if (enabledOnly) conditions.push(eq(schema.followUpRules.enabled, true));
    let rules = await this.db
      .select()
      .from(schema.followUpRules)
      .where(and(...conditions))
      .orderBy(desc(schema.followUpRules.priority), asc(schema.followUpRules.createdAt));

    // When group-scoped, only show rules that target/source branches in the active group
    // (or rules with no branch constraint — "All branches").
    if (effectiveBranchIds && effectiveBranchIds.length > 0) {
      const branchSet = new Set(effectiveBranchIds);
      rules = rules.filter((r) => {
        const sourceOk = !r.sourceBranchId || branchSet.has(r.sourceBranchId);
        const targetOk = !r.targetBranchId || branchSet.has(r.targetBranchId);
        return sourceOk && targetOk;
      });
    }

    // Enrich with target names
    const branchIds = rules.map((r) => r.targetBranchId).filter(Boolean) as string[];
    const groupIds = rules.map((r) => r.targetGroupId).filter(Boolean) as string[];
    const sourceBranchIds = rules.map((r) => r.sourceBranchId).filter(Boolean) as string[];
    const allBranchIds = [...new Set([...branchIds, ...sourceBranchIds])];

    const [branchRows, groupRows] = await Promise.all([
      allBranchIds.length > 0
        ? this.db.select({ id: schema.branches.id, name: schema.branches.name }).from(schema.branches).where(inArray(schema.branches.id, allBranchIds))
        : Promise.resolve([]),
      groupIds.length > 0
        ? this.db.select({ id: schema.followUpGroups.id, name: schema.followUpGroups.name }).from(schema.followUpGroups).where(inArray(schema.followUpGroups.id, groupIds))
        : Promise.resolve([]),
    ]);

    const branchMap = new Map(branchRows.map((b) => [b.id, b.name]));
    const groupMap = new Map(groupRows.map((g) => [g.id, g.name]));

    return rules.map((r) => ({
      ...r,
      targetBranchName: r.targetBranchId ? (branchMap.get(r.targetBranchId) ?? null) : null,
      targetGroupName: r.targetGroupId ? (groupMap.get(r.targetGroupId) ?? null) : null,
      sourceBranchName: r.sourceBranchId ? (branchMap.get(r.sourceBranchId) ?? null) : null,
    }));
  }

  async createRule(actor: SessionUser, input: CreateFollowUpRuleInput) {
    return withActor(this.db, actor, async (tx) => {
      const [rule] = await tx
        .insert(schema.followUpRules)
        .values({
          name: input.name,
          sourceStatus: input.sourceStatus,
          ageThresholdDays: input.ageThresholdDays,
          ageThresholdHours: input.ageThresholdHours ?? null,
          maxAgeDays: input.maxAgeDays ?? null,
          ageRelativeTo: input.ageRelativeTo ?? 'STATUS_TIMESTAMP',
          sourceBranchId: input.sourceBranchId ?? null,
          targetBranchId: input.targetBranchId ?? null,
          targetGroupId: input.targetGroupId ?? null,
          teamId: input.teamId ?? null,
          currencyCode: input.currencyCode ?? null,
          priority: input.priority ?? 0,
          enabled: input.enabled ?? true,
          freezeOriginal: input.freezeOriginal ?? true,
        })
        .returning();
      return rule;
    });
  }

  async updateRule(actor: SessionUser, input: UpdateFollowUpRuleInput) {
    const [existing] = await this.db
      .select()
      .from(schema.followUpRules)
      .where(eq(schema.followUpRules.id, input.ruleId))
      .limit(1);
    if (!existing) throw new TRPCError({ code: 'NOT_FOUND', message: 'Rule not found' });

    return withActor(this.db, actor, async (tx) => {
      const set: Record<string, unknown> = {};
      if (input.name !== undefined) set.name = input.name;
      if (input.sourceStatus !== undefined) set.sourceStatus = input.sourceStatus;
      if (input.ageThresholdDays !== undefined) set.ageThresholdDays = input.ageThresholdDays;
      if (input.ageThresholdHours !== undefined) set.ageThresholdHours = input.ageThresholdHours;
      if (input.maxAgeDays !== undefined) set.maxAgeDays = input.maxAgeDays;
      if (input.ageRelativeTo !== undefined) set.ageRelativeTo = input.ageRelativeTo;
      if (input.sourceBranchId !== undefined) set.sourceBranchId = input.sourceBranchId;
      if (input.targetBranchId !== undefined) set.targetBranchId = input.targetBranchId;
      if (input.targetGroupId !== undefined) set.targetGroupId = input.targetGroupId;
      if (input.teamId !== undefined) set.teamId = input.teamId;
      if (input.currencyCode !== undefined) set.currencyCode = input.currencyCode;
      if (input.priority !== undefined) set.priority = input.priority;
      if (input.enabled !== undefined) set.enabled = input.enabled;
      if (input.freezeOriginal !== undefined) set.freezeOriginal = input.freezeOriginal;
      set.updatedAt = new Date();

      const [updated] = await tx
        .update(schema.followUpRules)
        .set(set)
        .where(eq(schema.followUpRules.id, input.ruleId))
        .returning();
      return updated;
    });
  }

  async deleteRule(actor: SessionUser, ruleId: string) {
    return withActor(this.db, actor, async (tx) => {
      await tx.delete(schema.followUpRules).where(eq(schema.followUpRules.id, ruleId));
    });
  }



  // ── Sync Engine ────────────────────────────────────────────────────

  /** Read excluded branch/group IDs from system settings. */
  private async getExcludedIds(): Promise<Set<string>> {
    try {
      const [row] = await this.db
        .select({ value: schema.systemSettings.value })
        .from(schema.systemSettings)
        .where(eq(schema.systemSettings.key, 'FOLLOW_UP_EXCLUDED_IDS'))
        .limit(1);
      if (row?.value) {
        // jsonb: value is already parsed. Handles { ids: [...] }, raw array, or string.
        const v = row.value as unknown;
        if (typeof v === 'object' && v !== null && 'ids' in v) {
          const ids = (v as { ids: unknown }).ids;
          if (Array.isArray(ids)) return new Set(ids as string[]);
        }
        if (Array.isArray(v)) return new Set(v as string[]);
        if (typeof v === 'string') return new Set(JSON.parse(v) as string[]);
      }
    } catch { /* ignore */ }
    return new Set();
  }

  /** Read current sync progress from Redis (survives page refresh). */
  async getSyncProgress(): Promise<unknown> {
    return this.cache.get(SYNC_PROGRESS_KEY);
  }

  async runSync(triggeredBy: 'cron' | 'manual', actorId?: string): Promise<{ totalPulled: number }> {
    let totalPulled = 0;
    const ruleResults: Array<{ ruleId: string; ruleName: string; pulled: number }> = [];
    const syncId = randomUUID();
    const startedAt = new Date().toISOString();

    const emitProgress = (patch: {
      currentRuleIndex: number;
      currentRuleName: string;
      currentRulePulled: number;
      status: 'running' | 'complete' | 'error';
      errorMessage?: string;
    }) => {
      const progress = {
        syncId,
        triggeredBy,
        startedAt,
        totalRules: 0, // updated below
        ...patch,
        totalPulledSoFar: totalPulled,
        ruleResults: ruleResults.map((r) => ({ ruleName: r.ruleName, pulled: r.pulled })),
      };
      // Store in Redis for page-refresh persistence
      void this.cache.set(SYNC_PROGRESS_KEY, progress, SYNC_PROGRESS_TTL).catch(() => {});
      // Emit via Socket.io for real-time updates
      this.events.emitFollowUpSyncProgress(progress);
    };

    try {
      const rules = await this.db
        .select()
        .from(schema.followUpRules)
        .where(eq(schema.followUpRules.enabled, true))
        // Currency-specific rules first so a country-scoped rule claims its
        // orders before a NULL catch-all does (the "NOT IN already-pulled" guard
        // makes this the effective precedence). Then priority, then oldest.
        .orderBy(
          sql`(${schema.followUpRules.currencyCode} IS NOT NULL) DESC`,
          desc(schema.followUpRules.priority),
          asc(schema.followUpRules.createdAt),
        );

      // Currencies that have at least one currency-specific rule. NULL catch-all
      // rules exclude these so a specific rule stays authoritative for its
      // currency even under MAX_PER_RULE truncation (see pullOrdersForRule).
      const specificCurrencies = [
        ...new Set(
          rules
            .filter((r) => r.currencyCode)
            .map((r) => r.currencyCode!.toUpperCase()),
        ),
      ];

      // Emit start
      emitProgress({ currentRuleIndex: 0, currentRuleName: 'Starting...', currentRulePulled: 0, status: 'running' });
      // Patch totalRules now that we know it
      const totalRules = rules.length;

      for (let i = 0; i < rules.length; i++) {
        const rule = rules[i]!;
        // Emit "processing rule X"
        const progressBase = { currentRuleIndex: i + 1, currentRuleName: rule.name, currentRulePulled: 0, status: 'running' as const };
        emitProgress({ ...progressBase, totalPulledSoFar: totalPulled } as never);
        // Override totalRules in the stored progress
        void this.cache.set(SYNC_PROGRESS_KEY, {
          syncId, triggeredBy, startedAt, totalRules,
          ...progressBase, totalPulledSoFar: totalPulled,
          ruleResults: ruleResults.map((r) => ({ ruleName: r.ruleName, pulled: r.pulled })),
        }, SYNC_PROGRESS_TTL).catch(() => {});
        this.events.emitFollowUpSyncProgress({
          syncId, triggeredBy, startedAt, totalRules,
          ...progressBase, totalPulledSoFar: totalPulled,
          ruleResults: ruleResults.map((r) => ({ ruleName: r.ruleName, pulled: r.pulled })),
        });

        // CART_ABANDONMENT rules are no longer processed by follow-up sync.
        // Cart orders now have their own standalone page + pipeline.
        if (rule.sourceStatus === 'CART_ABANDONMENT') {
          ruleResults.push({ ruleId: rule.id, ruleName: rule.name, pulled: 0 });
          continue;
        }
        const pulled = await this.pullOrdersForRule(rule, actorId, specificCurrencies);
        ruleResults.push({ ruleId: rule.id, ruleName: rule.name, pulled });
        totalPulled += pulled;

        // Emit rule-complete progress
        void this.cache.set(SYNC_PROGRESS_KEY, {
          syncId, triggeredBy, startedAt, totalRules,
          currentRuleIndex: i + 1, currentRuleName: rule.name, currentRulePulled: pulled,
          totalPulledSoFar: totalPulled, status: 'running',
          ruleResults: ruleResults.map((r) => ({ ruleName: r.ruleName, pulled: r.pulled })),
        }, SYNC_PROGRESS_TTL).catch(() => {});
        this.events.emitFollowUpSyncProgress({
          syncId, triggeredBy, startedAt, totalRules,
          currentRuleIndex: i + 1, currentRuleName: rule.name, currentRulePulled: pulled,
          totalPulledSoFar: totalPulled, status: 'running',
          ruleResults: ruleResults.map((r) => ({ ruleName: r.ruleName, pulled: r.pulled })),
        });
      }

      // Record sync log
      await withActor(this.db, { id: actorId ?? SYSTEM_ACTOR_ID }, async (tx) => {
        await tx.insert(schema.followUpSyncLogs).values({
          triggeredBy,
          triggeredByUserId: actorId ?? null,
          finishedAt: new Date(),
          totalPulled,
          ruleResults,
        });
      });
      if (totalPulled > 0) void this.cache.delPattern('cache:orders:aggregates:*').catch(() => {});

      // Emit complete + clear Redis
      const completePayload = {
        syncId, triggeredBy, startedAt, totalRules: rules.length,
        currentRuleIndex: rules.length, currentRuleName: 'Complete',
        currentRulePulled: 0, totalPulledSoFar: totalPulled, status: 'complete' as const,
        ruleResults: ruleResults.map((r) => ({ ruleName: r.ruleName, pulled: r.pulled })),
      };
      this.events.emitFollowUpSyncProgress(completePayload);
      void this.cache.del(SYNC_PROGRESS_KEY).catch(() => {});
    } catch (err) {
      // Log error
      await withActor(this.db, { id: actorId ?? SYSTEM_ACTOR_ID }, async (tx) => {
        await tx.insert(schema.followUpSyncLogs).values({
          triggeredBy,
          triggeredByUserId: actorId ?? null,
          finishedAt: new Date(),
          totalPulled,
          ruleResults,
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      });
      // Emit error + clear Redis
      this.events.emitFollowUpSyncProgress({
        syncId, triggeredBy, startedAt, totalRules: 0,
        currentRuleIndex: 0, currentRuleName: '', currentRulePulled: 0,
        totalPulledSoFar: totalPulled, status: 'error',
        ruleResults: ruleResults.map((r) => ({ ruleName: r.ruleName, pulled: r.pulled })),
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      void this.cache.del(SYNC_PROGRESS_KEY).catch(() => {});
      throw err;
    }

    return { totalPulled };
  }

  /** Compute the age cutoff from hours (preferred) or days. */
  private static ageCutoff(hours: number | null | undefined, days: number): Date {
    const cutoff = new Date();
    if (hours != null) {
      cutoff.setTime(cutoff.getTime() - hours * 60 * 60 * 1000);
    } else {
      cutoff.setDate(cutoff.getDate() - days);
    }
    return cutoff;
  }

  /** Map source status to the timestamp column that records when the order entered that status. */
  private static statusTimestampCol(sourceStatus: string) {
    switch (sourceStatus) {
      case 'CONFIRMED': return schema.orders.confirmedAt;
      case 'AGENT_ASSIGNED': return schema.orders.allocatedAt;
      case 'DISPATCHED': return schema.orders.dispatchedAt;
      case 'DELIVERED': return schema.orders.deliveredAt;
      default: return null; // pre-confirmation statuses have no dedicated ts — use createdAt
    }
  }

  private async pullOrdersForRule(
    rule: typeof schema.followUpRules.$inferSelect,
    _actorId?: string,
    /** Currencies that have their OWN specific rule. A NULL catch-all rule must
     *  NOT sweep orders of these currencies — otherwise, if a specific rule hit
     *  its MAX_PER_RULE cap, the overflow would leak to the catch-all's branch. */
    excludeCurrencies?: string[],
  ): Promise<number> {
    const minCutoff = FollowUpConfigService.ageCutoff(rule.ageThresholdHours, rule.ageThresholdDays);

    // Determine which timestamp to measure age from, based on rule.ageRelativeTo:
    //   STATUS_TIMESTAMP (default) — confirmedAt/allocatedAt/etc, fallback to createdAt
    //   CREATED_AT — always order creation date
    //   PREFERRED_DELIVERY_DATE — scheduled delivery date (text → timestamptz cast)
    const relativeTo = rule.ageRelativeTo ?? 'STATUS_TIMESTAMP';
    let ageExpr: ReturnType<typeof sql>;
    if (relativeTo === 'PREFERRED_DELIVERY_DATE') {
      // preferred_delivery_date is a text column — cast to date, fallback to createdAt
      ageExpr = sql`COALESCE(${schema.orders.preferredDeliveryDate}::date, ${schema.orders.createdAt}::date)`;
    } else if (relativeTo === 'CREATED_AT') {
      ageExpr = sql`${schema.orders.createdAt}`;
    } else {
      // STATUS_TIMESTAMP — use the status-specific column, fallback to createdAt
      const statusTsCol = FollowUpConfigService.statusTimestampCol(rule.sourceStatus);
      ageExpr = statusTsCol
        ? sql`COALESCE(${statusTsCol}, ${schema.orders.createdAt})`
        : sql`${schema.orders.createdAt}`;
    }

    // Find matching orders not yet pulled
    const conditions = [
      sql`${schema.orders.status} = ${rule.sourceStatus}`,
      sql`${ageExpr} <= ${minCutoff.toISOString()}::timestamptz`,
      eq(schema.orders.frozenForFollowUp, false),
      // A "Check price" order (orders.offer_check) stays in the main CS queue
      // until its price is checked: the follow-up copy has no such gate and
      // would carry the unchecked price to CONFIRMED and graduation.
      isNull(schema.orders.offerCheck),
      // Same for "Already a cart order" (orders.cart_order_check): CS must check
      // it against the customer's cart order first, not copy it into follow-up.
      isNull(schema.orders.cartOrderCheck),
      eq(schema.orders.isFollowUp, false),
      isNull(schema.orders.deletedAt),
    ];

    // Optional upper age bound — only match orders newer than maxAgeDays
    if (rule.maxAgeDays) {
      const maxCutoff = new Date();
      maxCutoff.setDate(maxCutoff.getDate() - rule.maxAgeDays);
      conditions.push(sql`${ageExpr} >= ${maxCutoff.toISOString()}::timestamptz`);
    }

    if (rule.sourceBranchId) {
      conditions.push(eq(schema.orders.servicingBranchId, rule.sourceBranchId));
    }

    // COMPANY BOUNDARY — a rule may only ever pull orders from its OWN company.
    //
    // Without this a rule scanned the entire orders table: status + age were the
    // only filters, so a Yannis rule vacuumed up freshly imported Zarvon orders
    // and deposited them in a Yannis branch, where Yannis closers saw another
    // company's customers. `sourceBranchId` did not save us — every rule in prod
    // had it NULL, which is the intended "sweep my whole company" setting.
    //
    // Scope by the company of the rule's own branch (target preferred, source as
    // fallback). Orders with no branch at all are excluded: a branchless order
    // belongs to no company, so no company's rule may claim it.
    const ruleBranchId = rule.targetBranchId ?? rule.sourceBranchId;
    if (ruleBranchId) {
      conditions.push(sql`
        EXISTS (
          SELECT 1
          FROM branches ob
          JOIN branches rb ON rb.id = ${ruleBranchId}::uuid
          WHERE ob.id = COALESCE(${schema.orders.servicingBranchId}, ${schema.orders.branchId})
            AND ob.group_id IS NOT DISTINCT FROM rb.group_id
        )
      `);
    }

    // Multi-country: a currency-scoped rule only matches orders of that currency.
    if (rule.currencyCode) {
      conditions.push(sql`UPPER(${schema.orders.currencyCode}) = ${rule.currencyCode.toUpperCase()}`);
    } else if (excludeCurrencies && excludeCurrencies.length > 0) {
      // NULL catch-all rule: EXCLUDE any currency that has its own specific rule,
      // so the catch-all never claims those orders (not even the overflow left
      // by a specific rule that hit MAX_PER_RULE). This makes the specific rule
      // authoritative for its currency regardless of caps or ordering.
      const upper = excludeCurrencies.map((c) => c.toUpperCase());
      conditions.push(
        sql`UPPER(${schema.orders.currencyCode}) NOT IN (${sql.join(upper.map((c) => sql`${c}`), sql`, `)})`,
      );
    }

    const matchingOrders = await this.db
      .select({
        id: schema.orders.id,
      })
      .from(schema.orders)
      .where(
        and(
          ...conditions,
          sql`${schema.orders.id} NOT IN (SELECT source_order_id FROM follow_up_orders WHERE source_order_id IS NOT NULL)`,
        ),
      )
      .limit(MAX_PER_RULE);

    if (matchingOrders.length === 0) return 0;

    const orderIds = matchingOrders.map((o) => o.id);

    // Fetch full order data + items for copying
    const [fullOrders, allItems] = await Promise.all([
      this.db.select().from(schema.orders).where(inArray(schema.orders.id, orderIds)),
      this.db.select().from(schema.orderItems).where(inArray(schema.orderItems.orderId, orderIds)),
    ]);

    const itemsByOrder = new Map<string, (typeof allItems)[number][]>();
    for (const item of allItems) {
      const list = itemsByOrder.get(item.orderId) ?? [];
      list.push(item);
      itemsByOrder.set(item.orderId, list);
    }

    // Resolve target branch(es) for the follow-up orders.
    // When rule has a specific target branch, all orders go there.
    // When null, round-robin across all active branches for equal distribution.
    // Excluded branches (follow-up config toggle) are filtered out.
    const excludedIds = await this.getExcludedIds();
    let activeBranches: string[] = [];
    if (rule.targetBranchId) {
      activeBranches = excludedIds.has(rule.targetBranchId) ? [] : [rule.targetBranchId];
    } else {
      // Confine round-robin to the rule's own company (anchored on its source
      // branch) so orders are never dealt to another company's closers.
      const csIds = await this.getActiveCsBranchIds(rule.sourceBranchId);
      activeBranches = csIds.filter((id) => !excludedIds.has(id));
    }

    // Validate FK references: collect all user IDs referenced by source orders
    // and check which ones still exist. Null out invalid references to avoid FK violations.
    const referencedUserIds = [...new Set(
      fullOrders.flatMap((o) => [o.mediaBuyerId].filter(Boolean)),
    )] as string[];
    const referencedCampaignIds = [...new Set(
      fullOrders.map((o) => o.campaignId).filter(Boolean),
    )] as string[];
    const [validUserRows, validCampaignRows] = await Promise.all([
      referencedUserIds.length > 0
        ? this.db.select({ id: schema.users.id }).from(schema.users).where(inArray(schema.users.id, referencedUserIds))
        : Promise.resolve([]),
      referencedCampaignIds.length > 0
        ? this.db.select({ id: schema.campaigns.id }).from(schema.campaigns).where(inArray(schema.campaigns.id, referencedCampaignIds))
        : Promise.resolve([]),
    ]);
    const validUserIds = new Set(validUserRows.map((u) => u.id));
    const validCampaignIds = new Set(validCampaignRows.map((c) => c.id));

    // When the rule specifies a target but it's excluded, skip entirely —
    // never scatter follow-ups to unintended branches.
    if (activeBranches.length === 0 && rule.targetBranchId) {
      this.logger.warn(`pullOrdersForRule: target branch ${rule.targetBranchId} is excluded — skipping ${matchingOrders.length} orders`);
      return 0;
    }

    // Process each order individually — one bad order (trigger error, FK issue)
    // shouldn't block the rest of the batch.
    let succeeded = 0;
    for (let idx = 0; idx < fullOrders.length; idx++) {
      const orig = fullOrders[idx]!;
      try {
        const assignedBranch = activeBranches.length > 0
          ? activeBranches[idx % activeBranches.length]!
          : orig.servicingBranchId;
        const items = itemsByOrder.get(orig.id) ?? [];

        await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
          // Freeze source order (unless rule opts out)
          if (rule.freezeOriginal) {
            await tx
              .update(schema.orders)
              .set({ frozenForFollowUp: true, updatedAt: new Date() })
              .where(eq(schema.orders.id, orig.id));
          }

          // Create follow-up copy
          const [fuRow] = await tx
            .insert(schema.followUpOrders)
            .values({
              sourceOrderId: orig.id,
              followUpRuleId: rule.id,
              campaignId: orig.campaignId && validCampaignIds.has(orig.campaignId) ? orig.campaignId : null,
              mediaBuyerId: orig.mediaBuyerId && validUserIds.has(orig.mediaBuyerId) ? orig.mediaBuyerId : null,
              assignedCsId: null,
              logisticsProviderId: null,
              logisticsLocationId: null,
              riderId: null,
              status: 'UNPROCESSED' as const,
              items: orig.items,
              customerName: orig.customerName,
              customerPhoneHash: orig.customerPhoneHash,
              customerPhone: orig.customerPhone,
              customerAddress: orig.customerAddress,
              deliveryAddress: orig.deliveryAddress,
              totalAmount: orig.totalAmount,
              // Carry the source order's currency into the follow-up copy.
              currencyCode: orig.currencyCode ?? 'NGN',
              landedCost: orig.landedCost,
              deliveryFee: orig.deliveryFee,
              deliveryNotes: orig.deliveryNotes,
              deliveryState: orig.deliveryState,
              customerGender: orig.customerGender,
              preferredDeliveryDate: orig.preferredDeliveryDate,
              paymentMethod: orig.paymentMethod,
              customerEmail: orig.customerEmail,
              orderSource: rule.sourceStatus === 'DELIVERED' ? 'delivered_follow_up' : 'follow-up',
              customFields: orig.customFields,
              branchId: orig.branchId,
              servicingBranchId: assignedBranch,
              routingTeamId: rule.teamId ?? null,
              cartId: orig.cartId,
            })
            .returning({ id: schema.followUpOrders.id });

          if (fuRow) {
            // Items
            if (items.length > 0) {
              await tx.insert(schema.followUpOrderItems).values(
                items.map((item) => ({
                  followUpOrderId: fuRow.id,
                  productId: item.productId,
                  quantity: item.quantity,
                  unitPrice: item.unitPrice,
                  offerLabel: item.offerLabel,
                  batchId: item.batchId,
                })),
              );
            }

            // Timeline on source order
            await tx.insert(schema.orderTimelineEvents).values({
              orderId: orig.id,
              eventType: 'ORDER_ARCHIVED' as const,
              actorId: null,
              actorName: 'System',
              description: rule.freezeOriginal
                ? `Order frozen for follow-up (rule: ${rule.name}).`
                : `Follow-up order created (rule: ${rule.name}). Original remains active.`,
              metadata: { ruleId: rule.id, ruleName: rule.name, frozen: rule.freezeOriginal },
              branchId: null,
            });

            // Timeline on follow-up order
            await tx.insert(schema.followUpOrderTimelineEvents).values({
              followUpOrderId: fuRow.id,
              eventType: 'ORDER_RECEIVED',
              actorId: null,
              actorName: 'System',
              description: `Follow-up order created from ${orig.orderNumber ? formatOrderNumber(orig.orderNumber, await this.resolveOrderPrefix(orig)) : 'original order'}.`,
              metadata: { sourceOrderId: orig.id, sourceOrderNumber: orig.orderNumber, ruleId: rule.id },
              branchId: assignedBranch,
            });
          }
        });
        succeeded++;
      } catch (err) {
        this.logger.warn(`Follow-up pull skipped order ${orig.id}: ${err instanceof Error ? err.message : err}`);
      }
    }

    // Follow-up orders live in the `follow_up_orders` table and are listed
    // via the Follow-Up Orders view (view=orders).  Batches are a CS-facing
    // construct backed by `follow_up_batch_items` → `orders` FK, so we do
    // NOT create an empty batch here — the orders aren't in the `orders`
    // table until they graduate on DELIVERED.

    if (succeeded < fullOrders.length) {
      this.logger.warn(`Rule "${rule.name}": pulled ${succeeded}/${fullOrders.length} orders (${fullOrders.length - succeeded} skipped)`);
    } else {
      this.logger.log(`Rule "${rule.name}": pulled ${succeeded} orders`);
    }
    return succeeded;
  }

  // ── Cart Abandonment Pull ──────────────────────────────────────────

  /**
   * Pull PENDING abandoned carts older than 24h into follow-up orders.
   * Preserves full MB attribution (mediaBuyerId, campaignId, orderSource='online').
   * Cart status → CONVERTED. Round-robin across active branches.
   */
  /**
   * Preview what a manual sync would pull — counts only, no mutations.
   * Used by the UI to show a confirmation modal before running the actual sync.
   */
  async dryRunSync(): Promise<Array<{ ruleId: string; ruleName: string; eligible: number }>> {
    const rules = await this.db
      .select()
      .from(schema.followUpRules)
      .where(eq(schema.followUpRules.enabled, true))
      .orderBy(desc(schema.followUpRules.priority), asc(schema.followUpRules.createdAt));

    // Currencies with a specific rule — the NULL catch-all excludes these in the
    // count too, so the preview matches what the sync will actually pull.
    const specificCurrencies = [
      ...new Set(rules.filter((r) => r.currencyCode).map((r) => r.currencyCode!.toUpperCase())),
    ];

    const results: Array<{ ruleId: string; ruleName: string; eligible: number }> = [];

    for (const rule of rules) {
      // CART_ABANDONMENT rules are no longer processed — cart orders have their own pipeline.
      if (rule.sourceStatus === 'CART_ABANDONMENT') {
        results.push({ ruleId: rule.id, ruleName: rule.name, eligible: 0 });
        continue;
      }
      {
        const minCutoff = FollowUpConfigService.ageCutoff(rule.ageThresholdHours, rule.ageThresholdDays);
        // Mirror pullOrdersForRule's ageRelativeTo logic
        const relativeTo = rule.ageRelativeTo ?? 'STATUS_TIMESTAMP';
        let ageExpr: ReturnType<typeof sql>;
        if (relativeTo === 'PREFERRED_DELIVERY_DATE') {
          ageExpr = sql`COALESCE(${schema.orders.preferredDeliveryDate}::date, ${schema.orders.createdAt}::date)`;
        } else if (relativeTo === 'CREATED_AT') {
          ageExpr = sql`${schema.orders.createdAt}`;
        } else {
          const statusTsCol = FollowUpConfigService.statusTimestampCol(rule.sourceStatus);
          ageExpr = statusTsCol
            ? sql`COALESCE(${statusTsCol}, ${schema.orders.createdAt})`
            : sql`${schema.orders.createdAt}`;
        }
        const conditions = [
          sql`${schema.orders.status} = ${rule.sourceStatus}`,
          sql`${ageExpr} <= ${minCutoff.toISOString()}::timestamptz`,
          eq(schema.orders.frozenForFollowUp, false),
          eq(schema.orders.isFollowUp, false),
          isNull(schema.orders.deletedAt),
        ];
        if (rule.maxAgeDays) {
          const maxCutoff = new Date();
          maxCutoff.setDate(maxCutoff.getDate() - rule.maxAgeDays);
          conditions.push(sql`${ageExpr} >= ${maxCutoff.toISOString()}::timestamptz`);
        }
        if (rule.sourceBranchId) {
          conditions.push(eq(schema.orders.servicingBranchId, rule.sourceBranchId));
        }
        // Mirror the sync's company boundary, or the preview would promise
        // orders from other companies that the sync now correctly refuses.
        const previewBranchId = rule.targetBranchId ?? rule.sourceBranchId;
        if (previewBranchId) {
          conditions.push(sql`
            EXISTS (
              SELECT 1
              FROM branches ob
              JOIN branches rb ON rb.id = ${previewBranchId}::uuid
              WHERE ob.id = COALESCE(${schema.orders.servicingBranchId}, ${schema.orders.branchId})
                AND ob.group_id IS NOT DISTINCT FROM rb.group_id
            )
          `);
        }
        // Mirror the sync's currency filter so the eligible-count preview matches
        // what the sync will actually pull.
        if (rule.currencyCode) {
          conditions.push(sql`UPPER(${schema.orders.currencyCode}) = ${rule.currencyCode.toUpperCase()}`);
        } else if (specificCurrencies.length > 0) {
          conditions.push(
            sql`UPPER(${schema.orders.currencyCode}) NOT IN (${sql.join(specificCurrencies.map((c) => sql`${c}`), sql`, `)})`,
          );
        }
        const [row] = await this.db
          .select({ count: count() })
          .from(schema.orders)
          .where(and(
            ...conditions,
            sql`${schema.orders.id} NOT IN (SELECT source_order_id FROM follow_up_orders WHERE source_order_id IS NOT NULL)`,
          ));
        results.push({ ruleId: rule.id, ruleName: rule.name, eligible: Number(row?.count ?? 0) });
      }
    }

    return results;
  }

  async pullAbandonedCarts(rule: typeof schema.followUpRules.$inferSelect): Promise<number> {
    const cutoff = FollowUpConfigService.ageCutoff(rule.ageThresholdHours, rule.ageThresholdDays);
    const cartRuleBranchId = rule.targetBranchId ?? rule.sourceBranchId;

    const carts = await this.db
      .select()
      .from(schema.cartAbandonments)
      .where(
        and(
          // Include both PENDING and ABANDONED — markAbandoned cron may have
          // flipped status before follow-up sync ran. CONVERTED = already an order.
          inArray(schema.cartAbandonments.status, ['PENDING', 'ABANDONED']),
          lte(schema.cartAbandonments.createdAt, cutoff),
          // Not already pulled into follow-up
          sql`${schema.cartAbandonments.id} NOT IN (SELECT cart_id FROM follow_up_orders WHERE cart_id IS NOT NULL)`,
          // COMPANY BOUNDARY — same rule as pullOrdersForRule. cart_abandonments
          // has no branch column, so a cart's company is resolved through its
          // media buyer's branch memberships. A cart whose owner shares no
          // company with this rule is never pulled.
          ...(cartRuleBranchId
            ? [sql`
                EXISTS (
                  SELECT 1
                  FROM user_branches ub
                  JOIN branches ob ON ob.id = ub.branch_id
                  WHERE ub.user_id = ${schema.cartAbandonments.mediaBuyerId}
                    AND ob.group_id IS NOT DISTINCT FROM (
                      SELECT group_id FROM branches WHERE id = ${cartRuleBranchId}::uuid
                    )
                )
              `]
            : []),
        ),
      )
      .limit(MAX_PER_RULE);

    if (carts.length === 0) return 0;

    // Respect the rule's target branch — same logic as pullOrdersForRule.
    // When rule has a specific target, all carts go there. When null,
    // round-robin across active CS branches.
    const cartExcludedIds = await this.getExcludedIds();
    let activeBranches: string[] = [];
    if (rule.targetBranchId) {
      activeBranches = cartExcludedIds.has(rule.targetBranchId) ? [] : [rule.targetBranchId];
    } else {
      activeBranches = (await this.getActiveCsBranchIds(rule.sourceBranchId))
        .filter((id) => !cartExcludedIds.has(id));
    }

    // Resolve product prices for order total
    const productIds = [...new Set(carts.map((c) => c.productId).filter((id): id is string => !!id))];
    const products = productIds.length > 0 ? await this.db
      .select({ id: schema.products.id, name: schema.products.name, baseSalePrice: schema.products.baseSalePrice, offers: schema.products.offers })
      .from(schema.products)
      .where(inArray(schema.products.id, productIds)) : [];
    const productMap = new Map(products.map((p) => [p.id, p]));

    // Validate mediaBuyerIds — drop invalid refs to avoid FK constraint failures
    const mbIds = [...new Set(carts.map((c) => c.mediaBuyerId).filter(Boolean))] as string[];
    const validMbIds = new Set(
      mbIds.length > 0
        ? (await this.db.select({ id: schema.users.id }).from(schema.users).where(inArray(schema.users.id, mbIds))).map((u) => u.id)
        : [],
    );

    let succeeded = 0;
    // Process each cart independently — one bad cart shouldn't kill the whole batch.
    for (let i = 0; i < carts.length; i++) {
      const cart = carts[i]!;
      try {
        const product = cart.productId ? productMap.get(cart.productId) : undefined;
        const qty = cart.quantity ?? 1;

        let unitPrice = product?.baseSalePrice ?? '0';
        if (cart.offerLabel && product?.offers) {
          const offers = product.offers as Array<{ label?: string; price?: string | number; qty?: number }>;
          const match = offers.find((o) => o.label === cart.offerLabel);
          if (match?.price != null) unitPrice = String(match.price);
        }

        const assignedBranch = activeBranches.length > 0
          ? activeBranches[i % activeBranches.length]!
          : null;

        // Null out invalid mediaBuyerId to avoid FK constraint violation
        const safeMbId = cart.mediaBuyerId && validMbIds.has(cart.mediaBuyerId) ? cart.mediaBuyerId : null;

        await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
          const [fuOrder] = await tx
            .insert(schema.followUpOrders)
            .values({
              sourceOrderId: null,
              followUpRuleId: rule.id,
              campaignId: cart.campaignId,
              mediaBuyerId: safeMbId,
              assignedCsId: null,
              logisticsProviderId: null,
              logisticsLocationId: null,
              riderId: null,
              status: 'UNPROCESSED',
              items: null,
              customerName: cart.customerName || 'Unknown',
              customerPhoneHash: cart.customerPhoneHash,
              customerPhone: cart.customerPhone,
              customerAddress: cart.customerAddress,
              deliveryAddress: cart.deliveryAddress,
              totalAmount: sql`${unitPrice}::numeric`,
              landedCost: null,
              deliveryFee: null,
              deliveryNotes: cart.deliveryNotes,
              deliveryState: cart.deliveryState,
              customerGender: cart.customerGender,
              preferredDeliveryDate: cart.preferredDeliveryDate,
              paymentMethod: cart.paymentMethod,
              customerEmail: cart.customerEmail,
              orderSource: 'online',
              customFields: cart.customFieldValues,
              branchId: null,
              servicingBranchId: assignedBranch,
              routingTeamId: rule.teamId ?? null,
              cartId: cart.id,
            })
            .returning({ id: schema.followUpOrders.id });

          if (fuOrder) {
            await tx.insert(schema.followUpOrderItems).values({
              followUpOrderId: fuOrder.id,
              productId: cart.productId!,
              quantity: qty,
              unitPrice,
              offerLabel: cart.offerLabel,
            });

            await tx.insert(schema.followUpOrderTimelineEvents).values({
              followUpOrderId: fuOrder.id,
              eventType: 'ORDER_RECEIVED',
              actorId: null,
              actorName: 'System',
              description: 'Order created from abandoned cart.',
              metadata: { cartId: cart.id, source: 'cart_abandonment' },
              branchId: assignedBranch,
            });
          }
        });
        succeeded++;
      } catch (err) {
        this.logger.warn(`Cart pull skipped cart ${cart.id}: ${err instanceof Error ? err.message : err}`);
      }
    }

    void this.cache.delPattern('cache:orders:aggregates:*').catch(() => {});
    this.logger.log(`Cart abandonment pull: ${succeeded}/${carts.length} carts converted`);
    return succeeded;
  }

  // ── Sync Logs ──────────────────────────────────────────────────────

  async listSyncLogs(page: number, limit: number) {
    const offset = (page - 1) * limit;
    const [logs, totalRows] = await Promise.all([
      this.db
        .select()
        .from(schema.followUpSyncLogs)
        .orderBy(desc(schema.followUpSyncLogs.startedAt))
        .limit(limit)
        .offset(offset),
      this.db.select({ count: count() }).from(schema.followUpSyncLogs),
    ]);
    return {
      logs,
      pagination: { page, limit, total: totalRows[0]?.count ?? 0 },
    };
  }

  // ── Follow-Up Branches Summary ─────────────────────────────────────

  /**
   * Aggregate follow-up orders by servicingBranchId for the branch/group
   * overview page.  Returns one row per branch with funnel stats.
   */
  async listFollowUpBranches(input: { startDate?: string; endDate?: string; branchId?: string; effectiveBranchIds?: string[] | null }) {
    const conditions: Parameters<typeof and>[0][] = [isNull(schema.followUpOrders.deletedAt)];
    {
      const bCond = branchScopeCondition(schema.followUpOrders.servicingBranchId, input.branchId, input.effectiveBranchIds);
      if (bCond) conditions.push(bCond);
    }
    if (input.startDate) conditions.push(gte(schema.followUpOrders.createdAt, nigeriaDayStart(input.startDate)));
    if (input.endDate) conditions.push(lte(schema.followUpOrders.createdAt, nigeriaDayEnd(input.endDate)));

    const confirmedStatuses = ['CONFIRMED', 'AGENT_ASSIGNED', 'DISPATCHED', 'IN_TRANSIT', 'DELIVERED', 'REMITTED'];
    const deliveredStatuses = ['DELIVERED', 'REMITTED'];

    // Delivered revenue in ₦: other countries converted at the current FX rate,
    // never added 1:1 (CEO 2026-11-11). A branch serves several countries.
    const fuFx = (await loadFxToNgn(this.db)).byBranch(
      sql`${schema.followUpOrders.currencyCode}`,
      sql`${schema.followUpOrders.servicingBranchId}`,
    );
    const rows = await this.db
      .select({
        branchId: schema.followUpOrders.servicingBranchId,
        totalOrders: sql<number>`count(*)::int`,
        unprocessed: sql<number>`count(*) filter (where ${schema.followUpOrders.status} = 'UNPROCESSED')::int`,
        assigned: sql<number>`count(*) filter (where ${schema.followUpOrders.status} in ('CS_ASSIGNED', 'CS_ENGAGED'))::int`,
        confirmed: sql<number>`count(*) filter (where ${schema.followUpOrders.status} in (${sql.join(confirmedStatuses.map((s) => sql`${s}`), sql`, `)}))::int`,
        delivered: sql<number>`count(*) filter (where ${schema.followUpOrders.status} in (${sql.join(deliveredStatuses.map((s) => sql`${s}`), sql`, `)}))::int`,
        deliveredRevenue: sql<string>`coalesce(sum(${schema.followUpOrders.totalAmount} * ${fuFx}) filter (where ${schema.followUpOrders.status} in (${sql.join(deliveredStatuses.map((s) => sql`${s}`), sql`, `)})), 0)::text`,
      })
      .from(schema.followUpOrders)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .groupBy(schema.followUpOrders.servicingBranchId);

    // Resolve branch names
    const branchIds = rows.map((r) => r.branchId).filter(Boolean) as string[];
    const branchNames = branchIds.length > 0
      ? new Map(
          (await this.db.select({ id: schema.branches.id, name: schema.branches.name }).from(schema.branches).where(inArray(schema.branches.id, branchIds)))
            .map((b) => [b.id, b.name]),
        )
      : new Map<string, string>();

    return rows
      .map((r) => ({
        branchId: r.branchId,
        branchName: r.branchId ? branchNames.get(r.branchId) ?? null : null,
        totalOrders: r.totalOrders,
        unprocessed: r.unprocessed,
        assigned: r.assigned,
        confirmed: r.confirmed,
        delivered: r.delivered,
        deliveredRevenue: r.deliveredRevenue,
        confirmationRate: r.totalOrders > 0 ? Math.round((r.confirmed / r.totalOrders) * 100) : 0,
        deliveryRate: r.totalOrders > 0 ? Math.round((r.delivered / r.totalOrders) * 100) : 0,
      }))
      .sort((a, b) => b.totalOrders - a.totalOrders);
  }

  // ── Follow-Up Order Lifecycle ──────────────────────────────────────

  async listFollowUpOrders(
    input: ListFollowUpOrdersInput,
    branchId?: string | null,
    effectiveBranchIds?: string[] | null,
    viewerCloserId?: string | null,
    listOpts?: { searchIncludeCustomerPhone?: boolean; effectiveCurrencyCodes?: string[] | null },
  ) {
    const conditions: Parameters<typeof and>[0][] = input.showDeleted
      ? [sql`${schema.followUpOrders.deletedAt} IS NOT NULL`]
      : [isNull(schema.followUpOrders.deletedAt)];

    if (input.status) conditions.push(eq(schema.followUpOrders.status, input.status));
    if (input.statuses && input.statuses.length > 0) {
      conditions.push(inArray(schema.followUpOrders.status, input.statuses));
    }
    if (input.assignedCsId) conditions.push(eq(schema.followUpOrders.assignedCsId, input.assignedCsId));
    if (input.unassignedOnly) conditions.push(isNull(schema.followUpOrders.assignedCsId));
    if (input.ruleId) conditions.push(eq(schema.followUpOrders.followUpRuleId, input.ruleId));
    if (input.productId || input.offerLabel) {
      // Product and offer must match on the SAME line item.
      conditions.push(
        exists(
          this.db
            .select({ one: sql`1` })
            .from(schema.followUpOrderItems)
            .where(
              and(
                eq(schema.followUpOrderItems.followUpOrderId, schema.followUpOrders.id),
                input.productId ? eq(schema.followUpOrderItems.productId, input.productId) : undefined,
                input.offerLabel ? offerLabelMatches(schema.followUpOrderItems.offerLabel, input.offerLabel) : undefined,
              ),
            ),
        ),
      );
    }
    if (input.currencyCode) conditions.push(eq(schema.followUpOrders.currencyCode, input.currencyCode));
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
                  ilike(schema.followUpOrders.customerPhone, `%${r}%`),
                );
                return parts.length > 1 ? or(...parts) : parts[0];
              })()
            : undefined;
        const parsedOrderNum = parseOrderNumberSearch(trimmed);
        if (!Number.isNaN(parsedOrderNum) && parsedOrderNum > 0) {
          // One orders table (0372): a follow-up order that had graduated is now
          // its copy's row and shows the copy's number (20 others were
          // renumbered). Its old number still finds it. (Reads the kept 0372
          // tables: remove with them in phase 6.)
          const oldNumber = (await isFollowUpMerged(this.db as never))
            ? [sql`${schema.followUpOrders.id} IN (SELECT m.row_id FROM cutover_0372_follow_up_ids m JOIN follow_up_orders_legacy l ON l.id = m.follow_up_id WHERE l.order_number = ${parsedOrderNum})`]
            : [];
          const combined = or(
            eq(schema.followUpOrders.orderNumber, parsedOrderNum),
            ...oldNumber,
            ilike(schema.followUpOrders.customerName, `%${trimmed}%`),
            ...(phoneOr ? [phoneOr] : []),
          );
          if (combined) conditions.push(combined);
        } else {
          const nameMatch = ilike(schema.followUpOrders.customerName, `%${trimmed}%`);
          const combined = phoneOr ? or(nameMatch, phoneOr) : nameMatch;
          if (combined) conditions.push(combined);
        }
      }
    }
    {
      const bCond = branchScopeCondition(schema.followUpOrders.servicingBranchId, branchId ?? input.branchId, effectiveBranchIds);
      const isSelfQuery = viewerCloserId && input.assignedCsId === viewerCloserId;
      if (isSelfQuery && bCond) {
        conditions.push(closerBranchOrAssignedCondition(bCond, schema.followUpOrders.servicingBranchId, schema.followUpOrders.assignedCsId, viewerCloserId, effectiveBranchIds));
      } else if (bCond) {
        conditions.push(bCond);
      }
    }
    // Multi-country data-scope (stacks on branch scope) — mirrors orders.list.
    {
      const cCond = countryScopeCondition(
        schema.followUpOrders.currencyCode,
        listOpts?.effectiveCurrencyCodes,
      );
      if (cCond) conditions.push(cCond);
    }
    // Date filter: use the timestamp column that matches the status filter.
    // When filtering by DELIVERED/REMITTED the user wants "delivered this month",
    // not "created this month" — follow-up orders may have been created months
    // before delivery.  Fall back to createdAt for pipeline statuses.
    const dateCol =
      input.status === 'DELIVERED' || input.status === 'REMITTED'
        ? schema.followUpOrders.deliveredAt
        : input.status === 'CONFIRMED' || input.status === 'AGENT_ASSIGNED' || input.status === 'DISPATCHED' || input.status === 'IN_TRANSIT'
          ? schema.followUpOrders.confirmedAt
          : schema.followUpOrders.createdAt;
    if (input.startDate) conditions.push(gte(dateCol, nigeriaDayStart(input.startDate)));
    if (input.endDate) conditions.push(lte(dateCol, nigeriaDayEnd(input.endDate)));

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = ((input.page ?? 1) - 1) * (input.limit ?? 50);

    const orderDir = input.sortOrder === 'asc' ? asc : desc;
    const sortCol =
      input.sortBy === 'orderNumber'
        ? schema.followUpOrders.orderNumber
        : input.sortBy === 'status'
          ? schema.followUpOrders.status
          : schema.followUpOrders.createdAt;

    const [orders, totalRows] = await Promise.all([
      this.db
        .select()
        .from(schema.followUpOrders)
        .where(whereClause)
        .orderBy(orderDir(sortCol))
        .limit(input.limit ?? 50)
        .offset(offset),
      this.db.select({ count: count() }).from(schema.followUpOrders).where(whereClause),
    ]);

    // Enrich: user names (CS + MB), campaign names, order items + product names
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
              followUpOrderId: schema.followUpOrderItems.followUpOrderId,
              productId: schema.followUpOrderItems.productId,
              quantity: schema.followUpOrderItems.quantity,
              unitPrice: schema.followUpOrderItems.unitPrice,
              offerLabel: schema.followUpOrderItems.offerLabel,
              productName: schema.products.name,
            })
            .from(schema.followUpOrderItems)
            .innerJoin(schema.products, eq(schema.products.id, schema.followUpOrderItems.productId))
            .where(inArray(schema.followUpOrderItems.followUpOrderId, orderIds))
        : Promise.resolve([]),
    ]);

    const userMap = new Map(userRows.map((u) => [u.id, u.name]));
    const campaignMap = new Map(campaignRows.map((c) => [c.id, c.name]));
    const itemsByOrder = new Map<string, typeof itemRows>();
    for (const item of itemRows) {
      const list = itemsByOrder.get(item.followUpOrderId) ?? [];
      list.push(item);
      itemsByOrder.set(item.followUpOrderId, list);
    }

    return {
      orders: orders.map((o) => {
        const items = itemsByOrder.get(o.id) ?? [];
        return {
          id: o.id,
          orderNumber: o.orderNumber,
          customerName: o.customerName,
          status: o.status,
          assignedCsId: o.assignedCsId,
          assignedCsName: o.assignedCsId ? (userMap.get(o.assignedCsId) ?? null) : null,
          mediaBuyerId: o.mediaBuyerId,
          mediaBuyerName: o.mediaBuyerId ? (userMap.get(o.mediaBuyerId) ?? null) : null,
          campaignId: o.campaignId,
          campaignName: o.campaignId ? (campaignMap.get(o.campaignId) ?? null) : null,
          servicingBranchId: o.servicingBranchId,
          totalAmount: o.totalAmount,
          currencyCode: o.currencyCode,
          createdAt: o.createdAt,
          confirmedAt: o.confirmedAt,
          deliveredAt: o.deliveredAt,
          sourceOrderId: o.sourceOrderId,
          callbackScheduledAt: o.callbackScheduledAt,
          preferredDeliveryDate: o.preferredDeliveryDate,
          orderSource: o.orderSource,
          primaryProductName: items[0]?.productName ?? null,
          itemCount: items.length,
          items: items.map((it) => ({
            productId: it.productId,
            productName: it.productName,
            quantity: it.quantity,
            unitPrice: it.unitPrice,
            offerLabel: it.offerLabel,
          })),
        };
      }),
      pagination: {
        page: input.page ?? 1,
        limit: input.limit ?? 50,
        total: totalRows[0]?.count ?? 0,
      },
    };
  }

  async getFollowUpOrderStatusCounts(branchId?: string | null, assignedCsId?: string | null, startDate?: string, endDate?: string, effectiveBranchIds?: string[] | null, viewerCloserId?: string | null, currencyCode?: string, effectiveCurrencyCodes?: string[] | null) {
    const conditions: Parameters<typeof and>[0][] = [isNull(schema.followUpOrders.deletedAt)];
    if (currencyCode) conditions.push(eq(schema.followUpOrders.currencyCode, currencyCode));
    if (assignedCsId) conditions.push(eq(schema.followUpOrders.assignedCsId, assignedCsId));
    {
      const bCond = branchScopeCondition(schema.followUpOrders.servicingBranchId, branchId, effectiveBranchIds);
      const isSelfQuery = viewerCloserId && assignedCsId === viewerCloserId;
      if (isSelfQuery && bCond) {
        conditions.push(closerBranchOrAssignedCondition(bCond, schema.followUpOrders.servicingBranchId, schema.followUpOrders.assignedCsId, viewerCloserId, effectiveBranchIds));
      } else if (bCond) {
        conditions.push(bCond);
      }
    }
    // Multi-country scope — stacks on branch scope so counts match the list.
    {
      const cCond = countryScopeCondition(schema.followUpOrders.currencyCode, effectiveCurrencyCodes);
      if (cCond) conditions.push(cCond);
    }
    if (startDate) conditions.push(gte(schema.followUpOrders.createdAt, nigeriaDayStart(startDate)));
    if (endDate) conditions.push(lte(schema.followUpOrders.createdAt, nigeriaDayEnd(endDate)));

    const rows = await this.db
      .select({
        status: schema.followUpOrders.status,
        count: sql<number>`COUNT(*)::int`,
      })
      .from(schema.followUpOrders)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .groupBy(schema.followUpOrders.status);

    const counts: Record<string, number> = {};
    for (const row of rows) counts[row.status] = row.count;

    // Separate deleted count (soft-deleted orders are excluded from the main query)
    const deletedConditions: Parameters<typeof and>[0][] = [sql`${schema.followUpOrders.deletedAt} IS NOT NULL`];
    if (currencyCode) deletedConditions.push(eq(schema.followUpOrders.currencyCode, currencyCode));
    if (assignedCsId) deletedConditions.push(eq(schema.followUpOrders.assignedCsId, assignedCsId));
    {
      const bCond = branchScopeCondition(schema.followUpOrders.servicingBranchId, branchId, effectiveBranchIds);
      const isSelfQuery = viewerCloserId && assignedCsId === viewerCloserId;
      if (isSelfQuery && bCond) {
        deletedConditions.push(or(bCond, eq(schema.followUpOrders.assignedCsId, viewerCloserId))!);
      } else if (bCond) {
        deletedConditions.push(bCond);
      }
    }
    {
      const cCond = countryScopeCondition(schema.followUpOrders.currencyCode, effectiveCurrencyCodes);
      if (cCond) deletedConditions.push(cCond);
    }
    if (startDate) deletedConditions.push(gte(schema.followUpOrders.createdAt, nigeriaDayStart(startDate)));
    if (endDate) deletedConditions.push(lte(schema.followUpOrders.createdAt, nigeriaDayEnd(endDate)));
    const [deletedRow] = await this.db
      .select({ count: count() })
      .from(schema.followUpOrders)
      .where(and(...deletedConditions));
    counts['DELETED'] = Number(deletedRow?.count ?? 0);

    return counts;
  }

  /** Lightweight per-status counts for dashboard stat strips. */
  async getFollowUpDashboardCounts(opts?: { assignedCsId?: string; branchId?: string | null; effectiveBranchIds?: string[] | null; startDate?: string; endDate?: string; viewerCloserId?: string | null; effectiveCurrencyCodes?: string[] | null }) {
    const eIdsKey = opts?.effectiveBranchIds?.join(',') ?? '';
    // Multi-country: the currency scope MUST be in the cache key, else a
    // NGN-scoped user's cached counts would be served to a GHS-scoped user.
    const curKey = opts?.effectiveCurrencyCodes?.join(',') ?? 'all';
    const cacheKey = `cache:followup:dashboard_counts:${opts?.assignedCsId ?? 'all'}:${opts?.branchId ?? 'all'}:${eIdsKey}:${curKey}:${opts?.startDate ?? ''}:${opts?.endDate ?? ''}`;
    return this.cache.getOrSet(cacheKey, 30, async () => {
      const conditions: Parameters<typeof and>[0][] = [isNull(schema.followUpOrders.deletedAt)];
      if (opts?.assignedCsId) conditions.push(eq(schema.followUpOrders.assignedCsId, opts.assignedCsId));
      {
        const bCond = branchScopeCondition(schema.followUpOrders.servicingBranchId, opts?.branchId, opts?.effectiveBranchIds);
        const isSelfQuery = opts?.viewerCloserId && opts?.assignedCsId === opts.viewerCloserId;
        if (isSelfQuery && bCond) {
          conditions.push(closerBranchOrAssignedCondition(bCond, schema.followUpOrders.servicingBranchId, schema.followUpOrders.assignedCsId, opts!.viewerCloserId!, opts?.effectiveBranchIds));
        } else if (bCond) {
          conditions.push(bCond);
        }
      }
      {
        const cCond = countryScopeCondition(schema.followUpOrders.currencyCode, opts?.effectiveCurrencyCodes);
        if (cCond) conditions.push(cCond);
      }
      if (opts?.startDate) conditions.push(gte(schema.followUpOrders.createdAt, nigeriaDayStart(opts.startDate)));
      if (opts?.endDate) conditions.push(lte(schema.followUpOrders.createdAt, nigeriaDayEnd(opts.endDate)));

      const rows = await this.db
        .select({
          status: schema.followUpOrders.status,
          count: sql<number>`COUNT(*)::int`,
        })
        .from(schema.followUpOrders)
        .where(and(...conditions))
        .groupBy(schema.followUpOrders.status);

      const byStatus: Record<string, number> = {};
      for (const row of rows) byStatus[row.status] = row.count;
      return byStatus;
    });
  }

  /**
   * After 0372 a follow-up order that had graduated is its copy's row, so its
   * old follow-up id (notifications, bookmarks, links) has no row. Map it to the
   * row it became; the 20 rows 0372 re-numbered (their id was also a cart
   * order's) map to their new id. Any other id is returned as is.
   */
  async resolveFollowUpOrderId(id: string): Promise<string> {
    if (!(await isFollowUpMerged(this.db as never))) return id;
    const rows = (await this.db.execute(sql`
      SELECT m.row_id AS id
      FROM cutover_0372_follow_up_ids m
      WHERE m.follow_up_id = ${id}::uuid
        AND NOT EXISTS (SELECT 1 FROM follow_up_orders v WHERE v.id = ${id}::uuid)
    `).catch(() => [])) as unknown as Array<{ id: string }>;
    return rows[0]?.id ?? id;
  }

  async getFollowUpOrderDetail(requestedId: string) {
    const id = await this.resolveFollowUpOrderId(requestedId);
    const [order] = await this.db
      .select()
      .from(schema.followUpOrders)
      .where(eq(schema.followUpOrders.id, id))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Follow-up order not found' });

    const [items, timeline, pendingPriceReq] = await Promise.all([
      this.db
        .select({
          id: schema.followUpOrderItems.id,
          followUpOrderId: schema.followUpOrderItems.followUpOrderId,
          productId: schema.followUpOrderItems.productId,
          quantity: schema.followUpOrderItems.quantity,
          unitPrice: schema.followUpOrderItems.unitPrice,
          offerLabel: schema.followUpOrderItems.offerLabel,
          productName: schema.products.name,
        })
        .from(schema.followUpOrderItems)
        .leftJoin(schema.products, eq(schema.products.id, schema.followUpOrderItems.productId))
        .where(eq(schema.followUpOrderItems.followUpOrderId, id)),
      this.db
        .select()
        .from(schema.followUpOrderTimelineEvents)
        .where(eq(schema.followUpOrderTimelineEvents.followUpOrderId, id))
        .orderBy(desc(schema.followUpOrderTimelineEvents.createdAt)),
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

    // Enrich with names
    const prReq = pendingPriceReq[0] ?? null;
    const userIds = [order.assignedCsId, order.mediaBuyerId, prReq?.requesterId, ...timeline.map((t) => t.actorId)].filter(Boolean) as string[];
    const uniqueUserIds = [...new Set(userIds)];
    const userRows = uniqueUserIds.length > 0
      ? await this.db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, uniqueUserIds))
      : [];
    const userMap = new Map(userRows.map((u) => [u.id, u.name]));

    const { customerPhone, customerPhoneHash, ...orderRest } = order;
    return {
      ...orderRest,
      customerPhoneDisplay: formatOrderCustomerPhoneDisplay(customerPhone, customerPhoneHash, order.currencyCode),
      assignedCsName: order.assignedCsId ? (userMap.get(order.assignedCsId) ?? null) : null,
      mediaBuyerName: order.mediaBuyerId ? (userMap.get(order.mediaBuyerId) ?? null) : null,
      pendingOrderLinePriceRequestId: prReq?.id ?? null,
      pendingLinePriceChangeProposal: prReq ? {
        items: ((prReq.payload as Record<string, unknown>)?.items ?? []) as Array<{ productId: string; quantity: number; unitPrice: number; offerLabel?: string }>,
        totalAmount: Number((prReq.payload as Record<string, unknown>)?.totalAmount ?? 0),
        reason: prReq.reason,
        requesterName: prReq.requesterId ? (userMap.get(prReq.requesterId) ?? null) : null,
      } : null,
      items,
      timeline: timeline.map((t) => ({
        ...t,
        actorName: t.actorName ?? (t.actorId ? (userMap.get(t.actorId) ?? null) : null),
      })),
    };
  }

  async updateFollowUpOrder(
    orderId: string,
    updates: {
      customerName?: string;
      deliveryAddress?: string | null;
      deliveryState?: string | null;
      deliveryNotes?: string | null;
      customerEmail?: string | null;
      preferredDeliveryDate?: string | null;
    },
    actor: SessionUser,
  ) {
    const [order] = await this.db
      .select({ id: schema.followUpOrders.id })
      .from(schema.followUpOrders)
      .where(eq(schema.followUpOrders.id, orderId))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Follow-up order not found' });

    const setFields: Record<string, unknown> = { updatedAt: new Date() };
    if (updates.customerName !== undefined) setFields.customerName = updates.customerName;
    if (updates.deliveryAddress !== undefined) setFields.deliveryAddress = updates.deliveryAddress;
    if (updates.deliveryState !== undefined) setFields.deliveryState = updates.deliveryState;
    if (updates.deliveryNotes !== undefined) setFields.deliveryNotes = updates.deliveryNotes;
    if (updates.customerEmail !== undefined) setFields.customerEmail = updates.customerEmail;
    if (updates.preferredDeliveryDate !== undefined) setFields.preferredDeliveryDate = updates.preferredDeliveryDate;

    await withActor(this.db, actor, async (tx) => {
      await tx
        .update(schema.followUpOrders)
        .set(setFields)
        .where(eq(schema.followUpOrders.id, orderId));

      const fieldLabels: Record<string, string> = {
        customerName: 'customer name',
        deliveryAddress: 'delivery address',
        deliveryState: 'delivery state',
        deliveryNotes: 'delivery notes',
        customerEmail: 'customer email',
        preferredDeliveryDate: 'preferred delivery date',
      };
      const changedFields = Object.keys(updates).filter((k) => updates[k as keyof typeof updates] !== undefined);
      const readableFields = changedFields.map((f) => fieldLabels[f] ?? f);
      await tx.insert(schema.followUpOrderTimelineEvents).values({
        followUpOrderId: orderId,
        eventType: 'ADDRESS_UPDATED',
        actorId: actor.id,
        actorName: actor.name,
        description: `Updated ${readableFields.join(', ')}.`,
        metadata: { fields: changedFields },
        branchId: null,
      });
    });

    return { success: true };
  }

  async adjustFollowUpOrderItems(
    orderId: string,
    items: Array<{ productId: string; quantity: number; unitPrice: number; offerLabel?: string }>,
    totalAmount: number,
    actor: SessionUser,
  ) {
    const [order] = await this.db
      .select({ id: schema.followUpOrders.id, status: schema.followUpOrders.status, servicingBranchId: schema.followUpOrders.servicingBranchId })
      .from(schema.followUpOrders)
      .where(eq(schema.followUpOrders.id, orderId))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Follow-up order not found' });

    const blockedStatuses = ['DELIVERED', 'REMITTED'];
    if (blockedStatuses.includes(order.status)) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Follow-up order items cannot be adjusted after delivery.' });
    }

    return withActor(this.db, actor, async (tx) => {
      const deleted = await tx.delete(schema.followUpOrderItems)
        .where(eq(schema.followUpOrderItems.followUpOrderId, orderId))
        .returning({ id: schema.followUpOrderItems.id });
      this.logger.log(`adjustFollowUpOrderItems: deleted ${deleted.length} existing items for ${orderId}`);

      const inserted = [];
      for (const item of items) {
        const [row] = await tx.insert(schema.followUpOrderItems).values({
          followUpOrderId: orderId,
          productId: item.productId,
          quantity: item.quantity,
          unitPrice: sql`${item.unitPrice}::numeric`,
          offerLabel: item.offerLabel ?? null,
        }).returning({ id: schema.followUpOrderItems.id });
        inserted.push(row);
      }
      this.logger.log(`adjustFollowUpOrderItems: inserted ${inserted.length} new items for ${orderId}`);

      await tx
        .update(schema.followUpOrders)
        .set({ totalAmount: sql`${totalAmount}::numeric`, updatedAt: new Date() })
        .where(eq(schema.followUpOrders.id, orderId));

      await tx.insert(schema.followUpOrderTimelineEvents).values({
        followUpOrderId: orderId,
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

  async assignFollowUpOrder(orderId: string, closerId: string, actor: SessionUser, force = false) {
    // Check if the closer already worked the source order
    const [fuOrder] = await this.db
      .select({
        sourceOrderId: schema.followUpOrders.sourceOrderId,
        branchId: schema.followUpOrders.branchId,
        servicingBranchId: schema.followUpOrders.servicingBranchId,
      })
      .from(schema.followUpOrders)
      .where(eq(schema.followUpOrders.id, orderId))
      .limit(1);
    if (!fuOrder) throw new TRPCError({ code: 'NOT_FOUND', message: 'Follow-up order not found' });

    if (fuOrder.sourceOrderId) {
      const [sourceOrder] = await this.db
        .select({ assignedCsId: schema.orders.assignedCsId })
        .from(schema.orders)
        .where(eq(schema.orders.id, fuOrder.sourceOrderId))
        .limit(1);

      if (sourceOrder?.assignedCsId === closerId && !force) {
        const closerName = (await this.db.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, closerId)).limit(1))[0]?.name ?? 'Unknown';
        return {
          sameCloserWarning: true,
          originalCloserName: closerName,
          message: `${closerName} was the original closer on this order. Assign anyway?`,
        };
      }
    }

    // The order moves to the closer's branch, but never out of its own company.
    const resolveBranch = await loadCloserServicingBranchResolver(this.db, [closerId], [fuOrder]);
    const closerBranchId = resolveBranch(fuOrder, closerId);

    return withActor(this.db, actor, async (tx) => {
      const [updated] = await tx
        .update(schema.followUpOrders)
        .set({
          assignedCsId: closerId,
          status: ASSIGN_STATUS,
          ...(closerBranchId ? { servicingBranchId: closerBranchId } : {}),
          updatedAt: new Date(),
        })
        .where(eq(schema.followUpOrders.id, orderId))
        .returning();
      if (!updated) throw new TRPCError({ code: 'NOT_FOUND', message: 'Follow-up order not found' });

      const closerName = (await tx.select({ name: schema.users.name }).from(schema.users).where(eq(schema.users.id, closerId)).limit(1))[0]?.name ?? 'Unknown';
      await tx.insert(schema.followUpOrderTimelineEvents).values({
        followUpOrderId: orderId,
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

  async bulkAssignFollowUpOrders(orderIds: string[], closerIds: string[], actor: SessionUser) {
    // Batch: fetch all follow-up orders + their source orders in two queries
    const fuOrders = await this.db
      .select({
        id: schema.followUpOrders.id,
        sourceOrderId: schema.followUpOrders.sourceOrderId,
        branchId: schema.followUpOrders.branchId,
        servicingBranchId: schema.followUpOrders.servicingBranchId,
      })
      .from(schema.followUpOrders)
      .where(inArray(schema.followUpOrders.id, orderIds));

    const sourceIds = [...new Set(fuOrders.map((o) => o.sourceOrderId).filter(Boolean))] as string[];
    const sourceCloserMap = new Map<string, string | null>();
    if (sourceIds.length > 0) {
      const sourceRows = await this.db
        .select({ id: schema.orders.id, assignedCsId: schema.orders.assignedCsId })
        .from(schema.orders)
        .where(inArray(schema.orders.id, sourceIds));
      for (const s of sourceRows) sourceCloserMap.set(s.id, s.assignedCsId);
    }

    // Resolve closer names + branches in parallel
    const uniqueCloserIds = [...new Set(closerIds)];
    // An order moves to its closer's branch, but never out of its own company.
    const [closerRows, resolveBranch] = await Promise.all([
      this.db.select({ id: schema.users.id, name: schema.users.name }).from(schema.users).where(inArray(schema.users.id, uniqueCloserIds)),
      loadCloserServicingBranchResolver(this.db, uniqueCloserIds, fuOrders),
    ]);
    const closerNameMap = new Map(closerRows.map((u) => [u.id, u.name]));

    // Build assignment plan
    const sameCloserSkipped: string[] = [];
    const assignments: Array<{ orderId: string; closerId: string; closerName: string; branchId: string | null }> = [];
    for (let i = 0; i < orderIds.length; i++) {
      const orderId = orderIds[i]!;
      const closerId = closerIds[i % closerIds.length]!;
      const fu = fuOrders.find((o) => o.id === orderId);
      if (!fu) continue;

      // Same-closer check
      const originalCloser = fu.sourceOrderId ? sourceCloserMap.get(fu.sourceOrderId) : null;
      if (originalCloser === closerId) {
        sameCloserSkipped.push(orderId);
        continue;
      }

      assignments.push({
        orderId,
        closerId,
        closerName: closerNameMap.get(closerId) ?? 'Unknown',
        branchId: resolveBranch(fu, closerId) ?? fu.servicingBranchId,
      });
    }

    // Execute all assignments in a single transaction
    if (assignments.length > 0) {
      await withActor(this.db, actor, async (tx) => {
        // Bulk update all orders at once per closer
        // Group by (closer, target branch): orders from different companies
        // given to the same closer land in different branches.
        const byTarget = new Map<string, { closerId: string; branchId: string | null; ids: string[] }>();
        for (const a of assignments) {
          const key = `${a.closerId}|${a.branchId ?? ''}`;
          const entry = byTarget.get(key) ?? { closerId: a.closerId, branchId: a.branchId, ids: [] };
          entry.ids.push(a.orderId);
          byTarget.set(key, entry);
        }
        for (const { closerId, branchId: closerBranch, ids } of byTarget.values()) {
          await tx
            .update(schema.followUpOrders)
            .set({
              assignedCsId: closerId,
              status: ASSIGN_STATUS,
              ...(closerBranch ? { servicingBranchId: closerBranch } : {}),
              updatedAt: new Date(),
            })
            .where(inArray(schema.followUpOrders.id, ids));
        }

        // Bulk insert timeline events
        await tx.insert(schema.followUpOrderTimelineEvents).values(
          assignments.map((a) => ({
            followUpOrderId: a.orderId,
            eventType: 'ORDER_MANUALLY_ASSIGNED' as const,
            actorId: actor.id,
            actorName: actor.name,
            description: `Assigned to ${a.closerName}.`,
            metadata: { closerId: a.closerId, closerName: a.closerName },
            branchId: a.branchId,
          })),
        );
      });
    }

    return { assigned: assignments.length, total: orderIds.length, sameCloserSkipped };
  }

  async addFollowUpOrderComment(orderId: string, comment: string, actor: SessionUser) {
    const [order] = await this.db
      .select({ id: schema.followUpOrders.id, servicingBranchId: schema.followUpOrders.servicingBranchId })
      .from(schema.followUpOrders)
      .where(eq(schema.followUpOrders.id, orderId))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Follow-up order not found' });

    await withActor(this.db, actor, async (tx) => {
      await tx.insert(schema.followUpOrderTimelineEvents).values({
        followUpOrderId: orderId,
        eventType: 'CS_COMMENT',
        actorId: actor.id,
        actorName: actor.name,
        description: comment,
        branchId: order.servicingBranchId,
      });
    });

    return { success: true };
  }

  /**
   * Record a manual call on a follow-up order.
   * Transitions to CS_ENGAGED if the order is still pre-engaged,
   * and always writes a MANUAL_CALL_LOGGED timeline event so the confirm gate is satisfied.
   */
  async recordManualCall(orderId: string, actor: SessionUser) {
    const [order] = await this.db
      .select({ id: schema.followUpOrders.id, status: schema.followUpOrders.status, servicingBranchId: schema.followUpOrders.servicingBranchId })
      .from(schema.followUpOrders)
      .where(eq(schema.followUpOrders.id, orderId))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Follow-up order not found' });

    await withActor(this.db, actor, async (tx) => {
      if (order.status === 'UNPROCESSED' || order.status === 'CS_ASSIGNED') {
        await tx
          .update(schema.followUpOrders)
          .set({ status: 'CS_ENGAGED', updatedAt: new Date() })
          .where(eq(schema.followUpOrders.id, orderId));
      }

      await tx.insert(schema.followUpOrderTimelineEvents).values({
        followUpOrderId: orderId,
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

  async transitionFollowUpOrderStatus(
    orderId: string,
    newStatus: string,
    actor: SessionUser,
    note?: string,
    metadata?: Record<string, unknown>,
  ) {
    const [order] = await this.db
      .select()
      .from(schema.followUpOrders)
      .where(eq(schema.followUpOrders.id, orderId))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Follow-up order not found' });

    // Enforce the same state machine used by regular orders.
    const currentStatus = order.status as import('@yannis/shared').OrderStatus;
    const targetStatus = newStatus as import('@yannis/shared').OrderStatus;
    if (!isTransitionAllowed(currentStatus, targetStatus)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `Cannot transition follow-up order from ${currentStatus} to ${targetStatus}. Allowed: ${getAllowedNextStatuses(currentStatus).join(', ') || 'none'}`,
      });
    }

    // Retrack guard: backward transitions require HoCS / HoLogistics / Admin / SuperAdmin / Finance.
    const LIFECYCLE_ORDER: Record<string, number> = {
      UNPROCESSED: 0, CS_ASSIGNED: 1, CS_ENGAGED: 2, CONFIRMED: 3,
      AGENT_ASSIGNED: 4, DISPATCHED: 5, IN_TRANSIT: 6, DELIVERED: 7, REMITTED: 8,
    };
    const isBackward =
      (LIFECYCLE_ORDER[currentStatus] ?? -1) > (LIFECYCLE_ORDER[targetStatus] ?? -1) &&
      targetStatus !== 'UNPROCESSED';
    if (isBackward) {
      const canRetrack =
        isAdminLevel(actor) ||
        actor.role === 'SUPPORT' ||
        actor.role === 'HEAD_OF_CS' ||
        actor.role === 'HEAD_OF_LOGISTICS' ||
        hasFinanceAccess(actor);
      if (!canRetrack) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only Head of CS, Head of Logistics, Finance, or an Admin can retrack a follow-up order.',
        });
      }
    }

    const timestampUpdates: Record<string, unknown> = { updatedAt: new Date() };
    if (newStatus === 'CONFIRMED') timestampUpdates.confirmedAt = new Date();
    if (newStatus === 'AGENT_ASSIGNED') timestampUpdates.allocatedAt = new Date();
    if (newStatus === 'DISPATCHED') timestampUpdates.dispatchedAt = new Date();
    if (newStatus === 'DELIVERED') timestampUpdates.deliveredAt = new Date();
    // One orders table (0372): a graduated follow-up order IS an orders row, and
    // orders mark deletion with deleted_at too.
    const isInPlaceGraduated = order.graduatedOrderId === orderId;
    if (newStatus === 'DELETED' && isInPlaceGraduated) timestampUpdates.deletedAt = new Date();

    // Guard: block delivery if the original order is already DELIVERED/REMITTED.
    // Prevents double-counted deliveries in Cash Remittances.
    if (newStatus === 'DELIVERED' && order.sourceOrderId) {
      const [origDelivered] = await this.db
        .select({ id: schema.orders.id, orderNumber: schema.orders.orderNumber })
        .from(schema.orders)
        .where(
          and(
            eq(schema.orders.id, order.sourceOrderId),
            inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
            isNull(schema.orders.deletedAt),
          ),
        )
        .limit(1);
      if (origDelivered) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Cannot mark as delivered. Original order ${formatOrderNumber(origDelivered.orderNumber, await this.resolveOrderPrefix(order))} has already been delivered for this customer.`,
        });
      }
    }

    // Broader dedup guard: block delivery if ANY order with the same
    // customer phone + product already exists as DELIVERED/REMITTED within 14 days.
    // Prevents follow-up orders from graduating into duplicates.
    // Per-company switch: DUPLICATE_RULES.preDeliveryCheck (BLOCK / OFF + window).
    const preDelivery = newStatus === 'DELIVERED' && order.customerPhoneHash
      ? (await this.duplicateRules.forBranch(order.branchId)).preDeliveryCheck
      : null;
    if (newStatus === 'DELIVERED' && order.customerPhoneHash && preDelivery?.mode === 'BLOCK') {
      const fuItems = await this.db
        .select()
        .from(schema.followUpOrderItems)
        .where(eq(schema.followUpOrderItems.followUpOrderId, orderId));
      const productIds = fuItems.map((i) => i.productId).filter(Boolean) as string[];
      if (productIds.length > 0) {
        const fourteenDaysAgo = new Date(Date.now() - preDelivery.windowDays * 24 * 60 * 60 * 1000);
        const [existing] = await this.db
          .select({ id: schema.orders.id, orderNumber: schema.orders.orderNumber })
          .from(schema.orders)
          .innerJoin(schema.orderItems, eq(schema.orderItems.orderId, schema.orders.id))
          .where(
            and(
              eq(schema.orders.customerPhoneHash, order.customerPhoneHash),
              inArray(schema.orders.status, ['DELIVERED', 'REMITTED']),
              isNull(schema.orders.deletedAt),
              // After 0372 a graduated follow-up order is itself an orders row.
              ne(schema.orders.id, orderId),
              gte(schema.orders.deliveredAt, fourteenDaysAgo),
              inArray(schema.orderItems.productId, productIds),
            ),
          )
          .limit(1);
        if (existing) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `Cannot mark as delivered: order ${existing.orderNumber ? formatOrderNumber(existing.orderNumber, await this.resolveOrderPrefix(order)) : existing.id.slice(0, 8)} for this customer and product was already delivered. This appears to be a duplicate.`,
          });
        }
      }
    }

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

    await withActor(this.db, actor, async (tx) => {
      // Optimistic lock: only update if status hasn't changed since we read it.
      const updatedRows = await tx
        .update(schema.followUpOrders)
        .set({ status: newStatus, ...timestampUpdates, ...logisticsUpdates })
        .where(
          and(
            eq(schema.followUpOrders.id, orderId),
            eq(schema.followUpOrders.status, currentStatus),
          ),
        )
        .returning({ id: schema.followUpOrders.id });

      if (!updatedRows.length) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Follow-up order status changed concurrently. Please refresh and try again.',
        });
      }

      // Map status to timeline event type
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

      // Build a descriptive timeline message
      let description: string | undefined;
      if (isRetrack) {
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
          case 'DELETED': description = 'Order deleted.'; break;
          default: description = `Status changed to ${newStatus.replace(/_/g, ' ').toLowerCase()}.`;
        }
      }

      await tx.insert(schema.followUpOrderTimelineEvents).values({
        followUpOrderId: orderId,
        eventType,
        actorId: actor.id,
        actorName: actor.name,
        description,
        metadata: metadata ?? { previousStatus: order.status, newStatus },
        branchId: order.servicingBranchId,
      });

      // After graduation, FU status changes must mirror onto the parent order
      // in the same tx. graduateToOrders() no-ops when graduatedOrderId is set,
      // which previously left FU=DELIVERED while a retracked parent drifted.
      // One orders table (0372): the graduated "parent" is this same row, whose
      // deletion was just written above. Reverse its delivery stock (as deleting
      // a delivered order does). The reversal nets out anything already
      // reversed, so it is safe to repeat.
      if (newStatus === 'DELETED' && isInPlaceGraduated) {
        await this.inventoryService.reverseDeliveryForOrderInTx(
          tx as never,
          orderId,
          actor,
          'graduated follow-up order deleted',
        );
      }

      // After 0372 the parent is this same row (graduatedOrderId === orderId):
      // the update above already changed it, nothing to mirror.
      if (order.graduatedOrderId && !isInPlaceGraduated && newStatus !== 'DELETED') {
        // CRITICAL GUARD: only mirror onto an order that GENUINELY graduated from
        // THIS follow-up (source_follow_up_order_id = orderId). The dedup-skip
        // path in graduateToOrders() also stores an *unrelated* live order's id in
        // graduatedOrderId (to stop retries) — mirroring onto that foreign order
        // would overwrite a real independent order's status. Scoping every mirror
        // read/write by sourceFollowUpOrderId makes the dedup-skip case a safe
        // no-op while real graduated copies still sync. (Cart/FU-row matches store
        // a non-orders id, so they already no-op on eq(orders.id, ...).)
        const [parentBefore] = await tx
          .select({ valueHoldPending: schema.orders.valueHoldPending })
          .from(schema.orders)
          .where(
            and(
              eq(schema.orders.id, order.graduatedOrderId),
              eq(schema.orders.sourceFollowUpOrderId, orderId),
              isNull(schema.orders.deletedAt),
            ),
          )
          .limit(1);
        if (!parentBefore) {
          // graduatedOrderId points at a dedup-matched foreign order (or a
          // cart/FU-row id), not a real graduated child — nothing to mirror.
          return;
        }

        if (parentBefore?.valueHoldPending) {
          this.logger.warn(
            `Follow-up order ${orderId} status → ${newStatus} NOT mirrored: graduated parent ${order.graduatedOrderId} is on a value hold (retracked for incorrect value, price not yet corrected).`,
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
              description: description ?? `Status synced from graduated follow-up order (${newStatus}).`,
              metadata: { reason: 'FOLLOW_UP_SOURCE_MIRROR', followUpOrderId: orderId, previousStatus: order.status, newStatus },
              branchId: mirrored[0].branchId ?? null,
            });
          } else {
            this.logger.warn(
              `Follow-up order ${orderId} status → ${newStatus} but graduated parent ${order.graduatedOrderId} was not updated (missing or deleted)`,
            );
          }
        }
      }
    });

    // Auto-generate a draft invoice when a follow-up order is CONFIRMED.
    // Mirrors the regular orders CONFIRMED trigger. Idempotent — the graduation
    // path also tries to create one, so whichever fires first wins.
    if (newStatus === 'CONFIRMED') {
      try {
        await this.autoCreateInvoiceForFollowUpOrder(orderId, order);
      } catch (err) {
        this.logger.warn(`Auto-invoice for follow-up order ${orderId} on CONFIRMED failed: ${err instanceof Error ? err.message : err}`);
      }
    }

    // Graduation: when DELIVERED, copy into orders table.
    // Runs in its own transaction (SYSTEM actor) after the status update commits.
    // If graduation fails, log the error and return success — the DELIVERED status
    // is already committed and retryFailedGraduations() on next boot will retry.
    // Surfacing the error would confuse the user (order IS delivered, just not graduated yet).
    if (newStatus === 'DELIVERED') {
      try {
        await this.graduateToOrders(orderId, actor.id);
      } catch (err) {
        this.logger.error(
          `Graduation failed for follow-up order ${orderId} (will retry on next boot): ${err instanceof Error ? err.stack ?? err.message : err}`,
        );
      }
    }

    return { success: true };
  }

  // ── Auto Invoice on CONFIRMED ──────────────────────────────────────

  private async autoCreateInvoiceForFollowUpOrder(
    followUpOrderId: string,
    order: typeof schema.followUpOrders.$inferSelect,
  ): Promise<void> {
    // Idempotent — skip if an invoice already exists
    const [existing] = await this.db
      .select({ id: schema.invoices.id })
      .from(schema.invoices)
      .where(eq(schema.invoices.orderId, followUpOrderId))
      .limit(1);
    if (existing) return;

    const items = await this.db
      .select({
        quantity: schema.followUpOrderItems.quantity,
        unitPrice: schema.followUpOrderItems.unitPrice,
        offerLabel: schema.followUpOrderItems.offerLabel,
        productName: schema.products.name,
      })
      .from(schema.followUpOrderItems)
      .leftJoin(schema.products, eq(schema.followUpOrderItems.productId, schema.products.id))
      .where(eq(schema.followUpOrderItems.followUpOrderId, followUpOrderId));

    if (items.length === 0) {
      this.logger.warn(`autoCreateInvoiceForFollowUpOrder: follow-up order ${followUpOrderId} has no items, skipping`);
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
        orderId: followUpOrderId,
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

  // ── Graduation ─────────────────────────────────────────────────────

  /**
   * Boot sweep: find DELIVERED follow-up orders that never graduated into the
   * orders table (graduation threw after the DELIVERED status committed) and
   * retry them. Also retries cart-origin follow-ups that graduated via the
   * follow-up pipeline.
   */
  /**
   * Retry orphaned follow-up graduations. Called on boot and can be
   * triggered manually. Cart order graduations are handled separately
   * by CartOrdersService.retryFailedGraduations().
   */
  async retryFailedGraduations(): Promise<void> {
    const orphaned = await this.db.execute<{ id: string }>(sql`
      SELECT fo.id
      FROM follow_up_orders fo
      WHERE fo.status = 'DELIVERED'
        AND fo.deleted_at IS NULL
        AND fo.graduated_order_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM orders o
          WHERE o.is_follow_up = true
            AND o.customer_phone_hash = fo.customer_phone_hash
            AND (
              (fo.source_order_id IS NOT NULL AND o.follow_up_source_order_id = fo.source_order_id)
              OR (fo.cart_id IS NOT NULL AND o.cart_id = fo.cart_id)
            )
        )
      LIMIT 200
    `);

    if (orphaned.length === 0) return;

    this.logger.log(`Retrying graduation for ${orphaned.length} orphaned follow-up order(s)`);
    let succeeded = 0;
    for (const row of orphaned) {
      try {
        await this.graduateToOrders(row.id);
        succeeded++;
      } catch (err) {
        this.logger.error(`Retry graduation failed for follow-up ${row.id}: ${err instanceof Error ? err.message : err}`);
      }
    }
    this.logger.log(`Follow-up graduation retry: ${succeeded}/${orphaned.length} succeeded`);
  }

  private async graduateToOrders(followUpOrderId: string, actorId?: string) {
    const [fuOrder] = await this.db
      .select()
      .from(schema.followUpOrders)
      .where(eq(schema.followUpOrders.id, followUpOrderId))
      .limit(1);
    if (!fuOrder) return;

    // Graduation guard: if already graduated, skip (prevents double-graduation).
    if (fuOrder.graduatedOrderId) {
      this.logger.warn(`Follow-up order ${followUpOrderId} already graduated to ${fuOrder.graduatedOrderId}, skipping.`);
      return;
    }

    // One orders table (0372): the follow-up order IS an orders row; graduation
    // marks it instead of copying it. A graduation skipped as a duplicate still
    // stores the other order's id in graduated_order_id (kept by the view).
    const merged = await isFollowUpMerged(this.db as never);

    const fuItems = await this.db
      .select()
      .from(schema.followUpOrderItems)
      .where(eq(schema.followUpOrderItems.followUpOrderId, followUpOrderId));

    // Dedup guard: skip graduation if the same phone+product already has a live
    // order within 14 days (same guard as cart graduation). Broadened 2026-08-18
    // from DELIVERED/REMITTED-only to ANY live status so an in-flight duplicate
    // (e.g. edge-form order still at CS_ENGAGED) also blocks a graduating copy.
    // Excludes this follow-up's own graduated copy (source_follow_up_order_id).
    // Per-company switch: DUPLICATE_RULES.graduationGuard (on/off + window).
    const graduationGuard = (await this.duplicateRules.forBranch(fuOrder.branchId)).graduationGuard;
    if (graduationGuard.enabled && fuOrder.customerPhoneHash && fuItems.length > 0) {
      const fourteenDaysAgo = new Date(Date.now() - graduationGuard.windowDays * 24 * 60 * 60 * 1000);
      const productIds = fuItems.map((i) => i.productId).filter(Boolean) as string[];
      if (productIds.length > 0) {
        // Check all 3 tables for existing live orders with same phone+product.
        // Previously only checked `orders` — a cart order and follow-up order for
        // the same customer could both graduate without triggering the guard.
        const [existingOrder] = await this.db
          .select({ id: schema.orders.id })
          .from(schema.orders)
          .innerJoin(schema.orderItems, eq(schema.orderItems.orderId, schema.orders.id))
          .where(
            and(
              eq(schema.orders.customerPhoneHash, fuOrder.customerPhoneHash),
              notInArray(schema.orders.status, ['CANCELLED', 'DELETED']),
              isNull(schema.orders.deletedAt),
              // This follow-up's own graduated copy must never count as a dup.
              sql`${schema.orders.sourceFollowUpOrderId} IS DISTINCT FROM ${followUpOrderId}`,
              ne(schema.orders.id, followUpOrderId),
              // Nor its frozen SOURCE order: originals stay live (CS_ENGAGED,
              // CONFIRMED…) by design, so matching them skipped every follow-up
              // delivered within 14 days of its original and credited the
              // delivery to nobody.
              ...(fuOrder.sourceOrderId
                ? [sql`${schema.orders.id} IS DISTINCT FROM ${fuOrder.sourceOrderId}`]
                : []),
              gte(schema.orders.createdAt, fourteenDaysAgo),
              inArray(schema.orderItems.productId, productIds),
            ),
          )
          .limit(1);
        if (existingOrder) {
          this.logger.warn(
            `Follow-up order ${followUpOrderId} skipped graduation: duplicate delivery found (order ${existingOrder.id}) for same phone+product`,
          );
          // Mark as graduation-blocked so retryFailedGraduations() doesn't retry forever
          await withActor(this.db, { id: actorId ?? SYSTEM_ACTOR_ID }, async (tx) => {
            await tx.update(schema.followUpOrders)
              .set({ graduatedOrderId: existingOrder.id, updatedAt: new Date() })
              .where(eq(schema.followUpOrders.id, followUpOrderId));
          });
          return;
        }

        // Also check cart_orders for same phone+product in any live status
        const [existingCartOrder] = await this.db
          .select({ id: schema.cartOrders.id })
          .from(schema.cartOrders)
          .innerJoin(schema.cartOrderItems, eq(schema.cartOrderItems.cartOrderId, schema.cartOrders.id))
          .where(
            and(
              eq(schema.cartOrders.customerPhoneHash, fuOrder.customerPhoneHash),
              notInArray(schema.cartOrders.status, ['CANCELLED', 'DELETED']),
              isNull(schema.cartOrders.deletedAt),
              gte(schema.cartOrders.createdAt, fourteenDaysAgo),
              inArray(schema.cartOrderItems.productId, productIds),
            ),
          )
          .limit(1);
        if (existingCartOrder) {
          this.logger.warn(
            `Follow-up order ${followUpOrderId} skipped graduation: duplicate cart order found (${existingCartOrder.id}) for same phone+product`,
          );
          // Mark graduatedOrderId to prevent retryFailedGraduations() from retrying forever.
          // Uses the cart order's ID (no FK constraint on this column).
          await withActor(this.db, { id: actorId ?? SYSTEM_ACTOR_ID }, async (tx) => {
            await tx.update(schema.followUpOrders)
              .set({ graduatedOrderId: existingCartOrder.id, updatedAt: new Date() })
              .where(eq(schema.followUpOrders.id, followUpOrderId));
          });
          return;
        }

        // Also check other follow_up_orders (exclude self) in any live status
        const [existingFuOrder] = await this.db
          .select({ id: schema.followUpOrders.id })
          .from(schema.followUpOrders)
          .innerJoin(schema.followUpOrderItems, eq(schema.followUpOrderItems.followUpOrderId, schema.followUpOrders.id))
          .where(
            and(
              ne(schema.followUpOrders.id, followUpOrderId),
              eq(schema.followUpOrders.customerPhoneHash, fuOrder.customerPhoneHash),
              notInArray(schema.followUpOrders.status, ['CANCELLED', 'DELETED']),
              isNull(schema.followUpOrders.deletedAt),
              gte(schema.followUpOrders.createdAt, fourteenDaysAgo),
              inArray(schema.followUpOrderItems.productId, productIds),
            ),
          )
          .limit(1);
        if (existingFuOrder) {
          this.logger.warn(
            `Follow-up order ${followUpOrderId} skipped graduation: duplicate follow-up order found (${existingFuOrder.id}) for same phone+product`,
          );
          await withActor(this.db, { id: actorId ?? SYSTEM_ACTOR_ID }, async (tx) => {
            await tx.update(schema.followUpOrders)
              .set({ graduatedOrderId: existingFuOrder.id, updatedAt: new Date() })
              .where(eq(schema.followUpOrders.id, followUpOrderId));
          });
          return;
        }
      }
    }

    if (merged) {
      await this.graduateInPlace(fuOrder, actorId);
      return;
    }

    // Graduated follow-up copies use 'graduated_follow_up' to distinguish them
    // from manually-created delivered follow-ups ('delivered_follow_up').
    const resolvedOrderSource = 'graduated_follow_up';
    // Always use the follow-up order's own createdAt so the graduated copy
    // appears in the same date range as the follow-up, keeping date-filtered
    // counts consistent between follow_up_orders and orders tables.
    const resolvedCreatedAt: Date = fuOrder.createdAt;

    // Use the real actor who triggered the DELIVERED transition when available,
    // falling back to SYSTEM_ACTOR_ID for boot-time retries.
    const graduatedOrderId = await withActor(this.db, { id: actorId ?? SYSTEM_ACTOR_ID }, async (tx) => {
      // Insert into orders table as a delivered follow-up order
      const [graduated] = await tx
        .insert(schema.orders)
        .values({
          // Always preserve MB attribution — follow-up delivered orders
          // are credited to the original Media Buyer (CEO directive 2026-06-19).
          campaignId: fuOrder.campaignId,
          mediaBuyerId: fuOrder.mediaBuyerId,
          assignedCsId: fuOrder.assignedCsId,
          logisticsProviderId: fuOrder.logisticsProviderId,
          logisticsLocationId: fuOrder.logisticsLocationId,
          riderId: fuOrder.riderId,
          status: 'DELIVERED',
          items: fuOrder.items,
          customerName: fuOrder.customerName,
          customerPhoneHash: fuOrder.customerPhoneHash,
          customerPhone: fuOrder.customerPhone,
          customerAddress: fuOrder.customerAddress,
          deliveryAddress: fuOrder.deliveryAddress,
          totalAmount: fuOrder.totalAmount,
          // Carry the follow-up order's currency onto the graduated orders copy.
          currencyCode: fuOrder.currencyCode ?? 'NGN',
          landedCost: fuOrder.landedCost,
          deliveryFee: fuOrder.deliveryFee,
          deliveryNotes: fuOrder.deliveryNotes,
          deliveryState: fuOrder.deliveryState,
          customerGender: fuOrder.customerGender,
          preferredDeliveryDate: fuOrder.preferredDeliveryDate,
          paymentMethod: fuOrder.paymentMethod,
          paymentStatus: fuOrder.paymentStatus,
          paymentReference: fuOrder.paymentReference,
          paymentProvider: fuOrder.paymentProvider,
          customerEmail: fuOrder.customerEmail,
          orderSource: resolvedOrderSource,
          customFields: fuOrder.customFields,
          branchId: fuOrder.branchId,
          servicingBranchId: fuOrder.servicingBranchId,
          cartId: fuOrder.cartId,
          deliveryProofUrl: fuOrder.deliveryProofUrl,
          deliveryDiscountAmount: fuOrder.deliveryDiscountAmount,
          deliveryOtp: fuOrder.deliveryOtp,
          deliveryGpsLat: fuOrder.deliveryGpsLat,
          deliveryGpsLng: fuOrder.deliveryGpsLng,
          createdAt: resolvedCreatedAt,
          isFollowUp: true,
          isDeliveredFollowUp: true,
          followUpSourceOrderId: fuOrder.sourceOrderId,
          sourceFollowUpOrderId: followUpOrderId,
          confirmedAt: fuOrder.confirmedAt,
          allocatedAt: fuOrder.allocatedAt,
          dispatchedAt: fuOrder.dispatchedAt,
          deliveredAt: fuOrder.deliveredAt,
        })
        .returning({ id: schema.orders.id });

      // Link back: set graduatedOrderId on the source follow-up order.
      if (graduated) {
        await tx
          .update(schema.followUpOrders)
          .set({ graduatedOrderId: graduated.id, updatedAt: new Date() })
          .where(eq(schema.followUpOrders.id, followUpOrderId));
      }

      if (graduated && fuItems.length > 0) {
        await tx.insert(schema.orderItems).values(
          fuItems.map((item) => ({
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
        // Copy the full follow-up journey timeline into the graduated order.
        // follow_up_order_timeline_events uses a plain text column, but
        // order_timeline_events uses a strict enum — filter out any
        // event types that don't exist in the enum (e.g. CS_COMMENT,
        // ORDER_DETAILS_UPDATED stored by older code paths).
        const fuTimeline = await tx
          .select()
          .from(schema.followUpOrderTimelineEvents)
          .where(eq(schema.followUpOrderTimelineEvents.followUpOrderId, followUpOrderId))
          .orderBy(asc(schema.followUpOrderTimelineEvents.createdAt));

        const validTimeline = fuTimeline.filter((t) => VALID_TIMELINE_EVENT_TYPES.has(t.eventType));
        if (validTimeline.length > 0) {
          await tx.insert(schema.orderTimelineEvents).values(
            validTimeline.map((t) => ({
              orderId: graduated.id,
              eventType: t.eventType as (typeof schema.orderTimelineEvents.$inferInsert)['eventType'],
              actorId: t.actorId,
              actorName: t.actorName,
              description: t.description,
              metadata: t.metadata,
              branchId: t.branchId,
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
          description: `Order graduated from follow-up (${formatOrderNumber(fuOrder.orderNumber, await this.resolveOrderPrefix(fuOrder))}).`,
          metadata: { followUpOrderId, sourceOrderId: fuOrder.sourceOrderId },
          branchId: fuOrder.servicingBranchId,
        });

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
              name: fuOrder.customerName,
              address: fuOrder.customerAddress ?? undefined,
            },
            lineItems,
            taxRate: null,
            totalAmount: totalAmount.toFixed(2),
            dueDate: null,
            status: 'DRAFT',
          });
        }
      }

      return graduated?.id ?? null;
    });

    this.logger.log(`Follow-up order ${followUpOrderId} graduated to orders table`);

    // Deduct stock + post the sale to the GL — exactly once per graduation.
    // Graduation inserts directly into the orders table, bypassing
    // orders.transitionStatus (which normally handles delivery stock + GL), so
    // this block closes that gap. Runs after the tx commits; guarded against
    // double-deduction by the graduation status/link set inside the tx (a
    // re-run short-circuits earlier). Non-fatal — a stock/GL problem must never
    // block graduation. Note: many follow-up orders have logisticsLocationId
    // = null (they were never allocated to a location), in which case the
    // deduction is skipped with a warning rather than throwing.
    if (graduatedOrderId) {
      await this.applyGraduationStockAndLedger(graduatedOrderId, fuOrder.logisticsLocationId, fuOrder.deliveredAt);
    }
  }

  /**
   * Graduation after the move to one orders table (0372): the follow-up order
   * row is the sale. Marking it graduated (graduated_at) makes it visible in
   * `orders` exactly as the copy used to be, with the copy's markers
   * (order_source 'graduated_follow_up', is_follow_up, is_delivered_follow_up)
   * and the copy's side effects: timeline entry, invoice, stock + ledger.
   * MB attribution, dates and the source-order link are already on the row.
   */
  private async graduateInPlace(fuOrder: typeof schema.followUpOrders.$inferSelect, actorId?: string) {
    const followUpOrderId = fuOrder.id;
    const done = await withActor(this.db, { id: actorId ?? SYSTEM_ACTOR_ID }, async (tx) => {
      const marked = (await tx.execute(sql`
        UPDATE all_orders
        SET graduated_at = now(),
            is_follow_up = true,
            is_delivered_follow_up = true,
            order_source = 'graduated_follow_up',
            updated_at = now()
        WHERE id = ${followUpOrderId}::uuid AND pipeline = 'follow_up' AND graduated_at IS NULL
        RETURNING id
      `)) as unknown as Array<{ id: string }>;
      if (marked.length === 0) return false; // graduated concurrently

      await tx.insert(schema.orderTimelineEvents).values({
        orderId: followUpOrderId,
        eventType: 'ORDER_DELIVERED' as const,
        actorId: null,
        actorName: 'System',
        description: `Order graduated from follow-up (${formatOrderNumber(fuOrder.orderNumber, await this.resolveOrderPrefix(fuOrder))}).`,
        metadata: { followUpOrderId, sourceOrderId: fuOrder.sourceOrderId, inPlace: true },
        branchId: fuOrder.servicingBranchId,
      });
      return true;
    });
    if (!done) {
      this.logger.warn(`Follow-up order ${followUpOrderId} was graduated concurrently, skipping side effects.`);
      return;
    }
    // Invoice: the CONFIRMED step normally created it already (idempotent).
    try {
      await this.autoCreateInvoiceForFollowUpOrder(followUpOrderId, fuOrder);
    } catch (err) {
      this.logger.warn(`Invoice on graduation for follow-up order ${followUpOrderId} failed: ${err instanceof Error ? err.message : err}`);
    }
    this.logger.log(`Follow-up order ${followUpOrderId} graduated in place`);
    await this.applyGraduationStockAndLedger(followUpOrderId, fuOrder.logisticsLocationId, fuOrder.deliveredAt);
  }

  /**
   * Post-graduation delivery side effects: single stock deduction + GL sale.
   * Mirror of the cart-orders graduation helper. Never throws — logs and moves
   * on. Exactly-once is guaranteed by the caller's graduation guard.
   */
  private async applyGraduationStockAndLedger(
    orderId: string,
    logisticsLocationId: string | null,
    deliveredAt?: Date | string | null,
  ): Promise<void> {
    if (!logisticsLocationId) {
      this.logger.warn(
        `Graduated follow-up order ${orderId} has no logisticsLocationId — skipping stock deduction; needs manual inventory reconciliation.`,
      );
      return;
    }

    const systemActor = { id: SYSTEM_ACTOR_ID } as SessionUser;

    // Owner 2026-12-07: deliveries before GRADUATION_STOCK_RETRY_FROM had their
    // stock corrected by hand. A late graduation of one still graduates and
    // posts its invoice, without taking the units again (same rule as cart).
    if (stockAlreadyHandledByHand(deliveredAt)) {
      this.logger.warn(
        `Graduated follow-up order ${orderId} was delivered before ${GRADUATION_STOCK_RETRY_FROM}: stock not deducted (corrected by hand), invoice still posted.`,
      );
    } else try {
      // Capture the real FIFO landed cost of the batches consumed and stamp it
      // onto the graduated orders row. postSalesInvoice reads orders.landedCost
      // and only posts the Dr COGS / Cr Stock pair when it is > 0 — without this
      // stamp a graduated follow-up order recorded 100% margin (Pillar 3 breach).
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
        `Follow-up graduation stock deduction failed for order ${orderId}: ${err instanceof Error ? err.message : err}`,
      );
    }

    try {
      await this.generalLedger.postSalesInvoice(orderId, systemActor);
    } catch (err) {
      this.logger.warn(
        `Follow-up graduation GL sales-invoice post failed for order ${orderId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  // ── Transfer Follow-Up Order Between Branches ──────────────────────

  /**
   * Transfer a follow-up order to a different servicing branch.
   * HoCS / SuperAdmin / Admin only. Resets assignedCsId (new branch = new closer).
   */
  /**
   * Redistribute unprocessed follow-up orders from a deactivated branch to remaining active branches.
   * Only moves orders in UNPROCESSED/CS_ASSIGNED status (no work done yet).
   */
  async redistributeFromBranch(branchId: string, actor?: SessionUser): Promise<number> {
    const excludedIds = await this.getExcludedIds();
    // Get eligible target branches (active + not excluded)
    const targetBranches = (await this.db
      .select({ id: schema.branches.id })
      .from(schema.branches)
      .where(and(
        eq(schema.branches.status, 'ACTIVE'),
        sql`(${schema.branches.groupId} IS NULL OR ${schema.branches.groupId} IN (SELECT id FROM branch_groups WHERE status = 'ACTIVE'))`,
      )))
      .map((r) => r.id)
      .filter((id) => id !== branchId && !excludedIds.has(id));

    if (targetBranches.length === 0) {
      this.logger.warn(`redistributeFromBranch: no eligible target branches for ${branchId}`);
      return 0;
    }

    // Find unprocessed orders on the deactivated branch
    const orders = await this.db
      .select({ id: schema.followUpOrders.id })
      .from(schema.followUpOrders)
      .where(
        and(
          eq(schema.followUpOrders.servicingBranchId, branchId),
          inArray(schema.followUpOrders.status, ['UNPROCESSED', 'CS_ASSIGNED']),
          isNull(schema.followUpOrders.deletedAt),
        ),
      );

    if (orders.length === 0) return 0;

    // Round-robin redistribute — wrap in withActor for audit trail
    const doRedistribute = async (db: typeof this.db) => {
      for (let i = 0; i < orders.length; i++) {
        const targetBranch = targetBranches[i % targetBranches.length]!;
        await db
          .update(schema.followUpOrders)
          .set({
            servicingBranchId: targetBranch,
            assignedCsId: null, // Clear assignment — new branch = new closer
            updatedAt: new Date(),
          })
          .where(eq(schema.followUpOrders.id, orders[i]!.id));
      }
    };
    await withActor(this.db, actor ?? { id: SYSTEM_ACTOR_ID }, async (tx) => doRedistribute(tx));

    this.logger.log(`Redistributed ${orders.length} follow-up orders from branch ${branchId} to ${targetBranches.length} branches`);
    return orders.length;
  }

  /**
   * Company-isolation guard for SINGLE follow-up-order operations. Mirrors
   * `OrdersService.assertOrderInCompanyScope` but reads the `follow_up_orders`
   * table, which carries the same marketing/servicing branch pair. The list
   * queries here are scoped by `effectiveBranchIds`; the by-id paths were not.
   */
  /**
   * Batch form of {@link assertFollowUpOrderInCompanyScope} for the bulk
   * follow-up endpoints (id arrays up to 2000). One query for the batch; refuses
   * the whole batch if any id is outside the caller's company.
   */
  async assertFollowUpOrdersInCompanyScope(
    orderIds: string[],
    effectiveBranchIds: string[] | null | undefined,
  ): Promise<void> {
    if (effectiveBranchIds == null) return; // org-wide caller
    if (orderIds.length === 0) return;

    const ids = [...new Set(orderIds)];
    const rows = await this.db
      .select({
        id: schema.followUpOrders.id,
        branchId: schema.followUpOrders.branchId,
        servicingBranchId: schema.followUpOrders.servicingBranchId,
      })
      .from(schema.followUpOrders)
      .where(inArray(schema.followUpOrders.id, ids));

    const scoped = new Set(effectiveBranchIds);
    const admitted = new Set(
      rows
        .filter(
          (r) =>
            (r.branchId != null && scoped.has(r.branchId)) ||
            (r.servicingBranchId != null && scoped.has(r.servicingBranchId)),
        )
        .map((r) => r.id),
    );
    const rejected = ids.filter((id) => !admitted.has(id));
    if (rejected.length > 0) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: `${rejected.length} of ${ids.length} order(s) are not in your company.`,
      });
    }
  }

  async assertFollowUpOrderInCompanyScope(
    orderId: string,
    effectiveBranchIds: string[] | null | undefined,
  ): Promise<void> {
    if (effectiveBranchIds == null) return;

    const rows = await this.db
      .select({
        branchId: schema.followUpOrders.branchId,
        servicingBranchId: schema.followUpOrders.servicingBranchId,
      })
      .from(schema.followUpOrders)
      .where(eq(schema.followUpOrders.id, orderId))
      .limit(1);

    const row = rows[0];
    if (!row) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Follow-up order not found' });
    }

    assertEntityInScopeAny([row.branchId, row.servicingBranchId], effectiveBranchIds, {
      message: 'This order is not in your company.',
    });
  }

  async transferFollowUpOrder(orderId: string, targetBranchId: string, actor: SessionUser) {
    const [order] = await this.db
      .select({ id: schema.followUpOrders.id, servicingBranchId: schema.followUpOrders.servicingBranchId, status: schema.followUpOrders.status })
      .from(schema.followUpOrders)
      .where(and(eq(schema.followUpOrders.id, orderId), isNull(schema.followUpOrders.deletedAt)))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Follow-up order not found' });

    // Validate target branch exists
    const [branch] = await this.db
      .select({ id: schema.branches.id, name: schema.branches.name })
      .from(schema.branches)
      .where(eq(schema.branches.id, targetBranchId))
      .limit(1);
    if (!branch) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Target branch not found' });

    if (order.servicingBranchId === targetBranchId) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Order is already in this branch' });
    }

    await withActor(this.db, actor, async (tx) => {
      await tx
        .update(schema.followUpOrders)
        .set({
          servicingBranchId: targetBranchId,
          assignedCsId: null, // Reset — new branch means new closer
          status: order.status === 'CS_ASSIGNED' ? 'UNPROCESSED' : order.status,
          updatedAt: new Date(),
        })
        .where(eq(schema.followUpOrders.id, orderId));

      await tx.insert(schema.followUpOrderTimelineEvents).values({
        followUpOrderId: orderId,
        eventType: 'ORDER_MANUALLY_ASSIGNED',
        actorId: actor.id,
        actorName: actor.name,
        description: `Transferred to ${branch.name} by ${actor.name ?? 'unknown'}.`,
        metadata: { targetBranchId, targetBranchName: branch.name, previousBranchId: order.servicingBranchId },
        branchId: targetBranchId,
      });
    });

    return { success: true };
  }

  /**
   * Bulk-transfer follow-up orders to a different branch. One DB transaction
   * per order (so partial success is possible). Emits `bulk:progress` via
   * WebSocket so the client can show a live progress bar.
   */
  async bulkTransferFollowUpOrders(
    orderIds: string[],
    targetBranchId: string,
    actor: SessionUser,
    /** Socket event key the client listens on — lets the same emitter serve multiple bulk actions. */
    progressEvent = 'bulk:progress',
  ) {
    // Validate target branch once
    const [branch] = await this.db
      .select({ id: schema.branches.id, name: schema.branches.name })
      .from(schema.branches)
      .where(eq(schema.branches.id, targetBranchId))
      .limit(1);
    if (!branch) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Target branch not found' });

    // Fetch all orders in one query
    const orders = await this.db
      .select({
        id: schema.followUpOrders.id,
        servicingBranchId: schema.followUpOrders.servicingBranchId,
        status: schema.followUpOrders.status,
      })
      .from(schema.followUpOrders)
      .where(and(inArray(schema.followUpOrders.id, orderIds), isNull(schema.followUpOrders.deletedAt)));
    const orderMap = new Map(orders.map((o) => [o.id, o]));

    const total = orderIds.length;
    let succeeded = 0;
    let failed = 0;
    const errors: string[] = [];

    const emitProgress = (status: 'running' | 'complete' | 'error') => {
      this.events.emitToUser(actor.id, progressEvent, {
        label: 'Moving orders to branch',
        total,
        completed: succeeded,
        failed,
        status,
        errors: errors.length > 0 ? errors.slice(-5) : undefined,
      });
    };

    emitProgress('running');

    for (const orderId of orderIds) {
      const order = orderMap.get(orderId);
      if (!order) {
        failed++;
        errors.push('Order not found');
        emitProgress('running');
        continue;
      }
      if (order.servicingBranchId === targetBranchId) {
        failed++;
        errors.push('Order is already in this branch');
        emitProgress('running');
        continue;
      }
      try {
        await withActor(this.db, actor, async (tx) => {
          await tx
            .update(schema.followUpOrders)
            .set({
              servicingBranchId: targetBranchId,
              assignedCsId: null,
              status: order.status === 'CS_ASSIGNED' ? 'UNPROCESSED' : order.status,
              updatedAt: new Date(),
            })
            .where(eq(schema.followUpOrders.id, orderId));
          await tx.insert(schema.followUpOrderTimelineEvents).values({
            followUpOrderId: orderId,
            eventType: 'ORDER_MANUALLY_ASSIGNED',
            actorId: actor.id,
            actorName: actor.name,
            description: `Transferred to ${branch.name} by ${actor.name ?? 'unknown'}.`,
            metadata: { targetBranchId, targetBranchName: branch.name, previousBranchId: order.servicingBranchId },
            branchId: targetBranchId,
          });
        });
        succeeded++;
      } catch {
        failed++;
        errors.push(`Failed to transfer order`);
      }
      emitProgress('running');
    }

    const finalStatus = failed === total ? 'error' : 'complete';
    emitProgress(finalStatus);

    return { succeeded, failed, total };
  }

  /**
   * Bulk-transition follow-up orders to a new status with per-item WebSocket
   * progress. Mirrors `transitionFollowUpOrderStatus` but avoids N parallel
   * HTTP requests from the client. Returns succeeded IDs so the router can
   * handle side-effects (invoice generation) in bulk.
   */
  async bulkTransitionFollowUpOrders(
    orderIds: string[],
    newStatus: string,
    actor: SessionUser,
    note?: string,
    metadata?: Record<string, unknown>,
  ) {
    const total = orderIds.length;
    let succeeded = 0;
    let failed = 0;
    const errors: string[] = [];
    const succeededIds: string[] = [];
    const label = 'Transitioning orders';

    const emitProgress = (status: 'running' | 'complete' | 'error') => {
      this.events.emitToUser(actor.id, 'bulk:progress', {
        label, total, completed: succeeded, failed, status,
        errors: errors.length > 0 ? errors.slice(-5) : undefined,
      });
    };

    emitProgress('running');

    for (const orderId of orderIds) {
      try {
        await this.transitionFollowUpOrderStatus(orderId, newStatus, actor, note, metadata);
        succeeded++;
        succeededIds.push(orderId);
      } catch (err) {
        failed++;
        errors.push(err instanceof Error ? err.message : 'Failed to transition order');
      }
      emitProgress('running');
    }

    const finalStatus = failed === total ? 'error' : 'complete';
    emitProgress(finalStatus);

    return { succeeded, failed, total, succeededIds };
  }

  // ── Unfreeze Order ─────────────────────────────────────────────────

  /**
   * Unfreeze a source order so CS can resume working on it.
   * CEO directive 2026-06-23: follow-up copies are NO LONGER deleted on unfreeze.
   * Both the original order and the follow-up continue independently — "both CS working on them".
   */
  async unfreezeOrder(orderId: string, actor: SessionUser, reason?: string) {
    const [order] = await this.db
      .select({ id: schema.orders.id, frozenForFollowUp: schema.orders.frozenForFollowUp, orderNumber: schema.orders.orderNumber })
      .from(schema.orders)
      .where(eq(schema.orders.id, orderId))
      .limit(1);
    if (!order) throw new TRPCError({ code: 'NOT_FOUND', message: 'Order not found' });
    if (!order.frozenForFollowUp) throw new TRPCError({ code: 'BAD_REQUEST', message: 'Order is not frozen' });

    // Check if a follow-up copy exists for this order
    const [followUpCopy] = await this.db
      .select({ id: schema.followUpOrders.id })
      .from(schema.followUpOrders)
      .where(eq(schema.followUpOrders.sourceOrderId, orderId))
      .limit(1);
    const hasFollowUp = !!followUpCopy;

    await withActor(this.db, actor, async (tx) => {
      // Unfreeze the source order — follow-up copies continue independently.
      await tx
        .update(schema.orders)
        .set({ frozenForFollowUp: false, updatedAt: new Date() })
        .where(eq(schema.orders.id, orderId));

      // Timeline event — only mention follow-up if a copy actually exists
      const defaultMsg = hasFollowUp
        ? 'Order unfrozen. CS can resume. Follow-up copy continues independently.'
        : 'Order unfrozen. CS can resume.';
      await tx.insert(schema.orderTimelineEvents).values({
        orderId,
        eventType: 'ORDER_UNFROZEN',
        actorId: actor.id,
        actorName: actor.name,
        description: reason ? `Order unfrozen: ${reason}` : defaultMsg,
        metadata: { unfrozenBy: actor.id, ...(reason ? { reason } : {}), hasFollowUp },
        branchId: null,
      });
    });

    return { success: true };
  }

  // ── Bulk Freeze / Unfreeze (CEO directive 2026-06-23) ─────────────

  /**
   * Freeze multiple orders. Blocks all status transitions, assignments, and edits.
   * Permission-gated: `orders.freeze` (CS group, SuperAdmin default).
   */
  async bulkFreezeOrders(orderIds: string[], actor: SessionUser, reason?: string) {
    if (orderIds.length === 0) return { results: [], succeeded: 0, failed: 0, total: 0 };

    // Batch-fetch all orders in one query
    const orders = await this.db
      .select({ id: schema.orders.id, frozenForFollowUp: schema.orders.frozenForFollowUp })
      .from(schema.orders)
      .where(inArray(schema.orders.id, orderIds));
    const orderMap = new Map(orders.map((o) => [o.id, o]));

    const results: Array<{ orderId: string; success: boolean; error?: string }> = [];
    const eligibleIds: string[] = [];

    for (const orderId of orderIds) {
      const order = orderMap.get(orderId);
      if (!order) {
        results.push({ orderId, success: false, error: 'Order not found' });
      } else if (order.frozenForFollowUp) {
        results.push({ orderId, success: false, error: 'Order is already frozen' });
      } else {
        eligibleIds.push(orderId);
      }
    }

    if (eligibleIds.length > 0) {
      // Single transaction for all eligible orders
      await withActor(this.db, actor, async (tx) => {
        await tx
          .update(schema.orders)
          .set({ frozenForFollowUp: true, updatedAt: new Date() })
          .where(inArray(schema.orders.id, eligibleIds));

        await tx.insert(schema.orderTimelineEvents).values(
          eligibleIds.map((orderId) => ({
            orderId,
            eventType: 'ORDER_FROZEN' as const,
            actorId: actor.id,
            actorName: actor.name,
            description: reason ? `Order frozen: ${reason}` : 'Order manually frozen by admin.',
            metadata: { frozenBy: actor.id, source: 'manual', ...(reason ? { reason } : {}) },
            branchId: null,
          })),
        );
      });

      for (const orderId of eligibleIds) {
        results.push({ orderId, success: true });
      }
    }

    return {
      results,
      succeeded: results.filter((r) => r.success).length,
      failed: results.filter((r) => !r.success).length,
      total: results.length,
    };
  }

  /**
   * Unfreeze multiple orders. Clears the frozen flag; follow-up copies (if any) continue independently.
   * Permission-gated: `orders.freeze`.
   */
  async bulkUnfreezeOrders(orderIds: string[], actor: SessionUser, reason?: string) {
    if (orderIds.length === 0) return { results: [], succeeded: 0, failed: 0, total: 0 };

    // Batch-fetch all orders + follow-up existence in parallel
    const [orders, followUpRows] = await Promise.all([
      this.db
        .select({ id: schema.orders.id, frozenForFollowUp: schema.orders.frozenForFollowUp })
        .from(schema.orders)
        .where(inArray(schema.orders.id, orderIds)),
      this.db
        .select({ sourceOrderId: schema.followUpOrders.sourceOrderId })
        .from(schema.followUpOrders)
        .where(inArray(schema.followUpOrders.sourceOrderId, orderIds)),
    ]);
    const orderMap = new Map(orders.map((o) => [o.id, o]));
    const hasFollowUpSet = new Set(followUpRows.map((r) => r.sourceOrderId).filter(Boolean));

    const results: Array<{ orderId: string; success: boolean; error?: string }> = [];
    const eligibleIds: string[] = [];

    for (const orderId of orderIds) {
      const order = orderMap.get(orderId);
      if (!order) {
        results.push({ orderId, success: false, error: 'Order not found' });
      } else if (!order.frozenForFollowUp) {
        results.push({ orderId, success: false, error: 'Order is not frozen' });
      } else {
        eligibleIds.push(orderId);
      }
    }

    if (eligibleIds.length > 0) {
      // Single transaction for all eligible orders
      await withActor(this.db, actor, async (tx) => {
        await tx
          .update(schema.orders)
          .set({ frozenForFollowUp: false, updatedAt: new Date() })
          .where(inArray(schema.orders.id, eligibleIds));

        await tx.insert(schema.orderTimelineEvents).values(
          eligibleIds.map((orderId) => {
            const hasFollowUp = hasFollowUpSet.has(orderId);
            const defaultMsg = hasFollowUp
              ? 'Order unfrozen. CS can resume. Follow-up copy continues independently.'
              : 'Order unfrozen. CS can resume.';
            return {
              orderId,
              eventType: 'ORDER_UNFROZEN' as const,
              actorId: actor.id,
              actorName: actor.name,
              description: reason ? `Order unfrozen: ${reason}` : defaultMsg,
              metadata: { unfrozenBy: actor.id, ...(reason ? { reason } : {}), hasFollowUp },
              branchId: null,
            };
          }),
        );
      });

      for (const orderId of eligibleIds) {
        results.push({ orderId, success: true });
      }
    }

    return {
      results,
      succeeded: results.filter((r) => r.success).length,
      failed: results.filter((r) => !r.success).length,
      total: results.length,
    };
  }

  // ── Frozen Guard (used by OrdersService) ───────────────────────────

  static assertNotFrozen(order: { frozenForFollowUp?: boolean }): void {
    if (order.frozenForFollowUp) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'This order is frozen. No further changes allowed.',
      });
    }
  }
}
