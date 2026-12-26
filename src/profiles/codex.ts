import type { LoginState } from "../accounts/store.js"
import type { JsonObject } from "../engine/jsonrpc.js"
import { CODEX_MODEL, codexConfiguredModel } from "../model/launch.js"
import { UNAUTHORIZED_MESSAGE, USAGE_LIMIT_MESSAGE, acpFrame } from "./codex-failures.js"
import { type Profile, clone, mcpHandshake, recording, resultOf } from "./profile.js"

const frames = recording("codex-acp-1.12.0.handshake.json")

export const CODEX_MODELS = ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"] as const

const MODES = [
  { id: "read-only", name: "Ask for approval", description: "Always ask to edit external files and use the internet", _meta: { kind: "standard" } },
  { id: "agent", name: "Approve for me", description: "Only ask for actions detected as potentially unsafe", _meta: { kind: "auto_review" } },
  { id: "agent-full-access", name: "Full access", description: "Unrestricted access to the internet and any file on your computer", _meta: { kind: "full_access" } },
]

export const codex: Profile = {
  agent: "codex",
  command: "mock-codex",
  adapter: { name: "@agentclientprotocol/codex-acp", version: "1.12.0" },
  recorded: { initialize: true, sessionNew: false },
  account: { variable: "CODEX_HOME", fallback: ".codex", file: "auth.json" },
  promptQueue: "keep",
  steering: { idle: "start-turn", asking: "inject" },
  sessionNewNeedsLogin: true,
  fullAccessMode: "agent-full-access",
  refusesUnknownMode: true,
  mcpHandshake: mcpHandshake("codex"),
  accountVariable: "CODEX_HOME",
  modelPick: (_params, env) => {
    const named = codexConfiguredModel(env)
    return named === undefined ? undefined : { added: [named], asked: named, runs: named, fallback: CODEX_MODEL }
  },
  initialize: () => clone(resultOf(frames, 1)),
  authStatus(login: LoginState): JsonObject {
    if (login.kind !== "signed-in") return { authStatus: { kind: "none", label: "Not logged in" } }
    if (login.login.method === "api-key") return { authStatus: { kind: "api_key", label: "OpenAI API key" } }
    return { authStatus: { kind: "account", label: "ChatGPT Plus", account: { email: login.login.account, plan: "plus" } } }
  },

  sessionNew: (sessionId: string) => ({
    sessionId,
    modes: { availableModes: MODES, currentModeId: "agent" },
    configOptions: [
      {
        id: "mode",
        name: "Mode",
        description: "Approval and sandboxing preset for the session",
        category: "mode",
        type: "select",
        currentValue: "agent",
        options: MODES.map(({ id, name, description, _meta }) => ({ value: id, name, description, _meta })),
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gpt-5.6-terra",
        options: CODEX_MODELS.map((value) => ({ value, name: value })),
      },
      {
        id: "reasoning_effort",
        name: "Reasoning effort",
        category: "thought_level",
        type: "select",
        currentValue: "medium",
        options: ["low", "medium", "high"].map((value) => ({ value, name: value })),
      },
    ],
  }),
  sessionNotifications: () => [],
  signInExpired: acpFrame(UNAUTHORIZED_MESSAGE, "unauthorized"),
  usageLimit: acpFrame(USAGE_LIMIT_MESSAGE, "usageLimitExceeded"),
  mcpToolKind: "execute",
  rejectCancels: (kind) => kind === "edit",
  failureText: (kind) =>
    kind === "usage-limit" ? `${USAGE_LIMIT_MESSAGE}\n\n` : kind === "sign-in-expired" ? `${UNAUTHORIZED_MESSAGE}\n\n` : undefined,
}
