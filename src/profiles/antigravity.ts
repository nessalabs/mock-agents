import type { JsonObject } from "../engine/jsonrpc.js"
import { type Profile, mcpHandshake } from "./profile.js"

const VERSION = "1.5.25"

const TIER = { name: "Google AI Pro", id: "g1-pro-tier", upgradeUri: "https://antigravity.google/upgrade" }

const MODES = [
  { id: "default", name: "Default" },
  { id: "accept-edits", name: "Accept edits" },
  { id: "auto", name: "Auto" },
  { id: "plan", name: "Plan" },
]

const MODELS: readonly [string, ...string[]] = ["gemini-4-neon", "claude-opus-5-5", "claude-sonnet-5-5"]

const THOUGHT_LEVELS = ["low", "medium", "high", "xhigh"]

const CONTEXT_SIZE = 1048576

export const antigravity: Profile = {
  agent: "antigravity",
  command: "mock-agy",
  adapter: { name: "Antigravity ACP Server", version: VERSION },
  mcpHandshake: mcpHandshake("antigravity"),
  recorded: { initialize: false, sessionNew: false },
  account: { variable: "HOME", fallback: "", file: ".antigravity-mock/login.json" },
  promptQueue: "refuse",
  sessionNewNeedsLogin: true,
  fullAccessMode: null,
  initialize: (): JsonObject => ({
    protocolVersion: 1,
    agentInfo: { name: "Antigravity ACP Server", version: VERSION },
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, embeddedContext: true },
      mcpCapabilities: { http: true, sse: false },
      sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {}, fork: {} },
      auth: { logout: {} },
      _meta: { antigravity: { systemPrompt: { append: true }, autoReview: true } },
    },
    authMethods: [
      { id: "oauth-personal", name: "Sign in with Google" },
      { id: "oauth-business", name: "Sign in with Google (business)" },
      { id: "gemini-api-key", name: "Gemini API key", description: "Reads GEMINI_API_KEY" },
      { id: "agent-platform", name: "Google Cloud (application default credentials)" },
      { id: "terminal-login", name: "Sign in from the terminal", type: "terminal", args: ["--login"] },
    ],
  }),
  authStatus: () => null,
  sessionNew: (sessionId: string): JsonObject => ({
    sessionId,
    models: {
      currentModelId: `${MODELS[0]}-medium`,
      availableModels: MODELS.flatMap((model) => THOUGHT_LEVELS.map((level) => ({ modelId: `${model}-${level}`, name: `${model} (${level})` }))),
    },
    modes: { currentModeId: "default", availableModes: MODES },
    configOptions: [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: MODELS[0], options: MODELS.map((value) => ({ value, name: value })) },
      { id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: "medium", options: THOUGHT_LEVELS.map((value) => ({ value, name: value })) },
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: MODES.map(({ id, name }) => ({ value: id, name })) },
    ],
    _meta: { antigravity: { tier: TIER } },
  }),
  sessionNotifications: (sessionId: string): JsonObject[] => [
    { sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [] } },
    { sessionId, update: { sessionUpdate: "usage_update", used: 0, size: CONTEXT_SIZE } },
  ],
  signInExpired: { code: -32000, message: "Authentication required" },
  usageLimit: { code: 429, message: "Resource has been exhausted (e.g. check quota)." },
}

export function usageReport(limited: boolean, now: Date): JsonObject {
  const weekly = new Date(now.getTime() + 7 * 24 * 3600 * 1000).toISOString()
  const fiveHours = new Date(now.getTime() + 5 * 3600 * 1000).toISOString()
  const unused = "1970-01-01T00:00:00Z"
  const remaining = limited ? 0 : 1
  return {
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: remaining, reset_time: limited ? weekly : unused },
              { id: "gemini-5h", window: "5h", remaining_fraction: remaining, reset_time: limited ? fiveHours : unused },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: unused },
              { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: unused },
            ],
          },
        ],
      },
    },
  }
}
