import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { providerLogSettled, teeProviderResponse } from '../src/provider-log'

describe('teeProviderResponse', () => {
  it('keeps the body readable and writes the request and response', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'provider-log-'))
    const logged = teeProviderResponse(new Response('data: hello\n\n', { status: 201 }), {
      dir,
      providerId: 'openrouter',
      path: 'chat/completions',
      request: '{"model":"x"}'
    })
    expect(logged.status).toBe(201)
    expect(await logged.text()).toBe('data: hello\n\n')
    await providerLogSettled()
    const text = readFileSync(join(dir, 'provider.log'), 'utf8')
    expect(text).toContain('openrouter')
    expect(text).toContain('chat/completions')
    expect(text).toContain('201')
    expect(text).toContain('{"model":"x"}')
    expect(text).toContain('data: hello')
  })
})
