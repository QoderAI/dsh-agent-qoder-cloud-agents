import { apply as applyModelPicker } from './model-picker.ts'
import { isQoderPreset } from './preset-routing.ts'

const dock = 'conversation.composer.dock'
const stat = 'qoder-cloud-agents-credits'

interface DockProps {
  useProjection(key: 'agentPreset'): string | null | undefined
  useProjection(key: 'qoderCloudAgentsCredits'): number | null | undefined
}

interface Slots {
  inject(name: string, start: () => () => void): void
  register(options: { name: string; id: string; order: number }, component: (props: DockProps) => unknown): () => void
}

// Use the host's React instance and session-scoped hooks, including on session switches.
type LoadReact = (id: 'react') => {
  createElement(tag: string, props: Record<string, unknown>, ...children: unknown[]): unknown
}

function factory(require: LoadReact) {
  const { createElement: h } = require('react')
  function Credits({ useProjection }: DockProps) {
    const preset = useProjection('agentPreset')
    const total = useProjection('qoderCloudAgentsCredits')
    if (!preset || !isQoderPreset(preset) || total == null) return null
    const label = `${total} Credits`
    const icon = h('svg', {
      'aria-hidden': true, width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.4, style: { flex: 'none' },
    },
    h('ellipse', { cx: 10, cy: 5, rx: 7, ry: 3 }),
    h('path', { d: 'M3 5v10a7 3 0 0 0 14 0V5M3 10a7 3 0 0 0 14 0' }))
    const text = h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label)
    return h('span', {
      'data-composer-stat': stat,
      title: `Qoder Cloud Agents · ${label}`,
      style: {
        display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, padding: '1px 8px',
        color: 'var(--dsw-alias-label-tertiary)', fontVariantNumeric: 'tabular-nums',
        fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
        lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
      },
    }, icon, text)
  }

  return {
    inject: ['sessions', 'modelDirectories', 'slots'],
    apply(ctx: Parameters<typeof applyModelPicker>[0] & { slots: Slots }) {
      applyModelPicker(ctx)
      ctx.slots.inject(dock, () => ctx.slots.register({
        name: dock, id: stat, order: 2,
      }, Credits))
    },
  }
}

const browser = globalThis as typeof globalThis & {
  __ModuleLoader__: { load(entry: { id: string; factory: typeof factory }): void }
}
browser.__ModuleLoader__.load({
  id: '@qoder-ai/dsh-agent-qoder-cloud-agents',
  factory,
})
