// Shared helpers for the delivery-partner videos (37, 38, 41): the demo 3PL partner, keeping it
// stocked with delivered-but-unremitted orders, and a DEMO bank receipt drawn for the exact orders
// and amount of each remittance (so Finance can show the receipt matching the batch).
// Mock data only.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { asUser } from '../api.mjs'
import { launch } from '../lib.mjs'
import { newDemoOrder } from '../new-demo-order.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

export const TPL = 'tpl.osun@yannis.demo'
export const CLOSER = 'closer.demo@yannis.demo'
export const HOCS = 'hocs.ife@yannis.demo'
export const LOC = '01a24fc4-63e4-79b1-9698-13f500313912' // OSUN ONDO EKITI (EMPRESS LOGISTICS)
export const RECEIPT_PATH = fileURLToPath(new URL('../out/demo-receipt-current.png', import.meta.url))

export async function db(fn) {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    return await fn(sql)
  } finally {
    await sql.end()
  }
}

// No REMITTED order this month (Lagos time) with the same customer phone and product: the API's
// "possible repeat order" check (createDeliveryRemittance) would hold the remittance back.
const NOT_A_REPEAT = (sql, alias) => sql`NOT EXISTS (
  SELECT 1 FROM order_items oi JOIN orders ro ON ro.customer_phone_hash = ${sql(alias)}.customer_phone_hash
    AND ro.status = 'REMITTED' AND ro.deleted_at IS NULL AND ro.id <> ${sql(alias)}.id
    AND ro.delivered_at >= (date_trunc('month', now() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos')
  JOIN order_items roi ON roi.order_id = ro.id AND roi.product_id = oi.product_id
  WHERE oi.order_id = ${sql(alias)}.id)`

/** Order numbers the partner can remit without the repeat-order check, newest first. */
export async function cleanEligible() {
  const rows = await db((sql) => sql`SELECT o.order_number FROM orders o
    WHERE o.logistics_location_id = ${LOC} AND o.status = 'DELIVERED' AND o.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM delivery_remittance_orders d WHERE d.order_id = o.id)
      AND ${NOT_A_REPEAT(sql, 'o')}
    ORDER BY o.delivered_at DESC`)
  return rows.map((r) => Number(r.order_number))
}

/** Make sure the partner has at least `n` such orders. Each new one is a fresh order with a made-up
 * one-off customer (new-demo-order.mjs) taken through its life by the real roles, through the
 * API: the Head of CS assigns it, the Closer calls, confirms, assigns it to the partner for
 * delivery and marks it delivered. */
export async function topUpDelivered(n = 2) {
  const need = n - (await cleanEligible()).length
  if (need <= 0) return
  const [{ id: closerId }] = await db((sql) => sql`SELECT id FROM users WHERE email = ${CLOSER}`)
  const hocs = await asUser(HOCS)
  const closer = await asUser(CLOSER)
  for (let i = 0; i < need; i++) {
    const o = await newDemoOrder()
    await hocs('orders.assignToCS', { orderId: o.id, csCloserId: closerId })
    await closer('orders.initiateCall', { orderId: o.id })
    await closer('orders.transition', { orderId: o.id, newStatus: 'CONFIRMED', metadata: { preferredDeliveryDate: new Date().toISOString().slice(0, 10) } })
    await closer('orders.transition', { orderId: o.id, newStatus: 'AGENT_ASSIGNED', metadata: { logisticsLocationId: LOC } })
    await closer('orders.transition', { orderId: o.id, newStatus: 'DELIVERED', metadata: { deliveryNote: 'Customer confirmed receipt on a follow-up call' } })
  }
}

/** Draw a DEMO receipt for these orders ('YNS-12099' or 12099) into RECEIPT_PATH, with the
 * amount = their order totals (what the remit page sums). Uses its own headless browser. */
