import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type {
  ChatMode,
  Workflow,
  WorkflowConditionOp,
  WorkflowGraph,
  WorkflowNode,
  WorkflowNodeKind
} from '@core/api-types'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  addEdge,
  useEdgesState,
  useNodesState,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
  type OnConnect
} from '@xyflow/react'
import { ArrowLeft, Loader2, Play, Square, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { TargetPicker } from '@/components/chat/TargetPicker'
import { Markdown } from '@/components/chat/Markdown'
import { api } from '@/lib/api'
import { SCHEDULE_PRESETS, scheduleLabel } from '@/lib/format'
import { useNav } from '@/lib/nav'
import {
  keys,
  useProjects,
  useSettings,
  useWorkflow,
  useWorkflowRuns,
  type WorkflowItem
} from '@/lib/queries'
import { cn } from '@/lib/utils'
import '@xyflow/react/dist/style.css'

interface FlowData extends Record<string, unknown> {
  kind: WorkflowNodeKind
  name: string
  trigger: 'manual' | 'schedule'
  schedule: string | null
  prompt: string
  mode: ChatMode
  target: string
  projectId: string | null
  usePrevious: boolean
  op: WorkflowConditionOp
  value: string
}

type WfNode = Node<FlowData, WorkflowNodeKind>

const KIND_LABEL: Record<WorkflowNodeKind, string> = {
  trigger: 'Trigger',
  agent: 'Agent',
  condition: 'Condition',
  output: 'Output'
}

const MODE_LABEL: Record<ChatMode, string> = {
  chat: 'Chat',
  agent: 'Agent',
  council: 'Council'
}

type RunMark = { status: 'running' | 'success' | 'error'; order: number }
const RunMarks = createContext<Map<string, RunMark>>(new Map())

function flowData(n: WorkflowNode): FlowData {
  return {
    kind: n.kind,
    name: n.name,
    trigger: n.kind === 'trigger' ? n.trigger : 'manual',
    schedule: n.kind === 'trigger' ? n.schedule : null,
    prompt: n.kind === 'agent' ? n.prompt : '',
    mode: n.kind === 'agent' ? n.mode : 'agent',
    target: n.kind === 'agent' ? n.target : 'auto',
    projectId: n.kind === 'agent' ? n.projectId : null,
    usePrevious: n.kind === 'agent' ? n.usePrevious !== false : true,
    op: n.kind === 'condition' ? n.op : 'contains',
    value: n.kind === 'condition' ? n.value : ''
  }
}

function toFlow(graph: WorkflowGraph): { nodes: WfNode[]; edges: Edge[] } {
  return {
    nodes: graph.nodes.map((n) => ({
      id: n.id,
      type: n.kind,
      position: { x: n.x, y: n.y },
      data: flowData(n),
      deletable: n.kind !== 'trigger'
    })),
    edges: graph.edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.sourceHandle ?? undefined,
      label: e.sourceHandle ?? undefined,
      markerEnd: { type: MarkerType.ArrowClosed }
    }))
  }
}

function toGraph(nodes: WfNode[], edges: Edge[]): WorkflowGraph {
  return {
    nodes: nodes.map((n): WorkflowNode => {
      const base = {
        id: n.id,
        name: n.data.name.trim() || 'Step',
        x: n.position.x,
        y: n.position.y
      }
      if (n.data.kind === 'trigger')
        return {
          ...base,
          kind: 'trigger',
          trigger: n.data.trigger,
          schedule: n.data.trigger === 'schedule' ? n.data.schedule : null
        }
      if (n.data.kind === 'agent')
        return {
          ...base,
          kind: 'agent',
          prompt: n.data.prompt,
          mode: n.data.mode,
          target: n.data.target || 'auto',
          projectId: n.data.projectId,
          usePrevious: n.data.usePrevious !== false
        }
      if (n.data.kind === 'condition')
        return { ...base, kind: 'condition', op: n.data.op, value: n.data.value }
      return { ...base, kind: 'output' }
    }),
    edges: edges.map((e) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.sourceHandle === 'yes' || e.sourceHandle === 'no' ? e.sourceHandle : null
    }))
  }
}

