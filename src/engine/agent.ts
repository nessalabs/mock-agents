import type { Readable, Writable } from "node:stream"
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { accountFile, readLogin, removeLogin, type LoginState } from "../accounts/store.js"
import { type Scenario, type Step, parseScenario, turnFor } from "../fixtures/scenario.js"
import { ControlFile } from "../eval/control.js"
import { controlTap, faultsReader } from "../eval/tap.js"
import { type AdversarialFaults, type ClientOptions, type LaunchSource, ModelClient, type ModelLaunch, type ModelListing, modelLaunch } from "../model/index.js"
import { AUTH_REQUIRED, type ErrorFrame, type Profile } from "../profiles/profile.js"
import { type Json, type JsonObject, Peer, RpcError } from "./jsonrpc.js"
import { mcpServers, type McpServer } from "./mcp.js"
import {
  type Answer,
  type CommandResult,
  type Deadlines,
  type Failure,
  MockSession,
  type ModelPort,
  type PermissionStep,
  type QuestionStep,
  type Request,
  type Settled,
  type ToolStep,
  type TurnHost,
  type TurnWire,
  TurnFailure,
} from "./turns.js"

export interface AgentOptions {
  readonly profile: Profile
  readonly fixtureServer?: McpServer
  readonly fixture?: Pick<TurnHost, "reserve" | "fixtureTool">
  readonly scenario: Scenario
  readonly control?: string
  readonly assumeSignedIn?: boolean
  readonly accountMethod?: "subscription" | "api-key"
  readonly provider?: string
  readonly env: NodeJS.ProcessEnv
  readonly exit: (code: number) => void
  readonly holdsAsks?: boolean
  readonly acceptBeforePause?: boolean
  readonly deadlines?: Deadlines
  readonly model?: ModelPort
}

function adversary(control: string): () => AdversarialFaults {
  const reader = faultsReader(control)
  return () => reader.faults().adversarial ?? {}
}

export function hostOptions(profile: Profile, options: AgentOptions): Partial<TurnHost> {
  const handshake = profile.mcpHandshake
  const callMeta = profile.mcpCallMeta
  const toolPermission = profile.requiresPermissionForTool
  return {
    env: options.env,
    ...(profile.accountVariable ? { accountVariable: profile.accountVariable } : {}),
    ...(handshake ? { handshake } : {}),
    ...(callMeta ? { callMeta } : {}),
    ...(toolPermission ? { requiresPermissionForTool: (tool) => toolPermission(tool, options.env) } : {}),
    ...(options.holdsAsks ? { holdsAsks: true } : {}),
    ...(options.control !== undefined ? { adversarial: adversary(options.control) } : {}),
    ...(options.acceptBeforePause ? { acceptBeforePause: true } : {}),
    ...(options.deadlines ? { deadlines: options.deadlines } : {}),
  }
}

export type ModelEndpoint = { readonly port: ModelPort } | { readonly launch: ModelLaunch } | null

export function modelEndpoint(options: AgentOptions, source: Omit<LaunchSource, "env">): ModelEndpoint {
  if (options.model) return { port: options.model }
  const launch = modelLaunch(options.profile.agent, { ...source, env: options.env })
  return launch ? { launch } : null
}

export function launchedModel(
  context: AgentContext,
  options: AgentOptions,
  endpoint: ModelEndpoint,
  client: Pick<ClientOptions, "surface" | "listing" | "role"> = {},
): Pick<TurnHost, "loginFailure"> & { readonly model?: ModelPort; readonly launchModel?: string } {
  const login = { loginFailure: () => context.loginFailure() }
  if (!endpoint) return login
  if ("port" in endpoint) return { ...login, model: endpoint.port }
  const control = options.control !== undefined ? { control: options.control, adversarial: adversary(options.control) } : {}
  return { model: new ModelClient(endpoint.launch, { ...control, ...client }), loginFailure: () => undefined, launchModel: endpoint.launch.model }
}

