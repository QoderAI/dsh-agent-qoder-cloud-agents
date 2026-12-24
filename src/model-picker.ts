import { QODER_CLOUD_AGENTS_PROVIDER } from './constants.ts'
import { acceptsProvider } from './preset-routing.ts'

// Only the browser-side snapshot interfaces used here. The host's sessions
// service uses a different contract under the same Cordis service name.
type Dispose = () => void
interface Observable<T> {
  getSnapshot(): T
  subscribe(notify: () => void): Dispose
}

interface DirectoryState {
  groups: readonly { id: string; models: readonly unknown[] }[]
  failures: readonly { id: string }[]
  current: { provider: string } | null
  routable: boolean | null
  retainedEffort?: string
}

interface Directory {
  store: Observable<DirectoryState> & { set(state: DirectoryState): void }
  load(): Promise<DirectoryState>
}

interface Binding {
  session: { projections: { faceOf(key: 'agentPreset'): Observable<string | null | undefined> } }
}

interface ClientContext {
  sessions: {
    list: Observable<{ byId: Record<string, { id: string }> }>
    binding(id: string): Binding | undefined
  }
  modelDirectories: { directoryFor(id: string): Directory }
  effect(start: () => Dispose, label: string): void
}

/** Both the composer and /model read this session's store. Leave the host catalog intact. */
function bindDirectory(binding: Binding, directory: Directory): Dispose {
  const preset = binding.session.projections.faceOf('agentPreset')
  const { store } = directory
  const filter = () => {
    const state = store.getSnapshot()
    const selected = preset.getSnapshot()
    // An unrecorded legacy session can still have a resolved model. While the
    // projection is loading, withhold choices until we know which family applies.
    const allowed = (provider: string) => {
      if (selected === undefined) return false
      if (selected !== null) return acceptsProvider(selected, provider)
      return state.current !== null &&
        (state.current.provider === QODER_CLOUD_AGENTS_PROVIDER) === (provider === QODER_CLOUD_AGENTS_PROVIDER)
    }
    const groups = state.groups.filter(group => group.models.length > 0 && allowed(group.id))
    const failures = state.failures.filter(failure => allowed(failure.id))
    const mismatch = state.current !== null && !allowed(state.current.provider)
    // Store publication is synchronous, including the snapshot returned by load().
    if (!mismatch && groups.length === state.groups.length && failures.length === state.failures.length) return
    store.set({
      ...state, groups, failures,
      ...(mismatch ? { current: null, retainedEffort: undefined, routable: false } : {}),
    })
  }
  const stopDirectory = store.subscribe(filter)
  const stopPreset = preset.subscribe(() => {
    filter()
    // Rebuild from DSH's shared catalog after a blank session switches families.
    void directory.load().catch(() => { /* the directory reports load errors */ })
  })
  filter()
  return () => { stopPreset(); stopDirectory() }
}

export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    const { sessions, modelDirectories } = ctx
    const active = new Map<Binding, Dispose>()
    const reconcile = () => {
      const stale = new Set(active.keys())
      for (const { id } of Object.values(sessions.list.getSnapshot().byId)) {
        const binding = sessions.binding(id)
        if (!binding) continue
        stale.delete(binding)
        if (!active.has(binding)) active.set(binding, bindDirectory(binding, modelDirectories.directoryFor(id)))
      }
      for (const binding of stale) {
        active.get(binding)!()
        active.delete(binding)
      }
    }
    reconcile()
    const stopList = sessions.list.subscribe(reconcile)
    return () => {
      stopList()
      for (const stop of active.values()) stop()
      active.clear()
    }
  }, 'preset model directories')
}
