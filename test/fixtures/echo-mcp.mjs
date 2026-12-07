import { createInterface } from "node:readline"

const lines = createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
lines.on("line", (line) => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === "initialize") {
    send({ id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1" } } })
  } else if (message.method === "tools/list") {
    send({ id: message.id, result: { tools: [{ name: "say", description: "Echo the arguments back", inputSchema: { type: "object", properties: { word: { type: "string" } } } }] } })
  } else if (message.method === "tools/call") {
    send({ id: message.id, result: { content: [{ type: "text", text: `echo ${JSON.stringify(message.params.arguments)}` }] } })
  } else {
    send({ id: message.id, error: { code: -32601, message: "Method not found" } })
  }
})
