// 09: Your dashboard and your orders (CS Closer).
// The plan named /admin/sales/queue, but closers cannot open it (cs.team.overview.view): their
// day runs from the dashboard and My Orders. The dashboard's "Live Queue" quick action sent
// closers to "unauthorized"; it is now "To call" (My Orders, Assigned). Mock data only.
import { sleep } from '../lib.mjs'
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'

const vis = (loc) => loc.filter({ visible: true }).first()

async function home(s) {
  await s.signIn(CLOSER)
  await s.goto('/admin')
  await s.settle(1500)
  await skipOnboarding(s.page)
}

export default {
  id: '09',
  series: 'Customer Service',
  title: 'Your dashboard and your orders',
  subtitle: 'Where a closer’s day starts: your numbers, the orders waiting for you, and your ranking.',
  audience: 'CS Closers',
  signedInAs: 'CS Closer (demo account)',
  endText: 'Start every day on your dashboard: call what is waiting, chase what is unconfirmed, and watch your confirmation and delivery rates.',
  next: '10 Calling a customer',

  parts: [
    {
      title: 'Your dashboard',
      who: 'Closer',
      sub: 'Your own numbers, for every kind of order.',
      steps: ['Total orders', 'CR and DR', 'Pick the dates', 'Click a number'],
      async run(s) {
        const { page } = s
        await home(s)
        s.showtime()
        await s.caption('Your dashboard shows only your own orders, this month', 3000)
        await s.moveTo(vis(page.getByText('TOTAL ORDERS')))
        await s.caption('Total orders adds up every kind: funnel, offline, follow-up, cart and delivered follow-up', 3400)
        await s.moveTo(vis(page.getByText('CR', { exact: true })))
        await s.caption('CR is your confirmation rate. DR is your delivery rate. Keep both up', 3200)
        await s.caption('Each kind of order has its own row below', 300)
        await s.scroll(520, 90, 40)
        await sleep(1500)
        await s.scroll(-520, 90, 40)
        await s.caption('Step 1: change the dates with This month', 300)
        await s.click(vis(page.getByRole('button', { name: /^This month/ })), 1400)
        await s.caption('Pick today, this week, last month, or your own dates', 2800)
        await page.keyboard.press('Escape')
        await sleep(600)
        await s.caption('Step 2: click any number to open those orders', 300)
        await s.click(vis(page.getByRole('link', { name: /^Unconfirmed/ })), 400)
        await s.settle(2600)
        await s.caption('Here, your unconfirmed orders: called but not yet confirmed', 3000)
      },
    },
    {
      title: 'Your orders',
      who: 'Closer',
      sub: 'My Orders lists every order assigned to you.',
      steps: ['To call', 'Search', 'Open an order'],
      async run(s) {
        const { page } = s
        await home(s)
        s.showtime()
        await s.caption('At the bottom of your dashboard, Quick actions', 300)
        await s.moveTo(vis(page.getByText('Quick Actions')))
        await sleep(400)
        await s.caption('Step 1: To call opens the orders assigned to you that still need a first call', 300)
        await s.click(vis(page.getByRole('link', { name: /^To call/ })), 400)
        await s.settle(2600)
        await s.caption('Start here every morning: these customers are waiting', 3000)
        await s.caption('Step 2: looking for one customer? Click Search and type a name or order number', 300)
        // The list's own Search (the header's magnifier opens the app-wide search instead).
        // The customer is the cell after the order number (YNS-…).
        const cells = (await vis(page.locator('main tbody tr')).locator('td').allInnerTexts()).map((t) => t.trim())
        const first = cells[cells.findIndex((t) => /^YNS-\d+/.test(t)) + 1].split(' ')[0]
        await s.click(vis(page.locator('main').getByRole('button', { name: 'Search', exact: true })), 900)
        const dlg = page.getByRole('dialog').last()
        await s.type(dlg.getByPlaceholder(/order number, customer name/), first, 110)
        await s.click(dlg.getByRole('button', { name: 'Search', exact: true }), 400)
        await s.settle(2400)
        await s.caption('Step 3: click the order number to open it', 300)
        await s.click(vis(page.locator('main tbody tr a[href*="/admin/orders/"]')), 400)
        await s.settle(2600)
        await s.caption('Everything about the order is on this page. Video 10 shows how to call', 3000)
      },
    },
    {
      title: 'Your ranking',
      who: 'Closer',
      sub: 'The leaderboard shows how you compare with your team.',
      steps: ['Leaderboard', 'Your place'],
      async run(s) {
        const { page } = s
        await home(s)
        s.showtime()
        await s.caption('Want to see how you are doing against your team? Open Leaderboard', 300)
        await s.click(vis(page.getByRole('link', { name: 'Leaderboard', exact: true })), 400)
        await s.settle(2800)
        await s.caption('Closers are ranked by delivery rate: how many of their orders were delivered', 3200)
        await s.scroll(300, 80, 40)
        await s.caption('Your confirmation and delivery rates matter as much as the count', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Your dashboard on your phone',
      who: 'Closer',
      sub: 'Same numbers, one column. Tap a number to open those orders.',
      steps: ['Your numbers', 'Tap a number'],
      async run(s) {
        const { page } = s
        await s.signIn(CLOSER)
        await s.goto('/admin')
        await s.settle(2400)
        await clearPhonePrompts(page, 5000)
        s.showtime()
        await s.caption('Your dashboard on a phone: your own numbers for this month', 3000)
        await s.caption('Scroll for each kind of order: funnel, offline, follow-up and cart', 300)
        await s.scroll(700, 80, 40)
        await sleep(1200)
        await s.scroll(-700, 80, 40)
        await s.caption('Tap a number to open those orders. Here, Unconfirmed', 300)
        await s.click(vis(page.getByRole('link', { name: /^Unconfirmed/ })), 400)
        await s.settle(2600)
        await s.caption('Your unconfirmed orders. Tap one to open it', 2800)
      },
    },
    {
      title: 'Your orders on your phone',
      who: 'Closer',
      sub: 'My Orders is in the bar at the bottom.',
      steps: ['My Orders', 'Open one'],
      async run(s) {
        const { page } = s
        await s.signIn(CLOSER)
        await s.goto('/admin')
        await s.settle(2400)
        await clearPhonePrompts(page, 5000)
        s.showtime()
        await s.caption('My Orders sits in the bar at the bottom. Tap it', 300)
        await s.click(page.getByRole('link', { name: 'My Orders' }).filter({ visible: true }).last(), 400)
        await s.settle(2600)
        await s.caption('Every order assigned to you, newest first', 2600)
        await s.caption('Tap a card to open the order', 300)
        await s.click(vis(page.locator('main a[href*="/admin/orders/"]')), 400)
        await s.settle(2600)
        await s.caption('Everything about the order on one page: its stage, items and actions', 2800)
      },
    },
  ],
}
