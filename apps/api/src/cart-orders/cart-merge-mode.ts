import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

/**
 * One orders table (plan: .claude/docs/one-orders-table-plan.md).
 *
 * Migration 0371 moves cart orders into all_orders and leaves the old tables as
 * `cart_orders_legacy`. After it, a cart order and its "graduated copy" are the
 * SAME row: graduation marks the row (graduated_at) instead of copying it, and
 * status mirroring between the two is a no-op.
 *
 * This code ships BEFORE 0371 (release A) and must work on both structures,
 * because during a deploy the migration runs while the previous build still
 * serves traffic. So it asks the database instead of trusting a flag.
 *
 * Cached only once true: the move is one-way (the undo script restarts the API).
 */
let merged = false;

export async function isCartMerged(db: PostgresJsDatabase<Record<string, unknown>> | { execute: PostgresJsDatabase['execute'] }): Promise<boolean> {
  if (merged) return true;
  const rows = (await db.execute(
    sql`SELECT to_regclass('public.cart_orders_legacy') IS NOT NULL AS merged`,
  )) as unknown as Array<{ merged: boolean }>;
  if (rows[0]?.merged) merged = true;
  return merged;
}

/**
 * Same for follow-up orders: migration 0372 moves them into all_orders and
 * leaves `follow_up_orders_legacy`. Cached only once true.
 */
let followUpMerged = false;

export async function isFollowUpMerged(db: PostgresJsDatabase<Record<string, unknown>> | { execute: PostgresJsDatabase['execute'] }): Promise<boolean> {
  if (followUpMerged) return true;
  const rows = (await db.execute(
    sql`SELECT to_regclass('public.follow_up_orders_legacy') IS NOT NULL AS merged`,
  )) as unknown as Array<{ merged: boolean }>;
  if (rows[0]?.merged) followUpMerged = true;
  return followUpMerged;
}

/** Tests only. */
export function resetCartMergedCacheForTests(): void {
  merged = false;
  followUpMerged = false;
}
