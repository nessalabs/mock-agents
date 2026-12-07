import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative } from "node:path"
import type { Step } from "../fixtures/scenario.js"
import type { Json, JsonObject } from "./jsonrpc.js"
import type { McpServer } from "./mcp.js"
import { McpClients } from "./mcp.js"
import {
  type Effect,
  type Outcome,
  type QueuePolicy,
  type SessionEvent,
  type SessionState,
  type SteerAnswer,
  type SteeringPolicy,
  type StopReason,
  initialSession,
  mayEmit,
  step,
} from "./session.js"

export type { StopReason }

export type FailureKind = "usage-limit" | "sign-in-expired" | "auth-required" | "fail"

export interface Failure {
  readonly kind: FailureKind
  readonly rpc?: { code: number; data?: Json }
  readonly message: string
}


export type Settled =
  | { readonly kind: "stopped"; readonly reason: StopReason; readonly usage?: JsonObject }
  | { readonly kind: "failed"; readonly failure: Failure }
  | { readonly kind: "refused"; readonly reason: "busy" | "closed" }

export type Answer = "allow" | "deny" | "cancelled"

export type ToolStep = Extract<Step, { do: "tool" }>
export type PermissionStep = Extract<Step, { do: "permission" }>

export interface CommandResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

export type Finished = void | Promise<void>

export interface TurnWire {
  accepted(turn: number): void
  begin(turn: number, text: string): void
  messageChunk(turn: number, kind: "text" | "thought", id: string, chunk: string): void
  messageDone(turn: number, kind: "text" | "thought", id: string, text: string): void
  plan(turn: number, entries: readonly Json[]): Finished
  toolStarted(turn: number, id: string, tool: ToolStep): void
  toolDone(turn: number, id: string, tool: ToolStep, status: string, output: string | undefined, result: JsonObject | undefined): Finished
  commandStarted(turn: number, id: string, script: string, title: string): void
  commandDone(turn: number, id: string, script: string, result: CommandResult): Finished
  editing(turn: number, id: string, path: string, oldText: string | null, newText: string): Finished
  edited(turn: number, id: string, path: string, oldText: string | null, newText: string): Finished
  permitted(turn: number, id: string, permission: PermissionStep): void
  ask(turn: number, id: string, permission: PermissionStep): { readonly handle: number; readonly answer: Promise<Answer> }
  answered(turn: number, id: string, permission: PermissionStep, answer: Answer): Finished
  withdraw(handle: number): void
  settled(turn: number, settled: Settled): void
}

export interface TurnHost {
  readonly queue: QueuePolicy
  readonly steering?: SteeringPolicy
  steps(text: string): readonly Step[]
  reserve?(text: string): Promise<readonly Step[]>
  fixtureTool?(session: MockSession, tool: ToolStep, signal: AbortSignal): Promise<"end_turn" | "cancelled" | void>
  loginFailure(): Failure | undefined
  fullAccess(session: MockSession): boolean
  exit(code: number): void
}

export class TurnFailure extends Error {
  constructor(readonly failure: Failure) {
    super(failure.message)
  }
}

class TurnCancelled extends Error {}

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

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_, reject) => {
    if (signal.aborted) reject(new TurnCancelled())
    else signal.addEventListener("abort", () => reject(new TurnCancelled()), { once: true })
  })
}

