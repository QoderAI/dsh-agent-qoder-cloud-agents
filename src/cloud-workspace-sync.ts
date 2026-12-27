/**
 * Stage 3 Cloud-Primary Synchronized Workspace Engine:
 * - Maps `1 User : M Workspaces : N Sessions per Workspace` onto a single per-user
 *   `AgenticStorage` pool (`stg_*`) with `M` isolated directory prefixes (`workspaces/<key>/`)
 *   mounted inside cloud sandboxes at `/mnt/buckets/workspace`.
 * - Performs zero-sandbox three-way bidirectional sync (`ETag` + `SHA-256`) between local `cwd`
 *   and `workspaces/<key>/` with conflict-copy protection (`*.qoder-cloud-conflict`).
 * - Coordinates `N` concurrent sessions inside the same workspace via FIFO turn write leases
 *   plus a post-turn VFS write-back barrier (`1.5s` covering `VFSWriteBack: 1s`).
 *
 * @module dsh-agent-qoder-cloud-agents/cloud-workspace-sync
 */

import { execFile } from 'node:child_process'
import { readFileSync, realpathSync, watch, type FSWatcher } from 'node:fs'
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { z } from 'zod'
import {
  normalizeETag,
  type AgenticStorageClient,
  type AgenticStorageRemoteFile,
} from './agentic-storage.ts'
import {
  CLOUD_WORKSPACE_MOUNT_DIR,
  DEFAULT_SANDBOX_DIR_CACHE_TTL_MS,
  DEFAULT_VFS_WRITEBACK_BARRIER_MS,
} from './constants.ts'
import { normalizeSafeRelativePath, sha256Hex } from './handoff-workspace.ts'

const execFileAsync = promisify(execFile)

/** Default per-file byte limit for automatic background sync (32 MiB; CAS HTTP cap is 500 MiB). */
export const MAX_CLOUD_WORKSPACE_SINGLE_FILE_BYTES = 32 * 1024 * 1024
/** Agentic Storage relative object path byte cap enforced by CAS (`entries.go:maxPathBytes`). */
export const MAX_AGENTIC_STORAGE_OBJECT_PATH_BYTES = 1024
/** Suffix written alongside local files when both local and cloud modified the same file concurrently. */
export const CLOUD_CONFLICT_SUFFIX = '.qoder-cloud-conflict'
/** Hidden remote anchor metadata file stored inside cloud-created workspaces (`workspaces/<key>/.qoder-cloud-workspace.json`). */
export const CLOUD_WORKSPACE_METADATA_FILENAME = '.qoder-cloud-workspace.json'
const BINDINGS_REGISTRY_FILENAME = '_bindings.json'

const HEAVY_SKIP_EXT_RE = /\.(?:mp4|mov|webm|mkv|avi|zip|tar|gz|tgz|bz2|xz|7z|dmg|pkg|iso|exe|dll|so|dylib|whl|jar|war)$/i

const ALWAYS_EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  '.worktrees',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  'dist',
  'build',
  'target',
  'coverage',
  '__pycache__',
  '.pytest_cache',
  '.ruff_cache',
  '.mypy_cache',
  '.tox',
  '.venv',
  'venv',
])

const SECRET_FILENAMES = new Set([
  '.env',
  '.env.local',
  '.env.development',
  '.env.Development',
  '.env.production',
  '.env.staging',
  '.env.test.local',
  'id_rsa',
  'id_ed25519',
])

const SECRET_EXT_RE = /\.(?:pem|key|p12|pfx)$/i

export interface CloudWorkspaceIdentity {
  readonly workspaceKey: string
  readonly workspaceName: string
  readonly canonicalCwd?: string
  readonly storagePrefix: string
  readonly environmentName: string
  readonly mountDir: string
}

export interface WorkspacePrefixBindingRecord {
  readonly workspaceKey: string
  readonly storagePrefix: string
  readonly workspaceName: string
  readonly displayTitle?: string
  readonly createdAt: string
}

const workspacePrefixBindingSchema = z.object({
  workspaceKey: z.string().min(1),
  storagePrefix: z.string().min(1),
  workspaceName: z.string().min(1),
  displayTitle: z.string().optional(),
  createdAt: z.string().min(1),
})

const workspacePrefixBindingsMapSchema = z.record(z.string(), workspacePrefixBindingSchema)

function defaultWorkspaceSyncStateDir(): string {
  return join(homedir(), '.dsh', 'storages', 'qoder-cloud-workspaces')
}

function loadBindingsFromDirSync(stateDir: string): Record<string, WorkspacePrefixBindingRecord> {
  try {
    const raw = readFileSync(join(stateDir, BINDINGS_REGISTRY_FILENAME), 'utf8')
    const parsed = workspacePrefixBindingsMapSchema.safeParse(JSON.parse(raw))
    return parsed.success ? parsed.data : {}
  } catch {
    return {}
  }
}

function sanitizeEnvironmentName(workspaceKey: string): string {
  const clean = workspaceKey
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44)
  return `dsh-cloud-ws-${clean || 'workspace'}`
}

