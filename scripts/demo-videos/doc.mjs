// Writes the text file that sits next to a video's Desktop and Mobile versions: what it is about,
// who it is for, and every on-screen step of each version, taken from the storyboard so the file
// always matches the videos.
// Usage: node doc.mjs <video-number> <output.txt> [desktop-seconds] [mobile-seconds]
import fs from 'node:fs'

const [id, out, dsecs, msecs] = process.argv.slice(2)
if (!id || !out) throw new Error('usage: node doc.mjs <video-number> <output.txt> [desktop-seconds] [mobile-seconds]')
const { default: v } = await import(`./videos/${id}.mjs`)

const captions = (fn) =>
  [...fn.toString().matchAll(/caption\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g)].map((m) => m[2]).filter(Boolean)
const len = (secs) => (secs ? `${Math.floor(secs / 60)} min ${String(Math.round(secs % 60)).padStart(2, '0')} s` : '')
const name = `${v.id} ${v.title}`
const mobile = v.mobileParts ?? []

const lines = [
  name,
  '='.repeat(name.length),
  '',
  `Video:    ${v.id}`,
  `Series:   ${v.series}`,
  `For:      ${v.audience}`,
  ...(v.signedInAs ? [`Shown as: ${v.signedInAs}`] : []),
  '',
  'WHAT THIS VIDEO IS ABOUT',
  v.subtitle,
  '',
  'THE VIDEOS IN THIS FOLDER',
  `  ${name} - Desktop.mp4${dsecs ? `   (${len(dsecs)})` : ''}`,
  '    How it looks on a laptop or desktop computer.',
  ...v.parts.map((p, i) => `    Part ${i + 1}. ${p.title}: ${p.sub}`),
]
if (mobile.length) {
  lines.push(
    `  ${name} - Mobile.mp4${msecs ? `   (${len(msecs)})` : ''}`,
    '    How it looks on an Android phone, in Chrome. Made to watch on a phone.',
    ...mobile.map((p, i) => `    Part ${i + 1}. ${p.title}: ${p.sub}`),
  )
}
lines.push('')

const section = (heading, parts) => {
  lines.push(heading, '-'.repeat(heading.length))
  for (const [i, p] of parts.entries()) {
    lines.push(`Part ${i + 1} of ${parts.length}: ${p.title}`)
    lines.push(`  Steps: ${p.steps.map((s, k) => `${k + 1}. ${s}`).join('   ')}`)
    for (const c of captions(p.run)) lines.push(`  - ${c}`)
    lines.push('')
  }
}
section('DESKTOP VIDEO, STEP BY STEP', v.parts)
if (mobile.length) section('MOBILE VIDEO, STEP BY STEP', mobile)

lines.push('KEY POINTS TO REMEMBER', v.endText, '')
if (v.next) lines.push(`NEXT VIDEO: ${v.next}`, '')
lines.push(
  'ABOUT THE DATA IN THESE VIDEOS',
  'Recorded on a demo copy of Yannis. Company, branch, country, product and offer names match the real system,',
  'but every person, phone number and order shown is made up. No real customer data appears in these videos.',
  'The phone shows "localhost" in the address bar because it is the demo copy: on your phone, use office.hqyannis.com.',
  '',
)
fs.writeFileSync(out, lines.join('\n'))
console.log(`doc: ${out}`)
