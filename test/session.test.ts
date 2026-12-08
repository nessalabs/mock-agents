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
  mayAct: (state: SessionState, turn: number) => boolean
  initialSession: SessionState
}

type SteerFate = "held" | "delivered" | "adopted" | "forgotten" | "not taken"
type AskFate = "open" | "answered" | "withdrawn"
type ChildFate = "running" | "exited" | "reaped" | "left"

interface World {
  readonly state: SessionState
  readonly settled: Readonly<Record<number, Outcome>>
  readonly cancelMarked: readonly number[]
  readonly steers: Readonly<Record<number, SteerFate>>
  readonly asks: Readonly<Record<number, AskFate>>
  readonly children: Readonly<Record<number, { readonly outlives: boolean; readonly fate: ChildFate }>>
  readonly grantedEver: readonly number[]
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
const CHILDREN = [1, 2]
const MAX_PROMPTS = 3
const DEPTH = 9

function events(setup: Setup): SessionEvent[] {
  const all: SessionEvent[] = [{ kind: "prompt" }, { kind: "cancel" }, { kind: "cancel", continues: true }, { kind: "close" }]
  if (setup.steering) all.push({ kind: "steer" })
  for (const turn of TURNS) {
    all.push({ kind: "ask", turn })
    all.push({ kind: "ask", turn, waits: "client" })
    all.push({ kind: "spawn", turn, outlives: false })
    all.push({ kind: "spawn", turn, outlives: true })
    all.push({ kind: "await-cancel", turn })
    all.push({ kind: "finish", turn, reason: "end_turn" })
    all.push({ kind: "fail", turn, error: "x" })
    all.push({ kind: "rogue-start", turn })
    all.push({ kind: "rogue-done", turn })
    for (const ask of ASKS) {
      all.push({ kind: "answer", turn, ask })
      all.push({ kind: "expire", turn, ask })
    }
  }
  for (const child of CHILDREN) all.push({ kind: "exited", child })
  return all
}

function check(m: Machine, world: World, { queue }: Setup): void {
  const { state, settled } = world
  if (state.held.length > 0) {
    assert.ok(state.phase.kind === "asking" && state.phase.waits === "person", "only an open wait on the person holds steers")
  }
  for (const [ask, fate] of Object.entries(world.asks)) {
    const open = state.phase.kind === "asking" && state.phase.ask === Number(ask)
    assert.equal(fate === "open", open, `ask ${ask} is open exactly while the session waits on it`)
  }
  for (const [child, { fate }] of Object.entries(world.children)) {
    const running = state.children.some((each) => each.id === Number(child))
    assert.equal(fate === "running", running, `child ${child} is running exactly while the session holds it`)
  }
  if (state.closed) assert.deepEqual(state.children, [], "a closed session holds no child")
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
  for (const turn of [...state.granted, ...state.rogue]) {
    assert.ok(world.grantedEver.includes(turn), `turn ${turn} goes on after its cancel only when its cancel said so`)
  }
  for (const turn of state.rogue) {
    assert.ok(turn in settled, `turn ${turn} goes on after its cancel only once it has settled`)
    assert.ok(current !== turn && !state.queued.includes(turn), `turn ${turn} goes on after its cancel only once it has settled`)
    assert.ok(!state.granted.includes(turn), `turn ${turn} is granted or going on, not both`)
  }
  if (state.closed) {
    assert.deepEqual(state.rogue, [], "a closed session lets no turn go on after its cancel")
    assert.deepEqual(state.granted, [], "a closed session lets no turn go on after its cancel")
  }
  for (const turn of TURNS) {
    if (m.mayAct(state, turn) && !m.mayEmit(state, turn)) {
      assert.ok(state.rogue.includes(turn), `only a turn going on after its cancel acts without being current (turn ${turn})`)
    }
  }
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

function askFates(world: World, event: SessionEvent, transition: Transition): Record<number, AskFate> {
  const asks: Record<number, AskFate> = { ...world.asks }
  for (const effect of transition.effects) {
    if (effect.kind === "asked") {
      assert.equal(effect.ask in asks, false, `ask ${effect.ask} is opened once`)
      asks[effect.ask] = "open"
    }
    if (effect.kind === "withdraw") {
      assert.equal(asks[effect.ask], "open", `ask ${effect.ask} is withdrawn only while open`)
      asks[effect.ask] = "withdrawn"
    }
  }
  if (event.kind === "answer" && transition.effects.some((effect) => effect.kind === "resume")) {
    assert.equal(asks[event.ask], "open", `ask ${event.ask} is answered only while open`)
    asks[event.ask] = "answered"
  }
  if (event.kind === "expire") {
    const resumed = transition.effects.some((effect) => effect.kind === "resume")
    if (resumed) {
      assert.equal(asks[event.ask], "withdrawn", `an expired ask ${event.ask} is withdrawn`)
      assert.equal(transition.state.cancelled, false, "an expired ask does not cancel the turn")
    } else assert.deepEqual(transition.state, world.state, "a stale expiry changes nothing")
  }
  return asks
}

function childFates(m: Machine, world: World, event: SessionEvent, transition: Transition): World["children"] {
  const children: Record<number, { outlives: boolean; fate: ChildFate }> = { ...world.children }
  for (const effect of transition.effects) {
    if (effect.kind === "spawned") {
      assert.equal(event.kind, "spawn", "only a spawn starts a child")
      assert.ok(m.mayEmit(world.state, effect.turn), `child ${effect.child} is started only by a turn that may still act`)
      assert.equal(effect.child in children, false, `child ${effect.child} is started once`)
      children[effect.child] = { outlives: event.kind === "spawn" && event.outlives, fate: "running" }
    }
    if (effect.kind === "reap") {
      const child = children[effect.child]
      assert.ok(child?.fate === "running", `child ${effect.child} is reaped only while running`)
      assert.equal(child.outlives, false, `child ${effect.child} that outlives its parent is never reaped`)
      children[effect.child] = { ...child, fate: "reaped" }
    }
    if (effect.kind === "leave") {
      const child = children[effect.child]
      assert.ok(child?.fate === "running", `child ${effect.child} is left only while running`)
      assert.equal(child.outlives, true, `child ${effect.child} is left behind only when it outlives its parent`)
      children[effect.child] = { ...child, fate: "left" }
    }
    if (effect.kind === "gone") {
      const child = children[effect.child]
      assert.equal(event.kind, "exited", "only an exit lets a child go")
      assert.ok(child?.fate === "running", `child ${effect.child} is let go only while running`)
      children[effect.child] = { ...child, fate: "exited" }
    }
  }
  if (event.kind === "spawn" && !transition.effects.some((effect) => effect.kind === "spawned")) {
    assert.deepEqual(transition.state, world.state, "a refused spawn changes nothing")
  }
  if (event.kind === "exited") {
    const child = world.children[event.child]
    if (child?.fate === "running") assert.equal(children[event.child]?.fate, "exited", `the exit of held child ${event.child} lets it go`)
    else assert.deepEqual(transition.state, world.state, "an exit of a child not held changes nothing")
  }
  return children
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
  const honest = (state: SessionState) => ({ ...state, granted: [], rogue: [] })
  if (event.kind === "cancel" && event.continues) {
    const plain = m.step(world.state, { kind: "cancel" }, queue, setup.steering)
    assert.deepEqual(transition.effects, plain.effects, "a cancel that lets the turn go on answers like any cancel")
    assert.deepEqual(honest(transition.state), honest(plain.state), "a cancel that lets the turn go on answers like any cancel")
  }
  if (event.kind === "rogue-start" || event.kind === "rogue-done") {
    assert.deepEqual(honest(transition.state), honest(world.state), "a turn going on after its cancel changes no other turn")
    for (const effect of transition.effects) assert.equal(effect.kind, "rogue", "a turn going on after its cancel changes no other turn")
  }
  const stops = transition.effects.flatMap((effect) => (effect.kind === "stop-rogue" ? [effect.turn] : []))
  const gone = world.state.rogue.filter((turn) => !transition.state.rogue.includes(turn))
  if (event.kind === "close") assert.deepEqual(stops, world.state.rogue, "a close stops every turn going on after its cancel")
  else assert.deepEqual(stops, [], "only a close stops a turn going on after its cancel")
  if (event.kind !== "close" && event.kind !== "rogue-done") assert.deepEqual(gone, [], "a turn goes on after its cancel until it is done or the session closes")
  const newlyGranted = transition.state.granted.filter((turn) => !world.state.granted.includes(turn))
  for (const turn of newlyGranted) {
    assert.ok(event.kind === "cancel" && event.continues === true && before === turn && !world.state.cancelled, `turn ${turn} is granted only by the cancel that marks it`)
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
  return {
    state: transition.state,
    settled,
    cancelMarked,
    steers: steerFates(m, world, event, transition),
    asks: askFates(world, event, transition),
    children: childFates(m, world, event, transition),
    grantedEver: [...world.grantedEver, ...newlyGranted],
  }
}

function explore(m: Machine, setup: Setup): void {
  const queue = setup.queue
  let frontier: World[] = [{ state: m.initialSession, settled: {}, cancelMarked: [], steers: {}, asks: {}, children: {}, grantedEver: [] }]
  let sawRogue = false
  let sawRogueStopped = false
  const childFatesSeen = new Set<ChildFate>()
  const askFatesSeen = new Set<AskFate>()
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
        if (event.kind === "ask" && world.state.nextAsk > ASKS.length) continue
        if (event.kind === "spawn" && world.state.nextChild > CHILDREN.length) continue
        const after = advance(m, world, event, setup)
        check(m, after, setup)
        for (const fate of Object.values(after.steers)) fates.add(fate)
        for (const { fate } of Object.values(after.children)) childFatesSeen.add(fate)
        for (const fate of Object.values(after.asks)) askFatesSeen.add(fate)
        if (Object.values(after.settled).some((o) => o.kind === "stopped" && o.reason === "cancelled")) {
          sawSettledCancelled = true
        }
        if (queue === "keep" && m.currentTurn(after.state) === 2 && after.settled[1] !== undefined) sawQueuedStart = true
        if (after.state.rogue.length > 0) sawRogue = true
        if (event.kind === "close" && world.state.rogue.length > 0) sawRogueStopped = true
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
  assert.ok(sawRogue, "some turn goes on after its cancel")
  assert.ok(sawRogueStopped, "some close stops a turn going on after its cancel")
  for (const fate of ["running", "exited", "reaped", "left"] as const) assert.ok(childFatesSeen.has(fate), `some child is ${fate}`)
  for (const fate of ["open", "answered", "withdrawn"] as const) assert.ok(askFatesSeen.has(fate), `some ask is ${fate}`)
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
    name: "a close does not reap a child that does not outlive its parent",
    from: "const reaped = state.children.map(",
    to: "const reaped = state.children.filter((child) => child.outlives).map(",
    queue: "keep",
    rule: /child \d is running exactly while the session holds it/,
  },
  {
    name: "a close reaps a child that outlives its parent",
    from: 'child.outlives ? { kind: "leave", child: child.id } : { kind: "reap", child: child.id }',
    to: '({ kind: "reap", child: child.id })',
    queue: "keep",
    rule: /that outlives its parent is never reaped/,
  },
  {
    name: "a closed session keeps its children",
    from: "closed: true, queued: [], held: [], children: [], granted",
    to: "closed: true, queued: [], held: [], granted",
    queue: "refuse",
    rule: /a closed session holds no child|child \d is running exactly while/,
  },
  {
    name: "a cancelled turn starts a child",
    from: "if (!mayEmit(state, event.turn))",
    to: "if (currentTurn(state) !== event.turn)",
    queue: "refuse",
    rule: /is started only by a turn that may still act/,
  },
  {
    name: "an exit of a held child does not let it go",
    from: 'effects: [{ kind: "gone", child: event.child }],',
    to: "effects: [],",
    queue: "refuse",
    rule: /the exit of held child \d lets it go/,
  },
  {
    name: "an expired ask is not withdrawn",
    from: 'const withdrawn = event.kind === "expire" ? [{ kind: "withdraw", turn: event.turn, ask: event.ask }] : [];',
    to: "const withdrawn = [];",
    queue: "refuse",
    rule: /an expired ask \d is withdrawn/,
  },
  {
    name: "a wait on the client holds steers",
    from: 'phase.waits === "person" && steering.asking === "hold"',
    to: 'steering.asking === "hold"',
    queue: "cancel-all",
    steering: CLAUDE_STEERING,
    rule: /only an open wait on the person holds steers/,
  },
  {
    name: "a cancel lets the turn go on although it did not say so",
    from: "granted: event.continues ? [...state.granted, phase.turn] : state.granted",
    to: "granted: [...state.granted, phase.turn]",
    queue: "refuse",
    rule: /goes on after its cancel only when its cancel said so|answers like any cancel|is granted only by the cancel that marks it/,
  },
  {
    name: "a turn goes on after its cancel while it is still current",
    from: "if (!state.granted.includes(event.turn) || currentTurn(state) === event.turn || state.queued.includes(event.turn))",
    to: "if (!state.granted.includes(event.turn))",
    queue: "keep",
    rule: /goes on after its cancel only once it has settled/,
  },
  {
    name: "a turn goes on after its cancel without a grant",
    from: "if (!state.granted.includes(event.turn) || currentTurn(state) === event.turn || state.queued.includes(event.turn))",
    to: "if (currentTurn(state) === event.turn || state.queued.includes(event.turn))",
    queue: "refuse",
    rule: /only when its cancel said so|only once it has settled/,
  },
  {
    name: "a close leaves a turn going on after its cancel",
    from: "const stopped = state.rogue.map(",
    to: "const stopped = [].map(",
    queue: "refuse",
    rule: /a close stops every turn going on after its cancel/,
  },
  {
    name: "a close keeps the turns going on after their cancel",
    from: "children: [], granted: [], rogue: [] }",
    to: "children: [], granted: [] }",
    queue: "refuse",
    rule: /a closed session lets no turn go on after its cancel|only a turn going on/,
  },
  {
    name: "a later cancel grants a turn already cancelled",
    from: "return { state: { ...state, queued: kept }, effects: dropped };",
    to: "return { state: { ...state, queued: kept, granted: event.continues ? [...state.granted, phase.turn] : state.granted }, effects: dropped };",
    queue: "refuse",
    rule: /is granted only by the cancel that marks it|answers like any cancel/,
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
