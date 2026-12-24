/**
 * Registers the `qoder-cloud-agents` provider route on `ctx.llm` so DeepSeek Harness
 * GUI model selectors (`/model`, composer picker, reasoning-effort selector, and context
 * window meter) discover live Qoder Cloud Agents models, while auxiliary one-shot `ctx.llm`
 * calls also work seamlessly.
 *
 * @module dsh-agent-qoder-cloud-agents/model-catalog
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  attributionHeaders,
  type ContentBlock,
  type GenerateOptions,
  type ImageBlock,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmReasoningEffortInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { ModelInfo } from 'qoder-cloud-agents-sdk/managed'
import {
  DEFAULT_MODEL_ID,
  QODER_CLOUD_AGENTS_PROVIDER,
  QODER_CLOUD_AGENTS_PROVIDER_NAME,
} from './constants.ts'
import {
  automaticModel,
  matchCatalogModel,
  QoderCloudAgentsError,
  sendWithStream,
  type QoderCloudAgentsTransport,
} from './client.ts'
import { projectRemoteStepStream } from './event-projector.ts'
import { fingerprintSessionAgentState, toCustomTools } from './tools-bridge.ts'
import { imageTarget, ManagedContent } from './managed-content.ts'

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: 'None',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'X-High',
  max: 'Max',
}

const EFFORT_ORDER: Readonly<Record<string, number>> = {
  none: 0,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
}

const AUTO_MODEL_ENTRY: LlmModelInfo = {
  provider: QODER_CLOUD_AGENTS_PROVIDER,
  id: DEFAULT_MODEL_ID,
  name: 'Auto (Qoder Cloud Agents)',
  description: 'Automatically routed model managed by Qoder Cloud Agents',
  inputModalities: ['text'],
}

type CatalogEntry = LlmResolvedModelInfo & { priceFactor?: number }

interface LoadedCatalog {
  readonly entries: Map<string, CatalogEntry>
  readonly remoteModels: readonly ModelInfo[]
  readonly remoteLoaded: boolean
}

function mapCatalogModel(item: ModelInfo & { is_vl?: boolean }): CatalogEntry {
  // Managed /models exposes is_vl even though SDK 0.15 declares only the nested capability.
  const imageInput = item.is_vl ?? item.capabilities?.image_input?.supported
  const sortedEfforts = [...(item.efforts ?? [])].sort(
    (a, b) => (EFFORT_ORDER[a] ?? 99) - (EFFORT_ORDER[b] ?? 99),
  )
  const efforts: LlmReasoningEffortInfo[] = sortedEfforts.map(effort => ({
    id: ReasoningEffortId(effort),
    name: EFFORT_LABELS[effort] ?? effort,
  }))
  const contextWindow = item.default_context_window ?? item.max_input_tokens
  const factor = item.price_factor
  return {
    provider: QODER_CLOUD_AGENTS_PROVIDER,
    id: item.id,
    name: item.display_name || item.id,
    ...(typeof factor === 'number' && Number.isFinite(factor) && factor >= 0 ? { priceFactor: factor } : {}),
    inputModalities: imageInput === true ? ['text', 'image'] : ['text'],
    ...(contextWindow > 0 ? { context: { contextWindow } } : {}),
    ...(item.max_tokens > 0 ? { defaultMaxTokens: item.max_tokens } : {}),
    ...(efforts.length > 0
      ? {
          reasoning: {
            efforts,
            ...(item.default_effort === undefined
              ? {}
              : { defaultEffort: ReasoningEffortId(item.default_effort) }),
          },
        }
      : {}),
  }
}

export class QoderCloudModelCatalogAdapter extends LlmAdapter {
  private catalog?: { controller: AbortController; models: Promise<LoadedCatalog> }

  constructor(
    private readonly resolveClient: (signal?: AbortSignal) => Promise<QoderCloudAgentsTransport>,
    private readonly defaultContextWindow = 200_000,
    private readonly ctx?: Context,
  ) {
    super()
  }

  override imageRequestTarget(_provider: string, _model: string, image: ImageBlock['attachment']) {
    return imageTarget(image)
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return {
      id: provider,
      name: QODER_CLOUD_AGENTS_PROVIDER_NAME,
    }
  }

  /** Discard cached and in-flight results when the credential or endpoint changes. */
  invalidateCatalog(): void {
    const previous = this.catalog
    this.catalog = undefined
    previous?.controller.abort()
  }

  private async ensureCatalog(signal?: AbortSignal): Promise<LoadedCatalog> {
    signal?.throwIfAborted()
    if (!this.catalog) {
      const controller = new AbortController()
      // Publish before resolving the client, which can invalidate a previous credential.
      this.catalog = { controller, models: Promise.resolve().then(() => this.loadCatalog(controller.signal)) }
    }
    if (!signal) return this.catalog.models
    const cancelled = Promise.withResolvers<never>()
    const onAbort = () => cancelled.reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      return await Promise.race([this.catalog.models, cancelled.promise])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  private async loadCatalog(signal: AbortSignal): Promise<LoadedCatalog> {
    const entries = new Map<string, CatalogEntry>()
    entries.set(DEFAULT_MODEL_ID, {
      ...AUTO_MODEL_ENTRY,
      context: { contextWindow: this.defaultContextWindow },
    })
    try {
      signal.throwIfAborted()
      const client = await this.resolveClient(signal)
      signal.throwIfAborted()
      const remoteModels = await client.listModels(signal)
      signal.throwIfAborted()
      for (const item of remoteModels) {
        entries.set(item.id, mapCatalogModel(item))
      }
      const selected = automaticModel(remoteModels)
      if (selected && selected.id !== DEFAULT_MODEL_ID) {
        entries.set(DEFAULT_MODEL_ID, {
          ...mapCatalogModel(selected),
          id: DEFAULT_MODEL_ID,
          name: `Auto · ${selected.display_name || selected.id}`,
        })
      } else if (!selected && remoteModels.length) entries.delete(DEFAULT_MODEL_ID)
      return { entries, remoteModels, remoteLoaded: true }
    } catch {
      if (signal.aborted) return this.ensureCatalog()
      // Keep the fallback available before PAT configuration completes, but retry on the next lookup.
      this.catalog = undefined
      return { entries, remoteModels: [], remoteLoaded: false }
    }
  }

  /**
   * Reconcile a persisted or configured Qoder selection against the account's live `/models`
   * catalog so stale, cross-plugin (e.g. `agent`), or disabled model IDs fall back cleanly
   * instead of failing on `POST /agents` or `POST /sessions/{id}`.
   */
  async reconcileSelection(
    selection: Readonly<ModelSelection>,
    signal?: AbortSignal,
  ): Promise<ModelSelection> {
    if (selection.provider !== QODER_CLOUD_AGENTS_PROVIDER) return selection
    const { entries, remoteModels, remoteLoaded } = await this.ensureCatalog(signal)
    if (!remoteLoaded || remoteModels.length === 0) return selection
    if (entries.has(selection.model)) return selection

    const matched = matchCatalogModel(remoteModels, selection.model)
    const targetId = matched?.id
      ?? (entries.has(DEFAULT_MODEL_ID) ? DEFAULT_MODEL_ID : automaticModel(remoteModels)?.id)
    if (!targetId) return selection

    const targetEntry = entries.get(targetId)
    const keepEffort = selection.reasoningEffort !== undefined
      && targetEntry?.reasoning?.efforts.some(e => e.id === selection.reasoningEffort) === true
    if (matched === undefined) {
      this.ctx?.logger.warn(
        `Qoder model "${selection.model}" is not available for this account; falling back to "${targetId}".`,
      )
    }
    return {
      provider: selection.provider,
      model: targetId,
      ...(keepEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
    }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    if (provider !== QODER_CLOUD_AGENTS_PROVIDER) return []
    const { entries } = await this.ensureCatalog()
    // The composer and /model share this display name. Only the composer renders badges.
    return [...entries.values()].map(({ provider: p, id, name, priceFactor, description, inputModalities, badge }) => ({
      provider: p,
      id,
      name: priceFactor === undefined ? name : `${name} · ${priceFactor}×`,
      ...(description === undefined ? {} : { description }),
      ...(inputModalities === undefined ? {} : { inputModalities }),
      ...(badge === undefined ? {} : { badge }),
    }))
  }

  override async resolveModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const { entries } = await this.ensureCatalog(signal)
    const hit = entries.get(model)
    if (hit !== undefined) {
      const { priceFactor: _priceFactor, ...info } = hit
      return { ...info, provider }
    }
    return {
      provider,
      id: model,
      name: model,
      inputModalities: ['text'],
      context: { contextWindow: this.defaultContextWindow },
    }
  }

  /**
   * One-shot streaming fallback for auxiliary `ctx.llm` callers (e.g. title generation
   * or plugin helper calls outside the main `QoderCloudAgent` loop).
   */
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const abort = new AbortController()
    const callerSignal = options.signal
    const onCallerAbort = (): void => { abort.abort(callerSignal?.reason) }
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })

    // Touch attributionHeaders() to satisfy the LlmAdapter provenance contract.
    void attributionHeaders()

    try {
      const client = await this.resolveClient(abort.signal)
      const systemParts: string[] = []
      if (options.system) systemParts.push(options.system)
      const userParts: ContentBlock[] = []
      for (const msg of options.messages) {
        if (msg.role === 'system') {
          for (const block of msg.content) {
            if (block.type === 'text' && block.text.length > 0) systemParts.push(block.text)
          }
        } else if (msg.role === 'user') {
          userParts.push(...msg.content)
        }
      }
      const reconciled = await this.reconcileSelection({
        provider: options.provider,
        model: options.model || DEFAULT_MODEL_ID,
        ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
      }, abort.signal)
      const effectiveModel = reconciled.model || DEFAULT_MODEL_ID
      const effectiveEffort = reconciled.reasoningEffort === undefined ? undefined : String(reconciled.reasoningEffort)
      const systemPrompt = systemParts.join('\n\n')
      const customTools = toCustomTools(options.tools ?? [])
      const vision = userParts.some(block => block.type === 'image')
        && (await this.resolveModel(options.provider, effectiveModel, abort.signal)).inputModalities?.includes('image') === true
      const content = await new ManagedContent(this.ctx, client, abort.signal, { vision, workspace: false }).encode(userParts)
      if (!content.length) content.push({ type: 'text', text: 'Continue.' })
      const created = await client.createKernelSession({
        model: effectiveModel,
        ...(effectiveEffort === undefined ? {} : { reasoningEffort: effectiveEffort }),
        systemPrompt,
        customTools,
        metadata: {
          purpose: options.purpose ?? 'auxiliary',
        },
      }, abort.signal)

      const bufferedChunks: StreamChunk[] = []
      const subscription = await sendWithStream(client, created.id, [
        { type: 'user.message', content },
      ], abort.signal)
      await projectRemoteStepStream({
        ...subscription,
        client,
        dshSessionId: String(options.sessionId ?? created.id),
        remoteSessionId: created.id,
        initialLastEventId: undefined,
        syncedAgentFingerprint: fingerprintSessionAgentState({
          model: effectiveModel,
          ...(effectiveEffort === undefined ? {} : { reasoningEffort: effectiveEffort }),
          systemPrompt,
          customTools,
        }),
        signal: abort.signal,
        onChunk: chunk => { bufferedChunks.push(chunk) },
      }).finally(async () => {
        try {
          await subscription.initialStream?.close()
        } catch {
          this.ctx?.logger.warn('Failed to close the auxiliary Qoder event stream.')
        }
      })
      for (const chunk of bufferedChunks) {
        yield chunk
      }
    } catch (error: unknown) {
      if (abort.signal.aborted) throw error
      if (error instanceof QoderCloudAgentsError) {
        throw LlmError.fromFailure(error.toLlmFailure(), { cause: error })
      }
      throw error
    } finally {
      callerSignal?.removeEventListener('abort', onCallerAbort)
    }
  }
}
