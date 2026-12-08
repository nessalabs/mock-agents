export type QueuePolicy = "refuse" | "keep" | "cancel-all"

export type Waits = "person" | "client"

export interface Child {
  readonly id: number
  readonly outlives: boolean
}

/**
 * How an agent answers `_session/steering`, a message sent into a running turn.
 * `idle`: with no turn to join, claude-agent-acp answers promptRequired;
 * codex-acp starts a turn of its own (startedNewTurn) that no prompt owns.
 * `asking`: while a review is open, codex-acp injects at once; claude-agent-acp
 * answers injected but holds the message until the review is answered, and a
 * cancel meanwhile does not drop it: it runs as a turn of its own after the
 * cancelled one.
 */
export interface SteeringPolicy {
  readonly idle: "prompt-required" | "start-turn"
  readonly asking: "inject" | "hold"
}

export type SteerAnswer = "injected" | "promptRequired" | "startedNewTurn" | "closed" | "unsupported"

export type StopReason = "end_turn" | "cancelled" | "refusal" | "max_tokens" | "max_turn_requests"

export type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "running"; readonly turn: number }
  | { readonly kind: "asking"; readonly turn: number; readonly ask: number; readonly waits: Waits }
  | { readonly kind: "awaiting-cancel"; readonly turn: number }

export interface SessionState {
  readonly phase: Phase
  readonly nextTurn: number
  readonly nextAsk: number
  readonly queued: readonly number[]
  readonly cancelled: boolean
  readonly closed: boolean
  readonly nextSteer: number
  readonly held: readonly number[]
  readonly nextChild: number
  readonly children: readonly Child[]
  readonly granted: readonly number[]
  readonly rogue: readonly number[]
}

export type Outcome =
  | { readonly kind: "stopped"; readonly reason: StopReason }
  | { readonly kind: "failed"; readonly error: string }
  | { readonly kind: "refused"; readonly error: "busy" | "closed" }

export type SessionEvent =
  | { readonly kind: "prompt" }
  | { readonly kind: "ask"; readonly turn: number; readonly waits?: Waits }
  | { readonly kind: "answer"; readonly turn: number; readonly ask: number }
  | { readonly kind: "expire"; readonly turn: number; readonly ask: number }
  | { readonly kind: "spawn"; readonly turn: number; readonly outlives: boolean }
  | { readonly kind: "exited"; readonly child: number }
  | { readonly kind: "await-cancel"; readonly turn: number }
  | { readonly kind: "cancel"; readonly continues?: boolean }
  | { readonly kind: "rogue-start"; readonly turn: number }
  | { readonly kind: "rogue-done"; readonly turn: number }
  | { readonly kind: "finish"; readonly turn: number; readonly reason: StopReason }
  | { readonly kind: "fail"; readonly turn: number; readonly error: string }
  | { readonly kind: "close" }
  | { readonly kind: "steer" }

export type Effect =
  | { readonly kind: "accept"; readonly turn: number }
  | { readonly kind: "start"; readonly turn: number }
  | { readonly kind: "abort"; readonly turn: number }
  | { readonly kind: "settle"; readonly turn: number; readonly outcome: Outcome }
  | { readonly kind: "asked"; readonly turn: number; readonly ask: number }
  | { readonly kind: "resume"; readonly turn: number }
  | { readonly kind: "withdraw"; readonly turn: number; readonly ask: number }
  | { readonly kind: "steered"; readonly steer: number; readonly answer: SteerAnswer }
  | { readonly kind: "inject"; readonly turn: number; readonly steer: number }
  | { readonly kind: "adopt"; readonly turn: number; readonly steer: number }
  | { readonly kind: "forget"; readonly steer: number }
  | { readonly kind: "spawned"; readonly turn: number; readonly child: number }
  | { readonly kind: "reap"; readonly child: number }
  | { readonly kind: "leave"; readonly child: number }
  | { readonly kind: "gone"; readonly child: number }
  | { readonly kind: "rogue"; readonly turn: number }
  | { readonly kind: "stop-rogue"; readonly turn: number }

export interface Transition {
  readonly state: SessionState
  readonly effects: readonly Effect[]
}

export const initialSession: SessionState = {
  phase: { kind: "idle" },
  nextTurn: 1,
  nextAsk: 1,
  queued: [],
  cancelled: false,
  closed: false,
  nextSteer: 1,
  held: [],
  nextChild: 1,
  children: [],
  granted: [],
  rogue: [],
}

export function currentTurn(state: SessionState): number | undefined {
  return state.phase.kind === "idle" ? undefined : state.phase.turn
}

export function mayEmit(state: SessionState, turn: number): boolean {
  return currentTurn(state) === turn && !state.cancelled && !state.closed
}

