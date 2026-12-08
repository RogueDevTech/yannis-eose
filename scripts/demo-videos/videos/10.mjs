// 10: Calling a customer (CS Closer).
// A fresh order assigned to the closer: call (copy the number / call on my phone), what the call
// changes, writing down what happened, and booking a callback when the customer cannot talk.
// Mock data only: customers and numbers are made up.
import { sleep } from '../lib.mjs'
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'
import { assignedDemoOrder } from './setup.mjs'

const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()
const action = (page, name) => vis(page.getByRole('button', { name, exact: true }))
// The callback modal's fields (a hidden earlier dialog makes getByRole('dialog').last() unreliable).
const callbackNote = (page) => vis(page.getByPlaceholder('e.g. Customer not picking'))
const callbackSubmit = (page) => page.getByRole('button', { name: 'Schedule callback', exact: true }).filter({ visible: true }).last()
const NOTE = 'Spoke to the customer. Wants delivery on Friday, after 2pm. Will confirm tomorrow.'
const CALLBACK_NOTE = 'Customer at work, call after 5pm'

async function openAssigned(s, { phone = false } = {}) {
  const order = await assignedDemoOrder()
  await s.signIn(CLOSER)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(s.page)
  }
  await s.goto(`/admin/orders/${order.id}`)
  await s.settle(2400)
  if (phone) await clearPhonePrompts(s.page, 5000)
  return order
}
/** Copy number, then reload so the new status and call show (a real call happens off screen). */
async function copyAndReload(s) {
  const { page } = s
  await s.click(action(page, 'Call customer'), 1100)
  await s.click(vis(dialog(page).getByRole('button', { name: 'Copy number' })), 600)
  await sleep(1500)
  await s.goto(page.url().split('#')[0])
  await s.settle(2400)
}

export default {
  id: '10',
  series: 'Customer Service',
  title: 'Calling a customer',
  subtitle: 'Call from the order, write down what happened, and book a callback when the customer cannot talk.',
  audience: 'CS Closers',
  signedInAs: 'CS Closer (demo account)',
  endText: 'Call from the order so the call is recorded, write down what the customer said, and book a callback instead of forgetting.',
  next: '11 Confirming an order',

  parts: [
    {
      title: 'Call the customer',
      who: 'Closer',
      sub: 'Call from the order page so the call is recorded.',
      steps: ['Call customer', 'Copy or call', 'Unconfirmed'],
      async run(s) {
        const { page } = s
        await openAssigned(s)
        s.showtime()
        await s.caption('A new order assigned to you. It is at Assigned: nobody has called yet', 3000)
        await s.caption('Step 1: click Call customer', 300)
        await s.click(action(page, 'Call customer'), 1100)
        await s.caption('Call on my phone dials from the phone you are signed in on', 2800)
        await s.caption('On a computer, Copy number and dial it on your work phone', 300)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Copy number' })), 600)
        await sleep(1500)
        await s.goto(page.url().split('#')[0])
        await s.settle(2400)
        await s.caption('The order moves to Unconfirmed: the customer has been called', 3000)
        await s.moveTo(vis(page.getByText('Call History')))
        await s.caption('Every call is recorded in Call History, with the time', 2800)
      },
    },
    {
      title: 'Write down what happened',
      who: 'Closer',
      sub: 'A comment tells the next person what the customer said.',
      steps: ['Add comment', 'Save', 'Order Activity'],
      async run(s) {
        const { page } = s
        await openAssigned(s)
        await copyAndReload(s)
        s.showtime()
        await s.caption('After every call, write down what the customer said', 2800)
        await s.caption('Step 1: click Add comment', 300)
        await s.click(action(page, 'Add comment'), 900)
        await s.caption('Step 2: type what happened, then Save comment', 300)
        await s.type(vis(page.getByPlaceholder(/Customer prefers evening delivery/)), NOTE, 20)
        await s.click(vis(page.getByRole('button', { name: 'Save comment' })), 400)
        await s.settle(2400)
        await s.moveTo(vis(page.getByText(NOTE.slice(0, 30), { exact: false })))
        await s.caption('It is in Order Activity with your name and the time, for your Head of CS and the next closer', 3400)
      },
    },
    {
      title: 'Call back later',
      who: 'Closer',
      sub: 'Customer busy or not picking up? Book a callback.',
      steps: ['Schedule callback', 'Pick when', 'Add a note'],
      async run(s) {
        const { page } = s
        await openAssigned(s)
        await copyAndReload(s)
        s.showtime()
        await s.caption('The customer cannot talk now. Do not leave it to memory', 2800)
        await s.caption('Step 1: click Schedule callback', 300)
        await s.click(action(page, 'Schedule callback'), 1100)
        await s.caption('Step 2: pick when to call again. 2 hours is the default', 300)
        await s.click(vis(page.getByLabel(/^Delay/)), 900)
        await s.click(vis(page.getByRole('option', { name: '4 hours' })), 700)
        await s.caption('Step 3: add a note, then Schedule callback', 300)
        await s.type(callbackNote(page), CALLBACK_NOTE, 30)
        await s.click(callbackSubmit(page), 400)
        await s.settle(2600)
        await s.moveTo(vis(page.getByText(/Callback scheduled for/)))
        await s.caption('The callback time and your note are on the order, and the button now says Reschedule callback', 3600)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Call from your phone',
      who: 'Closer',
      sub: 'On a phone, Call on my phone opens the dialer.',
      steps: ['Call customer', 'Unconfirmed', 'Call History'],
      async run(s) {
        const { page } = s
        await openAssigned(s, { phone: true })
        s.showtime()
        await s.caption('A new order assigned to you. Tap Call customer', 300)
        await s.click(action(page, 'Call customer'), 1100)
        await s.caption('Call on my phone opens your dialer with the number. Copy number copies it', 300)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Copy number' })), 600)
        await sleep(1500)
        await s.goto(page.url().split('#')[0])
        await s.settle(2400)
        await s.caption('The order is now Unconfirmed, and the call is recorded', 3000)
      },
    },
    {
      title: 'Comments and callbacks on your phone',
      who: 'Closer',
      sub: 'Write down what happened, or book a callback.',
      steps: ['Add comment', 'Schedule callback'],
      async run(s) {
        const { page } = s
        await openAssigned(s, { phone: true })
        await copyAndReload(s)
        s.showtime()
        await s.caption('After the call, tap Add comment and write what the customer said', 300)
        await s.click(action(page, 'Add comment'), 900)
        await s.type(vis(page.getByPlaceholder(/Customer prefers evening delivery/)), NOTE, 20)
        await s.click(vis(page.getByRole('button', { name: 'Save comment' })), 400)
        await s.settle(2200)
        await s.caption('Customer busy? Tap Schedule callback, pick when, and add a note', 300)
        await s.click(action(page, 'Schedule callback'), 1100)
        await s.type(callbackNote(page), CALLBACK_NOTE, 30)
        await s.click(callbackSubmit(page), 400)
        await s.settle(2400)
        await s.caption('Booked. The callback and your note are on the order', 2800)
      },
    },
  ],
}
