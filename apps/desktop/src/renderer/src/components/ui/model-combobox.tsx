import { useMemo, useRef, useState } from 'react'
import { AUTO_MODEL } from '@core/types'
import { CheckIcon, ChevronDownIcon } from 'lucide-react'
import { Popover } from 'radix-ui'
import { cn } from '@/lib/utils'

export interface ModelChoice {
  id: string
  name: string
}

/** Searchable model list. An empty `value` means the provider's own default. */
export function ModelCombobox({
  models,
  value,
  onChange,
  allowEmpty = false,
  allowAuto = false,
  emptyLabel = 'Default model',
  placeholder = 'Select a model',
  loading = false,
  disabled = false,
  className,
  size = 'default',
  'aria-label': ariaLabel = 'Model'
}: {
  models: ModelChoice[]
  value: string
  onChange: (id: string) => void
  allowEmpty?: boolean
  /** API model pickers only. Selects every usable model from that provider's server. */
  allowAuto?: boolean
  emptyLabel?: string
  placeholder?: string
  loading?: boolean
  disabled?: boolean
  className?: string
  size?: 'sm' | 'default'
  'aria-label'?: string
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const searchRef = useRef<HTMLInputElement>(null)

  const options = useMemo(() => {
    const list = models.map((m) => ({ id: m.id, name: m.name || m.id }))
    if (value && value !== AUTO_MODEL && !list.some((m) => m.id === value)) list.unshift({ id: value, name: value })
    return list
  }, [models, value])

  const q = query.trim().toLowerCase()
  const matches = (id: string, name: string): boolean => !q || id.toLowerCase().includes(q) || name.toLowerCase().includes(q)
  const visible = options.filter((m) => matches(m.id, m.name))
  const showAuto = allowAuto && matches(AUTO_MODEL, 'Auto')
  const showEmpty = allowEmpty && matches('default', emptyLabel)
  const selected = options.find((m) => m.id === value)
  const label = value === AUTO_MODEL ? 'Auto' : value ? (selected?.name ?? value) : ''

  const pick = (id: string): void => {
    onChange(id)
    setOpen(false)
  }

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        if (!next) setQuery('')
      }}
    >
      <Popover.Trigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={ariaLabel}
          className={cn(
            'flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30 dark:hover:bg-input/50',
            size === 'sm' && 'h-8',
            className
          )}
        >
          <span className={cn('truncate', !label && 'text-muted-foreground')}>{label || (loading ? 'Loading models…' : placeholder)}</span>
          <ChevronDownIcon className="size-4 shrink-0 opacity-50" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={4}
          className="z-50 w-72 min-w-[var(--radix-popover-trigger-width)] rounded-md border bg-popover p-1 text-popover-foreground shadow-md outline-none"
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            searchRef.current?.focus()
          }}
        >
          <input
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search models"
            aria-label="Search models"
            className="mb-1 h-8 w-full rounded-sm border border-input bg-transparent px-2 text-sm outline-none placeholder:text-muted-foreground focus-visible:border-ring"
          />
          <div role="listbox" aria-label={ariaLabel} className="max-h-64 overflow-y-auto">
            {loading && !options.length && <p className="px-2 py-1.5 text-sm text-muted-foreground">Loading models…</p>}
            {showAuto && (
              <Option selected={value === AUTO_MODEL} onPick={() => pick(AUTO_MODEL)}>
                Auto
              </Option>
            )}
            {showEmpty && (
              <Option selected={!value} onPick={() => pick('')}>
                {emptyLabel}
              </Option>
            )}
            {visible.map((m) => (
              <Option key={m.id} selected={m.id === value} onPick={() => pick(m.id)}>
                <span className="truncate">{m.name}</span>
                {m.name !== m.id && <span className="truncate text-xs text-muted-foreground">{m.id}</span>}
              </Option>
            ))}
            {!loading && !showAuto && !showEmpty && !visible.length && <p className="px-2 py-1.5 text-sm text-muted-foreground">No matching models</p>}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}

function Option({ selected, onPick, children }: { selected: boolean; onPick: () => void; children: React.ReactNode }): React.JSX.Element {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={onPick}
      className="flex w-full min-w-0 flex-col items-start gap-0.5 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground"
    >
      <span className="flex w-full min-w-0 items-center gap-2">
        <CheckIcon className={cn('size-4 shrink-0', selected ? 'opacity-100' : 'opacity-0')} />
        <span className="flex min-w-0 flex-1 flex-col">{children}</span>
      </span>
    </button>
  )
}
