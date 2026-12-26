import { describe, expect, it } from 'vitest'
import type { JournalAudio } from '../../../../shared/journal'
import { isReady, nextPosition } from './use-journal-audio'

function audio(...chapters: [segments: number, done: boolean][]): JournalAudio {
  return { edition_id: 1, status: 'running', error: null, chapters: chapters.map(([segments, done], i) => ({ theme: `t${i}`, segments, done })) }
}

describe('nextPosition', () => {
  it('moves to the next segment, then to the next chapter, then ends', () => {
    const a = audio([2, true], [1, true])
    expect(nextPosition(a, { chapter: 0, segment: 0 })).toEqual({ chapter: 0, segment: 1 })
    expect(nextPosition(a, { chapter: 0, segment: 1 })).toEqual({ chapter: 1, segment: 0 })
    expect(nextPosition(a, { chapter: 1, segment: 0 })).toBe('end')
  })

  it('waits for a chapter still being read instead of skipping its end', () => {
    const a = audio([1, false], [0, false])
    const next = nextPosition(a, { chapter: 0, segment: 0 })
    expect(next).toEqual({ chapter: 0, segment: 1 })
    expect(isReady(a, { chapter: 0, segment: 1 })).toBe(false)
  })
})
