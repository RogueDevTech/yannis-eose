import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import postgres from 'postgres';
import { resolveDatabaseUrl } from '../../database/database-url';
import { setJobLockBackend, type JobLockBackend, type JobLockHandle } from './run-exclusive';

const ACQUIRE_TIMEOUT_MS = 10_000;

/** Advisory-lock key text for a job. Single bigint key space, so it never collides with
 *  the two-int `pg_try_advisory_lock(k1, k2)` locks used for order creation. */
export function jobLockKey(name: string): string {
  return `yannis:job:${name}`;
}

/**
 * Postgres session advisory lock backend for runExclusive / @Exclusive.
 *
 * Session advisory locks belong to the connection that took them, so lock and
 * unlock must run on the same connection. The main pool (postgres.js, max 30)
 * hands out any free socket per query, so this service keeps its OWN client with
 * exactly one connection (max: 1, no idle timeout, no max lifetime): every lock
 * and unlock for every job goes over that one session. It is created lazily on
 * the first job run, so tests and scripts that never run a job open nothing.
 *
 * If the connection drops, Postgres frees every lock it held. We detect that
 * (onclose bumps a generation counter) and log it; the next acquire reconnects.
 * A crashed process likewise frees its locks at once: no TTL to tune.
 *
 * Set JOB_LOCKS_ENABLED=false to fall back to the in-process guard only.
 */
@Injectable()
export class JobLockService implements JobLockBackend, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('JobLock');
  private sql: postgres.Sql | null = null;
  /** Bumped whenever the lock connection closes (all its locks are gone). */
  private generation = 0;
  private readonly held = new Set<string>();

  onModuleInit(): void {
    if (process.env['JOB_LOCKS_ENABLED'] === 'false') {
      this.logger.warn('JOB_LOCKS_ENABLED=false: scheduled jobs use the in-process guard only');
      return;
    }
    setJobLockBackend(this);
  }

  async onModuleDestroy(): Promise<void> {
    setJobLockBackend(null);
    const sql = this.sql;
    this.sql = null;
    if (sql) await sql.end({ timeout: 5 }).catch(() => undefined);
  }

  private client(): postgres.Sql {
    if (!this.sql) {
      this.sql = postgres(resolveDatabaseUrl(), {
        max: 1,
        // idle_timeout left at its default (none). max_lifetime defaults to a
        // random 30-60 min rotation, which would silently free held locks: off.
        max_lifetime: null,
        connect_timeout: 10,
        ssl: { rejectUnauthorized: false },
        connection: { application_name: 'yannis-api-joblock' },
        onclose: () => {
          this.generation++;
          if (this.held.size > 0) {
            this.logger.warn(
              `job-lock connection closed while holding [${[...this.held].join(', ')}]: those locks are released`,
            );
          }
        },
      });
    }
    return this.sql;
  }

  async tryAcquire(name: string): Promise<JobLockHandle | null> {
    const sql = this.client();
    const key = jobLockKey(name);
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    const query = sql<{ acquired: boolean }[]>`
      SELECT pg_try_advisory_lock(hashtextextended(${key}, 0)) AS acquired
    `.then((rows) => {
      // Acquired after we already gave up: hand it straight back.
      if (timedOut && rows[0]?.acquired) {
        sql`SELECT pg_advisory_unlock(hashtextextended(${key}, 0))`.catch(() => undefined);
      }
      return rows;
    });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`lock acquire timed out after ${ACQUIRE_TIMEOUT_MS}ms`));
      }, ACQUIRE_TIMEOUT_MS);
    });

    let rows: { acquired: boolean }[];
    try {
      rows = await Promise.race([query, timeout]);
    } finally {
      clearTimeout(timer);
    }
    if (!rows[0]?.acquired) return null;

    const generation = this.generation;
    this.held.add(name);
    return {
      release: async () => {
        this.held.delete(name);
        if (generation !== this.generation) {
          this.logger.warn(`job=${name} lock was lost mid-run (connection closed)`);
          return;
        }
        try {
          const res = await sql<{ released: boolean }[]>`
            SELECT pg_advisory_unlock(hashtextextended(${key}, 0)) AS released
          `;
          if (!res[0]?.released) this.logger.warn(`job=${name} unlock found no lock held`);
        } catch (err) {
          // Connection trouble: if it dropped, Postgres has already freed the lock.
          this.logger.warn(`job=${name} unlock failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    };
  }
}
