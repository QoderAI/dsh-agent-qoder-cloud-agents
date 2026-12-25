import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { z } from 'zod'

const recordType = 'plugin:dsh-agent-qoder-cloud-agents/credits-v1'
const snapshot = z.object({
  totalCredits: z.number().nonnegative(),
  remoteSessionId: z.string().min(1).optional(),
})
const scopedStateSchema = z.object({
  unscoped: z.number().nonnegative(),
  byRemote: z.record(z.string(), z.number().nonnegative()),
})
const stateSchema = z.union([z.number().nonnegative(), scopedStateSchema]).nullable()
const viewSchema = z.number().nonnegative().nullable()

export type CreditsState = z.infer<typeof stateSchema>

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    [recordType]: z.infer<typeof snapshot>
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    qoderCloudAgentsCredits: SessionProjectionSummaryExcluded<number> | null
  }
}

function sumCredits(state: CreditsState): number | null {
  if (state === null) return null
  if (typeof state === 'number') return state
  let sum = state.unscoped
  for (const val of Object.values(state.byRemote)) sum += val
  return Math.round(sum * 1e6) / 1e6
}

/** Keep billing data out of model-visible messages and DSH's token counters. */
export function recordCredits(session: Session, totalCredits: number, remoteSessionId?: string): void {
  appendPluginRecord(session, recordType, {
    totalCredits,
    ...(remoteSessionId === undefined ? {} : { remoteSessionId }),
  })
}

export const creditsProjection = {
  key: 'qoderCloudAgentsCredits',
  stateVersion: 2,
  stateSchema,
  init: (): CreditsState => null,
  apply(state, event): CreditsState {
    // A fork starts its own cloud session. An ordinary resume keeps the last snapshot.
    if (event.type === 'session/end-seed' && event.data.inherited) return null
    const record = pluginRecordOf(event)
    if (record?.type !== recordType) return state
    const parsed = snapshot.safeParse(record.data)
    if (!parsed.success) return state
    const { totalCredits, remoteSessionId } = parsed.data
    if (!remoteSessionId) {
      if (state === null || typeof state === 'number') return totalCredits
      return { unscoped: totalCredits, byRemote: state.byRemote }
    }
    const current = state === null
      ? { unscoped: 0, byRemote: {} }
      : typeof state === 'number'
        ? { unscoped: state, byRemote: {} }
        : state
    return {
      unscoped: current.unscoped,
      byRemote: { ...current.byRemote, [remoteSessionId]: totalCredits },
    }
  },
  wire: { viewSchema, view: sumCredits, summary: false },
} satisfies ProjectionDefinition<'qoderCloudAgentsCredits', CreditsState>
