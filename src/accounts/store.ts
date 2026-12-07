import { randomUUID } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export interface MockLogin {
  readonly account: string
  readonly method: "subscription" | "api-key"
  readonly expiresAt: string | null
  readonly limited: boolean
}

export type LoginState =
  | { readonly kind: "signed-out" }
  | { readonly kind: "signed-in"; readonly login: MockLogin }
  | { readonly kind: "expired"; readonly login: MockLogin }
  | { readonly kind: "foreign"; readonly file: string }

export interface AccountLocation {
  readonly variable: string
  readonly fallback: string
  readonly file: string
}

const MARKER = "mockAgents"

export function accountFile(location: AccountLocation, env: NodeJS.ProcessEnv): string {
  const folder = env[location.variable] || join(env["HOME"] || homedir(), location.fallback)
  return join(folder, location.file)
}

function isLogin(value: unknown): value is MockLogin {
  if (typeof value !== "object" || value === null) return false
  const login = value as Record<string, unknown>
  return (
    typeof login["account"] === "string" &&
    (login["method"] === "subscription" || login["method"] === "api-key") &&
    (login["expiresAt"] === null || typeof login["expiresAt"] === "string") &&
    typeof login["limited"] === "boolean"
  )
}

export function readLogin(file: string, now: Date): LoginState {
  let entry
  try {
    entry = lstatSync(file)
  } catch {
    return { kind: "signed-out" }
  }
  if (!entry.isFile()) return { kind: "foreign", file }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return { kind: "foreign", file }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || Object.keys(parsed).join() !== MARKER) {
    return { kind: "foreign", file }
  }
  const login = (parsed as Record<string, unknown>)[MARKER]
  if (!isLogin(login)) return { kind: "foreign", file }
  if (login.expiresAt !== null && Date.parse(login.expiresAt) <= now.getTime()) {
    return { kind: "expired", login }
  }
  return { kind: "signed-in", login }
}

export function writeLogin(file: string, login: MockLogin): void {
  const current = readLogin(file, new Date(0))
  if (current.kind === "foreign") {
    throw new Error(`${file} holds a login this tool did not write; refusing to replace it`)
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const staged = `${file}.${process.pid}.${randomUUID()}.tmp`
  writeFileSync(staged, `${JSON.stringify({ [MARKER]: login }, null, 2)}\n`, { mode: 0o600, flag: "wx" })
  renameSync(staged, file)
}

export function removeLogin(file: string): boolean {
  const current = readLogin(file, new Date(0))
  if (current.kind === "foreign") {
    throw new Error(`${file} holds a login this tool did not write; refusing to remove it`)
  }
  if (current.kind === "signed-out") return false
  rmSync(file)
  return true
}
