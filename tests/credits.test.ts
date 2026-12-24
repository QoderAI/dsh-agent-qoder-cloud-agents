import { expect, it, vi } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { creditsProjection } from '../src/credits.ts'

it('keeps the last valid Credits snapshot when replaying malformed plugin records', () => {
  const event = {
    type: 'plugin:dsh-agent-qoder-cloud-agents/credits-v1', ignorable: true, time: 1, seq: 1,
  }
  for (const data of [null, {}, { totalCredits: '1' }, { totalCredits: -1 }, { totalCredits: Infinity }]) {
    expect(creditsProjection.apply(0.42, { ...event, data } as unknown as SessionEvent)).toBe(0.42)
  }
})

it('registers a session-scoped Credits reading alongside the native composer statistics', async () => {
  const load = vi.fn()
  vi.stubGlobal('__ModuleLoader__', { load })
  try {
    await import('../src/web.ts')
  } finally {
    vi.unstubAllGlobals()
  }
  const module = load.mock.calls[0]![0]
  const require = vi.fn(() => ({
    createElement: (_tag: string, _props: object, ...children: string[]) => children.join(''),
  }))
  const plugin = module.factory(require)
  expect(require).toHaveBeenCalledWith('react')
  expect(plugin.inject).toContain('slots')
  type Reading = (props: { useProjection(key: string): unknown }) => string | null
  const register = vi.fn((_options: object, _component: Reading) => () => {})
  plugin.apply({
    effect: vi.fn(),
    slots: { inject: (_name: string, mount: () => void) => mount(), register },
  })
  expect(register).toHaveBeenCalledWith({
    name: 'conversation.composer.dock', id: 'qoder-cloud-agents-credits', order: 2,
  }, expect.any(Function))
  const component = register.mock.calls[0]![1]
  const render = (agentPreset: string | null, qoderCloudAgentsCredits?: number | null) =>
    component({ useProjection: (key: string) => Reflect.get({ agentPreset, qoderCloudAgentsCredits }, key) })
  expect(render('qoder-local')).toBeNull()
  expect(render('qoder-chat', null)).toBeNull()
  expect(render('qoder-local', 0.42)).toBe('0.42 Credits')
  expect(render('chat', 0.42)).toBeNull()
  expect(render('standard', 0.42)).toBeNull()
  expect(render('qoder-chat', 0)).toBe('0 Credits')
})
