import { createServer } from "node:http"

import { messages } from "../../dist/src/fixture/provider-streams.js"

function stream(res, reply, turn) {
  const items = (reply.blocks ?? []).map(block => block.text !== undefined ? {chunks:[block.text]} : {name:block.tool,args:block.input})
  messages(res, "claude-mock", String(turn), items, true)
}

export async function fakeMessages(pick, log = () => undefined) {
  let turns = 0
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", (chunk) => (body += chunk))
    req.on("end", () => {
      const request = body ? JSON.parse(body) : {}
      log(req.method, req.url, request)
      if (!req.url.startsWith("/v1/messages") || req.url.startsWith("/v1/messages/count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify(req.url.startsWith("/v1/messages/count_tokens") ? { input_tokens: 10 } : {}))
        return
      }
      const main = Array.isArray(request.tools) && request.tools.length > 0
      if (!main) {
        stream(res, { blocks: [{ text: "Mock title" }] }, 0)
        return
      }
      turns += 1
      const reply = pick(request, turns)
      if (reply.status) {
        res.writeHead(reply.status, { "content-type": "application/json", ...(reply.headers ?? {}) })
        res.end(JSON.stringify(reply.body))
        return
      }
      if (reply.hang) return
      stream(res, reply, turns)
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return { port: server.address().port, close: () => server.close() }
}
