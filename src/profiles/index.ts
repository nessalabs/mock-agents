import { antigravity } from "./antigravity.js"
import { claude } from "./claude.js"
import { codex } from "./codex.js"
import { kiro, opencode } from "./keyed.js"
import type { Profile } from "./profile.js"

import { Agent } from "../fixture/script.js"

export const PROFILES = { claude, codex, opencode, kiro, antigravity } satisfies Record<Agent, Profile>

export function profileFor(agent: string): Profile {
  if (!Object.hasOwn(PROFILES,agent)) throw new Error(`no mock profile for ${agent}; known: ${Object.keys(PROFILES).join(", ")}`)
  return PROFILES[agent as Agent]
}
