// 24: Building an order form (Media Buyer).
// Part 1: New Form, offer, country (Ghana: prices turn to cedis and the states to Ghana's regions),
// heading, button, an extra field, Create. Part 2: View gives the link for the ad (hosted URL)
// and the embed codes. The demo media buyer holds every country, as all media buyers do on prod
// (user_countries rows added 2026-12-07). Each take archives the previous take's form first.
// Mock data only.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const MB = 'mb.lagos3@yannis.demo'
const FORM = 'BRAHMI SHAKTI Ghana FB'
const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()

async function archiveOld() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to write to ${db}`)
    const [admin] = await sql`SELECT id FROM users WHERE email = 'admin@demo.yannis'`
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('yannis.current_user_id', ${admin.id}, true)`
      await tx`UPDATE campaigns SET status = 'ARCHIVED' WHERE name LIKE ${FORM + '%'} AND status <> 'ARCHIVED'`
    })
    // Earlier takes' forms took no orders: delete them so the list does not fill with archived
    // copies. Anything still referenced (views, carts) stays archived.
    const old = await sql`SELECT id FROM campaigns WHERE name LIKE ${FORM + '%'} AND status = 'ARCHIVED'
      AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.campaign_id = campaigns.id)`
    for (const { id } of old) {
      await sql.begin(async (tx) => {
        await tx`SELECT set_config('yannis.current_user_id', ${admin.id}, true)`
        await tx`DELETE FROM campaigns WHERE id = ${id}`
      }).catch(() => {})
    }
  } finally {
    await sql.end()
  }
}
async function forms(s, { phone = false } = {}) {
  const { page } = s
  await s.signIn(MB)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto('/admin/marketing/forms')
  await s.settle(2800)
  if (phone) await clearPhonePrompts(page, 5000)
}
async function openLinks(s) {
  const { page } = s
  await s.click(vis(page.getByRole('link', { name: 'View' }).or(page.getByRole('button', { name: 'View' }))), 1600)
  await s.moveTo(vis(dialog(page).getByText(/^Hosted URL$/i)))
}

export default {
  id: '24',
  series: 'Marketing',
  title: 'Building an order form',
  subtitle: 'Offer, country, wording and fields, then the link for your ad.',
  audience: 'Media Buyers',
  signedInAs: 'Media Buyer (demo account)',
  endText: 'One form per offer and country. Keep it short: every extra field costs you orders.',
  next: '25 Your orders',

  parts: [
    {
      title: 'Build the form',
      who: 'Media Buyer',
      sub: 'The preview on the right shows what customers will see.',
      steps: ['New Form', 'Offer', 'Country', 'Wording and fields', 'Create'],
      async run(s) {
        const { page } = s
        await archiveOld()
        await forms(s)
        s.showtime()
        await s.caption('Forms: the order forms your ads send customers to', 2800)
        await s.caption('Step 1: Actions, then New Form', 300)
        await s.click(vis(page.locator('button', { hasText: 'Actions' })), 700)
        await s.click(vis(page.getByText('New Form', { exact: true })), 400)
        await s.settle(2600)
        await s.caption('Give it a name you will recognise: product, country, platform', 300)
        await s.type(page.getByLabel('Form name'), FORM, 40)
        await s.caption('Step 2: pick the offer. Its packages appear in the preview', 300)
        await s.click(vis(page.getByText('Select offer…', { exact: true })), 900)
        await s.click(vis(page.getByRole('option', { name: /^BRAHMI SHAKTI/ })), 1600)
        await s.moveTo(vis(page.getByText(/^Select offer$/i)))
        await s.caption('Step 3: pick the country. Here, Ghana', 300)
        await s.click(vis(page.getByText('Nigeria', { exact: true })), 800)
        await s.click(vis(page.getByRole('option', { name: 'Ghana' })), 1400)
        await s.moveTo(vis(page.getByText(/^GH₵/).first()))
        await s.caption('Prices switch to cedis, and the states to Ghana’s regions. One form, one country', 3400)
        await s.caption('Step 4: the wording. A heading and the button text', 300)
        await s.type(page.getByLabel('Form heading'), 'Sharper memory, calmer mind', 35)
        await s.type(page.getByLabel('Button text'), 'Order now, pay on delivery', 35)
        await s.caption('Extra fields are optional. Add only what you need: here, Gender', 300)
        await s.click(vis(page.getByText('+ Gender', { exact: true })), 1200)
        await s.caption('Step 5: Create form', 300)
        await s.click(vis(page.getByRole('button', { name: 'Create form' })), 400)
        await s.settle(3000)
        await s.caption('Your new form is live, at the top of the list', 2800)
      },
    },
    {
      title: 'The link for your ad',
      who: 'Media Buyer',
      sub: 'View gives the link, and codes for a landing page.',
      steps: ['View', 'Hosted URL', 'Embed codes'],
      async run(s) {
        const { page } = s
        await forms(s)
        s.showtime()
        await s.caption('Step 1: click View on your form', 300)
        await openLinks(s)
        await s.caption('Hosted URL: the link you put in your ad. Copy copies it', 3200)
        await s.moveTo(vis(dialog(page).getByText(/^Iframe embed$/i)))
        await s.caption('Have a landing page? Paste one of these codes into it and the form shows there', 3400)
        await s.caption('Orders from every one of them are counted to you', 2800)
        await s.click(vis(dialog(page).getByRole('button', { name: 'Close' })), 400)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Copy your form link on your phone',
      who: 'Media Buyer',
      sub: 'View, then Copy the hosted URL.',
      steps: ['View', 'Copy'],
      async run(s) {
        await forms(s, { phone: true })
        s.showtime()
        await s.caption('Your forms on a phone. Tap View', 300)
        await openLinks(s)
        await s.caption('Copy the hosted URL and paste it into your ad', 3000)
        await sleep(400)
      },
    },
  ],
}
