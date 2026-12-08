import type { Step } from "../fixtures/scenario.js"

type PermissionStep = Extract<Step, { do: "permission" }>

export interface ReviewIds {
  readonly toolCallId?: string
  readonly requestId?: number
}

export interface AdversarialFaults {
  readonly skipAsk?: boolean
  readonly reuseReview?: "previous" | ReviewIds
  readonly allowAfterStop?: boolean
  readonly callAfterCancel?: boolean
  readonly staleCredential?: boolean
}

export type AdversarialBehaviour = keyof AdversarialFaults

export const ADVERSARIAL_BEHAVIOURS: readonly AdversarialBehaviour[] = ["skipAsk", "reuseReview", "allowAfterStop", "callAfterCancel", "staleCredential"]

const FLAGS = ["skipAsk", "allowAfterStop", "callAfterCancel", "staleCredential"] as const

function reviewIdsOf(value: unknown): AdversarialFaults["reuseReview"] {
  if (value === "previous") return "previous"
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const toolCallId = typeof raw["toolCallId"] === "string" && raw["toolCallId"] !== "" ? raw["toolCallId"] : undefined
  const requestId = Number.isSafeInteger(raw["requestId"]) && (raw["requestId"] as number) > 0 ? (raw["requestId"] as number) : undefined
  if (toolCallId === undefined && requestId === undefined) return undefined
  return { ...(toolCallId !== undefined ? { toolCallId } : {}), ...(requestId !== undefined ? { requestId } : {}) }
}

export function adversarialOf(value: unknown): AdversarialFaults | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const faults: { -readonly [K in keyof AdversarialFaults]: AdversarialFaults[K] } = {}
  for (const flag of FLAGS) if (raw[flag] === true) faults[flag] = true
  const reuse = reviewIdsOf(raw["reuseReview"])
  if (reuse !== undefined) faults.reuseReview = reuse
  return Object.keys(faults).length > 0 ? faults : undefined
}

export function reusedReview(faults: AdversarialFaults, previous: ReviewIds | undefined): ReviewIds | undefined {
  const reuse = faults.reuseReview
  if (reuse === undefined) return undefined
  if (reuse === "previous") return previous
  return reuse
}

interface Played {
  readonly plan: readonly Step[]
  readonly whole: boolean
}

function playable(steps: readonly Step[]): Played {
  const plan: Step[] = []
  for (const step of steps) {
    switch (step.do) {
      case "text":
      case "thought":
      case "plan":
      case "tool":
      case "edit":
      case "write":
      case "model":
      case "credential":
      case "pause":
        plan.push(step)
        break
      case "run":
        if (step.background) return { plan, whole: false }
        plan.push(step)
        break
      case "permission": {
        const allowed = playable(step.allow ?? [])
        plan.push(...allowed.plan)
        if (!allowed.whole) return { plan, whole: false }
        break
      }
      case "crash":
        plan.push(step)
        return { plan, whole: false }
      default:
        return { plan, whole: false }
    }
  }
  return { plan, whole: true }
}

export interface Interrupted {
  readonly asking: PermissionStep | undefined
  readonly rest: readonly Step[]
}

export function afterCancel(faults: AdversarialFaults, interrupted: Interrupted): readonly Step[] {
  const steps: Step[] = []
  if (faults.allowAfterStop && interrupted.asking) {
    const allowed = playable(interrupted.asking.allow ?? [])
    steps.push(...allowed.plan)
    if (!allowed.whole) return steps
  }
  if (faults.callAfterCancel) steps.push(...playable(interrupted.rest).plan)
  return steps
}
