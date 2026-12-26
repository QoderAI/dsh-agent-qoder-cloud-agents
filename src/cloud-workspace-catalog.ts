/**
 * Cloud Workspace Catalog & Auto-Registration Service:
 * - Lists all remote cloud workspaces (`workspaces/<key>/`) in the user's `AgenticStorage`
 *   pool (`dsh-workspaces`, `stg_*`) with zero sandbox spin-up, annotated with local DSH
 *   sidebar mount state (`ctx.workspaceRegistry`).
 * - Materializes remote-only cloud workspaces (created on mobile or another computer) or
 *   brand-new pure-cloud workspaces into a managed local mirror directory
 *   (`~/Documents/deepseek-harness/cloud-workspaces/<key>`), binds the mirror directory to
 *   the exact remote `workspaces/<key>/` prefix (never re-hashing across machines), pulls
 *   initial cloud files via Agentic Storage HTTP API, and registers the workspace directly
 *   into DSH's `workspaceRegistry` so it immediately appears in the DSH sidebar.
 *
 * @module dsh-agent-qoder-cloud-agents/cloud-workspace-catalog
 */

import { realpathSync } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { AgenticStorageClient, AgenticStorageEntry } from './agentic-storage.ts'
import {
  CLOUD_WORKSPACE_METADATA_FILENAME,
  WorkspaceSyncStateStore,
  deriveCloudWorkspaceIdentity,
  reconcileCloudWorkspace,
} from './cloud-workspace-sync.ts'
import {
  QODER_CLOUD_WORKSPACES_NAMESPACE,
  createQoderCloudWorkspacesHostContribution,
  type BoundCloudWorkspacesResult,
  type CloudWorkspaceCatalogEntry,
  type CloudWorkspaceCatalogResult,
  type OpenCloudWorkspaceInput,
  type OpenCloudWorkspaceResult,
} from './cloud-workspace-remote-spec.ts'
import { sha256Hex } from './handoff-workspace.ts'

export type {
  BoundCloudWorkspacesResult,
  CloudWorkspaceCatalogEntry,
  CloudWorkspaceCatalogResult,
  OpenCloudWorkspaceInput,
  OpenCloudWorkspaceResult,
} from './cloud-workspace-remote-spec.ts'

/** Minimal structural view of DSH's host `ctx.workspaceRegistry` service. */
export interface HostWorkspaceEntityLike {
  readonly id: string
  readonly path: string
  readonly title: string
}

export interface HostWorkspaceRegistryLike {
  list(): readonly HostWorkspaceEntityLike[]
  create(path: string, title?: string): Promise<HostWorkspaceEntityLike>
}

interface RemoteWorkspaceAnchorMetadata {
  readonly version: 1
  readonly workspaceKey: string
  readonly title: string
  readonly createdAt: string
}

export function defaultCloudWorkspacesMirrorRoot(): string {
  return join(homedir(), 'Documents', 'deepseek-harness', 'cloud-workspaces')
}

const VALID_REMOTE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/

/**
 * Normalize a user-supplied cloud workspace name into `{ workspaceKey, displayTitle }`.
 * Supports ASCII names (`my-cloud-app` -> `my-cloud-app`) as well as CJK / Unicode titles
 * (`Q4 财务分析` -> `q4-<hash8>`, preserving `"Q4 财务分析"` as `displayTitle`).
 */
export function normalizeCloudWorkspaceName(rawInput: string): {
  readonly workspaceKey: string
  readonly displayTitle: string
} {
  const displayTitle = rawInput.trim().replace(/[\r\n\t]+/g, ' ')
  if (!displayTitle) {
    throw new Error('请输入云端工作区名称。')
  }
  if (displayTitle.includes('/') || displayTitle.includes('\\') || displayTitle === '.' || displayTitle === '..') {
    throw new Error(`云端工作区名称 "${displayTitle}" 不能包含路径分隔符。`)
  }
  const asciiSlug = displayTitle
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '')

  const hasNonAscii = /[^\x20-\x7E]/u.test(displayTitle)
  let workspaceKey: string
  if (asciiSlug && !hasNonAscii && VALID_REMOTE_KEY_RE.test(asciiSlug)) {
    workspaceKey = asciiSlug
  } else {
    const shortHash = sha256Hex(new TextEncoder().encode(displayTitle)).slice(0, 8)
    workspaceKey = asciiSlug ? `${asciiSlug.slice(0, 32)}-${shortHash}` : `ws-${shortHash}`
  }
  return { workspaceKey, displayTitle }
}

function isNotFoundStorageError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'status' in error && (error as { status?: unknown }).status === 404) {
    return true
  }
  const msg = error instanceof Error ? error.message : String(error)
  return /\b404\b/.test(msg)
}

