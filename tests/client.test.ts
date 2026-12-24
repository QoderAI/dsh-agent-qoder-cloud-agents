import { describe, expect, it } from 'vitest'
import { automaticModel, orderedCatalogModels, QoderCloudAgentsClient, sendWithStream } from '../src/client.ts'
import { decodeWireToolName, toCustomTools } from '../src/tools-bridge.ts'
import type { ManagedAgentsUserMessageEventParams } from 'qoder-cloud-agents-sdk/managed'

const localOnly = { type: 'agent_toolset_20260401', default_config: { enabled: false } }
const chatTools = { type: 'agent_toolset_20260401', enabled_tools: ['WebSearch', 'WebFetch'] }
const customTools = toCustomTools([{ name: 'read', description: 'Read local file', parameters: {} }])
const message: ManagedAgentsUserMessageEventParams = {
  type: 'user.message', content: [{ type: 'text', text: 'Hello' }],
}

/** Exercise the real SDK serializer without reading any credentials or opening sockets. */
function offlineClient(
  respond: (request: Request, url: URL) => Response | Promise<Response>,
  ids: { environmentId?: string; baseAgentId?: string } = {},
) {
  return new QoderCloudAgentsClient({
    ...ids,
    baseURL: 'https://offline.invalid',
    token: '',
    headers: { Authorization: 'None' },
    maxRetries: 0,
    fetch: async (input, init) => {
      const request = new Request(input, init)
      return respond(request, new URL(request.url))
    },
  })
}

