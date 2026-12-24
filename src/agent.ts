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
  errorChain,
  markAgentLoopRequest,
  type ContentBlock,
  type LlmCallConfig,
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
import { DEFAULT_MODEL_ID, QODER_CLOUD_AGENTS_PROVIDER } from './constants.ts'
import { QoderCloudAgentsError, sendWithStream, type QoderCloudAgentsTransport } from './client.ts'
import { KernelAssistantStreamAttempt } from './assistant-stream.ts'
import { recordCredits } from './credits.ts'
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

export class QoderCloudAgent implements Agent {
  readonly model: PresetModel
  readonly inbox: KernelInbox
  readonly scope: Scope
  readonly ctx: Context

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
  }

  /** Old stock sessions may contain Qoder records. Only reopen them for Qoder presets. */
  private async restoreRemoteSession(): Promise<void> {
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
    return this.remoteSessionId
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

  cancel(cause: AgentCancelCause, options: CancelOptions = {}): void {
    try {
      if (!options.keepInbox) this.inbox.clear()
    } finally {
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
    const toolStep = ToolStep.capture(webOnly ? { getAll: () => [] } : this.loopCtx.tools, this)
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
    // A plugin may contribute schemas directly, outside the DSH tool registry.
    const tools = webOnly ? [] : assembly.tools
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
        ? await this.openCloudStep(preparedCall, renderPrompt(assembly), tools, webOnly, admittedStepMessages, signal)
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
            syncedAgentFingerprint: this.syncedAgentFingerprint!,
            signal,
            onChunk: chunk => { live.push(chunk) },
            onTotalCredits: total => recordCredits(this.session, total),
          })
          this.lastEventId = outcome.lastEventId
          pendingToolIds = outcome.pendingCustomToolEventIds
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
          if (finish.kind === 'aborted') {
            this.phase.abort.abort({ kind: 'hook', reason: 'Model request cancelled' })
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
    messages: readonly UserMessage[],
    signal: AbortSignal,
  ) {
    const { config } = prepared
    const customTools = toCustomTools(tools)
    const fingerprint = fingerprintSessionAgentState({
      model: config.model,
      ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: String(config.reasoningEffort) }),
      systemPrompt,
      customTools,
      webOnly,
    })
    const client = await this.deps.resolveClient(signal)
    const newContent = () => new ManagedContent(this.ctx, client, signal, {
      vision: prepared.inputModalities?.includes('image') === true,
      workspace: !webOnly,
      checkPreset: () => this.assertTurnPreset(),
    })
    const subscription = await this.dispatchToRemoteSession(
      client, config, systemPrompt, customTools, webOnly, fingerprint, messages, newContent(), signal,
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
    desiredFingerprint: string,
    admittedStepMessages: readonly UserMessage[],
    content: ManagedContent,
    signal: AbortSignal,
  ) {
    const model = { id: config.model, ...(config.reasoningEffort ? { effort: String(config.reasoningEffort) } : {}) }
    if (this.remoteSessionId && client !== this.boundClient) {
      await client.verifyBinding?.(this.remoteSessionId, String(this.id), signal)
      // On resume, re-apply and validate the preset's tool policy before sending any input.
      this.syncedAgentFingerprint = undefined
    }
    if (this.remoteSessionId && this.pendingForkPreamble) {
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
    if (this.remoteSessionId === undefined) {
      const created = await client.createKernelSession({
        model: model.id,
        reasoningEffort: model.effort,
        systemPrompt: renderedPrompt,
        customTools,
        webOnly,
        onCreated: async id => {
          this.remoteSessionId = id
          await this.delivery.bind(id)
        },
        metadata: {
          dsh_session_id: String(this.id),
          ...(!webOnly && this.session.header.cwd ? { cwd: this.session.header.cwd.slice(0, 512) } : {}),
        },
      }, signal)
      this.remoteSessionId = created.id
      if (!this.delivery.binding) await this.delivery.bind(created.id)
      this.syncedAgentFingerprint = desiredFingerprint
    } else if (this.syncedAgentFingerprint !== desiredFingerprint) {
      await client.updateKernelSessionAgent(this.remoteSessionId, {
        model, systemPrompt: renderedPrompt, customTools, webOnly,
      }, signal)
      this.syncedAgentFingerprint = desiredFingerprint
    }

    this.boundClient = client
    const id = this.remoteSessionId
    const results = this.pendingToolResultsToFlush
    this.assertTurnPreset()
    let outbound: ManagedAgentsEventParamsUnion[]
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
      outbound = await prepareUserEvents(admittedStepMessages, content, this.pendingForkPreamble)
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
