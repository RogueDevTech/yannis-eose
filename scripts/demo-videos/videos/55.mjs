// 55: Running payroll (HR Manager, Head of CS, Finance).
// Part 1: HR generates November payroll for Lagos, CS department: a draft batch.
// Part 2: the Head of CS checks the draft (adjust, deduct, remove) and submits it to HR.
// Part 3: HR approves it and sends it to Finance.
// Part 4: Finance marks it paid (this posts the payroll journal).
// Part 5: HR opens the payslips (Finance has no hr.read on the demo, so its Payslips page is empty:
// owner question).
// Uses the pay role from video 54 (four Lagos closers). The Lagos Head of CS has no pay role in the
// demo, so their line is NGN 0: the video points it out.
// Each take resets: the November Lagos CS batch, its payout lines and its ledger posting.
// Mock data only.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const HR = 'hr@yannis.demo'
const HOCS = 'hocs.lagos@yannis.demo'
const FIN = 'finance@yannis.demo'
const LAGOS = '00000000-0000-0000-0000-000000000001'
const MONTH = '2026-11-01'
const OTHER_DEPTS = ['Marketing', 'Logistics', 'HR', 'Operations', 'Finance', 'Support']
const vis = (loc) => loc.filter({ visible: true }).first()

async function reset() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to touch ${db}`)
    const ids = (await sql`SELECT id FROM payroll_batches WHERE period_month = ${MONTH} AND department = 'CS'
      AND (branch_id = ${LAGOS} OR ${LAGOS} = ANY(scope_branch_ids))`).map((r) => r.id)
    if (ids.length) {
      // gl_entries is append-only (trigger). Demo reset only: lift triggers for this one delete.
      await sql.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`
        await tx`DELETE FROM gl_entries WHERE voucher_type = 'PAYROLL' AND voucher_id IN ${tx(ids)}`
      })
      await sql`DELETE FROM payout_records WHERE batch_id IN ${sql(ids)}`
      await sql`DELETE FROM payroll_batches WHERE id IN ${sql(ids)}`
    }
  } finally {
    await sql.end()
  }
}
async function open(s, email, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(email)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3500)
  if (phone) await clearPhonePrompts(page, 5000)
}
async function openBatch(s) {
  const { page } = s
  await s.click(vis(page.locator('main tr').filter({ has: page.getByText('Lagos Branch', { exact: true }) }).filter({ has: page.getByText('CS', { exact: true }) }).getByRole('link', { name: 'View' })), 400)
  await s.settle(4000)
}
const opt = (page, label) => vis(page.locator('[role=listbox] label').filter({ hasText: new RegExp(`^${label}$`) }))

