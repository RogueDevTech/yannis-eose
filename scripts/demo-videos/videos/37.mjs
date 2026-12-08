// 37: 3PL portal: your orders (3PL Manager).
// Part 1: Orders: the orders at your hub, then one order (customer, masked phone, address).
// Part 2: Actions: Dispatch, then Confirm Departure (In Transit). Part 3: on delivery day the
// options are Confirm Full Delivery, Partial Delivery or Mark Returned; here the customer refuses,
// so the order is marked returned with a reason. Part 4: Inventory > Returns: Sellable (restock)
// or Damaged (write off). Before part 1, setup() assigns two of the demo
// closer's confirmed orders to the partner the way the Closer does (orders.transition), so every
// take has fresh orders. Mock data only (demo 3PL account tpl.osun@yannis.demo).
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'
import { asUser } from '../api.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const TPL = 'tpl.osun@yannis.demo'
const CLOSER = 'closer.demo@yannis.demo'
const LOC = '01a24fc4-63e4-79b1-9698-13f500313912' // OSUN ONDO EKITI (EMPRESS LOGISTICS)
const vis = (loc) => loc.filter({ visible: true }).first()

async function db(fn) {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    return await fn(sql)
  } finally {
    await sql.end()
  }
}
// Give the partner two freshly assigned orders (as the Closer would) if it has fewer than two.
async function setup() {
  const assigned = await db((sql) => sql`SELECT count(*)::int AS n FROM orders
    WHERE logistics_location_id = ${LOC} AND status = 'AGENT_ASSIGNED' AND deleted_at IS NULL`)
  const need = 2 - assigned[0].n
  if (need <= 0) return
  const ids = await db((sql) => sql`SELECT o.id FROM orders o JOIN users u ON u.id = o.assigned_cs_id
    WHERE u.email = ${CLOSER} AND o.status = 'CONFIRMED' AND o.deleted_at IS NULL
      AND o.offer_check IS NULL AND o.logistics_location_id IS NULL
    ORDER BY o.created_at DESC LIMIT ${need}`)
  const call = await asUser(CLOSER)
  for (const { id } of ids) {
    await call('orders.transition', { orderId: id, newStatus: 'AGENT_ASSIGNED', metadata: { logisticsLocationId: LOC } })
  }
}
async function orderAt(status) {
  const rows = await db((sql) => sql`SELECT id FROM orders
    WHERE logistics_location_id = ${LOC} AND status = ${status} AND deleted_at IS NULL
    ORDER BY updated_at DESC LIMIT 1`)
  if (!rows[0]) throw new Error(`no ${status} order at the demo partner`)
  return rows[0].id
}
async function open(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(TPL)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3200)
  if (phone) await clearPhonePrompts(page, 5000)
}
const actionsTab = (page) => vis(page.locator('main').getByRole('button', { name: 'Actions', exact: true }))

