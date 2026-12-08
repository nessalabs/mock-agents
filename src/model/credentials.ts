export interface CachedCredential {
  readonly version: number
  readonly at: number
}

export interface Waiter {
  readonly call: number
  readonly after: number | null
}

export interface HelperState {
  readonly cached: CachedCredential | null
  readonly running: { readonly version: number; readonly waiters: readonly Waiter[] } | null
  readonly nextVersion: number
  readonly first: number | null
}

export type HelperEvent =
  | { readonly kind: "need"; readonly call: number; readonly after: number | null; readonly now: number; readonly pinned?: boolean }
  | { readonly kind: "ran"; readonly version: number; readonly ok: boolean; readonly now: number }

export type HelperEffect =
  | { readonly kind: "run"; readonly version: number }
  | { readonly kind: "give"; readonly call: number; readonly version: number | null }

export interface HelperTransition {
  readonly state: HelperState
  readonly effects: readonly HelperEffect[]
}

export const initialHelper: HelperState = { cached: null, running: null, nextVersion: 1, first: null }

function newer(version: number, after: number | null): boolean {
  return after === null || version > after
}

export function stepHelper(ttlMs: number, state: HelperState, event: HelperEvent): HelperTransition {
  if (event.kind === "need") {
    const { cached, running } = state
    const waiter: Waiter = { call: event.call, after: event.after }
    if (event.pinned === true && state.first !== null) return { state, effects: [{ kind: "give", call: event.call, version: state.first }] }
    if (cached && newer(cached.version, event.after) && event.now - cached.at < ttlMs)
      return { state, effects: [{ kind: "give", call: event.call, version: cached.version }] }
    if (running) return { state: { ...state, running: { ...running, waiters: [...running.waiters, waiter] } }, effects: [] }
    const version = state.nextVersion
    return {
      state: { ...state, running: { version, waiters: [waiter] }, nextVersion: version + 1 },
      effects: [{ kind: "run", version }],
    }
  }
  const { running } = state
  if (!running || running.version !== event.version) return { state, effects: [] }
  const cached = event.ok ? { version: event.version, at: event.now } : state.cached
  const given = event.ok ? event.version : null
  return {
    state: { ...state, cached, running: null, first: state.first ?? given },
    effects: running.waiters.map((waiter) => ({ kind: "give" as const, call: waiter.call, version: given })),
  }
}
