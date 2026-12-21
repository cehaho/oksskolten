/**
 * Runs the vendored Bypass Paywalls Clean content scripts against a fetched
 * article page, server-side, in jsdom.
 *
 * The extension's flow is reproduced faithfully:
 *   1. lib/purify.min.js, contentScript.js and the host's
 *      cs_local/contentScript_<lang>.js are evaluated in this order, exactly
 *      as the extension injects them.
 *   2. A `bg2cs` message carries the per-site rule parameters (bg2csData).
 *   3. Rules that need data from the site's own JSON APIs ask through
 *      runtime.sendMessage ({request: getExtFetch | getExtSrc}); the
 *      extension's background would fetch and answer with showExtFetch /
 *      showExtSrc — here `deps.fetchText` does the fetching.
 *   4. Location changes (AMP redirects the rules perform) are recorded, not
 *      followed blindly: the caller refetches the target and re-runs once.
 *
 * Fail-open by contract: any error returns the original HTML. Bypass is a
 * bonus on top of the normal extraction path, never a new failure mode.
 */
import { readFileSync } from 'node:fs'
import { JSDOM, VirtualConsole } from 'jsdom'
import type { BypassInfo } from './bpc-rules.js'

const BPC_DIR = new URL('../../../third_party/bypass-paywalls-clean/', import.meta.url)
const fileCache = new Map<string, string>()
function bpcSource(file: string): string {
  let s = fileCache.get(file)
  if (s === undefined) {
    s = readFileSync(new URL(file, BPC_DIR), 'utf8')
    fileCache.set(file, s)
  }
  return s
}

export interface BypassFetchResult {
  ok: boolean
  text: string
}

