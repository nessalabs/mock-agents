import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { pathToFileURL } from "node:url"
import { test } from "node:test"
import { serve } from "../src/engine/agent.js"
import { type Json, type JsonObject, Peer, RpcError } from "../src/engine/jsonrpc.js"
import type { ModelCallRequest, ModelCallResult, ModelPort } from "../src/engine/turns.js"
import { parseScenario } from "../src/fixtures/scenario.js"
import { profileFor } from "../src/profiles/index.js"
import { Client, fixture, folder, scenarioFile } from "./client.js"

const structured = (name: string, ...args: string[]): JsonObject => ({
  name,
  command: process.execPath,
  args: [fixture("structured-mcp.mjs"), ...args],
  env: [],
})

function said(client: Client): string[] {
  return client.updates
    .map((update) => update["update"] as JsonObject)
    .filter((update) => update["sessionUpdate"] === "agent_message_chunk")
    .map((update) => String((update["content"] as JsonObject)["text"]))
}

async function open(client: Client, cwd: string, params: JsonObject = {}, capabilities: JsonObject = {}): Promise<string> {
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: capabilities })
  const opened = (await client.call("session/new", { cwd, mcpServers: [], ...params })) as JsonObject
  return String(opened["sessionId"])
}

test("placeholders fill text, tool arguments and writes from the prompt, the session and saved results", async () => {
  const cwd = folder("cwd")
  const scenario = scenarioFile({
    turns: [
      {
        steps: [
          { do: "tool", title: "Make", call: { server: "s", tool: "make", arguments: { name: "${prompt.arguments.name}" } }, save: "made" },
          { do: "tool", title: "Again", call: { server: "s", tool: "again", arguments: "${made.echo}" }, save: "again" },
          { do: "text", chunks: ["made ${again.echo.name}"] },
          { do: "text", chunks: [" by ${session.opening} in ${session.accountFolder} with ${session.signIns}"], continues: true },
          { do: "text", chunks: ["model ${configuration.model}, mode ${configuration.mode}, prompt ${prompt.text}"] },
          { do: "write", path: "out/said.txt", text: "${session.id}" },
          { do: "end" },
        ],
      },
    ],
  })
  const client = new Client("claude", ["--scenario", scenario, "--assume-signed-in"], {
    CLAUDE_CONFIG_DIR: "/accounts/work",
    MOCK_TEST_TOKEN: "abcd1234",
  })
  const id = await open(client, cwd, { mcpServers: [structured("s")] })
  const result = await client.prompt(id, 'go args:{"name":"x1"} :args')
  assert.deepEqual(result, { stopReason: "end_turn" })
  const lines = said(client)
  assert.equal(lines[0], "made x1")
  assert.match(lines[1] ?? "", /^ by session\/new in \/accounts\/work with .*MOCK_TEST_TOKEN/)
  assert.match(lines[2] ?? "", /^model .+, mode default, prompt go args:/)
  const ids = client.updates
    .map((update) => update["update"] as JsonObject)
    .filter((update) => update["sessionUpdate"] === "agent_message_chunk")
    .map((update) => update["messageId"])
  assert.equal(ids[0], ids[1], "a continued text keeps the message it continues")
  assert.notEqual(ids[1], ids[2])
  assert.equal(readFileSync(join(cwd, "out", "said.txt"), "utf8"), id)
  await client.stop()
})

test("a tool step made several times saves every result and never fails the turn, and one call's error fails it unless kept", async () => {
  const cwd = folder("cwd")
  const scenario = scenarioFile({
    turns: [
      {
        when: "many",
        steps: [
          { do: "tool", title: "Many", call: { server: "s", tool: "t", arguments: { n: 1 } }, times: 3, save: "all" },
          { do: "text", chunks: ["${all}"] },
        ],
      },
      {
        when: "kept",
        steps: [
          { do: "tool", title: "Fail", call: { server: "s", tool: "t", arguments: { fail: true } }, save: "bad", keepErrors: true },
          { do: "tool", title: "Refuse", call: { server: "s", tool: "t", arguments: { refuse: true } }, save: "refused", keepErrors: true },
          { do: "text", chunks: ["${bad.error} ${refused.error}"] },
        ],
      },
      { when: "strict", steps: [{ do: "tool", title: "Fail", call: { server: "s", tool: "t", arguments: { fail: true } }, save: "bad" }] },
    ],
  })
  const client = new Client("codex", ["--scenario", scenario, "--assume-signed-in"], {})
  const id = await open(client, cwd, { mcpServers: [structured("s")] })
  await client.prompt(id, "many")
  const all = JSON.parse(said(client).at(-1) ?? "[]") as JsonObject[]
  assert.equal(all.length, 3)
  assert.deepEqual(new Set(all.map((each) => each["call"])), new Set([1, 2, 3]))
  await client.prompt(id, "kept")
  assert.equal(said(client).at(-1), "nope call_refused")
  await assert.rejects(client.prompt(id, "strict"), (error: RpcError) => /t failed: it failed/.test(error.message))
  await client.stop()
})

