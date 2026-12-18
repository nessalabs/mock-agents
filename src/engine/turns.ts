import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative, sep } from "node:path"
import { spawn, type ChildProcess } from "node:child_process"
import type { Step } from "../fixtures/scenario.js"
import type { Json, JsonObject } from "./jsonrpc.js"
import type { Handshake, McpServer } from "./mcp.js"
import { McpClients } from "./mcp.js"
import { type Opened, type Saved, asText, credentialFacts, filled, mentions, promptFacts, sessionFacts } from "./placeholders.js"
import {
  type Effect,
  type Outcome,
  type QueuePolicy,
  type SessionEvent,
  type SessionState,
  type SteerAnswer,
  type SteeringPolicy,
  type StopReason,
  type Waits,
  initialSession,
  mayAct,
  mayEmit,
  step,
} from "./session.js"
import { type AdversarialFaults, type ReviewIds, afterCancel, reusedReview } from "../model/adversarial.js"

export type { StopReason }

export type FailureKind = "usage-limit" | "sign-in-expired" | "auth-required" | "fail"

export interface Failure {
  readonly kind: FailureKind
  readonly rpc?: { code: number; data?: Json }
  readonly message: string
  readonly said?: string
}


export interface SessionFailure {
  readonly severity: "error" | "warning"
  readonly category: string
  readonly title: string
  readonly actions: readonly Json[]
}

export type Settled =
  | {
      readonly kind: "stopped"
      readonly reason: StopReason
      readonly usage?: JsonObject
      readonly sessionFailure?: SessionFailure
    }
  | { readonly kind: "failed"; readonly failure: Failure }
  | { readonly kind: "refused"; readonly reason: "busy" | "closed" }

export type Answer = "allow" | "deny" | "cancelled"

export type ToolStep = Extract<Step, { do: "tool" }>
export type PermissionStep = Extract<Step, { do: "permission" }>
export type QuestionStep = Extract<Step, { do: "question" }>
type ModelStep = Extract<Step, { do: "model" }>

export interface ModelCallRequest {
  readonly text: string
  readonly model?: string
  readonly tools: readonly string[]
  readonly stream: boolean
  readonly retries: number
}

export interface ModelCallResult {
  readonly status: number
  readonly complete: boolean
  readonly cut: boolean
  readonly text: string
  readonly usage?: JsonObject
  readonly [field: string]: Json | undefined
}

export interface ModelPort {
  call(request: ModelCallRequest, signal: AbortSignal): Promise<ModelCallResult>
  credential(signal: AbortSignal): Promise<string>
  turn?(text: string, signal: AbortSignal, model?: string): Promise<TurnOpening>
  ended?(): void
  close?(): void
}

export type TurnOpening =
  | { readonly usage?: JsonObject }
  | { readonly failure: Failure }
  | { readonly ended: { readonly text: string } }

export interface Request<T> {
  readonly handle: number
  readonly answer: Promise<T>
}

export interface Deadlines {
  readonly permission: number
  readonly question: number
  readonly accept: number
}

export const DEADLINES: Deadlines = { permission: 120_000, question: 300_000, accept: 10_000 }

const NO_MODEL = "this agent has no model endpoint in its launch"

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
  toolProgress?(turn: number, id: string): void
  toolDone(turn: number, id: string, tool: ToolStep, status: string, output: string | undefined, result: JsonObject | undefined): Finished
  commandStarted(turn: number, id: string, script: string, title: string): void
  commandDone(turn: number, id: string, script: string, result: CommandResult): Finished
  editing(turn: number, id: string, path: string, oldText: string | null, newText: string): Finished
  edited(turn: number, id: string, path: string, oldText: string | null, newText: string): Finished
  permitted(turn: number, id: string, permission: PermissionStep): void
  ask(turn: number, id: string, permission: PermissionStep, requestId?: number): Request<Answer>
  takesQuestions?(): boolean
  question?(turn: number, question: QuestionStep): Request<Json>
  accept?(turn: number): Request<void>
  answered(turn: number, id: string, permission: PermissionStep, answer: Answer): Finished
  withdraw(handle: number): void
  settled(turn: number, settled: Settled): void
  released?(turn: number): void
}

