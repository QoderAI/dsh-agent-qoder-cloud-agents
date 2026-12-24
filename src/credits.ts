import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { z } from 'zod'

const recordType = 'plugin:dsh-agent-qoder-cloud-agents/credits-v1'
const snapshot = z.object({ totalCredits: z.number().nonnegative() })
const total = snapshot.shape.totalCredits.nullable()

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

/** Keep billing data out of model-visible messages and DSH's token counters. */
export function recordCredits(session: Session, totalCredits: number): void {
  appendPluginRecord(session, recordType, { totalCredits })
}

export const creditsProjection = {
  key: 'qoderCloudAgentsCredits',
  stateVersion: 1,
  stateSchema: total,
  init: () => null,
  apply(state, event) {
    // A fork starts its own cloud session. An ordinary resume keeps the last snapshot.
    if (event.type === 'session/end-seed' && event.data.inherited) return null
    const record = pluginRecordOf(event)
    if (record?.type !== recordType) return state
    return snapshot.safeParse(record.data).data?.totalCredits ?? state
  },
  wire: { viewSchema: total, view: state => state, summary: false },
} satisfies ProjectionDefinition<'qoderCloudAgentsCredits', number | null>
