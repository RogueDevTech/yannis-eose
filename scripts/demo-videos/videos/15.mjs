// 15: Cart orders (CS Closer).
// A customer filled in the sales form but never pressed submit; Yannis turns the cart into an
// order so CS can call. Part 1: the list and what a cart order is. Part 2: call and confirm it,
// the same steps as any order. Each take uses a fresh cart order (new-cart-order.mjs).
// Mock data only: customers and numbers are made up.
import { sleep } from '../lib.mjs'
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'
import { newCartOrder } from '../new-cart-order.mjs'

const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()
const action = (page, name) => vis(page.getByRole('button', { name, exact: true }))
const tomorrow = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10)

async function openList(s, { phone = false } = {}) {
  const { page } = s
  const order = await newCartOrder()
  await s.signIn(CLOSER)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto('/admin/sales/cart-orders')
  await s.settle(2600)
  if (phone) await clearPhonePrompts(page, 5000)
  return order
}
const rowLink = (page, order) =>
  vis(page.locator('main').locator(`a[href*="${order.id}"]`))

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
  id: '15',
  series: 'Customer Service',
  title: 'Cart orders',
  subtitle: 'Customers who filled in the form but never pressed submit. Call them like any order.',
  audience: 'CS Closers',
  signedInAs: 'CS Closer (demo account)',
  endText: 'A cart order is a customer who nearly ordered. Call quickly, while they still remember the product.',
  next: '16 Follow-up orders',

  parts: [
    {
      title: 'What a cart order is',
      who: 'Closer',
      sub: 'The form was filled in, but submit was never pressed.',
      steps: ['Cart Orders', 'Your list', 'Open one'],
      async run(s) {
        const { page } = s
        const order = await openList(s)
        s.showtime()
        await s.caption('Cart Orders: customers who filled in the sales form but never pressed submit', 3200)
        await s.caption('Yannis keeps what they typed and makes it an order, so CS can call them', 3200)
        await s.moveTo(vis(page.getByRole('button', { name: /^Assigned/ })))
        await s.caption('The counts work like My Orders: Assigned, Unconfirmed, Confirmed, Delivered', 3200)
        await s.caption('Open one with View', 300)
        await s.click(rowLink(page, order), 400)
        await s.settle(2600)
        await s.moveTo(vis(page.getByText(/Cart order created from abandoned cart/)))
        await s.caption('Order Activity says where it came from: an abandoned cart', 3000)
        await s.caption('The customer chose this product and offer on the form, but did not finish', 3000)
      },
    },
    {
      title: 'Call and confirm',
      who: 'Closer',
      sub: 'The same steps as any order: call, check, confirm.',
      steps: ['Call customer', 'Check', 'Confirm order'],
      async run(s) {
        const { page } = s
        const order = await openList(s)
        await s.click(rowLink(page, order), 0)
        await s.settle(2600)
        s.showtime()
        await s.caption('Call quickly. The customer was on the form minutes or hours ago', 3000)
        await callAndConfirm(s, {
          call: () => s.caption('Step 1: Call customer, as in video 10', 300),
          called: () => s.caption('Step 2: ask if they still want it, and check product, price and address', 3200),
          date: () => s.caption('Step 3: Confirm order with the delivery date', 300),
        })
        await s.caption('Confirmed. From here logistics delivers it like any other order', 3000)
        await s.caption('When it is delivered, it counts in your Cart row and your totals', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Cart orders on your phone',
      who: 'Closer',
      sub: 'Open one, call, confirm.',
      steps: ['Cart Orders', 'Call', 'Confirm'],
      async run(s) {
        const { page } = s
        const order = await openList(s, { phone: true })
        s.showtime()
        await s.caption('Cart Orders: forms filled in but never submitted. Tap one to open it', 300)
        await s.click(rowLink(page, order), 400)
        await s.settle(2600)
        await callAndConfirm(s, {
          call: () => s.caption('Call quickly, while they still remember the product', 300),
          called: () => s.caption('Ask if they still want it, and check the details', 2800),
          date: () => s.caption('Then Confirm order with a delivery date', 300),
        })
        await s.caption('Confirmed, like any other order', 2600)
      },
    },
  ],
}
