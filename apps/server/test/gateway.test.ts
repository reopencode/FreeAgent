import { afterEach, describe, expect, it } from 'vitest'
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
