// 62: Order routing rules (Super Admin).
// Part 1: Sales routing: which CS branch gets new marketing orders (three methods). Nothing saved.
// Part 2: Cart order routing: a rule that sends one branch's cart orders to a CS branch.
// Part 3: Follow-up orders: rules that pull stale orders back to CS for follow-up.
// Each take removes the demo cart rule first. Mock data only.
// Found while building it (fixed on fix/closer-dashboard-call-history): page titles did not match
// their Settings cards ("Cart order config" opened "Cart Order Routing"), em dashes in the routing
// help text, Title Case buttons on the follow-up page.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const ADMIN = 'admin@demo.yannis'
const RULE = 'Ibadan carts to Ibadan CS'
const vis = (loc) => loc.filter({ visible: true }).first()

async function reset() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to touch ${db}`)
    await sql`DELETE FROM cart_order_routing_rules WHERE name = ${RULE}`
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
/** Open a searchable select by its label, type, pick the option. */
async function pick(s, dlg, label, text) {
  const { page } = s
  await s.click(vis(dlg.getByText(label, { exact: true }).locator('xpath=following::button[1]')), 600)
  await s.click(page.getByText(text, { exact: true }).filter({ visible: true }).last(), 500)
}

export default {
  id: '62',
  series: 'Leadership and admin',
  title: 'Order routing rules',
  subtitle: 'Which team gets which orders, automatically.',
  audience: 'Admins and Head of CS',
  signedInAs: 'Super Admin (demo account)',
  endText: 'Sales routing for new orders, cart routing for won-back carts, follow-up rules for orders that went quiet.',
  next: '63 Duplicate rules',

  parts: [
    {
      title: 'Sales routing',
      who: 'Admin',
      sub: 'Which CS branch gets new orders.',
      steps: ['Method', 'By product'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/settings/cs-order-routing')
        s.showtime()
        await s.caption('Settings, then Sales routing: which CS branch gets each new order', 3200)
        await s.moveTo(vis(page.locator('main').getByText('Split across all CS branches (default)')))
        await s.caption('Split across all: the closer with the fewest pending orders, in any branch', 3400)
        await s.moveTo(vis(page.locator('main').getByText('Same branch as marketing', { exact: true })))
        await s.caption('Same branch: Lagos marketing orders go to Lagos CS. This is the one in use', 3400)
        await s.click(vis(page.locator('main').getByText('By product', { exact: true })), 800)
        await s.settle(2000)
        await s.caption('By product: pick products and the CS branch that handles them', 3200)
        await s.caption('Nothing changes until you Save. Here we leave it as it is', 2800)
      },
    },
    {
      title: 'Cart order routing',
      who: 'Admin',
      sub: 'Where won-back carts go.',
      steps: ['Add rule', 'From, to', 'Create'],
      async run(s) {
        const { page } = s
        await reset()
        await open(s, '/admin/settings/cart-order-routing')
        s.showtime()
        await s.caption('Cart order routing: which CS branch works the cart orders', 3000)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('Here, every Nigerian cart order goes to Lagos', 2800)
        await s.caption('Step 1: Actions, then Add rule', 300)
        await s.click(vis(page.locator('main button', { hasText: 'Actions' })), 600)
        await s.click(vis(page.getByRole('button', { name: 'Add rule', exact: true })), 900)
        const dlg = vis(page.getByRole('dialog'))
        await s.type(dlg.getByLabel('Rule name'), RULE, 30)
        await s.caption('Step 2: carts from the Ibadan marketing branch, to Ibadan CS', 300)
        await pick(s, dlg, 'Source branch (marketing)', 'Ibadan Branch')
        await pick(s, dlg, 'Target branch (CS)', 'Ibadan Branch')
        await s.caption('Priority: a higher number is checked first. The first rule that matches wins', 3200)
        await s.caption('Step 3: Create', 300)
        await s.click(vis(dlg.getByRole('button', { name: 'Create', exact: true })), 400)
        await s.settle(2500)
        await s.moveTo(vis(page.locator('main tr', { hasText: RULE })))
        await s.caption('From the next pull, Ibadan carts go to Ibadan CS', 2800)
      },
    },
    {
      title: 'Follow-up orders',
      who: 'Admin',
      sub: 'Orders that went quiet, back to CS.',
      steps: ['Rules', 'Sync history'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/settings/follow-up-config')
        s.showtime()
        await s.caption('Follow-up orders: orders that went quiet are pulled back for another call', 3200)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('This rule: unconfirmed for 3 to 5 days, in Ile-Ife, back to Ile-Ife CS', 3400)
        await s.caption('Freeze: the original order is paused while CS works the follow-up copy', 3200)
        await s.click(vis(page.getByRole('tab', { name: 'Sync history' }).or(page.getByRole('button', { name: 'Sync history', exact: true }))), 400)
        await s.settle(2500)
        await s.caption('Sync history: each pull, and how many orders it brought in', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Routing on your phone',
      who: 'Admin',
      sub: 'Check the rules anywhere.',
      steps: ['Follow-up rules'],
      async run(s) {
        await open(s, '/admin/settings/follow-up-config', { phone: true })
        s.showtime()
        await s.caption('Follow-up rules on a phone: each rule as a card', 3000)
        await s.scroll(400, 80, 40) // the phone recorder writes no frames while the screen is still
        await sleep(1500)
      },
    },
  ],
}
