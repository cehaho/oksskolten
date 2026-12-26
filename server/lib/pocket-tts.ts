import { spawn, type ChildProcess } from 'node:child_process'
import net from 'node:net'
import { logger } from '../logger.js'

const log = logger.child('tts')

/**
 * Local speech synthesis with Kyutai's Pocket TTS, an external program that
 * runs on two CPU cores. Its server mode is started for the length of one job
 * and stopped after: loading the model takes seconds, too long to repeat per
 * paragraph, and it holds over a gigabyte of memory, too much to keep around.
 */

/** Locale code → Pocket TTS model. The default voice follows the model. */
const TTS_LANGUAGES: Record<string, string> = {
  en: 'english',
  fr: 'french',
  de: 'german',
  es: 'spanish',
  pt: 'portuguese',
  it: 'italian',
}

/** The first start downloads the model */
const START_TIMEOUT_MS = 10 * 60_000
const HEALTH_POLL_MS = 250
const SPEAK_TIMEOUT_MS = 5 * 60_000

export const TTS_UNAVAILABLE = 'tts_unavailable'

export interface Speaker {
  /** WAV audio of the text */
  speak(text: string): Promise<Buffer>
  stop(): void
}

export function ttsLanguage(locale: string): string | undefined {
  return TTS_LANGUAGES[locale]
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
  })
}

export async function startSpeaker(language: string): Promise<Speaker> {
  const port = await freePort()
  const child: ChildProcess = spawn(
    process.env.POCKET_TTS_PATH || 'pocket-tts',
    ['serve', '--language', language, '--host', '127.0.0.1', '--port', String(port)],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  )
  const stop = () => { child.kill() }
  process.once('exit', stop)

  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000) })

  let failure: Error | null = null
  child.once('error', (err: NodeJS.ErrnoException) => {
    failure = new Error(err.code === 'ENOENT' ? TTS_UNAVAILABLE : err.message)
  })
  child.once('exit', code => {
    process.removeListener('exit', stop)
    failure ??= new Error(`pocket-tts exited with code ${code}`)
    if (code) log.error(`pocket-tts exited with code ${code}: ${stderr.trim()}`)
  })

  const base = `http://127.0.0.1:${port}`
  const deadline = Date.now() + START_TIMEOUT_MS
  for (;;) {
    if (failure) throw failure
    if (Date.now() > deadline) {
      stop()
      throw new Error('pocket-tts did not start in time')
    }
    const ready = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) }).then(r => r.ok, () => false)
    if (ready) break
    await new Promise(resolve => setTimeout(resolve, HEALTH_POLL_MS))
  }

  return {
    async speak(text) {
      const form = new FormData()
      form.append('text', text)
      const res = await fetch(`${base}/tts`, { method: 'POST', body: form, signal: AbortSignal.timeout(SPEAK_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`pocket-tts answered ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    },
    stop,
  }
}

/**
 * Rebuild a WAV streamed by Pocket TTS: its header is written before the
 * length is known, so it announces a wrong one. Silence is added at the end,
 * the breath between two paragraphs.
 */
export function finishWav(streamed: Buffer, silenceMs: number): Buffer {
  const HEADER_BYTES = 44
  if (streamed.length <= HEADER_BYTES || streamed.toString('latin1', 0, 4) !== 'RIFF' || streamed.toString('latin1', 36, 40) !== 'data') {
    throw new Error('pocket-tts returned no audio')
  }
  const byteRate = streamed.readUInt32LE(28)
  const blockAlign = streamed.readUInt16LE(32)
  const silence = Buffer.alloc(Math.round((byteRate * silenceMs) / 1000 / blockAlign) * blockAlign)
  const wav = Buffer.concat([streamed, silence])
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.writeUInt32LE(wav.length - HEADER_BYTES, 40)
  return wav
}
