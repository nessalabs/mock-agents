import { readFileSync } from "node:fs"
import type { Json, JsonObject } from "../engine/jsonrpc.js"

export type ToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "other"

export interface McpCall {
  readonly server: string
  readonly tool: string
  readonly arguments?: JsonObject
}

export type Step =
  | { readonly do: "text"; readonly chunks: readonly string[]; readonly delayMs?: number }
  | { readonly do: "thought"; readonly chunks: readonly string[] }
  | { readonly do: "plan"; readonly entries: readonly JsonObject[] }
  | {
      readonly do: "tool"
      readonly title: string
      readonly kind?: ToolKind
      readonly status?: "completed" | "failed"
      readonly output?: string
      readonly locations?: readonly string[]
      readonly requireApproval?: boolean
      readonly call?: McpCall
      readonly save?: string
    }
  | {
      readonly do: "permission"
      readonly title: string
      readonly kind?: ToolKind
      readonly allow?: readonly Step[]
      readonly deny?: readonly Step[]
      readonly cancelled?: readonly Step[]
    }
  | { readonly do: "edit"; readonly path: string; readonly newText: string; readonly oldText?: string | null }
  | { readonly do: "run"; readonly script: string; readonly save?: string; readonly title?: string }
  | { readonly do: "pause"; readonly ms: number }
  | { readonly do: "wait-cancel" }
  | { readonly do: "fail"; readonly message?: string; readonly rpc?: { code: number; data?: Json } }
  | { readonly do: "usage-limit" }
  | { readonly do: "auth-required" }
  | { readonly do: "sign-in-expired" }
  | { readonly do: "end"; readonly usage?: JsonObject; readonly stopReason?: "end_turn" | "max_tokens" | "refusal" }
  | { readonly do: "crash"; readonly code?: number }
  | { readonly do: "hang" }

export interface Turn {
  readonly when?: string
  readonly steps: readonly Step[]
}

export interface Scenario {
  readonly turns: readonly Turn[]
}

export const DEFAULT_SCENARIO: Scenario = {
  turns: [{ steps: [{ do: "text", chunks: ["Mock reply."] }, { do: "end" }] }],
}

const STEP_FIELDS: Record<Step["do"], { required: string[]; optional: string[] }> = {
  text: { required: ["chunks"], optional: ["delayMs"] },
  thought: { required: ["chunks"], optional: [] },
  plan: { required: ["entries"], optional: [] },
  tool: { required: ["title"], optional: ["kind", "status", "output", "locations", "call", "save"] },
  permission: { required: ["title"], optional: ["kind", "allow", "deny", "cancelled"] },
  edit: { required: ["path", "newText"], optional: ["oldText"] },
  run: { required: ["script"], optional: ["save", "title"] },
  pause: { required: ["ms"], optional: [] },
  "wait-cancel": { required: [], optional: [] },
  fail: { required: [], optional: ["message"] },
  "usage-limit": { required: [], optional: [] },
  "auth-required": { required: [], optional: [] },
  "sign-in-expired": { required: [], optional: [] },
  end: { required: [], optional: ["usage", "stopReason"] },
  crash: { required: [], optional: ["code"] },
  hang: { required: [], optional: [] },
}

type Check = (value: unknown) => boolean
const isString: Check = (value) => typeof value === "string"
const isNumber: Check = (value) => typeof value === "number" && Number.isFinite(value)
const isObject: Check = (value) => typeof value === "object" && value !== null && !Array.isArray(value)
const isStrings: Check = (value) => Array.isArray(value) && value.every(isString)
const isList: Check = (value) => Array.isArray(value)
const oneOf =
  (...allowed: string[]): Check =>
  (value) =>
    typeof value === "string" && allowed.includes(value)

