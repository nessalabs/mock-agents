import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync } from "node:fs"
import { join } from "node:path"
import type { Json, JsonObject } from "../engine/jsonrpc.js"
import { type CallEffect, type CallOutcome, type CallState, type RetryPolicy, startCall, stepCall } from "./attempts.js"
import { type HelperEffect, type HelperState, initialHelper, stepHelper } from "./credentials.js"
import type { AdversarialFaults } from "./adversarial.js"
import type { HelperSpec, ModelLaunch } from "./launch.js"
import { type FinalFrame, POLICIES, cutFrame, finalFrame } from "./policy.js"
import {
  type Ids,
  type ProviderUsage,
  type Purpose,
  type StepRequest,
  type WireRequest,
  acpUsage,
  buildRequest,
  completed,
  errorMessage,
  newIds,
  parseEvents,
  providerUsage,
  responseId,
  textOf,
} from "./wire.js"

import { ControlFile, type ModelCallLine } from "../eval/control.js"
import type { Failure, ModelCallRequest, ModelCallResult, ModelPort, TurnOpening } from "../engine/turns.js"

export type { ModelCallRequest, ModelCallResult, TurnOpening }

const recorded = new Map<string, number>()

export type CredentialKind = "apiKeyHelper" | "authCommand" | "none"



export type ModelSurface = "acp" | "native"

export interface ModelListing {
  listing: Promise<void> | null
}

export interface ClientOptions {
  readonly control?: string
  readonly surface?: ModelSurface
  readonly listing?: ModelListing
  readonly role?: "turn" | "background"
  readonly backoffScale?: number
  readonly now?: () => number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  readonly runHelper?: (helper: HelperSpec, env: NodeJS.ProcessEnv) => Promise<string>
  readonly fetch?: typeof fetch
  readonly adversarial?: () => AdversarialFaults
}

export const BACKOFF_SCALE_ENV = "MOCK_AGENTS_BACKOFF_SCALE"
export const DEFAULT_BACKOFF_SCALE = 0.01
const HELPER_TIMEOUT_MS = 30_000
const CODEX_HELPER_TRIES = 5

export function fingerprint(secret: string | null): string {
  return secret === null ? "none" : createHash("sha256").update(secret).digest("hex").slice(0, 12)
}

class Cancelled extends Error {
  constructor() {
    super("cancelled")
  }
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Cancelled())
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(new Cancelled())
    signal.addEventListener("abort", stop, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener("abort", stop)
        resolve(value)
      },
      (error: unknown) => {
        signal.removeEventListener("abort", stop)
        reject(error)
      },
    )
  })
}

function realSleep(ms: number, signal: AbortSignal): Promise<void> {
  return abortable(new Promise<void>((resolve) => setTimeout(resolve, ms).unref()), signal)
}

export function runHelperCommand(helper: HelperSpec, env: NodeJS.ProcessEnv): Promise<string> {
  const [file, args] = helper.args === null ? ["/bin/sh", ["-c", helper.command]] : [helper.command, [...helper.args]]
  return new Promise((resolve, reject) => {
    execFile(file, args, { env, timeout: HELPER_TIMEOUT_MS }, (error, stdout) => {
      if (error) reject(error)
      else {
        const value = String(stdout).trim()
        if (value === "") reject(new Error("the credential helper printed nothing"))
        else resolve(value)
      }
    })
  })
}

class HelperCache {
  private state: HelperState = initialHelper
  private readonly values = new Map<number, string>()
  private readonly waiting = new Map<number, (version: number | null) => void>()
  private nextCall = 1

  constructor(
    private readonly launch: ModelLaunch,
    private readonly run: (helper: HelperSpec, env: NodeJS.ProcessEnv) => Promise<string>,
    private readonly now: () => number,
    private readonly pinned: () => boolean,
  ) {}

  need(after: number | null): Promise<{ version: number | null; value: string | null }> {
    const call = this.nextCall++
    return new Promise((resolve) => {
      this.waiting.set(call, (version) => resolve({ version, value: version === null ? null : (this.values.get(version) ?? null) }))
      const transition = stepHelper(this.launch.helper.ttlMs, this.state, { kind: "need", call, after, now: this.now(), pinned: this.pinned() })
      this.state = transition.state
      this.apply(transition.effects)
    })
  }

