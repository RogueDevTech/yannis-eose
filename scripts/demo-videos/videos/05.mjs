// 05: Asking for permission.
// The everyday case: a CS Closer cannot change an order's price alone. They submit the change
// with a reason, the Head of CS approves or rejects it in Permission Requests, and the closer
// sees the answer. Parts run in order (part 1 resets the demo orders and creates the request
// that part 2 approves). Mock data only.
import { sleep } from '../lib.mjs'
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'
import { resetPermissionRequests } from '../reset-permission-requests.mjs'

const HOCS = 'hocs.ife@yannis.demo'
const ORDER = '01a24fc4-65e2-79c2-a185-ee1c960be587' // YNS-11637, Patience Olatunji, D-35 BUY 1, ₦60,000
const REASON = 'Customer will confirm today if we give N5,000 off. Agreed on the call.'
const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()

async function closerOnOrder(s) {
  await s.signIn(CLOSER)
  await s.goto('/admin')
  await s.settle(1200)
  await skipOnboarding(s.page)
  await s.goto(`/admin/orders/${ORDER}`)
  await s.settle(2000)
}

async function hocsHome(s) {
  await s.signIn(HOCS)
  await s.goto('/admin')
  await s.settle(1500)
  await skipOnboarding(s.page)
}

export default {
  id: '05',
  series: 'Getting started',
  title: 'Asking for permission',
  subtitle: 'Some changes need a manager to say yes. Here is how you ask, how a manager answers, and how you see the answer.',
  audience: 'All staff (asking); Heads of department and admins (answering)',
  signedInAs: 'Adaeze Okafor, CS Closer, and Segun Ajayi, Head of CS, Ile-Ife Branch (demo accounts)',
  endText: 'Always give a clear reason when you ask. The manager sees exactly what you asked for, and every answer is recorded on the order.',
  next: '06 The life of an order',

  parts: [
    {
      title: 'Ask for a price change',
      who: 'Closer',
      sub: 'You cannot change an order’s price yourself. You ask, with a reason.',
      steps: ['Adjust order items', 'Custom price', 'Give a reason', 'Submit'],
      async run(s) {
        const { page } = s
        await resetPermissionRequests()
        await closerOnOrder(s)
        s.showtime()
        await s.caption('The customer wants ₦5,000 off this ₦60,000 order. A closer cannot change the price alone', 3800)
        await s.caption('Step 1: click Adjust order items', 400)
        await s.click(vis(page.getByRole('button', { name: 'Adjust order items' })), 1600)
        await s.caption('Step 2: choose Custom, then type the new price', 400)
        const dlg = dialog(page)
        await s.click(dlg.getByRole('button', { name: /Custom/ }), 900)
        const price = dlg.getByLabel(/^Price for/)
        await price.fill('')
        await s.type(price, '55000', 90)
        await sleep(600)
        await s.caption('Step 3: say why. The manager reads this before deciding', 400)
        await s.type(dlg.locator('textarea'), REASON, 28)
        await sleep(500)
        await s.caption('Step 4: click Submit change for approval', 400)
        await s.click(dlg.getByRole('button', { name: 'Submit change for approval' }), 400)
        await s.settle(2200)
        await s.moveTo(vis(page.getByText('Item change pending approval')))
        await s.caption('The order is on hold until a manager answers. Your Head of CS is notified at once', 3800)
        await s.caption('Click View request to see what you asked for', 400)
        await s.click(vis(page.getByRole('button', { name: 'View request' })), 1800)
        await s.caption('Current price and your proposed price, side by side', 3200)
        await s.moveTo(vis(dialog(page).getByRole('button', { name: 'Withdraw request' })))
        await s.caption('Changed your mind? Withdraw request cancels it', 3000)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Close' })), 600)
      },
    },
    {
      title: 'Approve or reject',
      who: 'Head of CS',
      sub: 'Heads of department answer requests in Permission Requests.',
      steps: ['The notification', 'Permission Requests', 'Check the details', 'Approve with a reason'],
      async run(s) {
        const { page } = s
        await hocsHome(s)
        s.showtime()
        await s.caption('Signed in as the Head of CS. The bell shows a new request', 3000)
        await s.caption('Step 1: open the bell to read it', 400)
        await s.click(vis(page.getByRole('button', { name: 'Notifications' })), 2600)
        await page.keyboard.press('Escape')
        await sleep(600)
        await s.caption('Step 2: open Permission Requests. Search the menu for it', 400)
        const search = vis(page.getByPlaceholder('Search menu'))
        await s.type(search, 'Permission', 70)
        await sleep(700)
        await s.click(vis(page.getByRole('link', { name: /Permission Requests/ })), 400)
        await s.settle(2000)
        await s.caption('Every request waiting for you, with who asked and when', 3000)
        await s.caption('Step 3: click View to check the details', 400)
        await s.click(vis(page.getByRole('button', { name: 'View', exact: true })), 1800)
        await s.caption('The order, the reason, and the new price', 3200)
        await s.moveTo(vis(dialog(page).getByText('New total')))
        await s.caption('Total now and the new total, so you know exactly what changes', 3200)
        await s.caption('Step 4: click Approve, or Reject if the answer is no', 400)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Approve' })), 1000)
        await s.type(dialog(page).locator('textarea'), 'OK for today only.', 55)
        await s.caption('Write a short reason, then Confirm', 400)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Confirm' })), 400)
        await s.settle(2200)
        await s.caption('Approved. The change is made on the order straight away', 3200)
        await s.caption('Other requests come here too, like deleting a delivered order or a new staff account', 3600)
      },
    },
    {
      title: 'See the answer',
      who: 'Closer',
      sub: 'You are notified, and the order shows what was decided and by whom.',
      steps: ['Your notification', 'The order', 'The record'],
      async run(s) {
        const { page } = s
        await closerOnOrder(s)
        await s.goto('/admin')
        await s.settle(1500)
        s.showtime()
        await s.caption('Back as the closer. Step 1: the bell shows the answer', 400)
        await s.click(vis(page.getByRole('button', { name: 'Notifications' })), 2800)
        await page.keyboard.press('Escape')
        await sleep(500)
        await s.caption('Step 2: open the order', 400)
        await s.goto(`/admin/orders/${ORDER}`)
        await s.settle(2200)
        await s.moveTo(vis(page.getByText('Order Items')))
        await s.caption('The new price is on the order, and you can carry on with it', 3000)
        await s.moveTo(vis(page.getByText('Order Activity')))
        await s.caption('Step 3: Order Activity records who asked, why, and who approved', 3400)
        await s.scroll(320)
        await s.caption('If it is rejected, you see the reason and the price stays as it was', 3400)
      },
    },
  ],

  // ── Mobile video: Android emulator, Chrome. ──
  mobileParts: [
    {
      title: 'Ask on your phone',
      who: 'Closer',
      sub: 'Same steps: Adjust order items, Custom, a reason, Submit.',
      steps: ['Adjust order items', 'Custom price', 'Reason', 'Submit'],
      async run(s) {
        const { page } = s
        await resetPermissionRequests()
        await s.signIn(CLOSER)
        await s.goto(`/admin/orders/${ORDER}`)
        await s.settle(2000)
        await clearPhonePrompts(page, 5000)
        s.showtime()
        await s.caption('A customer wants ₦5,000 off. You need a manager to say yes', 3000)
        await s.caption('Step 1: tap Adjust order items', 300)
        await s.click(vis(page.getByRole('button', { name: 'Adjust order items' })), 1500)
        const dlg = dialog(page)
        await s.caption('Step 2: tap Custom and type the new price', 300)
        await s.click(dlg.getByRole('button', { name: /Custom/ }), 800)
        const price = dlg.getByLabel(/^Price for/)
        await price.fill('')
        await s.type(price, '55000', 90)
        // Leave the price box (not Enter: that closes the modal) so the form registers the new
        // price and shows the reason box. With the keyboard up this did not always happen.
        await price.evaluate((el) => el.blur())
        await dlg.locator('textarea').waitFor({ state: 'visible', timeout: 8000 })
        await s.caption('Step 3: say why', 300)
        await s.type(dlg.locator('textarea'), REASON, 25)
        await s.caption('Step 4: tap Submit change for approval', 300)
        await s.click(dlg.getByRole('button', { name: 'Submit change for approval' }), 400)
        await s.settle(2000)
        await s.caption('The order waits for your Head of CS, who is notified at once', 3200)
      },
    },
    {
      title: 'Answer on your phone',
      who: 'Head of CS',
      sub: 'Heads of department: open the request, then Approve or Reject.',
      steps: ['Open the request', 'Check the totals', 'Approve'],
      async run(s) {
        const { page } = s
        await s.signIn(HOCS)
        await s.goto('/admin/permission-requests')
        await s.settle(2000)
        await clearPhonePrompts(page, 5000)
        s.showtime()
        await s.caption('Signed in as the Head of CS, on Permission Requests', 2800)
        await s.caption('Step 1: tap the request to see the details', 300)
        await s.click(vis(page.getByRole('button', { name: /Adaeze Okafor/ })), 1800)
        await s.caption('The order, the reason, and the new price', 2600)
        await s.moveTo(vis(dialog(page).getByText('New total')))
        await s.caption('Total now and the new total', 2600)
        await s.caption('Step 2: tap Approve, write a reason, then Confirm', 300)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Approve' })), 1000)
        await s.type(dialog(page).locator('textarea'), 'OK for today only.', 55)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Confirm' })), 400)
        await s.settle(2000)
        await s.caption('Approved. The closer is notified and the order is updated', 3200)
      },
    },
  ],
}
