// Demo only: cart orders and follow-up orders for the Ile-Ife branch, shaped like the real ones,
// so video 07 has all four kinds of order to show. Refuses anything but the local yannis_demo DB.
//   Cart orders: an abandoned sales form (cart_abandonments, status CONVERTED) → cart_orders row
//     with order_source 'online', the way the cart pull creates them.
//   Follow-up orders: a copy of a DELIVERED order (source_order_id), order_source
//     'delivered_follow_up', the way the follow-up rule creates them.
// Customers are made up (fresh name and phone). Idempotent: does nothing if rows exist.
// Usage: node seed-cart-followup.mjs
import { createRequire } from 'node:module'
import { createHash, randomInt } from 'node:crypto'
const require = createRequire(new URL('../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')
const { uuidv7 } = require('uuidv7')

const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
const FIRST = ['Amaka', 'Bisi', 'Chidinma', 'Damilola', 'Efe', 'Funmi', 'Grace', 'Halima', 'Ifeoma', 'Kemi', 'Lola', 'Ngozi', 'Ronke', 'Sade', 'Titi', 'Yetunde', 'Tunde', 'Emeka', 'Kunle', 'Musa']
const LAST = ['Adeyemi', 'Bello', 'Eze', 'Fashola', 'Ibekwe', 'Lawal', 'Nnamdi', 'Ogunleye', 'Okoro', 'Salami', 'Uche', 'Yusuf']
const pick = (a) => a[randomInt(a.length)]
const phone = () => `081${String(randomInt(10_000_000, 99_999_999))}`
const hashPhone = (local) => createHash('sha256').update(`yannis:phone:234${local.slice(1)}`).digest('hex')
const daysAgo = (d, h = 0) => new Date(Date.now() - d * 86400000 - h * 3600000)

try {
  const [{ db }] = await sql`SELECT current_database() AS db`
  if (db !== 'yannis_demo') throw new Error(`refusing to write to ${db}`)
  const [{ n }] = await sql`SELECT (SELECT count(*) FROM cart_orders) + (SELECT count(*) FROM follow_up_orders) AS n`
  if (Number(n) > 0) { console.log('cart/follow-up orders already seeded'); process.exit(0) }

  const [tpl] = await sql`SELECT * FROM orders WHERE order_number = 10589`
  const branchId = tpl.servicing_branch_id
  const [admin] = await sql`SELECT id FROM users WHERE email = 'admin@demo.yannis'`
  const [closer] = await sql`SELECT id FROM users WHERE email = 'closer.demo@yannis.demo'`
  const [item] = await sql`SELECT product_id, unit_price, offer_label FROM order_items WHERE order_id = ${tpl.id} LIMIT 1`

  await sql.begin(async (tx) => {
    await tx`SELECT set_config('yannis.current_user_id', ${admin.id}, true)`

    // Cart orders: a customer filled the sales form but never pressed submit.
    const cartStatuses = ['UNPROCESSED', 'UNPROCESSED', 'CS_ASSIGNED', 'CS_ASSIGNED', 'CS_ENGAGED', 'CS_ENGAGED', 'CONFIRMED', 'DELIVERED']
    for (const [i, status] of cartStatuses.entries()) {
      const p = phone(), name = `${pick(FIRST)} ${pick(LAST)}`, at = daysAgo(i % 5, i)
      const cartId = uuidv7(), orderId = uuidv7()
      await tx`INSERT INTO cart_abandonments (id, campaign_id, media_buyer_id, product_id, offer_label, customer_name,
          customer_phone, customer_phone_hash, customer_address, delivery_state, quantity, status, created_at, updated_at)
        VALUES (${cartId}, ${tpl.campaign_id}, ${tpl.media_buyer_id}, ${item.product_id}, ${item.offer_label}, ${name},
          ${p}, ${hashPhone(p)}, ${tpl.customer_address}, ${tpl.delivery_state}, 1, 'CONVERTED', ${at}, ${at})`
      const assigned = status !== 'UNPROCESSED'
      await tx`INSERT INTO cart_orders (id, source_cart_id, campaign_id, media_buyer_id, assigned_cs_id, status,
          customer_name, customer_phone, customer_phone_hash, customer_address, delivery_address, delivery_state,
          total_amount, payment_method, order_source, branch_id, servicing_branch_id, currency_code, created_at,
          confirmed_at, delivered_at)
        VALUES (${orderId}, ${cartId}, ${tpl.campaign_id}, ${tpl.media_buyer_id}, ${assigned ? closer.id : null}, ${status},
          ${name}, ${p}, ${hashPhone(p)}, ${tpl.customer_address}, ${tpl.delivery_address}, ${tpl.delivery_state},
          ${item.unit_price}, 'PAY_ON_DELIVERY', 'online', ${tpl.branch_id}, ${branchId}, 'NGN', ${at},
          ${['CONFIRMED', 'DELIVERED'].includes(status) ? at : null}, ${status === 'DELIVERED' ? at : null})`
      await tx`INSERT INTO cart_order_items (id, cart_order_id, product_id, quantity, unit_price, offer_label)
        VALUES (${uuidv7()}, ${orderId}, ${item.product_id}, 1, ${item.unit_price}, ${item.offer_label})`
    }

    // Follow-up orders: customers whose order was delivered, offered another one.
    const sources = await tx`SELECT * FROM orders WHERE servicing_branch_id = ${branchId} AND status = 'DELIVERED'
      AND order_number < 12000 AND deleted_at IS NULL ORDER BY delivered_at DESC NULLS LAST LIMIT 6`
    const fuStatuses = ['UNPROCESSED', 'UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED', 'CS_ENGAGED', 'CONFIRMED']
    for (const [i, src] of sources.entries()) {
      const status = fuStatuses[i] ?? 'UNPROCESSED', at = daysAgo(i % 4, i + 1), id = uuidv7()
      await tx`INSERT INTO follow_up_orders (id, source_order_id, campaign_id, media_buyer_id, assigned_cs_id, status,
          customer_name, customer_phone, customer_phone_hash, customer_address, delivery_address, delivery_state,
          total_amount, payment_method, order_source, branch_id, servicing_branch_id, currency_code, created_at, confirmed_at)
        VALUES (${id}, ${src.id}, ${src.campaign_id}, ${src.media_buyer_id}, ${status === 'UNPROCESSED' ? null : closer.id}, ${status},
          ${src.customer_name}, ${src.customer_phone}, ${src.customer_phone_hash}, ${src.customer_address}, ${src.delivery_address},
          ${src.delivery_state}, ${src.total_amount}, ${src.payment_method ?? 'PAY_ON_DELIVERY'}, 'delivered_follow_up',
          ${src.branch_id}, ${branchId}, ${src.currency_code ?? 'NGN'}, ${at}, ${status === 'CONFIRMED' ? at : null})`
      const items = await tx`SELECT product_id, quantity, unit_price, offer_label FROM order_items WHERE order_id = ${src.id}`
      for (const it of items) {
        await tx`INSERT INTO follow_up_order_items (id, follow_up_order_id, product_id, quantity, unit_price, offer_label)
          VALUES (${uuidv7()}, ${id}, ${it.product_id}, ${it.quantity}, ${it.unit_price}, ${it.offer_label})`
      }
    }
    console.log(`seeded ${cartStatuses.length} cart orders and ${sources.length} follow-up orders (Ile-Ife)`)
  })
} finally {
  await sql.end()
}
