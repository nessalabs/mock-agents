import assert from "node:assert/strict"
import { test } from "node:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { Json, JsonObject } from "../src/engine/jsonrpc.js"
import { createModelClient, type TurnOpening } from "../src/model/client.js"
import { CODEX_BACKGROUND_MODEL } from "../src/model/wire.js"
import { claudeArgvSettings, claudeLaunch, codexLaunch, modelLaunch, type ModelLaunch } from "../src/model/launch.js"

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const recorder = (await import(pathToFileURL(join(root, "scripts", "record-native", "credentials.mjs")).href)) as {
  CASES: Record<string, Spec>
  provider: (api: string, plan: readonly (number | string)[], log: (line: JsonObject) => void) => Promise<{ port: number; close: () => void }>
  helperScript: (dir: string, kind: string | undefined, log: string) => string
  recordOne: (agent: string, name: string, spec: Spec) => Promise<string>
}
const codexVersion = (JSON.parse(readFileSync(join(root, "node_modules/@openai/codex/package.json"), "utf8")) as { version: string }).version
const recorded = join(root, "recordings", "native", `codex-${codexVersion}`, "credentials")
const claudeBinary = join(root, "node_modules", "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`, "claude")

interface Spec {
  readonly main: readonly (number | string)[]
  readonly helper?: string
  readonly turns?: number
  readonly timeoutMs?: number
}

interface Request {
  readonly method: string
  readonly path: string
  readonly main: boolean
  readonly status: number
  readonly cut?: boolean
  readonly headers: Readonly<Record<string, string>>
  readonly body: JsonObject | null
}

interface Recording {
  readonly requests: readonly Request[]
  readonly outcome: { readonly result: Json; readonly updates?: readonly string[] }
}

function scratch(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "model-client-")))
}

function launchFor(agent: "claude" | "codex", dir: string, base: string, helper: string | null, env: NodeJS.ProcessEnv): ModelLaunch | null {
  if (agent === "claude") return claudeLaunch({ ...env, ANTHROPIC_BASE_URL: base }, helper ? { apiKeyHelper: `"${helper}" anthropic` } : {})
  const home = join(dir, "codex-home")
  mkdirSync(home, { recursive: true })
  const auth = helper ? `\n[model_providers.nessa.auth]\ncommand = ${JSON.stringify(helper)}\nargs = ["openai"]\nrefresh_interval_ms = 300000\n` : ""
  writeFileSync(
    join(home, "config.toml"),
    `model_provider = "nessa"\nweb_search = "disabled"\n\n[model_providers.nessa]\nname = "nessa"\nbase_url = "${base}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n${auth}`,
  )
  return codexLaunch({ ...env, CODEX_HOME: home })
}

function opening(result: TurnOpening): Json {
  if ("failure" in result) return { error: { code: result.failure.rpc?.code ?? null, message: result.failure.message, data: result.failure.rpc?.data ?? null } }
  if ("ended" in result) return { stopReason: "end_turn", usage: null }
  return { stopReason: "end_turn", usage: result.usage ?? null }
}

function said(result: TurnOpening): string[] {
  if ("failure" in result) return result.failure.said === undefined ? [] : [result.failure.said]
  if ("ended" in result) return [result.ended.text]
  return []
}

async function replay(agent: "claude" | "codex", spec: Spec, control?: string): Promise<Recording> {
  const dir = scratch()
  const requests: Request[] = []
  const api = agent === "claude" ? "anthropic" : "responses"
  const model = await recorder.provider(api, spec.main, (line) => requests.push(line as unknown as Request))
  const helperLog = join(dir, "helper.log")
  const helper = spec.helper === "none" ? null : recorder.helperScript(dir, spec.helper, helperLog)
  const env = { PATH: process.env["PATH"] ?? "", HELPER_LOG: helperLog, NESSA_TOKEN_HELPER: helper ?? "" }
  const launch = launchFor(agent, dir, `http://127.0.0.1:${model.port}`, helper, env)
  assert.ok(launch, "the launch carries a credential")
  const client = createModelClient(launch, { backoffScale: 0, ...(control ? { control } : {}) })
  const results: Json[] = []
  const updates: string[] = []
  try {
    for (let turn = 0; turn < (spec.turns ?? 1); turn += 1) {
      const result = await client.turn("say hi", new AbortController().signal)
      client.ended()
      await client.idle()
      results.push(opening(result))
      updates.push(...said(result))
    }
  } finally {
    model.close()
    rmSync(dir, { recursive: true, force: true })
  }
  return { requests, outcome: { result: results.length === 1 ? results[0]! : results, updates } }
}

