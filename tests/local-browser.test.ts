import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPromptService from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolsService from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import type {
  ManagedAgentsCustomToolParams,
  ManagedAgentsEventParamsUnion,
  ManagedAgentsSession,
} from 'qoder-cloud-agents-sdk/managed'
import QoderCloudAgentLoop, {
  BUILTIN_AGENT_TOOLSET_TYPE,
  CLOUD_WORKSPACE_MOUNT_DIR,
  CLOUD_WORKSPACE_PRESET_ID,
  LOCAL_BROWSER_TOOL_NAME,
  LocalBrowserManager,
  createLocalBrowserToolDefinition,
  executeBrowserCommand,
  executeWorkspaceCommand,
  installLocalBrowserApprovalPolicy,
  matchesHostPattern,
  normalizeETag,
  parseAllowedHostPatterns,
  validateNavigableUrl,
  validateSafeEvaluateExpression,
  type AgenticStorageClient,
  type AgenticStorageDirectoryPage,
  type AgenticStorageEntry,
  type AgenticStorageRemoteFile,
  type AgenticStorageSpace,
  type QoderCloudAgent,
  type QoderCloudAgentsTransport,
  type SessionEvent,
  type WebSocketLike,
} from '../src/index.ts'

/** Minimal 1x1 transparent PNG bytes for screenshot attachment bridge tests. */
const SAMPLE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

class MockCdpServer {
  currentUrl = 'about:blank'
  currentTitle = 'Blank'
  lastFilledValue = ''
  lastClickedRef = ''
  readonly commands: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = []

  createWebSocket = (_url: string): WebSocketLike => {
    type Listener = (event: { data?: unknown; message?: string }) => void
    const listeners = {
      open: new Set<Listener>(),
      message: new Set<Listener>(),
      error: new Set<Listener>(),
      close: new Set<Listener>(),
    }
    let state = 0

    const emit = (type: keyof typeof listeners, ev: { data?: unknown; message?: string }) => {
      for (const fn of [...listeners[type]]) fn(ev)
    }

    queueMicrotask(() => {
      state = 1
      emit('open', {})
    })

    const handleCommand = (raw: string) => {
      const msg = JSON.parse(raw) as {
        id: number
        method: string
        params?: Record<string, unknown>
        sessionId?: string
      }
      this.commands.push({ method: msg.method, params: msg.params, sessionId: msg.sessionId })

      const reply = (result: unknown) => {
        queueMicrotask(() => {
          if (state !== 1) return
          emit('message', { data: JSON.stringify({ id: msg.id, result }) })
        })
      }

      switch (msg.method) {
        case 'Target.getTargets':
          reply({
            targetInfos: [
              {
                targetId: 'tab_office_1',
                type: 'page',
                title: this.currentTitle,
                url: this.currentUrl,
              },
            ],
          })
          return
        case 'Target.createTarget':
          this.currentUrl = String(msg.params?.url ?? 'about:blank')
          reply({ targetId: 'tab_office_1' })
          return
        case 'Target.attachToTarget':
          reply({ sessionId: 'cdp_sess_1' })
          return
        case 'Target.activateTarget':
        case 'Target.closeTarget':
        case 'Page.enable':
        case 'Runtime.enable':
        case 'Input.dispatchKeyEvent':
        case 'Browser.close':
          reply({ success: true })
          return
        case 'Page.navigate': {
          const nextUrl = String(msg.params?.url ?? '')
          this.currentUrl = nextUrl
          this.currentTitle = nextUrl.includes('/sso/')
            ? 'Corporate SSO Login Gateway'
            : 'Internal Office Ops Console'
          reply({ frameId: 'frame_1' })
          queueMicrotask(() => {
            if (state !== 1) return
            emit('message', {
              data: JSON.stringify({
                method: 'Page.loadEventFired',
                sessionId: msg.sessionId ?? 'cdp_sess_1',
                params: { timestamp: 1 },
              }),
            })
          })
          return
        }
        case 'Page.captureScreenshot':
          reply({ data: SAMPLE_PNG_BASE64 })
          return
        case 'Runtime.evaluate': {
          const expr = String(msg.params?.expression ?? '')
          // Snapshot script
          if (expr.includes('data-qoder-browser-ref') && expr.includes('interactiveSel')) {
            reply({
              result: {
                type: 'object',
                value: {
                  url: this.currentUrl,
                  title: this.currentTitle,
                  textExcerpt: `Welcome to ${this.currentTitle}\nCluster status: HEALTHY (12/12 office nodes)${
                    this.lastFilledValue ? `\nSearch filter: ${this.lastFilledValue}` : ''
                  }${this.lastClickedRef ? `\nLast action: clicked ${this.lastClickedRef}` : ''}`,
                  elements: [
                    {
                      ref: 'e1',
                      tag: 'input',
                      type: 'text',
                      text: 'Search internal cluster',
                      placeholder: 'Filter cluster...',
                      value: this.lastFilledValue || undefined,
                    },
                    {
                      ref: 'e2',
                      tag: 'button',
                      text: 'Refresh Intranet Metrics',
                    },
                  ],
                },
              },
            })
            return
          }
          // Click script
          if (expr.includes('el.click()')) {
            this.lastClickedRef = expr.includes('e2') ? '@e2' : 'selector'
            reply({ result: { type: 'object', value: { ok: true, tag: 'button' } } })
            return
          }
          // Fill script
          if (expr.includes('HTMLInputElement.prototype') && expr.includes('const val =')) {
            const m = /const val = ("[^"]*");/.exec(expr)
            this.lastFilledValue = m ? (JSON.parse(m[1]!) as string) : 'filled'
            reply({ result: { type: 'object', value: { ok: true } } })
            return
          }
          // Select / scroll / wait / generic evaluate
          if (expr.includes('window.scrollTo') || expr.includes('window.scrollBy')) {
            reply({ result: { type: 'object', value: { ok: true } } })
            return
          }
          if (expr.includes('const val = await')) {
            reply({
              result: {
                type: 'object',
                value: {
                  url: this.currentUrl,
                  title: this.currentTitle,
                  output: '{"intranetRegion":"hz-office-vpc","ok":true}',
                },
              },
            })
            return
          }
          reply({ result: { type: 'boolean', value: true } })
          return
        }
        default:
          reply({})
      }
    }

    return {
      get readyState() {
        return state
      },
      send(data: string) {
        handleCommand(data)
      },
      close() {
        state = 3
        emit('close', {})
      },
      addEventListener(type, listener, options) {
        if (options?.once) {
          const wrapped: Listener = ev => {
            listeners[type].delete(wrapped)
            listener(ev)
          }
          listeners[type].add(wrapped)
        } else {
          listeners[type].add(listener)
        }
      },
      removeEventListener(type, listener) {
        listeners[type].delete(listener)
      },
    }
  }
}

class MiniAgenticStorage implements AgenticStorageClient {
  private readonly files = new Map<string, { bytes: Uint8Array; etag: string; lastModified: string }>()
  private seq = 1

