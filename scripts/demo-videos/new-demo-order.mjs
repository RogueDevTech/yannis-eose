// Demo only: a brand-new UNPROCESSED order, copied from an untouched seeded one, so every take
// of a video that walks an order through its life starts from a fresh order (the steps touch
// stock, invoices and remittances, which are not worth unwinding).
// Refuses anything but the local yannis_demo database.
// Usage: node new-demo-order.mjs   (prints the new order number and id)
import { createRequire } from 'node:module'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { createHash, randomInt } from 'node:crypto'
const require = createRequire(new URL('../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')
const { uuidv7 } = require('uuidv7')

const TEMPLATE_ORDER = 10589 // Mercy Onyeka, Ile-Ife Branch, never touched by a video
const STATE = new URL('./out/current-demo-order.json', import.meta.url)

// Workflow columns that must start empty on a new order.
const RESET_TO_NULL = new Set([
  'assigned_cs_id', 'assigned_at', 'confirmed_at', 'allocated_at', 'dispatched_at', 'in_transit_at',
  'delivered_at', 'remitted_at', 'logistics_location_id', 'preferred_delivery_date', 'delivery_fee',
  'deleted_at', 'is_duplicate', 'duplicate_of_id', 'cart_id', 'offer_check', 'reservation_released_at',
])
// Each new order gets its own made-up customer. Reusing the template's customer made the second
// take's remittance trip the (correct) "possible duplicate remittance" check.
const FIRST = ['Amaka', 'Bisi', 'Chidinma', 'Damilola', 'Efe', 'Funmi', 'Grace', 'Halima', 'Ifeoma', 'Kemi', 'Lola', 'Ngozi', 'Ronke', 'Sade', 'Titi', 'Yetunde']
const LAST = ['Adeyemi', 'Bello', 'Eze', 'Fashola', 'Ibekwe', 'Lawal', 'Nnamdi', 'Ogunleye', 'Okoro', 'Salami', 'Uche', 'Yusuf']
const pick = (a) => a[randomInt(a.length)]
/** Same recipe as the app (normalizePhoneForHash for an 11-digit Nigerian number). */
const hashPhone = (local) => createHash('sha256').update(`yannis:phone:234${local.slice(1)}`).digest('hex')

const SKIP = new Set(['id', 'order_number', 'created_at', 'updated_at', 'valid_from', 'valid_to', 'modified_by'])

/**
 * opts.phone: an international number ('+233…') for a customer from another country (video 08:
 * a Ghana number on a Nigerian, naira order). Hashed like the app: the digits without '+'.
 * opts.offerPrice: a unit price that matches no active offer (video 11). The order is flagged
 * offer_check = PRICE_NOT_IN_OFFERS with the same System timeline note orders.create writes.
 * opts.duplicateOf: { id, orderNumber, phone, name } of an earlier newDemoOrder (video 17). Same
 * customer, phone and product, created the way orders.create does when Duplicate rules set the
 * order form to FLAG: is_duplicate = FLAGGED, duplicate_of_id, and the System timeline note.
 */
export async function newDemoOrder(opts = {}) {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to write to ${db}`)
    const cols = (await sql`SELECT column_name FROM information_schema.columns
      WHERE table_name = 'orders' AND is_generated = 'NEVER' ORDER BY ordinal_position`).map((r) => r.column_name)
    const [tpl] = await sql`SELECT * FROM orders WHERE order_number = ${TEMPLATE_ORDER}`
    if (!tpl || tpl.status !== 'UNPROCESSED') throw new Error(`template order ${TEMPLATE_ORDER} is not UNPROCESSED`)
    const [admin] = await sql`SELECT id FROM users WHERE email = 'admin@demo.yannis'`
    const id = uuidv7()
    const row = { id }
    for (const c of cols) {
      if (SKIP.has(c) || c === 'id') continue
      row[c] = RESET_TO_NULL.has(c) ? null : tpl[c]
    }
    row.status = 'UNPROCESSED'
    const dup = opts.duplicateOf
    const phone = dup?.phone ?? opts.phone ?? `080${String(randomInt(10_000_000, 99_999_999))}`
    row.customer_name = dup?.name ?? opts.name ?? `${pick(FIRST)} ${pick(LAST)}`
    if (dup) {
      row.is_duplicate = 'FLAGGED'
      row.duplicate_of_id = dup.id
    }
    row.customer_phone = phone
    row.customer_phone_hash = phone.startsWith('+')
      ? createHash('sha256').update(`yannis:phone:${phone.replace(/\D/g, '')}`).digest('hex')
      : hashPhone(phone)
    if ('customer_email' in row) row.customer_email = null
    const [created] = await sql.begin(async (tx) => {
      await tx`SELECT set_config('yannis.current_user_id', ${admin.id}, true)`
      const out = await tx`INSERT INTO orders ${tx(row)} RETURNING id, order_number`
      const items = await tx`SELECT * FROM order_items WHERE order_id = ${tpl.id}`
      for (const it of items) {
        const copy = { ...it, id: uuidv7(), order_id: id }
        if (opts.offerPrice) copy.unit_price = opts.offerPrice
        for (const k of ['created_at', 'updated_at', 'valid_from', 'valid_to', 'modified_by']) delete copy[k]
        await tx`INSERT INTO order_items ${tx(copy)}`
      }
      if (dup) {
        await tx`INSERT INTO order_timeline_events (id, order_id, event_type, actor_name, description, metadata, branch_id, created_at)
          VALUES (${uuidv7()}, ${id}, 'ORDER_DUPLICATE_FLAGGED', 'System',
            ${`Possible duplicate: same phone and product as YNS-${dup.orderNumber}. Created and flagged because duplicate rules are set to flag, not block.`},
            ${sql.json({ reason: 'INTAKE_FLAG', winnerId: dup.id, winnerSource: 'orders' })}, ${tpl.branch_id}, now())`
      }
      if (opts.offerPrice) {
        const it = items[0]
        const offers = await tx`SELECT label, quantity, price FROM offer_group_items
          WHERE product_id = ${it.product_id} AND status = 'ACTIVE' ORDER BY sort_order LIMIT 6`
        const active = offers.map((o) => `"${o.label.trim()}" x${o.quantity ?? 1} at ${Number(o.price)}`).join('; ')
        const label = it.offer_label?.trim() ? `"${it.offer_label.trim()}" ` : ''
        await tx`UPDATE orders SET offer_check = 'PRICE_NOT_IN_OFFERS', total_amount = ${opts.offerPrice * (it.quantity ?? 1)}
          WHERE id = ${id}`
        await tx`INSERT INTO order_timeline_events (id, order_id, event_type, actor_name, description, metadata, branch_id, created_at)
          VALUES (${uuidv7()}, ${id}, 'OFFER_CHECK_FLAGGED', 'System',
            ${`Check price before confirming. Submitted ${label}x${it.quantity} at ${opts.offerPrice}. Active offers: ${active || 'none for this product'}.`},
            ${sql.json({ reason: 'OFFER_CHECK', offerCheck: 'PRICE_NOT_IN_OFFERS' })}, ${tpl.branch_id}, now())`
      }
      return out
    })
    const result = { id: created.id, orderNumber: Number(created.order_number), phone, name: row.customer_name }
    writeFileSync(STATE, JSON.stringify(result))
    return result
  } finally {
    await sql.end()
  }
}

/** The order made by the last newDemoOrder() call (later parts of the same take use it). */
export function currentDemoOrder() {
  if (!existsSync(STATE)) throw new Error('no demo order yet: run part 1 first')
  return JSON.parse(readFileSync(STATE, 'utf8'))
}

if (import.meta.url === `file://${process.argv[1]}`) console.log(await newDemoOrder())