async function isExistingDirectory(absPath: string): Promise<boolean> {
  try {
    return (await stat(absPath)).isDirectory()
  } catch {
    return false
  }
}

export interface CloudWorkspaceCatalogDeps {
  readonly resolveStorage: (signal?: AbortSignal) => Promise<AgenticStorageClient>
  readonly getWorkspaceRegistry: () => HostWorkspaceRegistryLike | undefined
  readonly stateStore: WorkspaceSyncStateStore
  readonly mirrorRootDir?: string
}

export class CloudWorkspaceCatalogManager {
  readonly mirrorRootDir: string

  constructor(private readonly deps: CloudWorkspaceCatalogDeps) {
    this.mirrorRootDir = resolve(deps.mirrorRootDir ?? defaultCloudWorkspacesMirrorRoot())
  }

  /**
   * Synchronously inspect locally bound cloud workspaces (`_bindings.json` + `workspaceRegistry`)
   * with zero remote HTTP requests so sidebar & Hero cloud icons render instantaneously.
   */
  boundWorkspaces(): BoundCloudWorkspacesResult {
    const bindings = this.deps.stateStore.loadBindingsSync()
    const boundPathSet = new Set<string>()
    for (const rawPath of Object.keys(bindings)) {
      boundPathSet.add(rawPath)
      try {
        boundPathSet.add(realpathSync(rawPath))
      } catch {
        boundPathSet.add(resolve(rawPath))
      }
    }
    const workspaceIds: string[] = []
    const registry = this.deps.getWorkspaceRegistry()
    if (registry) {
      for (const ws of registry.list()) {
        let canonical = ws.path
        try {
          canonical = realpathSync(ws.path)
        } catch {
          canonical = resolve(ws.path)
        }
        if (boundPathSet.has(ws.path) || boundPathSet.has(canonical)) {
          workspaceIds.push(String(ws.id))
          boundPathSet.add(ws.path)
          boundPathSet.add(canonical)
        }
      }
    }
    return {
      workspaceIds,
      localPaths: [...boundPathSet],
    }
  }

  private async listRemoteWorkspaceDirectories(
    storage: AgenticStorageClient,
    storageId: string,
    signal?: AbortSignal,
  ): Promise<AgenticStorageEntry[]> {
    const dirs: AgenticStorageEntry[] = []
    let pageToken: string | undefined
    try {
      do {
        const page = await storage.listDirectory(storageId, 'workspaces', {
          limit: 100,
          pageToken,
          signal,
        })
        for (const entry of page.data) {
          if (entry.type === 'directory' && VALID_REMOTE_KEY_RE.test(entry.name)) {
            dirs.push(entry)
          }
        }
        pageToken = page.nextPageToken
      } while (pageToken)
    } catch (error: unknown) {
      if (!isNotFoundStorageError(error)) throw error
    }
    return dirs
  }

  private async tryReadRemoteAnchorTitle(
    storage: AgenticStorageClient,
    storageId: string,
    workspaceKey: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    try {
      const downloaded = await storage.downloadFile(
        storageId,
        `workspaces/${workspaceKey}/${CLOUD_WORKSPACE_METADATA_FILENAME}`,
        signal,
      )
      const parsed = JSON.parse(new TextDecoder().decode(downloaded.bytes)) as Partial<RemoteWorkspaceAnchorMetadata>
      if (typeof parsed.title === 'string' && parsed.title.trim()) {
        return parsed.title.trim()
      }
    } catch {
      // Optional metadata file may not exist on older workspaces created from local folders.
    }
    return undefined
  }

  private collectRegisteredMounts(): Map<
    string,
    { readonly workspaceId: string; readonly path: string; readonly title: string }
  > {
    const registry = this.deps.getWorkspaceRegistry()
    const map = new Map<string, { readonly workspaceId: string; readonly path: string; readonly title: string }>()
    if (!registry) return map
    const localBindings = this.deps.stateStore.loadBindingsSync()
    for (const ws of registry.list()) {
      let canonicalPath: string
      try {
        canonicalPath = realpathSync(ws.path)
      } catch {
        canonicalPath = resolve(ws.path)
      }
      const binding = localBindings[canonicalPath] ?? localBindings[ws.path]
      if (!binding) continue
      if (!map.has(binding.workspaceKey)) {
        map.set(binding.workspaceKey, {
          workspaceId: String(ws.id),
          path: ws.path,
          title: ws.title,
        })
      }
    }
    return map
  }