export async function drawReceipt(orderNumbers) {
  const nums = orderNumbers.map((n) => Number(String(n).replace(/\D/g, '')))
  const rows = await db((sql) => sql`SELECT order_number, total_amount FROM orders
    WHERE order_number = ANY(${nums}) AND deleted_at IS NULL`)
  if (rows.length !== nums.length) throw new Error(`receipt: found ${rows.length} of ${nums.length} orders`)
  const total = rows.reduce((t, r) => t + Number(r.total_amount), 0)
  const browser = await launch()
  const ctx = await browser.newContext({ viewport: { width: 600, height: 800 } })
  const p = await ctx.newPage()
  await p.setContent(`<html><body style="margin:0;font-family:Helvetica,Arial;background:#fff">
<div style="background:#1F4E8C;color:#fff;padding:30px;text-align:center;font-size:40px;font-weight:700">DEMO RECEIPT</div>
<div style="padding:36px;font-size:24px;color:#333;line-height:1.9">
<div>Bank transfer (sample for training)</div><div>From: EMPRESS LOGISTICS</div><div>To: Yannis (demo account)</div>
<div style="font-size:32px;color:#111;font-weight:700;margin-top:20px">Amount: NGN ${total.toLocaleString('en-US')}</div>
<div>Orders: ${nums.map((n) => `YNS-${n}`).join(', ')}</div>
<div style="color:#a00;font-weight:700;margin-top:120px">Not a real payment</div></div></body></html>`)
  await p.screenshot({ path: RECEIPT_PATH })
  await browser.close()
  return RECEIPT_PATH
}

/** On the 3PL's Remit page: tick two orders that pass the repeat-order check, attach a receipt drawn for exactly those
 * orders. Hooks let a recorded take caption each step. Returns the order numbers. */
export async function pickAndAttach(s, { onReceipt } = {}) {
  const { page } = s
  const clean = await cleanEligible()
  if (clean.length < 2) throw new Error('fewer than two remittable orders: call topUpDelivered first')
  const picked = clean.slice(0, 2).map((n) => `YNS-${n}`)
  const orders = { nth: (i) => page.locator('main').getByText(picked[i], { exact: true }).first() }
  await orders.nth(1).waitFor({ timeout: 15000 })
  // Draw the receipt first: launching its browser while orders are ticked can make the page
  // refetch (focus) and drop the selection.
  const file = await drawReceipt(picked)
  await page.waitForTimeout(1200)
  for (const i of [0, 1]) {
    const num = picked[i]
    // The checkbox of that order's row (its nearest ancestor that holds one).
    const box = orders.nth(i).locator('xpath=ancestor::*[.//input[@type="checkbox"]][1]//input[@type="checkbox"]').first()
    for (let tries = 0; tries < 3 && !(await box.isChecked()); tries++) {
      await s.click(orders.nth(i), 600)
      await new Promise((r) => setTimeout(r, 400))
    }
    if (!(await box.isChecked())) throw new Error(`could not tick ${num}`)
  }
  if (onReceipt) await onReceipt()
  await page.locator('main input[type=file]').first().setInputFiles(file)
  return picked
}

/** Unrecorded: the partner submits one delivery remittance (two orders, matching receipt), so a
 * Finance take always has a fresh pending batch. Returns the new remittance id. */
export async function submitRemittance() {
  const { scene, sleep } = await import('../lib.mjs')
  const { skipOnboarding } = await import('./common.mjs')
  await topUpDelivered(2)
  const browser = await launch()
  try {
    const s = await scene(browser, 'setup-remittance', { height: 1000 })
    await s.signIn(TPL)
    await s.settle(1200)
    await skipOnboarding(s.page)
    await s.goto('/tpl/remit')
    await s.settle(3000)
    const picked = await pickAndAttach(s)
    await s.page.getByText(/receipt\(s\) attached/).filter({ visible: true }).first().waitFor({ timeout: 30000 })
    await s.page.getByRole('button', { name: 'Submit delivery remittance' }).filter({ visible: true }).first().click()
    await sleep(4500)
    await s.page.screenshot({ path: fileURLToPath(new URL('../out/setup-remittance.png', import.meta.url)) })
    const nums = picked.map((n) => Number(n.replace(/\D/g, '')))
    const [row] = await db((sql) => sql`SELECT dro.delivery_remittance_id AS id FROM delivery_remittance_orders dro
      JOIN orders o ON o.id = dro.order_id WHERE o.order_number = ${nums[0]}`)
    if (!row) throw new Error('setup: the partner remittance was not created')
    return row.id
  } finally {
    await browser.close()
  }
}
