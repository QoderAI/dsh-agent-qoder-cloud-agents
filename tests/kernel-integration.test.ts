import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { load } from 'js-yaml'
import satisfies from 'semver/functions/satisfies.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import LlmRuntime, {
  createAssistantMessage,
  createUserMessage,
  lastAssistantStreamChunk,
  LlmAdapter,
  ToolCallId,
  type GenerateOptions,
  type ImageBlock,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPromptService from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolsService from '@deepseek-ai/dsh-tools'
import type {
  ManagedAgentsEventParamsUnion,
  ManagedAgentsSession,
  ManagedAgentsStreamSessionEventsUnion,
} from 'qoder-cloud-agents-sdk/managed'
import QoderCloudAgentLoop, {
  inspectRemoteSessionLineage,
  QODER_CLOUD_AGENTS_PROVIDER,
  type CreateKernelSessionInput,
  type QoderCloudAgentsTransport,
  type UpdateKernelSessionAgentInput,
} from '../src/index.ts'

class MockCloudTransport implements QoderCloudAgentsTransport {
  modelListCalls = 0
  sessionReads = 0
  readonly createdSessions: Array<{ id: string; input: CreateKernelSessionInput }> = []
  readonly updatedSessions: Array<{ id: string; patch: UpdateKernelSessionAgentInput }> = []
  readonly sentEvents: Array<{ id: string; events: readonly ManagedAgentsEventParamsUnion[] }> = []
  readonly cancelledSessionIds: string[] = []
  private readonly streamQueue: Array<ReadonlyArray<Record<string, unknown>>> = []
  private nextSessionSeq = 1

  enqueueStepEvents(events: ReadonlyArray<Record<string, unknown>>): void {
    this.streamQueue.push(events)
  }

  enqueueReply(id: string, text = id): void {
    this.enqueueStepEvents([
      { id, type: 'agent.message', content: [{ type: 'text', text }] },
      { id: 'idle_' + id, type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
    ])
  }

  enqueueTool(id: string, name: string): void {
    this.enqueueStepEvents([
      { id, type: 'agent.custom_tool_use', name, input: {} },
      { id: 'wait_' + id, type: 'session.status_idle', stop_reason: { type: 'requires_action', event_ids: [id] } },
    ])
  }

  async listModels() {
    this.modelListCalls++
    return [
      {
        id: 'claude-sonnet-4-5',
        display_name: 'Claude Sonnet 4.5',
        is_vl: true,
        created_at: '2026-01-01T00:00:00Z',
        max_input_tokens: 200_000,
        max_tokens: 16_384,
        allowed_fallback_models: [],
        efforts: ['low', 'medium', 'high'],
        default_effort: 'medium',
        capabilities: {} as never,
      },
    ]
  }

  async createKernelSession(input: CreateKernelSessionInput): Promise<ManagedAgentsSession> {
    const id = `sess_cloud_${this.nextSessionSeq++}`
    this.createdSessions.push({ id, input })
    await input.onCreated?.(id)
    return { id, status: 'running' } as unknown as ManagedAgentsSession
  }

  async updateKernelSessionAgent(
    sessionId: string,
    patch: UpdateKernelSessionAgentInput,
  ): Promise<ManagedAgentsSession> {
    this.updatedSessions.push({ id: sessionId, patch })
    return { id: sessionId, status: 'idle' } as unknown as ManagedAgentsSession
  }

  async retrieveSession(sessionId: string): Promise<ManagedAgentsSession> {
    this.sessionReads++
    return { id: sessionId, status: 'idle' } as unknown as ManagedAgentsSession
  }

  async sendEvents(sessionId: string, events: readonly ManagedAgentsEventParamsUnion[]): Promise<void> {
    this.sentEvents.push({ id: sessionId, events })
  }

  async cancelSession(sessionId: string): Promise<void> {
    this.cancelledSessionIds.push(sessionId)
  }

  async *streamSessionEvents(
    _sessionId: string,
    _lastEventId: string | undefined,
    _signal: AbortSignal,
  ): AsyncGenerator<ManagedAgentsStreamSessionEventsUnion & { id?: string }> {
    this.sessionReads++
    const next = this.streamQueue.shift() ?? []
    for (const ev of next) {
      yield ev as unknown as ManagedAgentsStreamSessionEventsUnion & { id?: string }
    }
  }
}

const deepSeekRoute = { provider: 'deepseek-official', model: 'deepseek-flash' }
const accountRoute = { provider: 'deepseek-account', model: 'deepseek-flash' }
const thirdPartyRoute = { provider: 'custom-provider', model: 'custom-chat' }
const qoderRoute = { provider: QODER_CLOUD_AGENTS_PROVIDER, model: 'claude-sonnet-4-5' }

function userInput(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

/** Model the attachment store after Web admission. The session only owns references. */
function provideImages(ctx: Context) {
  type Version = Awaited<ReturnType<Context['attachments']['readImageRequest']>>
  const images = new Map<string, Buffer>()
  const workspace = '/private/test-workspace'
  ctx.provide('fs', { processPathFromHostPath: (path: string) => path })
  ctx.provide('attachments', {
    imageHostPath: ref => `${workspace}/${ref.name}`,
    async readImageRequest(ref, _target, signal) {
      signal?.throwIfAborted()
      const data = images.get(ref.attachmentId)
      if (!data) throw new Error('Unknown image reference')
      return {
        attachment: ref, data, mediaType: ref.mediaType, bytes: data.length, width: 1, height: 1,
        variantId: brandString<Version['variantId']>(String(ref.attachmentId)), depth: 'uchar', space: 'srgb', hasAlpha: false,
      }
    },
  } satisfies Pick<Context['attachments'], 'imageHostPath' | 'readImageRequest'>)
  function image(name: string, mediaType: ImageBlock['attachment']['mediaType'], base64: string) {
    const data = Buffer.from(base64, 'base64')
    const digest = createHash('sha256').update(data).digest('hex')
    const attachment: ImageBlock['attachment'] = {
      attachmentId: brandString<ImageBlock['attachment']['attachmentId']>(`sha256:${digest}`),
      name, mediaType, bytes: data.length, width: 1, height: 1,
    }
    images.set(attachment.attachmentId, data)
    return {
      block: { type: 'image', attachment } satisfies ImageBlock,
      wire: [
        { type: 'text', text: expect.stringContaining(name) },
        { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64 } },
      ],
    }
  }
  return {
    workspace,
    png: image('a.png', 'image/png', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='),
    gif: image('b.gif', 'image/gif', 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='),
  }
}

class MockNativeAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly mode: 'text' | 'tool' | 'auth' = 'text') { super() }

  override async listModels(provider: string) {
    if (provider === thirdPartyRoute.provider) {
      return [{ provider, id: thirdPartyRoute.model, name: 'Custom Chat' }]
    }
    return [{ provider, id: deepSeekRoute.model, name: 'DeepSeek Flash' }]
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (this.mode === 'auth') {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'Missing DeepSeek credentials' } } }
      return
    }
    if (this.mode === 'tool' && this.requests.length === 1) {
      const id = ToolCallId('native-lookup')
      const name = 'lookup'
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: '{}' }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: '{}' } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = `Native reply ${this.requests.length}`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 14, outputTokens: 4, cacheReadTokens: 8, totalTokens: 26 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function expectNoCloudCalls(transport: MockCloudTransport) {
  expect(transport.modelListCalls).toBe(0)
  expect(transport.sessionReads).toBe(0)
  expect(transport.createdSessions).toEqual([])
  expect(transport.updatedSessions).toEqual([])
  expect(transport.sentEvents).toEqual([])
  expect(transport.cancelledSessionIds).toEqual([])
}

function sessionCredits(ctx: Context, session: Session) {
  return ctx.sessionProjections.getProjections(session).values.qoderCloudAgentsCredits
}

async function createTestHarness(
  transport: MockCloudTransport,
  sessionsRoot: string,
  agents: QoderCloudAgentLoop['config']['agents'] = [],
) {
  const ctx = new Context()
  ctx.plugin(JsonlPersistence, { root: sessionsRoot })
  ctx.plugin(PersistedSessionDataService)
  ctx.plugin(SessionStore)
  ctx.plugin(SessionProjectionRegistry)
  ctx.plugin(LlmRuntime)
  ctx.plugin(SystemPromptService, { personaPrefix: 'Base persona ({{provider}}/{{model}}).' })
  ctx.plugin(ToolsService)
  ctx.plugin(NativeToolRegistry)
  ctx.plugin(AgentRegistry)
  ctx.plugin(QoderCloudAgentLoop, {
    defaultModel: 'claude-sonnet-4-5',
    transport,
    agents,
  })
  await new Promise<void>(resolve => {
    ctx.inject(['agentLoop', 'sessionPersistence'], () => {
      resolve()
    })
  })
  return ctx
}

