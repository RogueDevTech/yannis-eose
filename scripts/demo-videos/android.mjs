// Mobile versions: records the Android emulator's real screen (Chrome and native phone screens)
// while Playwright drives Chrome. Captions are NOT drawn in the page here: each caption is logged
// with its time and burned in by build.sh, so they also show on native screens (Chrome menu, home screen).
import { createRequire } from 'node:module'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { BASE, OUT, PASSWORD, sleep, OVERLAY } from './lib.mjs'
import { line as voiceLine, GAP as VOICE_GAP } from './voice.mjs'

const require = createRequire(import.meta.url)
const { _android } = require('/Users/Apple/Desktop/PROJECTS/CHOPLIFE/client-service/node_modules/playwright-core')
const SDK = process.env.ANDROID_HOME || `${process.env.HOME}/Library/Android/sdk`
const ADB = `${SDK}/platform-tools/adb`
process.env.ANDROID_HOME = SDK
process.env.PATH = `${process.env.PATH}:${SDK}/platform-tools`

export const adb = (...args) => execFileSync(ADB, args, { encoding: 'utf8' })
const sh = (cmd) => adb('shell', cmd)

/** Ports, a clean status bar (9:00, full battery), no touch dots (the page draws its own). */
export function prepareDevice() {
  adb('reverse', 'tcp:4003', 'tcp:4003')
  adb('reverse', 'tcp:4444', 'tcp:4444')
  const demo = (extra) => sh(`am broadcast -a com.android.systemui.demo ${extra}`)
  sh('settings put global sysui_demo_allowed 1')
  demo('-e command enter')
  demo('-e command clock -e hhmm 0900')
  demo('-e command battery -e level 100 -e plugged false')
  demo('-e command network -e wifi show -e level 4 -e mobile show -e level 4 -e datatype none')
  demo('-e command notifications -e visible false')
  sh('settings put system show_touches 0')
}

/** Native UI (Chrome menu, launcher): find an element by its text or description and tap it. */
export async function nativeTap(match, { timeout = 10000 } = {}) {
  const re = match instanceof RegExp ? match : new RegExp(`^${match}$`, 'i')
  const end = Date.now() + timeout
  while (Date.now() < end) {
    let xml = ''
    // The dump sometimes fails while the screen is animating: just try again.
    try { sh('uiautomator dump /sdcard/ui.xml >/dev/null'); xml = sh('cat /sdcard/ui.xml') } catch { await sleep(500); continue }
    for (const node of xml.matchAll(/<node [^>]*>/g)) {
      const n = node[0]
      const text = /text="([^"]*)"/.exec(n)?.[1] ?? ''
      const desc = /content-desc="([^"]*)"/.exec(n)?.[1] ?? ''
      const id = /resource-id="([^"]*)"/.exec(n)?.[1] ?? ''
      if (!(re.test(text) || re.test(desc) || re.test(id))) continue
      const b = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(n)
      if (!b) continue
      const x = Math.round((+b[1] + +b[3]) / 2), y = Math.round((+b[2] + +b[4]) / 2)
      sh(`input tap ${x} ${y}`)
      return true
    }
    await sleep(500)
  }
  return false
}
export const nativeVisible = (match) => {
  let xml = ''
  try { sh('uiautomator dump /sdcard/ui.xml >/dev/null'); xml = sh('cat /sdcard/ui.xml') } catch { return false }
  const re = match instanceof RegExp ? match : new RegExp(match, 'i')
  return re.test(xml)
}
export const pressHome = () => sh('input keyevent KEYCODE_HOME')

let device
export async function connect() {
  ;[device] = await _android.devices()
  if (!device) throw new Error('No Android emulator: start Yannis_Demo_Pixel_7 first')
  prepareDevice()
  return device
}

/** One mobile part: fresh Chrome, its own screen recording, a caption timeline for the build. */
/** fresh: wipe Chrome and the home screen first (a brand-new phone). Otherwise Chrome keeps its
 *  state, so its one-time tips (cookies, notifications) do not pop up again in every take. */
/** The app's bottom menu and top bar are fixed: an element just inside the screen edge sits
 *  under them, and a forced tap there hits the menu instead (06: the closer picker opened Sales).
 *  Bring anything near an edge to the middle first. */
async function centerIfNearEdge(locator) {
  const moved = await locator
    .evaluate((el) => {
      const r = el.getBoundingClientRect()
      if (r.top >= 130 && r.bottom <= window.innerHeight - 150) return false
      el.scrollIntoView({ block: 'center', behavior: 'smooth' })
      return true
    })
    .catch(() => false)
  if (moved) await sleep(700)
}

