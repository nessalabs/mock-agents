import type { LoginState } from "../accounts/store.js"
import type { FailureKind } from "../engine/turns.js"
import type { JsonObject } from "../engine/jsonrpc.js"
import type { ClaudeProvider } from "../model/claude-provider.js"
import { CLAUDE_MODEL } from "../model/launch.js"
import type { ErrorFrame } from "./profile.js"

export const CLAUDE_CODE_VERSION = "2.1.257"
export const MODEL = CLAUDE_MODEL

export interface FailureShape {
  readonly text: string
  readonly error: string
  readonly status: number | null
}

export const FAILURES: Record<FailureKind, FailureShape> = {
  "usage-limit": { text: "You've hit your weekly limit · resets in 3 days", error: "rate_limit", status: 429 },
  "sign-in-expired": { text: "Failed to authenticate: OAuth session expired and could not be refreshed", error: "authentication_failed", status: 401 },
  "auth-required": { text: "Not logged in · Please run /login", error: "authentication_failed", status: null },
  fail: { text: "", error: "unknown", status: null },
}

export const API_KEY_SOURCE = "/login managed key"
export const PLAN = "max"

export function acpFailure(kind: "usage-limit" | "sign-in-expired"): ErrorFrame {
  const shape = FAILURES[kind]
  return { code: -32603, message: `Internal error: ${shape.text}`, data: { errorKind: shape.error } }
}

export function authStatus(login: LoginState): JsonObject {
  if (login.kind !== "signed-in") return { kind: "none", label: "Not logged in" }
  if (login.login.method === "api-key") return { kind: "api_key", label: "Anthropic API key", detail: API_KEY_SOURCE }
  return { kind: "account", label: "Claude Max", account: { plan: PLAN, email: login.login.account } }
}

const MODELS = [
  { value: "default", resolvedModel: MODEL, displayName: "Default (recommended)", description: "Mock default model" },
  { value: "sonnet", resolvedModel: "claude-sonnet-5", displayName: "Sonnet", description: "Mock fast model" },
  { value: "haiku", resolvedModel: "claude-haiku-5", displayName: "Haiku", description: "Mock small model" },
].map((model) => ({ ...model, supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] }))

const COMMANDS = [
  { name: "compact", description: "Mock: summarize the conversation so far", argumentHint: "" },
  { name: "review", description: "Mock: review the current changes", argumentHint: "" },
]

const AGENTS = [{ name: "general-purpose", description: "Mock agent for any task" }]

function account(login: LoginState): JsonObject {
  if (login.kind !== "signed-in" && login.kind !== "expired") return { apiProvider: "firstParty" }
  if (login.login.method === "api-key") return { apiKeySource: API_KEY_SOURCE, apiProvider: "firstParty" }
  return { email: login.login.account, subscriptionType: PLAN, apiProvider: "firstParty" }
}

export function initializeResponse(login: LoginState, permissionMode: string, provider?: ClaudeProvider): JsonObject {
  return {
    commands: COMMANDS,
    agents: AGENTS,
    output_style: "default",
    available_output_styles: ["default"],
    models: MODELS,
    account: provider === undefined ? account(login) : { apiProvider: provider },
    pid: process.pid,
    current_permission_mode: permissionMode,
    hooks_applied: true,
    analytics_disabled: true,
    fast_mode_state: "off",
    session_state: "idle",
  }
}

export function systemInit(cwd: string, args: { readonly mcpServers: readonly { readonly name: string }[] }, permissionMode: string): JsonObject {
  return {
    type: "system",
    subtype: "init",
    cwd,
    tools: ["Bash", "Edit", "Read", "Write", "TodoWrite"],
    mcp_servers: args.mcpServers.map((server) => ({ name: server.name, status: "connected" })),
    model: MODEL,
    permissionMode,
    slash_commands: COMMANDS.map((command) => command.name),
    claude_code_version: CLAUDE_CODE_VERSION,
    output_style: "default",
    agents: AGENTS.map((agent) => agent.name),
    skills: [],
    plugins: [],
    analytics_disabled: true,
    capabilities: ["msg_lifecycle_v1"],
  }
}
