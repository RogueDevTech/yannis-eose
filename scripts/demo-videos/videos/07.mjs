// 07: Funnel, offline, cart and follow-up orders.
// The kinds of order, where each one lives and where it comes from, seen by the Head of CS
// (who sees every list). Needs the demo cart and follow-up orders: seed-cart-followup.mjs for
// carts, and the "Unconfirmed over 3 days" follow-up rule + Sync Now for follow-ups.
// Part 2 creates a real offline order with a made-up customer. Mock data only.
import { randomInt } from 'node:crypto'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const HOCS = 'hocs.ife@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()
const NAMES = ['Bisi Adeyemi', 'Kemi Lawal', 'Ngozi Eze', 'Sade Bello', 'Titi Okoro', 'Funmi Salami']

async function home(s) {
  await s.signIn(HOCS)
  await s.goto('/admin')
  await s.settle(1200)
  await skipOnboarding(s.page)
}
/** Open a page from the side menu (Sales & CS section). */
async function fromMenu(s, name, after = 2400) {
  const { page } = s
  const link = vis(page.getByRole('link', { name, exact: true }))
  // A folded section still reports its links as visible (height 0, covered), so test a real click.
  const clickable = await link.click({ trial: true, timeout: 800 }).then(() => true, () => false)
  if (!clickable) await s.click(vis(page.getByText('SALES & CS')), 700)
  await s.click(link, 600)
  await s.settle(after)
}
/** The app's dropdown (a button + a list): open it, pick the choice. */
async function choose(s, field, name) {
  await s.click(field, 600)
  await s.click(vis(s.page.getByRole('option', { name })), 700)
}
async function pageActions(s, item) {
  const { page } = s
  await s.click(vis(page.locator('button', { hasText: 'Actions' })), 800)
  await s.click(vis(page.getByRole('button', { name: item })), 1400)
}

