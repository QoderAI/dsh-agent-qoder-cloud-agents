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
  type SessionNewParamsResourceUnion,
  type SessionUpdateParams,
} from 'qoder-cloud-agents-sdk/managed'
import { ProviderRequestId, type LlmFailure } from '@deepseek-ai/dsh-llm'
import { validateCustomTools } from './tools-bridge.ts'
import {
  QoderAgenticStorageHttpClient,
  type AgenticStorageClient,
} from './agentic-storage.ts'
import {
  AGENTIC_STORAGE_BETA_HEADER,
  AGENTIC_STORAGE_BUCKET_PROVIDER,
  BUILTIN_AGENT_TOOLSET_TYPE,
  CLOUD_WORKSPACE_BUCKET_MOUNT_NAME,
  DEFAULT_BASE_AGENT_NAME,
  DEFAULT_BASE_URL,
  DEFAULT_CLOUD_ENV_ID_KEYS,
  DEFAULT_CLOUD_ENV_NAME,
  DEFAULT_MODEL_ID,
  DEFAULT_SELF_HOSTED_ENV_NAME,
  PREFERRED_CLOUD_ENV_NAMES,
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
  readonly cloudEnvironmentId?: string
  readonly baseAgentId?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly fetch?: typeof fetch
  readonly maxRetries?: number
}

export interface CreateCloudSandboxSessionInput {
  readonly model: string
  readonly reasoningEffort?: string
  readonly systemPrompt: string
  readonly resources?: readonly SessionNewParamsResourceUnion[]
  readonly onCreated?: (id: string, cloudEnvironmentId: string) => Promise<void>
  readonly title?: string
  readonly metadata?: Record<string, string>
  readonly environmentVariables?: Record<string, string>
}

export interface EnsureCloudWorkspaceEnvironmentInput {
  readonly workspaceKey: string
  readonly environmentName: string
  readonly prefix: string
  readonly storageId?: string
}

export interface CreateCloudWorkspaceSessionInput {
  readonly model: string
  readonly reasoningEffort?: string
  readonly systemPrompt: string
  readonly workspaceKey: string
  readonly environmentName: string
  readonly prefix: string
  readonly storageId?: string
  readonly cloudEnvironmentId?: string
  readonly customTools?: readonly ManagedAgentsCustomToolParams[]
  readonly onCreated?: (id: string, cloudEnvironmentId: string, storageId: string) => Promise<void>
  readonly title?: string
  readonly metadata?: Record<string, string>
  readonly environmentVariables?: Record<string, string>
}

