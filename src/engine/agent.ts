import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative } from "node:path"
import { accountFile, readLogin, removeLogin, type LoginState } from "../accounts/store.js"
import { type Scenario, type Step, parseScenario, turnFor } from "../fixtures/scenario.js"
import { AUTH_REQUIRED, type ErrorFrame, type Profile } from "../profiles/profile.js"
import { type Json, type JsonObject, Peer, RpcError } from "./jsonrpc.js"
import { McpClients, mcpServers } from "./mcp.js"
import {
  type Effect,
  type Outcome,
  type SessionEvent,
  type SessionState,
  initialSession,
  mayEmit,
  step,
} from "./session.js"

export interface AgentOptions {
  readonly profile: Profile
  readonly scenario: Scenario
  readonly control?: string
  readonly assumeSignedIn?: boolean
  readonly env: NodeJS.ProcessEnv
  readonly exit: (code: number) => void
}

class TurnFailure extends Error {
  constructor(readonly frame: ErrorFrame) {
    super(frame.message)
  }
}

class TurnCancelled extends Error {}

interface Waiter {
  readonly resolve: (value: Json) => void
}

interface Live {
  state: SessionState
  readonly id: string
  readonly cwd: string
  readonly mcp: McpClients
  mode: string | null
  readonly config: Map<string, string>
  readonly prompts: Map<number, { resolve: (value: Json) => void; reject: (error: RpcError) => void }>
  readonly texts: Map<number, string>
  readonly aborts: Map<number, AbortController>
  readonly asks: Map<number, { request: number; waiter: Waiter }>
  readonly failures: Map<number, RpcError>
  readonly usages: Map<number, JsonObject>
}

function textOf(prompt: Json): string {
  if (!Array.isArray(prompt)) return ""
  return prompt
    .map((block) =>
      typeof block === "object" && block !== null && !Array.isArray(block) && block["type"] === "text"
        ? String(block["text"])
        : "",
    )
    .join("\n")
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new TurnCancelled())
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop)
      resolve()
    }, ms)
    const stop = (): void => {
      clearTimeout(timer)
      reject(new TurnCancelled())
    }
    signal.addEventListener("abort", stop, { once: true })
  })
}

