/**
 * Cross-platform workspace snapshot packager and three-way conflict-safe delta applier
 * for Local <-> Cloud Handoff.
 *
 * Uses a deterministic gzip-compressed JSON bundle (`workspace-bundle.json.gz`) plus a
 * self-contained Python 3 helper (`qoder-handoff.py`) mounted via Qoder Files/SessionResources
 * so handoff preserves uncommitted dirty files and works without `QODER_GIT_TOKEN` or
 * public repository visibility.
 *
 * @module dsh-agent-qoder-cloud-agents/handoff-workspace
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join, posix, resolve } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync, gzipSync } from 'node:zlib'
import { z } from 'zod'

const execFileAsync = promisify(execFile)

/** Maximum number of workspace files included in one handoff bundle. */
export const MAX_HANDOFF_FILE_COUNT = 5_000
/** Maximum single-file raw byte size packed into a handoff bundle (8 MiB). */
export const MAX_HANDOFF_SINGLE_FILE_BYTES = 8 * 1024 * 1024
/** Maximum raw byte size for binary media/image assets (256 KiB); larger screenshots/videos stay local untouched. */
export const MAX_HANDOFF_BINARY_ASSET_BYTES = 256 * 1024
/** Maximum cumulative uncompressed bytes packed into a handoff bundle (96 MiB). */
export const MAX_HANDOFF_TOTAL_RAW_BYTES = 96 * 1024 * 1024
/** Maximum gzipped archive size uploaded via Qoder Files API (28 MiB). */
export const MAX_HANDOFF_COMPRESSED_BYTES = 28 * 1024 * 1024

const HEAVY_ARCHIVE_OR_VIDEO_EXT_RE = /\.(?:mp4|mov|webm|mkv|avi|mp3|wav|flac|zip|tar|gz|tgz|bz2|xz|7z|dmg|pkg|iso|exe|dll|so|dylib|whl|jar|war)$/i
const BINARY_ASSET_EXT_RE = /\.(?:gif|png|jpe?g|webp|ico|bmp|tiff?|pdf|woff2?|ttf|otf|eot)$/i

export const CLOUD_BUNDLE_MOUNT_PATH = '/mnt/session/uploads/workspace-bundle.json.gz'
export const CLOUD_HELPER_MOUNT_PATH = '/mnt/session/uploads/qoder-handoff.py'
export const CLOUD_DELTA_OUTPUT_PATH = '/tmp/qoder-handoff-delta.json.gz'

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
  '.venv',
  'venv',
])

const SECRET_ENV_FILENAMES = new Set([
  '.env',
  '.env.local',
  '.env.development',
  '.env.Development',
  '.env.production',
  '.env.staging',
  '.env.test.local',
])

const fileEntrySchema = z.object({
  path: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  mode: z.number().int().min(0).max(0o7777),
  encoding: z.enum(['utf8', 'base64']),
  content: z.string(),
})

export const handoffBundleSchema = z.object({
  version: z.literal(1),
  workspaceName: z.string().min(1),
  createdAt: z.string().min(1),
  git: z.object({
    branch: z.string().optional(),
    headSha: z.string().optional(),
  }).optional(),
  files: z.array(fileEntrySchema),
})

export type HandoffWorkspaceBundle = z.infer<typeof handoffBundleSchema>

export const handoffDeltaSchema = z.object({
  version: z.literal(1),
  addedOrModified: z.array(fileEntrySchema),
  deleted: z.array(z.string()),
})

export type HandoffWorkspaceDelta = z.infer<typeof handoffDeltaSchema>

export interface PackedWorkspaceResult {
  readonly compressedBytes: Uint8Array
  readonly workspaceName: string
  readonly cloudWorkspaceDir: string
  readonly fileCount: number
  readonly totalRawBytes: number
  readonly baselineHashes: Record<string, string>
  readonly skippedLargeFiles: readonly string[]
  readonly git?: { readonly branch?: string; readonly headSha?: string }
}

export interface AppliedDeltaResult {
  readonly added: readonly string[]
  readonly modified: readonly string[]
  readonly deleted: readonly string[]
  readonly unchanged: readonly string[]
  readonly conflicts: readonly string[]
  readonly updatedBaselineHashes: Record<string, string>
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function sanitizeWorkspaceSlug(rawName: string): string {
  const cleaned = rawName.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'workspace'
}

/** Validate and normalize a workspace-relative POSIX path, rejecting traversal or reserved segments. */
export function normalizeSafeRelativePath(input: string): string {
  const unix = input.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').trim()
  if (!unix || unix.startsWith('/') || /^[a-zA-Z]:/.test(unix) || unix.includes('\0')) {
    throw new Error(`Unsafe handoff file path: "${input}"`)
  }
  const normalized = posix.normalize(unix)
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/')
  ) {
    throw new Error(`Path escapes workspace root: "${input}"`)
  }
  const segments = normalized.split('/')
  if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg === '.git')) {
    throw new Error(`Rejected reserved path segment in "${input}"`)
  }
  return normalized
}

