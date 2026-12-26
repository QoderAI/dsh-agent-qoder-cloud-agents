import { CLOUD_WORKSPACE_PRESET_ID, QODER_CLOUD_AGENTS_PROVIDER } from './constants.ts'

export function isCloudWorkspacePreset(preset: string | null | undefined): boolean {
  return preset === CLOUD_WORKSPACE_PRESET_ID
}

export function isQoderPreset(preset: string): boolean {
  return preset === 'qoder-local' || preset === CLOUD_WORKSPACE_PRESET_ID || preset === 'qoder-chat'
}

/** The browser picker and the host selection guard must agree on the same providers. */
export function acceptsProvider(preset: string, provider: string): boolean {
  return isQoderPreset(preset) === (provider === QODER_CLOUD_AGENTS_PROVIDER)
}
