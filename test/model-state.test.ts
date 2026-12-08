import assert from "node:assert/strict"
import { test } from "node:test"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as realAttempts from "../src/model/attempts.js"
import * as realCredentials from "../src/model/credentials.js"
import type { CallEffect, CallEvent, CallState, RetryPolicy } from "../src/model/attempts.js"
import type { HelperEffect, HelperEvent, HelperState } from "../src/model/credentials.js"
import { CLAUDE_POLICY, CODEX_POLICY } from "../src/model/policy.js"

interface Machines {
  readonly startCall: typeof realAttempts.startCall
  readonly stepCall: typeof realAttempts.stepCall
  readonly maxSends: typeof realAttempts.maxSends
  readonly ruleFor: typeof realAttempts.ruleFor
  readonly initialHelper: HelperState
  readonly stepHelper: typeof realCredentials.stepHelper
}

const REAL: Machines = { ...realAttempts, ...realCredentials }
const TTL = 10
const CALLS = [1, 2] as const
const STATUSES = [200, 401, 403, 429, 500, 529] as const

interface Call {
  readonly state: CallState
  readonly finished: number
  readonly given: number | null | undefined
  readonly tickets: Readonly<Record<number, number>>
  readonly lastTicket: number
  readonly rejected: { readonly credential: number | null; readonly refresh: boolean } | null
  readonly cancelled: boolean
  readonly inFlight: boolean
  readonly sent: readonly number[]
}

interface World {
  readonly helper: HelperState
  readonly calls: Readonly<Record<number, Call>>
  readonly now: number
  readonly runs: readonly number[]
  readonly highest: number
}

type Move =
  | { readonly kind: "answer"; readonly call: number; readonly status: number; readonly cut: boolean }
  | { readonly kind: "waited"; readonly call: number }
  | { readonly kind: "cancel"; readonly call: number }
  | { readonly kind: "regive"; readonly call: number; readonly ticket: number }
  | { readonly kind: "ran"; readonly version: number; readonly ok: boolean }
  | { readonly kind: "tick" }

const SMALL_CLAUDE: RetryPolicy = {
  ...CLAUDE_POLICY,
  rules: {
    [realAttempts.CUT]: { perRound: 2, rounds: 1, refresh: "none" },
    401: { perRound: 3, rounds: 1, refresh: "each" },
    403: { perRound: 3, rounds: 1, refresh: "each" },
    429: { perRound: 3, rounds: 1, refresh: "none" },
    529: { perRound: 2, rounds: 1, refresh: "none" },
  },
  serverErrors: { perRound: 3, rounds: 1, refresh: "none" },
}

const SMALL_CODEX: RetryPolicy = {
  ...CODEX_POLICY,
  rules: {
    [realAttempts.CUT]: { perRound: 1, rounds: 2, refresh: "none" },
    401: { perRound: 1, rounds: 3, refresh: "first-in-round" },
    403: { perRound: 1, rounds: 3, refresh: "none" },
  },
  serverErrors: { perRound: 2, rounds: 2, refresh: "none" },
}

function key(world: World): string {
  return JSON.stringify(world)
}

class Explorer {
  constructor(
    private readonly m: Machines,
    private readonly policy: RetryPolicy,
    private readonly pinned = false,
  ) {}

  private helperStep(world: World, event: HelperEvent): { world: World; gives: { call: number; version: number | null }[] } {
    const before = world.helper
    const transition = this.m.stepHelper(TTL, before, event)
    let runs = world.runs
    const gives: { call: number; version: number | null }[] = []
    for (const effect of transition.effects as readonly HelperEffect[]) {
      if (effect.kind === "run") {
        assert.equal(before.running, null, "a helper run starts only when none is running")
        runs = [...runs, effect.version]
      } else gives.push({ call: effect.call, version: effect.version })
    }
    if (event.kind === "ran" && (!before.running || before.running.version !== event.version))
      assert.equal(gives.length, 0, "a finished run that is no longer the running one gives nothing")
    if (before.cached && transition.state.cached)
      assert.ok(transition.state.cached.version >= before.cached.version, "the cached credential never moves back")
    if (this.pinned && event.kind === "need" && before.first !== null) {
      assert.deepEqual(transition.state, before, "a pinned helper never runs again once it gave a credential")
      assert.deepEqual(gives, [{ call: event.call, version: before.first }], "a pinned helper gives the first credential it gave")
    }
    if (before.first !== null) assert.equal(transition.state.first, before.first, "the first credential stays the first")
    return { world: { ...world, helper: transition.state, runs }, gives }
  }

