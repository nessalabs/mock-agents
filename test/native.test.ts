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
const claudeAcp = join(root, "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "index.js")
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

type Agent = "codex" | "claude"
type Route = "direct" | "native"
type Decision = "allow" | "deny"

interface Prompt {
  readonly text: string
  readonly queue?: string
  readonly close?: true
  readonly decision?: Decision
  readonly cancelAfter?: string
}

interface Played {
  readonly auth: Json[]
  readonly outcomes: Outcome[]
}

interface Tool {
  status: string
  kind: string
  diffs: string[]
}

interface Outcome {
  readonly message: string
  readonly thought: string
  readonly tools: Tool[]
  readonly stop: string
}

function signedInHome(agent: Agent): NodeJS.ProcessEnv {
  const home = folder(`${agent}-home`)
  const env = { [agent === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR"]: home, HOME: folder("home") }
  const result = command(agent, agent === "codex" ? ["login"] : ["auth", "login"], env)
  assert.equal(result.code, 0, result.stderr)
  return env
}

function launch(agent: Agent, route: Route, scenario: string, env: NodeJS.ProcessEnv, tap?: string): ChildProcess {
  const base = { PATH: process.env["PATH"] ?? "", ...env }
  if (route === "direct") {
    return spawn(process.execPath, [cli(agent), "acp", "--scenario", scenario], {
      env: base,
      stdio: ["pipe", "pipe", "ignore"],
    })
  }
  const variable = agent === "codex" ? "CODEX_PATH" : "CLAUDE_CODE_EXECUTABLE"
  return spawn(process.execPath, [agent === "codex" ? codexAcp : claudeAcp], {
    env: {
      ...base,
      MOCK_AGENTS_SCENARIO: scenario,
      ...(tap ? { [variable]: tapScript, TAP_REAL: cli(agent), TAP_LOG: tap } : { [variable]: cli(agent) }),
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
  agent: Agent,
  route: Route,
  scenario: Json,
  prompts: Prompt[],
  cwd = folder("cwd"),
  mcpServers: Json[] = [],
  tap?: string,
  real?: { readonly executable: string; readonly env: NodeJS.ProcessEnv },
): Promise<Played> {
  const child = real
    ? spawn(process.execPath, [agent === "codex" ? codexAcp : claudeAcp], {
        env: { PATH: process.env["PATH"] ?? "", HOME: folder("home"), CLAUDE_CONFIG_DIR: folder("claude-home"), CLAUDE_CODE_EXECUTABLE: real.executable, ...real.env },
        stdio: ["pipe", "pipe", "ignore"],
      })
    : launch(agent, route, scenarioFile(scenario), signedInHome(agent), tap)
  if (!child.stdout || !child.stdin) throw new Error("no pipes")
  const peer = new Peer(child.stdout, child.stdin)
  const outcomes: Outcome[] = []
  const auth: Json[] = []
  peer.onNotification("_auth/status_update", (params) => {
    const status = params["authStatus"] ?? null
    if (JSON.stringify(auth.at(-1)) !== JSON.stringify(status)) auth.push(status)
  })
  let current = { message: "", thought: "", tools: new Map<string, Tool>() }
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
      const tool = current.tools.get(id) ?? { status: "pending", kind: "", diffs: [] }
      if (typeof update["status"] === "string") tool.status = update["status"]
      if (typeof update["kind"] === "string") tool.kind = update["kind"]
      if (Array.isArray(update["content"])) {
        const diffs = update["content"]
          .map((item) => item as JsonObject)
          .filter((item) => item["type"] === "diff")
          .map((item) => {
            const trim = (text: Json | undefined): string => (typeof text === "string" ? text.replace(/\n$/, "") : "null")
            return `${String(item["path"]).split("/").pop()}: ${trim(item["oldText"])} -> ${trim(item["newText"])}`
          })
        if (diffs.length > 0) tool.diffs = diffs
      }
      current.tools.set(id, tool)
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
      current = { message: "", thought: "", tools: new Map<string, Tool>() }
      decision = prompt.decision ?? "allow"
      cancelAfter = prompt.cancelAfter
      const ask = (text: string): Promise<string> =>
        peer
          .request("session/prompt", { sessionId, prompt: [{ type: "text", text }] })
          .result.then((result) => String((result as JsonObject)["stopReason"]), failureOf)
      if (prompt.close) {
        await peer.request("session/close", { sessionId }).result
        continue
      }
      const first = ask(prompt.text)
      const queued = prompt.queue === undefined ? undefined : ask(prompt.queue)
      const stop = queued === undefined ? await first : `${await first}, then ${await queued}`
      outcomes.push({ message: current.message, thought: current.thought, tools: [...current.tools.values()], stop })
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  } finally {
    child.kill()
  }
  return { auth, outcomes }
}

async function bothRoutes(agent: Agent, scenario: Json, prompts: Prompt[], mcpServers: Json[] = []): Promise<[Played, Played]> {
  return Promise.all([
    play(agent, "direct", scenario, prompts, folder("cwd"), mcpServers),
    play(agent, "native", scenario, prompts, folder("cwd"), mcpServers),
  ])
}

const tour = (await import("node:fs")).readFileSync(join(root, "fixtures", "tour.json"), "utf8")

for (const agent of ["codex", "claude"] as const) {
  test(`${agent}: the tour plays the same under the real adapter as the mock ACP agent`, async () => {
    const prompts: Prompt[] = [
      { text: "plan" },
      { text: "edit", decision: "allow" },
      { text: "edit", decision: "deny" },
      { text: "wait", cancelAfter: "Working..." },
      { text: "hello" },
      { text: "limit" },
    ]
    const [direct, native] = await bothRoutes(agent, JSON.parse(tour) as Json, prompts)
    assert.deepEqual(native, direct)
    assert.equal(direct.outcomes[0]?.thought, "Looking at the folder first.")
    assert.equal(direct.outcomes[1]?.message, "Saved.")
    assert.equal(direct.outcomes[2]?.message, agent === "codex" ? "" : "Left it alone.")
    if (agent === "codex") assert.equal(direct.outcomes[2]?.stop, "cancelled")
    assert.equal(direct.outcomes[3]?.stop, "cancelled")
    assert.equal(direct.outcomes[4]?.message, "Mock reply.")
    if (agent === "claude") assert.deepEqual(direct.auth.at(-1), { kind: "account", label: "Claude Max", account: { plan: "max", email: "mock@example.com" } })
  })

  test(`${agent}: an expired login fails the turn the same way on both routes`, async () => {
    const [direct, native] = await bothRoutes(agent, JSON.parse(tour) as Json, [{ text: "expire" }])
    assert.deepEqual(native, direct)
    assert.match(direct.outcomes[0]?.stop ?? "", /^error /)
  })

  test(`${agent}: a tool step calls the MCP server on both routes`, async () => {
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
    const [direct, native] = await bothRoutes(agent, scenario, [{ text: "go" }], servers)
    assert.deepEqual(native, direct)
    assert.deepEqual(direct.outcomes[0]?.tools, [{ status: "completed", kind: agent === "codex" ? "execute" : "other", diffs: [] }])
  })

  test(`${agent}: creating and then changing a file shows the same diffs`, async () => {
    const scenario = {
      turns: [
        {
          steps: [
            { do: "edit", path: "NOTES.md", newText: "# Notes\n" },
            { do: "edit", path: "NOTES.md", newText: "# Notes\nmore\n" },
            { do: "end" },
          ],
        },
      ],
    }
    const [direct, native] = await bothRoutes(agent, scenario, [{ text: "go" }])
    assert.deepEqual(native, direct)
    assert.deepEqual(
      direct.outcomes[0]?.tools.map((tool) => tool.diffs),
      [["NOTES.md: null -> # Notes"], ["NOTES.md: # Notes -> # Notes\nmore"]],
    )
  })

  test(`${agent}: a prompt sent while a turn runs, then a cancel, ends the same way`, { skip: agent === "codex" && "codex-acp leaves the first prompt open; see docs/native-clis.md" }, async () => {
    const [direct, native] = await bothRoutes(agent, JSON.parse(tour) as Json, [{ text: "wait", queue: "plan", cancelAfter: "Working..." }, { text: "hello" }])
    assert.deepEqual(
      native.outcomes.map((outcome) => outcome.stop),
      direct.outcomes.map((outcome) => outcome.stop),
    )
    assert.equal(direct.outcomes[0]?.stop, "cancelled, then cancelled")
  })

  test(`${agent}: a closed session takes no more prompts on either route`, async () => {
    const [direct, native] = await bothRoutes(agent, JSON.parse(tour) as Json, [{ text: "hello" }, { text: "", close: true }, { text: "hello" }])
    assert.equal(direct.outcomes.length, 2)
    assert.match(direct.outcomes[1]?.stop ?? "", /^error /)
    assert.match(native.outcomes[1]?.stop ?? "", /^error /)
  })

  test(`${agent}: the comparison notices a different edit or tool outcome`, async () => {
    const edit = (newText: string, server: string): Json => ({
      turns: [
        {
          steps: [
            { do: "edit", path: "NOTES.md", newText },
            { do: "tool", title: "Look", call: { server, tool: "say", arguments: { word: "hi" } } },
            { do: "end" },
          ],
        },
      ],
    })
    const servers = [{ name: "echo", command: process.execPath, args: [fixture("echo-mcp.mjs")], env: [] }]
    const base = await play(agent, "native", edit("a\n", "echo"), [{ text: "go" }], folder("cwd"), servers)
    const otherText = await play(agent, "native", edit("b\n", "echo"), [{ text: "go" }], folder("cwd"), servers)
    const failedTool = await play(agent, "native", edit("a\n", "missing"), [{ text: "go" }], folder("cwd"), servers)
    assert.notDeepEqual(otherText.outcomes, base.outcomes)
    assert.notDeepEqual(failedTool.outcomes, base.outcomes)
  })

  test(`${agent}: the comparison notices when the two routes play different scenarios`, async () => {
    const changed = JSON.parse(tour.replace("Saved.", "Kept.")) as Json
    const [direct, native] = await Promise.all([
      play(agent, "direct", JSON.parse(tour) as Json, [{ text: "edit" }]),
      play(agent, "native", changed, [{ text: "edit" }]),
    ])
    assert.notDeepEqual(native, direct)
  })
}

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
    "codex",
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

const realClaude = join(root, "node_modules", "@anthropic-ai", `claude-agent-sdk-${process.platform}-${process.arch}`, "claude")

interface FakeModel {
  readonly port: number
  close(): void
}

type Reply = { readonly blocks: Array<{ readonly text: string } | { readonly tool: string; readonly input: Json }> }

test("mock-claude and the real Claude Code look the same to claude-agent-acp", { skip: !existsSync(realClaude) }, async () => {
  const fake = (await import(join(root, "scripts", "record-native", "fake-messages.mjs"))) as {
    fakeMessages(pick: (request: unknown, turn: number) => Reply): Promise<FakeModel>
  }
  const replies: Reply[] = [
    { blocks: [{ text: "Hello there." }] },
    { blocks: [{ tool: "Bash", input: { command: "echo hi", description: "Say hi" } }] },
    { blocks: [{ text: "Ran it." }] },
    { blocks: [{ tool: "mcp__echo__say", input: { word: "hi" } }] },
    { blocks: [{ text: "Echoed." }] },
  ]
  const model = await fake.fakeMessages((_, turn) => replies[Math.min(turn - 1, replies.length - 1)] ?? { blocks: [] })
  const scenario = {
    turns: [
      { when: "hello", steps: [{ do: "text", chunks: ["Hello there."] }, { do: "end" }] },
      { when: "run", steps: [{ do: "run", script: "echo hi", title: "Say hi" }, { do: "text", chunks: ["Ran it."] }, { do: "end" }] },
      {
        when: "echo",
        steps: [{ do: "tool", title: "Echo", call: { server: "echo", tool: "say", arguments: { word: "hi" } } }, { do: "text", chunks: ["Echoed."] }, { do: "end" }],
      },
    ],
  }
  const prompts: Prompt[] = [{ text: "hello" }, { text: "run" }, { text: "echo" }]
  const servers = [{ name: "echo", command: process.execPath, args: [fixture("echo-mcp.mjs")], env: [] }]
  try {
    const [real, mock] = await Promise.all([
      play("claude", "native", scenario, prompts, folder("cwd"), servers, undefined, {
        executable: realClaude,
        env: { ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`, ANTHROPIC_API_KEY: "test", DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      }),
      play("claude", "native", scenario, prompts, folder("cwd"), servers),
    ])
    assert.deepEqual(mock.outcomes, real.outcomes)
    assert.equal(real.outcomes[2]?.message, "Echoed.")
  } finally {
    model.close()
  }
})

test("mock-claude's interrupt receipt names the queued prompt that will still run", async () => {
  const env = signedInHome("claude")
  const child = spawn(process.execPath, [cli("claude"), "--output-format", "stream-json", "--input-format", "stream-json", "--session-id=s1"], {
    env: { PATH: process.env["PATH"] ?? "", ...env, MOCK_AGENTS_SCENARIO: join(root, "fixtures", "tour.json") },
    cwd: folder("cwd"),
    stdio: ["pipe", "pipe", "ignore"],
  })
  const frames: JsonObject[] = []
  const { createInterface } = await import("node:readline")
  if (!child.stdout || !child.stdin) throw new Error("no pipes")
  createInterface({ input: child.stdout }).on("line", (line) => frames.push(JSON.parse(line) as JsonObject))
  const send = (frame: Json): void => void child.stdin?.write(`${JSON.stringify(frame)}\n`)
  const until = async (seen: () => boolean): Promise<void> => {
    const deadline = Date.now() + 5000
    while (!seen()) {
      if (Date.now() > deadline) throw new Error(`timed out; saw ${JSON.stringify(frames.map((frame) => frame["type"]))}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  const user = (uuid: string, text: string): Json => ({ type: "user", uuid, session_id: "s1", parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text }] } })
  try {
    send({ type: "control_request", request_id: "init", request: { subtype: "initialize", hooks: {} } })
    send(user("first", "wait"))
    send(user("second", "hello"))
    await until(() => frames.some((frame) => JSON.stringify(frame).includes("Working...")))
    send({ type: "control_request", request_id: "stop", request: { subtype: "interrupt" } })
    await until(() => frames.some((frame) => frame["type"] === "command_lifecycle" && frame["command_uuid"] === "second" && frame["state"] === "completed"))
    const receipt = frames.find((frame) => JSON.stringify(frame).includes('"request_id":"stop"')) as JsonObject
    assert.deepEqual((receipt["response"] as JsonObject)["response"], { still_queued: ["second"] })
    const fates = frames.filter((frame) => frame["type"] === "command_lifecycle").map((frame) => `${String(frame["command_uuid"])} ${String(frame["state"])}`)
    assert.deepEqual(fates, ["first queued", "second queued", "first started", "first cancelled", "second started", "second completed"])
  } finally {
    child.kill()
  }
})

test("mock-claude's set_model default runs Claude Code's own default, as 2.1.257 does after setModel(default)", async () => {
  const env = signedInHome("claude")
  const scenario = scenarioFile({ turns: [{ steps: [{ do: "text", chunks: ["model=${configuration.model}"] }] }] })
  const child = spawn(process.execPath, [cli("claude"), "--output-format", "stream-json", "--input-format", "stream-json", "--session-id=s1", "--model", "claude-opus-5-5"], {
    env: { PATH: process.env["PATH"] ?? "", ...env, MOCK_AGENTS_SCENARIO: scenario },
    cwd: folder("cwd"),
    stdio: ["pipe", "pipe", "ignore"],
  })
  const frames: JsonObject[] = []
  const { createInterface } = await import("node:readline")
  if (!child.stdout || !child.stdin) throw new Error("no pipes")
  createInterface({ input: child.stdout }).on("line", (line) => frames.push(JSON.parse(line) as JsonObject))
  const send = (frame: Json): void => void child.stdin?.write(`${JSON.stringify(frame)}\n`)
  const said = (): string[] => frames.flatMap((frame) => JSON.stringify(frame).match(/model=[^"\\]+/g) ?? [])
  const until = async (count: number): Promise<void> => {
    const deadline = Date.now() + 5000
    while (frames.filter((frame) => frame["type"] === "result").length < count) {
      if (Date.now() > deadline) throw new Error(`timed out; saw ${JSON.stringify(said())}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  const user = (uuid: string): Json => ({ type: "user", uuid, session_id: "s1", parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text: "hi" }] } })
  try {
    send({ type: "control_request", request_id: "init", request: { subtype: "initialize", hooks: {} } })
    send({ type: "control_request", request_id: "haiku", request: { subtype: "set_model", model: "haiku" } })
    send(user("first"))
    await until(1)
    send({ type: "control_request", request_id: "default", request: { subtype: "set_model", model: "default" } })
    send(user("second"))
    await until(2)
    assert.deepEqual([...new Set(said())], ["model=haiku", "model=claude-opus-5"])
  } finally {
    child.kill()
  }
})

test("mock-codex offers the same modes as codex-acp 1.12.0, which has no platform filter, and refuses the same unknown ones", async () => {
  const opened = async (route: Route): Promise<JsonObject> => {
    const child = launch("codex", route, scenarioFile({ turns: [{ steps: [{ do: "text", chunks: ["ok"] }] }] }), signedInHome("codex"))
    if (!child.stdout || !child.stdin) throw new Error("no pipes")
    const peer = new Peer(child.stdout, child.stdin)
    try {
      await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} }).result
      const result = (await peer.request("session/new", { cwd: folder("cwd"), mcpServers: [] }).result) as JsonObject
      const sessionId = String(result["sessionId"])
      const refusals = await Promise.all([
        peer.request("session/set_mode", { sessionId, modeId: "auto" }).result.then(() => "accepted", failureOf),
        peer.request("session/set_config_option", { sessionId, configId: "mode", value: "auto" }).result.then(() => "accepted", failureOf),
        peer.request("session/set_config_option", { sessionId, configId: "mode", value: 5 }).result.then(() => "accepted", failureOf),
      ])
      return { ...result, refusals }
    } finally {
      child.kill()
    }
  }
  const modesOf = (result: JsonObject): Json => ({
    refusals: ((result["refusals"] ?? []) as string[]).map((refusal) => refusal.split(" ").slice(0, 4).join(" ")),
    modes: result["modes"] ?? null,
    option: (result["configOptions"] as JsonObject[]).find((option) => option["id"] === "mode") ?? null,
  })
  const real = modesOf(await opened("native"))
  assert.deepEqual(modesOf(await opened("direct")), real)
  assert.deepEqual(((real as JsonObject)["modes"] as JsonObject)["currentModeId"], "agent")
  assert.deepEqual((real as JsonObject)["refusals"], ["error -32602 Invalid params", "error -32602 Invalid params", "error -32602 Invalid params"])
})

test("mock-claude on a provider selected by --settings env starts signed in, reports the provider and records its launch", async () => {
  const control = folder("bedrock-control")
  const settings = JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" } })
  const child = spawn(process.execPath, [cli("claude"), "--output-format", "stream-json", "--input-format", "stream-json", "--session-id=s1", "--setting-sources=", "--settings", settings], {
    env: { PATH: process.env["PATH"] ?? "", CLAUDE_CONFIG_DIR: folder("bedrock-home"), MOCK_AGENTS_CONTROL: control },
    cwd: folder("cwd"),
    stdio: ["pipe", "pipe", "ignore"],
  })
  const frames: JsonObject[] = []
  const { createInterface } = await import("node:readline")
  if (!child.stdout || !child.stdin) throw new Error("no pipes")
  createInterface({ input: child.stdout }).on("line", (line) => frames.push(JSON.parse(line) as JsonObject))
  const send = (frame: Json): void => void child.stdin?.write(`${JSON.stringify(frame)}\n`)
  const until = async (seen: () => boolean): Promise<void> => {
    const deadline = Date.now() + 5000
    while (!seen()) {
      if (Date.now() > deadline) throw new Error(`timed out; saw ${JSON.stringify(frames.map((frame) => frame["type"]))}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  try {
    send({ type: "control_request", request_id: "init", request: { subtype: "initialize", hooks: {} } })
    send({ type: "user", uuid: "first", session_id: "s1", parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text: "hi" }] } })
    await until(() => frames.some((frame) => frame["type"] === "result"))
    const init = frames.find((frame) => JSON.stringify(frame).includes('"request_id":"init"')) as JsonObject
    assert.deepEqual(((init["response"] as JsonObject)["response"] as JsonObject)["account"], { apiProvider: "bedrock" })
    const result = frames.find((frame) => frame["type"] === "result") as JsonObject
    assert.equal(result["is_error"], false)
    const launch = JSON.parse(readFileSync(join(control, "launches.jsonl"), "utf8").trim().split("\n")[0] ?? "{}") as JsonObject
    assert.equal(launch["provider"], "bedrock")
    assert.ok((launch["arguments"] as string[]).includes("--setting-sources="))
    assert.ok((launch["environment"] as string[]).includes("CLAUDE_CONFIG_DIR"))
  } finally {
    child.kill()
  }
})
