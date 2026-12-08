import { createInterface } from "node:readline"
import type { Readable, Writable } from "node:stream"

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type JsonObject = { [key: string]: Json }

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: Json,
  ) {
    super(message)
  }
}

type Handler = (params: JsonObject) => Promise<Json> | Json
type NotificationHandler = (params: JsonObject) => void

interface Pending {
  resolve: (value: Json) => void
  reject: (error: RpcError) => void
}

export interface Tap {
  received(message: JsonObject): boolean
  sent(message: JsonObject, write: () => void): void
}

export class Peer {
  private readonly handlers = new Map<string, Handler>()
  private readonly notifications = new Map<string, NotificationHandler>()
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private closed = false
  private readonly closedListeners: Array<() => void> = []

  constructor(
    input: Readable,
    private readonly output: Writable,
    private readonly tap?: Tap,
  ) {
    const lines = createInterface({ input, crlfDelay: Infinity })
    lines.on("line", (line) => this.receive(line))
    lines.on("close", () => this.close())
    output.on("error", () => this.close())
  }

  handle(method: string, handler: Handler): void {
    this.handlers.set(method, handler)
  }

  onNotification(method: string, handler: NotificationHandler): void {
    this.notifications.set(method, handler)
  }

  onClose(listener: () => void): void {
    if (this.closed) listener()
    else this.closedListeners.push(listener)
  }

  notify(method: string, params: JsonObject): void {
    this.write({ jsonrpc: "2.0", method, params })
  }

  request(method: string, params: JsonObject, reuse?: number): { id: number; result: Promise<Json> } {
    if (reuse !== undefined && this.pending.has(reuse)) throw new Error(`request id ${reuse} is still waiting for its answer`)
    while (reuse === undefined && this.pending.has(this.nextId)) this.nextId += 1
    const id = reuse ?? this.nextId++
    const result = new Promise<Json>((resolve, reject) => {
      if (this.closed) {
        reject(new RpcError(-32099, "connection closed"))
        return
      }
      this.pending.set(id, { resolve, reject })
    })
    this.write({ jsonrpc: "2.0", id, method, params })
    return { id, result }
  }

  forget(id: number): void {
    this.pending.delete(id)
  }

  private write(message: JsonObject): void {
    if (this.closed) return
    const line = `${JSON.stringify(message)}\n`
    if (!this.tap) {
      this.output.write(line)
      return
    }
    this.tap.sent(message, () => {
      if (!this.closed) this.output.write(line)
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const waiting of this.pending.values()) waiting.reject(new RpcError(-32099, "connection closed"))
    this.pending.clear()
    for (const listener of this.closedListeners.splice(0)) listener()
  }

  private receive(line: string): void {
    if (line.trim() === "") return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      this.write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
      return
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.write({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } })
      return
    }
    const message = parsed as JsonObject
    if (this.tap && !this.tap.received(message)) return
    const id = message["id"]
    const method = message["method"]
    if (typeof method === "string") {
      const params = (message["params"] ?? {}) as JsonObject
      if (id === undefined || id === null) {
        this.notifications.get(method)?.(params)
        return
      }
      void this.answer(id, method, params)
      return
    }
    if (typeof id !== "number") return
    const waiting = this.pending.get(id)
    if (!waiting) return
    this.pending.delete(id)
    const error = message["error"] as JsonObject | undefined
    if (error) {
      waiting.reject(
        new RpcError(Number(error["code"] ?? -32603), String(error["message"] ?? ""), error["data"]),
      )
    } else {
      waiting.resolve(message["result"] ?? null)
    }
  }

  private async answer(id: Json, method: string, params: JsonObject): Promise<void> {
    const handler = this.handlers.get(method)
    if (!handler) {
      this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } })
      return
    }
    try {
      const result = await handler(params)
      this.write({ jsonrpc: "2.0", id, result })
    } catch (caught) {
      const error =
        caught instanceof RpcError
          ? caught
          : new RpcError(-32603, caught instanceof Error ? caught.message : String(caught))
      this.write({
        jsonrpc: "2.0",
        id,
        error: {
          code: error.code,
          message: error.message,
          ...(error.data === undefined ? {} : { data: error.data }),
        },
      })
    }
  }
}
