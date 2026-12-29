/**
 * Native DeepSeek Harness Computer Use (`@deepseek-ai/dsh-cua`) integration bridge
 * and `/cua` slash command for Qoder Cloud Agents (`qoder-local` and opt-in hybrid
 * `qoder-cloud-workspace`).
 *
 * Bridges DSH's built-in 4-level Accessibility + window-scoped screenshot Computer Use
 * runtime (`cua_run_code` / `cua`, `computer-use:dsh-cua` system prompt guidance,
 * `computer-use` runtime skill, `ctx.cuaAccess` OS permission probes, and
 * `ctx.cuaPrograms` REPL reset / held-input release) into Qoder sessions without
 * bundling duplicate native binaries.
 *
 * @module dsh-agent-qoder-cloud-agents/local-cua
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import type { QoderCloudAgent } from './agent.ts'
import type { StructuralCommandInvocation, StructuralCommandResult } from './handoff-command.ts'

export const CUA_RUN_CODE_TOOL_NAME = 'cua_run_code' as const
export const CUA_RAW_TOOL_NAME = 'cua' as const
export const CUA_PROMPT_SECTION_NAME = 'computer-use:dsh-cua' as const
export const COMPUTER_USE_SKILL_NAME = 'computer-use' as const

/** Cap injected CUA API reference + skill rules so cloud workspace prompt stays well within limits. */
export const MAX_CLOUD_CUA_PROMPT_SUPPLEMENT_CHARS = 52_000

const HOST_CUA_TOOL_NAMES: ReadonlySet<string> = new Set([
  CUA_RUN_CODE_TOOL_NAME,
  CUA_RAW_TOOL_NAME,
])

export function isHostCuaToolName(name: string): boolean {
  return HOST_CUA_TOOL_NAMES.has(name)
}

interface ComputerUseRegistryLike {
  readonly providerName?: string
}

export type CuaSystemPermissionStatus =
  | {
      readonly platform: 'darwin'
      readonly accessibility: boolean
      readonly screenRecording: boolean
      readonly helper?: { readonly name?: string; readonly path?: string; readonly pid?: number }
      readonly launchApplication?: { readonly name: string; readonly path: string }
    }
  | {
      readonly platform: 'windows'
      readonly sessionLocked: boolean | null
      readonly captureAvailable: boolean
      readonly elevated: boolean
      readonly helper?: { readonly name?: string; readonly path?: string }
    }

interface CuaAccessServiceLike {
  systemStatus?(): Promise<CuaSystemPermissionStatus>
  systemInputConfiguration?(): { readonly blocked: boolean | null; readonly writable: boolean }
  applications?(): Promise<{
    readonly allowedApps: ReadonlyArray<{ readonly id?: string; readonly name?: string }>
    readonly blockedApps: ReadonlyArray<{ readonly id?: string; readonly name?: string }>
  }>
  requestPermission?(
    permission: 'accessibility' | 'screenRecording',
    locale: string,
  ): Promise<CuaSystemPermissionStatus>
  openSettings?(permission: 'accessibility' | 'screenRecording', locale: string): Promise<void>
}

interface CuaProgramsServiceLike {
  release?(agent: Agent): Promise<void>
  releaseInputs?(agent: Agent): Promise<void>
}

interface SkillsServiceLike {
  get?(
    name: string,
    options?: { readonly scope?: unknown; readonly cwd?: string; readonly signal?: AbortSignal },
  ): Promise<{ readonly name: string; readonly description?: string; readonly content?: string } | undefined>
}

export interface HostComputerUseStatusSummary {
  readonly providerName: string | null
  readonly availableTools: readonly string[]
  readonly toolRegistered: boolean
  readonly systemPermissions: CuaSystemPermissionStatus | null
  readonly systemPermissionError: string | null
  readonly systemInputBlocked: boolean | null
  readonly allowedAppsCount: number | null
  readonly blockedAppsCount: number | null
  readonly currentModel: string | null
  readonly currentModelSupportsVision: boolean | null
}

function getService<T>(ctx: Context, key: string): T | undefined {
  return (ctx as unknown as { get(k: string): T | undefined }).get(key)
}

