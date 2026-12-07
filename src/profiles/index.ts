import { antigravity } from "./antigravity.js"
import { claude } from "./claude.js"
import { codex } from "./codex.js"
import { kiro, opencode } from "./keyed.js"
import type { Profile } from "./profile.js"

export const PROFILES: Readonly<Record<string, Profile>> = { claude, codex, opencode, kiro, antigravity }

export function profileFor(agent: string): Profile {
  const profile = PROFILES[agent]
  if (!profile) throw new Error(`no mock profile for ${agent}; known: ${Object.keys(PROFILES).join(", ")}`)
  return profile
}