  private apply(effects: readonly HelperEffect[]): void {
    for (const effect of effects) {
      if (effect.kind === "give") {
        const done = this.waiting.get(effect.call)
        this.waiting.delete(effect.call)
        done?.(effect.version)
      } else void this.start(effect.version)
    }
  }

  private async start(version: number): Promise<void> {
    const tries = this.launch.agent === "codex" ? CODEX_HELPER_TRIES : 1
    let value: string | null = null
    for (let at = 0; at < tries && value === null; at += 1) {
      try {
        value = await this.run(this.launch.helper, this.launch.env)
      } catch {
        value = null
      }
    }
    if (value !== null) this.values.set(version, value)
    const transition = stepHelper(this.launch.helper.ttlMs, this.state, { kind: "ran", version, ok: value !== null, now: this.now() })
    this.state = transition.state
    this.apply(transition.effects)
  }
}

interface Answered {
  readonly outcome: CallOutcome
  readonly request: WireRequest | null
  readonly raw: string
  readonly events: readonly JsonObject[]
  readonly attempts: readonly { status: number; key: string }[]
  readonly usages: readonly ProviderUsage[]
  readonly key: string | null
}

export class ModelClient implements ModelPort {
  readonly agent: ModelLaunch["agent"]
  readonly credentialKind: CredentialKind
  private readonly channels = new Map<Purpose, HelperCache>()
  private readonly ids: Ids = newIds()
  private readonly now: () => number
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  private readonly scale: number
  private readonly fetcher: typeof fetch
  private readonly runHelper: (helper: HelperSpec, env: NodeJS.ProcessEnv) => Promise<string>
  private turns = 0
  private readonly listing: ModelListing
  private owed: { readonly text: string; readonly model: string | undefined } | null = null
  private background: AbortController | null = null
  private backgroundDone: Promise<void> = Promise.resolve()

  constructor(
    readonly launch: ModelLaunch,
    private readonly options: ClientOptions = {},
  ) {
    this.agent = launch.agent
    this.credentialKind = launch.agent === "claude" ? "apiKeyHelper" : "authCommand"
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? realSleep
    const scale = options.backoffScale ?? Number(launch.env[BACKOFF_SCALE_ENV] ?? DEFAULT_BACKOFF_SCALE)
    this.scale = Number.isFinite(scale) && scale >= 0 ? scale : DEFAULT_BACKOFF_SCALE
    this.fetcher = options.fetch ?? fetch
    this.runHelper = options.runHelper ?? runHelperCommand
    this.listing = options.listing ?? { listing: null }
  }

  private channel(purpose: Purpose): HelperCache {
    const key: Purpose = this.agent === "claude" || purpose === "step" || purpose === "fallback" ? "turn" : purpose
    let cache = this.channels.get(key)
    if (!cache) {
      cache = new HelperCache(this.launch, this.runHelper, this.now, () => this.options.adversarial?.().staleCredential === true)
      this.channels.set(key, cache)
    }
    return cache
  }

  private record(purpose: Purpose, path: string, status: number, key: string | null): void {
    if (!this.options.control) return
    const file = join(this.options.control, ControlFile.Calls)
    const seq = (recorded.get(file) ?? 0) + 1
    recorded.set(file, seq)
    const line: ModelCallLine = { seq, process: process.pid, path, credential: key === null ? "none" : this.credentialKind, status, purpose, key: fingerprint(key) }
    appendFileSync(file, JSON.stringify(line) + "\n")
  }

