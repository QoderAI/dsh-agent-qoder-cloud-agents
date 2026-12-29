/**
 * Cloud Workspace Catalog, Auto-Registration & Zero-Sandbox File/Skill API Service:
 * - Lists all remote cloud workspaces (`workspaces/<key>/`) in the user's `AgenticStorage`
 *   pool (`dsh-workspaces`, `stg_*`) with zero sandbox spin-up, annotated with local DSH
 *   sidebar mount state (`ctx.workspaceRegistry`).
 * - Materializes remote-only cloud workspaces (created on mobile or another computer) or
 *   brand-new pure-cloud workspaces into a managed local mirror directory
 *   (`~/Documents/deepseek-harness/cloud-workspaces/<key>`).
 * - Provides compute-storage separated, zero-sandbox directory browsing (`listDirectory`),
 *   file viewing (`readFile`), optimistic-concurrency `ETag`-checked online editing/creation
 *   (`writeFile` with local mirror write-through & warm-sandbox cache invalidation), file
 *   deletion (`deleteFile`), and workspace project `Skills` inspection/import (`listSkills`,
 *   `importSkill`) — all with 0 cloud sandbox creations or wakeups.
 *
 * @module dsh-agent-qoder-cloud-agents/cloud-workspace-catalog
 */

import { realpathSync } from 'node:fs'
import { lstat, mkdir, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { normalizeETag, type AgenticStorageClient, type AgenticStorageEntry } from './agentic-storage.ts'
import {
  CLOUD_WORKSPACE_METADATA_FILENAME,
  MAX_AGENTIC_STORAGE_OBJECT_PATH_BYTES,
  WorkspaceSyncStateStore,
  assertSafeLocalTarget,
  deriveCloudWorkspaceIdentity,
  guessContentType,
  pruneEmptyParentDirs,
  reconcileCloudWorkspace,
  shouldExcludeSyncPath,
} from './cloud-workspace-sync.ts'
import {
  discoverCloudWorkspaceContextFromLocal,
  discoverCloudWorkspaceContextFromStorage,
  importHostSkillToCloudWorkspace,
  listHostGlobalSkills,
  type HostSkillRootsOptions,
} from './cloud-workspace-skills.ts'
import {
  QODER_CLOUD_WORKSPACES_NAMESPACE,
  createQoderCloudWorkspacesHostContribution,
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
import { normalizeSafeRelativePath, sha256Hex } from './handoff-workspace.ts'

export type {
  BoundCloudWorkspacesResult,
  CloudWorkspaceCatalogEntry,
  CloudWorkspaceCatalogResult,
  CloudWorkspaceFileNode,
  CloudWorkspaceSkillItemView,
  DeleteCloudWorkspaceFileInput,
  DeleteCloudWorkspaceFileResult,
  HostSkillCandidateView,
  ImportCloudWorkspaceSkillInput,
  ImportCloudWorkspaceSkillResult,
  ListCloudWorkspaceDirectoryInput,
  ListCloudWorkspaceDirectoryResult,
  ListCloudWorkspaceSkillsInput,
  ListCloudWorkspaceSkillsResult,
  OpenCloudWorkspaceInput,
  OpenCloudWorkspaceResult,
  ReadCloudWorkspaceFileInput,
  ReadCloudWorkspaceFileResult,
  WriteCloudWorkspaceFileInput,
  WriteCloudWorkspaceFileResult,
} from './cloud-workspace-remote-spec.ts'

/** Per-file UTF-8 byte cap for browser-based zero-sandbox online viewing and editing (2 MiB). */
export const MAX_CLOUD_WORKSPACE_ONLINE_EDIT_BYTES = 2 * 1024 * 1024

/**
 * Minimal structural view of DSH's host `ctx.workspaceRegistry` service across
 * `0.3.0-rc.*` (storage v2: `ws.path`) and `0.4.x` (storage v3: `ws.defaultEnvironmentId` + `registry.environments`).
 */
export interface HostWorkspaceEntityLike {
  readonly id: string
  readonly path?: string
  readonly defaultEnvironmentId?: string
  readonly title: string
}

export interface HostEnvironmentStoreLike {
  mainDirectory?(id: string): string
  get?(id: string): {
    readonly resources?: ReadonlyArray<{ readonly kind?: string; readonly path?: string }>
  } | undefined
}

export interface HostWorkspaceRegistryLike {
  readonly environments?: HostEnvironmentStoreLike
  list(): readonly HostWorkspaceEntityLike[]
  create(path: string, title?: string): Promise<HostWorkspaceEntityLike>
}

export function resolveHostWorkspacePath(
  registry: HostWorkspaceRegistryLike,
  ws: HostWorkspaceEntityLike,
): string | undefined {
  if (typeof ws.path === 'string' && ws.path.trim().length > 0) {
    return ws.path.trim()
  }
  const envId = ws.defaultEnvironmentId
  if (typeof envId === 'string' && envId.length > 0 && registry.environments) {
    try {
      if (typeof registry.environments.mainDirectory === 'function') {
        const dir = registry.environments.mainDirectory(envId)
        if (typeof dir === 'string' && dir.trim().length > 0) return dir.trim()
      }
    } catch {
      // Fall through to `environments.get` if `mainDirectory` throws `EnvironmentUnknownError`.
    }
    try {
      const env = registry.environments.get?.(envId)
      const dir = env?.resources?.[0]?.path
      if (typeof dir === 'string' && dir.trim().length > 0) return dir.trim()
    } catch {
      // Ignore lookup failure.
    }
  }
  return undefined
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

function assertValidWorkspaceKey(rawKey: string): string {
  const trimmed = rawKey.trim()
  if (!VALID_REMOTE_KEY_RE.test(trimmed)) {
    throw new Error(`非法的云端工作区标识 "${rawKey}"。`)
  }
  return trimmed
}

function normalizeOptionalSubdir(rawDir?: string): string {
  const trimmed = (rawDir ?? '').trim().replace(/^\/+|\/+$/g, '')
  if (!trimmed) return ''
  return normalizeSafeRelativePath(trimmed)
}

function assertEditableRelativePath(rawFilePath: string): string {
  const relPath = normalizeSafeRelativePath(rawFilePath)
  const fileName = basename(relPath)
  if (fileName === CLOUD_WORKSPACE_METADATA_FILENAME || fileName === '.qoder-handoff-baseline.json') {
    throw new Error(`路径 "${relPath}" 为云工作区内部元数据文件，不支持直接修改。`)
  }
  if (shouldExcludeSyncPath(relPath)) {
    throw new Error(`路径 "${relPath}" 属于受保护密钥或排除目录（如 .env / .git / node_modules），不支持上传到云端工作区。`)
  }
  return relPath
}

function decodeEditableUtf8(bytes: Uint8Array): string | null {
  for (let i = 0; i < Math.min(bytes.byteLength, 8192); i++) {
    if (bytes[i] === 0) return null
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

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
  readonly hostSkillRoots?: HostSkillRootsOptions
  readonly onExternalMutation?: (workspaceKey: string) => void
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
    const pathBindings: Record<string, { workspaceKey: string; displayTitle: string }> = {}
    for (const [rawPath, rec] of Object.entries(bindings)) {
      const entry = {
        workspaceKey: rec.workspaceKey,
        displayTitle: rec.displayTitle || rec.workspaceName || rec.workspaceKey,
      }
      boundPathSet.add(rawPath)
      pathBindings[rawPath] = entry
      try {
        const canonical = realpathSync(rawPath)
        boundPathSet.add(canonical)
        pathBindings[canonical] = entry
      } catch {
        const resolved = resolve(rawPath)
        boundPathSet.add(resolved)
        pathBindings[resolved] = entry
      }
    }
    const workspaceIds: string[] = []
    const registry = this.deps.getWorkspaceRegistry()
    if (registry) {
      for (const ws of registry.list()) {
        const wsPath = resolveHostWorkspacePath(registry, ws)
        if (!wsPath) continue
        let canonical = wsPath
        try {
          canonical = realpathSync(wsPath)
        } catch {
          canonical = resolve(wsPath)
        }
        if (boundPathSet.has(wsPath) || boundPathSet.has(canonical)) {
          workspaceIds.push(String(ws.id))
          boundPathSet.add(wsPath)
          boundPathSet.add(canonical)
          const existing = pathBindings[canonical] ?? pathBindings[wsPath]
          if (existing) {
            const enriched = {
              workspaceKey: existing.workspaceKey,
              displayTitle: ws.title || existing.displayTitle,
            }
            pathBindings[wsPath] = enriched
            pathBindings[canonical] = enriched
          }
        }
      }
    }
    return {
      workspaceIds,
      localPaths: [...boundPathSet],
      pathBindings,
    }
  }

  /** Find the canonical local mirror path if `workspaceKey` is already mounted on this host. */
  resolveMountedLocalPath(workspaceKey: string): string | undefined {
    const mounted = this.collectRegisteredMounts().get(workspaceKey)
    if (mounted?.path) return mounted.path
    return this.deps.stateStore.findCwdForWorkspaceKey(workspaceKey)
  }

  /** Find the `workspaceKey` bound to a given local `cwd` (if explicitly bound). */
  resolveWorkspaceKeyForCwd(cwd?: string): string | undefined {
    const trimmed = cwd?.trim()
    if (!trimmed) return undefined
    let canonical: string
    try {
      canonical = realpathSync(trimmed)
    } catch {
      canonical = resolve(trimmed)
    }
    const bindings = this.deps.stateStore.loadBindingsSync()
    return (bindings[canonical] ?? bindings[trimmed])?.workspaceKey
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
      const wsPath = resolveHostWorkspacePath(registry, ws)
      if (!wsPath) continue
      let canonicalPath: string
      try {
        canonicalPath = realpathSync(wsPath)
      } catch {
        canonicalPath = resolve(wsPath)
      }
      const binding = localBindings[canonicalPath] ?? localBindings[wsPath]
      if (!binding) continue
      if (!map.has(binding.workspaceKey)) {
        map.set(binding.workspaceKey, {
          workspaceId: String(ws.id),
          path: wsPath,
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
      const requestedKey = assertValidWorkspaceKey(input.workspaceKey)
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

  // ===========================================================================
  // Zero-Sandbox Cloud Workspace File & Skill Operations (0 Sandbox Wakeups!)
  // ===========================================================================

  private async inspectRemoteFileEntry(
    storage: AgenticStorageClient,
    storageId: string,
    workspaceKey: string,
    relPath: string,
    signal?: AbortSignal,
  ): Promise<AgenticStorageEntry | undefined> {
    const slashIdx = relPath.lastIndexOf('/')
    const parentRelDir = slashIdx >= 0 ? relPath.slice(0, slashIdx) : ''
    const fileName = slashIdx >= 0 ? relPath.slice(slashIdx + 1) : relPath
    const storageDir = parentRelDir ? `workspaces/${workspaceKey}/${parentRelDir}` : `workspaces/${workspaceKey}`
    let pageToken: string | undefined
    try {
      do {
        const page = await storage.listDirectory(storageId, storageDir, {
          limit: 100,
          pageToken,
          signal,
        })
        const found = page.data.find(entry => entry.type === 'file' && entry.name === fileName)
        if (found) return found
        pageToken = page.nextPageToken
      } while (pageToken)
    } catch (error: unknown) {
      if (!isNotFoundStorageError(error)) throw error
    }
    return undefined
  }

  async listDirectory(
    input: ListCloudWorkspaceDirectoryInput,
    signal?: AbortSignal,
  ): Promise<ListCloudWorkspaceDirectoryResult> {
    signal?.throwIfAborted()
    const workspaceKey = assertValidWorkspaceKey(input.workspaceKey)
    const dirPath = normalizeOptionalSubdir(input.dirPath)
    const storage = await this.deps.resolveStorage(signal)
    const pool = await storage.ensureWorkspaceStoragePool(signal)
    const targetStorageDir = dirPath ? `workspaces/${workspaceKey}/${dirPath}` : `workspaces/${workspaceKey}`
    const workspaceRootPrefix = `workspaces/${workspaceKey}/`

    let rawEntries: readonly AgenticStorageEntry[] = []
    let nextPageToken: string | null = null
    try {
      const page = await storage.listDirectory(pool.id, targetStorageDir, {
        limit: input.limit ?? 100,
        pageToken: input.pageToken,
        signal,
      })
      rawEntries = page.data
      nextPageToken = page.nextPageToken ?? null
    } catch (error: unknown) {
      if (!isNotFoundStorageError(error)) throw error
    }

    const entries: CloudWorkspaceFileNode[] = []
    for (const item of rawEntries) {
      if (!item.name) continue
      if (item.name === CLOUD_WORKSPACE_METADATA_FILENAME || item.name === '.qoder-handoff-baseline.json') {
        continue
      }
      const cleanPath = item.path.replace(/^\/+|\/+$/g, '')
      const relPath = cleanPath.startsWith(workspaceRootPrefix)
        ? cleanPath.slice(workspaceRootPrefix.length)
        : dirPath
          ? `${dirPath}/${item.name}`
          : item.name
      entries.push({
        name: item.name,
        relPath,
        type: item.type,
        size: item.type === 'file' ? (item.size ?? 0) : null,
        etag: item.type === 'file' ? (normalizeETag(item.etag) || null) : null,
        lastModified: item.lastModified ?? null,
      })
    }

    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
      return a.name.localeCompare(b.name)
    })

    return {
      workspaceKey,
      storageId: pool.id,
      dirPath,
      entries,
      nextPageToken,
    }
  }

  async readFile(
    input: ReadCloudWorkspaceFileInput,
    signal?: AbortSignal,
  ): Promise<ReadCloudWorkspaceFileResult> {
    signal?.throwIfAborted()
    const workspaceKey = assertValidWorkspaceKey(input.workspaceKey)
    const relPath = assertEditableRelativePath(input.filePath)
    const storage = await this.deps.resolveStorage(signal)
    const pool = await storage.ensureWorkspaceStoragePool(signal)
    const fullStoragePath = `workspaces/${workspaceKey}/${relPath}`

    // Pre-check size via directory listing if > 2 MiB so we never buffer a 400 MiB binary into memory.
    const meta = await this.inspectRemoteFileEntry(storage, pool.id, workspaceKey, relPath, signal)
    if (meta && typeof meta.size === 'number' && meta.size > MAX_CLOUD_WORKSPACE_ONLINE_EDIT_BYTES) {
      return {
        workspaceKey,
        storageId: pool.id,
        filePath: relPath,
        editable: false,
        nonEditableReason: 'too-large',
        content: null,
        size: meta.size,
        etag: normalizeETag(meta.etag),
        contentType: guessContentType(relPath),
      }
    }

    const dl = await storage.downloadFile(pool.id, fullStoragePath, signal)
    const etag = normalizeETag(dl.etag || meta?.etag)
    if (dl.bytes.byteLength > MAX_CLOUD_WORKSPACE_ONLINE_EDIT_BYTES) {
      return {
        workspaceKey,
        storageId: pool.id,
        filePath: relPath,
        editable: false,
        nonEditableReason: 'too-large',
        content: null,
        size: dl.bytes.byteLength,
        etag,
        contentType: dl.contentType ?? null,
      }
    }

    const decoded = decodeEditableUtf8(dl.bytes)
    if (decoded === null) {
      return {
        workspaceKey,
        storageId: pool.id,
        filePath: relPath,
        editable: false,
        nonEditableReason: 'binary',
        content: null,
        size: dl.bytes.byteLength,
        etag,
        contentType: dl.contentType ?? null,
      }
    }

    return {
      workspaceKey,
      storageId: pool.id,
      filePath: relPath,
      editable: true,
      nonEditableReason: null,
      content: decoded,
      size: dl.bytes.byteLength,
      etag,
      contentType: dl.contentType ?? guessContentType(relPath),
    }
  }

  async writeFile(
    input: WriteCloudWorkspaceFileInput,
    signal?: AbortSignal,
  ): Promise<WriteCloudWorkspaceFileResult> {
    signal?.throwIfAborted()
    const workspaceKey = assertValidWorkspaceKey(input.workspaceKey)
    const relPath = assertEditableRelativePath(input.filePath)
    const storagePrefix = `workspaces/${workspaceKey}/`
    const fullStoragePath = `${storagePrefix}${relPath}`
    if (Buffer.byteLength(fullStoragePath, 'utf8') > MAX_AGENTIC_STORAGE_OBJECT_PATH_BYTES) {
      throw new Error(`文件路径长度超过 Agentic Storage ${MAX_AGENTIC_STORAGE_OBJECT_PATH_BYTES} 字节上限。`)
    }
    const bytes = new TextEncoder().encode(input.content)
    if (bytes.byteLength > MAX_CLOUD_WORKSPACE_ONLINE_EDIT_BYTES) {
      throw new Error(
        `在线编辑单文件大小不能超过 ${(MAX_CLOUD_WORKSPACE_ONLINE_EDIT_BYTES / (1024 * 1024)).toFixed(0)} MiB。`,
      )
    }

    const storage = await this.deps.resolveStorage(signal)
    const pool = await storage.ensureWorkspaceStoragePool(signal)

    // Optimistic concurrency check (`If-Match` / `createOnly`) with 0 sandbox wakeups.
    if (input.createOnly === true || input.expectedEtag !== undefined) {
      const existing = await this.inspectRemoteFileEntry(storage, pool.id, workspaceKey, relPath, signal)
      const currentEtag = existing ? normalizeETag(existing.etag) : null

      const loadLatestPreview = async (): Promise<string | null> => {
        if (!existing || (existing.size ?? 0) > MAX_CLOUD_WORKSPACE_ONLINE_EDIT_BYTES) return null
        try {
          const dl = await storage.downloadFile(pool.id, fullStoragePath, signal)
          return decodeEditableUtf8(dl.bytes)
        } catch {
          return null
        }
      }

      if (input.createOnly === true && existing !== undefined) {
        return {
          status: 'conflict',
          workspaceKey,
          storageId: pool.id,
          filePath: relPath,
          size: existing.size ?? 0,
          etag: currentEtag,
          localMirrored: false,
          conflictReason: 'already-exists',
          currentContent: await loadLatestPreview(),
        }
      }

      if (input.expectedEtag !== undefined) {
        const expected = normalizeETag(input.expectedEtag)
        if (expected === '' && existing !== undefined) {
          return {
            status: 'conflict',
            workspaceKey,
            storageId: pool.id,
            filePath: relPath,
            size: existing.size ?? 0,
            etag: currentEtag,
            localMirrored: false,
            conflictReason: 'already-exists',
            currentContent: await loadLatestPreview(),
          }
        }
        if (expected !== '' && existing === undefined) {
          return {
            status: 'conflict',
            workspaceKey,
            storageId: pool.id,
            filePath: relPath,
            size: 0,
            etag: null,
            localMirrored: false,
            conflictReason: 'deleted-remotely',
            currentContent: null,
          }
        }
        if (expected !== '' && existing !== undefined && currentEtag !== expected) {
          return {
            status: 'conflict',
            workspaceKey,
            storageId: pool.id,
            filePath: relPath,
            size: existing.size ?? 0,
            etag: currentEtag,
            localMirrored: false,
            conflictReason: 'etag-mismatch',
            currentContent: await loadLatestPreview(),
          }
        }
      }
    }

    const uploaded = await storage.uploadFile(
      pool.id,
      fullStoragePath,
      bytes,
      guessContentType(relPath),
      signal,
    )
    const newEtag = normalizeETag(uploaded.etag)

    // Write-through to local mirror directory (if mounted on this machine) & update baseline manifest
    // so both local tools/viewers and warm FUSE sandboxes observe the edit immediately.
    let localMirrored = false
    const localMirrorCwd = this.resolveMountedLocalPath(workspaceKey)
    if (localMirrorCwd && (await isExistingDirectory(localMirrorCwd))) {
      const canonicalCwd = realpathSync(localMirrorCwd)
      const targetAbs = await assertSafeLocalTarget(canonicalCwd, relPath)
      await mkdir(dirname(targetAbs), { recursive: true })
      await writeFile(targetAbs, bytes)
      const st = await lstat(targetAbs)
      const prevManifest = await this.deps.stateStore.load(workspaceKey)
      const nextFiles = prevManifest ? { ...prevManifest.files } : {}
      nextFiles[relPath] = {
        sha256: sha256Hex(bytes),
        etag: newEtag,
        size: st.size,
        mtimeMs: st.mtimeMs,
      }
      await this.deps.stateStore.save({
        version: 1,
        workspaceKey,
        cwd: canonicalCwd,
        storageId: pool.id,
        prefix: storagePrefix,
        epoch: (prevManifest?.epoch ?? 0) + 1,
        lastSyncedAt: new Date().toISOString(),
        files: nextFiles,
      })
      localMirrored = true
    }

    this.deps.onExternalMutation?.(workspaceKey)

    return {
      status: 'saved',
      workspaceKey,
      storageId: pool.id,
      filePath: relPath,
      size: bytes.byteLength,
      etag: newEtag || null,
      localMirrored,
      conflictReason: null,
      currentContent: null,
    }
  }

  async deleteFile(
    input: DeleteCloudWorkspaceFileInput,
    signal?: AbortSignal,
  ): Promise<DeleteCloudWorkspaceFileResult> {
    signal?.throwIfAborted()
    const workspaceKey = assertValidWorkspaceKey(input.workspaceKey)
    const relPath = assertEditableRelativePath(input.filePath)
    const storagePrefix = `workspaces/${workspaceKey}/`
    const fullStoragePath = `${storagePrefix}${relPath}`
    const storage = await this.deps.resolveStorage(signal)
    const pool = await storage.ensureWorkspaceStoragePool(signal)

    if (input.expectedEtag !== undefined) {
      const expected = normalizeETag(input.expectedEtag)
      if (expected !== '') {
        const existing = await this.inspectRemoteFileEntry(storage, pool.id, workspaceKey, relPath, signal)
        const currentEtag = existing ? normalizeETag(existing.etag) : null
        if (existing && currentEtag !== expected) {
          return {
            status: 'conflict',
            workspaceKey,
            filePath: relPath,
            deletedCount: 0,
            localMirrored: false,
            currentEtag,
          }
        }
      }
    }

    const deletedCount = await storage.deleteFile(pool.id, fullStoragePath, signal)

    let localMirrored = false
    const localMirrorCwd = this.resolveMountedLocalPath(workspaceKey)
    if (localMirrorCwd && (await isExistingDirectory(localMirrorCwd))) {
      const canonicalCwd = realpathSync(localMirrorCwd)
      const targetAbs = await assertSafeLocalTarget(canonicalCwd, relPath)
      await unlink(targetAbs).catch(() => {})
      await pruneEmptyParentDirs(canonicalCwd, targetAbs)
      const prevManifest = await this.deps.stateStore.load(workspaceKey)
      if (prevManifest) {
        const nextFiles = { ...prevManifest.files }
        delete nextFiles[relPath]
        await this.deps.stateStore.save({
          ...prevManifest,
          epoch: prevManifest.epoch + 1,
          lastSyncedAt: new Date().toISOString(),
          files: nextFiles,
        })
      }
      localMirrored = true
    }

    this.deps.onExternalMutation?.(workspaceKey)

    return {
      status: 'deleted',
      workspaceKey,
      filePath: relPath,
      deletedCount,
      localMirrored,
      currentEtag: null,
    }
  }

  async listSkills(
    input: ListCloudWorkspaceSkillsInput,
    signal?: AbortSignal,
  ): Promise<ListCloudWorkspaceSkillsResult> {
    signal?.throwIfAborted()
    const workspaceKey = assertValidWorkspaceKey(input.workspaceKey)
    const localMirrorCwd = this.resolveMountedLocalPath(workspaceKey)
    let discovered
    if (localMirrorCwd && (await isExistingDirectory(localMirrorCwd))) {
      discovered = await discoverCloudWorkspaceContextFromLocal(realpathSync(localMirrorCwd))
    } else {
      const storage = await this.deps.resolveStorage(signal)
      const pool = await storage.ensureWorkspaceStoragePool(signal)
      discovered = await discoverCloudWorkspaceContextFromStorage(
        storage,
        pool.id,
        `workspaces/${workspaceKey}/`,
        undefined,
        signal,
      )
    }
    const existingSet = new Set(discovered.skills.map(s => s.name.toLowerCase()))
    const hostSkills = await listHostGlobalSkills(existingSet, this.deps.hostSkillRoots)
    return {
      workspaceKey,
      instructionFiles: discovered.instructionFiles.map(f => f.relPath),
      workspaceSkills: discovered.skills.map(s => ({
        name: s.name,
        description: s.description,
        source: s.source,
        relPath: s.relPath,
        sandboxPath: s.sandboxPath,
      })),
      hostSkills: hostSkills.map(h => ({
        name: h.name,
        description: h.description,
        source: h.source,
        alreadyInWorkspace: h.alreadyInWorkspace,
      })),
    }
  }

  async importSkill(
    input: ImportCloudWorkspaceSkillInput,
    signal?: AbortSignal,
  ): Promise<ImportCloudWorkspaceSkillResult> {
    signal?.throwIfAborted()
    const workspaceKey = assertValidWorkspaceKey(input.workspaceKey)
    const storage = await this.deps.resolveStorage(signal)
    const pool = await storage.ensureWorkspaceStoragePool(signal)
    const localMirrorCwd = this.resolveMountedLocalPath(workspaceKey)
    const imported = await importHostSkillToCloudWorkspace({
      skillName: input.skillName,
      workspaceKey,
      storage,
      storageId: pool.id,
      localMirrorCwd,
      stateStore: this.deps.stateStore,
      hostSkillRoots: this.deps.hostSkillRoots,
      signal,
    })
    this.deps.onExternalMutation?.(workspaceKey)
    return {
      workspaceKey,
      skillName: imported.skillName,
      sandboxSkillPath: imported.sandboxSkillPath,
      uploadedFileCount: imported.uploadedFiles.length,
      totalBytes: imported.totalBytes,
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
 * so Web & Desktop UI components can list, materialize, create, browse, edit, and import
 * skills into cloud workspaces with zero sandbox wakeups.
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

  async listDirectory(
    input: ListCloudWorkspaceDirectoryInput,
    signal?: AbortSignal,
  ): Promise<ListCloudWorkspaceDirectoryResult> {
    return this.catalog.listDirectory(input, signal)
  }

  async readFile(
    input: ReadCloudWorkspaceFileInput,
    signal?: AbortSignal,
  ): Promise<ReadCloudWorkspaceFileResult> {
    return this.catalog.readFile(input, signal)
  }

  async writeFile(
    input: WriteCloudWorkspaceFileInput,
    signal?: AbortSignal,
  ): Promise<WriteCloudWorkspaceFileResult> {
    return this.catalog.writeFile(input, signal)
  }

  async deleteFile(
    input: DeleteCloudWorkspaceFileInput,
    signal?: AbortSignal,
  ): Promise<DeleteCloudWorkspaceFileResult> {
    return this.catalog.deleteFile(input, signal)
  }

  async listSkills(
    input: ListCloudWorkspaceSkillsInput,
    signal?: AbortSignal,
  ): Promise<ListCloudWorkspaceSkillsResult> {
    return this.catalog.listSkills(input, signal)
  }

  async importSkill(
    input: ImportCloudWorkspaceSkillInput,
    signal?: AbortSignal,
  ): Promise<ImportCloudWorkspaceSkillResult> {
    return this.catalog.importSkill(input, signal)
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
      Object.freeze({ method: 'listDirectory', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'readFile', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'writeFile', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'deleteFile', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'listSkills', invocation: Object.freeze({ kind: 'direct' }) }),
      Object.freeze({ method: 'importSkill', invocation: Object.freeze({ kind: 'direct' }) }),
    ]),
  }),
})
