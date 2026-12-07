import type { LoginState } from "../accounts/store.js"
import type { JsonObject } from "../engine/jsonrpc.js"
import {
  type Profile,
  RECORDED_SESSION,
  clone,
  recording,
  replaceSessionId,
  resultOf,
} from "./profile.js"

const frames = recording("claude-agent-acp-0.76.0.handshake.json")

export const claude: Profile = {
  agent: "claude",
  command: "mock-claude",
  adapter: { name: "@agentclientprotocol/claude-agent-acp", version: "0.76.0" },
  recorded: { initialize: true, sessionNew: true },
  account: { variable: "CLAUDE_CONFIG_DIR", fallback: ".claude", file: ".credentials.json" },
  promptQueueing: true,
  sessionNewNeedsLogin: false,
  fullAccessMode: "bypassPermissions",
  initialize: () => clone(resultOf(frames, 1)),
  authStatus(login: LoginState): JsonObject {
    if (login.kind === "signed-in") {
      return { authStatus: { kind: "subscription", label: login.login.account } }
    }
    return { authStatus: { kind: "none", label: "Not logged in" } }
  },
  sessionNew: (sessionId: string) =>
    replaceSessionId(resultOf(frames, 2), RECORDED_SESSION, sessionId) as JsonObject,
  sessionNotifications: (sessionId: string) =>
    frames
      .filter((frame) => frame["method"] === "session/update")
      .map((frame) => replaceSessionId(frame["params"] ?? {}, RECORDED_SESSION, sessionId) as JsonObject),
  signInExpired: {
    code: -32603,
    message: "Failed to authenticate: OAuth session expired and could not be refreshed",
    data: { errorKind: "authentication_failed" },
  },
  usageLimit: { code: -32603, message: "You've hit your weekly limit" },
}
