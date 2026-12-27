/**
 * Shared Typert Remote endpoint definition for `qoderCloudWorkspaces`:
 * - Host registers `createQoderCloudWorkspacesHostContribution(zod.z)` into `ctx.typert`
 *   so hot-reloaded dynamic plugin builds work immediately without restarting DSH.
 * - Browser client mounts `createQoderCloudWorkspacesRemoteInfo(zod.z)` via `ctx.remote.$mount(...)`
 *   so the Cloud Workspace picker & Zero-Sandbox Cloud File Explorer/Editor talk directly
 *   to the Host over Typert RPC without creating or waking any cloud sandbox.
 *
 * @module dsh-agent-qoder-cloud-agents/cloud-workspace-remote-spec
 */

import type { z as ZodNamespace } from 'zod'

export const QODER_CLOUD_WORKSPACES_PACKAGE = '@qoder-ai/dsh-agent-qoder-cloud-agents'
export const QODER_CLOUD_WORKSPACES_NAMESPACE = 'qoderCloudWorkspaces'

export interface CloudWorkspaceCatalogEntry {
  readonly workspaceKey: string
  readonly displayTitle: string
  readonly storageId: string
  readonly storagePrefix: string
  readonly mounted: boolean
  readonly workspaceId: string | null
  readonly localPath: string | null
  readonly trackedFileCount: number | null
  readonly lastSyncedAt: string | null
}

export interface CloudWorkspaceCatalogResult {
  readonly storageId: string
  readonly poolName: string
  readonly mirrorRootDir: string
  readonly items: readonly CloudWorkspaceCatalogEntry[]
}

export interface OpenCloudWorkspaceInput {
  readonly workspaceKey?: string
  readonly name?: string
  readonly createIfMissing?: boolean
}

export interface OpenCloudWorkspaceResult {
  readonly workspaceId: string | null
  readonly workspaceKey: string
  readonly displayTitle: string
  readonly localPath: string
  readonly storageId: string
  readonly storagePrefix: string
  readonly fileCount: number
  readonly downloadedCount: number
  readonly createdNew: boolean
}

export interface BoundCloudWorkspacesResult {
  readonly workspaceIds: readonly string[]
  readonly localPaths: readonly string[]
  readonly pathBindings?: Readonly<
    Record<string, { readonly workspaceKey: string; readonly displayTitle: string }>
  >
}

export interface CloudWorkspaceFileNode {
  readonly name: string
  readonly relPath: string
  readonly type: 'file' | 'directory'
  readonly size: number | null
  readonly etag: string | null
  readonly lastModified: string | null
}

export interface ListCloudWorkspaceDirectoryInput {
  readonly workspaceKey: string
  readonly dirPath?: string
  readonly pageToken?: string
  readonly limit?: number
}

export interface ListCloudWorkspaceDirectoryResult {
  readonly workspaceKey: string
  readonly storageId: string
  readonly dirPath: string
  readonly entries: readonly CloudWorkspaceFileNode[]
  readonly nextPageToken: string | null
}

export interface ReadCloudWorkspaceFileInput {
  readonly workspaceKey: string
  readonly filePath: string
}

export interface ReadCloudWorkspaceFileResult {
  readonly workspaceKey: string
  readonly storageId: string
  readonly filePath: string
  readonly editable: boolean
  readonly nonEditableReason: 'too-large' | 'binary' | null
  readonly content: string | null
  readonly size: number
  readonly etag: string
  readonly contentType: string | null
}

export interface WriteCloudWorkspaceFileInput {
  readonly workspaceKey: string
  readonly filePath: string
  readonly content: string
  /** Optional optimistic-concurrency precondition (`If-Match`). */
  readonly expectedEtag?: string
  /** Reject if file already exists in `AgenticStorage`. */
  readonly createOnly?: boolean
}

export interface WriteCloudWorkspaceFileResult {
  readonly status: 'saved' | 'conflict'
  readonly workspaceKey: string
  readonly storageId: string
  readonly filePath: string
  readonly size: number
  readonly etag: string | null
  readonly localMirrored: boolean
  readonly conflictReason: 'etag-mismatch' | 'already-exists' | 'deleted-remotely' | null
  readonly currentContent: string | null
}

