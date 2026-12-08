// Records the MOBILE version of one video on the Android emulator (Yannis_Demo_Pixel_7).
// Usage: node record-mobile.mjs <video-number> [part ...]   e.g. node record-mobile.mjs 01
import { connect, androidScene } from './android.mjs'
import { OUT } from './lib.mjs'
import { prewarm } from './voice.mjs'

const [id, ...only] = process.argv.slice(2)
if (!id) throw new Error('usage: node record-mobile.mjs <video-number> [part ...]')
const { default: v } = await import(`./videos/${id}.mjs`)
if (!v.mobileParts?.length) throw new Error(`video ${id} has no mobileParts`)

await prewarm(id)
const device = await connect()
try {
  for (const [i, part] of v.mobileParts.entries()) {
    const n = i + 1
    if (only.length && !only.includes(String(n))) continue
    console.log(`recording ${id} mobile part ${n}: ${part.title}`)
    if (v.beforeEachPart) await v.beforeEachPart() // e.g. reset demo notifications so every take matches
    const s = await androidScene(`${id}/m-part${n}`, { fresh: !!part.fresh })
    try { await part.run(s) } finally { await s.done() }
  }
} finally {
  await device.close()
}
console.log(`recorded: ${OUT}/${id} (mobile)`)
process.exit(0)