function blank(kind: 'agent' | 'condition' | 'output'): FlowData {
  const name = kind === 'agent' ? 'Agent' : kind === 'condition' ? 'Condition' : 'Output'
  return {
    kind,
    name,
    trigger: 'manual',
    schedule: null,
    prompt: kind === 'agent' ? 'Describe the task for this step.' : '',
    mode: 'agent',
    target: 'auto',
    projectId: null,
    usePrevious: true,
    op: 'contains',
    value: ''
  }
}

function StepNode({ id, data, selected }: NodeProps<WfNode>): React.JSX.Element {
  const mark = useContext(RunMarks).get(id)
  return (
    <div
      className={cn(
        'relative min-w-36 rounded-md border bg-card px-3 py-2 text-xs text-card-foreground shadow-sm',
        selected && 'ring-2 ring-primary',
        mark?.status === 'success' && 'border-emerald-500',
        mark?.status === 'error' && 'border-destructive',
        mark?.status === 'running' && 'animate-pulse border-primary'
      )}
    >
      {mark && (
        <span
          className={cn(
            'absolute -left-2 -top-2 flex size-5 items-center justify-center rounded-full text-[10px] font-medium text-white',
            mark.status === 'success' && 'bg-emerald-600',
            mark.status === 'error' && 'bg-destructive',
            mark.status === 'running' && 'bg-primary'
          )}
        >
          {mark.order}
        </span>
      )}
      {data.kind !== 'trigger' && (
        <Handle
          type="target"
          position={Position.Left}
          className="!size-2 !border-background !bg-primary"
        />
      )}
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {KIND_LABEL[data.kind]}
      </div>
      <div className="truncate font-medium">{data.name || 'Step'}</div>
      {data.kind === 'agent' && (
        <div className="text-[10px] text-muted-foreground">
          {MODE_LABEL[data.mode]}
          {data.usePrevious === false ? ' · no previous' : ''}
        </div>
      )}
      {data.kind === 'condition' ? (
        <>
          <Handle
            type="source"
            id="yes"
            position={Position.Right}
            style={{ top: 18 }}
            className="!size-2 !border-background !bg-primary"
          />
          <Handle
            type="source"
            id="no"
            position={Position.Right}
            style={{ top: 40 }}
            className="!size-2 !border-background !bg-primary"
          />
          <div className="mt-1 text-right text-[10px] leading-4 text-muted-foreground">
            yes
            <br />
            no
          </div>
        </>
      ) : (
        <Handle
          type="source"
          position={Position.Right}
          className="!size-2 !border-background !bg-primary"
        />
      )}
    </div>
  )
}

const nodeTypes = { trigger: StepNode, agent: StepNode, condition: StepNode, output: StepNode }

function useDarkCanvas(): 'light' | 'dark' {
  const { data } = useSettings()
  const theme = data?.theme ?? 'system'
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia('(prefers-color-scheme: dark)').matches
  )
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const onChange = (): void => setSystemDark(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return theme === 'dark' || (theme === 'system' && systemDark) ? 'dark' : 'light'
}

