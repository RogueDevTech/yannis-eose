// 32: Receiving a shipment (Stock Manager).
// Part 1: Shipments > Receive shipment: destination, supplier, reference, total landing cost (freight,
// duty, clearing), one line per product with quantity and factory cost, then Already arrived.
// Part 2: Verify and receive: count what arrived, give a reason for any difference; verifying
// posts the stock as a FIFO batch and spreads the landing cost over the lines (true cost per unit).
// Costs are hidden from the Stock Manager after saving (finance-only fields). Parts run in order:
// part 2 verifies the newest arrived shipment. Mock data only.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const STOCK = 'stock1@yannis.demo'
const LABEL = 'Lagos container, December'
const vis = (loc) => loc.filter({ visible: true }).first()

async function newestArrived() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [row] = await sql`SELECT id FROM shipments WHERE status = 'ARRIVED' ORDER BY created_at DESC LIMIT 1`
    if (!row) throw new Error('no arrived shipment: record part 1 first')
    return row.id
  } finally {
    await sql.end()
  }
}
async function signIn(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(STOCK)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3000)
  if (phone) await clearPhonePrompts(page, 5000)
}

export default {
  id: '32',
  series: 'Stock',
  title: 'Receiving a shipment',
  subtitle: 'Record what the supplier sent, count it, and post it into stock.',
  audience: 'Stock Managers',
  signedInAs: 'Stock Manager (demo account)',
  endText: 'Count before you verify. The landing cost you enter is what makes every sale’s true profit correct.',
  next: '33 Transferring stock',

  parts: [
    {
      title: 'Record the shipment',
      who: 'Stock Manager',
      sub: 'Supplier, landing cost, and one line per product.',
      steps: ['Receive shipment', 'Supplier and costs', 'Lines', 'Already arrived'],
      async run(s) {
        const { page } = s
        await signIn(s, '/admin/shipments')
        s.showtime()
        await s.caption('Shipments: stock coming in from suppliers', 2600)
        await s.caption('Step 1: Actions, then Receive shipment', 300)
        await s.click(vis(page.locator('button', { hasText: 'Actions' })), 700)
        await s.click(vis(page.getByRole('button', { name: 'Receive shipment' }).or(page.getByRole('link', { name: 'Receive shipment' })).last()), 400)
        await s.settle(2600)
        await s.caption('Step 2: where it goes, who sent it, and the waybill number', 300)
        await s.click(page.locator('[id$="-destination"]'), 700)
        await s.click(vis(page.getByRole('option', { name: /Lagos Main Warehouse/ })), 500)
        await s.type(page.getByLabel('Label'), LABEL, 30)
        await s.type(page.getByLabel('Supplier name'), 'Janis Nutraceuticals', 30)
        await s.type(page.getByLabel('Supplier reference'), 'BOL-2026-1207', 40)
        await s.caption('Total landing cost: freight, duty and clearing for the whole shipment', 300)
        await s.type(page.getByLabel(/^Total landing cost/), '450000', 70)
        await s.caption('Step 3: one line per product: how many, and the factory cost of one unit', 300)
        await s.click(page.locator('[id^="line-"][id$="-product"]').first(), 700)
        // The list runs past the bottom of the screen: search it first.
        await page.keyboard.type('NBS', { delay: 90 })
        await sleep(600)
        await s.click(vis(page.getByRole('option', { name: /^NBS-23/ })), 500)
        await s.type(page.getByLabel('Line 1 quantity'), '1000', 70)
        await s.type(page.getByLabel('Line 1 factory cost'), '18000', 70)
        await s.caption('Still on the way? Save as planned. Here it is already at the warehouse', 300)
        await s.click(vis(page.getByRole('button', { name: 'Already arrived' })), 400)
        await s.settle(3000)
        await s.caption('Saved as Arrived. Nothing is in stock yet: first you count it', 3000)
      },
    },
    {
      title: 'Count it into stock',
      who: 'Stock Manager',
      sub: 'Verify: what actually arrived, and why if it differs.',
      steps: ['Verify and receive', 'Count', 'Confirm'],
      async run(s) {
        const { page } = s
        const id = await newestArrived()
        await signIn(s, `/admin/shipments/${id}`)
        s.showtime()
        await s.caption('The shipment, waiting to be counted', 2600)
        await s.caption('Step 1: Actions, then Verify and receive', 300)
        await s.click(vis(page.locator('button', { hasText: 'Actions' })), 700)
        await s.click(vis(page.getByRole('button', { name: /^Verify and receive/ })), 1600)
        const qty = vis(page.getByRole('dialog').last().locator('input').first())
        await s.caption('Step 2: type what you counted. Here two cartons were damaged: 998, not 1,000', 300)
        await qty.fill('')
        await s.type(qty, '998', 90)
        await s.type(vis(page.getByPlaceholder(/damaged in transit/)), '2 units damaged in transit', 30)
        await s.caption('Any difference needs a reason. It stays on the shipment', 2800)
        await s.caption('Step 3: Confirm receipts', 300)
        await s.click(vis(page.getByRole('button', { name: 'Confirm receipts' })), 400)
        await s.settle(3200)
        await s.moveTo(vis(page.getByText('Line items', { exact: false })))
        await s.caption('Verified. The stock is in the warehouse as one batch: sold first in, first out', 3400)
        await s.caption('Finance sees the true cost of each unit: factory cost plus its share of landing', 3200)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Shipments on your phone',
      who: 'Stock Manager',
      sub: 'See what is coming in, and its status.',
      steps: ['Shipments', 'Open one'],
      async run(s) {
        const { page } = s
        await signIn(s, '/admin/shipments', { phone: true })
        s.showtime()
        await s.caption('Shipments on a phone: totals by status first', 2800)
        await s.caption('Then one card per shipment. Tap one to open it', 300)
        await s.scroll(500, 80, 40)
        await sleep(900)
        await s.click(vis(page.locator('main').getByText(/^SHIP-/)), 400)
        await s.settle(2800)
        await s.caption('Its steps, supplier, lines and where the stock went', 2800)
      },
    },
  ],
}
