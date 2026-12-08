import type { LoginState } from "../accounts/store.js"
import type { JsonObject } from "../engine/jsonrpc.js"
import { UNAUTHORIZED_MESSAGE, USAGE_LIMIT_MESSAGE, acpFrame } from "./codex-failures.js"
import { type Profile, clone, mcpHandshake, recording, resultOf } from "./profile.js"

const frames = recording("codex-acp-1.12.0.handshake.json")

const MODES = [
  { id: "read-only", name: "Read Only", description: "Codex can read files and answer questions." },
  { id: "auto", name: "Default", description: "Codex can read and edit files in the workspace." },
  { id: "agent-full-access", name: "Full Access", description: "Codex can edit files and run commands without asking." },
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
  mcpHandshake: mcpHandshake("codex"),
  accountVariable: "CODEX_HOME",
  initialize: () => clone(resultOf(frames, 1)),
  authStatus(login: LoginState): JsonObject {
    if (login.kind !== "signed-in") return { authStatus: { kind: "none", label: "Not logged in" } }
    if (login.login.method === "api-key") return { authStatus: { kind: "api_key", label: "OpenAI API key" } }
    return { authStatus: { kind: "account", label: "ChatGPT Plus", account: { email: login.login.account, plan: "plus" } } }
  },

  sessionNew: (sessionId: string) => ({
    sessionId,
    modes: { currentModeId: "auto", availableModes: MODES },
    configOptions: [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: "auto",
        options: MODES.map(({ id, name, description }) => ({ value: id, name, description })),
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gpt-5.6-terra",
        options: [
          { value: "gpt-5.6-terra", name: "gpt-5.6-terra" },
          { value: "gpt-5.6-luna", name: "gpt-5.6-luna" },
        ],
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
