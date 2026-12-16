import type { ChatMode, WorkflowGraph, WorkflowNode, WorkflowStepResult } from '../api-types'
import { validateWorkflowGraph } from './graph'

export interface WorkflowRunOnceInput {
  prompt: string
  projectId: string | null
  mode: ChatMode
  target: string
  signal?: AbortSignal
}

export class WorkflowRunError extends Error {
  constructor(
    message: string,
    readonly steps: WorkflowStepResult[],
    readonly output: string
  ) {
    super(message)
  }
}

export interface WorkflowResume {
  nodeId: string
  input: string
  /** Successful steps already finished, in order. The stopped step is run again. */
  kept: WorkflowStepResult[]
}

/** The first failed step, or an error string when this run cannot continue. */
export function resumeFrom(steps: WorkflowStepResult[], nodeId: string): WorkflowResume | string {
  const index = steps.findIndex((s) => s.status === 'error')
  if (index < 0) return 'This run did not stop on a step'
  if (steps[index].nodeId !== nodeId) return 'Continue from the step that stopped'
  return { nodeId, input: steps[index].input, kept: steps.slice(0, index).filter((s) => s.status === 'success') }
}

/** Walks from the trigger. A condition follows one branch. Unreached steps are left out. */
export async function walkWorkflow(
  graph: WorkflowGraph,
  deps: {
    runOnce: (input: WorkflowRunOnceInput) => Promise<{ text: string }>
    signal?: AbortSignal
    /** Called after each step changes, including while a step is still running. */
    onStep?: (steps: WorkflowStepResult[]) => void
    resume?: WorkflowResume
  }
): Promise<{ output: string; steps: WorkflowStepResult[] }> {
  const problem = validateWorkflowGraph(graph)
  if (problem) throw new Error(problem)

  const nodes = new Map(graph.nodes.map((n) => [n.id, n]))
  const outgoing = new Map<string, WorkflowGraph['edges']>()
  for (const edge of graph.edges) {
    const list = outgoing.get(edge.source) ?? []
    list.push(edge)
    outgoing.set(edge.source, list)
  }
  const steps: WorkflowStepResult[] = []
  const saved: string[] = []
  const named = new Map<string, string>()

  const fail = (message: string): never => {
    throw new WorkflowRunError(deps.signal?.aborted ? 'Cancelled' : message, steps, saved.join('\n\n'))
  }

  const mark = (index: number, node: WorkflowNode, input: string, output: string, status: WorkflowStepResult['status'], error: string | null): void => {
    steps[index] = step(node, input, output, status, error)
    deps.onStep?.(steps)
  }

  const visit = async (node: WorkflowNode, input: string): Promise<void> => {
    if (deps.signal?.aborted) {
      steps.push(step(node, input, '', 'error', 'Cancelled'))
      deps.onStep?.(steps)
      fail('Cancelled')
    }
    const index = steps.push(step(node, input, '', 'running', null)) - 1
    deps.onStep?.(steps)
    try {
      if (node.kind === 'condition') {
        const handle = matches(node, input) ? 'yes' : 'no'
        const edge = (outgoing.get(node.id) ?? []).find((e) => e.sourceHandle === handle)
        if (!edge) {
          mark(index, node, input, '', 'error', `No ${handle} branch`)
          fail(`No ${handle} branch from "${node.name}"`)
        } else {
          mark(index, node, input, input, 'success', null)
          named.set(node.name, input)
          await visit(nodes.get(edge.target)!, input)
        }
        return
      }

      let output = ''
      if (node.kind === 'agent') {
        const prompt = promptWithInput(node.prompt, node.usePrevious === false ? '' : input, named)
        if (!prompt.trim()) throw new Error('Agent prompt is empty')
        const result = await deps.runOnce({ prompt, projectId: node.projectId, mode: node.mode, target: node.target, signal: deps.signal })
        output = result.text
      } else if (node.kind === 'output') {
        output = input
        saved.push(output)
      }
      mark(index, node, input, output, 'success', null)
      named.set(node.name, output)
      for (const edge of outgoing.get(node.id) ?? []) await visit(nodes.get(edge.target)!, output)
    } catch (err) {
      if (err instanceof WorkflowRunError) throw err
      const message = deps.signal?.aborted ? 'Cancelled' : err instanceof Error ? err.message : String(err)
      mark(index, node, input, '', 'error', message)
      fail(message)
    }
  }

  if (deps.resume) {
    const node = nodes.get(deps.resume.nodeId)
    if (!node) throw new Error('That step is not on the canvas')
    for (const kept of deps.resume.kept) {
      if (kept.status !== 'success') continue
      steps.push(kept)
      if (kept.name) named.set(kept.name, kept.output)
      if (kept.kind === 'output') saved.push(kept.output)
    }
    await visit(node, deps.resume.input)
  } else {
    const trigger = graph.nodes.find((n) => n.kind === 'trigger')!
    await visit(trigger, '')
  }
  return { output: saved.join('\n\n'), steps }
}

function step(node: WorkflowNode, input: string, output: string, status: WorkflowStepResult['status'], error: string | null): WorkflowStepResult {
  return { nodeId: node.id, name: node.name, kind: node.kind, status, input, output, error }
}

/** Puts the connected step's text into the prompt. `{{input}}` chooses the spot; otherwise the text is added at the end. */
function promptWithInput(template: string, input: string, named: Map<string, string>): string {
  const prompt = fillTemplate(template, input, named).trim()
  const prior = input.trim()
  if (!prior || /\{\{\s*input\s*\}\}/.test(template) || prompt.includes(prior)) return prompt
  return prompt ? `${prompt}\n\n${prior}` : prior
}

function fillTemplate(template: string, input: string, named: Map<string, string>): string {
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, raw: string) => {
    const key = raw.trim()
    if (key === 'input') return input
    return named.get(key) ?? whole
  })
}

function matches(node: Extract<WorkflowNode, { kind: 'condition' }>, input: string): boolean {
  if (node.op === 'nonempty') return input.trim().length > 0
  if (node.op === 'equals') return input === node.value
  if (node.op === 'contains') return input.includes(node.value)
  try {
    return new RegExp(node.value).test(input)
  } catch {
    throw new Error('Invalid regular expression')
  }
}
