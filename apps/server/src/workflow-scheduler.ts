import { Cron } from 'croner'
import { resumeFrom, walkWorkflow, workflowCron, WorkflowRunError, type Core, type Workflow, type WorkflowRun, type WorkflowStepResult } from '@freeagent/core'

/** Runs workflows on the trigger cron and on demand. */
export class WorkflowScheduler {
  private jobs = new Map<string, Cron>()
  private running = new Map<string, AbortController>()

  constructor(private readonly core: Core) {}

  start(): void {
    for (const w of this.core.store.listWorkflows()) this.schedule(w)
  }

  stop(): void {
    for (const job of this.jobs.values()) job.stop()
    this.jobs.clear()
    for (const controller of this.running.values()) controller.abort()
  }

  schedule(w: Workflow): void {
    this.jobs.get(w.id)?.stop()
    this.jobs.delete(w.id)
    if (!w.enabled) return
    const cron = workflowCron(w.graph)
    if (!cron) return
    try {
      const job = new Cron(cron, { protect: true }, () => {
        void this.run(w.id).catch(() => undefined)
      })
      this.jobs.set(w.id, job)
    } catch {
      // Invalid cron is rejected when the graph is saved.
    }
  }

  unschedule(workflowId: string): void {
    this.jobs.get(workflowId)?.stop()
    this.jobs.delete(workflowId)
  }

  nextRun(workflowId: string): number | null {
    return this.jobs.get(workflowId)?.nextRun()?.getTime() ?? null
  }

  isRunning(workflowId: string): boolean {
    return this.running.has(workflowId)
  }

  cancel(workflowId: string): boolean {
    const controller = this.running.get(workflowId)
    controller?.abort()
    return !!controller
  }

  /** Starts a run and resolves when it finishes. `fromNodeId` re-runs the step that stopped. */
  async run(workflowId: string, fromNodeId?: string): Promise<WorkflowRun> {
    const w = this.core.store.getWorkflow(workflowId)
    if (!w) throw new Error('Workflow not found')
    if (this.running.has(w.id)) throw new Error('This workflow is already running')
    let resume: ReturnType<typeof resumeFrom> | undefined
    if (fromNodeId) {
      const latest = this.core.store.listWorkflowRuns(w.id, 1)[0]
      resume = latest && latest.status !== 'running' ? resumeFrom(latest.steps, fromNodeId) : 'No stopped run to continue'
      if (typeof resume === 'string') throw new Error(resume)
    }
    const run = this.core.store.startWorkflowRun(w.id)
    const controller = new AbortController()
    this.running.set(w.id, controller)
    const publish = (steps: WorkflowStepResult[]): void => {
      const output = steps
        .filter((s) => s.kind === 'output' && s.status === 'success')
        .map((s) => s.output)
        .join('\n\n')
      this.core.store.updateWorkflowRunSteps(run.id, steps, output)
    }
    try {
      const result = await walkWorkflow(w.graph, {
        signal: controller.signal,
        onStep: publish,
        resume: typeof resume === 'string' ? undefined : resume,
        runOnce: (input) => this.core.chats.runOnce(input)
      })
      this.core.store.finishWorkflowRun(run.id, { status: 'success', output: result.output, steps: result.steps })
    } catch (err) {
      const message = controller.signal.aborted ? 'Cancelled' : err instanceof Error ? err.message : String(err)
      const steps = err instanceof WorkflowRunError ? err.steps : []
      const output = err instanceof WorkflowRunError ? err.output : ''
      this.core.store.finishWorkflowRun(run.id, { status: 'error', output, steps, error: message })
    } finally {
      this.running.delete(w.id)
    }
    return this.core.store.getWorkflowRun(run.id)!
  }
}
