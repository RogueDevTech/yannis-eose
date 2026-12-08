// 33: Transferring stock (Stock Manager sends, 3PL Manager sees it arrive).
// Part 1: Transfers > Record transfer: from the Lagos warehouse to a delivery partner's location,
// one line per product. A Stock Manager's transfer needs no approval: the stock moves at once
// (CEO 2026-05-25). Part 2: the delivery partner's 3PL Manager sees the units in their own
// Inventory, with the transfer on the Transfers tab. Mock data only (demo 3PL account
// tpl.osun@yannis.demo, created for these videos).
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const STOCK = 'stock1@yannis.demo'
const TPL = 'tpl.osun@yannis.demo'
const DEST = 'OSUN ONDO EKITI'
const vis = (loc) => loc.filter({ visible: true }).first()

async function open(s, email, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(email)
  if (!phone) {
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3000)
  if (phone) await clearPhonePrompts(page, 5000)
}
// Searchable pickers: open, type to narrow the list, pick.
async function pick(s, trigger, search, option) {
  const { page } = s
  await s.click(trigger, 600)
  await page.keyboard.type(search, { delay: 80 })
  await sleep(600)
  await s.click(vis(page.getByRole('option', { name: option })), 500)
}

export default {
  id: '33',
  series: 'Stock',
  title: 'Transferring stock',
  subtitle: 'Move stock from the warehouse to a delivery partner, or between locations.',
  audience: 'Stock Managers and 3PL Managers',
  signedInAs: 'Stock Manager and 3PL Manager (demo accounts)',
  endText: 'Every unit that moves is on record: who sent it, where, and when.',
  next: '34 Sending an order for delivery',

  parts: [
    {
      title: 'Send stock',
      who: 'Stock Manager',
      sub: 'From, to, products and quantities.',
      steps: ['Record transfer', 'From and to', 'Products', 'Save'],
      async run(s) {
        const { page } = s
        await open(s, STOCK, '/admin/transfers')
        s.showtime()
        await s.caption('Stock Transfers: every move between locations', 2600)
        await s.caption('Step 1: Actions, then Record transfer', 300)
        await s.click(vis(page.locator('button', { hasText: 'Actions' })), 700)
        await s.click(vis(page.getByRole('button', { name: 'Record transfer' })), 1400)
        await s.caption('Step 2: where it leaves from, and where it goes', 300)
        await pick(s, page.locator('#transfer-from-location'), 'Lagos Main', /Lagos Main Warehouse/)
        await pick(s, page.locator('#transfer-to-location'), 'OSUN', new RegExp(DEST))
        await s.caption('Here: the Lagos warehouse to a delivery partner in Osun', 2600)
        await s.caption('Step 3: each product and how many units', 300)
        await pick(s, page.locator('#transfer-product-0'), 'NBS', /^NBS-23/)
        await s.type(vis(page.getByPlaceholder('Units', { exact: true })), '100', 90)
        await s.caption('More products? Add another product', 2400)
        await s.caption('Step 4: Save transfer', 300)
        await s.click(vis(page.getByRole('button', { name: 'Save transfer' })), 400)
        await s.settle(3000)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('Done. From a Stock Manager it needs no approval: the stock has moved', 3200)
      },
    },
    {
      title: 'The partner sees it',
      who: '3PL Manager',
      sub: 'The delivery partner’s own Inventory.',
      steps: ['Stock levels', 'Transfers'],
      async run(s) {
        const { page } = s
        await open(s, TPL, '/tpl/inventory')
        s.showtime()
        await s.caption('The delivery partner’s 3PL Manager has their own portal', 2800)
        await s.moveTo(vis(page.locator('main tbody tr', { hasText: 'NBS-23' })))
        await s.caption('Their stock of NBS-23 is up by the 100 units just sent', 3000)
        await s.caption('The Transfers tab lists every transfer in or out', 300)
        await s.click(vis(page.getByRole('button', { name: /^Transfers/ }).or(page.getByRole('tab', { name: /^Transfers/ }))), 400)
        await s.settle(2200)
        await s.moveTo(vis(page.locator('main tbody tr').first()))
        await s.caption('Units, from where, and when. They only see their own location', 3200)
        await s.caption('Count what arrives. If units are short, tell the Stock Manager at once', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Transfers on your phone',
      who: 'Stock Manager',
      sub: 'Every move, newest first.',
      steps: ['Totals', 'Transfers'],
      async run(s) {
        await open(s, STOCK, '/admin/transfers', { phone: true })
        s.showtime()
        await s.caption('Transfers on a phone: totals first', 2600)
        await s.caption('Then each transfer: product, units, from and to', 300)
        await s.scroll(600, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
