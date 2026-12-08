import { createHash, randomBytes } from "node:crypto"
import { writeFileSync } from "node:fs"
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http"
import type { Socket } from "node:net"
import type { Json, JsonObject } from "../engine/jsonrpc.js"
import { fingerprint as print } from "../engine/placeholders.js"
import { errorType } from "./model.js"

export type ProviderApi = "anthropic" | "responses"
type ReportApi = "anthropic" | "openai"

export const FAKE_MODELS = { anthropic: "claude-fake-1", responses: "gpt-fake-1" } as const

export const FAKE_PRICES = {
  anthropic: {
    input: 3000000,
    cacheRead: 300000,
    cacheWrite: { "5m": 3750000, "1h": 6000000 },
    output: 15000000,
    serverToolUse: 10000000000,
    maxOutputTokens: 64000,
    maxServerToolUses: 20,
    maxInputTokens: 200000,
  },
  openai: {
    input: 2000000,
    cacheRead: 200000,
    cacheWrite: {},
    output: 8000000,
    serverToolUse: 10000000000,
    maxOutputTokens: 64000,
    maxServerToolUses: 20,
    maxInputTokens: 200000,
  },
} as const

const ROUTES: Record<string, ProviderApi> = {
  "/v1/messages": "anthropic",
  "/anthropic/v1/messages": "anthropic",
  "/v1/responses": "responses",
  "/openai/v1/responses": "responses",
}

const REPORTS: Record<string, ReportApi> = {
  "/v1/organizations/cost_report": "anthropic",
  "/v1/organization/costs": "openai",
}

export interface Usage {
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
  readonly reasoning: number
}

export interface ProviderRecord {
  seq: number
  at: number
  api: ProviderApi
  method: string
  path: string
  headers: Record<string, string | null>
  body: Json | null
  text: string
  account: string | null
  credential: "none" | "known" | "unknown"
  fingerprint: string | null
  model: string | null
  stream: boolean
  retryCount: number
  webSearches: number
  providerRequestId: string
  responseId: string
  status: number | null
  usage: Usage | null
  fees: { webSearches: number }
  cut: boolean
  matched: "hold" | "fail" | "cut" | null
}

export interface UnroutedRecord {
  readonly seq: number
  readonly at: number
  readonly method: string
  readonly path: string
  readonly status: number
}

export type Match = string | ((request: ProviderRecord) => boolean)

export function fingerprint(credential: string | null | undefined): string | null {
  return credential ? print(credential) : null
}

export function seededUsage(seed: number, seq: number, api: ProviderApi, textLength: number): Usage {
  const digest = createHash("sha256").update(`${seed}:${seq}:${api}:${textLength}`).digest()
  const pick = (at: number, span: number): number => digest.readUInt16BE(at) % span
  const input = 20 + textLength + pick(0, 200)
  const cacheRead = pick(2, 400)
  const cacheWrite = pick(4, 120)
  const output = 8 + pick(6, 90)
  const reasoning = api === "responses" ? pick(8, output) : 0
  return { input, cacheRead, cacheWrite, output, reasoning }
}

function object(value: Json | undefined | null): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {}
}

function lastUserText(api: ProviderApi, body: Json | null): string {
  const items = object(body)[api === "anthropic" ? "messages" : "input"]
  if (typeof items === "string") return items
  if (!Array.isArray(items)) return ""
  for (let at = items.length - 1; at >= 0; at -= 1) {
    const item = object(items[at])
    if (item["role"] !== "user") continue
    const content = item["content"]
    if (typeof content === "string") return content
    if (!Array.isArray(content)) continue
    return content
      .map((part) => object(part)["text"])
      .filter((text): text is string => typeof text === "string")
      .join("\n")
  }
  return ""
}

function header(headers: IncomingHttpHeaders, name: string): string | null {
  const value = headers[name]
  return typeof value === "string" ? value : null
}