export function mayAct(state: SessionState, turn: number): boolean {
  return mayEmit(state, turn) || (state.rogue.includes(turn) && !state.closed)
}

function settleCurrent(state: SessionState, outcome: Outcome): Transition {
  const turn = currentTurn(state)
  if (turn === undefined) return { state, effects: [] }
  const settled: Effect[] = [
    { kind: "abort", turn },
    { kind: "settle", turn, outcome },
  ]
  const [next, ...rest] = state.queued
  if (next === undefined || state.closed) {
    return {
      state: { ...state, phase: { kind: "idle" }, queued: [], cancelled: false },
      effects: settled,
    }
  }
  return {
    state: { ...state, phase: { kind: "running", turn: next }, queued: rest, cancelled: false },
    effects: [...settled, { kind: "start", turn: next }],
  }
}

function adopted(state: SessionState, steers: readonly number[]): { state: SessionState; effects: Effect[]; turns: number[] } {
  const turns = steers.map((_, index) => state.nextTurn + index)
  return {
    state: { ...state, nextTurn: state.nextTurn + steers.length },
    effects: steers.map((steer, index) => ({ kind: "adopt", turn: state.nextTurn + index, steer })),
    turns,
  }
}

function steer(state: SessionState, queue: QueuePolicy, steering: SteeringPolicy | undefined): Transition {
  const id = state.nextSteer
  const numbered = { ...state, nextSteer: id + 1 }
  const answer = (value: SteerAnswer): Effect => ({ kind: "steered", steer: id, answer: value })
  if (!steering) return { state: numbered, effects: [answer("unsupported")] }
  if (state.closed) return { state: numbered, effects: [answer("closed")] }
  const phase = state.phase
  if (phase.kind !== "idle" && !state.cancelled) {
    if (phase.kind === "asking" && phase.waits === "person" && steering.asking === "hold") {
      return { state: { ...numbered, held: [...state.held, id] }, effects: [answer("injected")] }
    }
    return { state: numbered, effects: [answer("injected"), { kind: "inject", turn: phase.turn, steer: id }] }
  }
  if (steering.idle === "prompt-required" || (phase.kind !== "idle" && queue === "refuse")) {
    return { state: numbered, effects: [answer("promptRequired")] }
  }
  const own = adopted(numbered, [id])
  const turn = own.turns[0] as number
  if (phase.kind === "idle") {
    return {
      state: { ...own.state, phase: { kind: "running", turn } },
      effects: [answer("startedNewTurn"), ...own.effects, { kind: "start", turn }],
    }
  }
  return {
    state: { ...own.state, queued: [...state.queued, turn] },
    effects: [answer("startedNewTurn"), ...own.effects],
  }
}

