/**
 * `dsh-agent-qoder-cloud-agents` — Cordis service plugin that replaces `@deepseek-ai/dsh-agent-loop`
 * (`ctx.agentLoop` + `ctx.agents.setFactory`) with the Qoder Cloud Agents kernel driver while keeping
 * all DeepSeek Harness native tools, approvals, hooks, UI surfaces, and session projections running locally.
 *
 * @module dsh-agent-qoder-cloud-agents
 */

import { randomUUID } from 'node:crypto'
import { Context, Service, type FiberState, type Volatile } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import {
  modelSelectionProjectionDefinition,
  type Agent,
  type AgentFactory,
  type AgentHandle,
  type AgentOptions,
  type AgentSetup,
  type CreateAgentFromDataOptions,
  type CreateAgentOptions,
  type ModelSelection,
  type ModelSelectionProjectionState,
  type ResumeAgentOptions,
  type SessionStartSource,
} from '@deepseek-ai/dsh-agent'
import {
  INVALID_CREDENTIAL_CODE,
  LlmError,
  ReasoningEffortId,
  errorChain,
} from '@deepseek-ai/dsh-llm'
import type { Session, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import { SessionPreparation } from '@deepseek-ai/dsh-session-store'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import {
  AGENTIC_STORAGE_BETA_HEADER,
  AGENTIC_STORAGE_BUCKET_PROVIDER,
  CLOUD_WORKSPACE_BUCKET_MOUNT_NAME,
  CLOUD_WORKSPACE_MOUNT_DIR,
  CLOUD_WORKSPACE_PRESET_ID,
  DEFAULT_AGENTIC_STORAGE_POOL_NAME,
  DEFAULT_BASE_URL,
  DEFAULT_BASE_URL_ENV_KEYS,
  DEFAULT_CLOUD_ENV_NAME,
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  DEFAULT_MODEL_ID,
  DEFAULT_PAT_ENV_KEYS,
  DEFAULT_SANDBOX_DIR_CACHE_TTL_MS,
  DEFAULT_VFS_WRITEBACK_BARRIER_MS,
  PREFERRED_CLOUD_ENV_NAMES,
  QODER_CLOUD_AGENTS_PROVIDER,
} from './constants.ts'
import {
  QoderAgenticStorageHttpClient,
  encodeStorageSubpath,
  normalizeETag,
  type AgenticStorageClient,
  type AgenticStorageDirectoryPage,
  type AgenticStorageEntry,
  type AgenticStorageRemoteFile,
  type AgenticStorageSpace,
} from './agentic-storage.ts'
import {
  CLOUD_CONFLICT_SUFFIX,
  CLOUD_WORKSPACE_METADATA_FILENAME,
  CloudWorkspaceCoordinator,
  CloudWorkspaceCoordinatorRegistry,
  MAX_AGENTIC_STORAGE_OBJECT_PATH_BYTES,
  MAX_CLOUD_WORKSPACE_SINGLE_FILE_BYTES,
  WorkspaceSyncStateStore,
  deriveCloudWorkspaceIdentity,
  reconcileCloudWorkspace,
  shouldExcludeSyncPath,
  type CloudWorkspaceBindingInfo,
  type CloudWorkspaceIdentity,
  type CloudWorkspaceSyncSummary,
  type SyncDirection,
  type WorkspacePrefixBindingRecord,
  type WorkspaceSyncManifest,
} from './cloud-workspace-sync.ts'
import {
  CloudWorkspaceCatalogManager,
  QoderCloudWorkspacesRemoteService,
  defaultCloudWorkspacesMirrorRoot,
  normalizeCloudWorkspaceName,
  type BoundCloudWorkspacesResult,
  type CloudWorkspaceCatalogEntry,
  type CloudWorkspaceCatalogResult,
  type HostWorkspaceEntityLike,
  type HostWorkspaceRegistryLike,
  type OpenCloudWorkspaceInput,
  type OpenCloudWorkspaceResult,
} from './cloud-workspace-catalog.ts'
import {
  QoderCloudAgentsClient,
  QoderCloudAgentsError,
  type CreateCloudSandboxSessionInput,
  type CreateCloudWorkspaceSessionInput,
  type EnsureCloudWorkspaceEnvironmentInput,
  type QoderCloudAgentsTransport,
  type UpdateCloudSandboxSessionAgentInput,
} from './client.ts'
import {
  QoderCloudAgent,
  type CloudWorkspaceStatusView,
  type CloudWorkspaceSyncOutcome,
  type HandoffSyncOutcome,
  type HandoffToCloudOutcome,
  type HandoffToLocalOutcome,
} from './agent.ts'
import { creditsProjection, type CreditsState } from './credits.ts'
import { executeBrowserCommand, registerBrowserCommand } from './browser-command.ts'
import {
  COMPUTER_USE_SKILL_NAME,
  CUA_PROMPT_SECTION_NAME,
  CUA_RAW_TOOL_NAME,
  CUA_RUN_CODE_TOOL_NAME,
  MAX_CLOUD_CUA_PROMPT_SUPPLEMENT_CHARS,
  executeCuaCommand,
  extractHostCuaPromptSupplement,
  inspectHostComputerUseStatus,
  isHostCuaToolName,
  registerCuaCommand,
  releaseHostCuaHeldInputsBestEffort,
  resetHostCuaProgramEnvironment,
  type CuaSystemPermissionStatus,
  type HostComputerUseStatusSummary,
} from './local-cua.ts'
import { registerHandoffCommand } from './handoff-command.ts'
import { executeWorkspaceCommand, registerWorkspaceCommand } from './workspace-command.ts'
import {
  BROWSER_ALLOW_HOSTS_ENV_KEY,
  BROWSER_CDP_URL_ENV_KEY,
  BROWSER_EXECUTABLE_ENV_KEY,
  BROWSER_PROFILE_DIR_ENV_KEY,
  CdpConnection,
  LOCAL_BROWSER_TOOL_NAME,
  LocalBrowserManager,
  createLocalBrowserToolDefinition,
  defaultBrowserProfileDir,
  detectLocalChromiumExecutable,
  formatSnapshotMarkdown,
  installLocalBrowserApprovalPolicy,
  matchesHostPattern,
  parseAllowedHostPatterns,
  validateNavigableUrl,
  validateSafeEvaluateExpression,
  type InteractiveElementSnapshot,
  type LocalBrowserManagerOptions,
  type LocalBrowserMode,
  type LocalBrowserStatusSummary,
  type LocalBrowserTabInfo,
  type PageDomSnapshot,
  type WebSocketLike,
} from './local-browser-tool.ts'
import {
  HandoffTracker,
  handoffProjection,
  type HandoffExecutionMode,
  type HandoffProjectionView,
  type HandoffStateRecord,
} from './handoff-state.ts'
import {
  CLOUD_BUNDLE_MOUNT_PATH,
  CLOUD_DELTA_OUTPUT_PATH,
  CLOUD_HANDOFF_HELPER_SCRIPT,
  CLOUD_HELPER_MOUNT_PATH,
  applyWorkspaceDeltaToLocal,
  normalizeSafeRelativePath,
  packWorkspaceForHandoff,
  type AppliedDeltaResult,
  type PackedWorkspaceResult,
} from './handoff-workspace.ts'
import { DEEPSEEK_DEFAULT_MODEL, isDeepSeek, recordedNativeSelection } from './preset-model.ts'
import { inboxProjectionDefinition, type KernelInboxState } from './inbox.ts'
import { QoderCloudModelCatalogAdapter } from './model-catalog.ts'

export {
  AGENTIC_STORAGE_BETA_HEADER,
  AGENTIC_STORAGE_BUCKET_PROVIDER,
  BUILTIN_AGENT_TOOLSET_TYPE,
  CLOUD_WORKSPACE_BUCKET_MOUNT_NAME,
  CLOUD_WORKSPACE_MOUNT_DIR,
  CLOUD_WORKSPACE_PRESET_ID,
  DEFAULT_AGENTIC_STORAGE_POOL_NAME,
  DEFAULT_BASE_AGENT_NAME,
  DEFAULT_BASE_URL,
  DEFAULT_CLOUD_ENV_NAME,
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  DEFAULT_MODEL_ID,
  DEFAULT_PAT_ENV_KEYS,
  DEFAULT_SANDBOX_DIR_CACHE_TTL_MS,
  DEFAULT_SELF_HOSTED_ENV_NAME,
  DEFAULT_VFS_WRITEBACK_BARRIER_MS,
  PREFERRED_CLOUD_ENV_NAMES,
  QODER_CLOUD_AGENTS_PROVIDER,
  QODER_CLOUD_AGENTS_PROVIDER_NAME,
} from './constants.ts'
export {
  QoderAgenticStorageHttpClient,
  encodeStorageSubpath,
  normalizeETag,
  type AgenticStorageClient,
  type AgenticStorageDirectoryPage,
  type AgenticStorageEntry,
  type AgenticStorageRemoteFile,
  type AgenticStorageSpace,
} from './agentic-storage.ts'
export {
  CLOUD_CONFLICT_SUFFIX,
  CLOUD_WORKSPACE_METADATA_FILENAME,
  CloudWorkspaceCoordinator,
  CloudWorkspaceCoordinatorRegistry,
  MAX_AGENTIC_STORAGE_OBJECT_PATH_BYTES,
  MAX_CLOUD_WORKSPACE_SINGLE_FILE_BYTES,
  WorkspaceSyncStateStore,
  deriveCloudWorkspaceIdentity,
  reconcileCloudWorkspace,
  shouldExcludeSyncPath,
  type CloudWorkspaceBindingInfo,
  type CloudWorkspaceIdentity,
  type CloudWorkspaceSyncSummary,
  type SyncDirection,
  type WorkspacePrefixBindingRecord,
  type WorkspaceSyncManifest,
} from './cloud-workspace-sync.ts'
export {
  CloudWorkspaceCatalogManager,
  MAX_CLOUD_WORKSPACE_ONLINE_EDIT_BYTES,
  QoderCloudWorkspacesRemoteService,
  defaultCloudWorkspacesMirrorRoot,
  normalizeCloudWorkspaceName,
  type BoundCloudWorkspacesResult,
  type CloudWorkspaceCatalogEntry,
  type CloudWorkspaceCatalogResult,
  type CloudWorkspaceFileNode,
  type CloudWorkspaceSkillItemView,
  type DeleteCloudWorkspaceFileInput,
  type DeleteCloudWorkspaceFileResult,
  type HostSkillCandidateView,
  type HostWorkspaceEntityLike,
  type HostWorkspaceRegistryLike,
  type ImportCloudWorkspaceSkillInput,
  type ImportCloudWorkspaceSkillResult,
  type ListCloudWorkspaceDirectoryInput,
  type ListCloudWorkspaceDirectoryResult,
  type ListCloudWorkspaceSkillsInput,
  type ListCloudWorkspaceSkillsResult,
  type OpenCloudWorkspaceInput,
  type OpenCloudWorkspaceResult,
  type ReadCloudWorkspaceFileInput,
  type ReadCloudWorkspaceFileResult,
  type WriteCloudWorkspaceFileInput,
  type WriteCloudWorkspaceFileResult,
} from './cloud-workspace-catalog.ts'
export {
  MAX_CLOUD_WORKSPACE_INSTRUCTIONS_BYTES,
  MAX_CLOUD_WORKSPACE_PROMPT_SUPPLEMENT_BYTES,
  MAX_CLOUD_WORKSPACE_SKILL_DESCRIPTION_CHARS,
  discoverCloudWorkspaceContextFromLocal,
  discoverCloudWorkspaceContextFromStorage,
  formatCloudWorkspacePromptSupplement,
  importHostSkillToCloudWorkspace,
  listHostGlobalSkills,
  parseSkillFrontmatter,
  type CloudWorkspaceSkillSource,
  type CloudWorkspaceSkillSummary,
  type DiscoveredCloudWorkspaceContext,
  type HostGlobalSkillSummary,
  type HostSkillRootsOptions,
  type ImportHostSkillOptions,
  type ImportHostSkillOutcome,
  type ParsedSkillFrontmatter,
} from './cloud-workspace-skills.ts'
export {
  automaticModel,
  matchCatalogModel,
  orderedCatalogModels,
  QoderCloudAgentsClient,
  QoderCloudAgentsError,
  type CreateCloudSandboxSessionInput,
  type CreateCloudWorkspaceSessionInput,
  type CreateKernelSessionInput,
  type EnsureCloudWorkspaceEnvironmentInput,
  type QoderCloudAgentsClientOptions,
  type QoderCloudAgentsTransport,
  type UpdateCloudSandboxSessionAgentInput,
  type UpdateKernelSessionAgentInput,
} from './client.ts'
export {
  QoderCloudAgent,
  buildCloudWorkspaceSystemPrompt,
  type CloudWorkspaceStatusView,
  type CloudWorkspaceSyncOutcome,
  type HandoffSyncOutcome,
  type HandoffToCloudOutcome,
  type HandoffToLocalOutcome,
} from './agent.ts'
export {
  HandoffTracker,
  handoffProjection,
  type HandoffExecutionMode,
  type HandoffProjectionView,
  type HandoffStateRecord,
} from './handoff-state.ts'
export {
  CLOUD_BUNDLE_MOUNT_PATH,
  CLOUD_DELTA_OUTPUT_PATH,
  CLOUD_HANDOFF_HELPER_SCRIPT,
  CLOUD_HELPER_MOUNT_PATH,
  applyWorkspaceDeltaToLocal,
  normalizeSafeRelativePath,
  packWorkspaceForHandoff,
  type AppliedDeltaResult,
  type PackedWorkspaceResult,
} from './handoff-workspace.ts'
export { executeHandoffCommand, registerHandoffCommand } from './handoff-command.ts'
export { executeWorkspaceCommand, registerWorkspaceCommand } from './workspace-command.ts'
export { executeBrowserCommand, registerBrowserCommand } from './browser-command.ts'
export {
  COMPUTER_USE_SKILL_NAME,
  CUA_PROMPT_SECTION_NAME,
  CUA_RAW_TOOL_NAME,
  CUA_RUN_CODE_TOOL_NAME,
  MAX_CLOUD_CUA_PROMPT_SUPPLEMENT_CHARS,
  executeCuaCommand,
  extractHostCuaPromptSupplement,
  inspectHostComputerUseStatus,
  isHostCuaToolName,
  registerCuaCommand,
  releaseHostCuaHeldInputsBestEffort,
  resetHostCuaProgramEnvironment,
  type CuaSystemPermissionStatus,
  type HostComputerUseStatusSummary,
} from './local-cua.ts'
export {
  BROWSER_ALLOW_HOSTS_ENV_KEY,
  BROWSER_CDP_URL_ENV_KEY,
  BROWSER_EXECUTABLE_ENV_KEY,
  BROWSER_PROFILE_DIR_ENV_KEY,
  CdpConnection,
  LOCAL_BROWSER_TOOL_NAME,
  LocalBrowserManager,
  createLocalBrowserToolDefinition,
  defaultBrowserProfileDir,
  detectLocalChromiumExecutable,
  formatSnapshotMarkdown,
  installLocalBrowserApprovalPolicy,
  matchesHostPattern,
  parseAllowedHostPatterns,
  validateNavigableUrl,
  validateSafeEvaluateExpression,
  type InteractiveElementSnapshot,
  type LocalBrowserManagerOptions,
  type LocalBrowserMode,
  type LocalBrowserStatusSummary,
  type LocalBrowserTabInfo,
  type PageDomSnapshot,
  type WebSocketLike,
} from './local-browser-tool.ts'
export { QoderCloudModelCatalogAdapter } from './model-catalog.ts'
export { projectRemoteStepStream, type StepStreamOutcome } from './event-projector.ts'
export {
  buildCustomToolResultEvents,
  contentBlocksToManagedTextBlocks,
  decodeWireToolName,
  encodeWireToolName,
  fingerprintSessionAgentState,
  normalizeCustomToolInputSchema,
  toCustomToolResultEvent,
  toCustomTools,
  userMessagesToManagedEvents,
} from './tools-bridge.ts'
export { inspectRemoteSessionLineage, type RemoteSessionReplayState } from './runtime-context.ts'

// FiberState is a const enum in @deepseek-ai/cordis: FAILED=3, DISPOSED=4, UNLOADING=5.
const INACTIVE_STATES: ReadonlySet<FiberState> = new Set([
  3 as FiberState,
  4 as FiberState,
  5 as FiberState,
])

function throwCollectedFailures(failures: readonly unknown[], message: string): void {
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, message)
}