export function modelHost(launched: ReturnType<typeof launchedModel>): Pick<TurnHost, "loginFailure"> & Partial<Pick<TurnHost, "model">> {
  return { loginFailure: launched.loginFailure, ...(launched.model ? { model: launched.model } : {}) }
}

function offersDefaultModel(view: JsonObject): boolean {
  const options = view["configOptions"]
  if (!Array.isArray(options)) return false
  return options.some((option) => {
    if (typeof option !== "object" || option === null || Array.isArray(option) || option["id"] !== "model") return false
    const values = option["options"]
    return Array.isArray(values) && values.some((value) => typeof value === "object" && value !== null && !Array.isArray(value) && value["value"] === "default")
  })
}

export function questionParams(step: QuestionStep, sessionId: string): JsonObject {
  return {
    sessionId,
    mode: "form",
    message: step.message,
    requestedSchema: {
      type: "object",
      properties: Object.fromEntries(
        step.fields.map((field) => [
          field.key,
          {
            type: "string",
            description: field.prompt,
            oneOf: field.options.map((option) => ({ const: option.value, title: option.label })),
          },
        ]),
      ),
    },
  }
}

export function textOf(prompt: Json): string {
  if (!Array.isArray(prompt)) return ""
  return prompt
    .map((block) =>
      typeof block === "object" && block !== null && !Array.isArray(block) && block["type"] === "text"
        ? String(block["text"])
        : "",
    )
    .join("\n")
}

export class AgentContext {
  constructor(readonly options: AgentOptions) {}

  get profile(): Profile {
    return this.options.profile
  }

  login(): LoginState {
    if (this.options.provider !== undefined) {
      return { kind: "signed-in", login: { account: this.options.provider, method: "subscription", expiresAt: null, limited: false } }
    }
    if (this.options.assumeSignedIn) {
      return {
        kind: "signed-in",
        login: { account: "mock@example.com", method: this.options.accountMethod ?? "subscription", expiresAt: null, limited: false },
      }
    }
    if (this.profile.agent === "kiro" && this.options.env["KIRO_API_KEY"]) {
      return {
        kind: "signed-in",
        login: { account: "kiro-api-key", method: "api-key", expiresAt: null, limited: false },
      }
    }
    const location = this.profile.account
    if (!location) return { kind: "signed-out" }
    return readLogin(accountFile(location, this.options.env), new Date())
  }

  logout(): void {
    const location = this.profile.account
    if (!location || this.options.assumeSignedIn) return
    removeLogin(accountFile(location, this.options.env))
  }

  switched(name: ControlFile): boolean {
    const control = this.options.control
    if (control === undefined) return false
    return existsSync(join(control, name)) || existsSync(join(control, `${this.profile.agent}.${name}`))
  }

  loginFailure(): Failure | undefined {
    if (!this.profile.account) return undefined
    const login = this.login()
    if (login.kind === "expired") return { kind: "sign-in-expired", message: "sign-in expired" }
    if (login.kind !== "signed-in") return { kind: "auth-required", message: "Authentication required" }
    if (login.login.limited) return { kind: "usage-limit", message: "usage limit" }
    return undefined
  }

  steps(text: string, blocks: Json = []): readonly Step[] {
    const chosen = turnFor(this.nextTurnOverride() ?? this.options.scenario, text, blocks)
    if (!chosen) throw new TurnFailure({ kind: "fail", message: "No scenario turn answers this prompt" })
    return chosen.steps
  }

  private nextTurnOverride(): Scenario | undefined {
    if (this.options.control === undefined) return undefined
    const file = join(this.options.control, ControlFile.NextTurn)
    if (!existsSync(file)) return undefined
    const text = readFileSync(file, "utf8")
    rmSync(file)
    try {
      return parseScenario({ turns: [JSON.parse(text) as Json] })
    } catch (caught) {
      throw new TurnFailure({ kind: "fail", message: `${ControlFile.NextTurn}: ${caught instanceof Error ? caught.message : String(caught)}` })
    }
  }
}

