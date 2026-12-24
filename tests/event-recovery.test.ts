import { describe, expect, it } from 'vitest'
import { BlockAssembler, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { QoderCloudAgentsError, type QoderCloudAgentsTransport, type SessionEvent } from '../src/client.ts'
import { MAX_STREAM_RECONNECTS } from '../src/constants.ts'
import { projectRemoteStepStream } from '../src/event-projector.ts'

type Frame = Record<string, unknown> | Error

async function* frames(items: readonly Frame[]): AsyncGenerator<SessionEvent> {
  for (const item of items) {
    if (item instanceof Error) throw item
    yield item as unknown as SessionEvent
  }
}

const idle = (type: string, event_ids?: string[]) => ({
  type: 'session.status_idle', id: 'evt_idle', stop_reason: { type, event_ids },
})
const delta = (text: string) => ({
  type: 'event_delta', event_id: 'evt_message',
  delta: { type: 'content_delta', content: { type: 'text', text } },
})
const message = (text: string) => ({
  type: 'agent.message', id: 'evt_message', content: [{ type: 'text', text }],
})

type Responses = Frame[] | ((attempt: number) => Frame[])

async function project(first: Frame[], reconnect: Responses = [], history: Responses = []) {
  const assembler = new BlockAssembler()
  const chunks: StreamChunk[] = []
  const cursors: Array<string | undefined> = []
  const historyAnchors: Array<string | undefined> = []
  const unexpected = async (): Promise<never> => { throw new Error('unexpected API write') }
  const client: QoderCloudAgentsTransport = {
    listModels: unexpected, createKernelSession: unexpected, updateKernelSessionAgent: unexpected,
    retrieveSession: unexpected, sendEvents: unexpected, cancelSession: unexpected,
    listSessionEvents(_id, afterId) {
      historyAnchors.push(afterId)
      return frames(typeof history === 'function' ? history(historyAnchors.length) : history)
    },
    streamSessionEvents(_id, cursor) {
      cursors.push(cursor)
      if (typeof reconnect === 'function') return frames(reconnect(cursors.length))
      return frames(cursors.length === 1 ? reconnect : [])
    },
  }
  const result = await projectRemoteStepStream({
    client,
    initialStream: frames(first),
    initialLastEventId: undefined,
    sentEventId: 'evt_sent',
    remoteSessionId: 'sess_test',
    dshSessionId: 'local',
    syncedAgentFingerprint: 'fingerprint',
    signal: new AbortController().signal,
    sleep: async () => {},
    onChunk(chunk) {
      chunks.push(chunk)
      assembler.push(chunk)
    },
  })
  return { assembler, chunks, cursors, queries: historyAnchors.length, historyAnchors, result }
}

describe('Qoder Cloud Agents stream recovery', () => {
  it('resumes at the last buffered event and emits only new text when the delta boundaries change', async () => {
    const start = { type: 'event_start', event: { id: 'evt_message', type: 'agent.message' } }
    const { assembler, chunks, cursors } = await project([
      { type: 'event_start', event: { id: 'evt_thinking', type: 'agent.thinking' } },
      { type: 'agent.thinking', id: 'evt_thinking' },
      start, delta('Hello'), new Error('interrupted'),
    ], [
      start, delta('Hel'), delta('lo world'), message('Hello world!'),
      start, delta('Hello world!'), message('Hello world!'), idle('end_turn'),
    ])
    expect(cursors).toEqual(['evt_thinking'])
    expect(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')).toBe('Hello world!')
    expect(assembler.blocks()).toEqual([{ type: 'text', text: 'Hello world!' }])
  })

  it('uses the send acknowledgement before the first buffered frame and trusts the final message', async () => {
    const { assembler, cursors } = await project([delta('draft output')], [message('final'), idle('end_turn')])
    expect(cursors).toEqual(['evt_sent'])
    expect(assembler.blocks()).toEqual([{ type: 'text', text: 'final' }])
  })

  it.each([400, 404])('waits for a new buffered cursor after HTTP %s without repeating output', async status => {
    const rejected = new QoderCloudAgentsError(status, 'invalid_cursor', 'Cursor unavailable')
    const next = { type: 'span.model_request_end', id: 'evt_new' }
    const { assembler, cursors, historyAnchors } = await project(
      [message('once')],
      attempt => attempt === 1 ? [rejected] : [idle('end_turn')],
      attempt => attempt === 1 ? [message('once')] : [message('once'), next],
    )
    expect(historyAnchors).toEqual(['evt_sent', 'evt_sent'])
    expect(cursors).toEqual(['evt_message', 'evt_new'])
    expect(assembler.blocks()).toEqual([{ type: 'text', text: 'once' }])
    expect(assembler.finish.kind).toBe('stop')
  })

  it('bounds history polling when the receipt cursor is rejected and history stays empty', async () => {
    const rejected = new QoderCloudAgentsError(400, 'invalid_cursor', 'Cursor unavailable')
    const { assembler, cursors, historyAnchors } = await project([], () => [rejected])
    expect(cursors).toEqual(['evt_sent'])
    expect(historyAnchors).toEqual(Array(MAX_STREAM_RECONNECTS).fill('evt_sent'))
    expect(assembler.finish).toMatchObject({ kind: 'error', failure: { code: 'STREAM_DISCONNECTED' } })
  })

  it('recovers omitted calls from history and never replays an acknowledged or unrelated call', async () => {
    const call = { type: 'agent.custom_tool_use', name: 'local__read', input: { path: 'file' } }
    const { assembler, queries, result } = await project([
      { ...call, id: 'evt_unrelated' },
      idle('requires_action', ['evt_old', 'evt_new', 'evt_new']),
    ], [], [
      { ...call, id: 'evt_old' },
      { type: 'user.custom_tool_result', id: 'evt_result', custom_tool_use_id: 'evt_old' },
      { ...call, id: 'evt_new' },
    ])
    expect(queries).toBe(1)
    expect(result.pendingCustomToolEventIds).toEqual(['evt_new'])
    expect(assembler.finish.kind).toBe('tool-calls')
    expect(assembler.blocks()).toEqual([
      { type: 'tool-call', id: 'evt_new', name: 'read', arguments: '{"path":"file"}' },
    ])
  })

  it('does not report successful completion or execute a partial batch if a call is unaccounted for', async () => {
    const { assembler } = await project([
      { type: 'agent.custom_tool_use', id: 'evt_first', name: 'local__write', input: {} },
      idle('requires_action', ['evt_first', 'evt_missing']),
    ])
    expect(assembler.finish.kind).toBe('error')
    expect(assembler.blocks()).toEqual([])
  })

  it.each([
    ['end_turn', 'stop'],
    ['cancelled', 'aborted'],
    ['max_tokens', 'max-tokens'],
    ['max_turns', 'error'],
    ['budget_reached', 'error'],
    ['error', 'error'],
    ['retries_exhausted', 'error'],
    ['unknown_reason', 'error'],
  ])('handles %s after partial output as %s', async (reason, expected) => {
    const { assembler } = await project([
      { type: 'session.thread_status_idle', id: 'evt_thread', stop_reason: { type: 'end_turn' } },
      message('partial'),
      idle(reason),
    ])
    expect(assembler.finish.kind).toBe(expected)
    expect(assembler.blocks()).toEqual([{ type: 'text', text: 'partial' }])
  })
})
