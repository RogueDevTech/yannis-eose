// 49: Aging (Finance): what customers owe (Receivable) and what the business owes suppliers
// (Payable), by how old it is.
// Planned with it, ON HOLD (owner and accountant): Asset Register: the default chart has no fixed
// asset account, so adding an asset posts nothing (its unused acquisition posting would also fail:
// text voucher id in a uuid column); disposal cannot find a cost account; depreciation would
// credit accumulated depreciation against an asset the books never recorded.
// Budget vs Actual: no screen creates a budget, and its "actual" is the company's whole expense
// split by budget size, not each department's spending.
// Found while building it (fixed on fix/closer-dashboard-call-history): reversed entries showed
// as still owed in Payable aging; expense payables were filed under "Vendor expense: X".
// Mock data only; demo amounts.
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const FIN = 'finance@yannis.demo'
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
const tab = (page, name) =>
  vis(page.locator('main').getByRole('button', { name, exact: true }).or(page.locator('main').getByRole('tab', { name, exact: true })))

export default {
  id: '49',
  series: 'Accounting',
  title: 'Aging: who owes what',
  subtitle: 'Money owed to you and by you, and for how long.',
  audience: 'Finance and accountants',
  signedInAs: 'Finance (demo account)',
  endText: 'Check aging every week. Anything past 30 days needs a call or a payment.',
  next: '50 Tax',

  parts: [
    {
      title: 'Who owes what',
      who: 'Finance',
      sub: 'Receivable and payable, by age.',
      steps: ['Receivable', 'Payable'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/accounting/aging')
        s.showtime()
        await s.caption('Aging: money owed, sorted by how long it has been owed', 3000)
        await s.moveTo(vis(page.locator('main').getByText('Total outstanding', { exact: true })))
        await s.caption('Receivable: what customers still owe. Delivered and paid orders are settled', 3400)
        await s.caption('Step 2: Payable, what the business owes', 300)
        await s.click(tab(page, 'Payable'), 400)
        await s.settle(2500)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('Each supplier, and how old the bill is: 0 to 30 days, up to 90 and over', 3400)
        await s.caption('Anything past 30 days needs a call or a payment', 2800)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Aging on your phone',
      who: 'Finance',
      sub: 'Totals, then each party.',
      steps: ['Aging'],
      async run(s) {
        await open(s, '/admin/accounting/aging', { phone: true })
        s.showtime()
        await s.caption('Aging on a phone: totals by age first, then each customer or supplier', 3200)
        await s.scroll(500, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