class FactoryOwnership {
  private accepting = true
  private readonly teardown = new AbortController()
  private readonly inactive = Promise.withResolvers<void>()
  private readonly liveAgents = new Set<() => Promise<void>>()
  private readonly startupTasks = new Set<Promise<void>>()

  constructor(private readonly fiber: Context['fiber']) {}

  get signal(): AbortSignal {
    return this.teardown.signal
  }

  isActive(): boolean {
    return this.accepting && !INACTIVE_STATES.has(this.fiber.state)
  }

  track(dispose: () => Promise<void>): () => void {
    this.liveAgents.add(dispose)
    return () => { this.liveAgents.delete(dispose) }
  }

  trackStartup(job: Promise<void>): void {
    this.startupTasks.add(job)
    const forget = (): void => { this.startupTasks.delete(job) }
    void job.then(forget, forget)
  }

  trackWrapper(job: Promise<unknown>): void {
    this.trackStartup(job.then(() => undefined, () => undefined))
  }

  async waitWhileActive(job: Promise<void>): Promise<void> {
    await Promise.race([job, this.inactive.promise])
  }

  async dispose(): Promise<void> {
    this.accepting = false
    this.teardown.abort(new Error('agent loop is not active'))
    this.inactive.resolve()
    const settlements = await Promise.allSettled([
      ...[...this.liveAgents].map(dispose => dispose()),
      ...this.startupTasks,
    ])
    const failures: unknown[] = []
    for (const result of settlements) {
      if (result.status === 'rejected') failures.push(result.reason)
    }
    throwCollectedFailures(failures, 'agent loop disposal failed')
  }
}

