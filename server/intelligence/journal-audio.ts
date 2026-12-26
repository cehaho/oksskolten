import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { getSetting } from '../db.js'
import { logger } from '../logger.js'
import { dataPath } from '../paths.js'
import { finishWav, startSpeaker, ttsLanguage, type Speaker } from '../lib/pocket-tts.js'
import { DEFAULT_LANGUAGE, languageName } from '../../shared/lang.js'
import { INTRO_KEY, NO_THEME_KEY } from '../../shared/journal.js'
import type { JournalAudio, JournalContent } from '../../shared/journal.js'
import { JournalBusyError, resolveLlm, type Llm } from './journal.js'

const execFileAsync = promisify(execFile)
const log = logger.child('journal-audio')

/** Older editions lose their audio: it can always be generated again */
const KEPT_EDITIONS = 5
const SCRIPT_MAX_TOKENS = 1500
/** A segment is generated whole before it plays, so long paragraphs are cut */
const MAX_SEGMENT_CHARS = 450
const PARAGRAPH_PAUSE_MS = 450

export interface ScriptChapter {
  theme: string
  label: string
  /** Written text the script is made from */
  source: string
}

function stripCitations(text: string): string {
  return text.replace(/\s*\[\d+\]/g, '').trim()
}

/** The introduction, then every theme that has something to say */
export function planChapters(content: JournalContent): ScriptChapter[] {
  const themes = content.sections
    .filter(s => s.summary.trim())
    .map(s => ({ theme: s.theme, label: s.theme === NO_THEME_KEY ? 'other news' : s.label, source: stripCitations(s.summary) }))
  if (themes.length === 0) return []
  const essentials = content.essentials.map(e => `- ${stripCitations(e.text)}`).join('\n')
  const intro = essentials || `Themes: ${themes.map(c => c.label).join(', ')}`
  return [{ theme: INTRO_KEY, label: 'introduction', source: intro }, ...themes]
}

export function buildScriptPrompt(chapters: ScriptChapter[], index: number, language: string): string {
  const chapter = chapters[index]
  const isIntro = index === 0
  const isLast = index === chapters.length - 1
  return [
    `You write the script of a radio news bulletin, read aloud by a single presenter to a single listener. Write it in ${language}.`,
    '',
    '## Task',
    isIntro
      ? '- Write the opening: one short greeting, then the headlines below in a few lively sentences.'
      : `- Rewrite the text below as the part of the bulletin about "${chapter.label}". Open with a short, natural transition. Do not greet: the bulletin has already started.`,
    isLast ? '- This is the last part: end with one short sign-off sentence.' : '- The bulletin goes on after this part: do not conclude or say goodbye.',
    '- Write for the ear: short sentences, one idea each, connected the way a presenter speaks.',
    '- Keep every fact, name and figure of the text. Add nothing that is not in it.',
    '- Write symbols, units and abbreviations the way they are said aloud.',
    '- Short paragraphs of 2 to 4 sentences, separated by a blank line.',
    '- Output only the words to read: no title, no list, no markdown, no web address, no stage direction.',
    '',
    '## Text',
    chapter.source,
  ].join('\n')
}

