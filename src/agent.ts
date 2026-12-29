/**
 * One DSH agent factory serves native DeepSeek presets and the two Qoder presets.
 * Only Qoder sessions use the remote event stream and tool delivery journal.
 *
 * @module dsh-agent-qoder-cloud-agents/agent
 */

import type {
  Agent,
  AgentCancelCause,
  AgentEventDispatch,
  AgentOptions,
  AgentStatus,
  CancelOptions,
  InboxTarget,
  ModelSelection,
  ModelSelectionProjectionState,
  PreStepDecision,
  RequestErrorAction,
} from '@deepseek-ai/dsh-agent'
import { agentEvents, assembleContextFor } from '@deepseek-ai/dsh-agent'
import {
  LlmError,
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
  errorChain,
  markAgentLoopRequest,
  type ContentBlock,
  type LlmCallConfig,
  type Message,
  type PreparedLlmCall,
  type ToolSchema,
} from '@deepseek-ai/dsh-llm'
import { canonicalHeader, headerEquals } from '@deepseek-ai/dsh-session-store'
import { assertNever, deepFreeze } from '@deepseek-ai/dsh-util-values'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import {
  ToolCallRecovery,
  type EpochHeader,
  type RequestContext,
  type Session,
  type SessionId,
  type SessionSeq,
  type TurnEndReason,
  type UserMessage,
} from '@deepseek-ai/dsh-session'
import {
  renderContextSections,
  renderPrompt,
  type PromptAssembly,
} from '@deepseek-ai/dsh-system-prompt'
import { ToolBatchExecutionError } from '@deepseek-ai/dsh-tools'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import type { Context } from '@deepseek-ai/cordis'
import type { ManagedAgentsEventParamsUnion } from 'qoder-cloud-agents-sdk/managed'
import {
  CLOUD_WORKSPACE_MOUNT_DIR,
  DEFAULT_MODEL_ID,
  QODER_CLOUD_AGENTS_PROVIDER,
} from './constants.ts'
import { QoderCloudAgentsError, sendWithStream, type QoderCloudAgentsTransport } from './client.ts'
import { KernelAssistantStreamAttempt } from './assistant-stream.ts'
import {
  CloudWorkspaceCoordinator,
  CloudWorkspaceCoordinatorRegistry,
  deriveCloudWorkspaceIdentity,
  type CloudWorkspaceBindingInfo,
  type CloudWorkspaceIdentity,
  type CloudWorkspaceSyncSummary,
  type SyncDirection,
} from './cloud-workspace-sync.ts'
import {
  discoverCloudWorkspaceContextFromLocal,
  discoverCloudWorkspaceContextFromStorage,
  type DiscoveredCloudWorkspaceContext,
} from './cloud-workspace-skills.ts'
import { recordCredits } from './credits.ts'
import { HandoffTracker, type HandoffExecutionMode, type HandoffStateRecord } from './handoff-state.ts'
import { LOCAL_BROWSER_TOOL_NAME } from './local-browser-tool.ts'
import {
  CUA_RUN_CODE_TOOL_NAME,
  extractHostCuaPromptSupplement,
  isHostCuaToolName,
  releaseHostCuaHeldInputsBestEffort,
} from './local-cua.ts'
import { isCloudWorkspacePreset } from './preset-routing.ts'
import {
  CLOUD_BUNDLE_MOUNT_PATH,
  CLOUD_DELTA_OUTPUT_PATH,
  CLOUD_HANDOFF_HELPER_SCRIPT,
  CLOUD_HELPER_MOUNT_PATH,
  applyWorkspaceDeltaToLocal,
  packWorkspaceForHandoff,
  sha256Hex,
  type AppliedDeltaResult,
} from './handoff-workspace.ts'
import { PresetModel } from './preset-model.ts'
import { projectRemoteStepStream } from './event-projector.ts'
import { RemoteDelivery } from './remote-delivery.ts'
import { ManagedContent } from './managed-content.ts'
import { type KernelInboxState, KernelInbox } from './inbox.ts'
import {
  RuntimeContextProjection,
  inspectRemoteSessionLineage,
} from './runtime-context.ts'
import {
  pendingToolResults,
  type PendingToolResult,
  fingerprintSessionAgentState,
  toCustomTools,
  prepareUserEvents,
} from './tools-bridge.ts'

export interface KernelLoopProjections {
  readonly modelSelection: () => ModelSelectionProjectionState
  readonly inbox: () => KernelInboxState
}

export interface KernelAgentRuntimeDeps {
  readonly defaultModel?: string
  readonly flush: () => Promise<void>
  readonly resolveClient: (signal?: AbortSignal) => Promise<QoderCloudAgentsTransport>
  readonly reconcileModel?: (selection: Readonly<ModelSelection>, signal?: AbortSignal) => Promise<ModelSelection>
  readonly maxParallelToolCalls: () => number
  readonly workspaceCoordinators?: CloudWorkspaceCoordinatorRegistry
  readonly vfsWriteBackBarrierMs?: number
  readonly sandboxDirCacheTtlMs?: number
  readonly enableWorkspaceWatch?: boolean
}

type Phase =
  | { kind: 'idle'; lastTurn: number }
  | {
      kind: 'maintenance'
      abort: AbortController
      lastTurn: number
      wakeRequested: boolean
    }
  | {
      kind: 'running'
      abort: AbortController
      preset?: string
      turn: number
      step: number
      wakeRequested: boolean
    }

type StepEndReason = Extract<TurnEndReason, { kind: 'completed' | 'max-tokens' }>

type PreparedStep =
  | { kind: 'reject' }
  | {
      kind: 'enter'
      messages: UserMessage[]
      startsRequestSeries?: true
      assembly: PromptAssembly
      selection: Readonly<ModelSelection>
      toolStep: ToolStep
      webOnly: boolean
    }

function requestProposal(header: EpochHeader): LlmCallConfig {
  if (header.adapterDefaults === undefined) return header.config
  const proposal = { ...header.config }
  if (header.adapterDefaults.reasoningEffort === true) delete proposal.reasoningEffort
  if (header.adapterDefaults.maxTokens === true) delete proposal.maxTokens
  return proposal
}

function abortedCancelCause(signal: AbortSignal): AgentCancelCause | undefined {
  if (!signal.aborted) return undefined
  const cause = signal.reason as AgentCancelCause
  switch (cause.kind) {
    case 'user':
    case 'parent':
    case 'disposed':
      return { kind: cause.kind }
    case 'hook':
      return { kind: 'hook', reason: cause.reason }
    default:
      return assertNever(cause)
  }
}

export interface HandoffToCloudOutcome {
  readonly alreadyInCloud: boolean
  readonly remoteSessionId: string
  readonly cloudEnvironmentId: string
  readonly cloudWorkspaceDir: string
  readonly fileCount: number
  readonly totalRawBytes: number
  readonly skippedLargeFiles: readonly string[]
}

export interface HandoffSyncOutcome {
  readonly remoteSessionId: string
  readonly remoteStatus: string
  readonly newMessagesCount: number
  readonly newToolCallsCount: number
}

export interface HandoffToLocalOutcome {
  readonly previousCloudSessionId: string
  readonly deltaApplied: AppliedDeltaResult | null
  readonly cloudSummaryText: string
}

export interface CloudWorkspaceSyncOutcome {
  readonly sync: CloudWorkspaceSyncSummary
  readonly progress?: HandoffSyncOutcome
}

export interface CloudWorkspaceStatusView {
  readonly preset: string | undefined
  readonly identity: CloudWorkspaceIdentity
  readonly storageId?: string
  readonly cloudEnvironmentId?: string
  readonly remoteSessionId?: string
  readonly fileCount?: number
  readonly syncEpoch?: number
  readonly conflictCount?: number
  readonly attachedSessionCount: number
  readonly activeLeaseSessionId?: string
  readonly queuedTurnCount: number
  readonly hostBrowserEnabled?: boolean
  readonly hostComputerUseEnabled?: boolean
  readonly instructionFiles?: readonly string[]
  readonly workspaceSkills?: readonly string[]
}

export function buildCloudWorkspaceSystemPrompt(
  identity: CloudWorkspaceIdentity,
  discovered?: DiscoveredCloudWorkspaceContext,
  options?: {
    readonly hostBrowserEnabled?: boolean
    readonly hostComputerUseEnabled?: boolean
    readonly cuaPromptSupplement?: string
  },
): string {
  const nextRuleNum = options?.hostBrowserEnabled ? 6 : 5
  const base = [
    `You are a coding agent powered by Qoder Cloud Agents operating inside a persistent, synchronized Cloud Workspace ("${identity.workspaceName}", key "${identity.workspaceKey}").`,
    `CRITICAL WORKING DIRECTORY & MOUNT INVARIANTS:`,
    `1. Your persistent project directory is mounted at \`${CLOUD_WORKSPACE_MOUNT_DIR}\` (backed by Qoder Cloud Agents Agentic Storage prefix \`${identity.storagePrefix}\`).`,
    `2. Multiple sessions in this workspace share \`${CLOUD_WORKSPACE_MOUNT_DIR}\`, and all changes inside \`${CLOUD_WORKSPACE_MOUNT_DIR}\` automatically synchronize bidirectionally with the user's local project directory${identity.canonicalCwd ? ` (\`${identity.canonicalCwd}\`)` : ''}.`,
    `3. Execute EVERY file read, creation, edit, search, git operation, build, and test inside \`${CLOUD_WORKSPACE_MOUNT_DIR}\` (always \`cd ${CLOUD_WORKSPACE_MOUNT_DIR}\` in Bash commands and pass paths under \`${CLOUD_WORKSPACE_MOUNT_DIR}/...\` to file tools). NEVER write project files to ephemeral container paths such as \`/workspace\` or \`/tmp\` unless explicitly creating disposable scratch files.`,
    `4. FAIL-CLOSED MOUNT CHECK: Before writing any file, confirm \`${CLOUD_WORKSPACE_MOUNT_DIR}\` exists and is accessible. If \`${CLOUD_WORKSPACE_MOUNT_DIR}\` is missing or unmounted, STOP immediately and report a workspace mount failure rather than writing to temporary container storage.`,
    ...(options?.hostBrowserEnabled
      ? [
          `5. HYBRID HOST OFFICE-NETWORK BROWSER MOUNTED (\`${LOCAL_BROWSER_TOOL_NAME}\`): While your code & shell tools run inside this cloud sandbox at \`${CLOUD_WORKSPACE_MOUNT_DIR}\`, the user's local host browser is actively mounted via \`${LOCAL_BROWSER_TOOL_NAME}\`. Use \`${LOCAL_BROWSER_TOOL_NAME}\` whenever you need to inspect or interact with corporate intranet / VPN / SSO-protected pages, \`localhost\`/\`127.0.0.1\` services on the user's machine, or authenticated internal dashboards unreachable from public cloud.`,
        ]
      : []),
    ...(options?.hostComputerUseEnabled
      ? [
          `${nextRuleNum}. HYBRID HOST COMPUTER USE MOUNTED (\`${CUA_RUN_CODE_TOOL_NAME}\`): The user's local macOS/Windows desktop Computer Use engine (DeepSeek Harness native 4-level Accessibility & window-scoped screenshot CUA) is mounted on this session. Keep all project file edits and shell commands inside \`${CLOUD_WORKSPACE_MOUNT_DIR}\`, and use \`${CUA_RUN_CODE_TOOL_NAME}\` whenever you need to inspect or operate native desktop applications on the user's computer (starting at Level 4 background Accessibility operations without stealing focus or moving the system mouse).`,
        ]
      : []),
  ].join('\n')
  const tail = [discovered?.promptSupplement?.trim(), options?.cuaPromptSupplement?.trim()]
    .filter((s): s is string => Boolean(s && s.length > 0))
    .join('\n\n')
  return tail ? `${base}\n\n${tail}` : base
}

