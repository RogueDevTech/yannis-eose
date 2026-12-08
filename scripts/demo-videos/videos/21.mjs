// 21: Message templates (Head of CS, then Closer).
// Part 1: the Head of CS edits a WhatsApp template; @variables are filled per order. Part 2: a
// closer picks it on an order (Customer Communication) and the message fills with the customer's
// details. Send WhatsApp opens WhatsApp itself, so it is not pressed on camera. Each take resets
// the template body first, so the on-camera edit never piles up. Mock data only.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'
import { assignedDemoOrder } from './setup.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const HOCS = 'hocs.ife@yannis.demo'
const TEMPLATE = 'Confirmation request (WhatsApp)'
// Stored with {{var}}; the editor shows them as @var.
const BODY = 'Hello {{customer_name}}! We tried reaching you about your order for {{product_name}}. Please confirm: {{quantity}} unit(s), delivery to {{delivery_address}}. Total {{total_amount}}. Reply YES to confirm.'
const ADDED = ' Thank you for choosing Yannis.'
const vis = (loc) => loc.filter({ visible: true }).first()
const dialog = (page) => page.getByRole('dialog').last()

async function resetTemplate() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to write to ${db}`)
    const [admin] = await sql`SELECT id FROM users WHERE email = 'admin@demo.yannis'`
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('yannis.current_user_id', ${admin.id}, true)`
      await tx`UPDATE message_templates SET body = ${BODY} WHERE name = ${TEMPLATE}`
    })
  } finally {
    await sql.end()
  }
}
async function openOrderComms(s, c = {}, { phone = false } = {}) {
  const { page } = s
  const order = await assignedDemoOrder()
  await s.signIn(CLOSER)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(`/admin/orders/${order.id}`)
  await s.settle(2600)
  if (phone) await clearPhonePrompts(page, 5000)
  s.showtime()
  if (c.start) await c.start()
  await s.click(vis(page.getByRole('button', { name: 'SMS & WhatsApp' })), 900)
  if (c.channel) await c.channel()
  await s.click(vis(page.getByRole('button', { name: /^WhatsApp/ })), 1200)
  if (c.template) await c.template()
  await s.click(vis(page.getByRole('button', { name: TEMPLATE })), 1400)
  await s.moveTo(vis(page.getByText(/^Hello .+! We tried/)))
  return order
}

export default {
  id: '21',
  series: 'Customer Service',
  title: 'Message templates',
  subtitle: 'Ready-made SMS and WhatsApp messages, filled in with each customer’s details.',
  audience: 'Heads of CS and CS Closers',
  signedInAs: 'Head of CS and CS Closer (demo accounts)',
  endText: 'Templates keep every message correct and on brand. Heads of CS write them once; closers send them in two taps.',
  next: '22 Your marketing dashboard',

  parts: [
    {
      title: 'Write a template',
      who: 'Head of CS',
      sub: 'Words in @ are filled in for each order.',
      steps: ['Message Templates', 'Edit', 'Variables', 'Save'],
      async run(s) {
        const { page } = s
        await resetTemplate()
        await s.signIn(HOCS)
        await s.goto('/admin')
        await s.settle(1200)
        await skipOnboarding(page)
        await s.goto('/admin/sales/message-templates')
        await s.settle(2800)
        s.showtime()
        await s.caption('Message Templates: the SMS and WhatsApp messages your team sends customers', 3200)
        await s.caption('Step 1: click Edit on a template. Here, the WhatsApp confirmation request', 300)
        await s.click(vis(page.locator('main tbody tr', { hasText: TEMPLATE }).getByRole('button', { name: 'Edit' })), 1600)
        const dlg = dialog(page)
        await s.moveTo(vis(dlg.getByText(/^Available variables/)))
        await s.caption('Words starting with @ are filled in for each order: name, product, address, total', 3400)
        await s.caption('Step 2: change the message. Here, a thank you at the end', 300)
        const body = vis(dlg.locator('textarea'))
        await s.moveTo(body)
        // s.type clicks into the box (caret lands mid-text); put the caret at the end and type there.
        await body.evaluate((el) => { el.focus(); el.setSelectionRange(el.value.length, el.value.length) })
        await page.keyboard.type(ADDED, { delay: 45 })
        await s.caption('Step 3: Save', 300)
        await s.click(vis(dlg.getByRole('button', { name: 'Save', exact: true })), 400)
        await s.settle(2400)
        await s.caption('Every closer now sends the new text', 2800)
      },
    },
    {
      title: 'Send one to a customer',
      who: 'Closer',
      sub: 'On the order: Customer Communication, then pick a template.',
      steps: ['SMS & WhatsApp', 'WhatsApp', 'Pick a template'],
      async run(s) {
        await openOrderComms(s, {
          start: () => s.caption('The customer is not picking up. Send a WhatsApp from the order', 300),
          channel: () => s.caption('Step 1: open SMS & WhatsApp under Customer Communication, then WhatsApp', 300),
          template: () => s.caption('Step 2: pick a template', 300),
        })
        await s.caption('The message is filled in with this customer’s name, product, address and total', 3400)
        await s.caption('Step 3: Send WhatsApp opens WhatsApp with the message ready. You press send there', 3400)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Templates on your phone',
      who: 'Closer',
      sub: 'Pick a template; the message fills in.',
      steps: ['SMS & WhatsApp', 'Pick a template'],
      async run(s) {
        await openOrderComms(s, {
          channel: () => s.caption('On the order, open SMS & WhatsApp, then WhatsApp', 300),
          template: () => s.caption('Pick a template', 300),
        }, { phone: true })
        await s.caption('Filled in for this customer. Send WhatsApp opens WhatsApp, ready to send', 3200)
      },
    },
  ],
}
