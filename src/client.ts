/**
 * Thin, strongly-typed wrapper around `ManagedClient` from `qoder-cloud-agents-sdk/managed`
 * covering self-hosted environment provisioning, base agent provisioning, session creation,
 * mid-session hot updates (`POST /sessions/{id}`), event submission, cancellation, and
 * delta-enabled SSE streaming.
 *
 * @module dsh-agent-qoder-cloud-agents/client
 */

import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  APIError,
  ManagedClient,
  type ManagedAgentsCustomToolParams,
  type ManagedAgentsEventParamsUnion,
  type ManagedAgentsModelConfigParams,
  type ManagedAgentsSession,
  type ManagedAgentsSessionAgentUpdateParam,
  type ManagedAgentsStreamSessionEventsUnion,
  type ModelInfo,
  type SessionUpdateParams,
} from 'qoder-cloud-agents-sdk/managed'
import { ProviderRequestId, type LlmFailure } from '@deepseek-ai/dsh-llm'
import { validateCustomTools } from './tools-bridge.ts'
import {
  BUILTIN_AGENT_TOOLSET_TYPE,
  DEFAULT_BASE_AGENT_NAME,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL_ID,
  DEFAULT_SELF_HOSTED_ENV_NAME,
} from './constants.ts'

/** Normalized API error surfaced by Qoder Cloud Agents calls. */
export class QoderCloudAgentsError extends Error {
  constructor(
    readonly status: number,
    readonly errorType: string,
    message: string,
    readonly requestId?: string,
    options?: ErrorOptions,
  ) {
    super(
      `Qoder Cloud Agents ${status} ${errorType}: ${message}${requestId === undefined ? '' : ` (request_id ${requestId})`}`,
      options,
    )
    this.name = 'QoderCloudAgentsError'
  }

  toLlmFailure(): LlmFailure {
    return {
      message: this.message,
      code: this.errorType.toUpperCase(),
      status: this.status,
      ...(this.requestId === undefined ? {} : { requestId: ProviderRequestId(this.requestId) }),
    }
  }
}

export interface QoderCloudAgentsClientOptions {
  readonly token: string
  readonly baseURL?: string
  readonly environmentId?: string
  readonly baseAgentId?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly fetch?: typeof fetch
  readonly maxRetries?: number
}

export interface CreateKernelSessionInput {
  readonly model: string
  readonly reasoningEffort?: string
  readonly systemPrompt: string
  readonly customTools: readonly ManagedAgentsCustomToolParams[]
  /** Use only native WebSearch and WebFetch on this session, never on its base agent. */
  readonly webOnly?: boolean
  /** Called after the create acknowledgement, even if updating the agent later fails. */
  readonly onCreated?: (id: string) => Promise<void>
  readonly title?: string
  readonly metadata?: Record<string, string>
  readonly environmentVariables?: Record<string, string>
}

export type SessionEvent = ManagedAgentsStreamSessionEventsUnion & { readonly id?: string }
export type SessionEventStream = AsyncIterable<SessionEvent> & { close(): Promise<void> }

/** The managed catalog may expose opaque mode IDs only. Never guess a paid high-tier route. */
export function automaticModel(models: readonly ModelInfo[]): ModelInfo | undefined {
  const available = models.filter(model => model.is_enabled !== false)
  return available.find(m => m.id === DEFAULT_MODEL_ID)
    ?? available.find(m => /\bauto\b|自动/i.test(m.display_name ?? ''))
    ?? available.find(m => /\bstandard\b|基础/i.test(m.display_name ?? ''))
    ?? (available.length === 1 ? available[0] : undefined)
}

export interface UpdateKernelSessionAgentInput {
  readonly model?: { readonly id: string; readonly effort?: string }
  readonly systemPrompt?: string
  readonly customTools?: readonly ManagedAgentsCustomToolParams[]
  readonly webOnly?: boolean
}