function inside(cwd: string, path: string): string {
  const full = isAbsolute(path) ? path : join(cwd, path)
  const rel = relative(cwd, full)
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${path} is outside the session folder`)
  return full
}

export class MockAgent {
  private readonly sessions = new Map<string, Live>()
  private scenario: Scenario
  private incoming:
    | { text: string; resolve: (value: Json) => void; reject: (error: RpcError) => void }
    | undefined

  constructor(
    private readonly peer: Peer,
    private readonly options: AgentOptions,
  ) {
    this.scenario = options.scenario
    const handle = (method: string, run: (params: JsonObject) => Promise<Json> | Json): void =>
      peer.handle(method, run)
    handle("initialize", () => this.initialize())
    handle("authenticate", () => this.authenticate())
    handle("session/new", (params) => this.newSession(params))
    handle("session/resume", (params) => this.resumeSession(params))
    handle("session/load", (params) => this.resumeSession(params))
    handle("session/set_mode", (params) => this.setMode(params))
    handle("session/set_config_option", (params) => this.setConfig(params))
    handle("session/prompt", (params) => this.prompt(params))
    handle("session/close", (params) => this.close(params))
    handle("logout", () => this.logout())
    peer.onNotification("session/cancel", (params) => this.cancel(params))
    peer.onClose(() => void this.shutdown())
  }

  private get profile(): Profile {
    return this.options.profile
  }

  private login(): LoginState {
    if (this.options.assumeSignedIn) {
      return {
        kind: "signed-in",
        login: { account: "mock@example.com", method: "subscription", expiresAt: null, limited: false },
      }
    }
    const location = this.profile.account
    if (!location) return { kind: "signed-out" }
    return readLogin(accountFile(location, this.options.env), new Date())
  }

  private switched(name: string): boolean {
    return this.options.control !== undefined && existsSync(join(this.options.control, name))
  }

  private initialize(): Json {
    const result = this.profile.initialize()
    const status = this.profile.authStatus(this.login())
    if (status) setImmediate(() => this.peer.notify("_auth/status_update", status))
    return result
  }

  private authenticate(): Json {
    if (!this.profile.account) return {}
    if (this.login().kind !== "signed-in") throw new RpcError(AUTH_REQUIRED.code, AUTH_REQUIRED.message)
    return {}
  }

  private logout(): Json {
    const location = this.profile.account
    if (!location || this.options.assumeSignedIn) return {}
    try {
      removeLogin(accountFile(location, this.options.env))
    } catch (caught) {
      throw new RpcError(-32603, caught instanceof Error ? caught.message : String(caught))
    }
    return {}
  }

  private requireLogin(): void {
    if (!this.profile.account) return
    const login = this.login()
    if (login.kind === "expired") {
      const frame = this.profile.signInExpired
      throw new RpcError(frame.code, frame.message, frame.data)
    }
    if (login.kind !== "signed-in") throw new RpcError(AUTH_REQUIRED.code, AUTH_REQUIRED.message)
  }

  private open(id: string, params: JsonObject): Live {
    const cwd = String(params["cwd"] ?? process.cwd())
    const live: Live = {
      state: initialSession,
      id,
      cwd,
      mcp: new McpClients(mcpServers(params["mcpServers"] ?? [])),
      mode: null,
      config: new Map(),
      prompts: new Map(),
      texts: new Map(),
      aborts: new Map(),
      asks: new Map(),
      failures: new Map(),
      usages: new Map(),
    }
    this.sessions.set(id, live)
    return live
  }

  private newSession(params: JsonObject): Json {
    if (this.switched("session-new")) throw new RpcError(AUTH_REQUIRED.code, AUTH_REQUIRED.message)
    if (this.profile.sessionNewNeedsLogin) this.requireLogin()
    const id = randomUUID()
    const live = this.open(id, params)
    const result = this.profile.sessionNew(id, live.cwd)
    const modes = result["modes"]
    if (typeof modes === "object" && modes !== null && !Array.isArray(modes)) {
      live.mode = String(modes["currentModeId"] ?? "")
    }
    const later = this.profile.sessionNotifications(id)
    if (later.length > 0) setImmediate(() => later.forEach((update) => this.peer.notify("session/update", update)))
    return result
  }

  private resumeSession(params: JsonObject): Json {
    if (this.switched("session-resume")) throw new RpcError(-32603, "Internal error")
    const id = String(params["sessionId"] ?? "")
    if (!id) throw new RpcError(-32602, "sessionId is required")
    const live = this.sessions.get(id) ?? this.open(id, params)
    const result = this.view(live)
    delete result["sessionId"]
    return result
  }

  private view(live: Live): JsonObject {
    const result = this.profile.sessionNew(live.id, live.cwd)
    const modes = result["modes"]
    if (live.mode !== null && typeof modes === "object" && modes !== null && !Array.isArray(modes)) {
      result["modes"] = { ...modes, currentModeId: live.mode }
    }
    const options = result["configOptions"]
    if (Array.isArray(options)) {
      result["configOptions"] = options.map((option) => {
        if (typeof option !== "object" || option === null || Array.isArray(option)) return option
        const id = String(option["id"] ?? "")
        const value = id === "mode" && live.mode !== null ? live.mode : live.config.get(id)
        return value === undefined ? option : { ...option, currentValue: value }
      })
    }
    return result
  }

  private live(params: JsonObject): Live {
    const live = this.sessions.get(String(params["sessionId"] ?? ""))
    if (!live) throw new RpcError(-32002, `Session not found: ${String(params["sessionId"])}`)
    return live
  }

  private setMode(params: JsonObject): Json {
    const live = this.live(params)
    live.mode = String(params["modeId"] ?? "")
    this.peer.notify("session/update", {
      sessionId: live.id,
      update: { sessionUpdate: "current_mode_update", currentModeId: live.mode },
    })
    return {}
  }

  private setConfig(params: JsonObject): Json {
    const live = this.live(params)
    const id = String(params["configId"] ?? "")
    const value = String(params["value"] ?? "")
    if (id === "model" && this.switched("model")) throw new RpcError(-32603, "Internal error")
    if (id === "mode") live.mode = value
    else live.config.set(id, value)
    return { configOptions: this.view(live)["configOptions"] ?? [] }
  }

  private dispatch(live: Live, event: SessionEvent): void {
    const transition = step(live.state, event, this.profile.promptQueueing)
    live.state = transition.state
    for (const effect of transition.effects) this.apply(live, effect)
  }

  private apply(live: Live, effect: Effect): void {
    switch (effect.kind) {
      case "accept": {
        const incoming = this.incoming
        this.incoming = undefined
        if (!incoming) return
        live.prompts.set(effect.turn, { resolve: incoming.resolve, reject: incoming.reject })
        live.texts.set(effect.turn, incoming.text)
        return
      }
      case "start": {
        const abort = new AbortController()
        live.aborts.set(effect.turn, abort)
        setImmediate(() => void this.runTurn(live, effect.turn, abort.signal))
        return
      }
      case "abort":
        live.aborts.get(effect.turn)?.abort()
        live.aborts.delete(effect.turn)
        return
      case "settle":
        this.settle(live, effect.turn, effect.outcome)
        return
      case "asked":
      case "resume":
        return
      case "withdraw": {
        const ask = live.asks.get(effect.ask)
        if (ask) {
          this.peer.forget(ask.request)
          live.asks.delete(effect.ask)
          ask.waiter.resolve({ outcome: { outcome: "cancelled" } })
        }
        return
      }
    }
  }

  private settle(live: Live, turn: number, outcome: Outcome): void {
    const prompt = live.prompts.get(turn)
    const usage = live.usages.get(turn)
    live.prompts.delete(turn)
    live.texts.delete(turn)
    live.usages.delete(turn)
    if (!prompt) return
    switch (outcome.kind) {
      case "stopped":
        prompt.resolve(
          usage && outcome.reason !== "cancelled" ? { stopReason: outcome.reason, usage } : { stopReason: outcome.reason },
        )
        return
      case "failed": {
        const failure = live.failures.get(turn)
        live.failures.delete(turn)
        prompt.reject(failure ?? new RpcError(-32603, outcome.error))
        return
      }
      case "refused":
        prompt.reject(
          new RpcError(-32603, outcome.error === "busy" ? "A prompt is already running" : "Session closed"),
        )
        return
    }
  }

  private prompt(params: JsonObject): Promise<Json> {
    const live = this.live(params)
    const text = textOf(params["prompt"] ?? [])
    return new Promise<Json>((resolve, reject) => {
      this.incoming = { text, resolve, reject }
      this.dispatch(live, { kind: "prompt" })
    })
  }

  private cancel(params: JsonObject): void {
    const live = this.sessions.get(String(params["sessionId"] ?? ""))
    if (!live) return
    this.dispatch(live, { kind: "cancel" })
  }

  private async close(params: JsonObject): Promise<Json> {
    const live = this.live(params)
    this.dispatch(live, { kind: "close" })
    this.sessions.delete(live.id)
    await live.mcp.stop()
    return {}
  }

  private async shutdown(): Promise<void> {
    for (const live of this.sessions.values()) {
      this.dispatch(live, { kind: "close" })
      await live.mcp.stop()
    }
    this.sessions.clear()
    this.options.exit(0)
  }

  private nextTurnOverride(): Scenario | undefined {
    if (this.options.control === undefined) return undefined
    const file = join(this.options.control, "next-turn.json")
    if (!existsSync(file)) return undefined
    const text = readFileSync(file, "utf8")
    rmSync(file)
    try {
      return parseScenario({ turns: [JSON.parse(text) as Json] })
    } catch (caught) {
      throw new TurnFailure({
        code: -32603,
        message: `next-turn.json: ${caught instanceof Error ? caught.message : String(caught)}`,
      })
    }
  }

  private async runTurn(live: Live, turn: number, signal: AbortSignal): Promise<void> {
    const text = live.texts.get(turn) ?? ""
    const saved: Record<string, Json> = {}
    try {
      const chosen = turnFor(this.nextTurnOverride() ?? this.scenario, text)
      if (!chosen) throw new TurnFailure({ code: -32603, message: "No scenario turn answers this prompt" })
      if (this.profile.account) this.requireLoginForTurn()
      const ended = await this.runSteps(live, turn, chosen.steps, signal, saved)
      this.dispatch(live, { kind: "finish", turn, reason: ended ?? "end_turn" })
    } catch (caught) {
      if (caught instanceof TurnCancelled) {
        this.dispatch(live, { kind: "finish", turn, reason: "cancelled" })
        return
      }
      const failure =
        caught instanceof TurnFailure
          ? new RpcError(caught.frame.code, caught.frame.message, caught.frame.data)
          : caught instanceof RpcError
            ? caught
            : new RpcError(-32603, caught instanceof Error ? caught.message : String(caught))
      live.failures.set(turn, failure)
      this.dispatch(live, { kind: "fail", turn, error: failure.message })
      live.failures.delete(turn)
    }
  }

  private requireLoginForTurn(): void {
    const login = this.login()
    if (login.kind === "expired") throw new TurnFailure(this.profile.signInExpired)
    if (login.kind !== "signed-in") throw new TurnFailure(AUTH_REQUIRED)
    if (login.login.limited) throw new TurnFailure(this.profile.usageLimit)
  }

  private emit(live: Live, turn: number, update: JsonObject): void {
    if (!mayEmit(live.state, turn)) throw new TurnCancelled()
    this.peer.notify("session/update", { sessionId: live.id, update })
  }

  private async runSteps(
    live: Live,
    turn: number,
    steps: readonly Step[],
    signal: AbortSignal,
    saved: Record<string, Json>,
  ): Promise<"end_turn" | "max_tokens" | "refusal" | undefined> {
    for (const current of steps) {
      if (!mayEmit(live.state, turn)) throw new TurnCancelled()
      switch (current.do) {
        case "text":
        case "thought": {
          const messageId = randomUUID()
          for (const [index, chunk] of current.chunks.entries()) {
            if (current.do === "text" && current.delayMs && index > 0) await sleep(current.delayMs, signal)
            this.emit(live, turn, {
              sessionUpdate: current.do === "text" ? "agent_message_chunk" : "agent_thought_chunk",
              messageId,
              content: { type: "text", text: chunk },
            })
          }
          break
        }
        case "plan":
          this.emit(live, turn, { sessionUpdate: "plan", entries: [...current.entries] })
          break
        case "tool":
          await this.tool(live, turn, current, signal, saved)
          break
        case "permission": {
          const branch = await this.permission(live, turn, current, signal)
          const ended = await this.runSteps(live, turn, branch, signal, saved)
          if (ended) return ended
          break
        }
        case "edit":
          this.edit(live, turn, current)
          break
        case "run":
          await this.run(live, turn, current, signal, saved)
          break
        case "pause":
          await sleep(current.ms, signal)
          break
        case "wait-cancel":
          await new Promise<void>((_, reject) => {
            const stop = (): void => reject(new TurnCancelled())
            if (signal.aborted) stop()
            else signal.addEventListener("abort", stop, { once: true })
            this.dispatch(live, { kind: "await-cancel", turn })
          })
          break
        case "fail":
          throw new TurnFailure({ code: -32603, message: current.message ?? "Internal error" })
        case "usage-limit":
          throw new TurnFailure(this.profile.usageLimit)
        case "auth-required":
          throw new TurnFailure(AUTH_REQUIRED)
        case "sign-in-expired":
          throw new TurnFailure(this.profile.signInExpired)
        case "end":
          if (current.usage) live.usages.set(turn, current.usage)
          return current.stopReason ?? "end_turn"
        case "crash":
          this.options.exit(current.code ?? 1)
          throw new TurnCancelled()
        case "hang":
          await new Promise<void>((_, reject) => {
            if (signal.aborted) reject(new TurnCancelled())
            else signal.addEventListener("abort", () => reject(new TurnCancelled()), { once: true })
          })
          break
      }
    }
    return undefined
  }

  private async tool(
    live: Live,
    turn: number,
    current: Extract<Step, { do: "tool" }>,
    signal: AbortSignal,
    saved: Record<string, Json>,
  ): Promise<void> {
    const toolCallId = `call_${randomUUID()}`
    this.emit(live, turn, {
      sessionUpdate: "tool_call",
      toolCallId,
      title: current.title,
      kind: current.kind ?? "other",
      status: "pending",
      ...(current.locations ? { locations: current.locations.map((path) => ({ path })) } : {}),
      ...(current.call ? { rawInput: current.call.arguments ?? {} } : {}),
    })
    this.emit(live, turn, { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" })
    let status = current.status ?? "completed"
    let output = current.output
    if (current.call) {
      try {
        const result = await live.mcp.call(current.call.server, current.call.tool, current.call.arguments ?? {}, signal)
        if (current.save) saved[current.save] = result
        if (result["isError"] === true) status = "failed"
        const content = result["content"]
        if (output === undefined && Array.isArray(content)) {
          output = content
            .map((block) =>
              typeof block === "object" && block !== null && !Array.isArray(block) ? String(block["text"] ?? "") : "",
            )
            .join("\n")
        }
      } catch (caught) {
        if (signal.aborted) throw new TurnCancelled()
        status = "failed"
        output = caught instanceof Error ? caught.message : String(caught)
      }
    }
    this.emit(live, turn, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status,
      ...(output === undefined ? {} : { content: [{ type: "content", content: { type: "text", text: output } }] }),
    })
  }

  private async permission(
    live: Live,
    turn: number,
    current: Extract<Step, { do: "permission" }>,
    signal: AbortSignal,
  ): Promise<readonly Step[]> {
    const toolCallId = `call_${randomUUID()}`
    const toolCall = { toolCallId, title: current.title, kind: current.kind ?? "other", status: "pending" }
    this.emit(live, turn, { sessionUpdate: "tool_call", ...toolCall })
    if (this.profile.fullAccessMode !== null && live.mode === this.profile.fullAccessMode) {
      return current.allow ?? []
    }
    this.dispatch(live, { kind: "ask", turn })
    const phase = live.state.phase
    if (phase.kind !== "asking") throw new TurnCancelled()
    const ask = phase.ask
    const answer = await new Promise<Json>((resolve) => {
      const request = this.peer.request("session/request_permission", {
        sessionId: live.id,
        toolCall,
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      })
      live.asks.set(ask, { request: request.id, waiter: { resolve } })
      request.result.then(resolve, () => resolve({ outcome: { outcome: "cancelled" } }))
    })
    live.asks.delete(ask)
    this.dispatch(live, { kind: "answer", turn, ask })
    const outcome =
      typeof answer === "object" && answer !== null && !Array.isArray(answer) ? answer["outcome"] : undefined
    const picked =
      typeof outcome === "object" && outcome !== null && !Array.isArray(outcome) ? outcome : { outcome: "cancelled" }
    if (signal.aborted || !mayEmit(live.state, turn)) throw new TurnCancelled()
    if (picked["outcome"] === "selected" && picked["optionId"] === "allow_once") return current.allow ?? []
    if (picked["outcome"] === "selected") return current.deny ?? []
    if (!current.cancelled) throw new TurnCancelled()
    return current.cancelled
  }

  private edit(live: Live, turn: number, current: Extract<Step, { do: "edit" }>): void {
    const path = inside(live.cwd, current.path)
    const oldText = current.oldText !== undefined ? current.oldText : (existsSync(path) ? readFileSync(path, "utf8") : null)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, current.newText)
    this.emit(live, turn, {
      sessionUpdate: "tool_call",
      toolCallId: `call_${randomUUID()}`,
      title: `Edit ${current.path}`,
      kind: "edit",
      status: "completed",
      locations: [{ path }],
      content: [{ type: "diff", path, oldText, newText: current.newText }],
    })
  }

  private async run(
    live: Live,
    turn: number,
    current: Extract<Step, { do: "run" }>,
    signal: AbortSignal,
    saved: Record<string, Json>,
  ): Promise<void> {
    const toolCallId = `call_${randomUUID()}`
    this.emit(live, turn, {
      sessionUpdate: "tool_call",
      toolCallId,
      title: current.title ?? current.script,
      kind: "execute",
      status: "in_progress",
      rawInput: { command: current.script },
    })
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn("/bin/sh", ["-c", current.script], { cwd: live.cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] })
      let stdout = ""
      let stderr = ""
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
      const stop = (): void => {
        if (child.pid !== undefined) {
          try {
            process.kill(-child.pid, "SIGKILL")
          } catch {}
        }
      }
      signal.addEventListener("abort", stop, { once: true })
      child.on("error", (error) => {
        signal.removeEventListener("abort", stop)
        resolve({ code: 127, stdout, stderr: stderr + error.message })
      })
      child.on("close", (code) => {
        signal.removeEventListener("abort", stop)
        resolve({ code: code ?? 1, stdout, stderr })
      })
    })
    if (signal.aborted) throw new TurnCancelled()
    if (current.save) saved[current.save] = result
    this.emit(live, turn, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: result.code === 0 ? "completed" : "failed",
      content: [{ type: "content", content: { type: "text", text: result.stdout + result.stderr } }],
    })
  }
}

export function serve(options: AgentOptions, input = process.stdin, output = process.stdout): MockAgent {
  return new MockAgent(new Peer(input, output), options)
}
