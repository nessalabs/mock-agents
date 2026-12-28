import assert from "node:assert/strict"
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { test } from "node:test"
import type { Json, JsonObject } from "../src/engine/jsonrpc.js"
import { RpcError } from "../src/engine/jsonrpc.js"
import { Client, Wire, command, fixture, folder, scenarioFile } from "./client.js"
import { legacySseServer, streamableServer } from "./http-mcp.js"
import { selectedProvider } from "../src/model/codex-provider.js"

function signedIn(agent: "claude" | "codex", extra: string[] = []): NodeJS.ProcessEnv {
  const home = folder(`${agent}-home`)
  const env = agent === "claude" ? { CLAUDE_CONFIG_DIR: home } : { CODEX_HOME: home }
  const args = agent === "claude" ? ["auth", "login", ...extra] : ["login", ...extra]
  const result = command(agent, args, env)
  assert.equal(result.code, 0, result.stderr)
  return env
}

test("mock-claude answers initialize with the recorded handshake and its auth status", async () => {
  const client = new Client("claude", [], signedIn("claude", ["--account", "work@example.com"]))
  const init = (await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })) as JsonObject
  assert.deepEqual(init["agentInfo"], {
    name: "@agentclientprotocol/claude-agent-acp",
    title: "Claude Agent",
    version: "0.76.0",
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(client.notifications[0]?.params, {
    authStatus: { kind: "account", label: "Claude Max", account: { plan: "max", email: "work@example.com" } },
  })
  await client.stop()
})

test("a scripted turn streams text, runs a tool through a real MCP server and ends", async () => {
  const cwd = folder("cwd")
  const scenario = scenarioFile({
    turns: [
      {
        when: "echo",
        steps: [
          { do: "thought", chunks: ["thinking"] },
          { do: "text", chunks: ["Hel", "lo"] },
          { do: "tool", title: "Echo", call: { server: "echo", tool: "say", arguments: { word: "hi" } } },
          { do: "end", usage: { inputTokens: 3, outputTokens: 2 } },
        ],
      },
    ],
  })
  const client = new Client("claude", ["--scenario", scenario], signedIn("claude"))
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const opened = (await client.call("session/new", {
    cwd,
    mcpServers: [{ name: "echo", command: process.execPath, args: [fixture("echo-mcp.mjs")], env: [] }],
  })) as JsonObject
  const result = (await client.prompt(String(opened["sessionId"]), "please echo")) as JsonObject
  assert.deepEqual(result, { stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 2 } })
  const kinds = client.kinds().filter((kind) => kind !== "available_commands_update")
  assert.deepEqual(kinds, [
    "agent_thought_chunk",
    "agent_message_chunk",
    "agent_message_chunk",
    "tool_call",
    "tool_call_update",
    "tool_call_update",
  ])
  const last = client.updates.at(-1)?.["update"] as JsonObject
  assert.equal(last["status"], "completed")
  assert.match(JSON.stringify(last["content"]), /echo \{\\"word\\":\\"hi\\"\}/)
  await client.stop()
})

test("a permission follows the client's answer, and full access asks nothing", async () => {
  const cwd = folder("cwd")
  const scenario = scenarioFile({
    turns: [
      {
        steps: [
          {
            do: "permission",
            title: "Write notes.txt",
            kind: "edit",
            allow: [{ do: "edit", path: "notes.txt", newText: "yes" }],
            deny: [{ do: "text", chunks: ["Skipped."] }],
          },
          { do: "end" },
        ],
      },
    ],
  })
  const client = new Client("claude", ["--scenario", scenario], signedIn("claude"))
  const sessionId = await client.start(cwd)
  let asked = 0
  client.permission = () => {
    asked += 1
    return { outcome: { outcome: "selected", optionId: "reject_once" } }
  }
  await client.prompt(sessionId, "go")
  assert.equal(asked, 1)
  assert.equal(existsSync(join(cwd, "notes.txt")), false)
  await client.call("session/set_mode", { sessionId, modeId: "bypassPermissions" })
  await client.prompt(sessionId, "go")
  assert.equal(asked, 1)
  assert.equal(readFileSync(join(cwd, "notes.txt"), "utf8"), "yes")
  await client.stop()
})