function summarizeRecentConversation(messages: readonly Message[], maxChars = 10_000): string {
  const entries: string[] = []
  for (const msg of messages) {
    if (msg.role !== 'user' && msg.role !== 'assistant') continue
    const texts: string[] = []
    for (const block of msg.content) {
      if (block.type === 'text' && block.text.trim().length > 0) {
        if (block.text.includes('<system-reminder>')) continue
        texts.push(block.text.trim())
      } else if (block.type === 'tool-call') {
        texts.push(`[Tool ${block.name}]`)
      }
    }
    if (texts.length === 0) continue
    entries.push(`[${msg.role.toUpperCase()}]\n${texts.join('\n')}`)
  }
  if (entries.length === 0) return ''
  const joined = entries.join('\n\n')
  return joined.length <= maxChars ? joined : `…(earlier turns truncated)\n\n${joined.slice(-maxChars)}`
}

export class QoderCloudAgent implements Agent {
  readonly model: PresetModel
  readonly inbox: KernelInbox
  readonly scope: Scope
  readonly ctx: Context
  readonly handoff: HandoffTracker

  private phase: Phase
  private activityDone: Promise<void> = Promise.resolve()
  private readonly dispatch: AgentEventDispatch
  private requestHeaderLogged = false
  private requestSurfaceGeneration: number
  private readonly runtimeContext: RuntimeContextProjection
  private readonly delivery: RemoteDelivery
  private assistantStreamRevision = 0
  private assistantAttemptCounter = 0

  /** Remote Qoder Cloud Agents session state correlated with this `dsh` session. */
  private remoteSessionId: string | undefined
  private boundClient?: QoderCloudAgentsTransport
  private lastEventId: string | undefined
  private syncedAgentFingerprint: string | undefined
  private pendingForkPreamble: readonly ContentBlock[] | undefined
  private pendingToolResultsToFlush: PendingToolResult[] = []
  private workspaceCoordinator: CloudWorkspaceCoordinator | undefined
  private lastDiscoveredWorkspaceContext: DiscoveredCloudWorkspaceContext | undefined

  constructor(
    private readonly loopCtx: Context,
    public readonly id: SessionId,
    public readonly options: AgentOptions,
    public readonly session: Session,
    projections: KernelLoopProjections,
    lastTurn: number,
    private readonly lifetimeSignal: AbortSignal,
    private readonly deps: KernelAgentRuntimeDeps,
  ) {
    this.requestSurfaceGeneration = session.surface.contentGeneration
    this.dispatch = agentEvents(loopCtx, this)
    this.scope = createScope(loopCtx, this)
    this.ctx = this.scope.ctx
    this.model = new PresetModel(projections.modelSelection, session, options, this.ctx, deps.defaultModel ?? DEFAULT_MODEL_ID)
    this.ctx.on('session/event', (subject, event) => {
      if (subject !== session || event.type !== 'agent-preset/selected') return
      // Session events cannot be appended reentrantly during publication.
      queueMicrotask(() => {
        if (this.lifetimeSignal.aborted) return
        try {
          this.model.sync()
          if (isCloudWorkspacePreset(this.model.preset)) {
            this.ensureWorkspaceCoordinator()
          }
        } catch (error) {
          this.ctx.logger.warn('Failed to synchronize the preset model: %o', error)
        }
      })
    })
    this.inbox = new KernelInbox(projections.inbox, session, this.dispatch)
    this.phase = { kind: 'idle', lastTurn }
    this.runtimeContext = new RuntimeContextProjection(this.ctx, session)
    // Check for undelivered results even on native resume, without reopening a cloud session.
    this.delivery = new RemoteDelivery(session, this.deps.flush)
    this.handoff = new HandoffTracker(session, this.deps.flush)
    if (
      isCloudWorkspacePreset(this.model.preset) ||
      this.handoff.mode === 'cloud-workspace' ||
      this.isBoundCloudWorkspace
    ) {
      this.ensureWorkspaceCoordinator()
    }
    this.scope.ctx.effect(() => () => {
      this.workspaceCoordinator?.detachSession(String(this.id))
    }, 'qoderCloudAgent.workspaceCoordinator()')
  }

  /** Whether this session's `cwd` is an explicitly bound Cloud Workspace (`_bindings.json`). */
  get isBoundCloudWorkspace(): boolean {
    return Boolean(this.deps.workspaceCoordinators?.hasExplicitCloudBinding(this.session.header.cwd))
  }

  /** Whether this session is currently operating as a Stage 3 Cloud Synchronized Workspace. */
  get isCloudWorkspaceSession(): boolean {
    return (
      isCloudWorkspacePreset(this.model.preset) ||
      this.handoff.mode === 'cloud-workspace' ||
      (this.isBoundCloudWorkspace && this.model.preset !== 'qoder-cloud')
    )
  }

  /** Whether hybrid host office-network browser mounting (`local_browser`) is enabled on this session. */
  get hostBrowserEnabled(): boolean {
    return this.handoff.hostBrowserEnabled
  }

  /** Whether hybrid host Computer Use (`cua_run_code` / `cua`) mounting is enabled on this session. */
  get hostComputerUseEnabled(): boolean {
    return this.handoff.hostComputerUseEnabled
  }

  private async updateHostMountFlags(patch: {
    readonly hostBrowserEnabled?: boolean
    readonly hostComputerUseEnabled?: boolean
  }): Promise<HandoffStateRecord> {
    this.syncedAgentFingerprint = undefined
    const existing = this.handoff.state
    if (existing) {
      const { localSessionId: _localId, updatedAt: _updatedAt, ...rest } = existing
      return this.handoff.save({
        ...rest,
        ...(patch.hostBrowserEnabled !== undefined ? { hostBrowserEnabled: patch.hostBrowserEnabled } : {}),
        ...(patch.hostComputerUseEnabled !== undefined
          ? { hostComputerUseEnabled: patch.hostComputerUseEnabled }
          : {}),
      })
    }
    const identity = this.deps.workspaceCoordinators
      ? this.deps.workspaceCoordinators.resolveIdentity(this.session.header.cwd)
      : deriveCloudWorkspaceIdentity(this.session.header.cwd)
    const mode: HandoffExecutionMode = this.isCloudWorkspaceSession ? 'cloud-workspace' : 'local'
    return this.handoff.save({
      mode,
      ...(mode === 'cloud-workspace'
        ? {
            cloudWorkspaceDir: CLOUD_WORKSPACE_MOUNT_DIR,
            workspaceName: identity.workspaceName,
            workspaceKey: identity.workspaceKey,
            storagePrefix: identity.storagePrefix,
          }
        : {}),
      ...(patch.hostBrowserEnabled !== undefined ? { hostBrowserEnabled: patch.hostBrowserEnabled } : {}),
      ...(patch.hostComputerUseEnabled !== undefined
        ? { hostComputerUseEnabled: patch.hostComputerUseEnabled }
        : {}),
    })
  }

  /** Enable or disable hybrid host office-network browser mounting (`local_browser`) on this session. */
  async setHostBrowserEnabled(enabled: boolean): Promise<HandoffStateRecord> {
    return this.updateHostMountFlags({ hostBrowserEnabled: enabled })
  }

  /** Enable or disable hybrid host Computer Use mounting (`cua_run_code` / `cua`) on this session. */
  async setHostComputerUseEnabled(enabled: boolean): Promise<HandoffStateRecord> {
    return this.updateHostMountFlags({ hostComputerUseEnabled: enabled })
  }

  private ensureWorkspaceCoordinator(): CloudWorkspaceCoordinator {
    if (this.workspaceCoordinator !== undefined) return this.workspaceCoordinator
    const registry = this.deps.workspaceCoordinators ?? new CloudWorkspaceCoordinatorRegistry()
    const coordinator = registry.getOrCreate(this.session.header.cwd, {
      vfsWriteBackBarrierMs: this.deps.vfsWriteBackBarrierMs,
      sandboxDirCacheTtlMs: this.deps.sandboxDirCacheTtlMs,
      enableWatch: this.deps.enableWorkspaceWatch,
      resolveStorage: async sig => {
        const client = await this.deps.resolveClient(sig)
        if (!client.agenticStorage || !client.ensureCloudWorkspaceEnvironment) {
          throw new Error('当前 Qoder Cloud Agents 客户端传输层未启用 Agentic Storage 云同步工作区支持。')
        }
        const identity = registry.resolveIdentity(this.session.header.cwd)
        const envInfo = await client.ensureCloudWorkspaceEnvironment(
          {
            workspaceKey: identity.workspaceKey,
            environmentName: identity.environmentName,
            prefix: identity.storagePrefix,
          },
          sig,
        )
        return {
          storage: client.agenticStorage,
          storageId: envInfo.storageId,
          cloudEnvironmentId: envInfo.environmentId,
        }
      },
    })
    coordinator.attachSession(String(this.id))
    this.workspaceCoordinator = coordinator
    return coordinator
  }

  getCloudWorkspaceStatus(): CloudWorkspaceStatusView {
    const identity = this.deps.workspaceCoordinators
      ? this.deps.workspaceCoordinators.resolveIdentity(this.session.header.cwd)
      : deriveCloudWorkspaceIdentity(this.session.header.cwd)
    const coord = this.workspaceCoordinator
    const state = this.handoff.state
    const summary = coord?.lastSyncSummary
    return {
      preset: this.model.preset,
      identity,
      storageId: state?.storageId ?? summary?.storageId,
      cloudEnvironmentId: state?.cloudEnvironmentId,
      remoteSessionId: this.currentRemoteSessionId,
      fileCount: state?.fileCount ?? summary?.totalTrackedFiles,
      syncEpoch: state?.syncEpoch ?? summary?.epoch,
      conflictCount:
        state?.conflictCount ??
        (summary ? summary.conflicts.length + summary.unresolvedConflicts.length : undefined),
      attachedSessionCount: coord?.attachedSessionCount ?? (isCloudWorkspacePreset(this.model.preset) ? 1 : 0),
      activeLeaseSessionId: coord?.activeLeaseSessionId,
      queuedTurnCount: coord?.queuedTurnCount ?? 0,
      hostBrowserEnabled: this.handoff.hostBrowserEnabled,
      hostComputerUseEnabled: this.handoff.hostComputerUseEnabled,
      ...(this.lastDiscoveredWorkspaceContext
        ? {
            instructionFiles: this.lastDiscoveredWorkspaceContext.instructionFiles.map(f => f.relPath),
            workspaceSkills: this.lastDiscoveredWorkspaceContext.skills.map(s => s.name),
          }
        : {}),
    }
  }

