import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import * as schema from '../db/index';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

type AppSchema = typeof schema;

export type MigrationLogger = Pick<Console, 'log' | 'warn' | 'error'>;

/**
 * Journal-free SQL migrations: applies every `packages/shared/drizzle/*.sql` file
 * in lexicographic order, tracked in `_yannis_applied_migrations`.
 *
 * Used by the Nest `MigrationRunnerService` on bootstrap and by the deploy CLI.
 */
export async function runSqlMigrations(options: {
  db: PostgresJsDatabase<AppSchema>;
  logger?: MigrationLogger;
  /** Override migrations directory (tests / custom layouts). */
  migrationsDir?: string | null;
  /** Directory of the caller (e.g. `__dirname` from `MigrationRunnerService`) for path resolution. */
  migrationsSearchFrom?: string;
}): Promise<void> {
  const log = options.logger ?? console;

  const autorunEnabled = process.env['MIGRATIONS_AUTORUN'] !== 'false';
  const adoptionEnabled = process.env['MIGRATIONS_ALLOW_ADOPTION'] === 'true';
  log.log(
    `Migration runner mode: autorun=${autorunEnabled ? 'enabled' : 'disabled'}, adoption=${adoptionEnabled ? 'enabled' : 'disabled'}`,
  );

  if (process.env['MIGRATIONS_AUTORUN'] === 'false') {
    log.warn('MIGRATIONS_AUTORUN=false — skipping auto-migrate. Run them manually.');
    return;
  }

  const migrationsDir =
    options.migrationsDir ??
    resolveMigrationsDirectory(options.migrationsSearchFrom);
  if (!migrationsDir) {
    log.warn('No drizzle migrations directory found — skipping auto-migrate.');
    return;
  }

  const db = options.db;

  // One runner at a time across instances: a session advisory lock held on a
  // dedicated connection for the whole run, taken before the bookkeeping table
  // is created. (A per-transaction lock is not enough: some old files carry
  // their own BEGIN/COMMIT, which would end the transaction and release it
  // early.) A second runner waits here, then sees what the first one applied.
  const lockConn = await reserveConnection(db);
  try {
    await waitForMigrationLock(lockConn, log);
    try {
      await runLocked(db, log, migrationsDir);
    } finally {
      await lockConn.unsafe('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
    }
  } finally {
    lockConn.release();
  }
}

async function runLocked(
  db: PostgresJsDatabase<AppSchema>,
  log: MigrationLogger,
  migrationsDir: string,
): Promise<void> {
  await ensureBookkeepingTable(db);

  const allFiles = listSqlFiles(migrationsDir);
  const applied = await loadAppliedSet(db);

  if (applied.size === 0 && (await schemaAlreadyProvisioned(db))) {
    const allowAdoption = process.env['MIGRATIONS_ALLOW_ADOPTION'] === 'true';
    if (!allowAdoption) {
      throw new Error(
        'Refusing implicit migration adoption: DB has schema but _yannis_applied_migrations is empty. ' +
          'Run migrations explicitly, or set MIGRATIONS_ALLOW_ADOPTION=true for a one-time adoption bootstrap.',
      );
    }
    const missingSentinels = await findAdoptionSentinelGaps(db);
    if (missingSentinels.length > 0) {
      throw new Error(
        `Refusing migration-adoption bootstrap: DB has a partial schema but _yannis_applied_migrations is empty. ` +
          `Missing required objects: ${missingSentinels.join(', ')}. ` +
          `Apply migrations manually first, then restart.`,
      );
    }
    log.warn(
      `First boot with auto-migrate, but the database already has the schema. ` +
        `Seeding _yannis_applied_migrations with ${allFiles.length} existing migration(s) ` +
        `so future deploys only run NEW files. Verify the DB matches your repo before relying on this.`,
    );
    await seedAppliedTable(db, allFiles);
    return;
  }

  await applyPending(db, log, migrationsDir, allFiles, applied);
}

async function applyPending(
  db: PostgresJsDatabase<AppSchema>,
  log: MigrationLogger,
  migrationsDir: string,
  allFiles: string[],
  applied: Set<string>,
): Promise<void> {
  const pending = allFiles.filter((name) => !applied.has(name));

  if (pending.length === 0) {
    log.log(`Migrations up to date (${applied.size} applied).`);
    return;
  }

  log.log(`Applying ${pending.length} pending migration(s)…`);
  for (const filename of pending) {
    const filepath = path.join(migrationsDir, filename);
    const sqlText = readFileSync(filepath, 'utf8');
    const startedAt = Date.now();

    const noTx = isNoTransactionMigration(sqlText);
    for (let attempt = 1; ; attempt++) {
      try {
        const ran = noTx
          ? await applyWithoutTransaction(db, filename, sqlText)
          : await applyInTransaction(db, filename, sqlText);
        log.log(ran ? `  ✓ ${filename} (${Date.now() - startedAt}ms)` : `  ↷ ${filename} already recorded — skipping`);
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // A transactional file rolled back whole, so a lock timeout or a deadlock
        // with live traffic is safe to retry after the busy moment passes.
        if (!noTx && isLockConflict(err) && attempt < MIGRATION_LOCK_ATTEMPTS) {
          log.warn(`  … ${filename}: ${msg} (attempt ${attempt}/${MIGRATION_LOCK_ATTEMPTS}), retrying in ${MIGRATION_LOCK_RETRY_DELAY_MS / 1000}s`);
          await new Promise((r) => setTimeout(r, MIGRATION_LOCK_RETRY_DELAY_MS));
          continue;
        }
        log.error(`  ✗ ${filename} failed: ${msg}`);
        throw new Error(
          `Migration ${filename} failed: ${msg}. Set MIGRATIONS_AUTORUN=false to bypass and debug manually.`,
        );
      }
    }
  }

  log.log(`Migrations complete (${pending.length} new, ${applied.size + pending.length} total).`);
}

/**
 * Cluster-wide key for the migration advisory lock. Two API instances booting
 * at once (rolling deploy, second replica) take it in turn: the second one
 * waits, then sees the file already recorded and skips it.
 */
export const MIGRATION_ADVISORY_LOCK_KEY = 74_201_363;

/**
 * First-line marker for a migration that cannot run inside a transaction
 * (`CREATE INDEX CONCURRENTLY`, `ALTER TYPE ... ADD VALUE` used in the same file).
 * Such a file may only hold plain statements separated by `;` at line ends:
 * no `$$` bodies. Write each statement idempotently (`IF NOT EXISTS`), because
 * a failure leaves the earlier statements applied.
 */
export const NO_TRANSACTION_MARKER = '-- yannis:no-transaction';

export function isNoTransactionMigration(sqlText: string): boolean {
  return sqlText.trimStart().startsWith(NO_TRANSACTION_MARKER);
}

/** Splits a no-transaction migration into statements (`;` at end of line). */
export function splitNoTransactionStatements(sqlText: string): string[] {
  if (sqlText.includes('$$')) {
    throw new Error('no-transaction migrations cannot contain $$ bodies; move them to a normal migration');
  }
  return sqlText
    .split(/;\s*(?:\r?\n|$)/)
    .map((stmt) =>
      stmt
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .trim(),
    )
    .filter((stmt) => stmt.length > 0);
}

/** Longest a transactional migration waits for a table lock before giving up (and retrying). */
export const MIGRATION_LOCK_TIMEOUT_MS = 5_000;
/** Tries per file when it hits a lock timeout or a deadlock (about 5 minutes in all). */
const MIGRATION_LOCK_ATTEMPTS = 20;
const MIGRATION_LOCK_RETRY_DELAY_MS = 10_000;

/** lock_not_available (lock_timeout) or deadlock_detected. */
export function isLockConflict(err: unknown): boolean {
  for (let e: unknown = err; e && typeof e === 'object'; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (code === '55P03' || code === '40P01') return true;
  }
  return false;
}

/** Returns false when the file is already recorded (e.g. a crashed earlier boot). */
async function applyInTransaction(
  db: PostgresJsDatabase<AppSchema>,
  filename: string,
  sqlText: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const already = (await tx.execute(
      sql`SELECT 1 FROM _yannis_applied_migrations WHERE filename = ${filename} LIMIT 1`,
    )) as unknown as unknown[];
    if (already.length > 0) return false;
    // Wait at most this long for any table lock. Without it, an ALTER queued
    // behind a long-running query makes every app query on that table queue
    // behind the ALTER: the site hangs for as long as the migration waits
    // (2026-12-07: 0365 waited 51 min behind a 12-day-old report query).
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${MIGRATION_LOCK_TIMEOUT_MS}ms'`));
    await tx.execute(sql.raw(sqlText));
    await tx.execute(sql`INSERT INTO _yannis_applied_migrations (filename) VALUES (${filename})`);
    return true;
  });
}