async function raceAbort<T>(operation: PromiseLike<T> | T, signal: AbortSignal, id: SessionId): Promise<T> {
  const toAbortError = (): Error =>
    signal.reason instanceof Error
      ? signal.reason
      : new Error(`agent "${id}" creation aborted`, { cause: signal.reason })
  if (signal.aborted) throw toAbortError()
  const aborted = Promise.withResolvers<never>()
  const listener = (): void => { aborted.reject(toAbortError()) }
  signal.addEventListener('abort', listener, { once: true })
  try {
    return await Promise.race([Promise.resolve(operation), aborted.promise])
  } finally {
    signal.removeEventListener('abort', listener)
  }
}

async function raceAbortCall<T>(
  operation: () => PromiseLike<T> | T,
  signal: AbortSignal,
  id: SessionId,
  releaseAbandoned?: (value: T) => void,
): Promise<T> {
  if (signal.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error(`agent "${id}" creation aborted`, { cause: signal.reason })
  }
  const pending = Promise.resolve(operation())
  try {
    return await raceAbort(pending, signal, id)
  } catch (error: unknown) {
    if (signal.aborted && releaseAbandoned !== undefined) {
      void pending.then(releaseAbandoned, () => undefined)
    }
    throw error
  }
}

function assertAgentOptions(options: AgentOptions): void {
  if (
    options.maxTokens !== undefined &&
    (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0)
  ) {
    throw new TypeError('agent maxTokens must be a positive safe integer')
  }
}

interface AgentInitializationOptions {
  readonly session: Session
  readonly agentOptions: AgentOptions
  readonly source: SessionStartSource
  readonly data: SessionData
  readonly setup?: AgentSetup | undefined
  readonly signal?: AbortSignal | undefined
}

export interface LauncherAgentIdentity {
  id: SessionId
  resume: boolean
}

export interface ConfiguredAgentIdentities extends Readonly<Record<string, LauncherAgentIdentity>> {}

export const CONFIGURED_AGENT_IDENTITIES_KEY = 'configuredAgentIdentities'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentLoop: QoderCloudAgentLoop
    configuredAgentIdentities?: ConfiguredAgentIdentities
  }
  interface Events {
    'agent-loop/config-start-failed'(payload: { sessionId: SessionId; error: unknown }): void
  }
}

export interface ConfiguredAgentEntry extends AgentOptions {
  id: string
  sessionId?: SessionId
  cwd?: string
  resumeSessionId?: SessionId
}

