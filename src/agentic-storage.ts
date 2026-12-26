/**
 * Strongly-typed HTTP client for the Qoder Cloud Agents Agentic Storage extension
 * (`/extensions/agentic_storage/...`), providing zero-sandbox directory tree listing
 * and streaming file upload/download/delete backed by OSS Agentic Bucket Spaces.
 *
 * @module dsh-agent-qoder-cloud-agents/agentic-storage
 */

import {
  AGENTIC_STORAGE_BETA_HEADER,
  DEFAULT_AGENTIC_STORAGE_POOL_NAME,
  DEFAULT_BASE_URL,
} from './constants.ts'

export interface AgenticStorageSpace {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly region: string
  readonly kind: string
  readonly quotaBytes: number
  readonly usedBytes?: number | null
}

export interface AgenticStorageEntry {
  readonly path: string
  readonly name: string
  readonly type: 'file' | 'directory'
  readonly size?: number
  readonly etag?: string
  readonly lastModified?: string
}

export interface AgenticStorageDirectoryPage {
  readonly data: readonly AgenticStorageEntry[]
  readonly nextPageToken?: string
}

export interface AgenticStorageRemoteFile {
  readonly relPath: string
  readonly storagePath: string
  readonly size: number
  readonly etag: string
  readonly lastModified?: string
}

export interface AgenticStorageClient {
  ensureWorkspaceStoragePool(signal?: AbortSignal): Promise<AgenticStorageSpace>
  listDirectory(
    storageId: string,
    dirPath: string,
    options?: { readonly limit?: number; readonly pageToken?: string; readonly signal?: AbortSignal },
  ): Promise<AgenticStorageDirectoryPage>
  listTreeRecursive(
    storageId: string,
    rootPrefix: string,
    signal?: AbortSignal,
  ): Promise<Map<string, AgenticStorageRemoteFile>>
  uploadFile(
    storageId: string,
    storagePath: string,
    data: Uint8Array,
    contentType?: string,
    signal?: AbortSignal,
  ): Promise<AgenticStorageEntry>
  downloadFile(
    storageId: string,
    storagePath: string,
    signal?: AbortSignal,
  ): Promise<{ readonly bytes: Uint8Array; readonly etag?: string; readonly contentType?: string }>
  deleteFile(storageId: string, storagePath: string, signal?: AbortSignal): Promise<number>
}

export interface QoderAgenticStorageHttpClientOptions {
  readonly token: string
  readonly baseURL?: string
  readonly poolName?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly fetch?: typeof fetch
}

/** Normalize HTTP/OSS ETag strings by stripping surrounding double quotes and whitespace. */
export function normalizeETag(raw: string | null | undefined): string {
  if (!raw) return ''
  return raw.trim().replace(/^W\//i, '').replace(/^"+|"+$/g, '')
}

/** Encode a slash-delimited storage subpath segment by segment without escaping `/` separators. */
export function encodeStorageSubpath(rawPath: string): string {
  const trimmed = rawPath.replace(/^\/+|\/+$/g, '')
  if (!trimmed) return ''
  const segments = trimmed.split('/')
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.includes('\\') || seg.includes('\0')) {
      throw new Error(`Invalid Agentic Storage path segment in "${rawPath}"`)
    }
  }
  return segments.map(seg => encodeURIComponent(seg)).join('/')
}

interface RawStorageView {
  id: string
  name: string
  description?: string
  region: string
  kind: string
  quota_bytes: number
  used_bytes?: number | null
}

interface RawEntryView {
  path: string
  name: string
  type: 'file' | 'directory'
  size?: number
  etag?: string
  last_modified?: string
}

function mapStorageView(raw: RawStorageView): AgenticStorageSpace {
  return {
    id: raw.id,
    name: raw.name,
    ...(raw.description === undefined ? {} : { description: raw.description }),
    region: raw.region,
    kind: raw.kind,
    quotaBytes: raw.quota_bytes,
    ...(raw.used_bytes === undefined ? {} : { usedBytes: raw.used_bytes }),
  }
}

