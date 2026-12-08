// 40: Finance overview and true profit (Finance).
// Part 1: the Finance dashboard: revenue (delivered and remitted orders, by delivery date), each
// cost (landed COGS by FIFO, delivery fees, approved ad spend, commission, fulfillment, operational
// loss) and true profit = revenue minus all of them. Part 2: Finance overview: the cash side:
// delivered, remitted, awaiting, pending batches and disputed, then gross to expected net.
// Found while building it (fixed on fix/closer-dashboard-call-history): Today showed Revenue ₦0
// (the profit report cut the day at midnight UTC), and Gross Order Value counted 91 orders while
// summing the 84 remitted ones. Mock data only (demo Finance account).
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const FIN = 'finance@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()

async function open(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(FIN)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3200)
  if (phone) await clearPhonePrompts(page, 5000)
}
async function thisMonth(s) {
  const { page } = s
  await s.click(vis(page.getByRole('button', { name: /^Today/ })), 800)
  await s.click(vis(page.getByRole('button', { name: 'This month', exact: true })), 500)
  const done = page.getByRole('button', { name: 'Done', exact: true }).filter({ visible: true })
  if (await done.count()) await s.click(done.first(), 400)
  await s.settle(3200)
}

export default {
  id: '40',
  series: 'Finance',
  title: 'Finance overview and true profit',
  subtitle: 'What the business really made, and where the cash is.',
  audience: 'Finance',
  signedInAs: 'Finance (demo account)',
  endText: 'Profit counts only delivered orders. Cash counts only what was remitted. Check both every week.',
  next: '41 Cash remittance',

  parts: [
    {
      title: 'True profit',
      who: 'Finance',
      sub: 'Revenue minus every cost.',
      steps: ['Pick the dates', 'Revenue', 'Costs', 'True profit'],
      async run(s) {
        const { page } = s
        await open(s, '/admin')
        s.showtime()
        await s.caption('The Finance dashboard. It opens on today', 2600)
        await s.caption('Step 1: pick the dates. Here, this month', 300)
        await thisMonth(s)
        await s.moveTo(vis(page.locator('main').getByText('Revenue', { exact: true })))
        await s.caption('Revenue: orders delivered in these dates. Unconfirmed or returned orders are not revenue', 3600)
        await s.moveTo(vis(page.locator('main').getByText('Landed COGS', { exact: true })))
        await s.caption('Then every cost. Landed COGS: what the delivered units cost, shipping included, oldest stock first', 3800)
        await s.moveTo(vis(page.locator('main').getByText('Ad Spend', { exact: true })))
        await s.caption('Delivery fees, approved ad spend and commission', 2800)
        await s.moveTo(vis(page.locator('main').getByText('Operational Loss', { exact: true })))
        await s.caption('Operational loss: stock written off or lost between locations', 3000)
        await s.moveTo(vis(page.locator('main').getByText('True Profit', { exact: true })))
        await s.caption('True profit: revenue minus all of these. Net margin is that profit as a share of revenue', 3600)
      },
    },
    {
      title: 'Where the cash is',
      who: 'Finance',
      sub: 'Delivered, remitted, and still owed.',
      steps: ['Delivered', 'Remitted', 'Awaiting', 'Expected net'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/finance/overview')
        s.showtime()
        await s.caption('Finance overview: the cash side, this month. Delivered is not the same as paid in', 3200)
        await s.moveTo(vis(page.locator('main').getByText('Total delivered', { exact: true })))
        await s.caption('Total delivered: the money customers paid the delivery partners', 3000)
        await s.moveTo(vis(page.locator('main').getByText('Remitted', { exact: true })))
        await s.caption('Remitted: what has reached the company and you have marked received', 3000)
        await s.moveTo(vis(page.locator('main').getByText(/^Awaiting: All time/)))
        await s.caption('Awaiting: delivered, but not yet on any remittance. This is the cash to chase', 3400)
        await s.moveTo(vis(page.locator('main').getByText('Pending Batches', { exact: true })))
        await s.caption('Pending batches: sent by a partner, waiting for you to check. Disputed: you found a problem', 3600)
        await s.moveTo(vis(page.locator('main').getByText(/^Expected Net/)))
        await s.caption('Then from gross order value, minus delivery and other fees, to the net you should receive', 3400)
        await s.caption('Disbursements and Payroll have their own tabs', 2600)
      },
    },
  ],

  mobileParts: [
    {
      title: 'True profit on your phone',
      who: 'Finance',
      sub: 'Revenue, costs and profit, one under another.',
      steps: ['Revenue', 'Costs'],
      async run(s) {
        await open(s, '/admin', { phone: true })
        s.showtime()
        await s.caption('The Finance dashboard on a phone: revenue and true profit first', 2800)
        await s.caption('Then each cost', 300)
        await s.scroll(700, 80, 40)
        await sleep(1500)
        await s.caption('Same numbers as on a computer', 2400)
      },
    },
  ],
}
