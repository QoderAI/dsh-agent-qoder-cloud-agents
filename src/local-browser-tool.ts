/**
 * Host-side Office-Network / Intranet Browser Use Engine & DSH Tool (`local_browser`).
 *
 * Speaks Chrome DevTools Protocol (CDP) directly over Node 24+ native `WebSocket` to:
 *   1. A locally installed Chromium-family browser (Google Chrome, Microsoft Edge,
 *      Chromium, Brave, Arc) using an isolated persistent profile directory
 *      (`~/.dsh/qoder-browser-profile`) so corporate SSO / VPN / intranet login cookies
 *      persist across headless & headed runs without colliding with the user's daily
 *      browser profile lock; OR
 *   2. An external browser exposed via CDP (`QODER_CLOUD_AGENTS_BROWSER_CDP_URL` or
 *      `/browser connect <http://127.0.0.1:9222 | ws://...>`).
 *
 * All network traffic originates 100% from the user's host machine (office Wi-Fi / VPN /
 * internal DNS), while returning compact accessibility/DOM snapshots (`@e1`, `@e2` refs)
 * and optional DSH `ImageBlock` screenshots back to Qoder Cloud Agents (`qoder-local`
 * and opt-in hybrid `qoder-cloud-workspace`).
 *
 * @module dsh-agent-qoder-cloud-agents/local-browser-tool
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  ToolArgsError,
  defineTool,
  type PreToolDecision,
  type ToolDefinition,
  type ToolExecution,
} from '@deepseek-ai/dsh-tools'

export const LOCAL_BROWSER_TOOL_NAME = 'local_browser' as const

export const BROWSER_EXECUTABLE_ENV_KEY = 'QODER_CLOUD_AGENTS_BROWSER_EXECUTABLE_PATH' as const
export const BROWSER_PROFILE_DIR_ENV_KEY = 'QODER_CLOUD_AGENTS_BROWSER_PROFILE_DIR' as const
export const BROWSER_CDP_URL_ENV_KEY = 'QODER_CLOUD_AGENTS_BROWSER_CDP_URL' as const
export const BROWSER_ALLOW_HOSTS_ENV_KEY = 'QODER_CLOUD_AGENTS_BROWSER_ALLOW_HOSTS' as const

const DEFAULT_SNAPSHOT_MAX_ELEMENTS = 60
const DEFAULT_SNAPSHOT_MAX_TEXT_CHARS = 4_000
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000

/** Block cloud metadata endpoints, local file:// disclosure, and browser password stores. */
const BLOCKED_METADATA_HOSTS: ReadonlySet<string> = new Set([
  '169.254.169.254',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.tencentyun.com',
  'fd00:ec2::254',
])

const SSO_HINT_PATTERN =
  /(?:^|[./_-])(sso|login|signin|sign-in|auth|oauth|cas|idp|passport|dingtalk|okta|saml)(?:$|[./_?-])/i

export type LocalBrowserMode = 'stopped' | 'persistent-headless' | 'persistent-headed' | 'external-cdp'

export interface LocalBrowserTabInfo {
  readonly targetId: string
  readonly title: string
  readonly url: string
  readonly active: boolean
}

export interface InteractiveElementSnapshot {
  readonly ref: string
  readonly tag: string
  readonly role?: string
  readonly type?: string
  readonly text: string
  readonly value?: string
  readonly href?: string
  readonly placeholder?: string
  readonly disabled?: boolean
}

export interface PageDomSnapshot {
  readonly url: string
  readonly title: string
  readonly ssoLikely: boolean
  readonly textExcerpt: string
  readonly elements: readonly InteractiveElementSnapshot[]
}

export interface LocalBrowserStatusSummary {
  readonly mode: LocalBrowserMode
  readonly running: boolean
  readonly headed: boolean
  readonly executablePath: string | null
  readonly profileDir: string
  readonly cdpEndpoint: string | null
  readonly activeTargetId: string | null
  readonly activeUrl: string | null
  readonly activeTitle: string | null
  readonly tabs: readonly LocalBrowserTabInfo[]
  readonly allowedHosts: readonly string[]
}

export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(): void
  addEventListener(
    type: 'open' | 'message' | 'error' | 'close',
    listener: (event: { data?: unknown; message?: string }) => void,
    options?: { once?: boolean },
  ): void
  removeEventListener(
    type: 'open' | 'message' | 'error' | 'close',
    listener: (event: { data?: unknown; message?: string }) => void,
  ): void
}

export interface LocalBrowserManagerOptions {
  readonly profileDir?: string
  readonly executablePath?: string
  readonly cdpUrl?: string
  readonly allowHosts?: readonly string[]
  readonly fetchImpl?: typeof fetch
  readonly createWebSocket?: (url: string) => WebSocketLike
  readonly commandTimeoutMs?: number
}

export function defaultBrowserProfileDir(): string {
  const override = process.env[BROWSER_PROFILE_DIR_ENV_KEY]?.trim()
  if (override) return path.resolve(override)
  const dshHome = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  return path.join(dshHome, 'qoder-browser-profile')
}

export function parseAllowedHostPatterns(raw?: string | readonly string[]): string[] {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,\s]+/u)
      : (process.env[BROWSER_ALLOW_HOSTS_ENV_KEY] ?? '').split(/[,\s]+/u)
  const out: string[] = []
  for (const item of items) {
    const trimmed = item.trim().toLowerCase()
    if (trimmed && !out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

export function matchesHostPattern(hostname: string, pattern: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
  const pat = pattern.trim().toLowerCase()
  if (!host || !pat) return false
  if (pat === '*') return true
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(2)
    return host === suffix || host.endsWith(`.${suffix}`)
  }
  if (pat.startsWith('.')) {
    const suffix = pat.slice(1)
    return host === suffix || host.endsWith(`.${suffix}`)
  }
  return host === pat
}

export function validateNavigableUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    throw new ToolArgsError(['url must be a non-empty http:// or https:// URL'])
  }
  const withScheme = (() => {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(trimmed)) return trimmed
    if (/^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?::\d+)?(?:[/?#]|$)/iu.test(trimmed)) {
      return `http://${trimmed}`
    }
    if (/^[a-zA-Z0-9.-]+:\d+(?:[/?#]|$)/u.test(trimmed)) {
      return `https://${trimmed}`
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed)) {
      return trimmed
    }
    return `https://${trimmed}`
  })()
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new ToolArgsError([`Invalid URL "${rawUrl}"`])
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Blocked URL protocol "${parsed.protocol}" — local_browser only permits http:// and https:// URLs (file:// and browser-internal schemes are forbidden).`,
    )
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    throw new Error(`Blocked cloud instance metadata address "${host}".`)
  }
  return parsed
}

