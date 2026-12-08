// 27: Ad spend and expenses (Media Buyer logs, Head of Marketing approves).
// Part 1: Expenses > Actions > Add Expense: type, date (yesterday: media buyers log the day just
// finished), amount; the page shows that day's orders and the CPA before you log. Part 2: the Head
// of Marketing sees it under Pending Ads and approves it; only approved spend counts in CPA/ROAS.
// Each take deletes the media buyer's pending lines and yesterday's lines first (one line per day). Needs seed-ad-spend.mjs.
// Mock data only.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const MB = 'mb.lagos3@yannis.demo'
const HOM = 'hom.lagos@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()
// Yesterday in Lagos, as the date input wants it (yyyy-mm-dd).
const yesterday = () => new Date(Date.now() + 3600000 - 86400000).toISOString().slice(0, 10)

async function clearPending() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to write to ${db}`)
    const [admin] = await sql`SELECT id FROM users WHERE email = 'admin@demo.yannis'`
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('yannis.current_user_id', ${admin.id}, true)`
      // One Ad Spend line per day: a day already logged opens as "Update expense". Clear the media
      // buyer's lines for yesterday and today (the form opens on today) so every take starts fresh.
      await tx`DELETE FROM ad_spend_logs a USING users u WHERE u.id = a.media_buyer_id AND u.email = ${MB}
        AND (a.status = 'PENDING' OR (a.spend_date AT TIME ZONE 'Africa/Lagos')::date >= ${yesterday()}::date)`
    })
  } finally {
    await sql.end()
  }
}
async function logSpend(s, amount, c = {}, { phone = false } = {}) {
  const { page } = s
  await clearPending()
  await s.signIn(MB)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto('/admin/marketing/expenses')
  await s.settle(3000)
  if (phone) await clearPhonePrompts(page, 5000)
  s.showtime()
  if (c.start) await c.start()
  await s.click(vis(page.locator('button', { hasText: 'Actions' })), 700)
  await s.click(vis(page.getByRole('link', { name: 'Add Expense' })), 400)
  await s.settle(2400)
  if (c.form) await c.form()
  await s.moveTo(page.getByLabel('Date'))
  await page.getByLabel('Date').fill(yesterday())
  await s.settle(1400)
  await s.type(page.getByLabel(/^Amount/), String(amount), 70)
  await sleep(600)
  if (c.cpa) await c.cpa()
  await s.click(vis(page.getByRole('button', { name: 'Log', exact: true })), 400)
  await s.settle(2800)
}

export default {
  id: '27',
  series: 'Marketing',
  title: 'Ad spend and expenses',
  subtitle: 'Log what you spent each day; your Head of Marketing approves it.',
  audience: 'Media Buyers and Heads of Marketing',
  signedInAs: 'Media Buyer and Head of Marketing (demo accounts)',
  endText: 'Log your spend every day, from your funding balance. Unlogged spend makes your CPA look better than it is.',
  next: '28 Funding, transfers and disputes',

  parts: [
    {
      title: 'Log your spend',
      who: 'Media Buyer',
      sub: 'One line per day: the date and the amount.',
      steps: ['Add Expense', 'Date', 'Amount', 'Log'],
      async run(s) {
        await logSpend(s, 48000, {
          start: () => s.caption('Expenses: your ad spend, day by day. Step 1: Actions, then Add Expense', 300),
          form: async () => {
            await s.caption('Expense type: Ad Spend for your ads. Recruitment ads, UGC and others are separate types', 3400)
            await s.caption('Step 2: the date. Here, yesterday, the day that just finished', 300)
          },
          cpa: () => s.caption('Step 3: the amount. You see that day’s orders and your CPA before you log', 3400),
        })
        await s.caption('Logged, and waiting for your Head of Marketing to approve it', 3000)
        await s.caption('It comes out of your funding balance. Video 28 covers funding', 2800)
      },
    },
    {
      title: 'Approve spend',
      who: 'Head of Marketing',
      sub: 'Pending Ads: check the line, then approve it.',
      steps: ['Pending Ads', 'Check', 'Approve'],
      async run(s) {
        const { page } = s
        await s.signIn(HOM)
        await s.goto('/admin')
        await s.settle(1200)
        await skipOnboarding(page)
        await s.goto(`/admin/marketing/expenses?startDate=${yesterday()}&endDate=${yesterday()}`)
        await s.settle(3000)
        s.showtime()
        await s.caption('The Head of Marketing sees every media buyer’s spend. Here, yesterday', 3000)
        await s.caption('Step 1: click Pending Ads', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: /^Pending Ads/ })), 400)
        await s.settle(2400)
        const row = vis(page.locator('main tbody tr', { hasText: 'Pending' }))
        await s.moveTo(row)
        await s.caption('Check the amount against the ad account, and the CPA against the orders', 3200)
        await s.caption('Step 2: the line’s menu, then Approve', 300)
        await s.click(row.getByRole('button').last(), 900)
        await s.click(vis(page.getByRole('button', { name: /^Approve/ }).or(page.getByRole('menuitem', { name: /^Approve/ }))), 900)
        // Some approvals ask to confirm.
        const confirm = page.getByRole('dialog').last().getByRole('button', { name: /^(Approve|Confirm)/ })
        if (await confirm.isVisible().catch(() => false)) await s.click(confirm, 400)
        await s.settle(2600)
        await s.caption('Approved. Only approved spend counts in CPA and true ROAS', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Log spend on your phone',
      who: 'Media Buyer',
      sub: 'Add Expense, date, amount, Log.',
      steps: ['Add Expense', 'Amount', 'Log'],
      async run(s) {
        await logSpend(s, 52000, {
          start: () => s.caption('On your phone: Actions, then Add Expense', 300),
          form: () => s.caption('Pick the day, here yesterday', 300),
          cpa: () => s.caption('Type the amount. The day’s orders and CPA show before you log', 3000),
        }, { phone: true })
        await s.caption('Logged. Your Head of Marketing approves it', 2800)
      },
    },
  ],
}
