// 28: Funding (Media Buyer asks, Head of Marketing sends, Media Buyer confirms).
// Money flows Finance -> Head of Marketing -> Media Buyer; ad spend is logged against the media
// buyer's balance. Part 1: Request Funds. Part 2: Head of Marketing approves (after sending the money
// by bank transfer). Part 3: the media buyer marks it received, or disputes it if it never arrived.
// Parts run in order (2 needs 1's request, 3 needs 2's transfer). Part 1 first rejects any pending
// request left by an earlier take. The Head of Marketing needs a balance (Finance top-up, see
// api.mjs). Mock data only.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const MB = 'mb.lagos3@yannis.demo'
const HOM = 'hom.lagos@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()

async function clearRequests() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to write to ${db}`)
    const [admin] = await sql`SELECT id FROM users WHERE email = 'admin@demo.yannis'`
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('yannis.current_user_id', ${admin.id}, true)`
      await tx`UPDATE marketing_funding_requests r SET status = 'REJECTED' FROM users u
        WHERE u.id = r.requester_id AND u.email = ${MB} AND r.status = 'PENDING'`
      // Earlier takes' transfers the media buyer never confirmed: settle them so part 3 shows one.
      await tx`UPDATE marketing_funding f SET status = 'COMPLETED' FROM users u
        WHERE u.id = f.receiver_id AND u.email = ${MB} AND f.status = 'SENT'`
    })
  } finally {
    await sql.end()
  }
}
async function funding(s, email, { phone = false } = {}) {
  const { page } = s
  await s.signIn(email)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto('/admin/marketing/funding')
  await s.settle(3000)
  if (phone) await clearPhonePrompts(page, 5000)
}
async function requestFunds(s, c = {}) {
  const { page } = s
  await s.click(vis(page.locator('button', { hasText: 'Actions' })), 700)
  await s.click(vis(page.getByText('Request Funds', { exact: true })), 1400)
  if (c.form) await c.form()
  await s.type(page.getByLabel(/^Amount/), '500000', 70)
  const reason = page.getByLabel(/^Reason/)
  await reason.fill('')
  await s.type(reason, 'Scaling the NBS-23 campaign this week', 30)
  await s.click(vis(page.getByRole('button', { name: 'Submit Request' })), 400)
  await s.settle(2600)
}
// Open a row's action menu (the ⋮ at the end of the row), then pick an action.
async function rowAction(s, row, action) {
  const { page } = s
  await s.click(row.getByRole('button').last(), 900)
  await s.click(vis(page.getByRole('button', { name: action }).or(page.getByRole('menuitem', { name: action }))), 1400)
}

export default {
  id: '28',
  series: 'Marketing',
  title: 'Funding',
  subtitle: 'How ad money reaches you, and how you confirm or dispute it.',
  audience: 'Media Buyers and Heads of Marketing',
  signedInAs: 'Media Buyer and Head of Marketing (demo accounts)',
  endText: 'Mark funding received the day it lands. If it never arrived, dispute it: never leave it hanging.',
  next: '29 Leaderboard and team',

  parts: [
    {
      title: 'Ask for funds',
      who: 'Media Buyer',
      sub: 'Your balance, then Request Funds.',
      steps: ['Your balance', 'Request Funds', 'Amount and reason'],
      async run(s) {
        const { page } = s
        await clearRequests()
        await funding(s, MB)
        s.showtime()
        await s.caption('Funding: the money you spend on ads', 2600)
        await s.moveTo(vis(page.getByText('Current balance', { exact: true })))
        await s.caption('Current balance: what you received, minus the spend you logged', 3000)
        await s.caption('Running low? Step 1: Actions, then Request Funds', 300)
        await requestFunds(s, {
          form: () => s.caption('Step 2: it goes to your Head of Marketing. Give the amount and say why', 300),
        })
        await s.caption('Your request is pending. Your Head of Marketing is told', 2800)
      },
    },
    {
      title: 'Send the funds',
      who: 'Head of Marketing',
      sub: 'Pay first, then approve the request.',
      steps: ['Pending Requests', 'Approve', 'Approve & notify'],
      async run(s) {
        const { page } = s
        await funding(s, HOM)
        s.showtime()
        await s.caption('The Head of Marketing sees every request. Step 1: click Pending Requests', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: /^Pending Requests/ })), 400)
        await s.settle(2200)
        const row = vis(page.locator('main tbody tr', { hasText: 'Pending' }))
        await s.moveTo(row)
        await s.caption('Who asked, how much, and why', 2600)
        await s.caption('Send the money by bank transfer first. Step 2: then approve it here', 300)
        await rowAction(s, row, /^Approve/)
        await s.caption('You can change the amount and attach the receipt', 3000)
        await s.click(vis(page.getByRole('button', { name: 'Approve & notify' })), 400)
        await s.settle(2600)
        await s.caption('Sent. It leaves your balance, and the Media Buyer is told to confirm it', 3000)
      },
    },
    {
      title: 'Confirm it arrived',
      who: 'Media Buyer',
      sub: 'Mark it received, or dispute it.',
      steps: ['Pending Mark-Received', 'Received', 'Or dispute'],
      async run(s) {
        const { page } = s
        await funding(s, MB)
        s.showtime()
        await s.caption('Back with the Media Buyer. Step 1: click Pending Mark-Received', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: /^Pending Mark-Received/ })), 400)
        await s.settle(2200)
        const row = vis(page.locator('main tbody tr', { hasText: 'Sent' }))
        await s.moveTo(row)
        await s.caption('Check your bank. Did the money land? Step 2: mark it received', 300)
        await s.click(row.getByRole('button').last(), 900)
        await s.moveTo(vis(page.getByRole('button', { name: 'Dispute', exact: true }).or(page.getByRole('menuitem', { name: 'Dispute', exact: true }))))
        await s.caption('If it never arrived, Dispute it and say why. Never mark money you did not get', 3400)
        // Exact name: "Pending Mark-Received" (the tile) also contains "Received".
        await s.click(vis(page.getByRole('button', { name: 'Received', exact: true }).or(page.getByRole('menuitem', { name: 'Received', exact: true }))), 1200)
        await s.caption('It asks once more. You can only do this once for each transfer', 300)
        await s.click(vis(page.getByRole('button', { name: 'Mark as received', exact: true })), 400)
        await s.settle(2600)
        await s.moveTo(vis(page.getByText('Current balance', { exact: true })))
        await s.caption('Received. Your balance goes up, and you can log spend against it', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Ask for funds on your phone',
      who: 'Media Buyer',
      sub: 'Actions, Request Funds, amount and reason.',
      steps: ['Request Funds', 'Submit'],
      async run(s) {
        await clearRequests()
        await funding(s, MB, { phone: true })
        s.showtime()
        await s.caption('Your balance first. To ask for more: Actions, then Request Funds', 300)
        await requestFunds(s, {
          form: () => s.caption('Amount, and what it is for', 300),
        })
        await s.caption('Sent to your Head of Marketing', 2600)
        await sleep(300)
      },
    },
  ],
}