test("Claude's MCP calls carry the call id and its pinned handshake refuses a revision it does not accept", async () => {
  const cwd = folder("cwd")
  const scenario = scenarioFile({
    turns: [
      { when: "ok", steps: [{ do: "tool", title: "Ok", call: { server: "s", tool: "t", arguments: {} }, save: "r" }, { do: "text", chunks: ["${r.meta}"] }] },
      { when: "old", steps: [{ do: "tool", title: "Old", call: { server: "old", tool: "t", arguments: {} }, save: "r" }] },
    ],
  })
  const client = new Client("claude", ["--scenario", scenario, "--assume-signed-in"], {})
  const id = await open(client, cwd, { mcpServers: [structured("s"), structured("old", "2099-01-01")] })
  await client.prompt(id, "ok")
  const meta = JSON.parse(said(client).at(-1) ?? "{}") as JsonObject
  const call = client.updates.map((update) => update["update"] as JsonObject).find((update) => update["sessionUpdate"] === "tool_call")
  assert.equal(meta["claudecode/toolUseId"], call?.["toolCallId"])
  await assert.rejects(client.prompt(id, "old"), (error: RpcError) => /protocol version is not supported: 2099-01-01/.test(error.message))
  await client.stop()

  const codex = new Client("codex", ["--scenario", scenario, "--assume-signed-in"], {})
  const codexId = await open(codex, cwd, { mcpServers: [structured("s"), structured("old", "2099-01-01")] })
  assert.deepEqual(await codex.prompt(codexId, "old"), { stopReason: "end_turn" })
  await codex.stop()
})

test("a turn matches an attached file's name, and reads the file back", async () => {
  const cwd = folder("cwd")
  const file = join(cwd, "report-2026.csv")
  writeFileSync(file, "a,b\n1,2\n")
  const scenario = scenarioFile({
    turns: [
      { whenFile: "report-", steps: [{ do: "text", chunks: ["${prompt.files}"] }] },
      { steps: [{ do: "text", chunks: ["plain"] }] },
    ],
  })
  const client = new Client("claude", ["--scenario", scenario, "--assume-signed-in"], {})
  const id = await open(client, cwd)
  await client.call("session/prompt", {
    sessionId: id,
    prompt: [
      { type: "text", text: "look" },
      { type: "resource_link", name: "report-2026.csv", uri: pathToFileURL(file).href },
    ],
  })
  await client.prompt(id, "look")
  assert.deepEqual(said(client), ['report-2026.csv = "a,b\\n1,2\\n"', "plain"])
  await client.stop()
})

test("a question is a form elicitation the client answers, refused when the client takes none", async () => {
  const cwd = folder("cwd")
  const scenario = scenarioFile({
    turns: [
      {
        steps: [
          {
            do: "question",
            message: "Which one?",
            fields: [{ key: "pick", prompt: "Pick", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] }],
            save: "answer",
          },
          { do: "text", chunks: ["${answer.action}:${answer.content.pick}"] },
        ],
      },
    ],
  })
  const client = new Client("claude", ["--scenario", scenario, "--assume-signed-in"], {})
  const asked: JsonObject[] = []
  client.peer.handle("elicitation/create", (params) => {
    asked.push(params)
    return { action: "accept", content: { pick: "b" } }
  })
  const id = await open(client, cwd, {}, { elicitation: { form: {} } })
  await client.prompt(id, "ask")
  assert.equal(said(client).at(-1), "accept:b")
  assert.deepEqual(asked[0]?.["requestedSchema"], {
    type: "object",
    properties: { pick: { type: "string", description: "Pick", oneOf: [{ const: "a", title: "A" }, { const: "b", title: "B" }] } },
  })
  await client.stop()

  const plain = new Client("claude", ["--scenario", scenario, "--assume-signed-in"], {})
  const plainId = await open(plain, cwd)
  await assert.rejects(plain.prompt(plainId, "ask"), (error: RpcError) => /does not take questions/.test(error.message))
  await plain.stop()

  const erring = new Client("claude", ["--scenario", scenario, "--assume-signed-in"], {})
  erring.peer.handle("elicitation/create", () => {
    throw new RpcError(-32601, "no forms here")
  })
  const erringId = await open(erring, cwd, {}, { elicitation: { form: {} } })
  await assert.rejects(erring.prompt(erringId, "ask"), (error: RpcError) => /the client answered with an error: no forms here/.test(error.message))
  await erring.stop()
})