function keyOf(request: Request): string | null {
  return request.headers["authorization"] ?? request.headers["x-api-key"] ?? null
}

const COMPARED_BODY = ["model", "stream", "store", "include", "reasoning", "maxTokens", "thinking", "metadata"] as const

function describe(request: Request, keys: Map<string, number>): string {
  const key = keyOf(request)
  if (key !== null && !keys.has(key)) keys.set(key, keys.size)
  const auth = ["x-api-key", "authorization"].filter((name) => Object.hasOwn(request.headers, name))
  const sameKey = auth.length < 2 || request.headers["x-api-key"] === request.headers["authorization"]
  const body = request.body ?? {}
  const fields = Object.fromEntries(COMPARED_BODY.filter((name) => Object.hasOwn(body, name)).map((name) => [name, body[name]]))
  const tools = typeof body["tools"] === "number" ? (body["tools"] > 0 ? "tools" : "no tools") : ""
  return `${request.method} ${request.path} ${request.cut ? "cut" : request.status} key:${key === null ? "none" : keys.get(key)} auth:${auth.join("+") || "none"}${sameKey ? "" : " (two keys)"} ${tools} ${JSON.stringify(fields)}`
}

function isBackground(request: Request): boolean {
  const body = request.body ?? {}
  return body["model"] === CODEX_BACKGROUND_MODEL || (Array.isArray(body["messages"]) && body["tools"] === 0)
}

interface Picture {
  readonly models: number
  readonly turn: readonly string[]
  readonly background: readonly string[]
}

function picture(record: Recording): Picture {
  const keys = new Map<string, number>()
  const described = record.requests.map((request) => ({ request, line: describe(request, keys) }))
  return {
    models: described.filter(({ request }) => request.path.endsWith("/models")).length,
    turn: described.filter(({ request }) => !request.path.endsWith("/models") && !isBackground(request)).map(({ line }) => line),
    background: described.filter(({ request }) => isBackground(request)).map(({ line }) => line),
  }
}

function assertSameMix(mock: Recording, real: Recording): void {
  const [ours, theirs] = [picture(mock), picture(real)]
  assert.deepEqual(ours.turn, theirs.turn, "the turn's requests")
  assert.equal(ours.models > 0, theirs.models > 0, "whether /models was listed")
  assert.ok(ours.models <= 2 && theirs.models <= 2, "/models is listed at most twice")
  assert.equal(ours.background.length > 0, theirs.background.length > 0, "whether there was a background call")
  assert.deepEqual(ours.background.slice(0, theirs.background.length), theirs.background, "the recorded background requests are a prefix of the mock's")
}

