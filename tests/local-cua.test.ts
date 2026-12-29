import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPromptService from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolsService, { defineTool } from '@deepseek-ai/dsh-tools'
import type {
  ManagedAgentsCustomToolParams,
  ManagedAgentsEventParamsUnion,
  ManagedAgentsSession,
} from 'qoder-cloud-agents-sdk/managed'
import QoderCloudAgentLoop, {
  BUILTIN_AGENT_TOOLSET_TYPE,
  CLOUD_WORKSPACE_MOUNT_DIR,
  CLOUD_WORKSPACE_PRESET_ID,
  COMPUTER_USE_SKILL_NAME,
  CUA_PROMPT_SECTION_NAME,
  CUA_RUN_CODE_TOOL_NAME,
  LOCAL_BROWSER_TOOL_NAME,
  executeBrowserCommand,
  executeCuaCommand,
  executeWorkspaceCommand,
  normalizeETag,
  type AgenticStorageClient,
  type AgenticStorageDirectoryPage,
  type AgenticStorageEntry,
  type AgenticStorageRemoteFile,
  type AgenticStorageSpace,
  type QoderCloudAgent,
  type QoderCloudAgentsTransport,
  type SessionEvent,
} from '../src/index.ts'

const SAMPLE_WINDOW_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

class MiniCuaStorage implements AgenticStorageClient {
  private readonly files = new Map<string, { bytes: Uint8Array; etag: string; lastModified: string }>()
  private seq = 1

  constructor(readonly storageId = 'stg_cua_hybrid_pool') {}

  async ensureEnabled(): Promise<void> {}

  async ensureWorkspaceStoragePool(): Promise<AgenticStorageSpace> {
    return {
      id: this.storageId,
      name: 'dsh-workspaces',
      region: 'ap-southeast-1',
      kind: 'bucket',
    }
  }

  async listDirectory(_storageId: string, dirPath: string): Promise<AgenticStorageDirectoryPage> {
    const clean = dirPath.replace(/^\/+|\/+$/g, '')
    const pfx = clean ? `${clean}/` : ''
    const entries: AgenticStorageEntry[] = []
    for (const [k, rec] of this.files) {
      if (!k.startsWith(pfx)) continue
      const rest = k.slice(pfx.length)
      if (!rest || rest.includes('/')) continue
      entries.push({
        path: k,
        name: rest,
        type: 'file',
        size: rec.bytes.byteLength,
        etag: rec.etag,
        lastModified: rec.lastModified,
      })
    }
    return { data: entries }
  }

  async listTreeRecursive(_storageId: string, rootPrefix: string): Promise<Map<string, AgenticStorageRemoteFile>> {
    const clean = rootPrefix.replace(/^\/+|\/+$/g, '')
    const pfx = clean ? `${clean}/` : ''
    const out = new Map<string, AgenticStorageRemoteFile>()
    for (const [k, rec] of this.files) {
      if (!k.startsWith(pfx)) continue
      const relPath = k.slice(pfx.length)
      if (!relPath || relPath.endsWith('/')) continue
      out.set(relPath, {
        relPath,
        storagePath: k,
        size: rec.bytes.byteLength,
        etag: rec.etag,
        lastModified: rec.lastModified,
      })
    }
    return out
  }

  async uploadFile(_storageId: string, storagePath: string, data: Uint8Array): Promise<AgenticStorageEntry> {
    const clean = storagePath.replace(/^\/+|\/+$/g, '')
    const etag = normalizeETag(`"etag-cua-${this.seq++}"`)!
    const lastModified = new Date().toISOString()
    this.files.set(clean, { bytes: new Uint8Array(data), etag, lastModified })
    return {
      path: clean,
      name: clean.split('/').at(-1)!,
      type: 'file',
      size: data.byteLength,
      etag,
      lastModified,
    }
  }

  async downloadFile(
    _storageId: string,
    storagePath: string,
  ): Promise<{ readonly bytes: Uint8Array; readonly etag?: string }> {
    const clean = storagePath.replace(/^\/+|\/+$/g, '')
    const hit = this.files.get(clean)
    if (!hit) throw new Error(`404 not found: ${clean}`)
    return { bytes: new Uint8Array(hit.bytes), etag: hit.etag }
  }