test("an unanswered permission fails its turn at the deadline, unless the agent holds asks", async () => {
  const cwd = folder("cwd")
  const scenario = scenarioFile({
    turns: [{ steps: [{ do: "permission", title: "Run", allow: [{ do: "text", chunks: ["allowed"] }] }] }],
  })
  const late = new Client("claude", ["--scenario", scenario, "--assume-signed-in", "--deadline-ms", "150"], {})
  late.permission = () => new Promise<Json>(() => undefined)
  const lateId = await open(late, cwd)
  await assert.rejects(late.prompt(lateId, "go"), (error: RpcError) => /did not answer the permission request within 150 ms/.test(error.message))
  await late.stop()

  const held = new Client("claude", ["--scenario", scenario, "--assume-signed-in", "--deadline-ms", "150", "--holds-asks"], {})
  held.permission = () =>
    new Promise<Json>((resolve) => setTimeout(() => resolve({ outcome: { outcome: "selected", optionId: "allow_once" } }), 400))
  const heldId = await open(held, cwd)
  assert.deepEqual(await held.prompt(heldId, "go"), { stopReason: "end_turn" })
  assert.equal(said(held).at(-1), "allowed")
  await held.stop()
})

test("with accept-before-pause the agent waits for session/accept after what it sent and before it pauses", async () => {
  const cwd = folder("cwd")
  const scenario = scenarioFile({
    turns: [
      { when: "pause", steps: [{ do: "text", chunks: ["before"] }, { do: "pause", ms: 1 }, { do: "text", chunks: ["after"] }] },
      { when: "stop", steps: [{ do: "text", chunks: ["before"] }, { do: "pause", ms: 1 }, { do: "text", chunks: ["after"] }] },
    ],
  })
  const client = new Client("claude", ["--scenario", scenario, "--assume-signed-in", "--accept-before-pause"], {})
  const order: string[] = []
  client.peer.onNotification("session/update", (params) => {
    client.updates.push(params)
    const update = params["update"] as JsonObject
    if (update["sessionUpdate"] === "agent_message_chunk") order.push(String((update["content"] as JsonObject)["text"]))
  })
  let hold: (() => void) | undefined
  client.peer.handle("session/accept", () => {
    order.push("accept")
    if (!hold) throw new RpcError(-32601, "Method not found: session/accept")
    return new Promise<Json>((resolve) => {
      const release = hold
      hold = () => resolve({})
      release?.()
    })
  })
  const id = await open(client, cwd)
  assert.deepEqual(await client.prompt(id, "pause"), { stopReason: "end_turn" })
  assert.deepEqual(order, ["before", "accept", "after"])
  order.length = 0
  let reached: () => void = () => undefined
  const asked = new Promise<void>((resolve) => (reached = resolve))
  hold = () => reached()
  const stopped = client.prompt(id, "stop")
  await asked
  client.peer.notify("session/cancel", { sessionId: id })
  assert.deepEqual(await stopped, { stopReason: "cancelled" })
  assert.deepEqual(order, ["before", "accept"])
  await client.stop()
})

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function pidIn(file: string): Promise<number> {
  const deadline = Date.now() + 5000
  while (!existsSync(file) || readFileSync(file, "utf8").trim() === "") {
    if (Date.now() > deadline) throw new Error(`${file} was never written`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return Number(readFileSync(file, "utf8").trim())
}

test("a background child and everything it started are killed when the agent stops, and one that outlives its parent is left running", async () => {
  const cwd = folder("cwd")
  const scenario = scenarioFile({
    turns: [
      {
        steps: [
          { do: "run", script: "sleep 30 & echo $! > owned.pid; wait", background: true, save: "owned" },
          { do: "run", script: "sleep 30 & echo $! > early.pid", background: true },
          { do: "run", script: "exec sleep 30", background: true, outlives: true, save: "stray" },
          { do: "text", chunks: ["${owned.pid} ${stray.pid}"] },
        ],
      },
    ],
  })
  const client = new Client("claude", ["--scenario", scenario, "--assume-signed-in"], {})
  const id = await open(client, cwd)
  await client.prompt(id, "go")
  const [owned, stray] = (said(client).at(-1) ?? "").split(" ").map(Number)
  const grandchild = await pidIn(join(cwd, "owned.pid"))
  const orphan = await pidIn(join(cwd, "early.pid"))
  assert.ok(owned && stray && alive(owned) && alive(stray) && alive(grandchild) && alive(orphan))
  await client.stop()
  const deadline = Date.now() + 5000
  while ((alive(owned) || alive(grandchild) || alive(orphan)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(alive(owned), false, "the agent kills the child it owns")
  assert.equal(alive(grandchild), false, "and what that child started")
  assert.equal(alive(orphan), false, "even after the child itself has exited")
  assert.equal(alive(stray), true, "the child that outlives its parent is still running")
  process.kill(stray, "SIGKILL")
})

test("a background command that cannot start fails its turn", async () => {
  const cwd = folder("cwd")
  const scenario = scenarioFile({
    turns: [{ steps: [{ do: "run", script: "rm -rf \"$PWD\"" }, { do: "run", script: "sleep 30", background: true }] }],
  })
  const client = new Client("claude", ["--scenario", scenario, "--assume-signed-in"], {})
  const id = await open(client, cwd)
  await assert.rejects(client.prompt(id, "go"), (error: RpcError) => /the background command did not start/.test(error.message))
  await client.stop()
})

test("a write or an edit refuses a path that leads out of the session folder through a link, creating nothing", async () => {
  const cwd = folder("cwd")
  const outside = folder("outside")
  const scenario = scenarioFile({
    turns: [
      { when: "link", steps: [{ do: "run", script: `ln -s '${outside}' away && ln -s '${join(outside, "f.txt")}' f.txt` }] },
      { when: "write", steps: [{ do: "write", path: "away/new/x.txt", text: "no" }] },
      { when: "edit", steps: [{ do: "edit", path: "away/y.txt", newText: "no" }] },
      { when: "file", steps: [{ do: "write", path: "f.txt", text: "no" }] },
    ],
  })
  const client = new Client("claude", ["--scenario", scenario, "--assume-signed-in"], {})
  const id = await open(client, cwd)
  await client.prompt(id, "link")
  await assert.rejects(client.prompt(id, "write"), (error: RpcError) => /outside the session folder/.test(error.message))
  await assert.rejects(client.prompt(id, "edit"), (error: RpcError) => /outside the session folder/.test(error.message))
  await assert.rejects(client.prompt(id, "file"), (error: RpcError) => /is a link/.test(error.message))
  assert.equal(existsSync(join(outside, "new")), false)
  assert.equal(existsSync(join(outside, "y.txt")), false)
  assert.equal(existsSync(join(outside, "f.txt")), false)
  await client.stop()
})

test("a stop signal kills the children the agent owns", async () => {
  const cwd = folder("cwd")
  const scenario = scenarioFile({ turns: [{ steps: [{ do: "run", script: "sleep 30 & echo $! > owned.pid; wait", background: true }] }] })
  const client = new Client("claude", ["--scenario", scenario, "--assume-signed-in"], {})
  const id = await open(client, cwd)
  await client.prompt(id, "go")
  const grandchild = await pidIn(join(cwd, "owned.pid"))
  const exited = new Promise<number | null>((resolve) => client.child.once("exit", (code) => resolve(code)))
  client.child.kill("SIGTERM")
  assert.equal(await exited, 143)
  const deadline = Date.now() + 5000
  while (alive(grandchild) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(alive(grandchild), false)
})

test("a crash kills the children the agent owns", async () => {
  const cwd = folder("cwd")
  const scenario = scenarioFile({
    turns: [{ steps: [{ do: "run", script: "sleep 30 & echo $! > owned.pid; wait", background: true }, { do: "pause", ms: 100 }, { do: "crash", code: 3 }] }],
  })
  const client = new Client("claude", ["--scenario", scenario, "--assume-signed-in"], {})
  const id = await open(client, cwd)
  const exited = new Promise<number | null>((resolve) => client.child.once("exit", (code) => resolve(code)))
  void client.prompt(id, "go").catch(() => undefined)
  const grandchild = await pidIn(join(cwd, "owned.pid"))
  assert.equal(await exited, 3)
  const deadline = Date.now() + 5000
  while (alive(grandchild) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(alive(grandchild), false)
})

test("refusal files may name the agent, and mode-elsewhere moves Kiro to a third agent", async () => {
  const cwd = folder("cwd")
  const control = folder("control")
  writeFileSync(join(control, "claude.session-new"), "")
  const claude = new Client("claude", ["--control", control, "--assume-signed-in"], {})
  await claude.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  await assert.rejects(claude.call("session/new", { cwd, mcpServers: [] }), (error: RpcError) => error.code === -32000)
  await claude.stop()
  const codex = new Client("codex", ["--control", control, "--assume-signed-in"], {})
  await open(codex, cwd)
  await codex.stop()

  writeFileSync(join(control, "kiro.mode-elsewhere"), "")
  const kiro = new Client("kiro", ["--control", control], {})
  const id = await open(kiro, cwd)
  await kiro.call("session/set_mode", { sessionId: id, modeId: "kiro_planner" })
  const update = kiro.updates.map((each) => each["update"] as JsonObject).find((each) => each["sessionUpdate"] === "current_mode_update")
  assert.equal(update?.["currentModeId"], "kiro_guide")
  await kiro.stop()
})

test("the quokka agent is a plain ACP agent with no config options", async () => {
  const client = new Client("quokka", [], { QUOKKA_HOME: "/q/home" })
  const init = (await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })) as JsonObject
  assert.deepEqual(init["agentInfo"], { name: "Quokka ACP", version: "1.0.0" })
  const opened = (await client.call("session/new", { cwd: folder("cwd"), mcpServers: [] })) as JsonObject
  assert.deepEqual(Object.keys(opened), ["sessionId"])
  assert.deepEqual(await client.prompt(String(opened["sessionId"]), "hi"), { stopReason: "end_turn" })
  assert.deepEqual(said(client), ["Mock reply."])
  await client.stop()
})

async function claudeTurnModel(env: NodeJS.ProcessEnv, options: JsonObject, picked?: string, opening = "session/new"): Promise<string | undefined> {
  const toAgent = new PassThrough()
  const fromAgent = new PassThrough()
  const peer = new Peer(fromAgent, toAgent)
  const models: Array<string | undefined> = []
  const port: ModelPort = {
    call: () => Promise.reject(new Error("no calls")),
    credential: () => Promise.resolve("nt1.token"),
    turn: (_text, _signal, model) => {
      models.push(model)
      return Promise.resolve({})
    },
  }
  serve(
    { profile: profileFor("claude"), scenario: parseScenario({ turns: [{ steps: [{ do: "text", chunks: ["ok"] }] }] }), assumeSignedIn: true, env, exit: () => undefined, model: port },
    toAgent,
    fromAgent,
  )
  await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} }).result
  const asked = { cwd: folder("cwd"), mcpServers: [], _meta: { claudeCode: { options } } }
  const opened = opening === "session/new" ? ((await peer.request("session/new", asked).result) as JsonObject) : undefined
  const sessionId = opened ? String(opened["sessionId"]) : "resumed-elsewhere"
  if (!opened) await peer.request(opening, { ...asked, sessionId }).result
  if (picked !== undefined) await peer.request("session/set_config_option", { sessionId, configId: "model", value: picked }).result
  await peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] }).result
  return models[0]
}

