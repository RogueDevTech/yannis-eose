// 23: Offers (Stock Manager creates, Media Buyer uses).
// The plan said Media Buyers create offers, but offers are stock-owned: products.offers is a Stock
// Manager (and admin) permission, and a media buyer only picks one on their form. Price columns are
// editable only for the countries the user holds (the demo Stock Manager holds Nigeria, so naira).
// Each take archives the previous take's offer and clears the form's offer first. Mock data only.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const STOCK = 'stock1@yannis.demo'
const MB = 'mb.lagos3@yannis.demo'
const FORM_ID = '01a24fc4-63fe-718d-8eef-bf84b19a8e18' // "NBS-23 Chinedu FB"
const OFFER = 'NBS-23 Family Pack'
const vis = (loc) => loc.filter({ visible: true }).first()

async function reset({ keepOffer = false } = {}) {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to write to ${db}`)
    const [admin] = await sql`SELECT id FROM users WHERE email = 'admin@demo.yannis'`
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('yannis.current_user_id', ${admin.id}, true)`
      await tx`UPDATE campaigns SET offer_group_id = NULL WHERE id = ${FORM_ID}`
      if (!keepOffer) await tx`UPDATE offer_groups SET status = 'ARCHIVED' WHERE name = ${OFFER} AND status = 'ACTIVE'`
    })
    const [row] = await sql`SELECT count(*)::int AS n FROM offer_groups WHERE name = ${OFFER} AND status = 'ACTIVE'`
    return row.n
  } finally {
    await sql.end()
  }
}
// For the parts that only use the offer: make sure one exists (the Stock Manager's part made it).
async function ensureOffer() {
  if ((await reset({ keepOffer: true })) > 0) return
  throw new Error(`no active "${OFFER}": record part 1 first`)
}

async function pickOffer(s, c = {}, { phone = false } = {}) {
  const { page } = s
  await ensureOffer()
  await s.signIn(MB)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(`/admin/marketing/forms/${FORM_ID}/edit`)
  await s.settle(3000)
  if (phone) await clearPhonePrompts(page, 5000)
  s.showtime()
  if (c.start) await c.start()
  await s.click(vis(page.getByText('No offer selected', { exact: true })), 900)
  if (c.list) await c.list()
  await s.click(vis(page.getByRole('option', { name: new RegExp(`^${OFFER}`) })), 1400)
  await s.moveTo(vis(page.getByText(/^Select offer$/i)))
  if (c.picked) await c.picked()
  if (c.save) await c.save()
  await s.click(vis(page.getByRole('button', { name: 'Save changes' })), 400)
  await s.settle(2600)
}

export default {
  id: '23',
  series: 'Marketing',
  title: 'Offers',
  subtitle: 'The packages and prices customers choose from on your forms.',
  audience: 'Media Buyers and Stock Managers',
  signedInAs: 'Stock Manager and Media Buyer (demo accounts)',
  endText: 'Keep offer menus short: a few clear packages sell better than a long list.',
  next: '24 Building an order form',

  parts: [
    {
      title: 'Create an offer',
      who: 'Stock Manager',
      sub: 'Offers belong to stock: the Stock Manager sets the packages and prices.',
      steps: ['Products > Offers', 'Name and product', 'Lines and prices', 'Create'],
      async run(s) {
        const { page } = s
        await reset()
        await s.signIn(STOCK)
        await s.goto('/admin')
        await s.settle(1200)
        await skipOnboarding(page)
        await s.goto('/admin/products?tab=offers')
        await s.settle(3000)
        s.showtime()
        await s.caption('Offers are the packages customers pick on a form. Stock Managers create them', 3200)
        await s.caption('Step 1: in Products, open Offers, then Actions and Create offer', 300)
        await s.click(vis(page.locator('button', { hasText: 'Actions' })), 700)
        await s.click(vis(page.getByRole('button', { name: 'Create offer' })), 400)
        await s.settle(2400)
        await s.caption('Step 2: name the offer and pick the product', 300)
        await s.type(page.getByLabel('Offer name'), OFFER, 40)
        await s.click(page.locator('#offer-product'), 700)
        await s.click(vis(page.getByRole('option', { name: /^NBS-23/ })), 900)
        const ins = page.locator('main tbody tr').first().locator('input')
        await s.caption('Step 3: one line per package: what the customer sees, how many units, and the price', 300)
        await s.type(ins.nth(0), 'FAMILY PACK: BUY 5 GET 3 FREE', 30)
        await ins.nth(1).fill('')
        await s.type(ins.nth(1), '8', 60)
        await s.type(ins.nth(2), '300000', 60)
        await s.moveTo(ins.nth(3))
        await s.caption('Each country has its own price. You can only set prices for the countries you hold', 3400)
        await s.caption('Leave a country’s price blank and that package is hidden in that country', 3000)
        await s.caption('Step 4: Create offer', 300)
        await s.click(vis(page.getByRole('button', { name: 'Create offer' })), 400)
        await s.settle(2800)
        await s.caption('The offer is live. Media Buyers can now put it on their forms', 3000)
      },
    },
    {
      title: 'Put it on your form',
      who: 'Media Buyer',
      sub: 'Pick the offer on your form; the form shows its packages.',
      steps: ['Edit your form', 'Offer', 'Save'],
      async run(s) {
        await pickOffer(s, {
          start: () => s.caption('Your form, in Forms > Edit. Step 1: open Offer', 300),
          list: () => s.caption('Every active offer, with its countries. Pick the one you advertise', 300),
          picked: () => s.caption('The preview on the right now shows its packages and prices', 3000),
          save: () => s.caption('Step 2: Save changes', 300),
        })
        await s.caption('Customers now choose from these packages. Video 24 covers the rest of the form', 3200)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Pick an offer on your phone',
      who: 'Media Buyer',
      sub: 'Edit your form, pick the offer, save.',
      steps: ['Offer', 'Save'],
      async run(s) {
        await pickOffer(s, {
          start: () => s.caption('Editing your form on a phone. Open Offer', 300),
          list: () => s.caption('Pick the offer you advertise', 300),
          picked: () => s.caption('The preview shows its packages', 2600),
          save: () => s.caption('Then Save changes', 300),
        }, { phone: true })
        await s.caption('Customers now choose from its packages', 2800)
      },
    },
  ],
}
