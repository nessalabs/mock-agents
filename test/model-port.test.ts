import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import { test } from "node:test"
import { serve } from "../src/engine/agent.js"
import { type Json, type JsonObject, Peer, RpcError } from "../src/engine/jsonrpc.js"
import type { ModelCallRequest, ModelCallResult, ModelPort, TurnOpening } from "../src/engine/turns.js"
import { parseScenario } from "../src/fixtures/scenario.js"
import { profileFor } from "../src/profiles/index.js"
import { folder } from "./client.js"

class RecordingPort implements ModelPort {
  readonly log: string[] = []
  call(request: ModelCallRequest): Promise<ModelCallResult> {
    this.log.push(`call:${request.model ?? "launch"}`)
    return Promise.resolve({ status: 200, complete: true, cut: false, text: "ok" })
  }
  credential(): Promise<string> {
    return Promise.resolve("k")
  }
  turn(text: string, _signal: AbortSignal, model?: string): Promise<TurnOpening> {
    this.log.push(`turn:${text}:${model ?? "launch"}`)
    return Promise.resolve({ usage: { inputTokens: 1, outputTokens: 1 } })
  }
  ended(): void {
    this.log.push("ended")
  }
  close(): void {
    this.log.push("close")
  }
}

class Agent {
  readonly toAgent = new PassThrough()
  readonly fromAgent = new PassThrough()
  readonly peer = new Peer(this.fromAgent, this.toAgent)

  constructor(scenario: Json, model: ModelPort, signedIn = true, agent = "claude") {
    serve(
      { profile: profileFor(agent), scenario: parseScenario(scenario), assumeSignedIn: signedIn, env: { HOME: folder("home"), CLAUDE_CONFIG_DIR: folder("claude") }, exit: () => undefined, model },
      this.toAgent,
      this.fromAgent,
    )
  }

  async session(): Promise<string> {
    await this.peer.request("initialize", { protocolVersion: 1, clientCapabilities: {} }).result
    const opened = (await this.peer.request("session/new", { cwd: folder("cwd"), mcpServers: [] }).result) as JsonObject
    return String(opened["sessionId"])
  }

  readonly said: string[] = []

  listen(): void {
    this.peer.onNotification("session/update", (params) => {
      const update = params["update"] as JsonObject
      if (update["sessionUpdate"] === "agent_message_chunk") this.said.push(String((update["content"] as JsonObject)["text"]))
    })
  }

  prompt(sessionId: string, text: string): Promise<Json> {
    return this.peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }).result
  }
}

const scenario = {
  turns: [
    { when: "slow", steps: [{ do: "wait-cancel" }] },
    { when: "hello", steps: [{ do: "text", chunks: ["hi"] }, { do: "end" }] },
  ],
}

test("the port hears a turn has ended only for a turn that opened the model and was not cancelled", async () => {
  const port = new RecordingPort()
  const agent = new Agent(scenario, port)
  const id = await agent.session()
  await agent.prompt(id, "hello")
  await new Promise((resolve) => setImmediate(resolve))
  const slow = agent.prompt(id, "slow")
  await new Promise((resolve) => setTimeout(resolve, 50))
  agent.peer.notify("session/cancel", { sessionId: id })
  assert.equal(((await slow) as JsonObject)["stopReason"], "cancelled")
  await assert.rejects(agent.prompt(id, "unscripted"), RpcError)
  assert.deepEqual(port.log, ["turn:hello:claude-opus-5", "ended", "turn:slow:claude-opus-5"])
})

test("the turn's model is the session's explicit choice, and the picker's default means Claude Code's own default, as 2.1.257 runs after setModel(default)", async () => {
  const port = new RecordingPort()
  const agent = new Agent(scenario, port)
  const id = await agent.session()
  await agent.peer.request("session/set_config_option", { sessionId: id, configId: "model", value: "sonnet" }).result
  await agent.prompt(id, "hello")
  await agent.peer.request("session/set_config_option", { sessionId: id, configId: "model", value: "default" }).result
  await agent.prompt(id, "hello")
  assert.deepEqual(port.log.filter((line) => line.startsWith("turn:")), ["turn:hello:sonnet", "turn:hello:claude-opus-5"])
})

test("closing the session closes the port, so no background call outlives it", async () => {
  const port = new RecordingPort()
  const agent = new Agent(scenario, port)
  const id = await agent.session()
  await agent.prompt(id, "hello")
  await new Promise((resolve) => setImmediate(resolve))
  await agent.peer.request("session/close", { sessionId: id }).result
  assert.deepEqual(port.log, ["turn:hello:claude-opus-5", "ended", "close"])
})

test("an injected port is not a credential: a signed-out agent still refuses the turn", async () => {
  const port = new RecordingPort()
  const agent = new Agent(scenario, port, false)
  const id = await agent.session()
  await assert.rejects(agent.prompt(id, "hello"), (error: RpcError) => /Authentication required/.test(error.message))
  assert.deepEqual(port.log, [])
})

for (const agent of ["codex", "antigravity"] as const) {
  test(`${agent}: a model step and the turn ask for the model the session shows`, async () => {
    const port = new RecordingPort()
    const agentUnderTest = new Agent({ turns: [{ steps: [{ do: "model" }, { do: "text", chunks: ["${configuration.model}"] }, { do: "end" }] }] }, port, true, agent)
    agentUnderTest.listen()
    const id = await agentUnderTest.session()
    await agentUnderTest.prompt(id, "go")
    const shown = agentUnderTest.said.join("")
    assert.notEqual(shown, "")
    assert.deepEqual(port.log.filter((line) => !line.startsWith("ended")), [`turn:go:${shown}`, `call:${shown}`])
  })
}
