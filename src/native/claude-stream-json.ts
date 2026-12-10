import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { AgentContext, type AgentOptions, hostOptions, launchedModel, modelHost, modelEndpoint } from "../engine/agent.js"
import { hunk } from "../engine/diff.js"
import { recordLaunch } from "../eval/launches.js"
import type { Json, JsonObject } from "../engine/jsonrpc.js"
import type { McpServer } from "../engine/mcp.js"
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
import { type ClaudeProvider, selected } from "../model/claude-provider.js"
import { claudeArgvSettings, claudeCliModel } from "../model/launch.js"
import { FAILURES, MODEL, initializeResponse, systemInit } from "../profiles/claude-native.js"

const HOOK_AFTER_RESULT_MS = 20

function object(value: Json | undefined): JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : {}
}

export interface StreamJsonArgs {
  readonly sessionId: string
  readonly permissionMode: string
  readonly mcpServers: McpServer[]
}

export function streamJsonArgs(argv: readonly string[]): StreamJsonArgs {
  let sessionId = ""
  let permissionMode = "default"
  let mcpConfig: JsonObject = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ""
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined]
    const value = (): string => inline ?? argv[++index] ?? ""
    if (flag === "--session-id" || flag === "--resume") sessionId = value()
    else if (flag === "--permission-mode") permissionMode = value()
    else if (flag === "--mcp-config") mcpConfig = object(JSON.parse(value()) as Json)
  }
  return { sessionId: sessionId || randomUUID(), permissionMode, mcpServers: serversFrom(object(mcpConfig["mcpServers"])) }
}

function serversFrom(servers: JsonObject): McpServer[] {
  return Object.entries(servers).flatMap(([name, raw]): McpServer[] => {
    const server = object(raw)
    const headers = Object.fromEntries(Object.entries(object(server["headers"])).map(([key, value]) => [key, String(value)]))
    if (typeof server["url"] === "string") {
      return [{ transport: server["type"] === "sse" ? "sse" : "http", name, url: server["url"], headers }]
    }
    if (typeof server["command"] !== "string") return []
    const args = Array.isArray(server["args"]) ? server["args"].map(String) : []
    const env = Object.fromEntries(Object.entries(object(server["env"])).map(([key, value]) => [key, String(value)]))
    return [{ transport: "stdio", name, command: server["command"], args, env }]
  })
}

interface Pending {
  readonly resolve: (response: JsonObject) => void
}

class ClaudeWire implements TurnWire {
  private readonly pending = new Map<string, Pending>()
  private readonly uuids = new Map<number, string>()
  private readonly queued: string[] = []
  private readonly toolUses = new Map<string, { name: string; input: JsonObject }>()
  private readonly lastText = new Map<number, string>()
  private readonly open = new Map<string, number>()
  private readonly streams = new Map<number, { message: JsonObject; index: number }>()
  private readonly over = new Set<number>()
  private readonly held: Array<() => void> = []
  private readonly replays = new Map<string, JsonObject>()
  private readonly began = new Set<number>()
  postToolUse: string[] = []
  permissionMode: string

  constructor(
    private readonly write: (frame: JsonObject) => void,
    private readonly sessionId: string,
    private readonly cwd: string,
    permissionMode: string,
  ) {
    this.permissionMode = permissionMode
  }

  private frame(frame: JsonObject): void {
    this.write({ ...frame, session_id: this.sessionId, uuid: randomUUID() })
  }

  received(requestId: string, response: JsonObject): boolean {
    const pending = this.pending.get(requestId)
    if (!pending) return false
    this.pending.delete(requestId)
    pending.resolve(response)
    return true
  }

  private request(request: JsonObject): { id: string; answer: Promise<JsonObject> } {
    const id = randomUUID()
    const answer = new Promise<JsonObject>((resolve) => this.pending.set(id, { resolve }))
    this.write({ type: "control_request", request_id: id, request })
    return { id, answer }
  }

  queue(uuid: string, replay: JsonObject): void {
    this.queued.push(uuid)
    this.replays.set(uuid, replay)
  }

