// 11: Confirming an order (CS Closer).
// Part 1: the checks before Confirm, then Confirm with a delivery date. Part 2: the "Check price"
// flag (a form price that matches no offer): the closer cannot clear a price outside the offers
// (Price checked says ask Head of CS), the Head of CS approves it, the closer confirms. Mock data only.
import { sleep } from '../lib.mjs'
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'
import { assignedDemoOrder } from './setup.mjs'

const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()
const action = (page, name) => vis(page.getByRole('button', { name, exact: true }))
const HOCS = 'hocs.ife@yannis.demo'
const AGREED = 'Customer agreed 50,000 on the call'
const APPROVED = 'Approved 50,000: agreed with the customer'
const tomorrow = () => new Date(Date.now() + 86400000).toISOString().slice(0, 10)

/** A fresh assigned order, opened by the closer, already called (Unconfirmed). */
async function openCalled(s, opts = {}, { phone = false } = {}) {
  const { page } = s
  const order = await assignedDemoOrder(opts)
  await s.signIn(CLOSER)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(`/admin/orders/${order.id}`)
  await s.settle(2400)
  if (phone) await clearPhonePrompts(page, 5000)
  await action(page, 'Call customer').click()
  await sleep(900)
  await vis(dialog(page).getByRole('button', { name: 'Copy number' })).click()
  await sleep(1500)
  await s.goto(`/admin/orders/${order.id}`)
  await s.settle(2400)
  return order
}
async function confirm(s, caption) {
  const { page } = s
  await s.click(action(page, 'Confirm order'), 1200)
  await caption()
  await dialog(page).getByLabel('Delivery date').fill(tomorrow())
  await sleep(900)
  await s.click(vis(dialog(page).getByRole('button', { name: 'Confirm now' })), 400)
  await s.settle(2600)
}

