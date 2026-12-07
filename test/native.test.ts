import assert from "node:assert/strict"
import { type ChildProcess, spawn } from "node:child_process"
import { Ajv, type ValidateFunction } from "ajv"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { type Json, type JsonObject, Peer, RpcError } from "../src/engine/jsonrpc.js"
import { cli, command, fixture, folder, scenarioFile } from "./client.js"

const root = fileURLToPath(new URL("../..", import.meta.url))
const codexAcp = join(root, "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js")
const tapScript = join(root, "scripts", "record-native", "tap.mjs")
const schemaDir = folder("codex-schema")

before(() => {
  const dir = join(root, "dist", "src", "cli")
  for (const name of readdirSync(dir)) if (name.endsWith(".js")) chmodSync(join(dir, name), 0o755)
  chmodSync(tapScript, 0o755)
  const generated = spawnSync(join(root, "node_modules", ".bin", "codex"), ["app-server", "generate-json-schema", "--out", schemaDir], {
    encoding: "utf8",
  })
  assert.equal(generated.status, 0, generated.stderr)
})

type Route = "direct" | "native"
type Decision = "allow" | "deny"

interface Prompt {
  readonly text: string
  readonly decision?: Decision
  readonly cancelAfter?: string
}

interface Outcome {
  readonly message: string
  readonly thought: string
  readonly tools: string[]
  readonly stop: string
}

function signedInHome(): NodeJS.ProcessEnv {
  const home = folder("codex-home")
  const env = { CODEX_HOME: home, HOME: folder("home") }
  const result = command("codex", ["login"], env)
  assert.equal(result.code, 0, result.stderr)
  return env
}

function launch(route: Route, scenario: string, env: NodeJS.ProcessEnv, tap?: string): ChildProcess {
  const base = { PATH: process.env["PATH"] ?? "", ...env }
  if (route === "direct") {
    return spawn(process.execPath, [cli("codex"), "acp", "--scenario", scenario], {
      env: base,
      stdio: ["pipe", "pipe", "ignore"],
    })
  }
  return spawn(process.execPath, [codexAcp], {
    env: {
      ...base,
      MOCK_AGENTS_SCENARIO: scenario,
      ...(tap ? { CODEX_PATH: tapScript, TAP_REAL: cli("codex"), TAP_LOG: tap } : { CODEX_PATH: cli("codex") }),
    },
    stdio: ["pipe", "pipe", "ignore"],
  })
}

function textOf(update: JsonObject): string {
  const content = update["content"] as JsonObject | undefined
  return content && typeof content["text"] === "string" ? content["text"] : ""
}

function failureOf(error: unknown): string {
  if (!(error instanceof RpcError)) throw error
  return `error ${error.code} ${error.message} ${JSON.stringify(error.data ?? null)}`
}