export interface Config {
  maxParallelToolCalls: Volatile<number>
  baseURL?: string
  tokenEnv?: string
  token?: string
  environmentId?: string
  cloudEnvironmentId?: string
  baseAgentId?: string
  defaultModel: string
  agents: ConfiguredAgentEntry[]
}

export interface RawConfig {
  maxParallelToolCalls?: number
  baseURL?: string
  tokenEnv?: string
  token?: string
  environmentId?: string
  cloudEnvironmentId?: string
  baseAgentId?: string
  defaultModel?: string
  agents?: ConfiguredAgentEntry[]
  /** Optional injected transport used in deterministic unit and integration tests. */
  transport?: QoderCloudAgentsTransport
  /** Optional sync state directory override and barrier tuning for deterministic tests. */
  workspaceSyncStateDir?: string
  cloudWorkspacesMirrorDir?: string
  vfsWriteBackBarrierMs?: number
  sandboxDirCacheTtlMs?: number
  enableWorkspaceWatch?: boolean
  browserProfileDir?: string
  browserExecutablePath?: string
  browserCdpUrl?: string
  browserAllowHosts?: string[]
  browserManager?: LocalBrowserManager
}

function applyLauncherIdentities(
  agents: ConfiguredAgentEntry[],
  identities: ConfiguredAgentIdentities | undefined,
): ConfiguredAgentEntry[] {
  if (identities === undefined) return agents
  return agents.map(agent => {
    const identity = identities[agent.id]
    if (identity === undefined) return agent
    const { sessionId: _sessionId, resumeSessionId: _resumeSessionId, ...rest } = agent
    return identity.resume
      ? { ...rest, resumeSessionId: identity.id }
      : { ...rest, sessionId: identity.id }
  })
}

function validateConfiguredAgents(agents: ConfiguredAgentEntry[]): void {
  const exactIdentities = new Map<SessionId, string>()
  for (const { id, sessionId, resumeSessionId } of agents) {
    const hasResumeId = resumeSessionId !== undefined && resumeSessionId !== ''
    if (sessionId !== undefined && hasResumeId) {
      throw new Error(`agent "${id}": sessionId and resumeSessionId are mutually exclusive`)
    }
    const exactIdentity = hasResumeId ? resumeSessionId : sessionId
    if (exactIdentity === undefined) continue
    const firstId = exactIdentities.get(exactIdentity)
    if (firstId !== undefined) {
      throw new Error(`agents "${firstId}" and "${id}" use duplicate exact session identity "${exactIdentity}"`)
    }
    exactIdentities.set(exactIdentity, id)
  }
}

function readVolatileNumber(value: Volatile<number> | number): number {
  return typeof value === 'number' ? value : value.get()
}

export class QoderCloudAgentLoop extends Service implements AgentFactory {
  static inject = ['agents', 'sessions', 'llm', 'tools', 'systemPrompt', 'sessionProjections', 'sessionData']

  static Config: z<RawConfig, Config & { transport?: QoderCloudAgentsTransport }> = z.object({
    maxParallelToolCalls: z.number().step(1).min(1).default(DEFAULT_MAX_PARALLEL_TOOL_CALLS).volatile(),
    baseURL: z.string(),
    tokenEnv: z.string(),
    token: z.string(),
    environmentId: z.string(),
    cloudEnvironmentId: z.string(),
    baseAgentId: z.string(),
    defaultModel: z.string().default(DEFAULT_MODEL_ID),
    transport: z.any(),
    workspaceSyncStateDir: z.string(),
    cloudWorkspacesMirrorDir: z.string(),
    vfsWriteBackBarrierMs: z.number().min(0),
    sandboxDirCacheTtlMs: z.number().min(0),
    enableWorkspaceWatch: z.boolean(),
    browserProfileDir: z.string(),
    browserExecutablePath: z.string(),
    browserCdpUrl: z.string(),
    browserAllowHosts: z.array(z.string()),
    browserManager: z.any(),
    agents: z.array(z.object({
      id: z.string().required(),
      sessionId: z.string().min(1) as unknown as z<SessionId>,
      provider: z.string(),
      model: z.string(),
      reasoningEffort: z.string().min(1) as z<ReturnType<typeof ReasoningEffortId>>,
      maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
      cwd: z.string(),
      resumeSessionId: z.string() as unknown as z<SessionId>,
    })).default([]),
  }) as unknown as z<RawConfig, Config & { transport?: QoderCloudAgentsTransport }>

  readonly config: Config
  private readonly injectedTransport: QoderCloudAgentsTransport | undefined
  private readonly ownership: FactoryOwnership
  private readonly runtime: { ctx: Context }
  private modelProjectionHandle!: ProjectionHandle<ModelSelectionProjectionState>
  private inboxProjectionHandle!: ProjectionHandle<KernelInboxState>
  private creditsProjectionHandle!: ProjectionHandle<CreditsState>
  private handoffProjectionHandle!: ProjectionHandle<HandoffStateRecord | null>
  private cachedClientKey: string | undefined
  private cachedClient: QoderCloudAgentsTransport | undefined
  private catalogAdapter!: QoderCloudModelCatalogAdapter
  readonly workspaceCoordinators: CloudWorkspaceCoordinatorRegistry
  readonly workspaceCatalog: CloudWorkspaceCatalogManager
  readonly browserManager: LocalBrowserManager
  private workspacesRemoteService?: QoderCloudWorkspacesRemoteService
  private readonly vfsWriteBackBarrierMs?: number
  private readonly sandboxDirCacheTtlMs?: number
  private readonly enableWorkspaceWatch?: boolean