  async deleteFile(_storageId: string, storagePath: string): Promise<number> {
    return this.files.delete(storagePath.replace(/^\/+|\/+$/g, '')) ? 1 : 0
  }
}

describe('Host Computer Use (DSH native dsh-cua bridge, /cua command, and Cloud Workspace hybrid mounting)', () => {
  const tempDirs: string[] = []
  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('probes DSH native cuaAccess permissions & vision model readiness, handles /cua permission & reset, and releases held inputs on agent.cancel()', async () => {
    const storeDir = makeTempDir('dsh-cua-cmd-store-')
    let axGranted = false
    let screenGranted = true
    const requestedPerms: string[] = []
    let releaseCalls = 0
    let releaseInputsCalls = 0

    const noopTransport: QoderCloudAgentsTransport = {
      async listModels() {
        return [
          {
            id: 'text-only-tier',
            display_name: 'Text Only Tier',
            is_enabled: true,
            capabilities: { image_input: { supported: false } },
          },
        ]
      },
      async createKernelSession() {
        throw new Error('unused')
      },
      async updateKernelSessionAgent() {
        throw new Error('unused')
      },
      async retrieveSession() {
        throw new Error('unused')
      },
      async sendEvents() {},
      async cancelSession() {},
      async *streamSessionEvents() {},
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

    root.provide('computerUse', { providerName: 'macos' })
    root.provide('cuaAccess', {
      async systemStatus() {
        return {
          platform: 'darwin' as const,
          accessibility: axGranted,
          screenRecording: screenGranted,
          launchApplication: { name: 'DSH Computer Use.app', path: '/Applications/DSH Computer Use.app' },
        }
      },
      systemInputConfiguration() {
        return { blocked: true, writable: true }
      },
      async applications() {
        return { allowedApps: [{ id: 'com.apple.TextEdit', name: 'TextEdit' }], blockedApps: [] }
      },
      async requestPermission(perm: 'accessibility' | 'screenRecording', locale: string) {
        requestedPerms.push(`${perm}:${locale}`)
        if (perm === 'accessibility') axGranted = true
        return {
          platform: 'darwin' as const,
          accessibility: axGranted,
          screenRecording: screenGranted,
          launchApplication: { name: 'DSH Computer Use.app', path: '/Applications/DSH Computer Use.app' },
        }
      },
    })
    root.provide('cuaPrograms', {
      async release() {
        releaseCalls++
      },
      async releaseInputs() {
        releaseInputsCalls++
      },
    })

    root.plugin(QoderCloudAgentLoop, {
      transport: noopTransport,
      defaultModel: 'text-only-tier',
      enableWorkspaceWatch: false,
    })

    await new Promise<void>(resolve => {
      root.inject(['agentLoop', 'sessionPersistence', 'tools'], () => resolve())
    })

    try {
      root.tools.register(
        defineTool({
          name: CUA_RUN_CODE_TOOL_NAME,
          description: 'Run a TypeScript program to observe and operate desktop applications.',
          parameters: {
            code: { type: 'string', description: 'TypeScript program' },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: { text: { type: 'string' } },
            },
            render: (_args, val) => [{ type: 'text', text: val.text }],
          },
          async execute() {
            return { text: 'ok' }
          },
        }),
      )

      const { agent, dispose } = await root.agents.create({
        sessionId: brandString<SessionId>('sess-cua-diag'),
        agentOptions: { provider: 'qoder-cloud-agents', model: 'text-only-tier' },
      })

      // 1. `/cua status` surfaces missing macOS Accessibility permission AND non-vision model warning
      const stBefore = await executeCuaCommand(root, {
        agent,
        rawInput: 'status',
        signal: new AbortController().signal,
      })
      expect(stBefore.kind).toBe('success')
      expect(stBefore.text).toContain('平台驱动: macos')
      expect(stBefore.text).toContain('cua_run_code')
      expect(stBefore.text).toContain('辅助功能=❌ 未授权')
      expect(stBefore.text).toContain('屏幕录制=✅ 已授权')
      expect(stBefore.text).toContain('默认已锁定')
      expect(stBefore.text).toContain('始终允许 1 个')
      expect(stBefore.text).toContain('未声明图片输入')

      // 2. `/cua permission accessibility` delegates to `cuaAccess.requestPermission`
      const permRes = await executeCuaCommand(root, {
        agent,
        rawInput: 'permission accessibility',
        signal: new AbortController().signal,
      })
      expect(permRes.kind).toBe('success')
      expect(requestedPerms).toEqual(['accessibility:zh-CN'])

      // 3. `/cua reset` resets persistent REPL via `cuaPrograms.release`
      const resetRes = await executeCuaCommand(root, {
        agent,
        rawInput: 'reset',
        signal: new AbortController().signal,
      })
      expect(resetRes.kind).toBe('success')
      expect(releaseCalls).toBe(1)

      // 4. `agent.cancel()` immediately releases held keyboard/mouse inputs via `cuaPrograms.releaseInputs`
      agent.cancel({ kind: 'user' })
      expect(releaseInputsCalls).toBeGreaterThanOrEqual(1)

      await dispose()
    } finally {
      await root.fiber.dispose()
    }
  })

  it('supports Phase 1 (qoder-local) and Phase 2 (qoder-cloud-workspace hybrid Computer Use + window screenshot ImageBlock + Browser co-mounting) end-to-end', async () => {
    const storeDir = makeTempDir('dsh-cua-e2e-store-')
    const syncStateDir = makeTempDir('dsh-cua-e2e-sync-')
    const localWsDir = makeTempDir('dsh-cua-local-ws-')
    const cloudWsDir = makeTempDir('dsh-cua-cloud-ws-')
    writeFileSync(join(cloudWsDir, 'README.md'), '# Hybrid CUA Cloud Workspace\n', 'utf8')

    const storage = new MiniCuaStorage()
    const windowPngBytes = Buffer.from(SAMPLE_WINDOW_PNG_BASE64, 'base64')

    let sessionSeq = 1
    let eventSeq = 1
    const remoteSessions = new Map<
      string,
      {
        mode: 'self_hosted' | 'cloud_workspace'
        systemPrompt: string
        customTools: readonly ManagedAgentsCustomToolParams[]
        events: SessionEvent[]
        toolResultsReceived: Array<{
          id: string
          blocks: ReadonlyArray<{ type: string; text?: string; source?: unknown }>
        }>
      }
    >()

    const pushEv = (sid: string, payload: Record<string, unknown>): string => {
      const id = `ev_cua_${eventSeq++}`
      remoteSessions.get(sid)!.events.push({ id, ...payload } as unknown as SessionEvent)
      return id
    }

    const toSnapshot = (
      id: string,
      envId: string,
      model: string,
      systemPrompt: string,
      tools: unknown[],
      dshId?: string,
    ): ManagedAgentsSession =>
      ({
        id,
        status: 'idle',
        environment_id: envId,
        metadata: dshId ? { dsh_session_id: dshId } : {},
        agent: {
          id: 'agt_base_cua_1',
          model: { id: model },
          system: systemPrompt,
          tools,
        },
      }) as unknown as ManagedAgentsSession

    const transport: QoderCloudAgentsTransport = {
      agenticStorage: storage,
      async listModels() {
        return [
          {
            id: 'vision-pro',
            display_name: 'Auto (Vision Pro)',
            is_enabled: true,
            capabilities: { image_input: { supported: true } },
          },
        ]
      },
      async createKernelSession(input) {
        const id = `sess_cua_local_${sessionSeq++}`
        remoteSessions.set(id, {
          mode: 'self_hosted',
          systemPrompt: input.systemPrompt,
          customTools: input.customTools,
          events: [],
          toolResultsReceived: [],
        })
        await input.onCreated?.(id)
        return toSnapshot(
          id,
          'env_self_hosted_1',
          input.model,
          input.systemPrompt,
          [{ type: BUILTIN_AGENT_TOOLSET_TYPE, default_config: { enabled: false } }, ...input.customTools],
          input.metadata?.dsh_session_id,
        )
      },
      async updateKernelSessionAgent(sessionId, patch) {
        const rec = remoteSessions.get(sessionId)!
        if (patch.systemPrompt !== undefined) rec.systemPrompt = patch.systemPrompt
        if (patch.customTools !== undefined) rec.customTools = patch.customTools
        return toSnapshot(
          sessionId,
          'env_self_hosted_1',
          patch.model?.id ?? 'vision-pro',
          rec.systemPrompt,
          [{ type: BUILTIN_AGENT_TOOLSET_TYPE, default_config: { enabled: false } }, ...rec.customTools],
        )
      },
      async ensureCloudWorkspaceEnvironment() {
        return { environmentId: 'env_cloud_ws_cua_1', storageId: storage.storageId }
      },
      async createCloudWorkspaceSession(input) {
        const id = `sess_cua_cws_${sessionSeq++}`
        const customTools = input.customTools ?? []
        remoteSessions.set(id, {
          mode: 'cloud_workspace',
          systemPrompt: input.systemPrompt,
          customTools,
          events: [],
          toolResultsReceived: [],
        })
        await input.onCreated?.(id, 'env_cloud_ws_cua_1', storage.storageId)
        const snap = toSnapshot(
          id,
          'env_cloud_ws_cua_1',
          input.model,
          input.systemPrompt,
          [
            {
              type: BUILTIN_AGENT_TOOLSET_TYPE,
              default_config: { enabled: true, permission_policy: { type: 'always_allow' } },
            },
            ...customTools,
          ],
          input.metadata?.dsh_session_id,
        )
        return Object.assign(snap, {
          cloudEnvironmentId: 'env_cloud_ws_cua_1',
          storageId: storage.storageId,
        })
      },
      async updateCloudSandboxSessionAgent(sessionId, patch) {
        const rec = remoteSessions.get(sessionId)!
        if (patch.systemPrompt !== undefined) rec.systemPrompt = patch.systemPrompt
        if (patch.customTools !== undefined) rec.customTools = patch.customTools
        return toSnapshot(
          sessionId,
          'env_cloud_ws_cua_1',
          patch.model?.id ?? 'vision-pro',
          rec.systemPrompt,
          [
            {
              type: BUILTIN_AGENT_TOOLSET_TYPE,
              default_config: { enabled: true, permission_policy: { type: 'always_allow' } },
            },
            ...rec.customTools,
          ],
        )
      },
      async retrieveSession(sessionId) {
        const rec = remoteSessions.get(sessionId)!
        return toSnapshot(
          sessionId,
          rec.mode === 'cloud_workspace' ? 'env_cloud_ws_cua_1' : 'env_self_hosted_1',
          'vision-pro',
          rec.systemPrompt,
          rec.mode === 'cloud_workspace'
            ? [{ type: BUILTIN_AGENT_TOOLSET_TYPE, default_config: { enabled: true } }, ...rec.customTools]
            : [{ type: BUILTIN_AGENT_TOOLSET_TYPE, default_config: { enabled: false } }, ...rec.customTools],
        )
      },
      async sendEvents(sid, events: readonly ManagedAgentsEventParamsUnion[]) {
        const rec = remoteSessions.get(sid)!
        let lastSentId: string | undefined
        for (const ev of events) {
          lastSentId = pushEv(sid, ev as unknown as Record<string, unknown>)
          if (ev.type === 'user.custom_tool_result') {
            rec.toolResultsReceived.push({
              id: ev.custom_tool_use_id,
              blocks: (ev.content ?? []) as ReadonlyArray<{ type: string; text?: string; source?: unknown }>,
            })
          }
        }

        const hasUserMsg = events.some(e => e.type === 'user.message')
        const hasToolRes = events.some(e => e.type === 'user.custom_tool_result')

        if (hasUserMsg) {
          const msgText = events
            .filter(e => e.type === 'user.message')
            .flatMap(e => ('content' in e && Array.isArray(e.content) ? e.content : []))
            .map(b => ('text' in b && typeof b.text === 'string' ? b.text : ''))
            .join('\n')

          if (msgText.includes('读取本机备忘录窗口') && rec.customTools.some(t => t.name === CUA_RUN_CODE_TOOL_NAME)) {
            const callId = pushEv(sid, {
              type: 'agent.custom_tool_use',
              name: CUA_RUN_CODE_TOOL_NAME,
              input: {
                code: 'const app = await cua.getApp("com.apple.Notes"); const [win] = await app.getWindows(); inspect(await win.getAccessibilityTree(), await win.getScreenshot());',
              },
            })
            pushEv(sid, {
              type: 'session.status_idle',
              stop_reason: { type: 'requires_action', event_ids: [callId] },
            })
          } else {
            pushEv(sid, {
              type: 'agent.message',
              content: [{ type: 'text', text: `回复（customTools=${rec.customTools.map(t => t.name).join(',') || 'none'}）` }],
            })
            pushEv(sid, { type: 'session.status_idle', stop_reason: { type: 'end_turn' } })
          }
        } else if (hasToolRes) {
          const latest = rec.toolResultsReceived.at(-1)!
          const sawImage = latest.blocks.some(b => b.type === 'image')
          pushEv(sid, {
            type: 'agent.message',
            content: [{ type: 'text', text: `已完成本机桌面操作（收到窗口截图=${sawImage}）` }],
          })
          pushEv(sid, { type: 'session.status_idle', stop_reason: { type: 'end_turn' } })
        }
        return lastSentId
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

    let activePreset = 'qoder-local'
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
    root.provide('agentPresets', { composedPreset: () => activePreset })
    root.provide('fs', { processPathFromHostPath: (p: string) => p })
    root.provide('attachments', {
      imageHostPath: (ref: { name?: string }) => `/tmp/${ref.name ?? 'window.png'}`,
      async readImageRequest(ref: unknown) {
        return {
          attachment: ref,
          data: windowPngBytes,
          mediaType: 'image/png' as const,
          bytes: windowPngBytes.byteLength,
          width: 1280,
          height: 800,
        }
      },
    })
    root.provide('skills', {
      async get(name: string) {
        if (name === COMPUTER_USE_SKILL_NAME) {
          return {
            name: COMPUTER_USE_SKILL_NAME,
            content: '# Acting on the user’s computer\nStart at Level 4 background Accessibility operations.',
          }
        }
        return undefined
      },
    })

    root.plugin(QoderCloudAgentLoop, {
      transport,
      defaultModel: 'vision-pro',
      workspaceSyncStateDir: syncStateDir,
      vfsWriteBackBarrierMs: 0,
      sandboxDirCacheTtlMs: 0,
      enableWorkspaceWatch: false,
    })

    await new Promise<void>(resolve => {
      root.inject(['agentLoop', 'sessionPersistence', 'tools', 'systemPrompt'], () => resolve())
    })

    try {
      // Simulate `@deepseek-ai/dsh-cua` registering `cua_run_code` + `computer-use:dsh-cua` prompt section
      root.systemPrompt.section({
        name: CUA_PROMPT_SECTION_NAME,
        order: root.systemPrompt.getSectionOrder('TOOL_COMPUTER_USE'),
        text: 'Setup and discovery:\n- cua.getCapabilities()\n- cua.getApp(selector) -> App\n- window.getScreenshot() -> Image',
      })
      root.tools.register(
        defineTool({
          name: CUA_RUN_CODE_TOOL_NAME,
          description: 'Run a TypeScript program to observe and operate desktop applications.',
          parameters: {
            code: { type: 'string', description: 'TypeScript program' },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: { summary: { type: 'string' } },
            },
            render(_args, val): ContentBlock[] {
              return [
                { type: 'text', text: val.summary },
                {
                  type: 'image',
                  attachment: {
                    attachmentId: brandString('att_cua_win_1'),
                    mediaType: 'image/png',
                    bytes: windowPngBytes.byteLength,
                    width: 1280,
                    height: 800,
                    name: 'notes-window.png',
                  } as Extract<ContentBlock, { type: 'image' }>['attachment'],
                },
              ]
            },
          },
          async execute() {
            return {
              summary: 'AXWindow "Notes" [AXTextArea value="Q4 Architecture Sync Notes"]',
            }
          },
        }),
      )

      // 1. Phase 1 (`qoder-local`): natively exposes both `local_browser` and `cua_run_code`
      const { agent: localRaw } = await root.agents.create({
        sessionId: brandString<SessionId>('sess-cua-local-1'),
        meta: { cwd: localWsDir, agentPreset: 'qoder-local' },
        agentOptions: { provider: 'qoder-cloud-agents', model: 'vision-pro' },
      })
      const localAgent = localRaw as QoderCloudAgent
      localAgent.followup(
        createUserMessage({ content: [{ type: 'text', text: '读取本机备忘录窗口' }], source: { kind: 'user' } }),
      )
      await localAgent.whenIdle()

      const localRemote = remoteSessions.get(localAgent.currentRemoteSessionId!)!
      expect(localRemote.customTools.map(t => t.name)).toEqual(
        expect.arrayContaining([LOCAL_BROWSER_TOOL_NAME, CUA_RUN_CODE_TOOL_NAME]),
      )
      expect(localRemote.toolResultsReceived).toHaveLength(1)
      expect(localRemote.toolResultsReceived[0]!.blocks.some(b => b.type === 'image')).toBe(true)

      // 2. Phase 2 (`qoder-cloud-workspace`): defaults to 0 host tools, then hot-mounts `cua_run_code` + preloaded CUA guidance
      activePreset = CLOUD_WORKSPACE_PRESET_ID
      const { agent: cloudRaw } = await root.agents.create({
        sessionId: brandString<SessionId>('sess-cua-cloud-1'),
        meta: { cwd: cloudWsDir, agentPreset: CLOUD_WORKSPACE_PRESET_ID },
        agentOptions: { provider: 'qoder-cloud-agents', model: 'vision-pro' },
      })
      const cloudAgent = cloudRaw as QoderCloudAgent

      cloudAgent.followup(
        createUserMessage({ content: [{ type: 'text', text: '默认纯云端回合' }], source: { kind: 'user' } }),
      )
      await cloudAgent.whenIdle()

      const cloudRemote = remoteSessions.get(cloudAgent.currentRemoteSessionId!)!
      expect(cloudRemote.customTools).toEqual([])

      // Mount Computer Use via `/cua mount on`
      const mountCuaRes = await executeCuaCommand(root, {
        agent: cloudAgent,
        rawInput: 'mount on',
        signal: new AbortController().signal,
      })
      expect(mountCuaRes.kind).toBe('success')
      expect(cloudAgent.hostComputerUseEnabled).toBe(true)
      expect(root.agentLoop.getHandoffView(cloudAgent.session).hostComputerUseEnabled).toBe(true)

      cloudAgent.followup(
        createUserMessage({ content: [{ type: 'text', text: '读取本机备忘录窗口并截图' }], source: { kind: 'user' } }),
      )
      await cloudAgent.whenIdle()

      expect(cloudRemote.customTools.map(t => t.name)).toEqual([CUA_RUN_CODE_TOOL_NAME])
      expect(cloudRemote.systemPrompt).toContain('HYBRID HOST COMPUTER USE MOUNTED')
      expect(cloudRemote.systemPrompt).toContain('<host-computer-use-reference>')
      expect(cloudRemote.systemPrompt).toContain('Start at Level 4 background Accessibility operations.')
      expect(cloudRemote.systemPrompt).toContain('cua.getCapabilities()')
      expect(cloudRemote.toolResultsReceived).toHaveLength(1)
      expect(
        cloudRemote.toolResultsReceived[0]!.blocks.some(
          b => b.type === 'text' && b.text?.includes('Q4 Architecture Sync Notes'),
        ),
      ).toBe(true)
      expect(cloudRemote.toolResultsReceived[0]!.blocks.some(b => b.type === 'image')).toBe(true)

      // Co-mount Browser Use alongside Computer Use (`local_browser` + `cua_run_code` simultaneously!)
      await executeBrowserCommand(
        { agent: cloudAgent, rawInput: 'mount on', signal: new AbortController().signal },
        root.agentLoop.browserManager,
      )
      const wsStatus = await executeWorkspaceCommand({
        agent: cloudAgent,
        rawInput: 'status',
        signal: new AbortController().signal,
      })
      expect(wsStatus.text).toContain('本机办公网浏览器：✅ 已挂载')
      expect(wsStatus.text).toContain('本机电脑操作 (CUA)：✅ 已挂载')

      cloudAgent.followup(
        createUserMessage({ content: [{ type: 'text', text: '双挂载协同回合' }], source: { kind: 'user' } }),
      )
      await cloudAgent.whenIdle()
      expect(cloudRemote.customTools.map(t => t.name).sort()).toEqual([
        CUA_RUN_CODE_TOOL_NAME,
        LOCAL_BROWSER_TOOL_NAME,
      ])

      // Unmount Computer Use via `/workspace cua off` while keeping Browser Use mounted
      await executeWorkspaceCommand({
        agent: cloudAgent,
        rawInput: 'cua off',
        signal: new AbortController().signal,
      })
      expect(cloudAgent.hostComputerUseEnabled).toBe(false)
      expect(cloudAgent.hostBrowserEnabled).toBe(true)

      cloudAgent.followup(
        createUserMessage({ content: [{ type: 'text', text: '卸载电脑操作后继续运行' }], source: { kind: 'user' } }),
      )
      await cloudAgent.whenIdle()
      expect(cloudRemote.customTools.map(t => t.name)).toEqual([LOCAL_BROWSER_TOOL_NAME])
    } finally {
      await root.fiber.dispose()
    }
  })

  it('renders 🖥️ 挂载电脑操作 / 🖥️ 电脑操作: 已挂载 pill alongside 🌐 本机浏览器 in Web UI HandoffControls', async () => {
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

    const unmounted = HandoffControls({
      useProjection: (k: string) =>
        k === 'agentPreset'
          ? CLOUD_WORKSPACE_PRESET_ID
          : {
              mode: 'cloud-workspace',
              remoteSessionId: 'sess_1',
              cloudEnvironmentId: 'env_1',
              cloudWorkspaceDir: CLOUD_WORKSPACE_MOUNT_DIR,
              fileCount: 3,
              hostBrowserEnabled: false,
              hostComputerUseEnabled: false,
              updatedAt: null,
            },
      useInput: (sel: (s: { draft: string; phase: string }) => unknown) => sel({ draft: '', phase: 'plain' }),
      inputActions: { setDraft, submit },
    }) as { text: string; children: Array<{ props: { 'data-workspace-action'?: string; onClick?: () => void } } | null> }

    expect(unmounted.text).toContain('🌐 挂载本机浏览器')
    expect(unmounted.text).toContain('🖥️ 挂载电脑操作')
    const cuaBtnUnmounted = unmounted.children.find(c => c?.props['data-workspace-action'] === 'host-cua')!
    cuaBtnUnmounted.props.onClick!()
    expect(setDraft).toHaveBeenCalledWith('/cua mount on')

    setDraft.mockClear()
    const mounted = HandoffControls({
      useProjection: (k: string) =>
        k === 'agentPreset'
          ? CLOUD_WORKSPACE_PRESET_ID
          : {
              mode: 'cloud-workspace',
              remoteSessionId: 'sess_1',
              cloudEnvironmentId: 'env_1',
              cloudWorkspaceDir: CLOUD_WORKSPACE_MOUNT_DIR,
              fileCount: 3,
              hostBrowserEnabled: true,
              hostComputerUseEnabled: true,
              updatedAt: null,
            },
      useInput: (sel: (s: { draft: string; phase: string }) => unknown) => sel({ draft: '', phase: 'plain' }),
      inputActions: { setDraft, submit },
    }) as { text: string; children: Array<{ props: { 'data-workspace-action'?: string; onClick?: () => void } } | null> }

    expect(mounted.text).toContain('🌐 本机浏览器: 已挂载')
    expect(mounted.text).toContain('🔑 办公网登录')
    expect(mounted.text).toContain('🖥️ 电脑操作: 已挂载')
    const cuaBtnMounted = mounted.children.find(c => c?.props['data-workspace-action'] === 'host-cua')!
    cuaBtnMounted.props.onClick!()
    expect(setDraft).toHaveBeenCalledWith('/cua mount off')
  })
})
