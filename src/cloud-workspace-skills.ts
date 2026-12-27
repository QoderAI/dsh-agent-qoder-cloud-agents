/**
 * Cloud Workspace Project Instructions (`AGENTS.md` / `CLAUDE.md`) & Skills Bridge:
 * - Discovers project-scoped instruction files and skills (`.dsh/skills`, `.agents/skills`,
 *   `.qoder/skills`) inside a Cloud Workspace (either from its synchronized local mirror
 *   directory or directly from `AgenticStorage` with zero sandbox wakeups).
 * - Formats an in-sandbox prompt supplement pointing to `/mnt/buckets/workspace/...` so
 *   autonomous cloud sandboxes can load `SKILL.md` and run bundled scripts even when the
 *   user's laptop lid is closed.
 * - Imports selected host global skills (`~/.dsh/skills`, `~/.agents/skills`) into a cloud
 *   workspace's `.agents/skills/<name>/` prefix in `AgenticStorage` with zero sandbox wakeups.
 *
 * @module dsh-agent-qoder-cloud-agents/cloud-workspace-skills
 */

import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { normalizeETag, type AgenticStorageClient } from './agentic-storage.ts'
import { CLOUD_WORKSPACE_MOUNT_DIR } from './constants.ts'
import {
  MAX_AGENTIC_STORAGE_OBJECT_PATH_BYTES,
  MAX_CLOUD_WORKSPACE_SINGLE_FILE_BYTES,
  WorkspaceSyncStateStore,
  assertSafeLocalTarget,
  guessContentType,
  shouldExcludeSyncPath,
} from './cloud-workspace-sync.ts'
import { normalizeSafeRelativePath, sha256Hex } from './handoff-workspace.ts'

/** Per-workspace cap on concatenated `AGENTS.md` / `CLAUDE.md` project instructions (32 KiB). */
export const MAX_CLOUD_WORKSPACE_INSTRUCTIONS_BYTES = 32 * 1024
/** Maximum character length of a single skill's catalog description (matches DSH `500` char cap). */
export const MAX_CLOUD_WORKSPACE_SKILL_DESCRIPTION_CHARS = 500
/** Combined UTF-8 byte cap for instructions + skill catalog injected into cloud `systemPrompt` (64 KiB). */
export const MAX_CLOUD_WORKSPACE_PROMPT_SUPPLEMENT_BYTES = 64 * 1024

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/i

const INSTRUCTION_CANDIDATE_PATHS = [
  'AGENTS.md',
  'CLAUDE.md',
  '.dsh/AGENTS.md',
  '.qoder/AGENTS.md',
] as const

const PROJECT_SKILL_ROOTS = [
  { relDir: '.dsh/skills', source: 'project-dsh' as const, rank: 100 },
  { relDir: '.agents/skills', source: 'project-agents' as const, rank: 200 },
  { relDir: '.qoder/skills', source: 'project-qoder' as const, rank: 250 },
] as const

export type CloudWorkspaceSkillSource =
  | 'project-dsh'
  | 'project-agents'
  | 'project-qoder'
  | 'user-dsh'
  | 'user-agents'

export interface CloudWorkspaceSkillSummary {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly source: CloudWorkspaceSkillSource
  /** Relative POSIX path to `SKILL.md` (or `<name>.md`) inside the workspace. */
  readonly relPath: string
  /** Full in-sandbox path mounted under `/mnt/buckets/workspace/...`. */
  readonly sandboxPath: string
  /** Full in-sandbox base directory for resolving relative `scripts/` & `references/`. */
  readonly sandboxBaseDir: string
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}

export interface HostGlobalSkillSummary {
  readonly name: string
  readonly description: string
  readonly source: 'user-dsh' | 'user-agents'
  readonly hostPath: string
  readonly isDirectoryBundle: boolean
  readonly alreadyInWorkspace: boolean
}

export interface DiscoveredCloudWorkspaceContext {
  readonly instructionFiles: readonly { readonly relPath: string; readonly content: string }[]
  readonly skills: readonly CloudWorkspaceSkillSummary[]
  readonly promptSupplement: string
}

