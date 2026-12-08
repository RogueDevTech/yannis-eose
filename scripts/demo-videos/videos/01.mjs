// 01: Signing in and putting Yannis on your phone.
// Recorded as a CS Closer (the biggest audience). Mock data only, shaped like prod.
// Selectors are checked on the first recording run; captions are the on-screen instructions.
import { sleep } from '../lib.mjs'
import { CLOSER, visible, installNotNow, pushClose, skipOnboarding, clearPhonePrompts } from './common.mjs'


export default {
  id: '01',
  series: 'Getting started',
  title: 'Signing in and putting Yannis on your phone',
  subtitle: 'How to sign in, what you see first, and how to put Yannis on your phone like an app.',
  audience: 'All staff',
  signedInAs: 'Adaeze Okafor, CS Closer, Ile-Ife Branch (demo account)',
  endText: 'Sign in with your own account, keep Remember me for your own device only, and add Yannis to your home screen.',
  next: '02 Finding your way around',
  parts: [
    {
      title: 'Sign in',
      sub: 'Use the email address and password HR gave you. Never share your login.',
      steps: ['Email address', 'Password', 'Remember me', 'Sign in', 'Onboarding'],
      async run(s) {
        const { page } = s
        await s.goto('/auth')
        await s.settle(600)
        s.showtime()
        await s.caption('Open office.hqyannis.com in Chrome or Safari. This is the sign-in page', 3000)
        await s.caption('Step 1: type the email address HR gave you', 600)
        await s.type(page.getByLabel('Email address'), CLOSER, 40)
        await s.caption('Step 2: type your password', 500)
        await s.type(page.getByLabel('Password', { exact: true }), 'Demo2026!', 60)
        await s.caption('Not sure you typed it right? The eye button shows the password', 2600)
        await s.caption('Step 3: tick Remember me only on your own phone or laptop, never on a shared one', 600)
        await s.click(page.getByText('Remember me on this device').filter({ visible: true }).first(), 1800)
        await s.moveTo(page.getByText('Forgot password?').filter({ visible: true }).first())
        await s.caption('Forgot your password? Tap here and a reset link is sent to your email', 3000)
        await s.caption('Step 4: tap Sign in', 600)
        await s.click(page.getByRole('button', { name: 'Sign in' }), 400)
        await page.waitForURL((u) => !u.pathname.startsWith('/auth'), { timeout: 30000 })
        await s.settle(1500)
        const skip = page.getByRole('button', { name: 'Skip for now' })
        if (await skip.isVisible({ timeout: 6000 }).catch(() => false)) {
          await s.caption('First time in? HR may ask you to complete your onboarding: gender, date of birth, address and two guarantors', 4200)
          await s.caption('Tap Start to do it now, or Skip for now and come back later. Your access works either way', 2600)
          await s.click(skip, 1200)
        }
        await s.caption('You are in. Every role lands on its own home page', 2600)
      },
    },
    {
      title: 'What you see first',
      sub: 'Your home page shows your own work. The menu only shows what your role can use.',
      steps: ['Your numbers', 'Change the dates', 'Your menu', 'Branch and notifications', 'Sign out'],
      async run(s) {
        const { page } = s
        await s.signIn(CLOSER)
        await s.goto('/admin')
        await s.settle(1500)
        await skipOnboarding(page)
        s.showtime()
        await s.caption('This is the CS Closer home page. It greets you by name and shows your own work', 3200)
        await s.moveTo(page.getByText(/total orders/i).filter({ visible: true }).first())
        await s.caption('Total orders: everything assigned to you, from new to delivered', 3000)
        await s.moveTo(page.getByRole('button', { name: /This month/ }).filter({ visible: true }).first())
        await s.caption('The numbers cover the dates shown here. Tap to change to today, this week or any dates', 3200)
        await s.scroll(600)
        await s.caption('Below: funnel, offline, follow-up and cart orders, each counted on its own', 3000)
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }))
        await sleep(900)
        await s.caption('The menu only shows pages your role can use. A colleague in Finance sees a different menu', 3400)
        await s.moveTo(page.getByText('Ile-Ife Branch').filter({ visible: true }).first())
        await s.caption('Your branch is shown at the top', 2400)
        await s.moveTo(page.getByRole('button', { name: 'Notifications' }).filter({ visible: true }).first())
        await s.caption('The bell shows new notifications, like orders assigned to you', 2600)
        await s.click(page.getByRole('button', { name: /Adaeze Okafor/ }).filter({ visible: true }).first(), 1400)
        await s.caption('Tap your name for your profile, settings and Sign out', 2600)
        await s.moveTo(page.getByText('Sign out').filter({ visible: true }).first())
        await s.caption('Finished on a shared computer? Always tap Sign out', 3000)
        await page.keyboard.press('Escape')
      },
    },
  ],

  // ── Mobile video: recorded on the Android emulator (real Chrome, real install flow). ──
  mobileParts: [
    {
      title: 'Sign in on your phone',
      fresh: true,
      sub: 'Open Yannis in Chrome on your phone and sign in with the email and password HR gave you.',
      steps: ['Open Chrome', 'Email address', 'Password', 'Sign in', 'Onboarding'],
      async run(s) {
        const { page } = s
        await s.goto('/auth')
        await s.settle(1200)
        s.showtime()
        await s.caption('Open Chrome on your phone and go to office.hqyannis.com', 3200)
        await s.caption('Step 1: tap Email address and type the email HR gave you', 500)
        await s.type(page.getByLabel('Email address'), CLOSER, 45)
        await s.caption('Step 2: type your password', 400)
        await s.type(page.getByLabel('Password', { exact: true }), 'Demo2026!', 70)
        await s.caption('Tick Remember me only if this is your own phone', 400)
        await s.click(page.getByText('Remember me on this device').filter({ visible: true }).first(), 1800)
        await s.caption('Step 3: tap Sign in', 500)
        await s.click(page.getByRole('button', { name: 'Sign in' }), 400)
        await page.waitForURL((u) => !u.pathname.startsWith('/auth'), { timeout: 30000 })
        await s.settle(2500)
        if (await visible(installNotNow(page), 4000)) {
          await s.caption('Yannis offers to install itself on your phone. Tap Not now: part 3 shows how', 1600)
          await s.click(installNotNow(page), 1400)
        }
        const skip = page.getByRole('button', { name: 'Skip for now' }).filter({ visible: true }).first()
        if (await visible(skip, 4000)) {
          await s.caption('First time in? HR may ask you to complete your onboarding', 3200)
          await s.caption('Tap Start to do it now, or Skip for now. Your access works either way', 2400)
          await s.click(skip, 1400)
        }
        if (await visible(pushClose(page), 4000)) {
          await s.caption('Yannis asks to send you notifications. Tap Enable so new orders reach your phone', 3400)
          await s.click(pushClose(page), 1000)
        }
        await clearPhonePrompts(page)
        await s.caption('You are in. This is your home page', 2600)
      },
    },
    {
      title: 'Your home page on a phone',
      sub: 'The same account and orders as on a computer, laid out for a small screen.',
      steps: ['Your numbers', 'Change the dates', 'The bottom bar', 'The menu', 'Your account'],
      async run(s) {
        const { page } = s
        await s.signIn(CLOSER)
        await s.goto('/admin')
        await s.settle(1500)
        for (const loc of [installNotNow(page), page.getByRole('button', { name: 'Skip for now' }).filter({ visible: true }).first()]) {
          if (await visible(loc, 3000)) { await loc.tap({ force: true }).catch(() => {}); await sleep(700) }
        }
        await sleep(2500) // prompts appear a moment after the page loads
        s.showtime()
        if (await visible(pushClose(page), 500)) {
          await s.caption('Yannis asks to send you notifications. Tap Enable so new orders reach your phone', 3600)
          await s.caption('You can also turn them on later in Settings', 1200)
          await s.click(pushClose(page), 1200)
        }
        await clearPhonePrompts(page)
        await s.caption('Your home page greets you by name and shows your own orders', 3000)
        await s.caption('Unconfirmed means you still need to call and confirm these customers', 3000)
        await s.caption('Tap This month to change the dates: today, this week or any range', 300)
        await s.click(page.getByRole('button', { name: /This month/ }).filter({ visible: true }).first(), 3000)
        await page.keyboard.press('Escape').catch(() => {})
        await sleep(600)
        const dialogClose = page.getByRole('dialog').getByRole('button', { name: /close|cancel/i }).first()
        if (await visible(dialogClose)) await s.click(dialogClose, 800)
        await s.scroll(700)
        await s.caption('Scroll down for funnel, offline, follow-up and cart orders', 2600)
        await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'smooth' }))
        await sleep(900)
        await s.caption('The bar at the bottom: Dashboard, My Orders and Leaderboard, one tap away', 3200)
        await s.click(page.locator('header button').filter({ visible: true }).first(), 1600)
        await s.caption('The menu button, top left, lists every page your role can use', 3000)
        await page.keyboard.press('Escape').catch(() => {})
        await page.mouse.click(380, 300).catch(() => {})
        await sleep(900)
        await s.click(page.getByRole('button', { name: 'Account menu' }).filter({ visible: true }).first(), 1500)
        await s.caption('Tap your initial for your branch, profile, settings and Sign out', 3400)
        await s.caption('On a shared phone, always tap Sign out when you finish', 3000)
      },
    },
    {
      title: 'Put Yannis on your home screen',
      sub: 'Install Yannis from Chrome once. After that it opens from your home screen like any other app.',
      steps: ['Chrome menu', 'Install app', 'Add to home screen', 'Open Yannis'],
      native: true,
      fresh: true,
      async run(s) {
        const { page } = s
        await s.signIn(CLOSER)
        await s.goto('/admin')
        await s.settle(1500)
        await clearPhonePrompts(page)
        s.showtime()
        await s.caption('Step 1: in Chrome, tap the three dots at the top right', 1200)
        await s.nativeTap('com.android.chrome:id/menu_button', 1800)
        await s.caption('Step 2: tap Install app (on some phones it says Add to home screen)', 1500)
        await s.nativeTap(/^(Install app|Add to home screen)$/, 2000)
        await s.caption('Step 3: tap Install', 1500)
        await s.nativeTap(/^(Install|Add)$/, 2200)
        await s.caption('Step 4: tap Add to home screen', 1500)
        await s.nativeTap(/^(Add to home screen|Add automatically)$/, 2000, true)
        await s.home(1500)
        await s.caption('Yannis is now on your home screen', 2800)
        await s.caption('Tap the Yannis icon to open it', 1200)
        await s.nativeTap(/^Yannis$/, 3500)
        await s.caption('It opens full screen like any other app, already signed in', 3600)
      },
    },
  ],
}