  constructor(readonly storageId = 'stg_browser_hybrid_pool') {}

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
    const childDirs = new Set<string>()
    const entries: AgenticStorageEntry[] = []
    for (const [k, rec] of this.files) {
      if (!k.startsWith(pfx)) continue
      const rest = k.slice(pfx.length)
      if (!rest) continue
      const slash = rest.indexOf('/')
      if (slash >= 0) {
        const dirName = rest.slice(0, slash)
        const fullDir = `${pfx}${dirName}`
        if (!childDirs.has(fullDir)) {
          childDirs.add(fullDir)
          entries.push({ path: fullDir, name: dirName, type: 'directory' })
        }
      } else {
        entries.push({
          path: k,
          name: rest,
          type: 'file',
          size: rec.bytes.byteLength,
          etag: rec.etag,
          lastModified: rec.lastModified,
        })
      }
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
    const etag = normalizeETag(`"etag-${this.seq++}"`)!
    const lastModified = new Date().toISOString()
    this.files.set(clean, {
      bytes: new Uint8Array(data),
      etag,
      lastModified,
    })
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

describe('Host Office-Network Browser Use (local_browser, /browser, and Cloud Workspace hybrid mounting)', () => {
  const tempDirs: string[] = []
  const makeTempDir = (prefix: string): string => {
    const d = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(d)
    return d
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('enforces URL protocol/metadata fences, blocks cookie/token exfiltration in evaluate, and matches host patterns', () => {
    expect(() => validateNavigableUrl('file:///etc/passwd')).toThrow(/Blocked URL protocol/)
    expect(() => validateNavigableUrl('chrome://settings/passwords')).toThrow(/Blocked URL protocol/)
    expect(() => validateNavigableUrl('http://169.254.169.254/latest/meta-data/')).toThrow(/metadata/)
    expect(() => validateNavigableUrl('http://100.100.100.200/latest/meta-data/')).toThrow(/metadata/)
    expect(validateNavigableUrl('intranet.corp.example.com:8443/ops').href).toBe(
      'https://intranet.corp.example.com:8443/ops',
    )
    expect(validateNavigableUrl('localhost:3000/health').href).toBe('http://localhost:3000/health')
    expect(() => validateNavigableUrl('javascript:alert(1)')).toThrow(/Blocked URL protocol/)

    expect(() => validateSafeEvaluateExpression('document.cookie')).toThrow(/blocked/i)
    expect(() => validateSafeEvaluateExpression('window.cookieStore.getAll()')).toThrow(/blocked/i)
    expect(() => validateSafeEvaluateExpression("localStorage.getItem('access_token')")).toThrow(/blocked/i)
    expect(validateSafeEvaluateExpression('document.querySelectorAll("table tr").length')).toContain('table tr')

    const patterns = parseAllowedHostPatterns('*.corp.example.com, 127.0.0.1 .internal.local')
    expect(patterns).toEqual(['*.corp.example.com', '127.0.0.1', '.internal.local'])
    expect(matchesHostPattern(' portal.corp.example.com ', '*.corp.example.com')).toBe(true)
    expect(matchesHostPattern('corp.example.com', '*.corp.example.com')).toBe(true)
    expect(matchesHostPattern('evil-corp.example.com', '*.corp.example.com')).toBe(false)
    expect(matchesHostPattern('grafana.internal.local', '.internal.local')).toBe(true)
  })

  it('drives CDP over WebSocket for external attach, navigate, SSO detection, fill/click @eN refs, and ImageBlock screenshot capture', async () => {
    const mockCdp = new MockCdpServer()
    const profileDir = makeTempDir('dsh-qoder-browser-prof-')
    const manager = new LocalBrowserManager({
      profileDir,
      allowHosts: ['*.corp.example.com', '127.0.0.1'],
      createWebSocket: mockCdp.createWebSocket,
      fetchImpl: (async (url: string | URL | Request) => {
        expect(String(url)).toBe('http://127.0.0.1:9222/json/version')
        return new Response(
          JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/browser/mock-1' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }) as typeof fetch,
    })

    const attached = await manager.connectExternalCdp('http://127.0.0.1:9222')
    expect(attached.mode).toBe('external-cdp')
    expect(attached.running).toBe(true)

    // 1. Navigate to an SSO login URL -> triggers SSO gateway hint
    const ssoSnap = await manager.navigate('https://sso.corp.example.com/sso/login')
    expect(ssoSnap.ssoLikely).toBe(true)

    // 2. Navigate to internal ops console, fill @e1, click @e2, evaluate safe expression
    const opsSnap = await manager.navigate('https://ops.corp.example.com/clusters')
    expect(opsSnap.ssoLikely).toBe(false)
    expect(opsSnap.elements.map(e => e.ref)).toEqual(['e1', 'e2'])

    const afterFill = await manager.fill('@e1', 'hz-prod-01', { waitMs: 5 })
    expect(afterFill.textExcerpt).toContain('Search filter: hz-prod-01')

    const afterClick = await manager.click('@e2', { waitMs: 5 })
    expect(afterClick.textExcerpt).toContain('Last action: clicked @e2')

    const evalRes = await manager.evaluate('JSON.stringify({ intranetRegion: "hz-office-vpc", ok: true })')
    expect(evalRes.valueText).toContain('hz-office-vpc')

    // 3. Verify DSH ToolDefinition renders an ImageBlock when attachments service is mounted
    const savedImages: Array<{ byteLength: number; mediaType: string }> = []
    const fakeCtx = {
      get(key: string) {
        if (key === 'attachments') {
          return {
            async saveImage(input: { data: Uint8Array; mediaType: string; name?: string }) {
              savedImages.push({ byteLength: input.data.byteLength, mediaType: input.mediaType })
              return {
                attachmentId: 'att_intranet_shot_1',
                mediaType: 'image/png' as const,
                bytes: input.data.byteLength,
                width: 1440,
                height: 900,
                name: input.name,
              }
            },
          }
        }
        return undefined
      },
    } as unknown as Context

    const toolDef = createLocalBrowserToolDefinition(fakeCtx, manager)
    const shotOutput = await toolDef.execute(
      { action: 'screenshot' },
      {
        callId: ToolCallId('call_shot_1'),
        name: LOCAL_BROWSER_TOOL_NAME,
        arguments: { action: 'screenshot' },
        signal: new AbortController().signal,
      },
    )
    expect(savedImages).toHaveLength(1)
    const renderedBlocks = toolDef.output.render({ action: 'screenshot' }, shotOutput)
    expect(renderedBlocks).toMatchObject([
      {
        type: 'text',
        text: expect.stringContaining('Captured host browser screenshot'),
      },
      {
        type: 'image',
        attachment: {
          attachmentId: 'att_intranet_shot_1',
          mediaType: 'image/png',
          width: 1440,
          height: 900,
        },
      },
    ])

    await manager.disconnectExternalCdp()
    const closedStatus = await manager.getStatus()
    expect(closedStatus.running).toBe(false)
  })

  it('integrates with DSH tools/pre-execute approval service: blocks unsafe requests, asks on untrusted hosts, and auto-allows allowlisted hosts', async () => {
    const mockCdp = new MockCdpServer()
    const storeDir = makeTempDir('dsh-browser-approval-store-')
    const manager = new LocalBrowserManager({
      profileDir: makeTempDir('dsh-browser-approval-'),
      cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/mock-approval',
      allowHosts: ['*.trusted.corp.internal'],
      createWebSocket: mockCdp.createWebSocket,
    })

    const approvalPrompts: string[] = []
    let allowNextPrompt = true

    const noopTransport: QoderCloudAgentsTransport = {
      async listModels() {
        return [{ id: 'standard', display_name: 'Standard', is_enabled: true }]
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
    root.provide('approval', {
      async request(req: { reason?: string }) {
        approvalPrompts.push(req.reason ?? '')
        return allowNextPrompt ? 'allowed-once' : 'rejected'
      },
    })
    root.plugin(QoderCloudAgentLoop, {
      transport: noopTransport,
      defaultModel: 'standard',
      enableWorkspaceWatch: false,
      browserManager: manager,
    })

    await new Promise<void>(resolve => {
      root.inject(['agentLoop', 'sessionPersistence', 'tools'], () => resolve())
    })

    try {
      const handle = await root.agents.create({
        sessionId: brandString<SessionId>('sess_approval_1'),
        agentOptions: { provider: 'qoder-cloud-agents', model: 'standard' },
      })
      const realAgent = handle.agent
      const captureStep = () => ToolStep.capture(root.tools, realAgent)

      // 1. Metadata IP is denied fail-closed BEFORE asking approval
      const blockedMeta = await root.tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: ToolCallId('call_meta'),
            name: LOCAL_BROWSER_TOOL_NAME,
            arguments: JSON.stringify({
              action: 'navigate',
              url: 'http://169.254.169.254/latest/meta-data',
              timeoutMs: 10,
            }),
          },
        ],
        signal: new AbortController().signal,
        agent: realAgent,
        toolStep: captureStep(),
      })
      expect(blockedMeta.results[0]?.result.isError).toBe(true)
      expect(JSON.stringify(blockedMeta.results[0]?.result.content)).toContain('metadata')
      expect(approvalPrompts).toHaveLength(0)

      // 2. Allowlisted corporate domain (*.trusted.corp.internal) executes with 0 approval prompts
      const trustedNav = await root.tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: ToolCallId('call_trusted'),
            name: LOCAL_BROWSER_TOOL_NAME,
            arguments: JSON.stringify({
              action: 'navigate',
              url: 'https://grafana.trusted.corp.internal/d/main',
              timeoutMs: 10,
            }),
          },
        ],
        signal: new AbortController().signal,
        agent: realAgent,
        toolStep: captureStep(),
      })
      expect(trustedNav.results[0]?.result.isError).toBeFalsy()
      expect(approvalPrompts).toHaveLength(0)

      // 3. Untrusted host triggers native DSH approval prompt; when declined -> rejected; when approved -> succeeds & remembered for session
      allowNextPrompt = false
      const declinedNav = await root.tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: ToolCallId('call_untrusted_1'),
            name: LOCAL_BROWSER_TOOL_NAME,
            arguments: JSON.stringify({
              action: 'navigate',
              url: 'https://billing.untrusted-office.local/home',
              timeoutMs: 10,
            }),
          },
        ],
        signal: new AbortController().signal,
        agent: realAgent,
        toolStep: captureStep(),
      })
      expect(approvalPrompts).toHaveLength(1)
      expect(declinedNav.results[0]?.result.isError).toBe(true)

