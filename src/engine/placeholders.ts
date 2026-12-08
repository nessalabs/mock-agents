import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { closeSync, openSync, readSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { Json, JsonObject } from "./jsonrpc.js"

export type Saved = Record<string, Json>

const WHOLE = /^\$\{([A-Za-z0-9_-]+)((?:\.[A-Za-z0-9_-]+)*)\}$/
const ANY = /\$\{([A-Za-z0-9_-]+)((?:\.[A-Za-z0-9_-]+)*)\}/g
const FILE_HEAD_BYTES = 256
const AGENT_ORIGIN = "Agent-authored input (source identity, not owner authority): "

function plain(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function lookup(saved: Saved, name: string, path: string): Json | undefined {
  if (!Object.hasOwn(saved, name)) return undefined
  let value: Json | undefined = saved[name]
  for (const key of path.split(".").filter(Boolean)) {
    if (!plain(value) && !Array.isArray(value)) return undefined
    if (Array.isArray(value)) {
      const index = Number(key)
      if (!Number.isInteger(index) || index < 0 || index >= value.length) return undefined
      value = value[index]
      continue
    }
    if (!Object.hasOwn(value, key)) return undefined
    value = value[key]
  }
  return value
}

function found(saved: Saved, name: string, path: string): Json {
  const value = lookup(saved, name, path)
  if (value === undefined) throw new Error(`nothing is saved at \${${name}${path}}`)
  return value
}

export function filled(value: Json, saved: Saved): Json {
  if (typeof value === "string") {
    const whole = WHOLE.exec(value)
    if (whole) return found(saved, whole[1] as string, whole[2] as string)
    return value.replace(ANY, (_all, name: string, path: string) => {
      const value = found(saved, name, path)
      return typeof value === "string" ? value : JSON.stringify(value)
    })
  }
  if (Array.isArray(value)) return value.map((each) => filled(each, saved))
  if (plain(value)) return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, filled(each, saved)]))
  return value
}

export function asText(value: Json): string {
  return typeof value === "string" ? value : JSON.stringify(value)
}

export function promptArguments(text: string): JsonObject {
  const start = text.indexOf(" args:")
  const end = text.indexOf(" :args", start)
  if (start < 0 || end < 0) return {}
  const value = JSON.parse(text.slice(start + " args:".length, end)) as Json
  if (!plain(value)) throw new Error("a prompt's arguments are not an object")
  return value
}

export function promptSource(text: string): JsonObject {
  const start = text.indexOf(AGENT_ORIGIN)
  if (start < 0) return {}
  const from = start + AGENT_ORIGIN.length
  const end = text.indexOf("}", from)
  if (end < 0) return {}
  const value = JSON.parse(text.slice(from, end + 1)) as Json
  if (!plain(value)) throw new Error("an agent source is not an object")
  return value
}

function blocksOf(blocks: Json, type: string): JsonObject[] {
  return Array.isArray(blocks) ? blocks.filter((block): block is JsonObject => plain(block) && block["type"] === type) : []
}

export function promptImages(blocks: Json): string {
  const images = blocksOf(blocks, "image")
  if (images.length === 0) return "none"
  return images
    .map((block) => `${String(block["mimeType"])} ${typeof block["data"] === "string" ? Buffer.from(block["data"], "base64").length : 0} bytes`)
    .join(", ")
}

