// 54: Payroll setup (HR Manager).
// Part 1: a pay role for Lagos closers: category, PAYE, base salary, penalty per return, a
// performance bonus tier (individual delivery rate at least 60%: per delivered order), an
// orders bonus bracket, the sample preview, then Create pay role.
// Part 2: a PAYE tax band config (tax-free threshold, progressive bands, effective date).
// Part 3: assign the pay role to the Lagos closers.
// Demo figures only, not tax advice: the bands are an example of how to enter them.
// Each take resets: the demo pay role (unassigned, then removed) and the demo tax config.
// Found while building it (fixed on fix/closer-dashboard-call-history): the assign page showed
// "Total staff 0" and never paged, so staff past the first 50 could not get a pay role; payroll
// role pickers said "CS Closer" / "TPL Manager".
// Mock data only.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const HR = 'hr@yannis.demo'
const ROLE = 'Sales Closer, Lagos (demo)'
const TAX = 'PAYE 2026 (demo)'
const ASSIGN = ['Funke Danjuma', 'Tobi Ogunleye', 'Gbenga Afolabi', 'Adaeze Ibe']
const vis = (loc) => loc.filter({ visible: true }).first()

async function reset() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to touch ${db}`)
    const roles = await sql`SELECT id, commission_plan_id FROM payroll_pay_roles WHERE name = ${ROLE}`
    const ids = roles.map((r) => r.id)
    if (ids.length) {
      const plans = (await sql`SELECT id FROM commission_plans WHERE pay_role_id IN ${sql(ids)}`).map((r) => r.id)
      for (const r of roles) if (r.commission_plan_id) plans.push(r.commission_plan_id)
      await sql`UPDATE users SET pay_role_id = NULL WHERE pay_role_id IN ${sql(ids)}`
      await sql`UPDATE payroll_pay_roles SET commission_plan_id = NULL WHERE id IN ${sql(ids)}`
      if (plans.length) {
        await sql`UPDATE users SET commission_plan_id = NULL WHERE commission_plan_id IN ${sql(plans)}`
        await sql`DELETE FROM commission_plans WHERE id IN ${sql(plans)}`
      }
      await sql`DELETE FROM payroll_pay_roles WHERE id IN ${sql(ids)}`
    }
    await sql`DELETE FROM payroll_tax_band_configs WHERE label = ${TAX}`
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
async function pickIn(s, trigger, option) {
  await trigger.evaluate((e) => e.scrollIntoView({ block: 'center', behavior: 'smooth' }))
  await sleep(500)
  await s.click(trigger, 500)
  await s.click(vis(s.page.getByRole('option', { name: option, exact: true })), 400)
}

export default {
  id: '54',
  series: 'HR and payroll',
  title: 'Payroll setup',
  subtitle: 'Pay roles, bonuses and tax bands, set once.',
  audience: 'HR and Finance',
  signedInAs: 'HR Manager (demo account)',
  endText: 'Set up pay roles and tax bands before the first payroll. Every staff member needs a pay role.',
  next: '55 Running payroll',

  parts: [
    {
      title: 'A pay role',
      who: 'HR Manager',
      sub: 'Base pay, bonus tiers, preview.',
      steps: ['Role details', 'Base pay', 'Bonus tier', 'Create'],
      async run(s) {
        const { page } = s
        await reset()
        await open(s, '/hr/payroll/config/roles')
        s.showtime()
        await s.caption('Payroll config: pay roles say how each kind of staff is paid', 3000)
        await s.caption('Step 1: Actions, then Pay Role', 300)
        await s.click(vis(page.locator('main button', { hasText: 'Actions' })), 700)
        await s.click(vis(page.getByRole('link', { name: 'Pay Role', exact: true })), 400)
        await s.settle(3500)
        await s.type(page.locator('main input#name'), ROLE, 30)
        await pickIn(s, page.locator('main button#category'), 'Sales Closer')
        await s.moveTo(page.locator('main button#tax'))
        await s.caption('PAYE comes off their pay. Choose None for staff who are not taxed here', 3200)
        await s.caption('Step 2: base salary, and a penalty for each returned order', 300)
        await s.type(page.locator('main input#flatBaseSalary'), '80000', 60)
        await s.type(page.locator('main input#penaltyPerReturn'), '500', 80)
        await s.caption('Step 3: a bonus tier. At least 60% delivered, paid per delivered order', 300)
        await s.click(vis(page.getByRole('button', { name: 'Add tier' }).nth(1)), 800)
        await s.type(vis(page.locator('main input[type=number]')), '60', 80)
        await pickIn(s, vis(page.locator('main button[aria-haspopup=listbox]', { hasText: /^Flat$/ })), 'Per order')
        await s.type(vis(page.locator('main input[aria-label="Amount"]')), '300', 80)
        await s.click(vis(page.getByRole('button', { name: 'Add bracket' })), 600)
        await s.type(page.locator('main input[aria-label="Orders at least"]'), '200', 80)
        await s.type(page.locator('main input[aria-label="Amount"]').last(), '10000', 60)
        await s.caption('And a bonus for 200 orders or more in the month', 2600)
        const dr = page.locator('main input#sample-individual-dr-\\%')
        if (await dr.count()) {
          await dr.fill('')
          await s.type(dr, '65', 80)
        }
        await s.moveTo(vis(page.locator('main').getByText('Sample preview', { exact: true })))
        await s.caption('The sample preview shows what someone would earn. Check it before saving', 3400)
        await s.caption('Step 4: Create pay role', 300)
        await s.click(vis(page.getByRole('button', { name: 'Create pay role', exact: true })), 400)
        await s.settle(3500)
        await s.caption('Created', 1800)
      },
    },
    {
      title: 'Tax bands',
      who: 'HR Manager',
      sub: 'PAYE, once a year.',
      steps: ['Threshold', 'Bands', 'Save'],
      async run(s) {
        const { page } = s
        await open(s, '/hr/payroll/config/roles?tab=tax')
        s.showtime()
        await s.caption('Tax bands: how PAYE is worked out. Set them when the rules change', 3200)
        await s.click(vis(page.locator('main button', { hasText: 'Actions' })), 700)
        await s.click(vis(page.getByText('+ Tax band', { exact: true })), 1200)
        const dlg = page.getByRole('dialog')
        const put = async (loc, v, d = 40) => {
          await loc.fill('')
          await s.type(loc, v, d)
        }
        await put(dlg.locator('input#label'), TAX, 30)
        await s.caption('Step 1: the tax-free amount a year', 300)
        await put(dlg.locator('input[name=taxFreeThreshold]'), '800000', 60)
        await s.caption('Step 2: each band and its rate. Demo figures here', 300)
        const bands = [['800000', '3000000', '15'], ['3000000', '12000000', '18'], ['12000000', '', '21']]
        for (let i = 0; i < bands.length; i++) {
          if (i > 0) await s.click(vis(dlg.getByText('+ Add band', { exact: true })), 400)
          // Each band row reuses the same input ids, so pick them by position.
          await put(dlg.locator('input[id="from-(₦)"]').nth(i), bands[i][0], 30)
          if (bands[i][1]) await put(dlg.locator('input[id="to-(₦,-optional)"]').nth(i), bands[i][1], 30)
          await put(dlg.locator('input[id="rate-%"]').nth(i), bands[i][2], 60)
        }
        await s.moveTo(vis(dlg.getByText('Reliefs', { exact: true })))
        await s.caption('Rent relief and pension come off before tax', 2800)
        await s.caption('Step 3: the date it starts, then Save config', 300)
        await dlg.locator('input[name=effectiveFrom]').fill('2026-01-01')
        await s.click(vis(dlg.getByRole('button', { name: 'Save config', exact: true })), 400)
        await s.settle(3000)
        await s.caption('Saved. Payroll uses the config in force for each month', 2800)
      },
    },
    {
      title: 'Assign the pay role',
      who: 'HR Manager',
      sub: 'Tick the staff, assign.',
      steps: ['Assign'],
      async run(s) {
        const { page } = s
        await open(s, '/hr/payroll/config/roles')
        s.showtime()
        await s.caption('Step 1: open the pay role, then assign it to staff', 300)
        await s.click(vis(page.locator('main tr', { hasText: ROLE }).getByText('View', { exact: true })), 400)
        await s.settle(3500)
        await s.click(vis(page.locator('main').getByText('Manage assignment', { exact: true })), 400)
        await s.settle(3500)
        for (const name of ASSIGN) await s.click(page.locator('main tr', { hasText: name }).locator('input[type=checkbox]'), 300)
        await s.moveTo(vis(page.locator('main').getByText('New to assign', { exact: true })))
        await s.caption('Tick each person. The count shows how many are new', 2800)
        await s.click(vis(page.getByRole('button', { name: /^Assign/ })), 400)
        const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog'))
        if (await confirm.isVisible().catch(() => false)) await s.click(vis(confirm.getByRole('button', { name: /Assign|Confirm/ })), 400)
        await s.settle(3000)
        await s.caption('Assigned. Their pay now follows this role', 2600)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Pay roles on your phone',
      who: 'HR Manager',
      sub: 'Check any role.',
      steps: ['Pay roles'],
      async run(s) {
        await open(s, '/hr/payroll/config/roles', { phone: true })
        s.showtime()
        await s.caption('Pay roles on a phone: check any role and who is on it', 3000)
        await s.scroll(300, 80, 40) // the phone recorder writes no frames while the screen is still
        await sleep(1500)
      },
    },
  ],
}
