import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as real from "../src/engine/session.js"
import type { Outcome, SessionEvent, SessionState, Transition } from "../src/engine/session.js"

type Machine = {
  step: (state: SessionState, event: SessionEvent, queueing: boolean) => Transition
  currentTurn: (state: SessionState) => number | undefined
  mayEmit: (state: SessionState, turn: number) => boolean
  initialSession: SessionState
}

interface World {
  readonly state: SessionState
  readonly settled: Readonly<Record<number, Outcome>>
  readonly cancelMarked: readonly number[]
}

const TURNS = [1, 2, 3]
const ASKS = [1, 2]
const MAX_PROMPTS = 3
const DEPTH = 9

function events(): SessionEvent[] {
  const all: SessionEvent[] = [{ kind: "prompt" }, { kind: "cancel" }, { kind: "close" }]
  for (const turn of TURNS) {
    all.push({ kind: "ask", turn })
    all.push({ kind: "await-cancel", turn })
    all.push({ kind: "finish", turn, reason: "end_turn" })
    all.push({ kind: "fail", turn, error: "x" })
    for (const ask of ASKS) all.push({ kind: "answer", turn, ask })
  }
  return all
}

function check(m: Machine, world: World, queueing: boolean): void {
  const { state, settled } = world
  const current = m.currentTurn(state)
  const issued = TURNS.filter((turn) => turn < state.nextTurn)
  for (const turn of issued) {
    const places = [current === turn, state.queued.includes(turn), turn in settled].filter(Boolean)
    assert.equal(places.length, 1, `turn ${turn} must be exactly one of current, queued or settled`)
  }
  for (const turn of Object.keys(settled).map(Number)) {
    assert.equal(m.mayEmit(state, turn), false, `settled turn ${turn} may not emit`)
  }
  if (current !== undefined && (state.cancelled || state.closed)) {
    assert.equal(m.mayEmit(state, current), false, "a cancelled turn may not emit")
  }
  if (state.closed) assert.deepEqual(state.queued, [], "a closed session queues nothing")
  if (state.cancelled) assert.notEqual(state.phase.kind, "asking", "a cancelled turn has no open ask")
  if (!queueing) assert.deepEqual(state.queued, [], "a session without queueing never queues")
  if (state.phase.kind === "idle") {
    assert.equal(state.cancelled, false, "an idle session carries no cancel mark")
    assert.deepEqual(state.queued, [], "an idle session has nothing queued")
  }
  for (const turn of world.cancelMarked) {
    const outcome = settled[turn]
    if (outcome) assert.deepEqual(outcome, { kind: "stopped", reason: "cancelled" }, `cancelled turn ${turn}`)
  }
}

function advance(m: Machine, world: World, event: SessionEvent, queueing: boolean): World {
  const before = m.currentTurn(world.state)
  const transition = m.step(world.state, event, queueing)
  const settled: Record<number, Outcome> = { ...world.settled }
  const starts: number[] = []
  for (const effect of transition.effects) {
    if (effect.kind === "settle") {
      assert.equal(effect.turn in settled, false, `turn ${effect.turn} settled twice`)
      settled[effect.turn] = effect.outcome
    }
    if (effect.kind === "start") starts.push(effect.turn)
  }
  const aborted = new Set(transition.effects.flatMap((effect) => (effect.kind === "abort" ? [effect.turn] : [])))
  if (before !== undefined && !world.state.cancelled && transition.state.cancelled) {
    assert.ok(aborted.has(before), "marking a turn cancelled aborts its work")
  }
  for (const effect of transition.effects) {
    if (effect.kind === "settle" && effect.outcome.kind !== "refused" && !world.state.queued.includes(effect.turn)) {
      assert.ok(aborted.has(effect.turn), `settling started turn ${effect.turn} aborts its work`)
    }
  }
  if (event.kind === "prompt") {
    assert.equal(transition.effects[0]?.kind, "accept", "a prompt is accepted before anything else")
  }
  for (const turn of starts) {
    assert.equal(m.currentTurn(transition.state), turn, "a started turn is the current one")
  }
  if (event.kind === "answer" && transition.effects.some((effect) => effect.kind === "resume")) {
    const phase = world.state.phase
    assert.ok(
      phase.kind === "asking" && phase.turn === event.turn && phase.ask === event.ask,
      "only the open ask's own answer resumes the turn",
    )
  }
  if (event.kind === "answer" && !transition.effects.some((effect) => effect.kind === "resume")) {
    assert.deepEqual(transition.state, world.state, "a stale answer changes nothing")
  }
  const cancelMarked =
    event.kind === "cancel" && before !== undefined && transition.state.cancelled
      ? [...world.cancelMarked, before]
      : event.kind === "cancel" && before !== undefined && before in settled && !(before in world.settled)
        ? [...world.cancelMarked, before]
        : [...world.cancelMarked]
  return { state: transition.state, settled, cancelMarked }
}

