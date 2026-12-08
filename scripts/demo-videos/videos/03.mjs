// 03: Switching branch, company and country.
// Recorded as the demo Super Admin (the only role that sees all three switchers), with a short
// last part as the demo CS Closer to show what staff with one branch see. Mock data only.
import { sleep } from '../lib.mjs'
import { CLOSER, visible, skipOnboarding, clearPhonePrompts } from './common.mjs'

const ADMIN = 'admin@demo.yannis'
const vis = (loc) => loc.filter({ visible: true }).first()
// Header button showing the company or branch in view.
const scopeButton = (page) => vis(page.locator('header button').filter({ hasText: /Yannis Marketing|Lagos Branch|2B21|branches/ }))
const branchBox = (page) => page.getByText('FILTER BRANCHES').filter({ visible: true }).first().locator('xpath=ancestor::div[2]')

/** Phone: Apply reloads the page. On the demo (dev) server the reload can stall on the loading
 *  screen, so wait for it to clear and reload once if it does not. */
async function afterReload(s) {
  const splash = s.page.getByLabel('Loading Yannis EOSE')
  await sleep(1500)
  if (!(await splash.waitFor({ state: 'hidden', timeout: 20000 }).then(() => true, () => false))) {
    await s.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {})
    await splash.waitFor({ state: 'hidden', timeout: 20000 }).catch(() => {})
  }
  await s.settle(1500)
}

async function ordersPage(s, email = ADMIN) {
  await s.signIn(email)
  await s.goto('/admin/sales/orders')
  await s.settle(1500)
  await skipOnboarding(s.page)
}

