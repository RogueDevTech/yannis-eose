// 50: Tax (Finance): the monthly VAT return. Every delivered order posts its output VAT to the
// ledger by itself (7.5%, price inclusive); the page lists them for the month and gives the net
// payable to FIRS, the same figure as VAT Payable on the Balance Sheet (video 47).
// Planned with it, ON HOLD (owner and accountant): WHT Certificates: recording a deduction books
// the whole payment as a NEW ad-spend expense (debit ad spend, credit WHT payable and bank), for
// any vendor, and even when the bill is already in the books through Expenses (video 43), which
// counts the cost twice. Needs: which account it was for, and whether it pays an existing bill.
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
const label = (page, text) => vis(page.locator('main').getByText(text, { exact: true }))

export default {
  id: '50',
  series: 'Accounting',
  title: 'Tax: the VAT return',
  subtitle: 'VAT collected on sales, ready for filing.',
  audience: 'Finance and accountants',
  signedInAs: 'Finance (demo account)',
  endText: 'File VAT every month. The net payable here is the same figure as VAT Payable on the balance sheet.',
  next: '51 Adding staff',

  parts: [
    {
      title: 'The month’s VAT',
      who: 'Finance',
      sub: 'Output, input, and what to pay.',
      steps: ['Pick the month', 'Each sale', 'Net payable'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/accounting/tax-returns')
        s.showtime()
        await s.caption('Tax Returns: the VAT summary for your monthly filing', 3000)
        await s.moveTo(vis(page.locator('main input[type=month]')))
        await s.caption('Step 1: pick the month', 2400)
        await s.moveTo(label(page, 'VAT Output'))
        await s.caption('Output VAT: collected on sales. Input VAT: paid on purchases', 3200)
        await s.caption('Step 2: every delivered order adds its VAT by itself', 300)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('7.5%, already inside the selling price', 2800)
        await s.caption('Step 3: the net payable', 300)
        await s.moveTo(label(page, 'Net VAT Payable to FIRS'))
        await s.caption('Output less input: what you pay FIRS for the month', 3200)
      },
    },
  ],

  mobileParts: [
    {
      title: 'VAT on your phone',
      who: 'Finance',
      sub: 'Totals, then each sale.',
      steps: ['VAT'],
      async run(s) {
        await open(s, '/admin/accounting/tax-returns', { phone: true })
        s.showtime()
        await s.caption('The VAT return on a phone: totals first, then each sale', 3000)
        await s.scroll(600, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