function shouldExcludeRelativePath(relPosixPath: string): boolean {
  const segments = relPosixPath.split('/')
  for (let i = 0; i < segments.length - 1; i++) {
    if (ALWAYS_EXCLUDED_DIRS.has(segments[i]!)) return true
  }
  const fileName = segments.at(-1)!
  if (fileName === '.DS_Store' || fileName === '.qoder-handoff-baseline.json') return true
  if (fileName.endsWith('.qoder-cloud')) return true
  if (SECRET_ENV_FILENAMES.has(fileName)) return true
  return false
}

function encodeFileBytes(bytes: Uint8Array): { encoding: 'utf8' | 'base64'; content: string } {
  if (!bytes.includes(0)) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      return { encoding: 'utf8', content: text }
    } catch {
      // Fall through to base64 for arbitrary binary bytes.
    }
  }
  return { encoding: 'base64', content: Buffer.from(bytes).toString('base64') }
}

function decodeFileBytes(encoding: 'utf8' | 'base64', content: string): Buffer {
  return encoding === 'utf8' ? Buffer.from(content, 'utf8') : Buffer.from(content, 'base64')
}

async function tryCollectGitFiles(
  cwd: string,
  signal?: AbortSignal,
): Promise<{ paths: string[]; branch?: string; headSha?: string } | undefined> {
  try {
    const inside = await execFileAsync('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'], {
      signal,
      timeout: 5_000,
    })
    if (inside.stdout.trim() !== 'true') return undefined

    const listed = await execFileAsync(
      'git',
      ['-C', cwd, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'],
      { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, signal, timeout: 15_000 },
    )
    const rawEntries = listed.stdout.toString('utf8').split('\0').filter(Boolean)
    let branch: string | undefined
    let headSha: string | undefined
    try {
      const br = await execFileAsync('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { signal, timeout: 3_000 })
      if (br.stdout.trim() && br.stdout.trim() !== 'HEAD') branch = br.stdout.trim()
    } catch {
      // Unborn HEAD is fine.
    }
    try {
      const sha = await execFileAsync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { signal, timeout: 3_000 })
      if (sha.stdout.trim()) headSha = sha.stdout.trim()
    } catch {
      // Unborn HEAD is fine.
    }
    return { paths: Array.from(new Set(rawEntries)), branch, headSha }
  } catch {
    return undefined
  }
}

async function walkDirectoryFiles(rootDir: string, signal?: AbortSignal): Promise<string[]> {
  const collected: string[] = []
  async function visit(relPrefix: string): Promise<void> {
    signal?.throwIfAborted()
    const absDir = relPrefix ? join(rootDir, relPrefix) : rootDir
    const entries = await readdir(absDir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (ALWAYS_EXCLUDED_DIRS.has(entry.name)) continue
        await visit(relPosix)
      } else if (entry.isFile()) {
        collected.push(relPosix)
      }
    }
  }
  await visit('')
  return collected
}

/** Assert that no existing ancestor directory between `rootDir` and `relPosixPath` is a symlink. */
async function assertNoSymlinkAncestors(rootDir: string, relPosixPath: string): Promise<string> {
  const normalized = normalizeSafeRelativePath(relPosixPath)
  const resolvedRoot = resolve(rootDir)
  const segments = normalized.split('/')
  let cursor = resolvedRoot
  for (let i = 0; i < segments.length - 1; i++) {
    cursor = join(cursor, segments[i]!)
    try {
      const st = await lstat(cursor)
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing to traverse non-directory or symlink parent: "${normalized}"`)
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') break
      throw error
    }
  }
  const finalPath = resolve(resolvedRoot, normalized)
  if (!finalPath.startsWith(`${resolvedRoot}/`) && finalPath !== resolvedRoot) {
    throw new Error(`Resolved path escapes workspace root: "${normalized}"`)
  }
  try {
    const finalStat = await lstat(finalPath)
    if (finalStat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlink target: "${normalized}"`)
    }
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
  }
  return finalPath
}

