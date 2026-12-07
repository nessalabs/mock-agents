import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import type { Json } from "../engine/jsonrpc.js"

export function json(res: ServerResponse, value: unknown, status = 200, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(value))
}

export async function listen(
  handler: (req: IncomingMessage, res: ServerResponse, body: string, path: string) => Promise<void> | void,
  privatePath = true,
) {
  const prefix = privatePath ? "/" + randomUUID() : ""
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? "/", "http://localhost").pathname
      if (!path.startsWith(prefix + "/") && path !== prefix) return json(res, { error: "Unknown fixture" }, 404)
      const chunks: Buffer[] = []
      let bytes = 0
      for await (const chunk of req) {
        bytes += chunk.length
        if (bytes > 16 * 1024 * 1024) return json(res, { error: "Request exceeds 16 MiB" }, 413)
        chunks.push(Buffer.from(chunk))
      }
      await handler(req, res, Buffer.concat(chunks).toString(), path.slice(prefix.length) || "/")
    } catch (err) {
      if (!res.headersSent) json(res, { error: String(err) }, 500)
      else res.destroy()
    }
  })
  const ready = once(server, "listening")
  server.listen(0, "127.0.0.1")
  await ready
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Expected TCP listener")
  let closing: Promise<void> | undefined
  function close() {
    if (!closing) {
      closing = new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
      server.closeAllConnections()
    }
    return closing
  }
  return { url: `http://127.0.0.1:${address.port}${prefix}`, close, [Symbol.asyncDispose]: close }
}

export interface HttpReply {
  status?: number
  headers?: Record<string, string>
  json?: Json
  body?: string
  chunks?: string[]
  delayMs?: number
  disconnect?: boolean
}
export interface ApiCall {
  method: string
  path: string
  url: string
  headers: IncomingMessage["headers"]
  body: string
  json?: Json
}

export async function routeApi() {
  const routes = new Map<string, { queue: HttpReply[]; calls: ApiCall[] }>()
  const calls: ApiCall[] = []
  const server = await listen(async (req, res, body, path) => {
    const key = req.method + " " + path
    const route = routes.get(key)
    const call: ApiCall = {
      method: req.method!,
      path,
      url: path + new URL(req.url!, "http://localhost").search,
      headers: req.headers,
      body,
    }
    try {
      call.json = JSON.parse(body)
    } catch {
      /* Raw request bodies are observable too. */
    }
    calls.push(call)
    route?.calls.push(call)
    const response = route?.queue.shift()
    if (!response)
      return json(res, { error: (route ? "Exhausted route " : "Unmatched request ") + key }, route ? 409 : 404)
    const sleep = async () => {
      if (response.delayMs && !res.destroyed)
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer)
            res.off("close", done)
            resolve()
          }
          const timer = setTimeout(done, response.delayMs)
          res.once("close", done)
        })
    }
    await sleep()
    if (res.destroyed) return
    res.writeHead(response.status ?? 200, {
      ...(response.json !== undefined ? { "content-type": "application/json" } : {}),
      ...response.headers,
    })
    for (const chunk of response.chunks ?? []) {
      await new Promise<void>((resolve) => res.write(chunk, () => resolve()))
      await sleep()
      if (res.destroyed) return
    }
    if (response.disconnect) res.destroy()
    else res.end(response.json === undefined ? response.body : JSON.stringify(response.json))
  })
  function route(method: string, path: string) {
    const key = method.toUpperCase() + " " + path
    const state = routes.get(key) ?? { queue: [], calls: [] }
    routes.set(key, state)
    return {
      calls: state.calls,
      next(response: HttpReply) {
        state.queue.push(structuredClone(response))
      },
    }
  }
  return {
    ...server,
    calls,
    route,
    post: (path: string) => route("POST", path),
    get: (path: string) => route("GET", path),
  }
}