/** Minimal transport interface consumed by the kernel loop and unit tests. */
export interface QoderCloudAgentsTransport {
  listModels(signal?: AbortSignal): Promise<readonly ModelInfo[]>
  /** Upload a large image for use as an image block, without mounting a Session resource. */
  uploadImage?(image: { data: Uint8Array; mediaType: string }, signal?: AbortSignal): Promise<string>
  createKernelSession(input: CreateKernelSessionInput, signal?: AbortSignal): Promise<ManagedAgentsSession>
  updateKernelSessionAgent(
    sessionId: string,
    patch: UpdateKernelSessionAgentInput,
    signal?: AbortSignal,
  ): Promise<ManagedAgentsSession>
  retrieveSession(sessionId: string, signal?: AbortSignal): Promise<ManagedAgentsSession>
  verifyBinding?(sessionId: string, localId: string, signal: AbortSignal): Promise<void>
  sendEvents(
    sessionId: string,
    events: readonly ManagedAgentsEventParamsUnion[],
    signal?: AbortSignal,
    idempotencyKey?: string,
  ): Promise<void | string>
  openSessionEventStream?(sessionId: string, lastEventId: string | undefined, signal: AbortSignal): Promise<SessionEventStream>
  listSessionEvents?(sessionId: string, afterId: string | undefined, signal: AbortSignal, types?: readonly string[]): AsyncIterable<SessionEvent>
  cancelSession(sessionId: string, signal?: AbortSignal): Promise<void>
  streamSessionEvents(
    sessionId: string,
    lastEventId: string | undefined,
    signal: AbortSignal,
  ): AsyncGenerator<ManagedAgentsStreamSessionEventsUnion & { readonly id?: string }>
}

/** Opening an async generator alone does not establish the HTTP subscription. */
export async function sendWithStream(
  client: QoderCloudAgentsTransport,
  id: string,
  events: readonly ManagedAgentsEventParamsUnion[],
  signal: AbortSignal,
  key?: string,
  beforeSend?: () => void,
) {
  const initialStream = await client.openSessionEventStream?.(id, undefined, signal)
  try {
    signal.throwIfAborted()
    beforeSend?.()
    const sentEventId = await client.sendEvents(id, events, signal, key)
    return { initialStream, sentEventId: sentEventId || undefined }
  } catch (error) {
    await initialStream?.close().catch(() => {})
    throw error
  }
}

type ModelEffort = NonNullable<Exclude<ManagedAgentsModelConfigParams, string>['effort']>

function buildModelConfig(model: string, effort?: string): ManagedAgentsModelConfigParams {
  return {
    id: model || DEFAULT_MODEL_ID,
    ...(effort === undefined ? {} : { effort: effort as ModelEffort }),
  }
}

const CHAT_WEB_TOOLS = ['WebSearch', 'WebFetch'] as const

function validateSessionTools(customTools: readonly ManagedAgentsCustomToolParams[], webOnly?: boolean): void {
  if (webOnly && customTools.length) throw new Error('Chat cannot expose custom tools')
  validateCustomTools(customTools)
}

function buildSessionTools(customTools: readonly ManagedAgentsCustomToolParams[], webOnly?: boolean) {
  validateSessionTools(customTools, webOnly)
  if (webOnly) return [{ type: BUILTIN_AGENT_TOOLSET_TYPE, enabled_tools: [...CHAT_WEB_TOOLS] }]
  return [
    {
      type: BUILTIN_AGENT_TOOLSET_TYPE,
      default_config: { enabled: false },
    },
    ...customTools,
  ]
}

/** Reject the snapshot before sending input if the server broadened or ignored the allowlist. */
function checkChatTools(agent: ManagedAgentsSession['agent']): void {
  const tools = agent?.tools
  const web = tools?.[0]
  if (!Array.isArray(tools) || tools.length !== 1 || web?.type !== BUILTIN_AGENT_TOOLSET_TYPE ||
    !Array.isArray(web.enabled_tools) || web.enabled_tools.length !== CHAT_WEB_TOOLS.length ||
    !CHAT_WEB_TOOLS.every(name => web.enabled_tools?.includes(name)) ||
    web.default_config?.enabled === true || web.configs?.length || web.disallowed_tools?.length ||
    agent.mcp_servers?.length || agent.skills?.length || agent.multiagent != null) {
    throw new Error('Chat requires exactly the native WebSearch and WebFetch tools')
  }
}

function checkTools(value: unknown, expected: readonly ManagedAgentsCustomToolParams[]): void {
  if (!Array.isArray(value)) throw new Error('Missing Qoder session tool snapshot')
  const builtins = value.filter(tool => tool.type === BUILTIN_AGENT_TOOLSET_TYPE)
  if (builtins.length !== 1 || builtins[0].default_config?.enabled !== false ||
    builtins[0].enabled_tools?.length || builtins[0].configs?.some((c: { enabled?: boolean }) => c.enabled)) {
    throw new Error('The remote built-in toolset must be disabled for this workspace')
  }
  const custom = new Set(value.filter(tool => tool.type === 'custom').map(tool => tool.name))
  if (value.length !== expected.length + 1 || expected.some(tool => !custom.has(tool.name))) {
    throw new Error('Unexpected tools in Qoder session snapshot')
  }
}