function credentialOf(api: ProviderApi | ReportApi, headers: IncomingHttpHeaders): string | null {
  const key = header(headers, "x-api-key")
  if (api === "anthropic" && key !== null) return key
  const bearer = /^Bearer\s+(.+)$/i.exec(header(headers, "authorization") ?? "")
  return bearer ? (bearer[1] ?? null) : null
}

function webSearches(api: ProviderApi, body: Json | null): number {
  const tools = object(body)["tools"]
  if (!Array.isArray(tools)) return 0
  return tools.filter((tool) => {
    const type = String(object(tool)["type"] ?? "")
    return api === "anthropic" ? type.startsWith("web_search") : type === "web_search" || type === "web_search_preview"
  }).length
}

function matcher(match: Match): (request: ProviderRecord) => boolean {
  if (typeof match === "function") return match
  return (request) => request.text.includes(match)
}

function anthropicUsage(usage: Usage, searches: number): { start: JsonObject; end: JsonObject } {
  return {
    start: {
      input_tokens: usage.input,
      cache_creation_input_tokens: usage.cacheWrite,
      cache_read_input_tokens: usage.cacheRead,
      cache_creation: { ephemeral_5m_input_tokens: usage.cacheWrite, ephemeral_1h_input_tokens: 0 },
      output_tokens: 1,
    },
    end: { output_tokens: usage.output, server_tool_use: { web_search_requests: searches } },
  }
}

function responsesUsage(usage: Usage): JsonObject {
  const input = usage.input + usage.cacheRead
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: usage.cacheRead },
    output_tokens: usage.output,
    output_tokens_details: { reasoning_tokens: usage.reasoning },
    total_tokens: input + usage.output,
  }
}

function chunks(text: string): string[] {
  const words = text.split(/(?<= )/)
  return words.length ? words : [""]
}

type Event = readonly [string, JsonObject]

function anthropicEvents(request: ProviderRecord, usage: Usage, text: string): Event[] {
  const shaped = anthropicUsage(usage, request.webSearches)
  const message = {
    id: request.responseId,
    type: "message",
    role: "assistant",
    model: request.model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: shaped.start,
  }
  return [
    ["message_start", { type: "message_start", message }],
    ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
    ["ping", { type: "ping" }],
    ...chunks(text).map((piece): Event => [
      "content_block_delta",
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } },
    ]),
    ["content_block_stop", { type: "content_block_stop", index: 0 }],
    ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: shaped.end }],
    ["message_stop", { type: "message_stop" }],
  ]
}

function anthropicJson(request: ProviderRecord, usage: Usage, text: string): JsonObject {
  const shaped = anthropicUsage(usage, request.webSearches)
  return {
    id: request.responseId,
    type: "message",
    role: "assistant",
    model: request.model,
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { ...shaped.start, output_tokens: usage.output, server_tool_use: shaped.end["server_tool_use"] ?? null },
  }
}

function responsesOutput(request: ProviderRecord, text: string): JsonObject[] {
  const searches = Array.from({ length: request.webSearches }, (_, at) => ({
    type: "web_search_call",
    id: `ws_${request.seq}_${at}`,
    status: "completed",
  }))
  const message = {
    type: "message",
    id: `msg_${request.responseId}`,
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  }
  return [...searches, message]
}

function responsesBody(request: ProviderRecord, usage: Usage, text: string, status: string): JsonObject {
  return {
    id: request.responseId,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status,
    model: request.model,
    output: status === "completed" ? responsesOutput(request, text) : [],
    usage: status === "completed" ? responsesUsage(usage) : null,
  }
}

