export type QueuePolicy = "refuse" | "keep" | "cancel-all"

export type StopReason = "end_turn" | "cancelled" | "refusal" | "max_tokens" | "max_turn_requests"

export type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "running"; readonly turn: number }
  | { readonly kind: "asking"; readonly turn: number; readonly ask: number }
  | { readonly kind: "awaiting-cancel"; readonly turn: number }

export interface SessionState {
  readonly phase: Phase
  readonly nextTurn: number
  readonly nextAsk: number
  readonly queued: readonly number[]
  readonly cancelled: boolean
  readonly closed: boolean
}

export type Outcome =
  | { readonly kind: "stopped"; readonly reason: StopReason }
  | { readonly kind: "failed"; readonly error: string }
  | { readonly kind: "refused"; readonly error: "busy" | "closed" }

export type SessionEvent =
  | { readonly kind: "prompt" }
  | { readonly kind: "ask"; readonly turn: number }
  | { readonly kind: "answer"; readonly turn: number; readonly ask: number }
  | { readonly kind: "await-cancel"; readonly turn: number }
  | { readonly kind: "cancel" }
  | { readonly kind: "finish"; readonly turn: number; readonly reason: StopReason }
  | { readonly kind: "fail"; readonly turn: number; readonly error: string }
  | { readonly kind: "close" }

export type Effect =
  | { readonly kind: "accept"; readonly turn: number }
  | { readonly kind: "start"; readonly turn: number }
  | { readonly kind: "abort"; readonly turn: number }
  | { readonly kind: "settle"; readonly turn: number; readonly outcome: Outcome }
  | { readonly kind: "asked"; readonly turn: number; readonly ask: number }
  | { readonly kind: "resume"; readonly turn: number }
  | { readonly kind: "withdraw"; readonly turn: number; readonly ask: number }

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
}

export function currentTurn(state: SessionState): number | undefined {
  return state.phase.kind === "idle" ? undefined : state.phase.turn
}

export function mayEmit(state: SessionState, turn: number): boolean {
  return currentTurn(state) === turn && !state.cancelled && !state.closed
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

export function step(state: SessionState, event: SessionEvent, queue: QueuePolicy): Transition {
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
        state: { ...state, phase: { kind: "asking", turn: event.turn, ask }, nextAsk: ask + 1 },
        effects: [{ kind: "asked", turn: event.turn, ask }],
      }
    }
    case "answer": {
      if (phase.kind !== "asking" || phase.turn !== event.turn || phase.ask !== event.ask) {
        return { state, effects: [] }
      }
      return {
        state: { ...state, phase: { kind: "running", turn: event.turn } },
        effects: [{ kind: "resume", turn: event.turn }],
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
      const marked = { ...state, cancelled: true, queued: kept }
      if (phase.kind === "awaiting-cancel") {
        const ended = settleCurrent(marked, { kind: "stopped", reason: "cancelled" })
        return { state: ended.state, effects: [...dropped, ...ended.effects] }
      }
      if (phase.kind === "asking") {
        return {
          state: { ...marked, phase: { kind: "running", turn: phase.turn } },
          effects: [
            ...dropped,
            { kind: "withdraw", turn: phase.turn, ask: phase.ask },
            { kind: "resume", turn: phase.turn },
            { kind: "abort", turn: phase.turn },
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
    case "close": {
      if (state.closed) return { state, effects: [] }
      const refusals: Effect[] = state.queued.map((turn) => ({
        kind: "settle",
        turn,
        outcome: { kind: "stopped", reason: "cancelled" },
      }))
      const closed: SessionState = { ...state, closed: true, queued: [] }
      if (phase.kind === "idle") return { state: closed, effects: refusals }
      const withdraw: Effect[] =
        phase.kind === "asking" ? [{ kind: "withdraw", turn: phase.turn, ask: phase.ask }] : []
      const ended = settleCurrent({ ...closed, cancelled: true }, { kind: "stopped", reason: "cancelled" })
      return { state: ended.state, effects: [...withdraw, ...ended.effects, ...refusals] }
    }
  }
}
