import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as real from "../src/engine/session.js"
import type { Outcome, QueuePolicy, SessionEvent, SessionState, SteeringPolicy, Transition } from "../src/engine/session.js"

type Machine = {
  step: (state: SessionState, event: SessionEvent, queue: QueuePolicy, steering?: SteeringPolicy) => Transition
  currentTurn: (state: SessionState) => number | undefined
  mayEmit: (state: SessionState, turn: number) => boolean
  initialSession: SessionState
}

type SteerFate = "held" | "delivered" | "adopted" | "forgotten" | "not taken"

interface World {
  readonly state: SessionState
  readonly settled: Readonly<Record<number, Outcome>>
  readonly cancelMarked: readonly number[]
  readonly steers: Readonly<Record<number, SteerFate>>
}

interface Setup {
  readonly queue: QueuePolicy
  readonly steering?: SteeringPolicy
}

const CLAUDE_STEERING: SteeringPolicy = { idle: "prompt-required", asking: "hold" }
const CODEX_STEERING: SteeringPolicy = { idle: "start-turn", asking: "inject" }
const MAX_STEERS = 2

const TURNS = [1, 2, 3]
const ASKS = [1, 2]
const MAX_PROMPTS = 3
const DEPTH = 9

function events(setup: Setup): SessionEvent[] {
  const all: SessionEvent[] = [{ kind: "prompt" }, { kind: "cancel" }, { kind: "close" }]
  if (setup.steering) all.push({ kind: "steer" })
  for (const turn of TURNS) {
    all.push({ kind: "ask", turn })
    all.push({ kind: "await-cancel", turn })
    all.push({ kind: "finish", turn, reason: "end_turn" })
    all.push({ kind: "fail", turn, error: "x" })
    for (const ask of ASKS) all.push({ kind: "answer", turn, ask })
  }
  return all
}

function check(m: Machine, world: World, { queue }: Setup): void {
  const { state, settled } = world
  if (state.held.length > 0) assert.equal(state.phase.kind, "asking", "only an open ask holds steers")
  for (const [steer, fate] of Object.entries(world.steers)) {
    assert.equal(fate === "held", state.held.includes(Number(steer)), `steer ${steer} is held exactly while the state holds it`)
  }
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
  if (queue === "refuse") assert.deepEqual(state.queued, [], "a session without queueing never queues")
  if (state.phase.kind === "idle") {
    assert.equal(state.cancelled, false, "an idle session carries no cancel mark")
    assert.deepEqual(state.queued, [], "an idle session has nothing queued")
  }
  for (const turn of world.cancelMarked) {
    const outcome = settled[turn]
    if (outcome) assert.deepEqual(outcome, { kind: "stopped", reason: "cancelled" }, `cancelled turn ${turn}`)
  }
}

function steerFates(m: Machine, world: World, event: SessionEvent, transition: Transition): Record<number, SteerFate> {
  const steers: Record<number, SteerFate> = { ...world.steers }
  const answers = transition.effects.filter((effect) => effect.kind === "steered")
  if (event.kind === "steer") {
    const id = world.state.nextSteer
    assert.equal(answers.length, 1, "a steer is answered exactly once")
    assert.deepEqual(transition.effects[0], answers[0], "a steer is answered before anything else")
    const answer = answers[0]?.kind === "steered" ? answers[0].answer : undefined
    if (answer === "promptRequired" || answer === "closed" || answer === "unsupported") {
      assert.deepEqual(transition.state, { ...world.state, nextSteer: id + 1 }, `a steer answered ${answer} changes nothing`)
      steers[id] = "not taken"
    } else if (answer === "startedNewTurn") {
      steers[id] = "adopted"
      const adopt = transition.effects.find((effect) => effect.kind === "adopt" && effect.steer === id)
      assert.ok(adopt, "a steer that starts a turn of its own adopts one")
    } else steers[id] = "held"
  } else assert.equal(answers.length, 0, "only a steer is answered")
  for (const effect of transition.effects) {
    if (effect.kind === "inject") {
      assert.ok(steers[effect.steer] === "held", `steer ${effect.steer} is delivered once, from held`)
      assert.ok(m.mayEmit(transition.state, effect.turn), `steer ${effect.steer} goes to a turn that may still speak`)
      steers[effect.steer] = "delivered"
    }
    if (effect.kind === "adopt") {
      assert.ok(steers[effect.steer] === "held" || (event.kind === "steer" && steers[effect.steer] === "adopted"), `steer ${effect.steer} is adopted once`)
      steers[effect.steer] = "adopted"
      const turn = effect.turn
      assert.ok(m.currentTurn(transition.state) === turn || transition.state.queued.includes(turn), `adopted turn ${turn} runs or waits`)
    }
    if (effect.kind === "forget") {
      assert.ok(steers[effect.steer] === "held", `steer ${effect.steer} is forgotten only while held`)
      steers[effect.steer] = "forgotten"
    }
  }
  for (const [steer, fate] of Object.entries(steers)) {
    if (fate === "held") assert.ok(transition.state.held.includes(Number(steer)), `steer ${steer} is delivered, held, adopted or forgotten`)
  }
  return steers
}