  constructor(
    ctx: Context,
    config: Config & {
      transport?: QoderCloudAgentsTransport
      workspaceSyncStateDir?: string
      cloudWorkspacesMirrorDir?: string
      vfsWriteBackBarrierMs?: number
      sandboxDirCacheTtlMs?: number
      enableWorkspaceWatch?: boolean
      browserProfileDir?: string
      browserExecutablePath?: string
      browserCdpUrl?: string
      browserAllowHosts?: string[]
      browserManager?: LocalBrowserManager
    },
  ) {
    super(ctx, 'agentLoop')
    const {
      transport,
      workspaceSyncStateDir,
      cloudWorkspacesMirrorDir,
      vfsWriteBackBarrierMs,
      sandboxDirCacheTtlMs,
      enableWorkspaceWatch,
      browserProfileDir,
      browserExecutablePath,
      browserCdpUrl,
      browserAllowHosts,
      browserManager,
      ...rest
    } = config
    this.injectedTransport = transport
    this.vfsWriteBackBarrierMs = vfsWriteBackBarrierMs
    this.sandboxDirCacheTtlMs = sandboxDirCacheTtlMs
    this.enableWorkspaceWatch = enableWorkspaceWatch
    this.browserManager =
      browserManager ??
      new LocalBrowserManager({
        ...(browserProfileDir ? { profileDir: browserProfileDir } : {}),
        ...(browserExecutablePath ? { executablePath: browserExecutablePath } : {}),
        ...(browserCdpUrl ? { cdpUrl: browserCdpUrl } : {}),
        ...(browserAllowHosts ? { allowHosts: browserAllowHosts } : {}),
      })
    this.workspaceCoordinators = new CloudWorkspaceCoordinatorRegistry({
      ...(workspaceSyncStateDir ? { stateDir: workspaceSyncStateDir } : {}),
    })
    this.workspaceCatalog = new CloudWorkspaceCatalogManager({
      resolveStorage: async signal => {
        const client = await this.resolveClient(signal)
        if (!client.agenticStorage) {
          throw new Error('当前 Qoder Cloud Agents 客户端传输层未启用 Agentic Storage 云端工作区支持。')
        }
        return client.agenticStorage
      },
      getWorkspaceRegistry: () =>
        (
          this.runtime.ctx as unknown as {
            get(key: 'workspaceRegistry'): HostWorkspaceRegistryLike | undefined
          }
        ).get('workspaceRegistry'),
      stateStore: this.workspaceCoordinators.stateStore,
      onExternalMutation: workspaceKey => {
        this.workspaceCoordinators.notifyExternalMutation(workspaceKey)
      },
      ...(cloudWorkspacesMirrorDir ? { mirrorRootDir: cloudWorkspacesMirrorDir } : {}),
    })
    this.config = {
      ...rest,
      agents: applyLauncherIdentities(rest.agents, ctx.get(CONFIGURED_AGENT_IDENTITIES_KEY)),
    }
    validateConfiguredAgents(this.config.agents)
    this.ownership = new FactoryOwnership(ctx.fiber)
    this.runtime = { ctx }
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.runtime.ctx
    const ownership = this.ownership

    ctx.effect(() => () => {
      this.workspaceCoordinators.disposeAll()
      void this.browserManager.close().catch(() => {})
      return ownership.dispose()
    }, 'qoderCloudAgentLoop.transactions()')
    this.modelProjectionHandle = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
    this.inboxProjectionHandle = await ctx.sessionProjections.register(inboxProjectionDefinition)
    this.creditsProjectionHandle = await ctx.sessionProjections.register(creditsProjection)
    this.handoffProjectionHandle = await ctx.sessionProjections.register(handoffProjection)

    if (typeof (ctx.tools as { register?: unknown })?.register === 'function') {
      ctx.effect(
        () => ctx.tools.register(createLocalBrowserToolDefinition(ctx, this.browserManager)),
        'qoderCloudAgentLoop.localBrowserTool()',
      )
      installLocalBrowserApprovalPolicy(ctx, this.browserManager)
    }

    ctx.inject(['commands'], (commandCtx: Context) => {
      registerHandoffCommand(commandCtx)
      registerWorkspaceCommand(commandCtx, this.workspaceCatalog)
      registerBrowserCommand(commandCtx, this.browserManager)
      registerCuaCommand(commandCtx)
    })

    if (
      (ctx as unknown as { get(key: string): unknown }).get('qoderCloudWorkspaces') === undefined
    ) {
      this.workspacesRemoteService = new QoderCloudWorkspacesRemoteService(ctx, this.workspaceCatalog)
    }

    this.catalogAdapter = new QoderCloudModelCatalogAdapter(signal => this.resolveClient(signal), undefined, ctx)
    ctx.effect(
      () => ctx.llm.registerAdapter([QODER_CLOUD_AGENTS_PROVIDER], this.catalogAdapter),
      'qoderCloudAgentLoop.registerLlmAdapter()',
    )
    ctx.effect(() => ctx.agents.setFactory(this), 'qoderCloudAgentLoop.setFactory()')

    ctx.systemPrompt.variable(
      'provider',
      context => context.modelSelection?.provider ?? context.agent?.options.provider ?? QODER_CLOUD_AGENTS_PROVIDER,
    )
    ctx.systemPrompt.variable(
      'model',
      context => context.modelSelection?.model ?? context.agent?.options.model ?? this.config.defaultModel,
    )

    for (const { id, sessionId, cwd, resumeSessionId, ...options } of this.config.agents) {
      const meta = cwd === undefined ? {} : { cwd }
      if (resumeSessionId === undefined || resumeSessionId === '') {
        const configuredId = sessionId ?? brandString<SessionId>(`${id}-session-${randomUUID()}`)
        const persistence = sessionId === undefined ? undefined : ctx.get('sessionPersistence')
        if (persistence === undefined) {
          const startup = this.create(configuredId, options, meta).then(
            () => undefined,
            (error: unknown) => { this.reportConfiguredStartupFailure(id, 'restore', configuredId, error) },
          )
          this.ownership.trackStartup(startup)
        } else {
          const startup = this.restoreOrCreateConfigured(ctx, configuredId, options, meta).catch(
            (error: unknown) => { this.reportConfiguredStartupFailure(id, 'restore', configuredId, error) },
          )
          this.ownership.trackStartup(startup)
        }
        continue
      }
      ctx.effect(() => {
        const fiber = ctx.inject(['sessionPersistence'], (childCtx: Context) => {
          void childCtx.agents.resume({
            resumeSessionId,
            agentOptions: options,
            setup: (_agentCtx, agent) => { this.applyConfiguredRoute(agent, options) },
          }).catch((error: unknown) => {
            this.reportConfiguredStartupFailure(id, 'resume', resumeSessionId, error)
          })
        })
        return fiber.dispose
      }, `qoderCloudAgentLoop.resume(${id})`)
    }
  }

  private async resolveCredentialValue(key: string): Promise<string | undefined> {
    const credentials = this.runtime.ctx.get('credentials')
    if (credentials !== undefined) {
      try {
        const hit = await credentials.resolve(credentialRef(key))
        if (hit?.value && hit.value.trim().length > 0) return hit.value.trim()
      } catch {
        // Fall through to process.env lookup.
      }
    }
    const envVal = process.env[key]
    return envVal !== undefined && envVal.trim().length > 0 ? envVal.trim() : undefined
  }

  private resolveBaseURL(): string {
    if (this.config.baseURL && this.config.baseURL.trim().length > 0) {
      return this.config.baseURL.trim()
    }
    for (const key of DEFAULT_BASE_URL_ENV_KEYS) {
      const value = process.env[key]
      if (value && value.trim().length > 0) return value.trim()
    }
    return DEFAULT_BASE_URL
  }

  private async resolveToken(): Promise<string> {
    if (this.config.token && this.config.token.trim().length > 0) {
      return this.config.token.trim()
    }
    const candidates = this.config.tokenEnv
      ? [this.config.tokenEnv, ...DEFAULT_PAT_ENV_KEYS]
      : [...DEFAULT_PAT_ENV_KEYS]
    for (const key of candidates) {
      const resolved = await this.resolveCredentialValue(key)
      if (resolved !== undefined) return resolved
    }
    throw new LlmError(
      `dsh-agent-qoder-cloud-agents: missing Personal Access Token. Set ${candidates[0]} in ~/.dsh/.env, managed credentials, or process environment.`,
      INVALID_CREDENTIAL_CODE,
    )
  }

