// 34: Sending an order for delivery (the Closer assigns and marks delivered; the Head of Logistics
// tracks). CS owns the order end to end (rider-proxy model, module-cs-edge-marketing.md): the Closer
// assigns a confirmed order to a delivery partner's location (stock is reserved there), and marks
// it delivered once the customer has it. The Head of Logistics watches every order on Logistics
// Orders. In the CS view an assigned order still reads Confirmed (the stepper folds Agent assigned
// into Confirmed for CS). Part 1 takes the Closer's newest unassigned confirmed order; part 2 the
// order most recently assigned. Mock data only.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const CLOSER = 'closer.demo@yannis.demo'
const HOL = 'hol@yannis.demo'
const DEST = /OSUN ONDO EKITI/
const vis = (loc) => loc.filter({ visible: true }).first()

async function orderId(status) {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const rows = status === 'CONFIRMED'
      ? await sql`SELECT o.id FROM orders o JOIN users u ON u.id = o.assigned_cs_id
          WHERE u.email = ${CLOSER} AND o.status = 'CONFIRMED' AND o.deleted_at IS NULL
            AND o.offer_check IS NULL AND o.logistics_location_id IS NULL
          ORDER BY o.created_at DESC LIMIT 1`
      : await sql`SELECT o.id FROM orders o JOIN users u ON u.id = o.assigned_cs_id
          WHERE u.email = ${CLOSER} AND o.status = 'AGENT_ASSIGNED' AND o.deleted_at IS NULL
          ORDER BY o.allocated_at DESC NULLS LAST LIMIT 1`
    if (!rows[0]) throw new Error(`no ${status} order for the demo closer`)
    return rows[0].id
  } finally {
    await sql.end()
  }
}
async function open(s, email, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(email)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3200)
  if (phone) await clearPhonePrompts(page, 5000)
}
async function assign(s) {
  const { page } = s
  await s.click(vis(page.getByRole('button', { name: 'Assign for delivery' })), 1300)
  await s.caption('Pick the delivery partner’s location. Each shows if it has the stock', 300)
  await s.click(page.locator('#allocate-location-id'), 900)
  await s.moveTo(vis(page.getByRole('option', { name: DEST })))
  await sleep(900)
  await s.click(vis(page.getByRole('option', { name: DEST })), 600)
  await s.click(vis(page.getByRole('dialog').last().getByRole('button', { name: 'Assign', exact: true })), 400)
  await s.settle(3000)
}

export default {
  id: '34',
  series: 'Logistics',
  title: 'Sending an order for delivery',
  subtitle: 'Assign a confirmed order to a delivery partner, then mark it delivered.',
  audience: 'Closers, Heads of CS and Heads of Logistics',
  signedInAs: 'Closer and Head of Logistics (demo accounts)',
  endText: 'Assign the same day you confirm, and mark delivered only when the customer has the order.',
  next: '35 Logistics partners and their performance',

  parts: [
    {
      title: 'Assign for delivery',
      who: 'Closer',
      sub: 'A confirmed order goes to a delivery partner.',
      steps: ['Assign for delivery', 'Pick the location', 'Assign'],
      async run(s) {
        const { page } = s
        const id = await orderId('CONFIRMED')
        await open(s, CLOSER, `/admin/orders/${id}`)
        s.showtime()
        await s.caption('A confirmed order. The next step is delivery', 2600)
        await s.moveTo(vis(page.getByText('SCHEDULE DATE', { exact: false })))
        await s.caption('The customer’s delivery date, agreed on the call', 2600)
        await s.caption('Step 1: Assign for delivery', 300)
        await assign(s)
        await s.caption('Assigned. The stock is reserved at that location, and the partner sees the order', 3400)
        await s.moveTo(vis(page.getByRole('button', { name: 'Reassign to another location' })))
        await s.caption('Wrong partner, or no stock there? Reassign to another location', 3000)
      },
    },
    {
      title: 'Mark it delivered',
      who: 'Closer',
      sub: 'Only once the customer has the order.',
      steps: ['Mark delivered', 'Cost and note', 'Confirm'],
      async run(s) {
        const { page } = s
        const id = await orderId('AGENT_ASSIGNED')
        await open(s, CLOSER, `/admin/orders/${id}`)
        s.showtime()
        await s.caption('The partner delivered and the customer paid. Step 1: Mark delivered', 300)
        await s.click(vis(page.getByRole('button', { name: 'Mark delivered' })), 1400)
        await s.caption('Step 2: what the delivery cost, and a note if needed', 300)
        const dlg = page.getByRole('dialog').last()
        await s.type(dlg.locator('#delivery-cost'), '2500', 90)
        await s.type(dlg.locator('#delivery-note'), 'Customer confirmed receipt on a follow-up call', 30)
        await s.caption('Step 3: Mark delivered', 300)
        await s.click(vis(dlg.getByRole('button', { name: 'Mark delivered' })), 400)
        await s.settle(3000)
        await s.caption('Delivered. The cash now waits to be remitted: videos 38 and 39', 3200)
      },
    },
    {
      title: 'Track every delivery',
      who: 'Head of Logistics',
      sub: 'Logistics Orders: where every order is.',
      steps: ['The tiles', 'Agent assigned', 'Overdue'],
      async run(s) {
        const { page } = s
        await open(s, HOL, '/admin/logistics/orders')
        s.showtime()
        await s.caption('The Head of Logistics sees every order and where it is', 3000)
        await s.moveTo(vis(page.locator('main').getByText('Agent Unassigned', { exact: true })))
        await s.caption('Agent Unassigned: confirmed, but not yet sent to a partner. Chase CS on these', 3400)
        await s.caption('Click a tile to list those orders. Here, Agent Assigned', 300)
        await s.click(vis(page.locator('main').getByText('Agent Assigned', { exact: true })), 400)
        await s.settle(3000)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('Each order with its delivery partner and the date it is due', 3000)
        await s.moveTo(vis(page.locator('main').getByText('Overdue', { exact: true })))
        await s.caption('Overdue: past the delivery date and still not delivered. Act on these first', 3400)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Assign on your phone',
      who: 'Closer',
      sub: 'Assign for delivery from the order page.',
      steps: ['Assign for delivery', 'Pick the location'],
      async run(s) {
        const { page } = s
        const id = await orderId('CONFIRMED')
        await open(s, CLOSER, `/admin/orders/${id}`, { phone: true })
        s.showtime()
        await s.caption('A confirmed order on a phone. Scroll to the actions', 300)
        await vis(page.getByRole('button', { name: 'Assign for delivery' })).scrollIntoViewIfNeeded()
        await sleep(900)
        await s.caption('Assign for delivery, then pick the partner', 300)
        await assign(s)
        await s.caption('Assigned. The partner sees it at once', 2600)
      },
    },
  ],
}
