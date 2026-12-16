import { describe, expect, it } from 'vitest'
import type { WorkflowGraph, WorkflowNode } from '../src/api-types'
import { starterGraph, validateWorkflowGraph } from '../src/workflow/graph'
import { resumeFrom, walkWorkflow, WorkflowRunError } from '../src/workflow/run'
import { testCore } from './helpers'

function node(partial: WorkflowNode): WorkflowNode {
  return partial
}

function linear(): WorkflowGraph {
  return {
    nodes: [
      node({ id: 't', kind: 'trigger', name: 'Start', x: 0, y: 0, trigger: 'manual', schedule: null }),
      node({ id: 'draft', kind: 'agent', name: 'Draft', x: 1, y: 0, prompt: 'Write', mode: 'chat', target: 'auto', projectId: null }),
      node({ id: 'echo', kind: 'agent', name: 'Echo', x: 2, y: 0, prompt: 'Echo {{input}} / {{Draft}}', mode: 'chat', target: 'auto', projectId: null }),
      node({ id: 'out', kind: 'output', name: 'Output', x: 3, y: 0 })
    ],
    edges: [
      { id: 'e1', source: 't', target: 'draft', sourceHandle: null },
      { id: 'e2', source: 'draft', target: 'echo', sourceHandle: null },
      { id: 'e3', source: 'echo', target: 'out', sourceHandle: null }
    ]
  }
}

function branched(value: string): WorkflowGraph {
  return {
    nodes: [
      node({ id: 't', kind: 'trigger', name: 'Start', x: 0, y: 0, trigger: 'manual', schedule: null }),
      node({ id: 'a', kind: 'agent', name: 'Draft', x: 1, y: 0, prompt: 'Write', mode: 'chat', target: 'auto', projectId: null }),
      node({ id: 'c', kind: 'condition', name: 'Check', x: 2, y: 0, op: 'contains', value }),
      node({ id: 'yes', kind: 'output', name: 'Yes', x: 3, y: 0 }),
      node({ id: 'no', kind: 'output', name: 'No', x: 3, y: 80 })
    ],
    edges: [
      { id: 'e1', source: 't', target: 'a', sourceHandle: null },
      { id: 'e2', source: 'a', target: 'c', sourceHandle: null },
      { id: 'e3', source: 'c', target: 'yes', sourceHandle: 'yes' },
      { id: 'e4', source: 'c', target: 'no', sourceHandle: 'no' }
    ]
  }
}

describe('workflow graph', () => {
  it('accepts a starter graph and a daily cron', () => {
    expect(validateWorkflowGraph(starterGraph())).toBeNull()
    const g = linear()
    const trigger = g.nodes[0]
    if (trigger.kind !== 'trigger') throw new Error('expected trigger')
    trigger.trigger = 'schedule'
    trigger.schedule = '0 9 * * *'
    expect(validateWorkflowGraph(g)).toBeNull()
  })

  it('rejects a second trigger, a cycle, and a bad cron', () => {
    const extra = linear()
    extra.nodes.push(node({ id: 't2', kind: 'trigger', name: 'Again', x: 0, y: 40, trigger: 'manual', schedule: null }))
    expect(validateWorkflowGraph(extra)).toBe('A workflow needs exactly one trigger')

    const cycle = linear()
    cycle.edges = [{ id: 'loop', source: 'draft', target: 'draft', sourceHandle: null }]
    expect(validateWorkflowGraph(cycle)).toBe('The workflow has a cycle')

    const bad = linear()
    const trigger = bad.nodes[0]
    if (trigger.kind !== 'trigger') throw new Error('expected trigger')
    trigger.trigger = 'schedule'
    trigger.schedule = 'not a cron'
    expect(validateWorkflowGraph(bad)).toMatch(/^Invalid schedule:/)
  })
})

