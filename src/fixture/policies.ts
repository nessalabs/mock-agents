import { readFileSync } from "node:fs"
import type { JsonObject } from "../engine/jsonrpc.js"
import { Agent, ApprovalChoice as A } from "./script.js"
import { profileFor } from "../profiles/index.js"
import type { Profile } from "../profiles/profile.js"

interface Recorded {
  options: { optionId: string; name: string; kind: A }[]
  commandOptions?: Recorded["options"]
  modes?: JsonObject
  configModes: JsonObject[]
}
const pinned: Record<Agent, Recorded> = JSON.parse(
  readFileSync(new URL("../../../recordings/fixture-profiles.json", import.meta.url), "utf8"),
)
export function permissionOptions(agent: Agent, command: boolean, name: string) {
  const record = pinned[agent]
  return (command ? (record.commandOptions ?? record.options) : record.options).map((option) => ({
    ...option,
    name: option.name.replace("Lookup commands", name + " commands"),
  }))
}

export const rateMessage = "Local fixture rate limit reached"
export const geminiQuota = "Resource has been exhausted (e.g. check quota)."
export function fixtureProfile(agent: Agent): Profile {
  const base = profileFor(agent)
  const record = pinned[agent]
  const profile: Profile = {
    ...base,
    sessionNew(id, cwd) {
      const result = base.sessionNew(id, cwd)
      if (record.modes) result.modes = structuredClone(record.modes)
      else delete result.modes
      const rest = Array.isArray(result.configOptions)
        ? result.configOptions.filter(
            (option) =>
              typeof option === "object" && option !== null && !Array.isArray(option) && option.category !== "mode",
          )
        : []
      result.configOptions = [...structuredClone(record.configModes), ...rest]
      return result
    },
  }
  const message = "API Error: Request rejected (429) · " + rateMessage
  switch (agent) {
    case Agent.Claude:
      return {
        ...profile,
        usageLimit: { code: -32603, message: "Internal error: " + message, data: { errorKind: "rate_limit" } },
        failureText: (kind) => (kind === "usage-limit" ? message : profile.failureText?.(kind)),
      }
    case Agent.Kiro:
      return {
        ...profile,
        usageLimit: {
          code: -32000,
          message: "You've reached your monthly usage limit. Please return next month to continue building.",
          data: { errorType: "UsageLimitReachedError", retryErrorType: "CLIENT_ERROR", actions: ["viewUsage"] },
        },
      }
    case Agent.OpenCode:
      return {
        ...profile,
        usageLimit: {
          code: -32603,
          message: "Internal error: " + rateMessage,
          data: { service: "session", errorName: "APIError" },
        },
      }
    default:
      return profile
  }
}
