/**
 * orders.cs_assigned_at (migration 0378): the moment the CURRENT Sales Closer got the
 * order. Stamped by a trigger on all_orders, so every assignment path (assign,
 * reassign, claim, auto-dispatch, bulk pick, imports, cart / follow-up views) gets it.
 * Drives the Funnel Orders "Date: Assigned" filter.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { getPgClient, closeConnections } from '../test/setup-integration';

const SKIP_IF_NO_DB = !process.env['TEST_DATABASE_URL'] && !process.env['DATABASE_URL'];

describe.skipIf(SKIP_IF_NO_DB)('orders.cs_assigned_at stamp', () => {
  const pg = getPgClient();
  afterAll(async () => {
    await closeConnections();
  });

  it('is set on assign, kept for the same closer, reset on reassign, cleared on unassign', async () => {
    await pg
      .begin(async (txRaw) => {
        const tx = txRaw as unknown as typeof pg;
        const [admin] = await tx<{ id: string }[]>`SELECT id FROM users LIMIT 1`;
        if (admin) await tx`SELECT set_config('app.current_user_id', ${admin.id}, true)`;
        const [a] = await tx<{ id: string }[]>`
          INSERT INTO users (name, email, password_hash, role)
          VALUES ('cs-assigned-at A', ${`cs-assigned-at-a-${Date.now()}@spec.local`}, 'x', 'CS_CLOSER') RETURNING id`;
        const [b] = await tx<{ id: string }[]>`
          INSERT INTO users (name, email, password_hash, role)
          VALUES ('cs-assigned-at B', ${`cs-assigned-at-b-${Date.now()}@spec.local`}, 'x', 'CS_CLOSER') RETURNING id`;

        const [o] = await tx<{ id: string; cs_assigned_at: Date | null }[]>`
          INSERT INTO orders (customer_name, customer_phone_hash, total_amount, currency_code)
          VALUES ('cs-assigned-at spec', 'cs-assigned-at-spec', 1, 'NGN')
          RETURNING id, cs_assigned_at`;
        expect(o!.cs_assigned_at).toBeNull();

        const stampOf = async () =>
          (await tx<{ s: Date | null }[]>`SELECT cs_assigned_at AS s FROM orders WHERE id = ${o!.id}`)[0]!.s;

        await tx`UPDATE orders SET assigned_cs_id = ${a!.id} WHERE id = ${o!.id}`;
        expect(await stampOf()).not.toBeNull();

        // Same closer written again (e.g. a status change that re-sends the row): stamp kept.
        await tx`UPDATE orders SET cs_assigned_at = '2026-01-01T00:00:00Z' WHERE id = ${o!.id}`;
        await tx`UPDATE orders SET assigned_cs_id = ${a!.id}, status = 'CS_ASSIGNED' WHERE id = ${o!.id}`;
        expect((await stampOf())!.toISOString()).toBe('2026-01-01T00:00:00.000Z');

        // Reassigned: the new closer's assignment time.
        await tx`UPDATE orders SET assigned_cs_id = ${b!.id} WHERE id = ${o!.id}`;
        expect((await stampOf())!.getTime()).toBeGreaterThan(Date.parse('2026-01-02T00:00:00Z'));

        // Unassigned: no closer, no stamp.
        await tx`UPDATE orders SET assigned_cs_id = NULL WHERE id = ${o!.id}`;
        expect(await stampOf()).toBeNull();

        // Created already assigned: stamped at insert.
        const [o2] = await tx<{ cs_assigned_at: Date | null }[]>`
          INSERT INTO orders (customer_name, customer_phone_hash, total_amount, currency_code, assigned_cs_id)
          VALUES ('cs-assigned-at spec 2', 'cs-assigned-at-spec-2', 1, 'NGN', ${a!.id})
          RETURNING cs_assigned_at`;
        expect(o2!.cs_assigned_at).not.toBeNull();

        throw new Error('rollback');
      })
      .catch((e: Error) => {
        if (e.message !== 'rollback') throw e;
      });
  });
});
