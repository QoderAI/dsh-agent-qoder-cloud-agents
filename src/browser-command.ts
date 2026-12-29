/**
 * Slash command `/browser` (`status`, `login`, `connect`, `disconnect`, `allow`, `mount`, `close`)
 * for managing the Host Office-Network Browser Use engine across Web, Desktop, and CLI surfaces.
 *
 * @module dsh-agent-qoder-cloud-agents/browser-command
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { QoderCloudAgent } from './agent.ts'
import type { StructuralCommandInvocation, StructuralCommandResult } from './handoff-command.ts'
import { validateNavigableUrl, type LocalBrowserManager } from './local-browser-tool.ts'

const BROWSER_USAGE_TEXT = [
  '用法：',
  '  /browser status                  — 查看本机办公网浏览器运行状态、持久化 SSO Profile 目录、标签页与当前会话挂载状态',
  '  /browser login [url]             — 弹出有头本机浏览器窗口（复用 ~/.dsh/qoder-browser-profile），扫码完成企业 SSO 登录并持久保存',
  '  /browser mount [on|off]          — 在「Qoder 云同步工作区」会话中开启/关闭在线混合挂载本机浏览器（🌐 本机浏览器）',
  '  /browser connect <cdp-url>       — 附着到外部已开启远程调试端口的浏览器（如 http://127.0.0.1:9222 或 ws://...）',
  '  /browser disconnect              — 断开外部 CDP 附着，恢复托管 ~/.dsh/qoder-browser-profile 模式',
  '  /browser allow <host-pattern>    — 将办公网域名/后缀（如 *.corp.example.com 或 127.0.0.1）加入免审批白名单',
  '  /browser close                   — 关闭当前托管的本机浏览器进程（SSO 登录态仍持久保留在磁盘）',
].join('\n')

function isQoderCloudAgent(agent: Agent): agent is QoderCloudAgent {
  return typeof (agent as Partial<QoderCloudAgent>).setHostBrowserEnabled === 'function'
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

export async function executeBrowserCommand(
  invocation: StructuralCommandInvocation,
  browserManager: LocalBrowserManager,
): Promise<StructuralCommandResult> {
  const { agent, rawInput, signal } = invocation
  const { sub, rest } = splitFirstToken(rawInput)

  if (sub === 'help' || sub === '--help' || sub === '-h') {
    return { kind: 'success', text: BROWSER_USAGE_TEXT }
  }

  if (sub === 'status') {
    const st = await browserManager.getStatus(signal)
    const qAgent = isQoderCloudAgent(agent) ? agent : undefined
    const mountNote = qAgent
      ? qAgent.isCloudWorkspaceSession
        ? `云同步工作区混合挂载: ${qAgent.hostBrowserEnabled ? '✅ 已挂载（云端推理可回调本机浏览器下探办公网）' : '⚪ 未挂载（运行 `/browser mount on` 或点击顶栏「🌐 挂载本机浏览器」开启）'}`
        : `当前预设（${qAgent.model.preset ?? 'qoder-local'}）: ${qAgent.model.preset === 'qoder-chat' ? '⚪ 纯联网对话模式（禁用本机工具）' : '✅ 本机 local_browser 工具原生可用'}`
      : '会话类型: 原生 DSH 会话'
    const tabLines = st.tabs.length
      ? st.tabs
          .map(
            (t, i) =>
              `  [${i}] ${t.active ? '* ' : '  '}${t.title || '(无标题)'} — ${t.url}`,
          )
          .join('\n')
      : '  （暂无已打开标签页，首次调用时按需自动拉起）'

    return {
      kind: 'success',
      text: [
        '🌐 本机办公网 Browser Use 状态',
        `  • 运行模式: ${st.mode} (running=${st.running}, headed=${st.headed})`,
        `  • 浏览器可执行文件: ${st.executablePath ?? '（未检测到 Chrome / Edge）'}`,
        `  • 持久化 SSO Profile: ${st.profileDir}`,
        ...(st.cdpEndpoint ? [`  • CDP 端点: ${st.cdpEndpoint}`] : []),
        `  • ${mountNote}`,
        ...(st.allowedHosts.length ? [`  • 免审批域名白名单: ${st.allowedHosts.join(', ')}`] : []),
        `  • 标签页 (${st.tabs.length}):`,
        tabLines,
      ].join('\n'),
    }
  }

  if (sub === 'login') {
    try {
      const targetUrl = rest || undefined
      if (targetUrl) {
        try {
          const u = validateNavigableUrl(targetUrl)
          browserManager.approveHostForSession(String(agent.id), u.hostname)
        } catch {
          // URL validation handled by openLoginWindow
        }
      }
      const snap = await browserManager.openLoginWindow(targetUrl, signal)
      return {
        kind: 'success',
        text: [
          `✅ 已在本机弹出有头浏览器窗口（持久化 SSO 目录: ${browserManager.profileDir}）。`,
          `当前页面: ${snap.title || '(空白页)'} (${snap.url || 'about:blank'})`,
          '请在该窗口完成企业 SSO / 扫码登录；登录完成后 Cookie 将持久保存，后续无论无头或有头调用都自动携带登录态。',
        ].join('\n'),
      }
    } catch (err) {
      return {
        kind: 'error',
        text: `打开本机 SSO 登录窗口失败：${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  if (sub === 'mount') {
    if (!isQoderCloudAgent(agent)) {
      return { kind: 'error', text: '当前会话未由 Qoder Cloud Agents 内核驱动托管，不支持 /browser mount。' }
    }
    const arg = rest.toLowerCase()
    const nextEnabled =
      arg === 'on' || arg === 'true' || arg === '1' || arg === 'enable'
        ? true
        : arg === 'off' || arg === 'false' || arg === '0' || arg === 'disable'
          ? false
          : !agent.hostBrowserEnabled
    await agent.setHostBrowserEnabled(nextEnabled)
    return {
      kind: 'success',
      text: nextEnabled
        ? '✅ 已为当前云同步工作区会话开启「🌐 本机浏览器」混合挂载：代码仍在云沙箱 `/mnt/buckets/workspace` 执行，同时云端推理可直接调用本机 `local_browser` 下探办公网（合盖离线前可执行 `/browser mount off` 切回纯云端模式）。'
        : '⚪ 已关闭当前会话的「🌐 本机浏览器」混合挂载，恢复纯云端沙箱自治模式（合盖断连零依赖本机）。',
    }
  }

  if (sub === 'connect') {
    if (!rest) {
      return {
        kind: 'error',
        text: '请提供 CDP 地址，例如：`/browser connect http://127.0.0.1:9222` 或 `ws://127.0.0.1:9222/devtools/browser/...`',
      }
    }
    try {
      const st = await browserManager.connectExternalCdp(rest, signal)
      return {
        kind: 'success',
        text: `✅ 已附着至外部浏览器 CDP（${st.cdpEndpoint}），当前共 ${st.tabs.length} 个标签页。`,
      }
    } catch (err) {
      return {
        kind: 'error',
        text: `连接外部 CDP 失败：${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  if (sub === 'disconnect') {
    await browserManager.disconnectExternalCdp()
    return {
      kind: 'success',
      text: `✅ 已断开外部 CDP 连接，后续将恢复使用托管持久化 Profile（${browserManager.profileDir}）。`,
    }
  }

  if (sub === 'allow') {
    if (!rest) {
      return {
        kind: 'error',
        text: '请提供要信任的办公网域名或通配后缀，例如：`/browser allow *.corp.example.com`',
      }
    }
    for (const pat of rest.split(/[,\s]+/u)) {
      if (pat.trim()) browserManager.addAllowedHostPattern(pat.trim())
    }
    const st = await browserManager.getStatus(signal)
    return {
      kind: 'success',
      text: `✅ 已更新本机浏览器免审批域名白名单：${st.allowedHosts.join(', ')}`,
    }
  }

  if (sub === 'close') {
    await browserManager.close()
    return {
      kind: 'success',
      text: `✅ 已关闭本机托管浏览器实例（SSO 登录态已保留在 ${browserManager.profileDir}）。`,
    }
  }

  return {
    kind: 'error',
    text: `未知子命令 "${sub}"。\n\n${BROWSER_USAGE_TEXT}`,
  }
}

export function registerBrowserCommand(ctx: Context, browserManager: LocalBrowserManager): () => void {
  if (!ctx.commands) return () => {}
  return ctx.commands.register({
    name: 'browser',
    description: '管理本机办公网 Browser Use（持久化 SSO 登录窗口、云工作区混合挂载、外部 CDP 附着与域名白名单）',
    input: {
      hint: 'status | login [url] | mount [on|off] | connect <cdp-url> | allow <domain> | close',
    },
    handler: invocation => executeBrowserCommand(invocation, browserManager),
  })
}
