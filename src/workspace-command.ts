/**
 * Slash command `/workspace` (`sync`, `push`, `pull`, `status`, `help`) for Stage 3
 * Cloud-Primary Synchronized Workspaces (`1 User : M Workspaces : N Sessions`).
 *
 * @module dsh-agent-qoder-cloud-agents/workspace-command
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { QoderCloudAgent } from './agent.ts'
import type { SyncDirection } from './cloud-workspace-sync.ts'
import type {
  StructuralCommandInvocation,
  StructuralCommandResult,
} from './handoff-command.ts'

const WORKSPACE_USAGE_TEXT = [
  '用法：',
  '  /workspace sync    — 免唤醒沙箱双向增量同步本机目录 ⇄ 云端 Agentic Storage（/mnt/buckets/workspace），并追平离线对话进度',
  '  /workspace push    — 仅将本机新增/修改/删除文件增量上传至云端工作区',
  '  /workspace pull    — 仅将云端工作区新增/修改/删除文件增量拉回本机（冲突自动另存为 *.qoder-cloud-conflict）',
  '  /workspace status  — 查看当前工作区键、Agentic Storage 空间与前缀、同步文件数、epoch 与多会话写锁状态',
].join('\n')

function isWorkspaceCapableAgent(agent: Agent): agent is QoderCloudAgent {
  return typeof (agent as Partial<QoderCloudAgent>).syncCloudWorkspace === 'function'
    && typeof (agent as Partial<QoderCloudAgent>).getCloudWorkspaceStatus === 'function'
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

export async function executeWorkspaceCommand(
  invocation: StructuralCommandInvocation,
): Promise<StructuralCommandResult> {
  const { agent, rawInput, signal } = invocation
  if (!isWorkspaceCapableAgent(agent)) {
    return { kind: 'error', text: '当前会话未由 Qoder Cloud Agents 内核驱动托管，不支持 /workspace。' }
  }

  const { sub } = parseSubcommand(rawInput)
  if (sub === 'help' || sub === '--help' || sub === '-h') {
    return { kind: 'success', text: WORKSPACE_USAGE_TEXT }
  }

  if (sub === 'status') {
    const info = agent.getCloudWorkspaceStatus()
    const lines = [
      `当前预设：${info.preset === 'qoder-cloud-workspace' ? '☁️ Qoder 云同步工作区 (qoder-cloud-workspace)' : info.preset ?? 'default'}`,
      `工作区标识：${info.identity.workspaceKey}${info.identity.canonicalCwd ? `（本机目录：${info.identity.canonicalCwd}）` : '（纯云端工作区）'}`,
      `云端挂载路径：${info.identity.mountDir} ← Agentic Storage 前缀 ${info.identity.storagePrefix}`,
      ...(info.storageId ? [`托管存储池 ID：${info.storageId}`] : []),
      ...(info.cloudEnvironmentId ? [`工作区云环境 ID：${info.cloudEnvironmentId}`] : []),
      ...(info.remoteSessionId ? [`当前远端会话 ID：${info.remoteSessionId}`] : []),
      `多会话协同状态：已关联会话 ${info.attachedSessionCount} 个 · 活跃写锁持有者 ${info.activeLeaseSessionId ?? '空闲'} · 排队回合 ${info.queuedTurnCount}`,
      ...(info.fileCount !== undefined
        ? [`已同步基线：${info.fileCount} 个文件 · epoch #${info.syncEpoch ?? 0}${info.conflictCount ? ` · ⚠️ 待确认冲突 ${info.conflictCount} 个` : ''}`]
        : ['已同步基线：尚未执行首次云同步（发送首条消息或执行 /workspace sync 自动完成初始化）']),
    ]
    return { kind: 'success', text: lines.join('\n') }
  }

  if (sub !== 'sync' && sub !== 'push' && sub !== 'pull') {
    return {
      kind: 'error',
      text: `未知的 /workspace 子命令 "${sub}"。\n${WORKSPACE_USAGE_TEXT}`,
    }
  }

  if (agent.status !== 'idle') {
    return {
      kind: 'error',
      text: '当前会话正在执行回合中，回合结束后将自动完成刷盘同步；也可先停止回合再手动执行 /workspace sync。',
    }
  }

  const direction: SyncDirection = sub === 'push' ? 'push' : sub === 'pull' ? 'pull' : 'bidirectional'
  try {
    const outcome = await agent.runMaintenance(maintenanceSignal => {
      const combined = AbortSignal.any([maintenanceSignal, signal])
      return agent.syncCloudWorkspace(direction, combined)
    })
    const { sync, progress } = outcome
    const changes: string[] = []
    if (sync.uploaded.length > 0) changes.push(`上传 ${sync.uploaded.length} 个`)
    if (sync.downloaded.length > 0) changes.push(`下载 ${sync.downloaded.length} 个`)
    if (sync.deletedRemote.length > 0) changes.push(`云端删除 ${sync.deletedRemote.length} 个`)
    if (sync.deletedLocal.length > 0) changes.push(`本地删除 ${sync.deletedLocal.length} 个`)

    const progressLine =
      progress && (progress.newMessagesCount > 0 || progress.newToolCallsCount > 0)
        ? `\n已追平离线云端会话（${progress.remoteSessionId}）：${progress.newMessagesCount} 条回复、${progress.newToolCallsCount} 次工具执行。`
        : ''
    const conflictLine =
      sync.conflicts.length + sync.unresolvedConflicts.length > 0
        ? `\n⚠️ 检测到双端并发修改冲突（已保留本机文件，云端副本存为 *.qoder-cloud-conflict）：${[
            ...sync.conflicts,
            ...sync.unresolvedConflicts,
          ].join(', ')}`
        : ''

    return {
      kind: 'success',
      text:
        `☁️ 云同步工作区（${sync.workspaceKey} · ${sync.storageId} → ${sync.prefix}）同步完成：` +
        `${changes.length > 0 ? changes.join('、') : '双端已是最新一致状态'}（共追踪 ${sync.totalTrackedFiles} 个文件 · epoch #${sync.epoch}）。` +
        progressLine +
        conflictLine,
    }
  } catch (error: unknown) {
    if (signal.aborted) {
      return { kind: 'error', text: '云同步操作已取消。' }
    }
    const msg = error instanceof Error ? error.message : String(error)
    return { kind: 'error', text: `云工作区同步失败：${msg}` }
  }
}

export function registerWorkspaceCommand(ctx: Context): void {
  const registry = ctx.commands
  if (!registry) return
  const active = new Set<Promise<StructuralCommandResult>>()
  const handler = (invocation: StructuralCommandInvocation): Promise<StructuralCommandResult> => {
    const op = executeWorkspaceCommand(invocation)
    active.add(op)
    const retire = (): void => { active.delete(op) }
    void op.then(retire, retire)
    return op
  }

  ctx.effect(function* () {
    yield async () => { await Promise.allSettled(active) }
    yield registry.register({
      name: 'workspace',
      description: '云同步工作区管理：免唤醒沙箱双向增量同步本机目录与 Qoder Agentic Storage（sync / push / pull / status）',
      input: {
        hint: 'sync | push | pull | status',
      },
      handler,
    })
  }, 'qoderCloudAgentLoop.workspaceCommand()')
}
