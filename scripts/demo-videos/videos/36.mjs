// 36: The stock-out report (Head of Logistics; Stock Managers have the same page for their branches).
// Stock out: units sold (delivered) and written off per product for the dates picked, then one
// product's transactions: each with its order, location and who did it. Exports for both.
// Recorded as the Head of Logistics because the demo Stock Manager holds only Lagos Branch, which
// has no deliveries yet. Returns (restock or write off) are in the 3PL portal: video 37.
// Mock data only.
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const HOL = 'hol@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()

async function open(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(HOL)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3200)
  if (phone) await clearPhonePrompts(page, 5000)
}

export default {
  id: '36',
  series: 'Logistics',
  title: 'The stock-out report',
  subtitle: 'Every unit that left stock: sold or written off, and by whom.',
  audience: 'Heads of Logistics and Stock Managers',
  signedInAs: 'Head of Logistics (demo account)',
  endText: 'Every unit out has an order or a reason. If one does not, ask about it the same day.',
  next: '37 3PL portal: your orders',

  parts: [
    {
      title: 'Stock out',
      who: 'Head of Logistics',
      sub: 'Units sold and written off, per product.',
      steps: ['Totals', 'Per product', 'Transactions', 'Export'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/inventory/stock-out')
        s.showtime()
        await s.caption('Stock out: every unit that left stock in the dates picked', 3000)
        await s.moveTo(vis(page.locator('main').getByText('Written off', { exact: true })))
        await s.caption('Sold means delivered to a customer. Written off means damaged or lost', 3200)
        const row = vis(page.locator('main tbody tr', { hasText: 'NBS-23' }))
        await s.moveTo(row)
        await s.caption('One row per product. View shows each unit', 300)
        await s.click(row.getByRole('link', { name: 'View' }).or(row.getByRole('button', { name: 'View' })).first(), 400)
        await s.settle(3000)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('Each one: when, sold or written off, the order, the location and who did it', 3600)
        await s.moveTo(vis(page.getByRole('button', { name: /Export transactions/ }).or(page.getByRole('link', { name: /Export transactions/ }))))
        await s.caption('Export transactions for a spreadsheet', 2600)
        await s.caption('Stock Managers have the same page, for the branches they hold', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Stock out on your phone',
      who: 'Head of Logistics',
      sub: 'Totals, then one card per product.',
      steps: ['Totals', 'Products'],
      async run(s) {
        await open(s, '/admin/inventory/stock-out', { phone: true })
        s.showtime()
        await s.caption('Stock out on a phone: sold and written off first', 2800)
        await s.caption('Then one card per product', 300)
        await s.scroll(600, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
