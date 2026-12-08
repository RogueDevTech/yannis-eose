// Off-camera setup shared by the videos: a fresh order, already assigned to the demo closer by
// the Head of CS through the app (a hidden browser), so it has a real "Assigned" timeline entry.
import { sleep, launch, scene } from '../lib.mjs'
import { skipOnboarding } from './common.mjs'
import { newDemoOrder } from '../new-demo-order.mjs'

const HOCS = 'hocs.ife@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()

/** newDemoOrder(opts), then the Head of CS assigns it to the demo closer. */
export async function assignedDemoOrder(opts = {}) {
  const order = await newDemoOrder(opts)
  await assignToCloser(order.id)
  return order
}

/** The Head of CS assigns any order (funnel, cart or follow-up) to the demo closer, in the app. */
export async function assignToCloser(orderId, { from } = {}) {
  const order = { id: orderId }
  const b = await launch()
  try {
    const h = await scene(b, 'setup-assign')
    await h.signIn(HOCS)
    await h.goto(`/admin/orders/${order.id}${from ? `?from=${from}` : ''}`)
    await h.settle(2200)
    await skipOnboarding(h.page)
    await vis(h.page.getByRole('button', { name: /Pick a closer to assign/ })).click()
    await sleep(700)
    await h.page.getByText('Adaeze Okafor').filter({ visible: true }).last().click()
    await sleep(400)
    await vis(h.page.getByRole('button', { name: 'Assign', exact: true })).click()
    await sleep(2500)
  } finally {
    await b.close()
  }
}

/**
 * A fresh order assigned to the demo closer, who (off camera, in the app) calls and asks for a
 * new quantity and price: a pending "Change order line prices" request for the Head of CS.
 */
export async function pendingItemRequest({ qty = 2, price = 110000, reason } = {}) {
  const order = await assignedDemoOrder()
  const b = await launch()
  try {
    const c = await scene(b, 'setup-request')
    const page = c.page
    await c.signIn('closer.demo@yannis.demo')
    await c.goto(`/admin/orders/${order.id}`)
    await c.settle(2200)
    await skipOnboarding(page)
    await vis(page.getByRole('button', { name: 'Call customer', exact: true })).click()
    await sleep(900)
    await vis(page.getByRole('dialog').last().getByRole('button', { name: 'Copy number' })).click()
    await sleep(1500)
    await c.goto(`/admin/orders/${order.id}`)
    await c.settle(2200)
    await vis(page.getByRole('button', { name: 'Adjust order items', exact: true })).click()
    await sleep(1200)
    const d = page.getByRole('dialog').last()
    await vis(d.getByRole('button', { name: /^Custom/ })).click()
    await d.getByLabel(/^Quantity/).fill(String(qty))
    await d.getByLabel(/^Price/).fill(String(price))
    await d.getByLabel(/^Price/).evaluate((el) => el.blur())
    await d.locator('textarea').waitFor({ state: 'visible', timeout: 8000 })
    await d.locator('textarea').fill(reason ?? `Customer wants ${qty} packs, one for her sister. Agreed ${price.toLocaleString('en-NG')} for all.`)
    await vis(d.getByRole('button', { name: 'Submit change for approval' })).click()
    await sleep(2500)
  } finally {
    await b.close()
  }
  return order
}