test("mock-claude runs the turn on the model the real Claude Code 2.1.257 sends, whatever the picker shows", async () => {
  assert.equal(await claudeTurnModel({}, { model: "claude-opus-5-5" }), "claude-opus-5-5")
  assert.equal(await claudeTurnModel({ ANTHROPIC_MODEL: "sonnet" }, { model: "claude-opus-5-5" }), "claude-opus-5-5")
  assert.equal(await claudeTurnModel({ ANTHROPIC_MODEL: "claude-unlisted-9" }, {}), "claude-unlisted-9")
  assert.equal(await claudeTurnModel({}, { settings: { model: "haiku" } }), "haiku")
  assert.equal(await claudeTurnModel({ ANTHROPIC_MODEL: "sonnet" }, { model: "claude-opus-5-5" }, "haiku"), "haiku")
  assert.equal(await claudeTurnModel({}, {}), "claude-opus-5")
  assert.equal(await claudeTurnModel({ ANTHROPIC_MODEL: "sonnet" }, { model: "claude-opus-5-5" }, "default"), "claude-opus-5")
  assert.equal(await claudeTurnModel({ ANTHROPIC_MODEL: "sonnet" }, { model: "claude-opus-5-5" }, ""), "claude-opus-5")
  assert.equal(await claudeTurnModel({}, { model: "default" }), "claude-opus-5")
  assert.equal(await claudeTurnModel({ ANTHROPIC_MODEL: "sonnet" }, { model: "claude-opus-5-5" }, undefined, "session/resume"), "sonnet")
  assert.equal(await claudeTurnModel({ ANTHROPIC_MODEL: "sonnet" }, { model: "claude-opus-5-5" }, undefined, "session/load"), "sonnet")
  assert.equal(await claudeTurnModel({ ANTHROPIC_MODEL: "default" }, { model: "claude-opus-5-5" }, undefined, "session/resume"), "claude-opus-5")
  assert.equal(await claudeTurnModel({ ANTHROPIC_MODEL: "claude-unlisted-9" }, { model: "claude-opus-5-5" }, undefined, "session/resume"), "claude-opus-5-5")
})

