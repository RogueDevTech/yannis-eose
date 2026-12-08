// 14: Creating an offline order (CS Closer).
// A customer calls you directly (or a delivered customer refers a friend): the closer types the
// order in. It lands at Assigned, on the closer's own list, priced from the offer chosen.
// Video 08 covers other countries. Mock data only: customers and numbers are made up.
import { randomInt } from 'node:crypto'
import { sleep } from '../lib.mjs'
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'

const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()
const NAMES = ['Bisi Adeyemi', 'Kemi Lawal', 'Ngozi Eze', 'Sade Bello', 'Titi Okoro', 'Funmi Salami']

/** The app's dropdown (a button + a list): open it, pick the choice. */
async function choose(s, field, name) {
  await s.click(field, 600)
  await s.click(vis(s.page.getByRole('option', { name })), 700)
}
async function openForm(s, { phone = false } = {}) {
  const { page } = s
  await s.signIn(CLOSER)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto('/admin/sales/offline-orders')
  await s.settle(2400)
  if (phone) await clearPhonePrompts(page, 5000)
}
/** Fill in and create; captions are optional per step. */
async function fillAndCreate(s, c = {}) {
  const { page } = s
  if (c.open) await c.open()
  await s.click(vis(page.locator('button', { hasText: 'Actions' })), 800)
  await s.click(vis(page.getByRole('button', { name: 'Create offline order' })), 1400)
  const dlg = dialog(page)
  if (c.country) await c.country()
  await choose(s, dlg.getByLabel(/^Country/), /Nigeria/)
  await sleep(600)
  if (c.customer) await c.customer()
  await s.type(dlg.getByLabel(/^Customer name/), NAMES[randomInt(NAMES.length)], 45)
  await s.type(dlg.getByLabel(/^Customer phone/), `080${randomInt(10_000_000, 99_999_999)}`, 45)
  await s.type(dlg.getByLabel(/^Delivery address/), '8 Ondo Road, near the Total filling station, Ile-Ife', 26)
  await choose(s, dlg.getByLabel(/^Delivery state/), /^Osun$/)
  if (c.category) await c.category()
  await choose(s, dlg.getByLabel(/^Category/), /^Referrals$/)
  if (c.product) await c.product()
  await s.click(dlg.locator('#offline-order-product'), 700)
  await s.click(vis(page.getByRole('option', { name: 'NBS-23' })), 900)
  if (c.offer) await c.offer()
  await s.click(vis(dlg.getByRole('button', { name: /^BUY 2 GET 1 FREE/ })), 900)
  if (c.create) await c.create()
  await s.click(vis(dlg.getByRole('button', { name: 'Create offline order' })), 400)
  await s.settle(2600)
}

export default {
  id: '14',
  series: 'Customer Service',
  title: 'Creating an offline order',
  subtitle: 'A customer calls you, or a happy customer refers a friend: type the order in yourself.',
  audience: 'CS Closers',
  signedInAs: 'CS Closer (demo account)',
  endText: 'Type every order a customer gives you by phone into Offline Orders, so it is counted, delivered and paid for like any other.',
  next: '15 Cart orders',

  parts: [
    {
      title: 'Type in the order',
      who: 'Closer',
      sub: 'Country, customer, address, category, then the product and offer.',
      steps: ['Create offline order', 'Customer', 'Category', 'Offer', 'Create'],
      async run(s) {
        await openForm(s)
        s.showtime()
        await s.caption('A delivered customer calls: her friend wants the same product. You take the order yourself', 3400)
        await fillAndCreate(s, {
          open: () => s.caption('Step 1: in Offline Orders, open Actions, then Create offline order', 300),
          country: () => s.caption('Step 2: the country first. It sets the phone code, the states and the prices', 300),
          customer: () => s.caption('Step 3: the new customer’s name, phone and delivery address, with a landmark', 300),
          category: () => s.caption('Step 4: the category. Referrals, because a customer sent her', 300),
          product: () => s.caption('Step 5: the product', 300),
          offer: () => s.caption('Then the offer you agreed. Here, buy 2 get 1 free for ₦120,000', 300),
          create: () => s.caption('Step 6: click Create offline order', 300),
        })
        await s.caption('Done. It is at the top of the list', 2600)
      },
    },
    {
      title: 'Then treat it like any order',
      who: 'Closer',
      sub: 'Your offline order is on your list: confirm it as usual.',
      steps: ['Assigned to you', 'Open it', 'Confirm as usual'],
      async run(s) {
        const { page } = s
        await openForm(s)
        await fillAndCreate(s)
        s.showtime()
        await s.moveTo(vis(page.locator('main tbody tr')))
        await s.caption('Your new order is already Assigned to you, priced from the offer', 3200)
        await s.caption('Open it with View', 300)
        await s.click(vis(page.locator('main tbody tr').getByRole('link', { name: 'View' })), 400)
        await s.settle(2600)
        await s.caption('From here it is a normal order: call, confirm with a delivery date, and logistics delivers', 3600)
        await s.caption('It counts in your Offline row on the dashboard and in your totals', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'An offline order on your phone',
      who: 'Closer',
      sub: 'The same form, one field under another.',
      steps: ['Actions', 'Fill it in', 'Create'],
      async run(s) {
        await openForm(s, { phone: true })
        s.showtime()
        await fillAndCreate(s, {
          open: () => s.caption('Offline Orders, then Actions, then Create offline order', 300),
          country: () => s.caption('Country first, then the customer and the address', 300),
          category: () => s.caption('Pick the category: Referrals', 300),
          product: () => s.caption('The product, then the offer you agreed', 300),
          create: () => s.caption('Tap Create offline order', 300),
        })
        await s.caption('Done. It is on your list at Assigned, ready to confirm', 2800)
      },
    },
  ],
}
