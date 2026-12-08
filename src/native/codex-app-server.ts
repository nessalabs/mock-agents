import { randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { type ModelListing, codexHome } from "../model/index.js"
import { AgentContext, type AgentOptions, type ModelEndpoint, hostOptions, launchedModel, modelHost, modelEndpoint } from "../engine/agent.js"
import { type Json, type JsonObject, Peer, RpcError } from "../engine/jsonrpc.js"
import { unifiedDiff } from "../engine/diff.js"
import { type McpServer } from "../engine/mcp.js"
import { UNAUTHORIZED_MESSAGE, USAGE_LIMIT_MESSAGE, turnError } from "../profiles/codex-failures.js"
import {
  type Answer,
  type CommandResult,
  type Failure,
  MockSession,
  type PermissionStep,
  type Settled,
  type ToolStep,
  type TurnHost,
  type TurnWire,
} from "../engine/turns.js"

export const CODEX_VERSION = "0.154.0"
const RECORDED_THREAD_CWD = "/work/work"
const RECORDED_HOME = "/work/codex-home"

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")

interface Tap {
  readonly dir: "in" | "out"
  readonly line: string
}

function recorded(name: string): Tap[] {
  const file = join(root, "recordings", "native", `codex-${CODEX_VERSION}`, `${name}.jsonl`)
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as Tap)
}

function object(value: Json | undefined): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {}
}

class Recording {
  private readonly frames: JsonObject[]

  constructor(taps: Tap[]) {
    this.frames = taps.map((tap) => ({ ...(JSON.parse(tap.line) as JsonObject), __dir: tap.dir }))
  }

  result(method: string): JsonObject {
    const request = this.frames.find((frame) => frame["__dir"] === "in" && frame["method"] === method)
    if (!request) throw new Error(`no recorded ${method}`)
    const answer = this.frames.find((frame) => frame["__dir"] === "out" && frame["id"] === request["id"] && "result" in frame)
    if (!answer) throw new Error(`no recorded answer to ${method}`)
    return object(answer["result"])
  }

  notification(method: string): JsonObject {
    const frame = this.frames.find((candidate) => candidate["__dir"] === "out" && candidate["method"] === method && !("id" in candidate))
    if (!frame) throw new Error(`no recorded ${method}`)
    return object(frame["params"])
  }
}

function fill(value: Json, replacements: ReadonlyArray<readonly [string, string]>): Json {
  let text = JSON.stringify(value)
  for (const [from, to] of replacements) text = text.split(from).join(to)
  return JSON.parse(text) as Json
}

const PATCH_APPLY_MS = 50

