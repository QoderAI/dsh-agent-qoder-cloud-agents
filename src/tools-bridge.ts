/**
 * Bridge between DeepSeek Harness `ctx.tools` (`ToolSchema` / `ToolCallResult`)
 * and Qoder Cloud Agents client-side Custom Tools (`type: "custom"` / `user.custom_tool_result`).
 *
 * @module dsh-agent-qoder-cloud-agents/tools-bridge
 */

import { createHash } from 'node:crypto'
import type { ContentBlock, ToolSchema, UserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolCallResult } from '@deepseek-ai/dsh-tools'
import type { ManagedBlock, ManagedContent } from './managed-content.ts'
import type {
  ManagedAgentsCustomToolParams,
  ManagedAgentsEventParamsUnion,
  ManagedAgentsTextBlockParam,
  ManagedAgentsUserCustomToolResultEventParams,
} from 'qoder-cloud-agents-sdk/managed'

/** Normalize a JSON Schema object into the object-rooted schema Qoder Cloud Agents expects. */
export function normalizeCustomToolInputSchema(
  parameters: Readonly<Record<string, unknown>> | undefined,
): ManagedAgentsCustomToolParams['input_schema'] {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
    return { type: 'object', properties: {} }
  }
  const clone: Record<string, unknown> = structuredClone(parameters)
  delete clone.$schema
  if (clone.type !== 'object') {
    clone.type = 'object'
  }
  if (!clone.properties || typeof clone.properties !== 'object' || Array.isArray(clone.properties)) {
    clone.properties = {}
  }
  return clone as ManagedAgentsCustomToolParams['input_schema']
}

const SERVER_RESERVED_BUILTIN_NAMES: ReadonlySet<string> = new Set([
  'advisor',
  'bash',
  'edit',
  'glob',
  'grep',
  'read',
  'write',
  'webfetch',
  'web_fetch',
  'websearch',
  'web_search',
  'imagegen',
  'image_gen',
  'imagesearch',
  'image_search',
  'videogen',
  'video_gen',
  'deliverartifacts',
  'deliver_artifacts',
])

const LOCAL_WIRE_TOOL_PREFIX = 'local__'
// A full replacement can contain 128 entries, including the disabled built-in toolset.
const MAX_CUSTOM_TOOLS = 127

/**
 * Map a local `dsh` tool name onto a Qoder Cloud Agents custom-tool wire name.
 * Server validation reserves built-in sandbox names (case-insensitively) and the
 * `mcp__` prefix even when `agent_toolset_20260401` is disabled; prefixing only
 * colliding names lets `dsh-tool-bash` (`bash`), `dsh-tool-fs` (`read`/`edit`/`write`),
 * and local `dsh-mcp-manager` (`mcp__*`) pass server validation while keeping names
 * like `exit_plan_mode` verbatim.
 */
export function encodeWireToolName(localName: string): string {
  const lower = localName.toLowerCase()
  if (
    SERVER_RESERVED_BUILTIN_NAMES.has(lower) ||
    lower.startsWith('mcp__') ||
    localName.startsWith(LOCAL_WIRE_TOOL_PREFIX)
  ) {
    return `${LOCAL_WIRE_TOOL_PREFIX}${localName}`
  }
  return localName
}

/** Restore the original `dsh` local tool name from a wire custom-tool name. */
export function decodeWireToolName(wireName: string): string {
  if (wireName.startsWith(LOCAL_WIRE_TOOL_PREFIX)) {
    return wireName.slice(LOCAL_WIRE_TOOL_PREFIX.length)
  }
  return wireName
}

/** Refuse ambiguous or incomplete declarations before replacing a live tool list. */
export function validateCustomTools(tools: readonly ManagedAgentsCustomToolParams[]): void {
  if (tools.length > MAX_CUSTOM_TOOLS) {
    throw new RangeError(`Qoder Cloud Agents accepts at most ${MAX_CUSTOM_TOOLS} custom tools. Disable unused tools or MCP servers.`)
  }
  const names = new Set<string>()
  for (const tool of tools) {
    const key = tool.name.toLowerCase()
    if (!key.trim() || SERVER_RESERVED_BUILTIN_NAMES.has(key) || key.startsWith('mcp__')) {
      throw new Error(`Invalid Qoder Cloud Agents custom tool name "${tool.name}"`)
    }
    if (names.has(key)) throw new Error(`Duplicate Qoder Cloud Agents custom tool name "${tool.name}"`)
    if (tool.type !== 'custom' || tool.input_schema?.type !== 'object') {
      throw new Error(`Custom tool "${tool.name}" requires an object input schema`)
    }
    names.add(key)
  }
}

/** Convert active `dsh` tool declarations into Qoder Cloud Agents `custom` tool definitions. */
export function toCustomTools(schemas: readonly ToolSchema[]): ManagedAgentsCustomToolParams[] {
  const tools = schemas.map<ManagedAgentsCustomToolParams>(schema => ({
    type: 'custom',
    name: encodeWireToolName(schema.name),
    description: schema.description || `Execute local tool ${schema.name}`,
    input_schema: normalizeCustomToolInputSchema(schema.parameters),
  }))
  validateCustomTools(tools)
  return tools
}

/** Deterministic SHA-256 fingerprint for change detection before calling `POST /sessions/{id}`. */
export function fingerprintSessionAgentState(input: {
  readonly model: string
  readonly reasoningEffort?: string
  readonly systemPrompt: string
  readonly customTools: readonly ManagedAgentsCustomToolParams[]
  readonly webOnly?: boolean
}): string {
  const canonical = JSON.stringify({
    model: input.model,
    effort: input.reasoningEffort ?? null,
    system: input.systemPrompt,
    ...(input.webOnly ? { webOnly: true } : {}),
    tools: input.customTools.map(tool => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.input_schema,
    })),
  })
  return createHash('sha256').update(canonical).digest('hex')
}