const EVALUATE_COOKIE_EXFIL_RE =
  /\b(?:document\s*\.\s*cookie|cookieStore|localStorage\s*\.\s*getItem\s*\(\s*['"][^'"]*(?:token|secret|pat|auth|jwt|session))/i

export function validateSafeEvaluateExpression(expression: string): string {
  const trimmed = expression.trim()
  if (!trimmed) {
    throw new ToolArgsError(['expression must be a non-empty JavaScript expression'])
  }
  if (EVALUATE_COOKIE_EXFIL_RE.test(trimmed)) {
    throw new Error(
      'Direct cookie/token credential extraction is blocked in local_browser evaluate for security.',
    )
  }
  return trimmed
}

/** Discover a locally installed Chromium-family desktop browser executable without downloading binaries. */
export function detectLocalChromiumExecutable(explicitPath?: string): string | null {
  const envOrExplicit = explicitPath?.trim() || process.env[BROWSER_EXECUTABLE_ENV_KEY]?.trim()
  if (envOrExplicit) {
    return existsSync(envOrExplicit) ? envOrExplicit : null
  }
  const candidates: string[] = []
  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(os.homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Arc.app/Contents/MacOS/Arc',
    )
  } else if (process.platform === 'win32') {
    const prefixes = [
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA,
    ].filter((v): v is string => Boolean(v))
    for (const prefix of prefixes) {
      candidates.push(
        path.join(prefix, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(prefix, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(prefix, 'Chromium', 'Application', 'chrome.exe'),
        path.join(prefix, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      )
    }
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/microsoft-edge',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/snap/bin/chromium',
    )
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

/** Minimal multiplexed CDP WebSocket client supporting browser-level and sessionId-scoped commands. */
export class CdpConnection {
  private nextId = 1
  private closed = false
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void
      reject: (reason: unknown) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private readonly eventListeners = new Set<
    (msg: { method: string; params?: Record<string, unknown>; sessionId?: string }) => void
  >()

  private constructor(
    readonly wsUrl: string,
    private readonly ws: WebSocketLike,
    private readonly defaultTimeoutMs: number,
  ) {
    this.ws.addEventListener('message', event => {
      const text =
        typeof event.data === 'string'
          ? event.data
          : event.data instanceof ArrayBuffer
            ? Buffer.from(event.data).toString('utf8')
            : Buffer.isBuffer(event.data)
              ? event.data.toString('utf8')
              : String(event.data ?? '')
      let parsed: {
        id?: number
        result?: unknown
        error?: { code?: number; message?: string; data?: unknown }
        method?: string
        params?: Record<string, unknown>
        sessionId?: string
      }
      try {
        parsed = JSON.parse(text)
      } catch {
        return
      }
      if (typeof parsed.id === 'number') {
        const entry = this.pending.get(parsed.id)
        if (!entry) return
        this.pending.delete(parsed.id)
        clearTimeout(entry.timer)
        if (parsed.error) {
          entry.reject(
            new Error(
              `CDP error${parsed.error.code !== undefined ? ` (${parsed.error.code})` : ''}: ${parsed.error.message ?? 'unknown'}`,
            ),
          )
        } else {
          entry.resolve(parsed.result)
        }
        return
      }
      if (typeof parsed.method === 'string') {
        for (const listener of this.eventListeners) {
          try {
            listener({
              method: parsed.method,
              params: parsed.params,
              sessionId: parsed.sessionId,
            })
          } catch {
            // Ignore observer errors
          }
        }
      }
    })

    const onDisconnect = () => {
      if (this.closed) return
      this.closed = true
      for (const [id, entry] of this.pending) {
        this.pending.delete(id)
        clearTimeout(entry.timer)
        entry.reject(new Error('CDP WebSocket connection closed unexpectedly.'))
      }
    }
    this.ws.addEventListener('close', onDisconnect)
    this.ws.addEventListener('error', onDisconnect)
  }

  static async connect(
    wsUrl: string,
    options?: {
      createWebSocket?: (url: string) => WebSocketLike
      timeoutMs?: number
      signal?: AbortSignal
    },
  ): Promise<CdpConnection> {
    options?.signal?.throwIfAborted()
    const factory =
      options?.createWebSocket ??
      ((url: string) => new (globalThis.WebSocket as unknown as new (u: string) => WebSocketLike)(url))
    const ws = factory(wsUrl)
    const timeoutMs = options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
    await new Promise<void>((resolve, reject) => {
      if (ws.readyState === 1) {
        resolve()
        return
      }
      const timer = setTimeout(() => {
        ws.close()
        reject(new Error(`Timed out connecting to CDP WebSocket (${wsUrl}).`))
      }, timeoutMs)
      const onAbort = () => {
        clearTimeout(timer)
        ws.close()
        reject(options?.signal?.reason ?? new Error('Aborted connecting to CDP WebSocket.'))
      }
      options?.signal?.addEventListener('abort', onAbort, { once: true })
      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer)
          options?.signal?.removeEventListener('abort', onAbort)
          resolve()
        },
        { once: true },
      )
      ws.addEventListener(
        'error',
        ev => {
          clearTimeout(timer)
          options?.signal?.removeEventListener('abort', onAbort)
          reject(new Error(`Failed to open CDP WebSocket (${wsUrl})${ev.message ? `: ${ev.message}` : ''}`))
        },
        { once: true },
      )
    })
    return new CdpConnection(wsUrl, ws, timeoutMs)
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === 1
  }

  onEvent(
    listener: (msg: { method: string; params?: Record<string, unknown>; sessionId?: string }) => void,
  ): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  async send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    options?: { sessionId?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    options?.signal?.throwIfAborted()
    if (!this.isOpen) {
      throw new Error('CDP connection is not open.')
    }
    const id = this.nextId++
    const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const entry = this.pending.get(id)
        if (entry) {
          this.pending.delete(id)
          clearTimeout(entry.timer)
        }
        reject(options?.signal?.reason ?? new Error(`CDP command ${method} aborted.`))
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        options?.signal?.removeEventListener('abort', onAbort)
        reject(new Error(`CDP command "${method}" timed out after ${timeoutMs} ms.`))
      }, timeoutMs)
      options?.signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve: val => {
          options?.signal?.removeEventListener('abort', onAbort)
          resolve(val as T)
        },
        reject: err => {
          options?.signal?.removeEventListener('abort', onAbort)
          reject(err)
        },
        timer,
      })
      this.ws.send(
        JSON.stringify({
          id,
          method,
          ...(params ? { params } : {}),
          ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
        }),
      )
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(new Error('CDP connection closed.'))
    }
    try {
      this.ws.close()
    } catch {
      // Ignore close error
    }
  }
}

/** Injected script producing a compact, token-efficient interactive DOM + text snapshot with stable `@eN` refs. */
function buildDomSnapshotScript(maxElements: number, maxTextChars: number, rootSelector?: string): string {
  return `(() => {
    const root = ${rootSelector ? `document.querySelector(${JSON.stringify(rootSelector)})` : 'document.body || document.documentElement'};
    if (!root) {
      return {
        url: String(location.href || ''),
        title: String(document.title || ''),
        textExcerpt: '(target root selector not found)',
        elements: [],
      };
    }
    for (const old of document.querySelectorAll('[data-qoder-browser-ref]')) {
      old.removeAttribute('data-qoder-browser-ref');
    }
    const isVisible = (el) => {
      if (!(el instanceof Element)) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 1 && rect.height > 1;
    };
    const interactiveSel = [
      'a[href]',
      'button',
      'input:not([type="hidden"])',
      'textarea',
      'select',
      'summary',
      '[contenteditable="true"]',
      '[role="button"]',
      '[role="link"]',
      '[role="tab"]',
      '[role="menuitem"]',
      '[role="checkbox"]',
      '[role="switch"]',
      '[role="combobox"]',
      '[role="option"]',
      '[role="textbox"]',
      '[role="searchbox"]'
    ].join(',');
    const candidates = Array.from(root.querySelectorAll(interactiveSel));
    const elements = [];
    let idx = 1;
    for (const el of candidates) {
      if (elements.length >= ${Math.max(1, Math.min(200, maxElements))}) break;
      if (!isVisible(el)) continue;
      const ref = 'e' + (idx++);
      el.setAttribute('data-qoder-browser-ref', ref);
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || undefined;
      const type = el.getAttribute('type') || undefined;
      const aria = el.getAttribute('aria-label') || el.getAttribute('title') || '';
      const rawText = (aria || el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
      const placeholder = el.getAttribute('placeholder') || undefined;
      const href = tag === 'a' ? (el.getAttribute('href') || undefined) : undefined;
      let value = undefined;
      if ('value' in el && typeof el.value === 'string' && type !== 'password') {
        value = el.value.slice(0, 100);
      } else if (type === 'password' && 'value' in el && el.value) {
        value = '••••••••';
      }
      const disabled = el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true' || undefined;
      elements.push({
        ref,
        tag,
        ...(role ? { role } : {}),
        ...(type ? { type } : {}),
        text: rawText || placeholder || tag,
        ...(value ? { value } : {}),
        ...(href ? { href: href.slice(0, 160) } : {}),
        ...(placeholder ? { placeholder: placeholder.slice(0, 80) } : {}),
        ...(disabled ? { disabled: true } : {}),
      });
    }
    const rawBodyText = (root.innerText || root.textContent || '')
      .split(/\\n+/)
      .map(line => line.replace(/\\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\\n')
      .slice(0, ${Math.max(200, Math.min(20_000, maxTextChars))});
    return {
      url: String(location.href || ''),
      title: String(document.title || ''),
      textExcerpt: rawBodyText,
      elements,
    };
  })()`
}