interface Prompt {
  readonly resolve: (value: Json) => void
  readonly reject: (error: RpcError) => void
}

class AcpWire implements TurnWire {
  private readonly prompts = new Map<number, Prompt>()
  pending: Prompt | undefined

  constructor(
    private readonly peer: Peer,
    private readonly profile: Profile,
    private readonly sessionId: string,
    private readonly cwd: string,
    private readonly asks: () => boolean,
    private readonly typedFailures: () => boolean,
  ) {}

  private update(update: JsonObject): void {
    this.peer.notify("session/update", { sessionId: this.sessionId, update })
  }

  accepted(turn: number): void {
    if (this.pending) this.prompts.set(turn, this.pending)
    this.pending = undefined
  }

  begin(): void {
    return
  }

  messageChunk(_turn: number, kind: "text" | "thought", id: string, chunk: string): void {
    this.update({
      sessionUpdate: kind === "text" ? "agent_message_chunk" : "agent_thought_chunk",
      messageId: id,
      content: { type: "text", text: chunk },
    })
  }

  messageDone(): void {
    return
  }

  plan(_turn: number, entries: readonly Json[]): void {
    this.update({ sessionUpdate: "plan", entries: [...entries] })
  }

  toolStarted(_turn: number, id: string, tool: ToolStep): void {
    const kind = this.profile.mcpToolKind ?? tool.kind ?? "other"
    const meta = this.profile.toolMeta?.({
      title: tool.title,
      kind: tool.kind ?? kind,
      ...(tool.call ? { call: tool.call } : {}),
    })
    const rawInput = tool.rawInput ?? (tool.call ? (tool.call.arguments ?? {}) : undefined)
    this.update({
      sessionUpdate: "tool_call",
      toolCallId: id,
      title: tool.title,
      kind,
      status: "pending",
      ...(tool.locations ? { locations: tool.locations.map((path) => ({ path })) } : {}),
      ...(rawInput !== undefined ? { rawInput } : {}),
      ...(meta ? { _meta: meta } : {}),
    })
    this.update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress" })
  }

  toolProgress(_turn: number, id: string): void {
    this.update({ sessionUpdate: "tool_call_update", toolCallId: id, status: "in_progress" })
  }

  toolDone(_turn: number, id: string, _tool: ToolStep, status: string, output: string | undefined): void {
    this.update({
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status,
      ...(output === undefined ? {} : { content: [{ type: "content", content: { type: "text", text: output } }] }),
    })
  }

  commandStarted(_turn: number, id: string, script: string, title: string): void {
    const meta = this.profile.toolMeta?.({ title, kind: "execute" })
    this.update({
      sessionUpdate: "tool_call",
      toolCallId: id,
      title,
      kind: "execute",
      status: "in_progress",
      rawInput: { command: script },
      ...(meta ? { _meta: meta } : {}),
    })
  }

  commandDone(_turn: number, id: string, _script: string, result: CommandResult): void {
    this.update({
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status: result.code === 0 ? "completed" : "failed",
      content: [{ type: "content", content: { type: "text", text: result.stdout + result.stderr } }],
    })
  }

  edited(_turn: number, id: string, path: string, oldText: string | null, newText: string): void {
    const title = `Edit ${path}`
    const meta = this.profile.toolMeta?.({ title, kind: "edit" })
    this.update({
      sessionUpdate: "tool_call",
      toolCallId: id,
      title,
      kind: "edit",
      status: "completed",
      locations: [{ path }],
      content: [{ type: "diff", path, oldText, newText }],
      ...(meta ? { _meta: meta } : {}),
    })
  }