export default {
  id: '11',
  series: 'Customer Service',
  title: 'Confirming an order',
  subtitle: 'What to check with the customer before you confirm, and what to do when the price is flagged.',
  audience: 'CS Closers',
  signedInAs: 'CS Closer (demo account)',
  endText: 'Confirm only when the product, price, address and delivery date are agreed. A flagged price is fixed before the order can be confirmed.',
  next: '12 Changing items or price',

  parts: [
    {
      title: 'Check, then confirm',
      who: 'Closer',
      sub: 'Agree everything with the customer on the call, then confirm with a delivery date.',
      steps: ['Items and price', 'Address', 'Confirm order', 'Delivery date'],
      async run(s) {
        const { page } = s
        await openCalled(s)
        s.showtime()
        await s.caption('You called and the customer wants the order. Before you confirm, check four things', 3200)
        await s.moveTo(vis(page.getByText('Order Items')))
        await s.caption('One: the product and quantity. Two: the total, here ₦60,000', 3000)
        await s.click(vis(page.getByRole('button', { name: /more$/ })), 900)
        await s.moveTo(vis(page.getByText(/DELIVERY ADDRESS/i)))
        await s.caption('Three: the delivery address and state. Fix them with Edit order details if they are wrong', 3400)
        await s.caption('Four: the day the customer can receive it', 2600)
        await s.caption('Step 1: click Confirm order', 300)
        await confirm(s, () => s.caption('Step 2: set the delivery date you agreed, then Confirm now', 300))
        await s.caption('Confirmed. The order now waits for delivery, and the date is on the order', 3200)
      },
    },
    {
      title: 'When the price is flagged',
      sub: '“Check price”: the price from the form matches no offer. It must be agreed before you confirm.',
      steps: ['Check price', 'Agree it', 'Head of CS approves', 'Confirm'],
      tabs: true,
      async run(s) {
        const order = await assignedDemoOrder({ offerPrice: 50000 })
        for (const [key, label, email] of [['hocs', 'Head of CS', HOCS], ['closer', 'Closer', CLOSER]]) {
          await s.openTab(key, { email, label })
          await s.switchTo(key, 0)
          await s.goto('/admin')
          await s.settle(1000)
          await skipOnboarding(s.page)
          await s.goto(`/admin/orders/${order.id}`)
          await s.settle(2200)
        }
        // The closer has already called (off screen).
        await action(s.page, 'Call customer').click()
        await sleep(900)
        await vis(dialog(s.page).getByRole('button', { name: 'Copy number' })).click()
        await sleep(1500)
        await s.goto(`/admin/orders/${order.id}`)
        await s.settle(2400)
        s.showtime()
        await s.moveTo(vis(s.page.getByText('Check price before confirming')))
        await s.caption('This order says Check price before confirming', 2800)
        await s.caption('The customer sent ₦50,000, but the offer is ₦60,000. Order Activity shows both', 3400)
        await s.caption('Yannis never turns an order away. It just cannot be confirmed until the price is agreed', 3400)
        await s.caption('On the call, the customer insists on ₦50,000. Click Price checked and write what was agreed', 300)
        await s.click(vis(s.page.getByRole('button', { name: 'Price checked' })), 900)
        await s.type(vis(s.page.getByLabel('Agreed price')), AGREED, 25)
        await s.click(vis(s.page.getByRole('button', { name: 'Save', exact: true })), 400)
        await s.settle(1800)
        await s.caption('A price outside the offers needs the Head of CS. Tell them', 3000)
        await s.caption('Now over to the Head of CS’s screen', 300)
        await s.switchTo('hocs')
        await s.goto(`/admin/orders/${order.id}`)
        await s.settle(2400)
        await s.caption('The Head of CS checks the order and clicks Price checked', 300)
        await s.click(vis(s.page.getByRole('button', { name: 'Price checked' })), 900)
        await s.type(vis(s.page.getByLabel('Agreed price')), APPROVED, 25)
        await s.click(vis(s.page.getByRole('button', { name: 'Save', exact: true })), 400)
        await s.settle(2400)
        await s.caption('The flag is gone, and the approval is recorded with their name', 3000)
        await s.caption('Back on the Closer’s screen', 300)
        await s.switchTo('closer')
        await s.goto(`/admin/orders/${order.id}`)
        await s.settle(2600)
        await s.caption('No flag. Confirm as normal', 300)
        await confirm(s, () => s.caption('Set the delivery date, then Confirm now', 300))
        await s.caption('Confirmed at the agreed price', 2600)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Confirm on your phone',
      who: 'Closer',
      sub: 'Check items, price and address, then confirm with a date.',
      steps: ['Check', 'Confirm order', 'Delivery date'],
      async run(s) {
        const { page } = s
        await openCalled(s, {}, { phone: true })
        s.showtime()
        await s.caption('Before you confirm: product, price, address and delivery day, all agreed', 3200)
        await s.caption('Tap Confirm order', 300)
        await confirm(s, () => s.caption('Set the delivery date, then Confirm now', 300))
        await s.caption('Confirmed. It now waits for delivery', 2800)
      },
    },
    {
      title: 'A flagged price on your phone',
      who: 'Closer',
      sub: 'The price matches no offer: agree it, and your Head of CS approves it.',
      steps: ['Check price', 'Price checked', 'Head of CS'],
      async run(s) {
        const { page } = s
        await openCalled(s, { offerPrice: 50000 }, { phone: true })
        s.showtime()
        await s.caption('Check price before confirming: ₦50,000 is not one of the offers', 3000)
        await s.caption('Agree the price on the call, then tap Price checked and write what was agreed', 300)
        await s.click(vis(page.getByRole('button', { name: 'Price checked' })), 900)
        await s.type(vis(page.getByLabel('Agreed price')), AGREED, 25)
        await s.click(vis(page.getByRole('button', { name: 'Save', exact: true })), 400)
        await s.settle(1800)
        await s.caption('A price outside the offers needs your Head of CS. Once they approve, confirm as normal', 3400)
      },
    },
  ],
}
