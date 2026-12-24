import type { Context } from '@deepseek-ai/cordis'
import { AgentModel, type AgentOptions, type ModelSelection, type ModelSelectionProjectionState } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { QODER_CLOUD_AGENTS_PROVIDER } from './constants.ts'
import { acceptsProvider, isQoderPreset } from './preset-routing.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    'agent-preset/selected': { agentPreset: string }
  }
}

const DEEPSEEK_API = 'deepseek-official'
const DEEPSEEK_ACCOUNT = 'deepseek-account'
export const DEEPSEEK_DEFAULT_MODEL = 'deepseek-flash'

export function isDeepSeek(provider: string): boolean {
  return provider === DEEPSEEK_API || provider === DEEPSEEK_ACCOUNT
}

export function recordedNativeSelection(
  session: Session, { pending, lastUsed }: ModelSelectionProjectionState,
): ModelSelection | undefined {
  // Earlier versions may have appended a spurious pending Qoder selection.
  if (pending && pending.provider !== QODER_CLOUD_AGENTS_PROVIDER) return pending
  const previous = lastUsed ?? session.deriveMessages().findLast(message => message.role === 'assistant')?.source
  return previous?.provider === QODER_CLOUD_AGENTS_PROVIDER ? undefined : previous
}

/** DSH shares one default across presets. Remember separate Qoder and native selections. */
export class PresetModel extends AgentModel {
  private readonly choices = new Map<boolean, ModelSelection>()
  private restoring = false

  constructor(
    private readonly selectionState: () => ModelSelectionProjectionState,
    private readonly subject: Session,
    options: AgentOptions,
    private readonly ctx: Context,
    private readonly defaultModel: string,
  ) {
    super(selectionState, subject, options)
  }

  get preset(): string | undefined {
    // Switching a blank session updates the composition and log, not its creation header.
    return this.ctx.get('agentPresets')?.composedPreset(this.ctx) ?? this.recordedPreset
  }

  private get recordedPreset(): string | undefined {
    return this.ctx.get('agentPresets')?.presetForSession?.(this.subject)
      ?? this.subject.header.agentPreset
  }

  /** Validate setup selections against the native history while Web mounts its default. */
  beginRestore(): void {
    this.restoring = true
  }

  private get nativeRestore(): ModelSelection | undefined {
    if (!this.restoring) return
    const session = this.subject
    const recorded = this.recordedPreset
    // A cold fork of an unmarked session can acquire the Web default in its
    // header. Never override a preset the session explicitly selected.
    if (recorded != null && (!isQoderPreset(recorded) || !session.inheritedEventCount)) return
    const route = recordedNativeSelection(session, this.selectionState())
    if (route && recorded != null && session.snapshotEvents().some(event => event.type === 'agent-preset/selected')) return
    return route
  }

  /** The caller's setup mounts the default before the native composition can replace it. */
  async prepareNativeRestore(): Promise<void> {
    if (!this.nativeRestore) return
    const presets = this.ctx.get('agentPresets')
    const mounted = presets?.composedPreset(this.ctx)
    if (mounted && isQoderPreset(mounted)) {
      await presets.mount(this.ctx, 'standard')
      if (presets.composedPreset(this.ctx) !== 'standard') {
        throw new Error('Cannot restore native session under a Qoder preset.')
      }
    }
  }

  /** Read the selection again after setup commits so a new choice wins over history. */
  finishRestore(): void {
    const route = this.nativeRestore
    this.restoring = false
    if (!route) return
    if (this.recordedPreset != null) {
      this.subject.append('agent-preset/selected', { agentPreset: 'standard' })
    }
    super.select(route)
  }

  private get routingPreset(): string {
    const preset = this.preset
    if (preset !== undefined) return preset
    // Standalone callers without a preset choose the route through their provider.
    const provider = super.current()?.provider ?? QODER_CLOUD_AGENTS_PROVIDER
    return provider === QODER_CLOUD_AGENTS_PROVIDER ? 'qoder-local' : 'standard'
  }

  override current(): ModelSelection {
    const restored = this.nativeRestore
    if (restored) return { ...restored }
    const preset = this.routingPreset
    const candidate = super.current()
    if (candidate && acceptsProvider(preset, candidate.provider)) return candidate
    const qoder = isQoderPreset(preset)
    const previous = this.choices.get(qoder)
    if (previous) return { ...previous }
    const saved = this.ctx.get('agentDefaultModel')?.currentSelection()
    if (saved && acceptsProvider(preset, saved.provider)) return { ...saved }
    return qoder
      ? { provider: QODER_CLOUD_AGENTS_PROVIDER, model: this.defaultModel }
      : { provider: DEEPSEEK_API, model: DEEPSEEK_DEFAULT_MODEL }
  }

  override select(selection: Readonly<ModelSelection>): void {
    const preset = this.nativeRestore ? 'standard' : this.routingPreset
    if (!acceptsProvider(preset, selection.provider)) {
      throw new Error(`Model provider "${selection.provider}" is unavailable in preset "${preset}".`)
    }
    super.select(selection)
    this.choices.set(isQoderPreset(preset), { ...selection })
  }

  /** Publish the corrected choice to the Web model picker, including on resume. */
  sync(): ModelSelection {
    const selection = this.current()
    this.select(selection)
    return selection
  }
}