  getCreditsView(session: Session): number | null {
    return creditsProjection.wire.view(this.creditsProjectionHandle.stateOf(session))
  }

  getHandoffView(session: Session): HandoffProjectionView {
    return handoffProjection.wire.view(this.handoffProjectionHandle.stateOf(session))
  }

  async resolveClient(_signal?: AbortSignal): Promise<QoderCloudAgentsTransport> {
    if (this.injectedTransport !== undefined) return this.injectedTransport
    const token = await this.resolveToken()
    const baseURL = this.resolveBaseURL()
    const key = `${baseURL}|${token}|${this.config.environmentId ?? ''}|${this.config.cloudEnvironmentId ?? ''}|${this.config.baseAgentId ?? ''}`
    if (this.cachedClient !== undefined && this.cachedClientKey === key) {
      return this.cachedClient
    }
    const replacing = this.cachedClient !== undefined
    this.cachedClient = new QoderCloudAgentsClient({
      token,
      baseURL,
      ...(this.config.environmentId === undefined ? {} : { environmentId: this.config.environmentId }),
      ...(this.config.cloudEnvironmentId === undefined ? {} : { cloudEnvironmentId: this.config.cloudEnvironmentId }),
      ...(this.config.baseAgentId === undefined ? {} : { baseAgentId: this.config.baseAgentId }),
    })
    this.cachedClientKey = key
    if (replacing) this.catalogAdapter?.invalidateCatalog()
    return this.cachedClient
  }

  private normalizeAgentOptions(options: AgentOptions, session: Session): AgentOptions {
    const provider = options.provider || QODER_CLOUD_AGENTS_PROVIDER
    const model = options.model
    if (model?.trim()) return { ...options, provider, model }
    if (provider === QODER_CLOUD_AGENTS_PROVIDER) return { ...options, provider, model: this.config.defaultModel }
    if (isDeepSeek(provider)) return { ...options, provider, model: DEEPSEEK_DEFAULT_MODEL }

    const recorded = recordedNativeSelection(session, this.modelProjectionHandle.stateOf(session))
    const choice = recorded?.provider === provider
      ? recorded
      : this.runtime.ctx.get('agentDefaultModel')?.currentSelection()
    if (choice?.provider !== provider || !choice.model?.trim()) {
      throw new TypeError(`Specify a model for provider "${provider}".`)
    }
    return {
      ...options,
      provider,
      model: choice.model,
      reasoningEffort: options.reasoningEffort ?? choice.reasoningEffort,
    }
  }

  private applyConfiguredRoute(agent: Agent, configured: AgentOptions): void {
    const hasRoute = configured.provider || configured.model
    if (!hasRoute && configured.reasoningEffort === undefined) return
    const previous = agent.model.current()
    const { provider, model } = hasRoute || !previous ? agent.options : previous
    if (!provider || !model) return
    const { reasoningEffort } = agent.options
    const selection: ModelSelection = {
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    }
    if (
      selection.reasoningEffort === undefined &&
      previous !== undefined &&
      previous.provider === selection.provider &&
      previous.model === selection.model &&
      previous.reasoningEffort !== undefined
    ) {
      selection.reasoningEffort = previous.reasoningEffort
    }
    agent.model.select(selection)
  }

  private reportConfiguredStartupFailure(
    configId: string,
    action: 'restore' | 'resume',
    sessionId: SessionId,
    error: unknown,
  ): void {
    if (!this.ownership.isActive()) return
    this.ctx.logger.warn(`agent "${configId}": config-driven ${action} of "${sessionId}" failed: ${errorChain(error)}`)
    const args: unknown[] = ['agent-loop/config-start-failed', { sessionId, error }]
    for (const callback of this.ctx.events.dispatch('emit', args)) {
      try {
        const returned: unknown = callback(...args)
        void Promise.resolve(returned).catch((listenerError: unknown) => {
          this.ctx.logger.warn(`agent "${configId}": config-start-failed listener rejected: ${errorChain(listenerError)}`)
        })
      } catch (listenerError: unknown) {
        this.ctx.logger.warn(`agent "${configId}": config-start-failed listener threw: ${errorChain(listenerError)}`)
      }
    }
  }

  private async restoreOrCreateConfigured(
    ownerCtx: Context,
    sessionId: SessionId,
    agentOptions: AgentOptions,
    meta: Pick<SessionHeader, 'cwd'>,
  ): Promise<void> {
    await this.waitForDrainingConfiguredIdentity(ownerCtx, sessionId)
    if (!this.ownership.isActive()) return
    try {
      await ownerCtx.agents.resume({
        resumeSessionId: sessionId,
        agentOptions,
        setup: (_agentCtx, agent) => { this.applyConfiguredRoute(agent, agentOptions) },
      })
      return
    } catch (error: unknown) {
      if (!this.ownership.isActive()) return
      if (!(error instanceof SessionPersistenceNotFoundError)) throw error
    }
    await this.create(sessionId, agentOptions, meta)
  }

  private async waitForDrainingConfiguredIdentity(ownerCtx: Context, sessionId: SessionId): Promise<void> {
    if (ownerCtx.agents.get(sessionId) === undefined && ownerCtx.sessions.get(sessionId) === undefined) return
    const released = Promise.withResolvers<void>()
    const checkReleased = (): void => {
      if (ownerCtx.agents.get(sessionId) === undefined && ownerCtx.sessions.get(sessionId) === undefined) {
        released.resolve()
      }
    }
    const disposeAgentListener = ownerCtx.on('agent/disposed', () => { checkReleased() })
    const disposeSessionListener = ownerCtx.on('session/disposed', checkReleased)
    try {
      checkReleased()
      await this.ownership.waitWhileActive(released.promise)
    } finally {
      disposeAgentListener()
      disposeSessionListener()
    }
  }

