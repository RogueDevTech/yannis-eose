// Demo only: form traffic for one media buyer's forms, so Form Analytics and the Form failures
// report (video 26) have numbers. Normally the edge worker writes these; it does not run in the
// demo stack. Everything is joined on the browser session_id, the way real traffic is:
//   - each December order from the forms gets a session, 1-2 form views just before it, and a
//     CONVERTED cart (the customer typed, then submitted);
//   - 5x as many extra sessions only view the form; 30% of them start a cart and leave
//     (ABANDONED, no address and skip_reason set, so cart pull and the unsubmitted-form
//     converter leave them alone);
//   - failed submits (form_submit_attempts): about a third on sessions that later ordered, the
//     rest on sessions that never did. Reasons are field names / messages, never typed values.
// No raw phones are stored (hash only, random). Refuses to run twice. Local demo DB only.
// Usage: node seed-form-traffic.mjs
import { createRequire } from 'node:module'
import { randomInt, randomBytes, randomUUID } from 'node:crypto'

const require = createRequire(new URL('../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')
const MB = 'mb.lagos3@yannis.demo'
const FROM = '2026-12-01T00:00:00+01:00'
const NAMES = ['Tunde Bakare', 'Kemi Adewale', 'Obinna Eze', 'Halima Bello', 'Seun Olatunji', 'Chiamaka Nwosu',
  'Yusuf Garba', 'Bukola Ajayi', 'Emeka Obi', 'Zainab Lawal', 'Femi Ojo', 'Ngozi Udeh', 'Ibrahim Musa', 'Tola Akin']
const BLOCKED = ['customerPhone', 'deliveryAddress', 'deliveryState,deliveryAddress', 'customerName,customerPhone']
const FORM_MSG = ['Please select an offer.', 'Please enter a valid phone number.']
const SERVER_MSG = ['Too many requests. Please try again in a minute.', 'Please enter a valid email address.']
const pick = (a) => a[randomInt(a.length)]
const sid = () => `demo-${randomUUID()}`
const minus = (d, minLo, minHi) => new Date(+d - randomInt(minLo * 60000, minHi * 60000))

const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
try {
  const [{ db }] = await sql`SELECT current_database() AS db`
  if (db !== 'yannis_demo') throw new Error(`refusing to write to ${db}`)
  const [mb] = await sql`SELECT id FROM users WHERE email = ${MB}`
  const [{ n }] = await sql`SELECT count(*)::int AS n FROM campaign_views WHERE media_buyer_id = ${mb.id}`
  if (n > 0) { console.log(`already seeded (${n} views)`); process.exit(0) }
  const [admin] = await sql`SELECT id FROM users WHERE email = 'admin@demo.yannis'`
  const forms = await sql`SELECT id, branch_id FROM campaigns WHERE media_buyer_id = ${mb.id} AND status = 'ACTIVE'
    AND id IN (SELECT DISTINCT campaign_id FROM orders WHERE media_buyer_id = ${mb.id})`
  const formIds = forms.map((f) => f.id)
  const branchOf = Object.fromEntries(forms.map((f) => [f.id, f.branch_id]))
  const orders = await sql`SELECT o.id, o.campaign_id, o.created_at, o.customer_name, o.customer_phone_hash,
      (SELECT product_id FROM order_items WHERE order_id = o.id LIMIT 1) AS product_id
    FROM orders o WHERE o.media_buyer_id = ${mb.id} AND o.campaign_id IN ${sql(formIds)}
      AND o.created_at >= ${FROM} AND o.session_id IS NULL AND o.status <> 'DELETED'`
  const productOf = {}
  for (const o of orders) productOf[o.campaign_id] ??= o.product_id

  const views = []
  const carts = []
  const failures = []
  const ua = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36'
  const view = (s, campaignId, at) => views.push({ campaign_id: campaignId, media_buyer_id: mb.id, branch_id: branchOf[campaignId],
    session_id: s, viewed_at: at, dwell_ms: randomInt(25000, 240000), deployment_type: 'hosted', user_agent: ua, country: 'NG' })
  const orderSession = []
  for (const o of orders) {
    const s = sid()
    orderSession.push([o.id, s])
    const t = new Date(o.created_at)
    view(s, o.campaign_id, minus(t, 3, 12))
    if (randomInt(3) === 0) view(s, o.campaign_id, minus(t, 600, 1400)) // came back to the form later
    carts.push({ campaign_id: o.campaign_id, media_buyer_id: mb.id, customer_name: o.customer_name ?? pick(NAMES),
      customer_phone_hash: o.customer_phone_hash ?? randomBytes(32).toString('hex'), product_id: o.product_id,
      status: 'CONVERTED', converted_order_id: o.id, session_id: s, created_at: minus(t, 1, 3), skip_reason: null })
    if (randomInt(3) === 0) {
      const outcome = pick(['BROWSER_BLOCKED', 'BROWSER_BLOCKED', 'FORM_BLOCKED'])
      failures.push({ campaign_id: o.campaign_id, s, at: minus(t, 1, 2), outcome,
        reason: outcome === 'BROWSER_BLOCKED' ? pick(BLOCKED) : pick(FORM_MSG) })
    }
  }
  const now = Date.now()
  const start = new Date(FROM).getTime()
  for (let i = 0; i < orders.length * 5; i++) {
    const campaignId = pick(formIds)
    const at = new Date(randomInt(start, now))
    const s = sid()
    view(s, campaignId, at)
    if (randomInt(10) < 3) {
      carts.push({ campaign_id: campaignId, media_buyer_id: mb.id, customer_name: pick(NAMES),
        customer_phone_hash: randomBytes(32).toString('hex'), product_id: productOf[campaignId],
        status: 'ABANDONED', converted_order_id: null, session_id: s, created_at: new Date(+at + 60000), skip_reason: 'DEMO_SEED' })
      if (randomInt(4) === 0) {
        const outcome = pick(['BROWSER_BLOCKED', 'FORM_BLOCKED', 'SERVER_REJECTED'])
        failures.push({ campaign_id: campaignId, s, at: new Date(+at + 120000), outcome,
          reason: outcome === 'BROWSER_BLOCKED' ? pick(BLOCKED) : outcome === 'FORM_BLOCKED' ? pick(FORM_MSG) : pick(SERVER_MSG) })
      }
    }
  }

  await sql.begin(async (tx) => {
    await tx`SELECT set_config('yannis.current_user_id', ${admin.id}, true)`
    for (const [id, s] of orderSession) await tx`UPDATE orders SET session_id = ${s} WHERE id = ${id}`
    for (const v of views) {
      await tx`INSERT INTO campaign_views (id, campaign_id, media_buyer_id, branch_id, session_id, viewed_at, dwell_ms,
        deployment_type, user_agent, country, created_at, updated_at)
        VALUES (uuidv7(), ${v.campaign_id}, ${v.media_buyer_id}, ${v.branch_id}, ${v.session_id}, ${v.viewed_at}, ${v.dwell_ms},
        ${v.deployment_type}, ${v.user_agent}, ${v.country}, ${v.viewed_at}, ${v.viewed_at})`
    }
    for (const c of carts) {
      await tx`INSERT INTO cart_abandonments (id, campaign_id, media_buyer_id, customer_name, customer_phone_hash, product_id,
        status, converted_order_id, session_id, currency_code, created_at, updated_at, valid_from, skip_reason, skip_tagged_at)
        VALUES (uuidv7(), ${c.campaign_id}, ${c.media_buyer_id}, ${c.customer_name}, ${c.customer_phone_hash}, ${c.product_id},
        ${c.status}, ${c.converted_order_id}, ${c.session_id}, 'NGN', ${c.created_at}, ${c.created_at}, ${c.created_at},
        ${c.skip_reason}, ${c.skip_reason ? c.created_at : null})`
    }
    for (const f of failures) {
      await tx`INSERT INTO form_submit_attempts (id, campaign_id, media_buyer_id, branch_id, session_id, outcome, reason,
        deployment_type, user_agent, country, attempted_at, created_at, updated_at)
        VALUES (uuidv7(), ${f.campaign_id}, ${mb.id}, ${branchOf[f.campaign_id]}, ${f.s}, ${f.outcome}, ${f.reason},
        'hosted', ${ua}, 'NG', ${f.at}, ${f.at}, ${f.at})`
    }
  })
  console.log(`orders ${orders.length}, views ${views.length}, carts ${carts.length}, failures ${failures.length}`)
} finally {
  await sql.end()
}
