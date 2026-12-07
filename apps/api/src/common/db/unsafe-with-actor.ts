import type postgres from 'postgres';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Throws unless every id is a strict UUID. Call before inlining ids into raw SQL. */
export function assertUuids(ids: readonly (string | null | undefined)[], label: string): void {
  for (const id of ids) {
    if (typeof id !== 'string' || !UUID_RE.test(id)) {
      throw new Error(`${label} is not a valid UUID: ${String(id)}`);
    }
  }
}

/** `'id1', 'id2'` for an `IN (...)` list. Every id must be a strict UUID. */
export function uuidListLiteral(ids: readonly string[], label: string): string {
  assertUuids(ids, label);
  return ids.map((id) => `'${id}'`).join(', ');
}

/**
 * Run ONE raw write statement over the simple query protocol with the audit actor set
 * transaction-local. The raw-SQL twin of `withActor` (with-actor.ts).
 *
 * Why not `withActor`: the cart-pull writes hit "column valid_from does not exist" under
 * the extended protocol (`pg.begin()` / drizzle), so they must stay on `pg.unsafe()` with
 * no parameters (= simple protocol).
 *
 * How the actor stays local: a simple-protocol query with several statements runs as ONE
 * implicit transaction (no BEGIN/COMMIT needed, and postgres.js refuses a bare BEGIN on a
 * pooled connection). `set_config(..., true)` therefore lasts exactly for `statement` and
 * is gone when it commits, so it never leaks to the next query on that pooled connection.
 * (A session-level `set_config(..., false)` stays on the connection and stamps whatever
 * runs on it next with this actor.)
 *
 * Returns the rows of `statement` (e.g. its RETURNING rows). postgres.js returns one result
 * per statement that produces rows, so the set_config row is stripped off here. For a
 * statement without RETURNING the result is an empty array: add RETURNING to count rows.
 */
export async function unsafeWithActor<T extends Record<string, unknown>>(
  pg: Pick<postgres.Sql, 'unsafe'>,
  actor: { id: string },
  statement: string,
): Promise<T[]> {
  assertUuids([actor.id], 'actor.id');
  const out = (await pg.unsafe(
    `SELECT set_config('yannis.current_user_id', '${actor.id}', true);\n${statement}`,
  )) as unknown as unknown[];
  // [set_config rows, statement rows] when the statement returns rows; otherwise a single
  // result holding only the set_config row.
  const last = out[out.length - 1];
  return Array.isArray(last) ? (last as T[]) : [];
}
