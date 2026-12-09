import type { Readable, Writable } from "node:stream"
import type { LoginState } from "../accounts/store.js"
import { type AgentOptions, type MockAgent, serve } from "../engine/agent.js"
import type { JsonObject } from "../engine/jsonrpc.js"
import type { PermissionStep, ToolStep } from "../engine/turns.js"
import type { McpCall } from "../fixtures/scenario.js"

const KIRO_TOOL_BY_KIND: Readonly<Record<string, string>> = {
  read: "fs_read",
  edit: "fs_write",
  delete: "fs_delete",
  move: "fs_move",
  search: "fs_search",
  execute: "execute_bash",
  fetch: "web_fetch",
  think: "think",
}

const KIRO_NAME_LIMIT = 64

function sanitizeKiroName(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "")
  return (cleaned || "tool").slice(0, KIRO_NAME_LIMIT)
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function derivedRawInput(permission: PermissionStep): JsonObject | undefined {
  if (permission.rawInput && Object.keys(permission.rawInput).length > 0) return permission.rawInput
  for (const step of permission.allow ?? []) {
    if (step.do === "edit") return { filePath: step.path, newText: step.newText }
    if (step.do === "run") return { command: step.script }
    if (step.do === "write") return { filePath: step.path }
    if (step.do === "tool") {
      if (step.rawInput && Object.keys(step.rawInput).length > 0) return step.rawInput
      if (step.call) {
        const args = isObject(step.call.arguments) ? step.call.arguments : {}
        return { server: step.call.server, tool: step.call.tool, ...args }
      }
      if (step.locations && step.locations.length > 0) return { filePath: step.locations[0] as string }
    }
  }
  return undefined
}

export function opencodeResourceReadAsks(env: NodeJS.ProcessEnv): boolean {
  const raw = env["OPENCODE_PERMISSION"]
  if (!raw) return true
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isObject(parsed)) return true
    const read = parsed["read"]
    if (typeof read === "string") return read === "ask"
    if (isObject(read) && typeof read["mcp:*"] === "string") return read["mcp:*"] === "ask"
    return true
  } catch {
    return true
  }
}

export function opencodeResourcePermission(tool: ToolStep, env: NodeJS.ProcessEnv): PermissionStep | undefined {
  if (!tool.call || !opencodeResourceReadAsks(env)) return undefined
  const args = isObject(tool.call.arguments) ? tool.call.arguments : {}
  const uri = typeof args["uri"] === "string" ? args["uri"] : undefined
  const isResourceRead = tool.call.tool === "read_mcp_resource" || (tool.kind === "read" && uri !== undefined)
  if (!isResourceRead) return undefined
  return {
    do: "permission",
    title: tool.title,
    kind: "read",
    rawInput: {
      server: typeof args["server"] === "string" ? args["server"] : tool.call.server,
      uri: uri ?? `mcp://${tool.call.server}/${tool.call.tool}`,
    },
  }
}

export function opencodePermissionInput(permission: PermissionStep): JsonObject {
  return derivedRawInput(permission) ?? { title: permission.title }
}

export function kiroToolMeta(tool: { readonly title: string; readonly kind?: string; readonly call?: McpCall }): JsonObject {
  if (tool.call) {
    return {
      kiro: {
        toolName: sanitizeKiroName(tool.call.tool),
        mcpServerName: sanitizeKiroName(tool.call.server),
      },
    }
  }
  const byKind = tool.kind && Object.hasOwn(KIRO_TOOL_BY_KIND, tool.kind) ? KIRO_TOOL_BY_KIND[tool.kind] : undefined
  return {
    kiro: {
      toolName: byKind ?? sanitizeKiroName(tool.title),
    },
  }
}

export function kiroPermissionInput(permission: PermissionStep): JsonObject {
  return derivedRawInput(permission) ?? { title: permission.title }
}

export function kiroAuthStatus(login: LoginState): JsonObject {
  if (login.kind !== "signed-in") return { authStatus: { kind: "none", label: "Not logged in" } }
  if (login.login.method === "api-key") return { authStatus: { kind: "api_key", label: "Kiro API key" } }
  return { authStatus: { kind: "account", label: "Kiro", account: { email: login.login.account } } }
}

export function serveAcp(options: AgentOptions, input: Readable = process.stdin, output: Writable = process.stdout): MockAgent {
  return serve(options, input, output)
}