export interface TurnHost {
  readonly queue: QueuePolicy
  readonly steering?: SteeringPolicy
  steps(text: string, blocks?: Json): readonly Step[]
  reserve?(text: string): Promise<readonly Step[]>
  fixtureTool?(session: MockSession, tool: ToolStep, signal: AbortSignal): Promise<"end_turn" | "cancelled" | void>
  loginFailure(): Failure | undefined
  fullAccess(session: MockSession): boolean
  exit(code: number): void
  readonly model?: ModelPort
  readonly env?: NodeJS.ProcessEnv
  readonly accountVariable?: string
  readonly holdsAsks?: boolean
  readonly acceptBeforePause?: boolean
  readonly deadlines?: Deadlines
  readonly handshake?: Handshake
  callMeta?(id: string): JsonObject | undefined
  requiresPermissionForTool?(tool: ToolStep): PermissionStep | undefined
  configuration?(session: MockSession): JsonObject
  adversarial?(): AdversarialFaults
}

interface TurnContext {
  readonly saved: Saved
  lastMessage: string | undefined
  readonly usage: JsonObject[]
  rest: readonly Step[]
}

interface Pending {
  readonly text: string
  readonly blocks: Json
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
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`${path} is outside the session folder`)
  return full
}

function writable(cwd: string, path: string): string {
  const full = inside(cwd, path)
  let existing = dirname(full)
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing)
  inside(realpathSync(cwd), realpathSync(existing))
  if (lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink() === true) throw new Error(`${path} is a link`)
  mkdirSync(dirname(full), { recursive: true })
  return full
}

function textOfContent(result: JsonObject): string | undefined {
  const content = result["content"]
  if (!Array.isArray(content)) return undefined
  return content
    .map((block) => (typeof block === "object" && block !== null && !Array.isArray(block) ? String(block["text"] ?? "") : ""))
    .join("\n")
}

function sumUsage(usages: readonly JsonObject[]): JsonObject | undefined {
  if (usages.length === 0) return undefined
  const total: Record<string, number> = {}
  for (const usage of usages) {
    for (const [key, value] of Object.entries(usage)) {
      if (typeof value === "number") total[key] = (total[key] ?? 0) + value
    }
  }
  return total
}