export default {
  id: '37',
  series: 'Logistics',
  title: '3PL portal: your orders',
  subtitle: 'For delivery partners: dispatch, deliver, or record a return.',
  audience: '3PL Managers',
  signedInAs: '3PL Manager (demo account)',
  endText: 'Update every order the same day: dispatched, delivered or returned. The company sees it at once.',
  next: '38 3PL portal: remitting cash',

  parts: [
    {
      title: 'Your orders',
      who: '3PL Manager',
      sub: 'Orders sent to your hub.',
      steps: ['Agent assigned', 'Open one'],
      async run(s) {
        const { page } = s
        await setup()
        await open(s, '/tpl/orders?status=AGENT_ASSIGNED')
        s.showtime()
        await s.caption('The 3PL portal: for the delivery partner. These are the orders sent to your hub', 3400)
        const row = vis(page.locator('main tbody tr').first())
        await s.moveTo(row)
        await s.caption('Each with the customer, amount and delivery date. View opens one', 300)
        await s.click(row.getByRole('link', { name: 'View' }), 400)
        await s.settle(3000)
        await s.caption('Where it is in its journey, the amount, and the customer', 3000)
        await s.moveTo(vis(page.locator('main').getByText(/^phone$/i)))
        await s.caption('The phone number is hidden. The company’s team calls the customer', 3200)
      },
    },
    {
      title: 'Dispatch it',
      who: '3PL Manager',
      sub: 'Dispatch, then confirm the rider left.',
      steps: ['Dispatch', 'Confirm Departure'],
      async run(s) {
        const { page } = s
        const id = await orderAt('AGENT_ASSIGNED')
        await open(s, `/tpl/orders/${id}`)
        s.showtime()
        await s.caption('Step 1: open Actions', 300)
        await s.click(actionsTab(page), 1000)
        await s.moveTo(vis(page.getByText('Reassign to another location', { exact: true })))
        await s.caption('No stock for it here? Reassign it to another location', 2800)
        await s.caption('Step 2: Dispatch when it is packed for the rider', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: 'Dispatch', exact: true })), 400)
        await s.settle(2800)
        await s.caption('Step 3: when the rider leaves, Confirm Departure', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: 'Confirm Departure', exact: true })), 400)
        await s.settle(2800)
        await s.caption('In transit. The customer’s Closer sees every step', 2800)
      },
    },
    {
      title: 'Delivered or returned',
      who: '3PL Manager',
      sub: 'Full, partial, or a return with a reason.',
      steps: ['Delivered', 'Partial', 'Returned'],
      async run(s) {
        const { page } = s
        const id = await orderAt('IN_TRANSIT')
        await open(s, `/tpl/orders/${id}`)
        await s.click(actionsTab(page), 1000)
        s.showtime()
        await s.caption('Out for delivery. Three ways it can end', 2600)
        await s.moveTo(vis(page.getByRole('button', { name: 'Confirm Full Delivery' })))
        await s.caption('Delivered: add any extra cost or discount, and a screenshot as proof', 3200)
        await s.moveTo(vis(page.getByRole('button', { name: 'Submit Partial Delivery' })))
        await s.caption('Partial: some items kept, the rest returned', 2800)
        await s.caption('Here the customer refused it. Give the reason, then Confirm Return', 300)
        const reason = vis(page.getByLabel(/Return Reason/).or(page.getByPlaceholder(/reason/i)).last())
        await s.type(reason, 'Customer refused at the door: says they no longer need it', 30)
        await s.click(vis(page.getByRole('button', { name: 'Confirm Return' })), 400)
        await s.settle(3000)
        await s.caption('Returned. The unit is back with you: next, check it in Returns', 3200)
      },
    },
    {
      title: 'Check the return',
      who: '3PL Manager',
      sub: 'Sellable goes back into stock. Damaged is written off.',
      steps: ['Returns', 'Sellable or Damaged'],
      async run(s) {
        const { page } = s
        await open(s, '/tpl/inventory')
        s.showtime()
        await s.caption('Inventory. Step 1: the Returns tab', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: /^Returns/ })), 400)
        await s.settle(2200)
        const row = vis(page.locator('main tbody tr').first())
        await s.moveTo(row)
        await s.caption('Every returned order waiting for a check', 2600)
        await s.moveTo(vis(row.getByRole('button', { name: 'Damaged' })))
        await s.caption('Broken or opened? Damaged writes it off', 2800)
        await s.caption('Step 2: this one is fine. Sellable puts it back into your stock', 300)
        await s.click(vis(row.getByRole('button', { name: 'Sellable' })), 400)
        await s.settle(2800)
        await s.caption('Back on the shelf, and on record: who checked it, and when', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Your orders on your phone',
      who: '3PL Manager',
      sub: 'Open an order and dispatch it.',
      steps: ['Orders', 'Dispatch'],
      async run(s) {
        const { page } = s
        await setup()
        const id = await orderAt('AGENT_ASSIGNED')
        await open(s, `/tpl/orders/${id}`, { phone: true })
        s.showtime()
        await s.caption('An order at your hub, on a phone', 2600)
        await s.caption('Actions, then Dispatch', 300)
        await s.click(actionsTab(page), 1000)
        await vis(page.locator('main').getByRole('button', { name: 'Dispatch', exact: true })).scrollIntoViewIfNeeded()
        await s.click(vis(page.locator('main').getByRole('button', { name: 'Dispatch', exact: true })), 400)
        await s.settle(2800)
        await s.caption('Dispatched. Confirm Departure when the rider leaves', 2800)
      },
    },
  ],
}
