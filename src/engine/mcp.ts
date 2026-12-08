import { spawn, type ChildProcess } from "node:child_process"
import { type Json, type JsonObject, Peer, RpcError } from "./jsonrpc.js"

const STOP_GRACE_MS = 1000
const PROTOCOL_VERSION = "2025-06-18"

export interface Handshake {
  readonly asks: string
  readonly accepts: readonly string[] | "any"
}

const DEFAULT_HANDSHAKE: Handshake = { asks: PROTOCOL_VERSION, accepts: "any" }

function agreed(server: string, handshake: Handshake, answer: Json): void {
  const version = typeof answer === "object" && answer !== null && !Array.isArray(answer) ? answer["protocolVersion"] : undefined
  if (handshake.accepts !== "any" && (typeof version !== "string" || !handshake.accepts.includes(version))) {
    throw new RpcError(-32603, `MCP server ${server}: Server's protocol version is not supported: ${String(version)}`)
  }
}
const CLIENT_INFO = { name: "mock-agents", version: "0.1.0" }

export type McpServer =
  | {
      readonly transport: "stdio"
      readonly name: string
      readonly command: string
      readonly args: readonly string[]
      readonly env: Readonly<Record<string, string>>
    }
  | {
      readonly transport: "http" | "sse"
      readonly name: string
      readonly url: string
      readonly headers: Readonly<Record<string, string>>
    }

type RemoteServer = Extract<McpServer, { url: string }>

function pairs(listed: Json | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!Array.isArray(listed)) return out
  for (const entry of listed) {
    if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
      out[String(entry["name"])] = String(entry["value"])
    }
  }
  return out
}

export function mcpServers(listed: Json): McpServer[] {
  if (!Array.isArray(listed)) return []
  return listed.flatMap((raw): McpServer[] => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return []
    if (typeof raw["name"] !== "string") return []
    const type = raw["type"]
    if ((type === "http" || type === "sse") && typeof raw["url"] === "string") {
      return [{ transport: type, name: raw["name"], url: raw["url"], headers: pairs(raw["headers"]) }]
    }
    if (type !== undefined && type !== "stdio") return []
    if (typeof raw["command"] !== "string") return []
    const args = Array.isArray(raw["args"]) ? raw["args"].map(String) : []
    return [{ transport: "stdio", name: raw["name"], command: raw["command"], args, env: pairs(raw["env"]) }]
  })
}

function cancelled(): RpcError {
  return new RpcError(-32800, "Request cancelled")
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(cancelled())
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(cancelled())
    signal.addEventListener("abort", stop, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener("abort", stop)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", stop)
        reject(error)
      },
    )
  })
}

interface CallOptions { meta?: JsonObject; notifyCancel?: boolean }

interface Connection {
  call(tool: string, args: JsonObject, signal: AbortSignal, options?: CallOptions): Promise<JsonObject>
  stop(): Promise<void>
}

class StdioConnection implements Connection {
  private readonly ready: Promise<void>

  constructor(
    private readonly child: ChildProcess,
    private readonly peer: Peer,
    name: string,
    handshake: Handshake,
  ) {
    this.ready = this.peer
      .request("initialize", { protocolVersion: handshake.asks, capabilities: {}, clientInfo: CLIENT_INFO })
      .result.then((answer) => {
        agreed(name, handshake, answer)
        this.peer.notify("notifications/initialized", {})
      })
    this.ready.catch(() => undefined)
  }

  static start(server: Extract<McpServer, { transport: "stdio" }>, handshake: Handshake): StdioConnection {
    const child = spawn(server.command, [...server.args], {
      env: { ...process.env, ...server.env },
      stdio: ["pipe", "pipe", "inherit"],
    })
    if (!child.stdin || !child.stdout) throw new Error(`could not start MCP server ${server.name}`)
    const peer = new Peer(child.stdout, child.stdin)
    child.stdin.on("error", () => child.kill())
    child.on("error", () => peer.close())
    child.on("exit", () => peer.close())
    return new StdioConnection(child, peer, server.name, handshake)
  }

  async call(tool: string, args: JsonObject, signal: AbortSignal, options?: CallOptions): Promise<JsonObject> {
    await abortable(this.ready, signal)
    const request = this.peer.request("tools/call", { name: tool, arguments: args, ...(options?.meta ? { _meta: options.meta } : {}) })
    try {
      const result = await abortable(request.result, signal)
      return (result ?? {}) as JsonObject
    } finally {
      if (signal.aborted) {
        if (options?.notifyCancel) this.peer.notify("notifications/cancelled", { requestId: request.id })
        this.peer.forget(request.id)
      }
    }
  }