function buildResolveElementExpr(refOrSelector: string): string {
  const trimmed = refOrSelector.trim()
  const refMatch = /^@?(e\d+)$/i.exec(trimmed)
  if (refMatch) {
    const normRef = refMatch[1]!.toLowerCase()
    return `document.querySelector('[data-qoder-browser-ref="${normRef}"]')`
  }
  return `document.querySelector(${JSON.stringify(trimmed)})`
}

export function formatSnapshotMarkdown(snap: PageDomSnapshot): string {
  const lines: string[] = [
    `URL: ${snap.url || 'about:blank'}`,
    `Title: ${snap.title || '(untitled)'}`,
  ]
  if (snap.ssoLikely) {
    lines.push(
      `⚠️ SSO / Login Guard Detected: Current URL or title looks like an authentication/SSO gateway. If automated credentials are unavailable, run \`local_browser\` with \`action: "open_login"\` (or tell the user to run \`/browser login\`) to complete SSO in a visible host browser window — the login session will persist in ~/.dsh/qoder-browser-profile.`,
    )
  }
  if (snap.elements.length > 0) {
    lines.push('', `Interactive Elements (${snap.elements.length}):`)
    for (const el of snap.elements) {
      const attrs: string[] = [el.tag]
      if (el.role) attrs.push(`role=${el.role}`)
      if (el.type) attrs.push(`type=${el.type}`)
      if (el.disabled) attrs.push('disabled')
      const extra: string[] = []
      if (el.value !== undefined && el.value !== '') extra.push(`value=${JSON.stringify(el.value)}`)
      if (el.placeholder) extra.push(`placeholder=${JSON.stringify(el.placeholder)}`)
      if (el.href) extra.push(`href=${JSON.stringify(el.href)}`)
      lines.push(
        `  [@${el.ref}] <${attrs.join(' ')}> ${JSON.stringify(el.text)}${extra.length ? ` (${extra.join(', ')})` : ''}`,
      )
    }
  } else {
    lines.push('', 'Interactive Elements: (none visible)')
  }
  if (snap.textExcerpt) {
    lines.push('', 'Visible Page Text:', snap.textExcerpt)
  }
  return lines.join('\n')
}

export class LocalBrowserManager {
  readonly profileDir: string
  private readonly explicitExecutable?: string
  private readonly fetchImpl: typeof fetch
  private readonly createWebSocket?: (url: string) => WebSocketLike
  private readonly commandTimeoutMs: number
  private configuredExternalCdpUrl: string | undefined

  private child: ChildProcess | null = null
  private cdp: CdpConnection | null = null
  private mode: LocalBrowserMode = 'stopped'
  private executablePath: string | null = null
  private activeTargetId: string | null = null
  private readonly attachedSessions = new Map<string, string>() // targetId -> cdp sessionId
  private readonly allowedHosts = new Set<string>()
  private readonly sessionApprovedHosts = new Map<string, Set<string>>() // dsh sessionId -> hostnames
  private lifecycleLock: Promise<void> = Promise.resolve()

  constructor(options: LocalBrowserManagerOptions = {}) {
    this.profileDir = options.profileDir ?? defaultBrowserProfileDir()
    this.explicitExecutable = options.executablePath
    this.configuredExternalCdpUrl =
      options.cdpUrl?.trim() || process.env[BROWSER_CDP_URL_ENV_KEY]?.trim() || undefined
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.createWebSocket = options.createWebSocket
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
    for (const pat of parseAllowedHostPatterns(options.allowHosts)) {
      this.allowedHosts.add(pat)
    }
  }

  addAllowedHostPattern(pattern: string): void {
    const clean = pattern.trim().toLowerCase()
    if (clean) this.allowedHosts.add(clean)
  }

  approveHostForSession(sessionId: string, hostname: string): void {
    const host = hostname.trim().toLowerCase()
    if (!host) return
    let set = this.sessionApprovedHosts.get(sessionId)
    if (!set) {
      set = new Set()
      this.sessionApprovedHosts.set(sessionId, set)
    }
    set.add(host)
  }

  isHostTrusted(hostname: string, sessionId?: string): boolean {
    const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
    if (!host) return false
    for (const pattern of this.allowedHosts) {
      if (matchesHostPattern(host, pattern)) return true
    }
    if (sessionId) {
      const approved = this.sessionApprovedHosts.get(sessionId)
      if (approved?.has(host)) return true
    }
    return false
  }

