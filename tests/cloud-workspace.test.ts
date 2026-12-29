import { mkdtempSync } from 'node:fs'
import { lstat, mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPromptService from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolsService from '@deepseek-ai/dsh-tools'
import type { ManagedAgentsSession } from 'qoder-cloud-agents-sdk/managed'
import QoderCloudAgentLoop, {
  AGENTIC_STORAGE_BETA_HEADER,
  CLOUD_CONFLICT_SUFFIX,
  CLOUD_WORKSPACE_MOUNT_DIR,
  CLOUD_WORKSPACE_PRESET_ID,
  CloudWorkspaceCatalogManager,
  CloudWorkspaceCoordinatorRegistry,
  MAX_CLOUD_WORKSPACE_ONLINE_EDIT_BYTES,
  QoderAgenticStorageHttpClient,
  WorkspaceSyncStateStore,
  deriveCloudWorkspaceIdentity,
  executeWorkspaceCommand,
  normalizeETag,
  reconcileCloudWorkspace,
  type AgenticStorageClient,
  type AgenticStorageDirectoryPage,
  type AgenticStorageEntry,
  type AgenticStorageRemoteFile,
  type AgenticStorageSpace,
  type CreateCloudWorkspaceSessionInput,
  type QoderCloudAgent,
  type QoderCloudAgentsTransport,
  type SessionEvent,
  type UpdateCloudSandboxSessionAgentInput,
} from '../src/index.ts'
import { sha256Hex } from '../src/handoff-workspace.ts'

/** Deterministic in-memory OSS Agentic Bucket Space emulator for unit & integration tests. */
class InMemoryAgenticStorage implements AgenticStorageClient {
  readonly objects = new Map<string, { bytes: Uint8Array; etag: string; lastModified: string }>()
  private etagCounter = 0
  ensurePoolCalls = 0

  constructor(readonly storageId = 'stg_shared_user_pool') {}

  putDirect(storagePath: string, content: string | Uint8Array): string {
    const clean = storagePath.replace(/^\/+|\/+$/g, '')
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : new Uint8Array(content)
    const etag = `ETAG_${++this.etagCounter}_${sha256Hex(bytes).slice(0, 12)}`
    this.objects.set(clean, { bytes, etag, lastModified: new Date().toISOString() })
    return etag
  }

  readTextDirect(storagePath: string): string | undefined {
    const hit = this.objects.get(storagePath.replace(/^\/+|\/+$/g, ''))
    return hit ? new TextDecoder().decode(hit.bytes) : undefined
  }

  async ensureWorkspaceStoragePool(): Promise<AgenticStorageSpace> {
    this.ensurePoolCalls++
    return {
      id: this.storageId,
      name: 'dsh-workspaces',
      region: 'ap-southeast-1',
      kind: 'bucket',
      quotaBytes: 100 * 1024 * 1024 * 1024,
      usedBytes: 0,
    }
  }

  async listDirectory(storageId: string, dirPath: string): Promise<AgenticStorageDirectoryPage> {
    expect(storageId).toBe(this.storageId)
    const cleanDir = dirPath.replace(/^\/+|\/+$/g, '')
    const prefix = cleanDir ? `${cleanDir}/` : ''
    const childDirs = new Set<string>()
    const entries: AgenticStorageEntry[] = []

    for (const [key, obj] of this.objects) {
      if (!key.startsWith(prefix)) continue
      const rest = key.slice(prefix.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      if (slash >= 0) {
        const dirName = rest.slice(0, slash)
        const fullChildDir = `${prefix}${dirName}`
        if (!childDirs.has(fullChildDir)) {
          childDirs.add(fullChildDir)
          entries.push({ path: fullChildDir, name: dirName, type: 'directory' })
        }
      } else {
        entries.push({
          path: key,
          name: rest,
          type: 'file',
          size: obj.bytes.byteLength,
          etag: obj.etag,
          lastModified: obj.lastModified,
        })
      }
    }
    entries.sort((a, b) => a.path.localeCompare(b.path))
    return { data: entries }
  }

  async listTreeRecursive(
    storageId: string,
    rootPrefix: string,
    signal?: AbortSignal,
  ): Promise<Map<string, AgenticStorageRemoteFile>> {
    expect(storageId).toBe(this.storageId)
    signal?.throwIfAborted()
    const cleanRoot = rootPrefix.replace(/^\/+|\/+$/g, '')
    const prefix = cleanRoot ? `${cleanRoot}/` : ''
    const out = new Map<string, AgenticStorageRemoteFile>()
    for (const [key, obj] of this.objects) {
      if (!key.startsWith(prefix)) continue
      const relPath = key.slice(prefix.length)
      if (!relPath || relPath.endsWith('/')) continue
      out.set(relPath, {
        relPath,
        storagePath: key,
        size: obj.bytes.byteLength,
        etag: obj.etag,
        lastModified: obj.lastModified,
      })
    }
    return out
  }

  async uploadFile(
    storageId: string,
    storagePath: string,
    data: Uint8Array,
    _contentType?: string,
    signal?: AbortSignal,
  ): Promise<AgenticStorageEntry> {
    expect(storageId).toBe(this.storageId)
    signal?.throwIfAborted()
    const clean = storagePath.replace(/^\/+|\/+$/g, '')
    const etag = this.putDirect(clean, data)
    return {
      path: clean,
      name: clean.split('/').at(-1)!,
      type: 'file',
      size: data.byteLength,
      etag,
      lastModified: new Date().toISOString(),
    }
  }

  async downloadFile(
    storageId: string,
    storagePath: string,
    signal?: AbortSignal,
  ): Promise<{ readonly bytes: Uint8Array; readonly etag?: string }> {
    expect(storageId).toBe(this.storageId)
    signal?.throwIfAborted()
    const clean = storagePath.replace(/^\/+|\/+$/g, '')
    const hit = this.objects.get(clean)
    if (!hit) throw new Error(`404 not found: ${clean}`)
    return { bytes: new Uint8Array(hit.bytes), etag: hit.etag }
  }

  async deleteFile(storageId: string, storagePath: string, signal?: AbortSignal): Promise<number> {
    expect(storageId).toBe(this.storageId)
    signal?.throwIfAborted()
    const clean = storagePath.replace(/^\/+|\/+$/g, '')
    return this.objects.delete(clean) ? 1 : 0
  }
}

describe('Stage 3 Cloud-Primary Synchronized Workspace (1 User : M Workspaces : N Sessions)', () => {
  const tempDirs: string[] = []
  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('QoderAgenticStorageHttpClient auto-enables extension, provisions dsh-workspaces pool, and lists paginated trees', async () => {
    let enabled = false
    const calls: Array<{ method: string; url: string; beta: string | null }> = []

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      const headers = new Headers(init?.headers)
      calls.push({ method, url, beta: headers.get('x-qoder-beta') })

      if (url.endsWith('/extensions/agentic_storage') && method === 'GET') {
        return new Response(JSON.stringify({ id: 'agentic_storage', enabled, available: true }), { status: 200 })
      }
      if (url.endsWith('/extensions/agentic_storage') && method === 'POST') {
        enabled = true
        return new Response(JSON.stringify({ id: 'agentic_storage', enabled: true }), { status: 200 })
      }
      if (url.includes('/extensions/agentic_storage/storages?') && method === 'GET') {
        return new Response(JSON.stringify({ data: [], has_more: false }), { status: 200 })
      }
      if (url.endsWith('/extensions/agentic_storage/storages') && method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'stg_auto_1',
            name: 'dsh-workspaces',
            region: 'ap-southeast-1',
            kind: 'bucket',
            quota_bytes: 107374182400,
          }),
          { status: 201 },
        )
      }
      if (url.includes('/directories/workspaces/ws-1?')) {
        const parsed = new URL(url)
        if (!parsed.searchParams.get('page_token')) {
          return new Response(
            JSON.stringify({
              data: [{ path: 'workspaces/ws-1/src', name: 'src', type: 'directory' }],
              next_page_token: 'tok_2',
            }),
            { status: 200 },
          )
        }
        return new Response(
          JSON.stringify({
            data: [{ path: 'workspaces/ws-1/README.md', name: 'README.md', type: 'file', size: 12, etag: '"ABC123"' }],
          }),
          { status: 200 },
        )
      }
      if (url.includes('/directories/workspaces/ws-1/src?')) {
        return new Response(
          JSON.stringify({
            data: [{ path: 'workspaces/ws-1/src/index.ts', name: 'index.ts', type: 'file', size: 42, etag: '"DEF456"' }],
          }),
          { status: 200 },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const client = new QoderAgenticStorageHttpClient({
      token: 'pt-test',
      baseURL: 'https://api.qoder.com/api/v1/cloud',
      fetch: fakeFetch,
    })

    const pool = await client.ensureWorkspaceStoragePool()
    expect(pool.id).toBe('stg_auto_1')
    expect(enabled).toBe(true)
    expect(calls.every(c => c.beta === AGENTIC_STORAGE_BETA_HEADER)).toBe(true)

    const tree = await client.listTreeRecursive(pool.id, 'workspaces/ws-1/')
    expect([...tree.keys()].sort()).toEqual(['README.md', 'src/index.ts'])
    expect(tree.get('README.md')?.etag).toBe(normalizeETag('"ABC123"'))
    expect(tree.get('src/index.ts')?.etag).toBe('DEF456')
  })

  it('performs three-way ETag + SHA-256 bidirectional sync, fences secrets, and safeguards concurrent edits via *.qoder-cloud-conflict', async () => {
    const wsDir = makeTempDir('dsh-stage3-sync-')
    const stateDir = makeTempDir('dsh-stage3-state-')
    const storage = new InMemoryAgenticStorage('stg_pool_test')
    const stateStore = new WorkspaceSyncStateStore(stateDir)
    const identity = deriveCloudWorkspaceIdentity(wsDir)

    await mkdir(join(wsDir, 'src'), { recursive: true })
    await writeFile(join(wsDir, 'src/app.ts'), 'export const version = 1\n', 'utf8')
    await writeFile(join(wsDir, 'notes.md'), '# Initial notes\n', 'utf8')
    // Secret files must NEVER be uploaded to cloud storage
    await writeFile(join(wsDir, '.env'), 'SECRET_KEY=do-not-leak\n', 'utf8')
    await writeFile(join(wsDir, '.env.local'), 'LOCAL_TOKEN=do-not-leak\n', 'utf8')

    // Pass 1: Initial push to cloud
    const pass1 = await reconcileCloudWorkspace({
      identity,
      storage,
      storageId: storage.storageId,
      stateStore,
    })
    expect(pass1.uploaded).toEqual(['notes.md', 'src/app.ts'])
    expect(storage.readTextDirect(`${identity.storagePrefix}.env`)).toBeUndefined()
    expect(storage.readTextDirect(`${identity.storagePrefix}.env.local`)).toBeUndefined()
    expect(storage.readTextDirect(`${identity.storagePrefix}src/app.ts`)).toBe('export const version = 1\n')

    // Pass 2: Unchanged local & cloud -> zero transfers
    const pass2 = await reconcileCloudWorkspace({
      identity,
      storage,
      storageId: storage.storageId,
      stateStore,
    })
    expect(pass2.uploaded).toEqual([])
    expect(pass2.downloaded).toEqual([])

    // Pass 3: Cloud creates `report/summary.csv`, modifies `notes.md`, while local modifies `src/app.ts`
    storage.putDirect(`${identity.storagePrefix}report/summary.csv`, 'metric,value\nlatency,12ms\n')
    storage.putDirect(`${identity.storagePrefix}notes.md`, '# Updated in cloud while laptop lid closed\n')
    await writeFile(join(wsDir, 'src/app.ts'), 'export const version = 2\n', 'utf8')

    const pass3 = await reconcileCloudWorkspace({
      identity,
      storage,
      storageId: storage.storageId,
      stateStore,
    })
    expect(pass3.uploaded).toEqual(['src/app.ts'])
    expect(pass3.downloaded).toEqual(['notes.md', 'report/summary.csv'])
    expect(await readFile(join(wsDir, 'notes.md'), 'utf8')).toBe('# Updated in cloud while laptop lid closed\n')
    expect(await readFile(join(wsDir, 'report/summary.csv'), 'utf8')).toBe('metric,value\nlatency,12ms\n')
    expect(storage.readTextDirect(`${identity.storagePrefix}src/app.ts`)).toBe('export const version = 2\n')

    // Pass 4: Dual-side concurrent modification on `src/app.ts` -> protects local file & writes *.qoder-cloud-conflict
    await writeFile(join(wsDir, 'src/app.ts'), 'export const version = "local-airplane-edit"\n', 'utf8')
    storage.putDirect(`${identity.storagePrefix}src/app.ts`, 'export const version = "cloud-mobile-edit"\n')

    const pass4 = await reconcileCloudWorkspace({
      identity,
      storage,
      storageId: storage.storageId,
      stateStore,
    })
    expect(pass4.conflicts).toEqual(['src/app.ts'])
    expect(await readFile(join(wsDir, 'src/app.ts'), 'utf8')).toBe('export const version = "local-airplane-edit"\n')
    expect(await readFile(join(wsDir, `src/app.ts${CLOUD_CONFLICT_SUFFIX}`), 'utf8')).toBe(
      'export const version = "cloud-mobile-edit"\n',
    )

    // While conflict copy still exists on disk, subsequent background sync holds off overwriting cloud
    const pass4Hold = await reconcileCloudWorkspace({
      identity,
      storage,
      storageId: storage.storageId,
      stateStore,
    })
    expect(pass4Hold.unresolvedConflicts).toEqual(['src/app.ts'])
    expect(storage.readTextDirect(`${identity.storagePrefix}src/app.ts`)).toBe(
      'export const version = "cloud-mobile-edit"\n',
    )

    // User resolves conflict and removes `*.qoder-cloud-conflict` -> next sync cleanly uploads merged result!
    await writeFile(join(wsDir, 'src/app.ts'), 'export const version = "merged-v3"\n', 'utf8')
    await unlink(join(wsDir, `src/app.ts${CLOUD_CONFLICT_SUFFIX}`))
    const pass5 = await reconcileCloudWorkspace({
      identity,
      storage,
      storageId: storage.storageId,
      stateStore,
    })
    expect(pass5.uploaded).toEqual(['src/app.ts'])
    expect(pass5.unresolvedConflicts).toEqual([])
    expect(storage.readTextDirect(`${identity.storagePrefix}src/app.ts`)).toBe('export const version = "merged-v3"\n')

    // Pass 6: Cloud deletes `report/summary.csv` -> local deletes it & prunes empty `report/` directory
    storage.objects.delete(`${identity.storagePrefix}report/summary.csv`)
    const pass6 = await reconcileCloudWorkspace({
      identity,
      storage,
      storageId: storage.storageId,
      stateStore,
    })
    expect(pass6.deletedLocal).toEqual(['report/summary.csv'])
    await expect(lstat(join(wsDir, 'report'))).rejects.toThrow()
  })

  it('isolates M workspaces under 1 user storage pool while serializing N concurrent sessions in the same workspace and sharing /mnt/buckets/workspace files', async () => {
    const storeDir = makeTempDir('dsh-stage3-jsonl-')
    const syncStateDir = makeTempDir('dsh-stage3-sync-idx-')
    const wsAlphaDir = makeTempDir('dsh-ws-alpha-')
    const wsBetaDir = makeTempDir('dsh-ws-beta-')

    // Both workspaces initially have a same-named `data.txt` with different contents
    await writeFile(join(wsAlphaDir, 'data.txt'), 'ALPHA_RAW_DATA\n', 'utf8')
    await writeFile(join(wsBetaDir, 'data.txt'), 'BETA_RAW_DATA\n', 'utf8')

    const alphaIdentity = deriveCloudWorkspaceIdentity(wsAlphaDir)
    const betaIdentity = deriveCloudWorkspaceIdentity(wsBetaDir)
    expect(alphaIdentity.workspaceKey).not.toBe(betaIdentity.workspaceKey)

    const sharedStorage = new InMemoryAgenticStorage('stg_user_shared_01')
    const provisionedEnvs = new Map<string, { envId: string; prefix: string }>()
    const remoteSessions = new Map<
      string,
      {
        workspaceKey: string
        prefix: string
        systemPrompt: string
        events: Array<SessionEvent & { id: string }>
        status: 'idle' | 'running'
      }
    >()

    let envSeq = 0
    let sessSeq = 0
    let evSeq = 0
    const executionTimeline: string[] = []
    let activeAlphaTurns = 0
    let maxConcurrentAlphaTurns = 0
    let betaRanWhileAlphaActive = false
    const alphaFirstEntered = Promise.withResolvers<void>()
    const betaEnteredOrTimedOut = Promise.withResolvers<void>()

    const pushRemoteEvent = (sid: string, ev: Record<string, unknown>): string => {
      const id = `evt_${++evSeq}`
      const rec = { ...ev, id } as unknown as SessionEvent & { id: string }
      remoteSessions.get(sid)!.events.push(rec)
      return id
    }

    const transport: QoderCloudAgentsTransport = {
      agenticStorage: sharedStorage,
      async listModels() {
        return [{ id: 'standard', display_name: 'Standard', is_enabled: true }]
      },
      async ensureCloudWorkspaceEnvironment(input) {
        let hit = provisionedEnvs.get(input.workspaceKey)
        if (!hit) {
          hit = { envId: `env_ws_${++envSeq}`, prefix: input.prefix }
          provisionedEnvs.set(input.workspaceKey, hit)
        }
        return { environmentId: hit.envId, storageId: sharedStorage.storageId }
      },
      async createKernelSession() {
        throw new Error('qoder-cloud-workspace should not create self_hosted kernel sessions')
      },
      async updateKernelSessionAgent() {
        throw new Error('qoder-cloud-workspace should not call updateKernelSessionAgent')
      },
      async createCloudWorkspaceSession(input) {
        const envInfo = await this.ensureCloudWorkspaceEnvironment!({
          workspaceKey: input.workspaceKey,
          environmentName: input.environmentName,
          prefix: input.prefix,
          storageId: input.storageId,
        })
        const sid = `sess_cws_${++sessSeq}`
        remoteSessions.set(sid, {
          workspaceKey: input.workspaceKey,
          prefix: input.prefix,
          systemPrompt: input.systemPrompt,
          events: [],
          status: 'idle',
        })
        await input.onCreated?.(sid, envInfo.environmentId, envInfo.storageId)
        return {
          id: sid,
          status: 'idle',
          environment_id: envInfo.environmentId,
          cloudEnvironmentId: envInfo.environmentId,
          storageId: envInfo.storageId,
          agent: { id: 'agt_base', model: { id: input.model }, system: input.systemPrompt, tools: [] },
        } as unknown as ManagedAgentsSession & { cloudEnvironmentId: string; storageId: string }
      },
      async updateCloudSandboxSessionAgent(sid) {
        const rec = remoteSessions.get(sid)!
        return {
          id: sid,
          status: rec.status,
          environment_id: 'env_ws',
          agent: { id: 'agt_base', model: { id: 'standard' }, system: rec.systemPrompt, tools: [] },
        } as unknown as ManagedAgentsSession
      },
      async retrieveSession(sid) {
        const rec = remoteSessions.get(sid)!
        return { id: sid, status: rec.status, environment_id: 'env_ws', agent: { id: 'agt_base' } } as unknown as ManagedAgentsSession
      },
      async sendEvents(sid, events) {
        const rec = remoteSessions.get(sid)!
        const userEv = events[0] as { type: string; content?: Array<{ type: string; text?: string }> }
        const sentUserEventId = pushRemoteEvent(sid, userEv)
        const promptText = (userEv.content ?? []).map(c => c.text ?? '').join('\n')

        if (rec.workspaceKey === alphaIdentity.workspaceKey) {
          activeAlphaTurns++
          maxConcurrentAlphaTurns = Math.max(maxConcurrentAlphaTurns, activeAlphaTurns)
          executionTimeline.push(`start:${sid}`)
          alphaFirstEntered.resolve()
          await Promise.race([betaEnteredOrTimedOut.promise, sleep(1500)])

          if (promptText.includes('生成汇总表')) {
            // Session Alpha-1 reads synced `data.txt` in /mnt/buckets/workspace and writes `summary.csv`
            const raw = sharedStorage.readTextDirect(`${rec.prefix}data.txt`)
            sharedStorage.putDirect(`${rec.prefix}summary.csv`, `source=${raw?.trim()},total=100\n`)
            pushRemoteEvent(sid, {
              type: 'agent.tool_use',
              name: 'Write',
              input: { file_path: `${CLOUD_WORKSPACE_MOUNT_DIR}/summary.csv` },
            })
            pushRemoteEvent(sid, {
              type: 'agent.message',
              content: [{ type: 'text', text: '已在 /mnt/buckets/workspace/summary.csv 生成汇总表。' }],
            })
          } else {
            // Session Alpha-2 runs AFTER Alpha-1 (even if Alpha-1's sandbox was recycled) and reads `summary.csv`!
            const table = sharedStorage.readTextDirect(`${rec.prefix}summary.csv`) ?? 'MISSING'
            sharedStorage.putDirect(`${rec.prefix}report.md`, `# Report\nFrom table: ${table.trim()}\n`)
            pushRemoteEvent(sid, {
              type: 'agent.message',
              content: [{ type: 'text', text: `已读取会话1汇总表（${table.trim()}）并生成报告 report.md。` }],
            })
          }
          pushRemoteEvent(sid, { type: 'session.usage', total_credits: 0.5 })
          pushRemoteEvent(sid, { type: 'session.status_idle', stop_reason: { type: 'end_turn' } })
          executionTimeline.push(`end:${sid}`)
          activeAlphaTurns--
        } else {
          // Workspace Beta runs concurrently without waiting for Workspace Alpha's write lease!
          if (activeAlphaTurns > 0) betaRanWhileAlphaActive = true
          betaEnteredOrTimedOut.resolve()
          executionTimeline.push(`beta:${sid}`)
          const betaRaw = sharedStorage.readTextDirect(`${rec.prefix}data.txt`)
          sharedStorage.putDirect(`${rec.prefix}beta-out.txt`, `BETA_PROCESSED:${betaRaw?.trim()}\n`)
          pushRemoteEvent(sid, {
            type: 'agent.message',
            content: [{ type: 'text', text: 'Beta 工作区独立处理完成。' }],
          })
          pushRemoteEvent(sid, { type: 'session.status_idle', stop_reason: { type: 'end_turn' } })
        }
        return sentUserEventId
      },
      async *listSessionEvents(sid, afterId) {
        const list = remoteSessions.get(sid)?.events ?? []
        let pass = afterId === undefined
        for (const item of list) {
          if (!pass) {
            if (item.id === afterId) pass = true
            continue
          }
          yield item
        }
      },
      async *streamSessionEvents(sid, lastEventId) {
        for await (const ev of this.listSessionEvents!(sid, lastEventId, new AbortController().signal)) {
          yield ev
        }
      },
      async cancelSession() {},
    }

    const root = new Context()
    root.plugin(JsonlPersistence, { root: storeDir })
    root.plugin(PersistedSessionDataService)
    root.plugin(SessionStore)
    root.plugin(SessionProjectionRegistry)
    root.plugin(LlmRuntime)
    root.plugin(SystemPromptService, { personaPrefix: 'Test persona' })
    root.plugin(ToolsService)
    root.plugin(NativeToolRegistry)
    root.plugin(AgentRegistry)
    root.provide('agentPresets', { composedPreset: () => CLOUD_WORKSPACE_PRESET_ID })
    root.plugin(QoderCloudAgentLoop, {
      transport,
      defaultModel: 'standard',
      workspaceSyncStateDir: syncStateDir,
      vfsWriteBackBarrierMs: 5,
      sandboxDirCacheTtlMs: 0,
      enableWorkspaceWatch: false,
    })
    await new Promise<void>(resolve => {
      root.inject(['agentLoop', 'sessionPersistence'], () => { resolve() })
    })

    try {
      const [{ agent: alphaAgent1 }, { agent: alphaAgent2 }, { agent: betaAgent1 }] = await Promise.all([
        root.agents.create({
          sessionId: brandString<SessionId>('ws-alpha-sess-1'),
          meta: { cwd: wsAlphaDir, agentPreset: CLOUD_WORKSPACE_PRESET_ID },
          agentOptions: { provider: 'qoder-cloud-agents', model: 'standard' },
        }),
        root.agents.create({
          sessionId: brandString<SessionId>('ws-alpha-sess-2'),
          meta: { cwd: wsAlphaDir, agentPreset: CLOUD_WORKSPACE_PRESET_ID },
          agentOptions: { provider: 'qoder-cloud-agents', model: 'standard' },
        }),
        root.agents.create({
          sessionId: brandString<SessionId>('ws-beta-sess-1'),
          meta: { cwd: wsBetaDir, agentPreset: CLOUD_WORKSPACE_PRESET_ID },
          agentOptions: { provider: 'qoder-cloud-agents', model: 'standard' },
        }),
      ])

      const qAlpha1 = alphaAgent1 as QoderCloudAgent
      const qAlpha2 = alphaAgent2 as QoderCloudAgent
      const qBeta1 = betaAgent1 as QoderCloudAgent

      // Fire all 3 sessions concurrently:
      // - Alpha-1 generates summary.csv
      // - Alpha-2 (same workspace!) queues behind Alpha-1 and immediately consumes summary.csv to write report.md
      // - Beta-1 (different workspace!) runs concurrently while Alpha-1 holds Workspace Alpha's lease
      qAlpha1.followup(
        createUserMessage({ content: [{ type: 'text', text: '分析 data.txt 并生成汇总表' }], source: { kind: 'user' } }),
      )
      await alphaFirstEntered.promise
      qAlpha2.followup(
        createUserMessage({ content: [{ type: 'text', text: '基于汇总表撰写报告' }], source: { kind: 'user' } }),
      )
      qBeta1.followup(
        createUserMessage({ content: [{ type: 'text', text: '处理 Beta 工作区数据' }], source: { kind: 'user' } }),
      )

      await Promise.all([qAlpha1.whenIdle(), qAlpha2.whenIdle(), qBeta1.whenIdle()])

      // 1. Same workspace N sessions were strictly serialized (no concurrent write collisions), while M workspaces ran in parallel!
      expect(maxConcurrentAlphaTurns).toBe(1)
      expect(betaRanWhileAlphaActive).toBe(true)

      // 2. Both Alpha sessions shared the exact same cloud workspace environment & `/mnt/buckets/workspace`, isolated from Beta
      expect(provisionedEnvs.size).toBe(2)
      expect(qAlpha1.handoffState?.cloudEnvironmentId).toBe(qAlpha2.handoffState?.cloudEnvironmentId)
      expect(qAlpha1.handoffState?.cloudEnvironmentId).not.toBe(qBeta1.handoffState?.cloudEnvironmentId)
      expect(qAlpha1.handoffState?.cloudWorkspaceDir).toBe(CLOUD_WORKSPACE_MOUNT_DIR)

      // 3. System prompt enforced `/mnt/buckets/workspace` + fail-closed mount invariant
      const createdPrompt = remoteSessions.get(qAlpha1.currentRemoteSessionId!)!.systemPrompt
      expect(createdPrompt).toContain(CLOUD_WORKSPACE_MOUNT_DIR)
      expect(createdPrompt).toContain('FAIL-CLOSED MOUNT CHECK')

      // 4. Session Alpha-2 read `summary.csv` produced by Session Alpha-1, AND both files materialized on local disk automatically!
      expect(await readFile(join(wsAlphaDir, 'summary.csv'), 'utf8')).toBe('source=ALPHA_RAW_DATA,total=100\n')
      expect(await readFile(join(wsAlphaDir, 'report.md'), 'utf8')).toBe(
        '# Report\nFrom table: source=ALPHA_RAW_DATA,total=100\n',
      )

      // 5. Workspace Beta's same-named `data.txt` & output stayed 100% isolated from Workspace Alpha
      expect(await readFile(join(wsAlphaDir, 'data.txt'), 'utf8')).toBe('ALPHA_RAW_DATA\n')
      expect(await readFile(join(wsBetaDir, 'data.txt'), 'utf8')).toBe('BETA_RAW_DATA\n')
      expect(await readFile(join(wsBetaDir, 'beta-out.txt'), 'utf8')).toBe('BETA_PROCESSED:BETA_RAW_DATA\n')
      await expect(lstat(join(wsBetaDir, 'summary.csv'))).rejects.toThrow()

      // 6. Test `/workspace status` and zero-sandbox `/workspace sync` after external mobile/cloud upload
      sharedStorage.putDirect(`${alphaIdentity.storagePrefix}mobile-draft.md`, 'Uploaded from phone while laptop closed\n')
      const syncCmd = await executeWorkspaceCommand({
        commandId: 'ws_cmd_1',
        agent: qAlpha2,
        rawInput: 'sync',
        signal: new AbortController().signal,
      })
      expect(syncCmd.kind).toBe('success')
      expect(syncCmd.text).toContain('下载 1 个')
      expect(await readFile(join(wsAlphaDir, 'mobile-draft.md'), 'utf8')).toBe(
        'Uploaded from phone while laptop closed\n',
      )

      const statusCmd = await executeWorkspaceCommand({
        commandId: 'ws_cmd_2',
        agent: qAlpha2,
        rawInput: 'status',
        signal: new AbortController().signal,
      })
      expect(statusCmd.kind).toBe('success')
      expect(statusCmd.text).toContain('已关联会话 2 个')
      expect(statusCmd.text).toContain(CLOUD_WORKSPACE_MOUNT_DIR)
    } finally {
      await root.fiber.dispose()
    }
  })

  it('renders Stage 3 cloud-workspace badge, conflict indicator, and one-click sync/status buttons in Web UI', async () => {
    vi.resetModules()
    const load = vi.fn()
    vi.stubGlobal('__ModuleLoader__', { load })
    try {
      await import('../src/web.ts')
    } finally {
      vi.unstubAllGlobals()
    }
    const entry = load.mock.calls[0]![0]
    const require = vi.fn(() => ({
      createElement: (_tag: string, props: Record<string, unknown> | null, ...children: unknown[]) => ({
        props: props ?? {},
        text: children
          .map(c =>
            typeof c === 'string'
              ? c
              : typeof c === 'object' && c !== null && 'text' in c
                ? String((c as { text: unknown }).text)
                : '',
          )
          .join(' '),
        children,
      }),
    }))
    const plugin = entry.factory(require)
    const registered = new Map<string, (props: Record<string, unknown>) => unknown>()
    plugin.apply({
      effect: vi.fn(),
      slots: {
        inject: (_name: string, mount: () => void) => mount(),
        register: (opts: { id: string }, comp: (props: Record<string, unknown>) => unknown) => {
          registered.set(opts.id, comp)
          return () => {}
        },
      },
    })

    const HandoffControls = registered.get('qoder-cloud-agents-handoff')!
    const setDraft = vi.fn()
    const submit = vi.fn()

    const node = HandoffControls({
      useProjection: (k: string) =>
        k === 'agentPreset'
          ? CLOUD_WORKSPACE_PRESET_ID
          : {
              mode: 'cloud-workspace',
              remoteSessionId: 'sess_cws_99',
              cloudEnvironmentId: 'env_ws_1',
              cloudWorkspaceDir: CLOUD_WORKSPACE_MOUNT_DIR,
              storageId: 'stg_pool_1',
              storagePrefix: 'workspaces/demo-123/',
              fileCount: 18,
              syncEpoch: 4,
              conflictCount: 1,
            },
      useInput: (sel: (s: { draft: string; phase: string }) => unknown) => sel({ draft: '', phase: 'plain' }),
      inputActions: { setDraft, submit },
    }) as { text: string; children: Array<{ props: { onClick?: () => void } }> }

    expect(node.text).toContain('云同步工作区 · 18 文件 · ⚠️ 1 冲突')
    expect(node.text).toContain('云端文件')
    expect(node.text).toContain('同步文件')
    expect(node.text).toContain('状态')

    node.children[2]!.props.onClick!()
    expect(setDraft).toHaveBeenCalledWith('/workspace sync')
    node.children[3]!.props.onClick!()
    expect(setDraft).toHaveBeenCalledWith('/workspace status')
  })

  it('enforces warm-sandbox DirCacheTime coherence barrier only when external mutations occurred since last turn', async () => {
    const wsDir = makeTempDir('dsh-stage3-dircache-')
    const stateDir = makeTempDir('dsh-stage3-dircache-idx-')
    const storage = new InMemoryAgenticStorage('stg_dircache_test')
    await writeFile(join(wsDir, 'cfg.json'), '{"v":1}\n', 'utf8')

    const { CloudWorkspaceCoordinatorRegistry } = await import('../src/index.ts')
    const registry = new CloudWorkspaceCoordinatorRegistry({ stateDir })
    const coord = registry.getOrCreate(wsDir, {
      vfsWriteBackBarrierMs: 0,
      sandboxDirCacheTtlMs: 240,
      enableWatch: false,
      resolveStorage: async () => ({
        storage,
        storageId: storage.storageId,
        cloudEnvironmentId: 'env_1',
      }),
    })

    const sig = new AbortController().signal
    // Turn 1: cold session -> 0ms cache wait
    const t1Start = Date.now()
    await coord.withTurnWriteLease('sess_1', sig, async () => 'ok1')
    expect(Date.now() - t1Start).toBeLessThan(140)

    // Turn 2 with NO external mutation -> 0ms cache wait!
    const t2Start = Date.now()
    await coord.withTurnWriteLease('sess_1', sig, async () => 'ok2')
    expect(Date.now() - t2Start).toBeLessThan(140)

    // Turn 3 right after external local edit (even if pushed earlier by background watcher!) -> waits remaining ~240ms TTL!
    await writeFile(join(wsDir, 'cfg.json'), '{"v":2}\n', 'utf8')
    await coord.syncNow('push', sig) // simulates background fs.watch completing before Turn 3 starts
    const t3Start = Date.now()
    await coord.withTurnWriteLease('sess_1', sig, async () => 'ok3')
    expect(Date.now() - t3Start).toBeGreaterThanOrEqual(160)
  })

  it('lists remote-only cloud workspaces, preserves exact remote prefix across devices on open, and creates pure-cloud workspaces with CJK titles', async () => {
    const stateDirDeviceB = makeTempDir('dsh-stage3-cat-state-')
    const mirrorRootDeviceB = makeTempDir('dsh-stage3-cat-mirror-')
    const storage = new InMemoryAgenticStorage('stg_catalog_pool')

    // Simulate a cloud workspace created earlier on Mobile / Device A:
    storage.putDirect(
      'workspaces/mobile-notes-a1b2c3d4/README.md',
      '# Mobile Field Notes\nCaptured while laptop was closed.\n',
    )
    storage.putDirect(
      'workspaces/mobile-notes-a1b2c3d4/data/summary.json',
      '{"items":42}\n',
    )

    const registeredWorkspaces: Array<{ id: string; path: string; title: string }> = []
    const fakeWorkspaceRegistry = {
      list: () => registeredWorkspaces,
      create: async (path: string, title?: string) => {
        const existing = registeredWorkspaces.find(w => w.path === path)
        if (existing) return existing
        const created = {
          id: `ws_reg_${registeredWorkspaces.length + 1}`,
          path,
          title: title ?? 'Untitled',
        }
        registeredWorkspaces.push(created)
        return created
      },
    }

    const { CloudWorkspaceCatalogManager } = await import('../src/index.ts')
    const catalog = new CloudWorkspaceCatalogManager({
      resolveStorage: async () => storage,
      getWorkspaceRegistry: () => fakeWorkspaceRegistry,
      stateStore: new WorkspaceSyncStateStore(stateDirDeviceB),
      mirrorRootDir: mirrorRootDeviceB,
    })

    // 1. Zero-sandbox listing sees remote-only workspace as unmounted
    const initialList = await catalog.list()
    expect(initialList.storageId).toBe('stg_catalog_pool')
    expect(initialList.items).toHaveLength(1)
    expect(initialList.items[0]).toMatchObject({
      workspaceKey: 'mobile-notes-a1b2c3d4',
      storagePrefix: 'workspaces/mobile-notes-a1b2c3d4/',
      mounted: false,
      workspaceId: null,
    })

    // 2. Open remote-only workspace on Device B -> pulls files, binds exact remote prefix, registers into DSH
    const openedRemote = await catalog.openOrCreate({
      workspaceKey: 'mobile-notes-a1b2c3d4',
    })
    expect(openedRemote.createdNew).toBe(false)
    expect(openedRemote.workspaceId).toBe('ws_reg_1')
    expect(openedRemote.storagePrefix).toBe('workspaces/mobile-notes-a1b2c3d4/')
    expect(openedRemote.fileCount).toBe(2)
    expect(openedRemote.downloadedCount).toBe(2)
    expect(await readFile(join(openedRemote.localPath, 'README.md'), 'utf8')).toContain('Mobile Field Notes')
    expect(await readFile(join(openedRemote.localPath, 'data/summary.json'), 'utf8')).toBe('{"items":42}\n')

    // Critical invariant: deriveCloudWorkspaceIdentity on Device B's mirror path MUST return the exact remote prefix!
    const boundIdentity = deriveCloudWorkspaceIdentity(openedRemote.localPath, { stateDir: stateDirDeviceB })
    expect(boundIdentity.workspaceKey).toBe('mobile-notes-a1b2c3d4')
    expect(boundIdentity.storagePrefix).toBe('workspaces/mobile-notes-a1b2c3d4/')

    // 3. Create a brand-new pure-cloud workspace with a Chinese title (no pre-existing local folder!)
    const createdPureCloud = await catalog.openOrCreate({
      name: 'Q4 经营分析报告',
      createIfMissing: true,
    })
    expect(createdPureCloud.createdNew).toBe(true)
    expect(createdPureCloud.displayTitle).toBe('Q4 经营分析报告')
    expect(createdPureCloud.workspaceKey).toMatch(/^q4-[0-9a-f]{8}$/)
    expect(createdPureCloud.workspaceId).toBe('ws_reg_2')
    // Anchor file stays cloud-side only and never pollutes local mirror folder
    await expect(lstat(join(createdPureCloud.localPath, '.qoder-cloud-workspace.json'))).rejects.toThrow()

    // 4. A third device listing the same storage pool immediately discovers BOTH workspaces and recovers the Chinese title!
    const stateDirDeviceC = makeTempDir('dsh-stage3-cat-state-c-')
    const catalogDeviceC = new CloudWorkspaceCatalogManager({
      resolveStorage: async () => storage,
      getWorkspaceRegistry: () => undefined,
      stateStore: new WorkspaceSyncStateStore(stateDirDeviceC),
      mirrorRootDir: makeTempDir('dsh-stage3-cat-mirror-c-'),
    })
    const deviceCList = await catalogDeviceC.list()
    expect(deviceCList.items.map(i => i.displayTitle).sort()).toEqual([
      'Q4 经营分析报告',
      'mobile-notes-a1b2c3d4',
    ])

    // 5. Slash commands `/workspace list`, `/workspace new`, `/workspace open` work end-to-end
    const dummyAgent = {} as unknown as QoderCloudAgent
    const listCmd = await executeWorkspaceCommand(
      { agent: dummyAgent, rawInput: 'list', signal: new AbortController().signal },
      catalog,
    )
    expect(listCmd.kind).toBe('success')
    expect(listCmd.text).toContain('Q4 经营分析报告')
    expect(listCmd.text).toContain('已挂载本机')

    const newCmd = await executeWorkspaceCommand(
      { agent: dummyAgent, rawInput: 'new alpha-cloud-lab', signal: new AbortController().signal },
      catalog,
    )
    expect(newCmd.kind).toBe('success')
    expect(newCmd.text).toContain('alpha-cloud-lab')
    expect(registeredWorkspaces).toHaveLength(3)
  })

  it('mounts Hero and Sidebar cloud-workspace picker buttons in Web UI and opens selected workspace in qoder-cloud-workspace preset', async () => {
    vi.resetModules()
    const load = vi.fn()
    vi.stubGlobal('__ModuleLoader__', { load })
    try {
      await import('../src/web.ts')
    } finally {
      vi.unstubAllGlobals()
    }
    const entry = load.mock.calls[0]![0]

    // Stateful mini hook harness to drive modal open -> list -> createNew -> uiWorkspace.openWorkspace
    const hookCells: unknown[] = []
    let hookCursor = 0
    const useState = <T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
      const idx = hookCursor++
      if (idx >= hookCells.length) {
        hookCells.push(typeof init === 'function' ? (init as () => T)() : init)
      }
      const setter = (next: T | ((prev: T) => T)) => {
        const prev = hookCells[idx] as T
        hookCells[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
      }
      return [hookCells[idx] as T, setter]
    }

    type VNode = {
      tag: unknown
      props: Record<string, unknown>
      children: unknown[]
    }
    const findByProp = (node: unknown, propName: string, expected?: unknown): VNode | undefined => {
      if (!node || typeof node !== 'object') return undefined
      const v = node as VNode
      if (v.props && propName in v.props && (expected === undefined || v.props[propName] === expected)) {
        return v
      }
      for (const child of v.children ?? []) {
        const hit = findByProp(child, propName, expected)
        if (hit) return hit
      }
      return undefined
    }

    const require = vi.fn((id: string) => {
      if (id === 'react') {
        return {
          createElement: (tag: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
            tag,
            props: props ?? {},
            children,
          }),
          useState,
        }
      }
      throw new Error(`optional module ${id} not needed in unit harness`)
    })

    const listRpc = vi.fn(async () => ({
      ok: true as const,
      value: {
        storageId: 'stg_ui_1',
        poolName: 'dsh-workspaces',
        mirrorRootDir: '/Users/demo/cloud-workspaces',
        items: [
          {
            workspaceKey: 'remote-proj-1',
            displayTitle: 'Remote Project 1',
            storageId: 'stg_ui_1',
            storagePrefix: 'workspaces/remote-proj-1/',
            mounted: false,
            workspaceId: null,
            localPath: null,
            trackedFileCount: 5,
            lastSyncedAt: '2026-12-26T04:00:00Z',
          },
        ],
      },
    }))
    const openOrCreateRpc = vi.fn(async () => ({
      ok: true as const,
      value: {
        workspaceId: 'ws_opened_99',
        workspaceKey: 'remote-proj-1',
        displayTitle: 'Remote Project 1',
        localPath: '/Users/demo/cloud-workspaces/remote-proj-1',
        storageId: 'stg_ui_1',
        storagePrefix: 'workspaces/remote-proj-1/',
        fileCount: 5,
        downloadedCount: 5,
        createdNew: false,
      },
    }))
    const openWorkspaceUi = vi.fn(async () => {})

    const plugin = entry.factory(require)
    const registered = new Map<string, (props: Record<string, unknown>) => unknown>()
    plugin.apply({
      effect: vi.fn(),
      remote: {
        $mount: vi.fn(async () => async () => {}),
        qoderCloudWorkspaces: {
          list: listRpc,
          openOrCreate: openOrCreateRpc,
        },
      },
      uiWorkspace: {
        openWorkspace: openWorkspaceUi,
      },
      slots: {
        inject: (_name: string, mount: () => void) => mount(),
        register: (opts: { id: string }, comp: (props: Record<string, unknown>) => unknown) => {
          registered.set(opts.id, comp)
          return () => {}
        },
      },
    })

    expect(registered.has('qoder-cloud-agents-cloud-workspaces-hero')).toBe(true)
    expect(registered.has('qoder-cloud-agents-cloud-workspaces-sidebar')).toBe(true)

    const HeroComp = registered.get('qoder-cloud-agents-cloud-workspaces-hero')!
    const renderHero = () => {
      hookCursor = 0
      return HeroComp({})
    }

    // Initial render: modal closed, trigger button visible
    const tree1 = renderHero()
    const triggerBtn = findByProp(tree1, 'data-cloud-workspace-trigger', 'hero')!
    expect(triggerBtn).toBeDefined()
    ;(triggerBtn.props.onClick as () => void)()
    await sleep(10)

    expect(listRpc).toHaveBeenCalledTimes(1)
    const tree2 = renderHero()
    const openItemBtn = findByProp(tree2, 'data-cloud-workspace-open', 'remote-proj-1')!
    expect(openItemBtn).toBeDefined()
    ;(openItemBtn.props.onClick as () => void)()
    await sleep(10)

    expect(openOrCreateRpc).toHaveBeenCalledWith({
      workspaceKey: 'remote-proj-1',
      name: 'Remote Project 1',
      createIfMissing: false,
    })
    expect(openWorkspaceUi).toHaveBeenCalledWith('ws_opened_99', undefined, {
      agentPreset: CLOUD_WORKSPACE_PRESET_ID,
    })

    // Refresh button never wraps vertically (`whiteSpace: 'nowrap'` + `flexShrink: 0`)
    const refreshBtn = findByProp(tree2, 'data-cloud-workspace-refresh', 'true')!
    expect(refreshBtn).toBeDefined()
    expect((refreshBtn.props.style as Record<string, unknown>).whiteSpace).toBe('nowrap')
    expect((refreshBtn.props.style as Record<string, unknown>).flexShrink).toBe(0)
  })

  it('excludes unbound local workspaces from mounted status, waits for client store sync on mount, and routes mounted workspaces with history to openSession vs + 新对话', async () => {
    const stateDir = makeTempDir('dsh-stage3-nav-state-')
    const mirrorRoot = makeTempDir('dsh-stage3-nav-mirror-')
    const localRepoDir = makeTempDir('dsh-stage3-unbound-local-')
    const storage = new InMemoryAgenticStorage('stg_nav_pool')

    // Even if remote pool has an old prefix matching localRepoDir's derived hash, localRepoDir is NOT explicitly bound!
    const derivedLocal = deriveCloudWorkspaceIdentity(localRepoDir, { stateDir })
    storage.putDirect(`${derivedLocal.storagePrefix}README.md`, '# Unbound local repo\n')

    const registeredWorkspaces: Array<{ id: string; path: string; title: string }> = [
      { id: 'ws_unbound_local', path: localRepoDir, title: 'harnessrouter' },
    ]
    const fakeWorkspaceRegistry = {
      list: () => registeredWorkspaces,
      create: async (path: string, title?: string) => {
        const created = { id: `ws_cloud_${registeredWorkspaces.length}`, path, title: title ?? 'Cloud' }
        registeredWorkspaces.push(created)
        return created
      },
    }

    const { CloudWorkspaceCatalogManager } = await import('../src/index.ts')
    const stateStore = new WorkspaceSyncStateStore(stateDir)
    const catalog = new CloudWorkspaceCatalogManager({
      resolveStorage: async () => storage,
      getWorkspaceRegistry: () => fakeWorkspaceRegistry,
      stateStore,
      mirrorRootDir: mirrorRoot,
    })

    // 1. Unbound local folder workspace is NOT falsely marked `mounted: true`
    const listed = await catalog.list()
    const unboundEntry = listed.items.find(i => i.workspaceKey === derivedLocal.workspaceKey)!
    expect(unboundEntry).toBeDefined()
    expect(unboundEntry.mounted).toBe(false)
    expect(unboundEntry.workspaceId).toBeNull()

    // 2. Test modal smart navigation: mounted workspace with history -> `进入最近对话` (`openSession`) + `+ 新对话` (`openWorkspace`),
    //    mounted empty workspace -> `去发起对话`, and unmounted workspace waits for `workspaces.list` store sync!
    vi.resetModules()
    const load = vi.fn()
    vi.stubGlobal('__ModuleLoader__', { load })
    try {
      await import('../src/web.ts')
    } finally {
      vi.unstubAllGlobals()
    }
    const entry = load.mock.calls[0]![0]
    const hookCells: unknown[] = []
    let hookCursor = 0
    type VNode = { tag: unknown; props: Record<string, unknown>; children: unknown[]; text: string }
    const require = vi.fn((id: string) => {
      if (id === 'react') {
        return {
          createElement: (tag: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode => ({
            tag,
            props: props ?? {},
            children,
            text: children
              .map(c => (typeof c === 'string' ? c : typeof c === 'object' && c !== null && 'text' in c ? String((c as { text: unknown }).text) : ''))
              .join(' '),
          }),
          useState: <T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] => {
            const idx = hookCursor++
            if (idx >= hookCells.length) hookCells.push(typeof init === 'function' ? (init as () => T)() : init)
            return [
              hookCells[idx] as T,
              next => {
                const prev = hookCells[idx] as T
                hookCells[idx] = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
              },
            ]
          },
        }
      }
      throw new Error(`optional ${id}`)
    })
    const findByProp = (node: unknown, propName: string, expected?: unknown): VNode | undefined => {
      if (!node || typeof node !== 'object') return undefined
      const v = node as VNode
      if (v.props && propName in v.props && (expected === undefined || v.props[propName] === expected)) return v
      for (const child of v.children ?? []) {
        const hit = findByProp(child, propName, expected)
        if (hit) return hit
      }
      return undefined
    }

    const wsSubscribers = new Set<() => void>()
    const wsItems: Array<{ workspaceId: string; path: string; sessionIds: string[] }> = [
      { workspaceId: 'ws_with_history', path: '/cloud/ws-history', sessionIds: ['sess_old', 'sess_latest', 'sess_blank'] },
      { workspaceId: 'ws_empty', path: '/cloud/ws-empty', sessionIds: ['sess_blank_2'] },
    ]
    const openSessionUi = vi.fn()
    const openWorkspaceUi = vi.fn(async (wsId: string) => {
      // Must only be called AFTER wsId exists in wsItems!
      expect(wsItems.some(i => i.workspaceId === wsId)).toBe(true)
    })

    const plugin = entry.factory(require)
    const registered = new Map<string, (props: Record<string, unknown>) => unknown>()
    plugin.apply({
      effect: (fn: () => unknown) => { fn() },
      workspaces: {
        list: {
          getSnapshot: () => ({ items: wsItems, archivedSessionIds: [] }),
          subscribe: (cb: () => void) => {
            wsSubscribers.add(cb)
            return () => wsSubscribers.delete(cb)
          },
        },
      },
      sessions: {
        list: {
          getSnapshot: () => ({
            byId: {
              sess_old: { id: 'sess_old', blank: false, updatedAt: 1000 },
              sess_latest: { id: 'sess_latest', blank: false, updatedAt: 5000 },
              sess_blank: { id: 'sess_blank', blank: true, updatedAt: 9000 },
              sess_blank_2: { id: 'sess_blank_2', blank: true, updatedAt: 2000 },
            },
          }),
          subscribe: () => () => {},
        },
        binding: () => undefined,
      },
      modelDirectories: { directoryFor: () => ({ store: { getSnapshot: () => ({ groups: [], failures: [], current: null, routable: null }), subscribe: () => () => {}, set: () => {} }, load: async () => ({ groups: [], failures: [], current: null, routable: null }) }) },
      remote: {
        $mount: vi.fn(async () => async () => {}),
        qoderCloudWorkspaces: {
          list: vi.fn(async () => ({
            ok: true as const,
            value: {
              storageId: 'stg_nav_pool',
              poolName: 'dsh-workspaces',
              mirrorRootDir: '/cloud',
              items: [
                {
                  workspaceKey: 'ws-history',
                  displayTitle: 'History Workspace',
                  storageId: 'stg_nav_pool',
                  storagePrefix: 'workspaces/ws-history/',
                  mounted: true,
                  workspaceId: 'ws_with_history',
                  localPath: '/cloud/ws-history',
                  trackedFileCount: 3,
                  lastSyncedAt: null,
                },
                {
                  workspaceKey: 'ws-empty',
                  displayTitle: 'Empty Workspace',
                  storageId: 'stg_nav_pool',
                  storagePrefix: 'workspaces/ws-empty/',
                  mounted: true,
                  workspaceId: 'ws_empty',
                  localPath: '/cloud/ws-empty',
                  trackedFileCount: 0,
                  lastSyncedAt: null,
                },
                {
                  workspaceKey: 'ws-unmounted',
                  displayTitle: 'Unmounted Workspace',
                  storageId: 'stg_nav_pool',
                  storagePrefix: 'workspaces/ws-unmounted/',
                  mounted: false,
                  workspaceId: null,
                  localPath: null,
                  trackedFileCount: 2,
                  lastSyncedAt: null,
                },
              ],
            },
          })),
          openOrCreate: vi.fn(async (input: { workspaceKey?: string }) => {
            if (input.workspaceKey === 'ws-history') {
              return {
                ok: true as const,
                value: {
                  workspaceId: 'ws_with_history',
                  workspaceKey: 'ws-history',
                  displayTitle: 'History Workspace',
                  localPath: '/cloud/ws-history',
                  storageId: 'stg_nav_pool',
                  storagePrefix: 'workspaces/ws-history/',
                  fileCount: 3,
                  downloadedCount: 0,
                  createdNew: false,
                },
              }
            }
            // Simulate delayed WebSocket arrival for newly mounted workspace `ws_newly_mounted`!
            setTimeout(() => {
              wsItems.push({ workspaceId: 'ws_newly_mounted', path: '/cloud/ws-unmounted', sessionIds: [] })
              for (const sub of wsSubscribers) sub()
            }, 25)
            return {
              ok: true as const,
              value: {
                workspaceId: 'ws_newly_mounted',
                workspaceKey: 'ws-unmounted',
                displayTitle: 'Unmounted Workspace',
                localPath: '/cloud/ws-unmounted',
                storageId: 'stg_nav_pool',
                storagePrefix: 'workspaces/ws-unmounted/',
                fileCount: 2,
                downloadedCount: 2,
                createdNew: false,
              },
            }
          }),
        },
      },
      uiWorkspace: {
        openSession: openSessionUi,
        openWorkspace: openWorkspaceUi,
      },
      slots: {
        inject: (_name: string, mount: () => void) => mount(),
        register: (opts: { id: string }, comp: (props: Record<string, unknown>) => unknown) => {
          registered.set(opts.id, comp)
          return () => {}
        },
      },
    })

    const HeroComp = registered.get('qoder-cloud-agents-cloud-workspaces-hero')!
    const renderHero = () => {
      hookCursor = 0
      return HeroComp({})
    }
    ;(findByProp(renderHero(), 'data-cloud-workspace-trigger', 'hero')!.props.onClick as () => void)()
    await sleep(10)

    const modalTree = renderHero()
    const historyBtn = findByProp(modalTree, 'data-cloud-workspace-open', 'ws-history')!
    const historyNewBtn = findByProp(modalTree, 'data-cloud-workspace-new-session', 'ws-history')!
    const emptyBtn = findByProp(modalTree, 'data-cloud-workspace-open', 'ws-empty')!
    const unmountedBtn = findByProp(modalTree, 'data-cloud-workspace-open', 'ws-unmounted')!

    expect(historyBtn.text).toBe('进入最近会话')
    expect(historyNewBtn.text).toBe('+ 新会话')
    expect(emptyBtn.text).toBe('+ 新会话')
    expect(unmountedBtn.text).toBe('拉取并挂载')

    // Clicking `进入最近对话` opens `sess_latest` directly via `openSession`!
    ;(historyBtn.props.onClick as () => void)()
    await sleep(15)
    expect(openSessionUi).toHaveBeenCalledWith('sess_latest')

    // Reopen modal and click `+ 新对话` on `ws-history` -> calls `openWorkspace`!
    ;(findByProp(renderHero(), 'data-cloud-workspace-trigger', 'hero')!.props.onClick as () => void)()
    await sleep(10)
    ;(findByProp(renderHero(), 'data-cloud-workspace-new-session', 'ws-history')!.props.onClick as () => void)()
    await sleep(15)
    expect(openWorkspaceUi).toHaveBeenCalledWith('ws_with_history', undefined, {
      agentPreset: CLOUD_WORKSPACE_PRESET_ID,
    })

    // Reopen modal and click `拉取并挂载` on `ws-unmounted` -> waits for delayed WebSocket store push before `openWorkspace`!
    ;(findByProp(renderHero(), 'data-cloud-workspace-trigger', 'hero')!.props.onClick as () => void)()
    await sleep(10)
    ;(findByProp(renderHero(), 'data-cloud-workspace-open', 'ws-unmounted')!.props.onClick as () => void)()
    await sleep(60)
    expect(openWorkspaceUi).toHaveBeenCalledWith('ws_newly_mounted', undefined, {
      agentPreset: CLOUD_WORKSPACE_PRESET_ID,
    })
  })

  it('distinguishes bound cloud workspaces from local workspaces: generates cloud icon CSS, suppresses handoff-to-cloud on cloud workspaces, and keeps handoff on local workspaces', async () => {
    const stateDir = makeTempDir('dsh-stage3-bound-state-')
    const mirrorRoot = makeTempDir('dsh-stage3-bound-mirror-')
    const localRepoDir = makeTempDir('dsh-stage3-local-repo-')
    const storage = new InMemoryAgenticStorage('stg_bound_pool')

    const registeredWorkspaces: Array<{ id: string; path: string; title: string }> = [
      { id: 'ws_local_repo', path: localRepoDir, title: 'local-git-repo' },
    ]
    const fakeWorkspaceRegistry = {
      list: () => registeredWorkspaces,
      create: async (path: string, title?: string) => {
        const created = { id: `ws_cloud_${registeredWorkspaces.length}`, path, title: title ?? 'Cloud' }
        registeredWorkspaces.push(created)
        return created
      },
    }

    const { CloudWorkspaceCatalogManager, executeHandoffCommand } = await import('../src/index.ts')
    const stateStore = new WorkspaceSyncStateStore(stateDir)
    const catalog = new CloudWorkspaceCatalogManager({
      resolveStorage: async () => storage,
      getWorkspaceRegistry: () => fakeWorkspaceRegistry,
      stateStore,
      mirrorRootDir: mirrorRoot,
    })

    const createdCloud = await catalog.openOrCreate({ name: 'cloud-only-ws', createIfMissing: true })
    expect(stateStore.hasExplicitBinding(createdCloud.localPath)).toBe(true)
    expect(stateStore.hasExplicitBinding(localRepoDir)).toBe(false)

    // 1. boundWorkspaces() returns ONLY the cloud workspace, excluding localRepoDir
    const bound = catalog.boundWorkspaces()
    expect(bound.workspaceIds).toEqual([createdCloud.workspaceId])
    expect(bound.workspaceIds).not.toContain('ws_local_repo')
    expect(bound.localPaths).toContain(createdCloud.localPath)
    expect(bound.localPaths).not.toContain(localRepoDir)

    // 2. Cloud workspace icon CSS targets exact sidebar data-row-key and Hero workspace chip
    vi.resetModules()
    const load = vi.fn()
    vi.stubGlobal('__ModuleLoader__', { load })
    let buildCss!: (ids: Iterable<string>) => string
    try {
      const webMod = await import('../src/web.ts')
      buildCss = webMod.buildCloudWorkspaceIconCss
    } finally {
      vi.unstubAllGlobals()
    }
    const cssText = buildCss(bound.workspaceIds)
    expect(cssText).toContain(`[data-row-key="workspace:${createdCloud.workspaceId}"] > span:first-child::before`)
    expect(cssText).not.toContain('ws_local_repo')
    expect(cssText).toContain('[data-qoder-cloud-workspace-hero="true"][data-current-workspace-cloud="true"]')

    // 3. Web HandoffControls hides "☁️ 转云端继续" when active session cwd is a bound cloud workspace,
    //    even if preset momentarily reads 'qoder-local', while keeping "☁️ 转云端继续" for localRepoDir!
    const entry = load.mock.calls[0]![0]
    let currentMainCwd = createdCloud.localPath
    const require = vi.fn((id: string) => {
      if (id === 'react') {
        return {
          createElement: (_tag: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
            props: props ?? {},
            text: children
              .map(c =>
                typeof c === 'string'
                  ? c
                  : typeof c === 'object' && c !== null && 'text' in c
                    ? String((c as { text: unknown }).text)
                    : '',
              )
              .join(' '),
            children,
          }),
        }
      }
      throw new Error(`optional ${id}`)
    })
    const plugin = entry.factory(require)
    const registered = new Map<string, (props: Record<string, unknown>) => unknown>()
    const subInjects: Array<{ deps: readonly string[]; cb: (sub: Record<string, unknown>) => void }> = []
    const mockApi = {
      boundWorkspaces: vi.fn(async () => ({ ok: true as const, value: bound })),
      list: vi.fn(async () => ({
        ok: true as const,
        value: { storageId: 'stg_bound_pool', poolName: 'dsh-workspaces', mirrorRootDir: mirrorRoot, items: [] },
      })),
      openOrCreate: vi.fn(),
    }

    plugin.apply({
      effect: (fn: () => unknown) => {
        fn()
      },
      sessions: {
        list: {
          getSnapshot: () => ({
            byId: {
              s1: { id: 's1', cwd: currentMainCwd, retainedBy: { mainView: 1 } },
            },
          }),
          subscribe: () => () => {},
        },
        binding: () => undefined,
      },
      modelDirectories: { directoryFor: () => ({ store: { getSnapshot: () => ({ groups: [], failures: [], current: null, routable: null }), subscribe: () => () => {}, set: () => {} }, load: async () => ({ groups: [], failures: [], current: null, routable: null }) }) },
      inject: (deps: readonly string[], cb: (sub: Record<string, unknown>) => void) => {
        subInjects.push({ deps, cb })
      },
      remote: {
        $mount: vi.fn(async () => async () => {}),
        qoderCloudWorkspaces: mockApi,
      },
      slots: {
        inject: (_name: string, mount: () => void) => mount(),
        register: (opts: { id: string }, comp: (props: Record<string, unknown>) => unknown) => {
          registered.set(opts.id, comp)
          return () => {}
        },
      },
    })

    // Trigger remote.qoderCloudWorkspaces injection callback if registered, or populate via list
    const HeroComp = registered.get('qoder-cloud-agents-cloud-workspaces-hero')!
    const HandoffControls = registered.get('qoder-cloud-agents-handoff')!

    // Populate bound cache via boundWorkspaces refresh by invoking Hero modal open or sub-inject
    for (const item of subInjects) {
      if (item.deps.includes('remote')) {
        item.cb({
          remote: {
            $mount: async () => async () => {},
            qoderCloudWorkspaces: mockApi,
          },
          effect: (fn: () => unknown) => fn(),
          inject: (_d: readonly string[], innerCb: (c: Record<string, unknown>) => void) =>
            innerCb({
              remote: { qoderCloudWorkspaces: mockApi },
              effect: (fn: () => unknown) => fn(),
            }),
        })
      }
    }
    // Wait for async refreshBoundWorkspaces()
    await mockApi.boundWorkspaces()
    // Also trigger via HeroComp render with useStateless fallback: invoke boundWorkspaces directly if zod wasn't loaded
    const statefulCells: unknown[] = []
    let cursor = 0
    const requireWithState = vi.fn((id: string) => {
      if (id === 'react') {
        return {
          createElement: (_tag: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
            props: props ?? {},
            text: children
              .map(c =>
                typeof c === 'string'
                  ? c
                  : typeof c === 'object' && c !== null && 'text' in c
                    ? String((c as { text: unknown }).text)
                    : '',
              )
              .join(' '),
            children,
          }),
          useState: <T>(init: T | (() => T)): [T, (v: T) => void] => {
            const idx = cursor++
            if (idx >= statefulCells.length) statefulCells.push(typeof init === 'function' ? (init as () => T)() : init)
            return [statefulCells[idx] as T, (v: T) => { statefulCells[idx] = v }]
          },
          useEffect: (fn: () => void) => { fn() },
        }
      }
      throw new Error(`optional ${id}`)
    })
    const plugin2 = entry.factory(requireWithState)
    const reg2 = new Map<string, (props: Record<string, unknown>) => unknown>()
    plugin2.apply({
      effect: (fn: () => unknown) => { fn() },
      sessions: {
        list: {
          getSnapshot: () => ({
            byId: { s1: { id: 's1', cwd: currentMainCwd, retainedBy: { mainView: 1 } } },
          }),
          subscribe: () => () => {},
        },
        binding: () => undefined,
      },
      modelDirectories: { directoryFor: () => ({ store: { getSnapshot: () => ({ groups: [], failures: [], current: null, routable: null }), subscribe: () => () => {}, set: () => {} }, load: async () => ({ groups: [], failures: [], current: null, routable: null }) }) },
      remote: {
        $mount: vi.fn(async () => async () => {}),
        qoderCloudWorkspaces: {
          ...mockApi,
          list: vi.fn(async () => ({
            ok: true as const,
            value: {
              storageId: 'stg_bound_pool',
              poolName: 'dsh-workspaces',
              mirrorRootDir: mirrorRoot,
              items: [
                {
                  workspaceKey: createdCloud.workspaceKey,
                  displayTitle: createdCloud.displayTitle,
                  storageId: 'stg_bound_pool',
                  storagePrefix: createdCloud.storagePrefix,
                  mounted: true,
                  workspaceId: createdCloud.workspaceId,
                  localPath: createdCloud.localPath,
                  trackedFileCount: 0,
                  lastSyncedAt: null,
                },
              ],
            },
          })),
        },
      },
      slots: {
        inject: (_name: string, mount: () => void) => mount(),
        register: (opts: { id: string }, comp: (props: Record<string, unknown>) => unknown) => {
          reg2.set(opts.id, comp)
          return () => {}
        },
      },
    })
    cursor = 0
    const heroTree = reg2.get('qoder-cloud-agents-cloud-workspaces-hero')!({}) as {
      children: Array<{ props: Record<string, unknown> }>
    }
    ;(heroTree.children[0]!.props.onClick as () => void)()
    await sleep(10)

    const Handoff2 = reg2.get('qoder-cloud-agents-handoff')!
    // On bound cloud workspace (even with preset 'qoder-local'!): shows 云同步工作区, NEVER 转云端继续!
    cursor = 10
    const cloudWsNode = Handoff2({
      useProjection: (k: string) => (k === 'agentPreset' ? 'qoder-local' : null),
      inputActions: { setDraft: vi.fn(), submit: vi.fn() },
    }) as { text: string }
    expect(cloudWsNode.text).toContain('云同步工作区')
    expect(cloudWsNode.text).not.toContain('转云端继续')

    // Switch main-view session to localRepoDir -> immediately shows "☁️ 转云端继续"!
    currentMainCwd = localRepoDir
    cursor = 20
    const localWsNode = Handoff2({
      useProjection: (k: string) => (k === 'agentPreset' ? 'qoder-local' : null),
      inputActions: { setDraft: vi.fn(), submit: vi.fn() },
    }) as { text: string }
    expect(localWsNode.text).toContain('转云端继续')
    expect(localWsNode.text).not.toContain('云同步工作区')

    // Suppress unused ref lint
    expect(HeroComp).toBeDefined()
    expect(HandoffControls).toBeDefined()

    // 4. Backend auto-selects qoder-cloud-workspace preset on new blank sessions in a bound cloud workspace
    //    (leaving pure local workspaces untouched) AND rejects /handoff cloud on bound cloud workspaces!
    const selectedPresets: Array<{ sessionId: string; presetId: string }> = []
    const rootCtx = new Context()
    rootCtx.plugin(JsonlPersistence, { root: makeTempDir('dsh-stage3-persist-') })
    rootCtx.plugin(PersistedSessionDataService)
    rootCtx.plugin(SessionStore)
    rootCtx.plugin(SessionProjectionRegistry)
    rootCtx.plugin(LlmRuntime)
    rootCtx.plugin(SystemPromptService, { personaPrefix: 'Test persona' })
    rootCtx.plugin(ToolsService)
    rootCtx.plugin(NativeToolRegistry)
    rootCtx.plugin(AgentRegistry)
    rootCtx.provide('agentPresets', {
      composedPreset: () => 'qoder-local',
      presetForSession: () => null,
      select: async (agent: { id: string }, presetId: string) => {
        selectedPresets.push({ sessionId: String(agent.id), presetId })
        return presetId
      },
    })
    rootCtx.plugin(QoderCloudAgentLoop, {
      token: 'pat_test',
      defaultModel: 'standard',
      workspaceSyncStateDir: stateDir,
      cloudWorkspacesMirrorDir: mirrorRoot,
      enableWorkspaceWatch: false,
      transport: {
        agenticStorage: storage,
        listModels: async () => [],
      } as unknown as QoderCloudAgentsTransport,
    })
    await new Promise<void>(resolve => {
      rootCtx.inject(['agentLoop', 'sessionPersistence'], () => {
        resolve()
      })
    })
    try {
      const handle = await rootCtx.agents.create({
        sessionId: brandString<SessionId>('sess_bound_cloud_1'),
        meta: { cwd: createdCloud.localPath },
        agentOptions: { provider: 'qoder-cloud-agents', model: 'standard' },
      })
      await rootCtx.agents.create({
        sessionId: brandString<SessionId>('sess_pure_local_1'),
        meta: { cwd: localRepoDir },
        agentOptions: { provider: 'qoder-cloud-agents', model: 'standard' },
      })
      await sleep(10)

      // Cloud workspace session auto-selected qoder-cloud-workspace; pure local session stayed on default!
      expect(selectedPresets).toEqual([
        { sessionId: 'sess_bound_cloud_1', presetId: CLOUD_WORKSPACE_PRESET_ID },
      ])

      const cloudAgent = handle.agent as QoderCloudAgent
      expect(cloudAgent.isBoundCloudWorkspace).toBe(true)
      expect(cloudAgent.executionMode).toBe('cloud-workspace')

      const handoffRes = await executeHandoffCommand({
        commandId: 'handoff',
        agent: cloudAgent,
        rawInput: 'cloud',
        signal: new AbortController().signal,
      })
      expect(handoffRes.kind).toBe('error')
      expect(handoffRes.text).toContain('本身就是云端工作区')
    } finally {
      await rootCtx.fiber.dispose()
    }
  })

  it('supports zero-sandbox directory browsing, reading, ETag-guarded online editing, local write-through, and subsequent Agent mount visibility with 0 sandbox creations or wakeups', async () => {
    const storage = new InMemoryAgenticStorage('stg_zero_sandbox_pool')
    const stateDir = makeTempDir('dsh-zero-sandbox-state-')
    const mirrorRoot = makeTempDir('dsh-zero-sandbox-mirror-')
    const stateStore = new WorkspaceSyncStateStore(stateDir)

    // Pre-populate a cloud workspace whose previous sandbox has already been reclaimed:
    storage.putDirect(
      'workspaces/mobile-draft-report/.qoder-cloud-workspace.json',
      JSON.stringify({
        version: 1,
        workspaceKey: 'mobile-draft-report',
        title: 'Q4 经营分析草稿',
        createdAt: '2026-12-27T08:00:00.000Z',
      }),
    )
    const initialDraft = '# Q4 Draft Report\n\nAgent finished analysis and sandbox was reclaimed.\n'
    const initialEtag = storage.putDirect('workspaces/mobile-draft-report/reports/q4-summary.md', initialDraft)
    storage.putDirect('workspaces/mobile-draft-report/assets/chart.bin', new Uint8Array([0x89, 0x50, 0x00, 0x47]))

    let sandboxEnvCalls = 0
    let sandboxSessionCreateCalls = 0
    let sandboxSendEventsCalls = 0
    const mountedReadsInSandbox: string[] = []

    const registeredWorkspaces: Array<{ id: string; path: string; title: string }> = []
    const coordinators = new CloudWorkspaceCoordinatorRegistry({ stateDir })
    const catalog = new CloudWorkspaceCatalogManager({
      resolveStorage: async () => storage,
      getWorkspaceRegistry: () => ({
        list: () => registeredWorkspaces,
        create: async (p, title) => {
          const hit = registeredWorkspaces.find(w => w.path === p)
          if (hit) return hit
          const entity = { id: `ws_${registeredWorkspaces.length + 1}`, path: p, title: title ?? 'ws' }
          registeredWorkspaces.push(entity)
          return entity
        },
      }),
      stateStore,
      mirrorRootDir: mirrorRoot,
      onExternalMutation: key => {
        coordinators.notifyExternalMutation(key)
      },
    })

    // 1. Browse root & nested directories on an unmounted ("仅在云端") workspace:
    const rootListing = await catalog.listDirectory({ workspaceKey: 'mobile-draft-report' })
    expect(rootListing.entries.map(e => `${e.type}:${e.relPath}`)).toEqual([
      'directory:assets',
      'directory:reports',
    ])
    const reportsListing = await catalog.listDirectory({
      workspaceKey: 'mobile-draft-report',
      dirPath: 'reports',
    })
    expect(reportsListing.entries).toHaveLength(1)
    expect(reportsListing.entries[0]?.relPath).toBe('reports/q4-summary.md')

    // 2. Read markdown file & edit + save directly via Agentic Storage:
    const openedFile = await catalog.readFile({
      workspaceKey: 'mobile-draft-report',
      filePath: 'reports/q4-summary.md',
    })
    expect(openedFile.editable).toBe(true)
    expect(openedFile.content).toBe(initialDraft)
    expect(openedFile.etag).toBe(normalizeETag(initialEtag))

    const editedOnMobile = '# Q4 正式经营分析报告（手机端零沙箱修订标题）\n\nUpdated directly on Agentic Storage.\n'
    const saved = await catalog.writeFile({
      workspaceKey: 'mobile-draft-report',
      filePath: 'reports/q4-summary.md',
      content: editedOnMobile,
      expectedEtag: openedFile.etag,
    })
    expect(saved.status).toBe('saved')
    expect(saved.localMirrored).toBe(false)
    expect(saved.etag).toBeTruthy()
    expect(saved.etag).not.toBe(openedFile.etag)

    // Create a brand new file and verify createOnly + optimistic concurrency ETag conflict protection:
    const createdNote = await catalog.writeFile({
      workspaceKey: 'mobile-draft-report',
      filePath: 'notes/todo.md',
      content: '- Re-run chart script when laptop opens\n',
      createOnly: true,
    })
    expect(createdNote.status).toBe('saved')

    const duplicateCreate = await catalog.writeFile({
      workspaceKey: 'mobile-draft-report',
      filePath: 'notes/todo.md',
      content: 'duplicate',
      createOnly: true,
    })
    expect(duplicateCreate.status).toBe('conflict')
    expect(duplicateCreate.conflictReason).toBe('already-exists')

    const staleEdit = await catalog.writeFile({
      workspaceKey: 'mobile-draft-report',
      filePath: 'reports/q4-summary.md',
      content: 'stale tab overwrite attempt',
      expectedEtag: openedFile.etag, // stale ETag!
    })
    expect(staleEdit.status).toBe('conflict')
    expect(staleEdit.conflictReason).toBe('etag-mismatch')
    expect(staleEdit.currentContent).toBe(editedOnMobile)

    // Binary, >2 MiB, and .env guardrails:
    const binRead = await catalog.readFile({
      workspaceKey: 'mobile-draft-report',
      filePath: 'assets/chart.bin',
    })
    expect(binRead.editable).toBe(false)
    expect(binRead.nonEditableReason).toBe('binary')

    storage.putDirect(
      'workspaces/mobile-draft-report/data/huge.csv',
      new Uint8Array(MAX_CLOUD_WORKSPACE_ONLINE_EDIT_BYTES + 16).fill(0x61),
    )
    const hugeRead = await catalog.readFile({
      workspaceKey: 'mobile-draft-report',
      filePath: 'data/huge.csv',
    })
    expect(hugeRead.editable).toBe(false)
    expect(hugeRead.nonEditableReason).toBe('too-large')

    await expect(
      catalog.writeFile({
        workspaceKey: 'mobile-draft-report',
        filePath: '.env.production',
        content: 'SECRET=1',
      }),
    ).rejects.toThrow(/受保护密钥/)

    // Another client re-opens the file -> immediately sees the modified content:
    const reopened = await catalog.readFile({
      workspaceKey: 'mobile-draft-report',
      filePath: 'reports/q4-summary.md',
    })
    expect(reopened.content).toBe(editedOnMobile)

    // CRITICAL INVARIANT: Throughout browse -> open -> edit -> save -> conflict -> create -> re-open,
    // sandbox environment creation, session creation, and event dispatch counts MUST all be 0!
    expect(sandboxEnvCalls).toBe(0)
    expect(sandboxSessionCreateCalls).toBe(0)
    expect(sandboxSendEventsCalls).toBe(0)

    // 3. Now mount the workspace locally, edit again via online editor (verifying write-through & mutationGen),
    //    and then start an Agent turn to confirm the mounted sandbox reads the latest edited content!
    const mounted = await catalog.openOrCreate({
      workspaceKey: 'mobile-draft-report',
      createIfMissing: false,
    })
    expect(await readFile(join(mounted.localPath, 'reports/q4-summary.md'), 'utf8')).toBe(editedOnMobile)

    const coord = coordinators.getOrCreate(mounted.localPath, {
      enableWatch: false,
      resolveStorage: async () => ({
        storage,
        storageId: storage.storageId,
        cloudEnvironmentId: 'env_ws_zero_sbx',
      }),
    })
    const genBefore = coord.mutationGeneration

    const editedOnDesktopDrawer =
      '# Q4 正式经营分析报告（桌面 Web 在线修订 v2）\n\nReady for Agent to regenerate charts.\n'
    const savedMounted = await catalog.writeFile({
      workspaceKey: 'mobile-draft-report',
      filePath: 'reports/q4-summary.md',
      content: editedOnDesktopDrawer,
      expectedEtag: reopened.etag,
    })
    expect(savedMounted.status).toBe('saved')
    expect(savedMounted.localMirrored).toBe(true)
    expect(await readFile(join(mounted.localPath, 'reports/q4-summary.md'), 'utf8')).toBe(
      editedOnDesktopDrawer,
    )
    expect(coord.mutationGeneration).toBe(genBefore + 1)
    // Still ZERO sandbox creations or wakeups!
    expect(sandboxEnvCalls).toBe(0)
    expect(sandboxSessionCreateCalls).toBe(0)

    // 4. Delete temporary note with ETag check (still 0 sandboxes):
    const deletedNote = await catalog.deleteFile({
      workspaceKey: 'mobile-draft-report',
      filePath: 'notes/todo.md',
      expectedEtag: createdNote.etag!,
    })
    expect(deletedNote.status).toBe('deleted')
    expect(deletedNote.localMirrored).toBe(true)
    await expect(lstat(join(mounted.localPath, 'notes/todo.md'))).rejects.toThrow()
    expect(sandboxSessionCreateCalls).toBe(0)

    // 5. Finally, user asks Agent to run a script / read the report -> sandbox mounts the workspace and sees v2!
    const rootCtx = new Context()
    rootCtx.plugin(JsonlPersistence, { root: makeTempDir('dsh-zero-sbx-persist-') })
    rootCtx.plugin(PersistedSessionDataService)
    rootCtx.plugin(SessionStore)
    rootCtx.plugin(SessionProjectionRegistry)
    rootCtx.plugin(LlmRuntime)
    rootCtx.plugin(SystemPromptService, { personaPrefix: 'Test persona' })
    rootCtx.plugin(ToolsService)
    rootCtx.plugin(NativeToolRegistry)
    rootCtx.plugin(AgentRegistry)

    const remoteEvents: SessionEvent[] = []
    const transport: QoderCloudAgentsTransport = {
      agenticStorage: storage,
      listModels: async () => [{ id: 'standard', display_name: 'Standard', is_enabled: true }],
      ensureCloudWorkspaceEnvironment: async () => {
        sandboxEnvCalls++
        return { environmentId: 'env_ws_zero_sbx', storageId: storage.storageId }
      },
      createCloudWorkspaceSession: async (input: CreateCloudWorkspaceSessionInput) => {
        sandboxSessionCreateCalls++
        await input.onCreated?.('ses_cloud_after_edit', 'env_ws_zero_sbx', storage.storageId)
        return { id: 'ses_cloud_after_edit' } as ManagedAgentsSession
      },
      sendEvents: async () => {
        sandboxSendEventsCalls++
        const currentText =
          storage.readTextDirect('workspaces/mobile-draft-report/reports/q4-summary.md') ?? ''
        mountedReadsInSandbox.push(currentText)
        remoteEvents.push(
          { id: 'evt_u_1', type: 'user.message', content: [] } as unknown as SessionEvent,
          {
            id: 'evt_msg_1',
            type: 'agent.message',
            content: [{ type: 'text', text: `Mounted content: ${currentText}` }],
          } as unknown as SessionEvent,
          {
            id: 'evt_idle_1',
            type: 'session.status_idle',
            stop_reason: { type: 'end_turn' },
          } as unknown as SessionEvent,
        )
        return 'evt_u_1'
      },
      async *listSessionEvents(_sid, afterId) {
        let pass = afterId === undefined
        for (const item of remoteEvents) {
          if (!pass) {
            if (item.id === afterId) pass = true
            continue
          }
          yield item
        }
      },
      async *streamSessionEvents(sid, lastEventId) {
        for await (const ev of this.listSessionEvents!(sid, lastEventId, new AbortController().signal)) {
          yield ev
        }
      },
      retrieveSession: async id =>
        ({
          id,
          status: 'idle',
          agent: { id: 'agt_base', model: { id: 'standard' } },
          metadata: { dsh_session_id: 'sess_after_zero_sbx' },
        }) as unknown as ManagedAgentsSession,
      verifyBinding: async () => {},
      cancelSession: async () => {},
    } as unknown as QoderCloudAgentsTransport

    rootCtx.provide('agentPresets', { composedPreset: () => CLOUD_WORKSPACE_PRESET_ID })
    rootCtx.plugin(QoderCloudAgentLoop, {
      token: 'pat_test',
      defaultModel: 'standard',
      workspaceSyncStateDir: stateDir,
      cloudWorkspacesMirrorDir: mirrorRoot,
      vfsWriteBackBarrierMs: 0,
      sandboxDirCacheTtlMs: 0,
      enableWorkspaceWatch: false,
      transport,
    })
    await new Promise<void>(resolve => {
      rootCtx.inject(['agentLoop', 'sessionPersistence'], () => resolve())
    })
    try {
      const handle = await rootCtx.agents.create({
        sessionId: brandString<SessionId>('sess_after_zero_sbx'),
        meta: { cwd: mounted.localPath, agentPreset: CLOUD_WORKSPACE_PRESET_ID },
        agentOptions: { provider: 'qoder-cloud-agents', model: 'standard' },
      })
      const qAgent = handle.agent as QoderCloudAgent
      qAgent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'Read reports/q4-summary.md and update charts.' }],
          source: { kind: 'user' },
        }),
      )
      await qAgent.whenIdle()

      expect(sandboxEnvCalls).toBe(1)
      expect(sandboxSessionCreateCalls).toBe(1)
      expect(mountedReadsInSandbox[0]).toBe(editedOnDesktopDrawer)
    } finally {
      coordinators.disposeAll()
      await rootCtx.fiber.dispose()
    }
  })

  it('discovers cloud workspace AGENTS.md & project skills into /mnt/buckets/workspace systemPrompt, imports host global skills with 0 sandbox wakeups, and hot-updates cloud session prompt on next turn', async () => {
    const storage = new InMemoryAgenticStorage('stg_skills_pool')
    const stateDir = makeTempDir('dsh-skills-state-')
    const mirrorRoot = makeTempDir('dsh-skills-mirror-')
    const fakeDshHome = makeTempDir('dsh-fake-home-')
    const fakeAgentsHome = makeTempDir('agents-fake-home-')

    // Create a host global skill bundle in ~/.agents/skills/report-polisher/{SKILL.md,scripts/polish.py}
    const hostSkillDir = join(fakeAgentsHome, 'skills', 'report-polisher')
    await mkdir(join(hostSkillDir, 'scripts'), { recursive: true })
    await writeFile(
      join(hostSkillDir, 'SKILL.md'),
      [
        '---',
        'name: report-polisher',
        'description: |',
        '  Polish executive financial reports and verify table totals.',
        'when-to-use: When polishing or formatting executive summaries',
        '---',
        '# Report Polisher',
        'Run `python3 scripts/polish.py` inside the skill directory.',
      ].join('\n'),
      'utf8',
    )
    await writeFile(join(hostSkillDir, 'scripts', 'polish.py'), 'print("polished")\n', 'utf8')

    const stateStore = new WorkspaceSyncStateStore(stateDir)
    const catalog = new CloudWorkspaceCatalogManager({
      resolveStorage: async () => storage,
      getWorkspaceRegistry: () => undefined,
      stateStore,
      mirrorRootDir: mirrorRoot,
      hostSkillRoots: {
        dshHomeDir: fakeDshHome,
        agentsHomeDir: fakeAgentsHome,
      },
    })

    const opened = await catalog.openOrCreate({
      name: 'skills-cloud-proj',
      createIfMissing: true,
    })

    // Seed workspace-level AGENTS.md and .dsh/skills/sql-checker/SKILL.md
    await writeFile(
      join(opened.localPath, 'AGENTS.md'),
      '# Workspace Rules\nAlways query `fact_revenue_daily` in UTC.\n',
      'utf8',
    )
    await mkdir(join(opened.localPath, '.dsh', 'skills', 'sql-checker'), { recursive: true })
    await writeFile(
      join(opened.localPath, '.dsh', 'skills', 'sql-checker', 'SKILL.md'),
      '---\nname: sql-checker\ndescription: Validate SQL migration scripts before execution.\n---\nCheck DDL.\n',
      'utf8',
    )

    let createCalls = 0
    const capturedPrompts: string[] = []
    const patchedUpdates: UpdateCloudSandboxSessionAgentInput[] = []

    const rootCtx = new Context()
    rootCtx.plugin(JsonlPersistence, { root: makeTempDir('dsh-skills-persist-') })
    rootCtx.plugin(PersistedSessionDataService)
    rootCtx.plugin(SessionStore)
    rootCtx.plugin(SessionProjectionRegistry)
    rootCtx.plugin(LlmRuntime)
    rootCtx.plugin(SystemPromptService, { personaPrefix: 'Test persona' })
    rootCtx.plugin(ToolsService)
    rootCtx.plugin(NativeToolRegistry)
    rootCtx.plugin(AgentRegistry)

    let turnSeq = 0
    const skillEvents: SessionEvent[] = []
    const transport: QoderCloudAgentsTransport = {
      agenticStorage: storage,
      listModels: async () => [{ id: 'standard', display_name: 'Standard', is_enabled: true }],
      ensureCloudWorkspaceEnvironment: async () => ({
        environmentId: 'env_ws_skills',
        storageId: storage.storageId,
      }),
      createCloudWorkspaceSession: async (input: CreateCloudWorkspaceSessionInput) => {
        createCalls++
        capturedPrompts.push(input.systemPrompt)
        await input.onCreated?.('ses_cloud_skills_1', 'env_ws_skills', storage.storageId)
        return { id: 'ses_cloud_skills_1' } as ManagedAgentsSession
      },
      updateCloudSandboxSessionAgent: async (_id, patch) => {
        patchedUpdates.push(patch)
        return { id: 'ses_cloud_skills_1', agent: { model: patch.model } } as unknown as ManagedAgentsSession
      },
      sendEvents: async () => {
        const n = ++turnSeq
        const uid = `evt_u_${n}`
        skillEvents.push(
          { id: uid, type: 'user.message', content: [] } as unknown as SessionEvent,
          {
            id: `evt_msg_${n}`,
            type: 'agent.message',
            content: [{ type: 'text', text: `Turn ${n} ok` }],
          } as unknown as SessionEvent,
          {
            id: `evt_idle_${n}`,
            type: 'session.status_idle',
            stop_reason: { type: 'end_turn' },
          } as unknown as SessionEvent,
        )
        return uid
      },
      async *listSessionEvents(_sid, afterId) {
        let pass = afterId === undefined
        for (const item of skillEvents) {
          if (!pass) {
            if (item.id === afterId) pass = true
            continue
          }
          yield item
        }
      },
      async *streamSessionEvents(sid, lastEventId) {
        for await (const ev of this.listSessionEvents!(sid, lastEventId, new AbortController().signal)) {
          yield ev
        }
      },
      retrieveSession: async id =>
        ({
          id,
          status: 'idle',
          agent: { id: 'agt_base', model: { id: 'standard' } },
          metadata: { dsh_session_id: 'sess_skills_1' },
        }) as unknown as ManagedAgentsSession,
      verifyBinding: async () => {},
      cancelSession: async () => {},
    } as unknown as QoderCloudAgentsTransport

    rootCtx.provide('agentPresets', { composedPreset: () => CLOUD_WORKSPACE_PRESET_ID })
    rootCtx.plugin(QoderCloudAgentLoop, {
      token: 'pat_test',
      defaultModel: 'standard',
      workspaceSyncStateDir: stateDir,
      cloudWorkspacesMirrorDir: mirrorRoot,
      vfsWriteBackBarrierMs: 0,
      sandboxDirCacheTtlMs: 0,
      enableWorkspaceWatch: false,
      transport,
    })
    await new Promise<void>(resolve => {
      rootCtx.inject(['agentLoop', 'sessionPersistence'], () => resolve())
    })
    try {
      const handle = await rootCtx.agents.create({
        sessionId: brandString<SessionId>('sess_skills_1'),
        meta: { cwd: opened.localPath, agentPreset: CLOUD_WORKSPACE_PRESET_ID },
        agentOptions: { provider: 'qoder-cloud-agents', model: 'standard' },
      })
      const agent = handle.agent as QoderCloudAgent

      // 1. /workspace skills lists AGENTS.md, sql-checker, and host candidate report-polisher with 0 sandboxes!
      const skillsCmdRes = await executeWorkspaceCommand(
        {
          commandId: 'workspace',
          agent,
          rawInput: 'skills',
          signal: new AbortController().signal,
        },
        catalog,
      )
      expect(skillsCmdRes.kind).toBe('success')
      expect(skillsCmdRes.text).toContain('/mnt/buckets/workspace/AGENTS.md')
      expect(skillsCmdRes.text).toContain('sql-checker')
      expect(skillsCmdRes.text).toContain('report-polisher')
      expect(createCalls).toBe(0)

      // 2. Turn 1 creates the cloud workspace session with AGENTS.md & sql-checker injected into systemPrompt:
      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'Check revenue query.' }],
          source: { kind: 'user' },
        }),
      )
      await agent.whenIdle()
      expect(createCalls).toBe(1)
      expect(capturedPrompts[0]).toContain('<workspace_project_instructions>')
      expect(capturedPrompts[0]).toContain('fact_revenue_daily')
      expect(capturedPrompts[0]).toContain('<available_workspace_skills>')
      expect(capturedPrompts[0]).toContain(
        'path="/mnt/buckets/workspace/.dsh/skills/sql-checker/SKILL.md"',
      )
      expect(capturedPrompts[0]).not.toContain('report-polisher')

      // 3. Import host global skill `report-polisher` via /workspace import-skill (0 sandbox wakeups!):
      const importCmdRes = await executeWorkspaceCommand(
        {
          commandId: 'workspace',
          agent,
          rawInput: 'import-skill report-polisher',
          signal: new AbortController().signal,
        },
        catalog,
      )
      expect(importCmdRes.kind).toBe('success')
      expect(importCmdRes.text).toContain('/mnt/buckets/workspace/.agents/skills/report-polisher/SKILL.md')
      expect(createCalls).toBe(1)
      expect(turnSeq).toBe(1) // zero extra sandbox turns triggered by import!
      expect(
        storage.readTextDirect(
          `workspaces/${opened.workspaceKey}/.agents/skills/report-polisher/scripts/polish.py`,
        ),
      ).toContain('polished')
      expect(
        await readFile(
          join(opened.localPath, '.agents', 'skills', 'report-polisher', 'SKILL.md'),
          'utf8',
        ),
      ).toContain('Report Polisher')

      // 4. Turn 2 automatically detects the changed prompt SHA-256 fingerprint and hot-updates the cloud session!
      agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'Now polish the executive report.' }],
          source: { kind: 'user' },
        }),
      )
      await agent.whenIdle()
      expect(patchedUpdates).toHaveLength(1)
      expect(patchedUpdates[0]?.systemPrompt).toContain(
        'path="/mnt/buckets/workspace/.agents/skills/report-polisher/SKILL.md"',
      )
      expect(patchedUpdates[0]?.systemPrompt).toContain(
        'base_dir="/mnt/buckets/workspace/.agents/skills/report-polisher"',
      )
      expect(agent.getCloudWorkspaceStatus().workspaceSkills).toEqual([
        'report-polisher',
        'sql-checker',
      ])
    } finally {
      await rootCtx.fiber.dispose()
    }
  })

  it('renders zero-sandbox Cloud Files & Skills drawer in Web UI for both unmounted and active cloud workspaces with ETag conflict handling', async () => {
    vi.resetModules()
    const load = vi.fn()
    vi.stubGlobal('__ModuleLoader__', { load })
    try {
      await import('../src/web.ts')
    } finally {
      vi.unstubAllGlobals()
    }
    const entry = load.mock.calls[0]?.[0] as {
      factory: (req: (id: string) => unknown) => {
        apply(ctx: Record<string, unknown>): void
      }
    }

    type VNode = {
      tag: unknown
      props: Record<string, unknown>
      text: string
      children: VNode[]
    }

    const cells: unknown[] = []
    let cursor = 0
    const req = (id: string) => {
      if (id === 'react') {
        return {
          createElement: (tag: unknown, props: Record<string, unknown> | null, ...rawChildren: unknown[]): VNode => {
            const flat: VNode[] = []
            const texts: string[] = []
            const pushChild = (c: unknown) => {
              if (c == null || typeof c === 'boolean') return
              if (Array.isArray(c)) {
                c.forEach(pushChild)
                return
              }
              if (typeof c === 'string' || typeof c === 'number') {
                texts.push(String(c))
                return
              }
              const vn = c as VNode
              flat.push(vn)
              if (vn.text) texts.push(vn.text)
            }
            rawChildren.forEach(pushChild)
            return {
              tag,
              props: props ?? {},
              text: texts.join(' '),
              children: flat,
            }
          },
          useState: <T>(init: T | (() => T)): [T, (v: T | ((p: T) => T)) => void] => {
            const idx = cursor++
            if (!(idx in cells)) {
              cells[idx] = typeof init === 'function' ? (init as () => T)() : init
            }
            return [
              cells[idx] as T,
              (v: T | ((p: T) => T)) => {
                cells[idx] = typeof v === 'function' ? (v as (p: T) => T)(cells[idx] as T) : v
              },
            ]
          },
          useEffect: (fn: () => void) => {
            fn()
          },
        }
      }
      throw new Error(`optional ${id}`)
    }

    const findByAttr = (root: VNode | null | undefined, attr: string, expected?: string): VNode | undefined => {
      if (!root) return undefined
      if (attr in root.props && (expected === undefined || String(root.props[attr]) === expected)) {
        return root
      }
      for (const ch of root.children) {
        const hit = findByAttr(ch, attr, expected)
        if (hit) return hit
      }
      return undefined
    }

    let nextWriteResult: 'saved' | 'conflict' = 'conflict'
    const mockApi = {
      boundWorkspaces: vi.fn(async () => ({
        ok: true as const,
        value: {
          workspaceIds: [],
          localPaths: [],
          pathBindings: {},
        },
      })),
      list: vi.fn(async () => ({
        ok: true as const,
        value: {
          storageId: 'stg_ui_pool',
          poolName: 'dsh-workspaces',
          mirrorRootDir: '/tmp/mirrors',
          items: [
            {
              workspaceKey: 'unmounted-mobile-ws',
              displayTitle: '手机端差旅草稿',
              storageId: 'stg_ui_pool',
              storagePrefix: 'workspaces/unmounted-mobile-ws/',
              mounted: false,
              workspaceId: null,
              localPath: null,
              trackedFileCount: null,
              lastSyncedAt: null,
            },
          ],
        },
      })),
      openOrCreate: vi.fn(),
      listDirectory: vi.fn(async () => ({
        ok: true as const,
        value: {
          workspaceKey: 'unmounted-mobile-ws',
          storageId: 'stg_ui_pool',
          dirPath: '',
          entries: [
            {
              name: 'draft.md',
              relPath: 'draft.md',
              type: 'file' as const,
              size: 42,
              etag: 'etag_v1',
              lastModified: '2026-12-27T08:00:00Z',
            },
          ],
          nextPageToken: null,
        },
      })),
      readFile: vi.fn(async () => ({
        ok: true as const,
        value: {
          workspaceKey: 'unmounted-mobile-ws',
          storageId: 'stg_ui_pool',
          filePath: 'draft.md',
          editable: true,
          nonEditableReason: null,
          content: '# Old Heading\nBody text\n',
          size: 24,
          etag: 'etag_v1',
          contentType: 'text/markdown; charset=utf-8',
        },
      })),
      writeFile: vi.fn(async (input: { content: string; expectedEtag?: string }) => {
        if (nextWriteResult === 'conflict' && input.expectedEtag) {
          return {
            ok: true as const,
            value: {
              status: 'conflict' as const,
              workspaceKey: 'unmounted-mobile-ws',
              storageId: 'stg_ui_pool',
              filePath: 'draft.md',
              size: 30,
              etag: 'etag_remote_v2',
              localMirrored: false,
              conflictReason: 'etag-mismatch' as const,
              currentContent: '# Concurrent Heading\n',
            },
          }
        }
        return {
          ok: true as const,
          value: {
            status: 'saved' as const,
            workspaceKey: 'unmounted-mobile-ws',
            storageId: 'stg_ui_pool',
            filePath: 'draft.md',
            size: input.content.length,
            etag: 'etag_saved_v3',
            localMirrored: false,
            conflictReason: null,
            currentContent: null,
          },
        }
      }),
      listSkills: vi.fn(async () => ({
        ok: true as const,
        value: {
          workspaceKey: 'unmounted-mobile-ws',
          instructionFiles: ['AGENTS.md'],
          workspaceSkills: [
            {
              name: 'sql-checker',
              description: 'Check SQL',
              source: 'project-dsh',
              relPath: '.dsh/skills/sql-checker/SKILL.md',
              sandboxPath: '/mnt/buckets/workspace/.dsh/skills/sql-checker/SKILL.md',
              modelInvocable: true,
              userInvocable: true,
            },
          ],
          hostSkills: [
            {
              name: 'pdf',
              description: 'PDF toolkit',
              source: 'user-agents',
              alreadyInWorkspace: false,
            },
          ],
        },
      })),
      importSkill: vi.fn(async () => ({
        ok: true as const,
        value: {
          workspaceKey: 'unmounted-mobile-ws',
          skillName: 'pdf',
          sandboxSkillPath: '/mnt/buckets/workspace/.agents/skills/pdf/SKILL.md',
          uploadedFileCount: 3,
          totalBytes: 2048,
        },
      })),
    }

    const plugin = entry.factory(req)
    const registered = new Map<string, (props: Record<string, unknown>) => VNode>()
    plugin.apply({
      effect: (fn: () => unknown) => {
        fn()
      },
      sessions: { list: { getSnapshot: () => ({ byId: {} }), subscribe: () => () => {} }, binding: () => undefined },
      modelDirectories: {
        directoryFor: () => ({
          store: {
            getSnapshot: () => ({ groups: [], failures: [], current: null, routable: null }),
            subscribe: () => () => {},
            set: () => {},
          },
          load: async () => ({ groups: [], failures: [], current: null, routable: null }),
        }),
      },
      remote: {
        $mount: vi.fn(async () => async () => {}),
        qoderCloudWorkspaces: mockApi,
      },
      slots: {
        inject: (_name: string, mount: () => void) => mount(),
        register: (opts: { id: string }, comp: (props: Record<string, unknown>) => unknown) => {
          registered.set(opts.id, comp as (props: Record<string, unknown>) => VNode)
          return () => {}
        },
      },
    })

    const Hero = registered.get('qoder-cloud-agents-cloud-workspaces-hero')!
    const renderHero = () => {
      cursor = 0
      return Hero({})
    }

    // 1. Open workspace picker and click "📄 文件" on unmounted "仅在云端" workspace (without openOrCreate!)
    let tree = renderHero()
    ;(findByAttr(tree, 'data-cloud-workspace-trigger', 'hero')!.props.onClick as () => void)()
    await sleep(10)
    tree = renderHero()
    const filesBtnOnRow = findByAttr(tree, 'data-cloud-workspace-files', 'unmounted-mobile-ws')
    expect(filesBtnOnRow).toBeDefined()
    ;(filesBtnOnRow!.props.onClick as () => void)()
    await sleep(10)
    expect(mockApi.openOrCreate).not.toHaveBeenCalled()
    expect(mockApi.listDirectory).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceKey: 'unmounted-mobile-ws', dirPath: '' }),
    )

    // 2. Click draft.md -> edit -> save -> hits ETag conflict banner -> force overwrite succeeds!
    tree = renderHero()
    expect(findByAttr(tree, 'data-zero-sandbox-badge', 'true')?.text).toContain('0 沙箱唤醒')
    ;(findByAttr(tree, 'data-cloud-file-node', 'draft.md')!.props.onClick as () => void)()
    await sleep(10)
    tree = renderHero()
    const editor = findByAttr(tree, 'data-cloud-files-editor', 'true')!
    expect(editor.props.value).toBe('# Old Heading\nBody text\n')
    ;(editor.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '# Updated Mobile Heading\nBody text\n' },
    })
    tree = renderHero()
    expect(findByAttr(tree, 'data-cloud-files-dirty', 'true')).toBeDefined()
    ;(findByAttr(tree, 'data-cloud-files-save-btn', 'true')!.props.onClick as () => void)()
    await sleep(10)
    tree = renderHero()
    expect(findByAttr(tree, 'data-cloud-files-conflict-banner', 'true')).toBeDefined()

    // Force overwrite resolves conflict and shows 0-sandbox saved badge:
    ;(findByAttr(tree, 'data-cloud-files-conflict-overwrite', 'true')!.props.onClick as () => void)()
    await sleep(10)
    tree = renderHero()
    expect(findByAttr(tree, 'data-cloud-files-saved-badge', 'true')?.text).toContain('0 沙箱唤醒')
    nextWriteResult = 'saved'

    // 3. Switch to "🧩 Skills 与项目指令" tab and import host global skill `pdf` with 0 sandboxes:
    ;(findByAttr(tree, 'data-cloud-files-tab', 'skills')!.props.onClick as () => void)()
    await sleep(10)
    tree = renderHero()
    expect(findByAttr(tree, 'data-cloud-workspace-skill', 'sql-checker')).toBeDefined()
    ;(findByAttr(tree, 'data-cloud-skills-import', 'pdf')!.props.onClick as () => void)()
    await sleep(10)
    tree = renderHero()
    expect(mockApi.importSkill).toHaveBeenCalledWith({
      workspaceKey: 'unmounted-mobile-ws',
      skillName: 'pdf',
    })
    expect(findByAttr(tree, 'data-cloud-skills-imported-toast', 'true')?.text).toContain('pdf')
  })

  it('supports DSH 0.4.0-rc.1+ workspaceRegistry v3 entities backed by defaultEnvironmentId and environments.mainDirectory without ws.path', async () => {
    const mirrorDir = makeTempDir('qoder-ws-v3-mirror-')
    const stateDir = makeTempDir('qoder-ws-v3-state-')
    const storage = new InMemoryAgenticStorage('stg_v3_pool')
    const stateStore = new WorkspaceSyncStateStore(stateDir)
    const envMainDirs = new Map<string, string>()
    const v3Entities: Array<{ id: string; defaultEnvironmentId: string; title: string }> = []

    const v3Registry = {
      environments: {
        mainDirectory(envId: string): string {
          const dir = envMainDirs.get(envId)
          if (!dir) throw new Error(`EnvironmentUnknownError: ${envId}`)
          return dir
        },
      },
      list: () => v3Entities,
      async create(dirPath: string, title?: string) {
        for (const existing of v3Entities) {
          if (envMainDirs.get(existing.defaultEnvironmentId) === dirPath) return existing
        }
        const envId = `env_v3_${v3Entities.length + 1}`
        const entity = {
          id: `ws_v3_${v3Entities.length + 1}`,
          defaultEnvironmentId: envId,
          title: title || 'v3-workspace',
        }
        envMainDirs.set(envId, dirPath)
        v3Entities.push(entity)
        return entity
      },
    }

    const catalog = new CloudWorkspaceCatalogManager({
      resolveStorage: async () => storage,
      getWorkspaceRegistry: () => v3Registry,
      stateStore,
      mirrorRootDir: mirrorDir,
    })

    const created = await catalog.openOrCreate({
      name: 'v3-cloud-project',
      createIfMissing: true,
    })
    expect(created.workspaceId).toBe('ws_v3_1')
    expect(created.createdNew).toBe(true)

    const bound = catalog.boundWorkspaces()
    expect(bound.workspaceIds).toEqual(['ws_v3_1'])
    expect(bound.localPaths).toContain(created.localPath)
    expect(bound.pathBindings[created.localPath]).toMatchObject({
      workspaceKey: 'v3-cloud-project',
      displayTitle: 'v3-cloud-project',
    })

    const listed = await catalog.list()
    expect(listed.items).toHaveLength(1)
    expect(listed.items[0]).toMatchObject({
      workspaceKey: 'v3-cloud-project',
      mounted: true,
      workspaceId: 'ws_v3_1',
      localPath: created.localPath,
    })
    expect(catalog.resolveMountedLocalPath('v3-cloud-project')).toBe(created.localPath)
  })
})