  private callStep(world: World, call: number, event: CallEvent): World {
    const current = world.calls[call]!
    const transition = this.m.stepCall(this.policy, current.state, event)
    let next: World = { ...world, calls: { ...world.calls, [call]: { ...current, state: transition.state } } }
    if (current.state.phase === "done") assert.equal(transition.effects.length, 0, "a finished call does nothing more")
    for (const effect of transition.effects as readonly CallEffect[]) next = this.effect(next, call, effect, event)
    return next
  }

  private effect(world: World, call: number, effect: CallEffect, cause: CallEvent): World {
    const current = world.calls[call]!
    if (effect.kind === "finish") {
      assert.equal(current.finished, 0, `call ${call} finishes once`)
      if (current.cancelled || cause.kind === "cancel") assert.deepEqual(effect.outcome, { kind: "cancelled" }, "a cancelled call ends cancelled")
      return { ...world, calls: { ...world.calls, [call]: { ...current, finished: 1 } } }
    }
    if (effect.kind === "send") {
      assert.ok(!current.cancelled, "nothing is sent after a cancel")
      assert.ok(!current.inFlight, "a call has at most one request in flight")
      assert.equal(effect.credential, current.given ?? null, "a send uses the credential the helper gave for the call's latest request")
      assert.ok(current.state.sends <= this.m.maxSends(this.policy), "sends stay within the policy's bound")
      if (current.rejected && !this.pinned) {
        if (current.rejected.refresh && effect.credential !== null)
          assert.ok(!current.sent.includes(effect.credential), "a retry that refreshes uses a newer credential, never one the call already sent")
        if (!current.rejected.refresh) assert.equal(effect.credential, current.rejected.credential, "a retry that does not refresh keeps the credential")
      }
      const sent = effect.credential === null ? current.sent : [...current.sent, effect.credential]
      return { ...world, calls: { ...world.calls, [call]: { ...current, rejected: null, inFlight: true, sent } } }
    }
    if (effect.kind === "need") {
      const asked: World = { ...world, calls: { ...world.calls, [call]: { ...current, lastTicket: effect.ticket } } }
      const { world: after, gives } = this.helperStep(asked, { kind: "need", call, after: effect.after, now: world.now, ...(this.pinned ? { pinned: true } : {}) })
      let next = after
      for (const give of gives) {
        if (give.version !== null && effect.after !== null && !this.pinned) assert.ok(give.version > effect.after, "a refresh gives a credential newer than the one rejected")
        next = this.give(next, give.call, give.version)
      }
      return next
    }
    return world
  }

  private give(world: World, call: number, version: number | null): World {
    const current = world.calls[call]!
    const ticket = current.lastTicket
    const updated: World = { ...world, calls: { ...world.calls, [call]: { ...current, given: version, tickets: { ...current.tickets, [ticket]: version ?? -1 } } } }
    return this.callStep(updated, call, { kind: "credential", ticket, version })
  }

  start(): World {
    let world: World = { helper: this.m.initialHelper, calls: {}, now: 0, runs: [], highest: 0 }
    for (const call of CALLS) {
      const begun = this.m.startCall()
      world = { ...world, calls: { ...world.calls, [call]: { state: begun.state, finished: 0, given: undefined, tickets: {}, lastTicket: 0, rejected: null, cancelled: false, inFlight: false, sent: [] } } }
      for (const effect of begun.effects) world = this.effect(world, call, effect, { kind: "waited" })
    }
    return world
  }

  moves(world: World): Move[] {
    const moves: Move[] = []
    for (const call of CALLS) {
      const current = world.calls[call]!
      if (current.state.phase === "sending") for (const status of STATUSES) moves.push({ kind: "answer", call, status, cut: false })
      if (current.state.phase === "sending") moves.push({ kind: "answer", call, status: 200, cut: true })
      if (current.state.phase === "waiting") moves.push({ kind: "waited", call })
      if (!current.cancelled) moves.push({ kind: "cancel", call })
      for (const ticket of Object.keys(current.tickets).map(Number)) moves.push({ kind: "regive", call, ticket })
    }
    const running = world.helper.running
    if (running) {
      moves.push({ kind: "ran", version: running.version, ok: true })
      moves.push({ kind: "ran", version: running.version, ok: false })
    }
    if (world.runs.length > 1) moves.push({ kind: "ran", version: world.runs[world.runs.length - 2]!, ok: true })
    moves.push({ kind: "tick" })
    return moves
  }

