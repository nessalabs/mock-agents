import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { JsonObject } from "../src/engine/jsonrpc.js"
import { RpcError } from "../src/engine/jsonrpc.js"
import { RECORDED_SESSION, replaceSessionId } from "../src/profiles/profile.js"
import { Client, command, fixture, folder, scenarioFile } from "./client.js"

function recording(name: string): JsonObject[] {
  const path = fileURLToPath(new URL(`../../recordings/${name}`, import.meta.url))
  return JSON.parse(readFileSync(path, "utf8")) as JsonObject[]
}

function said(client: Client): string[] {
  return client.updates
    .map((update) => update["update"] as JsonObject)
    .filter((update) => update["sessionUpdate"] === "agent_message_chunk")
    .map((update) => String((update["content"] as JsonObject)["text"]))
}

test("mock-opencode wire handshake matches recordings/opencode-1.19.6.handshake.json", async () => {
  const recorded = recording("opencode-1.19.6.handshake.json")
  const client = new Client("opencode", ["--assume-signed-in"], {})
  const init = (await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })) as JsonObject
  assert.deepEqual(init, recorded[0]?.["result"])

  const opened = (await client.call("session/new", { cwd: folder("cwd"), mcpServers: [] })) as JsonObject
  const sessionId = String(opened["sessionId"])
  const expectedOpen = replaceSessionId(recorded[1]?.["result"] ?? {}, RECORDED_SESSION, sessionId)
  assert.deepEqual(opened, expectedOpen)

  await new Promise((resolve) => setTimeout(resolve, 25))
  const expectedUpdate = replaceSessionId(recorded[2]?.["params"] ?? {}, RECORDED_SESSION, sessionId)
  assert.deepEqual(client.updates[0], expectedUpdate)
  await client.stop()
})

test("mock-kiro wire handshake matches recordings/kiro-cli-3.8.0.handshake.json and accepts --agent-engine v2", async () => {
  const recorded = recording("kiro-cli-3.8.0.handshake.json")
  const client = new Client("kiro", ["--agent-engine", "v2", "--assume-signed-in"], {})
  const init = (await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })) as JsonObject
  assert.deepEqual(init, recorded[0]?.["result"])

  const opened = (await client.call("session/new", { cwd: folder("cwd"), mcpServers: [] })) as JsonObject
  const sessionId = String(opened["sessionId"])
  const expectedOpen = replaceSessionId(recorded[1]?.["result"] ?? {}, RECORDED_SESSION, sessionId)
  assert.deepEqual(opened, expectedOpen)
  await client.stop()
})

test("mock-opencode configures model and mode via session/set_config_option and refuses unknown mode", async () => {
  const client = new Client("opencode", ["--assume-signed-in"], {})
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const opened = (await client.call("session/new", { cwd: folder("cwd"), mcpServers: [] })) as JsonObject
  const sessionId = String(opened["sessionId"])

  const afterModel = (await client.call("session/set_config_option", {
    sessionId,
    configId: "model",
    value: "opencode/nemotron-3.5-lightning-free",
  })) as JsonObject
  const modelOpt = (afterModel["configOptions"] as JsonObject[]).find((opt) => opt["id"] === "model")
  assert.equal(modelOpt?.["currentValue"], "opencode/nemotron-3.5-lightning-free")

  const afterMode = (await client.call("session/set_config_option", {
    sessionId,
    configId: "mode",
    value: "plan",
  })) as JsonObject
  const modeOpt = (afterMode["configOptions"] as JsonObject[]).find((opt) => opt["id"] === "mode")
  assert.equal(modeOpt?.["currentValue"], "plan")

  await assert.rejects(
    client.call("session/set_config_option", { sessionId, configId: "mode", value: "yolo" }),
    (error: RpcError) => error.code === -32602,
  )
  await client.stop()
})

