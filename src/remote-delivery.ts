import { randomUUID } from 'node:crypto'
import type { Session } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { z } from 'zod'
import type { QoderCloudAgentsTransport } from './client.ts'
import type { PendingToolResult } from './tools-bridge.ts'

const recordType = 'plugin:dsh-agent-qoder-cloud-agents/delivery-v1'
const recordSchema = z.object({
  local: z.string(),
  remote: z.string(),
  batch: z.object({
    key: z.string(), calls: z.array(z.string()), acknowledged: z.boolean(),
    webOnly: z.boolean().optional(), // Older journals did not record the tool policy.
    stopAfterDelivery: z.boolean().optional(),
  }).optional(),
})
type DeliveryRecord = z.infer<typeof recordSchema>
declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:dsh-agent-qoder-cloud-agents/delivery-v1': DeliveryRecord
  }
}

/** The native tool/result log owns result bodies. Only persist IDs in the delivery journal. */
export class RemoteDelivery {
  private pending?: NonNullable<DeliveryRecord['batch']>
  private reconcile = false
  binding?: string
  readonly confirmed = new Set<string>()

  constructor(private readonly session: Session, private readonly flush: () => Promise<void>) {
    for (const event of session.snapshotEvents()) {
      const record = pluginRecordOf(event)
      if (record?.type !== recordType) continue
      const data = recordSchema.parse(record.data)
      if (data.local !== String(session.id)) continue
      if (this.binding !== data.remote) this.confirmed.clear()
      this.binding = data.remote
      this.pending = data.batch?.acknowledged ? undefined : data.batch
      if (data.batch?.acknowledged) for (const id of data.batch.calls) this.confirmed.add(id)
    }
  }

  get pendingKey(): string | undefined { return this.pending?.key }
  get stopping(): boolean { return this.pending?.stopAfterDelivery === true }

  assertCompatible(cloud: boolean, webOnly: boolean): void {
    if (!this.pending) return
    if (!cloud || (this.pending.webOnly !== undefined && this.pending.webOnly !== webOnly)) {
      throw new Error('Pending Qoder tool results require the original Qoder preset.')
    }
  }

  private async write(remote: string, batch?: DeliveryRecord['batch']): Promise<void> {
    appendPluginRecord(this.session, recordType, { local: String(this.session.id), remote, ...(batch && { batch }) })
    await this.flush()
  }

  async bind(remote: string): Promise<void> {
    await this.write(remote)
    this.binding = remote
  }

  async start(remote: string, ids: readonly string[], webOnly: boolean): Promise<void> {
    if (this.pending || !ids.length || ids.some(id => this.confirmed.has(id))) {
      throw new Error('Refusing to execute a duplicate or untracked tool batch')
    }
    this.pending = { key: randomUUID(), calls: [...ids], acknowledged: false, webOnly }
    this.binding = remote
    await this.write(remote, this.pending)
  }

  /** Persist the local tool's decision before sending its final results. */
  async conclude(): Promise<void> {
    if (!this.pending || !this.binding) throw new Error('Cannot conclude an untracked tool batch.')
    this.pending = { ...this.pending, stopAfterDelivery: true }
    await this.write(this.binding, this.pending)
  }

  recover(remote: string | undefined): PendingToolResult[] {
    if (!this.pending) return []
    if (!remote || this.binding !== remote) throw new Error('Refusing to transfer tool results between sessions')
    this.reconcile = true
    const results = new Map<string, PendingToolResult>()
    for (const event of this.session.snapshotEvents()) {
      if (event.type !== 'tool/result') continue
      const msg = event.data.message
      if (!this.pending.calls.includes(msg.toolCallId)) continue
      results.set(msg.toolCallId, {
        type: 'user.custom_tool_result', custom_tool_use_id: msg.toolCallId,
        is_error: msg.isError, content: msg.content,
      })
    }
    return this.pending.calls.map(id => results.get(id) ?? {
      type: 'user.custom_tool_result', custom_tool_use_id: id, is_error: true,
      content: [{ type: 'text', text: 'Unknown local outcome after interruption. Verify the state before any retry.' }],
    })
  }

  /** Only reconcile after a restart or a failed send, never in the common execution path. */
  async findReceipt(client: QoderCloudAgentsTransport, remote: string, cursor: string | undefined, signal: AbortSignal) {
    const check = this.reconcile
    this.reconcile = true
    if (!check || !this.pending) return
    if (!client.listSessionEvents) {
      if (this.stopping) throw new Error('Cannot verify the final tool receipt. Resume with a transport that supports event history.')
      return
    }
    const missing = new Set(this.pending.calls)
    let receipt: string | undefined
    for await (const event of client.listSessionEvents(remote, cursor, signal, ['user.custom_tool_result'])) {
      if (event.type === 'user.custom_tool_result' && missing.delete(event.custom_tool_use_id)) receipt = event.id
    }
    if (receipt && missing.size) throw new Error('Partial remote tool receipt. Reconcile the session before retrying.')
    return receipt
  }

  async acknowledge(): Promise<void> {
    if (!this.pending || !this.binding) return
    await this.write(this.binding, { ...this.pending, acknowledged: true })
    for (const id of this.pending.calls) this.confirmed.add(id)
    this.pending = undefined
    this.reconcile = false
  }
}