class InProcess {
  readonly toAgent = new PassThrough()
  readonly fromAgent = new PassThrough()
  readonly peer = new Peer(this.fromAgent, this.toAgent)
  readonly updates: JsonObject[] = []

  constructor(scenario: Json, model?: ModelPort) {
    serve(
      { profile: profileFor("claude"), scenario: parseScenario(scenario), assumeSignedIn: true, env: {}, exit: () => undefined, ...(model ? { model } : {}) },
      this.toAgent,
      this.fromAgent,
    )
    this.peer.onNotification("session/update", (params) => this.updates.push(params["update"] as JsonObject))
  }

  async session(): Promise<string> {
    await this.peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} }).result
    const opened = (await this.peer.request("session/new", { cwd: folder("cwd"), mcpServers: [] }).result) as JsonObject
    return String(opened["sessionId"])
  }

  prompt(sessionId: string, text: string): Promise<Json> {
    return this.peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }).result
  }

  said(): string[] {
    return this.updates.filter((update) => update["sessionUpdate"] === "agent_message_chunk").map((update) => String((update["content"] as JsonObject)["text"]))
  }
}

class FakePort implements ModelPort {
  readonly requests: ModelCallRequest[] = []
  constructor(private readonly answers: ModelCallResult[]) {}
  call(request: ModelCallRequest): Promise<ModelCallResult> {
    this.requests.push(request)
    const next = this.answers.shift()
    if (!next) return Promise.reject(new Error("no more answers"))
    return Promise.resolve(next)
  }
  credential(): Promise<string> {
    return Promise.resolve("nt1.token")
  }
}

