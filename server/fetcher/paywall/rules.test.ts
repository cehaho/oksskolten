import { describe, it, expect } from 'vitest'
import { loadRules } from './rules.js'

// The rule engine loads once per process; share it across assertions.
const rules = await loadRules()

describe('paywall rules engine', () => {
  describe('supported hosts (from the vendored sites.js tables)', () => {
    it('recognises paywalled hosts', () => {
      expect(rules.info('https://www.lemonde.fr/pixels/article/2026/01/01/x_1234567_4409.html').supported).toBe(true)
      expect(rules.info('https://www.nytimes.com/2026/01/01/technology/ai.html').supported).toBe(true)
      expect(rules.info('https://www.lefigaro.fr/secteur/high-tech/x-20261221').supported).toBe(true)
    })

    it('ignores hosts without rules', () => {
      expect(rules.info('https://example.com/article').supported).toBe(false)
      expect(rules.info('https://sub.domain.example.org/x').supported).toBe(false)
    })
  })

  describe('cs_local language selection (mirrors background.js)', () => {
    const cases: Array<[string, string]> = [
      ['https://www.lemonde.fr/x', 'fr'],
      ['https://www.elpais.com/x.html', 'es.pt'],
      ['https://www.faz.net/x', 'de'],
      ['https://www.nytimes.com/2026/01/01/x.html', 'en'],
    ]
    for (const [url, lang] of cases) {
      it(`routes ${new URL(url).hostname} to ${lang}`, () => {
        expect(rules.info(url).csLang).toBe(lang)
      })
    }
  })

  it('exposes upstream getNestedKeys for API responses', () => {
    const obj = { template_vars: { content: '<p>bonjour</p>' } }
    expect(rules.getNestedKeys(obj, 'template_vars.content')).toBe('<p>bonjour</p>')
    // Upstream (since 4.5.2.2) only stops on null, so walking through a
    // missing key throws; rules run fail-open, same as in the extension.
    expect(() => rules.getNestedKeys(obj, 'template_vars.missing.deep')).toThrow()
  })

  it('composes bg2csData parameters for supported hosts', () => {
    // Le Monde: no special parameters beyond the shared fetch opt-in, but the
    // call must not throw and must return an object.
    const info = rules.info('https://www.lemonde.fr/x_1234567_4409.html')
    expect(info.bg2csData).toBeTypeOf('object')
  })
})