test("a permission can name the MCP tool it is about", async () => {
  const call = { server: "nessa-agents", tool: "read_transcript", arguments: { limit: 5 } }
  const scenario = scenarioFile({ turns: [{ steps: [{ do: "permission", title: "Read the chat", call }, { do: "end" }] }] })
  const client = new Client("claude", ["--scenario", scenario], signedIn("claude"))
  const sessionId = await client.start(folder("cwd"))
  const asked: Json[] = []
  client.permission = (params) => {
    asked.push(params)
    return { outcome: { outcome: "selected", optionId: "allow_once" } }
  }
  await client.prompt(sessionId, "go")
  const tool = (asked[0] as JsonObject)["toolCall"] as JsonObject
  assert.deepEqual(tool["_meta"], { claudeCode: { toolName: "mcp__nessa-agents__read_transcript" } })
  assert.deepEqual(tool["rawInput"], { limit: 5 })
  await client.stop()
})

test("a cancel ends a waiting turn as cancelled and withdraws an open permission", async () => {
  const scenario = scenarioFile({
    turns: [
      { when: "wait", steps: [{ do: "text", chunks: ["Waiting"] }, { do: "wait-cancel" }] },
      { when: "ask", steps: [{ do: "permission", title: "Run", allow: [{ do: "end" }] }] },
    ],
  })
  const client = new Client("claude", ["--scenario", scenario], signedIn("claude"))
  const sessionId = await client.start(folder("cwd"))
  const waiting = client.prompt(sessionId, "wait")
  await new Promise((resolve) => setTimeout(resolve, 50))
  client.peer.notify("session/cancel", { sessionId })
  assert.deepEqual(await waiting, { stopReason: "cancelled" })
  client.permission = () => new Promise(() => {})
  const asking = client.prompt(sessionId, "ask")
  await new Promise((resolve) => setTimeout(resolve, 50))
  client.peer.notify("session/cancel", { sessionId })
  assert.deepEqual(await asking, { stopReason: "cancelled" })
  const settledAt = client.updates.length
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(client.updates.length, settledAt, "nothing is sent after the turn settles")
  await client.stop()
})

test("signed out, expired and limited accounts answer with each agent's own frames", async () => {
  const codexOut = new Client("codex", [], { CODEX_HOME: folder("codex-out") })
  await codexOut.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  await assert.rejects(codexOut.call("session/new", { cwd: folder("cwd"), mcpServers: [] }), (error: RpcError) => {
    assert.equal(error.code, -32000)
    assert.equal(error.message, "Authentication required")
    return true
  })
  await codexOut.stop()

  const expired = new Client("claude", [], signedIn("claude", ["--expires-in=-1"]))
  const sessionId = await expired.start(folder("cwd"))
  await assert.rejects(expired.prompt(sessionId, "hi"), (error: RpcError) => {
    assert.equal(error.code, -32603)
    assert.deepEqual(error.data, { errorKind: "authentication_failed" })
    return true
  })
  await expired.stop()

  const limited = new Client("codex", [], signedIn("codex", ["--limited"]))
  const limitedSession = await limited.start(folder("cwd"))
  await assert.rejects(limited.prompt(limitedSession, "hi"), (error: RpcError) => {
    assert.deepEqual((error.data as JsonObject)["codexErrorInfo"], "usageLimitExceeded")
    assert.match(String((error.data as JsonObject)["message"]), /usage limit/)
    return true
  })
  await limited.stop()
})

