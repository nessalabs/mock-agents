import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Json } from "../engine/jsonrpc.js"
import { parseToml, tableAt } from "./toml.js"

export type ModelAgent = "claude" | "codex"
export type WireApi = "anthropic" | "responses"

export interface HelperSpec {
  readonly command: string
  readonly args: readonly string[] | null
  readonly ttlMs: number
}

export interface ModelLaunch {
  readonly agent: ModelAgent
  readonly api: WireApi
  readonly baseUrl: string
  readonly helper: HelperSpec
  readonly model: string
  readonly env: NodeJS.ProcessEnv
}

export const CLAUDE_HELPER_TTL_MS = 300_000
export const CODEX_HELPER_TTL_MS = 300_000
export const CLAUDE_MODEL = "claude-opus-5"
export const CODEX_MODEL = "gpt-6-astra"

function text(value: Json | undefined): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined
}

function field(value: Json | undefined, key: string): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key) ? value[key] : undefined
}

export function claudeSessionSettings(params: Json | undefined): Json | undefined {
  return field(field(field(field(params, "_meta"), "claudeCode"), "options"), "settings")
}

export function claudeSettingSources(params: Json | undefined): Json | undefined {
  return field(field(field(field(params, "_meta"), "claudeCode"), "options"), "settingSources")
}

export function claudeSessionPin(params: Json | undefined): string | undefined {
  return text(field(field(field(field(params, "_meta"), "claudeCode"), "options"), "model"))
}

export function claudeArgvPin(argv: readonly string[]): string | undefined {
  let found: string | undefined
  argv.forEach((arg, at) => {
    if (arg === "--model") found = argv[at + 1]
    else if (arg.startsWith("--model=")) found = arg.slice("--model=".length)
  })
  return text(found)
}

export function claudeRunsModel(pin: string | undefined, env: NodeJS.ProcessEnv, settings: Json | undefined): string | undefined {
  return pin ?? text(env["ANTHROPIC_MODEL"]) ?? text(field(settings, "model"))
}

export function claudeCliModel(named: string | undefined): string {
  return named === undefined || named === "default" ? CLAUDE_MODEL : named
}

export function claudeArgvSettings(argv: readonly string[]): Json | undefined {
  let found: string | undefined
  argv.forEach((arg, at) => {
    if (arg === "--settings") found = argv[at + 1]
    else if (arg.startsWith("--settings=")) found = arg.slice("--settings=".length)
  })
  if (found === undefined) return undefined
  const source = found.trimStart().startsWith("{") ? found : existsSync(found) ? readFileSync(found, "utf8") : undefined
  if (source === undefined) return undefined
  try {
    return JSON.parse(source) as Json
  } catch {
    return undefined
  }
}

function positive(value: string | number | undefined, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function claudeLaunch(env: NodeJS.ProcessEnv, settings: Json | undefined, pin?: string): ModelLaunch | null {
  const base = text(env["ANTHROPIC_BASE_URL"])
  const command = text(field(settings, "apiKeyHelper"))
  if (!command) return null
  if (!base) throw new Error("apiKeyHelper is set but ANTHROPIC_BASE_URL is not: the mock never calls a real provider")
  return {
    agent: "claude",
    api: "anthropic",
    baseUrl: base.replace(/\/+$/, ""),
    helper: { command, args: null, ttlMs: positive(env["CLAUDE_CODE_API_KEY_HELPER_TTL_MS"], CLAUDE_HELPER_TTL_MS) },
    model: claudeCliModel(claudeRunsModel(pin, env, settings)),
    env,
  }
}

export function codexConfiguredModel(env: NodeJS.ProcessEnv): string | undefined {
  const config = text(env["CODEX_CONFIG"])
  return config === undefined ? undefined : text(field(JSON.parse(config) as Json, "model"))
}

export function codexHome(env: NodeJS.ProcessEnv): string {
  return text(env["CODEX_HOME"]) ?? join(text(env["HOME"]) ?? homedir(), ".codex")
}

export function codexLaunch(env: NodeJS.ProcessEnv): ModelLaunch | null {
  const home = text(env["CODEX_HOME"])
  if (!home) return null
  const path = join(home, "config.toml")
  if (!existsSync(path)) return null
  let config: ReturnType<typeof parseToml>
  try {
    config = parseToml(readFileSync(path, "utf8"))
  } catch {
    return null
  }
  const id = config["model_provider"]
  if (typeof id !== "string") return null
  const provider = tableAt(config, "model_providers", id)
  const auth = tableAt(config, "model_providers", id, "auth")
  const command = auth?.["command"]
  if (typeof command !== "string" || command === "") return null
  const base = provider?.["base_url"]
  if (typeof base !== "string" || base === "") throw new Error(`config.toml: model provider ${id} has an auth command but no base_url`)
  const wire = provider?.["wire_api"] ?? "responses"
  if (wire !== "responses") throw new Error(`config.toml: model provider ${id} is not wire_api "responses"`)
  const args = auth?.["args"]
  const refresh = auth?.["refresh_interval_ms"]
  const model = codexConfiguredModel(env) ?? config["model"]
  return {
    agent: "codex",
    api: "responses",
    baseUrl: base.replace(/\/+$/, ""),
    helper: {
      command,
      args: Array.isArray(args) ? args.map(String) : [],
      ttlMs: positive(typeof refresh === "number" ? refresh : undefined, CODEX_HELPER_TTL_MS),
    },
    model: typeof model === "string" && model !== "" ? model : CODEX_MODEL,
    env,
  }
}

export interface LaunchSource {
  readonly env: NodeJS.ProcessEnv
  readonly sessionParams?: Json
  readonly argv?: readonly string[]
}

export function modelLaunch(agent: string, source: LaunchSource): ModelLaunch | null {
  if (agent === "claude") {
    return source.argv
      ? claudeLaunch(source.env, claudeArgvSettings(source.argv), claudeArgvPin(source.argv))
      : claudeLaunch(source.env, claudeSessionSettings(source.sessionParams), claudeSessionPin(source.sessionParams))
  }
  if (agent === "codex") return codexLaunch(source.env)
  return null
}