export function deriveCloudWorkspaceIdentity(
  cwd?: string,
  options?: { readonly stateDir?: string },
): CloudWorkspaceIdentity {
  const trimmed = cwd?.trim()
  if (!trimmed) {
    return {
      workspaceKey: 'cloud-default',
      workspaceName: 'cloud-default',
      storagePrefix: 'workspaces/cloud-default/',
      environmentName: 'dsh-cloud-ws-cloud-default',
      mountDir: CLOUD_WORKSPACE_MOUNT_DIR,
    }
  }
  let canonicalCwd: string
  try {
    canonicalCwd = realpathSync(trimmed)
  } catch {
    canonicalCwd = resolve(trimmed)
  }
  const bindings = loadBindingsFromDirSync(options?.stateDir ?? defaultWorkspaceSyncStateDir())
  const explicit = bindings[canonicalCwd]
  if (explicit) {
    const normalizedPrefix = explicit.storagePrefix.endsWith('/')
      ? explicit.storagePrefix
      : `${explicit.storagePrefix}/`
    return {
      workspaceKey: explicit.workspaceKey,
      workspaceName: explicit.workspaceName || explicit.workspaceKey,
      canonicalCwd,
      storagePrefix: normalizedPrefix,
      environmentName: sanitizeEnvironmentName(explicit.workspaceKey),
      mountDir: CLOUD_WORKSPACE_MOUNT_DIR,
    }
  }
  const rawBase = basename(canonicalCwd)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const workspaceName = (rawBase || 'workspace').slice(0, 28).replace(/-+$/g, '') || 'workspace'
  const hash12 = sha256Hex(new TextEncoder().encode(canonicalCwd)).slice(0, 12)
  const workspaceKey = `${workspaceName}-${hash12}`
  return {
    workspaceKey,
    workspaceName,
    canonicalCwd,
    storagePrefix: `workspaces/${workspaceKey}/`,
    environmentName: sanitizeEnvironmentName(workspaceKey),
    mountDir: CLOUD_WORKSPACE_MOUNT_DIR,
  }
}

export function shouldExcludeSyncPath(relPosixPath: string): boolean {
  const segments = relPosixPath.split('/')
  for (let i = 0; i < segments.length - 1; i++) {
    if (ALWAYS_EXCLUDED_DIRS.has(segments[i]!)) return true
  }
  const fileName = segments.at(-1)!
  if (
    fileName === '.DS_Store' ||
    fileName === '.qoder-handoff-baseline.json' ||
    fileName === CLOUD_WORKSPACE_METADATA_FILENAME ||
    fileName.endsWith('.qoder-cloud') ||
    fileName.endsWith(CLOUD_CONFLICT_SUFFIX) ||
    SECRET_FILENAMES.has(fileName) ||
    SECRET_EXT_RE.test(fileName)
  ) {
    return true
  }
  return false
}

const syncedFileBaselineSchema = z.object({
  sha256: z.string(),
  etag: z.string(),
  size: z.number().int(),
  mtimeMs: z.number(),
})

export type SyncedFileBaseline = z.infer<typeof syncedFileBaselineSchema>

export const workspaceSyncManifestSchema = z.object({
  version: z.literal(1),
  workspaceKey: z.string().min(1),
  cwd: z.string().optional(),
  storageId: z.string().min(1),
  prefix: z.string().min(1),
  epoch: z.number().int().nonnegative(),
  lastSyncedAt: z.string().min(1),
  files: z.record(z.string(), syncedFileBaselineSchema),
})

export type WorkspaceSyncManifest = z.infer<typeof workspaceSyncManifestSchema>

export type SyncDirection = 'bidirectional' | 'push' | 'pull'

export interface CloudWorkspaceSyncSummary {
  readonly workspaceKey: string
  readonly storageId: string
  readonly prefix: string
  readonly epoch: number
  readonly uploaded: readonly string[]
  readonly downloaded: readonly string[]
  readonly deletedRemote: readonly string[]
  readonly deletedLocal: readonly string[]
  readonly conflicts: readonly string[]
  readonly unresolvedConflicts: readonly string[]
  readonly skipped: readonly string[]
  readonly totalTrackedFiles: number
  readonly syncedAt: string
}

let tempWriteSeq = 0

export class WorkspaceSyncStateStore {
  readonly stateDir: string

  constructor(stateDir?: string) {
    this.stateDir = stateDir ?? defaultWorkspaceSyncStateDir()
  }

  private manifestPath(workspaceKey: string): string {
    const safeKey = workspaceKey.replace(/[^a-zA-Z0-9._-]+/g, '_')
    return join(this.stateDir, `${safeKey}.json`)
  }

  private bindingsPath(): string {
    return join(this.stateDir, BINDINGS_REGISTRY_FILENAME)
  }

  loadBindingsSync(): Record<string, WorkspacePrefixBindingRecord> {
    return loadBindingsFromDirSync(this.stateDir)
  }

  hasExplicitBinding(cwd?: string): boolean {
    const trimmed = cwd?.trim()
    if (!trimmed) return false
    let canonicalCwd: string
    try {
      canonicalCwd = realpathSync(trimmed)
    } catch {
      canonicalCwd = resolve(trimmed)
    }
    return Object.hasOwn(this.loadBindingsSync(), canonicalCwd)
  }

  findCwdForWorkspaceKey(workspaceKey: string): string | undefined {
    const bindings = this.loadBindingsSync()
    for (const [cwd, record] of Object.entries(bindings)) {
      if (record.workspaceKey === workspaceKey) return cwd
    }
    return undefined
  }

  async saveBinding(canonicalCwd: string, record: WorkspacePrefixBindingRecord): Promise<void> {
    await mkdir(this.stateDir, { recursive: true })
    const current = this.loadBindingsSync()
    const next: Record<string, WorkspacePrefixBindingRecord> = {
      ...current,
      [canonicalCwd]: record,
    }
    const target = this.bindingsPath()
    const tmp = `${target}.tmp-${process.pid}-${++tempWriteSeq}`
    await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8')
    await rename(tmp, target)
  }