function outcome(record: Recording): Json {
  const clean = (value: Json): Json => JSON.parse(JSON.stringify(value).replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:8080")) as Json
  const updates = (record.outcome.updates ?? []).filter((update) => update !== "usage_update" && update !== "Recorded reply.")
  return clean({ result: record.outcome.result, said: updates })
}

const SKIPPED_IN_DIFFERENTIAL = new Set(["no-helper"])
const QUICK_CLAUDE = ["ok", "unauthorized-once", "throttled-once", "overloaded-once", "server-error-once", "three-turns", "helper-fails", "helper-empty", "cut-once"]
const LONG = process.env["MOCK_AGENTS_LONG"] === "1"
const REQUIRE_LIVE = process.env["MOCK_AGENTS_REQUIRE_LIVE"] === "1"

test("launch: Claude reads ANTHROPIC_BASE_URL with the session's apiKeyHelper, or the CLI's --settings", () => {
  const env = { ANTHROPIC_BASE_URL: "http://127.0.0.1:9/anthropic/", CLAUDE_CODE_API_KEY_HELPER_TTL_MS: "1000" }
  const params = { _meta: { claudeCode: { options: { settings: { apiKeyHelper: '"$NESSA_TOKEN_HELPER" anthropic' } } } } }
  const acp = modelLaunch("claude", { env, sessionParams: params })
  assert.deepEqual(
    acp && { base: acp.baseUrl, helper: acp.helper },
    { base: "http://127.0.0.1:9/anthropic", helper: { command: '"$NESSA_TOKEN_HELPER" anthropic', args: null, ttlMs: 1000 } },
  )
  const argv = ["--output-format", "stream-json", "--replay-user-messages", "", "--settings", '{"apiKeyHelper":"\\"$NESSA_TOKEN_HELPER\\" anthropic"}']
  assert.deepEqual(claudeArgvSettings(argv), { apiKeyHelper: '"$NESSA_TOKEN_HELPER" anthropic' })
  assert.equal(modelLaunch("claude", { env, argv })?.helper.command, '"$NESSA_TOKEN_HELPER" anthropic')
  assert.equal(modelLaunch("claude", { env, sessionParams: {} }), null, "no helper: no model endpoint")
  assert.throws(() => modelLaunch("claude", { env: {}, sessionParams: params }), /ANTHROPIC_BASE_URL/, "a helper with no base URL is refused, never sent to a real provider")
  assert.equal(modelLaunch("claude", { env: { ...env, ANTHROPIC_API_KEY: "leaked" }, sessionParams: {} }), null, "a key in the environment is not a credential")
})

test("launch: the Claude CLI runs its pinned model, then ANTHROPIC_MODEL, then settings.model, as Claude Code 2.1.257 does", () => {
  const env = { ANTHROPIC_BASE_URL: "http://127.0.0.1:9/anthropic" }
  const options = (extra: JsonObject) => ({ _meta: { claudeCode: { options: { ...extra, settings: { apiKeyHelper: "helper", model: "claude-unlisted-9" } } } } })
  assert.equal(modelLaunch("claude", { env: { ...env, ANTHROPIC_MODEL: "sonnet" }, sessionParams: options({ model: "claude-opus-5-5" }) })?.model, "claude-opus-5-5")
  assert.equal(modelLaunch("claude", { env: { ...env, ANTHROPIC_MODEL: "sonnet" }, sessionParams: options({}) })?.model, "sonnet")
  assert.equal(modelLaunch("claude", { env, sessionParams: options({}) })?.model, "claude-unlisted-9")
  const argv = ["--model", "claude-opus-5-5", "--settings", '{"apiKeyHelper":"helper","model":"claude-unlisted-9"}']
  assert.equal(modelLaunch("claude", { env: { ...env, ANTHROPIC_MODEL: "sonnet" }, argv })?.model, "claude-opus-5-5")
  assert.equal(modelLaunch("claude", { env, argv: ["--settings", '{"apiKeyHelper":"helper"}'] })?.model, "claude-opus-5")
  assert.equal(modelLaunch("claude", { env: { ...env, ANTHROPIC_MODEL: "sonnet" }, argv: ["--model", "default", "--settings", '{"apiKeyHelper":"helper"}'] })?.model, "claude-opus-5")
  assert.equal(modelLaunch("claude", { env: { ...env, ANTHROPIC_MODEL: "default" }, sessionParams: options({}) })?.model, "claude-opus-5")
})

test("launch: Codex reads its config.toml provider and auth command, and nothing else", () => {
  const dir = scratch()
  try {
    const helperless = launchFor("codex", dir, "http://127.0.0.1:9", null, { OPENAI_API_KEY: "leaked" })
    assert.equal(helperless, null, "no auth command: no model endpoint, even with a key in the environment")
    const launch = launchFor("codex", dir, "http://127.0.0.1:9", "/bin/helper", {})
    assert.deepEqual(launch && { base: launch.baseUrl, helper: launch.helper, api: launch.api }, {
      base: "http://127.0.0.1:9/v1",
      helper: { command: "/bin/helper", args: ["openai"], ttlMs: 300000 },
      api: "responses",
    })
    assert.equal(codexLaunch({ CODEX_HOME: join(dir, "missing") }), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("launch: a Codex provider with no auth command is no endpoint, whatever else its config says", () => {
  const home = scratch()
  writeFileSync(join(home, "config.toml"), 'model_provider = "corp"\n\n[model_providers.corp]\nname = "corp"\nbase_url = "http://127.0.0.1:9/v1"\nenv_key = "CORP_KEY"\nwire_api = "chat"\n')
  assert.equal(codexLaunch({ CODEX_HOME: home, CORP_KEY: "leaked" }), null)
  writeFileSync(join(home, "config.toml"), 'model_provider = "corp"\n\n[model_providers.corp]\nbase_url = "http://127.0.0.1:9/v1"\n\n[model_providers.corp.auth]\ncommand = "helper"\n')
  assert.equal(codexLaunch({ CODEX_HOME: home })?.api, "responses", "an absent wire_api is responses")
  writeFileSync(join(home, "config.toml"), 'model_provider = "corp"\n\n[model_providers.corp]\nbase_url = "http://127.0.0.1:9/v1"\nwire_api = "chat"\n\n[model_providers.corp.auth]\ncommand = "helper"\n')
  assert.throws(() => codexLaunch({ CODEX_HOME: home }), /wire_api/)
  const user = scratch()
  mkdirSync(join(user, ".codex"))
  writeFileSync(join(user, ".codex", "config.toml"), 'model_provider = "corp"\n\n[model_providers.corp]\nbase_url = "https://example.invalid/v1"\n\n[model_providers.corp.auth]\ncommand = "helper"\n')
  assert.equal(codexLaunch({ HOME: user }), null, "without CODEX_HOME the person's own ~/.codex is never read")
  rmSync(user, { recursive: true, force: true })
  rmSync(home, { recursive: true, force: true })
})

test("Codex recordings match the pinned Codex", () => {
  assert.ok(existsSync(recorded), `recordings for codex ${codexVersion} exist: re-record with node scripts/record-native/credentials.mjs codex`)
})

for (const name of Object.keys(recorder.CASES).filter((name) => !SKIPPED_IN_DIFFERENTIAL.has(name)))
  test(`differential (Codex ${name}): the mock's requests and final frames match the recording`, async () => {
    const file = join(recorded, `${name}.json`)
    assert.ok(existsSync(file), `missing recording ${name}`)
    const real = JSON.parse(readFileSync(file, "utf8")) as Recording
    const mock = await replay("codex", recorder.CASES[name]!)
    assertSameMix(mock, real)
    assert.deepEqual(outcome(mock), outcome(real))
  })

for (const name of Object.keys(recorder.CASES).filter((name) => !SKIPPED_IN_DIFFERENTIAL.has(name)))
  test(
    `differential (Claude ${name}, live): the mock's requests and final frames match Claude Code`,
    { skip: !existsSync(claudeBinary) && !REQUIRE_LIVE ? "the Agent SDK platform package is missing" : !LONG && !QUICK_CLAUDE.includes(name) ? "long ladder: set MOCK_AGENTS_LONG=1" : false },
    async () => {
      assert.ok(existsSync(claudeBinary), `the live run needs Claude Code at ${claudeBinary}`)
      const spec = recorder.CASES[name]!
      const real = JSON.parse(await recorder.recordOne("claude", name, spec)) as Recording
      const mock = await replay("claude", spec)
      assertSameMix(mock, real)
      assert.deepEqual(outcome(mock), outcome(real))
    },
  )

for (const name of Object.keys(recorder.CASES).filter((name) => !SKIPPED_IN_DIFFERENTIAL.has(name)))
  test(`differential (Codex ${name}, live): the mock matches the pinned Codex run now`, { skip: LONG ? false : "live Codex run: set MOCK_AGENTS_LONG=1" }, async () => {
    const spec = recorder.CASES[name]!
    const real = JSON.parse(await recorder.recordOne("codex", name, spec)) as Recording
    const mock = await replay("codex", spec)
    assertSameMix(mock, real)
    assert.deepEqual(outcome(mock), outcome(real))
  })

test("a negative control: a mock that does not refresh on 401 differs from the recording", async () => {
  const real = JSON.parse(readFileSync(join(recorded, "unauthorized-once.json"), "utf8")) as Recording
  const mock = await replay("codex", { main: [401, 200], helper: "fixed" })
  assert.throws(() => assertSameMix(mock, real), /the turn.s requests/)
})

test("calls.jsonl names every request, its credential kind and status, never the key", async () => {
  const control = scratch()
  try {
    await replay("claude", { main: [401, 200] }, control)
    const lines = readFileSync(join(control, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as JsonObject)
    assert.deepEqual(
      lines.map((line) => [line["seq"], line["path"], line["credential"], line["status"], line["purpose"]]),
      [
        [1, "/v1/messages?beta=true", "apiKeyHelper", 401, "turn"],
        [2, "/v1/messages?beta=true", "apiKeyHelper", 200, "turn"],
        [3, "/v1/messages?beta=true", "apiKeyHelper", 200, "background"],
      ],
    )
    assert.ok(lines.every((line) => line["process"] === process.pid), "each line names the process that wrote it")
    assert.notEqual(lines[0]!["key"], lines[1]!["key"], "the retry after a 401 used a new key")
    assert.ok(!readFileSync(join(control, "calls.jsonl"), "utf8").includes("key-"), "no key is written")
  } finally {
    rmSync(control, { recursive: true, force: true })
  }
})

test("a cancelled call sends nothing more and settles cancelled", async () => {
  const dir = scratch()
  const requests: Request[] = []
  const model = await recorder.provider("anthropic", [429], (line) => requests.push(line as unknown as Request))
  try {
    const helper = recorder.helperScript(dir, undefined, join(dir, "helper.log"))
    const launch = launchFor("claude", dir, `http://127.0.0.1:${model.port}`, helper, { PATH: process.env["PATH"] ?? "", HELPER_LOG: join(dir, "helper.log") })!
    const stop = new AbortController()
    const client = createModelClient(launch, {
      backoffScale: 1,
      sleep: (_ms, signal) =>
        new Promise((_, reject) => {
          stop.abort()
          if (signal.aborted) reject(new Error("cancelled"))
          else signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true })
        }),
    })
    await assert.rejects(client.turn("say hi", stop.signal))
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(requests.length, 1, "no request after the cancel")
  } finally {
    model.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("parallel calls share one helper run, and a model step's retries bound 429 retries", async () => {
  const dir = scratch()
  const requests: Request[] = []
  const model = await recorder.provider("anthropic", [429, 429, 429, 429, 200], (line) => requests.push(line as unknown as Request))
  try {
    const log = join(dir, "helper.log")
    const helper = recorder.helperScript(dir, undefined, log)
    const launch = launchFor("claude", dir, `http://127.0.0.1:${model.port}`, helper, { PATH: process.env["PATH"] ?? "", HELPER_LOG: log })!
    const client = createModelClient(launch, { backoffScale: 0 })
    const request = { text: "hi", tools: ["web_search"], stream: true, retries: 0 }
    const results = await Promise.all([1, 2, 3].map(() => client.call(request, new AbortController().signal)))
    assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 1, "one helper run for three calls")
    assert.deepEqual(results.map((result) => result.status).sort(), [429, 429, 429], "retries 0: a 429 is final")
    const retried = await client.call({ ...request, retries: 2 }, new AbortController().signal)
    assert.equal(retried.status, 200)
    assert.deepEqual((retried["attempts"] as JsonObject[]).map((attempt) => attempt["status"]), [429, 200])
  } finally {
    model.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("recordings folder holds one file per recorded case", () => {
  const names = readdirSync(recorded).map((file) => file.replace(/\.json$/, "")).sort()
  assert.deepEqual(names, Object.keys(recorder.CASES).sort())
})

test("threads sharing one process list /models once, even when a thread waiting on the listing is cancelled", async () => {
  const gets: string[] = []
  let release: () => void = () => undefined
  const held = new Promise<void>((resolve) => (release = resolve))
  const fake = (async (url: string | URL | Request) => {
    const path = String(url)
    if (path.includes("/models")) {
      gets.push(path)
      await held
      return new Response(JSON.stringify({ models: [] }), { status: 200 })
    }
    const events = [
      { type: "response.created", response: { id: "r" } },
      { type: "response.completed", response: { id: "r", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200 })
  }) as typeof fetch
  const launch: ModelLaunch = { agent: "codex", api: "responses", baseUrl: "http://127.0.0.1:9/v1", helper: { command: "h", args: [], ttlMs: 1000 }, model: "m", env: {} }
  const listing = { listing: null }
  const options = { fetch: fake, backoffScale: 0, runHelper: () => Promise.resolve("k"), surface: "native" as const, listing }
  const [a, b, c] = [createModelClient(launch, options), createModelClient(launch, options), createModelClient(launch, options)]
  const first = a.turn("x", new AbortController().signal)
  const stop = new AbortController()
  const second = b.turn("x", stop.signal)
  await new Promise((resolve) => setTimeout(resolve, 20))
  stop.abort()
  await assert.rejects(second)
  release()
  await first
  await c.turn("x", new AbortController().signal)
  assert.equal(gets.length, 2)
})
