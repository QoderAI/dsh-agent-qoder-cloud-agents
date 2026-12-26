/**
 * Slash command `/handoff` (`cloud`, `local`, `sync`, `status`) enabling
 * one-command Local <-> Cloud Handoff in Web, Desktop, and CLI surfaces.
 *
 * @module dsh-agent-qoder-cloud-agents/handoff-command
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { QoderCloudAgent } from './agent.ts'

export interface StructuralCommandInvocation {
  readonly commandId: string
  readonly agent: Agent
  readonly rawInput: string
  readonly signal: AbortSignal
}

export type StructuralCommandResult =
  | { readonly kind: 'success'; readonly text?: string }
  | { readonly kind: 'error'; readonly text: string }

export interface StructuralCommandDefinition {
  readonly definitionId?: string
  readonly name: string
  readonly description: string
  readonly input?: {
    readonly hint: string
    readonly attachments?: boolean
  }
  readonly handler: (invocation: StructuralCommandInvocation) => Promise<StructuralCommandResult> | StructuralCommandResult
}

export interface StructuralCommandRegistry {
  register(definition: StructuralCommandDefinition): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    commands?: StructuralCommandRegistry
  }
}

const USAGE_TEXT = [
  '用法：',
  '  /handoff cloud [可选：交接给云端继续执行的任务] — 打包本机工作区（含未提交改动）转交云端沙箱继续跑（合盖不中断）',
  '  /handoff sync                                 — 拉取电脑合盖/离线期间云端沙箱产生的最新对话与工具进度',
  '  /handoff local [可选：切回本机后继续执行的指令] — 将云端沙箱修改的文件三方合并拉回本机并恢复本机执行',
  '  /handoff status                               — 查看当前会话的端云执行位置与远端 Session 绑定信息',
].join('\n')

function isQoderCloudAgent(agent: Agent): agent is QoderCloudAgent {
  return typeof (agent as Partial<QoderCloudAgent>).handoffToCloud === 'function'
    && typeof (agent as Partial<QoderCloudAgent>).handoffToLocal === 'function'
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

function parseSubcommand(rawInput: string): { sub: string; rest: string } {
  const trimmed = rawInput.trim()
  if (!trimmed) return { sub: 'status', rest: '' }
  const firstSpace = trimmed.search(/\s/u)
  if (firstSpace === -1) return { sub: trimmed.toLowerCase(), rest: '' }
  return {
    sub: trimmed.slice(0, firstSpace).toLowerCase(),
    rest: trimmed.slice(firstSpace).trim(),
  }
}

async function runWithLinkedAbort<T>(
  agent: QoderCloudAgent,
  callerSignal: AbortSignal,
  job: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  return agent.runMaintenance(maintenanceSignal => {
    const combined = AbortSignal.any([maintenanceSignal, callerSignal])
    return job(combined)
  })
}

export async function executeHandoffCommand(
  invocation: StructuralCommandInvocation,
): Promise<StructuralCommandResult> {
  const { agent, rawInput, signal } = invocation
  if (!isQoderCloudAgent(agent)) {
    return { kind: 'error', text: '当前会话未由 Qoder Cloud Agents 内核驱动托管，不支持 /handoff。' }
  }

  const { sub, rest } = parseSubcommand(rawInput)

  if (sub === 'help' || sub === '--help' || sub === '-h') {
    return { kind: 'success', text: USAGE_TEXT }
  }

  if (sub === 'status') {
    const state = agent.handoffState
    const mode = agent.executionMode
    if (mode === 'cloud-workspace') {
      return {
        kind: 'success',
        text: [
          `当前执行模式：☁️ Qoder 云同步工作区（Agentic Storage 持久化 + 本机双向增量同步）`,
          `云端挂载目录：${state?.cloudWorkspaceDir ?? '/mnt/buckets/workspace'}（存储池：${state?.storageId ?? '自动分配'} · 前缀：${state?.storagePrefix ?? 'workspaces/*'}）`,
          ...(state?.remoteSessionId ? [`云端会话 ID：${state.remoteSessionId}（环境：${state.cloudEnvironmentId ?? 'cloud'}）`] : []),
          `同步基线：${state?.fileCount ?? 0} 个文件 · epoch #${state?.syncEpoch ?? 0}${state?.conflictCount ? ` · ⚠️ 冲突 ${state.conflictCount} 个` : ''}`,
          `操作提示：输入 /workspace sync 立即免唤醒沙箱同步双端文件，或输入 /workspace status 查看多会话写锁队列。`,
        ].join('\n'),
      }
    }
    if (mode === 'cloud' && state?.remoteSessionId) {
      return {
        kind: 'success',
        text: [
          `当前执行模式：☁️ 云端沙箱托管（合盖不中断）`,
          `云端会话 ID：${state.remoteSessionId}`,
          `云端环境 ID：${state.cloudEnvironmentId ?? 'cloud'}`,
          `云端工作区：${state.cloudWorkspaceDir ?? '/tmp/qoder-workspace'}（快照文件数：${state.fileCount ?? 0}）`,
          `操作提示：输入 /handoff sync 追平离线进度，或输入 /handoff local 将云端文件改动拉回本机。`,
        ].join('\n'),
      }
    }
    return {
      kind: 'success',
      text: [
        `当前执行模式：💻 本机工作区直接执行（self_hosted · 0 ms 冷启动）`,
        ...(agent.currentRemoteSessionId ? [`当前远端推理会话：${agent.currentRemoteSessionId}`] : []),
        `操作提示：合盖外出前可点击底栏「☁️ 转云端继续」或输入 /handoff cloud [任务]，将含未提交改动的本机代码转至云端沙箱继续执行。`,
      ].join('\n'),
    }
  }

  if (agent.status !== 'idle') {
    return {
      kind: 'error',
      text: '当前会话正在执行回合中，请等待当前步骤结束或先点击「停止」后再执行端云切换。',
    }
  }

  try {
    if (sub === 'cloud' || sub === 'to-cloud' || sub === 'up') {
      const outcome = await runWithLinkedAbort(agent, signal, s => agent.handoffToCloud(s))
      const followupText = rest.length > 0
        ? rest
        : outcome.alreadyInCloud
          ? ''
          : '请先初始化云端工作区快照并确认文件数量就绪；如果之前的对话中有尚未完成的任务，请直接在云端沙箱中继续完成，否则简短汇报就绪即可。'

      if (followupText.length > 0) {
        agent.followup(createUserMessage({
          content: [{ type: 'text', text: followupText }],
          source: { kind: 'user' },
        }))
      }

      if (outcome.alreadyInCloud) {
        return {
          kind: 'success',
          text: rest.length > 0
            ? `当前已在云端沙箱（${outcome.remoteSessionId}）中，已向云端投递新任务。`
            : `当前会话已处于云端沙箱托管模式（${outcome.remoteSessionId}）。直接发消息即可在云端执行，或用 /handoff local 拉回本地。`,
        }
      }

      const skippedNote = outcome.skippedLargeFiles.length > 0
        ? `\n（已自动跳过 ${outcome.skippedLargeFiles.length} 个大体积媒体/二进制静态资源以加速同步，回拉时本机原文件完整保留）`
        : ''

      return {
        kind: 'success',
        text: [
          `☁️ 已切换至云端沙箱托管（会话 ${outcome.remoteSessionId} · 环境 ${outcome.cloudEnvironmentId}）`,
          `已打包上传本机工作区：${outcome.fileCount} 个文件（${formatBytes(outcome.totalRawBytes)}，含未提交改动）→ ${outcome.cloudWorkspaceDir}${skippedNote}`,
          `现在合上电脑盖子不会中断云端执行；开盖后点击「💻 拉回本地」或输入 /handoff local 即可同步改动回本机。`,
        ].join('\n'),
      }
    }

    if (sub === 'sync' || sub === 'pull-events') {
      if (agent.executionMode === 'cloud-workspace' || agent.model.preset === 'qoder-cloud-workspace') {
        const outcome = await runWithLinkedAbort(agent, signal, s => agent.syncCloudWorkspace('bidirectional', s))
        const { sync, progress } = outcome
        return {
          kind: 'success',
          text:
            `🔄 云同步工作区已对齐（上传 ${sync.uploaded.length} 个、下载 ${sync.downloaded.length} 个、云删 ${sync.deletedRemote.length} 个、本删 ${sync.deletedLocal.length} 个 · 共 ${sync.totalTrackedFiles} 个文件 · epoch #${sync.epoch}）` +
            (progress && (progress.newMessagesCount > 0 || progress.newToolCallsCount > 0)
              ? `\n同时追平离线对话：${progress.newMessagesCount} 条回复、${progress.newToolCallsCount} 次工具执行。`
              : ''),
        }
      }
      const synced = await runWithLinkedAbort(agent, signal, s => agent.syncCloudProgress(s))
      return {
        kind: 'success',
        text: synced.newMessagesCount > 0 || synced.newToolCallsCount > 0
          ? `🔄 已同步云端会话 ${synced.remoteSessionId}（状态：${synced.remoteStatus}）：追平 ${synced.newMessagesCount} 条回复、${synced.newToolCallsCount} 次工具执行。`
          : `🔄 云端会话 ${synced.remoteSessionId} 当前状态为「${synced.remoteStatus}」，本地已是最新进度。`,
      }
    }

    if (sub === 'local' || sub === 'to-local' || sub === 'down' || sub === 'back') {
      const outcome = await runWithLinkedAbort(agent, signal, s => agent.handoffToLocal(s))
      if (rest.length > 0) {
        agent.followup(createUserMessage({
          content: [{ type: 'text', text: rest }],
          source: { kind: 'user' },
        }))
      }
      const delta = outcome.deltaApplied
      const fileReport = delta === null
        ? '云端未产生新的文件变更，本机工作区保持原状。'
        : [
            `已同步文件变更回本机：新增 ${delta.added.length} 个、修改 ${delta.modified.length} 个、删除 ${delta.deleted.length} 个`,
            ...(delta.added.length + delta.modified.length + delta.deleted.length > 0
              ? [`变更清单：${[...delta.added.map(p => `+${p}`), ...delta.modified.map(p => `~${p}`), ...delta.deleted.map(p => `-${p}`)].slice(0, 12).join(', ')}`]
              : []),
            ...(delta.conflicts.length > 0
              ? [`⚠️ 检测到 ${delta.conflicts.length} 个双端并发修改冲突（已保留你的本机文件，云端版本另存为 *.qoder-cloud）：${delta.conflicts.join(', ')}`]
              : []),
          ].join('\n')

      return {
        kind: 'success',
        text: [
          `💻 已从云端沙箱（${outcome.previousCloudSessionId}）切回本机工作区执行！`,
          fileReport,
        ].join('\n'),
      }
    }

    return {
      kind: 'error',
      text: `未知的 /handoff 子命令 "${sub}"。\n${USAGE_TEXT}`,
    }
  } catch (error: unknown) {
    if (signal.aborted) {
      return { kind: 'error', text: '端云切换操作已取消。' }
    }
    const msg = error instanceof Error ? error.message : String(error)
    return { kind: 'error', text: `端云切换失败：${msg}` }
  }
}

export function registerHandoffCommand(ctx: Context): void {
  const registry = ctx.commands
  if (!registry) return
  const active = new Set<Promise<StructuralCommandResult>>()
  const handler = (invocation: StructuralCommandInvocation): Promise<StructuralCommandResult> => {
    const op = executeHandoffCommand(invocation)
    active.add(op)
    const retire = (): void => { active.delete(op) }
    void op.then(retire, retire)
    return op
  }

  ctx.effect(function* () {
    yield async () => { await Promise.allSettled(active) }
    yield registry.register({
      name: 'handoff',
      description: '端云协同接力：在本机工作区执行与 Qoder 云端沙箱托管之间无缝切换（cloud / local / sync / status）',
      input: {
        hint: 'cloud [任务] | local [任务] | sync | status',
      },
      handler,
    })
  }, 'qoderCloudAgentLoop.handoffCommand()')
}
