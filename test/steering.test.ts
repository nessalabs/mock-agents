import assert from "node:assert/strict"
import { test } from "node:test"
import type { Json, JsonObject } from "../src/engine/jsonrpc.js"
import { RpcError } from "../src/engine/jsonrpc.js"
import { Client, command, folder, scenarioFile } from "./client.js"

function signedIn(agent: "claude" | "codex"): NodeJS.ProcessEnv {
  const home = folder(`${agent}-home`)
  const env = agent === "claude" ? { CLAUDE_CONFIG_DIR: home } : { CODEX_HOME: home }
  const result = command(agent, agent === "claude" ? ["auth", "login"] : ["login"], env)
  assert.equal(result.code, 0, result.stderr)
  return env
}

const SCENARIO = {
  turns: [
    { when: "wait", steps: [{ do: "text", chunks: ["Waiting"] }, { do: "wait-cancel" }] },
    { when: "ask", steps: [{ do: "permission", title: "Run", allow: [{ do: "text", chunks: ["Allowed"] }, { do: "end" }] }] },
    { when: "late", steps: [{ do: "text", chunks: ["Late reply"] }, { do: "end" }] },
  ],
}

function steer(client: Client, sessionId: string, text: string): Promise<Json> {
  return client.call("_session/steering", {
    sessionId,
    prompt: [{ type: "text", text }],
    _meta: { steering: { idleBehavior: "promptRequired" } },
  })
}

function texts(client: Client): string[] {
  return client.updates.flatMap((params) => {
    const update = params["update"] as JsonObject
    if (update["sessionUpdate"] !== "agent_message_chunk") return []
    return [String((update["content"] as JsonObject)["text"])]
  })
}

const settle = (ms = 80): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

for (const agent of ["claude", "codex"] as const) {
  test(`${agent}: a steer joins the running turn and that turn answers it`, async () => {
    const client = new Client(agent, ["--scenario", scenarioFile(SCENARIO)], signedIn(agent))
    const sessionId = await client.start(folder("cwd"))
    const waiting = client.prompt(sessionId, "wait")
    await settle()
    assert.deepEqual(await steer(client, sessionId, "also this"), { outcome: "injected" })
    assert.ok(texts(client).includes("Steered: also this"))
    client.peer.notify("session/cancel", { sessionId })
    assert.deepEqual(await waiting, { stopReason: "cancelled" })
    await client.stop()
  })
}

test("claude: a steer with no running turn is answered promptRequired and runs nothing", async () => {
  const client = new Client("claude", ["--scenario", scenarioFile(SCENARIO)], signedIn("claude"))
  const sessionId = await client.start(folder("cwd"))
  await settle()
  const before = client.updates.length
  assert.deepEqual(await steer(client, sessionId, "late"), { outcome: "promptRequired", reason: "noRunningTurn" })
  await settle()
  assert.equal(client.updates.length, before)
  await client.stop()
})

test("codex: a steer with no running turn starts a turn of its own that no prompt owns", async () => {
  const client = new Client("codex", ["--scenario", scenarioFile(SCENARIO)], signedIn("codex"))
  const sessionId = await client.start(folder("cwd"))
  assert.deepEqual(await steer(client, sessionId, "late"), { outcome: "startedNewTurn" })
  await settle()
  assert.ok(texts(client).includes("Late reply"), "the detached turn writes its reply")
  await client.stop()
})

test("claude: a steer during a review waits for it; a cancel then runs it as a turn of its own", async () => {
  const client = new Client("claude", ["--scenario", scenarioFile(SCENARIO)], signedIn("claude"))
  const sessionId = await client.start(folder("cwd"))
  let release: (answer: Json) => void = () => {}
  client.permission = () => new Promise((resolve) => (release = resolve))
  const answered = client.prompt(sessionId, "ask")
  await settle()
  assert.deepEqual(await steer(client, sessionId, "held"), { outcome: "injected" })
  assert.ok(!texts(client).includes("Steered: held"), "nothing is said while the review is open")
  release({ outcome: { outcome: "selected", optionId: "allow_once" } })
  assert.deepEqual(await answered, { stopReason: "end_turn" })
  assert.ok(texts(client).includes("Steered: held"), "the held steer is answered once the review is")

  client.permission = () => new Promise(() => {})
  const cancelled = client.prompt(sessionId, "ask")
  await settle()
  assert.deepEqual(await steer(client, sessionId, "late"), { outcome: "injected" })
  client.peer.notify("session/cancel", { sessionId })
  assert.deepEqual(await cancelled, { stopReason: "cancelled" })
  await settle()
  assert.ok(texts(client).includes("Late reply"), "the held steer runs after the cancel")
  await client.stop()
})

test("an agent that advertises no steering refuses the method", async () => {
  const client = new Client("opencode", [], { MOCK_AGENTS_ASSUME_SIGNED_IN: "1" })
  const sessionId = await client.start(folder("cwd"))
  await assert.rejects(steer(client, sessionId, "x"), (error: RpcError) => error.code === -32601)
  await client.stop()
})
