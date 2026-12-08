// 38: 3PL portal: remitting cash (3PL Manager).
// Remit: pick the delivered orders whose cash you are paying in, attach the bank receipt, submit.
// Finance checks it and marks it received: video 41. (The page's "Stock transfer to warehouse" form
// is left out: nothing confirms what it sends since April, owner question.) The receipt is drawn per
// take for the two orders picked (partner.mjs drawReceipt: "DEMO RECEIPT, Not a real payment").
// Mock data only (demo 3PL account tpl.osun@yannis.demo).
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'
import { TPL, topUpDelivered, pickAndAttach } from './partner.mjs'

const vis = (loc) => loc.filter({ visible: true }).first()

async function open(s, { phone = false } = {}) {
  const { page } = s
  await topUpDelivered(2)
  await s.signIn(TPL)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto('/tpl/remit')
  await s.settle(3200)
  if (phone) await clearPhonePrompts(page, 5000)
}
async function remit(s, c = {}) {
  const { page } = s
  await pickAndAttach(s, { onReceipt: c.receipt })
  await sleep(3500)
  await s.moveTo(vis(page.getByText(/receipt\(s\) attached/)))
  if (c.submit) await c.submit()
  await s.click(vis(page.getByRole('button', { name: 'Submit delivery remittance' })), 400)
  await s.settle(3000)
}

export default {
  id: '38',
  series: 'Logistics',
  title: '3PL portal: remitting cash',
  subtitle: 'For delivery partners: pay in the cash you collected, with the receipt.',
  audience: '3PL Managers',
  signedInAs: '3PL Manager (demo account)',
  endText: 'Remit what you collected every day, one receipt for the orders it pays for.',
  next: '40 Finance overview and true profit',

  parts: [
    {
      title: 'Pay in the cash',
      who: '3PL Manager',
      sub: 'Pick the orders, attach the receipt, submit.',
      steps: ['Pick orders', 'Receipt', 'Submit'],
      async run(s) {
        const { page } = s
        await open(s)
        s.showtime()
        await s.caption('Remit: pay in the cash your riders collected', 2800)
        await s.moveTo(vis(page.getByText(/Select orders to remit/)))
        await s.caption('Every delivered order you have not paid in yet', 2600)
        await s.caption('Step 1: tick the orders this transfer pays for', 300)
        await remit(s, {
          receipt: () => s.caption('Step 2: attach the bank receipt for the transfer', 300),
          submit: () => s.caption('Step 3: Submit delivery remittance', 300),
        })
        await s.moveTo(vis(page.getByText('Your delivery remittances', { exact: true })))
        await s.caption('Sent. Finance checks the money arrived and marks it received', 3200)
        await s.caption('Until then those orders still show as owed by you', 2800)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Remit on your phone',
      who: '3PL Manager',
      sub: 'Tick the orders, attach the receipt.',
      steps: ['Pick orders', 'Submit'],
      async run(s) {
        await open(s, { phone: true })
        s.showtime()
        await s.caption('Remit on a phone. Tick the orders the transfer pays for', 300)
        await remit(s, {
          receipt: () => s.caption('Then attach the bank receipt', 300),
        })
        await s.caption('Sent to Finance to check', 2600)
      },
    },
  ],
}
