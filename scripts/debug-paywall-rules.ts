/**
 * Debug helper: run the vendored paywall rules against live
 * pages and print before/after text lengths, redirects and API fetches.
 * Use it after `scripts/update-paywall-rules.sh` to spot-check rule changes against
 * real sites.
 *
 * Run: npx tsx scripts/debug-paywall-rules.ts
 */
import * as vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JSDOM, VirtualConsole } from 'jsdom'

const RULES_DIR = new URL('../third_party/paywall-rules/', import.meta.url).pathname
const src = (f: string): string => readFileSync(join(RULES_DIR, f), 'utf8')

const UA =
  'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0'

async function fetchHtml(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.5',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(15000),
  })
  const body = await res.text()
  if (!res.ok && body.length < 500) throw new Error(`fetch ${url}: HTTP ${res.status}`)
  return body
}

// ---------------------------------------------------------------------------
// Background context (vm): sites.js + background.js with a fake chrome API
// (kept independent from the production module on purpose: this script must
// still run when server/fetcher/paywall/ is being debugged itself)
// ---------------------------------------------------------------------------

function anyProxy(name: string): unknown {
  const fn = function (): unknown {
    return anyProxy(`${name}()`)
  }
  return new Proxy(fn, {
    get: (_t, p) => {
      if (p === 'then') return undefined
      if (p === Symbol.toPrimitive) return () => name
      return anyProxy(`${name}.${String(p)}`)
    },
    apply: () => Promise.resolve(undefined),
    set: () => true,
  })
}

// Object that exposes real members but answers any other access with an
// anyProxy — so unhandled extension APIs (webRequest, tabs, alarms...) never
// crash the vendored background.js.
function ns(name: string, real: Record<string | symbol, unknown>): Record<string, unknown> {
  const fallback = new Map<string | symbol, unknown>()
  return new Proxy(real, {
    get: (t, p) => {
      if (p in t) return t[p]
      if (p === 'then' || p === Symbol.toPrimitive || typeof p === 'symbol') return undefined
      if (!fallback.has(p)) fallback.set(p, anyProxy(`${name}.${String(p)}`))
      return fallback.get(p)
    },
    set: (t, p, v) => {
      t[p] = v
      return true
    },
  }) as Record<string, unknown>
}

interface BgCtx {
  ctx: vm.Context
}

let bgPromise: Promise<BgCtx> | null = null

async function getBg(): Promise<BgCtx> {
  if (bgPromise) return bgPromise
  bgPromise = (async () => {
    const storageData: Record<string, unknown> = {}
    // WebExtension storage.local.get semantics: saved value when present,
    // else the caller's default (spec object form) / undefined.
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
    const chrome = ns('chrome', {
      runtime: ns('runtime', {
        id: 'paywall-rules',
        lastError: undefined,
        getURL: (p: string) => `payrules://${p}`,
        getManifest: () => JSON.parse(src('manifest.json')),
        sendMessage: async () => undefined,
        onMessage: { addListener: () => undefined },
        openOptionsPage: () => undefined,
        getPlatformInfo: async () => ({ os: 'linux' }),
      }),
      storage: ns('storage', {
        local: {
          get: (spec: unknown, cb?: (items: Record<string, unknown>) => void) => {
            const vals = resolveKeys(spec)
            queueMicrotask(() => cb?.(vals))
            return Promise.resolve(vals)
          },
          set: (o: unknown, cb?: () => void) => {
            Object.assign(storageData, o as object)
            queueMicrotask(() => cb?.())
            return Promise.resolve()
          },
        },
        session: {
          get: (_k: unknown, cb?: (items: Record<string, unknown>) => void) => {
            queueMicrotask(() => cb?.({}))
            return Promise.resolve({})
          },
          set: (_o: unknown, cb?: () => void) => {
            queueMicrotask(() => cb?.())
            return Promise.resolve()
          },
        },
        onChanged: { addListener: () => undefined },
      }),
      i18n: ns('i18n', { getMessage: (k: string) => k }),
    })
    const sandbox: Record<string, unknown> = {
      console: { log: () => undefined, warn: () => undefined, error: () => undefined },
      setTimeout: (f: () => void, ms = 0) => setTimeout(f, Math.min(ms, 10)),
      clearTimeout,
      setInterval: () => 0,
      clearInterval: () => undefined,
      fetch,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      atob: (s: string) => Buffer.from(s, 'base64').toString('binary'),
      btoa: (s: string) => Buffer.from(s, 'binary').toString('base64'),
      AbortController,
      navigator: { userAgent: UA, appVersion: UA.slice(6) },
      chrome,
      browser: chrome,
      self: undefined,
    }
    sandbox.self = sandbox
    sandbox.globalThis = sandbox
    const ctx = vm.createContext(sandbox)
    vm.runInContext(src('sites.js'), ctx, { filename: 'sites.js' })
    // Seed storage defaults before background.js starts its options init:
    // enable every default site (settings rows included).
    const sites = vm.runInContext(
      `Object.fromEntries(Object.entries(defaultSites)
         .filter(([k, v]) => v && v.domain && !v.domain.startsWith('###') && !k.startsWith('*'))
         .map(([k, v]) => [k, v.domain]))`,
      ctx,
    ) as Record<string, string>
    Object.assign(storageData, {
      sites,
      sites_custom: {},
      sites_updated: {},
      sites_excluded: [],
      ext_version_old: '0',
      optIn: true,
      optInFetch: true,
      optInUpdate: false,
    })
    vm.runInContext(src('background.js'), ctx, { filename: 'background.js' })
    await new Promise(r => setTimeout(r, 50))
    return { ctx }
  })()
  return bgPromise
}