test("a model step calls the launch's model, says and saves the answers, and folds their usage into the turn", async () => {
  const ok = (text: string, inputTokens: number): ModelCallResult => ({ status: 200, complete: true, cut: false, text, usage: { inputTokens, outputTokens: 1 } })
  const port = new FakePort([ok("one", 3), ok("two", 4), { status: 403, complete: false, cut: false, text: "" }])
  const agent = new InProcess(
    {
      turns: [
        {
          when: "ask",
          steps: [
            { do: "credential", save: "token" },
            { do: "model", calls: 2, say: true, save: "answers", text: "about ${prompt.text} with ${token}" },
            { do: "text", chunks: ["${answers.1.text}"] },
          ],
        },
        { when: "refused", steps: [{ do: "model" }] },
      ],
    },
    port,
  )
  const id = await agent.session()
  assert.deepEqual(await agent.prompt(id, "ask"), { stopReason: "end_turn", usage: { inputTokens: 7, outputTokens: 2 } })
  assert.deepEqual(agent.said(), ["one", "two", "two"])
  assert.equal(port.requests[0]?.text, "about ask with nt1.token")
  await assert.rejects(agent.prompt(id, "refused"), (error: RpcError) => /the model answered 403/.test(error.message))

  const none = new InProcess({ turns: [{ steps: [{ do: "model" }] }] })
  const noneId = await none.session()
  await assert.rejects(none.prompt(noneId, "x"), (error: RpcError) => /no model endpoint in its launch/.test(error.message))
})

test("a whole reference to the credentials gathers them", async () => {
  const agent = new InProcess({ turns: [{ steps: [{ do: "text", chunks: ["${credentials}"] }] }] })
  const id = await agent.session()
  await agent.prompt(id, "x")
  assert.deepEqual(Object.keys(JSON.parse(agent.said()[0] ?? "{}") as JsonObject).sort(), ["gitPassword", "githubToken"])
})

test("a reference to a field nothing saved fails the turn", async () => {
  const agent = new InProcess({ turns: [{ steps: [{ do: "text", chunks: ["${prompt.nope}"] }] }] })
  const id = await agent.session()
  await assert.rejects(agent.prompt(id, "x"), (error: RpcError) => /nothing is saved at \$\{prompt\.nope\}/.test(error.message))
  assert.deepEqual(agent.said(), [])
})

test("a model turn may end the turn with text, or fail it saying its own text", async () => {
  const opening = (answer: Awaited<ReturnType<NonNullable<ModelPort["turn"]>>>): ModelPort => ({
    call: () => Promise.reject(new Error("not called")),
    credential: () => Promise.resolve(""),
    turn: () => Promise.resolve(answer),
  })
  const steps = { turns: [{ steps: [{ do: "text", chunks: ["scenario"] }] }] }
  const ended = new InProcess(steps, opening({ ended: { text: "unexpected status 401 Unauthorized" } }))
  const endedId = await ended.session()
  assert.deepEqual(await ended.prompt(endedId, "x"), { stopReason: "end_turn" })
  assert.deepEqual(ended.said(), ["unexpected status 401 Unauthorized"])

  const failed = new InProcess(
    steps,
    opening({ failure: { kind: "fail", message: "Internal error: Failed to authenticate", rpc: { code: -32603, data: { errorKind: "authentication_failed" } }, said: "Failed to authenticate" } }),
  )
  const failedId = await failed.session()
  await assert.rejects(failed.prompt(failedId, "x"), (error: RpcError) => error.code === -32603 && /Failed to authenticate/.test(error.message))
  assert.deepEqual(failed.said(), ["Failed to authenticate"])
})