function advance(m: Machine, world: World, event: SessionEvent, setup: Setup): World {
  const queue = setup.queue
  const before = m.currentTurn(world.state)
  const transition = m.step(world.state, event, queue, setup.steering)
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
  if (event.kind === "cancel" && queue === "cancel-all") {
    const leaked = transition.effects.flatMap((effect) => (effect.kind === "adopt" ? [effect.turn] : []))
    assert.deepEqual(transition.state.queued, leaked, "a cancel that cancels everything leaves only the held steers queued")
  }
  if (event.kind === "cancel" && before !== undefined && queue === "keep") {
    for (const turn of world.state.queued) assert.ok(!(turn in settled), `a cancel keeps queued turn ${turn}`)
  }
  const droppedByCancel = event.kind === "cancel" && before !== undefined && queue === "cancel-all" ? world.state.queued : []
  const cancelMarked =
    event.kind === "cancel" && before !== undefined && transition.state.cancelled
      ? [...world.cancelMarked, before, ...droppedByCancel]
      : event.kind === "cancel" && before !== undefined && before in settled && !(before in world.settled)
        ? [...world.cancelMarked, before, ...droppedByCancel]
        : [...world.cancelMarked, ...droppedByCancel]
  return { state: transition.state, settled, cancelMarked, steers: steerFates(m, world, event, transition) }
}