  private apiMessage(content: Json[], stopReason: string | null): JsonObject {
    return {
      id: `msg_${randomUUID()}`,
      type: "message",
      role: "assistant",
      model: MODEL,
      content,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 1 },
      context_management: null,
    }
  }

  private event(event: JsonObject): void {
    this.frame({ type: "stream_event", event, parent_tool_use_id: null })
  }

  private openMessage(turn: number): { message: JsonObject; index: number } {
    let open = this.streams.get(turn)
    if (!open) {
      const message = this.apiMessage([], null)
      this.event({ type: "message_start", message })
      open = { message, index: 0 }
      this.streams.set(turn, open)
    }
    return open
  }

  private closeMessage(turn: number, stopReason: "tool_use" | "end_turn" | null): void {
    if (!this.streams.has(turn)) return
    this.streams.delete(turn)
    if (stopReason === null) return
    this.event({ type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 5 } })
    this.event({ type: "message_stop" })
  }

  private whenQuiet(run: () => void): void {
    if (this.began.size > 0) this.held.push(run)
    else run()
  }

  private startBlock(turn: number, block: JsonObject): number {
    const open = this.openMessage(turn)
    this.event({ type: "content_block_start", index: open.index, content_block: block })
    return open.index
  }

  private endBlock(turn: number, block: JsonObject): void {
    const open = this.openMessage(turn)
    this.frame({ type: "assistant", message: { ...open.message, content: [block] }, parent_tool_use_id: null })
    this.event({ type: "content_block_stop", index: open.index })
    open.index += 1
  }

  private assistant(turn: number, content: JsonObject): void {
    this.startBlock(turn, content)
    this.endBlock(turn, content)
    if (content["type"] === "tool_use") this.closeMessage(turn, "tool_use")
  }

  private toolUse(turn: number, id: string, name: string, input: JsonObject): void {
    this.toolUses.set(id, { name, input })
    if (this.over.has(turn)) this.whenQuiet(() => this.assistant(turn, { type: "tool_use", id, name, input }))
    else this.assistant(turn, { type: "tool_use", id, name, input })
  }

  private async toolResult(turn: number, id: string, content: Json, result: Json, isError = false): Promise<void> {
    const use = this.toolUses.get(id)
    this.toolUses.delete(id)
    const frame = {
      type: "user",
      message: { role: "user", content: [{ tool_use_id: id, type: "tool_result", content, ...(isError ? { is_error: true } : {}) }] },
      parent_tool_use_id: null,
      timestamp: new Date().toISOString(),
      tool_use_result: result,
    }
    if (this.over.has(turn)) {
      this.whenQuiet(() => this.frame(frame))
      return
    }
    this.frame(frame)
    if (!use || isError || this.postToolUse.length === 0) return
    await new Promise((resolve) => setTimeout(resolve, HOOK_AFTER_RESULT_MS))
    if (!this.began.has(turn)) return
    await Promise.all(
      this.postToolUse.map(
        (callbackId) =>
          this.request({
            subtype: "hook_callback",
            callback_id: callbackId,
            input: {
              session_id: this.sessionId,
              transcript_path: "",
              cwd: this.cwd,
              permission_mode: this.permissionMode,
              hook_event_name: "PostToolUse",
              tool_name: use.name,
              tool_input: use.input,
              tool_response: result,
              tool_use_id: id,
            },
            tool_use_id: id,
          }).answer,
      ),
    )
  }

  uuidOf(turn: number): string | undefined {
    return this.uuids.get(turn)
  }

  private lifecycle(turn: number, state: "queued" | "started" | "completed" | "cancelled" | "discarded"): void {
    const uuid = this.uuids.get(turn)
    if (uuid) this.frame({ type: "command_lifecycle", command_uuid: uuid, state })
  }

  accepted(turn: number): void {
    this.uuids.set(turn, this.queued.shift() ?? randomUUID())
    this.lifecycle(turn, "queued")
  }

  begin(turn: number): void {
    this.began.add(turn)
    this.frame({ type: "system", subtype: "session_state_changed", state: "running" })
    this.lifecycle(turn, "started")
    const uuid = this.uuids.get(turn)
    const replay = uuid === undefined ? undefined : this.replays.get(uuid)
    if (uuid !== undefined && replay) {
      this.replays.delete(uuid)
      this.write({ ...replay, timestamp: new Date().toISOString() })
    }
    this.frame({ type: "system", subtype: "status", status: "requesting" })
    this.lastText.set(turn, "")
  }

  messageChunk(turn: number, kind: "text" | "thought", id: string, chunk: string): void {
    if (this.over.has(turn)) return
    if (!this.open.has(id)) {
      this.open.set(id, turn)
      this.startBlock(turn, kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "", signature: "" })
    }
    this.event({
      type: "content_block_delta",
      index: this.openMessage(turn).index,
      delta: kind === "text" ? { type: "text_delta", text: chunk } : { type: "thinking_delta", thinking: chunk },
    })
  }

  messageDone(turn: number, kind: "text" | "thought", id: string, text: string): void {
    this.open.delete(id)
    if (this.over.has(turn)) {
      this.whenQuiet(() => {
        this.startBlock(turn, kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "", signature: "" })
        this.event({
          type: "content_block_delta",
          index: this.openMessage(turn).index,
          delta: kind === "text" ? { type: "text_delta", text } : { type: "thinking_delta", thinking: text },
        })
        this.endBlock(turn, kind === "text" ? { type: "text", text } : { type: "thinking", thinking: text, signature: "mock" })
        this.closeMessage(turn, "end_turn")
      })
      return
    }
    this.endBlock(turn, kind === "text" ? { type: "text", text } : { type: "thinking", thinking: text, signature: "mock" })
    if (kind === "text") this.lastText.set(turn, text)
  }

  plan(turn: number, entries: readonly Json[]): Promise<void> {
    const id = `toolu_${randomUUID()}`
    const todos = entries.map((entry) => {
      const fields = object(entry)
      return { content: String(fields["content"] ?? ""), status: String(fields["status"] ?? "pending"), activeForm: String(fields["content"] ?? "") }
    })
    this.toolUse(turn, id, "TodoWrite", { todos })
    return this.toolResult(turn, id, "Todos have been modified successfully.", { oldTodos: [], newTodos: todos })
  }

  toolStarted(turn: number, id: string, tool: ToolStep): void {
    const name = tool.call ? `mcp__${tool.call.server}__${tool.call.tool}` : `mcp__mock__${tool.title}`
    this.toolUse(turn, id, name, object(tool.call?.arguments))
  }

  toolDone(turn: number, id: string, _tool: ToolStep, status: string, output: string | undefined, result: JsonObject | undefined): Promise<void> {
    const content = (result?.["content"] as Json | undefined) ?? [{ type: "text", text: output ?? "" }]
    return this.toolResult(turn, id, content, content, status === "failed")
  }

  commandStarted(turn: number, id: string, script: string, title: string): void {
    this.toolUse(turn, id, "Bash", { command: script, description: title })
  }

  commandDone(turn: number, id: string, _script: string, result: CommandResult): Promise<void> {
    const output = result.stdout + result.stderr
    const failed = result.code !== 0
    return this.toolResult(turn, id,
      failed ? `Exit code ${result.code}\n${output}` : output || "(Bash completed with no output)",
      { stdout: result.stdout, stderr: result.stderr, interrupted: false, isImage: false, noOutputExpected: output === "" },
      failed,
    )
  }

  editing(turn: number, id: string, path: string, _oldText: string | null, newText: string): void {
    this.toolUse(turn, id, "Write", { file_path: path, content: newText })
  }

  edited(turn: number, id: string, path: string, oldText: string | null, newText: string): Promise<void> {
    return this.toolResult(turn, id, `File ${oldText === null ? "created" : "updated"} successfully at: ${path}`, {
      type: oldText === null ? "create" : "update",
      filePath: path,
      content: newText,
      structuredPatch: oldText === null ? [] : [hunk(oldText, newText)],
      originalFile: oldText,
    })
  }

  private permissionTool(permission: PermissionStep): { name: string; input: JsonObject } {
    if (permission.kind === "edit") {
      const edit = permission.allow?.find((step) => step.do === "edit")
      const path = edit?.do === "edit" ? edit.path : permission.title
      return { name: "Write", input: { file_path: join(this.cwd, path), content: edit?.do === "edit" ? edit.newText : "" } }
    }
    return { name: "Bash", input: { command: permission.title, description: permission.title } }
  }

  permitted(turn: number, id: string, permission: PermissionStep): void {
    const tool = this.permissionTool(permission)
    this.toolUse(turn, id, tool.name, tool.input)
  }

  ask(turn: number, id: string, permission: PermissionStep): { handle: number; answer: Promise<Answer> } {
    const tool = this.permissionTool(permission)
    this.toolUse(turn, id, tool.name, tool.input)
    const request = this.request({
      subtype: "can_use_tool",
      tool_name: tool.name,
      display_name: tool.name,
      input: tool.input,
      description: permission.title,
      permission_suggestions: [],
      tool_use_id: id,
    })
    const handle = (this.handles += 1)
    this.requestIds.set(handle, request.id)
    const answer = request.answer.then((response): Answer => {
      this.requestIds.delete(handle)
      if (response["subtype"] !== "success") return "cancelled"
      return object(response["response"])["behavior"] === "allow" ? "allow" : "deny"
    })
    return { handle, answer }
  }

  private handles = 0
  private readonly requestIds = new Map<number, string>()

  answered(turn: number, id: string, _permission: PermissionStep, answer: Answer): Promise<void> {
    if (answer === "allow") return this.toolResult(turn, id, "Allowed.", { allowed: true })
    return this.toolResult(turn, id,
      "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.",
      "User rejected tool use",
      true,
    )
  }

  withdraw(handle: number): void {
    const requestId = this.requestIds.get(handle)
    this.requestIds.delete(handle)
    if (requestId === undefined) return
    this.pending.delete(requestId)
    this.write({ type: "control_cancel_request", request_id: requestId })
  }

  private result(turn: number, fields: JsonObject): void {
    const uuid = this.uuids.get(turn)
    this.lastText.delete(turn)
    this.over.add(turn)
    this.frame({
      type: "result",
      duration_ms: 0,
      duration_api_ms: 0,
      num_turns: 1,
      total_cost_usd: 0,
      permission_denials: [],
      modelUsage: {},
      usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      ...fields,
      ...(uuid ? { user_message_uuid: uuid } : {}),
    })
    this.lifecycle(turn, fields["subtype"] === "error_during_execution" ? "cancelled" : "completed")
    this.uuids.delete(turn)
    this.began.delete(turn)
    this.frame({ type: "system", subtype: "session_state_changed", state: "idle" })
    if (this.began.size === 0) for (const run of this.held.splice(0)) run()
  }

  private failure(turn: number, failure: Failure): void {
    this.closeMessage(turn, null)
    const shape = FAILURES[failure.kind]
    const text = failure.kind === "fail" ? (failure.said ?? failure.message) : shape.text
    const named = object(failure.rpc?.data)["errorKind"]
    const error = typeof named === "string" ? named : shape.error
    const message = { ...this.apiMessage([{ type: "text", text }], "stop_sequence"), model: "<synthetic>", usage: { input_tokens: 0, output_tokens: 0 } }
    this.frame({ type: "assistant", message, parent_tool_use_id: null, error, is_api_error_message: true })
    this.result(turn, {
      subtype: "success",
      is_error: true,
      result: text,
      stop_reason: "stop_sequence",
      terminal_reason: "api_error",
      ...(shape.status ? { api_error_status: shape.status } : {}),
    })
  }

  released(turn: number): void {
    this.over.delete(turn)
  }

  settled(turn: number, settled: Settled): void {
    switch (settled.kind) {
      case "refused": {
        const uuid = this.uuids.get(turn)
        if (uuid !== undefined) this.replays.delete(uuid)
        this.uuids.delete(turn)
        return
      }
      case "failed":
        this.failure(turn, settled.failure)
        return
      case "stopped": {
        if (settled.reason === "cancelled" && !this.began.has(turn)) {
          this.lifecycle(turn, "discarded")
          const uuid = this.uuids.get(turn)
          if (uuid !== undefined) this.replays.delete(uuid)
          this.uuids.delete(turn)
          return
        }
        if (settled.reason === "cancelled") {
          this.closeMessage(turn, null)
          this.frame({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] }, parent_tool_use_id: null })
          this.result(turn, { subtype: "error_during_execution", is_error: true, stop_reason: null, terminal_reason: "aborted_streaming", errors: [] })
          return
        }
        this.closeMessage(turn, "end_turn")
        const usage = object(settled.usage as Json | undefined)
        this.result(turn, {
          subtype: "success",
          is_error: false,
          result: this.lastText.get(turn) ?? "",
          stop_reason: settled.reason === "max_tokens" ? "max_tokens" : "end_turn",
          usage: {
            input_tokens: Number(usage["inputTokens"] ?? 10),
            output_tokens: Number(usage["outputTokens"] ?? 5),
            cache_read_input_tokens: Number(usage["cachedReadTokens"] ?? 0),
            cache_creation_input_tokens: Number(usage["cachedWriteTokens"] ?? 0),
          },
        })
        return
      }
    }
  }
}