function inside(cwd: string, path: string): string {
  const full = isAbsolute(path) ? path : join(cwd, path)
  const rel = relative(cwd, full)
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${path} is outside the session folder`)
  return full
}

function textOfContent(result: JsonObject): string | undefined {
  const content = result["content"]
  if (!Array.isArray(content)) return undefined
  return content
    .map((block) => (typeof block === "object" && block !== null && !Array.isArray(block) ? String(block["text"] ?? "") : ""))
    .join("\n")
}

export class MockSession {
  state: SessionState = initialSession
  mode: string | null = null
  readonly config = new Map<string, string>()
  readonly mcp: McpClients
  private readonly texts = new Map<number, string>()
  private readonly aborts = new Map<number, AbortController>()
  private readonly asks = new Map<number, { handle: number; cancel: () => void }>()
  private readonly failures = new Map<number, Failure>()
  private readonly usages = new Map<number, JsonObject>()
  private incoming: string | undefined
  private readonly steers = new Map<number, string>()

  constructor(
    readonly id: string,
    readonly cwd: string,
    servers: readonly McpServer[],
    private readonly host: TurnHost,
    private readonly wire: TurnWire,
  ) {
    this.mcp = new McpClients(servers)
  }

  prompt(text: string): void {
    this.incoming = text
    this.dispatch({ kind: "prompt" })
  }

  /** A message sent into the running turn; the answer is decided at once. */
  steer(text: string): SteerAnswer {
    this.steers.set(this.state.nextSteer, text)
    const effects = this.dispatch({ kind: "steer" })
    const answered = effects.find((effect) => effect.kind === "steered")
    if (answered?.kind !== "steered") throw new Error("a steer was not answered")
    return answered.answer
  }

  cancel(): readonly number[] {
    const waiting = this.state.queued
    const effects = this.dispatch({ kind: "cancel" })
    const dropped = new Set(effects.flatMap((effect) => (effect.kind === "settle" ? [effect.turn] : [])))
    return waiting.filter((turn) => !dropped.has(turn))
  }

  current(): number | undefined {
    const phase = this.state.phase
    return phase.kind === "idle" ? undefined : phase.turn
  }

  async close(): Promise<void> {
    this.dispatch({ kind: "close" })
    await this.mcp.stop()
  }

  private dispatch(event: SessionEvent): readonly Effect[] {
    const transition = step(this.state, event, this.host.queue, this.host.steering)
    this.state = transition.state
    for (const effect of transition.effects) this.apply(effect)
    return transition.effects
  }

  private apply(effect: Effect): void {
    switch (effect.kind) {
      case "accept":
        this.texts.set(effect.turn, this.incoming ?? "")
        this.incoming = undefined
        this.wire.accepted(effect.turn)
        return
      case "start": {
        const abort = new AbortController()
        this.aborts.set(effect.turn, abort)
        const reserved = this.host.reserve?.(this.texts.get(effect.turn) ?? "")
        reserved?.catch(() => {}) // run() reports the error on the original prompt.
        setImmediate(() => void this.run(effect.turn, abort.signal, reserved))
        return
      }
      case "abort":
        this.aborts.get(effect.turn)?.abort()
        this.aborts.delete(effect.turn)
        return
      case "settle":
        this.settle(effect.turn, effect.outcome)
        return
      case "asked":
      case "resume":
        return
      case "steered":
        if (effect.answer !== "injected" && effect.answer !== "startedNewTurn") this.steers.delete(effect.steer)
        return
      case "inject": {
        const text = this.steers.get(effect.steer) ?? ""
        this.steers.delete(effect.steer)
        const id = randomUUID()
        const reply = `Steered: ${text}`
        this.wire.messageChunk(effect.turn, "text", id, reply)
        this.wire.messageDone(effect.turn, "text", id, reply)
        return
      }
      case "adopt":
        this.texts.set(effect.turn, this.steers.get(effect.steer) ?? "")
        this.steers.delete(effect.steer)
        return
      case "forget":
        this.steers.delete(effect.steer)
        return
      case "withdraw": {
        const ask = this.asks.get(effect.ask)
        if (ask) {
          this.asks.delete(effect.ask)
          this.wire.withdraw(ask.handle)
          ask.cancel()
        }
        return
      }
    }
  }

  private settle(turn: number, outcome: Outcome): void {
    const usage = this.usages.get(turn)
    const failure = this.failures.get(turn)
    this.texts.delete(turn)
    this.usages.delete(turn)
    this.failures.delete(turn)
    switch (outcome.kind) {
      case "stopped":
        this.wire.settled(turn, {
          kind: "stopped",
          reason: outcome.reason,
          ...(usage && outcome.reason !== "cancelled" ? { usage } : {}),
        })
        return
      case "failed":
        this.wire.settled(turn, { kind: "failed", failure: failure ?? { kind: "fail", message: outcome.error } })
        return
      case "refused":
        this.wire.settled(turn, { kind: "refused", reason: outcome.error === "busy" ? "busy" : "closed" })
        return
    }
  }

  private guard(turn: number): void {
    if (!mayEmit(this.state, turn)) throw new TurnCancelled()
  }

  private async finished(turn: number, done: Finished, signal: AbortSignal): Promise<void> {
    if (done !== undefined) {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new TurnCancelled())
          return
        }
        const stop = (): void => reject(new TurnCancelled())
        signal.addEventListener("abort", stop, { once: true })
        void done.then(() => {
          signal.removeEventListener("abort", stop)
          resolve()
        })
      })
    }
    this.guard(turn)
  }

  private async run(turn: number, signal: AbortSignal, reserved?: Promise<readonly Step[]>): Promise<void> {
    const text = this.texts.get(turn) ?? ""
    try {
      this.guard(turn)
      this.wire.begin(turn, text)
      const steps = reserved ? await reserved : this.host.steps(text)
      this.guard(turn)
      const login = this.host.loginFailure()
      if (login) throw new TurnFailure(login)
      const ended = await this.runSteps(turn, steps, signal, {})
      this.dispatch({ kind: "finish", turn, reason: ended ?? "end_turn" })
    } catch (caught) {
      if (caught instanceof TurnCancelled) {
        this.dispatch({ kind: "finish", turn, reason: "cancelled" })
        return
      }
      const failure: Failure =
        caught instanceof TurnFailure
          ? caught.failure
          : { kind: "fail", message: caught instanceof Error ? caught.message : String(caught) }
      this.failures.set(turn, failure)
      this.dispatch({ kind: "fail", turn, error: failure.message })
      this.failures.delete(turn)
    }
  }

  private async runSteps(
    turn: number,
    steps: readonly Step[],
    signal: AbortSignal,
    saved: Record<string, Json>,
  ): Promise<Exclude<StopReason, "cancelled"> | undefined> {
    for (const current of steps) {
      this.guard(turn)
      switch (current.do) {
        case "text":
        case "thought": {
          const id = randomUUID()
          for (const [index, chunk] of current.chunks.entries()) {
            if (current.do === "text" && current.delayMs && index > 0) await sleep(current.delayMs, signal)
            this.guard(turn)
            this.wire.messageChunk(turn, current.do, id, chunk)
          }
          this.guard(turn)
          this.wire.messageDone(turn, current.do, id, current.chunks.join(""))
          break
        }
        case "plan":
          await this.finished(turn, this.wire.plan(turn, current.entries), signal)
          break
        case "tool":
          if (this.host.fixtureTool) {
            const stop = await this.host.fixtureTool(this, current, signal)
            if (stop === "cancelled") throw new TurnCancelled()
            if (stop) return stop
          } else await this.tool(turn, current, signal, saved)
          break
        case "permission": {
          const branch = await this.permission(turn, current, signal)
          const ended = await this.runSteps(turn, branch, signal, saved)
          if (ended) return ended
          break
        }
        case "edit": {
          const path = inside(this.cwd, current.path)
          const oldText = current.oldText !== undefined ? current.oldText : existsSync(path) ? readFileSync(path, "utf8") : null
          const id = `call_${randomUUID()}`
          await this.finished(turn, this.wire.editing(turn, id, path, oldText, current.newText), signal)
          mkdirSync(dirname(path), { recursive: true })
          writeFileSync(path, current.newText)
          await this.finished(turn, this.wire.edited(turn, id, path, oldText, current.newText), signal)
          break
        }
        case "run":
          await this.command(turn, current, signal, saved)
          break
        case "pause":
          await sleep(current.ms, signal)
          break
        case "wait-cancel": {
          const waiting = waitForAbort(signal)
          this.dispatch({ kind: "await-cancel", turn })
          await waiting
          break
        }
        case "fail":
          throw new TurnFailure({ kind: "fail", message: current.message ?? "Internal error", ...(current.rpc ? { rpc: current.rpc } : {}) })
        case "usage-limit":
          throw new TurnFailure({ kind: "usage-limit", message: "usage limit" })
        case "auth-required":
          throw new TurnFailure({ kind: "auth-required", message: "Authentication required" })
        case "sign-in-expired":
          throw new TurnFailure({ kind: "sign-in-expired", message: "sign-in expired" })
        case "end":
          if (current.usage) this.usages.set(turn, current.usage)
          return current.stopReason ?? "end_turn"
        case "crash":
          this.host.exit(current.code ?? 1)
          throw new TurnCancelled()
        case "hang":
          await waitForAbort(signal)
          break
      }
    }
    return undefined
  }

  private async tool(turn: number, current: ToolStep, signal: AbortSignal, saved: Record<string, Json>): Promise<void> {
    const id = `call_${randomUUID()}`
    this.wire.toolStarted(turn, id, current)
    let status = current.status ?? "completed"
    let output = current.output
    let result: JsonObject | undefined
    if (current.call) {
      try {
        result = await this.mcp.call(current.call.server, current.call.tool, current.call.arguments ?? {}, signal)
        if (current.save) saved[current.save] = result
        if (result["isError"] === true) status = "failed"
        output = output ?? textOfContent(result)
      } catch (caught) {
        if (signal.aborted) throw new TurnCancelled()
        status = "failed"
        output = caught instanceof Error ? caught.message : String(caught)
      }
    }
    this.guard(turn)
    await this.finished(turn, this.wire.toolDone(turn, id, current, status, output, result), signal)
  }

  private async permission(turn: number, current: PermissionStep, signal: AbortSignal): Promise<readonly Step[]> {
    const id = `call_${randomUUID()}`
    if (this.host.fullAccess(this)) {
      this.wire.permitted(turn, id, current)
      await this.finished(turn, this.wire.answered(turn, id, current, "allow"), signal)
      return current.allow ?? []
    }
    this.dispatch({ kind: "ask", turn })
    const phase = this.state.phase
    if (phase.kind !== "asking") throw new TurnCancelled()
    const ask = phase.ask
    let cancel: () => void = () => undefined
    const withdrawn = new Promise<Answer>((resolve) => (cancel = () => resolve("cancelled")))
    const request = this.wire.ask(turn, id, current)
    this.asks.set(ask, { handle: request.handle, cancel })
    const answer = await Promise.race([request.answer.catch((): Answer => "cancelled"), withdrawn])
    this.asks.delete(ask)
    this.dispatch({ kind: "answer", turn, ask })
    if (signal.aborted || !mayEmit(this.state, turn)) throw new TurnCancelled()
    await this.finished(turn, this.wire.answered(turn, id, current, answer), signal)
    if (answer === "allow") return current.allow ?? []
    if (answer === "deny") return current.deny ?? []
    if (!current.cancelled) throw new TurnCancelled()
    return current.cancelled
  }

  private async command(turn: number, current: Extract<Step, { do: "run" }>, signal: AbortSignal, saved: Record<string, Json>): Promise<void> {
    const id = `call_${randomUUID()}`
    this.wire.commandStarted(turn, id, current.script, current.title ?? current.script)
    const result = await runCommand(current.script, this.cwd, signal)
    if (signal.aborted) throw new TurnCancelled()
    if (current.save) saved[current.save] = { ...result }
    this.guard(turn)
    await this.finished(turn, this.wire.commandDone(turn, id, current.script, result), signal)
  }
}

export function runCommand(script: string, cwd: string, signal: AbortSignal): Promise<CommandResult> {
  signal.throwIfAborted()
  return new Promise<CommandResult>((resolve) => {
    const child = spawn("/bin/sh", ["-c", script], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
    const stop = (): void => {
      if (child.pid === undefined) return
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {
        return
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
}