const FIELD_TYPES: Record<string, Check> = {
  chunks: isStrings,
  delayMs: isNumber,
  entries: (value) => Array.isArray(value) && value.every(isObject),
  title: isString,
  kind: oneOf("read", "edit", "delete", "move", "search", "execute", "think", "fetch", "other"),
  status: oneOf("completed", "failed"),
  output: isString,
  locations: isStrings,
  call: (value) =>
    isObject(value) &&
    isString((value as Record<string, unknown>)["server"]) &&
    isString((value as Record<string, unknown>)["tool"]) &&
    ((value as Record<string, unknown>)["arguments"] === undefined || isObject((value as Record<string, unknown>)["arguments"])),
  save: isString,
  allow: isList,
  deny: isList,
  cancelled: isList,
  path: isString,
  newText: isString,
  oldText: (value) => value === null || isString(value),
  script: isString,
  ms: isNumber,
  message: isString,
  usage: isObject,
  stopReason: oneOf("end_turn", "max_tokens", "refusal"),
  code: isNumber,
}

const BRANCH_STEPS = new Set(["text", "thought", "tool", "edit", "run", "fail", "end", "pause"])

function checkSteps(steps: unknown, where: string, branch: boolean): void {
  if (!Array.isArray(steps)) throw new Error(`${where}: steps must be a list`)
  steps.forEach((raw, index) => {
    const at = `${where}[${index}]`
    if (typeof raw !== "object" || raw === null) throw new Error(`${at}: a step must be an object`)
    const step = raw as Record<string, unknown>
    const kind = step["do"]
    if (typeof kind !== "string" || !(kind in STEP_FIELDS)) {
      throw new Error(`${at}: unknown step "${String(kind)}"; known: ${Object.keys(STEP_FIELDS).join(", ")}`)
    }
    if (branch && !BRANCH_STEPS.has(kind)) {
      throw new Error(`${at}: a permission branch cannot hold a "${kind}" step`)
    }
    const fields = STEP_FIELDS[kind as Step["do"]]
    for (const name of fields.required) {
      if (!(name in step)) throw new Error(`${at}: "${kind}" needs "${name}"`)
    }
    for (const name of Object.keys(step)) {
      if (name !== "do" && !fields.required.includes(name) && !fields.optional.includes(name)) {
        throw new Error(`${at}: "${kind}" has no field "${name}"`)
      }
      const check = FIELD_TYPES[name]
      if (name !== "do" && check && !check(step[name])) {
        throw new Error(`${at}: "${name}" has the wrong type`)
      }
    }
    if (kind === "permission") {
      for (const answer of ["allow", "deny", "cancelled"]) {
        if (answer in step) checkSteps(step[answer], `${at}.${answer}`, true)
      }
    }
  })
}

export function parseScenario(value: Json): Scenario {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("a scenario is an object with a turns list")
  }
  const turns = value["turns"]
  if (!Array.isArray(turns) || turns.length === 0) throw new Error("a scenario needs at least one turn")
  const seen = new Set<string>()
  let fallback = false
  turns.forEach((raw, index) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error(`turns[${index}]: a turn must be an object`)
    }
    const when = raw["when"]
    if (when === undefined) {
      if (fallback) throw new Error(`turns[${index}]: a second turn without "when"`)
      fallback = true
    } else if (typeof when !== "string" || when === "") {
      throw new Error(`turns[${index}]: "when" must be a non-empty string`)
    } else if (seen.has(when)) {
      throw new Error(`turns[${index}]: two turns answer "${when}"`)
    } else {
      seen.add(when)
    }
    checkSteps(raw["steps"], `turns[${index}].steps`, false)
  })
  return value as unknown as Scenario
}

export function loadScenario(path: string): Scenario {
  return parseScenario(JSON.parse(readFileSync(path, "utf8")) as Json)
}

export function turnFor(scenario: Scenario, prompt: string): Turn | undefined {
  return (
    scenario.turns.find((turn) => turn.when !== undefined && prompt.includes(turn.when)) ??
    scenario.turns.find((turn) => turn.when === undefined)
  )
}
