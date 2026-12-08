import { createInterface } from "node:readline"

const answered = process.argv[2]
let calls = 0
const lines = createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
lines.on("line", (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === "initialize") {
    send({ id: message.id, result: { protocolVersion: answered ?? message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "structured", version: "1" } } })
  } else if (message.method === "tools/call") {
    calls += 1
    const args = message.params.arguments ?? {}
    if (args.refuse) {
      send({ id: message.id, error: { code: -32602, message: "refused outright" } })
    } else if (args.fail) {
      send({ id: message.id, result: { isError: true, content: [{ type: "text", text: "it failed" }], structuredContent: { error: "nope", call: calls } } })
    } else {
      const structuredContent = { echo: args, meta: message.params._meta ?? null, call: calls }
      send({ id: message.id, result: { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent } })
    }
  } else {
    send({ id: message.id, error: { code: -32601, message: "Method not found" } })
  }
})
