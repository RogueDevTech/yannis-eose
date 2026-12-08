// 44: Money in more than one currency (Super Admin; Finance reads the result).
// Part 1: Settings > Currencies: each country's money and its rate to the naira; set Kenya's rate.
// Part 2: Finance overview on All countries: totals in naira; the Awaiting info shows each
// country in its own money, converted at the current rate, and names a country with no rate (left
// out, never counted 1:1). Then the country switcher: Kenya only, totals in shillings.
// Before part 1 the Kenya rate is cleared so the take can set it. Demo rates, not market rates.
// Mock data only.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const ADMIN = 'admin@demo.yannis'
const vis = (loc) => loc.filter({ visible: true }).first()

async function clearKenyaRate() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to write to ${db}`)
    const [admin] = await sql`SELECT id FROM users WHERE email = ${ADMIN}`
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('yannis.current_user_id', ${admin.id}, true)`
      await tx`UPDATE currencies SET fx_rate_to_base = NULL, fx_rate_updated_at = NULL, fx_rate_updated_by = NULL
        WHERE code = 'KES'`
    })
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
  id: '44',
  series: 'Finance',
  title: 'Money in more than one currency',
  subtitle: 'Exchange rates, and how totals across countries are worked out.',
  audience: 'Admins and Finance',
  signedInAs: 'Super Admin (demo account)',
  endText: 'Keep every rate up to date. A country with no rate is left out of naira totals, never counted as naira.',
  next: '45 Chart of accounts and opening balances',

  parts: [
    {
      title: 'Set an exchange rate',
      who: 'Super Admin',
      sub: 'Settings, then Currencies.',
      steps: ['Currencies', 'FX rate', 'Save'],
      async run(s) {
        const { page } = s
        await clearKenyaRate()
        await open(s, '/admin/settings/currencies')
        s.showtime()
        await s.caption('Currencies: one for each country you sell in', 2800)
        await s.moveTo(vis(page.locator('main tbody tr', { hasText: 'Nigeria' })))
        await s.caption('The naira is the base. Every other country has a rate to the naira', 3000)
        const kenya = vis(page.locator('main tbody tr', { hasText: 'Kenya' }))
        await s.moveTo(kenya)
        await s.caption('Not set means its money cannot be added into naira totals yet', 3000)
        await s.caption('Step 1: FX rate', 300)
        await s.click(kenya.getByRole('button', { name: 'FX rate' }), 1200)
        await s.caption('Step 2: how many naira one shilling is worth today', 300)
        await s.type(page.getByRole('dialog').locator('input[name=fxRate]'), '11.5', 120)
        await s.caption('Step 3: Save rate', 300)
        await s.click(vis(page.getByRole('dialog').getByRole('button', { name: 'Save rate' })), 400)
        await s.settle(2500)
        await s.moveTo(kenya)
        await s.caption('Saved. Update it when the rate moves', 2800)
      },
    },
    {
      title: 'Totals across countries',
      who: 'Super Admin',
      sub: 'All countries in naira, or one country in its own money.',
      steps: ['How it is worked out', 'One country'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/finance/overview')
        s.showtime()
        await s.moveTo(vis(page.locator('header button', { hasText: 'All countries' })))
        await s.caption('All countries: the totals are in naira', 2800)
        await s.caption('Step 1: the info button shows how a total is made', 300)
        await s.click(vis(page.locator('main button[aria-label="View calculation breakdown"]')), 1500)
        await s.moveTo(vis(page.getByRole('dialog').getByText(/converted to/)))
        await s.caption('Other countries are converted to naira at the rate you set', 3200)
        await s.caption('A country with no rate is named and left out. Never counted as naira', 3400)
        await page.keyboard.press('Escape')
        await sleep(700)
        await s.caption('Step 2: to see one country, use the country switcher', 300)
        await s.click(vis(page.locator('header button', { hasText: 'All countries' })), 800)
        await s.click(vis(page.getByText('Kenya', { exact: true })), 500)
        await s.click(vis(page.getByRole('button', { name: 'Apply' })), 400)
        await s.settle(4000)
        await s.moveTo(vis(page.locator('main').getByText('Total delivered', { exact: true })))
        await s.caption('Kenya only: every total in shillings, nothing converted', 3200)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Rates on your phone',
      who: 'Super Admin',
      sub: 'Each country and its rate.',
      steps: ['Currencies'],
      async run(s) {
        await open(s, '/admin/settings/currencies', { phone: true })
        s.showtime()
        await s.caption('Currencies on a phone: each country and its rate to the naira', 3000)
        await s.scroll(500, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
