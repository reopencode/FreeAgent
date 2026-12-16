import { afterEach, describe, expect, it } from 'vitest'
import type { WorkflowRun } from '@freeagent/core'
import { addFake, FakeProvider, testCore, type TestCore } from '../../../packages/core/test/helpers'
import { createApp } from '../src/app'
import { Scheduler } from '../src/scheduler'

describe('workflow routes', () => {
  let core: TestCore
  afterEach(async () => core?.cleanup())

  it('records a finished run', async () => {
    core = testCore()
    addFake(core, new FakeProvider('openrouter', { reply: 'digest ready' }), 10)
    const cfg = { host: '127.0.0.1', port: 0, dataDir: core.dataDir, token: 'tok', version: 'test' }
    const app = createApp(core, cfg, new Scheduler(core))
    const call = (method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { authorization: 'Bearer tok', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined
      })

    const created = await call('POST', '/api/workflows', { name: 'Digest' })
    expect(created.status).toBe(201)
    const workflow = (await created.json()) as { id: string }
    expect((await call('POST', `/api/workflows/${workflow.id}/run`)).status).toBe(202)

    let run: WorkflowRun | undefined
    for (let i = 0; i < 40 && run?.status !== 'success' && run?.status !== 'error'; i++) {
      await new Promise((r) => setTimeout(r, 25))
      const listed = (await (await call('GET', `/api/workflows/${workflow.id}/runs`)).json()) as WorkflowRun[]
      run = listed[0]
    }
    expect(run?.status).toBe('success')
    expect(run?.output).toBe('digest ready')
    expect(run?.steps.map((s) => s.kind)).toEqual(['trigger', 'agent', 'output'])
  })
})