  async load(workspaceKey: string): Promise<WorkspaceSyncManifest | undefined> {
    try {
      const raw = await readFile(this.manifestPath(workspaceKey), 'utf8')
      const parsed = workspaceSyncManifestSchema.safeParse(JSON.parse(raw))
      return parsed.success ? parsed.data : undefined
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return undefined
      return undefined
    }
  }

  async save(manifest: WorkspaceSyncManifest): Promise<void> {
    await mkdir(this.stateDir, { recursive: true })
    const target = this.manifestPath(manifest.workspaceKey)
    const tmp = `${target}.tmp-${process.pid}-${++tempWriteSeq}`
    await writeFile(tmp, JSON.stringify(manifest, null, 2), 'utf8')
    await rename(tmp, target)
  }
}

interface LocalFileEntry {
  readonly relPath: string
  readonly absPath: string
  readonly size: number
  readonly mtimeMs: number
  sha256?: string
  bytes?: Uint8Array
}

async function tryListGitCandidatePaths(cwd: string, signal?: AbortSignal): Promise<string[] | undefined> {
  try {
    const check = await execFileAsync('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'], {
      signal,
      timeout: 4_000,
    })
    if (check.stdout.trim() !== 'true') return undefined
    const listed = await execFileAsync(
      'git',
      ['-C', cwd, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, signal, timeout: 12_000 },
    )
    return Array.from(new Set(listed.stdout.toString('utf8').split('\0').filter(Boolean)))
  } catch {
    return undefined
  }
}

async function walkCandidatePaths(rootDir: string, signal?: AbortSignal): Promise<string[]> {
  const out: string[] = []
  async function visit(relPrefix: string): Promise<void> {
    signal?.throwIfAborted()
    const absDir = relPrefix ? join(rootDir, relPrefix) : rootDir
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return
      throw error
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (ALWAYS_EXCLUDED_DIRS.has(entry.name)) continue
        await visit(rel)
      } else if (entry.isFile()) {
        out.push(rel)
      }
    }
  }
  await visit('')
  return out
}

export async function assertSafeLocalTarget(rootDir: string, relPosixPath: string): Promise<string> {
  const normalized = normalizeSafeRelativePath(relPosixPath)
  const resolvedRoot = resolve(rootDir)
  const segments = normalized.split('/')
  let cursor = resolvedRoot
  for (let i = 0; i < segments.length - 1; i++) {
    cursor = join(cursor, segments[i]!)
    try {
      const st = await lstat(cursor)
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing to traverse symlink or non-directory parent: "${normalized}"`)
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') break
      throw error
    }
  }
  const target = resolve(resolvedRoot, normalized)
  if (!target.startsWith(`${resolvedRoot}/`)) {
    throw new Error(`Target path escapes workspace root: "${normalized}"`)
  }
  try {
    const st = await lstat(target)
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink file: "${normalized}"`)
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
  }
  return target
}

export async function pruneEmptyParentDirs(rootDir: string, fileAbsPath: string): Promise<void> {
  const resolvedRoot = resolve(rootDir)
  let dir = dirname(fileAbsPath)
  while (dir.startsWith(`${resolvedRoot}/`) && dir !== resolvedRoot) {
    try {
      await rmdir(dir)
      dir = dirname(dir)
    } catch {
      break
    }
  }
}

async function fileExists(absPath: string): Promise<boolean> {
  try {
    await lstat(absPath)
    return true
  } catch {
    return false
  }
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let index = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index++]!
      await worker(current)
    }
  })
  await Promise.all(runners)
}

export function guessContentType(relPath: string): string {
  const lower = relPath.toLowerCase()
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8'
  if (lower.endsWith('.md')) return 'text/markdown; charset=utf-8'
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'text/html; charset=utf-8'
  if (lower.endsWith('.svg')) return 'image/svg+xml'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.pdf')) return 'application/pdf'
  if (
    /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|cc|cpp|h|hpp|cs|rb|php|sh|zsh|yaml|yml|toml|ini|sql|css|scss|txt|csv|xml)$/i.test(
      lower,
    )
  ) {
    return 'text/plain; charset=utf-8'
  }
  return 'application/octet-stream'
}

export interface ReconcileCloudWorkspaceOptions {
  readonly identity: CloudWorkspaceIdentity
  readonly storage: AgenticStorageClient
  readonly storageId: string
  readonly stateStore: WorkspaceSyncStateStore
  readonly direction?: SyncDirection
  readonly maxSingleFileBytes?: number
  readonly concurrency?: number
  readonly bumpEpoch?: boolean
  readonly signal?: AbortSignal
}

/**
 * Execute one deterministic three-way synchronization pass between `identity.canonicalCwd`
 * and `storageId` under `identity.storagePrefix` without spinning up any cloud sandbox.
 */
