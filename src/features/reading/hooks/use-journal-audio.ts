import { useCallback, useEffect, useRef, useState } from 'react'
import useSWR from 'swr'
import { apiPost, authHeaders, fetcher } from '@/lib/fetcher'
import type { JournalAudio } from '../../../../shared/journal'

const POLL_MS = 1500
const RATE_KEY = 'journal-audio-rate'
export const RATES = [1, 1.25, 1.5, 1.75, 2]

interface Position {
  chapter: number
  segment: number
}

/** idle: not started. waiting: the next segment is not synthesized yet. */
export type PlayerState = 'idle' | 'waiting' | 'playing' | 'paused'

/**
 * What follows a position. 'end' when the edition is over; the position
 * itself may not be synthesized yet, see isReady().
 */
export function nextPosition(audio: JournalAudio, { chapter, segment }: Position): Position | 'end' {
  const current = audio.chapters[chapter]
  if (segment + 1 < current.segments || !current.done) return { chapter, segment: segment + 1 }
  return chapter + 1 < audio.chapters.length ? { chapter: chapter + 1, segment: 0 } : 'end'
}

export function isReady(audio: JournalAudio, { chapter, segment }: Position): boolean {
  return segment < (audio.chapters[chapter]?.segments ?? 0)
}

/** Played on the click itself: browsers refuse a sound that starts seconds after the gesture */
function silentWav(): Blob {
  const wav = new DataView(new ArrayBuffer(46))
  const text = (offset: number, value: string) => [...value].forEach((c, i) => wav.setUint8(offset + i, c.charCodeAt(0)))
  text(0, 'RIFF'); wav.setUint32(4, 38, true); text(8, 'WAVEfmt ')
  wav.setUint32(16, 16, true); wav.setUint16(20, 1, true); wav.setUint16(22, 1, true)
  wav.setUint32(24, 24000, true); wav.setUint32(28, 48000, true); wav.setUint16(32, 2, true); wav.setUint16(34, 16, true)
  text(36, 'data'); wav.setUint32(40, 2, true)
  return new Blob([wav.buffer], { type: 'audio/wav' })
}

function storedRate(): number {
  const rate = Number(localStorage.getItem(RATE_KEY))
  return RATES.includes(rate) ? rate : 1
}

/**
 * Plays a spoken edition segment by segment, while the server is still
 * synthesizing the rest. Segments are fetched with the auth header and played
 * from object URLs, since an <audio> element cannot send one.
 */