  stop(): Promise<void> {
    const child = this.child
    return new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
        resolve()
        return
      }
      const force = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS)
      child.once("exit", () => {
        clearTimeout(force)
        resolve()
      })
      child.stdin?.end()
      child.kill()
    })
  }
}

interface SseEvent {
  readonly event: string
  readonly data: string
}

async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder()
  let buffer = ""
  let event = "message"
  let data: string[] = []
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true })
    let newline = buffer.indexOf("\n")
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "")
      buffer = buffer.slice(newline + 1)
      if (line === "") {
        if (data.length > 0) yield { event, data: data.join("\n") }
        event = "message"
        data = []
      } else if (line.startsWith("event:")) {
        event = line.slice(6).trim()
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""))
      }
      newline = buffer.indexOf("\n")
    }
  }
}

function answerOf(message: JsonObject): Json {
  const error = message["error"]
  if (typeof error === "object" && error !== null && !Array.isArray(error)) {
    throw new RpcError(Number(error["code"] ?? -32603), String(error["message"] ?? ""), error["data"])
  }
  return message["result"] ?? null
}

function parsed(text: string): JsonObject | undefined {
  try {
    const value = JSON.parse(text) as unknown
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : undefined
  } catch {
    return undefined
  }
}

function unreachable(server: string, error: unknown): RpcError {
  return error instanceof RpcError ? error : new RpcError(-32603, `MCP server ${server} could not be reached: ${String(error)}`)
}

class HttpConnection implements Connection {
  private session: string | undefined
  private nextId = 1
  private readonly ready: Promise<void>
  private readonly stopped = new AbortController()
  private version: string

  constructor(
    private readonly server: RemoteServer,
    handshake: Handshake,
  ) {
    this.version = handshake.asks
    this.ready = this.request("initialize", { protocolVersion: handshake.asks, capabilities: {}, clientInfo: CLIENT_INFO }, this.stopped.signal)
      .then((answer) => {
        agreed(server.name, handshake, answer)
        const version = typeof answer === "object" && answer !== null && !Array.isArray(answer) ? answer["protocolVersion"] : undefined
        if (typeof version === "string") this.version = version
      })
      .then(() => this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, this.stopped.signal))
      .then((response) => response.body?.cancel())
    this.ready.catch(() => undefined)
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      ...this.server.headers,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": this.version,
    }
    if (this.session !== undefined) headers["mcp-session-id"] = this.session
    return headers
  }

  private async post(message: JsonObject, signal: AbortSignal): Promise<Response> {
    const response = await fetch(this.server.url, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(message),
      signal: AbortSignal.any([signal, this.stopped.signal]),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new RpcError(-32603, `MCP server ${this.server.name} answered HTTP ${response.status}`)
    }
    const session = response.headers.get("mcp-session-id")
    if (session !== null) this.session = session
    return response
  }

  private async request(method: string, params: JsonObject, signal: AbortSignal, notifyCancel = false): Promise<Json> {
    const id = this.nextId++
    try {
      const response = await this.post({ jsonrpc: "2.0", id, method, params }, signal)
      const type = response.headers.get("content-type") ?? ""
      if (type.includes("text/event-stream") && response.body) {
        for await (const event of sseEvents(response.body)) {
          const message = parsed(event.data)
          if (message && message["id"] === id) return answerOf(message)
        }
        throw new RpcError(-32603, `MCP server ${this.server.name} closed the stream without an answer`)
      }
      const message = parsed(await response.text())
      if (!message) throw new RpcError(-32603, `MCP server ${this.server.name} sent no JSON-RPC answer`)
      return answerOf(message)
    } catch (error) {
      if (signal.aborted) {
        if (notifyCancel) await this.post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } }, AbortSignal.timeout(1000)).then(r => r.body?.cancel()).catch(() => {})
        throw cancelled()
      }
      throw unreachable(this.server.name, error)
    }
  }

  async call(tool: string, args: JsonObject, signal: AbortSignal, options?: CallOptions): Promise<JsonObject> {
    await abortable(this.ready, signal)
    const result = await this.request("tools/call", { name: tool, arguments: args, ...(options?.meta ? { _meta: options.meta } : {}) }, signal, options?.notifyCancel)
    return (result ?? {}) as JsonObject
  }

  async stop(): Promise<void> {
    this.stopped.abort()
    if (this.session === undefined) return
    try {
      const response = await fetch(this.server.url, {
        method: "DELETE",
        headers: this.headers(),
        signal: AbortSignal.timeout(STOP_GRACE_MS),
      })
      await response.body?.cancel()
    } catch {
      return
    }
  }
}

