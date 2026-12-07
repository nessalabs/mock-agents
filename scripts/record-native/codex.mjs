import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { fakeResponses } from "./fake-responses.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..", "..")
const tools = root
const adapter = join(tools, "node_modules/@agentclientprotocol/codex-acp/dist/index.js")
const codex = join(tools, "node_modules/.bin/codex")
const version = JSON.parse(readFileSync(join(tools, "node_modules/@openai/codex/package.json"), "utf8")).version
const echo = join(root, "test/fixtures/echo-mcp.mjs")

const CASES = {
  "text": { prompt: "say hi", replies: [{ items: [{ text: "Hello there." }] }] },
  "command": { prompt: "run a command", replies: [{ items: [{ call: { name: "exec_command", arguments: { cmd: "echo hi" } } }] }, { items: [{ text: "Done." }] }] },
  "mcp-tool": { prompt: "call echo", mcp: true, mode: "agent-full-access", replies: [{ items: [{ call: { namespace: "mcp__echo", name: "say", arguments: { word: "hi" } } }] }, { items: [{ text: "Echoed." }] }] },
  "approval": { prompt: "write a file", mode: "read-only", replies: [{ items: [{ call: { name: "exec_command", arguments: { cmd: "touch made.txt", sandbox_permissions: "require_escalated", justification: "make a file" } } }] }, { items: [{ text: "Made." }] }] },
  "cancel": { prompt: "wait", cancelAfterMs: 1500, replies: [{ hang: true }] },
  "busy": { prompt: "wait", secondPromptAfterMs: 1500, replies: [{ hang: true }, { items: [{ text: "Second." }] }] },
  "usage-limit": { prompt: "hit the limit", replies: [{ status: 429, body: { error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "plus", resets_in_seconds: 3600 } } }] },
  "unauthorized": { prompt: "expired", replies: [{ status: 401, body: { error: { message: "Your authentication token has expired.", type: "invalid_request_error", code: "token_expired" } } }] },
}

async function record(name, spec) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "record-codex-")))
  const home = join(scratch, "codex-home")
  const cwd = join(scratch, "work")
  mkdirSync(home, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const model = await fakeResponses((_, n) => spec.replies[Math.min(n - 1, spec.replies.length - 1)])
  writeFileSync(join(home, "config.toml"), `model = "mock-model"\nmodel_provider = "fake"\n[model_providers.fake]\nname = "fake"\nbase_url = "http://127.0.0.1:${model.port}/v1"\nwire_api = "responses"\nenv_key = "FAKE_KEY"\nrequest_max_retries = 0\nstream_max_retries = 0\n`)
  const log = join(scratch, "tap.jsonl")
  const child = spawn(process.execPath, [adapter], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { PATH: process.env.PATH, HOME: join(scratch, "home"), CODEX_HOME: home, FAKE_KEY: "test", CODEX_PATH: join(here, "tap.mjs"), TAP_REAL: codex, TAP_LOG: log },
  })
  let next = 0
  const waiting = new Map()
  const call = (method, params) =>
    new Promise((resolve) => {
      next += 1
      waiting.set(next, resolve)
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: next, method, params })}\n`)
    })
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line)
    if (message.method === "session/request_permission") {
      const allow = message.params.options.find((option) => option.kind === "allow_once") ?? message.params.options[0]
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: allow.optionId } } })}\n`)
      return
    }
    if (message.id !== undefined && waiting.has(message.id)) {
      waiting.get(message.id)(message)
      waiting.delete(message.id)
    }
  })
  await call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const servers = spec.mcp ? [{ name: "echo", command: process.execPath, args: [echo], env: [] }] : []
  const opened = await call("session/new", { cwd, mcpServers: servers })
  const sessionId = opened.result.sessionId
  if (spec.mode) await call("session/set_mode", { sessionId, modeId: spec.mode })
  const prompt = call("session/prompt", { sessionId, prompt: [{ type: "text", text: spec.prompt }] })
  const second = spec.secondPromptAfterMs
    ? new Promise((resolve) => setTimeout(() => resolve(call("session/prompt", { sessionId, prompt: [{ type: "text", text: "second" }] })), spec.secondPromptAfterMs)).then((r) => { console.log("second", JSON.stringify(r).slice(0, 200)); return r })
    : undefined
  if (spec.cancelAfterMs) setTimeout(() => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } })}\n`), spec.cancelAfterMs)
  const ended = await Promise.race([prompt, new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 30000))])
  child.stdin.end()
  await new Promise((resolve) => setTimeout(resolve, 500))
  child.kill()
  model.close()
  const text = readFileSync(log, "utf8")
    .split(scratch).join("/work")
    .split(process.execPath).join("/usr/bin/node")
    .split(root).join("/mock-agents")
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:8080")
  rmSync(scratch, { recursive: true, force: true })
  const out = join(root, "recordings", "native", `codex-${version}`)
  mkdirSync(out, { recursive: true })
  writeFileSync(join(out, `${name}.jsonl`), text)
  console.log(name, JSON.stringify(ended).slice(0, 200))
}

const only = process.argv.slice(2)
for (const [name, spec] of Object.entries(CASES)) {
  if (only.length === 0 || only.includes(name)) await record(name, spec)
}
