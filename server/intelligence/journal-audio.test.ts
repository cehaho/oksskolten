import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { FastifyInstance } from 'fastify'
import { setupTestDb } from '../__tests__/helpers/testDb.js'
import { buildApp } from '../__tests__/helpers/buildApp.js'
import { upsertSetting } from '../db.js'
import type { JournalAudio, JournalContent } from '../../shared/journal.js'

const { ask, speak, stop, startSpeaker, dirs } = vi.hoisted(() => ({
  ask: vi.fn(), speak: vi.fn(), stop: vi.fn(), startSpeaker: vi.fn(), dirs: { root: '' },
}))

vi.mock('../ai/providers/llm/index.js', () => ({
  getProvider: () => ({
    name: 'ollama',
    requireKey: () => {},
    createMessage: async (req: { messages: { content: string }[] }) => (
      { text: await (ask(req.messages[0].content) as Promise<string>), inputTokens: 1, outputTokens: 1 }
    ),
  }),
}))
vi.mock('../lib/pocket-tts.js', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/pocket-tts.js')>(),
  startSpeaker,
}))
// Without ffmpeg the segments stay WAV files
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: (_bin: string, _args: string[], cb: (err: Error) => void) => cb(Object.assign(new Error('missing'), { code: 'ENOENT' })),
}))
vi.mock('../paths.js', async importOriginal => ({
  ...await importOriginal<typeof import('../paths.js')>(),
  dataPath: (...parts: string[]) => path.join(dirs.root, ...parts),
}))

import { finishWav } from '../lib/pocket-tts.js'
import { createEdition, finishEdition } from './journal-db.js'
import { buildScriptPrompt, planChapters, splitScript } from './journal-audio.js'

