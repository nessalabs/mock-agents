import type { LoginState } from "../accounts/store.js"
import type { JsonObject } from "../engine/jsonrpc.js"
import type { McpCall } from "../fixtures/scenario.js"
import {
  type Profile,
  mcpHandshake,
  RECORDED_SESSION,
  clone,
  recording,
  replaceSessionId,
  resultOf,
} from "./profile.js"

import { CLAUDE_MODEL, claudeCliModel, claudeRunsModel, claudeSessionPin, claudeSessionSettings, claudeSettingSources } from "../model/launch.js"
import { listedAs } from "../model/claude-provider.js"
import { FAILURES, acpFailure, authStatus } from "./claude-native.js"

const frames = recording("claude-agent-acp-0.76.0.handshake.json")

export const claude: Profile = {
  agent: "claude",
  command: "mock-claude",
  adapter: { name: "@agentclientprotocol/claude-agent-acp", version: "0.76.0" },
  recorded: { initialize: true, sessionNew: true },
  account: { variable: "CLAUDE_CONFIG_DIR", fallback: ".claude", file: ".credentials.json" },
  promptQueue: "cancel-all",
  steering: { idle: "prompt-required", asking: "hold" },
  sessionNewNeedsLogin: false,
  fullAccessMode: "bypassPermissions",
  initialize: () => clone(resultOf(frames, 1)),
  authStatus: (login: LoginState): JsonObject => ({ authStatus: authStatus(login) }),
  sessionNew: (sessionId: string) =>
    replaceSessionId(resultOf(frames, 2), RECORDED_SESSION, sessionId) as JsonObject,
  sessionNotifications: (sessionId: string) =>
    frames
      .filter((frame) => frame["method"] === "session/update")
      .map((frame) => replaceSessionId(frame["params"] ?? {}, RECORDED_SESSION, sessionId) as JsonObject),
  signInExpired: acpFailure("sign-in-expired"),
  usageLimit: acpFailure("usage-limit"),
  permissionShowsOldText: false,
  mcpHandshake: mcpHandshake("claude"),
  mcpCallMeta: (id) => ({ "claudecode/toolUseId": id }),
  toolMeta: claudeToolMeta,
  accountVariable: "CLAUDE_CONFIG_DIR",
  modelPick: (params, env) => {
    const settings = claudeSessionSettings(params)
    const named = claudeRunsModel(claudeSessionPin(params), env, settings)
    const custom = env["ANTHROPIC_CUSTOM_MODEL_OPTION"]
    const alias = listedAs(named, settings, claudeSettingSources(params), env)
    const asked = alias ?? env["ANTHROPIC_MODEL"]
    return {
      added: [named, alias, custom].filter((each): each is string => typeof each === "string" && each !== ""),
      ...(asked ? { asked } : {}),
      runs: claudeCliModel(named),
      fallback: CLAUDE_MODEL,
    }
  },
  mcpToolKind: "other",
  failureText: (kind) => (kind === "usage-limit" || kind === "sign-in-expired" ? FAILURES[kind].text : undefined),
}

const CLAUDE_TOOL_BY_KIND: Readonly<Record<string, string>> = {
  read: "Read",
  edit: "Edit",
  search: "Grep",
  execute: "Bash",
  fetch: "WebFetch",
}

function claudeToolMeta(tool: { readonly title: string; readonly kind?: string; readonly call?: McpCall }): JsonObject | undefined {
  const toolName = tool.call
    ? `mcp__${tool.call.server}__${tool.call.tool}`
    : tool.kind && Object.hasOwn(CLAUDE_TOOL_BY_KIND, tool.kind)
      ? CLAUDE_TOOL_BY_KIND[tool.kind]
      : undefined
  return toolName === undefined ? undefined : { claudeCode: { toolName } }
}
