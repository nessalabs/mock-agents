import type { Json } from "../engine/jsonrpc.js"
import type { AdversarialFaults, CallPurpose, CredentialKind } from "../model/index.js"

export const CONTROL_ENV = "MOCK_AGENTS_CONTROL"

export const ControlFile = {
  SessionNew: "session-new",
  SessionResume: "session-resume",
  Model: "model",
  ModeElsewhere: "mode-elsewhere",
  NextTurn: "next-turn.json",
  Clock: "clock.jsonl",
  Faults: "faults.json",
  Calls: "calls.jsonl",
  Frames: "frames.jsonl",
  Launches: "launches.jsonl",
} as const

export type ControlFile = (typeof ControlFile)[keyof typeof ControlFile]

export interface ClockWarpLine {
  readonly seq: number
  readonly kind: "monotonic" | "wall"
  readonly byMs: number
}

export interface FaultsFile {
  readonly frames?: { readonly delayMs: readonly [number, number] }
  readonly crash?: boolean
  readonly hang?: boolean
  readonly adversarial?: AdversarialFaults
}

export interface ModelCallLine {
  readonly seq: number
  readonly process: number
  readonly path: string
  readonly credential: CredentialKind
  readonly status: number
  readonly purpose: CallPurpose
  readonly key: string
}

export interface FrameLine {
  readonly seq: number
  readonly direction: "sent" | "received"
  readonly frame: Json
}

export interface LaunchLine {
  readonly process: number
  readonly arguments: readonly string[]
  readonly environment: readonly string[]
  readonly provider: string | null
}
