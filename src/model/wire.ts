import { randomUUID } from "node:crypto"
import type { Json, JsonObject } from "../engine/jsonrpc.js"
import type { ModelLaunch, WireApi } from "./launch.js"

export const ANTHROPIC_VERSION = "2023-06-01"
export const CLAUDE_CODE_VERSION = "2.1.257"
export const AGENT_SDK_VERSION = "0.3.257"
export const CODEX_ACP_VERSION = "1.12.0"
export const CODEX_VERSION = "0.154.0"
const CLAUDE_BETAS = [
  "claude-code-20250219",
  "context-1m-2025-08-07",
  "interleaved-thinking-2025-05-14",
  "thinking-token-count-2026-05-13",
  "context-management-2025-06-27",
  "prompt-caching-scope-2026-01-05",
  "mid-conversation-system-2026-04-07",
  "effort-2025-11-24",
]
const CLAUDE_BACKGROUND_BETAS = [...CLAUDE_BETAS, "structured-outputs-2025-12-15"]
const CLAUDE_TOOLS = 24

export type Purpose = "turn" | "fallback" | "background" | "models" | "step"

export interface WireRequest {
  readonly method: "GET" | "POST"
  readonly url: string
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  readonly body?: JsonObject
  readonly stream: boolean
}

export interface StepRequest {
  readonly text: string
  readonly model?: string
  readonly tools: readonly string[]
  readonly stream: boolean
}

export interface Ids {
  readonly session: string
  readonly thread: string
}

export function newIds(): Ids {
  return { session: randomUUID(), thread: randomUUID() }
}

function tools(api: WireApi, names: readonly string[]): Json[] {
  return names.map((name) =>
    name === "web_search"
      ? api === "anthropic"
        ? { type: "web_search_20250305", name: "web_search", max_uses: 1 }
        : { type: "web_search" }
      : { name, description: name, input_schema: { type: "object", properties: {} } },
  )
}

function claudeHeaders(credential: string | null, ids: Ids, retry: number, background: boolean, timeout: string): Record<string, string> {
  return {
    accept: "application/json",
    "content-type": "application/json",
    "user-agent": `claude-cli/${CLAUDE_CODE_VERSION} (external, sdk-ts, agent-sdk/${AGENT_SDK_VERSION})`,
    "x-app": "cli",
    "x-claude-code-session-id": ids.session,
    "x-stainless-retry-count": String(retry),
    "x-stainless-timeout": timeout,
    "anthropic-version": ANTHROPIC_VERSION,
    "anthropic-beta": (background ? CLAUDE_BACKGROUND_BETAS : CLAUDE_BETAS).join(","),
    "anthropic-dangerous-direct-browser-access": "true",
    ...(credential !== null ? { "x-api-key": credential, authorization: `Bearer ${credential}` } : { "x-api-key": "", authorization: "Bearer " }),
  }
}

function codexHeaders(credential: string | null, ids: Ids, accept: string): Record<string, string> {
  return {
    accept,
    originator: "@agentclientprotocol/codex-acp",
    "user-agent": `@agentclientprotocol/codex-acp/${CODEX_ACP_VERSION} (mock-agents) unknown (@agentclientprotocol/codex-acp; ${CODEX_ACP_VERSION})`,
    ...(accept === "text/event-stream"
      ? { "content-type": "application/json", "session-id": ids.session, "thread-id": ids.thread, "x-client-request-id": randomUUID() }
      : {}),
    ...(credential !== null ? { authorization: `Bearer ${credential}` } : {}),
  }
}

function claudeBody(model: string, text: string, purpose: Purpose, step?: StepRequest): JsonObject {
  const user: Json = { role: "user", content: [{ type: "text", text }] }
  if (purpose === "step" && step)
    return {
      model,
      max_tokens: 256,
      stream: step.stream,
      messages: [user],
      ...(step.tools.length ? { tools: tools("anthropic", step.tools) } : {}),
    }
  const background = purpose === "background"
  return {
    model,
    max_tokens: 64000,
    stream: purpose !== "fallback",
    system: [{ type: "text", text: "mock-agents" }],
    messages: [user],
    thinking: { type: background ? "disabled" : "adaptive" },
    metadata: { user_id: "mock-agents" },
    ...(background ? {} : { tools: tools("anthropic", Array.from({ length: CLAUDE_TOOLS }, (_, at) => `Tool${at}`)) }),
  }
}

function codexBody(model: string, text: string, purpose: Purpose, step?: StepRequest): JsonObject {
  const input: Json[] = [{ type: "message", role: "user", content: [{ type: "input_text", text }] }]
  if (purpose === "step" && step)
    return { model, stream: step.stream, input, ...(step.tools.length ? { tools: tools("responses", step.tools) } : {}) }
  return {
    model,
    instructions: "mock-agents",
    input,
    tools: [],
    tool_choice: "auto",
    parallel_tool_calls: true,
    reasoning: { effort: purpose === "background" ? "medium" : "low", ...(purpose === "background" ? {} : { summary: "auto" }), context: "all_turns" },
    store: false,
    stream: true,
    include: ["reasoning.encrypted_content"],
  }
}

export const CODEX_BACKGROUND_MODEL = "gpt-5.6-luna"

