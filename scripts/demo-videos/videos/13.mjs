// 13: Rescheduling and editing delivery details (CS Closer).
// Part 1: the customer gives a better address and a landmark: Edit order details. Part 2: a
// confirmed order whose customer cannot receive it on the agreed day: Reschedule delivery.
// Mock data only.
import { sleep } from '../lib.mjs'
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'
import { assignedDemoOrder } from './setup.mjs'

const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()
const action = (page, name) => vis(page.getByRole('button', { name, exact: true }))
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10)
const ADDRESS = '15 Hospital Road, opposite the First Bank, Ile-Ife'
const NOTES = 'Call on arrival. Customer works at the pharmacy next door.'

/** A fresh assigned order, called off screen; with confirmed: true, also confirmed for tomorrow. */
async function prepare(s, { phone = false, confirmed = false } = {}) {
  const { page } = s
  const order = await assignedDemoOrder()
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
  if (confirmed) {
    await action(page, 'Confirm order').click()
    await sleep(1000)
    await dialog(page).getByLabel('Delivery date').fill(day(1))
    await vis(dialog(page).getByRole('button', { name: 'Confirm now' })).click()
    await s.settle(2400)
    await s.goto(`/admin/orders/${order.id}`)
    await s.settle(2400)
  }
  return order
}
async function editDetails(s, captions = {}) {
  const { page } = s
  await s.click(action(page, 'Edit order details'), 1200)
  const dlg = dialog(page)
  if (captions.address) await captions.address()
  const addr = dlg.getByLabel('Delivery address')
  await addr.fill('')
  await s.type(addr, ADDRESS, 28)
  if (captions.notes) await captions.notes()
  await s.type(dlg.getByLabel('Delivery notes'), NOTES, 24)
  if (captions.save) await captions.save()
  await s.click(vis(dlg.getByRole('button', { name: 'Save changes' })), 400)
  await s.settle(2600)
}
async function reschedule(s, captions = {}) {
  const { page } = s
  await s.click(action(page, 'Reschedule delivery'), 1200)
  if (captions.date) await captions.date()
  await dialog(page).getByLabel(/^New delivery date/).fill(day(3))
  await sleep(900)
  await s.click(vis(dialog(page).getByRole('button', { name: 'Update date' })), 400)
  await s.settle(2600)
}

export default {
  id: '13',
  series: 'Customer Service',
  title: 'Rescheduling and editing delivery details',
  subtitle: 'Fix the address, add delivery notes, and move the delivery day when the customer asks.',
  audience: 'CS Closers',
  signedInAs: 'CS Closer (demo account)',
  endText: 'Keep the address and the delivery day right on the order. Logistics delivers what the order says, not what was said on the call.',
  next: '14 Creating an offline order',

  parts: [
    {
      title: 'Edit order details',
      who: 'Closer',
      sub: 'A clearer address and a landmark help the rider find the customer.',
      steps: ['Edit order details', 'Address', 'Delivery notes', 'Save changes'],
      async run(s) {
        const { page } = s
        await prepare(s)
        s.showtime()
        await s.caption('On the call, the customer gives a fuller address and a landmark', 3000)
        await s.caption('Step 1: click Edit order details', 300)
        await editDetails(s, {
          address: () => s.caption('Step 2: fix the delivery address. Add a landmark the rider can find', 300),
          notes: () => s.caption('Step 3: delivery notes are for the rider: when to call, where to go', 300),
          save: () => s.caption('Step 4: Save changes', 300),
        })
        await s.click(vis(page.getByRole('button', { name: /more$/ })), 900)
        await s.moveTo(vis(page.getByText(/DELIVERY ADDRESS/i)))
        await s.caption('The new address is on the order, and Order Activity records the change', 3200)
        await s.caption('You can also fix the customer’s name, state or email here', 2800)
      },
    },
    {
      title: 'Reschedule delivery',
      who: 'Closer',
      sub: 'The customer cannot receive it on the agreed day. Move the date.',
      steps: ['Reschedule delivery', 'New date', 'Update date'],
      async run(s) {
        const { page } = s
        await prepare(s, { confirmed: true })
        s.showtime()
        await s.moveTo(vis(page.getByText(/SCHEDULE DATE/i)))
        await s.caption('This order is confirmed for delivery tomorrow', 2800)
        await s.caption('The customer calls: they travel tomorrow, so in three days is better', 3000)
        await s.caption('Step 1: click Reschedule delivery', 300)
        await reschedule(s, { date: () => s.caption('Step 2: pick the new date, then Update date', 300) })
        await s.moveTo(vis(page.getByText(/SCHEDULE DATE/i)))
        await s.caption('The new date is on the order, so logistics plans around it', 3000)
        await s.caption('Always reschedule here. A date only said on the phone gets missed', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Edit details on your phone',
      who: 'Closer',
      sub: 'Address, landmark and notes for the rider.',
      steps: ['Edit order details', 'Save changes'],
      async run(s) {
        await prepare(s, { phone: true })
        s.showtime()
        await s.caption('Customer gave a better address? Tap Edit order details', 300)
        await editDetails(s, {
          address: () => s.caption('Fix the address and add a landmark', 300),
          notes: () => s.caption('Delivery notes tell the rider when to call and where to go', 300),
        })
        await s.caption('Saved, and recorded in Order Activity', 2800)
      },
    },
    {
      title: 'Reschedule on your phone',
      who: 'Closer',
      sub: 'Move the delivery day of a confirmed order.',
      steps: ['Reschedule delivery', 'Update date'],
      async run(s) {
        await prepare(s, { phone: true, confirmed: true })
        s.showtime()
        await s.caption('A confirmed order, but the customer needs another day. Tap Reschedule delivery', 300)
        await reschedule(s, { date: () => s.caption('Pick the new date, then Update date', 300) })
        await s.caption('The new date is on the order for logistics', 2800)
      },
    },
  ],
}
