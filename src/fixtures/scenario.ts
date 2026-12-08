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
  readonly arguments?: JsonObject | string
}

export interface QuestionField {
  readonly key: string
  readonly prompt: string
  readonly options: readonly { readonly value: string; readonly label: string }[]
}

export type ModelTool = "web_search"

export type Step =
  | { readonly do: "text"; readonly chunks: readonly string[]; readonly delayMs?: number; readonly continues?: boolean }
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
      readonly times?: number
      readonly keepErrors?: boolean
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
  | {
      readonly do: "run"
      readonly script: string
      readonly save?: string
      readonly title?: string
      readonly background?: boolean
      readonly outlives?: boolean
    }
  | { readonly do: "write"; readonly path: string; readonly text: string }
  | {
      readonly do: "question"
      readonly message: string
      readonly fields: readonly QuestionField[]
      readonly save?: string
    }
  | {
      readonly do: "model"
      readonly calls?: number
      readonly parallel?: boolean
      readonly tools?: readonly ModelTool[]
      readonly stream?: boolean
      readonly retries?: number
      readonly save?: string
      readonly keepErrors?: boolean
      readonly say?: boolean
      readonly text?: string
      readonly model?: string
    }
  | { readonly do: "credential"; readonly save: string }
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
  readonly whenFile?: string
  readonly steps: readonly Step[]
}

export interface Scenario {
  readonly turns: readonly Turn[]
}

export const DEFAULT_SCENARIO: Scenario = {
  turns: [{ steps: [{ do: "text", chunks: ["Mock reply."] }, { do: "end" }] }],
}

const STEP_FIELDS: Record<Step["do"], { required: string[]; optional: string[] }> = {
  text: { required: ["chunks"], optional: ["delayMs", "continues"] },
  thought: { required: ["chunks"], optional: [] },
  plan: { required: ["entries"], optional: [] },
  tool: { required: ["title"], optional: ["kind", "status", "output", "locations", "call", "save", "times", "keepErrors"] },
  permission: { required: ["title"], optional: ["kind", "allow", "deny", "cancelled"] },
  edit: { required: ["path", "newText"], optional: ["oldText"] },
  run: { required: ["script"], optional: ["save", "title", "background", "outlives"] },
  write: { required: ["path", "text"], optional: [] },
  question: { required: ["message", "fields"], optional: ["save"] },
  model: {
    required: [],
    optional: ["calls", "parallel", "tools", "stream", "retries", "save", "keepErrors", "say", "text", "model"],
  },
  credential: { required: ["save"], optional: [] },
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
const isTrue: Check = (value) => value === true
const isBoolean: Check = (value) => typeof value === "boolean"
const wholeIn =
  (low: number, high: number): Check =>
  (value) =>
    Number.isInteger(value) && (value as number) >= low && (value as number) <= high
const isName: Check = (value) => typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value)
const isNonEmpty: Check = (value) => typeof value === "string" && value !== ""
const REFERENCE = /^\$\{[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\}$/
const isRelative: Check = (value) =>
  typeof value === "string" &&
  /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(value) &&
  value.split("/").every((part) => part !== "." && part !== "..")
const MAX_QUESTION_FIELDS = 4
const MAX_QUESTION_OPTIONS = 6
const isQuestionFields: Check = (value) => {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_QUESTION_FIELDS) return false
  const keys = new Set<string>()
  return value.every((field) => {
    if (!isObject(field)) return false
    const { key, prompt, options } = field as Record<string, unknown>
    if (!isNonEmpty(key) || keys.has(key as string) || !isNonEmpty(prompt)) return false
    keys.add(key as string)
    return (
      Array.isArray(options) &&
      options.length > 0 &&
      options.length <= MAX_QUESTION_OPTIONS &&
      options.every((option) => isObject(option) && isNonEmpty((option as Record<string, unknown>)["value"]) && isNonEmpty((option as Record<string, unknown>)["label"]))
    )
  })
}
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
    ((value as Record<string, unknown>)["arguments"] === undefined ||
      isObject((value as Record<string, unknown>)["arguments"]) ||
      (isString((value as Record<string, unknown>)["arguments"]) && REFERENCE.test((value as Record<string, unknown>)["arguments"] as string))),
  save: isName,
  times: wholeIn(2, 32),
  keepErrors: isTrue,
  continues: isTrue,
  background: isTrue,
  outlives: isTrue,
  text: isString,
  fields: isQuestionFields,
  calls: wholeIn(1, 32),
  retries: wholeIn(0, 3),
  tools: (value) => Array.isArray(value) && value.every((tool) => tool === "web_search"),
  parallel: isBoolean,
  stream: isBoolean,
  say: isBoolean,
  model: isNonEmpty,
  allow: isList,
  deny: isList,
  cancelled: isList,
  path: isString,
  newText: isString,
  oldText: (value) => value === null || isString(value),
  script: (value) => isNonEmpty(value) && !(value as string).includes("${"),
  ms: isNumber,
  message: isString,
  usage: isObject,
  stopReason: oneOf("end_turn", "max_tokens", "refusal"),
  code: isNumber,
}

