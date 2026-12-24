import { describe, expect, it, vi } from 'vitest'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { ManagedAgentsSession } from 'qoder-cloud-agents-sdk/managed'
import { QoderCloudAgentsClient, type SessionEvent } from '../src/client.ts'
import { QODER_CLOUD_AGENTS_PROVIDER as provider } from '../src/constants.ts'
import { QoderCloudModelCatalogAdapter } from '../src/model-catalog.ts'

// Let the SDK decode the actual wire shape, including fields absent from its declarations.
function catalogClient(data: readonly { id: string; [key: string]: unknown }[]) {
  return new QoderCloudAgentsClient({
    baseURL: 'https://offline.invalid',
    token: '',
    headers: { Authorization: 'None' },
    fetch: async () => Response.json({ data, has_more: false }),
  })
}

function catalog(data: readonly { id: string; [key: string]: unknown }[]) {
  const client = catalogClient(data)
  return new QoderCloudModelCatalogAdapter(async () => client)
}

describe('Qoder catalog request ownership', () => {
  it('cancels only the requesting caller while a concurrent listing keeps its models', async () => {
    const client = catalogClient([{ id: 'vision', is_vl: true }])
    const list = client.listModels.bind(client)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const load = vi.spyOn(client, 'listModels').mockImplementation(async signal => {
      started.resolve()
      await release.promise
      return list(signal)
    })
    const adapter = new QoderCloudModelCatalogAdapter(async () => client)
    const controller = new AbortController()
    const first = adapter.resolveModel(provider, 'vision', controller.signal)
    await started.promise
    const second = adapter.listModels(provider)
    controller.abort(new Error('Cancelled model selection'))
    release.resolve()
    await expect(first).rejects.toThrow('Cancelled model selection')
    expect(await second).toContainEqual(expect.objectContaining({ id: 'vision', inputModalities: ['text', 'image'] }))
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('discards late responses after invalidation and keeps the replacement catalog', async () => {
    const old = catalogClient([{ id: 'old' }])
    const current = catalogClient([{ id: 'current' }])
    const load = vi.spyOn(current, 'listModels')
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const list = old.listModels.bind(old)
    vi.spyOn(old, 'listModels').mockImplementation(async () => {
      started.resolve()
      await release.promise
      return list()
    })
    let client = old
    const adapter = new QoderCloudModelCatalogAdapter(async () => client)
    const first = adapter.listModels(provider)
    await started.promise
    client = current
    adapter.invalidateCatalog()
    const second = adapter.listModels(provider)
    release.resolve()
    const [earlier, later] = await Promise.all([first, second])
    expect(later.map(model => model.id)).toContain('current')
    expect(earlier).toEqual(later)
    expect(await adapter.listModels(provider)).toEqual(later)
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('refreshes only once if client resolution itself detects changed credentials', async () => {
    const client = catalogClient([{ id: 'new' }])
    const load = vi.spyOn(client, 'listModels')
    let changed = true
    const adapter = new QoderCloudModelCatalogAdapter(async () => {
      if (changed) {
        changed = false
        adapter.invalidateCatalog()
      }
      return client
    })
    expect((await adapter.listModels(provider)).map(m => m.id)).toContain('new')
    expect((await adapter.listModels(provider)).map(m => m.id)).toContain('new')
    expect(load).toHaveBeenCalledTimes(1)
  })
})

describe('auxiliary model streaming', () => {
  it('retains a completed response if closing the subscription fails', async () => {
    const client = catalogClient([])
    const close = vi.fn(async () => { throw new Error('Close failed') })
    vi.spyOn(client, 'createKernelSession').mockResolvedValue({ id: 'test' } as ManagedAgentsSession)
    vi.spyOn(client, 'sendEvents').mockResolvedValue('sent')
    vi.spyOn(client, 'openSessionEventStream').mockResolvedValue({
      close,
      async *[Symbol.asyncIterator]() {
        yield { type: 'agent.message', id: 'response', content: [{ type: 'text', text: 'Done' }] } as SessionEvent
        yield { type: 'session.status_idle', id: 'idle', stop_reason: { type: 'end_turn' } } as SessionEvent
      },
    })
    const adapter = new QoderCloudModelCatalogAdapter(async () => client)
    const chunks = []
    for await (const chunk of adapter.stream({ provider, model: 'auto', messages: [] })) chunks.push(chunk)
    expect(close).toHaveBeenCalledOnce()
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', text: 'Done' }))
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'stop' } })
  })
})

describe('Qoder model selector price factors', () => {
  it('labels the advertised choices with API multipliers while keeping the inference route unchanged', async () => {
    const adapter = catalog([
      { id: 'auto', display_name: 'Auto', price_factor: 0.3 },
      { id: 'eco', display_name: 'Efficient', price_factor: 0 },
      { id: 'v1', display_name: 'Vision', price_factor: 0.183, is_vl: true, efforts: ['high'] },
      { id: 'premium', price_factor: 8 },
    ])
    const models = await adapter.listModels(provider)
    expect(models.map(m => [m.id, m.name])).toEqual([
      ['auto', 'Auto · 0.3×'],
      ['eco', 'Efficient · 0×'],
      ['v1', 'Vision · 0.183×'],
      ['premium', 'premium · 8×'],
    ])
    expect(await adapter.listModels(provider)).toEqual(models)
    const resolved = await adapter.resolveModel(provider, 'v1')
    expect(resolved).toMatchObject({
      id: 'v1', name: 'Vision', inputModalities: ['text', 'image'], reasoning: { efforts: [{ id: 'high' }] },
    })
    expect(resolved).not.toHaveProperty('priceFactor')
  })

  it('uses the selected Auto fallback price and omits unavailable or invalid multipliers', async () => {
    const adapter = catalog([
      { id: 'base', display_name: 'Standard', price_factor: 1.25 },
      { id: 'missing' }, { id: 'negative', price_factor: -1 },
      { id: 'invalid', price_factor: '0.4' }, { id: 'empty', price_factor: null },
    ])
    expect((await adapter.listModels(provider)).map(m => m.name)).toEqual([
      'Auto · Standard · 1.25×', 'Standard · 1.25×', 'missing', 'negative', 'invalid', 'empty',
    ])
    expect(await adapter.listModels('deepseek-official')).toEqual([])
    expect((await adapter.resolveModel(provider, 'auto')).name).toBe('Auto · Standard')
  })
})

describe('Qoder model input modalities', () => {
  it('uses is_vl first and falls back to explicit SDK image support for listing and admission', async () => {
    const adapter = catalog([
      { id: 'auto', is_vl: true },
      { id: 'vision', is_vl: true, capabilities: { image_input: { supported: false } } },
      { id: 'text', is_vl: false, capabilities: { image_input: { supported: true } } },
      { id: 'sdk', capabilities: { image_input: { supported: true } } },
      { id: 'unspecified' },
      { id: 'invalid', is_vl: 'true' },
    ])
    const expected = {
      auto: ['text', 'image'],
      vision: ['text', 'image'],
      text: ['text'],
      sdk: ['text', 'image'],
      unspecified: ['text'],
      invalid: ['text'],
    }
    const models = await adapter.listModels(provider)
    expect(Object.fromEntries(models.map(m => [m.id, m.inputModalities]))).toEqual(expected)
    for (const [id, modalities] of Object.entries(expected)) {
      expect((await adapter.resolveModel(provider, id)).inputModalities).toEqual(modalities)
    }
  })

  it('inherits the routed model’s capabilities when Auto is an alias', async () => {
    const adapter = catalog([
      { id: 'other', is_vl: false },
      { id: 'mode-standard', display_name: 'Standard', is_vl: true },
    ])
    const auto = { id: 'auto', name: 'Auto · Standard', inputModalities: ['text', 'image'] }
    expect(await adapter.resolveModel(provider, 'auto')).toMatchObject(auto)
    expect(await adapter.listModels(provider)).toContainEqual(expect.objectContaining(auto))
  })

  it('keeps offline Auto and unknown models text-only', async () => {
    const adapter = new QoderCloudModelCatalogAdapter(async () => { throw new Error('Offline') })
    expect(await adapter.listModels(provider)).toMatchObject([{ id: 'auto', inputModalities: ['text'] }])
    expect((await adapter.resolveModel(provider, 'unknown')).inputModalities).toEqual(['text'])
  })

  it('reconciles stale or cross-plugin selections and preserves Auto on multi-model enterprise catalogs', async () => {
    const adapter = catalog([
      { id: 'mode-pro', display_name: '高级（Pro）', price_factor: 2, is_vl: true, efforts: ['low', 'medium'] },
      { id: 'mode-ultra', display_name: '旗舰（Ultra）', price_factor: 8, is_vl: true, efforts: ['high'] },
    ])
    const listed = await adapter.listModels(provider)
    expect(listed.map(m => [m.id, m.name])).toEqual([
      ['auto', 'Auto · 高级（Pro） · 2×'],
      ['mode-pro', '高级（Pro） · 2×'],
      ['mode-ultra', '旗舰（Ultra） · 8×'],
    ])

    // Cross-plugin `agent` or unavailable `ultimate` reconciles to `auto`, dropping unsupported effort.
    await expect(adapter.reconcileSelection({
      provider,
      model: 'agent',
      reasoningEffort: ReasoningEffortId('xhigh'),
    })).resolves.toEqual({ provider, model: 'auto' })

    await expect(adapter.reconcileSelection({
      provider,
      model: 'ultimate',
      reasoningEffort: ReasoningEffortId('medium'),
    })).resolves.toEqual({
      provider,
      model: 'auto',
      reasoningEffort: ReasoningEffortId('medium'),
    })

    // Display-name match resolves to canonical catalog ID.
    await expect(adapter.reconcileSelection({
      provider,
      model: '旗舰（Ultra）',
      reasoningEffort: ReasoningEffortId('high'),
    })).resolves.toEqual({
      provider,
      model: 'mode-ultra',
      reasoningEffort: ReasoningEffortId('high'),
    })
  })
})
