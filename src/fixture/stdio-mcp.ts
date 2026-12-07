import { randomUUID } from "node:crypto"
import { createInterface } from "node:readline"

// CLI adapters that use stdio own their request IDs. Forward each message
// unchanged, including cancellation while the original request is pending.
const endpoint = process.argv[2]!
const connection = randomUUID()
const stopped = new AbortController()
async function forward(line: string) {
  const message = JSON.parse(line)
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      body: line,
      headers: { "content-type": "application/json", "x-fixture-connection": connection },
      signal: stopped.signal,
    })
    if (message.id !== undefined) process.stdout.write((await res.text()) + "\n")
  } catch (error) {
    if (!stopped.signal.aborted && message.id !== undefined)
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: String(error) } }) + "\n",
      )
  }
}
const input = createInterface({ input: process.stdin })
input.on("line", (line) => void forward(line))
input.once("close", () => stopped.abort())
