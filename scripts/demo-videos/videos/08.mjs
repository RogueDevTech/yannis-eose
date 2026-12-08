// 08: Orders in other countries.
// Every order carries a country and its currency. The switch in the top bar, an offline order
// made for Ghana (same product: ₦60,000 or GH₵650), and the real case behind this video
// (YNS-116792): a Ghana number on a naira order from the Nigerian form, now flagged
// "Check number". Captions only say what the app does: an offline order is handled by the
// branch of the person who creates it, so nothing here claims it goes to the Ghana team.
// Mock data only: customers and numbers are made up.
import { randomInt } from 'node:crypto'
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'
import { assignedDemoOrder } from './setup.mjs'

const ADMIN = 'admin@demo.yannis'
const HOCS = 'hocs.ife@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()
const ghanaPhone = () => `+23324${randomInt(1_000_000, 9_999_999)}`
const NOTE = 'Customer is in Accra, Ghana, not Lagos. Needs a Ghana order in cedis. Not confirmed.'

async function home(s, email) {
  await s.signIn(email)
  await s.goto('/admin')
  await s.settle(1200)
  await skipOnboarding(s.page)
}
/** The app's dropdown (a button + a list): open it, pick the choice. */
async function choose(s, field, name) {
  await s.click(field, 600)
  await s.click(vis(s.page.getByRole('option', { name })), 700)
}
/** Top bar country switch: pick one country (or All countries) and Apply. */
async function pickCountry(s, from, to) {
  const { page } = s
  await s.click(vis(page.locator('header button', { hasText: from })), 900)
  await s.click(vis(page.getByText(to, { exact: true })), 500)
  await s.click(vis(page.getByRole('button', { name: 'Apply' })), 400)
  await s.settle(2600)
}
/** A naira order from the Nigerian form with a Ghana number, assigned to the closer. */
const ghanaNumberOrder = () => assignedDemoOrder({ phone: ghanaPhone(), name: 'Kwame Mensah' })