function slice(source: string, startMark: string, endMark: string): string {
  const s = source.indexOf(startMark)
  const e = source.indexOf(endMark, s)
  if (s < 0 || e < 0) throw new Error(`vendored rule slice not found: ${startMark}`)
  return source.slice(s, e)
}

interface SiteInfo {
  supported: boolean
  csLang: string
  bg2csData: Record<string, unknown>
}

async function siteInfo(url: string): Promise<SiteInfo> {
  const { ctx } = await getBg()
  const bg = src('background.js')
  const dataBlock = slice(bg, 'var bg2csData = {};', 'let use_cs_all_frames')
  const langBlock = slice(bg, "let cs_local = 'en';", 'let cs_local_file')
  const info = vm.runInContext(
    `(function(url){
      const supported = !!(matchUrlDomain(defaultSites_domains, url) || matchUrlDomain(Object.keys(cs_param||{}), url));
      ${dataBlock}
      ${langBlock}
      return { supported, csLang: cs_local, bg2csData };
    })(${JSON.stringify(url)})`,
    ctx,
  ) as SiteInfo
  return info
}

// ---------------------------------------------------------------------------
// Content side (jsdom)
// ---------------------------------------------------------------------------

interface ContentResult {
  html: string
  redirect: string | null
  fetches: string[]
  changed: boolean
}

