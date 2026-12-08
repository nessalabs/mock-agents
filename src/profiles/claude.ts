import type { LoginState } from "../accounts/store.js"
import type { JsonObject } from "../engine/jsonrpc.js"
import {
  type Profile,
  mcpHandshake,
  RECORDED_SESSION,
  clone,
  recording,
  replaceSessionId,
  resultOf,
} from "./profile.js"

import { FAILURES, acpFailure, authStatus } from "./claude-native.js"

const frames = recording("claude-agent-acp-0.76.0.handshake.json")

function claudeOptions(params: JsonObject): JsonObject {
  const meta = params["_meta"]
  const code = typeof meta === "object" && meta !== null && !Array.isArray(meta) ? meta["claudeCode"] : undefined
  const options = typeof code === "object" && code !== null && !Array.isArray(code) ? code["options"] : undefined
  return typeof options === "object" && options !== null && !Array.isArray(options) ? options : {}
}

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
  accountVariable: "CLAUDE_CONFIG_DIR",
  requested: (params) => {
    const options = claudeOptions(params)
    const model = options["model"]
    const mode = options["permissionMode"]
    return {
      ...(typeof model === "string" && model !== "" ? { model } : {}),
      ...(typeof mode === "string" && mode !== "" ? { mode } : {}),
    }
  },
  mcpToolKind: "other",
  failureText: (kind) => (kind === "usage-limit" || kind === "sign-in-expired" ? FAILURES[kind].text : undefined),
}