test("mock-opencode asks permission first before MCP resource read with kind=read and rawInput={server,uri}", async () => {
  const cwd = folder("cwd")
  const scenario = scenarioFile({
    turns: [
      {
        when: "read",
        steps: [
          {
            do: "tool",
            title: "Read docs resource",
            kind: "read",
            call: {
              server: "docs",
              tool: "read_mcp_resource",
              arguments: { server: "docs", uri: "docs://guide.md" },
            },
            save: "res",
          },
          { do: "text", chunks: ["done"] },
          { do: "end" },
        ],
      },
    ],
  })
  const mcpServers = [{ name: "docs", command: process.execPath, args: [fixture("echo-mcp.mjs")], env: [] }]

  const allowed = new Client("opencode", ["--scenario", scenario, "--assume-signed-in"], {})
  const askedFrames: JsonObject[] = []
  allowed.permission = (params) => {
    askedFrames.push(params)
    return { outcome: { outcome: "selected", optionId: "allow_once" } }
  }
  await allowed.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const allowSession = String(((await allowed.call("session/new", { cwd, mcpServers })) as JsonObject)["sessionId"])
  assert.deepEqual(await allowed.prompt(allowSession, "read"), { stopReason: "end_turn" })
  assert.equal(askedFrames.length, 1)
  const toolCall = askedFrames[0]?.["toolCall"] as JsonObject
  const askedId = String(toolCall["toolCallId"])
  assert.equal(toolCall["kind"], "read")
  assert.deepEqual(toolCall["rawInput"], { server: "docs", uri: "docs://guide.md" })
  const toolCalls = allowed.updates
    .map((u) => u["update"] as JsonObject)
    .filter((u) => u["sessionUpdate"] === "tool_call")
  assert.equal(toolCalls.length, 1, "only one tool_call is emitted for the permitted resource read")
  assert.equal(toolCalls[0]?.["toolCallId"], askedId)
  const toolUpdates = allowed.updates
    .map((u) => u["update"] as JsonObject)
    .filter((u) => u["sessionUpdate"] === "tool_call_update" && u["toolCallId"] === askedId)
  assert.deepEqual(
    toolUpdates.map((u) => u["status"]),
    ["in_progress", "completed"],
    "permission approval transitions the same toolCallId to in_progress then completed with MCP output",
  )
  assert.match(JSON.stringify(toolUpdates.at(-1)?.["content"]), /echo/)
  await allowed.stop()

  const denied = new Client("opencode", ["--scenario", scenario, "--assume-signed-in"], {})
  let denyAsks = 0
  denied.permission = () => {
    denyAsks += 1
    return { outcome: { outcome: "selected", optionId: "reject_once" } }
  }
  await denied.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const denySession = String(((await denied.call("session/new", { cwd, mcpServers })) as JsonObject)["sessionId"])
  assert.deepEqual(await denied.prompt(denySession, "read"), { stopReason: "end_turn" })
  assert.equal(denyAsks, 1)
  assert.equal(
    denied.updates.some((u) => JSON.stringify(u).includes("echo")),
    false,
    "denied MCP resource read does not execute the MCP call",
  )
  await denied.stop()

  const autoAllow = new Client("opencode", ["--scenario", scenario, "--assume-signed-in"], {
    OPENCODE_PERMISSION: JSON.stringify({ "*": "deny", read: { "*": "allow", "mcp:*": "allow" } }),
  })
  let autoAsks = 0
  autoAllow.permission = () => {
    autoAsks += 1
    return { outcome: { outcome: "selected", optionId: "allow_once" } }
  }
  await autoAllow.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const autoSession = String(((await autoAllow.call("session/new", { cwd, mcpServers })) as JsonObject)["sessionId"])
  assert.deepEqual(await autoAllow.prompt(autoSession, "read"), { stopReason: "end_turn" })
  assert.equal(autoAsks, 0)
  await autoAllow.stop()
})

