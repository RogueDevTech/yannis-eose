// Voice-over for the demo videos: Google Cloud Text-to-Speech (Chirp 3 HD voices).
// The key lives in scripts/demo-videos/.env (git-ignored) as GOOGLE_TTS_API_KEY and is never printed.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const ENV = new URL('./.env', import.meta.url)

function apiKey() {
  if (existsSync(ENV)) {
    for (const line of readFileSync(ENV, 'utf8').split('\n')) {
      const m = line.match(/^\s*GOOGLE_TTS_API_KEY\s*=\s*"?([^"\s]+)"?\s*$/)
      if (m) return m[1]
    }
  }
  if (process.env.GOOGLE_TTS_API_KEY) return process.env.GOOGLE_TTS_API_KEY
  throw new Error('GOOGLE_TTS_API_KEY missing from scripts/demo-videos/.env')
}

async function call(path, body) {
  const res = await fetch(`https://texttospeech.googleapis.com/v1/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': apiKey() },
    body: body ? JSON.stringify(body) : undefined,
  })
  const json = await res.json()
  if (!res.ok) throw new Error(`Text-to-Speech ${res.status}: ${json.error?.message ?? 'request failed'}`)
  return json
}

/** Chirp 3 HD voices for a language, e.g. 'en-US' → [{ name, gender }]. */
export async function listVoices(languageCode) {
  const { voices = [] } = await call(`voices?languageCode=${languageCode}`)
  return voices
    .filter((v) => v.name.includes('Chirp3-HD'))
    .map((v) => ({ name: v.name, gender: v.ssmlGender }))
}

/** Speak `text` with `voice` (e.g. 'en-US-Chirp3-HD-Charon') into an MP3 file. */
export async function speak(text, voice, outFile, { speakingRate = 1.0 } = {}) {
  const languageCode = voice.split('-').slice(0, 2).join('-')
  const { audioContent } = await call('text:synthesize', {
    input: { text },
    voice: { languageCode, name: voice },
    audioConfig: { audioEncoding: 'MP3', speakingRate },
  })
  writeFileSync(outFile, Buffer.from(audioContent, 'base64'))
  return outFile
}

if (import.meta.url === `file://${process.argv[1]}` && process.argv[2] === 'voices') {
  for (const lang of ['en-US', 'en-GB']) {
    const v = await listVoices(lang)
    console.log(lang, v.length, v.map((x) => `${x.name.split('-').pop()}(${x.gender[0]})`).join(' '))
  }
}
