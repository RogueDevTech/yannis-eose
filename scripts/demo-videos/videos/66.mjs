// 66: Notifications and broadcasts (Super Admin).
// Part 1: Broadcast push: a message to a whole role, with a preview.
// Part 2: Automations: a reminder that goes out by itself, on a schedule.
// Part 3: Delivery log: what was sent, and whether it arrived.
// Each take removes the demo automation rule first. The demo has no push keys, so nothing
// reaches a real device. Mock data only.
// Found while building it (fixed on fix/closer-dashboard-call-history): editing an automation
// always reset its schedule to "Every day at 09:00"; "Specific user" needed a raw user ID; the
// list showed "cron: 0 9 * * 1-5"; the broadcast result spoke of "Web Push" and "VAPID keys".
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const ADMIN = 'admin@demo.yannis'
const RULE = 'Morning reminder for closers'
const vis = (loc) => loc.filter({ visible: true }).first()

async function reset() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to touch ${db}`)
    await sql`DELETE FROM push_automation_rules WHERE name = ${RULE}`
  } finally {
    await sql.end()
  }
}
async function open(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(ADMIN)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3500)
  if (phone) await clearPhonePrompts(page, 5000)
}
/** Pick an option in a FormSelect: open it by its placeholder, click the option.
 *  Scroll the select up first: inside the dialog its list would open below the screen. */
async function choose(s, scope, label) {
  const trigger = vis(scope.getByText('Select a role…', { exact: true }))
  await trigger.evaluate((e) => e.scrollIntoView({ block: 'center' }))
  await sleep(400)
  await s.click(trigger, 700)
  const opt = s.page.getByRole('option', { name: label, exact: true }).or(s.page.getByText(label, { exact: true })).filter({ visible: true }).last()
  await opt.scrollIntoViewIfNeeded()
  await sleep(400)
  await s.moveTo(opt).catch(() => {})
  await opt.click({ force: true })
  await sleep(500)
}

export default {
  id: '66',
  series: 'Leadership and admin',
  title: 'Notifications and broadcasts',
  subtitle: 'Messages to staff phones, by hand or on a schedule.',
  audience: 'Admins',
  signedInAs: 'Super Admin (demo account)',
  endText: 'Broadcast for one-off news, Automations for reminders, and the Delivery log to check they arrived.',

  parts: [
    {
      title: 'Broadcast',
      who: 'Admin',
      sub: 'One message to many people.',
      steps: ['Who', 'Message', 'Send'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/notifications?tab=broadcast')
        s.showtime()
        await s.caption('Notifications, then Broadcast push: a message straight to staff phones', 3200)
        await s.caption('Step 1: who gets it. Everyone, one role, or one person', 300)
        await s.click(vis(page.locator('main').getByText('By role', { exact: true })), 600)
        await choose(s, page.locator('main'), 'Sales Closer')
        await s.caption('Step 2: a short title and message', 300)
        await s.type(vis(page.locator('main input[name=title]')), 'Team meeting at 4pm', 40)
        await s.type(vis(page.locator('main textarea[name=body]')), 'All closers: 15 minutes in the CS room. Bring your callback list.', 25)
        await s.moveTo(vis(page.locator('main').getByText('Preview', { exact: true })))
        await s.caption('The preview shows how it looks on a phone', 2800)
        await s.caption('Step 3: Send push', 300)
        await s.click(vis(page.getByRole('button', { name: 'Send push' })), 400)
        await s.settle(2500)
        await s.caption('It says how many people it went to, and how many devices got it', 3200)
        await s.caption('Only phones with notifications turned on get it. The demo has none', 3000)
      },
    },
    {
      title: 'Automations',
      who: 'Admin',
      sub: 'Reminders that send themselves.',
      steps: ['New rule', 'When', 'Who and what', 'Save'],
      async run(s) {
        const { page } = s
        await reset()
        await open(s, '/admin/notifications?tab=automations')
        s.showtime()
        await s.caption('Automations: messages that go out by themselves', 2800)
        await s.caption('Step 1: New rule', 300)
        await s.click(vis(page.locator('main').getByText('New rule', { exact: true })), 900)
        const dlg = vis(page.locator('form', { has: page.locator('[name=titleTemplate]') }))
        await s.type(dlg.locator('input[name=name]'), RULE, 30)
        await s.caption('Step 2: when. On a schedule, or when something happens', 300)
        await s.click(vis(dlg.getByText('Every weekday at…', { exact: true })), 600)
        await s.caption('Every weekday at 9 in the morning', 2400)
        await s.caption('Step 3: who gets it, and what it says', 300)
        await s.click(vis(dlg.getByText('By role', { exact: true })), 600)
        await choose(s, dlg, 'Sales Closer')
        await s.type(dlg.locator('[name=titleTemplate]'), 'Good morning, {{user_name}}', 35)
        await s.type(dlg.locator('[name=bodyTemplate]'), 'Start with your callbacks, then new orders.', 25)
        await s.caption('Words in curly brackets fill in for each person, like their name', 3000)
        await s.caption('Step 4: Save rule', 300)
        await s.click(vis(dlg.getByRole('button', { name: 'Save rule' })), 400)
        await s.settle(2500)
        await s.moveTo(vis(page.locator('main').getByText(RULE)))
        await s.caption('Saved: every weekday at 09:00, to every Sales Closer', 3000)
      },
    },
    {
      title: 'Delivery log',
      who: 'Admin',
      sub: 'What was sent, and what arrived.',
      steps: ['Delivery log'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/notifications?tab=log')
        s.showtime()
        await s.caption('Delivery log: every push, who it went to, and whether it arrived', 3200)
        await s.moveTo(vis(page.locator('main').getByText('Failed', { exact: true })))
        await s.caption('Filter by Sent, Failed, Shown or Clicked to check a message landed', 3200)
        await s.caption('Log entries are kept for 30 days', 2400)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Notifications on your phone',
      who: 'Admin',
      sub: 'Send from anywhere.',
      steps: ['Broadcast'],
      async run(s) {
        await open(s, '/admin/notifications?tab=broadcast', { phone: true })
        s.showtime()
        await s.caption('Broadcast from a phone: pick who, write it, send', 3000)
        await s.scroll(500, 80, 40) // the phone recorder writes no frames while the screen is still
        await sleep(1500)
      },
    },
  ],
}