export default {
  id: '08',
  series: 'How an order moves',
  title: 'Orders in other countries',
  subtitle: 'Every order has a country and a currency. Why the price must match the customer’s country.',
  audience: 'CS, Sales and Marketing staff',
  signedInAs: 'Super Admin, Head of CS and CS Closer (demo accounts)',
  endText: 'Every order has one country and one currency. Pick the customer’s country first, and never type one country’s price into another country’s order.',
  next: '09 Your dashboard and queue',

  parts: [
    {
      title: 'Every order has a country',
      who: 'Super Admin',
      sub: 'The country switch in the top bar, and the currency on every order.',
      steps: ['All countries', 'Pick Ghana', 'Prices in cedis', 'Back to all'],
      async run(s) {
        const { page } = s
        await home(s, ADMIN)
        await s.goto('/admin/sales/orders')
        await s.settle(2400)
        s.showtime()
        await s.caption('Yannis sells in Nigeria, Ghana, Kenya, Tanzania and Zambia. Every order belongs to one country', 3000)
        await s.caption('The country switch in the top bar decides which countries you see', 300)
        await pickCountry(s, 'All countries', 'Ghana')
        await s.caption('Now only Ghana orders. Amounts are in Ghana cedis, GH₵', 3000)
        await s.caption('Open one with View', 300)
        await s.click(vis(page.getByRole('link', { name: 'View' })), 400)
        await s.settle(2600)
        await s.caption('Prices, totals and the customer’s number all follow the order’s country', 3200)
        await s.caption('Switch back to All countries to see everything again', 300)
        await pickCountry(s, 'Ghana', 'All countries')
      },
    },
    {
      title: 'An order for another country',
      who: 'Head of CS',
      sub: 'When you type in an order, pick the customer’s country first.',
      steps: ['Create offline order', 'Country: Ghana', 'Ghana prices', 'Create'],
      async run(s) {
        const { page } = s
        await home(s, HOCS)
        await s.goto('/admin/sales/offline-orders')
        await s.settle(2400)
        s.showtime()
        await s.caption('A customer in Ghana calls to order. Open Actions, then Create offline order', 300)
        await s.click(vis(page.locator('button', { hasText: 'Actions' })), 800)
        await s.click(vis(page.getByRole('button', { name: 'Create offline order' })), 1400)
        const dlg = dialog(page)
        await s.caption('Step 1: pick the customer’s country first. Here, Ghana', 300)
        await choose(s, dlg.getByLabel(/^Country/), /Ghana/)
        await s.caption('The amounts switch to cedis, and the phone and regions to Ghana', 300)
        await s.type(dlg.getByLabel(/^Customer name/), 'Ama Owusu', 45)
        await s.type(dlg.getByLabel(/^Customer phone/), `024${randomInt(1_000_000, 9_999_999)}`, 45)
        await s.type(dlg.getByLabel(/^Delivery address/), '14 Ring Road, Osu, Accra', 30)
        await choose(s, dlg.getByLabel(/^Delivery state/), /^Greater Accra$/)
        await choose(s, dlg.getByLabel(/^Category/), /^Website order$/)
        await s.caption('Step 2: the product. Its offers show their Ghana prices', 300)
        await s.click(dlg.locator('#offline-order-product'), 700)
        await s.click(vis(page.getByRole('option', { name: 'BRAHMI SHAKTI' })), 1200)
        await s.caption('One bottle is GH₵650 here. In Nigeria the same offer is ₦60,000', 300)
        await s.click(vis(dlg.getByRole('button', { name: /^BUY 1 BOTTLE/ })), 900)
        await s.caption('Step 3: click Create offline order', 300)
        await s.click(vis(dlg.getByRole('button', { name: 'Create offline order' })), 400)
        await s.settle(2600)
        await s.caption('A Ghana order, in cedis, from the start', 2600)
      },
    },
    {
      title: 'A number from another country',
      who: 'Closer',
      sub: 'A Ghana number on a naira order from the Nigerian form. Check before you confirm.',
      steps: ['Check number', 'Call first', 'Add a comment', 'Tell your Head of CS'],
      async run(s) {
        const { page } = s
        const order = await ghanaNumberOrder()
        await home(s, CLOSER)
        await s.goto(`/admin/orders/${order.id}`)
        await s.settle(2600)
        s.showtime()
        await s.caption('This order came from the Nigerian sales form, so it is in naira', 3000)
        await s.moveTo(vis(page.getByText(/Check number/)))
        await s.caption('But the number starts with +233, Ghana. Yannis warns: Check number', 3200)
        await s.caption('Step 1: call first and ask where the customer is', 2800)
        await s.caption('If they are in Nigeria, carry on as normal', 2600)
        await s.caption('If they are in Ghana, never type the Ghana price into this naira order', 3200)
        await s.caption('Step 2: add a comment saying what you found', 300)
        await s.click(vis(page.getByRole('button', { name: 'Add comment', exact: true })), 900)
        await s.type(vis(page.getByPlaceholder(/Customer prefers evening delivery/)), NOTE, 22)
        await s.click(vis(page.getByRole('button', { name: 'Save comment' })), 400)
        await s.settle(2400)
        await s.caption('Step 3: tell your Head of CS. The order is made again for Ghana, and an admin deletes this one', 3600)
      },
    },
  ],

  // ── Mobile video: Android emulator, Chrome. ──
  mobileParts: [
    {
      title: 'A number from another country',
      who: 'Closer',
      sub: 'A Ghana number on a naira order. Check before you confirm.',
      steps: ['Check number', 'Call first', 'Add a comment'],
      async run(s) {
        const { page } = s
        const order = await ghanaNumberOrder()
        await s.signIn(CLOSER)
        await s.goto(`/admin/orders/${order.id}`)
        await s.settle(2400)
        await clearPhonePrompts(page, 5000)
        s.showtime()
        await s.caption('A naira order from the Nigerian form, but a +233 Ghana number', 3000)
        await s.caption('Yannis warns under the number: Check number', 2800)
        await s.caption('Call first. If the customer is in Ghana, do not type the Ghana price here', 3200)
        await s.caption('Add a comment saying what you found', 300)
        await s.click(vis(page.getByRole('button', { name: 'Add comment', exact: true })), 900)
        await s.type(vis(page.getByPlaceholder(/Customer prefers evening delivery/)), NOTE, 22)
        await s.click(vis(page.getByRole('button', { name: 'Save comment' })), 400)
        await s.settle(2200)
        await s.caption('Then tell your Head of CS, who has it made again for Ghana', 3000)
      },
    },
    {
      title: 'An order for another country on your phone',
      who: 'Head of CS',
      sub: 'Pick the customer’s country first: the prices follow it.',
      steps: ['Create offline order', 'Country', 'Prices'],
      async run(s) {
        const { page } = s
        await s.signIn(HOCS)
        await s.goto('/admin/sales/offline-orders')
        await s.settle(2400)
        await clearPhonePrompts(page, 5000)
        s.showtime()
        await s.caption('Typing in an order for a customer abroad? Tap Actions, then Create offline order', 300)
        await s.click(vis(page.locator('button', { hasText: 'Actions' })), 900)
        await s.click(vis(page.getByRole('button', { name: 'Create offline order' })), 1400)
        const dlg = dialog(page)
        await s.caption('Pick the customer’s country first. Here, Ghana', 300)
        await choose(s, dlg.getByLabel(/^Country/), /Ghana/)
        await s.caption('Choose the product: its offers show Ghana prices, in cedis', 300)
        await s.click(dlg.locator('#offline-order-product'), 700)
        await s.click(vis(page.getByRole('option', { name: 'BRAHMI SHAKTI' })), 1200)
        await vis(dlg.getByRole('button', { name: /^BUY 1 BOTTLE/ })).scrollIntoViewIfNeeded()
        await s.caption('One bottle: GH₵650 in Ghana, ₦60,000 in Nigeria', 3000)
        await s.caption('Fill in the rest and tap Create offline order, as in video 07', 2800)
      },
    },
  ],
}
