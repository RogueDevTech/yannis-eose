// Demo only: ad spend for the Lagos media buyers, so the Marketing videos show real CPA and ROAS.
// Goes through the app's own API, like real use: each media buyer logs one daily spend per campaign
// (marketing.createAdSpend, their two busiest campaigns, 1 Nov to yesterday), then the Head of
// Marketing approves every line (marketing.approveAdSpend). Spend needs a funding balance, so first
// Finance sends each media buyer funding (marketing.createFunding) and they confirm it
// (verifyFunding COMPLETED). Amounts are made up.
// Refuses to run twice (any ad_spend_logs row = already seeded). Local demo stack only.
// Usage: node seed-ad-spend.mjs
import { createRequire } from 'node:module'
import { randomInt } from 'node:crypto'
import { launch } from './lib.mjs'

const require = createRequire(new URL('../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')
const WEB = 'http://localhost:4003'
const API = 'http://localhost:4444'
const PASSWORD = 'Demo2026!'
const MBS = ['mb.lagos1@yannis.demo', 'mb.lagos2@yannis.demo', 'mb.lagos3@yannis.demo', 'mb.lagos4@yannis.demo']
const HOM = 'hom.lagos@yannis.demo'
const FINANCE = 'finance@yannis.demo'
const FUNDING = 6_000_000 // per media buyer: more than ~5 weeks of the spend below

const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })

async function session(browser, email) {
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  await page.goto(`${WEB}/auth`)
  await page.getByLabel('Email address').fill(email)
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForURL((u) => !u.pathname.startsWith('/auth'), { timeout: 30000 })
  const cookie = (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ')
  const call = async (proc, input) => {
    const res = await fetch(`${API}/trpc/${proc}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(input),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok) throw new Error(`${proc} ${res.status}: ${JSON.stringify(json).slice(0, 300)}`)
    return json?.result?.data
  }
  return { ctx, call }
}

try {
  const [{ db }] = await sql`SELECT current_database() AS db`
  if (db !== 'yannis_demo') throw new Error(`refusing to write to ${db}`)
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM ad_spend_logs`
  if (n > 0) { console.log(`ad spend already seeded (${n} rows)`); process.exit(0) }

  const days = []
  for (let d = new Date('2026-11-01T09:00:00Z'); d < new Date(Date.now() - 86400000); d = new Date(+d + 86400000)) {
    days.push(d.toISOString().slice(0, 10))
  }
  const browser = await launch()
  // Funding first, the way money moves: Finance -> Head of Marketing -> each media buyer, and each
  // receiver confirms receipt (only a Head of Marketing or supervisor may fund media buyers).
  const fundId = (f) => f?.id ?? f?.funding?.id
  const users = await sql`SELECT id, email FROM users WHERE email IN ${sql([...MBS, HOM])}`
  const idOf = Object.fromEntries(users.map((u) => [u.email, u.id]))
  const fin = await session(browser, FINANCE)
  const toHom = fundId(await fin.call('marketing.createFunding', { receiverId: idOf[HOM], amount: FUNDING * MBS.length, paymentMethod: 'Bank transfer', notes: 'Lagos ad budget, Nov-Dec' }))
  await fin.ctx.close()
  const hom = await session(browser, HOM)
  if (toHom) await hom.call('marketing.verifyFunding', { fundingId: toHom, action: 'COMPLETED' })
  const fundings = {}
  for (const email of MBS) {
    fundings[email] = fundId(await hom.call('marketing.createFunding', { receiverId: idOf[email], amount: FUNDING, paymentMethod: 'Bank transfer', notes: 'Ad budget, Nov-Dec' }))
  }
  await hom.ctx.close()
  const ids = []
  for (const email of MBS) {
    const camps = await sql`SELECT o.campaign_id, oi.product_id, count(*) AS n FROM orders o
      JOIN users u ON u.id = o.media_buyer_id JOIN order_items oi ON oi.order_id = o.id
      WHERE u.email = ${email} AND o.campaign_id IS NOT NULL
      GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 2`
    const { ctx, call } = await session(browser, email)
    if (fundings[email]) await call('marketing.verifyFunding', { fundingId: fundings[email], action: 'COMPLETED' })
    for (const day of days) {
      for (const c of camps) {
        // Roughly ₦35k-₦95k a day per campaign: a realistic CPA against the demo orders.
        const spendAmount = randomInt(35, 96) * 1000
        const r = await call('marketing.createAdSpend', {
          campaignId: c.campaign_id, productId: c.product_id, spendAmount, spendDate: day, platform: 'FACEBOOK',
        })
        const id = r?.id ?? r?.adSpend?.id
        if (id) ids.push(id)
      }
    }
    console.log(`${email}: logged ${days.length * camps.length} days`)
    await ctx.close()
  }
  const { ctx, call } = await session(browser, HOM)
  let ok = 0
  for (const id of ids) {
    await call('marketing.approveAdSpend', { adSpendId: id })
    ok++
  }
  console.log(`approved ${ok} of ${ids.length}`)
  await ctx.close()
  await browser.close()
} finally {
  await sql.end()
}
