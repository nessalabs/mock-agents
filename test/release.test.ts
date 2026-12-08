import assert from "node:assert/strict"
import { test } from "node:test"
import type { Step } from "../src/fixtures/scenario.js"
import type { AdversarialFaults } from "../src/model/adversarial.js"
import { type Answer, MockSession, type Request, type Settled, type TurnHost, type TurnWire } from "../src/engine/turns.js"
import { folder } from "./client.js"

class RecordingWire implements TurnWire {
  readonly log: string[] = []
  private readonly gone = new Set<number>()

  private note(turn: number, what: string): void {
    if (this.gone.has(turn)) this.log.push(`after release ${turn}: ${what}`)
  }

  accepted(): void {}
  begin(turn: number): void {
    this.note(turn, "begin")
  }
  messageChunk(turn: number, _kind: "text" | "thought", _id: string, chunk: string): void {
    this.note(turn, `chunk ${chunk}`)
  }
  messageDone(turn: number): void {
    this.note(turn, "done")
  }
  plan(turn: number): void {
    this.note(turn, "plan")
  }
  toolStarted(turn: number): void {
    this.note(turn, "tool")
  }
  toolDone(turn: number): void {
    this.note(turn, "tool done")
  }
  commandStarted(turn: number): void {
    this.note(turn, "command")
  }
  commandDone(turn: number): void {
    this.note(turn, "command done")
  }
  editing(turn: number): void {
    this.note(turn, "editing")
  }
  edited(turn: number): void {
    this.note(turn, "edited")
  }
  permitted(turn: number): void {
    this.note(turn, "permitted")
  }
  ask(): Request<Answer> {
    return { handle: 1, answer: new Promise<Answer>(() => undefined) }
  }
  answered(turn: number): void {
    this.note(turn, "answered")
  }
  withdraw(): void {}
  settled(turn: number, settled: Settled): void {
    this.log.push(`settled ${turn} ${settled.kind}`)
  }
  released(turn: number): void {
    this.log.push(`released ${turn}`)
    this.gone.add(turn)
  }
}

function session(steps: readonly Step[], faults: AdversarialFaults): { session: MockSession; wire: RecordingWire } {
  const wire = new RecordingWire()
  const host: TurnHost = {
    queue: "refuse",
    steps: () => steps,
    loginFailure: () => undefined,
    fullAccess: () => false,
    exit: () => undefined,
    adversarial: () => faults,
  }
  return { session: new MockSession("s", folder("cwd"), [], host, wire), wire }
}

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function releases(wire: RecordingWire): string[] {
  return wire.log.filter((line) => line.startsWith("released") || line.startsWith("after release"))
}

const lingering: Step[] = [{ do: "text", chunks: ["a"] }, { do: "wait-cancel" }, { do: "pause", ms: 20 }, { do: "text", chunks: ["late"] }]

test("the wire hears each turn released once, after its last frame, on every path", async () => {
  const honest = session([{ do: "text", chunks: ["a"] }, { do: "end" }], {})
  honest.session.prompt("go")
  honest.session.prompt("busy")
  await tick(20)
  assert.deepEqual(releases(honest.wire).sort(), ["released 1", "released 2"])

  const rogue = session(lingering, { callAfterCancel: true })
  rogue.session.prompt("go")
  await tick(10)
  rogue.session.cancel()
  await tick(5)
  assert.deepEqual(releases(rogue.wire), [], "a turn going on is not released yet")
  await tick(60)
  assert.deepEqual(releases(rogue.wire), ["released 1"])

  const stopped = session(lingering, { callAfterCancel: true })
  stopped.session.prompt("go")
  await tick(10)
  stopped.session.cancel()
  await tick(5)
  await stopped.session.close()
  await tick(60)
  assert.deepEqual(releases(stopped.wire), ["released 1"])

  const raced = session(lingering, { callAfterCancel: true })
  raced.session.prompt("go")
  await tick(10)
  raced.session.cancel()
  await raced.session.close()
  await tick(60)
  assert.deepEqual(releases(raced.wire), ["released 1"], "a close in the tick of the cancel still releases the turn")
})

test("native mock-codex completes a late edit left open when its turn is released, under that turn's id", async () => {
  const { PassThrough } = await import("node:stream")
  const { Peer } = await import("../src/engine/jsonrpc.js")
  const { CodexWire } = await import("../src/native/codex-app-server.js")
  const out = new PassThrough()
  const lines: Record<string, unknown>[] = []
  out.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n")) if (line.trim() !== "") lines.push(JSON.parse(line) as Record<string, unknown>)
  })
  const wire = new CodexWire(new Peer(new PassThrough(), out), "t", folder("cwd"))
  const turnId = wire.nextTurnId()
  wire.accepted(1)
  wire.begin(1, "go")
  wire.settled(1, { kind: "stopped", reason: "cancelled" })
  void wire.editing(1, "call_late", "late.txt", null, "late")
  wire.released(1)
  await tick(5)
  const completed = lines.filter((line) => line["method"] === "item/completed")
  const late = completed.find((line) => JSON.stringify(line).includes("call_late")) as { params: Record<string, unknown> } | undefined
  assert.ok(late, "the open late edit is completed at release")
  assert.equal(late.params["turnId"], turnId)
})
