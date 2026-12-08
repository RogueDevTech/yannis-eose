// 06: The life of an order.
// One real order walked through every stage by the person who owns it: Head of CS assigns,
// the closer calls, confirms, sends it for delivery and marks it delivered, Finance records the
// cash. Part 1 creates a fresh order (new-demo-order.mjs); later parts use the same one, so parts
// run in order. Mock data only.
import { sleep } from '../lib.mjs'
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'
import { newDemoOrder, currentDemoOrder } from '../new-demo-order.mjs'

const HOCS = 'hocs.ife@yannis.demo'
const HOL = 'hol@yannis.demo'
const FINANCE = 'finance@yannis.demo'
const LOCATION = 'OSUN ONDO EKITI'
const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()
const action = (page, name) => vis(page.getByRole('button', { name, exact: true }))
const tomorrow = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10)

// Desktop tabs: who is in the story.
const TEAM = {
  hocs: { email: HOCS, label: 'Head of CS' },
  closer: { email: CLOSER, label: 'Closer' },
  hol: { email: HOL, label: 'Head of Logistics' },
  fin: { email: FINANCE, label: 'Finance' },
}
/** Sign everyone in, one tab each, in a fixed order so the tab bar never moves. */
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
/** Put a tab on a page before showtime. */
async function showOn(s, key, url) {
  await s.switchTo(key, 0)
  await s.goto(url)
  await s.settle(2200)
}

async function openOrder(s, email, { fresh = false } = {}) {
  const order = fresh ? await newDemoOrder() : currentDemoOrder()
  await s.signIn(email)
  await s.goto('/admin')
  await s.settle(1200)
  await skipOnboarding(s.page)
  await s.goto(`/admin/orders/${order.id}`)
  await s.settle(2200)
  return order
}

/** Phone: same flow, prompts cleared instead of onboarding. */
async function openOrderPhone(s, email, { fresh = false } = {}) {
  const order = fresh ? await newDemoOrder() : currentDemoOrder()
  await s.signIn(email)
  await s.goto(`/admin/orders/${order.id}`)
  await s.settle(2200)
  await clearPhonePrompts(s.page, 5000)
  return order
}

async function assignCloser(s) {
  const { page } = s
  await s.click(vis(page.getByRole('button', { name: /Pick a closer to assign/ })), 900)
  await s.click(page.getByText('Adaeze Okafor', { exact: false }).filter({ visible: true }).last(), 600)
  await s.click(action(page, 'Assign'), 400)
  await s.settle(2200)
}

async function callAndConfirm(s, captions, callButton = 'Call on my phone') {
  const { page } = s
  await captions.call()
  await s.click(action(page, 'Call customer'), 1200)
  await s.click(vis(dialog(page).getByRole('button', { name: callButton })), 600)
  await sleep(1500)
  await s.goto(page.url().split('#')[0])
  await s.settle(2200)
  await captions.called()
  await s.click(action(page, 'Confirm order'), 1200)
  await dialog(page).getByLabel('Delivery date').fill(tomorrow())
  await sleep(700)
  await captions.date()
  await s.click(vis(dialog(page).getByRole('button', { name: 'Confirm now' })), 400)
  await s.settle(2400)
}

async function sendForDelivery(s) {
  const { page } = s
  await s.click(action(page, 'Assign for delivery'), 1200)
  await s.click(vis(dialog(page).getByText('Select a location...')), 900)
  await s.click(page.getByText(LOCATION, { exact: false }).filter({ visible: true }).last(), 700)
  await s.click(vis(dialog(page).getByRole('button', { name: 'Assign', exact: true })), 400)
  await s.settle(2400)
}

async function markDelivered(s) {
  const { page } = s
  await s.click(action(page, 'Mark delivered'), 1200)
  const d = dialog(page)
  await s.type(d.getByLabel(/^(Amount|Cost of delivery)/), '3000', 80)
  await s.type(d.locator('textarea'), 'Customer confirmed receipt on a follow-up call.', 25)
  await sleep(500)
  await s.click(vis(d.getByRole('button', { name: 'Mark delivered' })), 400)
  await s.settle(2400)
}

/** Finance's Cash remittance list, with no batch left over from an earlier take (the browser remembers it). */
async function openRemittances(s) {
  await s.page.evaluate(() => {
    localStorage.removeItem('yannis:remittance-batch')
    localStorage.removeItem('yannis:remittance-draft')
  })
  await s.goto('/admin/finance/delivery-remittances')
  await s.settle(3000)
}