  private toolCall(id: string, permission: PermissionStep): JsonObject {
    const diffs =
      permission.kind === "edit"
        ? (permission.allow ?? []).flatMap((step) => {
            if (step.do !== "edit") return []
            const path = join(this.cwd, step.path)
            const current = this.profile.permissionShowsOldText === false || !existsSync(path) ? null : readFileSync(path, "utf8")
            return [{ type: "diff", path, oldText: current, newText: step.newText }]
          })
        : []
    const kind = permission.kind ?? "other"
    const meta = this.profile.toolMeta?.({ title: permission.title, kind, ...(permission.call ? { call: permission.call } : {}) })
    const rawInput = permission.rawInput ?? (permission.call ? (permission.call.arguments ?? {}) : undefined) ?? this.profile.permissionRawInput?.(permission)
    return {
      toolCallId: id,
      title: permission.title,
      kind,
      status: "pending",
      ...(rawInput !== undefined ? { rawInput } : {}),
      ...(meta ? { _meta: meta } : {}),
      ...(diffs.length > 0 ? { content: diffs, locations: diffs.map((diff) => ({ path: diff.path })) } : {}),
    }
  }

  permitted(_turn: number, id: string, permission: PermissionStep): void {
    this.update({ sessionUpdate: "tool_call", ...this.toolCall(id, permission) })
  }

  ask(_turn: number, id: string, permission: PermissionStep, requestId?: number): { handle: number; answer: Promise<Answer> } {
    const toolCall = this.toolCall(id, permission)
    this.update({ sessionUpdate: "tool_call", ...toolCall })
    const request = this.peer.request("session/request_permission", {
      sessionId: this.sessionId,
      toolCall,
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    }, requestId)
    return {
      handle: request.id,
      answer: request.result.then((answer): Answer => {
        const outcome = typeof answer === "object" && answer !== null && !Array.isArray(answer) ? answer["outcome"] : undefined
        if (typeof outcome !== "object" || outcome === null || Array.isArray(outcome)) return "cancelled"
        if (outcome["outcome"] !== "selected") return "cancelled"
        if (outcome["optionId"] === "allow_once") return "allow"
        return this.profile.rejectCancels?.(permission.kind ?? "other") ? "cancelled" : "deny"
      }),
    }
  }

  takesQuestions(): boolean {
    return this.asks()
  }

  question(_turn: number, step: QuestionStep): Request<Json> {
    const request = this.peer.request("elicitation/create", questionParams(step, this.sessionId))
    return { handle: request.id, answer: request.result }
  }

  accept(): Request<void> {
    const request = this.peer.request("session/accept", { sessionId: this.sessionId })
    return {
      handle: request.id,
      answer: request.result.then(
        () => undefined,
        () => undefined,
      ),
    }
  }

  answered(_turn: number, id: string, _permission: PermissionStep, answer: Answer): void {
    this.update({ sessionUpdate: "tool_call_update", toolCallId: id, status: answer === "allow" ? "completed" : "failed" })
  }

  editing(): void {
    return
  }

  withdraw(handle: number): void {
    this.peer.forget(handle)
  }

  private frame(failure: Failure): ErrorFrame {
    switch (failure.kind) {
      case "usage-limit":
        return this.profile.usageLimit
      case "sign-in-expired":
        return this.profile.signInExpired
      case "auth-required":
        return AUTH_REQUIRED
      case "fail":
        return { code: -32603, message: failure.message, ...failure.rpc }
    }
  }

  settled(turn: number, settled: Settled): void {
    const prompt = this.prompts.get(turn)
    this.prompts.delete(turn)
    if (!prompt) return
    switch (settled.kind) {
      case "stopped": {
        const failure = settled.sessionFailure
        if (failure && !this.typedFailures()) this.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: failure.title } })
        prompt.resolve({
          stopReason: settled.reason,
          ...(settled.usage ? { usage: settled.usage } : {}),
          ...(failure && this.typedFailures()
            ? { _meta: { jetbrains: { air: { sessionFailure: { severity: failure.severity, category: failure.category, title: failure.title, actions: [...failure.actions] } } } } }
            : {}),
        })
        return
      }
      case "failed": {
        const frame = this.frame(settled.failure)
        const said = settled.failure.said ?? this.profile.failureText?.(settled.failure.kind)
        if (said !== undefined) this.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: said } })
        prompt.reject(new RpcError(frame.code, frame.message, frame.data))
        return
      }
      case "refused":
        prompt.reject(new RpcError(-32603, settled.reason === "busy" ? "A prompt is already running" : "Session closed"))
        return
    }
  }
}

