// Voice-over for the demo videos.
// Every caption is also spoken (Google Chirp 3 HD, see tts.mjs). Lines are cached per voice in
// out/voice/<voice>/, so re-takes cost nothing. While recording, a caption waits for the previous
// line to finish (lib.mjs / android.mjs), so the voice never talks over itself and every step
// is on screen while it is described. The build lays each line where its caption appears.
//
// Voice: DEMO_VOICE in scripts/demo-videos/.env (default en-US-Chirp3-HD-Aoede). DEMO_VOICE=off
// records and builds silent videos as before.
//
// CLI (used by build.sh / build-mobile.mjs), in voice-cli.mjs:
//   node voice-cli.mjs card <id> <desktop|mobile> <title|end|N> <default seconds>   → card length that fits its line
//   node voice-cli.mjs mix <id> <desktop|mobile> <video.mp4>                         → adds the voice track in place
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { speak } from './tts.mjs'

const HERE = path.dirname(new URL(import.meta.url).pathname)
const OUT = process.env.DEMO_OUT || path.join(HERE, 'out')

function envVoice() {
  const f = path.join(HERE, '.env')
  if (fs.existsSync(f)) {
    const m = fs.readFileSync(f, 'utf8').match(/^\s*DEMO_VOICE\s*=\s*"?([^"\s]+)"?\s*$/m)
    if (m) return m[1]
  }
  return process.env.DEMO_VOICE || 'en-US-Chirp3-HD-Aoede'
}
export const VOICE = envVoice()
export const voiceOn = VOICE !== 'off'

/** Gap after a line before the next one may start. */
export const GAP = 0.35
/** Lead-in before a card's line starts. */
const CARD_LEAD = 0.5

/** Caption text → what the voice says. Captions are written to be read; a few need help aloud. */
export function spoken(text) {
  return text
    .replace(/’/g, "'")
    .replace(/\bStep (\d+):/g, 'Step $1.')
    .replace(/₦\s?([\d,]+)/g, (_, n) => `${n.replace(/,/g, '')} naira`)
    .replace(/GH₵\s?([\d,]+)/g, (_, n) => `${n.replace(/,/g, '')} cedis`)
    .replace(/,?\s*GH₵/g, '')
    .replace(/\+(\d{3})\b/g, (_, d) => `plus ${d.split('').join(' ')}`)
    .replace(/\bN(\d[\d,]*)\b/g, (_, n) => `${n.replace(/,/g, '')} naira`)
    .replace(/\be\.g\./gi, 'for example')
    .replace(/\s+/g, ' ')
    .trim()
}

const seconds = (file) => {
  const s = +execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).trim()
  // An empty segment (the phone recorder writes nothing while the screen is still) must stop the build.
  if (!Number.isFinite(s) || s <= 0) throw new Error(`no video in ${file}: the part recorded nothing`)
  return s
}

const memo = new Map()
/** The spoken line for one caption: { file, seconds }, made once and cached on disk. */
export async function line(text) {
  const say = spoken(text)
  if (!voiceOn || !say) return null
  if (memo.has(say)) return memo.get(say)
  const dir = path.join(OUT, 'voice', VOICE)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, createHash('sha1').update(say).digest('hex').slice(0, 16) + '.mp3')
  if (!fs.existsSync(file)) await speak(say, VOICE, file)
  const out = { file, seconds: seconds(file) }
  memo.set(say, out)
  return out
}

