import { execFile } from 'node:child_process'
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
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
import ToolsService, { defineTool } from '@deepseek-ai/dsh-tools'
import QoderCloudAgentLoop, {
  CLOUD_HANDOFF_HELPER_SCRIPT,
  applyWorkspaceDeltaToLocal,
  executeHandoffCommand,
  normalizeSafeRelativePath,
  packWorkspaceForHandoff,
  type CreateCloudSandboxSessionInput,
  type CreateKernelSessionInput,
  type HandoffWorkspaceDelta,
  type QoderCloudAgent,
  type QoderCloudAgentsTransport,
  type SessionEvent,
} from '../src/index.ts'
import { sha256Hex } from '../src/handoff-workspace.ts'

const execFileAsync = promisify(execFile)

describe('Local <-> Cloud Handoff workspace packaging & three-way merge', () => {
  const tempDirs: string[] = []

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects unsafe path traversal, absolute paths, and .git segments', () => {
    expect(normalizeSafeRelativePath('./src/index.ts')).toBe('src/index.ts')
    expect(() => normalizeSafeRelativePath('../outside.txt')).toThrow()
    expect(() => normalizeSafeRelativePath('/etc/passwd')).toThrow()
    expect(() => normalizeSafeRelativePath('foo/../../bar')).toThrow()
    expect(() => normalizeSafeRelativePath('.git/config')).toThrow()
  })

  it('packs dirty git worktrees (excluding secrets/node_modules), unpacks & exports deltas via python3 helper, and applies three-way conflict protection', async () => {
    const localRepo = await makeTempDir('handoff-local-')
    const cloudSandbox = await makeTempDir('handoff-cloud-')

    await execFileAsync('git', ['init', '-q'], { cwd: localRepo })
    await execFileAsync('git', ['config', 'user.email', 'dev@example.com'], { cwd: localRepo })
    await execFileAsync('git', ['config', 'user.name', 'Developer'], { cwd: localRepo })

    await mkdir(join(localRepo, 'src'), { recursive: true })
    await mkdir(join(localRepo, 'scripts'), { recursive: true })
    await mkdir(join(localRepo, 'node_modules', 'pkg'), { recursive: true })

    await writeFile(join(localRepo, 'src', 'app.ts'), 'export const version = 1\n')
    await writeFile(join(localRepo, 'src', 'conflict.ts'), 'export const mode = "baseline"\n')
    await writeFile(join(localRepo, 'src', 'obsolete.ts'), 'export const removeMe = true\n')
    await writeFile(join(localRepo, 'scripts', 'run.sh'), '#!/usr/bin/env bash\necho ok\n')
    await chmod(join(localRepo, 'scripts', 'run.sh'), 0o755)
    await execFileAsync('git', ['add', '-A'], { cwd: localRepo })
    await execFileAsync('git', ['commit', '-qm', 'initial'], { cwd: localRepo })

    // Dirty uncommitted modification + brand-new untracked file + binary file + excluded .env / node_modules
    await writeFile(join(localRepo, 'src', 'app.ts'), 'export const version = 2 // dirty local edit\n')
    await writeFile(join(localRepo, 'src', 'untracked.ts'), 'export const dirtyNew = true\n')
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0x1a, 0x0a])
    await writeFile(join(localRepo, 'src', 'logo.bin'), pngBytes)
    await writeFile(join(localRepo, '.env'), 'SECRET_KEY=do-not-upload\n')
    await writeFile(join(localRepo, '.env.example'), 'SECRET_KEY=placeholder\n')
    await writeFile(join(localRepo, 'node_modules', 'pkg', 'index.js'), 'module.exports = {}\n')

    const packed = await packWorkspaceForHandoff(localRepo)
    expect(packed.baselineHashes['src/app.ts']).toBeDefined()
    expect(packed.baselineHashes['src/untracked.ts']).toBeDefined()
    expect(packed.baselineHashes['src/logo.bin']).toBeDefined()
    expect(packed.baselineHashes['.env.example']).toBeDefined()
    expect(packed.baselineHashes['.env']).toBeUndefined()
    expect(packed.baselineHashes['node_modules/pkg/index.js']).toBeUndefined()

    // Simulate cloud container running qoder-handoff.py init + cloud edits + qoder-handoff.py export
    const helperPath = join(cloudSandbox, 'qoder-handoff.py')
    const bundlePath = join(cloudSandbox, 'workspace-bundle.json.gz')
    const cloudWorkDir = join(cloudSandbox, 'workspace')
    const deltaPath = join(cloudSandbox, 'delta.json.gz')
    await writeFile(helperPath, CLOUD_HANDOFF_HELPER_SCRIPT)
    await writeFile(bundlePath, packed.compressedBytes)

    const initOut = await execFileAsync('python3', [helperPath, 'init', bundlePath, cloudWorkDir])
    expect(JSON.parse(initOut.stdout.trim())).toMatchObject({ ok: true, fileCount: packed.fileCount })
    expect(await readFile(join(cloudWorkDir, 'src', 'app.ts'), 'utf8')).toContain('version = 2 // dirty local edit')

    // Cloud agent modifies app.ts, edits conflict.ts, creates cloud-added.ts, and deletes obsolete.ts
    await writeFile(join(cloudWorkDir, 'src', 'app.ts'), 'export const version = 3 // finished in cloud\n')
    await writeFile(join(cloudWorkDir, 'src', 'conflict.ts'), 'export const mode = "cloud-edit"\n')
    await writeFile(join(cloudWorkDir, 'src', 'cloud-added.ts'), 'export const fromCloud = 42\n')
    await unlink(join(cloudWorkDir, 'src', 'obsolete.ts'))

    const exportOut = await execFileAsync('python3', [helperPath, 'export', cloudWorkDir, deltaPath])
    expect(JSON.parse(exportOut.stdout.trim())).toMatchObject({ ok: true, changedCount: 3, deletedCount: 1 })

    // Meanwhile on local laptop, user independently edited conflict.ts!
    await writeFile(join(localRepo, 'src', 'conflict.ts'), 'export const mode = "local-concurrent-edit"\n')

    const deltaBytes = new Uint8Array(await readFile(deltaPath))
    const applied = await applyWorkspaceDeltaToLocal(localRepo, deltaBytes, packed.baselineHashes)

    expect(applied.added).toEqual(['src/cloud-added.ts'])
    expect(applied.modified).toEqual(['src/app.ts'])
    expect(applied.deleted).toEqual(['src/obsolete.ts'])
    expect(applied.conflicts).toEqual(['src/conflict.ts'])

    // Verify local disk contents
    expect(await readFile(join(localRepo, 'src', 'app.ts'), 'utf8')).toBe('export const version = 3 // finished in cloud\n')
    expect(await readFile(join(localRepo, 'src', 'cloud-added.ts'), 'utf8')).toBe('export const fromCloud = 42\n')
    expect(await readFile(join(localRepo, 'src', 'conflict.ts'), 'utf8')).toBe('export const mode = "local-concurrent-edit"\n')
    expect(await readFile(join(localRepo, 'src', 'conflict.ts.qoder-cloud'), 'utf8')).toBe('export const mode = "cloud-edit"\n')
    await expect(readFile(join(localRepo, 'src', 'obsolete.ts'), 'utf8')).rejects.toThrow()
  })

  it('refuses to write through a symlinked parent directory on delta pullback', async () => {
    const localRepo = await makeTempDir('handoff-symlink-')
    const outsideDir = await makeTempDir('handoff-outside-')
    await symlink(outsideDir, join(localRepo, 'escaped'))

    const payload = 'owned'
    const delta: HandoffWorkspaceDelta = {
      version: 1,
      addedOrModified: [{
        path: 'escaped/pwn.txt',
        sha256: sha256Hex(Buffer.from(payload, 'utf8')),
        mode: 0o644,
        encoding: 'utf8',
        content: payload,
      }],
      deleted: [],
    }
    const gz = new Uint8Array(gzipSync(Buffer.from(JSON.stringify(delta), 'utf8')))
    await expect(applyWorkspaceDeltaToLocal(localRepo, gz, {})).rejects.toThrow(/symlink/i)
  })
})