function explore(m: Machine, queueing: boolean): void {
  let frontier: World[] = [{ state: m.initialSession, settled: {}, cancelMarked: [] }]
  const seen = new Set<string>()
  let explored = 0
  let sawSettledCancelled = false
  let sawQueuedStart = false
  for (let depth = 0; depth < DEPTH; depth++) {
    const next: World[] = []
    for (const world of frontier) {
      for (const event of events()) {
        if (event.kind === "prompt" && world.state.nextTurn > MAX_PROMPTS) continue
        const after = advance(m, world, event, queueing)
        check(m, after, queueing)
        if (Object.values(after.settled).some((o) => o.kind === "stopped" && o.reason === "cancelled")) {
          sawSettledCancelled = true
        }
        if (queueing && m.currentTurn(after.state) === 2 && after.settled[1] !== undefined) sawQueuedStart = true
        const key = JSON.stringify(after)
        if (seen.has(key)) continue
        seen.add(key)
        next.push(after)
      }
    }
    explored += next.length
    frontier = next
  }
  assert.ok(explored > 1000, `explored ${explored} states`)
  assert.ok(sawSettledCancelled, "some path settles a turn as cancelled")
  if (queueing) assert.ok(sawQueuedStart, "some path starts a queued turn")
}

for (const queueing of [false, true]) {
  test(`every reachable session state keeps the turn rules (queueing ${queueing})`, () => {
    explore(real, queueing)
  })
}

const compiled = fileURLToPath(new URL("../src/engine/session.js", import.meta.url))

const CONTROLS: Array<{ name: string; from: string; to: string; queueing: boolean; rule: RegExp }> = [
  {
    name: "a finished turn reports end_turn although it was cancelled",
    from: 'const reason = state.cancelled ? "cancelled" : event.reason',
    to: "const reason = event.reason",
    queueing: false,
    rule: /cancelled turn \d/,
  },
  {
    name: "a session that does not queue queues a second prompt anyway",
    from: "if (queueing)",
    to: "if (true)",
    queueing: false,
    rule: /a session without queueing never queues/,
  },
  {
    name: "a cancel while asking leaves the ask open",
    from: 'if (phase.kind === "asking") {',
    to: "if (false) {",
    queueing: false,
    rule: /a cancelled turn has no open ask/,
  },
  {
    name: "a close drops queued prompts without answering them",
    from: "const refusals = state.queued.map(",
    to: "const refusals = [].map(",
    queueing: true,
    rule: /must be exactly one of current, queued or settled/,
  },
  {
    name: "a cancelled turn may still send updates",
    from: "return currentTurn(state) === turn && !state.cancelled && !state.closed",
    to: "return currentTurn(state) === turn && !state.closed",
    queueing: false,
    rule: /a cancelled turn may not emit/,
  },
  {
    name: "a cancel of a running turn does not abort its work",
    from: 'return { state: marked, effects: [{ kind: "abort", turn: phase.turn }] }',
    to: "return { state: marked, effects: [] }",
    queueing: false,
    rule: /marking a turn cancelled aborts its work/,
  },
  {
    name: "a stale answer resumes the turn",
    from: "if (phase.kind !== \"asking\" || phase.turn !== event.turn || phase.ask !== event.ask) {",
    to: "if (phase.kind !== \"asking\" || phase.turn !== event.turn) {",
    queueing: false,
    rule: /a stale answer changes nothing|only the open ask's own answer resumes the turn/,
  },
]

for (const control of CONTROLS) {
  test(`negative control: ${control.name}`, async () => {
    const source = readFileSync(compiled, "utf8")
    assert.equal(source.split(control.from).length, 2, `the control's text appears once: ${control.from}`)
    const folder = mkdtempSync(join(tmpdir(), "mock-agents-control-"))
    const file = join(folder, "session.mjs")
    writeFileSync(file, source.replace(control.from, control.to))
    const mutated = (await import(pathToFileURL(file).href)) as Machine
    assert.throws(() => explore(mutated, control.queueing), { name: "AssertionError", message: control.rule })
  })
}

test("a cancel while asking withdraws the ask and the turn ends cancelled", () => {
  let state = real.step(real.initialSession, { kind: "prompt" }, false).state
  state = real.step(state, { kind: "ask", turn: 1 }, false).state
  const cancelled = real.step(state, { kind: "cancel" }, false)
  assert.deepEqual(
    cancelled.effects.map((effect) => effect.kind),
    ["withdraw", "resume", "abort"],
  )
  const late = real.step(cancelled.state, { kind: "answer", turn: 1, ask: 1 }, false)
  assert.deepEqual(late.state, cancelled.state)
  const ended = real.step(cancelled.state, { kind: "finish", turn: 1, reason: "end_turn" }, false)
  assert.deepEqual(ended.effects, [
    { kind: "abort", turn: 1 },
    { kind: "settle", turn: 1, outcome: { kind: "stopped", reason: "cancelled" } },
  ])
})

test("a second prompt is refused without queueing and runs after the first with it", () => {
  let refused = real.step(real.initialSession, { kind: "prompt" }, false)
  refused = real.step(refused.state, { kind: "prompt" }, false)
  assert.deepEqual(refused.effects, [
    { kind: "accept", turn: 2 },
    { kind: "settle", turn: 2, outcome: { kind: "refused", error: "busy" } },
  ])
  let queued = real.step(real.initialSession, { kind: "prompt" }, true)
  queued = real.step(queued.state, { kind: "prompt" }, true)
  const finished = real.step(queued.state, { kind: "finish", turn: 1, reason: "end_turn" }, true)
  assert.deepEqual(finished.effects, [
    { kind: "abort", turn: 1 },
    { kind: "settle", turn: 1, outcome: { kind: "stopped", reason: "end_turn" } },
    { kind: "start", turn: 2 },
  ])
})