export interface UpdateCloudSandboxSessionAgentInput {
  readonly model?: { readonly id: string; readonly effort?: string }
  readonly systemPrompt?: string
  readonly customTools?: readonly ManagedAgentsCustomToolParams[]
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

const MODEL_AVAILABILITY_ERROR_RE = /Field 'model'\b|\bmodel\b[^.\n]*\b(?:available|enabled)\b/i

function isEnabledModel(model: ModelInfo): boolean {
  return model.is_enabled !== false && typeof model.id === 'string' && model.id.trim().length > 0
}

function isConfidentialModel(model: ModelInfo): boolean {
  return /confidential|机密/i.test(model.display_name ?? '')
}

function finitePriceFactor(model: ModelInfo): number {
  return typeof model.price_factor === 'number' && Number.isFinite(model.price_factor) && model.price_factor >= 0
    ? model.price_factor
    : Number.POSITIVE_INFINITY
}

/** The managed catalog may expose opaque mode IDs only. Prefer Auto/default/standard/economy tiers and lowest price_factor over high-tier or confidential routes. */
export function automaticModel(models: readonly ModelInfo[]): ModelInfo | undefined {
  const available = models.filter(isEnabledModel)
  if (available.length === 0) return undefined
  const nonConfidential = available.filter(m => !isConfidentialModel(m))
  const pool = nonConfidential.length > 0 ? nonConfidential : available
  let lowestCost = pool[0]!
  let bestFactor = finitePriceFactor(lowestCost)
  for (let i = 1; i < pool.length; i++) {
    const candidate = pool[i]!
    const factor = finitePriceFactor(candidate)
    if (factor < bestFactor) {
      lowestCost = candidate
      bestFactor = factor
    }
  }
  return available.find(m => m.id === DEFAULT_MODEL_ID)
    ?? available.find(m => /\bauto\b|自动/i.test(m.display_name ?? ''))
    ?? available.find(m => (m as ModelInfo & { is_default?: boolean }).is_default === true && !isConfidentialModel(m))
    ?? available.find(m => m.id === 'standard' || /\bstandard\b|基础/i.test(m.display_name ?? ''))
    ?? available.find(m => /^(?:efficient|lite|fast)$/i.test(m.id) || /\b(?:efficient|lite|fast)\b|轻量|极速|快速/i.test(m.display_name ?? ''))
    ?? lowestCost
}

/** Match a requested model identifier against enabled catalog entries by ID or display_name. */
export function matchCatalogModel(models: readonly ModelInfo[], requested: string): ModelInfo | undefined {
  const needle = requested.trim()
  if (!needle) return undefined
  const available = models.filter(isEnabledModel)
  const lower = needle.toLowerCase()
  return available.find(m => m.id === needle)
    ?? available.find(m => m.id.toLowerCase() === lower)
    ?? available.find(m => m.display_name?.trim() === needle)
    ?? available.find(m => m.display_name?.trim().toLowerCase() === lower)
}

/** Order enabled catalog candidates for fallback when a requested model is unavailable or rejected. */
export function orderedCatalogModels(models: readonly ModelInfo[], requested?: string): readonly ModelInfo[] {
  const available = models.filter(isEnabledModel)
  if (available.length === 0) return []
  const ordered: ModelInfo[] = []
  const push = (item: ModelInfo | undefined): void => {
    if (item !== undefined && !ordered.some(existing => existing.id === item.id)) ordered.push(item)
  }
  if (requested && requested.trim().toLowerCase() !== DEFAULT_MODEL_ID) {
    push(matchCatalogModel(available, requested))
  }
  push(automaticModel(available))
  for (const item of available) {
    if (!isConfidentialModel(item)) push(item)
  }
  for (const item of available) push(item)
  return ordered
}

function compatibleEffort(model: ModelInfo | undefined, effort: string | undefined): string | undefined {
  if (effort === undefined) return undefined
  return model?.efforts?.includes(effort as never) ? effort : undefined
}

function isModelRejectionError(error: unknown): boolean {
  if (error instanceof APIError) {
    return error.status === 400
      && (error.type === undefined || error.type === 'invalid_request_error')
      && MODEL_AVAILABILITY_ERROR_RE.test(error.message)
  }
  if (error instanceof QoderCloudAgentsError) {
    return error.status === 400
      && error.errorType === 'invalid_request_error'
      && MODEL_AVAILABILITY_ERROR_RE.test(error.message)
  }
  return false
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
  /** Upload a generic file (e.g. handoff workspace archive or helper script) for resource mounting. */
  uploadFile?(file: { data: Uint8Array; name: string; mediaType?: string }, signal?: AbortSignal): Promise<string>
  /** Download raw bytes of an uploaded or artifact-delivered file (`file_...`). */
  downloadFile?(fileId: string, signal?: AbortSignal): Promise<Uint8Array>
  /** Best-effort file deletion after handoff artifacts have been consumed. */
  deleteFile?(fileId: string, signal?: AbortSignal): Promise<void>
  createKernelSession(input: CreateKernelSessionInput, signal?: AbortSignal): Promise<ManagedAgentsSession>
  updateKernelSessionAgent(
    sessionId: string,
    patch: UpdateKernelSessionAgentInput,
    signal?: AbortSignal,
  ): Promise<ManagedAgentsSession>
  /** Create an autonomous cloud-container session (`agent_toolset_20260401` enabled) for laptop-closed handoff. */
  createCloudSandboxSession?(
    input: CreateCloudSandboxSessionInput,
    signal?: AbortSignal,
  ): Promise<ManagedAgentsSession & { readonly cloudEnvironmentId: string }>
  /** Stage 3 Agentic Storage client for zero-sandbox workspace file sync. */
  readonly agenticStorage?: AgenticStorageClient
  /** Provision or reuse the per-workspace cloud environment mounting `/mnt/buckets/workspace`. */
  ensureCloudWorkspaceEnvironment?(
    input: EnsureCloudWorkspaceEnvironmentInput,
    signal?: AbortSignal,
  ): Promise<{ readonly environmentId: string; readonly storageId: string }>
  /** Create a cloud workspace session sharing `workspaces/<workspaceKey>/` at `/mnt/buckets/workspace`. */
  createCloudWorkspaceSession?(
    input: CreateCloudWorkspaceSessionInput,
    signal?: AbortSignal,
  ): Promise<ManagedAgentsSession & { readonly cloudEnvironmentId: string; readonly storageId: string }>
  updateCloudSandboxSessionAgent?(
    sessionId: string,
    patch: UpdateCloudSandboxSessionAgentInput,
    signal?: AbortSignal,
  ): Promise<ManagedAgentsSession>
  retrieveSession(sessionId: string, signal?: AbortSignal): Promise<ManagedAgentsSession>
  archiveSession?(sessionId: string, signal?: AbortSignal): Promise<void>
  verifyBinding?(
    sessionId: string,
    localId: string,
    signal: AbortSignal,
    expectedEnvType?: 'self_hosted' | 'cloud',
  ): Promise<void>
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

function checkCloudSandboxTools(
  value: unknown,
  expectedCustom: readonly ManagedAgentsCustomToolParams[] = [],
): void {
  if (!Array.isArray(value)) throw new Error('Missing Qoder cloud sandbox tool snapshot')
  const builtins = value.filter(tool => tool.type === BUILTIN_AGENT_TOOLSET_TYPE)
  if (builtins.length !== 1 || builtins[0].default_config?.enabled === false) {
    throw new Error('The remote built-in toolset must be enabled for cloud sandbox handoff')
  }
  const customTools = value.filter(tool => tool.type === 'custom')
  if (expectedCustom.length === 0) {
    if (customTools.length > 0) {
      throw new Error('Cloud sandbox handoff session cannot expose host-dependent custom tools')
    }
    return
  }
  const customNames = new Set(customTools.map(tool => tool.name))
  if (customTools.length !== expectedCustom.length || expectedCustom.some(tool => !customNames.has(tool.name))) {
    throw new Error('Unexpected custom tools in Qoder hybrid cloud workspace session snapshot')
  }
}

export class QoderCloudAgentsClient implements QoderCloudAgentsTransport {
  private autoId: string | undefined
  private catalogModels: readonly ModelInfo[] | undefined
  private readonly sdk: ManagedClient
  readonly agenticStorage: AgenticStorageClient
  private readonly rawBaseURL: string
  private readonly rawToken: string
  private readonly rawExtraHeaders: Readonly<Record<string, string>>
  private readonly rawFetch: typeof fetch
  private cachedEnvironmentId: string | undefined
  private cachedCloudEnvironmentId: string | undefined
  private cachedBaseAgentId: string | undefined
  private readonly cachedWorkspaceEnvs = new Map<string, string>()
  private readonly provisioningWorkspaceEnvs = new Map<string, Promise<string>>()
  private provisioningEnv: Promise<string> | undefined
  private provisioningCloudEnv: Promise<string> | undefined
  private provisioningAgent: Promise<string> | undefined

  private readonly environmentId?: string
  private readonly cloudEnvironmentId?: string
  private readonly baseAgentId?: string

  constructor(options: QoderCloudAgentsClientOptions) {
    this.environmentId = options.environmentId
    this.cloudEnvironmentId = options.cloudEnvironmentId
    this.baseAgentId = options.baseAgentId
    this.rawBaseURL = (options.baseURL ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
    this.rawToken = options.token
    this.rawExtraHeaders = options.headers ?? {}
    this.rawFetch = options.fetch ?? globalThis.fetch
    this.agenticStorage = new QoderAgenticStorageHttpClient({
      token: options.token,
      baseURL: this.rawBaseURL,
      headers: options.headers,
      fetch: options.fetch,
    })
    this.sdk = new ManagedClient({
      pat: options.token,
      baseURL: this.rawBaseURL,
      maxRetries: options.maxRetries ?? 2,
      ...(options.headers === undefined ? {} : { defaultHeaders: options.headers }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })
  }

  async listModels(signal?: AbortSignal): Promise<readonly ModelInfo[]> {
    return this.call(signal, async () => {
      const models: ModelInfo[] = []
      for await (const item of this.sdk.models.list({}, { signal: signal ?? null })) {
        if (isEnabledModel(item)) models.push(item)
      }
      this.catalogModels = models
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

  async uploadFile(
    { data, name, mediaType = 'application/octet-stream' }: { data: Uint8Array; name: string; mediaType?: string },
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted()
    if (!data.byteLength) throw new Error('Cannot upload an empty handoff file.')
    const safeName = name.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 96) || 'handoff.bin'
    const uploaded = await this.call(
      signal,
      () => this.sdk.files.upload({ file: { data, name: safeName, type: mediaType } }, postOptions(signal)),
    )
    const { id } = uploaded
    if (typeof id !== 'string' || !/^file_[\w-]+$/.test(id)) {
      throw new Error('Qoder did not return a valid file ID.')
    }
    if (uploaded.status !== undefined && uploaded.status !== 'ready') {
      let status = uploaded.status
      for (let i = 0; i < 8 && (status === 'processing' || status === 'pending'); i++) {
        await sleep(Math.min(250 * 2 ** i, 2000), undefined, { signal }).catch(error => {
          signal?.throwIfAborted()
          throw error
        })
        const current = await this.call(
          signal,
          () => this.sdk.files.getMetadata(id, {}, { signal: signal ?? null }),
        )
        status = current.status ?? 'ready'
      }
      if (status !== 'ready') throw new Error(`Uploaded file ${id} is not ready (status: ${status}).`)
    }
    return id
  }

  async downloadFile(fileId: string, signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted()
    const response = await this.call(
      signal,
      () => this.sdk.files.download(fileId, {}, { signal: signal ?? null }),
    )
    const arrayBuffer = await response.arrayBuffer()
    return new Uint8Array(arrayBuffer)
  }

  async deleteFile(fileId: string, signal?: AbortSignal): Promise<void> {
    await this.call(signal, async () => {
      await this.sdk.files.delete(fileId, {}, postOptions(signal))
    })
  }

  async archiveSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    await this.call(signal, async () => {
      await this.sdk.sessions.archive(sessionId, {}, postOptions(signal))
    })
  }

  private async resolveRequestedModel(
    model: string,
    effort?: string,
    signal?: AbortSignal,
  ): Promise<{ readonly id: string; readonly effort?: string }> {
    const trimmed = model.trim()
    if (!trimmed || trimmed.toLowerCase() === DEFAULT_MODEL_ID) {
      if (!this.autoId) await this.listModels(signal)
      if (!this.autoId) throw new Error('Select an available Qoder model in the model menu.')
      return { id: this.autoId, ...(effort === undefined ? {} : { effort }) }
    }
    if (this.catalogModels !== undefined && this.catalogModels.length > 0) {
      let matched = matchCatalogModel(this.catalogModels, trimmed)
      if (matched === undefined) {
        const refreshed = await this.listModels(signal)
        matched = matchCatalogModel(refreshed, trimmed)
      }
      if (matched !== undefined) {
        return { id: matched.id, ...(effort === undefined ? {} : { effort }) }
      }
      const fallback = automaticModel(this.catalogModels)
      if (fallback !== undefined) {
        const safeEffort = compatibleEffort(fallback, effort)
        return { id: fallback.id, ...(safeEffort === undefined ? {} : { effort: safeEffort }) }
      }
    }
    return { id: trimmed, ...(effort === undefined ? {} : { effort }) }
  }

  private async loadFallbackCandidates(
    requested: string | undefined,
    excludeId: string,
    signal?: AbortSignal,
  ): Promise<readonly ModelInfo[]> {
    try {
      const models = await this.listModels(signal)
      return orderedCatalogModels(models, requested).filter(item => item.id !== excludeId)
    } catch (error: unknown) {
      signal?.throwIfAborted()
      if (error instanceof QoderCloudAgentsError && (error.status === 401 || error.status === 403)) {
        throw error
      }
      return []
    }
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

  async ensureCloudEnvironment(signal?: AbortSignal): Promise<string> {
    if (this.cachedCloudEnvironmentId !== undefined) return this.cachedCloudEnvironmentId
    this.provisioningCloudEnv ??= (async () => {
      try {
        const configuredId = this.cloudEnvironmentId
          ?? DEFAULT_CLOUD_ENV_ID_KEYS.map(key => process.env[key]?.trim()).find(Boolean)
        if (configuredId) {
          const env = await this.sdk.environments.retrieve(configuredId, {}, { signal: signal ?? null })
          if (env.archived_at || (env.config as { type?: string })?.type === 'self_hosted') {
            throw new Error(`Configured cloud environment "${configuredId}" is archived or self_hosted`)
          }
          this.cachedCloudEnvironmentId = env.id
          return env.id
        }
        const cloudEnvs: Array<{ id: string; name: string }> = []
        for await (const env of this.sdk.environments.list({ limit: 100 }, { signal: signal ?? null })) {
          const cfg = env.config as { type?: string } | null | undefined
          if (!env.archived_at && cfg?.type !== 'self_hosted') {
            cloudEnvs.push({ id: env.id, name: env.name })
          }
        }
        for (const preferred of PREFERRED_CLOUD_ENV_NAMES) {
          const hit = cloudEnvs.find(env => env.name === preferred)
          if (hit !== undefined) {
            this.cachedCloudEnvironmentId = hit.id
            return hit.id
          }
        }
        if (cloudEnvs.length > 0) {
          this.cachedCloudEnvironmentId = cloudEnvs[0]!.id
          return cloudEnvs[0]!.id
        }
        const created = await this.sdk.environments.create({
          name: DEFAULT_CLOUD_ENV_NAME,
          config: { type: 'cloud', networking: { type: 'unrestricted' } },
          metadata: { source: 'dsh-agent-qoder-cloud-agents' },
        }, postOptions(signal))
        this.cachedCloudEnvironmentId = created.id
        return created.id
      } finally {
        this.provisioningCloudEnv = undefined
      }
    })()
    return this.call(signal, () => this.provisioningCloudEnv!)
  }

  async ensureBaseAgent(modelHint = DEFAULT_MODEL_ID, signal?: AbortSignal): Promise<string> {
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
        const createBaseAgent = (candidateModel: string) => this.sdk.agents.create({
          name: DEFAULT_BASE_AGENT_NAME,
          description: 'Base kernel agent overridden per DeepSeek Harness session',
          model: candidateModel,
          tools: [{ type: BUILTIN_AGENT_TOOLSET_TYPE, default_config: { enabled: false } }],
          metadata: { source: 'dsh-agent-qoder-cloud-agents' },
        }, postOptions(signal))

        const resolvedModel = (await this.resolveRequestedModel(modelHint || DEFAULT_MODEL_ID, undefined, signal)).id
        let created
        try {
          created = await createBaseAgent(resolvedModel)
        } catch (error: unknown) {
          if (!isModelRejectionError(error)) throw error
          const candidates = await this.loadFallbackCandidates(modelHint, resolvedModel, signal)
          let lastError: unknown = error
          for (const candidate of candidates) {
            try {
              created = await createBaseAgent(candidate.id)
              if (this.autoId === resolvedModel) this.autoId = candidate.id
              break
            } catch (retryError: unknown) {
              if (!isModelRejectionError(retryError)) throw retryError
              lastError = retryError
            }
          }
          if (!created) throw lastError
        }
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
    const resolvedModel = await this.resolveRequestedModel(input.model, input.reasoningEffort, signal)
    const [environmentId, baseAgentId] = await Promise.all([
      this.ensureSelfHostedEnvironment(signal),
      this.ensureBaseAgent(resolvedModel.id, signal),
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
      model: resolvedModel,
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
    const resolvedModel = patch.model && await this.resolveRequestedModel(patch.model.id, patch.model.effort, signal)
    let appliedModelId = resolvedModel?.id
    if (resolvedModel) {
      agentPatch.model = buildModelConfig(resolvedModel.id, resolvedModel.effort)
    }
    if (patch.systemPrompt !== undefined) {
      agentPatch.system = patch.systemPrompt.length > 0 ? patch.systemPrompt : null
    }
    const betas = patch.model || patch.systemPrompt !== undefined ? ['session-agent-patch-2026-07-21'] : undefined
    const sendUpdate = (modelOverride?: ManagedAgentsModelConfigParams) => {
      const body: SessionUpdateParams = {
        agent: modelOverride === undefined ? agentPatch : { ...agentPatch, model: modelOverride },
        ...(betas === undefined ? {} : { betas }),
      }
      return this.call(signal, () => this.sdk.sessions.update(sessionId, body, postOptions(signal)))
    }

    let updated: ManagedAgentsSession
    try {
      updated = await sendUpdate()
    } catch (error: unknown) {
      if (!resolvedModel || !isModelRejectionError(error)) throw error
      const candidates = await this.loadFallbackCandidates(patch.model?.id, resolvedModel.id, signal)
      let lastError: unknown = error
      let recovered: ManagedAgentsSession | undefined
      for (const candidate of candidates) {
        const effort = candidate.id === patch.model?.id
          ? patch.model?.effort
          : compatibleEffort(candidate, patch.model?.effort)
        try {
          recovered = await sendUpdate(buildModelConfig(candidate.id, effort))
          appliedModelId = candidate.id
          if (this.autoId === resolvedModel.id) this.autoId = candidate.id
          break
        } catch (retryError: unknown) {
          if (!isModelRejectionError(retryError)) throw retryError
          lastError = retryError
        }
      }
      if (!recovered) throw lastError
      updated = recovered
    }
    if (patch.webOnly) checkChatTools(updated.agent)
    else if (patch.customTools) checkTools(updated.agent?.tools, patch.customTools)
    const model = updated.agent?.model
    if (appliedModelId && (typeof model === 'string' ? model : model?.id) !== appliedModelId) {
      throw new Error('Qoder did not apply the requested model')
    }
    if (patch.systemPrompt !== undefined && (updated.agent?.system ?? '') !== patch.systemPrompt) {
      throw new Error('Qoder did not apply the system prompt')
    }
    return updated
  }

  async createCloudSandboxSession(
    input: CreateCloudSandboxSessionInput,
    signal?: AbortSignal,
  ): Promise<ManagedAgentsSession & { readonly cloudEnvironmentId: string }> {
    const resolvedModel = await this.resolveRequestedModel(input.model, input.reasoningEffort, signal)
    const [cloudEnvironmentId, baseAgentId] = await Promise.all([
      this.ensureCloudEnvironment(signal),
      this.ensureBaseAgent(resolvedModel.id, signal),
    ])
    const created = await this.call(signal, () => this.sdk.sessions.create({
      environment_id: cloudEnvironmentId,
      agent: baseAgentId,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.resources === undefined || input.resources.length === 0 ? {} : { resources: [...input.resources] }),
      ...(input.environmentVariables === undefined ? {} : { environment_variables: input.environmentVariables }),
      metadata: {
        source: 'dsh-agent-qoder-cloud-agents',
        execution_mode: 'cloud_handoff',
        ...input.metadata,
      },
    }, postOptions(signal)))

    await input.onCreated?.(created.id, cloudEnvironmentId)
    const updated = await this.updateCloudSandboxSessionAgent(created.id, {
      model: resolvedModel,
      systemPrompt: input.systemPrompt,
    }, signal)
    return Object.assign(updated, { cloudEnvironmentId })
  }

  async ensureCloudWorkspaceEnvironment(
    input: EnsureCloudWorkspaceEnvironmentInput,
    signal?: AbortSignal,
  ): Promise<{ readonly environmentId: string; readonly storageId: string }> {
    const storageId = input.storageId ?? (await this.agenticStorage.ensureWorkspaceStoragePool(signal)).id
    const normalizedPrefix = input.prefix.replace(/^\/+|\/+$/g, '') + '/'
    const cacheKey = `${storageId}:${normalizedPrefix}`
    const cachedEnvId = this.cachedWorkspaceEnvs.get(cacheKey)
    if (cachedEnvId) {
      return { environmentId: cachedEnvId, storageId }
    }
    let pending = this.provisioningWorkspaceEnvs.get(cacheKey)
    if (!pending) {
      pending = (async () => {
        try {
          const matchesTargetMount = (cfgRaw: unknown): boolean => {
            if (!cfgRaw || typeof cfgRaw !== 'object') return false
            const cfg = cfgRaw as {
              type?: string
              runtime_mode?: string
              storage?: { buckets?: Array<Record<string, unknown>> }
            }
            if (cfg.type !== 'cloud' || cfg.runtime_mode === 'shared') return false
            const buckets = cfg.storage?.buckets
            if (!Array.isArray(buckets)) return false
            return buckets.some(
              b =>
                b.name === CLOUD_WORKSPACE_BUCKET_MOUNT_NAME &&
                b.provider === AGENTIC_STORAGE_BUCKET_PROVIDER &&
                b.storage_id === storageId &&
                (String(b.prefix ?? '').replace(/^\/+|\/+$/g, '') + '/') === normalizedPrefix &&
                b.access === 'read_write',
            )
          }

          for await (const env of this.sdk.environments.list({ limit: 100 }, { signal: signal ?? null })) {
            if (env.archived_at) continue
            if (matchesTargetMount(env.config)) {
              this.cachedWorkspaceEnvs.set(cacheKey, env.id)
              return env.id
            }
          }

          const createRes = await this.rawFetch(`${this.rawBaseURL}/environments`, {
            method: 'POST',
            headers: {
              ...this.rawExtraHeaders,
              Authorization: `Bearer ${this.rawToken}`,
              'x-qoder-beta': AGENTIC_STORAGE_BETA_HEADER,
              'Idempotency-Key': randomUUID(),
              Accept: 'application/json',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              name: input.environmentName,
              description: `Synchronized cloud workspace environment for ${input.workspaceKey}`,
              config: {
                type: 'cloud',
                networking: { type: 'unrestricted' },
                storage: {
                  buckets: [
                    {
                      name: CLOUD_WORKSPACE_BUCKET_MOUNT_NAME,
                      provider: AGENTIC_STORAGE_BUCKET_PROVIDER,
                      storage_id: storageId,
                      prefix: normalizedPrefix,
                      access: 'read_write',
                    },
                  ],
                },
              },
              metadata: {
                source: 'dsh-agent-qoder-cloud-agents',
                dsh_workspace_key: input.workspaceKey,
                storage_id: storageId,
                storage_prefix: normalizedPrefix,
              },
            }),
            signal,
          })

          if (!createRes.ok) {
            const errText = await createRes.text().catch(() => '')
            let errType = 'api_error'
            let errMsg = `${createRes.status} ${createRes.statusText}`
            let reqId: string | undefined
            if (errText) {
              try {
                const parsed = JSON.parse(errText) as {
                  error?: { type?: string; message?: string }
                  request_id?: string
                }
                if (parsed?.error?.message) {
                  errType = parsed.error.type ?? errType
                  errMsg = parsed.error.message
                  reqId = parsed.request_id
                }
              } catch {
                errMsg = errText.slice(0, 300)
              }
            }
            throw new QoderCloudAgentsError(createRes.status, errType, errMsg, reqId)
          }

          const created = (await createRes.json()) as { id: string }
          if (!created?.id) throw new Error('Qoder Cloud Agents did not return an environment ID.')
          this.cachedWorkspaceEnvs.set(cacheKey, created.id)
          return created.id
        } finally {
          this.provisioningWorkspaceEnvs.delete(cacheKey)
        }
      })()
      this.provisioningWorkspaceEnvs.set(cacheKey, pending)
    }
    const environmentId = await this.call(signal, () => pending!)
    return { environmentId, storageId }
  }

  async createCloudWorkspaceSession(
    input: CreateCloudWorkspaceSessionInput,
    signal?: AbortSignal,
  ): Promise<ManagedAgentsSession & { readonly cloudEnvironmentId: string; readonly storageId: string }> {
    const resolvedModel = await this.resolveRequestedModel(input.model, input.reasoningEffort, signal)
    const [envInfo, baseAgentId] = await Promise.all([
      input.cloudEnvironmentId && input.storageId
        ? Promise.resolve({ environmentId: input.cloudEnvironmentId, storageId: input.storageId })
        : this.ensureCloudWorkspaceEnvironment(
            {
              workspaceKey: input.workspaceKey,
              environmentName: input.environmentName,
              prefix: input.prefix,
              storageId: input.storageId,
            },
            signal,
          ),
      this.ensureBaseAgent(resolvedModel.id, signal),
    ])
    const created = await this.call(signal, () =>
      this.sdk.sessions.create(
        {
          environment_id: envInfo.environmentId,
          agent: baseAgentId,
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.environmentVariables === undefined
            ? {}
            : { environment_variables: input.environmentVariables }),
          metadata: {
            source: 'dsh-agent-qoder-cloud-agents',
            execution_mode: 'cloud_workspace',
            dsh_workspace_key: input.workspaceKey,
            storage_id: envInfo.storageId,
            storage_prefix: input.prefix,
            ...input.metadata,
          },
        },
        postOptions(signal),
      ),
    )

    await input.onCreated?.(created.id, envInfo.environmentId, envInfo.storageId)
    const updated = await this.updateCloudSandboxSessionAgent(
      created.id,
      {
        model: resolvedModel,
        systemPrompt: input.systemPrompt,
        ...(input.customTools !== undefined ? { customTools: input.customTools } : {}),
      },
      signal,
    )
    return Object.assign(updated, {
      cloudEnvironmentId: envInfo.environmentId,
      storageId: envInfo.storageId,
    })
  }

  async updateCloudSandboxSessionAgent(
    sessionId: string,
    patch: UpdateCloudSandboxSessionAgentInput,
    signal?: AbortSignal,
  ): Promise<ManagedAgentsSession> {
    const customTools = patch.customTools ?? []
    if (customTools.length > 0) validateCustomTools(customTools)
    const agentPatch: ManagedAgentsSessionAgentUpdateParam = {
      tools: [
        {
          type: BUILTIN_AGENT_TOOLSET_TYPE,
          default_config: { enabled: true, permission_policy: { type: 'always_allow' } },
        },
        ...customTools,
      ],
    }
    const resolvedModel = patch.model && await this.resolveRequestedModel(patch.model.id, patch.model.effort, signal)
    let appliedModelId = resolvedModel?.id
    if (resolvedModel) {
      agentPatch.model = buildModelConfig(resolvedModel.id, resolvedModel.effort)
    }
    if (patch.systemPrompt !== undefined) {
      agentPatch.system = patch.systemPrompt.length > 0 ? patch.systemPrompt : null
    }
    const betas = patch.model || patch.systemPrompt !== undefined ? ['session-agent-patch-2026-07-21'] : undefined
    const sendUpdate = (modelOverride?: ManagedAgentsModelConfigParams) => {
      const body: SessionUpdateParams = {
        agent: modelOverride === undefined ? agentPatch : { ...agentPatch, model: modelOverride },
        ...(betas === undefined ? {} : { betas }),
      }
      return this.call(signal, () => this.sdk.sessions.update(sessionId, body, postOptions(signal)))
    }

    let updated: ManagedAgentsSession
    try {
      updated = await sendUpdate()
    } catch (error: unknown) {
      if (!resolvedModel || !isModelRejectionError(error)) throw error
      const candidates = await this.loadFallbackCandidates(patch.model?.id, resolvedModel.id, signal)
      let lastError: unknown = error
      let recovered: ManagedAgentsSession | undefined
      for (const candidate of candidates) {
        const effort = candidate.id === patch.model?.id
          ? patch.model?.effort
          : compatibleEffort(candidate, patch.model?.effort)
        try {
          recovered = await sendUpdate(buildModelConfig(candidate.id, effort))
          appliedModelId = candidate.id
          if (this.autoId === resolvedModel.id) this.autoId = candidate.id
          break
        } catch (retryError: unknown) {
          if (!isModelRejectionError(retryError)) throw retryError
          lastError = retryError
        }
      }
      if (!recovered) throw lastError
      updated = recovered
    }
    checkCloudSandboxTools(updated.agent?.tools, customTools)
    const model = updated.agent?.model
    if (appliedModelId && (typeof model === 'string' ? model : model?.id) !== appliedModelId) {
      throw new Error('Qoder did not apply the requested model')
    }
    return updated
  }

  retrieveSession(sessionId: string, signal?: AbortSignal): Promise<ManagedAgentsSession> {
    return this.call(signal, () => this.sdk.sessions.retrieve(sessionId, {}, { signal: signal ?? null }))
  }

  async verifyBinding(
    sessionId: string,
    localId: string,
    signal: AbortSignal,
    expectedEnvType: 'self_hosted' | 'cloud' = 'self_hosted',
  ): Promise<void> {
    const session = await this.retrieveSession(sessionId, signal)
    if (
      session.archived_at ||
      session.status === 'terminated' ||
      session.metadata?.dsh_session_id !== localId ||
      (expectedEnvType === 'self_hosted' && this.environmentId && this.environmentId !== session.environment_id) ||
      (this.baseAgentId && this.baseAgentId !== session.agent.id)
    ) {
      throw new Error('Cannot resume this cloud session in the current workspace. Fork to continue separately.')
    }
    const env = await this.call(signal, () => this.sdk.environments.retrieve(session.environment_id, {}, { signal }))
    const actualType = (env.config as { type?: string })?.type
    if (env.archived_at) {
      throw new Error('Refusing to resume an archived Qoder environment')
    }
    if (expectedEnvType === 'self_hosted' && actualType !== 'self_hosted') {
      throw new Error('Refusing to resume outside an active self_hosted environment')
    }
    if (expectedEnvType === 'cloud' && actualType === 'self_hosted') {
      throw new Error('Refusing to resume cloud handoff session on a self_hosted environment')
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
