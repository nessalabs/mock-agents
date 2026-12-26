import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { AccountLocation, LoginState } from "../accounts/store.js"
import type { Json, JsonObject } from "../engine/jsonrpc.js"
import type { QueuePolicy, SteeringPolicy } from "../engine/session.js"
import type { FailureKind, PermissionStep, ToolStep } from "../engine/turns.js"
import type { Handshake } from "../engine/mcp.js"
import type { McpCall } from "../fixtures/scenario.js"

export interface ErrorFrame {
  readonly code: number
  readonly message: string
  readonly data?: Json
}

export interface ModelPick {
  readonly added: readonly string[]
  readonly asked?: string
  readonly runs?: string
  readonly fallback: string
}

export interface Profile {
  readonly agent: string
  readonly command: string
  readonly adapter: { readonly name: string; readonly version: string }
  readonly recorded: { readonly initialize: boolean; readonly sessionNew: boolean }
  readonly account: AccountLocation | null
  readonly promptQueue: QueuePolicy
  readonly steering?: SteeringPolicy
  readonly sessionNewNeedsLogin: boolean
  readonly fullAccessMode: string | null
  readonly refusesUnknownMode?: boolean
  initialize(): JsonObject
  authStatus(login: LoginState): JsonObject | null
  sessionNew(sessionId: string, cwd: string): JsonObject
  sessionNotifications(sessionId: string): JsonObject[]
  readonly signInExpired: ErrorFrame
  readonly usageLimit: ErrorFrame
  readonly mcpToolKind?: string
  readonly rejectCancels?: (kind: string) => boolean
  readonly permissionShowsOldText?: boolean
  readonly failureText?: (kind: FailureKind) => string | undefined
  readonly mcpHandshake?: Handshake
  readonly mcpCallMeta?: (id: string) => JsonObject
  readonly toolMeta?: (tool: { readonly title: string; readonly kind?: string; readonly call?: McpCall }) => JsonObject | undefined
  readonly permissionRawInput?: (permission: PermissionStep) => JsonObject | undefined
  readonly requiresPermissionForTool?: (tool: ToolStep, env: NodeJS.ProcessEnv) => PermissionStep | undefined
  readonly accountVariable?: string
  readonly modeIsModel?: boolean
  readonly modelPick?: (params: JsonObject, env: NodeJS.ProcessEnv) => ModelPick | undefined
}

export const AUTH_REQUIRED: ErrorFrame = { code: -32000, message: "Authentication required" }

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")

export function recording(name: string): JsonObject[] {
  return JSON.parse(readFileSync(join(root, "recordings", name), "utf8")) as JsonObject[]
}

export function mcpHandshake(agent: string): Handshake {
  const clients = JSON.parse(readFileSync(join(root, "recordings", "mcp-clients.json"), "utf8")) as {
    agents: Record<string, { asks: string; accepts: string[] | "any" }>
  }
  const found = clients.agents[agent]
  if (!found) throw new Error(`no recorded MCP handshake for ${agent}`)
  return { asks: found.asks, accepts: found.accepts }
}

export function resultOf(frames: JsonObject[], id: number): JsonObject {
  const frame = frames.find((candidate) => candidate["id"] === id && "result" in candidate)
  if (!frame) throw new Error(`recording has no result for request ${id}`)
  return frame["result"] as JsonObject
}

export function clone<T extends Json>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function replaceSessionId(value: Json, from: string, to: string): Json {
  return JSON.parse(JSON.stringify(value).split(from).join(to)) as Json
}

export const RECORDED_SESSION = "00000000-0000-0000-0000-000000000000"