type ReservedSql = {
  unsafe: (query: string, params?: unknown[]) => Promise<unknown[]>;
  release: () => void;
};

/**
 * Poll pg_try_advisory_lock instead of blocking in pg_advisory_lock: a session
 * blocked in pg_advisory_lock holds a snapshot, and CREATE INDEX CONCURRENTLY in
 * the runner that holds the lock waits for every older snapshot, so the two would
 * wait on each other forever (Postgres cannot see it: one side is the client).
 */
async function waitForMigrationLock(conn: ReservedSql, log: MigrationLogger): Promise<void> {
  let announced = false;
  for (;;) {
    const rows = (await conn.unsafe('SELECT pg_try_advisory_lock($1) AS ok', [MIGRATION_ADVISORY_LOCK_KEY])) as Array<{
      ok: boolean;
    }>;
    if (rows[0]?.ok) return;
    if (!announced) {
      log.log('Another migration runner holds the lock; waiting…');
      announced = true;
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

const CONCURRENT_INDEX_RE = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+("?[\w]+"?)/i;

async function invalidIndexExists(conn: ReservedSql, name: string): Promise<boolean> {
  const rows = await conn.unsafe(
    `SELECT 1 FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
     WHERE i.relname = $1 AND i.relnamespace = 'public'::regnamespace AND NOT x.indisvalid`,
    [name],
  );
  return rows.length > 0;
}

async function reserveConnection(db: PostgresJsDatabase<AppSchema>): Promise<ReservedSql> {
  const client = (db as unknown as { $client?: { reserve?: () => Promise<ReservedSql> } }).$client;
  if (!client?.reserve) {
    throw new Error('Migration runner needs a postgres.js client with reserve()');
  }
  return client.reserve();
}

/** Runs outside a transaction (caller holds the run-wide lock). False when already recorded. */
async function applyWithoutTransaction(
  db: PostgresJsDatabase<AppSchema>,
  filename: string,
  sqlText: string,
): Promise<boolean> {
  const statements = splitNoTransactionStatements(sqlText);
  const conn = await reserveConnection(db);
  try {
    const already = await conn.unsafe('SELECT 1 FROM _yannis_applied_migrations WHERE filename = $1 LIMIT 1', [
      filename,
    ]);
    if (already.length > 0) return false;
    for (const stmt of statements) {
      const index = CONCURRENT_INDEX_RE.exec(stmt)?.[1]?.replace(/"/g, '');
      // A CONCURRENTLY build that died earlier leaves an INVALID index that
      // IF NOT EXISTS would silently keep: drop it and build again.
      if (index && (await invalidIndexExists(conn, index))) {
        await conn.unsafe(`DROP INDEX CONCURRENTLY IF EXISTS "${index}"`);
      }
      await conn.unsafe(stmt);
      if (index && (await invalidIndexExists(conn, index))) {
        throw new Error(`index ${index} was left INVALID after CREATE INDEX CONCURRENTLY`);
      }
    }
    await conn.unsafe('INSERT INTO _yannis_applied_migrations (filename) VALUES ($1)', [filename]);
    return true;
  } finally {
    conn.release();
  }
}

export function resolveMigrationsDirectory(searchFrom?: string): string | null {
  const candidates: string[] = [];
  if (searchFrom) {
    candidates.push(
      path.resolve(searchFrom, '../../../../packages/shared/drizzle'),
      path.resolve(searchFrom, '../../../packages/shared/drizzle'),
    );
  }
  candidates.push(
    path.resolve(process.cwd(), 'packages/shared/drizzle'),
    path.resolve(process.cwd(), '../packages/shared/drizzle'),
    path.resolve(process.cwd(), '../../packages/shared/drizzle'),
  );
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return null;
}

function listSqlFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
}

async function ensureBookkeepingTable(db: PostgresJsDatabase<AppSchema>): Promise<void> {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS _yannis_applied_migrations (
      id serial PRIMARY KEY,
      filename text NOT NULL UNIQUE,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
  // Older DB instances may have the table without the UNIQUE constraint on
  // filename (CREATE TABLE IF NOT EXISTS won't alter an existing table).
  // Add it idempotently so ON CONFLICT (filename) works.
  await db.execute(sql`
    CREATE UNIQUE INDEX IF NOT EXISTS _yannis_applied_migrations_filename_key
    ON _yannis_applied_migrations (filename)
  `);
  // After a DB restore/dump-import the `id` SERIAL sequence is often left
  // behind the table's MAX(id), so the next INSERT collides with an existing
  // row and fails with "duplicate key value violates unique constraint
  // _yannis_applied_migrations_pkey". A dump can also drop the sequence's
  // OWNED BY link, so pg_get_serial_sequence() returns NULL even when the
  // column default still references `_yannis_applied_migrations_id_seq` by
  // name — fall back to that literal name. Resync idempotently every boot.
  await db.execute(sql`
    DO $$
    DECLARE
      seq_name regclass := COALESCE(
        pg_get_serial_sequence('_yannis_applied_migrations', 'id')::regclass,
        to_regclass('_yannis_applied_migrations_id_seq')
      );
      max_id integer;
    BEGIN
      IF seq_name IS NULL THEN RETURN; END IF;
      SELECT MAX(id) INTO max_id FROM _yannis_applied_migrations;
      PERFORM setval(seq_name, GREATEST(COALESCE(max_id, 0), 1), max_id IS NOT NULL);
    END $$;
  `);
}

async function loadAppliedSet(db: PostgresJsDatabase<AppSchema>): Promise<Set<string>> {
  const rows = (await db.execute<{ filename: string }>(
    sql`SELECT filename FROM _yannis_applied_migrations`,
  )) as unknown as Array<{ filename: string }>;
  return new Set(rows.map((r) => r.filename));
}

async function schemaAlreadyProvisioned(db: PostgresJsDatabase<AppSchema>): Promise<boolean> {
  const rows = (await db.execute<{ exists: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name = 'users'
    ) AS exists
  `)) as unknown as Array<{ exists: boolean }>;
  return rows[0]?.exists === true;
}

async function seedAppliedTable(
  db: PostgresJsDatabase<AppSchema>,
  filenames: string[],
): Promise<void> {
  if (filenames.length === 0) return;
  const values = sql.join(
    filenames.map((name) => sql`(${name})`),
    sql`, `,
  );
  await db.execute(sql`
    INSERT INTO _yannis_applied_migrations (filename) VALUES ${values}
    ON CONFLICT (filename) DO NOTHING
  `);
}

async function findAdoptionSentinelGaps(db: PostgresJsDatabase<AppSchema>): Promise<string[]> {
  const checks = (await db.execute(sql`
    SELECT
      to_regclass('public.branch_teams') IS NOT NULL AS has_branch_teams,
      to_regclass('public.branch_team_members') IS NOT NULL AS has_branch_team_members,
      to_regclass('public.stock_transfer_outcomes') IS NOT NULL AS has_stock_transfer_outcomes,
      EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'stock_transfers'
          AND column_name = 'receiver_notes'
      ) AS has_stock_transfers_receiver_notes,
      EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'users'
          AND column_name = 'payout_account_name'
      ) AS has_users_payout_account_name
  `)) as unknown as Array<{
    has_branch_teams: boolean;
    has_branch_team_members: boolean;
    has_stock_transfer_outcomes: boolean;
    has_stock_transfers_receiver_notes: boolean;
    has_users_payout_account_name: boolean;
  }>;

  const row = checks[0];
  if (!row) return ['sentinel_check_failed'];

  const missing: string[] = [];
  if (!row.has_branch_teams) missing.push('branch_teams');
  if (!row.has_branch_team_members) missing.push('branch_team_members');
  if (!row.has_stock_transfer_outcomes) missing.push('stock_transfer_outcomes');
  if (!row.has_stock_transfers_receiver_notes) missing.push('stock_transfers.receiver_notes');
  if (!row.has_users_payout_account_name) missing.push('users.payout_account_name');
  return missing;
}