test("the control folder records every frame, delays them in order, and hangs or crashes the agent on request", async () => {
  const cwd = folder("cwd")
  const control = folder("control")
  writeFileSync(join(control, "faults.json"), JSON.stringify({ frames: { delayMs: [5, 20] } }))
  const scenario = scenarioFile({ turns: [{ steps: [{ do: "text", chunks: ["a", "b", "c", "d"] }] }] })
  const client = new Client("claude", ["--scenario", scenario, "--control", control, "--assume-signed-in"], { MOCK_AGENTS_SEED: "7" })
  const id = await open(client, cwd)
  await client.prompt(id, "go")
  assert.deepEqual(said(client), ["a", "b", "c", "d"])
  const frames = readFileSync(join(control, "frames.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as JsonObject)
  assert.deepEqual(frames.map((frame) => frame["seq"]), frames.map((_, at) => at + 1))
  assert.ok(frames.some((frame) => frame["direction"] === "received" && (frame["frame"] as JsonObject)["method"] === "session/prompt"))
  assert.ok(frames.some((frame) => frame["direction"] === "sent" && JSON.stringify(frame["frame"]).includes('"stopReason"')))

  rmSync(join(control, "frames.jsonl"))
  mkdirSync(join(control, "frames.jsonl"))
  await client.prompt(id, "go")
  assert.deepEqual(said(client).slice(-4), ["a", "b", "c", "d"], "a frames log that cannot be written stops the log, not the agent")

  writeFileSync(join(control, "faults.json"), JSON.stringify({ hang: true }))
  const hung = await Promise.race([client.prompt(id, "go").then(() => "answered"), new Promise((resolve) => setTimeout(() => resolve("hung"), 300))])
  assert.equal(hung, "hung")

  writeFileSync(join(control, "faults.json"), JSON.stringify({ crash: true }))
  const exited = new Promise<number | null>((resolve) => client.child.once("exit", (code) => resolve(code)))
  client.peer.notify("session/cancel", { sessionId: id })
  assert.equal(await exited, 1)
})

test("a scenario refuses what it cannot run", () => {
  const bad: Array<[Json, RegExp]> = [
    [{ turns: [{ when: "a", whenFile: "b", steps: [] }] }, /not both/],
    [{ turns: [{ when: "go", steps: [] }, { when: "go on", steps: [] }] }, /already answers/],
    [{ turns: [{ steps: [{ do: "tool", title: "x", keepErrors: true }] }] }, /"keepErrors" needs "save"/],
    [{ turns: [{ steps: [{ do: "run", script: "x", outlives: true }] }] }, /"outlives" needs "background"/],
    [{ turns: [{ steps: [{ do: "run", script: "echo ${prompt.text}" }] }] }, /"script" has the wrong type/],
    [{ turns: [{ steps: [{ do: "write", path: "../x", text: "" }] }] }, /relative, inside the session folder/],
    [{ turns: [{ steps: [{ do: "tool", title: "x", times: 1 }] }] }, /"times" has the wrong type/],
    [{ turns: [{ steps: [{ do: "tool", title: "x", save: "y" }] }] }, /"save" needs "call"/],
    [{ turns: [{ steps: [{ do: "text", chunks: ["${anwser.action}"] }] }] }, /\$\{anwser\} names nothing this turn saves/],
    [{ turns: [{ steps: [{ do: "thought", chunks: ["${nope.x}"] }] }] }, /\$\{nope\} names nothing this turn saves/],
    [{ turns: [{ steps: [{ do: "permission", title: "p", kind: "execute", allow: [{ do: "text", chunks: ["${HOME}"] }] }] }] }, /\$\{HOME\} names nothing/],
    [{ turns: [{ steps: [{ do: "model", calls: 33 }] }] }, /"calls" has the wrong type/],
    [{ turns: [{ steps: [{ do: "question", message: "q", fields: [] }] }] }, /"fields" has the wrong type/],
  ]
  for (const [scenario, message] of bad) assert.throws(() => parseScenario(scenario), message)
  parseScenario({ turns: [{ steps: [{ do: "text", chunks: ["use ${HOME:-/tmp} or ${a b"] }] }] })
})

test("mock-quokka is installed as a command", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { bin: Record<string, string> }
  assert.equal(manifest.bin["mock-quokka"], "dist/src/cli/mock-quokka.js")
  assert.ok(existsSync(new URL("../src/cli/mock-quokka.js", import.meta.url)))
  mkdirSync(folder("unused"), { recursive: true })
})

function modelOf(opened: JsonObject): { current: unknown; choices: unknown[] } {
  const model = (opened["configOptions"] as JsonObject[]).find((option) => option["id"] === "model")
  return { current: model?.["currentValue"], choices: (model?.["options"] as JsonObject[]).map((choice) => choice["value"]) }
}

async function openClaude(env: NodeJS.ProcessEnv, options: JsonObject): Promise<JsonObject> {
  const client = new Client("claude", ["--assume-signed-in"], { ANTHROPIC_MODEL: "", ANTHROPIC_CUSTOM_MODEL_OPTION: "", ...env })
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const opened = (await client.call("session/new", {
    cwd: folder("cwd"),
    mcpServers: [],
    _meta: { claudeCode: { options } },
  })) as JsonObject
  await client.stop()
  return opened
}

test("mock-codex offers and runs the model CODEX_CONFIG names the way codex-acp 1.12.0 does", async () => {
  const open = async (config?: JsonObject, env: NodeJS.ProcessEnv = {}): Promise<JsonObject> => {
    const client = new Client("codex", ["--assume-signed-in"], { CODEX_CONFIG: config ? JSON.stringify(config) : "", ...env })
    await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
    const opened = (await client.call("session/new", { cwd: folder("cwd"), mcpServers: [] })) as JsonObject
    await client.stop()
    return opened
  }
  const plain = modelOf(await open())
  assert.equal(plain.current, "gpt-5.6-terra")
  assert.deepEqual(modelOf(await open({ approval_policy: "on-request" })), plain)
  assert.deepEqual(modelOf(await open({ model: "gpt-5.6-sol" })), { current: "gpt-5.6-sol", choices: plain.choices })
  assert.deepEqual(modelOf(await open({ model: "gpt-6.1-sol" })), { current: "gpt-6.1-sol", choices: [...plain.choices, "gpt-6.1-sol"] })

  const home = folder("codex-on-a-provider")
  mkdirSync(home, { recursive: true })
  writeFileSync(
    join(home, "config.toml"),
    'model = "gpt-5.6-luna"\nmodel_provider = "p"\n[model_providers.p]\nbase_url = "http://127.0.0.1:9"\n[model_providers.p.auth]\ncommand = "/bin/true"\n',
  )
  const onProvider = { CODEX_HOME: home }
  assert.equal(modelOf(await open(undefined, onProvider)).current, "gpt-5.6-luna")
  assert.equal(modelOf(await open({ model: "gpt-6.1-sol" }, onProvider)).current, "gpt-6.1-sol")
})

test("mock-claude picks the session model the way claude-agent-acp 0.76.0 with Claude Code 2.1.257 does", async () => {
  const pinnedOnly = modelOf(await openClaude({}, { model: "claude-opus-5-5", permissionMode: "acceptEdits" }))
  assert.equal(pinnedOnly.current, "default")
  assert.deepEqual(pinnedOnly.choices, ["default", "opus[1m]", "sonnet", "haiku", "claude-opus-5-5"])

  const listedPin = modelOf(await openClaude({}, { model: "sonnet" }))
  assert.equal(listedPin.current, "default")
  assert.deepEqual(listedPin.choices, ["default", "opus[1m]", "sonnet", "haiku"])

  const nessa = modelOf(
    await openClaude(
      { ANTHROPIC_MODEL: "claude-opus-5-5", ANTHROPIC_CUSTOM_MODEL_OPTION: "claude-opus-5-5" },
      { model: "claude-opus-5-5" },
    ),
  )
  assert.equal(nessa.current, "claude-opus-5-5")
  assert.deepEqual(nessa.choices, ["default", "opus[1m]", "sonnet", "haiku", "claude-opus-5-5"])

  assert.equal(modelOf(await openClaude({ ANTHROPIC_MODEL: "sonnet" }, {})).current, "sonnet")
  const unlisted = modelOf(await openClaude({ ANTHROPIC_MODEL: "claude-unlisted-9" }, {}))
  assert.equal(unlisted.current, "claude-unlisted-9")
  assert.deepEqual(unlisted.choices, ["default", "opus[1m]", "sonnet", "haiku", "claude-unlisted-9"])

  const pinWins = modelOf(await openClaude({ ANTHROPIC_MODEL: "claude-unlisted-9" }, { model: "claude-opus-5-5" }))
  assert.equal(pinWins.current, "default")
  assert.deepEqual(pinWins.choices, ["default", "opus[1m]", "sonnet", "haiku", "claude-opus-5-5"])

  assert.equal(modelOf(await openClaude({ ANTHROPIC_MODEL: "sonnet" }, { model: "claude-opus-5-5" })).current, "sonnet")

  const customOnly = modelOf(await openClaude({ ANTHROPIC_CUSTOM_MODEL_OPTION: "claude-opus-5-5" }, {}))
  assert.equal(customOnly.current, "default")
  assert.ok(customOnly.choices.includes("claude-opus-5-5"))

  const set = modelOf(await openClaude({}, { settings: { model: "claude-unlisted-9" } }))
  assert.equal(set.current, "default")
  assert.deepEqual(set.choices, ["default", "opus[1m]", "sonnet", "haiku", "claude-unlisted-9"])

  const overrides = { "claude-opus-5-5": "arn:aws:bedrock:eu-1:0:application-inference-profile/opus" }
  const aliased = modelOf(
    await openClaude(
      { ANTHROPIC_MODEL: "claude-opus-5-5" },
      { model: "claude-opus-5-5", settings: { modelOverrides: overrides, availableModels: ["claude-opus-5-5"] } },
    ),
  )
  assert.equal(aliased.current, overrides["claude-opus-5-5"])
  assert.ok(aliased.choices.includes(overrides["claude-opus-5-5"]))
  const home = folder("claude-user-settings")
  mkdirSync(home, { recursive: true })
  writeFileSync(join(home, "settings.json"), JSON.stringify({ availableModels: ["claude-opus-5-5"] }))
  const fromUser = (sources: string[]) =>
    openClaude(
      { ANTHROPIC_MODEL: "claude-opus-5-5", CLAUDE_CONFIG_DIR: home },
      { model: "claude-opus-5-5", settingSources: sources, settings: { modelOverrides: overrides } },
    )
  assert.equal(modelOf(await fromUser(["user"])).current, overrides["claude-opus-5-5"])
  assert.equal(modelOf(await fromUser([])).current, "claude-opus-5-5")

  const moded = await openClaude({}, { permissionMode: "acceptEdits" })
  assert.equal((moded["modes"] as JsonObject)["currentModeId"], "default")
  assert.equal(
    (moded["configOptions"] as JsonObject[]).find((option) => option["id"] === "mode")?.["currentValue"],
    "default",
  )
})
