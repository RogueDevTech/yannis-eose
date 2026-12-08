import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { db as schema } from '@yannis/shared';
import { DRIZZLE } from './database.tokens';
import { Exclusive } from '../common/jobs/run-exclusive';

/**
 * Daily clean-up of high-volume log tables (owner 2026-12-08: keep 60 days).
 *
 * - campaign_views: each Lagos day older than 60 days is first summarised into
 *   campaign_view_daily (one row per form, see migration 0373), then its raw
 *   rows are deleted, in one transaction. Form Analytics reads both, so old
 *   periods keep views, visitors, time on page and the funnel.
 * - push_delivery_log: push send/shown/clicked rows older than 60 days.
 * - auth_sessions: sessions that expired or were signed out more than a day
 *   ago. Live sessions are never touched (they last 30 days at most).
 *
 * Notifications have their own sweep in NotificationsService (also 60 days).
 * None of these tables has a *_history trigger, so a delete writes no audit
 * copy. Plain deletes run in batches so a backlog never holds long locks.
 */
export const DATA_RETENTION_DAYS = 60;
const BATCH = 5000;
/** Safety cap per run; a first run on a big backlog finishes over a few nights. */
const MAX_DAYS_PER_RUN = 400;

const CONFIRMED_STATUSES = sql.raw(
  `('CONFIRMED','AGENT_ASSIGNED','DISPATCHED','IN_TRANSIT','DELIVERED','PARTIALLY_DELIVERED','RETURNED','RESTOCKED','WRITTEN_OFF','REMITTED')`,
);

@Injectable()
export class DataRetentionService {
  private readonly logger = new Logger(DataRetentionService.name);

  constructor(@Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>) {}

  @Cron('0 45 3 * * *')
  @Exclusive('data-retention')
  async run(): Promise<void> {
    try {
      const days = await this.summariseOldCampaignViews();
      if (days > 0) this.logger.log(`Data retention: summarised ${days} day(s) of campaign_views`);
    } catch (err) {
      this.logger.error('Data retention failed for campaign_views', err as Error);
    }

    const keep = sql.raw(`interval '${DATA_RETENTION_DAYS} days'`);
    const jobs: Array<[string, ReturnType<typeof sql>]> = [
      [
        'push_delivery_log',
        sql`DELETE FROM push_delivery_log WHERE id IN (
              SELECT id FROM push_delivery_log WHERE sent_at < now() - ${keep} LIMIT ${BATCH})`,
      ],
      [
        'auth_sessions',
        sql`DELETE FROM auth_sessions WHERE id IN (
              SELECT id FROM auth_sessions
              WHERE expires_at < now() - interval '1 day'
                 OR revoked_at < now() - interval '1 day'
              LIMIT ${BATCH})`,
      ],
    ];

    for (const [table, stmt] of jobs) {
      try {
        let total = 0;
        for (;;) {
          const res = (await this.db.execute(stmt)) as unknown as { count?: number };
          const n = Number(res.count ?? 0);
          total += n;
          if (n < BATCH) break;
        }
        if (total > 0) this.logger.log(`Data retention: removed ${total} rows from ${table}`);
      } catch (err) {
        this.logger.error(`Data retention failed for ${table}`, err as Error);
      }
    }
  }

  /**
   * Oldest day first: summarise one Lagos day of campaign_views into
   * campaign_view_daily and delete that day's raw rows, in one transaction.
   * Returns the number of days processed.
   */
  async summariseOldCampaignViews(): Promise<number> {
    let done = 0;
    while (done < MAX_DAYS_PER_RUN) {
      const rows = (await this.db.execute(sql`
        SELECT to_char(min(viewed_at AT TIME ZONE 'Africa/Lagos')::date, 'YYYY-MM-DD') AS day
        FROM campaign_views
        WHERE viewed_at < (((now() AT TIME ZONE 'Africa/Lagos')::date - ${DATA_RETENTION_DAYS}::int)::timestamp AT TIME ZONE 'Africa/Lagos')
      `)) as unknown as Array<{ day: string | null }>;
      const day = rows[0]?.day;
      if (!day) break;
      await this.summariseCampaignViewDay(day);
      done++;
    }
    return done;
  }

