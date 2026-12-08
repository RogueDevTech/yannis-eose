// 61: Companies, branches and countries (Super Admin).
// Part 1: Company groups: branches grouped into companies; data never crosses a company.
// Part 2: Branches: each branch and its teams.
// Part 3: Countries and currencies: set an FX rate so other currencies count in naira.
// (Switching company, branch and country in the header is video 03.)
// Each take resets the Ghana FX rate to "Not set" (its demo state). Mock rate only.
// Found while building it (fixed on fix/closer-dashboard-call-history): the company page counted a
// person once per branch (58 members vs 51 on the list); the currencies page was titled
// "Multi Country", used an unknown colour class and small buttons instead of table actions.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const ADMIN = 'admin@demo.yannis'
const vis = (loc) => loc.filter({ visible: true }).first()

async function resetFx() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to touch ${db}`)
    await sql`UPDATE currencies SET fx_rate_to_base = NULL, fx_rate_updated_at = NULL, fx_rate_updated_by = NULL WHERE code = 'GHS'`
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

export default {
  id: '61',
  series: 'Leadership and admin',
  title: 'Companies, branches and countries',
  subtitle: 'How the business is set up, and how money from other countries is counted.',
  audience: 'Admins',
  signedInAs: 'Super Admin (demo account)',
  endText: 'Companies keep their data apart, branches hold the teams, and an FX rate lets every country count in naira.',
  next: '62 Order routing rules',

  parts: [
    {
      title: 'Companies',
      who: 'Admin',
      sub: 'Branches grouped into companies.',
      steps: ['Company groups', 'One company'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/settings/branch-groups')
        s.showtime()
        await s.caption('Settings, then Company groups. Here, two companies: Yannis Marketing and 2B21', 3400)
        await s.caption('Orders, products and staff never cross from one company to another', 3200)
        await s.caption('Open a company', 300)
        await s.click(vis(page.getByRole('link', { name: 'View Yannis Marketing', exact: true })), 400)
        await s.settle(3500)
        await s.moveTo(vis(page.locator('main').getByText('Members', { exact: true })))
        await s.caption('Its branches, its people and its products', 2800)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('Each branch, with how many people work in it', 2800)
      },
    },
    {
      title: 'Branches',
      who: 'Admin',
      sub: 'Each branch and its teams.',
      steps: ['Branches', 'Teams'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/branches')
        s.showtime()
        await s.caption('Branches: one for each office or country', 3000)
        await s.caption('Open a branch. Here, Lagos', 300)
        await s.click(vis(page.getByRole('link', { name: 'View Lagos Branch', exact: true })), 400)
        await s.settle(3500)
        await s.moveTo(vis(page.locator('main').getByText('Customer support', { exact: true })))
        await s.caption('Its teams: customer support and marketing, with members and supervisors', 3200)
        await s.caption('People are added to a branch from Users, video 51', 2600)
      },
    },
    {
      title: 'Countries and currencies',
      who: 'Admin',
      sub: 'Each country, its currency and FX rate.',
      steps: ['Currencies', 'FX rate', 'Save'],
      async run(s) {
        const { page } = s
        await resetFx()
        await open(s, '/admin/settings/currencies')
        s.showtime()
        await s.caption('Countries and currencies: each country sells in its own currency', 3000)
        await s.moveTo(vis(page.locator('main tr', { hasText: 'Kenya' })))
        await s.caption('The FX rate turns it into naira, so the dashboards can add countries together', 3400)
        await s.caption('Without a rate, that country is left out of naira totals and shown apart', 3200)
        await s.caption('Step 1: FX rate, for Ghana', 300)
        await s.click(vis(page.locator('main tr', { hasText: 'Ghana' }).getByRole('button', { name: 'FX rate' })), 800)
        const dlg = vis(page.getByRole('dialog'))
        await s.caption('Step 2: how many naira is one cedi? A demo rate here', 300)
        await s.type(dlg.locator('input[name=fxRate]'), '95', 120)
        await s.caption('Step 3: Save rate', 300)
        await s.click(vis(dlg.getByRole('button', { name: 'Save rate' })), 400)
        await s.settle(2500)
        await s.moveTo(vis(page.locator('main tr', { hasText: 'Ghana' })))
        await s.caption('Set. Update it when the rate moves: totals use the current rate', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Branches on your phone',
      who: 'Admin',
      sub: 'Every branch, anywhere.',
      steps: ['Branches'],
      async run(s) {
        await open(s, '/admin/branches', { phone: true })
        s.showtime()
        await s.caption('Branches on a phone: tap one to see its teams', 3000)
        await s.scroll(500, 80, 40) // the phone recorder writes no frames while the screen is still
        await sleep(1500)
      },
    },
  ],
}
