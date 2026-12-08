// Command line for voice.mjs (kept separate: videos import lib.mjs, which imports voice.mjs).
//   node voice-cli.mjs card <id> <desktop|mobile> <title|end|N> <default seconds>
//   node voice-cli.mjs mix <id> <desktop|mobile> <video.mp4>
//   node voice-cli.mjs prewarm <id>
import { cardSeconds, mix, prewarm } from './voice.mjs'

const [cmd, id, kind, a, b] = process.argv.slice(2)
if (cmd === 'card') {
  const { default: v } = await import(`./videos/${id}.mjs`)
  console.log(await cardSeconds(v, kind, a, Number(b)))
} else if (cmd === 'mix') await mix(id, kind, a)
else if (cmd === 'prewarm') await prewarm(id)
else throw new Error('usage: node voice-cli.mjs card|mix|prewarm …')
