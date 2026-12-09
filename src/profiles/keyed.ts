import type { JsonObject } from "../engine/jsonrpc.js"
import {
  kiroAuthStatus,
  kiroPermissionInput,
  kiroToolMeta,
  opencodePermissionInput,
  opencodeResourcePermission,
} from "../native/acp.js"
import {
  type Profile,
  RECORDED_SESSION,
  clone,
  mcpHandshake,
  recording,
  replaceSessionId,
  resultOf,
} from "./profile.js"

const opencodeFrames = recording("opencode-1.18.31.handshake.json")
const kiroFrames = recording("kiro-cli-3.8.0.handshake.json")

function keyedInitialize(name: string, version: string): JsonObject {
  return {
    protocolVersion: 1,
    agentInfo: { name, version },
    agentCapabilities: {
      loadSession: false,
      promptCapabilities: { image: true },
      sessionCapabilities: { resume: {} },
    },
    authMethods: [],
  }
}

const NO_LIMIT = { code: -32603, message: "Usage limit exceeded" }

export const opencode: Profile = {
  agent: "opencode",
  command: "mock-opencode",
  adapter: { name: "OpenCode", version: "1.18.31" },
  mcpHandshake: mcpHandshake("opencode"),
  recorded: { initialize: true, sessionNew: true },
  account: null,
  promptQueue: "refuse",
  sessionNewNeedsLogin: false,
  fullAccessMode: null,
  refusesUnknownMode: true,
  initialize: () => clone(resultOf(opencodeFrames, 1)),
  authStatus: () => null,
  sessionNew: (sessionId) =>
    replaceSessionId(resultOf(opencodeFrames, 2), RECORDED_SESSION, sessionId) as JsonObject,
  sessionNotifications: (sessionId) =>
    opencodeFrames
      .filter((frame) => frame["method"] === "session/update")
      .map((frame) => replaceSessionId(frame["params"] ?? {}, RECORDED_SESSION, sessionId) as JsonObject),
  permissionRawInput: opencodePermissionInput,
  requiresPermissionForTool: opencodeResourcePermission,
  signInExpired: { code: -32000, message: "Authentication required" },
  usageLimit: NO_LIMIT,
}

export const kiro: Profile = {
  agent: "kiro",
  command: "mock-kiro",
  adapter: { name: "Kiro CLI Agent", version: "3.8.0" },
  mcpHandshake: mcpHandshake("kiro"),
  modeIsModel: true,
  recorded: { initialize: true, sessionNew: true },
  account: { variable: "KIRO_HOME", fallback: ".kiro", file: "auth.json" },
  accountVariable: "KIRO_HOME",
  promptQueue: "refuse",
  sessionNewNeedsLogin: false,
  fullAccessMode: null,
  refusesUnknownMode: true,
  initialize: () => clone(resultOf(kiroFrames, 1)),
  authStatus: kiroAuthStatus,
  sessionNew: (sessionId) =>
    replaceSessionId(resultOf(kiroFrames, 2), RECORDED_SESSION, sessionId) as JsonObject,
  sessionNotifications: () => [],
  toolMeta: kiroToolMeta,
  permissionRawInput: kiroPermissionInput,
  signInExpired: { code: -32000, message: "Authentication required" },
  usageLimit: NO_LIMIT,
}

export const quokka: Profile = {
  agent: "quokka",
  command: "mock-quokka",
  adapter: { name: "Quokka ACP", version: "1.0.0" },
  recorded: { initialize: false, sessionNew: false },
  account: null,
  accountVariable: "QUOKKA_HOME",
  promptQueue: "refuse",
  sessionNewNeedsLogin: false,
  fullAccessMode: null,
  initialize: () => ({ ...keyedInitialize("Quokka ACP", "1.0.0"), _meta: { steering: { supported: false } } }),
  authStatus: () => null,
  sessionNew: (sessionId) => ({ sessionId }),
  sessionNotifications: () => [],
  signInExpired: { code: -32000, message: "Authentication required" },
  usageLimit: NO_LIMIT,
}
