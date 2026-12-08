// 22: Your marketing dashboard (Media Buyer).
// The plan named /admin/marketing/overview, but it needs marketing.team.overview.view (Head of
// Marketing / admin); a media buyer's numbers live on their dashboard. CPA = ad spend / orders,
// True ROAS = delivered revenue / ad spend (checked against the page: 728,000 / 149 = 4,886 and
// 960,000 / 728,000 = 1.32x). Needs seed-ad-spend.mjs (funded, approved spend Nov-Dec).
// Mock data only.
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const MB = 'mb.lagos3@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()

async function home(s, { phone = false } = {}) {
  const { page } = s
  await s.signIn(MB)
  await s.goto('/admin')
  await s.settle(2400)
  if (phone) await clearPhonePrompts(page, 5000)
  else await skipOnboarding(page)
}
async function thisMonth(s) {
  const { page } = s
  await s.click(vis(page.getByRole('button', { name: /^Today/ })), 800)
  await s.click(vis(page.getByRole('button', { name: 'This month', exact: true })), 500)
  await s.click(vis(page.getByRole('button', { name: 'Done', exact: true })), 400)
  await s.settle(3200)
}

export default {
  id: '22',
  series: 'Marketing',
  title: 'Your marketing dashboard',
  subtitle: 'Your orders, ad spend, CPA and true ROAS in one place.',
  audience: 'Media Buyers',
  signedInAs: 'Media Buyer (demo account)',
  endText: 'Watch CPA and true ROAS every day. Orders are not money until they are delivered.',
  next: '23 Creating offers',

  parts: [
    {
      title: 'Your numbers',
      who: 'Media Buyer',
      sub: 'Orders from your campaigns, and what they cost you.',
      steps: ['Pick the dates', 'Orders', 'CPA', 'True ROAS'],
      async run(s) {
        const { page } = s
        await home(s)
        s.showtime()
        await s.caption('Your dashboard shows only your own campaigns. It opens on today', 3000)
        await s.caption('Step 1: pick the dates. Here, this month', 300)
        await thisMonth(s)
        await s.moveTo(vis(page.getByText('Total', { exact: true })))
        await s.caption('Total orders from your forms, then how many are unconfirmed, confirmed and delivered', 3400)
        await s.moveTo(vis(page.getByText('CPA', { exact: true })))
        await s.caption('CPA: your ad spend divided by your orders. What each order cost you', 3200)
        await s.moveTo(vis(page.getByText('True ROAS', { exact: true })))
        await s.caption('True ROAS: delivered revenue divided by ad spend. Only delivered orders count', 3400)
        await s.caption('Above 1 means your delivered sales brought back more than you spent on ads', 3200)
        await s.moveTo(vis(page.getByText('Delivery Rate', { exact: true })))
        await s.caption('Delivery and confirmation rates show how many of your orders turn into sales', 3200)
        await s.moveTo(vis(page.getByText('Ad Spend', { exact: true })))
        await s.caption('Ad spend counts only spend your Head of Marketing has approved', 3000)
      },
    },
    {
      title: 'Where things are',
      who: 'Media Buyer',
      sub: 'Quick actions and your menu.',
      steps: ['Performance summary', 'Quick actions', 'Your menu'],
      async run(s) {
        const { page } = s
        await home(s)
        await thisMonth(s)
        s.showtime()
        await s.moveTo(vis(page.getByText('Performance Summary')))
        await s.caption('Performance summary: orders, confirmations, and the revenue you delivered', 3200)
        await s.moveTo(vis(page.getByText('Quick Actions')))
        await s.caption('Quick actions: your funding, logging ad spend, and your forms', 3000)
        await s.moveTo(vis(page.getByRole('link', { name: 'My Orders', exact: true })))
        await s.caption('In the menu: My Orders, Funding, Expenses, Forms and the Leaderboard', 3200)
        await s.caption('The next videos cover each one', 2600)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Your dashboard on your phone',
      who: 'Media Buyer',
      sub: 'Your orders, CPA and ROAS, one under another.',
      steps: ['Dates', 'CPA', 'True ROAS'],
      async run(s) {
        const { page } = s
        await home(s, { phone: true })
        s.showtime()
        await s.caption('Your dashboard on a phone. Pick the dates, here this month', 300)
        await thisMonth(s)
        await s.caption('Your orders first, then CPA, true ROAS and your rates', 300)
        await s.scroll(600, 80, 40)
        await sleep(1500)
        await s.caption('CPA: what each order cost you. True ROAS: delivered revenue for each naira of ads', 3400)
      },
    },
  ],
}