export async function reconcileCloudWorkspace(
  options: ReconcileCloudWorkspaceOptions,
): Promise<CloudWorkspaceSyncSummary> {
  const {
    identity,
    storage,
    storageId,
    stateStore,
    direction = 'bidirectional',
    maxSingleFileBytes = MAX_CLOUD_WORKSPACE_SINGLE_FILE_BYTES,
    concurrency = 16,
    bumpEpoch = false,
    signal,
  } = options
  signal?.throwIfAborted()

  const prevManifest = await stateStore.load(identity.workspaceKey)
  const baseFiles: Record<string, SyncedFileBaseline> =
    prevManifest && prevManifest.storageId === storageId && prevManifest.prefix === identity.storagePrefix
      ? { ...prevManifest.files }
      : {}
  const nextEpoch = (prevManifest?.epoch ?? 0) + (bumpEpoch ? 1 : 0)

  const remoteMap = await storage.listTreeRecursive(storageId, identity.storagePrefix, signal)
  for (const rel of [...remoteMap.keys()]) {
    if (shouldExcludeSyncPath(rel)) {
      remoteMap.delete(rel)
    }
  }

  // Headless workspace without a local directory: track remote listing only.
  if (!identity.canonicalCwd) {
    const remoteBaseline: Record<string, SyncedFileBaseline> = {}
    for (const [rel, entry] of remoteMap) {
      remoteBaseline[rel] = {
        sha256: baseFiles[rel]?.etag === entry.etag ? (baseFiles[rel]?.sha256 ?? '') : '',
        etag: entry.etag,
        size: entry.size,
        mtimeMs: 0,
      }
    }
    const syncedAt = new Date().toISOString()
    await stateStore.save({
      version: 1,
      workspaceKey: identity.workspaceKey,
      storageId,
      prefix: identity.storagePrefix,
      epoch: nextEpoch,
      lastSyncedAt: syncedAt,
      files: remoteBaseline,
    })
    return {
      workspaceKey: identity.workspaceKey,
      storageId,
      prefix: identity.storagePrefix,
      epoch: nextEpoch,
      uploaded: [],
      downloaded: [],
      deletedRemote: [],
      deletedLocal: [],
      conflicts: [],
      unresolvedConflicts: [],
      skipped: [],
      totalTrackedFiles: Object.keys(remoteBaseline).length,
      syncedAt,
    }
  }

  const cwd = identity.canonicalCwd
  const skipped: string[] = []
  const localMap = new Map<string, LocalFileEntry>()

  const gitCandidates = await tryListGitCandidatePaths(cwd, signal)
  const rawCandidates = gitCandidates ?? (await walkCandidatePaths(cwd, signal))
  rawCandidates.sort()

  for (const rawRel of rawCandidates) {
    signal?.throwIfAborted()
    let relPath: string
    try {
      relPath = normalizeSafeRelativePath(rawRel)
    } catch {
      continue
    }
    if (shouldExcludeSyncPath(relPath)) continue
    const fullStoragePath = `${identity.storagePrefix}${relPath}`
    if (Buffer.byteLength(fullStoragePath, 'utf8') > MAX_AGENTIC_STORAGE_OBJECT_PATH_BYTES) {
      skipped.push(relPath)
      continue
    }
    const absPath = resolve(cwd, relPath)
    if (!absPath.startsWith(`${cwd}/`)) continue
    let st
    try {
      st = await lstat(absPath)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue
      throw error
    }
    if (!st.isFile() || st.isSymbolicLink()) continue
    if (HEAVY_SKIP_EXT_RE.test(relPath) || st.size > maxSingleFileBytes) {
      skipped.push(relPath)
      continue
    }
    localMap.set(relPath, {
      relPath,
      absPath,
      size: st.size,
      mtimeMs: st.mtimeMs,
    })
  }

  const allPaths = new Set<string>([
    ...Object.keys(baseFiles),
    ...localMap.keys(),
    ...remoteMap.keys(),
  ])
  const sortedPaths = Array.from(allPaths).sort()

  const nextFiles: Record<string, SyncedFileBaseline> = { ...baseFiles }
  const uploaded: string[] = []
  const downloaded: string[] = []
  const deletedRemote: string[] = []
  const deletedLocal: string[] = []
  const conflicts: string[] = []
  const unresolvedConflicts: string[] = []

  const readLocalWithHash = async (entry: LocalFileEntry, base: SyncedFileBaseline | undefined) => {
    if (entry.sha256 !== undefined && entry.bytes !== undefined) {
      return { bytes: entry.bytes, sha256: entry.sha256 }
    }
    const bytes = new Uint8Array(await readFile(entry.absPath))
    const sha256 = sha256Hex(bytes)
    entry.bytes = bytes
    entry.sha256 = sha256
    if (base && sha256 === base.sha256 && (entry.mtimeMs !== base.mtimeMs || entry.size !== base.size)) {
      nextFiles[entry.relPath] = { ...base, mtimeMs: entry.mtimeMs, size: entry.size }
    }
    return { bytes, sha256 }
  }

  const isLocalChanged = async (entry: LocalFileEntry, base: SyncedFileBaseline): Promise<boolean> => {
    if (base.size >= 0 && entry.size === base.size && Math.abs(entry.mtimeMs - base.mtimeMs) < 1) {
      return false
    }
    const { sha256 } = await readLocalWithHash(entry, base)
    return sha256 !== base.sha256
  }

  const tasks: Array<() => Promise<void>> = []

  for (const relPath of sortedPaths) {
    if (shouldExcludeSyncPath(relPath)) {
      delete nextFiles[relPath]
      continue
    }
    const fullStoragePath = `${identity.storagePrefix}${relPath}`
    if (Buffer.byteLength(fullStoragePath, 'utf8') > MAX_AGENTIC_STORAGE_OBJECT_PATH_BYTES) {
      continue
    }

    const base = baseFiles[relPath]
    const local = localMap.get(relPath)
    const remote: AgenticStorageRemoteFile | undefined = remoteMap.get(relPath)

    tasks.push(async () => {
      signal?.throwIfAborted()
      const conflictCopyAbs = resolve(cwd, `${relPath}${CLOUD_CONFLICT_SUFFIX}`)
      if (await fileExists(conflictCopyAbs)) {
        unresolvedConflicts.push(relPath)
        return
      }

      // Case 1: Untracked in baseline
      if (base === undefined) {
        if (local && !remote) {
          if (direction === 'pull') return
          const { bytes, sha256 } = await readLocalWithHash(local, undefined)
          const putRes = await storage.uploadFile(
            storageId,
            fullStoragePath,
            bytes,
            guessContentType(relPath),
            signal,
          )
          const st = await lstat(local.absPath)
          nextFiles[relPath] = {
            sha256,
            etag: normalizeETag(putRes.etag),
            size: st.size,
            mtimeMs: st.mtimeMs,
          }
          uploaded.push(relPath)
          return
        }
        if (!local && remote) {
          if (direction === 'push') return
          const targetAbs = await assertSafeLocalTarget(cwd, relPath)
          const dl = await storage.downloadFile(storageId, fullStoragePath, signal)
          await mkdir(dirname(targetAbs), { recursive: true })
          await writeFile(targetAbs, dl.bytes)
          const st = await lstat(targetAbs)
          nextFiles[relPath] = {
            sha256: sha256Hex(dl.bytes),
            etag: normalizeETag(dl.etag || remote.etag),
            size: st.size,
            mtimeMs: st.mtimeMs,
          }
          downloaded.push(relPath)
          return
        }
        if (local && remote) {
          const [{ sha256: localSha }, dl] = await Promise.all([
            readLocalWithHash(local, undefined),
            storage.downloadFile(storageId, fullStoragePath, signal),
          ])
          const remoteSha = sha256Hex(dl.bytes)
          const effectiveEtag = normalizeETag(dl.etag || remote.etag)
          if (localSha === remoteSha) {
            nextFiles[relPath] = {
              sha256: localSha,
              etag: effectiveEtag,
              size: local.size,
              mtimeMs: local.mtimeMs,
            }
            return
          }
          const safeConflictTarget = await assertSafeLocalTarget(cwd, `${relPath}${CLOUD_CONFLICT_SUFFIX}`)
          await mkdir(dirname(safeConflictTarget), { recursive: true })
          await writeFile(safeConflictTarget, dl.bytes)
          nextFiles[relPath] = {
            sha256: remoteSha,
            etag: effectiveEtag,
            size: -1,
            mtimeMs: -1,
          }
          conflicts.push(relPath)
        }
        return
      }

      // Case 2: Previously tracked in baseline
      if (!local && !remote) {
        delete nextFiles[relPath]
        return
      }

      const remoteUnchanged = remote !== undefined && normalizeETag(remote.etag) === normalizeETag(base.etag)
      const remoteDeleted = remote === undefined
      const remoteModified = remote !== undefined && !remoteUnchanged

      if (local) {
        const localModified = await isLocalChanged(local, base)
        if (!localModified && remoteUnchanged) {
          return
        }
        if (localModified && remoteUnchanged) {
          if (direction === 'pull') return
          const { bytes, sha256 } = await readLocalWithHash(local, base)
          const putRes = await storage.uploadFile(
            storageId,
            fullStoragePath,
            bytes,
            guessContentType(relPath),
            signal,
          )
          const st = await lstat(local.absPath)
          nextFiles[relPath] = {
            sha256,
            etag: normalizeETag(putRes.etag),
            size: st.size,
            mtimeMs: st.mtimeMs,
          }
          uploaded.push(relPath)
          return
        }
        if (!localModified && remoteModified && remote) {
          if (direction === 'push') return
          const targetAbs = await assertSafeLocalTarget(cwd, relPath)
          const dl = await storage.downloadFile(storageId, fullStoragePath, signal)
          await mkdir(dirname(targetAbs), { recursive: true })
          await writeFile(targetAbs, dl.bytes)
          const st = await lstat(targetAbs)
          nextFiles[relPath] = {
            sha256: sha256Hex(dl.bytes),
            etag: normalizeETag(dl.etag || remote.etag),
            size: st.size,
            mtimeMs: st.mtimeMs,
          }
          downloaded.push(relPath)
          return
        }
        if (!localModified && remoteDeleted) {
          if (direction === 'push') return
          const targetAbs = await assertSafeLocalTarget(cwd, relPath)
          await unlink(targetAbs).catch(() => {})
          await pruneEmptyParentDirs(cwd, targetAbs)
          delete nextFiles[relPath]
          deletedLocal.push(relPath)
          return
        }
        if (localModified && remoteDeleted) {
          if (direction === 'pull') {
            conflicts.push(relPath)
            return
          }
          // Preserve local edited file rather than deleting user work; re-upload to cloud.
          const { bytes, sha256 } = await readLocalWithHash(local, base)
          const putRes = await storage.uploadFile(
            storageId,
            fullStoragePath,
            bytes,
            guessContentType(relPath),
            signal,
          )
          const st = await lstat(local.absPath)
          nextFiles[relPath] = {
            sha256,
            etag: normalizeETag(putRes.etag),
            size: st.size,
            mtimeMs: st.mtimeMs,
          }
          uploaded.push(relPath)
          return
        }
        if (localModified && remoteModified && remote) {
          const [{ sha256: localSha }, dl] = await Promise.all([
            readLocalWithHash(local, base),
            storage.downloadFile(storageId, fullStoragePath, signal),
          ])
          const remoteSha = sha256Hex(dl.bytes)
          const effectiveEtag = normalizeETag(dl.etag || remote.etag)
          if (localSha === remoteSha) {
            nextFiles[relPath] = {
              sha256: localSha,
              etag: effectiveEtag,
              size: local.size,
              mtimeMs: local.mtimeMs,
            }
            return
          }
          const safeConflictTarget = await assertSafeLocalTarget(cwd, `${relPath}${CLOUD_CONFLICT_SUFFIX}`)
          await mkdir(dirname(safeConflictTarget), { recursive: true })
          await writeFile(safeConflictTarget, dl.bytes)
          nextFiles[relPath] = {
            sha256: remoteSha,
            etag: effectiveEtag,
            size: -1,
            mtimeMs: -1,
          }
          conflicts.push(relPath)
          return
        }
      } else {
        // Local file was deleted since last sync
        if (remoteUnchanged) {
          if (direction === 'pull') return
          await storage.deleteFile(storageId, fullStoragePath, signal)
          delete nextFiles[relPath]
          deletedRemote.push(relPath)
          return
        }
        if (remoteModified && remote) {
          if (direction === 'push') return
          // Cloud modified the file after baseline while local deleted it -> restore updated cloud file safely.
          const targetAbs = await assertSafeLocalTarget(cwd, relPath)
          const dl = await storage.downloadFile(storageId, fullStoragePath, signal)
          await mkdir(dirname(targetAbs), { recursive: true })
          await writeFile(targetAbs, dl.bytes)
          const st = await lstat(targetAbs)
          nextFiles[relPath] = {
            sha256: sha256Hex(dl.bytes),
            etag: normalizeETag(dl.etag || remote.etag),
            size: st.size,
            mtimeMs: st.mtimeMs,
          }
          downloaded.push(relPath)
          return
        }
      }
    })
  }

  await runWithConcurrency(tasks, concurrency, fn => fn())

  uploaded.sort()
  downloaded.sort()
  deletedRemote.sort()
  deletedLocal.sort()
  conflicts.sort()
  unresolvedConflicts.sort()
  skipped.sort()

  const syncedAt = new Date().toISOString()
  await stateStore.save({
    version: 1,
    workspaceKey: identity.workspaceKey,
    cwd,
    storageId,
    prefix: identity.storagePrefix,
    epoch: nextEpoch,
    lastSyncedAt: syncedAt,
    files: nextFiles,
  })

  return {
    workspaceKey: identity.workspaceKey,
    storageId,
    prefix: identity.storagePrefix,
    epoch: nextEpoch,
    uploaded,
    downloaded,
    deletedRemote,
    deletedLocal,
    conflicts,
    unresolvedConflicts,
    skipped,
    totalTrackedFiles: Object.keys(nextFiles).length,
    syncedAt,
  }
}

