import type { z as ZodNamespace } from 'zod'
import {
  createQoderCloudWorkspacesRemoteInfo,
  type BoundCloudWorkspacesResult,
  type CloudWorkspaceCatalogEntry,
  type CloudWorkspaceCatalogResult,
  type OpenCloudWorkspaceInput,
  type OpenCloudWorkspaceResult,
} from './cloud-workspace-remote-spec.ts'
import { CLOUD_WORKSPACE_PRESET_ID } from './constants.ts'
import { apply as applyModelPicker } from './model-picker.ts'
import { isCloudWorkspacePreset, isQoderPreset } from './preset-routing.ts'

const dock = 'conversation.composer.dock'
const inputLeft = 'conversation.input.left'
const headerUtilities = 'conversation.session.header.utilities'
const heroOptions = 'conversation.hero.options'
const sidebarFooterAction = 'sidebar.footer.action'
const stat = 'qoder-cloud-agents-credits'
const handoffSlotId = 'qoder-cloud-agents-handoff'
const handoffHeaderSlotId = 'qoder-cloud-agents-handoff-header'
const cloudWorkspaceHeroSlotId = 'qoder-cloud-agents-cloud-workspaces-hero'
const cloudWorkspaceSidebarSlotId = 'qoder-cloud-agents-cloud-workspaces-sidebar'
const cloudWorkspaceIconStyleId = 'qoder-cloud-workspace-icons'

const CLOUD_WORKSPACE_ICON_DATA_URI =
  `url("data:image/svg+xml,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none"><path d="M4.55 12.25h6.95a2.75 2.75 0 0 0 .32-5.48A3.85 3.85 0 0 0 4.35 5.6a3.35 3.35 0 0 0 .2 6.65Z" stroke="black" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  )}")`

export function buildCloudWorkspaceIconCss(workspaceIds: Iterable<string>): string {
  const ids = [...new Set(workspaceIds)].filter(Boolean)
  const rules: string[] = [
    `:root { --qoder-cloud-ws-icon: ${CLOUD_WORKSPACE_ICON_DATA_URI}; }`,
    `div:has(> div [data-qoder-cloud-workspace-hero="true"][data-current-workspace-cloud="true"]) > button[aria-haspopup="menu"]:first-child > svg:first-child { display: none !important; }`,
    `div:has(> div [data-qoder-cloud-workspace-hero="true"][data-current-workspace-cloud="true"]) > button[aria-haspopup="menu"]:first-child::before { content: ""; flex: none; display: inline-block; width: 16px; height: 16px; background-color: #0D9488; -webkit-mask: var(--qoder-cloud-ws-icon) no-repeat center / 16px 16px; mask: var(--qoder-cloud-ws-icon) no-repeat center / 16px 16px; }`,
  ]
  if (ids.length > 0) {
    const hideFolderSelectors = ids
      .map(id => `[data-row-key="workspace:${id.replace(/["\\]/g, '\\$&')}"] > span:first-child > svg`)
      .join(',\n')
    const cloudPseudoSelectors = ids
      .map(id => `[data-row-key="workspace:${id.replace(/["\\]/g, '\\$&')}"] > span:first-child::before`)
      .join(',\n')
    rules.push(`${hideFolderSelectors} { display: none !important; }`)
    rules.push(
      `${cloudPseudoSelectors} { content: ""; flex: none; display: inline-block; width: 16px; height: 16px; background-color: #0D9488; -webkit-mask: var(--qoder-cloud-ws-icon) no-repeat center / 16px 16px; mask: var(--qoder-cloud-ws-icon) no-repeat center / 16px 16px; }`,
    )
  }
  return rules.join('\n')
}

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

interface SidebarActionProps {
  readonly wide?: boolean
}

interface Slots {
  inject(name: string, start: () => () => void): void
  register<P = DockProps>(
    options: { name: string; id: string; order: number },
    component: (props: P) => unknown,
  ): () => void
}

type RemoteEnvelope<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly message?: string; readonly code?: string } }
  | T

interface MountedCloudWorkspacesApi {
  boundWorkspaces?(signal?: AbortSignal): Promise<RemoteEnvelope<BoundCloudWorkspacesResult>>
  list(signal?: AbortSignal): Promise<RemoteEnvelope<CloudWorkspaceCatalogResult>>
  openOrCreate(
    input: OpenCloudWorkspaceInput,
    signal?: AbortSignal,
  ): Promise<RemoteEnvelope<OpenCloudWorkspaceResult>>
}

interface ClientAgentPresetsApi {
  select(sessionId: string, agentPreset: string): Promise<unknown>
}

interface ClientRemoteCarrier {
  $mount(contribution: unknown): Promise<() => Promise<void>>
  qoderCloudWorkspaces?: MountedCloudWorkspacesApi
  agentPresets?: ClientAgentPresetsApi
}

interface UiWorkspaceServiceLike {
  openSession?(sessionId: string): void
  openWorkspace(
    workspaceId: string,
    beforeOpen?: (sessionId: string) => void,
    options?: { readonly agentPreset?: string },
  ): Promise<void>
}

interface WorkspaceListItemSnapshot {
  readonly workspaceId: string
  readonly path?: string
  readonly sessionIds?: readonly string[]
}

interface WorkspacesListStoreLike {
  getSnapshot?(): {
    readonly items?: readonly WorkspaceListItemSnapshot[]
    readonly archivedSessionIds?: readonly string[]
  }
  subscribe?(cb: () => void): () => void
}

interface SessionRowSnapshot {
  readonly id?: string
  readonly cwd?: string
  readonly blank?: boolean
  readonly updatedAt?: number
  readonly retainedBy?: { readonly mainView?: number }
}

type OpenExistingWorkspaceMode = 'auto' | 'new-session'

interface ReactRuntime {
  createElement(tag: unknown, props: Record<string, unknown> | null, ...children: unknown[]): unknown
  useState?: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void]
  useEffect?: (effect: () => void | (() => void), deps?: readonly unknown[]) => void
}

interface ReactDomRuntime {
  createPortal?: (children: unknown, container: unknown) => unknown
}

