// 64: Roles and permissions (Super Admin).
// Part 1: Role templates: one built-in template per role, and what it allows.
// Part 2: a custom template: name, tick permissions, create.
// (Giving one person an extra permission is on their user page, video 51; requests, video 05.)
// Each take removes the demo custom template first. Mock data only.
// Found while building it (fixed on fix/closer-dashboard-call-history): the table showed raw codes
// (system_TPL_MANAGER, TPL_MANAGER); the create dialog asked for a slug by hand and mentioned the
// API's permissionCodes list; the heading did not match the menu.
// Owner question: built-in templates are reset from code on every API start, so "Edit perms"
// on one is undone at the next deploy, and an edit does not restamp existing users.
import { createRequire } from 'node:module'
import { execSync } from 'node:child_process'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const ADMIN = 'admin@demo.yannis'
const NAME = 'Demo Team Lead'
const vis = (loc) => loc.filter({ visible: true }).first()

async function reset() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to touch ${db}`)
    const ids = (await sql`SELECT id FROM role_templates WHERE name = ${NAME}`).map((r) => r.id)
    if (ids.length) {
      await sql`DELETE FROM role_template_permissions WHERE role_template_id IN ${sql(ids)}`
      await sql`DELETE FROM role_templates WHERE id IN ${sql(ids)}`
    }
  } finally {
    await sql.end()
  }
  // The template list is cached in Redis (db 7 on the demo stack): clear it so the page shows the reset.
  execSync("redis-cli -n 7 --scan --pattern 'cache:roleTemplates:*' | xargs -r redis-cli -n 7 del", { stdio: 'ignore', shell: '/bin/bash' })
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

export default {
  id: '64',
  series: 'Leadership and admin',
  title: 'Roles and permissions',
  subtitle: 'What each role can see and do.',
  audience: 'Admins',
  signedInAs: 'Super Admin (demo account)',
  endText: 'Each role has a built-in template. Custom templates and per-person grants cover everything else.',
  next: '65 Audit log',

  parts: [
    {
      title: 'Role templates',
      who: 'Admin',
      sub: 'One template for each role.',
      steps: ['Templates', 'What one allows'],
      async run(s) {
        const { page } = s
        await reset()
        await open(s, '/admin/settings/role-templates')
        s.showtime()
        await s.caption('Settings, then Role templates: what each role is allowed to do', 3200)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('One built-in template for each role: Closer, Head of CS, Media Buyer and the rest', 3400)
        await s.caption('Open one. Here, Head of CS', 300)
        await s.click(vis(page.locator('main tr', { hasText: 'Head of CS' }).getByRole('button', { name: 'View' })), 900)
        await s.settle(2500)
        await s.caption('Every permission, grouped by area. Ticked means allowed', 3200)
        await s.scroll(300)
        await s.caption('Built-in templates follow the app’s role rules. To give one person more, use their user page', 3400)
        await page.keyboard.press('Escape')
        await sleep(600)
        await s.click(vis(page.getByRole('tab', { name: 'Permission catalog' }).or(page.getByRole('button', { name: /^Permission catalog/ }))), 400)
        await s.settle(2000)
        await s.caption('Permission catalog: every permission in the app, and what it does', 3000)
      },
    },
    {
      title: 'A custom template',
      who: 'Admin',
      sub: 'For a job that is not a standard role.',
      steps: ['Name', 'Tick permissions', 'Create'],
      async run(s) {
        const { page } = s
        await reset()
        await open(s, '/admin/settings/role-templates')
        s.showtime()
        await s.caption('Step 1: Actions, then New template', 300)
        await s.click(vis(page.locator('main button', { hasText: 'Actions' })), 600)
        await s.click(vis(page.getByRole('button', { name: 'New template', exact: true })), 900)
        const dlg = vis(page.getByRole('dialog'))
        await s.type(dlg.getByLabel('Name', { exact: true }), NAME, 40)
        await s.moveTo(vis(dlg.getByLabel('Key', { exact: true })))
        await s.caption('The key fills itself from the name', 2400)
        await s.caption('Step 2: tick what it allows. Search to find a permission fast', 300)
        const search = vis(dlg.locator('input[placeholder="Search permissions"]'))
        await s.moveTo(search)
        await search.fill('orders')
        await s.settle(1500)
        await s.click(vis(dlg.locator('input[type=checkbox]')), 600)
        await s.caption('Ticking a group ticks every permission in it', 2800)
        await s.caption('Step 3: Create', 300)
        await s.click(vis(dlg.getByRole('button', { name: /^Create/ })), 400)
        await s.settle(2500)
        await s.moveTo(vis(page.locator('main tr', { hasText: NAME })))
        await s.caption('Created, as Custom. Give it to people from their user page, video 51', 3200)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Roles on your phone',
      who: 'Admin',
      sub: 'Check any template.',
      steps: ['Templates'],
      async run(s) {
        await open(s, '/admin/settings/role-templates', { phone: true })
        s.showtime()
        await s.caption('Role templates on a phone: tap one to see what it allows', 3000)
        await s.scroll(500, 80, 40) // the phone recorder writes no frames while the screen is still
        await sleep(1500)
      },
    },
  ],
}
