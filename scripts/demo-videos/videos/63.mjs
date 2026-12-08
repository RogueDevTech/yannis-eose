// 63: Duplicate rules (Super Admin).
// Part 1: the rules, section by section. All are off by default, per company.
// Part 2: turning one on shows its options; Reset to defaults puts everything back. Nothing is saved.
// Read-only: the take never presses Save, so the demo company keeps its rules (all off).
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const ADMIN = 'admin@demo.yannis'
const vis = (loc) => loc.filter({ visible: true }).first()
const section = (page, title) => vis(page.locator('main h2').filter({ hasText: new RegExp(`^${title}$`) }))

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
async function toSection(s, title) {
  const h = section(s.page, title)
  await h.evaluate((e) => window.scrollTo({ top: e.getBoundingClientRect().top + window.scrollY - 120, behavior: 'smooth' }))
  await sleep(900)
  await s.moveTo(h)
}

export default {
  id: '63',
  series: 'Leadership and admin',
  title: 'Duplicate rules',
  subtitle: 'How repeat orders from the same customer are handled.',
  audience: 'Admins',
  signedInAs: 'Super Admin (demo account)',
  endText: 'Every rule starts off. Turn one on only when the company decides to, and check its effect the next day.',
  next: '64 Roles and permissions',

  parts: [
    {
      title: 'The rules',
      who: 'Admin',
      sub: 'Set per company, all off to start.',
      steps: ['Order form', 'Cleanup', 'Carts', 'Delivery'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/settings/duplicate-rules')
        s.showtime()
        await s.caption('Settings, then Duplicate rules. They are set for each company', 3000)
        await s.caption('Every rule starts off: a customer who orders twice gets two orders', 3200)
        await s.caption('Always on, whatever the settings: a double tap on submit makes one order, not two', 3400)
        await toSection(s, 'Order form')
        await s.caption('Order form: what happens when the same phone orders the same product again', 3200)
        await toSection(s, 'Background cleanup')
        await s.caption('Background cleanup: every 2 hours, early copies are removed and confirmed ones only flagged', 3600)
        await toSection(s, 'Cart pipeline')
        await s.caption('Cart pipeline: stop pulling a cart when that customer already ordered', 3000)
        await toSection(s, 'Delivery and graduation')
        await s.caption('Delivery: stop the same order being delivered twice', 2800)
      },
    },
    {
      title: 'Turning a rule on',
      who: 'Admin',
      sub: 'Options, Save, or Reset to defaults.',
      steps: ['Turn on', 'Window', 'Save or reset'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/settings/duplicate-rules')
        s.showtime()
        await toSection(s, 'Cart pipeline')
        await s.caption('Step 1: turn a rule on. Here, Skip carts that already ordered', 300)
        await s.click(vis(page.getByRole('switch', { name: 'Skip carts that already ordered' })), 800)
        await s.settle(1200)
        await s.moveTo(vis(page.locator('main').getByText(/^Window \(days\)/)))
        await s.caption('Step 2: the window: how far back to look for the earlier order', 3200)
        await s.moveTo(vis(page.getByRole('button', { name: /^Save \(\d+\)/ })))
        await s.caption('Step 3: Save shows how many rules changed. It asks you to confirm first', 3200)
        await s.caption('It takes effect within a minute, on the order form too', 2800)
        await s.caption('Not sure? Reset to defaults turns them all back off', 300)
        await s.click(vis(page.getByRole('button', { name: 'Reset to defaults' })), 400)
        await s.settle(1200)
        await s.caption('Back to the start. Nothing was saved', 2600)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Duplicate rules on your phone',
      who: 'Admin',
      sub: 'Check the rules anywhere.',
      steps: ['Rules'],
      async run(s) {
        await open(s, '/admin/settings/duplicate-rules', { phone: true })
        s.showtime()
        await s.caption('Duplicate rules on a phone: each section, one under another', 3000)
        await s.scroll(600, 80, 40) // the phone recorder writes no frames while the screen is still
        await sleep(1500)
      },
    },
  ],
}