/** Make every line a video uses before recording starts, so a take never pauses on the network. */
export async function prewarm(id) {
  if (!voiceOn) return
  const src = fs.readFileSync(path.join(HERE, 'videos', `${id}.mjs`), 'utf8')
  const texts = new Set()
  for (const m of src.matchAll(/caption\(\s*(['`])((?:\\.|(?!\1).)*)\1/g)) {
    if (!m[2].includes('${')) texts.add(m[2].replace(/\\u2019/g, '’').replace(/\\'/g, "'"))
  }
  const { default: v } = await import(`./videos/${id}.mjs`)
  for (const t of cardTexts(v)) texts.add(t)
  for (const t of texts) await line(t)
  console.log(`voice ${VOICE}: ${texts.size} lines ready`)
}

/** What each card says. */
function cardText(v, kind, which) {
  if (which === 'title') return `${v.title}.`
  if (which === 'end') return v.endText
  const parts = kind === 'mobile' ? v.mobileParts : v.parts
  const p = parts[Number(which) - 1]
  return `Part ${which}. ${p.title}.`
}
function cardTexts(v) {
  const out = [cardText(v, 'desktop', 'title'), cardText(v, 'desktop', 'end')]
  v.parts.forEach((_, i) => out.push(cardText(v, 'desktop', i + 1)))
  ;(v.mobileParts ?? []).forEach((_, i) => out.push(cardText(v, 'mobile', i + 1)))
  return out
}

/** Card length that leaves room for its line. */
async function cardSeconds(v, kind, which, base) {
  const l = await line(cardText(v, kind, which))
  return l ? Math.max(base, Math.ceil((CARD_LEAD + l.seconds + 0.8) * 2) / 2) : base
}

/**
 * Lay the voice under a built video. The layout mirrors the builders: title card, then for each
 * part a chapter card and the recorded part, then the end card. Segment lengths are read from
 * the segment files themselves, so the audio lands exactly where the picture is.
 */
async function mix(id, kind, video) {
  if (!voiceOn) return
  const { default: v } = await import(`./videos/${id}.mjs`)
  const O = path.join(OUT, id)
  const S = path.join(O, kind === 'mobile' ? 'm-segments' : 'segments')
  const segs = fs.readFileSync(path.join(S, 'list.txt'), 'utf8').split('\n').filter(Boolean)
    .map((l) => l.replace(/^file '/, '').replace(/'$/, ''))
    .map((f) => (path.isAbsolute(f) ? f : path.join(S, f)))
  const n = (kind === 'mobile' ? v.mobileParts : v.parts).length
  if (segs.length !== 2 + 2 * n) throw new Error(`unexpected segment list for ${id} ${kind}`)

  const clips = [] // { file, at }
  let t = 0
  const addCard = async (which, seg) => {
    const l = await line(cardText(v, kind, which))
    if (l) clips.push({ file: l.file, at: t + CARD_LEAD })
    t += seconds(seg)
  }
  await addCard('title', segs[0])
  for (let i = 1; i <= n; i++) {
    await addCard(i, segs[2 * i - 1])
    const meta = JSON.parse(fs.readFileSync(path.join(O, `${kind === 'mobile' ? 'm-' : ''}part${i}.json`), 'utf8'))
    for (const c of meta.captions ?? []) {
      if (!c.text || c.t < meta.start - 0.01) continue
      const l = await line(c.text)
      if (l) clips.push({ file: l.file, at: t + Math.max(0, c.t - meta.start) })
    }
    t += seconds(segs[2 * i])
  }
  await addCard('end', segs[segs.length - 1])

  const total = seconds(video)
  const inputs = ['-i', video]
  let graph = ''
  clips.forEach((c, k) => {
    inputs.push('-i', c.file)
    const ms = Math.round(c.at * 1000)
    graph += `[${k + 1}:a]aresample=48000,adelay=${ms}|${ms}[a${k}];`
  })
  graph += `${clips.map((_, k) => `[a${k}]`).join('')}amix=inputs=${clips.length}:normalize=0:dropout_transition=0,`
  graph += `apad,atrim=0:${total.toFixed(3)},loudnorm=I=-16:TP=-1.5:LRA=11[aout]`
  const tmp = video.replace(/\.mp4$/, '.voice.tmp.mp4')
  execFileSync('ffmpeg', ['-v', 'error', '-y', ...inputs, '-filter_complex', graph, '-map', '0:v', '-map', '[aout]',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-movflags', '+faststart', tmp])
  fs.renameSync(tmp, video)
  console.log(`voice added (${clips.length} lines, ${VOICE}): ${path.basename(video)}`)
}

export { cardSeconds, mix }
