// 16: Follow-up orders (CS Closer).
// Part 1: Follow Up Orders: a rule (here "Unconfirmed over 3 days") gives customers who never
// confirmed a second call; the follow-up links back to the original order. Call and confirm it.
// Part 2: Delivered Follow-Up: a delivered customer orders again. Each take uses a fresh
// follow-up (new-follow-up-order.mjs) that the Head of CS assigns off screen.
// Mock data only: customers and numbers are made up.
import { sleep } from '../lib.mjs'
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'
import { assignToCloser } from './setup.mjs'
import { newFollowUpOrder } from '../new-follow-up-order.mjs'

const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()
const action = (page, name) => vis(page.getByRole('button', { name, exact: true }))
const tomorrow = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10)

async function home(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(CLOSER)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(2600)
  if (phone) await clearPhonePrompts(page, 5000)
}
async function assignedFollowUp() {
  const order = await newFollowUpOrder()
  await assignToCloser(order.id, { from: 'followup' })
  return order
}
const rowLink = (page, order) => vis(page.locator('main').locator(`a[href*="${order.id}"]`))

async function callAndConfirm(s, c = {}) {
  const { page } = s
  if (c.call) await c.call()
  await s.click(action(page, 'Call customer'), 1100)
  await s.click(vis(dialog(page).getByRole('button', { name: 'Copy number' })), 600)
  await sleep(1500)
  await s.goto(page.url().split('#')[0])
  await s.settle(2400)
  if (c.called) await c.called()
  await s.click(action(page, 'Confirm order'), 1200)
  if (c.date) await c.date()
  await dialog(page).getByLabel('Delivery date').fill(tomorrow())
  await sleep(900)
  await s.click(vis(dialog(page).getByRole('button', { name: 'Confirm now' })), 400)
  await s.settle(2600)
}

export default {
  id: '16',
  series: 'Customer Service',
  title: 'Follow-up orders',
  subtitle: 'A second chance with customers who never confirmed, and repeat orders from delivered customers.',
  audience: 'CS Closers',
  signedInAs: 'CS Closer (demo account)',
  endText: 'Read the original order before you call a follow-up: the customer already spoke to CS once.',
  next: '17 Duplicates',

  parts: [
    {
      title: 'Follow Up Orders',
      who: 'Closer',
      sub: 'Customers who never confirmed get a second call.',
      steps: ['Follow Up Orders', 'The original order', 'Call and confirm'],
      async run(s) {
        const { page } = s
        const order = await assignedFollowUp()
        await home(s, '/admin/cs/follow-up')
        s.showtime()
        await s.caption('Follow Up Orders: customers who were called but never confirmed', 3000)
        await s.caption('Your Head of CS sets the rule, for example: still unconfirmed after 3 days', 3200)
        await s.caption('Yannis makes a new order for each one, and your Head of CS assigns it', 3000)
        await s.caption('Open yours with View', 300)
        await s.click(rowLink(page, order), 400)
        await s.settle(2600)
        await s.moveTo(vis(page.getByText(/Follow-up order created from/)))
        await s.caption(`Order Activity links to the original order, YNS-${order.sourceNumber}`, 3000)
        await s.caption('Read its comments before you call: what did the customer say last time?', 3200)
        await callAndConfirm(s, {
          call: () => s.caption('Then call as usual', 300),
          called: () => s.caption('If they want it now, check the details and confirm', 2800),
          date: () => s.caption('Confirm order with the delivery date', 300),
        })
        await s.caption('Confirmed. When it is delivered, it counts in your Follow-up row', 3000)
      },
    },
    {
      title: 'Delivered Follow-Up',
      who: 'Closer',
      sub: 'A delivered customer orders again.',
      steps: ['Delivered Follow-Up', 'Create delivered follow-up'],
      async run(s) {
        const { page } = s
        await home(s, '/admin/sales/delivered-follow-up')
        s.showtime()
        await s.caption('Delivered Follow-Up: repeat orders from customers who already received one', 3200)
        await s.caption('When a happy customer wants more, open Actions, then Create delivered follow-up', 300)
        await s.click(vis(page.locator('main button', { hasText: 'Actions' })), 800)
        await s.click(vis(page.getByRole('button', { name: 'Create delivered follow-up' })), 1600)
        await s.caption('Fill it in like an offline order: country, customer, address, product and offer', 3400)
        await s.caption('It is counted apart from new customers, so repeat sales are easy to see', 3000)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Cancel' })), 600)
        await s.caption('Video 14 shows the same form step by step', 2600)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Follow-ups on your phone',
      who: 'Closer',
      sub: 'Open one, read the original order, call, confirm.',
      steps: ['Follow Up Orders', 'Call', 'Confirm'],
      async run(s) {
        const { page } = s
        const order = await assignedFollowUp()
        await home(s, '/admin/cs/follow-up', { phone: true })
        s.showtime()
        await s.caption('Follow Up Orders: customers who never confirmed. Tap yours', 300)
        await s.click(rowLink(page, order), 400)
        await s.settle(2600)
        await s.caption('Order Activity links to the original order. Read it before you call', 3000)
        await callAndConfirm(s, {
          call: () => s.caption('Then call as usual', 300),
          date: () => s.caption('If they want it, Confirm order with a delivery date', 300),
        })
        await s.caption('Confirmed, like any other order', 2600)
      },
    },
  ],
}