interface LeaseQueueEntry {
  readonly sessionId: string
  readonly grant: () => void
  readonly reject: (reason: unknown) => void
}

export interface CloudWorkspaceBindingInfo {
  readonly storageId: string
  readonly cloudEnvironmentId: string
  readonly identity: CloudWorkspaceIdentity
}

export interface CloudWorkspaceCoordinatorDeps {
  readonly identity: CloudWorkspaceIdentity
  readonly stateStore: WorkspaceSyncStateStore
  readonly resolveStorage: (signal?: AbortSignal) => Promise<{
    readonly storage: AgenticStorageClient
    readonly storageId: string
    readonly cloudEnvironmentId: string
  }>
  readonly vfsWriteBackBarrierMs?: number
  readonly sandboxDirCacheTtlMs?: number
  readonly enableWatch?: boolean
  readonly watchDebounceMs?: number
  readonly onSyncCompleted?: (summary: CloudWorkspaceSyncSummary) => void
}

interface WarmSessionCacheState {
  lastTurnFinishedAtMs: number
  seenMutationGen: number
}

/**
 * Per-workspace coordinator shared across `N` sessions attached to the same workspace `M_i`.
 * Enforces serialized turn writes within `M_i` (`1 User : M Workspaces : N Sessions`),
 * leaving other workspaces `M_j` completely unblocked.
 */