export async function inspectHostComputerUseStatus(
  ctx: Context,
  agent?: Agent,
  signal?: AbortSignal,
): Promise<HostComputerUseStatusSummary> {
  const registry = getService<ComputerUseRegistryLike>(ctx, 'computerUse')
  const cuaAccess = getService<CuaAccessServiceLike>(ctx, 'cuaAccess')
  const providerName =
    typeof registry?.providerName === 'string' && registry.providerName.length > 0
      ? registry.providerName
      : null

  const allTools = typeof ctx.tools?.getAll === 'function' ? ctx.tools.getAll(agent) : []
  const availableTools = allTools.map(def => def.name).filter(isHostCuaToolName)

  let systemPermissions: CuaSystemPermissionStatus | null = null
  let systemPermissionError: string | null = null
  if (cuaAccess && typeof cuaAccess.systemStatus === 'function') {
    try {
      systemPermissions = await cuaAccess.systemStatus()
    } catch (err) {
      systemPermissionError = err instanceof Error ? err.message : String(err)
    }
  }

  let systemInputBlocked: boolean | null = null
  if (cuaAccess && typeof cuaAccess.systemInputConfiguration === 'function') {
    try {
      systemInputBlocked = cuaAccess.systemInputConfiguration().blocked
    } catch {
      systemInputBlocked = null
    }
  }

  let allowedAppsCount: number | null = null
  let blockedAppsCount: number | null = null
  if (cuaAccess && typeof cuaAccess.applications === 'function') {
    try {
      const apps = await cuaAccess.applications()
      allowedAppsCount = Array.isArray(apps?.allowedApps) ? apps.allowedApps.length : null
      blockedAppsCount = Array.isArray(apps?.blockedApps) ? apps.blockedApps.length : null
    } catch {
      // Optional diagnostic only
    }
  }

  let currentModel: string | null = null
  let currentModelSupportsVision: boolean | null = null
  if (agent) {
    const sel = agent.model.current()
    const provider = sel?.provider ?? agent.options.provider
    const model = sel?.model ?? agent.options.model
    if (provider && model) {
      currentModel = model
      if (typeof ctx.llm?.resolveModelInfo === 'function') {
        try {
          const info = await ctx.llm.resolveModelInfo(provider, model, signal)
          currentModelSupportsVision = info.inputModalities?.includes('image') === true
        } catch {
          currentModelSupportsVision = null
        }
      }
    }
  }

  return {
    providerName,
    availableTools,
    toolRegistered: availableTools.length > 0,
    systemPermissions,
    systemPermissionError,
    systemInputBlocked,
    allowedAppsCount,
    blockedAppsCount,
    currentModel,
    currentModelSupportsVision,
  }
}

/**
 * Extract DSH's native `computer-use:dsh-cua` API reference and `computer-use` runtime skill
 * rules so a hybrid `qoder-cloud-workspace` session receives the complete `cua` object contract
 * and 4-level minimum-disruption rules without requiring a separate host `skill` tool call.
 */
export async function extractHostCuaPromptSupplement(
  ctx: Context,
  agent: Agent,
  assembly: PromptAssembly,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const sections = (
    assembly as unknown as {
      readonly sections?: ReadonlyArray<{
        readonly name?: string
        readonly text?: string
        readonly retire?: boolean
      }>
    }
  ).sections

  const cuaSectionText = sections
    ?.find(sec => !sec.retire && sec.name === CUA_PROMPT_SECTION_NAME)
    ?.text?.trim()

  let skillContent: string | undefined
  const skillsSvc = getService<SkillsServiceLike>(ctx, 'skills')
  if (skillsSvc && typeof skillsSvc.get === 'function') {
    try {
      const skill = await skillsSvc.get(COMPUTER_USE_SKILL_NAME, {
        scope: agent,
        cwd: agent.session.header.cwd,
        signal,
      })
      skillContent = skill?.content?.trim()
    } catch {
      skillContent = undefined
    }
  }

  if (!cuaSectionText && !skillContent) return undefined

  const parts: string[] = [
    '<host-computer-use-reference>',
    'The following DeepSeek Harness native Computer Use (`cua_run_code` / `cua`) API reference and mandatory `computer-use` safety rules are already preloaded in full for this hybrid Cloud Workspace session (you do NOT need to call a `skill` tool before using `cua_run_code`):',
  ]
  if (skillContent) {
    parts.push('', '## Preloaded `computer-use` Rules', skillContent)
  }
  if (cuaSectionText) {
    parts.push('', '## Host `cua` TypeScript Object API Reference', cuaSectionText)
  }
  parts.push('</host-computer-use-reference>')

  const joined = parts.join('\n')
  if (joined.length <= MAX_CLOUD_CUA_PROMPT_SUPPLEMENT_CHARS) return joined
  return `${joined.slice(0, MAX_CLOUD_CUA_PROMPT_SUPPLEMENT_CHARS)}\n…(truncated)\n</host-computer-use-reference>`
}