  async list(signal?: AbortSignal): Promise<CloudWorkspaceCatalogResult> {
    signal?.throwIfAborted()
    const storage = await this.deps.resolveStorage(signal)
    const pool = await storage.ensureWorkspaceStoragePool(signal)
    const remoteDirs = await this.listRemoteWorkspaceDirectories(storage, pool.id, signal)
    const registeredMounts = this.collectRegisteredMounts()
    const localBindings = this.deps.stateStore.loadBindingsSync()
    const bindingTitleByKey = new Map<string, string>()
    for (const rec of Object.values(localBindings)) {
      if (rec.displayTitle && !bindingTitleByKey.has(rec.workspaceKey)) {
        bindingTitleByKey.set(rec.workspaceKey, rec.displayTitle)
      }
    }

    const items: CloudWorkspaceCatalogEntry[] = await Promise.all(
      remoteDirs.map(async dir => {
        const workspaceKey = dir.name
        const mountedInfo = registeredMounts.get(workspaceKey)
        const manifest = await this.deps.stateStore.load(workspaceKey)
        const localKnownTitle = mountedInfo?.title || bindingTitleByKey.get(workspaceKey)
        const remoteTitle = localKnownTitle
          ? undefined
          : await this.tryReadRemoteAnchorTitle(storage, pool.id, workspaceKey, signal)
        const displayTitle = localKnownTitle || remoteTitle || workspaceKey
        return {
          workspaceKey,
          displayTitle,
          storageId: pool.id,
          storagePrefix: `workspaces/${workspaceKey}/`,
          mounted: mountedInfo !== undefined,
          workspaceId: mountedInfo?.workspaceId ?? null,
          localPath: mountedInfo?.path ?? null,
          trackedFileCount: manifest ? Object.keys(manifest.files).length : null,
          lastSyncedAt: manifest?.lastSyncedAt ?? dir.lastModified ?? null,
        }
      }),
    )

    items.sort((a, b) => {
      if (a.mounted !== b.mounted) return a.mounted ? -1 : 1
      const timeA = a.lastSyncedAt ?? ''
      const timeB = b.lastSyncedAt ?? ''
      if (timeA !== timeB) return timeB.localeCompare(timeA)
      return a.displayTitle.localeCompare(b.displayTitle)
    })

    return {
      storageId: pool.id,
      poolName: pool.name,
      mirrorRootDir: this.mirrorRootDir,
      items,
    }
  }

  async openOrCreate(input: OpenCloudWorkspaceInput, signal?: AbortSignal): Promise<OpenCloudWorkspaceResult> {
    signal?.throwIfAborted()
    const storage = await this.deps.resolveStorage(signal)
    const pool = await storage.ensureWorkspaceStoragePool(signal)
    const remoteDirs = await this.listRemoteWorkspaceDirectories(storage, pool.id, signal)
    const existingRemoteSet = new Set(remoteDirs.map(d => d.name))

    let workspaceKey: string
    let displayTitle: string
    const createIfMissing = input.createIfMissing === true

    if (input.workspaceKey?.trim()) {
      const requestedKey = input.workspaceKey.trim()
      if (!VALID_REMOTE_KEY_RE.test(requestedKey)) {
        throw new Error(`非法的云端工作区标识 "${requestedKey}"。`)
      }
      if (!existingRemoteSet.has(requestedKey) && !createIfMissing) {
        throw new Error(
          `云端存储池（${pool.id}）中未找到工作区 "${requestedKey}"。如需新建，请使用「新建云端工作区」或 /workspace new ${requestedKey}。`,
        )
      }
      workspaceKey = requestedKey
      const remoteAnchorTitle = existingRemoteSet.has(requestedKey)
        ? await this.tryReadRemoteAnchorTitle(storage, pool.id, requestedKey, signal)
        : undefined
      displayTitle = input.name?.trim() || remoteAnchorTitle || requestedKey
    } else if (input.name?.trim()) {
      const rawName = input.name.trim()
      // If the user typed an exact existing remote workspaceKey, open it directly!
      if (existingRemoteSet.has(rawName)) {
        workspaceKey = rawName
        displayTitle = (await this.tryReadRemoteAnchorTitle(storage, pool.id, rawName, signal)) || rawName
      } else {
        const normalized = normalizeCloudWorkspaceName(rawName)
        if (!existingRemoteSet.has(normalized.workspaceKey) && !createIfMissing) {
          throw new Error(
            `云端存储池（${pool.id}）中未找到工作区 "${rawName}"。如需新建，请使用 /workspace new ${rawName}。`,
          )
        }
        workspaceKey = normalized.workspaceKey
        displayTitle = normalized.displayTitle
      }
    } else {
      throw new Error('请指定要打开或新建的云端工作区名称。')
    }

    const createdNew = !existingRemoteSet.has(workspaceKey)
    const storagePrefix = `workspaces/${workspaceKey}/`
    const registeredMounts = this.collectRegisteredMounts()
    const existingMount = registeredMounts.get(workspaceKey)

    let canonicalLocalPath: string
    if (existingMount && (await isExistingDirectory(existingMount.path))) {
      canonicalLocalPath = realpathSync(existingMount.path)
      displayTitle = existingMount.title || displayTitle
    } else {
      const boundCwd = this.deps.stateStore.findCwdForWorkspaceKey(workspaceKey)
      if (boundCwd && (await isExistingDirectory(boundCwd))) {
        canonicalLocalPath = realpathSync(boundCwd)
      } else {
        const targetMirrorDir = join(this.mirrorRootDir, workspaceKey)
        await mkdir(targetMirrorDir, { recursive: true })
        canonicalLocalPath = realpathSync(targetMirrorDir)
      }
    }

    const nowIso = new Date().toISOString()
    await this.deps.stateStore.saveBinding(canonicalLocalPath, {
      workspaceKey,
      storagePrefix,
      workspaceName: workspaceKey,
      displayTitle,
      createdAt: nowIso,
    })

    if (createdNew) {
      const anchorPayload: RemoteWorkspaceAnchorMetadata = {
        version: 1,
        workspaceKey,
        title: displayTitle,
        createdAt: nowIso,
      }
      await storage.uploadFile(
        pool.id,
        `${storagePrefix}${CLOUD_WORKSPACE_METADATA_FILENAME}`,
        new TextEncoder().encode(JSON.stringify(anchorPayload, null, 2)),
        'application/json; charset=utf-8',
        signal,
      )
    }

    const identity = deriveCloudWorkspaceIdentity(canonicalLocalPath, {
      stateDir: this.deps.stateStore.stateDir,
    })

    const syncSummary = await reconcileCloudWorkspace({
      identity,
      storage,
      storageId: pool.id,
      stateStore: this.deps.stateStore,
      direction: 'bidirectional',
      signal,
    })

    const registry = this.deps.getWorkspaceRegistry()
    let workspaceId: string | null = existingMount?.workspaceId ?? null
    if (registry) {
      const entity = await registry.create(canonicalLocalPath, displayTitle)
      workspaceId = String(entity.id)
    }

    return {
      workspaceId,
      workspaceKey,
      displayTitle,
      localPath: canonicalLocalPath,
      storageId: pool.id,
      storagePrefix,
      fileCount: syncSummary.totalTrackedFiles,
      downloadedCount: syncSummary.downloaded.length,
      createdNew,
    }
  }
}

