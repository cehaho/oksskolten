import { describe, it, expect } from 'vitest'
import { normalizeUrl } from './url.js'

describe('normalizeUrl', () => {
  it('collapses consecutive slashes in the path only', () => {
    expect(normalizeUrl('https://example.com//kiji///a')).toBe('https://example.com/kiji/a')
    expect(normalizeUrl('https://example.com/a?next=//b')).toBe('https://example.com/a?next=//b')
  })

  it('uppercases percent-encoded hex', () => {
    expect(normalizeUrl('https://example.com/%e8%a8%98?q=%c3%a9')).toBe('https://example.com/%E8%A8%98?q=%C3%A9')
  })

  it('encodes raw Unicode the same way as its percent-encoded form', () => {
    expect(normalizeUrl('https://example.com/記')).toBe(normalizeUrl('https://example.com/%e8%a8%98'))
  })

  it('returns an unparseable value unchanged', () => {
    expect(normalizeUrl('not a url')).toBe('not a url')
  })
})
