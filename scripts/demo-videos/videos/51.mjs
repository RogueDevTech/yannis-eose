// 51: Adding staff (HR Manager).
// Part 1: Add User: pick the role first (its permissions come with it), name, email, branches,
// primary branch, phone; the account is Pending until the person first signs in (a password is
// emailed). Sensitive roles (Admin, Finance) go to the Super Admin for approval instead.
// Part 2: Staff in several countries: a Media Buyer for Nigeria, Ghana and Kenya. The phone has
// its own country (it used to follow the first country ticked, so a Nigerian got +233).
// Part 3: Import users from a spreadsheet: download the template, choose the file, check the
// preview, import.
// Found while building it (fixed on fix/closer-dashboard-call-history): role names read
// "Cs Closer", "Tpl Manager", "Hr Manager" outside the role picker; em dashes in the import help;
// imported phones that lost their leading 0 (as spreadsheets do) failed with no visible reason;
// the import preview pushed the page sideways. On fix/users-history-delete: Delete pending invite
// never deleted anything (users history trigger cancelled every delete since Aug 13).
// Each take resets: the demo invites are deleted in the app (Delete pending invite).
// Mock data only: demo names, emails and phone numbers.
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { sleep } from '../lib.mjs'
import { asUser } from '../api.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const HR = 'hr@yannis.demo'
const DEMO_EMAILS = ['closer.two@yannis.demo', 'buyer.one@yannis.demo', 'closer.three@yannis.demo', 'buyer.multi@yannis.demo']
const CSV = fileURLToPath(new URL('../assets/demo-users-import.csv', import.meta.url))
const vis = (loc) => loc.filter({ visible: true }).first()

