import { antigravity } from "./antigravity.js"
import { claude } from "./claude.js"
import { codex } from "./codex.js"
import { kiro, opencode, quokka } from "./keyed.js"
import type { Profile } from "./profile.js"

import { Agent } from "../fixture/script.js"

export const PROFILES = { claude, codex, opencode, kiro, antigravity } satisfies Record<Agent, Profile>

export const TEST_PROFILES = { quokka } satisfies Record<string, Profile>

const ALL: Record<string, Profile> = { ...PROFILES, ...TEST_PROFILES }

export function profileFor(agent: string): Profile {
  const profile = Object.hasOwn(ALL, agent) ? ALL[agent] : undefined
  if (!profile) throw new Error(`no mock profile for ${agent}; known: ${Object.keys(ALL).join(", ")}`)
  return profile
}
