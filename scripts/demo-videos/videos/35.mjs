// 35: Logistics partners and their performance (Head of Logistics).
// Part 1: Logistics companies: each partner location with its stock and low-stock alert, the
// Companies tab, and Actions (Create Company, Create Location, Import from Excel): shown, not used.
// Part 2: Logistics Analysis: assigned, delivered, delivery rate, remitted and owing per partner,
// and the stock check (received minus sold, sent on and written off must equal what is on the
// shelf). Then one partner's page. Demo partner stock has an "Opening stock at the partner"
// adjustment (the demo seed loaded stock without history). Mock data only.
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
  id: '35',
  series: 'Logistics',
  title: 'Logistics partners and their performance',
  subtitle: 'Your delivery partners, the stock they hold, and how well they deliver and pay.',
  audience: 'Heads of Logistics',
  signedInAs: 'Head of Logistics (demo account)',
  endText: 'Check Logistics Analysis every week: delivery rate, cash owing, and whether the stock adds up.',
  next: '36 The stock-out report',

  parts: [
    {
      title: 'Your partners',
      who: 'Head of Logistics',
      sub: 'Every partner location and its stock.',
      steps: ['Locations', 'Companies', 'Add one'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/logistics/partners')
        s.showtime()
        await s.caption('Logistics companies: the partners who deliver your orders', 2800)
        await s.moveTo(vis(page.locator('main tbody tr', { hasText: 'OSUN ONDO EKITI' })))
        await s.caption('One row per location: where it is, the stock it holds, and its low-stock alert', 3400)
        await s.click(vis(page.locator('main').getByRole('button', { name: /^Companies/ }).or(page.getByRole('tab', { name: /^Companies/ }))), 400)
        await s.settle(2000)
        await s.caption('Companies: one partner can have several locations', 2800)
        await s.caption('New partner? Actions: Create Company, then Create Location', 300)
        await s.click(vis(page.locator('button', { hasText: 'Actions' })), 700)
        await s.moveTo(vis(page.getByRole('button', { name: 'Create Location' })))
        await s.caption('Or Import from Excel to add many at once', 2600)
        await page.keyboard.press('Escape')
        await sleep(500)
      },
    },
    {
      title: 'How each partner performs',
      who: 'Head of Logistics',
      sub: 'Logistics Analysis: deliveries, cash and stock.',
      steps: ['Team totals', 'Each partner', 'Stock check', 'One partner'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/logistics/team')
        s.showtime()
        await s.caption('Logistics Analysis: every partner for the dates picked', 2800)
        await s.moveTo(vis(page.locator('main').getByText('Owing', { exact: true })))
        await s.caption('Owing: cash for delivered orders the partners have not remitted yet', 3200)
        const row = vis(page.locator('main tbody tr', { hasText: 'EMPRESS' }))
        await s.moveTo(row)
        await s.caption('Per partner: orders assigned, delivered and the delivery rate, then cash remitted and owing', 3600)
        await s.moveTo(vis(row.getByText(/Balanced|off/)))
        await s.caption('Stock status: what they received, minus what they sold or sent on, must equal their shelf', 3600)
        await s.caption('Balanced is good. Units off means stock to count with them', 2800)
        await s.caption('Details opens one partner', 300)
        await s.click(vis(row.getByRole('link', { name: 'Details' }).or(row.getByRole('button', { name: 'Details' }))), 400)
        await s.settle(3000)
        await s.caption('Their stock, deliveries and cash, then each product, with the same check', 3400)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Partners on your phone',
      who: 'Head of Logistics',
      sub: 'Logistics Analysis as cards.',
      steps: ['Totals', 'Each partner'],
      async run(s) {
        await open(s, '/admin/logistics/team', { phone: true })
        s.showtime()
        await s.caption('Logistics Analysis on a phone: team totals first', 2800)
        await s.caption('Then one card per partner. Owing in red needs chasing', 300)
        await s.scroll(800, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
