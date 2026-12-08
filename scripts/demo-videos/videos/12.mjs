// 12: Changing items or price.
// Video 05 showed asking for a discount and the approval in Permission Requests. This one is the
// rest: a closer sells more (a bigger quantity goes for approval and blocks the order meanwhile),
// withdrawing a request you no longer need, and a Head of CS changing items directly (no
// approval for them). Mock data only.
import { sleep } from '../lib.mjs'
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'
import { assignedDemoOrder } from './setup.mjs'

const HOCS = 'hocs.ife@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()
const action = (page, name) => vis(page.getByRole('button', { name, exact: true }))
const REASON = 'Customer wants 2 packs, one for her sister. Agreed 110,000 for both.'

async function openOrder(s, email, { phone = false, called = true } = {}) {
  const { page } = s
  const order = await assignedDemoOrder()
  await s.signIn(email)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(`/admin/orders/${order.id}`)
  await s.settle(2400)
  if (phone) await clearPhonePrompts(page, 5000)
  if (called) {
    await action(page, 'Call customer').click()
    await sleep(900)
    await vis(dialog(page).getByRole('button', { name: 'Copy number' })).click()
    await sleep(1500)
    await s.goto(`/admin/orders/${order.id}`)
    await s.settle(2400)
  }
  return order
}
/** Adjust order items → Custom → quantity and price (→ reason when it needs approval). */
async function customItems(s, qty, price, { reason, captions = {} } = {}) {
  const { page } = s
  await s.click(action(page, 'Adjust order items'), 1400)
  const dlg = dialog(page)
  if (captions.custom) await captions.custom()
  await s.click(vis(dlg.getByRole('button', { name: /^Custom/ })), 800)
  const q = dlg.getByLabel(/^Quantity/)
  await q.fill('')
  await s.type(q, String(qty), 120)
  const p = dlg.getByLabel(/^Price for|^Price \(/)
  await p.fill('')
  await s.type(p, String(price), 90)
  await p.evaluate((el) => el.blur())
  if (reason) {
    await dlg.locator('textarea').waitFor({ state: 'visible', timeout: 8000 })
    if (captions.reason) await captions.reason()
    await s.type(dlg.locator('textarea'), reason, 22)
  }
}

export default {
  id: '12',
  series: 'Customer Service',
  title: 'Changing items or price',
  subtitle: 'Sell more, take back a request, and when a change needs a Head of CS.',
  audience: 'CS Closers and Heads of CS',
  signedInAs: 'CS Closer and Head of CS (demo accounts)',
  endText: 'Change items with Adjust order items. A closer’s price or product change waits for a Head of CS; withdraw it if plans change.',
  next: '13 Rescheduling and editing delivery details',

  parts: [
    {
      title: 'Sell more',
      who: 'Closer',
      sub: 'The customer wants two. A new quantity and price go to your Head of CS.',
      steps: ['Adjust order items', 'Custom', 'Reason', 'Submit'],
      async run(s) {
        const { page } = s
        await openOrder(s, CLOSER)
        s.showtime()
        await s.caption('On the call, the customer wants two packs instead of one. Good news', 3000)
        await s.caption('Step 1: click Adjust order items', 300)
        await customItems(s, 2, 110000, {
          reason: REASON,
          captions: {
            custom: () => s.caption('Step 2: pick Custom, then type the quantity and the agreed total price', 300),
            reason: () => s.caption('Step 3: say why. Your Head of CS reads this', 300),
          },
        })
        await s.caption('Step 4: click Submit change for approval', 300)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Submit change for approval' })), 400)
        await s.settle(2600)
        await s.moveTo(vis(page.getByText(/Order actions are blocked/)))
        await s.caption('The order waits for your Head of CS. Until they answer, its actions are paused', 3400)
        await s.caption('They approve it in Permission Requests, as in video 05. The new items then apply', 3200)
      },
    },
    {
      title: 'Take a request back',
      who: 'Closer',
      sub: 'The customer changed their mind? Withdraw your request.',
      steps: ['View request', 'Withdraw request'],
      async run(s) {
        const { page } = s
        await openOrder(s, CLOSER)
        await customItems(s, 2, 110000, { reason: REASON })
        await vis(dialog(page).getByRole('button', { name: 'Submit change for approval' })).click()
        await s.settle(2600)
        s.showtime()
        await s.caption('You asked for two packs, but the customer calls back: one is enough after all', 3200)
        await s.caption('Step 1: View request shows what you asked for', 300)
        await s.click(vis(page.getByRole('button', { name: 'View request' })), 1600)
        await s.caption('Step 2: click Withdraw request', 300)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Withdraw request' })), 1000)
        await s.caption('Confirm. The order goes back to how it was, and its actions unlock', 300)
        await s.click(vis(page.getByRole('button', { name: 'Withdraw', exact: true })), 400)
        await s.settle(2600)
        await s.caption('The order is free again. You can confirm it at the original price', 3000)
      },
    },
    {
      title: 'When the Head of CS changes items',
      who: 'Head of CS',
      sub: 'A Head of CS saves item and price changes straight away, with a reason.',
      steps: ['Adjust order items', 'Custom', 'Save'],
      async run(s) {
        const { page } = s
        await openOrder(s, HOCS, { called: false })
        s.showtime()
        await s.caption('A Head of CS can change items and prices without asking anyone', 3000)
        await customItems(s, 2, 110000, {
          reason: 'Customer called back for a second pack, agreed 110,000 for both.',
          captions: {
            custom: () => s.caption('Adjust order items, Custom, then the quantity and price', 300),
            reason: () => s.caption('They still write the reason, so everyone can see why it changed', 300),
          },
        })
        await s.caption('No approval needed: the button just says Save', 300)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Save', exact: true })), 400)
        await s.settle(2800)
        await s.moveTo(vis(page.getByText('Order Items')))
        await s.caption('The new items and total apply at once, and Order Activity records who changed them', 3400)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Sell more on your phone',
      who: 'Closer',
      sub: 'Custom quantity and price, a reason, then submit for approval.',
      steps: ['Adjust order items', 'Custom', 'Submit'],
      async run(s) {
        const { page } = s
        await openOrder(s, CLOSER, { phone: true })
        s.showtime()
        await s.caption('The customer wants two packs. Tap Adjust order items', 300)
        await customItems(s, 2, 110000, {
          reason: REASON,
          captions: {
            custom: () => s.caption('Tap Custom, then type the quantity and price', 300),
            reason: () => s.caption('Say why, for your Head of CS', 300),
          },
        })
        await s.caption('Tap Submit change for approval', 300)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Submit change for approval' })), 400)
        await s.settle(2600)
        await s.caption('It waits for your Head of CS. View request or Withdraw request are on the order', 3200)
      },
    },
  ],
}