  private async exchange(request: WireRequest, signal: AbortSignal): Promise<{ status: number; raw: string; cut: boolean }> {
    let response: Response
    try {
      response = await this.fetcher(request.url, {
        method: request.method,
        headers: request.headers,
        ...(request.body ? { body: JSON.stringify(request.body) } : {}),
        signal,
      })
    } catch (caught) {
      if (signal.aborted) throw new Cancelled()
      return { status: 0, raw: caught instanceof Error ? caught.message : String(caught), cut: true }
    }
    let raw = ""
    const decoder = new TextDecoder()
    try {
      if (response.body) for await (const chunk of response.body) raw += decoder.decode(chunk as Uint8Array, { stream: true })
      raw += decoder.decode()
      return { status: response.status, raw, cut: false }
    } catch {
      if (signal.aborted) throw new Cancelled()
      return { status: response.status, raw, cut: true }
    }
  }

  private async attempt(purpose: Purpose, policy: RetryPolicy, text: string, signal: AbortSignal, step?: StepRequest, model?: string): Promise<Answered> {
    const cache = this.channel(purpose)
    const values = new Map<number, string>()
    let transition: { state: CallState; effects: readonly CallEffect[] } = startCall()
    let state = transition.state
    let queue = [...transition.effects]
    let request: WireRequest | null = null
    let raw = ""
    let events: JsonObject[] = []
    let key: string | null = null
    const attempts: { status: number; key: string }[] = []
    const usages: ProviderUsage[] = []
    const feed = (event: Parameters<typeof stepCall>[2]): void => {
      transition = stepCall(policy, state, event)
      state = transition.state
      queue = [...transition.effects]
    }
    for (;;) {
      const effect = queue.shift()
      if (!effect) throw new Error("the call stopped without finishing")
      if (effect.kind === "finish") return { outcome: effect.outcome, request, raw, events, attempts, usages, key }
      try {
        if (signal.aborted) throw new Cancelled()
        if (effect.kind === "need") {
          const given = await abortable(cache.need(effect.after), signal)
          if (given.version !== null && given.value !== null) values.set(given.version, given.value)
          feed({ kind: "credential", ticket: effect.ticket, version: given.value === null ? null : given.version })
        } else if (effect.kind === "wait") {
          await this.sleep(effect.ms * this.scale, signal)
          feed({ kind: "waited" })
        } else {
          key = effect.credential === null ? null : (values.get(effect.credential) ?? null)
          request = buildRequest(this.launch, purpose, key, effect.attempt, this.ids, text, step, model)
          const answer = await this.exchange(request, signal)
          raw = answer.raw
          this.record(purpose, request.path, answer.status, key)
          attempts.push({ status: answer.status, key: fingerprint(key) })
          let cut = answer.cut
          events = []
          if (answer.status >= 200 && answer.status <= 299) {
            try {
              events = request.stream ? parseEvents(raw) : request.body ? [JSON.parse(raw) as JsonObject] : []
            } catch {
              cut = true
            }
            if (request.body && !completed(this.launch.api, events, request.stream)) cut = true
            if (request.body) usages.push(providerUsage(this.launch.api, events))
          }
          feed({ kind: "answer", status: answer.status, cut })
        }
      } catch (caught) {
        if (!(caught instanceof Cancelled) && !signal.aborted) throw caught
        feed({ kind: "cancel" })
      }
    }
  }

  private policyFor(retries: number | null): RetryPolicy {
    const base = POLICIES[this.agent]
    if (retries === null) return base
    const bounded = Math.max(0, Math.min(Math.trunc(retries), 10))
    const rule = { perRound: bounded + 1, rounds: 1, refresh: "none" as const }
    return { ...base, rules: { ...base.rules, 429: rule, 529: rule }, serverErrors: rule }
  }

  async call(request: ModelCallRequest, signal: AbortSignal): Promise<ModelCallResult> {
    const step: StepRequest = { text: request.text, tools: request.tools, stream: request.stream, ...(request.model ? { model: request.model } : {}) }
    const answered = await this.attempt("step", this.policyFor(request.retries), request.text, signal, step)
    if (answered.outcome.kind === "cancelled") throw new Cancelled()
    const { status, cut } = answered.outcome
    const ok = status >= 200 && status <= 299
    return {
      status,
      complete: ok && !cut,
      cut,
      text: ok ? textOf(this.launch.api, answered.events) : "",
      ...(ok && !cut ? { usage: acpUsage(this.launch.api, answered.usages) } : {}),
      responseId: ok ? responseId(answered.events) : null,
      attempts: answered.attempts.map((attempt) => ({ status: attempt.status, key: attempt.key })),
      credential: fingerprint(answered.key),
    }
  }