/**
 * Package the local workspace (including uncommitted dirty edits and untracked files)
 * into a gzipped JSON bundle ready for Qoder Files API upload.
 */
export async function packWorkspaceForHandoff(
  cwd: string,
  signal?: AbortSignal,
): Promise<PackedWorkspaceResult> {
  const resolvedCwd = resolve(cwd)
  const rootStat = await lstat(resolvedCwd)
  if (!rootStat.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${resolvedCwd}`)
  }

  const workspaceName = sanitizeWorkspaceSlug(basename(resolvedCwd))
  const cloudWorkspaceDir = `/tmp/qoder-workspace/${workspaceName}`
  const gitInfo = await tryCollectGitFiles(resolvedCwd, signal)
  const candidatePaths = gitInfo ? gitInfo.paths : await walkDirectoryFiles(resolvedCwd, signal)
  candidatePaths.sort()

  const files: HandoffWorkspaceBundle['files'] = []
  const baselineHashes: Record<string, string> = {}
  const skippedLargeFiles: string[] = []
  let totalRawBytes = 0

  for (const rawRel of candidatePaths) {
    signal?.throwIfAborted()
    let relPosix: string
    try {
      relPosix = normalizeSafeRelativePath(rawRel)
    } catch {
      continue
    }
    if (shouldExcludeRelativePath(relPosix)) continue

    const absPath = resolve(resolvedCwd, relPosix)
    if (!absPath.startsWith(`${resolvedCwd}/`)) continue
    let st
    try {
      st = await lstat(absPath)
    } catch (error: unknown) {
      // Deleted tracked files in a dirty git working tree legitimately fail lstat with ENOENT.
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue
      throw error
    }
    if (!st.isFile() || st.isSymbolicLink()) continue
    if (
      HEAVY_ARCHIVE_OR_VIDEO_EXT_RE.test(relPosix) ||
      (BINARY_ASSET_EXT_RE.test(relPosix) && st.size > MAX_HANDOFF_BINARY_ASSET_BYTES) ||
      st.size > MAX_HANDOFF_SINGLE_FILE_BYTES
    ) {
      skippedLargeFiles.push(relPosix)
      continue
    }
    if (files.length >= MAX_HANDOFF_FILE_COUNT) {
      throw new Error(
        `工作区文件数超过端云接力上限（最多 ${MAX_HANDOFF_FILE_COUNT} 个文件）。请完善 .gitignore 过滤构建产物后重试。`,
      )
    }
    if (totalRawBytes + st.size > MAX_HANDOFF_TOTAL_RAW_BYTES) {
      throw new Error(
        `工作区源码总大小超过端云接力上限（最大 ${Math.round(MAX_HANDOFF_TOTAL_RAW_BYTES / (1024 * 1024))} MiB）。请清理大文件或构建产物后重试。`,
      )
    }

    const bytes = await readFile(absPath)
    totalRawBytes += bytes.byteLength
    const sha256 = sha256Hex(bytes)
    const mode = (st.mode & 0o111) !== 0 ? 0o755 : 0o644
    const encoded = encodeFileBytes(bytes)
    files.push({
      path: relPosix,
      sha256,
      mode,
      encoding: encoded.encoding,
      content: encoded.content,
    })
    baselineHashes[relPosix] = sha256
  }

  const bundle: HandoffWorkspaceBundle = {
    version: 1,
    workspaceName,
    createdAt: new Date().toISOString(),
    ...(gitInfo && (gitInfo.branch || gitInfo.headSha)
      ? { git: { ...(gitInfo.branch ? { branch: gitInfo.branch } : {}), ...(gitInfo.headSha ? { headSha: gitInfo.headSha } : {}) } }
      : {}),
    files,
  }

  const compressed = gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'), { level: 6 })
  if (compressed.byteLength > MAX_HANDOFF_COMPRESSED_BYTES) {
    throw new Error(
      `压缩后工作区快照超过上传上限（最大 ${Math.round(MAX_HANDOFF_COMPRESSED_BYTES / (1024 * 1024))} MiB）。`,
    )
  }

  return {
    compressedBytes: new Uint8Array(compressed),
    workspaceName,
    cloudWorkspaceDir,
    fileCount: files.length,
    totalRawBytes,
    baselineHashes,
    skippedLargeFiles,
    ...(bundle.git ? { git: bundle.git } : {}),
  }
}

/**
 * Apply a gzipped cloud delta archive onto the local workspace using three-way
 * SHA-256 baseline verification so concurrent local edits are never silently overwritten.
 */
export async function applyWorkspaceDeltaToLocal(
  cwd: string,
  compressedDeltaBytes: Uint8Array,
  baselineHashes: Readonly<Record<string, string>>,
): Promise<AppliedDeltaResult> {
  const resolvedCwd = resolve(cwd)
  const decompressed = gunzipSync(Buffer.from(compressedDeltaBytes))
  const parsed = handoffDeltaSchema.parse(JSON.parse(decompressed.toString('utf8')))

  const added: string[] = []
  const modified: string[] = []
  const deleted: string[] = []
  const unchanged: string[] = []
  const conflicts: string[] = []
  const updatedBaselineHashes: Record<string, string> = { ...baselineHashes }

  for (const entry of parsed.addedOrModified) {
    const relPosix = normalizeSafeRelativePath(entry.path)
    if (shouldExcludeRelativePath(relPosix)) continue
    const targetAbs = await assertNoSymlinkAncestors(resolvedCwd, relPosix)
    const incomingBytes = decodeFileBytes(entry.encoding, entry.content)
    const incomingHash = sha256Hex(incomingBytes)
    if (incomingHash.toLowerCase() !== entry.sha256.toLowerCase()) {
      throw new Error(`Checksum mismatch on cloud delta entry "${relPosix}"`)
    }

    let localHash: string | undefined
    try {
      const existingBytes = await readFile(targetAbs)
      localHash = sha256Hex(existingBytes)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }

    if (localHash === incomingHash) {
      unchanged.push(relPosix)
      updatedBaselineHashes[relPosix] = incomingHash
      continue
    }

    const baseHash = baselineHashes[relPosix]
    const safeToWrite =
      (localHash === undefined && baseHash === undefined) ||
      (localHash !== undefined && baseHash === localHash) ||
      (localHash === undefined && baseHash !== undefined)

    if (!safeToWrite) {
      const conflictAbs = `${targetAbs}.qoder-cloud`
      await mkdir(dirname(conflictAbs), { recursive: true })
      await writeFile(conflictAbs, incomingBytes, { mode: entry.mode & 0o777 })
      conflicts.push(relPosix)
      continue
    }

    await mkdir(dirname(targetAbs), { recursive: true })
    await writeFile(targetAbs, incomingBytes)
    await chmod(targetAbs, (entry.mode & 0o111) !== 0 ? 0o755 : 0o644)
    if (localHash === undefined) added.push(relPosix)
    else modified.push(relPosix)
    updatedBaselineHashes[relPosix] = incomingHash
  }

  for (const rawDel of parsed.deleted) {
    const relPosix = normalizeSafeRelativePath(rawDel)
    if (shouldExcludeRelativePath(relPosix)) continue
    const targetAbs = await assertNoSymlinkAncestors(resolvedCwd, relPosix)

    let localHash: string | undefined
    try {
      const existingBytes = await readFile(targetAbs)
      localHash = sha256Hex(existingBytes)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        delete updatedBaselineHashes[relPosix]
        continue
      }
      throw error
    }

    const baseHash = baselineHashes[relPosix]
    if (baseHash !== undefined && localHash !== baseHash) {
      // Local file changed while cloud deleted it: preserve local file and report conflict.
      conflicts.push(relPosix)
      continue
    }

    await unlink(targetAbs)
    deleted.push(relPosix)
    delete updatedBaselineHashes[relPosix]
  }

  return { added, modified, deleted, unchanged, conflicts, updatedBaselineHashes }
}

/**
 * Self-contained Python 3 helper mounted at `/mnt/session/uploads/qoder-handoff.py`
 * inside the Qoder Cloud container to unpack the workspace baseline and export exact SHA-256 deltas.
 */
export const CLOUD_HANDOFF_HELPER_SCRIPT = `#!/usr/bin/env python3
import base64, gzip, hashlib, json, os, subprocess, sys

EXCLUDED_DIRS = {
    ".git", "node_modules", ".worktrees", ".next", ".nuxt", ".turbo",
    ".cache", "dist", "build", "target", "coverage", "__pycache__",
    ".pytest_cache", ".venv", "venv"
}
EXCLUDED_FILES = {
    ".DS_Store", ".qoder-handoff-baseline.json",
    ".env", ".env.local", ".env.development", ".env.production", ".env.staging"
}

def safe_rel(path):
    norm = os.path.normpath(path).replace("\\\\", "/").lstrip("./")
    if not norm or norm.startswith("/") or norm == ".." or norm.startswith("../") or "/../" in f"/{norm}/":
        raise ValueError(f"Unsafe relative path: {path}")
    parts = norm.split("/")
    if ".git" in parts:
        raise ValueError(f"Reserved .git path: {path}")
    return norm

def cmd_init(bundle_path, target_dir):
    with gzip.open(bundle_path, "rt", encoding="utf-8") as f:
        bundle = json.load(f)
    os.makedirs(target_dir, exist_ok=True)
    hashes = {}
    for item in bundle.get("files", []):
        rel = safe_rel(item["path"])
        dest = os.path.join(target_dir, rel)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        raw = item["content"].encode("utf-8") if item["encoding"] == "utf8" else base64.b64decode(item["content"])
        with open(dest, "wb") as out:
            out.write(raw)
        mode = int(item.get("mode", 0o644)) & 0o777
        os.chmod(dest, 0o755 if (mode & 0o111) else 0o644)
        hashes[rel] = hashlib.sha256(raw).hexdigest()
    baseline_file = os.path.join(target_dir, ".qoder-handoff-baseline.json")
    with open(baseline_file, "w", encoding="utf-8") as bf:
        json.dump({"version": 1, "hashes": hashes}, bf)
    try:
        subprocess.run(["git", "init", "-q"], cwd=target_dir, check=True)
        exclude_dir = os.path.join(target_dir, ".git", "info")
        os.makedirs(exclude_dir, exist_ok=True)
        with open(os.path.join(exclude_dir, "exclude"), "a", encoding="utf-8") as ef:
            ef.write("\\n.qoder-handoff-baseline.json\\n")
        subprocess.run(["git", "config", "user.email", "handoff@qoder.local"], cwd=target_dir, check=True)
        subprocess.run(["git", "config", "user.name", "qoder-handoff"], cwd=target_dir, check=True)
        subprocess.run(["git", "add", "-A"], cwd=target_dir, check=True)
        subprocess.run(["git", "commit", "-qm", "handoff-baseline", "--allow-empty"], cwd=target_dir, check=True)
    except Exception:
        pass
    print(json.dumps({"ok": True, "workspaceDir": target_dir, "fileCount": len(hashes)}))

def cmd_export(target_dir, out_gz_path):
    baseline_file = os.path.join(target_dir, ".qoder-handoff-baseline.json")
    base_hashes = {}
    if os.path.exists(baseline_file):
        with open(baseline_file, "r", encoding="utf-8") as bf:
            base_hashes = json.load(bf).get("hashes", {})
    seen = set()
    changed = []
    for root, dirs, files in os.walk(target_dir):
        dirs[:] = sorted([d for d in dirs if d not in EXCLUDED_DIRS and not os.path.islink(os.path.join(root, d))])
        for fname in sorted(files):
            if fname in EXCLUDED_FILES or fname.endswith(".qoder-cloud"):
                continue
            full = os.path.join(root, fname)
            if os.path.islink(full) or not os.path.isfile(full):
                continue
            rel = os.path.relpath(full, target_dir).replace("\\\\", "/")
            seen.add(rel)
            with open(full, "rb") as rf:
                raw = rf.read()
            digest = hashlib.sha256(raw).hexdigest()
            if base_hashes.get(rel) == digest:
                continue
            st = os.stat(full)
            mode = 0o755 if (st.st_mode & 0o111) else 0o644
            if b"\\x00" not in raw:
                try:
                    text = raw.decode("utf-8")
                    changed.append({"path": rel, "sha256": digest, "mode": mode, "encoding": "utf8", "content": text})
                    continue
                except UnicodeDecodeError:
                    pass
            changed.append({
                "path": rel,
                "sha256": digest,
                "mode": mode,
                "encoding": "base64",
                "content": base64.b64encode(raw).decode("ascii"),
            })
    deleted = sorted([p for p in base_hashes.keys() if p not in seen])
    delta = {"version": 1, "addedOrModified": changed, "deleted": deleted}
    os.makedirs(os.path.dirname(out_gz_path) or "/tmp", exist_ok=True)
    with gzip.open(out_gz_path, "wt", encoding="utf-8") as gf:
        json.dump(delta, gf)
    print(json.dumps({"ok": True, "changedCount": len(changed), "deletedCount": len(deleted), "deltaPath": out_gz_path}))

if __name__ == "__main__":
    action = sys.argv[1]
    if action == "init":
        cmd_init(sys.argv[2], sys.argv[3])
    elif action == "export":
        cmd_export(sys.argv[2], sys.argv[3])
    else:
        raise SystemExit(f"Unknown command: {action}")
`
