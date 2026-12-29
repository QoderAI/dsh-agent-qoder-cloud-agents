/**
 * Durable session state and client UI projection for Local <-> Cloud Handoff
 * and Stage 3 Cloud-Primary Synchronized Workspaces (`qoder-cloud-workspace`).
 *
 * Tracks whether a DSH session is executing tools on the user's host (`mode: 'local'`,
 * `self_hosted` environment), inside an explicit handoff container (`mode: 'cloud'`),
 * or inside a persistent Agentic Storage workspace (`mode: 'cloud-workspace'`, mounted
 * at `/mnt/buckets/workspace` with zero-sandbox ETag bidirectional sync).
 *
 * @module dsh-agent-qoder-cloud-agents/handoff-state
 */

import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { z } from 'zod'

export const HANDOFF_RECORD_TYPE = 'plugin:dsh-agent-qoder-cloud-agents/handoff-v1' as const

export type HandoffExecutionMode = 'local' | 'cloud' | 'cloud-workspace'

export const handoffRecordSchema = z.object({
  localSessionId: z.string().min(1),
  mode: z.enum(['local', 'cloud', 'cloud-workspace']),
  remoteSessionId: z.string().min(1).optional(),
  cloudEnvironmentId: z.string().min(1).optional(),
  cloudWorkspaceDir: z.string().min(1).optional(),
  workspaceName: z.string().min(1).optional(),
  workspaceKey: z.string().min(1).optional(),
  storageId: z.string().min(1).optional(),
  storagePrefix: z.string().min(1).optional(),
  syncEpoch: z.number().int().nonnegative().optional(),
  conflictCount: z.number().int().nonnegative().optional(),
  fileCount: z.number().int().nonnegative().optional(),
  baselineHashes: z.record(z.string(), z.string()).optional(),
  lastEventId: z.string().min(1).optional(),
  hostBrowserEnabled: z.boolean().optional(),
  hostComputerUseEnabled: z.boolean().optional(),
  pendingBootstrapPrompt: z.string().optional(),
  pendingContextBridge: z.string().optional(),
  updatedAt: z.string().min(1),
})

export type HandoffStateRecord = z.infer<typeof handoffRecordSchema>

export const handoffViewSchema = z.object({
  mode: z.enum(['local', 'cloud', 'cloud-workspace']),
  remoteSessionId: z.string().nullable(),
  cloudEnvironmentId: z.string().nullable(),
  cloudWorkspaceDir: z.string().nullable(),
  workspaceKey: z.string().nullable(),
  storageId: z.string().nullable(),
  storagePrefix: z.string().nullable(),
  syncEpoch: z.number().int().nonnegative().nullable(),
  conflictCount: z.number().int().nonnegative().nullable(),
  fileCount: z.number().int().nonnegative().nullable(),
  hostBrowserEnabled: z.boolean().default(false),
  hostComputerUseEnabled: z.boolean().default(false),
  updatedAt: z.string().nullable(),
})

export type HandoffProjectionView = z.infer<typeof handoffViewSchema>

const DEFAULT_VIEW: HandoffProjectionView = Object.freeze({
  mode: 'local',
  remoteSessionId: null,
  cloudEnvironmentId: null,
  cloudWorkspaceDir: null,
  workspaceKey: null,
  storageId: null,
  storagePrefix: null,
  syncEpoch: null,
  conflictCount: null,
  fileCount: null,
  hostBrowserEnabled: false,
  hostComputerUseEnabled: false,
  updatedAt: null,
})

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    [HANDOFF_RECORD_TYPE]: HandoffStateRecord
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    qoderCloudAgentsHandoff: SessionProjectionSummaryExcluded<HandoffProjectionView>
  }
}