// Use the host's React instance and session-scoped hooks, including on session switches.
type BrowserRequire = (id: string) => unknown

function unwrapRemoteEnvelope<T>(raw: RemoteEnvelope<T>): T {
  if (typeof raw === 'object' && raw !== null && 'ok' in raw && typeof (raw as { ok: unknown }).ok === 'boolean') {
    const env = raw as
      | { readonly ok: true; readonly value: T }
      | { readonly ok: false; readonly error?: { readonly message?: string; readonly code?: string } }
    if (env.ok) return env.value
    throw new Error(env.error?.message || env.error?.code || '请求云端工作区服务失败')
  }
  return raw as T
}

function factory(require: BrowserRequire) {
  const react = require('react') as ReactRuntime
  const { createElement: h } = react
  let reactDom: ReactDomRuntime | undefined
  try {
    reactDom = require('react-dom') as ReactDomRuntime
  } catch {
    reactDom = undefined
  }
  let zodModule: { z: typeof ZodNamespace } | undefined
  try {
    zodModule = require('zod') as { z: typeof ZodNamespace }
  } catch {
    zodModule = undefined
  }

  let getCloudWorkspacesApi: (() => MountedCloudWorkspacesApi | undefined) = () => undefined
  let getAgentPresetsApi: (() => ClientAgentPresetsApi | undefined) = () => undefined
  let getUiWorkspace: (() => UiWorkspaceServiceLike | undefined) = () => undefined
  let getWorkspacesListStore: (() => WorkspacesListStoreLike | undefined) = () => undefined
  let getSessionsByIdSnapshot: (() => Record<string, SessionRowSnapshot> | undefined) = () => undefined
  let getMainViewSessionInfo: (
    () => { readonly id: string; readonly cwd?: string; readonly blank?: boolean } | undefined
  ) = () => undefined

  const boundWorkspaceIds = new Set<string>()
  const boundLocalPaths = new Set<string>()
  const autoPromotedBlankSessions = new Set<string>()
  const boundListeners = new Set<() => void>()
  let boundVersion = 0

  const syncIconStylesheet = () => {
    const doc = (
      globalThis as {
        document?: {
          head?: { appendChild(node: unknown): void }
          getElementById?(id: string): { textContent: string | null; remove?(): void } | null
          createElement?(tag: string): { id: string; textContent: string | null; setAttribute?(k: string, v: string): void }
        }
      }
    ).document
    if (!doc?.head || !doc.createElement || !doc.getElementById) return
    let styleEl = doc.getElementById(cloudWorkspaceIconStyleId)
    if (!styleEl) {
      const created = doc.createElement('style')
      created.id = cloudWorkspaceIconStyleId
      created.setAttribute?.('data-qoder-cloud-workspace-icons', 'true')
      doc.head.appendChild(created)
      styleEl = created
    }
    styleEl.textContent = buildCloudWorkspaceIconCss(boundWorkspaceIds)
  }

  const recordBoundWorkspaces = (ids: Iterable<string>, paths: Iterable<string>) => {
    let changed = false
    for (const id of ids) {
      if (id && !boundWorkspaceIds.has(id)) {
        boundWorkspaceIds.add(id)
        changed = true
      }
    }
    for (const p of paths) {
      if (p && !boundLocalPaths.has(p)) {
        boundLocalPaths.add(p)
        changed = true
      }
    }
    if (changed) {
      boundVersion++
      syncIconStylesheet()
      for (const listener of [...boundListeners]) listener()
    } else {
      syncIconStylesheet()
    }
  }

  const replaceBoundWorkspaces = (result: BoundCloudWorkspacesResult) => {
    const nextIds = new Set(result.workspaceIds.filter(Boolean))
    const nextPaths = new Set(result.localPaths.filter(Boolean))
    let changed =
      nextIds.size !== boundWorkspaceIds.size || nextPaths.size !== boundLocalPaths.size
    if (!changed) {
      for (const id of nextIds) if (!boundWorkspaceIds.has(id)) changed = true
      for (const p of nextPaths) if (!boundLocalPaths.has(p)) changed = true
    }
    boundWorkspaceIds.clear()
    for (const id of nextIds) boundWorkspaceIds.add(id)
    boundLocalPaths.clear()
    for (const p of nextPaths) boundLocalPaths.add(p)
    syncIconStylesheet()
    if (changed) {
      boundVersion++
      for (const listener of [...boundListeners]) listener()
    }
  }

  const refreshBoundWorkspaces = async () => {
    const api = getCloudWorkspacesApi()
    if (!api || typeof api.boundWorkspaces !== 'function') return
    try {
      const res = unwrapRemoteEnvelope(await api.boundWorkspaces())
      replaceBoundWorkspaces(res)
    } catch {
      // Best-effort icon sync; never disrupt active UI interactions.
    }
  }

  const useBoundCloudWorkspaceVersion = () => {
    if (!react.useState || !react.useEffect) return boundVersion
    const [ver, setVer] = react.useState(boundVersion)
    react.useEffect(() => {
      const notify = () => setVer(boundVersion)
      boundListeners.add(notify)
      return () => {
        boundListeners.delete(notify)
      }
    }, [])
    return ver
  }

  const isCurrentSessionBoundCloud = (): boolean => {
    const info = getMainViewSessionInfo()
    return Boolean(info?.cwd && boundLocalPaths.has(info.cwd))
  }

  const maybeAutoPromoteBlankCloudWorkspacePreset = (currentPreset: string | null | undefined) => {
    if (isCloudWorkspacePreset(currentPreset ?? undefined)) return
    const info = getMainViewSessionInfo()
    if (!info || info.blank !== true || !info.cwd || !boundLocalPaths.has(info.cwd)) return
    if (currentPreset && currentPreset !== 'qoder-local') return
    if (autoPromotedBlankSessions.has(info.id)) return
    const presetsApi = getAgentPresetsApi()
    if (!presetsApi || typeof presetsApi.select !== 'function') return
    autoPromotedBlankSessions.add(info.id)
    void presetsApi.select(info.id, CLOUD_WORKSPACE_PRESET_ID).catch(() => {
      autoPromotedBlankSessions.delete(info.id)
    })
  }

  function Credits({ useProjection }: DockProps) {
    const preset = useProjection('agentPreset')
    const total = useProjection('qoderCloudAgentsCredits')
    if (!preset || !isQoderPreset(preset) || total == null) return null
    const label = `${total} Credits`
    const icon = h(
      'svg',
      {
        'aria-hidden': true,
        width: 14,
        height: 14,
        viewBox: '0 0 20 20',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        style: { flex: 'none' },
      },
      h('ellipse', { cx: 10, cy: 5, rx: 7, ry: 3 }),
      h('path', { d: 'M3 5v10a7 3 0 0 0 14 0V5M3 10a7 3 0 0 0 14 0' }),
    )
    const text = h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label)
    return h(
      'span',
      {
        'data-composer-stat': stat,
        title: `Qoder Cloud Agents · ${label}`,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          minWidth: 0,
          padding: '1px 8px',
          color: 'var(--dsw-alias-label-tertiary)',
          fontVariantNumeric: 'tabular-nums',
          fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
          lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
        },
      },
      icon,
      text,
    )
  }

  function HandoffControls(props: DockProps) {
    useBoundCloudWorkspaceVersion()
    const preset = props.useProjection('agentPreset')
    const handoff = props.useProjection('qoderCloudAgentsHandoff')
    const inputSlice = props.useInput ? props.useInput(s => ({ draft: s.draft, phase: s.phase })) : { draft: '', phase: 'plain' }
    const agentStatus = props.useConversation ? props.useConversation(s => s.status ?? 'idle') : 'idle'

    const inCloudWorkspace =
      isCloudWorkspacePreset(preset) ||
      handoff?.mode === 'cloud-workspace' ||
      isCurrentSessionBoundCloud()
    if ((!inCloudWorkspace && preset !== 'qoder-local' && handoff?.mode !== 'cloud') || !props.inputActions) {
      return null
    }

    const busy = inputSlice.phase !== 'plain' || agentStatus === 'running'
    const mode = inCloudWorkspace ? 'cloud-workspace' : (handoff?.mode ?? 'local')
    const actions = props.inputActions

    const dispatchLine = (line: string) => {
      if (busy) return
      actions.setDraft(line)
      setTimeout(() => {
        actions.submit()
      }, 0)
    }

    const triggerHandoff = (subcommand: 'cloud' | 'local' | 'sync', forwardDraft: boolean) => {
      const currentDraft = forwardDraft ? inputSlice.draft.trim() : ''
      const line =
        currentDraft && !currentDraft.startsWith('/')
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
      userSelect: 'none',
    }

    if (mode === 'cloud-workspace') {
      const conflicts = handoff?.conflictCount ?? 0
      const hasConflicts = conflicts > 0
      const filesSuffix = handoff?.fileCount != null ? ` · ${handoff.fileCount} 文件` : ''
      const conflictSuffix = hasConflicts ? ` · ⚠️ ${conflicts} 冲突` : ''
      const badge = h(
        'span',
        {
          'data-handoff-mode': 'cloud-workspace',
          title: `Qoder 云同步工作区（Agentic Storage: ${handoff?.storageId ?? '待绑定'} → ${handoff?.storagePrefix ?? '/mnt/buckets/workspace'}${
            handoff?.syncEpoch != null ? ` · epoch #${handoff.syncEpoch}` : ''
          }）`,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            height: 26,
            padding: '0 9px',
            borderRadius: 999,
            background: hasConflicts ? 'rgba(245, 158, 11, 0.16)' : 'rgba(13, 148, 136, 0.13)',
            color: hasConflicts ? '#B45309' : '#0F766E',
            fontWeight: 600,
            fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
            whiteSpace: 'nowrap',
          },
        },
        `☁️ 云同步工作区${filesSuffix}${conflictSuffix}`,
      )

      const syncBtn = h(
        'button',
        {
          type: 'button',
          'data-workspace-action': 'sync',
          disabled: busy,
          title: '免唤醒沙箱双向增量同步本机目录 ⇄ 云端 Agentic Storage，并追平离线对话（/workspace sync）',
          onClick: () => dispatchLine('/workspace sync'),
          style: baseButtonStyle,
        },
        '🔄 同步文件',
      )

      const statusBtn = h(
        'button',
        {
          type: 'button',
          'data-workspace-action': 'status',
          disabled: busy,
          title: '查看当前工作区 Agentic Storage 前缀、epoch 与多会话写锁协同状态（/workspace status）',
          onClick: () => dispatchLine('/workspace status'),
          style: baseButtonStyle,
        },
        '📊 状态',
      )

      return h(
        'span',
        {
          'data-composer-stat': handoffSlotId,
          style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, padding: '0 4px' },
        },
        badge,
        syncBtn,
        statusBtn,
      )
    }

    if (mode === 'cloud') {
      const badge = h(
        'span',
        {
          'data-handoff-mode': 'cloud',
          title: `当前由 Qoder 云端沙箱接管（远端会话 ${handoff?.remoteSessionId ?? '已绑定'}）`,
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            height: 26,
            padding: '0 9px',
            borderRadius: 999,
            background: 'rgba(14, 116, 144, 0.14)',
            color: '#0E7490',
            fontWeight: 600,
            fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
            whiteSpace: 'nowrap',
          },
        },
        `☁️ 云端托管中${handoff?.fileCount ? ` · ${handoff.fileCount} 文件` : ''}`,
      )

      const syncBtn = h(
        'button',
        {
          type: 'button',
          'data-handoff-action': 'sync',
          disabled: busy,
          title: '从 Qoder 云端沙箱拉取合盖离线期间产生的最新消息与工具调用（/handoff sync）',
          onClick: () => triggerHandoff('sync', false),
          style: baseButtonStyle,
        },
        '🔄 同步进度',
      )

      const backBtn = h(
        'button',
        {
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
        },
        '💻 拉回本地',
      )

      return h(
        'span',
        {
          'data-composer-stat': handoffSlotId,
          style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, padding: '0 4px' },
        },
        badge,
        syncBtn,
        backBtn,
      )
    }

    return h(
      'button',
      {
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
      },
      '☁️ 转云端继续',
    )
  }

  function getWorkspaceSessionSummary(
    workspaceId: string | null | undefined,
    localPath?: string | null,
  ): { readonly sessionCount: number; readonly latestSessionId: string | undefined } {
    const wsSnap = getWorkspacesListStore()?.getSnapshot?.()
    const sessionsById = getSessionsByIdSnapshot()
    if (!wsSnap?.items || !sessionsById) {
      return { sessionCount: 0, latestSessionId: undefined }
    }
    const wsItem = wsSnap.items.find(
      item =>
        (workspaceId && item.workspaceId === workspaceId) ||
        (Boolean(localPath) && Boolean(item.path) && item.path === localPath),
    )
    if (!wsItem?.sessionIds?.length) {
      return { sessionCount: 0, latestSessionId: undefined }
    }
    const archived = new Set(wsSnap.archivedSessionIds ?? [])
    let sessionCount = 0
    let latestSessionId: string | undefined
    let latestUpdatedAt = Number.NEGATIVE_INFINITY
    for (const sid of wsItem.sessionIds) {
      if (archived.has(sid)) continue
      const row = sessionsById[sid]
      if (!row || row.blank === true) continue
      sessionCount++
      const ts = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? row.updatedAt : 0
      if (latestSessionId === undefined || ts > latestUpdatedAt) {
        latestSessionId = sid
        latestUpdatedAt = ts
      }
    }
    return { sessionCount, latestSessionId }
  }

  async function waitForWorkspaceInClientStore(workspaceId: string, timeoutMs = 1500): Promise<void> {
    const store = getWorkspacesListStore()
    const snap = store?.getSnapshot?.()
    if (!store || !Array.isArray(snap?.items)) return
    if (snap.items.some(item => item.workspaceId === workspaceId)) return
    if (typeof store.subscribe !== 'function') return
    await new Promise<void>(resolveWait => {
      let settled = false
      let unsub: (() => void) | undefined
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        unsub?.()
        resolveWait()
      }
      const timer = setTimeout(finish, timeoutMs)
      unsub = store.subscribe!(() => {
        const latest = store.getSnapshot?.()
        if (latest?.items?.some(item => item.workspaceId === workspaceId)) {
          finish()
        }
      })
      if (store.getSnapshot?.()?.items?.some(item => item.workspaceId === workspaceId)) {
        finish()
      }
    })
  }

  function renderCloudWorkspaceModal(params: {
    open: boolean
    onClose: () => void
    loading: boolean
    actingKey: string | null
    errorText: string | null
    catalog: CloudWorkspaceCatalogResult | null
    newName: string
    setNewName: (val: string) => void
    onRefresh: () => void
    onOpenExisting: (entry: CloudWorkspaceCatalogEntry, mode: OpenExistingWorkspaceMode) => void
    onCreateNew: () => void
  }): unknown {
    if (!params.open) return null
    const busy = params.loading || params.actingKey !== null
    const items = params.catalog?.items ?? []

    const itemNodes =
      items.length === 0 && !params.loading
        ? [
            h(
              'div',
              {
                key: 'empty',
                style: {
                  padding: '20px 16px',
                  textAlign: 'center',
                  borderRadius: 10,
                  border: '1px dashed var(--dsw-alias-border-primary, rgba(148,163,184,0.35))',
                  color: 'var(--dsw-alias-label-secondary, #64748b)',
                  fontSize: 13,
                },
              },
              '当前云端存储池中暂无已创建的工作区，可在上方直接输入名称新建纯云端工作区。',
            ),
          ]
        : items.map(entry => {
            const isActing = params.actingKey === entry.workspaceKey
            const wsStats = entry.mounted
              ? getWorkspaceSessionSummary(entry.workspaceId, entry.localPath)
              : { sessionCount: 0, latestSessionId: undefined }
            const hasExistingSession = Boolean(entry.mounted && wsStats.latestSessionId)
            const badgeStyle: Record<string, unknown> = entry.mounted
              ? {
                  padding: '2px 8px',
                  borderRadius: 999,
                  fontSize: 11,
                  fontWeight: 600,
                  whiteSpace: 'nowrap',
                  background: 'rgba(13, 148, 136, 0.14)',
                  color: '#0F766E',
                }
              : {
                  padding: '2px 8px',
                  borderRadius: 999,
                  fontSize: 11,
                  fontWeight: 600,
                  whiteSpace: 'nowrap',
                  background: 'rgba(2, 132, 199, 0.14)',
                  color: '#0369A1',
                }
            const subtitleParts = [entry.storagePrefix]
            if (entry.mounted && wsStats.sessionCount > 0) subtitleParts.push(`${wsStats.sessionCount} 会话`)
            if (entry.trackedFileCount != null) subtitleParts.push(`${entry.trackedFileCount} 文件`)
            if (entry.localPath) subtitleParts.push(entry.localPath)

            const primaryLabel = isActing
              ? entry.mounted
                ? '同步进入中…'
                : '同步挂载中…'
              : !entry.mounted
                ? '拉取并挂载'
                : hasExistingSession
                  ? '进入最近会话'
                  : '+ 新会话'

            return h(
              'div',
              {
                key: entry.workspaceKey,
                'data-cloud-workspace-item': entry.workspaceKey,
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.26))',
                  background: 'var(--dsw-alias-bg-secondary, rgba(248,250,252,0.65))',
                },
              },
              h(
                'div',
                { style: { minWidth: 0, flex: 1 } },
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                  h(
                    'span',
                    {
                      style: {
                        fontWeight: 600,
                        fontSize: 13.5,
                        color: 'var(--dsw-alias-label-primary, #0f172a)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      },
                    },
                    entry.displayTitle,
                  ),
                  h('span', { style: badgeStyle }, entry.mounted ? '已挂载本机' : '仅在云端'),
                ),
                h(
                  'div',
                  {
                    title: subtitleParts.join(' · '),
                    style: {
                      marginTop: 3,
                      fontSize: 11.5,
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                      color: 'var(--dsw-alias-label-tertiary, #64748b)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    },
                  },
                  subtitleParts.join(' · '),
                ),
              ),
              h(
                'div',
                {
                  style: {
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    flexShrink: 0,
                  },
                },
                h(
                  'button',
                  {
                    type: 'button',
                    'data-cloud-workspace-open': entry.workspaceKey,
                    disabled: busy,
                    title:
                      entry.mounted && !hasExistingSession
                        ? `在云工作区「${entry.displayTitle}」下新开一条独立会话（共享云端文件）`
                        : undefined,
                    onClick: () =>
                      params.onOpenExisting(entry, hasExistingSession ? 'auto' : 'new-session'),
                    style:
                      entry.mounted && !hasExistingSession
                        ? {
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexShrink: 0,
                            whiteSpace: 'nowrap',
                            height: 30,
                            padding: '0 10px',
                            borderRadius: 8,
                            border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.36))',
                            background: 'var(--dsw-alias-bg-primary, #ffffff)',
                            color: 'var(--dsw-alias-label-secondary, #475569)',
                            fontWeight: 600,
                            fontSize: 12,
                            cursor: busy ? 'not-allowed' : 'pointer',
                            opacity: busy && !isActing ? 0.55 : 1,
                          }
                        : {
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            flexShrink: 0,
                            whiteSpace: 'nowrap',
                            height: 30,
                            padding: '0 12px',
                            borderRadius: 8,
                            border: entry.mounted
                              ? '1px solid rgba(13, 148, 136, 0.4)'
                              : '1px solid rgba(2, 132, 199, 0.45)',
                            background: entry.mounted ? 'rgba(13, 148, 136, 0.1)' : '#0284C7',
                            color: entry.mounted ? '#0F766E' : '#FFFFFF',
                            fontWeight: 600,
                            fontSize: 12.5,
                            cursor: busy ? 'not-allowed' : 'pointer',
                            opacity: busy && !isActing ? 0.55 : 1,
                          },
                  },
                  primaryLabel,
                ),
                hasExistingSession
                  ? h(
                      'button',
                      {
                        type: 'button',
                        'data-cloud-workspace-new-session': entry.workspaceKey,
                        disabled: busy,
                        title: `在云工作区「${entry.displayTitle}」下新开一条独立会话（共享云端文件）`,
                        onClick: () => params.onOpenExisting(entry, 'new-session'),
                        style: {
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
                          whiteSpace: 'nowrap',
                          height: 30,
                          padding: '0 10px',
                          borderRadius: 8,
                          border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.36))',
                          background: 'var(--dsw-alias-bg-primary, #ffffff)',
                          color: 'var(--dsw-alias-label-secondary, #475569)',
                          fontWeight: 600,
                          fontSize: 12,
                          cursor: busy ? 'not-allowed' : 'pointer',
                          opacity: busy && !isActing ? 0.55 : 1,
                        },
                      },
                      '+ 新会话',
                    )
                  : null,
              ),
            )
          })

    const overlay = h(
      'div',
      {
        'data-qoder-cloud-workspace-modal': 'true',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': 'Qoder 云端工作区',
        onClick: (e: { target?: unknown; currentTarget?: unknown }) => {
          if (!busy && e.target === e.currentTarget) params.onClose()
        },
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 9999,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 16,
          background: 'rgba(15, 23, 42, 0.45)',
          backdropFilter: 'blur(3px)',
        },
      },
      h(
        'div',
        {
          style: {
            width: 'min(560px, 100%)',
            maxHeight: '82vh',
            display: 'flex',
            flexDirection: 'column',
            borderRadius: 16,
            border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.3))',
            background: 'var(--dsw-alias-bg-primary, #ffffff)',
            color: 'var(--dsw-alias-label-primary, #0f172a)',
            boxShadow: '0 22px 48px rgba(15, 23, 42, 0.24)',
            overflow: 'hidden',
          },
        },
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'flex-start',
              justifyContent: 'space-between',
              gap: 12,
              padding: '16px 18px 12px',
              borderBottom: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.2))',
            },
          },
          h(
            'div',
            { style: { flex: 1, minWidth: 0 } },
            h(
              'div',
              { style: { fontSize: 15.5, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 7 } },
              '☁️ 打开或新建云端工作区',
            ),
            h(
              'div',
              {
                style: {
                  marginTop: 4,
                  fontSize: 12,
                  color: 'var(--dsw-alias-label-secondary, #64748b)',
                  lineHeight: '18px',
                },
              },
              params.catalog
                ? `Agentic Storage 存储池：${params.catalog.poolName} (${params.catalog.storageId}) · 自动映射本机镜像并开启多会话共享`
                : '无需预先准备本地项目文件夹，直接拉取已有云端工作区或新建纯云端工作区',
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 } },
            h(
              'button',
              {
                type: 'button',
                'data-cloud-workspace-refresh': 'true',
                disabled: busy,
                onClick: params.onRefresh,
                title: '刷新云端工作区列表',
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 4,
                  flexShrink: 0,
                  whiteSpace: 'nowrap',
                  height: 28,
                  padding: '0 10px',
                  borderRadius: 7,
                  border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.3))',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-secondary, #475569)',
                  fontSize: 12,
                  lineHeight: '16px',
                  cursor: busy ? 'not-allowed' : 'pointer',
                },
              },
              params.loading ? '读取中…' : '🔄 刷新',
            ),
            h(
              'button',
              {
                type: 'button',
                'data-cloud-workspace-close': 'true',
                disabled: params.actingKey !== null,
                onClick: params.onClose,
                'aria-label': '关闭',
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  width: 28,
                  height: 28,
                  borderRadius: 7,
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-secondary, #64748b)',
                  fontSize: 15,
                  cursor: params.actingKey !== null ? 'not-allowed' : 'pointer',
                },
              },
              '✕',
            ),
          ),
        ),
        h(
          'div',
          {
            style: {
              padding: '14px 18px',
              borderBottom: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.18))',
              background: 'var(--dsw-alias-bg-secondary, rgba(248,250,252,0.5))',
            },
          },
          h(
            'div',
            { style: { fontSize: 12.5, fontWeight: 600, marginBottom: 8 } },
            '➕ 新建纯云端工作区',
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 8 } },
            h('input', {
              type: 'text',
              'data-cloud-workspace-new-input': 'true',
              value: params.newName,
              disabled: busy,
              placeholder: '输入工作区名称（如 mobile-notes 或 Q4 数据分析）…',
              onChange: (e: { target?: { value?: string } }) => params.setNewName(e.target?.value ?? ''),
              onKeyDown: (e: { key?: string; preventDefault?: () => void }) => {
                if (e.key === 'Enter' && params.newName.trim() && !busy) {
                  e.preventDefault?.()
                  params.onCreateNew()
                }
              },
              style: {
                flex: 1,
                height: 34,
                padding: '0 11px',
                borderRadius: 8,
                border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.38))',
                background: 'var(--dsw-alias-bg-primary, #ffffff)',
                color: 'var(--dsw-alias-label-primary, #0f172a)',
                fontSize: 13,
                outline: 'none',
              },
            }),
            h(
              'button',
              {
                type: 'button',
                'data-cloud-workspace-create-btn': 'true',
                disabled: busy || !params.newName.trim(),
                onClick: params.onCreateNew,
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                  whiteSpace: 'nowrap',
                  height: 34,
                  padding: '0 14px',
                  borderRadius: 8,
                  border: 'none',
                  background: '#0F766E',
                  color: '#FFFFFF',
                  fontWeight: 600,
                  fontSize: 13,
                  cursor: busy || !params.newName.trim() ? 'not-allowed' : 'pointer',
                  opacity: busy || !params.newName.trim() ? 0.55 : 1,
                },
              },
              params.actingKey === '__new__' ? '创建中…' : '新建并打开',
            ),
          ),
        ),
        params.errorText
          ? h(
              'div',
              {
                role: 'alert',
                'data-cloud-workspace-error': 'true',
                style: {
                  margin: '12px 18px 0',
                  padding: '9px 12px',
                  borderRadius: 8,
                  background: 'rgba(239, 68, 68, 0.12)',
                  color: '#B91C1C',
                  fontSize: 12.5,
                  lineHeight: '18px',
                },
              },
              params.errorText,
            )
          : null,
        h(
          'div',
          {
            style: {
              padding: '12px 18px 16px',
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            },
          },
          h(
            'div',
            {
              style: {
                fontSize: 12,
                fontWeight: 600,
                color: 'var(--dsw-alias-label-secondary, #64748b)',
                marginBottom: 2,
              },
            },
            params.loading
              ? '正在读取云端 Agentic Storage 工作区列表…'
              : `📂 云端已有工作区（${items.length}）`,
          ),
          ...itemNodes,
        ),
      ),
    )

    const doc = (globalThis as { document?: { body?: unknown } }).document
    if (reactDom?.createPortal && doc?.body) {
      return reactDom.createPortal(overlay, doc.body)
    }
    return overlay
  }

  function useCloudWorkspaceDialogController() {
    const useState = react.useState
    if (!useState) return undefined
    const [open, setOpen] = useState(false)
    const [loading, setLoading] = useState(false)
    const [actingKey, setActingKey] = useState<string | null>(null)
    const [errorText, setErrorText] = useState<string | null>(null)
    const [catalog, setCatalog] = useState<CloudWorkspaceCatalogResult | null>(null)
    const [newName, setNewName] = useState('')

    const loadList = async () => {
      const api = getCloudWorkspacesApi()
      if (!api) {
        setErrorText('云端工作区服务正在初始化或未连接，请稍后重试（也可在会话中执行 /workspace list）。')
        return
      }
      setLoading(true)
      setErrorText(null)
      try {
        const result = unwrapRemoteEnvelope(await api.list())
        setCatalog(result)
        recordBoundWorkspaces(
          result.items.map(i => i.workspaceId ?? '').filter(Boolean),
          result.items.map(i => i.localPath ?? '').filter(Boolean),
        )
      } catch (err: unknown) {
        setErrorText(err instanceof Error ? err.message : String(err))
      } finally {
        setLoading(false)
      }
    }

    const openDialog = () => {
      setOpen(true)
      void loadList()
    }

    const navigateToOpenedWorkspace = async (
      opened: OpenCloudWorkspaceResult,
      mode: OpenExistingWorkspaceMode = 'auto',
    ) => {
      recordBoundWorkspaces(
        opened.workspaceId ? [opened.workspaceId] : [],
        [opened.localPath],
      )
      void refreshBoundWorkspaces()
      const uiWs = getUiWorkspace()
      if (uiWs && opened.workspaceId) {
        await waitForWorkspaceInClientStore(opened.workspaceId)
        const wsStats =
          mode === 'auto'
            ? getWorkspaceSessionSummary(opened.workspaceId, opened.localPath)
            : { sessionCount: 0, latestSessionId: undefined }
        if (mode === 'auto' && wsStats.latestSessionId && typeof uiWs.openSession === 'function') {
          uiWs.openSession(wsStats.latestSessionId)
        } else {
          await uiWs.openWorkspace(opened.workspaceId, undefined, {
            agentPreset: CLOUD_WORKSPACE_PRESET_ID,
          })
        }
      }
      setOpen(false)
      setNewName('')
    }

    const handleOpenExisting = async (
      entry: CloudWorkspaceCatalogEntry,
      mode: OpenExistingWorkspaceMode = 'auto',
    ) => {
      const api = getCloudWorkspacesApi()
      if (!api) return
      setActingKey(entry.workspaceKey)
      setErrorText(null)
      try {
        const opened = unwrapRemoteEnvelope(
          await api.openOrCreate({
            workspaceKey: entry.workspaceKey,
            name: entry.displayTitle,
            createIfMissing: false,
          }),
        )
        await navigateToOpenedWorkspace(opened, mode)
      } catch (err: unknown) {
        setErrorText(err instanceof Error ? err.message : String(err))
      } finally {
        setActingKey(null)
      }
    }

    const handleCreateNew = async () => {
      const trimmed = newName.trim()
      if (!trimmed) return
      const api = getCloudWorkspacesApi()
      if (!api) {
        setErrorText('云端工作区服务未连接，请稍后重试。')
        return
      }
      setActingKey('__new__')
      setErrorText(null)
      try {
        const opened = unwrapRemoteEnvelope(
          await api.openOrCreate({
            name: trimmed,
            createIfMissing: true,
          }),
        )
        await navigateToOpenedWorkspace(opened, 'new-session')
      } catch (err: unknown) {
        setErrorText(err instanceof Error ? err.message : String(err))
      } finally {
        setActingKey(null)
      }
    }

    return {
      open,
      openDialog,
      closeDialog: () => setOpen(false),
      modal: renderCloudWorkspaceModal({
        open,
        onClose: () => setOpen(false),
        loading,
        actingKey,
        errorText,
        catalog,
        newName,
        setNewName,
        onRefresh: () => {
          void loadList()
        },
        onOpenExisting: (entry, mode) => {
          void handleOpenExisting(entry, mode)
        },
        onCreateNew: () => {
          void handleCreateNew()
        },
      }),
    }
  }

  function HeroCloudWorkspaceOption(props: Partial<DockProps>) {
    useBoundCloudWorkspaceVersion()
    const preset = props.useProjection ? props.useProjection('agentPreset') : undefined
    const handoff = props.useProjection ? props.useProjection('qoderCloudAgentsHandoff') : undefined
    const isCloudWs =
      isCloudWorkspacePreset(preset ?? undefined) ||
      handoff?.mode === 'cloud-workspace' ||
      isCurrentSessionBoundCloud()
    if (isCloudWs) {
      maybeAutoPromoteBlankCloudWorkspacePreset(preset)
    }
    const ctl = useCloudWorkspaceDialogController()
    return h(
      'span',
      {
        'data-qoder-cloud-workspace-hero': 'true',
        'data-current-workspace-cloud': isCloudWs ? 'true' : 'false',
        style: { display: 'inline-flex', alignItems: 'center' },
      },
      h(
        'button',
        {
          type: 'button',
          'data-cloud-workspace-trigger': 'hero',
          title: '浏览 Qoder Agentic Storage 中的云端工作区，或直接新建纯云端工作区',
          onClick: () => ctl?.openDialog(),
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            height: 28,
            padding: '0 10px',
            borderRadius: 999,
            border: '1px solid rgba(13, 148, 136, 0.36)',
            background: 'rgba(13, 148, 136, 0.09)',
            color: '#0F766E',
            fontWeight: 600,
            fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 0.5px)',
            lineHeight: '20px',
            cursor: 'pointer',
            whiteSpace: 'nowrap',
          },
        },
        '☁️ 云端工作区…',
      ),
      ctl?.modal ?? null,
    )
  }

  function SidebarCloudWorkspaceAction(props: SidebarActionProps) {
    const ctl = useCloudWorkspaceDialogController()
    const wide = props.wide !== false
    return h(
      'div',
      {
        'data-qoder-cloud-workspace-sidebar': 'true',
        style: {
          display: 'flex',
          justifyContent: wide ? 'stretch' : 'center',
          width: '100%',
        },
      },
      h(
        'button',
        {
          type: 'button',
          'data-cloud-workspace-trigger': 'sidebar',
          title: '打开或新建 Qoder 云端工作区（自动挂载至左侧工作区列表）',
          'aria-label': '打开或新建 Qoder 云端工作区',
          onClick: () => ctl?.openDialog(),
          style: wide
            ? {
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                width: '100%',
                height: 32,
                padding: '0 10px',
                borderRadius: 8,
                border: '1px solid rgba(13, 148, 136, 0.28)',
                background: 'rgba(13, 148, 136, 0.07)',
                color: 'var(--dsw-alias-label-primary, #0F766E)',
                fontSize: 13,
                fontWeight: 600,
                cursor: 'pointer',
                textAlign: 'left',
              }
            : {
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: 34,
                height: 34,
                borderRadius: 8,
                border: '1px solid rgba(13, 148, 136, 0.28)',
                background: 'rgba(13, 148, 136, 0.07)',
                cursor: 'pointer',
                fontSize: 15,
              },
        },
        h('span', { 'aria-hidden': 'true' }, '☁️'),
        wide ? h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, '云端工作区…') : null,
      ),
      ctl?.modal ?? null,
    )
  }

  return {
    inject: ['sessions', 'modelDirectories', 'slots'],
    apply(
      ctx: Parameters<typeof applyModelPicker>[0] & {
        slots: Slots
        remote?: ClientRemoteCarrier
        uiWorkspace?: UiWorkspaceServiceLike
        get?: (key: string) => unknown
        inject?: (deps: readonly string[], callback: (subCtx: Record<string, unknown>) => void) => unknown
      },
    ) {
      applyModelPicker(ctx)

      let injectedCloudWorkspacesApi: MountedCloudWorkspacesApi | undefined
      let injectedAgentPresetsApi: ClientAgentPresetsApi | undefined
      let injectedUiWorkspace: UiWorkspaceServiceLike | undefined
      let injectedWorkspacesList: WorkspacesListStoreLike | undefined

      getSessionsByIdSnapshot = () =>
        (
          ctx.sessions?.list as
            | { getSnapshot?: () => { byId?: Record<string, SessionRowSnapshot> } }
            | undefined
        )?.getSnapshot?.()?.byId

      getMainViewSessionInfo = () => {
        const byId = getSessionsByIdSnapshot()
        if (!byId) return undefined
        for (const [key, row] of Object.entries(byId)) {
          if ((row.retainedBy?.mainView ?? 0) > 0) {
            return {
              id: row.id ?? key,
              ...(typeof row.cwd === 'string' && row.cwd ? { cwd: row.cwd } : {}),
              ...(typeof row.blank === 'boolean' ? { blank: row.blank } : {}),
            }
          }
        }
        return undefined
      }

      getWorkspacesListStore = () =>
        injectedWorkspacesList ??
        ((ctx.get
          ? (ctx.get('workspaces') as { list?: WorkspacesListStoreLike } | undefined)?.list
          : undefined) ??
          (ctx as { workspaces?: { list?: WorkspacesListStoreLike } }).workspaces?.list)

      getCloudWorkspacesApi = () => {
        if (injectedCloudWorkspacesApi) return injectedCloudWorkspacesApi
        if (ctx.get) {
          return ctx.get('remote.qoderCloudWorkspaces') as MountedCloudWorkspacesApi | undefined
        }
        return ctx.remote?.qoderCloudWorkspaces
      }
      getAgentPresetsApi = () => {
        if (injectedAgentPresetsApi) return injectedAgentPresetsApi
        if (ctx.get) {
          return ctx.get('remote.agentPresets') as ClientAgentPresetsApi | undefined
        }
        return ctx.remote?.agentPresets
      }
      getUiWorkspace = () =>
        injectedUiWorkspace ??
        ((ctx.get ? (ctx.get('uiWorkspace') as UiWorkspaceServiceLike | undefined) : undefined) ?? ctx.uiWorkspace)

      ctx.effect(() => {
        syncIconStylesheet()
        return () => {
          const doc = (
            globalThis as {
              document?: { getElementById?(id: string): { remove?(): void } | null }
            }
          ).document
          doc?.getElementById?.(cloudWorkspaceIconStyleId)?.remove?.()
        }
      }, 'qoderCloudWorkspaces: icon stylesheet')

      if (typeof ctx.inject === 'function') {
        ctx.inject(['workspaces'], wsStoreCtx => {
          const workspacesSvc = wsStoreCtx.workspaces as
            | { list?: WorkspacesListStoreLike }
            | undefined
          injectedWorkspacesList = workspacesSvc?.list
          const subscribe = workspacesSvc?.list?.subscribe
          const wsListEffect = (wsStoreCtx as { effect?: typeof ctx.effect }).effect ?? ctx.effect
          wsListEffect(() => {
            const unsub =
              typeof subscribe === 'function'
                ? subscribe.call(workspacesSvc!.list, () => {
                    void refreshBoundWorkspaces()
                  })
                : undefined
            return () => {
              unsub?.()
              injectedWorkspacesList = undefined
            }
          }, 'qoderCloudWorkspaces: watch workspaces list')
        })

        ctx.inject(['uiWorkspace'], wsCtx => {
          injectedUiWorkspace = wsCtx.uiWorkspace as UiWorkspaceServiceLike | undefined
          const wsEffect = (wsCtx as { effect?: typeof ctx.effect }).effect ?? ctx.effect
          wsEffect(() => () => {
            injectedUiWorkspace = undefined
          }, 'qoderCloudWorkspaces: uiWorkspace ref')
        })

        ctx.inject(['remote.agentPresets'], presetCtx => {
          const presetRemote = presetCtx.remote as ClientRemoteCarrier | undefined
          injectedAgentPresetsApi = presetRemote?.agentPresets
          const presetEffect = (presetCtx as { effect?: typeof ctx.effect }).effect ?? ctx.effect
          presetEffect(() => () => {
            injectedAgentPresetsApi = undefined
          }, 'qoderCloudWorkspaces: agentPresets ref')
        })

        if (zodModule?.z) {
          const zodRef = zodModule.z
          ctx.inject(['remote'], subCtx => {
            const remote = subCtx.remote as ClientRemoteCarrier | undefined
            if (!remote || typeof remote.$mount !== 'function') return
            const subEffect = (subCtx as { effect?: typeof ctx.effect }).effect ?? ctx.effect
            const subInject = (subCtx as { inject?: typeof ctx.inject }).inject ?? ctx.inject
            let unmountPromise: Promise<() => Promise<void>> | undefined
            subEffect(() => {
              unmountPromise = remote.$mount(createQoderCloudWorkspacesRemoteInfo(zodRef))
              return () => {
                injectedCloudWorkspacesApi = undefined
                void unmountPromise
                  ?.then(unmount => unmount?.())
                  .catch(() => undefined)
              }
            }, 'qoderCloudWorkspaces: client remote mount')

            subInject?.(['remote.qoderCloudWorkspaces'], apiCtx => {
              const apiRemote = apiCtx.remote as ClientRemoteCarrier | undefined
              injectedCloudWorkspacesApi = apiRemote?.qoderCloudWorkspaces
              void refreshBoundWorkspaces()
              const apiEffect = (apiCtx as { effect?: typeof ctx.effect }).effect ?? subEffect
              apiEffect(() => () => {
                injectedCloudWorkspacesApi = undefined
              }, 'qoderCloudWorkspaces: namespace ref')
            })
          })
        }
      }

      ctx.slots.inject(dock, () =>
        ctx.slots.register(
          {
            name: dock,
            id: stat,
            order: 2,
          },
          Credits,
        ),
      )
      ctx.slots.inject(inputLeft, () =>
        ctx.slots.register(
          {
            name: inputLeft,
            id: handoffSlotId,
            order: 10,
          },
          HandoffControls,
        ),
      )
      ctx.slots.inject(headerUtilities, () =>
        ctx.slots.register(
          {
            name: headerUtilities,
            id: handoffHeaderSlotId,
            order: 1,
          },
          HandoffControls,
        ),
      )
      ctx.slots.inject(heroOptions, () =>
        ctx.slots.register(
          {
            name: heroOptions,
            id: cloudWorkspaceHeroSlotId,
            order: 5,
          },
          HeroCloudWorkspaceOption,
        ),
      )
      ctx.slots.inject(sidebarFooterAction, () =>
        ctx.slots.register<SidebarActionProps>(
          {
            name: sidebarFooterAction,
            id: cloudWorkspaceSidebarSlotId,
            order: 5,
          },
          SidebarCloudWorkspaceAction,
        ),
      )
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