function shell(script: string): string {
  return `/bin/bash -lc '${script.split("'").join(`'\\''`)}'`
}

function now(): number {
  return Math.floor(Date.now() / 1000)
}

function errorInfo(failure: Failure): JsonObject {
  switch (failure.kind) {
    case "usage-limit":
      return turnError(USAGE_LIMIT_MESSAGE, "usageLimitExceeded")
    case "sign-in-expired":
    case "auth-required":
      return turnError(UNAUTHORIZED_MESSAGE, "unauthorized")
    case "fail":
      return turnError(failure.message, "other")
  }
}

interface ThreadState {
  readonly id: string
  readonly session: MockSession
  readonly wire: CodexWire
  fullAccess: boolean
  subscribed: boolean
}

export class CodexWire implements TurnWire {
  private readonly turnIds = new Map<number, string>()
  private readonly startedAt = new Map<number, number>()
  private readonly items = new Map<number, JsonObject[]>()
  private readonly pendingIds: string[] = []
  private readonly unfinished = new Map<string, { turn: number; item: JsonObject }>()

  constructor(
    private readonly peer: Peer,
    private readonly threadId: string,
    private readonly cwd: string,
  ) {}

  nextTurnId(): string {
    const id = randomUUID()
    this.pendingIds.push(id)
    return id
  }

  turnId(turn: number): string {
    return this.turnIds.get(turn) ?? ""
  }

  private notify(method: string, params: JsonObject): void {
    this.peer.notify(method, params)
  }

  private item(turn: number, method: "item/started" | "item/completed", item: JsonObject): void {
    const at = Date.now()
    this.notify(method, {
      item,
      threadId: this.threadId,
      turnId: this.turnId(turn),
      ...(method === "item/started" ? { startedAtMs: at } : { completedAtMs: at }),
    })
    if (method === "item/completed" && item["type"] !== "userMessage") this.items.get(turn)?.push(item)
  }

  accepted(turn: number): void {
    this.turnIds.set(turn, this.pendingIds.shift() ?? randomUUID())
  }

  begin(turn: number, text: string): void {
    this.startedAt.set(turn, Date.now())
    this.items.set(turn, [])
    this.notify("thread/status/changed", { threadId: this.threadId, status: { type: "active", activeFlags: [] } })
    this.notify("turn/started", {
      threadId: this.threadId,
      turn: { id: this.turnId(turn), items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: now(), completedAt: null, durationMs: null },
    })
    const message = { type: "userMessage", id: randomUUID(), clientId: null, content: [{ type: "text", text, text_elements: [] }] }
    this.item(turn, "item/started", message)
    this.item(turn, "item/completed", message)
  }

  messageChunk(turn: number, kind: "text" | "thought", id: string, chunk: string): void {
    if (!this.open.has(id)) {
      this.open.add(id)
      this.item(turn, "item/started", kind === "text" ? this.agentMessage(id, "") : this.reasoning(id, []))
    }
    if (kind === "text") {
      this.notify("item/agentMessage/delta", { threadId: this.threadId, turnId: this.turnId(turn), itemId: id, delta: chunk })
    } else {
      this.notify("item/reasoning/summaryTextDelta", { threadId: this.threadId, turnId: this.turnId(turn), itemId: id, delta: chunk, summaryIndex: 0 })
    }
  }

  private readonly open = new Set<string>()

  private agentMessage(id: string, text: string): JsonObject {
    return { type: "agentMessage", id, text, phase: null, memoryCitation: null, delivery: null, questions: null }
  }

  private reasoning(id: string, summary: string[]): JsonObject {
    return { type: "reasoning", id, summary, content: [] }
  }

  messageDone(turn: number, kind: "text" | "thought", id: string, text: string): void {
    this.open.delete(id)
    this.item(turn, "item/completed", kind === "text" ? this.agentMessage(id, text) : this.reasoning(id, [text]))
  }

  plan(turn: number, entries: readonly Json[]): void {
    this.notify("turn/plan/updated", {
      threadId: this.threadId,
      turnId: this.turnId(turn),
      explanation: null,
      plan: entries.map((entry) => {
        const fields = object(entry)
        const status = fields["status"] === "in_progress" ? "inProgress" : fields["status"] === "completed" ? "completed" : "pending"
        return { step: String(fields["content"] ?? ""), status }
      }),
    })
  }

  private mcpItem(id: string, tool: ToolStep, status: string, result: JsonObject | null, error: string | null): JsonObject {
    return {
      type: "mcpToolCall",
      id,
      server: tool.call?.server ?? "mock",
      tool: tool.call?.tool ?? tool.title,
      status,
      arguments: tool.call?.arguments ?? {},
      appContext: null,
      pluginId: null,
      readOnlyHint: null,
      result: result ? { content: result["content"] ?? [], structuredContent: result["structuredContent"] ?? null, _meta: null } : null,
      error: error === null ? null : { message: error },
      durationMs: status === "inProgress" ? null : 0,
    }
  }

  toolStarted(turn: number, id: string, tool: ToolStep): void {
    this.item(turn, "item/started", this.mcpItem(id, tool, "inProgress", null, null))
  }

  toolDone(turn: number, id: string, tool: ToolStep, status: string, output: string | undefined, result: JsonObject | undefined): void {
    const failed = status === "failed"
    const shown = result ?? (output === undefined ? { content: [] } : { content: [{ type: "text", text: output }] })
    this.item(turn, "item/completed", this.mcpItem(id, tool, failed ? "failed" : "completed", failed ? null : shown, failed ? (output ?? "failed") : null))
  }

  private commandItem(id: string, script: string, status: string, result: CommandResult | null): JsonObject {
    return {
      type: "commandExecution",
      id,
      pluginId: null,
      scriptPath: null,
      command: shell(script),
      cwd: this.cwd,
      processId: null,
      source: "agent",
      status,
      commandActions: [{ type: "unknown", command: script }],
      aggregatedOutput: result ? result.stdout + result.stderr : null,
      exitCode: result ? result.code : null,
      durationMs: result ? 0 : null,
    }
  }

  commandStarted(turn: number, id: string, script: string): void {
    this.item(turn, "item/started", this.commandItem(id, script, "inProgress", null))
  }

  commandDone(turn: number, id: string, script: string, result: CommandResult): void {
    this.item(turn, "item/completed", this.commandItem(id, script, result.code === 0 ? "completed" : "failed", result))
  }

  private fileChange(id: string, edits: ReadonlyArray<{ path: string; oldText: string | null; newText: string }>, status: string): JsonObject {
    const changes = edits.map(({ path, oldText, newText }) =>
      oldText === null
        ? { path, kind: { type: "add" }, diff: newText }
        : { path, kind: { type: "update", move_path: null }, diff: unifiedDiff(oldText, newText) },
    )
    return { type: "fileChange", id, changes, status }
  }

  editing(turn: number, id: string, path: string, oldText: string | null, newText: string): Promise<void> {
    this.unfinished.set(id, { turn, item: this.fileChange(id, [{ path, oldText, newText }], "failed") })
    this.item(turn, "item/started", this.fileChange(id, [{ path, oldText, newText }], "inProgress"))
    return new Promise((resolve) => setTimeout(resolve, PATCH_APPLY_MS))
  }

  edited(turn: number, id: string, path: string, oldText: string | null, newText: string): void {
    this.unfinished.delete(id)
    this.item(turn, "item/completed", this.fileChange(id, [{ path, oldText, newText }], "completed"))
  }

  private guarded(permission: PermissionStep): Array<{ path: string; oldText: string | null; newText: string }> {
    return (permission.allow ?? []).flatMap((step) => {
      if (step.do !== "edit") return []
      const path = join(this.cwd, step.path)
      return [{ path, oldText: existsSync(path) ? readFileSync(path, "utf8") : null, newText: step.newText }]
    })
  }

  private permissionItem(id: string, permission: PermissionStep, status: string): JsonObject {
    return permission.kind === "edit"
      ? this.fileChange(id, this.guarded(permission), status)
      : this.commandItem(id, permission.title, status, null)
  }

  permitted(turn: number, id: string, permission: PermissionStep): void {
    this.item(turn, "item/started", this.permissionItem(id, permission, "inProgress"))
  }

  ask(turn: number, id: string, permission: PermissionStep): { handle: number; answer: Promise<Answer> } {
    this.item(turn, "item/started", this.permissionItem(id, permission, "inProgress"))
    const common = { threadId: this.threadId, turnId: this.turnId(turn), itemId: id, startedAtMs: Date.now(), reason: permission.title }
    const request =
      permission.kind === "edit"
        ? this.peer.request("item/fileChange/requestApproval", common)
        : this.peer.request("item/commandExecution/requestApproval", {
            ...common,
            kind: "command",
            environmentId: "local",
            command: shell(permission.title),
            cwd: this.cwd,
            commandActions: [{ type: "unknown", command: permission.title }],
            availableDecisions: ["accept", "decline", "cancel"],
          })
    const answer = request.result.then((value): Answer => {
      this.notify("serverRequest/resolved", { threadId: this.threadId, requestId: request.id })
      const decision = object(value)["decision"]
      if (decision === "accept" || decision === "acceptForSession" || (typeof decision === "object" && decision !== null)) return "allow"
      if (decision === "decline") return "deny"
      return "cancelled"
    })
    return { handle: request.id, answer }
  }

  answered(turn: number, id: string, permission: PermissionStep, answer: Answer): void {
    this.item(turn, "item/completed", this.permissionItem(id, permission, answer === "allow" ? "completed" : "declined"))
  }

  withdraw(handle: number): void {
    this.peer.forget(handle)
    this.notify("serverRequest/resolved", { threadId: this.threadId, requestId: handle })
  }

  released(turn: number): void {
    const turnId = this.turnId(turn)
    for (const [id, open] of this.unfinished) {
      if (open.turn !== turn) continue
      this.unfinished.delete(id)
      this.notify("item/completed", { item: open.item, threadId: this.threadId, turnId, completedAtMs: Date.now() })
    }
    this.turnIds.delete(turn)
  }

  settled(turn: number, settled: Settled): void {
    const turnId = this.turnId(turn)
    const items = this.items.get(turn) ?? []
    this.items.delete(turn)
    const started = this.startedAt.get(turn)
    this.startedAt.delete(turn)
    if (settled.kind === "refused") return
    for (const [id, open] of this.unfinished) {
      if (open.turn !== turn) continue
      this.unfinished.delete(id)
      this.notify("item/completed", { item: open.item, threadId: this.threadId, turnId, completedAtMs: Date.now() })
      items.push(open.item)
    }
    const usage = settled.kind === "stopped" ? settled.usage : undefined
    if (usage) {
      const count = {
        totalTokens: Number(usage["totalTokens"] ?? Number(usage["inputTokens"] ?? 0) + Number(usage["outputTokens"] ?? 0)),
        inputTokens: Number(usage["inputTokens"] ?? 0),
        cachedInputTokens: Number(usage["cachedReadTokens"] ?? 0),
        cacheWriteInputTokens: 0,
        outputTokens: Number(usage["outputTokens"] ?? 0),
        reasoningOutputTokens: Number(usage["thoughtTokens"] ?? 0),
      }
      this.notify("thread/tokenUsage/updated", {
        threadId: this.threadId,
        turnId,
        tokenUsage: { total: count, last: count, modelContextWindow: 258400 },
      })
    }
    const error = settled.kind === "failed" ? errorInfo(settled.failure) : null
    if (error) this.notify("error", { error, willRetry: false, threadId: this.threadId, turnId })
    this.notify("thread/status/changed", { threadId: this.threadId, status: { type: "idle" } })
    const status = settled.kind === "failed" ? "failed" : settled.reason === "cancelled" ? "interrupted" : "completed"
    this.notify("turn/completed", {
      threadId: this.threadId,
      turn: {
        id: turnId,
        items,
        itemsView: items.length > 0 ? "summary" : "notLoaded",
        status,
        error,
        startedAt: started === undefined ? now() : Math.floor(started / 1000),
        completedAt: now(),
        durationMs: started === undefined ? 0 : Date.now() - started,
      },
    })
  }
}

function serversFrom(config: JsonObject): McpServer[] {
  const servers = object(config["mcp_servers"])
  return Object.entries(servers).flatMap(([name, raw]): McpServer[] => {
    const server = object(raw)
    if (typeof server["url"] === "string") {
      const headers = Object.fromEntries(Object.entries(object(server["http_headers"])).map(([key, value]) => [key, String(value)]))
      return [{ transport: "http", name, url: server["url"], headers }]
    }
    if (typeof server["command"] !== "string") return []
    const args = Array.isArray(server["args"]) ? server["args"].map(String) : []
    const env = Object.fromEntries(Object.entries(object(server["env"])).map(([key, value]) => [key, String(value)]))
    return [{ transport: "stdio", name, command: server["command"], args, env }]
  })
}

export class CodexAppServer {
  private readonly context: AgentContext
  private readonly recording = new Recording(recorded("text"))
  private readonly threads = new Map<string, ThreadState>()
  private readonly home: string
  private readonly defaultModel: string
  private readonly listing: ModelListing = { listing: null }
  private readonly endpoint: ModelEndpoint

  constructor(
    private readonly peer: Peer,
    private readonly options: AgentOptions,
  ) {
    this.context = new AgentContext(options)
    this.endpoint = modelEndpoint(options, {})
    this.home = codexHome(options.env)
    const models = this.recording.result("model/list")["data"]
    const listed = Array.isArray(models) ? models.map(object) : []
    const launched = this.endpoint && "launch" in this.endpoint ? this.endpoint.launch.model : undefined
    this.defaultModel = launched ?? String((listed.find((model) => model["isDefault"] === true) ?? listed[0] ?? {})["id"] ?? "gpt-6-astra")
    const handle = (method: string, run: (params: JsonObject) => Promise<Json> | Json): void => peer.handle(method, run)
    handle("initialize", () => this.recording.result("initialize"))
    handle("account/read", () => this.account())
    handle("config/read", () => this.configRead())
    handle("skills/list", () => ({ data: [] }))
    handle("model/list", () => this.recording.result("model/list"))
    handle("thread/start", (params) => this.startThread(params))
    handle("thread/resume", (params) => this.startThread(params, String(params["threadId"] ?? "")))
    handle("turn/start", (params) => this.startTurn(params))
    handle("turn/interrupt", (params) => this.interrupt(params))
    handle("thread/unsubscribe", (params) => this.unsubscribe(params))
    peer.onClose(() => void this.shutdown())
  }

  private configRead(): Json {
    const result = object(this.filled(this.recording.result("config/read"), RECORDED_THREAD_CWD, ""))
    const config = { ...object(result["config"]) }
    delete config["model"]
    delete config["model_provider"]
    delete config["model_providers"]
    const origins = Object.fromEntries(Object.entries(object(result["origins"])).filter(([key]) => !key.startsWith("model")))
    return { ...result, config, origins }
  }

  private filled(value: Json, cwd: string, threadId: string): Json {
    return fill(value, [
      [RECORDED_HOME, this.home],
      [RECORDED_THREAD_CWD, cwd],
      ['"modelProvider":"fake"', '"modelProvider":"openai"'],
      ['"mock-model"', JSON.stringify(this.defaultModel)],
      ...(threadId ? [[this.recordedThreadId(), threadId] as const] : []),
    ])
  }

  private recordedThreadId(): string {
    return String(object(this.recording.result("thread/start")["thread"])["id"])
  }

  private account(): Json {
    if (this.endpoint && "launch" in this.endpoint) return { account: null, requiresOpenaiAuth: false }
    const login = this.context.login()
    if (login.kind === "signed-in" || login.kind === "expired") {
      const account =
        login.login.method === "api-key" ? { type: "apiKey" } : { type: "chatgpt", email: login.login.account, planType: "plus" }
      return { account, requiresOpenaiAuth: true }
    }
    return { account: null, requiresOpenaiAuth: true }
  }

  private startThread(params: JsonObject, resumed = ""): Json {
    const cwd = String(params["cwd"] ?? process.cwd())
    const id = resumed || randomUUID()
    const existing = this.threads.get(id)
    if (!existing) {
      const wire = new CodexWire(this.peer, id, cwd)
      const launched = launchedModel(this.context, this.options, this.endpoint, {
        surface: "native",
        listing: this.listing,
        role: params["ephemeral"] === true ? "background" : "turn",
      })
      const host: TurnHost = {
        queue: "refuse",
        steps: (text) => this.context.steps(text),
        fullAccess: () => this.threads.get(id)?.fullAccess ?? false,
        exit: (code) => this.exit(code),
        ...hostOptions(this.options.profile, this.options),
        ...modelHost(launched),
      }
      const session = new MockSession(id, cwd, serversFrom(object(params["config"])), host, wire)
      this.threads.set(id, { id, session, wire, fullAccess: false, subscribed: false })
    }
    const state = this.threads.get(id)
    if (state) state.subscribed = true
    const result = object(this.filled(this.recording.result("thread/start"), cwd, id))
    const thread = object(result["thread"])
    const stamp = now()
    result["thread"] = { ...thread, ephemeral: params["ephemeral"] === true, createdAt: stamp, updatedAt: stamp, recencyAt: stamp }
    setImmediate(() => this.peer.notify("thread/started", { thread: result["thread"] ?? null }))
    return result
  }

  private thread(params: JsonObject): ThreadState {
    const thread = this.threads.get(String(params["threadId"] ?? ""))
    if (!thread) throw new RpcError(-32600, `thread not found: ${String(params["threadId"])}`)
    return thread
  }

  private startTurn(params: JsonObject): Json {
    const thread = this.thread(params)
    const input = Array.isArray(params["input"]) ? params["input"] : []
    const text = input
      .map((block) => object(block))
      .filter((block) => block["type"] === "text")
      .map((block) => String(block["text"] ?? ""))
      .join("\n")
    const running = thread.session.current()
    if (running !== undefined) {
      return { turn: { id: thread.wire.turnId(running), items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: null, completedAt: null, durationMs: null } }
    }
    thread.fullAccess = params["approvalPolicy"] === "never"
    if (typeof params["model"] === "string" && params["model"] !== "") thread.session.config.set("model", params["model"])
    const turnId = thread.wire.nextTurnId()
    thread.session.prompt(text)
    return { turn: { id: turnId, items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: null, completedAt: null, durationMs: null } }
  }

  private interrupt(params: JsonObject): Json {
    const thread = this.thread(params)
    const current = thread.session.current()
    if (current !== undefined && thread.wire.turnId(current) === String(params["turnId"] ?? "")) thread.session.cancel()
    return {}
  }

  private async unsubscribe(params: JsonObject): Promise<Json> {
    const thread = this.threads.get(String(params["threadId"] ?? ""))
    if (!thread) return { status: "notLoaded" }
    if (!thread.subscribed) return { status: "notSubscribed" }
    this.threads.delete(thread.id)
    await thread.session.close()
    this.peer.notify("thread/closed", { threadId: thread.id })
    return { status: "unsubscribed" }
  }

  exit(code: number): void {
    for (const thread of this.threads.values()) void thread.session.close()
    this.options.exit(code)
  }

  private async shutdown(): Promise<void> {
    for (const thread of this.threads.values()) await thread.session.close()
    this.threads.clear()
    this.options.exit(0)
  }
}

export function serveCodexAppServer(options: AgentOptions, input = process.stdin, output = process.stdout): CodexAppServer {
  return new CodexAppServer(new Peer(input, output), options)
}
