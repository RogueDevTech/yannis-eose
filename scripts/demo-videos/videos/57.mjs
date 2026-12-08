// 57: The 10-minute app tour (leadership demo).
// One order from the sales form to the cash, team by team, then what the CEO sees.
// Part 1: Media Buyer: the forms that bring orders, and the new order in My Orders.
// Part 2: Head of CS assigns it; the Closer calls and confirms.
// Part 3: the Closer sends it for delivery and marks it delivered; Logistics follows it.
// Part 4: Finance records the cash; the order's whole story.
// Part 5: the CEO dashboard and the Executive Overview.
// Part 1 creates a fresh order (new-demo-order.mjs, a Lagos media buyer's form order serviced by
// the Ile-Ife team); later parts use the same one, so parts run in order. Mock data only.
// Found while building it (fixed on fix/closer-dashboard-call-history): the CEO dashboard showed a
// red ROAS 0.00x with no ad spend; Executive Overview sections had no spacing between them.
import { sleep } from '../lib.mjs'
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'
import { newDemoOrder, currentDemoOrder } from '../new-demo-order.mjs'

const MB = 'mb.lagos3@yannis.demo'
const HOCS = 'hocs.ife@yannis.demo'
const HOL = 'hol@yannis.demo'
const FINANCE = 'finance@yannis.demo'
const CEO = 'admin@demo.yannis'
const LOCATION = 'OSUN ONDO EKITI'
const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()
const action = (page, name) => vis(page.getByRole('button', { name, exact: true }))
const tomorrow = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10)

// Who is in the story (one screen each, named by role only).
const TEAM = {
  mb: { email: MB, label: 'Media Buyer' },
  hocs: { email: HOCS, label: 'Head of CS' },
  closer: { email: CLOSER, label: 'Closer' },
  hol: { email: HOL, label: 'Head of Logistics' },
  fin: { email: FINANCE, label: 'Finance' },
  ceo: { email: CEO, label: 'CEO' },
}
/** Sign everyone in before showtime, in a fixed order. */
async function openTeam(s, keys) {
  for (const key of Object.keys(TEAM)) {
    if (!keys.includes(key)) continue
    await s.openTab(key, TEAM[key])
    await s.switchTo(key, 0)
    await s.goto('/admin')
    await s.settle(1000)
    await skipOnboarding(s.page)
  }
}
async function showOn(s, key, url) {
  await s.switchTo(key, 0)
  await s.goto(url)
  await s.settle(2400)
}

async function assignCloser(s) {
  const { page } = s
  await s.click(vis(page.getByRole('button', { name: /Pick a closer to assign/ })), 900)
  await s.click(page.getByText('Adaeze Okafor', { exact: false }).filter({ visible: true }).last(), 600)
  await s.click(action(page, 'Assign'), 400)
  await s.settle(2200)
}

async function openRemittances(s) {
  await s.page.evaluate(() => {
    localStorage.removeItem('yannis:remittance-batch')
    localStorage.removeItem('yannis:remittance-draft')
  })
  await s.goto('/admin/finance/delivery-remittances')
  await s.settle(3000)
}

