import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { profileFor } from "./profiles/index.js"

export { MockAgent, serve, type AgentOptions } from "./engine/agent.js"
export { Peer, RpcError } from "./engine/jsonrpc.js"
export { step, initialSession, mayEmit, type SessionState, type SessionEvent } from "./engine/session.js"
export { parseScenario, loadScenario, type Scenario, type Step, type Turn } from "./fixtures/scenario.js"
export { PROFILES, TEST_PROFILES, profileFor } from "./profiles/index.js"
export type { Profile } from "./profiles/profile.js"

const cli = join(dirname(fileURLToPath(import.meta.url)), "cli")

export function mockAgent(
  agent: "claude" | "codex" | "opencode" | "kiro" | "antigravity" | "quokka",
  options: { scenario?: string; control?: string; assumeSignedIn?: boolean; holdsAsks?: boolean; acceptBeforePause?: boolean } = {},
): { command: string; args: string[] } {
  return {
    command: process.execPath,
    args: [
      join(cli, `${profileFor(agent).command}.js`),
      "acp",
      ...(options.scenario ? ["--scenario", options.scenario] : []),
      ...(options.control ? ["--control", options.control] : []),
      ...(options.assumeSignedIn ? ["--assume-signed-in"] : []),
      ...(options.holdsAsks ? ["--holds-asks"] : []),
      ...(options.acceptBeforePause ? ["--accept-before-pause"] : []),
    ],
  }
}

export * from "./fixture/script.js"
export { createAgent } from "./fixture/create.js"
export { mockApi } from "./fixture/model.js"
export type { ToolCall, MemoryGrowth } from "./fixture/tools.js"
export {
  KNOWN_CAPABILITIES,
  EVAL_CAPABILITIES,
  isCapability,
  type Capability,
  type CapabilityManifest,
} from "./eval/capabilities.js"
export {
  CONTROL_ENV,
  ControlFile,
  type ClockWarpLine,
  type FaultsFile,
  type FrameLine,
  type LaunchLine,
  type ModelCallLine,
} from "./eval/control.js"
export type { AdversarialFaults, AdversarialBehaviour, ReviewIds, CredentialKind, ModelClient, ModelRequest } from "./model/index.js"
export { ADVERSARIAL_BEHAVIOURS } from "./model/index.js"
export { MODEL_CAPABILITIES } from "./model/capabilities.js"
export {
  fakeProvider,
  fingerprint,
  seededUsage,
  FAKE_MODELS,
  FAKE_PRICES,
  type FakeProvider,
  type FakeProviderOptions,
  type ProviderRecord,
  type Usage,
} from "./fixture/provider.js"
export {
  DEADLINES,
  type Deadlines,
  type ModelCallRequest,
  type ModelCallResult,
  type ModelPort,
} from "./engine/turns.js"
export { ControlTap, controlTap } from "./eval/tap.js"