export interface BypassDeps {
  /**
   * Server-side fetch answering the rules' getExtFetch/getExtSrc requests and
   * following a redirect the rules perform. init carries the method/headers/
   * body the rule asked for.
   */
  fetchText(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<BypassFetchResult>
}

export interface BypassResult {
  html: string
  /** True when rules visibly changed the document or fetched external data. */
  bypassed: boolean
  /** Set when rules redirected (e.g. to an AMP page) and the refetch succeeded. */
  redirectedTo?: string
}

/** BPC's own wait loops tick at 200ms..2s; real time would just stall us. */
const TIMER_CLAMP_MS = 30
/** Quiescence after the last rule/fetch activity before we serialize. */
const SETTLE_IDLE_MS = 350
/** Hard wall-clock cap for one bypass attempt. */
const SETTLE_MAX_MS = 5_000
const MAX_REDIRECT_HOPS = 1

interface ContentMessage {
  msg: string
  data?: Record<string, unknown>
}

export async function runBypassRules(opts: {
  url: string
  html: string
  info: BypassInfo
  deps: BypassDeps
  hop?: number
}): Promise<BypassResult> {
  const { url, html, info, deps, hop = 0 } = opts
  const vc = new VirtualConsole()
  vc.on('jsdomError', () => undefined)
  const dom = new JSDOM(html, {
    url,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: vc,
  })
  try {
    return await runOnDom(dom, url, info, deps, hop, html)
  } catch (err) {
    dom.window.close()
    throw err
  }
}

async function runOnDom(
  dom: JSDOM,
  url: string,
  info: BypassInfo,
  deps: BypassDeps,
  hop: number,
  originalHtml: string,
): Promise<BypassResult> {
  const win = dom.window as unknown as Window & Record<string, any>
  let redirect: string | null = null
  let pending = 0
  let touched = false
  let lastActivity = Date.now()

  // -- location: record navigations instead of attempting them -------------
  const locProto = Object.getPrototypeOf(win.location) as object
  const origHref = Object.getOwnPropertyDescriptor(locProto, 'href') as PropertyDescriptor
  const define = (prop: string, descriptor: PropertyDescriptor) =>
    Object.defineProperty(locProto, prop, { configurable: true, ...descriptor })
  define('href', {
    get: () => origHref.get?.call(win.location),
    set: (target: string) => {
      redirect = new URL(target, win.location.href).href
    },
  })
  for (const m of ['assign', 'replace']) {
    define(m, {
      value: (target: string) => {
        redirect = new URL(target, win.location.href).href
      },
    })
  }
  define('reload', { value: () => undefined })

  // -- timers: keep relative order, drop the waiting -----------------------
  const realSetTimeout = win.setTimeout.bind(win)
  win.setTimeout = ((f: (...a: unknown[]) => void, ms = 0, ...a: unknown[]) =>
    realSetTimeout(f, Math.min(ms, TIMER_CLAMP_MS), ...a)) as never
  win.setInterval = ((f: (...a: unknown[]) => void, ms = 0, ...a: unknown[]) =>
    realSetTimeout(f, Math.min(ms, TIMER_CLAMP_MS), ...a)) as never

  const settle = () => {
    lastActivity = Date.now()
  }

  // -- extension API --------------------------------------------------------
  const listeners: Array<(req: ContentMessage) => void> = []
  const dispatch = (req: ContentMessage) => {
    for (const l of listeners) {
      try {
        l(req)
      } catch {
        // One failing rule callback must not stop the others.
      }
    }
  }
  const dispatchAsync = (req: ContentMessage) => {
    pending++
    void (async () => {
      try {
        dispatch(req)
      } finally {
        pending--
        settle()
      }
    })()
  }

  const answerExtFetch = async (data: Record<string, unknown>) => {
    let out: unknown = ''
    try {
      const o = (data.options ?? {}) as Record<string, unknown>
      const init: Parameters<BypassDeps['fetchText']>[1] = {}
      if (o.method) init.method = String(o.method)
      if (o.headers) init.headers = o.headers as Record<string, string>
      if (o.body) init.body = String(o.body)
      const res = await deps.fetchText(String(data.url), init)
      let text = res.text
      // Some JSON gateways reject the raw-brace `variables={...}` query
      // strings upstream builds, while browsers happily send them; retry with
      // the JSON value properly percent-encoded.
      if (res.ok && /^\s*\{\s*"error"/.test(text) && String(data.url).includes('={')) {
        const u = new URL(String(data.url))
        let changed = false
        for (const [k, v] of [...u.searchParams]) {
          if (v.includes('{')) {
            try {
              u.searchParams.set(k, JSON.stringify(JSON.parse(decodeURIComponent(v))))
              changed = true
            } catch {
              // not valid JSON: leave as-is
            }
          }
        }
        if (changed) {
          const retry = await deps.fetchText(u.href, init)
          if (retry.ok) text = retry.text
        }
      }
      if (res.ok) {
        const key = data.json_key as string | undefined
        if (key) {
          try {
            out = getNestedKeysRef(JSON.parse(text), key)
          } catch {
            out = ''
          }
        } else {
          out = text
        }
      }
    } catch {
      out = ''
    }
    touched = true
    dispatchAsync({ msg: 'showExtFetch', data: { ...data, html: out } })
  }

  const answerExtSrc = async (data: Record<string, unknown>) => {
    let out = ''
    try {
      const res = await deps.fetchText(String(data.url), {
        headers: (data.headers as Record<string, string> | undefined) ?? undefined,
      })
      if (res.ok && res.text) {
        const sel = (data.selector_source as string | undefined) ?? 'body'
        const srcDom = new JSDOM(res.text)
        try {
          const el = srcDom.window.document.querySelector(sel)
          out = el ? el.outerHTML : ''
        } finally {
          srcDom.window.close()
        }
      }
    } catch {
      out = ''
    }
    touched = true
    dispatchAsync({ msg: 'showExtSrc', data: { ...data, html: out } })
  }

  const chromeShim = {
    runtime: {
      id: 'bpc-server',
      lastError: undefined,
      getURL: (p: string) => `bpc://${p}`,
      getManifest: () => ({ manifest_version: 2, version: 'server' }),
      onMessage: {
        addListener: (f: (req: ContentMessage) => void) => {
          listeners.push(f)
        },
      },
      sendMessage: async (msg: { request?: string; data?: Record<string, unknown> }) => {
        if (msg.request === 'getExtFetch' && msg.data) {
          pending++
          settle()
          void answerExtFetch(msg.data).finally(() => {
            pending--
            settle()
          })
        } else if (msg.request === 'getExtSrc' && msg.data) {
          pending++
          settle()
          void answerExtSrc(msg.data).finally(() => {
            pending--
            settle()
          })
        }
        // refreshCurrentTab: reloads only help a live browser; ignore.
        return undefined
      },
    },
    storage: {
      local: {
        get: (_spec: unknown, cb?: (i: Record<string, unknown>) => void) => {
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

  // -- evaluate the extension scripts, in the extension's order ------------
  win.eval(bpcSource('lib/purify.min.js'))
  win.eval(bpcSource('contentScript.js'))
  win.eval(bpcSource(`cs_local/contentScript_${info.csLang}.js`))

  // -- dispatch bg2cs (run_custom + run_cs_default) -------------------------
  dispatch({ msg: 'bg2cs', data: info.bg2csData })
  settle()

  // -- wait for rules and their fetches to quiesce --------------------------
  const t0 = Date.now()
  while (Date.now() - t0 < SETTLE_MAX_MS) {
    if (pending === 0 && Date.now() - lastActivity > SETTLE_IDLE_MS) break
    await new Promise(resolve => realSetTimeout(resolve, 50))
  }

  const outHtml = dom.serialize()
  dom.window.close()

  if (redirect && redirect !== url && hop < MAX_REDIRECT_HOPS) {
    const target = redirect
    const res = await deps.fetchText(target).catch(() => null)
    if (res && res.ok && res.text.length > 500) {
      const nextDom = new JSDOM(res.text, {
        url: target,
        runScripts: 'outside-only',
        pretendToBeVisual: true,
        virtualConsole: makeVc(),
      })
      try {
        const result = await runOnDom(nextDom, target, info, deps, hop + 1, res.text)
        return { ...result, redirectedTo: target }
      } catch (err) {
        nextDom.window.close()
        throw err
      }
    }
  }
  return { html: outHtml, bypassed: touched || outHtml !== originalHtml }
}

// Virtual console for redirect-hop documents.
function makeVc(): VirtualConsole {
  const vc = new VirtualConsole()
  vc.on('jsdomError', () => undefined)
  return vc
}

// ---------------------------------------------------------------------------
// getNestedKeys: the walker background.js applies to JSON API responses.
// Kept as a host-side copy because the answer bridge runs outside the vm;
// bpc-rules.js exposes the upstream one and we prefer it when available.
// ---------------------------------------------------------------------------
let getNestedKeysRef = (obj: unknown, keys: string): unknown => {
  let o: unknown = obj
  for (const k of keys.split('.')) {
    if (o && typeof o === 'object') o = (o as Record<string, unknown>)[k]
    else return undefined
  }
  return o
}

export function setGetNestedKeysImpl(fn: (obj: unknown, keys: string) => unknown): void {
  getNestedKeysRef = fn
}
