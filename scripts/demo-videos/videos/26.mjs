// 26: Form analytics and failed submits.
// Part 1 (Media Buyer): Analytics: views, unique views, time on form, conversion, the funnel from
// view to delivered, top forms. Part 2 (Head of Marketing): Form failures: submits that did not go
// through, why, and what each customer did next (joined on the browser session). The failures
// report is Head of Marketing / admin only (marketing.team.overview.view). Needs
// seed-form-traffic.mjs (the edge worker that records views does not run in the demo stack).
// Mock data only.
import { sleep } from '../lib.mjs'
import { skipOnboarding, clearPhonePrompts } from './common.mjs'

const MB = 'mb.lagos3@yannis.demo'
const HOM = 'hom.lagos@yannis.demo'
const vis = (loc) => loc.filter({ visible: true }).first()

async function analytics(s, email, { phone = false } = {}) {
  const { page } = s
  await s.signIn(email)
  if (!phone) {
    await s.goto('/admin')
    await s.settle(1200)
    await skipOnboarding(page)
  }
  await s.goto('/admin/marketing/analytics')
  await s.settle(3000)
  if (phone) await clearPhonePrompts(page, 5000)
}
async function thisMonth(s) {
  const { page } = s
  await s.click(vis(page.getByRole('button', { name: /^Today/ })), 800)
  await s.click(vis(page.getByRole('button', { name: 'This month', exact: true })), 500)
  await s.click(vis(page.getByRole('button', { name: 'Done', exact: true })), 400)
  await s.settle(3200)
}

export default {
  id: '26',
  series: 'Marketing',
  title: 'Form analytics and failed submits',
  subtitle: 'Who saw your form, who ordered, and who tried but could not.',
  audience: 'Media Buyers and Heads of Marketing',
  signedInAs: 'Media Buyer and Head of Marketing (demo accounts)',
  endText: 'Lots of views but few orders? Look at the form. Lots of failed submits? Fix the field that stops them.',
  next: '27 Ad spend and expenses',

  parts: [
    {
      title: 'Form analytics',
      who: 'Media Buyer',
      sub: 'From a view of your form to a delivered order.',
      steps: ['Dates', 'Views and time', 'Conversion funnel', 'Top forms'],
      async run(s) {
        const { page } = s
        await analytics(s, MB)
        s.showtime()
        await s.caption('Analytics: what happens on your forms. Pick the dates: this month', 300)
        await thisMonth(s)
        await s.moveTo(vis(page.getByText('All form views', { exact: true })))
        await s.caption('Form views: every time someone opened your form. Unique counts each person once', 3200)
        await s.moveTo(vis(page.getByText('Avg time on form', { exact: true })))
        await s.caption('Average time on the form, and conversion: the share of visitors who ordered', 3200)
        await s.moveTo(vis(page.getByText('Conversion funnel', { exact: true })))
        await s.caption('The funnel: views, started typing, ordered, confirmed, delivered', 3200)
        await s.caption('The biggest drop shows where you lose people. Many carts but few orders? Check the form', 3600)
        await s.scroll(700, 80, 40)
        await s.moveTo(vis(page.getByText('Top forms by traffic', { exact: true })))
        await s.caption('Top forms: which of your forms gets the traffic', 2800)
      },
    },
    {
      title: 'Failed submits',
      who: 'Head of Marketing',
      sub: 'Customers who pressed submit but did not get through.',
      steps: ['Form failures', 'Why', 'What happened next', 'Per form'],
      async run(s) {
        const { page } = s
        await analytics(s, HOM)
        await thisMonth(s)
        s.showtime()
        await s.caption('Form failures sits under Analytics, for the Head of Marketing', 300)
        await s.scroll(700, 80, 40)
        await s.click(vis(page.getByRole('link', { name: /^Form failures/ })), 400)
        await s.settle(3200)
        await s.moveTo(vis(page.getByText('Failed submits', { exact: true })))
        await s.caption('Every submit that did not go through: the phone refused a field, the form stopped it, or the server did', 3600)
        await s.moveTo(vis(page.getByText('What happened next', { exact: true })))
        await s.caption('What happened next: did that customer order later, or did we lose them?', 3200)
        await s.moveTo(vis(page.getByText('Abandoned', { exact: true })))
        await s.caption('Abandoned is a lost sale. These are the ones to fix', 2800)
        await s.scroll(600, 80, 40)
        await s.moveTo(vis(page.getByText('Top reasons', { exact: true })))
        await s.caption('Top reasons, per form: here, phone numbers refused and no offer chosen', 3200)
        await s.caption('Tell the Media Buyer: a clearer phone field or fewer offers brings these customers back', 3400)
      },
    },
  ],

  mobileParts: [
    {
      title: 'Analytics on your phone',
      who: 'Media Buyer',
      sub: 'Your views and conversion, then the funnel.',
      steps: ['Dates', 'Totals', 'Funnel'],
      async run(s) {
        await analytics(s, MB, { phone: true })
        s.showtime()
        await s.caption('Analytics on a phone. Pick this month', 300)
        await thisMonth(s)
        await s.caption('Views, time on form and conversion first', 2800)
        await s.scroll(800, 80, 40)
        await sleep(1200)
        await s.caption('Then the funnel: where your visitors drop off', 2800)
      },
    },
  ],
}