function explore(m: Machine, setup: Setup): void {
  const queue = setup.queue
  let frontier: World[] = [{ state: m.initialSession, settled: {}, cancelMarked: [], steers: {} }]
  const fates = new Set<SteerFate>()
  const seen = new Set<string>()
  let explored = 0
  let sawSettledCancelled = false
  let sawQueuedStart = false
  for (let depth = 0; depth < DEPTH; depth++) {
    const next: World[] = []
    for (const world of frontier) {
      for (const event of events(setup)) {
        if (event.kind === "prompt" && world.state.nextTurn > MAX_PROMPTS) continue
        if (event.kind === "steer" && (world.state.nextSteer > MAX_STEERS || world.state.nextTurn > MAX_PROMPTS)) continue
        const after = advance(m, world, event, setup)
        check(m, after, setup)
        for (const fate of Object.values(after.steers)) fates.add(fate)
        if (Object.values(after.settled).some((o) => o.kind === "stopped" && o.reason === "cancelled")) {
          sawSettledCancelled = true
        }
        if (queue === "keep" && m.currentTurn(after.state) === 2 && after.settled[1] !== undefined) sawQueuedStart = true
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
  if (queue === "keep") assert.ok(sawQueuedStart, "some path starts a queued turn")
  if (setup.steering?.asking === "hold") {
    for (const fate of ["delivered", "adopted", "forgotten", "not taken"] as const) assert.ok(fates.has(fate), `some steer is ${fate}`)
  }
  if (setup.steering?.idle === "start-turn") assert.ok(fates.has("adopted"), "some steer starts a turn of its own")
}

for (const queue of ["refuse", "keep", "cancel-all"] as const) {
  test(`every reachable session state keeps the turn rules (queue ${queue})`, () => {
    explore(real, { queue })
  })
}

test("every reachable state keeps the turn and steering rules (claude-agent-acp)", () => {
  explore(real, { queue: "cancel-all", steering: CLAUDE_STEERING })
})

test("every reachable state keeps the turn and steering rules (codex-acp)", () => {
  explore(real, { queue: "keep", steering: CODEX_STEERING })
})

const compiled = fileURLToPath(new URL("../src/engine/session.js", import.meta.url))

const CONTROLS: Array<{ name: string; from: string; to: string; queue: QueuePolicy; steering?: SteeringPolicy; rule: RegExp }> = [
  {
    name: "an answered review drops the steers it held",
    from: "...state.held.map((steer) => ({ kind: \"inject\", turn: event.turn, steer })),",
    to: "",
    queue: "cancel-all",
    steering: CLAUDE_STEERING,
    rule: /steer \d is delivered, held, adopted or forgotten/,
  },
  {
    name: "a cancel while asking drops the steers it held",
    from: "const leaked = adopted(marked, state.held)",
    to: "const leaked = adopted(marked, [])",
    queue: "cancel-all",
    steering: CLAUDE_STEERING,
    rule: /steer \d is delivered, held, adopted or forgotten/,
  },
  {
    name: "a steer is injected into a cancelled turn",
    from: "if (phase.kind !== \"idle\" && !state.cancelled) {",
    to: "if (phase.kind !== \"idle\") {",
    queue: "keep",
    steering: CODEX_STEERING,
    rule: /goes to a turn that may still speak/,
  },
  {
    name: "a steer that starts a turn of its own is not run",
    from: "state: { ...own.state, queued: [...state.queued, turn] },",
    to: "state: { ...own.state },",
    queue: "keep",
    steering: CODEX_STEERING,
    rule: /adopted turn \d runs or waits|must be exactly one of current, queued or settled/,
  },
  {
    name: "a finished turn reports end_turn although it was cancelled",
    from: 'const reason = state.cancelled ? "cancelled" : event.reason',
    to: "const reason = event.reason",
    queue: "refuse",
    rule: /cancelled turn \d/,
  },
  {
    name: "a session that does not queue queues a second prompt anyway",
    from: 'if (queue !== "refuse")',
    to: "if (true)",
    queue: "refuse",
    rule: /a session without queueing never queues/,
  },
  {
    name: "a cancel while asking leaves the ask open",
    from: 'if (phase.kind === "asking") {',
    to: "if (false) {",
    queue: "refuse",
    rule: /a cancelled turn has no open ask/,
  },
  {
    name: "a close drops queued prompts without answering them",
    from: "const refusals = state.queued.map(",
    to: "const refusals = [].map(",
    queue: "keep",
    rule: /must be exactly one of current, queued or settled/,
  },
  {
    name: "a cancel that should cancel queued prompts leaves them queued",
    from: 'const kept = queue === "cancel-all" ? [] : state.queued',
    to: "const kept = state.queued",
    queue: "cancel-all",
    rule: /a cancel that cancels everything leaves only the held steers queued|must be exactly one of current, queued or settled/,
  },
  {
    name: "a cancel that should keep queued prompts cancels them",
    from: 'const dropped = queue === "cancel-all"',
    to: 'const dropped = queue !== "refuse"',
    queue: "keep",
    rule: /a cancel keeps queued turn \d|must be exactly one of current, queued or settled/,
  },
  {
    name: "a cancelled turn may still send updates",
    from: "return currentTurn(state) === turn && !state.cancelled && !state.closed",
    to: "return currentTurn(state) === turn && !state.closed",
    queue: "refuse",
    rule: /a cancelled turn may not emit/,
  },
  {
    name: "a cancel of a running turn does not abort its work",
    from: 'return { state: marked, effects: [...dropped, { kind: "abort", turn: phase.turn }] }',
    to: "return { state: marked, effects: [...dropped] }",
    queue: "refuse",
    rule: /marking a turn cancelled aborts its work/,
  },
  {
    name: "a stale answer resumes the turn",
    from: "if (phase.kind !== \"asking\" || phase.turn !== event.turn || phase.ask !== event.ask) {",
    to: "if (phase.kind !== \"asking\" || phase.turn !== event.turn) {",
    queue: "refuse",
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
    assert.throws(() => explore(mutated, { queue: control.queue, ...(control.steering ? { steering: control.steering } : {}) }), {
      name: "AssertionError",
      message: control.rule,
    })
  })
}

test("a cancel while asking withdraws the ask and the turn ends cancelled", () => {
  let state = real.step(real.initialSession, { kind: "prompt" }, "refuse").state
  state = real.step(state, { kind: "ask", turn: 1 }, "refuse").state
  const cancelled = real.step(state, { kind: "cancel" }, "refuse")
  assert.deepEqual(
    cancelled.effects.map((effect) => effect.kind),
    ["withdraw", "resume", "abort"],
  )
  const late = real.step(cancelled.state, { kind: "answer", turn: 1, ask: 1 }, "refuse")
  assert.deepEqual(late.state, cancelled.state)
  const ended = real.step(cancelled.state, { kind: "finish", turn: 1, reason: "end_turn" }, "refuse")
  assert.deepEqual(ended.effects, [
    { kind: "abort", turn: 1 },
    { kind: "settle", turn: 1, outcome: { kind: "stopped", reason: "cancelled" } },
  ])
})

test("a second prompt is refused without queueing and runs after the first with it", () => {
  let refused = real.step(real.initialSession, { kind: "prompt" }, "refuse")
  refused = real.step(refused.state, { kind: "prompt" }, "refuse")
  assert.deepEqual(refused.effects, [
    { kind: "accept", turn: 2 },
    { kind: "settle", turn: 2, outcome: { kind: "refused", error: "busy" } },
  ])
  let queued = real.step(real.initialSession, { kind: "prompt" }, "keep")
  queued = real.step(queued.state, { kind: "prompt" }, "keep")
  const finished = real.step(queued.state, { kind: "finish", turn: 1, reason: "end_turn" }, "keep")
  assert.deepEqual(finished.effects, [
    { kind: "abort", turn: 1 },
    { kind: "settle", turn: 1, outcome: { kind: "stopped", reason: "end_turn" } },
    { kind: "start", turn: 2 },
  ])
})