function textOf(message: JsonObject): string {
  const content = object(message["message"])["content"]
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((block) => object(block))
    .filter((block) => block["type"] === "text")
    .map((block) => String(block["text"] ?? ""))
    .join("\n")
}

function providerOf(options: AgentOptions, argv: readonly string[]): ClaudeProvider | undefined {
  const settingsEnv = object(object(claudeArgvSettings(argv))["env"])
  return selected(settingsEnv) ?? selected(options.env) ?? undefined
}

export function serveClaudeStreamJson(given: AgentOptions, argv: readonly string[]): { exit(code: number): void } {
  const args = streamJsonArgs(argv)
  const provider = providerOf(given, argv)
  const options: AgentOptions = provider === undefined ? given : { ...given, provider }
  recordLaunch(options.control, argv, options.env, provider ?? null)
  const context = new AgentContext(options)
  const cwd = process.cwd()
  const write = (frame: JsonObject): void => void process.stdout.write(`${JSON.stringify(frame)}\n`)
  const wire = new ClaudeWire(write, args.sessionId, cwd, args.permissionMode)
  const host: TurnHost = {
    queue: "keep",
    steps: (text) => context.steps(text),
    fullAccess: () => wire.permissionMode === "bypassPermissions",
    exit: (code) => exit(code),
    ...hostOptions(options.profile, options),
    ...modelHost(launchedModel(context, options, modelEndpoint(options, { argv }), { surface: "native" })),
  }
  const session = new MockSession(args.sessionId, cwd, args.mcpServers, host, wire)
  const exit = (code: number): void => {
    void session.close()
    options.exit(code)
  }
  let started = false
  const reply = (requestId: Json | undefined, response: JsonObject): void =>
    write({ type: "control_response", response: { subtype: "success", request_id: requestId ?? null, response } })
  const control = (frame: JsonObject): void => {
    const request = object(frame["request"])
    const requestId = frame["request_id"]
    switch (request["subtype"]) {
      case "initialize": {
        const hooks = object(request["hooks"])
        const postToolUse = Array.isArray(hooks["PostToolUse"]) ? hooks["PostToolUse"] : []
        wire.postToolUse = postToolUse.flatMap((matcher) => {
          const ids = object(matcher)["hookCallbackIds"]
          return Array.isArray(ids) ? ids.map(String) : []
        })
        reply(requestId, initializeResponse(context.login(), wire.permissionMode, provider))
        return
      }
      case "interrupt":
        reply(requestId, { still_queued: session.cancel().flatMap((turn) => wire.uuidOf(turn) ?? []) })
        return
      case "set_model":
        session.config.set("model", claudeCliModel(typeof request["model"] === "string" && request["model"] !== "" ? request["model"] : undefined))
        reply(requestId, {})
        return
      case "set_permission_mode":
        wire.permissionMode = String(request["mode"] ?? wire.permissionMode)
        reply(requestId, {})
        return
      default:
        reply(requestId, {})
    }
  }
  const user = (frame: JsonObject): void => {
    if (!started) {
      started = true
      write({ ...systemInit(cwd, args, wire.permissionMode), session_id: args.sessionId, uuid: randomUUID() })
    }
    const uuid = typeof frame["uuid"] === "string" ? frame["uuid"] : randomUUID()
    wire.queue(uuid, { ...frame, session_id: args.sessionId, uuid, isReplay: true })
    session.prompt(textOf(frame))
  }
  const lines = createInterface({ input: process.stdin })
  lines.on("line", (line) => {
    if (line.trim() === "") return
    const frame = object(JSON.parse(line) as Json)
    switch (frame["type"]) {
      case "control_request":
        control(frame)
        return
      case "control_response": {
        const response = object(frame["response"])
        write(frame)
        wire.received(String(response["request_id"] ?? ""), response)
        return
      }
      case "user":
        user(frame)
        return
    }
  })
  lines.on("close", () => {
    void session.close().then(() => options.exit(0))
  })
  return { exit }
}