  apply(world: World, move: Move): World {
    switch (move.kind) {
      case "answer": {
        const current = world.calls[move.call]!
        const rule = this.m.ruleFor(this.policy, move.status)
        const refresh = rule?.refresh === "each" || (rule?.refresh === "first-in-round" && !current.state.refreshedThisRound)
        const marked: World = {
          ...world,
          calls: { ...world.calls, [move.call]: { ...current, inFlight: false, rejected: { credential: current.state.credential, refresh } } },
        }
        const after = this.callStep(marked, move.call, { kind: "answer", status: move.status, cut: move.cut })
        const success = !move.cut && move.status >= 200 && move.status <= 299
        const ruled = this.m.ruleFor(this.policy, move.cut ? realAttempts.CUT : move.status)
        if (after.calls[move.call]!.finished && !success && ruled) {
          const before = current.state
          const refreshPending = ruled.refresh === "first-in-round" && !before.refreshedThisRound
          assert.ok(!refreshPending && before.inner + 1 >= ruled.perRound && before.round + 1 >= ruled.rounds, "a failed answer ends the call only when its ladder is spent")
        }
        return after
      }
      case "waited":
        return this.callStep(world, move.call, { kind: "waited" })
      case "cancel": {
        const current = world.calls[move.call]!
        const marked: World = { ...world, calls: { ...world.calls, [move.call]: { ...current, cancelled: true } } }
        return this.callStep(marked, move.call, { kind: "cancel" })
      }
      case "regive": {
        const version = world.calls[move.call]!.tickets[move.ticket]!
        return this.callStep(world, move.call, { kind: "credential", ticket: move.ticket, version: version < 0 ? null : version })
      }
      case "ran": {
        const { world: after, gives } = this.helperStep(world, { kind: "ran", version: move.version, ok: move.ok, now: world.now })
        let next = after
        for (const give of gives) next = this.give(next, give.call, give.version)
        return next
      }
      case "tick":
        return world.now >= 2 * TTL ? world : { ...world, now: world.now + TTL }
    }
  }

  check(world: World): void {
    for (const call of CALLS) {
      const current = world.calls[call]!
      if (current.state.phase === "credential") {
        const waiting = world.helper.running?.waiters.some((waiter) => waiter.call === call) ?? false
        assert.ok(waiting, `call ${call} waiting for a credential is a waiter of the running helper run`)
      }
      if (current.cancelled) assert.equal(current.state.phase, "done", "a cancelled call is done")
    }
  }

  explore(depth: number): number {
    let frontier = [this.start()]
    const seen = new Set(frontier.map(key))
    this.check(frontier[0]!)
    for (let level = 0; level < depth && frontier.length; level += 1) {
      const next: World[] = []
      for (const world of frontier)
        for (const move of this.moves(world)) {
          const after = this.apply(world, move)
          this.check(after)
          const id = key(after)
          if (!seen.has(id)) {
            seen.add(id)
            next.push(after)
          }
        }
      frontier = next
    }
    return seen.size
  }
}

const SETUPS: readonly { readonly name: string; readonly policy: RetryPolicy; readonly depth: number }[] = [
  { name: "Claude-shaped ladder", policy: SMALL_CLAUDE, depth: 9 },
  { name: "Codex-shaped ladder", policy: SMALL_CODEX, depth: 9 },
  { name: "recorded Claude policy", policy: CLAUDE_POLICY, depth: 7 },
  { name: "recorded Codex policy", policy: CODEX_POLICY, depth: 7 },
]

test("model client state: a pinned credential is the only one sent once given (Claude- and Codex-shaped ladders)", () => {
  for (const policy of [SMALL_CLAUDE, SMALL_CODEX]) {
    const states = new Explorer(REAL, policy, true).explore(9)
    assert.ok(states > 1000, `explored ${states} states`)
  }
})

for (const setup of SETUPS)
  test(`model client state: every sequence up to ${setup.depth} steps keeps the rules (${setup.name})`, () => {
    const states = new Explorer(REAL, setup.policy).explore(setup.depth)
    assert.ok(states > 1000, `explored ${states} states`)
  })

const here = fileURLToPath(new URL(".", import.meta.url))
const compiled = (name: string): string => readFileSync(join(here, "..", "src", "model", `${name}.js`), "utf8")

