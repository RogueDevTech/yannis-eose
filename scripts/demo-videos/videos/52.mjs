// 52: Staff onboarding documents (a Sales Closer, then the HR Manager).
// Part 1: the Closer opens Your onboarding (profile menu), fills the details HR needs (gender,
// date of birth, state, address, proof of address), the payout bank account, then submits.
// Part 2: HR opens Staff onboarding documents, finds the submitted record, checks it and approves.
// Uses closer.lagos4 (no other video does); each take resets that person's onboarding and payout
// account. Found while building it (fixed on fix/closer-dashboard-call-history): the onboarding
// form showed a "Save filters" button although it has no filters.
// Mock data only: made-up address, demo account number, demo proof of address image.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const STAFF = 'closer.lagos4@yannis.demo'
const HR = 'hr@yannis.demo'
const PROOF = fileURLToPath(new URL('../assets/demo-receipt.png', import.meta.url))
const vis = (loc) => loc.filter({ visible: true }).first()

async function reset() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to touch ${db}`)
    const [u] = await sql`SELECT id FROM users WHERE email = ${STAFF}`
    await sql`DELETE FROM staff_onboarding WHERE user_id = ${u.id}`
    await sql`UPDATE users SET payout_bank_name = NULL, payout_bank_code = NULL, payout_account_name = NULL,
      payout_account_number = NULL WHERE id = ${u.id}`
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
const field = (page, label) => page.locator('main').locator(`xpath=.//label[normalize-space(.)="${label}"]/..`).first()
async function pick(s, label, option, search, trigger) {
  const { page } = s
  await s.click(vis(trigger ?? field(page, label).locator('button[aria-haspopup=listbox]')), 600)
  if (search) await s.type(vis(page.locator('[role=combobox]')), search, 40)
  await s.click(vis(typeof option === 'string' ? page.getByRole('option', { name: option, exact: true }) : page.getByRole('option').filter({ hasText: option.code })), 500)
}

export default {
  id: '52',
  series: 'HR and payroll',
  title: 'Staff onboarding documents',
  subtitle: 'New staff send their details; HR checks and approves.',
  audience: 'All new staff, and HR',
  signedInAs: 'Sales Closer, then HR Manager (demo accounts)',
  endText: 'New staff: fill in Your onboarding in your first week. HR: approve it, or ask for changes.',
  next: '53 Attendance setup and reports',

  parts: [
    {
      title: 'Send your details',
      who: 'Sales Closer',
      sub: 'Details, documents, bank, submit.',
      steps: ['Your details', 'Documents', 'Bank account', 'Submit'],
      async run(s) {
        const { page } = s
        await reset()
        await open(s, STAFF, '/admin/onboarding')
        s.showtime()
        await s.caption('Your onboarding: open it from your profile menu', 2800)
        await s.caption('Step 1: the details HR needs on file', 300)
        await pick(s, 'Gender', 'Female')
        await field(page, 'Date of birth').locator('input').fill('1998-04-12')
        await pick(s, 'Current state of residence', 'Lagos')
        await s.type(field(page, 'Residential address').locator('textarea, input').first(), '12 Demo Street, Ikeja, Lagos', 25)
        await s.caption('Step 2: documents. Proof of address first', 300)
        await page.locator('input[type=file]').first().setInputFiles(PROOF)
        await s.settle(2500)
        await s.moveTo(vis(page.locator('main').getByText('Identification & contracts')))
        await s.caption('Contract, ID, tax number, guarantors: add them now, or when HR asks', 3400)
        await s.caption('Step 3: the bank account your pay goes to', 300)
        await pick(s, 'Bank', { code: '000014' }, 'Access', page.locator('main button#onboarding-bank'))
        await s.type(vis(page.locator('main input[name=payoutAccountName]')), 'Demo Closer Four', 30)
        await s.type(vis(page.locator('main input[name=payoutAccountNumber]')), '0123456789', 60)
        await s.click(vis(page.getByRole('button', { name: 'Save draft', exact: true })), 400)
        await s.settle(3000)
        await s.caption('Saved. Step 4: Submit for HR review', 300)
        await s.click(vis(page.getByRole('button', { name: 'Submit for HR review', exact: true })), 600)
        const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog'))
        if (await confirm.isVisible().catch(() => false)) {
          await s.click(vis(confirm.getByRole('button', { name: /Submit/ })), 400)
        }
        await s.settle(3000)
        await s.caption('Submitted. HR is told, and you can still see what you sent', 3000)
      },
    },
    {
      title: 'Check and approve',
      who: 'HR Manager',
      sub: 'Find it, check it, approve.',
      steps: ['Submitted', 'Check', 'Approve'],
      async run(s) {
        const { page } = s
        await open(s, HR, '/hr/staff-onboarding-documents')
        s.showtime()
        await s.caption('Staff onboarding documents: where everyone is with theirs', 3000)
        await s.moveTo(vis(page.locator('main').getByText('Submitted', { exact: true })))
        await s.caption('Step 1: the submitted ones are waiting for you', 2800)
        const row = vis(page.locator('main tbody tr', { hasText: 'Submitted' }))
        await s.click(row.getByText('Open', { exact: true }), 400)
        await s.settle(3500)
        await s.caption('Step 2: check each document and the bank details', 300)
        await s.scroll(700, 80, 40)
        await sleep(1200)
        await s.caption('Something missing? Ask for changes, with a reason', 2800)
        await s.caption('Step 3: all good? Approve', 300)
        await s.click(vis(page.getByRole('button', { name: /^Approve/ })), 600)
        const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog'))
        if (await confirm.isVisible().catch(() => false)) {
          await s.click(vis(confirm.getByRole('button', { name: /Approve/ })), 400)
        }
        await s.settle(3000)
        await s.caption('Approved and locked. Their pay is set up in payroll, video 54', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Onboarding on your phone',
      who: 'Sales Closer',
      sub: 'Fill it in from anywhere.',
      steps: ['Your onboarding'],
      async run(s) {
        await open(s, STAFF, '/admin/onboarding', { phone: true })
        s.showtime()
        await s.caption('Your onboarding on a phone: take photos of your documents and upload them', 3400)
        await s.scroll(900, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
