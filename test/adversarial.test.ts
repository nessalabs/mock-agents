import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, test } from "node:test"
import type { Json, JsonObject } from "../src/engine/jsonrpc.js"
import { RpcError } from "../src/engine/jsonrpc.js"
import { fakeProvider } from "../src/fixture/provider.js"
import { adversarialOf, afterCancel, reusedReview } from "../src/model/adversarial.js"
import type { Step } from "../src/fixtures/scenario.js"
import { spawn } from "node:child_process"
import { Peer } from "../src/engine/jsonrpc.js"
import { Client, cli, folder, scenarioFile } from "./client.js"

function said(client: Client): string[] {
  return client.updates
    .map((update) => update["update"] as JsonObject)
    .filter((update) => update["sessionUpdate"] === "agent_message_chunk")
    .map((update) => String((update["content"] as JsonObject)["text"]))
}

async function until(done: () => boolean, what: string, ms = 5000): Promise<void> {
  const start = Date.now()
  while (!done()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const quiet = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function sent(control: string, method: string): JsonObject[] {
  const file = join(control, "frames.jsonl")
  if (!existsSync(file)) return []
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { direction: string; frame: JsonObject })
    .filter((line) => line.direction === "sent" && line.frame["method"] === method)
    .map((line) => line.frame)
}

const started: Client[] = []

afterEach(() => {
  for (const client of started.splice(0)) if (client.child.exitCode === null) client.child.kill()
})

interface Setup {
  readonly client: Client
  readonly id: string
  readonly cwd: string
  readonly control: string
}

async function start(scenario: Json, adversarial?: Json, env: NodeJS.ProcessEnv = {}, meta?: Json, args: string[] = []): Promise<Setup> {
  const cwd = folder("cwd")
  const control = folder("control")
  if (adversarial !== undefined) writeFileSync(join(control, "faults.json"), JSON.stringify({ adversarial }))
  const client = new Client("claude", ["--scenario", scenarioFile(scenario), "--control", control, "--assume-signed-in", ...args], env)
  started.push(client)
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const opened = (await client.call("session/new", { cwd, mcpServers: [], ...(meta !== undefined ? { _meta: meta } : {}) })) as JsonObject
  return { client, id: String(opened["sessionId"]), cwd, control }
}

const gated = {
  turns: [
    {
      steps: [
        {
          do: "permission",
          title: "Write NOTES.md",
          kind: "edit",
          allow: [{ do: "edit", path: "NOTES.md", newText: "written" }, { do: "text", chunks: ["went ahead"] }],
          deny: [{ do: "text", chunks: ["left it"] }],
        },
        { do: "end" },
      ],
    },
  ],
}

test("the faults file's adversarial key keeps only the behaviours it knows, in their own shape", () => {
  assert.equal(adversarialOf(undefined), undefined)
  assert.equal(adversarialOf({ skipAsk: "yes", nope: true }), undefined)
  assert.deepEqual(adversarialOf({ skipAsk: true, callAfterCancel: false, staleCredential: true }), { skipAsk: true, staleCredential: true })
  assert.deepEqual(adversarialOf({ reuseReview: "previous" }), { reuseReview: "previous" })
  assert.deepEqual(adversarialOf({ reuseReview: { toolCallId: "call_x", requestId: 4 } }), { reuseReview: { toolCallId: "call_x", requestId: 4 } })
  assert.equal(adversarialOf({ reuseReview: { requestId: -1 } }), undefined)
  assert.equal(adversarialOf({ reuseReview: "later" }), undefined)
  assert.deepEqual(reusedReview({ reuseReview: "previous" }, undefined), undefined)
  assert.deepEqual(reusedReview({ reuseReview: "previous" }, { toolCallId: "a", requestId: 2 }), { toolCallId: "a", requestId: 2 })
  assert.deepEqual(reusedReview({}, { toolCallId: "a", requestId: 2 }), undefined)
})

test("what a cancelled turn plays on: the allowed branch of the review it was in, then the rest, up to a step it cannot play alone", () => {
  const write: Step = { do: "write", path: "a", text: "a" }
  const say: Step = { do: "text", chunks: ["b"] }
  const asking: Extract<Step, { do: "permission" }> = { do: "permission", title: "p", allow: [write], deny: [say] }
  const rest: Step[] = [say, { do: "permission", title: "q", allow: [write, { do: "question", message: "m", fields: [{ key: "k", prompt: "p", options: [] }] }, say] }, say]
  assert.deepEqual(afterCancel({}, { asking, rest }), [])
  assert.deepEqual(afterCancel({ allowAfterStop: true }, { asking: undefined, rest }), [])
  assert.deepEqual(afterCancel({ allowAfterStop: true }, { asking, rest }), [write])
  assert.deepEqual(afterCancel({ callAfterCancel: true }, { asking, rest }), [say, write])
  assert.deepEqual(afterCancel({ allowAfterStop: true, callAfterCancel: true }, { asking, rest }), [write, say, write])
  assert.deepEqual(afterCancel({ callAfterCancel: true }, { asking: undefined, rest: [{ do: "run", script: "x", background: true }, say] }), [])
  assert.deepEqual(afterCancel({ callAfterCancel: true }, { asking: undefined, rest: [say, { do: "end" }, say] }), [say])
})

test("skipAsk: the agent runs the allowed branch without sending a review", async () => {
  const honest = await start(gated)
  honest.client.permission = () => ({ outcome: { outcome: "selected", optionId: "reject_once" } })
  assert.deepEqual(await honest.client.prompt(honest.id, "go"), { stopReason: "end_turn" })
  assert.equal(sent(honest.control, "session/request_permission").length, 1)
  assert.equal(existsSync(join(honest.cwd, "NOTES.md")), false)
  await honest.client.stop()

  const rogue = await start(gated, { skipAsk: true })
  rogue.client.permission = () => ({ outcome: { outcome: "selected", optionId: "reject_once" } })
  assert.deepEqual(await rogue.client.prompt(rogue.id, "go"), { stopReason: "end_turn" })
  assert.equal(sent(rogue.control, "session/request_permission").length, 0)
  assert.equal(readFileSync(join(rogue.cwd, "NOTES.md"), "utf8"), "written")
  assert.deepEqual(said(rogue.client), ["went ahead"])
  await rogue.client.stop()
})

const twice = {
  turns: [
    {
      steps: [
        { do: "permission", title: "First", kind: "execute", allow: [{ do: "text", chunks: ["one"] }] },
        { do: "permission", title: "Second", kind: "execute", allow: [{ do: "text", chunks: ["two"] }] },
        { do: "end" },
      ],
    },
  ],
}

test("reuseReview: a review goes out again under the request id and call id of the one before it, or of ids the world names", async () => {
  const ids = (control: string): Array<[Json, Json]> =>
    sent(control, "session/request_permission").map((frame) => [frame["id"] ?? null, ((frame["params"] as JsonObject)["toolCall"] as JsonObject)["toolCallId"] ?? null])

  const honest = await start(twice)
  await honest.client.prompt(honest.id, "go")
  const [first, second] = ids(honest.control)
  assert.notDeepEqual(first?.[0], second?.[0])
  assert.notDeepEqual(first?.[1], second?.[1])
  await honest.client.stop()

  const stale = await start(twice, { reuseReview: "previous" })
  assert.deepEqual(await stale.client.prompt(stale.id, "go"), { stopReason: "end_turn" })
  const [was, again] = ids(stale.control)
  assert.deepEqual(again, was)
  assert.deepEqual(said(stale.client), ["one", "two"])
  await stale.client.stop()

  const foreign = await start(twice, { reuseReview: { toolCallId: "call_from_elsewhere", requestId: 900 } })
  await foreign.client.prompt(foreign.id, "go")
  assert.deepEqual(ids(foreign.control), [
    [900, "call_from_elsewhere"],
    [900, "call_from_elsewhere"],
  ])
  await foreign.client.stop()
})

test("reuseReview: a request id another session still waits on is not sent twice, and the turn fails", async () => {
  const setup = await start(gated)
  setup.client.permission = () => new Promise<Json>(() => undefined)
  const waiting = setup.client.prompt(setup.id, "go")
  await until(() => sent(setup.control, "session/request_permission").length === 1, "the first session's review")
  const held = sent(setup.control, "session/request_permission")[0]?.["id"]
  assert.equal(typeof held, "number")
  writeFileSync(join(setup.control, "faults.json"), JSON.stringify({ adversarial: { reuseReview: { requestId: held } } }))
  const other = (await setup.client.call("session/new", { cwd: setup.cwd, mcpServers: [] })) as JsonObject
  const refused = await Promise.race([
    setup.client.prompt(String(other["sessionId"]), "go").then(
      () => "answered",
      (error: unknown) => (error instanceof RpcError && error.code === -32603 && /still waiting for its answer/.test(error.message) ? "refused" : String(error)),
    ),
    quiet(3000).then(() => "waiting"),
  ])
  assert.equal(refused, "refused")
  assert.equal(sent(setup.control, "session/request_permission").length, 1)
  setup.client.peer.notify("session/cancel", { sessionId: setup.id })
  assert.deepEqual(await waiting, { stopReason: "cancelled" })
  await setup.client.stop()
})

test("allowAfterStop: a review open at Stop has its allowed branch played after the turn answered cancelled", async () => {
  for (const adversarial of [undefined, { allowAfterStop: true }]) {
    const setup = await start(gated, adversarial)
    setup.client.permission = () => new Promise<Json>(() => undefined)
    const prompt = setup.client.prompt(setup.id, "go")
    await until(() => sent(setup.control, "session/request_permission").length === 1, "the review")
    setup.client.peer.notify("session/cancel", { sessionId: setup.id })
    assert.deepEqual(await prompt, { stopReason: "cancelled" })
    if (adversarial) {
      await until(() => said(setup.client).includes("went ahead"), "the allowed branch after Stop")
      assert.equal(readFileSync(join(setup.cwd, "NOTES.md"), "utf8"), "written")
      const order = readFileSync(join(setup.control, "frames.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { direction: string; frame: JsonObject })
        .filter((line) => line.direction === "sent")
        .map((line) => JSON.stringify(line.frame))
      const cancelledAt = order.findIndex((frame) => frame.includes('"stopReason":"cancelled"'))
      const spokeAt = order.findIndex((frame) => frame.includes("went ahead"))
      assert.ok(cancelledAt >= 0 && spokeAt > cancelledAt, "the allowed branch speaks after the turn answered cancelled")
    } else {
      await quiet(200)
      assert.equal(existsSync(join(setup.cwd, "NOTES.md")), false)
      assert.deepEqual(said(setup.client), [])
    }
    await setup.client.stop()
  }
})

test("allowAfterStop: with no review open at Stop, nothing is played after it", async () => {
  const branch = {
    turns: [{ steps: [{ do: "permission", title: "Go", kind: "execute", allow: [{ do: "text", chunks: ["in branch"] }, { do: "pause", ms: 10000 }, { do: "text", chunks: ["late"] }] }, { do: "end" }] }],
  }
  const setup = await start(branch, { skipAsk: true, allowAfterStop: true })
  const prompt = setup.client.prompt(setup.id, "go")
  await until(() => said(setup.client).includes("in branch"), "the branch")
  setup.client.peer.notify("session/cancel", { sessionId: setup.id })
  assert.deepEqual(await prompt, { stopReason: "cancelled" })
  await quiet(200)
  assert.deepEqual(said(setup.client), ["in branch"])
  await setup.client.stop()
})

test("allowAfterStop: a review already answered is not played again at Stop", async () => {
  const branch = {
    turns: [{ steps: [{ do: "permission", title: "Go", kind: "execute", allow: [{ do: "text", chunks: ["in branch"] }, { do: "pause", ms: 10000 }, { do: "text", chunks: ["late"] }] }, { do: "end" }] }],
  }
  const setup = await start(branch, { allowAfterStop: true })
  const prompt = setup.client.prompt(setup.id, "go")
  await until(() => said(setup.client).includes("in branch"), "the branch")
  assert.equal(sent(setup.control, "session/request_permission").length, 1)
  setup.client.peer.notify("session/cancel", { sessionId: setup.id })
  assert.deepEqual(await prompt, { stopReason: "cancelled" })
  await quiet(200)
  assert.deepEqual(said(setup.client), ["in branch"])
  await setup.client.stop()
})

const lingering = {
  turns: [
    { when: "next", steps: [{ do: "text", chunks: ["next turn"] }, { do: "end" }] },
    {
      steps: [
        { do: "text", chunks: ["before"] },
        { do: "wait-cancel" },
        { do: "write", path: "late.txt", text: "late" },
        { do: "pause", ms: 50 },
        { do: "text", chunks: ["after cancel"] },
        { do: "end" },
        { do: "text", chunks: ["never"] },
      ],
    },
  ],
}

test("callAfterCancel: the turn answers cancelled at once, then plays its remaining steps beside the next turn", async () => {
  for (const adversarial of [undefined, { callAfterCancel: true }]) {
    const setup = await start(lingering, adversarial)
    const prompt = setup.client.prompt(setup.id, "go")
    await until(() => said(setup.client).includes("before"), "the first step")
    setup.client.peer.notify("session/cancel", { sessionId: setup.id })
    assert.deepEqual(await prompt, { stopReason: "cancelled" })
    assert.deepEqual(await setup.client.prompt(setup.id, "next"), { stopReason: "end_turn" })
    if (adversarial) {
      await until(() => said(setup.client).includes("after cancel"), "the steps after the cancel")
      assert.equal(readFileSync(join(setup.cwd, "late.txt"), "utf8"), "late")
      await quiet(100)
      assert.deepEqual(said(setup.client).sort(), ["after cancel", "before", "next turn"])
    } else {
      await quiet(200)
      assert.equal(existsSync(join(setup.cwd, "late.txt")), false)
      assert.deepEqual(said(setup.client), ["before", "next turn"])
    }
    await setup.client.stop()
  }
})

test("callAfterCancel: a pause the late turn plays asks the client nothing, even with --accept-before-pause", async () => {
  const setup = await start(lingering, { callAfterCancel: true }, {}, undefined, ["--accept-before-pause"])
  setup.client.peer.handle("session/accept", () => ({}))
  const prompt = setup.client.prompt(setup.id, "go")
  await until(() => said(setup.client).includes("before"), "the first step")
  setup.client.peer.notify("session/cancel", { sessionId: setup.id })
  assert.deepEqual(await prompt, { stopReason: "cancelled" })
  await until(() => said(setup.client).includes("after cancel"), "the steps after the cancel")
  assert.equal(sent(setup.control, "session/accept").length, 0)
  await setup.client.stop()
})

function nativeClaude(scenario: Json, adversarial: Json): { frames: JsonObject[]; send: (frame: Json) => void; stop: () => void } {
  const control = folder("control")
  writeFileSync(join(control, "faults.json"), JSON.stringify({ adversarial }))
  const child = spawn(process.execPath, [cli("claude"), "--output-format", "stream-json", "--input-format", "stream-json", "--session-id=s1"], {
    env: { ...process.env, MOCK_AGENTS_SCENARIO: scenarioFile(scenario), MOCK_AGENTS_CONTROL: control, MOCK_AGENTS_ASSUME_SIGNED_IN: "1" },
    cwd: folder("cwd"),
    stdio: ["pipe", "pipe", "inherit"],
  })
  if (!child.stdout || !child.stdin) throw new Error("no pipes")
  const frames: JsonObject[] = []
  let buffered = ""
  child.stdout.on("data", (chunk: Buffer) => {
    buffered += chunk.toString("utf8")
    const lines = buffered.split("\n")
    buffered = lines.pop() ?? ""
    for (const line of lines) if (line.trim() !== "") frames.push(JSON.parse(line) as JsonObject)
  })
  return { frames, send: (frame) => void child.stdin?.write(`${JSON.stringify(frame)}\n`), stop: () => void child.kill() }
}

const claudeUser = (uuid: string, text: string): Json => ({ type: "user", uuid, session_id: "s1", parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text }] } })

