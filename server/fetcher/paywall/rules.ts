/**
 * Loads the vendored paywall rule engine (sites.js + background.js) into a
 * Node vm with a minimal Chrome-API shim, so upstream's own data tables can
 * answer, for any article URL:
 *
 *   - is this host a rule-covered paywall site?
 *   - which cs_local/contentScript_<lang>.js holds its rules?
 *   - what bg2csData (per-site rule parameters) would the extension send?
 *
 * The upstream sources are never edited; they run as shipped. Everything
 * that could drift on `scripts/update-paywall-rules.sh` is either read from
 * context globals (data tables, helper functions) or sliced out of
 * background.js by stable anchors (the bg2csData / cs_local selection
 * blocks), and a failed slice disables the feature rather than corrupting
 * extraction.
 */
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

const RULES_DIR = new URL('../../../third_party/paywall-rules/', import.meta.url)

export interface SiteInfo {
  /** Host is in the upstream supported-site list (defaults + bundled updates). */
  supported: boolean
  /** Language group file holding this host's rules, e.g. 'fr'. */
  csLang: string
  /** Per-site rule parameters, exactly as background.js composes them. */
  bg2csData: Record<string, unknown>
}

export interface PaywallRules {
  info(url: string): SiteInfo
  /** Upstream's JSON path walker (same object shape rules receive). */
  getNestedKeys(obj: unknown, keys: string): unknown
}

const src = (file: string): string => readFileSync(new URL(file, RULES_DIR), 'utf8')

/** Slice source between two anchors; throws when an upstream edit moved them. */
function slice(source: string, startMark: string, endMark: string, what: string): string {
  const s = source.indexOf(startMark)
  const e = source.indexOf(endMark, s + startMark.length)
  if (s < 0 || e < 0) throw new Error(`paywall-rules: could not locate ${what} in background.js`)
  return source.slice(s, e)
}

// ---------------------------------------------------------------------------
// Chrome-API surface for the extension's background context
// ---------------------------------------------------------------------------

/** Answer any property/call chain with a harmless promise-returning proxy. */
function anyProxy(name: string): unknown {
  const fn = function (): unknown {
    return anyProxy(`${name}()`)
  }
  return new Proxy(fn, {
    get: (_t, p) => {
      if (p === 'then' || typeof p === 'symbol') return undefined
      return anyProxy(`${name}.${String(p)}`)
    },
    apply: () => Promise.resolve(undefined),
    set: () => true,
  })
}

/** Object with real members; unknown members fall back to anyProxy so
 * unhandled extension APIs (webRequest, tabs, alarms, ...) never crash. */
function ns(name: string, real: Record<string, unknown>): Record<string, unknown> {
  const fallback = new Map<string, unknown>()
  return new Proxy(real, {
    get: (t, p) => {
      if (typeof p === 'string' && p in t) return t[p]
      if (p === 'then' || typeof p === 'symbol') return undefined
      let fb = fallback.get(p)
      if (!fb) {
        fb = anyProxy(`${name}.${String(p)}`)
        fallback.set(p, fb)
      }
      return fb
    },
    set: (t, p, v) => {
      t[p as string] = v
      return true
    },
  })
}

