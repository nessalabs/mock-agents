import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { once } from "node:events"
import { createServer, type Socket } from "node:net"
import { Peer } from "../engine/jsonrpc.js"
import { Agent, AgentError, AgentMode, type Script } from "./script.js"
import { configure, isolatedEnv, executable, type Executable } from "./cli.js"
import { formats, modelServer, type ModelStep, type ModelRequest } from "./model.js"
import { toolServer } from "./tools.js"

interface PendingTool {
  name: string
  id?: string
  received?: (id: string) => void
}
interface Options {
  mode?: AgentMode
  executable?: Executable
}
export async function createAgent(agent: Agent, { mode = AgentMode.Mock, executable: override }: Options = {}) {
  if (!Object.values(Agent).includes(agent) || !Object.values(AgentMode).includes(mode))
    throw new Error("Unknown agent or runtime")
  const cli = mode === AgentMode.Cli ? executable(agent, override) : undefined
  const dir = mkdtempSync(join(tmpdir(), "mock-agents-"))
  const workspace = join(dir, "workspace"),
    home = join(dir, "home")
  const socket = process.platform === "win32" ? "\\\\.\\pipe\\mock-agents-" + randomUUID() : join(dir, "control.sock")
  const owners = new Map<string, Peer>()
  const connections = new Map<Socket, Peer>()
  const turns: Script[][] = [],
    requests: Script[] = []
  let level: "turn" | "model" | undefined
  let active: { owner: Peer; id: unknown; steps: Script[]; discovery: boolean; tool?: PendingTool } | undefined
  let closing: Promise<void> | undefined
  let model: Awaited<ReturnType<typeof modelServer>> | undefined
  let tools: Awaited<ReturnType<typeof toolServer>> | undefined
  let config: ReturnType<typeof configure> | undefined
  function next(call: ModelRequest): ModelStep {
    const prefix: string[] = []
    if (level === "turn" && active) {
      while (active.steps[0]?.type === "reply") {
        const part = active.steps.shift()!
        if (part.type === "reply") prefix.push(...part.chunks)
      }
      if (prefix.length && active.steps.length === 0) return { type: "reply", chunks: prefix }
    }
    let s = level === "model" ? requests[0] : active?.steps[0]
    if (!s && active && level === "turn") return { type: "reply", chunks: ["Done."] }
    if (!s || !active) throw new Error("Exhausted model queue for " + call.path)
    if (s.type === "crash") {
      active.owner.notify("crash", { code: s.exitCode })
      return { type: "hang" }
    }
    if (s.type === "tool") active.tool = { name: s.name }
    if (agent === Agent.Kiro && s.type === "tool" && !["load_resource", "tool_call"].includes(s.name)) {
      const id = "tool::fixture::" + s.name
      if (!active.discovery) {
        call.fixtureSetup = "tool-discovery"
        active.discovery = true
        return { type: "tool", name: "load_resource", args: { id }, prefix }
      }
      active.discovery = false
      s = { type: "tool", name: "tool_call", args: { tool_id: id, arguments: s.args } }
    }
    if (level === "model") requests.shift()
    else if (s.type !== "error" && s.type !== "hang") active.steps.shift()
    return { ...s, prefix }
  }
  const control = createServer((conn) => {
    const peer = new Peer(conn, conn)
    connections.set(conn, peer)
    peer.onNotification("owner", (p) => owners.set(String(p.id), peer))
    peer.handle("turn", (p) => {
      if (cli && active) throw new Error("The CLI fixture already has an active model turn")
      if (level === "model" && !requests.length) throw new Error(`Exhausted model queue for prompt "${p.prompt}"`)
      const steps = level === "model" ? [] : turns.shift()
      if (!steps) throw new Error(`Exhausted turn queue for prompt "${p.prompt}"`)
      if (!cli) return steps
      if (steps[0]?.type === "crash") return steps[0].exitCode
      active = { owner: peer, id: p.id, steps, discovery: false }
      return {
        guarded: (level === "model" ? requests : steps).some((step) => step.type === "tool" && step.requireApproval),
      }
    })
    peer.onNotification("toolIdentity", (p) => {
      const tool = active?.tool
      if (!tool || active?.owner !== peer || tool.id) return
      const name = tool.name
      if (
        ![
          name,
          "mcp__fixture__" + name,
          "mcp.fixture." + name,
          "fixture_" + name,
          "fixture_approval_" + name,
          "@fixture/" + name,
          "Run mcp_fixture_" + name,
          "mcp_fixture_" + name,
        ].includes(String(p.title))
      )
        return
      tool.id = String(p.id)
      tool.received?.(tool.id)
    })
    peer.handle("settled", (p) => {
      if (active?.owner === peer && active.id === p.id) active = undefined
      return null
    })
    conn.on("close", () => {
      connections.delete(conn)
      if (active?.owner === peer) active = undefined
      for (const [id, owner] of owners) if (owner === peer) owners.delete(id)
    })
  })
  async function dispose() {
    const stopped = control.listening
      ? new Promise<void>((resolve) => control.close(() => resolve()))
      : Promise.resolve()
    for (const peer of connections.values()) peer.notify("shutdown", {})
    // The launcher closes the control socket only after stopping its children.
    const deadline = setTimeout(() => {
      for (const conn of connections.keys()) conn.destroy()
    }, 5000)
    try {
      await Promise.all([tools?.close(), model?.close(), stopped])
    } finally {
      clearTimeout(deadline)
      rmSync(dir, { recursive: true, force: true })
    }
  }
  function close() {
    return (closing ??= dispose())
  }
  function enqueue(kind: "model" | "turn", steps: Script[]) {
    if (closing) throw new Error("Fixture closed")
    if (!steps.length) throw new Error("A turn needs at least one step")
    if (kind === "model" && !cli) throw new Error("Model requests require CLI mode")
    if (level && level !== kind) throw new Error("Choose turn or model scripting per fixture")
    for (const [i, s] of steps.entries()) {
      if (
        s.type === "error" &&
        (!Object.values(AgentError).includes(s.error) || (agent === Agent.Codex && s.error === AgentError.Throttled))
      )
        throw new Error(`Unsupported ${agent}/${mode} error: ${s.error}`)
      if (s.type === "crash" && kind === "model") throw new Error("A model response cannot crash the CLI")
      if (cli && i && steps[i - 1]?.type === "reply" && ["hang", "error", "crash"].includes(s.type))
        throw new Error("A CLI model response cannot emit both assistant text and a terminal failure or hang")
      if (i < steps.length - 1 && ["error", "hang", "crash"].includes(s.type))
        throw new Error("Steps after terminal outcome")
    }
    const copy = structuredClone(steps)
    if (kind === "model") requests.push(...copy)
    else turns.push(copy)
    level = kind
  }
  try {
    mkdirSync(workspace)
    mkdirSync(home)
    tools = await toolServer(
      async (id, name, args) => {
        const owner = owners.get(id)
        if (!owner) throw new Error(id + ": mock agent disconnected")
        return owner.request(name, { id, ...args }).result
      },
      !cli,
      async (name) => {
        const tool = active?.tool
        if (!tool || tool.name !== name) throw new Error("Unexpected MCP entry for " + name)
        if (tool.id) return tool.id
        return new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(name + ": MCP entered without an ACP tool ID")), 10000)
          tool.received = (id) => {
            clearTimeout(timer)
            resolve(id)
          }
        })
      },
      agent === Agent.Kiro ? "http" : "stdio",
    )
    if (cli) {
      model = await modelServer(formats[agent], next, agent)
      config = configure(agent, home, model.url)
    }
    const ready = once(control, "listening")
    control.listen(socket)
    await ready
    const path = join(dir, "launch.json")
    writeFileSync(
      path,
      JSON.stringify({
        agent,
        mode,
        socket,
        server: tools.server,
        endpoint: tools.url,
        executable: cli,
        env: config ?? isolatedEnv(home),
      }),
      { mode: 0o600 },
    )
    return {
      launch: {
        command: process.execPath,
        args: [fileURLToPath(new URL("./entry.js", import.meta.url)), path],
        cwd: workspace,
      },
      workspace,
      tools,
      next: (...steps: Script[]) => enqueue("turn", steps),
      model: { calls: model?.calls ?? [], baseURL: model?.baseURL, next: (step: Script) => enqueue("model", [step]) },
      close,
      [Symbol.asyncDispose]: close,
    }
  } catch (err) {
    await close()
    throw err
  }
}
