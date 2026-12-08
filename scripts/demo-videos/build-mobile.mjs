// Builds the MOBILE version: vertical 1080x1920. Phone screen on top, caption band underneath
// (captions never cover the app), chapter card before each part, title and end cards.
// Usage: node build-mobile.mjs <video-number> <output.mp4>
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { launch, OUT } from './lib.mjs'
import { execFileSync as run } from 'node:child_process'

const [id, outFile] = process.argv.slice(2)
if (!id || !outFile) throw new Error('usage: node build-mobile.mjs <video-number> <output.mp4>')
const { default: v } = await import(`./videos/${id}.mjs`)
const O = path.join(OUT, id)
const S = path.join(O, 'm-segments')
fs.rmSync(S, { recursive: true, force: true })
fs.mkdirSync(S, { recursive: true })
const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a])
const ENC = ['-c:v', 'libx264', '-preset', 'slow', '-crf', '22', '-pix_fmt', 'yuv420p', '-r', '30', '-an']
const W = 1080, H = 1920, BG = '0x0a1f3d'
const PHONE_H = 1560, PHONE_W = Math.round((PHONE_H * 1080) / 2400 / 2) * 2, PHONE_Y = 40
const BAND_Y = PHONE_Y + PHONE_H + 20 // caption band below the phone

const card = (png, secs, out) =>
  ff('-loop', '1', '-t', String(secs), '-i', png, '-vf', `scale=${W}:${H},fade=t=in:st=0:d=0.5,fade=t=out:st=${secs - 0.5}:d=0.5,format=yuv420p`, ...ENC, out)

// "On screen: <role>" chip, same look as the desktop band.
async function chip(label, file) {
  await pg.setContent(`<html><body style="margin:0;background:transparent;display:flex;justify-content:center;align-items:flex-start">
    <div id="c" style="display:flex;align-items:center;gap:12px;background:#0a1f3d;border:2px solid rgba(255,255,255,.25);color:#c9d4e3;
      font:600 28px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;padding:10px 12px 10px 22px;border-radius:999px">
      <span>On screen:</span><span style="background:#1565c0;color:#fff;font-weight:700;padding:8px 20px;border-radius:999px">${label}</span></div></body></html>`)
  await pg.locator('#c').screenshot({ path: file, omitBackground: true })
  const { width } = await pg.locator('#c').boundingBox()
  return { w: Math.round(width) }
}

// Caption pills, rendered once each as transparent PNGs in the same style as the desktop captions.
const browser = await launch()
const pg = await browser.newPage({ viewport: { width: W, height: 300 } })
async function pill(text, file) {
  await pg.setContent(`<html><body style="margin:0;background:transparent;display:flex;justify-content:center;align-items:flex-start">
    <div id="c" style="background:rgba(255,255,255,.97);color:#0a1f3d;font:700 34px/1.3 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;
      padding:22px 34px;border-radius:22px;max-width:960px;text-align:center;box-sizing:border-box">${text}</div></body></html>`)
  await pg.locator('#c').screenshot({ path: file, omitBackground: true })
  const { width, height } = await pg.locator('#c').boundingBox()
  return { w: Math.round(width), h: Math.round(height) }
}

// Card length that fits its spoken line (voice.mjs).
const cs = (which, base) => Number(run('node', [path.join(path.dirname(new URL(import.meta.url).pathname), 'voice-cli.mjs'), 'card', id, 'mobile', String(which), String(base)], { encoding: 'utf8' }).trim())
const segs = []
card(path.join(O, 'm-card-title.png'), cs('title', 3), path.join(S, '00.mp4')); segs.push('00.mp4')
for (let i = 1; i <= v.mobileParts.length; i++) {
  const meta = JSON.parse(fs.readFileSync(path.join(O, `m-part${i}.json`), 'utf8'))
  card(path.join(O, `m-card-part${i}.png`), cs(i, 5), path.join(S, `${i}a.mp4`)); segs.push(`${i}a.mp4`)
  const dur = +(meta.end - meta.start + 0.6).toFixed(2)
  const caps = meta.captions.filter((c) => c.text && c.t >= meta.start - 0.01)
  // "On screen: <role>" chip when the person matters (part.who); captions move down under it.
  const who = v.mobileParts[i - 1].who
  const capY = who ? BAND_Y + 74 : BAND_Y
  // The phone recorder only writes frames when the screen changes. Seeking into a still stretch
  // lands on the NEXT frame and leaves the start black (07 part 2), so read from the beginning,
  // make it a steady 30 fps (repeats the still frame through gaps), then cut at showtime, and
  // hold the last frame to the end.
  const inputs = ['-i', meta.file]
  let graph = `[0:v]fps=30,trim=start=${meta.start},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=30,trim=duration=${dur},setpts=PTS-STARTPTS,scale=${PHONE_W}:${PHONE_H},pad=${W}:${H}:(ow-iw)/2:${PHONE_Y}:color=${BG},setsar=1[v0]`
  let first = 0
  if (who) {
    const f = path.join(S, `who${i}.png`)
    const { w } = await chip(who, f)
    inputs.push('-i', f)
    graph = graph.replace('[v0]', '[w0]') + `;[w0][1:v]overlay=x=(W-${w})/2:y=${BAND_Y}[v0]`
    first = 1
  }
  for (const [k, c] of caps.entries()) {
    const f = path.join(S, `cap${i}-${k}.png`)
    const { w } = await pill(c.text, f)
    inputs.push('-i', f)
    const a = Math.max(0, c.t - meta.start), b = k + 1 < caps.length ? caps[k + 1].t - meta.start : dur
    graph += `;[v${k}][${k + 1 + first}:v]overlay=x=(W-${w})/2:y=${capY}:enable='between(t,${a.toFixed(2)},${b.toFixed(2)})'[v${k + 1}]`
  }
  graph += `;[v${caps.length}]fade=t=in:st=0:d=0.4,fade=t=out:st=${(dur - 0.4).toFixed(2)}:d=0.4,format=yuv420p[out]`
  ff(...inputs, '-filter_complex', graph, '-map', '[out]', ...ENC, path.join(S, `${i}b.mp4`)); segs.push(`${i}b.mp4`)
}
card(path.join(O, 'm-card-end.png'), cs('end', 4), path.join(S, '99.mp4')); segs.push('99.mp4')
await browser.close()

fs.writeFileSync(path.join(S, 'list.txt'), segs.map((f) => `file '${path.join(S, f)}'`).join('\n'))
ff('-f', 'concat', '-safe', '0', '-i', path.join(S, 'list.txt'), '-c', 'copy', '-movflags', '+faststart', outFile)
run('node', [path.join(path.dirname(new URL(import.meta.url).pathname), 'voice-cli.mjs'), 'mix', id, 'mobile', outFile], { stdio: 'inherit' })
console.log(`mobile built: ${outFile}`)
