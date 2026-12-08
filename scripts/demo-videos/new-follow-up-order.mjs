// Demo only: one fresh follow-up order, made the way the "Unconfirmed over 3 days" rule's Sync
// makes them: a copy of an Ile-Ife order left at CS_ENGAGED for over 3 days (source frozen for
// follow-up, order_source 'follow-up', rule id set), UNPROCESSED and unassigned.
// Refuses anything but yannis_demo.  import { newFollowUpOrder } from './new-follow-up-order.mjs'
import { createRequire } from 'node:module'
const require = createRequire(new URL('../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')
const { uuidv7 } = require('uuidv7')

export async function newFollowUpOrder() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to write to ${db}`)
    const [admin] = await sql`SELECT id FROM users WHERE email = 'admin@demo.yannis'`
    const [closer] = await sql`SELECT id FROM users WHERE email = 'closer.demo@yannis.demo'`
    const [rule] = await sql`SELECT follow_up_rule_id AS id FROM follow_up_orders WHERE follow_up_rule_id IS NOT NULL LIMIT 1`
    const [src] = await sql`SELECT o.* FROM orders o
      WHERE o.status = 'CS_ENGAGED' AND o.created_at < now() - interval '3 days' AND o.deleted_at IS NULL
        AND NOT o.frozen_for_follow_up AND NOT o.is_follow_up
        AND o.assigned_cs_id IS DISTINCT FROM ${closer.id}  -- another closer worked it: the demo closer may take the follow-up
        AND o.servicing_branch_id = (SELECT servicing_branch_id FROM orders WHERE order_number = 10589)
        AND NOT EXISTS (SELECT 1 FROM follow_up_orders f WHERE f.source_order_id = o.id)
      ORDER BY o.created_at DESC LIMIT 1`
    if (!src) throw new Error('no CS_ENGAGED source order left')
    const id = uuidv7()
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('yannis.current_user_id', ${admin.id}, true)`
      await tx`UPDATE orders SET frozen_for_follow_up = true WHERE id = ${src.id}`
      await tx`INSERT INTO follow_up_orders (id, source_order_id, follow_up_rule_id, campaign_id, media_buyer_id, status,
          customer_name, customer_phone, customer_phone_hash, customer_address, delivery_address, delivery_state,
          total_amount, payment_method, order_source, branch_id, servicing_branch_id, currency_code, created_at)
        VALUES (${id}, ${src.id}, ${rule?.id ?? null}, ${src.campaign_id}, ${src.media_buyer_id}, 'UNPROCESSED',
          ${src.customer_name}, ${src.customer_phone}, ${src.customer_phone_hash}, ${src.customer_address}, ${src.delivery_address},
          ${src.delivery_state}, ${src.total_amount}, ${src.payment_method ?? 'PAY_ON_DELIVERY'}, 'follow-up',
          ${src.branch_id}, ${src.servicing_branch_id}, ${src.currency_code ?? 'NGN'}, now())`
      // The same "created from" entry the rule's Sync writes (System, no actor).
      await tx`INSERT INTO follow_up_order_timeline_events (id, follow_up_order_id, event_type, actor_name, description, metadata, branch_id)
        VALUES (${uuidv7()}, ${id}, 'ORDER_RECEIVED', 'System', ${`Follow-up order created from YNS-${src.order_number}.`},
          ${tx.json({ ruleId: rule?.id ?? null, sourceOrderId: src.id, sourceOrderNumber: src.order_number })}, ${src.servicing_branch_id})`
      const items = await tx`SELECT product_id, quantity, unit_price, offer_label FROM order_items WHERE order_id = ${src.id}`
      for (const it of items) {
        await tx`INSERT INTO follow_up_order_items (id, follow_up_order_id, product_id, quantity, unit_price, offer_label)
          VALUES (${uuidv7()}, ${id}, ${it.product_id}, ${it.quantity}, ${it.unit_price}, ${it.offer_label})`
      }
    })
    const [{ order_number }] = await sql`SELECT order_number FROM follow_up_orders WHERE id = ${id}`
    return { id, orderNumber: order_number, name: src.customer_name, sourceNumber: src.order_number }
  } finally {
    await sql.end()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(await newFollowUpOrder())