function structured(result: JsonObject): Json {
  const content = result["structuredContent"]
  if (content !== undefined) return content
  const blocks = result["content"]
  const first = Array.isArray(blocks)
    ? blocks.find((block) => typeof block === "object" && block !== null && !Array.isArray(block) && typeof block["text"] === "string")
    : undefined
  if (typeof first !== "object" || first === null || Array.isArray(first)) return null
  try {
    const value = JSON.parse(String(first["text"])) as Json
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

function refused(caught: unknown): JsonObject {
  const message = caught instanceof Error ? caught.message : String(caught)
  return { isError: true, content: [{ type: "text", text: message }], structuredContent: { error: "call_refused", message } }
}

export class MockSession {
  state: SessionState = initialSession
  mode: string | null = null
  opening: Opened["opening"] = "session/new"
  systemPrompt = ""
  readonly config = new Map<string, string>()
  private readonly modelTurns = new Set<number>()
  readonly mcp: McpClients
  private readonly prompts = new Map<number, Pending>()
  private readonly aborts = new Map<number, AbortController>()
  private readonly asks = new Map<number, { handle: number; cancel: () => void }>()
  private readonly failures = new Map<number, Failure>()
  private readonly usages = new Map<number, JsonObject>()
  private readonly sessionFailures = new Map<number, SessionFailure>()
  private incoming: Pending | undefined
  private readonly steers = new Map<number, string>()
  private readonly children = new Map<number, ChildProcess>()
  private readonly contexts = new Map<number, TurnContext>()
  private readonly plans = new Map<number, readonly Step[]>()
  private readonly rogues = new Map<number, AbortController>()
  private readonly owed = new Set<number>()
  private lastReview: ReviewIds | undefined
  private openReview: { readonly turn: number; readonly step: PermissionStep } | undefined

  constructor(
    readonly id: string,
    readonly cwd: string,
    servers: readonly McpServer[],
    private readonly host: TurnHost,
    private readonly wire: TurnWire,
  ) {
    this.mcp = new McpClients(servers, host.handshake)
  }

  prompt(text: string, blocks: Json = []): void {
    this.incoming = { text, blocks }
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
    const turn = this.current()
    const context = turn === undefined || this.state.cancelled ? undefined : this.contexts.get(turn)
    const review = this.openReview
    const asking = review !== undefined && review.turn === turn ? review.step : undefined
    const plan = context ? afterCancel(this.adversarial(), { asking, rest: context.rest }) : []
    if (turn !== undefined && plan.length > 0) this.plans.set(turn, plan)
    const effects = this.dispatch({ kind: "cancel", continues: plan.length > 0 })
    const dropped = new Set(effects.flatMap((effect) => (effect.kind === "settle" ? [effect.turn] : [])))
    return waiting.filter((turn) => !dropped.has(turn))
  }

  current(): number | undefined {
    const phase = this.state.phase
    return phase.kind === "idle" ? undefined : phase.turn
  }

  async close(): Promise<void> {
    this.dispatch({ kind: "close" })
    this.host.model?.close?.()
    await this.mcp.stop()
  }

  private adversarial(): AdversarialFaults {
    return this.host.adversarial?.() ?? {}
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
        this.prompts.set(effect.turn, this.incoming ?? { text: "", blocks: [] })
        this.incoming = undefined
        this.wire.accepted(effect.turn)
        return
      case "start": {
        const abort = new AbortController()
        this.aborts.set(effect.turn, abort)
        const reserved = this.host.reserve?.(this.prompts.get(effect.turn)?.text ?? "")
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
        this.owed.add(effect.turn)
        if (!this.state.granted.includes(effect.turn)) this.release(effect.turn)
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
        this.prompts.set(effect.turn, { text: this.steers.get(effect.steer) ?? "", blocks: [] })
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
      case "spawned":
        return
      case "reap": {
        const child = this.children.get(effect.child)
        this.children.delete(effect.child)
        if (child?.pid === undefined || !groupAlive(child.pid)) return
        try {
          process.kill(-child.pid, "SIGKILL")
        } catch {
          return
        }
        return
      }
      case "rogue":
        return
      case "stop-rogue":
        this.rogues.get(effect.turn)?.abort()
        this.rogues.delete(effect.turn)
        return
      case "leave":
      case "gone":
        this.children.get(effect.child)?.removeAllListeners("exit")
        this.children.delete(effect.child)
        return
    }
  }

  private chosenModel(): string | undefined {
    const model = (this.host.configuration?.(this) ?? { model: this.config.get("model") ?? "" })["model"]
    return typeof model !== "string" || model === "" || model === "default" ? undefined : model
  }

  private settle(turn: number, outcome: Outcome): void {
    const opened = this.modelTurns.delete(turn)
    if (opened && (outcome.kind === "failed" || (outcome.kind === "stopped" && outcome.reason !== "cancelled"))) setImmediate(() => {
        if (this.current() === undefined) this.host.model?.ended?.()
      })
    const usage = this.usages.get(turn)
    const failure = this.failures.get(turn)
    const sessionFailure = this.sessionFailures.get(turn)
    this.prompts.delete(turn)
    this.usages.delete(turn)
    this.failures.delete(turn)
    this.sessionFailures.delete(turn)
    switch (outcome.kind) {
      case "stopped":
        this.wire.settled(turn, {
          kind: "stopped",
          reason: outcome.reason,
          ...(usage && outcome.reason !== "cancelled" ? { usage } : {}),
          ...(sessionFailure && outcome.reason !== "cancelled" ? { sessionFailure } : {}),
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
    if (!mayAct(this.state, turn)) throw new TurnCancelled()
  }

  private release(turn: number): void {
    if (this.owed.delete(turn)) this.wire.released?.(turn)
  }

  private unleash(turn: number, context: TurnContext): void {
    this.contexts.delete(turn)
    const plan = this.plans.get(turn) ?? []
    this.plans.delete(turn)
    const effects = this.dispatch({ kind: "rogue-start", turn })
    if (!effects.some((effect) => effect.kind === "rogue")) {
      this.dispatch({ kind: "rogue-done", turn })
      this.release(turn)
      return
    }
    const stop = new AbortController()
    this.rogues.set(turn, stop)
    context.rest = []
    void this.runSteps(turn, plan, stop.signal, context)
      .catch(() => undefined)
      .finally(() => {
        this.rogues.delete(turn)
        this.dispatch({ kind: "rogue-done", turn })
        this.release(turn)
      })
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

  private async facts(pending: Pending, steps: readonly Step[], signal: AbortSignal): Promise<Saved> {
    const env = this.host.env ?? process.env
    const said = steps as unknown as Json
    return {
      prompt: promptFacts(pending.text, pending.blocks, said),
      configuration: this.host.configuration?.(this) ?? { model: this.config.get("model") ?? "", mode: this.mode ?? "" },
      session: sessionFactsOf(this, this.host.accountVariable, env),
      ...(mentions(said, "credentials") ? { credentials: await credentialFacts(env, this.cwd, signal) } : {}),
    }
  }

  private async run(turn: number, signal: AbortSignal, reserved?: Promise<readonly Step[]>): Promise<void> {
    const pending = this.prompts.get(turn) ?? { text: "", blocks: [] }
    let context: TurnContext | undefined
    try {
      this.guard(turn)
      this.wire.begin(turn, pending.text)
      const steps = reserved ? await reserved : this.host.steps(pending.text, pending.blocks)
      this.guard(turn)
      const login = this.host.loginFailure()
      if (login) throw new TurnFailure(login)
      context = { saved: await this.facts(pending, steps, signal), lastMessage: undefined, usage: [], rest: steps }
      if (signal.aborted) throw new TurnCancelled()
      const opened = this.host.model?.turn?.(pending.text, signal, this.chosenModel())
      if (opened) this.modelTurns.add(turn)
      const opening = await opened
      if (signal.aborted) throw new TurnCancelled()
      if (opening && "failure" in opening) throw new TurnFailure(opening.failure)
      if (opening && "ended" in opening) {
        this.guard(turn)
        const id = randomUUID()
        this.wire.messageChunk(turn, "text", id, opening.ended.text)
        this.wire.messageDone(turn, "text", id, opening.ended.text)
        this.dispatch({ kind: "finish", turn, reason: "end_turn" })
        return
      }
      if (opening && "usage" in opening && opening.usage) context.usage.push(opening.usage)
      this.guard(turn)
      this.contexts.set(turn, context)
      const ended = (await this.runSteps(turn, steps, signal, context)) ?? "end_turn"
      if (ended === "end_turn" && !this.usages.has(turn)) {
        const usage = sumUsage(context.usage)
        if (usage) this.usages.set(turn, usage)
      }
      this.dispatch({ kind: "finish", turn, reason: ended })
    } catch (caught) {
      if (caught instanceof TurnCancelled || signal.aborted) {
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
    } finally {
      if (context) this.unleash(turn, context)
      else this.plans.delete(turn)
    }
  }

  private async runSteps(
    turn: number,
    steps: readonly Step[],
    signal: AbortSignal,
    context: TurnContext,
    after: readonly Step[] = [],
  ): Promise<Exclude<StopReason, "cancelled"> | undefined> {
    for (const [index, current] of steps.entries()) {
      this.guard(turn)
      context.rest = [...steps.slice(index + 1), ...after]
      switch (current.do) {
        case "text":
        case "thought": {
          const id = current.do === "text" && current.continues && context.lastMessage ? context.lastMessage : randomUUID()
          if (current.do === "text") context.lastMessage = id
          const chunks = current.chunks.map((chunk) => asText(filled(chunk, context.saved)))
          for (const [index, chunk] of chunks.entries()) {
            if (current.do === "text" && current.delayMs && index > 0) await sleep(current.delayMs, signal)
            this.guard(turn)
            this.wire.messageChunk(turn, current.do, id, chunk)
          }
          this.guard(turn)
          this.wire.messageDone(turn, current.do, id, chunks.join(""))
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
          } else if (current.times) await this.toolMany(turn, current, current.times, signal, context.saved)
          else await this.tool(turn, current, signal, context.saved)
          break
        case "permission": {
          const branch = await this.permission(turn, current, signal)
          const ended = await this.runSteps(turn, branch, signal, context, context.rest)
          if (ended) return ended
          break
        }
        case "question":
          await this.question(turn, current, signal, context.saved)
          break
        case "edit": {
          const path = writable(this.cwd, current.path)
          const oldText = current.oldText !== undefined ? current.oldText : existsSync(path) ? readFileSync(path, "utf8") : null
          const id = `call_${randomUUID()}`
          await this.finished(turn, this.wire.editing(turn, id, path, oldText, current.newText), signal)
          writeFileSync(path, current.newText)
          await this.finished(turn, this.wire.edited(turn, id, path, oldText, current.newText), signal)
          break
        }
        case "write": {
          writeFileSync(writable(this.cwd, current.path), asText(filled(current.text, context.saved)))
          break
        }
        case "run":
          if (current.background) await this.background(turn, current, signal, context.saved)
          else await this.command(turn, current, signal, context.saved)
          break
        case "pause":
          await this.acceptBeforePause(turn, signal)
          await sleep(current.ms, signal)
          break
        case "wait-cancel": {
          const waiting = waitForAbort(signal)
          this.dispatch({ kind: "await-cancel", turn })
          await waiting
          break
        }
        case "model":
          await this.model(turn, current, signal, context)
          break
        case "credential": {
          const model = this.host.model
          if (!model) throw new TurnFailure({ kind: "fail", message: NO_MODEL })
          let token: string
          try {
            token = await model.credential(signal)
          } catch (caught) {
            if (signal.aborted) throw new TurnCancelled()
            throw new TurnFailure({ kind: "fail", message: `the credential helper failed: ${caught instanceof Error ? caught.message : String(caught)}` })
          }
          if (signal.aborted) throw new TurnCancelled()
          context.saved[current.save] = token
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
        case "session-failure":
          this.sessionFailures.set(turn, {
            severity: current.severity ?? "error",
            category: current.category,
            title: current.title,
            actions: current.actions ?? [],
          })
          return "end_turn"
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

  private callArguments(current: ToolStep, saved: Saved): JsonObject {
    const args = filled(current.call?.arguments ?? {}, saved)
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      throw new TurnFailure({ kind: "fail", message: `${current.call?.tool ?? current.title}'s arguments are not an object: ${asText(args)}` })
    }
    return args
  }

  private async tool(turn: number, current: ToolStep, signal: AbortSignal, saved: Saved): Promise<void> {
    const args = this.callArguments(current, saved)
    const call = current.call ? { ...current.call, arguments: args } : undefined
    const resolved = call ? { ...current, call } : current
    const review = this.host.requiresPermissionForTool?.(resolved)
    let id: string
    if (review) {
      const decision = await this.askPermission(turn, review, signal, false)
      if (decision.answer === "cancelled") throw new TurnCancelled()
      if (decision.answer !== "allow") return
      id = decision.id
      this.wire.toolProgress?.(turn, id)
    } else {
      id = `call_${randomUUID()}`
      this.wire.toolStarted(turn, id, resolved)
    }
    let status = current.status ?? "completed"
    let output = current.output
    let result: JsonObject | undefined
    if (call) {
      const meta = this.host.callMeta?.(id)
      try {
        result = await this.mcp.call(call.server, call.tool, args, signal, meta ? { meta } : undefined)
      } catch (caught) {
        if (signal.aborted) throw new TurnCancelled()
        result = refused(caught)
      }
      if (result["isError"] === true) status = "failed"
      output = output ?? textOfContent(result)
      if (current.save) {
        if (result["isError"] === true && !current.keepErrors) {
          this.guard(turn)
          await this.finished(turn, this.wire.toolDone(turn, id, current, status, output, result), signal)
          throw new TurnFailure({ kind: "fail", message: `${call.tool} failed: ${output ?? ""}` })
        }
        saved[current.save] = structured(result)
      }
    }
    this.guard(turn)
    await this.finished(turn, this.wire.toolDone(turn, id, current, status, output, result), signal)
  }

  private async toolMany(turn: number, current: ToolStep, times: number, signal: AbortSignal, saved: Saved): Promise<void> {
    const args = this.callArguments(current, saved)
    const call = current.call ? { ...current.call, arguments: args } : undefined
    const ids = Array.from({ length: times }, () => `call_${randomUUID()}`)
    for (const id of ids) this.wire.toolStarted(turn, id, call ? { ...current, call } : current)
    const results = await Promise.all(
      ids.map(async (id): Promise<JsonObject | undefined> => {
        if (!call) return undefined
        const meta = this.host.callMeta?.(id)
        try {
          return await this.mcp.call(call.server, call.tool, args, signal, meta ? { meta } : undefined)
        } catch (caught) {
          return refused(caught)
        }
      }),
    )
    if (signal.aborted) throw new TurnCancelled()
    for (const [index, id] of ids.entries()) {
      const result = results[index]
      const status = result?.["isError"] === true ? "failed" : (current.status ?? "completed")
      this.guard(turn)
      await this.finished(turn, this.wire.toolDone(turn, id, current, status, current.output ?? (result ? textOfContent(result) : undefined), result), signal)
    }
    if (current.save) saved[current.save] = results.map((result) => (result ? structured(result) : null))
  }

  private deadline(ms: number, held: boolean): { readonly expired: Promise<"expired">; clear(): void } {
    if (held) return { expired: new Promise<"expired">(() => undefined), clear: () => undefined }
    let timer: NodeJS.Timeout | undefined
    const expired = new Promise<"expired">((resolve) => (timer = setTimeout(() => resolve("expired"), ms)))
    return { expired, clear: () => clearTimeout(timer) }
  }

  private async wait<T>(
    turn: number,
    waits: Waits,
    open: () => Request<T>,
    deadlineMs: number,
    late: string,
  ): Promise<T | "cancelled"> {
    this.dispatch({ kind: "ask", turn, waits })
    const phase = this.state.phase
    if (phase.kind !== "asking") throw new TurnCancelled()
    const ask = phase.ask
    let cancel: () => void = () => undefined
    const withdrawn = new Promise<"cancelled">((resolve) => (cancel = () => resolve("cancelled")))
    let request: Request<T>
    try {
      request = open()
    } catch (caught) {
      this.dispatch({ kind: "answer", turn, ask })
      throw new TurnFailure({ kind: "fail", message: `the request could not be sent: ${caught instanceof Error ? caught.message : String(caught)}` })
    }
    this.asks.set(ask, { handle: request.handle, cancel })
    const deadline = this.deadline(deadlineMs, waits === "person" && this.host.holdsAsks === true)
    const answer = await Promise.race([
      request.answer.then(
        (value): { readonly value: T } => ({ value }),
        (caught: unknown): { readonly refused: string } => ({ refused: caught instanceof Error ? caught.message : String(caught) }),
      ),
      withdrawn,
      deadline.expired,
    ])
    this.openReview = undefined
    deadline.clear()
    if (answer === "expired") {
      this.dispatch({ kind: "expire", turn, ask })
      this.asks.delete(ask)
      if (mayEmit(this.state, turn)) throw new TurnFailure({ kind: "fail", message: late })
      throw new TurnCancelled()
    }
    this.asks.delete(ask)
    this.dispatch({ kind: "answer", turn, ask })
    if (answer === "cancelled") return "cancelled"
    if ("refused" in answer) {
      if (!mayEmit(this.state, turn)) throw new TurnCancelled()
      throw new TurnFailure({ kind: "fail", message: `the client answered with an error: ${answer.refused}` })
    }
    return answer.value
  }

  private async askPermission(
    turn: number,
    current: PermissionStep,
    signal: AbortSignal,
    settleOnAllow = true,
  ): Promise<{ readonly id: string; readonly answer: Answer }> {
    const faults = this.adversarial()
    const reused = reusedReview(faults, this.lastReview)
    const id = reused?.toolCallId ?? `call_${randomUUID()}`
    if (faults.skipAsk === true || this.host.fullAccess(this)) {
      this.wire.permitted(turn, id, current)
      if (settleOnAllow) await this.finished(turn, this.wire.answered(turn, id, current, "allow"), signal)
      return { id, answer: "allow" }
    }
    const ms = (this.host.deadlines ?? DEADLINES).permission
    const answer = await this.wait(
      turn,
      "person",
      () => {
        const request = this.wire.ask(turn, id, current, reused?.requestId)
        this.lastReview = { toolCallId: id, requestId: request.handle }
        this.openReview = { turn, step: current }
        return request
      },
      ms,
      `the client did not answer the permission request within ${ms} ms`,
    )
    if (signal.aborted || !mayEmit(this.state, turn)) throw new TurnCancelled()
    if (settleOnAllow || answer !== "allow") {
      await this.finished(turn, this.wire.answered(turn, id, current, answer), signal)
    }
    return { id, answer }
  }

  private async permission(turn: number, current: PermissionStep, signal: AbortSignal): Promise<readonly Step[]> {
    const { answer } = await this.askPermission(turn, current, signal)
    if (answer === "allow") return current.allow ?? []
    if (answer === "deny") return current.deny ?? []
    if (!current.cancelled) throw new TurnCancelled()
    return current.cancelled
  }

  private async question(turn: number, current: QuestionStep, signal: AbortSignal, saved: Saved): Promise<void> {
    const ask = this.wire.question?.bind(this.wire)
    if (!ask) throw new TurnFailure({ kind: "fail", message: "this agent cannot ask a question" })
    if (this.wire.takesQuestions?.() !== true) throw new TurnFailure({ kind: "fail", message: "the client does not take questions" })
    const ms = (this.host.deadlines ?? DEADLINES).question
    const answer = await this.wait(turn, "person", () => ask(turn, current), ms, `the client did not answer the question within ${ms} ms`)
    if (signal.aborted || !mayEmit(this.state, turn)) throw new TurnCancelled()
    if (answer === "cancelled") throw new TurnCancelled()
    if (current.save) saved[current.save] = answer
  }

  private async acceptBeforePause(turn: number, signal: AbortSignal): Promise<void> {
    const accept = this.wire.accept?.bind(this.wire)
    if (!this.host.acceptBeforePause || !accept || !mayEmit(this.state, turn)) return
    const ms = (this.host.deadlines ?? DEADLINES).accept
    await this.wait(turn, "client", () => accept(turn), ms, "the client did not take the updates before the pause")
    if (signal.aborted || !mayEmit(this.state, turn)) throw new TurnCancelled()
  }

  private async model(turn: number, current: ModelStep, signal: AbortSignal, context: TurnContext): Promise<void> {
    const model = this.host.model
    if (!model) throw new TurnFailure({ kind: "fail", message: NO_MODEL })
    const calls = current.calls ?? 1
    const chosen = current.model ?? this.chosenModel()
    const request: ModelCallRequest = {
      text: asText(filled(current.text ?? "${prompt.text}", context.saved)),
      ...(chosen !== undefined ? { model: chosen } : {}),
      tools: current.tools ?? [],
      stream: current.stream === true,
      retries: current.retries ?? 0,
    }
    const results: ModelCallResult[] = []
    try {
      if (current.parallel) {
        const stop = new AbortController()
        const both = AbortSignal.any([signal, stop.signal])
        results.push(
          ...(await Promise.all(
            Array.from({ length: calls }, () =>
              model.call(request, both).catch((caught: unknown) => {
                stop.abort()
                throw caught
              }),
            ),
          )),
        )
      } else {
        for (let at = 0; at < calls; at += 1) {
          if (signal.aborted) throw new TurnCancelled()
          results.push(await model.call(request, signal))
        }
      }
    } catch (caught) {
      if (signal.aborted || caught instanceof TurnCancelled) throw new TurnCancelled()
      throw new TurnFailure({ kind: "fail", message: `the model call failed: ${caught instanceof Error ? caught.message : String(caught)}` })
    }
    if (signal.aborted) throw new TurnCancelled()
    for (const result of results) if (result.usage) context.usage.push(result.usage)
    const kept = results.map((result) => JSON.parse(JSON.stringify(result)) as Json)
    if (current.save) context.saved[current.save] = calls === 1 ? (kept[0] ?? null) : kept
    const bad = results.find((result) => !result.complete)
    if (bad && !current.keepErrors) {
      throw new TurnFailure({
        kind: "fail",
        message: bad.cut ? `the model's ${bad.status} answer was cut off` : `the model answered ${bad.status}`,
      })
    }
    const said = current.say ? results.flatMap((result) => (result.text ? [result.text] : [])) : []
    if (said.length > 0) {
      const id = randomUUID()
      for (const chunk of said) {
        this.guard(turn)
        this.wire.messageChunk(turn, "text", id, chunk)
      }
      this.guard(turn)
      this.wire.messageDone(turn, "text", id, said.join(""))
      context.lastMessage = id
    }
  }

  private async background(turn: number, current: Extract<Step, { do: "run" }>, signal: AbortSignal, saved: Saved): Promise<void> {
    const spawned = this.dispatch({ kind: "spawn", turn, outlives: current.outlives === true }).find((effect) => effect.kind === "spawned")
    if (spawned?.kind !== "spawned") throw new TurnCancelled()
    const held = spawned.child
    const outlives = current.outlives === true
    const child = spawn("/bin/sh", ["-c", current.script], { cwd: this.cwd, stdio: "ignore", detached: !outlives })
    child.unref()
    this.children.set(held, child)
    child.once("exit", () => {
      if (outlives || !groupAlive(child.pid)) this.dispatch({ kind: "exited", child: held })
    })
    const failed = await new Promise<Error | undefined>((resolve) => {
      child.once("spawn", () => resolve(undefined))
      child.once("error", resolve)
    })
    if (failed) {
      this.dispatch({ kind: "exited", child: held })
      throw new TurnFailure({ kind: "fail", message: `the background command did not start: ${failed.message}` })
    }
    this.guard(turn)
    const id = `call_${randomUUID()}`
    this.wire.commandStarted(turn, id, current.script, current.title ?? current.script)
    if (current.save) saved[current.save] = { pid: child.pid ?? null }
    await this.finished(turn, this.wire.commandDone(turn, id, current.script, { code: 0, stdout: "Running in the background.", stderr: "" }), signal)
  }

  private async command(turn: number, current: Extract<Step, { do: "run" }>, signal: AbortSignal, saved: Saved): Promise<void> {
    const id = `call_${randomUUID()}`
    this.wire.commandStarted(turn, id, current.script, current.title ?? current.script)
    const result = await runCommand(current.script, this.cwd, signal)
    if (signal.aborted) throw new TurnCancelled()
    if (current.save) saved[current.save] = { ...result }
    this.guard(turn)
    await this.finished(turn, this.wire.commandDone(turn, id, current.script, result), signal)
  }
}

function sessionFactsOf(session: MockSession, accountVariable: string | undefined, env: NodeJS.ProcessEnv): JsonObject {
  return sessionFacts({ id: session.id, opening: session.opening, cwd: session.cwd, systemPrompt: session.systemPrompt }, accountVariable, env)
}

function groupAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch (caught) {
    return (caught as NodeJS.ErrnoException).code === "EPERM"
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