test("mock-kiro manages session modes, auth status, signed-out refusal, --help usage, and _meta.kiro tool metadata", async () => {
  const help = command("kiro", ["--help"], {})
  assert.equal(help.code, 0)
  assert.match(help.stdout, /mock-kiro login \[status\] \| logout/)

  const signedOutHome = folder("kiro-signed-out")
  const signedOut = new Client("kiro", [], { KIRO_HOME: signedOutHome })
  await signedOut.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const signedOutSession = String(
    ((await signedOut.call("session/new", { cwd: folder("cwd"), mcpServers: [] })) as JsonObject)["sessionId"],
  )
  await assert.rejects(
    signedOut.prompt(signedOutSession, "hi"),
    (error: RpcError) => error.code === -32000 && /Authentication required/.test(error.message),
  )
  await signedOut.stop()

  const kiroHome = folder("kiro-home")
  assert.equal(command("kiro", ["login", "status"], { KIRO_HOME: kiroHome }).code, 1)
  const whoamiOut = command("kiro", ["whoami", "--format", "json"], { KIRO_HOME: kiroHome })
  assert.equal(whoamiOut.code, 1)
  assert.deepEqual(JSON.parse(whoamiOut.stdout), { account: null })
  assert.equal(command("kiro", ["login", "--account", "dev@kiro.dev"], { KIRO_HOME: kiroHome }).code, 0)
  const status = command("kiro", ["login", "status"], { KIRO_HOME: kiroHome })
  const whoami = command("kiro", ["whoami", "--format", "json"], { KIRO_HOME: kiroHome })
  assert.equal(whoami.code, 0)
  const [first, ...rest] = whoami.stdout.trim().split("\n")
  assert.deepEqual(JSON.parse(first ?? ""), { accountType: "BuilderId", email: "dev@kiro.dev" })
  assert.equal(rest.length, 1)
  assert.equal(status.code, 0)
  assert.equal(JSON.parse(status.stdout).authMethod, "kiro")

  const cwd = folder("cwd")
  const scenario = scenarioFile({
    turns: [
      {
        steps: [
          { do: "tool", title: "Read file", kind: "read", rawInput: { path: "README.md" }, output: "ok" },
          {
            do: "permission",
            title: "Run check",
            kind: "execute",
            allow: [{ do: "text", chunks: ["allowed"] }],
          },
          { do: "end" },
        ],
      },
    ],
  })
  const client = new Client("kiro", ["--scenario", scenario], { KIRO_HOME: kiroHome })
  const asked: JsonObject[] = []
  client.permission = (params) => {
    asked.push(params)
    return { outcome: { outcome: "selected", optionId: "allow_once" } }
  }
  await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.deepEqual(client.notifications[0]?.params, {
    authStatus: { kind: "account", label: "Kiro", account: { email: "dev@kiro.dev" } },
  })

  const opened = (await client.call("session/new", { cwd, mcpServers: [] })) as JsonObject
  const sessionId = String(opened["sessionId"])
  await client.call("session/set_mode", { sessionId, modeId: "kiro_planner" })
  await assert.rejects(
    client.call("session/set_mode", { sessionId, modeId: "nonexistent_agent" }),
    (error: RpcError) => error.code === -32602,
  )

  assert.deepEqual(await client.prompt(sessionId, "go"), { stopReason: "end_turn" })
  const toolUpdate = client.updates
    .map((u) => u["update"] as JsonObject)
    .find((u) => u["sessionUpdate"] === "tool_call" && u["kind"] === "read")
  assert.deepEqual(toolUpdate?.["_meta"], { kiro: { toolName: "fs_read" } })

  const permTool = asked[0]?.["toolCall"] as JsonObject
  assert.deepEqual(permTool?.["_meta"], { kiro: { toolName: "execute_bash" } })
  assert.equal(typeof permTool?.["rawInput"], "object")
  assert.deepEqual(said(client), ["allowed"])
  await client.stop()

  const apiKeyClient = new Client("kiro", [], { KIRO_HOME: folder("kiro-empty"), KIRO_API_KEY: "test-key" })
  await apiKeyClient.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.deepEqual(apiKeyClient.notifications[0]?.params, {
    authStatus: { kind: "api_key", label: "Kiro API key" },
  })
  await apiKeyClient.stop()
})

for (const agent of ["opencode", "kiro"] as const) {
  test(`mock-${agent} supports cancel mid-turn and session/resume`, async () => {
    const cwd = folder(`cwd-${agent}`)
    const scenario = scenarioFile({
      turns: [
        { when: "wait", steps: [{ do: "text", chunks: ["working"] }, { do: "wait-cancel" }] },
        { when: "after", steps: [{ do: "text", chunks: ["resumed ok"] }, { do: "end" }] },
      ],
    })
    const client = new Client(agent, ["--scenario", scenario, "--assume-signed-in"], {})
    await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
    const opened = (await client.call("session/new", { cwd, mcpServers: [] })) as JsonObject
    const sessionId = String(opened["sessionId"])
    const turn = client.prompt(sessionId, "wait")
    await new Promise((resolve) => setTimeout(resolve, 50))
    client.peer.notify("session/cancel", { sessionId })
    assert.deepEqual(await turn, { stopReason: "cancelled" })
    await client.stop()

    const resumed = new Client(agent, ["--scenario", scenario, "--assume-signed-in"], {})
    await resumed.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
    await resumed.call("session/resume", { sessionId, cwd, mcpServers: [] })
    assert.deepEqual(await resumed.prompt(sessionId, "after"), { stopReason: "end_turn" })
    assert.deepEqual(said(resumed), ["resumed ok"])
    await resumed.stop()
  })
}