  async syncCloudWorkspace(
    direction: SyncDirection = 'bidirectional',
    signal: AbortSignal,
  ): Promise<CloudWorkspaceSyncOutcome> {
    const coordinator = this.ensureWorkspaceCoordinator()
    let progress: HandoffSyncOutcome | undefined
    if ((this.handoff.isCloudWorkspaceMode || this.handoff.isCloudMode) && this.handoff.state?.remoteSessionId) {
      progress = await this.syncCloudProgress(signal)
    }
    const binding = await coordinator.ensureBinding(signal)
    const sync = await coordinator.syncNow(direction, signal, false)
    if (
      isCloudWorkspacePreset(this.model.preset) ||
      this.handoff.mode === 'cloud-workspace' ||
      this.isBoundCloudWorkspace
    ) {
      await this.handoff.save({
        mode: 'cloud-workspace',
        ...(this.remoteSessionId ? { remoteSessionId: this.remoteSessionId } : {}),
        cloudEnvironmentId: binding.cloudEnvironmentId,
        cloudWorkspaceDir: CLOUD_WORKSPACE_MOUNT_DIR,
        workspaceName: binding.identity.workspaceName,
        workspaceKey: binding.identity.workspaceKey,
        storageId: binding.storageId,
        storagePrefix: binding.identity.storagePrefix,
        syncEpoch: sync.epoch,
        conflictCount: sync.conflicts.length + sync.unresolvedConflicts.length,
        fileCount: sync.totalTrackedFiles,
        ...(this.handoff.hostBrowserEnabled ? { hostBrowserEnabled: true } : {}),
        ...(this.handoff.hostComputerUseEnabled ? { hostComputerUseEnabled: true } : {}),
        ...(this.lastEventId ? { lastEventId: this.lastEventId } : {}),
      })
    }
    return { sync, ...(progress ? { progress } : {}) }
  }

  /** Old stock sessions may contain Qoder records. Only reopen them for Qoder presets. */
  private async restoreRemoteSession(): Promise<void> {
    if (this.handoff.state !== undefined) {
      this.remoteSessionId = this.handoff.state.remoteSessionId
      this.lastEventId = this.handoff.state.lastEventId
      this.syncedAgentFingerprint = undefined
      const hasHybridHostTools = this.handoff.hostBrowserEnabled || this.handoff.hostComputerUseEnabled
      this.pendingToolResultsToFlush =
        this.handoff.isCloudMode || (this.handoff.isCloudWorkspaceMode && !hasHybridHostTools)
          ? []
          : this.delivery.recover(this.remoteSessionId)
      return
    }
    const { session } = this
    const lineage = inspectRemoteSessionLineage(session, session.deriveMessages())
    if (lineage.bound !== undefined) {
      this.remoteSessionId = lineage.bound.remoteSessionId
      this.lastEventId = lineage.bound.lastEventId
      this.syncedAgentFingerprint = lineage.bound.syncedAgentFingerprint
    } else {
      if (lineage.inheritedContent) {
        // A failed first turn may already have logged child input. Only seed the parent's surface.
        const inherited = await session.readEvents(undefined, session.inheritedEventCount)
        const messages = session.surface.nodes.flatMap(seq => {
          const event = inherited[seq]
          return event ? session.deriveEventMessage(event) ?? [] : []
        })
        this.pendingForkPreamble = inspectRemoteSessionLineage(session, messages).inheritedContent
      }
      this.remoteSessionId = this.delivery.binding
    }
    this.pendingToolResultsToFlush = this.delivery.recover(this.remoteSessionId)
  }

  get status(): AgentStatus {
    return this.phase.kind === 'idle' || this.phase.kind === 'maintenance' ? 'idle' : 'running'
  }

  /** Exposed for diagnostics and tests. */
  get currentRemoteSessionId(): string | undefined {
    return this.remoteSessionId ?? this.handoff.state?.remoteSessionId
  }

  get executionMode(): HandoffExecutionMode {
    if (this.handoff.state !== undefined) return this.handoff.mode
    if (this.isBoundCloudWorkspace || isCloudWorkspacePreset(this.model.preset)) {
      return 'cloud-workspace'
    }
    return 'local'
  }

  get handoffState(): HandoffStateRecord | undefined {
    return this.handoff.state
  }

