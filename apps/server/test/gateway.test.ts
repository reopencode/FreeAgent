import { OpenAICompatibleProvider } from '@freeagent/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { addFake, FakeProvider, testCore, type TestCore } from '../../../packages/core/test/helpers'
import { createApp } from '../src/app'
import { fromAnthropic, messageResponse, targetForModel } from '../src/gateway/anthropic'
import { completionResponse, fromOpenAI } from '../src/gateway/openai'
import { Scheduler } from '../src/scheduler'

describe('Anthropic gateway translation', () => {
  it('converts tool_use and tool_result blocks into the internal format', () => {
    const { messages, tools } = fromAnthropic({
      system: [{ type: 'text', text: 'You are Claude Code.' }],
      messages: [
        { role: 'user', content: 'list files' },
        { role: 'assistant', content: [{ type: 'text', text: 'Sure.' }, { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'ls' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'a.txt' }] }
      ],
      tools: [{ name: 'Bash', description: 'Run a command', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }]
    })
    expect(messages[0]).toEqual({ role: 'system', content: 'You are Claude Code.' })
    expect(messages[2]).toEqual({ role: 'assistant', content: 'Sure.', toolCalls: [{ id: 'tu_1', name: 'Bash', arguments: '{"command":"ls"}' }] })
    expect(messages[3]).toEqual({ role: 'tool', toolCallId: 'tu_1', name: 'Bash', content: 'a.txt' })
    expect(tools?.[0].name).toBe('Bash')
  })

  it('builds a tool_use response', () => {
    const res = messageResponse({ id: 'msg_1', model: 'claude-sonnet', text: '', toolCalls: [{ id: 'c1', name: 'Bash', arguments: '{"command":"pwd"}' }], inputTokens: 5, outputTokens: 2 })
    expect(res.stop_reason).toBe('tool_use')
    expect(res.content).toEqual([{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'pwd' } }])
  })

  it('keeps a base64 image block', () => {
    const { messages } = fromAnthropic({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } }] }]
    })
    expect(messages[0]).toMatchObject({ role: 'user', content: 'see' })
    expect(messages[0].attachments?.[0]).toMatchObject({ kind: 'image', mime: 'image/png', dataBase64: 'aGVsbG8=' })
  })

  it('maps Claude model names onto auto targets', () => {
    const known = (t: string): boolean => t === 'openrouter'
    expect(targetForModel('claude-3-5-haiku-latest', known)).toBe('auto-fast')
    expect(targetForModel('claude-sonnet-4-5', known)).toBe('auto-code')
    expect(targetForModel('openrouter', known)).toBe('openrouter')
    expect(targetForModel(undefined, known)).toBe('auto')
  })
})

describe('GET /v1/models', () => {
  let core: TestCore
  afterEach(async () => core?.cleanup())

  it('lists model Auto for each ready API provider', async () => {
    core = testCore()
    addFake(core, new FakeProvider('openrouter'), 10)
    addFake(core, new FakeProvider('site', { kind: 'web' }), 20)
    const app = createApp(core, { host: '127.0.0.1', port: 0, dataDir: core.registry.dataDir, token: 'tok', version: 'test' }, new Scheduler(core))
    const res = await app.request('/v1/models', { headers: { authorization: 'Bearer tok' } })
    expect(res.status).toBe(200)
    const ids = ((await res.json()) as { data: { id: string }[] }).data.map((m) => m.id)
    expect(ids).toContain('auto')
    expect(ids).toContain('openrouter::@auto')
    expect(ids).not.toContain('site::@auto')
  })

  it('uses the custom API name for its models and combos', async () => {
    core = testCore()
    const p = addFake(core, new FakeProvider('custom_groq', { models: [{ id: 'llama' }] }), 10)
    core.store.updateProviderSettings(p.id, { config: { name: 'Groq', combos: [{ name: 'fast', models: ['llama', 'mixtral'] }] } })
    const app = createApp(core, { host: '127.0.0.1', port: 0, dataDir: core.registry.dataDir, token: 'tok', version: 'test' }, new Scheduler(core))
    const res = await app.request('/v1/models', { headers: { authorization: 'Bearer tok' } })
    expect(res.status).toBe(200)
    const data = ((await res.json()) as { data: { id: string; owned_by: string }[] }).data
    const ids = data.map((m) => m.id)
    expect(ids).toContain('Groq::@auto')
    expect(ids).toContain('Groq::llama')
    expect(ids).toContain('Groq::fast')
    expect(ids.some((id) => id.startsWith('custom_'))).toBe(false)
    expect(data.find((m) => m.id === 'Groq::fast')?.owned_by).toBe('Groq')

    const local = await app.request('/api/models', { headers: { authorization: 'Bearer tok' } })
    const models = ((await local.json()) as { models: { providerId: string; id: string; name: string; tags: string[] }[] }).models
    expect(models).toContainEqual({ providerId: p.id, id: 'fast', name: 'fast', tags: ['general'] })

    const chat = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'Groq::llama', messages: [{ role: 'user', content: 'hi' }] })
    })
    expect(chat.status).toBe(200)
    expect(((await chat.json()) as { model: string }).model).toBe('Groq::llama')
  })
})