async function play(
  route: Route,
  scenario: Json,
  prompts: Prompt[],
  cwd = folder("cwd"),
  mcpServers: Json[] = [],
  tap?: string,
): Promise<Outcome[]> {
  const child = launch(route, scenarioFile(scenario), signedInHome(), tap)
  if (!child.stdout || !child.stdin) throw new Error("no pipes")
  const peer = new Peer(child.stdout, child.stdin)
  const outcomes: Outcome[] = []
  let current = { message: "", thought: "", tools: new Map<string, string>() }
  let decision: Decision = "allow"
  let cancelAfter: string | undefined
  let sessionId = ""
  peer.onNotification("session/update", (params) => {
    const update = params["update"] as JsonObject
    const kind = String(update["sessionUpdate"])
    if (kind === "agent_message_chunk") current.message += textOf(update)
    if (kind === "agent_thought_chunk") current.thought += textOf(update)
    if (kind === "tool_call" || kind === "tool_call_update") {
      const id = String(update["toolCallId"])
      const status = typeof update["status"] === "string" ? update["status"] : (current.tools.get(id) ?? "pending")
      current.tools.set(id, status)
    }
    if (cancelAfter !== undefined && current.message.includes(cancelAfter)) {
      cancelAfter = undefined
      peer.notify("session/cancel", { sessionId })
    }
  })
  peer.handle("session/request_permission", (params) => {
    const options = params["options"] as JsonObject[]
    const wanted = decision === "allow" ? "allow" : "reject"
    const option = options.find((candidate) => String(candidate["kind"]).startsWith(wanted)) ?? options[0]
    return { outcome: { outcome: "selected", optionId: option?.["optionId"] ?? "" } }
  })
  try {
    await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} }).result
    const opened = (await peer.request("session/new", { cwd, mcpServers }).result) as JsonObject
    sessionId = String(opened["sessionId"])
    for (const prompt of prompts) {
      current = { message: "", thought: "", tools: new Map() }
      decision = prompt.decision ?? "allow"
      cancelAfter = prompt.cancelAfter
      let stop: string
      try {
        const result = (await peer.request("session/prompt", {
          sessionId,
          prompt: [{ type: "text", text: prompt.text }],
        }).result) as JsonObject
        stop = String(result["stopReason"])
      } catch (error) {
        stop = failureOf(error)
      }
      outcomes.push({ message: current.message, thought: current.thought, tools: [...current.tools.values()], stop })
    }
  } finally {
    child.kill()
  }
  return outcomes
}

async function bothRoutes(scenario: Json, prompts: Prompt[], mcpServers: Json[] = []): Promise<[Outcome[], Outcome[]]> {
  return Promise.all([play("direct", scenario, prompts, folder("cwd"), mcpServers), play("native", scenario, prompts, folder("cwd"), mcpServers)])
}

const tour = (await import("node:fs")).readFileSync(join(root, "fixtures", "tour.json"), "utf8")

test("the tour plays the same under real codex-acp as the mock ACP agent", async () => {
  const prompts: Prompt[] = [
    { text: "plan" },
    { text: "edit", decision: "allow" },
    { text: "edit", decision: "deny" },
    { text: "wait", cancelAfter: "Working..." },
    { text: "hello" },
    { text: "limit" },
  ]
  const [direct, native] = await bothRoutes(JSON.parse(tour) as Json, prompts)
  assert.deepEqual(native, direct)
  assert.equal(direct[0]?.thought, "Looking at the folder first.")
  assert.equal(direct[1]?.message, "Saved.")
  assert.equal(direct[2]?.message, "Left it alone.")
  assert.equal(direct[3]?.stop, "cancelled")
  assert.equal(direct[4]?.message, "Mock reply.")
})

test("an expired login fails the turn the same way on both routes", async () => {
  const [direct, native] = await bothRoutes(JSON.parse(tour) as Json, [{ text: "expire" }])
  assert.deepEqual(native, direct)
  assert.match(direct[0]?.stop ?? "", /^error /)
})

test("a tool step calls the MCP server on both routes", async () => {
  const scenario = {
    turns: [
      {
        steps: [
          { do: "tool", title: "Echo", call: { server: "echo", tool: "say", arguments: { word: "hi" } } },
          { do: "text", chunks: ["Echoed."] },
          { do: "end" },
        ],
      },
    ],
  }
  const servers = [{ name: "echo", command: process.execPath, args: [fixture("echo-mcp.mjs")], env: [] }]
  const [direct, native] = await bothRoutes(scenario, [{ text: "go" }], servers)
  assert.deepEqual(native, direct)
  assert.deepEqual(direct[0]?.tools, ["completed"])
})

test("the comparison notices when the two routes play different scenarios", async () => {
  const changed = JSON.parse(tour.replace("Saved.", "Kept.")) as Json
  const [direct, native] = await Promise.all([
    play("direct", JSON.parse(tour) as Json, [{ text: "edit" }]),
    play("native", changed, [{ text: "edit" }]),
  ])
  assert.notDeepEqual(native, direct)
})

