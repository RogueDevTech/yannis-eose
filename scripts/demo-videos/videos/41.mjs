// 41: Cash remittance (Finance).
// Part 1: a delivery partner's remittance (sent from the 3PL portal, video 38) waits in Pending
// Confirmation. Review: the batch, its orders, the receipt (drawn per take for exactly those orders
// and that amount); Not received asks for a reason (shown, then Back); Received marks the orders
// Remitted. Part 2: Awaiting remittance: delivered orders no remittance covers yet; when cash comes
// in without a partner batch, Finance ticks the orders and uses Confirm Selection (the full flow is
// in video 06). Before each take submitRemittance() has the demo partner send a fresh batch through
// the 3PL portal. Found while building it (fixed on fix/closer-dashboard-call-history): after
// Received the page kept showing Pending; the Awaiting tile counted batches already sent.
// Mock data only (demo Finance and 3PL accounts).
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'
import { submitRemittance } from './partner.mjs'

const FIN = 'finance@yannis.demo'
const LIST = '/admin/finance/delivery-remittances'
const vis = (loc) => loc.filter({ visible: true }).first()

async function open(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(FIN)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3500)
  if (phone) await clearPhonePrompts(page, 5000)
}

export default {
  id: '41',
  series: 'Finance',
  title: 'Cash remittance',
  subtitle: 'Check the cash partners send in, and mark it received.',
  audience: 'Finance',
  signedInAs: 'Finance (demo account)',
  endText: 'Mark received only when the money is in the bank. If it does not match, dispute it with the reason.',
  next: '42 Disbursements and marketing funding',

  parts: [
    {
      title: 'Check a partner’s remittance',
      who: 'Finance',
      sub: 'The receipt, the orders, then Received.',
      steps: ['Pending', 'Receipt', 'Received'],
      async run(s) {
        const { page } = s
        const id = await submitRemittance()
        await open(s, LIST)
        s.showtime()
        await s.caption('Cash remittances: the cash for delivered orders', 2800)
        await s.caption('Step 1: Pending Confirmation. Partners sent these from their portal', 300)
        await s.click(page.locator('main').getByRole('button', { name: /^Pending Confirmation \(/ }).last(), 400)
        await s.settle(2500)
        const review = vis(page.locator(`main a[href="${LIST}/${id}"]`))
        await s.moveTo(review)
        await s.caption('Each batch: the partner, who sent it, how many orders and the total', 3000)
        await s.click(review, 400)
        await s.settle(3200)
        await s.moveTo(vis(page.locator('main').getByText('Orders in this batch')))
        await s.caption('The orders this money is for', 2400)
        await s.caption('Step 2: open the receipt. Check the amount reached the bank', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: 'Receipt', exact: true })), 400)
        await sleep(1500)
        await s.caption('Same amount as the batch, same orders. And it is in the bank statement', 3200)
        await s.click(vis(page.getByRole('button', { name: 'Close', exact: true })), 400)
        await s.caption('If it does not match, Not received', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: 'Not received', exact: true })), 400)
        await sleep(600)
        await s.moveTo(vis(page.locator('main textarea')))
        await s.caption('It asks why. The partner sees the dispute and the reason', 3000)
        await s.click(vis(page.locator('main').getByRole('button', { name: 'Back', exact: true })), 400)
        await s.caption('Step 3: this one matches. Received', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: 'Received', exact: true })), 400)
        await s.settle(3000)
        await s.moveTo(vis(page.locator('main').getByText(/^Received \d/)))
        await s.caption('Received, with your name and the time. The orders are now Remitted', 3200)
      },
    },
    {
      title: 'Cash still owed',
      who: 'Finance',
      sub: 'Delivered orders no remittance covers yet.',
      steps: ['Awaiting', 'Confirm Selection'],
      async run(s) {
        const { page } = s
        await open(s, LIST)
        s.showtime()
        await s.moveTo(vis(page.locator('main').getByText(/^Awaiting · Period/)))
        await s.caption('Awaiting: delivered in these dates, and on no remittance yet', 3000)
        await s.moveTo(vis(page.locator('main').getByText('Pending Confirmation', { exact: false }).first()))
        await s.caption('Pending: sent by partners, waiting for you. Remitted: received', 3000)
        const rows = page.locator('main tbody tr')
        await s.moveTo(vis(rows.first()))
        await s.caption('The list below: each order still owed, its partner and the day it was delivered', 3400)
        await s.caption('Cash came in without a batch from the partner? Tick its orders', 300)
        for (const i of [0, 1]) {
          await s.click(rows.nth(i).locator('input[type=checkbox], [role=checkbox]').first(), 500)
        }
        await s.moveTo(vis(page.locator('main').getByRole('button', { name: 'Confirm Selection' })))
        await s.caption('Then Confirm Selection to record it. Video 6 shows the full steps', 3200)
        for (const i of [0, 1]) {
          await rows.nth(i).locator('input[type=checkbox], [role=checkbox]').first().click()
        }
        await sleep(400)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Check a remittance on your phone',
      who: 'Finance',
      sub: 'Receipt, then Received.',
      steps: ['Receipt', 'Received'],
      async run(s) {
        const { page } = s
        const id = await submitRemittance()
        await open(s, `${LIST}/${id}`, { phone: true })
        s.showtime()
        await s.caption('A partner’s remittance, on a phone', 2600)
        await s.caption('Open the receipt and check the amount', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: 'Receipt', exact: true })), 400)
        await sleep(2500)
        await s.click(vis(page.getByRole('button', { name: 'Close', exact: true })), 400)
        await s.caption('It matches. Received', 300)
        const received = vis(page.locator('main').getByRole('button', { name: 'Received', exact: true }))
        await received.scrollIntoViewIfNeeded()
        await s.click(received, 400)
        await s.settle(3000)
        await s.caption('Done. The orders are Remitted', 2400)
      },
    },
  ],
}