export default {
  id: '03',
  series: 'Getting started',
  title: 'Switching branch, company and country',
  subtitle: 'Choose which branches, company and country you are looking at, and what changes when you do.',
  audience: 'Managers, heads of department and admins (staff with one branch: see part 4)',
  signedInAs: 'Demo Admin, Super Admin (demo account); part 4: Adaeze Okafor, CS Closer',
  endText: 'Always check the branch and country buttons at the top before you read a number or export a report: they decide what you are looking at.',
  next: '04 Checking your attendance',

  parts: [
    {
      title: 'Choose your branches',
      who: 'Super Admin',
      sub: 'Look at one branch, a few, or the whole company. Every number and list follows your choice.',
      steps: ['The branch button', 'Pick branches', 'Apply', 'Back to all'],
      async run(s) {
        const { page } = s
        await ordersPage(s)
        s.showtime()
        await s.moveTo(scopeButton(page))
        await s.caption('This button shows what you are looking at. Right now: the whole Yannis Marketing company', 3400)
        await s.caption('Step 1: click it', 400)
        await s.click(scopeButton(page), 1200)
        await s.caption('Each company is listed with how many branches it has. Click the arrow to see them', 500)
        await s.click(vis(page.getByRole('button', { name: /^Yannis Marketing\s*\(8\)/ })), 1800)
        await s.caption('Ticked branches are included. Untick the company to clear them all', 500)
        await s.click(branchBox(page).locator('input').first(), 1500)
        await s.caption('Step 2: tick only the branches you want. Here, just Lagos', 500)
        await s.click(vis(branchBox(page).getByText('Lagos Branch', { exact: true })), 1500)
        await s.caption('Step 3: click Apply', 400)
        await s.click(vis(page.getByRole('button', { name: 'Apply' })), 400)
        await s.settle(2000)
        await s.caption('The button now says Lagos Branch, and the numbers and orders are Lagos only', 3600)
        await s.caption('Step 4: to see everything again, tick the company and Apply', 400)
        await s.click(scopeButton(page), 1000)
        await s.click(branchBox(page).locator('input').first(), 1000)
        await s.click(vis(page.getByRole('button', { name: 'Apply' })), 400)
        await s.settle(2000)
        await s.caption('Back to the whole company', 2400)
      },
    },
    {
      title: 'Switch company',
      who: 'Super Admin',
      sub: 'Yannis Marketing and 2B21 are kept apart. You look at one company at a time.',
      steps: ['Open the list', 'Tick the company', 'Apply', 'Switch back'],
      async run(s) {
        const { page } = s
        await ordersPage(s)
        s.showtime()
        await s.caption('Admins can see more than one company. Only admins get this choice', 3000)
        await s.caption('Step 1: open the branch button', 400)
        await s.click(scopeButton(page), 1200)
        await s.caption('Step 2: tick 2B21', 400)
        await s.click(branchBox(page).locator('input').last(), 1600)
        await s.caption('Step 3: click Apply', 400)
        await s.click(vis(page.getByRole('button', { name: 'Apply' })), 400)
        await s.settle(2200)
        await s.caption('Now everything is 2B21: its branches, its orders, its numbers', 3400)
        await s.caption('Companies never mix. Order numbers even start with the company code', 3400)
        await s.caption('Step 4: switch back the same way', 400)
        await s.click(scopeButton(page), 1000)
        await s.click(branchBox(page).locator('input').first(), 1200)
        const apply = vis(page.getByRole('button', { name: 'Apply' }))
        await s.moveTo(apply)
        await apply.click({ force: true, timeout: 10000 }) // a plain click once hung here for minutes
        await s.settle(2000)
        await s.caption('Back on Yannis Marketing', 2400)
      },
    },
    {
      title: 'Switch country',
      who: 'Super Admin',
      sub: 'Look at one country at a time: Nigeria, Ghana, Kenya, Tanzania or Zambia.',
      steps: ['The country button', 'Pick a country', 'Apply', 'All countries'],
      async run(s) {
        const { page } = s
        await ordersPage(s)
        s.showtime()
        const country = vis(page.getByRole('button', { name: 'Country' }))
        await s.moveTo(country)
        await s.caption('The country button shows which countries you are looking at', 3000)
        await s.caption('Step 1: click it', 400)
        await s.click(country, 1200)
        await s.caption('Step 2: pick a country. Here, Ghana', 400)
        await s.click(vis(page.getByText('Ghana', { exact: true })), 1200)
        await s.caption('Step 3: click Apply', 400)
        await s.click(vis(page.getByRole('button', { name: 'Apply' })), 400)
        await s.settle(2200)
        await s.caption('Only Ghana orders now, with amounts in cedis (GH₵)', 3400)
        await s.caption('Each order always shows its own currency', 3000)
        await s.caption('Step 4: pick All countries and Apply to see everything again', 400)
        await s.click(country, 1000)
        await s.click(vis(page.getByText('All countries', { exact: true }).last()), 900)
        await s.click(vis(page.getByRole('button', { name: 'Apply' })), 400)
        await s.settle(2000)
        await s.caption('Back to every country', 2400)
      },
    },
    {
      title: 'If you work in one branch',
      who: 'Closer',
      sub: 'Most staff belong to one branch and one country. There is nothing to switch.',
      steps: ['Your branch', 'Ask your head'],
      async run(s) {
        const { page } = s
        await s.signIn(CLOSER)
        await s.goto('/admin')
        await s.settle(1500)
        await skipOnboarding(page)
        s.showtime()
        await s.moveTo(vis(page.getByText('Ile-Ife Branch')))
        await s.caption('Signed in as a CS Closer: the header just shows your branch, Ile-Ife', 3400)
        await s.caption('You only see your own branch, so there is nothing to switch', 3000)
        await s.caption('Moved to another branch or country? Your head of department or HR updates it for you', 3600)
      },
    },
  ],

  // ── Mobile video: Android emulator, Chrome. ──
  mobileParts: [
    {
      title: 'Branches and company on your phone',
      who: 'Super Admin',
      sub: 'On a phone, the switchers are under your initial at the top right.',
      steps: ['Your initial', 'Branch', 'Apply'],
      async run(s) {
        const { page } = s
        await s.signIn(ADMIN)
        await s.goto('/admin/sales/orders')
        await s.settle(1500)
        await clearPhonePrompts(page, 5000)
        s.showtime()
        await s.caption('Step 1: tap your initial at the top right', 300)
        await s.click(vis(page.getByRole('button', { name: 'Account menu' })), 1500)
        await s.scroll(500)
        await s.caption('Branch lists each company. Tap the arrow to see its branches', 300)
        await s.click(vis(page.getByRole('button', { name: /^Yannis Marketing\s*\(8\)/ })), 1600)
        await s.caption('Step 2: untick the company, then tick only the branches you want', 300)
        const sheet = page.getByRole('dialog').last()
        await s.click(sheet.locator('input').first(), 1000)
        await s.click(vis(sheet.getByText('Lagos Branch', { exact: true })), 1400)
        await s.caption('Step 3: tap Apply under Branch', 300)
        await s.click(sheet.getByRole('button', { name: 'Apply' }).last(), 400)
        await afterReload(s)
        await s.caption('Now you only see Lagos orders and numbers', 3000)
        await s.caption('Admins can also tick 2B21 here to switch company', 2800)
      },
    },
    {
      title: 'Country on your phone',
      who: 'Super Admin',
      sub: 'Pick one country, or All countries, from the same menu.',
      steps: ['Your initial', 'Country', 'Apply'],
      async run(s) {
        const { page } = s
        await s.signIn(ADMIN)
        await s.goto('/admin/sales/orders')
        await s.settle(1500)
        await clearPhonePrompts(page, 5000)
        s.showtime()
        await s.caption('Step 1: tap your initial', 300)
        await s.click(vis(page.getByRole('button', { name: 'Account menu' })), 1500)
        await s.caption('Step 2: under Country, tap Ghana', 300)
        const sheet = page.getByRole('dialog').last()
        await s.click(vis(sheet.getByRole('button', { name: /Ghana/ })), 1200)
        await s.caption('Step 3: tap Apply under Country', 300)
        await s.click(sheet.getByRole('button', { name: 'Apply' }).first(), 400)
        await afterReload(s)
        await s.scroll(500)
        await s.caption('Only Ghana orders, in cedis (GH₵)', 3000)
        await s.caption('Pick All countries the same way to see everything again', 3000)
      },
    },
    {
      title: 'If you work in one branch',
      who: 'Closer',
      sub: 'Most staff have one branch and nothing to switch.',
      steps: ['Your initial', 'Your branch'],
      async run(s) {
        const { page } = s
        await s.signIn(CLOSER)
        await s.goto('/admin')
        await s.settle(1500)
        await clearPhonePrompts(page, 5000)
        s.showtime()
        await s.caption('Signed in as a CS Closer. Tap your initial', 300)
        await s.click(vis(page.getByRole('button', { name: 'Account menu' })), 1500)
        await s.caption('Your branch is shown here. There is nothing to switch', 3200)
        await s.caption('Moved branch or country? Your head of department or HR updates it for you', 3400)
      },
    },
  ],
}
