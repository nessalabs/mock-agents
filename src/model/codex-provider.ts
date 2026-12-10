import { existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { codexHome } from "./launch.js"
import { parseToml, tableAt, type TomlTable } from "./toml.js"

const CONFIG_LIMIT = 1 << 20
const OPENAI = "openai"

export interface CustomProvider {
  readonly id: string
  readonly envKey: string | null
}

function parsed(text: string): TomlTable | null {
  try {
    return parseToml(text)
  } catch {
    return null
  }
}

export function selectedProvider(text: string): CustomProvider | null {
  const config = parsed(text)
  if (config === null) return null
  const profile = config["profile"]
  const chosen = typeof profile === "string" ? tableAt(config, "profiles", profile)?.["model_provider"] : undefined
  const id = chosen ?? config["model_provider"]
  if (typeof id !== "string" || id === OPENAI) return null
  const entry = tableAt(config, "model_providers", id)
  if (entry === undefined || entry["requires_openai_auth"] === true) return null
  const envKey = entry["env_key"]
  return { id, envKey: typeof envKey === "string" && envKey !== "" ? envKey : null }
}

export function codexProvider(env: NodeJS.ProcessEnv): string | null {
  const path = join(codexHome(env), "config.toml")
  if (!existsSync(path) || !statSync(path).isFile() || statSync(path).size > CONFIG_LIMIT) return null
  const text = readFileSync(path, "utf8")
  const config = parsed(text)
  const provider = selectedProvider(text)
  if (config === null || provider === null) return null
  if (tableAt(config, "model_providers", provider.id, "auth") !== undefined) return null
  if (provider.envKey === null || !env[provider.envKey]) return null
  return provider.id
}
