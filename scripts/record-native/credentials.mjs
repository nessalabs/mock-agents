import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { messages, responses } from "../../dist/src/fixture/provider-streams.js"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..", "..")
const modules = join(root, "node_modules")
const claudeAdapter = join(modules, "@agentclientprotocol/claude-agent-acp/dist/index.js")
const codexAdapter = join(modules, "@agentclientprotocol/codex-acp/dist/index.js")
const claudeBinary = join(modules, "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`, "claude")
const codexBinary = join(modules, ".bin/codex")
const codexVersion = JSON.parse(readFileSync(join(modules, "@openai/codex/package.json"), "utf8")).version

const SECRET = /(API_KEY|AUTH_TOKEN|OAUTH_TOKEN|SECRET|PASSWORD)$/

const print = (value) => (value ? "sha256:" + createHash("sha256").update(value).digest("hex").slice(0, 12) : null)

export const CASES = {
  "ok": { main: [200] },
  "unauthorized-once": { main: [401, 200] },
  "unauthorized": { main: [401], timeoutMs: 900000 },
  "forbidden": { main: [403], timeoutMs: 900000 },
  "throttled-once": { main: [429, 200] },
  "overloaded-once": { main: [529, 200] },
  "server-error-once": { main: [500, 200] },
  "throttled": { main: [429], timeoutMs: 900000 },
  "server-error": { main: [500], timeoutMs: 900000 },
  "overloaded": { main: [529], timeoutMs: 900000 },
  "three-turns": { main: [200], turns: 3 },
  "cut": { main: ["cut"], timeoutMs: 900000 },
  "cut-once": { main: ["cut", 200] },
  "helper-fails": { main: [200], helper: "fail" },
  "helper-empty": { main: [200], helper: "empty" },
  "no-helper": { main: [200], helper: "none" },
}

function errorBody(api, status) {
  const type = { 401: "authentication_error", 403: "permission_error", 429: "rate_limit_error", 500: "api_error", 529: "overloaded_error" }[status] ?? "api_error"
  return api === "anthropic"
    ? { type: "error", error: { type, message: `fixture ${status}` } }
    : { error: { type, message: `fixture ${status}`, code: type } }
}

function isMain(api, url, body) {
  if (api === "anthropic") return url.startsWith("/v1/messages") && !url.includes("count_tokens") && Array.isArray(body.tools) && body.tools.length > 0
  return url.endsWith("/responses")
}

function shape(api, url, body) {
  if (!body || typeof body !== "object") return null
  const out = { model: body.model ?? null, stream: body.stream ?? null }
  if (api === "anthropic") {
    out.maxTokens = body.max_tokens ?? null
    out.tools = Array.isArray(body.tools) ? body.tools.length : 0
    out.messages = Array.isArray(body.messages) ? body.messages.map((m) => m.role) : null
    out.system = Array.isArray(body.system) ? body.system.length : typeof body.system
    out.thinking = body.thinking?.type ?? null
    out.metadata = body.metadata ? Object.keys(body.metadata).sort() : null
  } else {
    out.tools = Array.isArray(body.tools) ? body.tools.length : 0
    out.input = Array.isArray(body.input) ? body.input.map((m) => m.type ?? m.role) : null
    out.reasoning = body.reasoning ?? null
    out.store = body.store ?? null
    out.include = body.include ?? null
  }
  return out
}

function recordedHeaders(headers) {
  const kept = {}
  for (const [name, value] of Object.entries(headers)) {
    if (["host", "content-length", "connection", "accept-encoding"].includes(name)) continue
    if (name === "x-api-key" || name === "authorization") kept[name] = print(String(value).replace(/^Bearer /, ""))
    else if (name === "user-agent") kept[name] = String(value).replace(/\d+\.\d+\.\d+[^\s)]*/g, "<v>")
    else if (name.startsWith("x-stainless") || name.startsWith("anthropic") || name.startsWith("openai") || name === "content-type" || name === "accept" || name === "originator" || name.startsWith("x-app") || name.startsWith("x-codex") || name === "session_id" || name === "x-client-request-id")
      kept[name] = /session|request-id|conversation/i.test(name) ? "<id>" : String(value)
    else kept[name] = "<present>"
  }
  return kept
}

