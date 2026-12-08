export type Refresh = "none" | "each" | "first-in-round"

export interface StatusRule {
  readonly perRound: number
  readonly rounds: number
  readonly refresh: Refresh
}

export interface RetryPolicy {
  readonly rules: Readonly<Record<number, StatusRule>>
  readonly serverErrors: StatusRule | null
  readonly retryDelayMs: (retry: number) => number
  readonly roundDelayMs: (round: number) => number
}

export type CallOutcome =
  | { readonly kind: "answered"; readonly status: number; readonly cut: boolean }
  | { readonly kind: "cancelled" }

export type CallEffect =
  | { readonly kind: "need"; readonly ticket: number; readonly after: number | null }
  | { readonly kind: "send"; readonly credential: number | null; readonly attempt: number }
  | { readonly kind: "wait"; readonly ms: number }
  | { readonly kind: "finish"; readonly outcome: CallOutcome }

export type CallEvent =
  | { readonly kind: "credential"; readonly ticket: number; readonly version: number | null }
  | { readonly kind: "answer"; readonly status: number; readonly cut?: boolean }
  | { readonly kind: "waited" }
  | { readonly kind: "cancel" }

export type CallPhase = "credential" | "sending" | "waiting" | "done"

export interface CallState {
  readonly phase: CallPhase
  readonly round: number
  readonly inner: number
  readonly retries: number
  readonly refreshedThisRound: boolean
  readonly refreshAfterWait: boolean
  readonly credential: number | null
  readonly seen: number | null
  readonly ticket: number
  readonly sends: number
  readonly cancelled: boolean
}

export interface CallTransition {
  readonly state: CallState
  readonly effects: readonly CallEffect[]
}

export const initialCall: CallState = {
  phase: "credential",
  round: 0,
  inner: 0,
  retries: 0,
  refreshedThisRound: false,
  refreshAfterWait: false,
  credential: null,
  seen: null,
  ticket: 1,
  sends: 0,
  cancelled: false,
}

export function startCall(): CallTransition {
  return { state: initialCall, effects: [{ kind: "need", ticket: initialCall.ticket, after: null }] }
}

export const CUT = 0

export function ruleFor(policy: RetryPolicy, status: number): StatusRule | null {
  if (Object.hasOwn(policy.rules, status)) return policy.rules[status] ?? null
  return status >= 500 ? policy.serverErrors : null
}

function send(state: CallState): CallTransition {
  const next = { ...state, phase: "sending" as const, sends: state.sends + 1 }
  return { state: next, effects: [{ kind: "send", credential: state.credential, attempt: state.retries }] }
}

function refresh(state: CallState): CallTransition {
  const ticket = state.ticket + 1
  return { state: { ...state, phase: "credential", ticket }, effects: [{ kind: "need", ticket, after: state.seen }] }
}

function finish(state: CallState, outcome: CallOutcome): CallTransition {
  return { state: { ...state, phase: "done" }, effects: [{ kind: "finish", outcome }] }
}

export function stepCall(policy: RetryPolicy, state: CallState, event: CallEvent): CallTransition {
  if (state.phase === "done") return { state, effects: [] }
  if (event.kind === "cancel") return finish({ ...state, cancelled: true }, { kind: "cancelled" })
  if (event.kind === "credential") {
    if (state.phase !== "credential" || event.ticket !== state.ticket) return { state, effects: [] }
    const seen = event.version === null ? state.seen : state.seen === null ? event.version : Math.max(state.seen, event.version)
    return send({ ...state, credential: event.version, seen })
  }
  if (event.kind === "waited") {
    if (state.phase !== "waiting") return { state, effects: [] }
    if (state.refreshAfterWait) return refresh({ ...state, refreshAfterWait: false })
    return send(state)
  }
  if (state.phase !== "sending") return { state, effects: [] }
  const cut = event.cut === true
  if (!cut && event.status >= 200 && event.status <= 299) return finish(state, { kind: "answered", status: event.status, cut })
  const rule = ruleFor(policy, cut ? CUT : event.status)
  const answered: CallOutcome = { kind: "answered", status: event.status, cut }
  if (!rule) return finish(state, answered)
  if (rule.refresh === "first-in-round" && !state.refreshedThisRound) return refresh({ ...state, refreshedThisRound: true })
  if (state.inner + 1 < rule.perRound) {
    const retries = state.retries + 1
    return {
      state: { ...state, phase: "waiting", inner: state.inner + 1, retries, refreshAfterWait: rule.refresh === "each" },
      effects: [{ kind: "wait", ms: policy.retryDelayMs(state.inner) }],
    }
  }
  if (state.round + 1 < rule.rounds) {
    return {
      state: {
        ...state,
        phase: "waiting",
        round: state.round + 1,
        inner: 0,
        retries: state.retries + 1,
        refreshedThisRound: false,
        refreshAfterWait: rule.refresh === "each",
      },
      effects: [{ kind: "wait", ms: policy.roundDelayMs(state.round) }],
    }
  }
  return finish(state, answered)
}

export function maxSends(policy: RetryPolicy): number {
  const rules = [...Object.values(policy.rules), ...(policy.serverErrors ? [policy.serverErrors] : [])]
  const rounds = Math.max(1, ...rules.map((rule) => rule.rounds))
  const perRound = Math.max(1, ...rules.map((rule) => rule.perRound))
  const refresh = rules.some((rule) => rule.refresh === "first-in-round") ? 1 : 0
  return rounds * (perRound + refresh)
}
