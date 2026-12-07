import { setTimeout as delay } from "node:timers/promises"
import type { MemoryGrowth } from "./tools.js"

const processBudgetMiB = 256
let reservedMiB = 0
export class CallMemory {
  private buffers: Buffer[] = []
  private timer?: NodeJS.Timeout
  private limit = 0
  private held = 0
  constructor(private readonly id: string) {}
  start({ stepMiB, upToMiB, everyMs }: MemoryGrowth) {
    if (
      ![stepMiB, upToMiB, everyMs].every((n) => Number.isSafeInteger(n) && n > 0) ||
      this.limit ||
      upToMiB > processBudgetMiB - reservedMiB ||
      everyMs > 2147483647
    )
      throw new Error(this.id + ": invalid growth or process budget exceeded")
    this.limit = upToMiB
    reservedMiB += upToMiB
    this.timer = setInterval(() => {
      const add = Math.min(stepMiB, this.limit - this.held)
      this.buffers.push(Buffer.alloc(add * 1024 * 1024, 0x5a))
      this.held += add
      if (this.held === this.limit) clearInterval(this.timer)
    }, everyMs)
  }
  async wait(value: number) {
    const until = Date.now() + 10000
    if (!Number.isFinite(value) || value < 0 || value > this.limit)
      throw new Error(this.id + ": unreachable memory target")
    while (this.held < value) {
      if (!this.limit || Date.now() >= until) throw new Error(`${this.id}: held ${this.held} MiB of ${this.limit}`)
      await delay(5)
    }
  }
  stop() {
    clearInterval(this.timer)
    reservedMiB -= this.limit
    this.limit = this.held = 0
    this.buffers = []
  }
}