export class QoderCloudAgentsClient implements QoderCloudAgentsTransport {
  private autoId: string | undefined
  private readonly sdk: ManagedClient
  private cachedEnvironmentId: string | undefined
  private cachedBaseAgentId: string | undefined
  private provisioningEnv: Promise<string> | undefined
  private provisioningAgent: Promise<string> | undefined

  private readonly environmentId?: string
  private readonly baseAgentId?: string

  constructor(options: QoderCloudAgentsClientOptions) {
    this.environmentId = options.environmentId
    this.baseAgentId = options.baseAgentId
    this.sdk = new ManagedClient({
      pat: options.token,
      baseURL: (options.baseURL ?? DEFAULT_BASE_URL).replace(/\/+$/, ''),
      maxRetries: options.maxRetries ?? 2,
      ...(options.headers === undefined ? {} : { defaultHeaders: options.headers }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })
  }

  async listModels(signal?: AbortSignal): Promise<readonly ModelInfo[]> {
    return this.call(signal, async () => {
      const models: ModelInfo[] = []
      for await (const item of this.sdk.models.list({}, { signal: signal ?? null })) {
        if (item.is_enabled !== false) models.push(item)
      }
      this.autoId = automaticModel(models)?.id
      return models
    })
  }

  async uploadImage({ data, mediaType }: { data: Uint8Array; mediaType: string }, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    if (!data.byteLength || !/^image\/(png|jpeg|webp|gif)$/.test(mediaType)) {
      throw new Error('Expected a non-empty PNG, JPEG, WebP or GIF image.')
    }
    // Use a synthetic filename so a local path or screenshot title never leaves the host.
    const file = { data, name: `image.${mediaType.slice('image/'.length)}`, type: mediaType }
    const uploaded = await this.call(signal, () => this.sdk.files.upload({ file }, postOptions(signal)), 'upload image')
    const { id } = uploaded
    if (typeof id !== 'string' || !/^file_[\w-]+$/.test(id)) {
      throw new Error('Qoder did not return a valid image file ID.')
    }
    // Synchronous uploads may omit status. When the server reports processing, require explicit readiness.
    if (uploaded.status === undefined) return id
    let status = uploaded.status
    for (let i = 0; i < 8 && (status === 'processing' || status === 'pending'); i++) {
      await sleep(Math.min(250 * 2 ** i, 2000), undefined, { signal }).catch(error => {
        signal?.throwIfAborted()
        throw error
      })
      const current = await this.call(signal, () =>
        this.sdk.files.getMetadata(id, {}, { signal: signal ?? null }), 'check uploaded image')
      if (current.id !== id || !current.status) throw new Error('Cannot verify the uploaded image.')
      status = current.status
    }
    if (status !== 'ready') throw new Error('The uploaded image is not ready for use.')
    return id
  }

  private async resolveId(model: string, signal?: AbortSignal): Promise<string> {
    if (model && model !== DEFAULT_MODEL_ID) return model
    if (!this.autoId) await this.listModels(signal)
    if (!this.autoId) throw new Error('Select an available Qoder model in the model menu.')
    return this.autoId
  }

  async ensureSelfHostedEnvironment(signal?: AbortSignal): Promise<string> {
    if (this.cachedEnvironmentId !== undefined) return this.cachedEnvironmentId
    this.provisioningEnv ??= (async () => {
      try {
        if (this.environmentId) {
          const env = await this.sdk.environments.retrieve(this.environmentId, {}, { signal: signal ?? null })
          if (env.archived_at || (env.config as { type?: string })?.type !== 'self_hosted') {
            throw new Error('Qoder Cloud Agents requires an active self_hosted environment')
          }
          this.cachedEnvironmentId = env.id
          return env.id
        }
        for await (const env of this.sdk.environments.list({ limit: 100 }, { signal: signal ?? null })) {
          const cfg = env.config as { type?: string } | null | undefined
          if (!env.archived_at && cfg?.type === 'self_hosted' && env.name === DEFAULT_SELF_HOSTED_ENV_NAME) {
            this.cachedEnvironmentId = env.id
            return env.id
          }
        }
        const created = await this.sdk.environments.create({
          name: DEFAULT_SELF_HOSTED_ENV_NAME,
          config: { type: 'self_hosted' } as unknown as Parameters<ManagedClient['environments']['create']>[0]['config'],
          metadata: { source: 'dsh-agent-qoder-cloud-agents' },
        }, postOptions(signal))
        if ((created.config as { type?: string })?.type !== 'self_hosted') throw new Error('Expected self_hosted environment')
        this.cachedEnvironmentId = created.id
        return created.id
      } finally {
        this.provisioningEnv = undefined
      }
    })()
    return this.call(signal, () => this.provisioningEnv!)
  }

  async ensureBaseAgent(modelHint: string, signal?: AbortSignal): Promise<string> {
    if (this.cachedBaseAgentId !== undefined) return this.cachedBaseAgentId
    this.provisioningAgent ??= (async () => {
      try {
        if (this.baseAgentId) {
          const agent = await this.sdk.agents.retrieve(this.baseAgentId, {}, { signal: signal ?? null })
          if (agent.archived_at) throw new Error('Qoder base agent is archived')
          checkTools(agent.tools, [])
          this.cachedBaseAgentId = agent.id
          return agent.id
        }
        for await (const agent of this.sdk.agents.list({ limit: 100 }, { signal: signal ?? null })) {
          if (!agent.archived_at && agent.name === DEFAULT_BASE_AGENT_NAME) {
            checkTools(agent.tools, [])
            this.cachedBaseAgentId = agent.id
            return agent.id
          }
        }
        const resolvedModel = modelHint || DEFAULT_MODEL_ID
        const created = await this.sdk.agents.create({
          name: DEFAULT_BASE_AGENT_NAME,
          description: 'Base kernel agent overridden per DeepSeek Harness session',
          model: resolvedModel,
          tools: [{ type: BUILTIN_AGENT_TOOLSET_TYPE, default_config: { enabled: false } }],
          metadata: { source: 'dsh-agent-qoder-cloud-agents' },
        }, postOptions(signal))
        checkTools(created.tools, [])
        this.cachedBaseAgentId = created.id
        return created.id
      } finally {
        this.provisioningAgent = undefined
      }
    })()
    return this.call(signal, () => this.provisioningAgent!)
  }

  async createKernelSession(input: CreateKernelSessionInput, signal?: AbortSignal): Promise<ManagedAgentsSession> {
    validateSessionTools(input.customTools, input.webOnly)
    const modelId = await this.resolveId(input.model, signal)
    const [environmentId, baseAgentId] = await Promise.all([
      this.ensureSelfHostedEnvironment(signal),
      this.ensureBaseAgent(modelId, signal),
    ])
    const created = await this.call(signal, () => this.sdk.sessions.create({
      environment_id: environmentId,
      agent: baseAgentId,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.environmentVariables === undefined ? {} : { environment_variables: input.environmentVariables }),
      metadata: {
        source: 'dsh-agent-qoder-cloud-agents',
        ...input.metadata,
      },
    }, postOptions(signal)))

    await input.onCreated?.(created.id)
    return this.updateKernelSessionAgent(created.id, {
      model: {
        id: modelId,
        ...(input.reasoningEffort === undefined ? {} : { effort: input.reasoningEffort }),
      },
      systemPrompt: input.systemPrompt,
      customTools: input.customTools,
      webOnly: input.webOnly,
    }, signal)
  }