  /**
   * Package the local working tree (including uncommitted dirty edits) and switch
   * this DSH session to an autonomous Qoder Cloud container session so work continues
   * even after the laptop lid closes.
   */
  async handoffToCloud(signal: AbortSignal): Promise<HandoffToCloudOutcome> {
    if (
      this.isBoundCloudWorkspace ||
      isCloudWorkspacePreset(this.model.preset) ||
      this.handoff.isCloudWorkspaceMode
    ) {
      throw new Error(
        '当前工作区本身就是云端工作区（文件已托管在 Agentic Storage /mnt/buckets/workspace 并自动双向同步），无需执行「转云端继续」，直接发消息即可在云端运行。',
      )
    }
    if (this.model.preset !== 'qoder-local') {
      throw new Error('端云接力仅适用于「Qoder 本地工作区 (qoder-local)」预设会话。')
    }
    const cwd = this.session.header.cwd
    if (!cwd || cwd.trim().length === 0) {
      throw new Error('当前会话未绑定本地工作目录（cwd），无法打包工作区转交云端。')
    }
    if (this.handoff.isCloudMode && this.handoff.state) {
      const existing = this.handoff.state
      return {
        alreadyInCloud: true,
        remoteSessionId: existing.remoteSessionId!,
        cloudEnvironmentId: existing.cloudEnvironmentId ?? 'cloud',
        cloudWorkspaceDir: existing.cloudWorkspaceDir ?? '/tmp/qoder-workspace/workspace',
        fileCount: existing.fileCount ?? 0,
        totalRawBytes: 0,
        skippedLargeFiles: [],
      }
    }
    if (this.delivery.pendingKey) {
      throw new Error('当前存在尚未回传完的本机工具回执，请先发送一条消息完成恢复后再转交云端。')
    }

    const client = await this.deps.resolveClient(signal)
    if (!client.uploadFile || !client.createCloudSandboxSession) {
      throw new Error('当前 Qoder Cloud Agents 客户端传输层不支持云端沙箱文件挂载。')
    }

    let selection = this.model.sync()
    if (selection.provider === QODER_CLOUD_AGENTS_PROVIDER && this.deps.reconcileModel) {
      selection = await this.deps.reconcileModel(selection, signal)
    }

    const packed = await packWorkspaceForHandoff(cwd, signal)
    const helperBytes = new TextEncoder().encode(CLOUD_HANDOFF_HELPER_SCRIPT)
    const [bundleFileId, helperFileId] = await Promise.all([
      client.uploadFile({ data: packed.compressedBytes, name: 'workspace-bundle.json.gz', mediaType: 'application/gzip' }, signal),
      client.uploadFile({ data: helperBytes, name: 'qoder-handoff.py', mediaType: 'text/x-python' }, signal),
    ])

    const priorTranscript = summarizeRecentConversation(this.session.deriveMessages())
    const cloudSystemPrompt = [
      `You are a coding agent running inside an autonomous Qoder Cloud Linux container handed over from the user's local DeepSeek Harness workspace ("${packed.workspaceName}").`,
      `Your active working directory in this container is \`${packed.cloudWorkspaceDir}\`.`,
      `The user's local laptop may be closed or offline while you work: execute all file reads, edits, builds, and tests directly inside \`${packed.cloudWorkspaceDir}\` using your built-in sandbox tools (Bash, Read, Write, Edit, Glob, Grep).`,
      `Do NOT touch or delete \`${packed.cloudWorkspaceDir}/.qoder-handoff-baseline.json\` — it is used to compute the exact file delta when handing work back to the user's laptop.`,
    ].join('\n')

    const bootstrapLines = [
      '<local-to-cloud-handoff>',
      `A full snapshot of the user's local workspace (${packed.fileCount} files${packed.git?.branch ? `, git branch "${packed.git.branch}"` : ''}${packed.git?.headSha ? ` @ ${packed.git.headSha.slice(0, 8)}` : ''}) is mounted at \`${CLOUD_BUNDLE_MOUNT_PATH}\`.`,
      `Before performing any other action in this session, run this exact initialization command via Bash:`,
      `\`\`\`bash`,
      `python3 ${CLOUD_HELPER_MOUNT_PATH} init ${CLOUD_BUNDLE_MOUNT_PATH} ${packed.cloudWorkspaceDir}`,
      `\`\`\``,
      `Then operate inside \`${packed.cloudWorkspaceDir}\` for all subsequent commands and edits.`,
      ...(priorTranscript
        ? ['', 'Prior conversation context from the local session before handoff:', priorTranscript]
        : []),
      '</local-to-cloud-handoff>',
    ].join('\n')

    const created = await client.createCloudSandboxSession({
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: String(selection.reasoningEffort) }),
      systemPrompt: cloudSystemPrompt,
      title: `DSH Handoff · ${packed.workspaceName}`,
      resources: [
        { type: 'file', file_id: bundleFileId, mount_path: CLOUD_BUNDLE_MOUNT_PATH },
        { type: 'file', file_id: helperFileId, mount_path: CLOUD_HELPER_MOUNT_PATH },
      ],
      metadata: {
        dsh_session_id: String(this.id),
        workspace_name: packed.workspaceName,
      },
    }, signal)

    this.remoteSessionId = created.id
    this.boundClient = client
    this.lastEventId = undefined
    this.syncedAgentFingerprint = undefined
    this.pendingForkPreamble = undefined

    await this.handoff.save({
      mode: 'cloud',
      remoteSessionId: created.id,
      cloudEnvironmentId: created.cloudEnvironmentId,
      cloudWorkspaceDir: packed.cloudWorkspaceDir,
      workspaceName: packed.workspaceName,
      fileCount: packed.fileCount,
      baselineHashes: packed.baselineHashes,
      pendingBootstrapPrompt: bootstrapLines,
    })

    return {
      alreadyInCloud: false,
      remoteSessionId: created.id,
      cloudEnvironmentId: created.cloudEnvironmentId,
      cloudWorkspaceDir: packed.cloudWorkspaceDir,
      fileCount: packed.fileCount,
      totalRawBytes: packed.totalRawBytes,
      skippedLargeFiles: packed.skippedLargeFiles,
    }
  }

  /**
   * Catch up any events produced by the cloud container while the local laptop
   * was asleep/disconnected or interacted with from the Qoder Web Console.
   */
  async syncCloudProgress(signal: AbortSignal): Promise<HandoffSyncOutcome> {
    if ((!this.handoff.isCloudMode && !this.handoff.isCloudWorkspaceMode) || !this.handoff.state?.remoteSessionId) {
      throw new Error('当前会话未处于云端托管或云同步工作区模式，无需同步云端对话进度。')
    }
    const remoteId = this.handoff.state.remoteSessionId
    const client = await this.deps.resolveClient(signal)
    const remoteSession = await client.retrieveSession(remoteId, signal)
    if (!client.listSessionEvents) {
      return { remoteSessionId: remoteId, remoteStatus: remoteSession.status, newMessagesCount: 0, newToolCallsCount: 0 }
    }

    const cursor = this.lastEventId ?? this.handoff.state.lastEventId
    let latestId = cursor
    let sawUserTurnAfterCursor = cursor === undefined
    const reasoningNotes: string[] = []
    const assistantTexts: string[] = []
    let newToolCallsCount = 0

    for await (const raw of client.listSessionEvents(remoteId, cursor, signal)) {
      const ev = raw as unknown as {
        id?: string
        type: string
        name?: string
        input?: unknown
        content?: unknown
        thinking?: string
        file_id?: string
        original_filename?: string
        total_credits?: number
      }
      if (ev.id) latestId = ev.id
      if (ev.type === 'user.message') {
        sawUserTurnAfterCursor = true
        continue
      }
      if (ev.type === 'session.usage' && typeof ev.total_credits === 'number' && Number.isFinite(ev.total_credits)) {
        recordCredits(this.session, ev.total_credits, remoteId)
        continue
      }
      if (!sawUserTurnAfterCursor && cursor === undefined) continue
      if (ev.type === 'agent.tool_use' || ev.type === 'agent.mcp_tool_use') {
        newToolCallsCount++
        reasoningNotes.push(`› [云端离线执行] ${ev.name ?? 'tool'}`)
      } else if (ev.type === 'agent.artifact_delivered' && ev.file_id) {
        reasoningNotes.push(`📦 [云端产物] ${ev.original_filename ?? ev.file_id} (${ev.file_id})`)
      } else if (ev.type === 'agent.message') {
        const text = Array.isArray(ev.content)
          ? ev.content
            .filter((b): b is { type: 'text'; text: string } => typeof b === 'object' && b !== null && (b as { type?: string }).type === 'text')
            .map(b => b.text)
            .join('')
          : typeof ev.content === 'string'
            ? ev.content
            : ''
        if (text.trim().length > 0) assistantTexts.push(text.trim())
      }
    }

    if (latestId !== cursor) {
      this.lastEventId = latestId
      await this.handoff.updateCursor(latestId)
    }

    if (assistantTexts.length > 0 || reasoningNotes.length > 0) {
      const selection = this.model.sync()
      const combinedText = assistantTexts.length > 0
        ? `**[☁️ 云端后台进度同步 · \`${remoteId}\`]**\n\n${assistantTexts.join('\n\n---\n\n')}`
        : `**[☁️ 云端后台进度同步 · \`${remoteId}\`]**（当前状态：\`${remoteSession.status}\`，已执行 ${newToolCallsCount} 次工具调用）`

      const nextTurn = (this.phase.kind === 'running' ? this.phase.turn : this.phase.lastTurn) + 1
      if (this.phase.kind !== 'running') this.phase.lastTurn = nextTurn
      this.session.append('turn/start', { turn: nextTurn })
      this.session.append('step/start', { turn: nextTurn, step: 1 })
      const live = new KernelAssistantStreamAttempt(
        this.session.id,
        ++this.assistantAttemptCounter,
        () => ++this.assistantStreamRevision,
        nextTurn,
        1,
        frame => { this.dispatch.emit('agent/assistant-stream', { frame }) },
      )
      live.start()
      let blockIdx = 0
      if (reasoningNotes.length > 0) {
        const rText = reasoningNotes.join('\n')
        live.push({ type: 'block-start', index: blockIdx, blockType: 'reasoning' })
        live.push({ type: 'reasoning-delta', index: blockIdx, text: rText })
        live.push({ type: 'block-end', index: blockIdx, block: { type: 'reasoning', text: rText } })
        blockIdx++
      }
      live.push({ type: 'block-start', index: blockIdx, blockType: 'text' })
      live.push({ type: 'text-delta', index: blockIdx, text: combinedText })
      live.push({ type: 'block-end', index: blockIdx, block: { type: 'text', text: combinedText } })
      live.push({ type: 'finish', reason: { kind: 'stop' } })
      live.settle('assistant/message', () =>
        this.session.append('assistant/message', {
          turn: nextTurn,
          step: 1,
          message: createAssistantMessage({
            content: live.blocks(),
            source: { provider: selection.provider, model: selection.model },
          }),
          stream: live.stream,
        }, { surfaceOp: 'append' }).seq)
      this.session.append('step/end', { turn: nextTurn, step: 1 })
      this.session.append('turn/end', { turn: nextTurn, reason: { kind: 'completed' } })
      await this.deps.flush()
    }

    return {
      remoteSessionId: remoteId,
      remoteStatus: remoteSession.status,
      newMessagesCount: assistantTexts.length,
      newToolCallsCount,
    }
  }

  /**
   * Export all file changes made inside the cloud sandbox back onto the local workspace
   * using SHA-256 three-way conflict detection, then switch execution back to local `self_hosted`.
   */
  async handoffToLocal(signal: AbortSignal): Promise<HandoffToLocalOutcome> {
    if (!this.handoff.isCloudMode || !this.handoff.state?.remoteSessionId) {
      throw new Error('当前会话已经处于本机执行模式，无需拉回本地。')
    }
    const cwd = this.session.header.cwd
    if (!cwd || cwd.trim().length === 0) {
      throw new Error('当前会话未绑定本地工作目录（cwd），无法将云端改动落盘至本地。')
    }
    const state = this.handoff.state
    const cloudSessionId = state.remoteSessionId!
    const cloudWorkspaceDir = state.cloudWorkspaceDir ?? `/tmp/qoder-workspace/${state.workspaceName ?? 'workspace'}`
    const client = await this.deps.resolveClient(signal)
    if (!client.downloadFile) {
      throw new Error('当前 Qoder Cloud Agents 客户端传输层不支持下载云端产物。')
    }

    const remoteSession = await client.retrieveSession(cloudSessionId, signal)
    if (remoteSession.status === 'running' || remoteSession.status === 'rescheduling') {
      throw new Error(
        `云端沙箱仍在运行任务中（会话 ${cloudSessionId}，状态 ${remoteSession.status}）。请等待回合结束（可用 /handoff sync 查看进度）或先停止任务后再拉回本地。`,
      )
    }

    // First catch up any turns completed while the laptop was closed.
    await this.syncCloudProgress(signal)

    const exportPrompt = [
      ...(state.pendingBootstrapPrompt ? [state.pendingBootstrapPrompt, ''] : []),
      '<cloud-to-local-pullback>',
      'The user has opened their local machine and requested to pull all cloud workspace changes back to local DeepSeek Harness.',
      'Do NOT make any new code edits. Run this exact delta-export command via Bash:',
      '```bash',
      `python3 ${CLOUD_HELPER_MOUNT_PATH} export ${cloudWorkspaceDir} ${CLOUD_DELTA_OUTPUT_PATH}`,
      '```',
      `If the JSON output reports \`changedCount > 0\` or \`deletedCount > 0\`, immediately call \`DeliverArtifacts\` on \`${CLOUD_DELTA_OUTPUT_PATH}\`.`,
      'Finally, reply with a concise summary of what was completed in the cloud session.',
      '</cloud-to-local-pullback>',
    ].join('\n')

    const subscription = await sendWithStream(
      client,
      cloudSessionId,
      [{ type: 'user.message', content: [{ type: 'text', text: exportPrompt }] }],
      signal,
    )

    const summaryChunks: string[] = []
    let outcome
    try {
      outcome = await projectRemoteStepStream({
        client,
        dshSessionId: String(this.id),
        remoteSessionId: cloudSessionId,
        initialLastEventId: this.lastEventId ?? state.lastEventId,
        ...subscription,
        syncedAgentFingerprint: 'cloud-pullback',
        cloudSandbox: true,
        signal,
        onChunk: chunk => {
          if (chunk.type === 'block-end' && chunk.block.type === 'text') {
            summaryChunks.push(chunk.block.text)
          }
        },
        onTotalCredits: (total, remoteId) => recordCredits(this.session, total, remoteId),
      })
    } finally {
      await subscription.initialStream?.close().catch(() => {})
    }

    const cloudSummaryText = summaryChunks.join('\n').trim()
    const artifact = outcome.deliveredArtifacts?.find(item => item.filename.endsWith('.gz'))
      ?? outcome.deliveredArtifacts?.at(-1)

    let deltaApplied: AppliedDeltaResult | null = null
    if (artifact !== undefined) {
      const bytes = await client.downloadFile(artifact.fileId, signal)
      deltaApplied = await applyWorkspaceDeltaToLocal(cwd, bytes, state.baselineHashes ?? {})
      await client.deleteFile?.(artifact.fileId).catch(() => {})
    }

    const changedSummary = deltaApplied
      ? [
          `Added (${deltaApplied.added.length}): ${deltaApplied.added.join(', ') || 'none'}`,
          `Modified (${deltaApplied.modified.length}): ${deltaApplied.modified.join(', ') || 'none'}`,
          `Deleted (${deltaApplied.deleted.length}): ${deltaApplied.deleted.join(', ') || 'none'}`,
          ...(deltaApplied.conflicts.length > 0
            ? [`Conflicts saved as *.qoder-cloud (${deltaApplied.conflicts.length}): ${deltaApplied.conflicts.join(', ')}`]
            : []),
        ].join('\n')
      : 'No workspace files differed from the local baseline.'

    const priorTranscript = summarizeRecentConversation(this.session.deriveMessages(), 8_000)
    const contextBridge = [
      '<cloud-to-local-resumed>',
      `This session previously ran inside Qoder Cloud sandbox \`${cloudSessionId}\` and has now switched back to local host execution (\`cwd: ${cwd}\`).`,
      'Files synchronized from the cloud sandbox back onto the local workspace:',
      changedSummary,
      ...(cloudSummaryText ? ['', 'Cloud agent final handoff summary:', cloudSummaryText] : []),
      ...(priorTranscript ? ['', 'Recent session conversation history:', priorTranscript] : []),
      '</cloud-to-local-resumed>',
    ].join('\n')

    this.remoteSessionId = undefined
    this.boundClient = undefined
    this.lastEventId = undefined
    this.syncedAgentFingerprint = undefined
    this.pendingForkPreamble = undefined
    this.pendingToolResultsToFlush = []

    await this.handoff.save({
      mode: 'local',
      pendingContextBridge: contextBridge,
    })

    return {
      previousCloudSessionId: cloudSessionId,
      deltaApplied,
      cloudSummaryText,
    }
  }

  private setPhase(next: Phase): void {
    const previousStatus = this.status
    this.phase = next
    const status = this.status
    if (status !== previousStatus) {
      this.dispatch.emit('agent/status', { status })
    }
  }

  send(message: UserMessage, target: InboxTarget, wakeup: boolean): void {
    const wakingAfterAbort = wakeup && this.phase.kind !== 'idle' && this.phase.abort.signal.aborted
    const resolvedTarget = wakingAfterAbort ? 'next-turn' : target
    this.inbox.splice(resolvedTarget, Infinity, 0, [message])
    if (wakeup) this.wakeDriver(wakingAfterAbort)
  }

  followup(input: UserMessage): void {
    this.send(input, 'next-turn', true)
  }

  steer(input: UserMessage): void {
    this.send(input, 'next-step', true)
  }

  inject(input: UserMessage): void {
    this.send(input, 'next-step', false)
  }

  wake(): void {
    if (!this.inbox.hasPending || this.lifetimeSignal.aborted) return
    this.wakeDriver(this.phase.kind !== 'idle' && this.phase.abort.signal.aborted)
  }

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    try {
      if (!options.keepInbox) this.inbox.clear()
    } finally {
      releaseHostCuaHeldInputsBestEffort(this.loopCtx, this)
      if (this.phase.kind !== 'idle') {
        if (!options.keepInbox) this.phase.wakeRequested = false
        this.phase.abort.abort(cause)
        if (this.phase.kind === 'running' && this.remoteSessionId !== undefined) {
          this.cancelRemoteBestEffort(this.remoteSessionId)
        }
      }
    }
  }

  private cancelRemoteBestEffort(remoteId: string): void {
    void this.deps
      .resolveClient()
      .then(client => client.cancelSession(remoteId))
      .catch(() => {
        // Cancellation is best-effort; server-side cancel recovery handles races.
      })
  }

  runMaintenance<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.phase.kind !== 'idle') throw new Error(`agent "${this.id}" already has active work`)
    const done = Promise.withResolvers<void>()
    const maintenance: Phase = {
      kind: 'maintenance',
      abort: new AbortController(),
      lastTurn: this.phase.lastTurn,
      wakeRequested: false,
    }
    this.setPhase(maintenance)
    this.activityDone = done.promise
    return (async () => {
      try {
        return await job(maintenance.abort.signal)
      } finally {
        this.setPhase({ kind: 'idle', lastTurn: maintenance.lastTurn })
        const cause = abortedCancelCause(maintenance.abort.signal)
        if (cause?.kind !== 'disposed' && maintenance.wakeRequested && this.inbox.hasPending) {
          this.wakeDriver()
        }
        done.resolve()
      }
    })()
  }

  private wakeDriver(wakeAfterAbort = false): void {
    if (this.lifetimeSignal.aborted) return
    if (this.phase.kind !== 'idle') {
      const reason = abortedCancelCause(this.phase.abort.signal)
      if (reason?.kind !== 'disposed' && (this.phase.kind === 'maintenance' || wakeAfterAbort)) {
        this.phase.wakeRequested = true
      }
      return
    }
    const driver = Promise.withResolvers<void>()
    this.activityDone = driver.promise
    this.setPhase({
      kind: 'running',
      abort: new AbortController(),
      turn: this.phase.lastTurn,
      step: 0,
      wakeRequested: false,
    })
    this.loopCtx.agents.withInitiator(this, () => this.kick()).then(driver.resolve, driver.reject)
  }

  async whenIdle(): Promise<void> {
    let activity: Promise<void>
    do {
      await (activity = this.activityDone)
    } while (activity !== this.activityDone)
  }

  private throwError(error: unknown): never {
    const turn = this.phase.kind === 'running' ? this.phase.turn : this.phase.lastTurn
    const step = this.phase.kind === 'running' ? this.phase.step : 0
    this.dispatch.emit('agent/error', { turn, step, error })
    throw error
  }

  private async kick(): Promise<void> {
    try {
      while (await this.turn()) {}
    } catch {
      // Reported failures and cancellation are contained at the driver boundary.
    } finally {
      if (this.phase.kind === 'running') {
        const { turn, wakeRequested } = this.phase
        this.setPhase({ kind: 'idle', lastTurn: turn })
        if (wakeRequested && this.inbox.hasPending) this.wakeDriver()
      }
    }
  }

  /** A blank-session preset selection can finish mounting after the first turn has started. */
  private assertTurnPreset(): void {
    if (this.phase.kind !== 'running' || this.model.preset !== this.phase.preset) {
      throw new Error('Session preset changed during this turn. Check the selected preset before retrying.')
    }
  }

  private async preStep(target: InboxTarget, position: { turn: number; step: number }): Promise<PreparedStep> {
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": pre-step outside running phase`)
    const signal = this.phase.abort.signal
    this.assertTurnPreset()
    const selection = this.model.sync()
    const cloud = selection.provider === QODER_CLOUD_AGENTS_PROVIDER
    const webOnly = this.phase.preset === 'qoder-chat'
    this.delivery.assertCompatible(cloud, webOnly)
    if (cloud && !this.remoteSessionId) {
      await this.restoreRemoteSession()
      signal.throwIfAborted()
      this.assertTurnPreset()
    }
    const claimed = this.pendingToolResultsToFlush.length ? [] : this.inbox.claim(target, position.turn)
    const cloudWorkspace =
      cloud &&
      !webOnly &&
      (isCloudWorkspacePreset(this.phase.preset) ||
        (this.isBoundCloudWorkspace && this.phase.preset !== 'qoder-cloud'))
    const stepToolsSource = (() => {
      if (webOnly) return { getAll: () => [] }
      if (!cloud) {
        return {
          getAll: (scope?: Agent) =>
            this.loopCtx.tools.getAll(scope).filter(def => def.name !== LOCAL_BROWSER_TOOL_NAME),
        }
      }
      if (cloudWorkspace) {
        const wantBrowser = this.handoff.hostBrowserEnabled
        const wantCua = this.handoff.hostComputerUseEnabled
        if (!wantBrowser && !wantCua) return { getAll: () => [] }
        return {
          getAll: (scope?: Agent) =>
            this.loopCtx.tools
              .getAll(scope)
              .filter(
                def =>
                  (wantBrowser && def.name === LOCAL_BROWSER_TOOL_NAME) ||
                  (wantCua && isHostCuaToolName(def.name)),
              ),
        }
      }
      if (this.handoff.isCloudMode) return { getAll: () => [] }
      return this.loopCtx.tools
    })()
    const toolStep = ToolStep.capture(stepToolsSource, this)
    const assembly = await this.loopCtx.systemPrompt.assemble({
      ...assembleContextFor(this, signal),
      modelSelection: selection,
      toolStep,
    })
    signal.throwIfAborted()
    const decision = await this.dispatch.waterfall(
      'agent/pre-step',
      { messages: claimed, ...position, signal, modelSelection: selection },
      (): Promise<PreStepDecision> => {
        const context = webOnly ? undefined : this.runtimeContext.project(renderContextSections(assembly))
        return Promise.resolve<PreStepDecision>({
          kind: 'enter',
          messages: context === undefined ? claimed : [...claimed, context],
        })
      },
    )
    signal.throwIfAborted()
    if (decision.kind === 'reject') return decision
    return { ...decision, assembly, selection, toolStep, webOnly }
  }

  private async turn(): Promise<boolean> {
    if (this.phase.kind !== 'running') {
      this.throwError(new Error(`agent "${this.id}": turn without driver reservation`))
    }
    const phase = this.phase
    const { signal } = phase.abort
    signal.throwIfAborted()
    phase.preset = this.model.preset
    const turn = phase.turn + 1
    try {
      this.session.append('turn/start', { turn })
    } catch (error: unknown) {
      this.throwError(error)
    }
    phase.turn = turn
    let turnEnds: TurnEndReason | null = null
    let target: InboxTarget = 'next-turn'
    try {
      while (true) {
        signal.throwIfAborted()
        const step = phase.step + 1
        const decision = await this.preStep(target, { turn, step })
        this.assertTurnPreset()
        if (decision.kind === 'reject') {
          turnEnds = { kind: 'blocked' }
          return false
        }
        if (turnEnds && decision.messages.length === 0 && this.pendingToolResultsToFlush.length === 0) {
          break
        }
        if (
          phase.step === 0 &&
          decision.messages.length === 0 &&
          this.pendingToolResultsToFlush.length === 0
        ) {
          turnEnds = { kind: 'completed' }
          return false
        }
        signal.throwIfAborted()
        this.session.append('step/start', { turn, step })
        phase.step = step
        const toolRecovery = new ToolCallRecovery()
        const stopRecovery = this.ctx.on('session/event', (session, event) => {
          if (session === this.session) toolRecovery.observe(event)
        })
        try {
          const stepEnd = await this.step(decision)
          if (turnEnds === null || turnEnds.kind !== 'max-tokens') turnEnds = stepEnd
        } catch (error: unknown) {
          try {
            for (const event of toolRecovery.results()) {
              this.session.append('tool/result', event.data, {
                surfaceOp: 'append',
                ...(event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs }),
              })
            }
            // Include the synthetic error for a tool that was stopped before execution.
            if (this.delivery.pendingKey && !this.pendingToolResultsToFlush.length) {
              this.pendingToolResultsToFlush = this.delivery.recover(this.remoteSessionId)
            }
          } catch (recoveryError: unknown) {
            throw new AggregateError(
              [error, recoveryError],
              'Step failed and its pending tool results could not be recorded',
              { cause: error },
            )
          }
          throw error
        } finally {
          stopRecovery()
          this.session.append('step/end', { turn, step })
        }
        signal.throwIfAborted()
        if (turnEnds && this.inbox.nextStep.length === 0 && this.pendingToolResultsToFlush.length === 0) {
          await this.dispatch.serial('agent/turn-stopping', { turn, signal })
          signal.throwIfAborted()
        }
        if (turnEnds && this.inbox.nextStep.length === 0 && this.pendingToolResultsToFlush.length === 0) {
          break
        }
        target = 'next-step'
      }
    } catch (error: unknown) {
      releaseHostCuaHeldInputsBestEffort(this.loopCtx, this)
      this.inbox.returnClaims()
      const cause = abortedCancelCause(signal)
      if (cause !== undefined) {
        turnEnds = { kind: 'aborted', reason: cause }
        throw error
      }
      const normalized = error instanceof QoderCloudAgentsError
        ? LlmError.fromFailure(error.toLlmFailure(), { cause: error })
        : error
      turnEnds = {
        kind: 'error',
        error: normalized instanceof LlmError
          ? normalized.failure
          : {
              message: errorChain(normalized),
              code: 'UNKNOWN',
            },
      }
      this.throwError(normalized)
    } finally {
      try {
        this.session.append('turn/end', { turn, reason: turnEnds! })
      } catch (error: unknown) {
        this.throwError(error)
      }
    }
    if (!this.inbox.hasPending) return false
    phase.abort = new AbortController()
    phase.wakeRequested = false
    phase.step = 0
    return true
  }

  private async step(decision: Extract<PreparedStep, { kind: 'enter' }>): Promise<StepEndReason | null> {
    if (this.phase.kind !== 'running') throw new Error(`agent "${this.id}": step outside running phase`)
    const { turn, step, abort: { signal } } = this.phase
    signal.throwIfAborted()

    const { assembly, webOnly } = decision
    const cloudWorkspace =
      !webOnly &&
      (isCloudWorkspacePreset(this.phase.preset) ||
        (this.isBoundCloudWorkspace && this.phase.preset !== 'qoder-cloud'))
    if (cloudWorkspace) {
      const coordinator = this.ensureWorkspaceCoordinator()
      const leased = await coordinator.withTurnWriteLease(String(this.id), signal, (preSync, binding) =>
        this.executeStepBody(decision, true, { preSync, binding }, turn, step, signal),
      )
      if (leased.postSync) {
        await this.handoff.save({
          mode: 'cloud-workspace',
          ...(this.remoteSessionId ? { remoteSessionId: this.remoteSessionId } : {}),
          cloudEnvironmentId: this.handoff.state?.cloudEnvironmentId,
          cloudWorkspaceDir: CLOUD_WORKSPACE_MOUNT_DIR,
          workspaceName: coordinator.identity.workspaceName,
          workspaceKey: coordinator.identity.workspaceKey,
          storageId: leased.postSync.storageId,
          storagePrefix: leased.postSync.prefix,
          syncEpoch: leased.postSync.epoch,
          conflictCount: leased.postSync.conflicts.length + leased.postSync.unresolvedConflicts.length,
          fileCount: leased.postSync.totalTrackedFiles,
          ...(this.handoff.hostBrowserEnabled ? { hostBrowserEnabled: true } : {}),
          ...(this.handoff.hostComputerUseEnabled ? { hostComputerUseEnabled: true } : {}),
          ...(this.lastEventId ? { lastEventId: this.lastEventId } : {}),
        })
      }
      return leased.result
    }

    // If the user switched from qoder-cloud-workspace back to qoder-local, synchronize & unbind cloud session cleanly.
    if (!webOnly && this.handoff.mode === 'cloud-workspace') {
      const coordinator = this.ensureWorkspaceCoordinator()
      const pulled = await coordinator.syncNow('bidirectional', signal, false).catch(() => undefined)
      const bridge = summarizeRecentConversation(this.session.deriveMessages(), 8_000)
      this.remoteSessionId = undefined
      this.boundClient = undefined
      this.lastEventId = undefined
      this.syncedAgentFingerprint = undefined
      this.pendingToolResultsToFlush = []
      await this.handoff.save({
        mode: 'local',
        ...(pulled ? { fileCount: pulled.totalTrackedFiles, syncEpoch: pulled.epoch } : {}),
        ...(bridge
          ? {
              pendingContextBridge: [
                '<cloud-workspace-to-local>',
                `Switched from Qoder Cloud Synchronized Workspace (\`${CLOUD_WORKSPACE_MOUNT_DIR}\`) to local host execution.`,
                bridge,
                '</cloud-workspace-to-local>',
              ].join('\n'),
            }
          : {}),
      })
    }

    return this.executeStepBody(decision, !webOnly && this.handoff.isCloudMode, undefined, turn, step, signal)
  }

  private async executeStepBody(
    decision: Extract<PreparedStep, { kind: 'enter' }>,
    cloudSandbox: boolean,
    cloudWorkspaceCtx:
      | { readonly preSync: CloudWorkspaceSyncSummary; readonly binding: CloudWorkspaceBindingInfo }
      | undefined,
    turn: number,
    step: number,
    signal: AbortSignal,
  ): Promise<StepEndReason | null> {
    const { assembly, webOnly } = decision
    const wantHostBrowserInCloud = Boolean(cloudWorkspaceCtx && this.handoff.hostBrowserEnabled)
    const wantHostCuaInCloud = Boolean(cloudWorkspaceCtx && this.handoff.hostComputerUseEnabled)
    const allowHostCustomToolsInCloud = wantHostBrowserInCloud || wantHostCuaInCloud
    // A plugin may contribute schemas directly, outside the DSH tool registry.
    const tools = webOnly
      ? []
      : cloudSandbox
        ? allowHostCustomToolsInCloud
          ? assembly.tools.filter(
              tool =>
                (wantHostBrowserInCloud && tool.name === LOCAL_BROWSER_TOOL_NAME) ||
                (wantHostCuaInCloud && isHostCuaToolName(tool.name)),
            )
          : []
        : assembly.tools
    let firstAttempt = true

    while (true) {
      const preparedCall = await this.prepareRequest(turn, step, decision.selection, signal)
      this.assertTurnPreset()
      const { config } = preparedCall
      const effectiveSelection: ModelSelection = {
        provider: config.provider,
        model: config.model,
        ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
      }
      const currentContext = webOnly ? undefined : this.loopCtx.systemPrompt.refreshContext(assembly, {
        ...assembleContextFor(this, signal),
        modelSelection: effectiveSelection,
      })
      const context = currentContext && this.runtimeContext.project(renderContextSections(currentContext))
      signal.throwIfAborted()

      const startsRequestSeries = firstAttempt && decision.startsRequestSeries === true
      for (const { message, intent } of assembly.systemUpdates(!firstAttempt)) {
        this.session.append('system/message', { turn, step, message }, intent)
      }

      const admittedStepMessages: UserMessage[] = []
      let contextAdmitted = false
      if (firstAttempt) {
        for (const message of decision.messages) {
          if (message.source.kind === 'runtime-context') {
            if (context !== undefined && !contextAdmitted) {
              this.session.append('user/message', context, { surfaceOp: 'append' })
              admittedStepMessages.push(context)
              contextAdmitted = true
            }
          } else {
            this.session.append('user/message', message, { surfaceOp: 'append' })
            admittedStepMessages.push(message)
          }
        }
      }
      if (context !== undefined && !contextAdmitted) {
        this.session.append('user/message', context, { surfaceOp: 'append' })
        admittedStepMessages.push(context)
      }
      firstAttempt = false

      const header = this.recordRequestEnvelope(config, preparedCall, tools, { turn, step }, startsRequestSeries, signal)
      const cloud = config.provider === QODER_CLOUD_AGENTS_PROVIDER
        ? await this.openCloudStep(
            preparedCall,
            renderPrompt(assembly),
            tools,
            webOnly,
            cloudSandbox,
            admittedStepMessages,
            signal,
            cloudWorkspaceCtx ? { ...cloudWorkspaceCtx, assembly } : undefined,
          )
        : undefined
      if (cloud === null) return { kind: 'completed' }

      const live = new KernelAssistantStreamAttempt(
        this.session.id,
        ++this.assistantAttemptCounter,
        () => ++this.assistantStreamRevision,
        turn,
        step,
        frame => { this.dispatch.emit('agent/assistant-stream', { frame }) },
      )

      let started = false
      const attemptStartTime = Date.now()
      let attemptEndTime = attemptStartTime
      let pendingToolIds: readonly string[] = []
      try {
        signal.throwIfAborted()
        live.start()
        started = true
        if (cloud) {
          const outcome = await projectRemoteStepStream({
            client: cloud.client,
            dshSessionId: String(this.id),
            remoteSessionId: this.remoteSessionId!,
            initialLastEventId: this.lastEventId,
            ...cloud.subscription,
            settledToolEventIds: [...this.delivery.confirmed],
            syncedAgentFingerprint: this.syncedAgentFingerprint ?? 'cloud-sandbox',
            cloudSandbox,
            allowHostCustomTools: allowHostCustomToolsInCloud,
            signal,
            onChunk: chunk => { live.push(chunk) },
            onTotalCredits: (total, remoteId) => recordCredits(this.session, total, remoteId),
          })
          this.lastEventId = outcome.lastEventId
          pendingToolIds = outcome.pendingCustomToolEventIds
          if (this.handoff.state !== undefined) {
            await this.handoff.updateCursor(outcome.lastEventId)
          }
        } else {
          // DSH adapters consume the full admitted surface, including prior tool results.
          const request = markAgentLoopRequest(Object.freeze({
            ...deepFreeze(header).config,
            messages: deepFreeze(this.session.deriveMessages()),
            toolHistory: this.session.toolHistory(),
            ...(header.tools === undefined ? {} : { tools: header.tools }),
            sessionId: this.session.id,
            signal,
          }))
          for await (const chunk of preparedCall.stream(request)) {
            signal.throwIfAborted()
            live.push(chunk)
          }
        }
        attemptEndTime = Math.max(attemptStartTime, Date.now())
        signal.throwIfAborted()
      } catch (error: unknown) {
        if (!started) throw error
        try {
          if (signal.aborted) {
            const content = live.interruptedBlocks()
            if (content.length > 0) {
              live.settle('assistant/message', () =>
                this.session.append('assistant/message', {
                  turn,
                  step,
                  message: createAssistantMessage({
                    content,
                    source: {
                      provider: config.provider,
                      model: config.model,
                      ...(live.replayState === undefined ? {} : { replayState: live.replayState }),
                    },
                  }),
                  interrupted: true,
                  ...(live.usage === undefined ? {} : { usage: live.usage }),
                  stream: live.stream,
                }, { surfaceOp: 'append' }).seq)
            } else {
              live.settle(
                'assistant/attempt',
                () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
              )
            }
          } else {
            live.settle(
              'assistant/attempt',
              () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
            )
          }
        } catch (settlementError: unknown) {
          throw new AggregateError(
            [error, settlementError],
            'Assistant stream failed and its durable settlement was rejected',
            { cause: error },
          )
        }
        throw error
      } finally {
        await cloud?.subscription.initialStream?.close().catch(() => {})
      }

      try {
        const finish = live.finish
        if (finish.kind === 'error' || finish.kind === 'aborted') {
          live.settle(
            'assistant/attempt',
            () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
          )
        }
        if (!cloud) {
          type RequestFinishDecision =
            | { readonly kind: 'retry'; readonly beforeResend?: () => Promise<void> }
            | undefined
          const finishAction = await (
            this.dispatch as unknown as {
              waterfall(
                event: 'agent/request-finish',
                payload: Record<string, unknown>,
                fallback: () => Promise<RequestFinishDecision>,
              ): Promise<RequestFinishDecision>
            }
          ).waterfall(
            'agent/request-finish',
            {
              turn,
              step,
              attemptId: live.attemptId,
              config,
              reason: finish,
              ...(live.usage === undefined ? {} : { usage: live.usage }),
              startTime: attemptStartTime,
              endTime: attemptEndTime,
              retryPolicy: preparedCall.retryPolicy,
              signal,
            },
            () => Promise.resolve<RequestFinishDecision>(undefined),
          )
          signal.throwIfAborted()
          if (finishAction?.kind === 'retry') {
            if (!live.ended) {
              live.settle(
                'assistant/attempt',
                () => this.session.append('assistant/attempt', { turn, step, stream: live.stream }).seq,
              )
            }
            signal.throwIfAborted()
            await finishAction.beforeResend?.()
            signal.throwIfAborted()
            continue
          }
        }
        if (finish.kind === 'error' || finish.kind === 'aborted') {
          if (finish.kind === 'aborted') {
            if (this.phase.kind === 'running') {
              this.phase.abort.abort({ kind: 'hook', reason: 'Model request cancelled' })
            }
            signal.throwIfAborted()
          }
          const action = await this.dispatch.waterfall(
            'agent/request-error',
            {
              turn,
              step,
              provider: config.provider,
              failure: finish.failure,
              // The cloud already accepted this input. Only the stream projector can resume it.
              retryPolicy: cloud ? undefined : preparedCall.retryPolicy,
              signal,
            },
            () => Promise.resolve<RequestErrorAction>(undefined),
          )
          signal.throwIfAborted()
          if (cloud || action?.kind !== 'retry') {
            throw LlmError.fromFailure(finish.failure)
          }
          continue
        }

        const message = createAssistantMessage({
          content: live.blocks(),
          source: {
            provider: config.provider,
            model: config.model,
            ...(live.replayState !== undefined ? { replayState: live.replayState } : {}),
          },
        })
        live.settle('assistant/message', () =>
          this.session.append('assistant/message', {
            turn,
            step,
            message,
            ...(live.usage === undefined ? {} : { usage: live.usage }),
            stream: live.stream,
          }, { surfaceOp: 'append' }).seq)

        if (finish.kind === 'max-tokens') return { kind: 'max-tokens' }

        const toolCalls = message.content.filter(block => block.type === 'tool-call')
        if (toolCalls.length === 0) return { kind: 'completed' }

        try {
          if (cloud) await this.delivery.start(this.remoteSessionId!, pendingToolIds, webOnly)
          this.assertTurnPreset()
          if (webOnly) {
            // Native web tools execute remotely. Reject stray custom calls even
            // if a matching local tool was installed after this step started.
            this.pendingToolResultsToFlush = toolCalls.map(call => {
              const content = [{ type: 'text' as const, text: 'Local tools are disabled in Qoder Chat.' }]
              this.session.append('tool/result', {
                turn, step, message: createToolResultMessage({ callId: call.id, content, isError: true }),
              }, { surfaceOp: 'append' })
              return { type: 'user.custom_tool_result', custom_tool_use_id: call.id, content, is_error: true }
            })
            await this.deps.flush()
            return null
          }
          const result = await this.loopCtx.tools.execute({
            calls: toolCalls,
            signal,
            agent: this,
            log: { turn, step },
            maxParallelToolCalls: this.deps.maxParallelToolCalls(),
            toolStep: decision.toolStep,
          })
          for (const extraContext of result.additionalContexts) {
            this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [extraContext])
          }
          if (!cloud) return result.concluded ? { kind: 'completed' } : null
          this.pendingToolResultsToFlush = pendingToolResults(pendingToolIds, result.results)
          if (result.concluded) {
            await this.delivery.conclude()
            await this.flushAndStop(cloud.client, cloud.newContent(), signal)
            return { kind: 'completed' }
          }
          await this.deps.flush()
          this.assertTurnPreset()
          return null
        } catch (error: unknown) {
          if (!(error instanceof ToolBatchExecutionError)) throw error
          for (const extraContext of error.partial.additionalContexts) {
            this.inbox.splice('next-step', this.inbox.nextStep.length, 0, [extraContext])
          }
          if (cloud && this.remoteSessionId !== undefined) {
            this.cancelRemoteBestEffort(this.remoteSessionId)
          }
          throw error.cause
        }
      } catch (error: unknown) {
        if (!live.ended) live.abandon()
        throw error
      }
    }
  }

  private async flushAndStop(client: QoderCloudAgentsTransport, content: ManagedContent, signal: AbortSignal): Promise<void> {
    const id = this.remoteSessionId!
    this.assertTurnPreset()
    const receipt = await this.delivery.findReceipt(client, id, this.lastEventId, signal)
    this.assertTurnPreset()
    if (!receipt) {
      const events = await content.toolResults(this.pendingToolResultsToFlush)
      this.assertTurnPreset()
      await client.sendEvents(id, events, signal, this.delivery.pendingKey)
    }
    // Keep the stop intent recoverable until the remote turn is closed.
    await client.cancelSession(id, signal)
    await this.delivery.acknowledge()
    this.pendingToolResultsToFlush = []
  }

  private async openCloudStep(
    prepared: PreparedLlmCall,
    systemPrompt: string,
    tools: readonly ToolSchema[],
    webOnly: boolean,
    cloudSandbox: boolean,
    messages: readonly UserMessage[],
    signal: AbortSignal,
    cloudWorkspaceCtx?: {
      readonly preSync: CloudWorkspaceSyncSummary
      readonly binding: CloudWorkspaceBindingInfo
      readonly assembly?: PromptAssembly
      readonly systemPrompt?: string
    },
  ) {
    const { config } = prepared
    const allowHostBrowserInCloud = Boolean(cloudWorkspaceCtx && this.handoff.hostBrowserEnabled)
    const allowHostCuaInCloud = Boolean(cloudWorkspaceCtx && this.handoff.hostComputerUseEnabled)
    const allowHostCustomToolsInCloud = allowHostBrowserInCloud || allowHostCuaInCloud
    const customTools = cloudSandbox && !allowHostCustomToolsInCloud ? [] : toCustomTools(tools)
    const client = await this.deps.resolveClient(signal)
    let cloudWorkspacePrompt: string | undefined
    if (cloudWorkspaceCtx) {
      const { identity } = cloudWorkspaceCtx.binding
      let discovered: DiscoveredCloudWorkspaceContext | undefined
      if (identity.canonicalCwd) {
        discovered = await discoverCloudWorkspaceContextFromLocal(
          identity.canonicalCwd,
          identity.mountDir,
        ).catch(() => undefined)
      } else if (client.agenticStorage) {
        discovered = await discoverCloudWorkspaceContextFromStorage(
          client.agenticStorage,
          cloudWorkspaceCtx.binding.storageId,
          identity.storagePrefix,
          identity.mountDir,
          signal,
        ).catch(() => undefined)
      }
      this.lastDiscoveredWorkspaceContext = discovered
      const cuaToolMounted = allowHostCuaInCloud && tools.some(t => isHostCuaToolName(t.name))
      const cuaPromptSupplement =
        cuaToolMounted && cloudWorkspaceCtx.assembly
          ? await extractHostCuaPromptSupplement(this.loopCtx, this, cloudWorkspaceCtx.assembly, signal)
          : undefined
      cloudWorkspacePrompt = buildCloudWorkspaceSystemPrompt(identity, discovered, {
        hostBrowserEnabled: allowHostBrowserInCloud,
        hostComputerUseEnabled: cuaToolMounted,
        cuaPromptSupplement,
      })
    }
    const promptHash = cloudWorkspacePrompt
      ? sha256Hex(new TextEncoder().encode(cloudWorkspacePrompt)).slice(0, 16)
      : ''
    const customToolKey = customTools.map(t => t.name).sort().join(',')
    const fingerprint = cloudWorkspaceCtx
      ? `cloud-workspace:${cloudWorkspaceCtx.binding.identity.workspaceKey}:${config.model}:${config.reasoningEffort ?? ''}:${promptHash}:hb=${allowHostBrowserInCloud ? 1 : 0}:cua=${allowHostCuaInCloud ? 1 : 0}:${customToolKey}`
      : cloudSandbox
        ? `cloud-sandbox:${config.model}:${config.reasoningEffort ?? ''}`
        : fingerprintSessionAgentState({
            model: config.model,
            ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: String(config.reasoningEffort) }),
            systemPrompt,
            customTools,
            webOnly,
          })
    const newContent = () => new ManagedContent(this.ctx, client, signal, {
      vision: prepared.inputModalities?.includes('image') === true,
      workspace: (!webOnly && !cloudSandbox) || allowHostCustomToolsInCloud,
      checkPreset: () => this.assertTurnPreset(),
    })
    const subscription = await this.dispatchToRemoteSession(
      client,
      config,
      systemPrompt,
      customTools,
      webOnly,
      cloudSandbox,
      fingerprint,
      messages,
      newContent(),
      signal,
      cloudWorkspaceCtx && cloudWorkspacePrompt
        ? { ...cloudWorkspaceCtx, systemPrompt: cloudWorkspacePrompt }
        : cloudWorkspaceCtx,
    )
    if (subscription === null) return null
    return { client, subscription, newContent }
  }

  private async dispatchToRemoteSession(
    client: QoderCloudAgentsTransport,
    config: LlmCallConfig,
    renderedPrompt: string,
    customTools: ReturnType<typeof toCustomTools>,
    webOnly: boolean,
    cloudSandbox: boolean,
    desiredFingerprint: string,
    admittedStepMessages: readonly UserMessage[],
    content: ManagedContent,
    signal: AbortSignal,
    cloudWorkspaceCtx?: {
      readonly preSync: CloudWorkspaceSyncSummary
      readonly binding: CloudWorkspaceBindingInfo
      readonly systemPrompt?: string
    },
  ) {
    const model = { id: config.model, ...(config.reasoningEffort ? { effort: String(config.reasoningEffort) } : {}) }
    if (cloudWorkspaceCtx && this.handoff.mode !== 'cloud-workspace') {
      // Transitioning from local/uninitialized session into Stage 3 cloud-workspace mode.
      this.remoteSessionId = undefined
      this.boundClient = undefined
      this.lastEventId = undefined
      this.syncedAgentFingerprint = undefined
    }
    if (this.remoteSessionId && client !== this.boundClient) {
      try {
        await client.verifyBinding?.(
          this.remoteSessionId,
          String(this.id),
          signal,
          cloudSandbox ? 'cloud' : 'self_hosted',
        )
        // On resume, re-apply and validate the preset's tool policy before sending any input.
        this.syncedAgentFingerprint = undefined
      } catch (verifyErr) {
        signal.throwIfAborted()
        // In Stage 3 `cloud-workspace` mode, all project files live persistently in Agentic Storage
        // (`/mnt/buckets/workspace`) and conversation history lives locally in DSH; if an old remote
        // cloud session expired or was archived, transparently bind a fresh cloud workspace session.
        if (!cloudWorkspaceCtx) throw verifyErr
        this.remoteSessionId = undefined
        this.lastEventId = undefined
        this.syncedAgentFingerprint = undefined
        this.pendingToolResultsToFlush = []
        this.workspaceCoordinator?.resetSessionMountState(String(this.id))
      }
    }
    if (!cloudSandbox && this.remoteSessionId && this.pendingForkPreamble) {
      // A binding can outlive both a failed setup and a lost first-send response.
      if (!client.listSessionEvents) throw new Error('Cannot verify whether the fork history was delivered.')
      for await (const event of client.listSessionEvents(this.remoteSessionId, undefined, signal, ['user.message'])) {
        if (event.type === 'user.message') {
          this.pendingForkPreamble = undefined
          break
        }
      }
    }
    this.assertTurnPreset()
    if (cloudWorkspaceCtx) {
      const { binding, preSync } = cloudWorkspaceCtx
      const wsPrompt = cloudWorkspaceCtx.systemPrompt ?? buildCloudWorkspaceSystemPrompt(binding.identity)
      if (!this.remoteSessionId) {
        if (!client.createCloudWorkspaceSession) {
          throw new Error('当前 Qoder Cloud Agents 客户端传输层未实现 createCloudWorkspaceSession。')
        }
        const priorTranscript = summarizeRecentConversation(
          this.session.deriveMessages().slice(0, -Math.max(admittedStepMessages.length, 1)),
        )
        const created = await client.createCloudWorkspaceSession(
          {
            model: model.id,
            reasoningEffort: model.effort,
            systemPrompt: wsPrompt,
            customTools,
            workspaceKey: binding.identity.workspaceKey,
            environmentName: binding.identity.environmentName,
            prefix: binding.identity.storagePrefix,
            storageId: binding.storageId,
            cloudEnvironmentId: binding.cloudEnvironmentId,
            title: `DSH Cloud Workspace · ${binding.identity.workspaceName}`,
            metadata: {
              dsh_session_id: String(this.id),
              workspace_name: binding.identity.workspaceName,
            },
            onCreated: async (id, envId, stgId) => {
              this.remoteSessionId = id
              await this.delivery.bind(id)
              await this.handoff.save({
                mode: 'cloud-workspace',
                remoteSessionId: id,
                cloudEnvironmentId: envId,
                cloudWorkspaceDir: CLOUD_WORKSPACE_MOUNT_DIR,
                workspaceName: binding.identity.workspaceName,
                workspaceKey: binding.identity.workspaceKey,
                storageId: stgId,
                storagePrefix: binding.identity.storagePrefix,
                syncEpoch: preSync.epoch,
                conflictCount: preSync.conflicts.length + preSync.unresolvedConflicts.length,
                fileCount: preSync.totalTrackedFiles,
                ...(this.handoff.hostBrowserEnabled ? { hostBrowserEnabled: true } : {}),
                ...(this.handoff.hostComputerUseEnabled ? { hostComputerUseEnabled: true } : {}),
                ...(priorTranscript
                  ? {
                      pendingBootstrapPrompt: [
                        '<cloud-workspace-context>',
                        `Persistent workspace "${binding.identity.workspaceName}" is mounted at \`${CLOUD_WORKSPACE_MOUNT_DIR}\` (${preSync.totalTrackedFiles} synchronized files).`,
                        'Prior conversation history in this session:',
                        priorTranscript,
                        '</cloud-workspace-context>',
                      ].join('\n'),
                    }
                  : {}),
              })
            },
          },
          signal,
        )
        this.remoteSessionId = created.id
        if (this.delivery.binding !== created.id) await this.delivery.bind(created.id)
        this.syncedAgentFingerprint = desiredFingerprint
      } else if (this.syncedAgentFingerprint !== desiredFingerprint && client.updateCloudSandboxSessionAgent) {
        await client.updateCloudSandboxSessionAgent(
          this.remoteSessionId,
          { model, systemPrompt: wsPrompt, customTools },
          signal,
        )
        this.syncedAgentFingerprint = desiredFingerprint
      } else {
        this.syncedAgentFingerprint = desiredFingerprint
      }
    } else if (cloudSandbox) {
      if (!this.remoteSessionId) {
        throw new Error('Cloud sandbox session binding is missing. Run `/handoff local` to reset.')
      }
      if (this.syncedAgentFingerprint !== desiredFingerprint && client.updateCloudSandboxSessionAgent) {
        await client.updateCloudSandboxSessionAgent(this.remoteSessionId, { model }, signal)
        this.syncedAgentFingerprint = desiredFingerprint
      } else {
        this.syncedAgentFingerprint = desiredFingerprint
      }
    } else if (this.remoteSessionId === undefined) {
      const created = await client.createKernelSession({
        model: model.id,
        reasoningEffort: model.effort,
        systemPrompt: renderedPrompt,
        customTools,
        webOnly,
        onCreated: async id => {
          this.remoteSessionId = id
          await this.delivery.bind(id)
          if (this.handoff.state !== undefined) {
            await this.handoff.save({
              mode: 'local',
              remoteSessionId: id,
              ...(this.handoff.state.pendingContextBridge === undefined
                ? {}
                : { pendingContextBridge: this.handoff.state.pendingContextBridge }),
            })
          }
        },
        metadata: {
          dsh_session_id: String(this.id),
          ...(!webOnly && this.session.header.cwd ? { cwd: this.session.header.cwd.slice(0, 512) } : {}),
        },
      }, signal)
      this.remoteSessionId = created.id
      if (!this.delivery.binding) await this.delivery.bind(created.id)
      if (this.handoff.state !== undefined && this.handoff.state.remoteSessionId !== created.id) {
        await this.handoff.save({
          mode: 'local',
          remoteSessionId: created.id,
          ...(this.handoff.state.pendingContextBridge === undefined
            ? {}
            : { pendingContextBridge: this.handoff.state.pendingContextBridge }),
        })
      }
      this.syncedAgentFingerprint = desiredFingerprint
    } else if (this.syncedAgentFingerprint !== desiredFingerprint) {
      await client.updateKernelSessionAgent(this.remoteSessionId, {
        model, systemPrompt: renderedPrompt, customTools, webOnly,
      }, signal)
      this.syncedAgentFingerprint = desiredFingerprint
    }

    this.boundClient = client
    const id = this.remoteSessionId
    const allowHostCustomToolsInCloud = Boolean(
      cloudWorkspaceCtx && (this.handoff.hostBrowserEnabled || this.handoff.hostComputerUseEnabled),
    )
    const results = cloudSandbox && !allowHostCustomToolsInCloud ? [] : this.pendingToolResultsToFlush
    this.assertTurnPreset()
    let outbound: ManagedAgentsEventParamsUnion[]
    let clearHandoffPreamble = false
    if (results.length) {
      if (this.delivery.stopping) {
        await this.flushAndStop(client, content, signal)
        return null
      }
      const receipt = await this.delivery.findReceipt(client, id, this.lastEventId, signal)
      if (receipt) {
        await this.delivery.acknowledge()
        this.pendingToolResultsToFlush = []
        return { initialStream: undefined, sentEventId: receipt }
      }
      outbound = await content.toolResults(results)
    } else {
      const bridgeText = cloudSandbox
        ? this.handoff.state?.pendingBootstrapPrompt
        : this.handoff.state?.pendingContextBridge
      const effectivePreamble: readonly ContentBlock[] | undefined = bridgeText
        ? [{ type: 'text', text: bridgeText }, ...(this.pendingForkPreamble ?? [])]
        : this.pendingForkPreamble
      clearHandoffPreamble = bridgeText !== undefined
      const effectiveMessages = admittedStepMessages.length > 0
        ? admittedStepMessages
        : [createUserMessage({ content: [{ type: 'text', text: 'Continue.' }], source: { kind: 'user' } })]
      outbound = await prepareUserEvents(effectiveMessages, content, effectivePreamble)
    }
    if (!outbound.length) throw new LlmError('No input to send to Qoder Cloud Agents.', 'INVALID_REQUEST')
    const subscription = await sendWithStream(
      client, id, outbound, signal, this.delivery.pendingKey, () => this.assertTurnPreset(),
    )
    try {
      if (results.length) {
        await this.delivery.acknowledge()
        this.pendingToolResultsToFlush = []
      }
      this.pendingForkPreamble = undefined
      if (clearHandoffPreamble) {
        await this.handoff.updateCursor(this.lastEventId, true)
      }
      return subscription
    } catch (error) {
      await subscription.initialStream?.close().catch(() => {})
      throw error
    }
  }

  private async prepareRequest(
    turn: number,
    step: number,
    selection: Readonly<ModelSelection>,
    signal: AbortSignal,
  ): Promise<PreparedLlmCall> {
    const maxTokens = this.options.maxTokens
    const persisted: Partial<LlmCallConfig> = this.requestHeaderLogged
      ? requestProposal(this.session.requestHeader()!)
      : maxTokens === undefined
        ? {}
        : { maxTokens }
    const { provider: _provider, model: _model, reasoningEffort: _effort, ...controls } = persisted
    const seedConfig = deepFreeze(structuredClone({ ...controls, ...selection }))
    const proposedConfig = await this.dispatch.waterfall(
      'agent/request',
      { turn, step, signal },
      () => Promise.resolve(seedConfig),
    )
    signal.throwIfAborted()
    if (proposedConfig.provider !== selection.provider || proposedConfig.model !== selection.model
        || proposedConfig.reasoningEffort !== selection.reasoningEffort) {
      throw new Error('agent/request cannot change the model selected for this step')
    }
    this.assertTurnPreset()
    let effectiveConfig = proposedConfig
    if (proposedConfig.provider === QODER_CLOUD_AGENTS_PROVIDER && this.deps.reconcileModel !== undefined) {
      const reconciled = await this.deps.reconcileModel(selection, signal)
      signal.throwIfAborted()
      this.assertTurnPreset()
      if (reconciled.model !== selection.model || reconciled.reasoningEffort !== selection.reasoningEffort) {
        this.model.select(reconciled)
        const { provider: _p, model: _m, reasoningEffort: _e, ...rest } = proposedConfig
        effectiveConfig = deepFreeze(structuredClone({ ...rest, ...reconciled }))
      }
    }
    return this.loopCtx.llm.prepareCall(effectiveConfig, signal)
  }

  private recordRequestEnvelope(
    config: LlmCallConfig,
    preparedCall: PreparedLlmCall,
    tools: readonly ToolSchema[],
    position: { turn: number; step: number },
    startsRequestSeries: boolean,
    signal: AbortSignal,
  ): EpochHeader {
    const { session } = this
    const surfaceGeneration = session.surface.contentGeneration
    const header = canonicalHeader({
      config,
      adapterDefaults: preparedCall.adapterDefaults,
      ...(tools.length > 0 ? { tools: [...tools] } : {}),
    })
    const baseline = session.requestHeader()
    const startsSeries = startsRequestSeries || this.requestSurfaceGeneration !== surfaceGeneration
    let headerSeq: SessionSeq | undefined
    if (!this.requestHeaderLogged) {
      headerSeq = session.append('request/header', {
        header,
        reason: baseline === undefined ? 'initial' : 'resume',
        ...(startsSeries ? { startsSeries: true } : {}),
      }).seq
      this.requestHeaderLogged = true
    } else if (baseline === undefined || !headerEquals(baseline, header)) {
      headerSeq = session.append('request/header', {
        header,
        reason: 'change',
        ...(startsSeries ? { startsSeries: true } : {}),
      }).seq
    } else if (startsSeries) {
      session.append('request/header', { header, reason: 'series' })
    }

    if (baseline !== undefined && headerSeq !== undefined) {
      const previousNames = new Set(baseline.tools?.map(tool => tool.name))
      const currentNames = new Set(tools.map(tool => tool.name))
      const additions = tools
        .filter(tool => !previousNames.has(tool.name))
        .map(tool => ({ type: 'tool-addition' as const, toolName: tool.name }))
      const removals = (baseline.tools ?? [])
        .filter(tool => !currentNames.has(tool.name))
        .map(tool => ({ type: 'tool-removal' as const, toolName: tool.name }))
      if (additions.length > 0 || removals.length > 0) {
        session.append('developer/message', {
          ...position,
          message: createDeveloperMessage({
            source: { kind: 'tool-registry' },
            content: [...additions, ...removals],
          }),
          ...(additions.length > 0 ? { headerSeq } : {}),
        }, { surfaceOp: 'append' })
      }
    }
    this.requestSurfaceGeneration = surfaceGeneration

    const contextWindow = preparedCall.context?.contextWindow
    const systemPromptUpdate = preparedCall.systemPromptUpdate
    const requestContext: RequestContext = {
      provider: config.provider,
      model: config.model,
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(systemPromptUpdate === undefined ? {} : { systemPromptUpdate }),
    }
    const previousContext = session.requestContext()
    if (
      previousContext?.provider !== requestContext.provider ||
      previousContext.model !== requestContext.model ||
      previousContext.contextWindow !== requestContext.contextWindow ||
      previousContext.systemPromptUpdate !== requestContext.systemPromptUpdate
    ) {
      session.append('request/context', requestContext)
    }
    signal.throwIfAborted()
    return header
  }
}
