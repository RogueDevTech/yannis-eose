// 59: Reports and exports (Super Admin).
// Part 1: Reports: Product Performance, its columns and export.
// Part 2: Data > Export: any list as CSV or Excel, with filters.
// Part 3: Revenue by source: the dashboard strips in naira instead of counts.
// Read-only: nothing to reset (exports download to the recording browser and are discarded).
// Found while building it (fixed on fix/closer-dashboard-call-history): reports showed "This month"
// but fetched all time; per-product ad spend dropped spend logged against a campaign;
// /admin/revenue-by-source opened as a blank page.
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const ADMIN = 'admin@demo.yannis'
const vis = (loc) => loc.filter({ visible: true }).first()

async function open(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(ADMIN)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3500)
  if (phone) await clearPhonePrompts(page, 5000)
}

export default {
  id: '59',
  series: 'Leadership and admin',
  title: 'Reports and exports',
  subtitle: 'Any number, for any period, as a spreadsheet.',
  audience: 'Leadership and admins',
  signedInAs: 'Super Admin (demo account)',
  endText: 'Reports for the big picture, Export for the raw list. Both follow the dates you pick.',
  next: '60 Importing data',

  parts: [
    {
      title: 'Reports',
      who: 'Admin',
      sub: 'Pick a report, the columns, export.',
      steps: ['Pick a report', 'Columns', 'Export'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/reports')
        s.showtime()
        await s.caption('Reports: one place for performance, marketing, operations and finance', 3200)
        await s.caption('Step 1: open a report. Here, Product Performance', 300)
        await s.click(vis(page.locator('main').getByText('Product Performance', { exact: true })), 400)
        await s.settle(3500)
        await s.moveTo(vis(page.locator('main tbody tr')))
        await s.caption('Every product side by side: orders, rates, revenue, ad spend and profit', 3400)
        await s.caption('It follows the dates at the top. This month here', 2400)
        await s.caption('Step 2: Columns: choose what to show', 300)
        await s.click(vis(page.getByRole('button', { name: /^Columns/ })), 800)
        await s.click(vis(page.locator('label').filter({ hasText: /^Returns$/ })), 600)
        await s.caption('Returns is now a column', 1600)
        await page.keyboard.press('Escape')
        await sleep(600)
        await s.caption('Step 3: Export, as CSV or Excel', 300)
        await s.click(vis(page.getByRole('button', { name: 'Export', exact: true })), 900)
        const dlg = vis(page.getByRole('dialog'))
        await s.click(vis(dlg.getByRole('button', { name: /^Generate/ })), 400)
        await s.settle(2500)
        await s.moveTo(vis(page.getByRole('button', { name: /^Download/ })))
        await s.caption('Ready. Download opens in Excel or Google Sheets', 2800)
        await page.keyboard.press('Escape')
        await sleep(600)
      },
    },
    {
      title: 'Export any list',
      who: 'Admin',
      sub: 'Orders, stock, invoices and more.',
      steps: ['Pick a list', 'Filters', 'Generate'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/data/export')
        s.showtime()
        await s.caption('Data, then Export: the raw lists behind every page', 3000)
        await s.caption('Step 1: pick a list. Here, Sales Orders', 300)
        await s.click(vis(page.locator('main button').filter({ hasText: 'Sales Orders' })), 900)
        const dlg = vis(page.getByRole('dialog'))
        await s.caption('Step 2: the dates and filters. Only what you pick goes in the file', 3200)
        await s.moveTo(vis(dlg.getByText('Format', { exact: true })))
        await s.caption('CSV, Excel or PDF', 2200)
        await s.caption('Step 3: Generate report', 300)
        await s.click(vis(dlg.getByRole('button', { name: 'Generate report' })), 400)
        await s.settle(3500)
        await s.moveTo(vis(page.getByRole('button', { name: /^Download/ })))
        await s.caption('How many rows and columns, then Download', 2800)
        await s.caption('Only people given export permission can download. Keep these files safe: they hold customer details', 3600)
        await page.keyboard.press('Escape')
        await sleep(600)
      },
    },
    {
      title: 'Revenue by source',
      who: 'Admin',
      sub: 'The strips in naira.',
      steps: ['Revenue', 'Read it'],
      async run(s) {
        const { page } = s
        await open(s, '/admin')
        s.showtime()
        await s.caption('The dashboard counts orders. It can show the money instead', 3000)
        await s.click(vis(page.locator('main').getByRole('button', { name: /^Today/ })), 800)
        await s.click(vis(page.getByRole('button', { name: 'This month', exact: true })), 500)
        const done = page.getByRole('button', { name: 'Done', exact: true }).filter({ visible: true })
        if (await done.count()) await s.click(done.first(), 400)
        await s.settle(3500)
        await s.caption('Step 1: Actions, then pick Revenue (Net)', 300)
        await s.click(vis(page.locator('main button', { hasText: 'Actions' })), 700)
        await s.click(vis(page.getByRole('button', { name: /Count only/ })), 800)
        await s.click(vis(page.getByRole('option', { name: 'Revenue (Net)' }).or(page.getByRole('button', { name: 'Revenue (Net)', exact: true }))), 500)
        await page.keyboard.press('Escape')
        await s.settle(3500)
        await s.moveTo(vis(page.locator('main').getByText('Delivered', { exact: true })))
        await s.caption('Each strip now shows the value: delivered and remitted, by kind of order', 3400)
        await s.scroll(400)
        await s.caption('Net takes off the delivery cost. Gross is the full order value', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Reports on your phone',
      who: 'Admin',
      sub: 'Open any report.',
      steps: ['Reports'],
      async run(s) {
        await open(s, '/admin/reports', { phone: true })
        s.showtime()
        await s.caption('Reports on a phone: tap one to open it', 2800)
        await s.scroll(500, 80, 40) // the phone recorder writes no frames while the screen is still
        await sleep(1500)
      },
    },
  ],
}