export interface DeleteCloudWorkspaceFileInput {
  readonly workspaceKey: string
  readonly filePath: string
  readonly expectedEtag?: string
}

export interface DeleteCloudWorkspaceFileResult {
  readonly status: 'deleted' | 'conflict'
  readonly workspaceKey: string
  readonly filePath: string
  readonly deletedCount: number
  readonly localMirrored: boolean
  readonly currentEtag: string | null
}

export interface ListCloudWorkspaceSkillsInput {
  readonly workspaceKey: string
}

export interface CloudWorkspaceSkillItemView {
  readonly name: string
  readonly description: string
  readonly source: string
  readonly relPath: string
  readonly sandboxPath: string
}

export interface HostSkillCandidateView {
  readonly name: string
  readonly description: string
  readonly source: string
  readonly alreadyInWorkspace: boolean
}

export interface ListCloudWorkspaceSkillsResult {
  readonly workspaceKey: string
  readonly instructionFiles: readonly string[]
  readonly workspaceSkills: readonly CloudWorkspaceSkillItemView[]
  readonly hostSkills: readonly HostSkillCandidateView[]
}

export interface ImportCloudWorkspaceSkillInput {
  readonly workspaceKey: string
  readonly skillName: string
}

export interface ImportCloudWorkspaceSkillResult {
  readonly workspaceKey: string
  readonly skillName: string
  readonly sandboxSkillPath: string
  readonly uploadedFileCount: number
  readonly totalBytes: number
}

interface CodecSpec {
  readonly mode: 'strict'
  readonly typeSymbol: string
  readonly create: () => unknown
  readonly jsonSchema: Readonly<Record<string, unknown>>
}

interface ParameterSpec {
  readonly name: string
  readonly wire?: string
  readonly description?: string
  readonly source: 'json'
  readonly acceptsUndefined?: boolean
  readonly codec: CodecSpec
  readonly strictCodec: CodecSpec
}

interface MethodSpec {
  readonly service: string
  readonly description: string
  readonly invocation: { readonly kind: 'direct' }
  readonly parameters: readonly ParameterSpec[]
  readonly cancellation?: { readonly parameter: string }
  readonly result: CodecSpec & { readonly description?: string }
}

function optional(parameter: ParameterSpec): boolean {
  return parameter.source === 'json' && parameter.acceptsUndefined === true
}

class NamedInput {
  private schema?: unknown
  private projection?: { readonly jsonSchema?: Record<string, unknown>; readonly jsonSchemaError?: string }

  constructor(
    private readonly parameters: readonly (ParameterSpec & { readonly wire: string })[],
    private readonly strict: boolean,
    private readonly zod: typeof ZodNamespace,
  ) {}

  private codec(parameter: ParameterSpec): CodecSpec {
    return this.strict ? parameter.strictCodec : parameter.codec
  }

  readonly create = (): unknown =>
    (this.schema ??= this.zod.strictObject(
      Object.fromEntries(
        this.parameters.map(parameter => {
          const value = this.codec(parameter).create() as ZodNamespace.ZodType
          return [parameter.wire, optional(parameter) ? value.optional() : value.nonoptional()]
        }),
      ),
    ))

  get jsonSchema(): Record<string, unknown> | undefined {
    return this.project().jsonSchema
  }

  get jsonSchemaError(): string | undefined {
    return this.project().jsonSchemaError
  }

  private project(): { readonly jsonSchema?: Record<string, unknown>; readonly jsonSchemaError?: string } {
    if (this.projection !== undefined) return this.projection
    return (this.projection = {
      jsonSchema: {
        type: 'object',
        properties: Object.fromEntries(
          this.parameters.map(parameter => [
            parameter.wire,
            {
              ...this.codec(parameter).jsonSchema,
              ...(parameter.description === undefined ? {} : { description: parameter.description }),
            },
          ]),
        ),
        required: this.parameters.filter(parameter => !optional(parameter)).map(parameter => parameter.wire),
        additionalProperties: false,
      },
    })
  }
}

