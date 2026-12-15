import { AsyncLocalStorage } from 'node:async_hooks'
import { Agent, Dispatcher, ProxyAgent, setGlobalDispatcher } from 'undici'

const PROXY_ERROR = 'HTTP proxy must be an http or https URL with a host'

/** Empty, or an absolute http(s) URL. Userinfo is allowed. Anything else throws. */
export function parseHttpProxy(value: unknown): string {
  if (value == null) return ''
  if (typeof value !== 'string') throw new Error(PROXY_ERROR)
  const trimmed = value.trim()
  if (!trimmed) return ''
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error(PROXY_ERROR)
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.hostname) throw new Error(PROXY_ERROR)
  return trimmed
}

/** Loopback stays direct so a local API is not sent through the proxy. Other hosts use it. */
export function httpProxyRoute(origin: string | URL | undefined): 'direct' | 'proxy' {
  if (origin == null) return 'proxy'
  let hostname: string
  try {
    hostname = (origin instanceof URL ? origin : new URL(origin)).hostname
  } catch {
    return 'proxy'
  }
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' ? 'direct' : 'proxy'
}

/**
 * Loopback is always direct. `useProxy === false` is direct. Missing or `true` uses the proxy.
 * Web tools leave `useProxy` unset, so they keep the proxy.
 */
export function httpProxyDecision(origin: string | URL | undefined, useProxy: boolean | undefined): 'direct' | 'proxy' {
  if (httpProxyRoute(origin) === 'direct') return 'direct'
  if (useProxy === false) return 'direct'
  return 'proxy'
}

const providerProxyChoice = new AsyncLocalStorage<boolean>()

/** Runs `fn` so provider fetches inside it follow `useProxy`. Other fetches stay on the global proxy. */
export function runWithProviderProxy<T>(useProxy: boolean, fn: () => T): T {
  return providerProxyChoice.run(useProxy, fn)
}

class RoutedProxy extends Dispatcher {
  constructor(
    private readonly direct: Agent,
    private readonly proxy: ProxyAgent
  ) {
    super()
  }

  override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    const next = httpProxyDecision(opts.origin, providerProxyChoice.getStore()) === 'direct' ? this.direct : this.proxy
    return next.dispatch(opts, handler)
  }

  override close(): Promise<void> {
    return Promise.all([this.direct.close(), this.proxy.close()]).then(() => undefined)
  }

  override destroy(): Promise<void> {
    return Promise.all([this.direct.destroy(), this.proxy.destroy()]).then(() => undefined)
  }
}

let installed: Dispatcher | undefined

/** Installs the proxy for Node fetch. Does not set HTTP_PROXY, so Playwright stays direct. */
export function applyHttpProxy(proxyUrl: string): void {
  const url = parseHttpProxy(proxyUrl)
  const next = url ? new RoutedProxy(new Agent(), new ProxyAgent(url)) : new Agent()
  const prev = installed
  setGlobalDispatcher(next)
  installed = next
  if (prev) void prev.close().catch(() => undefined)
}