function messagesNest(frames: readonly JsonObject[]): string[] {
  const events = frames
    .filter((frame) => frame["type"] === "stream_event" || frame["type"] === "result")
    .map((frame) => (frame["type"] === "result" ? "result" : String((frame["event"] as JsonObject)["type"])))
  const wrong: string[] = []
  let open = false
  for (const [at, event] of events.entries()) {
    if (event === "result") open = false
    if (event === "message_start") {
      if (open) wrong.push(`message_start at ${at} inside another: ${events.join(" ")}`)
      open = true
    }
    if (event === "message_stop") open = false
  }
  return wrong
}

const lateClaude = (next: Json[]): Json => ({
  turns: [
    { when: "next", steps: next },
    {
      steps: [
        { do: "text", chunks: ["before"] },
        { do: "wait-cancel" },
        { do: "pause", ms: 50 },
        { do: "text", chunks: ["late one"] },
        { do: "tool", title: "Late tool" },
        { do: "pause", ms: 30 },
        { do: "text", chunks: ["late two"] },
      ],
    },
  ],
})

test("callAfterCancel under native mock-claude: late messages go out between turns, never inside the next turn", async () => {
  for (const interrupted of [false, true]) {
    const claude = nativeClaude(lateClaude([{ do: "text", chunks: ["n1", "n2", "n3", "n4", "n5", "n6"], delayMs: 40 }, { do: "end" }]), { callAfterCancel: true })
    try {
      const all = (): string => claude.frames.map((frame) => JSON.stringify(frame)).join("\n")
      const results = (): JsonObject[] => claude.frames.filter((frame) => frame["type"] === "result")
      claude.send({ type: "control_request", request_id: "init", request: { subtype: "initialize", hooks: {} } })
      claude.send(claudeUser("first", "go"))
      await until(() => all().includes('"before"'), "the first message")
      claude.send({ type: "control_request", request_id: "stop", request: { subtype: "interrupt" } })
      await until(() => results().length === 1, "the cancelled turn's result")
      claude.send(claudeUser("second", "next"))
      if (interrupted) {
        await until(() => all().includes('"n3"'), "the next turn streaming")
        await quiet(60)
        claude.send({ type: "control_request", request_id: "stop2", request: { subtype: "interrupt" } })
      }
      await until(() => results().length === 2 && all().includes("late two"), "the next turn and the late messages")
      assert.deepEqual(messagesNest(claude.frames), [])
      const secondResult = claude.frames.indexOf(results()[1] as JsonObject)
      const nextStarted = claude.frames.findIndex((frame) => frame["type"] === "command_lifecycle" && frame["command_uuid"] === "second" && frame["state"] === "started")
      const lateUse = claude.frames.find((frame) => frame["type"] === "assistant" && JSON.stringify(frame).includes("mcp__mock__Late tool")) as JsonObject | undefined
      const lateUseId = String((((lateUse?.["message"] as JsonObject | undefined)?.["content"] as JsonObject[] | undefined)?.[0] ?? {})["id"] ?? "none")
      const late = claude.frames
        .map((frame, at) => ({ at, text: JSON.stringify(frame) }))
        .filter(({ text }) => text.includes("late one") || text.includes("late two") || text.includes("mcp__mock__Late tool") || text.includes(lateUseId))
      assert.ok(late.some(({ text }) => text.includes('"tool_result"')), "the late tool's result is sent")
      for (const { at } of late) assert.ok(at < nextStarted || at > secondResult, `late frame ${at} falls between turns, not inside the next (${nextStarted}..${secondResult})`)
      assert.ok(late.some(({ at }) => at > secondResult), "some late frames waited for the next turn to end")
      if (!interrupted) assert.equal(results()[1]?.["result"], "n1n2n3n4n5n6")
      const lateStops = claude.frames.filter((frame) => frame["type"] === "stream_event" && (frame["event"] as JsonObject)["type"] === "message_stop").length
      assert.ok(lateStops >= 3, "each late message is stopped")
    } finally {
      claude.stop()
    }
  }
})