  private async initializeAgent(
    ownerCtx: Context,
    options: AgentInitializationOptions,
  ): Promise<AgentHandle> {
    const { session, source, data, setup, signal: callerSignal } = options
    const id = session.id
    const loopCtx = this.runtime.ctx

    const abort = new AbortController()
    const onCallerAbort = (): void => {
      abort.abort(
        callerSignal?.reason instanceof Error
          ? callerSignal.reason
          : new Error(`agent "${id}" creation aborted`, { cause: callerSignal?.reason }),
      )
    }
    const onFactoryTeardown = (): void => { abort.abort(this.ownership.signal.reason) }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    this.ownership.signal.addEventListener('abort', onFactoryTeardown, { once: true })

    let machine: QoderCloudAgent | undefined
    let detachSession: (() => void) | undefined
    let detachAgent: (() => void) | undefined
    let disposing: Promise<void> | undefined
    let publication: ReturnType<typeof Promise.withResolvers<void>> | undefined
    let ready = false
    const machineReady = Promise.withResolvers<void>()

    const teardown = (): Promise<void> => (disposing ??= (async () => {
      abort.abort(
        new Error(this.ownership.isActive() ? `agent "${id}" lifecycle disposed` : 'agent loop is not active'),
      )
      callerSignal?.removeEventListener('abort', onCallerAbort)
      this.ownership.signal.removeEventListener('abort', onFactoryTeardown)
      const failures: unknown[] = []
      try {
        if (publication !== undefined) await publication.promise
        if (machine === undefined) await machineReady.promise
        if (machine !== undefined) {
          try {
            machine.cancel({ kind: 'disposed' }, { keepInbox: !ready })
          } catch (error: unknown) {
            failures.push(error)
          }
          await machine.whenIdle()
        }
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        await machine?.scope.dispose()
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        await data.close()
      } catch (error: unknown) {
        failures.push(error)
      }
      try {
        detachAgent?.()
        detachSession?.()
      } finally {
        untrack()
      }
      throwCollectedFailures(failures, `agent "${id}" disposal failed`)
    })())

    let unfollowScope: (() => Promise<void> | void) | undefined
    let unfollowOwner: () => Promise<void> | void
    const dispose = async (): Promise<void> => {
      try {
        await teardown()
      } finally {
        await Promise.all([unfollowOwner(), unfollowScope?.()])
      }
    }
    const untrack = this.ownership.track(dispose)

    try {
      const agentOptions = this.normalizeAgentOptions(options.agentOptions, session)
      assertAgentOptions(agentOptions)
      ownerCtx.fiber.assertActive()
      if (!this.ownership.isActive()) throw new Error('agent loop is not active')
      if (callerSignal?.aborted) {
        throw callerSignal.reason instanceof Error
          ? callerSignal.reason
          : new Error(`agent "${id}" creation aborted`, { cause: callerSignal.reason })
      }
      const lastTurn = loopCtx.agents.turnBoundaryOf(session).lastTurn
      const projections = {
        modelSelection: this.modelProjectionHandle.readerFor(session),
        inbox: this.inboxProjectionHandle.readerFor(session),
      }
      const runtimeDeps = {
        defaultModel: this.config.defaultModel,
        // Live events already go to the backend. SessionData.flush is pre-publication only.
        flush: async () => { await loopCtx.get('sessionPersistence')?.flush() },
        resolveClient: (sig?: AbortSignal) => this.resolveClient(sig),
        reconcileModel: (sel: Readonly<ModelSelection>, sig?: AbortSignal) =>
          this.catalogAdapter.reconcileSelection(sel, sig),
        maxParallelToolCalls: () => readVolatileNumber(this.config.maxParallelToolCalls),
        workspaceCoordinators: this.workspaceCoordinators,
        ...(this.vfsWriteBackBarrierMs === undefined
          ? {}
          : { vfsWriteBackBarrierMs: this.vfsWriteBackBarrierMs }),
        ...(this.sandboxDirCacheTtlMs === undefined
          ? {}
          : { sandboxDirCacheTtlMs: this.sandboxDirCacheTtlMs }),
        ...(this.enableWorkspaceWatch === undefined
          ? {}
          : { enableWorkspaceWatch: this.enableWorkspaceWatch }),
      }
      unfollowOwner = ownerCtx.effect(function* () {
        const created = (machine = new QoderCloudAgent(
          loopCtx,
          id,
          agentOptions,
          session,
          projections,
          lastTurn,
          abort.signal,
          runtimeDeps,
        ))
        machineReady.resolve()
        if (!INACTIVE_STATES.has(loopCtx.fiber.state)) {
          unfollowScope = loopCtx.effect(function* () {
            yield created.scope.rawDispose
            yield () => teardown()
          }, `qoderCloudAgentLoop.scope(${id})`)
        }
        yield async () => {
          abort.abort(new Error(`agent "${id}" setup aborted: owner disposed during setup`))
          try {
            await teardown()
          } finally {
            await unfollowScope?.()
          }
        }
      }, `qoderCloudAgentLoop.lifecycle(${id})`)
    } catch (error: unknown) {
      machineReady.resolve()
      untrack()
      callerSignal?.removeEventListener('abort', onCallerAbort)
      this.ownership.signal.removeEventListener('abort', onFactoryTeardown)
      await data.close().catch(() => {})
      throw error
    }

    const assertLive = (): void => {
      if (!abort.signal.aborted) return
      throw abort.signal.reason instanceof Error ? abort.signal.reason : new Error(String(abort.signal.reason))
    }

    try {
      if (machine === undefined) throw new Error(`agent "${id}" lifecycle did not construct its driver`)
      const agent = machine
      assertLive()

      return await agent.runMaintenance(async () => {
        publication = Promise.withResolvers<void>()
        try {
          assertLive()
          // After entry, the persistence listener owns all live writes.
          await data.flush()
          assertLive()
          detachSession = agent.ctx.sessions.enter(session)
          agent.ctx.sessions.announce(session)
          assertLive()
          agent.inbox.restoreInterrupted()
          assertLive()
          const restoring = source === 'resume' || session.inheritedEventCount > 0
          if (restoring) agent.model.beginRestore()
          const setupCommit = await raceAbort(setup?.(agent.ctx, agent), abort.signal, id)
          assertLive()
          if (restoring) await raceAbort(agent.model.prepareNativeRestore(), abort.signal, id)
          assertLive()
          setupCommit?.commit()
          assertLive()
          // Auto-promote newly minted blank sessions inside an explicitly bound Cloud Workspace
          // (`_bindings.json`) from the global default (`qoder-local`) to `qoder-cloud-workspace`
          // BEFORE publication so `POST /api/session/create` returns `qoder-cloud-workspace` directly.
          let deferPresetSelectToMicrotask = false
          if (
            !restoring &&
            this.workspaceCoordinators.hasExplicitCloudBinding(session.header.cwd)
          ) {
            const agentPresets = (
              loopCtx as unknown as {
                get(key: 'agentPresets'):
                  | {
                      readonly defaultId?: string
                      presetForSession(s: Session): string | null
                      recompose?(ctx: Context, presetId: string): Promise<{ readonly id: string }>
                      select?(a: Agent, presetId: string): Promise<string>
                    }
                  | undefined
              }
            ).get('agentPresets')
            if (agentPresets && typeof agentPresets.presetForSession === 'function') {
              const currentPreset = agentPresets.presetForSession(session)
              const defaultPreset = agentPresets.defaultId ?? 'qoder-local'
              if (
                currentPreset !== CLOUD_WORKSPACE_PRESET_ID &&
                (currentPreset === null || currentPreset === defaultPreset)
              ) {
                if (typeof agentPresets.recompose === 'function') {
                  await raceAbort(
                    agentPresets.recompose(agent.ctx, CLOUD_WORKSPACE_PRESET_ID),
                    abort.signal,
                    id,
                  )
                  assertLive()
                  session.append('agent-preset/selected', {
                    agentPreset: CLOUD_WORKSPACE_PRESET_ID,
                  })
                } else if (typeof agentPresets.select === 'function') {
                  deferPresetSelectToMicrotask = true
                }
              }
            }
          }
          if (restoring) agent.model.finishRestore()
          agent.model.sync()
          detachAgent = loopCtx.agents.enter(agent)
          await loopCtx.agents.announce(agent, source, abort.signal)
          assertLive()
          ready = true
          callerSignal?.removeEventListener('abort', onCallerAbort)

          if (deferPresetSelectToMicrotask) {
            const agentPresets = (
              loopCtx as unknown as {
                get(key: 'agentPresets'):
                  | {
                      select?(a: Agent, presetId: string): Promise<string>
                    }
                  | undefined
              }
            ).get('agentPresets')
            if (agentPresets?.select) {
              queueMicrotask(() => {
                if (abort.signal.aborted || !this.ownership.isActive()) return
                void agentPresets.select!(agent, CLOUD_WORKSPACE_PRESET_ID).catch(() => {})
              })
            }
          }

          return { agent, dispose }
        } catch (error: unknown) {
          agent.cancel({ kind: 'disposed' }, { keepInbox: true })
          throw error
        } finally {
          publication.resolve()
          publication = undefined
        }
      })
    } catch (error: unknown) {
      await dispose().catch(() => {})
      throw error
    }
  }