describe('workflow walk', () => {
  it('substitutes {{input}} and an earlier step name', async () => {
    const seen: string[] = []
    const result = await walkWorkflow(linear(), {
      runOnce: async ({ prompt }) => {
        seen.push(prompt)
        return { text: prompt === 'Write' ? 'hello' : `saw:${prompt}` }
      }
    })
    expect(seen).toEqual(['Write', 'Echo hello / hello'])
    expect(result.output).toBe('saw:Echo hello / hello')
    expect(result.steps.map((s) => s.nodeId)).toEqual(['t', 'draft', 'echo', 'out'])
  })

  it('sends a connected agent reply to the next agent', async () => {
    const graph = linear()
    const echo = graph.nodes.find((n) => n.id === 'echo')
    if (echo?.kind !== 'agent') throw new Error('expected echo')
    echo.prompt = 'Summarize'
    const seen: string[] = []
    await walkWorkflow(graph, {
      runOnce: async ({ prompt }) => {
        seen.push(prompt)
        return { text: prompt === 'Write' ? 'hello' : 'done' }
      }
    })
    expect(seen[1]).toBe('Summarize\n\nhello')
  })

  it('skips the previous reply when the agent turns that off', async () => {
    const graph = linear()
    const echo = graph.nodes.find((n) => n.id === 'echo')
    if (echo?.kind !== 'agent') throw new Error('expected echo')
    echo.prompt = 'Summarize {{input}}'
    echo.usePrevious = false
    const seen: string[] = []
    await walkWorkflow(graph, {
      runOnce: async ({ prompt }) => {
        seen.push(prompt)
        return { text: prompt === 'Write' ? 'hello' : 'done' }
      }
    })
    expect(seen[1]).toBe('Summarize')
  })

  it('follows the yes branch and skips the no branch', async () => {
    const run = (value: string) =>
      walkWorkflow(branched(value), {
        runOnce: async () => ({ text: 'alpha beta' })
      })
    const yes = await run('beta')
    expect(yes.steps.map((s) => s.nodeId)).toEqual(['t', 'a', 'c', 'yes'])
    expect(yes.output).toBe('alpha beta')
    const no = await run('missing')
    expect(no.steps.map((s) => s.nodeId)).toEqual(['t', 'a', 'c', 'no'])
    expect(no.steps.some((s) => s.nodeId === 'yes')).toBe(false)
  })

  it('continues from the stopped step and keeps earlier text', async () => {
    const seen: string[] = []
    let failed: unknown
    try {
      await walkWorkflow(linear(), {
        runOnce: async ({ prompt }) => {
          seen.push(prompt)
          if (prompt === 'Write') return { text: 'hello' }
          throw new Error('boom')
        }
      })
    } catch (err) {
      failed = err
    }
    expect(failed).toBeInstanceOf(WorkflowRunError)
    const err = failed as WorkflowRunError
    expect(err.steps.map((s) => [s.nodeId, s.status])).toEqual([
      ['t', 'success'],
      ['draft', 'success'],
      ['echo', 'error']
    ])
    const resume = resumeFrom(err.steps, 'echo')
    if (typeof resume === 'string') throw new Error(resume)
    const again = await walkWorkflow(linear(), {
      resume,
      runOnce: async ({ prompt }) => {
        seen.push(prompt)
        return { text: `saw:${prompt}` }
      }
    })
    expect(seen).toEqual(['Write', 'Echo hello / hello', 'Echo hello / hello'])
    expect(again.output).toBe('saw:Echo hello / hello')
    expect(again.steps.map((s) => s.status)).toEqual(['success', 'success', 'success', 'success'])
    expect(again.steps.every((s) => s.status !== 'running')).toBe(true)
  })
})

describe('workflow store', () => {
  it('saves a workflow and a finished run', async () => {
    const core = testCore()
    try {
      const w = core.store.createWorkflow('News')
      expect(w.graph.nodes.map((n) => n.kind)).toEqual(['trigger', 'agent', 'output'])
      const again = core.store.getWorkflow(w.id)
      expect(again?.graph.edges).toHaveLength(2)
      const run = core.store.startWorkflowRun(w.id)
      core.store.finishWorkflowRun(run.id, { status: 'success', output: 'ok', steps: [], error: null })
      expect(core.store.listWorkflowRuns(w.id)[0]?.output).toBe('ok')
      expect(core.store.getWorkflow(w.id)?.lastRunAt).toBe(run.startedAt)
    } finally {
      await core.cleanup()
    }
  })
})