test("a session failure is typed on the prompt result only for a client that asks for it", async () => {
  const failure = { severity: "error", category: "limit", title: "You've hit your usage limit.", actions: [] }
  const scenario = () =>
    scenarioFile({ turns: [{ steps: [{ do: "session-failure", category: "limit", title: failure.title, actions: [] }] }] })
  const asking = new Client("codex", ["--scenario", scenario()], signedIn("codex"))
  await asking.call("initialize", {
    protocolVersion: 1,
    clientCapabilities: { _meta: { jetbrains: { air: { version: 1, capabilities: ["sessionFailure"] } } } },
  })
  const typed = (await asking.call("session/new", { cwd: folder("cwd"), mcpServers: [] })) as JsonObject
  assert.deepEqual(await asking.prompt(String(typed["sessionId"]), "go"), {
    stopReason: "end_turn",
    _meta: { jetbrains: { air: { sessionFailure: failure } } },
  })
  assert.equal(asking.kinds().includes("agent_message_chunk"), false)
  await asking.stop()

  const plain = new Client("codex", ["--scenario", scenario()], signedIn("codex"))
  await plain.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const untyped = (await plain.call("session/new", { cwd: folder("cwd"), mcpServers: [] })) as JsonObject
  assert.deepEqual(await plain.prompt(String(untyped["sessionId"]), "go"), { stopReason: "end_turn" })
  const said = plain.updates.map((each) => each["update"] as JsonObject).find((update) => update["sessionUpdate"] === "agent_message_chunk")
  assert.deepEqual(said?.["content"], { type: "text", text: failure.title })
  await plain.stop()
})

test("mock-claude names each tool it asks about the way claude-agent-acp does", async () => {
  const scenario = scenarioFile({
    turns: [
      {
        steps: [
          {
            do: "permission",
            title: "Edit notes",
            kind: "edit",
            rawInput: { file_path: "notes.txt", old_string: "a", new_string: "b" },
            allow: [{ do: "tool", title: "Read notes", kind: "read" }, { do: "end" }],
            deny: [{ do: "end" }],
          },
        ],
      },
    ],
  })
  const client = new Client("claude", ["--scenario", scenario], signedIn("claude"))
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const opened = (await client.call("session/new", { cwd: folder("cwd"), mcpServers: [] })) as JsonObject
  await client.prompt(String(opened["sessionId"]), "edit")
  const calls = client.updates.map((each) => each["update"] as JsonObject).filter((update) => update["sessionUpdate"] === "tool_call")
  assert.deepEqual(calls.map((call) => call["_meta"]), [{ claudeCode: { toolName: "Edit" } }, { claudeCode: { toolName: "Read" } }])
  await client.stop()
})

test("two account folders stay apart", async () => {
  const work = signedIn("codex", ["--account", "work"])
  const personal = { CODEX_HOME: folder("codex-personal") }
  assert.equal(command("codex", ["login", "status"], work).code, 0)
  assert.equal(command("codex", ["login", "status"], personal).code, 1)
  assert.match(command("codex", ["login", "status"], work).stderr, /Logged in using ChatGPT/)
  assert.equal(command("codex", ["logout"], work).code, 0)
  assert.equal(command("codex", ["login", "status"], work).code, 1)
})

test("claude auth status reports JSON and never replaces a real login", () => {
  const home = folder("claude-real")
  writeFileSync(join(home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "real" } }))
  const env = { CLAUDE_CONFIG_DIR: home }
  const login = command("claude", ["auth", "login"], env)
  assert.equal(login.code, 2)
  assert.match(login.stderr, /refusing to replace it/)
  assert.equal(JSON.parse(readFileSync(join(home, ".credentials.json"), "utf8")).claudeAiOauth.accessToken, "real")
  const fresh = signedIn("claude", ["--account", "me@example.com", "--expires-in", "3600"])
  const status = command("claude", ["auth", "status"], fresh)
  assert.equal(status.code, 0)
  const parsed = JSON.parse(status.stdout)
  assert.equal(parsed.loggedIn, true)
  assert.equal(parsed.email, "me@example.com")
  assert.ok(Date.parse(parsed.loginExpiresAt) > Date.now())
})

