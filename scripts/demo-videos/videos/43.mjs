// 43: Expenses (a head of department submits a vendor expense; Finance approves and posts it).
// Part 1: the Head of Logistics submits diesel for the warehouse generator with the receipt
// (scripts/demo-videos/assets/demo-expense-receipt.png, marked "DEMO RECEIPT, Not a real
// payment"). Part 2: Finance opens it, checks the receipt, approves it and codes it to a GL account
// (Approve & Post). Parts run in order (2 approves the newest pending expense).
// Found while building it (fixed on fix/closer-dashboard-call-history): the receipt was a typed
// "Receipt URL"; every head saw Approve / Reject, even on their own expense.
// Mock data only.
import { fileURLToPath } from 'node:url'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const HOL = 'hol@yannis.demo'
const FIN = 'finance@yannis.demo'
const RECEIPT = fileURLToPath(new URL('../assets/demo-expense-receipt.png', import.meta.url))
const vis = (loc) => loc.filter({ visible: true }).first()

async function open(s, email, { phone = false } = {}) {
  const { page } = s
  await s.signIn(email)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto('/admin/accounting/expenses')
  await s.settle(3200)
  if (phone) await clearPhonePrompts(page, 5000)
}

export default {
  id: '43',
  series: 'Finance',
  title: 'Expenses',
  subtitle: 'Claim a business expense with its receipt; Finance approves and posts it.',
  audience: 'Heads of department and Finance',
  signedInAs: 'Head of Logistics and Finance (demo accounts)',
  endText: 'Every expense needs its receipt. Finance codes it to the right account, so the books stay true.',
  next: '44 Money in more than one currency',

  parts: [
    {
      title: 'Submit an expense',
      who: 'Head of Logistics',
      sub: 'Vendor, what it was for, amount and receipt.',
      steps: ['Submit Expense', 'Details', 'Receipt'],
      async run(s) {
        const { page } = s
        await open(s, HOL)
        s.showtime()
        await s.caption('Expenses: business costs paid to a vendor, claimed with the receipt', 3000)
        await s.caption('Step 1: Actions, then Submit Expense', 300)
        await s.click(vis(page.locator('main button', { hasText: 'Actions' })), 700)
        await s.click(vis(page.getByText('Submit Expense', { exact: true })), 1200)
        const d = page.getByRole('dialog')
        await s.caption('Step 2: who was paid, what for, and how much', 300)
        await s.type(d.getByLabel(/Vendor Name/), 'Demo Fuel Supplies', 40)
        await s.type(d.getByLabel(/Description/), 'Diesel for the warehouse generator, 200 litres', 25)
        await s.type(d.locator('input[inputmode=decimal]'), '240000', 70)
        await s.caption('Step 3: attach the receipt: a photo or PDF', 300)
        await d.locator('input[type=file]').setInputFiles(RECEIPT)
        await sleep(3500)
        await s.click(vis(d.getByRole('button', { name: 'Submit Expense' })), 400)
        await s.settle(2600)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('Pending. Finance reviews it. You cannot approve your own', 3000)
      },
    },
    {
      title: 'Approve and post it',
      who: 'Finance',
      sub: 'Check the receipt, then code it to an account.',
      steps: ['Receipt', 'GL account', 'Approve & Post'],
      async run(s) {
        const { page } = s
        await open(s, FIN)
        s.showtime()
        await s.moveTo(vis(page.locator('main').getByText('Pending Amount', { exact: true })))
        await s.caption('Finance sees every claim, and what is waiting', 2600)
        const row = vis(page.locator('main tbody tr', { hasText: 'Pending' }))
        await s.caption('Step 1: View it and check the receipt matches', 300)
        await s.click(row.getByRole('button', { name: 'View' }).last(), 1200)
        await s.moveTo(vis(page.getByRole('dialog').getByText(/View receipt/i)))
        await sleep(1200)
        await s.click(vis(page.getByRole('dialog').getByRole('button', { name: 'Approve', exact: true })), 1200)
        await s.caption('Step 2: the account it is coded to. Diesel is a running cost', 300)
        await s.click(vis(page.getByRole('dialog').getByText('Select GL account...')), 800)
        await s.click(vis(page.getByRole('option', { name: /6900/ })), 600)
        await s.caption('Step 3: Approve & Post. It goes into the books', 300)
        await s.click(vis(page.getByRole('dialog').getByRole('button', { name: 'Approve & Post' })), 400)
        await s.settle(2800)
        await s.moveTo(vis(page.locator('main').getByText('Approved Amount', { exact: true })))
        await s.caption('Approved, and posted to the ledger with its receipt', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Expenses on your phone',
      who: 'Finance',
      sub: 'Totals, then each claim.',
      steps: ['Totals', 'Claims'],
      async run(s) {
        await open(s, FIN, { phone: true })
        s.showtime()
        await s.caption('Expenses on a phone: pending and approved totals first', 2800)
        await s.caption('Then each claim. Tap one to see it and its receipt', 300)
        await s.scroll(500, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