/** Extract model-visible text blocks from `dsh` content blocks. */
export function contentBlocksToManagedTextBlocks(blocks: readonly ContentBlock[]): ManagedAgentsTextBlockParam[] {
  const out: ManagedAgentsTextBlockParam[] = []
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text.length > 0) out.push({ type: 'text', text: block.text })
    } else if (block.type === 'image') {
      const label = block.attachment.name ?? String(block.attachment.attachmentId)
      out.push({ type: 'text', text: `[Local image attachment: ${label}]` })
    } else if (block.type === 'file') {
      const label = block.attachment.name ?? String(block.attachment.attachmentId)
      out.push({ type: 'text', text: `[Local file attachment: ${label}]` })
    }
  }
  if (out.length === 0) {
    out.push({ type: 'text', text: '(empty)' })
  }
  return out
}

/** Convert one settled `dsh` tool execution result into a `user.custom_tool_result` wire event. */
export function toCustomToolResultEvent(settled: ToolCallResult): ManagedAgentsUserCustomToolResultEventParams {
  return textToolResult(pendingResult(settled))
}

/** Retain attachment references until receipt reconciliation and transport selection. */
export type PendingToolResult = Omit<ManagedAgentsUserCustomToolResultEventParams, 'content'> & {
  content: readonly ContentBlock[]
}

function textToolResult(result: PendingToolResult): ManagedAgentsUserCustomToolResultEventParams {
  return { ...result, content: contentBlocksToManagedTextBlocks(result.content) }
}

function pendingResult(settled: ToolCallResult): PendingToolResult {
  const { callId, result } = settled
  return {
    type: 'user.custom_tool_result',
    custom_tool_use_id: String(callId),
    content: result.content,
    is_error: result.isError,
  }
}

/**
 * Build the complete batch of `user.custom_tool_result` events for every pending
 * `agent.custom_tool_use` event ID, synthesizing a structured error result if any
 * pending call was skipped or its plugin was hot-unloaded mid-flight so the cloud
 * session never deadlocks in `requires_action`.
 */
export function buildCustomToolResultEvents(
  expectedEventIds: readonly string[],
  settledResults: readonly ToolCallResult[],
): ManagedAgentsUserCustomToolResultEventParams[] {
  return pendingToolResults(expectedEventIds, settledResults).map(textToolResult)
}

export function pendingToolResults(
  expectedEventIds: readonly string[],
  settledResults: readonly ToolCallResult[],
): PendingToolResult[] {
  const byId = new Map<string, ToolCallResult>()
  for (const item of settledResults) {
    byId.set(String(item.callId), item)
  }
  const events: PendingToolResult[] = []
  const seen = new Set<string>()
  for (const expectedId of expectedEventIds) {
    seen.add(expectedId)
    const settled = byId.get(expectedId)
    if (settled !== undefined) {
      events.push(pendingResult(settled))
    } else {
      events.push({
        type: 'user.custom_tool_result',
        custom_tool_use_id: expectedId,
        content: [{
          type: 'text',
          text: `Tool execution for "${expectedId}" did not complete locally (tool unavailable or cancelled).`,
        }],
        is_error: true,
      })
    }
  }
  for (const item of settledResults) {
    const id = String(item.callId)
    if (!seen.has(id)) {
      events.push(pendingResult(item))
    }
  }
  return events
}

/** Partition before resolving attachments so runtime reminders remain strictly text-only. */
function partitionMessages(messages: readonly UserMessage[]) {
  const blocks: ContentBlock[] = []
  const systemReminders: string[] = []

  for (const message of messages) {
    if (message.source.kind === 'runtime-context') {
      for (const block of message.content) {
        if (block.type === 'text' && block.text.trim().length > 0) {
          systemReminders.push(block.text)
        }
      }
      continue
    }
    blocks.push(...message.content)
  }
  return { blocks, systemReminders }
}

/** Synchronous compatibility path for callers without an attachment service. */
export function userMessagesToManagedEvents(messages: readonly UserMessage[]): ManagedAgentsEventParamsUnion[] {
  const { blocks, systemReminders } = partitionMessages(messages)
  return userEvents(contentBlocksToManagedTextBlocks(blocks).filter(block => block.text !== '(empty)'), systemReminders)
}

export async function prepareUserEvents(
  messages: readonly UserMessage[],
  content: ManagedContent,
  prefix: readonly ContentBlock[] = [],
): Promise<ManagedAgentsEventParamsUnion[]> {
  const { blocks, systemReminders } = partitionMessages(messages)
  return userEvents(await content.encode([...prefix, ...blocks]), systemReminders)
}

function userEvents(userBlocks: ManagedBlock[], systemReminders: string[]): ManagedAgentsEventParamsUnion[] {
  const events: ManagedAgentsEventParamsUnion[] = []
  if (userBlocks.length > 0) {
    events.push({
      type: 'user.message',
      content: userBlocks,
    })
  } else if (systemReminders.length > 0) {
    events.push({
      type: 'user.message',
      content: [{ type: 'text', text: systemReminders.join('\n\n') }],
    })
    return events
  }

  if (events.length > 0 && systemReminders.length > 0) {
    events.push({
      type: 'system.message',
      content: [{ type: 'text', text: systemReminders.join('\n\n') }],
    })
  }
  return events
}
