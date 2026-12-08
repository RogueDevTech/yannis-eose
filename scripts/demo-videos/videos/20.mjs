// 20: Approving price and item changes (Head of CS).
// Video 05 shows the round trip; this is the Head of CS's review: Pending list, the request's
// proposed items and totals, the order's history, then Approve or Reject with a reason. Each
// take gets a fresh pending request filed by the closer off camera (setup.pendingItemRequest).
// Mock data only.
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'
import { pendingItemRequest } from './setup.mjs'

const HOCS = 'hocs.ife@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()
const APPROVE = 'Agreed with the customer for two packs. Fair price for a repeat buyer.'
const REJECT = 'Too low. Offer BUY 2 GET 1 FREE at 120,000 instead: the customer gets three.'

async function home(s, { phone = false } = {}) {
  const { page } = s
  await s.signIn(HOCS)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto('/admin/permission-requests')
  await s.settle(3000)
  if (phone) await clearPhonePrompts(page, 5000)
}
// The dialog body scrolls: bring the items, total now and new total into view.
async function showTotals(s) {
  const d = dialog(s.page)
  await d.locator('.overflow-y-auto').first().evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }))
  await sleep(900)
  await s.moveTo(vis(d.getByText(/new total/i)))
}
const row = (page, order) => vis(page.locator('main tbody tr', { hasText: `YNS-${order.orderNumber}` }))
async function decide(s, order, verb, text, c = {}) {
  const { page } = s
  if (c.button) await c.button()
  await s.click(vis(dialog(page).getByRole('button', { name: verb, exact: true })), 1200)
  if (c.reason) await c.reason()
  await s.type(vis(dialog(page).getByPlaceholder(/Reason for/)), text, 22)
  await s.click(vis(dialog(page).getByRole('button', { name: 'Confirm', exact: true })), 400)
  await s.settle(2600)
}

export default {
  id: '20',
  series: 'Customer Service',
  title: 'Approving price and item changes',
  subtitle: 'What to check before you say yes, and how to say no so the closer knows what to do.',
  audience: 'Heads of CS',
  signedInAs: 'Head of CS (demo account)',
  endText: 'Answer requests quickly: the order is blocked until you do. Always give a reason, especially when you say no.',
  next: '21 Message templates',

  parts: [
    {
      title: 'Check, then approve',
      who: 'Head of CS',
      sub: 'Read the request, compare the totals, then approve with a reason.',
      steps: ['Pending', 'View', 'Approve', 'Reason'],
      async run(s) {
        const { page } = s
        const order = await pendingItemRequest()
        await home(s)
        s.showtime()
        await s.caption('Permission Requests: what your team asked you to approve', 3000)
        await s.caption('Step 1: click Pending to see only what is waiting', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: /^Pending/ })), 400)
        await s.settle(2200)
        await s.caption('Step 2: View opens the request', 300)
        await s.click(row(page, order).getByRole('button', { name: 'View' }), 1600)
        await showTotals(s)
        await s.caption('Who asked, why, and the items: the total now and the new total', 3400)
        await s.caption('Is the price fair against your offers? Does the reason make sense?', 3200)
        await decide(s, order, 'Approve', APPROVE, {
          button: () => s.caption('Step 3: click Approve', 300),
          reason: () => s.caption('Step 4: say why, then Confirm. The reason is kept with the order', 300),
        })
        await s.caption('Approved. The order’s items change at once, and the closer is told', 3000)
      },
    },
    {
      title: 'Say no, and say why',
      who: 'Head of CS',
      sub: 'A rejection tells the closer what to offer instead.',
      steps: ['View', 'Reject', 'What to do instead'],
      async run(s) {
        const { page } = s
        const order = await pendingItemRequest()
        await home(s)
        s.showtime()
        await s.caption('Another request: two packs for ₦110,000', 2800)
        await s.click(row(page, order).getByRole('button', { name: 'View' }), 1600)
        await showTotals(s)
        await s.caption('Too low? Reject, and tell the closer what to offer instead', 300)
        await decide(s, order, 'Reject', REJECT, {
          reason: () => s.caption('Your reason is what the closer reads. Make it something they can act on', 300),
        })
        await s.caption('Rejected. The order goes back to how it was, and the closer can call again', 3200)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Approve on your phone',
      who: 'Head of CS',
      sub: 'View the request, then Approve with a reason.',
      steps: ['View', 'Approve', 'Confirm'],
      async run(s) {
        const { page } = s
        const order = await pendingItemRequest()
        await home(s, { phone: true })
        s.showtime()
        await s.caption('Permission Requests on your phone. Open the request', 300)
        const card = vis(page.locator('main').getByText(`YNS-${order.orderNumber}`))
        await s.click(card, 1600)
        await showTotals(s)
        await s.caption('Check the new items, the totals and the reason', 3000)
        await decide(s, order, 'Approve', APPROVE, {
          reason: () => s.caption('Approve, say why, then Confirm', 300),
        })
        await s.caption('Done. The closer is told and can confirm the order', 2800)
      },
    },
  ],
}
