// 17: Duplicates (CS Closer).
// What the app does today: when a company sets Duplicate rules to FLAG, a second order with the
// same phone and product is created anyway and labelled "Flagged as a duplicate", linked to the
// first (new-demo-order.mjs duplicateOf mirrors orders.create). The label changes nothing (status,
// stock, money). The closer compares, calls, and writes a comment NAMING the original; the Head
// of CS decides. Never delete on the same name alone. Merge has no screen since the queue's
// duplicates tab was removed (fbe66aac), so it is not shown. Mock data only.
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'
import { newDemoOrder } from '../new-demo-order.mjs'
import { assignToCloser } from './setup.mjs'

const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()

/** Two orders from the same customer (same phone and product); the second is flagged. */
async function flaggedPair() {
  const original = await newDemoOrder()
  const dup = await newDemoOrder({ duplicateOf: original })
  await assignToCloser(dup.id)
  return { original, dup }
}
async function open(s, order, { phone = false } = {}) {
  const { page } = s
  await s.signIn(CLOSER)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(`/admin/orders/${order.id}`)
  await s.settle(2600)
  if (phone) await clearPhonePrompts(page, 5000)
}
const note = (original) =>
  `Duplicate of YNS-${original.orderNumber}. Customer ordered once and pressed submit twice. Wants one pack only.`

async function comment(s, text) {
  const { page } = s
  await s.click(vis(page.getByRole('button', { name: 'Add comment', exact: true })), 900)
  await s.type(vis(page.getByPlaceholder(/Customer prefers evening delivery/)), text, 20)
  await s.click(vis(page.getByRole('button', { name: 'Save comment' })), 400)
  await s.settle(2400)
}

export default {
  id: '17',
  series: 'Customer Service',
  title: 'Duplicates',
  subtitle: 'An order flagged as a duplicate: compare it, ask the customer, and name the original.',
  audience: 'CS Closers and Heads of CS',
  signedInAs: 'CS Closer (demo account)',
  endText: 'A duplicate label is only a question. Compare, call, and write which order is the original. Never delete an order because the name matches.',
  next: '18 Assigning and reassigning orders',

  parts: [
    {
      title: 'A flagged order',
      who: 'Closer',
      sub: 'Same phone and same product as an earlier order.',
      steps: ['The label', 'Compare with original', 'It changes nothing'],
      async run(s) {
        const { page } = s
        const { original, dup } = await flaggedPair()
        await open(s, dup)
        s.showtime()
        await s.moveTo(vis(page.getByText('Flagged as a duplicate')))
        await s.caption('This order says Flagged as a duplicate', 2800)
        await s.caption(`Same phone and same product as an earlier order, YNS-${original.orderNumber}`, 3000)
        await s.caption('Step 1: click Compare with original', 300)
        await s.click(vis(page.getByRole('button', { name: 'Compare with original' })), 1800)
        await s.caption('The two orders side by side: customer, product, price and dates', 3400)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Close' })), 800)
        await s.caption('The label is only a question. It does not change the status, the stock or the money', 3600)
        await s.caption('And the order is never deleted for it', 2600)
      },
    },
    {
      title: 'Find out, then write it down',
      who: 'Closer',
      sub: 'Ask the customer, then name the original in a comment.',
      steps: ['Call', 'Comment naming the original', 'Tell your Head of CS'],
      async run(s) {
        const { original, dup } = await flaggedPair()
        await open(s, dup)
        s.showtime()
        await s.caption('Step 1: call. Did the customer order twice, or press submit twice?', 3200)
        await s.caption('A real second order, even from the same person, is a valid sale. Treat it as normal', 3400)
        await s.caption(`Same order twice? Step 2: add a comment that names the original, YNS-${original.orderNumber}`, 300)
        await comment(s, note(original))
        await s.caption('A comment alone tags nothing. Naming the original tells your Head of CS which one to keep', 3600)
        await s.caption('Step 3: tell your Head of CS. They decide which order stays', 3200)
        await s.caption('Never delete because the name matches. Different people share names', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'A flagged order on your phone',
      who: 'Closer',
      sub: 'Compare, call, and name the original.',
      steps: ['Compare', 'Comment'],
      async run(s) {
        const { page } = s
        const { original, dup } = await flaggedPair()
        await open(s, dup, { phone: true })
        s.showtime()
        await s.caption(`Flagged as a duplicate: same phone and product as YNS-${original.orderNumber}`, 3000)
        await s.caption('Tap Compare with original', 300)
        await s.click(vis(page.getByRole('button', { name: 'Compare with original' })), 1800)
        await s.caption('Both orders side by side', 2600)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Close' })), 800)
        await s.caption('Call the customer. Same order twice? Add a comment naming the original', 300)
        await comment(s, note(original))
        await s.caption('Then tell your Head of CS. Never delete because a name matches', 3000)
      },
    },
  ],
}