/** Cut a script into the segments that are synthesized and played one by one */
export function splitScript(script: string): string[] {
  const paragraphs = script
    .replace(/\[\d+(?:\s*[,;]\s*\d+)*\]/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .split(/\n+/)
    .map(p => p.replace(/^\s*(?:#+|[-*•>])\s+/, '').replace(/[*_`#]/g, '').replace(/\s+/g, ' ').trim())
    // A line with nothing to pronounce ("---") makes the synthesizer fail
    .filter(p => /[\p{L}\p{N}]/u.test(p))

  return paragraphs.flatMap(paragraph => {
    const segments: string[] = []
    let current = ''
    for (const sentence of paragraph.split(/(?<=[.!?…]["»”]?)\s+(?=[\p{Lu}\p{N}«"“])/u)) {
      if (current && current.length + sentence.length > MAX_SEGMENT_CHARS) {
        segments.push(current)
        current = sentence
      } else {
        current = current ? `${current} ${sentence}` : sentence
      }
    }
    return [...segments, current]
  })
}

function editionDir(editionId: number): string {
  return dataPath('journal-audio', String(editionId))
}

function manifestPath(editionId: number): string {
  return path.join(editionDir(editionId), 'manifest.json')
}

/** The reading in progress. One at a time: it uses the CPU cores a second one would need. */
let running: JournalAudio | null = null

function save(audio: JournalAudio): void {
  fs.writeFileSync(manifestPath(audio.edition_id), JSON.stringify(audio))
}

export function getJournalAudio(editionId: number): JournalAudio {
  if (running?.edition_id === editionId) return running
  try {
    const audio = JSON.parse(fs.readFileSync(manifestPath(editionId), 'utf8')) as JournalAudio
    // Nothing is reading it any more: the server stopped midway
    return audio.status === 'running' ? { ...audio, status: 'error', error: 'interrupted' } : audio
  } catch {
    return { edition_id: editionId, status: 'none', error: null, chapters: [] }
  }
}

export function audioSegmentPath(editionId: number, chapter: number, segment: number): string | null {
  const base = path.join(editionDir(editionId), `${chapter}-${segment}`)
  return [`${base}.mp3`, `${base}.wav`].find(f => fs.existsSync(f)) ?? null
}

/** MP3 is a sixth of the size, which matters on a phone; without ffmpeg the WAV is served as is */
async function writeSegment(base: string, wav: Buffer): Promise<void> {
  const wavPath = `${base}.wav`
  fs.writeFileSync(wavPath, wav)
  try {
    await execFileAsync('ffmpeg', ['-y', '-loglevel', 'error', '-i', wavPath, '-b:a', '64k', `${base}.mp3`])
    fs.rmSync(wavPath)
  } catch (err) {
    fs.rmSync(`${base}.mp3`, { force: true })
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') log.warn(`ffmpeg failed, keeping the WAV: ${String(err)}`)
  }
}

function pruneOldAudio(): void {
  const root = dataPath('journal-audio')
  const ids = fs.readdirSync(root).filter(name => /^\d+$/.test(name)).map(Number).sort((a, b) => b - a)
  for (const id of ids.slice(KEPT_EDITIONS)) {
    if (id !== running?.edition_id) fs.rmSync(editionDir(id), { recursive: true, force: true })
  }
}

async function readEdition(audio: JournalAudio, plan: ScriptChapter[], llm: Llm, language: string, ttsModel: string): Promise<void> {
  const todo = audio.chapters.map((_, i) => i).filter(i => !audio.chapters[i].done)
  const askScript = (index: number) => {
    const script = llm.ask(buildScriptPrompt(plan, index, language), SCRIPT_MAX_TOKENS)
    // Awaited later: without a handler, an early failure would count as unhandled
    script.catch(() => {})
    return script
  }

  let speaker: Speaker | null = null
  try {
    let nextScript = askScript(todo[0])
    speaker = await startSpeaker(ttsModel)
    for (const [position, index] of todo.entries()) {
      const segments = splitScript(await nextScript)
      if (segments.length === 0) throw new Error('the model returned an empty script')
      // Written while this chapter is being read, so that the next one does not wait
      if (position + 1 < todo.length) nextScript = askScript(todo[position + 1])

      const chapter = audio.chapters[index]
      for (const [n, text] of segments.entries()) {
        const wav = finishWav(await speaker.speak(text), PARAGRAPH_PAUSE_MS)
        await writeSegment(path.join(editionDir(audio.edition_id), `${index}-${n}`), wav)
        chapter.segments = n + 1
      }
      chapter.done = true
      save(audio)
    }
  } finally {
    speaker?.stop()
  }
}

/**
 * Read an edition aloud in the background. Finished audio is returned as is;
 * a reading that was cut short resumes at its first incomplete chapter.
 */
export function startJournalAudio(editionId: number, content: JournalContent): JournalAudio {
  if (running) {
    if (running.edition_id === editionId) return running
    throw new JournalBusyError('Another edition is being read')
  }
  const existing = getJournalAudio(editionId)
  if (existing.status === 'done') return existing

  const locale = getSetting('general.language') || DEFAULT_LANGUAGE
  const ttsModel = ttsLanguage(locale)
  if (!ttsModel) throw new Error(`No voice for ${languageName(locale)}`)
  const plan = planChapters(content)
  if (plan.length === 0) throw new Error('This edition has nothing to read')
  const llm = resolveLlm()

  const audio: JournalAudio = {
    edition_id: editionId,
    status: 'running',
    error: null,
    chapters: plan.map((c, i) => (
      existing.chapters[i]?.done ? existing.chapters[i] : { theme: c.theme, segments: 0, done: false }
    )),
  }
  fs.mkdirSync(editionDir(editionId), { recursive: true })
  save(audio)
  running = audio

  void readEdition(audio, plan, llm, languageName(locale), ttsModel).then(() => {
    audio.status = 'done'
    log.info(`edition ${editionId}: ${audio.chapters.length} chapters read`)
  }).catch((err: unknown) => {
    audio.status = 'error'
    audio.error = err instanceof Error ? err.message : String(err)
    log.error(`edition ${editionId} failed: ${audio.error}`)
  }).finally(() => {
    running = null
    save(audio)
    pruneOldAudio()
  }).catch((err: unknown) => {
    // A full disk, for instance: nobody awaits this job, and it must not take the server down
    log.error(`edition ${editionId}: could not store the audio state: ${String(err)}`)
  })
  return audio
}