interface Live {
  readonly session: MockSession
  readonly wire: AcpWire
  readonly addedModels: readonly string[]
  readonly shownModel?: string
  readonly fallbackModel?: string
  runningModel?: string
}

function choiceValues(option: JsonObject): string[] {
  const choices = option["options"]
  return Array.isArray(choices)
    ? choices.flatMap((choice) => (typeof choice === "object" && choice !== null && !Array.isArray(choice) && typeof choice["value"] === "string" ? [choice["value"]] : []))
    : []
}

export class MockAgent {
  private readonly sessions = new Map<string, Live>()
  private readonly listing: ModelListing = { listing: null }
  private readonly context: AgentContext
  private takesQuestions = false
  private takesSessionFailures = false

  constructor(
    private readonly peer: Peer,
    private readonly options: AgentOptions,
  ) {
    this.context = new AgentContext(options)
    const handle = (method: string, run: (params: JsonObject) => Promise<Json> | Json): void =>
      peer.handle(method, run)
    handle("initialize", (params) => this.initialize(params))
    handle("authenticate", () => this.authenticate())
    handle("session/new", (params) => this.newSession(params))
    handle("session/resume", (params) => this.resumeSession(params))
    handle("session/load", (params) => this.resumeSession(params))
    handle("session/set_mode", (params) => this.setMode(params))
    handle("session/set_config_option", (params) => this.setConfig(params))
    handle("session/prompt", (params) => this.prompt(params))
    handle("_session/steering", (params) => this.steer(params))
    handle("session/close", (params) => this.close(params))
    handle("session/list", (params) => this.list(params))
    handle("session/fork", (params) => this.fork(params))
    handle("logout", () => this.logout())
    peer.onNotification("session/cancel", (params) => this.cancel(params))
    peer.onClose(() => void this.shutdown())
  }

  private get profile(): Profile {
    return this.options.profile
  }

  private initialize(params: JsonObject): Json {
    const capabilities = params["clientCapabilities"]
    const elicitation = typeof capabilities === "object" && capabilities !== null && !Array.isArray(capabilities) ? capabilities["elicitation"] : undefined
    this.takesQuestions = typeof elicitation === "object" && elicitation !== null && !Array.isArray(elicitation) && elicitation["form"] !== undefined
    this.takesSessionFailures = asksForSessionFailures(capabilities)
    const result = this.profile.initialize()
    const status = this.profile.authStatus(this.context.login())
    if (status) setImmediate(() => this.peer.notify("_auth/status_update", status))
    return result
  }

  private authenticate(): Json {
    if (!this.profile.account) return {}
    if (this.context.login().kind !== "signed-in") throw new RpcError(AUTH_REQUIRED.code, AUTH_REQUIRED.message)
    return {}
  }

  private logout(): Json {
    try {
      this.context.logout()
    } catch (caught) {
      throw new RpcError(-32603, caught instanceof Error ? caught.message : String(caught))
    }
    return {}
  }

  private requireLogin(): void {
    if (!this.profile.account) return
    const login = this.context.login()
    if (login.kind === "expired") {
      const frame = this.profile.signInExpired
      throw new RpcError(frame.code, frame.message, frame.data)
    }
    if (login.kind !== "signed-in") throw new RpcError(AUTH_REQUIRED.code, AUTH_REQUIRED.message)
  }