  async updateKernelSessionAgent(
    sessionId: string,
    patch: UpdateKernelSessionAgentInput,
    signal?: AbortSignal,
  ): Promise<ManagedAgentsSession> {
    const agentPatch: ManagedAgentsSessionAgentUpdateParam = {}
    if (patch.webOnly || patch.customTools !== undefined) {
      agentPatch.tools = buildSessionTools(patch.customTools ?? [], patch.webOnly)
    }
    const modelId = patch.model && await this.resolveId(patch.model.id, signal)
    if (modelId) {
      agentPatch.model = buildModelConfig(modelId, patch.model?.effort)
    }
    if (patch.systemPrompt !== undefined) {
      agentPatch.system = patch.systemPrompt.length > 0 ? patch.systemPrompt : null
    }
    const body: SessionUpdateParams = {
      agent: agentPatch,
      ...(patch.model || patch.systemPrompt !== undefined ? { betas: ['session-agent-patch-2026-07-21'] } : {}),
    }
    const updated = await this.call(signal, () => this.sdk.sessions.update(sessionId, body, postOptions(signal)))
    if (patch.webOnly) checkChatTools(updated.agent)
    else if (patch.customTools) checkTools(updated.agent?.tools, patch.customTools)
    const model = updated.agent?.model
    if (modelId && (typeof model === 'string' ? model : model?.id) !== modelId) {
      throw new Error('Qoder did not apply the requested model')
    }
    if (patch.systemPrompt !== undefined && (updated.agent?.system ?? '') !== patch.systemPrompt) {
      throw new Error('Qoder did not apply the system prompt')
    }
    return updated
  }

