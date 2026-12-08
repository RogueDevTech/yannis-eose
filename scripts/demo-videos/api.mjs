// Demo only: call one tRPC mutation as a demo user, the way the app does (signed-in session cookie).
// Usage (CLI): node api.mjs <email> <procedure> '<json input>'
// Usage (code): import { asUser } from './api.mjs'; const call = await asUser(email); await call('proc', input)
// Local demo stack only (web :4003, API :4444).
import { launch } from './lib.mjs'

const WEB = 'http://localhost:4003'
const API = 'http://localhost:4444'
const PASSWORD = 'Demo2026!'

export async function asUser(email) {
  const browser = await launch()
  try {
    const ctx = await browser.newContext()
    const page = await ctx.newPage()
    await page.goto(`${WEB}/auth`)
    await page.getByLabel('Email address').fill(email)
    await page.getByLabel('Password', { exact: true }).fill(PASSWORD)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.waitForURL((u) => !u.pathname.startsWith('/auth'), { timeout: 30000 })
    const cookie = (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ')
    return async (proc, input) => {
      const res = await fetch(`${API}/trpc/${proc}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify(input),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(`${proc} ${res.status}: ${JSON.stringify(json?.error?.message ?? json).slice(0, 300)}`)
      return json?.result?.data
    }
  } finally {
    await browser.close()
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [email, proc, input] = process.argv.slice(2)
  const call = await asUser(email)
  console.log(JSON.stringify(await call(proc, JSON.parse(input ?? '{}'))).slice(0, 500))
}
