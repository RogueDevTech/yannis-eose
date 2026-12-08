// 56: Contractors (HR Manager).
// Part 1: add a contractor: name, job title, monthly fee, tax status, bank account.
// Part 2: pay contractors: Generate payroll with Contractors as the department; the draft then
// goes through the same steps as staff payroll (video 55).
// Each take resets: the demo contractor, and any November contractors batch with its lines.
// Mock data only: a made-up supplier and a demo account number.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const HR = 'hr@yannis.demo'
const NAME = 'Demo Cleaning Services'
const MONTH = '2026-11-01'
const vis = (loc) => loc.filter({ visible: true }).first()

async function reset() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to touch ${db}`)
    const ids = (await sql`SELECT id FROM payroll_batches WHERE period_month = ${MONTH} AND scope_type = 'CONTRACTORS'`).map((r) => r.id)
    if (ids.length) {
      // gl_entries is append-only (trigger). Demo reset only: lift triggers for this one delete.
      await sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`
        await tx`DELETE FROM gl_entries WHERE voucher_type = 'PAYROLL' AND voucher_id IN ${tx(ids)}`
      })
      await sql`DELETE FROM payout_records WHERE batch_id IN ${sql(ids)}`
      await sql`DELETE FROM payroll_batches WHERE id IN ${sql(ids)}`
    }
    const cs = (await sql`SELECT id FROM payroll_contractors WHERE name = ${NAME}`).map((r) => r.id)
    if (cs.length) {
      await sql`DELETE FROM payout_records WHERE contractor_id IN ${sql(cs)}`
      await sql`DELETE FROM payroll_contractors WHERE id IN ${sql(cs)}`
    }
  } finally {
    await sql.end()
  }
}
async function open(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(HR)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3500)
  if (phone) await clearPhonePrompts(page, 5000)
}
const opt = (page, label) => vis(page.locator('[role=listbox] label').filter({ hasText: new RegExp(`^${label}$`) }))

export default {
  id: '56',
  series: 'HR and payroll',
  title: 'Contractors',
  subtitle: 'Suppliers paid a monthly fee, through payroll.',
  audience: 'HR and Finance',
  signedInAs: 'HR Manager (demo account)',
  endText: 'Add each contractor once. Their fee is paid in a Contractors payroll batch every month.',
  next: '57 The 10-minute app tour',

  parts: [
    {
      title: 'Add a contractor',
      who: 'HR Manager',
      sub: 'Fee, tax, bank account.',
      steps: ['Details', 'Fee and tax', 'Bank', 'Save'],
      async run(s) {
        const { page } = s
        await reset()
        await open(s, '/hr/payroll/contractors')
        s.showtime()
        await s.caption('Contractors: people and firms paid a fixed fee, not a salary', 3000)
        await s.caption('Step 1: Add contractor', 300)
        await s.click(vis(page.locator('main button', { hasText: 'Actions' })), 600)
        await s.click(vis(page.getByRole('button', { name: 'Add contractor', exact: true })), 800)
        const dlg = page.getByRole('dialog')
        await s.type(dlg.locator('input[name=name]'), NAME, 30)
        await s.type(dlg.locator('input[name=jobTitle]'), 'Office cleaning', 30)
        await s.caption('Step 2: the monthly fee, and how tax applies to it', 300)
        await s.type(vis(dlg.locator('input[name=monthlyFee]').or(dlg.locator('input[inputmode=decimal]'))), '120000', 60)
        await s.moveTo(vis(dlg.locator('button[aria-haspopup=listbox]', { hasText: 'Gross (no deduction)' })))
        await s.caption('Gross pays the full fee. Choose PAYE if tax comes off it', 3000)
        await s.caption('Step 3: the bank account the fee goes to', 300)
        await s.click(vis(dlg.locator('button#contractor-bank-new')), 600)
        await s.type(vis(page.locator('[role=combobox]')), 'Access', 40)
        await s.click(vis(page.getByRole('option').filter({ hasText: '000014' })), 500)
        await s.type(dlg.locator('input[name=accountNumber]'), '0123456780', 60)
        await s.type(dlg.locator('input[name=accountName]'), 'Demo Cleaning Services Ltd', 30)
        await s.caption('Step 4: Save', 300)
        await s.click(vis(dlg.getByRole('button', { name: /^(Save|Create|Add)/ })), 400)
        await s.settle(3000)
        await s.caption('Added. They are on every Contractors payroll from now on', 2800)
      },
    },
    {
      title: 'Pay contractors',
      who: 'HR Manager',
      sub: 'A Contractors payroll batch.',
      steps: ['Generate', 'Check'],
      async run(s) {
        const { page } = s
        await open(s, '/hr/payroll/generate')
        s.showtime()
        await s.caption('Step 1: Generate payroll, with Contractors as the department', 300)
        await s.click(page.locator('#payroll-gen-department'), 500)
        await s.click(opt(page, 'Contractors'), 500)
        await page.keyboard.press('Escape')
        await sleep(600)
        await s.click(vis(page.locator('main button[aria-haspopup=listbox]', { hasText: /^December$/ })), 500)
        await s.click(vis(page.getByRole('option', { name: 'November', exact: true })), 400)
        await s.click(vis(page.getByRole('button', { name: 'Generate', exact: true })), 800)
        await s.click(vis(page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: 'Generate', exact: true })), 400)
        await s.settle(5000)
        await s.caption('Step 2: open the batch. One line per contractor, at their fee', 300)
        await s.click(vis(page.locator('main tr').filter({ has: page.getByText('Contractors', { exact: true }) }).getByRole('link', { name: 'View' })), 400)
        await s.settle(4000)
        await s.moveTo(vis(page.locator('main tr', { hasText: NAME })))
        await s.caption('From here it is approved and paid like staff payroll, video 55', 3200)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Contractors on your phone',
      who: 'HR Manager',
      sub: 'Check any contractor.',
      steps: ['Contractors'],
      async run(s) {
        await open(s, '/hr/payroll/contractors', { phone: true })
        s.showtime()
        await s.caption('Contractors on a phone: each one, their fee and bank', 3000)
        await s.scroll(300, 80, 40) // the phone recorder writes no frames while the screen is still
        await sleep(1500)
      },
    },
  ],
}