export default {
  id: '57',
  series: 'Leadership and admin',
  title: 'The 10-minute app tour',
  subtitle: 'One order from the ad to the cash, and every team that touches it.',
  audience: 'Leadership and new managers',
  signedInAs: 'Media Buyer, Head of CS, Closer, Head of Logistics, Finance and CEO (demo accounts)',
  endText: 'One order, six people, one record. Every step is in Order Activity, with who did it and when.',
  next: '58 Reading the CEO dashboard',

  parts: [
    {
      title: 'Marketing brings the order',
      sub: 'An ad, a sales form, a new order.',
      steps: ['Forms', 'The new order'],
      tabs: true,
      async run(s) {
        const order = await newDemoOrder()
        await openTeam(s, ['mb'])
        await showOn(s, 'mb', '/admin/marketing/forms')
        s.showtime()
        await s.caption('Yannis runs the whole business: marketing, sales, delivery, finance and HR', 3400)
        await s.caption('It starts with a Media Buyer. Their ads send customers to a sales form', 3000)
        await s.moveTo(vis(s.page.locator('main').getByText('NBS-23 Chinedu FB', { exact: true })))
        await s.caption('Each form belongs to one buyer, product and country, video 24', 2800)
        await s.caption('A customer fills the form and presses submit. That is a new order', 300)
        await s.goto('/admin/marketing/orders')
        await s.settle(3200)
        await s.moveTo(vis(s.page.getByText(`YNS-${order.orderNumber}`)))
        await s.caption('It is in the buyer’s My Orders at once. The phone number is hidden from marketing', 3400)
      },
    },
    {
      title: 'CS confirms it',
      sub: 'Head of CS assigns; the Closer calls and confirms.',
      steps: ['Assign', 'Call', 'Confirm'],
      tabs: true,
      async run(s) {
        const order = currentDemoOrder()
        await openTeam(s, ['hocs', 'closer'])
        await showOn(s, 'closer', `/admin/orders/${order.id}`)
        await showOn(s, 'hocs', `/admin/orders/${order.id}`)
        s.showtime()
        await s.caption('Sales and CS. The Head of CS sees the new order, Unassigned', 2800)
        await s.caption('They pick a closer and click Assign', 300)
        await assignCloser(s)
        await s.caption('Over to the Closer', 300)
        await s.switchTo('closer')
        await s.goto(`/admin/orders/${order.id}`)
        await s.settle(2400)
        const { page } = s
        await s.caption('The Closer clicks Call customer. The call is placed and recorded', 300)
        await s.click(action(page, 'Call customer'), 1200)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Call on my phone' })), 600)
        await sleep(1500)
        await s.goto(page.url().split('#')[0])
        await s.settle(2400)
        await s.caption('The customer says yes: Confirm order, with a delivery date', 300)
        await s.click(action(page, 'Confirm order'), 1200)
        await dialog(page).getByLabel('Delivery date').fill(tomorrow())
        await sleep(900)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Confirm now' })), 400)
        await s.settle(2400)
        await s.caption('Confirmed. Confirmation rate is the first number leadership watches', 3000)
      },
    },
    {
      title: 'Logistics delivers it',
      sub: 'A delivery company takes it; Logistics follows it.',
      steps: ['Assign for delivery', 'Logistics', 'Delivered'],
      tabs: true,
      async run(s) {
        const order = currentDemoOrder()
        await openTeam(s, ['closer', 'hol'])
        await showOn(s, 'hol', '/admin/logistics/orders')
        await showOn(s, 'closer', `/admin/orders/${order.id}`)
        s.showtime()
        const { page } = s
        await s.caption('The Closer sends it for delivery, to the company that covers the customer’s area', 300)
        await s.click(action(page, 'Assign for delivery'), 1200)
        await s.click(vis(dialog(page).getByText('Select a location...')), 900)
        await s.click(page.getByText(LOCATION, { exact: false }).filter({ visible: true }).last(), 700)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Assign', exact: true })), 400)
        await s.settle(2400)
        await s.caption('Stock is taken from that company’s store. Over to the Head of Logistics', 300)
        await s.switchTo('hol')
        await s.goto('/admin/logistics/orders')
        await s.settle(2600)
        await s.moveTo(vis(s.page.getByRole('row', { name: new RegExp(`YNS-${order.orderNumber}`) })))
        await s.caption('Logistics sees every order out with each company, and chases late ones', 3200)
        await s.caption('The company delivers. The Closer marks it delivered', 300)
        await s.switchTo('closer')
        const p2 = s.page
        await s.click(action(p2, 'Mark delivered'), 1200)
        const d = dialog(p2)
        await s.type(d.getByLabel(/^(Amount|Cost of delivery)/), '3000', 80)
        await s.type(d.locator('textarea'), 'Customer confirmed receipt.', 25)
        await sleep(500)
        await s.click(vis(d.getByRole('button', { name: 'Mark delivered' })), 400)
        await s.settle(2400)
        await s.caption('Delivered: now it counts as revenue. The company owes the cash', 3000)
      },
    },
    {
      title: 'Finance gets the cash',
      sub: 'Cash remittance, then the whole story.',
      steps: ['Remit', 'Order Activity'],
      tabs: true,
      async run(s) {
        const order = currentDemoOrder()
        await openTeam(s, ['fin'])
        await s.switchTo('fin', 0)
        await openRemittances(s)
        s.showtime()
        const { page } = s
        await s.caption('Finance. When the delivery company pays, Finance records it here', 3000)
        const label = vis(page.getByText(`YNS-${order.orderNumber}`, { exact: true }))
        const item = label.locator('xpath=ancestor::*[.//input[@type="checkbox"]][1]')
        await s.moveTo(label)
        await s.click(item.getByRole('checkbox'), 900)
        await s.caption('Tick the orders paid for, then Confirm Selection', 300)
        await s.click(vis(page.getByRole('button', { name: 'Confirm Selection' })), 400)
        await s.settle(2400)
        await s.caption('The total, the delivery cost taken off, the amount due', 2800)
        await s.click(vis(page.getByRole('button', { name: /Submit & complete/ })), 400)
        await s.settle(2600)
        await s.caption('Remitted. Only Finance can do this step', 2400)
        await s.goto(`/admin/orders/${order.id}`)
        await s.settle(2600)
        await s.moveTo(vis(page.getByText('Order Progress')))
        await s.caption('Every stage done, from Unassigned to Cash Remitted', 2600)
        await s.moveTo(vis(page.getByText('Order Activity')))
        await s.scroll(420)
        await s.caption('Order Activity: each step, who did it and when. Nothing happens without a name on it', 3600)
      },
    },
    {
      title: 'What the CEO sees',
      sub: 'Every team, on one screen.',
      steps: ['Dashboard', 'Executive Overview'],
      tabs: true,
      async run(s) {
        await openTeam(s, ['ceo'])
        await showOn(s, 'ceo', '/admin')
        s.showtime()
        const { page } = s
        await s.caption('The CEO dashboard: the same orders, counted for the whole business', 3000)
        await s.moveTo(vis(page.locator('main').getByText(/^total orders$/i)))
        await s.caption('Total orders by stage. Today’s tour order is in Remitted', 3000)
        await s.moveTo(vis(page.locator('main').getByText('True Profit', { exact: true })))
        await s.caption('Revenue, every cost, and the true profit left over', 2800)
        await s.caption('Deep analysis opens the Executive Overview', 300)
        await s.click(vis(page.locator('main').getByText('Deep analysis', { exact: true })), 400)
        await s.settle(3500)
        await s.caption('ROAS: delivered revenue for each naira of ad spend', 3000)
        await s.scroll(500)
        await s.caption('Costs: landed cost of goods, delivery, ads, commission', 3000)
        await s.scroll(600)
        await s.caption('And the order pipeline, marketing, sales team and payroll, each with its own videos', 3400)
      },
    },
  ],

  mobileParts: [
    {
      title: 'The business on your phone',
      who: 'CEO',
      sub: 'Every number, anywhere.',
      steps: ['Dashboard'],
      async run(s) {
        await s.signIn(CEO)
        await s.goto('/admin')
        await s.settle(3000)
        await clearPhonePrompts(s.page, 5000)
        s.showtime()
        await s.caption('The CEO dashboard on a phone: every strip, one under another', 3000)
        await s.scroll(500, 80, 40) // the phone recorder writes no frames while the screen is still
        await sleep(1200)
        await s.scroll(500, 80, 40)
        await s.caption('Tap any number to see the orders behind it', 2600)
      },
    },
  ],
}
