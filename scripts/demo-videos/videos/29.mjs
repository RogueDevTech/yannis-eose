// 29: Leaderboard and team (Head of Marketing).
// Part 1: the marketing leaderboard, media buyers ranked by true ROAS. Part 2: Team Analysis: team
// totals, then one row per media buyer with balance, spend, ROAS, CPA and orders. The Confirmed
// column there shows confirmed-not-yet-delivered (a question is open with the owner), so the
// narration does not read that number. Mock data only.
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const HOM = 'hom.lagos@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()

async function open(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(HOM)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3000)
  if (phone) await clearPhonePrompts(page, 5000)
}
async function thisMonth(s) {
  const { page } = s
  // The leaderboard already opens on this month.
  if (await vis(page.getByRole('button', { name: /^This month/ })).isVisible().catch(() => false)) {
    await s.moveTo(vis(page.getByRole('button', { name: /^This month/ })))
    return
  }
  await s.click(vis(page.getByRole('button', { name: /^Today/ })), 800)
  await s.click(vis(page.getByRole('button', { name: 'This month', exact: true })), 500)
  await s.click(vis(page.getByRole('button', { name: 'Done', exact: true })), 400)
  await s.settle(3200)
}

export default {
  id: '29',
  series: 'Marketing',
  title: 'Leaderboard and team',
  subtitle: 'Who brings in the most delivered money for each naira of ads.',
  audience: 'Heads of Marketing',
  signedInAs: 'Head of Marketing (demo account)',
  endText: 'Move budget to the buyers with the best true ROAS. A cheap CPA means little if those orders are never delivered.',
  next: '31 Products and stock levels',

  parts: [
    {
      title: 'The leaderboard',
      who: 'Head of Marketing',
      sub: 'Media buyers ranked by true ROAS.',
      steps: ['Dates', 'The ranking', 'Read a card'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/marketing/leaderboard')
        s.showtime()
        await s.caption('The Marketing Leaderboard. Pick the dates: this month', 300)
        await thisMonth(s)
        await s.moveTo(vis(page.getByText('#1', { exact: true })))
        await s.caption('Media buyers are ranked by true ROAS: delivered revenue for each naira of ads', 3400)
        await s.caption('Each card: spend, orders, confirmed and delivered, revenue, CPA and rates', 3200)
        await s.moveTo(vis(page.getByText('#2', { exact: true })))
        await s.caption('Number two has the cheapest CPA, but delivers fewer orders. ROAS shows that', 3400)
        await s.caption('Media buyers see this page too, so they know where they stand', 2800)
      },
    },
    {
      title: 'Team Analysis',
      who: 'Head of Marketing',
      sub: 'Team totals, then one row per media buyer.',
      steps: ['Team totals', 'Each media buyer', 'Balances'],
      async run(s) {
        const { page } = s
        await open(s, '/admin/marketing/team')
        await thisMonth(s)
        s.showtime()
        await s.caption('Team Analysis: your whole team for the dates picked', 2800)
        await s.moveTo(vis(page.getByText('Total Ad Spend', { exact: true })))
        await s.caption('Total spend, average CPA and the team’s ROAS', 3000)
        await s.moveTo(vis(page.getByText('MB Unspent Balance (all-time)', { exact: true })))
        await s.caption('Unspent balance: money your buyers hold but have not logged as spend yet', 3200)
        await s.moveTo(vis(page.locator('main tbody tr').nth(1)))
        await s.caption('One row per media buyer: balance, money received, spend, revenue, ROAS and CPA', 3400)
        await s.caption('A big balance with little logged spend? Ask them to log their spend', 3000)
        await s.caption('Amounts in other currencies show separately until an exchange rate is set', 3000)
      },
    },
  ],

  mobileParts: [
    {
      title: 'The leaderboard on your phone',
      who: 'Head of Marketing',
      sub: 'One card per media buyer, best ROAS first.',
      steps: ['Dates', 'The ranking'],
      async run(s) {
        await open(s, '/admin/marketing/leaderboard', { phone: true })
        s.showtime()
        await s.caption('The leaderboard on a phone. Pick this month', 300)
        await thisMonth(s)
        await s.caption('Best true ROAS first. Scroll for the rest of the team', 300)
        await s.scroll(800, 80, 40)
        await sleep(1500)
      },
    },
  ],
}