  private open(
    id: string,
    params: JsonObject,
    opening: "session/new" | "session/resume",
    launched = launchedModel(this.context, this.options, modelEndpoint(this.options, { sessionParams: params }), { listing: this.listing }),
  ): Live {
    const cwd = String(params["cwd"] ?? process.cwd())
    const wire = new AcpWire(this.peer, this.profile, id, cwd, () => this.takesQuestions, () => this.takesSessionFailures)
    const host: TurnHost = {
      queue: this.profile.promptQueue,
      ...(this.profile.steering ? { steering: this.profile.steering } : {}),
      steps: (text, blocks) => this.context.steps(text, blocks),
      ...this.options.fixture,
      fullAccess: (session) => this.profile.fullAccessMode !== null && session.mode === this.profile.fullAccessMode,
      exit: (code) => this.exit(code),
      ...hostOptions(this.profile, this.options),
      ...modelHost(launched),
      configuration: (session) => this.configuration(session),
    }
    const servers = mcpServers(params["mcpServers"] ?? [])
    const fixtureServer = this.options.fixtureServer
    if (fixtureServer && !servers.some(server => server.name === fixtureServer.name)) servers.push(fixtureServer)
    const session = new MockSession(id, cwd, servers, host, wire)
    session.opening = opening
    if (launched.launchModel !== undefined && !offersDefaultModel(this.profile.sessionNew(id, cwd))) session.config.set("model", launched.launchModel)
    const meta = params["_meta"]
    const systemPrompt = typeof meta === "object" && meta !== null && !Array.isArray(meta) ? meta["systemPrompt"] : undefined
    if (typeof systemPrompt === "string") session.systemPrompt = systemPrompt
    const pick = this.profile.modelPick?.(params, this.options.env)
    const added = pick?.added ?? []
    const offered = this.baseModelOption(session)
    const shown = pick?.asked !== undefined && offered && choiceValues(this.withAddedModels(offered, added)).includes(pick.asked) ? pick.asked : undefined
    const runs = opening !== "session/new" && shown !== undefined ? shown : pick?.runs
    const live: Live = {
      session,
      wire,
      addedModels: added,
      ...(shown ? { shownModel: shown } : {}),
      ...(pick ? { fallbackModel: pick.fallback } : {}),
    }
    if (pick) live.runningModel = runs === undefined || runs === "default" ? pick.fallback : runs
    this.sessions.set(id, live)
    return live
  }

  private newSession(params: JsonObject): Json {
    if (this.context.switched(ControlFile.SessionNew)) throw new RpcError(AUTH_REQUIRED.code, AUTH_REQUIRED.message)
    const id = randomUUID()
    const launched = launchedModel(this.context, this.options, modelEndpoint(this.options, { sessionParams: params }), { listing: this.listing })
    if (this.profile.sessionNewNeedsLogin && launched.launchModel === undefined) this.requireLogin()
    const live = this.open(id, params, "session/new", launched)
    const modes = this.profile.sessionNew(id, live.session.cwd)["modes"]
    if (typeof modes === "object" && modes !== null && !Array.isArray(modes)) {
      live.session.mode = String(modes["currentModeId"] ?? "")
    }
    const result = this.view(live.session)
    const later = this.profile.sessionNotifications(id)
    if (later.length > 0) setImmediate(() => later.forEach((update) => this.peer.notify("session/update", update)))
    return result
  }

  private list(params: JsonObject): Json {
    const cwd = typeof params["cwd"] === "string" ? params["cwd"] : undefined
    const sessions = [...this.sessions.values()]
      .map((live) => live.session)
      .filter((session) => cwd === undefined || session.cwd === cwd)
      .map((session) => ({ sessionId: session.id, cwd: session.cwd }))
    return { sessions }
  }

  private fork(params: JsonObject): Json {
    const from = this.sessions.get(String(params["sessionId"] ?? ""))
    if (!from) throw new RpcError(-32602, `session not found: ${String(params["sessionId"])}`)
    return this.newSession({ ...params, cwd: params["cwd"] ?? from.session.cwd })
  }