export class CloudWorkspaceCoordinator {
  readonly identity: CloudWorkspaceIdentity
  private readonly attachedSessions = new Set<string>()
  private watcher: FSWatcher | undefined
  private debounceTimer: ReturnType<typeof setTimeout> | undefined

  private activeHolderSessionId: string | undefined
  private readonly waiters: LeaseQueueEntry[] = []
  private syncMutex: Promise<void> = Promise.resolve()

  private cachedBinding: CloudWorkspaceBindingInfo | undefined
  private cachedStorage: AgenticStorageClient | undefined
  private provisioningBinding: Promise<CloudWorkspaceBindingInfo> | undefined
  private latestSummary: CloudWorkspaceSyncSummary | undefined
  private mutationGen = 0
  private readonly sessionCacheStates = new Map<string, WarmSessionCacheState>()

  constructor(private readonly deps: CloudWorkspaceCoordinatorDeps) {
    this.identity = deps.identity
  }

  get activeLeaseSessionId(): string | undefined {
    return this.activeHolderSessionId
  }

  get queuedTurnCount(): number {
    return this.waiters.length
  }

  get attachedSessionCount(): number {
    return this.attachedSessions.size
  }

  get lastSyncSummary(): CloudWorkspaceSyncSummary | undefined {
    return this.latestSummary
  }

  get mutationGeneration(): number {
    return this.mutationGen
  }

