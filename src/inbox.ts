/**
 * Driver-owned durable Inbox projection and command facade aligned with `@deepseek-ai/dsh-agent`.
 *
 * @module dsh-agent-qoder-cloud-agents/inbox
 */

import type { MessageId } from '@deepseek-ai/dsh-llm'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import type { Session, SessionEventMap, UserMessage } from '@deepseek-ai/dsh-session'
import type {
  AgentEventDispatch,
  Inbox as InboxContract,
  InboxState,
  InboxTarget,
  InboxWireState,
} from '@deepseek-ai/dsh-agent'
import { z } from 'zod'

export const inboxProjectionSchema = z.object({
  'next-turn': z.array(z.custom<UserMessage>()).readonly(),
  'next-step': z.array(z.custom<UserMessage>()).readonly(),
}).readonly()

const stateSchema = z.object({
  queues: inboxProjectionSchema,
  pending: z.array(z.custom<UserMessage>()).readonly(),
  interrupted: z.array(z.custom<UserMessage>()).readonly(),
})
export type KernelInboxState = z.infer<typeof stateSchema>

export const inboxProjectionDefinition = {
  key: 'inbox',
  stateSchema,
  init: (): KernelInboxState => ({ queues: { 'next-turn': [], 'next-step': [] }, pending: [], interrupted: [] }),
  apply(state: KernelInboxState, event) {
    if (event.type === 'step/start') return { ...state, pending: [] }
    if (event.type === 'turn/end') {
      return { queues: state.queues, pending: [], interrupted: event.data.reason.kind === 'interrupted' ? state.pending : [] }
    }
    if (event.type === 'session/end-seed' && event.data.inherited) {
      return { queues: state.queues, pending: [], interrupted: [] }
    }
    if (event.type !== 'agent/inbox/spliced') return state
    const splice = event.data
    try {
      const inbox = state.queues[splice.target]
      const removedCount = splice.removedCount ?? 0
      if (
        !Number.isSafeInteger(splice.start) ||
        splice.start < 0 ||
        splice.start > inbox.length ||
        !Number.isSafeInteger(removedCount) ||
        removedCount < 0 ||
        splice.start + removedCount > inbox.length
      ) {
        throw new Error('invalid inbox splice')
      }
      const next = inbox.toSpliced(splice.start, removedCount, ...splice.inserted)
      const ids = new Set<string>()
      for (const message of splice.target === 'next-turn'
        ? [...next, ...state.queues['next-step']]
        : [...state.queues['next-turn'], ...next]) {
        if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`)
        ids.add(message.id)
      }
      const removed = splice.outcome === undefined ? inbox.slice(splice.start, splice.start + removedCount) : []
      return {
        queues: { ...state.queues, [splice.target]: next },
        pending: [...state.pending, ...removed].filter(m => !ids.has(m.id)),
        interrupted: state.interrupted.filter(m => !ids.has(m.id)),
      }
    } catch (error: unknown) {
      throw new Error(`invalid persisted inbox splice at session seq ${event.seq}`, { cause: error })
    }
  },
  wire: {
    viewSchema: inboxProjectionSchema as unknown as z.ZodType<InboxWireState>,
    view: (state: KernelInboxState) => state.queues as unknown as InboxWireState,
  },
  stateVersion: 2,
} satisfies ProjectionDefinition<'inbox', KernelInboxState>

export class KernelInbox implements InboxContract {
  private discarded = false
  constructor(
    private readonly projection: () => KernelInboxState,
    private readonly session: Session,
    private readonly dispatch: AgentEventDispatch,
  ) {}

  private readState(): InboxState { return this.projection().queues }

  restoreInterrupted(): void {
    this.splice('next-turn', 0, 0, [...this.projection().interrupted])
  }

  returnClaims(): void {
    if (!this.discarded) this.splice('next-turn', 0, 0, [...this.projection().pending])
  }

  get nextTurn(): readonly UserMessage[] {
    return this.readState()['next-turn']
  }

  get nextStep(): readonly UserMessage[] {
    return this.readState()['next-step']
  }

  get hasPending(): boolean {
    const state = this.readState()
    return state['next-turn'].length > 0 || state['next-step'].length > 0
  }

  clear(): void {
    this.discarded = true
    this.splice('next-step', 0, this.nextStep.length, [])
    this.splice('next-turn', 0, this.nextTurn.length, [])
  }

  claim(target: InboxTarget, turn: number): UserMessage[] {
    this.discarded = false
    const claimed = this.mutate('next-step', 0, this.nextStep.length, [], false)
    if (target === 'next-turn') claimed.push(...this.mutate('next-turn', 0, 1, [], false))
    for (const message of claimed) this.dispatch.emit('agent/inbox/claimed', { message, turn })
    return claimed
  }

  append(target: InboxTarget, message: UserMessage): void {
    this.splice(target, this.readState()[target].length, 0, [message])
  }

  prepend(target: InboxTarget, message: UserMessage): void {
    this.splice(target, 0, 0, [message])
  }

  replace(messageId: MessageId, newMessage: UserMessage): boolean {
    const location = this.locate(messageId)
    if (location === undefined) return false
    this.splice(location.target, location.index, 1, [newMessage])
    return true
  }

  remove(messageId: MessageId): boolean {
    const location = this.locate(messageId)
    if (location === undefined) return false
    this.splice(location.target, location.index, 1, [])
    return true
  }

  splice(target: InboxTarget, start: number, deleteCount: number, inserted: UserMessage[]): UserMessage[] {
    return this.mutate(target, start, deleteCount, inserted, true)
  }

  private locate(messageId: MessageId): { target: InboxTarget; index: number } | undefined {
    const state = this.readState()
    for (const target of ['next-turn', 'next-step'] as const) {
      const index = state[target].findIndex(message => message.id === messageId)
      if (index >= 0) return { target, index }
    }
    return undefined
  }

  private mutate(
    target: InboxTarget,
    start: number,
    deleteCount: number,
    inserted: UserMessage[],
    discardRemoved: boolean,
  ): UserMessage[] {
    const state = this.readState()
    const inbox = state[target]
    const truncatedStart = Math.trunc(start)
    const offset = Number.isNaN(truncatedStart) ? 0 : truncatedStart
    const actualStart = offset < 0 ? Math.max(inbox.length + offset, 0) : Math.min(offset, inbox.length)
    const truncatedDeleteCount = Math.trunc(deleteCount)
    const actualDeleteCount = Math.min(
      Math.max(Number.isNaN(truncatedDeleteCount) ? 0 : truncatedDeleteCount, 0),
      inbox.length - actualStart,
    )
    if (actualDeleteCount === 0 && inserted.length === 0) return []
    const candidate = inbox.toSpliced(actualStart, actualDeleteCount, ...inserted)
    const ids = new Set<string>()
    for (const message of target === 'next-turn'
      ? [...candidate, ...state['next-step']]
      : [...state['next-turn'], ...candidate]) {
      if (ids.has(message.id)) throw new Error(`message "${message.id}" is already pending`)
      ids.add(message.id)
    }
    const outcome = discardRemoved && actualDeleteCount > 0 ? ('canceled' as const) : undefined
    const splice: SessionEventMap['agent/inbox/spliced'] = {
      target,
      start: actualStart,
      ...(actualDeleteCount === 0 ? {} : { removedCount: actualDeleteCount }),
      inserted,
      ...(outcome === undefined ? {} : { outcome }),
    }
    const removed = inbox.slice(actualStart, actualStart + actualDeleteCount)
    const event = this.session.append('agent/inbox/spliced', splice)
    if (discardRemoved) {
      for (const message of removed) this.dispatch.emit('agent/inbox/discarded', { message })
    }
    for (const message of event.data.inserted) {
      this.dispatch.emit('agent/inbox/inserted', { message })
    }
    return removed
  }
}