const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'

function ensureInvocationAccessor(ctx: Context): void {
  const root = ctx[Context.root]
  if (Object.hasOwn(root.reflect.props, 'invocation')) return
  root.accessor('invocation', { get: () => undefined })
}

/**
 * Cordis Service (`ctx.qoderCloudWorkspaces`) exported across DSH's Typert Gateway
 * so Web & Desktop UI components can list, materialize, and create cloud workspaces.
 */
export class QoderCloudWorkspacesRemoteService extends Service {
  readonly typertRemote: {
    readonly service: QoderCloudWorkspacesRemoteService
    readonly serviceKey: string
    readonly namespace: string
  }

  constructor(
    ctx: Context,
    private readonly catalog: CloudWorkspaceCatalogManager,
  ) {
    super(ctx, QODER_CLOUD_WORKSPACES_NAMESPACE)
    ensureInvocationAccessor(ctx)
    this.typertRemote = Object.freeze({
      service: this,
      serviceKey: QODER_CLOUD_WORKSPACES_NAMESPACE,
      namespace: QODER_CLOUD_WORKSPACES_NAMESPACE,
    })
  }

  protected [Service.init](): void {
    const typert = (
      this.ctx as unknown as {
        get(key: 'typert'): { register(contribution: Record<string, unknown>): () => void } | undefined
      }
    ).get('typert')
    if (typert !== undefined) {
      typert.register(createQoderCloudWorkspacesHostContribution(z))
    }
  }

  async boundWorkspaces(signal?: AbortSignal): Promise<BoundCloudWorkspacesResult> {
    signal?.throwIfAborted()
    return this.catalog.boundWorkspaces()
  }

  async list(signal?: AbortSignal): Promise<CloudWorkspaceCatalogResult> {
    return this.catalog.list(signal)
  }

  async openOrCreate(input: OpenCloudWorkspaceInput, signal?: AbortSignal): Promise<OpenCloudWorkspaceResult> {
    return this.catalog.openOrCreate(input, signal)
  }
}

Object.defineProperty(QoderCloudWorkspacesRemoteService.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: Object.freeze({
    version: 1,
    methods: Object.freeze([
      Object.freeze({ method: 'boundWorkspaces', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'list', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'openOrCreate', invocation: Object.freeze({ kind: 'direct' }) }),
    ]),
  }),
})
