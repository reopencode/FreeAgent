import { Cron } from 'croner'
import type { ChatMode, WorkflowConditionOp, WorkflowEdge, WorkflowGraph, WorkflowNode } from '../api-types'
import { id } from '../util'

const MODES: readonly ChatMode[] = ['chat', 'agent', 'council']
const OPS: readonly WorkflowConditionOp[] = ['contains', 'equals', 'nonempty', 'regex']
const MAX_NODES = 40

/** A new workflow: manual trigger, one agent step, then an output. */
export function starterGraph(): WorkflowGraph {
  const trigger = id('n_')
  const agent = id('n_')
  const output = id('n_')
  return {
    nodes: [
      { id: trigger, kind: 'trigger', name: 'Start', x: 40, y: 120, trigger: 'manual', schedule: null },
      {
        id: agent,
        kind: 'agent',
        name: 'Agent',
        x: 320,
        y: 80,
        prompt: 'Describe the task for this step.',
        mode: 'agent',
        target: 'auto',
        projectId: null,
        usePrevious: true
      },
      { id: output, kind: 'output', name: 'Output', x: 640, y: 120 }
    ],
    edges: [
      { id: id('e_'), source: trigger, target: agent, sourceHandle: null },
      { id: id('e_'), source: agent, target: output, sourceHandle: null }
    ]
  }
}

/** Cron expression on a schedule trigger, or null when the workflow is manual. */
export function workflowCron(graph: WorkflowGraph): string | null {
  const trigger = graph.nodes.find((n) => n.kind === 'trigger')
  if (!trigger || trigger.kind !== 'trigger' || trigger.trigger !== 'schedule') return null
  const schedule = trigger.schedule?.trim()
  return schedule || null
}

/** Returns an error message, or null when the graph can be saved and run. */
export function validateWorkflowGraph(graph: WorkflowGraph): string | null {
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return 'The workflow graph is invalid'
  if (graph.nodes.length > MAX_NODES) return `A workflow can have at most ${MAX_NODES} steps`
  if (graph.nodes.filter((n) => n?.kind === 'trigger').length !== 1) return 'A workflow needs exactly one trigger'

  const ids = new Set<string>()
  for (const raw of graph.nodes) {
    const problem = nodeProblem(raw)
    if (problem) return problem
    if (ids.has(raw.id)) return `Two steps share the id ${raw.id}`
    ids.add(raw.id)
  }

  const incoming = new Map<string, number>()
  const handles = new Map<string, number>()
  const edgeIds = new Set<string>()
  for (const edge of graph.edges) {
    const problem = edgeProblem(edge, graph.nodes, edgeIds)
    if (problem) return problem
    edgeIds.add(edge.id)
    incoming.set(edge.target, (incoming.get(edge.target) ?? 0) + 1)
    if (edge.sourceHandle) {
      const key = `${edge.source}:${edge.sourceHandle}`
      handles.set(key, (handles.get(key) ?? 0) + 1)
    }
  }
  for (const [nodeId, count] of incoming) {
    if (count > 1) return `Step "${nameOf(graph.nodes, nodeId)}" has more than one incoming connection`
  }
  for (const [key, count] of handles) {
    if (count > 1) return `A condition has more than one ${key.split(':')[1]} connection`
  }
  if (hasCycle(graph.nodes, graph.edges)) return 'The workflow has a cycle'

  const cron = workflowCron(graph)
  const trigger = graph.nodes.find((n) => n.kind === 'trigger')
  if (trigger?.kind === 'trigger' && trigger.trigger === 'schedule') {
    if (!cron) return 'A schedule trigger needs a cron expression'
    const err = cronError(cron)
    if (err) return `Invalid schedule: ${err}`
  }
  return null
}

function nameOf(nodes: WorkflowNode[], nodeId: string): string {
  return nodes.find((n) => n.id === nodeId)?.name || nodeId
}