/** 24 kHz mono 16-bit, with the wrong length a streamed header announces */
function streamedWav(samples = 240): Buffer {
  const wav = Buffer.alloc(44 + samples * 2)
  wav.write('RIFF', 0, 'latin1'); wav.writeUInt32LE(0xffffffff, 4); wav.write('WAVEfmt ', 8, 'latin1')
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(24000, 24); wav.writeUInt32LE(48000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
  wav.write('data', 36, 'latin1'); wav.writeUInt32LE(0xffffffff, 40)
  return wav
}

function section(theme: string, summary: string): JournalContent['sections'][number] {
  return { theme, label: theme.toUpperCase(), summary, article_count: 1, refs: [1], article_ids: [1], uncited: [] }
}

const CONTENT: JournalContent = {
  essentials: [{ text: 'Le point clé [1]', theme: 'ai', refs: [1] }],
  sections: [section('ai', 'Un modèle est sorti [1][2].'), section('empty', ''), section('_', 'Le reste [3].')],
  sources: [],
}

function finishedEdition(): number {
  const id = createEdition({ periodStart: null, periodEnd: '2026-12-26 08:00:00', articleCount: 1, sectionsTotal: 1 })
  finishEdition(id, CONTENT)
  return id
}

let app: FastifyInstance

async function audioOf(id: number): Promise<JournalAudio> {
  return (await app.inject({ method: 'GET', url: `/api/journal/audio/${id}` })).json() as JournalAudio
}
const listen = (id: number) => app.inject({ method: 'POST', url: `/api/journal/audio/${id}` })
async function settled(id: number): Promise<JournalAudio> {
  await vi.waitFor(async () => expect((await audioOf(id)).status).not.toBe('running'), { timeout: 5000 })
  return audioOf(id)
}

beforeEach(async () => {
  setupTestDb()
  upsertSetting('general.language', 'fr')
  dirs.root = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-audio-'))
  vi.clearAllMocks()
  ask.mockResolvedValue('Premier paragraphe.\n\nSecond paragraphe.')
  speak.mockImplementation(async () => streamedWav())
  startSpeaker.mockResolvedValue({ speak, stop })
  app = await buildApp()
})

afterEach(() => fs.rmSync(dirs.root, { recursive: true, force: true }))

describe('planChapters', () => {
  it('opens with the essentials, drops empty themes and citations', () => {
    expect(planChapters(CONTENT).map(c => [c.theme, c.source])).toEqual([
      ['_intro', '- Le point clé'],
      ['ai', 'Un modèle est sorti.'],
      ['_', 'Le reste.'],
    ])
  })

  it('has nothing to read when every theme is empty', () => {
    expect(planChapters({ ...CONTENT, sections: [section('ai', '')] })).toEqual([])
  })
})

describe('buildScriptPrompt', () => {
  it('greets only in the opening and signs off only at the end', () => {
    const plan = planChapters(CONTENT)
    expect(buildScriptPrompt(plan, 0, 'French')).toContain('short greeting')
    expect(buildScriptPrompt(plan, 1, 'French')).toContain('do not conclude')
    expect(buildScriptPrompt(plan, 2, 'French')).toContain('sign-off')
  })
})

describe('splitScript', () => {
  it('keeps what is read and drops markup', () => {
    expect(splitScript('# Titre\n\n**Gras** et [3] un lien https://a.b/c ici.\n---\n- Point.')).toEqual([
      'Titre', 'Gras et un lien ici.', 'Point.',
    ])
  })

  it('cuts a long paragraph between sentences without losing any', () => {
    const paragraph = Array.from({ length: 12 }, (_, i) => `Phrase ${i} ${'mot '.repeat(18)}fin.`).join(' ')
    const segments = splitScript(paragraph)
    expect(segments.length).toBeGreaterThan(1)
    expect(segments.every(s => s.endsWith('fin.'))).toBe(true)
    expect(segments.join(' ')).toBe(paragraph)
  })
})

describe('finishWav', () => {
  it('writes the real length and adds the pause', () => {
    const wav = finishWav(streamedWav(240), 100)
    expect(wav.readUInt32LE(40)).toBe(240 * 2 + 4800)
    expect(wav.length).toBe(44 + 240 * 2 + 4800)
  })

  it('rejects an answer without audio', () => {
    expect(() => finishWav(Buffer.from('oops'), 0)).toThrow('no audio')
  })
})

describe('journal audio API', () => {
  it('reads every chapter and serves the segments', async () => {
    const id = finishedEdition()
    expect((await audioOf(id)).status).toBe('none')
    expect((await listen(id)).statusCode).toBe(202)

    const audio = await settled(id)
    expect(audio).toMatchObject({ status: 'done', error: null })
    expect(audio.chapters).toEqual(['_intro', 'ai', '_'].map(theme => ({ theme, segments: 2, done: true })))
    expect(startSpeaker).toHaveBeenCalledWith('french')
    expect(stop).toHaveBeenCalledOnce()

    const segment = await app.inject({ method: 'GET', url: `/api/journal/audio/${id}/2/1` })
    expect(segment.statusCode).toBe(200)
    expect(segment.headers['content-type']).toBe('audio/wav')
    expect((await app.inject({ method: 'GET', url: `/api/journal/audio/${id}/2/2` })).statusCode).toBe(404)

    // Asking again plays what exists
    await listen(id)
    expect(startSpeaker).toHaveBeenCalledOnce()
  })

  it('resumes after a failure without redoing finished chapters', async () => {
    const id = finishedEdition()
    ask.mockResolvedValueOnce('Bonjour.').mockRejectedValueOnce(new Error('model offline'))
    await listen(id)
    expect(await settled(id)).toMatchObject({ status: 'error', error: 'model offline' })
    expect(stop).toHaveBeenCalledOnce()

    ask.mockClear()
    await listen(id)
    const audio = await settled(id)
    expect(audio.status).toBe('done')
    expect(audio.chapters.map(c => c.segments)).toEqual([1, 2, 2])
    expect(ask).toHaveBeenCalledTimes(2)
  })

  it('reads one edition at a time', async () => {
    const first = finishedEdition()
    const second = finishedEdition()
    let release = () => {}
    startSpeaker.mockReturnValueOnce(new Promise(resolve => { release = () => resolve({ speak, stop }) }))
    await listen(first)
    const res = await listen(second)
    expect(res.statusCode).toBe(409)
    release()
    await settled(first)
  })

  it('reports a reading the server left unfinished', async () => {
    const id = finishedEdition()
    const dir = path.join(dirs.root, 'journal-audio', String(id))
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ edition_id: id, status: 'running', error: null, chapters: [] }))
    expect(await audioOf(id)).toMatchObject({ status: 'error', error: 'interrupted' })
  })

  it('keeps the audio of the five newest editions', async () => {
    const ids = Array.from({ length: 6 }, finishedEdition)
    for (const id of ids) { await listen(id); await settled(id) }
    const kept = fs.readdirSync(path.join(dirs.root, 'journal-audio')).map(Number).sort((a, b) => a - b)
    expect(kept).toEqual(ids.slice(1))
  })

  it('refuses a language without a voice and an unknown edition', async () => {
    const id = finishedEdition()
    upsertSetting('general.language', 'ja')
    expect((await listen(id)).statusCode).toBe(400)
    expect((await listen(9999)).statusCode).toBe(404)
  })
})
