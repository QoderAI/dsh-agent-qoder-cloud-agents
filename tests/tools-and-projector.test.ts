import { describe, expect, it } from 'vitest'
import { BlockAssembler, ToolCallId, createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { ManagedAgentsStreamSessionEventsUnion } from 'qoder-cloud-agents-sdk/managed'
import {
  buildCustomToolResultEvents,
  decodeWireToolName,
  encodeWireToolName,
  fingerprintSessionAgentState,
  normalizeCustomToolInputSchema,
  projectRemoteStepStream,
  toCustomTools,
  userMessagesToManagedEvents,
  type QoderCloudAgentsTransport,
} from '../src/index.ts'

function createStreamStub(
  sequences: ReadonlyArray<ReadonlyArray<Record<string, unknown> | Error>>,
): QoderCloudAgentsTransport {
  let callIndex = 0
  return {
    listModels: async () => [],
    createKernelSession: async () => { throw new Error('unexpected') },
    updateKernelSessionAgent: async () => { throw new Error('unexpected') },
    retrieveSession: async () => { throw new Error('unexpected') },
    sendEvents: async () => {},
    cancelSession: async () => {},
    async *streamSessionEvents(_id, _lastEventId, _signal) {
      const seq = sequences[callIndex++] ?? []
      for (const item of seq) {
        if (item instanceof Error) throw item
        yield item as unknown as ManagedAgentsStreamSessionEventsUnion & { id?: string }
      }
    },
  }
}

describe('tools-bridge', () => {
  it('converts dsh tool schemas to custom tool definitions with sanitized object input_schema', () => {
    const tools = toCustomTools([
      {
        name: 'read_file',
        description: 'Read local file',
        parameters: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    ])
    expect(tools).toEqual([
      {
        type: 'custom',
        name: 'read_file',
        description: 'Read local file',
        input_schema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    ])
    expect(normalizeCustomToolInputSchema(undefined)).toEqual({
      type: 'object',
      properties: {},
    })
  })

  it('namespaces server-reserved builtin and mcp__ tool names on the wire and decodes back to local names', () => {
    expect(encodeWireToolName('bash')).toBe('local__bash')
    expect(encodeWireToolName('Read')).toBe('local__Read')
    expect(encodeWireToolName('mcp__git__status')).toBe('local__mcp__git__status')
    expect(encodeWireToolName('exit_plan_mode')).toBe('exit_plan_mode')
    expect(decodeWireToolName('local__bash')).toBe('bash')
    expect(decodeWireToolName('local__mcp__git__status')).toBe('mcp__git__status')
    expect(decodeWireToolName('exit_plan_mode')).toBe('exit_plan_mode')
  })

  it('produces deterministic fingerprints and synthesizes fallback errors for missing custom_tool_result ids', () => {
    const tools = toCustomTools([
      { name: 'bash', description: 'Run command', parameters: { type: 'object', properties: {} } },
    ])
    const fp1 = fingerprintSessionAgentState({
      model: 'auto',
      systemPrompt: 'sys-a',
      customTools: tools,
    })
    const fp2 = fingerprintSessionAgentState({
      model: 'auto',
      systemPrompt: 'sys-b',
      customTools: tools,
    })
    expect(fp1).not.toBe(fp2)
    const withoutLocalTools = { model: 'auto', systemPrompt: 'Chat', customTools: [] }
    expect(fingerprintSessionAgentState({ ...withoutLocalTools, webOnly: true }))
      .not.toBe(fingerprintSessionAgentState(withoutLocalTools))

    const results = buildCustomToolResultEvents(
      ['evt_ok', 'evt_unloaded'],
      [
        {
          callId: ToolCallId('evt_ok'),
          result: {
            isError: false,
            value: { ok: true },
            content: [{ type: 'text', text: 'done' }],
          },
        },
      ],
    )
    expect(results).toEqual([
      {
        type: 'user.custom_tool_result',
        custom_tool_use_id: 'evt_ok',
        content: [{ type: 'text', text: 'done' }],
        is_error: false,
      },
      {
        type: 'user.custom_tool_result',
        custom_tool_use_id: 'evt_unloaded',
        content: [
          {
            type: 'text',
            text: 'Tool execution for "evt_unloaded" did not complete locally (tool unavailable or cancelled).',
          },
        ],
        is_error: true,
      },
    ])
  })

  it('orders system.message strictly after user.message per server batch rules', () => {
    const userMsg = createUserMessage({
      content: [{ type: 'text', text: 'Fix tests' }],
      source: { kind: 'user' },
    })
    const runtimeReminder = createUserMessage({
      content: [{ type: 'text', text: '<system-reminder>cwd: /repo</system-reminder>' }],
      source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
    })
    const events = userMessagesToManagedEvents([runtimeReminder, userMsg])
    expect(events).toEqual([
      { type: 'user.message', content: [{ type: 'text', text: 'Fix tests' }] },
      { type: 'system.message', content: [{ type: 'text', text: '<system-reminder>cwd: /repo</system-reminder>' }] },
    ])
  })
})

describe('event-projector', () => {
  async function projectUsage(events: Record<string, unknown>[]) {
    const credits: number[] = []
    const assembler = new BlockAssembler()
    await projectRemoteStepStream({
      client: createStreamStub([[
        ...events,
        { id: 'idle', type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
      ]]),
      dshSessionId: 'local',
      remoteSessionId: 'remote',
      initialLastEventId: undefined,
      syncedAgentFingerprint: 'fp',
      signal: new AbortController().signal,
      onTotalCredits: total => credits.push(total),
      onChunk: chunk => assembler.push(chunk),
    })
    expect(assembler.finish).toEqual({ kind: 'stop' })
    return { credits, usage: assembler.usage }
  }

  it('forwards cumulative session Credits once per event and leaves token usage unknown for credits-only spans', async () => {
    const result = await projectUsage([
      { id: 'zero', type: 'session.usage', total_credits: 0 },
      { id: 'span', type: 'span.model_request_end', model_usage: { credits: 0.25 } },
      { id: 'first', type: 'session.usage', total_credits: 1.5 },
      { id: 'first', type: 'session.usage', total_credits: 1.5 },
      { id: 'second', type: 'session.usage', total_credits: 1.75 },
    ])
    expect(result.credits).toEqual([0, 1.5, 1.75])
    expect(result.usage).toBeUndefined()
  })

  it('ignores invalid or missing session totals and deprecated nested usage', async () => {
    const result = await projectUsage([
      ...[-1, Infinity, NaN, '3', null].map(total_credits => ({ type: 'session.usage', total_credits })),
      { type: 'session.usage', model_credits: 1, usage: { input_tokens: 20, output_tokens: 5 } },
    ])
    expect(result.credits).toEqual([])
    expect(result.usage).toBeUndefined()
  })

  it('sums complete legacy token counts once per span independently of session Credits', async () => {
    const first = { id: 'one', type: 'span.model_request_end', model_usage: { input_tokens: 4, output_tokens: 0 } }
    const result = await projectUsage([
      first, first,
      { id: 'two', type: 'span.model_request_end', model_usage: {
        input_tokens: 0, output_tokens: 3, cache_read_input_tokens: 5, cache_creation_input_tokens: 1,
      } },
      { type: 'session.usage', total_credits: 2.25 },
    ])
    expect(result.credits).toEqual([2.25])
    expect(result.usage).toEqual({ inputTokens: 4, outputTokens: 3, totalTokens: 13, cacheReadTokens: 5, cacheWriteTokens: 1 })
  })

  it.each([
    undefined, null, { credits: 0.25 }, { input_tokens: 10 }, { output_tokens: 4 },
    { input_tokens: -1, output_tokens: 3 }, { input_tokens: 5, output_tokens: 0.5 },
    { input_tokens: 3, output_tokens: '2' }, { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: NaN },
    { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 0 },
  ])('omits the whole step token total if a span has incomplete or unsafe usage %j', async model_usage => {
    const valid = { type: 'span.model_request_end', model_usage: { input_tokens: 4, output_tokens: 2 } }
    const result = await projectUsage([valid, { type: 'span.model_request_end', model_usage }, valid])
    expect(result.usage).toBeUndefined()
  })

  it('reconciles event_delta previews with buffered agent.message without duplicating text', async () => {
    const client = createStreamStub([
      [
        { type: 'event_start', event: { id: 'evt_think', type: 'agent.thinking' } },
        { id: 'evt_think', type: 'agent.thinking', content: [{ type: 'text', text: 'Checking files...' }] },
        { type: 'event_start', event: { id: 'evt_msg', type: 'agent.message' } },
        {
          type: 'event_delta',
          event_id: 'evt_msg',
          delta: { type: 'content_delta', content: { type: 'text', text: 'Hello ' } },
        },
        {
          type: 'event_delta',
          event_id: 'evt_msg',
          delta: { type: 'content_delta', content: { type: 'text', text: 'world' } },
        },
        {
          id: 'evt_msg',
          type: 'agent.message',
          content: [{ type: 'text', text: 'Hello world!' }],
        },
        {
          id: 'evt_span',
          type: 'span.model_request_end',
          model_usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 50 },
        },
        {
          id: 'evt_idle',
          type: 'session.status_idle',
          stop_reason: { type: 'end_turn' },
        },
      ],
    ])

    const assembler = new BlockAssembler()
    const chunks: StreamChunk[] = []
    const outcome = await projectRemoteStepStream({
      client,
      dshSessionId: 'dsh_1',
      remoteSessionId: 'sess_remote_1',
      initialLastEventId: undefined,
      syncedAgentFingerprint: 'fp_1',
      signal: new AbortController().signal,
      onChunk: chunk => {
        chunks.push(chunk)
        assembler.push(chunk)
      },
    })

    expect(outcome.lastEventId).toBe('evt_idle')
    expect(outcome.pendingCustomToolEventIds).toEqual([])
    expect(assembler.blocks()).toEqual([
      { type: 'reasoning', text: 'Checking files...' },
      { type: 'text', text: 'Hello world!' },
    ])
    expect(assembler.usage).toEqual({
      inputTokens: 120,
      outputTokens: 30,
      totalTokens: 200,
      cacheReadTokens: 50,
    })
  })

  it('reconnects from lastEventId on transient disconnect and surfaces custom_tool_use requires_action', async () => {
    const seenCursors: Array<string | undefined> = []
    const base = createStreamStub([
      [
        {
          id: 'evt_tool_1',
          type: 'agent.custom_tool_use',
          name: 'local__bash',
          input: { command: 'pwd' },
        },
        new Error('socket reset'),
      ],
      [
        {
          id: 'evt_idle_req',
          type: 'session.status_idle',
          stop_reason: { type: 'requires_action', event_ids: ['evt_tool_1'] },
        },
      ],
    ])
    const client: QoderCloudAgentsTransport = {
      ...base,
      async *streamSessionEvents(id, lastEventId, signal) {
        seenCursors.push(lastEventId)
        yield* base.streamSessionEvents(id, lastEventId, signal)
      },
    }

    const assembler = new BlockAssembler()
    const outcome = await projectRemoteStepStream({
      client,
      dshSessionId: 'dsh_2',
      remoteSessionId: 'sess_remote_2',
      initialLastEventId: 'evt_0',
      syncedAgentFingerprint: 'fp_2',
      signal: new AbortController().signal,
      sleep: async () => {},
      onChunk: chunk => assembler.push(chunk),
    })

    expect(seenCursors).toEqual(['evt_0', 'evt_tool_1'])
    expect(outcome.pendingCustomToolEventIds).toEqual(['evt_tool_1'])
    expect(assembler.finish).toEqual({ kind: 'tool-calls' })
    expect(assembler.blocks()).toEqual([
      {
        type: 'tool-call',
        id: ToolCallId('evt_tool_1'),
        name: 'bash',
        arguments: '{"command":"pwd"}',
      },
    ])
  })
})
