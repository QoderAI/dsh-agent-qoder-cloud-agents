import { describe, expect, it, vi } from 'vitest'
import { QODER_CLOUD_AGENTS_PROVIDER as qoder } from '../src/constants.ts'
import { apply } from '../src/model-picker.ts'

type Directory = ReturnType<Parameters<typeof apply>[0]['modelDirectories']['directoryFor']>
type State = Awaited<ReturnType<Directory['load']>>

const api = 'deepseek-official'
const account = 'deepseek-account'
const custom = 'custom-provider'
const nativeProviders = [api, account, custom]
const catalog: State = {
  groups: [
    { id: api, models: [{ id: 'deepseek-flash' }] },
    { id: account, models: [{ id: 'deepseek-v4-pro' }] },
    { id: custom, models: [{ id: 'custom-model' }] },
    { id: qoder, models: [{ id: 'auto' }] },
  ],
  failures: [],
  current: { provider: qoder },
  retainedEffort: 'High',
  routable: true,
}

function observable<T>(snapshot: T) {
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next: T) {
      snapshot = next
      for (const listener of listeners) listener()
    },
    subscribers: () => listeners.size,
  }
}

function session(initial: string | null | undefined, source = catalog) {
  const preset = observable(initial)
  const store = observable(source)
  const binding = { session: { projections: { faceOf: () => preset } } }
  // DSH rebuilds from the shared catalog, then /model reads the published snapshot.
  const load = vi.fn(async () => {
    await Promise.resolve()
    store.set(source)
    return store.getSnapshot()
  })
  return { preset, binding, directory: { store, load } }
}

function mount(bound: Record<string, ReturnType<typeof session>>, listed = Object.keys(bound)) {
  const list = observable({ byId: Object.fromEntries(listed.map(id => [id, { id }])) })
  let dispose!: () => void
  apply({
    sessions: { list, binding: id => bound[id]?.binding },
    modelDirectories: { directoryFor: id => bound[id]!.directory },
    effect(start) { dispose = start() },
  })
  return { list, dispose }
}

const providers = (state: State) => state.groups.map(group => group.id)

describe('per-session model picker', () => {
  it('filters a listed session when DSH publishes its first retention and resolves the default model', () => {
    const bound: Record<string, ReturnType<typeof session>> = {}
    const { list, dispose } = mount(bound, ['history'])
    const history = session(null, { ...catalog, current: null, routable: null })
    bound.history = history
    // ClientSessions.retain publishes retainedBy after materializing the binding.
    const row = { id: 'history', retainedBy: { view: 1 } }
    list.set({ byId: { history: row } })
    const { store } = history.directory
    expect(providers(store.getSnapshot())).toEqual([])
    store.set(catalog)
    expect(providers(store.getSnapshot())).toEqual([qoder])
    store.set({ ...catalog, current: { provider: custom } })
    expect(providers(store.getSnapshot())).toEqual(nativeProviders)
    dispose()
  })

  it('isolates the composer and /model across simultaneous sessions sharing a catalog', async () => {
    const local = session('qoder-local')
    const chat = session('chat')
    const { dispose } = mount({ local, chat })
    expect(providers(local.directory.store.getSnapshot())).toEqual([qoder])
    expect(providers(chat.directory.store.getSnapshot())).toEqual(nativeProviders)
    expect(chat.directory.store.getSnapshot()).toMatchObject({ current: null, routable: false })
    expect(chat.directory.store.getSnapshot().retainedEffort).toBeUndefined()
    expect(await local.directory.load()).toMatchObject({ current: catalog.current, retainedEffort: 'High', routable: true })
    expect(providers(await chat.directory.load())).toEqual(nativeProviders)
    expect(providers(catalog)).toEqual([...nativeProviders, qoder])
    dispose()
  })

  it('withholds choices until the projection arrives and reloads both ways on a blank session', async () => {
    const draft = session(undefined)
    const { dispose } = mount({ draft })
    const { load, store } = draft.directory
    expect(providers(store.getSnapshot())).toEqual([])
    for (const [index, mode] of ['qoder-chat', 'standard', 'qoder-local'].entries()) {
      draft.preset.set(mode)
      expect(load).toHaveBeenCalledTimes(index + 1)
      await load.mock.results[index]!.value
      expect(providers(store.getSnapshot())).toEqual(mode === 'standard' ? nativeProviders : [qoder])
    }
    dispose()
  })

  it('keeps native failures visible without offering empty groups or falling back to Qoder', () => {
    const draft = session('minimal')
    const { dispose } = mount({ draft })
    draft.directory.store.set({
      ...catalog,
      groups: [{ id: api, models: [] }, { id: qoder, models: [{ id: 'auto' }] }],
      failures: [{ id: account }, { id: qoder }],
    })
    expect(draft.directory.store.getSnapshot()).toMatchObject({
      groups: [], failures: [{ id: account }], current: null, routable: false,
    })
    dispose()
  })

  it('uses the current provider for an unrecorded preset and cleans up replaced bindings', () => {
    const old = session(null, { ...catalog, current: { provider: custom } })
    const bound = { active: old }
    const { list, dispose } = mount(bound)
    expect(providers(old.directory.store.getSnapshot())).toEqual(nativeProviders)
    expect(old.directory.store.getSnapshot().current?.provider).toBe(custom)
    bound.active = session('qoder-chat')
    const byId = { active: { id: 'active' }, unbound: { id: 'unbound' } }
    list.set({ byId })
    list.set({ byId })
    expect(old.preset.subscribers()).toBe(0)
    expect(old.directory.store.subscribers()).toBe(0)
    expect(bound.active.preset.subscribers()).toBe(1)
    expect(bound.active.directory.store.subscribers()).toBe(1)
    dispose()
    expect(list.subscribers()).toBe(0)
    expect(bound.active.preset.subscribers()).toBe(0)
    expect(bound.active.directory.store.subscribers()).toBe(0)
  })
})
