import type { Workflow } from '@core/api-types'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  CheckCircle2,
  Clock,
  Loader2,
  Play,
  Plus,
  Square,
  Trash2,
  Workflow as WorkflowIcon,
  XCircle
} from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { api } from '@/lib/api'
import { scheduleLabel, timeAgo } from '@/lib/format'
import { useNav } from '@/lib/nav'
import { keys, useWorkflows, type WorkflowItem } from '@/lib/queries'
import { WorkflowEditor } from '@/views/WorkflowEditor'

function cronOf(w: Workflow): string | null {
  const trigger = w.graph.nodes.find((n) => n.kind === 'trigger')
  if (!trigger || trigger.kind !== 'trigger' || trigger.trigger !== 'schedule') return null
  return trigger.schedule
}

function StatusIcon({ status }: { status: WorkflowItem['lastStatus'] }): React.JSX.Element | null {
  if (status === 'running') return <Loader2 className="size-4 animate-spin text-muted-foreground" />
  if (status === 'success') return <CheckCircle2 className="size-4 text-emerald-600" />
  if (status === 'error') return <XCircle className="size-4 text-destructive" />
  return null
}

function WorkflowList(): React.JSX.Element {
  const { go } = useNav()
  const qc = useQueryClient()
  const workflows = useWorkflows()
  const invalidate = (): void => void qc.invalidateQueries({ queryKey: keys.workflows })

  const create = useMutation({
    mutationFn: () => api.post<WorkflowItem>('/api/workflows', { name: 'New workflow' }),
    onSuccess: (w) => {
      invalidate()
      go({ view: 'workflows', workflowId: w.id })
    },
    onError: (e) => toast.error(e.message)
  })
  const run = useMutation({
    mutationFn: (id: string) => api.post(`/api/workflows/${id}/run`),
    onSuccess: () => {
      invalidate()
      toast.success('Run started')
    },
    onError: (e) => toast.error(e.message)
  })
  const cancel = useMutation({
    mutationFn: (id: string) => api.post(`/api/workflows/${id}/cancel`),
    onSuccess: invalidate,
    onError: (e) => toast.error(e.message)
  })
  const toggle = useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      api.patch(`/api/workflows/${id}`, { enabled }),
    onSuccess: invalidate,
    onError: (e) => toast.error(e.message)
  })
  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/api/workflows/${id}`),
    onSuccess: () => {
      invalidate()
      toast.success('Workflow deleted')
    },
    onError: (e) => toast.error(e.message)
  })

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="font-serif text-3xl tracking-tight">Workflows</h1>
            <p className="mt-1 text-sm text-muted-foreground">
              A canvas of one trigger, then agent, condition, and output steps.
            </p>
          </div>
          <Button onClick={() => create.mutate()} disabled={create.isPending}>
            {create.isPending ? <Loader2 className="animate-spin" /> : <Plus />}
            New workflow
          </Button>
        </div>

        {workflows.isLoading && (
          <div className="space-y-3">
            <Skeleton className="h-24" />
            <Skeleton className="h-24" />
          </div>
        )}
        {workflows.isError && (
          <p className="text-sm text-destructive">
            Could not load workflows: {workflows.error.message}
          </p>
        )}
        {workflows.data?.length === 0 && (
          <div className="rounded-xl border border-dashed p-8 text-center">
            <WorkflowIcon className="mx-auto mb-3 size-8 text-muted-foreground" />
            <p className="font-medium">No workflows yet</p>
            <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
              A new workflow starts with a trigger, an agent step, and an output. Automations stay a
              single prompt.
            </p>
          </div>
        )}

        <div className="space-y-3">
          {workflows.data?.map((w) => (
            <div key={w.id} className="rounded-xl border bg-card">
              <div className="flex flex-wrap items-start gap-3 p-4">
                <button
                  className="min-w-0 flex-1 text-left"
                  onClick={() => go({ view: 'workflows', workflowId: w.id })}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{w.name}</span>
                    <StatusIcon status={w.running ? 'running' : w.lastStatus} />
                    {w.running && <Badge className="font-normal">Running</Badge>}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    <span className="flex items-center gap-1">
                      <Clock className="size-3" />
                      {scheduleLabel(cronOf(w))}
                    </span>
                    <span>{w.graph.nodes.length} steps</span>
                    {w.enabled && w.nextRunAt && <span>Next {timeAgo(w.nextRunAt)}</span>}
                    <span>Last run {timeAgo(w.lastRunAt)}</span>
                  </div>
                </button>
                <div className="flex items-center gap-1">
                  <Switch
                    checked={w.enabled}
                    onCheckedChange={(enabled) => toggle.mutate({ id: w.id, enabled })}
                    aria-label="Schedule enabled"
                  />
                  {w.running ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => cancel.mutate(w.id)}
                      aria-label="Cancel run"
                    >
                      <Square className="size-3.5" />
                    </Button>
                  ) : (
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={() => run.mutate(w.id)}
                      aria-label="Run now"
                    >
                      <Play />
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => remove.mutate(w.id)}
                    aria-label="Delete"
                  >
                    <Trash2 />
                  </Button>
                </div>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

export function WorkflowsView({ workflowId }: { workflowId?: string }): React.JSX.Element {
  if (workflowId) return <WorkflowEditor id={workflowId} />
  return <WorkflowList />
}