export interface ParsedSkillFrontmatter {
  readonly name?: string
  readonly description?: string
  readonly whenToUse?: string
  readonly modelInvocable: boolean
  readonly userInvocable: boolean
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

/**
 * Parse minimal YAML frontmatter from a `SKILL.md` file without external YAML dependencies.
 * Supports single-line scalars, quoted strings, and indented block scalars (`|`, `>`, `|-`, `>-`).
 */
export function parseSkillFrontmatter(markdownText: string, fallbackName?: string): ParsedSkillFrontmatter {
  const normalized = markdownText.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    const firstHeading = normalized
      .split('\n')
      .map(l => l.trim())
      .find(l => l.length > 0 && !l.startsWith('#'))
    return {
      ...(fallbackName ? { name: fallbackName } : {}),
      ...(firstHeading ? { description: firstHeading.slice(0, MAX_CLOUD_WORKSPACE_SKILL_DESCRIPTION_CHARS) } : {}),
      modelInvocable: true,
      userInvocable: true,
    }
  }

  const endIdx = normalized.indexOf('\n---\n', 4)
  const fmBlock = endIdx >= 0 ? normalized.slice(4, endIdx) : ''
  const lines = fmBlock.split('\n')
  const fields = new Map<string, string>()

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const match = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    const key = match[1]!.toLowerCase()
    const rest = match[2]!.trim()
    if (rest === '|' || rest === '|-' || rest === '> ' || rest === '>' || rest === '>-') {
      const blockLines: string[] = []
      const fold = rest.startsWith('>')
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]!) || lines[i + 1]!.trim() === '')) {
        i++
        blockLines.push(lines[i]!.trim())
      }
      const joined = fold
        ? blockLines.filter((l, idx, arr) => l !== '' || (idx > 0 && idx < arr.length - 1)).join(' ').replace(/\s+/g, ' ').trim()
        : blockLines.join('\n').trim()
      fields.set(key, joined)
    } else {
      fields.set(key, unquoteYamlScalar(rest))
    }
  }

  const rawName = (fields.get('name') || fallbackName || '').trim()
  const rawDesc = (fields.get('description') || '').replace(/\s+/g, ' ').trim()
  const rawWhen = (fields.get('when-to-use') || fields.get('whentouse') || '').replace(/\s+/g, ' ').trim()
  const disableModel = fields.get('disable-model-invocation')?.toLowerCase() === 'true'
  const userInvocable = fields.get('user-invocable')?.toLowerCase() !== 'false'

  return {
    ...(rawName ? { name: rawName } : {}),
    ...(rawDesc ? { description: rawDesc.slice(0, MAX_CLOUD_WORKSPACE_SKILL_DESCRIPTION_CHARS) } : {}),
    ...(rawWhen ? { whenToUse: rawWhen.slice(0, 240) } : {}),
    modelInvocable: !disableModel,
    userInvocable,
  }
}

function escapeXmlText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return text
  return `${buf.subarray(0, Math.max(0, maxBytes - 48)).toString('utf8')}\n…(truncated)`
}

export function formatCloudWorkspacePromptSupplement(
  instructionFiles: readonly { readonly relPath: string; readonly content: string }[],
  skills: readonly CloudWorkspaceSkillSummary[],
  mountDir: string = CLOUD_WORKSPACE_MOUNT_DIR,
): string {
  const sections: string[] = []

  if (instructionFiles.length > 0) {
    let usedBytes = 0
    const renderedInstructions: string[] = []
    for (const item of instructionFiles) {
      const trimmed = item.content.trim()
      if (!trimmed) continue
      const remaining = MAX_CLOUD_WORKSPACE_INSTRUCTIONS_BYTES - usedBytes
      if (remaining <= 128) break
      const body = truncateUtf8(trimmed, remaining)
      usedBytes += Buffer.byteLength(body, 'utf8')
      renderedInstructions.push(`### ${mountDir}/${item.relPath}\n${body}`)
    }
    if (renderedInstructions.length > 0) {
      sections.push(
        [
          '<workspace_project_instructions>',
          'Follow these workspace-specific instructions discovered in your mounted project directory:',
          '',
          renderedInstructions.join('\n\n'),
          '</workspace_project_instructions>',
        ].join('\n'),
      )
    }
  }

  const modelSkills = skills.filter(s => s.modelInvocable && s.description.length > 0)
  if (modelSkills.length > 0) {
    const skillLines = modelSkills.map(s => {
      const whenAttr = s.whenToUse ? ` when_to_use="${escapeXmlText(s.whenToUse)}"` : ''
      return `  <skill name="${escapeXmlText(s.name)}" path="${escapeXmlText(s.sandboxPath)}" base_dir="${escapeXmlText(s.sandboxBaseDir)}"${whenAttr}>${escapeXmlText(s.description)}</skill>`
    })
    sections.push(
      [
        '<available_workspace_skills>',
        'The following project skills are mounted inside your persistent Cloud Workspace.',
        'When a user request matches a skill, read its full `SKILL.md` at `path` using `Read` before proceeding, and resolve any relative `scripts/`, `references/`, or assets against `base_dir`:',
        ...skillLines,
        '</available_workspace_skills>',
      ].join('\n'),
    )
  }

  if (sections.length === 0) return ''
  return truncateUtf8(sections.join('\n\n'), MAX_CLOUD_WORKSPACE_PROMPT_SUPPLEMENT_BYTES)
}

