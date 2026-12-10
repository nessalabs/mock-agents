import { existsSync, readFileSync } from "node:fs"
import type { JsonObject } from "../engine/jsonrpc.js"
import type { Profile } from "../profiles/profile.js"

export const LAUNCHER_ENV = "MOCK_AGENTS_LAUNCHER"

const VERSION = /^[0-9A-Za-z.+-]{1,64}$/

export function reportedVersion(env: NodeJS.ProcessEnv, entry: string | undefined): string | undefined {
  const launcher = env[LAUNCHER_ENV] || entry
  if (!launcher) return undefined
  const sidecar = `${launcher}.version`
  if (!existsSync(sidecar)) return undefined
  const version = readFileSync(sidecar, "utf8").trim()
  if (!VERSION.test(version)) throw new Error(`${sidecar} does not hold a version: ${JSON.stringify(version)}`)
  return version
}

const VERSION_LINES: Readonly<Record<string, (version: string) => string>> = {
  claude: (version) => `${version} (Claude Code)`,
  codex: (version) => `codex-cli ${version}`,
  opencode: (version) => version,
  kiro: (version) => `kiro-cli ${version}`,
  antigravity: (version) => version,
}

export function versionLine(profile: Profile, version: string): string {
  const line = Object.hasOwn(VERSION_LINES, profile.agent) ? VERSION_LINES[profile.agent] : undefined
  return line ? line(version) : `${profile.command} ${version}`
}

export function reporting(profile: Profile, version: string | undefined): Profile {
  if (version === undefined || profile.agent === "claude" || profile.agent === "codex") return profile
  return {
    ...profile,
    initialize(): JsonObject {
      const result = profile.initialize()
      const info = result["agentInfo"]
      if (typeof info !== "object" || info === null || Array.isArray(info)) return result
      return { ...result, agentInfo: { ...info, version } }
    },
  }
}
