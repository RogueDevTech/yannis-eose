// Records each part of one video as its own scene (fresh browser context per part).
// Usage: node record.mjs <video-id> [part-number ...]   e.g. node record.mjs 01   or   node record.mjs 01 2
import { launch, scene, OUT } from './lib.mjs'
import { prewarm } from './voice.mjs'

const [id, ...only] = process.argv.slice(2)
if (!id) throw new Error('usage: node record.mjs <video-id> [part ...]')
const { default: v } = await import(`./videos/${id}.mjs`)

await prewarm(id)
const browser = await launch()
try {
  for (const [i, part] of v.parts.entries()) {
    const n = i + 1
    if (only.length && !only.includes(String(n))) continue
    if (v.beforeEachPart) await v.beforeEachPart() // e.g. reset demo notifications so every take matches
    const s = await scene(browser, `${id}/part${n}`, part.mobile ? { width: 390, height: 780, mobile: true } : part.tabs || part.who ? { height: 770, who: part.who } : {} /* 40px "On screen:" band on top */)
    console.log(`recording ${id} part ${n}: ${part.title}`)
    await part.run(s)
    await s.caption('', 200)
    await s.done()
  }
} finally {
  await browser.close()
}
console.log(`recorded: ${OUT}/${id}`)
