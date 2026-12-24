import { Buffer } from 'node:buffer'
import type { Context } from '@deepseek-ai/cordis'
import {
  LlmError, fileHandleText, offloadedImageText, requestImageHandleText, resolveImageAttachmentAccess,
  type ContentBlock, type ImageBlock,
} from '@deepseek-ai/dsh-llm'
import type {
  ManagedAgentsImageBlockParam, ManagedAgentsTextBlockParam, ManagedAgentsUserCustomToolResultEventParams,
} from 'qoder-cloud-agents-sdk/managed'
import type { QoderCloudAgentsTransport } from './client.ts'
import type { PendingToolResult } from './tools-bridge.ts'

export type ManagedBlock = ManagedAgentsTextBlockParam | ManagedAgentsImageBlockParam
type ImageRef = ImageBlock['attachment']
const MiB = 1024 * 1024
const MAX_IMAGES = 60
const MAX_BYTES = 32 * MiB
const MAX_INLINE_BASE64 = 10 * MiB
const FILE_THRESHOLD = 2 * MiB

/** Keep DSH's normalized resolution within the managed API's per-side limit. */
export function imageTarget(ref: ImageRef) {
  const scale = Math.min(1, 8000 / Math.max(ref.width, ref.height))
  return {
    width: Math.max(1, Math.round(ref.width * scale)),
    height: Math.max(1, Math.round(ref.height * scale)),
    maxImageBytes: MAX_BYTES,
    imageTargetBytes: 4 * MiB,
  }
}

interface PreparedImage {
  image: ManagedAgentsImageBlockParam
  width: number
  height: number
  bytes: number
}

/** One outbound event batch. Never put encoded bytes or remote file IDs in the session log. */
export class ManagedContent {
  private readonly images = new Map<string, PreparedImage>()
  private count = 0
  private bytes = 0
  private inline = 0

  constructor(
    private readonly ctx: Context | undefined,
    private readonly client: QoderCloudAgentsTransport,
    private readonly signal: AbortSignal,
    private readonly options: { vision: boolean; workspace: boolean; checkPreset?: () => void },
  ) {}

  private checkSize(bytes: number): void {
    if (this.bytes + bytes > MAX_BYTES) {
      throw new LlmError('Qoder accepts at most 32 MiB of images per input. Send fewer images.', 'UNSUPPORTED_CONTENT')
    }
  }

  private imageUploader(bytes: number, encoded: number) {
    const exceedsBudget = this.inline + encoded > MAX_INLINE_BASE64
    if (exceedsBudget && !this.client.uploadImage) {
      throw new LlmError('These images exceed the 10 MiB inline limit. Send fewer images or use a transport with file upload support.', 'UNSUPPORTED_CONTENT')
    }
    if (exceedsBudget || bytes > FILE_THRESHOLD) return this.client.uploadImage?.bind(this.client)
  }

  private async prepareImage(ref: ImageRef): Promise<PreparedImage> {
    const previous = this.images.get(ref.attachmentId)
    if (previous) {
      this.checkSize(previous.bytes)
      const source = previous.image.source
      if (source.type !== 'base64') return previous
      const upload = this.imageUploader(previous.bytes, source.data.length)
      if (!upload) return previous
      // Keep repeated occurrences in order but switch to a shared file when the inline budget fills.
      this.options.checkPreset?.()
      const id = await upload({ data: Buffer.from(source.data, 'base64'), mediaType: source.media_type }, this.signal)
      this.signal.throwIfAborted()
      previous.image = { type: 'image', source: { type: 'file', file_id: id } }
      return previous
    }
    const store = this.ctx?.get('attachments')
    if (!store) throw new LlmError('Image input requires the DSH attachment service.', 'UNSUPPORTED_CONTENT')
    const { data, mediaType, width, height } = await store.readImageRequest(ref, imageTarget(ref), this.signal)
    this.signal.throwIfAborted()
    const bytes = data.byteLength
    this.checkSize(bytes)
    const encoded = Math.ceil(bytes / 3) * 4
    let source: ManagedAgentsImageBlockParam['source']
    const upload = this.imageUploader(bytes, encoded)
    if (upload) {
      this.options.checkPreset?.()
      const id = await upload({ data, mediaType }, this.signal)
      this.signal.throwIfAborted()
      source = { type: 'file', file_id: id }
    } else {
      source = { type: 'base64', data: Buffer.from(data).toString('base64'), media_type: mediaType }
    }
    const result: PreparedImage = { image: { type: 'image', source }, width, height, bytes }
    this.images.set(ref.attachmentId, result)
    return result
  }

  async encode(blocks: readonly ContentBlock[]): Promise<ManagedBlock[]> {
    const out: ManagedBlock[] = []
    for (const block of blocks) {
      this.signal.throwIfAborted()
      if (block.type === 'text') {
        if (block.text.trim()) out.push({ type: 'text', text: block.text })
      } else if (block.type === 'file') {
        const text = this.options.workspace && this.ctx
          ? this.ctx.llm.fileRequestText(block.attachment)
          : fileHandleText(block.attachment, undefined)
        out.push({ type: 'text', text })
      } else if (block.type === 'image') {
        const ref = block.attachment
        const store = this.options.workspace && this.ctx?.get('attachments')
        const access = store ? resolveImageAttachmentAccess(store, path => {
          const fs = this.ctx?.get('fs') as { processPathFromHostPath(path: string): string | undefined } | undefined
          return fs?.processPathFromHostPath(path)
        }, ref) : undefined
        if (block.offloaded) {
          out.push({ type: 'text', text: offloadedImageText(ref, access) })
          continue
        }
        if (!this.options.vision) {
          throw new LlmError('The selected Qoder model does not support image input.', 'UNSUPPORTED_CONTENT')
        }
        if (this.count >= MAX_IMAGES) {
          throw new LlmError('Qoder accepts at most 60 images per input.', 'UNSUPPORTED_CONTENT')
        }
        const prepared = await this.prepareImage(ref)
        this.count++
        this.bytes += prepared.bytes
        if (prepared.image.source.type === 'base64') this.inline += prepared.image.source.data.length
        out.push({ type: 'text', text: requestImageHandleText(ref, prepared, access) }, prepared.image)
      }
    }
    return out
  }

  async toolResults(results: readonly PendingToolResult[]): Promise<ManagedAgentsUserCustomToolResultEventParams[]> {
    const events: ManagedAgentsUserCustomToolResultEventParams[] = []
    for (const result of results) {
      const { content, ...event } = result
      const { count, bytes, inline } = this
      try {
        const encoded = await this.encode(content)
        events.push({ ...event, content: encoded.length ? encoded : [{ type: 'text', text: '(empty)' }] })
      } catch {
        this.signal.throwIfAborted()
        this.options.checkPreset?.()
        // A broken attachment must not strand this or other calls in requires_action.
        this.count = count
        this.bytes = bytes
        this.inline = inline
        events.push({ ...event, is_error: true, content: [
          { type: 'text', text: 'Cannot send this tool result attachment. Check image availability, model support and size limits.' },
        ] })
      }
    }
    return events
  }
}
