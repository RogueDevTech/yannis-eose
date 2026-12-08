// Yannis demo videos: shared recorder helpers (caption pill, visible cursor, smooth clicks, scene timing).
// Adapted from the Restovia demo recorder (2026-12-06). Records against the LOCAL demo stack only.
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { line as voiceLine, GAP as VOICE_GAP } from './voice.mjs'

const require = createRequire(import.meta.url)
export const { chromium } = require('/Users/Apple/Desktop/PROJECTS/CHOPLIFE/client-service/node_modules/playwright-core')

export const BASE = process.env.DEMO_BASE_URL || 'http://localhost:4003'
if (!/^http:\/\/(localhost|127\.0\.0\.1)/.test(BASE)) throw new Error('Demo videos record against the local demo stack only')
export const OUT = process.env.DEMO_OUT || path.join(path.dirname(new URL(import.meta.url).pathname), 'out')
export const EXE = '/Users/Apple/Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell'
export const PASSWORD = 'Demo2026!'

fs.mkdirSync(OUT, { recursive: true })

export const OVERLAY = `
(() => {
  const css = \`
    #__demo_cap{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:2147483647;
      background:rgba(13,27,48,.92);color:#fff;font:600 17px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;
      padding:12px 22px;border-radius:12px;max-width:min(760px,88vw);text-align:center;box-shadow:0 8px 28px rgba(0,0,0,.28);
      transition:opacity .25s;pointer-events:none}
    #__demo_cap.hide{opacity:0}
    #__demo_cur{position:fixed;z-index:2147483646;width:22px;height:22px;margin:-3px 0 0 -3px;pointer-events:none;
      transition:transform .12s}
    #__demo_cur.down{transform:scale(.82)}
    #__demo_ring{position:fixed;z-index:2147483645;width:36px;height:36px;margin:-18px 0 0 -18px;border-radius:50%;
      border:3px solid rgba(21,101,192,.8);pointer-events:none;opacity:0;transform:scale(.4)}
    #__demo_ring.go{animation:__demo_ring .45s ease-out}
    @keyframes __demo_ring{0%{opacity:1;transform:scale(.4)}100%{opacity:0;transform:scale(1.4)}}\`
  function mount() {
    if (document.getElementById('__demo_cap') || !document.body) return
    const s = document.createElement('style'); s.textContent = css; document.head.appendChild(s)
    const cap = document.createElement('div'); cap.id = '__demo_cap'
    const t = sessionStorage.getItem('__demo_cap') || ''
    cap.textContent = t; if (!t) cap.classList.add('hide')
    document.body.appendChild(cap)
    const cur = document.createElement('div'); cur.id = '__demo_cur'
    cur.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M4 2l15 9.5-6.6 1.3L16 20l-3 1.5-3.6-7.3L4 18.5z" fill="#111" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>'
    const p = JSON.parse(sessionStorage.getItem('__demo_pos') || '[720,420]')
    cur.style.left = p[0] + 'px'; cur.style.top = p[1] + 'px'
    document.body.appendChild(cur)
    const ring = document.createElement('div'); ring.id = '__demo_ring'; document.body.appendChild(ring)
    if (window.__demoTouch) { cur.style.display = 'none'; ring.style.width = ring.style.height = '56px'; ring.style.margin = '-28px 0 0 -28px'; ring.style.background = 'rgba(21,101,192,.25)' }
    document.addEventListener('mousemove', e => {
      cur.style.left = e.clientX + 'px'; cur.style.top = e.clientY + 'px'
      sessionStorage.setItem('__demo_pos', JSON.stringify([e.clientX, e.clientY]))
    }, true)
    document.addEventListener('pointerdown', e => {
      cur.classList.add('down'); ring.style.left = e.clientX + 'px'; ring.style.top = e.clientY + 'px'
      ring.classList.remove('go'); void ring.offsetWidth; ring.classList.add('go')
    }, true)
    document.addEventListener('pointerup', () => cur.classList.remove('down'), true)
  }
  window.__demoCaption = (t) => {
    sessionStorage.setItem('__demo_cap', t || '')
    mount()
    const cap = document.getElementById('__demo_cap'); if (!cap) return
    if (!t) { cap.classList.add('hide'); return }
    cap.classList.add('hide')
    setTimeout(() => { cap.textContent = t; cap.classList.remove('hide') }, 180)
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount()
  new MutationObserver(() => mount()).observe(document.documentElement, { childList: true, subtree: true })
})()
`

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** One recorded scene: its own context (separate cookies), its own video, a "showtime" mark for trimming. */
export async function scene(browser, name, { width = 1440, height = 810, mobile = false, who = null } = {}) {
  const dir = path.join(OUT, name)
  fs.rmSync(dir, { recursive: true, force: true })
  const newContext = async (videoDir) => {
    const c = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 1,
      isMobile: mobile,
      hasTouch: mobile,
      recordVideo: { dir: videoDir, size: { width, height } },
      timezoneId: 'Africa/Lagos',
      locale: 'en-NG',
      colorScheme: 'light',
    })
    await c.addInitScript(OVERLAY)
    return c
  }
  let context = await newContext(dir)
  let page = await context.newPage()
  const main = { context, page }
  const t0 = Date.now()
  let start = 0
  let voiceFreeAt = 0
  const captions = []
  // Tabs: one signed-in person per tab, all recorded at once on the same clock. The build cuts
  // between their videos at each switch and labels whose screen it is, so the viewer sees who is acting
  // and the result landing on the next person's screen.
  const tabs = new Map() // key → { key, label, sub, context, page, openedAt }
  const focus = [] // { t, key }
  const allPages = () => [main.page, ...[...tabs.values()].map((t) => t.page)]
  const s = {
    get page() { return page },
    get context() { return context },
    /** Open a tab signed in as `email` (do this before showtime: sign-ins are not shown). */
    async openTab(key, { email, label, sub }) {
      const c = await newContext(path.join(dir, `tab-${key}`))
      const before = Date.now() - t0
      const p = await c.newPage()
      const openedAt = (before + (Date.now() - t0)) / 2 / 1000
      tabs.set(key, { key, label, sub, context: c, page: p, openedAt })
      const prev = { context, page }
      context = c; page = p
      await s.signIn(email)
      context = prev.context; page = prev.page
      return p
    },
    /** Bring a tab to the front. Everything after this is that person's screen. */
    async switchTo(key, pause = 500) {
      const t = tabs.get(key)
      if (!t) throw new Error(`no tab ${key}`)
      context = t.context; page = t.page
      focus.push({ t: (Date.now() - t0) / 1000, key })
      if (pause) await sleep(pause)
    },
    /** Everything before this point is cut from the final video (sign-ins, warm-up). */
    showtime() { start = (Date.now() - t0) / 1000 },
    async caption(text, hold = 0) {
      // Voice-over: never start a caption while the previous line is still being spoken.
      const spoken = text ? await voiceLine(text) : null
      const wait = voiceFreeAt - (Date.now() - t0)
      if (wait > 0) await sleep(wait)
      // Every tab shows the caption, so it stays put across a tab switch.
      await Promise.all(allPages().map((p) => p.evaluate((t) => window.__demoCaption && window.__demoCaption(t), text).catch(() => {})))
      const now = Date.now() - t0
      captions.push({ t: now / 1000, text })
      if (spoken) voiceFreeAt = now + (spoken.seconds + VOICE_GAP) * 1000
      if (hold) await sleep(hold)
    },
    async goto(url) {
      await page.goto(url.startsWith('http') ? url : BASE + url, { waitUntil: 'domcontentloaded' })
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {})
    },
    async moveTo(locator) {
      await locator.scrollIntoViewIfNeeded()
      const box = await locator.boundingBox()
      if (!box) throw new Error('no box for ' + locator)
      const x = box.x + box.width / 2
      const y = box.y + Math.min(box.height / 2, 22)
      await page.mouse.move(x, y, { steps: 22 })
      await sleep(250)
      return { x, y }
    },
    async click(locator, after = 900) {
      await locator.waitFor({ state: 'visible', timeout: 15000 })
      await s.moveTo(locator)
      await locator.click()
      await sleep(after)
    },
    async type(locator, text, delay = 45) {
      await s.click(locator, 200)
      await locator.pressSequentially(text, { delay })
      await sleep(300)
    },
    async scroll(total, step = 120, pause = 45) {
      const n = Math.ceil(Math.abs(total) / step)
      for (let i = 0; i < n; i++) {
        await page.mouse.wheel(0, Math.sign(total) * step)
        await sleep(pause)
      }
      await sleep(500)
    },
    async settle(ms = 1200) {
      await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {})
      await sleep(ms)
    },
    async signIn(email) {
      await s.goto('/auth')
      await page.getByLabel('Email address').fill(email)
      await page.getByLabel('Password', { exact: true }).fill(PASSWORD)
      await page.getByRole('button', { name: 'Sign in' }).click()
      await page.waitForURL((u) => !u.pathname.startsWith('/auth'), { timeout: 30000 })
      await s.settle(800)
    },
    async shot(file) {
      await page.screenshot({ path: path.join(OUT, file) })
    },
    async done() {
      const wait = voiceFreeAt - (Date.now() - t0)
      if (wait > 0) await sleep(wait + 300) // let the last line finish on screen
      const video = main.page.video()
      const end = (Date.now() - t0) / 1000
      await main.context.close()
      const file = await video.path()
      const tabList = []
      for (const t of tabs.values()) {
        const v = t.page.video()
        await t.context.close()
        tabList.push({ key: t.key, label: t.label, sub: t.sub, openedAt: t.openedAt, file: await v.path() })
      }
      // One person for the whole part (`who`): same "On screen:" band as a multi-person part.
      if (!tabList.length && who) {
        tabList.push({ key: 'main', label: who, openedAt: 0, file })
        focus.push({ t: 0, key: 'main' })
      }
      const meta = { file, start, end, mobile, width, height, captions, ...(tabList.length ? { tabs: tabList, focus } : {}) }
      fs.writeFileSync(path.join(OUT, name + '.json'), JSON.stringify(meta))
      return meta
    },
  }
  return s
}

export async function launch() {
  return chromium.launch({ executablePath: EXE, headless: true })
}
