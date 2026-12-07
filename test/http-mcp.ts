import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import type { JsonObject } from "../src/engine/jsonrpc.js"

export interface Seen {
  readonly method: string
  readonly headers: IncomingMessage["headers"]
}

export interface McpHttpServer {
  readonly url: string
  readonly seen: Seen[]
  close(): Promise<void>
}

function body(request: IncomingMessage): Promise<JsonObject> {
  return new Promise((resolve) => {
    let text = ""
    request.on("data", (chunk: Buffer) => (text += chunk.toString()))
    request.on("end", () => resolve(JSON.parse(text) as JsonObject))
  })
}

function answer(message: JsonObject): JsonObject | undefined {
  if (message["id"] === undefined) return undefined
  if (message["method"] === "initialize") {
    return { jsonrpc: "2.0", id: message["id"], result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "web", version: "1" } } }
  }
  const params = message["params"] as JsonObject
  return { jsonrpc: "2.0", id: message["id"], result: { content: [{ type: "text", text: `web ${JSON.stringify(params["arguments"])}` }] } }
}

function listen(server: Server, seen: Seen[], path: string): Promise<McpHttpServer> {
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${port}${path}`,
        seen,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections()
            server.close(() => done())
          }),
      })
    }),
  )
}

export function streamableServer(options: { stream?: boolean; silentTools?: boolean } = {}): Promise<McpHttpServer> {
  const seen: Seen[] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method === "DELETE") {
      seen.push({ method: "DELETE", headers: request.headers })
      response.writeHead(200).end()
      return
    }
    void body(request).then((message) => {
      seen.push({ method: String(message["method"]), headers: request.headers })
      const reply = answer(message)
      if (!reply) {
        response.writeHead(202).end()
        return
      }
      if (message["method"] === "tools/call" && options.silentTools) {
        response.writeHead(200, { "content-type": "text/event-stream" })
        response.write(": waiting\n\n")
        return
      }
      const headers: Record<string, string> = message["method"] === "initialize" ? { "mcp-session-id": "session-1" } : {}
      if (options.stream) {
        response.writeHead(200, { ...headers, "content-type": "text/event-stream" })
        response.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\n`)
        response.end(`event: message\ndata: ${JSON.stringify(reply)}\n\n`)
      } else {
        response.writeHead(200, { ...headers, "content-type": "application/json" }).end(JSON.stringify(reply))
      }
    })
  })
  return listen(server, seen, "/mcp")
}

export function legacySseServer(): Promise<McpHttpServer> {
  const seen: Seen[] = []
  let stream: ServerResponse | undefined
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method === "GET") {
      seen.push({ method: "GET", headers: request.headers })
      stream = response
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.write("event: endpoint\ndata: /messages?session=abc\n\n")
      return
    }
    void body(request).then((message) => {
      seen.push({ method: String(message["method"]), headers: request.headers })
      response.writeHead(202).end()
      const reply = answer(message)
      if (reply) stream?.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`)
    })
  })
  return listen(server, seen, "/sse")
}
