import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type ClaudeProvider = "bedrock" | "vertex"

export const CLAUDE_PROVIDER_SELECTORS: Readonly<Record<string, ClaudeProvider>> = {
  CLAUDE_CODE_USE_BEDROCK: "bedrock",
  CLAUDE_CODE_USE_VERTEX: "vertex",
}

const SETTINGS_LIMIT = 1 << 20

function truthy(value: unknown): boolean {
  const text = typeof value === "string" ? value.trim().toLowerCase() : typeof value === "number" || typeof value === "boolean" ? String(value) : ""
  return text === "1" || text === "true" || text === "yes" || text === "on"
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export function selected(env: Readonly<Record<string, unknown>>): ClaudeProvider | null {
  for (const [name, provider] of Object.entries(CLAUDE_PROVIDER_SELECTORS)) if (truthy(env[name])) return provider
  return null
}

export function claudeConfigDir(env: NodeJS.ProcessEnv): string {
  const configured = env["CLAUDE_CONFIG_DIR"]
  return configured !== undefined && configured !== "" ? configured : join(env["HOME"] ?? homedir(), ".claude")
}

export function userSettings(env: NodeJS.ProcessEnv): Readonly<Record<string, unknown>> {
  const path = join(claudeConfigDir(env), "settings.json")
  if (!existsSync(path) || statSync(path).size > SETTINGS_LIMIT) return {}
  try {
    return record(JSON.parse(readFileSync(path, "utf8")))
  } catch {
    return {}
  }
}

export function userSettingsEnv(env: NodeJS.ProcessEnv): Readonly<Record<string, unknown>> {
  return record(userSettings(env)["env"])
}

export function listedAs(model: string | undefined, sessionSettings: unknown, sources: unknown, env: NodeJS.ProcessEnv): string | undefined {
  if (model === undefined) return undefined
  const session = record(sessionSettings)
  const user = Array.isArray(sources) && sources.includes("user") ? userSettings(env) : {}
  const available = session["availableModels"] ?? user["availableModels"]
  const target = record(session["modelOverrides"] ?? user["modelOverrides"])[model]
  return Array.isArray(available) && typeof target === "string" && target !== "" ? target : undefined
}

export function claudeProvider(env: NodeJS.ProcessEnv): ClaudeProvider | null {
  return selected(env) ?? selected(userSettingsEnv(env))
}