export function useJournalAudio(editionId: number, onError: (message: string) => void) {
  const [state, setState] = useState<PlayerState>('idle')
  const [position, setPosition] = useState<Position>({ chapter: 0, segment: 0 })
  const [rate, setRateState] = useState(storedRate)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  /** Position of the segment in the element */
  const loadedRef = useRef<Position | null>(null)
  const cache = useRef(new Map<string, Promise<string>>())
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError

  const { data, mutate } = useSWR<JournalAudio>(
    state === 'idle' ? null : `/api/journal/audio/${editionId}`,
    fetcher,
    // Also with the screen off, or listening would stop at the last known segment
    { refreshInterval: latest => (latest?.status === 'running' ? POLL_MS : 0), refreshWhenHidden: true },
  )

  const load = useCallback((p: Position): Promise<string> => {
    const url = `/api/journal/audio/${editionId}/${p.chapter}/${p.segment}`
    let pending = cache.current.get(url)
    if (!pending) {
      pending = fetch(url, { headers: authHeaders() }).then(async res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return URL.createObjectURL(await res.blob())
      })
      // A failed download may be retried
      pending.catch(() => cache.current.delete(url))
      cache.current.set(url, pending)
    }
    return pending
  }, [editionId])

  const stop = useCallback(() => {
    audioRef.current?.pause()
    setState('idle')
    setPosition({ chapter: 0, segment: 0 })
  }, [])

  // The element and the downloaded segments live as long as the edition is shown
  useEffect(() => {
    const segments = cache.current
    return () => {
      audioRef.current?.pause()
      audioRef.current = null
      for (const url of segments.values()) url.then(u => URL.revokeObjectURL(u), () => {})
      segments.clear()
    }
  }, [editionId])

  // Waiting for a segment: play it as soon as it exists
  useEffect(() => {
    if (state !== 'waiting' || !data) return
    if (!isReady(data, position)) {
      const chapter = data.chapters[position.chapter]
      if (data.status === 'error') {
        onErrorRef.current(data.error ?? '')
        stop()
      } else if (chapter?.done) {
        // The segment before was the last one, which only shows once the chapter is done
        const next = nextPosition(data, { chapter: position.chapter, segment: chapter.segments - 1 })
        if (next === 'end') stop()
        else setPosition(next)
      }
      return
    }
    let cancelled = false
    load(position).then(async url => {
      const audio = audioRef.current
      if (cancelled || !audio) return
      audio.src = url
      loadedRef.current = position
      audio.playbackRate = rate
      await audio.play()
      if (!cancelled) setState('playing')
    }).catch((err: unknown) => {
      if (cancelled) return
      onErrorRef.current(err instanceof Error ? err.message : String(err))
      setState('paused')
    })
    return () => { cancelled = true }
  }, [state, data, position, load, rate, stop])

  // Download the following segment ahead, so that it starts without a gap
  useEffect(() => {
    if (state !== 'playing' || !data) return
    const next = nextPosition(data, position)
    if (next !== 'end' && isReady(data, next)) load(next).catch(() => {})
  }, [state, data, position, load])

  const goTo = useCallback((p: Position) => {
    audioRef.current?.pause()
    setPosition(p)
    setState('waiting')
  }, [])

  const handleEnded = useRef(() => {})
  handleEnded.current = () => {
    if (state !== 'playing' || !data) return
    const next = nextPosition(data, position)
    if (next === 'end') stop()
    else goTo(next)
  }

  // Headphones unplugged, a call, the lock screen controls: the system pauses and resumes on its own
  const handleSystem = useRef((_playing: boolean) => {})
  handleSystem.current = playing => {
    if (playing && state === 'paused') setState('playing')
    if (!playing && state === 'playing' && !audioRef.current?.ended) setState('paused')
  }

  const start = useCallback(async () => {
    const audio = new Audio(URL.createObjectURL(silentWav()))
    audio.addEventListener('ended', () => handleEnded.current())
    audio.addEventListener('pause', () => handleSystem.current(false))
    audio.addEventListener('play', () => handleSystem.current(true))
    audioRef.current = audio
    void audio.play().catch(() => {})
    setPosition({ chapter: 0, segment: 0 })
    try {
      const started = await apiPost(`/api/journal/audio/${editionId}`) as JournalAudio
      setState('waiting')
      await mutate(started, { revalidate: false })
    } catch (err) {
      onErrorRef.current(err instanceof Error ? err.message : String(err))
      setState('idle')
    }
  }, [editionId, mutate])

  const toggle = useCallback(() => {
    const audio = audioRef.current
    if (state === 'playing') {
      audio?.pause()
      setState('paused')
    } else if (state === 'paused') {
      // The element still holds the previous segment when a download failed: ask for it again
      if (loadedRef.current !== position) setState('waiting')
      else void audio?.play().then(() => setState('playing'), () => {})
    }
  }, [state, position])

  const setRate = useCallback((value: number) => {
    localStorage.setItem(RATE_KEY, String(value))
    setRateState(value)
    if (audioRef.current) audioRef.current.playbackRate = value
  }, [])

  const goToChapter = useCallback((chapter: number) => goTo({ chapter, segment: 0 }), [goTo])

  return { state, audio: data, chapter: position.chapter, rate, start, toggle, stop, setRate, goToChapter }
}
