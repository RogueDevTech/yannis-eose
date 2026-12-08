// Demo only, for video 05: puts the demo orders used for "Asking for permission" back as they
// were before any take. First run saves a snapshot (items, total, activity); every run removes
// the takes' permission requests, their activity lines and notifications, and restores the snapshot.
// Refuses anything but the local yannis_demo database.
import { createRequire } from 'node:module'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const require = createRequire(new URL('../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

export const ORDER_NUMBERS = [11637, 10207]
const SNAP = new URL('./out/05-snapshot.json', import.meta.url)

export async function resetPermissionRequests() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to reset ${db}`)
    const orders = await sql`SELECT id, order_number, total_amount FROM orders WHERE order_number IN ${sql(ORDER_NUMBERS)}`
    const ids = orders.map((o) => o.id)
    if (!existsSync(SNAP)) {
      const items = await sql`SELECT * FROM order_items WHERE order_id IN ${sql(ids)}`
      const [{ t }] = await sql`SELECT coalesce(max(created_at), now()) AS t FROM order_timeline_events WHERE order_id IN ${sql(ids)}`
      writeFileSync(SNAP, JSON.stringify({ orders, items, eventsBefore: t }, null, 1))
    }
    const snap = JSON.parse(readFileSync(SNAP, 'utf8'))
    const [admin] = await sql`SELECT id FROM users WHERE email = 'admin@demo.yannis'`
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('yannis.current_user_id', ${admin.id}, true)`
      const reqs = await tx`SELECT id FROM permission_requests WHERE payload->>'orderId' IN ${tx(ids)}`
      const reqIds = reqs.map((r) => r.id)
      if (reqIds.length) {
        await tx`DELETE FROM notifications WHERE data->>'requestId' IN ${tx(reqIds)} OR data->>'permissionRequestId' IN ${tx(reqIds)}`
        await tx`DELETE FROM permission_requests WHERE id IN ${tx(reqIds)}`
      }
      await tx`DELETE FROM order_timeline_events WHERE order_id IN ${tx(ids)} AND created_at > ${snap.eventsBefore}`
      for (const o of snap.orders) await tx`UPDATE orders SET total_amount = ${o.total_amount}::numeric WHERE id = ${o.id}`
      await tx`DELETE FROM order_items WHERE order_id IN ${tx(ids)}`
      for (const it of snap.items) await tx`INSERT INTO order_items ${tx(it)}`
    })
    console.log(`05 reset: ${ORDER_NUMBERS.join(', ')} restored`)
  } finally {
    await sql.end()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await resetPermissionRequests()
