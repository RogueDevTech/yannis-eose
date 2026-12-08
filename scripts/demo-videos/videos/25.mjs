// 25: Your orders (Media Buyer).
// /admin/marketing/orders: the stat strip (tiles filter the list), the list with masked phones,
// and an order opened read-only: its activity shows who it is attributed to and every step CS
// took. The strip and list come from the same filters (CLAUDE.md, MEDIA_BUYER data flow).
// Mock data only.
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const MB = 'mb.lagos3@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()

async function orders(s, { phone = false } = {}) {
  const { page } = s
  await s.signIn(MB)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto('/admin/marketing/orders')
  await s.settle(3200)
  if (phone) await clearPhonePrompts(page, 5000)
}
async function thisMonth(s) {
  const { page } = s
  await s.click(vis(page.getByRole('button', { name: /^Today/ })), 800)
  await s.click(vis(page.getByRole('button', { name: 'This month', exact: true })), 500)
  await s.click(vis(page.getByRole('button', { name: 'Done', exact: true })), 400)
  await s.settle(3000)
}
const tile = (page, name) => vis(page.locator('main').getByRole('button', { name: new RegExp(`^${name}\\s`) }))

export default {
  id: '25',
  series: 'Marketing',
  title: 'Your orders',
  subtitle: 'Every order from your forms, and what CS did with it.',
  audience: 'Media Buyers',
  signedInAs: 'Media Buyer (demo account)',
  endText: 'Check your unconfirmed and deleted orders: they tell you which ads bring buyers and which bring browsers.',
  next: '26 Form analytics and failed submits',

  parts: [
    {
      title: 'The list',
      who: 'Media Buyer',
      sub: 'Totals on top; click one to filter the list.',
      steps: ['Dates', 'Totals', 'Filter', 'Search'],
      async run(s) {
        const { page } = s
        await orders(s)
        s.showtime()
        await s.caption('My Orders: every order that came in through your forms', 2800)
        await s.caption('Step 1: pick the dates. Here, this month', 300)
        await thisMonth(s)
        await s.moveTo(tile(page, 'Total'))
        await s.caption('Totals by stage: unassigned, assigned, unconfirmed, confirmed, delivered', 3200)
        await s.moveTo(vis(page.getByText('CR', { exact: true })))
        await s.caption('CR is your confirmation rate, DR your delivery rate', 2800)
        await s.caption('Step 2: click a total to see only those orders. Here, Delivered', 300)
        await s.click(tile(page, 'Delivered'), 400)
        await s.settle(2600)
        await s.moveTo(vis(page.locator('main tbody tr')))
        await s.caption('Phone numbers are hidden. Customers belong to the business, not to one person', 3200)
        await s.caption('Deleted shows orders CS removed, such as duplicates and fake entries', 3000)
      },
    },
    {
      title: 'One order',
      who: 'Media Buyer',
      sub: 'Read-only: see what happened, step by step.',
      steps: ['Open an order', 'Activity'],
      async run(s) {
        const { page } = s
        await orders(s)
        s.showtime()
        await s.caption('Click an order to open it', 300)
        await s.click(vis(page.locator('main tbody tr a').first()), 400)
        await s.settle(2800)
        await s.moveTo(vis(page.getByText('View only', { exact: true })))
        await s.caption('You can see it, but not change it. CS works the order', 2800)
        await s.moveTo(vis(page.getByText(/attributed to media buyer/)))
        await s.caption('Order Activity: which form it came from, that it counts to you, and every step after', 3400)
        await s.caption('An order stuck for days? Ask the Head of CS, and name the order number', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Your orders on your phone',
      who: 'Media Buyer',
      sub: 'Totals first, then one card per order.',
      steps: ['Totals', 'Quick look', 'View order'],
      async run(s) {
        const { page } = s
        await orders(s, { phone: true })
        s.showtime()
        await s.caption('Your orders on a phone: totals first', 2800)
        await s.caption('Then one card per order. Tap a card for a quick look', 300)
        await s.scroll(700, 80, 40)
        await sleep(1200)
        await s.click(vis(page.locator('main button', { hasText: 'YNS-' })), 1400)
        await s.caption('Status, product, amount and the form it came from', 2800)
        await s.caption('View order opens the whole order, read-only, with every step CS took', 300)
        await s.click(vis(page.getByRole('dialog').last().getByRole('link', { name: 'View order' })), 400)
        await s.settle(2800)
        await sleep(800)
      },
    },
  ],
}
