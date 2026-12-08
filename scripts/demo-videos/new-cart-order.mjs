// Demo only: one fresh cart order (a sales form filled in but never submitted), assigned to the
// demo closer at CS_ASSIGNED, shaped like seed-cart-followup.mjs. Refuses anything but yannis_demo.
// import { newCartOrder } from './new-cart-order.mjs'  →  { id, orderNumber, name }
import { createRequire } from 'node:module'
import { createHash, randomInt } from 'node:crypto'
const require = createRequire(new URL('../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')
const { uuidv7 } = require('uuidv7')

const FIRST = ['Amaka', 'Bisi', 'Chidinma', 'Damilola', 'Efe', 'Funmi', 'Grace', 'Halima', 'Ifeoma', 'Kemi', 'Lola', 'Ngozi', 'Ronke', 'Sade', 'Titi', 'Yetunde']
const LAST = ['Adeyemi', 'Bello', 'Eze', 'Fashola', 'Ibekwe', 'Lawal', 'Nnamdi', 'Ogunleye', 'Okoro', 'Salami', 'Uche', 'Yusuf']
const pick = (a) => a[randomInt(a.length)]
const hashPhone = (local) => createHash('sha256').update(`yannis:phone:234${local.slice(1)}`).digest('hex')

export async function newCartOrder({ minutesAgo = 50 } = {}) {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to write to ${db}`)
    const [tpl] = await sql`SELECT * FROM orders WHERE order_number = 10589`
    const [admin] = await sql`SELECT id FROM users WHERE email = 'admin@demo.yannis'`
    const [closer] = await sql`SELECT id FROM users WHERE email = 'closer.demo@yannis.demo'`
    const [item] = await sql`SELECT product_id, unit_price, offer_label FROM order_items WHERE order_id = ${tpl.id} LIMIT 1`
    const p = `081${randomInt(10_000_000, 99_999_999)}`, name = `${pick(FIRST)} ${pick(LAST)}`
    const at = new Date(Date.now() - minutesAgo * 60000)
    const cartId = uuidv7(), id = uuidv7()
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('yannis.current_user_id', ${admin.id}, true)`
      await tx`INSERT INTO cart_abandonments (id, campaign_id, media_buyer_id, product_id, offer_label, customer_name,
          customer_phone, customer_phone_hash, customer_address, delivery_state, quantity, status, created_at, updated_at)
        VALUES (${cartId}, ${tpl.campaign_id}, ${tpl.media_buyer_id}, ${item.product_id}, ${item.offer_label}, ${name},
          ${p}, ${hashPhone(p)}, ${tpl.customer_address}, ${tpl.delivery_state}, 1, 'CONVERTED', ${at}, ${at})`
      await tx`INSERT INTO cart_orders (id, source_cart_id, campaign_id, media_buyer_id, assigned_cs_id, status,
          customer_name, customer_phone, customer_phone_hash, customer_address, delivery_address, delivery_state,
          total_amount, payment_method, order_source, branch_id, servicing_branch_id, currency_code, created_at)
        VALUES (${id}, ${cartId}, ${tpl.campaign_id}, ${tpl.media_buyer_id}, ${closer.id}, 'CS_ASSIGNED',
          ${name}, ${p}, ${hashPhone(p)}, ${tpl.customer_address}, ${tpl.delivery_address}, ${tpl.delivery_state},
          ${item.unit_price}, 'PAY_ON_DELIVERY', 'online', ${tpl.branch_id}, ${tpl.servicing_branch_id}, 'NGN', ${at})`
      await tx`INSERT INTO cart_order_items (id, cart_order_id, product_id, quantity, unit_price, offer_label)
        VALUES (${uuidv7()}, ${id}, ${item.product_id}, 1, ${item.unit_price}, ${item.offer_label})`
    })
    const [{ order_number }] = await sql`SELECT order_number FROM cart_orders WHERE id = ${id}`
    return { id, orderNumber: order_number, name }
  } finally {
    await sql.end()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(await newCartOrder())
