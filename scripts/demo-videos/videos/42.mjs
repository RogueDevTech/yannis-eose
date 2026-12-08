// 42: Disbursements and marketing funding (Head of Marketing asks, Finance sends, Head of Marketing
// confirms; then Finance's view of who holds what).
// Money flows Finance -> Head of Marketing -> Media Buyer (the second leg is video 28).
// Part 1: the Head of Marketing requests funds from Finance. Part 2: Finance pays by bank transfer,
// then approves the request on Disbursements. Part 3: the Head of Marketing marks it received.
// Part 4: Finance: Recipient balances (received, spent, balance) and a recipient's ledger.
// Parts run in order. Part 1 first settles requests and transfers left by earlier takes.
// Found while building it (fixed on fix/closer-dashboard-call-history): the request form
// preselected a Super Admin as "Finance", so the request never reached the Finance Officer.
// Mock data only.
import { createRequire } from 'node:module'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const HOM = 'hom.lagos@yannis.demo'
const FIN = 'finance@yannis.demo'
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
        WHERE u.id = r.requester_id AND u.email = ${HOM} AND r.status = 'PENDING'`
      await tx`UPDATE marketing_funding f SET status = 'COMPLETED' FROM users u
        WHERE u.id = f.receiver_id AND u.email = ${HOM} AND f.status = 'SENT'`
    })
  } finally {
    await sql.end()
  }
}
async function open(s, email, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(email)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3200)
  if (phone) await clearPhonePrompts(page, 5000)
}
async function requestFunds(s, c = {}) {
  const { page } = s
  await s.click(vis(page.locator('button', { hasText: 'Actions' })), 700)
  await s.click(vis(page.getByText('Request Funds', { exact: true })), 1400)
  if (c.form) await c.form()
  await s.type(page.getByLabel(/^Amount/), '3000000', 70)
  const reason = page.getByLabel(/^Reason/)
  await reason.fill('')
  await s.type(reason, 'Ad budget for the Lagos team, second half of December', 30)
  await s.click(vis(page.getByRole('button', { name: 'Submit Request' })), 400)
  await s.settle(2600)
}

export default {
  id: '42',
  series: 'Finance',
  title: 'Disbursements and marketing funding',
  subtitle: 'How ad money goes from Finance to marketing, and who holds what.',
  audience: 'Finance and Heads of Marketing',
  signedInAs: 'Finance and Head of Marketing (demo accounts)',
  endText: 'Pay first, then approve. Every naira sent must be marked received, or disputed.',
  next: '43 Expenses',

  parts: [
    {
      title: 'Ask Finance for funds',
      who: 'Head of Marketing',
      sub: 'Request Funds goes to Finance.',
      steps: ['Request Funds', 'Amount and reason'],
      async run(s) {
        const { page } = s
        await clearRequests()
        await open(s, HOM, '/admin/marketing/funding')
        s.showtime()
        await s.caption('The Head of Marketing’s funding page: the team’s ad money', 2800)
        await s.caption('To get more from Finance: Actions, then Request Funds', 300)
        await requestFunds(s, {
          form: async () => {
            await s.moveTo(vis(page.getByText('Request from', { exact: true })))
            await s.caption('It goes to Finance. Give the amount and say what it is for', 300)
          },
        })
        await s.caption('Pending. Finance is told', 2400)
      },
    },
    {
      title: 'Send the money',
      who: 'Finance',
      sub: 'Pay first, then approve.',
      steps: ['Funding requests', 'Approve'],
      async run(s) {
        const { page } = s
        await open(s, FIN, '/admin/finance/disbursements')
        s.showtime()
        await s.caption('Disbursements: every naira Finance sends to marketing', 2800)
        await s.caption('Step 1: Funding requests', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: /^Funding requests/ })), 400)
        await s.settle(2200)
        const row = vis(page.locator('main tbody tr', { hasText: 'Pending' }))
        await s.moveTo(row)
        await s.caption('Who asked, how much, and why', 2400)
        await s.caption('Pay it by bank transfer first. Step 2: then approve it here', 300)
        await s.click(vis(row.getByRole('button', { name: 'Approve', exact: true })), 1400)
        await s.caption('Put the amount you actually sent, if it is different', 2800)
        await s.click(vis(page.getByRole('dialog').getByRole('button', { name: 'Approve & notify' })), 400)
        await s.settle(2600)
        await s.caption('Sent. The Head of Marketing is told to confirm it arrived', 3000)
      },
    },
    {
      title: 'Confirm it arrived',
      who: 'Head of Marketing',
      sub: 'Mark it received, or dispute it.',
      steps: ['Pending Mark-Received', 'Received'],
      async run(s) {
        const { page } = s
        await open(s, HOM, '/admin/marketing/funding')
        s.showtime()
        await s.caption('Back with the Head of Marketing. Step 1: Pending Mark-Received', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: /^Pending Mark-Received/ })), 400)
        await s.settle(2200)
        const row = vis(page.locator('main tbody tr', { hasText: 'Sent' }))
        await s.moveTo(row)
        await s.caption('Check the bank. Step 2: mark it received, or dispute it if it never came', 300)
        await s.click(row.getByRole('button').last(), 900)
        await s.click(vis(page.getByRole('button', { name: 'Received', exact: true }).or(page.getByRole('menuitem', { name: 'Received', exact: true }))), 1200)
        await s.click(vis(page.getByRole('button', { name: 'Mark as received', exact: true })), 400)
        await s.settle(2600)
        await s.moveTo(vis(page.getByText('Current balance', { exact: true })))
        await s.caption('Received. It is now the team’s to send on to media buyers', 3000)
      },
    },
    {
      title: 'Who holds what',
      who: 'Finance',
      sub: 'Recipient balances and each ledger.',
      steps: ['Totals', 'Balances', 'Ledger'],
      async run(s) {
        const { page } = s
        await open(s, FIN, '/admin/finance/disbursements')
        s.showtime()
        await s.moveTo(vis(page.locator('main').getByText(/^Total disbursed/)))
        await s.caption('Totals: disbursed, waiting to be confirmed, requests, and disputes', 3000)
        await s.caption('Step 1: Recipient balances', 300)
        await s.click(vis(page.locator('main').getByRole('button', { name: /^Recipient balances/ })), 400)
        await s.settle(2200)
        const row = vis(page.locator('main tbody tr').first())
        await s.moveTo(row)
        await s.caption('Each person: what they received, what they spent on ads, and what is left', 3400)
        await s.caption('Step 2: Ledger shows every movement behind that balance', 300)
        await s.click(vis(row.getByRole('button', { name: 'Ledger' }).or(row.getByRole('link', { name: 'Ledger' }))), 400)
        await s.settle(3000)
        await s.caption('Money in, money out, and the running balance', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Disbursements on your phone',
      who: 'Finance',
      sub: 'Totals, then each transfer.',
      steps: ['Totals', 'Transfers'],
      async run(s) {
        await open(s, FIN, '/admin/finance/disbursements', { phone: true })
        s.showtime()
        await s.caption('Disbursements on a phone: the totals first', 2600)
        await s.caption('Then every transfer, newest first', 300)
        await s.scroll(700, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