test("a control folder refuses session/new and swaps the next turn live", async () => {
  const control = folder("control")
  const client = new Client("claude", ["--control", control, "--assume-signed-in"], {})
  const sessionId = await client.start(folder("cwd"))
  writeFileSync(join(control, "next-turn.json"), JSON.stringify({ steps: [{ do: "text", chunks: ["Swapped."] }, { do: "end" }] }))
  await client.prompt(sessionId, "anything")
  const texts = client.updates
    .map((update) => update["update"] as JsonObject)
    .filter((update) => update["sessionUpdate"] === "agent_message_chunk")
    .map((update) => (update["content"] as JsonObject)["text"])
  assert.deepEqual(texts, ["Swapped."])
  writeFileSync(join(control, "session-new"), "")
  await assert.rejects(client.call("session/new", { cwd: folder("cwd"), mcpServers: [] }), (error: RpcError) => error.code === -32000)
  await client.stop()
})

test("a scenario with an unknown step is refused before anything runs", () => {
  const result = command("claude", ["acp", "--scenario", scenarioFile({ turns: [{ steps: [{ do: "dance" }] }] })], {})
  assert.equal(result.code, 2)
  assert.match(result.stderr, /unknown step "dance"/)
})

test("every shipped fixture parses", () => {
  for (const name of ["text-reply.json", "tour.json"]) {
    const file = fileURLToPath(new URL(`../../fixtures/${name}`, import.meta.url))
    const result = command("claude", ["acp", "--scenario", file, "--assume-signed-in"], {})
    assert.equal(result.code, 0, `${name}: ${result.stderr}`)
    assert.equal(result.stderr, "", name)
  }
})

function toolScenario(server: string): string {
  return scenarioFile({
    turns: [{ steps: [{ do: "tool", title: "Call", call: { server, tool: "say", arguments: {} } }, { do: "end" }] }],
  })
}

test("a cancel during an unanswered MCP call ends the turn as cancelled", async () => {
  const client = new Client("claude", ["--scenario", toolScenario("silent"), "--assume-signed-in"], {})
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const opened = (await client.call("session/new", {
    cwd: folder("cwd"),
    mcpServers: [{ name: "silent", command: process.execPath, args: [fixture("silent-mcp.mjs")], env: [] }],
  })) as JsonObject
  const sessionId = String(opened["sessionId"])
  const turn = client.prompt(sessionId, "call")
  await new Promise((resolve) => setTimeout(resolve, 300))
  client.peer.notify("session/cancel", { sessionId })
  const result = (await Promise.race([
    turn,
    new Promise((_, reject) => setTimeout(() => reject(new Error("turn did not end")), 3000)),
  ])) as JsonObject
  assert.equal(result["stopReason"], "cancelled")
  await client.stop()
})

test("an MCP server that cannot start fails the tool call and the agent keeps running", async () => {
  const client = new Client("claude", ["--scenario", toolScenario("missing"), "--assume-signed-in"], {})
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const opened = (await client.call("session/new", {
    cwd: folder("cwd"),
    mcpServers: [{ name: "missing", command: join(folder("none"), "no-such-binary"), args: [], env: [] }],
  })) as JsonObject
  const result = (await client.prompt(String(opened["sessionId"]), "call")) as JsonObject
  assert.equal(result["stopReason"], "end_turn")
  const last = client.updates.at(-1)?.["update"] as JsonObject
  assert.equal(last["status"], "failed")
  assert.equal(client.child.exitCode, null)
  await client.stop()
})