async function runContentScript(
  url: string,
  html: string,
  bg2csData: Record<string, unknown>,
  csLang: string,
  depth = 0,
): Promise<ContentResult> {
  const vc = new VirtualConsole()
  vc.on('jsdomError', () => undefined)
  const dom = new JSDOM(html, {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: vc,
  })
  const win = dom.window as unknown as Window & Record<string, unknown>
  const fetches: string[] = []
  let redirect: string | null = null
  let pending = 0
  let lastActivity = Date.now()

  // location capture: record navigations instead of following them
  const loc = Object.getPrototypeOf(win.location) as object
  for (const m of ['assign', 'replace'] as const) {
    Object.defineProperty(loc, m, {
      value: (target: string) => {
        redirect = new URL(target, win.location.href).href
      },
      configurable: true,
    })
  }
  Object.defineProperty(loc, 'href', {
    get() {
      return win.location.href
    },
    set(target: string) {
      redirect = new URL(target, win.location.href).href
    },
    configurable: true,
  })
  Object.defineProperty(loc, 'reload', { value: () => undefined, configurable: true })

  // clamp the rules' long waits (keeps order, compresses time)
  const origSetTimeout = win.setTimeout.bind(win)
  win.setTimeout = ((f: (...a: unknown[]) => void, ms = 0, ...a: unknown[]) =>
    origSetTimeout(f, Math.min(ms, 30), ...a)) as never

  const listeners: Array<(req: Record<string, unknown>) => void> = []
  const chromeShim = {
    runtime: {
      id: 'paywall-rules',
      lastError: undefined,
      getURL: (p: string) => `payrules://${p}`,
      getManifest: () => ({ manifest_version: 2 }),
      onMessage: {
        addListener: (f: (req: Record<string, unknown>) => void) => {
          listeners.push(f)
        },
      },
      sendMessage: async (msg: { request?: string; data?: Record<string, unknown> }) => {
        if (msg.request === 'getExtFetch' && msg.data) {
          const data = msg.data
          fetches.push(String(data.url))
          pending++
          lastActivity = Date.now()
          void (async () => {
            let out: unknown = ''
            try {
              const opts: RequestInit = { headers: { 'User-Agent': UA }, redirect: 'follow' }
              const o = (data.options ?? {}) as Record<string, unknown>
              if (o.headers) opts.headers = { ...(o.headers as object), 'User-Agent': UA }
              if (o.method) opts.method = String(o.method)
              if (o.body) opts.body = String(o.body)
              let res = await fetch(String(data.url), opts)
              let text = res.ok ? await res.text() : ''
              // Some APIs reject JSON-in-query params unless fully percent-encoded
              // (browser extensions send raw braces; lefigaro's gateway wants %7B).
              if (res.ok && /^\s*\{\s*"error"/.test(text) && /[?&][^=]*=[%{]/.test(String(data.url))) {
                const u = new URL(String(data.url))
                let changed = false
                for (const [k, v] of [...u.searchParams]) {
                  if (v.includes('{')) {
                    try {
                      u.searchParams.set(k, JSON.stringify(JSON.parse(decodeURIComponent(v))))
                      changed = true
                    } catch {
                      /* not valid JSON: leave as-is */
                    }
                  }
                }
                if (changed) {
                  res = await fetch(u.href, opts)
                  text = res.ok ? await res.text() : ''
                }
              }
              if (res.ok) {
                const key = data.json_key as string
                if (key) {
                  try {
                    out = getNestedKeys(JSON.parse(text), key)
                  } catch {
                    out = ''
                  }
                } else out = text
              }
            } catch {
              out = ''
            }
            if (process.env.RULES_DEBUG)
              console.log(`    [getExtFetch ${String(data.url).slice(0, 60)}...] out=${typeof out === 'string' ? out.length : 'obj'}`)
            const req = { msg: 'showExtFetch', data: { ...data, html: out } }
            for (const l of listeners) {
              try {
                l(req)
              } catch (e) {
                if (process.env.RULES_DEBUG) console.log('    [showExtFetch cb error]', String(e))
              }
            }
            pending--
            lastActivity = Date.now()
          })()
        }
        if (msg.request === 'refreshCurrentTab') return undefined
        if (msg.request === 'getExtSrc') {
          const data = msg.data ?? {}
          fetches.push(String(data.url))
          pending++
          lastActivity = Date.now()
          void (async () => {
            let out = ''
            try {
              const res = await fetch(String(data.url), {
                headers: { 'User-Agent': UA },
                redirect: 'follow',
              })
              if (res.ok) {
                const text = await res.text()
                const sel = (data.selector_source as string) || 'body'
                const d = new JSDOM(text)
                const el = d.window.document.querySelector(sel)
                out = el ? el.outerHTML : ''
                d.window.close()
              }
            } catch {
              out = ''
            }
            const req = { msg: 'showExtSrc', data: { ...data, html: out } }
            for (const l of listeners) {
              try {
                l(req)
              } catch {
                /* ignore */
              }
            }
            pending--
            lastActivity = Date.now()
          })()
        }
        return undefined
      },
    },
    storage: {
      local: {
        get: (_k: unknown, cb?: (i: Record<string, unknown>) => void) => {
          queueMicrotask(() => cb?.({}))
          return Promise.resolve({})
        },
        set: (_o: unknown, cb?: () => void) => {
          queueMicrotask(() => cb?.())
          return Promise.resolve()
        },
      },
      session: {
        get: (_k: unknown, cb?: (i: Record<string, unknown>) => void) => {
          queueMicrotask(() => cb?.({}))
          return Promise.resolve({})
        },
      },
      onChanged: { addListener: () => undefined },
    },
    i18n: { getMessage: (k: string) => k },
  }
  win.chrome = chromeShim
  win.browser = chromeShim

  // DOMPurify like the extension loads it
  win.eval(src('lib/purify.min.js'))

  win.eval(src('contentScript.js'))
  win.eval(src(`cs_local/contentScript_${csLang}.js`))

  // dispatch bg2cs
  const req = { msg: 'bg2cs', data: bg2csData }
  for (const l of listeners) {
    try {
      l(req)
    } catch (err) {
      console.log('bg2cs listener error:', String(err))
    }
  }

  // settle: no pending fetches + 500ms of inactivity, hard cap 6s
  const t0 = Date.now()
  while (Date.now() - t0 < 6000) {
    if (pending === 0 && Date.now() - lastActivity > 500) break
    await new Promise(r => origSetTimeout(r, 100))
  }

  const outHtml = dom.serialize()
  const result: ContentResult = {
    html: outHtml,
    redirect,
    fetches,
    changed: outHtml.length !== html.length,
  }
  dom.window.close()

  if (redirect && redirect !== url && depth < 2) {
    const rh = await fetchHtml(redirect).catch(() => null)
    if (rh) {
      const info = await siteInfo(redirect)
      return runContentScript(redirect, rh, info.bg2csData, info.csLang, depth + 1)
    }
  }
  return result
}

// getNestedKeys port (same shape as background.js)
function getNestedKeys(obj: unknown, keys: string): unknown {
  let o: unknown = obj
  for (const k of keys.split('.')) {
    if (o && typeof o === 'object') o = (o as Record<string, unknown>)[k]
    else return undefined
  }
  return o
}

function textLen(html: string): number {
  const d = new JSDOM(html)
  const n = d.window.document.body?.textContent?.replace(/\s+/g, ' ').trim().length ?? 0
  d.window.close()
  return n
}

async function firstItemRss(rssUrl: string): Promise<string> {
  const xml = await fetchHtml(rssUrl)
  const m = xml.match(/<item>[\s\S]*?<link>([^<]+)<\/link>/)
  if (!m) throw new Error(`no item in ${rssUrl}`)
  return m[1].trim().replace(/&amp;/g, '&')
}

const TESTS = [
  { rss: 'https://www.lemonde.fr/rss/une.xml', name: 'lemonde.fr (API rule)' },
  { rss: 'https://www.lefigaro.fr/rss/figaro_actualites.xml', name: 'lefigaro.fr' },
  { rss: 'https://www.leparisien.fr/arc/outboundfeeds/rss/', name: 'leparisien.fr' },
  { rss: 'https://feeds.elpais.com/mrss-s/pages/ep/site/elpais.com/portada', name: 'elpais.com' },
  { rss: 'https://medium.com/feed/@mlex', name: 'medium.com' },
  { rss: 'https://www.telegraph.co.uk/rss.xml', name: 'telegraph.co.uk' },
  { rss: 'https://www.heraldscotland.com/news/rss/1-116/', name: 'heraldscotland.com ( Reach/newsquest)' },
]

await getBg()
for (const t of TESTS) {
  try {
    const url = await firstItemRss(t.rss)
    const info = await siteInfo(url)
    if (!info.supported) {
      console.log(`${t.name}: not rule-supported (${url})`)
      continue
    }
    const html = await fetchHtml(url)
    const before = textLen(html)
    const r = await runContentScript(url, html, info.bg2csData, info.csLang)
    const after = textLen(r.html)
    console.log(
      `${t.name} lang=${info.csLang} keys=[${Object.keys(info.bg2csData)}] ` +
        `text ${before} -> ${after} | redirect=${r.redirect ?? '-'} fetches=${r.fetches.length} [${r.fetches.slice(0, 3).join(' ')}]`,
    )
  } catch (err) {
    console.log(`${t.name}: ERROR ${String(err)}`)
  }
}
