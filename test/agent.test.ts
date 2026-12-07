import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import type { JsonObject } from "../src/engine/jsonrpc.js"
import { RpcError } from "../src/engine/jsonrpc.js"
import { Client, command, fixture, folder, scenarioFile } from "./client.js"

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
    authStatus: { kind: "subscription", label: "work@example.com" },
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
    assert.deepEqual(error.data, { codexErrorInfo: "usageLimitExceeded" })
    return true
  })
  await limited.stop()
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
  await assert.rejects(client.call("session/new", { cwd: folder("cwd"), mcpServers: [] }))
  await client.stop()
})

test("a scenario with an unknown step is refused before anything runs", () => {
  const result = command("claude", ["acp", "--scenario", scenarioFile({ turns: [{ steps: [{ do: "dance" }] }] })], {})
  assert.equal(result.code, 2)
  assert.match(result.stderr, /unknown step "dance"/)
})

test("every shipped fixture parses", () => {
  for (const name of ["text-reply.json", "tour.json"]) {
    const file = new URL(`../../fixtures/${name}`, import.meta.url)
    const result = command("claude", ["acp", "--scenario", file.pathname], {})
    assert.doesNotMatch(result.stderr, /step|turn/, `${name}: ${result.stderr}`)
  }
})
