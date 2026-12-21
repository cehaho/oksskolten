/**
 * Bypass Paywalls Clean integration, main-thread facade.
 *
 * `applyBypassPaywalls` runs the vendored extension rules over fetched HTML
 * before extraction, so paywalled feeds and clipped articles store the full
 * text. The work happens on a small Piscina pool (see bpcWorker.ts); this
 * module only gates (env switch + cheap host check) and fails open.
 */
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { readFileSync } from 'node:fs'
import { Piscina as PiscinaPool } from 'piscina'
import { logger } from '../../logger.js'
import type { BypassInput, BypassOutput } from './bpcWorker.js'

const log = logger.child('paywall')

/** Kill switch: PAYWALL_BYPASS_ENABLED=0 disables the feature entirely. */
export function isBypassEnabled(): boolean {
  return process.env.PAYWALL_BYPASS_ENABLED !== '0'
}

// ---------------------------------------------------------------------------
// Cheap host gate, from sites.js alone
// ---------------------------------------------------------------------------
// Spinning a worker task costs more than this Set lookup, and sites.js is a
// pure-data file we can evaluate once on the main thread. bpcWorker.ts still
// performs the authoritative supported-host check.

const BPC_DIR = new URL('../../../third_party/bypass-paywalls-clean/', import.meta.url)

let candidatesPromise: Promise<Set<string>> | null = null

function candidateDomains(): Promise<Set<string>> {
  if (!candidatesPromise) {
    candidatesPromise = (async () => {
      const ctx = vm.createContext({
        console: { log: () => undefined, warn: () => undefined, error: () => undefined },
        // sites.js reads the manifest through the extension API at load time.
        chrome: {
          runtime: {
            getManifest: () => JSON.parse(readFileSync(new URL('manifest.json', BPC_DIR), 'utf8')),
          },
        },
        browser: undefined,
      })
      vm.runInContext(readFileSync(new URL('sites.js', BPC_DIR), 'utf8'), ctx, { filename: 'sites.js' })
      const domains = vm.runInContext('defaultSites_domains', ctx) as string[]
      const updated = JSON.parse(readFileSync(new URL('sites_updated.json', BPC_DIR), 'utf8')) as Record<
        string,
        { domain?: string; group?: string[] }
      >
      for (const rule of Object.values(updated)) {
        if (rule.domain) domains.push(rule.domain)
        if (Array.isArray(rule.group)) domains.push(...rule.group)
      }
      return new Set(domains.filter(d => typeof d === 'string' && d && !d.startsWith('#')))
    })().catch(err => {
      log.warn(`could not load BPC domain list, bypass disabled: ${String(err)}`)
      return new Set<string>()
    })
  }
  return candidatesPromise
}

/** Mirror of BPC's matchUrlDomain: the domain itself or any subdomain. */
export function isBypassCandidate(url: string): Promise<boolean> {
  return candidateDomains().then(domains => {
    let hostname: string
    try {
      hostname = new URL(url).hostname.toLowerCase()
    } catch {
      return false
    }
    for (const domain of domains) {
      if (hostname === domain || hostname.endsWith(`.${domain}`)) return true
    }
    return false
  })
}

// ---------------------------------------------------------------------------
// Worker pool (resolve .js in production builds, .ts under tsx — same trick
// as content.ts)
// ---------------------------------------------------------------------------

const jsWorkerUrl = new URL('./bpcWorker.js', import.meta.url)
const tsWorkerUrl = new URL('./bpcWorker.ts', import.meta.url)
const workerUrl = fs.existsSync(fileURLToPath(jsWorkerUrl)) ? jsWorkerUrl : tsWorkerUrl

export function createBypassPool(): PiscinaPool {
  return new PiscinaPool({
    filename: workerUrl.href,
    execArgv: process.execArgv,
    resourceLimits: { maxOldGenerationSizeMb: 384 },
    // Paywalled articles are a minority of the queue: spawn on demand, and
    // one jsdom-heavy thread keeps the rules' API fetches off the others.
    maxThreads: Number(process.env.PAYWALL_BYPASS_MAX_THREADS) || 2,
    minThreads: 0,
    idleTimeout: 30_000,
  })
}

let _pool: PiscinaPool | null = null

function getPool(): PiscinaPool {
  if (!_pool) _pool = createBypassPool()
  return _pool
}

/** Pool task cap: rules' own settle cap is 5s plus API fetches. */
const BYPASS_TIMEOUT_MS = 15_000

export interface BypassOutcome {
  html: string
  bypassed: boolean
}

/**
 * Rewrite `html` through the extension rules for `url`.
 * Fail-open: any problem returns the original HTML — bypass is a bonus, never
 * a new failure mode for the article pipeline.
 */
export async function applyBypassPaywalls(url: string, html: string): Promise<BypassOutcome> {
  if (!isBypassEnabled() || !html || html.length < 500) return { html, bypassed: false }
  if (!(await isBypassCandidate(url))) return { html, bypassed: false }
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('bypass-paywalls timeout')), BYPASS_TIMEOUT_MS)
    try {
      const out = (await getPool().run({ url, html } satisfies BypassInput, {
        signal: controller.signal,
      })) as BypassOutput
      return { html: out.html, bypassed: out.bypassed }
    } finally {
      clearTimeout(timer)
    }
  } catch (err) {
    log.warn(`bypass-paywalls failed for ${url}, using original HTML: ${String(err)}`)
    return { html, bypassed: false }
  }
}

/** Shutdown hook for tests and graceful stop. */
export async function closeBypassPool(): Promise<void> {
  if (_pool) {
    const pool = _pool
    _pool = null
    candidatesPromise = null
    // The test-suite's global piscina mock runs tasks in-process and has no
    // close(); only the real pool needs tearing down.
    const close = (pool as unknown as { close?: () => Promise<void> }).close
    if (typeof close === 'function') await close.call(pool)
  }
}
