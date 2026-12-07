import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { once } from "node:events"
import test from "node:test"
import {
  crash,
  Agent,
  AgentMode,
  AgentError,
  ApprovalChoice,
  approvalOption,
  createAgent,
  callTool,
  reply,
  fail,
  mockApi,
  Peer,
  RpcError,
} from "../src/index.js"
import type { JsonObject } from "../src/engine/jsonrpc.js"

import { connect } from "./fixture-client.js"

for (const profile of Object.values(Agent)) {
  test(profile + " grants use one tool identity, and denial never enters MCP", async () => {
    await using agent = await createAgent(profile)
    const lookup = agent.tools.hold("lookup")
    let choice = ApprovalChoice.RejectOnce
    const client = await connect(agent, () => choice)
    const lookupStep = callTool("lookup", { query: "same" }, { requireApproval: true })
    agent.next(lookupStep, reply("unexpected"))
    assert.deepEqual(await client.prompt("deny"), { stopReason: "end_turn" })
    assert.equal(lookup.calls.length, 0)
    assert.ok(!JSON.stringify(client.updates).includes("unexpected"))
    choice = profile === Agent.Antigravity ? ApprovalChoice.AllowOnce : ApprovalChoice.AllowAlways
    for (const text of ["first", "again"]) {
      agent.next(lookupStep, reply(text))
      const turn = client.prompt(text)
      const call = await lookup.called()
      if (text === "first" || profile === Agent.Antigravity)
        assert.equal(client.permissions.at(-1)?.toolCallId, call.toolCallId)
      await call.resolve("secret-" + text)
      assert.deepEqual(await turn, { stopReason: "end_turn" })
      assert.ok(
        client.updates.some((u) => u.toolCallId === call.toolCallId && JSON.stringify(u).includes("secret-" + text)),
      )
    }
    assert.equal(client.permissions.length, profile === Agent.Antigravity ? 3 : 2)
    await assert.rejects(client.prompt("missing turn"), /Exhausted turn queue.*missing turn/)
  })
  test(profile + " quota follows the pinned ACP outcome and recovers", async () => {
    await using agent = await createAgent(profile)
    const client = await connect(agent)
    agent.next(fail(AgentError.UsageLimit))
    agent.next(reply("recovered"))
    if (profile === Agent.Antigravity) {
      assert.deepEqual(await client.prompt("quota"), { stopReason: "end_turn" })
      assert.match(JSON.stringify(client.updates), /RESOURCE_EXHAUSTED/)
    } else {
      const data = { claude: "rate_limit", codex: "usageLimitExceeded", opencode: "APIError", kiro: "viewUsage" }
      await assert.rejects(
        client.prompt("quota"),
        (e) => e instanceof RpcError && JSON.stringify(e.data).includes(data[profile]),
      )
    }
    await client.prompt("recovery")
    assert.match(JSON.stringify(client.updates.at(-1)), /recovered/)
  })
  test(profile + " cancellation before approval and during execution", async () => {
    await using agent = await createAgent(profile)
    const lookup = agent.tools.hold("lookup")
    let pending = true
    let observed!: () => void
    const asked = new Promise<void>((resolve) => {
      observed = resolve
    })
    const client = await connect(agent, async () => {
      if (pending) {
        observed()
        await new Promise(() => {})
      }
      return ApprovalChoice.AllowOnce
    })
    const step = callTool("lookup", {}, { requireApproval: true })
    agent.next(step)
    const first = client.prompt("first")
    await asked
    client.stop()
    assert.deepEqual(await first, { stopReason: "cancelled" })
    assert.equal(lookup.calls.length, 0)
    pending = false
    agent.next(step)
    const second = client.prompt("second")
    await lookup.called()
    client.stop()
    assert.deepEqual(await second, { stopReason: "cancelled" })
    assert.equal(lookup.calls.length, 1)
    const finalStatus = profile === Agent.Claude ? "pending" : profile === Agent.Codex ? "in_progress" : "failed"
    for (const approval of client.permissions) {
      assert.equal(client.updates.filter(u => u.toolCallId === approval.toolCallId && u.status).at(-1)?.status,finalStatus)
    }
    const forwarded = [Agent.Claude, Agent.OpenCode, Agent.Antigravity].includes(profile)
    if (forwarded) await agent.tools.waitForCancellation(lookup.calls[0]!.toolCallId)
    assert.equal(
      agent.tools.notifications.some((n) => n.method === "notifications/cancelled"),
      forwarded,
    )
    agent.next(reply("third"))
    await client.prompt("third")
    assert.match(JSON.stringify(client.updates.at(-1)), /third/)
  })
}

