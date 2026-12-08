// 19: Team analysis and leaderboard (Head of CS).
// Part 1: /admin/sales/team: the team's totals for the dates picked, then one row per closer
// (workload, confirmed, delivered, rates) and their orders. Part 2: the leaderboard.
// Totals here match the Head of CS dashboard for the same branch and dates. Mock data only.
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const HOCS = 'hocs.ife@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()

async function home(s, path, { phone = false } = {}) {
  const { page } = s
  await s.signIn(HOCS)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto(path)
  await s.settle(3200)
  if (phone) await clearPhonePrompts(page, 5000)
}

export default {
  id: '19',
  series: 'Customer Service',
  title: 'Team analysis and leaderboard',
  subtitle: 'How your team is doing: totals, each closer’s workload and rates, and the ranking.',
  audience: 'Heads of CS',
  signedInAs: 'Head of CS (demo account)',
  endText: 'Check Team Analysis every day: who has too much, who is falling behind, and whose rates need help.',
  next: '20 Approving price and item changes',

  parts: [
    {
      title: 'Team Analysis',
      who: 'Head of CS',
      sub: 'Your team’s totals, then one row per closer.',
      steps: ['Totals', 'Rates', 'Each closer', 'Their orders'],
      async run(s) {
        const { page } = s
        await home(s, '/admin/sales/team')
        s.showtime()
        await s.caption('Team Analysis: your whole team, for the dates you pick. Here, this month', 3000)
        await s.moveTo(vis(page.getByText('Total orders', { exact: true })))
        await s.caption('Total orders adds every kind: funnel, offline, follow-up, cart and delivered follow-up', 3400)
        await s.caption('It matches the total on your dashboard for the same dates', 2800)
        await s.moveTo(vis(page.getByText('Confirm rate', { exact: true })))
        await s.caption('Confirm rate and delivery rate for the whole team', 2800)
        await s.caption('Below, one row per closer', 300)
        await s.moveTo(vis(page.locator('main tbody tr')))
        await sleep(500)
        await s.caption('Workload: orders today against their daily duty, and the backlog still open', 3200)
        await s.caption('Then their total, confirmed and delivered orders, calls, and their rates', 3200)
        await s.caption('A low confirm rate with many calls? Listen in, or coach that closer', 3000)
        await s.caption('Click Orders to see that closer’s list', 300)
        await s.click(vis(page.locator('main tbody tr').getByRole('link', { name: 'Orders' }).or(page.locator('main tbody tr').getByRole('button', { name: 'Orders' }))), 400)
        await s.settle(2800)
        await s.caption('Every order of that closer, filtered for you', 2800)
      },
    },
    {
      title: 'Leaderboard',
      who: 'Head of CS',
      sub: 'Closers ranked by delivery rate.',
      steps: ['Leaderboard', 'The ranking'],
      async run(s) {
        const { page } = s
        await home(s, '/admin/sales/leaderboard')
        s.showtime()
        await s.caption('The Leaderboard ranks your closers by delivery rate, for the dates you pick', 3000)
        await s.caption('Delivered orders count, not just confirmed ones: a confirm that is never delivered earns nothing', 3400)
        await s.scroll(320, 80, 40)
        await s.caption('Closers see the same page, so they know where they stand', 3000)
        await s.caption('Use it to praise the top, and to spot who needs help', 2800)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Your team on your phone',
      who: 'Head of CS',
      sub: 'Totals first, then each closer as a card.',
      steps: ['Totals', 'Each closer'],
      async run(s) {
        await home(s, '/admin/sales/team', { phone: true })
        s.showtime()
        await s.caption('Team Analysis on a phone: your team’s totals at the top', 3000)
        await s.caption('Scroll for each closer: workload, confirmed, delivered and rates', 300)
        await s.scroll(900, 80, 40)
        await sleep(1500)
        await s.caption('Check it every day to spot who needs help', 2800)
      },
    },
  ],
}
