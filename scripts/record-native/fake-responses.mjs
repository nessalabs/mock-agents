import { createServer } from "node:http"

import { responses } from "../../dist/src/fixture/provider-streams.js"

export function fakeResponses(script) {
  let count = 0
  const held = []
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", (chunk) => (body += chunk))
    req.on("end", () => {
      if (!req.url.endsWith("/responses")) {
        res.writeHead(404).end()
        return
      }
      count += 1
      const parsed = JSON.parse(body)
      const reply = script(parsed, count)
      if (reply.hang) {
        held.push(res)
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(": waiting\n\n")
        return
      }
      if (reply.status) {
        res.writeHead(reply.status, { "content-type": "application/json", ...(reply.headers ?? {}) }).end(JSON.stringify(reply.body))
        return
      }
      const items = reply.items.map(item => item.text !== undefined ? {chunks:[item.text]} :
        {name:item.call.name,args:item.call.arguments,namespace:item.call.namespace})
      responses(res, parsed.model, String(count), items, true)
    })
  })
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({
        port: server.address().port,
        requests: () => count,
        close: () => {
          for (const res of held) res.destroy()
          server.closeAllConnections()
          server.close()
        },
      }),
    ),
  )
}
