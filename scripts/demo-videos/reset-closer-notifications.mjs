// Puts the demo closer's notifications back to the seeded state (4 unread), so every take of a
// video that opens the bell looks the same. Demo database only.
// Usage: node reset-closer-notifications.mjs   (also called by videos that set resetNotifications)
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
const require = createRequire(new URL('../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')
const { uuidv7 } = require('uuidv7')

export async function resetCloserNotifications() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
    // The demo closer's bell: the same notifications the app sends a closer (order:assigned,
    // order:assigned_bulk, order:retracked), on her own orders, so the bell is not empty on camera.
    await sql`DELETE FROM notifications WHERE user_id = (SELECT id FROM users WHERE email = 'closer.demo@yannis.demo')`;
    const mine = await sql`SELECT * FROM (SELECT DISTINCT ON (o.customer_name) o.id, o.order_number, o.customer_name, o.total_amount, coalesce(o.servicing_branch_id, o.branch_id) AS branch_id, o.created_at
      FROM orders o JOIN users u ON u.id = o.assigned_cs_id
      WHERE u.email = 'closer.demo@yannis.demo' AND o.status = 'CS_ASSIGNED' ORDER BY o.customer_name, o.created_at DESC) x
      ORDER BY created_at DESC LIMIT 6`;
    const closerId = (await sql`SELECT id FROM users WHERE email = 'closer.demo@yannis.demo'`)[0].id;
    const naira = (v) => `₦${Number(v).toLocaleString('en-NG', { maximumFractionDigits: 0 })}`;
    const note = (type, title, body, data, minsAgo, read, branchId) =>
      sql`INSERT INTO notifications (id, user_id, type, title, body, data, read, branch_id, created_at)
        VALUES (${uuidv7()}, ${closerId}, ${type}, ${title}, ${body}, ${sql.json(data )}, ${read}, ${branchId},
                now() - make_interval(mins => ${minsAgo}))`;
    for (const [i, o] of mine.entries()) {
      await note('order:assigned', 'Order assigned to you', `${o.customer_name} · ${naira(o.total_amount)}`,
        { orderId: o.id, customerName: o.customer_name, totalAmount: o.total_amount, assignedBy: 'Segun Ajayi' },
        [4, 11, 26, 75, 190, 420][i], i >= 3, o.branch_id);
    }
    if (mine[0]) {
      await note('order:assigned_bulk', 'Orders assigned to you', '5 orders added to your queue. Tap to start calling.',
        { count: 5, orderIds: mine.slice(0, 5).map((o) => o.id) }, 600, true, mine[0].branch_id);
      const label = `YNS-${mine[5]?.order_number ?? mine[0].order_number}`;
      await note('order:retracked', `Order retracked: ${label}`, `${label} was moved back to CS_ENGAGED. Please review.`,
        { orderId: (mine[5] ?? mine[0]).id, toStatus: 'CS_ENGAGED' }, 35, false, mine[0].branch_id);
    }
  await sql.end()
  // The app caches each user's notification list in Redis (demo stack uses db 7).
  const keys = execFileSync('redis-cli', ['-n', '7', '--scan', '--pattern', 'cache:notif:*'], { encoding: 'utf8' }).split('\n').filter(Boolean)
  if (keys.length) execFileSync('redis-cli', ['-n', '7', 'del', ...keys])
}

if (import.meta.url === `file://${process.argv[1]}`) { await resetCloserNotifications(); console.log('notifications reset') }