  attachSession(sessionId: string): void {
    this.attachedSessions.add(sessionId)
    if (this.deps.enableWatch !== false && this.identity.canonicalCwd && !this.watcher) {
      this.startWatcher(this.identity.canonicalCwd)
    }
  }

  detachSession(sessionId: string): void {
    this.attachedSessions.delete(sessionId)
    this.sessionCacheStates.delete(sessionId)
    if (this.attachedSessions.size === 0) {
      this.stopWatcher()
    }
  }

  /** Reset warm-mount tracking for `sessionId` when its remote cloud sandbox is recreated. */
  resetSessionMountState(sessionId: string): void {
    this.sessionCacheStates.delete(sessionId)
  }

  /**
   * Record an out-of-band cloud file edit/delete/import performed via the zero-sandbox
   * `AgenticStorage` file API so any warm cloud sandbox (< 31s old) revalidates FUSE
   * directory/attribute caches before running its next turn.
   */
  notifyExternalMutation(): void {
    this.mutationGen++
  }

  dispose(): void {
    this.stopWatcher()
    this.attachedSessions.clear()
    this.sessionCacheStates.clear()
  }

  private startWatcher(cwd: string): void {
    try {
      this.watcher = watch(cwd, { recursive: true }, (_eventType, filename) => {
        if (!filename) return
        const unixRel = String(filename).replace(/\\/g, '/')
        if (shouldExcludeSyncPath(unixRel)) return
        // Do not push mid-turn while a cloud agent holds the workspace write lease.
        if (this.activeHolderSessionId !== undefined) return
        if (this.debounceTimer) clearTimeout(this.debounceTimer)
        this.debounceTimer = setTimeout(() => {
          this.debounceTimer = undefined
          if (this.activeHolderSessionId !== undefined) return
          void this.syncNow('push').catch(() => {
            // Background watcher sync is best-effort; pre-turn barrier guarantees consistency.
          })
        }, this.deps.watchDebounceMs ?? 800)
      })
      this.watcher.unref?.()
    } catch {
      // Recursive fs.watch may not be supported on some Linux kernels; pre/post-turn barriers still run.
    }
  }

