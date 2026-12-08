// 53: Attendance setup and reports (HR Manager).
// Part 1: Attendance rules: work days, strict rules (lock past days, auto-absent after the cutoff),
// staff excluded from attendance. Shown, not changed.
// Part 2: mark the day: select a branch, Bulk mark Present, then one person Sick leave with a remark.
// Part 3: the day's report, then one person's record (View).
// Each take resets today's Lagos attendance. Found while building it (fixed on
// fix/closer-dashboard-call-history): role badges said "CS Closer" and "TPL Manager"; the
// exclusions list offered Super Admin and Admin (never tracked), so its counts disagreed with the grid.
// Mock data only.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const HR = 'hr@yannis.demo'
const SICK = 'Funke Danjuma'
const vis = (loc) => loc.filter({ visible: true }).first()

async function reset() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to touch ${db}`)
    await sql`DELETE FROM attendance_records WHERE attendance_date = (now() AT TIME ZONE 'Africa/Lagos')::date
      AND staff_id IN (SELECT ub.user_id FROM user_branches ub JOIN branches b ON b.id = ub.branch_id WHERE b.name = 'Lagos Branch')`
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
const groupRow = (page, name) => page.locator('main tr', { hasText: name }).filter({ has: page.getByText(/^(Expand|Collapse)$/) })

export default {
  id: '53',
  series: 'HR and payroll',
  title: 'Attendance setup and reports',
  subtitle: 'Set the rules, mark the day, read the report.',
  audience: 'HR, Branch Admins and team heads',
  signedInAs: 'HR Manager (demo account)',
  endText: 'Mark attendance every work day. Unmarked days count against pay once the cutoff passes.',
  next: '54 Payroll setup',

  parts: [
    {
      title: 'The rules',
      who: 'HR Manager',
      sub: 'Work days, strict rules, who is excluded.',
      steps: ['Work days', 'Strict rules', 'Excluded staff'],
      async run(s) {
        const { page } = s
        await reset()
        await open(s, '/hr/attendance')
        s.showtime()
        await s.caption('Attendance: every tracked staff member, by branch', 2800)
        await s.caption('Step 1: Configure sets the rules', 300)
        await s.click(vis(page.locator('main').getByRole('link', { name: 'Configure' }).or(page.locator('main').getByRole('button', { name: 'Configure' }))), 400)
        await s.settle(3000)
        await s.moveTo(vis(page.locator('main').getByText('Work days', { exact: true })))
        await s.caption('Work days: other days are not counted', 2600)
        await s.moveTo(vis(page.locator('main').getByText('Strict rules', { exact: true })))
        await s.caption('Step 2: lock past days, and mark anyone not marked by the cutoff Absent', 3400)
        await s.moveTo(vis(page.locator('main').getByText('Excluded staff', { exact: true })))
        await s.caption('Step 3: staff who do not mark attendance at all. Tick them here', 3200)
      },
    },
    {
      title: 'Mark the day',
      who: 'HR Manager',
      sub: 'A whole branch at once, then one person.',
      steps: ['Select', 'Bulk mark', 'One person'],
      async run(s) {
        const { page } = s
        await open(s, '/hr/attendance')
        s.showtime()
        await s.caption('Step 1: open a branch and tick everyone in it', 300)
        await s.click(groupRow(page, 'Lagos Branch').getByText('Expand', { exact: true }), 1000)
        await s.click(groupRow(page, 'Lagos Branch').locator('input[type=checkbox]'), 800)
        await s.caption('Step 2: Bulk mark them Present', 300)
        await s.click(vis(page.getByRole('button', { name: 'Bulk mark', exact: true })), 1000)
        const dlg = page.getByRole('dialog')
        await s.click(vis(dlg.getByRole('button', { name: /^Present/ }).or(dlg.getByText('Present', { exact: true }))), 500)
        await s.click(vis(dlg.getByRole('button', { name: /^(Save|Mark|Apply)/ })), 400)
        await s.settle(3000)
        await s.caption('Step 3: someone is off sick. Tap their day', 300)
        const cell = page.locator('main tr', { hasText: SICK }).locator(`button[title^="${SICK},"]`)
        await s.click(vis(cell), 900)
        await s.click(vis(page.getByRole('dialog').getByText('Sick leave', { exact: true })), 400)
        await s.type(vis(page.getByRole('dialog').locator('input[placeholder="e.g. approved leave"]')), 'Doctor’s note sent', 30)
        await s.click(vis(page.getByRole('dialog').getByRole('button', { name: 'Save', exact: true })), 400)
        await s.settle(2500)
        await s.caption('Each colour is a status. A remark explains it', 2800)
      },
    },
    {
      title: 'The report',
      who: 'HR Manager',
      sub: 'The day at a glance, then one person.',
      steps: ['Report', 'One person'],
      async run(s) {
        const { page } = s
        await open(s, '/hr/attendance/report')
        s.showtime()
        await s.moveTo(vis(page.locator('main').getByText('Present', { exact: true })))
        await s.caption('The report: present, absent, off duty, sick and not marked, for any day', 3200)
        await s.moveTo(vis(page.locator('main').getByText('By branch', { exact: true })))
        await s.caption('Then each branch, and each person', 2600)
        await s.caption('Step 2: one person’s record', 300)
        await s.goto('/hr/attendance')
        await s.settle(3000)
        await s.click(groupRow(page, 'Lagos Branch').getByText('Expand', { exact: true }), 800)
        await s.click(vis(page.locator('main tr', { hasText: SICK }).getByRole('link', { name: 'View' })), 400)
        await s.settle(3500)
        await s.caption('Their month: every day, its status and remark', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Attendance on your phone',
      who: 'HR Manager',
      sub: 'Mark from anywhere.',
      steps: ['Attendance'],
      async run(s) {
        await open(s, '/hr/attendance', { phone: true })
        s.showtime()
        await s.caption('Attendance on a phone: open a branch and tap each day to mark it', 3200)
        await s.scroll(400, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
