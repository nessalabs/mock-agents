import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export { MockAgent, serve, type AgentOptions } from "./engine/agent.js"
export { Peer, RpcError } from "./engine/jsonrpc.js"
export { step, initialSession, mayEmit, type SessionState, type SessionEvent } from "./engine/session.js"
export { parseScenario, loadScenario, type Scenario, type Step, type Turn } from "./fixtures/scenario.js"
export { PROFILES, profileFor } from "./profiles/index.js"
export type { Profile } from "./profiles/profile.js"

const cli = join(dirname(fileURLToPath(import.meta.url)), "cli")

export function mockAgent(
  agent: "claude" | "codex" | "opencode" | "kiro",
  options: { scenario?: string; control?: string; assumeSignedIn?: boolean } = {},
): { command: string; args: string[] } {
  return {
    command: process.execPath,
    args: [
      join(cli, `mock-${agent}.js`),
      "acp",
      ...(options.scenario ? ["--scenario", options.scenario] : []),
      ...(options.control ? ["--control", options.control] : []),
      ...(options.assumeSignedIn ? ["--assume-signed-in"] : []),
    ],
  }
}