export default {
  id: '07',
  series: 'How an order moves',
  title: 'Funnel, offline, cart and follow-up orders',
  subtitle: 'The kinds of order, where each one comes from, and where to find it.',
  audience: 'CS and Sales staff',
  signedInAs: 'Head of CS (demo account)',
  endText: 'Five lists, one way of working: every kind of order is called, confirmed and delivered the same way. Only where it came from is different.',
  next: '08 Orders in other countries',

  parts: [
    {
      title: 'Funnel orders',
      who: 'Head of CS',
      sub: 'Orders customers send from the sales forms on our ads.',
      steps: ['Sales & CS menu', 'Funnel Orders', 'The counts'],
      async run(s) {
        const { page } = s
        await home(s)
        s.showtime()
        await s.caption('Every kind of order has its own list, under Sales & CS in the menu', 300)
        await s.click(vis(page.getByText('SALES & CS')), 1200)
        await s.caption('Funnel Orders: orders customers send from the sales forms on our ads', 300)
        await fromMenu(s, 'Funnel Orders')
        await s.caption('Most of your orders are funnel orders', 2400)
        await s.caption('The counts at the top match the list below. Click one to show only those orders', 300)
        await s.click(vis(page.getByRole('button', { name: /^Unassigned/ })), 2200)
        await s.caption('Here, the orders still waiting for a closer', 2400)
      },
    },
    {
      title: 'Offline orders',
      who: 'Head of CS',
      sub: 'Orders CS types in: a customer who called, or a referral.',
      steps: ['Offline Orders', 'Create offline order', 'Fill it in', 'Create'],
      async run(s) {
        const { page } = s
        await home(s)
        s.showtime()
        await s.caption('Offline Orders: orders CS types in, when a customer calls or is referred', 300)
        await fromMenu(s, 'Offline Orders')
        await s.caption('Step 1: to add one, open Actions, then Create offline order', 300)
        await pageActions(s, 'Create offline order')
        const dlg = dialog(page)
        await s.caption('Step 2: the country first. It sets the phone code, the states and the prices', 300)
        await choose(s, dlg.getByLabel(/^Country/), /Nigeria/)
        await sleep(700)
        await s.caption('Step 3: the customer’s name, phone and delivery address', 300)
        await s.type(dlg.getByLabel(/^Customer name/), NAMES[randomInt(NAMES.length)], 45)
        await s.type(dlg.getByLabel(/^Customer phone/), `080${randomInt(10_000_000, 99_999_999)}`, 45)
        await s.type(dlg.getByLabel(/^Delivery address/), '12 Lagere Road, Ile-Ife', 30)
        await choose(s, dlg.getByLabel(/^Delivery state/), /^Osun$/)
        await s.caption('Step 4: the category. Website order, or Referrals', 300)
        await choose(s, dlg.getByLabel(/^Category/), /^Referrals$/)
        await s.caption('Step 5: the product and the offer the customer wants', 300)
        await s.click(dlg.locator('#offline-order-product'), 700)
        await s.click(vis(page.getByRole('option', { name: 'NBS-23' })), 900)
        await s.click(vis(dlg.getByRole('button', { name: /^BUY 1 / })), 900)
        await s.caption('Step 6: click Create offline order', 300)
        await s.click(vis(dlg.getByRole('button', { name: 'Create offline order' })), 400)
        await s.settle(2400)
        await s.caption('It is in the list, ready to assign and call like any other order', 2800)
      },
    },
    {
      title: 'Cart orders',
      who: 'Head of CS',
      sub: 'A customer filled in the form but never pressed submit. Yannis saves it so CS can call.',
      steps: ['Cart Orders', 'Open one', 'Same steps'],
      async run(s) {
        const { page } = s
        await home(s)
        s.showtime()
        await s.caption('Cart Orders: the customer filled in the sales form but never pressed submit', 300)
        await fromMenu(s, 'Cart Orders')
        await s.caption('Yannis saves what they typed, so CS can still call them and close the sale', 3000)
        await s.caption('Cart orders have their own counts. Only delivered ones are added to total orders', 3000)
        await s.caption('Open one with View', 300)
        await s.click(vis(page.getByRole('link', { name: 'View' })), 400)
        await s.settle(2600)
        await s.caption('The same order page and the same steps: call, confirm, deliver', 3000)
      },
    },
    {
      title: 'Follow-up orders',
      who: 'Head of CS',
      sub: 'Orders that stalled, pulled back for another call, and customers who already got an order.',
      steps: ['Follow Up Orders', 'Delivered Follow-Up', 'Create one'],
      async run(s) {
        const { page } = s
        await home(s)
        s.showtime()
        await s.caption('Follow Up Orders: orders that stalled get another try', 300)
        await fromMenu(s, 'Follow Up Orders')
        await s.caption('A rule set by your manager pulls them here. These were still unconfirmed after 3 days', 3200)
        await s.caption('They are assigned to a closer and called again', 2600)
        await s.caption('Delivered Follow-Up: customers who already received an order', 300)
        await fromMenu(s, 'Delivered Follow-Up')
        await s.caption('CS calls them again to sell more. To add one, Actions, then Create delivered follow-up', 300)
        await pageActions(s, 'Create delivered follow-up')
        await s.caption('The same form as an offline order', 2600)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Cancel' })), 1200)
      },
    },
  ],

  // ── Mobile video: Android emulator, Chrome. ──
  mobileParts: [
    {
      title: 'Funnel and offline orders on your phone',
      who: 'Head of CS',
      sub: 'Every kind of order has its own list in the menu.',
      steps: ['Menu', 'Funnel Orders', 'Offline Orders'],
      async run(s) {
        const { page } = s
        await s.signIn(HOCS)
        await s.goto('/admin/sales/orders')
        await s.settle(2000)
        await clearPhonePrompts(page, 5000)
        s.showtime()
        await s.caption('Funnel Orders: orders sent from the sales forms on our ads', 2800)
        await s.caption('Tap a count to show only those orders', 300)
        await s.click(vis(page.getByRole('button', { name: /^Unassigned/ })), 2200)
        await s.caption('Every other list is in the menu. Tap the menu button', 300)
        await s.click(vis(page.locator('header button')), 1400)
        await s.caption('Offline Orders: orders CS types in, when a customer calls or is referred', 300)
        await s.click(vis(page.getByRole('link', { name: 'Offline Orders', exact: true })), 400)
        await s.settle(1200)
        await s.settle(2400)
        await s.caption('Add one from Actions, Create offline order', 2800)
      },
    },
    {
      title: 'Cart and follow-up orders on your phone',
      who: 'Head of CS',
      sub: 'Forms never submitted, stalled orders, and customers who already got an order.',
      steps: ['Cart Orders', 'Follow Up Orders', 'Delivered Follow-Up'],
      async run(s) {
        const { page } = s
        await s.signIn(HOCS)
        await s.goto('/admin/sales/cart-orders')
        await s.settle(2000)
        await clearPhonePrompts(page, 5000)
        s.showtime()
        await s.caption('Cart Orders: the customer filled in the form but never pressed submit', 3000)
        await s.caption('Yannis saves it so CS can still call and close the sale', 2800)
        await s.caption('Follow Up Orders: stalled orders pulled back for another call', 300)
        await s.click(vis(page.locator('header button')), 1200)
        await s.click(vis(page.getByRole('link', { name: 'Follow Up Orders', exact: true })), 400)
        await s.settle(2400)
        await s.caption('A rule set by your manager pulls them here, for a closer to call again', 2400)
        await s.caption('Delivered Follow-Up: customers who already received an order, called to sell more', 300)
        await s.click(vis(page.locator('header button')), 1200)
        await s.click(vis(page.getByRole('link', { name: 'Delivered Follow-Up', exact: true })), 400)
        await s.settle(2600)
        await s.caption('Every list works the same way: tap an order, call, confirm, deliver', 2800)
      },
    },
  ],
}
