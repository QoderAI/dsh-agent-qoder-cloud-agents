/**
 * Shared constants and default identifiers for the Qoder Cloud Agents kernel driver.
 *
 * @module dsh-agent-qoder-cloud-agents/constants
 */

/** Provider route registered on `ctx.llm` and selected by default for sessions. */
export const QODER_CLOUD_AGENTS_PROVIDER = 'qoder-cloud-agents'

/** Human-readable provider display name in model selectors. */
export const QODER_CLOUD_AGENTS_PROVIDER_NAME = 'Qoder Cloud Agents'

/** Default Qoder Cloud Agents Managed API base URL. */
export const DEFAULT_BASE_URL = 'https://api.qoder.com/api/v1/cloud'

/** Default model id used before catalog selection overrides it. */
export const DEFAULT_MODEL_ID = 'auto'

/** Default parallel tool execution cap per step, matching dsh-agent-loop. */
export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 8

/** Ordered credential lookup keys resolved through `ctx.credentials` / process env. */
export const DEFAULT_PAT_ENV_KEYS = ['QODER_CLOUD_AGENTS_PAT', 'QODER_PAT'] as const

/** Ordered base-URL lookup keys resolved through process env when config omits `baseURL`. */
export const DEFAULT_BASE_URL_ENV_KEYS = ['QODER_CLOUD_AGENTS_BASE_URL', 'QODER_BASE_URL'] as const

/** Auto-created `self_hosted` environment name reused across local Web and Desktop runs. */
export const DEFAULT_SELF_HOSTED_ENV_NAME = 'dsh-agent-qoder-cloud-agents-local-03'

/** Preferred `cloud` sandbox environment names checked (or auto-created) for cloud handoff runs. */
export const DEFAULT_CLOUD_ENV_NAME = 'dsh-agent-qoder-cloud-agents-cloud'
export const PREFERRED_CLOUD_ENV_NAMES = [
  'dsh-agent-qoder-cloud-agents-cloud',
  'dsh-default',
  'Default',
  'cloud',
] as const

/** Optional env keys overriding the target `cloud` sandbox environment ID during handoff. */
export const DEFAULT_CLOUD_ENV_ID_KEYS = ['QODER_CLOUD_AGENTS_CLOUD_ENV_ID'] as const

/** Name of the reusable Agent referenced by ID when creating a session. */
export const DEFAULT_BASE_AGENT_NAME = 'dsh-agent-qoder-cloud-agents-kernel-03'

/** Built-in server sandbox toolset identifier, disabled when all tools run via dsh custom_tool. */
export const BUILTIN_AGENT_TOOLSET_TYPE = 'agent_toolset_20260401' as const

/** Consecutive SSE reconnect attempts tolerated within a single model step. */
export const MAX_STREAM_RECONNECTS = 5