function fileHead(uri: Json | undefined): string {
  let fd: number | undefined
  try {
    fd = openSync(fileURLToPath(String(uri)), "r")
    const buffer = Buffer.alloc(FILE_HEAD_BYTES)
    const read = readSync(fd, buffer, 0, FILE_HEAD_BYTES, 0)
    return buffer.subarray(0, read).toString("utf8")
  } catch {
    return "missing"
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function promptFiles(blocks: Json): string {
  const links = blocksOf(blocks, "resource_link")
  if (links.length === 0) return "none"
  return links.map((block) => `${String(block["name"])} = ${JSON.stringify(fileHead(block["uri"]))}`).join(", ")
}

export function fingerprint(secret: string | undefined): string {
  return secret ? createHash("sha256").update(secret).digest("hex").slice(0, 16) : "none"
}

export async function credentialFacts(env: NodeJS.ProcessEnv, cwd: string, signal: AbortSignal): Promise<JsonObject> {
  const password = await new Promise<string | undefined>((resolve) => {
    const child = spawn("git", ["credential", "fill"], {
      cwd,
      env: {
        ...env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "",
        SSH_ASKPASS: "",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      stdio: ["pipe", "pipe", "ignore"],
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    })
    let stdout = ""
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
    child.on("error", () => resolve(undefined))
    child.on("close", (code) => resolve(code === 0 ? /^password=(.*)$/m.exec(stdout)?.[1] : undefined))
    child.stdin.on("error", () => undefined)
    child.stdin.end("protocol=https\nhost=github.com\n\n")
  })
  return { githubToken: fingerprint(env["GH_TOKEN"]), gitPassword: fingerprint(password) }
}

function signInNames(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((name) => /_(KEY|TOKEN)$/.test(name) && env[name])
    .sort()
}

export interface Opened {
  readonly id: string
  readonly opening: "session/new" | "session/resume"
  readonly cwd: string
  readonly systemPrompt: string
}

export function sessionFacts(opened: Opened, accountVariable: string | undefined, env: NodeJS.ProcessEnv): JsonObject {
  const names = signInNames(env)
  return {
    id: opened.id,
    opening: opened.opening,
    cwd: opened.cwd,
    systemPrompt: opened.systemPrompt,
    accountFolder: (accountVariable && env[accountVariable]) || "default",
    signIns: names.length ? names.join(",") : "none",
    signInTails: names.length ? names.map((name) => `${name}:${(env[name] ?? "").slice(-4)}`).join(",") : "none",
  }
}

export function promptFacts(text: string, blocks: Json, steps: Json): JsonObject {
  return {
    text,
    id: randomUUID(),
    ...(mentions(steps, "prompt", "arguments") ? { arguments: promptArguments(text) } : {}),
    ...(mentions(steps, "prompt", "source") ? { source: promptSource(text) } : {}),
    images: promptImages(blocks),
    files: promptFiles(blocks),
  }
}

export const FACTS: readonly string[] = ["prompt", "session", "configuration", "credentials"]

const BRANCHES = ["allow", "deny", "cancelled"]

export interface Reference {
  readonly name: string
  readonly path: readonly string[]
}

export function isReference(value: unknown): boolean {
  return typeof value === "string" && WHOLE.test(value)
}

export function references(value: unknown): Reference[] {
  if (typeof value === "string") {
    return [...value.matchAll(ANY)].map((match) => ({ name: match[1] as string, path: (match[2] as string).split(".").filter(Boolean) }))
  }
  if (Array.isArray(value)) return value.flatMap(references)
  if (plain(value)) return Object.values(value).flatMap(references)
  return []
}

export function filledParts(step: Record<string, unknown>): unknown[] {
  switch (step["do"]) {
    case "text":
    case "thought":
      return [step["chunks"]]
    case "tool":
      return [plain(step["call"]) ? step["call"]["arguments"] : undefined]
    case "write":
    case "model":
      return [step["text"]]
    default:
      return []
  }
}

export function eachStep(steps: unknown, where: string, visit: (step: Record<string, unknown>, at: string) => void): void {
  if (!Array.isArray(steps)) return
  steps.forEach((raw: unknown, index) => {
    if (!plain(raw)) return
    visit(raw, `${where}[${index}]`)
    for (const answer of BRANCHES) if (answer in raw) eachStep(raw[answer], `${where}[${index}].${answer}`, visit)
  })
}

export function mentions(steps: unknown, name: string, field?: string): boolean {
  let found = false
  eachStep(steps, "", (step) => {
    for (const part of filledParts(step)) {
      if (references(part).some((each) => each.name === name && (field === undefined || each.path.length === 0 || each.path[0] === field))) found = true
    }
  })
  return found
}