function nodeProblem(node: WorkflowNode): string | null {
  if (!node || typeof node !== 'object') return 'A step is invalid'
  if (typeof node.id !== 'string' || !node.id) return 'A step is missing an id'
  if (typeof node.name !== 'string' || !node.name.trim()) return 'Every step needs a name'
  if (typeof node.x !== 'number' || !Number.isFinite(node.x) || typeof node.y !== 'number' || !Number.isFinite(node.y)) return `Step "${node.name}" is missing a position`
  if (node.kind === 'trigger') return triggerProblem(node)
  if (node.kind === 'agent') return agentProblem(node)
  if (node.kind === 'condition') return conditionProblem(node)
  if (node.kind === 'output') return null
  return 'Unknown step kind'
}

function triggerProblem(node: WorkflowNode & { kind: 'trigger' }): string | null {
  if (node.trigger !== 'manual' && node.trigger !== 'schedule') return `Step "${node.name}" has an invalid trigger`
  if (node.schedule != null && typeof node.schedule !== 'string') return `Step "${node.name}" has an invalid schedule`
  return null
}

function agentProblem(node: WorkflowNode & { kind: 'agent' }): string | null {
  if (typeof node.prompt !== 'string') return `Step "${node.name}" is missing a prompt`
  if (!MODES.includes(node.mode)) return `Step "${node.name}" has an invalid mode`
  if (typeof node.target !== 'string' || !node.target.trim()) return `Step "${node.name}" needs a provider`
  if (node.projectId != null && typeof node.projectId !== 'string') return `Step "${node.name}" has an invalid project`
  if (node.usePrevious != null && typeof node.usePrevious !== 'boolean') return `Step "${node.name}" has an invalid previous-result switch`
  return null
}

function conditionProblem(node: WorkflowNode & { kind: 'condition' }): string | null {
  if (!OPS.includes(node.op)) return `Step "${node.name}" has an invalid condition`
  if (typeof node.value !== 'string') return `Step "${node.name}" is missing a comparison value`
  return null
}

function edgeProblem(edge: WorkflowEdge, nodes: WorkflowNode[], seen: Set<string>): string | null {
  if (!edge || typeof edge !== 'object') return 'A connection is invalid'
  if (typeof edge.id !== 'string' || !edge.id) return 'A connection is missing an id'
  if (seen.has(edge.id)) return `Two connections share the id ${edge.id}`
  const source = nodes.find((n) => n.id === edge.source)
  const target = nodes.find((n) => n.id === edge.target)
  if (!source || !target) return 'A connection points at a missing step'
  if (edge.sourceHandle != null && edge.sourceHandle !== 'yes' && edge.sourceHandle !== 'no') return 'A connection has an invalid handle'
  if (source.kind === 'condition') {
    if (edge.sourceHandle !== 'yes' && edge.sourceHandle !== 'no') return 'A condition connection needs a yes or no handle'
  } else if (edge.sourceHandle) {
    return 'Only a condition uses a yes or no handle'
  }
  return null
}

function hasCycle(nodes: WorkflowNode[], edges: WorkflowEdge[]): boolean {
  const out = new Map<string, string[]>()
  for (const edge of edges) {
    const list = out.get(edge.source) ?? []
    list.push(edge.target)
    out.set(edge.source, list)
  }
  const color = new Map<string, 0 | 1 | 2>()
  const dfs = (nodeId: string): boolean => {
    const state = color.get(nodeId) ?? 0
    if (state === 1) return true
    if (state === 2) return false
    color.set(nodeId, 1)
    for (const next of out.get(nodeId) ?? []) if (dfs(next)) return true
    color.set(nodeId, 2)
    return false
  }
  return nodes.some((n) => dfs(n.id))
}

function cronError(schedule: string): string | null {
  try {
    new Cron(schedule, { paused: true }).stop()
    return null
  } catch (err) {
    return err instanceof Error ? err.message : 'Invalid schedule'
  }
}
