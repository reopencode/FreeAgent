import { afterEach, describe, expect, it } from 'vitest'
import { NoProviderError, parseTarget, type RouterEvent } from '../src/router'
import { AUTO_MODEL } from '../src/types'
import { addFake, FakeProvider, testCore, type TestCore } from './helpers'

async function collect(it: AsyncIterable<RouterEvent>): Promise<RouterEvent[]> {
  const out: RouterEvent[] = []
  for await (const ev of it) out.push(ev)
  return out
}

const text = (events: RouterEvent[]): string => events.map((e) => (e.type === 'text' ? e.text : '')).join('')

describe('parseTarget', () => {
  it('understands auto targets, providers and provider::model', () => {
    expect(parseTarget(undefined)).toEqual({ tag: undefined })
    expect(parseTarget('auto-code')).toEqual({ tag: 'code' })
    expect(parseTarget('openrouter')).toEqual({ providerId: 'openrouter' })
    expect(parseTarget('openrouter::meta/llama:free')).toEqual({ providerId: 'openrouter', model: 'meta/llama:free' })
    expect(parseTarget(`openrouter::${AUTO_MODEL}`)).toEqual({ providerId: 'openrouter', modelAuto: true })
  })
})

describe('Router', () => {
  let core: TestCore
  afterEach(async () => core?.cleanup())

  it('falls back to the next provider when the first is rate limited', async () => {
    core = testCore()
    const a = addFake(core, new FakeProvider('a', { fail: 'rate_limit' }), 10)
    const b = addFake(core, new FakeProvider('b', {}), 20)
    const events = await collect(core.router.chat([{ role: 'user', content: 'hi' }], { target: 'auto' }))
    expect(text(events)).toBe('hello from b')
    expect(events.some((e) => e.type === 'fallback' && e.providerId === 'a')).toBe(true)
    expect(a.calls).toBeGreaterThan(0)
    expect(b.calls).toBe(1)
  })

  it('puts a rate-limited provider on cooldown so the next request skips it', async () => {
    core = testCore()
    const a = addFake(core, new FakeProvider('a', { fail: 'rate_limit' }), 10)
    addFake(core, new FakeProvider('b', {}), 20)
    await collect(core.router.chat([{ role: 'user', content: 'hi' }], { target: 'auto' }))
    const callsAfterFirst = a.calls
    await collect(core.router.chat([{ role: 'user', content: 'again' }], { target: 'auto' }))
    expect(a.calls).toBe(callsAfterFirst)
    expect(core.router.coolingDown('a')).toBeTruthy()
  })

  it('does not fall back once text has streamed', async () => {
    core = testCore()
    addFake(core, new FakeProvider('a', { fail: 'server', failAfterText: true }), 10)
    const b = addFake(core, new FakeProvider('b', {}), 20)
    await expect(collect(core.router.chat([{ role: 'user', content: 'hi' }], { target: 'auto' }))).rejects.toThrow('broke mid-reply')
    expect(b.calls).toBe(0)
  })

  it('tries only the models in a combo, in saved order', async () => {
    core = testCore()
    const p = addFake(
      core,
      new FakeProvider('custom_groq', {
        failModels: { a: 'rate_limit' },
        models: [
          { id: 'a', listed: true },
          { id: 'b', listed: true },
          { id: 'c', listed: true }
        ]
      }),
      10
    )
    core.store.updateProviderSettings(p.id, { config: { name: 'Groq', combos: [{ name: 'fast', models: ['a', 'c'] }] } })
    const events = await collect(core.router.chat([{ role: 'user', content: 'hi' }], { target: 'Groq::fast' }))
    expect(p.calledModels).toEqual(['a', 'c'])
    expect(text(events)).toBe('hello from custom_groq')
  })

  it('respects an explicit provider and only falls back when allowed', async () => {
    core = testCore()
    addFake(core, new FakeProvider('a', { fail: 'server' }), 10)
    addFake(core, new FakeProvider('b', {}), 20)
    core.store.updateSettings({ fallbackOnExplicit: false })
    await expect(collect(core.router.chat([{ role: 'user', content: 'hi' }], { target: 'a' }))).rejects.toThrow()
    core.store.updateSettings({ fallbackOnExplicit: true })
    core.router['cooling'].clear()
    const events = await collect(core.router.chat([{ role: 'user', content: 'hi' }], { target: 'a' }))
    expect(text(events)).toBe('hello from b')
  })

  it('uses the offline demo only when no real provider is ready', async () => {
    core = testCore(['mock'])
    const only = await core.router.candidates({ target: 'auto' })
    expect(only.map((c) => c.provider.id)).toEqual(['mock'])
    addFake(core, new FakeProvider('real', {}), 50)
    const withReal = await core.router.candidates({ target: 'auto' })
    expect(withReal.map((c) => c.provider.id)).toEqual(['real'])
  })

  it('shrinks an agent step only for a checked provider', async () => {
    core = testCore()
    const a = addFake(core, new FakeProvider('a', {}), 10)
    const messages = [
      { role: 'system' as const, content: 'Personal instructions and a large project file.' },
      { role: 'user' as const, content: 'an older turn' },
      { role: 'assistant' as const, content: 'an older reply' },
      { role: 'user' as const, content: 'fix the bug' }
    ]
    const tools = [{ name: 'fs_read', description: 'x'.repeat(120), parameters: { type: 'object' as const, properties: { path: { type: 'string' } } } }]
    await collect(core.router.chat(messages, { target: 'a', tools, cwd: '/work/app' }))
    expect(a.lastMessages).toEqual(messages)
    expect(a.lastTools?.[0].description).toHaveLength(120)

    core.store.updateSettings({ minimalAgentProviders: ['a'] })
    await collect(core.router.chat(messages, { target: 'a', cwd: '/work/app' }))
    expect(a.lastMessages).toEqual(messages)

    await collect(core.router.chat(messages, { target: 'a', tools, cwd: '/work/app' }))
    expect(a.lastMessages.map((m) => m.content)).toEqual([
      'You are an agent. You are working in /work/app. Call tools to do the work. Do only the current task. Finish with a short summary.',
      'fix the bug'
    ])
    expect(a.lastTools?.[0].description).toHaveLength(80)
    expect(a.lastTools?.[0].parameters).toEqual(tools[0].parameters)
  })

  it('tries the next listed model when Auto on one API fails before any output', async () => {
    core = testCore()
    const a = addFake(
      core,
      new FakeProvider('a', {
        models: [
          { id: 'bad', listed: true },
          { id: 'good', listed: true }
        ],
        failModels: { bad: 'rate_limit' }
      }),
      10
    )
    const events = await collect(core.router.chat([{ role: 'user', content: 'hi' }], { target: `a::${AUTO_MODEL}` }))
    expect(text(events)).toBe('hello from a')
    expect(a.calledModels).toEqual(['bad', 'good'])
    expect(events.some((e) => e.type === 'fallback' && e.model === 'bad')).toBe(true)
    await collect(core.router.chat([{ role: 'user', content: 'again' }], { target: `a::${AUTO_MODEL}` }))
    expect(a.calledModels).toEqual(['bad', 'good', 'good'])
  })

  it('stops the rest of an API on auth instead of trying the next model', async () => {
    core = testCore()
    const a = addFake(
      core,
      new FakeProvider('a', {
        models: [
          { id: 'bad', listed: true },
          { id: 'good', listed: true }
        ],
        failModels: { bad: 'auth' }
      }),
      10
    )
    await expect(collect(core.router.chat([{ role: 'user', content: 'hi' }], { target: `a::${AUTO_MODEL}` }))).rejects.toThrow('a failed')
    expect(a.calledModels).toEqual(['bad'])
    expect(core.router.coolingDown('a')).toBeTruthy()
  })

  it('skips unlisted and media models, and with an image tries vision models only', async () => {
    core = testCore()
    addFake(
      core,
      new FakeProvider('a', {
        models: [
          { id: 'hidden' },
          { id: 'pic', listed: true, tags: ['media'] },
          { id: 'text', listed: true },
          { id: 'see', listed: true, tags: ['vision'] }
        ]
      }),
      10
    )
    const plain = await core.router.candidates({ target: `a::${AUTO_MODEL}` })
    expect(plain.map((c) => c.model)).toEqual(['text', 'see'])
    const pictured = await core.router.candidates({ target: `a::${AUTO_MODEL}`, images: true })
    expect(pictured.map((c) => c.model)).toEqual(['see'])
  })

  it('does not switch Auto models after text has streamed', async () => {
    core = testCore()
    const a = addFake(
      core,
      new FakeProvider('a', {
        models: [
          { id: 'bad', listed: true },
          { id: 'good', listed: true }
        ],
        failModels: { bad: 'server' },
        failAfterText: true
      }),
      10
    )
    await expect(collect(core.router.chat([{ role: 'user', content: 'hi' }], { target: `a::${AUTO_MODEL}` }))).rejects.toThrow('broke mid-reply')
    expect(a.calledModels).toEqual(['bad'])
  })

  it('rejects Auto on a provider that is not an API', async () => {
    core = testCore()
    addFake(core, new FakeProvider('site', { kind: 'web' }), 10)
    await expect(collect(core.router.chat([{ role: 'user', content: 'hi' }], { target: `site::${AUTO_MODEL}` }))).rejects.toThrow('no Auto model list')
  })

  it('says so when the server listed no usable model', async () => {
    core = testCore()
    addFake(core, new FakeProvider('a', { models: [{ id: 'pic', listed: true, tags: ['media'] }] }), 10)
    core.store.updateSettings({ fallbackOnExplicit: false })
    await expect(collect(core.router.chat([{ role: 'user', content: 'hi' }], { target: `a::${AUTO_MODEL}` }))).rejects.toThrow('returned no usable models')
  })

  it('throws a clear error when nothing is set up', async () => {
    core = testCore()
    await expect(collect(core.router.chat([{ role: 'user', content: 'hi' }], { target: 'auto' }))).rejects.toBeInstanceOf(NoProviderError)
  })
})