describe('Managed session HTTP contract', () => {
  const image = { data: Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), mediaType: 'image/png' }

  it('uploads multipart image bytes and sends a ready file reference without a resource mount', async () => {
    const requests: Request[] = []
    const client = offlineClient(request => {
      requests.push(request)
      return request.method === 'GET'
        ? Response.json({ id: 'file_test', status: 'ready' })
        : Response.json({ id: 'file_test', status: 'processing' })
    })
    const id = await client.uploadImage(image)
    await client.sendEvents('sess_test', [{
      type: 'user.message',
      content: [{ type: 'image', source: { type: 'file', file_id: id } }],
    }])
    expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([
      ['POST', '/files'], ['GET', '/files/file_test'], ['POST', '/sessions/sess_test/events'],
    ])
    const upload = requests[0]!
    expect(upload.headers.get('idempotency-key')).toBeTruthy()
    const file = (await upload.formData()).get('file') as File
    expect(file.name).toBe('image.png')
    expect(file.type).toBe(image.mediaType)
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(image.data)
    expect(await requests[2]!.json()).toEqual({ events: [{
      type: 'user.message', content: [{ type: 'image', source: { type: 'file', file_id: 'file_test' } }],
    }] })
  })

  it('accepts synchronous upload metadata with no status and rejects unusable references', async () => {
    const client = (body: object) => offlineClient(() => Response.json(body))
    await expect(client({ id: 'file_sync' }).uploadImage(image)).resolves.toBe('file_sync')
    await expect(client({ id: 'file_image', status: 'failed' }).uploadImage(image)).rejects.toThrow(/not ready/)
    await expect(client({ status: 'ready' }).uploadImage(image)).rejects.toThrow(/file ID/)
  })

  it('propagates cancellation before and during image uploads', async () => {
    const controller = new AbortController()
    const reason = new Error('Stopped')
    let uploads = 0
    const client = offlineClient(() => {
      uploads++
      controller.abort(reason)
      return Response.json({ id: 'file_test', status: 'pending' })
    })
    await expect(client.uploadImage(image, controller.signal)).rejects.toBe(reason)
    await expect(client.uploadImage(image, controller.signal)).rejects.toBe(reason)
    expect(uploads).toBe(1)
  })

  it('keeps echoed image bytes out of upload and inline event errors', async () => {
    const encoded = Buffer.from(image.data).toString('base64')
    const client = offlineClient(() => Response.json({
      error: { type: 'invalid_request_error', message: `Bad image: ${encoded}` },
    }, { status: 400 }))
    for (const action of [
      () => client.uploadImage(image),
      () => client.sendEvents('sess_test', [{
        type: 'user.custom_tool_result', custom_tool_use_id: 'read',
        content: [{ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: encoded } }],
      }]),
    ]) {
      const error = await action().catch((cause: Error) => cause)
      expect(error).toMatchObject({ status: 400, errorType: 'invalid_request_error' })
      expect(String(error)).not.toContain(encoded)
      expect(error).not.toHaveProperty('cause')
    }
  })

  it('binds only a self-hosted environment, patches the agent, then opens SSE before sending', async () => {
    const writes: string[] = []
    const opened = Promise.withResolvers<void>()
    const handshake = Promise.withResolvers<Response>()
    const client = offlineClient(async (request, { pathname }) => {
      if (request.method === 'GET') {
        if (pathname === '/models') {
          return Response.json({ data: [{ id: 'mode-standard', display_name: 'Standard' }] })
        }
        if (pathname === '/environments' || pathname === '/agents') return Response.json({ data: [] })
        if (pathname === '/sessions/sess_test/events/stream') {
          expect(request.headers.get('accept')).toBe('text/event-stream')
          opened.resolve()
          return handshake.promise
        }
        throw new Error(`Unexpected GET ${pathname}`)
      }
      expect(request.method).toBe('POST')
      const body = await request.json() as Record<string, unknown>
      if (pathname === '/environments') {
        expect(body.config).toEqual({ type: 'self_hosted' })
        return Response.json({ ...body, id: 'env_test' })
      }
      if (pathname === '/agents') {
        expect(body.tools).toEqual([localOnly])
        expect(body.model).toBe('mode-standard')
        return Response.json({ ...body, id: 'agent_test' })
      }
      writes.push(pathname)
      if (pathname === '/sessions') {
        expect(body).toEqual({ environment_id: 'env_test', agent: 'agent_test', metadata: expect.any(Object) })
        return Response.json({ id: 'sess_test' })
      }
      if (pathname === '/sessions/sess_test') {
        expect(writes).toContain('bound:sess_test')
        expect(request.headers.get('x-qoder-beta')).toBe('session-agent-patch-2026-07-21')
        expect(body).toEqual({ agent: {
          model: { id: 'mode-standard', effort: 'low' },
          system: 'Local workspace',
          tools: [localOnly, { ...customTools[0], name: 'local__read' }],
        } })
        return Response.json({ id: 'sess_test', ...body })
      }
      expect(pathname).toBe('/sessions/sess_test/events')
      expect(body).toEqual({ events: [message] })
      expect(request.headers.get('idempotency-key')).toBe('logical-send-1')
      return Response.json({ data: [{ id: 'evt_in', ...message }] })
    })

    const signal = new AbortController().signal
    const created = await client.createKernelSession({
      model: 'auto', reasoningEffort: 'low', systemPrompt: 'Local workspace', customTools,
      async onCreated(id) { writes.push(`bound:${id}`) },
    }, signal)
    const pending = sendWithStream(client, created.id, [message], signal, 'logical-send-1')
    await Promise.race([opened.promise, pending.then(() => { throw new Error('Sent without an active stream') })])
    expect(writes).toEqual(['/sessions', 'bound:sess_test', '/sessions/sess_test'])
    handshake.resolve(new Response('id: evt_reply\ndata: {"type":"agent.message","content":[]}\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    }))
    const { initialStream, sentEventId } = await pending
    expect(sentEventId).toBe('evt_in')
    expect(writes.at(-1)).toBe('/sessions/sess_test/events')
    const ids: string[] = []
    for await (const event of initialStream!) ids.push(event.id!)
    expect(ids).toEqual(['evt_reply'])
  })

  it('enables native search and fetch only on Chat session patches and keeps the base agent disabled', async () => {
    const writes: string[] = []
    const client = offlineClient(async (request, { pathname }) => {
      if (request.method === 'GET') {
        if (pathname === '/environments/env_test') return Response.json({ id: 'env_test', config: { type: 'self_hosted' } })
        if (pathname === '/agents') return Response.json({ data: [] })
        throw new Error(`Unexpected GET ${pathname}`)
      }
      writes.push(pathname)
      const body = await request.json()
      if (pathname === '/agents') {
        expect(body.tools).toEqual([localOnly])
        return Response.json({ id: 'agent_test', ...body })
      }
      if (pathname === '/sessions') {
        expect(body).toEqual({ environment_id: 'env_test', agent: 'agent_test', metadata: expect.any(Object) })
        return Response.json({ id: 'sess_chat' })
      }
      expect(pathname).toBe('/sessions/sess_chat')
      expect(body.agent.tools).toEqual([chatTools])
      return Response.json({ id: 'sess_chat', agent: {
        ...body.agent, skills: [], mcp_servers: [], multiagent: null,
        tools: [{ ...chatTools, enabled_tools: ['WebFetch', 'WebSearch'] }],
      } })
    }, { environmentId: 'env_test' })

    const session = await client.createKernelSession({
      model: 'mode-standard', systemPrompt: 'Chat', customTools: [], webOnly: true,
    })
    await client.updateKernelSessionAgent(session.id, { model: { id: 'mode-fast' }, webOnly: true })
    expect(writes).toEqual(['/agents', '/sessions', '/sessions/sess_chat', '/sessions/sess_chat'])
  })

  it('rejects Chat mixed with custom tools before provisioning or updating a session', async () => {
    const client = offlineClient(() => { throw new Error('Unexpected request') })
    await expect(client.createKernelSession({ model: 'auto', systemPrompt: 'Chat', customTools, webOnly: true }))
      .rejects.toThrow(/Chat cannot expose custom tools/)
    await expect(client.updateKernelSessionAgent('sess_chat', { model: { id: 'auto' }, customTools, webOnly: true }))
      .rejects.toThrow(/Chat cannot expose custom tools/)
  })

  it.each([
    { tools: [localOnly] },
    { tools: [{ ...chatTools, enabled_tools: [] }] },
    { tools: [{ ...chatTools, enabled_tools: ['WebFetch', 'WebFetch'] }] },
    { tools: [{ ...chatTools, enabled_tools: [...chatTools.enabled_tools, 'Bash'] }] },
    { tools: [{ ...chatTools, configs: [{ name: 'Read', enabled: true }] }] },
    { tools: [{ ...chatTools, default_config: { enabled: true } }] },
    { tools: [chatTools, ...customTools] },
    { tools: [chatTools], mcp_servers: [{ name: 'files' }] },
    { tools: [chatTools], skills: [{ id: 'example' }] },
    { tools: [chatTools], multiagent: { type: 'coordinator', agents: [{}] } },
  ])('rejects a mismatched Chat snapshot %j even on HTTP 200', async agent => {
    const client = offlineClient(() => Response.json({ agent }))
    await expect(client.updateKernelSessionAgent('sess_chat', { webOnly: true, customTools: [] }))
      .rejects.toThrow(/WebSearch and WebFetch/)
  })

  it('refuses a configured cloud environment before creating a session', async () => {
    const client = offlineClient(() => Response.json({ id: 'env_test', config: { type: 'cloud' } }),
      { environmentId: 'env_test' })
    await expect(client.ensureSelfHostedEnvironment()).rejects.toThrow(/self_hosted/)
  })

  it('checks the owner and execution environment before resuming a remote session', async () => {
    const client = offlineClient((_request, { pathname }) => Response.json(
      pathname.includes('/environments/') ? { config: { type: 'self_hosted' } }
        : { environment_id: 'env_test', metadata: { dsh_session_id: 'local' }, status: 'idle' },
    ))
    const signal = new AbortController().signal
    await expect(client.verifyBinding('sess_test', 'different', signal)).rejects.toThrow(/Cannot resume/)
    await expect(client.verifyBinding('sess_test', 'local', signal)).resolves.toBeUndefined()
  })

  it.each([
    chatTools,
    { ...localOnly, default_config: { enabled: true } },
    { ...localOnly, enabled_tools: ['Bash'] },
    { ...localOnly, configs: [{ name: 'Read', enabled: true }] },
  ])('refuses a base agent that can execute built-ins', async toolset => {
    const client = offlineClient(() => Response.json({ id: 'agent_test', tools: [toolset] }),
      { baseAgentId: 'agent_test' })
    await expect(client.ensureBaseAgent('mode-standard')).rejects.toThrow(/disabled/)
  })

  it('rejects a session snapshot with missing custom tools even on HTTP 200', async () => {
    const client = offlineClient(() => Response.json({ agent: { tools: [localOnly] } }))
    await expect(client.updateKernelSessionAgent('sess_test', { customTools })).rejects.toThrow(/tool/i)
  })

  it('guards reserved names, case-insensitive collisions and the 128-entry toolset limit', () => {
    const schema = (name: string) => ({ name, description: name, parameters: {} })
    const names = ['Advisor', 'VideoGen', 'video_gen', 'mcp__files', 'local__read']
    const tools = toCustomTools(names.map(schema))
    expect(tools.map(tool => tool.name)).toEqual(names.map(name => `local__${name}`))
    expect(tools.map(tool => decodeWireToolName(tool.name))).toEqual(names)
    expect(() => toCustomTools([schema('Read'), schema('read')])).toThrow(/duplicate/i)
    const limit = Array.from({ length: 127 }, (_, i) => schema(`test_${i}`))
    expect(toCustomTools(limit)).toHaveLength(127)
    expect(() => toCustomTools([...limit, schema('extra')])).toThrow(/127/)
  })

  it('closes the open subscription when the send is rejected', async () => {
    let cancelled = false
    const client = offlineClient(request => request.method === 'GET'
      ? new Response(new ReadableStream({ cancel() { cancelled = true } }), {
          headers: { 'Content-Type': 'text/event-stream' },
        })
      : Response.json({ error: { type: 'invalid_request_error', message: 'busy' } }, { status: 409 }))
    await expect(sendWithStream(client, 'sess_test', [message], new AbortController().signal))
      .rejects.toMatchObject({ status: 409 })
    expect(cancelled).toBe(true)
  })

  it('paginates buffered events in order and uses Last-Event-ID to resume SSE', async () => {
    const client = offlineClient((request, { pathname, searchParams }) => {
      if (pathname.endsWith('/stream')) {
        expect(request.headers.get('last-event-id')).toBe('evt_b')
        return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
      }
      expect(searchParams.get('order')).toBe('asc')
      if (searchParams.has('page')) {
        expect(searchParams.get('page')).toBe('second')
        return Response.json({ data: [{ id: 'evt_b', type: 'agent.message' }], has_more: false })
      }
      expect(searchParams.get('after_id')).toBe('evt_previous')
      return Response.json({ data: [{ id: 'evt_a', type: 'agent.message' }], has_more: true, next_page: 'second' })
    })
    const signal = new AbortController().signal
    const ids: string[] = []
    for await (const event of client.listSessionEvents('sess_test', 'evt_previous', signal)) ids.push(event.id!)
    expect(ids).toEqual(['evt_a', 'evt_b'])
    const stream = await client.openSessionEventStream('sess_test', ids.at(-1), signal)
    await stream.close()
  })

  it('selects an enabled non-confidential model on multi-model enterprise catalogs lacking auto or Standard', () => {
    expect(automaticModel([
      { id: 'mode-ultra-off', display_name: '旗舰（Ultra）', is_enabled: false, price_factor: 0.1 } as never,
      { id: 'mode-confidential', display_name: '机密（Confidential）', is_enabled: true, price_factor: 0.2 } as never,
      { id: 'mode-ultra', display_name: '旗舰（Ultra）', is_enabled: true, price_factor: 8 } as never,
      { id: 'mode-pro', display_name: '高级（Pro）', is_enabled: true, price_factor: 2 } as never,
    ])?.id).toBe('mode-pro')

    expect(automaticModel([
      { id: 'mode-a', display_name: 'Custom A', is_enabled: true } as never,
      { id: 'mode-b', display_name: 'Custom B', is_enabled: true, is_default: true } as never,
    ])?.id).toBe('mode-b')

    expect(orderedCatalogModels([
      { id: 'mode-confidential', display_name: '机密（Confidential）', is_enabled: true } as never,
      { id: 'mode-qwen', display_name: 'Qwen4-Max', is_enabled: true } as never,
      { id: 'mode-pro', display_name: '高级（Pro）', is_enabled: true } as never,
    ]).map(m => m.id)).toEqual(['mode-qwen', 'mode-pro', 'mode-confidential'])
  })

  it('resolves ensureBaseAgent default model via /models and retries POST /agents when a model is rejected', async () => {
    const agentAttempts: string[] = []
    const client = offlineClient(async (request, { pathname }) => {
      if (request.method === 'GET') {
        if (pathname === '/agents') return Response.json({ data: [] })
        if (pathname === '/models') {
          return Response.json({
            data: [
              { id: 'mode-rejected', display_name: 'Standard', is_enabled: true },
              { id: 'mode-working', display_name: '高级（Pro）', is_enabled: true },
            ],
          })
        }
        throw new Error(`Unexpected GET ${pathname}`)
      }
      expect(pathname).toBe('/agents')
      const body = await request.json() as { model: string }
      agentAttempts.push(body.model)
      if (body.model === 'mode-rejected') {
        return Response.json({
          error: { type: 'invalid_request_error', message: "Field 'model' must reference an available model." },
        }, { status: 400 })
      }
      return Response.json({ id: 'agent_recovered', ...body, tools: [localOnly] })
    })

    await expect(client.ensureBaseAgent()).resolves.toBe('agent_recovered')
    expect(agentAttempts).toEqual(['mode-rejected', 'mode-working'])
  })

  it('recovers createKernelSession and updateKernelSessionAgent when a stale model is rejected with 400', async () => {
    const agentModels: string[] = []
    const sessionPatches: unknown[] = []
    const catalog = [
      { id: 'ultimate', display_name: 'Ultimate', is_enabled: false },
      { id: 'mode-pro', display_name: '高级（Pro）', is_enabled: true, efforts: ['low', 'medium'] },
      { id: 'qmodel_latest', display_name: 'Qwen4-Max', is_enabled: true, efforts: ['high'] },
    ]
    const enabledIds = new Set(catalog.filter(m => m.is_enabled !== false).map(m => m.id))

    const client = offlineClient(async (request, { pathname }) => {
      if (request.method === 'GET') {
        if (pathname === '/environments/env_test') return Response.json({ id: 'env_test', config: { type: 'self_hosted' } })
        if (pathname === '/agents') return Response.json({ data: [] })
        if (pathname === '/models') return Response.json({ data: catalog })
        throw new Error(`Unexpected GET ${pathname}`)
      }
      const body = await request.json() as Record<string, unknown>
      if (pathname === '/agents') {
        const model = String(body.model)
        agentModels.push(model)
        if (!enabledIds.has(model)) {
          return Response.json({
            error: { type: 'invalid_request_error', message: "Field 'model' must reference an available model." },
          }, { status: 400 })
        }
        return Response.json({ id: 'agent_test', ...body, tools: [localOnly] })
      }
      if (pathname === '/sessions') {
        return Response.json({ id: 'sess_fallback' })
      }
      expect(pathname).toBe('/sessions/sess_fallback')
      const agent = body.agent as { model: { id: string; effort?: string } }
      sessionPatches.push(agent.model)
      if (!enabledIds.has(agent.model.id)) {
        return Response.json({
          error: { type: 'invalid_request_error', message: "Field 'model' must reference an available model." },
        }, { status: 400 })
      }
      return Response.json({ id: 'sess_fallback', agent })
    }, { environmentId: 'env_test' })

    // Stale model 'ultimate' with incompatible 'xhigh' effort falls back to 'mode-pro' without invalid effort.
    const created = await client.createKernelSession({
      model: 'ultimate',
      reasoningEffort: 'xhigh',
      systemPrompt: 'Workspace',
      customTools,
    })
    expect(created.id).toBe('sess_fallback')
    expect(agentModels).toEqual(['ultimate', 'mode-pro'])
    expect(sessionPatches[0]).toEqual({ id: 'mode-pro' })

    // Display-name model selection resolves directly to canonical catalog ID once catalog is loaded.
    await client.updateKernelSessionAgent(created.id, {
      model: { id: 'Qwen4-Max', effort: 'high' },
      customTools,
    })
    expect(sessionPatches[1]).toEqual({ id: 'qmodel_latest', effort: 'high' })
  })
})