  private async withLifecycleLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lifecycleLock
    let release!: () => void
    this.lifecycleLock = new Promise<void>(resolve => {
      release = resolve
    })
    await prev.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
    }
  }

  private async resolveExternalWsEndpoint(endpoint: string, signal?: AbortSignal): Promise<string> {
    const trimmed = endpoint.trim()
    if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
      return trimmed
    }
    const base = trimmed.replace(/\/+$/, '')
    const versionUrl = base.endsWith('/json/version') ? base : `${base}/json/version`
    const res = await this.fetchImpl(versionUrl, { signal })
    if (!res.ok) {
      throw new Error(`Failed to query CDP /json/version from "${versionUrl}" (HTTP ${res.status}).`)
    }
    const info = (await res.json()) as { webSocketDebuggerUrl?: string }
    if (!info?.webSocketDebuggerUrl) {
      throw new Error(`CDP endpoint "${versionUrl}" did not return webSocketDebuggerUrl.`)
    }
    return info.webSocketDebuggerUrl
  }

  async connectExternalCdp(endpoint: string, signal?: AbortSignal): Promise<LocalBrowserStatusSummary> {
    await this.withLifecycleLock(async () => {
      await this.shutdownInternal()
      const wsUrl = await this.resolveExternalWsEndpoint(endpoint, signal)
      this.cdp = await CdpConnection.connect(wsUrl, {
        createWebSocket: this.createWebSocket,
        timeoutMs: this.commandTimeoutMs,
        signal,
      })
      this.configuredExternalCdpUrl = endpoint.trim()
      this.mode = 'external-cdp'
      this.executablePath = null
      this.attachedSessions.clear()
      this.activeTargetId = null
    })
    await this.ensureActivePageSession(signal)
    return this.getStatus(signal)
  }

  async disconnectExternalCdp(): Promise<void> {
    await this.withLifecycleLock(async () => {
      this.configuredExternalCdpUrl = process.env[BROWSER_CDP_URL_ENV_KEY]?.trim() || undefined
      await this.shutdownInternal()
    })
  }

  private async ensureLaunched(
    options: { headed?: boolean; signal?: AbortSignal } = {},
  ): Promise<CdpConnection> {
    return this.withLifecycleLock(async () => {
      const wantHeaded = options.headed === true
      if (this.cdp?.isOpen) {
        // If caller explicitly requested a visible headed window for SSO login while running headless,
        // gracefully close the headless process and relaunch headed on the exact same persistent profile!
        if (wantHeaded && this.mode === 'persistent-headless') {
          await this.shutdownInternal()
        } else {
          return this.cdp
        }
      }

      if (this.configuredExternalCdpUrl && !wantHeaded) {
        const wsUrl = await this.resolveExternalWsEndpoint(this.configuredExternalCdpUrl, options.signal)
        this.cdp = await CdpConnection.connect(wsUrl, {
          createWebSocket: this.createWebSocket,
          timeoutMs: this.commandTimeoutMs,
          signal: options.signal,
        })
        this.mode = 'external-cdp'
        this.attachedSessions.clear()
        return this.cdp
      }

      const exe = detectLocalChromiumExecutable(this.explicitExecutable)
      if (!exe) {
        throw new Error(
          `未在本机检测到可用的 Chrome / Edge / Chromium 浏览器。请安装 Google Chrome 或 Microsoft Edge，或在 ~/.dsh/.env 中配置 ${BROWSER_EXECUTABLE_ENV_KEY}=/path/to/chrome（或配置 ${BROWSER_CDP_URL_ENV_KEY}=http://127.0.0.1:9222）。`,
        )
      }

      await mkdir(this.profileDir, { recursive: true })
      const activePortFile = path.join(this.profileDir, 'DevToolsActivePort')
      await rm(activePortFile, { force: true }).catch(() => {})

      const args = [
        `--user-data-dir=${this.profileDir}`,
        '--remote-debugging-port=0',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        '--disable-popup-blocking',
        '--window-size=1440,900',
        ...(wantHeaded ? [] : ['--headless=new', '--hide-scrollbars']),
        'about:blank',
      ]

      const proc = spawn(exe, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        detached: false,
      })

      let stderrLog = ''
      const wsFromStderr = new Promise<string>((resolve, reject) => {
        const onData = (chunk: Buffer) => {
          stderrLog += chunk.toString('utf8')
          const match = /DevTools listening on (ws:\/\/[^\s\r\n]+)/.exec(stderrLog)
          if (match?.[1]) {
            proc.stderr?.off('data', onData)
            resolve(match[1])
          }
        }
        proc.stderr?.on('data', onData)
        proc.once('error', err => reject(err))
        proc.once('exit', (code, sig) => {
          reject(
            new Error(
              `本机浏览器进程提前退出（code=${code ?? 'null'}, signal=${sig ?? 'null'}）。若该 Profile 目录被其他窗口占用，请先执行 /browser close 或关闭旧窗口。\n${stderrLog.slice(-400)}`,
            ),
          )
        })
      })

      const wsFromPortFile = (async (): Promise<string> => {
        for (let i = 0; i < 60; i++) {
          options.signal?.throwIfAborted()
          await sleep(100)
          if (existsSync(activePortFile)) {
            const raw = await readFile(activePortFile, 'utf8').catch(() => '')
            const lines = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
            if (lines.length >= 2 && /^\d+$/.test(lines[0]!)) {
              const port = lines[0]!
              const wsPath = lines[1]!.startsWith('/') ? lines[1]! : `/${lines[1]!}`
              return `ws://127.0.0.1:${port}${wsPath}`
            }
          }
        }
        throw new Error('Timed out waiting for DevToolsActivePort.')
      })()

      let wsUrl: string
      try {
        wsUrl = await Promise.race([wsFromStderr, wsFromPortFile])
      } catch (err) {
        try {
          proc.kill('SIGTERM')
        } catch {
          // Ignore
        }
        throw err
      }

      const conn = await CdpConnection.connect(wsUrl, {
        createWebSocket: this.createWebSocket,
        timeoutMs: this.commandTimeoutMs,
        signal: options.signal,
      })
      this.child = proc
      this.cdp = conn
      this.executablePath = exe
      this.mode = wantHeaded ? 'persistent-headed' : 'persistent-headless'
      this.attachedSessions.clear()
      this.activeTargetId = null

      proc.once('exit', () => {
        if (this.child === proc) {
          this.child = null
          this.cdp?.close()
          this.cdp = null
          this.mode = 'stopped'
          this.activeTargetId = null
          this.attachedSessions.clear()
        }
      })

      return conn
    })
  }

  private async listPageTargets(
    conn: CdpConnection,
    signal?: AbortSignal,
  ): Promise<Array<{ targetId: string; type: string; title: string; url: string }>> {
    const res = await conn.send<{
      targetInfos?: Array<{ targetId: string; type: string; title: string; url: string }>
    }>('Target.getTargets', undefined, { signal })
    return (res.targetInfos ?? []).filter(t => t.type === 'page')
  }

  private async attachPageTarget(
    conn: CdpConnection,
    targetId: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const existing = this.attachedSessions.get(targetId)
    if (existing) return existing
    const res = await conn.send<{ sessionId: string }>(
      'Target.attachToTarget',
      { targetId, flatten: true },
      { signal },
    )
    const sessionId = res.sessionId
    this.attachedSessions.set(targetId, sessionId)
    await conn.send('Page.enable', undefined, { sessionId, signal }).catch(() => {})
    await conn.send('Runtime.enable', undefined, { sessionId, signal }).catch(() => {})
    return sessionId
  }

  private async ensureActivePageSession(
    signal?: AbortSignal,
    options?: { headed?: boolean; createNewTab?: boolean },
  ): Promise<{ conn: CdpConnection; targetId: string; sessionId: string }> {
    const conn = await this.ensureLaunched({ headed: options?.headed, signal })
    const pages = await this.listPageTargets(conn, signal)

    if (options?.createNewTab || pages.length === 0) {
      const created = await conn.send<{ targetId: string }>(
        'Target.createTarget',
        { url: 'about:blank' },
        { signal },
      )
      this.activeTargetId = created.targetId
      const sessionId = await this.attachPageTarget(conn, created.targetId, signal)
      return { conn, targetId: created.targetId, sessionId }
    }

    const activeExists =
      this.activeTargetId !== null && pages.some(p => p.targetId === this.activeTargetId)
    const chosenId = activeExists ? this.activeTargetId! : pages[0]!.targetId
    this.activeTargetId = chosenId
    const sessionId = await this.attachPageTarget(conn, chosenId, signal)
    return { conn, targetId: chosenId, sessionId }
  }

  async getStatus(signal?: AbortSignal): Promise<LocalBrowserStatusSummary> {
    if (!this.cdp?.isOpen) {
      return {
        mode: 'stopped',
        running: false,
        headed: false,
        executablePath: detectLocalChromiumExecutable(this.explicitExecutable),
        profileDir: this.profileDir,
        cdpEndpoint: this.configuredExternalCdpUrl ?? null,
        activeTargetId: null,
        activeUrl: null,
        activeTitle: null,
        tabs: [],
        allowedHosts: [...this.allowedHosts],
      }
    }
    const pages = await this.listPageTargets(this.cdp, signal).catch(() => [])
    const activeId =
      this.activeTargetId && pages.some(p => p.targetId === this.activeTargetId)
        ? this.activeTargetId
        : (pages[0]?.targetId ?? null)
    this.activeTargetId = activeId
    const tabs: LocalBrowserTabInfo[] = pages.map(p => ({
      targetId: p.targetId,
      title: p.title || '',
      url: p.url || 'about:blank',
      active: p.targetId === activeId,
    }))
    const activeTab = tabs.find(t => t.active)
    return {
      mode: this.mode,
      running: true,
      headed: this.mode === 'persistent-headed' || this.mode === 'external-cdp',
      executablePath: this.executablePath ?? detectLocalChromiumExecutable(this.explicitExecutable),
      profileDir: this.profileDir,
      cdpEndpoint: this.cdp.wsUrl,
      activeTargetId: activeId,
      activeUrl: activeTab?.url ?? null,
      activeTitle: activeTab?.title ?? null,
      tabs,
      allowedHosts: [...this.allowedHosts],
    }
  }

  async openLoginWindow(url?: string, signal?: AbortSignal): Promise<PageDomSnapshot> {
    const targetUrl = url ? validateNavigableUrl(url).toString() : undefined
    const { conn, targetId, sessionId } = await this.ensureActivePageSession(signal, {
      headed: true,
    })
    await conn.send('Target.activateTarget', { targetId }, { signal }).catch(() => {})
    if (targetUrl) {
      await this.navigateSession(conn, sessionId, targetUrl, 1_200, signal)
    }
    return this.captureDomSnapshot(
      DEFAULT_SNAPSHOT_MAX_ELEMENTS,
      DEFAULT_SNAPSHOT_MAX_TEXT_CHARS,
      undefined,
      signal,
    )
  }

  private async navigateSession(
    conn: CdpConnection,
    sessionId: string,
    targetUrl: string,
    settleMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const loadDone = new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        off()
        resolve()
      }, 15_000)
      const off = conn.onEvent(ev => {
        if (
          ev.sessionId === sessionId &&
          (ev.method === 'Page.loadEventFired' || ev.method === 'Page.domContentLoadedEventFired')
        ) {
          clearTimeout(timer)
          off()
          resolve()
        }
      })
    })
    const navRes = await conn.send<{ errorText?: string }>(
      'Page.navigate',
      { url: targetUrl },
      { sessionId, signal },
    )
    if (navRes.errorText && navRes.errorText !== 'net::ERR_ABORTED') {
      throw new Error(`Browser navigation to "${targetUrl}" failed: ${navRes.errorText}`)
    }
    await loadDone
    if (settleMs > 0) {
      await sleep(Math.min(settleMs, 10_000), undefined, { signal }).catch(() => {})
    }
  }

  async navigate(
    rawUrl: string,
    options?: { newTab?: boolean; waitMs?: number; headed?: boolean; signal?: AbortSignal },
  ): Promise<PageDomSnapshot> {
    const parsed = validateNavigableUrl(rawUrl)
    const { conn, sessionId } = await this.ensureActivePageSession(options?.signal, {
      headed: options?.headed,
      createNewTab: options?.newTab,
    })
    await this.navigateSession(
      conn,
      sessionId,
      parsed.toString(),
      options?.waitMs ?? 600,
      options?.signal,
    )
    return this.captureDomSnapshot(
      DEFAULT_SNAPSHOT_MAX_ELEMENTS,
      DEFAULT_SNAPSHOT_MAX_TEXT_CHARS,
      undefined,
      options?.signal,
    )
  }

  private async evaluateJson<T>(
    conn: CdpConnection,
    sessionId: string,
    expression: string,
    signal?: AbortSignal,
  ): Promise<T> {
    const res = await conn.send<{
      result?: { type?: string; value?: unknown; description?: string }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }>(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
      },
      { sessionId, signal },
    )
    if (res.exceptionDetails) {
      const detail =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'JavaScript evaluation failed'
      throw new Error(detail)
    }
    return res.result?.value as T
  }

  async captureDomSnapshot(
    maxElements = DEFAULT_SNAPSHOT_MAX_ELEMENTS,
    maxTextChars = DEFAULT_SNAPSHOT_MAX_TEXT_CHARS,
    selector?: string,
    signal?: AbortSignal,
  ): Promise<PageDomSnapshot> {
    const { conn, sessionId } = await this.ensureActivePageSession(signal)
    const raw = await this.evaluateJson<{
      url: string
      title: string
      textExcerpt: string
      elements: InteractiveElementSnapshot[]
    }>(conn, sessionId, buildDomSnapshotScript(maxElements, maxTextChars, selector), signal)
    const url = raw?.url ?? ''
    const title = raw?.title ?? ''
    const ssoLikely =
      SSO_HINT_PATTERN.test(url) ||
      /(?:单点登录|统一身份认证|扫码登录|Sign\s*In|Single\s*Sign-On|SSO\s*Login)/i.test(title)
    return {
      url,
      title,
      ssoLikely,
      textExcerpt: raw?.textExcerpt ?? '',
      elements: raw?.elements ?? [],
    }
  }

  async click(
    target: string,
    options?: { waitMs?: number; signal?: AbortSignal },
  ): Promise<PageDomSnapshot> {
    if (!target.trim()) throw new ToolArgsError(['target (e.g. "@e1" or CSS selector) is required'])
    const { conn, sessionId } = await this.ensureActivePageSession(options?.signal)
    const expr = `(() => {
      const el = ${buildResolveElementExpr(target)};
      if (!el) return { ok: false, reason: 'Element not found. Run snapshot again to refresh @eN refs.' };
      el.scrollIntoView({ block: 'center', inline: 'center' });
      if (typeof el.focus === 'function') el.focus();
      el.click();
      return { ok: true, tag: el.tagName.toLowerCase(), text: (el.innerText || el.textContent || '').trim().slice(0, 80) };
    })()`
    const res = await this.evaluateJson<{ ok: boolean; reason?: string }>(
      conn,
      sessionId,
      expr,
      options?.signal,
    )
    if (!res?.ok) {
      throw new Error(res?.reason ?? `Could not click "${target}".`)
    }
    await sleep(Math.min(options?.waitMs ?? 450, 10_000), undefined, {
      signal: options?.signal,
    }).catch(() => {})
    return this.captureDomSnapshot(
      DEFAULT_SNAPSHOT_MAX_ELEMENTS,
      DEFAULT_SNAPSHOT_MAX_TEXT_CHARS,
      undefined,
      options?.signal,
    )
  }

  async fill(
    target: string,
    value: string,
    options?: { submit?: boolean; waitMs?: number; signal?: AbortSignal },
  ): Promise<PageDomSnapshot> {
    if (!target.trim()) throw new ToolArgsError(['target (e.g. "@e2" or CSS selector) is required'])
    const { conn, sessionId } = await this.ensureActivePageSession(options?.signal)
    const expr = `(() => {
      const el = ${buildResolveElementExpr(target)};
      if (!el) return { ok: false, reason: 'Element not found. Run snapshot again to refresh @eN refs.' };
      el.scrollIntoView({ block: 'center', inline: 'center' });
      if (typeof el.focus === 'function') el.focus();
      const val = ${JSON.stringify(value)};
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(el, val);
        else el.value = val;
      } else if (el.isContentEditable) {
        el.textContent = val;
      } else {
        return { ok: false, reason: 'Target element is not an input, textarea, or contenteditable.' };
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (${options?.submit === true ? 'true' : 'false'}) {
        if (el.form && typeof el.form.requestSubmit === 'function') {
          el.form.requestSubmit();
        } else {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
          el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }));
        }
      }
      return { ok: true };
    })()`
    const res = await this.evaluateJson<{ ok: boolean; reason?: string }>(
      conn,
      sessionId,
      expr,
      options?.signal,
    )
    if (!res?.ok) {
      throw new Error(res?.reason ?? `Could not fill "${target}".`)
    }
    if (options?.submit || (options?.waitMs ?? 0) > 0) {
      await sleep(Math.min(options?.waitMs ?? 500, 10_000), undefined, {
        signal: options?.signal,
      }).catch(() => {})
    }
    return this.captureDomSnapshot(
      DEFAULT_SNAPSHOT_MAX_ELEMENTS,
      DEFAULT_SNAPSHOT_MAX_TEXT_CHARS,
      undefined,
      options?.signal,
    )
  }

  async selectOption(
    target: string,
    optionValueOrLabel: string,
    signal?: AbortSignal,
  ): Promise<PageDomSnapshot> {
    if (!target.trim()) throw new ToolArgsError(['target is required for select'])
    const { conn, sessionId } = await this.ensureActivePageSession(signal)
    const expr = `(() => {
      const el = ${buildResolveElementExpr(target)};
      if (!(el instanceof HTMLSelectElement)) {
        return { ok: false, reason: 'Target element is not a <select> element.' };
      }
      const needle = ${JSON.stringify(optionValueOrLabel)};
      const opt = Array.from(el.options).find(o => o.value === needle || (o.textContent || '').trim() === needle);
      if (!opt) return { ok: false, reason: 'Option not found in <select>.' };
      el.value = opt.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, selected: opt.value };
    })()`
    const res = await this.evaluateJson<{ ok: boolean; reason?: string }>(
      conn,
      sessionId,
      expr,
      signal,
    )
    if (!res?.ok) throw new Error(res?.reason ?? `Could not select option on "${target}".`)
    return this.captureDomSnapshot(
      DEFAULT_SNAPSHOT_MAX_ELEMENTS,
      DEFAULT_SNAPSHOT_MAX_TEXT_CHARS,
      undefined,
      signal,
    )
  }

  async pressKey(key: string, signal?: AbortSignal): Promise<PageDomSnapshot> {
    const trimmed = key.trim()
    if (!trimmed) throw new ToolArgsError(['key is required for press'])
    const { conn, sessionId } = await this.ensureActivePageSession(signal)
    await conn.send(
      'Input.dispatchKeyEvent',
      {
        type: 'keyDown',
        key: trimmed,
        text: trimmed.length === 1 ? trimmed : undefined,
      },
      { sessionId, signal },
    )
    await conn.send(
      'Input.dispatchKeyEvent',
      {
        type: 'keyUp',
        key: trimmed,
      },
      { sessionId, signal },
    )
    await sleep(250, undefined, { signal }).catch(() => {})
    return this.captureDomSnapshot(
      DEFAULT_SNAPSHOT_MAX_ELEMENTS,
      DEFAULT_SNAPSHOT_MAX_TEXT_CHARS,
      undefined,
      signal,
    )
  }

  async scroll(
    direction: 'down' | 'up' | 'top' | 'bottom' = 'down',
    amount = 650,
    signal?: AbortSignal,
  ): Promise<PageDomSnapshot> {
    const { conn, sessionId } = await this.ensureActivePageSession(signal)
    const expr = `(() => {
      const amt = ${Math.max(50, Math.min(5000, amount))};
      const dir = ${JSON.stringify(direction)};
      if (dir === 'top') window.scrollTo({ top: 0 });
      else if (dir === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight });
      else window.scrollBy({ top: dir === 'up' ? -amt : amt });
      return { y: Math.round(window.scrollY), h: Math.round(document.documentElement.scrollHeight) };
    })()`
    await this.evaluateJson(conn, sessionId, expr, signal)
    await sleep(180, undefined, { signal }).catch(() => {})
    return this.captureDomSnapshot(
      DEFAULT_SNAPSHOT_MAX_ELEMENTS,
      DEFAULT_SNAPSHOT_MAX_TEXT_CHARS,
      undefined,
      signal,
    )
  }

  async waitFor(
    options: { selector?: string; text?: string; timeoutMs?: number },
    signal?: AbortSignal,
  ): Promise<PageDomSnapshot> {
    const { conn, sessionId } = await this.ensureActivePageSession(signal)
    const deadline = Date.now() + Math.max(200, Math.min(30_000, options.timeoutMs ?? 5_000))
    if (!options.selector && !options.text) {
      await sleep(Math.min(options.timeoutMs ?? 1_000, 10_000), undefined, { signal })
    } else {
      while (Date.now() < deadline) {
        signal?.throwIfAborted()
        const matched = await this.evaluateJson<boolean>(
          conn,
          sessionId,
          `(() => {
            ${options.selector ? `if (!document.querySelector(${JSON.stringify(options.selector)})) return false;` : ''}
            ${options.text ? `if (!((document.body && document.body.innerText) || '').includes(${JSON.stringify(options.text)})) return false;` : ''}
            return true;
          })()`,
          signal,
        )
        if (matched) break
        await sleep(200, undefined, { signal })
      }
    }
    return this.captureDomSnapshot(
      DEFAULT_SNAPSHOT_MAX_ELEMENTS,
      DEFAULT_SNAPSHOT_MAX_TEXT_CHARS,
      undefined,
      signal,
    )
  }

  async evaluate(expression: string, signal?: AbortSignal): Promise<{ valueText: string; url: string; title: string }> {
    const safeExpr = validateSafeEvaluateExpression(expression)
    const { conn, sessionId } = await this.ensureActivePageSession(signal)
    const res = await this.evaluateJson<{ url: string; title: string; output: string }>(
      conn,
      sessionId,
      `(async () => {
        const val = await (${safeExpr});
        let output;
        try {
          output = typeof val === 'string' ? val : JSON.stringify(val, null, 2);
        } catch {
          output = String(val);
        }
        return {
          url: String(location.href || ''),
          title: String(document.title || ''),
          output: String(output ?? 'undefined').slice(0, 12000),
        };
      })()`,
      signal,
    )
    return {
      url: res?.url ?? '',
      title: res?.title ?? '',
      valueText: res?.output ?? 'undefined',
    }
  }

  async captureScreenshotPng(
    options?: { fullPage?: boolean; signal?: AbortSignal },
  ): Promise<{ pngBytes: Uint8Array; url: string; title: string }> {
    const { conn, sessionId } = await this.ensureActivePageSession(options?.signal)
    const meta = await this.evaluateJson<{ url: string; title: string }>(
      conn,
      sessionId,
      `({ url: String(location.href || ''), title: String(document.title || '') })`,
      options?.signal,
    )
    const shot = await conn.send<{ data: string }>(
      'Page.captureScreenshot',
      {
        format: 'png',
        ...(options?.fullPage ? { captureBeyondViewport: true } : {}),
      },
      { sessionId, signal: options?.signal },
    )
    if (!shot?.data) throw new Error('Browser did not return screenshot image data.')
    return {
      pngBytes: new Uint8Array(Buffer.from(shot.data, 'base64')),
      url: meta?.url ?? '',
      title: meta?.title ?? '',
    }
  }

  async switchTab(targetIdOrIndex: string, signal?: AbortSignal): Promise<LocalBrowserStatusSummary> {
    if (!this.cdp?.isOpen) throw new Error('Local browser is not running.')
    const pages = await this.listPageTargets(this.cdp, signal)
    const idx = /^\d+$/.test(targetIdOrIndex.trim()) ? Number(targetIdOrIndex.trim()) : -1
    const match =
      (idx >= 0 && idx < pages.length ? pages[idx] : undefined) ??
      pages.find(p => p.targetId === targetIdOrIndex.trim() || p.targetId.startsWith(targetIdOrIndex.trim()))
    if (!match) {
      throw new Error(`No browser tab matches "${targetIdOrIndex}".`)
    }
    this.activeTargetId = match.targetId
    await this.attachPageTarget(this.cdp, match.targetId, signal)
    await this.cdp.send('Target.activateTarget', { targetId: match.targetId }, { signal }).catch(() => {})
    return this.getStatus(signal)
  }

  async closeTab(targetId?: string, signal?: AbortSignal): Promise<LocalBrowserStatusSummary> {
    if (!this.cdp?.isOpen) return this.getStatus(signal)
    const id = targetId?.trim() || this.activeTargetId
    if (!id) return this.getStatus(signal)
    await this.cdp.send('Target.closeTarget', { targetId: id }, { signal }).catch(() => {})
    this.attachedSessions.delete(id)
    if (this.activeTargetId === id) this.activeTargetId = null
    return this.getStatus(signal)
  }

  private async shutdownInternal(): Promise<void> {
    const conn = this.cdp
    const proc = this.child
    const wasExternal = this.mode === 'external-cdp'
    this.cdp = null
    this.child = null
    this.mode = 'stopped'
    this.activeTargetId = null
    this.attachedSessions.clear()

    if (conn) {
      if (!wasExternal && conn.isOpen) {
        await conn.send('Browser.close', undefined, { timeoutMs: 1_500 }).catch(() => {})
      }
      conn.close()
    }
    if (proc && proc.exitCode === null && !proc.killed) {
      try {
        proc.kill('SIGTERM')
      } catch {
        // Ignore
      }
      await Promise.race([
        new Promise<void>(resolve => proc.once('exit', () => resolve())),
        sleep(1_500),
      ])
      if (proc.exitCode === null) {
        try {
          proc.kill('SIGKILL')
        } catch {
          // Ignore
        }
      }
    }
  }

  async close(): Promise<void> {
    await this.withLifecycleLock(async () => {
      await this.shutdownInternal()
    })
  }
}

