import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import {
  Agent,
  AgentMode,
  AgentError,
  ApprovalChoice,
  approvalOption,
  createAgent,
  callTool,
  reply,
  hang,
  fail,
  RpcError,
} from "../src/index.js"
import type { JsonObject } from "../src/engine/jsonrpc.js"

import { connect } from "./fixture-client.js"

const liveEnabled = (agent: Agent) => (process.env.FIXTURE_CLI ?? "claude,codex").split(",").includes(agent)

for (const profile of Object.values(Agent)) {
  for (const level of ["turn", "request"] as const)
    test(
      "real fixture " + profile + " MCP with " + level + " scripting",
      { skip: !liveEnabled(profile), timeout: 120000 },
      async () => {
        await using agent = await createAgent(profile, { mode: AgentMode.Cli })
        const lookup = agent.tools.hold("lookup")
        const tool = callTool("lookup", { query: "input" }, { requireApproval: true })
        if (level === "turn") {
          agent.next(reply("hello fixture"))
          agent.next(tool, reply("after lookup"))
        } else {
          agent.model.next(reply("hello fixture"))
          agent.model.next(tool)
          agent.model.next(reply("after lookup"))
        }
        const client = await connect(agent)
        await client.prompt("first prompt")
        assert.match(
          JSON.stringify(client.updates.filter((u) => u.sessionUpdate === "agent_message_chunk")),
          /hello fixture/,
        )
        const second = client.prompt("lookup something")
        const call = await Promise.race([
          lookup.called(30000),
          second.then(() => {
            throw Error("ended before MCP entry: " + JSON.stringify(client.updates).slice(-2000))
          }),
        ])
        assert.ok(client.permissions.length)
        await call.resolve("private fixture result")
        await second
        assert.match(
          JSON.stringify(client.updates.filter((u) => u.sessionUpdate === "agent_message_chunk")),
          /after lookup/,
          JSON.stringify(
            agent.model.calls.map((c) => [
              c.path,
              c.body.model,
              Array.isArray(c.body.tools) ? c.body.tools.length : null,
              c.background,
            ]),
          ),
        )
        if (profile === Agent.Kiro && level === "request") {
          assert.equal(agent.model.calls.filter((call) => call.fixtureSetup === "tool-discovery").length, 1)
          assert.equal(agent.model.calls.filter((call) => !call.background && !call.fixtureSetup).length, 3)
        }
        assert.ok(agent.model.calls.some((c) => JSON.stringify(c.body).includes("private fixture result")))
      },
    )
}

for (const profile of Object.values(Agent)) {
  test(
    "real quota and same-session recovery " + profile,
    { skip: !liveEnabled(profile), timeout: 270000 },
    async () => {
      await using agent = await createAgent(profile, { mode: AgentMode.Cli })
      const client = await connect(agent)
      agent.next(fail(AgentError.UsageLimit))
      agent.next(reply("quota recovered"))
      if (profile === Agent.Antigravity) {
        assert.equal(((await client.prompt("quota")) as JsonObject).stopReason, "end_turn")
        assert.match(JSON.stringify(client.updates), /RESOURCE_EXHAUSTED/)
      } else {
        const expected = { claude: "rate_limit", codex: "usageLimitExceeded", opencode: "APIError", kiro: "viewUsage" }
        await assert.rejects(
          client.prompt("quota"),
          (e) => e instanceof RpcError && JSON.stringify(e.data).includes(expected[profile]),
        )
      }
      await client.prompt("recovery")
      assert.match(
        JSON.stringify(client.updates.filter((u) => u.sessionUpdate === "agent_message_chunk")),
        /quota recovered/,
      )
    },
  )
  if (profile !== Agent.Codex)
    test("real transient retry " + profile, { skip: !liveEnabled(profile), timeout: 90000 }, async () => {
      await using agent = await createAgent(profile, { mode: AgentMode.Cli })
      agent.model.next(fail(AgentError.Throttled))
      agent.model.next(reply("recovered internally"))
      const client = await connect(agent)
      await client.prompt("one user turn")
      assert.match(
        JSON.stringify(client.updates.filter((u) => u.sessionUpdate === "agent_message_chunk")),
        /recovered internally/,
      )
      assert.equal(agent.model.calls.filter((c) => !c.background).length, 2)
    })
}

