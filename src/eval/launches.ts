import { appendFileSync } from "node:fs"
import { join } from "node:path"
import { ControlFile, type LaunchLine } from "./control.js"

export function recordLaunch(control: string | undefined, argv: readonly string[], env: NodeJS.ProcessEnv, provider: string | null): void {
  if (control === undefined) return
  const line: LaunchLine = {
    process: process.pid,
    arguments: [...argv],
    environment: Object.keys(env).filter((name) => env[name] !== undefined).sort(),
    provider,
  }
  try {
    appendFileSync(join(control, ControlFile.Launches), `${JSON.stringify(line)}\n`)
  } catch (caught) {
    process.stderr.write(`mock-agents: could not write ${ControlFile.Launches}: ${caught instanceof Error ? caught.message : String(caught)}\n`)
  }
}
