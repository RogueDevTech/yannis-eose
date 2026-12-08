// 58: Reading the CEO dashboard (CEO, the Super Admin account).
// Part 1: the top line: ROAS, delivered revenue, ad spend, and the "i" breakdowns.
// Part 2: the order strips: what each one counts.
// Part 3: the money strips: marketing spend, revenue and profit, remittance.
// Part 4: comparing two months (Compare).
// Read-only: nothing to reset. Mock data only.
// Found while building it (fixed on fix/closer-dashboard-call-history): the breakdown pop-ups
// showed internal codes (AD_SPEND, edge-form, "cart graduated"); Compare from the dashboard crashed
// (wrong payload shape), showed money without ₦ and coloured every rise green.
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const CEO = 'admin@demo.yannis'
const vis = (loc) => loc.filter({ visible: true }).first()

async function open(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(CEO)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3500)
  if (phone) await clearPhonePrompts(page, 5000)
}
async function thisMonth(s) {
  const { page } = s
  await s.click(vis(page.locator('main').getByRole('button', { name: /^Today/ })), 800)
  await s.click(vis(page.getByRole('button', { name: 'This month', exact: true })), 500)
  const done = page.getByRole('button', { name: 'Done', exact: true }).filter({ visible: true })
  if (await done.count()) await s.click(done.first(), 400)
  await s.settle(3500)
}
const heading = (page, text) => vis(page.locator('main h2').filter({ hasText: new RegExp(`^${text}$`, 'i') }))
/** Scroll a section heading to the top third of the screen, then point at it. */
async function toSection(s, text) {
  const h = heading(s.page, text)
  await h.evaluate((e) => window.scrollTo({ top: e.getBoundingClientRect().top + window.scrollY - 120, behavior: 'smooth' }))
  await sleep(900)
  await s.moveTo(h)
}
/** Open the "i" next to a tile label, hold, close. */
async function peek(s, near, caption, hold = 3200) {
  const { page } = s
  const tile = vis(page.locator('main').getByText(near, { exact: true }).locator('xpath=ancestor::*[.//button[@aria-label="View breakdown"]][1]'))
  await s.click(vis(tile.getByRole('button', { name: 'View breakdown' })), 900)
  await s.caption(caption, hold)
  await page.keyboard.press('Escape')
  await sleep(700)
}