/**
 * Fast local-mirror discovery (0 network requests) executed right after `preSync`
 * when a Cloud Workspace has a synchronized `canonicalCwd`.
 */
export async function discoverCloudWorkspaceContextFromLocal(
  cwd: string,
  mountDir: string = CLOUD_WORKSPACE_MOUNT_DIR,
): Promise<DiscoveredCloudWorkspaceContext> {
  const instructionFiles: { relPath: string; content: string }[] = []
  const seenContentHashes = new Set<string>()

  for (const relPath of INSTRUCTION_CANDIDATE_PATHS) {
    const absPath = join(cwd, relPath)
    try {
      const st = await lstat(absPath)
      if (!st.isFile() || st.isSymbolicLink() || st.size === 0) continue
      const raw = await readFile(absPath, 'utf8')
      const trimmed = raw.trim()
      if (!trimmed) continue
      const hash = sha256Hex(new TextEncoder().encode(trimmed))
      if (seenContentHashes.has(hash)) continue
      seenContentHashes.add(hash)
      instructionFiles.push({ relPath, content: trimmed })
    } catch {
      // Optional instruction file absent.
    }
  }

  const winningByName = new Map<string, CloudWorkspaceSkillSummary>()

  for (const root of PROJECT_SKILL_ROOTS) {
    const absRoot = join(cwd, root.relDir)
    let entries
    try {
      entries = await readdir(absRoot, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue
      let slug: string
      let relPath: string
      let sandboxBaseDir: string
      let mdAbsPath: string

      if (entry.isDirectory()) {
        slug = entry.name
        relPath = `${root.relDir}/${entry.name}/SKILL.md`
        sandboxBaseDir = `${mountDir}/${root.relDir}/${entry.name}`
        mdAbsPath = join(absRoot, entry.name, 'SKILL.md')
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        slug = entry.name.slice(0, -3)
        relPath = `${root.relDir}/${entry.name}`
        sandboxBaseDir = `${mountDir}/${root.relDir}`
        mdAbsPath = join(absRoot, entry.name)
      } else {
        continue
      }

      if (!SKILL_NAME_RE.test(slug)) continue
      try {
        const st = await lstat(mdAbsPath)
        if (!st.isFile() || st.isSymbolicLink() || st.size > 512 * 1024) continue
        const raw = await readFile(mdAbsPath, 'utf8')
        const parsed = parseSkillFrontmatter(raw, slug)
        const canonicalName = (parsed.name && SKILL_NAME_RE.test(parsed.name) ? parsed.name : slug).toLowerCase()
        if (winningByName.has(canonicalName)) continue
        const desc = parsed.description || `Workspace skill ${canonicalName}`
        winningByName.set(canonicalName, {
          name: canonicalName,
          description: desc,
          ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
          source: root.source,
          relPath,
          sandboxPath: `${mountDir}/${relPath}`,
          sandboxBaseDir,
          modelInvocable: parsed.modelInvocable,
          userInvocable: parsed.userInvocable,
        })
      } catch {
        // Ignore unreadable skill entry.
      }
    }
  }

  const skills = [...winningByName.values()].sort((a, b) => a.name.localeCompare(b.name))
  return {
    instructionFiles,
    skills,
    promptSupplement: formatCloudWorkspacePromptSupplement(instructionFiles, skills, mountDir),
  }
}

/**
 * Zero-sandbox remote discovery directly against `AgenticStorage` (used when inspecting
 * an unmounted `仅在云端` workspace or running a headless pure-cloud session).
 */
export async function discoverCloudWorkspaceContextFromStorage(
  storage: AgenticStorageClient,
  storageId: string,
  storagePrefix: string,
  mountDir: string = CLOUD_WORKSPACE_MOUNT_DIR,
  signal?: AbortSignal,
): Promise<DiscoveredCloudWorkspaceContext> {
  const cleanPrefix = storagePrefix.replace(/^\/+|\/+$/g, '')
  const instructionFiles: { relPath: string; content: string }[] = []
  const seenContentHashes = new Set<string>()

  for (const relPath of INSTRUCTION_CANDIDATE_PATHS) {
    signal?.throwIfAborted()
    try {
      const dl = await storage.downloadFile(storageId, `${cleanPrefix}/${relPath}`, signal)
      if (dl.bytes.byteLength === 0 || dl.bytes.byteLength > 512 * 1024) continue
      const text = new TextDecoder('utf-8', { fatal: true }).decode(dl.bytes).trim()
      if (!text) continue
      const hash = sha256Hex(new TextEncoder().encode(text))
      if (seenContentHashes.has(hash)) continue
      seenContentHashes.add(hash)
      instructionFiles.push({ relPath, content: text })
    } catch {
      // Optional instruction file absent.
    }
  }

  const winningByName = new Map<string, CloudWorkspaceSkillSummary>()

  for (const root of PROJECT_SKILL_ROOTS) {
    signal?.throwIfAborted()
    let entries
    try {
      const page = await storage.listDirectory(storageId, `${cleanPrefix}/${root.relDir}`, {
        limit: 100,
        signal,
      })
      entries = page.data
    } catch {
      continue
    }

    for (const entry of entries) {
      signal?.throwIfAborted()
      if (!entry.name || entry.name.startsWith('.')) continue
      let slug: string
      let relPath: string
      let sandboxBaseDir: string

      if (entry.type === 'directory') {
        slug = entry.name
        relPath = `${root.relDir}/${entry.name}/SKILL.md`
        sandboxBaseDir = `${mountDir}/${root.relDir}/${entry.name}`
      } else if (entry.type === 'file' && entry.name.toLowerCase().endsWith('.md')) {
        slug = entry.name.slice(0, -3)
        relPath = `${root.relDir}/${entry.name}`
        sandboxBaseDir = `${mountDir}/${root.relDir}`
      } else {
        continue
      }

      if (!SKILL_NAME_RE.test(slug)) continue
      try {
        const dl = await storage.downloadFile(storageId, `${cleanPrefix}/${relPath}`, signal)
        if (dl.bytes.byteLength === 0 || dl.bytes.byteLength > 512 * 1024) continue
        const raw = new TextDecoder('utf-8', { fatal: true }).decode(dl.bytes)
        const parsed = parseSkillFrontmatter(raw, slug)
        const canonicalName = (parsed.name && SKILL_NAME_RE.test(parsed.name) ? parsed.name : slug).toLowerCase()
        if (winningByName.has(canonicalName)) continue
        const desc = parsed.description || `Workspace skill ${canonicalName}`
        winningByName.set(canonicalName, {
          name: canonicalName,
          description: desc,
          ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
          source: root.source,
          relPath,
          sandboxPath: `${mountDir}/${relPath}`,
          sandboxBaseDir,
          modelInvocable: parsed.modelInvocable,
          userInvocable: parsed.userInvocable,
        })
      } catch {
        // Ignore missing or unreadable SKILL.md inside directory.
      }
    }
  }

  const skills = [...winningByName.values()].sort((a, b) => a.name.localeCompare(b.name))
  return {
    instructionFiles,
    skills,
    promptSupplement: formatCloudWorkspacePromptSupplement(instructionFiles, skills, mountDir),
  }
}

export interface HostSkillRootsOptions {
  readonly dshHomeDir?: string
  readonly agentsHomeDir?: string
}

function resolveHostSkillRoots(options?: HostSkillRootsOptions): readonly {
  readonly dir: string
  readonly source: 'user-dsh' | 'user-agents'
}[] {
  const home = homedir()
  const dshHome = options?.dshHomeDir ?? process.env.DSH_HOME ?? join(home, '.dsh')
  const agentsHome = options?.agentsHomeDir ?? join(home, '.agents')
  return [
    { dir: join(dshHome, 'skills'), source: 'user-dsh' as const },
    { dir: join(agentsHome, 'skills'), source: 'user-agents' as const },
  ]
}

/**
 * List user-level host skills (`~/.dsh/skills` & `~/.agents/skills`) that can be
 * imported into a Cloud Workspace so they run autonomously inside `/mnt/buckets/workspace`.
 */
export async function listHostGlobalSkills(
  existingWorkspaceSkillNames: ReadonlySet<string> = new Set(),
  options?: HostSkillRootsOptions,
): Promise<HostGlobalSkillSummary[]> {
  const winning = new Map<string, HostGlobalSkillSummary>()
  for (const root of resolveHostSkillRoots(options)) {
    let entries
    try {
      entries = await readdir(root.dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      let slug: string
      let mdPath: string
      let bundlePath: string
      let isDir = false

      const candidateAbs = join(root.dir, entry.name)
      try {
        const st = await lstat(candidateAbs)
        // Follow neither broken links nor unexpected devices; allow real directories/files.
        if (st.isDirectory()) {
          isDir = true
          slug = entry.name
          bundlePath = candidateAbs
          mdPath = join(candidateAbs, 'SKILL.md')
        } else if (st.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          isDir = false
          slug = entry.name.slice(0, -3)
          bundlePath = candidateAbs
          mdPath = candidateAbs
        } else {
          continue
        }
        if (!SKILL_NAME_RE.test(slug)) continue
        const mdStat = await lstat(mdPath)
        if (!mdStat.isFile() || mdStat.size > 512 * 1024) continue
        const raw = await readFile(mdPath, 'utf8')
        const parsed = parseSkillFrontmatter(raw, slug)
        const canonicalName = (parsed.name && SKILL_NAME_RE.test(parsed.name) ? parsed.name : slug).toLowerCase()
        if (winning.has(canonicalName)) continue
        winning.set(canonicalName, {
          name: canonicalName,
          description: parsed.description || `Host skill ${canonicalName}`,
          source: root.source,
          hostPath: bundlePath,
          isDirectoryBundle: isDir,
          alreadyInWorkspace: existingWorkspaceSkillNames.has(canonicalName),
        })
      } catch {
        continue
      }
    }
  }
  return [...winning.values()].sort((a, b) => a.name.localeCompare(b.name))
}

async function collectBundleFiles(
  bundleRoot: string,
  isDirectoryBundle: boolean,
  targetSkillName: string,
  signal?: AbortSignal,
): Promise<{ readonly relWorkspacePath: string; readonly bytes: Uint8Array }[]> {
  if (!isDirectoryBundle) {
    const bytes = new Uint8Array(await readFile(bundleRoot))
    return [
      {
        relWorkspacePath: `.agents/skills/${targetSkillName}/SKILL.md`,
        bytes,
      },
    ]
  }

  const collected: { relWorkspacePath: string; bytes: Uint8Array }[] = []
  async function walk(relSub: string): Promise<void> {
    signal?.throwIfAborted()
    const absDir = relSub ? join(bundleRoot, relSub) : bundleRoot
    const entries = await readdir(absDir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.name === '.DS_Store' || entry.name === '.git' || entry.name === 'node_modules' || entry.name === '__pycache__' || entry.name === '.venv') {
        continue
      }
      const childSub = relSub ? `${relSub}/${entry.name}` : entry.name
      const relWorkspacePath = normalizeSafeRelativePath(`.agents/skills/${targetSkillName}/${childSub}`)
      if (shouldExcludeSyncPath(relWorkspacePath)) continue
      const absChild = join(absDir, entry.name)
      if (entry.isDirectory()) {
        await walk(childSub)
      } else if (entry.isFile()) {
        const st = await lstat(absChild)
        if (st.size > MAX_CLOUD_WORKSPACE_SINGLE_FILE_BYTES) continue
        const bytes = new Uint8Array(await readFile(absChild))
        collected.push({ relWorkspacePath, bytes })
      }
    }
  }
  await walk('')
  return collected
}

export interface ImportHostSkillOptions {
  readonly skillName: string
  readonly workspaceKey: string
  readonly storage: AgenticStorageClient
  readonly storageId: string
  readonly localMirrorCwd?: string | null
  readonly stateStore?: WorkspaceSyncStateStore
  readonly hostSkillRoots?: HostSkillRootsOptions
  readonly signal?: AbortSignal
}

export interface ImportHostSkillOutcome {
  readonly skillName: string
  readonly workspaceKey: string
  readonly targetPrefix: string
  readonly sandboxSkillPath: string
  readonly uploadedFiles: readonly string[]
  readonly totalBytes: number
}

/**
 * Import a host global skill (`~/.dsh/skills/<name>` or `~/.agents/skills/<name>`) directly
 * into `workspaces/<workspaceKey>/.agents/skills/<name>/` in `AgenticStorage` with zero
 * sandbox creation or wakeup, and write-through to the local mirror directory if mounted.
 */
export async function importHostSkillToCloudWorkspace(
  options: ImportHostSkillOptions,
): Promise<ImportHostSkillOutcome> {
  const requested = options.skillName.trim().toLowerCase()
  if (!requested || !SKILL_NAME_RE.test(requested)) {
    throw new Error(`非法的 Skill 名称 "${options.skillName}"（需为 kebab-case，如 pdf 或 report-writer）。`)
  }
  const available = await listHostGlobalSkills(new Set(), options.hostSkillRoots)
  const hit = available.find(
    s => s.name.toLowerCase() === requested || s.hostPath.toLowerCase().endsWith(`/${requested}`) || s.hostPath.toLowerCase().endsWith(`/${requested}.md`),
  )
  if (!hit) {
    throw new Error(
      `未在本机全局 Skill 目录（~/.dsh/skills 或 ~/.agents/skills）中找到 "${options.skillName}"。`,
    )
  }

  const files = await collectBundleFiles(hit.hostPath, hit.isDirectoryBundle, hit.name, options.signal)
  if (files.length === 0) {
    throw new Error(`Skill "${hit.name}" 中没有可同步的有效文件。`)
  }

  const storagePrefix = `workspaces/${options.workspaceKey}/`
  const uploadedFiles: string[] = []
  let totalBytes = 0

  const localCwd = options.localMirrorCwd ? resolve(options.localMirrorCwd) : undefined
  let localDirExists = false
  if (localCwd) {
    try {
      localDirExists = (await lstat(localCwd)).isDirectory()
    } catch {
      localDirExists = false
    }
  }

  const prevManifest =
    localDirExists && options.stateStore ? await options.stateStore.load(options.workspaceKey) : undefined
  const nextManifestFiles = prevManifest ? { ...prevManifest.files } : {}

  for (const file of files) {
    options.signal?.throwIfAborted()
    const fullStoragePath = `${storagePrefix}${file.relWorkspacePath}`
    if (Buffer.byteLength(fullStoragePath, 'utf8') > MAX_AGENTIC_STORAGE_OBJECT_PATH_BYTES) {
      continue
    }
    const putRes = await options.storage.uploadFile(
      options.storageId,
      fullStoragePath,
      file.bytes,
      guessContentType(file.relWorkspacePath),
      options.signal,
    )
    uploadedFiles.push(file.relWorkspacePath)
    totalBytes += file.bytes.byteLength

    if (localDirExists && localCwd) {
      const targetAbs = await assertSafeLocalTarget(localCwd, file.relWorkspacePath)
      await mkdir(dirname(targetAbs), { recursive: true })
      await writeFile(targetAbs, file.bytes)
      const st = await lstat(targetAbs)
      nextManifestFiles[file.relWorkspacePath] = {
        sha256: sha256Hex(file.bytes),
        etag: normalizeETag(putRes.etag),
        size: st.size,
        mtimeMs: st.mtimeMs,
      }
    }
  }

  if (localDirExists && localCwd && options.stateStore) {
    await options.stateStore.save({
      version: 1,
      workspaceKey: options.workspaceKey,
      cwd: localCwd,
      storageId: options.storageId,
      prefix: storagePrefix,
      epoch: (prevManifest?.epoch ?? 0) + 1,
      lastSyncedAt: new Date().toISOString(),
      files: nextManifestFiles,
    })
  }

  return {
    skillName: hit.name,
    workspaceKey: options.workspaceKey,
    targetPrefix: `${storagePrefix}.agents/skills/${hit.name}/`,
    sandboxSkillPath: `${CLOUD_WORKSPACE_MOUNT_DIR}/.agents/skills/${hit.name}/SKILL.md`,
    uploadedFiles,
    totalBytes,
  }
}