test("a malformed next-turn.json fails that prompt and the next one still runs", async () => {
  const control = folder("control")
  const client = new Client("claude", ["--control", control, "--assume-signed-in"], {})
  const sessionId = await client.start(folder("cwd"))
  writeFileSync(join(control, "next-turn.json"), "{ not json")
  await assert.rejects(client.prompt(sessionId, "first"), (error: unknown) => error instanceof RpcError && error.code === -32603)
  assert.equal(existsSync(join(control, "next-turn.json")), false)
  const result = (await client.prompt(sessionId, "second")) as JsonObject
  assert.equal(result["stopReason"], "end_turn")
  await client.stop()
})

test("a line that is not a JSON object gets Invalid Request and the agent keeps running", async () => {
  const wire = new Wire("claude", ["--assume-signed-in"])
  wire.send("null")
  wire.send("42")
  wire.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })
  await wire.until((lines) => lines.length >= 3)
  assert.deepEqual(wire.lines.slice(0, 2).map((reply) => (reply["error"] as JsonObject)["code"]), [-32600, -32600])
  assert.equal(wire.lines[2]?.["id"], 1)
  await wire.stop()
})

test("a scenario field of the wrong type is refused before anything runs", () => {
  const result = command("claude", ["acp", "--scenario", scenarioFile({ turns: [{ steps: [{ do: "text", chunks: "Hello" }] }] })], {})
  assert.equal(result.code, 2)
  assert.match(result.stderr, /chunks/)
})

test("a queued turn starts only after the earlier prompt's answer is on the wire", async () => {
  const scenario = scenarioFile({
    turns: [
      { when: "first", steps: [{ do: "pause", ms: 150 }, { do: "end" }] },
      { when: "next", steps: [{ do: "text", chunks: ["second-chunk"] }, { do: "end" }] },
    ],
  })
  const wire = new Wire("claude", ["--scenario", scenario, "--assume-signed-in"])
  wire.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })
  wire.send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: folder("cwd"), mcpServers: [] } })
  await wire.until((lines) => lines.some((line) => line["id"] === 2))
  const sessionId = String((wire.lines.find((line) => line["id"] === 2)?.["result"] as JsonObject)["sessionId"])
  wire.send({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "first" }] } })
  wire.send({ jsonrpc: "2.0", id: 4, method: "session/prompt", params: { sessionId, prompt: [{ type: "text", text: "next" }] } })
  await wire.until((lines) => lines.some((line) => line["id"] === 4))
  const order = wire.lines
    .map((line) => {
      if (line["id"] === 3 || line["id"] === 4) return `answer ${String(line["id"])}`
      const update = (line["params"] as JsonObject | undefined)?.["update"] as JsonObject | undefined
      return update?.["sessionUpdate"] === "agent_message_chunk" ? "chunk" : undefined
    })
    .filter((entry) => entry !== undefined)
  assert.deepEqual(order, ["answer 3", "chunk", "answer 4"])
  await wire.stop()
})

test("mock codex offers each model the real Codex runs", async () => {
  const client = new Client("codex", ["--assume-signed-in"], {})
  try {
    await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
    const opened = (await client.call("session/new", { cwd: folder("cwd"), mcpServers: [] })) as JsonObject
    const model = (opened["configOptions"] as JsonObject[]).find((option) => option["id"] === "model") as JsonObject
    assert.deepEqual(
      (model["options"] as JsonObject[]).map((option) => option["value"]),
      ["gpt-6-astra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"],
    )
  } finally {
    await client.stop()
  }
})

