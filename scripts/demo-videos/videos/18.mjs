// 18: Assigning and reassigning orders (Head of CS).
// Part 1: new orders (Unassigned) ticked on Funnel Orders and shared among closers with
// Assign to Sales. Part 2: one order moved to another closer from its page. Closer pickers only
// list closers who may work the order's country (closerInCountriesCondition).
// Mock data only: customers and numbers are made up.
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'
import { newDemoOrder } from '../new-demo-order.mjs'
import { assignedDemoOrder } from './setup.mjs'

const HOCS = 'hocs.ife@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()

async function home(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(HOCS)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(2800)
  if (phone) await clearPhonePrompts(page, 5000)
}
const row = (page, order) => vis(page.locator('main tbody tr', { hasText: `YNS-${order.orderNumber}` }))

async function reassign(s, to, c = {}) {
  const { page } = s
  if (c.pick) await c.pick()
  await s.click(vis(page.getByRole('button', { name: /Pick a closer to ass/ })), 800)
  await s.click(page.getByText(to, { exact: true }).filter({ visible: true }).last(), 500)
  if (c.go) await c.go()
  await s.click(vis(page.getByRole('button', { name: /^Reassign$|^Assign$/ })), 400)
  await s.settle(2600)
}

export default {
  id: '18',
  series: 'Customer Service',
  title: 'Assigning and reassigning orders',
  subtitle: 'Share new orders among your closers, and move an order to someone else.',
  audience: 'Heads of CS',
  signedInAs: 'Head of CS (demo account)',
  endText: 'Keep Unassigned at zero. Share new orders among closers who are working today, and move orders when someone is away.',
  next: '19 Team analysis and leaderboard',

  parts: [
    {
      title: 'Assign new orders',
      who: 'Head of CS',
      sub: 'Tick the new orders, then share them among your closers.',
      steps: ['Unassigned', 'Tick orders', 'Assign to Sales', 'Pick closers'],
      async run(s) {
        const { page } = s
        const a = await newDemoOrder()
        const b = await newDemoOrder()
        await home(s, '/admin/sales/orders')
        s.showtime()
        await s.caption('New orders arrive Unassigned. Nobody calls them until you assign them', 3000)
        await s.caption('Step 1: click Unassigned', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: /^Unassigned/ })), 400)
        await s.settle(2600)
        await s.caption('Step 2: tick the orders to share out', 300)
        await s.click(row(page, a).locator('input[type=checkbox]'), 500)
        await s.click(row(page, b).locator('input[type=checkbox]'), 700)
        await s.caption('Step 3: click Assign to Sales', 300)
        await s.click(vis(page.getByRole('button', { name: 'Assign to Sales' })), 1400)
        await s.caption('Step 4: pick the closers working today. The orders are shared among them', 300)
        const dlg = dialog(page)
        await s.click(vis(dlg.getByText('Adaeze Okafor', { exact: true })), 500)
        await s.click(vis(dlg.getByText('Uche Akande', { exact: true })), 700)
        await s.caption('Only closers who may work these orders’ country are listed', 2800)
        await s.click(vis(dlg.getByRole('button', { name: 'Assign', exact: true })), 400)
        await s.settle(2800)
        await s.caption('Assigned. Each closer sees the order in My Orders and calls it', 3000)
      },
    },
    {
      title: 'Move an order to another closer',
      who: 'Head of CS',
      sub: 'A closer is away or overloaded? Reassign from the order page.',
      steps: ['Open the order', 'Pick a closer', 'Reassign'],
      async run(s) {
        const { page } = s
        const order = await assignedDemoOrder()
        await home(s, `/admin/orders/${order.id}`)
        s.showtime()
        await s.caption('This order is with a closer who is off today', 2800)
        await reassign(s, 'Uche Akande', {
          pick: () => s.caption('Step 1: under Reassign closer, pick who takes it', 300),
          go: () => s.caption('Step 2: click Reassign', 300),
        })
        await s.moveTo(vis(page.getByText(/Uche Akande/)))
        await s.caption('Order Activity records who moved it, from whom, and to whom', 3000)
        await s.caption('Moving many at once? Tick them in Funnel Orders and use Assign to Sales', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Reassign on your phone',
      who: 'Head of CS',
      sub: 'From the order page: pick a closer, then Reassign.',
      steps: ['Open the order', 'Pick a closer', 'Reassign'],
      async run(s) {
        const order = await assignedDemoOrder()
        await home(s, `/admin/orders/${order.id}`, { phone: true })
        s.showtime()
        await s.caption('A closer is away. Open the order', 2600)
        await reassign(s, 'Uche Akande', {
          pick: () => s.caption('Under Reassign closer, pick who takes it', 300),
          go: () => s.caption('Tap Reassign', 300),
        })
        await s.caption('Moved, and recorded in Order Activity', 2800)
      },
    },
  ],
}
