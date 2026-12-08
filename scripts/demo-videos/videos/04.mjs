// 04: Checking your attendance.
// There is no clock in / clock out in Yannis: HR marks attendance each day. Staff check their
// record from My Profile > Attendance. Needs: node seed-closer-attendance.mjs (demo pay role
// with example bands, November and early December marked for the demo closer).
import { sleep } from '../lib.mjs'
import { CLOSER, skipOnboarding, clearPhonePrompts } from './common.mjs'

const vis = (loc) => loc.filter({ visible: true }).first()
const attendanceCard = (page) => vis(page.getByText('Attendance', { exact: true }))
const dialog = (page) => page.getByRole('dialog').last()

export default {
  id: '04',
  series: 'Getting started',
  title: 'Checking your attendance',
  subtitle: 'HR marks your attendance every work day. Here is where you see it, and what it means for your pay.',
  audience: 'All staff',
  signedInAs: 'Adaeze Okafor, CS Closer, Ile-Ife Branch (demo account)',
  endText: 'Check your attendance at the end of every month. If a day is wrong, tell HR or your head of department before payroll is run.',
  next: '05 Asking for permission',

  parts: [
    {
      title: 'Open your attendance',
      sub: 'Your attendance is on your profile. There is no clock in or out: HR marks each work day.',
      steps: ['My Profile', 'Attendance', 'Your totals', 'The calendar'],
      async run(s) {
        const { page } = s
        await s.signIn(CLOSER)
        await s.goto('/admin')
        await s.settle(1200)
        await skipOnboarding(page)
        s.showtime()
        await s.caption('Yannis has no clock in or clock out. HR marks your attendance for each work day', 3600)
        await s.caption('Step 1: open My Profile from the menu', 400)
        await s.click(vis(page.getByRole('link', { name: 'My Profile' })), 400)
        await s.settle(1500)
        await s.moveTo(attendanceCard(page))
        await s.caption('The Attendance card shows this month at a glance', 2800)
        await s.caption('Step 2: click it', 400)
        await s.click(attendanceCard(page), 1600)
        await s.caption('Step 3: your totals for the month: Present, Absent, Off duty, Sick, and your attendance rate', 4000)
        await s.moveTo(vis(dialog(page).getByText('Daily record')))
        await s.caption('Step 4: each work day. P is present, A absent, O off duty, S sick', 3600)
        await s.caption('A blank day has not been marked yet. HR marks days as the month goes on', 3600)
      },
    },
    {
      title: 'Look back at a month',
      sub: 'Check any past month, and see what absences mean for your base salary.',
      steps: ['Pick a month', 'Read the colours', 'Absences and pay', 'Something wrong?'],
      async run(s) {
        const { page } = s
        await s.signIn(CLOSER)
        await s.goto('/admin')
        await s.settle(1200)
        await skipOnboarding(page)
        await s.goto('/admin')
        await page.getByRole('link', { name: 'My Profile' }).filter({ visible: true }).first().click()
        await s.settle(1500)
        await attendanceCard(page).click()
        await sleep(1500)
        s.showtime()
        await s.caption('Step 1: change Period to look at another month. Here, November', 500)
        const period = dialog(page).locator('input').first()
        await s.moveTo(period)
        await period.fill('2026-11')
        await s.settle(1500)
        await s.caption('Step 2: red is absent, blue is sick, yellow is off duty', 3400)
        await s.moveTo(vis(dialog(page).getByRole('button', { name: /^13/ })))
        await s.caption('Absent means you were expected at work and did not come', 3200)
        await s.moveTo(vis(dialog(page).getByRole('button', { name: /^18/ })))
        await s.caption('Sick and off duty are recorded, but they never reduce your pay', 3200)
        await s.moveTo(vis(dialog(page).getByText('RATE')))
        await s.caption('Step 3: if your role counts attendance, absences can reduce your base salary', 3600)
        await s.caption('HR sets how many absences count and by how much for each role', 3400)
        await s.caption('Step 4: a day looks wrong? Tell HR or your head of department before payroll is run', 3600)
        await s.caption('Every change HR makes is recorded: who changed it, and when', 3000)
      },
    },
  ],

  // ── Mobile video: Android emulator, Chrome. ──
  mobileParts: [
    {
      title: 'Your attendance on your phone',
      sub: 'Open My Profile, then Attendance.',
      steps: ['Your initial', 'My Profile', 'Attendance', 'The calendar'],
      async run(s) {
        const { page } = s
        await s.signIn(CLOSER)
        await s.goto('/admin')
        await s.settle(1500)
        await clearPhonePrompts(page, 5000)
        s.showtime()
        await s.caption('There is no clock in or out. HR marks your attendance each work day', 3200)
        await s.caption('Step 1: tap your initial, then My Profile', 300)
        await s.click(vis(page.getByRole('button', { name: 'Account menu' })), 1200)
        await s.click(page.getByText('My Profile', { exact: true }).filter({ visible: true }).last(), 400)
        await s.settle(1800)
        await s.caption('Step 2: tap Attendance', 300)
        await s.click(attendanceCard(page), 1600)
        await s.caption('Your totals for the month, then every work day below', 3000)
        await s.scroll(500)
        await s.caption('P present, A absent, O off duty, S sick. Blank means not marked yet', 3400)
      },
    },
    {
      title: 'Past months on your phone',
      sub: 'Change Period to check an earlier month.',
      steps: ['Period', 'Read the colours', 'Something wrong?'],
      async run(s) {
        const { page } = s
        await s.signIn(CLOSER)
        await s.goto('/admin')
        await s.settle(1500)
        await clearPhonePrompts(page, 5000)
        await page.getByRole('button', { name: 'Account menu' }).filter({ visible: true }).first().tap({ force: true })
        await sleep(1000)
        await page.getByText('My Profile', { exact: true }).filter({ visible: true }).last().tap({ force: true })
        await s.settle(1800)
        await attendanceCard(page).tap({ force: true })
        await sleep(1600)
        s.showtime()
        await s.caption('Step 1: change Period to an earlier month. Here, November', 500)
        await dialog(page).locator('input').first().fill('2026-11')
        await s.settle(1500)
        await s.caption('2 absent days in red, 1 sick in blue, 1 off duty in yellow', 3200)
        await s.scroll(500)
        await s.caption('Only absent days can reduce base pay, and only if your role counts attendance', 3600)
        await s.caption('A day looks wrong? Tell HR or your head before payroll is run', 3400)
      },
    },
  ],
}