test("config choices stay set across calls and show again on resume", async () => {
  const client = new Client("codex", ["--assume-signed-in"], {})
  const sessionId = await client.start(folder("cwd"))
  const current = (answer: unknown): Record<string, unknown> =>
    Object.fromEntries(((answer as JsonObject)["configOptions"] as JsonObject[]).map((option) => [option["id"], option["currentValue"]]))
  await client.call("session/set_mode", { sessionId, modeId: "read-only" })
  const models = (await client.call("session/new", { cwd: folder("cwd"), mcpServers: [] })) as JsonObject
  const options = models["configOptions"] as JsonObject[]
  const model = options.find((option) => option["id"] === "model") as JsonObject
  const other = (model["options"] as JsonObject[]).map((option) => option["value"]).find((value) => value !== model["currentValue"])
  await client.call("session/set_config_option", { sessionId, configId: "model", value: other as string })
  const second = current(await client.call("session/set_config_option", { sessionId, configId: "reasoning_effort", value: "high" }))
  assert.deepEqual([second["mode"], second["model"], second["reasoning_effort"]], ["read-only", other, "high"])
  const resumed = (await client.call("session/resume", { sessionId, cwd: folder("cwd"), mcpServers: [] })) as JsonObject
  assert.equal((resumed["modes"] as JsonObject)["currentModeId"], "read-only")
  assert.equal(current(resumed)["model"], other)
  await client.stop()
})

test("the agent exits when its stdin closes even if an MCP server ignores SIGTERM", async () => {
  const client = new Client("claude", ["--scenario", toolScenario("stubborn"), "--assume-signed-in"], {})
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const opened = (await client.call("session/new", {
    cwd: folder("cwd"),
    mcpServers: [{ name: "stubborn", command: process.execPath, args: [fixture("stubborn-mcp.mjs")], env: [] }],
  })) as JsonObject
  await client.prompt(String(opened["sessionId"]), "call")
  const exited = new Promise((resolve) => client.child.once("exit", resolve))
  client.child.stdin?.end()
  await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error("agent still running")), 4000))])
})

test("login and logout refuse a file that holds anything besides the mock's own login", () => {
  const home = folder("claude-mixed")
  const file = join(home, ".credentials.json")
  const mixed = JSON.stringify({ mockAgents: { account: "a", method: "subscription", expiresAt: null, limited: false }, claudeAiOauth: { accessToken: "REAL" } })
  writeFileSync(file, mixed)
  const env = { CLAUDE_CONFIG_DIR: home }
  assert.equal(command("claude", ["auth", "login"], env).code, 2)
  assert.equal(command("claude", ["auth", "logout"], env).code, 2)
  assert.equal(readFileSync(file, "utf8"), mixed)
})

test("login refuses a login path that is a link, even a dangling one", () => {
  const home = folder("claude-link")
  const target = join(folder("elsewhere"), "real.json")
  symlinkSync(target, join(home, ".credentials.json"))
  const result = command("claude", ["auth", "login"], { CLAUDE_CONFIG_DIR: home })
  assert.equal(result.code, 2)
  assert.equal(existsSync(target), false)
})

async function webTurn(server: JsonObject): Promise<{ client: Client; sessionId: string }> {
  const client = new Client("claude", ["--scenario", scenarioFile({
    turns: [{ steps: [{ do: "tool", title: "Web", call: { server: "web", tool: "fetch", arguments: { page: 1 } } }, { do: "end" }] }],
  }), "--assume-signed-in"], {})
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const opened = (await client.call("session/new", { cwd: folder("cwd"), mcpServers: [server] })) as JsonObject
  return { client, sessionId: String(opened["sessionId"]) }
}

function lastToolUpdate(client: Client): JsonObject {
  return client.updates.at(-1)?.["update"] as JsonObject
}

for (const stream of [false, true]) {
  test(`a tool step calls a streamable HTTP MCP server (${stream ? "event stream" : "JSON"} answers) with its headers`, async () => {
    const server = await streamableServer({ stream })
    const { client, sessionId } = await webTurn({ type: "http", name: "web", url: server.url, headers: [{ name: "authorization", value: "Bearer test" }] })
    const result = (await client.prompt(sessionId, "go")) as JsonObject
    assert.equal(result["stopReason"], "end_turn")
    const last = lastToolUpdate(client)
    assert.equal(last["status"], "completed")
    assert.match(JSON.stringify(last["content"]), /web \{\\"page\\":1\}/)
    assert.deepEqual(server.seen.slice(0, 3).map((entry) => entry.method), ["initialize", "notifications/initialized", "tools/call"])
    assert.equal(server.seen[2]?.headers["authorization"], "Bearer test")
    assert.equal(server.seen[2]?.headers["mcp-session-id"], "session-1")
    await client.stop()
    assert.equal(server.seen.at(-1)?.method, "DELETE")
    await server.close()
  })
}