interface Tapped {
  readonly dir: "in" | "out"
  readonly line: string
}

function schema(name: string): ValidateFunction {
  const file = [join(schemaDir, `${name}.json`), join(schemaDir, "v2", `${name}.json`), join(schemaDir, "v1", `${name}.json`)].find(existsSync)
  if (!file) throw new Error(`no schema named ${name}`)
  return new Ajv({ strict: false, allErrors: true, validateFormats: false }).compile(JSON.parse(readFileSync(file, "utf8")) as object)
}

function requestSchemas(): Map<string, string> {
  const requests = JSON.parse(readFileSync(join(schemaDir, "ClientRequest.json"), "utf8")) as { oneOf: JsonObject[] }
  const names = new Map<string, string>()
  for (const variant of requests.oneOf) {
    const properties = variant["properties"] as JsonObject
    const method = ((properties["method"] as JsonObject)["enum"] as string[])[0] ?? ""
    const params = String((properties["params"] as JsonObject | undefined)?.["$ref"] ?? "").split("/").pop() ?? ""
    names.set(method, params.replace(/Params$/, "Response"))
  }
  return names
}

function invalidFrames(tapped: Tapped[]): string[] {
  const notification = schema("ServerNotification")
  const serverRequest = schema("ServerRequest")
  const responses = requestSchemas()
  const asked = new Map<Json, string>()
  const problems: string[] = []
  for (const entry of tapped) {
    const frame = JSON.parse(entry.line) as JsonObject
    if (entry.dir === "in") {
      if (typeof frame["method"] === "string" && frame["id"] !== undefined) asked.set(frame["id"], frame["method"])
      continue
    }
    let check: ValidateFunction
    let target: Json | undefined = frame
    if (typeof frame["method"] === "string") {
      check = frame["id"] === undefined ? notification : serverRequest
    } else if ("result" in frame) {
      const method = asked.get(frame["id"] ?? null) ?? ""
      const name = responses.get(method)
      if (!name) {
        problems.push(`no response schema for ${method}`)
        continue
      }
      check = schema(name)
      target = frame["result"]
    } else {
      continue
    }
    if (!check(target)) problems.push(`${String(frame["method"] ?? asked.get(frame["id"] ?? null))}: ${JSON.stringify(check.errors?.slice(0, 2))}`)
  }
  return problems
}

function tapped(log: string): Tapped[] {
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Tapped)
}

test("every frame mock-codex app-server sends fits the schema the real codex generates", async () => {
  const log = join(folder("tap"), "tap.jsonl")
  const servers = [{ name: "echo", command: process.execPath, args: [fixture("echo-mcp.mjs")], env: [] }]
  const scenario = JSON.parse(tour) as JsonObject
  const turns = [
    {
      when: "echo",
      steps: [
        { do: "tool", title: "Echo", call: { server: "echo", tool: "say", arguments: { word: "hi" } } },
        { do: "end" },
      ],
    },
    ...(scenario["turns"] as Json[]),
  ]
  await play(
    "native",
    { turns },
    [
      { text: "echo" },
      { text: "plan" },
      { text: "edit", decision: "allow" },
      { text: "edit", decision: "deny" },
      { text: "wait", cancelAfter: "Working..." },
      { text: "limit" },
      { text: "expire" },
    ],
    folder("cwd"),
    servers,
    log,
  )
  const frames = tapped(log)
  assert.ok(frames.filter((frame) => frame.dir === "out").length > 50)
  assert.deepEqual(invalidFrames(frames), [])
})

test("the schema check rejects a frame the real codex would never send", () => {
  const item = { type: "commandExecution", id: "x", command: "ls", cwd: "/", status: "pending", commandActions: [] }
  const frames: Tapped[] = [
    { dir: "out", line: JSON.stringify({ method: "item/completed", params: { item, threadId: "t", turnId: "u", completedAtMs: 0 } }) },
  ]
  assert.equal(invalidFrames(frames).length, 1)
})
