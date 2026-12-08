// 60: Importing data (Super Admin).
// Part 1: Data > Import > Orders: a spreadsheet of past orders, imported in the background.
// Part 2: Products > Import: new products from a spreadsheet, checked row by row first.
// (Staff import is in video 51.)
// The order file is written fresh each take with new Order IDs (re-importing an ID overwrites
// that order, so a repeat take would show "updated" instead of "created"). The product take
// removes the two demo products first. Mock data only: made-up customers and numbers.
// Found while building it (fixed on fix/closer-dashboard-call-history): em dashes and status
// codes in the import template help sheets.
import { createRequire } from 'node:module'
import { writeFileSync, mkdirSync } from 'node:fs'
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const require = createRequire(new URL('../../../packages/shared/package.json', import.meta.url))
const postgres = require('postgres')

const ADMIN = 'admin@demo.yannis'
const OUT = new URL('../out/', import.meta.url).pathname
const PRODUCTS = ['Demo Herbal Tea', 'Demo Body Cream']
const vis = (loc) => loc.filter({ visible: true }).first()

/** Five made-up Lagos orders: media buyer USR-11 (Lagos), closer USR-33 (Lagos), products PDT-2/4/14. */
function orderFile() {
  mkdirSync(OUT, { recursive: true })
  const take = Date.now().toString(36).slice(-5).toUpperCase()
  const today = new Date()
  const d = `${today.getMonth() + 1}/${today.getDate()}/${today.getFullYear()}`
  const head = 'Order ID,Date,Name,Phone Number,Address,State,Product ID,Quantity,Cost,Status,Media Buyer ID,CS ID'
  const rows = [
    ['Bisi Lawal', '08030000101', '14 Allen Avenue, Ikeja', 'PDT-14', 1, 60000],
    ['Tunde Bello', '08030000102', '3 Akin Adesola, Victoria Island', 'PDT-4', 2, 70000],
    ['Ngozi Eze', '08030000103', '22 Herbert Macaulay, Yaba', 'PDT-2', 1, 45000],
    ['Kemi Salami', '08030000104', '8 Awolowo Road, Ikoyi', 'PDT-14', 1, 60000],
    ['Efe Okoro', '08030000105', '5 Ago Palace Way, Okota', 'PDT-4', 1, 35000],
  ].map((r, i) => [`DEMO-IMP-${take}-${i + 1}`, d, r[0], r[1], `"${r[2]}"`, 'Lagos', r[3], r[4], r[5], 'Pending', 'USR-11', 'USR-33'].join(','))
  const file = `${OUT}demo-orders-import.csv`
  writeFileSync(file, [head, ...rows].join('\n') + '\n')
  return file
}
function productFile() {
  mkdirSync(OUT, { recursive: true })
  const file = `${OUT}demo-products-import.csv`
  writeFileSync(file, [
    'name,base_price,cost_price,description',
    `${PRODUCTS[0]},25000,9000,Calming herbal tea (demo product)`,
    `${PRODUCTS[1]},18000,6500,Shea body cream (demo product)`,
  ].join('\n') + '\n')
  return file
}
async function resetProducts() {
  const sql = postgres({ host: '/tmp', database: 'yannis_demo', ssl: false, onnotice: () => {} })
  try {
    const [{ db }] = await sql`SELECT current_database() AS db`
    if (db !== 'yannis_demo') throw new Error(`refusing to touch ${db}`)
    await sql`DELETE FROM products WHERE name IN ${sql(PRODUCTS)}`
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

export default {
  id: '60',
  series: 'Leadership and admin',
  title: 'Importing data',
  subtitle: 'Orders and products from a spreadsheet.',
  audience: 'Admins',
  signedInAs: 'Super Admin (demo account)',
  endText: 'Start from the template. Every row is checked, and an Order ID never creates the same order twice.',
  next: '61 Companies, branches and countries',

  parts: [
    {
      title: 'Import orders',
      who: 'Admin',
      sub: 'Past orders from another system.',
      steps: ['Template', 'Choose file', 'Match columns', 'Start import'],
      async run(s) {
        const { page } = s
        const file = orderFile()
        await open(s, '/admin/data/import')
        s.showtime()
        await s.caption('Data, then Import: bring orders in from another system', 3000)
        await s.click(vis(page.locator('main').getByText('Orders', { exact: true })), 400)
        await s.settle(3500)
        await s.moveTo(vis(page.getByRole('button', { name: 'Download template' })))
        await s.caption('Step 1: Download template. A second sheet explains every column', 3200)
        await s.caption('Step 2: Choose file: Excel or CSV', 300)
        await page.locator('main input[type=file]').first().setInputFiles(file)
        await s.settle(3000)
        await s.moveTo(vis(page.locator('main').getByText('Unique ID column', { exact: false })))
        await s.caption('Step 3: each column is matched for you. Check them; Order ID is the key', 3400)
        await s.caption('Importing the same Order ID again updates that order. It never makes a copy', 3200)
        await s.caption('Step 4: Start import', 300)
        await s.click(vis(page.getByRole('button', { name: 'Start import' })), 400)
        await s.settle(8000)
        await s.caption('It runs in the background. You can pause, continue or retry failed rows', 3200)
        await s.moveTo(vis(page.locator('main').getByText('Recent imports', { exact: true })))
        await s.caption('Every import is kept: how many rows came in, and any that failed', 2800)
      },
    },
    {
      title: 'Import products',
      who: 'Admin',
      sub: 'Checked row by row before anything is saved.',
      steps: ['Choose file', 'Check rows', 'Import'],
      async run(s) {
        const { page } = s
        await resetProducts()
        const file = productFile()
        await open(s, '/admin/products/import')
        s.showtime()
        await s.caption('Products, then Import: many products at once', 2800)
        await s.caption('Step 1: Choose file', 300)
        await page.locator('input[type=file]').first().setInputFiles(file)
        await s.settle(2500)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('Step 2: every row is checked. Fix anything in red right here', 3200)
        await s.caption('Step 3: Import', 300)
        await s.click(vis(page.getByRole('button', { name: /^Import \d+ product/ })), 400)
        await s.settle(5000)
        await s.caption('Imported. Add stock and offers to sell them, videos 23 and 31', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Imports on your phone',
      who: 'Admin',
      sub: 'Follow an import anywhere.',
      steps: ['Imports'],
      async run(s) {
        await open(s, '/admin/data/import/orders', { phone: true })
        s.showtime()
        await s.caption('On a phone: follow your imports and how far each got', 3000)
        await s.scroll(500, 80, 40) // the phone recorder writes no frames while the screen is still
        await sleep(1500)
      },
    },
  ],
}