  retrieveSession(sessionId: string, signal?: AbortSignal): Promise<ManagedAgentsSession> {
    return this.call(signal, () => this.sdk.sessions.retrieve(sessionId, {}, { signal: signal ?? null }))
  }

  async verifyBinding(sessionId: string, localId: string, signal: AbortSignal): Promise<void> {
    const session = await this.retrieveSession(sessionId, signal)
    if (session.archived_at || session.status === 'terminated' || session.metadata?.dsh_session_id !== localId ||
      (this.environmentId && this.environmentId !== session.environment_id) ||
      (this.baseAgentId && this.baseAgentId !== session.agent.id)) {
      throw new Error('Cannot resume this cloud session in the current workspace. Fork to continue separately.')
    }
    const env = await this.call(signal, () => this.sdk.environments.retrieve(session.environment_id, {}, { signal }))
    if (env.archived_at || (env.config as { type?: string })?.type !== 'self_hosted') {
      throw new Error('Refusing to resume outside an active self_hosted environment')
    }
  }

  async sendEvents(
    sessionId: string,
    events: readonly ManagedAgentsEventParamsUnion[],
    signal?: AbortSignal,
    idempotencyKey?: string,
  ): Promise<string | undefined> {
    const hasImage = events.some(e => 'content' in e && e.content?.some(block => block.type === 'image'))
    const response = await this.call(signal, () => this.sdk.sessions.events.send(
      sessionId,
      { events: [...events] },
      postOptions(signal, idempotencyKey),
    ), hasImage ? 'send image content' : undefined)
    return response.data?.[0]?.id
  }

  async *listSessionEvents(sessionId: string, afterId: string | undefined, signal: AbortSignal, types?: readonly string[]): AsyncGenerator<SessionEvent> {
    try {
      for await (const event of this.sdk.sessions.events.list(sessionId, {
        order: 'asc', limit: 100, after_id: afterId, types: types ? [...types] : undefined,
      }, { signal })) yield event
    } catch (error) {
      throw normalizeError(error, signal)
    }
  }

  async cancelSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    await this.call(signal, async () => {
      await this.sdk.sessions.cancel(sessionId, {}, postOptions(signal))
    })
  }

  async openSessionEventStream(
    sessionId: string,
    lastEventId: string | undefined,
    signal: AbortSignal,
  ): Promise<SessionEventStream> {
    const stream = await this.call(signal, () => this.sdk.sessions.events.streamEvents(
      sessionId,
      {
        event_deltas: ['agent.message', 'agent.thinking'],
        ...(lastEventId === undefined ? {} : { last_event_id: lastEventId }),
      },
      { signal, maxRetries: 0 },
    ))
    return {
      close: async () => { await stream.close() },
      async *[Symbol.asyncIterator]() {
        try {
          for await (const event of stream) {
            const record = event as SessionEvent
            const eventId = record.id || stream.lastEventID
            yield eventId ? { ...record, id: eventId } : record
          }
        } catch (error) {
          throw normalizeError(error, signal)
        }
      },
    }
  }

  async *streamSessionEvents(sessionId: string, lastEventId: string | undefined, signal: AbortSignal): AsyncGenerator<SessionEvent> {
    const stream = await this.openSessionEventStream(sessionId, lastEventId, signal)
    try { yield* stream } finally { await stream.close() }
  }

  private async call<T>(signal: AbortSignal | undefined, fn: () => Promise<T>, imageOperation?: string): Promise<T> {
    signal?.throwIfAborted()
    try {
      return await fn()
    } catch (error: unknown) {
      throw normalizeError(error, signal, imageOperation)
    }
  }
}

function postOptions(signal: AbortSignal | undefined, key?: string): { signal: AbortSignal | null; idempotencyKey: string } {
  return {
    signal: signal ?? null,
    idempotencyKey: key ?? randomUUID(),
  }
}

function normalizeError(error: unknown, signal: AbortSignal | undefined, imageOperation?: string): unknown {
  if (signal?.aborted) return signal.reason
  // The SDK's error (including its cause) may echo multipart or Base64 payloads.
  const safeMessage = imageOperation ? `Failed to ${imageOperation}.` : undefined
  if (error instanceof APIError && error.status !== undefined) {
    return new QoderCloudAgentsError(
      error.status,
      error.type ?? 'api_error',
      safeMessage ?? error.message,
      error.request_id ?? undefined,
      safeMessage ? undefined : { cause: error },
    )
  }
  return safeMessage ? new Error(safeMessage) : error
}