export function buildRequest(
  launch: ModelLaunch,
  purpose: Purpose,
  credential: string | null,
  retry: number,
  ids: Ids,
  text: string,
  step?: StepRequest,
  model?: string,
): WireRequest {
  if (launch.api === "anthropic") {
    const path = purpose === "step" ? "/v1/messages" : "/v1/messages?beta=true"
    const body = claudeBody(step?.model ?? model ?? launch.model, text, purpose, step)
    return {
      method: "POST",
      url: launch.baseUrl + path,
      path,
      headers: claudeHeaders(credential, ids, purpose === "step" ? retry : 0, purpose === "background", purpose === "fallback" ? "300" : "600"),
      body,
      stream: body["stream"] === true,
    }
  }
  if (purpose === "models") {
    const path = `/models?client_version=${CODEX_VERSION}`
    return { method: "GET", url: launch.baseUrl + path, path, headers: codexHeaders(credential, ids, "*/*"), stream: false }
  }
  const chosen = step?.model ?? model ?? (purpose === "background" ? CODEX_BACKGROUND_MODEL : launch.model)
  const body = codexBody(chosen, text, purpose, step)
  return {
    method: "POST",
    url: launch.baseUrl + "/responses",
    path: "/responses",
    headers: codexHeaders(credential, ids, "text/event-stream"),
    body,
    stream: body["stream"] === true,
  }
}

export function parseEvents(text: string): JsonObject[] {
  const events: JsonObject[] = []
  let data: string[] = []
  const dispatch = (): void => {
    if (data.length === 0) return
    const payload = data.join("\n")
    data = []
    if (payload === "[DONE]") return
    let parsed: Json
    try {
      parsed = JSON.parse(payload) as Json
    } catch {
      return
    }
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) events.push(parsed)
  }
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (line === "") {
      dispatch()
      continue
    }
    if (line.startsWith(":")) continue
    const colon = line.indexOf(":")
    const name = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? "" : line.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    if (name === "data") data.push(value)
  }
  dispatch()
  return events
}

function obj(value: Json | undefined): JsonObject | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined
}

function num(value: Json | undefined): number {
  return typeof value === "number" ? value : 0
}

export function completed(api: WireApi, events: readonly JsonObject[], stream: boolean): boolean {
  if (!stream) return events.length > 0
  return api === "anthropic" ? events.some((e) => e["type"] === "message_stop") : events.some((e) => e["type"] === "response.completed")
}

export interface ProviderUsage {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export function providerUsage(api: WireApi, events: readonly JsonObject[]): ProviderUsage {
  const usage: ProviderUsage = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }
  for (const event of events) {
    if (api === "anthropic") {
      const shapes = [obj(obj(event["message"])?.["usage"]), event["type"] === "message" || event["type"] === undefined ? obj(event["usage"]) : undefined]
      for (const shape of shapes) {
        if (!shape) continue
        usage.input = num(shape["input_tokens"]) || usage.input
        usage.cacheRead = num(shape["cache_read_input_tokens"]) || usage.cacheRead
        usage.cacheWrite = num(shape["cache_creation_input_tokens"]) || usage.cacheWrite
        usage.output = num(shape["output_tokens"]) || usage.output
      }
      if (event["type"] === "message_delta") usage.output = num(obj(event["usage"])?.["output_tokens"]) || usage.output
    } else {
      const shape = event["type"] === "response.completed" ? obj(obj(event["response"])?.["usage"]) : event["object"] === "response" ? obj(event["usage"]) : undefined
      if (!shape) continue
      usage.input = num(shape["input_tokens"])
      usage.cacheRead = num(obj(shape["input_tokens_details"])?.["cached_tokens"])
      usage.output = num(shape["output_tokens"])
      usage.reasoning = num(obj(shape["output_tokens_details"])?.["reasoning_tokens"])
    }
  }
  return usage
}

export function acpUsage(api: WireApi, usages: readonly ProviderUsage[]): JsonObject {
  const sum = (key: keyof ProviderUsage): number => usages.reduce((total, usage) => total + usage[key], 0)
  if (api === "anthropic")
    return {
      inputTokens: sum("input"),
      outputTokens: sum("output"),
      cachedReadTokens: sum("cacheRead"),
      cachedWriteTokens: sum("cacheWrite"),
      totalTokens: sum("input") + sum("output") + sum("cacheRead") + sum("cacheWrite"),
    }
  return {
    totalTokens: sum("input") + sum("output"),
    inputTokens: sum("input"),
    cachedReadTokens: sum("cacheRead"),
    outputTokens: sum("output"),
    thoughtTokens: sum("reasoning"),
  }
}

export function textOf(api: WireApi, events: readonly JsonObject[]): string {
  const parts: string[] = []
  for (const event of events) {
    if (api === "anthropic") {
      const delta = obj(event["delta"])
      if (event["type"] === "content_block_delta" && delta?.["type"] === "text_delta") parts.push(String(delta["text"] ?? ""))
      const content = event["type"] === "message" || event["type"] === undefined ? event["content"] : undefined
      if (Array.isArray(content)) for (const part of content) if (obj(part)?.["type"] === "text") parts.push(String(obj(part)?.["text"] ?? ""))
    } else {
      if (event["type"] === "response.output_text.delta") parts.push(String(event["delta"] ?? ""))
      if (event["object"] === "response" && Array.isArray(event["output"]))
        for (const item of event["output"]) {
          const content = obj(item)?.["content"]
          if (Array.isArray(content)) for (const part of content) parts.push(String(obj(part)?.["text"] ?? ""))
        }
    }
  }
  return parts.join("")
}

export function responseId(events: readonly JsonObject[]): string | null {
  for (const event of events) {
    const id = event["id"] ?? obj(event["message"])?.["id"] ?? obj(event["response"])?.["id"]
    if (typeof id === "string") return id
  }
  return null
}

export function errorMessage(raw: string, status: number): string {
  try {
    const parsed = JSON.parse(raw) as Json
    const message = obj(obj(parsed)?.["error"])?.["message"] ?? obj(parsed)?.["message"]
    if (typeof message === "string" && message !== "") return message
  } catch {}
  return raw.trim() || `status ${status}`
}