describe('QoderCloudAgent end-to-end Local -> Cloud -> Sleep Sync -> Local Pullback lifecycle', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    while (tempDirs.length > 0) {
      await rm(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('switches a live qoder-local session to cloud sandbox, syncs offline turns, pulls file deltas back, and resumes local tools with monotonic credits', async () => {
    const workspaceDir = await mkdtemp(join(tmpdir(), 'dsh-handoff-e2e-ws-'))
    const storeDir = await mkdtemp(join(tmpdir(), 'dsh-handoff-e2e-store-'))
    tempDirs.push(workspaceDir, storeDir)

    await writeFile(join(workspaceDir, 'hello.ts'), 'export const greeting = "local-v1"\n')

    const uploadedFiles = new Map<string, { name: string; data: Uint8Array }>()
    const sessionEvents = new Map<string, SessionEvent[]>()
    const sessionModes = new Map<string, 'self_hosted' | 'cloud'>()
    let sessionSeq = 0
    let eventSeq = 0
    let localToolExecCount = 0

    // Pre-build a cloud delta artifact that modifies hello.ts and adds cloud-note.md
    const updatedGreeting = 'export const greeting = "cloud-v2"\n'
    const cloudNote = '# Completed while laptop lid was closed\n'
    const deltaPayload: HandoffWorkspaceDelta = {
      version: 1,
      addedOrModified: [
        {
          path: 'hello.ts',
          sha256: sha256Hex(Buffer.from(updatedGreeting, 'utf8')),
          mode: 0o644,
          encoding: 'utf8',
          content: updatedGreeting,
        },
        {
          path: 'cloud-note.md',
          sha256: sha256Hex(Buffer.from(cloudNote, 'utf8')),
          mode: 0o644,
          encoding: 'utf8',
          content: cloudNote,
        },
      ],
      deleted: [],
    }
    const deltaArtifactBytes = new Uint8Array(gzipSync(Buffer.from(JSON.stringify(deltaPayload), 'utf8')))
    uploadedFiles.set('file_cloud_delta_01', { name: 'qoder-handoff-delta.json.gz', data: deltaArtifactBytes })

    const pushEvents = (sid: string, items: Array<Record<string, unknown>>): string => {
      const list = sessionEvents.get(sid) ?? []
      let lastId = ''
      for (const item of items) {
        lastId = `ev_${++eventSeq}`
        list.push({ id: lastId, ...item } as unknown as SessionEvent)
      }
      sessionEvents.set(sid, list)
      return lastId
    }

    const transport: QoderCloudAgentsTransport = {
      async listModels() {
        return [{ id: 'standard', display_name: 'Standard', is_enabled: true, price_factor: 0.3, is_vl: true }] as never
      },
      async uploadFile({ data, name }) {
        const id = `file_up_${uploadedFiles.size + 1}`
        uploadedFiles.set(id, { name, data })
        return id
      },
      async downloadFile(fileId) {
        const hit = uploadedFiles.get(fileId)
        if (!hit) throw new Error(`Missing file ${fileId}`)
        return hit.data
      },
      async deleteFile(fileId) {
        uploadedFiles.delete(fileId)
      },
      async createKernelSession(input: CreateKernelSessionInput) {
        const id = `sess_local_${++sessionSeq}`
        sessionModes.set(id, 'self_hosted')
        sessionEvents.set(id, [])
        await input.onCreated?.(id)
        return { id, status: 'idle', environment_id: 'env_self_hosted_1', agent: { id: 'agent_1', tools: [] }, metadata: input.metadata ?? {} } as never
      },
      async updateKernelSessionAgent(id) {
        return { id, status: 'idle', environment_id: 'env_self_hosted_1', agent: { id: 'agent_1', tools: [] }, metadata: {} } as never
      },
      async createCloudSandboxSession(input: CreateCloudSandboxSessionInput) {
        const id = `sess_cloud_${++sessionSeq}`
        sessionModes.set(id, 'cloud')
        sessionEvents.set(id, [])
        await input.onCreated?.(id, 'env_cloud_default')
        return {
          id,
          cloudEnvironmentId: 'env_cloud_default',
          status: 'idle',
          environment_id: 'env_cloud_default',
          agent: { id: 'agent_1', tools: [{ type: 'agent_toolset_20260401', default_config: { enabled: true } }] },
          resources: input.resources ?? [],
          metadata: input.metadata ?? {},
        } as never
      },
      async updateCloudSandboxSessionAgent(id) {
        return {
          id,
          status: 'idle',
          environment_id: 'env_cloud_default',
          agent: { id: 'agent_1', tools: [{ type: 'agent_toolset_20260401', default_config: { enabled: true } }] },
          metadata: {},
        } as never
      },
      async retrieveSession(id) {
        return {
          id,
          status: 'idle',
          archived_at: null,
          environment_id: sessionModes.get(id) === 'cloud' ? 'env_cloud_default' : 'env_self_hosted_1',
          agent: { id: 'agent_1', tools: [] },
          metadata: { dsh_session_id: 'handoff-session-1' },
        } as never
      },
      async verifyBinding(id, _localId, _signal, expected = 'self_hosted') {
        const actual = sessionModes.get(id)
        if (actual !== expected) throw new Error(`Mode mismatch: expected ${expected}, got ${actual}`)
      },
      async sendEvents(sid, events) {
        const sentId = pushEvents(sid, events as unknown as Array<Record<string, unknown>>)
        const mode = sessionModes.get(sid)
        const firstText = JSON.stringify(events)

        if (mode === 'self_hosted') {
          const historyJson = JSON.stringify(sessionEvents.get(sid) ?? [])
          const alreadyCalledTool = (sessionEvents.get(sid) ?? []).some(e => e.type === 'user.custom_tool_result')
          const isResumedAfterCloud = historyJson.includes('<cloud-to-local-resumed>')
          if (!alreadyCalledTool && !isResumedAfterCloud && firstText.includes('check-local')) {
            const callEventId = pushEvents(sid, [
              { type: 'agent.custom_tool_use', name: 'ping_local', input: {} },
            ])
            pushEvents(sid, [
              { type: 'session.status_idle', stop_reason: { type: 'requires_action', event_ids: [callEventId] } },
            ])
          } else {
            pushEvents(sid, [
              {
                type: 'agent.message',
                content: [{
                  type: 'text',
                  text: isResumedAfterCloud
                    ? 'Resumed locally with cloud context!'
                    : 'Local turn finished.',
                }],
              },
              { type: 'session.usage', total_credits: 0.4 },
              { type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
            ])
          }
        } else {
          // Cloud sandbox session
          if (firstText.includes('<cloud-to-local-pullback>')) {
            pushEvents(sid, [
              { type: 'agent.tool_use', name: 'Bash', input: { command: 'python3 /mnt/session/uploads/qoder-handoff.py export ...' } },
              { type: 'agent.tool_use', name: 'DeliverArtifacts', input: { path: '/tmp/qoder-handoff-delta.json.gz' } },
              {
                type: 'agent.artifact_delivered',
                file_id: 'file_cloud_delta_01',
                original_filename: 'qoder-handoff-delta.json.gz',
                size: deltaArtifactBytes.byteLength,
              },
              { type: 'agent.message', content: [{ type: 'text', text: 'Exported cloud workspace delta.' }] },
              { type: 'session.usage', total_credits: 1.25 },
              { type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
            ])
          } else {
            pushEvents(sid, [
              { type: 'agent.tool_use', name: 'Bash', input: { command: 'python3 /mnt/session/uploads/qoder-handoff.py init ...' } },
              { type: 'agent.tool_use', name: 'Edit', input: { file_path: 'hello.ts' } },
              { type: 'agent.message', content: [{ type: 'text', text: 'Cloud container updated hello.ts and tests pass.' }] },
              { type: 'session.usage', total_credits: 1.0 },
              { type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
            ])
          }
        }
        return sentId
      },
      async *listSessionEvents(sid, afterId) {
        const all = sessionEvents.get(sid) ?? []
        let active = afterId === undefined
        for (const ev of all) {
          if (active) yield ev
          else if (ev.id === afterId) active = true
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
    root.provide('agentPresets', { composedPreset: () => 'qoder-local' })
    root.plugin(QoderCloudAgentLoop, { transport, defaultModel: 'standard' })
    await new Promise<void>(resolve => {
      root.inject(['agentLoop', 'sessionPersistence'], () => { resolve() })
    })

    try {
      root.tools.register(defineTool({
        name: 'ping_local',
        description: 'Verify local host tool execution',
        parameters: {},
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
          render: (_args, value) => [{ type: 'text', text: (value as { text: string }).text }],
        },
        execute: async () => {
          localToolExecCount++
          return { text: 'pong-from-host' }
        },
      }))

      const sessionId = brandString<SessionId>('handoff-session-1')
      const { agent } = await root.agents.create({
        sessionId,
        meta: { cwd: workspaceDir, agentPreset: 'qoder-local' },
        agentOptions: { provider: 'qoder-cloud-agents', model: 'standard' },
      })
      const qAgent = agent as QoderCloudAgent
      const loop = root.agentLoop

      // 1. Run Turn 1 locally (uses local custom tool `ping_local` on host)
      qAgent.followup(createUserMessage({ content: [{ type: 'text', text: 'check-local' }], source: { kind: 'user' } }))
      await qAgent.whenIdle()
      expect(localToolExecCount).toBe(1)
      expect(qAgent.executionMode).toBe('local')
      expect(qAgent.currentRemoteSessionId).toBe('sess_local_1')
      expect(loop.getCreditsView(qAgent.session)).toBe(0.4)

      // 2. Execute `/handoff cloud` with a continuation task before "closing laptop lid"
      const toCloudRes = await executeHandoffCommand({
        commandId: 'cmd_1',
        agent: qAgent,
        rawInput: 'cloud 请在云端把 greeting 升级到 cloud-v2',
        signal: new AbortController().signal,
      })
      expect(toCloudRes.kind).toBe('success')
      expect(toCloudRes.text).toContain('sess_cloud_2')
      await qAgent.whenIdle()

      expect(qAgent.executionMode).toBe('cloud')
      expect(loop.getHandoffView(qAgent.session).mode).toBe('cloud')
      expect(loop.getHandoffView(qAgent.session).remoteSessionId).toBe('sess_cloud_2')
      // Local custom tool was NOT invoked during cloud turn, and credits accumulated (0.4 + 1.0 = 1.4)!
      expect(localToolExecCount).toBe(1)
      expect(loop.getCreditsView(qAgent.session)).toBe(1.4)

      // 3. Simulate offline turn completed in Qoder Cloud while laptop lid was closed
      pushEvents('sess_cloud_2', [
        { type: 'user.message', content: [{ type: 'text', text: 'Web console follow-up' }] },
        { type: 'agent.tool_use', name: 'Bash', input: { command: 'npm test' } },
        { type: 'agent.message', content: [{ type: 'text', text: 'All 42 cloud tests passed while laptop slept!' }] },
        { type: 'session.usage', total_credits: 1.15 },
        { type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ])

      const syncRes = await executeHandoffCommand({
        commandId: 'cmd_2',
        agent: qAgent,
        rawInput: 'sync',
        signal: new AbortController().signal,
      })
      expect(syncRes.kind).toBe('success')
      expect(syncRes.text).toContain('追平 1 条回复')
      expect(loop.getCreditsView(qAgent.session)).toBe(1.55) // 0.4 + 1.15

      // 4. Execute `/handoff local` to pull cloud file changes back to local disk and switch back to self_hosted
      const toLocalRes = await executeHandoffCommand({
        commandId: 'cmd_3',
        agent: qAgent,
        rawInput: 'local 在本地继续验证',
        signal: new AbortController().signal,
      })
      expect(toLocalRes.kind).toBe('success')
      expect(toLocalRes.text).toContain('新增 1 个、修改 1 个')
      await qAgent.whenIdle()

      expect(qAgent.executionMode).toBe('local')
      expect(loop.getHandoffView(qAgent.session).mode).toBe('local')
      expect(await readFile(join(workspaceDir, 'hello.ts'), 'utf8')).toBe(updatedGreeting)
      expect(await readFile(join(workspaceDir, 'cloud-note.md'), 'utf8')).toBe(cloudNote)

      // Verify post-pullback local turn minted a fresh self_hosted session (`sess_local_3`) and injected cloud bridge context
      expect(qAgent.currentRemoteSessionId).toBe('sess_local_3')
      const lastReply = qAgent.session.deriveMessages().at(-1)
      expect(JSON.stringify(lastReply?.content)).toContain('Resumed locally with cloud context!')
      // Monotonic credits across sess_local_1 (0.4) + sess_cloud_2 (1.25) + sess_local_3 (0.4) = 2.05!
      expect(loop.getCreditsView(qAgent.session)).toBe(2.05)
    } finally {
      await root.fiber.dispose()
    }
  })

  it('renders one-click handoff controls in the Web/Desktop composer dock and forwards draft prompts', async () => {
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
          .map(c => (typeof c === 'string' ? c : typeof c === 'object' && c !== null && 'text' in c ? String((c as { text: unknown }).text) : ''))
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
    expect(HandoffControls).toBeTypeOf('function')

    // Hidden on qoder-chat and standard presets
    expect(HandoffControls({
      useProjection: (k: string) => (k === 'agentPreset' ? 'qoder-chat' : null),
      inputActions: { setDraft: vi.fn(), submit: vi.fn() },
    })).toBeNull()

    // Local mode renders "☁️ 转云端继续" and forwards draft text on click
    const setDraft = vi.fn()
    const submit = vi.fn()
    const localNode = HandoffControls({
      useProjection: (k: string) => (k === 'agentPreset' ? 'qoder-local' : { mode: 'local', remoteSessionId: null }),
      useInput: (sel: (s: { draft: string; phase: string }) => unknown) => sel({ draft: '跑完所有测试', phase: 'plain' }),
      inputActions: { setDraft, submit },
    }) as { text: string; props: { onClick: () => void } }
    expect(localNode.text).toContain('转云端继续')
    localNode.props.onClick()
    expect(setDraft).toHaveBeenCalledWith('/handoff cloud 跑完所有测试')

    // Cloud mode renders "☁️ 云端托管中" + "🔄 同步进度" + "💻 拉回本地"
    const cloudNode = HandoffControls({
      useProjection: (k: string) =>
        k === 'agentPreset'
          ? 'qoder-local'
          : { mode: 'cloud', remoteSessionId: 'sess_cloud_abc123456789' },
      useInput: (sel: (s: { draft: string; phase: string }) => unknown) => sel({ draft: '', phase: 'plain' }),
      inputActions: { setDraft, submit },
    }) as { text: string }
    expect(cloudNode.text).toContain('云端托管中')
    expect(cloudNode.text).toContain('同步进度')
    expect(cloudNode.text).toContain('拉回本地')
  })
})
