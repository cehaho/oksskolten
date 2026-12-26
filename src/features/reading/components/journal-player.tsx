import { useEffect } from 'react'
import { toast } from 'sonner'
import { Headphones, LoaderCircle, Pause, Play, SkipBack, SkipForward, X } from 'lucide-react'
import { useI18n } from '@/i18n'
import { IconButton } from '@/components/ui/icon-button'
import { INTRO_KEY } from '../../../../shared/journal'
import { RATES, useJournalAudio } from '../hooks/use-journal-audio'

/** The journal read aloud: a Listen button, then a bar that stays in view while listening */
export function JournalPlayer({ editionId, themes }: {
  editionId: number
  themes: { theme: string; label: string }[]
}) {
  const { t } = useI18n()
  const { state, audio, chapter, rate, start, toggle, stop, setRate, goToChapter } = useJournalAudio(editionId, error => {
    toast.error(error === 'tts_unavailable' ? t('journal.audioUnavailable') : t('journal.audioFailed', { error }))
  })

  const chapters = audio?.chapters ?? []
  const labelOf = (theme: string) => (
    theme === INTRO_KEY ? t('journal.essentials') : themes.find(s => s.theme === theme)?.label ?? theme
  )
  const title = chapters[chapter] ? labelOf(chapters[chapter].theme) : ''
  const hasPrevious = chapter > 0
  const hasNext = chapter + 1 < chapters.length
  const listening = state !== 'idle'

  // Lock screen and headphone controls
  useEffect(() => {
    if (!listening || !('mediaSession' in navigator)) return
    const session = navigator.mediaSession
    session.metadata = new MediaMetadata({ title, artist: t('journal.title') })
    session.setActionHandler('previoustrack', hasPrevious ? () => goToChapter(chapter - 1) : null)
    session.setActionHandler('nexttrack', hasNext ? () => goToChapter(chapter + 1) : null)
    return () => {
      session.metadata = null
      session.setActionHandler('previoustrack', null)
      session.setActionHandler('nexttrack', null)
    }
  }, [listening, title, chapter, hasPrevious, hasNext, goToChapter, t])

  if (!listening) {
    return (
      <button
        type="button"
        onClick={() => { void start() }}
        className="flex h-11 items-center gap-2 self-start rounded-xl border border-border bg-bg-card px-4 text-sm font-semibold text-text transition-colors hover:bg-hover"
      >
        <Headphones size={16} strokeWidth={1.8} aria-hidden="true" />
        {t('journal.listen')}
      </button>
    )
  }

  const waiting = state === 'waiting'
  const playLabel = waiting ? t('journal.audioPreparing') : state === 'playing' ? t('journal.audioPause') : t('journal.audioPlay')
  const selectClass = 'h-9 rounded-lg bg-bg-subtle px-2 text-sm text-text outline-hidden focus-visible:ring-2 focus-visible:ring-accent'
  return (
    <div
      className="sticky z-20 flex items-center gap-1.5 rounded-2xl border border-border bg-bg-card px-3 py-2 shadow-md"
      style={{ top: 'calc(var(--header-height) + 0.5rem)' }}
    >
      <IconButton size="lg" onClick={() => goToChapter(chapter - 1)} disabled={!hasPrevious} aria-label={t('journal.audioPrevious')} title={t('journal.audioPrevious')}>
        <SkipBack size={16} strokeWidth={1.8} aria-hidden="true" />
      </IconButton>
      <button
        type="button"
        onClick={toggle}
        disabled={waiting}
        aria-label={playLabel}
        title={playLabel}
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-text text-bg"
      >
        {waiting
          ? <LoaderCircle size={18} className="animate-spin" aria-hidden="true" />
          : state === 'playing' ? <Pause size={18} aria-hidden="true" /> : <Play size={18} aria-hidden="true" />}
      </button>
      <IconButton size="lg" onClick={() => goToChapter(chapter + 1)} disabled={!hasNext} aria-label={t('journal.audioNext')} title={t('journal.audioNext')}>
        <SkipForward size={16} strokeWidth={1.8} aria-hidden="true" />
      </IconButton>
      <select
        value={chapter}
        onChange={e => goToChapter(Number(e.target.value))}
        aria-label={t('journal.audioTheme')}
        className={`${selectClass} min-w-0 flex-1 truncate font-semibold`}
      >
        {chapters.map((c, i) => <option key={c.theme} value={i}>{labelOf(c.theme)}</option>)}
      </select>
      <select value={rate} onChange={e => setRate(Number(e.target.value))} aria-label={t('journal.audioSpeed')} className={`${selectClass} shrink-0`}>
        {RATES.map(r => <option key={r} value={r}>{`${r}×`}</option>)}
      </select>
      <IconButton size="lg" onClick={stop} aria-label={t('journal.audioStop')} title={t('journal.audioStop')}>
        <X size={16} strokeWidth={1.8} aria-hidden="true" />
      </IconButton>
    </div>
  )
}
