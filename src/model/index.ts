import { ModelClient, type ClientOptions } from "./client.js"
import { modelLaunch, type LaunchSource } from "./launch.js"
export type { CredentialKind, ModelCallRequest, ModelCallResult, TurnOpening, CallLine, ClientOptions, ModelListing, ModelSurface } from "./client.js"
export { ModelClient, createModelClient, fingerprint, BACKOFF_SCALE_ENV, DEFAULT_BACKOFF_SCALE } from "./client.js"
export type { ModelLaunch, LaunchSource, ModelAgent, WireApi, HelperSpec } from "./launch.js"
export { modelLaunch, claudeLaunch, codexLaunch, claudeArgvSettings, claudeSessionSettings } from "./launch.js"
export { CLAUDE_POLICY, CODEX_POLICY, finalFrame } from "./policy.js"

export interface ModelRequest {
  readonly path: string
  readonly body: import("../engine/jsonrpc.js").Json
}

export type AdversarialFaults = { readonly [behaviour: string]: boolean }

export function modelPort(agent: string, source: LaunchSource, options: ClientOptions = {}): ModelClient | undefined {
  const launch = modelLaunch(agent, source)
  return launch ? new ModelClient(launch, options) : undefined
}
