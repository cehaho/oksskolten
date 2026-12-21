import { describe, it, expect, afterAll } from 'vitest'
import { applyBypassPaywalls, closeBypassPool, isBypassCandidate } from './index.js'

afterAll(async () => {
  await closeBypassPool()
})

describe('applyBypassPaywalls (facade)', () => {
  it('passes through unsupported hosts without touching the pool', async () => {
    const html = `<html><body>${'<p>plain page</p>'.repeat(50)}</body></html>`
    const result = await applyBypassPaywalls('https://blog.example.org/post', html)
    expect(result).toEqual({ html, bypassed: false })
    await expect(isBypassCandidate('https://blog.example.org/post')).resolves.toBe(false)
  })

  it('passes through short bodies', async () => {
    const html = '<html><body>tiny</body></html>'
    const result = await applyBypassPaywalls('https://www.lemonde.fr/x_1234567_4409.html', html)
    expect(result.bypassed).toBe(false)
  })

  it('honours the PAYWALL_BYPASS_ENABLED=0 kill switch', async () => {
    process.env.PAYWALL_BYPASS_ENABLED = '0'
    try {
      const html = `<html><body>${'<p>paywalled site</p>'.repeat(50)}</body></html>`
      const result = await applyBypassPaywalls('https://www.nytimes.com/2026/01/01/x.html', html)
      expect(result).toEqual({ html, bypassed: false })
    } finally {
      delete process.env.PAYWALL_BYPASS_ENABLED
    }
  })

  it('applies DOM-only rules through the worker pool', async () => {
    // tes.com rules need no network, so this exercises the real pool
    // end-to-end deterministically.
    const body = Array(40).fill('<p>The full article text is here all along, behind an overlay.</p>').join('')
    const html = `<html><body><div class="tg-paywall-body-overlay"><article>${body}</article></div><div class="tg-paywall-message">Subscribe to continue reading</div></body></html>`
    const result = await applyBypassPaywalls('https://www.tes.com/teaching/article/x', html)
    expect(result.bypassed).toBe(true)
    expect(result.html).not.toContain('Subscribe to continue reading')
  }, 30_000)
})