  private stopWatcher(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = undefined
    }
    if (this.watcher) {
      try {
        this.watcher.close()
      } catch {
        // Ignore close errors.
      }
      this.watcher = undefined
    }
  }

  async ensureBinding(signal?: AbortSignal): Promise<CloudWorkspaceBindingInfo> {
    if (this.cachedBinding && this.cachedStorage) return this.cachedBinding
    this.provisioningBinding ??= (async () => {
      try {
        const resolved = await this.deps.resolveStorage(signal)
        const info: CloudWorkspaceBindingInfo = {
          storageId: resolved.storageId,
          cloudEnvironmentId: resolved.cloudEnvironmentId,
          identity: this.identity,
        }
        this.cachedStorage = resolved.storage
        this.cachedBinding = info
        return info
      } finally {
        this.provisioningBinding = undefined
      }
    })()
    return this.provisioningBinding
  }

  /** Run a serialized sync operation on this workspace without tearing files mid-transfer. */
  async syncNow(
    direction: SyncDirection = 'bidirectional',
    signal?: AbortSignal,
    bumpEpoch = false,
    originWriterSessionId?: string,
  ): Promise<CloudWorkspaceSyncSummary> {
    const prev = this.syncMutex
    const gate = Promise.withResolvers<void>()
    this.syncMutex = gate.promise
    await prev
    try {
      signal?.throwIfAborted()
      const binding = await this.ensureBinding(signal)
      const summary = await reconcileCloudWorkspace({
        identity: this.identity,
        storage: this.cachedStorage!,
        storageId: binding.storageId,
        stateStore: this.deps.stateStore,
        direction,
        bumpEpoch,
        signal,
      })
      const pushedToRemote = summary.uploaded.length > 0 || summary.deletedRemote.length > 0
      const pulledFromRemote = summary.downloaded.length > 0 || summary.deletedLocal.length > 0
      if (pushedToRemote || pulledFromRemote) {
        this.mutationGen++
        // If changes came strictly from `originWriterSessionId`'s own sandbox writes (no external local push),
        // that session's own FUSE VFS cache already reflects them, whereas sibling sessions must revalidate.
        if (originWriterSessionId && !pushedToRemote) {
          const prevSt = this.sessionCacheStates.get(originWriterSessionId)
          if (prevSt) {
            prevSt.seenMutationGen = this.mutationGen
          }
        }
      }
      this.latestSummary = summary
      this.deps.onSyncCompleted?.(summary)
      return summary
    } finally {
      gate.resolve()
    }
  }

  private async acquireLease(sessionId: string, signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    if (this.activeHolderSessionId === undefined || this.activeHolderSessionId === sessionId) {
      const reentrant = this.activeHolderSessionId === sessionId
      this.activeHolderSessionId = sessionId
      return () => {
        if (!reentrant) this.releaseNextLease()
      }
    }

    await new Promise<void>((resolveGrant, rejectGrant) => {
      const entry: LeaseQueueEntry = {
        sessionId,
        grant: () => {
          signal.removeEventListener('abort', onAbort)
          resolveGrant()
        },
        reject: err => {
          signal.removeEventListener('abort', onAbort)
          rejectGrant(err)
        },
      }
      const onAbort = () => {
        const idx = this.waiters.indexOf(entry)
        if (idx >= 0) this.waiters.splice(idx, 1)
        rejectGrant(signal.reason ?? new Error('Aborted while waiting for workspace write lease'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.waiters.push(entry)
    })

    return () => {
      this.releaseNextLease()
    }
  }

  private releaseNextLease(): void {
    const next = this.waiters.shift()
    if (next) {
      this.activeHolderSessionId = next.sessionId
      next.grant()
    } else {
      this.activeHolderSessionId = undefined
    }
  }

  /**
   * Execute a cloud turn inside this workspace's serialized write lease:
   * 1. Pre-turn `bidirectional` flush barrier (pushes local edits & pulls external cloud edits).
   * 2. Runs the cloud turn (`runTurn`).
   * 3. Waits `vfsWriteBackBarrierMs` (`1.5s` default) for rclone `VFSWriteBack: 1s` to settle in OSS,
   *    then pulls all cloud sandbox changes straight back to local disk and increments `epoch`.
   */
  async withTurnWriteLease<T>(
    sessionId: string,
    signal: AbortSignal,
    runTurn: (preSync: CloudWorkspaceSyncSummary, binding: CloudWorkspaceBindingInfo) => Promise<T>,
  ): Promise<{ readonly result: T; readonly preSync: CloudWorkspaceSyncSummary; readonly postSync?: CloudWorkspaceSyncSummary }> {
    const release = await this.acquireLease(sessionId, signal)
    let postSync: CloudWorkspaceSyncSummary | undefined
    try {
      const binding = await this.ensureBinding(signal)
      const preSync = await this.syncNow('bidirectional', signal, false)

      // Warm-sandbox FUSE DirCacheTime coherence barrier:
      // If this session already ran an earlier turn (< 31s ago) AND external mutations landed in OSS
      // since that turn (via local edits, fs.watch, `/workspace sync`, or a sibling session),
      // wait out the remaining `DirCacheTime` window so the warm FUSE mount revalidates `PROPFIND` + `ETag`.
      const warmState = this.sessionCacheStates.get(sessionId)
      const dirCacheTtlMs = this.deps.sandboxDirCacheTtlMs ?? DEFAULT_SANDBOX_DIR_CACHE_TTL_MS
      if (warmState && warmState.lastTurnFinishedAtMs > 0 && warmState.seenMutationGen < this.mutationGen && dirCacheTtlMs > 0) {
        const elapsedMs = Date.now() - warmState.lastTurnFinishedAtMs
        const waitMs = dirCacheTtlMs - elapsedMs
        if (waitMs > 0) {
          await sleep(waitMs, undefined, { signal })
        }
      }

      try {
        const result = await runTurn(preSync, binding)
        const turnFinishedAtMs = Date.now()
        this.sessionCacheStates.set(sessionId, {
          lastTurnFinishedAtMs: turnFinishedAtMs,
          seenMutationGen: this.mutationGen,
        })
        const barrierMs = this.deps.vfsWriteBackBarrierMs ?? DEFAULT_VFS_WRITEBACK_BARRIER_MS
        if (barrierMs > 0) {
          await sleep(barrierMs, undefined, { signal }).catch(() => {})
        }
        // Even if the user aborted mid-turn, still best-effort pull partial committed cloud writes!
        postSync = await this.syncNow('bidirectional', undefined, true, sessionId).catch(() => undefined)
        return { result, preSync, ...(postSync ? { postSync } : {}) }
      } catch (turnError) {
        this.sessionCacheStates.set(sessionId, {
          lastTurnFinishedAtMs: Date.now(),
          seenMutationGen: this.mutationGen,
        })
        const barrierMs = this.deps.vfsWriteBackBarrierMs ?? DEFAULT_VFS_WRITEBACK_BARRIER_MS
        if (barrierMs > 0) {
          await sleep(Math.min(barrierMs, 500)).catch(() => {})
        }
        await this.syncNow('bidirectional', undefined, true, sessionId).catch(() => undefined)
        throw turnError
      }
    } finally {
      release()
    }
  }
}

export class CloudWorkspaceCoordinatorRegistry {
  private readonly coordinators = new Map<string, CloudWorkspaceCoordinator>()
  readonly stateStore: WorkspaceSyncStateStore

  constructor(options?: { readonly stateDir?: string }) {
    this.stateStore = new WorkspaceSyncStateStore(options?.stateDir)
  }

  resolveIdentity(cwd?: string): CloudWorkspaceIdentity {
    return deriveCloudWorkspaceIdentity(cwd, { stateDir: this.stateStore.stateDir })
  }

  hasExplicitCloudBinding(cwd?: string): boolean {
    return this.stateStore.hasExplicitBinding(cwd)
  }

  getOrCreate(
    cwd: string | undefined,
    deps: Omit<CloudWorkspaceCoordinatorDeps, 'identity' | 'stateStore'>,
  ): CloudWorkspaceCoordinator {
    const identity = this.resolveIdentity(cwd)
    let coordinator = this.coordinators.get(identity.workspaceKey)
    if (!coordinator) {
      coordinator = new CloudWorkspaceCoordinator({
        ...deps,
        identity,
        stateStore: this.stateStore,
      })
      this.coordinators.set(identity.workspaceKey, coordinator)
    }
    return coordinator
  }

  listActive(): readonly CloudWorkspaceCoordinator[] {
    return [...this.coordinators.values()]
  }

  /** Notify an active workspace coordinator (if any) of a zero-sandbox file API write/delete. */
  notifyExternalMutation(workspaceKey: string): void {
    this.coordinators.get(workspaceKey)?.notifyExternalMutation()
  }

  disposeAll(): void {
    for (const coordinator of this.coordinators.values()) {
      coordinator.dispose()
    }
    this.coordinators.clear()
  }
}
