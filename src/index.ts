import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { profileFor } from "./profiles/index.js"

export { MockAgent, serve, type AgentOptions } from "./engine/agent.js"
export { Peer, RpcError } from "./engine/jsonrpc.js"
export { step, initialSession, mayEmit, type SessionState, type SessionEvent } from "./engine/session.js"
export { parseScenario, loadScenario, type Scenario, type Step, type Turn } from "./fixtures/scenario.js"
export { PROFILES, profileFor } from "./profiles/index.js"
export type { Profile } from "./profiles/profile.js"

const cli = join(dirname(fileURLToPath(import.meta.url)), "cli")

export function mockAgent(
  agent: "claude" | "codex" | "opencode" | "kiro" | "antigravity",
  options: { scenario?: string; control?: string; assumeSignedIn?: boolean } = {},
): { command: string; args: string[] } {
  return {
    command: process.execPath,
    args: [
      join(cli, `${profileFor(agent).command}.js`),
      "acp",
      ...(options.scenario ? ["--scenario", options.scenario] : []),
      ...(options.control ? ["--control", options.control] : []),
      ...(options.assumeSignedIn ? ["--assume-signed-in"] : []),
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
  type ModelCallLine,
} from "./eval/control.js"
export type { AdversarialFaults, CredentialKind, ModelClient, ModelRequest } from "./model/index.js"
export { MODEL_CAPABILITIES } from "./model/capabilities.js"