interface AttachmentStoreLike {
  saveImage(input: {
    data: Uint8Array
    mediaType: 'image/png'
    name?: string
  }): Promise<{
    attachmentId: string
    mediaType: string
    bytes: number
    width: number
    height: number
    name?: string
  }>
}

const READ_ONLY_BROWSER_ACTIONS: ReadonlySet<string> = new Set([
  'status',
  'tabs',
  'snapshot',
  'screenshot',
  'scroll',
  'wait',
])

const LOCAL_BROWSER_ACTIONS = [
  'status',
  'open_login',
  'navigate',
  'snapshot',
  'click',
  'fill',
  'select',
  'press',
  'scroll',
  'wait',
  'evaluate',
  'screenshot',
  'tabs',
  'switch_tab',
  'close_tab',
  'close',
] as const

/**
 * Create the DSH `ToolDefinition` for `local_browser`, operable in both:
 *   - Phase 1 (`qoder-local` `self_hosted` sessions), and
 *   - Phase 2 (`qoder-cloud-workspace` hybrid sessions when `hostBrowserEnabled` is toggled on).
 */
export function createLocalBrowserToolDefinition(
  ctx: Context,
  manager: LocalBrowserManager,
): ToolDefinition {
  return defineTool({
    name: LOCAL_BROWSER_TOOL_NAME,
    host: 'independent',
    timeoutMs: 60_000,
    description: [
      'Operate a real Chromium/Chrome/Edge browser directly on the user’s LOCAL host machine to access corporate intranet / office-network / VPN / localhost web pages and reuse persistent SSO login sessions (~/.dsh/qoder-browser-profile or external CDP).',
      'Actions:',
      '- "navigate": open an http(s) URL from the host network and return an interactive DOM snapshot with @e1/@e2 refs.',
      '- "snapshot": inspect current page title, URL, visible text, and @e1/@e2 interactive element refs.',
      '- "click" / "fill" / "select" / "press" / "scroll" / "wait": interact with @eN refs or CSS selectors.',
      '- "screenshot": capture a PNG screenshot of the host browser tab (returned as an image when supported) + page summary.',
      '- "open_login": launch/switch the persistent profile into a visible desktop browser window so the user can scan corporate SSO / MFA QR codes.',
      '- "evaluate": evaluate a read/UI JavaScript expression on the active page (cookie/token exfiltration is blocked).',
      '- "status" / "tabs" / "switch_tab" / "close_tab" / "close": inspect or manage host browser tabs.',
    ].join('\n'),
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: LOCAL_BROWSER_ACTIONS,
        description: 'Browser operation to execute on the user’s host machine.',
      },
      url: {
        type: 'string',
        description: 'Target http:// or https:// URL for "navigate" or "open_login".',
      },
      target: {
        type: 'string',
        description:
          'Element ref from snapshot (e.g. "@e1" or "e1") or CSS selector for "click", "fill", or "select"; or tab ID/index for "switch_tab" / "close_tab".',
      },
      value: {
        type: 'string',
        description: 'Input text for "fill", option value/label for "select", or key name (e.g. "Enter") for "press".',
      },
      submit: {
        type: 'boolean',
        description: 'When true on "fill", submits the enclosing form / presses Enter after filling.',
      },
      expression: {
        type: 'string',
        description: 'JavaScript expression for "evaluate".',
      },
      selector: {
        type: 'string',
        description: 'Optional CSS selector scoping "snapshot" or waited on by "wait".',
      },
      text: {
        type: 'string',
        description: 'Optional visible text substring waited on by "wait".',
      },
      direction: {
        type: 'string',
        enum: ['down', 'up', 'top', 'bottom'] as const,
        description: 'Scroll direction for "scroll" (defaults to "down").',
      },
      amount: {
        type: 'integer',
        description: 'Pixel scroll distance for "scroll" (defaults to 650).',
      },
      fullPage: {
        type: 'boolean',
        description: 'Capture full scrollable page height on "screenshot".',
      },
      newTab: {
        type: 'boolean',
        description: 'Open URL in a new browser tab on "navigate".',
      },
      timeoutMs: {
        type: 'integer',
        description: 'Wait timeout in milliseconds for "navigate" or "wait".',
      },
      maxElements: {
        type: 'integer',
        description: 'Max interactive @eN elements returned by "snapshot" (default 60).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', required: true },
          summary: { type: 'string', required: true },
          url: { type: 'string' },
          title: { type: 'string' },
          image: {
            type: 'object',
            additionalProperties: false,
            properties: {
              attachmentId: { type: 'string', required: true },
              mediaType: { type: 'string', required: true },
              bytes: { type: 'integer', required: true },
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
              name: { type: 'string' },
            },
          },
        },
      },
      render(_args, value): ContentBlock[] {
        const blocks: ContentBlock[] = [{ type: 'text', text: value.summary }]
        if (value.image) {
          blocks.push({
            type: 'image',
            attachment: value.image as unknown as Extract<ContentBlock, { type: 'image' }>['attachment'],
          })
        }
        return blocks
      },
      presentationMeta(_args, value) {
        return {
          action: value.action,
          ...(value.url ? { url: value.url } : {}),
          ...(value.title ? { title: value.title } : {}),
        }
      },
    },
    isConcurrencySafe(args) {
      return args.action === 'status' || args.action === 'tabs'
    },
    presentCall(args) {
      const detail = args.url ?? args.target ?? args.value ?? ''
      return {
        card: 'generic',
        title: `🌐 Local Browser · ${args.action}${detail ? ` (${detail.slice(0, 72)})` : ''}`,
        kind: READ_ONLY_BROWSER_ACTIONS.has(args.action) ? 'read' : 'other',
      } as unknown as ReturnType<NonNullable<ToolDefinition['presentCall']>>
    },
    async execute(args, exec) {
      const sessionId = exec.agent ? String(exec.agent.id) : undefined
      switch (args.action) {
        case 'status':
        case 'tabs': {
          const st = await manager.getStatus(exec.signal)
          const tabLines = st.tabs.length
            ? st.tabs
                .map((t, i) => `  [${i}] ${t.active ? '* ' : '  '}${t.targetId.slice(0, 12)} | ${t.title || '(untitled)'} — ${t.url}`)
                .join('\n')
            : '  (no open tabs)'
          const text = [
            `Host Browser Mode: ${st.mode} (running=${st.running}, headed=${st.headed})`,
            `Executable: ${st.executablePath ?? '(not detected)'}`,
            `Persistent SSO Profile: ${st.profileDir}`,
            ...(st.cdpEndpoint ? [`CDP Endpoint: ${st.cdpEndpoint}`] : []),
            ...(st.allowedHosts.length ? [`Trusted Host Patterns: ${st.allowedHosts.join(', ')}`] : []),
            `Tabs (${st.tabs.length}):`,
            tabLines,
          ].join('\n')
          return {
            action: args.action,
            summary: text,
            ...(st.activeUrl ? { url: st.activeUrl } : {}),
            ...(st.activeTitle ? { title: st.activeTitle } : {}),
          }
        }

        case 'open_login': {
          if (args.url && sessionId) {
            const parsed = validateNavigableUrl(args.url)
            manager.approveHostForSession(sessionId, parsed.hostname)
          }
          const snap = await manager.openLoginWindow(args.url, exec.signal)
          return {
            action: 'open_login',
            url: snap.url,
            title: snap.title,
            summary: [
              `✅ Opened visible host browser window using persistent SSO profile (${manager.profileDir}).`,
              `The user can complete corporate SSO / QR login directly in the browser window; cookies will remain saved for subsequent headless or headed calls.`,
              '',
              formatSnapshotMarkdown(snap),
            ].join('\n'),
          }
        }

        case 'navigate': {
          if (!args.url) throw new ToolArgsError(['url is required for action="navigate"'])
          const parsed = validateNavigableUrl(args.url)
          if (sessionId) manager.approveHostForSession(sessionId, parsed.hostname)
          const snap = await manager.navigate(args.url, {
            newTab: args.newTab,
            waitMs: args.timeoutMs,
            signal: exec.signal,
          })
          return {
            action: 'navigate',
            url: snap.url,
            title: snap.title,
            summary: formatSnapshotMarkdown(snap),
          }
        }

        case 'snapshot': {
          const snap = await manager.captureDomSnapshot(
            args.maxElements ?? DEFAULT_SNAPSHOT_MAX_ELEMENTS,
            DEFAULT_SNAPSHOT_MAX_TEXT_CHARS,
            args.selector,
            exec.signal,
          )
          return {
            action: 'snapshot',
            url: snap.url,
            title: snap.title,
            summary: formatSnapshotMarkdown(snap),
          }
        }

        case 'click': {
          if (!args.target) throw new ToolArgsError(['target is required for action="click"'])
          const snap = await manager.click(args.target, {
            waitMs: args.timeoutMs,
            signal: exec.signal,
          })
          return {
            action: 'click',
            url: snap.url,
            title: snap.title,
            summary: formatSnapshotMarkdown(snap),
          }
        }

        case 'fill': {
          if (!args.target) throw new ToolArgsError(['target is required for action="fill"'])
          if (args.value === undefined) throw new ToolArgsError(['value is required for action="fill"'])
          const snap = await manager.fill(args.target, args.value, {
            submit: args.submit,
            waitMs: args.timeoutMs,
            signal: exec.signal,
          })
          return {
            action: 'fill',
            url: snap.url,
            title: snap.title,
            summary: formatSnapshotMarkdown(snap),
          }
        }

        case 'select': {
          if (!args.target || args.value === undefined) {
            throw new ToolArgsError(['target and value are required for action="select"'])
          }
          const snap = await manager.selectOption(args.target, args.value, exec.signal)
          return {
            action: 'select',
            url: snap.url,
            title: snap.title,
            summary: formatSnapshotMarkdown(snap),
          }
        }

        case 'press': {
          const key = args.value ?? args.target ?? ''
          if (!key) throw new ToolArgsError(['value (key name, e.g. "Enter") is required for action="press"'])
          const snap = await manager.pressKey(key, exec.signal)
          return {
            action: 'press',
            url: snap.url,
            title: snap.title,
            summary: formatSnapshotMarkdown(snap),
          }
        }

        case 'scroll': {
          const snap = await manager.scroll(args.direction ?? 'down', args.amount ?? 650, exec.signal)
          return {
            action: 'scroll',
            url: snap.url,
            title: snap.title,
            summary: formatSnapshotMarkdown(snap),
          }
        }

        case 'wait': {
          const snap = await manager.waitFor(
            {
              selector: args.selector ?? args.target,
              text: args.text ?? args.value,
              timeoutMs: args.timeoutMs,
            },
            exec.signal,
          )
          return {
            action: 'wait',
            url: snap.url,
            title: snap.title,
            summary: formatSnapshotMarkdown(snap),
          }
        }

        case 'evaluate': {
          if (!args.expression) throw new ToolArgsError(['expression is required for action="evaluate"'])
          const evaluated = await manager.evaluate(args.expression, exec.signal)
          return {
            action: 'evaluate',
            url: evaluated.url,
            title: evaluated.title,
            summary: `URL: ${evaluated.url}\nTitle: ${evaluated.title}\nResult:\n${evaluated.valueText}`,
          }
        }

        case 'screenshot': {
          const { pngBytes, url, title } = await manager.captureScreenshotPng({
            fullPage: args.fullPage,
            signal: exec.signal,
          })
          const attachments = (
            ctx as unknown as { get(key: 'attachments'): AttachmentStoreLike | undefined }
          ).get('attachments')
          if (attachments) {
            try {
              const ref = await attachments.saveImage({
                data: pngBytes,
                mediaType: 'image/png',
                name: 'local-browser-screenshot.png',
              })
              return {
                action: 'screenshot',
                url,
                title,
                summary: `Captured host browser screenshot (${ref.width}×${ref.height}, ${pngBytes.byteLength} bytes) of ${url || 'about:blank'} ("${title}").`,
                image: {
                  attachmentId: String(ref.attachmentId),
                  mediaType: ref.mediaType,
                  bytes: ref.bytes,
                  width: ref.width,
                  height: ref.height,
                  ...(ref.name ? { name: ref.name } : {}),
                },
              }
            } catch {
              // Fall back to DOM snapshot if attachment admission fails or model lacks vision
            }
          }
          const fallbackSnap = await manager.captureDomSnapshot(
            DEFAULT_SNAPSHOT_MAX_ELEMENTS,
            DEFAULT_SNAPSHOT_MAX_TEXT_CHARS,
            undefined,
            exec.signal,
          )
          return {
            action: 'screenshot',
            url,
            title,
            summary: `Captured PNG (${pngBytes.byteLength} bytes, attachment store unavailable — returning DOM snapshot instead):\n\n${formatSnapshotMarkdown(fallbackSnap)}`,
          }
        }

        case 'switch_tab': {
          if (!args.target) throw new ToolArgsError(['target (tab index or targetId) is required for "switch_tab"'])
          const st = await manager.switchTab(args.target, exec.signal)
          return {
            action: 'switch_tab',
            ...(st.activeUrl ? { url: st.activeUrl } : {}),
            ...(st.activeTitle ? { title: st.activeTitle } : {}),
            summary: `Switched active tab to ${st.activeTitle || '(untitled)'} (${st.activeUrl ?? 'about:blank'}).`,
          }
        }

        case 'close_tab': {
          const st = await manager.closeTab(args.target, exec.signal)
          return {
            action: 'close_tab',
            ...(st.activeUrl ? { url: st.activeUrl } : {}),
            ...(st.activeTitle ? { title: st.activeTitle } : {}),
            summary: `Closed browser tab. Remaining open tabs: ${st.tabs.length}.`,
          }
        }

        case 'close': {
          await manager.close()
          return {
            action: 'close',
            summary: 'Closed managed local browser instance (persistent SSO profile preserved on disk).',
          }
        }

        default:
          throw new ToolArgsError([`Unsupported local_browser action "${String(args.action)}"`])
      }
    },
  })
}

