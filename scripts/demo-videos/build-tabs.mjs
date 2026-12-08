// Desktop parts recorded with several people (lib.mjs openTab/switchTo): cut between each
// person's recording at every switch, with a short fade, and label whose screen it is in a
// band on top ("On screen: Closer"). Roles only, never names.
// Writes out/<id>/part<N>.tabbed.json (same shape build.sh reads) or removes it for a plain part.
// Usage: node build-tabs.mjs <video-id> <part-number>
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { launch, OUT } from './lib.mjs'

const [id, n] = process.argv.slice(2)
const O = path.join(OUT, id)
const metaFile = path.join(O, `part${n}.json`)
const outMeta = path.join(O, `part${n}.tabbed.json`)
fs.rmSync(outMeta, { force: true })
const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
if (!meta.tabs?.length || !meta.focus?.length) process.exit(0)

const W = 1440, BAR = 40, H = 810, BODY = H - BAR
const T = path.join(O, `part${n}-tabs`)
fs.rmSync(T, { recursive: true, force: true })
fs.mkdirSync(T, { recursive: true })
const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a])
const ENC = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', '30', '-an']

// Which tab is in front, from showtime to the end.
const { start, end } = meta
const sorted = [...meta.focus].sort((a, b) => a.t - b.t)
const segs = []
for (let i = 0; i < sorted.length; i++) {
  const a = Math.max(sorted[i].t, start)
  const b = Math.min(i + 1 < sorted.length ? sorted[i + 1].t : end, end)
  if (b - a > 0.05) segs.push({ key: sorted[i].key, a, b })
}
if (!segs.length) throw new Error(`part ${n}: no tab is in front after showtime (call switchTo before showtime)`)
if (segs[0].a > start + 0.05) throw new Error(`part ${n}: no tab in front at showtime`)
const tab = Object.fromEntries(meta.tabs.map((t) => [t.key, t]))

// 1. The picture: each stretch cut from that person's own recording.
const pieces = []
for (const [k, sgm] of segs.entries()) {
  const t = tab[sgm.key]
  const f = path.join(T, `seg${k}.mp4`)
  // A quick dip at every change of screen: fade in after a switch, fade out before the next one.
  const d = sgm.b - sgm.a
  const fades = [k > 0 ? 'fade=t=in:st=0:d=0.25' : null, k < segs.length - 1 ? `fade=t=out:st=${Math.max(0, d - 0.2).toFixed(3)}:d=0.2` : null].filter(Boolean)
  ff('-ss', (sgm.a - t.openedAt).toFixed(3), '-i', t.file, '-t', d.toFixed(3), '-vf', [`scale=${W}:${BODY}`, ...fades].join(','), ...ENC, f)
  pieces.push(f)
}
fs.writeFileSync(path.join(T, 'list.txt'), pieces.map((f) => `file '${f}'`).join('\n'))
const body = path.join(T, 'body.mp4')
ff('-f', 'concat', '-safe', '0', '-i', path.join(T, 'list.txt'), '-c', 'copy', body)

// 2. The band: whose screen this is.
const esc = (x) => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;')
const COLORS = ['#1565c0', '#2e7d32', '#ef6c00', '#6a1b9a', '#00838f', '#c62828']
const browser = await launch()
const pg = await browser.newPage({ viewport: { width: W, height: BAR } })
const bars = {}
for (const [i, t] of meta.tabs.entries()) {
  await pg.setContent(`<html><head><style>
    body{margin:0;width:${W}px;height:${BAR}px;background:#0a1f3d;display:flex;align-items:center;gap:12px;padding:0 18px;box-sizing:border-box;
      font:14px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#c9d4e3}
    .who{display:flex;align-items:center;gap:8px;background:${COLORS[i % COLORS.length]};color:#fff;font-weight:700;padding:6px 14px;border-radius:999px}
    svg{flex:none}
  </style></head><body>
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#c9d4e3" stroke-width="1.8"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>
    <span>On screen:</span><span class="who">${esc(t.label)}</span>
  </body></html>`)
  bars[t.key] = path.join(T, `bar-${t.key}.png`)
  await pg.screenshot({ path: bars[t.key] })
}
await browser.close()

// 3. Band on top of the picture, changing with the cuts.
const keys = Object.keys(bars)
const inputs = ['-i', body, ...keys.flatMap((k) => ['-i', bars[k]])]
let graph = `[0:v]pad=${W}:${H}:0:${BAR}:color=#dfe3e8[v0]`
keys.forEach((k, j) => {
  const on = segs.filter((g) => g.key === k).map((g) => `between(t,${(g.a - start).toFixed(3)},${(g.b - start).toFixed(3)})`).join('+') || '0'
  graph += `;[v${j}][${j + 1}:v]overlay=0:0:enable='${on}'[v${j + 1}]`
})
const out = path.join(T, 'tabbed.mp4')
ff(...inputs, '-filter_complex', graph, '-map', `[v${keys.length}]`, ...ENC, out)
fs.writeFileSync(outMeta, JSON.stringify({ file: out, start: 0, end: end - start, mobile: false }))
console.log(`tabs: part ${n}, ${segs.length} stretches across ${keys.length} tabs`)
