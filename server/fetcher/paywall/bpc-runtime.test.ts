import { describe, it, expect, vi } from 'vitest'
import { runBypassRules, type BypassDeps } from './bpc-runtime.js'
import { loadRules } from './bpc-rules.js'

const rules = await loadRules()

function infoFor(url: string) {
  return rules.info(url)
}

const settle = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

describe('bpc-rules runtime (jsdom)', () => {
  describe('Le Figaro: article body rebuilt from the GraphQL API', () => {
    const page = `<!DOCTYPE html><html><head><title>Le Figaro</title></head><body>
      <div id="fig-premium-paywall"><p>Abonnez-vous pour lire la suite de cet article.</p></div>
      <div data-component="fig-content-body"><p>Le teaser s'arrête là.</p></div>
    </body></html>`

    const apiBody = JSON.stringify({
      data: {
        resource: {
          body: {
            structured: [
              { __typename: 'Heading', text: 'Titre de l article complet' },
              { __typename: 'Paragraph', text: 'Le corps complet de l article, rendu par la regle BPC via l API GraphQL du Figaro.' },
            ],
          },
        },
      },
    })

    it('removes the paywall and injects the API paragraphs', async () => {
      const fetchText = vi.fn<BypassDeps['fetchText']>(async url => {
        if (url.includes('api-graphql.lefigaro.fr')) return { ok: true, text: apiBody }
        return { ok: false, text: '' }
      })
      const url = 'https://www.lefigaro.fr/secteur/high-tech/un-sujet-20261221'
      const result = await runBypassRules({ url, html: page, info: infoFor(url), deps: { fetchText } })

      expect(result.bypassed).toBe(true)
      expect(result.html).not.toContain('fig-premium-paywall')
      expect(result.html).toContain('corps complet de l article')
      expect(result.html).not.toContain("teaser s'arrête")
      // The rule hits the API through the bridge, with the json_key extracted.
      expect(fetchText).toHaveBeenCalled()
      const apiUrl = fetchText.mock.calls[0][0]
      expect(apiUrl).toContain('api-graphql.lefigaro.fr')
    }, 20_000)

    it('re-encodes JSON-in-query parameters the gateway rejects', async () => {
      const calls: string[] = []
      const fetchText = vi.fn<BypassDeps['fetchText']>(async url => {
        calls.push(url)
        if (calls.length === 1) return { ok: true, text: '{"error":"Variables are invalid JSON."}' }
        return { ok: true, text: apiBody }
      })
      const url = 'https://www.lefigaro.fr/secteur/high-tech/un-sujet-20261221'
      const result = await runBypassRules({ url, html: page, info: infoFor(url), deps: { fetchText } })

      expect(calls.length).toBeGreaterThanOrEqual(2)
      expect(calls[1]).not.toContain('={') // properly percent-encoded on retry
      expect(result.html).toContain('corps complet de l article')
    }, 20_000)
  })

  describe('TES.com: pure DOM rule, no network', () => { {
    const page = `<!DOCTYPE html><html><head><title>TES</title></head><body>
      <div class="tg-paywall-body-overlay"><article>
        <p>The full article text is here all along, behind an overlay the page script would add.</p>
        <p>A second paragraph so extraction has something to hold.</p>
      </article></div>
      <div class="tg-paywall-message">Subscribe to continue reading</div>
    </body></html>`

    it('removes the paywall message and strips the overlay', async () => {
      const fetchText = vi.fn<BypassDeps['fetchText']>(async () => ({ ok: false, text: '' }))
      const url = 'https://www.tes.com/teaching/article/x'
      const result = await runBypassRules({ url, html: page, info: infoFor(url), deps: { fetchText } })

      expect(result.bypassed).toBe(true)
      expect(result.html).not.toContain('Subscribe to continue reading')
      expect(result.html).toContain('full article text')
      expect(result.html).not.toContain('tg-paywall-body-overlay')
      expect(fetchText).not.toHaveBeenCalled()
    }, 20_000)
  } })

  describe('fail-open', () => {
    it('returns the original document when the API answers garbage', async () => {
      const fetchText = vi.fn<BypassDeps['fetchText']>(async () => ({ ok: true, text: 'not json at all' }))
      const page = `<!DOCTYPE html><html><body>
        <div id="fig-premium-paywall"><p>Abonnez-vous.</p></div>
        <div data-component="fig-content-body"><p>Teaser.</p></div>
      </body></html>`
      const url = 'https://www.lefigaro.fr/a-20261221'
      const result = await runBypassRules({ url, html: page, info: infoFor(url), deps: { fetchText } })
      // The paywall element may go, but the article teaser must survive intact.
      expect(result.html).toContain('Teaser.')
    }, 20_000)

    it('records a redirect the rules perform without crashing', async () => {
      // telegraph rules only hide DOM; this mainly asserts no throw on a
      // supported host whose rules run quietly.
      const fetchText = vi.fn<BypassDeps['fetchText']>(async () => ({ ok: false, text: '' }))
      const page = '<!DOCTYPE html><html><body><article><p>Telegraph article body long enough to be an article of its own.</p></article></body></html>'
      const url = 'https://www.telegraph.co.uk/travel/x/'
      const result = await runBypassRules({ url, html: page, info: infoFor(url), deps: { fetchText } })
      expect(result.html).toContain('Telegraph article body')
      await settle(10)
    }, 20_000)
  })
})