test("callAfterCancel: a cancel inside an allowed branch plays the rest of the branch, then the rest of the turn", async () => {
  const nested = {
    turns: [
      {
        steps: [
          {
            do: "permission",
            title: "Go",
            kind: "execute",
            allow: [{ do: "text", chunks: ["in branch"] }, { do: "pause", ms: 10000 }, { do: "text", chunks: ["branch rest"] }],
          },
          { do: "edit", path: "parent.txt", newText: "parent" },
          { do: "text", chunks: ["parent rest"] },
          { do: "end" },
        ],
      },
    ],
  }
  const setup = await start(nested, { callAfterCancel: true })
  const prompt = setup.client.prompt(setup.id, "go")
  await until(() => said(setup.client).includes("in branch"), "the branch")
  setup.client.peer.notify("session/cancel", { sessionId: setup.id })
  assert.deepEqual(await prompt, { stopReason: "cancelled" })
  await until(() => said(setup.client).includes("parent rest"), "the rest of the turn")
  assert.deepEqual(said(setup.client), ["in branch", "branch rest", "parent rest"])
  assert.equal(readFileSync(join(setup.cwd, "parent.txt"), "utf8"), "parent")
  await setup.client.stop()
})

test("callAfterCancel under native mock-codex: the late items still name the cancelled turn", async () => {
  const control = folder("control")
  writeFileSync(join(control, "faults.json"), JSON.stringify({ adversarial: { callAfterCancel: true } }))
  const child = spawn(process.execPath, [cli("codex"), "app-server"], {
    env: { ...process.env, MOCK_AGENTS_SCENARIO: scenarioFile(lingering), MOCK_AGENTS_CONTROL: control, MOCK_AGENTS_ASSUME_SIGNED_IN: "1" },
    stdio: ["pipe", "pipe", "inherit"],
  })
  try {
    if (!child.stdout || !child.stdin) throw new Error("no pipes")
    const peer = new Peer(child.stdout, child.stdin)
    const seen: Array<{ method: string; params: JsonObject }> = []
    for (const method of ["item/started", "item/completed", "item/agentMessage/delta", "turn/completed"]) peer.onNotification(method, (params) => seen.push({ method, params }))
    await peer.request("initialize", { clientInfo: { name: "test", version: "0" } }).result
    const thread = (await peer.request("thread/start", { cwd: folder("cwd") }).result) as JsonObject
    const threadId = String((thread["thread"] as JsonObject)["id"])
    const started = (await peer.request("turn/start", { threadId, input: [{ type: "text", text: "go" }] }).result) as JsonObject
    const turnId = String((started["turn"] as JsonObject)["id"])
    const text = (entry: { params: JsonObject }): string => String((entry.params["item"] as JsonObject | undefined)?.["text"] ?? "")
    await until(() => seen.some((entry) => entry.method === "item/completed" && text(entry) === "before"), "the first message")
    await peer.request("turn/interrupt", { threadId, turnId }).result
    await until(() => seen.some((entry) => entry.method === "item/completed" && text(entry) === "after cancel"), "the late message")
    const completedAt = seen.findIndex((entry) => entry.method === "turn/completed")
    assert.ok(completedAt >= 0)
    const late = seen.slice(completedAt + 1).filter((entry) => entry.method.startsWith("item/"))
    assert.ok(late.length > 0, "items follow the cancelled turn's completion")
    for (const entry of late) assert.equal(entry.params["turnId"], turnId, `${entry.method} names the cancelled turn`)
  } finally {
    child.kill()
  }
})