  async credential(signal: AbortSignal): Promise<string> {
    const given = await abortable(this.channel("step").need(null), signal)
    if (given.value === null) throw new Error("the credential helper failed")
    return given.value
  }

  private final(answered: Answered): FinalFrame | null {
    if (answered.outcome.kind !== "answered") return null
    const { status, cut } = answered.outcome
    if (status >= 200 && status <= 299 && !cut) return null
    if (cut) return cutFrame(this.agent)
    return finalFrame(this.agent, { status, message: errorMessage(answered.raw, status), url: answered.request?.url ?? this.launch.baseUrl })
  }

  async turn(text: string, signal: AbortSignal, model?: string): Promise<TurnOpening> {
    this.close()
    this.turns += 1
    const policy = POLICIES[this.agent]
    if (this.options.role === "background") {
      const answered = await this.attempt("background", policy, text, signal, undefined, model)
      if (answered.outcome.kind === "cancelled") throw new Cancelled()
      const opening = this.opening(answered)
      return "usage" in opening ? { ended: { text: textOf(this.launch.api, answered.events) } } : opening
    }
    if (this.agent === "codex") await this.listModels(signal)
    let main = await this.attempt("turn", policy, text, signal, undefined, model)
    if (main.outcome.kind === "cancelled") throw new Cancelled()
    if (this.agent === "claude" && main.outcome.cut) {
      const fallback = await this.attempt("fallback", { ...policy, rules: {}, serverErrors: null }, text, signal, undefined, model)
      if (fallback.outcome.kind === "cancelled") throw new Cancelled()
      main = { ...fallback, usages: [...main.usages, ...fallback.usages] }
    }
    if (this.agent === "claude" || (this.turns === 1 && (this.options.surface ?? "acp") === "acp")) this.owed = { text, model }
    return this.opening(main)
  }

  private async listModels(signal: AbortSignal): Promise<void> {
    for (;;) {
      const listing = this.listing.listing ?? this.startListing(signal)
      try {
        await abortable(listing, signal)
        return
      } catch (caught) {
        if (signal.aborted || !(caught instanceof Cancelled)) throw caught
      }
    }
  }

  private startListing(signal: AbortSignal): Promise<void> {
    const listing: Promise<void> = this.listTwice(signal).catch((caught: unknown) => {
      if (this.listing.listing === listing) this.listing.listing = null
      throw caught
    })
    this.listing.listing = listing
    return listing
  }

  private async listTwice(signal: AbortSignal): Promise<void> {
    const policy = { ...POLICIES[this.agent], rules: {}, serverErrors: null }
    for (let at = 0; at < 2; at += 1) {
      const listed = await this.attempt("models", policy, "", signal)
      if (listed.outcome.kind === "cancelled") throw new Cancelled()
    }
  }

  close(): void {
    this.owed = null
    this.background?.abort()
    this.background = null
  }

  ended(): void {
    const owed = this.owed
    this.owed = null
    if (!owed) return
    const background = new AbortController()
    this.background = background
    const model = this.agent === "claude" ? owed.model : undefined
    this.backgroundDone = this.attempt("background", POLICIES[this.agent], owed.text, background.signal, undefined, model)
      .then(() => undefined, () => undefined)
      .finally(() => {
        if (this.background === background) this.background = null
      })
  }

  idle(): Promise<void> {
    return this.backgroundDone
  }

  private opening(answered: Answered): TurnOpening {
    const frame = this.final(answered)
    if (frame?.kind === "error")
      return { failure: { kind: "fail", rpc: { code: -32603, data: { errorKind: frame.errorKind } }, message: frame.message, said: frame.said } }
    if (frame?.kind === "ended") return { ended: { text: frame.text } }
    return { usage: acpUsage(this.launch.api, answered.usages) }
  }
}

export function createModelClient(launch: ModelLaunch, options: ClientOptions = {}): ModelClient {
  return new ModelClient(launch, options)
}
