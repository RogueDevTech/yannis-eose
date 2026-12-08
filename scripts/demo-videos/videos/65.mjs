// 65: Audit log (Super Admin).
// Part 1: the Audit Trail: every change, who made it and when; open one to see the record.
// Part 2: narrow it down: one kind of record (here, Orders) and the dates.
// Read-only: nothing to reset. Mock data only.
// Found while building it (fixed on fix/closer-dashboard-call-history): the record detail showed
// "Valid From" (the record's creation time, which never moves) as if it were the change time; the
// sales-form note talked about "the Cloudflare Edge" and a "reserved actor ID"; Title Case filters.
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const ADMIN = 'admin@demo.yannis'
const vis = (loc) => loc.filter({ visible: true }).first()

async function open(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(ADMIN)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(4000)
  // Names (not ids) load a moment after the list.
  // Wait until no row shows a cut-off id ("01a24fc4…") instead of a name.
  await s.page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('main tbody tr')]
    return rows.length > 0 && !rows.some((r) => /[0-9a-f]{8}…/.test(r.textContent || ''))
  }, null, { timeout: 45000 }).catch(() => {})
  await sleep(800)
  if (phone) await clearPhonePrompts(page, 5000)
}

export default {
  id: '65',
  series: 'Leadership and admin',
  title: 'Audit log',
  subtitle: 'Who did what, and when.',
  audience: 'Admins and auditors',
  signedInAs: 'Super Admin (demo account)',
  endText: 'Every change in the app is kept, with a name and a time. Nothing can be edited or deleted from it.',
  next: '66 Notifications and broadcasts',

  parts: [
    {
      title: 'The Audit Trail',
      who: 'Admin',
      sub: 'Every change, with a name and a time.',
      steps: ['The list', 'One change'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/analytics/audit')
        s.showtime()
        await s.caption('Analytics, then Audit Trail: every change anyone made, newest first', 3200)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('When it happened, what changed, and who did it', 3000)
        await s.caption('Open one with View', 300)
        await s.click(vis(page.locator('main tbody tr').first().getByRole('button', { name: 'View' })), 900)
        await s.settle(1500)
        const dlg = vis(page.getByRole('dialog'))
        await s.moveTo(vis(dlg.getByText('Changed by', { exact: true })))
        await s.caption('Who changed it, when the record was created, and when this change was made', 3400)
        await s.moveTo(vis(dlg.locator('tbody tr').nth(2)))
        await s.caption('Below: every field of the record at that time', 2800)
        await page.keyboard.press('Escape')
        await sleep(600)
      },
    },
    {
      title: 'Find a change',
      who: 'Admin',
      sub: 'One kind of record, one person, some dates.',
      steps: ['Kind of record', 'Dates'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/analytics/audit')
        s.showtime()
        await s.caption('Step 1: Filters, then pick what kind of record. Here, Orders', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: /^Filters/ })), 700)
        await s.click(vis(page.getByText('All tables', { exact: true })), 700)
        await s.click(page.getByRole('option', { name: 'Orders', exact: true }).or(page.getByText('Orders', { exact: true })).filter({ visible: true }).last(), 500)
        await s.click(vis(page.getByRole('button', { name: 'Done', exact: true })), 400)
        await s.settle(3000)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('Only order changes now: statuses, assignments, edits', 3000)
        await s.caption('Pick a person in User to see only what they did', 2800)
        await s.caption('Step 2: the dates at the top narrow it to a day or a month', 2800)
        await s.caption('Each order also shows its own history in Order Activity, video 57', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'The audit log on your phone',
      who: 'Admin',
      sub: 'Check a change anywhere.',
      steps: ['Audit Trail'],
      async run(s) {
        await open(s, '/admin/analytics/audit', { phone: true })
        s.showtime()
        await s.caption('The Audit Trail on a phone: tap a change to see it', 3000)
        await s.scroll(500, 80, 40) // the phone recorder writes no frames while the screen is still
        await sleep(1500)
      },
    },
  ],
}