const BRANCH_STEPS = new Set(["text", "thought", "tool", "edit", "run", "fail", "end", "pause"])

const FACTS = new Set(["prompt", "session", "configuration", "credentials"])
const FILLED: Record<string, readonly string[]> = { text: ["chunks"], tool: ["call"], write: ["text"], model: ["text"] }
const BRANCHES = ["allow", "deny", "cancelled"]

function eachStep(steps: unknown, where: string, visit: (step: Record<string, unknown>, at: string) => void): void {
  if (!Array.isArray(steps)) return
  steps.forEach((raw, index) => {
    if (typeof raw !== "object" || raw === null) return
    const step = raw as Record<string, unknown>
    visit(step, `${where}[${index}]`)
    for (const answer of BRANCHES) if (answer in step) eachStep(step[answer], `${where}[${index}].${answer}`, visit)
  })
}

function referenced(value: unknown): string[] {
  if (typeof value === "string") return [...value.matchAll(/\$\{([A-Za-z0-9_-]+)/g)].map((match) => match[1] as string)
  if (Array.isArray(value)) return value.flatMap(referenced)
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(referenced)
  return []
}

function checkReferences(steps: unknown, where: string): void {
  const saved = new Set(FACTS)
  eachStep(steps, where, (step) => {
    if (typeof step["save"] === "string") saved.add(step["save"])
  })
  eachStep(steps, where, (step, at) => {
    for (const field of FILLED[String(step["do"])] ?? []) {
      const missing = referenced(step[field]).find((name) => !saved.has(name))
      if (missing !== undefined) throw new Error(`${at}: \${${missing}} names nothing this turn saves`)
    }
  })
}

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
    if (kind === "write" && !isRelative(step["path"])) throw new Error(`${at}: a write's path is relative, inside the session folder`)
    if ("keepErrors" in step && !("save" in step)) throw new Error(`${at}: "keepErrors" needs "save"`)
    if (kind === "tool" && "save" in step && !("call" in step)) throw new Error(`${at}: "save" needs "call"`)
    if ("outlives" in step && !("background" in step)) throw new Error(`${at}: "outlives" needs "background"`)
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
  const seen = { when: new Set<string>(), whenFile: new Set<string>() }
  let fallback = false
  turns.forEach((raw, index) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error(`turns[${index}]: a turn must be an object`)
    }
    const unknown = Object.keys(raw).find((key) => !["when", "whenFile", "steps"].includes(key))
    if (unknown !== undefined) throw new Error(`turns[${index}]: a turn has no field "${unknown}"`)
    if ("when" in raw && "whenFile" in raw) throw new Error(`turns[${index}]: a turn has "when" or "whenFile", not both`)
    const selector = "whenFile" in raw ? "whenFile" : "when"
    const when = raw[selector]
    if (when === undefined) {
      if (fallback) throw new Error(`turns[${index}]: a second turn without "when"`)
      fallback = true
    } else if (typeof when !== "string" || when === "") {
      throw new Error(`turns[${index}]: "${selector}" must be a non-empty string`)
    } else if (seen[selector].has(when)) {
      throw new Error(`turns[${index}]: two turns answer "${when}"`)
    } else {
      const earlier = [...seen[selector]].find((each) => when.includes(each))
      if (earlier !== undefined) throw new Error(`turns[${index}]: a turn for "${earlier}" already answers "${when}"`)
      seen[selector].add(when)
    }
    checkSteps(raw["steps"], `turns[${index}].steps`, false)
    checkReferences(raw["steps"], `turns[${index}].steps`)
  })
  return value as unknown as Scenario
}

export function loadScenario(path: string): Scenario {
  return parseScenario(JSON.parse(readFileSync(path, "utf8")) as Json)
}

export function fileNames(blocks: Json): string[] {
  if (!Array.isArray(blocks)) return []
  return blocks.flatMap((block) =>
    typeof block === "object" && block !== null && !Array.isArray(block) && block["type"] === "resource_link" && typeof block["name"] === "string"
      ? [block["name"]]
      : [],
  )
}

export function turnFor(scenario: Scenario, prompt: string, blocks: Json = []): Turn | undefined {
  const files = fileNames(blocks)
  return (
    scenario.turns.find((turn) =>
      turn.when !== undefined
        ? prompt.includes(turn.when)
        : turn.whenFile !== undefined && files.some((name) => name.includes(turn.whenFile as string)),
    ) ?? scenario.turns.find((turn) => turn.when === undefined && turn.whenFile === undefined)
  )
}
