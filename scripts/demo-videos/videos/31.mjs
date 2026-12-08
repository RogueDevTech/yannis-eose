// 31: Products and stock levels (Stock Manager).
// Part 1: Inventory: totals (stock, reserved, available, locations), the low-stock warning, one row
// per product and location; View shows that stock's movements (the shipment verified in video 32
// shows as an intake). Part 2: Our warehouses and Products. Mock data only.
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const STOCK = 'stock1@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()

async function open(s, path, { phone = false } = {}) {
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
const nbsRow = (page) => vis(page.locator('main tbody tr', { hasText: 'NBS-23' }).filter({ hasText: 'Lagos Main Warehouse' }))

export default {
  id: '31',
  series: 'Stock',
  title: 'Products and stock levels',
  subtitle: 'How much you have, where it is, and what is already promised to orders.',
  audience: 'Stock Managers',
  signedInAs: 'Stock Manager (demo account)',
  endText: 'Check Inventory every morning: low stock you catch today is a stock-out you avoid next week.',
  next: '32 Receiving a shipment',

  parts: [
    {
      title: 'Inventory',
      who: 'Stock Manager',
      sub: 'Stock, reserved and available, per product and location.',
      steps: ['Totals', 'Low stock', 'One product', 'Its movements'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/inventory')
        s.showtime()
        await s.caption('Inventory: every product, in every location', 2800)
        await s.moveTo(vis(page.getByText('Reserved', { exact: true })))
        await s.caption('Reserved is stock promised to confirmed orders. Available is what you can still sell', 3400)
        await s.moveTo(vis(page.getByText(/below the 100-unit threshold/)))
        await s.caption('This warns you about products running low, or out of stock', 3000)
        await s.caption('Search for a product. Here, NBS-23', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: 'Search' })), 500)
        await s.type(vis(page.getByPlaceholder(/Search by product name/)), 'NBS-23', 60)
        await s.click(vis(page.getByRole('dialog').last().getByRole('button', { name: 'Search', exact: true })), 400)
        await s.settle(2400)
        await s.moveTo(nbsRow(page))
        await s.caption('One row per location: stock, reserved and available', 2800)
        await s.caption('View shows how this stock moved', 300)
        await s.click(nbsRow(page).getByRole('link', { name: 'View' }).or(nbsRow(page).getByRole('button', { name: 'View' })), 400)
        await s.settle(2800)
        await s.caption('Every movement: shipments in, orders out, transfers and adjustments, with who and when', 3400)
      },
    },
    {
      title: 'Warehouses and products',
      who: 'Stock Manager',
      sub: 'Your sites, and the product list.',
      steps: ['Our warehouse', 'Products'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/inventory/warehouses')
        s.showtime()
        await s.caption('Our warehouses: the company’s own sites, where shipments arrive', 3000)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('How many products each holds, and how many units', 2800)
        await s.caption('Stock with logistics partners shows in Inventory too, as its own location', 3000)
        await s.goto('/admin/products')
        await s.settle(2800)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('Products: each one with its total stock across every location', 3000)
        await s.caption('Offers, the packages customers buy, are on the Offers tab. Video 23 covers them', 3200)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Inventory on your phone',
      who: 'Stock Manager',
      sub: 'Totals, then one card per product and location.',
      steps: ['Totals', 'Cards'],
      async run(s) {
        await open(s, '/admin/inventory', { phone: true })
        s.showtime()
        await s.caption('Inventory on a phone: stock, reserved and available first', 2800)
        await s.caption('Then one card per product and location', 300)
        await s.scroll(800, 80, 40)
        await sleep(1500)
        await s.caption('Check it every morning for low stock', 2400)
      },
    },
  ],
}