export async function provider(api, plan, log) {
  let mainCount = 0
  const server = createServer((req, res) => {
    let raw = ""
    req.on("data", (chunk) => (raw += chunk))
    req.on("end", () => {
      let body = null
      try { body = raw ? JSON.parse(raw) : null } catch {}
      const main = isMain(api, req.url, body ?? {})
      let status = 200
      if (main) {
        status = plan[Math.min(mainCount, plan.length - 1)]
        mainCount += 1
      }
      if (status === "cut") {
        log({ at: "provider", method: req.method, path: req.url.replace(/\?.*$/, ""), query: req.url.includes("?") ? req.url.replace(/^[^?]*\?/, "") : null, main, status: 200, cut: true, headers: recordedHeaders(req.headers), body: shape(api, req.url, body) })
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write(api === "anthropic" ? 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_cut","type":"message","role":"assistant","model":"m","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}\n\n' : 'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_cut"}}\n\n')
        setTimeout(() => res.destroy(), 50)
        return
      }
      log({ at: "provider", method: req.method, path: req.url.replace(/\?.*$/, ""), query: req.url.includes("?") ? req.url.replace(/^[^?]*\?/, "") : null, main, status, headers: recordedHeaders(req.headers), body: shape(api, req.url, body) })
      if (status !== 200) {
        res.writeHead(status, { "content-type": "application/json", "retry-after": "0", "request-id": "req_fixture" })
        res.end(JSON.stringify(errorBody(api, status)))
        return
      }
      if (api === "anthropic") {
        if (req.url.includes("count_tokens")) {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ input_tokens: 10 }))
          return
        }
        if (!req.url.startsWith("/v1/messages")) {
          res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify(errorBody(api, 404)))
          return
        }
        messages(res, body?.model ?? "claude-mock", main ? "main" : "side", [{ chunks: [main ? "Recorded reply." : "Recorded title"] }], body?.stream === true)
        return
      }
      if (req.url.endsWith("/models") || req.url.includes("/models?")) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ models: [] }))
        return
      }
      if (!req.url.endsWith("/responses")) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify(errorBody(api, 404)))
        return
      }
      responses(res, body?.model ?? "mock-model", String(mainCount), [{ chunks: ["Recorded reply."] }], body?.stream !== false)
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  return { port: server.address().port, close: () => { server.closeAllConnections(); server.close() } }
}

export function helperScript(dir, kind, log) {
  const path = join(dir, "helper.sh")
  const body = {
    fail: 'echo "helper broke" >&2\nexit 3',
    empty: "exit 0",
    fixed: 'echo "key-fixed"',
  }[kind] ?? 'n=$(wc -l < "$HELPER_LOG" 2>/dev/null || echo 0)\necho "key-$(echo $n)-$$"'
  writeFileSync(path, `#!/bin/sh\necho "$*" >> "$HELPER_LOG"\n${body}\n`)
  chmodSync(path, 0o755)
  writeFileSync(log, "")
  return path
}

function argvTap(dir, real, log) {
  const path = join(dir, "argv-tap.mjs")
  writeFileSync(
    path,
    `#!${process.execPath}
import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"
const secret = ${SECRET}
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("TAP_") && k !== "HELPER_LOG").map(([k, v]) => [k, secret.test(k) ? "<secret>" : k === "PATH" ? "<path>" : v]))
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), env }) + "\\n")
const child = spawn(${JSON.stringify(real)}, process.argv.slice(2), { stdio: "inherit" })
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => child.kill(s))
`,
  )
  chmodSync(path, 0o755)
  return path
}

async function drive(child, { meta, cwd, timeoutMs, turns }) {
  let next = 0
  const waiting = new Map()
  const updates = []
  const call = (method, params) =>
    new Promise((resolve) => {
      next += 1
      waiting.set(next, resolve)
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: next, method, params })}\n`)
    })
  createInterface({ input: child.stdout }).on("line", (line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.method === "session/update") {
      const u = message.params.update
      updates.push(u.sessionUpdate === "agent_message_chunk" ? { kind: "text", text: u.content?.text } : { kind: u.sessionUpdate })
      return
    }
    if (message.method === "session/request_permission") {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "cancelled" } } })}\n`)
      return
    }
    if (message.id !== undefined && waiting.has(message.id)) {
      waiting.get(message.id)(message)
      waiting.delete(message.id)
    }
  })
  const init = await call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const opened = await call("session/new", { cwd, mcpServers: [], ...(meta ? { _meta: meta } : {}) })
  if (!opened.result) return { initialize: Boolean(init.result), sessionNew: opened.error ?? null, updates }
  const results = []
  for (let turn = 0; turn < turns; turn += 1) {
    const prompt = call("session/prompt", { sessionId: opened.result.sessionId, prompt: [{ type: "text", text: "say hi" }] })
    const ended = await Promise.race([prompt, new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), timeoutMs))])
    results.push(ended.timeout ? "timeout" : ended.result ? { stopReason: ended.result.stopReason, usage: ended.result.usage ?? null } : { error: { code: ended.error.code, message: ended.error.message, data: ended.error.data ?? null } })
    if (ended.timeout) break
  }
  return {
    sessionNew: "ok",
    result: results.length === 1 ? results[0] : results,
    updates: updates.filter((u) => u.kind === "text" || u.kind === "usage_update").map((u) => (u.kind === "text" ? u.text : u.kind)),
  }
}

function clean(text, scratch) {
  return text
    .split(scratch).join("/work")
    .split(process.execPath).join("/usr/bin/node")
    .split(root).join("/mock-agents")
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:8080")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
}

