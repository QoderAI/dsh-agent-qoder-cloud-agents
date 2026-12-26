import { apply as applyModelPicker } from './model-picker.ts'
import { isCloudWorkspacePreset, isQoderPreset } from './preset-routing.ts'

const dock = 'conversation.composer.dock'
const inputLeft = 'conversation.input.left'
const headerUtilities = 'conversation.session.header.utilities'
const stat = 'qoder-cloud-agents-credits'
const handoffSlotId = 'qoder-cloud-agents-handoff'
const handoffHeaderSlotId = 'qoder-cloud-agents-handoff-header'

interface HandoffView {
  readonly mode: 'local' | 'cloud' | 'cloud-workspace'
  readonly remoteSessionId: string | null
  readonly cloudEnvironmentId: string | null
  readonly cloudWorkspaceDir: string | null
  readonly workspaceKey?: string | null
  readonly storageId?: string | null
  readonly storagePrefix?: string | null
  readonly syncEpoch?: number | null
  readonly conflictCount?: number | null
  readonly fileCount: number | null
  readonly updatedAt: string | null
}

interface InputSlice {
  readonly draft: string
  readonly phase: string
}

interface DockProps {
  useProjection(key: 'agentPreset'): string | null | undefined
  useProjection(key: 'qoderCloudAgentsCredits'): number | null | undefined
  useProjection(key: 'qoderCloudAgentsHandoff'): HandoffView | null | undefined
  useInput?: <T>(selector: (state: InputSlice) => T) => T
  useConversation?: <T>(selector: (state: { readonly status?: string }) => T) => T
  inputActions?: {
    setDraft(text: string): void
    submit(): void
  }
}

interface Slots {
  inject(name: string, start: () => () => void): void
  register(options: { name: string; id: string; order: number }, component: (props: DockProps) => unknown): () => void
}

