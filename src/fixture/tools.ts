import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import type { ServerResponse } from "node:http"
import type { JsonObject } from "../engine/jsonrpc.js"
import { json, listen } from "./http.js"

export interface MemoryGrowth {
  stepMiB: number
  everyMs: number
  upToMiB: number
}
export interface ToolCall {
  toolCallId: string
  arguments: JsonObject
  resolve(text: string): Promise<void>
  sendLateResult(text: string): Promise<void>
  growMemory(options: MemoryGrowth): { waitForMiB(value: number): Promise<void> }
}
type Control = (id: string, operation: string, args: JsonObject) => Promise<unknown>
export class HeldTool {
  readonly calls: ToolCall[] = []
  private next = 0
  private pending: Array<{ accept(call: ToolCall): void; fail(error: Error): void }> = []
  private closed = false
  constructor(readonly name: string) {}
  called(timeoutMs = 10000): Promise<ToolCall> {
    if (this.closed) return Promise.reject(new Error(this.name + " fixture closed"))
    const call = this.calls[this.next]
    if (call) {
      this.next++
      return Promise.resolve(call)
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        accept: (call: ToolCall) => {
          clearTimeout(timer)
          this.next++
          resolve(call)
        },
        fail: (e: Error) => {
          clearTimeout(timer)
          reject(e)
        },
      }
      const timer = setTimeout(() => {
        this.pending = this.pending.filter((w) => w !== waiter)
        reject(new Error(`${this.name}: waiting for MCP entry after ${this.calls.at(-1)?.toolCallId ?? "no calls"}`))
      }, timeoutMs)
      this.pending.push(waiter)
    })
  }
  entered(call: ToolCall) {
    this.calls.push(call)
    this.pending.shift()?.accept(call)
  }
  close() {
    this.closed = true
    for (const waiter of this.pending.splice(0)) waiter.fail(new Error(this.name + " closed"))
  }
}

export async function toolServer(
  control: Control,
  mock: boolean,
  identify: (name: string) => Promise<string>,
  transport: "http" | "stdio",
) {
  let closed = false
  const requests = new Map<string, string>()
  const observed = new Set<string>()
  const held = new Map<string, HeldTool>()
  const notifications: JsonObject[] = []
  const server = await listen(async (req, res, raw, path) => {
    if (path !== "/" || req.method !== "POST") {
      res.writeHead(405).end()
      return
    }
    const { id, method, params = {} } = JSON.parse(raw)
    const session = req.headers["x-fixture-connection"] ?? req.headers["mcp-session-id"]
    const requestKey = (id: unknown) => JSON.stringify([session, id])
    if (id == null) {
      const toolCallId = method === "notifications/cancelled" ? requests.get(requestKey(params.requestId)) : undefined
      if (toolCallId) observed.add(toolCallId)
      notifications.push({ method, params, ...(toolCallId ? { toolCallId } : {}) })
      res.writeHead(202).end()
      return
    }
    const answer = (result: unknown) => json(res, { jsonrpc: "2.0", id, result })
    if (method === "initialize") {
      if (!session) res.setHeader("mcp-session-id", randomUUID())
      return answer({
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "fixture", version: "1" },
      })
    }
    if (method === "tools/list")
      return answer({
        tools: [...held.keys()].map((name) => ({
          name,
          description: name,
          inputSchema: { type: "object", properties: { query: { type: "string" } }, additionalProperties: true },
        })),
      })
    if (method === "ping") return answer({})
    const tool = held.get(params.name)
    if (method !== "tools/call" || !tool)
      return json(res, { jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown tool or method" } })
    const callId = mock ? params._meta?.fixtureToolCallId : await identify(params.name)
    requests.set(requestKey(id), callId)
    let response: ServerResponse | undefined = res
    res.once("close", () => {
      response = undefined
    })
    const action = (name: string, args: JsonObject) => control(callId, name, args)
    tool.entered({
      toolCallId: callId,
      arguments: params.arguments ?? {},
      async resolve(text) {
        if (!response || response.writableEnded) throw new Error(callId + " MCP request already closed")
        answer({ content: [{ type: "text", text }] })
        response = undefined
      },
      async sendLateResult(text) {
        if (!mock) throw new Error("Late results require mock mode")
        await action("late", { text })
      },
      growMemory(options) {
        if (!mock) throw new Error("Memory growth requires mock mode")
        const started = action("grow", { ...options })
        started.catch(() => {})
        return {
          async waitForMiB(value) {
            await started
            await action("waitMemory", { value })
          },
        }
      },
    })
  })
  const descriptor =
    transport === "http"
      ? { name: "fixture", type: "http", url: server.url, headers: [] }
      : {
          name: "fixture",
          command: process.execPath,
          args: [fileURLToPath(new URL("./stdio-mcp.js", import.meta.url)), server.url],
          env: [],
        }
  return {
    url: server.url,
    server: descriptor,
    notifications,
    async waitForCancellation(id: string, timeoutMs = 10000) {
      const deadline = Date.now() + timeoutMs
      while (!observed.has(id)) {
        if (closed) throw new Error(id + ": fixture closed before MCP cancellation")
        if (Date.now() >= deadline) throw new Error(id + ": no downstream MCP cancellation observed")
        await delay(5)
      }
    },
    hold(name: string) {
      if (closed) throw new Error("Fixture closed")
      if (!name || held.has(name)) throw new Error("Invalid or duplicate held tool: " + name)
      const tool = new HeldTool(name)
      held.set(name, tool)
      return tool
    },
    async close() {
      closed = true
      for (const tool of held.values()) tool.close()
      await server.close()
    },
  }
}
