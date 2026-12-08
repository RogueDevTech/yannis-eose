// 45: Chart of accounts and opening balances (Finance).
// Part 1: Chart of Accounts (the tree: groups and the accounts you post to), then Account Config:
// Mappings (which account each automatic posting uses). Part 2: Post Opening Balances: the
// cutover date and each account's balance at go-live; the difference goes to Opening Balance Equity.
// Opening balances post once per company: before part 2 any earlier cutover entry is reversed
// through the app (generalLedger.reverseJournalEntry), so the audit trail keeps both.
// The demo needs a fiscal year covering the cutover date (FY 2026, created for video 43).
// Mock data only; demo amounts.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { asUser } from '../api.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const FIN = 'finance@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()

async function reverseEarlierCutover() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  let ids = []
  try {
    ids = (await sql`SELECT id FROM journal_entries
      WHERE description = 'Opening balances (cutover)' AND status IN ('POSTED', 'DRAFT')`).map((r) => r.id)
  } finally {
    await sql.end()
  }
  if (!ids.length) return
  const fin = await asUser(FIN)
  for (const id of ids) await fin('generalLedger.reverseJournalEntry', { journalEntryId: id, reason: 'Demo retake' })
}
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
async function amount(s, account, col, value) {
  const row = vis(s.page.locator('main tr', { hasText: account }))
  await s.type(row.locator('input').nth(col === 'debit' ? 0 : 1), value, 60)
}

export default {
  id: '45',
  series: 'Accounting',
  title: 'Chart of accounts and opening balances',
  subtitle: 'The accounts the books use, and where they start.',
  audience: 'Finance and accountants',
  signedInAs: 'Finance (demo account)',
  endText: 'Post opening balances once, at go-live. After that the app posts sales, costs and expenses for you.',
  next: '46 Journal entries and the general ledger',

  parts: [
    {
      title: 'The chart of accounts',
      who: 'Finance',
      sub: 'Groups, accounts, and what each posting uses.',
      steps: ['Chart of Accounts', 'Mappings'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/accounting/accounts')
        s.showtime()
        await s.caption('The chart of accounts: every account the books use', 2800)
        await s.moveTo(vis(page.locator('main').getByText('Assets', { exact: true })))
        await s.caption('Groups: assets, liabilities, equity, revenue, costs and expenses', 3200)
        await s.moveTo(vis(page.locator('main').getByText('1112', { exact: true })))
        await s.caption('Inside each group, the accounts you post to, with a code', 3000)
        await s.caption('Step 1: Account Config manages them', 300)
        await s.goto('/admin/accounting/account-config')
        await s.settle(3000)
        await s.moveTo(vis(page.locator('main').getByText('Add leaf', { exact: true })))
        await s.caption('Add an account under a group, rename one, or deactivate one', 3000)
        await s.caption('Step 2: Mappings', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: /^Mappings/ }).or(page.locator('main').getByRole('tab', { name: /^Mappings/ }))), 400)
        await s.settle(2200)
        await s.moveTo(vis(page.locator('main').getByText('Primary Bank Account', { exact: true })))
        await s.caption('Which account each automatic posting uses: bank, sales, stock, fees, commissions', 3600)
        await s.moveTo(vis(page.locator('main').getByText('Optional', { exact: true })))
        await s.caption('Optional ones, like a second bank, only if you have one', 2800)
      },
    },
    {
      title: 'Opening balances',
      who: 'Finance',
      sub: 'Where each account stood on the day you started.',
      steps: ['Cutover date', 'Balances', 'Post'],
      async run(s) {
        const { page } = s
        await reverseEarlierCutover()
        await open(s, '/admin/accounting/opening-balances')
        s.showtime()
        await s.caption('Opening balances: where the books start', 2600)
        await s.caption('Step 1: the cutover date, the day you start using the app', 300)
        await page.locator('main input[type=date]').first().fill('2026-12-01')
        await sleep(800)
        await s.caption('Step 2: each account’s balance on that day', 300)
        await amount(s, 'Bank Account', 'debit', '5000000')
        await amount(s, 'Petty Cash', 'debit', '150000')
        await amount(s, 'Finished Goods Stock', 'debit', '3000000')
        await s.caption('Money and stock you own go in Debit', 2600)
        await s.click(vis(page.locator('main').getByRole('button', { name: /Liabilities/ })), 800)
        await amount(s, 'Accounts Payable', 'credit', '1200000')
        await s.caption('What you owe suppliers goes in Credit', 2600)
        await s.moveTo(vis(page.locator('main').getByText(/^Debit/).last()))
        await s.caption('The difference goes to Opening Balance Equity, so the books balance', 3200)
        await s.caption('Step 3: Actions, then Post Opening Balances', 300)
        await s.click(vis(page.locator('main button', { hasText: 'Actions' })), 700)
        await s.click(vis(page.getByRole('button', { name: 'Post Opening Balances' }).or(page.getByRole('menuitem', { name: 'Post Opening Balances' }))), 1200)
        await s.moveTo(vis(page.getByText(/^Residual of/)))
        await s.caption('It checks the totals with you first', 2600)
        await s.click(vis(page.getByRole('button', { name: 'Post opening balances', exact: true })), 400)
        await s.settle(3200)
        await s.moveTo(vis(page.locator('main').getByText('1112', { exact: true })))
        await s.caption('Posted. Each account now starts from its opening balance', 3000)
        await s.caption('A posting can be reversed, never edited, so the audit trail stays', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Accounts on your phone',
      who: 'Finance',
      sub: 'The chart of accounts.',
      steps: ['Accounts'],
      async run(s) {
        await open(s, '/admin/accounting/accounts', { phone: true })
        s.showtime()
        await s.caption('The chart of accounts on a phone: totals, then each account', 3000)
        await s.scroll(600, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