export function step(
  state: SessionState,
  event: SessionEvent,
  queue: QueuePolicy,
  steering?: SteeringPolicy,
): Transition {
  const phase = state.phase
  switch (event.kind) {
    case "prompt": {
      const turn = state.nextTurn
      const numbered = { ...state, nextTurn: turn + 1 }
      const accepted: Effect = { kind: "accept", turn }
      if (state.closed) {
        return {
          state: numbered,
          effects: [accepted, { kind: "settle", turn, outcome: { kind: "refused", error: "closed" } }],
        }
      }
      if (phase.kind === "idle") {
        return {
          state: { ...numbered, phase: { kind: "running", turn } },
          effects: [accepted, { kind: "start", turn }],
        }
      }
      if (queue !== "refuse") {
        return { state: { ...numbered, queued: [...state.queued, turn] }, effects: [accepted] }
      }
      return {
        state: numbered,
        effects: [accepted, { kind: "settle", turn, outcome: { kind: "refused", error: "busy" } }],
      }
    }
    case "ask": {
      if (phase.kind !== "running" || phase.turn !== event.turn || state.cancelled) {
        return { state, effects: [] }
      }
      const ask = state.nextAsk
      return {
        state: { ...state, phase: { kind: "asking", turn: event.turn, ask, waits: event.waits ?? "person" }, nextAsk: ask + 1 },
        effects: [{ kind: "asked", turn: event.turn, ask }],
      }
    }
    case "answer":
    case "expire": {
      if (phase.kind !== "asking" || phase.turn !== event.turn || phase.ask !== event.ask) {
        return { state, effects: [] }
      }
      const withdrawn: Effect[] = event.kind === "expire" ? [{ kind: "withdraw", turn: event.turn, ask: event.ask }] : []
      return {
        state: { ...state, phase: { kind: "running", turn: event.turn }, held: [] },
        effects: [
          ...withdrawn,
          { kind: "resume", turn: event.turn },
          ...state.held.map((steer): Effect => ({ kind: "inject", turn: event.turn, steer })),
        ],
      }
    }
    case "spawn": {
      if (!mayEmit(state, event.turn)) return { state, effects: [] }
      const child = state.nextChild
      return {
        state: { ...state, nextChild: child + 1, children: [...state.children, { id: child, outlives: event.outlives }] },
        effects: [{ kind: "spawned", turn: event.turn, child }],
      }
    }
    case "exited": {
      if (!state.children.some((child) => child.id === event.child)) return { state, effects: [] }
      return {
        state: { ...state, children: state.children.filter((child) => child.id !== event.child) },
        effects: [{ kind: "gone", child: event.child }],
      }
    }
    case "await-cancel": {
      if (phase.kind !== "running" || phase.turn !== event.turn) return { state, effects: [] }
      if (state.cancelled) return settleCurrent(state, { kind: "stopped", reason: "cancelled" })
      return { state: { ...state, phase: { kind: "awaiting-cancel", turn: event.turn } }, effects: [] }
    }
    case "cancel": {
      if (phase.kind === "idle") return { state, effects: [] }
      const dropped: Effect[] =
        queue === "cancel-all"
          ? state.queued.map((turn) => ({ kind: "settle", turn, outcome: { kind: "stopped", reason: "cancelled" } }))
          : []
      const kept = queue === "cancel-all" ? [] : state.queued
      if (state.cancelled) return { state: { ...state, queued: kept }, effects: dropped }
      const marked = { ...state, cancelled: true, queued: kept, granted: event.continues ? [...state.granted, phase.turn] : state.granted }
      if (phase.kind === "awaiting-cancel") {
        const ended = settleCurrent(marked, { kind: "stopped", reason: "cancelled" })
        return { state: ended.state, effects: [...dropped, ...ended.effects] }
      }
      if (phase.kind === "asking") {
        const leaked = adopted(marked, state.held)
        return {
          state: {
            ...leaked.state,
            phase: { kind: "running", turn: phase.turn },
            queued: [...kept, ...leaked.turns],
            held: [],
          },
          effects: [
            ...dropped,
            { kind: "withdraw", turn: phase.turn, ask: phase.ask },
            { kind: "resume", turn: phase.turn },
            { kind: "abort", turn: phase.turn },
            ...leaked.effects,
          ],
        }
      }
      return { state: marked, effects: [...dropped, { kind: "abort", turn: phase.turn }] }
    }
    case "finish": {
      if (phase.kind !== "running" || phase.turn !== event.turn) return { state, effects: [] }
      const reason = state.cancelled ? "cancelled" : event.reason
      return settleCurrent(state, { kind: "stopped", reason })
    }
    case "fail": {
      if (phase.kind !== "running" || phase.turn !== event.turn) return { state, effects: [] }
      if (state.cancelled) return settleCurrent(state, { kind: "stopped", reason: "cancelled" })
      return settleCurrent(state, { kind: "failed", error: event.error })
    }
    case "rogue-start": {
      if (!state.granted.includes(event.turn) || currentTurn(state) === event.turn || state.queued.includes(event.turn)) return { state, effects: [] }
      return {
        state: { ...state, granted: state.granted.filter((turn) => turn !== event.turn), rogue: [...state.rogue, event.turn] },
        effects: [{ kind: "rogue", turn: event.turn }],
      }
    }
    case "rogue-done": {
      if (!state.granted.includes(event.turn) && !state.rogue.includes(event.turn)) return { state, effects: [] }
      return {
        state: { ...state, granted: state.granted.filter((turn) => turn !== event.turn), rogue: state.rogue.filter((turn) => turn !== event.turn) },
        effects: [],
      }
    }
    case "close": {
      if (state.closed) return { state, effects: [] }
      const refusals: Effect[] = state.queued.map((turn) => ({
        kind: "settle",
        turn,
        outcome: { kind: "stopped", reason: "cancelled" },
      }))
      const forgotten: Effect[] = state.held.map((steer) => ({ kind: "forget", steer }))
      const reaped: Effect[] = state.children.map((child): Effect =>
        child.outlives ? { kind: "leave", child: child.id } : { kind: "reap", child: child.id },
      )
      const stopped: Effect[] = state.rogue.map((turn) => ({ kind: "stop-rogue", turn }))
      const closed: SessionState = { ...state, closed: true, queued: [], held: [], children: [], granted: [], rogue: [] }
      if (phase.kind === "idle") return { state: closed, effects: [...stopped, ...reaped, ...refusals] }
      const withdraw: Effect[] =
        phase.kind === "asking" ? [{ kind: "withdraw", turn: phase.turn, ask: phase.ask }] : []
      const ended = settleCurrent({ ...closed, cancelled: true }, { kind: "stopped", reason: "cancelled" })
      return { state: ended.state, effects: [...withdraw, ...forgotten, ...stopped, ...reaped, ...ended.effects, ...refusals] }
    }
    case "steer":
      return steer(state, queue, steering)
  }
}