type Waiter = { resolve: (value: Json) => void; reject: (error: RpcError) => void }

class SseConnection implements Connection {
  private readonly stopped = new AbortController()
  private readonly waiting = new Map<number, Waiter>()
  private readonly endpoint: Promise<string>
  private readonly ready: Promise<void>
  private nextId = 1
  private failure: RpcError | undefined

  constructor(
    private readonly server: RemoteServer,
    handshake: Handshake,
  ) {
    this.endpoint = new Promise<string>((resolve, reject) => {
      this.listen(resolve).catch((error: unknown) => {
        const failure = new RpcError(-32603, `MCP server ${server.name} stream closed: ${String(error)}`)
        this.failure = failure
        reject(failure)
        for (const waiter of this.waiting.values()) waiter.reject(failure)
        this.waiting.clear()
      })
    })
    this.endpoint.catch(() => undefined)
    this.ready = this.request("initialize", { protocolVersion: handshake.asks, capabilities: {}, clientInfo: CLIENT_INFO }, this.stopped.signal)
      .then((answer) => agreed(server.name, handshake, answer))
      .then(() => this.send({ jsonrpc: "2.0", method: "notifications/initialized" }))
    this.ready.catch(() => undefined)
  }

  private async listen(found: (endpoint: string) => void): Promise<void> {
    const response = await fetch(this.server.url, {
      headers: { ...this.server.headers, accept: "text/event-stream" },
      signal: this.stopped.signal,
    })
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
    for await (const event of sseEvents(response.body)) {
      if (event.event === "endpoint") {
        found(new URL(event.data, this.server.url).href)
        continue
      }
      const message = parsed(event.data)
      const id = message?.["id"]
      if (!message || typeof id !== "number") continue
      const waiter = this.waiting.get(id)
      if (!waiter) continue
      this.waiting.delete(id)
      try {
        waiter.resolve(answerOf(message))
      } catch (error) {
        waiter.reject(unreachable(this.server.name, error))
      }
    }
    throw new Error("stream ended")
  }

  private async send(message: JsonObject): Promise<void> {
    const endpoint = await this.endpoint
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { ...this.server.headers, "content-type": "application/json" },
      body: JSON.stringify(message),
      signal: this.stopped.signal,
    })
    await response.body?.cancel()
    if (!response.ok) throw new RpcError(-32603, `MCP server ${this.server.name} answered HTTP ${response.status}`)
  }

  private request(method: string, params: JsonObject, signal: AbortSignal): Promise<Json> {
    if (this.failure) return Promise.reject(this.failure)
    const id = this.nextId++
    const answer = new Promise<Json>((resolve, reject) => this.waiting.set(id, { resolve, reject }))
    this.send({ jsonrpc: "2.0", id, method, params }).catch((error: unknown) => {
      const waiter = this.waiting.get(id)
      this.waiting.delete(id)
      waiter?.reject(unreachable(this.server.name, error))
    })
    return abortable(answer, signal).finally(() => {
      if (signal.aborted) this.waiting.delete(id)
    })
  }

  async call(tool: string, args: JsonObject, signal: AbortSignal, options?: CallOptions): Promise<JsonObject> {
    await abortable(this.ready, signal)
    const result = await this.request("tools/call", { name: tool, arguments: args, ...(options?.meta ? { _meta: options.meta } : {}) }, signal)
    return (result ?? {}) as JsonObject
  }

  stop(): Promise<void> {
    this.stopped.abort()
    return Promise.resolve()
  }
}

export class McpClients {
  private readonly connections = new Map<string, Connection>()

  constructor(
    private readonly servers: readonly McpServer[],
    private readonly handshake: Handshake = DEFAULT_HANDSHAKE,
  ) {}

  private connection(name: string): Connection {
    const existing = this.connections.get(name)
    if (existing) return existing
    const server = this.servers.find((candidate) => candidate.name === name)
    if (!server) throw new RpcError(-32602, `the session has no MCP server named "${name}"`)
    const connection =
      server.transport === "stdio"
        ? StdioConnection.start(server, this.handshake)
        : server.transport === "http"
          ? new HttpConnection(server, this.handshake)
          : new SseConnection(server, this.handshake)
    this.connections.set(name, connection)
    return connection
  }

  call(server: string, tool: string, args: JsonObject, signal: AbortSignal, options?: CallOptions): Promise<JsonObject> {
    return this.connection(server).call(tool, args, signal, options)
  }

  async stop(): Promise<void> {
    const connections = [...this.connections.values()]
    this.connections.clear()
    await Promise.all(connections.map((connection) => connection.stop()))
  }
}
