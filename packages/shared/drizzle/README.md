# SQL migrations

Applied in filename order by `src/migrations/run-sql-migrations.ts` (API boot and
`pnpm db:migrate`), tracked in `_yannis_applied_migrations`. drizzle-kit is used
only for `db:studio`; never generate or push with it.

## Rules

- **Name:** `NNNN_short_name.sql`, next free number. A number is never reused
  (checked by `src/migrations/migration-files.spec.ts`). Rebasing onto a branch that
  took your number means renumbering yours.
- **One transaction per file:** the runner wraps each file in a transaction and
  records it in the same transaction. Do not write `BEGIN;` / `COMMIT;` in a file
  (a few old files do; it ends the runner's transaction early).
- **One runner at a time:** the runner holds a Postgres advisory lock for the whole
  run, so two API instances booting together apply each file once.
- **No-transaction files:** `CREATE INDEX CONCURRENTLY` (needed on big tables such
  as `orders`, so writes are not blocked while the index builds) goes in its own
  file whose first line is `-- yannis:no-transaction`. Only plain statements ending
  in `;` at line end, no `$$` bodies, and each one idempotent (`IF NOT EXISTS`):
  a failure leaves the earlier statements applied. If a CONCURRENTLY build fails it
  leaves an INVALID index that `IF NOT EXISTS` would skip: drop it before retrying.
- **History tables:** altering a table means syncing its `*_history` twin in the same
  file (see CLAUDE.md and `apps/api/src/database/history-drift.integration.spec.ts`).
- **Schema here, data elsewhere:** new data fixes (backfills, cleanups, dedups over
  live rows) go in a reviewed one-off script under `scripts/ops/`, run by hand, not in
  a migration. Migrations run on every boot path, including fresh CI databases where
  the data does not exist. Small backfills that a new column needs to be correct
  (default values for existing rows) may stay in the migration.
- **IDs:** a migration that inserts rows must give `id` with `uuidv7()`, never
  `gen_random_uuid()`.