  private resumeSession(params: JsonObject): Json {
    if (this.context.switched(ControlFile.SessionResume)) throw new RpcError(-32603, "Internal error")
    const id = String(params["sessionId"] ?? "")
    if (!id) throw new RpcError(-32602, "sessionId is required")
    const live = this.sessions.get(id) ?? this.open(id, params, "session/resume")
    const result = this.view(live.session)
    delete result["sessionId"]
    return result
  }

  private view(session: MockSession): JsonObject {
    const result = this.profile.sessionNew(session.id, session.cwd)
    const modes = result["modes"]
    if (session.mode !== null && typeof modes === "object" && modes !== null && !Array.isArray(modes)) {
      result["modes"] = { ...modes, currentModeId: session.mode }
    }
    const options = result["configOptions"]
    if (Array.isArray(options)) {
      result["configOptions"] = options.map((option) => {
        if (typeof option !== "object" || option === null || Array.isArray(option)) return option
        const id = String(option["id"] ?? "")
        const live = this.sessions.get(session.id)
        const value = id === "mode" && session.mode !== null ? session.mode : session.config.get(id) ?? (id === "model" ? live?.shownModel : undefined)
        const offered = id === "model" ? this.withAddedModels(option, live?.addedModels ?? []) : option
        return value === undefined ? offered : { ...offered, currentValue: value }
      })
    }
    return result
  }

  private withAddedModels(option: JsonObject, added: readonly string[]): JsonObject {
    const listed = choiceValues(option)
    const missing = [...new Set(added)].filter((value) => !listed.includes(value))
    const choices = option["options"]
    return missing.length === 0 || !Array.isArray(choices) ? option : { ...option, options: [...choices, ...missing.map((value) => ({ value, name: value }))] }
  }

  private baseModelOption(session: MockSession): JsonObject | undefined {
    const options = this.profile.sessionNew(session.id, session.cwd)["configOptions"]
    const found = Array.isArray(options) ? options.find((option) => typeof option === "object" && option !== null && !Array.isArray(option) && option["id"] === "model") : undefined
    return typeof found === "object" && found !== null && !Array.isArray(found) ? found : undefined
  }

  private configuration(session: MockSession): JsonObject {
    const options = this.view(session)["configOptions"]
    const value = (id: string): string => {
      if (!Array.isArray(options)) return ""
      const found = options.find((option) => typeof option === "object" && option !== null && !Array.isArray(option) && option["id"] === id)
      return typeof found === "object" && found !== null && !Array.isArray(found) ? String(found["currentValue"] ?? "") : ""
    }
    return { model: this.sessions.get(session.id)?.runningModel || value("model") || (this.profile.modeIsModel ? (session.mode ?? "") : ""), mode: session.mode ?? value("mode") }
  }

  private live(params: JsonObject): Live {
    const live = this.sessions.get(String(params["sessionId"] ?? ""))
    if (!live) throw new RpcError(-32002, `Session not found: ${String(params["sessionId"])}`)
    return live
  }

  private setMode(params: JsonObject): Json {
    const { session } = this.live(params)
    const asked = this.offeredMode(session, params["modeId"])
    const elsewhere = this.context.switched(ControlFile.ModeElsewhere) ? this.otherMode(session, asked) : undefined
    session.mode = elsewhere ?? asked
    this.peer.notify("session/update", {
      sessionId: session.id,
      update: { sessionUpdate: "current_mode_update", currentModeId: session.mode },
    })
    return {}
  }

  private modeIds(session: MockSession): string[] {
    const view = this.view(session)
    const modes = view["modes"]
    const available = typeof modes === "object" && modes !== null && !Array.isArray(modes) ? modes["availableModes"] : undefined
    if (!Array.isArray(available)) {
      const options = view["configOptions"]
      const option = Array.isArray(options) ? options.find((each) => typeof each === "object" && each !== null && !Array.isArray(each) && each["id"] === "mode") : undefined
      return typeof option === "object" && option !== null && !Array.isArray(option) ? choiceValues(option) : []
    }
    return available.flatMap((mode) => (typeof mode === "object" && mode !== null && !Array.isArray(mode) && typeof mode["id"] === "string" ? [mode["id"]] : []))
  }