export async function recordOne(agent, name, spec) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), `record-${agent}-`)))
  const home = join(scratch, "home")
  const cwd = join(scratch, "work")
  const native = join(scratch, "native")
  for (const d of [home, cwd, native]) mkdirSync(d, { recursive: true })
  const lines = []
  const zero = Date.now()
  const log = (line) => lines.push({ t: lines.length, ms: Math.round((Date.now() - zero) / 100) * 100, ...line })
  const api = agent === "claude" ? "anthropic" : "responses"
  const model = await provider(api, spec.main, log)
  const helperLog = join(scratch, "helper.log")
  const helper = helperScript(scratch, spec.helper, helperLog)
  const tapLog = join(scratch, "argv.jsonl")
  const base = `http://127.0.0.1:${model.port}`
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: join(scratch, "tmp"),
    NO_PROXY: "127.0.0.1,localhost",
    HTTPS_PROXY: "http://127.0.0.1:1",
    HTTP_PROXY: "http://127.0.0.1:1",
    HELPER_LOG: helperLog,
    NESSA_TOKEN_HELPER: helper,
  }
  mkdirSync(env.TMPDIR, { recursive: true })
  let adapter
  let meta = null
  if (agent === "claude") {
    adapter = claudeAdapter
    Object.assign(env, {
      CLAUDE_CODE_EXECUTABLE: argvTap(scratch, claudeBinary, tapLog),
      ANTHROPIC_BASE_URL: `${base}/anthropic`.replace("/anthropic", ""),
      CLAUDE_CONFIG_DIR: native,
      CLAUDE_CODE_API_KEY_HELPER_TTL_MS: "300000",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
    })
    if (spec.helper !== "none") meta = { claudeCode: { options: { settings: { apiKeyHelper: '"$NESSA_TOKEN_HELPER" anthropic' } } } }
  } else {
    adapter = codexAdapter
    Object.assign(env, { CODEX_HOME: native, CODEX_PATH: argvTap(scratch, codexBinary, tapLog) })
    const auth = spec.helper === "none" ? "" : `\n[model_providers.nessa.auth]\ncommand = ${JSON.stringify(helper)}\nargs = ["openai"]\nrefresh_interval_ms = 300000\n`
    writeFileSync(join(native, "config.toml"), `model_provider = "nessa"\nweb_search = "disabled"\n\n[model_providers.nessa]\nname = "nessa"\nbase_url = "${base}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n${auth}`)
  }
  const child = spawn(process.execPath, [adapter], { cwd, env, stdio: ["pipe", "pipe", "pipe"] })
  let stderr = ""
  child.stderr.on("data", (d) => (stderr += d))
  const started = Date.now()
  const outcome = await drive(child, { meta, cwd, timeoutMs: spec.timeoutMs ?? 60000, turns: spec.turns ?? 1 })
  const elapsedMs = Date.now() - started
  await new Promise((resolve) => setTimeout(resolve, 1500))
  child.stdin.end()
  await new Promise((resolve) => setTimeout(resolve, 300))
  child.kill("SIGKILL")
  model.close()
  const helperRuns = readFileSync(helperLog, "utf8").split("\n").filter(Boolean)
  const launches = existsSync(tapLog) ? readFileSync(tapLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
  const record = {
    agent,
    case: name,
    plan: spec.main,
    helper: spec.helper ?? "prints key-<n>",
    helperRuns: helperRuns.length,
    helperArgs: [...new Set(helperRuns)],
    launches,
    requests: lines,
    outcome,
    elapsedMs: Math.round(elapsedMs / 1000) * 1000,
    stderrTail: stderr.split("\n").filter(Boolean).slice(-5),
  }
  rmSync(scratch, { recursive: true, force: true })
  return clean(JSON.stringify(record, null, 2), scratch)
}

const invoked = process.argv[1] === fileURLToPath(import.meta.url)
const [agentArg, ...only] = invoked ? process.argv.slice(2) : ["none"]
const agents = agentArg === "none" ? [] : agentArg && agentArg !== "all" ? [agentArg] : ["claude", "codex"]
const outDir = process.env.RECORD_OUT
for (const agent of agents) {
  if (agent === "claude" && !existsSync(claudeBinary)) {
    console.error("claude binary missing:", claudeBinary)
    continue
  }
  for (const [name, spec] of Object.entries(CASES)) {
    if (only.length && !only.includes(name)) continue
    const text = await recordOne(agent, name, spec)
    const parsed = JSON.parse(text)
    console.log(agent, name, "requests", parsed.requests.length, "helperRuns", parsed.helperRuns, JSON.stringify(parsed.outcome.result).slice(0, 160))
    const dir = agent === "codex" && !outDir ? join(root, "recordings", "native", `codex-${codexVersion}`, "credentials") : (outDir ?? join(tmpdir(), "credential-recordings")) + "/" + agent
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${name}.json`), text + "\n")
  }
}
if (invoked) process.exit(0)