export interface MinimalTypertRemoteInfo {
  readonly package: string
  readonly descriptors: readonly Record<string, unknown>[]
  readonly methods: Readonly<Record<string, unknown>>
}

function unaryInputParam(typeSymbol: string, create: () => unknown): readonly ParameterSpec[] {
  const codec: CodecSpec = {
    mode: 'strict',
    typeSymbol,
    create,
    jsonSchema: { type: 'object' },
  }
  return [
    {
      name: 'input',
      source: 'json',
      codec,
      strictCodec: codec,
    },
  ]
}

export function createQoderCloudWorkspacesRemoteInfo(zod: typeof ZodNamespace): MinimalTypertRemoteInfo {
  let listResultSchema: unknown
  const getListResultSchema = () =>
    (listResultSchema ??= zod.object({
      storageId: zod.string(),
      poolName: zod.string(),
      mirrorRootDir: zod.string(),
      items: zod.array(
        zod.object({
          workspaceKey: zod.string(),
          displayTitle: zod.string(),
          storageId: zod.string(),
          storagePrefix: zod.string(),
          mounted: zod.boolean(),
          workspaceId: zod.union([zod.string(), zod.literal(null)]),
          localPath: zod.union([zod.string(), zod.literal(null)]),
          trackedFileCount: zod.union([zod.number(), zod.literal(null)]),
          lastSyncedAt: zod.union([zod.string(), zod.literal(null)]),
        }),
      ),
    }))

  let openInputSchema: unknown
  const getOpenInputSchema = () =>
    (openInputSchema ??= zod.object({
      workspaceKey: zod.string().optional(),
      name: zod.string().optional(),
      createIfMissing: zod.boolean().optional(),
    }))

  let openResultSchema: unknown
  const getOpenResultSchema = () =>
    (openResultSchema ??= zod.object({
      workspaceId: zod.union([zod.string(), zod.literal(null)]),
      workspaceKey: zod.string(),
      displayTitle: zod.string(),
      localPath: zod.string(),
      storageId: zod.string(),
      storagePrefix: zod.string(),
      fileCount: zod.number(),
      downloadedCount: zod.number(),
      createdNew: zod.boolean(),
    }))

  let boundResultSchema: unknown
  const getBoundResultSchema = () =>
    (boundResultSchema ??= zod.object({
      workspaceIds: zod.array(zod.string()),
      localPaths: zod.array(zod.string()),
      pathBindings: zod
        .record(
          zod.string(),
          zod.object({
            workspaceKey: zod.string(),
            displayTitle: zod.string(),
          }),
        )
        .optional(),
    }))

  let listDirInputSchema: unknown
  const getListDirInputSchema = () =>
    (listDirInputSchema ??= zod.object({
      workspaceKey: zod.string(),
      dirPath: zod.string().optional(),
      pageToken: zod.string().optional(),
      limit: zod.number().optional(),
    }))

  let listDirResultSchema: unknown
  const getListDirResultSchema = () =>
    (listDirResultSchema ??= zod.object({
      workspaceKey: zod.string(),
      storageId: zod.string(),
      dirPath: zod.string(),
      entries: zod.array(
        zod.object({
          name: zod.string(),
          relPath: zod.string(),
          type: zod.union([zod.literal('file'), zod.literal('directory')]),
          size: zod.union([zod.number(), zod.literal(null)]),
          etag: zod.union([zod.string(), zod.literal(null)]),
          lastModified: zod.union([zod.string(), zod.literal(null)]),
        }),
      ),
      nextPageToken: zod.union([zod.string(), zod.literal(null)]),
    }))

  let readFileInputSchema: unknown
  const getReadFileInputSchema = () =>
    (readFileInputSchema ??= zod.object({
      workspaceKey: zod.string(),
      filePath: zod.string(),
    }))

  let readFileResultSchema: unknown
  const getReadFileResultSchema = () =>
    (readFileResultSchema ??= zod.object({
      workspaceKey: zod.string(),
      storageId: zod.string(),
      filePath: zod.string(),
      editable: zod.boolean(),
      nonEditableReason: zod.union([zod.literal('too-large'), zod.literal('binary'), zod.literal(null)]),
      content: zod.union([zod.string(), zod.literal(null)]),
      size: zod.number(),
      etag: zod.string(),
      contentType: zod.union([zod.string(), zod.literal(null)]),
    }))

  let writeFileInputSchema: unknown
  const getWriteFileInputSchema = () =>
    (writeFileInputSchema ??= zod.object({
      workspaceKey: zod.string(),
      filePath: zod.string(),
      content: zod.string(),
      expectedEtag: zod.string().optional(),
      createOnly: zod.boolean().optional(),
    }))

  let writeFileResultSchema: unknown
  const getWriteFileResultSchema = () =>
    (writeFileResultSchema ??= zod.object({
      status: zod.union([zod.literal('saved'), zod.literal('conflict')]),
      workspaceKey: zod.string(),
      storageId: zod.string(),
      filePath: zod.string(),
      size: zod.number(),
      etag: zod.union([zod.string(), zod.literal(null)]),
      localMirrored: zod.boolean(),
      conflictReason: zod.union([
        zod.literal('etag-mismatch'),
        zod.literal('already-exists'),
        zod.literal('deleted-remotely'),
        zod.literal(null),
      ]),
      currentContent: zod.union([zod.string(), zod.literal(null)]),
    }))

  let deleteFileInputSchema: unknown
  const getDeleteFileInputSchema = () =>
    (deleteFileInputSchema ??= zod.object({
      workspaceKey: zod.string(),
      filePath: zod.string(),
      expectedEtag: zod.string().optional(),
    }))

  let deleteFileResultSchema: unknown
  const getDeleteFileResultSchema = () =>
    (deleteFileResultSchema ??= zod.object({
      status: zod.union([zod.literal('deleted'), zod.literal('conflict')]),
      workspaceKey: zod.string(),
      filePath: zod.string(),
      deletedCount: zod.number(),
      localMirrored: zod.boolean(),
      currentEtag: zod.union([zod.string(), zod.literal(null)]),
    }))

  let listSkillsInputSchema: unknown
  const getListSkillsInputSchema = () =>
    (listSkillsInputSchema ??= zod.object({
      workspaceKey: zod.string(),
    }))

  let listSkillsResultSchema: unknown
  const getListSkillsResultSchema = () =>
    (listSkillsResultSchema ??= zod.object({
      workspaceKey: zod.string(),
      instructionFiles: zod.array(zod.string()),
      workspaceSkills: zod.array(
        zod.object({
          name: zod.string(),
          description: zod.string(),
          source: zod.string(),
          relPath: zod.string(),
          sandboxPath: zod.string(),
        }),
      ),
      hostSkills: zod.array(
        zod.object({
          name: zod.string(),
          description: zod.string(),
          source: zod.string(),
          alreadyInWorkspace: zod.boolean(),
        }),
      ),
    }))

  let importSkillInputSchema: unknown
  const getImportSkillInputSchema = () =>
    (importSkillInputSchema ??= zod.object({
      workspaceKey: zod.string(),
      skillName: zod.string(),
    }))

  let importSkillResultSchema: unknown
  const getImportSkillResultSchema = () =>
    (importSkillResultSchema ??= zod.object({
      workspaceKey: zod.string(),
      skillName: zod.string(),
      sandboxSkillPath: zod.string(),
      uploadedFileCount: zod.number(),
      totalBytes: zod.number(),
    }))

  const specMethods: Record<string, MethodSpec> = {
    [`${QODER_CLOUD_WORKSPACES_NAMESPACE}/boundWorkspaces`]: {
      service: QODER_CLOUD_WORKSPACES_NAMESPACE,
      description: 'Return locally bound cloud workspace IDs and canonical local paths with zero network calls.',
      invocation: { kind: 'direct' },
      parameters: [],
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: `${QODER_CLOUD_WORKSPACES_PACKAGE}#BoundCloudWorkspacesResult`,
        create: getBoundResultSchema,
        jsonSchema: { type: 'object' },
      },
    },
    [`${QODER_CLOUD_WORKSPACES_NAMESPACE}/list`]: {
      service: QODER_CLOUD_WORKSPACES_NAMESPACE,
      description: 'List cloud workspaces in the user Agentic Storage pool and annotate local DSH mounts.',
      invocation: { kind: 'direct' },
      parameters: [],
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: `${QODER_CLOUD_WORKSPACES_PACKAGE}#CloudWorkspaceCatalogResult`,
        create: getListResultSchema,
        jsonSchema: { type: 'object' },
      },
    },
    [`${QODER_CLOUD_WORKSPACES_NAMESPACE}/openOrCreate`]: {
      service: QODER_CLOUD_WORKSPACES_NAMESPACE,
      description: 'Materialize or create a cloud workspace locally, sync initial files, and register it into DSH.',
      invocation: { kind: 'direct' },
      parameters: unaryInputParam(
        `${QODER_CLOUD_WORKSPACES_PACKAGE}#OpenCloudWorkspaceInput`,
        getOpenInputSchema,
      ),
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: `${QODER_CLOUD_WORKSPACES_PACKAGE}#OpenCloudWorkspaceResult`,
        create: getOpenResultSchema,
        jsonSchema: { type: 'object' },
      },
    },
    [`${QODER_CLOUD_WORKSPACES_NAMESPACE}/listDirectory`]: {
      service: QODER_CLOUD_WORKSPACES_NAMESPACE,
      description: 'List one directory level of a cloud workspace directly via Agentic Storage with zero sandbox wakeups.',
      invocation: { kind: 'direct' },
      parameters: unaryInputParam(
        `${QODER_CLOUD_WORKSPACES_PACKAGE}#ListCloudWorkspaceDirectoryInput`,
        getListDirInputSchema,
      ),
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: `${QODER_CLOUD_WORKSPACES_PACKAGE}#ListCloudWorkspaceDirectoryResult`,
        create: getListDirResultSchema,
        jsonSchema: { type: 'object' },
      },
    },
    [`${QODER_CLOUD_WORKSPACES_NAMESPACE}/readFile`]: {
      service: QODER_CLOUD_WORKSPACES_NAMESPACE,
      description: 'Read a file from a cloud workspace directly via Agentic Storage with zero sandbox wakeups.',
      invocation: { kind: 'direct' },
      parameters: unaryInputParam(
        `${QODER_CLOUD_WORKSPACES_PACKAGE}#ReadCloudWorkspaceFileInput`,
        getReadFileInputSchema,
      ),
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: `${QODER_CLOUD_WORKSPACES_PACKAGE}#ReadCloudWorkspaceFileResult`,
        create: getReadFileResultSchema,
        jsonSchema: { type: 'object' },
      },
    },
    [`${QODER_CLOUD_WORKSPACES_NAMESPACE}/writeFile`]: {
      service: QODER_CLOUD_WORKSPACES_NAMESPACE,
      description: 'Save a file directly to Agentic Storage with optional ETag optimistic concurrency and zero sandbox wakeups.',
      invocation: { kind: 'direct' },
      parameters: unaryInputParam(
        `${QODER_CLOUD_WORKSPACES_PACKAGE}#WriteCloudWorkspaceFileInput`,
        getWriteFileInputSchema,
      ),
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: `${QODER_CLOUD_WORKSPACES_PACKAGE}#WriteCloudWorkspaceFileResult`,
        create: getWriteFileResultSchema,
        jsonSchema: { type: 'object' },
      },
    },
    [`${QODER_CLOUD_WORKSPACES_NAMESPACE}/deleteFile`]: {
      service: QODER_CLOUD_WORKSPACES_NAMESPACE,
      description: 'Delete a file directly in Agentic Storage with optional ETag check and zero sandbox wakeups.',
      invocation: { kind: 'direct' },
      parameters: unaryInputParam(
        `${QODER_CLOUD_WORKSPACES_PACKAGE}#DeleteCloudWorkspaceFileInput`,
        getDeleteFileInputSchema,
      ),
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: `${QODER_CLOUD_WORKSPACES_PACKAGE}#DeleteCloudWorkspaceFileResult`,
        create: getDeleteFileResultSchema,
        jsonSchema: { type: 'object' },
      },
    },
    [`${QODER_CLOUD_WORKSPACES_NAMESPACE}/listSkills`]: {
      service: QODER_CLOUD_WORKSPACES_NAMESPACE,
      description: 'List project instructions & skills in a cloud workspace alongside importable host global skills.',
      invocation: { kind: 'direct' },
      parameters: unaryInputParam(
        `${QODER_CLOUD_WORKSPACES_PACKAGE}#ListCloudWorkspaceSkillsInput`,
        getListSkillsInputSchema,
      ),
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: `${QODER_CLOUD_WORKSPACES_PACKAGE}#ListCloudWorkspaceSkillsResult`,
        create: getListSkillsResultSchema,
        jsonSchema: { type: 'object' },
      },
    },
    [`${QODER_CLOUD_WORKSPACES_NAMESPACE}/importSkill`]: {
      service: QODER_CLOUD_WORKSPACES_NAMESPACE,
      description: 'Import a host global skill directly into a cloud workspace via Agentic Storage with zero sandbox wakeups.',
      invocation: { kind: 'direct' },
      parameters: unaryInputParam(
        `${QODER_CLOUD_WORKSPACES_PACKAGE}#ImportCloudWorkspaceSkillInput`,
        getImportSkillInputSchema,
      ),
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: `${QODER_CLOUD_WORKSPACES_PACKAGE}#ImportCloudWorkspaceSkillResult`,
        create: getImportSkillResultSchema,
        jsonSchema: { type: 'object' },
      },
    },
  }

  let cachedIndex: { descriptors: Record<string, unknown>[]; methods: Record<string, unknown> } | undefined
  const resolve = () => {
    if (cachedIndex !== undefined) return cachedIndex
    const descriptors: Record<string, unknown>[] = []
    const methods: Record<string, unknown> = Object.create(null)
    for (const [endpoint, definition] of Object.entries(specMethods)) {
      const separator = endpoint.indexOf('/')
      const namespace = endpoint.slice(0, separator)
      const method = endpoint.slice(separator + 1)
      const parameters = definition.parameters.map(p => ({ ...p, wire: p.wire ?? p.name }))
      const descriptor: Record<string, unknown> = {
        ...definition,
        id: `${QODER_CLOUD_WORKSPACES_PACKAGE}#${endpoint}`,
        namespace,
        method,
        parameters,
      }
      const inputs: [NamedInput?, NamedInput?] = []
      methods[endpoint] = Object.assign(descriptor, {
        input(options?: { readonly strict?: boolean }) {
          const strict = options?.strict === true
          return (inputs[strict ? 1 : 0] ??= new NamedInput(parameters, strict, zod))
        },
        invoke(remote: Record<string, unknown>, input: Record<string, unknown>, signal?: AbortSignal) {
          const values: unknown[] = parameters.map(p => input[p.wire])
          if (definition.cancellation !== undefined) values.push(signal)
          const receiver = Reflect.get(remote, namespace) as Record<string, (...args: unknown[]) => unknown>
          return Reflect.get(receiver, method).apply(receiver, values)
        },
      })
      descriptors.push(descriptor)
    }
    return (cachedIndex = { descriptors, methods })
  }

  return {
    package: QODER_CLOUD_WORKSPACES_PACKAGE,
    get descriptors() {
      return resolve().descriptors
    },
    get methods() {
      return resolve().methods
    },
  }
}

export function createQoderCloudWorkspacesHostContribution(zod: typeof ZodNamespace): Record<string, unknown> {
  const remote = createQoderCloudWorkspacesRemoteInfo(zod)
  return {
    package: QODER_CLOUD_WORKSPACES_PACKAGE,
    face: 'host',
    schemas: [],
    get invocations() {
      return remote.descriptors
    },
    model: {
      services: [],
      events: [],
      objects: [],
    },
  }
}