export async function androidScene(name, { fresh = false } = {}) {
  const dir = path.join(OUT, name)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  // Every take starts like a new phone: Chrome signed out, no Yannis icon on the home screen.
  sh('am force-stop com.android.chrome')
  if (fresh) {
    sh('pm clear com.android.chrome')
    sh('pm clear com.google.android.apps.nexuslauncher')
  }
  // Wipe the keyboard's clipboard history: nothing copied on the computer may show in a video.
  // (Emulator clipboard sharing must also be off: defaults write com.android.Emulator set.clipboardSharing -int 0)
  sh('pm clear com.google.android.inputmethod.latin')
  pressHome()
  await sleep(2500)
  prepareDevice()
  const context = await device.launchBrowser({ hasTouch: true, isMobile: true })
  await context.addInitScript(`window.__demoTouch = true;` + OVERLAY)
  // Reuse Chrome's own first tab: closing it leaves Chrome on its tab switcher.
  const page = context.pages()[0] ?? (await context.newPage())
  for (const p of context.pages().slice(1)) await p.close().catch(() => {})
  // Chrome's one-time promos would cover the page.
  await nativeTap(/^No thanks$/, { timeout: 2500 })

  sh('rm -f /sdcard/demo-part.mp4')
  const rec = spawn(ADB, ['shell', 'screenrecord', '--verbose', '--bit-rate', '12000000', '--time-limit', '180', '/sdcard/demo-part.mp4'])
  // Start the caption clock when the recorder says it is recording, so captions match the screen.
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 5000)
    rec.stdout.on('data', (d) => { if (/Content area/.test(String(d))) { clearTimeout(t); resolve() } })
  })
  const t0 = Date.now()
  // Force a first frame now (the recorder only writes frames when the screen changes).
  // A status-bar clock tick is a sure screen change; the video's time 0 is its first frame.
  sh('am broadcast -a com.android.systemui.demo -e command clock -e hhmm 0901 >/dev/null; am broadcast -a com.android.systemui.demo -e command clock -e hhmm 0900 >/dev/null')
  await sleep(500)
  let start = 0
  let voiceFreeAt = 0
  const captions = []
  const s = {
    page, context, mobile: true, android: true,
    showtime() { start = (Date.now() - t0) / 1000 },
    async caption(text, hold = 0) {
      // Voice-over: never start a caption while the previous line is still being spoken.
      const spoken = text ? await voiceLine(text) : null
      const wait = voiceFreeAt - (Date.now() - t0)
      if (wait > 0) await sleep(wait)
      const now = Date.now() - t0
      captions.push({ t: now / 1000, text })
      if (spoken) voiceFreeAt = now + (spoken.seconds + VOICE_GAP) * 1000
      if (hold) await sleep(hold)
    },
    async goto(url) {
      await page.goto(url.startsWith('http') ? url : BASE + url, { waitUntil: 'domcontentloaded' })
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {})
    },
    async moveTo(locator) { await centerIfNearEdge(locator); await sleep(400) },
    async click(locator, after = 900) {
      await locator.waitFor({ state: 'visible', timeout: 15000 })
      await centerIfNearEdge(locator)
      await sleep(400)
      // The on-screen keyboard keeps resizing the page, so Playwright never sees it as "stable".
      await locator.tap({ force: true })
      await sleep(after)
    },
    async type(locator, text, delay = 45) {
      await s.click(locator, 200)
      await locator.pressSequentially(text, { delay })
      await sleep(300)
    },
    async scroll(total) {
      await page.evaluate((y) => window.scrollBy({ top: y, behavior: 'smooth' }), total)
      await sleep(1200)
    },
    async settle(ms = 1200) {
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {})
      await sleep(ms)
    },
    /** Tap native phone UI (Chrome menu, dialogs, launcher icons) by text or id. */
    async nativeTap(match, after = 1000, optional = false) {
      if (!s._front) { await page.bringToFront().catch(() => {}); s._front = true }
      const ok = await nativeTap(match, { timeout: optional ? 3000 : 12000 })
      if (!ok && !optional) throw new Error('native element not found: ' + match)
      await sleep(after)
    },
    async home(after = 1000) { pressHome(); await sleep(after) },
    async signIn(email) {
      // Not a fresh phone: sign out of whoever is still signed in first.
      await page.context().clearCookies().catch(() => {})
      await s.goto('/auth')
      await page.getByLabel('Email address').fill(email)
      await page.getByLabel('Password', { exact: true }).fill(PASSWORD)
      await page.keyboard.press('Enter')
      await page.waitForURL((u) => !u.pathname.startsWith('/auth'), { timeout: 30000 })
      await s.settle(800)
    },
    async done() {
      const wait = voiceFreeAt - (Date.now() - t0)
      if (wait > 0) await sleep(wait + 300) // let the last line finish on screen
      const end = (Date.now() - t0) / 1000
      // Stop the recorder. It may already have exited (or be unkillable for a moment): never hang here.
      try { sh('pkill -2 screenrecord') } catch {}
      await Promise.race([new Promise((r) => rec.on('exit', r)), sleep(8000)])
      await sleep(1500)
      const file = path.join(dir, 'screen.mp4')
      adb('pull', '/sdcard/demo-part.mp4', file)
      await context.close().catch(() => {})
      const meta = { file, start, end, mobile: true, android: true, captions }
      fs.writeFileSync(path.join(OUT, name + '.json'), JSON.stringify(meta))
      return meta
    },
  }
  return s
}
