/**
 * `orders` is a view over `all_orders` (migration 0369, plan:
 * .claude/docs/one-orders-table-plan.md). The view's `SELECT *` is expanded when
 * the view is created, so a column added to all_orders later is NOT in `orders`
 * until the view is recreated, and Drizzle (which reads `orders`) breaks on it.
 *
 * Fixing a failure: in the migration that added the column, also run
 *   CREATE OR REPLACE VIEW orders WITH (security_invoker = true) AS
 *   SELECT * FROM all_orders WHERE pipeline = 'funnel' OR graduated_at IS NOT NULL;
 */
import { afterAll, describe, expect, it } from 'vitest';
import { getPgClient, closeConnections } from '../test/setup-integration';

const SKIP_IF_NO_DB = !process.env['TEST_DATABASE_URL'] && !process.env['DATABASE_URL'];

describe.skipIf(SKIP_IF_NO_DB)('orders view over all_orders', () => {
  const pg = getPgClient();
  afterAll(async () => {
    await closeConnections();
  });

  it('orders is a view and all_orders is the table', async () => {
    const rows = await pg<{ relname: string; relkind: string }[]>`
      SELECT relname, relkind::text AS relkind FROM pg_class
      WHERE relnamespace = 'public'::regnamespace AND relname IN ('orders', 'all_orders')
      ORDER BY relname`;
    expect(rows).toEqual([
      { relname: 'all_orders', relkind: 'r' },
      { relname: 'orders', relkind: 'v' },
    ]);
  });

  it('the view has every column of all_orders, in the same order and type', async () => {
    const cols = (rel: string) => pg<{ name: string; type: string }[]>`
      SELECT attname AS name, format_type(atttypid, atttypmod) AS type
      FROM pg_attribute
      WHERE attrelid = ${'public.' + rel}::regclass AND attnum > 0 AND NOT attisdropped
      ORDER BY attnum`;
    expect(await cols('orders')).toEqual(await cols('all_orders'));
  });

  it('the view keeps its filter and runs as the caller', async () => {
    const [v] = await pg<{ def: string; opts: string[] | null }[]>`
      SELECT pg_get_viewdef('public.orders'::regclass) AS def, c.reloptions AS opts
      FROM pg_class c WHERE c.oid = 'public.orders'::regclass`;
    expect(v!.def.replace(/\s+/g, ' ')).toContain("FROM all_orders WHERE ((pipeline = 'funnel'::text) OR (graduated_at IS NOT NULL))");
    expect(v!.opts).toContain('security_invoker=true');
  });

  it('only the orders view and the cart views read all_orders directly (materialized views read orders)', async () => {
    const rows = await pg<{ name: string }[]>`
      SELECT DISTINCT v.relname AS name
      FROM pg_depend d
      JOIN pg_rewrite r ON r.oid = d.objid
      JOIN pg_class v ON v.oid = r.ev_class
      WHERE d.refobjid = 'public.all_orders'::regclass AND v.oid <> d.refobjid
      ORDER BY 1`;
    // 0371 (one orders table, cart cutover) adds cart_orders, cart_order_items and
    // cart_order_timeline_events: views over all_orders / order rows with pipeline = 'cart'.
    // 0372 does the same for follow-up orders.
    const allowed = ['cart_order_items', 'cart_order_timeline_events', 'cart_orders',
      'follow_up_order_items', 'follow_up_order_timeline_events', 'follow_up_orders', 'orders'];
    const names = rows.map((r) => r.name);
    expect(names).toContain('orders');
    expect(names.filter((n) => !allowed.includes(n))).toEqual([]);
  });

  it('writes through the view use the table defaults, triggers and history', async () => {
    await pg.begin(async (txRaw) => {
      const tx = txRaw as unknown as typeof pg;
      const [u] = await tx<{ id: string }[]>`SELECT id FROM users LIMIT 1`;
      if (u) await tx`SELECT set_config('app.current_user_id', ${u.id}, true)`;
      const [o] = await tx<{ id: string; order_number: number; status: string; pipeline: string }[]>`
        INSERT INTO orders (customer_name, customer_phone_hash, total_amount, currency_code)
        VALUES ('orders-view spec', 'orders-view-spec', 1, 'NGN')
        RETURNING id, order_number, status::text AS status, pipeline`;
      expect(o!.order_number).toBeGreaterThan(0);
      expect(o!.status).toBe('UNPROCESSED');
      expect(o!.pipeline).toBe('funnel');
      const [upd] = await tx<{ status: string }[]>`
        UPDATE orders SET status = 'CS_ASSIGNED' WHERE id = ${o!.id} RETURNING status::text AS status`;
      expect(upd!.status).toBe('CS_ASSIGNED');
      const [h] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM all_orders_history WHERE id = ${o!.id}`;
      expect(h!.n).toBeGreaterThan(0);
      // A non-funnel, not-graduated row is in the table but not in the view.
      await tx`UPDATE all_orders SET pipeline = 'cart' WHERE id = ${o!.id}`;
      const [hidden] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM orders WHERE id = ${o!.id}`;
      expect(hidden!.n).toBe(0);
      await tx`UPDATE all_orders SET graduated_at = now() WHERE id = ${o!.id}`;
      const [shown] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM orders WHERE id = ${o!.id}`;
      expect(shown!.n).toBe(1);
      throw new Error('rollback');
    }).catch((e: Error) => {
      if (e.message !== 'rollback') throw e;
    });
  });
});