async function remit(s, order, caption) {
  const { page } = s
  // Desktop: a table row. Phone: a card. Both lead with the order number and hold a checkbox.
  const label = vis(page.getByText(`YNS-${order.orderNumber}`, { exact: true }))
  const item = label.locator('xpath=ancestor::*[.//input[@type="checkbox"]][1]')
  await caption.find()
  await s.moveTo(label)
  await s.click(item.getByRole('checkbox'), 900)
  await caption.confirm()
  await s.click(vis(page.getByRole('button', { name: 'Confirm Selection' })), 400)
  await s.settle(2400)
  await caption.summary()
  await s.click(vis(page.getByRole('button', { name: /Submit & complete/ })), 400)
  await s.settle(2600)
}

export default {
  id: '06',
  series: 'How an order moves',
  title: 'The life of an order',
  subtitle: 'One order from the moment the customer orders to the moment the cash is in, and who does each step.',
  audience: 'All staff',
  signedInAs: 'Head of CS, CS Closer, Head of Logistics and Finance Officer (demo accounts)',
  endText: 'Every order moves one step at a time, and every step is recorded with who did it and when. Know which step is yours.',
  next: '07 Funnel, offline, cart and follow-up orders',

  // Desktop: four people signed in, one screen each, named by role only (the voice
  // mispronounces Nigerian names, user 2026-12-07). Each part starts on the person who
  // acts, then switches tabs so the viewer sees the result land on the next person's screen.
  parts: [
    {
      title: 'A new order arrives',
      sub: 'The Head of CS gives the order to a closer, and it lands in the Closer’s list.',
      steps: ['Unassigned', 'Assign a closer', 'In the closer’s list'],
      tabs: true,
      async run(s) {
        const order = await newDemoOrder()
        await openTeam(s, ['hocs', 'closer'])
        await showOn(s, 'closer', '/admin/sales/orders')
        await showOn(s, 'hocs', `/admin/orders/${order.id}`)
        s.showtime()
        await s.caption('Each person works on their own screen. We start with the Head of CS', 3000)
        await s.caption('A customer just filled a sales form. The order arrives as Unassigned', 3000)
        await s.moveTo(vis(s.page.getByText('Order Activity')))
        await s.caption('Order Activity shows where it came from and which media buyer brought it', 2600)
        await s.caption('The Head of CS picks a closer and clicks Assign', 400)
        await assignCloser(s)
        await s.caption('Now over to the Closer’s screen', 300)
        await s.switchTo('closer')
        await s.goto('/admin/sales/orders')
        await s.settle(2200)
        await s.moveTo(vis(s.page.getByText(`YNS-${order.orderNumber}`)))
        await s.caption('The order is already in the Closer’s My Orders, with a new notification on the bell', 3200)
      },
    },
    {
      title: 'The closer calls and confirms',
      sub: 'The Closer calls and confirms. The Head of CS sees it at once.',
      steps: ['Call', 'Confirm', 'What the Head of CS sees'],
      tabs: true,
      async run(s) {
        const order = currentDemoOrder()
        await openTeam(s, ['hocs', 'closer'])
        await showOn(s, 'hocs', `/admin/orders/${order.id}`)
        await showOn(s, 'closer', `/admin/orders/${order.id}`)
        s.showtime()
        await s.caption('On the Closer’s screen, the order is Assigned', 2600)
        await callAndConfirm(s, {
          call: () => s.caption('The Closer clicks Call customer. Call on my phone sends the number to their phone', 400),
          called: () => s.caption('Calling moves it to Unconfirmed: the customer is reached but has not said yes', 2600),
          date: () => s.caption('When the customer says yes: Confirm order, with the delivery date', 1200),
        })
        await s.caption('Confirmed. Now over to the Head of CS', 300)
        await s.switchTo('hocs')
        await s.goto(`/admin/orders/${order.id}`)
        await s.settle(2200)
        await s.moveTo(vis(s.page.getByText('Order Activity')))
        await s.scroll(300)
        await s.caption('The Head of CS sees the same order as Confirmed, with each step and who did it', 3200)
      },
    },
    {
      title: 'Out for delivery',
      sub: 'The Closer sends it to a delivery company. Logistics follows it to Delivered.',
      steps: ['Assign for delivery', 'Logistics sees it', 'Mark delivered', 'Logistics sees Delivered'],
      tabs: true,
      async run(s) {
        const order = currentDemoOrder()
        await openTeam(s, ['closer', 'hol'])
        await showOn(s, 'hol', '/admin/logistics/orders')
        await showOn(s, 'closer', `/admin/orders/${order.id}`)
        s.showtime()
        await s.caption('Back with the Closer: Assign for delivery, and pick the company for the customer’s area', 400)
        await sendForDelivery(s)
        await s.caption('Now over to the Head of Logistics', 300)
        await s.switchTo('hol')
        await s.goto('/admin/logistics/orders')
        await s.settle(2600)
        await s.moveTo(vis(s.page.getByRole('row', { name: new RegExp(`YNS-${order.orderNumber}`) })))
        await s.caption('Logistics sees it straight away: Agent assigned, and which delivery company holds it', 3000)
        await s.caption('The company delivers. Then the Closer marks it delivered', 300)
        await s.switchTo('closer')
        await markDelivered(s)
        await s.caption('Delivered. And on the Logistics screen…', 300)
        await s.switchTo('hol')
        await s.goto('/admin/logistics/orders')
        await s.settle(2600)
        await s.moveTo(vis(s.page.getByRole('row', { name: new RegExp(`YNS-${order.orderNumber}`) })))
        await s.caption('…it now shows Delivered. The cash is owed by the delivery company', 3000)
      },
    },
    {
      title: 'The cash comes in',
      sub: 'Finance records the cash. The order’s whole story is on one page.',
      steps: ['Awaiting remittance', 'Submit', 'Remitted', 'The whole story'],
      tabs: true,
      async run(s) {
        const order = currentDemoOrder()
        await openTeam(s, ['fin'])
        await s.switchTo('fin', 0)
        await openRemittances(s)
        s.showtime()
        await remit(s, order, {
          find: () => s.caption('Finance opens Cash remittance. The delivered order is waiting here', 3000),
          confirm: () => s.caption('Tick the orders the company paid for, then Confirm Selection', 400),
          summary: () => s.caption('Check the total, the delivery cost taken off, and the amount due', 3000),
        })
        await s.caption('Remitted: the cash is in. Only Finance can do this step', 2400)
        await s.goto(`/admin/orders/${order.id}`)
        await s.settle(2400)
        await s.moveTo(vis(s.page.getByText('Order Progress')))
        await s.caption('On the order, every stage is done, from Unassigned to Cash Remitted', 2600)
        await s.moveTo(vis(s.page.getByText('Order Activity')))
        await s.scroll(420)
        await s.caption('And Order Activity tells the whole story: every step, who did it, and when', 3200)
      },
    },
  ],

  // ── Mobile video: Android emulator, Chrome. ──
  mobileParts: [
    {
      title: 'Assign on a phone',
      who: 'Head of CS',
      sub: 'The Head of CS gives the new order to a closer.',
      steps: ['Unassigned', 'Assign'],
      async run(s) {
        await openOrderPhone(s, HOCS, { fresh: true })
        s.showtime()
        await s.caption('A new order from a sales form, Unassigned. The Head of CS picks a closer', 300)
        await assignCloser(s)
        await s.caption('Assigned. The closer gets a notification', 2800)
      },
    },
    {
      title: 'Call and confirm on a phone',
      who: 'Closer',
      sub: 'The closer calls the customer and confirms with a delivery date.',
      steps: ['Call', 'Confirm'],
      async run(s) {
        await openOrderPhone(s, CLOSER)
        s.showtime()
        await callAndConfirm(
          s,
          {
            call: () => s.caption('Tap Call customer. Call on my phone opens your dialer; Copy number copies it', 300),
            called: () => s.caption('Called: the order is Unconfirmed until the customer says yes', 3000),
            date: () => s.caption('Confirm order, pick the delivery date, Confirm now', 1200),
          },
          'Copy number',
        )
        await s.caption('Confirmed and ready for delivery', 2600)
      },
    },
    {
      title: 'Delivery on a phone',
      who: 'Closer',
      sub: 'Send it to a delivery company, then mark it delivered.',
      steps: ['Assign for delivery', 'Mark delivered'],
      async run(s) {
        await openOrderPhone(s, CLOSER)
        s.showtime()
        await s.caption('Tap Assign for delivery and pick the delivery company', 300)
        await sendForDelivery(s)
        await s.caption('Agent assigned. The company delivers the goods', 2800)
        await s.caption('Then tap Mark delivered, add the cost and a note', 300)
        await markDelivered(s)
        await s.caption('Delivered. Now Finance waits for the cash', 2800)
      },
    },
    {
      title: 'Cash remitted on a phone',
      who: 'Finance',
      sub: 'Finance ticks the paid orders and submits.',
      steps: ['Tick', 'Confirm', 'Submit'],
      async run(s) {
        const order = currentDemoOrder()
        await s.signIn(FINANCE)
        await s.goto('/admin')
        await s.settle(1500)
        await clearPhonePrompts(s.page, 5000)
        await openRemittances(s)
        await clearPhonePrompts(s.page)
        s.showtime()
        await remit(s, order, {
          find: () => s.caption('Finance, on Cash remittance', 2400),
          confirm: () => s.caption('Tick the order, then Confirm Selection', 300),
          summary: () => s.caption('Check the amount due, then Submit', 2800),
        })
        await s.caption('Remitted. The order’s life is complete', 3000)
      },
    },
  ],
}