  /** Summarise + delete one Lagos day (YYYY-MM-DD) of campaign_views. */
  async summariseCampaignViewDay(day: string): Promise<void> {
    const start = sql`(${day}::date)::timestamp AT TIME ZONE 'Africa/Lagos'`;
    const end = sql`(${day}::date + 1)::timestamp AT TIME ZONE 'Africa/Lagos'`;
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`
        WITH v AS (
          SELECT campaign_id, media_buyer_id, branch_id, session_id, dwell_ms
          FROM campaign_views WHERE viewed_at >= ${start} AND viewed_at < ${end}
        ),
        s AS (SELECT DISTINCT campaign_id, media_buyer_id, branch_id, session_id FROM v),
        agg AS (
          SELECT campaign_id, media_buyer_id, branch_id,
                 count(*)::int AS views,
                 count(DISTINCT session_id)::int AS visitors,
                 coalesce(sum(dwell_ms), 0)::bigint AS dwell_sum_ms,
                 count(dwell_ms)::int AS dwell_count
          FROM v GROUP BY campaign_id, media_buyer_id, branch_id
        ),
        c AS (
          SELECT s.campaign_id, s.media_buyer_id, s.branch_id, count(DISTINCT ca.session_id)::int AS n
          FROM s JOIN cart_abandonments ca ON ca.session_id = s.session_id AND ca.campaign_id = s.campaign_id
          WHERE ca.created_at >= ${start} AND ca.created_at < ${end}
          GROUP BY s.campaign_id, s.media_buyer_id, s.branch_id
        ),
        o AS (
          SELECT DISTINCT ON (ord.id) ord.id, ord.status::text AS status, s.campaign_id, s.media_buyer_id, s.branch_id
          FROM s JOIN orders ord ON ord.session_id = s.session_id AND ord.campaign_id = s.campaign_id
          WHERE ord.status <> 'DELETED' AND ord.created_at >= ${start} AND ord.created_at < ${end}
        ),
        og AS (
          SELECT campaign_id, media_buyer_id, branch_id,
                 count(*)::int AS ordered,
                 (count(*) FILTER (WHERE status IN ${CONFIRMED_STATUSES}))::int AS confirmed,
                 (count(*) FILTER (WHERE status IN ('DELIVERED','REMITTED')))::int AS delivered
          FROM o GROUP BY campaign_id, media_buyer_id, branch_id
        )
        INSERT INTO campaign_view_daily
          (id, day, campaign_id, media_buyer_id, branch_id, views, visitors, dwell_sum_ms, dwell_count,
           started_cart, ordered, confirmed, delivered)
        SELECT uuidv7(), ${day}::date, agg.campaign_id, agg.media_buyer_id, agg.branch_id,
               agg.views, agg.visitors, agg.dwell_sum_ms, agg.dwell_count,
               coalesce(c.n, 0), coalesce(og.ordered, 0), coalesce(og.confirmed, 0), coalesce(og.delivered, 0)
        FROM agg
        LEFT JOIN c ON c.campaign_id = agg.campaign_id
          AND c.media_buyer_id IS NOT DISTINCT FROM agg.media_buyer_id
          AND c.branch_id IS NOT DISTINCT FROM agg.branch_id
        LEFT JOIN og ON og.campaign_id = agg.campaign_id
          AND og.media_buyer_id IS NOT DISTINCT FROM agg.media_buyer_id
          AND og.branch_id IS NOT DISTINCT FROM agg.branch_id
        ON CONFLICT ON CONSTRAINT campaign_view_daily_key DO UPDATE SET
          views = campaign_view_daily.views + EXCLUDED.views,
          visitors = campaign_view_daily.visitors + EXCLUDED.visitors,
          dwell_sum_ms = campaign_view_daily.dwell_sum_ms + EXCLUDED.dwell_sum_ms,
          dwell_count = campaign_view_daily.dwell_count + EXCLUDED.dwell_count,
          started_cart = campaign_view_daily.started_cart + EXCLUDED.started_cart,
          ordered = campaign_view_daily.ordered + EXCLUDED.ordered,
          confirmed = campaign_view_daily.confirmed + EXCLUDED.confirmed,
          delivered = campaign_view_daily.delivered + EXCLUDED.delivered
      `);
      await tx.execute(sql`DELETE FROM campaign_views WHERE viewed_at >= ${start} AND viewed_at < ${end}`);
    });
  }
}