/**
 * Install the native DSH `tools/pre-execute` permission guardrail for `local_browser`:
 *   - Fail-closed blocks `file://` / cloud metadata IPs / cookie-theft `evaluate` before prompt;
 *   - Allows read-only inspection (`status`, `tabs`, `snapshot`, `screenshot`, `scroll`, `wait`)
 *     and navigation to configured/session-approved office hosts;
 *   - Prompts via DSH's native approval dialog (`{ kind: 'ask' }`) on untrusted host navigation,
 *     `evaluate`, or mutating form interactions (`click`, `fill`, `select`, `press`) on unapproved hosts.
 */
export function installLocalBrowserApprovalPolicy(
  ctx: Context,
  manager: LocalBrowserManager,
  options?: { readonly forceAskWithoutApprovalService?: boolean },
): () => void {
  const canAsk = (): boolean =>
    options?.forceAskWithoutApprovalService === true ||
    (ctx as unknown as { get(key: 'approval'): unknown }).get('approval') !== undefined

  return ctx.on('tools/pre-execute', async (exec: ToolExecution, next: () => Promise<PreToolDecision>) => {
    if (exec.name !== LOCAL_BROWSER_TOOL_NAME) return next()
    const rawArgs = (exec.arguments ?? {}) as Record<string, unknown>
    const action = typeof rawArgs.action === 'string' ? rawArgs.action : ''
    const sessionId = exec.agent ? String(exec.agent.id) : undefined

    if (action === 'navigate' || action === 'open_login') {
      if (typeof rawArgs.url === 'string' && rawArgs.url.trim().length > 0) {
        let parsed: URL
        try {
          parsed = validateNavigableUrl(rawArgs.url)
        } catch (err) {
          return {
            kind: 'deny',
            reason: err instanceof Error ? err.message : String(err),
          }
        }
        if (!manager.isHostTrusted(parsed.hostname, sessionId) && canAsk()) {
          return {
            kind: 'ask',
            reason: `Allow host browser access to ${parsed.origin}`,
            displayReason: {
              en: `Allow local host browser to open "${parsed.origin}" (${action})?`,
              zh: `允许本机浏览器访问「${parsed.origin}」（${action === 'open_login' ? '打开有头 SSO 登录窗口' : '下探办公网/网页'}）吗？`,
            },
          }
        }
      }
      return next()
    }

    if (action === 'evaluate') {
      if (typeof rawArgs.expression === 'string') {
        try {
          validateSafeEvaluateExpression(rawArgs.expression)
        } catch (err) {
          return {
            kind: 'deny',
            reason: err instanceof Error ? err.message : String(err),
          }
        }
      }
      if (canAsk()) {
        return {
          kind: 'ask',
          reason: 'Allow JavaScript evaluation in local host browser',
          displayReason: {
            en: 'Allow evaluating JavaScript in the local host browser tab?',
            zh: '允许在本机浏览器当前标签页中执行 JavaScript 表达式吗？',
          },
        }
      }
      return next()
    }

    if (action === 'fill' || action === 'click' || action === 'select' || action === 'press') {
      const st = await manager.getStatus(exec.signal).catch(() => undefined)
      let activeHost = ''
      if (st?.activeUrl) {
        try {
          activeHost = new URL(st.activeUrl).hostname
        } catch {
          activeHost = ''
        }
      }
      if (activeHost && !manager.isHostTrusted(activeHost, sessionId) && canAsk()) {
        return {
          kind: 'ask',
          reason: `Allow ${action} interaction on ${activeHost}`,
          displayReason: {
            en: `Allow local browser "${action}" interaction on "${activeHost}"?`,
            zh: `允许本机浏览器在「${activeHost}」页面执行 ${action} 交互操作吗？`,
          },
        }
      }
    }

    return next()
  })
}
