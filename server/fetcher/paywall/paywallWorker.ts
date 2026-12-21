/**
 * Piscina worker: run the vendored paywall rules on one page.
 *
 * Kept off the main thread because it parses the document a second time
 * (jsdom + the extension's scripts) and each thread loads the upstream rule
 * engine once on first use.
 */
import pino from 'pino'
import { loadRules } from './rules.js'
import { runPaywallRules, setGetNestedKeysImpl, type RuleDeps, type RuleFetchResult } from './runtime.js'
import { safeFetch } from '../ssrf.js'
import { decodeResponse, BROWSER_USER_AGENT } from '../http.js'

const logger = pino({ level: process.env.LOG_LEVEL || 'info' }).child({ worker: 'paywallWorker' })

export interface PaywallInput {
  url: string
  html: string
}

export interface PaywallOutput {
  html: string
  bypassed: boolean
  redirectedTo?: string
}

/** Timeout for one rule-issued API fetch. */
const FETCH_TIMEOUT_MS = 10_000

const fetchText: RuleDeps['fetchText'] = async (url, init) => {
  const res = await safeFetch(url, {
    method: init?.method ?? 'GET',
    headers: {
      'User-Agent': BROWSER_USER_AGENT,
      Accept: '*/*',
      'Accept-Language': 'en-US,en;q=0.5',
      ...init?.headers,
    },
    body: init?.body,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res.ok) return { ok: false, text: '' } satisfies RuleFetchResult
  return { ok: true, text: await decodeResponse(res) } satisfies RuleFetchResult
}

let engine: Awaited<ReturnType<typeof loadRules>> | null = null

async function getEngine(): Promise<Awaited<ReturnType<typeof loadRules>>> {
  if (!engine) {
    engine = await loadRules()
    // Prefer upstream's own JSON walker for API responses over the host copy.
    setGetNestedKeysImpl(engine.getNestedKeys)
  }
  return engine
}

export default async function (input: PaywallInput): Promise<PaywallOutput> {
  const rules = await getEngine()
  const info = rules.info(input.url)
  if (!info.supported) return { html: input.html, bypassed: false }

  const started = Date.now()
  const result = await runPaywallRules({
    url: input.url,
    html: input.html,
    info,
    deps: { fetchText },
  })
  if (result.bypassed) {
    logger.debug(
      { url: input.url, ms: Date.now() - started, redirectedTo: result.redirectedTo },
      'paywall rules applied',
    )
  }
  return { html: result.html, bypassed: result.bypassed, redirectedTo: result.redirectedTo }
}
