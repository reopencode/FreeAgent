import { describe, expect, it } from 'vitest'
import { httpProxyDecision, httpProxyRoute, parseHttpProxy } from '../src/http-proxy'

describe('parseHttpProxy', () => {
  it('treats empty values as a direct connection', () => {
    expect(parseHttpProxy(undefined)).toBe('')
    expect(parseHttpProxy(null)).toBe('')
    expect(parseHttpProxy('')).toBe('')
    expect(parseHttpProxy('   ')).toBe('')
  })

  it('accepts http and https URLs, including userinfo', () => {
    expect(parseHttpProxy('http://127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    expect(parseHttpProxy('  https://proxy.example:8443  ')).toBe('https://proxy.example:8443')
    expect(parseHttpProxy('http://user:pass@host:8080')).toBe('http://user:pass@host:8080')
  })

  it('rejects socks, a missing host, and non-strings', () => {
    expect(() => parseHttpProxy('socks5://127.0.0.1:1080')).toThrow(/http or https/)
    expect(() => parseHttpProxy('socks://127.0.0.1:1080')).toThrow(/http or https/)
    expect(() => parseHttpProxy('http://')).toThrow(/http or https/)
    expect(() => parseHttpProxy('not a url')).toThrow(/http or https/)
    expect(() => parseHttpProxy(12)).toThrow(/http or https/)
  })
})

describe('httpProxyRoute', () => {
  it('sends loopback direct and every other host through the proxy', () => {
    expect(httpProxyRoute('http://127.0.0.1:11434')).toBe('direct')
    expect(httpProxyRoute('http://localhost:11434/v1')).toBe('direct')
    expect(httpProxyRoute('http://[::1]:11434')).toBe('direct')
    expect(httpProxyRoute(new URL('http://127.0.0.1:9'))).toBe('direct')
    expect(httpProxyRoute('https://generativelanguage.googleapis.com')).toBe('proxy')
    expect(httpProxyRoute('http://192.168.1.10:11434')).toBe('proxy')
    expect(httpProxyRoute(undefined)).toBe('proxy')
  })
})

describe('httpProxyDecision', () => {
  it('keeps loopback direct even when the provider asks for the proxy', () => {
    expect(httpProxyDecision('http://127.0.0.1:11434', true)).toBe('direct')
    expect(httpProxyDecision('http://localhost:11434/v1', undefined)).toBe('direct')
  })

  it('sends a provider with use proxy off direct', () => {
    expect(httpProxyDecision('https://generativelanguage.googleapis.com', false)).toBe('direct')
  })

  it('uses the proxy when the choice is on or unset', () => {
    expect(httpProxyDecision('https://openrouter.ai', true)).toBe('proxy')
    expect(httpProxyDecision('https://html.duckduckgo.com/html/', undefined)).toBe('proxy')
  })
})