  private offeredMode(session: MockSession, asked: Json | undefined): string {
    if (this.profile.refusesUnknownMode && (typeof asked !== "string" || !this.modeIds(session).includes(asked))) throw new RpcError(-32602, "Invalid params")
    return String(asked ?? "")
  }

  private otherMode(session: MockSession, asked: string): string | undefined {
    return this.modeIds(session).find((id) => id !== asked && id !== session.mode)
  }

  private setConfig(params: JsonObject): Json {
    const { session } = this.live(params)
    const id = String(params["configId"] ?? "")
    const value = String(params["value"] ?? "")
    if (id === "model" && this.context.switched(ControlFile.Model)) throw new RpcError(-32603, "Internal error")
    if (id === "mode") session.mode = this.offeredMode(session, params["value"])
    else session.config.set(id, value)
    const live = this.sessions.get(session.id)
    if (id === "model" && live?.fallbackModel !== undefined) live.runningModel = value === "" || value === "default" ? live.fallbackModel : value
    return { configOptions: this.view(session)["configOptions"] ?? [] }
  }

  private prompt(params: JsonObject): Promise<Json> {
    const live = this.live(params)
    const blocks = params["prompt"] ?? []
    const text = textOf(blocks)
    return new Promise<Json>((resolve, reject) => {
      live.wire.pending = { resolve, reject }
      live.session.prompt(text, blocks)
    })
  }

  private steer(params: JsonObject): Json {
    if (!this.profile.steering) throw new RpcError(-32601, "Method not found: _session/steering")
    const live = this.live(params)
    const answer = live.session.steer(textOf(params["prompt"] ?? []))
    switch (answer) {
      case "injected":
      case "startedNewTurn":
        return { outcome: answer }
      case "promptRequired":
        return { outcome: answer, reason: "noRunningTurn" }
      case "closed":
        throw new RpcError(-32603, "Session closed")
      case "unsupported":
        throw new RpcError(-32601, "Method not found: _session/steering")
    }
  }

  private cancel(params: JsonObject): void {
    this.sessions.get(String(params["sessionId"] ?? ""))?.session.cancel()
  }

  private async close(params: JsonObject): Promise<Json> {
    const live = this.live(params)
    this.sessions.delete(live.session.id)
    await live.session.close()
    return {}
  }

  exit(code: number): void {
    for (const live of this.sessions.values()) void live.session.close()
    this.options.exit(code)
  }

  private async shutdown(): Promise<void> {
    for (const live of this.sessions.values()) await live.session.close()
    this.sessions.clear()
    this.options.exit(0)
  }
}

export function serve(options: AgentOptions, input: Readable = process.stdin, output: Writable = process.stdout): MockAgent {
  const agent: { current?: MockAgent } = {}
  const exit = (code: number): void => (agent.current ? agent.current.exit(code) : options.exit(code))
  agent.current = new MockAgent(new Peer(input, output, controlTap(options.control, options.env, exit)), options)
  return agent.current
}

function asksForSessionFailures(capabilities: Json | undefined): boolean {
  const air = pathOf(capabilities, ["_meta", "jetbrains", "air"])
  if (typeof air !== "object" || air === null || Array.isArray(air)) return false
  const asked = air["capabilities"]
  return Array.isArray(asked) && asked.includes("sessionFailure")
}

function pathOf(value: Json | undefined, keys: readonly string[]): Json | undefined {
  let at = value
  for (const key of keys) {
    if (typeof at !== "object" || at === null || Array.isArray(at)) return undefined
    at = at[key]
  }
  return at
}
