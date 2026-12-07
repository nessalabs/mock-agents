import type { JsonObject } from "../engine/jsonrpc.js"
import type { Profile } from "./profile.js"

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

function modeSession(sessionId: string, modes: Array<{ id: string; name: string }>, current: string): JsonObject {
  return {
    sessionId,
    modes: { currentModeId: current, availableModes: modes },
    configOptions: [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: current,
        options: modes.map(({ id, name }) => ({ value: id, name })),
      },
    ],
  }
}

const NO_LIMIT = { code: -32603, message: "Usage limit exceeded" }

export const opencode: Profile = {
  agent: "opencode",
  command: "mock-opencode",
  adapter: { name: "OpenCode", version: "1.18.31" },
  recorded: { initialize: false, sessionNew: false },
  account: null,
  promptQueueing: false,
  sessionNewNeedsLogin: false,
  fullAccessMode: null,
  initialize: () => keyedInitialize("OpenCode", "1.18.31"),
  authStatus: () => null,
  sessionNew: (sessionId) =>
    modeSession(sessionId, [
      { id: "build", name: "Build" },
      { id: "plan", name: "Plan" },
    ], "build"),
  sessionNotifications: () => [],
  signInExpired: { code: -32000, message: "Authentication required" },
  usageLimit: NO_LIMIT,
}

export const kiro: Profile = {
  agent: "kiro",
  command: "mock-kiro",
  adapter: { name: "Kiro CLI Agent", version: "3.8.0" },
  recorded: { initialize: false, sessionNew: false },
  account: null,
  promptQueueing: false,
  sessionNewNeedsLogin: false,
  fullAccessMode: null,
  initialize: () => keyedInitialize("Kiro CLI Agent", "3.8.0"),
  authStatus: () => null,
  sessionNew: (sessionId) =>
    modeSession(sessionId, [
      { id: "kiro_default", name: "kiro_default" },
      { id: "kiro_planner", name: "kiro_planner" },
      { id: "kiro_guide", name: "kiro_guide" },
    ], "kiro_default"),
  sessionNotifications: () => [],
  signInExpired: { code: -32000, message: "Authentication required" },
  usageLimit: NO_LIMIT,
}