export default {
  id: '58',
  series: 'Leadership and admin',
  title: 'Reading the CEO dashboard',
  subtitle: 'What each strip counts, and how to compare two months.',
  audience: 'CEO and leadership',
  signedInAs: 'Super Admin (demo account)',
  endText: 'Pick the dates first. Each strip counts one kind of order, and every "i" shows how a number is made.',
  next: '59 Reports and exports',

  parts: [
    {
      title: 'The top line',
      who: 'CEO',
      sub: 'ROAS, revenue and ad spend.',
      steps: ['Dates', 'ROAS', 'Breakdowns'],
      async run(s) {
        const { page } = s
        await open(s, '/admin')
        s.showtime()
        await s.caption('The CEO dashboard. Every number follows the dates at the top', 3000)
        await s.caption('Step 1: pick the dates. Here, this month', 300)
        await thisMonth(s)
        await s.moveTo(vis(page.locator('main').getByText('ROAS', { exact: true })))
        await s.caption('ROAS: delivered revenue for each naira of approved ad spend. 2x or more is green', 3600)
        await s.caption('Step 2: the small "i" shows how a number is made', 300)
        await peek(s, 'Delivered revenue', 'Delivered revenue: form orders plus cart orders that were delivered', 3400)
        await peek(s, 'Ad spend', 'Only approved ad spend counts. Spend waiting for approval is left out', 3200)
      },
    },
    {
      title: 'The order strips',
      who: 'CEO',
      sub: 'One strip for each kind of order.',
      steps: ['Total orders', 'Funnel', 'Cart, offline, follow-up'],
      async run(s) {
        const { page } = s
        await open(s, '/admin')
        await thisMonth(s)
        s.showtime()
        await toSection(s, 'Total orders')
        await s.caption('Total orders: every kind of order, by stage. This is the number for the whole business', 3600)
        await peek(s, 'Total', 'Form orders at every stage; the other kinds count once they are delivered', 3400)
        await s.moveTo(vis(page.locator('main').getByText('CR', { exact: true })))
        await s.caption('CR: how many were confirmed. DR: how many confirmed orders were delivered', 3400)
        await toSection(s, 'Order funnel')
        await s.caption('Order funnel: orders from sales forms and imports. Marketing is judged on these', 3400)
        await toSection(s, 'Cart orders')
        await s.caption('Cart orders: customers who left a form part-filled and were won back by CS', 3200)
        await toSection(s, 'Offline orders')
        await s.caption('Offline orders: typed in by staff, from calls and messages', 2800)
        await toSection(s, 'Follow-up orders')
        await s.caption('Follow-up: repeat sales to past customers. They never count toward marketing ROAS', 3400)
        await s.caption('Click any number to open the orders behind it', 2600)
      },
    },
    {
      title: 'The money',
      who: 'CEO',
      sub: 'Spend, profit and cash.',
      steps: ['Marketing spend', 'True profit', 'Remittance'],
      async run(s) {
        const { page } = s
        await open(s, '/admin')
        await thisMonth(s)
        s.showtime()
        await toSection(s, 'Marketing spend')
        await s.caption('Marketing spend: ad spend, marketing orders, and the cost of each order: CPA', 3400)
        await toSection(s, 'Revenue & profit')
        await s.moveTo(vis(page.locator('main').getByText('True Profit', { exact: true })))
        await s.caption('True profit: revenue minus goods, delivery, ads and every expense', 3400)
        await toSection(s, 'Remittance')
        await s.caption('Remittance: delivered orders whose cash is in, and those still owed', 3200)
        await s.scroll(400)
        await s.caption('Below: shortcuts into Sales, Logistics, Marketing and Finance', 2800)
      },
    },
    {
      title: 'Compare two months',
      who: 'CEO',
      sub: 'Month against month, side by side.',
      steps: ['Compare', 'Pick the months', 'Read it'],
      async run(s) {
        const { page } = s
        await open(s, '/admin')
        s.showtime()
        await s.caption('Step 1: Actions, then Compare', 300)
        await s.click(vis(page.locator('main button', { hasText: 'Actions' })), 700)
        await s.click(vis(page.getByRole('button', { name: 'Compare', exact: true })), 900)
        const dlg = vis(page.getByRole('dialog'))
        await s.caption('Step 2: month against month. Here, November and December so far', 300)
        const months = dlg.locator('input[type=month]')
        await months.nth(0).fill('2026-11')
        await sleep(600)
        await months.nth(1).fill('2026-12')
        await sleep(600)
        await s.moveTo(vis(dlg.getByText('Metrics to compare', { exact: true })))
        await s.caption('Every figure is ticked. Untick any you do not need', 2600)
        await s.click(vis(dlg.getByRole('button', { name: 'Compare', exact: true })), 400)
        await s.settle(4000)
        await s.caption('Step 3: each figure for both months, and the change between them', 3400)
        await s.scroll(400)
        await s.caption('Green is better, red is worse. A cost that falls shows green', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'The dashboard on your phone',
      who: 'CEO',
      sub: 'Every strip, one under another.',
      steps: ['Dashboard'],
      async run(s) {
        await open(s, '/admin', { phone: true })
        s.showtime()
        await s.caption('On a phone the strips stack. Scroll down through them', 3000)
        await s.scroll(600, 80, 40) // the phone recorder writes no frames while the screen is still
        await sleep(1200)
        await s.scroll(600, 80, 40)
        await s.caption('Tap a number to see its orders', 2400)
      },
    },
  ],
}
