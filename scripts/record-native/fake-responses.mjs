import { createServer } from "node:http"

function send(res, type, data) {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
}

function stream(res, id, items) {
  res.writeHead(200, { "content-type": "text/event-stream" })
  send(res, "response.created", { response: { id, object: "response", status: "in_progress", output: [] } })
  const output = []
  items.forEach((item, index) => {
    if (item.text !== undefined) {
      const message = { type: "message", id: `msg_${index}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: item.text, annotations: [] }] }
      send(res, "response.output_item.added", { output_index: index, item: { ...message, status: "in_progress", content: [] } })
      send(res, "response.output_text.delta", { output_index: index, item_id: message.id, content_index: 0, delta: item.text })
      send(res, "response.output_item.done", { output_index: index, item: message })
      output.push(message)
    } else if (item.call) {
      const call = { type: "function_call", id: `fc_${index}`, call_id: `call_${id}_${index}`, ...(item.call.namespace ? { namespace: item.call.namespace } : {}), name: item.call.name, arguments: JSON.stringify(item.call.arguments), status: "completed" }
      send(res, "response.output_item.added", { output_index: index, item: call })
      send(res, "response.output_item.done", { output_index: index, item: call })
      output.push(call)
    }
  })
  const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15 }
  send(res, "response.completed", { response: { id, object: "response", status: "completed", output, usage } })
  res.end()
}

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
      stream(res, `resp_${count}`, reply.items)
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
