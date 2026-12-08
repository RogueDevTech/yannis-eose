// Renders a video's title card, one chapter card per part ("Part 1 of 3" + numbered steps),
// and the end card, as 1440x810 PNGs in Yannis colours.
// Usage: node cards.mjs <video-number>   e.g. node cards.mjs 01
import fs from 'node:fs'
import path from 'node:path'
import { launch, OUT } from './lib.mjs'

const BG = 'background:linear-gradient(135deg,#0d3b78 0%,#0a1f3d 100%)'
const FONT = 'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif'
const MARK = `<div class="mark"><span class="logo">YANNIS</span></div>`
const css = (w, h) => `html,body{margin:0;width:${w}px;height:${h}px}
  body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;${BG};${FONT};color:#fff}
  .logo{display:inline-flex;align-items:center;gap:10px;font-weight:800;font-size:22px;letter-spacing:.08em;
    border:1px solid rgba(255,255,255,.25);border-radius:10px;padding:8px 16px}
  .logo:before{content:'';width:10px;height:10px;border-radius:2px;background:#fff}
  h1{margin:0;font-size:60px;font-weight:800;letter-spacing:-.03em;text-align:center}
  p{margin:0;font-size:24px;color:rgba(255,255,255,.8);text-align:center;max-width:960px;line-height:1.4}
  .tag{font-size:17px;color:#8cc4ff;letter-spacing:.16em;text-transform:uppercase;font-weight:700}`

let BASE_CSS = css(1440, 810)
const title = (v) => `<!DOCTYPE html><html><head><style>${BASE_CSS}</style></head><body>
  ${MARK}<div class="tag">${v.series} · Video ${v.id}</div><h1>${v.title}</h1><p>${v.subtitle}</p>
  <p style="font-size:18px;margin-top:14px;color:rgba(255,255,255,.6)">For: ${v.audience}</p></body></html>`

const chapter = (n, total, part) => `<!DOCTYPE html><html><head><style>${BASE_CSS}
  ol{display:flex;gap:12px;list-style:none;margin:22px 0 0;padding:0;flex-wrap:wrap;justify-content:center;max-width:1340px}
  li{display:flex;align-items:center;gap:10px;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.16);
    border-radius:999px;padding:10px 18px 10px 10px;font-size:18px;font-weight:600}
  li b{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border-radius:50%;
    background:#8cc4ff;color:#0a1f3d;font-size:15px}</style></head><body>
  <div class="tag">Part ${n} of ${total}</div><h1>${part.title}</h1><p>${part.sub}</p>
  <ol>${part.steps.map((t, i) => `<li><b>${i + 1}</b>${t}</li>`).join('')}</ol></body></html>`

const end = (v) => `<!DOCTYPE html><html><head><style>${BASE_CSS}</style></head><body>
  ${MARK}<h1>${v.endTitle ?? 'You are ready'}</h1><p>${v.endText}</p>
  ${v.next ? `<div class="tag" style="margin-top:22px">Next video: ${v.next}</div>` : ''}</body></html>`

const id = process.argv[2]
if (!id) throw new Error('usage: node cards.mjs <video-id>')
const { default: v } = await import(`./videos/${id}.mjs`)
const dir = path.join(OUT, id)
fs.mkdirSync(dir, { recursive: true })
for (const f of fs.readdirSync(dir)) if (/card-.*\.png$/.test(f)) fs.rmSync(path.join(dir, f))

const browser = await launch()
// Desktop cards: 1440x810. Mobile cards: 1080x1920 (vertical, for watching on a phone).
for (const [w, h, prefix, parts] of [[1440, 810, '', v.parts], [1080, 1920, 'm-', v.mobileParts ?? []]]) {
  if (!parts.length) continue
  BASE_CSS = css(w, h) + (h > w ? 'h1{font-size:68px;padding:0 60px}p{font-size:30px;padding:0 70px}.tag{font-size:22px}body ol{flex-direction:column;align-items:stretch;padding:0 130px;gap:16px;max-width:none}body li{font-size:30px;padding:18px 28px 18px 18px}body li b{width:44px;height:44px;font-size:22px}' : '')
  const page = await browser.newPage({ viewport: { width: w, height: h } })
  const shot = async (html, file) => { await page.setContent(html); await page.screenshot({ path: path.join(dir, prefix + file) }) }
  await shot(title(v), 'card-title.png')
  for (const [i, part] of parts.entries()) await shot(chapter(i + 1, parts.length, part), `card-part${i + 1}.png`)
  await shot(end(v), 'card-end.png')
  await page.close()
}
await browser.close()
console.log(`cards ok: ${dir}`)
