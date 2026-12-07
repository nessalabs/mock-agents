import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { createInterface } from "node:readline"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { type Json, type JsonObject, Peer } from "../src/engine/jsonrpc.js"

export const cli = (agent: string): string =>
  fileURLToPath(new URL(`../src/cli/mock-${agent === "antigravity" ? "agy" : agent}.js`, import.meta.url))

export const fixture = (name: string): string =>
  fileURLToPath(new URL(`../../test/fixtures/${name}`, import.meta.url))

export function folder(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `mock-agents-${prefix}-`))
}

export function scenarioFile(scenario: Json): string {
  const file = join(folder("scenario"), "scenario.json")
  writeFileSync(file, JSON.stringify(scenario))
  return file
}

export function command(agent: string, args: string[], env: NodeJS.ProcessEnv): { code: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [cli(agent), ...args], { env: { ...process.env, ...env }, encoding: "utf8" })
  return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}

export class Client {
  readonly peer: Peer
  readonly child: ChildProcess
  readonly updates: JsonObject[] = []
  readonly notifications: Array<{ method: string; params: JsonObject }> = []
  permission: (params: JsonObject) => Promise<Json> | Json = () => ({
    outcome: { outcome: "selected", optionId: "allow_once" },
  })

  constructor(agent: string, args: string[], env: NodeJS.ProcessEnv) {
    this.child = spawn(process.execPath, [cli(agent), "acp", ...args], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "inherit"],
    })
    if (!this.child.stdout || !this.child.stdin) throw new Error("no pipes")
    this.peer = new Peer(this.child.stdout, this.child.stdin)
    this.peer.onNotification("session/update", (params) => this.updates.push(params))
    this.peer.onNotification("_auth/status_update", (params) =>
      this.notifications.push({ method: "_auth/status_update", params }),
    )
    this.peer.handle("session/request_permission", (params) => this.permission(params))
  }

  call(method: string, params: JsonObject): Promise<Json> {
    return this.peer.request(method, params).result
  }

  async start(cwd: string): Promise<string> {
    await this.call("initialize", { protocolVersion: 1, clientCapabilities: {} })
    const opened = (await this.call("session/new", { cwd, mcpServers: [] })) as JsonObject
    return String(opened["sessionId"])
  }

  prompt(sessionId: string, text: string): Promise<Json> {
    return this.call("session/prompt", { sessionId, prompt: [{ type: "text", text }] })
  }

  kinds(): string[] {
    return this.updates.map((update) => String((update["update"] as JsonObject)["sessionUpdate"]))
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null) return
    const exited = new Promise((resolve) => this.child.once("exit", resolve))
    this.child.stdin?.end()
    await exited
  }
}

export class Wire {
  readonly child: ChildProcess
  readonly lines: JsonObject[] = []

  constructor(agent: string, args: string[], env: NodeJS.ProcessEnv = {}) {
    this.child = spawn(process.execPath, [cli(agent), "acp", ...args], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "inherit"],
    })
    if (!this.child.stdout) throw new Error("no pipes")
    createInterface({ input: this.child.stdout }).on("line", (line) => this.lines.push(JSON.parse(line) as JsonObject))
  }

  send(message: Json | string): void {
    this.child.stdin?.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`)
  }

  async until(done: (lines: JsonObject[]) => boolean, ms = 5000): Promise<void> {
    const deadline = Date.now() + ms
    while (!done(this.lines)) {
      if (Date.now() > deadline) throw new Error(`timed out; saw ${JSON.stringify(this.lines)}`)
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  async stop(): Promise<void> {
    if (this.child.exitCode !== null) return
    const exited = new Promise((resolve) => this.child.once("exit", resolve))
    this.child.stdin?.end()
    await exited
  }
}
