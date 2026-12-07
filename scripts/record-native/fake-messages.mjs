import { createServer } from "node:http"

function sse(res, events) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  res.end()
}

function stream(reply, n) {
  const blocks = reply.blocks ?? []
  const events = [
    {
      type: "message_start",
      message: { id: `msg_${n}`, type: "message", role: "assistant", model: "claude-mock", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } },
    },
  ]
  blocks.forEach((block, index) => {
    if (block.text !== undefined) {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } })
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } })
    } else {
      events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: `toolu_${n}_${index}`, name: block.tool, input: {} } })
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } })
    }
    events.push({ type: "content_block_stop", index })
  })
  const toolUse = blocks.some((block) => block.tool !== undefined)
  events.push({ type: "message_delta", delta: { stop_reason: toolUse ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } })
  events.push({ type: "message_stop" })
  return events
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
        sse(res, stream({ blocks: [{ text: "Mock title" }] }, 0))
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
      sse(res, stream(reply, turns))
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return { port: server.address().port, close: () => server.close() }
}