describe('OpenAI gateway translation', () => {
  it('reads tool calls and multi-part content', () => {
    const { messages, tools } = fromOpenAI({
      model: 'auto',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'done' }
      ],
      tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } }]
    })
    expect(messages[0]).toMatchObject({ role: 'user', content: 'hi' })
    expect(messages[1].toolCalls?.[0]).toEqual({ id: 'c1', name: 'f', arguments: '{}' })
    expect(messages[2]).toMatchObject({ role: 'tool', toolCallId: 'c1', content: 'done' })
    expect(tools?.[0].name).toBe('f')
  })

  it('keeps image bytes instead of dropping them', () => {
    const { messages } = fromOpenAI({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } }
          ]
        }
      ]
    })
    expect(messages[0].content).toBe('look')
    expect(messages[0].attachments?.[0]).toMatchObject({ kind: 'image', mime: 'image/png', dataBase64: 'aGVsbG8=' })
  })

  it('builds a completion with tool calls', () => {
    const res = completionResponse({ id: 'x', model: 'auto', text: '', toolCalls: [{ id: 'c1', name: 'f', arguments: '{}' }] }) as { choices: { finish_reason: string }[] }
    expect(res.choices[0].finish_reason).toBe('tool_calls')
  })
})

describe('API passthrough', () => {
  let core: TestCore
  afterEach(async () => {
    vi.unstubAllGlobals()
    await core?.cleanup()
  })

  const server = { host: '127.0.0.1', port: 0, token: 'tok', version: 'test' } as const

  function relayBox(): OpenAICompatibleProvider {
    return new OpenAICompatibleProvider({
      id: 'relaybox',
      name: 'Relay Box',
      description: 'test',
      baseUrl: () => 'https://relay.test/v1',
      apiKey: () => 'provider-key',
      headers: () => ({ 'X-Title': 'FreeAgent' }),
      defaultModel: () => 'real-model',
      fallbackModels: ['real-model']
    })
  }

  it('forwards the body with only the model rewritten and returns the provider response', async () => {
    core = testCore()
    addFake(core, relayBox(), 10)
    core.store.updateSettings({ apiPassthrough: true })
    const seen: { url: string; body: unknown; authorization: string | null; title: string | null }[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      const body = JSON.parse(String(init?.body)) as { stream?: boolean }
      seen.push({ url: String(input), body, authorization: headers.get('authorization'), title: headers.get('x-title') })
      if (body.stream) {
        return new Response('data: {"raw":true}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(JSON.stringify({ id: 'upstream', kept: true }), { status: 201, headers: { 'content-type': 'application/json' } })
    })
    const app = createApp(core, { ...server, dataDir: core.registry.dataDir }, new Scheduler(core))
    const payload = {
      model: 'relaybox::real-model',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'f', description: 'x'.repeat(120), parameters: { type: 'object' } } }],
      tool_choice: 'required',
      temperature: 0.2,
      user: 'agent-1',
      stream: false
    }
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    })
    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ id: 'upstream', kept: true })
    expect(seen).toEqual([
      {
        url: 'https://relay.test/v1/chat/completions',
        authorization: 'Bearer provider-key',
        title: 'FreeAgent',
        body: { ...payload, model: 'real-model' }
      }
    ])

    const stream = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, stream: true })
    })
    expect(stream.status).toBe(200)
    expect(stream.headers.get('content-type')).toContain('text/event-stream')
    expect(await stream.text()).toBe('data: {"raw":true}\n\n')
  })

  it('forwards Anthropic messages without translating them', async () => {
    core = testCore()
    addFake(core, relayBox(), 10)
    core.store.updateSettings({ apiPassthrough: true })
    const seen: { url: string; body: unknown; version: string | null }[] = []
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      seen.push({ url: String(input), body: JSON.parse(String(init?.body)), version: headers.get('anthropic-version') })
      return new Response(JSON.stringify({ id: 'msg_upstream', usage: { input_tokens: 2262 } }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const app = createApp(core, { ...server, dataDir: core.registry.dataDir }, new Scheduler(core))
    const payload = {
      model: 'relaybox::real-model',
      system: 'You are Claude Code.',
      max_tokens: 8,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [{ name: 'Bash', description: 'Run', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }]
    }
    const res = await app.request('/v1/messages', {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(payload)
    })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: 'msg_upstream', usage: { input_tokens: 2262 } })
    expect(seen).toEqual([{ url: 'https://relay.test/v1/messages', version: '2023-06-01', body: { ...payload, model: 'real-model' } }])

    const count = await app.request('/v1/messages/count_tokens', {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    })
    expect(count.status).toBe(200)
    expect(seen[1].url).toBe('https://relay.test/v1/messages/count_tokens')
    expect(seen[1].body).toEqual({ ...payload, model: 'real-model' })
  })

  it('refuses auto and Gemini', async () => {
    core = testCore()
    addFake(core, relayBox(), 10)
    core.store.updateProviderSettings('gemini-api', { enabled: true })
    core.store.updateSettings({ apiPassthrough: true })
    vi.stubGlobal('fetch', async () => {
      throw new Error('fetch should not be called')
    })
    const app = createApp(core, { ...server, dataDir: core.registry.dataDir }, new Scheduler(core))
    const post = (path: string, body: unknown) =>
      app.request(path, {
        method: 'POST',
        headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
        body: JSON.stringify(body)
      })
    expect((await post('/v1/chat/completions', { model: 'auto', messages: [{ role: 'user', content: 'hi' }] })).status).toBe(400)
    expect((await post('/v1/chat/completions', { model: 'gemini-api::gemini-2.0-flash', messages: [{ role: 'user', content: 'hi' }] })).status).toBe(400)
    expect((await post('/v1/messages', { model: 'auto', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] })).status).toBe(400)
  })

  it('keeps the rewritten completion when pass-through is off', async () => {
    core = testCore()
    addFake(core, new FakeProvider('openrouter', { reply: 'wrapped' }), 10)
    core.store.updateSettings({ apiPassthrough: false })
    const app = createApp(core, { ...server, dataDir: core.registry.dataDir }, new Scheduler(core))
    const res = await app.request('/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'openrouter::m', messages: [{ role: 'user', content: 'hi' }] })
    })
    expect(res.status).toBe(200)
    const json = (await res.json()) as { object: string; choices: { message: { content: string } }[] }
    expect(json.object).toBe('chat.completion')
    expect(json.choices[0].message.content).toBe('wrapped')

    const msg = await app.request('/v1/messages', {
      method: 'POST',
      headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'openrouter::m', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] })
    })
    expect(msg.status).toBe(200)
    const anthropic = (await msg.json()) as { type: string; content: { type: string; text: string }[] }
    expect(anthropic.type).toBe('message')
    expect(anthropic.content).toEqual([{ type: 'text', text: 'wrapped' }])
  })
})