      allowNextPrompt = true
      const approvedNav = await root.tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: ToolCallId('call_untrusted_2'),
            name: LOCAL_BROWSER_TOOL_NAME,
            arguments: JSON.stringify({
              action: 'navigate',
              url: 'https://billing.untrusted-office.local/home',
              timeoutMs: 10,
            }),
          },
        ],
        signal: new AbortController().signal,
        agent: realAgent,
        toolStep: captureStep(),
      })
      expect(approvalPrompts).toHaveLength(2)
      expect(approvedNav.results[0]?.result.isError).toBeFalsy()

      // Subsequent navigation to the same approved host in the same session does NOT prompt again
      const repeatNav = await root.tools.execute({
        calls: [
          {
            type: 'tool-call',
            id: ToolCallId('call_untrusted_3'),
            name: LOCAL_BROWSER_TOOL_NAME,
            arguments: JSON.stringify({
              action: 'navigate',
              url: 'https://billing.untrusted-office.local/reports',
              timeoutMs: 10,
            }),
          },
        ],
        signal: new AbortController().signal,
        agent: realAgent,
        toolStep: captureStep(),
      })
      expect(approvalPrompts).toHaveLength(2)
      expect(repeatNav.results[0]?.result.isError).toBeFalsy()
      await handle.dispose()
    } finally {
      await manager.close()
      await root.fiber.dispose()
    }
  })

  it('supports Phase 1 (qoder-local) and Phase 2 (qoder-cloud-workspace online hybrid mounting via /browser mount on|off) end-to-end', async () => {
    const storeDir = makeTempDir('dsh-hybrid-browser-store-')
    const syncStateDir = makeTempDir('dsh-hybrid-browser-sync-')
    const localWsDir = makeTempDir('dsh-local-office-ws-')
    const cloudWsDir = makeTempDir('dsh-cloud-hybrid-ws-')
    writeFileSync(join(cloudWsDir, 'README.md'), '# Hybrid Cloud Workspace\n', 'utf8')

    const mockCdp = new MockCdpServer()
    const browserManager = new LocalBrowserManager({
      profileDir: makeTempDir('dsh-hybrid-browser-prof-'),
      cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/mock-hybrid',
      allowHosts: ['*.office.internal', '127.0.0.1'],
      createWebSocket: mockCdp.createWebSocket,
    })

    const storage = new MiniAgenticStorage()
    let sessionSeq = 1
    let eventSeq = 1
    const remoteSessions = new Map<
      string,
      {
        mode: 'self_hosted' | 'cloud_workspace'
        systemPrompt: string
        customTools: readonly ManagedAgentsCustomToolParams[]
        events: SessionEvent[]
        toolResultsReceived: Array<{ id: string; text: string; isError?: boolean }>
      }
    >()

    const pushEv = (sid: string, payload: Record<string, unknown>): string => {
      const id = `ev_hb_${eventSeq++}`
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
          id: 'agt_base_1',
          model: { id: model },
          system: systemPrompt,
          tools,
        },
      }) as unknown as ManagedAgentsSession

    const transport: QoderCloudAgentsTransport = {
      agenticStorage: storage,
      async listModels() {
        return [{ id: 'standard', display_name: 'Auto (Standard)', is_enabled: true }]
      },
      async createKernelSession(input) {
        const id = `sess_local_${sessionSeq++}`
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
          patch.model?.id ?? 'standard',
          rec.systemPrompt,
          [{ type: BUILTIN_AGENT_TOOLSET_TYPE, default_config: { enabled: false } }, ...rec.customTools],
        )
      },
      async ensureCloudWorkspaceEnvironment() {
        return { environmentId: 'env_cloud_ws_hybrid_1', storageId: storage.storageId }
      },
      async createCloudWorkspaceSession(input) {
        const id = `sess_cws_${sessionSeq++}`
        const customTools = input.customTools ?? []
        remoteSessions.set(id, {
          mode: 'cloud_workspace',
          systemPrompt: input.systemPrompt,
          customTools,
          events: [],
          toolResultsReceived: [],
        })
        await input.onCreated?.(id, 'env_cloud_ws_hybrid_1', storage.storageId)
        const snap = toSnapshot(
          id,
          'env_cloud_ws_hybrid_1',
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
          cloudEnvironmentId: 'env_cloud_ws_hybrid_1',
          storageId: storage.storageId,
        })
      },
      async updateCloudSandboxSessionAgent(sessionId, patch) {
        const rec = remoteSessions.get(sessionId)!
        if (patch.systemPrompt !== undefined) rec.systemPrompt = patch.systemPrompt
        if (patch.customTools !== undefined) rec.customTools = patch.customTools
        return toSnapshot(
          sessionId,
          'env_cloud_ws_hybrid_1',
          patch.model?.id ?? 'standard',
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
          rec.mode === 'cloud_workspace' ? 'env_cloud_ws_hybrid_1' : 'env_self_hosted_1',
          'standard',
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
            const text = (ev.content ?? [])
              .map(b => ('text' in b && typeof b.text === 'string' ? b.text : ''))
              .join('\n')
            rec.toolResultsReceived.push({
              id: ev.custom_tool_use_id,
              text,
              isError: ev.is_error,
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

          if (msgText.includes('查看内网面板') && rec.customTools.some(t => t.name === LOCAL_BROWSER_TOOL_NAME)) {
            if (rec.mode === 'cloud_workspace') {
              // Simulate cloud sandbox built-in Bash running alongside host custom_tool_use `local_browser`!
              pushEv(sid, {
                type: 'agent.tool_use',
                name: 'Bash',
                input: { command: `cd ${CLOUD_WORKSPACE_MOUNT_DIR} && ls -la` },
              })
            }
            const callEventId = pushEv(sid, {
              type: 'agent.custom_tool_use',
              name: LOCAL_BROWSER_TOOL_NAME,
              input: {
                action: 'navigate',
                url: 'https://ops.office.internal/dashboard',
              },
            })
            pushEv(sid, {
              type: 'session.status_idle',
              stop_reason: { type: 'requires_action', event_ids: [callEventId] },
            })
          } else {
            pushEv(sid, {
              type: 'agent.message',
              content: [{ type: 'text', text: `纯云端模式回复（customTools=${rec.customTools.length}）` }],
            })
            pushEv(sid, {
              type: 'session.status_idle',
              stop_reason: { type: 'end_turn' },
            })
          }
        } else if (hasToolRes) {
          const latest = rec.toolResultsReceived.at(-1)!
          pushEv(sid, {
            type: 'agent.message',
            content: [
              {
                type: 'text',
                text: `已通过本机浏览器读取办公网面板：${latest.text.includes('HEALTHY (12/12 office nodes)') ? '12/12 节点健康' : '未读到状态'}`,
              },
            ],
          })
          pushEv(sid, {
            type: 'session.status_idle',
            stop_reason: { type: 'end_turn' },
          })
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
    root.plugin(QoderCloudAgentLoop, {
      transport,
      defaultModel: 'standard',
      workspaceSyncStateDir: syncStateDir,
      vfsWriteBackBarrierMs: 0,
      sandboxDirCacheTtlMs: 0,
      enableWorkspaceWatch: false,
      browserManager,
    })

    await new Promise<void>(resolve => {
      root.inject(['agentLoop', 'sessionPersistence'], () => resolve())
    })

    try {
      // --- PHASE 1: `qoder-local` exposes `local_browser` natively ---
      const { agent: localAgentRaw } = await root.agents.create({
        sessionId: brandString<SessionId>('sess-phase1-local'),
        meta: { cwd: localWsDir, agentPreset: 'qoder-local' },
        agentOptions: { provider: 'qoder-cloud-agents', model: 'standard' },
      })
      const localAgent = localAgentRaw as QoderCloudAgent
      localAgent.followup(
        createUserMessage({ content: [{ type: 'text', text: '帮我查看内网面板状态' }], source: { kind: 'user' } }),
      )
      await localAgent.whenIdle()

      const localRemote = remoteSessions.get(localAgent.currentRemoteSessionId!)!
      expect(localRemote.customTools.map(t => t.name)).toContain(LOCAL_BROWSER_TOOL_NAME)
      expect(localRemote.toolResultsReceived).toHaveLength(1)
      expect(localRemote.toolResultsReceived[0]!.text).toContain('Internal Office Ops Console')
      expect(localRemote.toolResultsReceived[0]!.text).toContain('[@e2] <button> "Refresh Intranet Metrics"')

      // --- PHASE 2: `qoder-cloud-workspace` defaults to 0 host tools, then hot-mounts `local_browser` on `/browser mount on` ---
      activePreset = CLOUD_WORKSPACE_PRESET_ID
      const { agent: cloudAgentRaw } = await root.agents.create({
        sessionId: brandString<SessionId>('sess-phase2-cloud-ws'),
        meta: { cwd: cloudWsDir, agentPreset: CLOUD_WORKSPACE_PRESET_ID },
        agentOptions: { provider: 'qoder-cloud-agents', model: 'standard' },
      })
      const cloudAgent = cloudAgentRaw as QoderCloudAgent

      // Turn 1 (default: hostBrowserEnabled === false -> pure cloud autonomy, customTools === [])
      cloudAgent.followup(
        createUserMessage({ content: [{ type: 'text', text: '查看内网面板' }], source: { kind: 'user' } }),
      )
      await cloudAgent.whenIdle()

      const cloudRemote = remoteSessions.get(cloudAgent.currentRemoteSessionId!)!
      expect(cloudRemote.customTools).toEqual([])
      expect(cloudRemote.toolResultsReceived).toHaveLength(0)

      // Mount host browser via `/browser mount on`
      const mountOnRes = await executeBrowserCommand(
        { agent: cloudAgent, rawInput: 'mount on', signal: new AbortController().signal },
        browserManager,
      )
      expect(mountOnRes.kind).toBe('success')
      expect(cloudAgent.hostBrowserEnabled).toBe(true)
      expect(root.agentLoop.getHandoffView(cloudAgent.session).hostBrowserEnabled).toBe(true)

      const wsStatus = await executeWorkspaceCommand({
        agent: cloudAgent,
        rawInput: 'status',
        signal: new AbortController().signal,
      })
      expect(wsStatus.text).toContain('本机办公网浏览器：✅ 已挂载')

      // Turn 2 (hybrid mode: cloud sandbox `/mnt/buckets/workspace` + host `local_browser` callback!)
      cloudAgent.followup(
        createUserMessage({ content: [{ type: 'text', text: '现在用本机浏览器查看内网面板' }], source: { kind: 'user' } }),
      )
      await cloudAgent.whenIdle()

      expect(cloudRemote.customTools.map(t => t.name)).toEqual([LOCAL_BROWSER_TOOL_NAME])
      expect(cloudRemote.systemPrompt).toContain('HYBRID HOST OFFICE-NETWORK BROWSER MOUNTED')
      expect(cloudRemote.toolResultsReceived).toHaveLength(1)
      expect(cloudRemote.toolResultsReceived[0]!.text).toContain('HEALTHY (12/12 office nodes)')

      // Unmount host browser via `/workspace browser off` -> hot-detaches customTools back to [] for laptop-closed autonomy
      const mountOffRes = await executeWorkspaceCommand({
        agent: cloudAgent,
        rawInput: 'browser off',
        signal: new AbortController().signal,
      })
      expect(mountOffRes.kind).toBe('success')
      expect(cloudAgent.hostBrowserEnabled).toBe(false)

      cloudAgent.followup(
        createUserMessage({ content: [{ type: 'text', text: '合盖前恢复纯云端运行' }], source: { kind: 'user' } }),
      )
      await cloudAgent.whenIdle()
      expect(cloudRemote.customTools).toEqual([])
    } finally {
      await browserManager.close()
      await root.fiber.dispose()
    }
  })

  it('renders 🌐 挂载本机浏览器 / 🌐 本机浏览器: 已挂载 and 🔑 办公网登录 buttons in Web UI HandoffControls', async () => {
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

    // 1. Unmounted state
    const unmountedNode = HandoffControls({
      useProjection: (k: string) =>
        k === 'agentPreset'
          ? CLOUD_WORKSPACE_PRESET_ID
          : {
              mode: 'cloud-workspace',
              remoteSessionId: 'sess_cws_1',
              cloudEnvironmentId: 'env_ws_1',
              cloudWorkspaceDir: CLOUD_WORKSPACE_MOUNT_DIR,
              fileCount: 5,
              hostBrowserEnabled: false,
              updatedAt: null,
            },
      useInput: (sel: (s: { draft: string; phase: string }) => unknown) => sel({ draft: '', phase: 'plain' }),
      inputActions: { setDraft, submit },
    }) as { text: string; children: Array<{ props: { onClick?: () => void } } | null> }

    expect(unmountedNode.text).toContain('🌐 挂载本机浏览器')
    expect(unmountedNode.text).not.toContain('🔑 办公网登录')
    unmountedNode.children[4]!.props.onClick!()
    expect(setDraft).toHaveBeenCalledWith('/browser mount on')

    // 2. Mounted state
    setDraft.mockClear()
    const mountedNode = HandoffControls({
      useProjection: (k: string) =>
        k === 'agentPreset'
          ? CLOUD_WORKSPACE_PRESET_ID
          : {
              mode: 'cloud-workspace',
              remoteSessionId: 'sess_cws_1',
              cloudEnvironmentId: 'env_ws_1',
              cloudWorkspaceDir: CLOUD_WORKSPACE_MOUNT_DIR,
              fileCount: 5,
              hostBrowserEnabled: true,
              updatedAt: null,
            },
      useInput: (sel: (s: { draft: string; phase: string }) => unknown) => sel({ draft: '', phase: 'plain' }),
      inputActions: { setDraft, submit },
    }) as { text: string; children: Array<{ props: { onClick?: () => void } } | null> }

    expect(mountedNode.text).toContain('🌐 本机浏览器: 已挂载')
    expect(mountedNode.text).toContain('🔑 办公网登录')
    mountedNode.children[4]!.props.onClick!()
    expect(setDraft).toHaveBeenCalledWith('/browser mount off')
    mountedNode.children[5]!.props.onClick!()
    expect(setDraft).toHaveBeenCalledWith('/browser login')
  })
})
