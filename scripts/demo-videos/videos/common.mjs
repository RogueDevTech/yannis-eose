// Helpers shared by the video storyboards (not a video itself).
import { sleep } from '../lib.mjs'

export const CLOSER = 'closer.demo@yannis.demo' // seeded by packages/shared/src/db/seed-demo-videos.ts

/** Is it on screen? Waits up to `timeout` ms (Playwright's isVisible never waits). */
export const visible = (loc, timeout = 0) =>
  timeout ? loc.waitFor({ state: 'visible', timeout }).then(() => true, () => false) : loc.isVisible().catch(() => false)

export const onboardingSkip = (page) => page.getByRole('button', { name: 'Skip for now' }).filter({ visible: true }).first()
// On a phone, Yannis also offers to install itself and asks to send push notifications.
export const installNotNow = (page) => page.getByRole('button', { name: 'Not now' }).filter({ visible: true }).first()
export const pushClose = (page) => page.getByRole('button', { name: /^(close|dismiss)/i }).filter({ visible: true }).first()

/** New staff get an onboarding prompt after signing in; close it quietly (desktop). */
export async function skipOnboarding(page) {
  if (await visible(onboardingSkip(page), 4000)) { await onboardingSkip(page).click(); await sleep(600) }
}

/** Phone: close the install offer, onboarding and notifications prompts quietly before a part starts.
 *  They appear a few seconds after the page loads, so wait for the first one. */
export async function clearPhonePrompts(page, wait = 0) {
  if (wait) await Promise.race([installNotNow(page), onboardingSkip(page), pushClose(page)].map((l) => l.waitFor({ timeout: wait }))).catch(() => {})
  for (let i = 0; i < 8; i++) {
    let did = false
    for (const loc of [installNotNow(page), onboardingSkip(page), pushClose(page)]) {
      if (await visible(loc)) { await loc.tap({ force: true }).catch(() => {}); did = true; await sleep(700) }
    }
    if (!did) break
  }
}
