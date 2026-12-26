/**
 * Slash command `/workspace` (`list`, `open`, `new`, `sync`, `push`, `pull`, `status`, `help`)
 * for Stage 3 Cloud-Primary Synchronized Workspaces (`1 User : M Workspaces : N Sessions`).
 *
 * @module dsh-agent-qoder-cloud-agents/workspace-command
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { QoderCloudAgent } from './agent.ts'
import type { CloudWorkspaceCatalogManager } from './cloud-workspace-catalog.ts'
import type { SyncDirection } from './cloud-workspace-sync.ts'
import type {
  StructuralCommandInvocation,
  StructuralCommandResult,
} from './handoff-command.ts'

const WORKSPACE_USAGE_TEXT = [
  '用法：',
  '  /workspace list          — 免唤醒沙箱列出云端 Agentic Storage 中所有工作区及本机挂载状态',
  '  /workspace open <标识>   — 拉取云端已有工作区到本机托管目录并自动注册进 DSH 左侧工作区列表',
  '  /workspace new <名称>    — 直接新建纯云端工作区（无需先有本地项目目录）并自动注册进 DSH 工作区列表',
  '  /workspace sync          — 免唤醒沙箱双向增量同步本机目录 ⇄ 云端 Agentic Storage（/mnt/buckets/workspace），并追平离线对话进度',
  '  /workspace push          — 仅将本机新增/修改/删除文件增量上传至云端工作区',
  '  /workspace pull          — 仅将云端工作区新增/修改/删除文件增量拉回本机（冲突自动另存为 *.qoder-cloud-conflict）',
  '  /workspace status        — 查看当前工作区键、Agentic Storage 空间与前缀、同步文件数、epoch 与多会话写锁状态',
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
  catalog?: CloudWorkspaceCatalogManager,
): Promise<StructuralCommandResult> {
  const { agent, rawInput, signal } = invocation
  const { sub, rest } = parseSubcommand(rawInput)

  if (sub === 'help' || sub === '--help' || sub === '-h') {
    return { kind: 'success', text: WORKSPACE_USAGE_TEXT }
  }

  if (sub === 'list' || sub === 'ls') {
    if (!catalog) {
      return { kind: 'error', text: '当前宿主未挂载云端工作区目录服务，无法执行 /workspace list。' }
    }
    try {
      const listed = await catalog.list(signal)
      if (listed.items.length === 0) {
        return {
          kind: 'success',
          text: [
            `☁️ 云端存储池：${listed.poolName}（${listed.storageId}）`,
            '当前云端暂无已创建的工作区。',
            '提示：可执行 `/workspace new <名称>` 或点击界面「☁️ 云端工作区…」直接新建纯云端工作区。',
          ].join('\n'),
        }
      }
      const rows = listed.items.map((item, idx) => {
        const mountTag = item.mounted
          ? `✅ 已挂载本机（${item.localPath}）`
          : '☁️ 仅在云端（可执行 /workspace open ' + item.workspaceKey + ' 拉取挂载）'
        const fileTag = item.trackedFileCount !== null ? ` · ${item.trackedFileCount} 文件` : ''
        return `  ${idx + 1}. ${item.displayTitle} [${item.workspaceKey}]${fileTag}\n     前缀：${item.storagePrefix} · ${mountTag}`
      })
      return {
        kind: 'success',
        text: [
          `☁️ 云端工作区列表（存储池 ${listed.poolName} · ${listed.storageId} · 共 ${listed.items.length} 个）：`,
          ...rows,
        ].join('\n'),
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      return { kind: 'error', text: `获取云端工作区列表失败：${msg}` }
    }
  }

  if (sub === 'open' || sub === 'new' || sub === 'create') {
    if (!catalog) {
      return { kind: 'error', text: '当前宿主未挂载云端工作区目录服务，无法打开或新建云端工作区。' }
    }
    if (!rest) {
      return {
        kind: 'error',
        text: sub === 'open'
          ? '请指定要拉取打开的云端工作区标识，例如：`/workspace open my-workspace`（可先用 `/workspace list` 查看）。'
          : '请指定要新建的云端工作区名称，例如：`/workspace new my-cloud-project`。',
      }
    }
    const createIfMissing = sub === 'new' || sub === 'create'
    try {
      const opened = await catalog.openOrCreate(
        {
          name: rest,
          createIfMissing,
        },
        signal,
      )
      const actionVerb = opened.createdNew ? '已新建纯云端工作区并注册到本机工作区列表' : '已拉取云端工作区并注册到本机工作区列表'
      return {
        kind: 'success',
        text: [
          `☁️ ${actionVerb}：${opened.displayTitle}（${opened.workspaceKey}）`,
          `  云端前缀：${opened.storageId} → ${opened.storagePrefix}`,
          `  本机镜像目录：${opened.localPath}`,
          `  初始文件同步：共追踪 ${opened.fileCount} 个文件（本次拉取 ${opened.downloadedCount} 个）`,
          '  下一步：在左侧边栏点击该工作区新建会话，并选择「Qoder 云同步工作区」预设即可多会话共享云端文件。',
        ].join('\n'),
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      return { kind: 'error', text: `${createIfMissing ? '新建' : '打开'}云端工作区失败：${msg}` }
    }
  }

  if (!isWorkspaceCapableAgent(agent)) {
    return { kind: 'error', text: '当前会话未由 Qoder Cloud Agents 内核驱动托管，不支持 /workspace。' }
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

export function registerWorkspaceCommand(ctx: Context, catalog?: CloudWorkspaceCatalogManager): void {
  const registry = ctx.commands
  if (!registry) return
  const active = new Set<Promise<StructuralCommandResult>>()
  const handler = (invocation: StructuralCommandInvocation): Promise<StructuralCommandResult> => {
    const op = executeWorkspaceCommand(invocation, catalog)
    active.add(op)
    const retire = (): void => { active.delete(op) }
    void op.then(retire, retire)
    return op
  }

  ctx.effect(function* () {
    yield async () => { await Promise.allSettled(active) }
    yield registry.register({
      name: 'workspace',
      description: '云同步工作区管理：浏览/拉取/新建云端工作区及免唤醒沙箱双向同步（list / open / new / sync / push / pull / status）',
      input: {
        hint: 'list | open <key> | new <name> | sync | push | pull | status',
      },
      handler,
    })
  }, 'qoderCloudAgentLoop.workspaceCommand()')
}