/** Release any held keyboard keys or mouse buttons owned by `agent` on cancellation or turn failure. */
export function releaseHostCuaHeldInputsBestEffort(ctx: Context, agent: Agent): void {
  const programs = getService<CuaProgramsServiceLike>(ctx, 'cuaPrograms')
  if (!programs || typeof programs.releaseInputs !== 'function') return
  void programs.releaseInputs(agent).catch(() => {})
}

/** Reset `agent`'s persistent `cua_run_code` REPL process and release held keyboard/mouse inputs. */
export async function resetHostCuaProgramEnvironment(ctx: Context, agent: Agent): Promise<boolean> {
  const programs = getService<CuaProgramsServiceLike>(ctx, 'cuaPrograms')
  if (!programs || typeof programs.release !== 'function') return false
  await programs.release(agent)
  return true
}

const CUA_USAGE_TEXT = [
  '用法：',
  '  /cua status                             — 查看宿主「自动电脑操作 (dsh-cua)」插件状态、系统权限（辅助功能/屏幕录制）、视觉模型支持与当前会话挂载态',
  '  /cua mount [on|off]                     — 在「Qoder 云同步工作区」会话中开启/关闭在线混合挂载本机电脑操作（🖥️ 电脑操作）',
  '  /cua reset                              — 重置当前会话的 cua_run_code 持久 REPL 环境，并立即释放任何按住的键盘或鼠标按键',
  '  /cua permission <accessibility|screen>  — 在本机弹出 macOS 隐私权限悬浮拖拽引导（或打开系统隐私设置页）',
].join('\n')

function isQoderCloudAgent(agent: Agent): agent is QoderCloudAgent {
  return typeof (agent as Partial<QoderCloudAgent>).setHostComputerUseEnabled === 'function'
}

function splitFirstToken(raw: string): { sub: string; rest: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { sub: 'status', rest: '' }
  const idx = trimmed.search(/\s/u)
  if (idx === -1) return { sub: trimmed.toLowerCase(), rest: '' }
  return {
    sub: trimmed.slice(0, idx).toLowerCase(),
    rest: trimmed.slice(idx).trim(),
  }
}

function formatReadinessHint(st: HostComputerUseStatusSummary): string[] {
  const hints: string[] = []
  if (!st.toolRegistered) {
    hints.push(
      '  ⚠️ 宿主尚未激活 CUA 工具（cua_run_code）：请在 DSH 左下角「设置 → 插件 → 内置插件配置 → 自动电脑操作」中打开开关。',
    )
  }
  if (st.systemPermissions?.platform === 'darwin') {
    if (!st.systemPermissions.accessibility || !st.systemPermissions.screenRecording) {
      const missing = [
        !st.systemPermissions.accessibility ? '辅助功能 (Accessibility)' : '',
        !st.systemPermissions.screenRecording ? '屏幕录制 (Screen Recording)' : '',
      ]
        .filter(Boolean)
        .join('、')
      const appName =
        st.systemPermissions.launchApplication?.name ??
        st.systemPermissions.helper?.name ??
        'DSH Computer Use.app'
      hints.push(
        `  ⚠️ macOS 缺少系统权限（${missing}）：请前往「设置 → 插件 → 自动电脑操作」点击「申请权限」（或执行 \`/cua permission accessibility\` / \`/cua permission screen\`）为「${appName}」授权。`,
      )
    }
  } else if (st.systemPermissions?.platform === 'windows') {
    if (st.systemPermissions.sessionLocked) {
      hints.push('  ⚠️ 当前 Windows 桌面处于锁屏状态，请先解锁桌面后再执行电脑操作。')
    }
  }
  if (st.currentModelSupportsVision === false) {
    hints.push(
      `  ⚠️ 当前模型（${st.currentModel}）未声明图片输入（is_vl=false）：后台无障碍树读写（L4）仍可使用，但 \`window.getScreenshot()\` 截图将被拒绝，建议切换至支持视觉的模型档位。`,
    )
  }
  return hints
}