function toView(record: HandoffStateRecord | null): HandoffProjectionView {
  if (!record) return DEFAULT_VIEW
  return {
    mode: record.mode,
    remoteSessionId: record.remoteSessionId ?? null,
    cloudEnvironmentId: record.cloudEnvironmentId ?? null,
    cloudWorkspaceDir: record.cloudWorkspaceDir ?? null,
    workspaceKey: record.workspaceKey ?? null,
    storageId: record.storageId ?? null,
    storagePrefix: record.storagePrefix ?? null,
    syncEpoch: record.syncEpoch ?? null,
    conflictCount: record.conflictCount ?? null,
    fileCount: record.fileCount ?? null,
    hostBrowserEnabled: record.hostBrowserEnabled === true,
    hostComputerUseEnabled: record.hostComputerUseEnabled === true,
    updatedAt: record.updatedAt,
  }
}

export const handoffProjection = {
  key: 'qoderCloudAgentsHandoff',
  stateVersion: 1,
  stateSchema: handoffRecordSchema.nullable(),
  init: (): HandoffStateRecord | null => null,
  apply(state, event): HandoffStateRecord | null {
    // A forked child session never inherits ownership of the parent's running cloud sandbox.
    if (event.type === 'session/end-seed' && event.data.inherited) return null
    const record = pluginRecordOf(event)
    if (record?.type !== HANDOFF_RECORD_TYPE) return state
    const parsed = handoffRecordSchema.safeParse(record.data)
    return parsed.success ? parsed.data : state
  },
  wire: {
    viewSchema: handoffViewSchema,
    view: toView,
    summary: false,
  },
} satisfies ProjectionDefinition<'qoderCloudAgentsHandoff', HandoffStateRecord | null>

/** Runtime helper reading and persisting the latest handoff/cloud-workspace state owned by `session.id`. */
export class HandoffTracker {
  private current: HandoffStateRecord | undefined

  constructor(
    private readonly session: Session,
    private readonly flush: () => Promise<void>,
  ) {
    const ownedId = String(session.id)
    for (const event of session.snapshotEvents()) {
      if (event.type === 'session/end-seed' && event.data.inherited) {
        this.current = undefined
        continue
      }
      const record = pluginRecordOf(event)
      if (record?.type !== HANDOFF_RECORD_TYPE) continue
      const parsed = handoffRecordSchema.safeParse(record.data)
      if (parsed.success && parsed.data.localSessionId === ownedId) {
        this.current = parsed.data
      }
    }
  }

  get state(): HandoffStateRecord | undefined {
    return this.current
  }

  get mode(): HandoffExecutionMode {
    return this.current?.mode ?? 'local'
  }

  get isCloudMode(): boolean {
    return this.mode === 'cloud' && typeof this.current?.remoteSessionId === 'string'
  }

  get isCloudWorkspaceMode(): boolean {
    return this.mode === 'cloud-workspace' && typeof this.current?.remoteSessionId === 'string'
  }

  get hostBrowserEnabled(): boolean {
    return this.current?.hostBrowserEnabled === true
  }

  get hostComputerUseEnabled(): boolean {
    return this.current?.hostComputerUseEnabled === true
  }

  async save(next: Omit<HandoffStateRecord, 'localSessionId' | 'updatedAt'> & { updatedAt?: string }): Promise<HandoffStateRecord> {
    const record: HandoffStateRecord = {
      ...next,
      localSessionId: String(this.session.id),
      updatedAt: next.updatedAt ?? new Date().toISOString(),
    }
    appendPluginRecord(this.session, HANDOFF_RECORD_TYPE, record)
    this.current = record
    await this.flush()
    return record
  }

  async updateCursor(lastEventId: string | undefined, clearBootstrap = false): Promise<void> {
    if (!this.current) return
    const nextChanged = (lastEventId !== undefined && lastEventId !== this.current.lastEventId)
      || (clearBootstrap && (this.current.pendingBootstrapPrompt !== undefined || this.current.pendingContextBridge !== undefined))
    if (!nextChanged) return
    const next: HandoffStateRecord = {
      ...this.current,
      ...(lastEventId === undefined ? {} : { lastEventId }),
      updatedAt: new Date().toISOString(),
    }
    if (clearBootstrap) {
      delete next.pendingBootstrapPrompt
      delete next.pendingContextBridge
    }
    appendPluginRecord(this.session, HANDOFF_RECORD_TYPE, next)
    this.current = next
    await this.flush()
  }
}