for (const profile of Object.values(Agent)) {
  for (const stage of ["approval", "active tool", "held model"] as const) {
    test(`real cancellation at ${stage} for ${profile}`, { skip: !liveEnabled(profile), timeout: 90000 }, async () => {
      await using agent = await createAgent(profile, { mode: AgentMode.Cli })
      const lookup = agent.tools.hold("lookup")
      agent.next(stage === "held model" ? hang() : callTool("lookup", { query: "first" }, { requireApproval: true }))
      agent.next(reply("recovered after stop"))
      let observed!: () => void
      const asked = new Promise<void>((resolve) => {
        observed = resolve
      })
      const client = await connect(agent, async () => {
        if (stage === "approval") {
          observed()
          await new Promise(() => {})
        }
        return ApprovalChoice.AllowOnce
      })
      const first = client.prompt("first")
      const arrived = async () => {
        if (stage === "approval") return asked
        if (stage === "active tool") {
          await lookup.called()
          return
        }
        const deadline = Date.now() + 10000
        while (!agent.model.calls.some((c) => !c.background)) {
          if (Date.now() >= deadline) throw new Error("No primary model request")
          await new Promise((resolve) => setTimeout(resolve, 5))
        }
      }
      await Promise.race([
        arrived(),
        first.then(() => {
          throw new Error("Prompt settled before " + stage)
        }),
      ])
      client.stop()
      assert.equal(((await first) as JsonObject).stopReason, "cancelled")
      assert.equal(lookup.calls.length, stage === "active tool" ? 1 : 0)
      assert.equal(((await client.prompt("recover")) as JsonObject).stopReason, "end_turn")
      assert.match(
        JSON.stringify(client.updates.filter((u) => u.sessionUpdate === "agent_message_chunk")),
        /recovered after stop/,
      )
      if (stage === "active tool") {
        const forwarded = [Agent.Claude, Agent.OpenCode, Agent.Antigravity].includes(profile)
        if (forwarded) await agent.tools.waitForCancellation(lookup.calls[0]!.toolCallId)
        assert.equal(
          agent.tools.notifications.some((n) => n.method === "notifications/cancelled"),
          forwarded,
        )
      }
    })
  }
  for (const decision of [ApprovalChoice.AllowOnce, ApprovalChoice.AllowAlways, ApprovalChoice.RejectOnce]) {
    if (decision === ApprovalChoice.AllowAlways && profile === Agent.Antigravity) continue
    test(`real repeated ${decision} for ${profile}`, { skip: !liveEnabled(profile), timeout: 90000 }, async () => {
      await using agent = await createAgent(profile, { mode: AgentMode.Cli })
      const lookup = agent.tools.hold("lookup")
      const step = callTool("lookup", { query: "same" }, { requireApproval: true })
      agent.next(step, reply("first complete"))
      agent.next(step, reply("second complete"))
      const client = await connect(agent, () => decision)
      for (const text of ["first", "second"]) {
        const turn = client.prompt(text)
        if (decision !== ApprovalChoice.RejectOnce) {
          const call = await Promise.race([
            lookup.called(),
            turn.then(() => {
              throw Error("Prompt settled before lookup")
            }),
          ])
          if (text === "first" || decision === ApprovalChoice.AllowOnce)
            assert.equal(call.toolCallId, client.permissions.at(-1)?.toolCallId)
          await call.resolve("unique " + text)
        }
        assert.equal(((await turn) as JsonObject).stopReason, "end_turn")
      }
      assert.equal(client.permissions.length, decision === ApprovalChoice.AllowAlways ? 1 : 2)
      assert.equal(lookup.calls.length, decision === ApprovalChoice.RejectOnce ? 0 : 2)
    })
  }
}

for (const mode of [AgentMode.Mock, AgentMode.Cli]) {
  test(
    "declining elevated Codex command cancels without writing in " + mode,
    { skip: mode === AgentMode.Cli && !liveEnabled(Agent.Codex) },
    async () => {
      await using agent = await createAgent(Agent.Codex, { mode })
      const client = await connect(agent, (p) => {
        const selected = approvalOption(p.options as { optionId: string; kind: string }[], ApprovalChoice.RejectOnce)
        assert.equal(selected.optionId, "cancel")
        return ApprovalChoice.RejectOnce
      })
      agent.next(
        callTool(
          "exec_command",
          {
            cmd: "touch fixture-marker",
            sandbox_permissions: "require_escalated",
            justification: "Write a test marker",
          },
          { requireApproval: true },
        ),
      )
      assert.equal(((await client.prompt("write")) as JsonObject).stopReason, "cancelled")
      assert.equal(existsSync(join(agent.workspace, "fixture-marker")), false)
      assert.equal(client.permissions.length, 1)
      agent.next(reply("recovered"))
      assert.equal(((await client.prompt("recover")) as JsonObject).stopReason, "end_turn")
    },
  )
}

for (const mode of [AgentMode.Cli, AgentMode.Mock]) {
  test(
    "OpenCode selects its approval rule per call in " + mode,
    { skip: mode === AgentMode.Cli && !liveEnabled(Agent.OpenCode) },
    async () => {
      await using agent = await createAgent(Agent.OpenCode, { mode })
      const lookup = agent.tools.hold("lookup"),
        client = await connect(agent)
      for (const gated of [false, true, false]) {
        agent.next(callTool("lookup", { query: "same" }, gated ? { requireApproval: true } : {}), reply("done"))
        const before = client.permissions.length
        const running = client.prompt("look it up")
        const call = await lookup.called()
        assert.equal(client.permissions.length - before, gated ? 1 : 0)
        await call.resolve("result")
        await running
      }
    },
  )
}
