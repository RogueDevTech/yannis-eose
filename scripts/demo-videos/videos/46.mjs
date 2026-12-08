// 46: Journal entries and the general ledger (Finance).
// Part 1: New Journal Entry: date, description, two lines (Dr 6630 Bank Charges, Cr 1112 Bank
// Account, ₦15,000); it will only post when debits equal credits. Part 2: Journal Entries: what the
// app posted for you (expenses, opening balances) and manual ones; View; Reverse (shown, not
// used). Then the General Ledger: every line on every account, totals that net to zero.
// Found while building it (fixed on fix/closer-dashboard-call-history): ledger lines of journal
// entries had no description; the Journal Entries date showed when it was typed, not its posting
// date; expense postings had an em dash.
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
async function pickAccount(s, nth, code) {
  const { page } = s
  await s.click(page.locator('main').getByText('Select account', { exact: true }).nth(nth), 700)
  await s.type(vis(page.locator("input[role=combobox]")), code, 90)
  await sleep(500)
  await s.click(vis(page.getByRole('option', { name: new RegExp(`^${code}`) })), 500)
}

export default {
  id: '46',
  series: 'Accounting',
  title: 'Journal entries and the general ledger',
  subtitle: 'Post a manual entry, and read every line in the books.',
  audience: 'Finance and accountants',
  signedInAs: 'Finance (demo account)',
  endText: 'Most entries post themselves. Use a manual entry only for what the app cannot see, like bank charges.',
  next: '47 Month-end reports',

  parts: [
    {
      title: 'Post a manual entry',
      who: 'Finance',
      sub: 'For things the app cannot see, like bank charges.',
      steps: ['Details', 'Debit and credit', 'Post'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/accounting/journal-entries/new')
        s.showtime()
        await s.caption('A journal entry: money moved that the app did not record itself', 3000)
        await s.caption('Step 1: the date and what it is', 300)
        await s.type(page.locator('main input[placeholder^="e.g."]'), 'Bank charges for December', 35)
        await s.caption('Step 2: one account goes up in Debit, another in Credit', 300)
        await pickAccount(s, 0, '6630')
        await s.type(page.locator('main input[placeholder="0.00"]').nth(0), '15000', 80)
        await pickAccount(s, 0, '1112')
        await s.type(page.locator('main input[placeholder="0.00"]').nth(3), '15000', 80)
        await s.moveTo(vis(page.locator('main').getByText('TOTAL DEBIT', { exact: false })))
        await s.caption('Debits equal credits. Only then can it post', 3000)
        await s.caption('Step 3: Post entry', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: 'Post entry' })), 400)
        await s.settle(3200)
        await s.caption('Posted to the ledger, with your name and the time', 2800)
      },
    },
    {
      title: 'Entries and the ledger',
      who: 'Finance',
      sub: 'What was posted, and every line behind it.',
      steps: ['Journal Entries', 'View', 'General Ledger'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/accounting/journal-entries')
        s.showtime()
        await s.caption('Journal Entries: every posting, newest first', 2600)
        const expense = vis(page.locator('main tbody tr', { hasText: 'Vendor expense' }))
        await s.moveTo(expense)
        await s.caption('Most post themselves: approved expenses, remittances, stock, payroll', 3400)
        await s.caption('Step 1: View shows its lines', 300)
        await s.click(vis(page.locator('main tbody tr', { hasText: 'Bank charges' }).getByRole('button', { name: 'View' }).or(page.locator('main tbody tr', { hasText: 'Bank charges' }).getByRole('link', { name: 'View' }))), 1500)
        await s.caption('Each account, debit or credit, and when it was recorded', 3000)
        await page.keyboard.press('Escape')
        await sleep(700)
        await s.moveTo(vis(page.locator('main tbody tr').first().getByRole('button', { name: 'Reverse' })))
        await s.caption('A mistake? Reverse it. Entries are never edited or deleted', 3200)
        await s.caption('Step 2: the General Ledger', 300)
        await s.goto('/admin/accounting/general-ledger')
        await s.settle(3500)
        await s.moveTo(vis(page.locator('main').getByText('Net', { exact: true })))
        await s.caption('Every line on every account. Debits and credits always net to zero', 3400)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('Search or filter it, or export it for your accountant', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'The ledger on your phone',
      who: 'Finance',
      sub: 'Totals, then each line.',
      steps: ['Ledger'],
      async run(s) {
        await open(s, '/admin/accounting/general-ledger', { phone: true })
        s.showtime()
        await s.caption('The general ledger on a phone: totals, then each line', 3000)
        await s.scroll(600, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
