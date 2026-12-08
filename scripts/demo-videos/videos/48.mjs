// 48: Bank reconciliation (Finance).
// Part 1: New Reconciliation for 1112 Bank Account: the statement's date, closing balance and its
// lines (two partner transfers, the monthly charge, an SMS alert fee). The charge matches one
// ledger line exactly, so it is matched on its own; each transfer is picked from the ledger lines
// offered (closest amount first). Part 2: the SMS fee is not in the books, so the difference is
// that fee; once it is booked (journal entry, video 46) it is matched, the difference is zero and
// the reconciliation is completed.
// Found while building it (fixed on fix/closer-dashboard-call-history): matching asked for a
// pasted GL entry id; any ledger line could be matched, even on another account; the GL balance
// was frozen at creation, so a fee booked to clear a difference never cleared it.
// Each take resets: demo reconciliations deleted, an earlier SMS-fee entry reversed in the app.
// Mock data only; demo amounts.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { asUser } from '../api.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const FIN = 'finance@yannis.demo'
const GROUP = '15599090-e36f-4bd2-9388-e144556db2a5' // demo company Finance works in
const SMS_FEE = 'SMS alert fees, December'
const vis = (loc) => loc.filter({ visible: true }).first()

async function sqlDo(fn) {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to write to ${db}`)
    return await fn(sql)
  } finally {
    await sql.end()
  }
}
async function reset() {
  const sms = await sqlDo(async (sql) => {
    await sql`DELETE FROM bank_recon_lines WHERE reconciliation_id IN (SELECT id FROM bank_reconciliations WHERE group_id = ${GROUP})`
    await sql`DELETE FROM bank_reconciliations WHERE group_id = ${GROUP}`
    return (await sql`SELECT id FROM journal_entries WHERE description = ${SMS_FEE} AND status = 'POSTED'`).map((r) => r.id)
  })
  const fin = await asUser(FIN)
  for (const id of sms) await fin('generalLedger.reverseJournalEntry', { journalEntryId: id, reason: 'Demo retake' })
}
async function bookSmsFee() {
  const ids = await sqlDo(async (sql) => {
    const rows = await sql`SELECT code, id FROM accounts WHERE group_id = ${GROUP} AND code IN ('6630', '1112')`
    return Object.fromEntries(rows.map((r) => [r.code, r.id]))
  })
  const fin = await asUser(FIN)
  await fin('generalLedger.createJournalEntry', {
    groupId: GROUP,
    postingDate: '2026-12-08',
    description: SMS_FEE,
    lines: [
      { accountId: ids['6630'], debit: 1200, credit: 0 },
      { accountId: ids['1112'], debit: 0, credit: 1200 },
    ],
  })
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
async function matchRow(s, rowText, nth = 0) {
  const { page } = s
  const row = page.locator('main tbody tr', { hasText: rowText }).filter({ hasText: 'Unmatched' }).nth(nth)
  await s.click(row.getByRole('button', { name: 'Match', exact: true }), 1500)
  const dlg = page.getByRole('dialog')
  await s.click(vis(dlg.locator('label', { has: page.locator('input[type=radio]') })), 600)
  await s.click(vis(dlg.getByRole('button', { name: 'Match', exact: true })), 400)
  await s.settle(2200)
}
const ON = '2026-12-08'
// The statement the bank "sent": built from the ledger so it agrees with the books except for
// the SMS fee: the month's charge, each partner transfer banked that day, and the fee.
async function buildStatement() {
  return sqlDo(async (sql) => {
    const [bank] = await sql`SELECT id FROM accounts WHERE group_id = ${GROUP} AND code = '1112'`
    const live = sql`NOT EXISTS (SELECT 1 FROM journal_entries je WHERE g.voucher_type = 'JOURNAL_ENTRY'
      AND je.id = g.voucher_id AND (je.status = 'CANCELLED' OR je.reversal_of_id IS NOT NULL))`
    const transfers = await sql`SELECT (g.debit - g.credit)::text AS amt FROM gl_entries g
      WHERE g.account_id = ${bank.id} AND g.voucher_type = 'PAYMENT' AND g.posting_date = ${ON} AND ${live}
      ORDER BY g.created_at`
    const [{ bal }] = await sql`SELECT COALESCE(SUM(g.debit - g.credit), 0)::text AS bal FROM gl_entries g
      WHERE g.account_id = ${bank.id} AND g.posting_date <= ${ON}`
    const lines = [[ON, 'Account maintenance charge', '-15000']]
    for (const t of transfers) lines.push([ON, 'Transfer from Empress Logistics', String(Number(t.amt))])
    lines.push([ON, 'SMS alert fees', '-1200'])
    return { lines, balance: String(Number(bal) - 1200) }
  })
}

export default {
  id: '48',
  series: 'Accounting',
  title: 'Bank reconciliation',
  subtitle: 'Tick the bank statement off against the books.',
  audience: 'Finance and accountants',
  signedInAs: 'Finance (demo account)',
  endText: 'Reconcile every month. A difference is always something missing from the books, or from the bank.',
  next: '49 Aging: who owes what',

  parts: [
    {
      title: 'Match the statement',
      who: 'Finance',
      sub: 'Statement lines against ledger lines.',
      steps: ['Statement', 'Auto-matched', 'Match'],
      async run(s) {
        const { page } = s
        await reset()
        const { lines: STATEMENT, balance } = await buildStatement()
        await open(s, '/admin/accounting/bank-reconciliation')
        s.showtime()
        await s.caption('Bank reconciliation: does the bank statement agree with the books?', 3000)
        await s.caption('Step 1: Actions, then New Reconciliation', 300)
        await s.click(vis(page.locator('main button', { hasText: 'Actions' })), 700)
        await s.click(vis(page.getByText('New Reconciliation', { exact: true })), 1200)
        const dlg = page.getByRole('dialog')
        const bank = dlg.locator('select').first()
        const value = await bank.locator('option', { hasText: 'Bank Account' }).first().getAttribute('value')
        await bank.selectOption(value)
        await sleep(500)
        await dlg.locator('input[type=date]').first().fill(ON)
        await s.type(dlg.locator('input[placeholder="0.00"]').first(), balance, 60)
        await s.caption('The statement date and closing balance, then each line on it', 300)
        for (let i = 1; i < STATEMENT.length; i++) await dlg.getByText('+ Add row').click()
        const rows = dlg.locator('input[placeholder="Description"]')
        for (let i = 0; i < STATEMENT.length; i++) {
          const [d, desc, amt] = STATEMENT[i]
          const row = rows.nth(i).locator('xpath=..')
          await row.locator('input[type=date]').fill(d)
          await s.type(rows.nth(i), desc, 20)
          await s.type(row.locator('input[placeholder="Amount"]'), amt, 40)
        }
        await s.caption('Money out is negative', 2200)
        await s.click(vis(dlg.getByRole('button', { name: 'Create', exact: true })), 400)
        await s.settle(3000)
        const recon = vis(page.locator('main').getByText('View', { exact: true }))
        await s.click(recon, 400)
        await s.settle(3000)
        await s.moveTo(vis(page.locator('main').getByText('Difference', { exact: true })))
        await s.caption('Statement balance against the ledger, and the difference', 3000)
        await s.moveTo(vis(page.locator('main tbody tr', { hasText: 'Account maintenance' })))
        await s.caption('Step 2: a line with exactly one ledger line of the same amount is matched for you', 3600)
        await s.caption('Step 3: transfers of the same amount. Match each one yourself', 300)
        await matchRow(s, 'Empress Logistics')
        await s.caption('The ledger lines on this bank account, closest amount first', 2800)
        while (await page.locator('main tbody tr', { hasText: 'Empress Logistics' }).filter({ hasText: 'Unmatched' }).count()) {
          await matchRow(s, 'Empress Logistics')
        }
        await s.caption('Matched. One line left', 2200)
      },
    },
    {
      title: 'Clear the difference',
      who: 'Finance',
      sub: 'Book what is missing, then complete.',
      steps: ['Missing from the books', 'Match', 'Complete'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/accounting/bank-reconciliation')
        s.showtime()
        await s.click(vis(page.locator('main').getByText('View', { exact: true })), 400)
        await s.settle(3000)
        await s.moveTo(vis(page.locator('main tbody tr', { hasText: 'SMS alert' })))
        await s.caption('The bank took an SMS fee the books do not have. That is the difference', 3400)
        await s.caption('Step 1: book it as a journal entry, as in video 46', 2800)
        await bookSmsFee()
        await page.reload()
        await s.settle(3200)
        await s.caption('Step 2: now it can be matched', 300)
        await matchRow(s, 'SMS alert')
        await s.moveTo(vis(page.locator('main').getByText('Difference', { exact: true })))
        await s.caption('Difference zero: the bank and the books agree', 3000)
        await s.caption('Step 3: Actions, then Complete. It is locked after that', 300)
        await s.click(vis(page.locator('main button', { hasText: 'Actions' })), 700)
        await s.click(vis(page.getByRole('menuitem', { name: 'Complete' }).or(page.getByRole('button', { name: 'Complete', exact: true }))), 1200)
        await s.click(vis(page.getByRole('alertdialog').getByRole('button', { name: 'Complete', exact: true })), 400)
        await s.settle(3000)
        await s.caption('Reconciled for the month, with your name and the date', 2800)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Reconciliations on your phone',
      who: 'Finance',
      sub: 'Each one and its status.',
      steps: ['Reconciliations'],
      async run(s) {
        await open(s, '/admin/accounting/bank-reconciliation', { phone: true })
        s.showtime()
        await s.caption('Bank reconciliations on a phone: each month and its status', 3000)
        await s.scroll(300, 80, 40) // the phone recorder writes no frames while the screen is still
        await sleep(1500)
      },
    },
  ],
}