test("a tool step calls a legacy SSE MCP server through the endpoint it announces", async () => {
  const server = await legacySseServer()
  const { client, sessionId } = await webTurn({ type: "sse", name: "web", url: server.url, headers: [] })
  await client.prompt(sessionId, "go")
  const last = lastToolUpdate(client)
  assert.equal(last["status"], "completed")
  assert.match(JSON.stringify(last["content"]), /web \{\\"page\\":1\}/)
  assert.deepEqual(server.seen.map((entry) => entry.method), ["GET", "initialize", "notifications/initialized", "tools/call"])
  await client.stop()
  await server.close()
})

test("a cancel during an unanswered HTTP MCP call ends the turn as cancelled", async () => {
  const server = await streamableServer({ silentTools: true })
  const { client, sessionId } = await webTurn({ type: "http", name: "web", url: server.url, headers: [] })
  const turn = client.prompt(sessionId, "go")
  await new Promise((resolve) => setTimeout(resolve, 300))
  client.peer.notify("session/cancel", { sessionId })
  assert.deepEqual(await turn, { stopReason: "cancelled" })
  await client.stop()
  await server.close()
})

test("an HTTP MCP server that cannot be reached fails the tool call", async () => {
  const server = await streamableServer()
  await server.close()
  const { client, sessionId } = await webTurn({ type: "http", name: "web", url: server.url, headers: [] })
  assert.equal(((await client.prompt(sessionId, "go")) as JsonObject)["stopReason"], "end_turn")
  assert.equal(lastToolUpdate(client)["status"], "failed")
  await client.stop()
})

test("mock-agy signs in from the terminal, shows its tier and reports usage", async () => {
  const home = folder("agy-home")
  const env = { HOME: home }
  const out = new Client("antigravity", [], env)
  const init = (await out.call("initialize", { protocolVersion: 1, clientCapabilities: {} })) as JsonObject
  assert.deepEqual(init["agentInfo"], { name: "Antigravity ACP Server", version: "1.5.25" })
  const terminal = (init["authMethods"] as JsonObject[]).find((method) => method["id"] === "terminal-login")
  assert.deepEqual(terminal?.["args"], ["--login"])
  await assert.rejects(out.call("session/new", { cwd: folder("cwd"), mcpServers: [] }), (error: RpcError) => error.code === -32000)
  await assert.rejects(out.call("auth/status", {}), (error: RpcError) => error.code === -32601)
  await out.stop()
  assert.equal(command("agy", ["-p", "/usage", "--output-format", "json"], env).code, 1)

  assert.equal(command("agy", ["acp", "--login", "--account", "me@example.com"], env).code, 0, "acp --login signs in")
  const usage = command("agy", ["-p", "/usage", "--output-format", "json"], env)
  assert.equal(usage.code, 0, usage.stderr)
  const buckets = (JSON.parse(usage.stdout).command.data.groups as Array<{ buckets: Array<{ id: string; remaining_fraction: number }> }>).flatMap((group) => group.buckets)
  assert.deepEqual(buckets.map((bucket) => bucket.id), ["gemini-weekly", "gemini-5h", "3p-weekly", "3p-5h"])
  assert.ok(buckets.every((bucket) => bucket.remaining_fraction === 1))

  const signedIn = new Client("antigravity", [], env)
  await signedIn.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const opened = (await signedIn.call("session/new", { cwd: folder("cwd"), mcpServers: [] })) as JsonObject
  assert.equal(((opened["_meta"] as JsonObject)["antigravity"] as JsonObject)["tier"] !== undefined, true)
  const ids = (opened["configOptions"] as JsonObject[]).map((option) => option["id"])
  assert.deepEqual(ids, ["model", "thought_level", "mode"])
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.ok(signedIn.kinds().includes("usage_update"))
  await signedIn.call("logout", {})
  await assert.rejects(signedIn.call("session/new", { cwd: folder("cwd"), mcpServers: [] }), (error: RpcError) => error.code === -32000)
  await signedIn.stop()
})