describe('QoderCloudAgentLoop full Cordis integration', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  async function createRoutingHarness(mode: 'text' | 'tool' | 'auth' = 'text') {
    const root = mkdtempSync(join(tmpdir(), 'dsh-presets-'))
    tempDirs.push(root)
    const transport = new MockCloudTransport()
    const ctx = await createTestHarness(transport, root)
    const native = new MockNativeAdapter(mode)
    ctx.llm.registerAdapter([deepSeekRoute.provider, accountRoute.provider, thirdPartyRoute.provider], native)
    return { ctx, transport, native }
  }

  it.each(['chat', 'standard', 'ptc', 'minimal', 'cordis'])(
    'streams the stock %s preset through DeepSeek even with a saved Qoder default',
    async agentPreset => {
      const { ctx, transport, native } = await createRoutingHarness()
      try {
        const handle = await ctx.agents.create({
          sessionId: brandString<SessionId>(`stock-${agentPreset}`),
          meta: { agentPreset },
          agentOptions: qoderRoute,
        })
        expect(handle.agent.model.current()).toMatchObject(deepSeekRoute)
        expect(() => handle.agent.model.select(qoderRoute)).toThrow()
        handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } }))
        await handle.agent.whenIdle()
        expect(native.requests).toMatchObject([{ ...deepSeekRoute, sessionId: handle.agent.id }])
        expect(handle.agent.session.requestHeader()?.config).toMatchObject(deepSeekRoute)
        expect(handle.agent.session.deriveMessages().at(-1)).toMatchObject({
          role: 'assistant', source: deepSeekRoute, content: [{ type: 'text', text: 'Native reply 1' }],
        })
        const reply = handle.agent.session.snapshotEvents().find(e => e.type === 'assistant/message')
        expect(reply?.data.usage).toEqual({ inputTokens: 14, outputTokens: 4, cacheReadTokens: 8, totalTokens: 26 })
        expect(sessionCredits(ctx, handle.agent.session)).toBeNull()
        expectNoCloudCalls(transport)
        await handle.dispose()
      } finally {
        await ctx.fiber.dispose()
      }
    },
  )

  it.each([
    { saved: qoderRoute, expected: deepSeekRoute },
    { saved: accountRoute, expected: accountRoute },
    { saved: thirdPartyRoute, expected: thirdPartyRoute },
  ])('resumes stock Chat with a persisted $saved.provider selection on $expected.provider', async ({ saved, expected }) => {
    const { ctx, transport, native } = await createRoutingHarness()
    try {
      const sessionId = brandString<SessionId>('native-resume')
      const initial = await ctx.agents.create({ sessionId, meta: { agentPreset: 'chat' } })
      // Replay a selection written before the preset-specific model guard existed.
      initial.agent.session.append('model/selection', saved)
      await initial.dispose()
      const resumed = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: qoderRoute })
      expect(resumed.agent.model.current()).toMatchObject(expected)
      resumed.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Continue' }], source: { kind: 'user' } }))
      await resumed.agent.whenIdle()
      expect(native.requests).toMatchObject([expected])
      expect(resumed.agent.session.requestHeader()?.config).toMatchObject(expected)
      expectNoCloudCalls(transport)
      await resumed.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['resume', 'stale selection', 'cold fork', 'mount failure'])(
    'keeps unmarked native history off the default Qoder route on %s',
    async scenario => {
      const { ctx, transport, native } = await createRoutingHarness()
      try {
        const sessionId = brandString<SessionId>('unmarked-native')
        const original = await ctx.agents.create({ sessionId, agentOptions: thirdPartyRoute })
        const { agent } = original
        agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Native history' }], source: { kind: 'user' } }))
        await agent.whenIdle()
        expect(native.requests).toMatchObject([thirdPartyRoute])
        if (scenario === 'stale selection') agent.session.append('model/selection', qoderRoute)
        const cut = agent.session.snapshotEvents().find(event => event.type === 'turn/end')!
        const child = scenario === 'cold fork'
          ? await agent.session.readonlyView().fork(brandString<SessionId>('unmarked-child'), {
            at: cut.seq, meta: { agentPreset: 'qoder-local' },
          })
          : undefined
        await original.dispose()

        let mounted = 'qoder-local'
        ctx.provide('agentPresets', {
          composedPreset: () => mounted,
          presetForSession: (session: Session) => session.header.agentPreset ?? null,
          async mount(_ctx: Context, id: string) {
            if (scenario === 'mount failure') throw new Error('Missing standard preset')
            mounted = id
          },
        })
        const open = child
          ? ctx.agents.createFromData(child, { mode: 'create', agentOptions: qoderRoute })
          : ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: qoderRoute })
        if (scenario === 'mount failure') {
          await expect(open).rejects.toThrow('Missing standard preset')
          expectNoCloudCalls(transport)
          return
        }
        const restored = await open
        expect(mounted).toBe('standard')
        expect(restored.agent.model.current()).toEqual(thirdPartyRoute)
        const session = restored.agent.session
        expect(inspectRemoteSessionLineage(session, session.deriveMessages()).inheritedTranscriptPreamble).toBeUndefined()
        if (child) {
          const mixed = [...session.deriveMessages(), createAssistantMessage({
            content: [{ type: 'text', text: 'Cloud reply' }],
            source: { ...qoderRoute, replayState: { response: { dshSessionId: sessionId, remoteSessionId: 'parent' } } },
          })]
          expect(inspectRemoteSessionLineage(session, mixed).inheritedTranscriptPreamble).toBeUndefined()
        }
        restored.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Continue' }], source: { kind: 'user' } }))
        await restored.agent.whenIdle()
        expect(native.requests).toMatchObject([thirdPartyRoute, thirdPartyRoute])
        expect(JSON.stringify(native.requests[1]!.messages)).toContain('Native history')
        expectNoCloudCalls(transport)
        await restored.dispose()
      } finally {
        await ctx.fiber.dispose()
      }
    },
  )

  it.each(['sessionId', 'resumeSessionId'])('restores configured %s despite a stale Qoder selection', async key => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-configured-'))
    tempDirs.push(root)
    const transport = new MockCloudTransport()
    const sessionId = brandString<SessionId>('configured-native')
    const seed = await createTestHarness(transport, root)
    try {
      seed.llm.registerAdapter([thirdPartyRoute.provider], new MockNativeAdapter())
      const original = await seed.agents.create({ sessionId, agentOptions: thirdPartyRoute })
      original.agent.followup(userInput('Native history'))
      await original.agent.whenIdle()
      original.agent.session.append('model/selection', qoderRoute)
      await original.dispose()
    } finally {
      await seed.fiber.dispose()
    }

    const configured = key === 'sessionId' ? { sessionId, ...accountRoute } : { resumeSessionId: sessionId }
    const ctx = await createTestHarness(transport, root, [{ id: 'native', ...configured }])
    try {
      const expected = key === 'sessionId' ? accountRoute : thirdPartyRoute
      await expect.poll(() => ctx.agents.get(sessionId)?.model.current()).toEqual(expected)
      expectNoCloudCalls(transport)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['setup', 'commit'])('keeps a native model selected during %s over legacy history', async phase => {
    const { ctx, transport, native } = await createRoutingHarness()
    try {
      const sessionId = brandString<SessionId>('native-setup')
      const original = await ctx.agents.create({ sessionId, agentOptions: thirdPartyRoute })
      original.agent.followup(userInput('Native history'))
      await original.agent.whenIdle()
      original.agent.session.append('model/selection', qoderRoute)
      await original.dispose()

      let mounted: string | undefined
      ctx.provide('agentPresets', {
        composedPreset: () => mounted,
        presetForSession: () => null,
        async mount(_ctx: Context, id: string) { mounted = id },
      })
      const resumed = await ctx.agents.resume({
        resumeSessionId: sessionId,
        setup(_ctx, agent) {
          mounted = 'qoder-local'
          const select = () => agent.model.select(accountRoute)
          if (phase === 'commit') return { commit: select }
          select()
        },
      })
      expect(mounted).toBe('standard')
      expect(resumed.agent.model.current()).toEqual(accountRoute)
      expect(resumed.agent.session.snapshotEvents().findLast(e => e.type === 'model/selection')?.data).toEqual(accountRoute)
      resumed.agent.followup(userInput('Continue'))
      await resumed.agent.whenIdle()
      expect(native.requests).toMatchObject([thirdPartyRoute, accountRoute])
      expectNoCloudCalls(transport)
      await resumed.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects a native setup selection on a recorded Qoder preset even with stale native history', async () => {
    const { ctx, transport } = await createRoutingHarness()
    try {
      const sessionId = brandString<SessionId>('explicit-qoder')
      const original = await ctx.agents.create({ sessionId, meta: { agentPreset: 'qoder-chat' } })
      original.agent.session.append('model/selection', thirdPartyRoute)
      await original.dispose()
      await expect(ctx.agents.resume({
        resumeSessionId: sessionId,
        setup: (_ctx, agent) => agent.model.select(deepSeekRoute),
      })).rejects.toThrow(/unavailable in preset "qoder-chat"/)
      expect(ctx.agents.get(sessionId)).toBeUndefined()
      expectNoCloudCalls(transport)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['pending', 'last used'])('prefers the %s third-party model to a changed provider default on resume', async state => {
    const { ctx, transport, native } = await createRoutingHarness()
    try {
      const sessionId = brandString<SessionId>('provider-only')
      const agentOptions = { provider: thirdPartyRoute.provider }
      let saved = thirdPartyRoute
      ctx.provide('agentDefaultModel', { currentSelection: () => saved })
      const initial = await ctx.agents.create({ sessionId, meta: { agentPreset: 'chat' }, agentOptions })
      expect(initial.agent.model.current()).toEqual(thirdPartyRoute)
      if (state === 'last used') {
        initial.agent.followup(userInput('Hi'))
        await initial.agent.whenIdle()
        expect(native.requests).toMatchObject([thirdPartyRoute])
      }
      await initial.dispose()

      saved = { ...thirdPartyRoute, model: 'another-model' }
      const resumed = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions })
      expect(resumed.agent.options).toMatchObject(thirdPartyRoute)
      expect(resumed.agent.model.current()).toEqual(thirdPartyRoute)
      expect(resumed.agent.session.snapshotEvents().filter(event => event.type === 'model/selection')).toHaveLength(1)
      expectNoCloudCalls(transport)
      await resumed.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each([null, deepSeekRoute])('requires a third-party model without a matching default (%j)', async saved => {
    const { ctx, transport, native } = await createRoutingHarness()
    try {
      if (saved) ctx.provide('agentDefaultModel', { currentSelection: () => saved })
      const sessionId = brandString<SessionId>('missing-custom-model')
      await expect(ctx.agents.create({
        sessionId, meta: { agentPreset: 'chat' }, agentOptions: { provider: thirdPartyRoute.provider },
      })).rejects.toThrow(/model.*custom-provider/)
      expect(ctx.agents.get(sessionId)).toBeUndefined()
      expect(ctx.sessions.get(sessionId)).toBeUndefined()
      expect(native.requests).toEqual([])
      expectNoCloudCalls(transport)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('uses configured providers in stock presets and keeps choices separate across blank-session switches', async () => {
    const { ctx, transport, native } = await createRoutingHarness()
    try {
      let preset = 'qoder-local'
      ctx.provide('agentPresets', { composedPreset: () => preset })
      ctx.provide('agentDefaultModel', { currentSelection: () => thirdPartyRoute })
      const handle = await ctx.agents.create({
        sessionId: brandString<SessionId>('custom-provider'),
        meta: { agentPreset: preset },
        agentOptions: thirdPartyRoute,
      })
      const { agent } = handle
      async function switchPreset(next: string) {
        preset = next
        agent.session.append('agent-preset/selected', { agentPreset: next })
        await Promise.resolve()
      }

      expect(agent.model.current()).toMatchObject(qoderRoute)
      await switchPreset('chat')
      expect(agent.model.current()).toMatchObject(thirdPartyRoute)
      agent.model.select(accountRoute)
      await switchPreset('qoder-chat')
      expect(agent.model.current()).toMatchObject(qoderRoute)
      await switchPreset('standard')
      expect(agent.model.current()).toMatchObject(accountRoute)

      const [model] = await ctx.llm.listModels(thirdPartyRoute.provider)
      agent.model.select({ provider: model!.provider, model: model!.id })
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } }))
      await agent.whenIdle()
      expect(native.requests).toMatchObject([thirdPartyRoute])
      expect(agent.session.requestHeader()?.config).toMatchObject(thirdPartyRoute)
      expectNoCloudCalls(transport)
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['standard', 'qoder-chat'])('stops when a blank-session switch to %s races the first request', async next => {
    const { ctx, transport, native } = await createRoutingHarness()
    try {
      let preset = 'qoder-local'
      ctx.provide('agentPresets', { composedPreset: () => preset })
      // Selection passed the host's blank-session check, but its async mount finishes during preparation.
      ctx.on('agent/request', async ({ agent }, proceed) => {
        const config = await proceed()
        preset = next
        agent.session.append('agent-preset/selected', { agentPreset: preset })
        return config
      })
      const { agent, dispose } = await ctx.agents.create({
        sessionId: brandString<SessionId>('switch-first-request'), meta: { agentPreset: preset },
      })
      transport.enqueueReply('unexpected')
      agent.followup(userInput('First message'))
      await agent.whenIdle()
      expect(agent.session.snapshotEvents().find(e => e.type === 'turn/end')?.data.reason).toMatchObject({
        kind: 'error', error: { message: expect.stringMatching(/preset changed/i) },
      })
      expect(native.requests).toEqual([])
      expectNoCloudCalls(transport)
      await dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('closes a subscription without sending input if the preset changes during the handshake', async () => {
    const { ctx, transport, native } = await createRoutingHarness()
    try {
      let preset = 'qoder-local'
      ctx.provide('agentPresets', { composedPreset: () => preset })
      let closed = false
      const client: QoderCloudAgentsTransport = transport
      client.openSessionEventStream = async (id, cursor, signal) => {
        preset = 'standard'
        return Object.assign(transport.streamSessionEvents(id, cursor, signal), {
          async close() { closed = true },
        })
      }
      const { agent, dispose } = await ctx.agents.create({
        sessionId: brandString<SessionId>('switch-handshake'), meta: { agentPreset: preset },
      })
      transport.enqueueReply('unexpected')
      agent.followup(userInput('First message'))
      await agent.whenIdle()
      expect(closed).toBe(true)
      expect(transport.sentEvents).toEqual([])
      expect(native.requests).toEqual([])
      await dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['before execution', 'during execution'])('keeps cloud tool results on the original preset after a switch %s', async timing => {
    const { ctx, native, transport } = await createRoutingHarness()
    try {
      let preset = 'qoder-local'
      ctx.provide('agentPresets', { composedPreset: () => preset })
      let calls = 0
      ctx.tools.register({
        name: 'lookup', description: 'Look up a value', parameters: { type: 'object', properties: {} },
        output: {
          schema: { type: 'object', properties: {}, additionalProperties: false },
          render: () => [{ type: 'text', text: 'Local result' }],
        },
        async execute() { calls++; preset = 'standard'; return {} },
      })
      const stop = ctx.on('agent/assistant-stream', ({ frame }) => {
        if (timing === 'before execution' && frame.type === 'end') preset = 'qoder-chat'
      })
      // Bound the test even if the driver regresses to repeatedly calling the native adapter.
      ctx.on('agent/request', async ({ step }, proceed) => {
        if (step > 2) throw new Error('Too many steps')
        return proceed()
      })
      const sessionId = brandString<SessionId>('switch-tool')
      const first = await ctx.agents.create({ sessionId, meta: { agentPreset: preset } })
      transport.enqueueTool('lookup_1', 'lookup')
      first.agent.followup(userInput('Start'))
      await first.agent.whenIdle()
      stop()
      expect(first.agent.session.snapshotEvents().find(e => e.type === 'turn/end')?.data.reason).toMatchObject({
        kind: 'error', error: { message: expect.stringMatching(/preset changed/i) },
      })
      expect(calls).toBe(timing === 'before execution' ? 0 : 1)
      expect(native.requests).toEqual([])
      expect(transport.sentEvents).toHaveLength(1)
      await first.dispose()

      const resumed = await ctx.agents.resume({ resumeSessionId: sessionId })
      resumed.agent.followup(userInput('Continue'))
      await resumed.agent.whenIdle()
      expect(resumed.agent.session.snapshotEvents().findLast(e => e.type === 'turn/end')?.data.reason).toMatchObject({
        kind: 'error', error: { message: expect.stringMatching(/pending.*tool results/i) },
      })
      expect(native.requests).toEqual([])
      expect(transport.sentEvents).toHaveLength(1)
      await resumed.dispose()

      // Restoring the original policy must deliver once without rerunning the local tool.
      preset = 'qoder-local'
      const restored = await ctx.agents.resume({ resumeSessionId: sessionId })
      transport.enqueueReply('recovered')
      transport.enqueueReply('continued')
      restored.agent.followup(userInput('Continue'))
      await restored.agent.whenIdle()
      expect(transport.sentEvents.map(batch => batch.events[0]?.type)).toEqual([
        'user.message', 'user.custom_tool_result', 'user.message',
      ])
      expect(transport.sentEvents[1]?.events[0]).toMatchObject({
        custom_tool_use_id: 'lookup_1', is_error: timing === 'before execution',
      })
      expect(calls).toBe(timing === 'before execution' ? 0 : 1)
      await restored.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports a missing stock provider without using the available Qoder adapter', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-no-native-'))
    tempDirs.push(root)
    const transport = new MockCloudTransport()
    const ctx = await createTestHarness(transport, root)
    try {
      const handle = await ctx.agents.create({
        sessionId: brandString<SessionId>('missing-provider'), meta: { agentPreset: 'chat' },
      })
      expect(handle.agent.model.current()).toMatchObject(deepSeekRoute)
      handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } }))
      await handle.agent.whenIdle()
      expect(handle.agent.session.snapshotEvents().find(event => event.type === 'turn/end')?.data).toMatchObject({
        reason: { kind: 'error', error: { code: 'NO_ADAPTER' } },
      })
      expectNoCloudCalls(transport)
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('switches a blank workspace to native Chat and retains local tool results and prior turns', async () => {
    const { ctx, transport, native } = await createRoutingHarness('tool')
    try {
      let preset = 'qoder-local'
      ctx.provide('agentPresets', { composedPreset: () => preset })
      let executions = 0
      ctx.tools.register({
        name: 'lookup', description: 'Look up a value', parameters: { type: 'object', properties: {} },
        output: {
          schema: { type: 'object', properties: {}, additionalProperties: false },
          render: () => [{ type: 'text', text: 'Lookup result' }],
        },
        async execute() { executions++; return {} },
      })
      const handle = await ctx.agents.create({
        sessionId: brandString<SessionId>('native-chat'),
        meta: { agentPreset: preset },
      })
      expect(handle.agent.model.current()?.provider).toBe(QODER_CLOUD_AGENTS_PROVIDER)
      preset = 'chat'
      handle.agent.session.append('agent-preset/selected', { agentPreset: preset })
      await Promise.resolve()
      const selection = handle.agent.session.snapshotEvents().findLast(event => event.type === 'model/selection')
      expect(selection?.data).toMatchObject(deepSeekRoute)
      for (const text of ['Look this up', 'Explain the answer']) {
        handle.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        await handle.agent.whenIdle()
      }
      expect(native.requests).toHaveLength(3)
      for (const request of native.requests) expect(request).toMatchObject(deepSeekRoute)
      expect(executions).toBe(1)
      expect(native.requests[0]!.tools).toMatchObject([{ name: 'lookup' }])
      expect(native.requests[1]!.messages.at(-1)).toMatchObject({
        role: 'tool', toolCallId: 'native-lookup', content: [{ text: 'Lookup result' }],
      })
      expect(native.requests[2]!.messages).toMatchObject([
        { role: 'system', content: expect.arrayContaining([
          { type: 'text', text: 'Base persona (deepseek-official/deepseek-flash).' },
        ]) },
        { role: 'user', content: [{ text: 'Look this up' }] },
        { role: 'assistant', content: [{ type: 'tool-call', name: 'lookup', id: 'native-lookup' }] },
        { role: 'tool', toolCallId: 'native-lookup', content: [{ text: 'Lookup result' }] },
        { role: 'assistant', content: [{ text: 'Native reply 2' }] },
        { role: 'user', content: [{ text: 'Explain the answer' }] },
      ])
      expectNoCloudCalls(transport)
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reports missing DeepSeek credentials without falling back to Qoder', async () => {
    const { ctx, transport, native } = await createRoutingHarness('auth')
    try {
      const handle = await ctx.agents.create({
        sessionId: brandString<SessionId>('native-auth'), meta: { agentPreset: 'chat' },
      })
      handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } }))
      await handle.agent.whenIdle()
      expect(native.requests).toHaveLength(1)
      expect(handle.agent.session.snapshotEvents().find(event => event.type === 'turn/end')?.data).toMatchObject({
        reason: { kind: 'error', error: { code: 'AUTH', message: 'Missing DeepSeek credentials' } },
      })
      expectNoCloudCalls(transport)
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['qoder-local', 'qoder-chat'])('keeps %s on Qoder even with a saved DeepSeek default', async agentPreset => {
    const { ctx, transport, native } = await createRoutingHarness()
    try {
      const handle = await ctx.agents.create({
        sessionId: brandString<SessionId>(`default-${agentPreset}`), meta: { agentPreset }, agentOptions: deepSeekRoute,
      })
      expect(() => handle.agent.model.select(deepSeekRoute)).toThrow()
      expect(() => handle.agent.model.select(thirdPartyRoute)).toThrow()
      transport.enqueueStepEvents([
        { id: 'reply', type: 'agent.message', content: [{ type: 'text', text: 'Qoder reply' }] },
        { id: 'idle', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ])
      handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } }))
      await handle.agent.whenIdle()
      expect(native.requests).toEqual([])
      expect(handle.agent.session.requestHeader()?.config).toMatchObject(qoderRoute)
      expect(transport.createdSessions).toHaveLength(1)
      expect(Boolean(transport.createdSessions[0]!.input.webOnly)).toBe(agentPreset === 'qoder-chat')
      expect(transport.sentEvents).toHaveLength(1)
      expect(sessionCredits(ctx, handle.agent.session)).toBeNull()
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['qoder-local', 'qoder-chat'])('sends interleaved images and image-only prompts in %s', async agentPreset => {
    const { ctx, transport } = await createRoutingHarness()
    try {
      const { workspace, png, gif } = provideImages(ctx)
      ctx.systemPrompt.context({ name: 'workspace', order: 1, text: workspace, required: true })
      const handle = await ctx.agents.create({
        sessionId: brandString<SessionId>(`images-${agentPreset}`), meta: { agentPreset, cwd: workspace },
      })
      const model = await ctx.llm.resolveModelInfo(qoderRoute.provider, qoderRoute.model)
      expect(model.inputModalities).toContain('image')
      const first = { type: 'text', text: 'First:' } as const
      const second = { type: 'text', text: 'Second:' } as const
      transport.enqueueReply('compared')
      handle.agent.followup(createUserMessage({
        content: [first, png.block, second, gif.block], source: { kind: 'user' },
      }))
      await handle.agent.whenIdle()
      transport.enqueueReply('described')
      handle.agent.followup(createUserMessage({ content: [gif.block], source: { kind: 'user' } }))
      await handle.agent.whenIdle()

      expect(transport.sentEvents.map(batch => batch.events[0])).toEqual([
        { type: 'user.message', content: [first, ...png.wire, second, ...gif.wire] },
        { type: 'user.message', content: gif.wire },
      ])
      if (agentPreset === 'qoder-chat') {
        expect(transport.createdSessions[0]?.input).toMatchObject({ webOnly: true, customTools: [] })
        expect(JSON.stringify([transport.createdSessions, transport.sentEvents])).not.toContain(workspace)
      } else {
        expect(JSON.stringify(transport.sentEvents)).toContain(`${workspace}/a.png`)
      }
      const history = JSON.stringify(handle.agent.session.snapshotEvents())
      expect(history).toContain(png.block.attachment.attachmentId)
      expect(history).not.toContain('iVBORw0KGgo')
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('executes local dsh tools via custom_tool loop, hot-updates on plugin changes, and resumes persisted sessions', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-qoder-kernel-'))
    tempDirs.push(tempRoot)
    const transport = new MockCloudTransport()
    const ctx = await createTestHarness(transport, tempRoot)

    try {
      const executedLocalArgs: unknown[] = []
      ctx.tools.register({
        name: 'local_echo',
        description: 'Echoes workspace text locally',
        parameters: {
          type: 'object',
          properties: { message: { type: 'string' } },
          required: ['message'],
        },
        output: {
          schema: {
            type: 'object',
            properties: { echoed: { type: 'string' } },
            required: ['echoed'],
            additionalProperties: false,
          },
          render: (_args, value) => [
            { type: 'text', text: `LOCAL_RESULT:${(value as { echoed: string }).echoed}` },
          ],
        },
        async execute(args) {
          executedLocalArgs.push(args)
          return { echoed: (args as { message: string }).message.toUpperCase() }
        },
      })

      // Verify model catalog registration on `ctx.llm`
      const models = await ctx.llm.listModels(QODER_CLOUD_AGENTS_PROVIDER)
      expect(models.map(m => m.id)).toContain('claude-sonnet-4-5')

      const sessionId = brandString<SessionId>('session-local-1')
      const handle = await ctx.agents.create({ sessionId, meta: { cwd: tempRoot } })

      // Turn 1: Step 1 requests local_echo -> Step 2 finishes with assistant text
      transport.enqueueStepEvents([
        {
          id: 'evt_custom_1',
          type: 'agent.custom_tool_use',
          name: 'local_echo',
          input: { message: 'hello local fs' },
        },
        { id: 'span_1', type: 'span.model_request_end', model_usage: { credits: 0.35 } },
        { id: 'usage_1', type: 'session.usage', total_credits: 0.35 },
        {
          id: 'evt_idle_1',
          type: 'session.status_idle',
          stop_reason: { type: 'requires_action', event_ids: ['evt_custom_1'] },
        },
      ])
      transport.enqueueStepEvents([
        {
          id: 'evt_msg_2',
          type: 'agent.message',
          content: [{ type: 'text', text: 'Completed using local tool.' }],
        },
        { id: 'span_2', type: 'span.model_request_end', model_usage: { credits: 0.06 } },
        { id: 'usage_2', type: 'session.usage', total_credits: 0.42 },
        {
          id: 'evt_idle_2',
          type: 'session.status_idle',
          stop_reason: { type: 'end_turn' },
        },
      ])

      handle.agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'Run local echo please' }],
          source: { kind: 'user' },
        }),
      )
      await handle.agent.whenIdle()

      // The cumulative snapshot may differ from the sum of truncated per-call charges.
      expect(sessionCredits(ctx, handle.agent.session)).toBe(0.42)
      const replies = handle.agent.session.snapshotEvents().filter(e => e.type === 'assistant/message')
      expect(replies).toHaveLength(2)
      for (const { data } of replies) {
        expect(data.usage).toBeUndefined()
        expect(lastAssistantStreamChunk(data.stream, 'usage')).toBeUndefined()
      }
      expect(executedLocalArgs).toEqual([{ message: 'hello local fs' }])
      expect(transport.createdSessions).toHaveLength(1)
      expect(transport.createdSessions[0]!.input.customTools.map(t => t.name)).toContain('local_echo')
      expect(transport.updatedSessions).toHaveLength(0)
      expect(transport.sentEvents).toHaveLength(2)
      expect(transport.sentEvents[0]!.events[0]).toMatchObject({
        type: 'user.message',
        content: [{ type: 'text', text: 'Run local echo please' }],
      })
      expect(transport.sentEvents[1]!.events[0]).toEqual({
        type: 'user.custom_tool_result',
        custom_tool_use_id: 'evt_custom_1',
        content: [{ type: 'text', text: 'LOCAL_RESULT:HELLO LOCAL FS' }],
        is_error: false,
      })

      // Hot-plug a second dsh tool + dynamic system prompt section (simulating Plan mode / plugin install)
      const disposeExtraTool = ctx.tools.register({
        name: 'extra_check',
        description: 'Newly hot-plugged tool',
        parameters: { type: 'object', properties: {} },
        output: {
          schema: { type: 'object', properties: {}, additionalProperties: false },
          render: () => [{ type: 'text', text: 'ok' }],
        },
        async execute() {
          return {}
        },
      })
      const disposeExtraPrompt = ctx.systemPrompt.section({
        name: 'dynamic-plan-section',
        order: 50,
        text: 'PLAN MODE ACTIVE.',
      })

      transport.enqueueStepEvents([
        {
          id: 'evt_msg_3',
          type: 'agent.message',
          content: [{ type: 'text', text: 'Acknowledged hot-plugged tool and plan prompt.' }],
        },
        {
          id: 'evt_idle_3',
          type: 'session.status_idle',
          stop_reason: { type: 'end_turn' },
        },
      ])

      handle.agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'Next turn after hot-plug' }],
          source: { kind: 'user' },
        }),
      )
      await handle.agent.whenIdle()

      expect(transport.updatedSessions).toHaveLength(1)
      expect(transport.updatedSessions[0]!.patch.systemPrompt).toContain('PLAN MODE ACTIVE.')
      expect(transport.updatedSessions[0]!.patch.customTools?.map(t => t.name)).toEqual(
        expect.arrayContaining(['local_echo', 'extra_check']),
      )

      disposeExtraTool()
      disposeExtraPrompt()

      // Dispose and resume from JSONL persistence — must reuse `sess_cloud_1` rather than creating a 2nd session
      await handle.dispose()
      const resumed = await ctx.agents.resume({ resumeSessionId: sessionId })
      expect(sessionCredits(ctx, resumed.agent.session)).toBe(0.42)
      transport.enqueueStepEvents([
        {
          id: 'evt_msg_4',
          type: 'agent.message',
          content: [{ type: 'text', text: 'Resumed seamlessly.' }],
        },
        {
          id: 'evt_idle_4',
          type: 'session.status_idle',
          stop_reason: { type: 'end_turn' },
        },
      ])
      resumed.agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'Continue after restart' }],
          source: { kind: 'user' },
        }),
      )
      await resumed.agent.whenIdle()
      expect(transport.createdSessions).toHaveLength(1)
      expect(transport.sentEvents.at(-1)?.id).toBe('sess_cloud_1')
      expect(transport.updatedSessions.at(-1)!.patch.systemPrompt).not.toContain('PLAN MODE ACTIVE.')
      expect(transport.updatedSessions.at(-1)!.patch.customTools?.map(t => t.name)).not.toContain('extra_check')

      // Cut at the first completed turn so later messages cannot leak into the child.
      const parent = resumed.agent.session.readonlyView()
      const cut = (await parent.readEvents()).find(event => event.type === 'turn/end')!
      const forkedId = brandString<SessionId>('session-forked-2')
      const child = await parent.fork(forkedId, { at: cut.seq, meta: { parentSession: sessionId } })
      const forked = await ctx.agents.createFromData(child, { mode: 'create' })
      expect(forked.agent.session.header.cwd).toBe(tempRoot)
      expect(forked.agent.session.inheritedEventCount).toBe(cut.seq + 1)
      expect(sessionCredits(ctx, forked.agent.session)).toBeNull()
      transport.enqueueStepEvents([
        {
          id: 'evt_fork_1',
          type: 'agent.message',
          content: [{ type: 'text', text: 'Forked branch response.' }],
        },
        { id: 'usage_fork', type: 'session.usage', total_credits: 0 },
        {
          id: 'evt_fork_idle',
          type: 'session.status_idle',
          stop_reason: { type: 'end_turn' },
        },
      ])
      forked.agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'Explore alternate design on fork' }],
          source: { kind: 'user' },
        }),
      )
      await forked.agent.whenIdle()

      expect(transport.createdSessions).toHaveLength(2)
      const forkInitialText = JSON.stringify(transport.sentEvents.find(batch => batch.id === 'sess_cloud_2')!.events)
      expect(forkInitialText).toContain('<forked-conversation-history>')
      expect(forkInitialText).toContain('Completed using local tool.')
      expect(forkInitialText).not.toContain('Next turn after hot-plug')
      expect(forkInitialText).not.toContain('Continue after restart')
      expect(forkInitialText).toContain('Explore alternate design on fork')

      await forked.dispose()
      const restoredChild = await ctx.agents.resume({ resumeSessionId: forkedId })
      expect(restoredChild.agent.session.header.parentSession).toBe(sessionId)
      expect(restoredChild.agent.session.inheritedEventCount).toBe(cut.seq + 1)
      expect(sessionCredits(ctx, restoredChild.agent.session)).toBe(0)
      expect(sessionCredits(ctx, resumed.agent.session)).toBe(0.42)
      await restoredChild.dispose()
      await resumed.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each([false, true])('transmits a local image tool result exactly once (restart=%s)', async restart => {
    const { ctx, transport } = await createRoutingHarness()
    const sessionId = brandString<SessionId>('image-tool')
    try {
      const { png } = provideImages(ctx)
      let executions = 0
      const label = { type: 'text', text: 'Image result' } as const
      ctx.tools.register({
        name: 'read_image', description: 'Return a stored image', parameters: { type: 'object', properties: {} },
        output: {
          schema: { type: 'object', properties: {}, additionalProperties: false },
          render: () => [label, png.block],
        },
        async execute() { executions++; return {} },
      })
      const send = transport.sendEvents.bind(transport)
      let interrupted = false
      transport.sendEvents = async (id, events) => {
        if (restart && !interrupted && events[0]?.type === 'user.custom_tool_result') {
          interrupted = true
          throw new Error('Tool result was not delivered')
        }
        await send(id, events)
      }
      let handle = await ctx.agents.create({ sessionId, meta: { agentPreset: 'qoder-local' } })
      transport.enqueueTool('get-image', 'read_image')
      transport.enqueueReply('saw-image')
      handle.agent.followup(userInput('Inspect the image'))
      await handle.agent.whenIdle()
      if (restart) {
        expect(interrupted).toBe(true)
        expect(transport.sentEvents).toHaveLength(1)
        await handle.dispose()
        handle = await ctx.agents.resume({ resumeSessionId: sessionId })
        transport.enqueueReply('continued')
        handle.agent.followup(userInput('Continue'))
        await handle.agent.whenIdle()
      }
      expect(executions).toBe(1)
      const results = transport.sentEvents.flatMap(batch => batch.events).filter(e => e.type === 'user.custom_tool_result')
      expect(results).toEqual([{
        type: 'user.custom_tool_result', custom_tool_use_id: 'get-image', is_error: false, content: [label, ...png.wire],
      }])
      const toolResult = handle.agent.session.snapshotEvents().find(e => e.type === 'tool/result')
      expect(toolResult?.data.message.content).toEqual([label, png.block])
      expect(handle.agent.session.snapshotEvents().findLast(e => e.type === 'turn/end')?.data.reason.kind).toBe('completed')
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('leaves native retries available and admits the user input only once', async () => {
    const { ctx, transport, native } = await createRoutingHarness('auth')
    try {
      ctx.on('agent/request-error', async (_payload, next) => native.requests.length === 1 ? { kind: 'retry' } : next())
      const handle = await ctx.agents.create({ sessionId: brandString<SessionId>('native-retry'), meta: { agentPreset: 'standard' } })
      handle.agent.followup(userInput('One input'))
      await handle.agent.whenIdle()
      expect(native.requests).toHaveLength(2)
      for (const request of native.requests) {
        expect(request.messages.filter(m => m.role === 'user' && m.source?.kind === 'user')).toHaveLength(1)
      }
      expectNoCloudCalls(transport)
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does not send or subscribe again after a failed initial handshake', async () => {
    const { ctx, transport } = await createRoutingHarness()
    try {
      const client: QoderCloudAgentsTransport = transport
      const open = vi.fn(async () => { throw new Error('Unable to subscribe') })
      client.openSessionEventStream = open
      const handle = await ctx.agents.create({ sessionId: brandString<SessionId>('failed-handshake') })
      handle.agent.followup(userInput('Test handshake'))
      await handle.agent.whenIdle()
      expect(open).toHaveBeenCalledOnce()
      expect(transport.sentEvents).toHaveLength(0)
      expect(transport.sessionReads).toBe(0)
      expect(handle.agent.session.snapshotEvents().findLast(e => e.type === 'turn/end')?.data.reason).toMatchObject({
        kind: 'error', error: { message: expect.stringContaining('Unable to subscribe') },
      })
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['qoder-local', 'qoder-chat'])('ends an accepted %s request on remote failure even when a listener asks to retry', async agentPreset => {
    const { ctx, transport } = await createRoutingHarness()
    try {
      const failures: string[] = []
      ctx.on('agent/request-error', async ({ failure }) => {
        failures.push(failure.code)
        return { kind: 'retry' }
      })
      const handle = await ctx.agents.create({ sessionId: brandString<SessionId>('cloud-retry'), meta: { agentPreset } })
      transport.enqueueStepEvents([
        { type: 'session.error', id: 'failure', error: { type: 'server', message: 'Remote failure' } },
        { type: 'session.status_idle', id: 'failed', stop_reason: { type: 'error' } },
      ])
      transport.enqueueReply('next-turn')
      handle.agent.followup(userInput('First'))
      await handle.agent.whenIdle()
      expect(failures).toEqual(['SERVER'])
      expect(transport.sessionReads).toBe(1)
      expect(transport.sentEvents).toHaveLength(1)
      expect(handle.agent.session.snapshotEvents().findLast(e => e.type === 'turn/end')?.data.reason).toMatchObject({
        kind: 'error', error: { code: 'SERVER' },
      })
      handle.agent.followup(userInput('Next'))
      await handle.agent.whenIdle()
      expect(transport.sentEvents).toHaveLength(2)
      expect(handle.agent.session.deriveMessages().at(-1)?.content).toEqual([{ type: 'text', text: 'next-turn' }])
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['before send', 'lost response', 'history unavailable'])('checks the fork seed on resume after %s', async failure => {
    const { ctx, transport } = await createRoutingHarness()
    try {
      const parent = await ctx.agents.create({ sessionId: brandString<SessionId>('fork-parent') })
      transport.enqueueReply('parent-reply')
      parent.agent.followup(userInput('Parent question'))
      await parent.agent.whenIdle()
      const cut = parent.agent.session.snapshotEvents().find(e => e.type === 'turn/end')!
      const childId = brandString<SessionId>('fork-bound')
      const data = await parent.agent.session.readonlyView().fork(childId, { at: cut.seq })
      await parent.dispose()
      const child = await ctx.agents.createFromData(data, { mode: 'create' })
      const send = transport.sendEvents.bind(transport)
      transport.sendEvents = async (id, events) => {
        if (failure === 'lost response') await send(id, events)
        throw new Error('Interrupted first send')
      }
      child.agent.followup(userInput('Child-only request'))
      await child.agent.whenIdle()
      await child.dispose()
      transport.sendEvents = send
      const client: QoderCloudAgentsTransport = transport
      const reads: string[] = []
      if (failure !== 'history unavailable') {
        client.listSessionEvents = async function* (id, _after, _signal, types) {
          if (types?.includes('user.message')) reads.push(id)
          if (failure === 'lost response') yield { id: 'first', type: 'user.message', content: [] } as ManagedAgentsStreamSessionEventsUnion
        }
      }
      const restored = await ctx.agents.resume({ resumeSessionId: childId })
      transport.enqueueReply('child-reply')
      restored.agent.followup(userInput('Continue'))
      await restored.agent.whenIdle()
      expect(transport.createdSessions).toHaveLength(2)
      const sends = transport.sentEvents.filter(e => e.id === 'sess_cloud_2')
      if (failure === 'history unavailable') {
        expect(sends).toHaveLength(0)
        expect(restored.agent.session.snapshotEvents().findLast(e => e.type === 'turn/end')?.data.reason.kind).toBe('error')
      } else {
        expect(reads).toEqual(['sess_cloud_2'])
        expect(sends).toHaveLength(failure === 'lost response' ? 2 : 1)
        expect(JSON.stringify(sends).match(/<forked-conversation-history>/g)).toHaveLength(1)
        expect(JSON.stringify(sends[0])).toContain('parent-reply')
        expect(JSON.stringify(sends.at(-1))).toContain('Continue')
        expect(JSON.stringify(sends.at(-1))).not.toContain('Child-only request')
      }
      await restored.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['lost response', 'not accepted', 'ack failure', 'cancel failure', 'restart', 'missing history'])(
    'reconciles a concluding tool batch before the next turn after %s', async failure => {
      const { ctx, transport } = await createRoutingHarness()
      const sessionId = brandString<SessionId>('concluding-tool')
      const order: string[] = []
      const keys: string[] = []
      let calls = 0
      try {
        ctx.tools.register({
          name: 'stop_here', description: 'Conclude this turn', parameters: { type: 'object', properties: {} },
          output: { schema: { type: 'object', properties: {} }, render: () => [{ type: 'text', text: 'done' }] },
          async execute(_args, exec) { calls++; exec.concludeTurn(); return {} },
        })
        const client: QoderCloudAgentsTransport = transport
        client.sendEvents = async (_id, events, _signal, key) => {
          if (events[0]?.type !== 'user.custom_tool_result') { order.push('input'); return }
          order.push('result')
          keys.push(key!)
          if (keys.length === 1 && !['cancel failure', 'ack failure'].includes(failure)) throw new Error('Lost response')
        }
        client.listSessionEvents = async function* () {
          order.push('check')
          if (failure !== 'not accepted') yield {
            type: 'user.custom_tool_result', id: 'receipt', custom_tool_use_id: 'call',
          } as ManagedAgentsStreamSessionEventsUnion
        }
        let firstCancel = true
        client.cancelSession = async () => {
          order.push('cancel')
          if (!firstCancel) return
          firstCancel = false
          if (failure === 'cancel failure') throw new Error('Cancel interrupted')
          if (failure === 'ack failure') vi.spyOn(ctx.sessionPersistence, 'flush').mockRejectedValueOnce(new Error('Ack interrupted'))
        }
        let handle = await ctx.agents.create({ sessionId })
        transport.enqueueTool('call', 'stop_here')
        handle.agent.followup(userInput('Finish'))
        await handle.agent.whenIdle()
        expect(handle.agent.session.snapshotEvents().findLast(e => e.type === 'turn/end')?.data.reason.kind).toBe('error')
        if (failure === 'restart') {
          await handle.dispose()
          handle = await ctx.agents.resume({ resumeSessionId: sessionId })
        }
        order.length = 0
        if (failure === 'missing history') {
          delete client.listSessionEvents
          handle.agent.followup(userInput('Hold until verified'))
          await handle.agent.whenIdle()
          expect(order).toEqual([])
          expect(handle.agent.session.snapshotEvents().findLast(e => e.type === 'turn/end')?.data.reason).toMatchObject({
            kind: 'error', error: { message: expect.stringMatching(/verify the final tool receipt/) },
          })
          expect(handle.agent.inbox.nextTurn).toHaveLength(1)
          await handle.dispose()
          return
        }
        transport.enqueueReply('continued')
        handle.agent.followup(userInput('Continue'))
        await handle.agent.whenIdle()
        expect(order).toEqual(failure === 'not accepted' ? ['check', 'result', 'cancel', 'input'] : ['check', 'cancel', 'input'])
        expect(keys[0]).toBeTruthy()
        expect(new Set(keys).size).toBe(1)
        expect(calls).toBe(1)
        expect(transport.sessionReads).toBe(2)
        expect(handle.agent.session.deriveMessages().at(-1)?.content).toEqual([{ type: 'text', text: 'continued' }])
        await handle.dispose()
      } finally {
        vi.restoreAllMocks()
        await ctx.fiber.dispose()
      }
    },
  )

  it.each([true, false])('recovers a lost tool response after restart without repeating the tool (accepted=%s)', async accepted => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-receipt-'))
    tempDirs.push(root)
    const keys: string[] = []
    let calls = 0
    class UncertainTransport extends MockCloudTransport {
      override async sendEvents(id: string, events: readonly ManagedAgentsEventParamsUnion[], signal?: AbortSignal, key?: string) {
        if (events[0]?.type === 'user.custom_tool_result') {
          keys.push(key!)
          if (keys.length === 1) throw new Error('Response lost')
        }
        await super.sendEvents(id, events)
      }
      async *listSessionEvents() {
        if (accepted) yield {
          type: 'user.custom_tool_result', id: 'evt_receipt', custom_tool_use_id: 'evt_once',
        } as ManagedAgentsStreamSessionEventsUnion
      }
    }
    const transport = new UncertainTransport()
    const ctx = await createTestHarness(transport, root)
    const sessionId = brandString<SessionId>('receipt-restart')
    try {
      ctx.tools.register({
        name: 'run_once', description: 'Count executions', parameters: { type: 'object', properties: {} },
        output: {
          schema: { type: 'object', properties: {}, additionalProperties: false },
          render: () => [{ type: 'text', text: 'saved result' }],
        },
        async execute() { calls++; return {} },
      })
      const first = await ctx.agents.create({ sessionId })
      transport.enqueueStepEvents([
        { id: 'evt_once', type: 'agent.custom_tool_use', name: 'run_once', input: {} },
        { id: 'evt_pending', type: 'session.status_idle', stop_reason: { type: 'requires_action', event_ids: ['evt_once'] } },
      ])
      first.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Run once' }], source: { kind: 'user' } }))
      await first.agent.whenIdle()
      expect(keys).toHaveLength(1)
      expect(keys[0]).toBeTruthy()
      await first.dispose()
      const resumed = await ctx.agents.resume({ resumeSessionId: sessionId })
      for (const id of ['resume', 'followup']) {
        transport.enqueueStepEvents([
          { id: 'msg_' + id, type: 'agent.message', content: [{ type: 'text', text: id }] },
          { id: 'idle_' + id, type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
        ])
      }
      resumed.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Continue' }], source: { kind: 'user' } }))
      await resumed.agent.whenIdle()
      expect(calls).toBe(1)
      expect(keys).toHaveLength(accepted ? 1 : 2)
      expect(new Set(keys).size).toBe(1)
      if (!accepted) expect(JSON.stringify(transport.sentEvents[1])).toContain('saved result')
      expect(JSON.stringify(transport.sentEvents.at(-1))).toContain('Continue')
      expect(transport.createdSessions).toHaveLength(1)
      await resumed.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('uses the selected Chat preset for native web calls, with no host schemas, runtime context or local dispatch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-qoder-chat-'))
    tempDirs.push(root)
    const transport = new MockCloudTransport()
    const ctx = await createTestHarness(transport, root)
    try {
      // The UI can switch a blank session away from its creation-time preset.
      ctx.provide('agentPresets', { composedPreset: () => 'qoder-chat' })
      let executions = 0
      ctx.tools.register({
        name: 'bash', description: 'Inherited host tool', parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'object', properties: {} }, render: () => [] },
        async execute() { executions++; return {} },
      })
      ctx.systemPrompt.context({ name: 'workspace', order: 1, text: root, required: true })
      ctx.systemPrompt.tools(() => ({ schemas: [{ name: 'plugin', description: 'Direct schema', parameters: {} }] }))
      const sessionId = brandString<SessionId>('session-chat')
      const handle = await ctx.agents.create({ sessionId, meta: { cwd: root, agentPreset: 'qoder-local' } })
      transport.enqueueStepEvents([
        { id: 'intro', type: 'agent.message', content: [{ type: 'text', text: 'Searching.' }] },
        { id: 'search', type: 'agent.tool_use', name: 'WebSearch', input: { query: 'IANA' } },
        { id: 'span1', type: 'span.model_request_end', model_usage: { input_tokens: 8, output_tokens: 2 } },
        { id: 'r1', type: 'agent.tool_result', tool_use_id: 'search', is_error: false },
        { id: 'fetch', type: 'agent.tool_use', name: 'WebFetch', input: { url: 'https://www.iana.org/' } },
        { id: 'span2', type: 'span.model_request_end', model_usage: { input_tokens: 9, output_tokens: 3 } },
        { id: 'r2', type: 'agent.tool_result', tool_use_id: 'fetch', is_error: false },
        { id: 'reply', type: 'agent.message', content: [{ type: 'text', text: 'Example Domains' }] },
        { id: 'idle', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ])
      handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Search' }], source: { kind: 'user' } }))
      await handle.agent.whenIdle()
      expect(transport.createdSessions[0]?.input).toMatchObject({ webOnly: true, customTools: [] })
      expect(transport.createdSessions[0]?.input.metadata).not.toHaveProperty('cwd')
      expect(transport.sentEvents).toHaveLength(1)
      expect(JSON.stringify(transport.sentEvents)).not.toContain(root)
      expect(handle.agent.session.requestHeader()?.tools).toBeUndefined()
      const messages = handle.agent.session.snapshotEvents().filter(e => e.type === 'assistant/message')
      expect(messages).toHaveLength(1)
      expect(messages[0]!.data).toMatchObject({
        message: { content: [{ type: 'text', text: 'Searching.' }, { type: 'text', text: 'Example Domains' }] },
        usage: { inputTokens: 17, outputTokens: 5 },
      })

      // A stale custom request must settle with an error even if the named tool exists.
      transport.enqueueStepEvents([
        { id: 'stray', type: 'agent.custom_tool_use', name: 'local__bash', input: {} },
        { id: 'await', type: 'session.status_idle', stop_reason: { type: 'requires_action', event_ids: ['stray'] } },
      ])
      transport.enqueueStepEvents([
        { id: 'done', type: 'agent.message', content: [{ type: 'text', text: 'No terminal.' }] },
        { id: 'end', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ])
      handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Continue' }], source: { kind: 'user' } }))
      await handle.agent.whenIdle()
      expect(executions).toBe(0)
      expect(handle.agent.session.snapshotEvents().some(e => e.type === 'tool/call')).toBe(false)
      expect(transport.sentEvents.at(-1)?.events).toMatchObject([
        { type: 'user.custom_tool_result', custom_tool_use_id: 'stray', is_error: true },
      ])
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('restores the Chat tool policy on a resumed session before sending user input', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-qoder-resume-chat-'))
    tempDirs.push(root)
    const transport = new MockCloudTransport()
    const ctx = await createTestHarness(transport, root)
    try {
      const sessionId = brandString<SessionId>('session-chat-resume')
      for (const turn of [1, 2]) {
        const handle = turn === 1
          ? await ctx.agents.create({ sessionId, meta: { agentPreset: 'qoder-chat' } })
          : await ctx.agents.resume({ resumeSessionId: sessionId })
        transport.enqueueStepEvents([
          { id: 'reply' + turn, type: 'agent.message', content: [{ type: 'text', text: 'OK' }] },
          { id: 'idle' + turn, type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
        ])
        handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: 'Hi' }], source: { kind: 'user' } }))
        await handle.agent.whenIdle()
        await handle.dispose()
      }
      expect(transport.createdSessions).toHaveLength(1)
      expect(transport.createdSessions[0]?.input.webOnly).toBe(true)
      expect(transport.sentEvents).toHaveLength(2)
      expect(transport.updatedSessions).toMatchObject([{ id: 'sess_cloud_1', patch: { webOnly: true, customTools: [] } }])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['qoder-local', 'standard'])('resumes %s after cancelling a streamed reply', async agentPreset => {
    const { ctx, transport, native } = await createRoutingHarness()
    const sessionId = brandString<SessionId>(`cancel-${agentPreset}`)
    const cloud = agentPreset === 'qoder-local'
    try {
      const first = await ctx.agents.create({ sessionId, meta: { agentPreset } })
      if (cloud) {
        transport.enqueueStepEvents([
          { type: 'event_start', event: { id: 'msg', type: 'agent.message' } },
          { type: 'event_delta', event_id: 'msg', delta: { type: 'content_delta', content: { type: 'text', text: 'Partial' } } },
          { id: 'msg', type: 'agent.message', content: [{ type: 'text', text: 'Partial reply' }] },
          { id: 'idle', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
        ])
      }
      const stop = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        if (frame.type === 'chunk' && frame.chunk.type === 'text-delta') agent.cancel({ kind: 'user' })
      })
      first.agent.followup(userInput('Start'))
      await first.agent.whenIdle()
      stop()
      await first.dispose()

      const resumed = await ctx.agents.resume({ resumeSessionId: sessionId })
      const { agent } = resumed
      const events = agent.session.snapshotEvents()
      expect(events.find(e => e.type === 'turn/end')?.data.reason).toEqual({ kind: 'aborted', reason: { kind: 'user' } })
      expect(events.find(e => e.type === 'assistant/message')?.data).toMatchObject({
        interrupted: true, message: { content: [{ type: 'text', text: cloud ? 'Partial' : 'Native reply 1' }] },
      })
      if (cloud) transport.enqueueReply('next', 'Continued')
      agent.followup(userInput('Continue'))
      await agent.whenIdle()
      expect(agent.session.snapshotEvents().findLast(e => e.type === 'turn/end')?.data).toMatchObject({
        turn: 2, reason: { kind: 'completed' },
      })
      expect(agent.session.deriveMessages().at(-1)).toMatchObject({
        role: 'assistant', content: [{ text: cloud ? 'Continued' : 'Native reply 2' }],
      })
      if (cloud) {
        expect(transport.cancelledSessionIds).toEqual(['sess_cloud_1'])
        expect(transport.createdSessions).toHaveLength(1)
        expect(transport.sentEvents.map(batch => batch.id)).toEqual(['sess_cloud_1', 'sess_cloud_1'])
        expect(native.requests).toEqual([])
      } else {
        expect(native.requests[0]?.signal?.aborted).toBe(true)
        expectNoCloudCalls(transport)
      }
      await resumed.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('delivers an interrupted local tool result once before the next user message', async () => {
    const { ctx, transport } = await createRoutingHarness()
    try {
      let calls = 0
      ctx.tools.register({
        name: 'interrupt', description: 'Stop during execution', parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'object', properties: {} }, render: () => [] },
        async execute(_args, { signal }) {
          calls++
          agent.cancel({ kind: 'user' })
          signal.throwIfAborted()
          return {}
        },
      })
      const { agent, dispose } = await ctx.agents.create({
        sessionId: brandString<SessionId>('cancel-tool'), meta: { agentPreset: 'qoder-local' },
      })
      transport.enqueueTool('interrupted', 'interrupt')
      agent.followup(userInput('Start'))
      await agent.whenIdle()
      expect(agent.session.snapshotEvents().find(e => e.type === 'turn/end')?.data.reason.kind).toBe('aborted')
      expect(transport.sentEvents).toHaveLength(1)
      transport.enqueueReply('settled')
      transport.enqueueReply('continued')
      agent.followup(userInput('Continue'))
      await agent.whenIdle()
      expect(calls).toBe(1)
      expect(transport.sentEvents.slice(1).map(batch => batch.events)).toMatchObject([
        [{ type: 'user.custom_tool_result', custom_tool_use_id: 'interrupted', is_error: true }],
        [{ type: 'user.message', content: [{ text: 'Continue' }] }],
      ])
      await dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('returns an error for an unknown qoder-local tool and completes the turn', async () => {
    const { ctx, transport } = await createRoutingHarness()
    try {
      const handle = await ctx.agents.create({
        sessionId: brandString<SessionId>('unknown-tool'), meta: { agentPreset: 'qoder-local' },
      })
      transport.enqueueTool('missing', 'unloaded_tool')
      transport.enqueueReply('reply', 'Tool unavailable.')
      handle.agent.followup(userInput('Try it'))
      await handle.agent.whenIdle()
      expect(transport.sentEvents[1]?.events).toMatchObject([
        { type: 'user.custom_tool_result', custom_tool_use_id: 'missing', is_error: true },
      ])
      expect(handle.agent.session.snapshotEvents().find(e => e.type === 'turn/end')?.data.reason.kind).toBe('completed')
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each([
    { provider: qoderRoute.provider },
    { model: 'different-model' },
    { reasoningEffort: brandString<NonNullable<GenerateOptions['reasoningEffort']>>('high') },
  ])('rejects agent/request overrides (%j) before dispatch', async override => {
    const { ctx, transport, native } = await createRoutingHarness()
    try {
      ctx.on('agent/request', async (_, next) => ({ ...await next(), ...override }))
      const handle = await ctx.agents.create({
        sessionId: brandString<SessionId>('request-override'), meta: { agentPreset: 'standard' },
      })
      handle.agent.followup(userInput('Hi'))
      await handle.agent.whenIdle()
      expect(handle.agent.session.snapshotEvents().find(e => e.type === 'turn/end')?.data.reason).toMatchObject({
        kind: 'error', error: { message: expect.stringContaining('agent/request cannot change the model') },
      })
      expect(native.requests).toEqual([])
      expectNoCloudCalls(transport)
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('supports agent/turn-stopping steering (used by native /goal round driver)', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-qoder-goal-'))
    tempDirs.push(tempRoot)
    const transport = new MockCloudTransport()
    const ctx = await createTestHarness(transport, tempRoot)

    try {
      let steeredOnce = false
      ctx.on('agent/turn-stopping', ({ agent }) => {
        if (!steeredOnce) {
          steeredOnce = true
          agent.steer(
            createUserMessage({
              content: [{ type: 'text', text: 'Goal check: run one verification step.' }],
              source: { kind: 'user' },
            }),
          )
        }
      })

      const handle = await ctx.agents.create({
        sessionId: brandString<SessionId>('session-goal-1'),
      })

      transport.enqueueStepEvents([
        { id: 'e1', type: 'agent.message', content: [{ type: 'text', text: 'Draft done.' }] },
        { id: 'e2', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ])
      transport.enqueueStepEvents([
        { id: 'e3', type: 'agent.message', content: [{ type: 'text', text: 'Verification passed.' }] },
        { id: 'e4', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ])

      handle.agent.followup(
        createUserMessage({
          content: [{ type: 'text', text: 'Implement feature' }],
          source: { kind: 'user' },
        }),
      )
      await handle.agent.whenIdle()

      expect(steeredOnce).toBe(true)
      expect(transport.sentEvents).toHaveLength(2)
      expect(JSON.stringify(transport.sentEvents[1]!.events)).toContain('Goal check: run one verification step.')
      expect(ctx.agents.turnBoundaryOf(handle.agent.session).lastTurn).toBe(1)

      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('reconciles a stale or cross-plugin saved Qoder model selection to an available catalog model before dispatch', async () => {
    const { ctx, transport } = await createRoutingHarness()
    try {
      ctx.provide('agentDefaultModel', {
        currentSelection: () => ({
          provider: QODER_CLOUD_AGENTS_PROVIDER,
          model: 'agent',
          reasoningEffort: brandString<NonNullable<GenerateOptions['reasoningEffort']>>('xhigh'),
        }),
      })
      const handle = await ctx.agents.create({
        sessionId: brandString<SessionId>('stale-qoder-model'),
        meta: { agentPreset: 'qoder-local' },
      })
      handle.agent.model.select({
        provider: QODER_CLOUD_AGENTS_PROVIDER,
        model: 'ultimate',
        reasoningEffort: brandString<NonNullable<GenerateOptions['reasoningEffort']>>('xhigh'),
      })
      transport.enqueueReply('reconciled-reply', 'Recovered with available model.')
      handle.agent.followup(userInput('Run with reconciled model'))
      await handle.agent.whenIdle()

      expect(handle.agent.model.current()).toEqual({
        provider: QODER_CLOUD_AGENTS_PROVIDER,
        model: 'auto',
      })
      expect(handle.agent.session.requestHeader()?.config).toMatchObject({
        provider: QODER_CLOUD_AGENTS_PROVIDER,
        model: 'auto',
        reasoningEffort: 'medium',
      })
      expect(transport.createdSessions).toHaveLength(1)
      expect(transport.createdSessions[0]!.input.model).toBe('auto')
      expect(handle.agent.session.deriveMessages().at(-1)).toMatchObject({
        role: 'assistant',
        content: [{ type: 'text', text: 'Recovered with available model.' }],
      })
      await handle.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('implements DSH 0.4.x unified AgentFactory.start(ownerCtx, request) for create, resume, and data plus Agent.wake()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-qoder-v04-start-'))
    tempDirs.push(dir)
    const { ctx, transport } = await createRoutingHarness({ persistenceDir: dir })
    try {
      const loop = (ctx as unknown as { agentLoop: InstanceType<typeof QoderCloudAgentLoop> }).agentLoop
      const sessionId = brandString<SessionId>('v04-start-session')

      // 1. Unified start({ kind: 'create' }) + inject() + wake()
      const created = await loop.start(ctx, {
        kind: 'create',
        sessionId,
        meta: { agentPreset: 'qoder-local' },
      })
      transport.enqueueReply('wake-reply', 'Woken via 0.4.x wake()')
      created.agent.inject(userInput('Queued without immediate wakeup'))
      expect(created.agent.status).toBe('idle')
      ;(created.agent as unknown as { wake(): void }).wake()
      await created.agent.whenIdle()
      expect(created.agent.session.deriveMessages().at(-1)).toMatchObject({
        role: 'assistant',
        content: [{ type: 'text', text: 'Woken via 0.4.x wake()' }],
      })
      const cut = created.agent.session.snapshotEvents().find(event => event.type === 'turn/end')!
      const forkData = await created.agent.session.readonlyView().fork(brandString<SessionId>('v04-fork-data'), {
        at: cut.seq,
      })
      await created.dispose()

      // 2. Unified start({ kind: 'resume', sessionId })
      const resumed = await loop.start(ctx, {
        kind: 'resume',
        sessionId,
      })
      transport.enqueueReply('resumed-reply', 'Resumed via 0.4.x start(resume)')
      resumed.agent.followup(userInput('Continue after resume'))
      await resumed.agent.whenIdle()
      expect(resumed.agent.session.deriveMessages().at(-1)).toMatchObject({
        role: 'assistant',
        content: [{ type: 'text', text: 'Resumed via 0.4.x start(resume)' }],
      })
      await resumed.dispose()

      // 3. Unified start({ kind: 'data', data })
      const fromData = await loop.start(ctx, {
        kind: 'data',
        data: forkData,
      })
      expect(fromData.agent.id).toBe('v04-fork-data')
      await fromData.dispose()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  const supportedDshRange = (JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as { engines: { dsh: string } }).engines.dsh
  const installedDsh = spawnSync('dsh', ['--version'], { encoding: 'utf8' })
  const hasCompatibleDshCli = installedDsh.status === 0
    && satisfies(installedDsh.stdout.trim(), supportedDshRange, { includePrerelease: true })

  it.runIf(hasCompatibleDshCli)('composes cleanly with the installed dsh CLI web profile via --patch', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-qoder-profile-'))
    tempDirs.push(home)
    const patchPath = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))
    const dump = spawnSync('dsh', ['--profile', 'web', '--dump-config', '--patch', patchPath], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: home },
    })
    expect(dump.status).toBe(0)
    expect(dump.stdout).toContain('qoder-cloud-agents-loop')
    expect(dump.stdout).toContain('preset-qoder-local')
    expect(dump.stdout).toMatch(/- id: agent-preset-registry[^]*?default: qoder-local/)
    // Top-level rows may contain Cordis-specific !!js tags in nested configuration.
    const rows = dump.stdout.split(/(?=^- id: )/m)
    for (const id of ['deepseek-account', 'llm-deepseek', 'llm-deepseek-account']) {
      const row = rows.find(entry => entry.startsWith(`- id: ${id}\n`))
      expect(row, id).toBeDefined()
      expect(row, id).not.toMatch(/^  disabled: true$/m)
    }
    const chatRows = dump.stdout.match(/^- id: preset-(?:qoder-)?chat\n(?:[ \t]+.*\n)*/gm) ?? []
    expect(chatRows).toHaveLength(2)
    const chats = load(chatRows.join('')) as { disabled?: boolean; config: { id: string } }[]
    expect(chats.filter(row => !row.disabled).map(row => row.config.id).sort()).toEqual(['chat', 'qoder-chat'])
    // Compare with this host's native Chat. Newer revisions add their own tool allowlist.
    const stock = spawnSync('dsh', ['--profile', 'web', '--dump-config'], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: home },
    })
    expect(stock.status).toBe(0)
    for (const preset of ['standard', 'ptc']) {
      const row = (yaml: string) => yaml.split(/(?=^- id: )/m).find(entry => entry.startsWith(`- id: preset-${preset}\n`))
      const original = row(stock.stdout)
      expect(original).toContain('@deepseek-ai/dsh-compaction-basic')
      expect(original).toMatch(
        preset === 'standard'
          ? /@deepseek-ai\/dsh-tool-(?:workflow|cordis)/
          : /@deepseek-ai\/dsh-tool-registry-ptc/,
      )
      expect(row(dump.stdout)).toEqual(original)
    }
    const stockChat = stock.stdout.match(/^- id: preset-chat\n(?:[ \t]+.*\n)*/m)?.[0]
    expect(stockChat).toBeDefined()
    expect(chatRows.find(row => row.startsWith('- id: preset-chat\n'))).toEqual(stockChat)
    expect(chats.find(row => row.config.id === 'qoder-chat')).toMatchObject({ config: { plugins: [
      { id: 'persona', config: { complete: true, includeRuntimeContext: false } },
      { id: 'latest-reminder' },
    ] } })
    expect(dump.stdout).toContain('@deepseek-ai/dsh-session-data-persisted')
    expect(dump.stdout).toContain('@deepseek-ai/dsh-tool-registry-native')
    expect(dump.stdout).toContain('@deepseek-ai/dsh-tool-document')
  })
})
