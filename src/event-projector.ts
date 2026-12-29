/**
 * Projects Qoder Cloud Agents SSE events (including live `event_start` / `event_delta`
 * previews, `agent.thinking`, `agent.message`, `agent.custom_tool_use`, `span.model_request_end`,
 * `session.error`, and `session.status_idle`) onto `dsh` `StreamChunk` frames.
 *
 * @module dsh-agent-qoder-cloud-agents/event-projector
 */

import {
  ToolCallId,
  type FinishReason,
  type LlmFailure,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { MAX_STREAM_RECONNECTS } from './constants.ts'
import { QoderCloudAgentsError, type QoderCloudAgentsTransport, type SessionEvent } from './client.ts'
import type { RemoteSessionReplayState } from './runtime-context.ts'
import { decodeWireToolName } from './tools-bridge.ts'

export interface DeliveredArtifactRef {
  readonly fileId: string
  readonly filename: string
  readonly size?: number
}

export interface StepStreamOutcome {
  readonly lastEventId: string | undefined
  readonly pendingCustomToolEventIds: readonly string[]
  readonly deliveredArtifacts?: readonly DeliveredArtifactRef[]
}

export interface ProjectStepStreamOptions {
  readonly client: QoderCloudAgentsTransport
  readonly dshSessionId: string
  readonly remoteSessionId: string
  readonly initialLastEventId: string | undefined
  /** Opened before POST /events, including for a new session without a cursor. */
  readonly initialStream?: AsyncIterable<SessionEvent>
  /** Acknowledged outbound event. Only used as a recovery anchor, never an inbound delivery receipt. */
  readonly sentEventId?: string
  readonly settledToolEventIds?: readonly string[]
  readonly syncedAgentFingerprint: string
  /** True when projecting a `cloud` sandbox handoff session whose built-in tools execute remotely. */
  readonly cloudSandbox?: boolean
  /** True when a `cloud-workspace` session mounts hybrid host custom tools (such as `local_browser`). */
  readonly allowHostCustomTools?: boolean
  readonly signal: AbortSignal
  readonly onChunk: (chunk: StreamChunk) => void
  /** Cumulative session Credits. Each snapshot replaces the previous value for that remoteSessionId. */
  readonly onTotalCredits?: (totalCredits: number, remoteSessionId: string) => void
  /** Backoff sleep hook overridable in tests. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

interface RawEventShape {
  readonly id?: string
  readonly type: string
  readonly event_id?: string
  readonly custom_tool_use_id?: string
  readonly tool_use_id?: string
  readonly mcp_server_name?: string
  readonly is_error?: boolean | null
  readonly file_id?: string
  readonly original_filename?: string
  readonly size?: number
  readonly event?: { readonly id?: string; readonly type?: string }
  readonly delta?: {
    readonly type?: string
    readonly content?: { readonly type?: string; readonly text?: string }
  }
  readonly content?: unknown
  readonly name?: string
  readonly input?: unknown
  readonly total_credits?: number
  readonly model_usage?: {
    readonly input_tokens?: number
    readonly output_tokens?: number
    readonly cache_read_input_tokens?: number
    readonly cache_creation_input_tokens?: number
  } | null
  readonly error?: {
    readonly type?: string
    readonly message?: string
    readonly retry_status?: { readonly type?: string }
  } | null
  readonly stop_reason?: {
    readonly type?: string
    readonly event_ids?: readonly string[]
  } | null
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function addLegacyUsage(previous: TokenUsage | undefined, usage: RawEventShape['model_usage']): TokenUsage | null {
  const {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: read = 0,
    cache_creation_input_tokens: write = 0,
  } = usage ?? {}
  if (!isTokenCount(input) || !isTokenCount(output) || !isTokenCount(read) || !isTokenCount(write)) return null
  const totalTokens = (previous?.totalTokens ?? 0) + input + output + read + write
  if (!Number.isSafeInteger(totalTokens)) return null
  const cacheReadTokens = (previous?.cacheReadTokens ?? 0) + read
  const cacheWriteTokens = (previous?.cacheWriteTokens ?? 0) + write
  return {
    inputTokens: (previous?.inputTokens ?? 0) + input,
    outputTokens: (previous?.outputTokens ?? 0) + output,
    totalTokens,
    ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
  }
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (item !== null && typeof item === 'object' && (item as { type?: unknown }).type === 'text') {
      const text = (item as { text?: unknown }).text
      if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.join('')
}

function extractThinkingText(event: RawEventShape): string {
  const fromContent = extractMessageText(event.content)
  if (fromContent.length > 0) return fromContent
  const rawThinking = (event as { thinking?: unknown }).thinking
  return typeof rawThinking === 'string' ? rawThinking : ''
}

function serializeToolArguments(input: unknown): string {
  if (typeof input === 'string') {
    try {
      JSON.parse(input)
      return input
    } catch {
      return JSON.stringify({ value: input })
    }
  }
  if (input === undefined || input === null) return '{}'
  return JSON.stringify(input)
}

function idleReason(stop: string | undefined, failure?: LlmFailure): FinishReason {
  if (stop === 'cancelled') {
    return { kind: 'aborted', failure: { code: 'ABORTED', message: 'Remote turn cancelled.' } }
  }
  if (failure) return { kind: 'error', failure }
  switch (stop) {
    case 'end_turn': return { kind: 'stop' }
    case 'max_tokens': return { kind: 'max-tokens' }
    case 'max_turns':
    case 'budget_reached':
    case 'retries_exhausted':
    case 'error':
      return {
        kind: 'error',
        failure: {
          code: stop === 'error' ? 'SESSION_ERROR' : stop.toUpperCase(),
          message: `Qoder Cloud Agents stopped this turn (${stop}).`,
        },
      }
    default:
      return { kind: 'error', failure: {
        code: 'UNKNOWN_STOP_REASON',
        message: `Unrecognized Qoder Cloud Agents stop reason: ${stop ?? 'missing'}.`,
      } }
  }
}

interface TextPreview {
  index: number
  text: string
  /** Prefix the server can replay after reconnecting at the preceding buffered event. */
  replay: string
}

function unseenText(preview: TextPreview, delta: string): string {
  if (!preview.replay) return delta
  if (preview.replay.startsWith(delta)) {
    preview.replay = preview.replay.slice(delta.length)
    return ''
  }
  // A differently chunked replay may finish the prefix and include new text in one frame.
  // On divergence wait for the authoritative buffered event instead of appending twice.
  if (!delta.startsWith(preview.replay)) return ''
  const suffix = delta.slice(preview.replay.length)
  preview.replay = ''
  return suffix
}

function summarizeCloudToolInput(input: unknown): string {
  if (input === null || input === undefined) return ''
  if (typeof input === 'string') return input.length > 140 ? `${input.slice(0, 137)}…` : input
  if (typeof input !== 'object') return String(input)
  const rec = input as Record<string, unknown>
  for (const key of ['command', 'file_path', 'path', 'pattern', 'url', 'query', 'description']) {
    const val = rec[key]
    if (typeof val === 'string' && val.trim().length > 0) {
      const clean = val.trim().replace(/\s+/g, ' ')
      return clean.length > 140 ? `${clean.slice(0, 137)}…` : clean
    }
  }
  const raw = JSON.stringify(rec)
  if (raw === '{}') return ''
  return raw.length > 140 ? `${raw.slice(0, 137)}…` : raw
}

/**
 * Consume one model step from the remote Qoder Cloud Agents SSE stream until
 * `session.status_idle` (`end_turn` or `requires_action`) or a terminal error.
 */
export async function projectRemoteStepStream(
  options: ProjectStepStreamOptions,
): Promise<StepStreamOutcome> {
  const sleep = options.sleep ?? defaultSleep
  let lastEventId = options.initialLastEventId
  let nextBlockIndex = 0

  // Track open streaming previews keyed by previewed `event_id` so buffered
  // full events reconcile cleanly without duplicating already-streamed deltas.
  const openTextPreviews = new Map<string, TextPreview>()
  const thinkingIds = new Set<string>()
  const seenBufferedEventIds = new Set<string>()
  if (lastEventId) seenBufferedEventIds.add(lastEventId)
  const calls = new Map<string, RawEventShape>()
  const cloudBuiltInToolIds = new Set<string>()
  const deliveredArtifacts: DeliveredArtifactRef[] = []
  const settled = new Set(options.settledToolEventIds)
  const pendingCustomToolEventIds: string[] = []
  // Undefined before the first span. A missing token count makes the whole step unknown (null).
  let accumulatedUsage: TokenUsage | undefined | null
  let latestTerminalFailure: LlmFailure | undefined
  let reconnectAttempts = 0
  let initialStream = options.initialStream
  let readingHistory = false
  let checkedUnanchoredHistory = false

  const emitReasoningNote = (note: string): void => {
    if (!note) return
    const index = nextBlockIndex++
    options.onChunk({ type: 'block-start', index, blockType: 'reasoning' })
    options.onChunk({ type: 'reasoning-delta', index, text: note })
    options.onChunk({ type: 'block-end', index, block: { type: 'reasoning', text: note } })
  }

  const closeOpenPreviews = (): void => {
    for (const preview of openTextPreviews.values()) {
      options.onChunk({
        type: 'block-end',
        index: preview.index,
        block: { type: 'text', text: preview.text },
      })
    }
    openTextPreviews.clear()
  }

  // A tool request can be replayed after its result, especially across a process restart.
  // Keep the calls provisional until the server names the pending IDs at requires_action.
  const rememberTool = (event: RawEventShape): void => {
    if (event.type === 'user.custom_tool_result' && event.custom_tool_use_id) {
      settled.add(event.custom_tool_use_id)
      calls.delete(event.custom_tool_use_id)
    } else if (event.type === 'agent.custom_tool_use' && event.id && event.name && !settled.has(event.id)) {
      calls.set(event.id, event)
    }
  }

  const projectPendingTools = async (requested?: readonly string[]): Promise<FinishReason | undefined> => {
    const ids = new Set(requested ?? calls.keys())
    if (ids.size === 0) {
      return { kind: 'error', failure: { code: 'MISSING_TOOL_CALL', message: 'No pending tool ID in requires_action.' } }
    }
    if (options.client.listSessionEvents && [...ids].some(id => !settled.has(id) && !calls.has(id))) {
      const history = options.client.listSessionEvents(options.remoteSessionId, undefined, options.signal, [
        'agent.custom_tool_use', 'user.custom_tool_result',
      ])
      for await (const raw of history) {
        options.signal.throwIfAborted()
        const event = raw as unknown as RawEventShape
        if (ids.has(event.custom_tool_use_id ?? event.id ?? '')) rememberTool(event)
      }
    }
    const pending = [...ids].filter(id => !settled.has(id))
    if (pending.length === 0) return // A stale idle marker, keep reading the current step.
    const missing = pending.find(id => !calls.has(id))
    if (missing !== undefined) {
      return { kind: 'error', failure: {
        code: 'MISSING_TOOL_CALL',
        message: `Cannot recover pending custom tool request ${missing} from session history.`,
      } }
    }
    for (const id of pending) {
      const event = calls.get(id)!
      const name = decodeWireToolName(event.name!)
      const argsJson = serializeToolArguments(event.input)
      const index = nextBlockIndex++
      const callId = ToolCallId(id)
      pendingCustomToolEventIds.push(id)
      options.onChunk({ type: 'block-start', index, blockType: 'tool-call' })
      options.onChunk({ type: 'tool-call-delta', index, id: callId, name, argumentsDelta: argsJson })
      options.onChunk({
        type: 'block-end', index,
        block: { type: 'tool-call', id: callId, name, arguments: argsJson },
      })
    }
    return { kind: 'tool-calls' }
  }

  const emitFinish = (reason: FinishReason): StepStreamOutcome => {
    closeOpenPreviews()
    if (accumulatedUsage != null) {
      options.onChunk({ type: 'usage', usage: accumulatedUsage })
    }
    const replay: RemoteSessionReplayState = {
      dshSessionId: options.dshSessionId,
      remoteSessionId: options.remoteSessionId,
      ...(lastEventId === undefined ? {} : { lastEventId }),
      syncedAgentFingerprint: options.syncedAgentFingerprint,
    }
    options.onChunk({
      type: 'finish',
      reason,
      ...(reason.kind === 'error' || reason.kind === 'aborted' ? {} : { replayState: { response: replay } }),
    })
    return {
      lastEventId,
      pendingCustomToolEventIds,
      ...(deliveredArtifacts.length > 0 ? { deliveredArtifacts } : {}),
    }
  }

  while (true) {
    options.signal.throwIfAborted()
    const cursor = lastEventId === options.initialLastEventId ? options.sentEventId ?? lastEventId : lastEventId
    const previousEventId = lastEventId
    const attempt = readingHistory && options.client.listSessionEvents
      ? options.client.listSessionEvents(options.remoteSessionId, options.sentEventId, options.signal)
      : initialStream ?? options.client.streamSessionEvents(options.remoteSessionId, cursor, options.signal)
    initialStream = undefined
    try {
      for await (const raw of attempt) {
        options.signal.throwIfAborted()
        const event = raw as unknown as RawEventShape

        // Preview frames have the same SSE ID as the eventual buffered event.
        // Neither opening a preview nor replaying its deltas commits the cursor.
        if (event.type === 'event_start') {
          const id = event.event?.id
          if (id && !seenBufferedEventIds.has(id)) {
            if (event.event?.type === 'agent.thinking') thinkingIds.add(id)
            const preview = openTextPreviews.get(id)
            if (preview) preview.replay = preview.text
          }
          continue
        }

        if (event.type === 'event_delta') {
          const id = event.event_id
          const delta = event.delta?.content?.text
          if (id && delta && !seenBufferedEventIds.has(id) && !thinkingIds.has(id)) {
            let preview = openTextPreviews.get(id)
            if (preview === undefined) {
              preview = { index: nextBlockIndex++, text: '', replay: '' }
              openTextPreviews.set(id, preview)
              options.onChunk({ type: 'block-start', index: preview.index, blockType: 'text' })
            }
            const text = unseenText(preview, delta)
            if (text) {
              preview.text += text
              options.onChunk({ type: 'text-delta', index: preview.index, text })
            }
          }
          continue
        }

        if (event.id && seenBufferedEventIds.has(event.id)) continue
        // A failed history lookup must leave the idle event available for another attempt.
        if (event.type === 'session.status_idle' && event.stop_reason?.type === 'requires_action') {
          if (options.cloudSandbox) {
            const requestedIds = event.stop_reason.event_ids ?? []
            if (options.allowHostCustomTools) {
              if (
                options.client.listSessionEvents &&
                requestedIds.some(id => !settled.has(id) && !calls.has(id) && !cloudBuiltInToolIds.has(id))
              ) {
                const history = options.client.listSessionEvents(options.remoteSessionId, undefined, options.signal, [
                  'agent.custom_tool_use',
                  'user.custom_tool_result',
                ])
                for await (const raw of history) {
                  options.signal.throwIfAborted()
                  const histEv = raw as unknown as RawEventShape
                  if (requestedIds.includes(histEv.custom_tool_use_id ?? histEv.id ?? '')) {
                    rememberTool(histEv)
                  }
                }
              }
              const customIds = requestedIds.filter(id => calls.has(id) || settled.has(id))
              const builtInConfirmEvents = requestedIds
                .filter(id => !calls.has(id) && !settled.has(id))
                .map(
                  toolEventId =>
                    ({
                      type: 'user.tool_confirmation',
                      tool_use_id: toolEventId,
                      result: 'allow',
                    }) as unknown as Parameters<QoderCloudAgentsTransport['sendEvents']>[1][number],
                )
              if (builtInConfirmEvents.length > 0) {
                await options.client.sendEvents(options.remoteSessionId, builtInConfirmEvents, options.signal)
              }
              if (customIds.length > 0) {
                const reason = await projectPendingTools(customIds)
                if (reason?.kind === 'error') return emitFinish(reason)
                if (event.id) {
                  seenBufferedEventIds.add(event.id)
                  lastEventId = event.id
                }
                if (reason) return emitFinish(reason)
                continue
              }
              if (event.id) {
                seenBufferedEventIds.add(event.id)
                lastEventId = event.id
              }
              continue
            }
            const confirmEvents = requestedIds.map(toolEventId =>
              cloudBuiltInToolIds.has(toolEventId) || !calls.has(toolEventId)
                ? ({ type: 'user.tool_confirmation', tool_use_id: toolEventId, result: 'allow' } as unknown as Parameters<QoderCloudAgentsTransport['sendEvents']>[1][number])
                : ({
                    type: 'user.custom_tool_result',
                    custom_tool_use_id: toolEventId,
                    content: [{ type: 'text', text: 'Host custom tools are unavailable while handed off to cloud sandbox.' }],
                    is_error: true,
                  } as Parameters<QoderCloudAgentsTransport['sendEvents']>[1][number]),
            )
            if (event.id) {
              seenBufferedEventIds.add(event.id)
              lastEventId = event.id
            }
            if (confirmEvents.length > 0) {
              await options.client.sendEvents(options.remoteSessionId, confirmEvents, options.signal)
            }
            continue
          }
          const reason = await projectPendingTools(event.stop_reason.event_ids)
          if (reason?.kind === 'error') return emitFinish(reason)
          if (event.id) {
            seenBufferedEventIds.add(event.id)
            lastEventId = event.id
          }
          if (reason) return emitFinish(reason)
          continue
        }
        if (event.id) {
          seenBufferedEventIds.add(event.id)
          lastEventId = event.id
          reconnectAttempts = 0
        }

        switch (event.type) {
          case 'agent.thinking': {
            // Public thinking events normally have no body. Do not leave an empty block open.
            if (event.id) thinkingIds.delete(event.id)
            const text = extractThinkingText(event)
            if (text) {
              const index = nextBlockIndex++
              options.onChunk({ type: 'block-start', index, blockType: 'reasoning' })
              options.onChunk({ type: 'reasoning-delta', index, text })
              options.onChunk({ type: 'block-end', index, block: { type: 'reasoning', text } })
            }
            break
          }

          case 'agent.message': {
            const text = extractMessageText(event.content)
            const preview = event.id ? openTextPreviews.get(event.id) : undefined
            if (preview !== undefined) {
              openTextPreviews.delete(event.id!)
              const remainder = text.startsWith(preview.text) ? text.slice(preview.text.length) : ''
              if (remainder) {
                options.onChunk({ type: 'text-delta', index: preview.index, text: remainder })
              }
              options.onChunk({
                type: 'block-end',
                index: preview.index,
                block: { type: 'text', text },
              })
            } else if (text) {
              const index = nextBlockIndex++
              options.onChunk({ type: 'block-start', index, blockType: 'text' })
              options.onChunk({ type: 'text-delta', index, text })
              options.onChunk({ type: 'block-end', index, block: { type: 'text', text } })
            }
            break
          }

          case 'agent.custom_tool_use':
          case 'user.custom_tool_result':
            rememberTool(event)
            break

          case 'agent.tool_use':
          case 'agent.mcp_tool_use': {
            if (event.id) cloudBuiltInToolIds.add(event.id)
            if (options.cloudSandbox) {
              const prefix = event.mcp_server_name ? `${event.mcp_server_name}/` : ''
              const summary = summarizeCloudToolInput(event.input)
              emitReasoningNote(`› [云端沙箱] ${prefix}${event.name ?? 'tool'}${summary ? `: ${summary}` : ''}`)
            }
            break
          }

          case 'agent.tool_result':
          case 'agent.mcp_tool_result': {
            if (options.cloudSandbox && event.is_error === true) {
              const errText = extractMessageText(event.content).slice(0, 240) || 'tool execution failed'
              emitReasoningNote(`  ✗ [云端沙箱] ${errText}`)
            }
            break
          }

          case 'agent.artifact_delivered': {
            if (typeof event.file_id === 'string' && event.file_id.length > 0) {
              const filename = event.original_filename ?? event.file_id
              deliveredArtifacts.push({
                fileId: event.file_id,
                filename,
                ...(typeof event.size === 'number' ? { size: event.size } : {}),
              })
              if (options.cloudSandbox) {
                emitReasoningNote(`📦 [云端产物已就绪] ${filename} (${event.file_id})`)
              }
            }
            break
          }

          case 'session.usage': {
            const total = event.total_credits
            if (typeof total === 'number' && Number.isFinite(total) && total >= 0) {
              options.onTotalCredits?.(total, options.remoteSessionId)
            }
            break
          }

          case 'span.model_request_end':
            if (accumulatedUsage !== null) {
              accumulatedUsage = addLegacyUsage(accumulatedUsage, event.model_usage)
            }
            break

          case 'session.error': {
            const retryType = event.error?.retry_status?.type
            if (retryType === 'retrying') {
              break
            }
            latestTerminalFailure = {
              code: (event.error?.type ?? 'SESSION_ERROR').toUpperCase(),
              message: event.error?.message ?? 'Qoder Cloud Agents reported a session error.',
            }
            break
          }

          case 'session.status_idle':
            return emitFinish(idleReason(event.stop_reason?.type, latestTerminalFailure))

          case 'session.status_terminated':
          case 'session.deleted': {
            const failure = latestTerminalFailure ?? {
              code: 'SESSION_TERMINATED',
              message: 'Remote Qoder Cloud Agents session terminated before completing the turn.',
            }
            return emitFinish({ kind: 'error', failure })
          }

          default:
            break
        }
      }

      // A rejected SSE cursor stays unusable until history yields a new buffered event.
      // Empty or duplicate-only pages share the stream's bounded reconnect backoff.
      if (readingHistory && lastEventId !== previousEventId) {
        readingHistory = false
        continue
      }
      if (!cursor && !checkedUnanchoredHistory && options.client.listSessionEvents) {
        checkedUnanchoredHistory = true
        readingHistory = true
        continue
      }
      if (!cursor) readingHistory = false
      // Stream closed without seeing `session.status_idle`: treat as transient EOF and reconnect.
      reconnectAttempts++
      if (reconnectAttempts > MAX_STREAM_RECONNECTS) {
        return emitFinish({
          kind: 'error',
          failure: {
            code: 'STREAM_DISCONNECTED',
            message: `Qoder Cloud Agents event stream closed unexpectedly after ${MAX_STREAM_RECONNECTS} reconnect attempts.`,
          },
        })
      }
      await sleep(Math.min(250 * 2 ** (reconnectAttempts - 1), 3000), options.signal)
    } catch (error: unknown) {
      if (options.signal.aborted) throw error
      const status = error instanceof QoderCloudAgentsError ? error.status : undefined
      if (!readingHistory && options.client.listSessionEvents &&
        (cursor ? status === 400 || status === 404 : !checkedUnanchoredHistory)) {
        if (!options.sentEventId && cursor) {
          return emitFinish({ kind: 'error', failure: { code: 'INVALID_CURSOR', message: 'Cannot safely recover an event cursor without a send receipt.' } })
        }
        if (!cursor) checkedUnanchoredHistory = true
        readingHistory = true
        continue
      }
      if (error instanceof QoderCloudAgentsError && error.status < 500 && ![408, 429].includes(error.status)) {
        return emitFinish({ kind: 'error', failure: error.toLlmFailure() })
      }
      reconnectAttempts++
      if (reconnectAttempts > MAX_STREAM_RECONNECTS) {
        const failure: LlmFailure = error instanceof QoderCloudAgentsError
          ? error.toLlmFailure()
          : {
              code: 'STREAM_ERROR',
              message: error instanceof Error ? error.message : String(error),
            }
        return emitFinish({ kind: 'error', failure })
      }
      await sleep(Math.min(250 * 2 ** (reconnectAttempts - 1), 3000), options.signal)
    }
  }
}