test("a limited mock-agy login fails a turn with its quota error and shows no quota left", async () => {
  const env = { HOME: folder("agy-limited") }
  assert.equal(command("agy", ["acp", "--login", "--limited"], env).code, 0)
  const usage = JSON.parse(command("agy", ["-p", "/usage", "--output-format", "json"], env).stdout)
  assert.equal(usage.command.data.groups[0].buckets[0].remaining_fraction, 0)
  const client = new Client("antigravity", [], env)
  const sessionId = await client.start(folder("cwd"))
  await assert.rejects(client.prompt(sessionId, "hi"), (error: RpcError) => error.code === 429)
  await client.stop()
})

test("claude auth status answers as the CLI does for a provider chosen by the shell or the settings file", () => {
  const bare = folder("claude-provider-none")
  assert.equal(command("claude", ["auth", "status"], { CLAUDE_CONFIG_DIR: bare }).code, 1)
  const shell = command("claude", ["auth", "status", "--json"], { CLAUDE_CONFIG_DIR: bare, CLAUDE_CODE_USE_VERTEX: "1" })
  assert.equal(shell.code, 0)
  assert.deepEqual(JSON.parse(shell.stdout), { loggedIn: true, authMethod: "third_party", apiProvider: "vertex" })
  const configured = folder("claude-provider-settings")
  writeFileSync(join(configured, "settings.json"), JSON.stringify({ env: { CLAUDE_CODE_USE_BEDROCK: "1" } }))
  const file = command("claude", ["auth", "status", "--json"], { CLAUDE_CONFIG_DIR: configured })
  assert.equal(file.code, 0)
  assert.deepEqual(JSON.parse(file.stdout), { loggedIn: true, authMethod: "third_party", apiProvider: "bedrock" })
})

test("mock-codex runs on a custom provider whose key is set, while login status still says not logged in", async () => {
  const home = folder("codex-custom-provider")
  writeFileSync(
    join(home, "config.toml"),
    'model = "gpt-5.6-terra"\nmodel_provider = "corp"\n\n[model_providers.corp]\nname = "Corp"\nbase_url = "https://llm.corp.example/v1"\nenv_key = "CORP_KEY"\n',
  )
  const keyed = { CODEX_HOME: home, CORP_KEY: "secret" }
  assert.equal(command("codex", ["login", "status"], keyed).code, 1)
  const client = new Client("codex", [], keyed)
  const sessionId = await client.start(folder("cwd"))
  await client.prompt(sessionId, "hi")
  await client.stop()
  const unkeyed = new Client("codex", [], { CODEX_HOME: home })
  await unkeyed.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  await assert.rejects(unkeyed.call("session/new", { cwd: folder("cwd"), mcpServers: [] }))
  await unkeyed.stop()
})

test("the codex provider reader follows the selected profile and skips OpenAI-signed providers", () => {
  assert.deepEqual(selectedProvider('profile = "work"\n[profiles.work]\nmodel_provider = "corp"\n[model_providers.corp]\nenv_key = "K"\n'), { id: "corp", envKey: "K" })
  assert.equal(selectedProvider('model_provider = "openai"\n'), null)
  assert.equal(selectedProvider('model_provider = "corp"\n[model_providers.corp]\nrequires_openai_auth = true\n'), null)
  assert.equal(selectedProvider('model_provider = "amazon-bedrock"\n'), null)
})