export async function executeCuaCommand(
  ctx: Context,
  invocation: StructuralCommandInvocation,
): Promise<StructuralCommandResult> {
  const { agent, rawInput, signal } = invocation
  const { sub, rest } = splitFirstToken(rawInput)

  if (sub === 'help' || sub === '--help' || sub === '-h') {
    return { kind: 'success', text: CUA_USAGE_TEXT }
  }

  if (sub === 'status') {
    const st = await inspectHostComputerUseStatus(ctx, agent, signal)
    const qAgent = isQoderCloudAgent(agent) ? agent : undefined
    const mountLine = qAgent
      ? qAgent.isCloudWorkspaceSession
        ? `云同步工作区混合挂载: ${qAgent.hostComputerUseEnabled ? '✅ 已挂载（云端推理可回调本机 cua_run_code 操作桌面应用）' : '⚪ 未挂载（运行 `/cua mount on` 或点击顶栏「🖥️ 挂载电脑操作」开启）'}`
        : `当前预设（${qAgent.model.preset ?? 'qoder-local'}）: ${
            qAgent.model.preset === 'qoder-chat'
              ? '⚪ 纯联网对话模式（禁用本机工具）'
              : st.toolRegistered
                ? `✅ 原生可用（已暴露 ${st.availableTools.join(', ')}）`
                : '⚪ 等待在「设置 → 插件 → 自动电脑操作」中启用'
          }`
      : '会话类型: 原生 DSH 会话'

    const permLine = (() => {
      if (st.systemPermissions?.platform === 'darwin') {
        const helperLabel =
          st.systemPermissions.launchApplication?.name ??
          st.systemPermissions.helper?.name ??
          'DSH Computer Use.app'
        return `macOS 权限（${helperLabel}）: 辅助功能=${st.systemPermissions.accessibility ? '✅ 已授权' : '❌ 未授权'} · 屏幕录制=${st.systemPermissions.screenRecording ? '✅ 已授权' : '❌ 未授权'}`
      }
      if (st.systemPermissions?.platform === 'windows') {
        return `Windows 状态: 锁屏=${String(st.systemPermissions.sessionLocked)} · 窗口截图=${st.systemPermissions.captureAvailable ? '✅ 可用' : '❌ 不可用'}`
      }
      if (st.systemPermissionError) {
        return `系统权限检查异常: ${st.systemPermissionError}`
      }
      return '系统权限: （未挂载 cuaAccess 或尚未启用自动电脑操作）'
    })()

    const sysInputLine =
      st.systemInputBlocked === null
        ? 'L1 系统物理键鼠请求: 未知'
        : st.systemInputBlocked
          ? 'L1 系统物理键鼠请求: 🔒 默认已锁定（仅允许 L4 后台无障碍树 / L3 恢复窗口 / L2 激活窗口，零抢占鼠标）'
          : 'L1 系统物理键鼠请求: 🔓 允许申请（首次使用仍需用户在会话卡片明确授权）'

    const visionLine =
      st.currentModel === null
        ? '当前模型视觉能力: 未知'
        : `当前模型（${st.currentModel}）视觉读图: ${
            st.currentModelSupportsVision === true
              ? '✅ 支持窗口截图回传'
              : st.currentModelSupportsVision === false
                ? '⚠️ 不支持图片输入（仅可用无障碍树文本操作）'
                : '待解析'
          }`

    const hints = formatReadinessHint(st)
    return {
      kind: 'success',
      text: [
        '🖥️ 本机 Computer Use（DSH 原生 CUA 四级无障碍引擎）状态',
        `  • 平台驱动: ${st.providerName ?? '（未激活）'} · 已注册工具: ${st.availableTools.length ? st.availableTools.join(', ') : '（无）'}`,
        `  • ${permLine}`,
        `  • ${sysInputLine}`,
        ...(st.allowedAppsCount !== null
          ? [`  • 已保存应用授权: 始终允许 ${st.allowedAppsCount} 个 · 始终拒绝 ${st.blockedAppsCount ?? 0} 个`]
          : []),
        `  • ${visionLine}`,
        `  • ${mountLine}`,
        ...hints,
      ].join('\n'),
    }
  }

  if (sub === 'mount') {
    if (!isQoderCloudAgent(agent)) {
      return { kind: 'error', text: '当前会话未由 Qoder Cloud Agents 内核驱动托管，不支持 /cua mount。' }
    }
    const arg = rest.toLowerCase()
    const nextEnabled =
      arg === 'on' || arg === 'true' || arg === '1' || arg === 'enable'
        ? true
        : arg === 'off' || arg === 'false' || arg === '0' || arg === 'disable'
          ? false
          : !agent.hostComputerUseEnabled
    await agent.setHostComputerUseEnabled(nextEnabled)
    if (!nextEnabled) {
      return {
        kind: 'success',
        text: '⚪ 已关闭当前会话的「🖥️ 电脑操作」混合挂载，恢复纯云端沙箱自治模式（合盖断连零依赖本机）。',
      }
    }
    const st = await inspectHostComputerUseStatus(ctx, agent, signal)
    const hints = formatReadinessHint(st)
    return {
      kind: 'success',
      text: [
        '✅ 已为当前云同步工作区会话开启「🖥️ 电脑操作 (Computer Use)」混合挂载：代码仍在云沙箱 `/mnt/buckets/workspace` 执行，同时云端推理可回调本机 `cua_run_code`（默认 L4 后台无障碍树无感操作 + 窗口截图回传；合盖离线前可执行 `/cua mount off` 切回纯云端模式）。',
        ...hints,
      ].join('\n'),
    }
  }

  if (sub === 'reset') {
    try {
      const released = await resetHostCuaProgramEnvironment(ctx, agent)
      if (!released) {
        return {
          kind: 'error',
          text: '当前宿主未激活 `cuaPrograms` 运行时（请确认已在「设置 → 插件 → 自动电脑操作」中启用）。',
        }
      }
      return {
        kind: 'success',
        text: '✅ 已重置当前会话的 `cua_run_code` 持久 REPL 环境并释放全部按住的键盘/鼠标输入（已保存的应用授权不受影响）。',
      }
    } catch (err) {
      return {
        kind: 'error',
        text: `重置 Computer Use 环境失败：${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  if (sub === 'permission' || sub === 'permissions') {
    const cuaAccess = getService<CuaAccessServiceLike>(ctx, 'cuaAccess')
    if (!cuaAccess || typeof cuaAccess.requestPermission !== 'function') {
      return {
        kind: 'error',
        text: '当前宿主未加载 `cuaAccess` 权限服务，请先在 DSH「设置 → 插件 → 内置插件配置 → 自动电脑操作」中开启开关。',
      }
    }
    const norm = rest.toLowerCase()
    const targetPerm: 'accessibility' | 'screenRecording' | undefined =
      norm === 'accessibility' || norm === 'ax'
        ? 'accessibility'
        : norm === 'screen' || norm === 'screenrecording' || norm === 'screen-recording'
          ? 'screenRecording'
          : undefined
    if (!targetPerm) {
      return {
        kind: 'error',
        text: '请指定要申请的 macOS 系统权限：`/cua permission accessibility`（辅助功能）或 `/cua permission screen`（屏幕录制）。',
      }
    }
    try {
      const updated = await cuaAccess.requestPermission(targetPerm, 'zh-CN')
      const granted =
        updated.platform === 'darwin'
          ? targetPerm === 'accessibility'
            ? updated.accessibility
            : updated.screenRecording
          : false
      return {
        kind: 'success',
        text: granted
          ? `✅ 系统权限「${targetPerm}」当前已处于已授权状态。`
          : `✅ 已在本机打开 macOS 系统隐私设置页与悬浮拖拽引导框（${targetPerm}），请将引导框中的应用拖入列表并开启开关。`,
      }
    } catch (err) {
      return {
        kind: 'error',
        text: `拉起系统权限引导失败：${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  return {
    kind: 'error',
    text: `未知的 /cua 子命令 "${sub}"。\n\n${CUA_USAGE_TEXT}`,
  }
}

export function registerCuaCommand(ctx: Context): () => void {
  if (!ctx.commands) return () => {}
  return ctx.commands.register({
    name: 'cua',
    description: '管理本机 Computer Use（DSH 原生 CUA 四级无障碍桌面操作：权限状态、云工作区混合挂载与 REPL 重置）',
    input: {
      hint: 'status | mount [on|off] | reset | permission <accessibility|screen>',
    },
    handler: invocation => executeCuaCommand(ctx, invocation),
  })
}