function makeBackgroundContext(): vm.Context {
  // background.js logs its state machines; none of it is actionable here.
  const silent = { log: () => undefined, warn: () => undefined, error: () => undefined }
  const storageData: Record<string, unknown> = {}

  // WebExtension storage.local.get semantics: stored value when present,
  // else the caller's default (object form), else undefined.
  const resolveKeys = (spec: unknown): Record<string, unknown> => {
    const keys: string[] =
      typeof spec === 'string'
        ? [spec]
        : Array.isArray(spec)
          ? spec.map(String)
          : spec && typeof spec === 'object'
            ? Object.keys(spec as object)
            : Object.keys(storageData)
    const out: Record<string, unknown> = {}
    for (const k of keys) {
      const dflt = (spec as Record<string, unknown> | undefined)?.[k]
      out[k] = k in storageData ? storageData[k] : dflt
    }
    return out
  }
  const storageGet = (spec: unknown, cb?: (items: Record<string, unknown>) => void) => {
    const vals = resolveKeys(spec)
    queueMicrotask(() => cb?.(vals))
    return Promise.resolve(vals)
  }
  const storageSet = (o: unknown, cb?: () => void) => {
    Object.assign(storageData, o as object)
    queueMicrotask(() => cb?.())
    return Promise.resolve()
  }

  const chrome = ns('chrome', {
    runtime: ns('runtime', {
      id: 'paywall-rules',
      getURL: (p: string) => `payrules://${p}`,
      getManifest: () => JSON.parse(src('manifest.json')),
      sendMessage: async () => undefined,
      onMessage: { addListener: () => undefined },
      openOptionsPage: () => undefined,
      getPlatformInfo: async () => ({ os: 'linux' }),
    }),
    storage: ns('storage', {
      local: ns('storage.local', { get: storageGet, set: storageSet }),
      session: ns('storage.session', {
        get: (_spec: unknown, cb?: (i: Record<string, unknown>) => void) => {
          queueMicrotask(() => cb?.({}))
          return Promise.resolve({})
        },
        set: storageSet,
      }),
      onChanged: { addListener: () => undefined },
    }),
    i18n: ns('i18n', { getMessage: (k: string) => k }),
  })

  const sandbox: Record<string, unknown> = {
    console: silent,
    // background.js schedules bookkeeping on timers; none of it matters to us,
    // but keep them real (clamped) so its state machines settle.
    setTimeout: (f: () => void, ms = 0) => setTimeout(f, Math.min(ms, 10)),
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => undefined,
    fetch,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    atob: (s: string) => Buffer.from(s, 'base64').toString('binary'),
    btoa: (s: string) => Buffer.from(s, 'binary').toString('base64'),
    navigator: {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0',
    },
    chrome,
    browser: chrome,
  }
  sandbox.self = sandbox
  sandbox.globalThis = sandbox
  return vm.createContext(sandbox)
}

let rulesPromise: Promise<PaywallRules> | null = null

/** Load (once per thread) and expose the upstream rule engine. */
export function loadRules(): Promise<PaywallRules> {
  if (!rulesPromise) {
    rulesPromise = buildRules().catch(err => {
      rulesPromise = null
      throw err
    })
  }
  return rulesPromise
}

async function buildRules(): Promise<PaywallRules> {
  const ctx = makeBackgroundContext()
  vm.runInContext(src('sites.js'), ctx, { filename: 'sites.js' })

  // Seed the storage shim as a user who enabled every default site, so
  // background.js builds its full rule tables (enabledSites, cs_param,
  // amp_redirect, ...). The rule updates bundled in the zip (sites_updated.json)
  // merge like the extension's own online updates; newer ones arrive through
  // scripts/update-paywall-rules.sh instead of a runtime fetch. Seed through the shim's
  // own set() so its stored-value semantics stay in one place.
  const sites = vm.runInContext(
    `Object.fromEntries(Object.entries(defaultSites)
       .filter(([k, v]) => v && v.domain && !v.domain.startsWith('###') && !k.startsWith('*'))
       .map(([k, v]) => [k, v.domain]))`,
    ctx,
  ) as Record<string, string>
  vm.runInContext(
    `chrome.storage.local.set(${JSON.stringify({
      sites,
      sites_custom: {},
      sites_updated: JSON.parse(src('sites_updated.json')),
      sites_excluded: [],
      ext_version_old: '0',
      optIn: true,
      optInFetch: true,
      optInUpdate: false,
    })})`,
    ctx,
  )
  await new Promise(resolve => setTimeout(resolve, 0))

  vm.runInContext(src('background.js'), ctx, { filename: 'background.js' })

  // Options init runs async through the storage callback; let the rule tables
  // (set_rules) finish building before we expose the engine.
  await new Promise(resolve => setTimeout(resolve, 20))

  const background = src('background.js')
  const dataBlock = slice(
    background,
    'var bg2csData = {};',
    'let use_cs_all_frames',
    'the bg2csData block',
  )
  const langBlock = slice(background, "let cs_local = 'en';", 'let cs_local_file', 'the cs_local selection block')

  vm.runInContext(
    `function __oksskoltenInfo(url) {
      let bg2csData, cs_local, supported;
      { ${dataBlock.replace('var bg2csData = {};', 'bg2csData = {};')} }
      { ${langBlock.replace("let cs_local = 'en';", "cs_local = 'en';")} }
      // defaultSites_domains is computed when sites.js loads; rule updates
      // that introduced new domains land in updatedSites_domains_new.
      supported = !!matchUrlDomain(defaultSites_domains.concat(updatedSites_domains_new), url);
      return { supported, csLang: cs_local, bg2csData };
    }`,
    ctx,
  )

  const infoFn = vm.runInContext('__oksskoltenInfo', ctx) as (url: string) => SiteInfo
  const walker = vm.runInContext('getNestedKeys', ctx) as PaywallRules['getNestedKeys']

  return {
    info: url => infoFn(url),
    getNestedKeys: (obj, keys) => walker(obj, keys),
  }
}