test("late result retains the cancelled ID while the next lookup is held", async () => {
  await using agent = await createAgent(Agent.Claude)
  const lookup = agent.tools.hold("lookup"),
    client = await connect(agent)
  agent.next(callTool("lookup", { query: "old" }))
  const first = client.prompt("old"),
    old = await lookup.called()
  const memory = old.growMemory({ stepMiB: 2, everyMs: 5, upToMiB: 8 })
  await memory.waitForMiB(6)
  client.stop()
  assert.deepEqual(await first, { stopReason: "cancelled" })
  agent.next(callTool("lookup", { query: "live" }), reply("finished"))
  const second = client.prompt("new"),
    live = await lookup.called()
  assert.notEqual(old.toolCallId, live.toolCallId)
  await old.sendLateResult("late")
  await assert.rejects(old.sendLateResult("duplicate"))
  await live.resolve("live")
  await second
  assert.ok(
    client.updates.some((u) => u.toolCallId === old.toolCallId && JSON.stringify(u.content ?? null).includes("late")),
  )
  assert.ok(
    client.updates.some((u) => u.toolCallId === live.toolCallId && JSON.stringify(u.content ?? null).includes("live")),
  )
})

test("HTTP fixture records retries, exhaustion and unmatched requests", async () => {
  await using api = await mockApi()
  const route = api.post("/lookup")
  route.next({ status: 429, headers: { "retry-after": "0" } })
  route.next({ chunks: ["one", "two"] })
  const run = () => fetch(api.url + "/lookup", { method: "POST", body: JSON.stringify({ query: "input" }) })
  assert.equal((await run()).status, 429)
  assert.equal(await (await run()).text(), "onetwo")
  assert.deepEqual(
    route.calls.map((c) => c.json),
    [{ query: "input" }, { query: "input" }],
  )
  assert.equal((await run()).status, 409)
  assert.equal((await fetch(api.url + "/other")).status, 404)
})

test("crash preserves its exit code and disposing a fixture closes outstanding waits", async () => {
  await using agent = await createAgent(Agent.OpenCode)
  const pending = agent.tools.hold("lookup").called()
  const rejected = assert.rejects(pending, /closed/)
  agent.next(crash({ exitCode: 17 }))
  const child = spawn(agent.launch.command, agent.launch.args)
  const exited = once(child, "exit")
  const peer = new Peer(child.stdout, child.stdin)
  const session = (await peer.request("session/new", { cwd: agent.workspace, mcpServers: [] }).result) as JsonObject
  await assert.rejects(
    peer.request("session/prompt", { sessionId: session.sessionId!, prompt: [] }).result,
    /connection closed/,
  )
  assert.equal((await exited)[0], 17)
  await Promise.all([agent.close(), agent.close()])
  await rejected
  assert.equal(existsSync(agent.workspace), false)
})

test("a held HTTP stream disconnects after its first chunk", async () => {
  await using api = await mockApi()
  api.get("/slow").next({ chunks: ["first"], delayMs: 10, disconnect: true })
  const response = await fetch(api.url + "/slow?page=1")
  const reader = response.body!.getReader()
  assert.equal(new TextDecoder().decode((await reader.read()).value), "first")
  await assert.rejects(reader.read())
  assert.equal(api.calls[0]?.url, "/slow?page=1")
})

test("same-name calls in independent sessions share the process memory cap", async () => {
  await using agent = await createAgent(Agent.OpenCode)
  const lookup = agent.tools.hold("lookup"),
    first = await connect(agent)
  const other = (await first.request("session/new", { cwd: agent.workspace, mcpServers: [agent.tools.server] })) as {
    sessionId: string
  }
  const step = callTool("lookup", {})
  agent.next(step)
  agent.next(step)
  const one = first.prompt("one"),
    old = await lookup.called()
  await old.growMemory({ stepMiB: 1, everyMs: 1000, upToMiB: 200 }).waitForMiB(0)
  const two = first.request("session/prompt", { sessionId: other.sessionId, prompt: [{ type: "text", text: "two" }] })
  const live = await lookup.called()
  await assert.rejects(live.growMemory({ stepMiB: 1, everyMs: 10, upToMiB: 100 }).waitForMiB(1), /budget/)
  const late = old.sendLateResult("late")
  first.stop()
  assert.equal(((await one) as JsonObject).stopReason, "cancelled")
  await late
  await live.growMemory({ stepMiB: 1, everyMs: 5, upToMiB: 100 }).waitForMiB(1)
  await live.resolve("done")
  await two
})

test("a fixture rejects an unavailable approval and incompatible scripting levels", async () => {
  assert.throws(
    () => approvalOption([{ kind: "allow_once", optionId: "allow" }], ApprovalChoice.AllowAlways),
    /Offered.*allow_once/,
  )
  await using agent = await createAgent(Agent.Codex)
  assert.throws(() => agent.next(fail(AgentError.Throttled)), /Unsupported codex/)
  assert.throws(() => agent.model.next(reply("wrong mode")), /CLI mode/)
  await using cli = await createAgent(Agent.Claude, {
    mode: AgentMode.Cli,
    executable: { command: process.execPath, args: [] },
  })
  cli.model.next(reply("one request"))
  assert.throws(() => cli.next(reply("whole turn")), /Choose turn or model/)
})