async function reset() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  let ids
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to touch ${db}`)
    ids = (await sql`SELECT id FROM users WHERE email IN ${sql(DEMO_EMAILS)} AND status = 'PENDING'`).map((r) => r.id)
  } finally {
    await sql.end()
  }
  const hr = await asUser(HR)
  for (const id of ids) await hr('users.deletePending', { userId: id })
}
async function open(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(HR)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3500)
  if (phone) await clearPhonePrompts(page, 5000)
}
async function pickListbox(s, trigger, option) {
  const { page } = s
  await s.click(trigger, 600)
  await s.click(vis(page.getByRole('option', { name: option, exact: true })), 500)
}

export default {
  id: '51',
  series: 'HR and payroll',
  title: 'Adding staff',
  subtitle: 'One person at a time, or a whole spreadsheet.',
  audience: 'HR and admins',
  signedInAs: 'HR Manager (demo account)',
  endText: 'Pick the role first: it brings the right permissions. New staff stay Pending until they first sign in.',
  next: '52 Staff onboarding documents',

  parts: [
    {
      title: 'Add one person',
      who: 'HR Manager',
      sub: 'Role, details, branches, phone.',
      steps: ['Role', 'Details', 'Branches', 'Create'],
      async run(s) {
        const { page } = s
        await reset()
        await open(s, '/hr/users')
        s.showtime()
        await s.caption('Users: everyone on the team, their role and branches', 2800)
        await s.caption('Step 1: Add User, then pick the role first', 300)
        await s.goto('/hr/users/new')
        await s.settle(3000)
        await pickListbox(s, vis(page.locator('main button[aria-haspopup=listbox]')), 'Sales Closer')
        await s.settle(1200)
        await s.moveTo(vis(page.locator('main').getByText('Permissions', { exact: true })))
        await s.caption('The role brings its permissions. Open this panel to add or remove one', 3400)
        await s.caption('Step 2: name and email. A password is emailed to them', 300)
        await s.type(page.locator('main input[name=name]'), 'Demo Closer Two', 40)
        await s.type(page.locator('main input[name=email]'), 'closer.two@yannis.demo', 30)
        await s.caption('Step 3: the branches they work in, and their main one', 300)
        await s.click(vis(page.locator('main label', { hasText: 'Lagos Branch' })), 400)
        await sleep(600)
        const primary = page.locator('main button[aria-haspopup=listbox]', { hasText: 'Select primary branch' })
        if (await primary.count()) await pickListbox(s, vis(primary), 'Lagos Branch')
        else await s.moveTo(vis(page.locator('main button[aria-haspopup=listbox]', { hasText: 'Lagos Branch' })))
        await s.moveTo(vis(page.locator('main').getByText('Order Capacity')))
        await s.caption('Closers also get an order capacity: how many orders they hold at once', 3200)
        const phone = vis(page.locator('main input[name=phone]').or(page.locator('main input[placeholder="7123456789"]')))
        await s.type(phone, '8100000101', 60)
        await s.caption('Step 4: their phone, then Create User', 300)
        await s.click(vis(page.getByRole('button', { name: 'Create User', exact: true })), 400)
        await s.settle(3500)
        await s.caption('Created. Pending until they first sign in', 2800)
        await s.caption('Admin and Finance roles go to the Super Admin to approve first', 3000)
      },
    },
    {
      title: 'Staff in several countries',
      who: 'HR Manager',
      sub: 'Countries they work on, and their own phone country.',
      steps: ['Role', 'Countries', 'Phone country', 'Create'],
      async run(s) {
        const { page } = s
        await reset()
        await open(s, '/hr/users/new')
        s.showtime()
        await s.caption('Some staff work on several countries, like a media buyer', 3000)
        await s.caption('Step 1: pick the role, then name and email', 300)
        await pickListbox(s, vis(page.locator('main button[aria-haspopup=listbox]')), 'Media Buyer')
        await s.settle(1200)
        await s.type(page.locator('main input[name=name]'), 'Demo Buyer Multi', 40)
        await s.type(page.locator('main input[name=email]'), 'buyer.multi@yannis.demo', 30)
        await s.click(vis(page.locator('main label', { hasText: 'Lagos Branch' })), 400)
        await sleep(600)
        const primary = page.locator('main button[aria-haspopup=listbox]', { hasText: 'Select primary branch' })
        if (await primary.count()) await pickListbox(s, vis(primary), 'Lagos Branch')
        await s.caption('Step 2: tick every country they work on', 300)
        for (const c of ['Ghana', 'Kenya', 'Nigeria']) {
          const box = page.getByRole('checkbox', { name: c, exact: true }).first()
          await box.scrollIntoViewIfNeeded()
          await s.moveTo(box)
          await box.check({ force: true })
          await sleep(500)
        }
        await s.caption('These are the countries they can see. Not where their phone is from', 3200)
        await s.caption('Step 3: their phone. Pick its country here', 300)
        const code = vis(page.getByLabel('Phone country code'))
        await code.scrollIntoViewIfNeeded()
        await s.moveTo(code)
        await s.caption('It starts on Nigeria. Change it for a Ghana or Kenya number', 3200)
        await s.type(vis(page.locator('#phone-local')), '8100000202', 60)
        await s.caption('Step 4: Create User', 300)
        await s.click(vis(page.getByRole('button', { name: 'Create User', exact: true })), 400)
        await s.settle(3500)
        await s.caption('Created, with a Nigerian number and three countries', 2800)
      },
    },
    {
      title: 'Import a spreadsheet',
      who: 'HR Manager',
      sub: 'Template, file, check, import.',
      steps: ['Template', 'Choose file', 'Import'],
      async run(s) {
        const { page } = s
        await open(s, '/hr/users/import')
        s.showtime()
        await s.caption('Import users: many people at once from a spreadsheet', 2800)
        await s.moveTo(vis(page.getByRole('button', { name: /Download template/ })))
        await s.caption('Step 1: Download template. It lists every role and branch you can use', 3200)
        await s.caption('Step 2: fill it in, then Choose file', 300)
        await page.locator('input[type=file]').first().setInputFiles(CSV)
        await s.settle(2500)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('Each row is checked before anything is created. Fix any in red', 3200)
        await s.caption('Step 3: Import', 300)
        await s.click(vis(page.getByRole('button', { name: /^Import \d+ user/ })), 400)
        await s.settle(5000)
        await s.caption('Imported. Each person gets their own sign-in email', 2800)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Staff on your phone',
      who: 'HR Manager',
      sub: 'Find anyone fast.',
      steps: ['Users'],
      async run(s) {
        await open(s, '/hr/users', { phone: true })
        s.showtime()
        await s.caption('Users on a phone: tap anyone to see their details', 3000)
        await s.scroll(500, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
