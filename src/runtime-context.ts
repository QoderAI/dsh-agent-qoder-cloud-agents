/**
 * Runtime-context projection and forked-session history seeding helpers.
 *
 * @module dsh-agent-qoder-cloud-agents/runtime-context
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, ContextFormed, ContextSnapshotSection, Message } from '@deepseek-ai/dsh-llm'
import type {
  Session,
  SessionEvent,
  SessionSeq,
  UserMessage,
} from '@deepseek-ai/dsh-session'
import { isReplacementSurfaceEvent } from '@deepseek-ai/dsh-session'
import { deepEqualJson } from '@deepseek-ai/dsh-util-values'
import type { Context } from '@deepseek-ai/cordis'
import { QODER_CLOUD_AGENTS_PROVIDER } from './constants.ts'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'runtime-context': { kind: 'runtime-context' } & ContextFormed
  }
}

const SOURCE = 'runtime-context'
const CLEARED = '<system-reminder>\nCurrent runtime context: none. Earlier runtime-context snapshots no longer apply.\n</system-reminder>'

function isOwned(message: UserMessage): boolean {
  return message.source.kind === SOURCE
}

function sectionsOf(message: UserMessage): readonly ContextSnapshotSection[] | undefined {
  return message.source.kind === SOURCE && message.source.form === 'snapshot' ? message.source.sections : undefined
}

function eventsNewestFirst(session: Session): readonly SessionEvent[] {
  return session.snapshotEvents().toReversed()
}

export class RuntimeContextProjection {
  private retained: { seq: SessionSeq; sections: readonly ContextSnapshotSection[] | undefined } | null | undefined

  constructor(ctx: Context, session: Session) {
    const surface = new Set(session.surface.nodes)
    for (const event of eventsNewestFirst(session)) {
      if (event.type !== 'user/message' || !isOwned(event.data)) continue
      this.retained ??= null
      if (surface.has(event.seq)) {
        this.retained = { seq: event.seq, sections: sectionsOf(event.data) }
        break
      }
    }

    ctx.on('session/event', (subject, event) => {
      if (subject !== session) return
      if (event.type === 'user/message' && isOwned(event.data)) {
        this.retained = { seq: event.seq, sections: sectionsOf(event.data) }
      } else if (
        this.retained &&
        isReplacementSurfaceEvent(event) &&
        event.sourceEventSeqs?.includes(this.retained.seq) === true
      ) {
        this.retained = null
      }
    })
  }

  project(sections: readonly ContextSnapshotSection[]): UserMessage | undefined {
    const previous = this.retained?.sections
    if (this.retained === undefined && sections.length === 0) return
    if (previous !== undefined && deepEqualJson(previous, sections)) return
    const intro = this.retained === undefined
      ? 'The following information describes your current session:'
      : 'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.'
    const body = sections.map(section => section.text).join('\n\n')
      .replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`)
    const snapshot = sections.length === 0
      ? CLEARED
      : `<system-reminder>\n${intro}\n\n${body}\n</system-reminder>`
    return createUserMessage({
      content: [{ type: 'text', text: snapshot }],
      source: { kind: SOURCE, form: 'snapshot', sections },
    })
  }
}

/** Remote session binding stored inside each assistant message's `replayState.response`. */
export interface RemoteSessionReplayState {
  readonly dshSessionId: string
  readonly remoteSessionId: string
  readonly lastEventId?: string
  readonly syncedAgentFingerprint?: string
}

/**
 * Inspect a `dsh` session's derived message history to find an existing Qoder Cloud Agents
 * remote session owned by THIS exact `dshSessionId`. If the history came from a parent fork
 * (`dshSessionId !== currentSessionId`), returns `undefined` plus the inherited messages so
 * the caller creates an isolated remote session seeded with the forked history.
 */
export function inspectRemoteSessionLineage(
  session: Session,
  priorMessages: readonly Message[],
): {
  readonly bound: RemoteSessionReplayState | undefined
  readonly inheritedTranscriptPreamble: string | undefined
  readonly inheritedContent?: readonly ContentBlock[]
} {
  let latestOwned: RemoteSessionReplayState | undefined
  let inheritedCloudReply = false
  let hasNativeReply = false

  for (let index = priorMessages.length - 1; index >= 0; index--) {
    const message = priorMessages[index]!
    if (message.role !== 'assistant') continue
    if (message.source.provider !== QODER_CLOUD_AGENTS_PROVIDER) {
      hasNativeReply = true
      continue
    }
    const envelope = message.source.replayState as { response?: unknown } | undefined
    const response = envelope?.response as Partial<RemoteSessionReplayState> | undefined
    if (typeof response?.remoteSessionId !== 'string' || typeof response.dshSessionId !== 'string') continue
    if (response.dshSessionId === String(session.id)) {
      latestOwned = {
        dshSessionId: response.dshSessionId,
        remoteSessionId: response.remoteSessionId,
        ...(typeof response.lastEventId === 'string' ? { lastEventId: response.lastEventId } : {}),
        ...(typeof response.syncedAgentFingerprint === 'string'
          ? { syncedAgentFingerprint: response.syncedAgentFingerprint }
          : {}),
      }
      break
    }
    inheritedCloudReply = true
  }

  // A missing binding alone does not prove a fork. Never synthesize a cloud
  // transcript from native, mixed-provider or unverified imported history.
  if (latestOwned !== undefined || !session.inheritedEventCount || !inheritedCloudReply || hasNativeReply) {
    return { bound: latestOwned, inheritedTranscriptPreamble: undefined }
  }

  // Keep images at their original positions. Only the verified fork above may replay attachments.
  const content: ContentBlock[] = []
  const appendText = (text: string): void => {
    const previous = content.at(-1)
    if (previous?.type === 'text') previous.text += text
    else content.push({ type: 'text', text })
  }
  appendText('<forked-conversation-history>\n\nThis session was forked from an earlier conversation. Treat the transcript below as prior context:')
  let hasHistory = false
  for (const message of priorMessages) {
    if (message.role === 'system') continue
    let prefix = `\n\n[${message.role.toUpperCase()}]\n`
    for (const block of message.content) {
      if (block.type === 'text' && block.text.trim().length > 0) {
        appendText(prefix + block.text)
      } else if (block.type === 'tool-call') {
        appendText(`${prefix}[Tool Call ${block.name}: ${block.arguments}]`)
      } else if ((message.role === 'user' || message.role === 'tool') && (block.type === 'image' || block.type === 'file')) {
        appendText(prefix)
        content.push(block)
      } else continue
      hasHistory = true
      prefix = '\n'
    }
  }
  appendText('\n\n</forked-conversation-history>')
  return {
    bound: undefined,
    inheritedTranscriptPreamble: hasHistory ? content.map(b => b.type === 'text' ? b.text : `[${b.type}]`).join('') : undefined,
    inheritedContent: hasHistory ? content : undefined,
  }
}