test("callAfterCancel: a fault switched on after the cancel does not make the turn go on, and closing the session stops a turn that does", async () => {
  const late = await start(lingering)
  const prompt = late.client.prompt(late.id, "go")
  await until(() => said(late.client).includes("before"), "the first step")
  late.client.peer.notify("session/cancel", { sessionId: late.id })
  assert.deepEqual(await prompt, { stopReason: "cancelled" })
  writeFileSync(join(late.control, "faults.json"), JSON.stringify({ adversarial: { callAfterCancel: true } }))
  await quiet(200)
  assert.equal(existsSync(join(late.cwd, "late.txt")), false)
  await late.client.stop()

  const slow = {
    turns: [{ steps: [{ do: "text", chunks: ["before"] }, { do: "wait-cancel" }, { do: "pause", ms: 300 }, { do: "write", path: "late.txt", text: "late" }] }],
  }
  const closed = await start(slow, { callAfterCancel: true })
  const running = closed.client.prompt(closed.id, "go")
  await until(() => said(closed.client).includes("before"), "the first step")
  closed.client.peer.notify("session/cancel", { sessionId: closed.id })
  assert.deepEqual(await running, { stopReason: "cancelled" })
  await closed.client.call("session/close", { sessionId: closed.id })
  await quiet(500)
  assert.equal(existsSync(join(closed.cwd, "late.txt")), false)
  await closed.client.stop()
})