export default {
  id: '55',
  series: 'HR and payroll',
  title: 'Running payroll',
  subtitle: 'Generate, check, approve, pay.',
  audience: 'HR, department heads and Finance',
  signedInAs: 'HR Manager, Head of CS, then Finance (demo accounts)',
  endText: 'Every month: HR generates, the department head checks and submits, HR approves, Finance pays.',
  next: '56 Contractors',

  parts: [
    {
      title: 'Generate',
      who: 'HR Manager',
      sub: 'Month, branch, department.',
      steps: ['Branch', 'Department', 'Month', 'Generate'],
      async run(s) {
        const { page } = s
        await reset()
        await open(s, HR, '/hr/payroll/generate')
        s.showtime()
        await s.caption('Generate payroll: one draft batch per branch and department', 3000)
        await s.caption('Step 1: the branch. Lagos here', 300)
        await s.click(page.locator('#payroll-gen-branch'), 500)
        await s.click(vis(page.getByText('Clear all', { exact: true })), 400)
        await s.click(opt(page, 'Lagos Branch'), 400)
        await page.keyboard.press('Escape')
        await s.caption('Step 2: the department. CS here', 300)
        await s.click(page.locator('#payroll-gen-department'), 500)
        for (const d of OTHER_DEPTS) await s.click(opt(page, d), 150)
        await page.keyboard.press('Escape')
        await s.caption('Step 3: the month', 300)
        await s.click(vis(page.locator('main button[aria-haspopup=listbox]', { hasText: /^December$/ })), 500)
        await s.click(vis(page.getByRole('option', { name: 'November', exact: true })), 400)
        await s.caption('Step 4: Generate. Pay comes from each pay role and the month’s deliveries', 300)
        await s.click(vis(page.getByRole('button', { name: 'Generate', exact: true })), 800)
        await s.click(vis(page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: 'Generate', exact: true })), 400)
        await s.settle(5000)
        await s.caption('A draft batch. The department head checks it next', 2800)
      },
    },
    {
      title: 'Check and submit',
      who: 'Head of CS',
      sub: 'Each person, then Submit to HR.',
      steps: ['Open', 'Check', 'Submit'],
      async run(s) {
        const { page } = s
        await open(s, HOCS, '/hr/payroll')
        s.showtime()
        await s.caption('Step 1: the Head of CS opens their team’s draft', 300)
        await openBatch(s)
        await s.moveTo(vis(page.locator('main').getByText('Total net', { exact: true })))
        await s.caption('Gross, PAYE and net for the team', 2600)
        await s.caption('Step 2: check each person: base, bonus, deductions', 300)
        await s.moveTo(vis(page.locator('main tr', { hasText: 'Funke Danjuma' })))
        await sleep(1500)
        await s.moveTo(vis(page.locator('main tr', { hasText: 'Yetunde Adeyemi' })))
        await s.caption('NGN 0 means no pay role yet. HR gives them one, video 54, then Re-generate', 3600)
        await s.moveTo(vis(page.getByRole('button', { name: 'Add-on', exact: true })))
        await s.caption('Add-on, Deduct Salary or Adjust change one person before it goes up', 3200)
        await s.caption('Step 3: Submit to HR', 300)
        await s.click(vis(page.getByRole('button', { name: 'Submit to HR', exact: true })), 800)
        await s.click(vis(page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: 'Submit to HR', exact: true })), 400)
        await s.settle(3500)
        await s.caption('Submitted. It is locked for the department now', 2600)
      },
    },
    {
      title: 'Approve',
      who: 'HR Manager',
      sub: 'Review, approve, send to Finance.',
      steps: ['Approve'],
      async run(s) {
        const { page } = s
        await open(s, HR, '/hr/payroll')
        s.showtime()
        await s.caption('HR sees it waiting for review', 2400)
        await openBatch(s)
        await s.caption('Step 1: Approve and send to Finance. Or Reject, with a reason', 300)
        await s.click(vis(page.getByRole('button', { name: 'Approve & send to Finance', exact: true })), 800)
        const dlg = page.getByRole('dialog').or(page.getByRole('alertdialog'))
        await s.type(vis(dlg.locator('textarea')), 'Checked against November deliveries', 25)
        await s.click(vis(dlg.getByRole('button', { name: 'Approve', exact: true })), 400)
        await s.settle(3500)
        await s.caption('Approved. Finance pays it next', 2400)
      },
    },
    {
      title: 'Pay',
      who: 'Finance Officer',
      sub: 'Pay it, then mark it paid.',
      steps: ['Mark Paid'],
      async run(s) {
        const { page } = s
        await open(s, FIN, '/hr/payroll')
        s.showtime()
        await s.caption('Finance pays the approved batch from the bank, then records it here', 3200)
        await openBatch(s)
        await s.caption('Step 1: Mark Paid, with the date the money went out', 300)
        await s.click(vis(page.getByRole('button', { name: 'Mark Paid', exact: true })), 800)
        const dlg = page.getByRole('alertdialog').or(page.getByRole('dialog'))
        await dlg.locator('input[name=disbursementDate]').fill('2026-11-28')
        await sleep(800)
        await s.click(vis(dlg.getByRole('button', { name: 'Mark Paid', exact: true })), 400)
        await s.settle(3500)
        await s.caption('Paid. Salaries and PAYE are posted to the ledger', 2800)
      },
    },
    {
      title: 'Payslips',
      who: 'HR Manager',
      sub: 'A PDF for each person.',
      steps: ['Payslips'],
      async run(s) {
        const { page } = s
        await open(s, HR, '/hr/payroll/payslips')
        s.showtime()
        await s.caption('Payslips: every paid line, with a PDF', 2800)
        await s.moveTo(vis(page.locator('main tr', { hasText: 'Funke Danjuma' })))
        await s.caption('Gross, then net after PAYE and deductions', 2800)
        await s.moveTo(vis(page.getByRole('button', { name: /Download all/ }).or(page.getByRole('link', { name: /Download all/ }))))
        await s.caption('Download one, or all of them at once', 2800)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Payroll on your phone',
      who: 'HR Manager',
      sub: 'See where each batch is.',
      steps: ['Payroll'],
      async run(s) {
        await open(s, HR, '/hr/payroll', { phone: true })
        s.showtime()
        await s.caption('Payroll on a phone: each batch and where it is', 3000)
        await s.scroll(400, 80, 40) // the phone recorder writes no frames while the screen is still
        await sleep(1500)
      },
    },
  ],
}