function responsesEvents(request: ProviderRecord, usage: Usage, text: string): Event[] {
  const output = responsesOutput(request, text)
  const messageAt = output.length - 1
  const message = output[messageAt] as JsonObject
  const itemId = message["id"] as string
  const content = message["content"] as Json[]
  const events: Event[] = [
    ["response.created", { response: responsesBody(request, usage, text, "in_progress") }],
    ...output.slice(0, messageAt).flatMap((item, at): Event[] => [
      ["response.output_item.added", { output_index: at, item: { ...item, status: "in_progress" } }],
      ["response.output_item.done", { output_index: at, item }],
    ]),
    ["response.output_item.added", { output_index: messageAt, item: { ...message, status: "in_progress", content: [] } }],
    [
      "response.content_part.added",
      { item_id: itemId, output_index: messageAt, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    ],
    ...chunks(text).map((delta): Event => [
      "response.output_text.delta",
      { item_id: itemId, output_index: messageAt, content_index: 0, delta },
    ]),
    ["response.output_text.done", { item_id: itemId, output_index: messageAt, content_index: 0, text }],
    ["response.content_part.done", { item_id: itemId, output_index: messageAt, content_index: 0, part: content[0] ?? null }],
    ["response.output_item.done", { output_index: messageAt, item: message }],
    ["response.completed", { response: responsesBody(request, usage, text, "completed") }],
  ]
  return events.map(([type, data], sequence): Event => [type, { type, sequence_number: sequence, ...data }])
}

function errorBody(api: ProviderApi | ReportApi, status: number): JsonObject {
  const type = errorType(status)
  if (api === "anthropic") return { type: "error", error: { type, message: `fake ${status}` } }
  return { error: { type, code: type, message: `fake ${status}`, param: null } }
}

function send(res: ServerResponse, status: number, body: JsonObject, headers: Record<string, string> = {}): void {
  res.writeHead(status, { ...headers, "content-type": "application/json" })
  res.end(JSON.stringify(body))
}

interface Counted {
  readonly match: (request: ProviderRecord) => boolean
  times: number
}

interface Failure extends Counted {
  readonly status: number
  readonly retryAfterSeconds: number
}

interface Cut extends Counted {
  readonly afterEvents: number
}

interface Hold extends Counted {
  readonly arrived: (record: ProviderRecord | null) => void
  readonly released: Promise<void>
  readonly release: () => void
}

export interface FakeProviderOptions {
  readonly seed?: number
  readonly port?: number
  readonly reply?: (text: string, record: ProviderRecord) => string
}

export async function fakeProvider({
  seed = 1,
  port = 0,
  reply = (text: string) => `fake reply to: ${text}`,
}: FakeProviderOptions = {}) {
  const keys = new Map<string, { account: string; revoked: boolean }>()
  const reportedCosts = new Map<ReportApi, Map<string, Record<string, string | number>>>()
  const seen: Array<ProviderRecord | UnroutedRecord> = []
  const failures: Failure[] = []
  const cuts: Cut[] = []
  const holds: Hold[] = []
  const overrides: Array<{ match: (request: ProviderRecord) => boolean; usage: Partial<Usage> }> = []
  const sockets = new Set<Socket>()
  let sequence = 0

  function take<T extends Counted>(list: T[], request: ProviderRecord): T | null {
    const entry = list.find((each) => each.times > 0 && each.match(request))
    if (!entry) return null
    entry.times -= 1
    return entry
  }

  function costReport(api: ReportApi, url: URL): JsonObject {
    const empty = { data: [], has_more: false, next_page: null }
    if (api === "anthropic") {
      const from = url.searchParams.get("starting_at") ?? ""
      const day = from.slice(0, 10)
      const results = [...(reportedCosts.get(api) ?? new Map<string, Record<string, string | number>>())].map(([scope, days]) => ({
        amount: String(days[day] ?? "0"),
        currency: "USD",
        workspace_id: scope === "" ? null : scope,
        description: null,
      }))
      if (!results.length) return empty
      return { data: [{ starting_at: from, ending_at: url.searchParams.get("ending_at"), results }], has_more: false, next_page: null }
    }
    const start = Number(url.searchParams.get("start_time"))
    const day = new Date(start * 1000).toISOString().slice(0, 10)
    const days = (reportedCosts.get(api) ?? new Map<string, Record<string, string | number>>()).get(url.searchParams.get("project_ids") ?? "")
    if (!days) return empty
    return {
      object: "page",
      data: [
        {
          object: "bucket",
          start_time: start,
          end_time: Number(url.searchParams.get("end_time")),
          results: [{ object: "organization.costs.result", amount: { value: Number(days[day] ?? 0), currency: "usd" } }],
        },
      ],
      has_more: false,
      next_page: null,
    }
  }

  async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://fake")
    const api = req.method === "POST" ? ROUTES[url.pathname] : undefined
    const requestIdHeader = api === "anthropic" ? "request-id" : "x-request-id"
    if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/openai/v1/models")) {
      const listing: ReportApi = url.pathname === "/v1/models" && req.headers["x-api-key"] ? "anthropic" : "openai"
      const presented = credentialOf(listing, req.headers)
      if (presented === null || !keys.has(presented) || keys.get(presented)?.revoked) return send(res, 401, errorBody(listing, 401))
      return send(res, 200, { data: Object.values(FAKE_MODELS).map((id) => ({ id, type: "model", object: "model" })) })
    }
    const report = req.method === "GET" ? REPORTS[url.pathname] : undefined
    if (report) {
      const presented = credentialOf(report, req.headers)
      const known = presented !== null && keys.has(presented) && !keys.get(presented)?.revoked
      return send(res, known ? 200 : 401, known ? costReport(report, url) : errorBody(report, 401))
    }
    const raw = await new Promise<string>((resolve, reject) => {
      const parts: Buffer[] = []
      req.on("data", (part: Buffer) => parts.push(part))
      req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")))
      req.on("error", reject)
    })
    if (!api) {
      seen.push({ seq: ++sequence, at: Date.now(), method: req.method ?? "", path: url.pathname, status: 404 })
      return send(res, 404, { error: { type: "not_found_error", message: `no route ${url.pathname}` } })
    }
    let body: Json | null
    try {
      body = raw ? (JSON.parse(raw) as Json) : {}
    } catch {
      body = null
    }
    const seq = ++sequence
    const credential = credentialOf(api, req.headers)
    const entry = credential !== null ? keys.get(credential) : undefined
    const account = entry && !entry.revoked ? entry.account : null
    const text = lastUserText(api, body)
    const model = object(body)["model"]
    const record: ProviderRecord = {
      seq,
      at: Date.now(),
      api,
      method: req.method ?? "",
      path: url.pathname,
      headers: {
        authorization: header(req.headers, "authorization"),
        "x-api-key": header(req.headers, "x-api-key"),
        "anthropic-version": header(req.headers, "anthropic-version"),
        "x-stainless-retry-count": header(req.headers, "x-stainless-retry-count"),
      },
      body,
      text,
      account,
      credential: credential === null ? "none" : account ? "known" : "unknown",
      fingerprint: fingerprint(credential),
      model: typeof model === "string" ? model : null,
      stream: object(body)["stream"] === true,
      retryCount: Number(header(req.headers, "x-stainless-retry-count") ?? 0),
      webSearches: webSearches(api, body),
      providerRequestId: `req_fake_${seq}`,
      responseId: api === "anthropic" ? `msg_fake_${seq}` : `resp_fake_${seq}`,
      status: null,
      usage: null,
      fees: { webSearches: 0 },
      cut: false,
      matched: null,
    }
    seen.push(record)
    const headers = { [requestIdHeader]: record.providerRequestId }
    if (body === null) {
      record.status = 400
      return send(res, 400, errorBody(api, 400), headers)
    }
    const hold = take(holds, record)
    if (hold) {
      record.matched = "hold"
      hold.arrived(record)
      await hold.released
    }
    if (record.credential !== "known") {
      record.status = 401
      return send(res, 401, errorBody(api, 401), headers)
    }
    const failure = take(failures, record)
    if (failure) {
      record.matched = "fail"
      record.status = failure.status
      const failHeaders: Record<string, string> = { ...headers }
      if (failure.status === 429) {
        failHeaders["retry-after"] = String(failure.retryAfterSeconds)
        failHeaders["anthropic-ratelimit-requests-remaining"] = "0"
      }
      return send(res, failure.status, errorBody(api, failure.status), failHeaders)
    }
    const base = seededUsage(seed, seq, api, text.length)
    const override = overrides.find((each) => each.match(record))
    const usage: Usage = { ...base, ...(override?.usage ?? {}) }
    const words = reply(text, record)
    const cut = record.stream ? take(cuts, record) : null
    record.usage = usage
    record.fees = { webSearches: record.webSearches }
    if (!record.stream) {
      record.status = 200
      return send(res, 200, api === "anthropic" ? anthropicJson(record, usage, words) : responsesBody(record, usage, words, "completed"), headers)
    }
    const events = api === "anthropic" ? anthropicEvents(record, usage, words) : responsesEvents(record, usage, words)
    res.writeHead(200, { ...headers, "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
    const limit = cut ? Math.min(cut.afterEvents, events.length - 1) : events.length
    for (const [event, data] of events.slice(0, limit)) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    if (cut) {
      record.matched = "cut"
      record.status = 200
      record.cut = true
      await new Promise<void>((resolve) => res.write("", () => resolve()))
      res.socket?.destroy()
      return
    }
    record.status = 200
    res.end()
  }

  const server = createServer((req, res) => {
    answer(req, res).catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { type: "fake_failure", message: error instanceof Error ? error.message : String(error) } }))
    })
  })
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("the fake provider has no TCP address")
  const url = `http://127.0.0.1:${address.port}`

  return {
    url,
    anthropicBaseUrl: `${url}/anthropic`,
    openaiBaseUrl: `${url}/openai/v1`,
    key(account: string): string {
      const key = `sk-fake-${account}-${randomBytes(6).toString("hex")}`
      keys.set(key, { account, revoked: false })
      return key
    },
    accountOf(key: string): string | null {
      const entry = keys.get(key)
      return entry && !entry.revoked ? entry.account : null
    },
    revoke(key: string): void {
      const entry = keys.get(key)
      if (entry) entry.revoked = true
    },
    seen(): Array<ProviderRecord | UnroutedRecord> {
      return seen.map((record) => ({ ...record }))
    },
    fail(match: Match, { status, times = 1, retryAfterSeconds = 1 }: { status: number; times?: number; retryAfterSeconds?: number }): void {
      if (!Number.isInteger(status) || status < 400 || status > 599) throw new Error(`fail: ${status} is not an error status`)
      failures.push({ match: matcher(match), status, times, retryAfterSeconds })
    },
    cut(match: Match, { afterEvents = 2, times = 1 }: { afterEvents?: number; times?: number } = {}): void {
      cuts.push({ match: matcher(match), afterEvents, times })
    },
    hold(match: Match): { reached: Promise<ProviderRecord | null>; release: () => void } {
      let arrived: (record: ProviderRecord | null) => void = () => undefined
      let release: () => void = () => undefined
      const reached = new Promise<ProviderRecord | null>((resolve) => (arrived = resolve))
      const released = new Promise<void>((resolve) => (release = resolve))
      holds.push({ match: matcher(match), times: 1, arrived, released, release })
      return { reached, release: () => release() }
    },
    reportCosts(api: ReportApi, scope: string, days: Record<string, string | number>): void {
      if (api !== "anthropic" && api !== "openai") throw new Error(`reportCosts: unknown provider ${String(api)}`)
      const scopes = reportedCosts.get(api) ?? new Map<string, Record<string, string | number>>()
      scopes.set(scope, { ...days })
      reportedCosts.set(api, scopes)
    },
    usage(match: Match, partial: Partial<Usage>): void {
      overrides.unshift({ match: matcher(match), usage: partial })
    },
    priceBook(path: string, { version = `fake-${seed}` }: { version?: string } = {}): string {
      const models = [
        { provider: "anthropic", model: FAKE_MODELS.anthropic, ...FAKE_PRICES.anthropic },
        { provider: "openai", model: FAKE_MODELS.responses, ...FAKE_PRICES.openai },
      ]
      writeFileSync(path, `${JSON.stringify({ version, models }, null, 2)}\n`)
      return path
    },
    async close(): Promise<void> {
      for (const hold of holds) {
        hold.arrived(null)
        hold.release()
      }
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

export type FakeProvider = Awaited<ReturnType<typeof fakeProvider>>