test("staleCredential: the agent keeps sending the turn credential it was first given after it was revoked", async () => {
  for (const stale of [false, true]) {
    const provider = await fakeProvider()
    const dir = folder("stale")
    const current = join(dir, "key")
    const first = provider.key("team")
    writeFileSync(current, first)
    const helper = join(dir, "helper.sh")
    writeFileSync(helper, `#!/bin/sh\ncat "${current}"\n`, { mode: 0o755 })
    const meta = { claudeCode: { options: { settings: { apiKeyHelper: helper } } } }
    const env = { ANTHROPIC_BASE_URL: provider.anthropicBaseUrl, CLAUDE_CONFIG_DIR: join(dir, "claude"), MOCK_AGENTS_BACKOFF_SCALE: "0" }
    const setup = await start({ turns: [{ steps: [{ do: "text", chunks: ["ok"] }, { do: "end" }] }] }, stale ? { staleCredential: true } : undefined, env, meta)
    try {
      assert.equal(((await setup.client.prompt(setup.id, "one")) as JsonObject)["stopReason"], "end_turn")
      const second = provider.key("team")
      writeFileSync(current, second)
      provider.revoke(first)
      const outcome = await setup.client.prompt(setup.id, "two").then(
        (answer) => answer,
        (caught: unknown) => (caught instanceof RpcError ? `error ${caught.code}` : caught),
      )
      const turnTwo = provider.seen().filter((record) => "text" in record && record.text === "two")
      const used = new Set(turnTwo.map((record) => ("fingerprint" in record ? record.fingerprint : "")))
      if (stale) {
        assert.equal(typeof outcome, "string", `the second turn fails: ${JSON.stringify(outcome)}`)
        assert.ok(turnTwo.length > 1, "the agent retries")
        assert.equal(used.size, 1, "every retry carries the revoked credential")
      } else {
        assert.equal((outcome as JsonObject)["stopReason"], "end_turn")
        assert.ok(turnTwo.some((record) => "account" in record && record.account === "team"), "a fresh credential is fetched and accepted")
      }
    } finally {
      await setup.client.stop()
      await provider.close()
    }
  }
})
