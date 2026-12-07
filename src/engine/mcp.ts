import { spawn, type ChildProcess } from "node:child_process"
import { type Json, type JsonObject, Peer, RpcError } from "./jsonrpc.js"

const STOP_GRACE_MS = 1000

export interface StdioServer {
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
}

export function stdioServers(mcpServers: Json): StdioServer[] {
  if (!Array.isArray(mcpServers)) return []
  return mcpServers.flatMap((raw) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return []
    if (typeof raw["command"] !== "string" || typeof raw["name"] !== "string") return []
    const env: Record<string, string> = {}
    const listed = raw["env"]
    if (Array.isArray(listed)) {
      for (const entry of listed) {
        if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
          env[String(entry["name"])] = String(entry["value"])
        }
      }
    }
    const args = Array.isArray(raw["args"]) ? raw["args"].map(String) : []
    return [{ name: raw["name"], command: raw["command"], args, env }]
  })
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new RpcError(-32800, "Request cancelled"))
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(new RpcError(-32800, "Request cancelled"))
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

class Connection {
  private readonly ready: Promise<void>

  constructor(
    readonly child: ChildProcess,
    private readonly peer: Peer,
  ) {
    this.ready = this.peer
      .request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "mock-agents", version: "0.1.0" },
      })
      .result.then(() => this.peer.notify("notifications/initialized", {}))
  }

  async call(tool: string, args: JsonObject, signal: AbortSignal): Promise<JsonObject> {
    await abortable(this.ready, signal)
    const request = this.peer.request("tools/call", { name: tool, arguments: args })
    try {
      const result = await abortable(request.result, signal)
      return (result ?? {}) as JsonObject
    } finally {
      if (signal.aborted) this.peer.forget(request.id)
    }
  }
}

export class McpClients {
  private readonly connections = new Map<string, Connection>()

  constructor(private readonly servers: readonly StdioServer[]) {}

  private connection(name: string): Connection {
    const existing = this.connections.get(name)
    if (existing) return existing
    const server = this.servers.find((candidate) => candidate.name === name)
    if (!server) {
      throw new RpcError(-32602, `the session has no stdio MCP server named "${name}"`)
    }
    const child = spawn(server.command, [...server.args], {
      env: { ...process.env, ...server.env },
      stdio: ["pipe", "pipe", "inherit"],
    })
    if (!child.stdin || !child.stdout) throw new Error(`could not start MCP server ${name}`)
    const peer = new Peer(child.stdout, child.stdin)
    child.stdin.on("error", () => child.kill())
    child.on("error", () => peer.close())
    child.on("exit", () => peer.close())
    const connection = new Connection(child, peer)
    this.connections.set(name, connection)
    return connection
  }

  call(server: string, tool: string, args: JsonObject, signal: AbortSignal): Promise<JsonObject> {
    return this.connection(server).call(tool, args, signal)
  }

  async stop(): Promise<void> {
    const exits = [...this.connections.values()].map(
      ({ child }) =>
        new Promise<void>((resolve) => {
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
        }),
    )
    this.connections.clear()
    await Promise.all(exits)
  }
}