// Use the host's React instance and session-scoped hooks, including on session switches.
type LoadReact = (id: 'react') => {
  createElement(tag: string, props: Record<string, unknown> | null, ...children: unknown[]): unknown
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

  function HandoffControls(props: DockProps) {
    const preset = props.useProjection('agentPreset')
    const handoff = props.useProjection('qoderCloudAgentsHandoff')
    const inputSlice = props.useInput ? props.useInput(s => ({ draft: s.draft, phase: s.phase })) : { draft: '', phase: 'plain' }
    const agentStatus = props.useConversation ? props.useConversation(s => s.status ?? 'idle') : 'idle'

    const inCloudWorkspace = isCloudWorkspacePreset(preset) || handoff?.mode === 'cloud-workspace'
    if ((!inCloudWorkspace && preset !== 'qoder-local' && handoff?.mode !== 'cloud') || !props.inputActions) {
      return null
    }

    const busy = inputSlice.phase !== 'plain' || agentStatus === 'running'
    const mode = inCloudWorkspace ? 'cloud-workspace' : (handoff?.mode ?? 'local')
    const actions = props.inputActions

    const dispatchLine = (line: string) => {
      if (busy) return
      actions.setDraft(line)
      setTimeout(() => { actions.submit() }, 0)
    }

    const triggerHandoff = (subcommand: 'cloud' | 'local' | 'sync', forwardDraft: boolean) => {
      const currentDraft = forwardDraft ? inputSlice.draft.trim() : ''
      const line = currentDraft && !currentDraft.startsWith('/')
        ? `/handoff ${subcommand} ${currentDraft}`
        : `/handoff ${subcommand}`
      dispatchLine(line)
    }

    const baseButtonStyle: Record<string, unknown> = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 5,
      height: 28,
      padding: '0 10px',
      borderRadius: 999,
      border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.32))',
      background: 'var(--dsw-alias-bg-elevated, transparent)',
      cursor: busy ? 'not-allowed' : 'pointer',
      opacity: busy ? 0.5 : 1,
      fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 0.5px)',
      lineHeight: '20px',
      whiteSpace: 'nowrap',
      transition: 'opacity 120ms ease',
    }

    if (mode === 'cloud-workspace') {
      const filesSuffix = handoff?.fileCount != null ? ` · ${handoff.fileCount} 文件` : ''
      const conflicts = handoff?.conflictCount ?? 0
      const wsTitle = [
        `云同步工作区 (/mnt/buckets/workspace)`,
        handoff?.storagePrefix ? `前缀: ${handoff.storagePrefix}` : '',
        handoff?.storageId ? `存储池: ${handoff.storageId}` : '',
        handoff?.syncEpoch != null ? `epoch #${handoff.syncEpoch}` : '',
      ].filter(Boolean).join(' · ')

      const badge = h('span', {
        'data-handoff-mode': 'cloud-workspace',
        title: wsTitle,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          padding: '1px 9px',
          borderRadius: 999,
          background: 'rgba(37, 99, 235, 0.12)',
          color: '#1D4ED8',
          fontWeight: 600,
          fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
          lineHeight: 'calc(18px + var(--dsh-content-font-delta-secondary, 0px))',
          whiteSpace: 'nowrap',
        },
      }, `☁️ 云同步工作区${filesSuffix}${conflicts > 0 ? ` · ⚠️ ${conflicts} 冲突` : ''}`)

      const syncBtn = h('button', {
        type: 'button',
        'data-workspace-action': 'sync',
        disabled: busy,
        title: '免唤醒沙箱立即双向增量同步本机目录 ⇄ 云端 Agentic Storage（/workspace sync）',
        onClick: () => dispatchLine('/workspace sync'),
        style: { ...baseButtonStyle, color: '#1D4ED8', borderColor: 'rgba(37, 99, 235, 0.35)' },
      }, '🔄 同步文件')

      const statusBtn = h('button', {
        type: 'button',
        'data-workspace-action': 'status',
        disabled: busy,
        title: '查看当前云工作区绑定、同步基线与多会话写锁状态（/workspace status）',
        onClick: () => dispatchLine('/workspace status'),
        style: { ...baseButtonStyle, color: 'var(--dsw-alias-label-secondary)' },
      }, '📊 状态')

      return h('span', {
        'data-composer-stat': handoffSlotId,
        style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, padding: '0 4px' },
      }, badge, syncBtn, statusBtn)
    }

    if (mode === 'cloud') {
      const remoteLabel = handoff?.remoteSessionId ? ` (${handoff.remoteSessionId.slice(0, 12)}…)` : ''
      const badge = h('span', {
        'data-handoff-mode': 'cloud',
        title: `云端沙箱托管中 ${handoff?.remoteSessionId ?? ''} · 现在合盖不影响云端执行`,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          padding: '1px 8px',
          borderRadius: 999,
          background: 'rgba(15, 118, 110, 0.12)',
          color: '#0F766E',
          fontWeight: 600,
          fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
          lineHeight: 'calc(18px + var(--dsh-content-font-delta-secondary, 0px))',
          whiteSpace: 'nowrap',
        },
      }, `☁️ 云端托管中${remoteLabel}`)

      const syncBtn = h('button', {
        type: 'button',
        'data-handoff-action': 'sync',
        disabled: busy,
        title: '拉取电脑合盖/离线期间云端沙箱产生的最新回复与工具执行进度（/handoff sync）',
        onClick: () => triggerHandoff('sync', false),
        style: { ...baseButtonStyle, color: 'var(--dsw-alias-label-secondary)' },
      }, '🔄 同步进度')

      const backBtn = h('button', {
        type: 'button',
        'data-handoff-action': 'local',
        disabled: busy,
        title: '将云端沙箱修改的文件合并拉回本机工作区，并切回本机直接执行（/handoff local）',
        onClick: () => triggerHandoff('local', true),
        style: {
          ...baseButtonStyle,
          borderColor: 'rgba(15, 118, 110, 0.45)',
          color: '#0F766E',
          fontWeight: 600,
        },
      }, '💻 拉回本地')

      return h('span', {
        'data-composer-stat': handoffSlotId,
        style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, padding: '0 4px' },
      }, badge, syncBtn, backBtn)
    }

    return h('button', {
      type: 'button',
      'data-composer-stat': handoffSlotId,
      'data-handoff-mode': 'local',
      'data-handoff-action': 'cloud',
      disabled: busy,
      title: '打包本机工作区（含未提交改动）转至 Qoder 云端沙箱继续执行，合上电脑盖子也不中断（/handoff cloud）',
      onClick: () => triggerHandoff('cloud', true),
      style: {
        ...baseButtonStyle,
        borderColor: 'rgba(194, 65, 12, 0.38)',
        background: 'rgba(255, 247, 237, 0.65)',
        color: '#C2410C',
        fontWeight: 600,
      },
    }, '☁️ 转云端继续')
  }

  return {
    inject: ['sessions', 'modelDirectories', 'slots'],
    apply(ctx: Parameters<typeof applyModelPicker>[0] & { slots: Slots }) {
      applyModelPicker(ctx)
      ctx.slots.inject(dock, () => ctx.slots.register({
        name: dock, id: stat, order: 2,
      }, Credits))
      ctx.slots.inject(inputLeft, () => ctx.slots.register({
        name: inputLeft, id: handoffSlotId, order: 10,
      }, HandoffControls))
      ctx.slots.inject(headerUtilities, () => ctx.slots.register({
        name: headerUtilities, id: handoffHeaderSlotId, order: 1,
      }, HandoffControls))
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
