import type { z as ZodNamespace } from 'zod'
import {
  createQoderCloudWorkspacesRemoteInfo,
  type BoundCloudWorkspacesResult,
  type CloudWorkspaceCatalogEntry,
  type CloudWorkspaceCatalogResult,
  type CloudWorkspaceFileNode,
  type DeleteCloudWorkspaceFileInput,
  type DeleteCloudWorkspaceFileResult,
  type ImportCloudWorkspaceSkillInput,
  type ImportCloudWorkspaceSkillResult,
  type ListCloudWorkspaceDirectoryInput,
  type ListCloudWorkspaceDirectoryResult,
  type ListCloudWorkspaceSkillsInput,
  type ListCloudWorkspaceSkillsResult,
  type OpenCloudWorkspaceInput,
  type OpenCloudWorkspaceResult,
  type ReadCloudWorkspaceFileInput,
  type ReadCloudWorkspaceFileResult,
  type WriteCloudWorkspaceFileInput,
  type WriteCloudWorkspaceFileResult,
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
  readonly hostBrowserEnabled?: boolean | null
  readonly hostComputerUseEnabled?: boolean | null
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
  listDirectory?(
    input: ListCloudWorkspaceDirectoryInput,
    signal?: AbortSignal,
  ): Promise<RemoteEnvelope<ListCloudWorkspaceDirectoryResult>>
  readFile?(
    input: ReadCloudWorkspaceFileInput,
    signal?: AbortSignal,
  ): Promise<RemoteEnvelope<ReadCloudWorkspaceFileResult>>
  writeFile?(
    input: WriteCloudWorkspaceFileInput,
    signal?: AbortSignal,
  ): Promise<RemoteEnvelope<WriteCloudWorkspaceFileResult>>
  deleteFile?(
    input: DeleteCloudWorkspaceFileInput,
    signal?: AbortSignal,
  ): Promise<RemoteEnvelope<DeleteCloudWorkspaceFileResult>>
  listSkills?(
    input: ListCloudWorkspaceSkillsInput,
    signal?: AbortSignal,
  ): Promise<RemoteEnvelope<ListCloudWorkspaceSkillsResult>>
  importSkill?(
    input: ImportCloudWorkspaceSkillInput,
    signal?: AbortSignal,
  ): Promise<RemoteEnvelope<ImportCloudWorkspaceSkillResult>>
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
  const boundPathToWorkspace = new Map<
    string,
    { readonly workspaceKey: string; readonly displayTitle: string }
  >()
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

  const recordBoundWorkspaces = (
    ids: Iterable<string>,
    paths: Iterable<string>,
    bindings?: Iterable<readonly [string, { readonly workspaceKey: string; readonly displayTitle: string }]>,
  ) => {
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
    if (bindings) {
      for (const [p, info] of bindings) {
        if (p && info.workspaceKey) {
          boundPathToWorkspace.set(p, info)
        }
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
    if (result.pathBindings) {
      boundPathToWorkspace.clear()
      for (const [p, info] of Object.entries(result.pathBindings)) {
        if (p && info?.workspaceKey) {
          boundPathToWorkspace.set(p, info)
        }
      }
    }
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

  interface CloudFilesDrawerTarget {
    readonly workspaceKey: string
    readonly displayTitle: string
  }

  type CloudFilesTab = 'files' | 'skills'

  interface CloudDirCacheEntry {
    readonly loading: boolean
    readonly entries: readonly CloudWorkspaceFileNode[]
    readonly nextPageToken: string | null
    readonly error: string | null
  }

  interface CloudActiveFileState {
    readonly filePath: string
    readonly loading: boolean
    readonly editable: boolean
    readonly nonEditableReason: 'too-large' | 'binary' | null
    readonly loadedContent: string
    readonly draftContent: string
    readonly size: number
    readonly etag: string | null
    readonly saving: boolean
    readonly savedFlash: boolean
    readonly previewMarkdown: boolean
    readonly confirmDelete: boolean
    readonly deleting: boolean
    readonly error: string | null
    readonly conflict: {
      readonly reason: 'etag-mismatch' | 'already-exists' | 'deleted-remotely' | null
      readonly currentContent: string | null
    } | null
  }

  interface CloudFilesDrawerState {
    readonly open: boolean
    readonly resolvingTarget: boolean
    readonly target: CloudFilesDrawerTarget | null
    readonly tab: CloudFilesTab
    readonly storageId: string | null
    readonly globalError: string | null
    readonly expandedDirs: readonly string[]
    readonly dirCache: Readonly<Record<string, CloudDirCacheEntry>>
    readonly creatingNewFile: boolean
    readonly newFilePath: string
    readonly creatingBusy: boolean
    readonly activeFile: CloudActiveFileState | null
    readonly pendingSwitchPath: string | null
    readonly skillsLoading: boolean
    readonly skillsData: ListCloudWorkspaceSkillsResult | null
    readonly skillsError: string | null
    readonly skillsFilter: string
    readonly importingSkillName: string | null
    readonly importedSkillFlash: string | null
  }

  const initialDrawerState: CloudFilesDrawerState = {
    open: false,
    resolvingTarget: false,
    target: null,
    tab: 'files',
    storageId: null,
    globalError: null,
    expandedDirs: [''],
    dirCache: {},
    creatingNewFile: false,
    newFilePath: '',
    creatingBusy: false,
    activeFile: null,
    pendingSwitchPath: null,
    skillsLoading: false,
    skillsData: null,
    skillsError: null,
    skillsFilter: '',
    importingSkillName: null,
    importedSkillFlash: null,
  }

  let drawerState: CloudFilesDrawerState = initialDrawerState
  let drawerGeneration = 0
  const drawerListeners = new Set<() => void>()
  const mountedDrawerHosts = new Set<number>()
  let activeDrawerHostId: number | null = null
  let nextDrawerHostSeq = 1

  const notifyDrawerListeners = () => {
    drawerGeneration++
    for (const cb of [...drawerListeners]) cb()
  }

  const updateDrawer = (patch: Partial<CloudFilesDrawerState> | ((prev: CloudFilesDrawerState) => CloudFilesDrawerState)) => {
    drawerState = typeof patch === 'function' ? patch(drawerState) : { ...drawerState, ...patch }
    notifyDrawerListeners()
  }

  function formatByteSize(bytes: number | null | undefined): string {
    if (bytes == null || !Number.isFinite(bytes)) return ''
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  }

  function parentDirOf(relPath: string): string {
    const idx = relPath.lastIndexOf('/')
    return idx === -1 ? '' : relPath.slice(0, idx)
  }

  function ancestorDirsOf(relPath: string): string[] {
    const parts = relPath.split('/').filter(Boolean)
    const dirs = ['']
    let acc = ''
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i]!
      dirs.push(acc)
    }
    return dirs
  }

  function isMarkdownPath(filePath: string): boolean {
    const lower = filePath.toLowerCase()
    return lower.endsWith('.md') || lower.endsWith('.markdown')
  }

  function renderInlineMarkdownTokens(line: string, keyPrefix: string): unknown[] {
    const out: unknown[] = []
    const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*)/g
    let lastIdx = 0
    let match: RegExpExecArray | null
    let partIdx = 0
    while ((match = tokenRe.exec(line)) !== null) {
      if (match.index > lastIdx) {
        out.push(line.slice(lastIdx, match.index))
      }
      const raw = match[0]
      if (raw.startsWith('`') && raw.endsWith('`')) {
        out.push(
          h(
            'code',
            {
              key: `${keyPrefix}-c-${partIdx++}`,
              style: {
                padding: '1px 5px',
                borderRadius: 4,
                background: 'rgba(148, 163, 184, 0.18)',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                fontSize: '0.92em',
              },
            },
            raw.slice(1, -1),
          ),
        )
      } else if (raw.startsWith('**') && raw.endsWith('**')) {
        out.push(h('strong', { key: `${keyPrefix}-b-${partIdx++}` }, raw.slice(2, -2)))
      }
      lastIdx = match.index + raw.length
    }
    if (lastIdx < line.length) {
      out.push(line.slice(lastIdx))
    }
    return out.length > 0 ? out : [line]
  }

  function renderLightweightMarkdown(markdownText: string): unknown {
    const lines = markdownText.replace(/\r\n/g, '\n').split('\n')
    const blocks: unknown[] = []
    let i = 0
    while (i < lines.length) {
      const line = lines[i]!
      if (line.trimStart().startsWith('```')) {
        const codeLines: string[] = []
        i++
        while (i < lines.length && !lines[i]!.trimStart().startsWith('```')) {
          codeLines.push(lines[i]!)
          i++
        }
        i++
        blocks.push(
          h(
            'pre',
            {
              key: `pre-${i}`,
              style: {
                margin: '8px 0',
                padding: '10px 12px',
                borderRadius: 8,
                background: 'rgba(15, 23, 42, 0.06)',
                overflowX: 'auto',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                fontSize: 12,
                lineHeight: '18px',
              },
            },
            h('code', null, codeLines.join('\n')),
          ),
        )
        continue
      }
      const headingMatch = /^(#{1,4})\s+(.*)$/.exec(line)
      if (headingMatch) {
        const level = headingMatch[1]!.length
        const sizes = [20, 17, 15, 13.5]
        blocks.push(
          h(
            `h${level}`,
            {
              key: `h-${i}`,
              style: {
                margin: '12px 0 6px',
                fontSize: sizes[level - 1] ?? 14,
                fontWeight: 700,
                lineHeight: 1.35,
              },
            },
            ...renderInlineMarkdownTokens(headingMatch[2]!, `h-${i}`),
          ),
        )
        i++
        continue
      }
      if (/^\s*[-*]\s+/.test(line)) {
        const text = line.replace(/^\s*[-*]\s+/, '')
        blocks.push(
          h(
            'div',
            { key: `li-${i}`, style: { margin: '3px 0 3px 10px', lineHeight: '21px' } },
            '• ',
            ...renderInlineMarkdownTokens(text, `li-${i}`),
          ),
        )
        i++
        continue
      }
      if (line.trimStart().startsWith('> ')) {
        blocks.push(
          h(
            'blockquote',
            {
              key: `bq-${i}`,
              style: {
                margin: '6px 0',
                padding: '4px 10px',
                borderLeft: '3px solid #0D9488',
                color: 'var(--dsw-alias-label-secondary, #475569)',
              },
            },
            ...renderInlineMarkdownTokens(line.trimStart().slice(2), `bq-${i}`),
          ),
        )
        i++
        continue
      }
      if (line.trim() === '') {
        blocks.push(h('div', { key: `sp-${i}`, style: { height: 8 } }))
        i++
        continue
      }
      blocks.push(
        h(
          'p',
          { key: `p-${i}`, style: { margin: '4px 0', lineHeight: '21px' } },
          ...renderInlineMarkdownTokens(line, `p-${i}`),
        ),
      )
      i++
    }
    return h('div', { 'data-cloud-files-markdown-preview': 'true', style: { fontSize: 13.5 } }, ...blocks)
  }

  const loadCloudDirectory = async (workspaceKey: string, dirPath: string, pageToken?: string) => {
    const api = getCloudWorkspacesApi()
    if (!api || typeof api.listDirectory !== 'function') {
      updateDrawer({ globalError: '当前宿主尚未就绪云端文件直连 API，请刷新页面后重试。' })
      return
    }
    updateDrawer(prev => {
      if (prev.target?.workspaceKey !== workspaceKey) return prev
      const prevEntry = prev.dirCache[dirPath]
      return {
        ...prev,
        dirCache: {
          ...prev.dirCache,
          [dirPath]: {
            loading: true,
            entries: pageToken && prevEntry ? prevEntry.entries : (prevEntry?.entries ?? []),
            nextPageToken: prevEntry?.nextPageToken ?? null,
            error: null,
          },
        },
      }
    })
    try {
      const res = unwrapRemoteEnvelope(
        await api.listDirectory({
          workspaceKey,
          dirPath,
          ...(pageToken ? { pageToken } : {}),
          limit: 200,
        }),
      )
      updateDrawer(prev => {
        if (prev.target?.workspaceKey !== workspaceKey) return prev
        const existing = pageToken ? (prev.dirCache[dirPath]?.entries ?? []) : []
        const seen = new Set(existing.map(e => e.relPath))
        const merged = [...existing, ...res.entries.filter(e => !seen.has(e.relPath))]
        return {
          ...prev,
          storageId: res.storageId,
          dirCache: {
            ...prev.dirCache,
            [dirPath]: {
              loading: false,
              entries: merged,
              nextPageToken: res.nextPageToken,
              error: null,
            },
          },
        }
      })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      updateDrawer(prev => {
        if (prev.target?.workspaceKey !== workspaceKey) return prev
        return {
          ...prev,
          dirCache: {
            ...prev.dirCache,
            [dirPath]: {
              loading: false,
              entries: prev.dirCache[dirPath]?.entries ?? [],
              nextPageToken: null,
              error: msg,
            },
          },
        }
      })
    }
  }

  const loadCloudFile = async (workspaceKey: string, filePath: string) => {
    const api = getCloudWorkspacesApi()
    if (!api || typeof api.readFile !== 'function') return
    updateDrawer(prev => ({
      ...prev,
      pendingSwitchPath: null,
      activeFile: {
        filePath,
        loading: true,
        editable: false,
        nonEditableReason: null,
        loadedContent: '',
        draftContent: '',
        size: 0,
        etag: null,
        saving: false,
        savedFlash: false,
        previewMarkdown: false,
        confirmDelete: false,
        deleting: false,
        error: null,
        conflict: null,
      },
    }))
    try {
      const res = unwrapRemoteEnvelope(await api.readFile({ workspaceKey, filePath }))
      updateDrawer(prev => {
        if (prev.target?.workspaceKey !== workspaceKey || prev.activeFile?.filePath !== filePath) {
          return prev
        }
        return {
          ...prev,
          storageId: res.storageId,
          activeFile: {
            filePath: res.filePath,
            loading: false,
            editable: res.editable,
            nonEditableReason: res.nonEditableReason,
            loadedContent: res.content ?? '',
            draftContent: res.content ?? '',
            size: res.size,
            etag: res.etag,
            saving: false,
            savedFlash: false,
            previewMarkdown: false,
            confirmDelete: false,
            deleting: false,
            error: null,
            conflict: null,
          },
        }
      })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      updateDrawer(prev => {
        if (prev.target?.workspaceKey !== workspaceKey || prev.activeFile?.filePath !== filePath) {
          return prev
        }
        return {
          ...prev,
          activeFile: prev.activeFile ? { ...prev.activeFile, loading: false, error: msg } : null,
        }
      })
    }
  }

  const loadCloudSkills = async (workspaceKey: string) => {
    const api = getCloudWorkspacesApi()
    if (!api || typeof api.listSkills !== 'function') {
      updateDrawer({ skillsError: '当前宿主尚未就绪云工作区 Skills 管理 API。' })
      return
    }
    updateDrawer({ skillsLoading: true, skillsError: null })
    try {
      const res = unwrapRemoteEnvelope(await api.listSkills({ workspaceKey }))
      updateDrawer(prev => {
        if (prev.target?.workspaceKey !== workspaceKey) return prev
        return {
          ...prev,
          skillsLoading: false,
          skillsData: res,
          skillsError: null,
        }
      })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      updateDrawer(prev => {
        if (prev.target?.workspaceKey !== workspaceKey) return prev
        return { ...prev, skillsLoading: false, skillsError: msg }
      })
    }
  }

  const openCloudFilesDrawer = (
    target: CloudFilesDrawerTarget,
    options?: { readonly tab?: CloudFilesTab; readonly initialFilePath?: string },
  ) => {
    const tab = options?.tab ?? 'files'
    const expanded = options?.initialFilePath
      ? [...new Set(['', ...ancestorDirsOf(options.initialFilePath)])]
      : ['']
    updateDrawer({
      ...initialDrawerState,
      open: true,
      target,
      tab,
      expandedDirs: expanded,
    })
    for (const dir of expanded) {
      void loadCloudDirectory(target.workspaceKey, dir)
    }
    if (options?.initialFilePath) {
      void loadCloudFile(target.workspaceKey, options.initialFilePath)
    }
    if (tab === 'skills') {
      void loadCloudSkills(target.workspaceKey)
    }
  }

  const openCloudFilesDrawerForCurrentSession = async (
    handoff?: HandoffView | null,
    tab: CloudFilesTab = 'files',
  ) => {
    const info = getMainViewSessionInfo()
    const cwd = info?.cwd
    const bound = cwd ? boundPathToWorkspace.get(cwd) : undefined
    if (handoff?.workspaceKey) {
      openCloudFilesDrawer(
        {
          workspaceKey: handoff.workspaceKey,
          displayTitle: bound?.displayTitle ?? handoff.workspaceKey,
        },
        { tab },
      )
      return
    }
    if (bound) {
      openCloudFilesDrawer(bound, { tab })
      return
    }
    updateDrawer({
      ...initialDrawerState,
      open: true,
      resolvingTarget: true,
      tab,
    })
    const api = getCloudWorkspacesApi()
    if (!api) {
      updateDrawer({
        resolvingTarget: false,
        globalError: '云端工作区服务未连接，请稍后重试。',
      })
      return
    }
    try {
      if (typeof api.boundWorkspaces === 'function') {
        const bRes = unwrapRemoteEnvelope(await api.boundWorkspaces())
        replaceBoundWorkspaces(bRes)
        const hitAfterBound = cwd ? boundPathToWorkspace.get(cwd) : undefined
        if (hitAfterBound) {
          openCloudFilesDrawer(hitAfterBound, { tab })
          return
        }
      }
      const catalog = unwrapRemoteEnvelope(await api.list())
      recordBoundWorkspaces(
        catalog.items.map(i => i.workspaceId ?? '').filter(Boolean),
        catalog.items.map(i => i.localPath ?? '').filter(Boolean),
        catalog.items
          .filter(i => Boolean(i.localPath))
          .map(i => [i.localPath!, { workspaceKey: i.workspaceKey, displayTitle: i.displayTitle }] as const),
      )
      const matched = cwd ? catalog.items.find(i => i.localPath === cwd) : undefined
      if (matched) {
        openCloudFilesDrawer(
          { workspaceKey: matched.workspaceKey, displayTitle: matched.displayTitle },
          { tab },
        )
        return
      }
      updateDrawer({
        resolvingTarget: false,
        globalError:
          '当前工作区尚未在云端 Agentic Storage 完成首次初始化。请先点击「🔄 同步文件」（/workspace sync）或发送首条消息以创建云端存储前缀。',
      })
    } catch (err: unknown) {
      updateDrawer({
        resolvingTarget: false,
        globalError: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const handleToggleDir = (dirPath: string) => {
    const wsKey = drawerState.target?.workspaceKey
    if (!wsKey) return
    const set = new Set(drawerState.expandedDirs)
    if (set.has(dirPath)) {
      set.delete(dirPath)
      updateDrawer({ expandedDirs: [...set] })
    } else {
      set.add(dirPath)
      updateDrawer({ expandedDirs: [...set] })
      if (!drawerState.dirCache[dirPath]) {
        void loadCloudDirectory(wsKey, dirPath)
      }
    }
  }

  const handleRequestSelectFile = (filePath: string) => {
    const wsKey = drawerState.target?.workspaceKey
    if (!wsKey) return
    const active = drawerState.activeFile
    if (active?.filePath === filePath) return
    const isDirty = Boolean(active && active.editable && active.draftContent !== active.loadedContent)
    if (isDirty && drawerState.pendingSwitchPath !== filePath) {
      updateDrawer({ pendingSwitchPath: filePath })
      return
    }
    void loadCloudFile(wsKey, filePath)
  }

  const handleSaveActiveFile = async (forceOverwrite = false) => {
    const wsKey = drawerState.target?.workspaceKey
    const active = drawerState.activeFile
    const api = getCloudWorkspacesApi()
    if (!wsKey || !active || !active.editable || active.saving || !api || typeof api.writeFile !== 'function') {
      return
    }
    updateDrawer(prev =>
      prev.activeFile
        ? {
            ...prev,
            activeFile: { ...prev.activeFile, saving: true, error: null, savedFlash: false },
          }
        : prev,
    )
    try {
      const res = unwrapRemoteEnvelope(
        await api.writeFile({
          workspaceKey: wsKey,
          filePath: active.filePath,
          content: active.draftContent,
          ...(!forceOverwrite && active.etag ? { expectedEtag: active.etag } : {}),
        }),
      )
      if (res.status === 'conflict') {
        updateDrawer(prev =>
          prev.activeFile?.filePath === active.filePath
            ? {
                ...prev,
                activeFile: {
                  ...prev.activeFile,
                  saving: false,
                  conflict: {
                    reason: res.conflictReason,
                    currentContent: res.currentContent,
                  },
                },
              }
            : prev,
        )
        return
      }
      updateDrawer(prev =>
        prev.activeFile?.filePath === active.filePath
          ? {
              ...prev,
              storageId: res.storageId,
              activeFile: {
                ...prev.activeFile,
                saving: false,
                loadedContent: active.draftContent,
                size: res.size,
                etag: res.etag,
                conflict: null,
                error: null,
                savedFlash: true,
              },
            }
          : prev,
      )
      void loadCloudDirectory(wsKey, parentDirOf(active.filePath))
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      updateDrawer(prev =>
        prev.activeFile?.filePath === active.filePath
          ? {
              ...prev,
              activeFile: { ...prev.activeFile, saving: false, error: msg },
            }
          : prev,
      )
    }
  }

  const handleCreateNewCloudFile = async (explicitPath?: string, starterContent = '') => {
    const wsKey = drawerState.target?.workspaceKey
    const rawPath = (explicitPath ?? drawerState.newFilePath).trim().replace(/^\/+/, '')
    const api = getCloudWorkspacesApi()
    if (!wsKey || !rawPath || !api || typeof api.writeFile !== 'function') return
    updateDrawer({ creatingBusy: true, globalError: null })
    try {
      const res = unwrapRemoteEnvelope(
        await api.writeFile({
          workspaceKey: wsKey,
          filePath: rawPath,
          content: starterContent,
          createOnly: true,
        }),
      )
      if (res.status === 'conflict') {
        updateDrawer({
          creatingBusy: false,
          globalError: `云端已存在文件 "${res.filePath}"，已在编辑器中为您直接打开。`,
          creatingNewFile: false,
          newFilePath: '',
          tab: 'files',
        })
        void loadCloudFile(wsKey, res.filePath)
        return
      }
      const ancestors = ancestorDirsOf(res.filePath)
      const nextExpanded = [...new Set([...drawerState.expandedDirs, ...ancestors])]
      updateDrawer({
        creatingBusy: false,
        creatingNewFile: false,
        newFilePath: '',
        tab: 'files',
        expandedDirs: nextExpanded,
      })
      for (const dir of ancestors) {
        void loadCloudDirectory(wsKey, dir)
      }
      void loadCloudFile(wsKey, res.filePath)
    } catch (err: unknown) {
      updateDrawer({
        creatingBusy: false,
        globalError: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const handleDeleteActiveFile = async () => {
    const wsKey = drawerState.target?.workspaceKey
    const active = drawerState.activeFile
    const api = getCloudWorkspacesApi()
    if (!wsKey || !active || active.deleting || !api || typeof api.deleteFile !== 'function') return
    updateDrawer(prev =>
      prev.activeFile ? { ...prev, activeFile: { ...prev.activeFile, deleting: true, error: null } } : prev,
    )
    try {
      const res = unwrapRemoteEnvelope(
        await api.deleteFile({
          workspaceKey: wsKey,
          filePath: active.filePath,
          ...(active.etag ? { expectedEtag: active.etag } : {}),
        }),
      )
      if (res.status === 'conflict') {
        updateDrawer(prev =>
          prev.activeFile?.filePath === active.filePath
            ? {
                ...prev,
                activeFile: {
                  ...prev.activeFile,
                  deleting: false,
                  confirmDelete: false,
                  error: '云端文件已被其他设备修改（ETag 不匹配），请先刷新查看最新版后再决定是否删除。',
                },
              }
            : prev,
        )
        return
      }
      const parent = parentDirOf(active.filePath)
      updateDrawer({ activeFile: null })
      void loadCloudDirectory(wsKey, parent)
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      updateDrawer(prev =>
        prev.activeFile?.filePath === active.filePath
          ? { ...prev, activeFile: { ...prev.activeFile, deleting: false, error: msg } }
          : prev,
      )
    }
  }

  const handleImportHostSkill = async (skillName: string) => {
    const wsKey = drawerState.target?.workspaceKey
    const api = getCloudWorkspacesApi()
    if (!wsKey || !api || typeof api.importSkill !== 'function') return
    updateDrawer({ importingSkillName: skillName, skillsError: null, importedSkillFlash: null })
    try {
      const res = unwrapRemoteEnvelope(await api.importSkill({ workspaceKey: wsKey, skillName }))
      updateDrawer({
        importingSkillName: null,
        importedSkillFlash: `已零沙箱导入 Skill "${res.skillName}"（${res.uploadedFileCount} 文件 → ${res.sandboxSkillPath}）`,
      })
      void loadCloudSkills(wsKey)
      void loadCloudDirectory(wsKey, '')
      if (drawerState.dirCache['.agents']) void loadCloudDirectory(wsKey, '.agents')
      if (drawerState.dirCache['.agents/skills']) void loadCloudDirectory(wsKey, '.agents/skills')
    } catch (err: unknown) {
      updateDrawer({
        importingSkillName: null,
        skillsError: err instanceof Error ? err.message : String(err),
      })
    }
  }

  function renderDirectoryNodes(dirPath: string, depth: number): unknown[] {
    const cache = drawerState.dirCache[dirPath]
    if (!cache) return []
    if (cache.loading && cache.entries.length === 0) {
      return [
        h(
          'div',
          {
            key: `loading-${dirPath}`,
            style: {
              padding: `6px 10px 6px ${12 + depth * 14}px`,
              fontSize: 12,
              color: 'var(--dsw-alias-label-tertiary, #64748b)',
            },
          },
          '读取目录中…',
        ),
      ]
    }
    if (cache.error) {
      return [
        h(
          'div',
          {
            key: `err-${dirPath}`,
            style: {
              padding: `6px 10px 6px ${12 + depth * 14}px`,
              fontSize: 12,
              color: '#B91C1C',
            },
          },
          cache.error,
        ),
      ]
    }
    if (dirPath === '' && cache.entries.length === 0 && !cache.loading) {
      return [
        h(
          'div',
          {
            key: 'empty-root',
            style: {
              padding: '18px 12px',
              fontSize: 12,
              color: 'var(--dsw-alias-label-tertiary, #64748b)',
              textAlign: 'center',
              lineHeight: '18px',
            },
          },
          '当前云工作区暂无文件，可点击上方「+ 新建文件」直接创建。',
        ),
      ]
    }

    const expandedSet = new Set(drawerState.expandedDirs)
    const nodes: unknown[] = []
    for (const entry of cache.entries) {
      const isDir = entry.type === 'directory'
      const isExpanded = isDir && expandedSet.has(entry.relPath)
      const isSelected = !isDir && drawerState.activeFile?.filePath === entry.relPath
      nodes.push(
        h(
          'button',
          {
            key: entry.relPath,
            type: 'button',
            'data-cloud-file-node': entry.relPath,
            'data-cloud-file-type': entry.type,
            onClick: () => (isDir ? handleToggleDir(entry.relPath) : handleRequestSelectFile(entry.relPath)),
            title: entry.relPath,
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 6,
              width: '100%',
              padding: `5px 10px 5px ${10 + depth * 14}px`,
              border: 'none',
              borderRadius: 6,
              background: isSelected ? 'rgba(13, 148, 136, 0.14)' : 'transparent',
              color: isSelected
                ? '#0F766E'
                : 'var(--dsw-alias-label-primary, #0f172a)',
              fontWeight: isSelected ? 600 : 400,
              fontSize: 12.5,
              textAlign: 'left',
              cursor: 'pointer',
            },
          },
          h(
            'span',
            {
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                minWidth: 0,
                flex: 1,
                overflow: 'hidden',
              },
            },
            h('span', { style: { flexShrink: 0, fontSize: 12 } }, isDir ? (isExpanded ? '📂' : '📁') : '📄'),
            h(
              'span',
              {
                style: {
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              entry.name,
            ),
          ),
          !isDir && entry.size != null
            ? h(
                'span',
                {
                  style: {
                    flexShrink: 0,
                    fontSize: 10.5,
                    color: 'var(--dsw-alias-label-tertiary, #94a3b8)',
                    fontVariantNumeric: 'tabular-nums',
                  },
                },
                formatByteSize(entry.size),
              )
            : null,
        ),
      )
      if (isDir && isExpanded) {
        nodes.push(...renderDirectoryNodes(entry.relPath, depth + 1))
      }
    }
    if (cache.nextPageToken && drawerState.target) {
      const wsKey = drawerState.target.workspaceKey
      const token = cache.nextPageToken
      nodes.push(
        h(
          'button',
          {
            key: `more-${dirPath}`,
            type: 'button',
            onClick: () => {
              void loadCloudDirectory(wsKey, dirPath, token)
            },
            style: {
              margin: `4px 10px 4px ${12 + depth * 14}px`,
              padding: '3px 8px',
              borderRadius: 6,
              border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.3))',
              background: 'transparent',
              fontSize: 11.5,
              cursor: 'pointer',
            },
          },
          cache.loading ? '加载中…' : '加载更多…',
        ),
      )
    }
    return nodes
  }

  function renderCloudFilesPane(): unknown {
    const active = drawerState.activeFile
    const isDirty = Boolean(active && active.editable && active.draftContent !== active.loadedContent)

    const leftTree = h(
      'div',
      {
        'data-cloud-files-tree': 'true',
        style: {
          width: 260,
          minWidth: 220,
          maxWidth: '100%',
          borderRight: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.22))',
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
          background: 'var(--dsw-alias-bg-secondary, rgba(248,250,252,0.55))',
        },
      },
      h(
        'div',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '8px 10px',
            borderBottom: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.16))',
          },
        },
        h(
          'span',
          { style: { fontSize: 11.5, fontWeight: 600, color: 'var(--dsw-alias-label-secondary, #64748b)' } },
          '/mnt/buckets/workspace',
        ),
        h(
          'button',
          {
            type: 'button',
            'data-cloud-files-new-toggle': 'true',
            onClick: () =>
              updateDrawer(prev => ({
                ...prev,
                creatingNewFile: !prev.creatingNewFile,
                globalError: null,
              })),
            style: {
              height: 24,
              padding: '0 8px',
              borderRadius: 6,
              border: '1px solid rgba(13, 148, 136, 0.38)',
              background: 'rgba(13, 148, 136, 0.1)',
              color: '#0F766E',
              fontSize: 11.5,
              fontWeight: 600,
              cursor: 'pointer',
            },
          },
          '+ 新建文件',
        ),
      ),
      drawerState.creatingNewFile
        ? h(
            'div',
            {
              style: {
                padding: '8px 10px',
                borderBottom: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.18))',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              },
            },
            h('input', {
              type: 'text',
              'data-cloud-files-new-path-input': 'true',
              value: drawerState.newFilePath,
              disabled: drawerState.creatingBusy,
              placeholder: '相对路径，如 notes/draft.md',
              onChange: (e: { target?: { value?: string } }) =>
                updateDrawer({ newFilePath: e.target?.value ?? '' }),
              onKeyDown: (e: { key?: string; preventDefault?: () => void }) => {
                if (e.key === 'Enter' && drawerState.newFilePath.trim() && !drawerState.creatingBusy) {
                  e.preventDefault?.()
                  void handleCreateNewCloudFile()
                }
              },
              style: {
                height: 28,
                padding: '0 8px',
                borderRadius: 6,
                border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.4))',
                background: 'var(--dsw-alias-bg-primary, #ffffff)',
                color: 'var(--dsw-alias-label-primary, #0f172a)',
                fontSize: 12,
              },
            }),
            h(
              'div',
              { style: { display: 'flex', gap: 6, justifyContent: 'flex-end' } },
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => updateDrawer({ creatingNewFile: false, newFilePath: '' }),
                  style: {
                    height: 24,
                    padding: '0 8px',
                    borderRadius: 6,
                    border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.3))',
                    background: 'transparent',
                    fontSize: 11.5,
                    cursor: 'pointer',
                  },
                },
                '取消',
              ),
              h(
                'button',
                {
                  type: 'button',
                  'data-cloud-files-new-confirm': 'true',
                  disabled: drawerState.creatingBusy || !drawerState.newFilePath.trim(),
                  onClick: () => {
                    void handleCreateNewCloudFile()
                  },
                  style: {
                    height: 24,
                    padding: '0 10px',
                    borderRadius: 6,
                    border: 'none',
                    background: '#0F766E',
                    color: '#FFFFFF',
                    fontSize: 11.5,
                    fontWeight: 600,
                    cursor: drawerState.creatingBusy || !drawerState.newFilePath.trim() ? 'not-allowed' : 'pointer',
                  },
                },
                drawerState.creatingBusy ? '创建中…' : '创建',
              ),
            ),
          )
        : null,
      h(
        'div',
        {
          style: {
            flex: 1,
            overflowY: 'auto',
            padding: '6px 6px 10px',
            display: 'flex',
            flexDirection: 'column',
            gap: 1,
          },
        },
        ...renderDirectoryNodes('', 0),
      ),
    )

    const rightEditor = h(
      'div',
      {
        'data-cloud-files-editor-pane': 'true',
        style: {
          flex: 1,
          minWidth: 300,
          display: 'flex',
          flexDirection: 'column',
          minHeight: 0,
        },
      },
      drawerState.pendingSwitchPath
        ? h(
            'div',
            {
              'data-cloud-files-unsaved-prompt': 'true',
              style: {
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                padding: '8px 14px',
                background: 'rgba(245, 158, 11, 0.14)',
                borderBottom: '1px solid rgba(245, 158, 11, 0.3)',
                fontSize: 12,
                color: '#B45309',
              },
            },
            h('span', null, '当前文件有未保存的编辑内容，确定放弃并切换到其他文件？'),
            h(
              'div',
              { style: { display: 'flex', gap: 6, flexShrink: 0 } },
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => updateDrawer({ pendingSwitchPath: null }),
                  style: {
                    height: 24,
                    padding: '0 8px',
                    borderRadius: 6,
                    border: '1px solid rgba(180, 83, 9, 0.35)',
                    background: 'transparent',
                    color: '#B45309',
                    fontSize: 11.5,
                    cursor: 'pointer',
                  },
                },
                '继续编辑',
              ),
              h(
                'button',
                {
                  type: 'button',
                  'data-cloud-files-discard-switch': 'true',
                  onClick: () => {
                    const nextPath = drawerState.pendingSwitchPath
                    const wsKey = drawerState.target?.workspaceKey
                    if (wsKey && nextPath) void loadCloudFile(wsKey, nextPath)
                  },
                  style: {
                    height: 24,
                    padding: '0 8px',
                    borderRadius: 6,
                    border: 'none',
                    background: '#D97706',
                    color: '#FFFFFF',
                    fontSize: 11.5,
                    fontWeight: 600,
                    cursor: 'pointer',
                  },
                },
                '放弃修改并切换',
              ),
            ),
          )
        : null,
      !active
        ? h(
            'div',
            {
              style: {
                flex: 1,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                padding: 28,
                textAlign: 'center',
                color: 'var(--dsw-alias-label-secondary, #64748b)',
                gap: 8,
              },
            },
            h('div', { style: { fontSize: 28 } }, '📄'),
            h(
              'div',
              { style: { fontSize: 14, fontWeight: 600, color: 'var(--dsw-alias-label-primary, #0f172a)' } },
              '存算分离 · 零沙箱云端文件浏览与在线编辑',
            ),
            h(
              'div',
              { style: { maxWidth: 420, fontSize: 12.5, lineHeight: '19px' } },
              '点击左侧任意文件即可直接通过 Agentic Storage 预览或编辑保存，全程无需创建或唤醒云端沙箱（0 冷启动、0 空转开销）。保存后多端与后续挂载该工作区的 Agent 立即可读到最新内容。',
            ),
          )
        : active.loading
          ? h(
              'div',
              {
                style: {
                  flex: 1,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 13,
                  color: 'var(--dsw-alias-label-secondary, #64748b)',
                },
              },
              `正在从 Agentic Storage 读取 ${active.filePath}…`,
            )
          : h(
              'div',
              { style: { flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 } },
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 8,
                    padding: '8px 14px',
                    borderBottom: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.2))',
                  },
                },
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' } },
                  h(
                    'span',
                    {
                      'data-cloud-files-active-path': active.filePath,
                      style: {
                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                        fontSize: 12.5,
                        fontWeight: 600,
                      },
                    },
                    active.filePath,
                  ),
                  h(
                    'span',
                    { style: { fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary, #64748b)' } },
                    `${formatByteSize(active.size)}${active.etag ? ` · ETag ${active.etag.slice(0, 10)}` : ''}`,
                  ),
                  isDirty
                    ? h(
                        'span',
                        {
                          'data-cloud-files-dirty': 'true',
                          style: {
                            padding: '1px 7px',
                            borderRadius: 999,
                            background: 'rgba(245, 158, 11, 0.16)',
                            color: '#B45309',
                            fontSize: 11,
                            fontWeight: 600,
                          },
                        },
                        '● 未保存修改',
                      )
                    : active.savedFlash
                      ? h(
                          'span',
                          {
                            'data-cloud-files-saved-badge': 'true',
                            style: {
                              padding: '1px 7px',
                              borderRadius: 999,
                              background: 'rgba(13, 148, 136, 0.14)',
                              color: '#0F766E',
                              fontSize: 11,
                              fontWeight: 600,
                            },
                          },
                          '✅ 已保存至云端（0 沙箱唤醒）',
                        )
                      : null,
                ),
                h(
                  'div',
                  { style: { display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 } },
                  active.editable && isMarkdownPath(active.filePath)
                    ? h(
                        'button',
                        {
                          type: 'button',
                          'data-cloud-files-preview-toggle': 'true',
                          onClick: () =>
                            updateDrawer(prev =>
                              prev.activeFile
                                ? {
                                    ...prev,
                                    activeFile: {
                                      ...prev.activeFile,
                                      previewMarkdown: !prev.activeFile.previewMarkdown,
                                    },
                                  }
                                : prev,
                            ),
                          style: {
                            height: 28,
                            padding: '0 10px',
                            borderRadius: 7,
                            border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.34))',
                            background: active.previewMarkdown ? 'rgba(13, 148, 136, 0.1)' : 'transparent',
                            color: active.previewMarkdown ? '#0F766E' : 'var(--dsw-alias-label-secondary, #475569)',
                            fontSize: 12,
                            fontWeight: 600,
                            cursor: 'pointer',
                          },
                        },
                        active.previewMarkdown ? '✏️ 返回编辑' : '👁️ 预览 Markdown',
                      )
                    : null,
                  active.confirmDelete
                    ? h(
                        'span',
                        { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
                        h(
                          'button',
                          {
                            type: 'button',
                            'data-cloud-files-delete-confirm': 'true',
                            disabled: active.deleting,
                            onClick: () => {
                              void handleDeleteActiveFile()
                            },
                            style: {
                              height: 28,
                              padding: '0 9px',
                              borderRadius: 7,
                              border: 'none',
                              background: '#DC2626',
                              color: '#FFFFFF',
                              fontSize: 12,
                              fontWeight: 600,
                              cursor: active.deleting ? 'not-allowed' : 'pointer',
                            },
                          },
                          active.deleting ? '删除中…' : '确认删除',
                        ),
                        h(
                          'button',
                          {
                            type: 'button',
                            onClick: () =>
                              updateDrawer(prev =>
                                prev.activeFile
                                  ? { ...prev, activeFile: { ...prev.activeFile, confirmDelete: false } }
                                  : prev,
                              ),
                            style: {
                              height: 28,
                              padding: '0 8px',
                              borderRadius: 7,
                              border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.34))',
                              background: 'transparent',
                              fontSize: 12,
                              cursor: 'pointer',
                            },
                          },
                          '取消',
                        ),
                      )
                    : h(
                        'button',
                        {
                          type: 'button',
                          'data-cloud-files-delete-btn': 'true',
                          onClick: () =>
                            updateDrawer(prev =>
                              prev.activeFile
                                ? { ...prev, activeFile: { ...prev.activeFile, confirmDelete: true } }
                                : prev,
                            ),
                          style: {
                            height: 28,
                            padding: '0 9px',
                            borderRadius: 7,
                            border: '1px solid rgba(220, 38, 38, 0.3)',
                            background: 'transparent',
                            color: '#DC2626',
                            fontSize: 12,
                            cursor: 'pointer',
                          },
                        },
                        '🗑️ 删除',
                      ),
                  active.editable
                    ? h(
                        'button',
                        {
                          type: 'button',
                          'data-cloud-files-save-btn': 'true',
                          disabled: !isDirty || active.saving,
                          onClick: () => {
                            void handleSaveActiveFile(false)
                          },
                          title: '直连 Agentic Storage 保存（⌘S / Ctrl+S，0 沙箱唤醒）',
                          style: {
                            height: 28,
                            padding: '0 12px',
                            borderRadius: 7,
                            border: 'none',
                            background: '#0F766E',
                            color: '#FFFFFF',
                            fontSize: 12,
                            fontWeight: 600,
                            cursor: !isDirty || active.saving ? 'not-allowed' : 'pointer',
                            opacity: !isDirty || active.saving ? 0.5 : 1,
                          },
                        },
                        active.saving ? '保存中…' : '💾 保存到云端',
                      )
                    : null,
                ),
              ),
              active.conflict
                ? h(
                    'div',
                    {
                      role: 'alert',
                      'data-cloud-files-conflict-banner': 'true',
                      style: {
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 8,
                        padding: '9px 14px',
                        background: 'rgba(245, 158, 11, 0.14)',
                        borderBottom: '1px solid rgba(245, 158, 11, 0.32)',
                        color: '#B45309',
                        fontSize: 12,
                      },
                    },
                    h(
                      'span',
                      null,
                      '⚠️ 并发修改冲突：该文件已被其他设备或云端 Agent 修改（ETag 不匹配），为防止丢失未覆盖远端版本。',
                    ),
                    h(
                      'div',
                      { style: { display: 'flex', gap: 6 } },
                      h(
                        'button',
                        {
                          type: 'button',
                          'data-cloud-files-conflict-reload': 'true',
                          onClick: () => {
                            const wsKey = drawerState.target?.workspaceKey
                            if (wsKey) void loadCloudFile(wsKey, active.filePath)
                          },
                          style: {
                            height: 26,
                            padding: '0 9px',
                            borderRadius: 6,
                            border: '1px solid rgba(180, 83, 9, 0.4)',
                            background: 'var(--dsw-alias-bg-primary, #ffffff)',
                            color: '#B45309',
                            fontSize: 11.5,
                            fontWeight: 600,
                            cursor: 'pointer',
                          },
                        },
                        '加载云端最新版',
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          'data-cloud-files-conflict-overwrite': 'true',
                          onClick: () => {
                            void handleSaveActiveFile(true)
                          },
                          style: {
                            height: 26,
                            padding: '0 9px',
                            borderRadius: 6,
                            border: 'none',
                            background: '#D97706',
                            color: '#FFFFFF',
                            fontSize: 11.5,
                            fontWeight: 600,
                            cursor: 'pointer',
                          },
                        },
                        '强制覆盖保存',
                      ),
                    ),
                  )
                : null,
              active.error
                ? h(
                    'div',
                    {
                      role: 'alert',
                      style: {
                        padding: '8px 14px',
                        background: 'rgba(239, 68, 68, 0.12)',
                        color: '#B91C1C',
                        fontSize: 12,
                      },
                    },
                    active.error,
                  )
                : null,
              !active.editable
                ? h(
                    'div',
                    {
                      style: {
                        flex: 1,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        padding: 24,
                        color: 'var(--dsw-alias-label-secondary, #64748b)',
                        fontSize: 13,
                        textAlign: 'center',
                      },
                    },
                    active.nonEditableReason === 'too-large'
                      ? `该文件体积（${formatByteSize(active.size)}）超过在线编辑上限（2 MB），请挂载工作区至本地编辑器或让云端 Agent 处理。`
                      : '该文件为二进制或非 UTF-8 文本文件，暂不支持在线文本编辑。',
                  )
                : active.previewMarkdown
                  ? h(
                      'div',
                      {
                        style: {
                          flex: 1,
                          overflowY: 'auto',
                          padding: '14px 18px',
                        },
                      },
                      renderLightweightMarkdown(active.draftContent),
                    )
                  : h('textarea', {
                      'data-cloud-files-editor': 'true',
                      value: active.draftContent,
                      spellCheck: false,
                      onChange: (e: { target?: { value?: string } }) => {
                        const val = e.target?.value ?? ''
                        updateDrawer(prev =>
                          prev.activeFile
                            ? {
                                ...prev,
                                activeFile: {
                                  ...prev.activeFile,
                                  draftContent: val,
                                  savedFlash: false,
                                },
                              }
                            : prev,
                        )
                      },
                      onKeyDown: (e: {
                        key?: string
                        metaKey?: boolean
                        ctrlKey?: boolean
                        preventDefault?: () => void
                      }) => {
                        if ((e.metaKey || e.ctrlKey) && (e.key === 's' || e.key === 'S')) {
                          e.preventDefault?.()
                          void handleSaveActiveFile(false)
                        }
                      },
                      style: {
                        flex: 1,
                        width: '100%',
                        resize: 'none',
                        border: 'none',
                        outline: 'none',
                        padding: '14px 16px',
                        background: 'var(--dsw-alias-bg-primary, #ffffff)',
                        color: 'var(--dsw-alias-label-primary, #0f172a)',
                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                        fontSize: 13,
                        lineHeight: '20px',
                      },
                    }),
            ),
    )

    return h(
      'div',
      {
        style: {
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexWrap: 'wrap',
        },
      },
      leftTree,
      rightEditor,
    )
  }

  function renderCloudSkillsPane(): unknown {
    const data = drawerState.skillsData
    const filter = drawerState.skillsFilter.trim().toLowerCase()
    const filteredHostSkills = (data?.hostSkills ?? []).filter(
      s =>
        !filter ||
        s.name.toLowerCase().includes(filter) ||
        s.description.toLowerCase().includes(filter),
    )

    return h(
      'div',
      {
        'data-cloud-skills-pane': 'true',
        style: {
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          padding: '16px 20px',
          display: 'flex',
          flexDirection: 'column',
          gap: 16,
        },
      },
      h(
        'div',
        {
          style: {
            padding: '10px 14px',
            borderRadius: 10,
            background: 'rgba(13, 148, 136, 0.08)',
            border: '1px solid rgba(13, 148, 136, 0.22)',
            fontSize: 12.5,
            lineHeight: '19px',
            color: 'var(--dsw-alias-label-primary, #0f172a)',
          },
        },
        '💡 云端工作区支持电脑合盖离线自主执行：项目内的 ',
        h('code', null, 'AGENTS.md'),
        ' 与 ',
        h('code', null, '.dsh/skills'),
        ' / ',
        h('code', null, '.agents/skills'),
        ' / ',
        h('code', null, '.qoder/skills'),
        ' 会自动随 ',
        h('code', null, '/mnt/buckets/workspace'),
        ' 挂载并热注入云端沙箱系统提示词。你也可以将本机全局 Skills 一键零沙箱导入当前云工作区。',
      ),
      drawerState.importedSkillFlash
        ? h(
            'div',
            {
              'data-cloud-skills-imported-toast': 'true',
              style: {
                padding: '9px 12px',
                borderRadius: 8,
                background: 'rgba(13, 148, 136, 0.14)',
                color: '#0F766E',
                fontSize: 12.5,
                fontWeight: 600,
              },
            },
            `✅ ${drawerState.importedSkillFlash}`,
          )
        : null,
      drawerState.skillsError
        ? h(
            'div',
            {
              role: 'alert',
              style: {
                padding: '9px 12px',
                borderRadius: 8,
                background: 'rgba(239, 68, 68, 0.12)',
                color: '#B91C1C',
                fontSize: 12.5,
              },
            },
            drawerState.skillsError,
          )
        : null,
      drawerState.skillsLoading && !data
        ? h(
            'div',
            { style: { padding: '24px 0', textAlign: 'center', fontSize: 13, color: '#64748b' } },
            '正在免唤醒沙箱扫描云工作区项目指令与 Skills…',
          )
        : null,
      data
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
              h('div', { style: { fontSize: 13.5, fontWeight: 700 } }, '📄 项目级指令文件（AGENTS.md / CLAUDE.md）'),
              !data.instructionFiles.includes('AGENTS.md')
                ? h(
                    'button',
                    {
                      type: 'button',
                      'data-cloud-skills-create-agents-md': 'true',
                      onClick: () => {
                        void handleCreateNewCloudFile(
                          'AGENTS.md',
                          '# Project Instructions\n\n- 在此编写该云工作区多会话共享的项目规范、构建命令与约定。\n',
                        )
                      },
                      style: {
                        height: 26,
                        padding: '0 10px',
                        borderRadius: 7,
                        border: '1px solid rgba(13, 148, 136, 0.4)',
                        background: 'rgba(13, 148, 136, 0.1)',
                        color: '#0F766E',
                        fontSize: 12,
                        fontWeight: 600,
                        cursor: 'pointer',
                      },
                    },
                    '+ 新建 AGENTS.md',
                  )
                : null,
            ),
            data.instructionFiles.length === 0
              ? h(
                  'div',
                  { style: { fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary, #64748b)' } },
                  '当前工作区尚未配置 AGENTS.md / CLAUDE.md。',
                )
              : h(
                  'div',
                  { style: { display: 'flex', flexWrap: 'wrap', gap: 8 } },
                  ...data.instructionFiles.map(relPath =>
                    h(
                      'button',
                      {
                        key: relPath,
                        type: 'button',
                        onClick: () => {
                          const wsKey = drawerState.target?.workspaceKey
                          if (!wsKey) return
                          updateDrawer({ tab: 'files' })
                          void loadCloudFile(wsKey, relPath)
                        },
                        style: {
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          height: 30,
                          padding: '0 12px',
                          borderRadius: 8,
                          border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.34))',
                          background: 'var(--dsw-alias-bg-secondary, rgba(248,250,252,0.7))',
                          fontSize: 12.5,
                          fontWeight: 600,
                          cursor: 'pointer',
                        },
                      },
                      `✏️ 编辑 ${relPath}`,
                    ),
                  ),
                ),
          )
        : null,
      data
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            h(
              'div',
              { style: { fontSize: 13.5, fontWeight: 700 } },
              `🛠️ 云工作区已生效项目级 Skills（${data.workspaceSkills.length}）`,
            ),
            data.workspaceSkills.length === 0
              ? h(
                  'div',
                  {
                    style: {
                      padding: '12px 14px',
                      borderRadius: 8,
                      border: '1px dashed var(--dsw-alias-border-primary, rgba(148,163,184,0.35))',
                      fontSize: 12.5,
                      color: 'var(--dsw-alias-label-secondary, #64748b)',
                    },
                  },
                  '当前云工作区内暂无项目级 Skills。可从下方「本机全局 Skills」一键导入，或在 .agents/skills/<name>/SKILL.md 下新建。',
                )
              : h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                  ...data.workspaceSkills.map(skill =>
                    h(
                      'div',
                      {
                        key: skill.name,
                        'data-cloud-workspace-skill': skill.name,
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 12,
                          padding: '9px 12px',
                          borderRadius: 9,
                          border: '1px solid rgba(13, 148, 136, 0.28)',
                          background: 'rgba(13, 148, 136, 0.05)',
                        },
                      },
                      h(
                        'div',
                        { style: { minWidth: 0, flex: 1 } },
                        h(
                          'div',
                          { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                          h('span', { style: { fontWeight: 700, fontSize: 13 } }, skill.name),
                          h(
                            'span',
                            {
                              style: {
                                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                                fontSize: 11,
                                color: '#0F766E',
                              },
                            },
                            skill.sandboxPath,
                          ),
                        ),
                        h(
                          'div',
                          {
                            style: {
                              marginTop: 2,
                              fontSize: 12,
                              color: 'var(--dsw-alias-label-secondary, #475569)',
                            },
                          },
                          skill.description,
                        ),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          onClick: () => {
                            const wsKey = drawerState.target?.workspaceKey
                            if (!wsKey) return
                            const ancestors = ancestorDirsOf(skill.relPath)
                            updateDrawer(prev => ({
                              ...prev,
                              tab: 'files',
                              expandedDirs: [...new Set([...prev.expandedDirs, ...ancestors])],
                            }))
                            for (const dir of ancestors) void loadCloudDirectory(wsKey, dir)
                            void loadCloudFile(wsKey, skill.relPath)
                          },
                          style: {
                            flexShrink: 0,
                            height: 28,
                            padding: '0 10px',
                            borderRadius: 7,
                            border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.36))',
                            background: 'var(--dsw-alias-bg-primary, #ffffff)',
                            fontSize: 12,
                            fontWeight: 600,
                            cursor: 'pointer',
                          },
                        },
                        '查看 SKILL.md',
                      ),
                    ),
                  ),
                ),
          )
        : null,
      data
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            h(
              'div',
              {
                style: {
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                },
              },
              h(
                'div',
                { style: { fontSize: 13.5, fontWeight: 700 } },
                `📦 从本机全局 Skills 一键导入（~/.dsh/skills · ~/.agents/skills，共 ${data.hostSkills.length} 个）`,
              ),
              data.hostSkills.length > 5
                ? h('input', {
                    type: 'text',
                    'data-cloud-skills-filter': 'true',
                    value: drawerState.skillsFilter,
                    placeholder: '搜索本机 Skill 名称或描述…',
                    onChange: (e: { target?: { value?: string } }) =>
                      updateDrawer({ skillsFilter: e.target?.value ?? '' }),
                    style: {
                      width: 220,
                      height: 28,
                      padding: '0 9px',
                      borderRadius: 7,
                      border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.38))',
                      background: 'var(--dsw-alias-bg-primary, #ffffff)',
                      fontSize: 12,
                    },
                  })
                : null,
            ),
            filteredHostSkills.length === 0
              ? h(
                  'div',
                  { style: { fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary, #64748b)' } },
                  data.hostSkills.length === 0
                    ? '本机暂未安装全局 Skills。'
                    : '没有匹配搜索词的本机 Skill。',
                )
              : h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                  ...filteredHostSkills.map(hostSkill => {
                    const importingThis = drawerState.importingSkillName === hostSkill.name
                    const busyImporting = drawerState.importingSkillName !== null
                    return h(
                      'div',
                      {
                        key: hostSkill.name,
                        'data-host-skill-candidate': hostSkill.name,
                        style: {
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 12,
                          padding: '8px 12px',
                          borderRadius: 9,
                          border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.25))',
                          background: 'var(--dsw-alias-bg-secondary, rgba(248,250,252,0.55))',
                        },
                      },
                      h(
                        'div',
                        { style: { minWidth: 0, flex: 1 } },
                        h(
                          'div',
                          { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                          h('span', { style: { fontWeight: 600, fontSize: 12.5 } }, hostSkill.name),
                          hostSkill.alreadyInWorkspace
                            ? h(
                                'span',
                                {
                                  style: {
                                    padding: '1px 7px',
                                    borderRadius: 999,
                                    background: 'rgba(13, 148, 136, 0.13)',
                                    color: '#0F766E',
                                    fontSize: 10.5,
                                    fontWeight: 600,
                                  },
                                },
                                '已在云工作区',
                              )
                            : null,
                        ),
                        h(
                          'div',
                          {
                            style: {
                              marginTop: 2,
                              fontSize: 11.5,
                              color: 'var(--dsw-alias-label-secondary, #64748b)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            },
                          },
                          hostSkill.description,
                        ),
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          'data-cloud-skills-import': hostSkill.name,
                          disabled: busyImporting,
                          onClick: () => {
                            void handleImportHostSkill(hostSkill.name)
                          },
                          style: {
                            flexShrink: 0,
                            height: 28,
                            padding: '0 10px',
                            borderRadius: 7,
                            border: hostSkill.alreadyInWorkspace
                              ? '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.35))'
                              : 'none',
                            background: hostSkill.alreadyInWorkspace ? 'transparent' : '#0F766E',
                            color: hostSkill.alreadyInWorkspace
                              ? 'var(--dsw-alias-label-secondary, #475569)'
                              : '#FFFFFF',
                            fontSize: 12,
                            fontWeight: 600,
                            cursor: busyImporting ? 'not-allowed' : 'pointer',
                            opacity: busyImporting && !importingThis ? 0.5 : 1,
                          },
                        },
                        importingThis
                          ? '同步中…'
                          : hostSkill.alreadyInWorkspace
                            ? '重新同步'
                            : '⬇️ 导入到云工作区',
                      ),
                    )
                  }),
                ),
          )
        : null,
    )
  }

  function renderCloudFilesDrawerModal(): unknown {
    if (!drawerState.open) return null
    const target = drawerState.target
    const busySaving = Boolean(drawerState.activeFile?.saving || drawerState.importingSkillName)

    const overlay = h(
      'div',
      {
        'data-qoder-cloud-files-modal': 'true',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '云工作区零沙箱文件与 Skills',
        onClick: (e: { target?: unknown; currentTarget?: unknown }) => {
          if (!busySaving && e.target === e.currentTarget) {
            updateDrawer({ open: false })
          }
        },
        style: {
          position: 'fixed',
          inset: 0,
          zIndex: 10020,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 16,
          background: 'rgba(15, 23, 42, 0.48)',
          backdropFilter: 'blur(3px)',
        },
      },
      h(
        'div',
        {
          style: {
            width: 'min(980px, 100%)',
            height: 'min(680px, 86vh)',
            display: 'flex',
            flexDirection: 'column',
            borderRadius: 16,
            border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.3))',
            background: 'var(--dsw-alias-bg-primary, #ffffff)',
            color: 'var(--dsw-alias-label-primary, #0f172a)',
            boxShadow: '0 24px 56px rgba(15, 23, 42, 0.28)',
            overflow: 'hidden',
          },
        },
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 10,
              padding: '12px 16px',
              borderBottom: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.2))',
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 } },
            h(
              'span',
              { style: { fontSize: 15, fontWeight: 700 } },
              target ? `☁️ ${target.displayTitle}` : '☁️ 云端工作区文件',
            ),
            h(
              'span',
              {
                'data-zero-sandbox-badge': 'true',
                style: {
                  padding: '2px 8px',
                  borderRadius: 999,
                  background: 'rgba(13, 148, 136, 0.13)',
                  color: '#0F766E',
                  fontSize: 11,
                  fontWeight: 600,
                  whiteSpace: 'nowrap',
                },
              },
              '⚡ 直连 Agentic Storage · 0 沙箱唤醒',
            ),
            target
              ? h(
                  'span',
                  {
                    style: {
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                      fontSize: 11.5,
                      color: 'var(--dsw-alias-label-tertiary, #64748b)',
                    },
                  },
                  `workspaces/${target.workspaceKey}/`,
                )
              : null,
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6 } },
            target
              ? h(
                  'div',
                  {
                    style: {
                      display: 'inline-flex',
                      padding: 2,
                      borderRadius: 8,
                      background: 'var(--dsw-alias-bg-secondary, rgba(148,163,184,0.16))',
                    },
                  },
                  h(
                    'button',
                    {
                      type: 'button',
                      'data-cloud-files-tab': 'files',
                      onClick: () => updateDrawer({ tab: 'files' }),
                      style: {
                        height: 26,
                        padding: '0 10px',
                        borderRadius: 6,
                        border: 'none',
                        background:
                          drawerState.tab === 'files'
                            ? 'var(--dsw-alias-bg-primary, #ffffff)'
                            : 'transparent',
                        color:
                          drawerState.tab === 'files'
                            ? '#0F766E'
                            : 'var(--dsw-alias-label-secondary, #475569)',
                        fontWeight: 600,
                        fontSize: 12,
                        cursor: 'pointer',
                      },
                    },
                    '📄 文件浏览与编辑',
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      'data-cloud-files-tab': 'skills',
                      onClick: () => {
                        updateDrawer({ tab: 'skills' })
                        if (!drawerState.skillsData && !drawerState.skillsLoading) {
                          void loadCloudSkills(target.workspaceKey)
                        }
                      },
                      style: {
                        height: 26,
                        padding: '0 10px',
                        borderRadius: 6,
                        border: 'none',
                        background:
                          drawerState.tab === 'skills'
                            ? 'var(--dsw-alias-bg-primary, #ffffff)'
                            : 'transparent',
                        color:
                          drawerState.tab === 'skills'
                            ? '#0F766E'
                            : 'var(--dsw-alias-label-secondary, #475569)',
                        fontWeight: 600,
                        fontSize: 12,
                        cursor: 'pointer',
                      },
                    },
                    '🧩 Skills 与项目指令',
                  ),
                )
              : null,
            target
              ? h(
                  'button',
                  {
                    type: 'button',
                    'data-cloud-files-refresh': 'true',
                    onClick: () => {
                      if (drawerState.tab === 'skills') {
                        void loadCloudSkills(target.workspaceKey)
                      } else {
                        for (const dir of drawerState.expandedDirs) {
                          void loadCloudDirectory(target.workspaceKey, dir)
                        }
                        if (drawerState.activeFile && drawerState.activeFile.draftContent === drawerState.activeFile.loadedContent) {
                          void loadCloudFile(target.workspaceKey, drawerState.activeFile.filePath)
                        }
                      }
                    },
                    style: {
                      height: 28,
                      padding: '0 10px',
                      borderRadius: 7,
                      border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.3))',
                      background: 'transparent',
                      fontSize: 12,
                      cursor: 'pointer',
                    },
                  },
                  '🔄 刷新',
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                'data-cloud-files-close': 'true',
                'aria-label': '关闭',
                onClick: () => updateDrawer({ open: false }),
                style: {
                  width: 28,
                  height: 28,
                  borderRadius: 7,
                  border: 'none',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-secondary, #64748b)',
                  fontSize: 15,
                  cursor: 'pointer',
                },
              },
              '✕',
            ),
          ),
        ),
        drawerState.globalError
          ? h(
              'div',
              {
                role: 'alert',
                'data-cloud-files-global-error': 'true',
                style: {
                  padding: '9px 16px',
                  background: 'rgba(239, 68, 68, 0.12)',
                  color: '#B91C1C',
                  fontSize: 12.5,
                },
              },
              drawerState.globalError,
            )
          : null,
        drawerState.resolvingTarget
          ? h(
              'div',
              {
                style: {
                  flex: 1,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: 13,
                  color: 'var(--dsw-alias-label-secondary, #64748b)',
                },
              },
              '正在定位当前云端工作区…',
            )
          : target
            ? drawerState.tab === 'skills'
              ? renderCloudSkillsPane()
              : renderCloudFilesPane()
            : null,
      ),
    )

    const doc = (globalThis as { document?: { body?: unknown } }).document
    if (reactDom?.createPortal && doc?.body) {
      return reactDom.createPortal(overlay, doc.body)
    }
    return overlay
  }

  function useCloudFilesDrawerPortal(): unknown {
    if (!react.useState || !react.useEffect) return null
    const [packed, setPacked] = react.useState(() => nextDrawerHostSeq++ * 1_000_000 + drawerGeneration)
    const hostId =
      typeof packed === 'number' && Number.isFinite(packed) && packed >= 1_000_000
        ? Math.floor(packed / 1_000_000)
        : 1
    react.useEffect(() => {
      mountedDrawerHosts.add(hostId)
      if (activeDrawerHostId === null) {
        activeDrawerHostId = hostId
      }
      const onChange = () => setPacked(hostId * 1_000_000 + drawerGeneration)
      drawerListeners.add(onChange)
      return () => {
        drawerListeners.delete(onChange)
        mountedDrawerHosts.delete(hostId)
        if (activeDrawerHostId === hostId) {
          const next = mountedDrawerHosts.values().next()
          activeDrawerHostId = next.done ? null : next.value
          notifyDrawerListeners()
        }
      }
    }, [])
    if (activeDrawerHostId !== null && activeDrawerHostId !== hostId) {
      return null
    }
    return renderCloudFilesDrawerModal()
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
    const filesPortal = useCloudFilesDrawerPortal()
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

      const filesBtn = h(
        'button',
        {
          type: 'button',
          'data-workspace-action': 'files',
          title: '免启动/免唤醒沙箱，直接通过 Agentic Storage 浏览、新建、在线编辑保存云端文件与管理项目 Skills',
          onClick: () => {
            void openCloudFilesDrawerForCurrentSession(handoff, 'files')
          },
          style: {
            ...baseButtonStyle,
            cursor: 'pointer',
            opacity: 1,
            borderColor: 'rgba(13, 148, 136, 0.38)',
            color: '#0F766E',
            fontWeight: 600,
          },
        },
        '📄 云端文件',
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

      const hostBrowserMounted = handoff?.hostBrowserEnabled === true
      const hostBrowserBtn = h(
        'button',
        {
          type: 'button',
          'data-workspace-action': 'host-browser',
          'data-host-browser-mounted': hostBrowserMounted ? 'true' : 'false',
          disabled: busy,
          title: hostBrowserMounted
            ? '本机办公网浏览器已挂载（云沙箱推理可直接回调本机 Chrome/Edge 下探内网与 SSO 页面）；点击卸载恢复纯云端合盖自治（/browser mount off）'
            : '在线混合挂载本机浏览器：代码仍在云沙箱 /mnt/buckets/workspace 执行，同时允许云端推理调用本机 Chrome/Edge 下探办公网与企业 SSO（/browser mount on）',
          onClick: () => dispatchLine(hostBrowserMounted ? '/browser mount off' : '/browser mount on'),
          style: hostBrowserMounted
            ? {
                ...baseButtonStyle,
                borderColor: 'rgba(2, 132, 199, 0.48)',
                background: 'rgba(2, 132, 199, 0.12)',
                color: '#0369A1',
                fontWeight: 600,
              }
            : baseButtonStyle,
        },
        hostBrowserMounted ? '🌐 本机浏览器: 已挂载' : '🌐 挂载本机浏览器',
      )

      const ssoLoginBtn = hostBrowserMounted
        ? h(
            'button',
            {
              type: 'button',
              'data-workspace-action': 'browser-login',
              disabled: busy,
              title: '在本机弹出有头浏览器窗口（~/.dsh/qoder-browser-profile），扫码完成企业 SSO 登录并持久保存（/browser login）',
              onClick: () => dispatchLine('/browser login'),
              style: baseButtonStyle,
            },
            '🔑 办公网登录',
          )
        : null

      const hostCuaMounted = handoff?.hostComputerUseEnabled === true
      const hostCuaBtn = h(
        'button',
        {
          type: 'button',
          'data-workspace-action': 'host-cua',
          'data-host-cua-mounted': hostCuaMounted ? 'true' : 'false',
          disabled: busy,
          title: hostCuaMounted
            ? '本机电脑操作 (DSH 原生 CUA 四级无障碍引擎) 已挂载，云端推理可直接回调本机 cua_run_code 操作桌面应用与截取窗口；点击卸载恢复纯云端合盖自治（/cua mount off）'
            : '在线混合挂载本机电脑操作 (Computer Use)：代码仍在云沙箱 /mnt/buckets/workspace 执行，同时允许云端推理调用本机 DSH 原生 CUA 四级无障碍引擎操作桌面应用（/cua mount on）',
          onClick: () => dispatchLine(hostCuaMounted ? '/cua mount off' : '/cua mount on'),
          style: hostCuaMounted
            ? {
                ...baseButtonStyle,
                borderColor: 'rgba(124, 58, 237, 0.45)',
                background: 'rgba(124, 58, 237, 0.11)',
                color: '#6D28D9',
                fontWeight: 600,
              }
            : baseButtonStyle,
        },
        hostCuaMounted ? '🖥️ 电脑操作: 已挂载' : '🖥️ 挂载电脑操作',
      )

      return h(
        'span',
        {
          'data-composer-stat': handoffSlotId,
          style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0, padding: '0 4px' },
        },
        badge,
        filesBtn,
        syncBtn,
        statusBtn,
        hostBrowserBtn,
        ssoLoginBtn,
        hostCuaBtn,
        filesPortal,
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
                    'data-cloud-workspace-files': entry.workspaceKey,
                    disabled: busy,
                    title: `零沙箱直连浏览与在线编辑「${entry.displayTitle}」的云端文件与 Skills（无需挂载本机、0 沙箱唤醒）`,
                    onClick: () =>
                      openCloudFilesDrawer({
                        workspaceKey: entry.workspaceKey,
                        displayTitle: entry.displayTitle,
                      }),
                    style: {
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                      whiteSpace: 'nowrap',
                      height: 30,
                      padding: '0 9px',
                      borderRadius: 8,
                      border: '1px solid var(--dsw-alias-border-primary, rgba(148,163,184,0.36))',
                      background: 'var(--dsw-alias-bg-primary, #ffffff)',
                      color: 'var(--dsw-alias-label-secondary, #334155)',
                      fontWeight: 600,
                      fontSize: 12,
                      cursor: busy ? 'not-allowed' : 'pointer',
                      opacity: busy ? 0.55 : 1,
                    },
                  },
                  '📄 文件',
                ),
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
          result.items
            .filter(i => Boolean(i.localPath))
            .map(i => [i.localPath!, { workspaceKey: i.workspaceKey, displayTitle: i.displayTitle }] as const),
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
        [[opened.localPath, { workspaceKey: opened.workspaceKey, displayTitle: opened.displayTitle }]],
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
    const filesPortal = useCloudFilesDrawerPortal()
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
      filesPortal,
    )
  }

  function SidebarCloudWorkspaceAction(props: SidebarActionProps) {
    const ctl = useCloudWorkspaceDialogController()
    const filesPortal = useCloudFilesDrawerPortal()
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
      filesPortal,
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