function mapEntryView(raw: RawEntryView): AgenticStorageEntry {
  return {
    path: raw.path,
    name: raw.name,
    type: raw.type,
    ...(raw.size === undefined ? {} : { size: raw.size }),
    ...(raw.etag === undefined ? {} : { etag: normalizeETag(raw.etag) }),
    ...(raw.last_modified === undefined ? {} : { lastModified: raw.last_modified }),
  }
}

export class QoderAgenticStorageHttpClient implements AgenticStorageClient {
  private readonly baseURL: string
  private readonly token: string
  private readonly poolName: string
  private readonly extraHeaders: Readonly<Record<string, string>>
  private readonly fetchImpl: typeof fetch

  private extensionEnabled = false
  private enablingPromise: Promise<void> | undefined
  private cachedPool: AgenticStorageSpace | undefined
  private provisioningPool: Promise<AgenticStorageSpace> | undefined

  constructor(options: QoderAgenticStorageHttpClientOptions) {
    this.token = options.token
    this.baseURL = (options.baseURL ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
    this.poolName = options.poolName ?? DEFAULT_AGENTIC_STORAGE_POOL_NAME
    this.extraHeaders = options.headers ?? {}
    this.fetchImpl = options.fetch ?? globalThis.fetch
  }

  private buildHeaders(extra?: Readonly<Record<string, string>>): Record<string, string> {
    return {
      ...this.extraHeaders,
      Authorization: `Bearer ${this.token}`,
      'x-qoder-beta': AGENTIC_STORAGE_BETA_HEADER,
      ...extra,
    }
  }

  private async parseApiError(response: Response): Promise<Error & { status?: number }> {
    let detail = `${response.status} ${response.statusText}`
    try {
      const text = await response.text()
      if (text) {
        try {
          const parsed = JSON.parse(text) as { error?: { message?: string; type?: string }; request_id?: string }
          if (parsed?.error?.message) {
            detail = `${response.status} ${parsed.error.type ?? 'api_error'}: ${parsed.error.message}${
              parsed.request_id ? ` (request_id ${parsed.request_id})` : ''
            }`
          } else {
            detail = `${response.status}: ${text.slice(0, 300)}`
          }
        } catch {
          detail = `${response.status}: ${text.slice(0, 300)}`
        }
      }
    } catch {
      // Ignore secondary body read error.
    }
    const err = new Error(`Qoder Cloud Agents Agentic Storage ${detail}`) as Error & { status?: number }
    err.status = response.status
    return err
  }

  async ensureExtensionEnabled(signal?: AbortSignal): Promise<void> {
    if (this.extensionEnabled) return
    this.enablingPromise ??= (async () => {
      try {
        const inspectRes = await this.fetchImpl(`${this.baseURL}/extensions/agentic_storage`, {
          method: 'GET',
          headers: this.buildHeaders({ Accept: 'application/json' }),
          signal,
        })
        if (!inspectRes.ok) throw await this.parseApiError(inspectRes)
        const info = (await inspectRes.json()) as { enabled?: boolean; available?: boolean }
        if (info.enabled === true) {
          this.extensionEnabled = true
          return
        }
        const enableRes = await this.fetchImpl(`${this.baseURL}/extensions/agentic_storage`, {
          method: 'POST',
          headers: this.buildHeaders({
            Accept: 'application/json',
            'Content-Type': 'application/json',
          }),
          body: JSON.stringify({ enabled: true }),
          signal,
        })
        if (!enableRes.ok) throw await this.parseApiError(enableRes)
        this.extensionEnabled = true
      } finally {
        this.enablingPromise = undefined
      }
    })()
    return this.enablingPromise
  }

  private async requestWithExtensionEnsure(
    makeRequest: () => Promise<Response>,
    signal?: AbortSignal,
  ): Promise<Response> {
    signal?.throwIfAborted()
    await this.ensureExtensionEnabled(signal)
    let res = await makeRequest()
    if (res.status === 403) {
      const clonedText = await res.clone().text().catch(() => '')
      if (/Extension 'agentic_storage' is disabled/i.test(clonedText)) {
        this.extensionEnabled = false
        await this.ensureExtensionEnabled(signal)
        res = await makeRequest()
      }
    }
    return res
  }

  async ensureWorkspaceStoragePool(signal?: AbortSignal): Promise<AgenticStorageSpace> {
    if (this.cachedPool !== undefined) return this.cachedPool
    this.provisioningPool ??= (async () => {
      try {
        let afterId = ''
        for (let pageIndex = 0; pageIndex < 5; pageIndex++) {
          const query = new URLSearchParams({ limit: '100' })
          if (afterId) query.set('after_id', afterId)
          const listRes = await this.requestWithExtensionEnsure(
            () =>
              this.fetchImpl(`${this.baseURL}/extensions/agentic_storage/storages?${query.toString()}`, {
                method: 'GET',
                headers: this.buildHeaders({ Accept: 'application/json' }),
                signal,
              }),
            signal,
          )
          if (!listRes.ok) throw await this.parseApiError(listRes)
          const page = (await listRes.json()) as {
            data?: RawStorageView[]
            has_more?: boolean
            last_id?: string
          }
          const matched = (page.data ?? []).find(item => item.name === this.poolName && item.kind === 'bucket')
          if (matched) {
            const view = mapStorageView(matched)
            this.cachedPool = view
            return view
          }
          if (!page.has_more || !page.last_id) break
          afterId = page.last_id
        }

        const createRes = await this.requestWithExtensionEnsure(
          () =>
            this.fetchImpl(`${this.baseURL}/extensions/agentic_storage/storages`, {
              method: 'POST',
              headers: this.buildHeaders({
                Accept: 'application/json',
                'Content-Type': 'application/json',
              }),
              body: JSON.stringify({
                name: this.poolName,
                description: 'Managed multi-workspace synchronized storage pool for DeepSeek Harness',
              }),
              signal,
            }),
          signal,
        )
        if (!createRes.ok) throw await this.parseApiError(createRes)
        const created = mapStorageView((await createRes.json()) as RawStorageView)
        this.cachedPool = created
        return created
      } finally {
        this.provisioningPool = undefined
      }
    })()
    return this.provisioningPool
  }

  async listDirectory(
    storageId: string,
    dirPath: string,
    options?: { readonly limit?: number; readonly pageToken?: string; readonly signal?: AbortSignal },
  ): Promise<AgenticStorageDirectoryPage> {
    const encodedDir = encodeStorageSubpath(dirPath)
    const query = new URLSearchParams({
      limit: String(Math.min(Math.max(options?.limit ?? 100, 1), 100)),
    })
    if (options?.pageToken) query.set('page_token', options.pageToken)
    const suffix = encodedDir ? `/${encodedDir}` : ''
    const url = `${this.baseURL}/extensions/agentic_storage/storages/${encodeURIComponent(storageId)}/directories${suffix}?${query.toString()}`
    const res = await this.requestWithExtensionEnsure(
      () =>
        this.fetchImpl(url, {
          method: 'GET',
          headers: this.buildHeaders({ Accept: 'application/json' }),
          signal: options?.signal,
        }),
      options?.signal,
    )
    if (!res.ok) throw await this.parseApiError(res)
    const body = (await res.json()) as { data?: RawEntryView[]; next_page_token?: string }
    return {
      data: (body.data ?? []).map(mapEntryView),
      ...(body.next_page_token ? { nextPageToken: body.next_page_token } : {}),
    }
  }

  async listTreeRecursive(
    storageId: string,
    rootPrefix: string,
    signal?: AbortSignal,
  ): Promise<Map<string, AgenticStorageRemoteFile>> {
    const normalizedRoot = rootPrefix.replace(/^\/+|\/+$/g, '')
    const stripPrefix = normalizedRoot ? `${normalizedRoot}/` : ''
    const files = new Map<string, AgenticStorageRemoteFile>()
    const queue: string[] = [normalizedRoot]
    const visited = new Set<string>()
    const concurrency = 16

    while (queue.length > 0) {
      signal?.throwIfAborted()
      const batch: string[] = []
      while (batch.length < concurrency && queue.length > 0) {
        const nextDir = queue.shift()!
        if (visited.has(nextDir)) continue
        visited.add(nextDir)
        batch.push(nextDir)
      }
      const results = await Promise.all(
        batch.map(async dir => {
          const entries: AgenticStorageEntry[] = []
          let pageToken: string | undefined
          do {
            const page = await this.listDirectory(storageId, dir, { limit: 100, pageToken, signal })
            entries.push(...page.data)
            pageToken = page.nextPageToken
          } while (pageToken)
          return entries
        }),
      )
      for (const entries of results) {
        for (const entry of entries) {
          if (entry.type === 'directory') {
            queue.push(entry.path.replace(/^\/+|\/+$/g, ''))
          } else if (entry.type === 'file') {
            const relPath = stripPrefix && entry.path.startsWith(stripPrefix)
              ? entry.path.slice(stripPrefix.length)
              : entry.path
            if (!relPath || relPath.endsWith('/')) continue
            files.set(relPath, {
              relPath,
              storagePath: entry.path,
              size: entry.size ?? 0,
              etag: normalizeETag(entry.etag),
              ...(entry.lastModified === undefined ? {} : { lastModified: entry.lastModified }),
            })
          }
        }
      }
    }
    return files
  }

  async uploadFile(
    storageId: string,
    storagePath: string,
    data: Uint8Array,
    contentType = 'application/octet-stream',
    signal?: AbortSignal,
  ): Promise<AgenticStorageEntry> {
    const encoded = encodeStorageSubpath(storagePath)
    if (!encoded) throw new Error('uploadFile requires a non-empty file path')
    const url = `${this.baseURL}/extensions/agentic_storage/storages/${encodeURIComponent(storageId)}/files/${encoded}`
    const res = await this.requestWithExtensionEnsure(
      () =>
        this.fetchImpl(url, {
          method: 'PUT',
          headers: this.buildHeaders({
            Accept: 'application/json',
            'Content-Type': contentType,
          }),
          body: Buffer.from(data),
          signal,
        }),
      signal,
    )
    if (!res.ok) throw await this.parseApiError(res)
    return mapEntryView((await res.json()) as RawEntryView)
  }

  async downloadFile(
    storageId: string,
    storagePath: string,
    signal?: AbortSignal,
  ): Promise<{ readonly bytes: Uint8Array; readonly etag?: string; readonly contentType?: string }> {
    const encoded = encodeStorageSubpath(storagePath)
    if (!encoded) throw new Error('downloadFile requires a non-empty file path')
    const url = `${this.baseURL}/extensions/agentic_storage/storages/${encodeURIComponent(storageId)}/files/${encoded}`
    const res = await this.requestWithExtensionEnsure(
      () =>
        this.fetchImpl(url, {
          method: 'GET',
          headers: this.buildHeaders(),
          signal,
        }),
      signal,
    )
    if (!res.ok) throw await this.parseApiError(res)
    const ab = await res.arrayBuffer()
    const etag = normalizeETag(res.headers.get('etag'))
    const contentType = res.headers.get('content-type') ?? undefined
    return {
      bytes: new Uint8Array(ab),
      ...(etag ? { etag } : {}),
      ...(contentType ? { contentType } : {}),
    }
  }

  async deleteFile(storageId: string, storagePath: string, signal?: AbortSignal): Promise<number> {
    const encoded = encodeStorageSubpath(storagePath)
    if (!encoded) throw new Error('deleteFile requires a non-empty file path')
    const url = `${this.baseURL}/extensions/agentic_storage/storages/${encodeURIComponent(storageId)}/files/${encoded}`
    const res = await this.requestWithExtensionEnsure(
      () =>
        this.fetchImpl(url, {
          method: 'DELETE',
          headers: this.buildHeaders({ Accept: 'application/json' }),
          signal,
        }),
      signal,
    )
    if (!res.ok) throw await this.parseApiError(res)
    const body = (await res.json()) as { deleted_count?: number }
    return body.deleted_count ?? 0
  }
}
