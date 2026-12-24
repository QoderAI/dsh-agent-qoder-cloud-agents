import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageBlock } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { QoderCloudAgentsTransport } from '../src/client.ts'
import { QODER_CLOUD_AGENTS_PROVIDER } from '../src/constants.ts'
import { imageTarget, ManagedContent } from '../src/managed-content.ts'
import { inspectRemoteSessionLineage } from '../src/runtime-context.ts'

const image: ImageBlock = {
  type: 'image',
  attachment: {
    attachmentId: 'sha256:test' as ImageBlock['attachment']['attachmentId'],
    mediaType: 'image/png', name: 'test.png', bytes: 42, width: 8192, height: 128,
  },
}

function batch(size: number, vision = true, uploads = true) {
  const controller = new AbortController()
  const uploadImage = vi.fn(async () => 'file_ready')
  const readImageRequest = vi.fn(async () => ({
    data: Buffer.alloc(size), mediaType: 'image/webp', width: 8000, height: 125,
  }))
  const ctx = { get: () => ({ readImageRequest }) } as unknown as Context
  const transport = { uploadImage } as unknown as QoderCloudAgentsTransport
  if (!uploads) delete transport.uploadImage
  const content = new ManagedContent(ctx, transport, controller.signal, { vision, workspace: false })
  return { content, uploadImage, readImageRequest, controller }
}

describe('managed input preparation', () => {
  it('uses the verified request version and uploads a large image just once', async () => {
    const { content, readImageRequest, uploadImage, controller } = batch(3 * 1024 * 1024)
    const blocks = await content.encode([image, image])
    expect(readImageRequest).toHaveBeenCalledTimes(1)
    expect(readImageRequest).toHaveBeenCalledWith(image.attachment, imageTarget(image.attachment), controller.signal)
    expect(imageTarget(image.attachment)).toMatchObject({ width: 8000, height: 125 })
    expect(uploadImage).toHaveBeenCalledTimes(1)
    expect(uploadImage).toHaveBeenCalledWith(expect.objectContaining({ mediaType: 'image/webp' }), controller.signal)
    const file = { type: 'image', source: { type: 'file', file_id: 'file_ready' } }
    expect(blocks.filter(b => b.type === 'image')).toEqual([file, file])
  })

  it('honors the projected MIME type and counts repeated inline occurrences', async () => {
    const { content, readImageRequest, uploadImage } = batch(2 * 1024 * 1024)
    const blocks = await content.encode([image, image, image, image, image])
    const sources = blocks.flatMap(b => b.type === 'image' ? [b.source] : [])
    expect(sources.map(s => s.type)).toEqual(['base64', 'base64', 'base64', 'file', 'file'])
    expect(sources[0]).toMatchObject({ media_type: 'image/webp' })
    expect(readImageRequest).toHaveBeenCalledTimes(1)
    expect(uploadImage).toHaveBeenCalledTimes(1)
  })

  it.each(['new', 'repeated'])('enforces the aggregate inline budget for a %s image without uploads', async kind => {
    // Each occurrence encodes to exactly 5 MiB.
    const { content } = batch(5 * 1024 * 1024 * 3 / 4, true, false)
    const blocks = await content.encode([image, image])
    expect(blocks.filter(b => b.type === 'image')).toHaveLength(2)
    const next = kind === 'repeated' ? image : {
      ...image,
      attachment: { ...image.attachment, attachmentId: 'sha256:other' as ImageBlock['attachment']['attachmentId'] },
    }
    await expect(content.encode([next])).rejects.toThrow(/upload support/)
  })

  it('refuses excessive counts and bytes even when the same reference is repeated', async () => {
    await expect(batch(4).content.encode(Array(61).fill(image))).rejects.toThrow(/60 images/)
    await expect(batch(4 * 1024 * 1024).content.encode(Array(9).fill(image))).rejects.toThrow(/32 MiB/)
  })

  it('does not load offloaded images or send bytes to a text-only model', async () => {
    const { content, readImageRequest } = batch(1, false)
    expect(await content.encode([{ ...image, offloaded: true }])).toMatchObject([{ type: 'text' }])
    await expect(content.encode([image])).rejects.toThrow(/does not support image/)
    expect(readImageRequest).not.toHaveBeenCalled()
  })

  it('settles missing tool images as errors, preserves sibling results and respects cancellation', async () => {
    const { content, readImageRequest, controller } = batch(1)
    readImageRequest.mockRejectedValueOnce(new Error('private detail'))
    const call = { type: 'user.custom_tool_result', custom_tool_use_id: 'a', content: [image], is_error: false } as const
    const result = await content.toolResults([call, { ...call, custom_tool_use_id: 'b' }])
    expect(result.map(event => event.is_error)).toEqual([true, false])
    expect(JSON.stringify(result)).not.toContain('private detail')
    controller.abort(new Error('Stopped'))
    await expect(content.toolResults([call])).rejects.toThrow('Stopped')
  })

  it('keeps the image in its verified fork position and skips bound, native and mixed histories', async () => {
    const child = { id: 'child', inheritedEventCount: 2 } as unknown as Session
    const input = { role: 'user', content: [image, { type: 'text', text: 'Caption this' }] } as const
    const assistant = {
      role: 'assistant', content: [{ type: 'text', text: 'Done' }],
      source: { provider: QODER_CLOUD_AGENTS_PROVIDER, replayState: {
        response: { remoteSessionId: 'cloud', dshSessionId: 'parent' },
      } },
    }
    const native = { ...assistant, source: { provider: 'native' } }
    const lineage = (messages: unknown[]) =>
      inspectRemoteSessionLineage(child, messages as Parameters<typeof inspectRemoteSessionLineage>[1])
    expect(lineage([input, assistant]).inheritedContent).toMatchObject([
      { type: 'text', text: expect.stringContaining('[USER]') }, image,
      { type: 'text', text: expect.stringContaining('Caption this') },
    ])
    expect(lineage([input, native]).inheritedContent).toBeUndefined()
    expect(lineage([input, assistant, native]).inheritedContent).toBeUndefined()
    assistant.source.replayState.response.dshSessionId = 'child'
    expect(lineage([input, assistant]).inheritedContent).toBeUndefined()
  })
})
