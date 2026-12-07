import { spawn } from "node:child_process"
import { createAgent, ApprovalChoice, approvalOption, Peer } from "../src/index.js"
import type { JsonObject } from "../src/engine/jsonrpc.js"

type Fixture = Awaited<ReturnType<typeof createAgent>>
export async function connect(
  agent: Fixture,
  choose: (p: JsonObject) => ApprovalChoice | Promise<ApprovalChoice> = () => ApprovalChoice.AllowOnce,
) {
  const child = spawn(agent.launch.command, agent.launch.args, {
    cwd: agent.workspace,
    stdio: ["pipe", "pipe", "inherit"],
  })
  const peer = new Peer(child.stdout, child.stdin)
  const request = (method: string, params: JsonObject) => peer.request(method, params).result
  const updates: JsonObject[] = [],
    permissions: JsonObject[] = []
  peer.onNotification("session/update", (p) => updates.push(p.update as JsonObject))
  peer.handle("session/request_permission", async (p) => {
    permissions.push(p.toolCall as JsonObject)
    const option = approvalOption(p.options as { kind: string; optionId: string }[], await choose(p))
    return { outcome: { outcome: "selected", optionId: option.optionId } }
  })
  await request("initialize", { protocolVersion: 1, clientCapabilities: {} })
  const { sessionId } = (await request("session/new", { cwd: agent.workspace, mcpServers: [agent.tools.server] })) as {
    sessionId: string
  }
  return {
    request,
    sessionId,
    updates,
    permissions,
    prompt: (text: string) => request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }),
    stop: () => peer.notify("session/cancel", { sessionId }),
  }
}
