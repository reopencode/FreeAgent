import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCore, type Core } from '../src/core'
import { ProviderError, type CapabilityTag, type ChatMessage, type ChatOptions, type Delta, type ModelInfo, type Provider, type ProviderErrorKind } from '../src/types'

export interface TestCore extends Core {
  cleanup(): Promise<void>
}

/** A core in a temp folder with every built-in provider disabled except `keep`. */
export function testCore(keep: string[] = []): TestCore {
  const dir = mkdtempSync(join(tmpdir(), 'freeagent-test-'))
  const core = createCore({ dataDir: dir })
  for (const p of core.registry.list()) {
    core.store.ensureProvider(p.id, { enabled: false, priority: 500 })
    core.store.updateProviderSettings(p.id, { enabled: keep.includes(p.id) })
  }
  return Object.assign(core, {
    async cleanup() {
      await core.dispose()
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

export class FakeProvider implements Provider {
  readonly kind: Provider['kind']
  readonly description = 'test'
  readonly supportsTools = true
  readonly tags = ['general' as const]
  calls = 0
  calledModels: string[] = []
  lastMessages: ChatMessage[] = []
  lastTools: ChatOptions['tools']

  constructor(
    readonly id: string,
    private readonly behavior: {
      reply?: string
      fail?: ProviderErrorKind
      failAfterText?: boolean
      kind?: Provider['kind']
      models?: { id: string; tags?: CapabilityTag[]; listed?: boolean }[]
      /** Per-model failure. Falls back to `fail` when the model is absent. */
      failModels?: Partial<Record<string, ProviderErrorKind>>
    } = {}
  ) {
    this.kind = behavior.kind ?? 'api'
  }

  get name(): string {
    return this.id
  }
  async status() {
    return { state: 'ready' as const }
  }
  async models(): Promise<ModelInfo[]> {
    const list = this.behavior.models ?? [{ id: 'm', tags: ['general' as const] }]
    return list.map((m) => ({ id: m.id, name: m.id, tags: m.tags ?? ['general'], ...(m.listed ? { listed: true } : {}) }))
  }
  async defaultModel() {
    return this.behavior.models?.[0]?.id ?? 'm'
  }
  async *chat(messages: ChatMessage[], opts: ChatOptions): AsyncIterable<Delta> {
    this.calls++
    this.calledModels.push(opts.model ?? '')
    this.lastMessages = messages
    this.lastTools = opts.tools
    const fail = this.behavior.failModels?.[opts.model ?? ''] ?? this.behavior.fail
    if (fail && !this.behavior.failAfterText) throw new ProviderError(this.id, fail, `${this.id} failed`)
    yield { type: 'text', text: this.behavior.reply ?? `hello from ${this.id}` }
    if (fail) throw new ProviderError(this.id, fail, `${this.id} broke mid-reply`)
  }
}

export function addFake<T extends Provider>(core: Core, p: T, priority: number): T {
  core.registry.add(p)
  core.store.ensureProvider(p.id, { enabled: true, priority })
  core.store.updateProviderSettings(p.id, { enabled: true, priority })
  return p
}