function WorkflowCanvas({ workflow }: { workflow: WorkflowItem }): React.JSX.Element {
  const { go } = useNav()
  const qc = useQueryClient()
  const projects = useProjects()
  const runs = useWorkflowRuns(workflow.id)
  const colorMode = useDarkCanvas()
  const initial = useMemo(() => toFlow(workflow.graph), [workflow.graph])
  const [nodes, setNodes, onNodesChange] = useNodesState(initial.nodes)
  const [edges, setEdges, onEdgesChange] = useEdgesState(initial.edges)
  const [name, setName] = useState(workflow.name)
  const [enabled, setEnabled] = useState(workflow.enabled)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null)
  const runListRef = useRef<HTMLDivElement>(null)
  const [customFor, setCustomFor] = useState<string | null>(null)
  const selected = nodes.find((n) => n.id === selectedId) ?? null
  const customCron =
    !!selected &&
    selected.data.kind === 'trigger' &&
    (customFor === selected.id ||
      (!!selected.data.schedule &&
        !SCHEDULE_PRESETS.some((p) => p.value === selected.data.schedule)))

  const patchNode = (partial: Partial<FlowData>): void => {
    if (!selectedId) return
    setNodes((current) =>
      current.map((n) => (n.id === selectedId ? { ...n, data: { ...n.data, ...partial } } : n))
    )
  }

  const addNode = (kind: 'agent' | 'condition' | 'output'): void => {
    const id = `n_${crypto.randomUUID().slice(0, 8)}`
    const x = nodes.reduce((max, n) => Math.max(max, n.position.x), 0) + 220
    setNodes((current) => [
      ...current,
      {
        id,
        type: kind,
        position: { x, y: 80 + current.length * 12 },
        data: blank(kind),
        deletable: true
      }
    ])
    setSelectedId(id)
    setSelectedEdgeId(null)
  }

  const removeSelected = (): void => {
    if (!selected || selected.data.kind === 'trigger') return
    const id = selected.id
    setNodes((current) => current.filter((n) => n.id !== id))
    setEdges((current) => current.filter((e) => e.source !== id && e.target !== id))
    setSelectedId(null)
  }

  const removeEdge = (): void => {
    if (!selectedEdgeId) return
    setEdges((current) => current.filter((e) => e.id !== selectedEdgeId))
    setSelectedEdgeId(null)
  }

  const selectNode = (id: string): void => {
    setSelectedId(id)
    setSelectedEdgeId(null)
    setNodes((current) => current.map((n) => ({ ...n, selected: n.id === id })))
    setEdges((current) => current.map((e) => ({ ...e, selected: false })))
  }

  const save = useMutation({
    mutationFn: () =>
      api.patch<Workflow>(`/api/workflows/${workflow.id}`, {
        name: name.trim(),
        enabled,
        graph: toGraph(nodes, edges)
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.workflows })
      void qc.invalidateQueries({ queryKey: keys.workflow(workflow.id) })
      toast.success('Workflow saved')
    },
    onError: (e) => toast.error(e.message)
  })

  const run = useMutation({
    mutationFn: async () => {
      await api.patch(`/api/workflows/${workflow.id}`, {
        name: name.trim(),
        enabled,
        graph: toGraph(nodes, edges)
      })
      await api.post(`/api/workflows/${workflow.id}/run`)
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.workflows })
      void qc.invalidateQueries({ queryKey: keys.workflowRuns(workflow.id) })
      toast.success('Run started')
    },
    onError: (e) => toast.error(e.message)
  })

  const continueRun = useMutation({
    mutationFn: async (fromNodeId: string) => {
      await api.patch(`/api/workflows/${workflow.id}`, {
        name: name.trim(),
        enabled,
        graph: toGraph(nodes, edges)
      })
      await api.post(`/api/workflows/${workflow.id}/run`, { fromNodeId })
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.workflows })
      void qc.invalidateQueries({ queryKey: keys.workflowRuns(workflow.id) })
      toast.success('Continuing from the stopped step')
    },
    onError: (e) => toast.error(e.message)
  })

  const cancel = useMutation({
    mutationFn: () => api.post(`/api/workflows/${workflow.id}/cancel`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: keys.workflowRuns(workflow.id) }),
    onError: (e) => toast.error(e.message)
  })

  const onConnect: OnConnect = (connection) => {
    setEdges((current) =>
      addEdge(
        {
          ...connection,
          label:
            connection.sourceHandle === 'yes' || connection.sourceHandle === 'no'
              ? connection.sourceHandle
              : undefined,
          markerEnd: { type: MarkerType.ArrowClosed }
        },
        current
      )
    )
  }

  const isValidConnection = (connection: Edge | Connection): boolean => {
    if (!connection.source || !connection.target || connection.source === connection.target)
      return false
    const source = nodes.find((n) => n.id === connection.source)
    const target = nodes.find((n) => n.id === connection.target)
    if (!source || !target || target.data.kind === 'trigger') return false
    if (source.data.kind === 'condition') {
      if (connection.sourceHandle !== 'yes' && connection.sourceHandle !== 'no') return false
      if (
        edges.some(
          (e) => e.source === connection.source && e.sourceHandle === connection.sourceHandle
        )
      )
        return false
    }
    return !edges.some((e) => e.target === connection.target)
  }

  const latest = runs.data?.[0]
  const running = latest?.status === 'running' || workflow.running
  const stopped =
    !running && latest?.status === 'error'
      ? latest.steps.find((s) => s.status === 'error')
      : undefined
  const marks = useMemo(() => {
    const map = new Map<string, RunMark>()
    latest?.steps.forEach((s, i) => map.set(s.nodeId, { status: s.status, order: i + 1 }))
    return map
  }, [latest])

  useEffect(() => {
    if (!selectedId) return
    runListRef.current
      ?.querySelector(`[data-node-id="${CSS.escape(selectedId)}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [selectedId])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
        <Button
          variant="ghost"
          size="icon"
          onClick={() => go({ view: 'workflows' })}
          aria-label="Back to workflows"
        >
          <ArrowLeft />
        </Button>
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="h-8 max-w-xs"
          aria-label="Workflow name"
        />
        <div className="flex items-center gap-2 text-sm">
          <Switch checked={enabled} onCheckedChange={setEnabled} aria-label="Schedule enabled" />
          <span className="text-muted-foreground">Enabled</span>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={!name.trim() || save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending && <Loader2 className="animate-spin" />}
            Save
          </Button>
          {running ? (
            <Button variant="outline" size="sm" onClick={() => cancel.mutate()}>
              <Square className="size-3.5" />
              Stop
            </Button>
          ) : (
            <Button size="sm" disabled={!name.trim() || run.isPending} onClick={() => run.mutate()}>
              {run.isPending ? <Loader2 className="animate-spin" /> : <Play />}
              Run
            </Button>
          )}
          {stopped && (
            <Button
              variant="outline"
              size="sm"
              disabled={!name.trim() || continueRun.isPending}
              onClick={() => continueRun.mutate(stopped.nodeId)}
            >
              {continueRun.isPending && <Loader2 className="animate-spin" />}
              Continue from {stopped.name}
            </Button>
          )}
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <div className="relative min-h-72 flex-1">
          <div className="absolute left-2 top-2 z-10 flex gap-1">
            <Button size="sm" variant="secondary" onClick={() => addNode('agent')}>
              Add agent
            </Button>
            <Button size="sm" variant="secondary" onClick={() => addNode('condition')}>
              Add condition
            </Button>
            <Button size="sm" variant="secondary" onClick={() => addNode('output')}>
              Add output
            </Button>
          </div>
          <div className="absolute inset-0">
            <RunMarks.Provider value={marks}>
              <ReactFlow
                nodes={nodes}
                edges={edges}
                onNodesChange={onNodesChange}
                onBeforeDelete={async ({ nodes: doomed, edges: doomedEdges }) => ({
                  nodes: doomed.filter((n) => n.data.kind !== 'trigger'),
                  edges: doomedEdges
                })}
                onEdgesChange={onEdgesChange}
                onConnect={onConnect}
                isValidConnection={isValidConnection}
                nodeTypes={nodeTypes}
                onSelectionChange={({ nodes: picked, edges: pickedEdges }) => {
                  setSelectedId(picked[0]?.id ?? null)
                  setSelectedEdgeId(picked[0] ? null : (pickedEdges[0]?.id ?? null))
                }}
                onPaneClick={() => {
                  setSelectedId(null)
                  setSelectedEdgeId(null)
                }}
                fitView
                forceColorMode={colorMode}
                proOptions={{ hideAttribution: false }}
                defaultEdgeOptions={{ markerEnd: { type: MarkerType.ArrowClosed } }}
                className="bg-background"
              >
                <Background />
                <Controls />
              </ReactFlow>
            </RunMarks.Provider>
          </div>
        </div>
        <aside className="max-h-80 w-full shrink-0 overflow-y-auto border-t p-3 md:max-h-none md:w-80 md:border-t-0 md:border-l">
          {!selected && !selectedEdgeId && (
            <p className="text-sm text-muted-foreground">
              Click a step to edit it. Click a line to remove that connection. Delete also removes
              the selection. The trigger stays.
            </p>
          )}
          {!selected && selectedEdgeId && (
            <div className="grid gap-2">
              <p className="text-sm">Connection selected.</p>
              <Button variant="outline" size="sm" onClick={removeEdge}>
                <Trash2 />
                Remove connection
              </Button>
            </div>
          )}
          {selected && (
            <div className="grid gap-3">
              <div className="flex items-center justify-between gap-2">
                <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
                  {KIND_LABEL[selected.data.kind]}
                  {selected.data.kind === 'agent' ? ` · ${MODE_LABEL[selected.data.mode]}` : ''}
                </div>
                {selected.data.kind !== 'trigger' && (
                  <Button variant="outline" size="sm" onClick={removeSelected}>
                    <Trash2 />
                    Remove
                  </Button>
                )}
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="step-name">Name</Label>
                <Input
                  id="step-name"
                  value={selected.data.name}
                  onChange={(e) => patchNode({ name: e.target.value })}
                />
              </div>
              {selected.data.kind === 'trigger' && (
                <div className="grid gap-1.5">
                  <Label>When</Label>
                  <Select
                    value={customCron ? '__custom' : (selected.data.schedule ?? '__manual')}
                    onValueChange={(v) => {
                      if (v === '__custom') {
                        setCustomFor(selected.id)
                        patchNode({ trigger: 'schedule', schedule: selected.data.schedule })
                      } else if (v === '__manual') {
                        setCustomFor(null)
                        patchNode({ trigger: 'manual', schedule: null })
                      } else {
                        setCustomFor(null)
                        patchNode({ trigger: 'schedule', schedule: v })
                      }
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {SCHEDULE_PRESETS.map((p) => (
                        <SelectItem key={p.value || 'manual'} value={p.value || '__manual'}>
                          {p.label}
                        </SelectItem>
                      ))}
                      <SelectItem value="__custom">Custom cron…</SelectItem>
                    </SelectContent>
                  </Select>
                  {customCron && (
                    <Input
                      value={selected.data.schedule ?? ''}
                      onChange={(e) =>
                        patchNode({ trigger: 'schedule', schedule: e.target.value || null })
                      }
                      placeholder="*/20 * * * *"
                      className="font-mono"
                    />
                  )}
                  <p className="text-xs text-muted-foreground">
                    The schedule runs only while this switch is on. Run still works when it is off.
                  </p>
                </div>
              )}
              {selected.data.kind === 'agent' && (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="use-previous">Use previous result</Label>
                    <Switch
                      id="use-previous"
                      checked={selected.data.usePrevious !== false}
                      onCheckedChange={(usePrevious) => patchNode({ usePrevious })}
                      aria-label="Use previous result"
                    />
                  </div>
                  <div className="grid gap-1.5">
                    <Label htmlFor="step-prompt">Prompt</Label>
                    <Textarea
                      id="step-prompt"
                      rows={5}
                      value={selected.data.prompt}
                      onChange={(e) => patchNode({ prompt: e.target.value })}
                    />
                    <p className="text-xs text-muted-foreground">
                      {selected.data.usePrevious === false
                        ? 'This step ignores the connected reply. {{Name}} still reads an earlier step by name.'
                        : 'A connected step sends its reply here. Use {{input}} to place it, or {{Name}} for an earlier step.'}
                    </p>
                  </div>
                  <div className="grid gap-1.5">
                    <Label>Mode</Label>
                    <Select
                      value={selected.data.mode}
                      onValueChange={(v) => patchNode({ mode: v as ChatMode })}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="chat">Chat (answer only)</SelectItem>
                        <SelectItem value="agent">Agent (can use tools)</SelectItem>
                        <SelectItem value="council">Council (several models)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="grid gap-1.5">
                    <Label>Project</Label>
                    <Select
                      value={selected.data.projectId ?? 'none'}
                      onValueChange={(v) => patchNode({ projectId: v === 'none' ? null : v })}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">No project</SelectItem>
                        {(projects.data ?? []).map((p) => (
                          <SelectItem key={p.id} value={p.id}>
                            {p.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="grid gap-1.5">
                    <Label>Provider</Label>
                    <div className="rounded-md border">
                      <TargetPicker
                        value={selected.data.target}
                        onChange={(target) => patchNode({ target })}
                        compact
                      />
                    </div>
                  </div>
                  {selected.data.mode === 'agent' && (
                    <p className="text-xs text-muted-foreground">
                      Steps that change files or run code wait for your approval unless auto-approve
                      is on.
                    </p>
                  )}
                </>
              )}
              {selected.data.kind === 'condition' && (
                <>
                  <div className="grid gap-1.5">
                    <Label>Check</Label>
                    <Select
                      value={selected.data.op}
                      onValueChange={(v) => patchNode({ op: v as WorkflowConditionOp })}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="contains">Contains</SelectItem>
                        <SelectItem value="equals">Equals</SelectItem>
                        <SelectItem value="nonempty">Is not empty</SelectItem>
                        <SelectItem value="regex">Matches regex</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  {selected.data.op !== 'nonempty' && (
                    <div className="grid gap-1.5">
                      <Label htmlFor="step-value">Value</Label>
                      <Input
                        id="step-value"
                        value={selected.data.value}
                        onChange={(e) => patchNode({ value: e.target.value })}
                        className={selected.data.op === 'regex' ? 'font-mono' : undefined}
                      />
                    </div>
                  )}
                  <p className="text-xs text-muted-foreground">
                    Connect the top handle to the yes step and the bottom handle to the no step. The
                    text keeps going either way.
                  </p>
                </>
              )}
              {selected.data.kind === 'output' && (
                <p className="text-xs text-muted-foreground">
                  Saves the text from the previous step into the run.
                </p>
              )}
            </div>
          )}
          <div className="mt-6 border-t pt-3">
            <h2 className="mb-2 text-sm font-medium">Latest run</h2>
            <p className="mb-2 text-xs text-muted-foreground">
              Numbers on the canvas are the run order. Green finished. Red is where it stopped.
            </p>
            {!latest && <p className="text-sm text-muted-foreground">No runs yet.</p>}
            {latest && (
              <div ref={runListRef} className="space-y-2">
                <p className="text-xs text-muted-foreground">
                  {latest.status === 'running'
                    ? 'Running'
                    : latest.status === 'success'
                      ? 'Finished'
                      : 'Failed'}
                </p>
                {latest.error && <p className="text-sm text-destructive">{latest.error}</p>}
                {latest.steps.map((s) => {
                  const open = s.nodeId === selectedId
                  return (
                    <button
                      key={s.nodeId}
                      type="button"
                      data-node-id={s.nodeId}
                      aria-pressed={open}
                      onClick={() => selectNode(s.nodeId)}
                      className={cn(
                        'w-full rounded-md border p-2 text-left',
                        open && 'ring-2 ring-primary'
                      )}
                    >
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium">{s.name}</span>
                        <span className="text-muted-foreground">{s.status}</span>
                      </div>
                      {s.error && <p className="mt-1 text-xs text-destructive">{s.error}</p>}
                      {s.output && (
                        <p
                          className={cn(
                            'mt-1 whitespace-pre-wrap text-xs text-muted-foreground',
                            !open && 'line-clamp-4'
                          )}
                        >
                          {s.output}
                        </p>
                      )}
                    </button>
                  )
                })}
                {latest.output && (
                  <div className="pt-1">
                    <Markdown text={latest.output} />
                  </div>
                )}
              </div>
            )}
            <p className="mt-3 text-xs text-muted-foreground">
              Saved schedule: {scheduleLabel(workflow.enabled ? cronOf(workflow) : null)}. Save to
              update it.
            </p>
          </div>
        </aside>
      </div>
    </div>
  )
}

function cronOf(w: Workflow): string | null {
  const trigger = w.graph.nodes.find((n) => n.kind === 'trigger')
  if (!trigger || trigger.kind !== 'trigger' || trigger.trigger !== 'schedule') return null
  return trigger.schedule
}

export function WorkflowEditor({ id }: { id: string }): React.JSX.Element {
  const workflow = useWorkflow(id)
  const { go } = useNav()
  if (workflow.isLoading)
    return <div className="p-6 text-sm text-muted-foreground">Loading workflow…</div>
  if (workflow.isError || !workflow.data) {
    return (
      <div className="p-6">
        <p className="text-sm text-destructive">
          Could not load this workflow{workflow.error ? `: ${workflow.error.message}` : ''}.
        </p>
        <Button className="mt-3" variant="outline" onClick={() => go({ view: 'workflows' })}>
          Back
        </Button>
      </div>
    )
  }
  return <WorkflowCanvas key={workflow.data.id} workflow={workflow.data} />
}
