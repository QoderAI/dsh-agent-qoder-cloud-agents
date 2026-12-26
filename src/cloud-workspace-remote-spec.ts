/**
 * Shared Typert Remote endpoint definition for `qoderCloudWorkspaces`:
 * - Host registers `createQoderCloudWorkspacesHostContribution(zod.z)` into `ctx.typert`
 *   so hot-reloaded dynamic plugin builds work immediately without restarting DSH.
 * - Browser client mounts `createQoderCloudWorkspacesRemoteInfo(zod.z)` via `ctx.remote.$mount(...)`
 *   so the New Session / Sidebar Cloud Workspace picker talks directly to the Host over Typert RPC.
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
      parameters: [
        {
          name: 'input',
          source: 'json',
          codec: {
            mode: 'strict',
            typeSymbol: `${QODER_CLOUD_WORKSPACES_PACKAGE}#OpenCloudWorkspaceInput`,
            create: getOpenInputSchema,
            jsonSchema: { type: 'object' },
          },
          strictCodec: {
            mode: 'strict',
            typeSymbol: `${QODER_CLOUD_WORKSPACES_PACKAGE}#OpenCloudWorkspaceInput`,
            create: getOpenInputSchema,
            jsonSchema: { type: 'object' },
          },
        },
      ],
      cancellation: { parameter: 'signal' },
      result: {
        mode: 'strict',
        typeSymbol: `${QODER_CLOUD_WORKSPACES_PACKAGE}#OpenCloudWorkspaceResult`,
        create: getOpenResultSchema,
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