async function mutant(file: "attempts" | "credentials", from: string, to: string): Promise<Machines> {
  const source = compiled(file)
  assert.ok(source.includes(from), `the control's target is in ${file}.js: ${from}`)
  const dir = mkdtempSync(join(tmpdir(), "model-mutant-"))
  const path = join(dir, `${file}.mjs`)
  writeFileSync(path, source.replace(from, to))
  const changed = await import(pathToFileURL(path).href)
  return file === "attempts" ? { ...REAL, ...changed } : { ...REAL, ...changed }
}

const CONTROLS: readonly { readonly name: string; readonly file: "attempts" | "credentials"; readonly from: string; readonly to: string; readonly breaks: string; readonly pinned?: boolean }[] = [
  {
    name: "a pinned helper runs again",
    file: "credentials",
    from: "if (event.pinned === true && state.first !== null)",
    to: "if (false)",
    breaks: "never runs again once it gave a credential",
    pinned: true,
  },
  {
    name: "a helper pins although it was not asked to",
    file: "credentials",
    from: "if (event.pinned === true && state.first !== null)",
    to: "if (state.first !== null)",
    breaks: "newer than the one rejected",
  },
  {
    name: "a later credential replaces the first one",
    file: "credentials",
    from: "first: state.first ?? given",
    to: "first: given ?? state.first",
    breaks: "the first credential stays the first",
  },
  {
    name: "after a failed helper run the refresh asks only for something newer than nothing",
    file: "attempts",
    from: 'after: state.seen }',
    to: 'after: state.credential }',
    breaks: "never one the call already sent",
  },
  {
    name: "a finished run that was superseded still hands out its credential",
    file: "credentials",
    from: "if (!running || running.version !== event.version)",
    to: "if (!running)",
    breaks: "no longer the running one gives nothing",
  },
  {
    name: "a refresh is answered from the cache with the rejected credential",
    file: "credentials",
    from: "if (cached && newer(cached.version, event.after) &&",
    to: "if (cached &&",
    breaks: "newer than the one rejected",
  },
  {
    name: "a second helper run starts while one is running",
    file: "credentials",
    from: "if (running)\n            return",
    to: "if (false)\n            return",
    breaks: "only when none is running",
  },
  {
    name: "a cancel marks the call but lets it go on",
    file: "attempts",
    from: 'return finish({ ...state, cancelled: true }, { kind: "cancelled" });',
    to: "return { state: { ...state, cancelled: true }, effects: [] };",
    breaks: "a cancelled call is done",
  },
  {
    name: "a retry that should refresh the credential keeps it",
    file: "attempts",
    from: 'refreshAfterWait: rule.refresh === "each" },',
    to: "refreshAfterWait: false },",
    breaks: "uses a newer credential",
  },
  {
    name: "a cut stream counts as an answer",
    file: "attempts",
    from: "if (!cut && event.status >= 200 && event.status <= 299)",
    to: "if (event.status >= 200 && event.status <= 299)",
    breaks: "only when its ladder is spent",
  },
  {
    name: "a retry ladder never ends",
    file: "attempts",
    from: "if (state.inner + 1 < rule.perRound) {",
    to: "if (true) {",
    breaks: "within the policy's bound",
  },
  {
    name: "a finished call still reacts",
    file: "attempts",
    from: 'if (state.phase === "done")\n        return { state, effects: [] };',
    to: "",
    breaks: "does nothing more",
  },
  {
    name: "a credential answering an earlier request is taken",
    file: "attempts",
    from: 'if (state.phase !== "credential" || event.ticket !== state.ticket)',
    to: 'if (state.phase !== "credential")',
    breaks: "uses a newer credential",
  },
  {
    name: "a credential arriving while a request is in flight starts a second send",
    file: "attempts",
    from: 'if (state.phase !== "credential" || event.ticket !== state.ticket)',
    to: "if (event.ticket !== state.ticket)",
    breaks: "at most one request in flight",
  },
]

for (const control of CONTROLS)
  test(`model client state negative control: ${control.name}`, async () => {
    const machines = await mutant(control.file, control.from, control.to)
    const policies = [SMALL_CLAUDE, SMALL_CODEX]
    const caught: string[] = []
    for (const policy of policies) {
      try {
        new Explorer(machines, policy, control.pinned === true).explore(9)
      } catch (error) {
        if (!(error instanceof assert.AssertionError)) throw error
        caught.push(error.message)
      }
    }
    assert.ok(caught.length > 0, "the exploration must fail")
    assert.ok(caught.some((message) => message.includes(control.breaks)), `it fails on its own rule, not another: ${caught.join(" | ")}`)
  })
