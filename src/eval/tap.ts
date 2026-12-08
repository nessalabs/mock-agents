import { appendFileSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import type { Json, JsonObject, Tap } from "../engine/jsonrpc.js"
import { adversarialOf } from "../model/adversarial.js"
import { ControlFile, type FaultsFile, type FrameLine } from "./control.js"

export function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = state
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

function faultsOf(value: unknown): FaultsFile {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
  const raw = value as Record<string, unknown>
  const frames = raw["frames"]
  const range = typeof frames === "object" && frames !== null && !Array.isArray(frames) ? (frames as Record<string, unknown>)["delayMs"] : undefined
  const delay =
    Array.isArray(range) && range.length === 2 && range.every((each) => Number.isFinite(each) && (each as number) >= 0) && (range[0] as number) <= (range[1] as number)
      ? ([range[0] as number, range[1] as number] as const)
      : undefined
  const adversary = adversarialOf(raw["adversarial"])
  return {
    ...(delay ? { frames: { delayMs: delay } } : {}),
    ...(raw["crash"] === true ? { crash: true } : {}),
    ...(raw["hang"] === true ? { hang: true } : {}),
    ...(adversary ? { adversarial: adversary } : {}),
  }
}

export class FaultsReader {
  private read: { readonly mtimeMs: number; readonly faults: FaultsFile } = { mtimeMs: -1, faults: {} }

  constructor(private readonly control: string) {}

  faults(): FaultsFile {
    const file = join(this.control, ControlFile.Faults)
    let mtimeMs: number
    try {
      mtimeMs = statSync(file).mtimeMs
    } catch {
      this.read = { mtimeMs: -1, faults: {} }
      return this.read.faults
    }
    if (mtimeMs !== this.read.mtimeMs) {
      let faults: FaultsFile = {}
      try {
        faults = faultsOf(JSON.parse(readFileSync(file, "utf8")))
      } catch {
        faults = {}
      }
      this.read = { mtimeMs, faults }
    }
    return this.read.faults
  }
}

const readers = new Map<string, FaultsReader>()

export function faultsReader(control: string): FaultsReader {
  const known = readers.get(control)
  if (known) return known
  const reader = new FaultsReader(control)
  readers.set(control, reader)
  return reader
}

export class ControlTap implements Tap {
  private seq = 0
  private unwritable = false
  private waiting = 0
  private chain: Promise<void> = Promise.resolve()

  constructor(
    private readonly control: string,
    private readonly exit: (code: number) => void,
    private readonly random: () => number,
  ) {}

  faults(): FaultsFile {
    return faultsReader(this.control).faults()
  }

  private record(direction: FrameLine["direction"], frame: JsonObject): void {
    if (this.unwritable) return
    const line: FrameLine = { seq: ++this.seq, direction, frame: frame as Json }
    try {
      appendFileSync(join(this.control, ControlFile.Frames), `${JSON.stringify(line)}\n`)
    } catch (caught) {
      this.unwritable = true
      process.stderr.write(`mock-agents: stopped writing ${ControlFile.Frames}: ${caught instanceof Error ? caught.message : String(caught)}\n`)
    }
  }

  received(message: JsonObject): boolean {
    const faults = this.faults()
    if (faults.crash) this.exit(1)
    if (faults.crash || faults.hang) return false
    this.record("received", message)
    return true
  }

  sent(message: JsonObject, write: () => void): void {
    const faults = this.faults()
    if (faults.crash) this.exit(1)
    if (faults.crash || faults.hang) return
    const [low, high] = faults.frames?.delayMs ?? [0, 0]
    const delay = low + this.random() * (high - low)
    const deliver = (): void => {
      this.record("sent", message)
      write()
    }
    if (delay <= 0 && this.waiting === 0) {
      deliver()
      return
    }
    this.waiting += 1
    this.chain = this.chain
      .then(() => (delay > 0 ? new Promise<void>((resolve) => setTimeout(resolve, delay)) : undefined))
      .then(() => {
        this.waiting -= 1
        deliver()
      })
      .catch((caught: unknown) => {
        process.stderr.write(`mock-agents: a delayed frame was not sent: ${caught instanceof Error ? caught.message : String(caught)}\n`)
      })
  }
}

export function controlTap(control: string | undefined, env: NodeJS.ProcessEnv, exit: (code: number) => void): ControlTap | undefined {
  if (control === undefined) return undefined
  const seed = Number(env["MOCK_AGENTS_SEED"])
  return new ControlTap(control, exit, Number.isInteger(seed) ? seeded(seed) : Math.random)
}
