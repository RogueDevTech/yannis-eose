// 02: Finding your way around. The menu, search, notifications, your profile and settings.
// Recorded as the demo CS Closer. Mock data only, shaped like prod.
import { sleep } from '../lib.mjs'
import { CLOSER, visible, skipOnboarding, clearPhonePrompts } from './common.mjs'
import { resetCloserNotifications } from '../reset-closer-notifications.mjs'

const vis = (loc) => loc.filter({ visible: true }).first()

/** Desktop: signed in on the home page, prompts closed. */
async function home(s) {
  await s.signIn(CLOSER)
  await s.goto('/admin')
  await s.settle(1200)
  await skipOnboarding(s.page)
}
/** Phone: signed in on the home page, prompts closed. */
async function phoneHome(s) {
  await s.signIn(CLOSER)
  await s.goto('/admin')
  await s.settle(1200)
  await clearPhonePrompts(s.page, 5000)
}

export default {
  id: '02',
  series: 'Getting started',
  title: 'Finding your way around',
  subtitle: 'The menu, search, notifications, and your own profile and settings.',
  audience: 'All staff',
  signedInAs: 'Adaeze Okafor, CS Closer, Ile-Ife Branch (demo account)',
  endText: 'Use the menu to move between pages, search to jump straight to an order, customer or page, and the bell so you never miss an order assigned to you.',
  next: '03 Switching branch, company and country',
  beforeEachPart: resetCloserNotifications,

  parts: [
    {
      title: 'The menu',
      sub: 'Every page you can use is in the menu on the left. Your role decides what is in it.',
      steps: ['Sections', 'Open a page', 'Search the menu', 'Collapse'],
      async run(s) {
        const { page } = s
        await home(s)
        s.showtime()
        await s.moveTo(vis(page.getByText('SALES & CS')))
        await s.caption('The menu on the left lists every page your role can use, grouped in sections', 3400)
        await s.caption('A CS Closer sees Sales & CS pages. Finance, Logistics and Marketing staff see their own', 3200)
        await s.caption('Step 1: click a page to open it. Here, My Orders', 500)
        await s.click(vis(page.getByRole('link', { name: 'My Orders' })), 1800)
        await s.caption('The page you are on is highlighted in the menu', 2800)
        await s.caption('Step 2: looking for a page? Type in Search menu', 500)
        await s.type(vis(page.getByPlaceholder(/Search menu/)), 'lead', 110)
        await sleep(900)
        await s.caption('Only matching pages stay. Click one to open it', 500)
        await s.click(vis(page.getByRole('link', { name: 'Leaderboard' })), 2200)
        await s.caption('Step 3: need more room? Collapse shrinks the menu to icons', 500)
        await s.click(vis(page.getByRole('button', { name: /^Collapse/ })), 2200)
        await s.caption('Click it again to bring the full menu back', 500)
        await s.click(vis(page.getByRole('button', { name: /^Expand/ })), 1800)
      },
    },
    {
      title: 'Search anything',
      sub: 'Find an order, a customer, a product or a page from anywhere, without leaving what you are doing.',
      steps: ['Open search', 'A customer', 'An order number', 'A page', 'Shortcut'],
      async run(s) {
        const { page } = s
        await home(s)
        s.showtime()
        await s.caption('Step 1: click the magnifying glass at the top to search', 500)
        await s.click(vis(page.getByRole('button', { name: 'Search' })), 900)
        await s.caption('Step 2: type a customer name', 300)
        await page.keyboard.type('Blessing', { delay: 110 })
        await sleep(1800)
        await s.caption('You only see orders you are allowed to see, with status and amount', 3200)
        await s.caption('Use the arrow keys to move and Enter to open, or Esc to close', 500)
        await page.keyboard.press('ArrowDown'); await sleep(500)
        await page.keyboard.press('ArrowDown'); await sleep(700)
        await page.keyboard.press('Escape'); await sleep(900)
        await s.caption('Step 3: a quicker way to open search: press Ctrl and K together (Cmd and K on a Mac)', 1600)
        await page.keyboard.press('Control+k'); await sleep(700)
        await s.caption('Type an order number to jump straight to that order', 300)
        await page.keyboard.type('10026', { delay: 140 })
        await sleep(1800)
        await page.keyboard.press('Enter')
        await s.settle(1600)
        await s.caption('The order opens. No need to scroll through your list', 3000)
        await s.caption('Step 4: search also finds pages. Type a page name and press Enter', 300)
        await page.keyboard.press('Control+k'); await sleep(700)
        await page.keyboard.type('leader', { delay: 120 })
        await sleep(1400)
        await page.keyboard.press('Enter')
        await s.settle(1500)
        await s.caption('And you are on the Leaderboard', 2600)
      },
    },
    {
      title: 'Notifications',
      sub: 'The bell tells you when an order is assigned to you or sent back to you.',
      steps: ['The bell', 'Open one', 'Go to the order', 'Mark all read', 'See them all'],
      async run(s) {
        const { page } = s
        await home(s)
        s.showtime()
        await s.moveTo(vis(page.getByRole('button', { name: 'Notifications' })))
        await s.caption('The red number on the bell is how many notifications you have not read', 3200)
        await s.caption('Step 1: click the bell', 400)
        await s.click(vis(page.getByRole('button', { name: 'Notifications' })), 1500)
        await s.caption('Newest first. A blue dot means unread', 3000)
        await s.caption('Order assigned to you: a new customer to call, with the name and amount', 3200)
        await s.moveTo(vis(page.getByText(/^Order retracked/)))
        await s.caption('Order retracked: a manager sent an order back to you. Check it again', 3200)
        await s.caption('Step 2: click a notification to read it', 400)
        await s.click(vis(page.getByText('Order assigned to you')), 1600)
        await s.caption('Step 3: View order takes you straight to that order', 500)
        await s.click(vis(page.getByRole('button', { name: 'View order' })), 400)
        await s.settle(1800)
        await s.caption('Here it is, ready to call', 2600)
        await s.click(vis(page.getByRole('button', { name: 'Notifications' })), 1300)
        await s.caption('Step 4: Mark all read clears the red number when you have seen them', 500)
        await s.click(vis(page.getByRole('button', { name: 'Mark all read' })), 1600)
        await s.caption('Step 5: View all notifications shows your full history', 500)
        const all = vis(page.getByText('View all notifications'))
        await s.moveTo(all)
        await all.click({ force: true }) // the panel keeps animating, so it never counts as "stable"
        await page.waitForURL(/\/notifications/, { timeout: 4000 }).catch(() => s.goto('/admin/notifications'))
        await s.settle(1800)
        await s.caption('Every notification you ever got, page by page', 2800)
      },
    },
    {
      title: 'Your profile and settings',
      sub: 'Your own details, attendance and pay, and how Yannis looks and sounds for you.',
      steps: ['Account menu', 'My Profile', 'Settings', 'Password', 'Appearance'],
      async run(s) {
        const { page } = s
        await home(s)
        s.showtime()
        await s.caption('Step 1: click your name at the top right', 400)
        await s.click(vis(page.getByRole('button', { name: /Adaeze Okafor/ })), 1500)
        await s.caption('Step 2: open My Profile', 400)
        await s.click(vis(page.getByRole('menuitem', { name: 'My Profile' }).or(page.getByRole('link', { name: 'My Profile' }))), 400)
        await s.settle(1800)
        await s.caption('Your profile: your role, status, branch and how many orders you can hold', 3400)
        await s.moveTo(vis(page.getByText('Attendance')))
        await s.caption('Your attendance, payslips and pay outlook are here too', 3000)
        await s.moveTo(vis(page.getByText('Permissions')))
        await s.caption('Permissions shows exactly what your account is allowed to do', 3000)
        await s.caption('Step 3: Settings is your own preferences', 400)
        await s.click(vis(page.getByRole('link', { name: 'Settings' })), 400)
        await s.settle(1600)
        await s.caption('Change the name colleagues see on your account', 2800)
        await s.caption('Step 4: Security is where you change your password', 400)
        await s.click(vis(page.getByRole('tab', { name: 'Security' }).or(page.getByRole('button', { name: 'Security' }))), 2600)
        await s.click(vis(page.getByRole('tab', { name: 'Profile' }).or(page.getByRole('button', { name: 'Profile', exact: true }))), 1000)
        await s.caption('Step 5: Appearance sets light or dark mode and the text size', 400)
        await s.click(vis(page.getByText('Appearance', { exact: true })), 1200)
        await s.scroll(320)
        await s.caption('Pick a theme: System follows your computer, or choose Light, Dark and others', 3400)
        await s.caption('Make the text bigger or smaller if that is easier to read. It saves straight away', 3200)
      },
    },
  ],

  // ── Mobile video: Android emulator, Chrome. ──
  mobileParts: [
    {
      title: 'The menu on your phone',
      sub: 'The bar at the bottom holds your main pages. The menu button opens everything else.',
      steps: ['Bottom bar', 'Menu button', 'Search the menu', 'All options'],
      async run(s) {
        const { page } = s
        await phoneHome(s)
        s.showtime()
        await s.caption('Your main pages sit in the bar at the bottom', 2600)
        await s.caption('Step 1: tap My Orders to open your orders', 300)
        // The bottom bar's link comes last in the page (the side menu's copy is off screen).
        await s.click(page.getByRole('link', { name: 'My Orders' }).filter({ visible: true }).last(), 2200)
        await s.caption('Step 2: tap the menu button, top left, for every other page', 300)
        await s.click(vis(page.locator('header button')), 1600)
        await s.caption('Pages are grouped in sections, just like on a computer', 2800)
        await s.caption('Step 3: type in Search menu to find a page quickly', 300)
        await s.type(vis(page.getByPlaceholder(/Search menu/)), 'lead', 120)
        await sleep(900)
        await s.click(vis(page.getByRole('link', { name: 'Leaderboard' })), 2200)
        await s.caption('Step 4: the dots button at the bottom right also opens every page', 300)
        await s.click(vis(page.getByRole('button', { name: 'More options' })), 2600)
        await s.caption('Tap any page, or the X to close', 2400)
      },
    },
    {
      title: 'Search on your phone',
      sub: 'Find an order, customer or page in a few taps.',
      steps: ['Search', 'A customer', 'An order number'],
      async run(s) {
        const { page } = s
        await phoneHome(s)
        s.showtime()
        await s.caption('Step 1: tap the magnifying glass at the top', 300)
        await s.click(vis(page.getByRole('button', { name: 'Search' })), 900)
        await s.caption('Step 2: type a customer name', 300)
        await page.keyboard.type('Blessing', { delay: 120 })
        await sleep(1500)
        await s.caption('Matching orders show with status and amount. Tap one to open it', 3200)
        await page.keyboard.press('Escape').catch(() => {})
        await s.goto('/admin')
        await s.settle(800)
        await s.caption('Step 3: or type an order number', 300)
        await s.click(vis(page.getByRole('button', { name: 'Search' })), 900)
        await page.keyboard.type('10026', { delay: 150 })
        await sleep(1500)
        await s.caption('Tap the result to open the order', 300)
        await s.click(vis(page.getByText('Blessing Olatunji')), 400)
        await s.settle(1800)
        await s.caption('The order opens, ready to call', 2800)
      },
    },
    {
      title: 'Notifications on your phone',
      sub: 'The bell shows new orders assigned to you and orders sent back to you.',
      steps: ['The bell', 'Read one', 'Go to the order'],
      async run(s) {
        const { page } = s
        await phoneHome(s)
        s.showtime()
        await s.caption('The red number on the bell is how many you have not read', 2800)
        await s.caption('Step 1: tap the bell', 300)
        await s.click(vis(page.getByRole('button', { name: 'Notifications' })), 1500)
        await s.caption('A blue dot means unread. Newest first', 2800)
        await s.caption('Step 2: tap one to read it', 300)
        await s.click(vis(page.getByText('Order assigned to you')), 1600)
        await s.caption('Step 3: tap View order to go straight to it', 300)
        await s.click(vis(page.getByRole('button', { name: 'View order' })), 400)
        await s.settle(1800)
        await s.caption('Here is the order, ready to call', 2800)
        await s.caption('Allow notifications on your phone so new orders reach you even when Yannis is closed', 3400)
      },
    },
    {
      title: 'Your profile on your phone',
      sub: 'Your details, attendance and pay, and your settings.',
      steps: ['Your initial', 'My Profile', 'Settings'],
      async run(s) {
        const { page } = s
        await phoneHome(s)
        s.showtime()
        await s.caption('Step 1: tap your initial at the top right', 300)
        await s.click(vis(page.getByRole('button', { name: 'Account menu' })), 1500)
        await s.caption('Step 2: tap My Profile', 300)
        await s.click(page.getByText('My Profile', { exact: true }).filter({ visible: true }).last(), 400) // the account sheet's copy, not the side menu's
        await s.settle(1800)
        await s.caption('Your role, status and branch', 2600)
        await s.scroll(500)
        await s.caption('Attendance, payslips, permissions and pay, all in one place', 3000)
        await s.caption('Step 3: Settings is under your initial too', 300)
        await s.click(vis(page.getByRole('button', { name: 'Account menu' })), 1200)
        await s.click(page.getByText('Settings', { exact: true }).filter({ visible: true }).last(), 400) // the account sheet's copy, not the side menu's
        await s.settle(1600)
        await s.caption('Change your display name, your password under Security, and light or dark mode', 3600)
      },
    },
  ],
}
