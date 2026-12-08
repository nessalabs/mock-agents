import assert from "node:assert/strict"
import { type ChildProcess, spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { before, test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { type Json, type JsonObject, Peer, RpcError } from "../src/engine/jsonrpc.js"
import { CODEX_BACKGROUND_MODEL } from "../src/model/wire.js"
import { cli, folder, scenarioFile } from "./client.js"

const root = fileURLToPath(new URL("../..", import.meta.url))
const adapters = {
  codex: join(root, "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js"),
  claude: join(root, "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js"),
}
const recorder = (await import(pathToFileURL(join(root, "scripts", "record-native", "credentials.mjs")).href)) as {
  provider: (api: string, plan: readonly (number | string)[], log: (line: JsonObject) => void) => Promise<{ port: number; close: () => void }>
  helperScript: (dir: string, kind: string | undefined, log: string) => string
}

before(() => {
  const dir = join(root, "dist", "src", "cli")
  for (const name of readdirSync(dir)) if (name.endsWith(".js")) chmodSync(join(dir, name), 0o755)
})

type Agent = "claude" | "codex"
type Route = "direct" | "native"

const scenario = { turns: [{ steps: [{ do: "text", chunks: ["Scenario reply."] }, { do: "end" }] }] }

interface Played {
  readonly stop: string
  readonly said: string
  readonly requests: readonly JsonObject[]
  readonly helperRuns: number
  readonly calls: readonly JsonObject[]
}

function launchEnv(agent: Agent, dir: string, base: string, helper: string | null): { env: NodeJS.ProcessEnv; meta?: Json } {
  if (agent === "claude") {
    return {
      env: { ANTHROPIC_BASE_URL: base, CLAUDE_CONFIG_DIR: join(dir, "claude-home") },
      ...(helper ? { meta: { claudeCode: { options: { settings: { apiKeyHelper: `"${helper}" anthropic` } } } } } : {}),
    }
  }
  const home = join(dir, "codex-home")
  mkdirSync(home, { recursive: true })
  const auth = helper ? `\n[model_providers.nessa.auth]\ncommand = ${JSON.stringify(helper)}\nargs = ["openai"]\nrefresh_interval_ms = 300000\n` : ""
  writeFileSync(
    join(home, "config.toml"),
    `model = "gpt-6-custom"\nmodel_provider = "nessa"\nweb_search = "disabled"\n\n[model_providers.nessa]\nname = "nessa"\nbase_url = "${base}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n${auth}`,
  )
  return { env: { CODEX_HOME: home } }
}

function spawnRoute(agent: Agent, route: Route, env: NodeJS.ProcessEnv, played: Json): ChildProcess {
  const base = { PATH: process.env["PATH"] ?? "", MOCK_AGENTS_BACKOFF_SCALE: "0.001", ...env }
  const file = scenarioFile(played)
  const control = env["MOCK_AGENTS_CONTROL"] ?? ""
  if (route === "direct") return spawn(process.execPath, [cli(agent), "acp", "--scenario", file, "--control", control], { env: base, stdio: ["pipe", "pipe", "ignore"] })
  const variable = agent === "codex" ? "CODEX_PATH" : "CLAUDE_CODE_EXECUTABLE"
  return spawn(process.execPath, [adapters[agent]], { env: { ...base, MOCK_AGENTS_SCENARIO: file, [variable]: cli(agent) }, stdio: ["pipe", "pipe", "ignore"] })
}

async function until(done: () => boolean, what: string, deadlineMs = 30000): Promise<void> {
  const start = Date.now()
  while (!done()) {
    if (Date.now() - start > deadlineMs) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function play(agent: Agent, route: Route, plan: readonly number[], helperKind: string | null, played: Json = scenario as unknown as Json): Promise<Played> {
  const dir = folder(`model-turn-${agent}-${route}`)
  const requests: JsonObject[] = []
  const server = await recorder.provider(agent === "claude" ? "anthropic" : "responses", plan, (line) => requests.push(line))
  const helperLog = join(dir, "helper.log")
  const helper = helperKind === null ? null : recorder.helperScript(dir, helperKind === "default" ? undefined : helperKind, helperLog)
  const { env, meta } = launchEnv(agent, dir, `http://127.0.0.1:${server.port}`, helper)
  const control = join(dir, "control")
  mkdirSync(control)
  const child = spawnRoute(agent, route, { ...env, HOME: join(dir, "home"), HELPER_LOG: helperLog, MOCK_AGENTS_CONTROL: control }, played)
  if (!child.stdout || !child.stdin) throw new Error("no pipes")
  const peer = new Peer(child.stdout, child.stdin)
  let said = ""
  peer.onNotification("session/update", (params) => {
    const update = params["update"] as JsonObject
    const content = update["content"] as JsonObject | undefined
    if (update["sessionUpdate"] === "agent_message_chunk" && typeof content?.["text"] === "string") said += content["text"]
  })
  try {
    await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} }).result
    let stop: string
    try {
      const opened = (await peer.request("session/new", { cwd: dir, mcpServers: [], ...(meta ? { _meta: meta } : {}) }).result) as JsonObject
      const ended = (await peer.request("session/prompt", { sessionId: String(opened["sessionId"]), prompt: [{ type: "text", text: "say hi" }] }).result) as JsonObject
      stop = String(ended["stopReason"])
    } catch (caught) {
      if (!(caught instanceof RpcError)) throw caught
      stop = `error ${caught.code} ${caught.message}`
    }
    const callsFile = join(control, "calls.jsonl")
    const readCalls = (): JsonObject[] =>
      existsSync(callsFile) ? readFileSync(callsFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as JsonObject) : []
    if (helper !== null) await until(() => readCalls().some((line) => line["purpose"] === "background"), "the background call")
    const helperRuns = helper === null ? 0 : readFileSync(helperLog, "utf8").split("\n").filter(Boolean).length
    const calls = readCalls()
    return { stop, said, requests, helperRuns, calls }
  } finally {
    child.kill()
    server.close()
  }
}

const turnCalls = (played: Played): JsonObject[] =>
  played.requests.filter((line) => line["main"] === true && (line["body"] as JsonObject | null)?.["model"] !== CODEX_BACKGROUND_MODEL)
const keyOf = (line: JsonObject): string => {
  const headers = line["headers"] as Record<string, string>
  return String(headers["x-api-key"] ?? headers["authorization"] ?? "")
}

for (const agent of ["claude", "codex"] as const) {
  for (const route of ["direct", "native"] as const) {
    test(`${agent} ${route}: a launch with a credential helper opens the turn with a model call carrying the helper's key`, async () => {
      const played = await play(agent, route, [200], "default")
      assert.equal(played.stop, "end_turn")
      assert.equal(played.said, "Scenario reply.")
      const calls = turnCalls(played)
      assert.equal(calls.length, 1)
      assert.ok(played.helperRuns >= 1)
      assert.notEqual(keyOf(calls[0]!), "")
    })

    test(`${agent} ${route}: a 401 runs the helper again and the retried call carries the new key`, async () => {
      const played = await play(agent, route, [401, 200], "default")
      assert.equal(played.stop, "end_turn")
      const calls = turnCalls(played)
      assert.deepEqual(calls.map((line) => line["status"]), [401, 200])
      assert.notEqual(keyOf(calls[0]!), keyOf(calls[1]!))
    })

    test(`${agent} ${route}: a refused key fails the turn the way the real CLI does`, async () => {
      const played = await play(agent, route, [403], "default")
      const calls = turnCalls(played)
      assert.equal(calls.length, agent === "claude" ? 11 : 6)
      if (agent === "claude") {
        assert.match(played.stop, /^error -32603 Internal error: Failed to authenticate\. API Error: 403/)
        assert.match(played.said, /Failed to authenticate\. API Error: 403/)
      } else {
        assert.equal(played.stop, "end_turn")
        assert.match(played.said, /^unexpected status 403 Forbidden: /)
        assert.doesNotMatch(played.said, /Scenario reply/)
      }
    })

    test(`${agent} ${route}: with no credential in the launch and no login, nothing reaches the provider`, async () => {
      const played = await play(agent, route, [200], null)
      assert.match(played.stop, /^error /)
      assert.deepEqual(played.requests, [])
    })
  }
}

const isBackground = (line: JsonObject): boolean => {
  const body = line["body"] as JsonObject | null
  return body?.["model"] === CODEX_BACKGROUND_MODEL || (String(line["path"]).startsWith("/v1/messages") && line["main"] === false)
}

const mix = (played: Played): string[] => {
  const firstBackground = played.requests.findIndex(isBackground)
  return played.requests
    .filter((line, at) => !isBackground(line) || at === firstBackground)
    .map((line) => `${String(line["method"])} ${String(line["path"])} ${String((line["body"] as JsonObject | null)?.["model"] ?? "")} ${String(line["status"])}`)
}

for (const agent of ["claude", "codex"] as const) {
  test(`${agent}: under the real adapter the native mock sends the same requests and ends the same way as the ACP mock`, async () => {
    for (const plan of [[200], [401, 200], [403]]) {
      const [direct, native] = await Promise.all([play(agent, "direct", plan, "default"), play(agent, "native", plan, "default")])
      assert.deepEqual(mix(native), mix(direct), `plan ${plan.join(",")}`)
      const port = (text: string): string => text.replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>")
      assert.deepEqual([port(native.stop), port(native.said)], [port(direct.stop), port(direct.said)], `plan ${plan.join(",")}`)
    }
  })
}

const stepScenario = {
  turns: [
    {
      steps: [
        { do: "credential", save: "token" },
        { do: "model", calls: 2, save: "answers", text: "about ${prompt.text}", stream: true },
        { do: "text", chunks: ["${answers.1.text}"] },
        { do: "end" },
      ],
    },
  ],
} as unknown as Json

for (const agent of ["claude", "codex"] as const) {
  for (const route of ["direct", "native"] as const) {
    test(`${agent} ${route}: a model step calls the provider with the launch's credential and calls.jsonl names each call without the key`, async () => {
      const played = await play(agent, route, [200], "default", stepScenario)
      assert.equal(played.stop, "end_turn")
      const steps = played.calls.filter((line) => line["purpose"] === "step")
      assert.equal(steps.length, 2)
      for (const line of steps) {
        assert.equal(line["credential"], agent === "claude" ? "apiKeyHelper" : "authCommand")
        assert.equal(line["status"], 200)
        assert.match(String(line["key"]), /^[0-9a-f]+$/)
      }
      assert.ok(played.calls.some((line) => line["purpose"] === "turn"))
      const keys = played.requests.map(keyOf).filter((key) => key !== "")
      for (const line of played.calls) assert.ok(!JSON.stringify(line).includes("key-"), JSON.stringify(line))
      assert.ok(keys.length >= 3)
    })
  }
}

test("claude direct: the background call comes after the turn has ended, after its model steps", async () => {
  const played = await play("claude", "direct", [200], "default", stepScenario)
  assert.equal(played.stop, "end_turn")
  assert.deepEqual(
    played.calls.map((line) => line["purpose"]),
    ["turn", "step", "step", "background"],
  )
})
