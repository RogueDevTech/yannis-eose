// 47: Month-end reports (Finance): Profit & Loss, Balance Sheet, Trial Balance, Cash Flow.
// All four read the general ledger, so they always agree with each other. Part 1: Profit & Loss
// and the Balance Sheet. Part 2: Trial Balance (the check that the books balance) and Cash Flow.
// The demo ledger gets real postings the way the app makes them: deliveries post the sale and its
// cost; a partner remittance marked received posts the cash (set up before part 1).
// Mock data only; demo amounts.
import { sleep } from '../lib.mjs'
import { asUser } from '../api.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'
import { submitRemittance } from './partner.mjs'

const FIN = 'finance@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()

async function freshSalesAndCash() {
  const id = await submitRemittance()
  const fin = await asUser(FIN)
  await fin('logistics.markDeliveryRemittanceReceived', { deliveryRemittanceId: id })
}
async function open(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(FIN)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(4000)
  if (phone) await clearPhonePrompts(page, 5000)
}
const label = (page, text) => vis(page.locator('main').getByText(text, { exact: true }))

export default {
  id: '47',
  series: 'Accounting',
  title: 'Month-end reports',
  subtitle: 'Profit and loss, balance sheet, trial balance and cash flow.',
  audience: 'Finance, accountants and leadership',
  signedInAs: 'Finance (demo account)',
  endText: 'All four reports read the same ledger. If the trial balance does not balance, stop and find out why.',
  next: '48 Bank reconciliation',

  parts: [
    {
      title: 'Profit and the balance sheet',
      who: 'Finance',
      sub: 'What you earned, and what you own and owe.',
      steps: ['Profit & Loss', 'Balance Sheet'],
      async run(s) {
        const { page } = s
        await freshSalesAndCash()
        await open(s, '/admin/accounting/profit-loss')
        s.showtime()
        await s.caption('Profit & Loss: income less expenses, straight from the ledger', 3000)
        await s.moveTo(label(page, 'Total Income'))
        await s.caption('Income: sales post by themselves when an order is delivered', 3200)
        await s.moveTo(label(page, 'Total Expense'))
        await s.caption('Expenses: cost of the goods sold, approved expenses, bank charges', 3200)
        await s.moveTo(label(page, 'Net Profit'))
        await s.caption('Net profit for the period. Change the dates at the top', 3000)
        await s.caption('Step 2: the Balance Sheet', 300)
        await s.goto('/admin/accounting/balance-sheet')
        await s.settle(3500)
        await s.moveTo(label(page, 'Total Assets'))
        await s.caption('What the business owns: bank, cash, stock, money owed to it', 3200)
        await s.moveTo(label(page, 'Total Liabilities'))
        await s.caption('What it owes, and the owners’ equity. The two sides always match', 3400)
      },
    },
    {
      title: 'Check the books balance',
      who: 'Finance',
      sub: 'Trial balance, then cash flow.',
      steps: ['Trial Balance', 'Cash Flow'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/accounting/trial-balance')
        s.showtime()
        await s.moveTo(vis(page.locator('main').getByText(/Balanced/)))
        await s.caption('Trial Balance: every account’s balance. Debits must equal credits', 3200)
        await s.moveTo(label(page, 'Total Debit'))
        await s.caption('Balanced means every posting had both sides. Check it before closing the month', 3600)
        await s.caption('Step 2: Cash Flow', 300)
        await s.goto('/admin/accounting/cash-flow')
        await s.settle(3500)
        await s.moveTo(label(page, 'Total Inflow'))
        await s.caption('Money in and out of the bank and cash accounts', 3000)
        await s.moveTo(label(page, 'Closing Cash'))
        await s.caption('Closing cash should match your bank statement. Video 48 shows how', 3400)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Profit on your phone',
      who: 'Finance',
      sub: 'Income, expenses, profit.',
      steps: ['Profit & Loss'],
      async run(s) {
        await open(s, '/admin/accounting/profit-loss', { phone: true })
        s.showtime()
        await s.caption('Profit & Loss on a phone: income, expenses, then net profit', 3000)
        await s.scroll(600, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
