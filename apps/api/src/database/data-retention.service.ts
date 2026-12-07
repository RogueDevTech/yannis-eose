import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { db as schema } from '@yannis/shared';
import { DRIZZLE } from './database.tokens';
import { Exclusive } from '../common/jobs/run-exclusive';

/**
 * Daily clean-up of high-volume log tables (owner 2026-12-08: keep 30 days).
 *
 * - campaign_views: raw form page views older than 30 days. Form Analytics
 *   (views, visitors, conversion) therefore only covers the last 30 days.
 * - push_delivery_log: push send/shown/clicked rows older than 30 days.
 * - auth_sessions: sessions that expired or were signed out more than a day
 *   ago. Live sessions are never touched (they last 30 days at most).
 *
 * Notifications have their own sweep in NotificationsService (also 30 days).
 * None of these tables has a *_history trigger, so a delete writes no audit
 * copy. Deletes run in batches so a big backlog never holds long locks.
 */
export const DATA_RETENTION_DAYS = 30;
const BATCH = 5000;

@Injectable()
export class DataRetentionService {
  private readonly logger = new Logger(DataRetentionService.name);

  constructor(@Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>) {}

  @Cron('0 45 3 * * *')
  @Exclusive('data-retention')
  async run(): Promise<void> {
    const keep = sql.raw(`interval '${DATA_RETENTION_DAYS} days'`);
    const jobs: Array<[string, ReturnType<typeof sql>]> = [
      [
        'campaign_views',
        sql`DELETE FROM campaign_views WHERE id IN (
              SELECT id FROM campaign_views WHERE viewed_at < now() - ${keep} LIMIT ${BATCH})`,
      ],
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
}