  async create(id: SessionId, options: AgentOptions = {}, meta: Pick<SessionHeader, 'cwd'> = {}): Promise<Agent> {
    const { agent } = await this.ctx.agents.create({ sessionId: id, meta, agentOptions: options })
    return agent
  }

  /**
   * Unified `AgentFactory.start` entry point introduced in `@deepseek-ai/dsh-agent` 0.4.0-rc.1+.
   * Coexists alongside `createAgent` / `resume` / `createFromData` so both DSH 0.3.0-rc.* and 0.4.x
   * `AgentRegistry` implementations dispatch through the exact same lifecycle.
   */
  start(
    ownerCtx: Context,
    request:
      | (CreateAgentOptions & { readonly kind: 'create'; readonly sessionId: SessionId })
      | {
          readonly kind: 'resume'
          readonly sessionId?: SessionId
          readonly resumeSessionId?: SessionId
          readonly agentOptions?: AgentOptions
          readonly setup?: AgentSetup
          readonly signal?: AbortSignal
        }
      | {
          readonly kind: 'data'
          readonly data: SessionData
          readonly agentOptions?: AgentOptions
          readonly setup?: AgentSetup
          readonly signal?: AbortSignal
        },
  ): Promise<AgentHandle> {
    switch (request.kind) {
      case 'create':
        return this.createAgent(ownerCtx, request)
      case 'resume': {
        const resumeSessionId = request.sessionId ?? request.resumeSessionId
        if (!resumeSessionId) {
          return Promise.reject(new Error('cannot resume: missing sessionId'))
        }
        return this.resume(ownerCtx, {
          resumeSessionId,
          agentOptions: request.agentOptions,
          setup: request.setup,
          signal: request.signal,
        })
      }
      case 'data':
        return this.createFromData(ownerCtx, request.data, {
          mode: 'create',
          agentOptions: request.agentOptions,
          setup: request.setup,
          signal: request.signal,
        })
    }
  }

  createAgent(ownerCtx: Context, options: CreateAgentOptions): Promise<AgentHandle> {
    const { sessionId, meta, seed, inheritedEventCount, parentSource } = options
    return this.acquireSession(ownerCtx, sessionId, { ...options, mode: 'create' }, signal =>
      this.runtime.ctx.sessionData.create(
        sessionId,
        meta,
        {
          ...(seed === undefined ? {} : { seed }),
          ...(inheritedEventCount === undefined ? {} : { inheritedEventCount }),
          ...(parentSource === undefined ? {} : { parentSource }),
          signal,
        },
      ))
  }

  async resume(ownerCtx: Context, options: ResumeAgentOptions): Promise<AgentHandle> {
    if (this.runtime.ctx.get('sessionPersistence') === undefined) {
      throw new Error('cannot resume: session persistence is not configured (load a dsh-session-persistence backend)')
    }
    const id = options.resumeSessionId
    // The persisted data provider repairs an interrupted turn while opening the write handle.
    return this.acquireSession(ownerCtx, id, { ...options, mode: 'restore' }, signal =>
      this.runtime.ctx.sessionData.open(id, { mode: 'write', signal }))
  }

  createFromData(ownerCtx: Context, data: SessionData, options: CreateAgentFromDataOptions): Promise<AgentHandle> {
    const publication = this.publishData(ownerCtx, data, options)
    this.ownership.trackWrapper(publication)
    return publication
  }

  private acquireSession(
    ownerCtx: Context,
    id: SessionId,
    options: CreateAgentFromDataOptions,
    acquire: (signal: AbortSignal) => Promise<SessionData>,
  ): Promise<AgentHandle> {
    const publication = (async () => {
      const ownerAbort = new AbortController()
      const release = ownerCtx.effect(() => () => {
        ownerAbort.abort(new Error(`agent "${id}" owner disposed while loading session`))
      }, `qoderCloudAgentLoop.load(${id})`)
      const signal = AbortSignal.any([
        ownerAbort.signal,
        this.ownership.signal,
        ...(options.signal ? [options.signal] : []),
      ])
      let data: SessionData | undefined
      try {
        try {
          data = await raceAbortCall(
            () => acquire(signal), signal, id,
            abandoned => { void abandoned.close().catch(() => {}) },
          )
        } finally {
          await release()
        }
        ownerCtx.fiber.assertActive()
      } catch (error) {
        await data?.close().catch(() => {})
        throw error
      }
      return this.publishData(ownerCtx, data, options)
    })()
    this.ownership.trackWrapper(publication)
    return publication
  }

  /** Take ownership immediately, including data handed over by a fork caller. */
  private async publishData(
    ownerCtx: Context,
    data: SessionData,
    options: CreateAgentFromDataOptions,
  ): Promise<AgentHandle> {
    let preparation: SessionPreparation
    try {
      options.signal?.throwIfAborted()
      ownerCtx.fiber.assertActive()
      if (!this.ownership.isActive()) throw new Error('agent loop is not active')
      const session = this.runtime.ctx.sessions.prepare(data, { mode: options.mode })
      preparation = SessionPreparation.create(session)
    } catch (error) {
      await data.close().catch(() => {})
      throw error
    }
    using prepared = preparation
    // initializeAgent owns the write handle from this point through rollback or disposal.
    return await this.initializeAgent(ownerCtx, {
      session: prepared.session,
      data,
      agentOptions: options.agentOptions ?? {},
      setup: options.setup,
      signal: options.signal,
      source: options.mode === 'restore' ? 'resume' : 'startup',
    })
  }
}

export default QoderCloudAgentLoop
