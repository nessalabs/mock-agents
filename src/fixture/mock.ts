import { randomUUID } from "node:crypto"
import { Peer, type JsonObject } from "../engine/jsonrpc.js"
import { MockAgent } from "../engine/agent.js"
import { runCommand, type MockSession, type ToolStep } from "../engine/turns.js"
import type { Step } from "../fixtures/scenario.js"
import { Agent, AgentError, ApprovalChoice, type Script } from "./script.js"
import { fixtureProfile, permissionOptions, geminiQuota } from "./policies.js"
import { CallMemory } from "./memory.js"

export function startMock(agent: Agent, control: Peer, endpoint: string) {
  const acp = new Peer(process.stdin, process.stdout)
  control.onClose(() => acp.close())
  control.onNotification("shutdown", () => acp.close())
  const grants = new WeakMap<MockSession, Map<string, boolean>>()
  const active = new Map<string, CallMemory>()
  const cancelled = new Map<string, string>()
  control.handle("grow", (p) => {
    const memory = active.get(String(p.id))
    if (!memory) throw new Error(p.id + ": call is inactive")
    memory.start({ stepMiB: Number(p.stepMiB), upToMiB: Number(p.upToMiB), everyMs: Number(p.everyMs) })
    return null
  })
  control.handle("waitMemory", async (p) => {
    const memory = active.get(String(p.id))
    if (!memory) throw new Error(p.id + ": call is inactive")
    await memory.wait(Number(p.value))
    return null
  })
  control.handle("late", async (p) => {
    // A control request can arrive during the cancellation microtasks. The next
    // event-loop iteration follows the prompt response written by the ACP peer.
    const id = String(p.id)
    const deadline = Date.now() + 10000
    while (active.has(id)) {
      if (Date.now() >= deadline) throw new Error(id + ": timed out waiting for cancellation; tool still running")
      await new Promise<void>((resolve) => setTimeout(resolve, 5))
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    const sessionId = cancelled.get(id)
    if (!sessionId) throw new Error(id + ": expected a cancelled call with no previous late result")
    cancelled.delete(id)
    acp.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: p.text! } }],
      },
    })
    await new Promise<void>((resolve) => process.stdout.write("", () => resolve()))
    return null
  })
  const profile = fixtureProfile(agent)
  function script(s: Script): Step {
    switch (s.type) {
      case "reply":
        return { do: "text", chunks: s.chunks }
      case "hang":
        return { do: "hang" }
      case "crash":
        return { do: "crash", code: s.exitCode }
      case "error":
        if (agent === Agent.Kiro && s.error === AgentError.Throttled)
          return {
            do: "fail",
            message: "Too many requests, please wait before trying again.",
            rpc: { code: -32000, data: { errorType: "ServiceThrottleError", retryErrorType: "THROTTLING" } },
          }
        return agent === Agent.Antigravity
          ? { do: "text", chunks: [`\n⚠ agent executor error: generating and executing: Error 429, Message: ${geminiQuota}, Status: RESOURCE_EXHAUSTED, Details: []\n`] }
          : { do: "usage-limit" }
      case "tool":
        return {
          do: "tool",
          title: s.name,
          call: { server: "fixture", tool: s.name, arguments: s.args },
          ...(s.requireApproval !== undefined ? { requireApproval: s.requireApproval } : {}),
        }
    }
  }
  async function tool(
    session: MockSession,
    current: ToolStep,
    signal: AbortSignal,
  ): Promise<"end_turn" | "cancelled" | void> {
    const id = "call_" + randomUUID()
    const sessionId = session.id,
      name = current.title,
      given = current.call?.arguments,
      args = typeof given === "object" ? given : {}
    const elevated =
      agent === Agent.Codex &&
      name === "exec_command" &&
      args.sandbox_permissions === "require_escalated" &&
      typeof args.cmd === "string"
    const options = permissionOptions(agent, elevated, name)
    const grantKey = elevated ? JSON.stringify([name, args.cmd]) : name
    const toolCall = {
      toolCallId: id,
      title: name,
      rawInput: args,
      kind: profile.mcpToolKind ?? "other",
      status: agent === Agent.Codex ? "in_progress" : "pending",
    }
    const update = (u: JsonObject) => acp.notify("session/update", { sessionId, update: { toolCallId: id, ...u } })
    const status = (status: string) => update({ sessionUpdate: "tool_call_update", status })
    const memory = new CallMemory(id)
    let dispatched = false
    let requestId: number | undefined
    const stop = () => {
      if ([Agent.Kiro, Agent.OpenCode, Agent.Antigravity].includes(agent)) status("failed")
      if (dispatched) cancelled.set(id, sessionId)
      if (requestId !== undefined) acp.forget(requestId)
      memory.stop()
    }
    signal.throwIfAborted()
    signal.addEventListener("abort", stop, { once: true })
    try {
      update({ sessionUpdate: "tool_call", ...toolCall })
      const saved = grants.get(session) ?? new Map<string, boolean>()
      grants.set(session, saved)
      let allow = saved.get(grantKey)
      if (
        (current.requireApproval || agent !== Agent.OpenCode) &&
        allow === undefined &&
        (current.requireApproval || profile.fullAccessMode === null || session.mode !== profile.fullAccessMode)
      ) {
        const request = acp.request("session/request_permission", { sessionId, toolCall, options })
        requestId = request.id
        let withdraw!: () => void
        const withdrawn = new Promise<null>((resolve) => {
          withdraw = () => resolve(null)
        })
        signal.addEventListener("abort", withdraw, { once: true })
        const answer = (await Promise.race([request.result, withdrawn]).finally(() =>
          signal.removeEventListener("abort", withdraw),
        )) as { outcome?: { outcome?: string; optionId?: string } } | null
        signal.throwIfAborted()
        if (answer?.outcome?.outcome !== "selected") {
          status("failed")
          return "cancelled"
        }
        const choice = options.find((o) => o.optionId === answer?.outcome?.optionId)?.kind
        if (elevated && choice === ApprovalChoice.RejectOnce) {
          status("failed")
          return "cancelled"
        }
        allow = choice === ApprovalChoice.AllowAlways || choice === ApprovalChoice.AllowOnce
        if (choice === ApprovalChoice.AllowAlways || choice === ApprovalChoice.RejectAlways) saved.set(grantKey, allow)
      }
      if (allow === false) {
        status("failed")
        return "end_turn"
      }
      if (agent !== Agent.Claude) status("in_progress")
      if (elevated) {
        const result = await runCommand(String(args.cmd), session.cwd, signal)
        signal.throwIfAborted()
        update({
          sessionUpdate: "tool_call_update",
          status: result.code ? "failed" : "completed",
          content: [{ type: "content", content: { type: "text", text: result.stdout + result.stderr } }],
        })
        return
      }
      active.set(id, memory)
      control.notify("owner", { id })
      dispatched = true
      const result = await session.mcp.call("fixture", name, args, signal, {
        meta: { fixtureToolCallId: id },
        notifyCancel: [Agent.Claude, Agent.OpenCode, Agent.Antigravity].includes(agent),
      })
      signal.throwIfAborted()
      update({
        sessionUpdate: "tool_call_update",
        status: result.isError ? "failed" : "completed",
        rawOutput: result,
        content: Array.isArray(result.content) ? result.content.map((content) => ({ type: "content", content })) : [],
      })
    } finally {
      memory.stop()
      active.delete(id)
      signal.removeEventListener("abort", stop)
    }
  }
  new MockAgent(acp, {
    profile,
    scenario: { turns: [] },
    assumeSignedIn: true,
    accountMethod: "api-key",
    env: {},
    exit: (code) => process.exit(code),
    fixtureServer: { transport: "http", name: "fixture", url: endpoint, headers: {} },
    fixture: {
      async reserve(prompt) {
        const queue = (await control.request("turn", { prompt }).result) as unknown as Script[]
        return queue.map(script)
      },
      fixtureTool: tool,
    },
  })
}
